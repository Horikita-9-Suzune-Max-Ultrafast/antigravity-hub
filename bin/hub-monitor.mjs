#!/usr/bin/env node
/**
 * Antigravity Hub Desktop Supervisor (hub-desktop-host) & Cross-Version Safe CLI (Rev.1, P1-01/P1-02/C-05/C-07).
 *
 * In desktop mode:
 *  - Exclusively owns <dataDir>/monitor/v2/desktop-window.lock
 *  - Holds daemon.token ONLY in memory (NEVER passed to WebView2!)
 *  - Zero SQLite, zero Watcher, zero transcript parsing
 *  - Manages single floating-host.exe via bidirectional stdin/stdout pipe
 *  - Supervises hub-daemon crashes: up to 3 bounded retries (1s -> 3s -> 8s) within 60s window,
 *    re-acquires desktop lease + fresh uiSessionToken, validates RELOAD_URL, refreshes window in-place!
 *  - Relays CMD:SHUTDOWN_HUB -> POST /api/daemon/shutdown (with user_shutdown intent)
 *  - Relays remote close-desktop control long-poll -> CLOSE stdin to native window
 *
 * In --headless --once mode:
 *  - Prefers live hub-daemon IPC (0 new writer)
 *  - Otherwise acquires monitor/runtime.lock (rejecting R1 dual-writer honestly), syncs monitor/v2 DB, releases lock.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getDataPaths } from '../src/core/paths.mjs';
import { createDaemonClient, DEFAULT_CLOSE_DESKTOP_TIMEOUT_MS } from '../src/core/daemon-client.mjs';
import { createPopoutStateQueue } from '../src/core/popout-state-queue.mjs';
import {
  createDesktopRecoveryFsm,
  RECOVERY_STATES,
} from '../src/core/desktop-recovery-fsm.mjs';
import {
  acquireNamedLock,
  activateStandaloneMonitor,
  getNamedLockStatus,
  getRuntimeWindowLockStatus,
  isLockGuardUnavailableResult,
  normalizeDesktopLaunchOrigin,
  normalizeLaunchOrigin,
  deriveEffectiveLifecycleTier,
  buildLifecycleNotice,
  STANDALONE_FOCUS_EVENT_PREFIX,
} from '../src/core/standalone-lock.mjs';
import {
  buildWinHostCliArgs,
  ensureCompiledWinHostExe,
  validateLoopbackMonitorUrl,
} from '../src/core/popout-server.mjs';
import { createMonitorService } from '../src/standalone/monitor-service.mjs';
import { analyzeGrowthBatch } from '../src/standalone/growth-analyzer.mjs';
import { readHandoffContext } from '../src/standalone/handoff-reader.mjs';
import { queryVaultReadonly } from '../src/standalone/vault-readonly.mjs';
import { evaluateCacheDiagnostics } from '../src/core/telemetry/sync-engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const WIN_HOST_SCRIPT = path.join(PROJECT_ROOT, 'src', 'core', 'win-floating-host.ps1');

const DESKTOP_HEARTBEAT_INTERVAL_MS = 10_000;
const CRASH_RETRY_BACKOFF_MS = [1000, 3000, 8000];
const CRASH_RETRY_WINDOW_MS = 60_000;

function parseCliArgs(argv) {
  const opts = {
    headless: false,
    once: false,
    noWindow: false,
    desktopHost: false,
    mode: null,
    dataDir: null,
    appDataDir: null,
    configDir: null,
    pluginDir: null,
    auditLogPath: null,
    conversationId: null,
    launchOrigin: 'external',
    retryBackoffMs: null,
    retryWindowMs: null,
    heartbeatIntervalMs: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--headless') opts.headless = true;
    else if (a === '--once') opts.once = true;
    else if (a === '--no-window') opts.noWindow = true;
    else if (a === '--desktop-host') opts.desktopHost = true;
    else if (a.startsWith('--mode=')) opts.mode = a.slice(7);
    else if (a.startsWith('--launch-origin=')) opts.launchOrigin = a.slice(16);
    else if (a === '--launch-origin' && argv[i + 1]) opts.launchOrigin = argv[++i];
    else if (a.startsWith('--retry-backoff-ms=')) {
      const vals = a.slice(19).split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0);
      if (vals.length > 0) opts.retryBackoffMs = vals;
    }
    else if (a.startsWith('--retry-window-ms=')) {
      const n = Number(a.slice(18));
      if (Number.isFinite(n) && n > 0) opts.retryWindowMs = n;
    }
    else if (a.startsWith('--heartbeat-interval-ms=')) {
      const n = Number(a.slice(24));
      if (Number.isFinite(n) && n >= 100) opts.heartbeatIntervalMs = n;
    }
    else if (a.startsWith('--data-dir=')) opts.dataDir = a.slice(11);
    else if (a === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (a.startsWith('--app-data-dir=')) opts.appDataDir = a.slice(15);
    else if (a === '--app-data-dir' && argv[i + 1]) opts.appDataDir = argv[++i];
    else if (a.startsWith('--config-dir=')) opts.configDir = a.slice(13);
    else if (a === '--config-dir' && argv[i + 1]) opts.configDir = argv[++i];
    else if (a.startsWith('--plugin-dir=')) opts.pluginDir = a.slice(13);
    else if (a === '--plugin-dir' && argv[i + 1]) opts.pluginDir = argv[++i];
    else if (a.startsWith('--audit-log-path=')) opts.auditLogPath = a.slice(17);
    else if (a === '--audit-log-path' && argv[i + 1]) opts.auditLogPath = argv[++i];
    else if (a.startsWith('--conversation=')) opts.conversationId = a.slice(15);
    else if (a === '--conversation' && argv[i + 1]) opts.conversationId = argv[++i];
  }
  return opts;
}

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version || '2.0.0';
  } catch {
    return '2.0.0';
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildPathOpts(opts) {
  const pathOpts = {};
  if (opts.dataDir) pathOpts.dataDir = path.resolve(opts.dataDir);
  if (opts.appDataDir) pathOpts.appDataDir = path.resolve(opts.appDataDir);
  if (opts.configDir) pathOpts.configDir = path.resolve(opts.configDir);
  if (opts.pluginDir) pathOpts.pluginDir = path.resolve(opts.pluginDir);
  if (opts.auditLogPath) pathOpts.auditLogPath = path.resolve(opts.auditLogPath);
  return pathOpts;
}

function isFiniteNum(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

function parseHostStateLine(line) {
  try {
    const raw = JSON.parse(String(line || '').slice(6));
    if (!raw || typeof raw !== 'object') return null;
    const patch = {};
    if (raw.mode === 'console' || raw.mode === 'minibar' || raw.mode === 'orb') patch.windowMode = raw.mode;
    const w = raw.logicalWidth ?? raw.width;
    const h = raw.logicalHeight ?? raw.height;
    if (isFiniteNum(w) && isFiniteNum(h) && Number(w) > 0 && Number(h) > 0) {
      patch.size = `${Math.round(Number(w))}x${Math.round(Number(h))}`;
    }
    if (isFiniteNum(raw.x) && isFiniteNum(raw.y)) {
      patch.position = { x: Math.round(Number(raw.x)), y: Math.round(Number(raw.y)) };
    }
    if (isFiniteNum(raw.miniBarX) && isFiniteNum(raw.miniBarY)) {
      patch.miniBarPosition = { x: Math.round(Number(raw.miniBarX)), y: Math.round(Number(raw.miniBarY)) };
    }
    if (isFiniteNum(raw.orbX) && isFiniteNum(raw.orbY)) {
      patch.orbPosition = { x: Math.round(Number(raw.orbX)), y: Math.round(Number(raw.orbY)) };
    }
    if (raw.pinned !== undefined) patch.alwaysOnTop = Boolean(raw.pinned);
    else if (raw.topMost !== undefined) patch.alwaysOnTop = Boolean(raw.topMost);
    if (raw.maximized !== undefined) patch.maximized = Boolean(raw.maximized);
    return { patch, closing: Boolean(raw.closing) };
  } catch {
    return null;
  }
}

async function runHeadlessOnce(opts, pathOpts, version) {
  const client = createDaemonClient(pathOpts);
  const conn = await client.ensureConnected({ autoStart: false, explicitUserOpen: false });
  if (conn.ok) {
    // Reuse live hub-daemon via IPC (zero new Writer!)
    const snap = await client.rpc(
      'monitor_get_snapshot',
      opts.conversationId ? { conversationId: opts.conversationId, ephemeral: true } : { ephemeral: true },
      { safeRead: true, timeoutMs: 8000 }
    );
    console.log(
      JSON.stringify({
        ok: Boolean(snap.ok),
        mode: 'headless-once-ipc',
        version,
        daemonPid: conn.conn.pid,
        daemonNonce: conn.conn.nonce,
        conversationCount: snap.sessionCount ?? 0,
        current: snap.current
          ? {
              conversationId: snap.current.conversationId,
              requests: snap.current.requestCount,
              peakContextTokens: snap.current.peakContextTokens,
              pricingStatus: snap.current.pricingStatus,
            }
          : null,
      })
    );
    process.exit(snap.ok ? 0 : 1);
  }

  if (conn.code === 'LEGACY_WRITER_ACTIVE' || conn.code === 'MAINTENANCE_LOCKED') {
    console.error(JSON.stringify({ ok: false, code: conn.code, ownerMode: conn.ownerMode || null }));
    process.exit(1);
  }

  // Acquire cross-version monitor/runtime.lock before touching monitor/v2 SQLite
  const lockRes = acquireNamedLock(getDataPaths(pathOpts).monitorLockFile, {
    ...pathOpts,
    mode: 'daemon_v2',
    version,
  });
  if (!lockRes.acquired) {
    if (isLockGuardUnavailableResult(lockRes)) {
      console.error(
        JSON.stringify({
          ok: false,
          code: 'LOCK_GUARD_UNAVAILABLE',
          ownerMode: lockRes.ownerMode || null,
          reason: lockRes.reason || 'lock_guard_unavailable',
          guardFailureReason: lockRes.guardFailureReason || null,
        })
      );
      process.exit(1);
    }
    console.error(
      JSON.stringify({
        ok: false,
        code: lockRes.ownerMode === 'standalone' || lockRes.ownerMode === 'legacy_popout' ? 'LEGACY_WRITER_ACTIVE' : 'LOCK_CONTENTION',
        ownerMode: lockRes.ownerMode || null,
        reason: lockRes.reason || null,
      })
    );
    process.exit(1);
  }

  let guardLostDuringOnce = false;
  if (typeof lockRes.onGuardLost === 'function') {
    lockRes.onGuardLost(() => {
      guardLostDuringOnce = true;
    });
  }

  const service = createMonitorService({
    ...pathOpts,
    storageMode: 'v2',
    growthAnalyzer: analyzeGrowthBatch,
    handoffReader: readHandoffContext,
    cacheDiagnosticsFn: evaluateCacheDiagnostics,
    vaultReadonlyFn: queryVaultReadonly,
  });
  try {
    if (guardLostDuringOnce || (typeof lockRes.isGuardHealthy === 'function' && !lockRes.isGuardHealthy())) {
      console.error(JSON.stringify({ ok: false, code: 'LOCK_GUARD_LOST', reason: lockRes.getGuardLossInfo?.()?.reason || 'guard_lost' }));
      process.exit(1);
    }
    service.start({ backfill: false });
    const snap = await service.getSnapshot(opts.conversationId ? { conversationId: opts.conversationId } : {});
    if (guardLostDuringOnce || (typeof lockRes.isGuardHealthy === 'function' && !lockRes.isGuardHealthy())) {
      console.error(JSON.stringify({ ok: false, code: 'LOCK_GUARD_LOST', reason: lockRes.getGuardLossInfo?.()?.reason || 'guard_lost' }));
      process.exit(1);
    }
    console.log(
      JSON.stringify({
        ok: true,
        mode: 'headless-once',
        version,
        isolated: true,
        conversationCount: snap.sessionCount,
        current: snap.current
          ? {
              conversationId: snap.current.conversationId,
              requests: snap.current.requestCount,
              peakContextTokens: snap.current.peakContextTokens,
              timingQuality: snap.current.timingQuality,
              pricingStatus: snap.current.pricingStatus,
              weightedCacheRate: snap.current.weightedCacheRate,
            }
          : null,
        stats: snap.storeStats,
      })
    );
  } finally {
    service.stop({ truncate: !guardLostDuringOnce });
    lockRes.release();
  }
}

async function spawnNativeWindow(command, args, { onReady, onState, onReloaded, onNavCompleted, onUiDataApplied, onShutdownHub, onRetryRecovery, onClosed, onExit }) {
  const child = spawn(command, args, {
    detached: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdoutBuf = '';
  let errBuf = '';
  let closedNotified = false;
  let closingStateSeen = false;
  let exited = false;
  let exitCodeVal = null;
  let resolveExit = null;
  const exitPromise = new Promise((r) => { resolveExit = r; });

  const handleLine = (raw) => {
    const line = String(raw || '').trim();
    if (!line) return;
    if (line.startsWith('READY:')) {
      const hwndStr = line.slice(6).trim();
      const hwndVal = /^\d+$/.test(hwndStr) ? hwndStr : null;
      onReady?.(child.pid || null, hwndVal);
      return;
    }
    if (line.startsWith('RELOADED:')) {
      onReloaded?.(line.slice(9).trim());
      return;
    }
    if (line.startsWith('NAV_COMPLETED:')) {
      try {
        onNavCompleted?.(JSON.parse(line.slice(14).trim()));
      } catch {
        onNavCompleted?.({ ok: false, raw: line.slice(14).trim() });
      }
      return;
    }
    if (line.startsWith('UI_DATA_APPLIED:')) {
      try {
        onUiDataApplied?.(JSON.parse(line.slice(16).trim()));
      } catch {
        onUiDataApplied?.({ raw: line.slice(16).trim() });
      }
      return;
    }
    if (line.startsWith('STATE:')) {
      const parsed = parseHostStateLine(line);
      if (parsed) {
        if (parsed.closing) closingStateSeen = true;
        onState?.(parsed.patch, { closing: parsed.closing });
      }
      return;
    }
    if (line === 'CMD:SHUTDOWN_HUB') {
      onShutdownHub?.();
      return;
    }
    if (line === 'CMD:RETRY_RECOVERY') {
      onRetryRecovery?.();
      return;
    }
    if (line === 'CLOSED') {
      closedNotified = true;
      onClosed?.();
    }
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => {
    stdoutBuf += String(chunk);
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const l of lines) handleLine(l);
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk) => {
    if (errBuf.length < 2048) errBuf += String(chunk);
  });

  const ready = await new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(Boolean(child.pid && !child.killed && !exited)), 4000);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      if (String(chunk).includes('READY:')) finish(true);
    });
    child.once('error', () => {
      exited = true;
      resolveExit?.({ exited: true, code: -1, closedNotified, closingStateSeen });
      finish(false);
    });
    child.once('exit', (code) => {
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf);
        stdoutBuf = '';
      }
      exited = true;
      exitCodeVal = code;
      if (!settled) finish(false);
      resolveExit?.({ exited: true, code, closedNotified, closingStateSeen });
      onExit?.(code, closedNotified);
    });
  });

  return {
    child,
    ready,
    errBuf: errBuf.trim(),
    isExited: () => exited || child.exitCode !== null,
    getClosingStateSeen: () => closingStateSeen,
    getClosedNotified: () => closedNotified,
    sendCommand: (line) => {
      if (exited || child.killed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return { ok: false, reason: 'pipe_unavailable' };
      }
      try {
        child.stdin.write(`${String(line).replace(/[\r\n]/g, '')}\n`, 'utf8');
        return { ok: true };
      } catch {
        return { ok: false, reason: 'pipe_write_failed' };
      }
    },
    // C-16: ZERO force-kill! Return explicit { ok, reason } so supervisor degrades conservatively if pipe is broken.
    closeWindow: () => {
      if (exited || child.exitCode !== null) {
        return { ok: true, alreadyExited: true };
      }
      if (child.killed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return { ok: false, reason: 'pipe_unavailable' };
      }
      try {
        child.stdin.write('CLOSE\n', 'utf8');
        return { ok: true, reason: 'close_sent' };
      } catch {
        return { ok: false, reason: 'pipe_write_failed' };
      }
    },
    waitForExit: async (timeoutMs = 3000) => {
      if (exited || child.exitCode !== null) {
        return { exited: true, code: exitCodeVal ?? child.exitCode, closedNotified, closingStateSeen };
      }
      let timer = null;
      return Promise.race([
        exitPromise.finally(() => { if (timer) clearTimeout(timer); }),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            resolve({ exited: false, code: null, closedNotified, closingStateSeen });
          }, Math.max(100, Number(timeoutMs) || 3000));
          timer.unref?.();
        }),
      ]);
    },
  };
}

async function runDesktopHost(opts, pathOpts, version) {
  const dp = getDataPaths(pathOpts);
  const desktopLaunchOrigin = normalizeDesktopLaunchOrigin(opts.launchOrigin, 'unknown');
  const client = createDaemonClient({ ...pathOpts, launchOrigin: desktopLaunchOrigin });
  const heartbeatMs = opts.heartbeatIntervalMs || DESKTOP_HEARTBEAT_INTERVAL_MS;
  let handedOffFrom = null;
  let handoffWarning = null;
  let handoffStateDrained = null;
  let handoffAckStatus = null;

  // Exclusive desktop window lock (does NOT touch monitor/runtime.lock!)
  let desktopLock = acquireNamedLock(dp.desktopWindowLockFile, {
    ...pathOpts,
    mode: 'desktop_window',
    launchOrigin: desktopLaunchOrigin,
    version,
    windowMode: opts.mode || 'console',
  });
  if (!desktopLock.acquired) {
    if (isLockGuardUnavailableResult(desktopLock)) {
      console.error(
        JSON.stringify({
          ok: false,
          code: 'LOCK_GUARD_UNAVAILABLE',
          lockFile: dp.desktopWindowLockFile,
          ownerMode: desktopLock.ownerMode || null,
          reason: desktopLock.reason || 'lock_guard_unavailable',
          guardFailureReason: desktopLock.guardFailureReason || null,
          guardFailureDetail: desktopLock.guardFailureDetail || null,
        })
      );
      process.exit(1);
    }
    const existingLock = desktopLock.existingLock;
    if (!existingLock) {
      console.error(
        JSON.stringify({
          ok: false,
          code: 'DESKTOP_LOCK_UNAVAILABLE',
          lockFile: dp.desktopWindowLockFile,
          reason: desktopLock.reason || 'lock_not_acquired',
        })
      );
      process.exit(1);
    }
    const existingLaunchOrigin = normalizeDesktopLaunchOrigin(existingLock?.launchOrigin, 'unknown');

    // A-R.D: External launch encountering IDE-bound (or unknown) desktop -> controlled graceful handoff (NO force-kill!)
    if (desktopLaunchOrigin === 'external' && existingLaunchOrigin !== 'external') {
      let handoffFailedReason = null;
      let closeRes = null;
      const handoffTimeoutMs = Number.isFinite(Number(process.env.CONTEXT_CACHE_HANDOFF_TIMEOUT_MS))
        ? Math.max(300, Math.min(15_000, Number(process.env.CONTEXT_CACHE_HANDOFF_TIMEOUT_MS)))
        : DEFAULT_CLOSE_DESKTOP_TIMEOUT_MS;
      const conn = await client.ensureConnected({ autoStart: false, explicitUserOpen: false }).catch(() => ({ ok: false, code: 'DAEMON_UNREACHABLE' }));
      if (!conn.ok) {
        handoffFailedReason = conn.code || 'DAEMON_UNREACHABLE';
      } else {
        closeRes = await client.closeDesktop({ reason: 'handoff_to_external', timeoutMs: handoffTimeoutMs }).catch(() => ({ ok: false, code: 'HANDOFF_RPC_FAILED' }));
        if (closeRes.stateDrained !== undefined && closeRes.stateDrained !== null) {
          handoffStateDrained = Boolean(closeRes.stateDrained);
        }
        if (closeRes.ok) {
          handoffAckStatus = 'acked_ok';
        } else {
          // Distinguish "old window exited & released lock, but state save failed" vs "timeout/lost ACK" vs "old window failed to exit"!
          if (closeRes.code === 'STATE_DRAIN_FAILED' && closeRes.closed === true && closeRes.windowExited === true) {
            handoffAckStatus = 'acked_drain_failed';
            handoffWarning = {
              code: 'STATE_DRAIN_FAILED',
              stateDrained: false,
              windowExited: true,
              lateAck: false,
              message: '旧窗口已关闭并释放锁，但最后状态保存未完成；已按旧保存状态接管，请核对窗口位置/尺寸。',
              drainError: closeRes.drainError || null,
            };
            process.stderr.write(JSON.stringify({ ok: false, code: 'HANDOFF_STATE_DRAIN_FAILED', windowExited: true, stateDrained: false, lateAck: false, drainError: closeRes.drainError || null }) + '\n');
          } else {
            handoffFailedReason = closeRes.code || 'HANDOFF_CLOSE_FAILED';
          }
        }
      }

      // Poll up to 4500ms for desktop-window.lock to be released cleanly by old instance
      const deadline = Date.now() + 4500;
      let reacquired = false;
      while (Date.now() < deadline) {
        const st = getNamedLockStatus(dp.desktopWindowLockFile);
        if (!st.running) {
          desktopLock = acquireNamedLock(dp.desktopWindowLockFile, {
            ...pathOpts,
            mode: 'desktop_window',
            launchOrigin: 'external',
            version,
            windowMode: opts.mode || 'console',
          });
          if (desktopLock.acquired) {
            reacquired = true;
            handedOffFrom = existingLaunchOrigin;
            break;
          }
          if (isLockGuardUnavailableResult(desktopLock)) {
            console.error(
              JSON.stringify({
                ok: false,
                code: 'LOCK_GUARD_UNAVAILABLE',
                lockFile: dp.desktopWindowLockFile,
                reason: desktopLock.reason || 'lock_guard_unavailable',
                guardFailureReason: desktopLock.guardFailureReason || null,
                guardFailureDetail: desktopLock.guardFailureDetail || null,
              })
            );
            process.exit(1);
          }
        }
        await sleep(120);
      }

      if (reacquired && !handoffWarning && (!closeRes || !closeRes.ok)) {
        // C-24: NEVER silently succeed when close/ACK timed out, failed, or was lost!
        let cmdStatus = null;
        if (conn?.ok && closeRes?.commandId) {
          cmdStatus = await client.getDesktopControlStatus(closeRes.commandId).catch(() => null);
        }
        if (cmdStatus?.ok && cmdStatus.status === 'late_acked' && cmdStatus.ack) {
          const lateAck = cmdStatus.ack;
          const lateDrained = lateAck.stateDrained !== undefined && lateAck.stateDrained !== null ? Boolean(lateAck.stateDrained) : null;
          handoffStateDrained = lateDrained;
          if (lateDrained === false) {
            handoffAckStatus = 'late_ack_drain_failed';
            handoffWarning = {
              code: 'STATE_DRAIN_FAILED',
              stateDrained: false,
              windowExited: lateAck.windowExited !== undefined ? Boolean(lateAck.windowExited) : Boolean(lateAck.closed),
              lateAck: true,
              message: '旧窗口超时后迟到回执报告状态保存失败；已按旧保存状态接管，请核对窗口位置/尺寸。',
              drainError: lateAck.drainError || null,
            };
            process.stderr.write(JSON.stringify({ ok: false, code: 'HANDOFF_STATE_DRAIN_FAILED', lateAck: true, windowExited: handoffWarning.windowExited, stateDrained: false, drainError: lateAck.drainError || null }) + '\n');
          } else if (lateAck.closed && lateAck.windowExited !== false && lateDrained === true) {
            handoffAckStatus = 'late_ack_ok';
            handoffWarning = {
              code: 'HANDOFF_LATE_ACK',
              stateDrained: true,
              windowExited: true,
              lateAck: true,
              message: '旧窗口退出与状态保存回执在超时后迟到确认；已安全接管。',
            };
            process.stderr.write(JSON.stringify({ ok: true, code: 'HANDOFF_LATE_ACK', lateAck: true, windowExited: true, stateDrained: true }) + '\n');
          } else {
            handoffAckStatus = 'late_ack_incomplete';
            handoffWarning = {
              code: 'HANDOFF_SAVE_UNCONFIRMED',
              stateDrained: lateDrained,
              windowExited: lateAck.windowExited !== undefined ? Boolean(lateAck.windowExited) : null,
              lateAck: true,
              message: '旧窗口已释放锁，但迟到回执未完整确认关闭或状态保存；已按旧保存状态接管。',
            };
            process.stderr.write(JSON.stringify({ ok: false, code: 'HANDOFF_SAVE_UNCONFIRMED', lateAck: true, stateDrained: lateDrained, lockReleased: true }) + '\n');
          }
        } else {
          handoffAckStatus = 'ack_missing_lock_released';
          handoffStateDrained = null;
          handoffWarning = {
            code: 'HANDOFF_SAVE_UNCONFIRMED',
            stateDrained: null,
            windowExited: null,
            ackLost: true,
            lockReleased: true,
            priorReason: handoffFailedReason || closeRes?.code || 'CLOSE_TIMEOUT',
            message: '旧窗口已释放锁，但未收到关闭确认回执；状态保存未确认，已按旧保存状态接管，请核对窗口位置/尺寸。',
          };
          process.stderr.write(JSON.stringify({ ok: false, code: 'HANDOFF_SAVE_UNCONFIRMED', ackLost: true, lockReleased: true, stateDrained: null, priorReason: handoffWarning.priorReason }) + '\n');
        }
      }

      if (!reacquired) {
        const latestLock = getNamedLockStatus(dp.desktopWindowLockFile).lock || existingLock;
        const act = activateStandaloneMonitor(latestLock);
        const tier = existingLaunchOrigin === 'ide_mcp' ? 'host_bound' : 'unknown';
        const ackStatus = closeRes?.code === 'CLOSE_TIMEOUT' ? 'ack_missing_lock_held' : (closeRes?.code || 'handoff_incomplete');
        console.log(
          JSON.stringify({
            ok: false,
            code: 'HOST_BOUND_DESKTOP_ACTIVE',
            alreadyRunning: true,
            activated: act.activated,
            existingLaunchOrigin,
            lifecycleTier: tier,
            handoffFailedReason: handoffFailedReason || 'HANDOFF_LOCK_STILL_HELD',
            handoffAckStatus: ackStatus,
            saveUnconfirmed: true,
            ...(closeRes ? {
              oldWindowClosed: Boolean(closeRes.closed),
              oldWindowExited: closeRes.windowExited !== undefined ? Boolean(closeRes.windowExited) : Boolean(closeRes.closed),
              stateDrained: closeRes.stateDrained !== undefined ? closeRes.stateDrained : null,
            } : {}),
            userActionRequired: '当前运行中的桌面由 IDE 启动且受 IDE 生命周期约束，自动交接未完成；请先手动关闭该桌面窗口，再从外部快捷方式重新启动。',
            existingPid: latestLock?.pid ?? null,
          })
        );
        process.exit(1);
      }
    } else {
      const act = activateStandaloneMonitor(existingLock);
      const h = await client.health({ autoStart: false }).catch(() => ({ ok: false }));
      const daemonLaunchOrigin = h?.ok ? normalizeLaunchOrigin(h.daemonLaunchOrigin, 'unknown') : 'unknown';
      const lifecycleTier = deriveEffectiveLifecycleTier({ desktopLaunchOrigin: existingLaunchOrigin, daemonLaunchOrigin });
      console.log(
        JSON.stringify({
          ok: true,
          alreadyRunning: true,
          action: 'focused_existing',
          ownerMode: 'desktop_window',
          activated: act.activated,
          reason: act.reason,
          existingLaunchOrigin,
          lifecycleTier,
          existingPid: existingLock?.pid ?? null,
        })
      );
      process.exit(0);
    }
  }

  // Check cross-version R1 runtime.lock honestly before connecting (C-07)
  const runtimeLock = getRuntimeWindowLockStatus(pathOpts);
  if (runtimeLock.running && (runtimeLock.mode === 'standalone' || runtimeLock.mode === 'legacy_popout')) {
    const act = activateStandaloneMonitor(runtimeLock.lock);
    desktopLock.release();
    console.log(
      JSON.stringify({
        ok: false,
        code: 'LEGACY_WRITER_ACTIVE',
        alreadyRunning: true,
        ownerMode: runtimeLock.mode,
        activated: act.activated,
        reason: act.reason,
        existingPid: runtimeLock.lock?.pid ?? null,
      })
    );
    process.exit(1);
  }

  let leaseId = null;
  let daemonPort = null;
  let currentUiToken = null;
  let previousUiToken = null;
  let reloadCount = 0;
  const emitSessionProbe = process.env.CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE === '1';
  // Isolated test-only fault injection (requires explicit CONTEXT_CACHE_DATA_DIR override)
  const testFaultMode = process.env.CONTEXT_CACHE_DATA_DIR && process.env.CONTEXT_CACHE_TEST_FAULT
    ? String(process.env.CONTEXT_CACHE_TEST_FAULT).trim()
    : null;
  const testCloseTimeoutMs = process.env.CONTEXT_CACHE_DATA_DIR && Number.isFinite(Number(process.env.CONTEXT_CACHE_TEST_CLOSE_TIMEOUT_MS))
    ? Math.max(200, Math.min(10_000, Number(process.env.CONTEXT_CACHE_TEST_CLOSE_TIMEOUT_MS)))
    : null;
  const testDrainTimeoutMs = process.env.CONTEXT_CACHE_DATA_DIR && Number.isFinite(Number(process.env.CONTEXT_CACHE_TEST_DRAIN_TIMEOUT_MS))
    ? Math.max(200, Math.min(10_000, Number(process.env.CONTEXT_CACHE_TEST_DRAIN_TIMEOUT_MS)))
    : null;
  const hashToken12 = (tok) => (tok ? crypto.createHash('sha256').update(String(tok)).digest('hex').slice(0, 12) : null);
  const probeUiTokenStatus = async (port, tok) => {
    if (!port || !tok) return 0;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(tok)}`);
      return r.status;
    } catch {
      return 0;
    }
  };
  let currentDaemonLaunchOrigin = 'unknown';
  let currentLifecycleTier = deriveEffectiveLifecycleTier({ desktopLaunchOrigin, daemonLaunchOrigin: 'unknown' });
  let windowHandle = null;
  let heartbeatTimer = null;
  let controlLoopActive = false;
  let shuttingDown = false;
  // C-11: Strictly separate native window lifetime generation vs daemon recovery generation
  const windowGeneration = 1;
  let daemonGeneration = 1;
  let popoutStateQueue = null;
  let lastObservedPopoutPatch = null;
  let recoveryBufferedPopoutPatch = null;

  const emitHostStatus = (fsmStatus) => {
    const payload = {
      state: fsmStatus.state,
      attempt: fsmStatus.attempt,
      maxAttempts: fsmStatus.maxAttempts,
      code: fsmStatus.code,
      message: fsmStatus.message,
      canRetry: Boolean(fsmStatus.canRetry),
      lifecycleTier: currentLifecycleTier,
      desktopLaunchOrigin,
      daemonLaunchOrigin: currentDaemonLaunchOrigin,
    };
    if (windowHandle) {
      windowHandle.sendCommand(`HOST_STATUS:${JSON.stringify(payload)}`);
    }
    if (opts.noWindow || opts.headless) {
      process.stderr.write(`HOST_STATUS:${JSON.stringify(payload)}\n`);
    }
  };

  // C-12: Explicit 6-state recovery FSM with hard DEGRADED_EXHAUSTED latch
  const recoveryFsm = createDesktopRecoveryFsm({
    backoffMs: opts.retryBackoffMs || CRASH_RETRY_BACKOFF_MS,
    windowMs: opts.retryWindowMs || CRASH_RETRY_WINDOW_MS,
    onStateChange: (status) => {
      emitHostStatus(status);
      if (status.state === RECOVERY_STATES.DEGRADED_EXHAUSTED) {
        process.stderr.write(JSON.stringify({ ok: false, code: 'DAEMON_RECOVERY_EXHAUSTED', attempt: status.attempt, maxAttempts: status.maxAttempts }) + '\n');
      }
    },
  });

  // C-21: Strict precedence EXITING > USER_SHUTDOWN > PAUSED_MAINTENANCE > DEGRADED_EXHAUSTED > RECOVERING > RUNNING
  const checkRecoveryInterrupt = () => {
    if (shuttingDown) return 'exit';
    const intent = client.readShutdownIntent();
    if (intent && intent.reason === 'user_shutdown') return 'user_shutdown';
    if (client.checkMaintenanceLock()) return 'maintenance';
    if (intent && intent.reason === 'maintenance') return 'maintenance';
    return null;
  };

  let closingRemoteCmdId = null;

  const cleanupAndExit = async (
    exitCode = 0,
    {
      releaseReason = 'user_closed',
      skipLeaseRelease = false,
      finalPopoutPatch = null,
      ackCommandId = null,
      ackReason = null,
      windowCloseTimeoutMs = 2800,
    } = {}
  ) => {
    if (shuttingDown) return;
    const isHandoff = releaseReason === 'handoff_to_external';

    // C-16: For handoff / remote close, FIRST close native window gracefully and WAIT for exit + closing STATE!
    // Never force-kill and never release lock/ACK closed:true while the old window is still alive!
    let windowExited = true;
    if (windowHandle && !windowHandle.isExited()) {
      if (isHandoff && testFaultMode === 'pipe_unavailable') {
        try { windowHandle.child?.stdin?.destroy(); } catch {}
      }
      const sendRes = (isHandoff && testFaultMode === 'close_timeout')
        ? { ok: true, reason: 'close_suppressed_for_fault_test' }
        : windowHandle.closeWindow();
      if (!sendRes.ok) {
        if (isHandoff) {
          process.stderr.write(JSON.stringify({ ok: false, code: 'HANDOFF_PIPE_UNAVAILABLE', reason: sendRes.reason }) + '\n');
          if (ackCommandId) {
            await client.ackDesktopControl(ackCommandId, {
              closed: false,
              windowExited: false,
              stateDrained: false,
              handoffComplete: false,
              reason: sendRes.reason || 'pipe_unavailable',
            }).catch(() => {});
          }
          return; // Abort handoff conservatively; keep lock & window intact!
        }
        windowExited = false;
        process.stderr.write(JSON.stringify({ ok: false, code: 'WINDOW_CLOSE_PIPE_UNAVAILABLE', reason: sendRes.reason }) + '\n');
      } else {
        const waitRes = await windowHandle.waitForExit(windowCloseTimeoutMs);
        windowExited = Boolean(waitRes.exited);
        if (!windowExited && isHandoff) {
          process.stderr.write(JSON.stringify({ ok: false, code: 'HANDOFF_WINDOW_CLOSE_TIMEOUT' }) + '\n');
          if (ackCommandId) {
            await client.ackDesktopControl(ackCommandId, {
              closed: false,
              windowExited: false,
              stateDrained: false,
              handoffComplete: false,
              reason: 'window_close_timeout',
            }).catch(() => {});
          }
          return; // Abort handoff conservatively; zero force-kill, lock stays owned!
        }
      }
    }

    if (shuttingDown) return;
    shuttingDown = true;
    recoveryFsm.markExiting(releaseReason);
    controlLoopActive = false;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    // Drain final window state (including any closing:true STATE emitted by OnFormClosing BEFORE exit!)
    let stateDrained = true;
    let drainError = null;
    if (popoutStateQueue && !skipLeaseRelease && leaseId) {
      const effectiveFinal = finalPopoutPatch || lastObservedPopoutPatch;
      const mergedFinal = recoveryBufferedPopoutPatch
        ? { ...recoveryBufferedPopoutPatch, ...(effectiveFinal || {}) }
        : effectiveFinal;
      recoveryBufferedPopoutPatch = null;
      const drainRes = await popoutStateQueue.drain({
        finalPatch: mergedFinal,
        generation: daemonGeneration,
        timeoutMs: testDrainTimeoutMs || 3000,
      });
      stateDrained = Boolean(drainRes.ok);
      if (!drainRes.ok) {
        drainError = {
          code: 'POPOUT_STATE_DRAIN_INCOMPLETE',
          timedOut: Boolean(drainRes.timedOut),
          pendingKeys: Array.isArray(drainRes.pendingKeys) ? drainRes.pendingKeys : [],
        };
        process.stderr.write(JSON.stringify({ ok: false, ...drainError }) + '\n');
      }
    }

    // ACK control command ONLY after window exit & state drain!
    // C-16: Explicitly distinguish window exit vs state drain vs full handoff completion.
    if (ackCommandId) {
      await client.ackDesktopControl(ackCommandId, {
        closed: windowExited,
        reason: ackReason || releaseReason,
        stateDrained,
        windowExited,
        handoffComplete: Boolean(windowExited && stateDrained),
        ...(drainError ? { drainError } : {}),
      }).catch(() => {});
    }

    windowHandle = null;
    // If window already exited (even if stateDrained=false), we MUST release lease & lock so takeover never deadlocks!
    if (!skipLeaseRelease && leaseId) {
      try { await client.releaseLease(leaseId, releaseReason); } catch {}
      leaseId = null;
    }
    desktopLock.release();
    process.exit(exitCode);
  };

  process.on('SIGINT', () => cleanupAndExit(0, { releaseReason: 'user_closed' }));
  process.on('SIGTERM', () => cleanupAndExit(0, { releaseReason: 'user_closed' }));

  const acquireSessionAndUiUrl = async ({ explicitUserOpen = false, includePrefs = false } = {}) => {
    // C-21: Check interrupt BEFORE creating/acquiring lease during recovery!
    if (!explicitUserOpen) {
      const pre = checkRecoveryInterrupt();
      if (pre === 'user_shutdown') return { ok: false, code: 'DAEMON_USER_SHUTDOWN' };
      if (pre === 'maintenance') return { ok: false, code: 'MAINTENANCE_LOCKED' };
    }
    const leaseRes = await client.acquireLease(
      {
        kind: 'desktop',
        visible: true,
        launchOrigin: desktopLaunchOrigin,
        includeUiSession: true,
        ...(includePrefs ? { includePrefs: true } : {}),
      },
      { autoStart: true, explicitUserOpen }
    );
    if (!leaseRes.ok) return leaseRes;
    if (!explicitUserOpen) {
      const mid = checkRecoveryInterrupt();
      if (mid === 'user_shutdown') {
        await client.releaseLease(leaseRes.leaseId, 'aborted_by_user_shutdown').catch(() => {});
        return { ok: false, code: 'DAEMON_USER_SHUTDOWN' };
      }
      if (mid === 'maintenance') {
        await client.releaseLease(leaseRes.leaseId, 'aborted_by_maintenance').catch(() => {});
        return { ok: false, code: 'MAINTENANCE_LOCKED' };
      }
    }
    leaseId = leaseRes.leaseId;
    currentDaemonLaunchOrigin = normalizeLaunchOrigin(leaseRes.daemonLaunchOrigin, 'unknown');
    currentLifecycleTier = deriveEffectiveLifecycleTier({
      desktopLaunchOrigin,
      daemonLaunchOrigin: currentDaemonLaunchOrigin,
    });
    let uiRes;
    if (leaseRes.uiSessionToken && leaseRes.url && leaseRes.port) {
      uiRes = {
        ok: true,
        port: leaseRes.port,
        uiSessionToken: leaseRes.uiSessionToken,
        url: leaseRes.url,
      };
    } else {
      uiRes = await client.issueUiSession(leaseId);
      if (!uiRes.ok) return uiRes;
      if (!explicitUserOpen) {
        const post = checkRecoveryInterrupt();
        if (post === 'user_shutdown') {
          await client.releaseLease(leaseId, 'aborted_by_user_shutdown').catch(() => {});
          return { ok: false, code: 'DAEMON_USER_SHUTDOWN' };
        }
        if (post === 'maintenance') {
          await client.releaseLease(leaseId, 'aborted_by_maintenance').catch(() => {});
          return { ok: false, code: 'MAINTENANCE_LOCKED' };
        }
      }
    }
    if (currentUiToken && currentUiToken !== uiRes.uiSessionToken) {
      previousUiToken = currentUiToken;
    }
    currentUiToken = uiRes.uiSessionToken || null;
    daemonPort = uiRes.port;
    return {
      ok: true,
      leaseId,
      port: uiRes.port,
      url: uiRes.url,
      daemonLaunchOrigin: currentDaemonLaunchOrigin,
      effectiveLifecycleTier: currentLifecycleTier,
      prefs: leaseRes.prefs || null,
      fieldRevs: leaseRes.fieldRevs || null,
    };
  };

  const makeRecoveryHooks = () => ({
    sleepFn: (ms) => sleep(ms),
    checkInterrupt: checkRecoveryInterrupt,
    attemptFn: async () => {
      client.invalidateConnection();
      const next = await acquireSessionAndUiUrl({ explicitUserOpen: false });
      if (!next.ok || !next.url) {
        return { ok: false, code: next.code || 'RECOVERY_ATTEMPT_FAILED', error: next.error };
      }
      if (popoutStateQueue) {
        const freshPrefs = await client.rpc('monitor_prefs_manage', { op: 'get' }, { leaseId, safeRead: true }).catch(() => null);
        const nextRev = freshPrefs?.fieldRevs?.['desktop.popout'] ?? freshPrefs?.prefs?.fieldRevs?.['desktop.popout'] ?? null;
        popoutStateQueue.setGenerationAndRev(daemonGeneration, nextRev);
        // C-11: Flush any STATE events observed while the native window remained alive during recovery!
        if (recoveryBufferedPopoutPatch) {
          const flushed = recoveryBufferedPopoutPatch;
          recoveryBufferedPopoutPatch = null;
          popoutStateQueue.enqueue(flushed, { generation: daemonGeneration });
        }
      }
      const nativeUrl = `${next.url}&native=1&reconnected=1`;
      const valid = validateLoopbackMonitorUrl(nativeUrl, { expectedPort: next.port, expectedPath: '/' });
      if (valid.ok && windowHandle) {
        windowHandle.sendCommand(`RELOAD_URL:${valid.url}`);
      }
      if (emitSessionProbe) {
        const oldStatus = previousUiToken ? await probeUiTokenStatus(next.port, previousUiToken) : null;
        const newStatus = currentUiToken ? await probeUiTokenStatus(next.port, currentUiToken) : null;
        process.stdout.write(
          `SESSION_PROBE:${JSON.stringify({
            phase: 'recovered',
            port: next.port,
            oldTokenHash12: hashToken12(previousUiToken),
            newTokenHash12: hashToken12(currentUiToken),
            tokensDistinct: Boolean(previousUiToken && currentUiToken && previousUiToken !== currentUiToken),
            oldTokenStatus: oldStatus,
            newTokenStatus: newStatus,
          })}\n`
        );
      }
      if (windowHandle?.child?.pid) {
        const evName = `${STANDALONE_FOCUS_EVENT_PREFIX}${windowHandle.child.pid}`;
        await client.updateDesktopFocusEvent(leaseId, { focusEventName: evName, hostPid: windowHandle.child.pid }).catch(() => {});
      }
      return { ok: true };
    },
  });

  const recoverDaemon = async ({ isManualRetry = false } = {}) => {
    if (shuttingDown) return;
    if (!isManualRetry && !recoveryFsm.canAutoRecover()) return;
    if (isManualRetry && recoveryFsm.isRecoveryInFlight()) return;

    // Invalidate callbacks from old daemon generation before launching recovery attempts (C-11)
    const prevInterrupt = checkRecoveryInterrupt();
    if (prevInterrupt === 'user_shutdown') {
      recoveryFsm.markUserShutdown('intent_before_recover');
      await cleanupAndExit(0, { skipLeaseRelease: true });
      return;
    }
    if (prevInterrupt === 'maintenance') {
      recoveryFsm.markMaintenancePaused('maintenance_before_recover');
      return;
    }

    daemonGeneration = popoutStateQueue ? popoutStateQueue.invalidateCallbacks() : daemonGeneration + 1;
    const res = isManualRetry
      ? await recoveryFsm.manualRetry(makeRecoveryHooks())
      : await recoveryFsm.runRecovery(makeRecoveryHooks());

    if (res?.reason === 'user_shutdown') {
      await cleanupAndExit(0, { skipLeaseRelease: true });
    }
  };

  const triggerManualRetry = () => {
    if (shuttingDown) return;
    void recoverDaemon({ isManualRetry: true });
  };

  const startControlLoop = () => {
    if (controlLoopActive) return;
    controlLoopActive = true;
    (async () => {
      while (controlLoopActive && !shuttingDown) {
        // C-21: Always honor USER_SHUTDOWN even while in PAUSED_MAINTENANCE or DEGRADED_EXHAUSTED!
        const intr = checkRecoveryInterrupt();
        if (intr === 'user_shutdown') {
          recoveryFsm.markUserShutdown('intent_observed_in_control_loop');
          await cleanupAndExit(0, { skipLeaseRelease: true });
          break;
        }
        const st = recoveryFsm.getState();
        if (st === RECOVERY_STATES.EXITING || st === RECOVERY_STATES.USER_SHUTDOWN) break;
        if (!leaseId || st !== RECOVERY_STATES.RUNNING) {
          await sleep(250);
          continue;
        }
        const res = await client.waitDesktopControl(leaseId, 12_000);
        if (shuttingDown) break;
        if (!res.ok) {
          if (res.code === 'DAEMON_USER_SHUTDOWN') {
            recoveryFsm.markUserShutdown('control_loop_410');
            await cleanupAndExit(0, { skipLeaseRelease: true });
            break;
          }
          if (res.code === 'MAINTENANCE_LOCKED') {
            const after = checkRecoveryInterrupt();
            if (after === 'user_shutdown') {
              recoveryFsm.markUserShutdown('control_loop_shutdown_over_maint');
              await cleanupAndExit(0, { skipLeaseRelease: true });
              break;
            }
            recoveryFsm.markMaintenancePaused('control_loop_maintenance');
            continue;
          }
          if (res.code === 'DAEMON_DRAINING' || res.code === 'LOCK_GUARD_LOST' || res.code === 'DAEMON_DISCONNECTED' || res.code === 'LEASE_EXPIRED') {
            await recoverDaemon();
            continue;
          }
          await sleep(300);
          continue;
        }
        const cmd = res.command;
        if (!cmd) continue;
        if (cmd.command === 'close_desktop') {
          const reason = cmd.payload?.reason === 'handoff_to_external' ? 'handoff_to_external' : 'user_closed';
          closingRemoteCmdId = cmd.id;
          await cleanupAndExit(0, {
            releaseReason: reason,
            ackCommandId: cmd.id,
            ackReason: reason,
            finalPopoutPatch: lastObservedPopoutPatch,
            windowCloseTimeoutMs: testCloseTimeoutMs || 2800,
          });
          closingRemoteCmdId = null;
          if (shuttingDown) break;
          continue;
        }
        if (cmd.command === 'shutdown_hub') {
          recoveryFsm.markUserShutdown('remote_shutdown_hub');
          await cleanupAndExit(0, {
            skipLeaseRelease: true,
            ackCommandId: cmd.id,
            ackReason: 'shutdown_hub',
          });
          break;
        }
      }
    })().catch(() => {});
  };

  if (typeof desktopLock.onGuardLost === 'function') {
    desktopLock.onGuardLost((info) => {
      if (shuttingDown) return;
      process.stderr.write(
        JSON.stringify({
          ok: false,
          code: 'DESKTOP_LOCK_GUARD_LOST',
          reason: info?.reason || 'guard_lost',
          guardPid: info?.guardPid ?? null,
        }) + '\n'
      );
      void cleanupAndExit(1, { releaseReason: 'desktop_lock_guard_lost' });
    });
  }

  // Pre-verify compiled Win32 floating-host binary path before/alongside daemon handshake (skips in headless mode)
  const precheckedWinHostExe = !opts.noWindow && !opts.headless ? ensureCompiledWinHostExe({ dataDir: dp.dataDir }) : null;

  // Initial connect & merged lease + uiSession + prefs handshake (explicitUserOpen clears any prior user_shutdown latch)
  const initial = await acquireSessionAndUiUrl({ explicitUserOpen: true, includePrefs: true });
  if (!initial.ok) {
    desktopLock.release();
    console.error(JSON.stringify({ ok: false, code: initial.code, error: initial.error || initial.reason }));
    process.exit(1);
  }

  // Use prefs returned by merged handshake when available; fall back to RPC for older daemons
  const prefsRes = initial.prefs
    ? { ok: true, prefs: initial.prefs, fieldRevs: initial.fieldRevs || initial.prefs.fieldRevs || {} }
    : await client.rpc('monitor_prefs_manage', { op: 'get' }, { leaseId, safeRead: true });
  const initialPopoutRev = prefsRes?.fieldRevs?.['desktop.popout'] ?? prefsRes?.prefs?.fieldRevs?.['desktop.popout'] ?? null;
  const popout = prefsRes?.prefs?.desktop?.popout || {};

  popoutStateQueue = createPopoutStateQueue({
    initialRev: initialPopoutRev,
    initialGeneration: daemonGeneration,
    maxRetries: 2,
    writeTimeoutMs: testFaultMode === 'drain_timeout'
      ? Math.max(2500, (testDrainTimeoutMs || 500) * 4)
      : (testDrainTimeoutMs ? Math.max(200, testDrainTimeoutMs) : 2500),
    drainTimeoutMs: testDrainTimeoutMs || 3000,
    getLatestRev: async () => {
      if (!leaseId) return null;
      const fresh = await client.rpc('monitor_prefs_manage', { op: 'get' }, { leaseId, safeRead: true });
      return fresh?.fieldRevs?.['desktop.popout'] ?? fresh?.prefs?.fieldRevs?.['desktop.popout'] ?? null;
    },
    saveRpc: async (popoutPatch, rev) => {
      if (!leaseId) return { ok: false, code: 'NO_ACTIVE_LEASE' };
      if (testFaultMode === 'state_save_fail') {
        return { ok: false, code: 'INJECTED_STATE_SAVE_FAIL', statusCode: 500 };
      }
      if (testFaultMode === 'drain_timeout') {
        await new Promise(() => {}); // intentionally hang to exercise real popoutStateQueue.drain() timeout!
      }
      return client.rpc(
        'monitor_prefs_manage',
        { op: 'update', scope: 'desktop', patch: { popout: popoutPatch }, baseFieldRevs: { 'desktop.popout': rev } },
        { leaseId, safeRead: false }
      );
    },
    onError: (safeErr) => {
      process.stderr.write(JSON.stringify({ ok: false, code: safeErr.code, fields: safeErr.fields }) + '\n');
    },
  });

  const persistPopoutStateCas = (patch) => {
    if (!patch || typeof patch !== 'object') return;
    lastObservedPopoutPatch = { ...(lastObservedPopoutPatch || {}), ...patch };
    if (recoveryFsm.getState() === RECOVERY_STATES.RECOVERING || recoveryFsm.isRecoveryInFlight()) {
      recoveryBufferedPopoutPatch = { ...(recoveryBufferedPopoutPatch || {}), ...patch };
      return;
    }
    if (recoveryFsm.getState() !== RECOVERY_STATES.RUNNING) {
      return;
    }
    popoutStateQueue.enqueue(patch, { generation: daemonGeneration });
  };
  const shared = prefsRes?.prefs?.shared || {};
  const initialMode = opts.mode === 'console' || opts.mode === 'minibar' || opts.mode === 'orb'
    ? opts.mode
    : popout.windowMode || 'console';
  const theme = shared.theme === 'dark' ? 'dark' : 'light';
  const [wRaw, hRaw] = String(popout.size || '560x760').split('x');
  const width = Math.max(360, Math.min(1600, Number(wRaw) || 560));
  const height = Math.max(460, Math.min(1200, Number(hRaw) || 760));

  const startHeartbeat = () => {
    heartbeatTimer = setInterval(async () => {
      if (shuttingDown) return;
      // C-21: Always honor USER_SHUTDOWN even while paused/exhausted
      if (checkRecoveryInterrupt() === 'user_shutdown') {
        recoveryFsm.markUserShutdown('heartbeat_intent_user_shutdown');
        await cleanupAndExit(0, { skipLeaseRelease: true });
        return;
      }
      if (!leaseId || !recoveryFsm.canAutoRecover()) return;
      const r = await client.renewLease(leaseId, { visible: true });
      if (!r.ok) {
        if (r.code === 'DAEMON_USER_SHUTDOWN') {
          recoveryFsm.markUserShutdown('heartbeat_410');
          await cleanupAndExit(0, { skipLeaseRelease: true });
          return;
        }
        if (r.code === 'MAINTENANCE_LOCKED') {
          if (checkRecoveryInterrupt() === 'user_shutdown') {
            recoveryFsm.markUserShutdown('heartbeat_shutdown_over_maint');
            await cleanupAndExit(0, { skipLeaseRelease: true });
            return;
          }
          recoveryFsm.markMaintenancePaused('heartbeat_maintenance');
          return;
        }
        if (r.code === 'DAEMON_DISCONNECTED' || r.code === 'LEASE_EXPIRED' || r.code === 'DAEMON_DRAINING' || r.code === 'LOCK_GUARD_LOST') {
          void recoverDaemon();
        }
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  };

  // Headless desktop-host test mode (no native window)
  if (opts.noWindow || opts.headless) {
    // Allow deterministic manual retry & clean close commands over stdin in headless tests
    if (process.stdin && typeof process.stdin.on === 'function') {
      let inBuf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        inBuf += String(chunk);
        const lines = inBuf.split(/\r?\n/);
        inBuf = lines.pop() ?? '';
        for (const l of lines) {
          const cmd = l.trim();
          if (cmd === 'CMD:RETRY_RECOVERY') triggerManualRetry();
          else if (cmd === 'CMD:CLOSE') void cleanupAndExit(0, { releaseReason: 'user_closed' });
          else if (cmd === 'CMD:STATE') {
            process.stdout.write(`FSM_STATE:${JSON.stringify({ state: recoveryFsm.getState(), status: recoveryFsm.getStatus(), lifecycleTier: currentLifecycleTier, desktopLaunchOrigin, daemonLaunchOrigin: currentDaemonLaunchOrigin, daemonPort, leaseId, history: recoveryFsm.getHistory() })}\n`);
          }
        }
      });
      process.stdin.resume();
    }
    startHeartbeat();
    startControlLoop();
    console.log(
      JSON.stringify({
        ok: true,
        mode: 'desktop-host-headless',
        port: daemonPort,
        leaseId,
        pid: process.pid,
        desktopLaunchOrigin,
        daemonLaunchOrigin: currentDaemonLaunchOrigin,
        effectiveLifecycleTier: currentLifecycleTier,
        lifecycleNotice: buildLifecycleNotice(currentLifecycleTier),
        handedOffFrom,
        handoffStateDrained,
        handoffAckStatus,
        ...(handoffWarning ? { handoffWarning } : {}),
        popoutInitial: {
          windowMode: initialMode,
          size: `${width}x${height}`,
          position: popout.position || null,
          alwaysOnTop: popout.alwaysOnTop !== false,
          maximized: Boolean(popout.maximized),
          miniBarPosition: popout.miniBarPosition || null,
          orbPosition: popout.orbPosition || null,
        },
      })
    );
    return;
  }

  const nativeUrl = `${initial.url}&native=1&topmost=${popout.alwaysOnTop !== false ? '1' : '0'}&theme=${encodeURIComponent(theme)}`;
  const validInitial = validateLoopbackMonitorUrl(nativeUrl, { expectedPort: daemonPort, expectedPath: '/' });
  if (!validInitial.ok) {
    await cleanupAndExit(1, { releaseReason: 'user_closed' });
    return;
  }

  const hostCliArgs = buildWinHostCliArgs({
    nativeUrl: validInitial.url,
    width,
    height,
    position: popout.position || null,
    miniBarPosition: popout.miniBarPosition || null,
    orbPosition: popout.orbPosition || null,
    windowMode: initialMode,
    alwaysOnTop: popout.alwaysOnTop !== false,
    maximized: Boolean(popout.maximized),
    theme,
    userDataDir: dp.standaloneWebView2Dir,
    focusEventPrefix: STANDALONE_FOCUS_EVENT_PREFIX,
  });

  const boundWindowGen = windowGeneration;
  const handleHostCallbacks = {
    onReady: (hostPid, hwnd = null) => {
      if (boundWindowGen !== windowGeneration) return;
      if (hostPid) {
        const focusEventName = `${STANDALONE_FOCUS_EVENT_PREFIX}${hostPid}`;
        desktopLock.update({ hostPid, focusEventName, launchOrigin: desktopLaunchOrigin });
        client.updateDesktopFocusEvent(leaseId, { focusEventName, hostPid }).catch(() => {});
      }
      if (emitSessionProbe) {
        void probeUiTokenStatus(daemonPort, currentUiToken).then((st) => {
          process.stdout.write(
            `SESSION_PROBE:${JSON.stringify({
              phase: 'initial',
              port: daemonPort,
              hostPid,
              hwnd,
              handedOffFrom,
              handoffStateDrained,
              handoffAckStatus,
              ...(handoffWarning ? { handoffWarning } : {}),
              tokenHash12: hashToken12(currentUiToken),
              httpStatus: st,
              popoutInitial: {
                windowMode: initialMode,
                size: `${width}x${height}`,
                position: popout.position || null,
                alwaysOnTop: popout.alwaysOnTop !== false,
                maximized: Boolean(popout.maximized),
                miniBarPosition: popout.miniBarPosition || null,
                orbPosition: popout.orbPosition || null,
              },
            })}\n`
          );
        });
      }
      emitHostStatus(recoveryFsm.getStatus());
    },
    onState: (patch, meta) => {
      if (boundWindowGen !== windowGeneration) return;
      if (emitSessionProbe) {
        process.stdout.write(`WINDOW_STATE_PROBE:${JSON.stringify({ closing: Boolean(meta?.closing), patch })}\n`);
      }
      persistPopoutStateCas(patch);
    },
    onReloaded: (status) => {
      if (boundWindowGen !== windowGeneration) return;
      if (status !== 'nav_failed' && !String(status || '').startsWith('nav_failed')) {
        reloadCount += 1;
        desktopLock.update({ reloadCount, lastReloadAtMs: Date.now() });
      }
      if (emitSessionProbe) {
        process.stdout.write(`SESSION_PROBE:${JSON.stringify({ phase: 'reloaded', reloadStatus: status || 'ok', reloadCount })}\n`);
      }
    },
    onNavCompleted: (info) => {
      if (boundWindowGen !== windowGeneration) return;
      if (emitSessionProbe) {
        process.stdout.write(`SESSION_PROBE:${JSON.stringify({ phase: 'nav_completed', ...info })}\n`);
      }
    },
    onUiDataApplied: (info) => {
      if (boundWindowGen !== windowGeneration) return;
      if (emitSessionProbe) {
        process.stdout.write(`SESSION_PROBE:${JSON.stringify({ phase: 'ui_data_applied', ...info })}\n`);
      }
    },
    onShutdownHub: () => {
      if (shuttingDown) return;
      recoveryFsm.markUserShutdown('ui_shutdown_hub');
      client.shutdown({ confirm: true, reason: 'user_shutdown' }).finally(() => {
        cleanupAndExit(0, { skipLeaseRelease: true });
      });
    },
    onRetryRecovery: () => {
      if (boundWindowGen !== windowGeneration) return;
      triggerManualRetry();
    },
    onClosed: () => {
      if (boundWindowGen !== windowGeneration) return;
      // If a remote close/handoff command is already awaiting waitForExit(), let it drain & ACK once!
      if (closingRemoteCmdId) return;
      cleanupAndExit(0, { releaseReason: 'user_closed', finalPopoutPatch: lastObservedPopoutPatch });
    },
    onExit: (_code, closedNotified) => {
      if (boundWindowGen !== windowGeneration) return;
      if (closingRemoteCmdId) return;
      if (!shuttingDown) {
        cleanupAndExit(closedNotified ? 0 : 1, {
          releaseReason: closedNotified ? 'user_closed' : 'host_exited',
          finalPopoutPatch: closedNotified ? lastObservedPopoutPatch : null,
        });
      }
    },
  };

  // Tier 1: compiled EXE -> Tier 2: PowerShell fallback (both support bidirectional stdin/stdout pipe!)
  const compiledExe = precheckedWinHostExe || ensureCompiledWinHostExe({ dataDir: dp.dataDir });
  if (compiledExe) {
    windowHandle = await spawnNativeWindow(compiledExe, hostCliArgs, handleHostCallbacks);
  }
  if (!windowHandle || !windowHandle.ready) {
    const psArgs = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', WIN_HOST_SCRIPT, ...hostCliArgs];
    windowHandle = await spawnNativeWindow('powershell.exe', psArgs, handleHostCallbacks);
  }
  if (!windowHandle || !windowHandle.ready) {
    process.stderr.write(JSON.stringify({ ok: false, code: 'DESKTOP_LAUNCH_FAILED', error: windowHandle?.errBuf || 'Native host failed to start' }) + '\n');
    await cleanupAndExit(1, { releaseReason: 'user_closed' });
    return;
  }

  startHeartbeat();
  startControlLoop();
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const version = readVersion();
  const pathOpts = buildPathOpts(opts);
  if (opts.headless && opts.once) {
    await runHeadlessOnce(opts, pathOpts, version);
    return;
  }
  await runDesktopHost(opts, pathOpts, version);
}

main().catch((err) => {
  process.stderr.write(`${err?.stack || err?.message || String(err)}\n`);
  process.exit(1);
});
