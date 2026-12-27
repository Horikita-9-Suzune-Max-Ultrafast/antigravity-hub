import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { getDataPaths, PACKAGE_ROOT } from '../core/paths.mjs';
import { loadConfig, evaluateCallPricing, resolveCallPricingRule } from '../core/config.mjs';
import { redactSensitiveText } from '../core/redact.mjs';
import {
  acquireNamedLock,
  getNamedLockStatus,
  isLockGuardUnavailableResult,
  readLockFileState,
  normalizeLaunchOrigin,
  normalizeDesktopLaunchOrigin,
  deriveEffectiveLifecycleTier,
} from '../core/standalone-lock.mjs';
import { evaluateCacheDiagnostics } from '../core/telemetry/sync-engine.mjs';
import { createMonitorService } from './monitor-service.mjs';
import { createStandaloneToolHandler, STANDALONE_ALLOWED_TOOLS, STANDALONE_OFFLINE_CSP } from './http-api.mjs';
import { analyzeGrowthBatch } from './growth-analyzer.mjs';
import { readHandoffContext } from './handoff-reader.mjs';
import { queryVaultReadonly } from './vault-readonly.mjs';
import { writeProtectedTokenFile, safeTokenEqual, removeTokenFileIfMatch } from './token-acl.mjs';
import {
  PREFS_OPS,
  normalizeRpcOp,
  isAllowedScopeForConsumer,
} from '../core/rpc-contract.mjs';

export const DAEMON_PROTOCOL_VERSION = 2;
export const DAEMON_APP_VERSION = '2.1.1';
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1 MiB

export const DAEMON_TIMING_DEFAULTS = Object.freeze({
  firstLeaseGraceMs: 10_000,
  mcpAppLeaseTtlMs: 35_000,
  desktopLeaseTtlMs: 30_000,
  leaseSweepIntervalMs: 2_000,
  idleGraceMs: 15_000,
  stoppingDrainCapMs: 3_000,
  closeDesktopTimeoutMs: 8_000,
  shutdownIntentTtlMs: 60_000,
});

function readBodyJson(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('PAYLOAD_TOO_LARGE');
        err.statusCode = 413;
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch {
        const err = new Error('INVALID_JSON');
        err.statusCode = 400;
        err.code = 'INVALID_JSON';
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, body) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function removeFileIfNonceMatch(filePath, expectedNonce) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw && raw.nonce === expectedNonce) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function defaultLoadMonitorHtml(projectRoot) {
  const htmlPath = path.join(projectRoot, 'dist', 'monitor.html');
  if (fs.existsSync(htmlPath)) {
    return fs.readFileSync(htmlPath, 'utf8');
  }
  return '<!DOCTYPE html><html><body><p>dist/monitor.html missing.</p></body></html>';
}

function defaultModelPricing(args, v2Pricing = {}) {
  if (v2Pricing && typeof v2Pricing === 'object' && Object.keys(v2Pricing).length > 0) {
    const m = String(args?.model || '').toLowerCase();
    let bestKey = '';
    let matchedRule;
    for (const [k, rule] of Object.entries(v2Pricing)) {
      if (!k || !m.includes(k.toLowerCase()) || k.length <= bestKey.length) continue;
      bestKey = k;
      matchedRule = rule;
    }
    if (bestKey) {
      if (matchedRule === null) return { status: 'unconfigured', costUsd: null };
      if (matchedRule.free) return { status: 'free', costUsd: 0 };
      const inRate = Number(matchedRule.inputPer1M ?? matchedRule.input);
      const cacheRate = Number(matchedRule.cacheReadPer1M ?? matchedRule.cacheRead ?? 0);
      const outRate = Number(matchedRule.outputPer1M ?? matchedRule.output);
      if (Number.isFinite(inRate) && Number.isFinite(outRate)) {
        const cost = (Number(args?.inputTokens || 0) * inRate + Number(args?.cacheReadTokens || 0) * cacheRate + Number(args?.outputTokens || 0) * outRate) / 1_000_000;
        return { status: 'priced', costUsd: Number(cost.toFixed(6)) };
      }
      return { status: 'unconfigured', costUsd: null };
    }
  }
  return null;
}

function resolveDefaultModelRate(model, v2Pricing = {}, legacyCfg = null) {
  if (v2Pricing && typeof v2Pricing === 'object' && Object.keys(v2Pricing).length > 0) {
    const m = String(model || '').toLowerCase();
    let bestKey = '';
    let matchedRule;
    for (const [k, rule] of Object.entries(v2Pricing)) {
      if (!k || !m.includes(k.toLowerCase()) || k.length <= bestKey.length) continue;
      bestKey = k;
      matchedRule = rule;
    }
    if (bestKey) {
      if (matchedRule === null) {
        return { status: 'unconfigured', input: null, cacheRead: null, output: null, free: false };
      }
      if (matchedRule.free) {
        return { status: 'free', input: 0, cacheRead: 0, output: 0, free: true };
      }
      const inRate = Number(matchedRule.inputPer1M ?? matchedRule.input);
      const cacheRate = Number(matchedRule.cacheReadPer1M ?? matchedRule.cacheRead ?? 0);
      const outRate = Number(matchedRule.outputPer1M ?? matchedRule.output);
      if (Number.isFinite(inRate) && Number.isFinite(outRate)) {
        return {
          status: 'priced',
          input: inRate,
          cacheRead: Number.isFinite(cacheRate) ? cacheRate : 0,
          output: outRate,
          free: false,
        };
      }
      return { status: 'unconfigured', input: null, cacheRead: null, output: null, free: false };
    }
  }
  return resolveCallPricingRule(model, legacyCfg || undefined);
}

/**
 * Start the single on-demand hub-daemon implementing the Rev.1 6-state machine:
 * Stopped -> Starting -> Active -> IdleGrace -> Stopping -> Stopped
 */
export async function startHubDaemon(options = {}) {
  const pathOpts = {};
  if (options.dataDir) pathOpts.dataDir = path.resolve(options.dataDir);
  if (options.appDataDir) pathOpts.appDataDir = path.resolve(options.appDataDir);
  if (options.configDir) pathOpts.configDir = path.resolve(options.configDir);
  if (options.pluginDir) pathOpts.pluginDir = path.resolve(options.pluginDir);
  if (options.auditLogPath) pathOpts.auditLogPath = path.resolve(options.auditLogPath);

  const dp = getDataPaths(pathOpts);
  const timings = { ...DAEMON_TIMING_DEFAULTS, ...(options.timings || {}) };
  const projectRoot = options.projectRoot || PACKAGE_ROOT;
  const getHtml = typeof options.getHtml === 'function' ? options.getHtml : () => defaultLoadMonitorHtml(projectRoot);
  const backfill = options.backfill !== false;
  const daemonLaunchOrigin = normalizeLaunchOrigin(options.launchOrigin, 'unknown');

  // Step 0: Hard block on active maintenance.lock
  const maintStatus = getNamedLockStatus(dp.maintenanceLockFile, { _queryProcessIdentity: options._queryProcessIdentity });
  if (maintStatus.running) {
    return {
      ok: false,
      code: 'MAINTENANCE_LOCKED',
      error: 'Maintenance operation is active; refusing to start hub-daemon',
      maintenance: maintStatus.lock || null,
    };
  }

  // Step 1: Acquire cross-version single writer lock (monitor/runtime.lock) BEFORE touching SQLite!
  const daemonNonce = crypto.randomBytes(12).toString('hex');
  const lockRes = acquireNamedLock(dp.monitorLockFile, {
    ...pathOpts,
    mode: 'daemon_v2',
    launchOrigin: daemonLaunchOrigin,
    nonce: daemonNonce,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    appVersion: DAEMON_APP_VERSION,
    version: DAEMON_APP_VERSION,
    _queryProcessIdentity: options._queryProcessIdentity,
    _cscExe: options._cscExe,
    _disableGuardCache: options._disableGuardCache,
    _spawnGuard: options._spawnGuard,
    _guardConnectTimeoutMs: options._guardConnectTimeoutMs,
  });

  if (!lockRes.acquired) {
    const ownerMode = lockRes.ownerMode || lockRes.existingLock?.mode || 'unknown';
    if (isLockGuardUnavailableResult(lockRes)) {
      return {
        ok: false,
        code: 'LOCK_GUARD_UNAVAILABLE',
        ownerMode,
        existingLock: lockRes.existingLock || null,
        guardMode: lockRes.guardMode || 'win32_guard_unavailable',
        guardFailureReason: lockRes.guardFailureReason || null,
        guardFailureDetail: lockRes.guardFailureDetail || null,
        reason: lockRes.reason || 'lock_guard_unavailable',
        error: `Windows lock guard unavailable (${lockRes.guardFailureReason || lockRes.reason || 'unknown'}); refusing unprotected writer startup`,
      };
    }
    const isLegacy = ownerMode === 'standalone' || ownerMode === 'legacy_popout';
    return {
      ok: false,
      code: isLegacy ? 'LEGACY_WRITER_ACTIVE' : ownerMode === 'daemon_v2' ? 'ALREADY_RUNNING' : 'LOCK_CONTENTION',
      ownerMode,
      existingLock: lockRes.existingLock || null,
      reason: lockRes.reason || 'lock_not_acquired',
    };
  }

  // Track lifecycle state
  let state = 'Starting'; // Starting | Active | IdleGrace | Stopping | Stopped
  let server = null;
  let service = null;
  let daemonToken = null;
  let stopPromise = null;
  let firstLeaseTimer = null;
  let idleGraceTimer = null;
  let leaseSweepTimer = null;
  let inFlightCount = 0;
  let lastShutdownReason = null;
  let guardLost = false;
  let guardLossInfo = null;
  let desktopOpen = false;
  let desktopControlQueue = []; // { id, command, payload, createdAtMs }
  const desktopControlWaiters = new Set(); // Set<() => void>
  const desktopControlAcks = new Map(); // id -> resolve
  const desktopCommandOutcomes = new Map(); // id -> { id, command, status, createdAtMs, timedOutAtMs, ackedAtMs, lateAckAtMs, ack }
  const MAX_COMMAND_OUTCOMES = 32;
  const recordCommandOutcome = (id, patch) => {
    const prev = desktopCommandOutcomes.get(id) || { id, createdAtMs: Date.now() };
    const next = { ...prev, ...patch };
    desktopCommandOutcomes.delete(id);
    desktopCommandOutcomes.set(id, next);
    while (desktopCommandOutcomes.size > MAX_COMMAND_OUTCOMES) {
      const oldestKey = desktopCommandOutcomes.keys().next().value;
      if (oldestKey === undefined) break;
      desktopCommandOutcomes.delete(oldestKey);
    }
    return next;
  };
  const revisionAbortControllers = new Set(); // active long-poll AbortControllers
  const leases = new Map(); // leaseId -> { leaseId, kind, ownerPid, consumerScope, vaultCapability, createdAtMs, expiresAtMs, visible }
  const uiSessions = new Map(); // uiSessionToken -> { token, leaseId, createdAtMs }
  const stateHistory = ['Stopped', 'Starting'];

  const setState = (next) => {
    if (state === next) return;
    state = next;
    stateHistory.push(next);
  };

  const wakeDesktopControlWaiters = () => {
    if (desktopControlWaiters.size === 0) return;
    const list = [...desktopControlWaiters];
    desktopControlWaiters.clear();
    for (const fn of list) {
      try { fn(); } catch {}
    }
  };

  const abortAllLongPolls = () => {
    for (const ac of [...revisionAbortControllers]) {
      try { ac.abort(); } catch {}
    }
    revisionAbortControllers.clear();
    wakeDesktopControlWaiters();
    for (const [, resFn] of desktopControlAcks.entries()) {
      try { resFn({ ok: false, code: 'DAEMON_DRAINING' }); } catch {}
    }
    desktopControlAcks.clear();
  };

  const cleanupOnStartupFailure = () => {
    try {
      if (firstLeaseTimer) clearTimeout(firstLeaseTimer);
      if (idleGraceTimer) clearTimeout(idleGraceTimer);
      if (leaseSweepTimer) clearInterval(leaseSweepTimer);
    } catch {}
    try { removeFileIfNonceMatch(dp.daemonEndpointFile, daemonNonce); } catch {}
    try { if (server) server.close(); } catch {}
    try { if (service) service.stop({ truncate: false }); } catch {}
    try { if (daemonToken) removeTokenFileIfMatch(dp.daemonTokenFile, daemonToken); } catch {}
    try { lockRes.release(); } catch {}
    setState('Stopped');
  };

  // Step 2: Generate & write daemon.token with Fail-Closed ACL BEFORE publishing endpoint (C-07)
  daemonToken = crypto.randomBytes(32).toString('hex');
  try {
    writeProtectedTokenFile(dp.daemonTokenFile, daemonToken, {
      dataDir: dp.dataDir,
      _applyAcl: options._applyAcl,
      _verifyAcl: options._verifyAcl,
    });
  } catch (err) {
    cleanupOnStartupFailure();
    return {
      ok: false,
      code: err?.code || 'TOKEN_ACL_FAILED',
      error: redactSensitiveText(err?.message || String(err)),
      aclDetail: err?.aclDetail || null,
    };
  }

  // Step 3: Initialize v2 MonitorService (strictly isolated to monitor/v2/)
  let readonlyLegacyCfg = null;
  try {
    readonlyLegacyCfg = loadConfig(pathOpts);
  } catch {
    readonlyLegacyCfg = null;
  }

  try {
    service = createMonitorService({
      ...pathOpts,
      storageMode: 'v2',
      growthAnalyzer: options.growthAnalyzer || analyzeGrowthBatch,
      handoffReader: options.handoffReader || readHandoffContext,
      cacheDiagnosticsFn: options.cacheDiagnosticsFn || evaluateCacheDiagnostics,
      vaultReadonlyFn: options.vaultReadonlyFn || queryVaultReadonly,
      modelPricingFn: options.modelPricingFn || ((args, v2Pricing) => {
        if (v2Pricing && Object.keys(v2Pricing).length > 0) {
          const matched = defaultModelPricing(args, v2Pricing);
          if (matched) return matched;
        }
        return evaluateCallPricing(args, readonlyLegacyCfg || undefined);
      }),
      resolveModelRateFn: options.resolveModelRateFn || ((model, v2Pricing) =>
        resolveDefaultModelRate(model, v2Pricing, readonlyLegacyCfg)
      ),
    });
  } catch (err) {
    cleanupOnStartupFailure();
    return {
      ok: false,
      code: err?.code || 'SERVICE_INIT_FAILED',
      error: redactSensitiveText(err?.message || String(err)),
    };
  }

  const uiToolHandler = createStandaloneToolHandler(service);

  const clearIdleGrace = () => {
    if (idleGraceTimer) {
      clearTimeout(idleGraceTimer);
      idleGraceTimer = null;
    }
    if (state === 'IdleGrace') {
      setState('Active');
    }
  };

  const clearFirstLeaseTimer = () => {
    if (firstLeaseTimer) {
      clearTimeout(firstLeaseTimer);
      firstLeaseTimer = null;
    }
  };

  const revokeUiTokensForLease = (leaseId) => {
    for (const [tok, rec] of uiSessions.entries()) {
      if (rec.leaseId === leaseId) uiSessions.delete(tok);
    }
  };

  const getActiveDesktopLease = () => {
    for (const l of leases.values()) {
      if (l.kind === 'desktop') return l;
    }
    return null;
  };

  const hasActiveDesktopLease = () => Boolean(getActiveDesktopLease());

  const enterIdleGraceOrStop = ({ lastKind = 'mcp-app', reason = 'expired' } = {}) => {
    if (state === 'Stopping' || state === 'Stopped') return;
    if (leases.size > 0) return;
    // A-R.D: handoff_to_external MUST enter IdleGrace (never 0ms stop) so external desktop can take over seamlessly.
    if (lastKind === 'desktop' && reason === 'user_closed') {
      initiateStop('desktop_user_closed').catch(() => {});
      return;
    }
    if (timings.idleGraceMs <= 0) {
      initiateStop(`idle_zero:${reason}`).catch(() => {});
      return;
    }
    if (state !== 'IdleGrace') {
      setState('IdleGrace');
      if (idleGraceTimer) clearTimeout(idleGraceTimer);
      idleGraceTimer = setTimeout(() => {
        idleGraceTimer = null;
        if (leases.size === 0 && state === 'IdleGrace') {
          initiateStop('idle_grace_expired').catch(() => {});
        }
      }, timings.idleGraceMs);
      idleGraceTimer.unref?.();
    }
  };

  const sweepExpiredLeases = () => {
    if (state === 'Stopping' || state === 'Stopped') return;
    if (!guardLost && typeof lockRes.isGuardHealthy === 'function' && !lockRes.isGuardHealthy({ probe: true })) {
      handleGuardLost(lockRes.getGuardLossInfo?.() || { reason: 'guard_probe_failed', atMs: Date.now() });
      return;
    }
    const now = Date.now();
    let lastRemoved = null;
    for (const [lid, rec] of leases.entries()) {
      if (now >= rec.expiresAtMs) {
        leases.delete(lid);
        revokeUiTokensForLease(lid);
        service.unregisterConsumer(lid);
        lastRemoved = rec;
      }
    }
    if (lastRemoved) {
      desktopOpen = hasActiveDesktopLease();
      if (leases.size === 0) {
        enterIdleGraceOrStop({ lastKind: lastRemoved.kind, reason: 'expired' });
      }
    }
  };

  const handleGuardLost = (info) => {
    if (guardLost || state === 'Stopped') return;
    guardLost = true;
    guardLossInfo = info ? { ...info } : { reason: 'guard_lost', atMs: Date.now() };
    // Immediately stop background watcher writes and remove discovery artifacts so no new writes/connections occur
    try { service?.watcher?.close(); } catch {}
    try { removeFileIfNonceMatch(dp.daemonEndpointFile, daemonNonce); } catch {}
    try { if (daemonToken) removeTokenFileIfMatch(dp.daemonTokenFile, daemonToken); } catch {}
    if (state !== 'Starting') {
      initiateStop(`lock_guard_lost:${guardLossInfo.reason || 'unknown'}`).catch(() => {});
    }
  };

  if (typeof lockRes.onGuardLost === 'function') {
    lockRes.onGuardLost(handleGuardLost);
  }

  const initiateStop = async (reason = 'shutdown') => {
    if (stopPromise) return stopPromise;
    lastShutdownReason = reason;
    setState('Stopping');
    clearFirstLeaseTimer();
    if (idleGraceTimer) {
      clearTimeout(idleGraceTimer);
      idleGraceTimer = null;
    }
    if (leaseSweepTimer) {
      clearInterval(leaseSweepTimer);
      leaseSweepTimer = null;
    }

    stopPromise = (async () => {
      // 1) Immediately wake all long-poll waiters with DAEMON_DRAINING
      abortAllLongPolls();

      // 2) Delete endpoint.json ONLY if nonce matches
      removeFileIfNonceMatch(dp.daemonEndpointFile, daemonNonce);

      // 3) Drain in-flight accepted RPCs up to STOPPING_DRAIN_CAP_MS (never kill DB write mid-flight)
      const drainDeadline = Date.now() + timings.stoppingDrainCapMs;
      while (inFlightCount > 0 && Date.now() < drainDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      // 4) Close HTTP server
      if (server) {
        await new Promise((resolve) => {
          const fallback = setTimeout(resolve, 1000);
          fallback.unref?.();
          server.close(() => {
            clearTimeout(fallback);
            resolve();
          });
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
        });
      }

      // 5) Stop Watcher, checkpoint WAL (TRUNCATE only if guard ownership is still intact), close SQLite
      try {
        service.stop({ truncate: !guardLost });
      } catch {
        // ignore
      }

      // 6) Remove daemon.token ONLY if it matches our token
      removeTokenFileIfMatch(dp.daemonTokenFile, daemonToken);

      // 7) LAST: release monitor/runtime.lock ONLY if nonce matches
      lockRes.release();
      setState('Stopped');

      try {
        options.onStopped?.({ reason, daemonNonce, stateHistory: [...stateHistory] });
      } catch {}
    })();

    return stopPromise;
  };

  const authenticateDaemon = (req) => {
    const provided = String(req.headers['x-hub-daemon-token'] || '');
    return safeTokenEqual(provided, daemonToken);
  };

  const authenticateUiSession = (req, urlObj) => {
    const headerTok = String(req.headers['x-cc-token'] || '');
    const queryTok = urlObj.searchParams.get('token') || '';
    const candidate = headerTok || queryTok;
    if (!candidate) return null;
    for (const [tok, rec] of uiSessions.entries()) {
      if (safeTokenEqual(candidate, tok)) {
        if (leases.has(rec.leaseId)) return rec;
      }
    }
    return null;
  };

  const enqueueDesktopCommand = (command, payload = {}, waitAckMs = 0) => {
    if (!hasActiveDesktopLease()) {
      return Promise.resolve({ ok: false, statusCode: 404, code: 'DESKTOP_NOT_RUNNING' });
    }
    const id = crypto.randomBytes(6).toString('hex');
    desktopControlQueue.push({ id, command, payload, createdAtMs: Date.now() });
    recordCommandOutcome(id, { command, status: 'pending', createdAtMs: Date.now() });
    wakeDesktopControlWaiters();
    if (!waitAckMs || waitAckMs <= 0) {
      return Promise.resolve({ ok: true, commandId: id, queued: true });
    }
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        desktopControlAcks.delete(id);
        recordCommandOutcome(id, { status: 'timed_out', timedOutAtMs: Date.now() });
        resolve({
          ok: false,
          statusCode: 504,
          code: 'CLOSE_TIMEOUT',
          commandId: id,
          closed: false,
          windowExited: null,
          stateDrained: null,
          handoffComplete: false,
          saveUnconfirmed: true,
        });
      }, waitAckMs);
      t.unref?.();
      desktopControlAcks.set(id, (ackPayload) => {
        clearTimeout(t);
        const closed = Boolean(ackPayload.closed);
        const windowExited = ackPayload.windowExited !== undefined ? Boolean(ackPayload.windowExited) : closed;
        const stateDrained = ackPayload.stateDrained !== undefined ? Boolean(ackPayload.stateDrained) : null;
        const stateOk = stateDrained !== false;
        const handoffComplete = ackPayload.handoffComplete !== undefined
          ? Boolean(ackPayload.handoffComplete)
          : (stateDrained === null ? closed && windowExited : closed && windowExited && stateDrained);
        const ok = Boolean(closed && windowExited && stateOk);
        let statusCode = 200;
        let code = null;
        if (!closed || !windowExited) {
          statusCode = 409;
          code = 'CLOSE_INCOMPLETE';
        } else if (!stateOk) {
          statusCode = 409;
          code = 'STATE_DRAIN_FAILED';
        }
        const result = {
          ok,
          ...(ok ? {} : { statusCode, code }),
          commandId: id,
          closed,
          windowExited,
          ...(stateDrained !== null ? { stateDrained } : {}),
          handoffComplete,
          reason: ackPayload.reason || null,
          ...(ackPayload.drainError ? { drainError: ackPayload.drainError } : {}),
        };
        recordCommandOutcome(id, { status: 'acked', ackedAtMs: Date.now(), ack: result });
        resolve(result);
      });
    });
  };

  const handleRequest = async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const method = String(req.method || 'GET').toUpperCase();

    // C-30-R1: Immediately refuse all requests if kernel lock guard protection has been lost!
    if (guardLost || (typeof lockRes.isGuardHealthy === 'function' && !lockRes.isGuardHealthy())) {
      handleGuardLost(lockRes.getGuardLossInfo?.() || { reason: 'guard_unhealthy_on_request', atMs: Date.now() });
      return sendJson(res, 503, {
        ok: false,
        code: 'LOCK_GUARD_LOST',
        state,
        daemonNonce,
        reason: guardLossInfo?.reason || 'guard_lost',
      });
    }

    // Reject new requests immediately when Stopping (irreversible drain)
    if (state === 'Stopping' || state === 'Stopped') {
      return sendJson(res, 503, {
        ok: false,
        code: 'DAEMON_DRAINING',
        state,
        daemonNonce,
      });
    }

    inFlightCount++;
    try {
      // ===== Desktop WebView2 UI static root & minimal /api/tool (uiSessionToken ONLY) =====
      if (pathname === '/' && method === 'GET') {
        const uiSess = authenticateUiSession(req, reqUrl);
        if (!uiSess) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden: invalid or missing UI session token');
          return;
        }
        const html = getHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': STANDALONE_OFFLINE_CSP,
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (pathname === '/api/tool' && method === 'POST') {
        const uiSess = authenticateUiSession(req, reqUrl);
        if (!uiSess) {
          return sendJson(res, 403, { ok: false, code: 'INVALID_UI_TOKEN', error: 'Forbidden' });
        }
        const body = await readBodyJson(req);
        const toolName = String(body?.name || body?.tool || '').trim();
        // Hard security boundary: uiSessionToken may ONLY call the 6 monitor tools (no Vault write, no daemon mgmt)
        if (!STANDALONE_ALLOWED_TOOLS.has(toolName)) {
          return sendJson(res, 403, {
            ok: false,
            code: 'TOOL_FORBIDDEN',
            error: `Tool forbidden for uiSessionToken: ${toolName}`,
          });
        }
        const rawToolArgs = body?.args ?? body?.arguments;
        const toolArgs = rawToolArgs && typeof rawToolArgs === 'object' ? { ...rawToolArgs } : {};
        // Strip spoofable identity/scope/lifecycle fields from UI requests (C-04 / A-10 / A-R)
        delete toolArgs.leaseId;
        delete toolArgs.ownerPid;
        delete toolArgs.consumerScope;
        delete toolArgs.consumerKind;
        delete toolArgs.vaultCapability;
        delete toolArgs.launchOrigin;
        delete toolArgs.daemonLaunchOrigin;
        delete toolArgs.effectiveLifecycleTier;
        delete toolArgs.lifecycleTier;
        delete toolArgs.hostBound;
        delete toolArgs.recoveryState;
        // Bind strictly to server-verified desktop lease
        toolArgs.leaseId = uiSess.leaseId;
        toolArgs.consumerKind = 'desktop';
        if (toolName === 'monitor_prefs_manage') {
          const opCheck = normalizeRpcOp(toolArgs, { allowed: PREFS_OPS, defaultOp: 'get' });
          if (!opCheck.ok) {
            return sendJson(res, opCheck.statusCode || 400, { ok: false, code: opCheck.code, error: opCheck.error });
          }
          toolArgs.op = opCheck.op;
          toolArgs.action = opCheck.op;
          if (opCheck.op === 'update') {
            const reqScope = toolArgs.scope;
            if (reqScope !== undefined && !isAllowedScopeForConsumer('desktop', reqScope)) {
              return sendJson(res, 403, { ok: false, code: 'SCOPE_FORBIDDEN', error: 'Desktop UI cannot mutate mcpApp scope' });
            }
            toolArgs.scope = reqScope || 'desktop';
          }
        }
        const resp = await uiToolHandler(toolName, toolArgs);
        const sc = resp?.structuredContent;
        if (sc && typeof sc === 'object') {
          if (sc.ok === false && sc.statusCode) {
            return sendJson(res, sc.statusCode, resp);
          }
          return sendJson(res, resp?.isError ? 400 : 200, resp);
        }
        const code = resp?.isError ? 400 : 200;
        return sendJson(res, code, resp);
      }

      // Compatibility heartbeat / closing beacons from shared monitor UI (uiSessionToken ONLY)
      if ((pathname === '/api/popout/heartbeat' || pathname === '/api/popout/closing') && method === 'POST') {
        const uiSess = authenticateUiSession(req, reqUrl);
        if (!uiSess) {
          return sendJson(res, 403, { ok: false, code: 'INVALID_UI_TOKEN', error: 'Forbidden' });
        }
        const rec = leases.get(uiSess.leaseId);
        if (pathname === '/api/popout/heartbeat') {
          if (rec && rec.kind === 'desktop') {
            rec.expiresAtMs = Date.now() + timings.desktopLeaseTtlMs;
          }
          return sendJson(res, 200, {
            ok: true,
            activeClients: rec ? 1 : 0,
            activeConversationId: service.getActiveConversationId?.() || null,
            serverState: state,
          });
        }
        // Closing beacon is informational only; real teardown is driven by hub-desktop-host / WM_CLOSE
        return sendJson(res, 200, { ok: true, activeClients: rec ? 1 : 0, serverState: state });
      }

      // ===== Daemon management & IPC plane (/api/daemon/*, requires daemon.token) =====
      if (pathname.startsWith('/api/daemon/')) {
        if (!authenticateDaemon(req)) {
          return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Invalid daemon token' });
        }

        if (pathname === '/api/daemon/health' && method === 'GET') {
          const activeDesk = getActiveDesktopLease();
          const desktopLaunchOrigin = activeDesk ? activeDesk.launchOrigin || 'unknown' : null;
          const effectiveLifecycleTier = activeDesk
            ? deriveEffectiveLifecycleTier({ desktopLaunchOrigin, daemonLaunchOrigin })
            : null;
          return sendJson(res, 200, {
            ok: true,
            state,
            pid: process.pid,
            nonce: daemonNonce,
            protocolVersion: DAEMON_PROTOCOL_VERSION,
            appVersion: DAEMON_APP_VERSION,
            port: server.address()?.port || null,
            daemonLaunchOrigin,
            desktopLaunchOrigin,
            effectiveLifecycleTier,
            leasesCount: leases.size,
            leaseOwnerPids: [...new Set([...leases.values()].map((l) => l.ownerPid))],
            desktopOpen: Boolean(activeDesk),
            watcher: service.watcher.getStatus(),
            syncPinSeq: service.getPrefsV2()?.syncPinSeq ?? 0,
            lastPricingRecomputeMetrics: service.getLastPricingRecomputeMetrics(),
            stateHistory: [...stateHistory],
          });
        }

        const body = method === 'POST' ? await readBodyJson(req) : {};

        if (pathname === '/api/daemon/lease/acquire' && method === 'POST') {
          // Reject client-supplied leaseId or spoofed consumerScope/vaultCapability (C-04 / A-10)
          if (body.leaseId !== undefined || body.vaultCapability !== undefined) {
            return sendJson(res, 403, {
              ok: false,
              code: 'SPOOFED_LEASE_FIELD',
              error: 'leaseId and vaultCapability are strictly server-assigned',
            });
          }
          const ownerPid = Number(body.ownerPid);
          if (!Number.isInteger(ownerPid) || ownerPid <= 0) {
            return sendJson(res, 400, { ok: false, code: 'INVALID_OWNER_PID' });
          }
          const kind = body.kind === 'desktop' ? 'desktop' : 'mcp-app';
          const allowedScope = kind === 'desktop' ? 'desktop' : 'mcpApp';
          if (body.consumerScope && body.consumerScope !== allowedScope && body.consumerScope !== 'shared') {
            return sendJson(res, 403, { ok: false, code: 'SCOPE_FORBIDDEN', error: 'Spoofed consumerScope rejected' });
          }
          const leaseId = crypto.randomBytes(16).toString('hex');
          const ttlMs = kind === 'desktop' ? timings.desktopLeaseTtlMs : timings.mcpAppLeaseTtlMs;
          const now = Date.now();
          const launchOrigin = kind === 'desktop'
            ? normalizeDesktopLaunchOrigin(body.launchOrigin, 'unknown')
            : normalizeLaunchOrigin(body.launchOrigin, 'ide_mcp');
          const rec = {
            leaseId,
            kind,
            ownerPid,
            launchOrigin,
            consumerScope: allowedScope,
            vaultCapability: kind === 'desktop' ? 'readonly' : 'delegated_mcp_server',
            visible: body.visible !== false,
            createdAtMs: now,
            expiresAtMs: now + ttlMs,
          };
          leases.set(leaseId, rec);
          clearFirstLeaseTimer();
          clearIdleGrace();
          service.registerConsumer({
            leaseId,
            kind,
            followMode: body.followMode || null,
            pinnedConversationId: body.pinnedConversationId !== undefined ? body.pinnedConversationId : undefined,
            visible: rec.visible,
          });
          desktopOpen = hasActiveDesktopLease();
          const leaseResp = {
            ok: true,
            leaseId,
            kind,
            ownerPid,
            launchOrigin: rec.launchOrigin,
            daemonLaunchOrigin,
            effectiveLifecycleTier: kind === 'desktop'
              ? deriveEffectiveLifecycleTier({ desktopLaunchOrigin: rec.launchOrigin, daemonLaunchOrigin })
              : null,
            consumerScope: rec.consumerScope,
            expiresAtMs: rec.expiresAtMs,
            ttlMs,
            desktopOpen,
            syncPinSeq: service.getPrefsV2()?.syncPinSeq ?? 0,
            serverState: state,
          };
          if (kind === 'desktop' && body.includeUiSession === true) {
            revokeUiTokensForLease(leaseId);
            const uiToken = crypto.randomBytes(24).toString('hex');
            uiSessions.set(uiToken, { token: uiToken, leaseId, createdAtMs: Date.now() });
            const listenPort = server.address()?.port;
            leaseResp.port = listenPort;
            leaseResp.uiSessionToken = uiToken;
            leaseResp.url = `http://127.0.0.1:${listenPort}/?token=${encodeURIComponent(uiToken)}`;
          }
          if (body.includePrefs === true) {
            const p2 = service.getPrefsV2();
            leaseResp.prefs = p2;
            leaseResp.fieldRevs = { ...(p2?.fieldRevs || {}) };
          }
          return sendJson(res, 200, leaseResp);
        }

        if (pathname === '/api/daemon/lease/renew' && method === 'POST') {
          const leaseId = String(body.leaseId || '');
          const ownerPid = Number(body.ownerPid);
          const rec = leases.get(leaseId);
          if (!rec) {
            return sendJson(res, 401, { ok: false, code: 'LEASE_EXPIRED', error: 'Lease not found or expired' });
          }
          if (!Number.isInteger(ownerPid) || rec.ownerPid !== ownerPid) {
            return sendJson(res, 403, { ok: false, code: 'LEASE_OWNER_MISMATCH' });
          }
          const ttlMs = rec.kind === 'desktop' ? timings.desktopLeaseTtlMs : timings.mcpAppLeaseTtlMs;
          rec.expiresAtMs = Date.now() + ttlMs;
          if (body.visible !== undefined) {
            rec.visible = Boolean(body.visible);
            service.updateConsumerView(leaseId, { visible: rec.visible });
          }
          return sendJson(res, 200, {
            ok: true,
            leaseId,
            leaseExpiresAtMs: rec.expiresAtMs,
            desktopOpen: hasActiveDesktopLease(),
            serverState: state,
          });
        }

        if (pathname === '/api/daemon/lease/release' && method === 'POST') {
          const leaseId = String(body.leaseId || '');
          const ownerPid = Number(body.ownerPid);
          const rec = leases.get(leaseId);
          if (!rec) {
            return sendJson(res, 404, { ok: false, code: 'LEASE_NOT_FOUND' });
          }
          if (!Number.isInteger(ownerPid) || rec.ownerPid !== ownerPid) {
            return sendJson(res, 403, { ok: false, code: 'LEASE_OWNER_MISMATCH' });
          }
          leases.delete(leaseId);
          revokeUiTokensForLease(leaseId);
          service.unregisterConsumer(leaseId);
          desktopOpen = hasActiveDesktopLease();
          const reason = typeof body.reason === 'string' ? body.reason : 'released';
          if (leases.size === 0) {
            enterIdleGraceOrStop({ lastKind: rec.kind, reason });
          }
          return sendJson(res, 200, {
            ok: true,
            released: true,
            leasesRemaining: leases.size,
            serverState: state,
          });
        }

        if (pathname === '/api/daemon/ui-session' && method === 'POST') {
          const leaseId = String(body.leaseId || '');
          const ownerPid = Number(body.ownerPid);
          const rec = leases.get(leaseId);
          if (!rec || rec.kind !== 'desktop' || rec.ownerPid !== ownerPid) {
            return sendJson(res, 403, { ok: false, code: 'DESKTOP_LEASE_REQUIRED' });
          }
          // Revoke any old UI session tokens bound to this desktop lease
          revokeUiTokensForLease(leaseId);
          const uiToken = crypto.randomBytes(24).toString('hex');
          uiSessions.set(uiToken, { token: uiToken, leaseId, createdAtMs: Date.now() });
          const port = server.address()?.port;
          return sendJson(res, 200, {
            ok: true,
            port,
            uiSessionToken: uiToken,
            url: `http://127.0.0.1:${port}/?token=${encodeURIComponent(uiToken)}`,
          });
        }

        if (pathname === '/api/daemon/desktop-focus-event' && method === 'POST') {
          const leaseId = String(body.leaseId || '');
          const ownerPid = Number(body.ownerPid);
          const rec = leases.get(leaseId);
          if (!rec || rec.kind !== 'desktop' || rec.ownerPid !== ownerPid) {
            return sendJson(res, 403, { ok: false, code: 'DESKTOP_LEASE_REQUIRED' });
          }
          const focusEventName = typeof body.focusEventName === 'string' ? body.focusEventName : null;
          const hostPid = Number.isInteger(Number(body.hostPid)) ? Number(body.hostPid) : null;
          lockRes.update({ focusEventName, hostPid });
          return sendJson(res, 200, { ok: true, focusEventName, hostPid });
        }

        if (pathname === '/api/daemon/revision' && method === 'POST') {
          const leaseId = body.leaseId ? String(body.leaseId) : null;
          const ownerPid = Number(body.ownerPid);
          if (leaseId) {
            const rec = leases.get(leaseId);
            if (!rec) return sendJson(res, 401, { ok: false, code: 'LEASE_EXPIRED' });
            if (Number.isInteger(ownerPid) && rec.ownerPid !== ownerPid) {
              return sendJson(res, 403, { ok: false, code: 'LEASE_OWNER_MISMATCH' });
            }
          }
          const waitMs = Math.max(0, Math.min(5000, Number(body.waitMs) || 0));
          const ac = new AbortController();
          revisionAbortControllers.add(ac);
          req.once('close', () => ac.abort());
          try {
            const revRes = waitMs > 0
              ? await service.waitForChange({
                  leaseId,
                  conversationId: body.conversationId || null,
                  ephemeral: Boolean(body.ephemeral),
                  sinceViewRev: body.sinceViewRev || null,
                  timeoutMs: waitMs,
                  signal: ac.signal,
                })
              : service.checkRevision({
                  leaseId,
                  conversationId: body.conversationId || null,
                  ephemeral: Boolean(body.ephemeral),
                  sinceViewRev: body.sinceViewRev || null,
                  sinceDataRev: body.sinceDataRev || null,
                });
            if (revRes?.code === 'DAEMON_DRAINING') {
              return sendJson(res, 503, revRes);
            }
            return sendJson(res, 200, {
              ...revRes,
              desktopOpen: hasActiveDesktopLease(),
              serverState: state,
            });
          } finally {
            revisionAbortControllers.delete(ac);
          }
        }

        if (pathname === '/api/daemon/rpc' && method === 'POST') {
          const toolName = String(body.tool || body.name || '').trim();
          if (!STANDALONE_ALLOWED_TOOLS.has(toolName)) {
            return sendJson(res, 403, { ok: false, code: 'TOOL_FORBIDDEN', error: `Unsupported RPC tool: ${toolName}` });
          }
          const leaseId = body.leaseId ? String(body.leaseId) : null;
          const ownerPid = Number(body.ownerPid);
          let leaseRec = null;
          if (leaseId) {
            leaseRec = leases.get(leaseId) || null;
            if (!leaseRec) {
              return sendJson(res, 401, { ok: false, code: 'LEASE_EXPIRED' });
            }
            if (!Number.isInteger(ownerPid) || leaseRec.ownerPid !== ownerPid) {
              return sendJson(res, 403, { ok: false, code: 'LEASE_OWNER_MISMATCH' });
            }
            // Also refresh lease TTL on active snapshot/RPC call
            const ttlMs = leaseRec.kind === 'desktop' ? timings.desktopLeaseTtlMs : timings.mcpAppLeaseTtlMs;
            leaseRec.expiresAtMs = Date.now() + ttlMs;
          }
          const rawArgs = body.args && typeof body.args === 'object' ? { ...body.args } : {};
          // Server-enforced scope & lifecycle protection (never trust UI/body spoofed fields)
          delete rawArgs.consumerScope;
          delete rawArgs.consumerKind;
          delete rawArgs.vaultCapability;
          delete rawArgs.ownerPid;
          delete rawArgs.leaseId;
          delete rawArgs.launchOrigin;
          delete rawArgs.daemonLaunchOrigin;
          delete rawArgs.effectiveLifecycleTier;
          delete rawArgs.lifecycleTier;
          delete rawArgs.hostBound;
          delete rawArgs.recoveryState;
          if (leaseRec) {
            rawArgs.leaseId = leaseRec.leaseId;
            rawArgs.consumerKind = leaseRec.kind;
            // Apply explicit followMode / pinnedConversationId changes to this consumer's view (unless ephemeral!)
            if (toolName === 'monitor_get_snapshot' && !rawArgs.ephemeral) {
              if (rawArgs.followMode || rawArgs.setPinnedConversationId !== undefined) {
                service.updateConsumerView(leaseRec.leaseId, {
                  followMode: rawArgs.followMode,
                  pinnedConversationId: rawArgs.setPinnedConversationId,
                });
              }
            }
          }
          if (toolName === 'monitor_prefs_manage') {
            const opCheck = normalizeRpcOp(rawArgs, { allowed: PREFS_OPS, defaultOp: 'get' });
            if (!opCheck.ok) {
              return sendJson(res, opCheck.statusCode || 400, opCheck);
            }
            rawArgs.op = opCheck.op;
            rawArgs.action = opCheck.op;
            if (opCheck.op !== 'get') {
              if (!leaseRec) {
                return sendJson(res, 401, {
                  ok: false,
                  code: 'LEASE_REQUIRED',
                  error: 'Active lease is required for prefs mutations',
                });
              }
              if (opCheck.op === 'update' && rawArgs.scope !== undefined && !isAllowedScopeForConsumer(leaseRec.kind, rawArgs.scope)) {
                return sendJson(res, 403, {
                  ok: false,
                  code: 'SCOPE_FORBIDDEN',
                  error: `Consumer ${leaseRec.kind} cannot mutate scope: ${rawArgs.scope}`,
                });
              }
            }
          }
          const resp = await uiToolHandler(toolName, rawArgs);
          const sc = resp?.structuredContent;
          if (sc && typeof sc === 'object') {
            sc.desktopOpen = hasActiveDesktopLease();
            sc.serverState = state;
            if (sc.ok === false && sc.statusCode) {
              return sendJson(res, sc.statusCode, sc);
            }
            return sendJson(res, 200, sc);
          }
          return sendJson(res, resp?.isError ? 400 : 200, resp);
        }

        if (pathname === '/api/daemon/sync-pin-all' && method === 'POST') {
          const resSync = service.syncPinAll({
            conversationId: body.conversationId ?? null,
            followMode: body.followMode || 'view',
            baseSyncSeq: body.baseSyncSeq,
          });
          return sendJson(res, resSync.ok ? 200 : resSync.statusCode || 409, resSync);
        }

        if (pathname === '/api/daemon/desktop-control-wait' && method === 'POST') {
          const leaseId = String(body.leaseId || '');
          const ownerPid = Number(body.ownerPid);
          const rec = leases.get(leaseId);
          if (!rec || rec.kind !== 'desktop' || rec.ownerPid !== ownerPid) {
            return sendJson(res, 403, { ok: false, code: 'DESKTOP_LEASE_REQUIRED' });
          }
          if (desktopControlQueue.length === 0) {
            const waitMs = Math.max(100, Math.min(25_000, Number(body.timeoutMs) || 15_000));
            await new Promise((resolve) => {
              let done = false;
              const wake = () => {
                if (done) return;
                done = true;
                clearTimeout(t);
                desktopControlWaiters.delete(wake);
                resolve();
              };
              const t = setTimeout(wake, waitMs);
              t.unref?.();
              desktopControlWaiters.add(wake);
              req.once('close', wake);
            });
          }
          if (state === 'Stopping' || state === 'Stopped') {
            return sendJson(res, 503, { ok: false, code: 'DAEMON_DRAINING' });
          }
          const cmd = desktopControlQueue.shift() || null;
          return sendJson(res, 200, { ok: true, command: cmd, serverState: state });
        }

        if (pathname === '/api/daemon/desktop-control-ack' && method === 'POST') {
          const id = String(body.commandId || '');
          const closed = Boolean(body.closed);
          const windowExited = body.windowExited !== undefined ? Boolean(body.windowExited) : closed;
          const stateDrained = body.stateDrained !== undefined ? Boolean(body.stateDrained) : null;
          const handoffComplete = body.handoffComplete !== undefined
            ? Boolean(body.handoffComplete)
            : (stateDrained === null ? null : Boolean(closed && windowExited && stateDrained));
          const ackPayload = {
            closed,
            windowExited,
            ...(stateDrained !== null ? { stateDrained } : {}),
            ...(handoffComplete !== null ? { handoffComplete } : {}),
            reason: body.reason || null,
            ...(body.drainError ? { drainError: body.drainError } : {}),
          };
          const resolver = desktopControlAcks.get(id);
          if (resolver) {
            desktopControlAcks.delete(id);
            resolver(ackPayload);
            return sendJson(res, 200, { ok: true, late: false, commandStatus: 'acked' });
          }
          const prev = desktopCommandOutcomes.get(id);
          if (prev && prev.status === 'timed_out') {
            recordCommandOutcome(id, { status: 'late_acked', lateAckAtMs: Date.now(), ack: ackPayload });
            return sendJson(res, 200, { ok: true, late: true, commandStatus: 'late_acked' });
          }
          return sendJson(res, 200, { ok: false, late: true, code: 'COMMAND_NOT_WAITING', commandStatus: prev?.status || 'unknown' });
        }

        if (pathname === '/api/daemon/desktop-control-status' && method === 'POST') {
          const id = String(body.commandId || '');
          const outcome = desktopCommandOutcomes.get(id) || null;
          if (!outcome) {
            return sendJson(res, 404, { ok: false, code: 'COMMAND_NOT_FOUND', commandId: id });
          }
          return sendJson(res, 200, { ok: true, ...outcome });
        }

        if (pathname === '/api/daemon/close-desktop' && method === 'POST') {
          const reason = body.reason === 'handoff_to_external' ? 'handoff_to_external' : 'user_closed';
          const reqTimeout = Number(body.timeoutMs);
          const waitAckMs = Number.isFinite(reqTimeout) && reqTimeout > 0
            ? Math.max(200, Math.min(15_000, Math.round(reqTimeout)))
            : timings.closeDesktopTimeoutMs;
          const resClose = await enqueueDesktopCommand('close_desktop', { reason }, waitAckMs);
          return sendJson(res, resClose.ok ? 200 : resClose.statusCode || 409, resClose);
        }

        if (pathname === '/api/daemon/shutdown' && method === 'POST') {
          if (body.confirm !== true) {
            return sendJson(res, 400, { ok: false, code: 'CONFIRM_REQUIRED', error: 'confirm: true is required' });
          }
          const maintNow = getNamedLockStatus(dp.maintenanceLockFile, { _queryProcessIdentity: options._queryProcessIdentity });
          const reason = body.reason === 'maintenance' ? 'maintenance' : 'user_shutdown';
          if (maintNow.running && reason !== 'maintenance') {
            return sendJson(res, 409, { ok: false, code: 'MAINTENANCE_LOCKED' });
          }
          // Persist shutdown-intent.json BEFORE stopping (C-03: user_shutdown stays latched until explicit open!)
          const now = Date.now();
          writeJsonAtomic(dp.shutdownIntentFile, {
            reason,
            daemonNonce,
            tsMs: now,
            expiresAtMs: reason === 'user_shutdown' ? now + timings.shutdownIntentTtlMs : now + timings.shutdownIntentTtlMs,
            requiresExplicitOpen: reason === 'user_shutdown',
          });
          // Notify desktop supervisor immediately if connected
          enqueueDesktopCommand('shutdown_hub', { reason }, 0).catch(() => {});
          sendJson(res, 200, { ok: true, stopping: true, reason, daemonNonce });
          // Start irreversible Stopping asynchronously after response flush
          setImmediate(() => {
            initiateStop(reason).catch(() => {});
          });
          return;
        }

        return sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
      }

      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      return sendJson(res, status, {
        ok: false,
        code: err?.code || 'INTERNAL_ERROR',
        error: redactSensitiveText(err?.message || String(err)),
      });
    } finally {
      inFlightCount = Math.max(0, inFlightCount - 1);
    }
  };

  // Step 4: Bind loopback HTTP server on ephemeral port 0
  server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.writableEnded) {
        try { sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR' }); } catch {}
      }
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (err) {
    cleanupOnStartupFailure();
    return {
      ok: false,
      code: 'HTTP_LISTEN_FAILED',
      error: redactSensitiveText(err?.message || String(err)),
    };
  }

  const port = server.address()?.port;

  // Step 5: Optional hook for deterministic C-01 tests (delay endpoint publication while holding runtime.lock)
  if (typeof options._beforePublishEndpoint === 'function') {
    await options._beforePublishEndpoint({ daemonNonce, port, lock: lockRes.lock });
  }

  // Step 5.5: Verify lock guard survived startup BEFORE publishing endpoint!
  if (guardLost || (typeof lockRes.isGuardHealthy === 'function' && !lockRes.isGuardHealthy())) {
    handleGuardLost(lockRes.getGuardLossInfo?.() || { reason: 'guard_lost_during_startup', atMs: Date.now() });
    cleanupOnStartupFailure();
    return {
      ok: false,
      code: 'LOCK_GUARD_LOST',
      reason: guardLossInfo?.reason || 'guard_lost_during_startup',
      error: 'Windows lock guard exited during daemon startup; refusing to publish unprotected daemon',
    };
  }

  // Step 6: Atomically publish daemon.endpoint.json and transition Starting -> Active
  const endpointPayload = {
    pid: process.pid,
    processCreationTimeMs: lockRes.lock.processCreationTimeMs,
    nonce: daemonNonce,
    port,
    launchOrigin: daemonLaunchOrigin,
    daemonLaunchOrigin,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    appVersion: DAEMON_APP_VERSION,
    startedAtMs: Date.now(),
    state: 'ready',
  };
  writeJsonAtomic(dp.daemonEndpointFile, endpointPayload);
  setState('Active');

  // Defer initial filesystem discovery & background backfill until AFTER HTTP port & endpoint are published
  setImmediate(() => {
    if (state !== 'Stopping' && state !== 'Stopped') {
      try { service.start({ backfill }); } catch {}
    }
  });

  // Start FIRST_LEASE_GRACE_MS timer (auto-reclaim if startup callers cancel before acquiring lease)
  firstLeaseTimer = setTimeout(() => {
    firstLeaseTimer = null;
    if (leases.size === 0 && state === 'Active') {
      initiateStop('first_lease_grace_expired').catch(() => {});
    }
  }, timings.firstLeaseGraceMs);
  firstLeaseTimer.unref?.();

  // Start periodic lease sweep
  leaseSweepTimer = setInterval(sweepExpiredLeases, timings.leaseSweepIntervalMs);
  leaseSweepTimer.unref?.();

  return {
    ok: true,
    pid: process.pid,
    port,
    nonce: daemonNonce,
    daemonLaunchOrigin,
    endpoint: endpointPayload,
    getState: () => state,
    getStateHistory: () => [...stateHistory],
    getLeasesCount: () => leases.size,
    getLeasesSnapshot: () => [...leases.values()].map((l) => ({
      leaseId: l.leaseId,
      kind: l.kind,
      ownerPid: l.ownerPid,
      launchOrigin: l.launchOrigin || 'unknown',
      consumerScope: l.consumerScope,
      expiresAtMs: l.expiresAtMs,
      visible: l.visible,
    })),
    getService: () => service,
    getLastShutdownReason: () => lastShutdownReason,
    getGuardPid: () => lockRes.guardPid ?? null,
    isGuardHealthy: () => !guardLost && (typeof lockRes.isGuardHealthy === 'function' ? lockRes.isGuardHealthy() : true),
    getGuardLossInfo: () => (guardLossInfo ? { ...guardLossInfo } : null),
    stop: (reason = 'programmatic_stop') => initiateStop(reason),
  };
}
