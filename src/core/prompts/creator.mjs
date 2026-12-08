import fs from 'node:fs';
import path from 'node:path';
import { getPluginDeployDir, PACKAGE_ROOT } from '../paths.mjs';
import { loadConfig } from '../config.mjs';
import { loadPromptsStore } from './store.mjs';

export function resolveCtxCliPath(options = {}) {
  const deployed = path.join(getPluginDeployDir(options), 'bin', 'ctx.mjs');
  if (fs.existsSync(deployed)) {
    return deployed;
  }
  return path.join(PACKAGE_ROOT, 'bin', 'ctx.mjs');
}

export function buildPromptsCliAddCommand(options = {}) {
  const ctxBin = resolveCtxCliPath(options);
  return `node --no-warnings "${ctxBin}" prompts add --stdin`;
}

/**
 * Build the skill-creator-style meta-prompt that guides the AI to craft
 * a reusable Antigravity Hub Prompt Preset from the user's requirement
 * and persist it directly into `%USERPROFILE%\.context-cache\prompts\presets.json`.
 */
export function buildPromptCreatorMetaPrompt({ userRequest = '', lang } = {}, options = {}) {
  const uiLang = lang || loadConfig(options)?.uiLanguage || 'zh-CN';
  const isEn = String(uiLang).toLowerCase() === 'en';
  const store = loadPromptsStore(options);
  const categories = Array.isArray(store.categories) && store.categories.length > 0 ? store.categories : ['常用'];
  const cliCommand = buildPromptsCliAddCommand(options);
  const trimmedReq = String(userRequest || '').trim();

  if (isEn) {
    const lines = [
      '# Antigravity Hub Prompt-Preset Creator',
      '',
      'You are helping the user design a high-signal, reusable **Prompt Preset** for Antigravity Hub and save it directly into their preset library.',
      '',
      '## Design Rules',
      '1. **Title (`title`)**: Short, action-oriented (<= 40 chars), recognizable at a glance.',
      `2. **Category (\`category\`)**: Prefer existing categories (${categories.join(' / ')}); only introduce a new category if clearly needed.`,
      '3. **Click Action (`action`)**: Choose one of:',
      '   - `"send"` for self-contained prompts that should trigger an immediate reply',
      '   - `"attach"` for constraint/style/persona prompts attached to the user\'s next message',
      '   - `"copy"` for drafts the user will edit before sending',
      '   - `"inherit"` to follow the global default',
      '4. **Manual Variables (optional)**: Only use `{{var}}` or `{{var=default}}` for values that truly vary each run. Do NOT assume any automatic Git/project context injection. If plain text works better, use zero variables.',
      '5. **Content (`content`)**: Crisp, concrete, directly executable, zero filler.',
      '',
      '## Workflow & Saving to the Preset Library',
      '1. Combine these rules with the user\'s requirement to draft the preset. If key intent is ambiguous, ask 1-2 brief questions; otherwise proceed directly.',
      '2. Show the user a concise preview (`title`, `category`, `action`, `content`).',
      '3. Save the preset directly into Antigravity Hub by piping UTF-8 JSON into stdin of this command:',
      '```powershell',
      cliCommand,
      '```',
      '4. Also include the exact JSON code block in your reply as a manual import fallback:',
      '```json',
      '{',
      '  "title": "Short preset title",',
      `  "category": "${categories[0]}",`,
      '  "action": "send",',
      '  "pinned": false,',
      '  "content": "Full reusable prompt body..."',
      '}',
      '```',
    ];
    if (trimmedReq) {
      lines.push('', '## User Requirement', trimmedReq);
    } else {
      lines.push('', '## Next Step', 'Combine this guide with the requirement in the user\'s message, craft the preset, and save it into the preset library.');
    }
    return {
      prompt: lines.join('\n'),
      cliCommand,
      categories,
      hasUserRequest: Boolean(trimmedReq),
    };
  }

  const lines = [
    '# Antigravity Hub 提示词预设生成器（Prompt-Preset Creator）',
    '',
    '请作为「提示词预设设计师」，结合我的具体需求，帮我打磨一条（或按需多条）高信噪比、可直接一键复用的 **Antigravity Hub 提示词预设**，并写入我的提示词预设库。',
    '',
    '## 预设设计规范',
    '1. **标题（`title`）**：简短、动作导向（建议 16 字以内），在侧栏里一眼能认出用途。',
    `2. **分类（\`category\`）**：优先复用我现有的分类（${categories.join(' / ')}）；确有需要再建议新分类。`,
    '3. **默认点击行为（`action`）**：按场景四选一：',
    '   - `"send"`：完整独立指令，点一下直接发给对话触发执行',
    '   - `"attach"`：约束/角色/输出风格类，附着到下条消息一起生效',
    '   - `"copy"`：适合先粘贴到输入框再大幅补充的模板',
    '   - `"inherit"`：跟随全局默认行为',
    '4. **轻量手动占位符（可选）**：仅在每次确实需要手工填空处使用 `{{变量名}}` 或 `{{变量名=默认值}}`，不要滥用变量，也不要假设任何自动注入 Git/项目上下文的变量；若纯文本更顺手则不加变量。',
    '5. **正文（`content`）**：结构清晰、直奔主题、无废话套话，直接可用。',
    '',
    '## 执行与自动入库流程',
    '1. 结合我的需求生成高质量提示词预设；如果关键意图明确就直接产出并入库，若有明显歧义先简短确认 1~2 句再入库。',
    '2. 在回复中简洁展示预设预览（标题、分类、默认动作与正文）。',
    '3. 若你有终端执行权限，请直接将标准 UTF-8 JSON 通过管道传给以下命令，原子写入我的 Antigravity Hub 预设库（写入后我在侧栏点刷新或切回焦点即可看到）：',
    '```powershell',
    cliCommand,
    '```',
    '4. 同时在回复末尾附上标准 JSON 代码块，方便无终端权限时一键粘贴导入：',
    '```json',
    '{',
    '  "title": "简短标题",',
    `  "category": "${categories[0]}",`,
    '  "action": "send",',
    '  "pinned": false,',
    '  "content": "完整可复用的提示词正文..."',
    '}',
    '```',
  ];
  if (trimmedReq) {
    lines.push('', '## 我的需求', trimmedReq);
  } else {
    lines.push('', '## 说明', '请结合我随后发出的具体需求（或本条消息中写下的需求），帮我生成提示词预设并写入预设库。');
  }

  return {
    prompt: lines.join('\n'),
    cliCommand,
    categories,
    hasUserRequest: Boolean(trimmedReq),
  };
}
