import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CONFIG,
  BUILTIN_PRICING_HASH,
  evaluateCallPricing,
  getModelLimit,
  sanitizeConfig,
} from '../src/core/config.mjs';
import {
  canonicalPricingHash,
  loadMonitorPrefsV2,
  openMonitorStore,
  updateMonitorPrefsV2Cas,
  flattenPrefsV2ForLegacyView,
} from '../src/standalone/monitor-store.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import {
  fmtK,
  fmtDelta,
  setTokenNumberFormat,
  getTokenNumberFormat,
} from '../src/ui/monitor/format.mjs';
import { tr } from '../src/ui/monitor/i18n.mjs';
import { renderStatsView } from '../src/ui/monitor/views-stats.mjs';
import { buildAllUi, MAX_UI_BUNDLE_BYTES } from '../src/ui/build-ui.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeOffCSandbox(prefix) {
  const base = path.join('D:\\temp\\hub-r2-test', `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const dataDir = path.join(base, 'data');
  const appDataDir = path.join(base, 'appdata');
  const configDir = path.join(base, 'cfg');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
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

test('Official 2026-12 pricing table, model limits, BUILTIN_PRICING_HASH & legacy null upgrade', () => {
  const expectedRates = [
    ['gemini-4-helium', { input: 1.5, cacheRead: 0.075, output: 7.5 }, 512000],
    ['gemini-helium', { input: 1.5, cacheRead: 0.075, output: 7.5 }, 512000],
    ['gemini-4-hydrogen', { input: 1.5, cacheRead: 0.075, output: 7.5 }, 512000],
    ['gemini-hydrogen', { input: 1.5, cacheRead: 0.075, output: 7.5 }, 512000],
    ['gemini-4-neon', { input: 3.0, cacheRead: 0.15, output: 15.0 }, 512000],
    ['gemini-neon', { input: 3.0, cacheRead: 0.15, output: 15.0 }, 512000],
    ['gemini-4-carbon', { input: 4.0, cacheRead: 0.2, output: 20.0 }, 512000],
    ['gemini-carbon', { input: 4.0, cacheRead: 0.2, output: 20.0 }, 512000],
    ['gemini-4-argon', { input: 4.0, cacheRead: 0.2, output: 20.0 }, 512000],
    ['gemini-argon', { input: 4.0, cacheRead: 0.2, output: 20.0 }, 512000],
    ['gemini-3.8-flash', { input: 1.5, cacheRead: 0.15, output: 7.5 }, 1000000],
    ['gemini-3.7-flash', { input: 1.5, cacheRead: 0.15, output: 7.5 }, 1000000],
    ['gemini-3.6-flash', { input: 1.5, cacheRead: 0.15, output: 7.5 }, 1000000],
    ['gemini-3.1-pro', { input: 2.0, cacheRead: 0.2, output: 12.0 }, 1000000],
    ['claude-opus-5-5', { input: 4.0, cacheRead: 0.4, output: 20.0 }, 512000],
    ['claude-opus-5.5', { input: 4.0, cacheRead: 0.4, output: 20.0 }, 512000],
    ['claude-5.5-opus', { input: 4.0, cacheRead: 0.4, output: 20.0 }, 512000],
    ['claude-sonnet-5-5', { input: 2.0, cacheRead: 0.2, output: 10.0 }, 200000],
    ['claude-sonnet-5.5', { input: 2.0, cacheRead: 0.2, output: 10.0 }, 200000],
    ['claude-5.5-sonnet', { input: 2.0, cacheRead: 0.2, output: 10.0 }, 200000],
  ];

  for (const [model, rate, limit] of expectedRates) {
    assert.deepEqual(DEFAULT_CONFIG.pricing[model], rate, `pricing mismatch for ${model}`);
    assert.equal(getModelLimit(model, DEFAULT_CONFIG), limit, `limit mismatch for ${model}`);
    const evalRes = evaluateCallPricing(
      { model, inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 },
      DEFAULT_CONFIG
    );
    assert.equal(evalRes.status, 'priced', `${model} must evaluate as priced`);
    assert.equal(evalRes.costUsd, Number((rate.input + rate.cacheRead + rate.output).toFixed(6)));
  }

  assert.match(BUILTIN_PRICING_HASH, /^[a-f0-9]{64}$/);
  assert.notEqual(
    canonicalPricingHash({}),
    canonicalPricingHash({ custom: { input: 1, cacheRead: 0, output: 2 } })
  );

  // Legacy config.json having "gemini-4-helium": null upgrades automatically
  const migrated = sanitizeConfig({ pricing: { 'gemini-4-helium': null, 'gemini-helium': null } });
  assert.deepEqual(migrated.pricing['gemini-4-helium'], { input: 1.5, cacheRead: 0.075, output: 7.5 });
  assert.deepEqual(migrated.pricing['gemini-helium'], { input: 1.5, cacheRead: 0.075, output: 7.5 });
});

test('Token number formatters fmtK & fmtDelta support en (K/M/B) and zh (万/亿) with null-safety', () => {
  const prev = getTokenNumberFormat();
  try {
    setTokenNumberFormat('en');
    assert.equal(fmtK(null), '—');
    assert.equal(fmtK(undefined), '—');
    assert.equal(fmtK(Number.NaN), '—');
    assert.equal(fmtK(0), '0');
    assert.equal(fmtK(999), '999');
    assert.equal(fmtK(1500), '1.5K');
    assert.equal(fmtK(1_090_000), '1.09M');
    assert.equal(fmtK(125_000_000), '125.00M');
    assert.equal(fmtK(1_500_000_000), '1.50B');
    assert.equal(fmtDelta(2500), '+2.5K');
    assert.equal(fmtDelta(-1_200_000), '-1.20M');
    assert.equal(fmtDelta(1_500_000_000), '+1.50B');

    setTokenNumberFormat('zh');
    assert.equal(getTokenNumberFormat(), 'zh');
    assert.equal(fmtK(9999), (9999).toLocaleString());
    assert.equal(fmtK(10_000), '1.00万');
    assert.equal(fmtK(99_900), '9.99万');
    assert.equal(fmtK(1_090_000), '109.0万');
    assert.equal(fmtK(125_000_000), '1.25亿');
    assert.equal(fmtDelta(52_000), '+5.20万');
    assert.equal(fmtDelta(-150_000_000), '-1.50亿');
    assert.equal(fmtK(1_090_000, 'en'), '1.09M');
    assert.equal(fmtK(1_090_000, 'zh'), '109.0万');
  } finally {
    setTokenNumberFormat(prev);
  }
});

test('prefsV2 shared.tokenNumberFormat CAS persistence and daemon pricing fallback + 0-byte SQLite recompute', async () => {
  const sb = makeOffCSandbox('ui-pricing-polish');
  try {
    // 1. prefsV2 tokenNumberFormat CAS persistence
    const p0 = loadMonitorPrefsV2({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
    assert.equal(p0.shared.tokenNumberFormat, 'en');
    assert.equal(p0.fieldRevs['shared.tokenNumberFormat'], 1);

    const upd = updateMonitorPrefsV2Cas(
      {
        scope: 'shared',
        patch: { tokenNumberFormat: 'zh' },
        baseFieldRevs: { 'shared.tokenNumberFormat': 1 },
        consumerKind: 'mcp-app',
      },
      { dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir }
    );
    assert.equal(upd.ok, true);
    assert.equal(upd.prefs.shared.tokenNumberFormat, 'zh');
    assert.equal(upd.fieldRevs['shared.tokenNumberFormat'], 2);
    assert.equal(flattenPrefsV2ForLegacyView(upd.prefs, 'mcp-app').tokenNumberFormat, 'zh');

    // 2. Daemon defaultModelPricing: longest match + built-in fallback when v2Pricing has unrelated model
    const logDir = path.join(sb.appDataDir, 'brain', 'conv-helium-fb', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date().toISOString(),
        model: 'gemini-4-helium',
        usage: { input_tokens: 1_000_000, cache_read_tokens: 1_000_000, output_tokens: 1_000_000 },
      }) + '\n',
      'utf8'
    );

    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    assert.equal(daemon.ok, true);
    try {
      const client = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
      const dl = await client.acquireLease({ kind: 'desktop' }, { autoStart: false });
      try {
        // Set an unrelated custom pricing entry in v2Pricing -> MUST NOT short-circuit built-in Helium pricing!
        const curP = await client.rpc('monitor_prefs_manage', { op: 'get' }, { leaseId: dl.leaseId, safeRead: true });
        const setOther = await client.rpc(
          'monitor_prefs_manage',
          {
            op: 'update',
            scope: 'shared',
            patch: { pricing: { 'custom-other-model': { inputPer1M: 9, cacheReadPer1M: 1, outputPer1M: 18 } } },
            baseFieldRevs: { 'shared.pricing': curP.fieldRevs['shared.pricing'] },
          },
          { leaseId: dl.leaseId }
        );
        assert.equal(setOther.ok, true);

        const snap = await client.rpc('monitor_get_snapshot', { conversationId: 'conv-helium-fb' }, { leaseId: dl.leaseId });
        assert.equal(snap.current.pricingStatus, 'priced');
        // 1.5 + 0.075 + 7.5 = 9.075 USD
        assert.equal(snap.current.totalCostUsd, 9.075);

        // Longest key match + explicit null override => unconfigured (0 transcript read bytes)
        const setNull = await client.rpc(
          'monitor_prefs_manage',
          {
            op: 'update',
            scope: 'shared',
            patch: {
              pricing: {
                gemini: { inputPer1M: 99, cacheReadPer1M: 9, outputPer1M: 99 },
                'gemini-4-helium': null,
              },
            },
            baseFieldRevs: { 'shared.pricing': setOther.fieldRevs['shared.pricing'] },
          },
          { leaseId: dl.leaseId }
        );
        assert.equal(setNull.ok, true);
        const h = await client.health();
        assert.equal(h.lastPricingRecomputeMetrics.transcriptReadBytes, 0);
        const snapNull = await client.rpc('monitor_get_snapshot', { conversationId: 'conv-helium-fb' }, { leaseId: dl.leaseId });
        assert.equal(snapNull.current.pricingStatus, 'unconfigured');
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

test('CSS completeness, size gates, zero undefined vars/forbidden rules, and controller selector alignment', async () => {
  const stylesCss = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/styles.css'), 'utf8');
  const addonCss = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/monitor/monitor-addon.css'), 'utf8');
  const monitorCss = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/monitor.css'), 'utf8');

  // 1. Theme override rule & zero undefined vars / forbidden tokens
  assert.ok(stylesCss.includes('html[data-theme-override="true"]'), 'styles.css must define html[data-theme-override="true"]');
  for (const [name, src] of [
    ['styles.css', stylesCss],
    ['monitor-addon.css', addonCss],
  ]) {
    assert.equal(/var\(\s*--fg\b/i.test(src), false, `${name} must not reference undefined --fg`);
    assert.equal(/var\(\s*--muted-fg\b/i.test(src), false, `${name} must not reference undefined --muted-fg`);
    assert.equal(/var\(\s*--danger\b/i.test(src), false, `${name} must not reference undefined --danger`);
    assert.equal(/font-size\s*:\s*13px\b/i.test(src), false, `${name} must have zero 13px`);
    assert.equal(/backdrop-filter\s*:/i.test(src), false, `${name} must have zero backdrop-filter`);
    assert.equal(/\binfinite\b/i.test(src), false, `${name} must have zero infinite animations`);
    assert.equal(src.includes('\u00b7'), false, `${name} must have zero decorative middle-dots`);
  }

  // 2. monitor.css uses single-source includes
  assert.ok(monitorCss.includes('/* INCLUDE:monitor/monitor-tokens.css */'));
  assert.ok(monitorCss.includes('/* INCLUDE:monitor/monitor-core.css */'));

  // 3. Required monitor classes present in dashboard bundle CSS
  const requiredClasses = [
    '.steps-expand-more-btn',
    '.steps-list-capped',
    '.relay-tree-wrap',
    '.relay-subtree',
    '.relay-node-col',
    '.relay-children-group',
    '.relay-child-branch',
    '.relay-orphan-box',
    '.relay-node',
    '.relay-hop-badge',
    '.relay-role-pill',
    '.relay-node-metrics',
    '.relay-delta-grid',
    '.compare-col',
    '.rank-list',
    '.rank-row',
    '.anatomy-panel',
    '.diag-box',
    '.delta-pill',
    '.batch-driver-bar',
    '.privacy-file-summary',
    '.ext-summary-pill',
    '.seg-tab-sm',
    '.jump-highlight-pulse',
    '.calls-model-cell',
    '.num-fmt-chip',
    '.stats-token-bar',
    '.stats-token-seg',
    '.stats-token-breakdown',
    '.stats-token-item',
    '.stats-token-dot',
  ];
  const combinedDashCss = `${stylesCss}\n${addonCss}`;
  const monitorCoreCss = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/monitor/monitor-core.css'), 'utf8');
  for (const cls of requiredClasses) {
    assert.ok(combinedDashCss.includes(cls), `dashboard CSS missing required class ${cls}`);
  }
  for (const cls of ['.stats-token-bar', '.stats-token-seg', '.stats-token-breakdown', '.stats-token-item', '.stats-token-dot']) {
    assert.ok(monitorCoreCss.includes(cls), `monitor-core.css missing required class ${cls}`);
  }

  // 4. Build size gates (in-memory)
  const built = await buildAllUi({ write: false });
  assert.ok(built.dashboard.byteSize <= MAX_UI_BUNDLE_BYTES, `dashboard.html too large: ${built.dashboard.byteSize}`);
  assert.ok(built.dashboard.cssBytes < 96_256, `dashboard CSS >= 94 KiB: ${built.dashboard.cssBytes}`);
  assert.ok(built.monitor.byteSize <= 350_000, `monitor.html too large: ${built.monitor.byteSize}`);
  assert.ok(built.steps.byteSize <= 65_536, `steps.html too large: ${built.steps.byteSize}`);
  assert.ok(built.prompts.byteSize <= 65_536, `prompts.html too large: ${built.prompts.byteSize}`);

  // 5. Controller, events, app & steps-app selector / wiring alignment
  const ctrlSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/monitor/controller.mjs'), 'utf8');
  const monAppSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/monitor-app.mjs'), 'utf8');
  const eventsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/core/events.mjs'), 'utf8');
  const stepsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/steps-app.mjs'), 'utf8');

  for (const needle of [
    "from './prefs-sync.mjs'",
    "id === 'modelSim'",
    'data-relay-conv-id',
    'data-hist-compare',
    'data-hist-pin',
    '#historyRescanBtn',
    '#elapsedHelpBtn',
    '#ctxRelayHopBadge',
    'data-jump-growth-step',
    'data-alert-uid',
    '#statsNumFmtBtn',
    'toggle-num-fmt',
    'clampOpenSelectMenus',
  ]) {
    assert.ok(ctrlSrc.includes(needle), `controller.mjs missing expected wiring: ${needle}`);
  }
  assert.ok(monAppSrc.includes("from './monitor/prefs-sync.mjs'"), 'monitor-app.mjs must use shared prefs-sync.mjs');
  assert.ok(eventsSrc.includes('#hubMonitorRoot'), 'events.mjs must guard against #hubMonitorRoot collision');
  for (const field of ['tracker.items', 'tracker.completed', 'tracker.focusText', 'tracker.elapsedSec']) {
    assert.ok(stepsSrc.includes(field), `steps-app.mjs must support R2 field ${field}`);
  }
});

test('Stats Bento summaryBento.totalTokens aggregation and renderStatsView bilingual token breakdown', () => {
  const sb = makeOffCSandbox('stats-total-tokens');
  const prevFmt = getTokenNumberFormat();
  const prevDoc = globalThis.document;
  try {
    // 1. Backend summaryBento.totalTokens excludes subagents and is pagination-invariant
    const store = openMonitorStore({ dataDir: sb.dataDir, storageMode: 'v2' });
    try {
      const now = Date.now();
      for (const [cid, reqs] of [
        [
          'conv-tok-1',
          [
            { callUid: 'c1-1', stepIndex: 1, seqInConv: 1, agentType: 'main', inputTokens: 12000, cacheReadTokens: 88000, outputTokens: 5000, tsMs: now - 2000 },
            { callUid: 'c1-sub', stepIndex: 2, seqInConv: 2, agentType: 'sub', inputTokens: 99999, cacheReadTokens: 99999, outputTokens: 99999, tsMs: now - 1500 },
          ],
        ],
        [
          'conv-tok-2',
          [
            { callUid: 'c2-1', stepIndex: 1, seqInConv: 1, agentType: 'main', inputTokens: 8000, cacheReadTokens: 42000, outputTokens: 15000, tsMs: now - 1000 },
          ],
        ],
      ]) {
        store.upsertSession({
          conversationId: cid,
          title: cid,
          transcriptMtimeMs: now,
          requestCount: reqs.filter((r) => r.agentType === 'main').length,
          totalInputTokens: reqs.filter((r) => r.agentType === 'main').reduce((a, r) => a + r.inputTokens, 0),
          totalCacheReadTokens: reqs.filter((r) => r.agentType === 'main').reduce((a, r) => a + r.cacheReadTokens, 0),
          totalOutputTokens: reqs.filter((r) => r.agentType === 'main').reduce((a, r) => a + r.outputTokens, 0),
        });
        store.upsertRequests(reqs.map((r) => ({ ...r, conversationId: cid })));
      }

      const page1 = store.listSessions({ range: 'all', limit: 1, offset: 0 });
      assert.equal(page1.total, 2);
      assert.equal(page1.rows.length, 1);
      assert.equal(page1.summaryBento.requestCount, 2);
      assert.equal(page1.summaryBento.totalInputTokens, 20000);
      assert.equal(page1.summaryBento.totalCacheReadTokens, 130000);
      assert.equal(page1.summaryBento.totalOutputTokens, 20000);
      assert.equal(page1.summaryBento.totalTokens, 170000);
    } finally {
      store.close();
    }

    // 2. Frontend renderStatsView DOM check (zh-CN + zh 万/亿, en-US + en K/M/B, and empty 0-token state)
    globalThis.document = { querySelectorAll: () => [] };
    const makeDom = () => {
      const nodes = new Map();
      const $ = (id) => {
        if (!nodes.has(id)) {
          nodes.set(id, {
            innerHTML: '',
            textContent: '',
            title: '',
            classList: { add() {}, remove() {}, toggle() {} },
          });
        }
        return nodes.get(id);
      };
      return { $, nodes };
    };

    setTokenNumberFormat('zh');
    const zhDom = makeDom();
    renderStatsView({
      $: zhDom.$,
      state: { lang: 'zh-CN', statsRange: 'all', statsCurrency: 'USD', prefs: { tokenNumberFormat: 'zh' } },
      cur: null,
      handoff: null,
      indexing: null,
      history: {
        total: 12,
        hasMore: false,
        sessions: [],
        chains: [],
        summaryBento: {
          requestCount: 345,
          totalInputTokens: 420_000,
          totalCacheReadTokens: 12_890_000,
          totalOutputTokens: 689_000,
          totalTokens: 13_999_000,
          weightedCacheRate: 0.968,
          midZeroHitCount: 1,
          cacheUnknownRequestCount: 0,
          pricingStatus: 'priced',
          totalCostUsd: 1.234,
          pricedSubtotalUsd: 1.234,
          pricedRequestCount: 345,
        },
      },
      t: (k, v) => tr('zh-CN', k, v),
      renderCustomSelectHtml: () => '',
    });
    const zhHtml = zhDom.nodes.get('statsBentoGrid').innerHTML;
    assert.ok(zhHtml.includes('覆盖 12 个会话（翻页不变）'), 'Card 1 should show session coverage');
    assert.equal(zhHtml.includes('in |'), false, 'Card 1 should no longer display legacy "in | cache" text');
    assert.ok(zhHtml.includes('累计消耗 Token'), 'Card 3 should display Total Tokens title');
    assert.ok(zhHtml.includes('1399.9万'), 'Card 3 should display total tokens in zh notation');
    assert.ok(zhHtml.includes('42.0万'), 'Card 3 breakdown should include input tokens');
    assert.ok(zhHtml.includes('1289.0万'), 'Card 3 breakdown should include cache read tokens');
    assert.ok(zhHtml.includes('68.9万'), 'Card 3 breakdown should include output tokens');
    assert.ok(zhHtml.includes('stats-token-bar') && zhHtml.includes('data-part="input"') && zhHtml.includes('data-part="cache"') && zhHtml.includes('data-part="output"'));
    assert.ok(zhHtml.includes('13,999,000 tokens'), 'Card 3 headline should include exact integer tooltip');

    setTokenNumberFormat('en');
    const enDom = makeDom();
    renderStatsView({
      $: enDom.$,
      state: { lang: 'en-US', statsRange: 'all', statsCurrency: 'USD', prefs: { tokenNumberFormat: 'en' } },
      cur: null,
      handoff: null,
      indexing: null,
      history: {
        total: 0,
        hasMore: false,
        sessions: [],
        chains: [],
        summaryBento: {
          requestCount: 0,
          totalInputTokens: 0,
          totalCacheReadTokens: 0,
          totalOutputTokens: 0,
          weightedCacheRate: null,
          midZeroHitCount: 0,
          cacheUnknownRequestCount: 0,
          pricingStatus: 'unconfigured',
          totalCostUsd: null,
        },
      },
      t: (k, v) => tr('en-US', k, v),
      renderCustomSelectHtml: () => '',
    });
    const enHtml = enDom.nodes.get('statsBentoGrid').innerHTML;
    assert.ok(enHtml.includes('Across 0 sessions (all pages)'), 'Card 1 en-US session coverage');
    assert.ok(enHtml.includes('Total Tokens'), 'Card 3 en-US title');
    assert.equal((enHtml.match(/data-nonzero="false"/g) || []).length, 3, 'All 3 segments should hide cleanly when zero');
  } finally {
    setTokenNumberFormat(prevFmt);
    globalThis.document = prevDoc;
    sb.cleanup();
  }
});
