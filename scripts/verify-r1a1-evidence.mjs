#!/usr/bin/env node
/**
 * Comprehensive R1-A.1 empirical verification & evidence generator (G-01 through G-08).
 * Operates strictly in fresh isolated directories under D:\temp\hub-r1a1-verify-<ts>\
 * NEVER touches live plugins, user data, Antigravity logs, r1-a/, p1/, v1.0, or v1.0.1.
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

const RUN_STAMP = Date.now();
const TEST_ROOT = `D:\\temp\\hub-r1a1-verify-${RUN_STAMP}`;
const OUT_ROOT = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-independent-r1\\r1-a.1';
const STAGE_DIR = path.join(OUT_ROOT, 'AntigravityHub-Monitor-r1a1');
const ZIP_PATH = path.join(OUT_ROOT, 'AntigravityHub-Monitor-r1a1-win-x64.zip');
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

function withTranscriptIoMeter(fn) {
  const origOpen = fs.openSync;
  const origRead = fs.readSync;
  const origClose = fs.closeSync;
  const trackedFds = new Set();
  let bytesRead = 0;
  let openCount = 0;

  fs.openSync = function patchedOpen(p, ...args) {
    const fd = origOpen.call(fs, p, ...args);
    if (String(p).endsWith('transcript.jsonl')) {
      trackedFds.add(fd);
      openCount++;
    }
    return fd;
  };
  fs.closeSync = function patchedClose(fd) {
    trackedFds.delete(fd);
    return origClose.call(fs, fd);
  };
  fs.readSync = function patchedRead(fd, ...args) {
    const n = origRead.call(fs, fd, ...args);
    if (trackedFds.has(fd) && n > 0) bytesRead += n;
    return n;
  };

  return Promise.resolve()
    .then(() =>
      fn({
        reset: () => {
          bytesRead = 0;
          openCount = 0;
        },
        get: () => ({ bytesRead, openCount }),
      })
    )
    .finally(() => {
      fs.openSync = origOpen;
      fs.readSync = origRead;
      fs.closeSync = origClose;
    });
}

async function runG01CleanDeployAndMutex() {
  const repoCopy = path.join(TEST_ROOT, 'repo-copy');
  const pluginClean = path.join(TEST_ROOT, 'plugin-clean');
  const dataIso = path.join(TEST_ROOT, 'g01-data');
  resetDir(repoCopy);
  resetDir(pluginClean);
  resetDir(dataIso);

  fs.cpSync(REPO_ROOT, repoCopy, {
    recursive: true,
    filter: (src) => !/(^|[\\/])(node_modules|\.git)([\\/]|$)/.test(src),
  });
  const repoNm = path.join(REPO_ROOT, 'node_modules');
  const copyNm = path.join(repoCopy, 'node_modules');
  if (fs.existsSync(repoNm)) fs.symlinkSync(repoNm, copyNm, 'junction');

  const deployRes = spawnSync(
    process.execPath,
    ['--no-warnings', 'scripts/deploy.mjs', '--target', pluginClean],
    { cwd: repoCopy, encoding: 'utf8', windowsHide: true, timeout: 60000 }
  );
  if (deployRes.status !== 0) throw new Error(`Clean deploy failed: ${deployRes.stderr || deployRes.stdout}`);

  const pluginHasNm = fs.existsSync(path.join(pluginClean, 'node_modules'));
  const serverMjs = path.join(pluginClean, 'src', 'mcp', 'server.mjs');
  const importRes = spawnSync(
    process.execPath,
    ['--no-warnings', '--input-type=module', '-e', `import { SERVER_INFO, TOOL_DEFINITIONS } from '${pathToFileURL(serverMjs).href}'; console.log(JSON.stringify({ ok: true, serverInfo: SERVER_INFO, toolCount: TOOL_DEFINITIONS.length }));`],
    { cwd: pluginClean, encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  if (importRes.status !== 0) throw new Error(`Clean plugin import failed: ${importRes.stderr || importRes.stdout}`);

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
        } catch {}
      }
      if (responses.length >= 2) p.stdin.end();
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

  const toolsCount = rpcOut.responses.find((r) => r.id === 2)?.result?.tools?.length || 0;

  // Stateful bidirectional mutex tests (both orders + open_popout + restart_plugin + close -> acquire)
  const lockMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'core', 'standalone-lock.mjs')).href);
  const cfgMod = await import(pathToFileURL(path.join(pluginClean, 'src', 'mcp', 'handlers', 'config.mjs')).href);

  let legacyRunning = false;
  let legacyWindows = 0;
  let legacyLaunchCalls = 0;
  let legacyStopCalls = 0;
  const fakePop = {
    getStatus: () => ({ running: legacyRunning, hostPid: legacyRunning ? 51234 : null }),
    launchWindow: async () => {
      legacyLaunchCalls++;
      legacyRunning = true;
      legacyWindows = 1;
      return { launched: true, running: true, hostPid: 51234 };
    },
    stop: async () => {
      legacyStopCalls++;
      legacyRunning = false;
      legacyWindows = 0;
      return { running: false };
    },
  };
  const ctx = { options: { dataDir: dataIso }, popout: fakePop, invalidateActiveConvCache: () => {}, clearUiHtmlCache: () => {} };

  // Order 1: standalone first -> legacy open_popout & restart_plugin refuse double window
  const s1 = lockMod.acquireSingleInstanceLock({ dataDir: dataIso });
  const o1Open = await cfgMod.handleConfigManage({ action: 'open_popout' }, ctx);
  const o1Restart = await cfgMod.handleConfigManage({ action: 'restart_plugin', relaunchPopout: true }, ctx);
  const o1Windows = (lockMod.getStandaloneMonitorStatus({ dataDir: dataIso }).running ? 1 : 0) + legacyWindows;
  const order1 = {
    ok:
      s1.acquired &&
      legacyLaunchCalls === 0 &&
      o1Open.structuredContent.popoutStatus.managedBy === 'standalone' &&
      o1Restart.structuredContent.mode === 'managed_by_standalone' &&
      o1Windows === 1,
    ownerMode: lockMod.getRuntimeWindowLockStatus({ dataDir: dataIso }).mode,
    legacyLaunchAttempts: legacyLaunchCalls,
    totalWindows: o1Windows,
    openPopoutReason: o1Open.structuredContent.popoutStatus.reason,
    restartMode: o1Restart.structuredContent.mode,
  };
  s1.release();

  // Order 2: legacy plugin + live legacy popout first -> standalone refuses second window (NO force-kill!)
  const o2Open = await cfgMod.handleConfigManage({ action: 'open_popout' }, ctx);
  const s2 = lockMod.acquireSingleInstanceLock({ dataDir: dataIso });
  const o2WindowsBeforeRestart = legacyWindows + (s2.acquired ? 1 : 0);
  const o2LockBefore = lockMod.getRuntimeWindowLockStatus({ dataDir: dataIso });

  // restart_plugin(relaunchPopout: true) while legacy owns window keeps exactly 1 window
  const o2Restart = await cfgMod.handleConfigManage({ action: 'restart_plugin', relaunchPopout: true }, ctx);
  await new Promise((r) => setTimeout(r, 260));
  const o2LockAfterRestart = lockMod.getRuntimeWindowLockStatus({ dataDir: dataIso });
  const o2WindowsAfterRestart = legacyWindows;

  // Close legacy popout -> lock released -> standalone acquires cleanly
  await cfgMod.handleConfigManage({ action: 'close_popout' }, ctx);
  const s3 = lockMod.acquireSingleInstanceLock({ dataDir: dataIso });
  const o2WindowsAfterTakeover = legacyWindows + (s3.acquired ? 1 : 0);
  s3.release();

  const order2 = {
    ok:
      o2Open.structuredContent.popoutStatus.launched === true &&
      s2.acquired === false &&
      s2.ownerMode === 'legacy_popout' &&
      s2.reason === 'legacy_popout_active' &&
      o2WindowsBeforeRestart === 1 &&
      o2LockBefore.mode === 'legacy_popout' &&
      o2Restart.structuredContent.mode === 'relaunch_popout' &&
      o2WindowsAfterRestart === 1 &&
      o2LockAfterRestart.mode === 'legacy_popout' &&
      s3.acquired === true &&
      o2WindowsAfterTakeover === 1,
    standaloneRejectedWhileLegacyAlive: !s2.acquired,
    rejectReason: s2.reason,
    ownerBeforeClose: o2LockBefore.mode,
    windowsBeforeClose: o2WindowsBeforeRestart,
    restartMode: o2Restart.structuredContent.mode,
    legacyStopCalls,
    legacyLaunchCalls,
    windowsAfterRestart: o2WindowsAfterRestart,
    standaloneAcquiredAfterClose: s3.acquired,
    windowsAfterClose: o2WindowsAfterTakeover,
  };

  const report = {
    gate: 'G-01',
    status: !pluginHasNm && toolsCount > 0 && order1.ok && order2.ok ? 'EXECUTED-PASS' : 'FAILED',
    deployExitCode: deployRes.status,
    pluginHasNodeModules: pluginHasNm,
    importCheck: JSON.parse(importRes.stdout.trim()),
    stdioToolsListCount: toolsCount,
    takeoverPolicy: 'cooperative_refuse_and_wake_no_force_kill',
    startupOrder1_standaloneFirst: order1,
    startupOrder2_legacyPopoutFirst: order2,
  };
  writeJson('g01-clean-deploy-and-mutex.json', report);
  return report;
}

async function runG02ScaleAndWatcherAnnotations() {
  const dataDir = path.join(TEST_ROOT, 'g02-data');
  const appDir = path.join(TEST_ROOT, 'g02-app');
  const annDir = path.join(appDir, 'annotations');
  resetDir(dataDir);
  resetDir(appDir);
  fs.mkdirSync(annDir, { recursive: true });

  const now = Date.now();
  const makeUuid = (i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
  for (let i = 1; i <= 460; i++) {
    const ts = now - i * 60_000;
    const id = makeUuid(i);
    writeTranscript(
      appDir,
      id,
      [
        { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(ts).toISOString(), input_tokens: 110, cache_read_tokens: 100, output_tokens: 20 },
        { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(ts + 5000).toISOString(), input_tokens: 50, cache_read_tokens: 200, output_tokens: 30 },
      ],
      ts
    );
    fs.writeFileSync(path.join(annDir, `${id}.pbtxt`), `title: "Seed ${i}"\n`, 'utf8');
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

  // Active watcher test for annotation-only update on #60 & #420
  svc.start({ backfill: false });
  const id60 = makeUuid(60);
  const id420 = makeUuid(420);
  const viewSec = Math.floor((now + 120_000) / 1000);
  let watcherAnnResult = {};
  try {
    await withTranscriptIoMeter(async (meter) => {
      meter.reset();
      fs.writeFileSync(path.join(annDir, `${id60}.pbtxt`), `title: "Renamed Sixty"\n`, 'utf8');
      fs.writeFileSync(
        path.join(annDir, `${id420}.pbtxt`),
        `title: "Renamed FourTwenty"\nlast_user_view_time: { seconds: ${viewSec} nanos: 0 }\n`,
        'utf8'
      );
      let ok = false;
      for (let i = 0; i < 25; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const h60 = await svc.getHistory({ search: 'Renamed Sixty' });
        const h420 = await svc.getHistory({ search: 'Renamed FourTwenty' });
        if (h60.total === 1 && h420.total === 1) {
          ok = true;
          break;
        }
      }
      const snap = await svc.getSnapshot();
      const io = meter.get();
      watcherAnnResult = {
        ok,
        followSwitchedTo420: snap.follow.conversationId === id420,
        followTitle: snap.follow.title,
        sessionListContains420: snap.sessionList.some((s) => s.conversationId === id420 && s.title === 'Renamed FourTwenty'),
        actualTranscriptBytesRead: io.bytesRead,
        actualTranscriptOpens: io.openCount,
      };
    });
  } finally {
    svc.stop();
  }

  // Also verify resurrection on #420 transcript append
  const svcR = svcMod.createMonitorService({ dataDir, appDataDir: appDir });
  const t420 = path.join(appDir, 'brain', id420, '.system_generated', 'logs', 'transcript.jsonl');
  fs.appendFileSync(
    t420,
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(now + 1000).toISOString(), input_tokens: 88, cache_read_tokens: 500, output_tokens: 40 }) + '\n',
    'utf8'
  );
  const dtNow = new Date(now + 2000);
  fs.utimesSync(t420, dtNow, dtNow);
  await svcR.getSnapshot();
  const an420 = await svcR.getAnalysis({ conversationId: id420 });
  svcR.stop();

  const report = {
    gate: 'G-02',
    status:
      all.length === 460 &&
      p1.total === 460 &&
      p1.hasMore &&
      !p16.hasMore &&
      an420.steps.length === 3 &&
      watcherAnnResult.ok &&
      watcherAnnResult.followSwitchedTo420 &&
      watcherAnnResult.actualTranscriptBytesRead === 0
        ? 'EXECUTED-PASS'
        : 'FAILED',
    discoveredCount: all.length,
    discoverElapsedMs: discoverMs,
    page1Count: p1.sessions.length,
    page1HasMore: p1.hasMore,
    lastPageCount: p16.sessions.length,
    lastPageHasMore: p16.hasMore,
    summaryBentoRequests: p1.summaryBento.requestCount,
    resurrectedSessionId: id420,
    resurrectedStepCount: an420.steps.length,
    watcherAnnotationUpdate60And420: watcherAnnResult,
  };
  writeJson('g02-scale-460-and-annotation-watcher.json', report);
  return report;
}

async function runG04IncrementalAndColdStartQuant() {
  const dataDir = path.join(TEST_ROOT, 'g04-data');
  const appDir = path.join(TEST_ROOT, 'g04-app');
  const data460 = path.join(TEST_ROOT, 'g04-460-data');
  const app460 = path.join(TEST_ROOT, 'g04-460-app');
  resetDir(dataDir);
  resetDir(appDir);
  resetDir(data460);
  resetDir(app460);

  const convId = 'big-5mb-conv';
  const baseTs = Date.parse('2026-12-21T09:00:00Z');
  const pad = 'A'.repeat(28_000);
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

  const convDbDir = path.join(appDir, 'conversations');
  fs.mkdirSync(convDbDir, { recursive: true });
  const dbPath = path.join(convDbDir, `${convId}.db`);
  const ndb = new DatabaseSync(dbPath);
  ndb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
  ndb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(410, null);
  ndb.close();

  const svcMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'standalone', 'monitor-service.mjs')).href);
  const tpMod = await import(pathToFileURL(path.join(STAGE_DIR, 'src', 'core', 'transcript-parser.mjs')).href);

  const out = {};
  await withTranscriptIoMeter(async (meter) => {
    const svc = svcMod.createMonitorService({ dataDir, appDataDir: appDir });
    meter.reset();
    svc.syncConversation(convId);
    out.initialSync = { reported: svc.getLastSyncMetrics(), actualIo: meter.get() };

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
    meter.reset();
    svc.syncConversation(convId);
    out.singleStepAppend = { reported: svc.getLastSyncMetrics(), actualIo: meter.get() };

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
    meter.reset();
    svc.syncConversation(convId);
    out.nativeOnlyPatch = { reported: svc.getLastSyncMetrics(), actualIo: meter.get() };
    svc.stop();

    // Cold restart 1: unchanged
    const svc2 = svcMod.createMonitorService({ dataDir, appDataDir: appDir });
    meter.reset();
    svc2.syncConversation(convId);
    out.coldRestartUnchanged = { reported: svc2.getLastSyncMetrics(), actualIo: meter.get() };
    svc2.stop();

    // Cold restart 2: append only
    const extra2 =
      JSON.stringify({
        step_index: 422,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-helium',
        created_at: new Date(baseTs + 910_000).toISOString(),
        input_tokens: 444,
        cache_read_tokens: 21_000,
        output_tokens: 88,
      }) + '\n';
    fs.appendFileSync(tPath, extra2, 'utf8');
    const dt3 = new Date(Date.now() + 6000);
    fs.utimesSync(tPath, dt3, dt3);
    const svc3 = svcMod.createMonitorService({ dataDir, appDataDir: appDir });
    meter.reset();
    svc3.syncConversation(convId);
    out.coldRestartAppend = { reported: svc3.getLastSyncMetrics(), actualIo: meter.get() };
    svc3.stop();

    // Cold restart 3: native only
    const ndb3 = new DatabaseSync(dbPath);
    ndb3.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(
      422,
      encodeMetadataBlob({
        createdAtMs: baseTs + 910_000,
        firstTokenAtMs: baseTs + 910_200,
        completedAtMs: baseTs + 911_200,
        thinkTok: 20,
        contentTok: 68,
      })
    );
    ndb3.close();
    const dt4 = new Date(Date.now() + 8000);
    fs.utimesSync(dbPath, dt4, dt4);
    const svc4 = svcMod.createMonitorService({ dataDir, appDataDir: appDir });
    meter.reset();
    svc4.syncConversation(convId);
    out.coldRestartNativeOnly = { reported: svc4.getLastSyncMetrics(), actualIo: meter.get() };
    svc4.stop();

    // Cold restart 4: corrupt cursor recovery
    const svc5 = svcMod.createMonitorService({ dataDir, appDataDir: appDir });
    svc5.store.db.prepare('UPDATE sync_cursors SET last_req_json = ? WHERE conversation_id = ?').run('{broken', convId);
    const dt5 = new Date(Date.now() + 10_000);
    fs.utimesSync(tPath, dt5, dt5);
    meter.reset();
    svc5.syncConversation(convId);
    out.coldRestartCorruptCursorRecovery = { reported: svc5.getLastSyncMetrics(), actualIo: meter.get() };
    svc5.stop();

    // 460 sessions cold restart
    const now = Date.now();
    for (let i = 1; i <= 460; i++) {
      const ts = now - i * 60_000;
      writeTranscript(
        app460,
        `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`,
        [{ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(ts).toISOString(), input_tokens: 100, cache_read_tokens: 50, output_tokens: 20 }],
        ts
      );
    }
    const all460 = tpMod.discoverAllConversations({ appDataDir: app460, force: true });
    const s460a = svcMod.createMonitorService({ dataDir: data460, appDataDir: app460 });
    for (const s of all460) s460a.syncConversation(s.conversationId, { includeSubagents: false, knownSession: s });
    s460a.stop();

    const s460b = svcMod.createMonitorService({ dataDir: data460, appDataDir: app460 });
    meter.reset();
    let written460 = 0;
    let modes = {};
    for (const s of all460) {
      s460b.syncConversation(s.conversationId, { includeSubagents: false, knownSession: s });
      const m = s460b.getLastSyncMetrics();
      written460 += m.writtenRequestRows;
      modes[m.mode] = (modes[m.mode] || 0) + 1;
    }
    out.coldRestart460Sessions = { totalSessions: all460.length, modes, totalWrittenRequestRows: written460, actualIo: meter.get() };
    s460b.stop();
  });

  const pass =
    fileSizeBytes > 5_000_000 &&
    out.initialSync.reported.transcriptReadBytes === out.initialSync.actualIo.bytesRead &&
    out.singleStepAppend.reported.transcriptReadBytes === out.singleStepAppend.actualIo.bytesRead &&
    out.nativeOnlyPatch.reported.transcriptReadBytes === 0 &&
    out.nativeOnlyPatch.actualIo.bytesRead === 0 &&
    out.coldRestartUnchanged.reported.mode === 'unchanged' &&
    out.coldRestartUnchanged.actualIo.bytesRead === 0 &&
    out.coldRestartUnchanged.reported.writtenRequestRows === 0 &&
    out.coldRestartAppend.reported.mode === 'incremental' &&
    out.coldRestartAppend.reported.transcriptReadBytes === out.coldRestartAppend.actualIo.bytesRead &&
    out.coldRestartNativeOnly.reported.mode === 'native_patch' &&
    out.coldRestartNativeOnly.actualIo.bytesRead === 0 &&
    out.coldRestartCorruptCursorRecovery.reported.mode === 'full' &&
    out.coldRestart460Sessions.totalWrittenRequestRows === 0 &&
    out.coldRestart460Sessions.actualIo.bytesRead === 0;

  const report = { gate: 'G-04', status: pass ? 'EXECUTED-PASS' : 'FAILED', fileSizeBytes, ...out };
  writeJson('g04-incremental-and-coldstart-quant.json', report);
  return report;
}

async function runG05PrivacyAndHttpAudit() {
  const dataDir = path.join(TEST_ROOT, 'g05-data');
  const appDir = path.join(TEST_ROOT, 'g05-app');
  const cfgDir = path.join(TEST_ROOT, 'g05-cfg');
  resetDir(dataDir);
  resetDir(appDir);
  resetDir(cfgDir);

  // Runtime random markers (NEVER hardcoded in production code!)
  const randA = `RND_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const randB = `SEC_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const randTenant = `tenant${crypto.randomInt(100, 9999)}`;
  const randExt = `.k${crypto.randomInt(100, 999)}`;
  const randBin = `privtool${crypto.randomInt(100, 999)}`;
  const posixPath = `/srv/${randTenant}/private_${randA}.txt`;
  const winPath = `C:\\Users\\${randTenant}\\client\\secret.env`;
  const uncPath = `\\\\corp-${randTenant}\\share\\secret_${randB}.xlsx`;

  // Pre-seed polluted v2 (r1-a) derived cache to prove automatic v2 -> v3 purge!
  const monDir = path.join(dataDir, 'monitor');
  const dbFile = path.join(monDir, 'monitor-cache.sqlite');
  fs.mkdirSync(monDir, { recursive: true });
  const v2 = new DatabaseSync(dbFile);
  v2.exec('PRAGMA journal_mode = WAL;');
  v2.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT);');
  v2.exec("INSERT INTO schema_meta(key, value) VALUES ('schema_version', '2');");
  v2.exec("INSERT INTO schema_meta(key, value) VALUES ('privacy_schema_rev', '2');");
  v2.exec('CREATE TABLE sessions (conversation_id TEXT PRIMARY KEY, title TEXT);');
  v2.exec(`INSERT INTO sessions VALUES ('polluted-v2', 'Review ${posixPath} echo ${randA} echo ${randB}');`);
  v2.close();

  const convId = 'priv-audit-conv';
  const annDir = path.join(appDir, 'annotations');
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(path.join(annDir, `${convId}.pbtxt`), `title: "Review ${posixPath} echo ${randA} echo ${randB}"\n`, 'utf8');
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
        { name: 'run_command', args: { CommandLine: `${randBin} --token ${randB} echo ${randA}`, toolSummary: `cmd ${randA}` } },
        { name: 'read_file', args: { Path: winPath } },
        { name: 'read_file', args: { Path: `D:\\x\\item${randExt}` } },
        { name: 'read_file', args: { Path: uncPath } },
      ],
    },
    { step_index: 2, type: 'TOOL_RESULT', source: 'command', content: `${randA} ${randB}` },
    { step_index: 3, type: 'TOOL_RESULT', source: 'file', content: winPath },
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

  const cliPath = path.join(STAGE_DIR, 'bin', 'hub-monitor.mjs');
  const onceRes = spawnSync(
    process.execPath,
    ['--no-warnings', cliPath, '--data-dir', dataDir, '--app-data-dir', appDir, '--config-dir', cfgDir, '--headless', '--once'],
    { cwd: STAGE_DIR, encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  if (onceRes.status !== 0) throw new Error(`Candidate headless once failed: ${onceRes.stderr || onceRes.stdout}`);

  const onceJson = JSON.parse(onceRes.stdout.trim() || '{}');
  const secrets = [randA, randB, randTenant, randExt, randBin, '/srv/', 'corp-', 'secret.env'];

  const scanBuf = (buf) => {
    const found = {};
    for (const s of secrets) found[s] = buf.includes(Buffer.from(s)) ? 1 : 0;
    return found;
  };

  const mediaScan = {
    'monitor-cache.sqlite': scanBuf(fs.readFileSync(dbFile)),
    'monitor-cache.sqlite-wal': scanBuf(fs.existsSync(`${dbFile}-wal`) ? fs.readFileSync(`${dbFile}-wal`) : Buffer.alloc(0)),
    'headless-stdout': scanBuf(Buffer.from(onceRes.stdout || '')),
  };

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
  let rpcClean = false;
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
    const snapText = await (
      await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cc-token': token },
        body: JSON.stringify({ name: 'monitor_get_snapshot', arguments: {} }),
      })
    ).text();
    const histResp = await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cc-token': token },
      body: JSON.stringify({ name: 'monitor_get_history', arguments: {} }),
    });
    const histText = await histResp.text();
    const anText = await (
      await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cc-token': token },
        body: JSON.stringify({ name: 'monitor_get_analysis', arguments: { conversationId: convId } }),
      })
    ).text();
    const diagResp = await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cc-token': token },
      body: JSON.stringify({ name: 'monitor_maintenance', arguments: { action: 'export_diagnostics' } }),
    });
    const diagText = await diagResp.text();
    const allRpc = snapText + histText + anText + diagText;
    mediaScan['http-rpc-all'] = scanBuf(Buffer.from(allRpc));
    rpcClean = secrets.every((s) => !allRpc.includes(s));

    httpChecks = {
      port: st.port,
      noTokenStatus: noTok.status,
      forbiddenToolStatus: forb.status,
      authorizedHistoryStatus: histResp.status,
      exportDiagnosticsStatus: diagResp.status,
      allRpcClean: rpcClean,
    };
  } finally {
    await popMgr.stop({ userClosed: true });
    svcHttp.stop();
  }

  const totalHits = Object.values(mediaScan).reduce((sum, map) => sum + Object.values(map).reduce((a, b) => a + b, 0), 0);

  const spacedDir = path.join(TEST_ROOT, '中文 空格 数据目录');
  resetDir(spacedDir);
  const spacedRes = spawnSync(
    process.execPath,
    ['--no-warnings', cliPath, '--data-dir', spacedDir, '--app-data-dir', appDir, '--config-dir', cfgDir, '--headless', '--once'],
    { cwd: STAGE_DIR, encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );

  const report = {
    gate: 'G-05',
    status:
      totalHits === 0 &&
      onceJson?.stats?.migratedPrivacyV3 === true &&
      spacedRes.status === 0 &&
      httpChecks.noTokenStatus === 403 &&
      httpChecks.forbiddenToolStatus === 403 &&
      httpChecks.authorizedHistoryStatus === 200 &&
      rpcClean
        ? 'EXECUTED-PASS'
        : 'FAILED',
    v2ToV3PurgeTriggered: onceJson?.stats?.migratedPrivacyV3 === true,
    privacySchemaRev: onceJson?.stats?.privacySchemaRev,
    randomMarkersUsed: secrets.length,
    totalSensitiveHits: totalHits,
    mediaScan,
    spacedChinesePathExitCode: spacedRes.status,
    httpChecks,
  };
  writeJson('g05-privacy-and-http.json', report);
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
  if (!WAVE2_IDS.every((id) => Boolean(pathsMod.findTranscriptPath(id)))) {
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

async function runG06RollbackDrill() {
  const drillRoot = path.join(TEST_ROOT, 'rollback-drill');
  const backupDir = path.join(drillRoot, 'backup');
  const restoreDir = path.join(drillRoot, 'restored');
  const drillData = path.join(drillRoot, 'data');
  resetDir(drillRoot);
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(restoreDir, { recursive: true });
  fs.mkdirSync(drillData, { recursive: true });

  const appBak = path.join(backupDir, 'app');
  fs.cpSync(STAGE_DIR, appBak, { recursive: true });
  const bakHashBefore = sha256File(path.join(appBak, 'bin', 'hub-monitor.mjs'));

  spawnSync('pwsh', ['-NoProfile', '-Command', `Expand-Archive -Path '${ZIP_PATH}' -DestinationPath '${restoreDir}' -Force`], {
    encoding: 'utf8',
    windowsHide: true,
  });

  const stageFiles = listFiles(STAGE_DIR);
  const restoredFiles = listFiles(restoreDir);
  const stageMap = new Map(stageFiles.map((f) => [f.rel, sha256File(f.full)]));
  const restoredMap = new Map(restoredFiles.map((f) => [f.rel, sha256File(f.full)]));
  const mismatches = [...stageMap.entries()].filter(([rel, h]) => restoredMap.get(rel) !== h).map(([rel]) => rel);
  const extraFiles = [...restoredMap.keys()].filter((rel) => !stageMap.has(rel));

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

async function main() {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const results = {
    testRoot: TEST_ROOT,
    g01: await runG01CleanDeployAndMutex(),
    g02: await runG02ScaleAndWatcherAnnotations(),
    g03: await runWave2FromCandidate(),
    g04: await runG04IncrementalAndColdStartQuant(),
    g05: await runG05PrivacyAndHttpAudit(),
    g06_g08: await runG06RollbackDrill(),
  };
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
