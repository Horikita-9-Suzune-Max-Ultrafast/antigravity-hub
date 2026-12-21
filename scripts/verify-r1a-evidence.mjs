#!/usr/bin/env node
/**
 * Comprehensive R1-A empirical verification & evidence generator (G-01 through G-08).
 * Operates strictly in isolated directories under D:\temp\hub-r1-test\
 * NEVER touches live plugins, user data, Antigravity logs, or historical p1/ package.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const TEST_ROOT = 'D:\\temp\\hub-r1-test';
const OUT_ROOT = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-independent-r1\\r1-a';
const STAGE_DIR = path.join(OUT_ROOT, 'AntigravityHub-Monitor-r1a');
const ZIP_PATH = path.join(OUT_ROOT, 'AntigravityHub-Monitor-r1a-win-x64.zip');
const EVIDENCE_DIR = path.join(OUT_ROOT, 'evidence');

function resetDir(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(full, base));
    else out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
  }
  return out;
}

function writeJson(name, data) {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE_DIR, name), JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function writeTranscript(appDir, convId, lines, mtimeMs = null) {
  const logDir = path.join(appDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const tPath = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(tPath, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n', 'utf8');
  if (mtimeMs != null) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(tPath, dt, dt);
  }
  return tPath;
}

function encodeVarint(val) {
  let v = BigInt(val);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}
function encodeFieldVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((BigInt(fieldNum) << 3n) | 0n), encodeVarint(val)]);
}
function encodeFieldBytes(fieldNum, buf) {
  return Buffer.concat([encodeVarint((BigInt(fieldNum) << 3n) | 2n), encodeVarint(buf.length), buf]);
}
function encodeTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.round((ms - sec * 1000) * 1_000_000);
  return Buffer.concat([encodeFieldVarint(1, sec), encodeFieldVarint(2, nanos)]);
}
function encodeMetadataBlob({ createdAtMs, firstTokenAtMs, completedAtMs, thinkTok, contentTok }) {
  const parts = [encodeFieldBytes(1, encodeTimestamp(createdAtMs))];
  if (firstTokenAtMs != null) parts.push(encodeFieldBytes(6, encodeTimestamp(firstTokenAtMs)));
  if (completedAtMs != null) parts.push(encodeFieldBytes(7, encodeTimestamp(completedAtMs)));
  if (thinkTok != null && contentTok != null) {
    const usage = Buffer.concat([
      encodeFieldVarint(3, thinkTok + contentTok),
      encodeFieldVarint(9, thinkTok),
      encodeFieldVarint(10, contentTok),
    ]);
    parts.push(encodeFieldBytes(9, usage));
  }
  return Buffer.concat(parts);
}

async function runG01CleanDeployAndStdio() {
  const repoCopy = path.join(TEST_ROOT, 'repo-copy');
  const pluginClean = path.join(TEST_ROOT, 'plugin-clean');
  const dataIso = path.join(TEST_ROOT, 'g01-data');
  resetDir(repoCopy);
  resetDir(pluginClean);
  resetDir(dataIso);

  // Copy repo tree excluding node_modules/.git/dist
  fs.cpSync(REPO_ROOT, repoCopy, {
    recursive: true,
    filter: (src) => !/(^|[\\/])(node_modules|\.git)([\\/]|$)/.test(src),
  });
  // Symlink/junction node_modules for esbuild build step ONLY inside repo-copy (deploy output stays zero node_modules!)
  const repoNm = path.join(REPO_ROOT, 'node_modules');
  const copyNm = path.join(repoCopy, 'node_modules');
  if (fs.existsSync(repoNm)) {
    fs.symlinkSync(repoNm, copyNm, 'junction');
  }

  const deployRes = spawnSync(
    process.execPath,
    ['--no-warnings', 'scripts/deploy.mjs', '--target', pluginClean],
    { cwd: repoCopy, encoding: 'utf8', windowsHide: true, timeout: 60000 }
  );
  if (deployRes.status !== 0) {
    throw new Error(`Clean deploy failed: ${deployRes.stderr || deployRes.stdout}`);
  }

  const pluginHasNm = fs.existsSync(path.join(pluginClean, 'node_modules'));
  const serverMjs = path.join(pluginClean, 'src', 'mcp', 'server.mjs');
  const importRes = spawnSync(
    process.execPath,
    ['--no-warnings', '--input-type=module', '-e', `import { SERVER_INFO, TOOL_DEFINITIONS } from '${pathToFileURL(serverMjs).href}'; console.log(JSON.stringify({ ok: true, serverInfo: SERVER_INFO, toolCount: TOOL_DEFINITIONS.length }));`],
    { cwd: pluginClean, encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  if (importRes.status !== 0) {
    throw new Error(`Clean plugin import failed: ${importRes.stderr || importRes.stdout}`);
  }

  // Real stdio JSON-RPC initialize + tools/list from isolated plugin-clean cwd (no adjacent repo!)
  const rpcOut = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--no-warnings', serverMjs], {
      cwd: pluginClean,
      env: { ...process.env, CONTEXT_CACHE_DATA_DIR: dataIso, CONTEXT_CACHE_DISABLE_AUTOSTART: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buf = '';
    const responses = [];
    p.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          responses.push(JSON.parse(l));
        } catch {
          // ignore
        }
      }
      if (responses.length >= 2) {
        p.stdin.end();
      }
    });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, responses }));
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    setTimeout(() => {
      p.kill();
      resolve({ code: -1, responses, timedOut: true });
    }, 8000).unref();
  });

  const toolsListResp = rpcOut.responses.find((r) => r.id === 2);
  const toolsCount = toolsListResp?.result?.tools?.length || 0;

  // Test both startup orders using isolated lock
  const lockMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'core', 'standalone-lock.mjs')).href);
  const cfgMod = await import(pathToFileURL(path.join(pluginClean, 'src', 'mcp', 'handlers', 'config.mjs')).href);
  // Order 1: standalone first -> legacy open_popout refuses double window
  const l1 = lockMod.acquireSingleInstanceLock({ dataDir: dataIso });
  let legacyLaunchAttempts = 0;
  const fakePop = { getStatus: () => ({ running: false }), launchWindow: async () => { legacyLaunchAttempts++; return { launched: true }; }, stop: async () => ({}) };
  const openRes = await cfgMod.handleConfigManage(
    { action: 'open_popout' },
    { options: { dataDir: dataIso }, popout: fakePop, invalidateActiveConvCache: () => {}, clearUiHtmlCache: () => {} }
  );
  const order1Ok = l1.acquired && legacyLaunchAttempts === 0 && openRes.structuredContent.popoutStatus.managedBy === 'standalone';
  l1.release();

  // Order 2: legacy first (no lock) -> standalone acquires cleanly
  const openRes2 = await cfgMod.handleConfigManage(
    { action: 'open_popout' },
    { options: { dataDir: dataIso }, popout: fakePop, invalidateActiveConvCache: () => {}, clearUiHtmlCache: () => {} }
  );
  const l2 = lockMod.acquireSingleInstanceLock({ dataDir: dataIso });
  const order2Ok = legacyLaunchAttempts === 1 && openRes2.structuredContent.popoutStatus.launched === true && l2.acquired === true;
  l2.release();

  const report = {
    gate: 'G-01',
    status: !pluginHasNm && toolsCount > 0 && order1Ok && order2Ok ? 'EXECUTED-PASS' : 'FAILED',
    deployExitCode: deployRes.status,
    deploySummary: deployRes.stdout.trim(),
    pluginHasNodeModules: pluginHasNm,
    importCheck: JSON.parse(importRes.stdout.trim()),
    stdioToolsListCount: toolsCount,
    startupOrder1_standaloneFirst_legacyRefusesDoubleOpen: order1Ok,
    startupOrder2_legacyFirst_standaloneAcquires: order2Ok,
  };
  writeJson('g01-clean-deploy-and-mutex.json', report);
  return report;
}

async function runG02ScaleReport() {
  const dataDir = path.join(TEST_ROOT, 'g02-data');
  const appDir = path.join(TEST_ROOT, 'g02-app');
  resetDir(dataDir);
  resetDir(appDir);

  const now = Date.now();
  const makeUuid = (i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
  for (let i = 1; i <= 460; i++) {
    const ts = now - i * 60_000;
    writeTranscript(
      appDir,
      makeUuid(i),
      [
        { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(ts).toISOString(), input_tokens: 110, cache_read_tokens: 100, output_tokens: 20 },
        { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(ts + 5000).toISOString(), input_tokens: 50, cache_read_tokens: 200, output_tokens: 30 },
      ],
      ts
    );
  }

  const tpMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'core', 'transcript-parser.mjs')).href);
  const svcMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'standalone', 'monitor-service.mjs')).href);
  const t0 = performance.now();
  const all = tpMod.discoverAllConversations({ appDataDir: appDir, force: true });
  const discoverMs = Number((performance.now() - t0).toFixed(2));

  const svc = svcMod.createMonitorService({ dataDir, appDataDir: appDir });
  for (const s of all) svc.syncConversation(s.conversationId, { includeSubagents: false, knownSession: s });
  const p1 = await svc.getHistory({ limit: 30, offset: 0 });
  const p16 = await svc.getHistory({ limit: 30, offset: 450 });
  const id420 = makeUuid(420);
  const t420 = path.join(appDir, 'brain', id420, '.system_generated', 'logs', 'transcript.jsonl');
  fs.appendFileSync(
    t420,
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(now + 1000).toISOString(), input_tokens: 88, cache_read_tokens: 500, output_tokens: 40 }) + '\n',
    'utf8'
  );
  const dtNow = new Date(now + 2000);
  fs.utimesSync(t420, dtNow, dtNow);
  await svc.getSnapshot();
  const an420 = await svc.getAnalysis({ conversationId: id420 });
  svc.stop();

  const report = {
    gate: 'G-02',
    status: all.length === 460 && p1.total === 460 && p1.hasMore && !p16.hasMore && an420.steps.length === 3 ? 'EXECUTED-PASS' : 'FAILED',
    discoveredCount: all.length,
    discoverElapsedMs: discoverMs,
    page1Count: p1.sessions.length,
    page1HasMore: p1.hasMore,
    lastPageCount: p16.sessions.length,
    lastPageHasMore: p16.hasMore,
    summaryBentoRequests: p1.summaryBento.requestCount,
    resurrectedSessionId: id420,
    resurrectedStepCount: an420.steps.length,
  };
  writeJson('g02-scale-460-and-resurrection.json', report);
  return report;
}

async function runG04IncrementalQuant() {
  const dataDir = path.join(TEST_ROOT, 'g04-data');
  const appDir = path.join(TEST_ROOT, 'g04-app');
  resetDir(dataDir);
  resetDir(appDir);

  const convId = 'big-5mb-conv';
  const baseTs = Date.parse('2026-12-21T09:00:00Z');
  const pad = 'A'.repeat(28_000); // > 5.6 MB across 205 steps
  const lines = [];
  for (let i = 1; i <= 205; i++) {
    lines.push({
      step_index: i * 2,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-helium',
      created_at: new Date(baseTs + i * 2000).toISOString(),
      input_tokens: 100 + i,
      cache_read_tokens: 10_000 + i * 10,
      output_tokens: 50,
      content: pad,
    });
  }
  const tPath = writeTranscript(appDir, convId, lines);
  const fileSizeBytes = fs.statSync(tPath).size;

  // Create native DB with step 2 initially missing timing
  const convDbDir = path.join(appDir, 'conversations');
  fs.mkdirSync(convDbDir, { recursive: true });
  const dbPath = path.join(convDbDir, `${convId}.db`);
  const ndb = new DatabaseSync(dbPath);
  ndb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
  ndb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(410, null);
  ndb.close();

  const svcMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'standalone', 'monitor-service.mjs')).href);
  const svc = svcMod.createMonitorService({ dataDir, appDataDir: appDir });
  svc.syncConversation(convId);
  const initialMetrics = svc.getLastSyncMetrics();

  // Append 1 new request line
  const extraLine =
    JSON.stringify({
      step_index: 420,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-helium',
      created_at: new Date(baseTs + 900_000).toISOString(),
      input_tokens: 333,
      cache_read_tokens: 20_000,
      output_tokens: 77,
    }) + '\n';
  fs.appendFileSync(tPath, extraLine, 'utf8');
  const dt1 = new Date(Date.now() + 2000);
  fs.utimesSync(tPath, dt1, dt1);
  svc.syncConversation(convId);
  const appendMetrics = svc.getLastSyncMetrics();

  // Now update ONLY native DB timing for step 410 (transcript unchanged!)
  const ndb2 = new DatabaseSync(dbPath);
  ndb2.prepare('UPDATE steps SET metadata = ? WHERE idx = 410').run(
    encodeMetadataBlob({
      createdAtMs: baseTs + 410_000,
      firstTokenAtMs: baseTs + 410_300,
      completedAtMs: baseTs + 411_300,
      thinkTok: 15,
      contentTok: 35,
    })
  );
  ndb2.close();
  const dt2 = new Date(Date.now() + 4000);
  fs.utimesSync(dbPath, dt2, dt2);
  svc.syncConversation(convId);
  const nativePatchMetrics = svc.getLastSyncMetrics();

  svc.stop();

  const report = {
    gate: 'G-04',
    status:
      fileSizeBytes > 5_000_000 &&
      appendMetrics.mode === 'incremental' &&
      appendMetrics.readBytes < 2048 &&
      appendMetrics.writtenRequestRows <= 2 &&
      nativePatchMetrics.mode === 'native_patch' &&
      nativePatchMetrics.transcriptReadBytes === 0
        ? 'EXECUTED-PASS'
        : 'FAILED',
    fileSizeBytes,
    initialSync: initialMetrics,
    singleStepAppend: appendMetrics,
    nativeOnlyPatch: nativePatchMetrics,
  };
  writeJson('g04-incremental-quant.json', report);
  return report;
}

async function runG05PrivacyAndHttpAudit() {
  const dataDir = path.join(TEST_ROOT, 'g05-data');
  const appDir = path.join(TEST_ROOT, 'g05-app');
  const cfgDir = path.join(TEST_ROOT, 'g05-cfg');
  resetDir(dataDir);
  resetDir(appDir);
  resetDir(cfgDir);

  const MARKER = 'AUDIT_PRIVATE_MARKER';
  const SECRET_PATH = 'C:\\Users\\SecretUser\\client-alpha\\secret.env';
  const convId = 'priv-audit-conv';
  const annDir = path.join(appDir, 'annotations');
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(path.join(annDir, `${convId}.pbtxt`), `title: "Audit ${MARKER} ${SECRET_PATH}"\n`, 'utf8');
  writeTranscript(appDir, convId, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-helium',
      created_at: new Date().toISOString(),
      input_tokens: 100,
      cache_read_tokens: 50,
      output_tokens: 20,
      tool_calls: [
        { name: 'run_command', args: { CommandLine: `echo ${MARKER}`, toolSummary: `cmd ${MARKER}` } },
        { name: 'read_file', args: { Path: SECRET_PATH } },
      ],
    },
    { step_index: 2, type: 'TOOL_RESULT', source: 'command', content: MARKER },
    { step_index: 3, type: 'TOOL_RESULT', source: 'file', content: SECRET_PATH },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-helium',
      created_at: new Date(Date.now() + 2000).toISOString(),
      input_tokens: 200,
      cache_read_tokens: 100,
      output_tokens: 30,
    },
  ]);

  // Run packaged candidate CLI --headless --once
  const cliPath = path.join(STAGE_DIR, 'bin', 'hub-monitor.mjs');
  const onceRes = spawnSync(
    process.execPath,
    ['--no-warnings', cliPath, '--data-dir', dataDir, '--app-data-dir', appDir, '--config-dir', cfgDir, '--headless', '--once'],
    { cwd: STAGE_DIR, encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  if (onceRes.status !== 0) {
    throw new Error(`Candidate headless once failed: ${onceRes.stderr || onceRes.stdout}`);
  }

  // Scan DB + WAL + stdout
  const dbFile = path.join(dataDir, 'monitor', 'monitor-cache.sqlite');
  const hits = {};
  for (const [label, buf] of [
    ['monitor-cache.sqlite', fs.readFileSync(dbFile)],
    ['monitor-cache.sqlite-wal', fs.existsSync(`${dbFile}-wal`) ? fs.readFileSync(`${dbFile}-wal`) : Buffer.alloc(0)],
    ['headless-stdout', Buffer.from(onceRes.stdout || '')],
  ]) {
    hits[label] = {
      marker: buf.includes(Buffer.from(MARKER)) ? 1 : 0,
      secretUser: buf.includes(Buffer.from('SecretUser')) ? 1 : 0,
      secretEnv: buf.includes(Buffer.from('secret.env')) ? 1 : 0,
    };
  }

  const totalHits = Object.values(hits).reduce((s, x) => s + x.marker + x.secretUser + x.secretEnv, 0);

  // Also test Chinese + spaces path headless launch
  const spacedDir = path.join(TEST_ROOT, '中文 空格 数据目录');
  resetDir(spacedDir);
  const spacedRes = spawnSync(
    process.execPath,
    ['--no-warnings', cliPath, '--data-dir', spacedDir, '--app-data-dir', appDir, '--config-dir', cfgDir, '--headless', '--once'],
    { cwd: STAGE_DIR, encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );

  // Real HTTP server auth checks via PopoutServerManager on 127.0.0.1 (403 no token, 403 forbidden tool, 200 authorized history, clean export_diagnostics)
  const popMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'core', 'popout-server.mjs')).href);
  const svcMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'standalone', 'monitor-service.mjs')).href);
  const apiMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'standalone', 'http-api.mjs')).href);
  const growthMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'standalone', 'growth-analyzer.mjs')).href);
  const svcHttp = svcMod.createMonitorService({ dataDir, appDataDir: appDir, configDir: cfgDir, growthAnalyzer: growthMod.analyzeGrowthBatch });
  const popMgr = new popMod.PopoutServerManager({
    getHtml: () => '<html></html>',
    handleAppTool: apiMod.createStandaloneToolHandler(svcHttp),
    dataDir,
    cspHeader: apiMod.STANDALONE_OFFLINE_CSP,
  });
  let httpChecks = {};
  try {
    const st = await popMgr.start();
    const token = popMgr.token;
    const noTok = await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'monitor_get_history', arguments: {} }),
    });
    const forb = await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cc-token': token },
      body: JSON.stringify({ name: 'app_review_manage', arguments: {} }),
    });
    const hist = await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cc-token': token },
      body: JSON.stringify({ name: 'monitor_get_history', arguments: {} }),
    });
    const diagResp = await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cc-token': token },
      body: JSON.stringify({ name: 'monitor_maintenance', arguments: { action: 'export_diagnostics' } }),
    });
    const diagText = await diagResp.text();
    const diagClean = !diagText.includes(MARKER) && !diagText.includes('SecretUser') && !diagText.includes('secret.env');
    httpChecks = {
      port: st.port,
      noTokenStatus: noTok.status,
      forbiddenToolStatus: forb.status,
      authorizedHistoryStatus: hist.status,
      exportDiagnosticsStatus: diagResp.status,
      exportDiagnosticsClean: diagClean,
    };
  } finally {
    await popMgr.stop({ userClosed: true });
    svcHttp.stop();
  }

  const report = {
    gate: 'G-05',
    status:
      totalHits === 0 &&
      spacedRes.status === 0 &&
      httpChecks.noTokenStatus === 403 &&
      httpChecks.forbiddenToolStatus === 403 &&
      httpChecks.authorizedHistoryStatus === 200 &&
      httpChecks.exportDiagnosticsClean === true
        ? 'EXECUTED-PASS'
        : 'FAILED',
    totalSensitiveHits: totalHits,
    mediaScan: hits,
    spacedChinesePathExitCode: spacedRes.status,
    spacedChinesePathOutput: JSON.parse(spacedRes.stdout.trim() || '{}'),
    httpChecks,
  };
  writeJson('g05-privacy-and-http.json', report);
  return report;
}

async function runG06RollbackDrill() {
  const drillRoot = path.join(TEST_ROOT, 'rollback-drill');
  const backupDir = path.join(drillRoot, 'backup');
  const restoreDir = path.join(drillRoot, 'restored');
  const drillData = path.join(drillRoot, 'data');
  resetDir(drillRoot);
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(restoreDir, { recursive: true });
  fs.mkdirSync(drillData, { recursive: true });

  // Backup staged candidate files + hash
  const appBak = path.join(backupDir, 'app');
  fs.cpSync(STAGE_DIR, appBak, { recursive: true });
  const bakHashBefore = sha256File(path.join(appBak, 'bin', 'hub-monitor.mjs'));

  // Extract ZIP to isolated restore dir
  spawnSync(
    'pwsh',
    ['-NoProfile', '-Command', `Expand-Archive -Path '${ZIP_PATH}' -DestinationPath '${restoreDir}' -Force`],
    { encoding: 'utf8', windowsHide: true }
  );

  // Verify ZIP vs staged directory byte-for-byte parity
  const stageFiles = listFiles(STAGE_DIR);
  const restoredFiles = listFiles(restoreDir);
  const stageMap = new Map(stageFiles.map((f) => [f.rel, sha256File(f.full)]));
  const restoredMap = new Map(restoredFiles.map((f) => [f.rel, sha256File(f.full)]));
  const mismatches = [];
  for (const [rel, h] of stageMap.entries()) {
    if (restoredMap.get(rel) !== h) mismatches.push(rel);
  }
  const extraFiles = [...restoredMap.keys()].filter((rel) => !stageMap.has(rel));

  // Run headless smoke check from restored dir
  const smoke = spawnSync(
    process.execPath,
    ['--no-warnings', path.join(restoreDir, 'bin', 'hub-monitor.mjs'), '--data-dir', drillData, '--headless', '--once'],
    { cwd: restoreDir, encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );

  const report = {
    gate: 'G-06-ROLLBACK-AND-G08-PARITY',
    status: mismatches.length === 0 && extraFiles.length === 0 && smoke.status === 0 ? 'EXECUTED-PASS' : 'FAILED',
    backupEntryHash: bakHashBefore,
    stagedFileCount: stageFiles.length,
    zipExtractedFileCount: restoredFiles.length,
    byteMismatches: mismatches,
    extraFiles,
    restoredSmokeExitCode: smoke.status,
    restoredSmokeOk: smoke.status === 0,
  };
  writeJson('g06-rollback-drill-and-zip-parity.json', report);
  return report;
}

async function runWave2FromCandidate() {
  const WAVE2_IDS = [
    '08ab7b3b-af9a-4390-8893-a564e4285563',
    '80d765da-c437-4ea7-aa33-c2d396d302e3',
    '48b2617f-2cde-4f72-acda-4269d19b2247',
    '3c2dec9d-bb88-410e-a9bb-b16692ab0f6c',
    '07488cc5-7e0a-458a-8a11-da7d449e976e',
  ];
  const pathsMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'core', 'paths.mjs')).href);
  const allPresent = WAVE2_IDS.every((id) => Boolean(pathsMod.findTranscriptPath(id)));
  if (!allPresent) {
    const r = { gate: 'G-03-WAVE2', status: 'UNVERIFIED', reason: 'Wave 2 transcripts not present locally' };
    writeJson('g03-wave2-reconciliation.json', r);
    return r;
  }

  const dataDir = path.join(TEST_ROOT, 'w2-data');
  resetDir(dataDir);
  const svcMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'standalone', 'monitor-service.mjs')).href);
  const growthMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'standalone', 'growth-analyzer.mjs')).href);
  const hndMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'standalone', 'handoff-reader.mjs')).href);
  const syncMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'core', 'telemetry', 'sync-engine.mjs')).href);
  const svc = svcMod.createMonitorService({
    dataDir,
    growthAnalyzer: growthMod.analyzeGrowthBatch,
    handoffReader: hndMod.readHandoffContext,
    cacheDiagnosticsFn: syncMod.evaluateCacheDiagnostics,
  });

  let reqs = 0;
  let cacheRead = 0;
  let input = 0;
  let output = 0;
  let midZero = 0;
  for (const id of WAVE2_IDS) {
    svc.syncConversation(id, { force: true });
    const an = await svc.getAnalysis({ conversationId: id });
    reqs += an.steps.length;
    for (const s of an.steps) {
      cacheRead += s.cacheReadTokens ?? 0;
      input += s.inputTokens ?? 0;
      output += s.outputTokens ?? 0;
      if (s.isZeroHit) midZero++;
    }
  }
  const an3c = await svc.getAnalysis({ conversationId: '3c2dec9d-bb88-410e-a9bb-b16692ab0f6c' });
  const top4 = an3c.uncachedTop.slice(0, 4).map((r) => r.stepIndex);
  svc.stop();

  const report = {
    gate: 'G-03-WAVE2',
    status:
      reqs === 268 &&
      cacheRead === 47_741_828 &&
      input === 3_683_958 &&
      output === 530_690 &&
      midZero === 7 &&
      JSON.stringify(top4) === JSON.stringify([290, 248, 214, 160])
        ? 'EXECUTED-PASS'
        : 'FAILED',
    requests: reqs,
    cacheReadTokens: cacheRead,
    inputTokens: input,
    outputTokens: output,
    midZeroHitCount: midZero,
    top4Uncached3c2dec9d: top4,
  };
  writeJson('g03-wave2-reconciliation.json', report);
  return report;
}

async function main() {
  const results = {
    g01: await runG01CleanDeployAndStdio(),
    g02: await runG02ScaleReport(),
    g03: await runWave2FromCandidate(),
    g04: await runG04IncrementalQuant(),
    g05: await runG05PrivacyAndHttpAudit(),
    g06_g08: await runG06RollbackDrill(),
  };
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
