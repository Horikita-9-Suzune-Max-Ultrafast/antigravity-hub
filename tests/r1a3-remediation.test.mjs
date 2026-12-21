import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { PopoutServerManager } from '../src/core/popout-server.mjs';
import {
  acquireSingleInstanceLock,
  getRuntimeWindowLockStatus,
} from '../src/core/standalone-lock.mjs';
import {
  handleConfigManage,
  acquireLegacyWindowLock,
  updateLegacyWindowLockHost,
  releaseLegacyWindowLock,
  hasLegacyWindowLock,
} from '../src/mcp/handlers/config.mjs';

function makeTempRoot(prefix) {
  const base = fs.existsSync('D:\\temp') ? 'D:\\temp' : os.tmpdir();
  const dir = path.join(base, `${prefix}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('R1-A.3 G-01: cancel in-flight open_popout, standalone acquires lock, failed old handshake does not retry or fallback', async () => {
  const root = makeTempRoot('r1a3-cancel-fail');
  const options = { dataDir: root };
  const popout = new PopoutServerManager({ ...options, getHtml: () => '<html></html>' });
  const entering = deferred();
  const gate = deferred();
  let attempts = 0;
  let fallback = 0;

  popout._hasWindowsWebView2 = () => true;
  popout._spawnAndHandshakeWinHost = async () => {
    attempts += 1;
    if (attempts === 1) {
      entering.resolve();
      await gate.promise;
    }
    return { ok: false, errBuf: 'simulated host failure' };
  };
  popout._launchBrowserFallback = () => {
    fallback += 1;
    return true;
  };

  let standaloneLock = null;
  try {
    const ctx = { options, popout };
    const openPromise = handleConfigManage({ action: 'open_popout' }, ctx);
    await entering.promise;

    // close_popout must return promptly without waiting for the paused handshake
    const closeRes = await handleConfigManage({ action: 'close_popout' }, ctx);
    assert.equal(closeRes.content[0].text, 'closed');
    assert.equal(hasLegacyWindowLock(popout), false);

    // Standalone acquires the shared lock cleanly
    standaloneLock = acquireSingleInstanceLock({ ...options, mode: 'standalone' });
    assert.equal(standaloneLock.acquired, true);
    assert.equal(getRuntimeWindowLockStatus(options).mode, 'standalone');

    // Resume old handshake with failure
    gate.resolve();
    const openRes = await openPromise;
    assert.equal(openRes.structuredContent.popoutStatus.launched, false);
    assert.equal(openRes.structuredContent.popoutStatus.running, false);
    assert.equal(openRes.structuredContent.popoutStatus.cancelled, true);
    assert.equal(attempts, 1, 'cancelled launch must not continue to Tier 2 host');
    assert.equal(fallback, 0, 'cancelled launch must not trigger browser fallback');

    const lockSt = getRuntimeWindowLockStatus(options);
    assert.equal(lockSt.running, true);
    assert.equal(lockSt.mode, 'standalone');
    assert.equal(lockSt.lock.nonce, standaloneLock.lock.nonce);
  } finally {
    standaloneLock?.release?.();
    await popout.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R1-A.3 G-01: cancel in-flight open_popout, late handshake returning ok=true still reports cancelled and leaves standalone lock intact', async () => {
  const root = makeTempRoot('r1a3-cancel-late-ok');
  const options = { dataDir: root };
  const readyCalls = [];
  const popout = new PopoutServerManager({
    ...options,
    getHtml: () => '<html></html>',
    onHostReady: (pid) => readyCalls.push(pid),
  });
  const entering = deferred();
  const gate = deferred();
  let attempts = 0;
  let fallback = 0;

  popout._hasWindowsWebView2 = () => true;
  popout._spawnAndHandshakeWinHost = async () => {
    attempts += 1;
    entering.resolve();
    await gate.promise;
    return { ok: true };
  };
  popout._launchBrowserFallback = () => {
    fallback += 1;
    return true;
  };

  let standaloneLock = null;
  try {
    const ctx = { options, popout };
    const openPromise = handleConfigManage({ action: 'open_popout' }, ctx);
    await entering.promise;

    await handleConfigManage({ action: 'close_popout' }, ctx);

    standaloneLock = acquireSingleInstanceLock({ ...options, mode: 'standalone' });
    assert.equal(standaloneLock.acquired, true);

    gate.resolve();
    const openRes = await openPromise;
    assert.equal(openRes.structuredContent.popoutStatus.launched, false);
    assert.equal(openRes.structuredContent.popoutStatus.running, false);
    assert.equal(openRes.structuredContent.popoutStatus.cancelled, true);
    assert.equal(attempts, 1);
    assert.equal(fallback, 0);
    assert.deepEqual(readyCalls, []);

    const lockSt = getRuntimeWindowLockStatus(options);
    assert.equal(lockSt.mode, 'standalone');
    assert.equal(lockSt.lock.nonce, standaloneLock.lock.nonce);
  } finally {
    standaloneLock?.release?.();
    await popout.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R1-A.3 G-01: cancel in-flight open_popout then immediately reopen succeeds without blocking and old completion cannot affect new window/lock', async () => {
  const root = makeTempRoot('r1a3-cancel-reopen');
  const options = { dataDir: root };
  const popout = new PopoutServerManager({ ...options, getHtml: () => '<html></html>' });
  const firstEntered = deferred();
  const firstGate = deferred();
  let attempts = 0;
  let fallback = 0;

  popout._hasWindowsWebView2 = () => true;
  popout._spawnAndHandshakeWinHost = async () => {
    attempts += 1;
    if (attempts === 1) {
      firstEntered.resolve();
      await firstGate.promise;
      return { ok: false, errBuf: 'late failure from cancelled attempt 1' };
    }
    popout.hostPid = process.pid;
    popout.hostMode = 'webview2';
    popout.hostStartedAt = Date.now();
    return { ok: true };
  };
  popout._launchBrowserFallback = () => {
    fallback += 1;
    return true;
  };

  try {
    const ctx = { options, popout };
    const p1 = handleConfigManage({ action: 'open_popout' }, ctx);
    await firstEntered.promise;

    await handleConfigManage({ action: 'close_popout' }, ctx);

    // Immediately reopen BEFORE p1's paused handshake finishes
    const p2Res = await handleConfigManage({ action: 'open_popout' }, ctx);
    assert.equal(p2Res.content[0].text, 'launched');
    assert.equal(p2Res.structuredContent.popoutStatus.launched, true);
    assert.equal(attempts, 2);

    const lockBeforeLate = getRuntimeWindowLockStatus(options);
    assert.equal(lockBeforeLate.running, true);
    assert.equal(lockBeforeLate.mode, 'legacy_popout');
    const lockNonce = lockBeforeLate.lock.nonce;
    const savedHostPid = popout.hostPid;
    assert.equal(savedHostPid, process.pid);

    // Now resume cancelled p1
    firstGate.resolve();
    const p1Res = await p1;
    assert.equal(p1Res.structuredContent.popoutStatus.launched, false);
    assert.equal(p1Res.structuredContent.popoutStatus.cancelled, true);

    // Neither Tier 2 nor browser fallback ran; new window & lock are untouched
    assert.equal(attempts, 2);
    assert.equal(fallback, 0);
    assert.equal(popout.hostPid, savedHostPid);
    assert.equal(popout.hostMode, 'webview2');
    const lockAfterLate = getRuntimeWindowLockStatus(options);
    assert.equal(lockAfterLate.running, true);
    assert.equal(lockAfterLate.mode, 'legacy_popout');
    assert.equal(lockAfterLate.lock.nonce, lockNonce);

    // A duplicate open_popout check while p2 is live must NOT be stuck on p1's stale in-flight entry
    // Clear hostPid before stop so stop() does not kill the test process itself
    popout.hostPid = null;
    await handleConfigManage({ action: 'close_popout' }, ctx);
    assert.equal(getRuntimeWindowLockStatus(options).running, false);
  } finally {
    popout.hostPid = null;
    releaseLegacyWindowLock(popout);
    await popout.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R1-A.3 G-01: cancelled real host stdout READY/CLOSED and stale lock-handle helpers cannot touch newer window or lock', async () => {
  const root = makeTempRoot('r1a3-stale-callbacks');
  const options = { dataDir: root };
  const readyPids = [];
  const closedPids = [];
  const popout = new PopoutServerManager({
    ...options,
    getHtml: () => '<html></html>',
    onHostReady: (pid) => readyPids.push(pid),
    onHostClosed: (pid) => closedPids.push(pid),
  });

  // Part A: stale lock handle cannot update or release a newer lock handle
  const l1 = acquireLegacyWindowLock(popout, options, { hostPid: 11111 });
  assert.equal(l1.acquired, true);
  releaseLegacyWindowLock(popout, l1);
  const l2 = acquireLegacyWindowLock(popout, options, { hostPid: 22222 });
  assert.equal(l2.acquired, true);

  const updStale = updateLegacyWindowLockHost(popout, options, 11111, l1);
  assert.equal(updStale.acquired, false);
  assert.equal(updStale.reason, 'lock_replaced');
  assert.equal(releaseLegacyWindowLock(popout, l1), false);
  assert.equal(getRuntimeWindowLockStatus(options).lock.hostPid, 22222);

  // Part B: cancelled real _spawnAndHandshakeWinHost suppresses late READY and CLOSED callbacks
  const markerFile = path.join(root, 'go.flag');
  const dummyScript = `
    const fs = require('node:fs');
    const wait = () => {
      if (!fs.existsSync(${JSON.stringify(markerFile)})) {
        return setTimeout(wait, 20);
      }
      console.log('READY:' + process.pid);
      console.log('CLOSED');
      setTimeout(() => process.exit(0), 20);
    };
    wait();
  `;
  try {
    const staleToken = 99999; // non-active token simulating cancelled launch
    popout._launchGeneration = 100000;
    popout._activeLaunchToken = 100000;
    const spawnRes = await popout._spawnAndHandshakeWinHost(process.execPath, ['-e', dummyScript], staleToken);
    assert.equal(spawnRes.ok, false);
    assert.equal(spawnRes.cancelled, true);

    fs.writeFileSync(markerFile, '1', 'utf8');
    await new Promise((r) => setTimeout(r, 120));

    assert.deepEqual(readyPids, [], 'cancelled host must never fire onHostReady');
    assert.deepEqual(closedPids, [], 'cancelled host must never fire onHostClosed');
    assert.equal(hasLegacyWindowLock(popout), true);
    assert.equal(getRuntimeWindowLockStatus(options).lock.hostPid, 22222);
    assert.equal(getRuntimeWindowLockStatus(options).lock.nonce, l2.lock.nonce);

    // Part C: real spawned child cancelled mid-handshake emits READY + CLOSED late -> suppressed and lock untouched
    const midMarker = path.join(root, 'mid-go.flag');
    const midScript = `
      const fs = require('node:fs');
      const wait = () => {
        if (!fs.existsSync(${JSON.stringify(midMarker)})) {
          return setTimeout(wait, 20);
        }
        console.log('READY:' + process.pid);
        console.log('CLOSED');
        setTimeout(() => process.exit(0), 20);
      };
      wait();
    `;
    const activeToken = ++popout._launchGeneration;
    popout._activeLaunchToken = activeToken;
    const midPromise = popout._spawnAndHandshakeWinHost(process.execPath, ['-e', midScript], activeToken);
    await new Promise((r) => setTimeout(r, 60));
    const spawnedPid = popout.hostPid;
    assert.ok(spawnedPid && spawnedPid !== process.pid);

    // Cancel mid-handshake (simulating stop() + new window taking over hostPid)
    popout._invalidateActiveLaunch();
    popout.hostPid = 22222;
    popout.hostMode = 'webview2';
    fs.writeFileSync(midMarker, '1', 'utf8');

    const midRes = await midPromise;
    assert.equal(midRes.ok, false);
    assert.equal(midRes.cancelled, true);
    await new Promise((r) => setTimeout(r, 120));

    assert.deepEqual(readyPids, [], 'mid-cancelled host must never fire onHostReady');
    assert.deepEqual(closedPids, [], 'mid-cancelled host must never fire onHostClosed');
    assert.equal(popout.hostPid, 22222, 'mid-cancelled host must not overwrite new hostPid');
    assert.equal(hasLegacyWindowLock(popout), true);
    assert.equal(getRuntimeWindowLockStatus(options).lock.nonce, l2.lock.nonce);
    try {
      process.kill(spawnedPid);
    } catch {
      // already exited
    }
  } finally {
    popout.hostPid = null;
    releaseLegacyWindowLock(popout);
    await popout.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R1-A.3 G-01: normal (non-cancelled) startup failure preserves controlled Tier 2 and browser fallback', async () => {
  const root = makeTempRoot('r1a3-normal-fallback');
  const options = { dataDir: root };

  // Case A: Tier 1 fails -> Tier 2 fails -> Browser fallback succeeds
  const popout1 = new PopoutServerManager({ ...options, getHtml: () => '<html></html>' });
  let attempts1 = 0;
  let fallback1 = 0;
  popout1._hasWindowsWebView2 = () => true;
  popout1._spawnAndHandshakeWinHost = async () => {
    attempts1 += 1;
    return { ok: false, errBuf: `tier-${attempts1}-failed` };
  };
  popout1._launchBrowserFallback = () => {
    fallback1 += 1;
    popout1.hostMode = 'browser-app';
    popout1.hostStartedAt = Date.now();
    return true;
  };

  // Case B: Tier 1 fails -> Tier 2 succeeds (no browser fallback)
  const popout2 = new PopoutServerManager({ ...options, getHtml: () => '<html></html>' });
  let attempts2 = 0;
  let fallback2 = 0;
  popout2._hasWindowsWebView2 = () => true;
  popout2._spawnAndHandshakeWinHost = async () => {
    attempts2 += 1;
    if (attempts2 === 1) {
      return { ok: false, errBuf: 'tier-1-failed' };
    }
    popout2.hostPid = process.pid;
    popout2.hostMode = 'webview2';
    popout2.hostStartedAt = Date.now();
    return { ok: true };
  };
  popout2._launchBrowserFallback = () => {
    fallback2 += 1;
    return true;
  };

  try {
    const res1 = await handleConfigManage({ action: 'open_popout' }, { options, popout: popout1 });
    assert.equal(res1.content[0].text, 'launched');
    assert.equal(res1.structuredContent.popoutStatus.launched, true);
    assert.equal(attempts1, 2, 'normal Tier 1 failure must retry Tier 2');
    assert.equal(fallback1, 1, 'normal Tier 1+2 failure must run browser fallback');
    assert.equal(getRuntimeWindowLockStatus(options).mode, 'legacy_popout');
    await handleConfigManage({ action: 'close_popout' }, { options, popout: popout1 });

    const res2 = await handleConfigManage({ action: 'open_popout' }, { options, popout: popout2 });
    assert.equal(res2.content[0].text, 'launched');
    assert.equal(res2.structuredContent.popoutStatus.launched, true);
    assert.equal(attempts2, 2);
    assert.equal(fallback2, 0);
    assert.equal(getRuntimeWindowLockStatus(options).mode, 'legacy_popout');
    popout2.hostPid = null;
    await handleConfigManage({ action: 'close_popout' }, { options, popout: popout2 });
  } finally {
    popout2.hostPid = null;
    releaseLegacyWindowLock(popout1);
    releaseLegacyWindowLock(popout2);
    await popout1.stop();
    await popout2.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
