import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { normalizeHookPayload, isDriftEntryResolvedByKnownKeys } from '../src/adapters/antigravity/normalize.mjs';
import { handleHookEvent } from '../src/adapters/antigravity/hook.mjs';
import { runDoctor, pruneResolvedDriftEntries, repairLocalState } from '../src/core/doctor.mjs';
import { queryAuditStats } from '../src/core/telemetry/audit-monitor.mjs';
import { saveMemory } from '../src/core/vault.mjs';
import { getDataPaths } from '../src/core/paths.mjs';
import { appendJsonl, readJsonlSafe } from '../src/core/storage.mjs';
import { buildMainRuntimeSource, buildRendererRuntimeSource } from '../src/core/i18n/payload-templates.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('v2.38 compat: normalizeHookPayload accepts HookArgsCommon fields with zero drift and doctor prunes resolved drift', async () => {
  const root = makeTmpDir('cc-v238-drift-');
  const dataDir = path.join(root, 'data');
  try {
    const res = normalizeHookPayload(
      {
        conversationId: 'conv-1',
        rootConversationId: 'conv-root-1',
        parentConversationId: 'conv-parent-1',
        executionId: 'exec-1',
        agentName: 'research',
        isBattleMode: false,
        callerContext: 'subagent',
        trajectorySource: 'desktop',
        invokedBy: 'agent',
        hookEventName: 'PreInvocation',
        cwd: root,
        workspacePaths: [root],
        invocationNum: 2,
        initialNumSteps: 10,
      },
      'PreInvocation',
      { dataDir }
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.driftReasons, []);
    assert.equal(res.normalized.rootConversationId, 'conv-root-1');
    assert.equal(res.normalized.parentConversationId, 'conv-parent-1');
    assert.equal(res.normalized.agentName, 'research');
    assert.equal(res.normalized.executionId, 'exec-1');

    // Seed historical resolved drift + one genuinely unknown drift
    const paths = getDataPaths({ dataDir });
    appendJsonl(paths.driftLogFile, {
      ts: '2026-12-04T05:00:00Z',
      event: 'PreInvocation',
      reasons: ['unknown_keys:rootConversationId'],
      unknownKeys: ['rootConversationId'],
    });
    appendJsonl(paths.driftLogFile, {
      ts: '2026-12-08T05:00:00Z',
      event: 'PreInvocation',
      reasons: ['unknown_keys:futureBrandNewField'],
      unknownKeys: ['futureBrandNewField'],
    });

    assert.equal(isDriftEntryResolvedByKnownKeys({ reasons: ['unknown_keys:rootConversationId'], unknownKeys: ['rootConversationId'] }), true);
    assert.equal(isDriftEntryResolvedByKnownKeys({ reasons: ['unknown_keys:futureBrandNewField'], unknownKeys: ['futureBrandNewField'] }), false);

    const pruned = pruneResolvedDriftEntries({ dataDir });
    assert.equal(pruned.removed, 1);
    assert.equal(pruned.remaining, 1);
    const remaining = readJsonlSafe(paths.driftLogFile);
    assert.equal(remaining.length, 1);
    assert.deepEqual(remaining[0].unknownKeys, ['futureBrandNewField']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v2.38 compat: Stop checkpoint isolates IDs across projects and Doctor tolerates legacy duplicate IDs without deleting files', async () => {
  const root = makeTmpDir('cc-v238-stop-');
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'antigravity');
  const projA = path.join(root, 'proj-a');
  const projB = path.join(root, 'proj-b');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ hooks: { stopAutoSnapshot: true } })
    );
    const convId = '11111111-2222-4333-8444-555555555555';
    const tDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(tDir, { recursive: true });
    const tPath = path.join(tDir, 'transcript.jsonl');
    fs.writeFileSync(
      tPath,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date().toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 1200,
        cache_read_tokens: 9000,
        output_tokens: 200,
      }) + '\n'
    );

    await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath: tPath,
        cwd: projA,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
        lastUserInput: 'Project A work',
      },
      'Stop',
      { dataDir, appDataDir }
    );
    await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath: tPath,
        cwd: projB,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
        lastUserInput: 'Project B work',
      },
      'Stop',
      { dataDir, appDataDir }
    );

    const docClean = runDoctor({ dataDir, pluginDir: path.join(root, 'missing-plugin') });
    assert.equal(docClean.index.ok, true);
    assert.equal(docClean.index.truthMemories, 2);
    assert.equal(docClean.index.dbMemories, 2);
    assert.deepEqual(docClean.index.duplicateMemoryIds, []);

    // Simulate legacy duplicate ID across two project dirs
    const dupA = saveMemory({ id: 'mem_legacy_dup', projectDir: projA, kind: 'checkpoint', title: 'Legacy A', summary: 'A' }, { dataDir });
    const dupB = saveMemory({ id: 'mem_legacy_dup', projectDir: projB, kind: 'checkpoint', title: 'Legacy B', summary: 'B' }, { dataDir });
    assert.ok(fs.existsSync(dupA.filePath) && fs.existsSync(dupB.filePath));

    const rep = await repairLocalState({ dataDir, pluginDir: path.join(root, 'missing-plugin') });
    assert.equal(rep.report.index.ok, true);
    assert.equal(rep.report.index.truthMemories, 3);
    assert.equal(rep.report.index.truthRawMemoryFiles, 4);
    assert.equal(rep.report.index.dbMemories, 3);
    assert.deepEqual(rep.report.index.duplicateMemoryIds, ['mem_legacy_dup']);
    // Both original files must remain untouched
    assert.ok(fs.existsSync(dupA.filePath) && fs.existsSync(dupB.filePath));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v2.38 compat: audit-monitor detects host log silence and reports lastEventAt', () => {
  const root = makeTmpDir('cc-v238-audit-');
  const dataDir = path.join(root, 'data');
  const logPath = path.join(root, 'language_server.log');
  try {
    // Write >10KiB of non-monitor logs mimicking Antigravity 2.38.0 default language_server.log
    const line = 'ERROR: logging before google.Init: I1208 12:46:12.344110       1 plugins.go:100] Loaded plugin ok\n';
    fs.writeFileSync(logPath, line.repeat(200), 'utf8');

    const stats = queryAuditStats(0, 1000, { dataDir, auditLogPath: logPath });
    assert.equal(stats.available, true);
    assert.equal(stats.logSilent, true);
    assert.equal(stats.lastEventAt, null);
    assert.equal(stats.liteRuns, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v2.38 compat: plugin/plugin.json keeps suggestedPrompts within Antigravity 2.38.0 cap (<= 3)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('plugin/plugin.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.suggestedPrompts));
  assert.ok(pkg.suggestedPrompts.length >= 1 && pkg.suggestedPrompts.length <= 3);
});

test('v2.38 compat: main runtime localizes Menu.setApplicationMenu non-destructively so dist/menu.js async File lookup keeps working', () => {
  class MockMenuItem {
    constructor(opts = {}) {
      Object.assign(this, opts);
    }
  }
  class MockMenu {
    constructor() {
      this.items = [];
    }
    append(item) {
      this.items.push(item);
    }
    insert(pos, item) {
      this.items.splice(pos, 0, item);
    }
  }

  let appliedMenu = null;
  MockMenu.buildFromTemplate = (tpl) => tpl;
  MockMenu.setApplicationMenu = (m) => {
    appliedMenu = m;
  };
  MockMenu.getApplicationMenu = () => appliedMenu;

  const mockElectron = {
    Menu: MockMenu,
    MenuItem: MockMenuItem,
    ipcMain: { handle() {} },
    webContents: { getAllWebContents: () => [] },
    BrowserWindow: { getAllWindows: () => [] },
  };

  const mainSrc = buildMainRuntimeSource({
    version: 1,
    config: { translationEnabled: true, menuLocalizationEnabled: true, brandMode: 'original' },
    menu: {
      File: '文件',
      Edit: '编辑',
      'New Window': '新建窗口',
      'Connect to WSL': '连接到 WSL',
    },
    ui: {},
  });

  const sandbox = {
    globalThis: {},
    require: (id) => {
      if (id === 'electron') return mockElectron;
      if (id === 'fs') return fs;
      if (id === 'path') return path;
      throw new Error(`Unexpected require: ${id}`);
    },
    Uint8Array,
    Set,
    Array,
    Object,
    String,
    Number,
    Date,
    JSON,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(mainSrc, sandbox);

  // Mimic Antigravity 2.38.0 dist/menu.js setupApplicationMenu + async addWslConnectMenu
  const rawAppMenu = new MockMenu();
  const fileSub = new MockMenu();
  fileSub.append(new MockMenuItem({ label: 'New Window', click: () => 'new-win' }));
  rawAppMenu.append(new MockMenuItem({ label: 'File', submenu: fileSub }));
  rawAppMenu.append(new MockMenuItem({ label: 'Edit', submenu: new MockMenu() }));

  mockElectron.Menu.setApplicationMenu(rawAppMenu);
  assert.equal(appliedMenu.items[0].label, '文件');
  assert.equal(appliedMenu.items[0].submenu.items[0].label, '新建窗口');
  assert.equal(appliedMenu.items[1].label, '编辑');
  // Original rawAppMenu stays English so async addWslConnectMenu can still find 'File'
  assert.equal(rawAppMenu.items[0].label, 'File');
  assert.equal(mockElectron.Menu.getApplicationMenu(), rawAppMenu);

  // Async WSL injection matching dist/menu.js addItemToSubmenu(menu, 'File', 1, ...)
  const fileItem = rawAppMenu.items.find((it) => it.label === 'File');
  assert.ok(fileItem, 'Original File menu must remain discoverable by English label');
  fileItem.submenu.insert(1, new MockMenuItem({ label: 'Connect to WSL' }));
  mockElectron.Menu.setApplicationMenu(rawAppMenu);

  assert.equal(appliedMenu.items[0].submenu.items.length, 2);
  assert.equal(appliedMenu.items[0].submenu.items[1].label, '连接到 WSL');
});

test('v2.38 compat: renderer appearance engine masks active data-browser-hole rects and respects --background CSS var', () => {
  const root = makeTmpDir('cc-v238-wcv-');
  const appFile = path.join(root, 'runtime-appearance.json');
  fs.writeFileSync(
    appFile,
    JSON.stringify({
      enabled: true,
      mode: 'preset',
      opacity: 0.3,
      scrimOpacity: 0.2,
      saturation: 100,
      preset: { id: 'p1', darkCss: 'linear-gradient(#111,#222)', lightCss: 'linear-gradient(#eee,#fff)' },
    })
  );

  try {
    const src = buildRendererRuntimeSource(
      { version: 1, config: { translationEnabled: false }, ui: {}, menu: {}, patterns: [] },
      '',
      appFile
    );

    const styleProps = new Map();
    const mkEl = (id = '') => {
      const el = {
        id,
        dataset: {},
        children: [],
        attrs: {},
        style: {
          setProperty(k, v) { styleProps.set(`${el.id}:${k}`, v); },
          removeProperty(k) { styleProps.delete(`${el.id}:${k}`); },
        },
        setAttribute(k, v) { this.attrs[k] = v; },
        appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
        removeChild(c) { this.children = this.children.filter((x) => x !== c); },
        querySelector(sel) {
          const m = sel.match(/data-wp-slot="(\d+)"/);
          if (m) return this.children.find((c) => c.attrs['data-wp-slot'] === m[1]) || null;
          return null;
        },
      };
      return el;
    };

    const docEl = mkEl('html');
    const bodyEl = mkEl('body');
    const byId = new Map();
    const holeEl = {
      getBoundingClientRect: () => ({ left: 100, top: 50, right: 500, bottom: 450, width: 400, height: 400 }),
    };

    const mockDocument = {
      readyState: 'complete',
      hidden: false,
      documentElement: docEl,
      body: bodyEl,
      createElement() {
        const el = mkEl('');
        const origSetId = Object.getOwnPropertyDescriptor(el, 'id');
        let curId = '';
        Object.defineProperty(el, 'id', {
          get: () => curId,
          set: (v) => { curId = v; if (v) byId.set(v, el); },
          configurable: true,
        });
        return el;
      },
      getElementById: (id) => byId.get(id) || null,
      querySelectorAll: (sel) => (sel.includes('data-browser-hole') ? [holeEl] : []),
      addEventListener() {},
      removeEventListener() {},
    };

    const mockWindow = {
      getComputedStyle(el) {
        if (el === docEl) {
          return {
            backgroundColor: 'rgba(0, 0, 0, 0)',
            getPropertyValue: (prop) => (prop === '--background' ? '#131313' : ''),
          };
        }
        return { backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: () => '' };
      },
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    };

    const sandbox = {
      globalThis: {},
      window: mockWindow,
      document: mockDocument,
      require: (id) => {
        if (id === 'fs') return fs;
        if (id === 'path') return path;
        throw new Error(`Unexpected require: ${id}`);
      },
      setTimeout,
      clearTimeout,
      Date,
      Math,
      Number,
      String,
      Array,
      Object,
      Map,
      WeakSet,
      RegExp,
      JSON,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(src, sandbox);

    const clip = styleProps.get('agy-hub-wallpaper-layer:clip-path');
    assert.ok(clip && clip.startsWith('polygon(evenodd, '), `Expected evenodd clip-path for WCV hole, got: ${clip}`);
    assert.ok(clip.includes('116px 66px') && clip.includes('516px 466px'), `Expected +16px bleed-adjusted hole coords, got: ${clip}`);
    // --background: #131313 => dark theme => screen blend mode (not multiply)
    assert.equal(styleProps.get('agy-hub-wallpaper-layer:mix-blend-mode'), 'screen');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v2.39 compat: normalizeHookPayload accepts 2.39.0 optional proto fields (modelOutput, modelThinking, finalModelOutput, result) with zero drift', () => {
  const root = makeTmpDir('cc-v239-proto-');
  const dataDir = path.join(root, 'data');
  try {
    const postInv = normalizeHookPayload(
      {
        conversationId: 'conv-239',
        rootConversationId: 'conv-239',
        hookEventName: 'PostInvocation',
        cwd: root,
        invocationNum: 3,
        initialNumSteps: 12,
        modelOutput: 'Final response snippet',
        modelThinking: 'Internal reasoning snippet',
      },
      'PostInvocation',
      { dataDir }
    );
    assert.equal(postInv.ok, true);
    assert.deepEqual(postInv.driftReasons, []);

    const stopEv = normalizeHookPayload(
      {
        conversationId: 'conv-239',
        rootConversationId: 'conv-239',
        hookEventName: 'Stop',
        cwd: root,
        executionNum: 1,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
        finalModelOutput: 'Completed task cleanly.',
      },
      'Stop',
      { dataDir }
    );
    assert.equal(stopEv.ok, true);
    assert.deepEqual(stopEv.driftReasons, []);

    const postTool = normalizeHookPayload(
      {
        conversationId: 'conv-239',
        hookEventName: 'PostToolUse',
        cwd: root,
        stepIdx: 5,
        toolCall: { name: 'read_file' },
        result: 'ok',
        invokedBy: 'agent',
      },
      'PostToolUse',
      { dataDir }
    );
    assert.equal(postTool.ok, true);
    assert.deepEqual(postTool.driftReasons, []);

    // Verify renderer WCV hole selector excludes empty-string attr matching 2.39.0 isBareBrowserHoleAtDip
    const rendererSrc = buildRendererRuntimeSource(
      { version: 1, config: { translationEnabled: false }, ui: {}, menu: {}, patterns: [] },
      '',
      ''
    );
    assert.ok(
      rendererSrc.includes('[data-browser-hole]:not([data-browser-hole="false"]):not([data-browser-hole=""])'),
      'Renderer WCV hole selector must exclude both "false" and "" to match 2.39.0 isBareBrowserHoleAtDip'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
