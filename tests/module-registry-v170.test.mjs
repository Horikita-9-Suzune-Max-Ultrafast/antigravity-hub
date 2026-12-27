import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
import {
  MODULE_REGISTRY,
  CONSOLE_MODULES,
  OPTIONAL_MODULE_IDS,
  resolveModuleTarget,
  isModuleEnabled,
  getEnabledModules,
} from '../src/core/module-registry.mjs';
import { DEFAULT_CONFIG, sanitizeConfig, loadConfig, saveConfig } from '../src/core/config.mjs';
import { compileRuntimeBundle } from '../src/core/i18n/dictionary.mjs';
import { buildRendererRuntimeSource } from '../src/core/i18n/payload-templates.mjs';
import { triggerApplyPatch, triggerRestorePatch } from '../src/core/i18n/index.mjs';
import { buildAsarFromMap } from '../src/core/i18n/asar.mjs';
import { createMcpDispatcher, TOOL_DEFINITIONS } from '../src/mcp/server.mjs';
import { buildUi, resolveHtmlIncludes, MAX_UI_BUNDLE_BYTES } from '../src/ui/build-ui.mjs';

function makeTmpDir(prefix = 'cc-v170-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeClientInstall(root) {
  const installDir = path.join(root, 'Antigravity');
  const resourcesDir = path.join(installDir, 'resources');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const asarPath = path.join(resourcesDir, 'app.asar');
  buildAsarFromMap(asarPath, {
    'package.json': JSON.stringify({ name: 'antigravity', version: '2.36.0' }),
    'dist/main.js': 'console.log("main");\n',
    'dist/preload.js': 'console.log("preload");\n',
  });

  return { installDir, dataDir, asarPath };
}

test('MODULE_REGISTRY defines 4 zero-tamper core modules + 1 optional clientMods with legacy aliases', () => {
  assert.deepEqual(CONSOLE_MODULES, ['monitor', 'review', 'governance', 'prompts', 'clientMods']);
  assert.deepEqual(OPTIONAL_MODULE_IDS, ['review', 'governance', 'prompts', 'clientMods']);
  assert.equal(MODULE_REGISTRY.find((m) => m.id === 'monitor')?.locked, true);
  assert.equal(MODULE_REGISTRY.find((m) => m.id === 'prompts')?.defaultEnabled, true);
  assert.equal(MODULE_REGISTRY.find((m) => m.id === 'clientMods')?.defaultEnabled, false);

  // I18N_ISOLATED: legacy 'i18n' no longer opens a localization page; falls back to monitor
  assert.deepEqual(resolveModuleTarget('i18n', 'dict'), {
    module: 'monitor',
    subTab: 'dict',
    nestedTab: null,
    fromLegacyAlias: null,
  });
  assert.deepEqual(resolveModuleTarget('appearance', 'tuning'), {
    module: 'clientMods',
    subTab: 'appearance',
    nestedTab: 'tuning',
    fromLegacyAlias: 'appearance',
  });
  assert.deepEqual(MODULE_REGISTRY.find((m) => m.id === 'clientMods')?.subTabs, ['runtime', 'appearance']);
  assert.equal(resolveModuleTarget('unknown-mod').module, 'monitor');

  assert.deepEqual(getEnabledModules(DEFAULT_CONFIG), ['monitor', 'review', 'governance', 'prompts']);
  assert.equal(isModuleEnabled(DEFAULT_CONFIG, 'clientMods'), false);
  assert.equal(isModuleEnabled(DEFAULT_CONFIG, 'prompts'), true);
  assert.equal(isModuleEnabled(DEFAULT_CONFIG, 'monitor'), true);
});

test('config v2 -> v3 migration preserves legacy i18n/appearance opt-in and strips legacy quota fields', () => {
  assert.equal(DEFAULT_CONFIG.version, 3);
  assert.equal('quotaGroups' in DEFAULT_CONFIG, false);
  assert.equal('quotaCalibrations' in DEFAULT_CONFIG, false);
  assert.deepEqual(DEFAULT_CONFIG.modules, {
    review: true,
    governance: true,
    prompts: true,
    clientMods: false,
  });

  // I18N_ISOLATED: legacy v2 with i18n enabled does NOT auto-enable clientMods or localization
  const ack = '2026-11-20T00:00:00.000Z';
  const migratedI18n = sanitizeConfig({
    version: 2,
    i18n: { enabled: true, riskAcknowledgedAt: ack },
    console: { defaultModule: 'i18n' },
    quotaGroups: [{ id: 'legacy' }],
    quotaCalibrations: { legacy: {} },
  });
  assert.equal(migratedI18n.version, 3);
  assert.equal(migratedI18n.i18n.enabled, false);
  assert.equal(migratedI18n.modules.clientMods, false);
  assert.equal(migratedI18n.clientMods.riskAcknowledgedAt, ack);
  assert.equal(migratedI18n.console.defaultModule, 'monitor');
  assert.equal('quotaGroups' in migratedI18n, false);
  assert.equal('quotaCalibrations' in migratedI18n, false);

  // Legacy v2 with i18n disabled keeps clientMods = false and resets defaultModule to monitor
  const migratedOff = sanitizeConfig({
    version: 2,
    i18n: { enabled: false },
    console: { defaultModule: 'appearance' },
  });
  assert.equal(migratedOff.modules.clientMods, false);
  assert.equal(migratedOff.console.defaultModule, 'monitor');

  // Legacy appearance/state.json enabled = true auto-migrates clientMods = true on loadConfig
  const root = makeTmpDir('cc-v170-mig-');
  try {
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(path.join(dataDir, 'appearance'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ version: 2, i18n: { enabled: false } }), 'utf8');
    fs.writeFileSync(
      path.join(dataDir, 'appearance', 'state.json'),
      JSON.stringify({ version: 1, enabled: true }),
      'utf8'
    );
    const loaded = loadConfig({ dataDir });
    assert.equal(loaded.modules.clientMods, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shared app.asar runtime decouples translationEnabled from wallpaper-only patching', async () => {
  const root = makeTmpDir('cc-v170-rt-');
  try {
    const { installDir, dataDir } = createFakeClientInstall(root);
    const opts = { dataDir, installDir };

    // 1. Default (clientMods: false) rejects wallpaper runtime apply_patch
    await assert.rejects(
      () => triggerApplyPatch({ runtimeOnly: true, skipProcessControl: true, relaunch: false }, opts),
      /默认已关闭.*风控/
    );

    // 2. Enable clientMods ONLY (keep i18n hard-isolated OFF for wallpaper-only usage)
    saveConfig(
      {
        modules: { clientMods: true },
        clientMods: { riskAcknowledgedAt: new Date().toISOString() },
        i18n: { enabled: true },
      },
      opts
    );

    const compiledOff = compileRuntimeBundle(opts);
    assert.equal(compiledOff.bundle.config.translationEnabled, false);
    assert.equal(compiledOff.bundle.config.menuLocalizationEnabled, false);

    // Wallpaper-only runtime patch succeeds while keeping translation hard-disabled
    const applyRes = await triggerApplyPatch({ runtimeOnly: true, skipProcessControl: true, relaunch: false }, opts);
    assert.equal(applyRes.ok, true);

    // Verify renderer runtime respects translationEnabled: false in sandbox
    const runtimeSrcOff = buildRendererRuntimeSource(compiledOff.bundle, '', '');
    const fakeTextNode = { nodeType: 3, nodeValue: 'Settings', parentElement: null, isConnected: true };
    const sandboxOff = {
      globalThis: {},
      document: {
        title: 'Settings',
        documentElement: { nodeType: 1, tagName: 'HTML' },
        createElement: () => ({ matches: () => false }),
        createTreeWalker: () => {
          let yielded = false;
          return {
            nextNode: () => {
              if (yielded) return null;
              yielded = true;
              return fakeTextNode;
            },
          };
        },
      },
      MutationObserver: class {
        observe() {}
        takeRecords() { return []; }
      },
      NodeFilter: { FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
      setTimeout,
      clearTimeout,
    };
    vm.runInNewContext(runtimeSrcOff, sandboxOff);
    assert.equal(fakeTextNode.nodeValue, 'Settings', 'Renderer must skip DOM translation when translationEnabled is false');

    // 3. Disable clientMods -> restore_patch still works as escape hatch
    saveConfig({ modules: { clientMods: false } }, opts);
    const restoreRes = await triggerRestorePatch({ skipProcessControl: true, relaunch: false }, opts);
    assert.equal(restoreRes.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP dispatcher removes legacy quota tools, routes legacy module aliases, and returns patchSummary', async () => {
  const toolNames = TOOL_DEFINITIONS.map((t) => t.name);
  assert.equal(toolNames.includes('app_get_quota'), false);
  assert.equal(toolNames.includes('app_calibrate_quota'), false);

  const root = makeTmpDir('cc-v170-mcp-');
  try {
    const dataDir = path.join(root, 'data');
    const dispatcher = createMcpDispatcher({ dataDir, projectDir: root });

    // 1. app_config_manage get includes patchSummary
    const cfgRes = await dispatcher.callTool('app_config_manage', { action: 'get' });
    assert.ok(cfgRes.structuredContent.patchSummary);
    assert.equal(typeof cfgRes.structuredContent.patchSummary.patched, 'boolean');

    // 2. Requesting isolated 'i18n' never opens a localization tab; falls back cleanly to monitor
    const openIsolated = await dispatcher.callTool('ctx_open_monitor', { module: 'i18n' });
    assert.equal(openIsolated.structuredContent.initialModule, 'monitor');
    assert.equal(openIsolated.structuredContent.fromLegacyAlias, null);

    // Requesting 'appearance' while clientMods is disabled reports disabledRequestedModule
    const openDisabled = await dispatcher.callTool('ctx_open_monitor', { module: 'appearance' });
    assert.equal(openDisabled.structuredContent.initialModule, 'monitor');
    assert.equal(openDisabled.structuredContent.disabledRequestedModule, 'clientMods');
    assert.equal(openDisabled.structuredContent.fromLegacyAlias, 'appearance');

    // 3. Enable clientMods -> requesting 'appearance' routes to clientMods/appearance
    await dispatcher.callTool('app_config_manage', {
      action: 'update',
      patch: { modules: { clientMods: true }, clientMods: { riskAcknowledgedAt: new Date().toISOString() } },
    });
    const openEnabled = await dispatcher.callTool('ctx_open_monitor', { module: 'appearance' });
    assert.equal(openEnabled.structuredContent.initialModule, 'clientMods');
    assert.equal(openEnabled.structuredContent.initialSubTab, 'appearance');
    assert.equal(openEnabled.structuredContent.disabledRequestedModule, null);

    await dispatcher.popout?.stop?.();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HTML partial resolver guards traversal and built dashboard meets v1.7.0 modular structure & size gates', async () => {
  assert.throws(
    () => resolveHtmlIncludes('<!-- INCLUDE:../package.json -->', path.join(PROJECT_ROOT, 'src/ui')),
    /Unsafe HTML include path/
  );

  const built = await buildUi({ write: false });
  assert.ok(
    built.byteSize <= MAX_UI_BUNDLE_BYTES,
    `Expected dashboard <= ${MAX_UI_BUNDLE_BYTES} B, got ${built.byteSize} B`
  );

  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'dist/dashboard.html'), 'utf8');
  assert.ok(html.includes('id="module-prompts"'), 'Prompt Presets module must be present');
  assert.ok(html.includes('id="settingsModPromptsSwitch"'), 'Settings toggle for Prompt Presets must be present');
  assert.ok(html.includes('id="module-clientMods"'), 'Unified clientMods module must be present');
  assert.ok(html.includes('id="settingsModulesSection"'), 'Settings Module Manager section must be present');
  assert.ok(html.includes('id="gov-panel-assets"'), 'Merged Governance Assets tab panel must be present');
  assert.ok(html.includes('id="hubMonitorRoot"'), 'R2 shared monitor root #hubMonitorRoot must be mounted');
  assert.equal(html.includes('id="globalLauncherView"'), false, 'Legacy globalLauncherView sidebar hijack must be removed');
  assert.equal(html.includes('data-tab="quota"'), false, 'Legacy hidden quota tab must be removed');
  assert.equal(html.includes('id="module-appearance"'), false, 'Legacy top-level appearance module must be merged');
  assert.equal(html.includes('id="module-i18n"'), false, 'Legacy top-level i18n module must be merged');
  assert.equal(html.includes('id="cm-panel-i18n"'), false, 'Isolated localization panel must not be bundled in dashboard.html');
  assert.equal(html.includes('id="cmI18nFeatureSwitch"'), false, 'Isolated localization switch must not be bundled in dashboard.html');
  assert.equal(html.includes('id="i18nEntryModal"'), false, 'Isolated dictionary entry modal must not be bundled in dashboard.html');
  assert.equal(html.includes('id="i18nImportModal"'), false, 'Isolated dictionary import modal must not be bundled in dashboard.html');
  assert.equal(
    /<use\b[^>]*\bhref=[^"'\s>]*\//i.test(html),
    false,
    'SVG <use href> must stay quoted so trailing /> is never parsed as part of the symbol ID'
  );
  assert.ok(html.includes('<use href="#ico-pin"/>'), 'SVG sprite <use> icons must remain intact');
});
