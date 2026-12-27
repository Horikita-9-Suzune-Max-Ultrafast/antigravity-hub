import fs from 'node:fs';

/**
 * Antigravity Hub — Built-in Auto-Relay Policy Parser (Experimental).
 * Parses direct user instructions only; quoted examples, code blocks, and tool output grant no authority.
 */

export function directText(value) {
  return String(value ?? '')
    .replace(/\r/g, '')
    .replace(/```[\s\S]*?(?:```|$)|^[ \t]*>.*$|`[^`\n]*`|“[^”\n]*”|"[^"\n]*"|「[^」\n]*」/gm, ' ')
    .replace(/(?:解释|讨论|分析|检查|说明)(?:一下)?\s*--[\w-]+/g, ' ')
    .replace(/(?:不要|无需|不用)再?(?:禁止|关闭|禁用)自动转接/g, '');
}

export function policyFor(value) {
  const text = directText(value);
  const noWrites =
    /不落盘|不要落盘|禁止落盘|不写盘|(?<!非|不是|不要|别)只读(?:[\u4e00-\u9fa5]{0,4}(?:分析|审计|审查|复审|检查|核实|评估|调研|排查|模式|不修改|不写|不落盘)|模式|(?=[\s，。,:：；;]|$))|(?:禁止|不许|不要|不得|别|不可|不)(?:创建|写入|修改|改动|更改|编辑|写|生成)(?:任何|新|本地|仓库|源码)?(?:文件|代码|仓库|源码)|只在聊天(?:里|中)(?:返回|给|回复|输出)|(?:^|[\s，。,:：；;做为仅只])只读(?:模式|[\s，。,:：；;]|$)|(?<!\bnot\s)(?<!\bnon-)\bread[- ]only\b|\b(?:do not|don't|never|must not)\s+(?:write|modify|edit|change|mutate)\s+(?:any\s+)?(?:files?|repo(?:sitory)?|code|source)\b/i.test(
      text
    );
  const noNew =
    /(?:不|禁止|不要|别|不得|暂不)(?:自动)?(?:开|开启|新建|创建|切换|换)(?:新的?|到新)?(?:会话|对话)|留在当前会话|不要切换会话|no new (?:chat|conversation)\b/i.test(
      text
    );
  const planOnly =
    /只规划|仅规划|只出方案|仅出方案|先给(?:我)?方案|先别执行|先不执行|暂不实施|仅做计划|只做计划|只出指定文档|只看计划|先给(?:我)?看看?方案|--plan-only\b/i.test(
      text
    );
  const single =
    /(?:不|不要|禁止|别|不得)(?:开|启动|启用|用|调用|开启|使用)?(?:任何|额外)?(?:子代理|子智能体|多代理|并行代理|swarm)|只用当前模型|单智能体|单模型执行|no subagents?\b/i.test(
      text
    );
  const disabled =
    /--no-context-handoff\b|--no-auto-relay\b|--no-handoff\b|不要自动换会话|关闭自动转接|禁用自动转接|禁止自动开新会话|disable auto[- ]?relay\b|disable handoff\b/i.test(
      text
    );
  const confirmedSingle =
    !noWrites &&
    !noNew &&
    !planOnly &&
    !disabled &&
    /(?:^|[，。\s])(?:已确认|明确授权)(?:按|使用)?\s*single\s*(?:开新会话|新会话)执行(?:[，。\s]|$)/i.test(text);
  return { noWrites, noNew, planOnly, single: single || confirmedSingle, confirmedSingle, disabled };
}

// Scan JSONL as bytes. Most records are tool output, so decode only candidate
// user records. Join a split record once, preserving split UTF-8 and type tags.
export function readTranscriptUserInputs(file, push) {
  const fd = fs.openSync(file, 'r');
  try {
    const marker = Buffer.from('"USER_INPUT"');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    const parts = [];
    const parse = bytes => {
      if (!bytes.includes(marker)) return;
      let entry;
      try { entry = JSON.parse(bytes.toString('utf8')); } catch { return; }
      if (entry?.type === 'USER_INPUT') push(entry.content);
    };
    for (;;) {
      const size = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      const block = buffer.subarray(0, size);
      let start = 0;
      for (let end; (end = block.indexOf(10, start)) !== -1; start = end + 1) {
        const line = block.subarray(start, end);
        if (parts.length) {
          parts.push(line);
          parse(Buffer.concat(parts));
          parts.length = 0;
        } else {
          parse(line);
        }
      }
      if (start < size) parts.push(Buffer.from(block.subarray(start)));
    }
    if (parts.length) parse(Buffer.concat(parts));
  } finally {
    fs.closeSync(fd);
  }
}

export function collectUserInputs(payload) {
  const inputs = new Set();
  const push = raw => {
    if (typeof raw === 'string' && raw.trim()) inputs.add(raw.trim());
  };
  const file = payload?.transcriptPath || payload?.transcript_path;
  if (file) {
    try { readTranscriptUserInputs(file, push); }
    catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  push(payload?.lastUserInput);
  return [...inputs];
}

/**
 * Compute monotonically inherited policy across all direct user inputs in this session
 * plus any persisted state/parent chain restrictions. Handoff never expands authorization.
 */
export function effectivePolicyFor(payload, readTail, readHead = null, inherited = null) {
  const inputs = collectUserInputs(payload);
  const merged = {
    noWrites: Boolean(inherited?.noWrites),
    noNew: Boolean(inherited?.noNew),
    planOnly: Boolean(inherited?.planOnly || inherited?.planning),
    single: Boolean(inherited?.single || inherited?.singleAgentOnly),
    confirmedSingle: false,
    disabled: Boolean(inherited?.disabled || inherited?.optedOut),
  };

  for (const text of inputs) {
    const p = policyFor(text);
    if (p.noWrites) merged.noWrites = true;
    if (p.noNew) merged.noNew = true;
    if (p.planOnly) merged.planOnly = true;
    if (p.single) merged.single = true;
    if (p.disabled) merged.disabled = true;
    if (p.confirmedSingle) merged.confirmedSingle = true;
  }

  if (merged.noWrites || merged.noNew || merged.planOnly || merged.disabled) {
    merged.confirmedSingle = false;
  }
  return merged;
}

/**
 * Hook events can omit lastUserInput. Read only a bounded tail of transcript, never planner text.
 */
export function userText(payload, readTail) {
  const current = typeof payload?.lastUserInput === 'string' ? payload.lastUserInput.trim() : '';
  const followUp = /^(?:继续|接着|然后呢|继续吧|继续分析|继续审计|继续检查|keep going|continue)[。！.!]?$/i;
  if (current && !followUp.test(current)) return current;
  const file = payload?.transcriptPath || payload?.transcript_path;
  if (file && typeof readTail === 'function') {
    try {
      for (const line of readTail(file, 128 * 1024).split('\n').reverse()) {
        if (!line.includes('"USER_INPUT"')) continue;
        try {
          const entry = JSON.parse(line);
          if (entry.type === 'USER_INPUT' && !followUp.test(entry.content?.trim?.())) return entry.content || '';
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // fail open
    }
  }
  return current;
}

export function inject(message) {
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}
