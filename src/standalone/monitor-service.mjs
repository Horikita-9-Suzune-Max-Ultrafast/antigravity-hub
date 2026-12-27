import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { getAppDataDir, findTranscriptPath } from '../core/paths.mjs';
import {
  discoverAllConversations,
  parseTranscriptIncremental,
  computeFileHeadHashDetailed,
  readConversationAnnotation,
  invalidateAnnotationCache,
  discoverSubagentIds,
} from '../core/transcript-parser.mjs';
import {
  findNativeConversationDbPath,
  loadNativeStepMetricsDetailed,
} from '../core/native-step-metrics.mjs';
import {
  peekLatestViewedAnnotation,
  resolveFollowTarget,
  readSessionsRegistry,
  clearSessionTrackerCache,
} from '../core/session-tracker.mjs';
import {
  sanitizeDisplayTitle,
  sanitizeBranchName,
  redactSensitiveText,
  redactObject,
} from '../core/redact.mjs';
import {
  openMonitorStore,
  loadMonitorPrefs,
  saveMonitorPrefs,
  loadMonitorPrefsV2,
  flattenPrefsV2ForLegacyView,
  updateMonitorPrefsV2Cas,
  syncPinAllPrefsV2,
  rollupPricingState,
} from './monitor-store.mjs';
import { createMonitorWatcher } from './watcher.mjs';
import { PREFS_OPS, MAINTENANCE_OPS, normalizeRpcOp } from '../core/rpc-contract.mjs';
import { resolveCallPricingRule } from '../core/config.mjs';

const INDEX_BATCH_SIZE = 15;
const INDEX_BATCH_DELAY_MS = 50;
const SHORT_GAP_THRESHOLD_MS = 5 * 60 * 1000;
const SESSION_LIST_SNAPSHOT_LIMIT = 30;
const GIT_CACHE_TTL_MS = 15_000;
const GIT_CMD_TIMEOUT_MS = 800;

export const DEFAULT_MODEL_CONTEXT_LIMITS = Object.freeze({
  'gemini-helium': 512_000,
  'gemini-4-helium': 512_000,
  'gemini-hydrogen': 512_000,
  'gemini-4-hydrogen': 512_000,
  'gemini-neon': 512_000,
  'gemini-4-neon': 512_000,
  'gemini-carbon': 512_000,
  'gemini-4-carbon': 512_000,
  'gemini-argon': 512_000,
  'gemini-4-argon': 512_000,
  'gemini-3.8-flash': 1_000_000,
  'gemini-3.7-flash': 1_000_000,
  'gemini-3.6-flash': 1_000_000,
  'gemini-3.1-pro': 1_000_000,
  'gemini-2.5-pro': 1_000_000,
  'gemini-2.5-flash': 1_000_000,
  'claude-opus-5-5': 512_000,
  'claude-opus-5': 512_000,
  'claude-opus-5.5': 512_000,
  'claude-5.5-opus': 512_000,
  'claude-sonnet-5-5': 200_000,
  'claude-sonnet-5.5': 200_000,
  'claude-5.5-sonnet': 200_000,
  claude: 200_000,
});

const VALID_STEP_STATUS_MAP = {
  pending: 'pending',
  in_progress: 'active',
  active: 'active',
  done: 'done',
  skipped: 'done',
  failed: 'pending',
};

function resolveModelLimit(modelName, customLimits = {}, handoffLimits = {}) {
  const m = String(modelName || '').toLowerCase();
  for (const map of [customLimits, handoffLimits, DEFAULT_MODEL_CONTEXT_LIMITS]) {
    if (!map || typeof map !== 'object') continue;
    let bestKey = '';
    let bestVal = null;
    for (const [k, v] of Object.entries(map)) {
      const num = Number(v);
      if (k && Number.isFinite(num) && num >= 1000 && m.includes(k.toLowerCase()) && k.length > bestKey.length) {
        bestKey = k;
        bestVal = Math.round(num);
      }
    }
    if (bestVal !== null) return bestVal;
  }
  return 512_000;
}

function defaultCacheDiagnostics(prev, cur, { wasTruncated = false } = {}) {
  if (!cur || cur.seqInConv === 1) {
    return {
      code: 'first_request',
      observed: '会话首轮请求，无前置前缀缓存。',
      note: '',
    };
  }
  if (!prev || wasTruncated || !cur.tsMs || !prev.tsMs) {
    return {
      code: 'insufficient_data',
      observed: '缺少时间戳、前序步骤缺失或发生日志截断。',
      note: '数据不足，无法进行相邻对比。',
    };
  }
  if (cur.cacheReadTokens === null || cur.cacheReadTokens === undefined || cur.cacheHitRate === null || cur.cacheHitRate === undefined) {
    return {
      code: 'insufficient_data',
      observed: '当前步骤缺少缓存字段，无法判定命中率或是否零命中。',
      note: '未知状态，不计入零命中或骤降。',
    };
  }
  const prevKnown =
    prev.cacheReadTokens !== null &&
    prev.cacheReadTokens !== undefined &&
    prev.cacheHitRate !== null &&
    prev.cacheHitRate !== undefined &&
    prev.contextTokens !== null &&
    prev.contextTokens !== undefined;
  const prevRate = prevKnown ? prev.cacheHitRate : null;
  const curRate = cur.cacheHitRate;
  const isZero = cur.contextTokens != null && cur.contextTokens > 0 && cur.cacheReadTokens === 0 && (cur.inputTokens ?? 0) > 0;
  const isSharpDrop = prevRate !== null && prevRate >= 0.5 && prevRate - curRate >= 0.5;
  const modelChanged = Boolean(prev.model && cur.model && prev.model !== cur.model);
  const shrunk = prevKnown && cur.contextTokens != null && prev.contextTokens > 0 && cur.contextTokens < prev.contextTokens * 0.85;
  const gapMs = Math.max(0, cur.tsMs - prev.tsMs);

  if (modelChanged && (isZero || isSharpDrop)) {
    return {
      code: 'model_changed',
      observed: `模型由 ${prev.model} 切换至 ${cur.model}。`,
      note: '跨模型通常触发缓存重建；不排除同时存在其他服务端因素。',
    };
  }
  if (shrunk) {
    return {
      code: 'context_shrunk',
      observed: `上下文由 ${Math.round(prev.contextTokens / 1000)}K 回落至 ${Math.round(cur.contextTokens / 1000)}K。`,
      note: '疑似压缩、截断或历史重置。',
    };
  }
  if (isZero || isSharpDrop) {
    if (gapMs >= SHORT_GAP_THRESHOLD_MS) {
      const min = Math.floor(gapMs / 60000);
      const sec = Math.floor((gapMs % 60000) / 1000);
      return {
        code: 'long_idle_gap',
        observed: `距上次请求间隔 ${min}m ${sec}s 后未命中。`,
        note: '可能与服务端前缀缓存过期有关，非确定 TTL。',
      };
    }
    const sec = Math.round(gapMs / 1000);
    return {
      code: 'short_gap_miss_unknown',
      observed: `短间隔（${sec}s）零命中/骤降，本地未见模型切换或上下文回落。`,
      note: '原因未知，常见于服务端缓存淘汰/节点切换或宿主内部变动，不代表本地插件故障。',
    };
  }
  return { code: null, observed: '', note: '' };
}

function safeFileStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function isPlannerWithTokens(s) {
  if (!s || s.type !== 'PLANNER_RESPONSE') return false;
  const inV = s.inputTokens;
  const cacheV = s.cacheReadTokens;
  const outV = s.outputTokens;
  return (inV ?? 0) > 0 || (cacheV ?? 0) > 0 || (outV ?? 0) > 0 || inV === 0 || cacheV === 0;
}

function unwrapJsonString(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return '';
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function updateStepsTrackerFromSteps(prevTracker, steps) {
  const tracker = prevTracker
    ? {
        startedAtMs: prevTracker.startedAtMs || 0,
        updatedAtMs: prevTracker.updatedAtMs || 0,
        focusText: prevTracker.focusText || '',
        items: Array.isArray(prevTracker.items) ? prevTracker.items.slice() : [],
      }
    : {
        startedAtMs: 0,
        updatedAtMs: 0,
        focusText: '',
        items: [],
      };

  let changed = false;
  for (const s of steps) {
    if (!s || !Array.isArray(s.toolCalls) || s.toolCalls.length === 0) continue;
    for (const tc of s.toolCalls) {
      const name = String(tc?.name || '').toLowerCase();
      if (name === 'update_steps') {
        let parsed = unwrapJsonString(tc?.args?.steps);
        if (typeof parsed === 'string') parsed = unwrapJsonString(parsed);
        if (Array.isArray(parsed)) {
          const items = [];
          for (const it of parsed) {
            if (!it || typeof it !== 'object') continue;
            const title = sanitizeDisplayTitle(it.title ?? '', 120);
            if (!title) continue;
            const status = VALID_STEP_STATUS_MAP[String(it.status ?? 'pending').toLowerCase()] || 'pending';
            items.push({ title, status });
          }
          if (items.length > 0) {
            tracker.items = items;
            const ts = s.tsMs || 0;
            if (!tracker.startedAtMs && ts > 0) tracker.startedAtMs = ts;
            if (ts > tracker.updatedAtMs) tracker.updatedAtMs = ts;
            changed = true;
          }
        }
      } else if (name === 'update_focus') {
        const rawFocus = unwrapJsonString(tc?.args?.focus);
        const focusText = sanitizeDisplayTitle(
          typeof rawFocus === 'string' ? rawFocus : rawFocus == null ? '' : String(rawFocus),
          160
        );
        if (focusText) {
          tracker.focusText = focusText;
          const ts = s.tsMs || 0;
          if (!tracker.startedAtMs && ts > 0) tracker.startedAtMs = ts;
          if (ts > tracker.updatedAtMs) tracker.updatedAtMs = ts;
          changed = true;
        }
      }
    }
  }

  if (!changed && !prevTracker) return null;
  if (tracker.items.length === 0 && !tracker.focusText) return null;
  return tracker;
}

function formatStepsTracker(raw) {
  if (!raw || (raw.items.length === 0 && !raw.focusText)) return null;
  const total = raw.items.length;
  const completed = raw.items.filter((i) => i.status === 'done').length;
  const elapsedSec =
    raw.startedAtMs > 0
      ? Math.max(0, Math.round(((raw.updatedAtMs > raw.startedAtMs ? raw.updatedAtMs : Date.now()) - raw.startedAtMs) / 1000))
      : null;
  return {
    total,
    completed,
    elapsedSec,
    focusText: sanitizeDisplayTitle(raw.focusText || '', 160),
    items: raw.items.map((i) => ({
      title: sanitizeDisplayTitle(i.title, 120),
      status: VALID_STEP_STATUS_MAP[i.status] || 'pending',
    })),
  };
}

const CURSOR_ALLOWED_COMMAND_BINARIES = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'git',
  'pwsh',
  'powershell',
  'cmd',
  'python',
  'python3',
  'pip',
  'cargo',
  'rustc',
  'go',
  'rg',
  'esbuild',
  'sqlite3',
  'dotnet',
  'csc',
  'curl',
  'wget',
  'code',
]);

const CURSOR_ALLOWED_EXTENSIONS = new Set([
  '.mjs',
  '.js',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.css',
  '.scss',
  '.html',
  '.htm',
  '.json',
  '.md',
  '.mdx',
  '.py',
  '.rs',
  '.go',
  '.sql',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.ps1',
  '.sh',
  '.cmd',
  '.bat',
  '.txt',
  '.csv',
]);

/**
 * Strip raw args/paths/commands from a pending step before saving into `sync_cursors.last_req_json`.
 * Preserves ONLY privacy-safe whitelisted metadata required for incremental `growthAnalyzer` attribution!
 */
function sanitizePendingStepForCursor(step) {
  if (!step || typeof step !== 'object') return null;
  const safeCalls = Array.isArray(step.toolCalls)
    ? step.toolCalls.slice(0, 32).map((tc) => {
        const args = tc?.args || {};
        const safeArgs = {};
        if (args.Path || args.path || args.AbsolutePath || args.TargetFile) {
          // Keep ONLY synthetic hash + whitelisted extension (NEVER persist sensitive/random extensions!)
          const rawP = String(args.Path || args.path || args.AbsolutePath || args.TargetFile).replace(/^"|"$/g, '').trim();
          const rawExt = path.extname(rawP).toLowerCase();
          const ext = CURSOR_ALLOWED_EXTENSIONS.has(rawExt) ? rawExt : '';
          safeArgs.Path = ext ? `file_${Math.abs(hashShort(rawP))}${ext}` : `file_${Math.abs(hashShort(rawP))}`;
        }
        if (args.CommandLine || args.commandLine) {
          const first = String(args.CommandLine || args.commandLine).trim().match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
          const tok = (first && (first[1] || first[2] || first[3])) || '';
          const base = path.basename(tok).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, '');
          safeArgs.CommandLine = CURSOR_ALLOWED_COMMAND_BINARIES.has(base) ? base : 'command';
        }
        const rawEstLen = (() => {
          try {
            return JSON.stringify(args).length;
          } catch {
            return 0;
          }
        })();
        if (rawEstLen > 0) safeArgs._estPad = 'x'.repeat(Math.min(rawEstLen, 512));
        const rawName = String(tc?.name || '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 48);
        return {
          name: rawName || 'tool',
          id: tc?.id ?? tc?.call_id ?? tc?.callId ?? tc?.tool_call_id ?? tc?.toolCallId ?? undefined,
          args: safeArgs,
        };
      })
    : [];

  return {
    stepIndex: step.stepIndex,
    type: step.type,
    source: step.source || '',
    status: step.status || '',
    tsMs: step.tsMs || 0,
    outputTokens: step.outputTokens ?? null,
    mediaCount: step.mediaCount || 0,
    toolCallId: step.toolCallId || null,
    truncatedFields: Array.isArray(step.truncatedFields) ? step.truncatedFields.slice(0, 16) : [],
    contentLen: typeof step.content === 'string' ? step.content.length : 0,
    hasTruncMarker:
      typeof step.content === 'string' &&
      /\b(truncated|omitted|partial read|showing bytes \d+-\d+ of \d+)\b|截断|省略/i.test(step.content),
    toolCalls: safeCalls,
  };
}

function hashShort(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return h;
}

function hydratePendingStep(s) {
  if (!s) return null;
  if (typeof s.content === 'string') return s;
  return {
    stepIndex: s.stepIndex,
    type: s.type,
    source: s.source || '',
    status: s.status || '',
    tsMs: s.tsMs || 0,
    outputTokens: s.outputTokens ?? null,
    mediaCount: s.mediaCount || 0,
    toolCallId: s.toolCallId || null,
    truncatedFields: Array.isArray(s.truncatedFields) ? s.truncatedFields : [],
    content: s.hasTruncMarker ? `[truncated]${' '.repeat(Math.max(0, Math.min(s.contentLen || 0, 50000)))}` : ' '.repeat(Math.max(0, Math.min(s.contentLen || 0, 50000))),
    toolCalls: Array.isArray(s.toolCalls) ? s.toolCalls : [],
  };
}

function normalizePricingResult(raw) {
  if (raw == null) return { status: 'unconfigured', costUsd: null };
  if (typeof raw === 'object') {
    const status = raw.status === 'free' || raw.status === 'priced' || raw.status === 'unconfigured' ? raw.status : 'unconfigured';
    const costUsd = raw.costUsd != null && Number.isFinite(Number(raw.costUsd)) ? Number(raw.costUsd) : null;
    if (status === 'free') return { status: 'free', costUsd: 0 };
    if (status === 'priced' && costUsd !== null) return { status: 'priced', costUsd };
    return { status: 'unconfigured', costUsd: null };
  }
  const num = Number(raw);
  if (Number.isFinite(num)) return { status: 'priced', costUsd: num };
  return { status: 'unconfigured', costUsd: null };
}

function probeGitSummaryShort(projectDir) {
  if (!projectDir || !fs.existsSync(projectDir)) return null;
  // Walk upward to verify `.git` exists (0 spawns for non-git dirs)
  let cur = path.resolve(projectDir);
  let isRepo = false;
  const visited = new Set();
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    if (fs.existsSync(path.join(cur, '.git'))) {
      isRepo = true;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!isRepo) {
    return { isGitRepo: false, branch: null, headShort: null, dirty: false };
  }
  try {
    const out = execFileSync('git', ['status', '--porcelain=v2', '--branch'], {
      cwd: cur,
      encoding: 'utf8',
      timeout: GIT_CMD_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let branch = null;
    let headShort = null;
    let dirty = false;
    for (const line of String(out || '').split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith('# branch.oid ')) {
        const oid = line.slice('# branch.oid '.length).trim();
        headShort = oid && oid !== '(initial)' ? oid.slice(0, 7) : null;
      } else if (line.startsWith('# branch.head ')) {
        const b = line.slice('# branch.head '.length).trim();
        branch = b === '(detached)' ? 'detached' : sanitizeBranchName(b);
      } else if (!line.startsWith('# ')) {
        dirty = true;
      }
    }
    return { isGitRepo: true, branch, headShort, dirty };
  } catch {
    return null;
  }
}

export function buildCostBreakdown({
  modelRows = [],
  topSessionRows = [],
  resolveModelRateFn = null,
  cnyPerUsd = 7.2,
  scope = 'filtered',
  meta = {},
} = {}) {
  const fx = Number.isFinite(Number(cnyPerUsd)) && Number(cnyPerUsd) > 0 ? Number(cnyPerUsd) : 7.2;
  const rows = Array.isArray(modelRows) ? modelRows : [];

  let totalPricedUsdRaw = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let inputCostUsdSum = 0;
  let cacheReadCostUsdSum = 0;
  let outputCostUsdSum = 0;
  let cacheSavingsUsdSum = 0;

  const byModelDraft = rows.map((r) => {
    const model = String(r.model || 'unknown').trim() || 'unknown';
    const requestCount = Number(r.request_count ?? r.requestCount ?? 0);
    const inputTokens = Number(r.input_tokens ?? r.inputTokens ?? 0);
    const cacheReadTokens = Number(r.cache_read_tokens ?? r.cacheReadTokens ?? 0);
    const outputTokens = Number(r.output_tokens ?? r.outputTokens ?? 0);
    const pricedCount = Number(r.priced_count ?? r.pricedCount ?? 0);
    const freeCount = Number(r.free_count ?? r.freeCount ?? 0);
    const unconfiguredCount = Number(r.unconfigured_count ?? r.unconfiguredCount ?? 0);
    const costUsd = Number(Number(r.priced_subtotal_usd ?? r.pricedSubtotalUsd ?? r.costUsd ?? 0).toFixed(6));

    const rolled = rollupPricingState({
      unconfiguredCount,
      freeCount,
      pricedCount,
      pricedSubtotal: costUsd,
    });

    totalPricedUsdRaw += costUsd;
    totalInputTokens += inputTokens;
    totalCacheReadTokens += cacheReadTokens;
    totalOutputTokens += outputTokens;

    let rate = { status: 'unconfigured', input: null, cacheRead: null, output: null, free: false };
    if (typeof resolveModelRateFn === 'function') {
      try {
        const res = resolveModelRateFn(model);
        if (res && typeof res === 'object') rate = res;
      } catch {}
    }

    let inputCostUsd = 0;
    let cacheReadCostUsd = 0;
    let outputCostUsd = 0;
    let cacheSavingsUsd = 0;

    if (pricedCount > 0 && rate && rate.status === 'priced' && Number.isFinite(Number(rate.input)) && Number.isFinite(Number(rate.output))) {
      const inR = Number(rate.input);
      const cacheR = Number.isFinite(Number(rate.cacheRead)) ? Number(rate.cacheRead) : 0;
      const outR = Number(rate.output);
      const rawIn = (inputTokens * inR) / 1_000_000;
      const rawCache = (cacheReadTokens * cacheR) / 1_000_000;
      const rawOut = (outputTokens * outR) / 1_000_000;
      const rawSum = rawIn + rawCache + rawOut;
      if (costUsd > 0 && rawSum > 0) {
        const scale = costUsd / rawSum;
        inputCostUsd = Number((rawIn * scale).toFixed(6));
        cacheReadCostUsd = Number((rawCache * scale).toFixed(6));
        outputCostUsd = Number(Math.max(0, costUsd - inputCostUsd - cacheReadCostUsd).toFixed(6));
      }
      if (inR > cacheR && cacheReadTokens > 0) {
        const ratio = requestCount > 0 ? Math.min(1, pricedCount / requestCount) : 1;
        cacheSavingsUsd = Number((((cacheReadTokens * (inR - cacheR)) / 1_000_000) * ratio).toFixed(6));
      }
    }

    inputCostUsdSum += inputCostUsd;
    cacheReadCostUsdSum += cacheReadCostUsd;
    outputCostUsdSum += outputCostUsd;
    cacheSavingsUsdSum += cacheSavingsUsd;

    return {
      model,
      requestCount,
      pricedCount,
      freeCount,
      unconfiguredCount,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      costUsd,
      inputCostUsd,
      cacheReadCostUsd,
      outputCostUsd,
      cacheSavingsUsd,
      pricingStatus: rolled.pricingStatus,
      rate: {
        status: rate?.status || 'unconfigured',
        input: rate?.input ?? null,
        cacheRead: rate?.cacheRead ?? null,
        output: rate?.output ?? null,
        free: Boolean(rate?.free),
      },
      sharePct: 0,
    };
  });

  const totalPricedUsd = Number(totalPricedUsdRaw.toFixed(6));
  const byModel = byModelDraft.map((m) => ({
    ...m,
    sharePct: totalPricedUsd > 0 ? Number(((m.costUsd / totalPricedUsd) * 100).toFixed(1)) : 0,
  }));

  const topSessions = (Array.isArray(topSessionRows) ? topSessionRows : []).map((s) => {
    const cid = String(s.conversation_id ?? s.conversationId ?? '');
    const costUsd = Number(Number(s.priced_subtotal_usd ?? s.pricedSubtotalUsd ?? s.costUsd ?? 0).toFixed(6));
    const rolled = rollupPricingState({
      unconfiguredCount: Number(s.unconfigured_count ?? s.unconfiguredCount ?? 0),
      freeCount: Number(s.free_count ?? s.freeCount ?? 0),
      pricedCount: Number(s.priced_count ?? s.pricedCount ?? 0),
      pricedSubtotal: costUsd,
    });
    return {
      conversationId: cid,
      title: sanitizeDisplayTitle(s.title || cid, 80) || cid,
      lastModel: s.last_model ?? s.lastModel ?? null,
      requestCount: Number(s.request_count ?? s.requestCount ?? 0),
      inputTokens: Number(s.input_tokens ?? s.inputTokens ?? 0),
      cacheReadTokens: Number(s.cache_read_tokens ?? s.cacheReadTokens ?? 0),
      outputTokens: Number(s.output_tokens ?? s.outputTokens ?? 0),
      costUsd,
      pricingStatus: rolled.pricingStatus,
      sharePct: totalPricedUsd > 0 ? Number(((costUsd / totalPricedUsd) * 100).toFixed(1)) : 0,
    };
  });

  return {
    scope,
    cnyPerUsd: fx,
    byTokenType: {
      inputCostUsd: Number(inputCostUsdSum.toFixed(6)),
      cacheReadCostUsd: Number(cacheReadCostUsdSum.toFixed(6)),
      outputCostUsd: Number(outputCostUsdSum.toFixed(6)),
      totalPricedUsd,
      cacheSavingsUsd: Number(cacheSavingsUsdSum.toFixed(6)),
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
    },
    byModel,
    topSessions,
    meta: { ...meta },
  };
}

export function createMonitorService(options = {}) {
  const pathOpts = {};
  if (options.dataDir) pathOpts.dataDir = path.resolve(options.dataDir);
  if (options.appDataDir) pathOpts.appDataDir = path.resolve(options.appDataDir);
  if (options.configDir) pathOpts.configDir = path.resolve(options.configDir);

  const isV2 = options.storageMode === 'v2';
  const growthAnalyzer = options.growthAnalyzer || null;
  const handoffReader = options.handoffReader || null;
  const cacheDiagnosticsFn = options.cacheDiagnosticsFn || defaultCacheDiagnostics;
  const vaultReadonlyFn = options.vaultReadonlyFn || null;
  const baseModelPricingFn = options.modelPricingFn || null;
  const baseResolveModelRateFn = options.resolveModelRateFn || null;

  const store = openMonitorStore({ ...pathOpts, storageMode: isV2 ? 'v2' : 'v1' });
  let prefsV2 = isV2 ? loadMonitorPrefsV2(pathOpts) : null;
  let prefs = isV2 ? flattenPrefsV2ForLegacyView(prefsV2, 'desktop') : loadMonitorPrefs(pathOpts);

  // Dynamic pricing evaluator bound to current prefsV2.shared.pricing (zero-transcript-read hot recompute)
  const modelPricingFn = (args) => {
    if (isV2 && typeof options.modelPricingFnWithPrefs === 'function') {
      return options.modelPricingFnWithPrefs(args, prefsV2.shared.pricing, prefsV2.shared.cnyPerUsd);
    }
    if (isV2 && prefsV2?.shared?.pricing && Object.keys(prefsV2.shared.pricing).length > 0 && typeof baseModelPricingFn !== 'function') {
      const m = String(args?.model || '').toLowerCase();
      let bestKey = '';
      let matchedRule;
      for (const [k, rule] of Object.entries(prefsV2.shared.pricing)) {
        if (!k || !m.includes(k.toLowerCase()) || k.length <= bestKey.length) continue;
        bestKey = k;
        matchedRule = rule;
      }
      if (bestKey) {
        if (matchedRule === null) return { status: 'unconfigured', costUsd: null };
        if (matchedRule.free) return { status: 'free', costUsd: 0 };
        const inRate = Number(matchedRule.inputPer1M ?? matchedRule.input);
        const cacheRate = Number(matchedRule.cacheReadPer1M ?? matchedRule.cacheRead ?? 0);
        const outRate = Number(matchedRule.outputPer1M ?? matchedRule.output);
        if (Number.isFinite(inRate) && Number.isFinite(outRate)) {
          const inTok = Number(args?.inputTokens || 0);
          const cacheTok = Number(args?.cacheReadTokens || 0);
          const outTok = Number(args?.outputTokens || 0);
          const cost = (inTok * inRate + cacheTok * cacheRate + outTok * outRate) / 1_000_000;
          return { status: 'priced', costUsd: Number(cost.toFixed(6)) };
        }
      }
      return { status: 'unconfigured', costUsd: null };
    }
    if (typeof baseModelPricingFn === 'function') {
      if (isV2) {
        return baseModelPricingFn(args, prefsV2?.shared?.pricing || {});
      }
      return baseModelPricingFn(args);
    }
    return { status: 'unconfigured', costUsd: null };
  };

  const resolveModelRate = (model) => {
    const v2Pricing = isV2 ? prefsV2?.shared?.pricing || {} : {};
    if (typeof baseResolveModelRateFn === 'function') {
      return baseResolveModelRateFn(model, v2Pricing);
    }
    if (isV2 && v2Pricing && Object.keys(v2Pricing).length > 0) {
      const m = String(model || '').toLowerCase();
      let bestKey = '';
      let matchedRule;
      for (const [k, rule] of Object.entries(v2Pricing)) {
        if (!k || !m.includes(k.toLowerCase()) || k.length <= bestKey.length) continue;
        bestKey = k;
        matchedRule = rule;
      }
      if (bestKey) {
        if (matchedRule === null) return { status: 'unconfigured', input: null, cacheRead: null, output: null, free: false };
        if (matchedRule.free) return { status: 'free', input: 0, cacheRead: 0, output: 0, free: true };
        const inRate = Number(matchedRule.inputPer1M ?? matchedRule.input);
        const cacheRate = Number(matchedRule.cacheReadPer1M ?? matchedRule.cacheRead ?? 0);
        const outRate = Number(matchedRule.outputPer1M ?? matchedRule.output);
        if (Number.isFinite(inRate) && Number.isFinite(outRate)) {
          return {
            status: 'priced',
            input: inRate,
            cacheRead: Number.isFinite(cacheRate) ? cacheRate : 0,
            output: outRate,
            free: false,
          };
        }
        return { status: 'unconfigured', input: null, cacheRead: null, output: null, free: false };
      }
    }
    return resolveCallPricingRule(model);
  };

  if (isV2) {
    const storedHash = store.getMeta('pricing_config_hash');
    if (!storedHash) {
      store.setMeta('pricing_config_hash', prefsV2.shared.pricingConfigHash);
    }
  }

  let closed = false;
  let lastSyncedActiveId = null;
  let lastSyncError = null;
  let indexingState = {
    running: false,
    indexed: 0,
    total: 0,
    completedAtMs: null,
  };
  let backfillTimer = null;
  let backfillQueue = [];
  let pricingRecomputeTimer = null;
  let lastPricingRecomputeMetrics = {
    transcriptReadBytes: 0,
    recomputedSessions: 0,
    recomputedRequests: 0,
    pricingConfigHash: isV2 ? prefsV2.shared.pricingConfigHash : null,
    mode: 'none',
  };
  let revCounter = 1;
  let changeSeq = 1;
  const changeWaiters = new Set(); // Set<() => void>
  const consumerViews = new Map(); // leaseId -> { leaseId, kind, followMode, pinnedConversationId, resolvedConversationId, visible, lastPolledAtMs, lastAccessMs }
  const convCache = new Map(); // convId -> { sig, lastParsedAtMs }
  const incompleteTailSet = new Set(); // convIds currently having an unclosed trailing line
  const gitCache = new Map(); // convId -> { expiresAt, value }
  let lastSyncMetrics = {
    mode: 'none',
    conversationId: null,
    readBytes: 0,
    transcriptReadBytes: 0,
    parseReadBytes: 0,
    headCheckReadBytes: 0,
    writtenRequestRows: 0,
    metadataUpdated: false,
    elapsedMs: 0,
  };

  const makeSyncMetrics = (
    mode,
    conversationId,
    t0,
    { parseReadBytes = 0, headCheckReadBytes = 0, writtenRequestRows = 0, metadataUpdated = false } = {}
  ) => {
    const transcriptReadBytes = parseReadBytes + headCheckReadBytes;
    return {
      mode,
      conversationId,
      readBytes: transcriptReadBytes,
      transcriptReadBytes,
      parseReadBytes,
      headCheckReadBytes,
      writtenRequestRows,
      metadataUpdated: Boolean(metadataUpdated),
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
    };
  };

  const resolveAnnotationMeta = (conversationId, existingSess = null, knownSession = null) => {
    const ann = readConversationAnnotation(conversationId, pathOpts);
    const hasKnownTitle = Boolean(knownSession?.title && String(knownSession.title).trim());
    const nextTitle = ann?.title
      ? sanitizeDisplayTitle(ann.title, 80)
      : existingSess?.title_source === 'annotation'
        ? sanitizeDisplayTitle(hasKnownTitle ? knownSession.title : conversationId, 80)
        : existingSess?.title
          ? sanitizeDisplayTitle(existingSess.title, 80)
          : sanitizeDisplayTitle(hasKnownTitle ? knownSession.title : conversationId, 80);
    const nextTitleSource = ann?.title
      ? 'annotation'
      : existingSess?.title_source === 'annotation'
        ? hasKnownTitle
          ? 'transcript'
          : 'id'
        : existingSess?.title_source || (hasKnownTitle ? 'transcript' : 'id');
    const nextLastViewMs = ann?.lastViewMs
      ? ann.lastViewMs
      : knownSession?.lastViewMs
        ? knownSession.lastViewMs
        : existingSess?.last_view_ms || 0;
    const annChanged = Boolean(
      existingSess &&
        ((nextTitle || '') !== (existingSess.title || '') ||
          (nextTitleSource || '') !== (existingSess.title_source || '') ||
          Number(nextLastViewMs || 0) !== Number(existingSess.last_view_ms || 0))
    );
    return { ann, nextTitle, nextTitleSource, nextLastViewMs, annChanged };
  };

  const applyAnnotationUpdateIfNeeded = (conversationId, existingSess, knownSession = null) => {
    if (!existingSess) return { updated: false, sess: null };
    const info = resolveAnnotationMeta(conversationId, existingSess, knownSession);
    if (!info.annChanged) return { updated: false, sess: existingSess, info };
    store.updateSessionAnnotation(conversationId, {
      title: info.nextTitle,
      titleSource: info.nextTitleSource,
      lastViewMs: info.nextLastViewMs,
      updatedAtMs: Date.now(),
    });
    bumpRev();
    return { updated: true, sess: store.getSession(conversationId), info };
  };

  const notifyChangeWaiters = () => {
    if (changeWaiters.size === 0) return;
    const waiters = [...changeWaiters];
    changeWaiters.clear();
    for (const wake of waiters) {
      try {
        wake();
      } catch {
        // ignore
      }
    }
  };

  const bumpRev = () => {
    revCounter++;
    changeSeq++;
    notifyChangeWaiters();
  };

  const registerConsumer = ({ leaseId, kind = 'desktop', followMode = null, pinnedConversationId = undefined, visible = true } = {}) => {
    if (!leaseId) return null;
    const defaultMode = isV2
      ? kind === 'mcp-app'
        ? prefsV2.mcpApp.defaultFollowMode
        : prefsV2.desktop.followMode
      : prefs.followMode;
    const defaultPin = isV2
      ? kind === 'mcp-app'
        ? prefsV2.mcpApp.pinnedConversationId
        : prefsV2.desktop.pinnedConversationId
      : prefs.pinnedConversationId;
    const view = {
      leaseId: String(leaseId),
      kind: kind === 'mcp-app' ? 'mcp-app' : 'desktop',
      followMode: followMode === 'view' || followMode === 'recent' || followMode === 'pin' ? followMode : defaultMode,
      pinnedConversationId: pinnedConversationId !== undefined ? (pinnedConversationId ? path.basename(String(pinnedConversationId)) : null) : defaultPin,
      resolvedConversationId: null,
      visible: visible !== false,
      lastPolledAtMs: 0,
      lastAccessMs: Date.now(),
    };
    consumerViews.set(view.leaseId, view);
    return view;
  };

  const unregisterConsumer = (leaseId) => {
    if (!leaseId) return false;
    const deleted = consumerViews.delete(String(leaseId));
    if (deleted) {
      recomputeWatcherTargets();
    }
    return deleted;
  };

  const getConsumerView = (leaseId) => {
    if (!leaseId) return null;
    return consumerViews.get(String(leaseId)) || null;
  };

  const updateConsumerView = (leaseId, patch = {}) => {
    const view = consumerViews.get(String(leaseId));
    if (!view) return null;
    if (patch.followMode === 'view' || patch.followMode === 'recent' || patch.followMode === 'pin') {
      view.followMode = patch.followMode;
    }
    if (patch.pinnedConversationId !== undefined) {
      view.pinnedConversationId = patch.pinnedConversationId ? path.basename(String(patch.pinnedConversationId)) : null;
    }
    if (patch.visible !== undefined) {
      view.visible = Boolean(patch.visible);
    }
    view.lastAccessMs = Date.now();
    recomputeWatcherTargets();
    bumpRev();
    return view;
  };

  const recomputeWatcherTargets = () => {
    if (closed) return;
    if (consumerViews.size === 0) {
      if (lastSyncedActiveId) {
        const tPath = findTranscriptPath(lastSyncedActiveId, pathOpts);
        const dbPath = findNativeConversationDbPath(lastSyncedActiveId, pathOpts);
        watcher.syncWatchedTargets([{ conversationId: lastSyncedActiveId, transcriptPath: tPath, dbPath, refCount: 1, visible: true, lastAccessMs: Date.now() }]);
      }
      return;
    }
    const targets = [];
    for (const view of consumerViews.values()) {
      const cid = view.followMode === 'pin' && view.pinnedConversationId ? view.pinnedConversationId : view.resolvedConversationId;
      if (!cid) continue;
      targets.push({
        conversationId: cid,
        transcriptPath: findTranscriptPath(cid, pathOpts),
        dbPath: findNativeConversationDbPath(cid, pathOpts),
        refCount: 1,
        visible: view.visible,
        lastAccessMs: view.lastAccessMs || Date.now(),
      });
    }
    watcher.syncWatchedTargets(targets);
  };

  const schedulePricingBackfill = (targetHash) => {
    if (!isV2 || closed) return;
    if (pricingRecomputeTimer) clearTimeout(pricingRecomputeTimer);
    pricingRecomputeTimer = setTimeout(() => {
      pricingRecomputeTimer = null;
      if (closed) return;
      if (prefsV2.shared.pricingConfigHash !== targetHash) return;
      const staleIds = store.getStalePricingSessionIds(targetHash, 20);
      if (staleIds.length === 0) return;
      let totalReqs = 0;
      for (const cid of staleIds) {
        if (closed) break;
        const r = store.recomputeSessionPricing(cid, { modelPricingFn, pricingHash: targetHash });
        totalReqs += r.recomputedRequests || 0;
      }
      lastPricingRecomputeMetrics.recomputedSessions += staleIds.length;
      lastPricingRecomputeMetrics.recomputedRequests += totalReqs;
      bumpRev();
      if (store.getStalePricingSessionIds(targetHash, 1).length > 0) {
        schedulePricingBackfill(targetHash);
      }
    }, 50);
    pricingRecomputeTimer.unref?.();
  };

  const applyPricingRecompute = () => {
    if (!isV2) return;
    const newHash = prefsV2.shared.pricingConfigHash;
    store.setMeta('pricing_config_hash', newHash);
    const activeIds = new Set(watcher.getStatus().watchedConvIds || []);
    for (const view of consumerViews.values()) {
      if (view.resolvedConversationId) activeIds.add(view.resolvedConversationId);
      if (view.followMode === 'pin' && view.pinnedConversationId) activeIds.add(view.pinnedConversationId);
    }
    let syncReqs = 0;
    let syncSessions = 0;
    for (const cid of activeIds) {
      if (!store.getSession(cid)) continue;
      const r = store.recomputeSessionPricing(cid, { modelPricingFn, pricingHash: newHash });
      syncReqs += r.recomputedRequests || 0;
      syncSessions++;
    }
    lastPricingRecomputeMetrics = {
      transcriptReadBytes: 0, // Strictly 0 bytes read from original transcript (§10.3)
      recomputedSessions: syncSessions,
      recomputedRequests: syncReqs,
      pricingConfigHash: newHash,
      mode: 'sync_active_plus_async_backfill',
    };
    schedulePricingBackfill(newHash);
  };

  const ensureSessionsPricingFresh = (convIds = []) => {
    if (!isV2) return 0;
    const targetHash = prefsV2.shared.pricingConfigHash;
    let recomputedCount = 0;
    for (const cid of convIds) {
      const s = store.getSession(cid);
      if (s && s.pricing_hash !== targetHash) {
        const r = store.recomputeSessionPricing(cid, { modelPricingFn, pricingHash: targetHash });
        lastPricingRecomputeMetrics.recomputedSessions++;
        lastPricingRecomputeMetrics.recomputedRequests += r.recomputedRequests || 0;
        recomputedCount++;
      }
    }
    if (recomputedCount > 0) bumpRev();
    return recomputedCount;
  };

  const getDiscoveredSessions = ({ force = false } = {}) => {
    try {
      const list = discoverAllConversations({ ...pathOpts, force });
      return Array.isArray(list) ? list : [];
    } catch (err) {
      lastSyncError = redactSensitiveText(err?.message || String(err));
      return [];
    }
  };

  const enrichWithStoredView = (sessions) =>
    sessions.map((s) => {
      const stored = store.getSession(s.conversationId);
      const ann = s.lastViewMs ? { lastViewMs: s.lastViewMs, title: s.title || '' } : readConversationAnnotation(s.conversationId, pathOpts);
      const rawTitle = s.title || ann?.title || stored?.title || s.conversationId;
      return {
        ...s,
        lastViewMs: ann?.lastViewMs || stored?.last_view_ms || 0,
        title: sanitizeDisplayTitle(rawTitle, 80) || s.conversationId,
      };
    });

  const buildRequestRow = ({
    convId,
    step: s,
    seq,
    prevRow,
    prevPlannerStep,
    sliceSteps,
    prevPlannerIdx,
    curPlannerIdx,
    nativeMap,
    rootConversationId = convId,
    agentType = 'main',
    agentTag = null,
    wasTruncated = false,
  }) => {
    const inTok = s.inputTokens !== undefined ? s.inputTokens : null;
    const cacheTok = s.cacheReadTokens !== undefined ? s.cacheReadTokens : null;
    const outTok = s.outputTokens !== undefined ? s.outputTokens : null;
    const cacheKnown = cacheTok !== null && inTok !== null;
    const ctxTok = cacheKnown ? inTok + cacheTok : null;

    const cacheHitRate = cacheKnown && ctxTok > 0 ? cacheTok / ctxTok : null;
    const isFirst = seq === 1;
    const isZero = !isFirst && cacheKnown && cacheTok === 0 && inTok > 0;
    const deltaValid =
      !isFirst &&
      prevRow != null &&
      !wasTruncated &&
      s.stepIndex > prevRow.stepIndex &&
      ctxTok !== null &&
      prevRow.contextTokens !== null &&
      prevRow.contextTokens !== undefined;
    const deltaCtx = deltaValid ? ctxTok - prevRow.contextTokens : null;
    const tsMs = s.tsMs > 0 ? s.tsMs : s.createdAt ? Date.parse(s.createdAt) || 0 : 0;
    const gapMs = !isFirst && prevRow?.tsMs > 0 && tsMs > 0 ? Math.max(0, tsMs - prevRow.tsMs) : null;

    const curObj = {
      conversationId: convId,
      rootConversationId,
      agentType,
      agentTag,
      stepIndex: s.stepIndex,
      seqInConv: seq,
      model: s.model || null,
      createdAt: s.createdAt || null,
      tsMs: tsMs || null,
      inputTokens: inTok,
      cacheReadTokens: cacheTok,
      outputTokens: outTok,
      contextTokens: ctxTok,
      deltaContextTokens: deltaCtx,
      deltaValid,
      cacheHitRate,
      isFirstRequest: isFirst,
      isZeroHit: isZero,
      gapMsFromPrev: gapMs,
    };

    const diag = cacheDiagnosticsFn(prevRow, curObj, { wasTruncated }) || {};
    const nm = nativeMap?.get(s.stepIndex) || null;
    const durationMs = nm?.modelDurationMs ?? (s.reportedDurationMs > 0 ? s.reportedDurationMs : null);
    const ttftMs = nm?.ttftMs ?? (s.ttftMs > 0 ? s.ttftMs : null);
    const decodeMs =
      nm?.decodeDurationMs ??
      (durationMs != null && ttftMs != null && durationMs >= ttftMs ? Number((durationMs - ttftMs).toFixed(1)) : null);
    const effectiveTps =
      durationMs != null && durationMs > 0 && outTok != null && outTok > 0
        ? Number((outTok / (durationMs / 1000)).toFixed(1))
        : null;

    let batchDriver = null;
    let batchSummaryJson = null;
    if (typeof growthAnalyzer === 'function' && agentType === 'main' && !isFirst && prevPlannerStep) {
      try {
        const batch = growthAnalyzer({
          steps: sliceSteps,
          prevPlannerIdx,
          curPlannerIdx,
          prevPlannerStep,
        });
        if (batch) {
          batchDriver = sanitizeDisplayTitle(batch.primaryDriver || '', 64) || null;
          batchSummaryJson = JSON.stringify(batch);
        }
      } catch {
        // fail-open
      }
    }

    const pricingRes =
      typeof modelPricingFn === 'function'
        ? normalizePricingResult(
            modelPricingFn({ model: s.model, inputTokens: inTok, cacheReadTokens: cacheTok, outputTokens: outTok })
          )
        : { status: 'unconfigured', costUsd: null };

    return {
      row: {
        ...curObj,
        cacheDiagCode: diag.code || null,
        cacheDiagObserved: sanitizeDisplayTitle(diag.observed || '', 240),
        cacheDiagNote: sanitizeDisplayTitle(diag.note || '', 240),
        durationMs,
        ttftMs,
        decodeMs,
        effectiveTps,
        thinkingTokens: nm?.thinkingTokens ?? null,
        contentTokens: nm?.contentTokens ?? null,
        thinkingExact: nm?.thinkingTokens != null,
        timingSource: nm ? 'native_db' : s.reportedDurationMs > 0 ? 'transcript_fallback' : 'estimated',
        estimatedCostUsd: pricingRes.costUsd,
        pricingStatus: pricingRes.status,
        batchPrimaryDriver: batchDriver,
        batchSummaryJson,
      },
      curObj,
    };
  };

  const buildRequestRowsFromSteps = (
    convId,
    steps,
    nativeMap,
    { rootConversationId = convId, agentType = 'main', agentTag = null, wasTruncated = false } = {}
  ) => {
    const plannerEntries = [];
    for (let i = 0; i < steps.length; i++) {
      if (isPlannerWithTokens(steps[i])) {
        plannerEntries.push({ step: steps[i], arrIdx: i });
      }
    }

    const rows = [];
    let seq = 0;
    let prevRow = null;
    let prevArrIdx = -1;

    for (const { step: s, arrIdx } of plannerEntries) {
      seq++;
      const built = buildRequestRow({
        convId,
        step: s,
        seq,
        prevRow,
        prevPlannerStep: prevArrIdx >= 0 ? steps[prevArrIdx] : null,
        sliceSteps: steps,
        prevPlannerIdx: prevArrIdx,
        curPlannerIdx: arrIdx,
        nativeMap,
        rootConversationId,
        agentType,
        agentTag,
        wasTruncated,
      });
      rows.push(built.row);
      prevRow = built.curObj;
      prevArrIdx = arrIdx;
    }

    const pendingSteps =
      prevArrIdx >= 0
        ? steps
            .slice(prevArrIdx + 1)
            .slice(-24)
            .map(sanitizePendingStepForCursor)
            .filter(Boolean)
        : [];
    const lastPlannerSummary = prevArrIdx >= 0 ? sanitizePendingStepForCursor(steps[prevArrIdx]) : null;
    const lastStep = steps.length > 0 ? steps[steps.length - 1] : null;
    const stepsTracker = updateStepsTrackerFromSteps(null, steps);

    return {
      rows,
      seq,
      prevRow,
      lastPlannerSummary,
      pendingSteps,
      lastStepStatus: lastStep?.status || null,
      stepsTracker,
    };
  };

  const buildNativeIncompleteList = (rows, nativeMap) => {
    const incomplete = [];
    const tail = rows.slice(-8);
    for (const r of tail) {
      const idx = r.stepIndex ?? r.step_index;
      const nm = nativeMap?.get(idx);
      if (!nm || nm.modelDurationMs == null || nm.thinkingTokens == null) {
        incomplete.push(idx);
      }
    }
    return incomplete;
  };

  const getNodeMetricsFromStore = (convId) => {
    const sess = store.getSession(convId);
    if (!sess) return null;
    const reqs = store.getRequests(convId, { agentType: 'main' });
    const firstReq = reqs[0] || null;
    const lastReq = reqs.length > 0 ? reqs[reqs.length - 1] : null;
    return {
      model: sess.last_model || sess.first_model || null,
      title: sess.title || null,
      startTokens: firstReq?.context_tokens ?? null,
      endTokens: lastReq?.context_tokens ?? null, // strictly end, NEVER peak!
      peakTokens: sess.peak_context_tokens ?? null,
      limitTokens: resolveModelLimit(sess.last_model || '', prefs.customModelLimits),
      requestCount: Number(sess.request_count || 0),
      weightedCacheRate: sess.weighted_cache_rate,
      midZeroHitCount: Number(sess.mid_zero_hit_count || 0),
      createdAtMs: firstReq?.ts_ms ?? null,
    };
  };

  const syncConversation = (conversationId, { force = false, includeSubagents = true, knownSession = null } = {}) => {
    if (!conversationId || closed) return null;
    const t0 = performance.now();
    const tPath = knownSession?.transcriptPath || findTranscriptPath(conversationId, pathOpts);
    if (!tPath) return null;
    const st = safeFileStat(tPath);
    if (!st) return null;

    const native = loadNativeStepMetricsDetailed(conversationId, pathOpts);
    const sig = `${st.mtimeMs}:${st.size}|${native.sig}`;
    const existingCursor = store.getCursor(conversationId);
    const existingSess = store.getSession(conversationId);
    const inoStr = st.ino != null && st.ino !== 0 ? String(st.ino) : null;
    const birthtimeMs = st.birthtimeMs != null && st.birthtimeMs > 0 ? st.birthtimeMs : null;

    const persistedSizeMatch = Boolean(existingCursor && st.size === Number(existingCursor.file_size || 0));
    const persistedOffsetComplete = Boolean(existingCursor && Number(existingCursor.byte_offset || 0) === st.size);
    const persistedMtimeMatch = Boolean(
      existingCursor &&
        existingCursor.mtime_ms != null &&
        Math.abs(Number(st.mtimeMs || 0) - Number(existingCursor.mtime_ms || 0)) <= 1
    );
    const persistedInoMatch = Boolean(
      existingCursor && (!existingCursor.file_ino || !inoStr || existingCursor.file_ino === inoStr)
    );
    const persistedBirthtimeMatch = Boolean(
      existingCursor &&
        (!existingCursor.birthtime_ms || !birthtimeMs || Math.abs(birthtimeMs - Number(existingCursor.birthtime_ms)) <= 1)
    );
    const persistedHasHeadHash = Boolean(existingCursor && existingCursor.head_hash);
    const hasValidCursorState = (() => {
      if (!existingCursor || !existingCursor.last_req_json) return false;
      try {
        const parsedState = JSON.parse(existingCursor.last_req_json);
        return Boolean(parsedState && Number.isInteger(parsedState.seq) && parsedState.seq >= 0);
      } catch {
        return false;
      }
    })();

    const metadataUnchanged = Boolean(
      existingSess &&
        existingCursor &&
        persistedHasHeadHash &&
        hasValidCursorState &&
        persistedSizeMatch &&
        persistedOffsetComplete &&
        persistedMtimeMatch &&
        persistedInoMatch &&
        persistedBirthtimeMatch
    );

    const runNativePatch = (headHashToKeep, headCheckReadBytesUsed) => {
      const incompleteIdxs = (() => {
        try {
          const parsed = JSON.parse(existingCursor.native_incomplete_json || '[]');
          return Array.isArray(parsed) ? new Set(parsed) : new Set();
        } catch {
          return new Set();
        }
      })();
      const prevMaxIdx = Number(existingCursor.native_max_idx ?? -1);
      const existingReqs = store.getRequests(conversationId, { agentType: 'main' });
      const patches = [];
      for (const r of existingReqs) {
        if (r.step_index <= prevMaxIdx && !incompleteIdxs.has(r.step_index)) continue;
        const nm = native.map.get(r.step_index);
        if (!nm) continue;
        const outTok = r.output_tokens;
        const durationMs = nm.modelDurationMs ?? r.duration_ms;
        const ttftMs = nm.ttftMs ?? r.ttft_ms;
        const decodeMs =
          nm.decodeDurationMs ??
          (durationMs != null && ttftMs != null && durationMs >= ttftMs ? Number((durationMs - ttftMs).toFixed(1)) : r.decode_ms);
        const effectiveTps =
          durationMs != null && durationMs > 0 && outTok != null && outTok > 0
            ? Number((outTok / (durationMs / 1000)).toFixed(1))
            : r.effective_tps;
        patches.push({
          callUid: r.call_uid,
          durationMs,
          ttftMs,
          decodeMs,
          effectiveTps,
          thinkingTokens: nm.thinkingTokens ?? r.thinking_tokens,
          contentTokens: nm.contentTokens ?? r.content_tokens,
          thinkingExact: nm.thinkingTokens != null,
          timingSource: 'native_db',
        });
      }
      const { writtenRows } = store.patchRequestNativeMetrics(patches);
      const agg = store.computeSessionAggregate(conversationId);
      const annInfo = resolveAnnotationMeta(conversationId, existingSess, knownSession);
      store.upsertSession({
        conversationId,
        title: annInfo.nextTitle,
        titleSource: annInfo.nextTitleSource,
        lastViewMs: annInfo.nextLastViewMs || null,
        transcriptMtimeMs: st.mtimeMs,
        transcriptSize: st.size,
        parsedOffset: existingCursor.byte_offset,
        wasTruncated: Boolean(existingSess.was_truncated),
        ...agg,
        subagentCount: existingSess.subagent_count || 0,
        timingQuality: native.quality,
        nativeDbSig: native.sig,
        lastStepStatus: existingSess.last_step_status,
        stepsTrackerJson: existingSess.steps_tracker_json,
        updatedAtMs: Date.now(),
      });
      const newIncomplete = buildNativeIncompleteList(
        existingReqs.map((r) => ({ stepIndex: r.step_index })),
        native.map
      );
      store.upsertCursor({
        conversationId,
        fileSize: st.size,
        byteOffset: existingCursor.byte_offset,
        mtimeMs: st.mtimeMs,
        headHash: headHashToKeep,
        fileIno: inoStr,
        birthtimeMs,
        truncatedCount: existingCursor.truncated_count || 0,
        lastStepIndex: existingCursor.last_step_index ?? -1,
        lastReqJson: existingCursor.last_req_json,
        nativeMaxIdx: native.maxIdx,
        nativeIncompleteJson: JSON.stringify(newIncomplete),
        updatedAtMs: Date.now(),
      });
      convCache.set(conversationId, { sig, lastParsedAtMs: Date.now() });
      bumpRev();
      lastSyncMetrics = makeSyncMetrics('native_patch', conversationId, t0, {
        parseReadBytes: 0,
        headCheckReadBytes: headCheckReadBytesUsed,
        writtenRequestRows: writtenRows,
        metadataUpdated: annInfo.annChanged,
      });
      return store.getSession(conversationId);
    };

    // Case A: Completely unchanged against PERSISTED cursor (works across cold restarts, 0 transcript bytes read!)
    if (!force && metadataUnchanged && native.sig === existingSess.native_db_sig) {
      const annRes = applyAnnotationUpdateIfNeeded(conversationId, existingSess, knownSession);
      convCache.set(conversationId, { sig, lastParsedAtMs: Date.now() });
      lastSyncMetrics = makeSyncMetrics(annRes.updated ? 'annotation_update' : 'unchanged', conversationId, t0, {
        parseReadBytes: 0,
        headCheckReadBytes: 0,
        writtenRequestRows: 0,
        metadataUpdated: annRes.updated,
      });
      return annRes.sess;
    }

    // Case B (fast, zero-read): Pure native DB update when transcript metadata is strictly unchanged
    if (!force && metadataUnchanged && native.sig !== existingSess.native_db_sig) {
      try {
        return runNativePatch(existingCursor.head_hash, 0);
      } catch (err) {
        lastSyncError = redactSensitiveText(err?.message || String(err));
        return existingSess || null;
      }
    }

    // Identity check (ONLY when existing cursor exists & not force, and metadata wasn't strictly unchanged)
    let headHash = null;
    let headCheckReadBytes = 0;
    if (!force && existingCursor && persistedHasHeadHash) {
      const headRes = computeFileHeadHashDetailed(tPath, 512);
      headHash = headRes.hash;
      headCheckReadBytes = headRes.bytesRead;
    }
    const sameFileIdentity = Boolean(
      existingCursor &&
        existingCursor.head_hash &&
        headHash &&
        existingCursor.head_hash === headHash &&
        persistedInoMatch
    );

    try {
      // Suspicious metadata (e.g. mtime changed) but headHash + size + offset + cursor verified identical
      if (!force && existingSess && existingCursor && hasValidCursorState && sameFileIdentity && persistedSizeMatch && persistedOffsetComplete) {
        if (native.sig !== existingSess.native_db_sig) {
          return runNativePatch(headHash, headCheckReadBytes);
        }
        // Update persisted mtime so subsequent cold restarts stay zero-read
        store.upsertCursor({
          conversationId,
          fileSize: st.size,
          byteOffset: existingCursor.byte_offset,
          mtimeMs: st.mtimeMs,
          headHash,
          fileIno: inoStr,
          birthtimeMs,
          truncatedCount: existingCursor.truncated_count || 0,
          lastStepIndex: existingCursor.last_step_index ?? -1,
          lastReqJson: existingCursor.last_req_json,
          nativeMaxIdx: native.maxIdx,
          nativeIncompleteJson: existingCursor.native_incomplete_json,
          updatedAtMs: Date.now(),
        });
        const annRes = applyAnnotationUpdateIfNeeded(conversationId, existingSess, knownSession);
        convCache.set(conversationId, { sig, lastParsedAtMs: Date.now() });
        lastSyncMetrics = makeSyncMetrics(annRes.updated ? 'annotation_update' : 'unchanged', conversationId, t0, {
          parseReadBytes: 0,
          headCheckReadBytes,
          writtenRequestRows: 0,
          metadataUpdated: annRes.updated,
        });
        return annRes.sess;
      }

      // Case C: True cursor incremental append fast path (reads ONLY newly appended bytes; honestly counts headCheckReadBytes!)
      const prevOffset = Number(existingCursor?.byte_offset || 0);
      if (
        !force &&
        existingSess &&
        existingCursor &&
        sameFileIdentity &&
        prevOffset > 0 &&
        st.size >= prevOffset &&
        existingCursor.last_req_json
      ) {
        let cursorState = null;
        try {
          cursorState = JSON.parse(existingCursor.last_req_json);
        } catch {
          cursorState = null;
        }
        if (cursorState && Number.isInteger(cursorState.seq)) {
          const inc = parseTranscriptIncremental(tPath, prevOffset);
          if (inc.hasIncompleteTail) incompleteTailSet.add(conversationId);
          else incompleteTailSet.delete(conversationId);

          const newSteps = inc.steps || [];
          const combinedForAnalysis = [];
          if (cursorState.lastPlannerSummary) {
            combinedForAnalysis.push(hydratePendingStep(cursorState.lastPlannerSummary));
          }
          if (Array.isArray(cursorState.pendingSteps)) {
            for (const ps of cursorState.pendingSteps) combinedForAnalysis.push(hydratePendingStep(ps));
          }
          const newStartIdx = combinedForAnalysis.length;
          for (const ns of newSteps) combinedForAnalysis.push(ns);

          let seq = cursorState.seq;
          let prevRow = cursorState.prevRow || null;
          let prevPlannerIdx = cursorState.lastPlannerSummary ? 0 : -1;
          const rowsToUpsert = [];

          for (let i = newStartIdx; i < combinedForAnalysis.length; i++) {
            const s = combinedForAnalysis[i];
            if (!isPlannerWithTokens(s)) continue;
            seq++;
            const built = buildRequestRow({
              convId: conversationId,
              step: s,
              seq,
              prevRow,
              prevPlannerStep: prevPlannerIdx >= 0 ? combinedForAnalysis[prevPlannerIdx] : null,
              sliceSteps: combinedForAnalysis,
              prevPlannerIdx,
              curPlannerIdx: i,
              nativeMap: native.map,
              rootConversationId: conversationId,
              agentType: 'main',
              wasTruncated: false,
            });
            rowsToUpsert.push(built.row);
            prevRow = built.curObj;
            prevPlannerIdx = i;
          }

          // Bounded tail recheck (<= 4 rows) for native timing arrival on recent rows
          let nativePatches = 0;
          if (native.sig !== existingSess.native_db_sig) {
            const tailRows = store.getLastMainRequests(conversationId, 4);
            const patches = [];
            for (const r of tailRows) {
              const nm = native.map.get(r.step_index);
              if (!nm) continue;
              const outTok = r.output_tokens;
              const durationMs = nm.modelDurationMs ?? r.duration_ms;
              const ttftMs = nm.ttftMs ?? r.ttft_ms;
              const decodeMs =
                nm.decodeDurationMs ??
                (durationMs != null && ttftMs != null && durationMs >= ttftMs
                  ? Number((durationMs - ttftMs).toFixed(1))
                  : r.decode_ms);
              const effectiveTps =
                durationMs != null && durationMs > 0 && outTok != null && outTok > 0
                  ? Number((outTok / (durationMs / 1000)).toFixed(1))
                  : r.effective_tps;
              patches.push({
                callUid: r.call_uid,
                durationMs,
                ttftMs,
                decodeMs,
                effectiveTps,
                thinkingTokens: nm.thinkingTokens ?? r.thinking_tokens,
                contentTokens: nm.contentTokens ?? r.content_tokens,
                thinkingExact: nm.thinkingTokens != null,
                timingSource: 'native_db',
              });
            }
            nativePatches = store.patchRequestNativeMetrics(patches).writtenRows;
          }

          let writtenRows = nativePatches;
          if (rowsToUpsert.length > 0) {
            writtenRows += store.upsertRequests(rowsToUpsert).writtenRows;
          }

          const newPending =
            prevPlannerIdx >= 0
              ? combinedForAnalysis
                  .slice(prevPlannerIdx + 1)
                  .slice(-24)
                  .map(sanitizePendingStepForCursor)
                  .filter(Boolean)
              : [];
          const newLastPlannerSummary =
            prevPlannerIdx >= 0 ? sanitizePendingStepForCursor(combinedForAnalysis[prevPlannerIdx]) : cursorState.lastPlannerSummary;
          const nextTracker = updateStepsTrackerFromSteps(cursorState.stepsTracker || null, newSteps);
          const lastStep = newSteps.length > 0 ? newSteps[newSteps.length - 1] : null;
          const nextStepStatus = lastStep?.status || existingSess.last_step_status || null;

          const subIds = includeSubagents ? discoverSubagentIds(newSteps, conversationId) : [];
          if (includeSubagents && subIds.length > 0) {
            for (const subId of subIds) {
              const subPath = findTranscriptPath(subId, pathOpts);
              if (!subPath) continue;
              const subParsed = parseTranscriptIncremental(subPath, 0);
              const subNative = loadNativeStepMetricsDetailed(subId, pathOpts);
              const subBuilt = buildRequestRowsFromSteps(subId, subParsed.steps, subNative.map, {
                rootConversationId: conversationId,
                agentType: 'sub',
                agentTag: subId.slice(0, 8),
              });
              if (subBuilt.rows.length > 0) {
                store.upsertRequests(subBuilt.rows, { replaceConversationId: subId });
              }
            }
          }

          const agg = store.computeSessionAggregate(conversationId);
          const annInfo = resolveAnnotationMeta(conversationId, existingSess, knownSession);
          const trackerJson = nextTracker ? JSON.stringify(nextTracker) : existingSess.steps_tracker_json;

          store.upsertSession({
            conversationId,
            title: annInfo.nextTitle,
            titleSource: annInfo.nextTitleSource,
            lastViewMs: annInfo.nextLastViewMs || null,
            transcriptMtimeMs: st.mtimeMs,
            transcriptSize: st.size,
            parsedOffset: inc.nextOffset,
            wasTruncated: Boolean(existingSess.was_truncated),
            ...agg,
            subagentCount: Math.max(existingSess.subagent_count || 0, subIds.length),
            timingQuality: native.quality,
            nativeDbSig: native.sig,
            lastStepStatus: nextStepStatus,
            stepsTrackerJson: trackerJson,
            updatedAtMs: Date.now(),
          });

          const nextCursorState = {
            seq,
            prevRow,
            lastPlannerSummary: newLastPlannerSummary,
            pendingSteps: newPending,
            stepsTracker: nextTracker,
          };
          const tailForIncomplete = store.getLastMainRequests(conversationId, 8).map((r) => ({ stepIndex: r.step_index }));
          store.upsertCursor({
            conversationId,
            fileSize: st.size,
            byteOffset: inc.nextOffset,
            mtimeMs: st.mtimeMs,
            headHash,
            fileIno: inoStr,
            birthtimeMs,
            truncatedCount: existingCursor.truncated_count || 0,
            lastStepIndex: prevRow?.stepIndex ?? existingCursor.last_step_index ?? -1,
            lastReqJson: JSON.stringify(nextCursorState),
            nativeMaxIdx: native.maxIdx,
            nativeIncompleteJson: JSON.stringify(buildNativeIncompleteList(tailForIncomplete, native.map)),
            updatedAtMs: Date.now(),
          });

          convCache.set(conversationId, { sig, lastParsedAtMs: Date.now() });
          bumpRev();
          lastSyncMetrics = makeSyncMetrics('incremental', conversationId, t0, {
            parseReadBytes: inc.bytesRead,
            headCheckReadBytes,
            writtenRequestRows: writtenRows,
            metadataUpdated: annInfo.annChanged,
          });
          return store.getSession(conversationId);
        }
      }

      // Case D: Controlled full rebuild (first index, force=true, truncate, corrupt cursor, or identity mismatch)
      const parsed = parseTranscriptIncremental(tPath, 0);
      if (parsed.hasIncompleteTail) incompleteTailSet.add(conversationId);
      else incompleteTailSet.delete(conversationId);

      const finalHeadHash = headHash || parsed.headHash || null;
      const wasTruncated =
        Boolean(parsed.wasReset) ||
        Boolean(existingCursor && st.size < Number(existingCursor.file_size || 0)) ||
        Boolean(existingCursor?.head_hash && finalHeadHash && existingCursor.head_hash !== finalHeadHash) ||
        Boolean(existingCursor?.file_ino && inoStr && existingCursor.file_ino !== inoStr);

      const built = buildRequestRowsFromSteps(conversationId, parsed.steps, native.map, {
        rootConversationId: conversationId,
        agentType: 'main',
        wasTruncated: false,
      });

      const subIds = includeSubagents ? discoverSubagentIds(parsed.steps, conversationId) : [];
      if (includeSubagents && subIds.length > 0) {
        for (const subId of subIds) {
          const subPath = findTranscriptPath(subId, pathOpts);
          if (!subPath) continue;
          const subParsed = parseTranscriptIncremental(subPath, 0);
          const subNative = loadNativeStepMetricsDetailed(subId, pathOpts);
          const subBuilt = buildRequestRowsFromSteps(subId, subParsed.steps, subNative.map, {
            rootConversationId: conversationId,
            agentType: 'sub',
            agentTag: subId.slice(0, 8),
          });
          if (subBuilt.rows.length > 0) {
            store.upsertRequests(subBuilt.rows, { replaceConversationId: subId });
          }
        }
      }

      const { writtenRows } = store.upsertRequests(built.rows, { replaceConversationId: conversationId });
      const agg = store.computeSessionAggregate(conversationId);
      const annInfo = resolveAnnotationMeta(conversationId, existingSess, knownSession);

      store.upsertSession({
        conversationId,
        title: annInfo.nextTitle,
        titleSource: annInfo.nextTitleSource,
        lastViewMs: annInfo.nextLastViewMs || null,
        transcriptMtimeMs: st.mtimeMs,
        transcriptSize: st.size,
        parsedOffset: parsed.nextOffset,
        wasTruncated: wasTruncated || Boolean(existingSess?.was_truncated),
        ...agg,
        subagentCount: subIds.length,
        timingQuality: native.quality,
        nativeDbSig: native.sig,
        lastStepStatus: built.lastStepStatus,
        stepsTrackerJson: built.stepsTracker ? JSON.stringify(built.stepsTracker) : null,
        updatedAtMs: Date.now(),
      });

      const cursorState = {
        seq: built.seq,
        prevRow: built.prevRow,
        lastPlannerSummary: built.lastPlannerSummary,
        pendingSteps: built.pendingSteps,
        stepsTracker: built.stepsTracker,
      };

      store.upsertCursor({
        conversationId,
        fileSize: st.size,
        byteOffset: parsed.nextOffset,
        mtimeMs: st.mtimeMs,
        headHash: finalHeadHash,
        fileIno: inoStr,
        birthtimeMs,
        truncatedCount: (existingCursor?.truncated_count || 0) + (wasTruncated ? 1 : 0),
        lastStepIndex: built.prevRow?.stepIndex ?? -1,
        lastReqJson: JSON.stringify(cursorState),
        nativeMaxIdx: native.maxIdx,
        nativeIncompleteJson: JSON.stringify(buildNativeIncompleteList(built.rows, native.map)),
        updatedAtMs: Date.now(),
      });

      convCache.set(conversationId, { sig, lastParsedAtMs: Date.now() });
      bumpRev();
      lastSyncMetrics = makeSyncMetrics('full', conversationId, t0, {
        parseReadBytes: parsed.bytesRead,
        headCheckReadBytes,
        writtenRequestRows: writtenRows,
        metadataUpdated: true,
      });
      return store.getSession(conversationId);
    } catch (err) {
      lastSyncError = redactSensitiveText(err?.message || String(err));
      return existingSess || null;
    }
  };

  /**
   * Refresh ONLY annotation metadata (title / title_source / last_view_ms) for all stored sessions
   * whose .pbtxt changed — ZERO transcript reads and ZERO request row rewrites.
   */
  const syncAnnotationChanges = (sessions) => {
    let updated = 0;
    for (const s of sessions) {
      const stored = store.getSession(s.conversationId);
      if (!stored) continue;
      const annRes = applyAnnotationUpdateIfNeeded(s.conversationId, stored, s);
      if (annRes.updated) updated++;
    }
    return updated;
  };

  /**
   * Detect any older/resurrected sessions (#51+) whose annotation OR transcript mtime/size changed
   * since last index and refresh them incrementally without blocking the foreground snapshot.
   */
  const syncChangedSessions = (sessions, { maxImmediate = 5 } = {}) => {
    syncAnnotationChanges(sessions);
    let synced = 0;
    for (const s of sessions) {
      if (synced >= maxImmediate) break;
      const stored = store.getSession(s.conversationId);
      if (!stored) continue;
      if (
        Number(s.size) !== Number(stored.transcript_size || 0) ||
        Math.abs(Number(s.mtimeMs || 0) - Number(stored.transcript_mtime_ms || 0)) > 1
      ) {
        syncConversation(s.conversationId, { includeSubagents: false, knownSession: s });
        synced++;
      }
    }
  };

  const resolveActive = (overrideConvId = null, { forceDiscover = false, leaseId = null, ephemeral = false, followModeOverride = null } = {}) => {
    const rawSessions = getDiscoveredSessions({ force: forceDiscover });
    const sessions = enrichWithStoredView(rawSessions);
    const latestViewed = peekLatestViewedAnnotation(pathOpts);

    const view = leaseId ? consumerViews.get(String(leaseId)) || null : null;
    const effectiveMode = followModeOverride || (view ? view.followMode : prefs.followMode);
    const effectivePin = view ? view.pinnedConversationId : prefs.pinnedConversationId;

    const target = overrideConvId
      ? resolveFollowTarget({ mode: 'pin', pinnedId: overrideConvId, sessions, latestViewed })
      : resolveFollowTarget({
          mode: effectiveMode,
          pinnedId: effectivePin,
          sessions,
          latestViewed,
        });

    if (target.conversationId && !target.missingPinned) {
      const match = sessions.find((s) => s.conversationId === target.conversationId) || null;
      syncConversation(target.conversationId, { knownSession: match });
      // Ephemeral queries MUST NEVER modify consumerViews or steal watcher targets (P1-06)
      if (!ephemeral) {
        if (view) {
          const changed = view.resolvedConversationId !== target.conversationId;
          view.resolvedConversationId = target.conversationId;
          view.lastPolledAtMs = Date.now();
          view.lastAccessMs = Date.now();
          if (changed) {
            recomputeWatcherTargets();
          }
        } else if (lastSyncedActiveId !== target.conversationId) {
          lastSyncedActiveId = target.conversationId;
          if (consumerViews.size === 0) {
            const tPath = target.transcriptPath || findTranscriptPath(target.conversationId, pathOpts);
            const dbPath = findNativeConversationDbPath(target.conversationId, pathOpts);
            watcher.setActiveTarget(target.conversationId, tPath, dbPath);
          } else {
            recomputeWatcherTargets();
          }
        }
      }
    }
    return { target, sessions, view };
  };

  const scheduleNextBackfillBatch = () => {
    if (closed || backfillQueue.length === 0) {
      indexingState.running = false;
      indexingState.completedAtMs = Date.now();
      return;
    }
    backfillTimer = setTimeout(() => {
      backfillTimer = null;
      if (closed) return;
      const batch = backfillQueue.splice(0, INDEX_BATCH_SIZE);
      for (const s of batch) {
        if (closed) break;
        syncConversation(s.conversationId, { includeSubagents: false, knownSession: s });
        indexingState.indexed++;
      }
      if (backfillQueue.length > 0) {
        scheduleNextBackfillBatch();
      } else {
        indexingState.running = false;
        indexingState.completedAtMs = Date.now();
        bumpRev();
      }
    }, INDEX_BATCH_DELAY_MS);
    backfillTimer.unref?.();
  };

  const startBackgroundBackfill = () => {
    const sessions = getDiscoveredSessions({ force: true });
    if (sessions.length === 0) {
      indexingState = { running: false, indexed: 0, total: 0, completedAtMs: Date.now() };
      return;
    }
    backfillQueue = sessions.slice();
    indexingState = { running: true, indexed: 0, total: sessions.length, completedAtMs: null };
    if (backfillTimer) clearTimeout(backfillTimer);
    scheduleNextBackfillBatch();
  };

  const watcher = createMonitorWatcher({
    appDataDir: getAppDataDir(pathOpts),
    pollIntervalMs: prefs.pollIntervalMs,
    idlePollIntervalMs: prefs.idlePollIntervalMs,
    onAnnotationChange: (fname) => {
      clearSessionTrackerCache();
      if (fname && String(fname).endsWith('.pbtxt')) {
        const cid = path.basename(String(fname), '.pbtxt');
        invalidateAnnotationCache(cid, pathOpts);
        const stored = store.getSession(cid);
        if (stored) {
          applyAnnotationUpdateIfNeeded(cid, stored, null);
        }
      } else {
        invalidateAnnotationCache(null, pathOpts);
      }
      const { sessions } = resolveActive(null, { forceDiscover: true });
      syncAnnotationChanges(sessions);
    },
    onBrainChange: () => {
      const { sessions } = resolveActive(null, { forceDiscover: true });
      syncChangedSessions(sessions);
    },
    onActiveTranscriptChange: (cid) => {
      syncConversation(cid || lastSyncedActiveId);
    },
    onActiveDbChange: (cid) => {
      syncConversation(cid || lastSyncedActiveId);
    },
    onEvictedPoll: (convIds) => {
      for (const cid of convIds || []) {
        syncConversation(cid);
      }
    },
    onPoll: () => {
      const { sessions } = resolveActive();
      syncChangedSessions(sessions);
    },
  });

  const getGitSummaryCached = (convId) => {
    if (!convId) return null;
    const now = Date.now();
    const cached = gitCache.get(convId);
    if (cached && now < cached.expiresAt) return cached.value;

    let projectDir = '';
    try {
      const registry = readSessionsRegistry(pathOpts);
      projectDir = registry[convId]?.projectDir || '';
    } catch {
      projectDir = '';
    }
    const summary = projectDir ? probeGitSummaryShort(projectDir) : null;
    gitCache.set(convId, { expiresAt: now + GIT_CACHE_TTL_MS, value: summary });
    return summary;
  };

  const evaluateAlerts = ({ sess, reqs, usedPct, limitTokens, usedTokens }) => {
    if (!sess) return null;
    if (!Array.isArray(reqs)) return null;
    const alerts = [];
    const convId = sess.conversation_id;
    const latestReq = reqs.length > 0 ? reqs[reqs.length - 1] : null;
    const warnPct = prefs.contextWarningPct ?? 75;

    if (usedPct != null && usedTokens != null && limitTokens > 0 && usedPct >= warnPct) {
      alerts.push({
        id: `ctx_warn:${convId}`,
        severity: usedPct >= 90 ? 'critical' : 'warning',
        code: 'context_high',
        title: `上下文占用 ${usedPct.toFixed(1)}%，已超过预警线 ${warnPct}%`,
        detail: `剩余约 ${Math.max(0, Math.round((limitTokens - usedTokens) / 1000))}K tokens`,
        conversationId: convId,
        targetStepIndex: latestReq?.step_index ?? null,
        targetCallUid: latestReq?.call_uid ?? null,
      });
    }

    if (sess.was_truncated) {
      alerts.push({
        id: `truncated:${convId}`,
        severity: 'warning',
        code: 'log_truncated',
        title: '检测到日志截断或文件替换',
        detail: '已受控重建当前会话缓存，历史差值对比可能不连续。',
        conversationId: convId,
        targetStepIndex: latestReq?.step_index ?? null,
        targetCallUid: latestReq?.call_uid ?? null,
      });
    }

    const recentAnomalies = reqs
      .slice(-12)
      .filter((r) => r.cache_diag_code === 'short_gap_miss_unknown' || r.cache_diag_code === 'model_changed' || r.cache_diag_code === 'context_shrunk')
      .slice(-3);
    for (const r of recentAnomalies) {
      alerts.push({
        id: `diag:${r.call_uid}`,
        severity: r.cache_diag_code === 'short_gap_miss_unknown' ? 'warning' : 'info',
        code: r.cache_diag_code,
        title:
          r.cache_diag_code === 'short_gap_miss_unknown'
            ? `步骤 #${r.step_index} 短间隔零命中/骤降`
            : r.cache_diag_code === 'model_changed'
              ? `步骤 #${r.step_index} 模型切换伴随缓存波动`
              : `步骤 #${r.step_index} 上下文明显回落`,
        detail: sanitizeDisplayTitle(r.cache_diag_observed || '', 160),
        conversationId: convId,
        targetStepIndex: r.step_index,
        targetCallUid: r.call_uid,
      });
    }

    if ((sess.cache_unknown_request_count || 0) > 0) {
      alerts.push({
        id: `cache_unknown:${convId}`,
        severity: 'info',
        code: 'cache_field_missing',
        title: `${sess.cache_unknown_request_count} 步缺少缓存字段`,
        detail: '已标为未知，不计入加权缓存率分母与中途零命中。',
        conversationId: convId,
        targetStepIndex: null,
        targetCallUid: null,
      });
    }

    return alerts;
  };

  const deriveIsActiveSignal = (convId, stored) => {
    if (incompleteTailSet.has(convId)) return true;
    const st = String(stored?.last_step_status || '').toUpperCase();
    if (st === 'IN_PROGRESS' || st === 'RUNNING' || st === 'PENDING') return true;
    if (st === 'DONE' || st === 'COMPLETED' || st === 'FINISHED') return false;
    return null;
  };

  const buildPrioritizedSessionList = (sessions, activeConvId) => {
    const pinnedId = prefs.pinnedConversationId || null;
    const byId = new Map(sessions.map((s) => [s.conversationId, s]));
    const picked = [];
    const seen = new Set();

    const pushId = (id) => {
      if (!id || seen.has(id)) return;
      const item = byId.get(id);
      if (!item) return;
      seen.add(id);
      picked.push(item);
    };

    pushId(activeConvId);
    pushId(pinnedId);

    for (const s of sessions) {
      if (picked.length >= SESSION_LIST_SNAPSHOT_LIMIT) break;
      pushId(s.conversationId);
    }

    return picked.slice(0, SESSION_LIST_SNAPSHOT_LIMIT).map((s) => {
      const stored = store.getSession(s.conversationId);
      return {
        conversationId: s.conversationId,
        title: sanitizeDisplayTitle(s.title || stored?.title || s.conversationId, 80) || s.conversationId,
        model: stored?.last_model || null,
        requestCount: stored ? Number(stored.request_count || 0) : null,
        latestContextTokens: stored?.latest_context_tokens ?? null,
        lastViewMs: s.lastViewMs || stored?.last_view_ms || 0,
        mtimeMs: s.mtimeMs || stored?.transcript_mtime_ms || 0,
        isActive: deriveIsActiveSignal(s.conversationId, stored),
      };
    });
  };

  const computeDataRev = ({ convId, sess, reqCount }) => {
    const sharedPrefsRev = isV2
      ? `${prefsV2.fieldRevs['shared.theme']}.${prefsV2.fieldRevs['shared.language']}.${prefsV2.fieldRevs['shared.tokenNumberFormat']}.${prefsV2.fieldRevs['shared.contextWarningPct']}.${prefsV2.fieldRevs['shared.modelLimits']}.${prefsV2.fieldRevs['shared.pricing']}.${prefsV2.fieldRevs['shared.cnyPerUsd']}.${prefsV2.fieldRevs['shared.statsCurrency']}`
      : `${prefs.contextWarningPct}`;
    const pHash = isV2 ? prefsV2.shared.pricingConfigHash.slice(0, 8) : 'v1';
    // Strictly scoped to convId + shared prefs so unrelated session B updates never invalidate session A's dataRev (§7.5)
    return crypto
      .createHash('sha1')
      .update(
        `${convId || ''}:${sess?.latest_context_tokens ?? 'null'}:${reqCount}:${sess?.total_input_tokens || 0}:${sess?.total_output_tokens || 0}:${sess?.total_cost_usd ?? 'null'}:${sharedPrefsRev}:${pHash}:${indexingState.indexed}:${sess?.title || ''}:${sess?.last_view_ms || 0}`
      )
      .digest('hex')
      .slice(0, 12);
  };

  const computeViewRev = ({ dataRev, followMode, pinnedConversationId }) => {
    const syncSeq = isV2 ? prefsV2.syncPinSeq : 0;
    return crypto
      .createHash('sha1')
      .update(`${dataRev}:${followMode || ''}:${pinnedConversationId || ''}:${syncSeq}`)
      .digest('hex')
      .slice(0, 12);
  };

  const checkRevision = (args = {}) => {
    const leaseId = args.leaseId || null;
    const ephemeral = Boolean(args.ephemeral);
    const { target, view } = resolveActive(args.conversationId || null, {
      leaseId,
      ephemeral,
      followModeOverride: args.followMode || null,
    });
    const convId = target.conversationId;
    const sess = convId ? store.getSession(convId) : null;
    const reqCount = Number(sess?.request_count || 0);
    const dataRev = computeDataRev({ convId, sess, reqCount });
    const effMode = target.mode || view?.followMode || prefs.followMode;
    const effPin = view ? view.pinnedConversationId : prefs.pinnedConversationId;
    const viewRev = computeViewRev({ dataRev, followMode: effMode, pinnedConversationId: effPin });
    const changed = args.sinceViewRev ? args.sinceViewRev !== viewRev : args.sinceDataRev ? args.sinceDataRev !== dataRev : true;
    return {
      ok: true,
      changed,
      seq: changeSeq,
      conversationId: convId || null,
      followMode: effMode,
      pinnedConversationId: effPin || null,
      dataRev,
      viewRev,
      syncPinSeq: isV2 ? prefsV2.syncPinSeq : 0,
    };
  };

  const waitForChange = async ({ leaseId = null, conversationId = null, ephemeral = false, sinceViewRev = null, timeoutMs = 4000, signal = null } = {}) => {
    const first = checkRevision({ leaseId, conversationId, ephemeral, sinceViewRev });
    if (first.changed || !timeoutMs || timeoutMs <= 0 || signal?.aborted) {
      return first;
    }
    const boundedMs = Math.max(100, Math.min(8000, Number(timeoutMs) || 4000));
    const deadline = Date.now() + boundedMs;
    while (!closed && !signal?.aborted && Date.now() < deadline) {
      const remainingMs = Math.max(20, deadline - Date.now());
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          changeWaiters.delete(finish);
          if (signal) signal.removeEventListener('abort', finish);
          resolve();
        };
        const t = setTimeout(finish, remainingMs);
        t.unref?.();
        changeWaiters.add(finish);
        if (signal) signal.addEventListener('abort', finish, { once: true });
      });
      if (closed) {
        return { ok: false, code: 'DAEMON_DRAINING', changed: false };
      }
      const next = checkRevision({ leaseId, conversationId, ephemeral, sinceViewRev });
      if (next.changed) return next;
    }
    return checkRevision({ leaseId, conversationId, ephemeral, sinceViewRev });
  };

  const getSnapshot = async (args = {}) => {
    const leaseId = args.leaseId || null;
    const ephemeral = Boolean(args.ephemeral);
    const { target, sessions, view } = resolveActive(args.conversationId || null, {
      leaseId,
      ephemeral,
      followModeOverride: args.followMode || null,
    });
    syncChangedSessions(sessions, { maxImmediate: 2 });
    const convId = target.conversationId;
    if (convId) ensureSessionsPricingFresh([convId]);
    const sess = convId ? store.getSession(convId) : null;
    const reqs = convId ? store.getRequests(convId, { agentType: 'main' }) : [];
    const latestReq = reqs.length > 0 ? reqs[reqs.length - 1] : null;
    const handoff =
      convId && typeof handoffReader === 'function'
        ? (() => {
            try {
              return handoffReader({ conversationId: convId, pathOpts, getNodeMetrics: getNodeMetricsFromStore });
            } catch {
              return null;
            }
          })()
        : null;

    const modelName = sess?.last_model || latestReq?.model || '';
    const limitTokens = resolveModelLimit(modelName, prefs.customModelLimits, handoff?.modelContextLimits);
    const usedTokens = sess?.latest_context_tokens ?? null;
    const usedPct = usedTokens !== null && limitTokens > 0 ? Number(((usedTokens / limitTokens) * 100).toFixed(1)) : null;
    const nowMs = Date.now();
    const lastReqTsMs = Number(latestReq?.ts_ms || 0);
    const elapsedMs = lastReqTsMs > 0 ? Math.max(0, nowMs - lastReqTsMs) : null;

    const dataRev = computeDataRev({ convId, sess, reqCount: reqs.length });
    const effMode = target.mode || view?.followMode || prefs.followMode;
    const effPin = view ? view.pinnedConversationId : prefs.pinnedConversationId;
    const viewRev = computeViewRev({ dataRev, followMode: effMode, pinnedConversationId: effPin });
    const revHash = view ? viewRev : dataRev;

    if (args.lastRev && (args.lastRev === revHash || args.lastRev === viewRev)) {
      return { ok: true, unchanged: true, rev: revHash, dataRev, viewRev, syncPinSeq: isV2 ? prefsV2.syncPinSeq : 0 };
    }

    const stepsTracker = (() => {
      if (!sess?.steps_tracker_json) return null;
      try {
        return formatStepsTracker(JSON.parse(sess.steps_tracker_json));
      } catch {
        return null;
      }
    })();

    const composition =
      latestReq && latestReq.context_tokens !== null
        ? {
            measured: {
              totalContextTokens: latestReq.context_tokens,
              inputTokens: latestReq.input_tokens,
              cacheReadTokens: latestReq.cache_read_tokens,
            },
            staticInventoryEstimate: null,
            unknownResidualTokens: null,
          }
        : null;

    const git = getGitSummaryCached(convId);
    const alerts = evaluateAlerts({ sess, reqs, usedPct, limitTokens, usedTokens });

    const effectivePrefsSnapshot = isV2 ? flattenPrefsV2ForLegacyView(prefsV2, view?.kind || 'desktop') : prefs;

    return {
      ok: true,
      rev: revHash,
      dataRev,
      viewRev,
      syncPinSeq: isV2 ? prefsV2.syncPinSeq : 0,
      isolated: true,
      prefs: effectivePrefsSnapshot,
      prefsV2: isV2 ? prefsV2 : null,
      follow: {
        mode: target.mode || effectivePrefsSnapshot.followMode,
        conversationId: target.conversationId || null,
        title: sanitizeDisplayTitle(target.title || '', 80),
        reason: target.reason || null,
        missingPinned: Boolean(target.missingPinned),
        lastViewMs: target.lastViewMs || 0,
      },
      sessionCount: sessions.length,
      indexing: { ...indexingState },
      watcher: watcher.getStatus(),
      lastSyncError,
      storeStats: store.getStats(),
      current: sess
        ? {
            conversationId: sess.conversation_id,
            title: sanitizeDisplayTitle(sess.title, 80),
            titleSource: sess.title_source,
            model: modelName,
            usedTokens,
            limitTokens,
            usedPct,
            peakContextTokens: sess.peak_context_tokens ?? null,
            firstTurnInputTokens: sess.first_turn_input_tokens ?? null,
            totalInputTokens: Number(sess.total_input_tokens || 0),
            totalCacheReadTokens: Number(sess.total_cache_read_tokens || 0),
            totalOutputTokens: Number(sess.total_output_tokens || 0),
            weightedCacheRate: sess.weighted_cache_rate,
            cacheKnownRequestCount: Number(sess.cache_known_request_count || 0),
            cacheUnknownRequestCount: Number(sess.cache_unknown_request_count || 0),
            midZeroHitCount: Number(sess.mid_zero_hit_count || 0),
            midZeroHitUncachedTokens: Number(sess.mid_zero_hit_uncached_tokens || 0),
            requestCount: Number(sess.request_count || 0),
            subagentCount: Number(sess.subagent_count || 0),
            timingQuality: sess.timing_quality || 'transcript_fallback',
            timedRequestCount: Number(sess.timed_request_count || 0),
            wasTruncated: Boolean(sess.was_truncated),
            lastReqTsMs: lastReqTsMs || null,
            elapsedMs,
            latestTtftMs: latestReq?.ttft_ms ?? null,
            latestTps: latestReq?.effective_tps ?? null,
            avgTps: sess.avg_tps ?? null,
            decodeTps: sess.decode_tps ?? null,
            latestTimingSource: latestReq?.timing_source || null,
            totalCostUsd: sess.total_cost_usd ?? null,
            pricingStatus: sess.pricing_status || 'unconfigured',
            pricedSubtotalUsd: sess.priced_subtotal_usd ?? null,
            pricedRequestCount: Number(sess.priced_request_count || 0),
            stepsTracker,
            git,
            alerts,
            composition,
            capabilities: {
              capsulePreviewEnabled: false,
              staticInventoryScanEnabled: false,
            },
          }
        : null,
      handoff,
      sessionList: buildPrioritizedSessionList(sessions, convId),
    };
  };

  const getAnalysis = async (args = {}) => {
    const convId = args.conversationId || resolveActive(null, { leaseId: args.leaseId || null, ephemeral: true }).target.conversationId;
    if (!convId) {
      return {
        ok: true,
        conversationId: null,
        steps: [],
        growthTop: [],
        uncachedTop: [],
        cacheEvents: [],
        subagents: [],
        avgTps: null,
        timedRequestCount: 0,
        cacheKnownRequestCount: 0,
        cacheUnknownRequestCount: 0,
        totalCostUsd: null,
        pricingStatus: 'unconfigured',
        pricedSubtotalUsd: null,
        pricedRequestCount: 0,
      };
    }
    syncConversation(convId, { force: Boolean(args.force) });
    ensureSessionsPricingFresh([convId]);
    const sess = store.getSession(convId);
    const rows = store.getRequests(convId, { agentType: 'main' });
    const subRows = store.getSubagentRequestsByRoot(convId);
    const onlyMid = Boolean(args.onlyMidTurn);

    const mapped = rows.map((r) => ({
      callUid: r.call_uid,
      stepIndex: r.step_index,
      seqInConv: r.seq_in_conv,
      model: r.model,
      createdAt: r.created_at,
      tsMs: r.ts_ms,
      inputTokens: r.input_tokens,
      cacheReadTokens: r.cache_read_tokens,
      outputTokens: r.output_tokens,
      contextTokens: r.context_tokens,
      deltaContextTokens: r.delta_context_tokens,
      deltaValid: Boolean(r.delta_valid),
      cacheHitRate: r.cache_hit_rate,
      isFirstRequest: Boolean(r.is_first_request),
      isZeroHit: Boolean(r.is_zero_hit),
      gapMsFromPrev: r.gap_ms_from_prev,
      cacheDiagCode: r.cache_diag_code,
      cacheDiagObserved: r.cache_diag_observed,
      cacheDiagNote: r.cache_diag_note,
      durationMs: r.duration_ms,
      ttftMs: r.ttft_ms,
      decodeMs: r.decode_ms,
      effectiveTps: r.effective_tps,
      thinkingTokens: r.thinking_tokens,
      contentTokens: r.content_tokens,
      thinkingExact: Boolean(r.thinking_exact),
      timingSource: r.timing_source,
      estimatedCostUsd: r.estimated_cost_usd,
      pricingStatus: r.pricing_status || 'unconfigured',
      batchPrimaryDriver: r.batch_primary_driver,
      batchSummary: r.batch_summary_json
        ? (() => {
            try {
              return JSON.parse(r.batch_summary_json);
            } catch {
              return null;
            }
          })()
        : null,
    }));

    const growthTop = mapped
      .filter((r) => r.seqInConv >= 2 && r.deltaValid && r.deltaContextTokens != null)
      .sort((a, b) => (b.deltaContextTokens ?? 0) - (a.deltaContextTokens ?? 0))
      .slice(0, 30);

    // Known inputTokens > 0 STILL enter uncachedTop even when cacheReadTokens is null (Contract §2.2!)
    const uncachedTop = mapped
      .filter((r) => (!onlyMid || !r.isFirstRequest) && r.inputTokens != null && r.inputTokens > 0)
      .sort((a, b) => b.inputTokens - a.inputTokens)
      .slice(0, 30);

    const cacheEvents = mapped.filter((r) => r.cacheDiagCode && r.cacheDiagCode !== 'first_request');

    const subMap = new Map();
    for (const sr of subRows) {
      const k = sr.conversation_id;
      const g = subMap.get(k) || {
        conversationId: k,
        agentTag: sr.agent_tag,
        requestCount: 0,
        totalInputTokens: 0,
        totalCacheReadTokens: 0,
        totalOutputTokens: 0,
        peakContextTokens: null,
      };
      g.requestCount++;
      if (sr.input_tokens != null) g.totalInputTokens += sr.input_tokens;
      if (sr.cache_read_tokens != null) g.totalCacheReadTokens += sr.cache_read_tokens;
      if (sr.output_tokens != null) g.totalOutputTokens += sr.output_tokens;
      if (sr.context_tokens != null && (g.peakContextTokens === null || sr.context_tokens > g.peakContextTokens)) {
        g.peakContextTokens = sr.context_tokens;
      }
      subMap.set(k, g);
    }

    const sessionModelAggMap = new Map();
    for (const r of rows) {
      const mKey = String(r.model || '').trim() || 'unknown';
      const entry = sessionModelAggMap.get(mKey) || {
        model: mKey,
        request_count: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        priced_subtotal_usd: 0,
        priced_count: 0,
        free_count: 0,
        unconfigured_count: 0,
      };
      entry.request_count++;
      if (r.input_tokens != null) entry.input_tokens += Number(r.input_tokens) || 0;
      if (r.cache_read_tokens != null) entry.cache_read_tokens += Number(r.cache_read_tokens) || 0;
      if (r.output_tokens != null) entry.output_tokens += Number(r.output_tokens) || 0;
      if (r.pricing_status === 'priced' && r.estimated_cost_usd != null) {
        entry.priced_count++;
        entry.priced_subtotal_usd += Number(r.estimated_cost_usd) || 0;
      } else if (r.pricing_status === 'free') {
        entry.free_count++;
      } else {
        entry.unconfigured_count++;
      }
      sessionModelAggMap.set(mKey, entry);
    }
    const sessionModelRows = [...sessionModelAggMap.values()].sort(
      (a, b) => b.priced_subtotal_usd - a.priced_subtotal_usd || b.request_count - a.request_count
    );
    const sessionCostBreakdown = buildCostBreakdown({
      modelRows: sessionModelRows,
      topSessionRows: [],
      resolveModelRateFn: resolveModelRate,
      cnyPerUsd: isV2 ? prefsV2.shared.cnyPerUsd : prefs.cnyPerUsd || 7.2,
      scope: 'session',
      meta: {
        conversationId: convId,
        title: sanitizeDisplayTitle(sess?.title || convId, 80),
        requestCount: rows.length,
        pricedRequestCount: Number(sess?.priced_request_count || 0),
        pricingStatus: sess?.pricing_status || 'unconfigured',
      },
    });

    return {
      ok: true,
      conversationId: convId,
      title: sanitizeDisplayTitle(sess?.title || convId, 80),
      timingQuality: sess?.timing_quality || 'transcript_fallback',
      timedRequestCount: Number(sess?.timed_request_count || 0),
      avgTps: sess?.avg_tps ?? null,
      decodeTps: sess?.decode_tps ?? null,
      cacheKnownRequestCount: Number(sess?.cache_known_request_count || 0),
      cacheUnknownRequestCount: Number(sess?.cache_unknown_request_count || 0),
      totalCostUsd: sess?.total_cost_usd ?? null,
      pricingStatus: sess?.pricing_status || 'unconfigured',
      pricedSubtotalUsd: sess?.priced_subtotal_usd ?? null,
      pricedRequestCount: Number(sess?.priced_request_count || 0),
      costBreakdown: sessionCostBreakdown,
      wasTruncated: Boolean(sess?.was_truncated),
      steps: mapped,
      growthTop,
      uncachedTop,
      cacheEvents,
      subagents: [...subMap.values()],
    };
  };

  const getHistory = async (args = {}) => {
    let res = store.listSessions({
      range: args.range || 'all',
      limit: args.limit ?? 30,
      offset: args.offset ?? 0,
      search: args.search || '',
      model: args.model || '',
      orderBy: args.orderBy || 'transcript_mtime_ms',
    });
    if (isV2 && res.rows.length > 0) {
      const recomputedCount = ensureSessionsPricingFresh(res.rows.map((r) => r.conversation_id));
      // Re-query ONLY when at least one row was actually stale and recomputed
      if (recomputedCount > 0) {
        res = store.listSessions({
          range: args.range || 'all',
          limit: args.limit ?? 30,
          offset: args.offset ?? 0,
          search: args.search || '',
          model: args.model || '',
          orderBy: args.orderBy || 'transcript_mtime_ms',
        });
      }
    }
    const costBreakdown = buildCostBreakdown({
      modelRows: res.modelBreakdownRows || [],
      topSessionRows: res.topSessionRows || [],
      resolveModelRateFn: resolveModelRate,
      cnyPerUsd: isV2 ? prefsV2.shared.cnyPerUsd : prefs.cnyPerUsd || 7.2,
      scope: 'filtered',
      meta: {
        range: args.range || 'all',
        search: args.search || '',
        model: args.model || '',
        sessionCount: res.total,
        requestCount: res.summaryBento?.requestCount || 0,
        pricedRequestCount: res.summaryBento?.pricedRequestCount || 0,
        pricingStatus: res.summaryBento?.pricingStatus || 'unconfigured',
      },
    });
    res.summaryBento = {
      ...res.summaryBento,
      costBreakdown,
    };
    const chains =
      typeof handoffReader === 'function'
        ? (() => {
            try {
              const hr = handoffReader({ listChains: true, pathOpts, getNodeMetrics: getNodeMetricsFromStore });
              return hr?.chains || [];
            } catch {
              return [];
            }
          })()
        : [];
    return {
      ok: true,
      total: res.total,
      hasMore: res.hasMore,
      summaryBento: res.summaryBento,
      indexing: { ...indexingState },
      sessions: res.rows.map((r) => ({
        conversationId: r.conversation_id,
        title: sanitizeDisplayTitle(r.title || r.conversation_id, 80),
        firstModel: r.first_model,
        lastModel: r.last_model,
        lastViewMs: r.last_view_ms,
        mtimeMs: r.transcript_mtime_ms,
        requestCount: r.request_count,
        peakContextTokens: r.peak_context_tokens,
        latestContextTokens: r.latest_context_tokens,
        totalInputTokens: r.total_input_tokens,
        totalCacheReadTokens: r.total_cache_read_tokens,
        totalOutputTokens: r.total_output_tokens,
        weightedCacheRate: r.weighted_cache_rate,
        cacheKnownRequestCount: Number(r.cache_known_request_count || 0),
        cacheUnknownRequestCount: Number(r.cache_unknown_request_count || 0),
        midZeroHitCount: r.mid_zero_hit_count,
        midZeroHitUncachedTokens: r.mid_zero_hit_uncached_tokens,
        avgTps: r.avg_tps ?? null,
        totalCostUsd: r.total_cost_usd ?? null,
        pricingStatus: r.pricing_status || 'unconfigured',
        pricedSubtotalUsd: r.priced_subtotal_usd ?? null,
        pricedRequestCount: Number(r.priced_request_count || 0),
        timingQuality: r.timing_quality,
      })),
      chains,
    };
  };

  const getVaultReadonly = async (args = {}) => {
    if (typeof vaultReadonlyFn === 'function') {
      return await vaultReadonlyFn(args, pathOpts);
    }
    return { ok: true, readonly: true, items: [], note: 'Read-only vault browser ready.' };
  };

  const managePrefs = async (args = {}) => {
    const opRes = normalizeRpcOp(args, { allowed: PREFS_OPS, defaultOp: 'get' });
    if (!opRes.ok) {
      return opRes;
    }
    const action = opRes.op;
    if (isV2) {
      if (action === 'set_visibility') {
        const view = args.leaseId ? consumerViews.get(String(args.leaseId)) : null;
        if (view) {
          view.visible = args.visible !== false;
          recomputeWatcherTargets();
        } else {
          watcher.setVisible(args.visible !== false);
        }
        const anyVisible = consumerViews.size === 0 ? args.visible !== false : [...consumerViews.values()].some((v) => v.visible);
        watcher.setVisible(anyVisible);
        return { ok: true, visible: args.visible !== false };
      }
      if (action === 'update') {
        if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) {
          return { ok: false, statusCode: 400, code: 'INVALID_PATCH', error: 'Prefs patch must be a plain object' };
        }
        const consumerKind = args.consumerKind === 'mcp-app' || args.consumerKind === 'desktop' ? args.consumerKind : null;
        const scope = args.scope || (consumerKind === 'mcp-app' ? 'mcpApp' : 'desktop');
        const casRes = updateMonitorPrefsV2Cas(
          {
            scope,
            patch: args.patch,
            baseFieldRevs: args.baseFieldRevs ?? null,
            consumerKind,
          },
          { ...pathOpts, basePrefs: prefsV2 }
        );
        if (!casRes.ok) {
          return casRes;
        }
        prefsV2 = casRes.prefs;
        prefs = flattenPrefsV2ForLegacyView(prefsV2, 'desktop');

        // Also update ONLY the issuing consumer's live view if its own scope changed
        if (args.leaseId && consumerViews.has(String(args.leaseId))) {
          const v = consumerViews.get(String(args.leaseId));
          const changed = new Set(casRes.changedKeys || []);
          if (v.kind === 'mcp-app') {
            if (changed.has('mcpApp.defaultFollowMode')) v.followMode = prefsV2.mcpApp.defaultFollowMode;
            if (changed.has('mcpApp.pinnedConversationId')) v.pinnedConversationId = prefsV2.mcpApp.pinnedConversationId;
          } else {
            if (changed.has('desktop.followMode')) v.followMode = prefsV2.desktop.followMode;
            if (changed.has('desktop.pinnedConversationId')) v.pinnedConversationId = prefsV2.desktop.pinnedConversationId;
          }
          recomputeWatcherTargets();
        }

        if (casRes.pricingChanged) {
          applyPricingRecompute();
        }
        bumpRev();
        return {
          ok: true,
          prefs: prefsV2,
          fieldRevs: casRes.fieldRevs,
          changedKeys: casRes.changedKeys,
          pricingChanged: casRes.pricingChanged,
          modelLimitsChanged: casRes.modelLimitsChanged,
        };
      }
      return { ok: true, prefs: prefsV2, fieldRevs: { ...prefsV2.fieldRevs }, syncPinSeq: prefsV2.syncPinSeq };
    }

    if (action === 'update' && args.patch && typeof args.patch === 'object') {
      prefs = saveMonitorPrefs(args.patch, { ...pathOpts, basePrefs: prefs });
      bumpRev();
      return { ok: true, prefs };
    }
    if (action === 'set_visibility') {
      watcher.setVisible(args.visible !== false);
      return { ok: true, visible: args.visible !== false };
    }
    return { ok: true, prefs };
  };

  const syncPinAll = ({ conversationId = null, followMode = 'view', baseSyncSeq } = {}) => {
    if (!isV2) {
      return { ok: false, statusCode: 400, code: 'UNSUPPORTED_IN_V1' };
    }
    const res = syncPinAllPrefsV2({ conversationId, followMode, baseSyncSeq }, { ...pathOpts, basePrefs: prefsV2 });
    if (!res.ok) return res;
    prefsV2 = res.prefs;
    prefs = flattenPrefsV2ForLegacyView(prefsV2, 'desktop');
    for (const view of consumerViews.values()) {
      view.followMode = prefsV2.desktop.followMode;
      view.pinnedConversationId = prefsV2.desktop.pinnedConversationId;
      view.lastAccessMs = Date.now();
    }
    recomputeWatcherTargets();
    bumpRev();
    return {
      ok: true,
      syncPinSeq: res.syncPinSeq,
      desktop: res.desktop,
      mcpApp: res.mcpApp,
    };
  };

  const maintenance = async (args = {}) => {
    const opRes = normalizeRpcOp(args, { allowed: MAINTENANCE_OPS, defaultOp: 'status' });
    if (!opRes.ok) {
      return opRes;
    }
    const action = opRes.op;
    if (action === 'rebuild_cache') {
      if (isV2 && args.confirm !== true) {
        return {
          ok: false,
          statusCode: 400,
          code: 'CONFIRM_REQUIRED',
          error: 'rebuild_cache requires explicit confirm: true',
        };
      }
      if (backfillTimer) {
        clearTimeout(backfillTimer);
        backfillTimer = null;
      }
      convCache.clear();
      incompleteTailSet.clear();
      gitCache.clear();
      store.clearAll();
      resolveActive(null, { forceDiscover: true });
      startBackgroundBackfill();
      bumpRev();
      return { ok: true, rebuilt: true, stats: store.getStats() };
    }
    if (action === 'export_diagnostics') {
      const diag = redactObject(
        {
          generatedAt: new Date().toISOString(),
          nodeVersion: process.version,
          platform: process.platform,
          pid: process.pid,
          followMode: prefs.followMode,
          contextWarningPct: prefs.contextWarningPct,
          watcher: watcher.getStatus(),
          indexing: { ...indexingState },
          storeStats: store.getStats(),
          lastSyncError,
          lastSyncMetrics,
        },
        0,
        { strictPaths: true }
      );
      return { ok: true, diagnostics: diag };
    }
    return {
      ok: true,
      watcher: watcher.getStatus(),
      indexing: { ...indexingState },
      storeStats: store.getStats(),
      lastSyncMetrics,
    };
  };

  const start = ({ backfill = true } = {}) => {
    if (closed) return;
    resolveActive(null, { forceDiscover: true });
    watcher.start();
    if (isV2) {
      const storedHash = store.getMeta('pricing_config_hash');
      if (storedHash && storedHash !== prefsV2.shared.pricingConfigHash) {
        store.setMeta('pricing_config_hash', prefsV2.shared.pricingConfigHash);
        schedulePricingBackfill(prefsV2.shared.pricingConfigHash);
      }
    }
    if (backfill) startBackgroundBackfill();
  };

  const stop = ({ truncate = false } = {}) => {
    if (closed) return;
    closed = true;
    notifyChangeWaiters();
    if (backfillTimer) {
      clearTimeout(backfillTimer);
      backfillTimer = null;
    }
    if (pricingRecomputeTimer) {
      clearTimeout(pricingRecomputeTimer);
      pricingRecomputeTimer = null;
    }
    watcher.close();
    store.close({ truncate });
  };

  return {
    store,
    watcher,
    storageMode: isV2 ? 'v2' : 'v1',
    getPrefs: () => prefs,
    getPrefsV2: () => prefsV2,
    getLastSyncMetrics: () => ({ ...lastSyncMetrics }),
    getLastPricingRecomputeMetrics: () => ({ ...lastPricingRecomputeMetrics }),
    registerConsumer,
    unregisterConsumer,
    getConsumerView,
    updateConsumerView,
    syncPinAll,
    checkRevision,
    waitForChange,
    syncConversation,
    getSnapshot,
    getAnalysis,
    getHistory,
    getVaultReadonly,
    managePrefs,
    maintenance,
    start,
    stop,
  };
}
