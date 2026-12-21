import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMonitorWatcher } from '../src/standalone/watcher.mjs';
import { parseTranscriptIncremental } from '../src/core/transcript-parser.mjs';

function makeTempDir(prefix) {
  const base = process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\temp' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

test('watcher enforces bounded handle count (<= 4) and cleans up on close', () => {
  const appDir = makeTempDir('hub-watch-');
  try {
    fs.mkdirSync(path.join(appDir, 'annotations'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'brain', 'c1', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'conversations'), { recursive: true });
    const tPath = path.join(appDir, 'brain', 'c1', '.system_generated', 'logs', 'transcript.jsonl');
    const dbPath = path.join(appDir, 'conversations', 'c1.db');
    fs.writeFileSync(tPath, '', 'utf8');
    fs.writeFileSync(dbPath, '', 'utf8');

    const w = createMonitorWatcher({ appDataDir: appDir, pollIntervalMs: 30000 });
    w.start();
    w.setActiveTarget('c1', tPath, dbPath);
    assert.ok(w.getWatcherCount() <= 4, `expected <=4 watchers, got ${w.getWatcherCount()}`);
    assert.equal(w.getWatcherCount(), 4);

    // Switching target closes old dynamic handles rather than leaking
    fs.mkdirSync(path.join(appDir, 'brain', 'c2', '.system_generated', 'logs'), { recursive: true });
    const tPath2 = path.join(appDir, 'brain', 'c2', '.system_generated', 'logs', 'transcript.jsonl');
    fs.writeFileSync(tPath2, '', 'utf8');
    w.setActiveTarget('c2', tPath2, dbPath);
    assert.ok(w.getWatcherCount() <= 4);

    w.close();
    assert.equal(w.getWatcherCount(), 0);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('parseTranscriptIncremental handles half-lines, corrupt JSON, and file truncation', () => {
  const dir = makeTempDir('hub-parse-');
  try {
    const f = path.join(dir, 'transcript.jsonl');
    const good1 = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-20T00:00:00Z', usage: { input_tokens: 100, cache_read_tokens: 0, output_tokens: 20 } });
    const half = '{"step_index":2,"type":"PLANNER_RESPO';
    fs.writeFileSync(f, `${good1}\n{bad json\n${half}`, 'utf8');

    const r1 = parseTranscriptIncremental(f, 0);
    assert.equal(r1.steps.length, 1);
    assert.equal(r1.malformedCount, 1);
    assert.equal(r1.wasReset, false);
    // Offset must stop before half-line
    assert.ok(r1.nextOffset < r1.fileSize);

    // Complete line 2
    fs.writeFileSync(f, `${good1}\n{bad json\n${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', usage: { input_tokens: 50, cache_read_tokens: 100, output_tokens: 10 } })}\n`, 'utf8');
    const r2 = parseTranscriptIncremental(f, r1.nextOffset);
    assert.equal(r2.steps.length, 1);
    assert.equal(r2.steps[0].stepIndex, 2);

    // Truncate file smaller than previous offset -> must reset & report wasReset=true
    fs.writeFileSync(f, `${good1}\n`, 'utf8');
    const r3 = parseTranscriptIncremental(f, r2.nextOffset);
    assert.equal(r3.wasReset, true);
    assert.equal(r3.truncated, true);
    assert.equal(r3.steps.length, 1);
    assert.equal(r3.steps[0].stepIndex, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
