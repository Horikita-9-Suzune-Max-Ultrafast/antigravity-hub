import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDataPaths } from '../src/core/paths.mjs';
import {
  clearNativeStepMetricsCache,
  loadNativeStepMetricsDetailed,
} from '../src/core/native-step-metrics.mjs';
import {
  acquireSingleInstanceLock,
  getStandaloneMonitorStatus,
} from '../src/standalone/single-instance.mjs';
import {
  openMonitorStore,
  loadMonitorPrefs,
  saveMonitorPrefs,
} from '../src/standalone/monitor-store.mjs';

function makeTempDir(prefix) {
  const base = process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\temp' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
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

test('Phase 0: paths.mjs exposes isolated monitor paths without touching legacy keys', () => {
  const root = makeTempDir('hub-p0-paths-');
  try {
    const p = getDataPaths({ dataDir: root });
    assert.equal(p.dbFile, path.join(root, 'index.sqlite'));
    assert.equal(p.configFile, path.join(root, 'config.json'));
    assert.equal(p.monitorDir, path.join(root, 'monitor'));
    assert.equal(p.monitorDbFile, path.join(root, 'monitor', 'monitor-cache.sqlite'));
    assert.equal(p.monitorPrefsFile, path.join(root, 'monitor', 'prefs.json'));
    assert.equal(p.monitorLockFile, path.join(root, 'monitor', 'runtime.lock'));
    assert.equal(p.standaloneWebView2Dir, path.join(root, 'runtime', 'webview2-standalone'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 0: native-step-metrics detects in-place metadata updates and DB shrink rebuild', () => {
  clearNativeStepMetricsCache();
  const appDir = makeTempDir('hub-p0-native-');
  try {
    const convDir = path.join(appDir, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const convId = 'test-inplace-conv';
    const dbPath = path.join(convDir, `${convId}.db`);

    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');

    const base = 1_760_000_000_000;
    // Step 1 starts with NULL metadata, Step 2 starts with partial (no completedAt / no usage)
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, null);
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(
      2,
      encodeMetadataBlob({ createdAtMs: base, firstTokenAtMs: base + 500 })
    );
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(
      3,
      encodeMetadataBlob({
        createdAtMs: base + 2000,
        firstTokenAtMs: base + 2400,
        completedAtMs: base + 4000,
        thinkTok: 120,
        contentTok: 280,
      })
    );
    db.close();

    const r1 = loadNativeStepMetricsDetailed(convId, { appDataDir: appDir });
    assert.equal(r1.map.has(1), false);
    assert.equal(r1.map.has(3), true);
    assert.equal(r1.quality, 'native_db_full'); // step 3 is only parsed entry

    // In-place update on same idx=1 and idx=2 without increasing maxIdx!
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(
      encodeMetadataBlob({
        createdAtMs: base,
        firstTokenAtMs: base + 300,
        completedAtMs: base + 1200,
        thinkTok: 50,
        contentTok: 150,
      })
    );
    db2.prepare('UPDATE steps SET metadata = ? WHERE idx = 2').run(
      encodeMetadataBlob({
        createdAtMs: base,
        firstTokenAtMs: base + 500,
        completedAtMs: base + 1500,
        thinkTok: 80,
        contentTok: 120,
      })
    );
    db2.close();
    // Bump mtime to guarantee stat signature change on fast FS
    const nowPlus = new Date(Date.now() + 2000);
    fs.utimesSync(dbPath, nowPlus, nowPlus);

    const r2 = loadNativeStepMetricsDetailed(convId, { appDataDir: appDir });
    assert.equal(r2.map.has(1), true, 'in-place update of NULL idx=1 must be picked up');
    assert.equal(r2.map.has(2), true, 'in-place update of partial idx=2 must be picked up');
    assert.equal(r2.map.get(1).thinkingTokens, 50);
    assert.equal(r2.map.get(2).ttftMs, 500);
    assert.equal(r2.map.get(2).modelDurationMs, 1500);
    assert.equal(r2.quality, 'native_db_full');
  } finally {
    clearNativeStepMetricsCache();
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('Phase 0: monitor-store isolates SQLite, maps legacy kv->elapsed, and recovers from corrupt DB', () => {
  const dataDir = makeTempDir('hub-p0-store-');
  try {
    // Seed legacy config.json (must NOT be modified)
    const legacyCfg = {
      theme: 'dark',
      miniBarModules: ['context', 'kv', 'tps'],
      miniBarWidth: 744,
      popout: { windowMode: 'orb', size: '500x700' },
    };
    const cfgPath = path.join(dataDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(legacyCfg, null, 2), 'utf8');
    const cfgBefore = fs.readFileSync(cfgPath, 'utf8');

    const prefs = loadMonitorPrefs({ dataDir });
    assert.deepEqual(prefs.miniBarModules, ['context', 'elapsed', 'tps']);
    assert.equal(prefs.theme, 'dark');
    assert.equal(prefs.popout.windowMode, 'orb');

    saveMonitorPrefs({ followMode: 'recent' }, { dataDir });
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), cfgBefore, 'legacy config.json must stay untouched');

    const store = openMonitorStore({ dataDir });
    store.upsertSession({ conversationId: 'c1', title: 'Test', requestCount: 1, peakContextTokens: 1000 });
    store.upsertRequests([
      {
        conversationId: 'c1',
        stepIndex: 1,
        seqInConv: 1,
        inputTokens: 1000,
        cacheReadTokens: 0,
        outputTokens: 100,
        contextTokens: 1000,
        timingSource: 'native_db',
        durationMs: 1200,
        ttftMs: 400,
      },
    ]);
    // Lower priority fallback must NOT overwrite native_db timing
    store.upsertRequests([
      {
        conversationId: 'c1',
        stepIndex: 1,
        seqInConv: 1,
        inputTokens: 1000,
        cacheReadTokens: 0,
        outputTokens: 100,
        contextTokens: 1000,
        timingSource: 'transcript_fallback',
        durationMs: 9999,
        ttftMs: null,
      },
    ]);
    const rows = store.getRequests('c1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].timing_source, 'native_db');
    assert.equal(rows[0].duration_ms, 1200);
    store.close();

    // Corrupt DB recovery test
    const dbFile = getDataPaths({ dataDir }).monitorDbFile;
    fs.writeFileSync(dbFile, 'NOT A SQLITE DATABASE', 'utf8');
    const store2 = openMonitorStore({ dataDir });
    assert.equal(store2.recoveredFromCorrupt, true);
    assert.ok(store2.backupPath && fs.existsSync(store2.backupPath));
    assert.equal(store2.getStats().sessionCount, 0);
    store2.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Phase 0: single-instance lock blocks duplicates and cleans stale locks', () => {
  const dataDir = makeTempDir('hub-p0-lock-');
  try {
    const l1 = acquireSingleInstanceLock({ dataDir, version: '1.7.3' });
    assert.equal(l1.acquired, true);
    const st = getStandaloneMonitorStatus({ dataDir });
    assert.equal(st.running, true);
    assert.equal('token' in st.lock, false, 'lock must never store HTTP token');

    const l2 = acquireSingleInstanceLock({ dataDir, version: '1.7.3' });
    assert.equal(l2.acquired, false);

    l1.release();
    assert.equal(getStandaloneMonitorStatus({ dataDir }).running, false);

    // Write stale lock with non-existent PID
    fs.mkdirSync(path.dirname(l1.lockFile), { recursive: true });
    fs.writeFileSync(l1.lockFile, JSON.stringify({ pid: 999999, mode: 'standalone', startedAtMs: 1 }), 'utf8');
    const l3 = acquireSingleInstanceLock({ dataDir, version: '1.7.3' });
    assert.equal(l3.acquired, true);
    l3.release();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
