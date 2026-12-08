/**
 * Antigravity Hub — Single Source of Truth for Console Modules (Backend + Frontend).
 * Pure ESM with zero Node-only imports so both Node.js core and esbuild browser UI share it directly.
 */

export const MODULE_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'monitor',
    tier: 'core',
    locked: true,
    defaultEnabled: true,
    iconId: 'ico-monitor',
    navLabelKey: 'nav.monitor',
    navTitleKey: 'nav.monitorTitle',
    descKey: 'settings.modules.monitorDesc',
    subTabs: Object.freeze(['context', 'calls', 'stats', 'vault']),
  }),
  Object.freeze({
    id: 'review',
    tier: 'optional',
    locked: false,
    defaultEnabled: true,
    iconId: 'ico-review',
    navLabelKey: 'nav.review',
    navTitleKey: 'nav.reviewTitle',
    descKey: 'settings.modules.reviewDesc',
    alertDotRailId: 'railReviewAlertDot',
    alertDotTopId: 'topBarReviewDot',
    subTabs: Object.freeze([]),
  }),
  Object.freeze({
    id: 'governance',
    tier: 'optional',
    locked: false,
    defaultEnabled: true,
    iconId: 'ico-governance',
    navLabelKey: 'nav.governance',
    navTitleKey: 'nav.governanceTitle',
    descKey: 'settings.modules.governanceDesc',
    alertDotRailId: 'railGovAlertDot',
    alertDotTopId: 'topBarGovDot',
    subTabs: Object.freeze(['overview', 'assets', 'profiles']),
  }),
  Object.freeze({
    id: 'prompts',
    tier: 'optional',
    locked: false,
    defaultEnabled: true,
    iconId: 'ico-prompts',
    navLabelKey: 'nav.prompts',
    navTitleKey: 'nav.promptsTitle',
    descKey: 'settings.modules.promptsDesc',
    subTabs: Object.freeze([]),
  }),
  Object.freeze({
    id: 'clientMods',
    tier: 'high_risk',
    locked: false,
    defaultEnabled: false,
    requiresRiskAck: true,
    iconId: 'ico-client-mods',
    navLabelKey: 'nav.clientMods',
    navTitleKey: 'nav.clientModsTitle',
    descKey: 'settings.modules.clientModsDesc',
    alertDotRailId: 'railClientModsAlertDot',
    alertDotTopId: 'topBarClientModsDot',
    subTabs: Object.freeze(['runtime', 'i18n', 'appearance']),
  }),
]);

export const MODULE_BY_ID = Object.freeze(
  Object.fromEntries(MODULE_REGISTRY.map((m) => [m.id, m]))
);

export const CONSOLE_MODULES = Object.freeze(MODULE_REGISTRY.map((m) => m.id));

export const OPTIONAL_MODULE_IDS = Object.freeze(
  MODULE_REGISTRY.filter((m) => !m.locked).map((m) => m.id)
);

export const DEFAULT_MODULE_STATES = Object.freeze(
  Object.fromEntries(
    MODULE_REGISTRY.filter((m) => !m.locked).map((m) => [m.id, m.defaultEnabled])
  )
);

/**
 * Legacy v1.6.x module names accepted by ctx_open_monitor / config migration
 * and transparently routed to the unified clientMods module.
 */
export const LEGACY_MODULE_ALIASES = Object.freeze({
  i18n: Object.freeze({ module: 'clientMods', subTab: 'i18n' }),
  appearance: Object.freeze({ module: 'clientMods', subTab: 'appearance' }),
});

export const ACCEPTED_MODULE_INPUTS = Object.freeze([
  ...CONSOLE_MODULES,
  ...Object.keys(LEGACY_MODULE_ALIASES),
]);

/**
 * Normalize a requested module + optional subTab, resolving legacy aliases
 * ('i18n' | 'appearance' -> 'clientMods').
 */
export function resolveModuleTarget(rawModule, rawSubTab = null) {
  const key = String(rawModule || '').trim();
  if (Object.prototype.hasOwnProperty.call(LEGACY_MODULE_ALIASES, key)) {
    const alias = LEGACY_MODULE_ALIASES[key];
    return {
      module: alias.module,
      subTab: alias.subTab,
      nestedTab: rawSubTab ? String(rawSubTab).trim() : null,
      fromLegacyAlias: key,
    };
  }
  if (Object.prototype.hasOwnProperty.call(MODULE_BY_ID, key)) {
    return {
      module: key,
      subTab: rawSubTab ? String(rawSubTab).trim() : null,
      nestedTab: null,
      fromLegacyAlias: null,
    };
  }
  return {
    module: 'monitor',
    subTab: rawSubTab ? String(rawSubTab).trim() : null,
    nestedTab: null,
    fromLegacyAlias: null,
  };
}

/**
 * Check whether a console module is currently enabled in config.
 */
export function isModuleEnabled(config, moduleId) {
  const meta = MODULE_BY_ID[moduleId];
  if (!meta) return false;
  if (meta.locked) return true;
  const raw = config?.modules?.[moduleId];
  return raw === undefined ? meta.defaultEnabled : Boolean(raw);
}

/**
 * Return ordered list of enabled console module IDs.
 */
export function getEnabledModules(config) {
  return CONSOLE_MODULES.filter((id) => isModuleEnabled(config, id));
}
