#!/usr/bin/env node
/**
 * Acceptance & Wave 2 step-by-step verifier for standalone Antigravity Hub Monitor.
 * Usage:
 *   node --no-warnings scripts/verify-standalone-acceptance.mjs --wave2
 *   node --no-warnings scripts/verify-standalone-acceptance.mjs --full
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { findTranscriptPath, getDataPaths } from '../src/core/paths.mjs';
import { parseTranscriptIncremental } from '../src/core/transcript-parser.mjs';
import { clearNativeStepMetricsCache, loadNativeStepMetricsDetailed } from '../src/core/native-step-metrics.mjs';
import { resolveFollowTarget } from '../src/core/session-tracker.mjs';
import { evaluateCacheDiagnostics } from '../src/core/telemetry/sync-engine.mjs';
import { createMonitorService } from '../src/standalone/monitor-service.mjs';
import { analyzeGrowthBatch } from '../src/standalone/growth-analyzer.mjs';
import { readHandoffContext } from '../src/standalone/handoff-reader.mjs';
import { queryVaultReadonly } from '../src/standalone/vault-readonly.mjs';
import { acquireSingleInstanceLock } from '../src/standalone/single-instance.mjs';
import { openMonitorStore } from '../src/standalone/monitor-store.mjs';
import { createMonitorWatcher } from '../src/standalone/watcher.mjs';

const WAVE2_IDS = [
  '08ab7b3b-af9a-4390-8893-a564e4285563',
  '80d765da-c437-4ea7-aa33-c2d396d302e3',
  '48b2617f-2cde-4f72-acda-4269d19b2247',
  '3c2dec9d-bb88-410e-a9bb-b16692ab0f6c',
  '07488cc5-7e0a-458a-8a11-da7d449e976e',
];

const WAVE2_BASELINE = {
  requests: 268,
  cacheRead: 47_741_828,
  input: 3_683_958,
  output: 530_690,
  midZeroHit: 7,
};

function makeTempDir(prefix) {
  const base = process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\temp' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

async function runWave2Audit() {
  const tmpData = makeTempDir('hub-wave2-audit-');
  const svc = createMonitorService({
    dataDir: tmpData,
    growthAnalyzer: analyzeGrowthBatch,
    handoffReader: readHandoffContext,
    cacheDiagnosticsFn: evaluateCacheDiagnostics,
    vaultReadonlyFn: queryVaultReadonly,
  });

  const totals = { requests: 0, cacheRead: 0, input: 0, output: 0, midZeroHit: 0 };
  const perSession = [];
  const stepDiffs = [];

  try {
    for (const id of WAVE2_IDS) {
      const tPath = findTranscriptPath(id);
      if (!tPath) {
        perSession.push({ conversationId: id, found: false });
        continue;
      }
      const raw = parseTranscriptIncremental(tPath, 0);
      const rawReqs = raw.steps.filter((s) => s.type === 'PLANNER_RESPONSE' && s.inputTokens + s.cacheReadTokens + s.outputTokens > 0);
      svc.syncConversation(id, { force: true });
      const an = await svc.getAnalysis({ conversationId: id });
      const dbReqs = an.steps;

      assert.equal(dbReqs.length, rawReqs.length, `${id}: request count mismatch between store and raw transcript`);
      let sCache = 0;
      let sIn = 0;
      let sOut = 0;
      let sZero = 0;
      for (let i = 0; i < rawReqs.length; i++) {
        const rr = rawReqs[i];
        const dr = dbReqs[i];
        if (rr.stepIndex !== dr.stepIndex || rr.inputTokens !== dr.inputTokens || rr.cacheReadTokens !== dr.cacheReadTokens || rr.outputTokens !== dr.outputTokens) {
          stepDiffs.push({ conversationId: id, idx: i, rawStep: rr.stepIndex, dbStep: dr.stepIndex });
        }
        sCache += dr.cacheReadTokens;
        sIn += dr.inputTokens;
        sOut += dr.outputTokens;
        if (i > 0 && dr.contextTokens > 0 && dr.cacheReadTokens === 0) sZero++;
      }

      totals.requests += dbReqs.length;
      totals.cacheRead += sCache;
      totals.input += sIn;
      totals.output += sOut;
      totals.midZeroHit += sZero;

      perSession.push({
        conversationId: id,
        found: true,
        requests: dbReqs.length,
        inputTokens: sIn,
        cacheReadTokens: sCache,
        outputTokens: sOut,
        weightedCachePct: sIn + sCache > 0 ? Number(((sCache / (sIn + sCache)) * 100).toFixed(2)) : null,
        midZeroHitCount: sZero,
        timingQuality: an.timingQuality,
      });
    }

    const an3c = await svc.getAnalysis({ conversationId: '3c2dec9d-bb88-410e-a9bb-b16692ab0f6c' });
    const targetSteps = [160, 214, 248, 290].map((sn) => {
      const r = an3c.steps.find((x) => x.stepIndex === sn);
      return r
        ? {
            step: sn,
            delta: r.deltaContextTokens,
            input: r.inputTokens,
            cacheRead: r.cacheReadTokens,
            diag: r.cacheDiagCode,
            gapSec: r.gapMsFromPrev != null ? Math.round(r.gapMsFromPrev / 1000) : null,
          }
        : { step: sn, missing: true };
    });

    const weightedPct = totals.input + totals.cacheRead > 0
      ? Number(((totals.cacheRead / (totals.input + totals.cacheRead)) * 100).toFixed(2))
      : null;

    const diffVsBaseline = {
      requests: totals.requests - WAVE2_BASELINE.requests,
      cacheRead: totals.cacheRead - WAVE2_BASELINE.cacheRead,
      input: totals.input - WAVE2_BASELINE.input,
      output: totals.output - WAVE2_BASELINE.output,
      midZeroHit: totals.midZeroHit - WAVE2_BASELINE.midZeroHit,
    };

    const exactMatch =
      diffVsBaseline.requests === 0 &&
      diffVsBaseline.cacheRead === 0 &&
      diffVsBaseline.input === 0 &&
      diffVsBaseline.output === 0 &&
      diffVsBaseline.midZeroHit === 0 &&
      stepDiffs.length === 0;

    return {
      ok: stepDiffs.length === 0,
      exactMatchBaseline: exactMatch,
      totals: { ...totals, weightedCachePct: weightedPct },
      baseline: WAVE2_BASELINE,
      diffVsBaseline,
      stepDiffCount: stepDiffs.length,
      perSession,
      session3cTargets: targetSteps,
      session3cTopUncachedSteps: an3c.uncachedTop.slice(0, 4).map((r) => r.stepIndex),
    };
  } finally {
    svc.stop();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

async function runStabilityFixtures13() {
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push({ name, pass: true });
    } catch (err) {
      results.push({ name, pass: false, error: err?.message || String(err) });
    }
  };

  // 1. Duplicate observation does not double count
  await check('1_duplicate_observation_idempotent', async () => {
    const data = makeTempDir('hub-f1-');
    const app = makeTempDir('hub-f1a-');
    try {
      const logDir = path.join(app, 'brain', 'c1', '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const tp = path.join(logDir, 'transcript.jsonl');
      fs.writeFileSync(tp, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-20T01:00:00Z', usage: { input_tokens: 1000, cache_read_tokens: 0, output_tokens: 50 } }) + '\n');
      const svc = createMonitorService({ dataDir: data, appDataDir: app });
      svc.syncConversation('c1', { force: true });
      svc.syncConversation('c1', { force: true });
      const an = await svc.getAnalysis({ conversationId: 'c1' });
      assert.equal(an.steps.length, 1);
      svc.stop();
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
      fs.rmSync(app, { recursive: true, force: true });
    }
  });

  // 2. Half-line safety
  await check('2_half_line_safe', () => {
    const d = makeTempDir('hub-f2-');
    try {
      const f = path.join(d, 'transcript.jsonl');
      fs.writeFileSync(f, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', usage: { input_tokens: 10 } }) + '\n{"step_index":2');
      const r = parseTranscriptIncremental(f, 0);
      assert.equal(r.steps.length, 1);
      assert.ok(r.nextOffset < r.fileSize);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  // 3. Corrupt JSON line resilience
  await check('3_corrupt_json_line', () => {
    const d = makeTempDir('hub-f3-');
    try {
      const f = path.join(d, 'transcript.jsonl');
      fs.writeFileSync(f, '{broken\n' + JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', usage: { input_tokens: 20 } }) + '\n');
      const r = parseTranscriptIncremental(f, 0);
      assert.equal(r.steps.length, 1);
      assert.equal(r.malformedCount, 1);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  // 4. Truncated file reset
  await check('4_file_truncation_reset', () => {
    const d = makeTempDir('hub-f4-');
    try {
      const f = path.join(d, 'transcript.jsonl');
      fs.writeFileSync(f, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', usage: { input_tokens: 50 } }) + '\n');
      const r = parseTranscriptIncremental(f, 99999);
      assert.equal(r.wasReset, true);
      assert.equal(r.steps.length, 1);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  // 5. Reopen session preserves metrics
  await check('5_reopen_session_persisted', async () => {
    const data = makeTempDir('hub-f5-');
    const app = makeTempDir('hub-f5a-');
    try {
      const logDir = path.join(app, 'brain', 'c5', '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', usage: { input_tokens: 500, cache_read_tokens: 100, output_tokens: 20 } }) + '\n');
      const s1 = createMonitorService({ dataDir: data, appDataDir: app });
      s1.syncConversation('c5', { force: true });
      s1.stop();
      const s2 = createMonitorService({ dataDir: data, appDataDir: app });
      const row = s2.store.getSession('c5');
      assert.equal(row.peak_context_tokens, 600);
      s2.stop();
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
      fs.rmSync(app, { recursive: true, force: true });
    }
  });

  // 6. Multi-session concurrent updates respect view follow mode
  await check('6_multi_session_follow_isolation', () => {
    const res = resolveFollowTarget({
      mode: 'view',
      sessions: [
        { conversationId: 'bg', mtimeMs: 99999, lastViewMs: 1000 },
        { conversationId: 'viewed', mtimeMs: 1000, lastViewMs: 5000 },
      ],
    });
    assert.equal(res.conversationId, 'viewed');
  });

  // 7. Locked / unreadable native DB fail-open
  await check('7_native_db_unreadable_failopen', () => {
    clearNativeStepMetricsCache();
    const app = makeTempDir('hub-f7-');
    try {
      fs.mkdirSync(path.join(app, 'conversations'), { recursive: true });
      fs.writeFileSync(path.join(app, 'conversations', 'bad.db'), 'CORRUPT_DB_BYTES');
      const r = loadNativeStepMetricsDetailed('bad', { appDataDir: app });
      assert.equal(r.map.size, 0);
      assert.equal(r.quality, 'db_unavailable');
    } finally {
      fs.rmSync(app, { recursive: true, force: true });
    }
  });

  // 8. In-place same idx update in native DB
  await check('8_native_db_inplace_same_idx', () => {
    clearNativeStepMetricsCache();
    const app = makeTempDir('hub-f8-');
    try {
      fs.mkdirSync(path.join(app, 'conversations'), { recursive: true });
      const dbp = path.join(app, 'conversations', 'inplace.db');
      const db = new DatabaseSync(dbp);
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); INSERT INTO steps VALUES (1, NULL);');
      db.close();
      const r1 = loadNativeStepMetricsDetailed('inplace', { appDataDir: app });
      assert.equal(r1.map.size, 0);
      // minimal protobuf with createdAt & completedAt
      const encVarint = (n) => {
        let v = BigInt(n);
        const out = [];
        while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
        out.push(Number(v));
        return Buffer.from(out);
      };
      const ts = (ms) => {
        const s = Buffer.concat([Buffer.from([0x08]), encVarint(Math.floor(ms / 1000)), Buffer.from([0x10]), encVarint(0)]);
        return s;
      };
      const b1 = ts(1_760_000_000_000);
      const b7 = ts(1_760_000_002_000);
      const blob = Buffer.concat([Buffer.from([0x0a]), encVarint(b1.length), b1, Buffer.from([0x3a]), encVarint(b7.length), b7]);
      const db2 = new DatabaseSync(dbp);
      db2.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(blob);
      db2.close();
      const t = new Date(Date.now() + 2000);
      fs.utimesSync(dbp, t, t);
      const r2 = loadNativeStepMetricsDetailed('inplace', { appDataDir: app });
      assert.equal(r2.map.has(1), true);
      assert.equal(r2.map.get(1).modelDurationMs, 2000);
    } finally {
      fs.rmSync(app, { recursive: true, force: true });
    }
  });

  // 9. Corrupt monitor-cache.sqlite auto-backup & rebuild
  await check('9_corrupt_index_rebuild', () => {
    const data = makeTempDir('hub-f9-');
    try {
      const dbFile = getDataPaths({ dataDir: data }).monitorDbFile;
      fs.mkdirSync(path.dirname(dbFile), { recursive: true });
      fs.writeFileSync(dbFile, 'BROKEN');
      const st = openMonitorStore({ dataDir: data });
      assert.equal(st.recoveredFromCorrupt, true);
      st.close();
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });

  // 10. Duplicate launch blocked by single-instance lock
  await check('10_duplicate_launch_blocked', () => {
    const data = makeTempDir('hub-f10-');
    try {
      const l1 = acquireSingleInstanceLock({ dataDir: data });
      const l2 = acquireSingleInstanceLock({ dataDir: data });
      assert.equal(l1.acquired, true);
      assert.equal(l2.acquired, false);
      l1.release();
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });

  // 11. Clean exit removes lock and closes watchers
  await check('11_clean_exit_releases_resources', () => {
    const data = makeTempDir('hub-f11-');
    const app = makeTempDir('hub-f11a-');
    try {
      const l = acquireSingleInstanceLock({ dataDir: data });
      const w = createMonitorWatcher({ appDataDir: app });
      w.start();
      w.close();
      l.release();
      assert.equal(w.getWatcherCount(), 0);
      assert.equal(fs.existsSync(l.lockFile), false);
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
      fs.rmSync(app, { recursive: true, force: true });
    }
  });

  // 12. Missing data source degrades gracefully
  await check('12_missing_datasource_graceful', async () => {
    const data = makeTempDir('hub-f12-');
    const app = path.join(data, 'nonexistent-app');
    try {
      const svc = createMonitorService({ dataDir: data, appDataDir: app });
      const snap = await svc.getSnapshot();
      assert.equal(snap.ok, true);
      assert.equal(snap.sessionCount, 0);
      assert.equal(snap.current, null);
      svc.stop();
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });

  // 13. Off-screen window geometry clamp contract
  await check('13_offscreen_geometry_clamp', () => {
    const hostSrc = fs.readFileSync(path.resolve('src/core/win-floating-host.ps1'), 'utf8');
    assert.ok(hostSrc.includes('ClampToWorkingArea'), 'native Win32 host must retain ClampToWorkingArea');
    assert.ok(hostSrc.includes('Screen.PrimaryScreen.WorkingArea'), 'must fall back to primary screen working area');
  });

  const passed = results.filter((r) => r.pass).length;
  return { ok: passed === results.length, passed, total: results.length, results };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const out = {};
  if (args.has('--wave2') || args.has('--full')) {
    out.wave2 = await runWave2Audit();
  }
  if (args.has('--full')) {
    out.stability13 = await runStabilityFixtures13();
  }
  console.log(JSON.stringify(out, null, 2));
  const failed = (out.wave2 && !out.wave2.ok) || (out.stability13 && !out.stability13.ok);
  process.exit(failed ? 1 : 0);
}

main();
