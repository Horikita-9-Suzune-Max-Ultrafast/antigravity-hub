import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { acquireNamedLock } from '../src/core/standalone-lock.mjs';
import { getDataPaths } from '../src/core/paths.mjs';
import {
  DEFAULT_CTIME_TOLERANCE_MS,
  safeKillVerifiedPid,
  verifyAndRecordIndirectIdentity,
} from '../scripts/lib/safe-process-guard.mjs';
import { classifyFirstRaceObservation } from '../scripts/lib/a04-classifier.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const MONITOR_BIN = path.join(PROJECT_ROOT, 'bin', 'hub-monitor.mjs');
const SCRATCH_ROOT = path.join('D:\\temp\\hub-r2-test', `r2-1.6-suite-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`);
const sandboxes = [];

function makeSandbox(name) {
  const root = path.join(SCRATCH_ROOT, name);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const homeDir = path.join(root, 'home');
  const configDir = path.join(homeDir, '.gemini', 'config');
  const pluginDir = path.join(root, 'plugin');
  const tempDir = path.join(root, 'tmp');
  const auditLogPath = path.join(root, 'logs', 'ls.log');
  for (const d of [dataDir, path.join(appDataDir, 'brain'), path.join(appDataDir, 'annotations'), configDir, pluginDir, tempDir, path.dirname(auditLogPath)]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(auditLogPath, '', 'utf8');
  sandboxes.push(root);
  const env = {
    ...process.env,
    TEMP: tempDir,
    TMP: tempDir,
    USERPROFILE: homeDir,
    HOME: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    CONTEXT_CACHE_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_CONFIG_DIR: configDir,
    CONTEXT_CACHE_PLUGIN_DIR: pluginDir,
    ANTIGRAVITY_AUDIT_LOG_PATH: auditLogPath,
  };
  return { root, dataDir, appDataDir, configDir, pluginDir, tempDir, auditLogPath, env, dp: getDataPaths({ dataDir }) };
}

function waitFor(fn, timeoutMs = 10_000, stepMs = 80) {
  const end = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = async () => {
      try {
        if (await fn()) return resolve(true);
      } catch {}
      if (Date.now() >= end) return resolve(false);
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

function spawnExternalDesktopHeadless(sb, extraEnv = {}) {
  const ch = spawn(
    process.execPath,
    [MONITOR_BIN, '--desktop-host', '--headless', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...sb.env, ...extraEnv }, windowsHide: true }
  );
  let out = '';
  let err = '';
  ch.stdout.setEncoding('utf8');
  ch.stdout.on('data', (c) => { out += c; });
  ch.stderr.setEncoding('utf8');
  ch.stderr.on('data', (c) => { err += c; });
  return {
    ch,
    getOut: () => out,
    getErr: () => err,
    waitReady: async (timeoutMs = 15_000) => {
      let ready = null;
      const ok = await waitFor(() => {
        const line = out.split(/\r?\n/).find((l) => l.includes('desktop-host-headless'));
        if (line) { ready = JSON.parse(line); return true; }
        return false;
      }, timeoutMs, 80);
      return ok ? ready : null;
    },
    waitExitJson: async (timeoutMs = 12_000) => {
      await waitFor(() => ch.exitCode !== null, timeoutMs, 80);
      const line = out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
      return { exitCode: ch.exitCode, json: line ? JSON.parse(line) : null, out, err };
    },
    close: async () => {
      if (ch.exitCode === null) {
        try { ch.stdin.write('CMD:CLOSE\n'); } catch {}
        await waitFor(() => ch.exitCode !== null, 4000, 80);
        if (ch.exitCode === null) ch.kill('SIGKILL');
      }
    },
  };
}

after(() => {
  for (const r of sandboxes) {
    try { fs.rmSync(r, { recursive: true, force: true }); } catch {}
  }
  try { fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true }); } catch {}
});

describe('R2-1.6 C-22: strict process ownership guard regressions', () => {
  it('1. Codex exact repro: parentPid mismatch (999 vs 111) with 1000ms ctime drift MUST refuse kill and record uncleaned', () => {
    const killed = [];
    const uncleaned = [];
    const res = safeKillVerifiedPid(
      42424,
      { creationTimeMs: 100000, execName: 'node', parentPid: 999 },
      {
        isAliveFn: () => true,
        queryIdentityFn: () => ({ alive: true, queryOk: true, creationTimeMs: 101000, execName: 'node', parentPid: 111 }),
        killFn: (pid) => killed.push(pid),
        uncleaned,
        label: 'codex-c22-repro',
      }
    );
    assert.equal(res.killed, false);
    assert.equal(killed.length, 0);
    assert.equal(uncleaned.length, 1);
  });

  it('2. Refuses missing ownership constraints, dir/cmd mismatches, queryOk=false, and ctime drift > 500ms', () => {
    assert.equal(DEFAULT_CTIME_TOLERANCE_MS, 500);
    const killed = [];
    const uncleaned = [];
    const killFn = (pid) => killed.push(pid);

    // No ownership constraint supplied at all (only ctime + execName)
    const rNoOwn = safeKillVerifiedPid(50001, { creationTimeMs: 100000, execName: 'node' }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ alive: true, queryOk: true, creationTimeMs: 100000, execName: 'node', parentPid: 999 }),
      killFn, uncleaned, label: 'no-ownership',
    });
    assert.equal(rNoOwn.killed, false);
    assert.equal(rNoOwn.reason, 'missing_ownership_constraints');

    // ctime drift 800ms > 500ms even with matching parentPid
    const rDrift = safeKillVerifiedPid(50002, { creationTimeMs: 100000, execName: 'node', parentPid: 999 }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ alive: true, queryOk: true, creationTimeMs: 100800, execName: 'node', parentPid: 999 }),
      killFn, uncleaned, label: 'drift-800',
    });
    assert.equal(rDrift.killed, false);
    assert.equal(rDrift.reason, 'creation_time_mismatch');

    // allowedDir mismatch
    const rDir = safeKillVerifiedPid(50003, { creationTimeMs: 100000, execName: 'floating-host', parentPid: 999, allowedDir: 'D:\\temp\\hub-r2-test\\run-a' }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({
        alive: true, queryOk: true, creationTimeMs: 100100, execName: 'floating-host', parentPid: 999,
        executablePath: 'D:\\temp\\hub-r2-test\\other-run\\floating-host.exe',
        commandLine: 'floating-host.exe --user-data-dir D:\\temp\\hub-r2-test\\other-run',
      }),
      killFn, uncleaned, label: 'dir-mismatch',
    });
    assert.equal(rDir.killed, false);
    assert.equal(rDir.reason, 'dir_ownership_mismatch');

    // cmdSubstrings mismatch
    const rCmd = safeKillVerifiedPid(50004, { creationTimeMs: 100000, execName: 'floating-host', parentPid: 999, cmdSubstrings: ['run-a', 'webview2'] }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({
        alive: true, queryOk: true, creationTimeMs: 100000, execName: 'floating-host', parentPid: 999,
        commandLine: 'floating-host.exe --user-data-dir D:\\temp\\hub-r2-test\\run-b',
      }),
      killFn, uncleaned, label: 'cmd-mismatch',
    });
    assert.equal(rCmd.killed, false);
    assert.equal(rCmd.reason, 'cmd_hint_mismatch');

    // queryOk: false
    const rFail = safeKillVerifiedPid(50005, { creationTimeMs: 100000, execName: 'node', parentPid: 999 }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ alive: true, queryOk: false, creationTimeMs: 100000, execName: 'node', parentPid: 999 }),
      killFn, uncleaned, label: 'query-fail',
    });
    assert.equal(rFail.killed, false);
    assert.equal(rFail.reason, 'current_identity_unavailable');

    assert.equal(killed.length, 0);
    assert.equal(uncleaned.length, 5);
  });

  it('3. verifyAndRecordIndirectIdentity enforces ownership AT RECORD TIME and allows verified kill', () => {
    const uncleaned = [];
    const killed = [];
    const bad = verifyAndRecordIndirectIdentity(60001, 'bad-rec', {
      execHint: 'floating-host',
      parentPid: 999,
      allowedDir: 'D:\\temp\\hub-r2-test\\run-a',
      uncleaned,
      queryIdentityFn: () => ({
        alive: true, queryOk: true, creationTimeMs: 200000, execName: 'floating-host', parentPid: 111,
        executablePath: 'D:\\temp\\hub-r2-test\\run-a\\floating-host.exe',
        commandLine: 'floating-host.exe',
      }),
    });
    assert.equal(bad, null);
    assert.equal(uncleaned.length, 1);
    assert.equal(uncleaned[0].stage, 'record');
    assert.equal(uncleaned[0].reason, 'record_parent_pid_mismatch');

    const goodLive = {
      alive: true, queryOk: true, creationTimeMs: 200000, execName: 'floating-host', parentPid: 999,
      executablePath: 'D:\\temp\\hub-r2-test\\run-a\\floating-host.exe',
      commandLine: 'floating-host.exe --user-data-dir D:\\temp\\hub-r2-test\\run-a\\webview2',
    };
    const rec = verifyAndRecordIndirectIdentity(60002, 'good-rec', {
      execHint: 'floating-host',
      parentPid: 999,
      allowedDir: 'D:\\temp\\hub-r2-test\\run-a',
      cmdSubstrings: ['webview2'],
      uncleaned,
      queryIdentityFn: () => goodLive,
    });
    assert.ok(rec);
    const okKill = safeKillVerifiedPid(rec.pid, rec, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ ...goodLive, creationTimeMs: 200100 }),
      killFn: (pid) => killed.push(pid),
      uncleaned,
      label: rec.label,
    });
    assert.equal(okKill.killed, true);
    assert.deepEqual(killed, [60002]);
  });
});

describe('R2-1.6 C-23: cold-start single-spawn coordination & privacy-free timeline', () => {
  it('1. 3 concurrent daemon clients coordinate to 1 spawn and emit privacy-free timeline', async () => {
    const sb = makeSandbox('c23-single-spawn');
    let spawnCount = 0;
    let realDaemon = null;
    const timelines = [];
    const mockSpawn = () => {
      spawnCount += 1;
      setTimeout(async () => {
        realDaemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
      }, 150);
    };
    const mk = () => createDaemonClient({
      ...sb,
      launchOrigin: 'ide_mcp',
      _spawnDaemon: mockSpawn,
      onTimeline: (t) => timelines.push(t),
    });
    const c1 = mk(); const c2 = mk(); const c3 = mk();
    try {
      const [r1, r2, r3] = await Promise.all([
        c1.ensureConnected({ autoStart: true, explicitUserOpen: true }),
        c2.ensureConnected({ autoStart: true, explicitUserOpen: true }),
        c3.ensureConnected({ autoStart: true, explicitUserOpen: true }),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(r3.ok, true);
      assert.equal(spawnCount, 1, `Expected single coordinated spawn, got ${spawnCount}`);
      const nonces = new Set([r1.conn.nonce, r2.conn.nonce, r3.conn.nonce]);
      assert.equal(nonces.size, 1);
      assert.equal(timelines.length, 3);
      for (const tl of timelines) {
        const serialized = JSON.stringify(tl);
        assert.equal(serialized.includes(sb.dataDir), false, 'timeline must not leak dataDir');
        assert.ok(typeof tl.elapsedMs === 'number' && tl.elapsedMs >= 0);
        assert.ok(typeof tl.firstHealthOkAtMs === 'number');
      }
    } finally {
      if (realDaemon?.ok) await realDaemon.stop('done').catch(() => {});
    }
  });
});

describe('R2-1.6 C-24: unified timeout budget, late ACK & lost ACK handoff matrix', () => {
  it('1. Codex repro under unified default budget: 4500ms delayed failure ACK arrives timely as STATE_DRAIN_FAILED', async () => {
    const sb = makeSandbox('c24-unified-budget');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
    const oldClient = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
    const oldLock = acquireNamedLock(sb.dp.desktopWindowLockFile, { dataDir: sb.dataDir, mode: 'desktop_window', launchOrigin: 'ide_mcp', version: '2.0.0' });
    const oldLease = await oldClient.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'ide_mcp' });
    let ackResult = null;
    const responder = (async () => {
      const w = await oldClient.waitDesktopControl(oldLease.leaseId, 10_000);
      if (w.command?.id) {
        await new Promise((r) => setTimeout(r, 4500));
        ackResult = await oldClient.ackDesktopControl(w.command.id, {
          closed: true, windowExited: true, stateDrained: false, handoffComplete: false,
          reason: 'handoff_to_external',
          drainError: { code: 'POPOUT_STATE_DRAIN_INCOMPLETE', timedOut: true, pendingKeys: ['position'] },
        });
        await oldClient.releaseLease(oldLease.leaseId, 'handoff_to_external').catch(() => {});
        oldLock.release();
      }
    })();

    const ext = spawnExternalDesktopHeadless(sb);
    try {
      const ready = await ext.waitReady(15_000);
      await responder;
      assert.ok(ready, `External host failed to start: ${ext.getErr()}`);
      assert.equal(ackResult?.late, false, `Expected timely ACK under 8000ms budget, got ${JSON.stringify(ackResult)}`);
      assert.equal(ready.handedOffFrom, 'ide_mcp');
      assert.equal(ready.handoffStateDrained, false);
      assert.equal(ready.handoffAckStatus, 'acked_drain_failed');
      assert.equal(ready.handoffWarning?.code, 'STATE_DRAIN_FAILED');
      assert.equal(ready.handoffWarning?.lateAck, false);
      assert.ok(ext.getErr().includes('HANDOFF_STATE_DRAIN_FAILED'));
    } finally {
      await ext.close();
      oldLock.release();
      await daemon.stop('done').catch(() => {});
    }
  });

  it('2. Forced timeout + LATE FAILURE ACK: reports late_ack_drain_failed, stateDrained=false, stderr warning', async () => {
    const sb = makeSandbox('c24-late-fail');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
    const oldClient = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
    const oldLock = acquireNamedLock(sb.dp.desktopWindowLockFile, { dataDir: sb.dataDir, mode: 'desktop_window', launchOrigin: 'ide_mcp', version: '2.0.0' });
    const oldLease = await oldClient.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'ide_mcp' });
    let ackResult = null;
    const responder = (async () => {
      const w = await oldClient.waitDesktopControl(oldLease.leaseId, 8000);
      if (w.command?.id) {
        await new Promise((r) => setTimeout(r, 1400));
        ackResult = await oldClient.ackDesktopControl(w.command.id, {
          closed: true, windowExited: true, stateDrained: false, handoffComplete: false,
          reason: 'handoff_to_external',
          drainError: { code: 'POPOUT_STATE_DRAIN_INCOMPLETE', timedOut: true, pendingKeys: ['size'] },
        });
        await oldClient.releaseLease(oldLease.leaseId, 'handoff_to_external').catch(() => {});
        oldLock.release();
      }
    })();

    const ext = spawnExternalDesktopHeadless(sb, { CONTEXT_CACHE_HANDOFF_TIMEOUT_MS: '800' });
    try {
      const ready = await ext.waitReady(12_000);
      await responder;
      assert.ok(ready);
      assert.equal(ackResult?.late, true, `Expected late:true ACK, got ${JSON.stringify(ackResult)}`);
      assert.equal(ackResult?.commandStatus, 'late_acked');
      assert.equal(ready.handedOffFrom, 'ide_mcp');
      assert.equal(ready.handoffStateDrained, false);
      assert.equal(ready.handoffAckStatus, 'late_ack_drain_failed');
      assert.equal(ready.handoffWarning?.code, 'STATE_DRAIN_FAILED');
      assert.equal(ready.handoffWarning?.lateAck, true);
      assert.ok(ext.getErr().includes('HANDOFF_STATE_DRAIN_FAILED'));
    } finally {
      await ext.close();
      oldLock.release();
      await daemon.stop('done').catch(() => {});
    }
  });

  it('3. Forced timeout + LATE SUCCESS ACK: explicitly marks late_ack_ok (never pretends timely confirmation)', async () => {
    const sb = makeSandbox('c24-late-ok');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
    const oldClient = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
    const oldLock = acquireNamedLock(sb.dp.desktopWindowLockFile, { dataDir: sb.dataDir, mode: 'desktop_window', launchOrigin: 'ide_mcp', version: '2.0.0' });
    const oldLease = await oldClient.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'ide_mcp' });
    const responder = (async () => {
      const w = await oldClient.waitDesktopControl(oldLease.leaseId, 8000);
      if (w.command?.id) {
        await new Promise((r) => setTimeout(r, 1400));
        await oldClient.ackDesktopControl(w.command.id, {
          closed: true, windowExited: true, stateDrained: true, handoffComplete: true, reason: 'handoff_to_external',
        });
        await oldClient.releaseLease(oldLease.leaseId, 'handoff_to_external').catch(() => {});
        oldLock.release();
      }
    })();

    const ext = spawnExternalDesktopHeadless(sb, { CONTEXT_CACHE_HANDOFF_TIMEOUT_MS: '800' });
    try {
      const ready = await ext.waitReady(12_000);
      await responder;
      assert.ok(ready);
      assert.equal(ready.handedOffFrom, 'ide_mcp');
      assert.equal(ready.handoffStateDrained, true);
      assert.equal(ready.handoffAckStatus, 'late_ack_ok');
      assert.equal(ready.handoffWarning?.code, 'HANDOFF_LATE_ACK');
      assert.equal(ready.handoffWarning?.lateAck, true);
      assert.ok(ext.getErr().includes('HANDOFF_LATE_ACK'));
    } finally {
      await ext.close();
      oldLock.release();
      await daemon.stop('done').catch(() => {});
    }
  });

  it('4. ACK lost + old lock released: allows safe takeover WITH explicit HANDOFF_SAVE_UNCONFIRMED warning', async () => {
    const sb = makeSandbox('c24-lost-ack-released');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
    const oldClient = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
    const oldLock = acquireNamedLock(sb.dp.desktopWindowLockFile, { dataDir: sb.dataDir, mode: 'desktop_window', launchOrigin: 'ide_mcp', version: '2.0.0' });
    const oldLease = await oldClient.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'ide_mcp' });
    const responder = (async () => {
      const w = await oldClient.waitDesktopControl(oldLease.leaseId, 8000);
      if (w.command?.id) {
        await new Promise((r) => setTimeout(r, 1200));
        // Release lease & lock WITHOUT sending ACK!
        await oldClient.releaseLease(oldLease.leaseId, 'handoff_to_external').catch(() => {});
        oldLock.release();
      }
    })();

    const ext = spawnExternalDesktopHeadless(sb, { CONTEXT_CACHE_HANDOFF_TIMEOUT_MS: '800' });
    try {
      const ready = await ext.waitReady(12_000);
      await responder;
      assert.ok(ready);
      assert.equal(ready.handedOffFrom, 'ide_mcp');
      assert.equal(ready.handoffStateDrained, null);
      assert.equal(ready.handoffAckStatus, 'ack_missing_lock_released');
      assert.equal(ready.handoffWarning?.code, 'HANDOFF_SAVE_UNCONFIRMED');
      assert.equal(ready.handoffWarning?.ackLost, true);
      assert.ok(ext.getErr().includes('HANDOFF_SAVE_UNCONFIRMED'));
    } finally {
      await ext.close();
      oldLock.release();
      await daemon.stop('done').catch(() => {});
    }
  });

  it('5. ACK lost + old window lock still alive: refuses takeover (exit 1, HOST_BOUND_DESKTOP_ACTIVE, zero kill)', async () => {
    const sb = makeSandbox('c24-lost-ack-held');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
    const oldClient = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
    const oldLock = acquireNamedLock(sb.dp.desktopWindowLockFile, { dataDir: sb.dataDir, mode: 'desktop_window', launchOrigin: 'ide_mcp', version: '2.0.0' });
    const oldLease = await oldClient.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'ide_mcp' });
    // Keep old lock held & never ACK!
    const ext = spawnExternalDesktopHeadless(sb, { CONTEXT_CACHE_HANDOFF_TIMEOUT_MS: '600' });
    try {
      const res = await ext.waitExitJson(12_000);
      assert.equal(res.exitCode, 1);
      assert.equal(res.json?.ok, false);
      assert.equal(res.json?.code, 'HOST_BOUND_DESKTOP_ACTIVE');
      assert.equal(res.json?.handoffAckStatus, 'ack_missing_lock_held');
      assert.equal(res.json?.saveUnconfirmed, true);
      assert.equal(fs.existsSync(sb.dp.desktopWindowLockFile), true, 'Old live lock must NEVER be deleted');
    } finally {
      await ext.close();
      await oldClient.releaseLease(oldLease.leaseId, 'done').catch(() => {});
      oldLock.release();
      await daemon.stop('done').catch(() => {});
    }
  });
});

describe('R2-1.6 A-04: strict first-race classifier', () => {
  it('marks overlapping process window with unknown Writer section as INCONCLUSIVE (never PASS)', () => {
    const c = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: false,
      r1WindowMs: [0, 879],
      r2WindowMs: [417, 1007],
      seenLockOwners: ['standalone:1234'],
      lockObservedDisappearWhileAlive: false,
      lockFileLeftover: false,
    });
    assert.equal(c.status, 'INCONCLUSIVE');
    assert.equal(c.ok, false);
    assert.equal(c.processOverlapMs, 462);
    assert.equal(c.observationStatus, 'PROCESS_OVERLAP_WRITER_SECTION_UNCONFIRMED');
    assert.equal(c.dualWriterDuringOverlap, 'UNKNOWN');

    const ok = classifyFirstRaceObservation({
      r1Blocked: false,
      r2Blocked: true,
      r1WindowMs: [0, 500],
      r2WindowMs: [100, 400],
      seenLockOwners: ['standalone:1234'],
      lockObservedDisappearWhileAlive: false,
      lockFileLeftover: false,
    });
    assert.equal(ok.status, 'PASS');
    assert.equal(ok.ok, true);
    assert.equal(ok.observationStatus, 'MUTEX_OBSERVED');
  });
});
