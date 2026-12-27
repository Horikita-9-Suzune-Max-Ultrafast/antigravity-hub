/**
 * Antigravity Hub — Built-in Auto-Relay Conversation Launcher (Experimental).
 * Spawns a continuation conversation via Antigravity's local ConversationService API and
 * records the parent-child branch link in <dataDir>/relay/chains.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  extractLatestUsage,
  loadRelayConfig,
  lookupChainInfo,
  readJsonSafe,
  recordChainLink,
  resolveRelayPaths,
  writeJsonAtomic,
  withLaunchGuard,
} from './engine.mjs';

export function parseLauncherArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = 'true';
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

export function sanitizeRelayPrompt(text) {
  return String(text || '')
    .replace(/(^|\s)\/plan(?=$|\s)/gi, '$1[plan]')
    .replace(/(^|\s)\/compact(?=$|\s)/gi, '$1[compact]')
    .trim();
}

export function buildRelayTitle(baseTitle, nextHop, lang = 'zh-CN') {
  const en = lang === 'en-US';
  const cleaned = String(baseTitle || '')
    .replace(/[（(](?:续|Part)\s*\d+[）)]\s*$/iu, '')
    .trim();
  const rootTitle = cleaned || (en ? 'Continued Task' : '任务接续');
  return en ? `${rootTitle} (Part ${nextHop})` : `${rootTitle}（续${nextHop}）`;
}

function captureGitSnapshot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return '';
  try {
    const branch = execFileSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const head = execFileSync('git', ['-C', cwd, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const status = execFileSync('git', ['-C', cwd, 'status', '--short'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    const preview = status.slice(0, 12).join('; ');
    return `Git snapshot: branch=${branch}, HEAD=${head}, dirty=${status.length}${preview ? ` [${preview}${status.length > 12 ? '; ...' : ''}]` : ''}`;
  } catch {
    return '';
  }
}

export function buildContinuationPrompt({
  chainId,
  nextHop,
  maxHops,
  parentConversationId,
  checkpointPath,
  gitSummary = '',
  extra = '',
  lang = 'zh-CN',
}) {
  const en = lang === 'en-US';
  const lines = en
    ? [
        `[CONTEXT_RELAY chain=${chainId} hop=${nextHop}/${maxHops}]`,
        `This is an automatic cross-session handoff from previous conversation (${parentConversationId || 'unknown'}) (hop ${nextHop}/${maxHops}).`,
        '',
        `Read the complete handoff checkpoint file immediately: ${checkpointPath}`,
        '',
        'Continuation discipline:',
        '1. Do not re-plan or redo verified completed work; resume directly from the checkpoint Next Action.',
        '2. Follow single-agent defaults unless parallel subagents were explicitly authorized by the user.',
        '3. Inherit original task phase, read-only/write boundaries, and deployment restrictions; handoff never expands authorization.',
        '4. Verify per checkpoint criteria and deliver a standalone final report.',
      ]
    : [
        `[CONTEXT_RELAY chain=${chainId} hop=${nextHop}/${maxHops}]`,
        `这是上一会话（${parentConversationId || 'unknown'}）因上下文接近上限而自动发起的无损跨会话转接（第 ${nextHop}/${maxHops} 次接力）。`,
        '',
        `请立即完整读取断点检查点文件：${checkpointPath}`,
        '',
        '接续执行纪律：',
        '1. 不要重复规划或重做检查点中已验证完成的工作；直接从检查点标明的「下一步精确入口」继续推进。',
        '2. 严格遵守全局默认单代理规则：除非用户明确要求并行，严禁擅自调用 `invoke_subagent`、`run_workflow` 或 `swarm`。',
        '3. 继承原任务阶段、授权、只读、单模型、数据保护、确认点和部署限制。接力不扩大授权。',
        '4. 完成后按检查点要求验证并向用户给出独立完整的最终汇报。',
      ];
  if (gitSummary) lines.push('', gitSummary);
  if (extra) lines.push('', `${en ? 'Extra constraints' : '补充约束'}：${sanitizeRelayPrompt(extra)}`);
  return sanitizeRelayPrompt(lines.join('\n'));
}

async function fetchConversationTitle({ lsAddress, csrfToken, conversationId, fetchImpl = fetch }) {
  if (!lsAddress || !csrfToken || !conversationId) return '';
  try {
    const resp = await fetchImpl(`http://${lsAddress}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({ conversationId }),
    });
    if (!resp.ok) return '';
    const data = await resp.json();
    return data?.annotations?.title || data?.state?.summary?.slice(0, 24) || '';
  } catch {
    return '';
  }
}

export async function runRelayLauncher(rawArgs, options = {}) {
  const args = typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : parseLauncherArgs(rawArgs);
  const env = options.env || process.env;
  const paths = resolveRelayPaths(options);
  const config = options.config || loadRelayConfig(options);
  const chainsPath = options.chainsPath || paths.chainsPath;
  const lang = args.lang === 'en-US' || args.lang === 'en' ? 'en-US' : (args.lang === 'zh-CN' ? 'zh-CN' : config.language || 'zh-CN');
  const dryRun = args['dry-run'] === 'true' || options.dryRun === true;
  const noPrompt = args['no-prompt'] === 'true';
  const force = args.force === 'true';

  const checkpointPath = args.checkpoint ? path.resolve(args.checkpoint) : '';
  if (!checkpointPath || !fs.existsSync(checkpointPath)) {
    throw new Error(`Checkpoint file not found: ${checkpointPath || '(missing --checkpoint)'}`);
  }
  const cpText = fs.readFileSync(checkpointPath, 'utf8').trim();
  if (!cpText) {
    throw new Error(`Checkpoint file is empty: ${checkpointPath}`);
  }

  const statePath = args.state ? path.resolve(args.state) : '';
  const state = readJsonSafe(statePath) || {};
  const parentConversationId = args['parent-id'] || state.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || '';
  const transcriptPath = args.transcript || state.transcriptPath || '';

  const chain = lookupChainInfo(parentConversationId, transcriptPath, chainsPath, config);
  const nextHop = chain.hop + 1;
  if (nextHop > config.maxHops && !force) {
    throw new Error(`Max auto-relay hop limit reached (${chain.hop}/${config.maxHops}). Pass --force to override.`);
  }

  const usage = extractLatestUsage(transcriptPath);
  let model = args.model || '';
  if (!model || model === 'auto') {
    model = usage?.model || state.lastModel || 'pro';
  }
  const beforeTokens = usage?.contextTokens ?? state.lastContextTokens ?? null;

  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN || '';
  const projectId = args['project-id'] || env.ANTIGRAVITY_PROJECT_ID || '';
  const fetchImpl = options.fetchImpl || fetch;

  let title = (args.title || '').trim();
  if (!title) {
    const currentTitle = !dryRun
      ? await fetchConversationTitle({ lsAddress, csrfToken, conversationId: parentConversationId, fetchImpl })
      : state.title || '';
    title = buildRelayTitle(currentTitle, nextHop, lang);
  } else if (!/[（(](?:续|Part)\s*\d+[）)]\s*$/iu.test(title)) {
    title = buildRelayTitle(title, nextHop, lang);
  }

  const gitSummary = args.cwd ? captureGitSnapshot(args.cwd) : '';
  const promptText = buildContinuationPrompt({
    chainId: chain.chainId,
    nextHop,
    maxHops: config.maxHops,
    parentConversationId,
    checkpointPath,
    gitSummary,
    lang,
    extra: [
      state.singleAgentOnly && (lang === 'en-US' ? 'Single-agent mode only; do not spawn subagents.' : '只用当前模型，不开子代理。'),
      state.planning && (lang === 'en-US' ? 'Still in planning phase; do not implement until confirmed.' : '仍在规划阶段，未经确认不得实施或重复启动交接。'),
      args.extra,
    ]
      .filter(Boolean)
      .join(' '),
  });

  const body = { title, model, tags: ['context-relay', 'auto-handoff'] };
  if (projectId) body.projectId = projectId;
  if (!noPrompt) body.prompt = [{ text: promptText }];

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      chainId: chain.chainId,
      hop: nextHop,
      maxHops: config.maxHops,
      title,
      model,
      projectId,
      checkpointPath,
      requestBody: body,
    };
  }

  if (!lsAddress || !csrfToken) {
    throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN environment variables.');
  }

  return withLaunchGuard(statePath, 'hub-relay', async () => {
    const resp = await fetchImpl(`http://${lsAddress}/product.v1.ConversationService/CreateConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify(body),
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`CreateConversation HTTP ${resp.status}: ${text}`);
    const parsed = JSON.parse(text);
    const childId = parsed?.conversation?.id || '';
    if (!childId) throw new Error(`CreateConversation did not return a valid conversation.id: ${text}`);

    recordChainLink(
      {
        chainId: chain.chainId,
        parentConversationId,
        childConversationId: childId,
        hop: nextHop,
        maxHops: config.maxHops,
        checkpointPath,
        model,
        title,
        beforeTokens,
      },
      chainsPath
    );

    if (statePath) {
      const prevMap = state.handoffFromTokensByChild && typeof state.handoffFromTokensByChild === 'object' ? state.handoffFromTokensByChild : {};
      writeJsonAtomic(statePath, {
        ...state,
        conversationId: parentConversationId,
        relayLaunched: true,
        childConversationId: childId,
        childTitle: title,
        checkpointPath,
        launchedModel: model,
        launchedAtMs: Date.now(),
        postRelayInvocations: 0,
        ...(Number.isFinite(Number(beforeTokens))
          ? { handoffFromTokens: Math.round(Number(beforeTokens)), handoffFromTokensByChild: { ...prevMap, [childId]: Math.round(Number(beforeTokens)) } }
          : {}),
      });
    }

    return {
      ok: true,
      chainId: chain.chainId,
      hop: nextHop,
      maxHops: config.maxHops,
      childConversationId: childId,
      title,
      model,
      checkpointPath,
      markdownLink: `[${title}](conversation://${childId})`,
    };
  });
}
