/*
 * Shared prefsV2 CAS synchronization helpers for MCP-App controller & Desktop monitor.
 */

export const PREFS_FIELD_SCOPE = Object.freeze({
  theme: ['shared', 'shared.theme', 'theme'],
  language: ['shared', 'shared.language', 'language'],
  tokenNumberFormat: ['shared', 'shared.tokenNumberFormat', 'tokenNumberFormat'],
  contextWarningPct: ['shared', 'shared.contextWarningPct', 'contextWarningPct'],
  pollIntervalMs: ['shared', 'shared.pollIntervalMs', 'pollIntervalMs'],
  idlePollIntervalMs: ['shared', 'shared.idlePollIntervalMs', 'idlePollIntervalMs'],
  cnyPerUsd: ['shared', 'shared.cnyPerUsd', 'cnyPerUsd'],
  statsCurrency: ['shared', 'shared.statsCurrency', 'statsCurrency'],
  modelLimits: ['shared', 'shared.modelLimits', 'modelLimits'],
  customModelLimits: ['shared', 'shared.modelLimits', 'modelLimits'],
  pricing: ['shared', 'shared.pricing', 'pricing'],
  followMode: ['desktop', 'desktop.followMode', 'followMode'],
  pinnedConversationId: ['desktop', 'desktop.pinnedConversationId', 'pinnedConversationId'],
  defaultFollowMode: ['mcpApp', 'mcpApp.defaultFollowMode', 'defaultFollowMode'],
  mcpPinnedConversationId: ['mcpApp', 'mcpApp.pinnedConversationId', 'pinnedConversationId'],
  miniBarModules: ['desktop', 'desktop.miniBarModules', 'miniBarModules'],
  miniBarWidth: ['desktop', 'desktop.miniBarWidth', 'miniBarWidth'],
  popout: ['desktop', 'desktop.popout', 'popout'],
});

export function syncFieldRevs(state, prefsObj, fieldRevs) {
  const src = fieldRevs || prefsObj?.fieldRevs;
  if (src && typeof src === 'object') {
    state.fieldRevs = { ...(state.fieldRevs || {}), ...src };
  }
}

export function flattenPrefsForUi(currentPrefs, prefsObj, { isMcpHost = false } = {}) {
  const cur = currentPrefs || {};
  if (!prefsObj || typeof prefsObj !== 'object') return cur;
  if (prefsObj.schemaVersion === 2 && prefsObj.shared) {
    const entry = isMcpHost ? (prefsObj.mcpApp || {}) : (prefsObj.desktop || {});
    const next = {
      ...cur,
      schemaVersion: 2,
      syncPinSeq: Number(prefsObj.syncPinSeq ?? cur.syncPinSeq ?? 0),
      theme: prefsObj.shared.theme ?? cur.theme,
      language: prefsObj.shared.language ?? cur.language,
      tokenNumberFormat: prefsObj.shared.tokenNumberFormat ?? cur.tokenNumberFormat ?? 'en',
      contextWarningPct: prefsObj.shared.contextWarningPct ?? cur.contextWarningPct,
      pollIntervalMs: prefsObj.shared.pollIntervalMs ?? cur.pollIntervalMs,
      idlePollIntervalMs: prefsObj.shared.idlePollIntervalMs ?? cur.idlePollIntervalMs,
      cnyPerUsd: prefsObj.shared.cnyPerUsd ?? cur.cnyPerUsd,
      statsCurrency: prefsObj.shared.statsCurrency ?? cur.statsCurrency ?? 'USD',
      modelLimits: prefsObj.shared.modelLimits ?? cur.modelLimits,
      pricing: prefsObj.shared.pricing ?? cur.pricing,
      followMode: isMcpHost
        ? (entry.defaultFollowMode ?? cur.followMode)
        : (entry.followMode ?? cur.followMode),
      pinnedConversationId: entry.pinnedConversationId ?? null,
      fieldRevs: { ...(prefsObj.fieldRevs || {}) },
    };
    if (!isMcpHost && prefsObj.desktop) {
      next.miniBarModules = prefsObj.desktop.miniBarModules ?? cur.miniBarModules;
      next.miniBarWidth = prefsObj.desktop.miniBarWidth ?? cur.miniBarWidth;
      next.popout = { ...(cur.popout || {}), ...(prefsObj.desktop.popout || {}) };
    }
    return next;
  }
  const merged = { ...cur, ...prefsObj };
  if (cur.popout || prefsObj.popout) {
    merged.popout = { ...(cur.popout || {}), ...(prefsObj.popout || {}) };
  }
  if (!merged.tokenNumberFormat) merged.tokenNumberFormat = 'en';
  if (!merged.statsCurrency) merged.statsCurrency = 'USD';
  return merged;
}

function isCasConflictError(err) {
  const code = err?.code || '';
  const msg = String(err?.message || '');
  return (
    code === 'PREFS_CONFLICT' ||
    code === 'PREFS_REVISION_REQUIRED' ||
    msg.includes('PREFS_CONFLICT') ||
    msg.includes('PREFS_REVISION_REQUIRED') ||
    msg.includes('baseFieldRevs')
  );
}

function groupPatchByScope(patch, state) {
  const grouped = new Map();
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) continue;
    const mapping = PREFS_FIELD_SCOPE[k];
    if (!mapping) continue;
    const [scope, fqKey, wireKey] = mapping;
    if (!grouped.has(scope)) grouped.set(scope, { patch: {}, fqKeys: [] });
    const bucket = grouped.get(scope);
    bucket.patch[wireKey || k] = v;
    if (!bucket.fqKeys.includes(fqKey)) bucket.fqKeys.push(fqKey);
  }
  const out = [];
  for (const [scope, { patch: scopePatch, fqKeys }] of grouped.entries()) {
    const baseFieldRevs = {};
    for (const fqKey of fqKeys) {
      const rev = state.fieldRevs?.[fqKey] ?? state.prefs?.fieldRevs?.[fqKey];
      if (Number.isInteger(rev) && rev >= 1) baseFieldRevs[fqKey] = rev;
    }
    out.push({ scope, scopePatch, fqKeys, baseFieldRevs });
  }
  return out;
}

export async function applyPrefsPatch({
  state,
  patch,
  managePrefs,
  fetchLatestPrefs = null,
  isMcpHost = false,
  normalizeLangFn = null,
}) {
  const batches = groupPatchByScope(patch, state);
  let lastRes = null;
  for (const { scope, scopePatch, fqKeys } of batches) {
    const hasAllFieldRevs = () =>
      fqKeys.every((fqKey) => {
        const rev = state.fieldRevs?.[fqKey] ?? state.prefs?.fieldRevs?.[fqKey];
        return Number.isInteger(rev) && rev >= 1;
      });

    const refreshRevsFromServer = async () => {
      if (typeof fetchLatestPrefs === 'function') {
        const latest = await fetchLatestPrefs().catch(() => null);
        syncFieldRevs(state, latest?.prefs || latest, latest?.fieldRevs);
      }
      if (!hasAllFieldRevs()) {
        const latest = await managePrefs({ op: 'get', action: 'get' }).catch(() => null);
        syncFieldRevs(state, latest?.prefs, latest?.fieldRevs);
      }
    };

    const buildArgs = () => {
      const baseFieldRevs = {};
      for (const fqKey of fqKeys) {
        const rev = state.fieldRevs?.[fqKey] ?? state.prefs?.fieldRevs?.[fqKey];
        if (Number.isInteger(rev) && rev >= 1) baseFieldRevs[fqKey] = rev;
      }
      const args = { op: 'update', action: 'update', scope, patch: scopePatch };
      if (Object.keys(baseFieldRevs).length > 0) args.baseFieldRevs = baseFieldRevs;
      return args;
    };

    if (!hasAllFieldRevs()) {
      await refreshRevsFromServer();
    }

    let res;
    try {
      res = await managePrefs(buildArgs());
    } catch (err) {
      if (!isCasConflictError(err)) throw err;
      if (err?.currentFieldRevs && typeof err.currentFieldRevs === 'object') {
        syncFieldRevs(state, err.currentPrefs, err.currentFieldRevs);
      } else {
        await refreshRevsFromServer();
      }
      if (!hasAllFieldRevs()) {
        await refreshRevsFromServer();
      }
      res = await managePrefs(buildArgs());
    }

    syncFieldRevs(state, res?.prefs, res?.fieldRevs);
    if (res?.prefs) {
      state.prefs = flattenPrefsForUi(state.prefs, res.prefs, { isMcpHost });
      if (typeof normalizeLangFn === 'function') {
        state.lang = normalizeLangFn(state.prefs.language);
      }
      state.lastRev = '';
    }
    lastRes = res;
  }
  return lastRes;
}
