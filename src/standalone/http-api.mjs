/**
 * Strict offline whitelist HTTP RPC dispatcher for standalone Antigravity Hub Monitor.
 * NEVER imports or exposes legacy plugin modules (i18n, appearance, review, governance, prompts).
 */

export const STANDALONE_ALLOWED_TOOLS = new Set([
  'monitor_get_snapshot',
  'monitor_get_analysis',
  'monitor_get_history',
  'monitor_get_vault_readonly',
  'monitor_prefs_manage',
  'monitor_maintenance',
]);

export const STANDALONE_OFFLINE_CSP =
  "default-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'";

function okResponse(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function errorResponse(message, code = 400) {
  return {
    isError: true,
    statusCode: code,
    content: [{ type: 'text', text: String(message || 'Request failed') }],
    structuredContent: { ok: false, error: String(message || 'Request failed'), statusCode: code },
  };
}

export function createStandaloneToolHandler(monitorService) {
  return async function handleStandaloneTool(name, args = {}) {
    const toolName = String(name || '').trim();
    if (!STANDALONE_ALLOWED_TOOLS.has(toolName)) {
      return errorResponse(`Forbidden tool in standalone monitor mode: ${toolName}`, 403);
    }

    try {
      switch (toolName) {
        case 'monitor_get_snapshot':
          return okResponse(await monitorService.getSnapshot(args || {}));
        case 'monitor_get_analysis':
          return okResponse(await monitorService.getAnalysis(args || {}));
        case 'monitor_get_history':
          return okResponse(await monitorService.getHistory(args || {}));
        case 'monitor_get_vault_readonly':
          return okResponse(await monitorService.getVaultReadonly(args || {}));
        case 'monitor_prefs_manage':
          return okResponse(await monitorService.managePrefs(args || {}));
        case 'monitor_maintenance':
          return okResponse(await monitorService.maintenance(args || {}));
        default:
          return errorResponse(`Forbidden tool: ${toolName}`, 403);
      }
    } catch (err) {
      return errorResponse(err?.message || String(err), 500);
    }
  };
}
