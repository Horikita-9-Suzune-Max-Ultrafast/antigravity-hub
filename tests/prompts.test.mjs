import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  extractPromptVariables,
  renderPromptTemplate,
  listPromptsState,
  upsertPrompt,
  deletePrompt,
  togglePinPrompt,
  recordPromptUse,
  updatePromptPrefs,
  exportPromptsBundle,
  importPromptsBundle,
  clearStarterPrompts,
  resetStarterPrompts,
  buildPromptCreatorMetaPrompt,
} from '../src/core/prompts/index.mjs';
import { exportBackup } from '../src/core/doctor.mjs';
import { createMcpDispatcher } from '../src/mcp/server.mjs';
import { buildPromptsUi } from '../src/ui/build-ui.mjs';

function makeTmpDir(prefix = 'cc-prompts-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('template engine parses manual {{var}} and {{var=default}} without injecting any external context', () => {
  const staticVars = extractPromptVariables('纯文本提示词，没有任何占位符');
  assert.deepEqual(staticVars, []);
  assert.deepEqual(renderPromptTemplate('纯文本提示词'), {
    text: '纯文本提示词',
    missing: [],
    variableCount: 0,
  });

  const tpl = '请重构 {{target}}，风格保持 {{style=极简清晰}}，再次提到 {{target}} 且忽略 {{gitBranch}} 自动注入';
  const vars = extractPromptVariables(tpl);
  assert.deepEqual(vars, [
    { name: 'target', defaultValue: '', required: true },
    { name: 'style', defaultValue: '极简清晰', required: false },
    { name: 'gitBranch', defaultValue: '', required: true },
  ]);

  // Missing required variable is reported without auto-resolving gitBranch
  const partial = renderPromptTemplate(tpl, { target: 'store.mjs' });
  assert.deepEqual(partial.missing, ['gitBranch']);
  assert.ok(partial.text.includes('store.mjs'));
  assert.ok(partial.text.includes('极简清晰'));
  assert.ok(partial.text.includes('{{gitBranch}}'));

  const full = renderPromptTemplate(tpl, { target: 'store.mjs', style: '分步清单', gitBranch: 'main' });
  assert.deepEqual(full.missing, []);
  assert.equal(full.text, '请重构 store.mjs，风格保持 分步清单，再次提到 store.mjs 且忽略 main 自动注入');
});

test('prompts store initializes 6 starter presets, supports CRUD, pinning, smart sort, clear/reset, and survives corrupt JSON', () => {
  const root = makeTmpDir();
  const opts = { dataDir: path.join(root, 'data') };
  try {
    // 1. First load seeds 6 starter presets
    const init = listPromptsState(opts);
    assert.equal(init.totalCount, 6);
    assert.equal(init.starterCount, 6);
    assert.equal(init.defaultAction, 'send');
    assert.equal(init.sortBy, 'smart');
    assert.ok(init.presets[0].pinned, 'Pinned starter presets must sort first');

    // 2. rev unchanged fast path
    const unchanged = listPromptsState({ ...opts, lastRev: init.rev });
    assert.equal(unchanged.unchanged, true);

    // 3. Upsert create + update
    const created = upsertPrompt(
      {
        title: '自定义重构指令',
        content: '请帮我优化 {{module=core}} 的可读性',
        category: '专项',
        pinned: false,
        action: 'attach',
      },
      opts
    );
    assert.equal(created.created, true);
    assert.ok(created.saved?.id);
    assert.equal(created.saved.variables.length, 1);
    assert.ok(created.categories.includes('专项'));

    const updated = upsertPrompt(
      {
        id: created.saved.id,
        title: '自定义重构指令 v2',
        content: '直接给出最优方案',
        category: '专项',
        action: 'copy',
      },
      opts
    );
    assert.equal(updated.created, false);
    assert.equal(updated.saved.title, '自定义重构指令 v2');
    assert.equal(updated.saved.action, 'copy');

    // 4. Pin & usage tracking affect smart ordering
    const used = recordPromptUse(created.saved.id, opts);
    assert.equal(used.useCount, 1);
    const pinned = togglePinPrompt(created.saved.id, true, opts);
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.presets[0].id, created.saved.id, 'Pinned + higher useCount must rank first');

    // 5. Clear starters keeps user preset and never re-seeds on reload
    const cleared = clearStarterPrompts(opts);
    assert.equal(cleared.removed, 6);
    assert.equal(cleared.totalCount, 1);
    const reloaded = listPromptsState(opts);
    assert.equal(reloaded.totalCount, 1);

    // 6. Reset starters restores 6 starters without duplicating or deleting user preset
    const restored = resetStarterPrompts(opts);
    assert.equal(restored.restored, 6);
    assert.equal(restored.totalCount, 7);

    // 7. Delete user preset + remove custom category moves presets safely
    const delRes = deletePrompt(created.saved.id, opts);
    assert.equal(delRes.deleted, true);
    const prefRes = updatePromptPrefs({ defaultAction: 'copy', sortBy: 'title', removeCategory: '专项' }, opts);
    assert.equal(prefRes.defaultAction, 'copy');
    assert.equal(prefRes.sortBy, 'title');
    assert.equal(prefRes.categories.includes('专项'), false);

    // 8. Corrupt JSON fails open gracefully
    const promptsFile = path.join(opts.dataDir, 'prompts', 'presets.json');
    fs.writeFileSync(promptsFile, '{corrupt json', 'utf8');
    const recovered = listPromptsState(opts);
    assert.equal(Array.isArray(recovered.presets), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prompts export/import (merge & replace) and doctor exportBackup redaction work end-to-end', () => {
  const root = makeTmpDir();
  const opts = { dataDir: path.join(root, 'data') };
  try {
    upsertPrompt(
      {
        title: '带敏感串测试',
        content: '不要泄露 sk-proj-abcdefghijklmnopqrstuvwx1234',
        category: '常用',
      },
      opts
    );

    const bundle = exportPromptsBundle(opts);
    assert.equal(bundle.format, 'antigravity-hub-prompts');
    assert.equal(bundle.presets.length, 7);

    // Merge import skips exact duplicates and adds new entries
    const mergeRes = importPromptsBundle(
      {
        categories: ['新增分组'],
        presets: [
          bundle.presets[0],
          { title: '全新导入条', content: '执行验证', category: '新增分组', pinned: true },
        ],
      },
      'merge',
      opts
    );
    assert.equal(mergeRes.importResult.added, 1);
    assert.equal(mergeRes.importResult.skipped, 1);
    assert.equal(mergeRes.totalCount, 8);

    // Doctor backup includes redacted prompts
    const backup = exportBackup(opts);
    assert.equal(backup.counts.prompts, 8);
    const rawBackup = fs.readFileSync(backup.exportPath, 'utf8');
    assert.equal(rawBackup.includes('sk-proj-abcdefghijklmnopqrstuvwx1234'), false, 'Backup must redact secrets inside prompts');
    assert.ok(rawBackup.includes('[REDACTED_API_KEY]'));

    // Replace import swaps full preset list cleanly
    const replaceRes = importPromptsBundle(
      JSON.stringify({ presets: [{ title: '唯一条目', content: 'Hello', category: '常用' }] }),
      'replace',
      opts
    );
    assert.equal(replaceRes.totalCount, 1);
    assert.equal(replaceRes.presets[0].title, '唯一条目');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP dispatcher handles app_prompts_manage & app_open_prompts and prompts.html meets 64 KiB zero-zod gate', async () => {
  const root = makeTmpDir();
  const dataDir = path.join(root, 'data');
  const promptsOut = path.join(root, 'prompts.html');
  try {
    const built = await buildPromptsUi({ outPath: promptsOut });
    assert.ok(built.byteSize <= 65_536, `Expected prompts.html <= 64 KiB, got ${built.byteSize} B`);
    const html = fs.readFileSync(promptsOut, 'utf8');
    assert.equal(/zod/i.test(html), false, 'prompts.html must contain 0 bytes of zod');
    assert.equal(/backdrop-filter\s*:/i.test(html), false, 'prompts.html must contain 0 backdrop-filter rules');
    assert.equal(html.includes('\u00b7'), false, 'prompts.html must contain 0 literal middle-dot U+00B7');

    const dispatcher = createMcpDispatcher({ dataDir, projectDir: root, promptsUiHtmlPath: promptsOut });
    const openRes = await dispatcher.callTool('app_open_prompts', {});
    assert.equal(openRes.isError, undefined);
    assert.equal(openRes.structuredContent.prompts.totalCount, 6);

    const addRes = await dispatcher.callTool('app_prompts_manage', {
      action: 'upsert',
      title: 'MCP 新增预设',
      content: '检查 {{file}}',
      category: '编码',
      pinned: true,
    });
    assert.equal(addRes.isError, undefined);
    assert.equal(addRes.structuredContent.totalCount, 7);

    const readRes = await dispatcher.handleJsonRpc({
      jsonrpc: '2.0',
      id: 99,
      method: 'resources/read',
      params: { uri: 'ui://context-cache/prompts.html' },
    });
    assert.equal(readRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(readRes.result.contents[0].text.includes('qpList'));

    await dispatcher.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Prompt-Preset Creator builds meta-prompt, parses loose Markdown JSON, and persists via ctx prompts add --stdin', async () => {
  const root = makeTmpDir();
  const dataDir = path.join(root, 'data');
  const opts = { dataDir };
  try {
    // 1. Meta-prompt without userRequest (attach mode) and with userRequest (combined send mode)
    const bare = buildPromptCreatorMetaPrompt({ lang: 'zh-CN' }, opts);
    assert.equal(bare.hasUserRequest, false);
    assert.ok(bare.prompt.includes('prompts add --stdin'));
    assert.ok(bare.prompt.includes('常用'));

    const combined = buildPromptCreatorMetaPrompt({ userRequest: '排查前端白屏问题', lang: 'zh-CN' }, opts);
    assert.equal(combined.hasUserRequest, true);
    assert.ok(combined.prompt.includes('排查前端白屏问题'));

    const enMeta = buildPromptCreatorMetaPrompt({ userRequest: 'Review SQL migrations', lang: 'en' }, opts);
    assert.ok(enMeta.prompt.includes('Antigravity Hub Prompt-Preset Creator'));
    assert.ok(enMeta.prompt.includes('Review SQL migrations'));

    // 2. Loose Markdown fenced single-object JSON import works without stripping prose
    const aiReply = [
      '好的，为你设计了以下提示词预设：',
      '```json',
      JSON.stringify({
        title: '前端白屏排查',
        category: '调试',
        action: 'send',
        pinned: true,
        content: '请检查 {{页面组件}} 是否存在未捕获异常或空数据渲染。',
      }, null, 2),
      '```',
    ].join('\n');
    const imported = importPromptsBundle(aiReply, 'merge', opts);
    assert.equal(imported.importResult.added, 1);
    assert.ok(imported.presets.some((p) => p.title === '前端白屏排查'));

    // 3. CLI `bin/ctx.mjs prompts add --stdin` saves directly into presets.json
    const cliScript = path.resolve('bin/ctx.mjs');
    const cliPayload = JSON.stringify({
      title: 'CLI 直写测试预设',
      category: '编码',
      action: 'attach',
      pinned: false,
      content: '回答时请先给结论再给步骤。',
    });
    const proc = spawnSync(process.execPath, ['--no-warnings', cliScript, 'prompts', 'add', '--stdin', '--json'], {
      input: cliPayload,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, CONTEXT_CACHE_DATA_DIR: dataDir },
    });
    assert.equal(proc.status, 0, `CLI exited with ${proc.status}: ${proc.stderr}`);
    const afterCli = listPromptsState(opts);
    assert.ok(afterCli.presets.some((p) => p.title === 'CLI 直写测试预设' && p.action === 'attach'));

    // 4. MCP app_prompts_manage build_creator_prompt action
    const dispatcher = createMcpDispatcher({ dataDir, projectDir: root });
    const res = await dispatcher.callTool('app_prompts_manage', {
      action: 'build_creator_prompt',
      userRequest: '写周报预设',
    });
    assert.equal(res.isError, undefined);
    assert.ok(res.structuredContent.prompt.includes('写周报预设'));
    await dispatcher.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
