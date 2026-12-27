import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import {
  acquireNamedLock,
  acquireSingleInstanceLock,
  getNamedLockStatus,
  isProcessAlive,
  verifyLockLive,
} from '../src/core/standalone-lock.mjs';
import { getActiveWinLockGuardCount } from '../src/core/win-lock-guard.mjs';
import { classifyFirstRaceObservation } from '../scripts/lib/a04-classifier.mjs';

const R2_LOCK_URL = new URL('../src/core/standalone-lock.mjs', import.meta.url).href;
const R1_LOCK_PATH = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-independent-r1\\r1-final.2\\AntigravityHub-Monitor-r1-final2\\src\\core\\standalone-lock.mjs';
const R1_LOCK_URL = 'file:///D:/Antigravity-Outputs/packages/antigravity-hub-independent-r1/r1-final.2/AntigravityHub-Monitor-r1-final2/src/core/standalone-lock.mjs';
const TEST_ROOT = 'D:\\temp\\hub-r2-test\\r2-1-8-c30-c32';
const createdDirs = [];

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  createdDirs.push(root);
  return { root, dataDir, dp: getDataPaths({ dataDir }) };
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function spawnNodeScript(code, env = {}) {
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  const lines = [];
  const waiters = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    stdout += d;
    buf += d;
    const parts = buf.split(/\r?\n/);
    buf = parts.pop() ?? '';
    for (const l of parts) {
      if (!l.trim()) continue;
      lines.push(l);
      for (const w of [...waiters]) w(l);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  const waitLine = (pred, timeoutMs = 15_000) => new Promise((resolve, reject) => {
    for (const l of lines) { if (pred(l)) return resolve(l); }
    const timer = setTimeout(() => {
      const idx = waiters.indexOf(fn);
      if (idx >= 0) waiters.splice(idx, 1);
      reject(new Error(`timeout waiting for line; stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    const fn = (l) => {
      if (pred(l)) {
        clearTimeout(timer);
        const idx = waiters.indexOf(fn);
        if (idx >= 0) waiters.splice(idx, 1);
        resolve(l);
      }
    };
    waiters.push(fn);
  });
  const waitExit = (timeoutMs = 15_000) => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve({ code: child.exitCode, stdout, stderr });
    const timer = setTimeout(() => resolve({ code: null, timedOut: true, stdout, stderr }), timeoutMs);
    child.once('exit', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
  const killSafe = () => {
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch {}
  };
  return { child, waitLine, waitExit, killSafe };
}

async function waitFile(filePath, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1.8 C-30: TOCTOU-immune stale lock reclamation (R2/R2 and frozen R1/R2)', () => {
  async function runDelayedR2ReclaimCase(label, { rivalModuleUrl, rivalFn, rivalMode }) {
    const sb = makeSandbox(label);
    const lockFile = sb.dp.monitorLockFile;
    const gateDir = path.join(sb.root, 'gate');
    fs.mkdirSync(gateDir, { recursive: true });
    const delayMarker = path.join(gateDir, 'after-handle-verify.flag');
    const resumeMarker = path.join(gateDir, 'resume-delete.flag');

    // Step 1: Process S acquires lock and exits WITHOUT release -> real stale dead-PID lock
    const procS = spawnNodeScript(`
      import { acquireSingleInstanceLock } from ${JSON.stringify(R2_LOCK_URL)};
      const r = acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
      console.log(JSON.stringify({ event: 'S_OK', acquired: r.acquired, pid: process.pid, nonce: r.lock?.nonce }));
      process.exit(0);
    `);
    const sExit = await procS.waitExit();
    assert.equal(sExit.code, 0);
    const staleLock = readJson(lockFile);
    assert.ok(staleLock && staleLock.pid > 0, 'stale lock must exist on disk');

    // Step 2: Process A (R2) begins stale reclaim and pauses AFTER handle binding + fingerprint verification,
    //         immediately BEFORE calling SetFileInformationByHandle(DeleteByHandle).
    const procA = spawnNodeScript(`
      import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
      const r = acquireNamedLock(${JSON.stringify(lockFile)}, {
        dataDir: ${JSON.stringify(sb.dataDir)},
        mode: 'daemon_v2',
        _testDeleteDelayMarker: ${JSON.stringify(delayMarker)},
        _testDeleteResumeMarker: ${JSON.stringify(resumeMarker)},
      });
      console.log(JSON.stringify({
        event: 'A_DONE',
        pid: process.pid,
        acquired: r.acquired,
        reason: r.reason || null,
        ownerMode: r.ownerMode || null,
        existingPid: r.existingLock?.pid ?? null,
        existingNonce: r.existingLock?.nonce ?? null,
        guardMode: r.guardMode || null,
      }));
      if (r.acquired) r.release();
      process.exit(0);
    `);

    const procB = { killSafe: () => {} };
    try {
      const reachedDelay = await waitFile(delayMarker, 12_000);
      assert.equal(reachedDelay, true, `${label}: process A must reach post-verify handle-delete barrier`);

      // Step 3: Rival process B (R2 or real frozen R1-Final.2) reclaims stale lock & holds it alive!
      const b = spawnNodeScript(`
        import { ${rivalFn} as acq } from ${JSON.stringify(rivalModuleUrl)};
        const r = ${rivalFn === 'acquireNamedLock'
          ? `acq(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(rivalMode)} })`
          : `acq({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(rivalMode)} })`
        };
        console.log(JSON.stringify({ event: 'B_ACQUIRED', pid: process.pid, acquired: r.acquired, reason: r.reason || null, ownerMode: r.ownerMode || null, nonce: r.lock?.nonce || null, mode: r.lock?.mode || null }));
        process.stdin.resume();
        process.stdin.on('data', (d) => {
          if (String(d).includes('EXIT')) {
            if (r.acquired) r.release();
            console.log(JSON.stringify({ event: 'B_RELEASED' }));
            process.exit(0);
          }
        });
      `);
      procB.killSafe = b.killSafe;

      const bInfo = JSON.parse(await b.waitLine((l) => l.includes('B_ACQUIRED')));
      assert.equal(bInfo.acquired, true, `${label}: rival B must cleanly reclaim stale lock: ${JSON.stringify(bInfo)}`);
      const lockOwnedByB = readJson(lockFile);
      assert.equal(lockOwnedByB?.pid, bInfo.pid);
      assert.equal(lockOwnedByB?.nonce, bInfo.nonce);

      // Step 4: Resume A's handle-bound DeleteByHandle; A MUST NOT delete B's live lock and MUST return acquired=false!
      fs.writeFileSync(resumeMarker, 'go', 'utf8');
      const aDone = JSON.parse(await procA.waitLine((l) => l.includes('A_DONE')));
      const aExit = await procA.waitExit();
      assert.equal(aExit.code, 0);
      assert.equal(aDone.acquired, false, `${label}: delayed R2 A must NOT acquire while rival B is alive: ${JSON.stringify(aDone)}`);
      assert.equal(aDone.existingPid, bInfo.pid);
      assert.equal(aDone.existingNonce, bInfo.nonce);

      // Verify B's lock file is STILL intact on disk and B is still alive
      assert.equal(isProcessAlive(bInfo.pid), true, `${label}: rival B must stay alive`);
      assert.equal(fs.existsSync(lockFile), true, `${label}: rival B lock file must remain intact`);
      const lockAfterA = readJson(lockFile);
      assert.equal(lockAfterA?.pid, bInfo.pid);
      assert.equal(lockAfterA?.nonce, bInfo.nonce);

      // Cleanly release B
      b.child.stdin.write('EXIT\n');
      const bExit = await b.waitExit();
      assert.equal(bExit.code, 0);
      assert.equal(fs.existsSync(lockFile), false, `${label}: lock must be cleanly deleted on B release`);
    } finally {
      procA.killSafe();
      procB.killSafe();
    }
  }

  it('1. R2/R2 deterministic delayed stale reclaim (3 consecutive rounds): zero live-lock deletion, zero dual ownership', async () => {
    for (let round = 1; round <= 3; round++) {
      await runDelayedR2ReclaimCase(`c30-r2-r2-r${round}`, {
        rivalModuleUrl: R2_LOCK_URL,
        rivalFn: 'acquireNamedLock',
        rivalMode: 'daemon_v2',
      });
    }
  });

  it('2. Frozen R1/R2 deterministic delayed stale reclaim (Codex Repro B, 3 consecutive rounds): delayed R2 never deletes frozen R1 live lock', async () => {
    if (!fs.existsSync(R1_LOCK_PATH)) return;
    for (let round = 1; round <= 3; round++) {
      await runDelayedR2ReclaimCase(`c30-r1-r2-r${round}`, {
        rivalModuleUrl: R1_LOCK_URL,
        rivalFn: 'acquireSingleInstanceLock',
        rivalMode: 'standalone',
      });
    }
  });

  it('3. Reverse cross-version (Frozen R1 delayed before fs.unlinkSync, R2 reclaims first): Windows FILE_SHARE_READ blocks frozen R1 unlink with EBUSY', async () => {
    if (!fs.existsSync(R1_LOCK_PATH)) return;
    const sb = makeSandbox('c30-reverse-r1-delayed');
    const lockFile = sb.dp.monitorLockFile;
    const gateDir = path.join(sb.root, 'gate');
    fs.mkdirSync(gateDir, { recursive: true });
    const resumeMarker = path.join(gateDir, 'resume-r1-unlink.flag');

    // Create real stale dead-PID lock
    const procS = spawnNodeScript(`
      import { acquireSingleInstanceLock } from ${JSON.stringify(R2_LOCK_URL)};
      acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
      process.exit(0);
    `);
    await procS.waitExit();
    assert.equal(fs.existsSync(lockFile), true);

    // Frozen R1 starts reclaim and pauses right before its L499 fs.unlinkSync(monitorLockFile)
    const procR1 = spawnNodeScript(`
      import fs from 'node:fs';
      import { acquireSingleInstanceLock } from ${JSON.stringify(R1_LOCK_URL)};
      const origUnlink = fs.unlinkSync.bind(fs);
      const target = ${JSON.stringify(lockFile)}.toLowerCase();
      let paused = false;
      fs.unlinkSync = function(p) {
        if (!paused && String(p).toLowerCase() === target) {
          paused = true;
          console.log(JSON.stringify({ event: 'R1_PAUSED_BEFORE_UNLINK', pid: process.pid }));
          const sab = new Int32Array(new SharedArrayBuffer(4));
          const deadline = Date.now() + 15000;
          while (!fs.existsSync(${JSON.stringify(resumeMarker)}) && Date.now() < deadline) {
            Atomics.wait(sab, 0, 0, 10);
          }
        }
        return origUnlink(p);
      };
      const r = acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
      console.log(JSON.stringify({ event: 'R1_DONE', pid: process.pid, acquired: r.acquired, reason: r.reason || null }));
      if (r.acquired) r.release();
      process.exit(0);
    `);

    const procR2 = { killSafe: () => {} };
    try {
      await procR1.waitLine((l) => l.includes('R1_PAUSED_BEFORE_UNLINK'));

      // R2 reclaims stale lock and holds it with kernel FILE_SHARE_READ protection
      const r2 = spawnNodeScript(`
        import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
        const r = acquireNamedLock(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'daemon_v2' });
        console.log(JSON.stringify({ event: 'R2_ACQUIRED', pid: process.pid, acquired: r.acquired, nonce: r.lock?.nonce || null, guardMode: r.guardMode || null }));
        process.stdin.resume();
        process.stdin.on('data', (d) => {
          if (String(d).includes('EXIT')) {
            if (r.acquired) r.release();
            process.exit(0);
          }
        });
      `);
      procR2.killSafe = r2.killSafe;

      const r2Info = JSON.parse(await r2.waitLine((l) => l.includes('R2_ACQUIRED')));
      assert.equal(r2Info.acquired, true);
      assert.equal(r2Info.guardMode, 'win32_handle_guard');

      // Resume frozen R1's delayed fs.unlinkSync -> kernel rejects with EBUSY/EPERM; R1 fails closed!
      fs.writeFileSync(resumeMarker, 'go', 'utf8');
      const r1Done = JSON.parse(await procR1.waitLine((l) => l.includes('R1_DONE')));
      await procR1.waitExit();
      assert.equal(r1Done.acquired, false, `delayed frozen R1 must fail closed when R2 holds protected lock: ${JSON.stringify(r1Done)}`);
      assert.match(String(r1Done.reason || ''), /^stale_unlink_failed:(EBUSY|EPERM|EACCES)$/);

      // Verify R2's lock is completely untouched
      const lockAfter = readJson(lockFile);
      assert.equal(lockAfter?.pid, r2Info.pid);
      assert.equal(lockAfter?.nonce, r2Info.nonce);

      r2.child.stdin.write('EXIT\n');
      await r2.waitExit();
      assert.equal(fs.existsSync(lockFile), false);
    } finally {
      procR1.killSafe();
      procR2.killSafe();
    }
  });

  it('4. 4-way concurrent R2 stale-lock reclamation storm produces strictly 1 winner and 3 rejected losers', async () => {
    const sb = makeSandbox('c30-4way-stale-storm');
    const lockFile = sb.dp.monitorLockFile;
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999998, mode: 'daemon_v2', nonce: 'dead_storm', startedAtMs: 1 }), 'utf8');

    const code = `
      import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
      const wid = Number(process.env.WID);
      let held = null;
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => {
        const s = String(d);
        if (s.includes('GO')) {
          const r = acquireNamedLock(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'daemon_v2' });
          if (r.acquired) {
            held = r;
            console.log(JSON.stringify({ event: 'WIN', wid, pid: process.pid, nonce: r.lock?.nonce }));
          } else {
            console.log(JSON.stringify({ event: 'LOSE', wid, pid: process.pid, reason: r.reason, existingPid: r.existingLock?.pid ?? null }));
            process.exit(0);
          }
        }
        if (s.includes('RELEASE')) {
          if (held) held.release();
          console.log(JSON.stringify({ event: 'REL', wid }));
          process.exit(0);
        }
      });
      console.log(JSON.stringify({ event: 'READY', wid }));
    `;
    const workers = [1, 2, 3, 4].map((wid) => spawnNodeScript(code, { WID: String(wid) }));
    try {
      await Promise.all(workers.map((w) => w.waitLine((l) => l.includes('"READY"'))));
      for (const w of workers) w.child.stdin.write('GO\n');
      const outcomes = await Promise.all(
        workers.map(async (w) => ({ w, info: JSON.parse(await w.waitLine((l) => l.includes('"WIN"') || l.includes('"LOSE"'))) }))
      );
      const winners = outcomes.filter((x) => x.info.event === 'WIN');
      const losers = outcomes.filter((x) => x.info.event === 'LOSE');
      assert.equal(winners.length, 1, `expected exactly 1 winner, got ${winners.length}: ${JSON.stringify(outcomes.map((x) => x.info))}`);
      assert.equal(losers.length, 3);
      for (const l of losers) {
        const ex = await l.w.waitExit();
        assert.equal(ex.code, 0);
      }
      const onDisk = readJson(lockFile);
      assert.equal(onDisk?.pid, winners[0].info.pid);
      assert.equal(onDisk?.nonce, winners[0].info.nonce);

      winners[0].w.child.stdin.write('RELEASE\n');
      await winners[0].w.waitLine((l) => l.includes('"REL"'));
      const winEx = await winners[0].w.waitExit();
      assert.equal(winEx.code, 0);
      assert.equal(fs.existsSync(lockFile), false);
    } finally {
      for (const w of workers) w.killSafe();
    }
  });

  it('5. SIGKILL crash of R2 owner auto-releases guard handle so both R2 and frozen R1 can recover cleanly', async () => {
    const sb = makeSandbox('c30-sigkill-recovery');
    const lockFile = sb.dp.monitorLockFile;
    const victim = spawnNodeScript(`
      import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
      const r = acquireNamedLock(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'daemon_v2' });
      console.log(JSON.stringify({ event: 'HELD', pid: process.pid, acquired: r.acquired, nonce: r.lock?.nonce }));
      setInterval(() => {}, 10000);
    `);
    try {
      const held = JSON.parse(await victim.waitLine((l) => l.includes('HELD')));
      assert.equal(held.acquired, true);
      // Crash owner abruptly with SIGKILL (no release!)
      victim.child.kill('SIGKILL');
      await victim.waitExit();

      // Wait briefly for OS handle cleanup (parent watcher exits guard in < 20ms)
      await new Promise((r) => setTimeout(r, 120));

      // Lock file still exists on disk (crash scene preserved), and R2 reclaims it cleanly
      assert.equal(fs.existsSync(lockFile), true);
      const rec = acquireNamedLock(lockFile, { dataDir: sb.dataDir, mode: 'daemon_v2' });
      assert.equal(rec.acquired, true, `R2 must recover after SIGKILL crash: ${JSON.stringify(rec)}`);
      assert.notEqual(rec.lock.nonce, held.nonce);
      rec.release();
      assert.equal(fs.existsSync(lockFile), false);

      // Also verify real frozen R1-Final.2 can cleanly recover after an R2 owner is SIGKILL-crashed!
      if (fs.existsSync(R1_LOCK_PATH)) {
        const victim2 = spawnNodeScript(`
          import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
          const r = acquireNamedLock(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'daemon_v2' });
          console.log(JSON.stringify({ event: 'HELD2', pid: process.pid, acquired: r.acquired, nonce: r.lock?.nonce }));
          setInterval(() => {}, 10000);
        `);
        try {
          const held2 = JSON.parse(await victim2.waitLine((l) => l.includes('HELD2')));
          assert.equal(held2.acquired, true);
          victim2.child.kill('SIGKILL');
          await victim2.waitExit();
          await new Promise((r) => setTimeout(r, 120));
          const r1Mod = await import(R1_LOCK_URL);
          const r1Rec = r1Mod.acquireSingleInstanceLock({ dataDir: sb.dataDir, mode: 'standalone' });
          assert.equal(r1Rec.acquired, true, `frozen R1 must recover after R2 SIGKILL crash: ${JSON.stringify(r1Rec)}`);
          r1Rec.release();
          assert.equal(fs.existsSync(lockFile), false);
        } finally {
          victim2.killSafe();
        }
      }
      assert.equal(getActiveWinLockGuardCount(), 0);
    } finally {
      victim.killSafe();
    }
  });

  it('6. Stale update/release cannot overwrite or delete a newer owner; fail-closed on identity unavailable, initializing, corrupt & guard unavailable', async () => {
    const sb = makeSandbox('c30-edge-failclosed');
    const lockFile = sb.dp.monitorLockFile;
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });

    // 6a. Stale update & release after own release cannot touch new owner's lock
    const first = acquireNamedLock(lockFile, { dataDir: sb.dataDir, mode: 'desktop_window' });
    assert.equal(first.acquired, true);
    const updated1 = first.update({ hostPid: 12345, reloadCount: 2 });
    assert.equal(updated1.hostPid, 12345);
    assert.equal(readJson(lockFile)?.hostPid, 12345);
    first.release();

    const second = acquireNamedLock(lockFile, { dataDir: sb.dataDir, mode: 'desktop_window' });
    assert.equal(second.acquired, true);
    const secondNonce = second.lock.nonce;
    // Delayed update/release from first must be no-op
    first.update({ hostPid: 99999, reloadCount: 99 });
    first.release();
    const afterStaleCalls = readJson(lockFile);
    assert.equal(afterStaleCalls?.nonce, secondNonce);
    assert.equal(afterStaleCalls?.hostPid, null);

    // External rename/unlink while second holds lock must fail at OS kernel level
    const tmpHijack = `${lockFile}.hijack.tmp`;
    fs.writeFileSync(tmpHijack, '{"hijack":true}', 'utf8');
    assert.throws(() => fs.unlinkSync(lockFile), (err) => ['EBUSY', 'EPERM', 'EACCES'].includes(err?.code));
    assert.throws(() => fs.renameSync(tmpHijack, lockFile), (err) => ['EBUSY', 'EPERM', 'EACCES'].includes(err?.code));
    try { fs.unlinkSync(tmpHijack); } catch {}
    assert.equal(readJson(lockFile)?.nonce, secondNonce);
    second.release();

    // 6b. Identity unavailable (throw or null return) MUST fail closed and NEVER delete lock!
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 44444, mode: 'daemon_v2', nonce: 'id_unavail', startedAtMs: Date.now() }), 'utf8');
    const liveThrow = verifyLockLive({ pid: 44444, mode: 'daemon_v2' }, {
      queryIdentityFn: () => { throw new Error('WMI_DENIED'); },
    });
    assert.equal(liveThrow.alive, true);
    assert.equal(liveThrow.reason, 'identity_unavailable');

    const liveNull = verifyLockLive({ pid: 44444, mode: 'daemon_v2' }, {
      queryIdentityFn: () => null,
    });
    assert.equal(liveNull.alive, true);
    assert.equal(liveNull.reason, 'identity_unavailable');

    const acqUnavail = acquireNamedLock(lockFile, {
      dataDir: sb.dataDir,
      mode: 'daemon_v2',
      _queryProcessIdentity: () => { throw new Error('ACCESS_DENIED'); },
    });
    assert.equal(acqUnavail.acquired, false);
    assert.equal(fs.existsSync(lockFile), true, 'lock must NOT be deleted when identity is unavailable');
    fs.unlinkSync(lockFile);

    // 6c. Fresh 0-byte initializing lock MUST NOT be deleted
    fs.writeFileSync(lockFile, '', 'utf8');
    const acqInit = acquireNamedLock(lockFile, { dataDir: sb.dataDir, mode: 'daemon_v2', _pendingGraceMs: 2000 });
    assert.equal(acqInit.acquired, false);
    assert.equal(acqInit.reason, 'lock_initializing');
    assert.equal(fs.existsSync(lockFile), true);

    // 6d. Aged corrupt lock (beyond grace period) MUST be safely reclaimed
    const pastTime = new Date(Date.now() - 5000);
    fs.writeFileSync(lockFile, '{corrupt json', 'utf8');
    fs.utimesSync(lockFile, pastTime, pastTime);
    const acqCorrupt = acquireNamedLock(lockFile, { dataDir: sb.dataDir, mode: 'daemon_v2' });
    assert.equal(acqCorrupt.acquired, true);
    acqCorrupt.release();

    // 6e. Windows guard unavailable on stale lock MUST fail closed (never fall back to unguarded unlinkSync)
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999997, mode: 'standalone', nonce: 'guard_off' }), 'utf8');
    const prevDisable = process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD;
    process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD = '1';
    try {
      const noGuard = acquireNamedLock(lockFile, { dataDir: sb.dataDir, mode: 'daemon_v2' });
      assert.equal(noGuard.acquired, false);
      assert.equal(noGuard.reason, 'stale_reclaim_guard_unavailable');
      assert.equal(fs.existsSync(lockFile), true, 'must NOT blindly unlink stale lock when win guard is unavailable');
    } finally {
      if (prevDisable === undefined) delete process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD;
      else process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD = prevDisable;
    }
    fs.unlinkSync(lockFile);

    // 6f. Multi-lock within same process (runtime.lock + desktop-window.lock) & zero leftover guard process
    const rt = acquireNamedLock(sb.dp.monitorLockFile, { dataDir: sb.dataDir, mode: 'daemon_v2' });
    const dt = acquireNamedLock(sb.dp.desktopWindowLockFile, { dataDir: sb.dataDir, mode: 'desktop_window' });
    assert.equal(rt.acquired, true);
    assert.equal(dt.acquired, true);
    assert.equal(getNamedLockStatus(sb.dp.desktopWindowLockFile).running, true);
    rt.release();
    assert.equal(fs.existsSync(sb.dp.monitorLockFile), false);
    assert.equal(fs.existsSync(sb.dp.desktopWindowLockFile), true);
    dt.release();
    assert.equal(fs.existsSync(sb.dp.desktopWindowLockFile), false);
    assert.equal(getActiveWinLockGuardCount(), 0, 'guard helper must shut down cleanly when 0 locks remain');
  });

  it('7. Frozen R1-Final.2 and R2 concurrent reclamation of same dead-PID stale lock (3 rounds) + PID-reuse creationTime/exec mismatch + multi-dataDir isolation', async () => {
    // 7a. PID reuse (creation time mismatch and exec mismatch) safely reclaimed via DELETE_IF_MATCH
    const sbReuse = makeSandbox('c30-pid-reuse');
    const lkReuse = sbReuse.dp.monitorLockFile;
    fs.mkdirSync(path.dirname(lkReuse), { recursive: true });
    fs.writeFileSync(
      lkReuse,
      JSON.stringify({
        pid: 42424,
        mode: 'standalone',
        execHint: 'node',
        processCreationTimeMs: 1_000_000_000_000,
        nonce: 'reused_pid_old',
      }),
      'utf8'
    );
    const recTime = acquireNamedLock(lkReuse, {
      dataDir: sbReuse.dataDir,
      mode: 'daemon_v2',
      _queryProcessIdentity: (pid) =>
        pid === process.pid
          ? { alive: true, execName: 'node', creationTimeMs: Date.now() }
          : { alive: true, execName: 'node', creationTimeMs: 1_700_000_000_000 },
    });
    assert.equal(recTime.acquired, true, 'creation-time mismatch stale lock must be safely reclaimed');
    recTime.release();

    // 7b. Multi-dataDir isolation with concurrent locks
    const sbA = makeSandbox('c30-iso-a');
    const sbB = makeSandbox('c30-iso-b');
    const lA = acquireNamedLock(sbA.dp.monitorLockFile, { dataDir: sbA.dataDir, mode: 'daemon_v2' });
    const lB = acquireNamedLock(sbB.dp.monitorLockFile, { dataDir: sbB.dataDir, mode: 'daemon_v2' });
    assert.equal(lA.acquired, true);
    assert.equal(lB.acquired, true);
    assert.notEqual(lA.lock.nonce, lB.lock.nonce);
    lA.release();
    assert.equal(fs.existsSync(sbA.dp.monitorLockFile), false);
    assert.equal(fs.existsSync(sbB.dp.monitorLockFile), true);
    lB.release();
    assert.equal(fs.existsSync(sbB.dp.monitorLockFile), false);

    // 7c. Real frozen R1-Final.2 and R2 concurrent race on the SAME dead-PID stale lock (3 rounds)
    if (fs.existsSync(R1_LOCK_PATH)) {
      for (let round = 1; round <= 3; round++) {
        const sb = makeSandbox(`c30-r1-r2-same-stale-${round}`);
        const lockFile = sb.dp.monitorLockFile;
        fs.mkdirSync(path.dirname(lockFile), { recursive: true });
        fs.writeFileSync(lockFile, JSON.stringify({ pid: 999991 + round, mode: 'standalone', nonce: `stale_r${round}` }), 'utf8');

        const mkCode = (modUrl, fnName, modeName) => `
          import { ${fnName} as acq } from ${JSON.stringify(modUrl)};
          let held = null;
          process.stdin.setEncoding('utf8');
          process.stdin.on('data', (d) => {
            const s = String(d);
            if (s.includes('GO')) {
              const r = ${fnName === 'acquireNamedLock'
                ? `acq(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(modeName)} })`
                : `acq({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(modeName)} })`
              };
              if (r.acquired) {
                held = r;
                console.log(JSON.stringify({ event: 'WIN', pid: process.pid, mode: r.lock?.mode, nonce: r.lock?.nonce }));
              } else {
                console.log(JSON.stringify({ event: 'LOSE', pid: process.pid, reason: r.reason || null, ownerMode: r.ownerMode || null }));
                process.exit(0);
              }
            }
            if (s.includes('RELEASE')) {
              if (held) held.release();
              console.log(JSON.stringify({ event: 'REL', pid: process.pid }));
              process.exit(0);
            }
          });
          console.log(JSON.stringify({ event: 'READY', pid: process.pid }));
        `;

        const pR1 = spawnNodeScript(mkCode(R1_LOCK_URL, 'acquireSingleInstanceLock', 'standalone'));
        const pR2 = spawnNodeScript(mkCode(R2_LOCK_URL, 'acquireNamedLock', 'daemon_v2'));
        try {
          await Promise.all([
            pR1.waitLine((l) => l.includes('"READY"')),
            pR2.waitLine((l) => l.includes('"READY"')),
          ]);
          pR1.child.stdin.write('GO\n');
          pR2.child.stdin.write('GO\n');
          const [o1, o2] = await Promise.all([
            pR1.waitLine((l) => l.includes('"WIN"') || l.includes('"LOSE"')).then((l) => ({ proc: pR1, info: JSON.parse(l) })),
            pR2.waitLine((l) => l.includes('"WIN"') || l.includes('"LOSE"')).then((l) => ({ proc: pR2, info: JSON.parse(l) })),
          ]);
          const wins = [o1, o2].filter((x) => x.info.event === 'WIN');
          const losses = [o1, o2].filter((x) => x.info.event === 'LOSE');
          assert.equal(wins.length, 1, `round ${round}: frozen R1 vs R2 same-stale race must have strictly 1 winner, got ${wins.length}: ${JSON.stringify([o1.info, o2.info])}`);
          assert.equal(losses.length, 1);
          await losses[0].proc.waitExit();

          const liveOnDisk = readJson(lockFile);
          assert.equal(liveOnDisk?.pid, wins[0].info.pid, `round ${round}: winner lock must remain intact`);
          assert.equal(liveOnDisk?.nonce, wins[0].info.nonce);

          wins[0].proc.child.stdin.write('RELEASE\n');
          await wins[0].proc.waitLine((l) => l.includes('"REL"'));
          await wins[0].proc.waitExit();
          assert.equal(fs.existsSync(lockFile), false);
        } finally {
          pR1.killSafe();
          pR2.killSafe();
        }
      }
    }
    assert.equal(getActiveWinLockGuardCount(), 0);
  });
});

describe('R2-1.8 C-32: A-04 first-race classifier contradiction, multi-owner & release-attribution strictness', () => {
  it('1. rawDisappearedWhileKill0True=true with UNKNOWN releaseAttribution MUST return INCONCLUSIVE even when r2Blocked=true', () => {
    const c = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      r1Pid: 7328,
      r2Pid: 8888,
      r1WindowMs: [0, 458],
      r2WindowMs: [6, 725],
      seenLockOwners: ['standalone:7328:3e86e992e9e9ab4b'],
      rawDisappearedWhileKill0True: true,
      releaseAttribution: 'UNKNOWN',
      lockObservedDisappearWhileAlive: false,
      lockFileLeftover: false,
    });
    assert.equal(c.status, 'INCONCLUSIVE');
    assert.equal(c.ok, false);
    assert.equal(c.liveLockDeletedDuringRace, 'UNKNOWN');
    assert.equal(c.releaseAttribution, 'UNKNOWN');
    assert.equal(c.rawDisappearedWhileKill0True, true);
  });

  it('2. rawDisappearedWhileKill0True=true with VERIFIED_OWNER_SELF_RELEASE and consistent mutex returns PASS and preserves raw evidence', () => {
    const c = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      r1Pid: 7328,
      r2Pid: 8888,
      r1WindowMs: [0, 458],
      r2WindowMs: [6, 725],
      seenLockOwners: ['standalone:7328:3e86e992e9e9ab4b'],
      rawDisappearedWhileKill0True: true,
      releaseAttribution: 'VERIFIED_OWNER_SELF_RELEASE',
      releaseAttributionEvidence: { method: 'rival_zero_delete_audit_verified', rivalDeleteAttempts: 0 },
      lockObservedDisappearWhileAlive: false,
      lockObservedReleaseCleanly: true,
      lockFileLeftover: false,
    });
    assert.equal(c.status, 'PASS');
    assert.equal(c.ok, true);
    assert.equal(c.rawDisappearedWhileKill0True, true);
    assert.equal(c.releaseAttribution, 'VERIFIED_OWNER_SELF_RELEASE');
    assert.equal(c.releaseAttributionEvidence.method, 'rival_zero_delete_audit_verified');
  });

  it('3. firstRaceConflictObserved MUST NOT shadow multiple owners -> INCONCLUSIVE (or FAIL if overlapping)', () => {
    const multiWithBlock = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      r1Pid: 1001,
      r2Pid: 2002,
      seenLockOwners: ['standalone:1001:aaa', 'daemon_v2:2002:bbb'],
      overlappingOwnersDetected: false,
      lockObservedDisappearWhileAlive: false,
      lockFileLeftover: false,
    });
    assert.equal(multiWithBlock.status, 'INCONCLUSIVE');
    assert.equal(multiWithBlock.ok, false);
    assert.ok(multiWithBlock.contradictions.includes('MULTIPLE_OWNERS_OBSERVED_DESPITE_BLOCK_CLAIM'));

    const overlapWithBlock = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      r1Pid: 1001,
      r2Pid: 2002,
      seenLockOwners: ['standalone:1001:aaa', 'daemon_v2:2002:bbb'],
      overlappingOwnersDetected: true,
      lockObservedDisappearWhileAlive: false,
      lockFileLeftover: false,
    });
    assert.equal(overlapWithBlock.status, 'FAIL');
    assert.equal(overlapWithBlock.ok, false);
    assert.equal(overlapWithBlock.observationStatus, 'OVERLAPPING_WRITER_LOCK_OWNERS');
  });

  it('4. Contradictory inputs (both blocked, or blocked process owned lock) MUST return INCONCLUSIVE, never PASS', () => {
    const bothBlocked = classifyFirstRaceObservation({
      r1Blocked: true,
      r2Blocked: true,
      r1Pid: 1001,
      r2Pid: 2002,
      seenLockOwners: ['standalone:1001:aaa'],
      lockObservedReleaseCleanly: true,
    });
    assert.equal(bothBlocked.status, 'INCONCLUSIVE');
    assert.equal(bothBlocked.ok, false);
    assert.ok(bothBlocked.contradictions.includes('BOTH_PROCESSES_CLAIMED_BLOCKED'));

    const blockedOwned = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      r1Pid: 1001,
      r2Pid: 2002,
      seenLockOwners: ['daemon_v2:2002:bbb'],
      lockObservedReleaseCleanly: true,
    });
    assert.equal(blockedOwned.status, 'INCONCLUSIVE');
    assert.equal(blockedOwned.ok, false);
    assert.ok(blockedOwned.contradictions.includes('R2_CLAIMED_BLOCKED_BUT_APPEARED_AS_LOCK_OWNER'));
  });

  it('5. CONFIRMED_RIVAL_DELETE ALWAYS yields FAIL even when r2Blocked=true', () => {
    const rivalDel = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      seenLockOwners: ['standalone:1001:aaa'],
      rawDisappearedWhileKill0True: true,
      releaseAttribution: 'CONFIRMED_RIVAL_DELETE',
    });
    assert.equal(rivalDel.status, 'FAIL');
    assert.equal(rivalDel.ok, false);
    assert.equal(rivalDel.liveLockDeletedDuringRace, true);
  });
});
