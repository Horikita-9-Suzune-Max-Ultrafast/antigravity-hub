import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDataPaths } from '../paths.mjs';
import { loadConfig } from '../config.mjs';
import { atomicWriteJsonObj, safeStatSig, withFileLockSync } from '../fs-utils.mjs';
import { extractPromptVariables } from './template.mjs';
import { DEFAULT_PROMPT_CATEGORIES, buildStarterPresets } from './seeds.mjs';

export const PROMPTS_STORE_VERSION = 1;
export const PROMPTS_EXPORT_FORMAT = 'antigravity-hub-prompts';
export const VALID_DEFAULT_ACTIONS = Object.freeze(['send', 'attach', 'copy']);
export const VALID_PRESET_ACTIONS = Object.freeze(['inherit', 'send', 'attach', 'copy']);
export const VALID_SORT_MODES = Object.freeze(['smart', 'recent', 'frequent', 'title']);
export const MAX_PRESETS = 500;
export const MAX_CATEGORIES = 40;
export const MAX_TITLE_LEN = 80;
export const MAX_CONTENT_LEN = 16_000;
export const MAX_CATEGORY_LEN = 24;

function cleanString(val, maxLen) {
  return String(val ?? '').replace(/\0/g, '').trim().slice(0, maxLen);
}

function cleanContent(val) {
  return String(val ?? '')
    .replace(/\0/g, '')
    .replace(/\r\n/g, '\n')
    .slice(0, MAX_CONTENT_LEN);
}

function cleanId(raw) {
  const s = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);
  return s || '';
}

function makePresetId() {
  return `prm_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function sanitizeIso(raw, fallback = null) {
  if (typeof raw === 'string' && raw.trim() && Number.isFinite(Date.parse(raw))) {
    return raw.trim().slice(0, 40);
  }
  return fallback;
}

function sanitizeCategories(rawCats, presets = []) {
  const seen = new Set();
  const out = [];
  const push = (val) => {
    const c = cleanString(val, MAX_CATEGORY_LEN);
    if (!c || seen.has(c) || out.length >= MAX_CATEGORIES) return;
    seen.add(c);
    out.push(c);
  };
  if (Array.isArray(rawCats) && rawCats.length > 0) {
    for (const c of rawCats) push(c);
  } else {
    for (const c of DEFAULT_PROMPT_CATEGORIES) push(c);
  }
  if (!seen.has(DEFAULT_PROMPT_CATEGORIES[0])) {
    out.unshift(DEFAULT_PROMPT_CATEGORIES[0]);
    seen.add(DEFAULT_PROMPT_CATEGORIES[0]);
  }
  for (const p of presets) {
    if (p?.category) push(p.category);
  }
  return out.slice(0, MAX_CATEGORIES);
}

function sanitizePresetRecord(raw, nowIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = cleanString(raw.title, MAX_TITLE_LEN);
  const content = cleanContent(raw.content);
  if (!title || !content.trim()) return null;
  const id = cleanId(raw.id) || makePresetId();
  const category = cleanString(raw.category, MAX_CATEGORY_LEN) || DEFAULT_PROMPT_CATEGORIES[0];
  const action = VALID_PRESET_ACTIONS.includes(raw.action) ? raw.action : 'inherit';
  const useCount = Math.max(0, Math.min(1_000_000, Math.round(Number(raw.useCount) || 0)));
  const createdAt = sanitizeIso(raw.createdAt, nowIso);
  const updatedAt = sanitizeIso(raw.updatedAt, createdAt);
  const lastUsedAt = sanitizeIso(raw.lastUsedAt, null);
  return {
    id,
    title,
    content,
    category,
    pinned: Boolean(raw.pinned),
    action,
    isStarter: Boolean(raw.isStarter),
    useCount,
    lastUsedAt,
    createdAt,
    updatedAt,
  };
}

export function sanitizePromptsStore(raw, options = {}) {
  const nowIso = new Date().toISOString();
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const defaultAction = VALID_DEFAULT_ACTIONS.includes(obj.defaultAction) ? obj.defaultAction : 'send';
  const sortBy = VALID_SORT_MODES.includes(obj.sortBy) ? obj.sortBy : 'smart';
  const seeded = obj.seeded === undefined ? true : Boolean(obj.seeded);
  const revision = Math.max(1, Math.round(Number(obj.revision) || 1));

  const seenIds = new Set();
  const presets = [];
  if (Array.isArray(obj.presets)) {
    for (const item of obj.presets) {
      if (presets.length >= MAX_PRESETS) break;
      const clean = sanitizePresetRecord(item, nowIso);
      if (!clean) continue;
      if (seenIds.has(clean.id)) {
        clean.id = makePresetId();
      }
      seenIds.add(clean.id);
      presets.push(clean);
    }
  }

  const categories = sanitizeCategories(obj.categories, presets);
  return {
    version: PROMPTS_STORE_VERSION,
    revision,
    seeded,
    defaultAction,
    sortBy,
    categories,
    presets,
  };
}

export function sortPresets(presets, sortBy = 'smart') {
  const mode = VALID_SORT_MODES.includes(sortBy) ? sortBy : 'smart';
  const list = [...presets];
  list.sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) {
      return a.pinned ? -1 : 1;
    }
    if (mode === 'title') {
      return a.title.localeCompare(b.title, 'zh-Hans-CN', { sensitivity: 'base' });
    }
    if (mode === 'recent') {
      const ta = Date.parse(a.lastUsedAt || '') || 0;
      const tb = Date.parse(b.lastUsedAt || '') || 0;
      if (ta !== tb) return tb - ta;
      return (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
    }
    if (mode === 'frequent') {
      const ca = Number(a.useCount) || 0;
      const cb = Number(b.useCount) || 0;
      if (ca !== cb) return cb - ca;
      return (Date.parse(b.lastUsedAt || '') || 0) - (Date.parse(a.lastUsedAt || '') || 0);
    }
    // smart: pinned first, then usage count, then recent usage, then updated time
    const ca = Number(a.useCount) || 0;
    const cb = Number(b.useCount) || 0;
    if (ca !== cb) return cb - ca;
    const ta = Date.parse(a.lastUsedAt || '') || 0;
    const tb = Date.parse(b.lastUsedAt || '') || 0;
    if (ta !== tb) return tb - ta;
    return (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
  });
  return list;
}

function getPromptsFilePath(options = {}) {
  return path.resolve(getDataPaths(options).promptsFile);
}

function createInitialStore(options = {}) {
  const lang = options.lang || loadConfig(options)?.uiLanguage || 'zh-CN';
  const nowIso = new Date().toISOString();
  const presets = buildStarterPresets(lang, nowIso);
  return {
    version: PROMPTS_STORE_VERSION,
    seeded: true,
    defaultAction: 'send',
    sortBy: 'smart',
    categories: [...DEFAULT_PROMPT_CATEGORIES],
    presets,
  };
}

function readRawStoreUnlocked(filePath, options = {}) {
  if (!fs.existsSync(filePath)) {
    const initial = createInitialStore(options);
    try {
      atomicWriteJsonObj(filePath, initial);
    } catch {
      // Fail-open if directory is temporarily read-only
    }
    return initial;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return sanitizePromptsStore(parsed, options);
  } catch {
    return sanitizePromptsStore(
      { version: PROMPTS_STORE_VERSION, seeded: true, categories: [...DEFAULT_PROMPT_CATEGORIES], presets: [] },
      options
    );
  }
}

export function loadPromptsStore(options = {}) {
  const filePath = getPromptsFilePath(options);
  if (!fs.existsSync(filePath)) {
    return withFileLockSync(filePath, () => readRawStoreUnlocked(filePath, options));
  }
  return readRawStoreUnlocked(filePath, options);
}

function mutatePromptsStore(mutator, options = {}) {
  const filePath = getPromptsFilePath(options);
  return withFileLockSync(filePath, () => {
    const current = readRawStoreUnlocked(filePath, options);
    const result = mutator(current);
    const candidate = result?.store || current;
    candidate.revision = (Number(current.revision) || 1) + 1;
    const next = sanitizePromptsStore(candidate, options);
    atomicWriteJsonObj(filePath, next);
    return {
      store: next,
      extra: result?.extra || {},
    };
  });
}

function computeStoreRev(filePath, store) {
  const sig = safeStatSig(filePath);
  const revNum = Number(store?.revision) || 1;
  return `${revNum}:${sig}:${store.presets.length}`;
}

export function formatPromptsPayload(store, options = {}) {
  const filePath = getPromptsFilePath(options);
  const sorted = sortPresets(store.presets, store.sortBy);
  const presets = sorted.map((p) => ({
    ...p,
    variables: extractPromptVariables(p.content),
  }));
  const starterCount = presets.filter((p) => p.isStarter).length;
  return {
    rev: computeStoreRev(filePath, store),
    version: store.version,
    defaultAction: store.defaultAction,
    sortBy: store.sortBy,
    categories: store.categories,
    presets,
    totalCount: presets.length,
    pinnedCount: presets.filter((p) => p.pinned).length,
    starterCount,
    uiLanguage: loadConfig(options)?.uiLanguage || 'zh-CN',
  };
}

export function listPromptsState(options = {}) {
  const filePath = getPromptsFilePath(options);
  const store = loadPromptsStore(options);
  const rev = computeStoreRev(filePath, store);
  if (options.lastRev && options.lastRev === rev) {
    return { unchanged: true, rev };
  }
  return formatPromptsPayload(store, options);
}

export function upsertPrompt(input = {}, options = {}) {
  const title = cleanString(input.title, MAX_TITLE_LEN);
  const content = cleanContent(input.content);
  if (!title) throw new Error('Preset title is required');
  if (!content.trim()) throw new Error('Preset content is required');

  const reqId = cleanId(input.id);
  const category = cleanString(input.category, MAX_CATEGORY_LEN) || DEFAULT_PROMPT_CATEGORIES[0];
  const action = VALID_PRESET_ACTIONS.includes(input.action) ? input.action : 'inherit';
  const pinned = input.pinned === undefined ? undefined : Boolean(input.pinned);
  const nowIso = new Date().toISOString();

  const { store, extra } = mutatePromptsStore((cur) => {
    const idx = reqId ? cur.presets.findIndex((p) => p.id === reqId) : -1;
    let saved;
    if (idx >= 0) {
      const prev = cur.presets[idx];
      saved = {
        ...prev,
        title,
        content,
        category,
        action,
        pinned: pinned === undefined ? prev.pinned : pinned,
        isStarter: false, // Once user edits a starter preset, preserve it as user-authored
        updatedAt: nowIso,
      };
      cur.presets[idx] = saved;
    } else {
      if (cur.presets.length >= MAX_PRESETS) {
        throw new Error(`Maximum preset limit reached (${MAX_PRESETS})`);
      }
      saved = {
        id: reqId || makePresetId(),
        title,
        content,
        category,
        pinned: Boolean(pinned),
        action,
        isStarter: false,
        useCount: 0,
        lastUsedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      cur.presets.unshift(saved);
    }
    if (!cur.categories.includes(category) && cur.categories.length < MAX_CATEGORIES) {
      cur.categories.push(category);
    }
    return { store: cur, extra: { savedId: saved.id, created: idx < 0 } };
  }, options);

  const payload = formatPromptsPayload(store, options);
  return {
    ...payload,
    saved: payload.presets.find((p) => p.id === extra.savedId) || null,
    created: extra.created,
  };
}

export function deletePrompt(id, options = {}) {
  const targetId = cleanId(id);
  if (!targetId) throw new Error('Preset id is required');
  const { store, extra } = mutatePromptsStore((cur) => {
    const before = cur.presets.length;
    cur.presets = cur.presets.filter((p) => p.id !== targetId);
    return { store: cur, extra: { deleted: cur.presets.length < before } };
  }, options);
  return {
    ...formatPromptsPayload(store, options),
    deleted: extra.deleted,
    deletedId: targetId,
  };
}

export function togglePinPrompt(id, pinnedOverride, options = {}) {
  const targetId = cleanId(id);
  if (!targetId) throw new Error('Preset id is required');
  const { store, extra } = mutatePromptsStore((cur) => {
    const item = cur.presets.find((p) => p.id === targetId);
    if (!item) throw new Error(`Preset not found: ${targetId}`);
    item.pinned = pinnedOverride === undefined ? !item.pinned : Boolean(pinnedOverride);
    item.updatedAt = new Date().toISOString();
    return { store: cur, extra: { pinned: item.pinned } };
  }, options);
  return {
    ...formatPromptsPayload(store, options),
    id: targetId,
    pinned: extra.pinned,
  };
}

export function recordPromptUse(id, options = {}) {
  const targetId = cleanId(id);
  if (!targetId) throw new Error('Preset id is required');
  const { store, extra } = mutatePromptsStore((cur) => {
    const item = cur.presets.find((p) => p.id === targetId);
    if (!item) return { store: cur, extra: { found: false } };
    item.useCount = Math.min(1_000_000, (Number(item.useCount) || 0) + 1);
    item.lastUsedAt = new Date().toISOString();
    return { store: cur, extra: { found: true, useCount: item.useCount } };
  }, options);
  return {
    ...formatPromptsPayload(store, options),
    id: targetId,
    found: extra.found,
    useCount: extra.useCount ?? 0,
  };
}

export function updatePromptPrefs(patch = {}, options = {}) {
  const { store } = mutatePromptsStore((cur) => {
    if (patch.defaultAction && VALID_DEFAULT_ACTIONS.includes(patch.defaultAction)) {
      cur.defaultAction = patch.defaultAction;
    }
    if (patch.sortBy && VALID_SORT_MODES.includes(patch.sortBy)) {
      cur.sortBy = patch.sortBy;
    }
    if (typeof patch.addCategory === 'string') {
      const cat = cleanString(patch.addCategory, MAX_CATEGORY_LEN);
      if (cat && !cur.categories.includes(cat) && cur.categories.length < MAX_CATEGORIES) {
        cur.categories.push(cat);
      }
    }
    if (typeof patch.removeCategory === 'string') {
      const cat = cleanString(patch.removeCategory, MAX_CATEGORY_LEN);
      const fallbackCat = DEFAULT_PROMPT_CATEGORIES[0];
      if (cat && cat !== fallbackCat) {
        cur.categories = cur.categories.filter((c) => c !== cat);
        for (const p of cur.presets) {
          if (p.category === cat) p.category = fallbackCat;
        }
      }
    }
    if (Array.isArray(patch.categories)) {
      cur.categories = sanitizeCategories(patch.categories, cur.presets);
    }
    return { store: cur };
  }, options);
  return formatPromptsPayload(store, options);
}

export function exportPromptsBundle(options = {}) {
  const store = loadPromptsStore(options);
  return {
    format: PROMPTS_EXPORT_FORMAT,
    version: PROMPTS_STORE_VERSION,
    exportedAt: new Date().toISOString(),
    defaultAction: store.defaultAction,
    sortBy: store.sortBy,
    categories: store.categories,
    presets: store.presets.map((p) => ({
      id: p.id,
      title: p.title,
      content: p.content,
      category: p.category,
      pinned: p.pinned,
      action: p.action,
      isStarter: p.isStarter,
      useCount: p.useCount,
      lastUsedAt: p.lastUsedAt,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    })),
  };
}

function parseLooseJsonPayload(raw) {
  const txt = String(raw ?? '').trim();
  if (!txt) throw new Error('Invalid JSON payload');
  try {
    return JSON.parse(txt);
  } catch {
    /* try fenced code block or outermost object/array */
  }
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(txt)) !== null) {
    try {
      return JSON.parse(m[1].trim());
    } catch {
      /* keep scanning */
    }
  }
  const firstObj = txt.indexOf('{');
  const lastObj = txt.lastIndexOf('}');
  if (firstObj !== -1 && lastObj > firstObj) {
    try {
      return JSON.parse(txt.slice(firstObj, lastObj + 1));
    } catch {
      /* try array below */
    }
  }
  const firstArr = txt.indexOf('[');
  const lastArr = txt.lastIndexOf(']');
  if (firstArr !== -1 && lastArr > firstArr) {
    try {
      return JSON.parse(txt.slice(firstArr, lastArr + 1));
    } catch {
      /* fall through */
    }
  }
  throw new Error('Invalid JSON payload');
}

export function importPromptsBundle(rawPayload, mode = 'merge', options = {}) {
  const importMode = mode === 'replace' ? 'replace' : 'merge';
  let parsed = rawPayload;
  if (typeof rawPayload === 'string') {
    parsed = parseLooseJsonPayload(rawPayload);
  }
  const incomingPresetsRaw = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.presets)
      ? parsed.presets
      : parsed && typeof parsed === 'object' && typeof parsed.title === 'string' && typeof parsed.content === 'string'
        ? [parsed]
        : null;
  if (!incomingPresetsRaw) {
    throw new Error('Import payload must contain a preset object or presets array');
  }

  const nowIso = new Date().toISOString();
  const incomingValid = [];
  for (const item of incomingPresetsRaw) {
    if (incomingValid.length >= MAX_PRESETS) break;
    const clean = sanitizePresetRecord(item, nowIso);
    if (clean) incomingValid.push(clean);
  }
  if (incomingValid.length === 0 && importMode === 'merge') {
    throw new Error('No valid presets found in import payload');
  }

  const { store, extra } = mutatePromptsStore((cur) => {
    let added = 0;
    let skipped = 0;
    if (importMode === 'replace') {
      cur.presets = incomingValid;
      cur.categories = sanitizeCategories(parsed?.categories, incomingValid);
      if (parsed?.defaultAction && VALID_DEFAULT_ACTIONS.includes(parsed.defaultAction)) {
        cur.defaultAction = parsed.defaultAction;
      }
      if (parsed?.sortBy && VALID_SORT_MODES.includes(parsed.sortBy)) {
        cur.sortBy = parsed.sortBy;
      }
      cur.seeded = true;
      added = incomingValid.length;
    } else {
      const existingIds = new Set(cur.presets.map((p) => p.id));
      const existingFingerprints = new Set(cur.presets.map((p) => `${p.title}\u0000${p.content}`));
      for (const item of incomingValid) {
        if (cur.presets.length >= MAX_PRESETS) {
          skipped++;
          continue;
        }
        const fp = `${item.title}\u0000${item.content}`;
        if (existingFingerprints.has(fp)) {
          skipped++;
          continue;
        }
        const candidate = { ...item };
        if (existingIds.has(candidate.id)) {
          candidate.id = makePresetId();
        }
        existingIds.add(candidate.id);
        existingFingerprints.add(fp);
        cur.presets.push(candidate);
        added++;
      }
      if (Array.isArray(parsed?.categories)) {
        cur.categories = sanitizeCategories([...cur.categories, ...parsed.categories], cur.presets);
      } else {
        cur.categories = sanitizeCategories(cur.categories, cur.presets);
      }
    }
    return { store: cur, extra: { mode: importMode, added, skipped } };
  }, options);

  return {
    ...formatPromptsPayload(store, options),
    importResult: extra,
  };
}

export function clearStarterPrompts(options = {}) {
  const { store, extra } = mutatePromptsStore((cur) => {
    const before = cur.presets.length;
    cur.presets = cur.presets.filter((p) => !p.isStarter);
    cur.seeded = true;
    return { store: cur, extra: { removed: before - cur.presets.length } };
  }, options);
  return {
    ...formatPromptsPayload(store, options),
    removed: extra.removed,
  };
}

export function resetStarterPrompts(options = {}) {
  const lang = options.lang || loadConfig(options)?.uiLanguage || 'zh-CN';
  const nowIso = new Date().toISOString();
  const starters = buildStarterPresets(lang, nowIso);
  const { store, extra } = mutatePromptsStore((cur) => {
    const existingIds = new Set(cur.presets.map((p) => p.id));
    let restored = 0;
    for (const s of starters) {
      if (existingIds.has(s.id)) continue;
      if (cur.presets.length >= MAX_PRESETS) break;
      cur.presets.push(s);
      existingIds.add(s.id);
      restored++;
    }
    cur.categories = sanitizeCategories([...DEFAULT_PROMPT_CATEGORIES, ...cur.categories], cur.presets);
    cur.seeded = true;
    return { store: cur, extra: { restored } };
  }, options);
  return {
    ...formatPromptsPayload(store, options),
    restored: extra.restored,
  };
}
