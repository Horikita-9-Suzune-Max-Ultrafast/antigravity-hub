import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPathStrictlyWithinDir,
  matchesAllowedDir,
  safeKillVerifiedPid,
  verifyAndRecordIndirectIdentity,
} from '../scripts/lib/safe-process-guard.mjs';
import { classifyFirstRaceObservation } from '../scripts/lib/a04-classifier.mjs';
import { createPopoutStateQueue } from '../src/core/popout-state-queue.mjs';

describe('R2-1.7 C-25: strict directory boundary matching (mock killFn only)', () => {
  it('1. Codex exact repro: allowedDir=D:\\sandbox\\run1 MUST REJECT node D:\\sandbox\\run10\\server.mjs', () => {
    const killed = [];
    const uncleaned = [];
    const live = {
      alive: true,
      queryOk: true,
      creationTimeMs: 100000,
      execName: 'node',
      parentPid: 999,
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      commandLine: 'node D:\\sandbox\\run10\\server.mjs',
    };
    const rec = verifyAndRecordIndirectIdentity(70001, 'codex-c25-record', {
      execHint: 'node',
      parentPid: 999,
      allowedDir: 'D:\\sandbox\\run1',
      queryIdentityFn: () => live,
      uncleaned,
    });
    assert.equal(rec, null);
    assert.equal(uncleaned.length, 1);
    assert.equal(uncleaned[0].reason, 'record_dir_ownership_mismatch');

    const killRes = safeKillVerifiedPid(
      70001,
      { creationTimeMs: 100000, execName: 'node', parentPid: 999, allowedDir: 'D:\\sandbox\\run1' },
      {
        isAliveFn: () => true,
        queryIdentityFn: () => live,
        killFn: (pid) => killed.push(pid),
        uncleaned,
        label: 'codex-c25-kill',
      }
    );
    assert.equal(killRes.killed, false);
    assert.equal(killRes.reason, 'dir_ownership_mismatch');
    assert.equal(killed.length, 0);
    assert.equal(uncleaned.length, 2);
  });

  it('2. Rejects sibling directories, arbitrary text containment, non-path flags, traversal, bare drive roots, unavailable identity, and parentPid mismatch', () => {
    assert.equal(isPathStrictlyWithinDir('D:\\sandbox\\run10\\server.mjs', 'D:\\sandbox\\run1'), false);
    assert.equal(isPathStrictlyWithinDir('D:\\sandbox\\run1-copy\\server.mjs', 'D:\\sandbox\\run1'), false);
    assert.equal(isPathStrictlyWithinDir('D:\\sandbox\\run1\\..\\run10\\server.mjs', 'D:\\sandbox\\run1'), false);
    assert.equal(isPathStrictlyWithinDir('D:\\sandbox\\run1\\server.mjs', 'D:\\'), false);
    assert.equal(isPathStrictlyWithinDir('/tmp/run10/server.mjs', '/tmp/run1'), false);

    // Non-path flags & arbitrary text containment MUST be rejected
    assert.equal(matchesAllowedDir({ commandLine: 'node --note="D:\\sandbox\\run1" app.mjs' }, 'D:\\sandbox\\run1').ok, false);
    assert.equal(matchesAllowedDir({ commandLine: 'node --note=D:\\sandbox\\run1 app.mjs' }, 'D:\\sandbox\\run1').ok, false);
    assert.equal(matchesAllowedDir({ commandLine: 'node --note D:\\sandbox\\run1 app.mjs' }, 'D:\\sandbox\\run1').ok, false);
    assert.equal(matchesAllowedDir({ commandLine: 'node -e "console.log(\'D:\\\\sandbox\\\\run1\')"' }, 'D:\\sandbox\\run1').ok, false);
    assert.equal(matchesAllowedDir({ commandLine: 'node --data-dir="D:\\sandbox\\run10\\data"' }, 'D:\\sandbox\\run1').ok, false);
    assert.equal(matchesAllowedDir({ commandLine: 'node "D:\\sandbox\\run10\\server.mjs"' }, 'D:\\sandbox\\run1').ok, false);

    // Unavailable identity MUST fail closed
    assert.equal(matchesAllowedDir({ executablePath: '', commandLine: '' }, 'D:\\sandbox\\run1').reason, 'dir_identity_unavailable');

    // parentPid mismatch with matching allowedDir MUST still refuse kill
    const killed = [];
    const uncleaned = [];
    const ppidFail = safeKillVerifiedPid(
      70002,
      { creationTimeMs: 100000, execName: 'node', parentPid: 999, allowedDir: 'D:\\sandbox\\run1' },
      {
        isAliveFn: () => true,
        queryIdentityFn: () => ({
          alive: true, queryOk: true, creationTimeMs: 100000, execName: 'node', parentPid: 111,
          executablePath: 'C:\\Program Files\\nodejs\\node.exe',
          commandLine: 'node "D:\\sandbox\\run1\\server.mjs"',
        }),
        killFn: (pid) => killed.push(pid),
        uncleaned,
        label: 'ppid-mismatch',
      }
    );
    assert.equal(ppidFail.killed, false);
    assert.equal(ppidFail.reason, 'parent_pid_mismatch');
    assert.equal(killed.length, 0);
  });

  it('3. Accepts legitimate Windows paths with quotes, spaces, forward/back slashes, trailing slashes, and path flags', () => {
    const killed = [];
    const uncleaned = [];
    assert.equal(isPathStrictlyWithinDir('d:/sandbox/run1/server.mjs', 'D:\\sandbox\\run1\\'), true);
    assert.equal(matchesAllowedDir({ commandLine: 'node "D:\\my sandbox\\run 1\\server.mjs"' }, 'D:\\my sandbox\\run 1').ok, true);
    assert.equal(matchesAllowedDir({ commandLine: 'node --data-dir="D:\\my sandbox\\run 1\\data"' }, 'd:/my sandbox/run 1/').ok, true);
    assert.equal(matchesAllowedDir({ commandLine: 'floating-host.exe -UserDataDir "D:\\temp\\run 1\\webview2"' }, 'D:\\temp\\run 1').ok, true);
    assert.equal(matchesAllowedDir({ executablePath: 'D:\\my sandbox\\run 1\\bin\\floating-host-abc.exe', commandLine: '' }, 'D:\\my sandbox\\run 1').ok, true);

    const goodLive = {
      alive: true, queryOk: true, creationTimeMs: 200000, execName: 'node', parentPid: 555,
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      commandLine: 'node "D:\\my sandbox\\run 1\\server.mjs" --data-dir="D:/my sandbox/run 1/data"',
    };
    const rec = verifyAndRecordIndirectIdentity(70003, 'valid-spaced-win', {
      execHint: 'node',
      parentPid: 555,
      allowedDir: 'D:\\my sandbox\\run 1\\',
      queryIdentityFn: () => goodLive,
      uncleaned,
    });
    assert.ok(rec);
    const res = safeKillVerifiedPid(rec.pid, rec, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ ...goodLive, creationTimeMs: 200100 }),
      killFn: (pid) => killed.push(pid),
      uncleaned,
      label: rec.label,
    });
    assert.equal(res.killed, true);
    assert.deepEqual(killed, [70003]);
    assert.equal(uncleaned.length, 0);
  });
});

describe('R2-1.7 C-26 / A-04: key invariant UNKNOWN must NEVER yield PASS', () => {
  it('1. MUTEX_OBSERVED with seenLockOwners=[] (liveLockDeletedDuringRace=UNKNOWN) returns INCONCLUSIVE, never PASS', () => {
    const c = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      r1WindowMs: [0, 820],
      r2WindowMs: [408, 931],
      seenLockOwners: [],
      lockObservedDisappearWhileAlive: false,
      lockFileLeftover: false,
    });
    assert.equal(c.observationStatus, 'MUTEX_OBSERVED');
    assert.equal(c.mutexStatus, 'MUTEX_OBSERVED');
    assert.equal(c.liveLockIntegrityStatus, 'UNKNOWN_NO_LOCK_OWNER_CAPTURED');
    assert.equal(c.lockLeftoverStatus, 'CLEAN');
    assert.equal(c.liveLockDeletedDuringRace, 'UNKNOWN');
    assert.equal(c.status, 'INCONCLUSIVE');
    assert.equal(c.ok, false);
  });

  it('2. MUTEX_OBSERVED with tracked owner and clean release returns PASS', () => {
    const c = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      r1WindowMs: [0, 820],
      r2WindowMs: [408, 931],
      seenLockOwners: ['standalone:1234:abc'],
      lockObservedDisappearWhileAlive: false,
      lockObservedReleaseCleanly: true,
      lockFileLeftover: false,
    });
    assert.equal(c.status, 'PASS');
    assert.equal(c.ok, true);
    assert.equal(c.mutexStatus, 'MUTEX_OBSERVED');
    assert.equal(c.liveLockIntegrityStatus, 'PASS_OWNER_TRACKED_AND_RELEASED_CLEANLY');
    assert.equal(c.lockLeftoverStatus, 'CLEAN');
    assert.equal(c.liveLockDeletedDuringRace, false);
  });

  it('3. Disappeared while alive or leftover lock ALWAYS returns FAIL', () => {
    const del = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      seenLockOwners: ['standalone:1234:abc'],
      lockObservedDisappearWhileAlive: true,
      lockFileLeftover: false,
    });
    assert.equal(del.status, 'FAIL');
    assert.equal(del.ok, false);
    assert.equal(del.liveLockDeletedDuringRace, true);

    const left = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      seenLockOwners: ['standalone:1234:abc'],
      lockObservedDisappearWhileAlive: false,
      lockFileLeftover: true,
    });
    assert.equal(left.status, 'FAIL');
    assert.equal(left.ok, false);
    assert.equal(left.lockLeftoverStatus, 'LEFTOVER_PRESENT');
  });

  it('4. Sequential non-overlapping owners without mutual-exclusion block return INCONCLUSIVE (never PASS/FAIL)', () => {
    const seq = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: false,
      r1WindowMs: [0, 473],
      r2WindowMs: [5, 442],
      seenLockOwners: ['daemon_v2:22312:aaa', 'standalone:26580:bbb'],
      lockObservedDisappearWhileAlive: false,
      lockObservedReleaseCleanly: true,
      sequentialNonOverlappingOwners: true,
      lockFileLeftover: false,
    });
    assert.equal(seq.status, 'INCONCLUSIVE');
    assert.equal(seq.ok, false);
    assert.equal(seq.observationStatus, 'SEQUENTIAL_NON_OVERLAPPING_LOCK_SECTIONS');
    assert.equal(seq.dualWriterDuringOverlap, false);
    assert.equal(seq.liveLockDeletedDuringRace, false);
  });
});

describe('R2-1.7 C-27: popoutStateQueue outer drain_timeout reports timedOut=true and in-flight pendingKeys', () => {
  it('1. When writeTimeoutMs > drainTimeoutMs and saveRpc hangs, drain() times out with timedOut=true and preserves pendingKeys', async () => {
    const errs = [];
    const q = createPopoutStateQueue({
      initialRev: 1,
      initialGeneration: 1,
      writeTimeoutMs: 2500,
      drainTimeoutMs: 200,
      getLatestRev: async () => 1,
      saveRpc: () => new Promise(() => {}),
      onError: (e) => errs.push(e),
    });
    const res = await q.drain({ finalPatch: { windowMode: 'console', size: { w: 800, h: 600 }, position: { x: 10, y: 20 } }, timeoutMs: 200 });
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.deepEqual(res.pendingKeys.sort(), ['position', 'size', 'windowMode']);
    assert.ok(errs.some((e) => e.code === 'POPOUT_DRAIN_TIMEOUT'));
  });
});
