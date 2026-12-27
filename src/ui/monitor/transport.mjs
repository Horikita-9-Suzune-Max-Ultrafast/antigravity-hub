/**
 * Dual-host RPC transport abstraction for the shared Antigravity Hub monitor controller.
 * - createDesktopHttpTransport: Same-origin localhost HTTP with uiSessionToken (strictly 6-tool read-only Vault whitelist).
 * - createMcpAppBridgeTransport: SEP-1865 app_monitor_rpc bridge (all 13 actions) + authorized app_vault_manage CRUD.
 */
import { createMonitorRpc } from './rpc.mjs';

function makePanelId() {
  try {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      return `mcp-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
  } catch { /* fallback below */ }
  return `mcp-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
}

function makeRpcError(sc, fallbackMsg = 'RPC_ERROR') {
  const err = new Error(sc?.error || sc?.message || fallbackMsg);
  err.code = sc?.code || null;
  err.statusCode = sc?.statusCode || null;
  err.payload = sc || null;
  return err;
}

export function createDesktopHttpTransport({ token = '', clientId = '', onShutdownHub = null } = {}) {
  const rpc = createMonitorRpc({ token });

  return {
    hostMode: 'desktop',
    canWriteVault: false,
    canManageDesktop: false,
    canSyncPinAll: false,
    getSnapshot: (args = {}) => rpc.getSnapshot(args),
    getAnalysis: (args = {}) => rpc.getAnalysis(args),
    getHistory: (args = {}) => rpc.getHistory(args),
    getVault: (args = {}) => rpc.getVaultReadonly(args),
    managePrefs: (args = {}) => rpc.managePrefs(args),
    maintenance: (args = {}) => rpc.maintenance(args),
    heartbeat: async () => rpc.sendHeartbeat(clientId),
    release: async () => {
      rpc.sendClosingBeacon(clientId);
      return { ok: true, released: true };
    },
    desktopStatus: async () => ({ ok: true, desktopOpen: true }),
    openDesktop: async () => ({ ok: true, opened: false, focused: true }),
    closeDesktop: async () => ({ ok: false, code: 'NOT_SUPPORTED_IN_DESKTOP' }),
    syncPinAll: async () => ({ ok: false, code: 'NOT_SUPPORTED_IN_DESKTOP' }),
    shutdownDaemon: async () => {
      if (typeof onShutdownHub === 'function') {
        await onShutdownHub();
        return { ok: true, stopping: true };
      }
      return { ok: false, code: 'SHUTDOWN_BRIDGE_MISSING' };
    },
  };
}

export function createMcpAppBridgeTransport({
  getMcpApp,
  panelId = makePanelId(),
  entryKind = 'panel',
  onCapsUpdate = null,
} = {}) {
  const getApp = () => (typeof getMcpApp === 'function' ? getMcpApp() : getMcpApp);

  async function callRawTool(name, args = {}, { signal = null } = {}) {
    const app = getApp();
    if (!app) {
      const err = new Error('MCP App not connected');
      err.code = 'BRIDGE_DISCONNECTED';
      throw err;
    }
    if (signal?.aborted) {
      const err = new Error('ABORTED');
      err.name = 'AbortError';
      err.code = 'ABORTED';
      throw err;
    }
    const res = signal
      ? await app.callServerTool({ name, arguments: args }, { signal })
      : await app.callServerTool({ name, arguments: args });
    const sc = res?.structuredContent ?? null;
    if (res?.isError || sc?.ok === false) {
      throw makeRpcError(sc, res?.content?.[0]?.text || `${name} failed`);
    }
    return sc ?? res;
  }

  async function callMonitorRpc(action, payload = {}, opts = {}) {
    return callRawTool(
      'app_monitor_rpc',
      {
        action,
        panelId,
        entryKind,
        payload,
      },
      opts
    );
  }

  return {
    hostMode: 'mcp-app',
    panelId,
    canWriteVault: true,
    canManageDesktop: true,
    canSyncPinAll: true,
    getSnapshot: (args = {}, opts = {}) => callMonitorRpc('snapshot', args, opts),
    getAnalysis: (args = {}, opts = {}) => callMonitorRpc('analysis', args, opts),
    getHistory: (args = {}, opts = {}) => callMonitorRpc('history', args, opts),
    getVault: async (args = {}, opts = {}) => {
      try {
        // Prefer full MCP Server Vault CRUD endpoint so MCP-App gets live index.sqlite & FTS5 search
        const res = await callRawTool(
          'app_vault_manage',
          {
            action: 'list',
            query: args.query || undefined,
            kind: args.kind || undefined,
            limit: args.limit ?? 50,
            project: args.project || undefined,
          },
          opts
        );
        return {
          ok: true,
          readonly: false,
          items: Array.isArray(res?.items) ? res.items : Array.isArray(res?.memories) ? res.memories : [],
          total: res?.total ?? null,
          project: res?.project || null,
          note: res?.note || null,
        };
      } catch (err) {
        if (err?.code === 'ABORTED' || err?.name === 'AbortError') throw err;
        // Fallback to daemon read-only vault view if app_vault_manage is unavailable
        return callMonitorRpc('vault_readonly', args, opts);
      }
    },
    saveVault: (payload = {}, opts = {}) =>
      callRawTool('app_vault_manage', { action: 'save', ...payload }, opts),
    archiveVault: (payload = {}, opts = {}) =>
      callRawTool('app_vault_manage', { action: 'archive', ...payload }, opts),
    buildCapsule: (payload = {}, opts = {}) =>
      callRawTool('app_vault_manage', { action: 'capsule', ...payload }, opts),
    managePrefs: (args = {}, opts = {}) => {
      const { action, op, ...rest } = args || {};
      return callMonitorRpc('prefs', { op: op || action || 'get', ...rest }, opts);
    },
    maintenance: (args = {}, opts = {}) => {
      const { action, op, ...rest } = args || {};
      return callMonitorRpc('maintenance', { op: op || action || 'status', ...rest }, opts);
    },
    heartbeat: (payload = {}, opts = {}) => callMonitorRpc('heartbeat', payload, opts),
    release: (reason = 'panel_unmount') =>
      callMonitorRpc('release', { reason }).catch(() => ({ ok: false, released: false })),
    desktopStatus: (opts = {}) => callMonitorRpc('desktop_status', {}, opts),
    openDesktop: (payload = { mode: 'console' }, opts = {}) =>
      callMonitorRpc('open_desktop', payload, opts),
    closeDesktop: (opts = {}) => callMonitorRpc('close_desktop', {}, opts),
    syncPinAll: (payload = {}, opts = {}) => callMonitorRpc('sync_pin_all', payload, opts),
    shutdownDaemon: (reason = 'user_shutdown', opts = {}) =>
      callMonitorRpc('shutdown_daemon', { confirm: true, reason }, opts),
    notifyHostCaps: () => {
      const app = getApp();
      const caps = app?.getHostCapabilities?.() || null;
      if (caps && typeof onCapsUpdate === 'function') onCapsUpdate(caps);
      return caps;
    },
  };
}
