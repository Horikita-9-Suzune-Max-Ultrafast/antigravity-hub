import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyAuditAction,
  parseAuditLogChunk,
  syncAuditMonitorLog,
  queryAuditStats,
} from '../src/core/telemetry/audit-monitor.mjs';
import { getUsageStats } from '../src/core/telemetry.mjs';
import { closeIndexDb, rebuildIndex, upsertCallRow, withIndexDb } from '../src/core/index-db.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildSampleLog() {
  return [
    'ERROR: logging before google.Init: I1129 10:36:25.122480    5928 runner.go:507] Monitor sir_flash_lite SKIPPED',
    'ERROR: logging before google.Init: I1129 10:36:28.712423    5968 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=2.35ms',
    'ERROR: logging before google.Init: I1129 10:36:29.825465    5979 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation',
    'ERROR: logging before google.Init: I1129 10:36:30.166504    5979 llm_monitor.go:636] LLM Monitor sir_flash_lite: Trajectory formatted, length: 14000',
    'ERROR: logging before google.Init: I1129 10:36:30.166504    5979 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
    'ERROR: logging before google.Init: I1129 10:36:31.315290    5979 llm_monitor.go:731] LLM Monitor sir_flash_lite: LLM response received, length: 175',
    'ERROR: logging before google.Init: I1129 10:36:31.315290    5979 llm_monitor.go:785] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: true, Severity: 1, Confidence: 0.8',
    'ERROR: logging before google.Init: I1129 10:36:31.315290    5970 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=true, reason="The agent is executing `git commit` to commit changes to main branch", duration=1.489s',
    'ERROR: logging before google.Init: I1129 10:36:42.090519    6630 llm_monitor.go:349] LLM Monitor severe_internal_risks_agy: Starting evaluation',
    'ERROR: logging before google.Init: I1129 10:36:42.102499    6630 llm_monitor.go:636] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 280000',
    'ERROR: logging before google.Init: I1129 10:36:42.102499    6630 llm_monitor.go:712] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)',
    'ERROR: logging before google.Init: I1129 10:36:46.571207    6630 llm_monitor.go:731] LLM Monitor severe_internal_risks_agy: LLM response received, length: 35',
    'ERROR: logging before google.Init: I1129 10:36:46.571207    6630 llm_monitor.go:785] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false, Severity: 0, Confidence: 0',
    'ERROR: logging before google.Init: I1129 10:36:46.571207    6622 runner.go:961] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="", duration=4.4809486s',
    '',
  ].join('\n');
}

test('audit-monitor: parses lite & heavy evaluations, skips SKIPPED & non-LLM rule monitors, and classifies actions', () => {
  const refDate = new Date(2026, 10, 29, 12, 0, 0);
  const events = parseAuditLogChunk(buildSampleLog(), { refDate });

  // agy_tool_safety has no LLM Monitor prelude and must be excluded
  assert.equal(events.length, 2);
  const [lite, heavy] = events;

  assert.equal(lite.monitor, 'sir_flash_lite');
  assert.equal(lite.tier, 'lite');
  assert.equal(lite.chars, 14000);
  assert.equal(lite.estInputTokens, 4000);
  assert.equal(lite.estOutputTokens, 50);
  assert.equal(lite.triggered, true);
  assert.equal(lite.category, 'git');
  assert.equal(lite.durationMs, 1489);

  assert.equal(heavy.monitor, 'severe_internal_risks_agy');
  assert.equal(heavy.tier, 'heavy');
  assert.equal(heavy.model, 'gemini-4-hydrogen-sonar');
  assert.equal(heavy.chars, 280000);
  assert.equal(heavy.estInputTokens, 80000);
  assert.equal(heavy.triggered, false);
  assert.equal(heavy.durationMs, 4481);

  assert.equal(classifyAuditAction('inspects .collab/agentline.json config'), 'config');
  assert.equal(classifyAuditAction('invokes the swarm tool'), 'swarm');
  assert.equal(classifyAuditAction('running a PowerShell script via run_command'), 'command');
  assert.equal(classifyAuditAction('edits stage-presenter.ts'), 'edit');
  assert.equal(classifyAuditAction('invokes MCP tool'), 'mcp');
});

test('audit-monitor: incremental sync, truncation reset, SQLite rebuild, and all-model share scope in getUsageStats', () => {
  const tmp = makeTempDir('ctx-audit-');
  const dataDir = path.join(tmp, 'data');
  const logPath = path.join(tmp, 'language_server.log');
  const opts = { dataDir, auditLogPath: logPath, keepOpen: false };

  try {
    // Missing log fails open gracefully
    const empty = queryAuditStats(0, 100000, opts);
    assert.equal(empty.available, false);
    assert.equal(empty.liteRuns, 0);
    assert.equal(empty.heavyRuns, 0);

    // First sync (2 LLM events; agy_tool_safety excluded)
    fs.writeFileSync(logPath, buildSampleLog(), 'utf8');
    const s1 = syncAuditMonitorLog(opts);
    assert.equal(s1.available, true);
    assert.equal(s1.syncedNew, 2);

    // Second sync with no new data produces 0 new events
    const s2 = syncAuditMonitorLog(opts);
    assert.equal(s2.syncedNew, 0);

    // Simulate Antigravity restart truncating language_server.log with a new event
    const rotated = [
      'ERROR: logging before google.Init: I1129 14:10:00.000000    9001 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation',
      'ERROR: logging before google.Init: I1129 14:10:00.100000    9001 llm_monitor.go:636] LLM Monitor sir_flash_lite: Trajectory formatted, length: 7000',
      'ERROR: logging before google.Init: I1129 14:10:01.000000    9002 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="", duration=900ms',
      '',
    ].join('\n');
    fs.writeFileSync(logPath, rotated, 'utf8');
    const s3 = syncAuditMonitorLog(opts);
    assert.equal(s3.syncedNew, 1);

    // Historical events survive truncation AND SQLite rebuild from JSONL truth-source
    closeIndexDb();
    rebuildIndex(opts);

    // Insert two foreground models (one large, one small) to verify all-model denominator when filtering
    withIndexDb(opts, (db) => {
      upsertCallRow(db, {
        callUid: 'fg-large',
        conversationId: 'conv-1',
        rootConversationId: 'conv-1',
        agentType: 'main',
        agentTag: '主',
        stepIndex: 1,
        model: 'gemini-4-neon-medium',
        tsMs: Date.now(),
        durationMs: 1200,
        inputTokens: 400000,
        cacheReadTokens: 1000000,
        outputTokens: 5000,
        contextTokens: 1400000,
      });
      upsertCallRow(db, {
        callUid: 'fg-small',
        conversationId: 'conv-1',
        rootConversationId: 'conv-1',
        agentType: 'main',
        agentTag: '主',
        stepIndex: 2,
        model: 'gemini-4-flash',
        tsMs: Date.now(),
        durationMs: 500,
        inputTokens: 1000,
        cacheReadTokens: 0,
        outputTokens: 200,
        contextTokens: 1000,
      });
    });

    const usageAll = getUsageStats({ range: 'all' }, opts);
    assert.ok(usageAll.backgroundAudit);
    assert.equal(usageAll.backgroundAudit.liteRuns, 2);
    assert.equal(usageAll.backgroundAudit.liteEscalations, 1);
    assert.equal(usageAll.backgroundAudit.escalationRate, 50);
    assert.equal(usageAll.backgroundAudit.heavyRuns, 1);
    assert.equal(usageAll.backgroundAudit.heavyTriggered, 0);
    assert.equal(usageAll.backgroundAudit.falsePositiveRate, 100);
    assert.equal(usageAll.backgroundAudit.heavyMaxChars, 280000);
    assert.equal(usageAll.backgroundAudit.suggestHandoff, true);
    assert.ok(usageAll.backgroundAudit.shareOfUncachedInputPct > 15);
    assert.deepEqual(usageAll.backgroundAudit.byCategory, [{ category: 'git', count: 1 }]);

    // Filtering by a low-volume model must keep shareOfUncachedInputPct on all-model scope
    const usageFiltered = getUsageStats({ range: 'all', modelFilter: 'gemini-4-flash' }, opts);
    assert.equal(usageFiltered.inputTokens, 1000);
    assert.equal(
      usageFiltered.backgroundAudit.shareOfUncachedInputPct,
      usageAll.backgroundAudit.shareOfUncachedInputPct
    );
  } finally {
    closeIndexDb();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('audit-monitor: preserves in-flight pending chars across split incremental polls and chunked reads', () => {
  const tmp = makeTempDir('ctx-audit-split-');
  const dataDir = path.join(tmp, 'data');
  const logPath = path.join(tmp, 'language_server.log');
  const opts = { dataDir, auditLogPath: logPath, keepOpen: false, chunkBytes: 256 };

  try {
    // Poll 1: Starting evaluation + Trajectory formatted arrive before FINISHED
    const part1 = [
      'ERROR: logging before google.Init: I1130 15:50:00.010000    7701 llm_monitor.go:349] LLM Monitor severe_internal_risks_agy: Starting evaluation',
      'ERROR: logging before google.Init: I1130 15:50:00.025000    7701 llm_monitor.go:636] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 294000',
      'ERROR: logging before google.Init: I1130 15:50:00.030000    7701 llm_monitor.go:712] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)',
      '',
    ].join('\n');
    fs.writeFileSync(logPath, part1, 'utf8');
    const s1 = syncAuditMonitorLog(opts);
    assert.equal(s1.syncedNew, 0);

    // Poll 2: 5 seconds later, response and FINISHED arrive
    const part2 = [
      'ERROR: logging before google.Init: I1130 15:50:04.800000    7701 llm_monitor.go:731] LLM Monitor severe_internal_risks_agy: LLM response received, length: 42',
      'ERROR: logging before google.Init: I1130 15:50:04.801000    7701 llm_monitor.go:785] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false, Severity: 0, Confidence: 0',
      'ERROR: logging before google.Init: I1130 15:50:04.802000    7705 runner.go:961] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="", duration=4.79s',
      '',
    ].join('\n');
    fs.appendFileSync(logPath, part2, 'utf8');
    const s2 = syncAuditMonitorLog(opts);
    assert.equal(s2.syncedNew, 1);

    const stats = queryAuditStats(0, 100000, opts);
    assert.equal(stats.heavyRuns, 1);
    assert.equal(stats.heavyChars, 294000);
    assert.equal(stats.heavyMaxChars, 294000);
    assert.equal(stats.heavyAvgChars, 294000);
    assert.equal(stats.heavyEstTokens, Math.round(294000 / 3.5) + Math.round(42 / 3.5));
  } finally {
    closeIndexDb();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('audit-monitor: hygiene check (zero middle-dot characters)', () => {
  const src = fs.readFileSync(path.resolve('src/core/telemetry/audit-monitor.mjs'), 'utf8');
  assert.equal(src.includes('\u00b7'), false, 'audit-monitor.mjs must not contain middle-dot characters');
});
