import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { applyPrefsPatch } from '../src/ui/monitor/prefs-sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const TEST_ROOT = 'D:\\temp\\hub-r2-test\\ui-v2-polish';
const createdDirs = [];

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'annotations'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  createdDirs.push(root);
  return { root, dataDir, appDataDir, configDir };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('v2.0.0 UI polish & Prefs CAS alias regression', () => {
  it('applyPrefsPatch maps mcpPinnedConversationId & customModelLimits to canonical wire keys and auto-recovers missing/stale fieldRevs against real hub-daemon', async () => {
    const sb = makeSandbox('prefs-alias-cas');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    const client = createDaemonClient({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
    });
    const dl = await client.acquireLease({ kind: 'mcp_app' }, { autoStart: false });

    try {
      const managePrefs = async (args) => {
        const res = await client.rpc('monitor_prefs_manage', args, { leaseId: dl.leaseId });
        if (res && res.ok === false) {
          const err = new Error(`${res.code || 'ERR'}: ${res.error || 'failed'}`);
          err.code = res.code;
          err.statusCode = res.statusCode;
          err.currentFieldRevs = res.currentFieldRevs;
          err.currentPrefs = res.currentPrefs;
          throw err;
        }
        return res;
      };

      // 1) Empty state.fieldRevs: applyPrefsPatch must auto-fetch fieldRevs and persist canonical mcpApp.pinnedConversationId
      const uiState = { prefs: {}, fieldRevs: {}, lang: 'zh-CN', lastRev: 'old' };
      const r1 = await applyPrefsPatch({
        state: uiState,
        patch: { defaultFollowMode: 'pin', mcpPinnedConversationId: 'conv-jump-1' },
        managePrefs,
        isMcpHost: true,
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.prefs.mcpApp.defaultFollowMode, 'pin');
      assert.equal(r1.prefs.mcpApp.pinnedConversationId, 'conv-jump-1');
      assert.equal(uiState.prefs.followMode, 'pin');
      assert.equal(uiState.prefs.pinnedConversationId, 'conv-jump-1');

      // 2) Simulate stale fieldRevs by mutating server-side first
      const stalePinnedRev = uiState.fieldRevs['mcpApp.pinnedConversationId'];
      await managePrefs({
        op: 'update',
        scope: 'mcpApp',
        patch: { pinnedConversationId: 'conv-other' },
        baseFieldRevs: { 'mcpApp.pinnedConversationId': stalePinnedRev },
      });

      // Now uiState still holds stalePinnedRev; applyPrefsPatch must recover from 409 PREFS_CONFLICT and persist conv-jump-2 + customModelLimits
      const r2 = await applyPrefsPatch({
        state: uiState,
        patch: {
          mcpPinnedConversationId: 'conv-jump-2',
          customModelLimits: { 'custom-test-model': 256000 },
        },
        managePrefs,
        isMcpHost: true,
      });
      assert.equal(r2.ok, true);
      const latest = await managePrefs({ op: 'get' });
      assert.equal(latest.prefs.mcpApp.pinnedConversationId, 'conv-jump-2');
      assert.equal(latest.prefs.shared.modelLimits['custom-test-model'], 256000);
    } finally {
      await client.releaseLease(dl.leaseId, 'test_done');
      await daemon.stop('test_done');
    }
  });

  it('enforces all 4 v2.0.0 screenshot fix style & template contracts', () => {
    const stylesCss = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'styles.css'), 'utf8');
    const addonCss = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'monitor', 'monitor-addon.css'), 'utf8');
    const coreCss = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'monitor', 'monitor-core.css'), 'utf8');
    const costModalJs = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'monitor', 'cost-modal.mjs'), 'utf8');
    const shellHtml = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'monitor', 'monitor-shell.html'), 'utf8');

    // Utility classes & soft tokens in styles.css
    for (const token of ['.text-left', '.pt-2\\.5', '.py-1\\.5', '.py-6', '.gap-x-2', '.gap-y-0\\.5', '--border-subtle', '--surface-tint']) {
      assert.ok(stylesCss.includes(token), `styles.css must define ${token}`);
    }

    // Fig 1: calls-table-r2 deterministic narrow-container grid fallback
    assert.ok(addonCss.includes('.calls-table-r2'), 'monitor-addon.css must style .calls-table-r2');
    assert.ok(coreCss.includes('.calls-table-r2'), 'monitor-core.css must style .calls-table-r2');
    assert.match(addonCss, /@container\s+hubmon\s*\(max-width:\s*579px\)[\s\S]*?\.calls-table-r2/);

    // Fig 2: Cost modal de-nested without .agy-group cages and left-aligned session rows
    assert.ok(costModalJs.includes('cost-summary-band'), 'cost-modal.mjs must use .cost-summary-band');
    assert.ok(costModalJs.includes('cost-section-block'), 'cost-modal.mjs must use .cost-section-block');
    assert.ok(costModalJs.includes('cost-token-tile'), 'cost-modal.mjs must use .cost-token-tile');
    assert.equal(costModalJs.includes('agy-group'), false, 'cost-modal.mjs must not nest .agy-group cages inside cost modal');
    assert.match(addonCss, /\.cost-session-row\s*\{[^}]*text-align\s*:\s*left/);
    assert.match(coreCss, /\.cost-session-row\s*\{[^}]*text-align\s*:\s*left/);

    // Fig 3: Estimated Cost KPI button zero-offset & left-aligned
    for (const [label, css] of [['monitor-addon.css', addonCss], ['monitor-core.css', coreCss]]) {
      const m = css.match(/\.kpi-cost-btn\s*\{([^}]*)\}/);
      assert.ok(m, `${label} must define .kpi-cost-btn`);
      assert.match(m[1], /text-align\s*:\s*left/, `${label} .kpi-cost-btn must be text-align: left`);
      assert.match(m[1], /margin\s*:\s*0/, `${label} .kpi-cost-btn must have zero margin`);
      assert.match(m[1], /padding\s*:\s*0/, `${label} .kpi-cost-btn must have zero padding`);
    }

    // Fig 4: Context KPI band & model-switch simulator separation
    assert.ok(shellHtml.includes('ctx-kpi-band'), 'monitor-shell.html must use .ctx-kpi-band');
    assert.ok(shellHtml.includes('ctx-sim-row'), 'monitor-shell.html must use .ctx-sim-row');
  });
});
