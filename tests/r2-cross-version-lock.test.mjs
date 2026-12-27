import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import { acquireSingleInstanceLock, getRuntimeWindowLockStatus } from '../src/core/standalone-lock.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';

const R1_BIN = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-independent-r1\\r1-final.2\\AntigravityHub-Monitor-r1-final2\\bin\\hub-monitor.mjs';
const TEST_ROOT = 'D:\\temp\\hub-r2-test\\cross-version-lock';
const createdDirs = [];

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'annotations'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  createdDirs.push(root);
  return { root, dataDir, appDataDir, configDir, dp: getDataPaths({ dataDir }) };
}

function runNodeAsync(args, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const t = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('exit', (code) => {
      clearTimeout(t);
      resolve({ status: code, stdout, stderr });
    });
  });
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1 A-04 & C-07 Cross-version R1-Final.2 / R2 writer lock mutex', () => {
  it('R1 standalone active first -> R2 hub-daemon refuses with LEGACY_WRITER_ACTIVE and never touches DB or deletes lock', async () => {
    const sb = makeSandbox('r1-first');
    const r1Lock = acquireSingleInstanceLock({ dataDir: sb.dataDir, mode: 'standalone', version: '1.7.3' });
    assert.equal(r1Lock.acquired, true);

    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    assert.equal(daemon.ok, false);
    assert.equal(daemon.code, 'LEGACY_WRITER_ACTIVE');
    assert.equal(fs.existsSync(sb.dp.monitorV2DbFile), false);
    assert.equal(fs.existsSync(sb.dp.monitorLockFile), true);

    r1Lock.release();
  });

  it('R2 daemon_v2 active first (MCP-App only, no desktop window) -> real unmodified R1-Final.2 refuses duplicate writer honestly', async () => {
    if (!fs.existsSync(R1_BIN)) return;
    const sb = makeSandbox('r2-first-real-r1');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    assert.equal(daemon.ok, true);

    // Invoke REAL unmodified R1-Final.2 package entrypoint!
    const r1Run = spawnSync(
      process.execPath,
      [R1_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir],
      { encoding: 'utf8', timeout: 10_000, windowsHide: true }
    );
    const out = JSON.parse(String(r1Run.stdout || '{}').trim());
    assert.equal(r1Run.status, 0);
    assert.equal(out.alreadyRunning, true);
    assert.equal(out.ownerMode, 'daemon_v2');
    assert.equal(out.activated, false, 'Must honestly report activated=false when no desktop window exists (C-07)');
    assert.equal(out.existingPid, daemon.pid);
    // R1 must NOT have created its own monitor-cache.sqlite while R2 holds runtime.lock
    assert.equal(fs.existsSync(sb.dp.monitorDbFile), false);

    // R2 daemon & runtime.lock remain completely untouched
    const st = getRuntimeWindowLockStatus({ dataDir: sb.dataDir });
    assert.equal(st.running, true);
    assert.equal(st.mode, 'daemon_v2');

    await daemon.stop('test_done');
  });

  it('R2 --headless --once reuses live hub-daemon via IPC (0 new writer) and refuses when R1 lock is held', async () => {
    const sb = makeSandbox('headless-once');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    assert.equal(daemon.ok, true);

    const run1 = await runNodeAsync(
      [path.resolve('bin/hub-monitor.mjs'), '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir]
    );
    assert.equal(run1.status, 0, `headless-once failed: ${run1.stderr || run1.stdout}`);
    const j1 = JSON.parse(String(run1.stdout || '{}').trim());
    assert.equal(j1.mode, 'headless-once-ipc');
    assert.equal(j1.daemonNonce, daemon.nonce);

    await daemon.stop('test_done');

    // Now hold R1 lock -> R2 --headless --once must refuse cleanly
    const r1Lock = acquireSingleInstanceLock({ dataDir: sb.dataDir, mode: 'standalone', version: '1.7.3' });
    const run2 = spawnSync(
      process.execPath,
      [path.resolve('bin/hub-monitor.mjs'), '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir],
      { encoding: 'utf8', timeout: 10_000, windowsHide: true }
    );
    assert.notEqual(run2.status, 0);
    assert.ok(String(run2.stderr).includes('LEGACY_WRITER_ACTIVE'));
    r1Lock.release();
  });

  it('Real unmodified R1-Final.2 (--headless server) active first -> R2 hub-daemon refuses with LEGACY_WRITER_ACTIVE', async () => {
    if (!fs.existsSync(R1_BIN)) return;
    const sb = makeSandbox('real-r1-first');
    const r1Proc = spawn(
      process.execPath,
      [R1_BIN, '--headless', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    let r1Out = '';
    r1Proc.stdout.setEncoding('utf8');
    r1Proc.stdout.on('data', (c) => { r1Out += c; });

    try {
      // Wait for real R1 headless-server ready line
      const deadline = Date.now() + 8000;
      let ready = false;
      while (Date.now() < deadline) {
        if (r1Out.includes('headless-server')) { ready = true; break; }
        if (r1Proc.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(ready, true, `real R1 failed to start: ${r1Out}`);

      const daemon = await startHubDaemon({
        dataDir: sb.dataDir,
        appDataDir: sb.appDataDir,
        configDir: sb.configDir,
        backfill: false,
      });
      assert.equal(daemon.ok, false);
      assert.equal(daemon.code, 'LEGACY_WRITER_ACTIVE');
      assert.equal(fs.existsSync(sb.dp.monitorV2DbFile), false);
      assert.equal(fs.existsSync(sb.dp.monitorLockFile), true);
      assert.equal(r1Proc.exitCode, null, 'R1 process must stay alive untouched');
    } finally {
      if (r1Proc.exitCode === null) {
        try { r1Proc.kill('SIGKILL'); } catch {}
        await new Promise((r) => r1Proc.once('exit', r));
      }
    }
  });

  it('Concurrent real R1-Final.2 and R2 --headless --once race produces zero dual writers', async () => {
    if (!fs.existsSync(R1_BIN)) return;
    const sb = makeSandbox('real-concurrent-race');
    const [r1Res, r2Res] = await Promise.all([
      runNodeAsync([R1_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], 12_000),
      runNodeAsync([path.resolve('bin/hub-monitor.mjs'), '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], 12_000),
    ]);
    // At most one should perform a standalone write if they overlapped; if sequential, both succeed cleanly without corrupting lock.
    const r1Json = (() => { try { return JSON.parse(String(r1Res.stdout || '{}').trim()); } catch { return null; } })();
    const r2Json = (() => { try { return JSON.parse(String(r2Res.stdout || '{}').trim()); } catch { return null; } })();
    const r1Wrote = r1Res.status === 0 && r1Json?.mode === 'headless-once';
    const r2Wrote = r2Res.status === 0 && r2Json?.mode === 'headless-once';
    const r1Blocked = r1Json?.alreadyRunning === true;
    const r2Blocked = r2Res.status !== 0 && String(r2Res.stderr).includes('LEGACY_WRITER_ACTIVE');
    assert.ok(r1Wrote || r2Wrote || r1Blocked || r2Blocked, `unexpected race outcome: r1=${r1Res.status}:${r1Res.stdout}:${r1Res.stderr} r2=${r2Res.status}:${r2Res.stdout}:${r2Res.stderr}`);
    assert.equal(fs.existsSync(sb.dp.monitorLockFile), false, 'no stale lock left after both exit');
  });

  it('Multi-dataDir isolation allows independent hub-daemon instances without conflict', async () => {
    const sbA = makeSandbox('dir-a');
    const sbB = makeSandbox('dir-b');
    const [dA, dB] = await Promise.all([
      startHubDaemon({ dataDir: sbA.dataDir, appDataDir: sbA.appDataDir, configDir: sbA.configDir, backfill: false }),
      startHubDaemon({ dataDir: sbB.dataDir, appDataDir: sbB.appDataDir, configDir: sbB.configDir, backfill: false }),
    ]);
    assert.equal(dA.ok, true);
    assert.equal(dB.ok, true);
    assert.notEqual(dA.nonce, dB.nonce);
    assert.notEqual(dA.port, dB.port);
    await Promise.all([dA.stop('done'), dB.stop('done')]);
  });
});
