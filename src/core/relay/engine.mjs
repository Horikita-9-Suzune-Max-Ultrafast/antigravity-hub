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
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getConfigRoot, getDataPaths } from '../paths.mjs';
import { policyFor, userText, inject } from './policy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const RELAY_LAUNCHER_PATH = path.resolve(__dirname, '..', '..', 'adapters', 'antigravity', 'relay-launcher.mjs');

const STATE_REL_PATH = path.join('scratch', '.context_handoff_state.json');
const CHECKPOINT_REL_PATH = path.join('scratch', 'context-handoff-checkpoint.md');
const TAIL_BYTES_PRIMARY = 512 * 1024;
const TAIL_BYTES_FALLBACK = 2 * 1024 * 1024;
const MAX_CHAIN_ENTRIES = 120;
const RELAY_TAG_RE = /\[CONTEXT_RELAY\s+chain=([a-zA-Z0-9_-]+)\s+hop=(\d+)\/(\d+)\]/;

export const DEFAULT_RELAY_CONFIG = Object.freeze({
  enabled: false,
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
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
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
    enabled: Boolean(src.enabled),
    softThresholdPct: soft,
    hardThresholdPct: hard,
    emergencyTerminatePct: emergency,
    graceInvocations: clampNumber(src.graceInvocations, 1, 10, base.graceInvocations),
    maxHops: clampNumber(src.maxHops, 1, 20, base.maxHops),
    excludeSubagents: src.excludeSubagents !== undefined ? Boolean(src.excludeSubagents) : base.excludeSubagents,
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

function readTailUtf8(filePath, maxBytes) {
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

function readHeadUtf8(filePath, maxBytes = 64 * 1024) {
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

export function lookupChainInfo(conversationId, transcriptPath, chainsPath, config) {
  const chains = readJsonSafe(chainsPath);
  const byConv = chains?.byConversation && typeof chains.byConversation === 'object' ? chains.byConversation : {};
  if (conversationId && byConv[conversationId]) {
    const rec = byConv[conversationId];
    return {
      chainId: String(rec.chainId || conversationId.slice(0, 8)),
      hop: Number(rec.hop ?? 0),
      maxHops: Number(rec.maxHops ?? config.maxHops),
      parentConversationId: rec.parentConversationId || null,
    };
  }
  const tag = parseRelayTagFromTranscript(transcriptPath);
  if (tag) {
    return { chainId: tag.chainId, hop: tag.hop, maxHops: tag.maxHops || config.maxHops, parentConversationId: null };
  }
  const fallbackId = conversationId ? String(conversationId).slice(0, 8) : crypto.randomBytes(4).toString('hex');
  return { chainId: fallbackId, hop: 0, maxHops: config.maxHops, parentConversationId: null };
}

export function recordChainLink(link, chainsPath) {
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
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function withLaunchGuard(statePath, kind, run) {
  if (!statePath) return await run();
  const lockPath = `${path.dirname(statePath)}${path.sep}.handoff-launch.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, kind, at: Date.now() }), 'utf8');
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const existing = readJsonSafe(lockPath);
      if (existing && isPidAlive(existing.pid) && Date.now() - (existing.at || 0) < 30_000) {
        throw new Error(`Another relay launcher (${existing.kind || 'unknown'}, pid=${existing.pid}) is currently in progress.`);
      }
      try { fs.unlinkSync(lockPath); } catch {}
      if (attempt === 1) throw new Error('Failed to acquire relay launch guard lock.');
    }
  }
  try {
    const latest = readJsonSafe(statePath);
    if (latest?.relayLaunched && latest?.childConversationId) {
      return {
        ok: true,
        alreadyLaunched: true,
        childConversationId: latest.childConversationId,
        title: latest.childTitle || 'Continued Session',
        markdownLink: `[${latest.childTitle || 'Continued Session'}](conversation://${latest.childConversationId})`,
      };
    }
    return await run();
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function hasRelayLaunchInTranscript(transcriptPath, afterStepIndex = -1) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return false;
  try {
    const tail = readTailUtf8(transcriptPath, 256 * 1024);
    for (const line of tail.split(/\r?\n/)) {
      if (!line || (!line.includes('relay-launcher.mjs') && !line.includes('launch-context-relay.mjs'))) continue;
      if (!line.includes('conversation://') && !line.includes('"childConversationId"')) continue;
      try {
        const entry = JSON.parse(line);
        if (Number(entry?.step_index ?? 0) >= Number(afterStepIndex ?? -1)) return true;
      } catch {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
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
  const cwdFlag = cwd ? ` --cwd "${cwd}"` : '';
  const langFlag = en ? ' --lang en-US' : ' --lang zh-CN';
  const cmd = `node --no-warnings "${launcherPath}" --state "${statePath}" --checkpoint "${checkpointPath}"${cwdFlag}${langFlag}`;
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

export function evaluateContextHandoffHook(rawPayload, runtimeOptions = {}) {
  const payload = typeof rawPayload === 'string' ? (() => { try { return JSON.parse(rawPayload); } catch { return {}; } })() : (rawPayload || {});
  const eventName = String(runtimeOptions.event || payload.hook_event_name || payload.hookEventName || payload.event || '').trim();
  const paths = resolveRelayPaths(runtimeOptions);
  const config = runtimeOptions.config || loadRelayConfig(runtimeOptions);
  const chainsPath = paths.chainsPath;
  const launcherPath = runtimeOptions.launcherPath || RELAY_LAUNCHER_PATH;
  const en = config.language === 'en-US';

  if (!config.enabled) return {};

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
  const artifactDir = payload.artifactDir || payload.artifact_dir || getArtifactDirFromTranscript(transcriptPath);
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

  const policy = policyFor(userText(payload, readTailUtf8));
  const chat = policy.noWrites;
  const limited = chat || policy.noNew;
  const save = () => { if (!chat) writeJsonAtomic(statePath, state); };

  if (policy.disabled) {
    if (!state.optedOut) {
      state.optedOut = true;
      save();
    }
    return {};
  }
  if (state.optedOut) return {};

  const usage = extractLatestUsage(transcriptPath);
  const model = usage?.model || (payload.modelName && payload.modelName !== 'auto' ? payload.modelName : '');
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

  if (limited && eventName === 'Stop') return {};
  if (eventName === 'PostInvocation' && limited && !state.relayLaunched) {
    if (!usage || usagePct < thresholds.softThresholdPct) return {};
    if (responsesSincePause(transcriptPath) >= 0) return {};
    const msg = en
      ? `[CONTEXT_HANDOFF_PAUSE] ${chat ? 'Summarize handoff in chat only (do not write files)' : `Save checkpoint only to ${state.checkpointPath}`}. Briefly list goal, verified progress, risks, and next action. Do not launch a new session, then stop.`
      : `[CONTEXT_HANDOFF_PAUSE] ${chat ? '仅在聊天中交接，不写文件' : `只保存检查点到 ${state.checkpointPath} 并返回路径`}。简述目标、授权与阶段、已验证进度、剩余风险及下一步。不要启动新会话、执行新任务或调用接力脚本，随后停止。`;
    return inject(msg);
  }

  if (!state.relayLaunched && state.softTriggered && hasRelayLaunchInTranscript(transcriptPath, state.softTriggeredStep)) {
    state.relayLaunched = true;
    save();
  }

  const triggerSoftHandoff = () => {
    const chain = lookupChainInfo(conversationId, transcriptPath, chainsPath, config);
    const nextHop = chain.hop + 1;
    const checkpointPath = state.checkpointPath || getDefaultCheckpointPath(artifactDir);

    state.softTriggered = true;
    state.softTriggeredAtMs = Date.now();
    state.softTriggeredStep = usage.stepIndex;
    state.invocationsSinceSoft = 0;
    state.singleAgentOnly = Boolean(policy.single);
    state.planning = Boolean(policy.planOnly);
    state.chainId = chain.chainId;
    state.currentHop = chain.hop;
    state.maxHops = config.maxHops;
    state.checkpointPath = checkpointPath;

    if (nextHop > config.maxHops) {
      state.hopLimitReached = true;
      save();
      return inject(
        buildHopLimitInstruction({
          contextTokens,
          limitTokens,
          usagePct,
          checkpointPath,
          currentHop: chain.hop,
          maxHops: config.maxHops,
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
        maxHops: config.maxHops,
        cwd: payload.cwd || '',
        launcherPath,
        lang: config.language,
      })
    );
  };

  if (eventName === 'PostInvocation') {
    if (!usage || state.relayLaunched) return {};
    if (usagePct >= thresholds.softThresholdPct && !state.softTriggered) {
      return triggerSoftHandoff();
    }
    return {};
  }

  if (eventName === 'PreInvocation') {
    if (state.relayLaunched) {
      const postRelayCount = Number(state.postRelayInvocations || 0) + 1;
      state.postRelayInvocations = postRelayCount;
      save();
      if (postRelayCount > 1) {
        return {
          terminationBehavior: 'terminate',
          injectSteps: [
            {
              errorMessage: {
                userMessage: en
                  ? `Auto-relay already launched continuation session (${state.childConversationId || 'see link above'}); stopped extra turns in old session.`
                  : `上下文自动转接已完成并启动新会话（${state.childConversationId || '见上方链接'}），已阻止旧会话继续运行。`,
              },
            },
          ],
        };
      }
      return {};
    }

    if (state.softTriggered) {
      state.invocationsSinceSoft = Number(state.invocationsSinceSoft || 0) + 1;
      save();
    }

    // Bug fix (model-switch jump past emergency threshold):
    // Always grant a 2-turn grace window after first soft handoff injection so the agent can write
    // the checkpoint & invoke the launcher cleanly before hard termination fires.
    const exceededGrace = limited
      ? usagePct >= thresholds.hardThresholdPct && responsesSincePause(transcriptPath) >= config.graceInvocations
      : state.softTriggered && state.invocationsSinceSoft > config.graceInvocations;
    const hitHardWithGraceExpired = usage && usagePct >= thresholds.hardThresholdPct && exceededGrace;

    const emergencyGraceTurns = 2;
    if (usage && usagePct >= thresholds.emergencyTerminatePct && !state.softTriggered && !limited) {
      return triggerSoftHandoff();
    }
    const hitEmergency =
      usage &&
      usagePct >= thresholds.emergencyTerminatePct &&
      (limited || !state.softTriggered || state.invocationsSinceSoft > emergencyGraceTurns);

    if (hitHardWithGraceExpired || hitEmergency) {
      state.hardTerminated = true;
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
    if (!state.softTriggered || state.relayLaunched || state.hopLimitReached || state.hardTerminated) return {};
    if (hasRelayLaunchInTranscript(transcriptPath, state.softTriggeredStep)) {
      state.relayLaunched = true;
      save();
      return {};
    }
    const cp = state.checkpointPath || getDefaultCheckpointPath(artifactDir);
    const cwdFlag = payload.cwd ? ` --cwd "${payload.cwd}"` : '';
    const langFlag = en ? ' --lang en-US' : ' --lang zh-CN';
    return {
      decision: 'continue',
      reason: en
        ? `[CONTEXT_AUTO_HANDOFF] Context exceeded relay threshold (${(state.lastUsagePct || 0).toFixed(1)}%) but relay launcher has not been invoked. Confirm checkpoint ${cp} exists, run \`node --no-warnings "${launcherPath}" --state "${statePath}" --checkpoint "${cp}"${cwdFlag}${langFlag}\`, share the link, then stop.`
        : `[CONTEXT_AUTO_HANDOFF] 上下文已超过转接阈值（${(state.lastUsagePct || 0).toFixed(1)}%），但你尚未调用内置接力脚本创建新会话。请确认已写出检查点 ${cp}，立即运行 node --no-warnings "${launcherPath}" --state "${statePath}" --checkpoint "${cp}"${cwdFlag}${langFlag} 拉起新会话并汇报链接后结束。`,
    };
  }

  return {};
}
