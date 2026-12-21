import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readHandoffContext } from '../src/standalone/handoff-reader.mjs';

function makeTempDir(prefix) {
  const base = process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\temp' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

test('handoff-reader reads dynamic thresholds and strict chain topology without title merging', () => {
  const cfgDir = makeTempDir('hub-hnd-cfg-');
  const appDir = makeTempDir('hub-hnd-app-');
  try {
    const hooksDir = path.join(cfgDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, 'context-handoff.config.json'),
      JSON.stringify({
        softThresholdPct: 70,
        hardThresholdPct: 82,
        emergencyTerminatePct: 90,
        maxHops: 5,
        modelContextLimits: { 'gemini-4-helium': 512000 },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(hooksDir, '.context-handoff-chains.json'),
      JSON.stringify({
        chains: [
          {
            chainId: 'ch-alpha',
            nodes: [
              { conversationId: 'conv-0', hop: 0, childConversationId: 'conv-1', beforeTokens: 372000, afterTokens: 18000, triggerPct: 72.6 },
              { conversationId: 'conv-1', hop: 1, parentConversationId: 'conv-0', beforeTokens: 372000, afterTokens: 18000 },
            ],
          },
        ],
      }),
      'utf8'
    );

    const res = readHandoffContext({ conversationId: 'conv-1', pathOpts: { configDir: cfgDir, appDataDir: appDir } });
    assert.equal(res.configFound, true);
    assert.equal(res.thresholds.softPct, 70);
    assert.equal(res.thresholds.hardPct, 82);
    assert.equal(res.thresholds.emergencyPct, 90);
    assert.equal(res.maxHops, 5);
    assert.equal(res.chainId, 'ch-alpha');
    assert.equal(res.hop, 1);
    assert.equal(res.parentConversationId, 'conv-0');

    // Unlinked conversation with same title must NOT merge
    const unlinked = readHandoffContext({ conversationId: 'conv-other', pathOpts: { configDir: cfgDir, appDataDir: appDir } });
    assert.equal(unlinked.chainId, null);
    assert.equal(unlinked.hop, null);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('handoff-reader cross-checks transcript [CONTEXT_RELAY] header tag', () => {
  const cfgDir = makeTempDir('hub-hnd-cfg2-');
  const appDir = makeTempDir('hub-hnd-app2-');
  try {
    const logDir = path.join(appDir, 'brain', 'conv-tag', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '[CONTEXT_RELAY chain=abc123 hop=2/4] Resume task' }) + '\n',
      'utf8'
    );

    const res = readHandoffContext({ conversationId: 'conv-tag', pathOpts: { configDir: cfgDir, appDataDir: appDir } });
    assert.equal(res.chainId, 'abc123');
    assert.equal(res.hop, 2);
    assert.equal(res.maxHops, 4);
    assert.equal(res.source, 'transcript_tag');
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('handoff-reader parses real on-disk byConversation schema and links parent/child', () => {
  const cfgDir = makeTempDir('hub-hnd-cfg3-');
  const appDir = makeTempDir('hub-hnd-app3-');
  try {
    const hooksDir = path.join(cfgDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, '.context-handoff-chains.json'),
      JSON.stringify({
        version: 1,
        byConversation: {
          'c-hop1': { chainId: 'ch1', parentConversationId: 'c-hop0', hop: 1, maxHops: 5 },
          'c-hop2': { chainId: 'ch1', parentConversationId: 'c-hop1', hop: 2, maxHops: 5 },
        },
        order: ['c-hop1', 'c-hop2'],
      }),
      'utf8'
    );

    const res = readHandoffContext({ conversationId: 'c-hop1', listChains: true, pathOpts: { configDir: cfgDir, appDataDir: appDir } });
    assert.equal(res.chainId, 'ch1');
    assert.equal(res.hop, 1);
    assert.equal(res.parentConversationId, 'c-hop0');
    assert.equal(res.childConversationId, 'c-hop2');
    assert.equal(res.chains.length, 1);
    assert.equal(res.chains[0].nodes.length, 3);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});
