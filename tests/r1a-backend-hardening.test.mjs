import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { getDataPaths } from '../src/core/paths.mjs';
import { evaluateCallPricing, DEFAULT_CONFIG } from '../src/core/config.mjs';
import {
  acquireSingleInstanceLock,
  getStandaloneMonitorStatus,
} from '../src/core/standalone-lock.mjs';
import { handleConfigManage } from '../src/mcp/handlers/config.mjs';
import {
  discoverAllConversations,
  parseTranscriptIncremental,
  normalizeTranscriptStep,
} from '../src/core/transcript-parser.mjs';
import { analyzeGrowthBatch } from '../src/standalone/growth-analyzer.mjs';
import { readHandoffContext } from '../src/standalone/handoff-reader.mjs';
import { queryVaultReadonly } from '../src/standalone/vault-readonly.mjs';
import {
  openMonitorStore,
  classifySqliteError,
  sanitizeMonitorPrefs,
} from '../src/standalone/monitor-store.mjs';
import { createMonitorService } from '../src/standalone/monitor-service.mjs';
import { evaluateCacheDiagnostics } from '../src/core/telemetry/sync-engine.mjs';

function makeTempDir(prefix) {
  const base = process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\temp\\hub-r1-test' : os.tmpdir();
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
  const hex = idx.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

test('R1A-01: config open_popout and restart_plugin refuse double window when standalone lock is active', async () => {
  const dataDir = makeTempDir('r1a-mutex-');
  const lock = acquireSingleInstanceLock({ dataDir, version: '1.7.3' });
  let launchCalls = 0;
  const fakePopout = {
    getStatus: () => ({ running: false }),
    launchWindow: async () => {
      launchCalls++;
      return { launched: true };
    },
    stop: async () => ({ running: false }),
  };

  try {
    const openRes = await handleConfigManage(
      { action: 'open_popout', theme: 'light' },
      { options: { dataDir }, popout: fakePopout, invalidateActiveConvCache: () => {}, clearUiHtmlCache: () => {} }
    );
    assert.equal(launchCalls, 0, 'open_popout must NOT launch legacy popout while standalone is running');
    assert.equal(openRes.structuredContent.popoutStatus.managedBy, 'standalone');

    const restartRes = await handleConfigManage(
      { action: 'restart_plugin', relaunchPopout: true },
      { options: { dataDir }, popout: fakePopout, invalidateActiveConvCache: () => {}, clearUiHtmlCache: () => {} }
    );
    assert.equal(launchCalls, 0, 'restart_plugin must NOT relaunch legacy popout while standalone is running');
    assert.equal(restartRes.structuredContent.mode, 'managed_by_standalone');
    assert.equal(getStandaloneMonitorStatus({ dataDir }).running, true, 'standalone lock must remain untouched');
  } finally {
    lock.release();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('R1A-02: full discovery covers 65 and 450+ conversations, paginates stably, aggregates summaryBento, and surfaces #51+ updates', async () => {
  const dataDir = makeTempDir('r1a-scale-data-');
  const appDir = makeTempDir('r1a-scale-app-');
  const now = Date.now();
  try {
    // 65 sessions with 2 requests each; #65 is oldest
    for (let i = 1; i <= 65; i++) {
      const id = makeUuid(i);
      const ts = now - i * 3600_000;
      writeTranscript(
        appDir,
        id,
        [
          { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(ts).toISOString(), input_tokens: 110, cache_read_tokens: 100, output_tokens: 20 },
          { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(ts + 5000).toISOString(), input_tokens: 50, cache_read_tokens: 200, output_tokens: 30 },
        ],
        ts
      );
    }

    const discovered65 = discoverAllConversations({ appDataDir: appDir, force: true });
    assert.equal(discovered65.length, 65, 'discoverAllConversations must find all 65 conversations without 50 cap');

    const svc = createMonitorService({
      dataDir,
      appDataDir: appDir,
      growthAnalyzer: analyzeGrowthBatch,
      handoffReader: readHandoffContext,
      cacheDiagnosticsFn: evaluateCacheDiagnostics,
    });
    try {
      for (const s of discovered65) {
        svc.syncConversation(s.conversationId, { includeSubagents: false, knownSession: s });
      }
      const p1 = await svc.getHistory({ limit: 30, offset: 0, orderBy: 'transcript_mtime_ms' });
      const p2 = await svc.getHistory({ limit: 30, offset: 30, orderBy: 'transcript_mtime_ms' });
      const p3 = await svc.getHistory({ limit: 30, offset: 60, orderBy: 'transcript_mtime_ms' });
      assert.equal(p1.total, 65);
      assert.equal(p1.hasMore, true);
      assert.equal(p2.hasMore, true);
      assert.equal(p3.hasMore, false);
      const allIds = [...p1.sessions, ...p2.sessions, ...p3.sessions].map((s) => s.conversationId);
      assert.equal(new Set(allIds).size, 65, 'pagination must have zero duplicates and zero drops');
      assert.deepEqual(p1.summaryBento, p2.summaryBento, 'summaryBento must be invariant across pages');
      assert.equal(p1.summaryBento.requestCount, 130);

      // Pin oldest (#65) and verify it appears in top-30 sessionList snapshot!
      const oldestId = makeUuid(65);
      await svc.managePrefs({ action: 'update', patch: { followMode: 'pin', pinnedConversationId: oldestId } });
      const snap = await svc.getSnapshot();
      assert.equal(snap.sessionList.length, 30);
      assert.equal(snap.sessionList[0].conversationId, oldestId, 'pinned old conversation must appear in prioritized 30-item sessionList');

      // Append a new request to #60 (beyond #50) and verify incremental resurrection
      const id60 = makeUuid(60);
      const t60 = path.join(appDir, 'brain', id60, '.system_generated', 'logs', 'transcript.jsonl');
      fs.appendFileSync(
        t60,
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(now + 1000).toISOString(), input_tokens: 77, cache_read_tokens: 300, output_tokens: 40 }) + '\n',
        'utf8'
      );
      const dtNow = new Date(now + 2000);
      fs.utimesSync(t60, dtNow, dtNow);
      await svc.getSnapshot();
      const an60 = await svc.getAnalysis({ conversationId: id60 });
      assert.equal(an60.steps.length, 3, 'resurrected #60 conversation must sync appended request');
      assert.equal(an60.steps[2].inputTokens, 77);

      // Verify `today` range captures the resurrected session by actual request time
      const todayHist = await svc.getHistory({ range: 'today' });
      assert.ok(todayHist.sessions.some((s) => s.conversationId === id60));
    } finally {
      svc.stop();
    }

    // Also test 450+ full discovery scale without 50 cap
    for (let i = 66; i <= 460; i++) {
      writeTranscript(appDir, makeUuid(i), [
        { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(now - i * 1000).toISOString(), input_tokens: 10, cache_read_tokens: 0, output_tokens: 5 },
      ]);
    }
    const discovered460 = discoverAllConversations({ appDataDir: appDir, force: true });
    assert.equal(discovered460.length, 460, 'discoverAllConversations must discover all 460 sessions');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('R1A-03: cache nullability strictly distinguishes missing cache from explicit zero-hit (Codex fixture + edge cases)', async () => {
  const dataDir = makeTempDir('r1a-cache-data-');
  const appDir = makeTempDir('r1a-cache-app-');
  const baseTs = Date.parse('2026-12-21T10:00:00Z');
  try {
    // Codex reproduction fixture: step 1 in=110/cache=100, step 2 in=234 omit cache
    const convCodex = 'codex-missing-cache';
    writeTranscript(appDir, convCodex, [
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(baseTs).toISOString(), input_tokens: 110, cache_read_tokens: 100, output_tokens: 10 },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(baseTs + 5000).toISOString(), input_tokens: 234, output_tokens: 10 },
      // Output-only record
      { step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(baseTs + 10000).toISOString(), output_tokens: 55 },
      // Malformed JSON line must be skipped cleanly
      '{malformed json line',
      // Explicit mid-turn zero cache with positive input
      { step_index: 4, type: 'PLANNER_RESPONSE', model: 'gemini-4-helium', created_at: new Date(baseTs + 15000).toISOString(), input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 },
    ]);

    const svc = createMonitorService({
      dataDir,
      appDataDir: appDir,
      growthAnalyzer: analyzeGrowthBatch,
      cacheDiagnosticsFn: evaluateCacheDiagnostics,
    });
    try {
      svc.syncConversation(convCodex, { force: true });
      const an = await svc.getAnalysis({ conversationId: convCodex });
      assert.equal(an.steps.length, 4);

      const s1 = an.steps[0];
      assert.equal(s1.cacheReadTokens, 100);
      assert.equal(s1.contextTokens, 210);
      assert.equal(s1.isZeroHit, false);

      const s2 = an.steps[1];
      assert.equal(s2.inputTokens, 234);
      assert.equal(s2.cacheReadTokens, null, 'omitted cache field MUST stay null');
      assert.equal(s2.contextTokens, null, 'context without cache field MUST be null');
      assert.equal(s2.cacheHitRate, null, 'cacheHitRate without cache field MUST be null');
      assert.equal(s2.isZeroHit, false, 'missing cache MUST NOT be flagged as zero-hit');
      assert.equal(s2.deltaContextTokens, null);
      assert.ok(an.uncachedTop.some((r) => r.stepIndex === 2), 'known inputTokens must still enter uncachedTop');

      const s3 = an.steps[2];
      assert.equal(s3.inputTokens, null);
      assert.equal(s3.cacheReadTokens, null);
      assert.equal(s3.cacheHitRate, null);
      assert.equal(s3.outputTokens, 55);
      assert.equal(s3.isZeroHit, false);

      const s4 = an.steps[3];
      assert.equal(s4.cacheReadTokens, 0);
      assert.equal(s4.cacheHitRate, 0);
      assert.equal(s4.isZeroHit, true, 'explicit mid-turn 0 cache with positive input MUST be zero-hit');

      // Weighted rate only uses s1 (100/210) + s4 (0/100) = 100/310
      const snap = await svc.getSnapshot({ conversationId: convCodex });
      assert.equal(snap.current.cacheKnownRequestCount, 2);
      assert.equal(snap.current.cacheUnknownRequestCount, 1);
      assert.equal(snap.current.midZeroHitCount, 1);
      assert.ok(Math.abs(snap.current.weightedCacheRate - 100 / 310) < 1e-6);

      // Pure Codex 2-step fixture -> midZeroHitCount === 0
      const norm = normalizeTranscriptStep({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 234 });
      assert.equal(norm.cacheReadTokens, null);
      assert.equal(norm.outputTokens, null);
    } finally {
      svc.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('R1A-04: true cursor incremental sync reads only appended bytes and writes <= 2 rows on large log', () => {
  const dataDir = makeTempDir('r1a-inc-data-');
  const appDir = makeTempDir('r1a-inc-app-');
  const convId = 'big-log-conv';
  const baseTs = Date.parse('2026-12-21T09:00:00Z');
  try {
    const lines = [];
    const pad = 'x'.repeat(25_000);
    for (let i = 1; i <= 210; i++) {
      lines.push({
        step_index: i * 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-helium',
        created_at: new Date(baseTs + i * 2000).toISOString(),
        input_tokens: 100 + i,
        cache_read_tokens: 10_000 + i * 10,
        output_tokens: 50,
        content: i % 5 === 0 ? pad : 'ok',
      });
    }
    const tPath = writeTranscript(appDir, convId, lines);
    const initialSize = fs.statSync(tPath).size;
    assert.ok(initialSize > 1_000_000, 'fixture must exceed 1 MB');

    const svc = createMonitorService({
      dataDir,
      appDataDir: appDir,
      growthAnalyzer: analyzeGrowthBatch,
      cacheDiagnosticsFn: evaluateCacheDiagnostics,
    });
    try {
      svc.syncConversation(convId);
      const firstMetrics = svc.getLastSyncMetrics();
      assert.equal(firstMetrics.mode, 'full');
      assert.equal(firstMetrics.writtenRequestRows, 210);

      // Append 1 new line
      const newLine =
        JSON.stringify({
          step_index: 500,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-helium',
          created_at: new Date(baseTs + 600_000).toISOString(),
          input_tokens: 222,
          cache_read_tokens: 15_000,
          output_tokens: 88,
        }) + '\n';
      fs.appendFileSync(tPath, newLine, 'utf8');
      const dt = new Date(Date.now() + 2000);
      fs.utimesSync(tPath, dt, dt);

      svc.syncConversation(convId);
      const incMetrics = svc.getLastSyncMetrics();
      assert.equal(incMetrics.mode, 'incremental');
      assert.equal(incMetrics.parseReadBytes, Buffer.byteLength(newLine, 'utf8'));
      assert.equal(incMetrics.headCheckReadBytes, 512);
      assert.equal(incMetrics.transcriptReadBytes, incMetrics.parseReadBytes + incMetrics.headCheckReadBytes);
      assert.equal(incMetrics.readBytes, incMetrics.transcriptReadBytes);
      assert.ok(incMetrics.readBytes < 2048, `expected readBytes << fileSize, got ${incMetrics.readBytes}`);
      assert.ok(incMetrics.writtenRequestRows <= 2, `expected writtenRequestRows <= 2, got ${incMetrics.writtenRequestRows}`);

      // Incomplete trailing line must NOT advance offset past valid lines
      const curBefore = svc.store.getCursor(convId).byte_offset;
      fs.appendFileSync(tPath, '{"step_index":502,"type":"PLANNER_RESPO', 'utf8');
      const dt2 = new Date(Date.now() + 4000);
      fs.utimesSync(tPath, dt2, dt2);
      const parsedInc = parseTranscriptIncremental(tPath, curBefore);
      assert.equal(parsedInc.hasIncompleteTail, true);
      assert.equal(parsedInc.nextOffset, curBefore);

      // Truncated file triggers full rebuild with wasTruncated = true
      fs.writeFileSync(
        tPath,
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-helium',
          created_at: new Date(baseTs).toISOString(),
          input_tokens: 10,
          cache_read_tokens: 0,
          output_tokens: 5,
        }) + '\n',
        'utf8'
      );
      const dt3 = new Date(Date.now() + 6000);
      fs.utimesSync(tPath, dt3, dt3);
      svc.syncConversation(convId);
      assert.equal(svc.getLastSyncMetrics().mode, 'full');
      assert.equal(svc.store.getSession(convId).was_truncated, 1);
    } finally {
      svc.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('R1A-05: private marker zero leakage across DB, WAL, RPC, diagnostics, and v1->v3 privacy migration', async () => {
  const dataDir = makeTempDir('r1a-priv-data-');
  const appDir = makeTempDir('r1a-priv-app-');
  const MARKER = 'PRIVATE_PAYLOAD_TOKEN_987';
  const SECRET_PATH = 'C:\\Users\\SecretUser\\client-alpha\\secret.env';
  try {
    // 1. Seed a legacy tainted v1 monitor-cache.sqlite
    const { monitorDir, monitorDbFile } = getDataPaths({ dataDir });
    fs.mkdirSync(monitorDir, { recursive: true });
    const v1 = new DatabaseSync(monitorDbFile);
    v1.exec('PRAGMA journal_mode = WAL;');
    v1.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT);');
    v1.exec("INSERT INTO schema_meta(key, value) VALUES ('schema_version', '1');");
    v1.exec('CREATE TABLE requests (call_uid TEXT PRIMARY KEY, batch_summary_json TEXT);');
    v1.exec(`INSERT INTO requests VALUES ('old:1', 'echo ${MARKER} ${SECRET_PATH}');`);
    v1.close();

    // 2. Seed transcript & vault containing paths, inline commands, and raw tool outputs with private marker
    const convId = 'priv-conv-1';
    const annDir = path.join(appDir, 'annotations');
    fs.mkdirSync(annDir, { recursive: true });
    fs.writeFileSync(path.join(annDir, `${convId}.pbtxt`), `title: "Review /srv/tenant/private.txt echo ${MARKER} ${SECRET_PATH}"\n`, 'utf8');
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
          { name: 'run_command', args: { CommandLine: `echo ${MARKER}`, toolSummary: `Run ${MARKER}` } },
          { name: 'read_file', args: { Path: SECRET_PATH } },
          { name: 'update_steps', args: { steps: [{ title: `Edit ${SECRET_PATH}`, status: 'in_progress' }] } },
        ],
      },
      { step_index: 2, type: 'TOOL_RESULT', source: 'command', content: `output ${MARKER}` },
      { step_index: 3, type: 'TOOL_RESULT', source: 'file', content: `contents ${SECRET_PATH}` },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-helium',
        created_at: new Date(Date.now() + 3000).toISOString(),
        input_tokens: 200,
        cache_read_tokens: 100,
        output_tokens: 30,
      },
    ]);

    const memDir = path.join(dataDir, 'projects', 'demo', 'memories');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, 'note.md'), `---\nkind: decision\ntitle: Review echo ${MARKER}\n---\nCheck ${SECRET_PATH}\n`, 'utf8');

    const svc = createMonitorService({
      dataDir,
      appDataDir: appDir,
      growthAnalyzer: analyzeGrowthBatch,
      vaultReadonlyFn: queryVaultReadonly,
      cacheDiagnosticsFn: evaluateCacheDiagnostics,
    });
    try {
      assert.equal(svc.store.migratedPrivacyV2, true, 'v1 DB must migrate cleanly to v2');
      svc.syncConversation(convId);
      const snap = await svc.getSnapshot({ conversationId: convId });
      const an = await svc.getAnalysis({ conversationId: convId });
      const hist = await svc.getHistory({});
      const vault = await svc.getVaultReadonly({});
      const diag = await svc.maintenance({ action: 'export_diagnostics' });

      // Ensure RPC responses do NOT expose raw dataDir/appDataDir
      assert.equal('appDataDir' in snap, false);
      assert.equal('dataDir' in snap, false);
      assert.equal(snap.isolated, true);
      assert.equal(vault.items[0].rawMarkdown, undefined);

      // Scan ALL RPC outputs
      const rpcBlob = JSON.stringify({ snap, an, hist, vault, diag });
      assert.equal(rpcBlob.includes(MARKER), false, 'RPC outputs must contain 0 AUDIT_PRIVATE_MARKER');
      assert.equal(rpcBlob.includes('SecretUser'), false, 'RPC outputs must contain 0 host secret paths');
      assert.equal(rpcBlob.includes('secret.env'), false, 'RPC outputs must contain 0 secret.env filenames');
    } finally {
      svc.stop();
    }

    // Raw-byte scan of DB and WAL
    for (const f of [monitorDbFile, `${monitorDbFile}-wal`]) {
      if (!fs.existsSync(f)) continue;
      const buf = fs.readFileSync(f);
      assert.equal(buf.includes(Buffer.from(MARKER)), false, `${path.basename(f)} must contain 0 AUDIT_PRIVATE_MARKER`);
      assert.equal(buf.includes(Buffer.from('SecretUser')), false, `${path.basename(f)} must contain 0 SecretUser`);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('R1A-06: SQLite error classification protects busy/perms DBs and strong lock blocks PID-reuse/contention', async () => {
  // 1. Error classifier
  assert.equal(classifySqliteError({ code: 'SQLITE_BUSY', message: 'database is locked' }).corrupt, false);
  assert.equal(classifySqliteError({ code: 'EACCES', message: 'permission denied' }).corrupt, false);
  assert.equal(classifySqliteError({ code: 'ENOSPC', message: 'no space left on device' }).corrupt, false);
  assert.equal(classifySqliteError({ code: 'SQLITE_CORRUPT', message: 'database disk image is malformed' }).corrupt, true);
  assert.equal(classifySqliteError({ code: 'SQLITE_NOTADB', message: 'file is not a database' }).corrupt, true);

  const dataDir = makeTempDir('r1a-lock-');
  try {
    // 2. PID reuse detection via creation time mismatch
    const { monitorDir, monitorLockFile } = getDataPaths({ dataDir });
    fs.mkdirSync(monitorDir, { recursive: true });
    fs.writeFileSync(
      monitorLockFile,
      JSON.stringify({
        pid: 42424,
        mode: 'standalone',
        execHint: 'node',
        processCreationTimeMs: 1_000_000_000_000,
      }),
      'utf8'
    );
    const reuseSt = getStandaloneMonitorStatus({
      dataDir,
      _queryProcessIdentity: () => ({
        alive: true,
        execName: 'node',
        creationTimeMs: 1_700_000_000_000, // completely different start time => PID reused!
      }),
    });
    assert.equal(reuseSt.running, false);
    assert.equal(reuseSt.reason, 'pid_reused_creation_time_mismatch');

    // 3. Exec mismatch detection
    const execSt = getStandaloneMonitorStatus({
      dataDir,
      _queryProcessIdentity: () => ({
        alive: true,
        execName: 'notepad',
        creationTimeMs: 1_000_000_000_000,
      }),
    });
    assert.equal(execSt.running, false);
    assert.equal(execSt.reason, 'pid_reused_exec_mismatch');

    // 4. Fresh 0-byte lock file respected as initializing (grace period)
    fs.writeFileSync(monitorLockFile, '', 'utf8');
    const initSt = getStandaloneMonitorStatus({ dataDir });
    assert.equal(initSt.running, true);
    assert.equal(initSt.reason, 'lock_initializing');
    fs.unlinkSync(monitorLockFile);

    // 5. C-31 deterministic ready-barrier dual-process concurrent race:
    //    both workers reach READY -> parent sends GO simultaneously -> winner holds lock until
    //    parent verifies loser rejection & live lock identity/nonce -> parent allows release -> reacquire succeeds.
    const lockScript = path.resolve('src/core/standalone-lock.mjs').replace(/\\/g, '/');
    const barrierWorkerCode = `
      import { acquireSingleInstanceLock } from 'file:///${lockScript}';
      const wid = Number(process.env.WORKER_ID || 0);
      const dataDir = process.env.LOCK_DATA_DIR;
      let held = null;
      const emit = (obj) => process.stdout.write(JSON.stringify({ workerId: wid, pid: process.pid, ts: Date.now(), ...obj }) + '\\n');
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split(/\\r?\\n/);
        buf = lines.pop() ?? '';
        for (const raw of lines) {
          const cmd = raw.trim();
          if (cmd === 'GO') {
            emit({ event: 'attempt_start' });
            const r = acquireSingleInstanceLock({ dataDir });
            if (r.acquired) {
              held = r;
              emit({ event: 'acquired', nonce: r.lock?.nonce || null, guardMode: r.guardMode || null });
            } else {
              emit({
                event: 'rejected',
                reason: r.reason || null,
                existingPid: r.existingLock?.pid ?? null,
                existingNonce: r.existingLock?.nonce ?? null,
                guardMode: r.guardMode || null,
              });
              process.exit(0);
            }
          } else if (cmd === 'RELEASE') {
            if (held) {
              held.release();
              held = null;
            }
            emit({ event: 'released' });
            process.exit(0);
          }
        }
      });
      emit({ event: 'ready' });
    `;

    const spawnBarrierWorker = (wid) => {
      const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', barrierWorkerCode], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, WORKER_ID: String(wid), LOCK_DATA_DIR: dataDir },
        windowsHide: true,
      });
      const events = [];
      const waiters = [];
      let stderr = '';
      let lineBuf = '';
      let exited = false;
      let exitCode = null;
      let exitSignal = null;
      let resolveExit = null;
      const exitPromise = new Promise((r) => { resolveExit = r; });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        lineBuf += d;
        const parts = lineBuf.split(/\r?\n/);
        lineBuf = parts.pop() ?? '';
        for (const l of parts) {
          if (!l.trim()) continue;
          let parsed;
          try {
            parsed = JSON.parse(l);
          } catch {
            parsed = { event: 'parse_error', raw: l };
          }
          events.push(parsed);
          for (const w of [...waiters]) w(parsed);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr += d; });
      child.once('exit', (code, signal) => {
        exited = true;
        exitCode = code;
        exitSignal = signal;
        for (const w of [...waiters]) w({ event: '_exit', code, signal });
        resolveExit({ code, signal, stderr, events });
      });

      const waitEvent = (pred, timeoutMs = 15_000) =>
        new Promise((resolve, reject) => {
          for (const ev of events) {
            if (pred(ev)) return resolve(ev);
          }
          if (exited) {
            return reject(new Error(`worker ${wid} exited early (code=${exitCode}, signal=${exitSignal}): ${stderr}`));
          }
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(onEv);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new Error(`worker ${wid} timed out waiting for event; events=${JSON.stringify(events)} stderr=${stderr}`));
          }, timeoutMs);
          const onEv = (ev) => {
            if (ev.event === '_exit') {
              clearTimeout(timer);
              const idx = waiters.indexOf(onEv);
              if (idx >= 0) waiters.splice(idx, 1);
              reject(new Error(`worker ${wid} exited unexpectedly (code=${ev.code}, signal=${ev.signal}); events=${JSON.stringify(events)} stderr=${stderr}`));
              return;
            }
            if (pred(ev)) {
              clearTimeout(timer);
              const idx = waiters.indexOf(onEv);
              if (idx >= 0) waiters.splice(idx, 1);
              resolve(ev);
            }
          };
          waiters.push(onEv);
        });

      return {
        wid,
        child,
        events,
        send: (cmd) => child.stdin.write(`${cmd}\n`),
        waitEvent,
        waitExit: (timeoutMs = 10_000) =>
          Promise.race([
            exitPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error(`worker ${wid} exit timeout; stderr=${stderr}`)), timeoutMs)),
          ]),
        killSafe: () => {
          try { if (!exited) child.kill('SIGKILL'); } catch {}
        },
      };
    };

    const w1 = spawnBarrierWorker(1);
    const w2 = spawnBarrierWorker(2);
    const timeline = [];
    try {
      const [ready1, ready2] = await Promise.all([
        w1.waitEvent((e) => e.event === 'ready'),
        w2.waitEvent((e) => e.event === 'ready'),
      ]);
      timeline.push({ phase: 'ready', w1Pid: ready1.pid, w2Pid: ready2.pid, ts: Date.now() });

      const goAtMs = Date.now();
      w1.send('GO');
      w2.send('GO');
      timeline.push({ phase: 'go', ts: goAtMs });

      const [res1, res2] = await Promise.all([
        w1.waitEvent((e) => e.event === 'acquired' || e.event === 'rejected'),
        w2.waitEvent((e) => e.event === 'acquired' || e.event === 'rejected'),
      ]);
      timeline.push({ phase: 'race_settled', res1, res2, ts: Date.now() });

      const results = [
        { worker: w1, res: res1 },
        { worker: w2, res: res2 },
      ];
      const winners = results.filter((x) => x.res.event === 'acquired');
      const losers = results.filter((x) => x.res.event === 'rejected');
      assert.equal(winners.length, 1, `deterministic concurrent lock race must have exactly 1 winner, got ${winners.length}: ${JSON.stringify(timeline)}`);
      assert.equal(losers.length, 1, `deterministic concurrent lock race must have exactly 1 rejected loser, got ${losers.length}`);

      const winner = winners[0];
      const loser = losers[0];
      const loserExit = await loser.worker.waitExit();
      assert.equal(loserExit.code, 0, `rejected loser must exit 0 cleanly, got ${loserExit.code}: ${loserExit.stderr}`);

      // Verify lock is STILL held on disk with exact winner PID & nonce before allowing release
      assert.equal(fs.existsSync(monitorLockFile), true, 'winner lock file must still exist after loser rejection');
      const liveLock = JSON.parse(fs.readFileSync(monitorLockFile, 'utf8'));
      assert.equal(liveLock.pid, winner.res.pid);
      assert.equal(liveLock.nonce, winner.res.nonce);
      assert.equal(loser.res.existingPid, winner.res.pid);
      assert.equal(loser.res.existingNonce, winner.res.nonce);

      // Explicitly authorize winner to release and exit cleanly
      winner.worker.send('RELEASE');
      const relEv = await winner.worker.waitEvent((e) => e.event === 'released');
      const winnerExit = await winner.worker.waitExit();
      assert.equal(winnerExit.code, 0, `winner must exit 0 cleanly, got ${winnerExit.code}: ${winnerExit.stderr}`);
      assert.equal(relEv.ts >= winner.res.ts, true, 'release timestamp must be >= acquired timestamp');
      assert.equal(fs.existsSync(monitorLockFile), false, 'lock file must be cleanly removed after authorized release');

      // Verify another process can cleanly re-acquire after normal release
      const w3 = spawnBarrierWorker(3);
      try {
        await w3.waitEvent((e) => e.event === 'ready');
        w3.send('GO');
        const reAcq = await w3.waitEvent((e) => e.event === 'acquired' || e.event === 'rejected');
        assert.equal(reAcq.event, 'acquired', `re-acquire after clean release must succeed, got ${JSON.stringify(reAcq)}`);
        w3.send('RELEASE');
        await w3.waitEvent((e) => e.event === 'released');
        const w3Exit = await w3.waitExit();
        assert.equal(w3Exit.code, 0);
      } finally {
        w3.killSafe();
      }
      assert.equal(fs.existsSync(monitorLockFile), false, 'lock file must be removed after re-acquire release');
    } finally {
      w1.killSafe();
      w2.killSafe();
    }

    // 6. C-31 natural concurrency stress test: distinguishes legal sequential wins from illegal overlapping holds
    const naturalWorkerCode = `
      import { acquireSingleInstanceLock } from 'file:///${lockScript}';
      const wid = Number(process.env.WORKER_ID || 0);
      const dataDir = process.env.LOCK_DATA_DIR;
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('GO')) {
          const attemptAtMs = Date.now();
          const r = acquireSingleInstanceLock({ dataDir });
          if (r.acquired) {
            const acquiredAtMs = Date.now();
            setTimeout(() => {
              const releasedAtMs = Date.now();
              r.release();
              process.stdout.write(JSON.stringify({
                workerId: wid,
                pid: process.pid,
                attemptAtMs,
                acquired: true,
                acquiredAtMs,
                releasedAtMs,
                nonce: r.lock?.nonce || null,
              }) + '\\n');
              process.exit(0);
            }, 40);
          } else {
            process.stdout.write(JSON.stringify({
              workerId: wid,
              pid: process.pid,
              attemptAtMs,
              acquired: false,
              reason: r.reason || null,
            }) + '\\n');
            process.exit(0);
          }
        }
      });
      process.stdout.write(JSON.stringify({ event: 'ready', workerId: wid }) + '\\n');
    `;

    const natWorkers = [1, 2, 3, 4].map((wid) => {
      const p = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', naturalWorkerCode], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, WORKER_ID: String(wid), LOCK_DATA_DIR: dataDir },
        windowsHide: true,
      });
      let out = '';
      let err = '';
      let readyResolve;
      const readyPromise = new Promise((r) => { readyResolve = r; });
      const donePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try { p.kill('SIGKILL'); } catch {}
          reject(new Error(`natural worker ${wid} timed out; out=${out} err=${err}`));
        }, 15_000);
        p.stdout.setEncoding('utf8');
        p.stdout.on('data', (d) => {
          out += d;
          if (out.includes('"event":"ready"')) readyResolve();
        });
        p.stderr.setEncoding('utf8');
        p.stderr.on('data', (d) => { err += d; });
        p.once('exit', (code, signal) => {
          clearTimeout(timer);
          const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const resultLine = lines.find((l) => l.includes('"acquired":'));
          if (code !== 0 || !resultLine) {
            return reject(new Error(`natural worker ${wid} abnormal exit (code=${code}, signal=${signal}); out=${out} err=${err}`));
          }
          try {
            resolve(JSON.parse(resultLine));
          } catch (e) {
            reject(new Error(`natural worker ${wid} invalid JSON: ${resultLine}`));
          }
        });
      });
      return { p, readyPromise, donePromise };
    });

    try {
      await Promise.all(natWorkers.map((w) => w.readyPromise));
      for (const w of natWorkers) w.p.stdin.write('GO\n');
      const natResults = await Promise.all(natWorkers.map((w) => w.donePromise));
      const natWinners = natResults.filter((r) => r.acquired).sort((a, b) => a.acquiredAtMs - b.acquiredAtMs);
      assert.ok(natWinners.length >= 1, `natural concurrent race must have at least 1 winner: ${JSON.stringify(natResults)}`);
      for (let i = 1; i < natWinners.length; i += 1) {
        const prev = natWinners[i - 1];
        const curr = natWinners[i];
        assert.ok(
          curr.acquiredAtMs >= prev.releasedAtMs,
          `illegal overlapping lock acquisition detected: prev=${JSON.stringify(prev)} curr=${JSON.stringify(curr)}`
        );
      }
      assert.equal(fs.existsSync(monitorLockFile), false, 'natural concurrent race must leave zero lock leftover');
    } finally {
      for (const w of natWorkers) {
        try { if (w.p.exitCode === null) w.p.kill('SIGKILL'); } catch {}
      }
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('R1A-07: true parent-child relay topology, dual hop=1 siblings, negative release, and honest GENERIC fallback', () => {
  const cfgDir = makeTempDir('r1a-relay-cfg-');
  const appDir = makeTempDir('r1a-relay-app-');
  try {
    const hooksDir = path.join(cfgDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, '.context-handoff-chains.json'),
      JSON.stringify({
        chains: [
          {
            chainId: 'ch-fork',
            nodes: [
              { conversationId: 'branch-b', parentConversationId: 'root', hop: 1, startTokens: 250000 },
              { conversationId: 'branch-a', parentConversationId: 'root', hop: 1, startTokens: 20000 },
              { conversationId: 'root', parentConversationId: null, hop: 0, handoffFromTokensByChild: { 'branch-a': 200000 } },
              { conversationId: 'orphan', parentConversationId: 'missing-parent', hop: 2, startTokens: 10000 },
            ],
          },
          {
            chainId: 'ch-legacy-hops',
            hops: [
              { conversationId: 'h0', hop: 0 },
              { conversationId: 'h1', hop: 1 },
            ],
          },
        ],
      }),
      'utf8'
    );

    const metrics = {
      root: { startTokens: 1000, endTokens: 180000, peakTokens: 310000, requestCount: 10 },
      'branch-a': { startTokens: 20000, endTokens: 90000, peakTokens: 95000, requestCount: 5 },
      'branch-b': { startTokens: 250000, endTokens: 260000, peakTokens: 270000, requestCount: 2 },
    };
    const res = readHandoffContext({
      listChains: true,
      pathOpts: { configDir: cfgDir, appDataDir: appDir },
      getNodeMetrics: (id) => metrics[id] || null,
    });
    const fork = res.chains.find((c) => c.chainId === 'ch-fork');
    const rootNode = fork.nodes.find((n) => n.conversationId === 'root');
    const bA = fork.nodes.find((n) => n.conversationId === 'branch-a');
    const bB = fork.nodes.find((n) => n.conversationId === 'branch-b');
    const orphan = fork.nodes.find((n) => n.conversationId === 'orphan');

    assert.equal(rootNode.endTokens, 180000);
    assert.equal(rootNode.peakTokens, 310000, 'endTokens and peakTokens must stay strictly separated');
    assert.equal(bA.releasedTokens, 180000, 'branch_snapshot: 200000 - 20000');
    assert.equal(bA.releaseBasis, 'branch_snapshot');
    assert.equal(bB.releasedTokens, -70000, 'negative releasedTokens must be preserved');
    assert.equal(bB.releaseBasis, 'parent_end_estimate');
    assert.equal(orphan.releasedTokens, null, 'missing parent must NOT fabricate release');
    assert.equal(orphan.releaseBasis, 'unavailable');

    const legacy = res.chains.find((c) => c.chainId === 'ch-legacy-hops');
    const h1 = legacy.nodes.find((n) => n.conversationId === 'h1');
    assert.equal(h1.relationKnown, false, 'legacy hops must NOT guess parent by array index');
    assert.equal(h1.parentConversationId, null);

    // GENERIC pairing: explicit ID match out-of-order => exact; interleaved system msg => batch_fallback
    const idPaired = analyzeGrowthBatch({
      steps: [
        {
          stepIndex: 1,
          type: 'PLANNER_RESPONSE',
          outputTokens: 50,
          toolCalls: [
            { id: 'c1', name: 'read_file', args: { Path: 'F:/x/a.mjs' } },
            { id: 'c2', name: 'run_command', args: { CommandLine: 'git status' } },
          ],
        },
        { stepIndex: 2, type: 'TOOL_RESULT', toolCallId: 'c2', source: 'command', content: 'clean' },
        { stepIndex: 3, type: 'TOOL_RESULT', toolCallId: 'c1', source: 'file', content: 'code', truncatedFields: ['content'] },
        { stepIndex: 4, type: 'PLANNER_RESPONSE', inputTokens: 100, cacheReadTokens: 100, outputTokens: 10 },
      ],
      prevPlannerIdx: 0,
      curPlannerIdx: 3,
      prevPlannerStep: {
        stepIndex: 1,
        type: 'PLANNER_RESPONSE',
        outputTokens: 50,
        toolCalls: [
          { id: 'c1', name: 'read_file', args: { Path: 'F:/x/a.mjs' } },
          { id: 'c2', name: 'run_command', args: { CommandLine: 'git status' } },
        ],
      },
    });
    assert.equal(idPaired.pairingConfidence, 'exact');
    assert.equal(idPaired.outputTruncated, true, 'truncated_fields must set outputTruncated');

    const interleaved = analyzeGrowthBatch({
      steps: [
        { stepIndex: 1, type: 'PLANNER_RESPONSE', outputTokens: 50, toolCalls: [{ name: 'read_file', args: { Path: 'F:/x/a.mjs' } }] },
        { stepIndex: 2, type: 'SYSTEM_MESSAGE', content: 'inject' },
        { stepIndex: 3, type: 'TOOL_RESULT', content: 'resp' },
        { stepIndex: 4, type: 'PLANNER_RESPONSE', inputTokens: 100, cacheReadTokens: 100, outputTokens: 10 },
      ],
      prevPlannerIdx: 0,
      curPlannerIdx: 3,
      prevPlannerStep: { stepIndex: 1, type: 'PLANNER_RESPONSE', outputTokens: 50, toolCalls: [{ name: 'read_file', args: { Path: 'F:/x/a.mjs' } }] },
    });
    assert.equal(interleaved.pairingConfidence, 'batch_fallback', 'interleaved SYSTEM_MESSAGE must degrade to batch_fallback');
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('R1A-08 & R1A-09: 4-state pricing, contextWarningPct clamping, stepsTracker, alerts null vs [], and plugin AGENTS rule audit', async () => {
  // 1. 4-state pricing (verified official Helium rate + unconfigured unknown model contract)
  assert.deepEqual(evaluateCallPricing({ model: 'gemini-4-helium', inputTokens: 1000, cacheReadTokens: 1000, outputTokens: 100 }, DEFAULT_CONFIG), {
    status: 'priced',
    costUsd: 0.002325,
  });
  assert.deepEqual(evaluateCallPricing({ model: 'unconfigured-test-model', inputTokens: 1000, cacheReadTokens: 1000, outputTokens: 100 }, DEFAULT_CONFIG), {
    status: 'unconfigured',
    costUsd: null,
  });
  const cfgCustom = {
    pricing: {
      'free-tier': { input: 0, cacheRead: 0, output: 0, isFree: true },
      'paid-model': { input: 2, cacheRead: 0.5, output: 8 },
    },
  };
  assert.deepEqual(evaluateCallPricing({ model: 'free-tier', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 50 }, cfgCustom), {
    status: 'free',
    costUsd: 0,
  });
  const paidRes = evaluateCallPricing({ model: 'paid-model', inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 100 }, cfgCustom);
  assert.equal(paidRes.status, 'priced');
  assert.equal(paidRes.costUsd, 0.0038);

  // Missing cache field on non-zero cache rate => unconfigured (no fake cost)
  assert.deepEqual(evaluateCallPricing({ model: 'paid-model', inputTokens: 1000, cacheReadTokens: null, outputTokens: 100 }, cfgCustom), {
    status: 'unconfigured',
    costUsd: null,
  });

  // 2. contextWarningPct clamping
  assert.equal(sanitizeMonitorPrefs({ contextWarningPct: 20 }).contextWarningPct, 50);
  assert.equal(sanitizeMonitorPrefs({ contextWarningPct: 99 }).contextWarningPct, 95);
  assert.equal(sanitizeMonitorPrefs({}).contextWarningPct, 75);

  // 3. Partial mixed-model session pricing + stepsTracker + alerts + composition + capabilities
  const dataDir = makeTempDir('r1a-cap-data-');
  const appDir = makeTempDir('r1a-cap-app-');
  const convId = 'cap-conv';
  try {
    writeTranscript(appDir, convId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'paid-model',
        created_at: '2026-12-21T10:00:00Z',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 100,
        duration_ms: 1000,
        tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Step A', status: 'done' }, { title: 'Step B', status: 'in_progress' }] } }],
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-helium',
        created_at: '2026-12-21T10:00:05Z',
        input_tokens: 500,
        cache_read_tokens: 2500,
        output_tokens: 200,
        duration_ms: 4000,
        status: 'DONE',
      },
    ]);
    const svc = createMonitorService({
      dataDir,
      appDataDir: appDir,
      modelPricingFn: (args) => evaluateCallPricing(args, cfgCustom),
    });
    try {
      const emptySnap = await svc.getSnapshot({ conversationId: 'nonexistent-id' });
      assert.equal(emptySnap.current, null);

      const snap = await svc.getSnapshot({ conversationId: convId });
      assert.equal(snap.current.pricingStatus, 'partial');
      assert.equal(snap.current.totalCostUsd, null);
      assert.equal(snap.current.pricedSubtotalUsd, 0.0038);
      assert.equal(snap.current.pricedRequestCount, 1);
      assert.equal(snap.current.latestTps, 50); // 200 / 4s
      assert.equal(snap.current.avgTps, 60); // (100+200) / (1+4)s
      assert.equal(snap.current.stepsTracker.total, 2);
      assert.equal(snap.current.stepsTracker.completed, 1);
      assert.equal(snap.current.stepsTracker.items[1].status, 'active');
      assert.deepEqual(snap.current.capabilities, { capsulePreviewEnabled: false, staticInventoryScanEnabled: false });
      assert.deepEqual(snap.current.composition.measured, { totalContextTokens: 3000, inputTokens: 500, cacheReadTokens: 2500 });
      assert.equal(snap.current.composition.staticInventoryEstimate, null);
      assert.equal(snap.current.composition.unknownResidualTokens, null);
      assert.ok(Array.isArray(snap.current.alerts), 'evaluated alerts must be an array');
    } finally {
      svc.stop();
    }

    // 4. Plugin AGENTS.md explicitly guards ctx_save as manual/opt-in
    const agentsMd = fs.readFileSync(path.resolve('plugin/rules/AGENTS.md'), 'utf8');
    assert.ok(/Manual\/opt-in only/i.test(agentsMd));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});
