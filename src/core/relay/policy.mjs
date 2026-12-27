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
  const noWrites = /不落盘|不要落盘|禁止落盘|不写盘|只读(?:分析|审计|检查|核实|不修改|不写|不落盘)|(?:禁止|不许|不要|不得|别|不)(?:创建|写入|修改|写|生成)(?:任何|新)?文件|只在聊天(?:里|中)(?:返回|给|回复|输出)|(?:^|[\s，。,:：])只读(?:模式|[\s，。,:：]|$)|(?:^|[.,!\s])read[- ]only(?=[,!.]|$)|\bdo not (?:write|modify) (?:any )?files\b/i.test(text);
  const noNew = /(?:不|禁止|不要|别|不得|暂不)(?:自动)?(?:开|开启|新建|创建|切换|换)(?:新的?|到新)?(?:会话|对话)|留在当前会话|不要切换会话|no new (?:chat|conversation)\b/i.test(text);
  const planOnly = /只规划|仅规划|只出方案|仅出方案|先给(?:我)?方案|先别执行|先不执行|暂不实施|仅做计划|只做计划|只出指定文档|只看计划|先给(?:我)?看看?方案|--(?:plan-only|no-handoff)\b/i.test(text);
  const single = /(?:不|不要|禁止|别|不得)(?:开|启动|启用|用|调用|开启|使用)?(?:任何|额外)?(?:子代理|子智能体|多代理|并行代理|swarm)|只用当前模型|单智能体|单模型执行|no subagents?\b/i.test(text);
  const disabled = /--no-context-handoff\b|--no-auto-relay\b|不要自动换会话|关闭自动转接|禁用自动转接|禁止自动开新会话|disable auto[- ]?relay\b/i.test(text);
  const confirmedSingle = !noWrites && !noNew && !planOnly &&
    /(?:^|[，。\s])(?:已确认|明确授权)(?:按|使用)?\s*single\s*(?:开新会话|新会话)执行(?:[，。\s]|$)/i.test(text);
  return { noWrites, noNew, planOnly, single: single || confirmedSingle, confirmedSingle, disabled };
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
