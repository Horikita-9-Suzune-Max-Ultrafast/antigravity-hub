import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import {
  acquireNamedLock,
  isLockGuardUnavailableResult,
  isProcessAlive,
} from '../src/core/standalone-lock.mjs';
import { getActiveWinLockGuardCount } from '../src/core/win-lock-guard.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const R2_LOCK_URL = new URL('../src/core/standalone-lock.mjs', import.meta.url).href;
const R2_DAEMON_BIN = path.join(PROJECT_ROOT, 'bin', 'hub-daemon.mjs');
const R2_MONITOR_BIN = path.join(PROJECT_ROOT, 'bin', 'hub-monitor.mjs');
const R1_LOCK_PATH = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-independent-r1\\r1-final.2\\AntigravityHub-Monitor-r1-final2\\src\\core\\standalone-lock.mjs';
const R1_LOCK_URL = 'file:///D:/Antigravity-Outputs/packages/antigravity-hub-independent-r1/r1-final.2/AntigravityHub-Monitor-r1-final2/src/core/standalone-lock.mjs';
const TEST_ROOT = 'D:\\temp\\hub-r2-test\\r2-1-9-c30-r1';
const createdDirs = [];

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'annotations'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  createdDirs.push(root);
  return { root, dataDir, appDataDir, configDir, dp: getDataPaths({ dataDir }) };
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs = 10_000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

function spawnChild(cmd, args, env = {}) {
  const child = spawn(cmd, args, {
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
  return { child, waitLine, waitExit, killSafe, getOutput: () => ({ stdout, stderr }) };
}

function spawnNodeScript(code, env = {}) {
  return spawnChild(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], env);
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1.9 C-30-R1: Windows guard fail-closed on empty path & runtime guard loss', () => {
  async function runCodexControlSequence(label, { disableGuard }) {
    const sb = makeSandbox(label);
    const lockFile = sb.dp.monitorLockFile;
    const gateDir = path.join(sb.root, 'gate');
    fs.mkdirSync(gateDir, { recursive: true });
    const resumeMarker = path.join(gateDir, 'resume-r1-unlink.flag');

    // Step 1: Real dead process creates stale runtime.lock and exits without release
    const procDead = spawnNodeScript(`
      import { acquireSingleInstanceLock } from ${JSON.stringify(R2_LOCK_URL)};
      const r = acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
      console.log(JSON.stringify({ event: 'DEAD_OWNER', pid: process.pid, acquired: r.acquired, nonce: r.lock?.nonce || null }));
      process.exit(0);
    `);
    const deadInfo = JSON.parse(await procDead.waitLine((l) => l.includes('"DEAD_OWNER"')));
    await procDead.waitExit();
    assert.equal(deadInfo.acquired, true);
    assert.equal(fs.existsSync(lockFile), true, 'stale lock must exist after dead process exit');

    // Step 2: Frozen R1 reads stale lock, judges stale, pauses right before fs.unlinkSync(runtime.lock)
    const procR1 = spawnNodeScript(`
      import fs from 'node:fs';
      import { acquireSingleInstanceLock } from ${JSON.stringify(R1_LOCK_URL)};
      const origUnlink = fs.unlinkSync.bind(fs);
      const target = ${JSON.stringify(lockFile)}.toLowerCase();
      let paused = false;
      fs.unlinkSync = function(p) {
        if (!paused && String(p).toLowerCase() === target) {
          paused = true;
          console.log(JSON.stringify({ event: 'R1_PAUSED', pid: process.pid }));
          const sab = new Int32Array(new SharedArrayBuffer(4));
          const deadline = Date.now() + 15000;
          while (!fs.existsSync(${JSON.stringify(resumeMarker)}) && Date.now() < deadline) {
            Atomics.wait(sab, 0, 0, 10);
          }
        }
        return origUnlink(p);
      };
      const r = acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
      console.log(JSON.stringify({ event: 'R1_DONE', pid: process.pid, r1: r.acquired, reason: r.reason || null, nonce: r.lock?.nonce || null }));
      if (r.acquired) r.release();
      process.exit(0);
    `);

    const procR2 = { killSafe: () => {} };
    try {
      await procR1.waitLine((l) => l.includes('"R1_PAUSED"'));

      // Step 3: Normal protected R2 reclaims that stale lock, then cleanly releases it
      const procReclaim = spawnNodeScript(`
        import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
        const r = acquireNamedLock(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'daemon_v2' });
        console.log(JSON.stringify({ event: 'RECLAIM', acquired: r.acquired, guardMode: r.guardMode || null }));
        if (r.acquired) r.release();
        process.exit(0);
      `);
      const recInfo = JSON.parse(await procReclaim.waitLine((l) => l.includes('"RECLAIM"')));
      await procReclaim.waitExit();
      assert.equal(recInfo.acquired, true);
      assert.equal(recInfo.guardMode, 'win32_handle_guard');

      // Step 4: Confirm target runtime.lock path is EMPTY
      assert.equal(fs.existsSync(lockFile), false, 'runtime.lock path must be empty before Step 5');

      // Step 5: Start new R2 daemon_v2 writer (either normal guard or CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD=1)
      const r2Env = disableGuard ? { CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD: '1' } : {};
      const r2 = spawnNodeScript(`
        import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
        const r = acquireNamedLock(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'daemon_v2' });
        console.log(JSON.stringify({
          event: 'R2_RESULT',
          pid: process.pid,
          acquired: r.acquired,
          guardMode: r.guardMode || null,
          reason: r.reason || null,
          guardFailureReason: r.guardFailureReason || null,
          nonce: r.lock?.nonce || null,
        }));
        if (!r.acquired) process.exit(0);
        process.stdin.resume();
        process.stdin.on('data', (d) => {
          if (String(d).includes('EXIT')) {
            r.release();
            process.exit(0);
          }
        });
      `, r2Env);
      procR2.killSafe = r2.killSafe;

      const r2Info = JSON.parse(await r2.waitLine((l) => l.includes('"R2_RESULT"')));

      if (!disableGuard) {
        // Experiment A: Normal guard -> R2 acquires protected lock, delayed frozen R1 unlink MUST fail with EBUSY!
        assert.equal(r2Info.acquired, true);
        assert.equal(r2Info.guardMode, 'win32_handle_guard');
        assert.equal(readJson(lockFile)?.pid, r2Info.pid);

        // Step 6: Resume frozen R1 delayed unlinkSync
        fs.writeFileSync(resumeMarker, 'go', 'utf8');
        const r1Info = JSON.parse(await procR1.waitLine((l) => l.includes('"R1_DONE"')));
        await procR1.waitExit();

        assert.equal(r1Info.r1, false, `Experiment A: frozen R1 must be rejected by kernel: ${JSON.stringify(r1Info)}`);
        assert.match(String(r1Info.reason || ''), /^stale_unlink_failed:(EBUSY|EPERM|EACCES)$/);
        const diskLock = readJson(lockFile);
        assert.equal(diskLock?.pid, r2Info.pid, 'Experiment A: on-disk lock must remain owned by live R2');
        assert.equal(diskLock?.nonce, r2Info.nonce);

        r2.child.stdin.write('EXIT\n');
        await r2.waitExit();
        assert.equal(fs.existsSync(lockFile), false);
      } else {
        // Experiment B: Guard disabled on empty path -> R2 MUST fail closed, never create unprotected lock!
        await r2.waitExit();
        assert.equal(r2Info.acquired, false, `Experiment B: R2 must NOT acquire unprotected lock: ${JSON.stringify(r2Info)}`);
        assert.equal(r2Info.guardMode, 'win32_guard_unavailable');
        assert.equal(r2Info.guardFailureReason, 'win_lock_guard_disabled');
        assert.equal(r2Info.reason, 'lock_guard_unavailable:win_lock_guard_disabled');
        assert.equal(fs.existsSync(lockFile), false, 'Experiment B: empty target path must stay empty (no unprotected lock created)');

        // Step 6: Resume frozen R1 -> zero dual-writer conflict possible since R2 failed closed
        fs.writeFileSync(resumeMarker, 'go', 'utf8');
        const r1Info = JSON.parse(await procR1.waitLine((l) => l.includes('"R1_DONE"')));
        await procR1.waitExit();
        assert.equal(r2Info.acquired && r1Info.r1, false, 'Experiment B: zero dual writer');
        assert.equal(fs.existsSync(lockFile), false);
      }
    } finally {
      procR1.killSafe();
      procR2.killSafe();
    }
  }

  it('1. Codex Control Experiment A (normal guard, 6-step empty-path sequence): delayed frozen R1 unlink rejected with EBUSY', async () => {
    if (process.platform !== 'win32' || !fs.existsSync(R1_LOCK_PATH)) return;
    await runCodexControlSequence('c30-r1-exp-a-normal', { disableGuard: false });
  });

  it('2. Codex Control Experiment B (CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD=1, 6-step empty-path sequence): R2 fails closed without creating unprotected lock', async () => {
    if (process.platform !== 'win32' || !fs.existsSync(R1_LOCK_PATH)) return;
    await runCodexControlSequence('c30-r1-exp-b-disabled', { disableGuard: true });
  });

  it('3. All Windows guard failure modes (disabled, csc missing, compile fail, spawn fail, connect fail) fail closed on both empty path and stale lock', async () => {
    if (process.platform !== 'win32') return;

    const failureCases = [
      {
        name: 'explicit_disable',
        expectedFailure: 'win_lock_guard_disabled',
        run: (fn) => {
          const prev = process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD;
          process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD = '1';
          try { return fn({}); } finally {
            if (prev === undefined) delete process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD;
            else process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD = prev;
          }
        },
      },
      {
        name: 'csc_missing',
        expectedFailure: 'win_lock_guard_csc_missing',
        run: (fn) => fn({ _cscExe: null, _disableGuardCache: true }),
      },
      {
        name: 'compile_failed',
        expectedFailure: 'win_lock_guard_compile_failed',
        run: (fn) => fn({ _cscExe: path.join(TEST_ROOT, 'nonexistent-csc.exe'), _disableGuardCache: true }),
      },
      {
        name: 'spawn_failed',
        expectedFailure: 'win_lock_guard_spawn_failed',
        run: (fn) => fn({
          _spawnGuard: () => {
            const e = new Error('EACCES blocked by policy');
            e.code = 'EACCES';
            throw e;
          },
        }),
      },
      {
        name: 'connect_failed',
        expectedFailure: 'win_lock_guard_connect_failed',
        run: (fn) => fn({
          _guardConnectTimeoutMs: 120,
          _spawnGuard: () => {
            const fake = new EventEmitter();
            fake.pid = null;
            fake.exitCode = 1;
            fake.unref = () => {};
            fake.kill = () => {};
            return fake;
          },
        }),
      },
    ];

    for (const fc of failureCases) {
      const sb = makeSandbox(`c30-r1-mode-${fc.name}`);
      const lockFile = sb.dp.monitorLockFile;

      // 3a. Empty path: acquireNamedLock MUST fail closed and NOT create lockFile
      const emptyRes = fc.run((opts) => acquireNamedLock(lockFile, { dataDir: sb.dataDir, mode: 'daemon_v2', ...opts }));
      assert.equal(emptyRes.acquired, false, `${fc.name} empty path must fail closed`);
      assert.equal(isLockGuardUnavailableResult(emptyRes), true, `${fc.name} must be classified as guard unavailable`);
      assert.equal(emptyRes.guardMode, 'win32_guard_unavailable');
      assert.equal(emptyRes.guardFailureReason, fc.expectedFailure);
      assert.equal(emptyRes.reason, `lock_guard_unavailable:${fc.expectedFailure}`);
      assert.equal(fs.existsSync(lockFile), false, `${fc.name} must NOT create lock file on empty path`);

      // 3b. Empty path: startHubDaemon MUST return LOCK_GUARD_UNAVAILABLE and NOT touch SQLite
      const daemonEmpty = await fc.run((opts) => startHubDaemon({
        dataDir: sb.dataDir,
        appDataDir: sb.appDataDir,
        configDir: sb.configDir,
        backfill: false,
        ...opts,
      }));
      assert.equal(daemonEmpty.ok, false);
      assert.equal(daemonEmpty.code, 'LOCK_GUARD_UNAVAILABLE');
      assert.equal(daemonEmpty.guardFailureReason, fc.expectedFailure);
      assert.equal(fs.existsSync(lockFile), false);
      assert.equal(fs.existsSync(sb.dp.monitorV2DbFile), false);

      // 3c. Existing stale dead-PID daemon_v2 lock: MUST refuse blind unlink AND return LOCK_GUARD_UNAVAILABLE (NOT ALREADY_RUNNING!)
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      const stalePayload = { pid: 999994, mode: 'daemon_v2', nonce: `dead_${fc.name}`, startedAtMs: 1 };
      fs.writeFileSync(lockFile, JSON.stringify(stalePayload), 'utf8');

      const staleLockRes = fc.run((opts) => acquireNamedLock(lockFile, { dataDir: sb.dataDir, mode: 'daemon_v2', ...opts }));
      assert.equal(staleLockRes.acquired, false);
      assert.equal(isLockGuardUnavailableResult(staleLockRes), true);
      assert.equal(staleLockRes.reason, 'stale_reclaim_guard_unavailable');
      assert.equal(staleLockRes.guardFailureReason, fc.expectedFailure);
      assert.equal(readJson(lockFile)?.nonce, stalePayload.nonce, `${fc.name} must NOT delete stale lock`);

      const daemonStale = await fc.run((opts) => startHubDaemon({
        dataDir: sb.dataDir,
        appDataDir: sb.appDataDir,
        configDir: sb.configDir,
        backfill: false,
        ...opts,
      }));
      assert.equal(daemonStale.ok, false);
      assert.equal(daemonStale.code, 'LOCK_GUARD_UNAVAILABLE', `${fc.name} stale daemon_v2 lock must report LOCK_GUARD_UNAVAILABLE, not ALREADY_RUNNING`);
      assert.equal(daemonStale.guardFailureReason, fc.expectedFailure);
      assert.equal(readJson(lockFile)?.nonce, stalePayload.nonce);
      assert.equal(fs.existsSync(sb.dp.monitorV2DbFile), false);
    }
    assert.equal(getActiveWinLockGuardCount(), 0);
  });

  it('4. Safe client reuse of existing live daemon works even when CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD=1, while fresh CLI/daemon/desktop launches fail closed', async () => {
    if (process.platform !== 'win32') return;
    const sb = makeSandbox('c30-r1-client-reuse');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
      launchOrigin: 'external',
    });
    assert.equal(daemon.ok, true);

    try {
      // 4a. Daemon client reuse with guard disabled in env
      const prevDisable = process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD;
      process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD = '1';
      try {
        const client = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
        const conn = await client.ensureConnected({ autoStart: false });
        assert.equal(conn.ok, true);
        assert.equal(conn.conn.nonce, daemon.nonce);
        const lease = await client.acquireLease({ kind: 'mcp-app' }, { autoStart: false });
        assert.equal(lease.ok, true);
        const snap = await client.rpc('monitor_get_snapshot', { ephemeral: true }, { leaseId: lease.leaseId, safeRead: true });
        assert.equal(snap.ok, true);
        await client.releaseLease(lease.leaseId, 'done');

        // startHubDaemon when LIVE daemon exists reports ALREADY_RUNNING and leaves live lock intact
        const dup = await startHubDaemon({
          dataDir: sb.dataDir,
          appDataDir: sb.appDataDir,
          configDir: sb.configDir,
          backfill: false,
        });
        assert.equal(dup.ok, false);
        assert.equal(dup.code, 'ALREADY_RUNNING');
        assert.equal(readJson(sb.dp.monitorLockFile)?.nonce, daemon.nonce);
      } finally {
        if (prevDisable === undefined) delete process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD;
        else process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD = prevDisable;
      }

      // 4b. CLI --headless --once reuses live daemon via IPC even with CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD=1
      const ipcCli = spawnChild(
        process.execPath,
        ['--no-warnings', R2_MONITOR_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir],
        { CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD: '1' }
      );
      const ipcExit = await ipcCli.waitExit();
      assert.equal(ipcExit.code, 0, `IPC reuse failed: ${ipcExit.stderr}`);
      const ipcJson = JSON.parse(ipcExit.stdout.trim());
      assert.equal(ipcJson.mode, 'headless-once-ipc');
      assert.equal(ipcJson.daemonNonce, daemon.nonce);
    } finally {
      await daemon.stop('done');
    }

    // 4c. Now NO daemon is running -> CLI --headless --once, bin/hub-daemon.mjs, and desktop-host MUST all fail closed with LOCK_GUARD_UNAVAILABLE
    const sbEmpty = makeSandbox('c30-r1-cli-failclosed');
    const cliOnce = spawnChild(
      process.execPath,
      ['--no-warnings', R2_MONITOR_BIN, '--headless', '--once', '--data-dir', sbEmpty.dataDir, '--app-data-dir', sbEmpty.appDataDir, '--config-dir', sbEmpty.configDir],
      { CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD: '1' }
    );
    const cliExit = await cliOnce.waitExit();
    assert.equal(cliExit.code, 1);
    assert.equal(JSON.parse(cliExit.stderr.trim()).code, 'LOCK_GUARD_UNAVAILABLE');
    assert.equal(fs.existsSync(sbEmpty.dp.monitorLockFile), false);

    const daemonBin = spawnChild(
      process.execPath,
      ['--no-warnings', R2_DAEMON_BIN, '--data-dir', sbEmpty.dataDir, '--app-data-dir', sbEmpty.appDataDir, '--config-dir', sbEmpty.configDir, '--no-backfill'],
      { CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD: '1' }
    );
    const daemonExit = await daemonBin.waitExit();
    assert.equal(daemonExit.code, 2);
    assert.equal(JSON.parse(daemonExit.stderr.trim()).code, 'LOCK_GUARD_UNAVAILABLE');
    assert.equal(fs.existsSync(sbEmpty.dp.monitorLockFile), false);

    // Desktop host (both external and ide_mcp launch origins) MUST report LOCK_GUARD_UNAVAILABLE — NEVER focused_existing or HOST_BOUND_DESKTOP_ACTIVE
    for (const origin of ['external', 'ide_mcp']) {
      const desk = spawnChild(
        process.execPath,
        ['--no-warnings', R2_MONITOR_BIN, '--no-window', `--launch-origin=${origin}`, '--data-dir', sbEmpty.dataDir, '--app-data-dir', sbEmpty.appDataDir, '--config-dir', sbEmpty.configDir],
        { CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD: '1' }
      );
      const deskExit = await desk.waitExit();
      assert.equal(deskExit.code, 1, `desktop (${origin}) must exit 1 when guard disabled`);
      const errObj = JSON.parse(deskExit.stderr.trim());
      assert.equal(errObj.code, 'LOCK_GUARD_UNAVAILABLE');
      assert.equal(fs.existsSync(sbEmpty.dp.desktopWindowLockFile), false);
    }
  });

  it('5. Unexpected guard exit while holding lock: lock handle detects loss immediately, skips unsafe unlink, and hub-daemon halts writes & exits fail-safe', async () => {
    if (process.platform !== 'win32') return;

    // 5a. Direct lock handle detects guard death and refuses unsafe overwrite/unlink of replacement owner
    const sb1 = makeSandbox('c30-r1-guard-crash-lock');
    const lockFile = sb1.dp.monitorLockFile;
    let lossEvent = null;
    const handle = acquireNamedLock(lockFile, {
      dataDir: sb1.dataDir,
      mode: 'daemon_v2',
      onGuardLost: (info) => { lossEvent = info; },
    });
    assert.equal(handle.acquired, true);
    assert.ok(Number.isInteger(handle.guardPid) && handle.guardPid > 0);
    assert.equal(handle.isGuardHealthy(), true);

    process.kill(handle.guardPid, 'SIGKILL');
    const detected = await waitFor(() => lossEvent !== null, 5000, 15);
    assert.equal(detected, true, 'onGuardLost must fire promptly after guard termination');
    assert.equal(handle.isGuardHealthy(), false);
    assert.equal(handle.isOwnershipValid(), false);
    assert.ok(handle.getGuardLossInfo()?.reason);

    // Simulate another process replacing lockFile after guard died; stale handle update/release MUST NOT touch it!
    const replacement = { pid: 555555, mode: 'standalone', nonce: 'replacement_owner_nonce' };
    fs.writeFileSync(lockFile, JSON.stringify(replacement), 'utf8');
    handle.update({ hostPid: 777777 });
    handle.release();
    assert.equal(readJson(lockFile)?.nonce, replacement.nonce, 'release after guard loss must NOT delete replacement lock');
    fs.unlinkSync(lockFile);

    // 5b. Live hub-daemon detects guard death immediately, refuses writes, removes endpoint/token, and stops
    const sb2 = makeSandbox('c30-r1-guard-crash-daemon');
    let stoppedReason = null;
    const daemon = await startHubDaemon({
      dataDir: sb2.dataDir,
      appDataDir: sb2.appDataDir,
      configDir: sb2.configDir,
      backfill: false,
      launchOrigin: 'external',
      onStopped: ({ reason }) => { stoppedReason = reason; },
    });
    assert.equal(daemon.ok, true);
    const guardPid = daemon.getGuardPid();
    assert.ok(Number.isInteger(guardPid) && guardPid > 0);

    const client = createDaemonClient({ dataDir: sb2.dataDir, appDataDir: sb2.appDataDir, configDir: sb2.configDir, maxWaitMs: 800 });
    const lease = await client.acquireLease({ kind: 'mcp-app' }, { autoStart: false });
    assert.equal(lease.ok, true);

    // Kill the daemon's guard process while daemon is Active!
    process.kill(guardPid, 'SIGKILL');

    const halted = await waitFor(() => daemon.getState() === 'Stopped', 5000, 20);
    assert.equal(halted, true, `daemon must stop fail-safe after guard exit; state=${daemon.getState()}`);
    assert.match(String(stoppedReason || daemon.getLastShutdownReason() || ''), /^lock_guard_lost:/);
    assert.equal(daemon.isGuardHealthy(), false);
    assert.equal(fs.existsSync(sb2.dp.daemonEndpointFile), false, 'endpoint.json must be removed on guard loss');
    assert.equal(fs.existsSync(sb2.dp.daemonTokenFile), false, 'daemon.token must be removed on guard loss');

    // Any subsequent RPC mutation must NOT succeed
    const afterRes = await client.rpc('monitor_prefs_manage', { op: 'update', scope: 'shared', patch: { theme: 'dark' } }, { leaseId: lease.leaseId, autoStart: false });
    assert.equal(afterRes.ok, false);

    // 5c. Standalone bin/hub-daemon.mjs process exits with code 3 when guard is killed, and fresh daemon cleanly recovers
    const sb3 = makeSandbox('c30-r1-daemon-bin-guard-crash');
    const procD = spawnChild(
      process.execPath,
      ['--no-warnings', R2_DAEMON_BIN, '--data-dir', sb3.dataDir, '--app-data-dir', sb3.appDataDir, '--config-dir', sb3.configDir, '--no-backfill'],
      { CONTEXT_CACHE_LOCK_AUDIT_LOG: path.join(sb3.root, 'audit.jsonl') }
    );
    try {
      const epReady = await waitFor(() => fs.existsSync(sb3.dp.daemonEndpointFile), 10_000, 25);
      assert.equal(epReady, true, 'hub-daemon.mjs must publish endpoint');
      const auditLines = fs.readFileSync(path.join(sb3.root, 'audit.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const acqEv = auditLines.find((e) => e.action === 'acquire_ok' && Number.isInteger(e.guardPid));
      assert.ok(acqEv?.guardPid > 0, 'audit log must record guardPid');

      process.kill(acqEv.guardPid, 'SIGKILL');
      const dExit = await procD.waitExit(8000);
      assert.equal(dExit.code, 3, `hub-daemon.mjs must exit with code 3 on lock_guard_lost; got ${dExit.code}`);
      assert.equal(fs.existsSync(sb3.dp.daemonEndpointFile), false);

      // Fresh healthy daemon cleanly reclaims dead process's stale lock via handle-bound DELETE_IF_MATCH!
      const recovered = await startHubDaemon({
        dataDir: sb3.dataDir,
        appDataDir: sb3.appDataDir,
        configDir: sb3.configDir,
        backfill: false,
      });
      assert.equal(recovered.ok, true, `fresh daemon must recover after guard-lost daemon exit: ${JSON.stringify(recovered)}`);
      await recovered.stop('done');
    } finally {
      procD.killSafe();
    }

    // 5d. Desktop host (bin/hub-monitor.mjs --no-window) detects desktop-window.lock guard death and exits fail-safe
    const sb4 = makeSandbox('c30-r1-desktop-guard-crash');
    const deskAudit = path.join(sb4.root, 'desk-audit.jsonl');
    const daemonForDesk = await startHubDaemon({
      dataDir: sb4.dataDir,
      appDataDir: sb4.appDataDir,
      configDir: sb4.configDir,
      backfill: false,
      launchOrigin: 'external',
    });
    assert.equal(daemonForDesk.ok, true);
    const deskProc = spawnChild(
      process.execPath,
      ['--no-warnings', R2_MONITOR_BIN, '--desktop-host', '--no-window', '--data-dir', sb4.dataDir, '--app-data-dir', sb4.appDataDir, '--config-dir', sb4.configDir],
      { CONTEXT_CACHE_LOCK_AUDIT_LOG: deskAudit }
    );
    try {
      const readyLine = await deskProc.waitLine((l) => l.includes('"desktop-host-headless"'), 12_000);
      assert.equal(JSON.parse(readyLine).ok, true);
      const deskAuditEvents = fs.readFileSync(deskAudit, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const deskAcq = deskAuditEvents.find((e) => e.lockBasename === 'desktop-window.lock' && e.action === 'acquire_ok' && Number.isInteger(e.guardPid));
      assert.ok(deskAcq?.guardPid > 0, 'desktop-window.lock audit must record guardPid');

      process.kill(deskAcq.guardPid, 'SIGKILL');
      const deskExit = await deskProc.waitExit(8000);
      assert.equal(deskExit.code, 1, `desktop host must exit 1 on DESKTOP_LOCK_GUARD_LOST; stderr=${deskExit.stderr}`);
      assert.match(deskExit.stderr, /DESKTOP_LOCK_GUARD_LOST/);
    } finally {
      deskProc.killSafe();
      await daemonForDesk.stop('done');
    }
    assert.equal(getActiveWinLockGuardCount(), 0);
  });

  it('6. Repeatable real frozen R1 vs R2 concurrent contention rejection (5 consecutive rounds): strictly 1 winner & 1 rejected loser every round', async () => {
    if (process.platform !== 'win32' || !fs.existsSync(R1_LOCK_PATH)) return;
    let totalWins = 0;
    let totalRejections = 0;

    for (let round = 1; round <= 5; round++) {
      const sb = makeSandbox(`c30-r1-repeat-race-${round}`);
      const lockFile = sb.dp.monitorLockFile;
      const mkWorker = (modUrl, fnName, modeName) => `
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
              console.log(JSON.stringify({ event: 'WIN', pid: process.pid, mode: r.lock?.mode, nonce: r.lock?.nonce, guardMode: r.guardMode || 'frozen_r1' }));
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

      const pR1 = spawnNodeScript(mkWorker(R1_LOCK_URL, 'acquireSingleInstanceLock', 'standalone'));
      const pR2 = spawnNodeScript(mkWorker(R2_LOCK_URL, 'acquireNamedLock', 'daemon_v2'));
      try {
        await Promise.all([
          pR1.waitLine((l) => l.includes('"READY"')),
          pR2.waitLine((l) => l.includes('"READY"')),
        ]);
        // Release both simultaneously from ready barrier; winner holds until parent confirms loser rejected!
        pR1.child.stdin.write('GO\n');
        pR2.child.stdin.write('GO\n');
        const [o1, o2] = await Promise.all([
          pR1.waitLine((l) => l.includes('"WIN"') || l.includes('"LOSE"')).then((l) => ({ proc: pR1, side: 'frozen_r1', info: JSON.parse(l) })),
          pR2.waitLine((l) => l.includes('"WIN"') || l.includes('"LOSE"')).then((l) => ({ proc: pR2, side: 'r2', info: JSON.parse(l) })),
        ]);
        const wins = [o1, o2].filter((x) => x.info.event === 'WIN');
        const losses = [o1, o2].filter((x) => x.info.event === 'LOSE');
        assert.equal(wins.length, 1, `round ${round}: expected 1 winner, got ${wins.length}: ${JSON.stringify([o1.info, o2.info])}`);
        assert.equal(losses.length, 1, `round ${round}: expected 1 rejected loser`);
        totalWins += wins.length;
        totalRejections += losses.length;

        const loseEx = await losses[0].proc.waitExit();
        assert.equal(loseEx.code, 0);
        const onDisk = readJson(lockFile);
        assert.equal(onDisk?.pid, wins[0].info.pid, `round ${round}: live winner lock must remain intact`);
        assert.equal(onDisk?.nonce, wins[0].info.nonce);
        assert.equal(isProcessAlive(wins[0].info.pid), true);

        wins[0].proc.child.stdin.write('RELEASE\n');
        await wins[0].proc.waitLine((l) => l.includes('"REL"'));
        const winEx = await wins[0].proc.waitExit();
        assert.equal(winEx.code, 0);
        assert.equal(fs.existsSync(lockFile), false);
      } finally {
        pR1.killSafe();
        pR2.killSafe();
      }
    }

    assert.equal(totalWins, 5);
    assert.equal(totalRejections, 5);
    assert.equal(getActiveWinLockGuardCount(), 0);
  });
});
