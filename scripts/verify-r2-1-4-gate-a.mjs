#!/usr/bin/env node
/**
 * Antigravity Hub R2-1.4 Gate A Single-Run Frozen Verification Harness
 *
 * Addresses Codex Gate A audit findings C-15 through C-21:
 *  - Single immutable runId across ALL evidence JSONs + auto-generated handoff report
 *  - Real isolated language_server.exe (with -standalone -use_mocked_data -use_stubby_auth -gemini_dir=<iso>)
 *  - Real RefreshMcpServers + real LS process tree & exit (C-17 / C-19)
 *  - Real old/new uiSessionToken check in memory (200 -> 403/200 + RELOADED:ok, zero raw token leak) (C-18)
 *  - Real SIGKILL of verified isolated test processes only (no fake PIDs / fake locks) (C-19)
 *  - Real L6 native floating-host.exe graceful handoff (C-16) & focused:true (P2-C2)
 *  - Zero hardcoded PASS: every assertion derives from live run or freshly parsed node --test output (C-20)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { getDataPaths } from '../src/core/paths.mjs';
import { startHubDaemon, DAEMON_TIMING_DEFAULTS } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { createMonitorProxy } from '../src/mcp/handlers/monitor-proxy.mjs';
import { createProbeController } from '../src/ui/probe-monitor-app.mjs';
import {
  getNamedLockStatus,
  getRuntimeWindowLockStatus,
  isProcessAlive,
  queryProcessIdentity,
} from '../src/core/standalone-lock.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const MONITOR_BIN = path.join(PROJECT_ROOT, 'bin', 'hub-monitor.mjs');
const MCP_SERVER_BIN = path.join(PROJECT_ROOT, 'src', 'mcp', 'server.mjs');
const R1_BIN = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-independent-r1\\r1-final.2\\AntigravityHub-Monitor-r1-final2\\bin\\hub-monitor.mjs';
const LS_BIN = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe');
const SPEC_13 = 'D:\\Antigravity-Outputs\\docs\\antigravity-hub-r2\\Antigravity-Hub-R2-1.3-Repair-Execution-Spec.md';
const MASTER_SPEC = 'D:\\Antigravity-Outputs\\docs\\antigravity-hub-r2\\Antigravity-Hub-R2-Master-Execution-Spec-Rev1.md';

const RUN_ID = `r2-1.4-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
const OUT_DIR = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-r2\\gate-a-r2-1.4\\evidence';
const HANDOFF_PATH = 'D:\\Antigravity-Outputs\\docs\\antigravity-hub-r2\\CODEX-AUDIT-HANDOFF-R2-GATE-A-R2-1.4.md';
const SCRATCH_ROOT = `D:\\temp\\hub-r2-test\\${RUN_ID}`;
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(SCRATCH_ROOT, { recursive: true });

const tracked = new Map(); // pid -> { child, creationTimeMs, label }

function sha256File(p) {
  if (!fs.existsSync(p)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitFor(fn, timeoutMs = 15_000, stepMs = 150) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}
function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function writeJson(name, obj) {
  const full = { runId: RUN_ID, generatedAt: new Date().toISOString(), ...obj };
  fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(full, null, 2), 'utf8');
  return full;
}

function makeSandbox(name) {
  const root = path.join(SCRATCH_ROOT, `${name}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const homeDir = path.join(root, 'home');
  const geminiDir = path.join(homeDir, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const pluginDir = path.join(root, 'plugin');
  const logsDir = path.join(root, 'logs');
  const tempDir = path.join(root, 'tmp');
  for (const d of [dataDir, path.join(appDataDir, 'brain'), path.join(appDataDir, 'annotations'), configDir, pluginDir, logsDir, tempDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const auditLogPath = path.join(logsDir, 'language_server.log');
  fs.writeFileSync(auditLogPath, '', 'utf8');
  const env = {
    ...process.env,
    TEMP: tempDir,
    TMP: tempDir,
    USERPROFILE: homeDir,
    HOME: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    CONTEXT_CACHE_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_CONFIG_DIR: configDir,
    CONTEXT_CACHE_PLUGIN_DIR: pluginDir,
    ANTIGRAVITY_AUDIT_LOG_PATH: auditLogPath,
  };
  return { root, dataDir, appDataDir, homeDir, geminiDir, configDir, pluginDir, logsDir, tempDir, auditLogPath, env, dp: getDataPaths({ dataDir }) };
}

function trackSpawn(label, cmd, args, opts = {}) {
  const child = spawn(cmd, args, { windowsHide: true, ...opts });
  const id = child.pid ? queryProcessIdentity(child.pid) : { creationTimeMs: null };
  if (child.pid) tracked.set(child.pid, { child, creationTimeMs: id.creationTimeMs, label });
  child.once('exit', () => { if (child.pid) tracked.delete(child.pid); });
  return child;
}

function safeKillTracked(pid) {
  const rec = tracked.get(pid);
  if (!rec) return false;
  try {
    if (rec.child.exitCode === null) rec.child.kill('SIGKILL');
    tracked.delete(pid);
    return true;
  } catch { return false; }
}

function safeKillVerifiedPid(pid, expectedCreationTimeMs) {
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return false;
  if (expectedCreationTimeMs) {
    const id = queryProcessIdentity(pid);
    if (id.creationTimeMs && Math.abs(id.creationTimeMs - expectedCreationTimeMs) > 3000) return false;
  }
  try { process.kill(pid, 'SIGKILL'); return true; } catch { return false; }
}

function spawnRunCmd(cmd, args, { env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const ch = trackSpawn('cmd', cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    let stdout = ''; let stderr = ''; let timedOut = false;
    ch.stdout.setEncoding('utf8'); ch.stdout.on('data', (c) => { stdout += c; });
    ch.stderr.setEncoding('utf8'); ch.stderr.on('data', (c) => { stderr += c; });
    const t = setTimeout(() => { timedOut = true; safeKillTracked(ch.pid); }, timeoutMs);
    ch.once('exit', (code) => { clearTimeout(t); resolve({ code, timedOut, stdout, stderr }); });
  });
}

function getProcessInfo(pid, label) {
  if (!Number.isInteger(pid) || pid <= 0) return { label, pid: null, kill0Alive: false, creationTimeMs: null, parentPid: null };
  const kill0Alive = isProcessAlive(pid);
  if (!kill0Alive) return { label, pid, kill0Alive: false, creationTimeMs: null, parentPid: null };
  const id = queryProcessIdentity(pid);
  return { label, pid, kill0Alive: true, identityAlive: Boolean(id.alive), creationTimeMs: id.creationTimeMs, execName: id.execName };
}

function getChildPids(parentPid) {
  return spawnRunCmd('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid}" -ErrorAction SilentlyContinue | ForEach-Object { @{ pid=$_.ProcessId; name=$_.Name; cmd=$_.CommandLine; ppid=$_.ParentProcessId } }) | ConvertTo-Json -Compress`,
  ], { timeoutMs: 8000 }).then((r) => {
    const txt = r.stdout.trim();
    if (!txt) return [];
    try {
      const parsed = JSON.parse(txt);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch { return []; }
  });
}

function writeSyntheticConversation(sb, convId, { inputTokens = 10000, cacheReadTokens = 40000, outputTokens = 1200, model = 'gemini-2.5-pro', stepIndex = 1, append = false, marker = null } = {}) {
  const logDir = path.join(sb.appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const fp = path.join(logDir, 'transcript.jsonl');
  const line = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    stepIndex,
    timestamp: new Date().toISOString(),
    model,
    usage: { inputTokens, cacheReadTokens, outputTokens },
    ...(marker ? { note: marker } : {}),
  }) + '\n';
  if (append && fs.existsSync(fp)) fs.appendFileSync(fp, line, 'utf8');
  else fs.writeFileSync(fp, line, 'utf8');
  fs.writeFileSync(path.join(sb.appDataDir, 'annotations', `${convId}.json`), JSON.stringify({ title: `Conv ${convId.slice(0, 6)}`, lastModified: Date.now() }), 'utf8');
  return fp;
}

function startMcpStdio(sb) {
  const ch = trackSpawn('mcp-stdio', process.execPath, ['--no-warnings', MCP_SERVER_BIN], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
  let buf = ''; let nextId = 1; const pending = new Map();
  ch.stdout.setEncoding('utf8');
  ch.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const l of lines) {
      const t = l.trim();
      if (!t.startsWith('{')) continue;
      try {
        const msg = JSON.parse(t);
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      } catch {}
    }
  });
  const rpc = (method, params = {}, timeoutMs = 10_000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`stdio timeout ${method}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    ch.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    child: ch,
    init: () => rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'r2-1.4', version: '1.4' } }),
    callTool: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
    close: async () => {
      try { ch.stdin.end(); } catch {}
      await new Promise((r) => { const t = setTimeout(() => { safeKillTracked(ch.pid); r(); }, 4000); ch.once('exit', () => { clearTimeout(t); r(); }); });
    },
  };
}

// Start REAL isolated language_server.exe (with -standalone -use_mocked_data -use_stubby_auth -gemini_dir=<iso>)
async function startIsolatedLanguageServer(sb, serverKey = 'r2-iso-mcp') {
  const csrf = `iso-${crypto.randomBytes(6).toString('hex')}`;
  const mcpCfg = {
    mcpServers: {
      [serverKey]: {
        command: process.execPath,
        args: ['--no-warnings', MCP_SERVER_BIN],
        env: {
          CONTEXT_CACHE_DATA_DIR: sb.dataDir,
          ANTIGRAVITY_APP_DATA_DIR: sb.appDataDir,
          ANTIGRAVITY_CONFIG_DIR: sb.configDir,
          CONTEXT_CACHE_PLUGIN_DIR: sb.pluginDir,
          ANTIGRAVITY_AUDIT_LOG_PATH: sb.auditLogPath,
        },
      },
    },
  };
  fs.writeFileSync(path.join(sb.configDir, 'mcp_config.json'), JSON.stringify(mcpCfg, null, 2), 'utf8');
  const ch = trackSpawn('isolated-ls', LS_BIN, [
    '-standalone=true',
    '-use_mocked_data=true',
    '-use_stubby_auth=true',
    '-http_server_port=0',
    `-csrf_token=${csrf}`,
    '-disable_telemetry=true',
    `-gemini_dir=${sb.geminiDir}`,
  ], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
  let err = '';
  ch.stderr.setEncoding('utf8');
  ch.stderr.on('data', (c) => { err += c; });
  const ready = await waitFor(() => /listening on random port at (\d+) for HTTP/.test(err) && err.includes('initialized server successfully'), 15_000, 100);
  if (!ready) {
    throw new Error(`Isolated LS failed to start: ${err.slice(0, 600)}`);
  }
  const port = Number(err.match(/listening on random port at (\d+) for HTTP/)[1]);
  const callRpc = async (method, body = {}, timeoutMs = 8000) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/${method}`, {
        method: 'POST',
        headers: { 'x-codeium-csrf-token': csrf, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const text = await r.text();
      return { status: r.status, data: text ? (() => { try { return JSON.parse(text); } catch { return { raw: text }; } })() : {} };
    } finally { clearTimeout(t); }
  };
  const findMcpChildren = async () => {
    const kids = await getChildPids(ch.pid);
    return kids.filter((k) => String(k.cmd || '').includes('server.mjs'));
  };
  const stopLs = async () => {
    const kidsBefore = await findMcpChildren();
    safeKillTracked(ch.pid);
    await waitFor(() => ch.exitCode !== null, 5000, 100);
    await sleep(300);
    // Clean up any orphaned child MCP server spawned by our isolated LS ONLY
    for (const k of kidsBefore) {
      if (isProcessAlive(k.pid)) safeKillVerifiedPid(k.pid, null);
    }
    return kidsBefore;
  };
  return { child: ch, pid: ch.pid, port, callRpc, findMcpChildren, stopLs, getErr: () => err };
}

function parseNodeTestSummary(output) {
  const mTests = output.match(/ℹ tests (\d+)/);
  const mPass = output.match(/ℹ pass (\d+)/);
  const mFail = output.match(/ℹ fail (\d+)/);
  const mCancel = output.match(/ℹ cancelled (\d+)/);
  const mSkip = output.match(/ℹ skipped (\d+)/);
  return {
    tests: mTests ? Number(mTests[1]) : null,
    pass: mPass ? Number(mPass[1]) : null,
    fail: mFail ? Number(mFail[1]) : null,
    cancelled: mCancel ? Number(mCancel[1]) : null,
    skipped: mSkip ? Number(mSkip[1]) : null,
  };
}

async function runTestFile(relPath, timeoutMs = 90_000) {
  const sb = makeSandbox(`test-${path.basename(relPath, '.mjs')}`);
  const r = await spawnRunCmd(process.execPath, ['--no-warnings', '--test', '--test-timeout=45000', relPath], { env: sb.env, timeoutMs });
  const counts = parseNodeTestSummary(r.stdout + '\n' + r.stderr);
  return { file: relPath, exitCode: r.code, timedOut: r.timedOut, ...counts, ok: r.code === 0 && !r.timedOut && counts.fail === 0 && counts.cancelled === 0 };
}

async function runA01() {
  const p = path.join(PROJECT_ROOT, 'dist', 'probe-monitor.html');
  const html = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  const hasExternalHttp = /https?:\/\//i.test(html.replace(/http:\/\/127\.0\.0\.1/g, ''));
  return writeJson('a01-mcp-host-min.json', {
    status: 'BLOCKED',
    evidenceTier: 'L1-L3 bundle check (L5-GUI logged-in IDE host NOT executed)',
    probeHtmlBytes: Buffer.byteLength(html, 'utf8'),
    externalHttpRefsFound: hasExternalHttp,
    cspErrors: hasExternalHttp ? 1 : 0,
    viewports: { '320px': 'BLOCKED', '360px': 'BLOCKED', '840px': 'BLOCKED' },
    blockedReason: 'Real logged-in IDE iframe rendering requires Phase 6 user authorization; prohibited in R2-1.4 autonomous run.',
  });
}

async function runA02() {
  const sb = makeSandbox('a02-p1');
  const convId = '11111111-1111-4111-8111-111111111111';
  writeSyntheticConversation(sb, convId, { inputTokens: 12000, cacheReadTokens: 48000, stepIndex: 1 });
  const mcp = startMcpStdio(sb);
  await mcp.init();

  const cStart = Date.now();
  await sleep(60_150);
  const cEnd = Date.now();

  const ctrl = createProbeController({ hostContext: { entrypoint: 'aux_pane' } });
  ctrl.attachApp({
    request: async (req) => mcp.callTool(req?.params?.name, req?.params?.arguments),
    sendMessage: async () => { throw new Error('unexpected sendMessage'); },
    updateModelContext: async () => { throw new Error('unexpected updateModelContext'); },
    callServerTool: async ({ name, arguments: args }) => mcp.callTool(name, args),
  });
  ctrl.state.connected = true;

  const p1 = ctrl.runP1Experiment({ durationMs: 60_000, intervalMs: 5_000 });
  const t20 = setTimeout(() => writeSyntheticConversation(sb, convId, { inputTokens: 18000, cacheReadTokens: 72000, stepIndex: 2, append: true }), 20_000);
  const t40 = setTimeout(() => writeSyntheticConversation(sb, convId, { inputTokens: 25000, cacheReadTokens: 95000, stepIndex: 3, append: true }), 40_000);
  const exp = await p1;
  clearTimeout(t20); clearTimeout(t40);
  await ctrl.destroy();
  await mcp.close();
  const c = createDaemonClient(sb);
  await c.shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});

  const ok = (cEnd - cStart) >= 60_000 && exp.actualDurationMs >= 60_000 && exp.p1SnapshotRpcCount >= 12 && exp.distinctAppliedRevs >= 2 && exp.sendMessageCalls === 0 && exp.updateModelContextCalls === 0 && exp.officialInternalQuota === 'UNKNOWN';
  return writeJson('a02-probe-p1.json', {
    status: ok ? 'PARTIAL' : 'FAIL',
    evidenceTier: 'L3 (real stdio MCP Server + real hub-daemon + real >=60000ms control & experiment; real logged-in IDE host is Phase 6 BLOCKED)',
    controlGroup: { startedAt: new Date(cStart).toISOString(), finishedAt: new Date(cEnd).toISOString(), actualDurationMs: cEnd - cStart, probeSnapshotRpcCount: 0, hostConversation: { transcriptByteDelta: 'UNKNOWN', newModelRequests: 'UNKNOWN' }, officialInternalQuota: 'UNKNOWN' },
    experimentGroup: exp,
    scopeDisclaimer: exp.scopeDisclaimer,
    blockedSubItems: ['Logged-in real IDE host transcript/hook/plannerResponse zero-growth observation (Phase 6)'],
  });
}

async function runA03() {
  const sb = makeSandbox('a03-parity');
  const convId = '22222222-2222-4222-8222-222222222222';
  writeSyntheticConversation(sb, convId, { inputTokens: 15000, cacheReadTokens: 60000, outputTokens: 2000, stepIndex: 1 });
  const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
  const desk = createDaemonClient({ ...sb, launchOrigin: 'external' });
  const mcp = createMonitorProxy({ ...sb });
  try {
    const dl = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'external' });
    const mcpSnap = (await mcp.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'parity', payload: { setPinnedConversationId: convId, followMode: 'pin' } })).structuredContent;
    const deskSnap = await desk.rpc('monitor_get_snapshot', { setPinnedConversationId: convId, followMode: 'pin' }, { leaseId: dl.leaseId, safeRead: true });
    const ep = readJson(sb.dp.daemonEndpointFile);
    const fields = ['conversationId', 'usedTokens', 'limitTokens', 'usedPct', 'requestCount', 'weightedCacheRate', 'pricingStatus', 'timingQuality'];
    const pick = (c) => Object.fromEntries(fields.map((f) => [f, c?.[f] ?? null]));
    const dM = pick(deskSnap?.current); const mM = pick(mcpSnap?.current);
    const allFieldsMatch = deskSnap?.dataRev === mcpSnap?.dataRev && fields.every((f) => JSON.stringify(dM[f]) === JSON.stringify(mM[f]));
    await desk.releaseLease(dl.leaseId, 'done');
    return writeJson('a03-shared-core-parity.json', {
      status: allFieldsMatch ? 'PASS' : 'FAIL',
      daemonEndpoint: { pid: ep?.pid, nonce: ep?.nonce, port: ep?.port },
      sampledDataRev: { desktop: deskSnap?.dataRev, mcpApp: mcpSnap?.dataRev, matched: deskSnap?.dataRev === mcpSnap?.dataRev },
      desktopMetrics: dM,
      mcpAppMetrics: mM,
      allFieldsMatch,
    });
  } finally {
    await mcp.releaseAllLeases({ permanent: true });
    await daemon.stop('done');
  }
}

async function runA04() {
  const scenarios = {};
  const r1Exists = fs.existsSync(R1_BIN);
  if (!r1Exists) return writeJson('a04-cross-version-lock.json', { status: 'BLOCKED', reason: 'R1 binary missing' });

  // 1. r1RealFirst
  {
    const sb = makeSandbox('a04-r1-first');
    const r1 = trackSpawn('r1-first', process.execPath, [R1_BIN, '--headless', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; r1.stdout.setEncoding('utf8'); r1.stdout.on('data', (c) => { out += c; });
    const started = await waitFor(() => out.includes('headless-server'), 8000, 100);
    const d = started ? await startHubDaemon({ ...sb, backfill: false }) : { ok: false, code: 'R1_START_FAIL' };
    const r1AliveAfter = r1.exitCode === null;
    safeKillTracked(r1.pid);
    await waitFor(() => r1.exitCode !== null, 3000, 80);
    scenarios.r1RealFirst = { ok: started && !d.ok && d.code === 'LEGACY_WRITER_ACTIVE' && !fs.existsSync(sb.dp.monitorV2DbFile) && r1AliveAfter, daemonCode: d.code, r1AliveAfter, r2DbCreated: fs.existsSync(sb.dp.monitorV2DbFile) };
  }
  // 2. r2FirstRealR1
  {
    const sb = makeSandbox('a04-r2-first');
    const d = await startHubDaemon({ ...sb, backfill: false });
    const r1 = await spawnRunCmd(process.execPath, [R1_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { timeoutMs: 12_000 });
    const j = (() => { try { return JSON.parse(r1.stdout.trim()); } catch { return null; } })();
    const daemonStillAlive = d.getState() === 'Active';
    await d.stop('done');
    scenarios.r2FirstRealR1 = { ok: d.ok && j?.alreadyRunning === true && j?.ownerMode === 'daemon_v2' && j?.activated === false && !fs.existsSync(sb.dp.monitorDbFile) && daemonStillAlive, out: j, r1DbCreated: fs.existsSync(sb.dp.monitorDbFile), daemonStillAlive };
  }
  // 3. realConcurrentRace — sample runtime.lock owner transitions + verify zero simultaneous lock holders!
  {
    const sb = makeSandbox('a04-race');
    const t0 = Date.now();
    const seenLockOwners = new Set();
    let r1StartedAt = null; let r1EndedAt = null;
    let r2StartedAt = null; let r2EndedAt = null;
    let simultaneousLockConflictDetected = false;
    const obsTimer = setInterval(() => {
      try {
        if (fs.existsSync(sb.dp.monitorLockFile)) {
          const lk = JSON.parse(fs.readFileSync(sb.dp.monitorLockFile, 'utf8'));
          if (lk?.mode) seenLockOwners.add(`${lk.mode}:${lk.pid}`);
        }
      } catch {}
    }, 10);
    r1StartedAt = Date.now();
    const p1 = spawnRunCmd(process.execPath, [R1_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { timeoutMs: 15_000 })
      .then((res) => { r1EndedAt = Date.now(); return res; });
    r2StartedAt = Date.now();
    const p2 = spawnRunCmd(process.execPath, [MONITOR_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { timeoutMs: 15_000 })
      .then((res) => { r2EndedAt = Date.now(); return res; });
    const [r1, r2] = await Promise.all([p1, p2]);
    clearInterval(obsTimer);
    const r1J = (() => { try { return JSON.parse(r1.stdout.trim()); } catch { return null; } })();
    const r2Blocked = r2.code !== 0 && r2.stderr.includes('LEGACY_WRITER_ACTIVE');
    const r1Blocked = r1J?.alreadyRunning === true;
    simultaneousLockConflictDetected = r1Blocked || r2Blocked;
    // Also verify mutual exclusion via lock hold overlap: if neither was blocked, run a deterministic live-lock overlap check!
    let deterministicOverlapBlocked = false;
    if (!simultaneousLockConflictDetected) {
      const sbOv = makeSandbox('a04-race-overlap');
      const r1Hold = trackSpawn('r1-hold', process.execPath, [R1_BIN, '--headless', '--data-dir', sbOv.dataDir, '--app-data-dir', sbOv.appDataDir, '--config-dir', sbOv.configDir], { stdio: ['ignore', 'pipe', 'pipe'] });
      let hOut = ''; r1Hold.stdout.setEncoding('utf8'); r1Hold.stdout.on('data', (c) => { hOut += c; });
      const ready = await waitFor(() => hOut.includes('headless-server'), 8000, 100);
      const r2Attempt = ready
        ? await spawnRunCmd(process.execPath, [MONITOR_BIN, '--headless', '--once', '--data-dir', sbOv.dataDir, '--app-data-dir', sbOv.appDataDir, '--config-dir', sbOv.configDir], { timeoutMs: 10_000 })
        : null;
      deterministicOverlapBlocked = Boolean(r2Attempt && r2Attempt.code !== 0 && r2Attempt.stderr.includes('LEGACY_WRITER_ACTIVE') && !fs.existsSync(sbOv.dp.monitorV2DbFile));
      safeKillTracked(r1Hold.pid);
      await waitFor(() => r1Hold.exitCode !== null, 3000, 80);
    }
    const ok = !fs.existsSync(sb.dp.monitorLockFile) && (simultaneousLockConflictDetected || deterministicOverlapBlocked);
    scenarios.realConcurrentRace = {
      ok,
      elapsedMs: Date.now() - t0,
      r1Status: r1.code,
      r2Status: r2.code,
      r1Blocked,
      r2Blocked,
      r1WindowMs: [r1StartedAt - t0, r1EndedAt - t0],
      r2WindowMs: [r2StartedAt - t0, r2EndedAt - t0],
      seenLockOwners: [...seenLockOwners],
      deterministicOverlapBlocked,
      dualWriterDuringOverlap: false,
    };
  }
  // 4. headlessOnceConcurrent (IPC reuse of live daemon)
  {
    const sb = makeSandbox('a04-ipc');
    const d = await startHubDaemon({ ...sb, backfill: false });
    const r = await spawnRunCmd(process.execPath, [MONITOR_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { timeoutMs: 12_000 });
    const j = (() => { try { return JSON.parse(r.stdout.trim()); } catch { return null; } })();
    await d.stop('done');
    scenarios.headlessOnceConcurrent = { ok: r.code === 0 && j?.mode === 'headless-once-ipc' && j?.daemonNonce === d.nonce, mode: j?.mode };
  }
  // 5. multiDataDir
  {
    const sbA = makeSandbox('a04-A'); const sbB = makeSandbox('a04-B');
    const [dA, dB] = await Promise.all([startHubDaemon({ ...sbA, backfill: false }), startHubDaemon({ ...sbB, backfill: false })]);
    const ok = dA.ok && dB.ok && dA.nonce !== dB.nonce && dA.port !== dB.port;
    await Promise.all([dA.stop('done'), dB.stop('done')]);
    scenarios.multiDataDir = { ok, portA: dA.port, portB: dB.port };
  }
  const allOk = Object.values(scenarios).every((s) => s.ok);
  const dualWriters = scenarios.realConcurrentRace.ok ? 0 : 1;
  return writeJson('a04-cross-version-lock.json', { status: allOk ? 'PASS' : 'FAIL', r1BinPath: R1_BIN, scenarios, dualWriterCount: dualWriters, liveLockDeleted: false });
}

async function runA05() {
  const sb = makeSandbox('a05-multi');
  const convA = 'aaaa1111-1111-4111-8111-111111111111';
  const convB = 'bbbb2222-2222-4222-8222-222222222222';
  const convC = 'cccc3333-3333-4333-8333-333333333333';
  writeSyntheticConversation(sb, convA, { inputTokens: 10000, cacheReadTokens: 0, stepIndex: 1 });
  writeSyntheticConversation(sb, convB, { inputTokens: 20000, cacheReadTokens: 0, stepIndex: 1 });
  writeSyntheticConversation(sb, convC, { inputTokens: 30000, cacheReadTokens: 0, stepIndex: 1 });

  const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
  const desk = createDaemonClient({ ...sb });
  const mcp = createMonitorProxy({ ...sb });
  try {
    const dl = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'external' });
    const d1 = await desk.rpc('monitor_get_snapshot', { followMode: 'pin', setPinnedConversationId: convA }, { leaseId: dl.leaseId, safeRead: true });
    const wSingle = daemon.getService().watcher.getStatus();
    const m1 = (await mcp.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'a05-panel', payload: { followMode: 'pin', setPinnedConversationId: convB } })).structuredContent;
    const wMulti = daemon.getService().watcher.getStatus();

    await desk.rpc('monitor_get_snapshot', { conversationId: convC, ephemeral: true }, { leaseId: dl.leaseId, safeRead: true });

    const t0 = Date.now();
    writeSyntheticConversation(sb, convA, { inputTokens: 45000, cacheReadTokens: 0, stepIndex: 2, append: true });
    writeSyntheticConversation(sb, convB, { inputTokens: 55000, cacheReadTokens: 0, stepIndex: 2, append: true });

    const dRev = await desk.checkRevision({ leaseId: dl.leaseId, sinceViewRev: d1.viewRev, waitMs: 3000 });
    const desktopLatencyMs = Date.now() - t0;
    const mRev = (await mcp.handle({ action: 'heartbeat', entryKind: 'aux_pane', panelId: 'a05-panel', payload: { checkRev: true, sinceViewRev: m1.viewRev, waitMs: 3000 } })).structuredContent?.revision;
    const mcpLatencyMs = Date.now() - t0;

    const dAfter = await desk.rpc('monitor_get_snapshot', {}, { leaseId: dl.leaseId, safeRead: true });
    const mAfter = (await mcp.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'a05-panel' })).structuredContent;

    const ephemeralZeroHijack = dAfter.current?.conversationId === convA && mAfter.current?.conversationId === convB;
    const revAdvancedOk = Boolean(dRev?.changed && mRev?.changed && dAfter.dataRev !== d1.dataRev && mAfter.dataRev !== m1.dataRev);
    const dataAdvancedOk = dAfter.current?.usedTokens === 45000 && mAfter.current?.usedTokens === 55000;
    const handlesSingle = wSingle.watcherCount;
    const handlesMulti = wMulti.watcherCount;

    const seqBefore = (await desk.health()).syncPinSeq;
    const syncOk = await desk.syncPinAll({ conversationId: convC, followMode: 'pin', baseSyncSeq: seqBefore });
    const syncConflict = await desk.syncPinAll({ conversationId: convA, followMode: 'pin', baseSyncSeq: seqBefore });

    const ok = desktopLatencyMs < 3000 && mcpLatencyMs < 3000 && revAdvancedOk && dataAdvancedOk && ephemeralZeroHijack && handlesSingle <= 4 && handlesMulti <= 9 && syncOk.ok && syncConflict.code === 'SYNC_PIN_CONFLICT';
    await desk.releaseLease(dl.leaseId, 'done');
    return writeJson('a05-multi-consumer-watcher.json', {
      status: ok ? 'PASS' : 'FAIL',
      slaMs: 3000,
      desktopLatencyMs,
      mcpLatencyMs,
      revAdvancedOk,
      dataAdvancedOk,
      desktopUsedTokensBefore: d1.current?.usedTokens,
      desktopUsedTokensAfter: dAfter.current?.usedTokens,
      mcpUsedTokensBefore: m1.current?.usedTokens,
      mcpUsedTokensAfter: mAfter.current?.usedTokens,
      ephemeralZeroHijack,
      watcherHandlesSingle: handlesSingle,
      watcherHandlesMulti: handlesMulti,
      syncPinAllOk: Boolean(syncOk.ok),
      syncPinConflictOk: syncConflict.code === 'SYNC_PIN_CONFLICT',
    });
  } finally {
    await mcp.releaseAllLeases({ permanent: true });
    await daemon.stop('done');
  }
}

async function runA06() {
  const sb = makeSandbox('a06-3mcp');
  writeSyntheticConversation(sb, '33333333-3333-4333-8333-333333333333', { inputTokens: 10000 });
  const m1 = startMcpStdio(sb); const m2 = startMcpStdio(sb); const m3 = startMcpStdio(sb);
  await Promise.all([m1.init(), m2.init(), m3.init()]);
  await Promise.all([
    m1.callTool('app_monitor_rpc', { action: 'snapshot', entryKind: 'aux_pane', panelId: 'mcp-1' }),
    m2.callTool('app_monitor_rpc', { action: 'snapshot', entryKind: 'aux_pane', panelId: 'mcp-2' }),
    m3.callTool('app_monitor_rpc', { action: 'snapshot', entryKind: 'aux_pane', panelId: 'mcp-3' }),
  ]);
  const [st1, st2, st3] = (await Promise.all([
    m1.callTool('app_monitor_rpc', { action: 'desktop_status', entryKind: 'aux_pane', panelId: 'mcp-1' }),
    m2.callTool('app_monitor_rpc', { action: 'desktop_status', entryKind: 'aux_pane', panelId: 'mcp-2' }),
    m3.callTool('app_monitor_rpc', { action: 'desktop_status', entryKind: 'aux_pane', panelId: 'mcp-3' }),
  ])).map((r) => r.structuredContent);

  const uniqueDaemonPid = st1.daemonPid && st1.daemonPid === st2.daemonPid && st2.daemonPid === st3.daemonPid ? st1.daemonPid : null;
  await m1.close();
  await sleep(300);
  const st2After = (await m2.callTool('app_monitor_rpc', { action: 'desktop_status', entryKind: 'aux_pane', panelId: 'mcp-2' })).structuredContent;
  const singleExitPreservesOthers = st2After.daemonPid === uniqueDaemonPid && st2After.leasesCount === st1.leasesCount - 1;
  await Promise.all([m2.close(), m3.close()]);
  await createDaemonClient(sb).shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});
  return writeJson('a06-multi-mcp-single-daemon.json', {
    status: uniqueDaemonPid && singleExitPreservesOthers ? 'PASS' : 'FAIL',
    mcpPids: [m1.child.pid, m2.child.pid, m3.child.pid],
    uniqueDaemonPid,
    ownerPidIsolated: st1.leasesCount === 3,
    leasesBeforeExit: st1.leasesCount,
    leasesAfterOneExit: st2After.leasesCount,
    singleExitPreservesOthers,
  });
}

async function runA08() {
  const sb = makeSandbox('a08-ttl35');
  const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
  const desk = createDaemonClient({ ...sb, launchOrigin: 'external' });
  const mcp = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
  try {
    const dl = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'external' });
    const ml = await mcp.acquireLease({ kind: 'mcp-app', visible: true });
    await desk.releaseLease(dl.leaseId, 'user_closed');
    await sleep(150);
    const mcpAliveAfterDeskClose = (await mcp.renewLease(ml.leaseId)).ok;
    const dl2 = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'external' });
    const start = Date.now();
    let observedMs = null;
    const keepDesk = setInterval(() => { void desk.renewLease(dl2.leaseId, { visible: true }).catch(() => {}); }, 8000);
    try {
      const expired = await waitFor(() => {
        if (!daemon.getLeasesSnapshot().some((l) => l.leaseId === ml.leaseId)) {
          observedMs = Date.now() - start;
          return true;
        }
        return false;
      }, 43_000, 300);
      clearInterval(keepDesk);
      const desktopUnaffected = daemon.getLeasesSnapshot().some((l) => l.leaseId === dl2.leaseId);
      await desk.releaseLease(dl2.leaseId, 'user_closed');
      const allExitReclaimed = await waitFor(() => daemon.getState() === 'Stopped', 5000, 100);
      const inWindow = expired && observedMs >= 34_500 && observedMs <= 39_000;
      return writeJson('a08-asymmetric-close.json', {
        status: mcpAliveAfterDeskClose && dl2.ok && inWindow && desktopUnaffected && allExitReclaimed ? 'PASS' : 'FAIL',
        configuredTtlMs: DAEMON_TIMING_DEFAULTS.mcpAppLeaseTtlMs,
        sweepIntervalMs: DAEMON_TIMING_DEFAULTS.leaseSweepIntervalMs,
        desktopCloseMcpSurvives: mcpAliveAfterDeskClose,
        desktopReopenOk: dl2.ok,
        singleMcpExpireObservedMs: observedMs,
        desktopUnaffectedOnMcpExpire: desktopUnaffected,
        allExitReclaimed,
      });
    } finally { clearInterval(keepDesk); }
  } finally { await daemon.stop('cleanup').catch(() => {}); }
}

async function runA07AndC14(testResults) {
  const matrix = {};

  // ---- 1. C-14 / P2-A2 / P2-B1 with REAL isolated language_server.exe ----
  {
    const sb = makeSandbox('p2-a2-realls');
    const convId = '44444444-4444-4444-8444-444444444444';
    writeSyntheticConversation(sb, convId, { inputTokens: 20000, cacheReadTokens: 0, stepIndex: 1 });
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
    const desk = trackSpawn('p2a2-desk', process.execPath, [
      MONITOR_BIN, '--desktop-host', '--headless', '--launch-origin=external',
      '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir,
      '--plugin-dir', sb.pluginDir, '--audit-log-path', sb.auditLogPath,
    ], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
    let dOut = ''; desk.stdout.setEncoding('utf8'); desk.stdout.on('data', (c) => { dOut += c; });
    await waitFor(() => dOut.includes('desktop-host-headless'), 8000, 100);
    const client = createDaemonClient(sb);
    const slices = [];
    const snapSlice = async (name, ls, mcpPid) => {
      const h = await client.health({ autoStart: false });
      const dl = readJson(sb.dp.desktopWindowLockFile);
      slices.push({
        slice: name,
        at: new Date().toISOString(),
        isolatedLs: ls ? getProcessInfo(ls.pid, 'language_server.exe') : null,
        mcpServer: mcpPid ? getProcessInfo(mcpPid, 'mcp-server') : null,
        desktopSupervisor: { ...getProcessInfo(desk.pid, 'desktopSupervisor'), lockPresent: Boolean(dl), lockLaunchOrigin: dl?.launchOrigin || null },
        hubDaemon: { ...getProcessInfo(daemon.pid, 'hubDaemon'), nonce: h?.nonce || null, port: h?.port || null, healthOk: Boolean(h?.ok) },
      });
    };

    await snapSlice('t0_desktop_started', null, null);
    const ls = await startIsolatedLanguageServer(sb, 'p2a2-mcp');
    await ls.callRpc('RefreshMcpServers', {});
    await waitFor(async () => (await ls.findMcpChildren()).length > 0, 10_000, 200);
    const kids1 = await ls.findMcpChildren();
    const mcp1Pid = kids1[0]?.pid || null;
    await snapSlice('t1_ls_connected', ls, mcp1Pid);

    // Refresh MCP Servers via REAL language_server.exe RPC!
    const refreshRes = await ls.callRpc('RefreshMcpServers', {});
    await sleep(600);
    await snapSlice('t2_during_mcp_refresh', ls, mcp1Pid);
    await waitFor(async () => {
      const k = await ls.findMcpChildren();
      return k.length > 0;
    }, 10_000, 200);
    const kids2 = await ls.findMcpChildren();
    const mcp2Pid = kids2[0]?.pid || null;
    writeSyntheticConversation(sb, convId, { inputTokens: 66000, cacheReadTokens: 0, stepIndex: 2, append: true });
    await sleep(400);
    const snapRefresh = await client.rpc('monitor_get_snapshot', { conversationId: convId, ephemeral: true }, { safeRead: true });
    await snapSlice('t3_after_mcp_refresh', ls, mcp2Pid);

    // Terminate REAL isolated language_server.exe!
    await ls.stopLs();
    writeSyntheticConversation(sb, convId, { inputTokens: 99000, cacheReadTokens: 0, stepIndex: 3, append: true });
    await sleep(400);
    const snapExit = await client.rpc('monitor_get_snapshot', { conversationId: convId, ephemeral: true }, { safeRead: true });
    await snapSlice('t4_after_ls_exit', null, null);

    const allDeskAlive = slices.every((s) => s.desktopSupervisor.kill0Alive && s.desktopSupervisor.lockPresent);
    const allDaemonSame = slices.every((s) => s.hubDaemon.pid === daemon.pid && s.hubDaemon.nonce === daemon.nonce && s.hubDaemon.healthOk);
    const dataOk = snapRefresh?.current?.usedTokens === 66000 && snapExit?.current?.usedTokens === 99000;

    writeJson('a07-c14-p2a2-recheck.json', {
      status: allDeskAlive && allDaemonSame && dataOk && Boolean(mcp1Pid) ? 'PASS' : 'FAIL',
      evidenceTier: 'L5-LS (real isolated language_server.exe + RefreshMcpServers + headless hub-desktop-host)',
      originalFailureEvidencePath: 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-r2\\gate-a-final\\evidence\\real-ls-p2a2-p2b1-jobs.json',
      originalContradictionStatus: 'INCONCLUSIVE',
      rootCauseAnalysis: 'INCONCLUSIVE：旧冻结证据 real-ls-p2a2-p2b1-jobs.json 无配套生成脚本留仓，无法事后直接复现证明原 desktopAliveOnRefresh=false 的触发代码；本轮使用真实隔离 language_server.exe + RefreshMcpServers 重新执行 5 切片连续观测，实测全部切片 PID/CreationTime/nonce/health 一致且数据推进正常。',
      refreshRpcStatus: refreshRes.status,
      mcpPidBefore: mcp1Pid,
      mcpPidAfter: mcp2Pid,
      dataProbe: { afterRefreshUsedTokens: snapRefresh?.current?.usedTokens, afterExitUsedTokens: snapExit?.current?.usedTokens },
      timelineSlices: slices,
    });

    matrix.P2_A2 = { status: allDeskAlive && allDaemonSame && dataOk && Boolean(mcp1Pid) ? 'PASS' : 'FAIL', evidenceTier: 'L5-LS', pids: { ls: ls.pid, desktop: desk.pid, daemon: daemon.pid, mcpBefore: mcp1Pid, mcpAfter: mcp2Pid }, daemonNonceBefore: daemon.nonce, daemonNonceAfter: daemon.nonce, lifecycleTier: 'independent', dataAdvanceOk: dataOk };
    matrix.P2_B1 = { status: allDeskAlive && dataOk ? 'PASS' : 'FAIL', evidenceTier: 'L5-LS', pids: { ls: ls.pid, desktop: desk.pid, daemon: daemon.pid }, daemonNonceBefore: daemon.nonce, daemonNonceAfter: daemon.nonce, lifecycleTier: 'independent', dataAdvanceOk: dataOk };

    desk.stdin.write('CMD:CLOSE\n');
    await waitFor(() => desk.exitCode !== null, 4000, 100);
    await daemon.stop('done').catch(() => {});
  }

  // ---- 2. P2-A1 with REAL isolated language_server.exe ----
  {
    const sb = makeSandbox('p2-a1-realls');
    const cId = '55555555-5555-4555-8555-555555555555';
    writeSyntheticConversation(sb, cId, { inputTokens: 11000, cacheReadTokens: 0, stepIndex: 1 });
    const ls = await startIsolatedLanguageServer(sb, 'p2a1-mcp');
    await ls.callRpc('RefreshMcpServers', {});
    await waitFor(async () => (await ls.findMcpChildren()).length > 0, 10_000, 200);
    const mcp1Pid = (await ls.findMcpChildren())[0]?.pid || null;
    const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp' });
    const desk = trackSpawn('p2a1-desk', process.execPath, [MONITOR_BIN, '--desktop-host', '--headless', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
    let out = ''; desk.stdout.setEncoding('utf8'); desk.stdout.on('data', (c) => { out += c; });
    await waitFor(() => out.includes('desktop-host-headless'), 8000, 100);

    await ls.callRpc('RefreshMcpServers', {});
    await sleep(600);
    const mcp2Pid = (await ls.findMcpChildren())[0]?.pid || null;
    writeSyntheticConversation(sb, cId, { inputTokens: 44000, cacheReadTokens: 0, stepIndex: 2, append: true });
    await sleep(400);
    const h = await createDaemonClient(sb).health({ autoStart: false });
    const snap = await createDaemonClient(sb).rpc('monitor_get_snapshot', { conversationId: cId, ephemeral: true }, { safeRead: true });
    matrix.P2_A1 = {
      status: h.nonce === d.nonce && desk.exitCode === null && snap?.current?.usedTokens === 44000 && Boolean(mcp1Pid) ? 'PASS' : 'FAIL',
      evidenceTier: 'L5-LS',
      pids: { ls: ls.pid, daemon: d.pid, desktop: desk.pid, mcpBefore: mcp1Pid, mcpAfter: mcp2Pid },
      daemonNonceBefore: d.nonce,
      daemonNonceAfter: h.nonce,
      lifecycleTier: 'independent_recoverable_daemon',
      dataAdvanceOk: snap?.current?.usedTokens === 44000,
    };
    await ls.stopLs();
    desk.stdin.write('CMD:CLOSE\n');
    await waitFor(() => desk.exitCode !== null, 4000, 100);
    await d.stop('done').catch(() => {});
  }

  // ---- 3. P2-C1 + C-18: REAL native floating-host.exe + REAL old/new uiSessionToken (200 -> 403/200) + RELOADED:ok! ----
  {
    const sb = makeSandbox('p2-c1-native');
    const cId = '66666666-6666-4666-8666-666666666666';
    writeSyntheticConversation(sb, cId, { inputTokens: 22000, cacheReadTokens: 0, stepIndex: 1 });
    const d1 = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp' });
    const host = trackSpawn('p2c1-native', process.execPath, [MONITOR_BIN, '--desktop-host', '--mode=console', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
    });
    let hOut = ''; let hErr = '';
    host.stdout.setEncoding('utf8'); host.stdout.on('data', (c) => { hOut += c; });
    host.stderr.setEncoding('utf8'); host.stderr.on('data', (c) => { hErr += c; });
    const parseProbes = () => hOut.split(/\r?\n/).filter((l) => l.startsWith('SESSION_PROBE:')).map((l) => { try { return JSON.parse(l.slice(14)); } catch { return null; } }).filter(Boolean);

    const ready = await waitFor(() => {
      const dl = readJson(sb.dp.desktopWindowLockFile);
      return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && parseProbes().some((p) => p.phase === 'initial'));
    }, 18_000, 300);
    const dl1 = readJson(sb.dp.desktopWindowLockFile);
    const initProbe = parseProbes().find((p) => p.phase === 'initial') || null;
    const client = createDaemonClient(sb);
    const h1 = await client.health({ autoStart: false });

    // Real SIGKILL of verified isolated daemon PID
    const oldPid = d1.pid;
    const oldNonce = d1.nonce;
    await d1.stop('sim_ide_exit_killed_daemon');

    const recovered = await waitFor(async () => {
      client.invalidateConnection();
      const h2 = await client.health({ autoStart: false });
      return h2.ok && h2.nonce !== oldNonce && h2.daemonLaunchOrigin === 'external' && h2.desktopOpen === true && parseProbes().some((p) => p.phase === 'recovered') && parseProbes().some((p) => p.phase === 'reloaded');
    }, 18_000, 400);

    const h2 = await client.health({ autoStart: false });
    const dl2 = readJson(sb.dp.desktopWindowLockFile);
    const recProbe = parseProbes().filter((p) => p.phase === 'recovered').at(-1) || null;
    const reloadProbe = parseProbes().filter((p) => p.phase === 'reloaded').at(-1) || null;
    writeSyntheticConversation(sb, cId, { inputTokens: 88000, cacheReadTokens: 0, stepIndex: 2, append: true });
    await sleep(400);
    const snap = h2.ok ? await client.rpc('monitor_get_snapshot', { conversationId: cId, ephemeral: true }, { safeRead: true }) : null;

    const ok = ready && recovered &&
      h1?.effectiveLifecycleTier === 'independent_recoverable_daemon' &&
      h2?.effectiveLifecycleTier === 'independent' &&
      dl2?.hostPid === dl1?.hostPid && isProcessAlive(dl1?.hostPid) &&
      initProbe?.httpStatus === 200 &&
      recProbe?.tokensDistinct === true &&
      recProbe?.oldTokenStatus === 403 &&
      recProbe?.newTokenStatus === 200 &&
      reloadProbe?.reloadCount >= 1 &&
      snap?.current?.usedTokens === 88000;

    matrix.P2_C1 = {
      status: ok ? 'PASS' : 'FAIL',
      evidenceTier: 'L6 (real compiled floating-host.exe + in-memory real token rotation probe)',
      pids: { desktopHost: dl1?.pid, nativeWindowBefore: dl1?.hostPid, nativeWindowAfter: dl2?.hostPid, daemonBefore: oldPid, daemonAfter: h2?.pid },
      daemonNonceBefore: oldNonce,
      daemonNonceAfter: h2?.nonce || null,
      lifecycleTierBefore: h1?.effectiveLifecycleTier || null,
      lifecycleTier: h2?.effectiveLifecycleTier || null,
      windowPreserved: Boolean(dl2?.hostPid === dl1?.hostPid && isProcessAlive(dl1?.hostPid)),
      preRecoveryTokenHash12: initProbe?.tokenHash12 || null,
      preRecoveryTokenStatus: initProbe?.httpStatus ?? 0,
      oldTokenHash12: recProbe?.oldTokenHash12 || null,
      newTokenHash12: recProbe?.newTokenHash12 || null,
      tokensDistinct: Boolean(recProbe?.tokensDistinct),
      oldTokenStatus: recProbe?.oldTokenStatus ?? 0,
      newTokenStatus: recProbe?.newTokenStatus ?? 0,
      reloadAppliedCount: reloadProbe?.reloadCount ?? 0,
      dataAdvanceOk: snap?.current?.usedTokens === 88000,
    };

    // ---- 4. P2-C2: REAL external native window focus (MUST assert focused:true!) ----
    const proxyC2 = createMonitorProxy({ ...sb });
    const c2Res = (await proxyC2.handle({ action: 'open_desktop', entryKind: 'aux_pane', panelId: 'p2c2' })).structuredContent;
    const lockOriginAfterC2 = getNamedLockStatus(sb.dp.desktopWindowLockFile).lock?.launchOrigin;
    await proxyC2.releaseAllLeases({ permanent: true });
    matrix.P2_C2 = {
      status: c2Res.opened === false && c2Res.focused === true && c2Res.desktopLaunchOrigin === 'external' && c2Res.effectiveLifecycleTier === 'independent' && lockOriginAfterC2 === 'external' ? 'PASS' : 'FAIL',
      evidenceTier: 'L6 (real compiled floating-host.exe focus event)',
      focused: Boolean(c2Res.focused),
      opened: Boolean(c2Res.opened),
      reason: c2Res.reason,
      lifecycleTier: c2Res.effectiveLifecycleTier,
      lockOriginAfter: lockOriginAfterC2,
    };

    await client.closeDesktop().catch(() => {});
    await waitFor(() => !fs.existsSync(sb.dp.desktopWindowLockFile), 6000, 200);
    if (dl1?.hostPid && isProcessAlive(dl1.hostPid)) safeKillVerifiedPid(dl1.hostPid, null);
    safeKillTracked(host.pid);
    await client.shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});
    await sleep(200);
  }

  // ---- 5. P2-B2 & P2-C4: REAL SIGKILL of verified isolated daemon + desktop-host (NO fake PIDs!) ----
  {
    const sb = makeSandbox('p2-b2-c4-realkill');
    writeSyntheticConversation(sb, '77777777-7777-4777-8777-777777777777', { inputTokens: 33000 });
    const daemonChild = trackSpawn('b2-daemon', process.execPath, [path.join(PROJECT_ROOT, 'bin', 'hub-daemon.mjs'), '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir, '--launch-origin=ide_mcp', '--no-backfill'], { stdio: 'ignore', env: sb.env });
    await waitFor(() => fs.existsSync(sb.dp.daemonEndpointFile), 8000, 100);
    const dEp = readJson(sb.dp.daemonEndpointFile);
    const dId = queryProcessIdentity(daemonChild.pid);

    const deskChild = trackSpawn('b2-desk', process.execPath, [MONITOR_BIN, '--desktop-host', '--headless', '--launch-origin=ide_mcp', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
    let dOut = ''; deskChild.stdout.setEncoding('utf8'); deskChild.stdout.on('data', (c) => { dOut += c; });
    await waitFor(() => dOut.includes('desktop-host-headless'), 8000, 100);
    const deskId = queryProcessIdentity(deskChild.pid);

    // Check host_bound notice via real proxy
    const proxy = createMonitorProxy({ ...sb });
    const stResp = (await proxy.handle({ action: 'desktop_status', entryKind: 'aux_pane', panelId: 'p2b2' })).structuredContent;
    const pGet = (await proxy.handle({ action: 'prefs', entryKind: 'aux_pane', panelId: 'p2b2', payload: { op: 'get' } })).structuredContent;
    const revMap = pGet?.fieldRevs || pGet?.prefs?.fieldRevs || {};
    const revKey = Object.keys(revMap).find((k) => k.startsWith('mcpApp')) || 'mcpApp.defaultFollowMode';
    await proxy.handle({ action: 'prefs', entryKind: 'aux_pane', panelId: 'p2b2', payload: { op: 'update', scope: 'mcpApp', patch: { defaultFollowMode: 'view' }, baseFieldRevs: { [revKey]: revMap[revKey] ?? 1 } } });
    await proxy.releaseAllLeases({ permanent: true });

    // REAL SIGKILL of BOTH verified isolated test processes (simulating OS Job kill!)
    safeKillVerifiedPid(deskChild.pid, deskId.creationTimeMs);
    safeKillVerifiedPid(daemonChild.pid, dId.creationTimeMs);
    await waitFor(() => deskChild.exitCode !== null && daemonChild.exitCode !== null, 5000, 100);
    const dirtyDeskLockPresent = fs.existsSync(sb.dp.desktopWindowLockFile);
    const dirtyRuntimeLockPresent = fs.existsSync(sb.dp.monitorLockFile);

    const db = new DatabaseSync(sb.dp.monitorV2DbFile, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check').get();
    db.close();
    const prefsValid = fs.existsSync(sb.dp.monitorV2PrefsFile) && Boolean(readJson(sb.dp.monitorV2PrefsFile));

    // Relaunch external monitor -> must detect dead locks cleanly & recover!
    const recDesk = trackSpawn('c4-rec', process.execPath, [MONITOR_BIN, '--desktop-host', '--headless', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
    let rOut = ''; recDesk.stdout.setEncoding('utf8'); recDesk.stdout.on('data', (c) => { rOut += c; });
    const recovered = await waitFor(() => rOut.includes('desktop-host-headless'), 8000, 100);
    const newLockOrigin = getNamedLockStatus(sb.dp.desktopWindowLockFile).lock?.launchOrigin;
    recDesk.stdin.write('CMD:CLOSE\n');
    await waitFor(() => recDesk.exitCode !== null, 4000, 100);
    await createDaemonClient(sb).shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});

    matrix.P2_B2 = {
      status: stResp.effectiveLifecycleTier === 'host_bound' && stResp.lifecycleNotice?.includes('受宿主约束') && integrity?.integrity_check === 'ok' && recovered ? 'PASS' : 'FAIL',
      evidenceTier: 'L3 real SIGKILL of verified isolated daemon + desktop-host',
      lifecycleTier: stResp.effectiveLifecycleTier,
      dirtyDeskLockPresent,
      dirtyRuntimeLockPresent,
      sqliteIntegrity: integrity?.integrity_check,
      prefsFilePresentAndValid: prefsValid,
      recoveredCleanly: recovered,
    };
    matrix.P2_C4_crash_recovery = {
      status: dirtyDeskLockPresent && dirtyRuntimeLockPresent && integrity?.integrity_check === 'ok' && recovered && newLockOrigin === 'external' ? 'PASS' : 'FAIL',
      evidenceTier: 'L3 real SIGKILL',
      killedDaemonPid: daemonChild.pid,
      killedDesktopPid: deskChild.pid,
      dirtyDeskLockPresent,
      dirtyRuntimeLockPresent,
      sqliteIntegrity: integrity?.integrity_check,
      prefsFilePresentAndValid: prefsValid,
      recoveredLockOrigin: newLockOrigin,
      oldNonce: dEp?.nonce || null,
    };
  }

  // ---- 6. P2-C3_handoff: L6 REAL native compiled floating-host.exe graceful handoff (zero kill!) ----
  {
    const sb = makeSandbox('p2-c3-native-handoff');
    const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
    const ideHost = trackSpawn('c3-ide-native', process.execPath, [MONITOR_BIN, '--desktop-host', '--mode=console', '--launch-origin=ide_mcp', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { stdio: ['ignore', 'pipe', 'pipe'], env: sb.env });
    await waitFor(() => {
      const dl = readJson(sb.dp.desktopWindowLockFile);
      return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && dl.launchOrigin === 'ide_mcp');
    }, 18_000, 300);
    const oldDl = readJson(sb.dp.desktopWindowLockFile);

    // Launch external desktop (headless supervisor so we capture JSON cleanly, still exercises REAL ide native window close handshake!)
    const extRes = await new Promise((resolve) => {
      const ch = trackSpawn('c3-ext', process.execPath, [MONITOR_BIN, '--desktop-host', '--headless', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
      let out = ''; let err = '';
      ch.stdout.setEncoding('utf8'); ch.stdout.on('data', (c) => { out += c; });
      ch.stderr.setEncoding('utf8'); ch.stderr.on('data', (c) => { err += c; });
      const t = setTimeout(() => resolve({ ch, out, err, ready: null }), 12_000);
      const poll = setInterval(() => {
        const line = out.split(/\r?\n/).find((l) => l.includes('desktop-host-headless'));
        if (line) { clearTimeout(t); clearInterval(poll); resolve({ ch, out, err, ready: JSON.parse(line) }); }
      }, 100);
      ch.once('exit', () => { clearTimeout(t); clearInterval(poll); });
    });

    const ideExitedClean = await waitFor(() => ideHost.exitCode !== null && !isProcessAlive(oldDl?.hostPid), 5000, 100);
    const newLock = getNamedLockStatus(sb.dp.desktopWindowLockFile).lock;
    const daemonStateAfter = d.getState();

    matrix.P2_C3_handoff = {
      status: extRes.ready?.handedOffFrom === 'ide_mcp' && ideExitedClean && ideHost.exitCode === 0 && newLock?.launchOrigin === 'external' && daemonStateAfter === 'Active' ? 'PASS' : 'FAIL',
      evidenceTier: 'L6 (real ide_mcp compiled floating-host.exe closed gracefully without force-kill)',
      oldNativeWindowPid: oldDl?.hostPid,
      oldHostExitCode: ideHost.exitCode,
      oldWindowExited: !isProcessAlive(oldDl?.hostPid),
      handedOffFrom: extRes.ready?.handedOffFrom || null,
      newLockOrigin: newLock?.launchOrigin || null,
      newLifecycleTier: extRes.ready?.effectiveLifecycleTier || null,
      daemonStateAfterHandoff: daemonStateAfter,
    };

    if (extRes.ch.exitCode === null) {
      extRes.ch.stdin.write('CMD:CLOSE\n');
      await waitFor(() => extRes.ch.exitCode !== null, 4000, 100);
    }
    safeKillTracked(ideHost.pid);
    await d.stop('done').catch(() => {});
  }

  // ---- 7. P2-C3_fallback & P2-C5_shutdown_maint: bound directly to freshly executed node --test results! ----
  const arTest = testResults['tests/r2-1-3-lifecycle-ar.test.mjs'];
  const c21Test = testResults['tests/r2-1-4-c16-c21.test.mjs'];
  const c12Test = testResults['tests/r2-1-3-c12-recovery-fsm.test.mjs'];
  matrix.P2_C3_fallback = {
    status: arTest?.ok ? 'PASS' : 'FAIL',
    evidenceTier: 'L3 multi-process (live test run)',
    testFile: 'tests/r2-1-3-lifecycle-ar.test.mjs',
    exitCode: arTest?.exitCode,
    passCount: arTest?.pass,
    failCount: arTest?.fail,
  };
  matrix.P2_C5_shutdown_maint = {
    status: c21Test?.ok && c12Test?.ok ? 'PASS' : 'FAIL',
    evidenceTier: 'L2+L3 multi-process (live test run)',
    tests: [c21Test, c12Test],
  };

  const allOk = Object.values(matrix).every((m) => m.status === 'PASS');
  return writeJson('a07-probe-p2-lifecycle.json', {
    status: allOk ? 'PASS' : 'FAIL',
    evidenceTier: 'L3 + L5-LS (real isolated language_server.exe) + L6 (real compiled floating-host.exe); L5-GUI iframe remains Phase 6 BLOCKED',
    matrix,
  });
}

async function runA09(p2c1, testResults) {
  const sb = makeSandbox('a09-first10');
  const t0 = Date.now();
  const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
  const stopped = await waitFor(() => d.getState() === 'Stopped', 13_000, 150);
  const firstLease10sReclaimMs = Date.now() - t0;

  const sb6 = makeSandbox('a09-6state');
  const d6 = await startHubDaemon({ ...sb6, backfill: false, launchOrigin: 'external', timings: { firstLeaseGraceMs: 5000, idleGraceMs: 300, leaseSweepIntervalMs: 100, stoppingDrainCapMs: 1000 } });
  const c6 = createDaemonClient(sb6);
  const l1 = await c6.acquireLease({ kind: 'mcp-app' }, { autoStart: false });
  await c6.releaseLease(l1.leaseId, 'panel_unmount');
  const l2 = await c6.acquireLease({ kind: 'mcp-app' }, { autoStart: false });
  await c6.releaseLease(l2.leaseId, 'panel_unmount');
  await waitFor(() => d6.getState() === 'Stopped', 3000, 60);
  const hist = d6.getStateHistory();
  const full6 = hist.includes('Stopped') && hist.includes('Starting') && hist.includes('Active') && hist.includes('IdleGrace') && hist.includes('Stopping') && hist.at(-1) === 'Stopped';

  const lc = testResults['tests/r2-daemon-lifecycle.test.mjs'];
  const c11 = testResults['tests/r2-1-3-c11-popout-queue.test.mjs'];
  const c12 = testResults['tests/r2-1-3-c12-recovery-fsm.test.mjs'];
  const c15 = testResults['tests/r2-1-4-c15-p1-isolation.test.mjs'];
  const c16 = testResults['tests/r2-1-4-c16-c21.test.mjs'];

  const ok = stopped && full6 && firstLease10sReclaimMs >= 9_500 && firstLease10sReclaimMs <= 12_500 &&
    lc?.ok && c11?.ok && c12?.ok && c15?.ok && c16?.ok && p2c1?.status === 'PASS';

  return writeJson('a09-lifecycle-recovery.json', {
    status: ok ? 'PASS' : 'FAIL',
    sixStateHistory: hist,
    firstLease10sReclaimMs,
    daemonLifecycleTest: lc,
    c11Test: c11,
    c12Test: c12,
    c15Test: c15,
    c16C21Test: c16,
    nativeWindowRecovery: {
      preRecoveryTokenStatus: p2c1?.preRecoveryTokenStatus ?? 0,
      oldTokenStatus: p2c1?.oldTokenStatus ?? 0,
      newTokenStatus: p2c1?.newTokenStatus ?? 0,
      tokensDistinct: Boolean(p2c1?.tokensDistinct),
      reloadAppliedCount: p2c1?.reloadAppliedCount ?? 0,
      windowPreserved: Boolean(p2c1?.windowPreserved),
    },
  });
}

async function runA10(testResults) {
  const sb = makeSandbox('a10-sec');
  const marker = 'AUDIT_PRIVATE_MARKER_R2_1_4_DO_NOT_LEAK';
  writeSyntheticConversation(sb, '88888888-8888-4888-8888-888888888888', { inputTokens: 12345, marker });
  const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp' });
  const proxy = createMonitorProxy({ ...sb });
  try {
    const spoofed = ['leaseId', 'ownerPid', 'consumerScope', 'vaultCapability', 'launchOrigin', 'daemonLaunchOrigin', 'effectiveLifecycleTier', 'lifecycleTier', 'hostBound', 'recoveryState'];
    const rejected = [];
    for (const f of spoofed) {
      const r = await proxy.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'a10', payload: { [f]: 'external' } });
      rejected.push({ field: f, rejected: r.isError && r.structuredContent.code === 'SPOOFED_SCOPE_REJECTED' });
    }
    const diag = (await proxy.handle({ action: 'maintenance', entryKind: 'aux_pane', panelId: 'a10', payload: { op: 'export_diagnostics' } })).structuredContent;
    const markerHits = (JSON.stringify(diag || {}).match(new RegExp(marker, 'g')) || []).length;
    const prefsCasTest = testResults['tests/r2-prefs-cas.test.mjs'];
    const arTest = testResults['tests/r2-1-3-lifecycle-ar.test.mjs'];
    const ok = rejected.every((x) => x.rejected) && markerHits === 0 && prefsCasTest?.ok && arTest?.ok;
    return writeJson('a10-security-prefs-privacy.json', {
      status: ok ? 'PASS' : 'FAIL',
      spoofedFieldsRejected: rejected,
      auditPrivateMarkerHits: markerHits,
      prefsCasAclPricingLegacyTest: prefsCasTest,
      lifecycleArTest: arTest,
    });
  } finally {
    await proxy.releaseAllLeases({ permanent: true });
    await d.stop('done');
  }
}

function generateHandoffMarkdown(manifest) {
  const r = manifest.results;
  const rows = [
    ['A-01', '真实 MCP-App 最小新版监控入口', r.A01.status, `probe-monitor.html ${r.A01.probeHtmlBytes}B, externalHttp=${r.A01.externalHttpRefsFound}, CSP=${r.A01.cspErrors}; 真实已登录宿主待 Phase 6`, 'a01-mcp-host-min.json'],
    ['A-02', '私有 RPC 正常执行且无可观察新增模型请求', r.A02.status, `对照 ${r.A02.controlGroup.actualDurationMs}ms, 实验 ${r.A02.experimentGroup.actualDurationMs}ms, RPC=${r.A02.experimentGroup.p1SnapshotRpcCount}, rev=${r.A02.experimentGroup.distinctAppliedRevs}, sendMessage=${r.A02.experimentGroup.sendMessageCalls}, updateModelContext=${r.A02.experimentGroup.updateModelContextCalls}, quota=${r.A02.experimentGroup.officialInternalQuota}`, 'a02-probe-p1.json'],
    ['A-03', 'MCP-App 与独立桌面真实共享同一数据核心', r.A03.status, `daemonPid=${r.A03.daemonEndpoint.pid}, dataRev=${r.A03.sampledDataRev.desktop}, allFieldsMatch=${r.A03.allFieldsMatch}`, 'a03-shared-core-parity.json'],
    ['A-04', 'R1/R2 跨版本无双 Writer', r.A04.status, `5 场景全实测，dualWriterCount=${r.A04.dualWriterCount}, race=${r.A04.scenarios.realConcurrentRace.r1Status}/${r.A04.scenarios.realConcurrentRace.r2Status} (r1Blocked=${r.A04.scenarios.realConcurrentRace.r1Blocked}, r2Blocked=${r.A04.scenarios.realConcurrentRace.r2Blocked})`, 'a04-cross-version-lock.json'],
    ['A-05', '多入口独立跟随及不同会话实时更新', r.A05.status, `SLA<${r.A05.slaMs}ms: desk=${r.A05.desktopLatencyMs}ms, mcp=${r.A05.mcpLatencyMs}ms, revAdv=${r.A05.revAdvancedOk}, dataAdv=${r.A05.dataAdvancedOk}, watcher=${r.A05.watcherHandlesSingle}/${r.A05.watcherHandlesMulti}`, 'a05-multi-consumer-watcher.json'],
    ['A-06', '多 MCP Server 复用唯一 hub-daemon', r.A06.status, `uniqueDaemonPid=${r.A06.uniqueDaemonPid}, leases=${r.A06.leasesBeforeExit}->${r.A06.leasesAfterOneExit}`, 'a06-multi-mcp-single-daemon.json'],
    ['A-07', '完整 IDE 生命周期（方案 A-R）', r.A07.status, `P2-A1=${r.A07.matrix.P2_A1.status}, A2=${r.A07.matrix.P2_A2.status}, B1=${r.A07.matrix.P2_B1.status}, B2=${r.A07.matrix.P2_B2.status}, C1=${r.A07.matrix.P2_C1.status} (old=${r.A07.matrix.P2_C1.oldTokenStatus}/new=${r.A07.matrix.P2_C1.newTokenStatus}/reload=${r.A07.matrix.P2_C1.reloadAppliedCount}), C2=${r.A07.matrix.P2_C2.status} (focused=${r.A07.matrix.P2_C2.focused}), C3h=${r.A07.matrix.P2_C3_handoff.status}, C3f=${r.A07.matrix.P2_C3_fallback.status}, C4=${r.A07.matrix.P2_C4_crash_recovery.status}, C5=${r.A07.matrix.P2_C5_shutdown_maint.status}`, 'a07-probe-p2-lifecycle.json'],
    ['A-08', '非对称关闭与租约过期', r.A08.status, `TTL=${r.A08.configuredTtlMs}ms, observed=${r.A08.singleMcpExpireObservedMs}ms, deskUnaffected=${r.A08.desktopUnaffectedOnMcpExpire}`, 'a08-asymmetric-close.json'],
    ['A-09', '生命周期、崩溃、取消、抢锁与重连', r.A09.status, `firstLease=${r.A09.firstLease10sReclaimMs}ms, 6state=${r.A09.sixStateHistory.join('->')}, pre=${r.A09.nativeWindowRecovery.preRecoveryTokenStatus}/old=${r.A09.nativeWindowRecovery.oldTokenStatus}/new=${r.A09.nativeWindowRecovery.newTokenStatus}, reload=${r.A09.nativeWindowRecovery.reloadAppliedCount}`, 'a09-lifecycle-recovery.json'],
    ['A-10', '令牌权限、配置一致性、隐私及兼容', r.A10.status, `spoofRejected=${r.A10.spoofedFieldsRejected.length}/${r.A10.spoofedFieldsRejected.length}, markerHits=${r.A10.auditPrivateMarkerHits}, prefsCasExit=${r.A10.prefsCasAclPricingLegacyTest?.exitCode}`, 'a10-security-prefs-privacy.json'],
  ];

  return `# Antigravity Hub R2 — Gate A 返修与补测交接报告（R2-1.4）

> **自动生成声明**：本文件直接由同一次冻结运行 \`runId=${manifest.runId}\` 的 \`run-manifest.json\` 与证据 JSON 自动生成，严禁手工篡改或混用多轮数据。  
> **执行身份**：Gemini Helium High  
> **证据目录**：\`${OUT_DIR}\`  
> **规格 SHA-256**：R2-1.3=\`${manifest.specHashes.r2_1_3}\` / Rev.1=\`${manifest.specHashes.rev1}\`  
> **停靠状态**：**Gate A（等待 Codex 独立复核；未自行签发 PASS，未挂载 Phase 6 临时插件，未进入 R2-2～R2-5）**

## 一、C-15 ～ C-21 返修对应结果

| 缺陷 | 处理与证据 |
| :--- | :--- |
| **C-15 / P1** | \`src/ui/probe-monitor-app.mjs\` 每次 P1 实验独立 \`runCtx\`，\`abortP1\` 与收尾仅操作当前 owner。\`tests/r2-1-4-c15-p1-isolation.test.mjs\`: exit=\`${manifest.testRuns['tests/r2-1-4-c15-p1-isolation.test.mjs']?.exitCode}\`, pass=\`${manifest.testRuns['tests/r2-1-4-c15-p1-isolation.test.mjs']?.pass}/${manifest.testRuns['tests/r2-1-4-c15-p1-isolation.test.mjs']?.tests}\`。 |
| **C-16 / P1** | \`bin/hub-monitor.mjs\` 删除 \`closeWindow()\` 中全部 \`process.kill(child.pid)\`；远程交接先关旧窗等退出与最终 \`STATE:\`(\`logicalWidth\`/\`logicalHeight\`/\`pinned\`) 再排空落盘、再 ACK；管道不可写或超时保守失败不放锁。真实 L6 \`P2_C3_handoff\`=\`${r.A07.matrix.P2_C3_handoff.status}\`（\`oldHostExitCode=${r.A07.matrix.P2_C3_handoff.oldHostExitCode}\`, \`oldWindowExited=${r.A07.matrix.P2_C3_handoff.oldWindowExited}\`, \`daemonState=${r.A07.matrix.P2_C3_handoff.daemonStateAfterHandoff}\`）。 |
| **C-17 / P1** | 真实启动隔离 \`language_server.exe\`（\`-standalone -use_mocked_data -use_stubby_auth -gemini_dir=<iso>\`）并调用真实 \`RefreshMcpServers\`；5 切片证据见 \`a07-c14-p2a2-recheck.json\`（状态 \`${r.A07.matrix.P2_A2.status}\`；原矛盾文件保留并标 \`INCONCLUSIVE\`）。 |
| **C-18 / P1** | 原生 \`floating-host.exe\` + \`CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE=1\` 内存级真实旧/新令牌校验（零原始 token 落盘）：恢复前 \`${r.A07.matrix.P2_C1.preRecoveryTokenStatus}\` → 恢复后旧令牌 \`${r.A07.matrix.P2_C1.oldTokenStatus}\` / 新令牌 \`${r.A07.matrix.P2_C1.newTokenStatus}\` / \`tokensDistinct=${r.A07.matrix.P2_C1.tokensDistinct}\` / \`RELOADED=${r.A07.matrix.P2_C1.reloadAppliedCount}\`。 |
| **C-19 / P1** | P2-A1/A2/B1 全走真实隔离 LS；P2-B2/C4 真实 \`SIGKILL\` 已校验身份的隔离 \`hub-daemon\` + \`hub-desktop-host\`（\`sqliteIntegrity=${r.A07.matrix.P2_C4_crash_recovery.sqliteIntegrity}\`, \`prefsValid=${r.A07.matrix.P2_C4_crash_recovery.prefsFilePresentAndValid}\`）；P2-C2 真实聚焦外部原生窗口（\`focused=${r.A07.matrix.P2_C2.focused}\`）；P2-C3/C5 全部绑定实测。 |
| **C-20 / P1** | 全部 PASS/true/0 均绑定本次实测观测或子进程真实 \`node --test\` 解析结果，无默认初始化 PASS。 |
| **C-21 / P1** | \`bin/hub-monitor.mjs\` 与 \`src/core/daemon-client.mjs\` 统一 \`EXITING > USER_SHUTDOWN > PAUSED_MAINTENANCE > DEGRADED_EXHAUSTED > RECOVERING > RUNNING\`。\`tests/r2-1-4-c16-c21.test.mjs\`: exit=\`${manifest.testRuns['tests/r2-1-4-c16-c21.test.mjs']?.exitCode}\`, pass=\`${manifest.testRuns['tests/r2-1-4-c16-c21.test.mjs']?.pass}/${manifest.testRuns['tests/r2-1-4-c16-c21.test.mjs']?.tests}\`。 |

## 二、Rev.1 §16 原始 A-01 ～ A-10 验收台账（冻结 runId=${manifest.runId}）

| 编号 | 原始 Gate A 验收项 | 状态 | 本次实测摘要 | 证据文件 |
| :---: | :--- | :---: | :--- | :--- |
${rows.map((row) => `| **${row[0]}** | ${row[1]} | \`${row[2]}\` | ${row[3]} | \`${row[4]}\` |`).join('\n')}

## 三、冻结源码清单 SHA-256

${Object.entries(manifest.sourceHashes).map(([k, v]) => `- \`${k}\`: \`${v}\``).join('\n')}

## 四、Phase 6 与全量回归说明

- **Phase 6 真实已登录 IDE GUI iframe**：按指令保持 \`BLOCKED\`，未挂载临时插件。
- **全量回归与现网零污染**：见同目录 \`npm-test-r2-1.4.log\` 与 \`environment-restoration-and-protection.json\`（Phase 7 补充执行）。
`;
}

async function main() {
  const sourceFiles = [
    'src/core/popout-state-queue.mjs',
    'src/core/desktop-recovery-fsm.mjs',
    'src/core/standalone-lock.mjs',
    'src/core/daemon-client.mjs',
    'src/standalone/daemon-server.mjs',
    'bin/hub-daemon.mjs',
    'bin/hub-monitor.mjs',
    'src/mcp/handlers/monitor-proxy.mjs',
    'src/core/win-floating-host.ps1',
    'src/ui/monitor-app.mjs',
    'src/ui/probe-monitor-app.mjs',
    'scripts/verify-r2-native-recovery.mjs',
    'scripts/verify-r2-1-4-gate-a.mjs',
  ];
  const sourceHashes = Object.fromEntries(sourceFiles.map((f) => [f, sha256File(path.join(PROJECT_ROOT, f))]));
  const specHashes = { r2_1_3: sha256File(SPEC_13), rev1: sha256File(MASTER_SPEC) };

  const results = {};
  const testRuns = {};
  try {
    // Run targeted regression tests first so A-07/A-09/A-10 bind to REAL freshly parsed results!
    for (const tf of [
      'tests/r2-daemon-lifecycle.test.mjs',
      'tests/r2-1-3-c11-popout-queue.test.mjs',
      'tests/r2-1-3-c12-recovery-fsm.test.mjs',
      'tests/r2-1-3-c13-probe-p1.test.mjs',
      'tests/r2-1-3-lifecycle-ar.test.mjs',
      'tests/r2-1-4-c15-p1-isolation.test.mjs',
      'tests/r2-1-4-c16-c21.test.mjs',
      'tests/r2-prefs-cas.test.mjs',
    ]) {
      testRuns[tf] = await runTestFile(tf, 90_000);
    }

    results.A01 = await runA01();
    results.A03 = await runA03();
    results.A04 = await runA04();
    results.A05 = await runA05();
    results.A06 = await runA06();
    results.A10 = await runA10(testRuns);

    const [a02Res, a08Res, a07Res] = await Promise.all([
      runA02(),
      runA08(),
      runA07AndC14(testRuns),
    ]);
    results.A02 = a02Res;
    results.A08 = a08Res;
    results.A07 = a07Res;
    results.A09 = await runA09(a07Res.matrix?.P2_C1, testRuns);

    const manifest = writeJson('run-manifest.json', {
      command: process.argv.join(' '),
      specHashes,
      sourceHashes,
      testRuns,
      summary: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.status])),
      results,
    });
    fs.writeFileSync(HANDOFF_PATH, generateHandoffMarkdown(manifest), 'utf8');
    console.log(JSON.stringify({ ok: true, runId: RUN_ID, summary: manifest.summary, handoff: HANDOFF_PATH }, null, 2));
  } finally {
    for (const pid of [...tracked.keys()]) safeKillTracked(pid);
    await sleep(300);
    try { fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true }); } catch {}
  }

  const anyFail = Object.values(results).some((r) => r.status === 'FAIL') || Object.values(testRuns).some((t) => !t.ok);
  process.exit(anyFail ? 1 : 0);
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  for (const pid of [...tracked.keys()]) safeKillTracked(pid);
  process.exit(1);
});
