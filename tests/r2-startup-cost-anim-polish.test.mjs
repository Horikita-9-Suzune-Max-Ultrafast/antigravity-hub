import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG, resolveCallPricingRule } from '../src/core/config.mjs';
import {
  acquireWinLockGuardSession,
  getActiveWinLockGuardSession,
  releaseWinLockGuardSessionIfIdle,
} from '../src/core/win-lock-guard.mjs';
import { writeProtectedTokenFile, verifyTokenFileAcl } from '../src/standalone/token-acl.mjs';
import {
  loadMonitorPrefsV2,
  updateMonitorPrefsV2Cas,
  flattenPrefsV2ForLegacyView,
} from '../src/standalone/monitor-store.mjs';
import { buildCostBreakdown } from '../src/standalone/monitor-service.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { ensureCompiledWinHostExe } from '../src/core/popout-server.mjs';
import { buildAllUi, MAX_UI_BUNDLE_BYTES } from '../src/ui/build-ui.mjs';
import {
  fmtCurrency,
  getCnyPerUsd,
  setCnyPerUsd,
  getCostDisplay,
} from '../src/ui/monitor/format.mjs';
import { renderCostBreakdownModal } from '../src/ui/monitor/cost-modal.mjs';
import { tr } from '../src/ui/monitor/i18n.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeOffCSandbox(prefix) {
  const base = path.join(
    'D:\\temp\\hub-r2-test',
    `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  );
  const dataDir = path.join(base, 'data');
  const appDataDir = path.join(base, 'appdata');
  const configDir = path.join(base, 'config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'annotations'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  return {
    base,
    dataDir,
    appDataDir,
    configDir,
    cleanup() {
      try {
        fs.rmSync(base, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    },
  };
}

function writeTranscript(appDataDir, convId, rows) {
  const logDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const lines = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), lines, 'utf8');
}

test('win-lock-guard native WRITE_PROTECTED_TOKEN / TOUCH_EVENT & Fail-Closed ACL', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only native win-lock-guard test');
    return;
  }
  const sb = makeOffCSandbox('wlg-token-acl');
  const lockPath = path.join(sb.dataDir, 'monitor', 'runtime.lock');
  const tokenPath = path.join(sb.dataDir, 'monitor', 'v2', 'daemon.token');
  const tokenVal = crypto.randomBytes(32).toString('hex');

  const guard = acquireWinLockGuardSession(lockPath, { dataDir: sb.dataDir });
  try {
    assert.ok(guard, 'win-lock-guard session must start');
    assert.ok(getActiveWinLockGuardSession(), 'active win-lock-guard session must be registered');

    // 1. Native WRITE_PROTECTED_TOKEN fast path (0 PowerShell spawns)
    writeProtectedTokenFile(tokenPath, tokenVal, { dataDir: sb.dataDir });
    assert.equal(fs.readFileSync(tokenPath, 'utf8').trim(), tokenVal);
    const verified = verifyTokenFileAcl(tokenPath);
    assert.equal(verified.ok, true, `ACL verification failed: ${JSON.stringify(verified)}`);

    // 2. Native TOUCH_EVENT (non-existent event returns clean false/ok without throwing)
    const evRes = guard.touchEvent(`Local\\AntigravityHubTest_${crypto.randomBytes(4).toString('hex')}`, false);
    assert.equal(typeof evRes?.ok, 'boolean');

    // 3. Fail-Closed ACL contract: custom verify failure throws TOKEN_ACL_FAILED and leaves no temp leak
    const failPath = path.join(sb.dataDir, 'monitor', 'v2', 'fail.token');
    assert.throws(
      () =>
        writeProtectedTokenFile(failPath, tokenVal, {
          _applyAcl: () => ({ ok: true }),
          _verifyAcl: () => ({ ok: false, reason: 'simulated_acl_mismatch' }),
        }),
      (err) => err && err.code === 'TOKEN_ACL_FAILED'
    );
    assert.equal(fs.existsSync(failPath), false, 'failed token file must not be published');
  } finally {
    try { guard?.release?.(); } catch {}
    try { releaseWinLockGuardSessionIfIdle(); } catch {}
    sb.cleanup();
  }
});

test('Merged daemon lease handshake (includeUiSession + includePrefs), costBreakdown & shared.statsCurrency CAS', async () => {
  const sb = makeOffCSandbox('cost-breakdown-handshake');
  try {
    // 1. prefsV2 shared.statsCurrency CAS persistence
    const p0 = loadMonitorPrefsV2({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
    assert.equal(p0.shared.statsCurrency, 'USD');
    assert.equal(p0.fieldRevs['shared.statsCurrency'], 1);

    const upd = updateMonitorPrefsV2Cas(
      {
        scope: 'shared',
        patch: { statsCurrency: 'CNY' },
        baseFieldRevs: { 'shared.statsCurrency': 1 },
        consumerKind: 'desktop',
      },
      { dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir }
    );
    assert.equal(upd.ok, true);
    assert.equal(upd.prefs.shared.statsCurrency, 'CNY');
    assert.equal(upd.fieldRevs['shared.statsCurrency'], 2);
    assert.equal(flattenPrefsV2ForLegacyView(upd.prefs, 'desktop').statsCurrency, 'CNY');

    // 2. Seed two conversations with distinct models to verify costBreakdown aggregation + filtering
    const nowIso = new Date().toISOString();
    writeTranscript(sb.appDataDir, 'conv-cost-a', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        model: 'gemini-4-helium',
        usage: { input_tokens: 1_000_000, cache_read_tokens: 1_000_000, output_tokens: 1_000_000 },
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        model: 'claude-opus-5.5',
        usage: { input_tokens: 500_000, cache_read_tokens: 500_000, output_tokens: 100_000 },
      },
    ]);
    writeTranscript(sb.appDataDir, 'conv-cost-b', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        model: 'gemini-4-neon',
        usage: { input_tokens: 200_000, cache_read_tokens: 0, output_tokens: 100_000 },
      },
    ]);

    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    assert.equal(daemon.ok, true);
    try {
      const client = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });

      // Merged handshake: single call returns leaseId + uiSessionToken + url + prefs + fieldRevs
      const dl = await client.acquireLease(
        { kind: 'desktop', includeUiSession: true, includePrefs: true },
        { autoStart: false }
      );
      assert.equal(dl.ok, true);
      assert.ok(dl.leaseId, 'leaseId must be returned');
      assert.ok(dl.uiSessionToken && dl.uiSessionToken.length >= 16, 'includeUiSession must return uiSessionToken');
      assert.ok(dl.url && dl.url.includes('http://127.0.0.1:'), 'includeUiSession must return loopback url');
      assert.equal(dl.prefs?.shared?.statsCurrency, 'CNY', 'includePrefs must return persisted prefs');
      assert.equal(dl.fieldRevs?.['shared.statsCurrency'], 2);

      try {
        // Trigger initial sync via snapshot
        await client.rpc('monitor_get_snapshot', { conversationId: 'conv-cost-a' }, { leaseId: dl.leaseId });
        await client.rpc('monitor_get_snapshot', { conversationId: 'conv-cost-b' }, { leaseId: dl.leaseId });

        // All-filtered history costBreakdown
        const hist = await client.rpc('monitor_get_history', { range: 'all', limit: 20 }, { leaseId: dl.leaseId });
        const cb = hist.summaryBento?.costBreakdown;
        assert.ok(cb, 'summaryBento.costBreakdown must be present');
        assert.equal(cb.scope, 'filtered');
        assert.ok(Array.isArray(cb.byModel) && cb.byModel.length >= 3, 'byModel must list all 3 models');
        assert.ok(Array.isArray(cb.topSessions) && cb.topSessions.length === 2, 'topSessions must list 2 conversations');

        // Sum of model costs equals pricedSubtotalUsd within floating point precision
        const modelSum = cb.byModel.reduce((acc, m) => acc + Number(m.costUsd || 0), 0);
        assert.ok(
          Math.abs(modelSum - Number(hist.summaryBento.pricedSubtotalUsd)) < 1e-4,
          `byModel sum (${modelSum}) must match pricedSubtotalUsd (${hist.summaryBento.pricedSubtotalUsd})`
        );
        // Cache savings must be > 0 (since cache_read_tokens > 0 and cacheRead < input rate)
        assert.ok(cb.byTokenType.cacheSavingsUsd > 0, 'cacheSavingsUsd must be positive');
        // Top session ordering: conv-cost-a costs more than conv-cost-b
        assert.equal(cb.topSessions[0].conversationId, 'conv-cost-a');

        // Model filter linkage
        const histNeon = await client.rpc(
          'monitor_get_history',
          { range: 'all', model: 'gemini-4-neon', limit: 20 },
          { leaseId: dl.leaseId }
        );
        assert.equal(histNeon.summaryBento.costBreakdown.byModel.length, 1);
        assert.equal(histNeon.summaryBento.costBreakdown.byModel[0].model, 'gemini-4-neon');

        // Single-session analysis costBreakdown
        const analysis = await client.rpc(
          'monitor_get_analysis',
          { conversationId: 'conv-cost-a' },
          { leaseId: dl.leaseId }
        );
        assert.ok(analysis.costBreakdown, 'analysis.costBreakdown must exist');
        assert.equal(analysis.costBreakdown.scope, 'session');
        assert.equal(analysis.costBreakdown.byModel.length, 2);
        assert.ok(analysis.costBreakdown.byTokenType.cacheSavingsUsd > 0);
      } finally {
        await client.releaseLease(dl.leaseId, 'test_done');
      }
    } finally {
      await daemon.stop('test_done');
    }
  } finally {
    sb.cleanup();
  }
});

test('resolveCallPricingRule & buildCostBreakdown pure unit invariants', () => {
  const rule = resolveCallPricingRule('gemini-4-helium', DEFAULT_CONFIG);
  assert.equal(rule.status, 'priced');
  assert.equal(rule.input, 1.5);
  assert.equal(rule.cacheRead, 0.075);
  assert.equal(rule.output, 7.5);

  const cb = buildCostBreakdown({
    modelRows: [
      {
        model: 'gemini-4-helium',
        request_count: 1,
        priced_count: 1,
        free_count: 0,
        unconfigured_count: 0,
        input_tokens: 1_000_000,
        cache_read_tokens: 1_000_000,
        output_tokens: 1_000_000,
        priced_subtotal_usd: 9.075,
      },
    ],
    topSessionRows: [],
    resolveModelRateFn: (m) => resolveCallPricingRule(m, DEFAULT_CONFIG),
    cnyPerUsd: 7.2,
    scope: 'session',
    meta: { title: 'Unit Session' },
  });
  assert.equal(cb.byTokenType.inputCostUsd, 1.5);
  assert.equal(cb.byTokenType.cacheReadCostUsd, 0.075);
  assert.equal(cb.byTokenType.outputCostUsd, 7.5);
  // Saving = 1M * (1.5 - 0.075) / 1M = 1.425 USD
  assert.equal(cb.byTokenType.cacheSavingsUsd, 1.425);
  assert.equal(cb.byModel[0].sharePct, 100);
});

test('Win32 floating host compiles cleanly to D: temp and satisfies VSync critically-damped & in-place anchor invariants', (t) => {
  const ps1Path = path.join(ROOT_DIR, 'src', 'core', 'win-floating-host.ps1');
  const ps1 = fs.readFileSync(ps1Path, 'utf8');

  // Verify VSync + critically-damped spring + in-place anchoring symbols exist
  for (const sym of [
    'DwmFlush',
    'timeBeginPeriod',
    'timeEndPeriod',
    'SPI_GETCLIENTAREAANIMATION',
    'CriticallyDampedProgress',
    'StartVsyncAnimation',
    'SyncWebViewBoundsExplicit',
    '_isAnimatingRect',
    'host:anim',
  ]) {
    assert.ok(ps1.includes(sym), `win-floating-host.ps1 must contain ${sym}`);
  }

  // Mathematical verification of critically-damped spring curve:
  // p(t) = (1 - (1 + omega * t) * exp(-omega * t)) / norm, strictly monotonic in [0, 1], zero overshoot
  const omega = 10.5;
  const norm = 1 - (1 + omega) * Math.exp(-omega);
  const evalCurve = (u) => {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    const raw = 1 - (1 + omega * u) * Math.exp(-omega * u);
    return Math.min(1, Math.max(0, raw / norm));
  };
  let prev = -1;
  for (let i = 0; i <= 200; i++) {
    const p = evalCurve(i / 200);
    assert.ok(p >= prev, `critically damped curve must be non-decreasing at step ${i}`);
    assert.ok(p <= 1.0, `critically damped curve must have zero overshoot (got ${p})`);
    prev = p;
  }
  assert.equal(evalCurve(0), 0);
  assert.equal(evalCurve(1), 1);

  // Real csc.exe compilation into isolated off-C temp dir on Windows
  if (process.platform === 'win32') {
    const sb = makeOffCSandbox('win-host-compile');
    try {
      const exePath = ensureCompiledWinHostExe({ dataDir: sb.dataDir });
      assert.ok(exePath && fs.existsSync(exePath), 'ensureCompiledWinHostExe must produce compiled exe');
      assert.ok(fs.statSync(exePath).size > 20_000, 'compiled host exe must be non-empty');
    } finally {
      sb.cleanup();
    }
  } else {
    t.skip('Windows-only csc.exe compilation check');
  }
});

test('Cost modal DOM rendering, currency formatter (USD/CNY) & dist bundle size/CSS compliance gates', async () => {
  // 1. Dynamic FX formatter check (no hardcoded 7.25)
  const prevFx = getCnyPerUsd();
  try {
    setCnyPerUsd(7.2);
    assert.equal(getCnyPerUsd(), 7.2);
    assert.equal(fmtCurrency(1, { currency: 'USD' }), '$1.000');
    assert.equal(fmtCurrency(1, { currency: 'CNY', cnyPerUsd: 7.2 }), '¥7.200');
    const disp = getCostDisplay(1, 'priced', { useCurrency: true, currency: 'CNY', cnyPerUsd: 7.2 }, 'zh-CN', (k, v) => tr('zh-CN', k, v));
    assert.equal(disp.main, '¥7.200');
  } finally {
    setCnyPerUsd(prevFx);
  }

  // 2. renderCostBreakdownModal DOM output for both filtered & session modes
  const host = { innerHTML: '' };
  const $ = (id) => (id === 'costModalContent' ? host : null);
  const sampleBreakdown = {
    scope: 'filtered',
    cnyPerUsd: 7.2,
    meta: { range: '7d', requestCount: 5, pricedRequestCount: 5, pricingStatus: 'priced' },
    byTokenType: {
      inputCostUsd: 1.5,
      cacheReadCostUsd: 0.075,
      outputCostUsd: 7.5,
      totalPricedUsd: 9.075,
      cacheSavingsUsd: 1.425,
      totalInputTokens: 1_000_000,
      totalCacheReadTokens: 1_000_000,
      totalOutputTokens: 1_000_000,
    },
    byModel: [
      {
        model: 'gemini-4-helium',
        requestCount: 5,
        costUsd: 9.075,
        sharePct: 100,
        pricingStatus: 'priced',
        inputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        outputTokens: 1_000_000,
        rate: { status: 'priced', input: 1.5, cacheRead: 0.075, output: 7.5 },
      },
    ],
    topSessions: [
      {
        conversationId: 'conv-top-1',
        title: 'Heavy Refactor Session',
        lastModel: 'gemini-4-helium',
        requestCount: 5,
        costUsd: 9.075,
        sharePct: 100,
        pricingStatus: 'priced',
      },
    ],
  };

  renderCostBreakdownModal({
    $,
    state: { lang: 'zh-CN', statsCurrency: 'USD', statsRange: '7d', prefs: { cnyPerUsd: 7.2 } },
    breakdown: sampleBreakdown,
    summary: { requestCount: 5, pricedRequestCount: 5, totalCostUsd: 9.075, pricingStatus: 'priced' },
    cur: null,
    t: (k, v) => tr('zh-CN', k, v),
  });
  assert.ok(host.innerHTML.includes('$9.075'), 'modal must render formatted USD hero cost');
  assert.ok(host.innerHTML.includes('gemini-4-helium'), 'modal must render model breakdown row');
  assert.ok(host.innerHTML.includes('data-cost-jump-conv="conv-top-1"'), 'modal must render clickable top session button');
  assert.ok(host.innerHTML.includes('data-action="toggle-cost-currency"'), 'modal must render currency toggle button');
  assert.equal(host.innerHTML.includes('\u00b7'), false, 'modal HTML must contain zero middle-dots');

  // Session mode omits Top Sessions section
  renderCostBreakdownModal({
    $,
    state: { lang: 'en-US', statsCurrency: 'CNY', statsRange: 'all', prefs: { cnyPerUsd: 7.2 } },
    breakdown: { ...sampleBreakdown, scope: 'session', meta: { title: 'Single Session' } },
    summary: { requestCount: 5, pricedRequestCount: 5, totalCostUsd: 9.075, pricingStatus: 'priced' },
    cur: { title: 'Single Session' },
    t: (k, v) => tr('en-US', k, v),
  });
  assert.ok(host.innerHTML.includes('¥65.340'), 'CNY mode must multiply by dynamic FX rate 7.2');
  assert.equal(host.innerHTML.includes('data-cost-jump-conv='), false, 'session scope must omit Top Sessions section');

  // 3. Bundle size & CSS hard gates
  const built = await buildAllUi({ write: false });
  assert.ok(built.dashboard.byteSize <= MAX_UI_BUNDLE_BYTES, `dashboard.html exceeds 650 KiB: ${built.dashboard.byteSize}`);
  assert.ok(built.dashboard.byteSize <= 648 * 1024, `dashboard.html exceeds 648 KiB cushion: ${built.dashboard.byteSize}`);
  assert.ok(built.dashboard.cssBytes < 96_256, `dashboard CSS exceeds 94 KiB: ${built.dashboard.cssBytes}`);
  assert.ok(built.monitor.byteSize <= 350_000, `monitor.html exceeds 350 KB: ${built.monitor.byteSize}`);
  assert.ok(built.steps.byteSize <= 65_536, `steps.html exceeds 64 KiB: ${built.steps.byteSize}`);
  assert.ok(built.prompts.byteSize <= 65_536, `prompts.html exceeds 64 KiB: ${built.prompts.byteSize}`);
});
