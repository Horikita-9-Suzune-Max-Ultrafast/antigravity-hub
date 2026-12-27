import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { createMonitorProxy } from '../src/mcp/handlers/monitor-proxy.mjs';
import { createMonitorWatcher } from '../src/standalone/watcher.mjs';

const TEST_ROOT = 'D:\\temp\\hub-r2-test\\multi-consumer';
const createdDirs = [];

function writeSyntheticTurn(appDataDir, convId, stepIndex, { inputTokens = 1000, cacheRead = 500, outTokens = 120, model = 'gemini-4-helium' } = {}) {
  const logDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'transcript.jsonl');
  const line = JSON.stringify({
    step_index: stepIndex,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: new Date().toISOString(),
    model,
    usage: {
      input_tokens: inputTokens,
      cache_read_tokens: cacheRead,
      output_tokens: outTokens,
    },
  });
  fs.appendFileSync(logFile, `${line}\n`, 'utf8');
  return logFile;
}

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'annotations'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'conversations'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  createdDirs.push(root);
  return { root, dataDir, appDataDir, configDir };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1 A-03/A-05 & C-02/C-04 Multi-consumer views, bounded watcher & lightweight revision poll', () => {
  it('Desktop pinned A & MCP-App pinned B update independently in <3s via revision wait; ephemeral read never hijacks; sync_pin_all CAS', async () => {
    const sb = makeSandbox('dual-pin');
    writeSyntheticTurn(sb.appDataDir, 'conv-A', 1, { inputTokens: 1000 });
    writeSyntheticTurn(sb.appDataDir, 'conv-B', 1, { inputTokens: 2000 });

    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    const deskClient = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
    const mcpProxy = createMonitorProxy({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });

    const dl = await deskClient.acquireLease({ kind: 'desktop', followMode: 'pin', pinnedConversationId: 'conv-A' }, { autoStart: false });
    const snapA1 = await deskClient.rpc('monitor_get_snapshot', {}, { leaseId: dl.leaseId, safeRead: true });
    assert.equal(snapA1.current.conversationId, 'conv-A');

    const snapB1 = await mcpProxy.handle({
      action: 'snapshot',
      panelId: 'aux-panel-b',
      entryKind: 'aux_pane',
      payload: { followMode: 'pin', setPinnedConversationId: 'conv-B' },
    });
    assert.equal(snapB1.structuredContent.current.conversationId, 'conv-B');

    // Ephemeral read of conv-A from MCP-App must NOT hijack conv-B pin
    const ephem = await mcpProxy.handle({
      action: 'snapshot',
      panelId: 'aux-panel-b',
      entryKind: 'aux_pane',
      payload: { conversationId: 'conv-A', ephemeral: true },
    });
    assert.equal(ephem.structuredContent.current.conversationId, 'conv-A');
    const stillB = await mcpProxy.handle({
      action: 'snapshot',
      panelId: 'aux-panel-b',
      entryKind: 'aux_pane',
      payload: {},
    });
    assert.equal(stillB.structuredContent.current.conversationId, 'conv-B');

    // Verify shared dataRev parity when both inspect conv-A (A-03)
    assert.equal(ephem.structuredContent.dataRev, snapA1.dataRev);

    // Start lightweight revision long-polls (C-02) BEFORE staggered appends
    const t0 = Date.now();
    const waitA = deskClient.checkRevision({ leaseId: dl.leaseId, sinceViewRev: snapA1.viewRev, waitMs: 2800 });
    const waitB = mcpProxy.handle({
      action: 'heartbeat',
      panelId: 'aux-panel-b',
      entryKind: 'aux_pane',
      payload: { checkRev: true, sinceViewRev: stillB.structuredContent.viewRev, waitMs: 2800 },
    });

    setTimeout(() => {
      writeSyntheticTurn(sb.appDataDir, 'conv-A', 2, { inputTokens: 1500 });
    }, 180);
    setTimeout(() => {
      writeSyntheticTurn(sb.appDataDir, 'conv-B', 2, { inputTokens: 2600 });
    }, 320);

    const [revA, revB] = await Promise.all([waitA, waitB]);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3000, `Expected <3000ms independent refresh, got ${elapsed}ms`);
    assert.equal(revA.ok, true);
    assert.equal(revA.changed, true);
    assert.equal(revA.conversationId, 'conv-A');
    assert.equal(revB.structuredContent.revision.changed, true);
    assert.equal(revB.structuredContent.revision.conversationId, 'conv-B');

    // Atomic sync_pin_all + conflict check
    const staleSync = await mcpProxy.handle({
      action: 'sync_pin_all',
      panelId: 'aux-panel-b',
      entryKind: 'aux_pane',
      payload: { conversationId: 'conv-B', followMode: 'pin', baseSyncSeq: 999 },
    });
    assert.equal(staleSync.structuredContent.ok, false);
    assert.equal(staleSync.structuredContent.code, 'SYNC_PIN_CONFLICT');

    const okSync = await mcpProxy.handle({
      action: 'sync_pin_all',
      panelId: 'aux-panel-b',
      entryKind: 'aux_pane',
      payload: { conversationId: 'conv-B', followMode: 'pin', baseSyncSeq: 0 },
    });
    assert.equal(okSync.structuredContent.ok, true);
    assert.equal(okSync.structuredContent.syncPinSeq, 1);

    const afterSyncA = await deskClient.rpc('monitor_get_snapshot', {}, { leaseId: dl.leaseId, safeRead: true });
    assert.equal(afterSyncA.current.conversationId, 'conv-B');

    await mcpProxy.releaseAllLeases();
    await deskClient.releaseLease(dl.leaseId, 'user_closed');
    await daemon.stop('test_done');
  });

  it('C-04: bounded ref-counted watcher stays <= 9 handles for >6 distinct sessions and runs low-frequency evicted poll', async () => {
    const sb = makeSandbox('watcher-bound');
    const targets = [];
    for (let i = 1; i <= 8; i++) {
      const cid = `conv-w-${i}`;
      const tPath = writeSyntheticTurn(sb.appDataDir, cid, 1);
      targets.push({ conversationId: cid, transcriptPath: tPath, refCount: 1, visible: true, lastAccessMs: 1000 + i });
    }
    // Add duplicate reference to conv-w-8 to verify ref-count deduplication
    targets.push({ conversationId: 'conv-w-8', transcriptPath: targets[7].transcriptPath, refCount: 1, visible: true, lastAccessMs: 2000 });

    const evictedSeen = [];
    const watcher = createMonitorWatcher({
      appDataDir: sb.appDataDir,
      evictedPollIntervalMs: 1000,
      onEvictedPoll: (ids) => evictedSeen.push(...ids),
    });
    watcher.start();
    watcher.syncWatchedTargets(targets);

    const st = watcher.getStatus();
    assert.ok(st.watcherCount <= 9, `Expected watcherCount <= 9, got ${st.watcherCount}`);
    assert.equal(st.watchedSessionCount, 6);
    assert.equal(st.refCounts['conv-w-8'], 2);
    assert.equal(st.evictedConvIds.length, 2);

    // Wait for measurable compensation poll for evicted targets
    await new Promise((r) => setTimeout(r, 1200));
    const st2 = watcher.getStatus();
    assert.ok(st2.evictedPollRuns >= 1, 'Expected evicted compensation poll to run');
    assert.ok(evictedSeen.length >= 2);
    watcher.close();
    assert.equal(watcher.getWatcherCount(), 0);
  });

  it('C-04: multiple panels under same MCP Server maintain isolated leases; closing one preserves others', async () => {
    const sb = makeSandbox('multi-panel');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    const proxy = createMonitorProxy({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });

    const pAux = await proxy.handle({ action: 'snapshot', panelId: 'aux1', entryKind: 'aux_pane' });
    const pGlob = await proxy.handle({ action: 'snapshot', panelId: 'glob1', entryKind: 'global' });
    const pSteps = await proxy.handle({ action: 'snapshot', panelId: 'steps1', entryKind: 'steps' });
    assert.equal(pAux.structuredContent.ok, true);
    assert.equal(pGlob.structuredContent.ok, true);
    assert.equal(pSteps.structuredContent.ok, true);
    assert.equal(proxy.getActivePanelCount(), 3);
    assert.equal(daemon.getLeasesCount(), 3);

    // Close only aux1
    await proxy.handle({ action: 'release', panelId: 'aux1', entryKind: 'aux_pane' });
    assert.equal(proxy.getActivePanelCount(), 2);
    assert.equal(daemon.getLeasesCount(), 2);

    // Other two still renew cleanly
    const hbGlob = await proxy.handle({ action: 'heartbeat', panelId: 'glob1', entryKind: 'global' });
    const hbSteps = await proxy.handle({ action: 'heartbeat', panelId: 'steps1', entryKind: 'steps' });
    assert.equal(hbGlob.structuredContent.ok, true);
    assert.equal(hbSteps.structuredContent.ok, true);

    await proxy.releaseAllLeases();
    await daemon.stop('test_done');
  });
});
