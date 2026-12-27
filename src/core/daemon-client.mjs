import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getDataPaths } from './paths.mjs';
import {
  getNamedLockStatus,
  getRuntimeWindowLockStatus,
  readLockFileState,
  isProcessAlive,
  normalizeLaunchOrigin,
} from './standalone-lock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DAEMON_SCRIPT = path.resolve(__dirname, '..', '..', 'bin', 'hub-daemon.mjs');

export const DAEMON_PROTOCOL_VERSION = 2;
export const WAIT_BACKOFF_SCHEDULE_MS = [20, 35, 50, 75, 100, 150, 220, 320, 450];
export const MAX_WAIT_RELEASE_MS = 12_000;
export const DEFAULT_CLOSE_DESKTOP_TIMEOUT_MS = 8_000;
const START_COORD_TTL_MS = 8_000;
const LOCK_IDENTITY_CACHE_MS = 2_500;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readTokenSafe(tokenFile) {
  try {
    if (!fs.existsSync(tokenFile)) return null;
    const t = fs.readFileSync(tokenFile, 'utf8').trim();
    return t.length >= 32 ? t : null;
  } catch {
    return null;
  }
}

function httpRequestJson({ port, token, method = 'GET', reqPath, body = null, timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        timeout: timeoutMs,
        headers: {
          'x-hub-daemon-token': token || '',
          ...(payload !== null
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { ok: false, raw: text.slice(0, 200) };
          }
          resolve({ statusCode: res.statusCode || 0, data: parsed });
        });
      }
    );
    req.on('timeout', () => {
      const err = new Error('DAEMON_RPC_TIMEOUT');
      err.code = 'DAEMON_RPC_TIMEOUT';
      req.destroy(err);
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * Create a single-flight, race-safe client for hub-daemon implementing Codex C-01 / C-02 / C-03 / C-07.
 */
export function createDaemonClient(options = {}) {
  const pathOpts = {};
  if (options.dataDir) pathOpts.dataDir = path.resolve(options.dataDir);
  if (options.appDataDir) pathOpts.appDataDir = path.resolve(options.appDataDir);
  if (options.configDir) pathOpts.configDir = path.resolve(options.configDir);
  if (options.pluginDir) pathOpts.pluginDir = path.resolve(options.pluginDir);
  if (options.auditLogPath) pathOpts.auditLogPath = path.resolve(options.auditLogPath);

  const dp = getDataPaths(pathOpts);
  const daemonScript = options.daemonScript || DEFAULT_DAEMON_SCRIPT;
  const maxWaitMs = Number.isFinite(Number(options.maxWaitMs)) ? Number(options.maxWaitMs) : MAX_WAIT_RELEASE_MS;
  const defaultLaunchOrigin = options.launchOrigin !== undefined ? normalizeLaunchOrigin(options.launchOrigin, 'unknown') : null;
  const spawnDaemonFn = typeof options._spawnDaemon === 'function' ? options._spawnDaemon : null;
  const queryIdentityFn = typeof options._queryProcessIdentity === 'function' ? options._queryProcessIdentity : undefined;
  const onTimeline = typeof options.onTimeline === 'function' ? options.onTimeline : null;

  let connectPromise = null;
  let cachedConn = null; // { port, token, nonce, pid }
  let userShutdownLatched = false;
  let lastConnectTimeline = null;

  const tryClaimStartSlot = () => {
    try {
      fs.mkdirSync(path.dirname(dp.daemonStartLockFile), { recursive: true });
      const payload = JSON.stringify({ pid: process.pid, startedAtMs: Date.now() });
      const fd = fs.openSync(dp.daemonStartLockFile, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { claimed: true, competitorAlive: false };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { claimed: true, competitorAlive: false, ignoredErr: true };
      }
      const existing = readJsonSafe(dp.daemonStartLockFile);
      const now = Date.now();
      const ageMs = existing?.startedAtMs ? Math.max(0, now - Number(existing.startedAtMs)) : START_COORD_TTL_MS + 1;
      const pidAlive = Number.isInteger(Number(existing?.pid)) && isProcessAlive(Number(existing.pid));
      if (pidAlive && ageMs < START_COORD_TTL_MS) {
        return { claimed: false, competitorAlive: true, ageMs };
      }
      try { fs.unlinkSync(dp.daemonStartLockFile); } catch {}
      try {
        const fd = fs.openSync(dp.daemonStartLockFile, 'wx');
        try {
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAtMs: now }), 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        return { claimed: true, competitorAlive: false, reclaimedStale: true };
      } catch {
        return { claimed: false, competitorAlive: true };
      }
    }
  };

  const releaseStartSlotIfOwned = () => {
    try {
      const existing = readJsonSafe(dp.daemonStartLockFile);
      if (existing && Number(existing.pid) === process.pid) {
        fs.unlinkSync(dp.daemonStartLockFile);
      }
    } catch {}
  };

  const checkMaintenanceLock = () => {
    const st = getNamedLockStatus(dp.maintenanceLockFile, { _queryProcessIdentity: queryIdentityFn });
    return st.running ? st : null;
  };

  const readShutdownIntent = () => {
    const intent = readJsonSafe(dp.shutdownIntentFile);
    if (!intent || typeof intent !== 'object') return null;
    // C-03: user_shutdown with requiresExplicitOpen MUST block background polling even after TTL expires!
    if (intent.reason === 'user_shutdown' && intent.requiresExplicitOpen !== false) {
      return intent;
    }
    if (Number.isFinite(Number(intent.expiresAtMs)) && Date.now() < Number(intent.expiresAtMs)) {
      return intent;
    }
    return null;
  };

  const clearShutdownIntent = () => {
    userShutdownLatched = false;
    try {
      if (fs.existsSync(dp.shutdownIntentFile)) fs.unlinkSync(dp.shutdownIntentFile);
    } catch {
      // ignore
    }
  };

  const readValidatedEndpoint = () => {
    const ep = readJsonSafe(dp.daemonEndpointFile);
    const token = readTokenSafe(dp.daemonTokenFile);
    if (!ep || !token) return null;
    if (!Number.isInteger(Number(ep.port)) || ep.port <= 0) return null;
    if (!ep.nonce || typeof ep.nonce !== 'string') return null;
    if (Number(ep.protocolVersion) !== DAEMON_PROTOCOL_VERSION) {
      return { protocolMismatch: true, endpoint: ep };
    }
    // Cross-check endpoint nonce against live runtime.lock to reject stale endpoints (C-01)
    const lockState = readLockFileState(dp.monitorLockFile);
    if (!lockState.lock || lockState.lock.mode !== 'daemon_v2' || lockState.lock.nonce !== ep.nonce || Number(lockState.lock.pid) !== Number(ep.pid)) {
      return null;
    }
    return { port: Number(ep.port), token, nonce: ep.nonce, pid: Number(ep.pid), endpoint: ep };
  };

  const probeHealth = async (conn, timeoutMs = 800) => {
    try {
      const r = await httpRequestJson({
        port: conn.port,
        token: conn.token,
        method: 'GET',
        reqPath: '/api/daemon/health',
        timeoutMs,
      });
      if (r.statusCode === 200 && r.data?.ok && r.data.nonce === conn.nonce) {
        return { ok: true, draining: false, health: r.data };
      }
      if (r.statusCode === 503 && r.data?.code === 'DAEMON_DRAINING') {
        return { ok: false, draining: true, data: r.data };
      }
      if (r.statusCode === 401) {
        return { ok: false, draining: false, unauthorized: true };
      }
      return { ok: false, draining: false, statusCode: r.statusCode };
    } catch {
      return { ok: false, draining: false, networkError: true };
    }
  };

  const defaultSpawnDaemon = (launchOrigin = defaultLaunchOrigin) => {
    const args = [daemonScript, '--data-dir', dp.dataDir];
    if (pathOpts.appDataDir) args.push('--app-data-dir', pathOpts.appDataDir);
    if (pathOpts.configDir) args.push('--config-dir', pathOpts.configDir);
    if (pathOpts.pluginDir) args.push('--plugin-dir', pathOpts.pluginDir);
    if (pathOpts.auditLogPath) args.push('--audit-log-path', pathOpts.auditLogPath);
    if (launchOrigin) args.push(`--launch-origin=${normalizeLaunchOrigin(launchOrigin, 'unknown')}`);
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return child;
  };

  const connectInternal = async ({ autoStart = true, explicitUserOpen = false, launchOrigin = defaultLaunchOrigin } = {}) => {
    // C-21 precedence: USER_SHUTDOWN > PAUSED_MAINTENANCE
    if (explicitUserOpen) {
      clearShutdownIntent();
    } else if (userShutdownLatched) {
      return { ok: false, code: 'DAEMON_USER_SHUTDOWN', error: 'Daemon was stopped by user' };
    }

    const activeIntent = !explicitUserOpen ? readShutdownIntent() : null;
    if (activeIntent && activeIntent.reason === 'user_shutdown') {
      userShutdownLatched = true;
      return { ok: false, code: 'DAEMON_USER_SHUTDOWN', error: 'Daemon was stopped by user; explicit reopen required' };
    }

    if (checkMaintenanceLock()) {
      return { ok: false, code: 'MAINTENANCE_LOCKED', error: 'Maintenance lock active' };
    }
    if (activeIntent && activeIntent.reason === 'maintenance') {
      return { ok: false, code: 'MAINTENANCE_LOCKED', error: 'Maintenance shutdown active' };
    }

    // Fast path: check cached connection first
    if (cachedConn) {
      const h = await probeHealth(cachedConn, 800);
      if (h.ok) return { ok: true, conn: cachedConn, health: h.health, reused: true };
      cachedConn = null;
      if (h.draining) {
        // Fall through to wait-for-release/endpoint loop
      }
    }

    // Fast path: check already-published endpoint
    const existingEp = readValidatedEndpoint();
    if (existingEp?.protocolMismatch) {
      return { ok: false, code: 'PROTOCOL_MISMATCH', endpoint: existingEp.endpoint };
    }
    if (existingEp) {
      const h = await probeHealth(existingEp, 800);
      if (h.ok) {
        cachedConn = { port: existingEp.port, token: existingEp.token, nonce: existingEp.nonce, pid: existingEp.pid };
        return { ok: true, conn: cachedConn, health: h.health, reused: true };
      }
    }

    // Check cross-version runtime.lock
    const lockSt = getRuntimeWindowLockStatus({ ...pathOpts, _queryProcessIdentity: queryIdentityFn });
    if (lockSt.running && (lockSt.mode === 'standalone' || lockSt.mode === 'legacy_popout')) {
      return { ok: false, code: 'LEGACY_WRITER_ACTIVE', ownerMode: lockSt.mode, existingLock: lockSt.lock };
    }

    if (!autoStart && !lockSt.running) {
      return { ok: false, code: 'DAEMON_OFFLINE' };
    }

    // C-01 / C-23: Bounded loop checking BOTH endpoint appearance (Starting) AND lock release (Stopping),
    // with single-spawn coordination, lock identity caching, and privacy-free timeline telemetry.
    const startTs = Date.now();
    const rel = () => Date.now() - startTs;
    const timeline = {
      role: 'unknown',
      competitorSeen: false,
      lockCheckCount: 0,
      cachedLockCheckHits: 0,
      lockCheckTotalMs: 0,
      spawnCount: 0,
      spawnAtMs: null,
      spawnSkippedReason: null,
      lockObservedAtMs: null,
      endpointObservedAtMs: null,
      firstHealthOkAtMs: null,
      failedPhase: null,
      elapsedMs: 0,
      ok: false,
      code: null,
    };
    const emitTimeline = (ok, code, failedPhase = null) => {
      timeline.ok = ok;
      timeline.code = code || null;
      timeline.failedPhase = failedPhase;
      timeline.elapsedMs = rel();
      lastConnectTimeline = { ...timeline };
      if (onTimeline) {
        try { onTimeline(lastConnectTimeline); } catch {}
      }
    };

    const timedGetLockStatus = (cache) => {
      const rawState = readLockFileState(dp.monitorLockFile);
      if (!rawState.exists) {
        cache.key = null;
        return { running: false, mode: null, lock: null, reason: 'no_lock' };
      }
      if (rawState.pendingWrite) {
        timeline.competitorSeen = true;
        if (timeline.lockObservedAtMs === null) timeline.lockObservedAtMs = rel();
        return { running: true, mode: null, lock: null, reason: 'lock_initializing' };
      }
      const lk = rawState.lock;
      if (lk && lk.mode === 'daemon_v2' && lk.nonce && Number.isInteger(Number(lk.pid))) {
        const key = `${lk.pid}:${lk.nonce}`;
        const now = Date.now();
        if (cache.key === key && cache.running && now - cache.checkedAtMs < LOCK_IDENTITY_CACHE_MS && isProcessAlive(Number(lk.pid))) {
          timeline.cachedLockCheckHits += 1;
          return { running: true, mode: 'daemon_v2', lock: lk, reason: 'cached_alive' };
        }
        const qt0 = Date.now();
        const st = getRuntimeWindowLockStatus({ ...pathOpts, _queryProcessIdentity: queryIdentityFn });
        timeline.lockCheckCount += 1;
        timeline.lockCheckTotalMs += Date.now() - qt0;
        cache.key = st.running && st.mode === 'daemon_v2' ? key : null;
        cache.running = Boolean(st.running);
        cache.checkedAtMs = Date.now();
        if (st.running && timeline.lockObservedAtMs === null) timeline.lockObservedAtMs = rel();
        if (st.running) timeline.competitorSeen = true;
        return st;
      }
      const qt0 = Date.now();
      const st = getRuntimeWindowLockStatus({ ...pathOpts, _queryProcessIdentity: queryIdentityFn });
      timeline.lockCheckCount += 1;
      timeline.lockCheckTotalMs += Date.now() - qt0;
      cache.key = null;
      if (st.running && timeline.lockObservedAtMs === null) timeline.lockObservedAtMs = rel();
      return st;
    };

    const lockCache = { key: null, running: false, checkedAtMs: 0 };
    let spawned = false;
    let claimedStartSlot = false;
    let drainingLockNonce = null;
    let step = 0;
    let lastPhase = 'initial_probe';

    try {
      while (Date.now() - startTs < maxWaitMs) {
        // 1) Continuously check if a valid matching endpoint is already published!
        const ep = readValidatedEndpoint();
        if (ep?.protocolMismatch) {
          emitTimeline(false, 'PROTOCOL_MISMATCH', 'endpoint_protocol_mismatch');
          return { ok: false, code: 'PROTOCOL_MISMATCH', endpoint: ep.endpoint };
        }
        if (ep && (!drainingLockNonce || ep.nonce !== drainingLockNonce)) {
          if (timeline.endpointObservedAtMs === null) timeline.endpointObservedAtMs = rel();
          lastPhase = 'health_probe';
          const h = await probeHealth(ep, 1000);
          if (h.ok) {
            timeline.firstHealthOkAtMs = rel();
            if (timeline.role === 'unknown') timeline.role = spawned ? 'spawner' : 'waiter';
            cachedConn = { port: ep.port, token: ep.token, nonce: ep.nonce, pid: ep.pid };
            emitTimeline(true, 'OK', null);
            return { ok: true, conn: cachedConn, health: h.health, spawned, timeline: lastConnectTimeline };
          }
          if (h.draining) {
            drainingLockNonce = ep.nonce;
            lastPhase = 'waiting_drain_release';
          }
        }

        // 2) Inspect current runtime.lock (cached for unchanged live daemon_v2 to avoid PowerShell storms)
        const curLock = timedGetLockStatus(lockCache);
        if (curLock.running && (curLock.mode === 'standalone' || curLock.mode === 'legacy_popout')) {
          emitTimeline(false, 'LEGACY_WRITER_ACTIVE', 'legacy_lock_active');
          return { ok: false, code: 'LEGACY_WRITER_ACTIVE', ownerMode: curLock.mode, existingLock: curLock.lock };
        }

        if (!curLock.running) {
          drainingLockNonce = null;
          if (!autoStart) {
            emitTimeline(false, 'DAEMON_OFFLINE', 'daemon_offline');
            return { ok: false, code: 'DAEMON_OFFLINE' };
          }
          if (!spawned) {
            const slot = tryClaimStartSlot();
            if (slot.claimed) {
              claimedStartSlot = !slot.ignoredErr;
              spawned = true;
              timeline.role = 'spawner';
              timeline.spawnCount += 1;
              timeline.spawnAtMs = rel();
              lastPhase = 'waiting_endpoint_after_spawn';
              try {
                if (spawnDaemonFn) spawnDaemonFn({ launchOrigin: launchOrigin || defaultLaunchOrigin });
                else defaultSpawnDaemon(launchOrigin || defaultLaunchOrigin);
              } catch (err) {
                if (claimedStartSlot) releaseStartSlotIfOwned();
                emitTimeline(false, 'DAEMON_SPAWN_FAILED', 'spawn_failed');
                return { ok: false, code: 'DAEMON_SPAWN_FAILED', error: err?.message || String(err) };
              }
            } else {
              timeline.role = 'waiter';
              timeline.competitorSeen = true;
              if (!timeline.spawnSkippedReason) timeline.spawnSkippedReason = 'start_slot_held';
              lastPhase = 'waiting_competitor_spawn';
            }
          } else {
            lastPhase = 'waiting_endpoint_after_spawn';
          }
        } else {
          if (timeline.role === 'unknown') timeline.role = 'waiter';
          if (!timeline.spawnSkippedReason && !spawned) timeline.spawnSkippedReason = 'runtime_lock_held';
          lastPhase = drainingLockNonce ? 'waiting_drain_release' : 'waiting_endpoint_for_live_lock';
        }

        const waitMs = WAIT_BACKOFF_SCHEDULE_MS[Math.min(step++, WAIT_BACKOFF_SCHEDULE_MS.length - 1)];
        await sleep(Math.min(waitMs, Math.max(25, maxWaitMs - (Date.now() - startTs))));
      }
    } finally {
      if (claimedStartSlot) releaseStartSlotIfOwned();
    }

    emitTimeline(false, 'DAEMON_START_TIMEOUT', lastPhase);
    return {
      ok: false,
      code: 'DAEMON_START_TIMEOUT',
      error: `Timed out after ${maxWaitMs}ms waiting for hub-daemon (phase=${lastPhase})`,
      timeline: lastConnectTimeline,
    };
  };

  const ensureConnected = (opts = {}) => {
    if (connectPromise) return connectPromise;
    connectPromise = connectInternal(opts).finally(() => {
      connectPromise = null;
    });
    return connectPromise;
  };

  const request = async (method, reqPath, body = null, { timeoutMs = 3000, safeRead = false, autoStart = false, explicitUserOpen = false } = {}) => {
    const connRes = await ensureConnected({ autoStart, explicitUserOpen });
    if (!connRes.ok) return connRes;
    try {
      const r = await httpRequestJson({
        port: connRes.conn.port,
        token: connRes.conn.token,
        method,
        reqPath,
        body,
        timeoutMs,
      });
      if (r.statusCode === 503 && (r.data?.code === 'DAEMON_DRAINING' || r.data?.code === 'LOCK_GUARD_LOST')) {
        cachedConn = null;
        return { ok: false, statusCode: 503, code: r.data.code, data: r.data };
      }
      if (r.statusCode === 401 && r.data?.code === 'UNAUTHORIZED') {
        cachedConn = null;
        return { ok: false, statusCode: 401, code: 'UNAUTHORIZED', data: r.data };
      }
      return {
        ...r.data,
        ok: r.data?.ok !== false && r.statusCode >= 200 && r.statusCode < 300,
        statusCode: r.statusCode,
      };
    } catch (err) {
      cachedConn = null;
      // SAFE_READ retry strictly ONLY when safeRead=true AND daemon PID is still alive
      if (safeRead) {
        const ep = readValidatedEndpoint();
        if (ep && !ep.protocolMismatch) {
          const retry = await httpRequestJson({
            port: ep.port,
            token: ep.token,
            method,
            reqPath,
            body,
            timeoutMs,
          }).catch(() => null);
          if (retry) {
            cachedConn = { port: ep.port, token: ep.token, nonce: ep.nonce, pid: ep.pid };
            return { ...retry.data, ok: retry.data?.ok !== false && retry.statusCode >= 200 && retry.statusCode < 300, statusCode: retry.statusCode };
          }
        }
      }
      const rawCode = err?.code || 'DAEMON_DISCONNECTED';
      const isTransportErr =
        rawCode === 'ECONNRESET' ||
        rawCode === 'ECONNREFUSED' ||
        rawCode === 'EPIPE' ||
        rawCode === 'ETIMEDOUT' ||
        rawCode === 'EHOSTUNREACH' ||
        rawCode === 'DAEMON_RPC_TIMEOUT';
      return {
        ok: false,
        code: isTransportErr ? 'DAEMON_DISCONNECTED' : rawCode,
        rawCode,
        error: err?.message || String(err),
      };
    }
  };

  return {
    dataDir: dp.dataDir,
    ensureConnected,
    request,
    clearShutdownIntent,
    isUserShutdownLatched: () => userShutdownLatched,
    readShutdownIntent,
    checkMaintenanceLock,
    invalidateConnection: () => { cachedConn = null; },
    getCachedConnection: () => (cachedConn ? { ...cachedConn } : null),
    getLastConnectTimeline: () => (lastConnectTimeline ? { ...lastConnectTimeline } : null),
    health: (opts = {}) => request('GET', '/api/daemon/health', null, { timeoutMs: 800, safeRead: true, autoStart: Boolean(opts.autoStart) }),
    acquireLease: (payload, opts = {}) =>
      request('POST', '/api/daemon/lease/acquire', { ...payload, ownerPid: process.pid }, { timeoutMs: 3000, autoStart: opts.autoStart !== false, explicitUserOpen: Boolean(opts.explicitUserOpen) }),
    renewLease: (leaseId, payload = {}) =>
      request('POST', '/api/daemon/lease/renew', { ...payload, leaseId, ownerPid: process.pid }, { timeoutMs: 3000, safeRead: true }),
    releaseLease: (leaseId, reason = 'released') =>
      request('POST', '/api/daemon/lease/release', { leaseId, ownerPid: process.pid, reason }, { timeoutMs: 2000 }),
    issueUiSession: (leaseId) =>
      request('POST', '/api/daemon/ui-session', { leaseId, ownerPid: process.pid }, { timeoutMs: 3000 }),
    updateDesktopFocusEvent: (leaseId, { focusEventName, hostPid }) =>
      request('POST', '/api/daemon/desktop-focus-event', { leaseId, ownerPid: process.pid, focusEventName, hostPid }, { timeoutMs: 2000 }),
    checkRevision: ({ leaseId, conversationId, ephemeral, sinceViewRev, sinceDataRev, waitMs = 0 }) =>
      request(
        'POST',
        '/api/daemon/revision',
        { leaseId, ownerPid: process.pid, conversationId, ephemeral, sinceViewRev, sinceDataRev, waitMs },
        { timeoutMs: Math.max(3000, waitMs + 1500), safeRead: true }
      ),
    rpc: (tool, args = {}, { leaseId = null, safeRead = false, timeoutMs = 3000, autoStart = false } = {}) =>
      request('POST', '/api/daemon/rpc', { tool, args, leaseId, ownerPid: process.pid }, { timeoutMs, safeRead, autoStart }),
    syncPinAll: (payload) =>
      request('POST', '/api/daemon/sync-pin-all', payload, { timeoutMs: 3000, safeRead: false }),
    closeDesktop: (opts = {}) => {
      const serverTimeoutMs = Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0
        ? Math.max(200, Math.min(15_000, Math.round(Number(opts.timeoutMs))))
        : DEFAULT_CLOSE_DESKTOP_TIMEOUT_MS;
      const body = { timeoutMs: serverTimeoutMs };
      if (opts && opts.reason === 'handoff_to_external') body.reason = 'handoff_to_external';
      return request(
        'POST',
        '/api/daemon/close-desktop',
        body,
        { timeoutMs: serverTimeoutMs + 1500, safeRead: false }
      );
    },
    getDesktopControlStatus: (commandId) =>
      request('POST', '/api/daemon/desktop-control-status', { commandId }, { timeoutMs: 2000, safeRead: true }),
    shutdown: ({ confirm = true, reason = 'user_shutdown' } = {}) =>
      request('POST', '/api/daemon/shutdown', { confirm, reason }, { timeoutMs: 4000, safeRead: false }),
    waitDesktopControl: (leaseId, timeoutMs = 15_000) =>
      request('POST', '/api/daemon/desktop-control-wait', { leaseId, ownerPid: process.pid, timeoutMs }, { timeoutMs: timeoutMs + 2000 }),
    ackDesktopControl: (commandId, ack = {}) => {
      const closed = Boolean(ack.closed);
      const windowExited = ack.windowExited !== undefined ? Boolean(ack.windowExited) : closed;
      const stateDrained = ack.stateDrained !== undefined ? Boolean(ack.stateDrained) : null;
      const handoffComplete = ack.handoffComplete !== undefined
        ? Boolean(ack.handoffComplete)
        : (stateDrained === null ? null : Boolean(closed && windowExited && stateDrained));
      const body = {
        commandId,
        closed,
        windowExited,
        reason: ack.reason || null,
      };
      if (stateDrained !== null) body.stateDrained = stateDrained;
      if (handoffComplete !== null) body.handoffComplete = handoffComplete;
      if (ack.drainError) body.drainError = ack.drainError;
      return request('POST', '/api/daemon/desktop-control-ack', body, { timeoutMs: 2000 });
    },
  };
}
