import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import { createDesktopRecoveryFsm, RECOVERY_STATES } from '../src/core/desktop-recovery-fsm.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { acquireNamedLock } from '../src/core/standalone-lock.mjs';

const TEST_ROOT = 'D:\\temp\\hub-r2-test\\r2-1-3-c12';
const MONITOR_BIN = path.resolve('bin/hub-monitor.mjs');
const createdDirs = [];
const spawnedChildren = [];

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  const pluginDir = path.join(root, 'plugin');
  const logsDir = path.join(root, 'logs');
  for (const d of [
    dataDir,
    path.join(appDataDir, 'brain'),
    path.join(appDataDir, 'annotations'),
    configDir,
    pluginDir,
    logsDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  createdDirs.push(root);
  return { root, dataDir, appDataDir, configDir, pluginDir, auditLogPath: path.join(logsDir, 'ls.log'), dp: getDataPaths({ dataDir }) };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitForExit(child, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    const t = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve(null);
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const ch = spawnedChildren.pop();
    if (ch.exitCode === null) {
      try { ch.kill('SIGKILL'); } catch {}
      await waitForExit(ch, 2000);
    }
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1.3 C-12: Explicit 6-state desktop recovery FSM (9 scenarios)', () => {
  it('1. Single crash recovers cleanly back to RUNNING', async () => {
    let clock = 1000;
    const delays = [];
    let attempts = 0;
    const states = [];
    const fsm = createDesktopRecoveryFsm({
      backoffMs: [1000, 3000, 8000],
      windowMs: 60_000,
      nowFn: () => clock,
      onStateChange: (s) => states.push(s.state),
    });
    const res = await fsm.runRecovery({
      sleepFn: async (ms) => { delays.push(ms); clock += ms; },
      checkInterrupt: () => null,
      attemptFn: async () => {
        attempts++;
        return { ok: true };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(attempts, 1);
    assert.deepEqual(delays, [1000]);
    assert.equal(fsm.getState(), RECOVERY_STATES.RUNNING);
    assert.ok(states.includes(RECOVERY_STATES.RECOVERING));
    assert.equal(states.at(-1), RECOVERY_STATES.RUNNING);
  });

  it('2. 3 consecutive failures enter DEGRADED_EXHAUSTED with exact 1s/3s/8s backoff', async () => {
    let clock = 0;
    const delays = [];
    let attempts = 0;
    const fsm = createDesktopRecoveryFsm({
      backoffMs: [1000, 3000, 8000],
      windowMs: 60_000,
      nowFn: () => clock,
    });
    const res = await fsm.runRecovery({
      sleepFn: async (ms) => { delays.push(ms); clock += ms; },
      checkInterrupt: () => null,
      attemptFn: async () => {
        attempts++;
        return { ok: false, code: 'DAEMON_DISCONNECTED' };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.exhausted, true);
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [1000, 3000, 8000]);
    assert.equal(fsm.getState(), RECOVERY_STATES.DEGRADED_EXHAUSTED);
    assert.equal(fsm.getStatus().canRetry, true);
    assert.equal(fsm.canAutoRecover(), false);
  });

  it('3. Past 60s rolling window expiry, DEGRADED_EXHAUSTED stays HARD-LATCHED (zero auto-retry)', async () => {
    let clock = 0;
    let attempts = 0;
    const fsm = createDesktopRecoveryFsm({
      backoffMs: [1000, 3000, 8000],
      windowMs: 60_000,
      nowFn: () => clock,
    });
    await fsm.runRecovery({
      sleepFn: async (ms) => { clock += ms; },
      checkInterrupt: () => null,
      attemptFn: async () => { attempts++; return { ok: false, code: 'DAEMON_DISCONNECTED' }; },
    });
    assert.equal(fsm.getState(), RECOVERY_STATES.DEGRADED_EXHAUSTED);
    assert.equal(attempts, 3);

    // Advance clock well past 60s rolling window (e.g., 5 minutes!)
    clock += 300_000;
    assert.equal(fsm.canAutoRecover(), false, 'must stay latched past 60s');
    const r2 = await fsm.runRecovery({
      sleepFn: async () => { throw new Error('must not sleep on auto-retry while latched'); },
      checkInterrupt: () => null,
      attemptFn: async () => { attempts++; return { ok: true }; },
    });
    assert.equal(r2.skipped, true);
    assert.equal(r2.reason, 'degraded_exhausted_latched');
    assert.equal(attempts, 3, 'zero automatic attempts allowed while latched');
    assert.equal(fsm.getState(), RECOVERY_STATES.DEGRADED_EXHAUSTED);
  });

  it('4. Manual retry leaves DEGRADED_EXHAUSTED: succeeds back to RUNNING, or re-latches on 3 failures', async () => {
    let clock = 0;
    let failCount = 3;
    let attempts = 0;
    const fsm = createDesktopRecoveryFsm({
      backoffMs: [100, 200, 300],
      windowMs: 60_000,
      nowFn: () => clock,
    });
    const hooks = {
      sleepFn: async (ms) => { clock += ms; },
      checkInterrupt: () => null,
      attemptFn: async () => {
        attempts++;
        if (failCount > 0) {
          failCount--;
          return { ok: false, code: 'FAIL' };
        }
        return { ok: true };
      },
    };
    await fsm.runRecovery(hooks);
    assert.equal(fsm.getState(), RECOVERY_STATES.DEGRADED_EXHAUSTED);
    assert.equal(attempts, 3);

    // First manual retry fails 3 more times -> re-latches DEGRADED_EXHAUSTED
    failCount = 3;
    const failRetry = await fsm.manualRetry(hooks);
    assert.equal(failRetry.exhausted, true);
    assert.equal(fsm.getState(), RECOVERY_STATES.DEGRADED_EXHAUSTED);
    assert.equal(attempts, 6);

    // Second manual retry succeeds -> RUNNING
    failCount = 0;
    const okRetry = await fsm.manualRetry(hooks);
    assert.equal(okRetry.ok, true);
    assert.equal(fsm.getState(), RECOVERY_STATES.RUNNING);
    assert.equal(attempts, 7);
  });

  it('5. User shutdown overlapping recovery aborts immediately and never restarts', async () => {
    let interrupt = null;
    let attempts = 0;
    const fsm = createDesktopRecoveryFsm({ backoffMs: [10, 10, 10] });
    const res = await fsm.runRecovery({
      sleepFn: async () => { interrupt = 'user_shutdown'; },
      checkInterrupt: () => interrupt,
      attemptFn: async () => { attempts++; return { ok: true }; },
    });
    assert.equal(res.aborted, true);
    assert.equal(res.reason, 'user_shutdown');
    assert.equal(attempts, 0);
    assert.equal(fsm.getState(), RECOVERY_STATES.USER_SHUTDOWN);
    assert.equal(fsm.canAutoRecover(), false);
    const manual = await fsm.manualRetry({ sleepFn: async () => {}, checkInterrupt: () => null, attemptFn: async () => ({ ok: true }) });
    assert.equal(manual.skipped, true);
  });

  it('6. Maintenance lock overlapping recovery enters PAUSED_MAINTENANCE without consuming retries', async () => {
    let interrupt = null;
    let attempts = 0;
    const fsm = createDesktopRecoveryFsm({ backoffMs: [10, 10, 10] });
    const res = await fsm.runRecovery({
      sleepFn: async () => { interrupt = 'maintenance'; },
      checkInterrupt: () => interrupt,
      attemptFn: async () => { attempts++; return { ok: false }; },
    });
    assert.equal(res.aborted, true);
    assert.equal(res.reason, 'maintenance');
    assert.equal(attempts, 0);
    assert.equal(fsm.getState(), RECOVERY_STATES.PAUSED_MAINTENANCE);
    assert.equal(fsm.getRecentAttemptsCount(), 0);
    assert.equal(fsm.canAutoRecover(), false);
  });

  it('7. Exiting state is terminal and blocks any recovery or manual retry', async () => {
    const fsm = createDesktopRecoveryFsm({ backoffMs: [10, 10, 10] });
    fsm.markExiting('normal_close');
    assert.equal(fsm.getState(), RECOVERY_STATES.EXITING);
    assert.equal(fsm.canAutoRecover(), false);
    assert.equal(fsm.markUserShutdown('late'), false);
    assert.equal(fsm.markMaintenancePaused('late'), false);
    const r = await fsm.runRecovery({ sleepFn: async () => {}, checkInterrupt: () => null, attemptFn: async () => ({ ok: true }) });
    assert.equal(r.skipped, true);
    assert.equal(r.reason, 'terminal_state');
  });

  it('8. Concurrent heartbeat + control loop disconnects coalesce into single-flight recovery', async () => {
    let attempts = 0;
    const fsm = createDesktopRecoveryFsm({ backoffMs: [20, 20, 20] });
    const hooks = {
      sleepFn: async (ms) => sleep(ms),
      checkInterrupt: () => null,
      attemptFn: async () => {
        attempts++;
        await sleep(30);
        return { ok: true };
      },
    };
    const [r1, r2, r3] = await Promise.all([
      fsm.runRecovery(hooks),
      fsm.runRecovery(hooks),
      fsm.runRecovery(hooks),
    ]);
    const won = [r1, r2, r3].filter((r) => r.ok);
    const skipped = [r1, r2, r3].filter((r) => r.skipped && r.reason === 'already_recovering');
    assert.equal(won.length, 1);
    assert.equal(skipped.length, 2);
    assert.equal(attempts, 1);
  });

  it('9. Real headless hub-monitor process: 3 failed recoveries latch DEGRADED_EXHAUSTED past window, CMD:RETRY_RECOVERY recovers with 1x writer', async () => {
    const sb = makeSandbox('real-c12');
    // Hold maintenance.lock briefly? No — hold a fake R1 lock so all daemon restarts fail deterministically!
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
      launchOrigin: 'external',
    });
    assert.equal(daemon.ok, true);

    const host = spawn(
      process.execPath,
      [
        MONITOR_BIN,
        '--desktop-host',
        '--headless',
        '--launch-origin=external',
        '--retry-backoff-ms=180,180,180',
        '--retry-window-ms=400',
        '--heartbeat-interval-ms=120',
        '--data-dir', sb.dataDir,
        '--app-data-dir', sb.appDataDir,
        '--config-dir', sb.configDir,
        '--plugin-dir', sb.pluginDir,
        '--audit-log-path', sb.auditLogPath,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    spawnedChildren.push(host);

    let stderrText = '';
    let stdoutText = '';
    host.stderr.setEncoding('utf8');
    host.stderr.on('data', (c) => { stderrText += c; });
    host.stdout.setEncoding('utf8');
    host.stdout.on('data', (c) => { stdoutText += c; });

    // Wait for initial desktop ready line
    const started = await (async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const line = stdoutText.split(/\r?\n/).find((l) => l.includes('desktop-host-headless'));
        if (line) return JSON.parse(line);
        await sleep(50);
      }
      return null;
    })();
    assert.ok(started?.ok, `host failed to start: ${stdoutText} ${stderrText}`);
    assert.equal(started.effectiveLifecycleTier, 'independent');

    // Stop daemon and place a live R1 lock so all 3 auto-recovery attempts fail deterministically
    await daemon.stop('sim_crash');
    const blockerLock = acquireNamedLock(sb.dp.monitorLockFile, { dataDir: sb.dataDir, mode: 'standalone', version: '1.7.3' });
    assert.equal(blockerLock.acquired, true);

    // Wait until the FULL structured DAEMON_RECOVERY_EXHAUSTED JSON event arrives
    // (HOST_STATUS line also mentions the code string and may flush before the JSON line).
    const isExhaustedEventLine = (l) => {
      const t = l.trim();
      if (!t.startsWith('{')) return false;
      try {
        const ev = JSON.parse(t);
        return ev && ev.ok === false && ev.code === 'DAEMON_RECOVERY_EXHAUSTED';
      } catch {
        return false;
      }
    };
    const exhaustedDeadline = Date.now() + 5000;
    let exhaustedEventFound = false;
    while (Date.now() < exhaustedDeadline) {
      if (stderrText.split(/\r?\n/).some(isExhaustedEventLine)) {
        exhaustedEventFound = true;
        break;
      }
      await sleep(50);
    }
    assert.equal(exhaustedEventFound, true, `expected complete DAEMON_RECOVERY_EXHAUSTED JSON event in stderr: ${stderrText}`);
    assert.ok(stderrText.includes('DEGRADED_EXHAUSTED'), `expected DEGRADED_EXHAUSTED in stderr: ${stderrText}`);
    // Wait briefly to verify no duplicate exhausted event fires
    await sleep(100);
    const exhaustedCountBefore = stderrText.split(/\r?\n/).filter(isExhaustedEventLine).length;
    assert.equal(exhaustedCountBefore, 1);

    // Release blocker lock and wait well past 400ms retry window (800ms) -> MUST STAY LATCHED (0 auto retries!)
    blockerLock.release();
    await sleep(800);
    host.stdin.write('CMD:STATE\n');
    await sleep(120);
    const stateLines = stdoutText.split(/\r?\n/).filter((l) => l.startsWith('FSM_STATE:'));
    assert.ok(stateLines.length >= 1, `missing FSM_STATE output: ${stdoutText}`);
    const latchedState = JSON.parse(stateLines.at(-1).slice(10));
    assert.equal(latchedState.state, 'DEGRADED_EXHAUSTED', 'must remain latched past rolling window expiry');
    assert.equal(fs.existsSync(sb.dp.daemonEndpointFile), false, 'must NOT auto-spawn daemon while latched');

    // Now send explicit CMD:RETRY_RECOVERY -> must recover cleanly with 1x daemon!
    host.stdin.write('CMD:RETRY_RECOVERY\n');
    const recoverDeadline = Date.now() + 6000;
    let recovered = false;
    while (Date.now() < recoverDeadline) {
      if (fs.existsSync(sb.dp.daemonEndpointFile)) {
        host.stdin.write('CMD:STATE\n');
        await sleep(120);
        const latest = stdoutText.split(/\r?\n/).filter((l) => l.startsWith('FSM_STATE:')).at(-1);
        if (latest && JSON.parse(latest.slice(10)).state === 'RUNNING') {
          recovered = true;
          break;
        }
      }
      await sleep(100);
    }
    assert.equal(recovered, true, `expected manual retry to recover to RUNNING; stderr=${stderrText}`);

    // Clean shutdown
    host.stdin.write('CMD:CLOSE\n');
    const code = await waitForExit(host, 4000);
    assert.equal(code, 0);
  });
});
