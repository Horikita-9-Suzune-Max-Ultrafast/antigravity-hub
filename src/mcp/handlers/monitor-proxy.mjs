import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getDataPaths } from '../../core/paths.mjs';
import { createDaemonClient } from '../../core/daemon-client.mjs';
import {
  activateStandaloneMonitor,
  getNamedLockStatus,
  getRuntimeWindowLockStatus,
  normalizeDesktopLaunchOrigin,
  normalizeLaunchOrigin,
  deriveEffectiveLifecycleTier,
  buildLifecycleNotice,
} from '../../core/standalone-lock.mjs';
import {
  PREFS_OPS,
  MAINTENANCE_OPS,
  normalizeRpcOp,
  isAllowedScopeForConsumer,
} from '../../core/rpc-contract.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HUB_MONITOR_SCRIPT = path.resolve(__dirname, '..', '..', '..', 'bin', 'hub-monitor.mjs');

export const MONITOR_RPC_ACTIONS = Object.freeze([
  'snapshot',
  'analysis',
  'history',
  'vault_readonly',
  'prefs',
  'maintenance',
  'heartbeat',
  'release',
  'open_desktop',
  'close_desktop',
  'desktop_status',
  'sync_pin_all',
  'shutdown_daemon',
]);

const VALID_ENTRY_KINDS = new Set(['aux_pane', 'global', 'steps', 'workspace', 'panel']);

export const APP_MONITOR_RPC_TOOL_DEF = {
  name: 'app_monitor_rpc',
  title: 'App: Unified Hub Daemon RPC Proxy',
  description: 'Private UI proxy routing monitor queries, leases, prefs CAS, desktop control, and shutdown to hub-daemon.',
  inputSchema: {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: [...MONITOR_RPC_ACTIONS] },
      panelId: { type: 'string', description: 'Opaque per-mount UI instance nonce (not PID/leaseId/scope)' },
      entryKind: { type: 'string', enum: [...VALID_ENTRY_KINDS] },
      payload: { type: 'object' },
    },
    additionalProperties: false,
  },
  _meta: { ui: { visibility: ['app'] } },
};

function okResp(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function errResp(code, message, statusCode = 400, extra = {}) {
  const payload = {
    ok: false,
    code,
    error: String(message || code),
    statusCode,
    ...extra,
  };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/**
 * Create a per-MCP-Server monitor proxy managing independent server-side panel leases (C-04).
 * NEVER trusts client-supplied leaseId, ownerPid, consumerScope, or vaultCapability.
 */
export function createMonitorProxy(options = {}) {
  const pathOpts = {};
  if (options.dataDir) pathOpts.dataDir = path.resolve(options.dataDir);
  if (options.appDataDir) pathOpts.appDataDir = path.resolve(options.appDataDir);
  if (options.configDir) pathOpts.configDir = path.resolve(options.configDir);
  if (options.pluginDir) pathOpts.pluginDir = path.resolve(options.pluginDir);
  if (options.auditLogPath) pathOpts.auditLogPath = path.resolve(options.auditLogPath);

  const dp = getDataPaths(pathOpts);
  const client = options._daemonClient || createDaemonClient({ ...pathOpts, launchOrigin: 'ide_mcp' });
  const launchDesktopFn = typeof options._launchDesktop === 'function' ? options._launchDesktop : null;

  // uiSessionKey -> { leaseId, gen, entryKind, panelId, visible, followMode, pinnedConversationId, createdAtMs, lastAccessMs }
  const panelLeases = new Map();
  // uiSessionKey -> { gen, promise } single-flight lease acquisition map (P1-01)
  const panelInFlightAcquire = new Map();
  // uiSessionKey -> monotonic generation counter (bumped on release / close / shutdown)
  const panelGenerations = new Map();
  // C-08: Global in-flight lease operations tracker (SEPARATE from per-panel identity map!)
  // Ensures permanent close ALWAYS waits for every in-flight acquire/reacquire/rollback/release
  // even after panel release deleted its entry from panelInFlightAcquire.
  const activeLeaseOps = new Set();
  const pendingReleases = new Set();
  const lastCleanupErrors = [];
  let serverClosed = false;

  const getGen = (key) => panelGenerations.get(key) || 0;
  const bumpGen = (key) => {
    const next = (panelGenerations.get(key) || 0) + 1;
    panelGenerations.set(key, next);
    return next;
  };

  const trackActiveOp = (promise) => {
    activeLeaseOps.add(promise);
    const cleanup = () => { activeLeaseOps.delete(promise); };
    promise.then(cleanup, cleanup);
    return promise;
  };

  const trackRelease = (leaseId, reason) => {
    if (!leaseId) return Promise.resolve({ ok: false, reason: 'missing_lease_id' });
    const p = Promise.resolve()
      .then(() => client.releaseLease(leaseId, reason))
      .catch((err) => ({ ok: false, code: 'RELEASE_ERROR', error: String(err?.message || err).slice(0, 160) }))
      .finally(() => {
        pendingReleases.delete(p);
      });
    pendingReleases.add(p);
    return p;
  };

  const VALID_PANEL_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

  const buildUiSessionKey = (args, rpcMeta = {}) => {
    let entryKind = 'panel';
    if (args.entryKind !== undefined && args.entryKind !== null && String(args.entryKind).trim() !== '') {
      const candidate = String(args.entryKind).trim();
      if (!VALID_ENTRY_KINDS.has(candidate)) {
        return { error: errResp('INVALID_ENTRY_KIND', `Invalid entryKind: ${candidate}`, 400) };
      }
      entryKind = candidate;
    }

    let panelId = 'default';
    let panelIdDefaulted = true;
    if (args.panelId !== undefined && args.panelId !== null && String(args.panelId).trim() !== '') {
      const candidate = String(args.panelId).trim();
      if (!VALID_PANEL_ID_RE.test(candidate)) {
        return { error: errResp('INVALID_PANEL_ID', `Invalid panelId format: ${candidate}`, 400) };
      }
      panelId = candidate;
      panelIdDefaulted = false;
    } else if (typeof rpcMeta?.panelId === 'string' && VALID_PANEL_ID_RE.test(rpcMeta.panelId.trim())) {
      panelId = rpcMeta.panelId.trim();
      panelIdDefaulted = false;
    }

    return { key: `${entryKind}:${panelId}`, entryKind, panelId, panelIdDefaulted };
  };

  const rejectSpoofedFields = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    for (const forbidden of [
      'leaseId',
      'ownerPid',
      'consumerScope',
      'consumerKind',
      'vaultCapability',
      'launchOrigin',
      'daemonLaunchOrigin',
      'effectiveLifecycleTier',
      'lifecycleTier',
      'hostBound',
      'recoveryState',
    ]) {
      if (obj[forbidden] !== undefined) {
        return forbidden;
      }
      if (obj.patch && typeof obj.patch === 'object' && obj.patch[forbidden] !== undefined) {
        return `patch.${forbidden}`;
      }
    }
    return null;
  };

  const ensurePanelLease = async (
    uiInfo,
    { followMode = null, pinnedConversationId = undefined, visible = true, autoStart = true, explicitUserOpen = false } = {}
  ) => {
    if (serverClosed) {
      return { ok: false, code: 'PROXY_CLOSED', error: 'MCP server is closing', statusCode: 503 };
    }
    const existing = panelLeases.get(uiInfo.key);
    if (existing?.leaseId && existing.gen === getGen(uiInfo.key)) {
      existing.lastAccessMs = Date.now();
      return { ok: true, rec: existing, gen: existing.gen };
    }

    // P1-01: Single-flight merge per uiSessionKey so concurrent first requests only acquire 1 lease.
    const inflight = panelInFlightAcquire.get(uiInfo.key);
    const activeGen = getGen(uiInfo.key);
    if (inflight && inflight.gen === activeGen) {
      const sharedRes = await inflight.promise;
      if (!sharedRes.ok) return sharedRes;
      if (serverClosed || getGen(uiInfo.key) !== activeGen) {
        return { ok: false, code: serverClosed ? 'PROXY_CLOSED' : 'PANEL_RELEASED', error: 'Panel released during acquire', statusCode: 409 };
      }
      const liveRec = panelLeases.get(uiInfo.key);
      if (!liveRec || liveRec.gen !== activeGen) {
        return { ok: false, code: 'PANEL_RELEASED', error: 'Panel lease no longer active', statusCode: 409 };
      }
      liveRec.lastAccessMs = Date.now();
      return { ok: true, rec: liveRec, gen: activeGen, joined: true };
    }

    const gen = activeGen;
    const entry = { gen, promise: null };
    const promise = (async () => {
      try {
        const acquired = await client.acquireLease(
          {
            kind: 'mcp-app',
            visible,
            ...(followMode ? { followMode } : {}),
            ...(pinnedConversationId !== undefined ? { pinnedConversationId } : {}),
          },
          { autoStart, explicitUserOpen }
        );
        if (!acquired.ok) {
          return acquired;
        }
        // If panel was released / destroyed / server closed while acquire was in flight, immediately return the late lease!
        if (serverClosed || getGen(uiInfo.key) !== gen) {
          await trackRelease(acquired.leaseId, serverClosed ? 'mcp_server_exit' : 'panel_unmount_during_acquire');
          return {
            ok: false,
            code: serverClosed ? 'PROXY_CLOSED' : 'PANEL_RELEASED',
            error: 'Panel released during lease acquisition; late lease returned',
            statusCode: 409,
          };
        }
        const rec = {
          leaseId: acquired.leaseId,
          gen,
          entryKind: uiInfo.entryKind,
          panelId: uiInfo.panelId,
          visible,
          followMode: followMode || null,
          pinnedConversationId: pinnedConversationId ?? null,
          createdAtMs: Date.now(),
          lastAccessMs: Date.now(),
        };
        panelLeases.set(uiInfo.key, rec);
        return { ok: true, rec, gen, acquired };
      } finally {
        if (panelInFlightAcquire.get(uiInfo.key) === entry) {
          panelInFlightAcquire.delete(uiInfo.key);
        }
      }
    })();

    entry.promise = promise;
    panelInFlightAcquire.set(uiInfo.key, entry);
    trackActiveOp(promise);
    return promise;
  };

  const reacquireOnExpired = async (uiInfo, failedRec, retryCall) => {
    if (serverClosed || getGen(uiInfo.key) !== failedRec.gen) {
      return { ok: false, code: serverClosed ? 'PROXY_CLOSED' : 'PANEL_RELEASED', error: 'Panel closed before lease reacquire', statusCode: 409 };
    }
    const current = panelLeases.get(uiInfo.key);
    // Only delete if current still points to the exact expired lease so concurrent expired callers share the reacquire.
    if (current && current.leaseId === failedRec.leaseId && current.gen === failedRec.gen) {
      panelLeases.delete(uiInfo.key);
    } else if (current && current.gen === failedRec.gen && current.leaseId !== failedRec.leaseId) {
      return retryCall(current);
    }
    const re = await ensurePanelLease(uiInfo, {
      followMode: failedRec?.followMode || null,
      pinnedConversationId: failedRec?.pinnedConversationId ?? undefined,
      visible: failedRec?.visible !== false,
      autoStart: true,
    });
    if (!re.ok) return re;
    if (serverClosed || getGen(uiInfo.key) !== failedRec.gen) {
      return { ok: false, code: 'PANEL_RELEASED', error: 'Panel released during lease reacquire', statusCode: 409 };
    }
    return retryCall(re.rec);
  };

  const isStaleResponse = (uiInfo, rec) => serverClosed || getGen(uiInfo.key) !== rec.gen;
  const isReacquirableErr = (r) =>
    r?.code === 'LEASE_EXPIRED' || r?.code === 'DAEMON_OFFLINE' || r?.code === 'DAEMON_DISCONNECTED';

  const defaultLaunchDesktop = (mode = null) => {
    const args = [HUB_MONITOR_SCRIPT, '--desktop-host', '--launch-origin=ide_mcp', '--data-dir', dp.dataDir];
    if (pathOpts.appDataDir) args.push('--app-data-dir', pathOpts.appDataDir);
    if (pathOpts.configDir) args.push('--config-dir', pathOpts.configDir);
    if (pathOpts.pluginDir) args.push('--plugin-dir', pathOpts.pluginDir);
    if (pathOpts.auditLogPath) args.push('--audit-log-path', pathOpts.auditLogPath);
    if (mode === 'console' || mode === 'minibar' || mode === 'orb') args.push(`--mode=${mode}`);
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { pid: child.pid || null };
  };

  const handle = async (args = {}, rpcMeta = {}) => {
    const action = String(args?.action || '').trim();
    if (!MONITOR_RPC_ACTIONS.includes(action)) {
      return errResp('INVALID_ACTION', `Unknown app_monitor_rpc action: ${action}`, 400);
    }

    const payload = args?.payload && typeof args.payload === 'object' ? { ...args.payload } : {};
    const spoofed = rejectSpoofedFields(payload);
    if (spoofed) {
      return errResp('SPOOFED_SCOPE_REJECTED', `Forbidden client-supplied identity/scope field: ${spoofed}`, 403);
    }

    const uiInfo = buildUiSessionKey(args, rpcMeta);
    if (uiInfo.error) {
      return uiInfo.error;
    }

    try {
      switch (action) {
        case 'snapshot': {
          const explicitOpen = Boolean(payload.explicitUserOpen);
          const lRes = await ensurePanelLease(uiInfo, {
            followMode: payload.followMode || null,
            pinnedConversationId: payload.setPinnedConversationId,
            visible: payload.visible !== false,
            autoStart: true,
            explicitUserOpen: explicitOpen,
          });
          if (!lRes.ok) return errResp(lRes.code || 'DAEMON_UNAVAILABLE', lRes.error || lRes.reason, lRes.statusCode || 503, { ownerMode: lRes.ownerMode || null });
          const rec = lRes.rec;
          if (!payload.ephemeral && panelLeases.get(uiInfo.key) === rec) {
            if (payload.followMode) rec.followMode = payload.followMode;
            if (payload.setPinnedConversationId !== undefined) rec.pinnedConversationId = payload.setPinnedConversationId;
          }
          let r = await client.rpc('monitor_get_snapshot', payload, { leaseId: rec.leaseId, safeRead: true, timeoutMs: 4000 });
          if (isStaleResponse(uiInfo, rec)) {
            return errResp('PANEL_RELEASED', 'Panel instance was released before snapshot completed', 409, { stale: true });
          }
          if (isReacquirableErr(r)) {
            r = await reacquireOnExpired(uiInfo, rec, (nr) =>
              client.rpc('monitor_get_snapshot', payload, { leaseId: nr.leaseId, safeRead: true, timeoutMs: 4000 })
            );
            if (isStaleResponse(uiInfo, rec)) {
              return errResp('PANEL_RELEASED', 'Panel instance was released during retry', 409, { stale: true });
            }
          }
          return r.ok ? okResp(r) : errResp(r.code || 'SNAPSHOT_FAILED', r.error, r.statusCode || 500, r);
        }

        case 'analysis': {
          const lRes = await ensurePanelLease(uiInfo, { autoStart: true });
          if (!lRes.ok) return errResp(lRes.code || 'DAEMON_UNAVAILABLE', lRes.error, lRes.statusCode || 503);
          const rec = lRes.rec;
          let r = await client.rpc('monitor_get_analysis', payload, { leaseId: rec.leaseId, safeRead: true, timeoutMs: 8000 });
          if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          if (isReacquirableErr(r)) {
            r = await reacquireOnExpired(uiInfo, rec, (nr) =>
              client.rpc('monitor_get_analysis', payload, { leaseId: nr.leaseId, safeRead: true, timeoutMs: 8000 })
            );
            if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          }
          return r.ok ? okResp(r) : errResp(r.code || 'ANALYSIS_FAILED', r.error, r.statusCode || 500, r);
        }

        case 'history': {
          const lRes = await ensurePanelLease(uiInfo, { autoStart: true });
          if (!lRes.ok) return errResp(lRes.code || 'DAEMON_UNAVAILABLE', lRes.error, lRes.statusCode || 503);
          const rec = lRes.rec;
          let r = await client.rpc('monitor_get_history', payload, { leaseId: rec.leaseId, safeRead: true, timeoutMs: 8000 });
          if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          if (isReacquirableErr(r)) {
            r = await reacquireOnExpired(uiInfo, rec, (nr) =>
              client.rpc('monitor_get_history', payload, { leaseId: nr.leaseId, safeRead: true, timeoutMs: 8000 })
            );
            if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          }
          return r.ok ? okResp(r) : errResp(r.code || 'HISTORY_FAILED', r.error, r.statusCode || 500, r);
        }

        case 'vault_readonly': {
          const lRes = await ensurePanelLease(uiInfo, { autoStart: true });
          if (!lRes.ok) return errResp(lRes.code || 'DAEMON_UNAVAILABLE', lRes.error, lRes.statusCode || 503);
          const rec = lRes.rec;
          let r = await client.rpc('monitor_get_vault_readonly', payload, { leaseId: rec.leaseId, safeRead: true, timeoutMs: 4000 });
          if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          if (isReacquirableErr(r)) {
            r = await reacquireOnExpired(uiInfo, rec, (nr) =>
              client.rpc('monitor_get_vault_readonly', payload, { leaseId: nr.leaseId, safeRead: true, timeoutMs: 4000 })
            );
            if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          }
          return r.ok ? okResp(r) : errResp(r.code || 'VAULT_READONLY_FAILED', r.error, r.statusCode || 500, r);
        }

        case 'prefs': {
          const opRes = normalizeRpcOp(payload, { allowed: PREFS_OPS, defaultOp: 'get' });
          if (!opRes.ok) return errResp(opRes.code, opRes.error, opRes.statusCode || 400);
          const op = opRes.op;
          if (op === 'update' && payload.scope !== undefined && !isAllowedScopeForConsumer('mcp-app', payload.scope)) {
            return errResp('SCOPE_FORBIDDEN', `MCP-App cannot mutate prefs scope: ${payload.scope}`, 403);
          }
          const isRead = op === 'get';
          const lRes = await ensurePanelLease(uiInfo, { autoStart: true });
          if (!lRes.ok) return errResp(lRes.code || 'DAEMON_UNAVAILABLE', lRes.error, lRes.statusCode || 503);
          const rec = lRes.rec;
          // Safe read may retry; update (CAS) MUST NOT auto-replay on disconnect!
          const rpcPayload = { ...payload, op, action: op };
          let r = await client.rpc('monitor_prefs_manage', rpcPayload, { leaseId: rec.leaseId, safeRead: isRead, timeoutMs: 3000 });
          if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          if (isRead && isReacquirableErr(r)) {
            r = await reacquireOnExpired(uiInfo, rec, (nr) =>
              client.rpc('monitor_prefs_manage', rpcPayload, { leaseId: nr.leaseId, safeRead: true, timeoutMs: 3000 })
            );
            if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          }
          return r.ok ? okResp(r) : errResp(r.code || 'PREFS_FAILED', r.error, r.statusCode || 400, r);
        }

        case 'maintenance': {
          const opRes = normalizeRpcOp(payload, { allowed: MAINTENANCE_OPS, defaultOp: 'status' });
          if (!opRes.ok) return errResp(opRes.code, opRes.error, opRes.statusCode || 400);
          const op = opRes.op;
          if (op === 'rebuild_cache' && payload.confirm !== true) {
            return errResp('CONFIRM_REQUIRED', 'rebuild_cache requires explicit confirm: true', 400);
          }
          const isRead = op === 'status' || op === 'export_diagnostics';
          const lRes = await ensurePanelLease(uiInfo, { autoStart: true });
          if (!lRes.ok) return errResp(lRes.code || 'DAEMON_UNAVAILABLE', lRes.error, lRes.statusCode || 503);
          const rec = lRes.rec;
          const rpcPayload = { ...payload, op, action: op };
          let r = await client.rpc('monitor_maintenance', rpcPayload, { leaseId: rec.leaseId, safeRead: isRead, timeoutMs: 8000 });
          if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          if (isRead && isReacquirableErr(r)) {
            r = await reacquireOnExpired(uiInfo, rec, (nr) =>
              client.rpc('monitor_maintenance', rpcPayload, { leaseId: nr.leaseId, safeRead: true, timeoutMs: 8000 })
            );
            if (isStaleResponse(uiInfo, rec)) return errResp('PANEL_RELEASED', 'Panel released', 409, { stale: true });
          }
          return r.ok ? okResp(r) : errResp(r.code || 'MAINTENANCE_FAILED', r.error, r.statusCode || 400, r);
        }

        case 'heartbeat': {
          const existing = panelLeases.get(uiInfo.key);
          if (!existing?.leaseId) {
            return errResp('LEASE_EXPIRED', 'No active lease for this panel instance', 401);
          }
          if (payload.visible !== undefined) existing.visible = Boolean(payload.visible);
          const renew = await client.renewLease(existing.leaseId, { visible: existing.visible });
          if (isStaleResponse(uiInfo, existing)) {
            return errResp('PANEL_RELEASED', 'Panel released during heartbeat', 409, { stale: true });
          }
          if (!renew.ok) {
            if (renew.code === 'LEASE_EXPIRED') {
              if (panelLeases.get(uiInfo.key) === existing) panelLeases.delete(uiInfo.key);
              return errResp('LEASE_EXPIRED', 'Lease expired', 401);
            }
            if (renew.code === 'DAEMON_OFFLINE' || renew.code === 'DAEMON_DISCONNECTED') {
              if (panelLeases.get(uiInfo.key) === existing) panelLeases.delete(uiInfo.key);
              return errResp(renew.code, renew.error || 'Daemon offline', renew.statusCode || 503);
            }
            if (renew.code === 'DAEMON_USER_SHUTDOWN') {
              if (panelLeases.get(uiInfo.key) === existing) panelLeases.delete(uiInfo.key);
              return errResp('DAEMON_USER_SHUTDOWN', 'Daemon stopped by user', 410);
            }
            return errResp(renew.code || 'HEARTBEAT_FAILED', renew.error, renew.statusCode || 503);
          }
          // C-02: Optional lightweight revision check / cancellable long-poll bundled without sending full snapshot
          let revInfo = null;
          if (payload.checkRev) {
            const rr = await client.checkRevision({
              leaseId: existing.leaseId,
              conversationId: payload.conversationId || null,
              ephemeral: Boolean(payload.ephemeral),
              sinceViewRev: payload.sinceViewRev || null,
              sinceDataRev: payload.sinceDataRev || null,
              waitMs: Math.max(0, Math.min(4000, Number(payload.waitMs) || 0)),
            });
            if (isStaleResponse(uiInfo, existing)) {
              return errResp('PANEL_RELEASED', 'Panel released during revision wait', 409, { stale: true });
            }
            if (rr.ok) {
              revInfo = {
                changed: rr.changed,
                dataRev: rr.dataRev,
                viewRev: rr.viewRev,
                conversationId: rr.conversationId,
                syncPinSeq: rr.syncPinSeq,
                seq: rr.seq,
              };
            }
          }
          return okResp({
            ok: true,
            leaseExpiresAtMs: renew.leaseExpiresAtMs,
            desktopOpen: renew.desktopOpen,
            serverState: renew.serverState,
            ...(revInfo ? { revision: revInfo } : {}),
          });
        }

        case 'release': {
          // Bump generation FIRST so any in-flight acquire/RPC immediately invalidates and self-releases
          bumpGen(uiInfo.key);
          const inflight = panelInFlightAcquire.get(uiInfo.key);
          panelInFlightAcquire.delete(uiInfo.key);
          const existing = panelLeases.get(uiInfo.key);
          panelLeases.delete(uiInfo.key);

          let released = false;
          let reason = 'already_absent';
          if (existing?.leaseId) {
            const rel = await trackRelease(existing.leaseId, payload.reason || 'panel_unmount');
            released = Boolean(rel.ok);
            reason = rel.ok ? 'released' : rel.code || 'release_failed';
          }
          if (inflight?.promise) {
            await inflight.promise.catch(() => {});
            if (!existing?.leaseId) {
              released = true;
              reason = 'in_flight_cancelled';
            }
          }
          return okResp({ ok: true, released, reason });
        }

        case 'open_desktop': {
          if (client.checkMaintenanceLock()) {
            return errResp('MAINTENANCE_LOCKED', 'Maintenance lock active', 409);
          }
          const deskSt = getNamedLockStatus(dp.desktopWindowLockFile);
          if (deskSt.running) {
            // A-R.C: Focus and reuse existing desktop without mutating its launchOrigin/lifecycleTier ownership.
            const act = activateStandaloneMonitor(deskSt.lock);
            const h = await client.health({ autoStart: false }).catch(() => ({ ok: false }));
            const desktopLaunchOrigin = normalizeDesktopLaunchOrigin(deskSt.lock?.launchOrigin, 'unknown');
            const daemonLaunchOrigin = h?.ok ? normalizeLaunchOrigin(h.daemonLaunchOrigin, 'unknown') : 'unknown';
            const effectiveLifecycleTier = deriveEffectiveLifecycleTier({ desktopLaunchOrigin, daemonLaunchOrigin });
            return okResp({
              ok: true,
              focused: act.activated,
              opened: false,
              hostPid: deskSt.lock?.hostPid ?? deskSt.lock?.pid ?? null,
              managedBy: 'hub-desktop-host',
              desktopLaunchOrigin,
              daemonLaunchOrigin,
              effectiveLifecycleTier,
              hostBound: effectiveLifecycleTier === 'host_bound',
              lifecycleNotice: buildLifecycleNotice(effectiveLifecycleTier),
              reason: act.reason,
            });
          }
          const rtSt = getRuntimeWindowLockStatus(pathOpts);
          if (rtSt.running && (rtSt.mode === 'standalone' || rtSt.mode === 'legacy_popout')) {
            const act = activateStandaloneMonitor(rtSt.lock);
            return errResp('LEGACY_WRITER_ACTIVE', 'Legacy R1 monitor instance is active', 409, {
              ownerMode: rtSt.mode,
              activated: act.activated,
              existingPid: rtSt.lock?.pid ?? null,
            });
          }
          try {
            const launched = launchDesktopFn ? launchDesktopFn(payload.mode || null) : defaultLaunchDesktop(payload.mode || null);
            const h = await client.health({ autoStart: false }).catch(() => ({ ok: false }));
            const daemonLaunchOrigin = h?.ok ? normalizeLaunchOrigin(h.daemonLaunchOrigin, 'unknown') : 'ide_mcp';
            const effectiveLifecycleTier = deriveEffectiveLifecycleTier({ desktopLaunchOrigin: 'ide_mcp', daemonLaunchOrigin });
            return okResp({
              ok: true,
              opened: true,
              focused: false,
              hostPid: launched?.pid ?? null,
              managedBy: 'hub-desktop-host',
              desktopLaunchOrigin: 'ide_mcp',
              daemonLaunchOrigin,
              effectiveLifecycleTier,
              hostBound: true,
              lifecycleNotice: buildLifecycleNotice(effectiveLifecycleTier),
            });
          } catch (err) {
            return errResp('DESKTOP_LAUNCH_FAILED', err?.message || String(err), 500);
          }
        }

        case 'close_desktop': {
          const r = await client.closeDesktop();
          if (r.ok) {
            return okResp({
              ok: true,
              closed: Boolean(r.closed),
              windowExited: r.windowExited !== undefined ? Boolean(r.windowExited) : Boolean(r.closed),
              ...(r.stateDrained !== undefined ? { stateDrained: Boolean(r.stateDrained) } : {}),
              ...(r.handoffComplete !== undefined ? { handoffComplete: Boolean(r.handoffComplete) } : {}),
              reason: r.reason || null,
            });
          }
          return errResp(
            r.code || 'DESKTOP_NOT_RUNNING',
            r.error || (r.code === 'STATE_DRAIN_FAILED' ? 'Window closed but final state save failed' : r.code === 'CLOSE_INCOMPLETE' ? 'Desktop window failed to close cleanly' : 'Desktop not running'),
            r.statusCode || 409,
            {
              closed: Boolean(r.closed),
              windowExited: r.windowExited !== undefined ? Boolean(r.windowExited) : Boolean(r.closed),
              ...(r.stateDrained !== undefined ? { stateDrained: Boolean(r.stateDrained) } : {}),
              ...(r.handoffComplete !== undefined ? { handoffComplete: Boolean(r.handoffComplete) } : {}),
              reason: r.reason || null,
              ...(r.drainError ? { drainError: r.drainError } : {}),
            }
          );
        }

        case 'desktop_status': {
          const deskSt = getNamedLockStatus(dp.desktopWindowLockFile);
          const h = await client.health({ autoStart: false });
          const desktopOpen = Boolean(deskSt.running || h.desktopOpen);
          const desktopLaunchOrigin = deskSt.running
            ? normalizeDesktopLaunchOrigin(deskSt.lock?.launchOrigin, 'unknown')
            : h.ok && h.desktopLaunchOrigin
              ? normalizeDesktopLaunchOrigin(h.desktopLaunchOrigin, 'unknown')
              : null;
          const daemonLaunchOrigin = h.ok ? normalizeLaunchOrigin(h.daemonLaunchOrigin, 'unknown') : null;
          const effectiveLifecycleTier = desktopOpen
            ? deriveEffectiveLifecycleTier({
                desktopLaunchOrigin: desktopLaunchOrigin || 'unknown',
                daemonLaunchOrigin: daemonLaunchOrigin || 'unknown',
              })
            : null;
          return okResp({
            ok: true,
            desktopOpen,
            hostPid: deskSt.lock?.hostPid ?? deskSt.lock?.pid ?? null,
            windowMode: deskSt.lock?.windowMode || null,
            desktopLaunchOrigin,
            daemonLaunchOrigin,
            effectiveLifecycleTier,
            hostBound: effectiveLifecycleTier === 'host_bound',
            lifecycleNotice: effectiveLifecycleTier ? buildLifecycleNotice(effectiveLifecycleTier) : null,
            daemonHealthy: Boolean(h.ok),
            daemonPid: h.ok ? h.pid : null,
            daemonNonce: h.ok ? h.nonce : null,
            leasesCount: h.ok ? h.leasesCount : 0,
            userShutdownLatched: client.isUserShutdownLatched(),
          });
        }

        case 'sync_pin_all': {
          const lRes = await ensurePanelLease(uiInfo, { autoStart: true });
          if (!lRes.ok) return errResp(lRes.code || 'DAEMON_UNAVAILABLE', lRes.error, lRes.statusCode || 503);
          const r = await client.syncPinAll({
            conversationId: payload.conversationId ?? null,
            followMode: payload.followMode || 'view',
            baseSyncSeq: payload.baseSyncSeq,
          });
          if (r.ok && r.desktop) {
            // Keep cached local panel view metadata synchronized with atomic broadcast
            for (const rec of panelLeases.values()) {
              rec.followMode = r.mcpApp?.defaultFollowMode || payload.followMode || 'view';
              rec.pinnedConversationId = r.mcpApp?.pinnedConversationId ?? null;
            }
          }
          return r.ok ? okResp(r) : errResp(r.code || 'SYNC_PIN_FAILED', r.error, r.statusCode || 409, r);
        }

        case 'shutdown_daemon': {
          if (payload.confirm !== true) {
            return errResp('CONFIRM_REQUIRED', 'shutdown_daemon requires confirm: true', 400);
          }
          const r = await client.shutdown({ confirm: true, reason: payload.reason === 'maintenance' ? 'maintenance' : 'user_shutdown' });
          if (r.ok) {
            panelLeases.clear();
          }
          return r.ok ? okResp(r) : errResp(r.code || 'SHUTDOWN_FAILED', r.error, r.statusCode || 400, r);
        }

        default:
          return errResp('INVALID_ACTION', `Unsupported action: ${action}`, 400);
      }
    } catch (err) {
      return errResp('PROXY_ERROR', err?.message || String(err), 500);
    }
  };

  const releaseAllLeases = async ({ permanent = false, timeoutMs = 4000 } = {}) => {
    if (permanent) serverClosed = true;
    const keys = new Set([...panelLeases.keys(), ...panelInFlightAcquire.keys(), ...panelGenerations.keys()]);
    for (const k of keys) bumpGen(k);
    const entries = [...panelLeases.values()];
    panelLeases.clear();
    panelInFlightAcquire.clear();

    const errors = [];
    let releasedCount = 0;
    for (const rec of entries) {
      const rp = trackRelease(rec.leaseId, permanent ? 'mcp_server_exit' : 'panel_reset_all');
      rp.then((r) => {
        if (r?.ok) releasedCount++;
        else if (r) errors.push({ code: r.code || 'RELEASE_FAILED', reason: String(r.error || r.reason || '').slice(0, 120) });
      });
    }

    // C-08: Bounded drain loop that keeps waiting until BOTH activeLeaseOps AND any newly spawned pendingReleases settle!
    const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 4000);
    let timedOut = false;
    while (activeLeaseOps.size > 0 || pendingReleases.size > 0) {
      const batch = [...activeLeaseOps, ...pendingReleases];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      let timer = null;
      await Promise.race([
        Promise.allSettled(batch),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, remaining);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      if (timedOut) break;
    }

    if (timedOut || errors.length > 0) {
      const rec = {
        atMs: Date.now(),
        code: timedOut ? 'CLEANUP_TIMEOUT' : 'CLEANUP_PARTIAL_FAILURE',
        pendingActiveOps: activeLeaseOps.size,
        pendingReleases: pendingReleases.size,
        errors: errors.slice(0, 10),
      };
      lastCleanupErrors.push(rec);
      if (lastCleanupErrors.length > 10) lastCleanupErrors.shift();
      return {
        ok: false,
        code: rec.code,
        releasedCount,
        pendingActiveOps: rec.pendingActiveOps,
        pendingReleases: rec.pendingReleases,
        errors: rec.errors,
      };
    }

    return { ok: true, releasedCount, pendingActiveOps: 0, pendingReleases: 0, errors: [] };
  };

  return {
    handle,
    releaseAllLeases,
    getActivePanelCount: () => panelLeases.size,
    getInFlightAcquireCount: () => panelInFlightAcquire.size,
    getActiveOpsCount: () => activeLeaseOps.size + pendingReleases.size,
    getLastCleanupErrors: () => [...lastCleanupErrors],
    getPanelLeasesSnapshot: () => [...panelLeases.entries()].map(([k, v]) => ({ key: k, leaseId: v.leaseId, gen: v.gen, entryKind: v.entryKind, panelId: v.panelId, visible: v.visible })),
    client,
  };
}
