import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProbeController } from '../src/ui/probe-monitor-app.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeFakeApp({ onTool = null } = {}) {
  let rev = 1;
  let tokens = 100_000;
  return {
    bump: (nextTokens) => { rev += 1; tokens = nextTokens; },
    async request() { return {}; },
    async sendMessage() { return { ok: true }; },
    async updateModelContext() { return { ok: true }; },
    async callServerTool({ name, arguments: args }) {
      if (onTool) return onTool({ name, args });
      return {
        structuredContent: {
          ok: true,
          dataRev: `d${rev}`,
          viewRev: `v${rev}`,
          current: { conversationId: 'conv-p1', usedTokens: tokens, limitTokens: 512_000, usedPct: 20 },
          sessionList: [],
        },
      };
    },
  };
}

describe('R2-1.3 C-13: Probe P1 timing, real bridge instrumentation, UNKNOWN honesty & zero-hang cancel', () => {
  it('Full observation window >= durationMs, advances appliedRev >= 2, separates RPC buckets, and marks unobservable host fields UNKNOWN', async () => {
    const ctrl = createProbeController({ hostContext: { entrypoint: 'aux_pane' } });
    const app = makeFakeApp();
    ctrl.attachApp(app);
    ctrl.state.connected = true;

    const p1Promise = ctrl.runP1Experiment({ durationMs: 300, intervalMs: 100 });
    setTimeout(() => app.bump(200_000), 80);
    setTimeout(() => app.bump(300_000), 180);
    // Emit one keepalive heartbeat during P1 to verify separate bucketing
    setTimeout(() => { void ctrl.doHeartbeat(); }, 50);

    const report = await p1Promise;
    assert.equal(report.status, 'completed');
    assert.ok(report.actualDurationMs >= 300, `expected actualDurationMs >= 300, got ${report.actualDurationMs}`);
    assert.ok(report.p1SnapshotRpcCount >= 4, `expected >= 4 p1 snapshots, got ${report.p1SnapshotRpcCount}`);
    assert.equal(report.keepaliveHeartbeatRpcCount, 1);
    assert.ok(report.distinctAppliedRevs >= 3, `expected >= 3 applied revs, got ${report.distinctAppliedRevs}`);
    assert.equal(report.bridgeInstrumentation.observable, true);
    assert.equal(report.sendMessageCalls, 0);
    assert.equal(report.updateModelContextCalls, 0);
    assert.equal(report.officialInternalQuota, 'UNKNOWN');
    assert.equal(report.hostConversation.transcriptByteDelta, 'UNKNOWN');
    assert.equal(report.hostConversation.newModelRequests, 'UNKNOWN');
    assert.ok(report.scopeDisclaimer.includes('不等于证明'));
    await ctrl.destroy();
  });

  it('Real bridge instrumentation captures actual sendMessage / updateModelContext calls (never hardcoded 0)', async () => {
    const ctrl = createProbeController();
    const app = makeFakeApp();
    ctrl.attachApp(app);
    ctrl.state.connected = true;

    const p1Promise = ctrl.runP1Experiment({ durationMs: 120, intervalMs: 60 });
    await sleep(30);
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text: 'test' }] });
    await app.updateModelContext({ content: [] });
    await app.updateModelContext({ content: [] });

    const report = await p1Promise;
    assert.equal(report.sendMessageCalls, 1);
    assert.equal(report.updateModelContextCalls, 2);
    await ctrl.destroy();
  });

  it('Missing bridge methods honestly report UNKNOWN instead of fake 0', async () => {
    const ctrl = createProbeController();
    ctrl.attachApp({
      callServerTool: async () => ({
        structuredContent: { ok: true, dataRev: 'd1', viewRev: 'v1', current: { usedTokens: 10 }, sessionList: [] },
      }),
    });
    ctrl.state.connected = true;
    const report = await ctrl.runP1Experiment({ durationMs: 80, intervalMs: 40 });
    assert.equal(report.bridgeInstrumentation.observable, false);
    assert.equal(report.sendMessageCalls, 'UNKNOWN');
    assert.equal(report.updateModelContextCalls, 'UNKNOWN');
    assert.ok(report.bridgeInstrumentation.unknownBridgeMethods.includes('sendMessage'));
    await ctrl.destroy();
  });

  it('Manual release, remount, visibility hidden, and destroy abort P1 immediately with zero hanging promises', async () => {
    for (const trigger of ['release', 'remount', 'hide', 'destroy']) {
      const ctrl = createProbeController();
      ctrl.attachApp(makeFakeApp());
      ctrl.state.connected = true;
      const start = Date.now();
      const p = ctrl.runP1Experiment({ durationMs: 60_000, intervalMs: 5_000 });
      await sleep(25);
      if (trigger === 'release') await ctrl.doManualRelease('test_cancel');
      else if (trigger === 'remount') await ctrl.doRemount();
      else if (trigger === 'hide') ctrl.handleVisibilityChange(false);
      else await ctrl.destroy();

      const report = await p;
      const elapsed = Date.now() - start;
      assert.equal(report.status, 'aborted', `${trigger}: expected aborted status`);
      assert.ok(report.abortReason, `${trigger}: expected non-empty abortReason`);
      assert.ok(elapsed < 2000, `${trigger}: expected immediate abort without hanging (elapsed=${elapsed}ms)`);
      assert.equal(ctrl.state.p1Running, false);
      assert.equal(ctrl.state.p1Timer, null);
      if (trigger !== 'destroy') {
        await ctrl.destroy();
      }
    }
  });

  it('Recovers from DAEMON_OFFLINE on heartbeat/revCheck via snapshot without looping, and never auto-restarts DAEMON_USER_SHUTDOWN', async () => {
    // 1. DAEMON_OFFLINE -> reacquire snapshot
    const actions1 = [];
    const ctrl1 = createProbeController();
    ctrl1.attachApp(makeFakeApp({
      onTool: async ({ args }) => {
        actions1.push(args.action);
        if (args.action === 'heartbeat') {
          return { isError: true, structuredContent: { ok: false, code: 'DAEMON_OFFLINE', error: 'Daemon offline' } };
        }
        return {
          structuredContent: { ok: true, dataRev: 'd9', viewRev: 'v9', current: { conversationId: 'conv-r', usedTokens: 42 }, sessionList: [] },
        };
      },
    }));
    ctrl1.state.connected = true;
    await ctrl1.doHeartbeat();
    assert.deepEqual(actions1, ['heartbeat', 'snapshot']);
    assert.equal(ctrl1.state.appliedDataRev, 'd9');
    await ctrl1.destroy();

    // 2. DAEMON_USER_SHUTDOWN -> stop polling, zero snapshot auto-restart
    const actions2 = [];
    const ctrl2 = createProbeController();
    ctrl2.attachApp(makeFakeApp({
      onTool: async ({ args }) => {
        actions2.push(args.action);
        return { isError: true, structuredContent: { ok: false, code: 'DAEMON_USER_SHUTDOWN', error: 'Stopped by user' } };
      },
    }));
    ctrl2.state.connected = true;
    ctrl2.startPolling();
    await ctrl2.runRevCheck();
    assert.deepEqual(actions2, ['heartbeat']);
    assert.equal(ctrl2.state.heartbeatTimer, null);
    assert.equal(ctrl2.state.revLoopTimer, null);
    await ctrl2.destroy();
  });

  it('monitor-proxy clears stale lease and auto-reacquires on DAEMON_OFFLINE during safe-read snapshot', async () => {
    const { createMonitorProxy } = await import('../src/mcp/handlers/monitor-proxy.mjs');
    let leaseSeq = 0;
    let firstSnap = true;
    const calls = [];
    const fakeClient = {
      checkMaintenanceLock: () => false,
      isUserShutdownLatched: () => false,
      acquireLease: async () => ({ ok: true, leaseId: `lease-${++leaseSeq}` }),
      releaseLease: async () => ({ ok: true }),
      renewLease: async (id) => {
        calls.push({ op: 'renew', id });
        return { ok: false, code: 'DAEMON_OFFLINE', error: 'Daemon offline' };
      },
      rpc: async (tool, _args, opts) => {
        calls.push({ op: 'rpc', tool, leaseId: opts?.leaseId });
        if (firstSnap) {
          firstSnap = false;
          return { ok: true, dataRev: 'd1', viewRev: 'v1', current: { usedTokens: 10 }, sessionList: [] };
        }
        if (opts?.leaseId === 'lease-1') {
          return { ok: false, code: 'DAEMON_OFFLINE', error: 'Daemon exited after idle' };
        }
        return { ok: true, dataRev: 'd2', viewRev: 'v2', current: { usedTokens: 20 }, sessionList: [] };
      },
    };
    const proxy = createMonitorProxy({ dataDir: 'D:\\temp\\hub-r2-test\\proxy-offline-unit', _daemonClient: fakeClient });
    const r1 = await proxy.handle({ action: 'snapshot', panelId: 'p1234', entryKind: 'panel' });
    assert.equal(r1.structuredContent.ok, true);
    assert.equal(r1.structuredContent.dataRev, 'd1');

    // Simulate daemon exiting while panel was deactivated; next snapshot must reacquire lease-2 and succeed
    const r2 = await proxy.handle({ action: 'snapshot', panelId: 'p1234', entryKind: 'panel' });
    assert.equal(r2.structuredContent.ok, true);
    assert.equal(r2.structuredContent.dataRev, 'd2');
    assert.equal(leaseSeq, 2);

    // Heartbeat on DAEMON_OFFLINE must drop stale lease so subsequent snapshot goes straight to acquire lease-3
    const hb = await proxy.handle({ action: 'heartbeat', panelId: 'p1234', entryKind: 'panel' });
    assert.equal(hb.isError, true);
    assert.equal(hb.structuredContent.code, 'DAEMON_OFFLINE');
    const r3 = await proxy.handle({ action: 'snapshot', panelId: 'p1234', entryKind: 'panel' });
    assert.equal(r3.structuredContent.ok, true);
    assert.equal(leaseSeq, 3);
    await proxy.releaseAllLeases({ permanent: true });
  });
});
