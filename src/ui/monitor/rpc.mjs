/*
 * Strict 6-tool production RPC adapter for standalone Antigravity Hub Monitor.
 * Zero mock fallbacks; strictly communicates over same-origin token-protected localhost HTTP.
 */

const ALLOWED_TOOLS = new Set([
  'monitor_get_snapshot',
  'monitor_get_analysis',
  'monitor_get_history',
  'monitor_get_vault_readonly',
  'monitor_prefs_manage',
  'monitor_maintenance',
]);

export function createMonitorRpc({ token = '' } = {}) {
  const safeToken = String(token || '');

  async function callTool(name, args = {}) {
    if (!ALLOWED_TOOLS.has(name)) {
      throw new Error(`Disallowed tool in standalone monitor: ${name}`);
    }
    const resp = await fetch(`/api/tool?token=${encodeURIComponent(safeToken)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-cc-token': safeToken,
      },
      body: JSON.stringify({ name, arguments: args || {} }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      const sc = data?.structuredContent;
      const err = new Error(sc?.error || data?.error || data?.content?.[0]?.text || `HTTP ${resp.status}`);
      err.code = sc?.code || data?.code || null;
      err.statusCode = resp.status;
      throw err;
    }
    if (data?.isError) {
      const sc = data?.structuredContent;
      const err = new Error(sc?.error || data?.error || data?.content?.[0]?.text || 'RPC error');
      err.code = sc?.code || data?.code || null;
      err.statusCode = sc?.statusCode || null;
      throw err;
    }
    return data?.structuredContent ?? data;
  }

  return {
    getSnapshot: (args = {}) => callTool('monitor_get_snapshot', args),
    getAnalysis: (args = {}) => callTool('monitor_get_analysis', args),
    getHistory: (args = {}) => callTool('monitor_get_history', args),
    getVaultReadonly: (args = {}) => callTool('monitor_get_vault_readonly', args),
    managePrefs: (args = {}) => callTool('monitor_prefs_manage', args),
    maintenance: (args = {}) => callTool('monitor_maintenance', args),
    sendHeartbeat: async (clientId) => {
      if (!safeToken || !clientId) return null;
      const resp = await fetch(`/api/popout/heartbeat?token=${encodeURIComponent(safeToken)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cc-token': safeToken,
        },
        body: JSON.stringify({ clientId }),
      });
      return resp.ok ? resp.json().catch(() => null) : null;
    },
    sendClosingBeacon: (clientId) => {
      if (!safeToken || !clientId) return;
      const url = `/api/popout/closing?token=${encodeURIComponent(safeToken)}&clientId=${encodeURIComponent(clientId)}`;
      const payload = JSON.stringify({ clientId });
      try {
        if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
          navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
        } else if (typeof fetch === 'function') {
          fetch(url, { method: 'POST', body: payload, keepalive: true }).catch(() => {});
        }
      } catch {
        /* ignore unload beacon error */
      }
    },
  };
}
