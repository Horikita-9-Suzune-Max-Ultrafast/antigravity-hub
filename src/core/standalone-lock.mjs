import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { getDataPaths } from './paths.mjs';
import {
  acquireWinLockGuardSessionDetailed,
  getActiveWinLockGuardSession,
  releaseWinLockGuardSessionIfIdle,
} from './win-lock-guard.mjs';

export const STANDALONE_FOCUS_EVENT_PREFIX = 'Local\\AntigravityHubMonitorFocus_';
export const VALID_LAUNCH_ORIGINS = new Set(['external', 'ide_mcp', 'cli', 'unknown']);
const PENDING_LOCK_GRACE_MS = 500;
const CREATION_TIME_TOLERANCE_MS = 2000;

let cachedSelfIdentity = null;

function appendLockAuditEvent(lockFile, entry) {
  const auditPath = process.env.CONTEXT_CACHE_LOCK_AUDIT_LOG;
  if (!auditPath || !String(auditPath).trim()) return;
  try {
    const rec = {
      tsMs: Date.now(),
      pid: process.pid,
      lockBasename: path.basename(String(lockFile || '')),
      ...entry,
    };
    fs.appendFileSync(auditPath, `${JSON.stringify(rec)}\n`, 'utf8');
  } catch {
    // Audit logging is strictly best-effort and must never break lock flow
  }
}

export function normalizeLaunchOrigin(val, fallback = 'unknown') {
  const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
  return VALID_LAUNCH_ORIGINS.has(s) ? s : fallback;
}

export function normalizeDesktopLaunchOrigin(val, fallback = 'unknown') {
  const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
  return s === 'external' || s === 'ide_mcp' || s === 'unknown' ? s : fallback;
}

export function deriveEffectiveLifecycleTier({ desktopLaunchOrigin = 'unknown', daemonLaunchOrigin = 'unknown' } = {}) {
  const desk = normalizeDesktopLaunchOrigin(desktopLaunchOrigin, 'unknown');
  const daem = normalizeLaunchOrigin(daemonLaunchOrigin, 'unknown');
  if (desk === 'external' && daem !== 'ide_mcp') return 'independent';
  if (desk === 'external' && daem === 'ide_mcp') return 'independent_recoverable_daemon';
  if (desk === 'ide_mcp') return 'host_bound';
  return 'unknown';
}

export function buildLifecycleNotice(tier) {
  if (tier === 'independent') {
    return '独立桌面模式：不受 IDE 进程生命周期约束，退出 IDE 后继续运行与监控。';
  }
  if (tier === 'independent_recoverable_daemon') {
    return '独立桌面模式（可恢复核心）：桌面窗口独立于 IDE；若复用的后台核心随 IDE 退出，窗口会保留并自动恢复独立核心。';
  }
  if (tier === 'host_bound') {
    return '受宿主约束模式：当前桌面由 IDE 启动，可能随 IDE 或 language_server 退出而终止；如需跨 IDE 持续运行，请从外部桌面快捷方式启动。';
  }
  return '未确认独立性（可能受启动宿主约束）；如需独立于 IDE 运行，请从外部快捷方式启动。';
}

export function buildFocusEventName(pid, prefix = STANDALONE_FOCUS_EVENT_PREFIX) {
  const num = Number(pid);
  if (!Number.isFinite(num) || num <= 0) return null;
  return `${prefix}${Math.floor(num)}`;
}

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user/elevation
    return err?.code === 'EPERM';
  }
}

/**
 * Query OS-level process identity (creation time + executable base name).
 * Returns { alive: boolean, creationTimeMs: number | null, creationTimeIso: string | null, execName: string | null }.
 * Used to defeat PID-reuse false positives without ever terminating processes.
 */
export function queryProcessIdentity(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) {
    return { alive: false, creationTimeMs: null, creationTimeIso: null, execName: null };
  }
  if (num === process.pid && cachedSelfIdentity) {
    return cachedSelfIdentity;
  }
  if (!isProcessAlive(num)) {
    return { alive: false, creationTimeMs: null, creationTimeIso: null, execName: null };
  }

  if (process.platform === 'win32') {
    const activeGuard = getActiveWinLockGuardSession();
    if (activeGuard) {
      try {
        const gRes = activeGuard.queryProcessIdentity(num);
        if (gRes && gRes.ok) {
          const result = {
            alive: Boolean(gRes.alive),
            creationTimeMs: gRes.creationTimeMs ?? null,
            creationTimeIso: gRes.creationTimeIso ?? null,
            execName: gRes.execName ?? null,
          };
          if (num === process.pid && result.alive) cachedSelfIdentity = result;
          return result;
        }
      } catch {
        // fall through to PowerShell fallback
      }
    }
    const script = [
      '$ErrorActionPreference = "Stop"',
      'try {',
      `  $p = Get-Process -Id ${num} -ErrorAction Stop`,
      '  $t = $p.StartTime.ToUniversalTime().ToString("o")',
      '  $n = $p.ProcessName',
      '  Write-Output ("OK|" + $t + "|" + $n)',
      '} catch {',
      '  Write-Output "ERR"',
      '}',
    ].join('\n');
    try {
      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { encoding: 'utf8', timeout: 3000, windowsHide: true }
      );
      const line = String(res.stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.startsWith('OK|') || l === 'ERR');
      if (line && line.startsWith('OK|')) {
        const parts = line.split('|');
        const iso = parts[1] || null;
        const ms = iso ? Date.parse(iso) : NaN;
        const execName = parts[2] ? String(parts[2]).toLowerCase() : null;
        const result = {
          alive: true,
          creationTimeMs: Number.isFinite(ms) ? ms : null,
          creationTimeIso: iso,
          execName,
        };
        if (num === process.pid) cachedSelfIdentity = result;
        return result;
      }
    } catch {
      // fail closed: PID is alive per kill(0), identity unavailable
    }
  } else if (process.platform === 'linux') {
    try {
      const stat = fs.statSync(`/proc/${num}`);
      let execName = null;
      try {
        execName = path.basename(fs.readlinkSync(`/proc/${num}/exe`)).toLowerCase();
      } catch {
        // ignore
      }
      const result = {
        alive: true,
        creationTimeMs: Math.round(stat.ctimeMs),
        creationTimeIso: new Date(stat.ctimeMs).toISOString(),
        execName,
      };
      if (num === process.pid) cachedSelfIdentity = result;
      return result;
    } catch {
      // ignore
    }
  }

  return { alive: true, creationTimeMs: null, creationTimeIso: null, execName: null };
}

function normalizeExecBaseName(val) {
  if (!val || typeof val !== 'string') return '';
  return path.basename(val.trim()).toLowerCase().replace(/\.exe$/i, '');
}

/**
 * Signal or probe a Windows named EventWaitHandle without spawning heavy loops.
 * Returns { ok: boolean, exists: boolean, error?: string }.
 */
export function touchWindowsFocusEvent(eventName, { signal = true } = {}) {
  if (process.platform !== 'win32' || !eventName || !/^[A-Za-z0-9_\\-]+$/.test(eventName)) {
    return { ok: false, exists: false, error: 'unsupported_or_invalid' };
  }
  const activeGuard = getActiveWinLockGuardSession();
  if (activeGuard) {
    try {
      const gRes = activeGuard.touchEvent(eventName, { signal });
      if (gRes && !gRes.error) {
        return gRes;
      }
    } catch {
      // fall through to PowerShell fallback
    }
  }
  const escaped = eventName.replace(/'/g, "''");
  const action = signal
    ? '$ev.Set() | Out-Null; $ev.Dispose(); Write-Output "SIGNALED"'
    : '$ev.Dispose(); Write-Output "EXISTS"';
  const script = [
    '$ErrorActionPreference = "Stop"',
    'try {',
    `  $ev = [System.Threading.EventWaitHandle]::OpenExisting('${escaped}')`,
    `  ${action}`,
    '} catch [System.Threading.WaitHandleCannotBeOpenedException] {',
    '  Write-Output "MISSING"',
    '} catch {',
    '  Write-Output "ERROR"',
    '}',
  ].join('\n');

  try {
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', timeout: 3000, windowsHide: true }
    );
    const out = String(res.stdout || '').trim();
    if (out.includes('SIGNALED')) return { ok: true, exists: true };
    if (out.includes('EXISTS')) return { ok: true, exists: true };
    if (out.includes('MISSING')) return { ok: false, exists: false };
    return { ok: false, exists: false, error: out || res.stderr || 'event_probe_failed' };
  } catch (err) {
    return { ok: false, exists: false, error: err?.message || String(err) };
  }
}

function parseRawLockText(rawText, mtimeMs, pendingGraceMs = PENDING_LOCK_GRACE_MS) {
  const ageMs = Number.isFinite(mtimeMs) && mtimeMs > 0 ? Math.max(0, Date.now() - mtimeMs) : 0;
  if (!rawText || !rawText.trim()) {
    return {
      exists: true,
      lock: null,
      pendingWrite: ageMs < pendingGraceMs,
      corrupt: ageMs >= pendingGraceMs,
      unreadable: false,
    };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        exists: true,
        lock: null,
        pendingWrite: ageMs < pendingGraceMs,
        corrupt: ageMs >= pendingGraceMs,
        unreadable: false,
      };
    }
    return { exists: true, lock: parsed, pendingWrite: false, corrupt: false, unreadable: false };
  } catch {
    return {
      exists: true,
      lock: null,
      pendingWrite: ageMs < pendingGraceMs,
      corrupt: ageMs >= pendingGraceMs,
      unreadable: false,
    };
  }
}

export function readLockFileState(lockFile, { pendingGraceMs = PENDING_LOCK_GRACE_MS } = {}) {
  try {
    if (!fs.existsSync(lockFile)) {
      return { exists: false, lock: null, pendingWrite: false, corrupt: false, unreadable: false };
    }
    const stat = fs.statSync(lockFile);
    const rawText = fs.readFileSync(lockFile, 'utf8');
    return parseRawLockText(rawText, stat.mtimeMs, pendingGraceMs);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, lock: null, pendingWrite: false, corrupt: false, unreadable: false };
    }
    // Fail closed on I/O errors such as EBUSY / EACCES / EPERM: NEVER misclassify as corrupt!
    if (err?.code === 'EBUSY' || err?.code === 'EACCES' || err?.code === 'EPERM') {
      return {
        exists: true,
        lock: null,
        pendingWrite: false,
        corrupt: false,
        unreadable: true,
        errorCode: err.code,
      };
    }
    try {
      fs.statSync(lockFile);
      return {
        exists: true,
        lock: null,
        pendingWrite: false,
        corrupt: false,
        unreadable: true,
        errorCode: err?.code || 'READ_ERR',
      };
    } catch {
      return { exists: false, lock: null, pendingWrite: false, corrupt: false, unreadable: false };
    }
  }
}

function sanitizeLockPayload(payload = {}) {
  // Explicitly strip any sensitive keys (token, secret, password, auth)
  const creationTimeMs = Number(payload.processCreationTimeMs);
  return {
    pid: Number(payload.pid) || process.pid,
    hostPid: Number.isInteger(Number(payload.hostPid)) && Number(payload.hostPid) > 0 ? Number(payload.hostPid) : null,
    startedAtMs: Number(payload.startedAtMs) || Date.now(),
    processCreationTime:
      typeof payload.processCreationTime === 'string' && payload.processCreationTime.length > 0
        ? payload.processCreationTime
        : Number.isFinite(creationTimeMs) && creationTimeMs > 0
          ? new Date(creationTimeMs).toISOString()
          : null,
    processCreationTimeMs: Number.isFinite(creationTimeMs) && creationTimeMs > 0 ? Math.round(creationTimeMs) : null,
    execHint: normalizeExecBaseName(payload.execHint || path.basename(process.execPath)) || 'node',
    nonce:
      typeof payload.nonce === 'string' && payload.nonce.length > 0
        ? payload.nonce
        : crypto.randomBytes(8).toString('hex'),
    focusEventName:
      typeof payload.focusEventName === 'string' && payload.focusEventName.length > 0
        ? payload.focusEventName
        : null,
    mode: typeof payload.mode === 'string' && payload.mode.trim() ? payload.mode.trim() : 'standalone',
    launchOrigin: payload.launchOrigin !== undefined ? normalizeLaunchOrigin(payload.launchOrigin, 'unknown') : undefined,
    protocolVersion: Number.isInteger(Number(payload.protocolVersion)) ? Number(payload.protocolVersion) : undefined,
    appVersion: typeof payload.appVersion === 'string' ? payload.appVersion : undefined,
    version: typeof payload.version === 'string' ? payload.version : '1.7.3',
    windowMode: typeof payload.windowMode === 'string' ? payload.windowMode : undefined,
    reloadCount: Number.isInteger(Number(payload.reloadCount)) && Number(payload.reloadCount) >= 0 ? Number(payload.reloadCount) : undefined,
    lastReloadAtMs: Number.isFinite(Number(payload.lastReloadAtMs)) && Number(payload.lastReloadAtMs) > 0 ? Math.round(Number(payload.lastReloadAtMs)) : undefined,
    txId: typeof payload.txId === 'string' ? payload.txId : undefined,
    reason: typeof payload.reason === 'string' ? payload.reason : undefined,
  };
}

function sleepSync(ms) {
  const waitMs = Math.max(1, Math.round(Number(ms) || 1));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      // bounded fallback busy-wait
    }
  }
}

export function verifyLockLive(lock, { queryIdentityFn = queryProcessIdentity } = {}) {
  if (!lock || !Number.isInteger(Number(lock.pid)) || Number(lock.pid) <= 0) {
    return { alive: false, reason: 'invalid_lock' };
  }

  let identity;
  if (Number(lock.pid) === process.pid) {
    identity = {
      alive: true,
      creationTimeMs: null,
      creationTimeIso: null,
      execName: normalizeExecBaseName(process.execPath),
    };
  } else {
    try {
      identity = queryIdentityFn(lock.pid);
    } catch {
      // Fail closed when identity lookup throws: never assume dead
      return { alive: true, reason: 'identity_unavailable' };
    }
  }

  // Fail closed when identity lookup returns malformed/indeterminate object
  if (!identity || typeof identity !== 'object' || typeof identity.alive !== 'boolean') {
    return { alive: true, reason: 'identity_unavailable' };
  }

  if (!identity.alive) {
    // For R1 standalone/legacy_popout, host event might momentarily exist during teardown.
    // For R2 daemon_v2, the window belongs to hub-desktop-host and intentionally survives daemon crashes (P1-02 / C-05),
    // so daemon liveness MUST strictly depend on lock.pid!
    if (lock.mode !== 'daemon_v2' && process.platform === 'win32' && lock.hostPid && lock.focusEventName) {
      const probe = touchWindowsFocusEvent(lock.focusEventName, { signal: false });
      if (probe.exists) return { alive: true, reason: 'focus_event_exists' };
    }
    return { alive: false, reason: 'pid_dead' };
  }

  // Strong identity verification to defeat PID reuse
  if (Number(lock.pid) !== process.pid) {
    if (lock.execHint && identity.execName) {
      const expected = normalizeExecBaseName(lock.execHint);
      const actual = normalizeExecBaseName(identity.execName);
      if (expected && actual && expected !== actual) {
        return { alive: false, reason: 'pid_reused_exec_mismatch' };
      }
    }

    const expectedMs =
      Number.isFinite(Number(lock.processCreationTimeMs)) && Number(lock.processCreationTimeMs) > 0
        ? Number(lock.processCreationTimeMs)
        : lock.processCreationTime
          ? Date.parse(lock.processCreationTime)
          : NaN;
    const actualMs =
      Number.isFinite(Number(identity.creationTimeMs)) && Number(identity.creationTimeMs) > 0
        ? Number(identity.creationTimeMs)
        : identity.creationTimeIso
          ? Date.parse(identity.creationTimeIso)
          : NaN;

    if (Number.isFinite(expectedMs) && Number.isFinite(actualMs)) {
      if (Math.abs(actualMs - expectedMs) > CREATION_TIME_TOLERANCE_MS) {
        return { alive: false, reason: 'pid_reused_creation_time_mismatch' };
      }
    }
  }

  if (process.platform === 'win32' && lock.hostPid && lock.focusEventName) {
    const probe = touchWindowsFocusEvent(lock.focusEventName, { signal: false });
    if (probe.exists) {
      return { alive: true, reason: 'pid_and_event_alive' };
    }
  }
  if (Number(lock.pid) !== process.pid && identity.creationTimeMs == null && !identity.execName) {
    return { alive: true, reason: 'pid_alive_identity_unavailable' };
  }
  return { alive: true, reason: 'pid_alive' };
}

const RECOGNIZED_RUNTIME_MODES = new Set(['legacy_popout', 'standalone', 'daemon_v2']);

/**
 * Inspect the shared runtime lock for ANY active owner ('standalone', 'legacy_popout', or 'daemon_v2').
 * Read-only safe (never modifies lock file).
 */
export function getRuntimeWindowLockStatus(options = {}) {
  const { monitorLockFile } = getDataPaths(options);
  return getNamedLockStatus(monitorLockFile, {
    ...options,
    allowedModes: RECOGNIZED_RUNTIME_MODES,
  });
}

/**
 * Inspect any named JSON lock file safely (read-only).
 */
export function getNamedLockStatus(lockFile, options = {}) {
  const queryIdentityFn = typeof options._queryProcessIdentity === 'function' ? options._queryProcessIdentity : queryProcessIdentity;
  const allowedModes = options.allowedModes || null;
  const state = readLockFileState(lockFile);
  if (!state.exists) return { running: false, mode: null, lockFile, lock: null, reason: 'no_lock' };
  if (state.unreadable) return { running: true, mode: null, lockFile, lock: null, reason: `lock_unreadable:${state.errorCode || 'io'}` };
  if (state.pendingWrite) return { running: true, mode: null, lockFile, lock: null, reason: 'lock_initializing' };
  if (!state.lock) return { running: false, mode: null, lockFile, lock: null, reason: 'corrupt_lock' };
  const rawMode = typeof state.lock.mode === 'string' ? state.lock.mode : null;
  if (allowedModes && (!rawMode || !allowedModes.has(rawMode))) {
    return { running: false, mode: null, lockFile, lock: state.lock, reason: 'wrong_mode' };
  }
  const live = verifyLockLive(state.lock, { queryIdentityFn });
  return {
    running: live.alive,
    mode: live.alive ? rawMode : null,
    lockFile,
    lock: state.lock,
    reason: live.reason,
  };
}

/**
 * Check if a standalone monitor instance is currently running for the given dataDir.
 * Read-only safe (never modifies lock file). Used by legacy MCP plugin to prevent double windows.
 */
export function getStandaloneMonitorStatus(options = {}) {
  const st = getRuntimeWindowLockStatus(options);
  if (!st.lock) return { running: st.running, lockFile: st.lockFile, lock: null, reason: st.reason };
  if (st.lock.mode !== 'standalone') return { running: false, lockFile: st.lockFile, lock: st.lock, reason: 'wrong_mode' };
  return {
    running: st.running,
    lockFile: st.lockFile,
    lock: st.lock,
    reason: st.reason,
  };
}

export function isStandaloneMonitorRunning(options = {}) {
  return getStandaloneMonitorStatus(options).running;
}

/**
 * Try to activate an already-running standalone monitor window via its Win32 focus event.
 * Never kills or terminates any process.
 */
export function activateStandaloneMonitor(lock) {
  if (!lock || !lock.focusEventName) return { activated: false, reason: 'no_focus_event' };
  const res = touchWindowsFocusEvent(lock.focusEventName, { signal: true });
  return {
    activated: res.ok,
    reason: res.ok ? 'signaled' : res.error || (res.exists ? 'signal_failed' : 'missing'),
  };
}

/**
 * Atomically publish lock payload via temp file + hard-link (falls back to wx create on unsupported FS).
 * Used only on non-Windows platforms or when Windows handle-guard is unavailable for empty-slot creation.
 */
function tryAtomicCreateLockFile(lockFile, content) {
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpFile = `${lockFile}.${process.pid}.${nonce}.tmp`;
  fs.writeFileSync(tmpFile, content, 'utf8');
  try {
    fs.linkSync(tmpFile, lockFile);
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw err;
    }
    // Fallback for filesystems that disallow hard links
    const fd = fs.openSync(lockFile, 'wx');
    try {
      fs.writeFileSync(fd, content, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }
}

function buildBlockedReason(existingLock, liveReason) {
  if (existingLock?.mode === 'legacy_popout') return 'legacy_popout_active';
  if (existingLock?.mode === 'daemon_v2') return 'daemon_v2_active';
  return liveReason || 'pid_alive';
}

function resolveDeleteTestHook(options = {}) {
  const delayMarker =
    typeof options._testDeleteDelayMarker === 'string' && options._testDeleteDelayMarker
      ? options._testDeleteDelayMarker
      : (process.env.CONTEXT_CACHE_TEST_DELETE_DELAY_MARKER || '');
  const resumeMarker =
    typeof options._testDeleteResumeMarker === 'string' && options._testDeleteResumeMarker
      ? options._testDeleteResumeMarker
      : (process.env.CONTEXT_CACHE_TEST_DELETE_RESUME_MARKER || '');
  return { delayMarker, resumeMarker };
}

export function isLockGuardUnavailableResult(lockRes) {
  if (!lockRes || lockRes.acquired) return false;
  const reason = String(lockRes.reason || '');
  return (
    lockRes.guardMode === 'win32_guard_unavailable' &&
    (reason.startsWith('lock_guard_unavailable') || reason === 'stale_reclaim_guard_unavailable')
  );
}

/**
 * Acquire an exclusive atomic single-instance lock at `<dataDir>/monitor/runtime.lock`.
 */
export function acquireSingleInstanceLock(options = {}) {
  const { monitorLockFile } = getDataPaths(options);
  const mode = options.mode === 'legacy_popout' ? 'legacy_popout' : options.mode === 'daemon_v2' ? 'daemon_v2' : 'standalone';
  return acquireNamedLock(monitorLockFile, { ...options, mode });
}

/**
 * Acquire an exclusive atomic named lock file with kernel handle-level TOCTOU immunity on Windows.
 *
 * Windows security invariants (C-30):
 *  1. Atomic creation + immediate non-delete-sharing hold (`CREATE_NEW` + `FILE_SHARE_READ`,
 *     omitting `FILE_SHARE_DELETE` and `FILE_SHARE_WRITE`):
 *     - All readers (including frozen R1-Final.2 `fs.readFileSync`) succeed cleanly.
 *     - Any external `fs.unlinkSync` / `fs.renameSync` (including delayed frozen R1 stale reclaim
 *       or stale release/update from an old owner) is rejected by the Windows kernel (`EBUSY`/`EPERM`).
 *  2. Stale lock reclamation uses handle-bound Compare-And-Delete (`DELETE_IF_MATCH`):
 *     - Opens the existing file handle, verifies `(volumeSerial, fileIndex, creationTime, sha256)`,
 *       and marks THAT bound file handle for POSIX deletion (`SetFileInformationByHandle`).
 *     - Even if paused arbitrarily after verification while another process (R2 or frozen R1) replaces
 *       `lockFile` with a fresh valid lock, the bound handle refers solely to the old file object and
 *       cannot delete the replacement lock.
 *  3. `update()` and `release()` operate exclusively on the owned kernel handle (zero path-based
 *     `renameSync`/`unlinkSync` TOCTOU). On process crash/SIGKILL, the guard helper exits immediately
 *     via `WaitForSingleObject(parentHandle)` so the OS releases handles cleanly without deleting the lock.
 */
export function acquireNamedLock(lockFile, options = {}) {
  const lockDir = path.dirname(lockFile);
  fs.mkdirSync(lockDir, { recursive: true });

  const customQueryIdentity = typeof options._queryProcessIdentity === 'function' ? options._queryProcessIdentity : null;
  const version = options.version || '2.0.0';
  const myPid = process.pid;
  const myNonce = typeof options.nonce === 'string' && options.nonce.length > 0
    ? options.nonce
    : crypto.randomBytes(8).toString('hex');
  const mode = typeof options.mode === 'string' && options.mode.trim() ? options.mode.trim() : 'standalone';
  const maxAttempts = 8;
  const pendingGraceMs = Number.isFinite(Number(options._pendingGraceMs)) ? Number(options._pendingGraceMs) : PENDING_LOCK_GRACE_MS;

  // Attempt Windows kernel handle-guard session first
  const guardResult = process.platform === 'win32'
    ? acquireWinLockGuardSessionDetailed(lockFile, options)
    : { ok: false, session: null, reason: 'non_win32', detail: process.platform };
  const guardSession = guardResult.ok ? guardResult.session : null;

  const queryIdentityFn = (pid) => {
    if (customQueryIdentity) return customQueryIdentity(pid);
    if (guardSession && !guardSession.closed) {
      try {
        const res = guardSession.queryProcessIdentity(pid);
        if (res && res.ok) {
          return {
            alive: res.alive,
            creationTimeMs: res.creationTimeMs,
            creationTimeIso: res.creationTimeIso,
            execName: res.execName,
          };
        }
      } catch {
        // fall through to standard queryProcessIdentity
      }
    }
    return queryProcessIdentity(pid);
  };

  let myIdentity = null;
  try {
    if (customQueryIdentity) {
      myIdentity = customQueryIdentity(myPid);
    } else if (cachedSelfIdentity) {
      myIdentity = cachedSelfIdentity;
    } else {
      myIdentity = queryIdentityFn(myPid);
      if (myIdentity && myIdentity.alive && (myIdentity.creationTimeMs || myIdentity.execName)) {
        cachedSelfIdentity = myIdentity;
      }
    }
  } catch {
    myIdentity = null;
  }

  const payload = sanitizeLockPayload({
    pid: myPid,
    hostPid: options.hostPid ?? null,
    startedAtMs: Date.now(),
    processCreationTime: myIdentity?.creationTimeIso || null,
    processCreationTimeMs: myIdentity?.creationTimeMs || null,
    execHint: myIdentity?.execName || path.basename(process.execPath),
    nonce: myNonce,
    focusEventName: options.focusEventName || (mode === 'standalone' || mode === 'desktop_window' ? buildFocusEventName(myPid) : null),
    mode,
    launchOrigin: options.launchOrigin,
    protocolVersion: options.protocolVersion,
    appVersion: options.appVersion,
    version,
    windowMode: options.windowMode,
    txId: options.txId,
    reason: options.reason,
  });
  const payloadJson = JSON.stringify(payload, null, 2);

  // ── PATH A: Windows kernel handle-guard (TOCTOU-immune across R2/R2 and frozen R1/R2) ──
  if (guardSession) {
    const deleteHook = resolveDeleteTestHook(options);
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const created = guardSession.createHold(lockFile, payloadJson);
        if (created.ok) {
          let currentLock = { ...payload };
          let released = false;
          let guardLost = false;
          let guardLossInfo = null;
          const holdId = created.id;
          const lossListeners = new Set();
          if (typeof options.onGuardLost === 'function') {
            lossListeners.add(options.onGuardLost);
          }

          const handleGuardLoss = (info) => {
            if (released || guardLost) return;
            guardLost = true;
            guardLossInfo = info ? { ...info } : { reason: 'guard_lost', guardPid: guardSession.pid, atMs: Date.now() };
            appendLockAuditEvent(lockFile, {
              action: 'guard_lost',
              guardMode: 'win32_handle_guard',
              ownerPid: myPid,
              ownerNonce: myNonce,
              mode,
              guardPid: guardLossInfo.guardPid ?? guardSession.pid ?? null,
              reason: guardLossInfo.reason || 'guard_lost',
            });
            for (const fn of [...lossListeners]) {
              try { fn({ ...guardLossInfo }); } catch { /* ignore */ }
            }
          };

          const unsubGuardLoss = guardSession.onGuardLost(handleGuardLoss);

          appendLockAuditEvent(lockFile, {
            action: 'acquire_ok',
            guardMode: 'win32_handle_guard',
            ownerPid: myPid,
            ownerNonce: myNonce,
            guardPid: guardSession.pid ?? null,
            mode,
          });

          const isGuardHealthy = (checkOpts) => {
            if (released || guardLost) return false;
            const health = guardSession.checkHealth(checkOpts);
            if (!health.ok) {
              handleGuardLoss(health.lossInfo || { reason: health.reason, guardPid: guardSession.pid, atMs: Date.now() });
              return false;
            }
            return true;
          };

          const onGuardLost = (fn) => {
            if (typeof fn !== 'function') return () => {};
            lossListeners.add(fn);
            if (guardLost && !released) {
              const snapshot = { ...guardLossInfo };
              queueMicrotask(() => {
                if (lossListeners.has(fn) && !released) {
                  try { fn(snapshot); } catch { /* ignore */ }
                }
              });
            }
            return () => {
              lossListeners.delete(fn);
            };
          };

          const update = (patch = {}) => {
            if (released || !isGuardHealthy()) return currentLock;
            const nextLock = sanitizeLockPayload({
              ...currentLock,
              ...patch,
              pid: myPid,
              startedAtMs: currentLock.startedAtMs,
              processCreationTime: currentLock.processCreationTime,
              processCreationTimeMs: currentLock.processCreationTimeMs,
              execHint: currentLock.execHint,
              nonce: currentLock.nonce,
            });
            try {
              const upRes = guardSession.updateHold(holdId, JSON.stringify(nextLock, null, 2));
              if (upRes.ok) {
                currentLock = nextLock;
              }
            } catch {
              // Handle disconnected or no longer held: fail safe without path rename
              isGuardHealthy();
            }
            return currentLock;
          };

          const release = () => {
            if (released) return;
            released = true;
            unsubGuardLoss();
            lossListeners.clear();
            appendLockAuditEvent(lockFile, {
              action: 'release_begin',
              guardMode: 'win32_handle_guard',
              ownerPid: myPid,
              ownerNonce: myNonce,
              mode,
            });
            let resultStatus = 'released';
            if (guardLost || guardSession.lost || guardSession.closed) {
              // Protection was already lost; NEVER perform path-based unlinkSync because a replacement owner may hold lockFile!
              resultStatus = 'skipped_guard_lost';
            } else {
              try {
                const relRes = guardSession.releaseHold(holdId);
                resultStatus = relRes.ok ? `released:${relRes.method || 'handle'}` : `release_failed:${relRes.status || 'err'}`;
              } catch {
                resultStatus = 'release_exception';
              } finally {
                releaseWinLockGuardSessionIfIdle(guardSession);
              }
            }
            appendLockAuditEvent(lockFile, {
              action: 'release_ok',
              guardMode: 'win32_handle_guard',
              ownerPid: myPid,
              ownerNonce: myNonce,
              mode,
              result: resultStatus,
            });
          };

          return {
            acquired: true,
            lockFile,
            lock: currentLock,
            guardMode: 'win32_handle_guard',
            guardPid: guardSession.pid ?? null,
            isGuardHealthy,
            isOwnershipValid: isGuardHealthy,
            getGuardLossInfo: () => (guardLossInfo ? { ...guardLossInfo } : null),
            onGuardLost,
            update,
            release,
          };
        }

        if (created.code !== 'EEXIST') {
          releaseWinLockGuardSessionIfIdle(guardSession);
          const err = new Error(`Failed to create lock file (${created.code || created.raw || 'unknown'})`);
          err.code = created.code || 'ELOCKCREATE';
          throw err;
        }

        const inspected = guardSession.inspect(lockFile);
        if (!inspected.ok) {
          if (inspected.busy) {
            if (attempt < maxAttempts - 1) {
              sleepSync(Math.min(120, 30 * (attempt + 1)));
              continue;
            }
            releaseWinLockGuardSessionIfIdle(guardSession);
            return {
              acquired: false,
              lockFile,
              existingLock: null,
              guardMode: 'win32_handle_guard',
              reason: 'lock_busy_protected',
            };
          }
          releaseWinLockGuardSessionIfIdle(guardSession);
          return {
            acquired: false,
            lockFile,
            existingLock: null,
            guardMode: 'win32_handle_guard',
            reason: `lock_inspect_failed:${inspected.code || 'err'}`,
          };
        }

        if (!inspected.exists) {
          continue;
        }

        const state = parseRawLockText(inspected.rawText, inspected.mtimeMs, pendingGraceMs);
        if (state.pendingWrite && attempt < maxAttempts - 1) {
          sleepSync(Math.min(180, Math.max(40, Math.floor(pendingGraceMs / 4))));
          continue;
        }

        if (state.lock) {
          const live = verifyLockLive(state.lock, { queryIdentityFn });
          if (live.alive) {
            const reason = buildBlockedReason(state.lock, live.reason);
            appendLockAuditEvent(lockFile, {
              action: 'blocked_live_owner',
              guardMode: 'win32_handle_guard',
              ownerPid: state.lock.pid ?? null,
              ownerNonce: state.lock.nonce ?? null,
              ownerMode: state.lock.mode || 'standalone',
              reason,
            });
            releaseWinLockGuardSessionIfIdle(guardSession);
            return {
              acquired: false,
              lockFile,
              existingLock: state.lock,
              ownerMode: state.lock.mode || 'standalone',
              guardMode: 'win32_handle_guard',
              reason,
            };
          }
        } else if (state.pendingWrite) {
          releaseWinLockGuardSessionIfIdle(guardSession);
          return {
            acquired: false,
            lockFile,
            existingLock: null,
            guardMode: 'win32_handle_guard',
            reason: 'lock_initializing',
          };
        }

        // Confirmed stale / corrupt / PID-reused lock: perform handle-bound Compare-And-Delete.
        appendLockAuditEvent(lockFile, {
          action: 'stale_delete_attempt',
          guardMode: 'win32_handle_guard',
          ownerPid: state.lock?.pid ?? null,
          ownerNonce: state.lock?.nonce ?? null,
          reason: state.corrupt ? 'corrupt_lock' : 'stale_lock',
        });
        const delRes = guardSession.deleteIfMatch(lockFile, inspected, deleteHook);
        appendLockAuditEvent(lockFile, {
          action: 'stale_delete_result',
          guardMode: 'win32_handle_guard',
          ownerPid: state.lock?.pid ?? null,
          ownerNonce: state.lock?.nonce ?? null,
          result: delRes.status,
        });

        if (delRes.status === 'DELETED' || delRes.status === 'ALREADY_UNLINKED' || delRes.status === 'ENOENT') {
          continue;
        }
        if (delRes.status === 'CHANGED' || delRes.status === 'SHARING_VIOLATION') {
          // Another process (R2 or frozen R1) already replaced the lock; re-inspect on next loop!
          sleepSync(15);
          continue;
        }

        releaseWinLockGuardSessionIfIdle(guardSession);
        return {
          acquired: false,
          lockFile,
          existingLock: state.lock,
          guardMode: 'win32_handle_guard',
          reason: `stale_delete_failed:${delRes.status || 'err'}`,
        };
      }

      const finalState = readLockFileState(lockFile, { pendingGraceMs });
      releaseWinLockGuardSessionIfIdle(guardSession);
      return {
        acquired: false,
        lockFile,
        existingLock: finalState.lock,
        ownerMode: finalState.lock?.mode || undefined,
        guardMode: 'win32_handle_guard',
        reason: finalState.unreadable
          ? `lock_unreadable:${finalState.errorCode || 'io'}`
          : finalState.pendingWrite
            ? 'lock_initializing'
            : 'lock_contention',
      };
    } catch (err) {
      releaseWinLockGuardSessionIfIdle(guardSession);
      throw err;
    }
  }

  // ── PATH B-WIN32-FAIL-CLOSED (C-30-R1): On Windows, NEVER acquire an unprotected writer lock without kernel guard! ──
  if (process.platform === 'win32') {
    const guardFailureReason = guardResult.reason || 'win_lock_guard_unavailable';
    const guardFailureDetail = guardResult.detail || null;
    const state = readLockFileState(lockFile, { pendingGraceMs });

    if (state.exists && state.lock) {
      const live = verifyLockLive(state.lock, { queryIdentityFn });
      if (live.alive) {
        const reason = buildBlockedReason(state.lock, live.reason);
        appendLockAuditEvent(lockFile, {
          action: 'blocked_live_owner',
          guardMode: 'win32_guard_unavailable',
          ownerPid: state.lock.pid ?? null,
          ownerNonce: state.lock.nonce ?? null,
          ownerMode: state.lock.mode || 'standalone',
          guardFailureReason,
          reason,
        });
        return {
          acquired: false,
          lockFile,
          existingLock: state.lock,
          ownerMode: state.lock.mode || 'standalone',
          guardMode: 'win32_guard_unavailable',
          guardFailureReason,
          guardFailureDetail,
          reason,
        };
      }
    }

    if (state.exists) {
      const reason = state.pendingWrite
        ? 'lock_initializing'
        : state.unreadable
          ? `lock_guard_unavailable:${guardFailureReason}`
          : 'stale_reclaim_guard_unavailable';
      appendLockAuditEvent(lockFile, {
        action: 'acquire_rejected_guard_unavailable',
        guardMode: 'win32_guard_unavailable',
        ownerPid: state.lock?.pid ?? null,
        ownerNonce: state.lock?.nonce ?? null,
        ownerMode: state.lock?.mode || undefined,
        guardFailureReason,
        reason,
      });
      return {
        acquired: false,
        lockFile,
        existingLock: state.lock || null,
        ownerMode: state.lock?.mode || undefined,
        guardMode: 'win32_guard_unavailable',
        guardFailureReason,
        guardFailureDetail,
        reason,
      };
    }

    // Target lock path is empty, but Windows handle-guard is unavailable -> strictly fail closed!
    const reason = `lock_guard_unavailable:${guardFailureReason}`;
    appendLockAuditEvent(lockFile, {
      action: 'acquire_rejected_guard_unavailable',
      guardMode: 'win32_guard_unavailable',
      ownerPid: null,
      ownerNonce: null,
      mode,
      guardFailureReason,
      reason,
    });
    return {
      acquired: false,
      lockFile,
      existingLock: null,
      guardMode: 'win32_guard_unavailable',
      guardFailureReason,
      guardFailureDetail,
      reason,
    };
  }

  // ── PATH B: Non-Windows POSIX directory-guarded path ──
  const guardMode = 'posix_dir_guard';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      tryAtomicCreateLockFile(lockFile, payloadJson);
      let currentLock = { ...payload };
      let released = false;
      const myStat = (() => { try { return fs.statSync(lockFile, { bigint: true }); } catch { return null; } })();

      appendLockAuditEvent(lockFile, {
        action: 'acquire_ok',
        guardMode,
        ownerPid: myPid,
        ownerNonce: myNonce,
        mode,
      });

      const update = (patch = {}) => {
        if (released) return currentLock;
        const curState = readLockFileState(lockFile, { pendingGraceMs });
        if (!curState.lock || Number(curState.lock.pid) !== myPid || curState.lock.nonce !== myNonce) {
          return currentLock;
        }
        currentLock = sanitizeLockPayload({
          ...currentLock,
          ...patch,
          pid: myPid,
          startedAtMs: currentLock.startedAtMs,
          processCreationTime: currentLock.processCreationTime,
          processCreationTimeMs: currentLock.processCreationTimeMs,
          execHint: currentLock.execHint,
          nonce: currentLock.nonce,
        });
        const tmpFile = `${lockFile}.${myPid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
        try {
          fs.writeFileSync(tmpFile, JSON.stringify(currentLock, null, 2), 'utf8');
          fs.renameSync(tmpFile, lockFile);
        } catch {
          try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
        }
        return currentLock;
      };

      const release = () => {
        if (released) return;
        released = true;
        appendLockAuditEvent(lockFile, { action: 'release_begin', guardMode, ownerPid: myPid, ownerNonce: myNonce, mode });
        try {
          const state = readLockFileState(lockFile, { pendingGraceMs });
          const curStat = (() => { try { return fs.statSync(lockFile, { bigint: true }); } catch { return null; } })();
          const inodeMatches = !myStat || !curStat || (curStat.dev === myStat.dev && curStat.ino === myStat.ino);
          // Fail closed on release: ONLY delete if lock payload explicitly proves our pid + nonce!
          if (state.lock && Number(state.lock.pid) === myPid && state.lock.nonce === myNonce && inodeMatches) {
            fs.unlinkSync(lockFile);
          }
        } catch {
          // ignore
        }
        appendLockAuditEvent(lockFile, { action: 'release_ok', guardMode, ownerPid: myPid, ownerNonce: myNonce, mode });
      };

      return {
        acquired: true,
        lockFile,
        lock: currentLock,
        guardMode,
        guardPid: null,
        isGuardHealthy: () => !released,
        isOwnershipValid: () => !released,
        getGuardLossInfo: () => null,
        onGuardLost: () => () => {},
        update,
        release,
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }

      const state = readLockFileState(lockFile, { pendingGraceMs });
      if (!state.exists) continue;
      if (state.unreadable) {
        return {
          acquired: false,
          lockFile,
          existingLock: null,
          guardMode,
          reason: `lock_unreadable:${state.errorCode || 'io'}`,
        };
      }
      if (state.pendingWrite && attempt < maxAttempts - 1) {
        sleepSync(Math.min(180, Math.max(40, Math.floor(pendingGraceMs / 4))));
        continue;
      }

      if (state.lock) {
        const live = verifyLockLive(state.lock, { queryIdentityFn });
        if (live.alive) {
          const reason = buildBlockedReason(state.lock, live.reason);
          appendLockAuditEvent(lockFile, {
            action: 'blocked_live_owner',
            guardMode,
            ownerPid: state.lock.pid ?? null,
            ownerNonce: state.lock.nonce ?? null,
            ownerMode: state.lock.mode || 'standalone',
            reason,
          });
          return {
            acquired: false,
            lockFile,
            existingLock: state.lock,
            ownerMode: state.lock.mode || 'standalone',
            guardMode,
            reason,
          };
        }
      } else if (state.pendingWrite) {
        return {
          acquired: false,
          lockFile,
          existingLock: null,
          guardMode,
          reason: 'lock_initializing',
        };
      }

      // Non-Windows POSIX: serialize stale reclamation via atomic reclaim directory mutex + re-verify
      const reclaimDir = `${lockFile}.reclaim.d`;
      let reclaimOwned = false;
      try {
        fs.mkdirSync(reclaimDir);
        reclaimOwned = true;
      } catch (mkErr) {
        if (mkErr?.code === 'EEXIST') {
          sleepSync(25);
          continue;
        }
        return {
          acquired: false,
          lockFile,
          existingLock: state.lock,
          guardMode,
          reason: `stale_reclaim_mutex_failed:${mkErr?.code || 'err'}`,
        };
      }

      try {
        const recheck = readLockFileState(lockFile, { pendingGraceMs });
        if (!recheck.exists) continue;
        if (recheck.unreadable || recheck.pendingWrite) continue;
        if (recheck.lock) {
          const reLive = verifyLockLive(recheck.lock, { queryIdentityFn });
          if (reLive.alive) {
            return {
              acquired: false,
              lockFile,
              existingLock: recheck.lock,
              ownerMode: recheck.lock.mode || 'standalone',
              guardMode,
              reason: buildBlockedReason(recheck.lock, reLive.reason),
            };
          }
        }
        fs.unlinkSync(lockFile);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') {
          return {
            acquired: false,
            lockFile,
            existingLock: state.lock,
            guardMode,
            reason: `stale_unlink_failed:${unlinkErr?.code || 'err'}`,
          };
        }
      } finally {
        if (reclaimOwned) {
          try { fs.rmdirSync(reclaimDir); } catch { /* ignore */ }
        }
      }
    }
  }

  const finalState = readLockFileState(lockFile, { pendingGraceMs });
  return {
    acquired: false,
    lockFile,
    existingLock: finalState.lock,
    ownerMode: finalState.lock?.mode || undefined,
    guardMode,
    reason: finalState.pendingWrite ? 'lock_initializing' : 'lock_contention',
  };
}
