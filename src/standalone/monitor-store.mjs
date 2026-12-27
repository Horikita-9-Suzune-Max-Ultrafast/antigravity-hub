import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { getDataPaths } from '../core/paths.mjs';
import { BUILTIN_PRICING_HASH } from '../core/config.mjs';
import { sanitizeDisplayTitle, redactSensitiveText } from '../core/redact.mjs';

export const MONITOR_SCHEMA_VERSION = 2;
export const MONITOR_V2_SCHEMA_VERSION = 3;
export const PRIVACY_SCHEMA_REV = 4;

const TIMING_PRIORITY = {
  native_db: 4,
  hybrid_tool_split: 3,
  hook_ms: 3,
  transcript_fallback: 2,
  estimated: 1,
};

export const DEFAULT_MONITOR_PREFS = Object.freeze({
  schemaVersion: 1,
  followMode: 'view', // 'view' | 'recent' | 'pin'
  pinnedConversationId: null,
  pollIntervalMs: 8000,
  idlePollIntervalMs: 20000,
  theme: 'light',
  language: 'zh-CN',
  miniBarModules: ['context', 'cache', 'elapsed', 'tps', 'model'],
  miniBarWidth: 744,
  contextWarningPct: 75,
  customModelLimits: {},
  popout: {
    windowMode: 'orb',
    size: '560x760',
    position: null,
    miniBarPosition: null,
    orbPosition: null,
    alwaysOnTop: true,
    maximized: false,
  },
});

function sanitizeShortLabel(text, maxLen = 80) {
  return sanitizeDisplayTitle(text, maxLen);
}

function normalizeMiniBarModules(mods) {
  const allowed = new Set(['context', 'cache', 'elapsed', 'tps', 'model']);
  if (!Array.isArray(mods)) return [...DEFAULT_MONITOR_PREFS.miniBarModules];
  const out = [];
  for (const m of mods) {
    const mapped = m === 'kv' ? 'elapsed' : String(m || '').trim();
    if (allowed.has(mapped) && !out.includes(mapped)) out.push(mapped);
  }
  return out.length > 0 ? out : [...DEFAULT_MONITOR_PREFS.miniBarModules];
}

function sanitizePoint(pt) {
  if (!pt || typeof pt !== 'object') return null;
  const x = Number(pt.x);
  const y = Number(pt.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

export function sanitizeMonitorPrefs(raw = {}, base = DEFAULT_MONITOR_PREFS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const popSrc = src.popout && typeof src.popout === 'object' ? src.popout : {};
  const popBase = base.popout || DEFAULT_MONITOR_PREFS.popout;
  const followMode = src.followMode === 'recent' || src.followMode === 'pin' || src.followMode === 'view' ? src.followMode : base.followMode;
  const rawW = Number(src.miniBarWidth ?? base.miniBarWidth);
  const miniBarWidth = Number.isFinite(rawW) ? Math.max(420, Math.min(1400, Math.round(rawW))) : 744;
  const rawWarnPct = Number(src.contextWarningPct ?? base.contextWarningPct ?? 75);
  const contextWarningPct = Number.isFinite(rawWarnPct) ? Math.max(50, Math.min(95, Math.round(rawWarnPct))) : 75;
  const pollRaw = Number(src.pollIntervalMs ?? base.pollIntervalMs);
  const idleRaw = Number(src.idlePollIntervalMs ?? base.idlePollIntervalMs);
  const rawMode = popSrc.windowMode ?? popBase.windowMode;
  const windowMode = rawMode === 'console' || rawMode === 'minibar' || rawMode === 'orb' ? rawMode : 'orb';
  const sizeStr = /^\d{3,4}x\d{3,4}$/.test(String(popSrc.size || '')) ? String(popSrc.size) : popBase.size || '560x760';

  const customModelLimits = {};
  if (src.customModelLimits && typeof src.customModelLimits === 'object') {
    for (const [k, v] of Object.entries(src.customModelLimits)) {
      const num = Number(v);
      if (k && Number.isFinite(num) && num >= 1000 && num <= 10_000_000) {
        customModelLimits[String(k).slice(0, 64)] = Math.round(num);
      }
    }
  } else if (base.customModelLimits && typeof base.customModelLimits === 'object') {
    Object.assign(customModelLimits, base.customModelLimits);
  }

  return {
    schemaVersion: 1,
    followMode,
    pinnedConversationId:
      src.pinnedConversationId === null
        ? null
        : typeof src.pinnedConversationId === 'string' && src.pinnedConversationId.trim()
          ? path.basename(src.pinnedConversationId.trim())
          : base.pinnedConversationId || null,
    pollIntervalMs: Number.isFinite(pollRaw) ? Math.max(2000, Math.min(60000, Math.round(pollRaw))) : 8000,
    idlePollIntervalMs: Number.isFinite(idleRaw) ? Math.max(8000, Math.min(120000, Math.round(idleRaw))) : 20000,
    theme: src.theme === 'dark' ? 'dark' : src.theme === 'light' ? 'light' : base.theme || 'light',
    language: src.language === 'en' || src.language === 'en-US' ? 'en-US' : 'zh-CN',
    miniBarModules: src.miniBarModules !== undefined ? normalizeMiniBarModules(src.miniBarModules) : normalizeMiniBarModules(base.miniBarModules),
    miniBarWidth,
    contextWarningPct,
    customModelLimits,
    popout: {
      windowMode,
      size: sizeStr,
      position: popSrc.position !== undefined ? sanitizePoint(popSrc.position) : sanitizePoint(popBase.position),
      miniBarPosition: popSrc.miniBarPosition !== undefined ? sanitizePoint(popSrc.miniBarPosition) : sanitizePoint(popBase.miniBarPosition),
      orbPosition: popSrc.orbPosition !== undefined ? sanitizePoint(popSrc.orbPosition) : sanitizePoint(popBase.orbPosition),
      alwaysOnTop: popSrc.alwaysOnTop !== undefined ? Boolean(popSrc.alwaysOnTop) : popBase.alwaysOnTop !== false,
      maximized: popSrc.maximized !== undefined ? Boolean(popSrc.maximized) : Boolean(popBase.maximized),
    },
  };
}

/**
 * One-time read-only seed copy from legacy `<dataDir>/config.json` (never writes back).
 */
function readLegacySeedPrefs(configFile) {
  try {
    if (!fs.existsSync(configFile)) return null;
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const seed = {};
    if (raw.theme === 'dark' || raw.theme === 'light') seed.theme = raw.theme;
    if (raw.language || raw.ui?.language) seed.language = raw.language || raw.ui.language;
    if (Array.isArray(raw.miniBarModules || raw.popout?.miniBarModules)) {
      seed.miniBarModules = normalizeMiniBarModules(raw.miniBarModules || raw.popout.miniBarModules);
    }
    if (raw.miniBarWidth || raw.popout?.miniBarWidth) {
      seed.miniBarWidth = Number(raw.miniBarWidth || raw.popout.miniBarWidth);
    }
    if (raw.popout && typeof raw.popout === 'object') {
      seed.popout = {
        windowMode: raw.popout.windowMode,
        size: raw.popout.size,
        position: raw.popout.position,
        miniBarPosition: raw.popout.miniBarPosition,
        orbPosition: raw.popout.orbPosition,
        alwaysOnTop: raw.popout.alwaysOnTop,
        maximized: raw.popout.maximized,
      };
    }
    return seed;
  } catch {
    return null;
  }
}

export function normalizeLanguageTag(lang, fallback = 'zh-CN') {
  if (typeof lang !== 'string' || !lang.trim()) return fallback;
  const low = lang.trim().toLowerCase();
  if (low === 'en' || low === 'en-us' || low.startsWith('en-')) return 'en-US';
  if (low === 'zh' || low === 'zh-cn' || low.startsWith('zh-')) return 'zh-CN';
  return fallback;
}

export function canonicalPricingHash(pricing = {}) {
  const keys = pricing && typeof pricing === 'object' ? Object.keys(pricing).sort() : [];
  const norm = {};
  for (const k of keys) {
    const v = pricing[k];
    if (v === null) {
      norm[k] = null;
    } else if (v && typeof v === 'object') {
      const inner = {};
      for (const ik of Object.keys(v).sort()) {
        inner[ik] = v[ik];
      }
      norm[k] = inner;
    }
  }
  return crypto.createHash('sha256').update(JSON.stringify({ _builtin: BUILTIN_PRICING_HASH, user: norm })).digest('hex');
}

export const PREFS_V2_INITIAL_FIELD_REVS = Object.freeze({
  'shared.theme': 1,
  'shared.language': 1,
  'shared.tokenNumberFormat': 1,
  'shared.contextWarningPct': 1,
  'shared.pollIntervalMs': 1,
  'shared.idlePollIntervalMs': 1,
  'shared.cnyPerUsd': 1,
  'shared.statsCurrency': 1,
  'shared.modelLimits': 1,
  'shared.pricing': 1,
  'desktop.followMode': 1,
  'desktop.pinnedConversationId': 1,
  'desktop.miniBarModules': 1,
  'desktop.miniBarWidth': 1,
  'desktop.popout': 1,
  'mcpApp.defaultFollowMode': 1,
  'mcpApp.pinnedConversationId': 1,
});

export const DEFAULT_MONITOR_PREFS_V2 = Object.freeze({
  schemaVersion: 2,
  seededFromLegacyAtMs: null,
  syncPinSeq: 0,
  fieldRevs: { ...PREFS_V2_INITIAL_FIELD_REVS },
  shared: {
    theme: 'auto', // 'auto' | 'light' | 'dark'
    language: 'zh-CN',
    tokenNumberFormat: 'en', // 'en' | 'zh'
    contextWarningPct: 75,
    pollIntervalMs: 8000,
    idlePollIntervalMs: 20000,
    cnyPerUsd: 7.2,
    statsCurrency: 'USD', // 'USD' | 'CNY'
    modelLimits: {},
    pricing: {},
    pricingConfigHash: canonicalPricingHash({}),
  },
  desktop: {
    followMode: 'view',
    pinnedConversationId: null,
    miniBarModules: ['context', 'cache', 'elapsed', 'tps', 'model'],
    miniBarWidth: 744,
    popout: {
      windowMode: 'orb',
      size: '560x760',
      position: null,
      miniBarPosition: null,
      orbPosition: null,
      alwaysOnTop: true,
      maximized: false,
    },
  },
  mcpApp: {
    defaultFollowMode: 'view',
    pinnedConversationId: null,
  },
});

function sanitizePricingMap(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().slice(0, 64);
    if (!key) continue;
    if (v === null) {
      out[key] = null;
      continue;
    }
    if (v && typeof v === 'object') {
      const entry = {};
      for (const field of ['inputPer1M', 'cacheReadPer1M', 'outputPer1M', 'input', 'cacheRead', 'output', 'free']) {
        if (v[field] !== undefined) {
          if (field === 'free') entry.free = Boolean(v[field]);
          else {
            const num = Number(v[field]);
            if (Number.isFinite(num) && num >= 0 && num <= 1000) entry[field] = num;
          }
        }
      }
      out[key] = entry;
    }
  }
  return out;
}

function sanitizeModelLimitsMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const num = Number(v);
    if (k && Number.isFinite(num) && num >= 1000 && num <= 10_000_000) {
      out[String(k).slice(0, 64)] = Math.round(num);
    }
  }
  return out;
}

function sanitizeThemeV2(val, fallback = 'auto') {
  if (val === 'auto' || val === 'light' || val === 'dark') return val;
  return fallback;
}

function sanitizeTokenNumberFormat(val, fallback = 'en') {
  return val === 'zh' || val === 'en' ? val : fallback;
}

function sanitizeStatsCurrency(val, fallback = 'USD') {
  if (val === 'CNY' || val === 'USD') return val;
  return fallback === 'CNY' ? 'CNY' : 'USD';
}

function sanitizePopoutV2(popSrc, popBase) {
  const src = popSrc && typeof popSrc === 'object' ? popSrc : {};
  const base = popBase || DEFAULT_MONITOR_PREFS_V2.desktop.popout;
  const rawMode = src.windowMode ?? base.windowMode;
  const windowMode = rawMode === 'console' || rawMode === 'minibar' || rawMode === 'orb' ? rawMode : 'orb';
  const sizeStr = /^\d{3,4}x\d{3,4}$/.test(String(src.size || '')) ? String(src.size) : base.size || '560x760';
  return {
    windowMode,
    size: sizeStr,
    position: src.position !== undefined ? sanitizePoint(src.position) : sanitizePoint(base.position),
    miniBarPosition: src.miniBarPosition !== undefined ? sanitizePoint(src.miniBarPosition) : sanitizePoint(base.miniBarPosition),
    orbPosition: src.orbPosition !== undefined ? sanitizePoint(src.orbPosition) : sanitizePoint(base.orbPosition),
    alwaysOnTop: src.alwaysOnTop !== undefined ? Boolean(src.alwaysOnTop) : base.alwaysOnTop !== false,
    maximized: src.maximized !== undefined ? Boolean(src.maximized) : Boolean(base.maximized),
  };
}

function sanitizeFollowMode(val, fallback = 'view') {
  return val === 'recent' || val === 'pin' || val === 'view' ? val : fallback;
}

function sanitizePinnedId(val, fallback = null) {
  if (val === null) return null;
  if (typeof val === 'string' && val.trim()) return path.basename(val.trim());
  return fallback;
}

export function sanitizeMonitorPrefsV2(raw = {}, base = DEFAULT_MONITOR_PREFS_V2) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sBase = base.shared || DEFAULT_MONITOR_PREFS_V2.shared;
  const dBase = base.desktop || DEFAULT_MONITOR_PREFS_V2.desktop;
  const mBase = base.mcpApp || DEFAULT_MONITOR_PREFS_V2.mcpApp;
  const sSrc = src.shared && typeof src.shared === 'object' ? src.shared : {};
  const dSrc = src.desktop && typeof src.desktop === 'object' ? src.desktop : {};
  const mSrc = src.mcpApp && typeof src.mcpApp === 'object' ? src.mcpApp : {};

  const pricing = sSrc.pricing !== undefined ? sanitizePricingMap(sSrc.pricing) : sanitizePricingMap(sBase.pricing);
  const pollRaw = Number(sSrc.pollIntervalMs ?? sBase.pollIntervalMs);
  const idleRaw = Number(sSrc.idlePollIntervalMs ?? sBase.idlePollIntervalMs);
  const warnRaw = Number(sSrc.contextWarningPct ?? sBase.contextWarningPct);
  const cnyRaw = Number(sSrc.cnyPerUsd ?? sBase.cnyPerUsd);
  const barWRaw = Number(dSrc.miniBarWidth ?? dBase.miniBarWidth);

  const fieldRevs = { ...PREFS_V2_INITIAL_FIELD_REVS, ...(base.fieldRevs || {}) };
  if (src.fieldRevs && typeof src.fieldRevs === 'object') {
    for (const k of Object.keys(PREFS_V2_INITIAL_FIELD_REVS)) {
      const rv = Number(src.fieldRevs[k]);
      if (Number.isInteger(rv) && rv >= 1) fieldRevs[k] = rv;
    }
  }

  return {
    schemaVersion: 2,
    seededFromLegacyAtMs: Number.isFinite(Number(src.seededFromLegacyAtMs))
      ? Number(src.seededFromLegacyAtMs)
      : base.seededFromLegacyAtMs ?? null,
    syncPinSeq: Number.isInteger(Number(src.syncPinSeq)) && Number(src.syncPinSeq) >= 0
      ? Number(src.syncPinSeq)
      : Number(base.syncPinSeq || 0),
    fieldRevs,
    shared: {
      theme: sanitizeThemeV2(sSrc.theme, sBase.theme),
      language: normalizeLanguageTag(sSrc.language, sBase.language),
      tokenNumberFormat: sanitizeTokenNumberFormat(sSrc.tokenNumberFormat, sBase.tokenNumberFormat || 'en'),
      contextWarningPct: Number.isFinite(warnRaw) ? Math.max(50, Math.min(95, Math.round(warnRaw))) : 75,
      pollIntervalMs: Number.isFinite(pollRaw) ? Math.max(2000, Math.min(60000, Math.round(pollRaw))) : 8000,
      idlePollIntervalMs: Number.isFinite(idleRaw) ? Math.max(8000, Math.min(120000, Math.round(idleRaw))) : 20000,
      cnyPerUsd: Number.isFinite(cnyRaw) && cnyRaw > 0 && cnyRaw < 100 ? Number(cnyRaw.toFixed(4)) : 7.2,
      statsCurrency: sanitizeStatsCurrency(sSrc.statsCurrency, sBase.statsCurrency || 'USD'),
      modelLimits: sSrc.modelLimits !== undefined ? sanitizeModelLimitsMap(sSrc.modelLimits) : sanitizeModelLimitsMap(sBase.modelLimits),
      pricing,
      pricingConfigHash: canonicalPricingHash(pricing),
    },
    desktop: {
      followMode: sanitizeFollowMode(dSrc.followMode, dBase.followMode),
      pinnedConversationId: dSrc.pinnedConversationId !== undefined
        ? sanitizePinnedId(dSrc.pinnedConversationId, dBase.pinnedConversationId)
        : dBase.pinnedConversationId,
      miniBarModules: dSrc.miniBarModules !== undefined
        ? normalizeMiniBarModules(dSrc.miniBarModules)
        : normalizeMiniBarModules(dBase.miniBarModules),
      miniBarWidth: Number.isFinite(barWRaw) ? Math.max(420, Math.min(1400, Math.round(barWRaw))) : 744,
      popout: sanitizePopoutV2(dSrc.popout, dBase.popout),
    },
    mcpApp: {
      defaultFollowMode: sanitizeFollowMode(mSrc.defaultFollowMode, mBase.defaultFollowMode),
      pinnedConversationId: mSrc.pinnedConversationId !== undefined
        ? sanitizePinnedId(mSrc.pinnedConversationId, mBase.pinnedConversationId)
        : mBase.pinnedConversationId,
    },
  };
}

function writePrefsAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  const fd = fs.openSync(tmpFile, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpFile, filePath);
}

/**
 * One-time read-only seed migration from legacy config.json + R1 monitor/prefs.json.
 * NEVER writes back to either legacy file.
 */
function buildSeededPrefsV2(configFile, r1PrefsFile) {
  const shared = { ...DEFAULT_MONITOR_PREFS_V2.shared };
  const desktop = { ...DEFAULT_MONITOR_PREFS_V2.desktop, popout: { ...DEFAULT_MONITOR_PREFS_V2.desktop.popout } };
  const mcpApp = { ...DEFAULT_MONITOR_PREFS_V2.mcpApp };
  let seeded = false;

  // Step 1: read legacy config.json (lowest seed priority)
  try {
    if (fs.existsSync(configFile)) {
      const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (cfg && typeof cfg === 'object') {
        seeded = true;
        if (cfg.theme === 'dark' || cfg.theme === 'light' || cfg.theme === 'auto') shared.theme = cfg.theme;
        if (cfg.language || cfg.ui?.language) shared.language = normalizeLanguageTag(cfg.language || cfg.ui.language);
        if (Number.isFinite(Number(cfg.contextWarningPct ?? cfg.alerts?.contextWarningPct))) {
          shared.contextWarningPct = Number(cfg.contextWarningPct ?? cfg.alerts?.contextWarningPct);
        }
        if (Number.isFinite(Number(cfg.cnyPerUsd ?? cfg.pricing?.cnyPerUsd))) {
          shared.cnyPerUsd = Number(cfg.cnyPerUsd ?? cfg.pricing?.cnyPerUsd);
        }
        if (cfg.modelLimits || cfg.customModelLimits) {
          shared.modelLimits = sanitizeModelLimitsMap(cfg.modelLimits || cfg.customModelLimits);
        }
        if (cfg.pricing?.models && typeof cfg.pricing.models === 'object') {
          shared.pricing = sanitizePricingMap(cfg.pricing.models);
        } else if (cfg.modelPricing && typeof cfg.modelPricing === 'object') {
          shared.pricing = sanitizePricingMap(cfg.modelPricing);
        }
        if (Array.isArray(cfg.miniBarModules || cfg.popout?.miniBarModules)) {
          desktop.miniBarModules = normalizeMiniBarModules(cfg.miniBarModules || cfg.popout.miniBarModules);
        }
        if (cfg.miniBarWidth || cfg.popout?.miniBarWidth) {
          desktop.miniBarWidth = Number(cfg.miniBarWidth || cfg.popout.miniBarWidth);
        }
        if (cfg.popout && typeof cfg.popout === 'object') {
          desktop.popout = sanitizePopoutV2(cfg.popout, desktop.popout);
        }
      }
    }
  } catch {
    // ignore corrupt legacy file during seed
  }

  // Step 2: overlay R1 monitor/prefs.json (newer monitor-specific user preferences win)
  try {
    if (fs.existsSync(r1PrefsFile)) {
      const r1 = JSON.parse(fs.readFileSync(r1PrefsFile, 'utf8'));
      if (r1 && typeof r1 === 'object') {
        seeded = true;
        if (r1.theme === 'dark' || r1.theme === 'light' || r1.theme === 'auto') shared.theme = r1.theme;
        if (r1.language) shared.language = normalizeLanguageTag(r1.language);
        if (Number.isFinite(Number(r1.contextWarningPct))) shared.contextWarningPct = Number(r1.contextWarningPct);
        if (Number.isFinite(Number(r1.pollIntervalMs))) shared.pollIntervalMs = Number(r1.pollIntervalMs);
        if (Number.isFinite(Number(r1.idlePollIntervalMs))) shared.idlePollIntervalMs = Number(r1.idlePollIntervalMs);
        if (r1.customModelLimits && typeof r1.customModelLimits === 'object') {
          shared.modelLimits = { ...shared.modelLimits, ...sanitizeModelLimitsMap(r1.customModelLimits) };
        }
        if (r1.followMode) desktop.followMode = sanitizeFollowMode(r1.followMode);
        if (r1.pinnedConversationId !== undefined) desktop.pinnedConversationId = sanitizePinnedId(r1.pinnedConversationId);
        if (Array.isArray(r1.miniBarModules)) desktop.miniBarModules = normalizeMiniBarModules(r1.miniBarModules);
        if (Number.isFinite(Number(r1.miniBarWidth))) desktop.miniBarWidth = Number(r1.miniBarWidth);
        if (r1.popout && typeof r1.popout === 'object') {
          desktop.popout = sanitizePopoutV2(r1.popout, desktop.popout);
        }
        if (r1.followMode) mcpApp.defaultFollowMode = sanitizeFollowMode(r1.followMode);
      }
    }
  } catch {
    // ignore corrupt R1 prefs during seed
  }

  return sanitizeMonitorPrefsV2({
    schemaVersion: 2,
    seededFromLegacyAtMs: seeded ? Date.now() : null,
    syncPinSeq: 0,
    fieldRevs: { ...PREFS_V2_INITIAL_FIELD_REVS },
    shared,
    desktop,
    mcpApp,
  });
}

export function loadMonitorPrefsV2(options = {}) {
  const { monitorV2PrefsFile, monitorPrefsFile, configFile } = getDataPaths(options);
  try {
    if (fs.existsSync(monitorV2PrefsFile)) {
      const raw = JSON.parse(fs.readFileSync(monitorV2PrefsFile, 'utf8'));
      return sanitizeMonitorPrefsV2(raw, DEFAULT_MONITOR_PREFS_V2);
    }
  } catch {
    // Fall through to seed/defaults
  }
  const seeded = buildSeededPrefsV2(configFile, monitorPrefsFile);
  if (options.persistSeed !== false && seeded.seededFromLegacyAtMs) {
    try {
      writePrefsAtomic(monitorV2PrefsFile, seeded);
    } catch {
      // non-fatal on read-only paths
    }
  }
  return seeded;
}

/**
 * Flatten v2 prefs into R1 snapshot-compatible shape (read projection only).
 */
export function flattenPrefsV2ForLegacyView(prefsV2, consumerKind = 'desktop') {
  const p = prefsV2 || DEFAULT_MONITOR_PREFS_V2;
  const followMode = consumerKind === 'mcp-app' ? p.mcpApp.defaultFollowMode : p.desktop.followMode;
  const pinnedConversationId = consumerKind === 'mcp-app' ? p.mcpApp.pinnedConversationId : p.desktop.pinnedConversationId;
  return {
    schemaVersion: 2,
    followMode,
    pinnedConversationId,
    pollIntervalMs: p.shared.pollIntervalMs,
    idlePollIntervalMs: p.shared.idlePollIntervalMs,
    theme: p.shared.theme,
    language: p.shared.language,
    tokenNumberFormat: p.shared.tokenNumberFormat || 'en',
    miniBarModules: p.desktop.miniBarModules,
    miniBarWidth: p.desktop.miniBarWidth,
    contextWarningPct: p.shared.contextWarningPct,
    cnyPerUsd: p.shared.cnyPerUsd,
    statsCurrency: p.shared.statsCurrency || 'USD',
    customModelLimits: p.shared.modelLimits,
    modelLimits: p.shared.modelLimits,
    pricing: p.shared.pricing,
    pricingConfigHash: p.shared.pricingConfigHash,
    popout: p.desktop.popout,
    syncPinSeq: p.syncPinSeq,
    fieldRevs: { ...p.fieldRevs },
  };
}

const ALLOWED_FQ_FIELDS_BY_SCOPE = Object.freeze({
  shared: new Set([
    'shared.theme',
    'shared.language',
    'shared.tokenNumberFormat',
    'shared.contextWarningPct',
    'shared.pollIntervalMs',
    'shared.idlePollIntervalMs',
    'shared.cnyPerUsd',
    'shared.statsCurrency',
    'shared.modelLimits',
    'shared.pricing',
  ]),
  desktop: new Set([
    'desktop.followMode',
    'desktop.pinnedConversationId',
    'desktop.miniBarModules',
    'desktop.miniBarWidth',
    'desktop.popout',
  ]),
  desktop_bar: new Set([
    'desktop.miniBarModules',
    'desktop.miniBarWidth',
  ]),
  mcpApp: new Set([
    'mcpApp.defaultFollowMode',
    'mcpApp.pinnedConversationId',
  ]),
});

const ALLOWED_FQ_FIELDS_BY_CONSUMER = Object.freeze({
  'mcp-app': new Set([
    ...ALLOWED_FQ_FIELDS_BY_SCOPE.shared,
    ...ALLOWED_FQ_FIELDS_BY_SCOPE.mcpApp,
    ...ALLOWED_FQ_FIELDS_BY_SCOPE.desktop_bar,
  ]),
  desktop: new Set([
    ...ALLOWED_FQ_FIELDS_BY_SCOPE.shared,
    ...ALLOWED_FQ_FIELDS_BY_SCOPE.desktop,
  ]),
});

const SECTION_NAMES = new Set(['shared', 'desktop', 'mcpApp']);

/**
 * Trusted internal initialization/migration seed helper (separate from public CAS API).
 * Reads legacy config.json / R1 prefs.json strictly read-only and never overwrites existing v2 prefs.
 */
export function seedMonitorPrefsV2Internal(options = {}) {
  const { monitorV2PrefsFile, monitorPrefsFile, configFile } = getDataPaths(options);
  if (fs.existsSync(monitorV2PrefsFile)) {
    return loadMonitorPrefsV2({ ...options, persistSeed: false });
  }
  const seeded = buildSeededPrefsV2(configFile, monitorPrefsFile);
  if (options.persistSeed !== false && seeded.seededFromLegacyAtMs) {
    try {
      writePrefsAtomic(monitorV2PrefsFile, seeded);
    } catch {
      // non-fatal on read-only paths
    }
  }
  return seeded;
}

/**
 * Optimistic concurrency CAS update on monitor/v2/prefs.json (§10.2).
 * - Normalizes every key (including dotted paths and nested section objects) and strictly enforces scope + consumerKind.
 * - Rejects missing, partial-missing, or invalid baseFieldRevs (never silently overwrites).
 * - Rejects stale updates with 409 PREFS_CONFLICT; multi-field checks are strictly atomic (no partial commit).
 */
export function updateMonitorPrefsV2Cas(
  { scope = 'shared', patch = {}, baseFieldRevs = null, consumerKind = null } = {},
  options = {}
) {
  const { monitorV2PrefsFile } = getDataPaths(options);
  const current = options.basePrefs || loadMonitorPrefsV2(options);

  const allowedForScope = ALLOWED_FQ_FIELDS_BY_SCOPE[scope];
  if (!allowedForScope) {
    return {
      ok: false,
      statusCode: 403,
      code: 'SCOPE_FORBIDDEN',
      error: `Forbidden prefs scope: ${scope}`,
    };
  }
  if (consumerKind) {
    const allowedForConsumer = ALLOWED_FQ_FIELDS_BY_CONSUMER[consumerKind];
    if (!allowedForConsumer) {
      return {
        ok: false,
        statusCode: 403,
        code: 'SCOPE_FORBIDDEN',
        error: `Unknown consumerKind: ${consumerKind}`,
      };
    }
    const validScopesForConsumer =
      consumerKind === 'mcp-app'
        ? new Set(['shared', 'mcpApp', 'desktop_bar'])
        : new Set(['shared', 'desktop', 'desktop_bar']);
    if (!validScopesForConsumer.has(scope)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'SCOPE_FORBIDDEN',
        error: `Consumer ${consumerKind} is forbidden from writing scope: ${scope}`,
      };
    }
  }

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_PATCH',
      error: 'Prefs patch must be a plain object',
    };
  }

  const allowedForConsumer = consumerKind ? ALLOWED_FQ_FIELDS_BY_CONSUMER[consumerKind] : null;
  const qualified = {};
  const scopeViolations = [];
  const unknownFields = [];

  const registerNormalized = (fqKey, rawKey, val) => {
    if (PREFS_V2_INITIAL_FIELD_REVS[fqKey] === undefined) {
      unknownFields.push(rawKey);
      return;
    }
    if (!allowedForScope.has(fqKey)) {
      scopeViolations.push(fqKey);
      return;
    }
    if (allowedForConsumer && !allowedForConsumer.has(fqKey)) {
      scopeViolations.push(fqKey);
      return;
    }
    qualified[fqKey] = val;
  };

  const resolveKey = (rawKey, val, prefix = null) => {
    const k = String(rawKey || '').trim();
    if (!k) {
      unknownFields.push(String(rawKey));
      return;
    }

    // Reject prototype-pollution / meta keys
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      unknownFields.push(k);
      return;
    }

    // Handle nested section objects like { desktop: { pinnedConversationId: '...' } }
    if (!prefix && SECTION_NAMES.has(k) && val && typeof val === 'object' && !Array.isArray(val)) {
      const innerKeys = Object.keys(val);
      if (innerKeys.length === 0) {
        scopeViolations.push(k);
        return;
      }
      for (const ik of innerKeys) {
        resolveKey(ik, val[ik], k);
      }
      return;
    }

    // Dotted explicit path (e.g. 'desktop.pinnedConversationId')
    if (k.includes('.')) {
      const fullPath = prefix ? `${prefix}.${k}` : k;
      const normalized =
        fullPath === 'shared.customModelLimits'
          ? 'shared.modelLimits'
          : fullPath === 'mcpApp.followMode'
            ? 'mcpApp.defaultFollowMode'
            : fullPath;
      registerNormalized(normalized, k, val);
      return;
    }

    // Unqualified key resolved against explicit nested prefix OR target scope
    const section = prefix || (scope === 'desktop_bar' ? 'desktop' : scope);
    let candidate = `${section}.${k}`;
    if (section === 'shared' && k === 'customModelLimits') {
      candidate = 'shared.modelLimits';
    } else if (section === 'mcpApp' && k === 'followMode') {
      candidate = 'mcpApp.defaultFollowMode';
    }

    if (PREFS_V2_INITIAL_FIELD_REVS[candidate] !== undefined) {
      registerNormalized(candidate, k, val);
      return;
    }

    // Check if the bare key actually belongs to another scope (so cross-scope writes get 403 SCOPE_FORBIDDEN!)
    const crossMatches = [];
    for (const sec of ['shared', 'desktop', 'mcpApp']) {
      const alt = sec === 'mcpApp' && k === 'followMode' ? 'mcpApp.defaultFollowMode' : `${sec}.${k}`;
      if (PREFS_V2_INITIAL_FIELD_REVS[alt] !== undefined) crossMatches.push(alt);
    }
    if (crossMatches.length > 0) {
      scopeViolations.push(`${scope}.${k}`);
      return;
    }

    unknownFields.push(prefix ? `${prefix}.${k}` : k);
  };

  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    resolveKey(k, v, null);
  }

  // Atomic rejection: NEVER silently ignore forbidden or unknown fields, and NEVER commit partial updates!
  if (scopeViolations.length > 0) {
    return {
      ok: false,
      statusCode: 403,
      code: 'SCOPE_FORBIDDEN',
      fields: scopeViolations,
      error: `Forbidden prefs field(s) for scope=${scope}${consumerKind ? ` consumer=${consumerKind}` : ''}: ${scopeViolations.join(', ')}`,
    };
  }
  if (unknownFields.length > 0) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_PREFS_FIELD',
      fields: unknownFields,
      error: `Unknown prefs field(s): ${unknownFields.join(', ')}`,
    };
  }

  const changedKeys = Object.keys(qualified);
  if (changedKeys.length === 0) {
    return { ok: true, prefs: current, fieldRevs: { ...current.fieldRevs }, changedKeys: [], pricingChanged: false };
  }

  // P1-03: Strict per-field CAS validation — baseFieldRevs is MANDATORY for every modified protected field.
  if (!baseFieldRevs || typeof baseFieldRevs !== 'object' || Array.isArray(baseFieldRevs)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'PREFS_REVISION_REQUIRED',
      missing: changedKeys,
      currentFieldRevs: { ...current.fieldRevs },
      error: `baseFieldRevs is required for field(s): ${changedKeys.join(', ')}`,
    };
  }

  const missing = [];
  const invalid = [];
  const conflicts = [];
  for (const fqKey of changedKeys) {
    if (!Object.prototype.hasOwnProperty.call(baseFieldRevs, fqKey) || baseFieldRevs[fqKey] === undefined) {
      missing.push(fqKey);
      continue;
    }
    const expected = baseFieldRevs[fqKey];
    if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1) {
      invalid.push(fqKey);
      continue;
    }
    const actual = Number(current.fieldRevs[fqKey] || 1);
    if (expected !== actual) {
      conflicts.push(fqKey);
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      statusCode: 400,
      code: 'PREFS_REVISION_REQUIRED',
      missing,
      invalid,
      conflicts,
      currentFieldRevs: { ...current.fieldRevs },
      error: `Missing baseFieldRevs for field(s): ${missing.join(', ')}`,
    };
  }
  if (invalid.length > 0) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_PREFS_REVISION',
      invalid,
      conflicts,
      currentFieldRevs: { ...current.fieldRevs },
      error: `Invalid baseFieldRevs for field(s): ${invalid.join(', ')}`,
    };
  }
  if (conflicts.length > 0) {
    return {
      ok: false,
      statusCode: 409,
      code: 'PREFS_CONFLICT',
      conflicts,
      currentPrefs: current,
      currentFieldRevs: { ...current.fieldRevs },
      error: `Prefs CAS conflict on field(s): ${conflicts.join(', ')}`,
    };
  }

  const nextDraft = {
    ...current,
    fieldRevs: { ...current.fieldRevs },
    shared: { ...current.shared },
    desktop: { ...current.desktop, popout: { ...current.desktop.popout } },
    mcpApp: { ...current.mcpApp },
  };

  for (const fqKey of changedKeys) {
    const [section, field] = fqKey.split('.');
    if (section === 'desktop' && field === 'popout' && qualified[fqKey] && typeof qualified[fqKey] === 'object') {
      nextDraft.desktop.popout = { ...nextDraft.desktop.popout, ...qualified[fqKey] };
    } else {
      nextDraft[section][field] = qualified[fqKey];
    }
    nextDraft.fieldRevs[fqKey] = Number(current.fieldRevs[fqKey] || 1) + 1;
  }

  const prevPricingHash = current.shared.pricingConfigHash;
  const sanitized = sanitizeMonitorPrefsV2(nextDraft, current);
  writePrefsAtomic(monitorV2PrefsFile, sanitized);

  return {
    ok: true,
    prefs: sanitized,
    fieldRevs: { ...sanitized.fieldRevs },
    changedKeys,
    pricingChanged: sanitized.shared.pricingConfigHash !== prevPricingHash,
    modelLimitsChanged: changedKeys.includes('shared.modelLimits'),
  };
}

/**
 * Atomic sync_pin_all update with baseSyncSeq conflict check (§7.5).
 */
export function syncPinAllPrefsV2({ conversationId = null, followMode = 'view', baseSyncSeq } = {}, options = {}) {
  const { monitorV2PrefsFile } = getDataPaths(options);
  const current = options.basePrefs || loadMonitorPrefsV2(options);
  if (Number(baseSyncSeq) !== Number(current.syncPinSeq || 0)) {
    return {
      ok: false,
      statusCode: 409,
      code: 'SYNC_PIN_CONFLICT',
      currentSyncPinSeq: Number(current.syncPinSeq || 0),
    };
  }
  const safeMode = sanitizeFollowMode(followMode, 'view');
  const safePin = safeMode === 'pin' ? sanitizePinnedId(conversationId, null) : null;
  const next = sanitizeMonitorPrefsV2(
    {
      ...current,
      syncPinSeq: Number(current.syncPinSeq || 0) + 1,
      fieldRevs: {
        ...current.fieldRevs,
        'desktop.followMode': Number(current.fieldRevs['desktop.followMode'] || 1) + 1,
        'desktop.pinnedConversationId': Number(current.fieldRevs['desktop.pinnedConversationId'] || 1) + 1,
        'mcpApp.defaultFollowMode': Number(current.fieldRevs['mcpApp.defaultFollowMode'] || 1) + 1,
        'mcpApp.pinnedConversationId': Number(current.fieldRevs['mcpApp.pinnedConversationId'] || 1) + 1,
      },
      desktop: {
        ...current.desktop,
        followMode: safeMode,
        pinnedConversationId: safePin,
      },
      mcpApp: {
        ...current.mcpApp,
        defaultFollowMode: safeMode,
        pinnedConversationId: safePin,
      },
    },
    current
  );
  writePrefsAtomic(monitorV2PrefsFile, next);
  return {
    ok: true,
    prefs: next,
    syncPinSeq: next.syncPinSeq,
    desktop: { followMode: next.desktop.followMode, pinnedConversationId: next.desktop.pinnedConversationId },
    mcpApp: { defaultFollowMode: next.mcpApp.defaultFollowMode, pinnedConversationId: next.mcpApp.pinnedConversationId },
  };
}

export function loadMonitorPrefs(options = {}) {
  const { monitorPrefsFile, configFile } = getDataPaths(options);
  try {
    if (fs.existsSync(monitorPrefsFile)) {
      const raw = JSON.parse(fs.readFileSync(monitorPrefsFile, 'utf8'));
      return sanitizeMonitorPrefs(raw, DEFAULT_MONITOR_PREFS);
    }
  } catch {
    // Fall through to seed/defaults
  }
  const seed = readLegacySeedPrefs(configFile);
  return sanitizeMonitorPrefs(seed || {}, DEFAULT_MONITOR_PREFS);
}

export function saveMonitorPrefs(prefsPatch, options = {}) {
  const { monitorDir, monitorPrefsFile } = getDataPaths(options);
  fs.mkdirSync(monitorDir, { recursive: true });
  const current = options.basePrefs || loadMonitorPrefs(options);
  const merged = {
    ...current,
    ...(prefsPatch && typeof prefsPatch === 'object' ? prefsPatch : {}),
    popout: {
      ...(current.popout || DEFAULT_MONITOR_PREFS.popout),
      ...(prefsPatch?.popout && typeof prefsPatch.popout === 'object' ? prefsPatch.popout : {}),
    },
  };
  const sanitized = sanitizeMonitorPrefs(merged, current);
  const tmpFile = `${monitorPrefsFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(sanitized, null, 2), 'utf8');
  fs.renameSync(tmpFile, monitorPrefsFile);
  return sanitized;
}

/**
 * Exact SQLite error classifier (R1A-06).
 * Strictly distinguishes genuine corruption from retryable/environment errors (busy, locked, perms, disk full).
 */
export function classifySqliteError(err) {
  const code = String(err?.errcode ?? err?.code ?? '').toUpperCase();
  const msg = String(err?.message || err || '');

  // Retryable / environment errors — MUST NEVER rename or delete the database!
  if (
    code === 'SQLITE_BUSY' ||
    code === 'SQLITE_LOCKED' ||
    code === 'ERR_SQLITE_ERROR' && /database is locked|database is busy|table is locked/i.test(msg) ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'ENOSPC' ||
    code === 'EROFS' ||
    code === 'EMFILE' ||
    code === 'ENFILE' ||
    code === 'EBUSY' ||
    code === 'EIO' ||
    /database is locked|database is busy|readonly database|attempt to write a readonly|permission denied|no space left|disk full|unable to open database file/i.test(msg)
  ) {
    return { kind: 'environment_or_busy', corrupt: false, code: code || 'SQLITE_ENV_ERROR' };
  }

  // Genuine corruption errors — safe to quarantine to `.corrupt.<ts>` and rebuild derived cache
  if (
    code === 'SQLITE_CORRUPT' ||
    code === 'SQLITE_NOTADB' ||
    msg.startsWith('sqlite_quick_check_failed:') ||
    /file is not a database|database disk image is malformed|sqlite_corrupt|sqlite_notadb|malformed/i.test(msg)
  ) {
    return { kind: 'corrupt', corrupt: true, code: code || 'SQLITE_CORRUPT' };
  }

  return { kind: 'unknown', corrupt: false, code: code || 'SQLITE_UNKNOWN_ERROR' };
}

function resolveRangeStartMs(range) {
  const now = Date.now();
  switch (String(range || 'all').toLowerCase()) {
    case 'today': {
      const d = new Date(now);
      return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    }
    case '24h':
      return now - 24 * 60 * 60 * 1000;
    case '7d':
      return now - 7 * 24 * 60 * 60 * 1000;
    case '30d':
      return now - 30 * 24 * 60 * 60 * 1000;
    default:
      return null;
  }
}

export function rollupPricingState({ unconfiguredCount = 0, freeCount = 0, pricedCount = 0, pricedSubtotal = 0 } = {}) {
  const total = unconfiguredCount + freeCount + pricedCount;
  if (total === 0 || (pricedCount === 0 && freeCount === 0)) {
    return { pricingStatus: 'unconfigured', totalCostUsd: null, pricedSubtotalUsd: null, pricedRequestCount: 0 };
  }
  if (unconfiguredCount > 0) {
    return {
      pricingStatus: 'partial',
      totalCostUsd: null,
      pricedSubtotalUsd: Number(pricedSubtotal.toFixed(6)),
      pricedRequestCount: pricedCount + freeCount,
    };
  }
  if (pricedCount === 0 && freeCount > 0) {
    return { pricingStatus: 'free', totalCostUsd: 0, pricedSubtotalUsd: 0, pricedRequestCount: freeCount };
  }
  const rounded = Number(pricedSubtotal.toFixed(6));
  return { pricingStatus: 'priced', totalCostUsd: rounded, pricedSubtotalUsd: rounded, pricedRequestCount: pricedCount + freeCount };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  conversation_id TEXT PRIMARY KEY,
  transcript_path TEXT,
  title TEXT,
  title_source TEXT,
  last_view_ms REAL,
  transcript_mtime_ms REAL,
  transcript_size INTEGER,
  parsed_offset INTEGER,
  was_truncated INTEGER DEFAULT 0,
  first_model TEXT,
  last_model TEXT,
  request_count INTEGER DEFAULT 0,
  peak_context_tokens INTEGER,
  latest_context_tokens INTEGER,
  first_turn_input_tokens INTEGER,
  total_input_tokens INTEGER DEFAULT 0,
  total_cache_read_tokens INTEGER DEFAULT 0,
  total_output_tokens INTEGER DEFAULT 0,
  weighted_cache_rate REAL,
  cache_known_request_count INTEGER DEFAULT 0,
  cache_unknown_request_count INTEGER DEFAULT 0,
  mid_zero_hit_count INTEGER DEFAULT 0,
  mid_zero_hit_uncached_tokens INTEGER DEFAULT 0,
  avg_tps REAL,
  decode_tps REAL,
  timed_request_count INTEGER DEFAULT 0,
  total_cost_usd REAL,
  pricing_status TEXT DEFAULT 'unconfigured',
  priced_subtotal_usd REAL,
  priced_request_count INTEGER DEFAULT 0,
  pricing_hash TEXT,
  subagent_count INTEGER DEFAULT 0,
  timing_quality TEXT,
  native_db_sig TEXT,
  last_step_status TEXT,
  steps_tracker_json TEXT,
  updated_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS requests (
  call_uid TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  root_conversation_id TEXT,
  agent_type TEXT DEFAULT 'main',
  agent_tag TEXT,
  step_index INTEGER NOT NULL,
  seq_in_conv INTEGER NOT NULL,
  model TEXT,
  created_at TEXT,
  ts_ms REAL,
  input_tokens INTEGER,
  cache_read_tokens INTEGER,
  output_tokens INTEGER,
  context_tokens INTEGER,
  delta_context_tokens INTEGER,
  delta_valid INTEGER DEFAULT 0,
  cache_hit_rate REAL,
  is_first_request INTEGER DEFAULT 0,
  is_zero_hit INTEGER DEFAULT 0,
  gap_ms_from_prev REAL,
  cache_diag_code TEXT,
  cache_diag_observed TEXT,
  cache_diag_note TEXT,
  duration_ms REAL,
  ttft_ms REAL,
  decode_ms REAL,
  effective_tps REAL,
  thinking_tokens INTEGER,
  content_tokens INTEGER,
  thinking_exact INTEGER DEFAULT 0,
  timing_source TEXT,
  estimated_cost_usd REAL,
  pricing_status TEXT DEFAULT 'unconfigured',
  batch_primary_driver TEXT,
  batch_summary_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_requests_conv_seq ON requests(conversation_id, seq_in_conv);
CREATE INDEX IF NOT EXISTS idx_requests_root ON requests(root_conversation_id);
CREATE INDEX IF NOT EXISTS idx_requests_delta ON requests(conversation_id, delta_context_tokens DESC);
CREATE INDEX IF NOT EXISTS idx_requests_input ON requests(conversation_id, input_tokens DESC);
CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts_ms);

CREATE TABLE IF NOT EXISTS sync_cursors (
  conversation_id TEXT PRIMARY KEY,
  file_path TEXT,
  file_size INTEGER,
  byte_offset INTEGER,
  mtime_ms REAL,
  head_hash TEXT,
  file_ino TEXT,
  birthtime_ms REAL,
  truncated_count INTEGER DEFAULT 0,
  last_step_index INTEGER,
  last_req_json TEXT,
  native_max_idx INTEGER DEFAULT -1,
  native_incomplete_json TEXT,
  updated_at_ms INTEGER
);
`;

export function openMonitorStore(options = {}) {
  const paths = getDataPaths(options);
  const isV2 = options.storageMode === 'v2';
  const monitorDir = isV2 ? paths.monitorV2Dir : paths.monitorDir;
  const monitorDbFile = isV2 ? paths.monitorV2DbFile : paths.monitorDbFile;
  const targetSchemaVersion = isV2 ? MONITOR_V2_SCHEMA_VERSION : MONITOR_SCHEMA_VERSION;
  fs.mkdirSync(monitorDir, { recursive: true });

  let db = null;
  let recoveredFromCorrupt = false;
  let migratedPrivacyV2 = false;
  let migratedPrivacyV3 = false;
  let migratedPrivacyV4 = false;
  let migratedPrivacy = false;
  let backupPath = null;

  const initDb = () => {
    const conn = new DatabaseSync(monitorDbFile);
    try {
      conn.exec('PRAGMA journal_mode = WAL;');
      conn.exec('PRAGMA synchronous = NORMAL;');
      conn.exec('PRAGMA busy_timeout = 2000;');
      conn.exec('PRAGMA secure_delete = ON;');
      const hasMeta = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_meta'").get();
      let prevVer = 0;
      let prevPrivacyRev = 0;
      if (hasMeta) {
        const verRow = conn.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
        const privRow = conn.prepare("SELECT value FROM schema_meta WHERE key = 'privacy_schema_rev'").get();
        prevVer = Number(verRow?.value || 0);
        prevPrivacyRev = Number(privRow?.value || 0);
      }

      if (hasMeta && (prevVer < MONITOR_SCHEMA_VERSION || prevPrivacyRev < PRIVACY_SCHEMA_REV)) {
        // Safe derived cache purge + VACUUM + WAL truncate (clears legacy v1 AND polluted v2 caches)
        // Never touches original logs, legacy DB, or user prefs.json
        conn.exec('DROP TABLE IF EXISTS requests; DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS sync_cursors;');
        conn.exec(SCHEMA_SQL);
        const now = Date.now();
        conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', ?)").run(String(targetSchemaVersion));
        conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('privacy_schema_rev', ?)").run(String(PRIVACY_SCHEMA_REV));
        conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('migrated_from_version', ?)").run(String(prevVer));
        conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('migrated_from_privacy_rev', ?)").run(String(prevPrivacyRev));
        conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('rebuilt_at_ms', ?)").run(String(now));
        conn.exec('VACUUM;');
        conn.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        migratedPrivacy = true;
        migratedPrivacyV2 = prevVer < 2 || prevPrivacyRev < 2;
        migratedPrivacyV3 = prevPrivacyRev < 3;
        migratedPrivacyV4 = prevPrivacyRev < 4;
      } else {
        conn.exec(SCHEMA_SQL);
        // Safe additive migration for v2 pricing_hash column
        try {
          const cols = conn.prepare('PRAGMA table_info(sessions)').all();
          if (!cols.some((c) => c.name === 'pricing_hash')) {
            conn.exec('ALTER TABLE sessions ADD COLUMN pricing_hash TEXT;');
          }
        } catch {
          // ignore
        }
        const verRow = conn.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
        if (!verRow) {
          const now = Date.now();
          conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', ?)").run(String(targetSchemaVersion));
          conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('privacy_schema_rev', ?)").run(String(PRIVACY_SCHEMA_REV));
          conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('rebuilt_at_ms', ?)").run(String(now));
        } else if (isV2 && prevVer < MONITOR_V2_SCHEMA_VERSION) {
          conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', ?)").run(String(MONITOR_V2_SCHEMA_VERSION));
        }
      }
      return conn;
    } catch (initErr) {
      try {
        conn.close();
      } catch {
        // ignore
      }
      throw initErr;
    }
  };

  try {
    db = initDb();
    // Quick integrity probe on existing DB
    const check = db.prepare('PRAGMA quick_check(1)').get();
    const okVal = Object.values(check || {})[0];
    if (String(okVal).toLowerCase() !== 'ok') {
      throw new Error(`sqlite_quick_check_failed:${okVal}`);
    }
  } catch (err) {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
      db = null;
    }

    const cls = classifySqliteError(err);
    if (!cls.corrupt) {
      // NEVER quarantine/rename/delete DB on busy/locked/permission/disk-full/unknown errors!
      const wrapped = new Error(`monitor_store_open_failed:${cls.code}: ${redactSensitiveText(err?.message || String(err))}`);
      wrapped.code = cls.code;
      wrapped.sqliteKind = cls.kind;
      wrapped.retryable = cls.kind === 'environment_or_busy';
      wrapped.cause = err;
      throw wrapped;
    }

    if (fs.existsSync(monitorDbFile)) {
      backupPath = `${monitorDbFile}.corrupt.${Date.now()}`;
      try {
        fs.renameSync(monitorDbFile, backupPath);
        for (const ext of ['-wal', '-shm']) {
          if (fs.existsSync(`${monitorDbFile}${ext}`)) {
            try {
              fs.renameSync(`${monitorDbFile}${ext}`, `${backupPath}${ext}`);
            } catch {
              // ignore
            }
          }
        }
        recoveredFromCorrupt = true;
      } catch {
        // if rename fails, rethrow original error
        throw err;
      }
    }
    db = initDb();
  }

  const stmtUpsertSession = db.prepare(`
    INSERT INTO sessions (
      conversation_id, transcript_path, title, title_source, last_view_ms,
      transcript_mtime_ms, transcript_size, parsed_offset, was_truncated,
      first_model, last_model, request_count, peak_context_tokens, latest_context_tokens,
      first_turn_input_tokens, total_input_tokens, total_cache_read_tokens, total_output_tokens,
      weighted_cache_rate, cache_known_request_count, cache_unknown_request_count,
      mid_zero_hit_count, mid_zero_hit_uncached_tokens,
      avg_tps, decode_tps, timed_request_count,
      total_cost_usd, pricing_status, priced_subtotal_usd, priced_request_count,
      subagent_count, timing_quality, native_db_sig, last_step_status, steps_tracker_json, updated_at_ms
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(conversation_id) DO UPDATE SET
      transcript_path = excluded.transcript_path,
      title = excluded.title,
      title_source = excluded.title_source,
      last_view_ms = excluded.last_view_ms,
      transcript_mtime_ms = excluded.transcript_mtime_ms,
      transcript_size = excluded.transcript_size,
      parsed_offset = excluded.parsed_offset,
      was_truncated = excluded.was_truncated,
      first_model = excluded.first_model,
      last_model = excluded.last_model,
      request_count = excluded.request_count,
      peak_context_tokens = excluded.peak_context_tokens,
      latest_context_tokens = excluded.latest_context_tokens,
      first_turn_input_tokens = excluded.first_turn_input_tokens,
      total_input_tokens = excluded.total_input_tokens,
      total_cache_read_tokens = excluded.total_cache_read_tokens,
      total_output_tokens = excluded.total_output_tokens,
      weighted_cache_rate = excluded.weighted_cache_rate,
      cache_known_request_count = excluded.cache_known_request_count,
      cache_unknown_request_count = excluded.cache_unknown_request_count,
      mid_zero_hit_count = excluded.mid_zero_hit_count,
      mid_zero_hit_uncached_tokens = excluded.mid_zero_hit_uncached_tokens,
      avg_tps = excluded.avg_tps,
      decode_tps = excluded.decode_tps,
      timed_request_count = excluded.timed_request_count,
      total_cost_usd = excluded.total_cost_usd,
      pricing_status = excluded.pricing_status,
      priced_subtotal_usd = excluded.priced_subtotal_usd,
      priced_request_count = excluded.priced_request_count,
      subagent_count = excluded.subagent_count,
      timing_quality = excluded.timing_quality,
      native_db_sig = excluded.native_db_sig,
      last_step_status = excluded.last_step_status,
      steps_tracker_json = excluded.steps_tracker_json,
      updated_at_ms = excluded.updated_at_ms
  `);

  const stmtGetReqPriority = db.prepare('SELECT timing_source, thinking_exact FROM requests WHERE call_uid = ?');

  const stmtUpsertRequest = db.prepare(`
    INSERT INTO requests (
      call_uid, conversation_id, root_conversation_id, agent_type, agent_tag,
      step_index, seq_in_conv, model, created_at, ts_ms,
      input_tokens, cache_read_tokens, output_tokens, context_tokens,
      delta_context_tokens, delta_valid, cache_hit_rate, is_first_request, is_zero_hit,
      gap_ms_from_prev, cache_diag_code, cache_diag_observed, cache_diag_note,
      duration_ms, ttft_ms, decode_ms, effective_tps, thinking_tokens, content_tokens,
      thinking_exact, timing_source, estimated_cost_usd, pricing_status, batch_primary_driver, batch_summary_json
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(call_uid) DO UPDATE SET
      seq_in_conv = excluded.seq_in_conv,
      model = excluded.model,
      created_at = excluded.created_at,
      ts_ms = excluded.ts_ms,
      input_tokens = excluded.input_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      output_tokens = excluded.output_tokens,
      context_tokens = excluded.context_tokens,
      delta_context_tokens = excluded.delta_context_tokens,
      delta_valid = excluded.delta_valid,
      cache_hit_rate = excluded.cache_hit_rate,
      is_first_request = excluded.is_first_request,
      is_zero_hit = excluded.is_zero_hit,
      gap_ms_from_prev = excluded.gap_ms_from_prev,
      cache_diag_code = excluded.cache_diag_code,
      cache_diag_observed = excluded.cache_diag_observed,
      cache_diag_note = excluded.cache_diag_note,
      duration_ms = excluded.duration_ms,
      ttft_ms = excluded.ttft_ms,
      decode_ms = excluded.decode_ms,
      effective_tps = excluded.effective_tps,
      thinking_tokens = excluded.thinking_tokens,
      content_tokens = excluded.content_tokens,
      thinking_exact = excluded.thinking_exact,
      timing_source = excluded.timing_source,
      estimated_cost_usd = excluded.estimated_cost_usd,
      pricing_status = excluded.pricing_status,
      batch_primary_driver = excluded.batch_primary_driver,
      batch_summary_json = excluded.batch_summary_json
  `);

  const stmtPatchNative = db.prepare(`
    UPDATE requests SET
      duration_ms = ?,
      ttft_ms = ?,
      decode_ms = ?,
      effective_tps = ?,
      thinking_tokens = ?,
      content_tokens = ?,
      thinking_exact = ?,
      timing_source = ?
    WHERE call_uid = ?
  `);

  const stmtUpsertCursor = db.prepare(`
    INSERT INTO sync_cursors (
      conversation_id, file_path, file_size, byte_offset, mtime_ms,
      head_hash, file_ino, birthtime_ms,
      truncated_count, last_step_index, last_req_json, native_max_idx,
      native_incomplete_json, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET
      file_path = excluded.file_path,
      file_size = excluded.file_size,
      byte_offset = excluded.byte_offset,
      mtime_ms = excluded.mtime_ms,
      head_hash = excluded.head_hash,
      file_ino = excluded.file_ino,
      birthtime_ms = excluded.birthtime_ms,
      truncated_count = excluded.truncated_count,
      last_step_index = excluded.last_step_index,
      last_req_json = excluded.last_req_json,
      native_max_idx = excluded.native_max_idx,
      native_incomplete_json = excluded.native_incomplete_json,
      updated_at_ms = excluded.updated_at_ms
  `);

  const upsertSession = (s) => {
    stmtUpsertSession.run(
      s.conversationId,
      null, // Never persist raw host transcript path in derived cache (R1A-05)
      sanitizeShortLabel(s.title, 80),
      s.titleSource ?? null,
      s.lastViewMs ?? null,
      s.transcriptMtimeMs ?? null,
      s.transcriptSize ?? 0,
      s.parsedOffset ?? 0,
      s.wasTruncated ? 1 : 0,
      s.firstModel ?? null,
      s.lastModel ?? null,
      s.requestCount ?? 0,
      s.peakContextTokens ?? null,
      s.latestContextTokens ?? null,
      s.firstTurnInputTokens ?? null,
      s.totalInputTokens ?? 0,
      s.totalCacheReadTokens ?? 0,
      s.totalOutputTokens ?? 0,
      s.weightedCacheRate ?? null,
      s.cacheKnownRequestCount ?? 0,
      s.cacheUnknownRequestCount ?? 0,
      s.midZeroHitCount ?? 0,
      s.midZeroHitUncachedTokens ?? 0,
      s.avgTps ?? null,
      s.decodeTps ?? null,
      s.timedRequestCount ?? 0,
      s.totalCostUsd ?? null,
      s.pricingStatus ?? 'unconfigured',
      s.pricedSubtotalUsd ?? null,
      s.pricedRequestCount ?? 0,
      s.subagentCount ?? 0,
      s.timingQuality ?? 'transcript_fallback',
      s.nativeDbSig ?? '-',
      s.lastStepStatus ?? null,
      s.stepsTrackerJson ?? null,
      s.updatedAtMs ?? Date.now()
    );
  };

  const upsertRequests = (rows, { replaceConversationId = null } = {}) => {
    let writtenRows = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (replaceConversationId) {
        db.prepare('DELETE FROM requests WHERE conversation_id = ?').run(replaceConversationId);
      }
      for (const r of rows) {
        const uid = r.callUid || `${r.conversationId}:${r.stepIndex}`;
        const newPri = TIMING_PRIORITY[r.timingSource] || 0;
        const existing = replaceConversationId ? null : stmtGetReqPriority.get(uid);
        let timingSource = r.timingSource ?? 'estimated';
        let durationMs = r.durationMs ?? null;
        let ttftMs = r.ttftMs ?? null;
        let decodeMs = r.decodeMs ?? null;
        let effectiveTps = r.effectiveTps ?? null;
        let thinkingTokens = r.thinkingTokens ?? null;
        let contentTokens = r.contentTokens ?? null;
        let thinkingExact = r.thinkingExact ? 1 : 0;

        if (existing) {
          const oldPri = TIMING_PRIORITY[existing.timing_source] || 0;
          if (oldPri > newPri) {
            const fullOld = db
              .prepare('SELECT duration_ms, ttft_ms, decode_ms, effective_tps, thinking_tokens, content_tokens, thinking_exact, timing_source FROM requests WHERE call_uid = ?')
              .get(uid);
            if (fullOld) {
              timingSource = fullOld.timing_source;
              durationMs = fullOld.duration_ms;
              ttftMs = fullOld.ttft_ms;
              decodeMs = fullOld.decode_ms;
              effectiveTps = fullOld.effective_tps;
              thinkingTokens = fullOld.thinking_tokens;
              contentTokens = fullOld.content_tokens;
              thinkingExact = fullOld.thinking_exact;
            }
          }
        }

        // Preserve NULL for missing token fields (R1A-03: never coerce missing to 0!)
        stmtUpsertRequest.run(
          uid,
          r.conversationId,
          r.rootConversationId ?? r.conversationId,
          r.agentType === 'sub' ? 'sub' : 'main',
          r.agentTag ?? null,
          r.stepIndex,
          r.seqInConv,
          r.model ?? null,
          r.createdAt ?? null,
          r.tsMs ?? null,
          r.inputTokens !== undefined ? r.inputTokens : null,
          r.cacheReadTokens !== undefined ? r.cacheReadTokens : null,
          r.outputTokens !== undefined ? r.outputTokens : null,
          r.contextTokens !== undefined ? r.contextTokens : null,
          r.deltaContextTokens ?? null,
          r.deltaValid ? 1 : 0,
          r.cacheHitRate ?? null,
          r.isFirstRequest ? 1 : 0,
          r.isZeroHit ? 1 : 0,
          r.gapMsFromPrev ?? null,
          r.cacheDiagCode ?? null,
          sanitizeShortLabel(r.cacheDiagObserved, 240) || null,
          sanitizeShortLabel(r.cacheDiagNote, 240) || null,
          durationMs,
          ttftMs,
          decodeMs,
          effectiveTps,
          thinkingTokens,
          contentTokens,
          thinkingExact,
          timingSource,
          r.estimatedCostUsd ?? null,
          r.pricingStatus ?? 'unconfigured',
          sanitizeShortLabel(r.batchPrimaryDriver, 64) || null,
          r.batchSummaryJson ?? null
        );
        writtenRows++;
      }
      db.exec('COMMIT');
      return { writtenRows };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  /**
   * Surgically patch native timing metrics onto existing request rows (zero delete, zero transcript read).
   */
  const patchRequestNativeMetrics = (patches) => {
    if (!Array.isArray(patches) || patches.length === 0) return { writtenRows: 0 };
    let writtenRows = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const p of patches) {
        const res = stmtPatchNative.run(
          p.durationMs ?? null,
          p.ttftMs ?? null,
          p.decodeMs ?? null,
          p.effectiveTps ?? null,
          p.thinkingTokens ?? null,
          p.contentTokens ?? null,
          p.thinkingExact ? 1 : 0,
          p.timingSource ?? 'native_db',
          p.callUid
        );
        if (Number(res?.changes || 0) > 0) writtenRows++;
      }
      db.exec('COMMIT');
      return { writtenRows };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  /**
   * Recompute authoritative session-level aggregates directly from stored `requests` rows in SQLite.
   */
  const computeSessionAggregate = (conversationId) => {
    const rows = db
      .prepare("SELECT model, input_tokens, cache_read_tokens, output_tokens, context_tokens, is_first_request, is_zero_hit, duration_ms, decode_ms, timing_source, estimated_cost_usd, pricing_status FROM requests WHERE conversation_id = ? AND agent_type = 'main' ORDER BY seq_in_conv ASC")
      .all(conversationId);

    let peakCtx = null;
    let latestCtx = null;
    let totalIn = 0;
    let totalCache = 0;
    let totalOut = 0;
    let knownIn = 0;
    let knownCache = 0;
    let cacheKnownCount = 0;
    let cacheUnknownCount = 0;
    let midZeroCount = 0;
    let midZeroIn = 0;
    let timedCount = 0;
    let timedOutSum = 0;
    let timedDurMsSum = 0;
    let decodeOutSum = 0;
    let decodeDurMsSum = 0;
    let unconfiguredCount = 0;
    let freeCount = 0;
    let pricedCount = 0;
    let pricedSubtotal = 0;

    for (const r of rows) {
      const inTok = r.input_tokens;
      const cacheTok = r.cache_read_tokens;
      const outTok = r.output_tokens;
      const ctxTok = r.context_tokens;

      if (inTok !== null) totalIn += inTok;
      if (cacheTok !== null) totalCache += cacheTok;
      if (outTok !== null) totalOut += outTok;

      if (ctxTok !== null) {
        if (peakCtx === null || ctxTok > peakCtx) peakCtx = ctxTok;
        latestCtx = ctxTok;
      }

      if (cacheTok !== null && inTok !== null) {
        cacheKnownCount++;
        if (inTok + cacheTok > 0) {
          knownIn += inTok;
          knownCache += cacheTok;
        }
      } else if (outTok === null || outTok === 0 || inTok !== null) {
        cacheUnknownCount++;
      }

      if (r.is_zero_hit) {
        midZeroCount++;
        if (inTok !== null) midZeroIn += inTok;
      }

      if (r.duration_ms != null && r.duration_ms > 0 && outTok != null && outTok > 0 && r.timing_source !== 'estimated') {
        timedCount++;
        timedOutSum += outTok;
        timedDurMsSum += r.duration_ms;
      }
      if (r.decode_ms != null && r.decode_ms > 0 && outTok != null && outTok > 0 && r.timing_source !== 'estimated') {
        decodeOutSum += outTok;
        decodeDurMsSum += r.decode_ms;
      }

      if (r.pricing_status === 'free') {
        freeCount++;
      } else if (r.pricing_status === 'priced' && r.estimated_cost_usd != null) {
        pricedCount++;
        pricedSubtotal += Number(r.estimated_cost_usd) || 0;
      } else {
        unconfiguredCount++;
      }
    }

    const pricing = rollupPricingState({ unconfiguredCount, freeCount, pricedCount, pricedSubtotal });
    const avgTps = timedDurMsSum > 0 ? Number((timedOutSum / (timedDurMsSum / 1000)).toFixed(1)) : null;
    const decodeTps = decodeDurMsSum > 0 ? Number((decodeOutSum / (decodeDurMsSum / 1000)).toFixed(1)) : null;

    return {
      requestCount: rows.length,
      peakContextTokens: peakCtx,
      latestContextTokens: latestCtx,
      firstTurnInputTokens: rows[0]?.context_tokens ?? null,
      totalInputTokens: totalIn,
      totalCacheReadTokens: totalCache,
      totalOutputTokens: totalOut,
      weightedCacheRate: knownIn + knownCache > 0 ? knownCache / (knownIn + knownCache) : null,
      cacheKnownRequestCount: cacheKnownCount,
      cacheUnknownRequestCount: cacheUnknownCount,
      midZeroHitCount: midZeroCount,
      midZeroHitUncachedTokens: midZeroIn,
      avgTps,
      decodeTps,
      timedRequestCount: timedCount,
      ...pricing,
      firstModel: rows[0]?.model ?? null,
      lastModel: rows[rows.length - 1]?.model ?? null,
    };
  };

  const upsertCursor = (c) => {
    stmtUpsertCursor.run(
      c.conversationId,
      null, // Never persist raw host file path in derived cache (R1A-05)
      c.fileSize ?? 0,
      c.byteOffset ?? 0,
      c.mtimeMs ?? 0,
      c.headHash ?? null,
      c.fileIno != null ? String(c.fileIno) : null,
      c.birthtimeMs ?? null,
      c.truncatedCount ?? 0,
      c.lastStepIndex ?? -1,
      c.lastReqJson ?? null,
      c.nativeMaxIdx ?? -1,
      c.nativeIncompleteJson ?? null,
      c.updatedAtMs ?? Date.now()
    );
  };

  const stmtUpdateSessionAnnotation = db.prepare(`
    UPDATE sessions SET
      title = ?,
      title_source = ?,
      last_view_ms = ?,
      updated_at_ms = ?
    WHERE conversation_id = ?
  `);

  const updateSessionAnnotation = (conversationId, { title, titleSource = null, lastViewMs = null, updatedAtMs = Date.now() } = {}) => {
    const res = stmtUpdateSessionAnnotation.run(
      sanitizeShortLabel(title, 80),
      titleSource ?? null,
      lastViewMs ?? null,
      updatedAtMs,
      conversationId
    );
    return { changes: Number(res?.changes || 0) };
  };

  const getSession = (conversationId) =>
    db.prepare('SELECT * FROM sessions WHERE conversation_id = ?').get(conversationId) || null;

  const getCursor = (conversationId) =>
    db.prepare('SELECT * FROM sync_cursors WHERE conversation_id = ?').get(conversationId) || null;

  const getLastMainRequests = (conversationId, limit = 4) =>
    db
      .prepare("SELECT * FROM requests WHERE conversation_id = ? AND agent_type = 'main' ORDER BY step_index DESC LIMIT ?")
      .all(conversationId, Math.max(1, Math.round(Number(limit) || 4)))
      .reverse();

  const listSessions = ({ range = 'all', limit = 30, offset = 0, search = '', model = '', orderBy = 'transcript_mtime_ms' } = {}) => {
    const allowedOrder = {
      transcript_mtime_ms: 'transcript_mtime_ms DESC, conversation_id DESC',
      last_view_ms: 'COALESCE(last_view_ms, 0) DESC, conversation_id DESC',
      peak_context_tokens: 'COALESCE(peak_context_tokens, -1) DESC, conversation_id DESC',
      total_input_tokens: 'total_input_tokens DESC, conversation_id DESC',
      mid_zero_hit_count: 'mid_zero_hit_count DESC, conversation_id DESC',
      request_count: 'request_count DESC, conversation_id DESC',
    };
    const orderSql = allowedOrder[orderBy] || allowedOrder.transcript_mtime_ms;
    const where = [];
    const params = [];

    const rangeStartMs = resolveRangeStartMs(range);
    if (rangeStartMs !== null) {
      // Cross-day long sessions belong to window by actual request timestamps (fallback mtime only when no req ts)
      where.push(
        `(EXISTS (SELECT 1 FROM requests r WHERE r.conversation_id = sessions.conversation_id AND r.agent_type = 'main' AND r.ts_ms >= ?) OR (NOT EXISTS (SELECT 1 FROM requests r2 WHERE r2.conversation_id = sessions.conversation_id AND r2.agent_type = 'main' AND r2.ts_ms IS NOT NULL) AND transcript_mtime_ms >= ?))`
      );
      params.push(rangeStartMs, rangeStartMs);
    }

    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      where.push('(conversation_id LIKE ? OR title LIKE ?)');
      params.push(q, q);
    }
    if (model && String(model).trim()) {
      where.push('(last_model LIKE ? OR first_model LIKE ?)');
      params.push(`%${String(model).trim()}%`, `%${String(model).trim()}%`);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions ${whereSql}`).get(...params);
    const lim = Math.max(1, Math.min(500, Math.round(Number(limit) || 30)));
    const off = Math.max(0, Math.round(Number(offset) || 0));
    const rows = db
      .prepare(`SELECT * FROM sessions ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
      .all(...params, lim, off);
    const total = Number(totalRow?.cnt || 0);

    // Aggregate summaryBento over ALL matching requests (independent of limit/offset pagination!)
    const reqWhere = [`r.agent_type = 'main'`, `r.conversation_id IN (SELECT conversation_id FROM sessions ${whereSql})`];
    const reqParams = [...params];
    if (rangeStartMs !== null) {
      reqWhere.push('(r.ts_ms >= ? OR r.ts_ms IS NULL)');
      reqParams.push(rangeStartMs);
    }
    const aggRow = db
      .prepare(
        `SELECT
          COUNT(*) AS request_count,
          COALESCE(SUM(CASE WHEN r.input_tokens IS NOT NULL THEN r.input_tokens ELSE 0 END), 0) AS total_in,
          COALESCE(SUM(CASE WHEN r.cache_read_tokens IS NOT NULL THEN r.cache_read_tokens ELSE 0 END), 0) AS total_cache,
          COALESCE(SUM(CASE WHEN r.output_tokens IS NOT NULL THEN r.output_tokens ELSE 0 END), 0) AS total_out,
          COALESCE(SUM(CASE WHEN r.cache_read_tokens IS NOT NULL AND r.input_tokens IS NOT NULL AND (r.input_tokens + r.cache_read_tokens) > 0 THEN r.input_tokens ELSE 0 END), 0) AS known_in,
          COALESCE(SUM(CASE WHEN r.cache_read_tokens IS NOT NULL AND r.input_tokens IS NOT NULL AND (r.input_tokens + r.cache_read_tokens) > 0 THEN r.cache_read_tokens ELSE 0 END), 0) AS known_cache,
          COALESCE(SUM(CASE WHEN r.cache_read_tokens IS NOT NULL AND r.input_tokens IS NOT NULL THEN 1 ELSE 0 END), 0) AS cache_known_count,
          COALESCE(SUM(CASE WHEN r.cache_read_tokens IS NULL AND r.input_tokens IS NOT NULL THEN 1 ELSE 0 END), 0) AS cache_unknown_count,
          COALESCE(SUM(CASE WHEN r.is_zero_hit = 1 THEN 1 ELSE 0 END), 0) AS mid_zero_count,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'free' THEN 1 ELSE 0 END), 0) AS free_count,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'priced' AND r.estimated_cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS priced_count,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'unconfigured' OR r.pricing_status IS NULL THEN 1 ELSE 0 END), 0) AS unconfigured_count,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'priced' AND r.estimated_cost_usd IS NOT NULL THEN r.estimated_cost_usd ELSE 0 END), 0) AS priced_subtotal
        FROM requests r
        WHERE ${reqWhere.join(' AND ')}`
      )
      .get(...reqParams);

    const knownIn = Number(aggRow?.known_in || 0);
    const knownCache = Number(aggRow?.known_cache || 0);
    const pricing = rollupPricingState({
      unconfiguredCount: Number(aggRow?.unconfigured_count || 0),
      freeCount: Number(aggRow?.free_count || 0),
      pricedCount: Number(aggRow?.priced_count || 0),
      pricedSubtotal: Number(aggRow?.priced_subtotal || 0),
    });

    const totalInputTokens = Number(aggRow?.total_in || 0);
    const totalCacheReadTokens = Number(aggRow?.total_cache || 0);
    const totalOutputTokens = Number(aggRow?.total_out || 0);

    const summaryBento = {
      requestCount: Number(aggRow?.request_count || 0),
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalCacheReadTokens + totalOutputTokens,
      weightedCacheRate: knownIn + knownCache > 0 ? knownCache / (knownIn + knownCache) : null,
      midZeroHitCount: Number(aggRow?.mid_zero_count || 0),
      cacheKnownRequestCount: Number(aggRow?.cache_known_count || 0),
      cacheUnknownRequestCount: Number(aggRow?.cache_unknown_count || 0),
      ...pricing,
    };

    const reqWhereSql = reqWhere.join(' AND ');
    const modelBreakdownRows = db
      .prepare(
        `SELECT
          COALESCE(NULLIF(TRIM(r.model), ''), 'unknown') AS model,
          COUNT(*) AS request_count,
          COALESCE(SUM(CASE WHEN r.input_tokens IS NOT NULL THEN r.input_tokens ELSE 0 END), 0) AS input_tokens,
          COALESCE(SUM(CASE WHEN r.cache_read_tokens IS NOT NULL THEN r.cache_read_tokens ELSE 0 END), 0) AS cache_read_tokens,
          COALESCE(SUM(CASE WHEN r.output_tokens IS NOT NULL THEN r.output_tokens ELSE 0 END), 0) AS output_tokens,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'priced' AND r.estimated_cost_usd IS NOT NULL THEN r.estimated_cost_usd ELSE 0 END), 0) AS priced_subtotal_usd,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'priced' AND r.estimated_cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS priced_count,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'free' THEN 1 ELSE 0 END), 0) AS free_count,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'unconfigured' OR r.pricing_status IS NULL THEN 1 ELSE 0 END), 0) AS unconfigured_count
        FROM requests r
        WHERE ${reqWhereSql}
        GROUP BY COALESCE(NULLIF(TRIM(r.model), ''), 'unknown')
        ORDER BY priced_subtotal_usd DESC, request_count DESC`
      )
      .all(...reqParams);

    const topSessionRows = db
      .prepare(
        `SELECT
          r.conversation_id AS conversation_id,
          s.title AS title,
          s.last_model AS last_model,
          COUNT(*) AS request_count,
          COALESCE(SUM(CASE WHEN r.input_tokens IS NOT NULL THEN r.input_tokens ELSE 0 END), 0) AS input_tokens,
          COALESCE(SUM(CASE WHEN r.cache_read_tokens IS NOT NULL THEN r.cache_read_tokens ELSE 0 END), 0) AS cache_read_tokens,
          COALESCE(SUM(CASE WHEN r.output_tokens IS NOT NULL THEN r.output_tokens ELSE 0 END), 0) AS output_tokens,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'priced' AND r.estimated_cost_usd IS NOT NULL THEN r.estimated_cost_usd ELSE 0 END), 0) AS priced_subtotal_usd,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'priced' AND r.estimated_cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS priced_count,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'free' THEN 1 ELSE 0 END), 0) AS free_count,
          COALESCE(SUM(CASE WHEN r.pricing_status = 'unconfigured' OR r.pricing_status IS NULL THEN 1 ELSE 0 END), 0) AS unconfigured_count
        FROM requests r
        LEFT JOIN sessions s ON s.conversation_id = r.conversation_id
        WHERE ${reqWhereSql}
        GROUP BY r.conversation_id
        ORDER BY priced_subtotal_usd DESC, request_count DESC
        LIMIT 10`
      )
      .all(...reqParams);

    return { total, hasMore: off + rows.length < total, rows, summaryBento, modelBreakdownRows, topSessionRows };
  };

  const getRequests = (conversationId, { agentType = null } = {}) => {
    if (agentType === 'main' || agentType === 'sub') {
      return db
        .prepare('SELECT * FROM requests WHERE conversation_id = ? AND agent_type = ? ORDER BY step_index ASC')
        .all(conversationId, agentType);
    }
    return db
      .prepare('SELECT * FROM requests WHERE conversation_id = ? ORDER BY agent_type ASC, step_index ASC')
      .all(conversationId);
  };

  const getSubagentRequestsByRoot = (rootConversationId) =>
    db
      .prepare("SELECT * FROM requests WHERE root_conversation_id = ? AND agent_type = 'sub' ORDER BY conversation_id ASC, step_index ASC")
      .all(rootConversationId);

  const clearAll = () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM requests; DELETE FROM sessions; DELETE FROM sync_cursors;');
      db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('rebuilt_at_ms', ?)").run(String(Date.now()));
      db.exec('COMMIT');
      db.exec('VACUUM;');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  const getStats = () => {
    const sCount = db.prepare('SELECT COUNT(*) AS cnt FROM sessions').get();
    const rCount = db.prepare('SELECT COUNT(*) AS cnt FROM requests').get();
    const meta = db.prepare('SELECT key, value FROM schema_meta').all();
    return {
      dbFileName: path.basename(monitorDbFile),
      sessionCount: Number(sCount?.cnt || 0),
      requestCount: Number(rCount?.cnt || 0),
      recoveredFromCorrupt,
      migratedPrivacy,
      migratedPrivacyV2,
      migratedPrivacyV3,
      migratedPrivacyV4,
      privacySchemaRev: PRIVACY_SCHEMA_REV,
      backupCreated: Boolean(backupPath),
      meta: Object.fromEntries(meta.map((m) => [m.key, m.value])),
    };
  };

  const getMeta = (key) => {
    const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(String(key));
    return row ? row.value : null;
  };

  const setMeta = (key, value) => {
    db.prepare('INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)').run(String(key), String(value));
  };

  const getStalePricingSessionIds = (targetHash, limit = 20) =>
    db
      .prepare('SELECT conversation_id FROM sessions WHERE pricing_hash IS NULL OR pricing_hash != ? LIMIT ?')
      .all(String(targetHash || ''), Math.max(1, Math.min(500, Number(limit) || 20)))
      .map((r) => r.conversation_id);

  /**
   * Recompute pricing strictly from stored SQLite columns (model, input_tokens, cache_read_tokens, output_tokens).
   * Guarantees 0 bytes read from original transcript files (§10.3).
   */
  const recomputeSessionPricing = (conversationId, { modelPricingFn, pricingHash } = {}) => {
    if (!conversationId || typeof modelPricingFn !== 'function') return { recomputedRequests: 0 };
    const reqRows = db
      .prepare("SELECT call_uid, model, input_tokens, cache_read_tokens, output_tokens FROM requests WHERE conversation_id = ? AND agent_type = 'main'")
      .all(conversationId);
    const updateReq = db.prepare('UPDATE requests SET estimated_cost_usd = ?, pricing_status = ? WHERE call_uid = ?');
    let unconfiguredCount = 0;
    let freeCount = 0;
    let pricedCount = 0;
    let pricedSubtotal = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of reqRows) {
        const res = modelPricingFn({
          model: r.model,
          inputTokens: r.input_tokens,
          cacheReadTokens: r.cache_read_tokens,
          outputTokens: r.output_tokens,
        });
        const status = res?.status || 'unconfigured';
        const cost = status === 'priced' && Number.isFinite(Number(res?.costUsd)) ? Number(res.costUsd) : status === 'free' ? 0 : null;
        updateReq.run(cost, status, r.call_uid);
        if (status === 'free') freeCount++;
        else if (status === 'priced' && cost !== null) {
          pricedCount++;
          pricedSubtotal += cost;
        } else {
          unconfiguredCount++;
        }
      }
      const rolled = rollupPricingState({ unconfiguredCount, freeCount, pricedCount, pricedSubtotal });
      db.prepare(
        'UPDATE sessions SET total_cost_usd = ?, pricing_status = ?, priced_subtotal_usd = ?, priced_request_count = ?, pricing_hash = ? WHERE conversation_id = ?'
      ).run(
        rolled.totalCostUsd,
        rolled.pricingStatus,
        rolled.pricedSubtotalUsd,
        rolled.pricedRequestCount,
        String(pricingHash || ''),
        conversationId
      );
      db.exec('COMMIT');
      return { recomputedRequests: reqRows.length, pricingStatus: rolled.pricingStatus, totalCostUsd: rolled.totalCostUsd };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  const close = ({ truncate = false } = {}) => {
    try {
      db.exec(truncate ? 'PRAGMA wal_checkpoint(TRUNCATE);' : 'PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // ignore
    }
    try {
      db.close();
    } catch {
      // ignore
    }
  };

  return {
    db,
    dbFile: monitorDbFile,
    storageMode: isV2 ? 'v2' : 'v1',
    recoveredFromCorrupt,
    migratedPrivacy,
    migratedPrivacyV2,
    migratedPrivacyV3,
    migratedPrivacyV4,
    privacySchemaRev: PRIVACY_SCHEMA_REV,
    backupPath,
    getMeta,
    setMeta,
    getStalePricingSessionIds,
    recomputeSessionPricing,
    upsertSession,
    updateSessionAnnotation,
    upsertRequests,
    patchRequestNativeMetrics,
    computeSessionAggregate,
    upsertCursor,
    getSession,
    getCursor,
    getLastMainRequests,
    listSessions,
    getRequests,
    getSubagentRequestsByRoot,
    clearAll,
    getStats,
    close,
  };
}
