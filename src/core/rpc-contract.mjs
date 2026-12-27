/**
 * Pure shared RPC operation and prefs scope contract helpers (zero I/O, zero sqlite).
 */

export const PREFS_OPS = new Set(['get', 'update', 'set_visibility']);
export const MAINTENANCE_OPS = new Set(['status', 'export_diagnostics', 'rebuild_cache']);

export const ALLOWED_PREFS_SCOPES_BY_CONSUMER = Object.freeze({
  'mcp-app': new Set(['shared', 'mcpApp', 'desktop_bar']),
  desktop: new Set(['shared', 'desktop', 'desktop_bar']),
});

export function normalizeRpcOp(args = {}, { allowed, defaultOp }) {
  const rawObj = args && typeof args === 'object' ? args : {};
  const hasOp = rawObj.op !== undefined && rawObj.op !== null && String(rawObj.op).trim() !== '';
  const hasAction = rawObj.action !== undefined && rawObj.action !== null && String(rawObj.action).trim() !== '';

  if (hasOp && hasAction) {
    const opVal = String(rawObj.op).trim();
    const actionVal = String(rawObj.action).trim();
    if (opVal !== actionVal) {
      return {
        ok: false,
        statusCode: 400,
        code: 'CONFLICTING_OP_ACTION',
        error: `Conflicting op (${opVal}) and action (${actionVal})`,
      };
    }
    if (!allowed.has(opVal)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_OPERATION',
        error: `Unsupported operation: ${opVal}`,
      };
    }
    return { ok: true, op: opVal };
  }

  const chosen = hasOp
    ? String(rawObj.op).trim()
    : hasAction
      ? String(rawObj.action).trim()
      : defaultOp;

  if (!allowed.has(chosen)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_OPERATION',
      error: `Unsupported operation: ${chosen}`,
    };
  }
  return { ok: true, op: chosen };
}

export function isAllowedScopeForConsumer(consumerKind, scope) {
  if (!consumerKind) return scope === 'shared' || scope === 'desktop' || scope === 'desktop_bar' || scope === 'mcpApp';
  const allowed = ALLOWED_PREFS_SCOPES_BY_CONSUMER[consumerKind];
  if (!allowed) return false;
  return allowed.has(scope);
}
