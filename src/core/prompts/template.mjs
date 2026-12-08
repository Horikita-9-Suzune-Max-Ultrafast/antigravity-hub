/**
 * Pure ESM Prompt Preset template variable engine (zero Node dependencies).
 * Shared directly between Node.js backend and esbuild browser UI bundles.
 *
 * Supported syntax:
 * - {{name}}             required manual placeholder
 * - {{name=defaultVal}}  optional manual placeholder with prefilled default
 *
 * Intentionally does NOT inject environment, workspace, or Git context.
 */

export const MAX_PROMPT_VARIABLES = 20;

const VAR_TOKEN_RE = /\{\{\s*([^}=|\r\n]{1,48})(?:=([^}\r\n]{0,200}))?\s*\}\}/g;

/**
 * Extract deduplicated manual template variables in order of first appearance.
 */
export function extractPromptVariables(content) {
  const src = String(content ?? '');
  if (!src.includes('{{')) return [];
  const seen = new Map();
  const list = [];
  VAR_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = VAR_TOKEN_RE.exec(src)) !== null) {
    const name = String(match[1] || '').trim();
    if (!name) continue;
    const hasDefault = match[2] !== undefined;
    const defaultValue = hasDefault ? String(match[2]).trim() : '';
    if (seen.has(name)) {
      const existing = seen.get(name);
      if (!existing.defaultValue && defaultValue) {
        existing.defaultValue = defaultValue;
        existing.required = false;
      }
      continue;
    }
    if (list.length >= MAX_PROMPT_VARIABLES) break;
    const entry = {
      name,
      defaultValue,
      required: !hasDefault || defaultValue.length === 0,
    };
    seen.set(name, entry);
    list.push(entry);
  }
  return list;
}

/**
 * Render prompt template by replacing {{name}} and {{name=default}} placeholders.
 */
export function renderPromptTemplate(content, values = {}) {
  const src = String(content ?? '');
  const vars = extractPromptVariables(src);
  if (vars.length === 0) {
    return { text: src, missing: [], variableCount: 0 };
  }
  const vals = values && typeof values === 'object' ? values : {};
  const missingSet = new Set();
  const resolvedByName = new Map();

  for (const v of vars) {
    const rawProvided = Object.prototype.hasOwnProperty.call(vals, v.name) ? vals[v.name] : undefined;
    const provided = rawProvided === undefined || rawProvided === null ? '' : String(rawProvided);
    const chosen = provided.trim().length > 0 ? provided : v.defaultValue;
    if (!chosen || !chosen.trim()) {
      missingSet.add(v.name);
      resolvedByName.set(v.name, '');
    } else {
      resolvedByName.set(v.name, chosen);
    }
  }

  VAR_TOKEN_RE.lastIndex = 0;
  const text = src.replace(VAR_TOKEN_RE, (full, rawName, rawDefault) => {
    const name = String(rawName || '').trim();
    if (!name) return full;
    if (resolvedByName.has(name)) {
      const val = resolvedByName.get(name);
      if (val && val.trim()) return val;
    }
    if (rawDefault !== undefined && String(rawDefault).trim()) {
      return String(rawDefault).trim();
    }
    return full;
  });

  return {
    text,
    missing: [...missingSet],
    variableCount: vars.length,
  };
}
