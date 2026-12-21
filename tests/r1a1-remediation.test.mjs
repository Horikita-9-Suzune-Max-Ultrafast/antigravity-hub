import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { getDataPaths } from '../src/core/paths.mjs';
import { redactSensitiveText, sanitizeDisplayTitle } from '../src/core/redact.mjs';
import {
  acquireSingleInstanceLock,
  getRuntimeWindowLockStatus,
  getStandaloneMonitorStatus,
} from '../src/core/standalone-lock.mjs';
import { handleConfigManage } from '../src/mcp/handlers/config.mjs';
import { discoverAllConversations } from '../src/core/transcript-parser.mjs';
import { createMonitorService } from '../src/standalone/monitor-service.mjs';
import { analyzeGrowthBatch } from '../src/standalone/growth-analyzer.mjs';
import { queryVaultReadonly } from '../src/standalone/vault-readonly.mjs';
import { evaluateCacheDiagnostics } from '../src/core/telemetry/sync-engine.mjs';
import { PopoutServerManager } from '../src/core/popout-server.mjs';
import { createStandaloneToolHandler, STANDALONE_OFFLINE_CSP } from '../src/standalone/http-api.mjs';
import { PRIVACY_SCHEMA_REV } from '../src/standalone/monitor-store.mjs';

function makeTempDir(prefix) {
  const base = process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\temp\\hub-r1a1-test' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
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

function makeUuid(idx) {
  return `00000000-0000-4000-8000-${idx.toString(16).padStart(12, '0')}`;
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

/**
 * Helper to intercept real fs.openSync / readSync / closeSync byte counts on transcript.jsonl.
 */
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

  const reset = () => {
    bytesRead = 0;
    openCount = 0;
  };
  const get = () => ({ bytesRead, openCount });

  return Promise.resolve()
    .then(() => fn({ reset, get }))
    .finally(() => {
      fs.openSync = origOpen;
      fs.readSync = origRead;
      fs.closeSync = origClose;
    });
}

test('P1-01: generic path/command redaction with runtime random markers, zero hardcoded literals, and v2->v3 cache purge', async () => {
  const dataDir = makeTempDir('r1a1-priv-data-');
  const appDir = makeTempDir('r1a1-priv-app-');
  const randA = `RND_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const randB = `TOK_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const randTenant = `tenant${crypto.randomInt(100, 9999)}`;
  const randExt = `.sec${crypto.randomInt(10, 99)}`;
  const randBin = `custombin${crypto.randomInt(100, 999)}`;

  const posixPath = `/srv/${randTenant}/private_${randA}.txt`;
  const winPath = `D:\\SecretVault\\${randTenant}\\keys.pem`;
  const uncPath = `\\\\corp-${randTenant}\\finance\\report_${randB}.xlsx`;
  const homePath = `~/.ssh/id_${randA}`;
  const customPosix = `/customroot/${randTenant}/payload.json`;
  const envFile = `prod_${randA}.env`;

  // Unit-level verification of redactSensitiveText without touching benign titles
  assert.equal(sanitizeDisplayTitle('Changed title'), 'Changed title');
  assert.equal(sanitizeDisplayTitle('Optimize cache hit rate'), 'Optimize cache hit rate');
  assert.equal(sanitizeDisplayTitle('Fix header layout'), 'Fix header layout');

  const combined = `Review ${posixPath} echo ${randA} echo ${randB}`;
  const cleanedCombined = redactSensitiveText(combined);
  assert.equal(cleanedCombined.includes(`/srv/${randTenant}`), false);
  assert.equal(cleanedCombined.includes(randA), false);
  assert.equal(cleanedCombined.includes(randB), false);

  for (const sample of [
    `Open ${winPath}`,
    `Check ${uncPath}`,
    `Read ${homePath}`,
    `Load ${customPosix}`,
    `bash -c "curl https://x.example/?k=${randB}"`,
    `pwsh -Command "Write-Host ${randA}"`,
    `node -e "console.log('${randA}')"`,
    `cat ${posixPath}`,
    `docker run --token ${randB} img`,
    `Use ${envFile}`,
  ]) {
    const out = redactSensitiveText(sample);
    assert.equal(out.includes(randA), false, `leaked randA in: ${out}`);
    assert.equal(out.includes(randB), false, `leaked randB in: ${out}`);
    assert.equal(out.includes(randTenant), false, `leaked randTenant in: ${out}`);
  }

  try {
    // 1. Seed a POLLUTED v2 (r1-a candidate) monitor-cache.sqlite — MUST be purged automatically on v3 open!
    const { monitorDir, monitorDbFile } = getDataPaths({ dataDir });
    fs.mkdirSync(monitorDir, { recursive: true });
    const v2 = new DatabaseSync(monitorDbFile);
    v2.exec('PRAGMA journal_mode = WAL;');
    v2.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT);');
    v2.exec("INSERT INTO schema_meta(key, value) VALUES ('schema_version', '2');");
    v2.exec("INSERT INTO schema_meta(key, value) VALUES ('privacy_schema_rev', '2');");
    v2.exec('CREATE TABLE sessions (conversation_id TEXT PRIMARY KEY, title TEXT);');
    v2.exec(`INSERT INTO sessions VALUES ('old-v2', 'Review ${posixPath} echo ${randA} echo ${randB}');`);
    v2.close();

    // 2. Seed annotation, transcript (with custom bin & random extension), and vault markdown
    const convId = 'r1a1-priv-conv';
    const annDir = path.join(appDir, 'annotations');
    fs.mkdirSync(annDir, { recursive: true });
    fs.writeFileSync(
      path.join(annDir, `${convId}.pbtxt`),
      `title: "Review ${posixPath} echo ${randA} echo ${randB}"\n`,
      'utf8'
    );
    writeTranscript(appDir, convId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-helium',
        created_at: '2026-12-21T10:00:00Z',
        input_tokens: 100,
        cache_read_tokens: 50,
        output_tokens: 20,
        tool_calls: [
          { name: 'run_command', args: { CommandLine: `${randBin} --token ${randB} echo ${randA}`, toolSummary: `run ${randA}` } },
          { name: 'read_file', args: { Path: `C:\\${randTenant}\\secret${randExt}` } },
          { name: 'read_file', args: { Path: uncPath } },
          { name: 'update_steps', args: { steps: [{ title: `Inspect ${posixPath} echo ${randB}`, status: 'in_progress' }] } },
          { name: 'update_focus', args: { focus: `Checking ${winPath}` } },
        ],
      },
      { step_index: 2, type: 'TOOL_RESULT', source: 'command', content: `output ${randA} ${randB}` },
      { step_index: 3, type: 'TOOL_RESULT', source: 'file', content: `file ${customPosix}` },
    ]);

    const memDir = path.join(dataDir, 'projects', 'demo', 'memories');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(
      path.join(memDir, 'note.md'),
      `---\nkind: decision\ntitle: Review ${posixPath} echo ${randA}\n---\nCheck ${uncPath} --password ${randB}\n`,
      'utf8'
    );

    const svc = createMonitorService({
      dataDir,
      appDataDir: appDir,
      growthAnalyzer: analyzeGrowthBatch,
      vaultReadonlyFn: queryVaultReadonly,
      cacheDiagnosticsFn: evaluateCacheDiagnostics,
    });
    const popMgr = new PopoutServerManager({
      getHtml: () => '<html></html>',
      handleAppTool: createStandaloneToolHandler(svc),
      dataDir,
      cspHeader: STANDALONE_OFFLINE_CSP,
    });

    try {
      assert.equal(svc.store.migratedPrivacyV3, true, 'polluted v2 cache must trigger v3 privacy purge');
      assert.equal(PRIVACY_SCHEMA_REV >= 3, true);
      svc.syncConversation(convId);

      const snap = await svc.getSnapshot({ conversationId: convId });
      const an = await svc.getAnalysis({ conversationId: convId });
      const hist = await svc.getHistory({});
      const vault = await svc.getVaultReadonly({});
      const diag = await svc.maintenance({ action: 'export_diagnostics' });

      // Real HTTP RPC calls
      const st = await popMgr.start();
      const httpHist = await (
        await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-cc-token': popMgr.token },
          body: JSON.stringify({ name: 'monitor_get_history', arguments: {} }),
        })
      ).text();
      const httpDiag = await (
        await fetch(`http://127.0.0.1:${st.port}/api/tool`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-cc-token': popMgr.token },
          body: JSON.stringify({ name: 'monitor_maintenance', arguments: { action: 'export_diagnostics' } }),
        })
      ).text();

      const rpcAll = JSON.stringify({ snap, an, hist, vault, diag }) + '\n' + httpHist + '\n' + httpDiag;
      for (const secret of [randA, randB, randTenant, randExt, randBin, '/srv/', '/customroot/', 'SecretVault', 'corp-']) {
        assert.equal(rpcAll.includes(secret), false, `RPC/export leaked "${secret}"`);
      }
      assert.equal('transcriptPath' in snap.follow, false, 'follow must whitelist fields without transcriptPath');
      assert.equal('appDir' in snap.follow, false, 'follow must whitelist fields without appDir');
    } finally {
      await popMgr.stop({ userClosed: true });
      svc.stop();
    }

    // Raw-byte scan of DB + WAL after shutdown
    for (const f of [monitorDbFile, `${monitorDbFile}-wal`]) {
      if (!fs.existsSync(f)) continue;
      const buf = fs.readFileSync(f);
      for (const secret of [randA, randB, randTenant, randExt, randBin, '/srv/', '/customroot/', 'SecretVault', 'corp-']) {
        assert.equal(buf.includes(Buffer.from(secret)), false, `${path.basename(f)} leaked "${secret}"`);
      }
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('P1-02 & P1-03: real FD I/O metering matches reported bytes, native_patch reads 0 bytes, and cold restart reuses persisted cursor', async () => {
  const dataDir = makeTempDir('r1a1-io-data-');
  const appDir = makeTempDir('r1a1-io-app-');
  const convId = 'big-5mb-r1a1';
  const baseTs = Date.parse('2026-12-21T09:00:00Z');
  try {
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
    const convDbDir = path.join(appDir, 'conversations');
    fs.mkdirSync(convDbDir, { recursive: true });
    const dbPath = path.join(convDbDir, `${convId}.db`);
    const ndb = new DatabaseSync(dbPath);
    ndb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
    ndb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(410, null);
    ndb.close();

    let activeSvc = null;
    try {
      await withTranscriptIoMeter(async (meter) => {
        // Session 1: initial full -> append -> native patch
        const svc = createMonitorService({ dataDir, appDataDir: appDir });
        activeSvc = svc;
        meter.reset();
        svc.syncConversation(convId);
        const initM = svc.getLastSyncMetrics();
        const initIo = meter.get();
        assert.equal(initM.mode, 'full');
        assert.equal(initM.transcriptReadBytes, initIo.bytesRead, 'initial full reported bytes must equal real FD bytes');
        assert.equal(initM.headCheckReadBytes, 0, 'initial full must not double-read file head');

        // Single-step append: honest accounting (parse + 512B head check === real FD bytes)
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
        const incM = svc.getLastSyncMetrics();
        const incIo = meter.get();
        assert.equal(incM.mode, 'incremental');
        assert.equal(incM.parseReadBytes, Buffer.byteLength(extraLine, 'utf8'));
        assert.equal(incM.headCheckReadBytes, 512);
        assert.equal(incM.transcriptReadBytes, incIo.bytesRead, 'incremental reported bytes must match real FD bytes');
        assert.ok(incM.transcriptReadBytes < 2048);

        // Pure native DB update: ZERO real transcript FD reads!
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
        const npM = svc.getLastSyncMetrics();
        const npIo = meter.get();
        assert.equal(npM.mode, 'native_patch');
        assert.equal(npM.transcriptReadBytes, 0);
        assert.equal(npIo.bytesRead, 0, 'pure native_patch MUST perform 0 real transcript reads');
        assert.equal(npIo.openCount, 0, 'pure native_patch MUST NOT open transcript.jsonl');
        svc.stop();
        activeSvc = null;

        // Cold restart #1: completely unchanged -> 0 read, 0 written rows!
        const svc2 = createMonitorService({ dataDir, appDataDir: appDir });
        activeSvc = svc2;
        meter.reset();
        svc2.syncConversation(convId);
        const coldSameM = svc2.getLastSyncMetrics();
        const coldSameIo = meter.get();
        assert.equal(coldSameM.mode, 'unchanged');
        assert.equal(coldSameM.transcriptReadBytes, 0);
        assert.equal(coldSameM.writtenRequestRows, 0);
        assert.equal(coldSameIo.bytesRead, 0, 'cold restart unchanged MUST read 0 bytes');
        svc2.stop();
        activeSvc = null;

        // Cold restart #2: only log append -> incremental from persisted offset!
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
        const svc3 = createMonitorService({ dataDir, appDataDir: appDir });
        activeSvc = svc3;
        meter.reset();
        svc3.syncConversation(convId);
        const coldIncM = svc3.getLastSyncMetrics();
        const coldIncIo = meter.get();
        assert.equal(coldIncM.mode, 'incremental');
        assert.equal(coldIncM.writtenRequestRows, 1);
        assert.equal(coldIncM.transcriptReadBytes, coldIncIo.bytesRead);
        assert.ok(coldIncM.transcriptReadBytes < 2048);
        svc3.stop();
        activeSvc = null;

        // Cold restart #3: only native update -> 0 real transcript bytes, partial patch!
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
        const svc4 = createMonitorService({ dataDir, appDataDir: appDir });
        activeSvc = svc4;
        meter.reset();
        svc4.syncConversation(convId);
        const coldNpM = svc4.getLastSyncMetrics();
        const coldNpIo = meter.get();
        assert.equal(coldNpM.mode, 'native_patch');
        assert.equal(coldNpM.transcriptReadBytes, 0);
        assert.equal(coldNpIo.bytesRead, 0, 'cold restart native-only update MUST read 0 real transcript bytes');
        svc4.stop();
        activeSvc = null;

        // Cold restart #4: corrupt cursor triggers controlled full rebuild; truncation also rebuilds safely
        const svc5 = createMonitorService({ dataDir, appDataDir: appDir });
        activeSvc = svc5;
        svc5.store.db.prepare('UPDATE sync_cursors SET last_req_json = ? WHERE conversation_id = ?').run('{broken', convId);
        // Bump mtime so it executes identity check & falls through Case C safely into Case D
        const dt5 = new Date(Date.now() + 10_000);
        fs.utimesSync(tPath, dt5, dt5);
        svc5.syncConversation(convId);
        assert.equal(svc5.getLastSyncMetrics().mode, 'full');
        svc5.stop();
        activeSvc = null;
      });
    } finally {
      if (activeSvc) activeSvc.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('P1-03 scale: 460 sessions cold restart performs 0 transcript reads and 0 request row rewrites', async () => {
  const dataDir = makeTempDir('r1a1-460-data-');
  const appDir = makeTempDir('r1a1-460-app-');
  const now = Date.now();
  try {
    for (let i = 1; i <= 460; i++) {
      const ts = now - i * 60_000;
      writeTranscript(
        appDir,
        makeUuid(i),
        [
          { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(ts).toISOString(), input_tokens: 100, cache_read_tokens: 50, output_tokens: 20 },
        ],
        ts
      );
    }

    const sessions = discoverAllConversations({ appDataDir: appDir, force: true });
    const svc1 = createMonitorService({ dataDir, appDataDir: appDir });
    for (const s of sessions) svc1.syncConversation(s.conversationId, { includeSubagents: false, knownSession: s });
    svc1.stop();

    await withTranscriptIoMeter(async (meter) => {
      const svc2 = createMonitorService({ dataDir, appDataDir: appDir });
      meter.reset();
      let totalWritten = 0;
      for (const s of sessions) {
        svc2.syncConversation(s.conversationId, { includeSubagents: false, knownSession: s });
        totalWritten += svc2.getLastSyncMetrics().writtenRequestRows;
      }
      const io = meter.get();
      svc2.stop();
      assert.equal(totalWritten, 0, '460-session cold restart must rewrite 0 request rows');
      assert.equal(io.bytesRead, 0, '460-session cold restart must read 0 transcript bytes');
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('P2-01: annotation-only update refreshes #60 and #420 with active watcher (0 request rewrites, 0 transcript reads)', async () => {
  const dataDir = makeTempDir('r1a1-ann-data-');
  const appDir = makeTempDir('r1a1-ann-app-');
  const annDir = path.join(appDir, 'annotations');
  fs.mkdirSync(annDir, { recursive: true });
  const now = Date.now();

  try {
    for (let i = 1; i <= 425; i++) {
      const ts = now - i * 60_000;
      const id = makeUuid(i);
      writeTranscript(
        appDir,
        id,
        [{ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(ts).toISOString(), input_tokens: 100, cache_read_tokens: 100, output_tokens: 10 }],
        ts
      );
      fs.writeFileSync(path.join(annDir, `${id}.pbtxt`), `title: "Initial ${i}"\n`, 'utf8');
    }

    const svc = createMonitorService({ dataDir, appDataDir: appDir });
    const all = discoverAllConversations({ appDataDir: appDir, force: true });
    for (const s of all) svc.syncConversation(s.conversationId, { includeSubagents: false, knownSession: s });

    // Start real watcher
    svc.start({ backfill: false });

    const id60 = makeUuid(60);
    const id420 = makeUuid(420);
    const newViewSec = Math.floor((now + 120_000) / 1000);

    try {
      await withTranscriptIoMeter(async (meter) => {
        meter.reset();
        // Update ONLY annotations for old sessions #60 and #420
        fs.writeFileSync(path.join(annDir, `${id60}.pbtxt`), `title: "Renamed Sixty"\n`, 'utf8');
        fs.writeFileSync(
          path.join(annDir, `${id420}.pbtxt`),
          `title: "Renamed FourTwenty"\nlast_user_view_time: { seconds: ${newViewSec} nanos: 0 }\n`,
          'utf8'
        );

        // Wait up to 2.5s for debounced fs.watch annotation callback
        let updated = false;
        for (let attempt = 0; attempt < 25; attempt++) {
          await new Promise((r) => setTimeout(r, 100));
          const h60 = await svc.getHistory({ search: 'Renamed Sixty' });
          const h420 = await svc.getHistory({ search: 'Renamed FourTwenty' });
          if (h60.total === 1 && h420.total === 1) {
            updated = true;
            break;
          }
        }
        assert.equal(updated, true, 'watcher must update #60 and #420 annotation titles in history & search');

        const snap = await svc.getSnapshot();
        assert.equal(snap.follow.conversationId, id420, 'view follow must switch to #420 after last_user_view_time update');
        assert.equal(snap.follow.title, 'Renamed FourTwenty');
        assert.ok(snap.sessionList.some((s) => s.conversationId === id420 && s.title === 'Renamed FourTwenty'));
        assert.equal(meter.get().bytesRead, 0, 'annotation-only update must read 0 bytes from transcript.jsonl');
      });
    } finally {
      svc.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('G-01: bidirectional window ownership mutex guarantees <= 1 window in both startup orders without force-kill', async () => {
  const dataDir = makeTempDir('r1a1-mutex-');
  try {
    let legacyRunning = false;
    let legacyWindows = 0;
    let legacyLaunchCalls = 0;
    let legacyHostPid = 50001;
    const fakePopout = {
      getStatus: () => ({ running: legacyRunning, hostPid: legacyRunning ? legacyHostPid : null }),
      launchWindow: async () => {
        legacyLaunchCalls++;
        legacyRunning = true;
        legacyWindows = 1;
        return { launched: true, running: true, hostPid: legacyHostPid };
      },
      stop: async () => {
        legacyRunning = false;
        legacyWindows = 0;
        return { running: false };
      },
    };
    const ctx = { options: { dataDir }, popout: fakePopout, invalidateActiveConvCache: () => {}, clearUiHtmlCache: () => {} };

    // Order 1: standalone first -> legacy open_popout & restart_plugin refuse double window
    const sLock = acquireSingleInstanceLock({ dataDir, version: '1.7.3' });
    assert.equal(sLock.acquired, true);
    const totalWindowsOrder1 = () => (getStandaloneMonitorStatus({ dataDir }).running ? 1 : 0) + legacyWindows;

    const o1Open = await handleConfigManage({ action: 'open_popout' }, ctx);
    assert.equal(o1Open.structuredContent.popoutStatus.managedBy, 'standalone');
    assert.equal(legacyLaunchCalls, 0);
    assert.equal(totalWindowsOrder1(), 1);

    const o1Restart = await handleConfigManage({ action: 'restart_plugin', relaunchPopout: true }, ctx);
    assert.equal(o1Restart.structuredContent.mode, 'managed_by_standalone');
    assert.equal(legacyLaunchCalls, 0);
    assert.equal(totalWindowsOrder1(), 1);
    sLock.release();

    // Order 2: legacy plugin + LIVE legacy popout first -> standalone refuses second window (no force-kill!)
    const o2Open = await handleConfigManage({ action: 'open_popout' }, ctx);
    assert.equal(o2Open.structuredContent.popoutStatus.launched, true);
    assert.equal(legacyRunning, true);
    assert.equal(getRuntimeWindowLockStatus({ dataDir }).mode, 'legacy_popout');

    const sLock2 = acquireSingleInstanceLock({ dataDir, version: '1.7.3' });
    assert.equal(sLock2.acquired, false, 'standalone must NOT open a second window while legacy popout holds lock');
    assert.equal(sLock2.ownerMode, 'legacy_popout');
    assert.equal(sLock2.reason, 'legacy_popout_active');
    assert.equal(legacyRunning, true, 'standalone must NOT kill existing legacy popout');
    const totalWindowsOrder2 = legacyWindows + (sLock2.acquired ? 1 : 0);
    assert.equal(totalWindowsOrder2, 1);

    // restart_plugin(relaunchPopout: true) while legacy owns window keeps exactly 1 window
    const o2Restart = await handleConfigManage({ action: 'restart_plugin', relaunchPopout: true }, ctx);
    assert.equal(o2Restart.structuredContent.mode, 'relaunch_popout');
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(legacyRunning, true);
    assert.equal(legacyWindows, 1);
    assert.equal(getRuntimeWindowLockStatus({ dataDir }).mode, 'legacy_popout');

    // Close legacy popout -> lock released -> standalone acquires cleanly
    await handleConfigManage({ action: 'close_popout' }, ctx);
    assert.equal(legacyRunning, false);
    assert.equal(getRuntimeWindowLockStatus({ dataDir }).running, false);

    const sLock3 = acquireSingleInstanceLock({ dataDir, version: '1.7.3' });
    assert.equal(sLock3.acquired, true, 'standalone must acquire cleanly after legacy popout closes');
    assert.equal(getRuntimeWindowLockStatus({ dataDir }).mode, 'standalone');
    sLock3.release();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
