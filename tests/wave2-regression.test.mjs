import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findTranscriptPath } from '../src/core/paths.mjs';
import { createMonitorService } from '../src/standalone/monitor-service.mjs';
import { analyzeGrowthBatch } from '../src/standalone/growth-analyzer.mjs';
import { readHandoffContext } from '../src/standalone/handoff-reader.mjs';
import { evaluateCacheDiagnostics } from '../src/core/telemetry/sync-engine.mjs';

const WAVE2_IDS = [
  '08ab7b3b-af9a-4390-8893-a564e4285563',
  '80d765da-c437-4ea7-aa33-c2d396d302e3',
  '48b2617f-2cde-4f72-acda-4269d19b2247',
  '3c2dec9d-bb88-410e-a9bb-b16692ab0f6c',
  '07488cc5-7e0a-458a-8a11-da7d449e976e',
];

const hasAllWave2 = WAVE2_IDS.every((id) => Boolean(findTranscriptPath(id)));

test('Wave 2 read-only regression: 5-session totals and 3c2dec9d uncached spike ranking', { skip: !hasAllWave2 }, async () => {
  const base = process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\temp' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(base, 'hub-w2-test-'));
  const svc = createMonitorService({
    dataDir,
    growthAnalyzer: analyzeGrowthBatch,
    handoffReader: readHandoffContext,
    cacheDiagnosticsFn: evaluateCacheDiagnostics,
  });
  try {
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
        cacheRead += s.cacheReadTokens;
        input += s.inputTokens;
        output += s.outputTokens;
        if (s.isZeroHit) midZero++;
      }
    }
    assert.equal(reqs, 268);
    assert.equal(cacheRead, 47_741_828);
    assert.equal(input, 3_683_958);
    assert.equal(output, 530_690);
    assert.equal(midZero, 7);

    const an3c = await svc.getAnalysis({ conversationId: '3c2dec9d-bb88-410e-a9bb-b16692ab0f6c' });
    assert.deepEqual(
      an3c.uncachedTop.slice(0, 4).map((r) => r.stepIndex),
      [290, 248, 214, 160]
    );
    for (const sn of [160, 214, 248, 290]) {
      const row = an3c.steps.find((x) => x.stepIndex === sn);
      assert.equal(row.cacheDiagCode, 'short_gap_miss_unknown');
    }
  } finally {
    svc.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
