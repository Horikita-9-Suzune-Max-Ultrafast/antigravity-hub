import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeGrowthBatch } from '../src/standalone/growth-analyzer.mjs';
import { evaluateCacheDiagnostics } from '../src/core/telemetry/sync-engine.mjs';

test('growth-analyzer handles mixed batch, truncation markers, and separates prevOutputTokens', () => {
  const steps = [
    {
      stepIndex: 10,
      type: 'PLANNER_RESPONSE',
      outputTokens: 600,
      toolCalls: [
        { name: 'read_file', args: { Path: 'F:/repo/src/a.mjs' } },
        { name: 'read_file', args: { Path: 'F:/repo/src/b.mjs' } },
        { name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Run tests' } },
      ],
    },
    { stepIndex: 11, type: 'TOOL_RESULT', source: 'file', content: 'x'.repeat(4000) + '\n[truncated]' },
    { stepIndex: 12, type: 'TOOL_RESULT', source: 'command', content: 'y'.repeat(1200) },
    { stepIndex: 13, type: 'PLANNER_RESPONSE', inputTokens: 1500, cacheReadTokens: 10000, outputTokens: 100 },
  ];

  const batch = analyzeGrowthBatch({
    steps,
    prevPlannerIdx: 0,
    curPlannerIdx: 3,
    prevPlannerStep: steps[0],
  });
  assert.ok(batch);
  assert.equal(batch.mixedBatch, true);
  assert.equal(batch.outputTruncated, true);
  assert.equal(batch.prevOutputTokens, 600);
  assert.ok(batch.primaryDriver.startsWith('混合批次'));
  assert.equal(batch.touchedFileCount, 2);
  assert.deepEqual(batch.touchedFileExtensions, [{ extension: '.mjs', count: 2 }]);
  assert.equal(JSON.stringify(batch).includes('a.mjs'), false, 'must NOT leak raw basename');
  assert.equal(JSON.stringify(batch).includes('npm test'), false, 'must NOT leak raw command line');
  assert.ok(batch.shares.every((s) => s.estPct != null));
  assert.ok(Array.isArray(batch.batchBreakdown) && batch.batchBreakdown.length > 0);
});

test('evaluateCacheDiagnostics emits all 6 neutral categories without unverified TTL claims', () => {
  const baseTs = Date.parse('2026-12-20T10:00:00Z');

  // 1. first_request
  const d1 = evaluateCacheDiagnostics(null, { seqInConv: 1, contextTokens: 10000, cacheReadTokens: 0, cacheHitRate: 0, tsMs: baseTs });
  assert.equal(d1.code, 'first_request');

  // 2. model_changed
  const d2 = evaluateCacheDiagnostics(
    { seqInConv: 2, model: 'gemini-4-neon', contextTokens: 50000, cacheReadTokens: 48000, cacheHitRate: 0.96, tsMs: baseTs },
    { seqInConv: 3, model: 'gemini-4-helium', contextTokens: 51000, cacheReadTokens: 0, cacheHitRate: 0, tsMs: baseTs + 5000 }
  );
  assert.equal(d2.code, 'model_changed');

  // 3. context_shrunk
  const d3 = evaluateCacheDiagnostics(
    { seqInConv: 3, model: 'gemini-4-helium', contextTokens: 200000, cacheReadTokens: 190000, cacheHitRate: 0.95, tsMs: baseTs },
    { seqInConv: 4, model: 'gemini-4-helium', contextTokens: 40000, cacheReadTokens: 0, cacheHitRate: 0, tsMs: baseTs + 5000 }
  );
  assert.equal(d3.code, 'context_shrunk');

  // 4. long_idle_gap (>= 5 min)
  const d4 = evaluateCacheDiagnostics(
    { seqInConv: 4, model: 'gemini-4-helium', contextTokens: 100000, cacheReadTokens: 95000, cacheHitRate: 0.95, tsMs: baseTs },
    { seqInConv: 5, model: 'gemini-4-helium', contextTokens: 101000, cacheReadTokens: 0, cacheHitRate: 0, tsMs: baseTs + 6 * 60 * 1000 }
  );
  assert.equal(d4.code, 'long_idle_gap');
  assert.ok(d4.note.includes('非确定 TTL'));

  // 5. short_gap_miss_unknown (e.g. Step 160: +608 delta, huge uncached input)
  const d5 = evaluateCacheDiagnostics(
    { seqInConv: 5, model: 'gemini-4-helium', contextTokens: 241802, cacheReadTokens: 230000, cacheHitRate: 0.95, tsMs: baseTs },
    { seqInConv: 6, model: 'gemini-4-helium', contextTokens: 242410, cacheReadTokens: 0, cacheHitRate: 0, tsMs: baseTs + 12000 }
  );
  assert.equal(d5.code, 'short_gap_miss_unknown');
  assert.ok(d5.note.includes('不代表本地插件故障'));

  // 6. insufficient_data
  const d6 = evaluateCacheDiagnostics(
    { seqInConv: 6, model: 'gemini-4-helium', contextTokens: 10000, cacheReadTokens: 9000, cacheHitRate: 0.9, tsMs: 0 },
    { seqInConv: 7, model: 'gemini-4-helium', contextTokens: 11000, cacheReadTokens: 0, cacheHitRate: 0, tsMs: baseTs },
    { wasTruncated: true }
  );
  assert.equal(d6.code, 'insufficient_data');
});
