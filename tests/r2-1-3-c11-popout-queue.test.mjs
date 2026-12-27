import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPopoutStateQueue } from '../src/core/popout-state-queue.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

describe('R2-1.3 C-11: popoutStateQueue cross-generation isolation (10 scenarios)', () => {
  it('1. Codex original repro: stale 409 from gen 1 must NOT overwrite gen 2 rev=10 or replay stale patch', async () => {
    let releaseOld;
    const calls = [];
    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      maxRetries: 2,
      writeTimeoutMs: 1000,
      drainTimeoutMs: 1000,
      getLatestRev: async () => 10,
      saveRpc: async (patch, rev) => {
        calls.push({ patch: { ...patch }, rev });
        if (calls.length === 1) {
          await new Promise((r) => { releaseOld = r; });
          return { ok: false, code: 'PREFS_CONFLICT', currentFieldRevs: { 'desktop.popout': 2 } };
        }
        return { ok: true, fieldRevs: { 'desktop.popout': rev + 1 } };
      },
    });

    q.enqueue({ windowMode: 'orb' }, { generation: 1 });
    await sleep(10);
    const g2 = q.invalidateCallbacks();
    q.setGenerationAndRev(g2, 10);
    releaseOld();
    const drain = await q.drain();

    assert.equal(q.getRev(), 10, `expected rev to remain 10, got ${q.getRev()}`);
    assert.equal(calls.length, 1, `expected no stale replay (calls.length === 1), got ${calls.length}`);
    assert.equal(drain.ok, true, `expected drain.ok === true, got ${JSON.stringify(drain)}`);
  });

  it('2. Late success from old generation must NOT overwrite new generation rev', async () => {
    let releaseOld;
    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      getLatestRev: async () => 12,
      saveRpc: async () => {
        await new Promise((r) => { releaseOld = r; });
        return { ok: true, fieldRevs: { 'desktop.popout': 2 } };
      },
    });
    q.enqueue({ size: '500x700' }, { generation: 1 });
    await sleep(10);
    const g2 = q.invalidateCallbacks();
    q.setGenerationAndRev(g2, 12);
    releaseOld();
    const drain = await q.drain();
    assert.equal(q.getRev(), 12);
    assert.equal(drain.ok, true);
  });

  it('3. Late 409 from old generation must NOT overwrite rev, replay, or consume new retry budget', async () => {
    let releaseOld;
    let callIdx = 0;
    const calls = [];
    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      maxRetries: 1,
      getLatestRev: async () => 10,
      saveRpc: async (patch, rev) => {
        calls.push({ patch: { ...patch }, rev });
        const idx = ++callIdx;
        if (idx === 1) {
          await new Promise((r) => { releaseOld = r; });
          return { ok: false, code: 'PREFS_CONFLICT', currentFieldRevs: { 'desktop.popout': 3 } };
        }
        if (idx === 2) {
          return { ok: false, code: 'PREFS_CONFLICT', currentFieldRevs: { 'desktop.popout': 11 } };
        }
        return { ok: true, fieldRevs: { 'desktop.popout': 12 } };
      },
    });

    q.enqueue({ windowMode: 'orb' }, { generation: 1 });
    await sleep(10);
    const g2 = q.invalidateCallbacks();
    q.setGenerationAndRev(g2, 10);
    // New generation writes same field while old 409 is still in flight
    q.enqueue({ windowMode: 'minibar' }, { generation: g2 });
    releaseOld();
    const drain = await q.drain();
    assert.equal(drain.ok, true);
    assert.equal(q.getRev(), 12);
    assert.equal(q.getErrors().length, 0);
    assert.deepEqual(
      calls.map((c) => c.patch.windowMode),
      ['orb', 'minibar', 'minibar'],
      'old orb patch must not replay after generation switch'
    );
    assert.equal(calls[1].rev, 10, 'gen 2 first write must start with rev=10, not corrupted rev=3');
  });

  it('4. Old hung/throwing request must NOT pollute new generation errors or block new writes', async () => {
    let rejectOld;
    const writes = [];
    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      writeTimeoutMs: 500,
      drainTimeoutMs: 600,
      getLatestRev: async () => 20,
      saveRpc: async (patch, rev) => {
        if (patch.windowMode === 'orb') {
          await new Promise((_, reject) => { rejectOld = reject; });
        }
        writes.push({ patch: { ...patch }, rev });
        return { ok: true, fieldRevs: { 'desktop.popout': rev + 1 } };
      },
    });

    q.enqueue({ windowMode: 'orb' }, { generation: 1 });
    await sleep(10);
    const g2 = q.invalidateCallbacks();
    q.setGenerationAndRev(g2, 20);
    // Even while gen 1 promise is STILL unsettled, gen 2 write must run and succeed!
    q.enqueue({ windowMode: 'console' }, { generation: g2 });
    await sleep(25);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].rev, 20);
    assert.equal(q.getRev(), 21);

    // Now reject old request; errors must stay empty!
    rejectOld(new Error('OLD_GEN_BOOM'));
    const drain = await q.drain();
    assert.equal(drain.ok, true);
    assert.equal(q.getErrors().length, 0);
  });

  it('5. After recovery, new fields write normally and advance new rev', async () => {
    let serverRev = 5;
    const saved = {};
    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      getLatestRev: async () => serverRev,
      saveRpc: async (patch, rev) => {
        assert.equal(rev, serverRev);
        Object.assign(saved, patch);
        serverRev += 1;
        return { ok: true, fieldRevs: { 'desktop.popout': serverRev } };
      },
    });
    const g2 = q.invalidateCallbacks();
    q.setGenerationAndRev(g2, 5);
    q.enqueue({ size: '640x820', alwaysOnTop: false }, { generation: g2 });
    const drain = await q.drain();
    assert.equal(drain.ok, true);
    assert.equal(q.getRev(), 6);
    assert.deepEqual(saved, { size: '640x820', alwaysOnTop: false });
  });

  it('6. Same-field interleave between old and new generations retains only new value', async () => {
    let releaseOld;
    const committed = [];
    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      getLatestRev: async () => 8,
      saveRpc: async (patch, rev) => {
        if (patch.position?.x === 111) {
          await new Promise((r) => { releaseOld = r; });
          return { ok: true, fieldRevs: { 'desktop.popout': 2 } };
        }
        committed.push({ patch: { ...patch }, rev });
        return { ok: true, fieldRevs: { 'desktop.popout': 9 } };
      },
    });
    q.enqueue({ position: { x: 111, y: 111 } }, { generation: 1 });
    await sleep(10);
    const g2 = q.invalidateCallbacks();
    q.setGenerationAndRev(g2, 8);
    assert.equal(q.enqueue({ position: { x: 222, y: 222 } }, { generation: 1 }).accepted, false);
    assert.equal(q.enqueue({ position: { x: 333, y: 333 } }, { generation: g2 }).accepted, true);
    releaseOld();
    const drain = await q.drain();
    assert.equal(drain.ok, true);
    assert.equal(q.getRev(), 9);
    assert.deepEqual(committed, [{ patch: { position: { x: 333, y: 333 } }, rev: 8 }]);
  });

  it('7. Recovery overlapping with drain completes boundedly without hanging', async () => {
    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      writeTimeoutMs: 500,
      drainTimeoutMs: 400,
      getLatestRev: async () => 7,
      saveRpc: async (patch, rev) => {
        if (patch.windowMode === 'orb') {
          // Never resolves (simulates hung socket to dead daemon)
          return new Promise(() => {});
        }
        return { ok: true, fieldRevs: { 'desktop.popout': rev + 1 } };
      },
    });
    q.enqueue({ windowMode: 'orb' }, { generation: 1 });
    await sleep(10);
    const g2 = q.invalidateCallbacks();
    q.setGenerationAndRev(g2, 7);
    const start = Date.now();
    const drain = await q.drain({ finalPatch: { windowMode: 'console' }, generation: g2, timeoutMs: 400 });
    const elapsed = Date.now() - start;
    assert.equal(drain.ok, true);
    assert.equal(q.getRev(), 8);
    assert.ok(elapsed < 350, `drain should not wait on orphaned gen-1 promise (elapsed=${elapsed}ms)`);
  });

  it('8. Multiple sequential recoveries (gen 1 -> 2 -> 3 -> 4) stay isolated', async () => {
    const releases = [];
    const seen = [];
    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      getLatestRev: async () => 40,
      saveRpc: async (patch, rev) => {
        seen.push({ mode: patch.windowMode, rev });
        if (rev < 40) {
          await new Promise((r) => releases.push(r));
          return { ok: false, code: 'PREFS_CONFLICT', currentFieldRevs: { 'desktop.popout': rev + 1 } };
        }
        return { ok: true, fieldRevs: { 'desktop.popout': 41 } };
      },
    });
    q.enqueue({ windowMode: 'orb' }, { generation: 1 });
    await sleep(5);
    const g2 = q.invalidateCallbacks();
    q.setGenerationAndRev(g2, 10);
    q.enqueue({ windowMode: 'minibar' }, { generation: g2 });
    await sleep(5);
    const g3 = q.invalidateCallbacks();
    q.setGenerationAndRev(g3, 20);
    q.enqueue({ windowMode: 'orb' }, { generation: g3 });
    await sleep(5);
    const g4 = q.invalidateCallbacks();
    q.setGenerationAndRev(g4, 40);
    q.enqueue({ windowMode: 'console' }, { generation: g4 });

    for (const r of releases) r();
    const drain = await q.drain();
    assert.equal(drain.ok, true);
    assert.equal(q.getRev(), 41);
    assert.deepEqual(seen.at(-1), { mode: 'console', rev: 40 });
    assert.equal(q.getErrors().length, 0);
  });

  it('9. Window remains alive across recovery: buffered STATE events flush under new daemonGeneration', async () => {
    // Simulates hub-monitor buffering onState while daemonGeneration is recovering
    let daemonGeneration = 1;
    let recovering = false;
    let recoveryBufferedPopoutPatch = null;
    const saved = {};
    let serverRev = 15;
    const q = createPopoutStateQueue({
      initialRev: 3,
      initialGeneration: daemonGeneration,
      getLatestRev: async () => serverRev,
      saveRpc: async (patch, rev) => {
        Object.assign(saved, patch);
        serverRev = rev + 1;
        return { ok: true, fieldRevs: { 'desktop.popout': serverRev } };
      },
    });
    const onState = (patch) => {
      if (recovering) {
        recoveryBufferedPopoutPatch = { ...(recoveryBufferedPopoutPatch || {}), ...patch };
        return;
      }
      q.enqueue(patch, { generation: daemonGeneration });
    };

    recovering = true;
    daemonGeneration = q.invalidateCallbacks();
    onState({ position: { x: 400, y: 200 } });
    onState({ windowMode: 'minibar' });

    // Recovery finishes
    q.setGenerationAndRev(daemonGeneration, serverRev);
    recovering = false;
    if (recoveryBufferedPopoutPatch) {
      q.enqueue(recoveryBufferedPopoutPatch, { generation: daemonGeneration });
      recoveryBufferedPopoutPatch = null;
    }
    // Post-recovery event
    onState({ alwaysOnTop: false });

    const drain = await q.drain();
    assert.equal(drain.ok, true);
    assert.deepEqual(saved, {
      position: { x: 400, y: 200 },
      windowMode: 'minibar',
      alwaysOnTop: false,
    });
  });

  it('10. Normal close bounded drain returns ok=false honestly when saveRpc hangs in current generation', async () => {
    const q = createPopoutStateQueue({
      initialRev: 5,
      initialGeneration: 1,
      writeTimeoutMs: 120,
      drainTimeoutMs: 150,
      getLatestRev: async () => 5,
      saveRpc: () => new Promise(() => {}),
    });
    q.enqueue({ windowMode: 'orb' }, { generation: 1 });
    const drain = await q.drain();
    assert.equal(drain.ok, false);
    assert.ok(drain.errors.length >= 1);
  });
});
