/**
 * Curated starter prompt presets and default categories for Antigravity Hub.
 * All starter entries are ordinary user-editable and deletable records tagged with `isStarter: true`.
 */

export const DEFAULT_PROMPT_CATEGORIES = Object.freeze([
  '常用',
  '编码',
  '审查',
  '重构',
  '调试',
]);

export const STARTER_PRESETS_ZH = Object.freeze([
  Object.freeze({
    id: 'starter_root_cause_debug',
    title: '根因先行的 Bug 排查',
    category: '调试',
    pinned: true,
    action: 'inherit',
    isStarter: true,
    content:
      '请先不要急着修改代码。按以下顺序排查当前问题：\n1. 先复述现象与可复现条件；\n2. 通过读码或最小验证定位根因（区分已验证事实与推测）；\n3. 给出最小改动修复方案及回归验证方法，再开始动手修改。',
  }),
  Object.freeze({
    id: 'starter_risk_review',
    title: '变更风险与边界审查',
    category: '审查',
    pinned: true,
    action: 'inherit',
    isStarter: true,
    content:
      '请站在严格代码审查者视角，检查当前改动中是否存在：\n- 空值/并发/竞态/错误处理遗漏\n- 跨平台路径或权限安全隐患\n- 破坏既有接口或测试契约的风险\n请按严重程度列出问题、文件行号与具体修复建议，先不要直接改代码。',
  }),
  Object.freeze({
    id: 'starter_minimal_refactor',
    title: '最小改动安全重构',
    category: '重构',
    pinned: true,
    action: 'inherit',
    isStarter: true,
    content:
      '请对 {{目标模块或文件}} 执行最小必要重构：\n1. 严格保持对外接口、数据格式与现有行为不变；\n2. 拆分过长函数并消除重复逻辑，但不要顺带改动无关文件；\n3. 完成后运行现有测试验证无回归，并简洁汇报改动清单。',
  }),
  Object.freeze({
    id: 'starter_explain_logic',
    title: '逐层拆解代码逻辑',
    category: '编码',
    pinned: false,
    action: 'inherit',
    isStarter: true,
    content:
      '请用简洁清晰的结构帮我梳理这段实现：\n1. 核心职责与数据流向（输入 -> 处理 -> 输出）；\n2. 关键状态变化与边界分支；\n3. 容易踩坑的隐含假设或依赖。',
  }),
  Object.freeze({
    id: 'starter_unit_tests',
    title: '补齐关键边界单测',
    category: '编码',
    pinned: false,
    action: 'inherit',
    isStarter: true,
    content:
      '请为 {{目标函数或模块}} 补充高信噪比单元测试：\n- 覆盖主路径、空值/非法输入、异常回退与幂等边界；\n- 复用项目现有测试框架与风格，不引入多余外部依赖；\n- 写完后实际运行测试并给出通过结果。',
  }),
  Object.freeze({
    id: 'starter_concise_summary',
    title: '结论先行技术总结',
    category: '常用',
    pinned: false,
    action: 'inherit',
    isStarter: true,
    content:
      '请按「{{输出风格=精简要点}}」总结目前进展：\n1. 先给出一句话核心结论；\n2. 列出已完成改动与对应文件；\n3. 明确尚未验证项、风险点与下一步建议。',
  }),
]);

export const STARTER_PRESETS_EN = Object.freeze([
  Object.freeze({
    id: 'starter_root_cause_debug',
    title: 'Root-Cause First Debugging',
    category: '调试',
    pinned: true,
    action: 'inherit',
    isStarter: true,
    content:
      'Do not patch code yet. Diagnose the issue in order:\n1. Restate observed behavior and reproduction steps;\n2. Isolate the root cause with verified evidence (separate facts from assumptions);\n3. Propose the smallest safe fix and regression check before editing.',
  }),
  Object.freeze({
    id: 'starter_risk_review',
    title: 'Change Risk & Edge Review',
    category: '审查',
    pinned: true,
    action: 'inherit',
    isStarter: true,
    content:
      'Review the current changes strictly for:\n- Null/empty inputs, race conditions, and missing error handling\n- Security or cross-platform path issues\n- Regressions to existing contracts or tests\nList findings by severity with exact file/line references before making any edits.',
  }),
  Object.freeze({
    id: 'starter_minimal_refactor',
    title: 'Minimal Safe Refactor',
    category: '重构',
    pinned: true,
    action: 'inherit',
    isStarter: true,
    content:
      'Refactor {{target module or file}} with minimal scope:\n1. Preserve all external interfaces, schemas, and existing behavior;\n2. Reduce duplication and clarify structure without touching unrelated files;\n3. Run existing tests to verify zero regressions and summarize changes concisely.',
  }),
  Object.freeze({
    id: 'starter_explain_logic',
    title: 'Layered Code Walkthrough',
    category: '编码',
    pinned: false,
    action: 'inherit',
    isStarter: true,
    content:
      'Explain this implementation concisely:\n1. Core responsibility and data flow (input -> transform -> output);\n2. Key state transitions and edge branches;\n3. Hidden assumptions or fragile dependencies.',
  }),
  Object.freeze({
    id: 'starter_unit_tests',
    title: 'Add Edge-Case Unit Tests',
    category: '编码',
    pinned: false,
    action: 'inherit',
    isStarter: true,
    content:
      'Write high-signal unit tests for {{target function or module}}:\n- Cover happy paths, empty/invalid inputs, failure fallbacks, and idempotency;\n- Match the existing test harness with zero extra dependencies;\n- Run the suite and report exact pass/fail results.',
  }),
  Object.freeze({
    id: 'starter_concise_summary',
    title: 'Bottom-Line Technical Summary',
    category: '常用',
    pinned: false,
    action: 'inherit',
    isStarter: true,
    content:
      'Summarize current status in "{{output style=concise bullets}}":\n1. One-sentence bottom-line conclusion;\n2. Completed changes and touched files;\n3. Unverified items, risks, and concrete next step.',
  }),
]);

export function buildStarterPresets(lang = 'zh-CN', nowIso = new Date().toISOString()) {
  const src = String(lang || '').toLowerCase() === 'en' ? STARTER_PRESETS_EN : STARTER_PRESETS_ZH;
  return src.map((item) => ({
    ...item,
    useCount: 0,
    lastUsedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  }));
}
