import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getTranscriptAnalysis, clearTranscriptCache } from '../src/core/transcript-parser.mjs';
import { inspectContext } from '../src/core/context-inspector.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('transcript parser extracts update_steps & update_focus incrementally and context inspector exposes stepsTracker', () => {
  clearTranscriptCache();
  const root = makeTmpDir('cc-steps-');
  const appDataDir = path.join(root, 'antigravity');
  const dataDir = path.join(root, 'data');
  const workspaceDir = path.join(root, 'workspace');
  const convId = '11111111-2222-3333-4444-555555555555';
  const logsDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  const line1 = JSON.stringify({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-28T13:00:00Z',
    model: 'gemini-4-neon-medium',
    input_tokens: 1000,
    cache_read_tokens: 4000,
    output_tokens: 200,
    tool_calls: [
      {
        name: 'update_steps',
        args: {
          steps: JSON.stringify([
            { title: 'Inspect baseline', status: 'in_progress' },
            { title: 'Build UI', status: 'pending' },
          ]),
        },
      },
      {
        name: 'update_focus',
        args: { focus: '"Checking baseline metrics"' },
      },
    ],
  });
  fs.writeFileSync(transcriptPath, line1 + '\n', 'utf8');

  const analysis1 = getTranscriptAnalysis(transcriptPath);
  assert.equal(analysis1.acc.stepsTracker.steps.length, 2);
  assert.equal(analysis1.acc.stepsTracker.steps[0].status, 'in_progress');
  assert.equal(analysis1.acc.stepsTracker.focus, 'Checking baseline metrics');
  assert.equal(analysis1.acc.stepsTracker.updateCount, 1);

  const ctx1 = inspectContext(
    { conversationId: convId, followActive: false, projectDir: workspaceDir },
    { appDataDir, dataDir, projectDir: workspaceDir }
  );
  assert.equal(ctx1.stepsTracker.hasSteps, true);
  assert.equal(ctx1.stepsTracker.doneCount, 0);
  assert.equal(ctx1.stepsTracker.inProgressCount, 1);
  assert.equal(ctx1.stepsTracker.totalCount, 2);
  assert.equal(ctx1.stepsTracker.focus, 'Checking baseline metrics');

  // Append an incremental update_steps call
  const line2 = JSON.stringify({
    step_index: 2,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-28T13:03:00Z',
    model: 'gemini-4-neon-medium',
    input_tokens: 1200,
    cache_read_tokens: 5000,
    output_tokens: 250,
    tool_calls: [
      {
        name: 'update_steps',
        args: {
          steps: JSON.stringify([
            { title: 'Inspect baseline', status: 'done' },
            { title: 'Build UI', status: 'done' },
          ]),
        },
      },
    ],
  });
  fs.appendFileSync(transcriptPath, line2 + '\n', 'utf8');

  const ctx2 = inspectContext(
    { conversationId: convId, followActive: false, projectDir: workspaceDir },
    { appDataDir, dataDir, projectDir: workspaceDir }
  );
  assert.equal(ctx2.stepsTracker.doneCount, 2);
  assert.equal(ctx2.stepsTracker.inProgressCount, 0);
  assert.equal(ctx2.stepsTracker.updateCount, 2);
  assert.notEqual(ctx2.rev, ctx1.rev, 'rev must change when update_steps advances');
  assert.equal(ctx2.stepsTracker.updatedAtMs - ctx2.stepsTracker.startedAtMs, 180_000);
});
