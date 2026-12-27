import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, sanitizeConfig, getModelLimit } from '../src/core/config.mjs';
import { buildCompactBrief } from '../src/core/vault.mjs';
import { handleHookEvent } from '../src/adapters/antigravity/hook.mjs';
import { maybeAutoLaunchPopoutOnStartup } from '../src/mcp/server.mjs';
import { acquireSingleInstanceLock } from '../src/standalone/single-instance.mjs';

function makeTempDir(prefix) {
  const base = process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\temp' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

test('Phase 3: DEFAULT_CONFIG defaults hooks off, budget=0, uiBanner off, and Helium 512K with official pricing', () => {
  assert.equal(DEFAULT_CONFIG.uiBanner.enabled, false);
  assert.equal(DEFAULT_CONFIG.sessionStartBudgetTokens, 0);
  assert.deepEqual(DEFAULT_CONFIG.hooks, {
    sessionStartBrief: false,
    postInvocationBanner: false,
    stopAutoSnapshot: false,
    timingHooks: false,
  });
  assert.equal(getModelLimit('gemini-4-helium', DEFAULT_CONFIG), 512000);
  assert.deepEqual(DEFAULT_CONFIG.pricing['gemini-4-helium'], { input: 1.5, cacheRead: 0.075, output: 7.5 });
  assert.deepEqual(DEFAULT_CONFIG.pricing['gemini-helium'], { input: 1.5, cacheRead: 0.075, output: 7.5 });

  // Legacy config.json containing "gemini-4-helium": null upgrades cleanly to official rate
  const sanitized = sanitizeConfig({ sessionStartBudgetTokens: 0, pricing: { 'gemini-4-helium': null } });
  assert.equal(sanitized.sessionStartBudgetTokens, 0);
  assert.deepEqual(sanitized.pricing['gemini-4-helium'], { input: 1.5, cacheRead: 0.075, output: 7.5 });
});

test('Phase 3: all 4 plugin hooks return {} and write zero memories under default config', async () => {
  const dataDir = makeTempDir('hub-p3-hooks-');
  const projDir = makeTempDir('hub-p3-proj-');
  try {
    for (const ev of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
      const res = await handleHookEvent(
        {
          event: ev,
          conversationId: 'conv-p3-test',
          workspacePaths: [projDir],
          lastUserInput: 'test',
        },
        ev,
        { dataDir }
      );
      assert.deepEqual(res, {}, `${ev} must return empty object by default`);
    }
    const projectsDir = path.join(dataDir, 'projects');
    assert.equal(fs.existsSync(projectsDir) ? fs.readdirSync(projectsDir).length : 0, 0, 'zero memories must be written');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('Phase 3: buildCompactBrief returns empty when budget=0 and skips multi-repo container dirs', () => {
  const dataDir = makeTempDir('hub-p3-vault-');
  const container = makeTempDir('hub-p3-container-');
  try {
    for (const name of ['repoA', 'repoB', 'repoC']) {
      fs.mkdirSync(path.join(container, name, '.git'), { recursive: true });
    }
    const bZero = buildCompactBrief({ projectDir: container, budgetTokens: 0 }, { dataDir });
    assert.equal(bZero.text, '');
    assert.equal(bZero.budgetTokens, 0);
    assert.equal(bZero.skippedReason, 'budget_zero');

    const bCont = buildCompactBrief({ projectDir: container, budgetTokens: 450 }, { dataDir });
    assert.equal(bCont.text, '');
    assert.equal(bCont.skippedReason, 'container_dir');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(container, { recursive: true, force: true });
  }
});

test('Phase 3: plugin/hooks.json is empty opt-out and legacy opt-in backup exists', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.resolve('plugin/hooks.json'), 'utf8'));
  assert.deepEqual(hooksJson['context-cache'], {});
  const legacy = JSON.parse(fs.readFileSync(path.resolve('plugin/hooks.legacy-optin.json'), 'utf8'));
  assert.ok(legacy['context-cache'].SessionStart?.length === 1);
  assert.ok(legacy['context-cache'].Stop?.length === 1);
});

test('Phase 3: legacy plugin suppresses auto-popout when standalone monitor lock is active', async () => {
  const dataDir = makeTempDir('hub-p3-dedup-');
  const lock = acquireSingleInstanceLock({ dataDir });
  let launchCalled = false;
  try {
    const res = await maybeAutoLaunchPopoutOnStartup({
      popout: {
        hasActiveClient: () => false,
        launchWindow: async () => {
          launchCalled = true;
          return { launched: true };
        },
      },
      options: { dataDir, enableStartupAutoPopout: true },
      env: {},
    });
    assert.equal(launchCalled, false);
    assert.equal(res.launched, false);
    assert.equal(res.reason, 'managed_by_standalone');
    assert.equal(res.managedBy, 'standalone');
  } finally {
    lock.release();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
