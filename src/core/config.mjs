import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDataPaths } from './paths.mjs';
import { atomicWriteJsonObj, createLruCache, withFileLockSync } from './fs-utils.mjs';
import {
  CONSOLE_MODULES,
  DEFAULT_MODULE_STATES,
  OPTIONAL_MODULE_IDS,
  resolveModuleTarget,
  isModuleEnabled,
} from './module-registry.mjs';

export const I18N_ISOLATED = true;
export const VALID_POLL_INTERVALS = [3, 5, 10, 30, 60, 0];
export const VALID_UI_LANGUAGES = ['zh-CN', 'en'];
export const VALID_CURRENCIES = ['CNY', 'USD'];
export const VALID_MINI_BAR_MODULES = ['context', 'cache', 'elapsed', 'kv', 'tps', 'model'];
export const VALID_MINI_BAR_PRESETS = ['full', 'wide', 'standard', 'compact', 'minimal', 'custom'];
export const VALID_CONSOLE_MODULES = [...CONSOLE_MODULES];
export const VALID_WINDOW_MODES = ['console', 'minibar', 'orb'];

const CNY_TIMEZONE_RE = /^Asia\/(Shanghai|Chongqing|Harbin|Urumqi|Hong_Kong|Macau|Taipei)/i;

export function detectDefaultCurrency() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    return CNY_TIMEZONE_RE.test(tz) ? 'CNY' : 'USD';
  } catch {
    return 'USD';
  }
}

const configReadCache = createLruCache(16);

export const DEFAULT_CONFIG = {
  version: 3,
  uiLanguage: 'zh-CN',
  currency: detectDefaultCurrency(),
  cnyPerUsd: 7.2,
  pollIntervalSec: 5,
  auxAutoOpen: true,
  modules: {
    ...DEFAULT_MODULE_STATES,
  },
  clientMods: {
    riskAcknowledgedAt: null,
  },
  popout: {
    enabled: false,
    autoLaunchOnStartup: true,
    autoLaunchFromSidebar: true,
    alwaysOnTop: true,
    maximized: false,
    size: '460x720',
    position: null,
    miniBarPosition: null, // { x: number, y: number } | null
    windowMode: 'console', // 'console' | 'minibar' | 'orb'
    orbPosition: null,     // { x: number, y: number } | null
    miniBarPreset: 'standard',
    miniBarModules: ['context', 'cache', 'kv', 'tps', 'model'],
    miniBarCustomWidth: null,
  },
  kvCache: {
    enabled: true,
    ttlMinutes: 15,
  },
  uiBanner: {
    enabled: false,
  },
  hooks: {
    sessionStartBrief: false,
    postInvocationBanner: false,
    stopAutoSnapshot: false,
    timingHooks: false,
  },
  console: {
    defaultModule: 'monitor', // 'monitor' | 'review' | 'governance' | 'clientMods'
  },
  i18n: {
    enabled: false,
    riskAcknowledgedAt: null,
    installDirOverride: '',
    updateReminderEnabled: false,
    menuLocalizationEnabled: false,
    collectUntranslated: false,
    brandMode: 'original', // 'original' | 'zh' | 'custom' | 'hidden'
    customBrandText: 'Antigravity',
    communitySourceUrl: '',
    immunity: {
      codeBlocks: true,
      inputs: true,
      terminal: true,
      filePaths: true,
      customSelectors: [],
    },
  },
  sessionStartBudgetTokens: 0,
  alerts: {
    contextWarningPct: 75,
    cacheDropThresholdPct: 50,
    lowTpsThreshold: 15,
    lowTpsStreak: 3,
    subagentShareThresholdPct: 35,
    subagentContextWarnTokens: 100000,
    mcpServerWarnTokens: 15000,
  },
  modelLimits: {
    'gemini-4-helium': 512000,
    'gemini-helium': 512000,
    'gemini-4-hydrogen': 512000,
    'gemini-hydrogen': 512000,
    'gemini-4-neon': 512000,
    'gemini-neon': 512000,
    'gemini-4-carbon': 512000,
    'gemini-carbon': 512000,
    'gemini-4-argon': 512000,
    'gemini-argon': 512000,
    'gemini-4-pro': 512000,
    'gemini-4-flash': 512000,
    'gemini-4': 512000,
    'gemini-3.8-flash': 1000000,
    'gemini-3.7-flash': 1000000,
    'gemini-3.6-flash': 1000000,
    'gemini-3.1-pro': 1000000,
    'gemini-2.5': 512000,
    'gemini-2.0': 512000,
    gemini: 512000,
    'claude-opus-5-5': 512000,
    'claude-opus-5': 512000,
    'claude-opus-5.5': 512000,
    'claude-5.5-opus': 512000,
    'claude-sonnet-5-5': 200000,
    'claude-sonnet-5.5': 200000,
    'claude-5.5-sonnet': 200000,
    'claude-4': 200000,
    'claude-3': 200000,
    claude: 200000,
    'gpt-5': 400000,
    'gpt-4': 128000,
    o3: 200000,
    o4: 200000,
    default: 200000,
  },
  // USD per 1,000,000 tokens (Standard Paid Tier, 2026-12 verified; null = unconfigured)
  pricing: {
    'gemini-4-helium': { input: 1.5, cacheRead: 0.075, output: 7.5 },
    'gemini-helium': { input: 1.5, cacheRead: 0.075, output: 7.5 },
    'gemini-4-hydrogen': { input: 1.5, cacheRead: 0.075, output: 7.5 },
    'gemini-hydrogen': { input: 1.5, cacheRead: 0.075, output: 7.5 },
    'gemini-4-neon': { input: 3.0, cacheRead: 0.15, output: 15.0 },
    'gemini-neon': { input: 3.0, cacheRead: 0.15, output: 15.0 },
    'gemini-4-carbon': { input: 4.0, cacheRead: 0.2, output: 20.0 },
    'gemini-carbon': { input: 4.0, cacheRead: 0.2, output: 20.0 },
    'gemini-4-argon': { input: 4.0, cacheRead: 0.2, output: 20.0 },
    'gemini-argon': { input: 4.0, cacheRead: 0.2, output: 20.0 },
    'gemini-3.8-flash': { input: 1.5, cacheRead: 0.15, output: 7.5 },
    'gemini-3.7-flash': { input: 1.5, cacheRead: 0.15, output: 7.5 },
    'gemini-3.6-flash': { input: 1.5, cacheRead: 0.15, output: 7.5 },
    'gemini-3.1-pro': { input: 2.0, cacheRead: 0.2, output: 12.0 },
    'claude-opus-5-5': { input: 4.0, cacheRead: 0.4, output: 20.0 },
    'claude-opus-5.5': { input: 4.0, cacheRead: 0.4, output: 20.0 },
    'claude-5.5-opus': { input: 4.0, cacheRead: 0.4, output: 20.0 },
    'claude-sonnet-5-5': { input: 2.0, cacheRead: 0.2, output: 10.0 },
    'claude-sonnet-5.5': { input: 2.0, cacheRead: 0.2, output: 10.0 },
    'claude-5.5-sonnet': { input: 2.0, cacheRead: 0.2, output: 10.0 },
    'gemini-4-pro': { input: 2.0, cacheRead: 0.2, output: 12.0 },
    'gemini-4-flash': { input: 0.3, cacheRead: 0.03, output: 1.5 },
    'gemini-2.5-pro': { input: 1.25, cacheRead: 0.125, output: 10.0 },
    'gemini-2.5-flash': { input: 0.15, cacheRead: 0.015, output: 0.6 },
    'claude-4-opus': { input: 15.0, cacheRead: 1.5, output: 75.0 },
    'claude-4-sonnet': { input: 3.0, cacheRead: 0.3, output: 15.0 },
    'claude-3': { input: 3.0, cacheRead: 0.3, output: 15.0 },
    'gpt-4o': { input: 2.5, cacheRead: 1.25, output: 10.0 },
    'o3': { input: 2.0, cacheRead: 0.5, output: 8.0 },
    default: { input: 2.0, cacheRead: 0.2, output: 10.0 },
  },
};

export const BUILTIN_PRICING_HASH = (() => {
  const norm = {};
  for (const k of Object.keys(DEFAULT_CONFIG.pricing).sort()) {
    const v = DEFAULT_CONFIG.pricing[k];
    if (v && typeof v === 'object') {
      const inner = {};
      for (const ik of Object.keys(v).sort()) inner[ik] = v[ik];
      norm[k] = inner;
    } else {
      norm[k] = v;
    }
  }
  return crypto.createHash('sha256').update(JSON.stringify(norm)).digest('hex');
})();

const UNSAFE_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LEGACY_V1_GEMINI_LIMIT_KEYS = new Set([
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-pro',
  'gemini-4-flash',
  'gemini-4-argon',
  'gemini-4',
  'gemini-2.5',
  'gemini-2.0',
  'gemini',
]);

function clampPrice(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Number(Math.min(1000, n).toFixed(4));
}

function sanitizeModelLimits(rawLimits, isV1Migration) {
  const out = {};
  const src = rawLimits && typeof rawLimits === 'object' && !Array.isArray(rawLimits) ? rawLimits : DEFAULT_CONFIG.modelLimits;
  for (const [rawKey, rawVal] of Object.entries(src)) {
    const key = String(rawKey || '').trim().slice(0, 64);
    if (!key || UNSAFE_MERGE_KEYS.has(key)) continue;
    if (rawVal === null) continue;
    let num = Number(rawVal);
    if (!Number.isFinite(num) || num <= 0) continue;
    if (isV1Migration && LEGACY_V1_GEMINI_LIMIT_KEYS.has(key.toLowerCase()) && Math.round(num) === 1_000_000) {
      num = 512_000;
    }
    out[key] = Math.max(8_000, Math.min(10_000_000, Math.round(num)));
  }
  if (!Number.isFinite(out.default)) {
    out.default = DEFAULT_CONFIG.modelLimits.default;
  }
  return out;
}

function sanitizePricing(rawPricing) {
  const out = {};
  const src = rawPricing && typeof rawPricing === 'object' && !Array.isArray(rawPricing) ? rawPricing : DEFAULT_CONFIG.pricing;
  for (const [rawKey, rawVal] of Object.entries(src)) {
    const key = String(rawKey || '').trim().slice(0, 64);
    if (!key || UNSAFE_MERGE_KEYS.has(key)) continue;
    if (rawVal === null) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG.pricing, key)) {
        const defEntry = DEFAULT_CONFIG.pricing[key];
        out[key] = defEntry && typeof defEntry === 'object' ? structuredClone(defEntry) : null;
      }
      continue;
    }
    if (typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const def = DEFAULT_CONFIG.pricing[key] || DEFAULT_CONFIG.pricing.default;
    out[key] = {
      input: clampPrice(rawVal.input, def.input),
      cacheRead: clampPrice(rawVal.cacheRead, def.cacheRead),
      output: clampPrice(rawVal.output, def.output),
    };
  }
  if (!out.default) {
    out.default = structuredClone(DEFAULT_CONFIG.pricing.default);
  }
  return out;
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return patch === undefined ? structuredClone(base) : structuredClone(patch);
  }
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || UNSAFE_MERGE_KEYS.has(k)) continue;
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.prototype.hasOwnProperty.call(out, k) &&
      out[k] &&
      typeof out[k] === 'object' &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

/**
 * Clamp user-edited config fields into safe, valid bounds.
 */
export function sanitizeConfig(cfg, migrationHints = null) {
  const hasRawObj = Boolean(cfg && typeof cfg === 'object' && !Array.isArray(cfg));
  const rawVersion = hasRawObj ? Number(cfg.version) : DEFAULT_CONFIG.version;
  const isV1Migration = hasRawObj && rawVersion === 1;
  const isLegacyModulesMigration =
    hasRawObj && (rawVersion < 3 || !cfg.modules || typeof cfg.modules !== 'object' || Array.isArray(cfg.modules));
  const out = deepMerge(DEFAULT_CONFIG, cfg);
  delete out.quotaGroups;
  delete out.quotaCalibrations;
  out.version = DEFAULT_CONFIG.version;
  if (typeof out.uiLanguage === 'string') {
    const trimmedLang = out.uiLanguage.trim();
    if (VALID_UI_LANGUAGES.includes(trimmedLang)) {
      out.uiLanguage = trimmedLang;
    } else if (trimmedLang.toLowerCase() === 'en') {
      out.uiLanguage = 'en';
    } else {
      out.uiLanguage = 'zh-CN';
    }
  } else {
    out.uiLanguage = 'zh-CN';
  }
  const normalizedCurrency = typeof out.currency === 'string' ? out.currency.trim().toUpperCase() : '';
  out.currency = VALID_CURRENCIES.includes(normalizedCurrency) ? normalizedCurrency : detectDefaultCurrency();
  const rawCnyPerUsd = Number(out.cnyPerUsd);
  out.cnyPerUsd =
    Number.isFinite(rawCnyPerUsd) && rawCnyPerUsd !== 0 ? Math.max(1, Math.min(50, rawCnyPerUsd)) : 7.2;
  if (!VALID_POLL_INTERVALS.includes(Number(out.pollIntervalSec))) {
    out.pollIntervalSec = 5;
  } else {
    out.pollIntervalSec = Number(out.pollIntervalSec);
  }
  out.auxAutoOpen = Boolean(out.auxAutoOpen);
  out.popout.enabled = Boolean(out.popout.enabled);
  out.popout.autoLaunchOnStartup =
    out.popout.autoLaunchOnStartup === undefined ? true : Boolean(out.popout.autoLaunchOnStartup);
  out.popout.autoLaunchFromSidebar =
    out.popout.autoLaunchFromSidebar === undefined ? true : Boolean(out.popout.autoLaunchFromSidebar);
  out.popout.alwaysOnTop =
    out.popout.alwaysOnTop === undefined ? true : Boolean(out.popout.alwaysOnTop);
  out.popout.maximized = Boolean(out.popout.maximized);
  if (!/^\d{3,4}x\d{3,4}$/.test(String(out.popout.size || ''))) {
    out.popout.size = '460x720';
  }
  if (!VALID_MINI_BAR_PRESETS.includes(out.popout.miniBarPreset)) {
    out.popout.miniBarPreset = 'standard';
  }
  {
    const rawMods = Array.isArray(out.popout.miniBarModules) ? out.popout.miniBarModules : [];
    const seen = new Set();
    const cleaned = [];
    for (const m of rawMods) {
      const k = String(m || '').trim();
      if (VALID_MINI_BAR_MODULES.includes(k) && !seen.has(k)) {
        seen.add(k);
        cleaned.push(k);
      }
    }
    for (const defMod of VALID_MINI_BAR_MODULES) {
      if (defMod === 'elapsed' && (seen.has('kv') || cleaned.includes('kv'))) continue;
      if (defMod === 'kv' && (seen.has('elapsed') || cleaned.includes('elapsed'))) continue;
      if (!seen.has(defMod)) {
        seen.add(defMod);
        cleaned.push(defMod);
      }
    }
    out.popout.miniBarModules = cleaned;
  }
  if (Number.isFinite(Number(out.popout.miniBarCustomWidth)) && Number(out.popout.miniBarCustomWidth) >= 220) {
    out.popout.miniBarCustomWidth = Math.max(220, Math.min(1200, Math.round(Number(out.popout.miniBarCustomWidth))));
  } else {
    out.popout.miniBarCustomWidth = null;
  }
  out.kvCache = {
    enabled: out.kvCache?.enabled === undefined ? true : Boolean(out.kvCache.enabled),
    ttlMinutes: Math.max(3, Math.min(60, Math.round(Number(out.kvCache?.ttlMinutes) || 15))),
  };
  const sanitizePoint = (pt) => {
    if (
      pt &&
      typeof pt === 'object' &&
      pt.x !== null &&
      pt.x !== undefined &&
      pt.x !== '' &&
      pt.y !== null &&
      pt.y !== undefined &&
      pt.y !== '' &&
      Number.isFinite(Number(pt.x)) &&
      Number.isFinite(Number(pt.y))
    ) {
      const x = Math.round(Number(pt.x));
      const y = Math.round(Number(pt.y));
      if (x <= -90000 || y <= -90000) return null;
      return {
        x: Math.max(-8000, Math.min(16000, x)),
        y: Math.max(-4000, Math.min(8000, y)),
      };
    }
    return null;
  };
  out.popout.position = sanitizePoint(out.popout.position);
  out.popout.miniBarPosition = sanitizePoint(out.popout.miniBarPosition);
  if (!VALID_WINDOW_MODES.includes(out.popout.windowMode)) {
    out.popout.windowMode = 'console';
  }
  out.popout.orbPosition = sanitizePoint(out.popout.orbPosition);
  out.uiBanner.enabled = Boolean(out.uiBanner.enabled);
  const rawHooks = out.hooks && typeof out.hooks === 'object' ? out.hooks : {};
  out.hooks = {
    sessionStartBrief: rawHooks.sessionStartBrief === true,
    postInvocationBanner: rawHooks.postInvocationBanner === true,
    stopAutoSnapshot: rawHooks.stopAutoSnapshot === true,
    timingHooks: rawHooks.timingHooks === true,
  };
  if (out.hooksMode !== 'off' && out.hooksMode !== 'session_start_only' && out.hooksMode !== 'legacy_full') {
    delete out.hooksMode;
  }
  if (typeof out.lastCustomHooksBackup === 'string' && out.lastCustomHooksBackup.trim()) {
    out.lastCustomHooksBackup = out.lastCustomHooksBackup.trim();
  } else {
    delete out.lastCustomHooksBackup;
  }
  const rawBudget = out.sessionStartBudgetTokens;
  if (rawBudget === 0 || rawBudget === '0' || (Number.isFinite(Number(rawBudget)) && Number(rawBudget) <= 0)) {
    out.sessionStartBudgetTokens = 0;
  } else {
    out.sessionStartBudgetTokens = Math.max(150, Math.min(490, Number(rawBudget) || 0));
  }
  out.alerts.contextWarningPct = Math.max(50, Math.min(95, Number(out.alerts.contextWarningPct) || 75));
  out.alerts.cacheDropThresholdPct = Math.max(20, Math.min(90, Number(out.alerts.cacheDropThresholdPct) || 50));
  out.alerts.lowTpsThreshold = Math.max(5, Math.min(100, Number(out.alerts.lowTpsThreshold) || 15));
  out.alerts.lowTpsStreak = Math.max(2, Math.min(10, Math.round(Number(out.alerts.lowTpsStreak) || 3)));
  out.alerts.subagentShareThresholdPct = Math.max(10, Math.min(90, Math.round(Number(out.alerts.subagentShareThresholdPct) || 35)));
  out.alerts.subagentContextWarnTokens = Math.max(
    10_000,
    Math.min(2_000_000, Math.round(Number(out.alerts.subagentContextWarnTokens) || 100_000))
  );
  out.alerts.mcpServerWarnTokens = Math.max(
    1_000,
    Math.min(500_000, Math.round(Number(out.alerts.mcpServerWarnTokens) || 15_000))
  );
  out.modelLimits = sanitizeModelLimits(out.modelLimits, isV1Migration);
  out.pricing = sanitizePricing(out.pricing);

  const rawModules = out.modules && typeof out.modules === 'object' && !Array.isArray(out.modules) ? out.modules : {};
  const nextModules = {};
  for (const modId of OPTIONAL_MODULE_IDS) {
    nextModules[modId] =
      rawModules[modId] === undefined ? Boolean(DEFAULT_MODULE_STATES[modId]) : Boolean(rawModules[modId]);
  }
  if (isLegacyModulesMigration) {
    const legacyAppOn = Boolean(migrationHints?.appearanceEnabled);
    if (legacyAppOn) {
      nextModules.clientMods = true;
    }
  }
  out.modules = nextModules;

  const rawClientModsAck =
    typeof out.clientMods?.riskAcknowledgedAt === 'string' && Number.isFinite(Date.parse(out.clientMods.riskAcknowledgedAt))
      ? out.clientMods.riskAcknowledgedAt.trim().slice(0, 64)
      : null;
  const rawI18nAck =
    typeof out.i18n.riskAcknowledgedAt === 'string' && Number.isFinite(Date.parse(out.i18n.riskAcknowledgedAt))
      ? out.i18n.riskAcknowledgedAt.trim().slice(0, 64)
      : null;
  const unifiedRiskAck = rawClientModsAck || rawI18nAck || null;
  out.clientMods = {
    riskAcknowledgedAt: unifiedRiskAck,
  };

  const resolvedDefaultMod = resolveModuleTarget(out.console?.defaultModule).module;
  out.console = {
    defaultModule: isModuleEnabled(out, resolvedDefaultMod) ? resolvedDefaultMod : 'monitor',
  };
  // I18N_ISOLATED: Antigravity ships official Chinese; force-disable all localization toggles.
  out.i18n.enabled = false;
  out.i18n.riskAcknowledgedAt = unifiedRiskAck;
  out.i18n.installDirOverride = typeof out.i18n.installDirOverride === 'string' ? out.i18n.installDirOverride.trim() : '';
  out.i18n.updateReminderEnabled = false;
  out.i18n.menuLocalizationEnabled = false;
  out.i18n.collectUntranslated = false;
  if (!['original', 'zh', 'custom', 'hidden'].includes(out.i18n.brandMode)) {
    out.i18n.brandMode = 'original';
  }
  out.i18n.customBrandText = typeof out.i18n.customBrandText === 'string'
    ? out.i18n.customBrandText.trim().slice(0, 64) || 'Antigravity'
    : 'Antigravity';
  out.i18n.communitySourceUrl = typeof out.i18n.communitySourceUrl === 'string' ? out.i18n.communitySourceUrl.trim() : '';
  out.i18n.immunity = {
    codeBlocks: out.i18n.immunity?.codeBlocks === undefined ? true : Boolean(out.i18n.immunity.codeBlocks),
    inputs: out.i18n.immunity?.inputs === undefined ? true : Boolean(out.i18n.immunity.inputs),
    terminal: out.i18n.immunity?.terminal === undefined ? true : Boolean(out.i18n.immunity.terminal),
    filePaths: out.i18n.immunity?.filePaths === undefined ? true : Boolean(out.i18n.immunity.filePaths),
    customSelectors: Array.isArray(out.i18n.immunity?.customSelectors)
      ? out.i18n.immunity.customSelectors.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 50)
      : [],
  };
  return out;
}

function detectLegacyAppearanceEnabled(options = {}) {
  try {
    const { appearanceStateFile } = getDataPaths(options);
    if (!fs.existsSync(appearanceStateFile)) return false;
    const raw = JSON.parse(fs.readFileSync(appearanceStateFile, 'utf8'));
    return Boolean(raw && typeof raw === 'object' && raw.enabled === true);
  } catch {
    return false;
  }
}

export function loadConfig(options = {}) {
  const { configFile } = getDataPaths(options);
  const resolved = path.resolve(configFile);
  try {
    const st = fs.statSync(resolved);
    const cached = configReadCache.get(resolved);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return structuredClone(cached.value);
    }
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    const needsMigration = !raw || Number(raw.version) < 3 || !raw.modules;
    const migrationHints = needsMigration ? { appearanceEnabled: detectLegacyAppearanceEnabled(options) } : null;
    const sanitized = sanitizeConfig(raw, migrationHints);
    configReadCache.set(resolved, { mtimeMs: st.mtimeMs, size: st.size, value: sanitized });
    return structuredClone(sanitized);
  } catch {
    // Fall back safely to defaults on missing or corrupt config
    configReadCache.delete(resolved);
  }
  return sanitizeConfig(DEFAULT_CONFIG);
}

export function saveConfig(patch, options = {}) {
  const { configFile } = getDataPaths(options);
  const resolved = path.resolve(configFile);
  return withFileLockSync(resolved, () => {
    const current = loadConfig(options);
    const next = sanitizeConfig(deepMerge(current, patch));
    atomicWriteJsonObj(resolved, next);
    try {
      const st = fs.statSync(resolved);
      configReadCache.set(resolved, { mtimeMs: st.mtimeMs, size: st.size, value: next });
    } catch {
      configReadCache.delete(resolved);
    }
    return structuredClone(next);
  });
}

/**
 * Lookup model context window limit by longest prefix match.
 */
export function getModelLimit(modelName, config = DEFAULT_CONFIG) {
  const limits = config?.modelLimits || DEFAULT_CONFIG.modelLimits;
  if (!modelName) return limits.default || 200000;
  const lower = String(modelName).toLowerCase();
  let bestKey = '';
  let bestVal = limits.default || 200000;
  for (const [k, v] of Object.entries(limits)) {
    if (k === 'default') continue;
    if (lower.includes(k.toLowerCase()) && k.length > bestKey.length) {
      bestKey = k;
      bestVal = Number(v) || bestVal;
    }
  }
  return bestVal;
}

/**
 * Lookup model pricing (USD per 1M tokens) by longest match.
 */
export function getModelPricing(modelName, config = DEFAULT_CONFIG) {
  const pricing = config?.pricing || DEFAULT_CONFIG.pricing;
  const fallback = pricing.default || DEFAULT_CONFIG.pricing.default;
  if (!modelName) return fallback;
  const lower = String(modelName).toLowerCase();
  let bestKey = '';
  let bestVal = fallback;
  for (const [k, v] of Object.entries(pricing)) {
    if (k === 'default') continue;
    if (lower.includes(k.toLowerCase()) && k.length > bestKey.length) {
      bestKey = k;
      bestVal = v;
    }
  }
  return bestVal;
}

/**
 * Resolve effective per-1M token pricing rule for a model using the exact same longest-key match
 * contract as evaluateCallPricing().
 * Returns { status: 'priced' | 'free' | 'unconfigured', input: number | null, cacheRead: number | null, output: number | null, free: boolean }.
 */
export function resolveCallPricingRule(model, config = DEFAULT_CONFIG) {
  const pricing = config?.pricing || DEFAULT_CONFIG.pricing;
  if (!model || !pricing || typeof pricing !== 'object') {
    return { status: 'unconfigured', input: null, cacheRead: null, output: null, free: false };
  }
  const lower = String(model).toLowerCase();
  let bestKey = '';
  let matched = undefined;
  for (const [k, v] of Object.entries(pricing)) {
    if (k === 'default') continue;
    if (lower.includes(k.toLowerCase()) && k.length > bestKey.length) {
      bestKey = k;
      matched = v;
    }
  }
  const entry = bestKey ? matched : undefined;
  if (!entry || typeof entry !== 'object') {
    return { status: 'unconfigured', input: null, cacheRead: null, output: null, free: false };
  }
  const inRate = Number(entry.input);
  const cacheRate = Number(entry.cacheRead);
  const outRate = Number(entry.output);
  if (entry.isFree === true || (inRate === 0 && cacheRate === 0 && outRate === 0)) {
    return { status: 'free', input: 0, cacheRead: 0, output: 0, free: true };
  }
  if (!Number.isFinite(inRate) || !Number.isFinite(cacheRate) || !Number.isFinite(outRate)) {
    return { status: 'unconfigured', input: null, cacheRead: null, output: null, free: false };
  }
  return { status: 'priced', input: inRate, cacheRead: cacheRate, output: outRate, free: false };
}

/**
 * Evaluate 4-state call pricing contract (R1A-08):
 * Returns { status: 'unconfigured' | 'free' | 'priced', costUsd: number | null }.
 * Does NOT fabricate 0 cost when pricing is missing/null or cache field is unknown.
 */
export function evaluateCallPricing(
  { model, inputTokens = null, cacheReadTokens = null, outputTokens = null } = {},
  config = DEFAULT_CONFIG
) {
  const pricing = config?.pricing || DEFAULT_CONFIG.pricing;
  if (!model || !pricing || typeof pricing !== 'object') {
    return { status: 'unconfigured', costUsd: null };
  }
  const lower = String(model).toLowerCase();
  let bestKey = '';
  let matched = undefined;
  for (const [k, v] of Object.entries(pricing)) {
    if (k === 'default') continue;
    if (lower.includes(k.toLowerCase()) && k.length > bestKey.length) {
      bestKey = k;
      matched = v;
    }
  }
  // Explicit null entry (e.g. gemini-4-helium) or unmatched model when default is absent/null => unconfigured
  const entry = bestKey ? matched : undefined;
  if (!entry || typeof entry !== 'object') {
    return { status: 'unconfigured', costUsd: null };
  }

  const inRate = Number(entry.input);
  const cacheRate = Number(entry.cacheRead);
  const outRate = Number(entry.output);
  if (entry.isFree === true || (inRate === 0 && cacheRate === 0 && outRate === 0)) {
    return { status: 'free', costUsd: 0 };
  }
  if (!Number.isFinite(inRate) || !Number.isFinite(cacheRate) || !Number.isFinite(outRate)) {
    return { status: 'unconfigured', costUsd: null };
  }

  // If cacheReadTokens is unknown (null) and cache pricing is non-zero, avoid fabricating cost
  if (cacheReadTokens === null && cacheRate > 0) {
    return { status: 'unconfigured', costUsd: null };
  }
  if (inputTokens === null && inRate > 0) {
    return { status: 'unconfigured', costUsd: null };
  }

  const freshIn = Math.max(0, Number(inputTokens) || 0);
  const cachedIn = Math.max(0, Number(cacheReadTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const usd = (freshIn * inRate + cachedIn * cacheRate + out * outRate) / 1_000_000;
  return { status: 'priced', costUsd: Number(usd.toFixed(6)) };
}

/**
 * Estimate call cost in USD from token counts.
 * Preserved for legacy callers/tests; prefer evaluateCallPricing for 4-state contract.
 */
export function estimateCallCostUsd({ model, inputTokens = 0, cacheReadTokens = 0, outputTokens = 0 }, config = DEFAULT_CONFIG) {
  const p = getModelPricing(model, config);
  if (!p || typeof p !== 'object') return 0;
  const freshIn = Math.max(0, Number(inputTokens) || 0);
  const cachedIn = Math.max(0, Number(cacheReadTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const usd = (freshIn * p.input + cachedIn * p.cacheRead + out * p.output) / 1_000_000;
  return Number(usd.toFixed(6));
}
