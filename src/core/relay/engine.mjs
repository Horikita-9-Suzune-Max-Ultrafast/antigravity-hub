/**
 * Antigravity Hub — Built-in Cross-Session Auto-Relay Engine (Experimental, Off by Default).
 *
 * Pure Node.js 24 ESM, zero external dependencies, strict program/data separation:
 * - Config & chain ledger live in <dataDir>/relay/{config.json, chains.json}.
 * - Detects external global ~/.gemini/config/hooks.json `context-auto-handoff` to prevent double-firing.
 * - Includes model-switch emergency grace fix so switching to a smaller-window model still allows
 *   writing a valid checkpoint before any hard circuit-breaker termination.
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getConfigRoot, getDataPaths } from '../paths.mjs';
import { effectivePolicyFor, inject } from './policy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const RELAY_LAUNCHER_PATH = path.resolve(__dirname, '..', '..', 'adapters', 'antigravity', 'relay-launcher.mjs');

const STATE_REL_PATH = path.join('scratch', '.context_handoff_state.json');
const CHECKPOINT_REL_PATH = path.join('scratch', 'context-handoff-checkpoint.md');
const TAIL_BYTES_PRIMARY = 512 * 1024;
const TAIL_BYTES_FALLBACK = 2 * 1024 * 1024;
const MAX_CHAIN_ENTRIES = 120;
const MIN_GRACE_INVOCATIONS = 2;
const CORRUPT_LOCK_GRACE_MS = 2_000;
const RELAY_TAG_RE = /\[CONTEXT_RELAY\s+chain=([a-zA-Z0-9_-]+)\s+hop=(\d+)\/(\d+)\]/;
const VALID_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{5,127}$/;
const PLACEHOLDER_CONV_IDS = new Set([
  'unknown',
  'undefined',
  'placeholder',
  'example',
  'child-id',
  'new-id',
  'session-id',
  'conversation-id',
]);
const TRUSTED_TOOL_RESULT_TYPES = new Set([
  'TOOL_RESULT',
  'COMMAND_OUTPUT',
  'TOOL_OUTPUT',
  'FUNCTION_RESPONSE',
  'RUN_COMMAND_RESULT',
]);

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  const dur = Math.max(1, Math.round(Number(ms) || 1));
  Atomics.wait(SLEEP_ARRAY, 0, 0, dur);
}

export const DEFAULT_RELAY_CONFIG = Object.freeze({
  enabled: false,
  allowExternalHookOverride: false,
  softThresholdPct: 72,
  hardThresholdPct: 84,
  emergencyTerminatePct: 91,
  graceInvocations: 4,
  maxHops: 5,
  excludeSubagents: true,
  language: 'zh-CN',
  modelThresholdOverrides: {},
  modelContextLimits: {
    'gemini-4-neon': 512000,
    'gemini-4-hydrogen': 512000,
    'gemini-4-carbon': 512000,
    'gemini-helium': 512000,
    'gemini-4-pro': 512000,
    'gemini-4-flash': 512000,
    'gemini-4-argon': 512000,
    'gemini-4': 512000,
    'gemini-3': 512000,
    'gemini-2.5': 512000,
    gemini: 512000,
    'claude-opus-5-5': 512000,
    'claude-opus-5': 512000,
    'claude-opus-5.5': 512000,
    'claude-opus': 200000,
    'claude-sonnet': 200000,
    claude: 200000,
    'gpt-5': 400000,
    'gpt-4': 128000,
    default: 512000,
  },
});

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function strictBool(val, fallback = false) {
  if (val === true) return true;
  if (val === false) return false;
  return fallback === true;
}

export function quotePowerShellArg(value) {
  const clean = String(value ?? '').replace(/[\r\n\0]/g, '');
  return `'${clean.replace(/'/g, "''")}'`;
}

export function isValidChildConversationId(id, parentConversationId = '') {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed || !VALID_CONV_ID_RE.test(trimmed)) return false;
  if (PLACEHOLDER_CONV_IDS.has(trimmed.toLowerCase())) return false;
  if (parentConversationId && trimmed === String(parentConversationId).trim()) return false;
  return true;
}

export function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function resolveRelayPaths(options = {}) {
  const dp = getDataPaths(options);
  return {
    relayDir: dp.relayDir,
    configPath: options.configPath || process.env.ANTIGRAVITY_HUB_RELAY_CONFIG || dp.relayConfigFile,
    chainsPath: options.chainsPath || process.env.ANTIGRAVITY_HUB_RELAY_CHAINS || dp.relayChainsFile,
  };
}

export function normalizeRelayConfig(parsed = {}, base = DEFAULT_RELAY_CONFIG) {
  const src = parsed && typeof parsed === 'object' ? parsed : {};
  const soft = clampNumber(src.softThresholdPct, 40, 90, base.softThresholdPct);
  const hard = clampNumber(src.hardThresholdPct, Math.max(soft + 4, 50), 95, Math.max(soft + 4, base.hardThresholdPct));
  const emergency = clampNumber(
    src.emergencyTerminatePct,
    Math.max(hard + 2, 60),
    98,
    Math.max(hard + 2, base.emergencyTerminatePct)
  );
  const lang = src.language === 'en-US' || src.language === 'en' ? 'en-US' : 'zh-CN';
  const overrides = {};
  if (src.modelThresholdOverrides && typeof src.modelThresholdOverrides === 'object' && !Array.isArray(src.modelThresholdOverrides)) {
    for (const [k, v] of Object.entries(src.modelThresholdOverrides)) {
      if (!k || !v || typeof v !== 'object') continue;
      const oSoft = Number(v.softThresholdPct);
      const oHard = Number(v.hardThresholdPct);
      const oEmerg = Number(v.emergencyTerminatePct);
      if (
        [oSoft, oHard, oEmerg].every(Number.isInteger) &&
        oSoft >= 40 && oSoft <= 90 &&
        oHard >= Math.max(oSoft + 4, 50) && oHard <= 95 &&
        oEmerg >= Math.max(oHard + 2, 60) && oEmerg <= 98
      ) {
        overrides[String(k).trim().toLowerCase()] = {
          softThresholdPct: oSoft,
          hardThresholdPct: oHard,
          emergencyTerminatePct: oEmerg,
        };
      }
    }
  }
  const mergedLimits = {
    ...DEFAULT_RELAY_CONFIG.modelContextLimits,
    ...(base.modelContextLimits || {}),
    ...(src.modelContextLimits && typeof src.modelContextLimits === 'object' ? src.modelContextLimits : {}),
  };
  return {
    enabled: strictBool(src.enabled, base.enabled === true),
    allowExternalHookOverride: strictBool(src.allowExternalHookOverride, base.allowExternalHookOverride === true),
    softThresholdPct: soft,
    hardThresholdPct: hard,
    emergencyTerminatePct: emergency,
    graceInvocations: clampNumber(src.graceInvocations, MIN_GRACE_INVOCATIONS, 10, base.graceInvocations),
    maxHops: clampNumber(src.maxHops, 1, 20, base.maxHops),
    excludeSubagents: strictBool(src.excludeSubagents, base.excludeSubagents !== false),
    language: lang,
    modelThresholdOverrides: overrides,
    modelContextLimits: mergedLimits,
  };
}

export function loadRelayConfig(options = {}) {
  const { configPath } = resolveRelayPaths(options);
  const parsed = readJsonSafe(configPath);
  if (!parsed) {
    return { ...DEFAULT_RELAY_CONFIG, modelThresholdOverrides: {}, modelContextLimits: { ...DEFAULT_RELAY_CONFIG.modelContextLimits } };
  }
  return normalizeRelayConfig(parsed, DEFAULT_RELAY_CONFIG);
}

export function saveRelayConfig(patch = {}, options = {}) {
  const { configPath } = resolveRelayPaths(options);
  const current = loadRelayConfig(options);
  const next = normalizeRelayConfig({ ...current, ...(patch || {}) }, current);
  writeJsonAtomic(configPath, next);
  return next;
}

/**
 * Read-only scan of ~/.gemini/config/hooks.json to detect an external personal context-auto-handoff hook.
 * Never mutates global hooks.json.
 */
export function detectExternalRelayHook(options = {}) {
  const cfgRoot = getConfigRoot(options);
  const externalHooksFile = path.join(cfgRoot, 'hooks.json');
  const parsed = readJsonSafe(externalHooksFile);
  if (!parsed || typeof parsed !== 'object') {
    return { externalDetected: false, externalHooksFile, externalHookNames: [] };
  }
  const matchedNames = [];
  for (const [key, val] of Object.entries(parsed)) {
    const keyLower = String(key).toLowerCase();
    const serialized = JSON.stringify(val || '').toLowerCase();
    if (
      keyLower.includes('context-auto-handoff') ||
      keyLower.includes('context-handoff') ||
      serialized.includes('context-auto-handoff.mjs')
    ) {
      matchedNames.push(key);
    }
  }
  return {
    externalDetected: matchedNames.length > 0,
    externalHooksFile,
    externalHookNames: matchedNames,
  };
}

function thresholdsForModel(model, config) {
  const normalized = String(model || '').trim().toLowerCase();
  const overrides = config.modelThresholdOverrides;
  if (normalized && overrides && typeof overrides === 'object') {
    let bestKey = '';
    let bestVal = null;
    for (const [k, v] of Object.entries(overrides)) {
      if ((normalized === k || normalized.startsWith(k)) && k.length > bestKey.length) {
        bestKey = k;
        bestVal = v;
      }
    }
    if (bestVal) return bestVal;
  }
  return config;
}

export function resolveModelContextLimit(modelName, modelLimits = DEFAULT_RELAY_CONFIG.modelContextLimits) {
  const normalized = String(modelName || '').trim().toLowerCase();
  const map = modelLimits && typeof modelLimits === 'object' ? modelLimits : DEFAULT_RELAY_CONFIG.modelContextLimits;
  if (normalized) {
    let bestKey = '';
    let bestVal = 0;
    for (const [key, rawLimit] of Object.entries(map)) {
      if (key === 'default') continue;
      const k = key.toLowerCase();
      const limit = Number(rawLimit);
      if (!Number.isFinite(limit) || limit <= 0) continue;
      if ((normalized === k || normalized.startsWith(k)) && k.length > bestKey.length) {
        bestKey = k;
        bestVal = limit;
      }
    }
    if (bestVal > 0) return bestVal;
  }
  const def = Number(map.default);
  return Number.isFinite(def) && def > 0 ? def : DEFAULT_RELAY_CONFIG.modelContextLimits.default;
}

export function readTailUtf8(filePath, maxBytes) {
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) return fs.readFileSync(filePath, 'utf8');
  const fd = fs.openSync(filePath, 'r');
  try {
    const start = Math.max(0, stat.size - maxBytes);
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    const firstNewline = text.indexOf('\n');
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

export function readHeadUtf8(filePath, maxBytes = 64 * 1024) {
  const stat = fs.statSync(filePath);
  const len = Math.min(stat.size, maxBytes);
  if (len <= 0) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function extractLatestUsage(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  for (const maxBytes of [TAIL_BYTES_PRIMARY, TAIL_BYTES_FALLBACK]) {
    try {
      const tail = readTailUtf8(transcriptPath, maxBytes);
      const lines = tail.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry?.type !== 'PLANNER_RESPONSE') continue;
        const input = Number(entry.input_tokens ?? entry.usage?.input_tokens ?? 0);
        const cacheRead = Number(entry.cache_read_tokens ?? entry.usage?.cache_read_tokens ?? 0);
        const output = Number(entry.output_tokens ?? entry.usage?.output_tokens ?? 0);
        const contextTokens = input + cacheRead;
        if (contextTokens <= 0) continue;
        return {
          stepIndex: Number(entry.step_index ?? 0),
          model: String(entry.model || ''),
          inputTokens: input,
          cacheReadTokens: cacheRead,
          outputTokens: output,
          contextTokens,
          createdAt: entry.created_at || '',
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function parseRelayTagFromTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const head = readHeadUtf8(transcriptPath, 64 * 1024);
    const m = head.match(RELAY_TAG_RE);
    if (!m) return null;
    return { chainId: m[1], hop: Number(m[2]), maxHops: Number(m[3]) };
  } catch {
    return null;
  }
}

function getArtifactDirFromTranscript(transcriptPath) {
  if (!transcriptPath) return '';
  const normalized = path.resolve(transcriptPath);
  const marker = `${path.sep}.system_generated${path.sep}`;
  const idx = normalized.indexOf(marker);
  if (idx > 0) return normalized.slice(0, idx);
  return path.dirname(normalized);
}

function getStatePath(artifactDir) {
  return path.join(artifactDir, STATE_REL_PATH);
}

function getDefaultCheckpointPath(artifactDir) {
  return path.join(artifactDir, CHECKPOINT_REL_PATH);
}

function finiteNonNegInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function finitePosInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
}

/**
 * Conservative chain info recovery across chains.json, transcript head tag, and local state.
 * If chains.json is missing/trimmed while state already recorded currentHop or hopLimitReached=true,
 * never silently resets hop back to 0 -> 1.
 */
export function lookupChainInfo(conversationId, transcriptPath, chainsPath, config, state = null) {
  const chains = readJsonSafe(chainsPath);
  const byConv = chains?.byConversation && typeof chains.byConversation === 'object' ? chains.byConversation : {};
  const rec = conversationId && byConv[conversationId] && typeof byConv[conversationId] === 'object' ? byConv[conversationId] : null;
  const tag = parseRelayTagFromTranscript(transcriptPath);
  const st = state && typeof state === 'object' ? state : null;

  const hopCandidates = [];
  if (rec) {
    const h = finiteNonNegInt(rec.hop);
    if (h !== null) hopCandidates.push(h);
  }
  if (tag) {
    const h = finiteNonNegInt(tag.hop);
    if (h !== null) hopCandidates.push(h);
  }
  if (st) {
    const h = finiteNonNegInt(st.currentHop ?? st.hop);
    if (h !== null) hopCandidates.push(h);
  }

  const maxHopsCandidates = [finitePosInt(config?.maxHops) ?? DEFAULT_RELAY_CONFIG.maxHops];
  if (rec) {
    const mh = finitePosInt(rec.maxHops);
    if (mh !== null) maxHopsCandidates.push(mh);
  }
  if (tag) {
    const mh = finitePosInt(tag.maxHops);
    if (mh !== null) maxHopsCandidates.push(mh);
  }
  if (st) {
    const mh = finitePosInt(st.maxHops);
    if (mh !== null) maxHopsCandidates.push(mh);
  }

  const effectiveMaxHops = Math.min(...maxHopsCandidates);
  let hop = hopCandidates.length > 0 ? Math.max(...hopCandidates) : 0;
  const hopLimitReached = st?.hopLimitReached === true || hop >= effectiveMaxHops;
  if (st?.hopLimitReached === true && hop < effectiveMaxHops) {
    // Conservative recovery: state explicitly recorded hopLimitReached=true even if chain ledger is missing
    hop = effectiveMaxHops;
  }

  const chainId =
    (rec?.chainId && String(rec.chainId)) ||
    (tag?.chainId && String(tag.chainId)) ||
    (st?.chainId && String(st.chainId)) ||
    (conversationId ? String(conversationId).slice(0, 8) : crypto.randomBytes(4).toString('hex'));

  return {
    chainId,
    hop,
    maxHops: effectiveMaxHops,
    hopLimitReached,
    parentConversationId: rec?.parentConversationId || st?.parentConversationId || null,
    singleAgentOnly: Boolean(rec?.singleAgentOnly || st?.singleAgentOnly),
    planning: Boolean(rec?.planning || st?.planning),
  };
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryAcquireFileLockOnce(lockPath, ownerPayload) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify(ownerPayload), 'utf8');
    fs.closeSync(fd);
    fd = null;
    return { acquired: true, existing: null };
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }
    if (err?.code !== 'EEXIST') throw err;
  }

  // Lock already exists — inspect ownership & liveness without EVER evicting a live PID.
  const existing = readJsonSafe(lockPath);
  if (existing && isPidAlive(existing.pid)) {
    return { acquired: false, existing };
  }

  // If lock file is empty/corrupt (could be mid-write by another process), wait briefly before treating as stale.
  if (!existing) {
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs < CORRUPT_LOCK_GRACE_MS) {
        return { acquired: false, existing: { pid: null, kind: 'initializing', at: st.mtimeMs } };
      }
    } catch {
      // Lock vanished between EEXIST and stat; caller can retry.
      return { acquired: false, existing: null, vanished: true };
    }
  }

  // The SQLite mutex serializes stale marker recovery with new owners.
  const tombstone = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, tombstone);
    try { fs.unlinkSync(tombstone); } catch {}
  } catch {
    // Another contender won recovery or lock disappeared.
  }
  return { acquired: false, existing: null, recoveredStale: true };
}

function releaseFileLockIfOwned(lockPath, ownerToken) {
  try {
    const cur = readJsonSafe(lockPath);
    if (cur && cur.ownerToken === ownerToken && Number(cur.pid) === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // ignore release errors
  }
}

// SQLite releases the exclusive lock on process death. Keep its file in place:
// removing it would let another process lock a different file at the same path.
const heldMutexes = new Set();
function acquireRelayLock(lockPath, { kind = 'relay', waitMs = 5000, retryIntervalMs = 20 }) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const key = path.resolve(lockPath);
  const mutex = process.platform === 'win32' ? key.toLowerCase() : key;
  const busy = () => Object.assign(new Error('Another relay operation is currently in progress: ' + kind),
    { code: 'RELAY_LOCK_HELD' });
  if (heldMutexes.has(mutex)) throw busy();
  heldMutexes.add(mutex);
  let db;
  const close = () => {
    try { db?.close(); } finally { heldMutexes.delete(mutex); }
  };
  try {
    const deadline = Date.now() + waitMs;
    const ownerToken = crypto.randomBytes(12).toString('hex');
    db = new DatabaseSync(lockPath + '.mutex', { timeout: waitMs });
    for (;;) {
      db.exec('BEGIN EXCLUSIVE');
      // Inspect and recover legacy PID markers only while holding the kernel lock.
      for (let i = 0; i < 5; i++) {
        const now = Date.now();
        const result = tryAcquireFileLockOnce(lockPath, { pid: process.pid, ownerToken, kind, at: now, heartbeatAt: now });
        if (result.acquired) {
          return () => {
            try { releaseFileLockIfOwned(lockPath, ownerToken); } finally { close(); }
          };
        }
        if (!result.recoveredStale && !result.vanished) break;
      }
      db.exec('ROLLBACK');
      if (Date.now() >= deadline) throw busy();
      sleepSync(Math.min(retryIntervalMs, Math.max(1, deadline - Date.now())));
    }
  } catch (err) {
    close();
    if (err.errcode === 5 || err.errcode === 6) throw busy();
    throw err;
  }
}

export function withFileLockSync(lockPath, options = {}, run) {
  const release = acquireRelayLock(lockPath, options);
  try { return run(); } finally { release(); }
}

// Apply only changes relative to the caller's snapshot. Hooks and launcher
// share this short lock, independent of the guard held across network I/O.
export function saveRelayState(statePath, base, next, validate) {
  return withFileLockSync(statePath + '.lock', { kind: 'state' }, () => {
    const disk = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
    if (!disk || typeof disk !== 'object' || Array.isArray(disk)) throw new Error('Invalid relay state');
    const merged = { ...disk };
    for (const key of Object.keys(next)) {
      if (!(key in disk) || next[key] !== base[key]) merged[key] = next[key];
    }
    if (next.launchStatus === 'completed' && base.launchStatus !== 'completed') {
      delete merged.pendingChainLink;
      delete merged.launchError;
    }
    for (const key of ['optedOut', 'noWrites', 'noNew', 'planning', 'singleAgentOnly']) {
      if (disk[key] || base[key] || next[key]) merged[key] = true;
    }
    if (merged.chainSyncPending && merged.pendingChainLink) {
      const link = { ...merged.pendingChainLink };
      if (merged.planning) link.planning = true;
      if (merged.singleAgentOnly) link.singleAgentOnly = true;
      merged.pendingChainLink = link;
    }
    validate?.(merged);
    writeJsonAtomic(statePath, merged);
    return merged;
  });
}

export function recordChainLink(link, chainsPath) {
  const lockPath = `${chainsPath}.lock`;
  return withFileLockSync(lockPath, { kind: 'chains-write', waitMs: 5_000, retryIntervalMs: 15 }, () => {
    const chains = readJsonSafe(chainsPath) || { version: 1, byConversation: {} };
    if (!chains.byConversation || typeof chains.byConversation !== 'object') {
      chains.byConversation = {};
    }
    const now = Date.now();
    if (link.parentConversationId && !chains.byConversation[link.parentConversationId]) {
      chains.byConversation[link.parentConversationId] = {
        chainId: link.chainId,
        hop: Math.max(0, Number(link.hop || 1) - 1),
        maxHops: link.maxHops,
        parentConversationId: null,
        ...(link.singleAgentOnly ? { singleAgentOnly: true } : {}),
        ...(link.planning ? { planning: true } : {}),
        createdAtMs: now,
      };
    }
    chains.byConversation[link.childConversationId] = {
      chainId: link.chainId,
      hop: link.hop,
      maxHops: link.maxHops,
      parentConversationId: link.parentConversationId || null,
      checkpointPath: link.checkpointPath || '',
      model: link.model || '',
      title: link.title || '',
      ...(link.singleAgentOnly ? { singleAgentOnly: true } : {}),
      ...(link.planning ? { planning: true } : {}),
      ...(Number.isFinite(Number(link.beforeTokens)) ? { beforeTokens: Math.round(Number(link.beforeTokens)) } : {}),
      createdAtMs: now,
    };
    const keys = Object.keys(chains.byConversation);
    if (keys.length > MAX_CHAIN_ENTRIES) {
      keys
        .sort((a, b) => (chains.byConversation[a]?.createdAtMs || 0) - (chains.byConversation[b]?.createdAtMs || 0))
        .slice(0, keys.length - MAX_CHAIN_ENTRIES)
        .forEach((k) => {
          delete chains.byConversation[k];
        });
    }
    writeJsonAtomic(chainsPath, chains);
    return chains.byConversation[link.childConversationId];
  });
}

export function findRecordedChildInChains(parentConversationId, chainsPath, minCreatedAtMs = 0) {
  if (!parentConversationId || !chainsPath) return null;
  const chains = readJsonSafe(chainsPath);
  const byConv = chains?.byConversation;
  if (!byConv || typeof byConv !== 'object') return null;
  let best = null;
  for (const [childId, rec] of Object.entries(byConv)) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.parentConversationId !== parentConversationId) continue;
    if (!isValidChildConversationId(childId, parentConversationId)) continue;
    const createdAt = Number(rec.createdAtMs || 0);
    if (minCreatedAtMs > 0 && createdAt > 0 && createdAt < minCreatedAtMs) continue;
    if (!best || createdAt >= best.createdAtMs) {
      best = { childConversationId: childId, title: rec.title || 'Continued Session', createdAtMs: createdAt, record: rec };
    }
  }
  return best;
}

export async function withLaunchGuard(statePath, kind, run) {
  if (!statePath) throw Object.assign(new Error('STATE_PATH_REQUIRED: missing --state'), { code: 'STATE_PATH_REQUIRED' });
  const lockPath = path.join(path.dirname(statePath), '.handoff-launch.lock');
  const release = acquireRelayLock(lockPath, { kind, waitMs: 0 });
  try { return await run(); } finally { release(); }
}

function extractTrustedChildFromToolEntry(entry, parentConversationId, state) {
  const type = String(entry.type || '').toUpperCase();
  if (!TRUSTED_TOOL_RESULT_TYPES.has(type)) return null;
  const tool = entry.tool_name ?? entry.toolName ?? entry.tool?.name ?? entry.tool ?? entry.name;
  if (tool ? tool !== 'run_command' : !['COMMAND_OUTPUT', 'RUN_COMMAND_RESULT'].includes(type)) return null;
  if (!parentConversationId || !state.chainId || !state.relayNonce) return null;
  for (let obj of [entry.content, entry.output, entry.stdout, entry.result]) {
    if (typeof obj === 'string') {
      try { obj = JSON.parse(obj.slice(obj.indexOf('{'), obj.lastIndexOf('}') + 1)); } catch { continue; }
    }
    if (obj?.ok === true && obj.dryRun !== true && obj.relayReceipt === 'antigravity-hub-relay-v1' &&
        obj.parentConversationId === parentConversationId && obj.chainId === state.chainId &&
        obj.relayNonce === state.relayNonce && isValidChildConversationId(obj.childConversationId, parentConversationId)) {
      return obj.childConversationId.trim();
    }
  }
  return null;
}

/**
 * Verify relay launch strictly from trusted sources only:
 * 1) Persisted state with valid non-placeholder childConversationId
 * 2) Recorded child in chains.json for this parentConversationId
 * 3) Command receipts bound to this soft trigger, parent and chain
 * Never trusts PLANNER_RESPONSE, USER_INPUT, or SYSTEM_MESSAGE quoting soft-handoff text.
 */
export function detectTrustedRelayLaunch({
  state,
  conversationId,
  chainsPath,
  transcriptPath,
  afterStepIndex = -1,
}) {
  if (state?.relayLaunched === true && isValidChildConversationId(state.childConversationId, conversationId)) {
    return { launched: true, childConversationId: state.childConversationId.trim(), source: 'state' };
  }

  const minTs = state?.softTriggeredAtMs ? state.softTriggeredAtMs - 5_000 : 0;
  const fromChain = findRecordedChildInChains(conversationId, chainsPath, minTs);
  if (fromChain) {
    return { launched: true, childConversationId: fromChain.childConversationId, source: 'chains' };
  }

  if (state?.softTriggered === true && Number.isInteger(state.softTriggeredStep) && transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const tail = readTailUtf8(transcriptPath, 256 * 1024);
      const lines = tail.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line || !line.includes('childConversationId')) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (!Number.isInteger(entry?.step_index) || entry.step_index < Math.max(state.softTriggeredStep, afterStepIndex)) continue;
        const childId = extractTrustedChildFromToolEntry(entry, conversationId, state);
        if (childId) {
          return { launched: true, childConversationId: childId, source: 'tool_result' };
        }
      }
    } catch {
      // ignore
    }
  }

  return { launched: false, childConversationId: null, source: null };
}

function responsesSincePause(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return -1;
  try {
    const lines = readTailUtf8(transcriptPath, 256 * 1024).split(/\r?\n/);
    let seen = -1;
    for (const line of lines) {
      if (!line) continue;
      if (line.includes('[CONTEXT_HANDOFF_PAUSE]')) {
        seen = 0;
        continue;
      }
      if (seen >= 0 && line.includes('"PLANNER_RESPONSE"')) seen += 1;
    }
    return seen;
  } catch {
    return -1;
  }
}

function latestUserStepIndex(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return -1;
  try {
    for (const line of readTailUtf8(transcriptPath, 256 * 1024).split(/\r?\n/).reverse()) {
      if (!line || !line.includes('"USER_INPUT"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type === 'USER_INPUT') {
          return typeof entry.step_index === 'number' ? entry.step_index : -1;
        }
      } catch {
        // ignore malformed line
      }
    }
  } catch {
    // ignore read error
  }
  return -1;
}

function hasTerminalErrorSinceLastActivity(transcriptPath, markers) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return false;
  try {
    for (const line of readTailUtf8(transcriptPath, 256 * 1024).split(/\r?\n/).reverse()) {
      const raw = line.trim();
      if (!raw) continue;
      let entry;
      try {
        entry = JSON.parse(raw);
      } catch {
        continue;
      }
      if (entry?.type === 'PLANNER_RESPONSE' || entry?.type === 'USER_INPUT') return false;
      if (entry?.type === 'ERROR_MESSAGE') {
        const text =
          typeof entry.error === 'string'
            ? entry.error
            : entry.errorMessage?.userMessage || entry.content || '';
        if (markers.some((m) => text.includes(m))) return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

function formatTokensK(n) {
  const num = Number(n || 0);
  return `${(num / 1000).toFixed(1)}K`;
}

function checkpointStatus(cpPath, state, chatOnly, en) {
  if (chatOnly) {
    return en
      ? ' Read-only/no-write session: see chat summary to continue manually.'
      : ' 当前为不落盘会话，请参考聊天中的交接摘要手动继续。';
  }
  try {
    if (cpPath && fs.existsSync(cpPath)) {
      const st = fs.statSync(cpPath);
      if (st.size > 0 && (!state?.softTriggeredAtMs || st.mtimeMs >= state.softTriggeredAtMs - 5000)) {
        return en ? ` Checkpoint saved at: ${cpPath}` : ` 本轮检查点已保存：${cpPath}`;
      }
    }
  } catch {
    // ignore
  }
  return en
    ? ' Valid checkpoint was not confirmed; refer to chat progress and continue in a fresh session.'
    : ' 未确认本轮有效检查点，请参考聊天中的最新进度后开启新会话继续。';
}

export function buildLauncherCommand({ launcherPath, statePath, checkpointPath, cwd = '', lang = 'zh-CN' }) {
  const en = lang === 'en-US';
  const cwdFlag = cwd ? ` --cwd ${quotePowerShellArg(cwd)}` : '';
  const langFlag = en ? ' --lang en-US' : ' --lang zh-CN';
  return `node --no-warnings ${quotePowerShellArg(launcherPath)} --state ${quotePowerShellArg(statePath)} --checkpoint ${quotePowerShellArg(checkpointPath)}${cwdFlag}${langFlag}`;
}

function buildSoftHandoffInstruction({
  contextTokens,
  limitTokens,
  usagePct,
  softThresholdPct,
  model,
  statePath,
  checkpointPath,
  nextHop,
  maxHops,
  cwd,
  launcherPath,
  lang,
}) {
  const en = lang === 'en-US';
  const cmd = buildLauncherCommand({ launcherPath, statePath, checkpointPath, cwd, lang });
  if (en) {
    return [
      '[CONTEXT_AUTO_HANDOFF]',
      `Context usage reached ${formatTokensK(contextTokens)} / ${formatTokensK(limitTokens)} tokens (${usagePct.toFixed(1)}%, model: ${model || 'unknown'}), crossing the experimental auto-relay threshold (${softThresholdPct}%).`,
      'Perform a graceful cross-session handoff now. Do NOT run /compact and do NOT start new subtasks:',
      '1. Finish only the current atomic operation so the workspace is in a clean, resumable state.',
      `2. Write a self-contained, secret-free checkpoint to \`${checkpointPath}\` (overwrite) containing: user goal, verified progress, exact file paths & Git branch/status, open issues, next exact action, confirmed decisions, and all authorization/read-only boundaries.`,
      `3. Run the relay launcher via \`run_command\` to spawn the continuation session (hop ${nextHop}/${maxHops}):`,
      '```powershell',
      cmd,
      '```',
      '4. Report a brief handoff summary with the checkpoint link and `[Session Title](conversation://<id>)`, then immediately end this session without calling more tools.',
    ].join('\n');
  }
  return [
    '[CONTEXT_AUTO_HANDOFF]',
    `当前会话上下文占用已达 ${formatTokensK(contextTokens)} / ${formatTokensK(limitTokens)} tokens（${usagePct.toFixed(1)}%，模型：${model || 'unknown'}），已触及实验性自动跨会话接力阈值（${softThresholdPct}%）。`,
    '请严格按以下 4 步优雅转接，**禁止执行 `/compact`，禁止继续开启新的子任务**：',
    '1. 仅收尾当前正在进行的原子操作，确保工作区处于一致、可续接状态。',
    `2. 将完整、自包含、无密钥的断点续作检查点覆盖写入 \`${checkpointPath}\`（包含：用户原始目标、已完成并已验证事项、精确文件路径与 Git 状态、未完成任务与下一步精确入口、已确认关键决策与全部授权限制）。`,
    `3. 通过 \`run_command\` 调用内置接力脚本创建并启动同项目、同模型的新会话（本次为第 ${nextHop}/${maxHops} 次接力）：`,
    '```powershell',
    cmd,
    '```',
    '4. 收到新会话链接后，向用户输出简明交接汇总（附检查点路径与 `[新会话标题](conversation://<id>)`），然后**立刻结束本会话**（不再调用任何工具）。',
  ].join('\n');
}

function buildHopLimitInstruction({ contextTokens, limitTokens, usagePct, checkpointPath, currentHop, maxHops, lang }) {
  const en = lang === 'en-US';
  if (en) {
    return [
      '[CONTEXT_AUTO_HANDOFF_LIMIT]',
      `Context usage reached ${formatTokensK(contextTokens)} / ${formatTokensK(limitTokens)} (${usagePct.toFixed(1)}%), and the chain reached maxHops (${currentHop}/${maxHops}).`,
      `Write a clean checkpoint to \`${checkpointPath}\` and report to the user without launching a new session.`,
    ].join('\n');
  }
  return [
    '[CONTEXT_AUTO_HANDOFF_LIMIT]',
    `当前上下文已达 ${formatTokensK(contextTokens)} / ${formatTokensK(limitTokens)}（${usagePct.toFixed(1)}%），且已达最大自动接力上限（${currentHop}/${maxHops}）。`,
    `请仅将断点检查点写入 \`${checkpointPath}\` 并向用户汇报等待确认，**不要自动创建新会话**。`,
  ].join('\n');
}

function buildPauseInstruction({ chat, checkpointPath, en }) {
  return en
    ? `[CONTEXT_HANDOFF_PAUSE] ${chat ? 'Summarize handoff in chat only (do not write files)' : `Save checkpoint only to ${checkpointPath}`}. Briefly list goal, verified progress, risks, and next action. Do not launch a new session, then stop.`
    : `[CONTEXT_HANDOFF_PAUSE] ${chat ? '仅在聊天中交接，不写文件' : `只保存检查点到 ${checkpointPath} 并返回路径`}。简述目标、授权与阶段、已验证进度、剩余风险及下一步。不要启动新会话、执行新任务或调用接力脚本，随后停止。`;
}

export function evaluateContextHandoffHook(rawPayload, runtimeOptions = {}) {
  const payload =
    typeof rawPayload === 'string'
      ? (() => {
          try {
            return JSON.parse(rawPayload);
          } catch {
            return {};
          }
        })()
      : rawPayload || {};
  const eventName = String(runtimeOptions.event || payload.hook_event_name || payload.hookEventName || payload.event || '').trim();
  const paths = resolveRelayPaths(runtimeOptions);
  const config = runtimeOptions.config ? normalizeRelayConfig(runtimeOptions.config, DEFAULT_RELAY_CONFIG) : loadRelayConfig(runtimeOptions);
  const chainsPath = paths.chainsPath;
  const launcherPath = runtimeOptions.launcherPath || RELAY_LAUNCHER_PATH;
  const en = config.language === 'en-US';

  if (config.enabled !== true) return {};

  // Runtime external hook conflict re-check (prevents double-firing if external global hook exists)
  if (!config.allowExternalHookOverride) {
    const ext = detectExternalRelayHook(runtimeOptions);
    if (ext.externalDetected) return {};
  }

  const isSubagent = Boolean(
    payload.isSubagent ||
      payload.is_subagent ||
      payload.parentConversationId ||
      payload.parent_conversation_id ||
      payload.subagentRole
  );
  if (config.excludeSubagents && isSubagent) return {};

  const transcriptPath = payload.transcriptPath || payload.transcript_path || '';
  const conversationId = payload.conversationId || payload.conversation_id || '';
  const artifactDir = payload.artifactDirectoryPath || payload.artifactDir || payload.artifact_dir || getArtifactDirFromTranscript(transcriptPath);
  if (!artifactDir) return {};

  const statePath = getStatePath(artifactDir);
  const state = readJsonSafe(statePath) || {
    conversationId,
    transcriptPath,
    softTriggered: false,
    relayLaunched: false,
    invocationsSinceSoft: 0,
    postRelayInvocations: 0,
    checkpointPath: getDefaultCheckpointPath(artifactDir),
    hopLimitReached: false,
    hardTerminated: false,
  };

  // Inherit parent chain restrictions (singleAgentOnly / planning) & persisted state restrictions
  const inheritedChain = lookupChainInfo(conversationId, transcriptPath, chainsPath, config, state);
  const policy = effectivePolicyFor(payload, readTailUtf8, readHeadUtf8, {
    noWrites: state.noWrites,
    noNew: state.noNew,
    planOnly: state.planning || inheritedChain.planning,
    single: state.singleAgentOnly || inheritedChain.singleAgentOnly,
    disabled: state.optedOut,
  });
  const chat = policy.noWrites;
  const limited = chat || policy.noNew;
  let snapshot = { ...state };
  const save = () => {
    if (chat) return;
    Object.assign(state, saveRelayState(statePath, snapshot, state));
    snapshot = { ...state };
  };

  if (policy.noNew && !state.noNew) {
    state.noNew = true;
    save();
  }
  if (policy.single && !state.singleAgentOnly) {
    state.singleAgentOnly = true;
    save();
  }
  if (policy.planOnly && !state.planning) {
    state.planning = true;
    save();
  }

  if (policy.disabled) {
    if (!state.optedOut) {
      state.optedOut = true;
      save();
    }
    return {};
  }
  if (state.optedOut) return {};

  const usage = extractLatestUsage(transcriptPath);
  const payloadModel = payload.modelName && payload.modelName !== 'auto' ? String(payload.modelName).trim() : '';
  // Real model-switch event order: PreInvocation knows the upcoming model before a new PLANNER_RESPONSE exists;
  // PostInvocation knows the model that just ran from usage.model.
  const model = eventName === 'PreInvocation' ? payloadModel || usage?.model || '' : usage?.model || payloadModel || '';
  const thresholds = thresholdsForModel(model, config);
  const limitTokens = resolveModelContextLimit(model, config.modelContextLimits);
  const contextTokens = usage?.contextTokens || 0;
  const usagePct = limitTokens > 0 ? (contextTokens / limitTokens) * 100 : 0;

  if (usage) {
    state.lastContextTokens = contextTokens;
    state.lastLimitTokens = limitTokens;
    state.lastUsagePct = Number(usagePct.toFixed(2));
    state.lastModel = model;
    state.transcriptPath = transcriptPath || state.transcriptPath;
    state.conversationId = conversationId || state.conversationId;
  }

  // Only trust verified launch results with a valid non-placeholder childConversationId
  const trustedLaunch = detectTrustedRelayLaunch({
    state,
    conversationId,
    chainsPath,
    transcriptPath,
    afterStepIndex: state.softTriggeredStep,
  });
  if (trustedLaunch.launched) {
    if (!state.relayLaunched || state.childConversationId !== trustedLaunch.childConversationId) {
      state.relayLaunched = true;
      state.childConversationId = trustedLaunch.childConversationId;
      save();
    }
  } else if (state.relayLaunched && !isValidChildConversationId(state.childConversationId, conversationId)) {
    // Reject corrupted/untrusted relayLaunched flag with missing/placeholder childConversationId
    state.relayLaunched = false;
    save();
  }

  const effectiveHardGrace = Math.max(MIN_GRACE_INVOCATIONS, Number(config.graceInvocations) || MIN_GRACE_INVOCATIONS);
  const effectiveEmergencyGrace = MIN_GRACE_INVOCATIONS;

  if (limited && eventName === 'Stop') return {};

  if (eventName === 'PostInvocation' && limited && !trustedLaunch.launched) {
    if (!usage || usagePct < thresholds.softThresholdPct) return {};
    const pauseRespCount = responsesSincePause(transcriptPath);
    if (pauseRespCount >= 0 || (!chat && state.pauseInjected)) return {};
    if (!chat) {
      state.pauseInjected = true;
      state.pauseInjectedAtMs = Date.now();
      state.invocationsSincePause = 0;
      save();
    }
    return inject(buildPauseInstruction({ chat, checkpointPath: state.checkpointPath, en }));
  }

  const triggerSoftHandoff = ({ triggeredOnPre = false } = {}) => {
    const chain = lookupChainInfo(conversationId, transcriptPath, chainsPath, config, state);
    const nextHop = chain.hop + 1;
    const checkpointPath = state.checkpointPath || getDefaultCheckpointPath(artifactDir);

    state.softTriggered = true;
    state.relayNonce = crypto.randomBytes(16).toString('hex');
    state.softTriggeredAtMs = Date.now();
    state.softTriggeredStep = usage.stepIndex;
    state.invocationsSinceSoft = triggeredOnPre ? 1 : 0;
    state.singleAgentOnly = Boolean(policy.single || chain.singleAgentOnly);
    state.planning = Boolean(policy.planOnly || chain.planning);
    state.chainId = chain.chainId;
    state.currentHop = chain.hop;
    state.maxHops = chain.maxHops;
    state.checkpointPath = checkpointPath;

    if (chain.hopLimitReached || nextHop > chain.maxHops) {
      state.hopLimitReached = true;
      save();
      return inject(
        buildHopLimitInstruction({
          contextTokens,
          limitTokens,
          usagePct,
          checkpointPath,
          currentHop: chain.hop,
          maxHops: chain.maxHops,
          lang: config.language,
        })
      );
    }

    save();
    return inject(
      buildSoftHandoffInstruction({
        contextTokens,
        limitTokens,
        usagePct,
        softThresholdPct: thresholds.softThresholdPct,
        model,
        statePath,
        checkpointPath,
        nextHop,
        maxHops: chain.maxHops,
        cwd: payload.cwd || '',
        launcherPath,
        lang: config.language,
      })
    );
  };

  if (eventName === 'PostInvocation') {
    if (!usage || trustedLaunch.launched) return {};
    if (usagePct >= thresholds.softThresholdPct && !state.softTriggered) {
      return triggerSoftHandoff({ triggeredOnPre: false });
    }
    return {};
  }

  if (eventName === 'PreInvocation') {
    const userStep = latestUserStepIndex(transcriptPath);
    const postRelayMarkers = ['已阻止旧会话继续运行', 'stopped extra turns in old session'];
    const hardMarkers = ['[自动跨会话熔断]', '[Auto-Relay Circuit Breaker]'];

    if (trustedLaunch.launched) {
      const blockKey = `${usage?.stepIndex ?? -1}:${userStep}`;
      const alreadyBlocked =
        (state.postRelayBlockedKey && state.postRelayBlockedKey === blockKey) ||
        hasTerminalErrorSinceLastActivity(transcriptPath, postRelayMarkers);
      if (alreadyBlocked) {
        return { terminationBehavior: 'terminate' };
      }
      const postRelayCount = Number(state.postRelayInvocations || 0) + 1;
      state.postRelayInvocations = postRelayCount;
      if (postRelayCount > 1) {
        state.postRelayBlockedKey = blockKey;
        save();
        return {
          terminationBehavior: 'terminate',
          injectSteps: [
            {
              errorMessage: {
                userMessage: en
                  ? `Auto-relay already launched continuation session (${trustedLaunch.childConversationId}); stopped extra turns in old session.`
                  : `上下文自动转接已完成并启动新会话（${trustedLaunch.childConversationId}），已阻止旧会话继续运行。`,
              },
            },
          ],
        };
      }
      save();
      return {};
    }

    const terminateKey = usage ? `${usage.stepIndex}:${userStep}` : '';
    const alreadyHardTerminated =
      Boolean(usage) &&
      ((state.hardTerminated && state.hardTerminatedKey === terminateKey) ||
        hasTerminalErrorSinceLastActivity(transcriptPath, hardMarkers));
    if (alreadyHardTerminated && usage && usagePct >= thresholds.hardThresholdPct) {
      return { terminationBehavior: 'terminate' };
    }

    // Limited sessions (read-only audit / noWrites / noNew): protect summary turn before any termination.
    if (limited) {
      if (!usage) return {};
      const respAfterPause = responsesSincePause(transcriptPath);
      const pauseDelivered = respAfterPause >= 0 || (!chat && state.pauseInjected === true);

      // Model-switch or direct jump past threshold before PAUSE was injected -> inject PAUSE first, never terminate immediately!
      if (!pauseDelivered) {
        if (usagePct >= thresholds.emergencyTerminatePct || usagePct >= thresholds.hardThresholdPct) {
          if (!chat) {
            state.pauseInjected = true;
            state.pauseInjectedAtMs = Date.now();
            state.invocationsSincePause = 1;
            save();
          }
          return inject(buildPauseInstruction({ chat, checkpointPath: state.checkpointPath, en }));
        }
        return {};
      }

      let elapsedTurnsAfterPause = respAfterPause >= 0 ? respAfterPause : 0;
      if (!chat) {
        state.invocationsSincePause = Number(state.invocationsSincePause || 0) + 1;
        save();
        elapsedTurnsAfterPause = Math.max(elapsedTurnsAfterPause, state.invocationsSincePause - 1);
      }

      // Unified minimum grace & read-only summary protection:
      // At respAfterPause === 0 (first Pre after PAUSE), ALWAYS allow the agent to write its summary!
      const limitedHardExpired = usagePct >= thresholds.hardThresholdPct && elapsedTurnsAfterPause >= effectiveHardGrace;
      const limitedEmergencyExpired =
        usagePct >= thresholds.emergencyTerminatePct && elapsedTurnsAfterPause >= effectiveEmergencyGrace;

      if (limitedHardExpired || limitedEmergencyExpired) {
        state.hardTerminated = true;
        state.hardTerminatedStep = usage.stepIndex;
        state.hardTerminatedKey = terminateKey;
        state.hardTerminatedAtMs = Date.now();
        save();
        const cp = state.checkpointPath || getDefaultCheckpointPath(artifactDir);
        const userMessage = en
          ? `[Auto-Relay Circuit Breaker] Context reached ${formatTokensK(contextTokens)} / ${formatTokensK(limitTokens)} (${usagePct.toFixed(1)}%); stopped old session to prevent compaction/quota burn.` +
            checkpointStatus(cp, state, chat, true)
          : `[自动跨会话熔断] 当前上下文已达 ${formatTokensK(contextTokens)} / ${formatTokensK(limitTokens)}（${usagePct.toFixed(1)}%），为避免触发压缩或额度空转已强制停止旧会话。` +
            checkpointStatus(cp, state, chat, false);
        return {
          terminationBehavior: 'terminate',
          injectSteps: [{ errorMessage: { userMessage } }],
        };
      }
      return {};
    }

    // Model-switch jump seen on PreInvocation before PostInvocation ever triggered soft handoff:
    // Inject soft handoff now and count this invocation as turn 1 of the 2-turn minimum grace window.
    if (usage && (usagePct >= thresholds.emergencyTerminatePct || usagePct >= thresholds.hardThresholdPct) && !state.softTriggered) {
      return triggerSoftHandoff({ triggeredOnPre: true });
    }

    if (state.softTriggered) {
      state.invocationsSinceSoft = Number(state.invocationsSinceSoft || 0) + 1;
      save();
    }

    const hitHardWithGraceExpired =
      usage &&
      usagePct >= thresholds.hardThresholdPct &&
      state.softTriggered &&
      state.invocationsSinceSoft > effectiveHardGrace;

    const hitEmergency =
      usage &&
      usagePct >= thresholds.emergencyTerminatePct &&
      state.softTriggered &&
      state.invocationsSinceSoft > effectiveEmergencyGrace;

    if (hitHardWithGraceExpired || hitEmergency) {
      state.hardTerminated = true;
      state.hardTerminatedStep = usage.stepIndex;
      state.hardTerminatedKey = terminateKey;
      state.hardTerminatedAtMs = Date.now();
      save();
      const cp = state.checkpointPath || getDefaultCheckpointPath(artifactDir);
      const userMessage = en
        ? `[Auto-Relay Circuit Breaker] Context reached ${formatTokensK(contextTokens)} / ${formatTokensK(limitTokens)} (${usagePct.toFixed(1)}%); stopped old session to prevent compaction/quota burn.` +
          checkpointStatus(cp, state, chat, true)
        : `[自动跨会话熔断] 当前上下文已达 ${formatTokensK(contextTokens)} / ${formatTokensK(limitTokens)}（${usagePct.toFixed(1)}%），为避免触发压缩或额度空转已强制停止旧会话。` +
          checkpointStatus(cp, state, chat, false);
      return {
        terminationBehavior: 'terminate',
        injectSteps: [{ errorMessage: { userMessage } }],
      };
    }
    return {};
  }

  if (eventName === 'Stop') {
    if (payload.continuationActive === true) return {};
    const termReason = payload.terminationReason || '';
    if (termReason && termReason !== 'NO_TOOL_CALL') return {};
    if (!state.softTriggered || trustedLaunch.launched || state.hopLimitReached || state.hardTerminated) return {};
    const cp = state.checkpointPath || getDefaultCheckpointPath(artifactDir);
    const cmd = buildLauncherCommand({ launcherPath, statePath, checkpointPath: cp, cwd: payload.cwd || '', lang: config.language });
    return {
      decision: 'continue',
      reason: en
        ? `[CONTEXT_AUTO_HANDOFF] Context exceeded relay threshold (${(state.lastUsagePct || 0).toFixed(1)}%) but relay launcher has not been invoked. Confirm checkpoint ${cp} exists, run \`${cmd}\`, share the link, then stop.`
        : `[CONTEXT_AUTO_HANDOFF] 上下文已超过转接阈值（${(state.lastUsagePct || 0).toFixed(1)}%），但你尚未调用内置接力脚本创建新会话。请确认已写出检查点 ${cp}，立即运行 ${cmd} 拉起新会话并汇报链接后结束。`,
    };
  }

  return {};
}
