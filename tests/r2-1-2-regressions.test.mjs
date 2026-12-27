import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createMonitorProxy } from '../src/mcp/handlers/monitor-proxy.mjs';
import { createPopoutStateQueue } from '../src/core/popout-state-queue.mjs';
import { createProbeController } from '../src/ui/probe-monitor-app.mjs';

const TEST_ROOT = 'D:\\temp\\hub-r2-test\\r2-1-2-regressions';
const SERVER_SCRIPT = path.resolve('src/mcp/server.mjs');
const createdDirs = [];

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  const pluginDir = path.join(root, 'plugin');
  const tempDir = path.join(root, 'tmp');
  const homeDir = path.join(root, 'home');
  const logsDir = path.join(root, 'logs');
  for (const d of [
    dataDir,
    path.join(appDataDir, 'brain'),
    path.join(appDataDir, 'annotations'),
    configDir,
    pluginDir,
    tempDir,
    homeDir,
    logsDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  createdDirs.push(root);
  return {
    root,
    dataDir,
    appDataDir,
    configDir,
    pluginDir,
    tempDir,
    homeDir,
    auditLogPath: path.join(logsDir, 'language_server.log'),
    dp: getDataPaths({ dataDir }),
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1.2 Gate A final remediation regressions (C-08, C-09, C-10)', () => {
  it('C-08: release -> permanent close, direct close, multi-panel in-flight close, timeout reporting, reset reuse, and reject after permanent', async () => {
    // 1) Both releaseFirst=false and releaseFirst=true MUST NOT return close before grant & rollback release!
    for (const releaseFirst of [false, true]) {
      let grant;
      let returned = 0;
      let done = false;
      const proxy = createMonitorProxy({
        _daemonClient: {
          acquireLease: () => new Promise((r) => { grant = r; }),
          releaseLease: async () => { returned++; return { ok: true }; },
        },
      });
      const call = (action) => proxy.handle({ action, entryKind: 'aux_pane', panelId: 'test-panel' });
      const inflight = call('snapshot');
      const rel = releaseFirst ? call('release') : null;
      const closing = proxy.releaseAllLeases({ permanent: true }).then((r) => { done = true; return r; });
      await new Promise((r) => setImmediate(r));
      assert.equal(done, false, `releaseFirst=${releaseFirst}: close must wait for in-flight acquire`);
      grant({ ok: true, leaseId: 'late-dummy' });
      const [, , closeRes] = await Promise.all([inflight, rel, closing]);
      assert.equal(closeRes.ok, true);
      assert.equal(returned, 1, `releaseFirst=${releaseFirst}: late lease must be returned before close completes`);
      assert.equal(proxy.getActiveOpsCount(), 0);

      // Permanent close rejects new acquire attempts
      const denied = await proxy.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'after-close' });
      assert.equal(denied.structuredContent.ok, false);
      assert.equal(denied.structuredContent.code, 'PROXY_CLOSED');
    }

    // 2) Multiple panels simultaneously acquiring during permanent close
    const grants = [];
    let multiReturned = 0;
    let multiDone = false;
    const pMulti = createMonitorProxy({
      _daemonClient: {
        acquireLease: () => new Promise((r) => grants.push(r)),
        releaseLease: async () => { multiReturned++; return { ok: true }; },
      },
    });
    const m1 = pMulti.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'multi-1' });
    const m2 = pMulti.handle({ action: 'snapshot', entryKind: 'global', panelId: 'multi-2' });
    const rel1 = pMulti.handle({ action: 'release', entryKind: 'aux_pane', panelId: 'multi-1' });
    const closeMulti = pMulti.releaseAllLeases({ permanent: true }).then((r) => { multiDone = true; return r; });
    await new Promise((r) => setImmediate(r));
    assert.equal(multiDone, false);
    grants[0]({ ok: true, leaseId: 'ml-1' });
    await sleep(10);
    assert.equal(multiDone, false);
    grants[1]({ ok: true, leaseId: 'ml-2' });
    await Promise.all([m1, m2, rel1, closeMulti]);
    assert.equal(multiReturned, 2);
    assert.equal(pMulti.getActiveOpsCount(), 0);

    // 3) Reacquire after LEASE_EXPIRED -> release -> close drains cleanly
    let acqSeq = 0;
    let releaseLate;
    let expiredReturned = [];
    const pExp = createMonitorProxy({
      _daemonClient: {
        acquireLease: async () => {
          acqSeq++;
          if (acqSeq === 1) return { ok: true, leaseId: 'exp-1' };
          return await new Promise((r) => { releaseLate = r; });
        },
        rpc: async () => ({ ok: false, code: 'LEASE_EXPIRED', statusCode: 401 }),
        releaseLease: async (id) => { expiredReturned.push(id); return { ok: true }; },
      },
    });
    const reRun = pExp.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'exp-p' });
    await sleep(15);
    const reRel = pExp.handle({ action: 'release', entryKind: 'aux_pane', panelId: 'exp-p' });
    let expCloseDone = false;
    const reClose = pExp.releaseAllLeases({ permanent: true }).then(() => { expCloseDone = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(expCloseDone, false);
    releaseLate({ ok: true, leaseId: 'exp-2-late' });
    await Promise.all([reRun, reRel, reClose]);
    assert.ok(expiredReturned.includes('exp-2-late'));

    // 4) Normal reset (permanent=false) keeps proxy reusable
    let reuseSeq = 0;
    const pReuse = createMonitorProxy({
      _daemonClient: {
        acquireLease: async () => ({ ok: true, leaseId: `re-${++reuseSeq}` }),
        releaseLease: async () => ({ ok: true }),
        rpc: async (_t, _a, { leaseId }) => ({ ok: true, leaseId }),
      },
    });
    assert.equal((await pReuse.handle({ action: 'snapshot', panelId: 'reuse-1', entryKind: 'aux_pane' })).structuredContent.ok, true);
    assert.equal((await pReuse.releaseAllLeases({ permanent: false })).ok, true);
    assert.equal((await pReuse.handle({ action: 'snapshot', panelId: 'reuse-2', entryKind: 'aux_pane' })).structuredContent.ok, true);

    // 5) Cleanup timeout reports CLEANUP_TIMEOUT honestly (never silent success)
    const pHang = createMonitorProxy({
      _daemonClient: {
        acquireLease: () => new Promise(() => {}),
        releaseLease: async () => ({ ok: true }),
      },
    });
    void pHang.handle({ action: 'snapshot', panelId: 'hang-1', entryKind: 'aux_pane' });
    const timeoutRes = await pHang.releaseAllLeases({ permanent: true, timeoutMs: 80 });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.code, 'CLEANUP_TIMEOUT');
    assert.ok(pHang.getLastCleanupErrors().length >= 1);
  });

  it('C-08 stdio: overlapping stdin close with concurrent first requests leaves 0 lingering leases', async () => {
    const sb = makeSandbox('c08-stdio-close');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
      timings: { idleGraceMs: 15_000, mcpAppLeaseTtlMs: 30_000 },
    });
    const child = spawn(process.execPath, ['--no-warnings', SERVER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        TEMP: sb.tempDir,
        TMP: sb.tempDir,
        USERPROFILE: sb.homeDir,
        HOME: sb.homeDir,
        APPDATA: path.join(sb.homeDir, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(sb.homeDir, 'AppData', 'Local'),
        CONTEXT_CACHE_DATA_DIR: sb.dataDir,
        ANTIGRAVITY_APP_DATA_DIR: sb.appDataDir,
        ANTIGRAVITY_CONFIG_DIR: sb.configDir,
        CONTEXT_CACHE_PLUGIN_DIR: sb.pluginDir,
        ANTIGRAVITY_AUDIT_LOG_PATH: sb.auditLogPath,
        CONTEXT_CACHE_DISABLE_AUTOSTART: '1',
      },
    });
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'race-a', entryKind: 'aux_pane' } } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'race-b', entryKind: 'global' } } }) + '\n');
      // Immediately close stdin right after sending concurrent requests
      setTimeout(() => { try { child.stdin.end(); } catch {} }, 20);
      await new Promise((resolve) => child.once('exit', resolve));
      assert.deepEqual(daemon.getLeasesSnapshot(), []);
    } finally {
      try { child.kill('SIGKILL'); } catch {}
      await daemon.stop('test_done');
    }
  });

  it('C-09: probe separates observedRev vs appliedRev, auto-refreshes on rev change, blocks stale epochs, detects UNKNOWN entryKind, and pauses after manual release', async () => {
    let rev = 'd1';
    let tokens = 120_000;
    let failSnapshot = false;
    let snapshotCalls = 0;
    const ctrl = createProbeController({ hostContext: null });

    // Without reliable hostContext/URL info, entryKind must honestly report UNKNOWN
    assert.equal(ctrl.state.entryKindDisplay, 'UNKNOWN');
    ctrl.updateEntryKindFromContext({ hostContext: { entrypoint: 'global' } });
    assert.equal(ctrl.state.entryKindDisplay, 'global');

    let resolveDeferredSnap = null;
    ctrl.attachApp({
      callServerTool: async ({ arguments: args }) => {
        if (args.action === 'snapshot') {
          snapshotCalls++;
          if (failSnapshot) {
            return { isError: true, structuredContent: { ok: false, code: 'TEMP_FAIL' } };
          }
          if (resolveDeferredSnap) {
            const p = resolveDeferredSnap;
            resolveDeferredSnap = null;
            return await p;
          }
          return {
            structuredContent: {
              ok: true,
              dataRev: rev,
              viewRev: 'v1',
              current: { conversationId: 'conv-1', usedTokens: tokens, limitTokens: 512_000, usedPct: 23.4, weightedCacheRate: 0.9 },
              sessionList: [],
            },
          };
        }
        if (args.action === 'heartbeat' && args.payload?.checkRev) {
          return {
            structuredContent: {
              ok: true,
              desktopOpen: false,
              serverState: 'Active',
              revision: { changed: args.payload.sinceDataRev !== rev, dataRev: rev, viewRev: 'v1' },
            },
          };
        }
        return { structuredContent: { ok: true, released: true, desktopOpen: false } };
      },
    });
    ctrl.state.connected = true;

    // 1) Initial snapshot sets both observed & applied rev
    await ctrl.doSnapshot({ bumpReqEpoch: true });
    assert.equal(ctrl.state.appliedDataRev, 'd1');
    assert.equal(ctrl.state.lastSnapshot.current.usedTokens, 120_000);

    // 2) Server rev advances + snapshot fails -> observedRev advances, appliedRev MUST NOT advance!
    rev = 'd2';
    tokens = 240_000;
    failSnapshot = true;
    await ctrl.runRevCheck();
    assert.equal(ctrl.state.observedDataRev, 'd2');
    assert.equal(ctrl.state.appliedDataRev, 'd1');
    assert.equal(ctrl.state.lastSnapshot.current.usedTokens, 120_000);

    // 3) Next revCheck retries & applies updated snapshot automatically!
    failSnapshot = false;
    await ctrl.runRevCheck();
    assert.equal(ctrl.state.appliedDataRev, 'd2');
    assert.equal(ctrl.state.lastSnapshot.current.usedTokens, 240_000);

    // 4) Stale in-flight snapshot after switching reqEpoch MUST NOT overwrite newer state!
    let finishOld;
    resolveDeferredSnap = new Promise((r) => { finishOld = r; });
    const oldSnap = ctrl.doSnapshot();
    const newerSnap = ctrl.doSnapshot({ bumpReqEpoch: true });
    finishOld({ structuredContent: { ok: true, dataRev: 'd-stale', viewRev: 'v-old', current: { conversationId: 'conv-stale', usedTokens: 999 } } });
    const [oldRes, newRes] = await Promise.all([oldSnap, newerSnap]);
    assert.equal(oldRes.dropped, true);
    assert.equal(newRes.ok, true);
    assert.equal(ctrl.state.appliedDataRev, 'd2');

    // 5) Manual release pauses polling & refuses auto snapshot until explicit remount
    await ctrl.doManualRelease('user_test');
    const callsBefore = snapshotCalls;
    const blocked = await ctrl.doSnapshot();
    assert.equal(blocked.code, 'MANUAL_RELEASED');
    assert.equal(snapshotCalls, callsBefore);

    await ctrl.doRemount();
    assert.equal(ctrl.state.manualReleased, false);
    assert.equal(ctrl.state.appliedDataRev, 'd2');
    await ctrl.destroy();
  });

  it('C-10: popoutStateQueue preserves distinct fields, drops stale 409 replays, rejects old generations, and drains final closing state boundedly', async () => {
    let serverRev = 1;
    let serverState = { windowMode: 'console', size: '560x760', position: { x: 100, y: 100 } };
    let firstConflict = true;
    const writes = [];
    const errs = [];

    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      maxRetries: 2,
      writeTimeoutMs: 500,
      drainTimeoutMs: 1000,
      getLatestRev: async () => serverRev,
      saveRpc: async (patch, rev) => {
        writes.push({ patch: { ...patch }, rev });
        if (firstConflict) {
          firstConflict = false;
          // Simulate concurrent external update bumping rev to 2 while first write is in flight
          serverRev = 2;
          await sleep(30);
          return { ok: false, code: 'PREFS_CONFLICT', currentFieldRevs: { 'desktop.popout': 2 } };
        }
        if (rev !== serverRev) {
          return { ok: false, code: 'PREFS_CONFLICT', currentFieldRevs: { 'desktop.popout': serverRev } };
        }
        serverState = { ...serverState, ...patch };
        serverRev += 1;
        return { ok: true, fieldRevs: { 'desktop.popout': serverRev } };
      },
      onError: (e) => errs.push(e),
    });

    // Rapid drag + resize + mode switch before first write finishes
    q.enqueue({ position: { x: 200, y: 200 }, size: '600x800' });
    await sleep(5);
    // Newer position supersedes old position while size MUST be preserved!
    q.enqueue({ position: { x: 320, y: 240 } });

    // Stale generation callback rejected
    const staleRes = q.enqueue({ windowMode: 'orb' }, { generation: 0 });
    assert.equal(staleRes.accepted, false);
    assert.equal(staleRes.reason, 'stale_generation');

    // Close immediately with final mode switch to minibar -> drains cleanly!
    const drainRes = await q.drain({ finalPatch: { windowMode: 'minibar' } });
    assert.equal(drainRes.ok, true);
    assert.equal(drainRes.timedOut, false);
    assert.deepEqual(serverState, { windowMode: 'minibar', size: '600x800', position: { x: 320, y: 240 } });
    assert.equal(q.isAccepting(), false);

    // Normal events after close starts are rejected
    assert.equal(q.enqueue({ windowMode: 'orb' }).accepted, false);
    assert.equal(errs.length, 0);

    // Bounded drain timeout on hung saveRpc
    const qHang = createPopoutStateQueue({
      initialRev: 1,
      writeTimeoutMs: 120,
      drainTimeoutMs: 150,
      getLatestRev: async () => 1,
      saveRpc: () => new Promise(() => {}),
    });
    qHang.enqueue({ windowMode: 'orb' });
    const hDrain = await qHang.drain();
    assert.equal(hDrain.ok, false);
    assert.ok(hDrain.errors.length >= 1);
  });
});
