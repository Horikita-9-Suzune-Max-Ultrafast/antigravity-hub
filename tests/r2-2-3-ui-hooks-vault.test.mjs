import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOOKS_MODES,
  detectCurrentHooksMode,
  getHooksModeStatus,
  setHooksMode,
  restoreCustomHooksBackup,
} from '../src/core/hooks-mode.mjs';
import { TOOL_DEFINITIONS } from '../src/mcp/tool-definitions.mjs';
import { MAX_UI_BUNDLE_BYTES } from '../src/ui/build-ui.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join('D:\\temp\\hub-r2-test\\', 'r2-3-hooks-'));
  const dataDir = path.join(root, 'data');
  const pluginDir = path.join(root, 'plugin');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'hooks.json'), JSON.stringify({ 'context-cache': {} }, null, 2) + '\n', 'utf8');
  return { root, dataDir, pluginDir, configDir, options: { dataDir, pluginDir, configDir } };
}

test('R2-3 Hooks 3-mode safe switch, confirm gate, custom protection & backup restore', () => {
  fs.mkdirSync('D:\\temp\\hub-r2-test', { recursive: true });
  const env = makeTempEnv();
  try {
    assert.deepEqual(HOOKS_MODES, ['off', 'session_start_only', 'legacy_full']);
    assert.equal(getHooksModeStatus(env.options).detectedMode, 'off');

    // Requires confirm: true
    const noConfirm = setHooksMode({ mode: 'legacy_full', confirm: false, options: env.options });
    assert.equal(noConfirm.ok, false);
    assert.equal(noConfirm.code, 'CONFIRM_REQUIRED');

    // off -> session_start_only -> legacy_full -> off
    const s1 = setHooksMode({ mode: 'session_start_only', confirm: true, options: env.options });
    assert.equal(s1.ok, true);
    assert.equal(s1.reloadRequired, true);
    assert.equal(detectCurrentHooksMode(env.options).mode, 'session_start_only');
    assert.equal(s1.config.hooks.sessionStartBrief, true);
    assert.equal(s1.config.hooks.postInvocationBanner, false);
    assert.equal(s1.config.hooksMode, 'session_start_only');

    const s2 = setHooksMode({ mode: 'legacy_full', confirm: true, options: env.options });
    assert.equal(s2.ok, true);
    assert.equal(detectCurrentHooksMode(env.options).mode, 'legacy_full');
    assert.equal(s2.config.hooks.postInvocationBanner, true);
    assert.equal(s2.config.hooks.stopAutoSnapshot, true);
    assert.equal(s2.config.hooks.timingHooks, true);

    const s3 = setHooksMode({ mode: 'off', confirm: true, options: env.options });
    assert.equal(s3.ok, true);
    assert.equal(detectCurrentHooksMode(env.options).mode, 'off');
    assert.equal(s3.config.hooks.sessionStartBrief, false);

    // Custom hooks.json protection
    const customJson = JSON.stringify({ 'context-cache': { Stop: [{ type: 'command', command: 'echo custom' }] } }, null, 2);
    fs.writeFileSync(path.join(env.pluginDir, 'hooks.json'), customJson, 'utf8');
    const det = detectCurrentHooksMode(env.options);
    assert.equal(det.isCustom, true);

    const blocked = setHooksMode({ mode: 'off', confirm: true, options: env.options });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.code, 'CUSTOM_HOOKS_DETECTED');
    assert.ok(blocked.backupPath && fs.existsSync(blocked.backupPath));
    // Original custom file MUST stay intact when refused!
    assert.equal(fs.readFileSync(path.join(env.pluginDir, 'hooks.json'), 'utf8'), customJson);

    // Explicit overwriteCustom: true replaces and remembers backup
    const ov = setHooksMode({ mode: 'off', confirm: true, overwriteCustom: true, options: env.options });
    assert.equal(ov.ok, true);
    assert.equal(detectCurrentHooksMode(env.options).mode, 'off');

    // Restore custom backup cleanly
    const rest = restoreCustomHooksBackup({ confirm: true, options: env.options });
    assert.equal(rest.ok, true);
    assert.equal(fs.readFileSync(path.join(env.pluginDir, 'hooks.json'), 'utf8'), customJson);

    // Reject backup path traversal outside dataDir/backups
    const badRest = restoreCustomHooksBackup({
      backupPath: path.join(os.tmpdir(), 'outside.json'),
      confirm: true,
      options: env.options,
    });
    assert.equal(badRest.ok, false);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('R2-2 Shared UI bundle contracts: zero globalLauncherView hijack, hubMonitorRoot, size budgets & zero zod/backdrop-filter', () => {
  const dashPath = path.join(ROOT_DIR, 'dist', 'dashboard.html');
  const monPath = path.join(ROOT_DIR, 'dist', 'monitor.html');
  const stepsPath = path.join(ROOT_DIR, 'dist', 'steps.html');
  assert.ok(fs.existsSync(dashPath) && fs.existsSync(monPath) && fs.existsSync(stepsPath));

  const dash = fs.readFileSync(dashPath, 'utf8');
  const mon = fs.readFileSync(monPath, 'utf8');
  const steps = fs.readFileSync(stepsPath, 'utf8');

  assert.ok(Buffer.byteLength(dash, 'utf8') <= MAX_UI_BUNDLE_BYTES, 'dashboard <= 650 KiB');
  assert.ok(Buffer.byteLength(mon, 'utf8') <= 350_000, 'monitor <= 350 KiB');
  assert.ok(Buffer.byteLength(steps, 'utf8') <= 65_536, 'steps <= 65 KiB');

  assert.equal(dash.includes('hubMonitorRoot'), true, 'dashboard embeds #hubMonitorRoot');
  assert.equal(dash.includes('id="globalLauncherView"'), false, 'dashboard removed legacy globalLauncherView hijack');
  assert.equal(dash.includes('id=globalLauncherView'), false, 'dashboard removed unquoted globalLauncherView hijack');
  assert.equal(/backdrop-filter\s*:/i.test(dash), false, 'zero backdrop-filter in dashboard');
  assert.equal(steps.includes('app_monitor_rpc'), true, 'steps-app routes through app_monitor_rpc');
});

test('R2-3 Model-visible tool freeze (exact 5 tools, <= 3100 B, rules <= 1200 B, skills <= 4200 B)', () => {
  const modelVisible = TOOL_DEFINITIONS.filter((t) => {
    const vis = t?._meta?.ui?.visibility;
    return !Array.isArray(vis) || !vis.includes('app') || vis.includes('model');
  });
  const names = modelVisible.map((t) => t.name).sort();
  assert.deepEqual(names, ['ctx_brief', 'ctx_doctor', 'ctx_open_monitor', 'ctx_save', 'ctx_search']);

  const modelBytes = Buffer.byteLength(JSON.stringify(modelVisible), 'utf8');
  assert.ok(modelBytes <= 3100, `Expected model-visible tools <= 3100 B, got ${modelBytes}`);

  const totalBytes = Buffer.byteLength(JSON.stringify(TOOL_DEFINITIONS), 'utf8');
  assert.ok(totalBytes <= 13_200, `Expected all tools <= 13200 B, got ${totalBytes}`);

  const rulesBytes = fs.statSync(path.join(ROOT_DIR, 'plugin', 'rules', 'AGENTS.md')).size;
  const skillBytes = fs.statSync(path.join(ROOT_DIR, 'plugin', 'skills', 'context-cache', 'SKILL.md')).size;
  assert.ok(rulesBytes <= 1200, `Rules <= 1200 B, got ${rulesBytes}`);
  assert.ok(skillBytes <= 4200, `Skill <= 4200 B, got ${skillBytes}`);
});
