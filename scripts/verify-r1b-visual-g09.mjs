#!/usr/bin/env node
/**
 * Stage R1-B G-09 Real-Backend Playwright + Edge Visual & Interaction QA Gate.
 * Strictly isolated under D:\temp\hub-r1-test\r1b-g09-*.
 * Zero Mock data; drives real bin/hub-monitor.mjs backend over 127.0.0.1 with token auth.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const require = createRequire(import.meta.url);
const { chromium } = require('F:/antigravity-workspaces/frontend-visual-qa/node_modules/playwright-core');

const EDGE_EXE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const TEST_ROOT = 'D:\\temp\\hub-r1-test\\r1b-g09';
const DATA_DIR = path.join(TEST_ROOT, 'data');
const APP_DATA_DIR = path.join(TEST_ROOT, 'app-data');
const CONFIG_DIR = path.join(TEST_ROOT, 'config');
const EVIDENCE_DIR = path.join(TEST_ROOT, 'evidence');
const SHOTS_DIR = path.join(EVIDENCE_DIR, 'screenshots');

const PRIVATE_MARKER = 'AUDIT_PRIVATE_MARKER_R1B';
const SECRET_PATH = 'C:\\Users\\SecretUser\\client-alpha\\secret.env';

function ensureCleanDirs() {
  if (fs.existsSync(TEST_ROOT)) {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(DATA_DIR, 'projects', 'hub-demo', 'memories'), { recursive: true });
  fs.mkdirSync(path.join(APP_DATA_DIR, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(APP_DATA_DIR, 'annotations'), { recursive: true });
  fs.mkdirSync(path.join(CONFIG_DIR, 'hooks'), { recursive: true });
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

function writeAnnotation(convId, title, lastViewMs) {
  const sec = Math.floor(lastViewMs / 1000);
  const content = [
    `title: "${title}"`,
    `last_user_view_time {`,
    `  seconds: ${sec}`,
    `  nanos: 0`,
    `}`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(APP_DATA_DIR, 'annotations', `${convId}.pbtxt`), content, 'utf8');
}

function seedFixture() {
  const now = Date.now();
  const mainId = 'conv-r1b-main';
  const rootId = 'conv-r1b-root';
  const branchAId = 'conv-r1b-branch-a';
  const branchBId = 'conv-r1b-branch-b';
  const orphanId = 'conv-r1b-orphan';

  // Seed legacy read-only handoff config (72/84/91%) + branched relay chain
  fs.writeFileSync(
    path.join(CONFIG_DIR, 'hooks', 'context-handoff.config.json'),
    JSON.stringify({
      softThresholdPct: 72,
      hardThresholdPct: 84,
      emergencyTerminatePct: 91,
      maxHops: 4,
    }, null, 2),
    'utf8'
  );

  // Real on-disk byConversation format with TWO hop=1 siblings, end != peak, negative delta, and orphan
  fs.writeFileSync(
    path.join(CONFIG_DIR, 'hooks', '.context-handoff-chains.json'),
    JSON.stringify({
      version: 1,
      byConversation: {
        [rootId]: {
          chainId: 'chain-r1b-branched',
          parentConversationId: null,
          hop: 0,
          maxHops: 4,
          title: 'Root Architecture Spec',
          model: 'gemini-helium-high',
          createdAtMs: now - 3600_000 * 4,
          isActiveBranch: false,
        },
        [branchAId]: {
          chainId: 'chain-r1b-branched',
          parentConversationId: rootId,
          hop: 1,
          maxHops: 4,
          beforeTokens: 312000,
          afterTokens: 48000,
          title: 'Branch A: Backend Hardening',
          model: 'gemini-helium-high',
          createdAtMs: now - 3600_000 * 3,
          isActiveBranch: false,
        },
        [mainId]: {
          chainId: 'chain-r1b-branched',
          parentConversationId: rootId,
          hop: 1,
          maxHops: 4,
          beforeTokens: 185000,
          afterTokens: 212000, // intentional negative release (net +27K)
          title: 'Branch B: R1-B Frontend Landing',
          model: 'gemini-helium-high',
          createdAtMs: now - 3600_000 * 2,
          isActiveBranch: true,
        },
        [orphanId]: {
          chainId: 'chain-r1b-branched',
          parentConversationId: 'conv-missing-parent-x',
          hop: 2,
          maxHops: 4,
          title: 'Orphan Legacy Snapshot',
          model: 'gemini-2.5-pro',
          createdAtMs: now - 3600_000,
          isActiveBranch: false,
        },
      },
    }, null, 2),
    'utf8'
  );

  // Seed read-only pricing config (mix priced + unconfigured to exercise partial pricing)
  fs.writeFileSync(
    path.join(DATA_DIR, 'config.json'),
    JSON.stringify({
      models: {
        'gemini-2.5-pro': {
          inputPerM: 1.25,
          cacheReadPerM: 0.3125,
          outputPerM: 5.0,
        },
      },
    }, null, 2),
    'utf8'
  );

  // Seed main session with rich edge cases:
  // - update_steps (>4 steps, active in middle) + update_focus
  // - Step 1: explicit zero cache (first turn)
  // - Step 4: normal cached hit (mixed tool batch with private marker & extensions)
  // - Step 6: missing cacheReadTokens (MUST show 未知, neutral, NOT in 仅看缓存异动!)
  // - Step 8: mid-turn explicit zero cache (amber!)
  // - Step 10: truncated step + batch fallback (no call IDs, extra system message)
  // - Step 12: high context step with priced model -> partial session pricing
  const mainLines = [
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      status: 'DONE',
      created_at: new Date(now - 600_000).toISOString(),
      model: 'gemini-helium-high',
      usage: { input_tokens: 42000, cache_read_tokens: 0, output_tokens: 850 },
      duration_ms: 3400,
      tool_calls: [
        {
          id: 'tc-steps-1',
          name: 'update_steps',
          args: {
            steps: [
              { title: 'Read R1-A.3 baseline contracts', status: 'done' },
              { title: 'Port v1.0.1 design tokens and CSS', status: 'done' },
              { title: 'Wire 6-tool production RPC adapter', status: 'done' },
              { title: 'Build single-file dist/monitor.html', status: 'in_progress' },
              { title: 'Run G-09 visual parity checks', status: 'pending' },
              { title: 'Run G-10 native WebView2 verification', status: 'pending' },
            ],
          },
        },
        {
          id: 'tc-focus-1',
          name: 'update_focus',
          args: { focus: 'Verifying real-backend visual parity and privacy hygiene' },
        },
      ],
    },
    { type: 'GENERIC', step_index: 2, tool_call_id: 'tc-steps-1', source: 'tool', content: 'OK' },
    { type: 'GENERIC', step_index: 3, tool_call_id: 'tc-focus-1', source: 'tool', content: 'OK' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 4,
      status: 'DONE',
      created_at: new Date(now - 480_000).toISOString(),
      model: 'gemini-helium-high',
      usage: { input_tokens: 18500, cache_read_tokens: 142000, output_tokens: 1200 },
      duration_ms: 3800,
      tool_calls: [
        { id: 'tc-edit-1', name: 'edit_file', args: { Path: SECRET_PATH } },
        { id: 'tc-edit-2', name: 'edit_file', args: { Path: 'F:\\demo\\src\\ui\\monitor.css' } },
        { id: 'tc-cmd-1', name: 'run_command', args: { CommandLine: `node -e "console.log('${PRIVATE_MARKER}')"`, toolSummary: PRIVATE_MARKER } },
      ],
    },
    { type: 'GENERIC', step_index: 5, tool_call_id: 'tc-edit-1', source: 'tool', content: `Edited ${PRIVATE_MARKER} ` + 'x'.repeat(3200) },
    { type: 'GENERIC', step_index: 6, tool_call_id: 'tc-edit-2', source: 'tool', content: 'Edited css ' + 'y'.repeat(1800) },
    { type: 'GENERIC', step_index: 7, tool_call_id: 'tc-cmd-1', source: 'command', content: `Output ${PRIVATE_MARKER} ` + 'z'.repeat(1200) },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 8,
      status: 'DONE',
      created_at: new Date(now - 360_000).toISOString(),
      model: 'gemini-helium-high',
      // Deliberately OMIT cache_read_tokens to test NULL tri-state!
      usage: { input_tokens: 12400, output_tokens: 920 },
      duration_ms: 3000,
      tool_calls: [
        { name: 'read_file', args: { Path: 'F:\\demo\\src\\ui\\monitor-app.mjs' } },
      ],
    },
    { type: 'SYSTEM_MESSAGE', step_index: 9, content: 'Interleaved system event for honest batch fallback' },
    { type: 'GENERIC', step_index: 10, source: 'tool', content: 'Partial read (showing bytes 0-1000 of 4000) truncated ' + 'a'.repeat(2400) },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 11,
      status: 'DONE',
      created_at: new Date(now - 240_000).toISOString(),
      model: 'gemini-helium-high',
      // Explicit mid-turn zero hit!
      usage: { input_tokens: 198000, cache_read_tokens: 0, output_tokens: 1650 },
      duration_ms: 4800,
    },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 12,
      status: 'DONE',
      created_at: new Date(now - 90_000).toISOString(),
      model: 'gemini-2.5-pro',
      usage: { input_tokens: 24500, cache_read_tokens: 289000, output_tokens: 2100 },
      duration_ms: 6100,
    },
  ];
  writeJsonl(path.join(APP_DATA_DIR, 'brain', mainId, '.system_generated', 'logs', 'transcript.jsonl'), mainLines);
  writeAnnotation(mainId, `R1-B Visual QA Main Session`, now - 5_000);

  // Root & branch A (end != peak)
  writeJsonl(path.join(APP_DATA_DIR, 'brain', rootId, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE',
      created_at: new Date(now - 3600_000 * 4).toISOString(), model: 'gemini-helium-high',
      usage: { input_tokens: 389200, cache_read_tokens: 0, output_tokens: 1200 }, duration_ms: 4000,
    },
    {
      type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE',
      created_at: new Date(now - 3600_000 * 3.8).toISOString(), model: 'gemini-helium-high',
      usage: { input_tokens: 18000, cache_read_tokens: 310000, output_tokens: 900 }, duration_ms: 3100,
    },
  ]);
  writeAnnotation(rootId, 'Root Architecture Spec', now - 3600_000 * 4);

  writeJsonl(path.join(APP_DATA_DIR, 'brain', branchAId, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE',
      created_at: new Date(now - 3600_000 * 3).toISOString(), model: 'gemini-helium-high',
      usage: { input_tokens: 48000, cache_read_tokens: 0, output_tokens: 900 }, duration_ms: 2800,
    },
    {
      type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE',
      created_at: new Date(now - 3600_000 * 2.5).toISOString(), model: 'gemini-helium-high',
      usage: { input_tokens: 12000, cache_read_tokens: 162000, output_tokens: 1100 }, duration_ms: 3200,
    },
  ]);
  writeAnnotation(branchAId, 'Branch A: Backend Hardening', now - 3600_000 * 3);

  writeJsonl(path.join(APP_DATA_DIR, 'brain', orphanId, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE',
      created_at: new Date(now - 3600_000).toISOString(), model: 'gemini-2.5-pro',
      usage: { input_tokens: 21000, cache_read_tokens: 90000, output_tokens: 600 }, duration_ms: 2400,
    },
  ]);
  writeAnnotation(orphanId, 'Orphan Legacy Snapshot', now - 3600_000);

  // Additional 61 sessions (total 65) to verify real pagination + summaryBento!
  for (let i = 1; i <= 61; i++) {
    const cid = `conv-hist-${String(i).padStart(3, '0')}`;
    const ts = now - (i + 2) * 3600_000;
    const isPriced = i % 2 === 0;
    writeJsonl(path.join(APP_DATA_DIR, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl'), [
      {
        type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE',
        created_at: new Date(ts).toISOString(),
        model: isPriced ? 'gemini-2.5-pro' : 'gemini-helium-high',
        usage: { input_tokens: 10000 + i * 200, cache_read_tokens: i * 1500, output_tokens: 400 + i * 10 },
        duration_ms: 2000 + (i % 5) * 400,
      },
    ]);
    writeAnnotation(cid, `Historical Session #${i}`, ts);
  }

  // Read-only Vault memories
  const memDir = path.join(DATA_DIR, 'projects', 'hub-demo', 'memories');
  fs.writeFileSync(
    path.join(memDir, 'dec-r1-freeze.md'),
    `---\nkind: decision\ntitle: Freeze v1.0.1 visual baseline\n---\nRetain Radix 12-step palette, #0090ff accent, 744x40 single-line MiniBar, and remove wide-screen greyed-out left rail.\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(memDir, 'arch-6tool-rpc.md'),
    `---\nkind: architecture\ntitle: Strict 6-tool offline whitelist RPC\n---\nStandalone monitor exposes only snapshot, analysis, history, vault_readonly, prefs_manage, and maintenance.\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(memDir, 'pitfall-cache-null.md'),
    `---\nkind: pitfall\ntitle: Never coerce missing cacheReadTokens to zero\n---\nOmitted cache fields must remain null across parser, SQLite, API, and UI formatters.\n`,
    'utf8'
  );

  return { mainId, branchAId, rootId, orphanId };
}

function startMonitorServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--no-warnings',
        path.join(ROOT, 'bin', 'hub-monitor.mjs'),
        '--headless',
        '--no-window',
        '--data-dir', DATA_DIR,
        '--app-data-dir', APP_DATA_DIR,
        '--config-dir', CONFIG_DIR,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Server startup timeout. stderr=${stderr}`));
      }
    }, 15_000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const line = stdout.split(/\r?\n/).find((l) => l.trim().startsWith('{'));
      if (line && !settled) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.ok && parsed.port) {
            settled = true;
            clearTimeout(timer);
            resolve({ child, port: parsed.port });
          }
        } catch {
          /* wait for full line */
        }
      }
    });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}). stderr=${stderr}`));
      }
    });
  });
}

async function getTokenFromServer() {
  // Read live token from running server? Instead pass via our own lightweight wrapper using HTTP?
  // Wait: PopoutServerManager doesn't print token to stdout for security! Let's start PopoutServerManager in-process for G-09!
  throw new Error('Use in-process PopoutServerManager harness');
}

async function startInProcessHarness() {
  const { createMonitorService } = await import('../src/standalone/monitor-service.mjs');
  const { createStandaloneToolHandler, STANDALONE_OFFLINE_CSP } = await import('../src/standalone/http-api.mjs');
  const { analyzeGrowthBatch } = await import('../src/standalone/growth-analyzer.mjs');
  const { readHandoffContext } = await import('../src/standalone/handoff-reader.mjs');
  const { queryVaultReadonly } = await import('../src/standalone/vault-readonly.mjs');
  const { evaluateCacheDiagnostics } = await import('../src/core/telemetry/sync-engine.mjs');
  const { loadConfig, evaluateCallPricing } = await import('../src/core/config.mjs');
  const { PopoutServerManager } = await import('../src/core/popout-server.mjs');

  const pathOpts = { dataDir: DATA_DIR, appDataDir: APP_DATA_DIR, configDir: CONFIG_DIR };
  const cfg = loadConfig(pathOpts);
  const service = createMonitorService({
    ...pathOpts,
    growthAnalyzer: analyzeGrowthBatch,
    handoffReader: readHandoffContext,
    cacheDiagnosticsFn: evaluateCacheDiagnostics,
    vaultReadonlyFn: queryVaultReadonly,
    modelPricingFn: (args) => evaluateCallPricing(args, cfg),
  });
  service.start({ backfill: true });

  const distHtml = fs.readFileSync(path.join(ROOT, 'dist', 'monitor.html'), 'utf8');
  const popout = new PopoutServerManager({
    getHtml: () => distHtml,
    handleAppTool: createStandaloneToolHandler(service),
    getActiveConversationId: () => service.getPrefs().pinnedConversationId || null,
    dataDir: DATA_DIR,
    cspHeader: STANDALONE_OFFLINE_CSP,
  });
  const status = await popout.start();

  // Wait briefly for initial backfill to finish indexing 65 sessions
  const startWait = Date.now();
  while (Date.now() - startWait < 12_000) {
    const h = await service.getHistory({ limit: 5 });
    if (!h.indexing.running && h.total >= 65) break;
    await new Promise((r) => setTimeout(r, 120));
  }

  return { service, popout, url: status.url, port: status.port };
}

async function waitRafIdleCount(page, ms = 600) {
  return await page.evaluate(async (duration) => {
    let count = 0;
    let active = true;
    const step = () => {
      if (!active) return;
      count++;
      requestAnimationFrame(step);
    };
    const orig = window.requestAnimationFrame;
    let appRafCount = 0;
    window.requestAnimationFrame = function (cb) {
      appRafCount++;
      return orig.call(window, cb);
    };
    await new Promise((r) => setTimeout(r, duration));
    active = false;
    window.requestAnimationFrame = orig;
    return appRafCount;
  }, ms);
}

async function run() {
  ensureCleanDirs();
  const ids = seedFixture();
  const harness = await startInProcessHarness();
  const results = {
    startedAt: new Date().toISOString(),
    consoleErrors: [],
    pageErrors: [],
    externalRequests: [],
    checks: {},
    screenshots: [],
  };

  let browser = null;
  try {
    browser = await chromium.launch({
      executablePath: EDGE_EXE,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu-sandbox'],
    });
    const context = await browser.newContext({ viewport: { width: 560, height: 740 }, deviceScaleFactor: 1 });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') results.consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      results.pageErrors.push(err?.message || String(err));
    });
    page.on('request', (req) => {
      const u = req.url();
      if (/^https?:\/\//i.test(u) && !u.startsWith(`http://127.0.0.1:${harness.port}`)) {
        results.externalRequests.push(u);
      }
    });

    await page.goto(harness.url, { waitUntil: 'networkidle' });
    await page.waitForSelector('#ctxHeroCard:not(.hidden)', { timeout: 10_000 });
    await page.waitForTimeout(350);

    // Ensure pinned to main session for deterministic visual checks
    await page.evaluate(async (cid) => {
      await fetch(`/api/tool?token=${new URLSearchParams(location.search).get('token')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'monitor_prefs_manage', arguments: { action: 'update', patch: { followMode: 'pin', pinnedConversationId: cid, theme: 'light', language: 'zh-CN' } } }),
      });
    }, ids.mainId);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#ctxHeroCard:not(.hidden)', { timeout: 10_000 });
    await page.waitForTimeout(350);

    const snapShot = async (name) => {
      const p = path.join(SHOTS_DIR, name);
      await page.screenshot({ path: p });
      results.screenshots.push(name);
    };

    // 1. 560x740 Light (baseline comparison size!)
    await snapShot('01-r1b-home-560x740-light.png');
    results.checks.home560Overflow = await page.evaluate(() => {
      const vp = document.getElementById('workspaceViewport');
      return { scrollW: vp.scrollWidth, clientW: vp.clientWidth, ok: vp.scrollWidth <= vp.clientWidth + 1 };
    });

    // Check 600ms idle rAF count === 0
    results.checks.idleRaf600ms = await waitRafIdleCount(page, 600);

    // Check steps cap (>4 steps shows Show all button)
    results.checks.stepsCapped = await page.evaluate(() => {
      const btn = document.getElementById('ctxStepsShowAllBtn');
      const rows = document.querySelectorAll('#ctxStepsList .step-row').length;
      return { hasShowAll: btn && !btn.classList.contains('hidden'), visibleRows: rows };
    });

    // Check privacy marker zero hits in initial DOM
    results.checks.domPrivacyLeakHome = await page.evaluate(({ m, s }) => {
      const txt = document.documentElement.innerHTML;
      return txt.includes(m) || txt.includes(s);
    }, { m: PRIVATE_MARKER, s: SECRET_PATH });

    // Check partial pricing rendered honestly (not $0.000)
    results.checks.pricingPartial = await page.evaluate(() => ({
      costText: document.getElementById('kpiCost')?.textContent?.trim(),
      costSub: document.getElementById('kpiCostSub')?.textContent?.trim(),
    }));

    // Check keyboard focus tooltip on timing badge
    await page.focus('#ctxTimingBadge');
    await page.waitForTimeout(150);
    results.checks.timingFocusTooltip = await page.evaluate(() => {
      const tip = document.getElementById('ctxTimingTooltip');
      return { opacity: tip ? getComputedStyle(tip).opacity : '0', text: tip?.textContent || '' };
    });

    // 2. 560x740 Dark
    await page.click('#headerThemeBtn');
    await page.waitForTimeout(250);
    await snapShot('02-r1b-home-560x740-dark.png');
    await page.click('#headerThemeBtn');
    await page.waitForTimeout(200);

    // 3. 600x760 ZH
    await page.setViewportSize({ width: 600, height: 760 });
    await page.waitForTimeout(250);
    await snapShot('03-r1b-home-600x760-zh.png');

    // 4. 600x760 EN (check zero mid-word wrap in KPI grid)
    await page.click('#openSettingsBtn');
    await page.waitForSelector('#settingsModal[data-open="true"]');
    await page.click('[data-set-lang="en-US"]');
    await page.waitForTimeout(250);
    await page.click('[data-close-modal="settingsModal"]');
    await page.waitForTimeout(250);
    await snapShot('04-r1b-home-600x760-en.png');
    // Switch back to ZH
    await page.click('#openSettingsBtn');
    await page.waitForSelector('#settingsModal[data-open="true"]');
    await page.click('[data-set-lang="zh-CN"]');
    await page.waitForTimeout(200);
    await page.click('[data-close-modal="settingsModal"]');
    await page.waitForTimeout(200);

    // 5. Details tab: Timeline expanded anatomy (privacy-safe + cache tri-state!)
    await page.click('#tabBtn-calls');
    await page.waitForSelector('.calls-table tbody tr', { timeout: 8_000 });
    await page.waitForTimeout(250);
    // Expand step 8 (follows step 4's mixed edit_file [.env/.css] + run_command with private marker!)
    await page.click('.calls-table tr[data-step-idx="8"]');
    await page.waitForTimeout(200);
    await snapShot('05-r1b-details-timeline-600x760.png');
    results.checks.domPrivacyLeakDetails = await page.evaluate(({ m, s }) => {
      const txt = document.getElementById('callsContentHost')?.innerText || '';
      return txt.includes(m) || txt.includes(s);
    }, { m: PRIVATE_MARKER, s: SECRET_PATH });
    results.checks.privacyExtSummaryRendered = await page.evaluate(() => {
      const el = document.querySelector('.privacy-file-summary');
      return el ? el.innerText.trim() : null;
    });

    // Check missing cache step (#8) shows 未知 and is excluded from 仅看缓存异动!
    const step8Text = await page.locator('.calls-table tr[data-step-idx="8"]').innerText();
    await page.click('#onlyDiagBtn');
    await page.waitForTimeout(200);
    const step8AfterDiagFilter = await page.locator('.calls-table tr[data-step-idx="8"]').count();
    await page.click('#onlyDiagBtn');
    await page.waitForTimeout(150);
    results.checks.cacheTriState = {
      step8HasUnknown: step8Text.includes('未知'),
      step8ExcludedFromAnomalyFilter: step8AfterDiagFilter === 0,
    };

    // 6. Uncached tab -> jump to Growth Top (ensure step 4 is expanded, don't toggle it closed)
    await page.click('#callsModeNav [data-cmode="uncached"]');
    await page.waitForTimeout(200);
    await snapShot('07-r1b-details-uncached-600x760.png');
    const isStep4Expanded = await page.locator('#callsContentHost [data-step-idx="4"]').getAttribute('data-expanded');
    if (isStep4Expanded !== 'true') {
      await page.click('#callsContentHost [data-step-idx="4"]');
      await page.waitForTimeout(150);
    }
    await page.click('[data-jump-growth-step="4"]');
    await page.waitForTimeout(250);
    await snapShot('06-r1b-details-growth-jumped-600x760.png');

    // 7. Stats tab (600x760 vertical parent-grouped branched relay tree!)
    await page.click('#tabBtn-stats');
    await page.waitForSelector('#statsHistoryList', { timeout: 8_000 });
    await page.waitForTimeout(350);
    await snapShot('08-r1b-stats-relay-branched-600x760.png');

    // Check dual hop=1 unique selection!
    await page.click(`[data-relay-conv-id="${ids.branchAId}"]`);
    await page.waitForTimeout(120);
    const activeAfterA = await page.locator('[data-relay-conv-id][data-active="true"]').count();
    await page.click(`[data-relay-conv-id="${ids.mainId}"]`);
    await page.waitForTimeout(120);
    const activeAfterB = await page.locator('[data-relay-conv-id][data-active="true"]').count();
    results.checks.relayUniqueSelection = { activeAfterA, activeAfterB };
    results.checks.orphanBoxCount = await page.locator('.relay-orphan-box [data-relay-conv-id]').count();

    // Switch range to "all" so all 65 sessions are in scope for pagination verification!
    await page.click('#statsRangeNav [data-range="all"]');
    await page.waitForTimeout(350);

    // Check real pagination (65 sessions -> Load more visible, click appends 30 -> 60)
    const beforeRows = await page.locator('#statsHistoryList > div').count();
    const hasLoadMore = await page.locator('#statsHistoryLoadMoreWrap:not(.hidden)').count();
    if (hasLoadMore > 0) {
      await page.click('#statsHistoryLoadMoreBtn');
      await page.waitForTimeout(350);
    }
    const afterRows = await page.locator('#statsHistoryList > div').count();
    results.checks.historyPagination = { totalPill: await page.locator('#statsHistoryCount').innerText(), beforeRows, afterRows, hasLoadMore: hasLoadMore > 0 };

    // 8. Stats wide 840x740 (horizontal branch tree, NO left rail!)
    await page.setViewportSize({ width: 840, height: 740 });
    await page.evaluate(() => {
      document.getElementById('statsRelayTrack')?.scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(350);
    await snapShot('09-r1b-stats-relay-branched-wide-840x740.png');
    await page.evaluate(() => {
      document.getElementById('statsHistoryList')?.scrollIntoView({ block: 'start' });
    });
    await page.waitForTimeout(200);
    await snapShot('09b-r1b-stats-history-list-wide-840x740.png');
    results.checks.wideHasNoLeftRail = await page.evaluate(() => !document.getElementById('consoleRail'));
    results.checks.wide840Overflow = await page.evaluate(() => {
      const vp = document.getElementById('workspaceViewport');
      return { scrollW: vp.scrollWidth, clientW: vp.clientWidth, ok: vp.scrollWidth <= vp.clientWidth + 1 };
    });

    // 9. Vault tab (read-only, NO capsule button!)
    await page.setViewportSize({ width: 600, height: 760 });
    await page.click('#tabBtn-vault');
    await page.waitForTimeout(350);
    await snapShot('10-r1b-vault-readonly-600x760.png');
    results.checks.vaultCapsuleHidden = await page.evaluate(() => !document.getElementById('openCapsuleFromVaultBtn') && !document.getElementById('openCapsuleFromCtxBtn'));

    // 10. Settings modal + redacted diagnostics export
    await page.click('#openSettingsBtn');
    await page.waitForSelector('#settingsModal[data-open="true"]');
    await page.waitForTimeout(300);
    await page.click('#maintExportBtn');
    await page.waitForTimeout(300);
    await snapShot('11-r1b-settings-compat-600x760.png');
    results.checks.diagExportClean = await page.evaluate((m) => {
      const txt = document.getElementById('maintDiagPreview')?.textContent || '';
      return { hasJson: txt.trim().startsWith('{'), leakedMarker: txt.includes(m) };
    }, PRIVATE_MARKER);
    await page.click('[data-close-modal="settingsModal"]');
    await page.waitForTimeout(200);

    // 11. State preservation across Console -> MiniBar -> Console (use stats tab with 60 rows so scrollTop=120 is genuinely scrollable)
    await page.click('#tabBtn-stats');
    await page.waitForTimeout(250);
    await page.evaluate(() => { document.getElementById('workspaceViewport').scrollTop = 120; });
    const scrollBefore = await page.evaluate(() => document.getElementById('workspaceViewport').scrollTop);

    // Switch to MiniBar 744x40 (verify toast is hidden)
    await page.click('#winMinBtn');
    await page.setViewportSize({ width: 744, height: 40 });
    await page.waitForTimeout(250);
    await snapShot('12-r1b-minibar-744x40.png');
    results.checks.toastHiddenInMinibar = await page.evaluate(() => {
      const t = document.getElementById('toast');
      return !t || getComputedStyle(t).display === 'none' || t.dataset.show !== 'true';
    });
    results.checks.minibar744Fit = await page.evaluate(() => {
      const bar = document.getElementById('nativeTitleBar').getBoundingClientRect();
      const ctrl = document.querySelector('.native-titlebar-actions').getBoundingClientRect();
      const brand = document.getElementById('titleBarBrandIcon').getBoundingClientRect();
      return {
        ctrlInside: ctrl.right <= bar.right + 1 && ctrl.left >= bar.left,
        brandInside: brand.left >= bar.left - 1,
        visibleChips: [...document.querySelectorAll('.mini-mod-chip:not(.titlebar-fit-hidden)')].map((el) => el.dataset.mod),
      };
    });

    // Narrow MiniBar 420x40
    await page.setViewportSize({ width: 420, height: 40 });
    await page.waitForTimeout(250);
    await snapShot('13-r1b-minibar-420x40.png');
    results.checks.minibar420Fit = await page.evaluate(() => {
      const bar = document.getElementById('nativeTitleBar').getBoundingClientRect();
      const ctrl = document.querySelector('.native-titlebar-actions').getBoundingClientRect();
      const brand = document.getElementById('titleBarBrandIcon').getBoundingClientRect();
      return {
        ctrlInside: ctrl.right <= bar.right + 1 && ctrl.left >= bar.left,
        brandInside: brand.left >= bar.left - 1,
        visibleChips: [...document.querySelectorAll('.mini-mod-chip:not(.titlebar-fit-hidden)')].map((el) => el.dataset.mod),
      };
    });

    // Restore to console and verify tab + scrollTop preserved!
    await page.setViewportSize({ width: 600, height: 760 });
    await page.click('#winMinBtn');
    await page.waitForTimeout(250);
    results.checks.roundTripPreserved = await page.evaluate((sb) => ({
      activeTab: document.querySelector('#mainSegNav .seg-tab[data-active="true"]')?.dataset.tab,
      scrollAfter: document.getElementById('workspaceViewport').scrollTop,
      scrollBefore: sb,
    }), scrollBefore);

    // 12. 48x48 Orb + double-click mutual exclusion
    await page.click('#winMinimizeBtn');
    await page.setViewportSize({ width: 48, height: 48 });
    await page.waitForTimeout(250);
    await snapShot('14-r1b-orb-48x48.png');
    results.checks.toastHiddenInOrb = await page.evaluate(() => {
      const t = document.getElementById('toast');
      return !t || getComputedStyle(t).display === 'none' || t.dataset.show !== 'true';
    });

    // Double-click Orb -> MUST land on console directly (never stay in minibar)
    await page.dblclick('#orbView');
    await page.waitForTimeout(400);
    results.checks.orbDblClickToConsole = await page.evaluate(() => document.body.dataset.winMode);

    // Clean summary
    results.ok =
      results.consoleErrors.length === 0 &&
      results.pageErrors.length === 0 &&
      results.externalRequests.length === 0 &&
      results.checks.idleRaf600ms === 0 &&
      !results.checks.domPrivacyLeakHome &&
      !results.checks.domPrivacyLeakDetails &&
      !results.checks.diagExportClean.leakedMarker &&
      results.checks.diagExportClean.hasJson &&
      results.checks.home560Overflow.ok &&
      results.checks.wide840Overflow.ok &&
      results.checks.wideHasNoLeftRail &&
      results.checks.vaultCapsuleHidden &&
      results.checks.cacheTriState.step8HasUnknown &&
      results.checks.cacheTriState.step8ExcludedFromAnomalyFilter &&
      results.checks.relayUniqueSelection.activeAfterA === 1 &&
      results.checks.relayUniqueSelection.activeAfterB === 1 &&
      results.checks.orphanBoxCount === 1 &&
      results.checks.historyPagination.hasLoadMore &&
      results.checks.historyPagination.afterRows > results.checks.historyPagination.beforeRows &&
      results.checks.minibar744Fit.ctrlInside &&
      results.checks.minibar420Fit.ctrlInside &&
      results.checks.toastHiddenInMinibar &&
      results.checks.toastHiddenInOrb &&
      results.checks.roundTripPreserved.activeTab === 'stats' &&
      results.checks.roundTripPreserved.scrollBefore > 0 &&
      results.checks.roundTripPreserved.scrollAfter === results.checks.roundTripPreserved.scrollBefore &&
      results.checks.orbDblClickToConsole === 'console';

    fs.writeFileSync(path.join(EVIDENCE_DIR, 'g09-report.json'), JSON.stringify(results, null, 2), 'utf8');
    console.log(JSON.stringify(results, null, 2));
    if (!results.ok) process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => {});
    await harness.popout.stop().catch(() => {});
    harness.service.stop();
  }
}

run().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
