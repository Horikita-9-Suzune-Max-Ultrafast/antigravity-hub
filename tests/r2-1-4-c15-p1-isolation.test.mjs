import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProbeController } from '../src/ui/probe-monitor-app.mjs';
import { App } from '../src/ui/core/mcp-app-client.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForSettled(promise, timeoutMs = 400) {
  let timedOut = false;
  let timer;
  const result = await Promise.race([
    promise.then((val) => ({ settled: true, val })),
    new Promise((resolve) => {
      timer = setTimeout(() => { timedOut = true; resolve({ settled: false }); }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  return { ...result, timedOut };
}

describe('R2-1.4/R2-1.5 C-15: P1 per-run identity & cancellation isolation', () => {
  it('1. Codex exact repro: in-flight RPC from A resolving after remount + start B must NOT abort or clobber B', async () => {
    let resolveA;
    let callIdx = 0;
    const ctrl = createProbeController({ hostContext: { entrypoint: 'aux_pane' } });
    ctrl.attachApp({
      request: async () => ({}),
      sendMessage: async () => ({}),
      updateModelContext: async () => ({}),
      callServerTool: async ({ arguments: args }) => {
        if (args.action !== 'snapshot') {
          return { structuredContent: { ok: true, released: true } };
        }
        const idx = ++callIdx;
        if (idx === 1) {
          // Experiment A first RPC hangs until we manually resolve it!
          return await new Promise((r) => { resolveA = r; });
        }
        return {
          structuredContent: {
            ok: true,
            dataRev: `d${idx}`,
            viewRev: `v${idx}`,
            current: { conversationId: 'conv-b', usedTokens: 1000 * idx, limitTokens: 512_000, usedPct: 10 },
            sessionList: [],
          },
        };
      },
    });
    ctrl.state.connected = true;

    const pA = ctrl.runP1Experiment({ durationMs: 500, intervalMs: 100 });
    await sleep(10);
    await ctrl.doRemount();
    const pB = ctrl.runP1Experiment({ durationMs: 500, intervalMs: 100 });
    await sleep(20);
    assert.equal(ctrl.state.p1Running, true, 'B must be running before A resolves');

    // Late resolve of A's hanging RPC
    resolveA({
      structuredContent: {
        ok: true,
        dataRev: 'd-stale-a',
        viewRev: 'v-stale-a',
        current: { conversationId: 'conv-a', usedTokens: 999_999, limitTokens: 512_000, usedPct: 99 },
        sessionList: [],
      },
    });

    const repA = await pA;
    assert.equal(repA.status, 'aborted', 'A must report aborted');
    assert.equal(ctrl.state.p1Running, true, 'B must STILL be running after A finishes cleaning up');

    const repB = await pB;
    assert.equal(repB.status, 'completed', `B must complete cleanly, got ${repB.status} (${repB.abortReason})`);
    assert.ok(repB.actualDurationMs >= 500, `B actualDurationMs must be >= 500, got ${repB.actualDurationMs}`);
    assert.ok(repB.okCount >= 5, `B must capture >= 5 snapshots, got ${repB.okCount}`);
    assert.ok(!repB.appliedRevs.some((r) => r.includes('stale-a')), 'stale A rev must never leak into B');
    await ctrl.destroy();
  });

  it('2. Old RPC that NEVER resolves (non-cooperative bridge) MUST still settle A as aborted without blocking B', async () => {
    let callIdx = 0;
    const seenSignals = [];
    const ctrl = createProbeController();
    ctrl.attachApp({
      request: async () => ({}),
      sendMessage: async () => ({}),
      updateModelContext: async () => ({}),
      callServerTool: async ({ arguments: args }, options) => {
        if (args.action !== 'snapshot') return { structuredContent: { ok: true, released: true } };
        seenSignals.push(Boolean(options?.signal));
        if (++callIdx === 1) return new Promise(() => {}); // hangs forever and ignores options.signal!
        return {
          structuredContent: {
            ok: true,
            dataRev: `d${callIdx}`,
            viewRev: `v${callIdx}`,
            current: { conversationId: 'conv-b', usedTokens: callIdx * 100 },
            sessionList: [],
          },
        };
      },
    });
    ctrl.state.connected = true;

    const pA = ctrl.runP1Experiment({ durationMs: 500, intervalMs: 100 });
    await sleep(15);
    await ctrl.doRemount();
    const settledA = await waitForSettled(pA, 400);
    assert.equal(settledA.settled, true, 'A original Promise must NOT hang after remount');
    assert.equal(settledA.val.status, 'aborted', 'A original Promise must resolve with aborted');
    assert.equal(seenSignals[0], true, 'AbortSignal must be passed to callServerTool');

    const repB = await ctrl.runP1Experiment({ durationMs: 180, intervalMs: 60 });
    assert.equal(repB.status, 'completed');
    assert.ok(repB.actualDurationMs >= 180);
    assert.equal(repB.errCount, 0);
    await ctrl.destroy();
  });

  it('3. Release, Remount, visibility hidden, and destroy with PERMANENTLY hanging RPC all resolve A as aborted & allow clean B', async () => {
    for (const mode of ['release', 'remount', 'hide', 'destroy']) {
      let calls = 0;
      let abortedSignalObserved = false;
      const ctrl = createProbeController();
      ctrl.attachApp({
        request: async () => ({}),
        sendMessage: async () => ({}),
        updateModelContext: async () => ({}),
        callServerTool: async ({ arguments: args }, options) => {
          if (args.action !== 'snapshot') return { structuredContent: { ok: true, released: true } };
          if (++calls === 1) {
            if (options?.signal) {
              options.signal.addEventListener('abort', () => { abortedSignalObserved = true; }, { once: true });
            }
            return new Promise(() => {}); // NEVER resolves!
          }
          return {
            structuredContent: {
              ok: true,
              dataRev: `d${calls}`,
              viewRev: `v${calls}`,
              current: { conversationId: 'conv-clean-b', usedTokens: calls * 1000 },
              sessionList: [],
            },
          };
        },
      });
      ctrl.state.connected = true;

      const pA = ctrl.runP1Experiment({ durationMs: 60_000, intervalMs: 5_000 });
      await sleep(15);
      if (mode === 'release') await ctrl.doManualRelease('test_release');
      else if (mode === 'remount') await ctrl.doRemount();
      else if (mode === 'hide') ctrl.handleVisibilityChange(false);
      else await ctrl.destroy();

      assert.equal(ctrl.state.p1Running, false, `${mode}: p1Running should immediately be false`);
      assert.equal(ctrl.state.p1Timer, null, `${mode}: p1Timer should immediately be null`);

      const settledA = await waitForSettled(pA, 400);
      assert.equal(settledA.settled, true, `${mode}: A original Promise must settle boundedly even when RPC hangs forever`);
      assert.equal(settledA.val.status, 'aborted', `${mode}: report must be aborted`);
      assert.ok(settledA.val.abortReason, `${mode}: abortReason must be populated`);
      assert.equal(abortedSignalObserved, true, `${mode}: AbortSignal must fire on underlying callServerTool`);

      if (mode !== 'destroy') {
        if (mode === 'release' || mode === 'hide') {
          ctrl.state.visible = true;
          await ctrl.doRemount();
        }
        const repB = await ctrl.runP1Experiment({ durationMs: 180, intervalMs: 60 });
        assert.equal(repB.status, 'completed', `${mode}: B must complete cleanly after A aborted`);
        assert.ok(repB.okCount >= 2, `${mode}: B must capture snapshots`);
        assert.equal(repB.errCount, 0, `${mode}: B report must have zero contamination/errors`);
        await ctrl.destroy();
      }
    }
  });

  it('4. Real mcp-app-client App.request receives AbortSignal and removes pending entry immediately on abort', async () => {
    const sent = [];
    const transport = {
      onmessage: null,
      async start() {},
      async send(msg) {
        sent.push(msg);
        if (msg.method === 'ui/initialize') {
          queueMicrotask(() => this.onmessage?.({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2026-01-26', hostInfo: { name: 'test' }, hostCapabilities: {}, hostContext: {} },
          }));
        } else if (msg.method === 'tools/call' && msg.params?.arguments?.action === 'release') {
          queueMicrotask(() => this.onmessage?.({
            jsonrpc: '2.0',
            id: msg.id,
            result: { structuredContent: { ok: true, released: true } },
          }));
        }
        // Intentionally NEVER reply to tools/call snapshot!
      },
      async close() {},
    };
    const app = new App({ name: 'test-probe', version: '1.0.0' }, {}, { requestTimeoutMs: 30_000 });
    await app.connect(transport);
    const ctrl = createProbeController();
    ctrl.attachApp(app);
    ctrl.state.connected = true;

    const pA = ctrl.runP1Experiment({ durationMs: 60_000, intervalMs: 5_000 });
    await sleep(15);
    assert.equal(app._pending.size, 1, 'real App._pending must hold the in-flight snapshot');

    await ctrl.doManualRelease('real_app_cancel');
    const settledA = await waitForSettled(pA, 400);
    assert.equal(settledA.settled, true, 'A must settle immediately via real App AbortSignal');
    assert.equal(settledA.val.status, 'aborted');
    assert.equal(app._pending.size, 0, 'real App._pending must be cleared immediately on abort');

    await ctrl.destroy();
    await app.close();
  });
});
