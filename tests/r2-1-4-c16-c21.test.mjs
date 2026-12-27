import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { acquireNamedLock } from '../src/core/standalone-lock.mjs';

const TEST_ROOT = 'D:\\temp\\hub-r2-test\\r2-1-4-c16-c21';
const MONITOR_BIN = path.resolve('bin/hub-monitor.mjs');
const createdDirs = [];
const spawned = [];

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  const pluginDir = path.join(root, 'plugin');
  const logsDir = path.join(root, 'logs');
  for (const d of [dataDir, path.join(appDataDir, 'brain'), path.join(appDataDir, 'annotations'), configDir, pluginDir, logsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  createdDirs.push(root);
  return { root, dataDir, appDataDir, configDir, pluginDir, auditLogPath: path.join(logsDir, 'ls.log'), dp: getDataPaths({ dataDir }) };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function waitForExit(child, timeoutMs = 6000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(null); }, timeoutMs);
    child.once('exit', (code) => { clearTimeout(t); resolve(code); });
  });
}
function spawnHost(sb, extraArgs = []) {
  const ch = spawn(process.execPath, [
    MONITOR_BIN, '--desktop-host', '--headless', '--launch-origin=external',
    '--retry-backoff-ms=180,180,180', '--retry-window-ms=450', '--heartbeat-interval-ms=120',
    '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir,
    '--plugin-dir', sb.pluginDir, '--audit-log-path', sb.auditLogPath,
    ...extraArgs,
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  spawned.push(ch);
  let out = ''; let err = '';
  ch.stdout.setEncoding('utf8'); ch.stdout.on('data', (c) => { out += c; });
  ch.stderr.setEncoding('utf8'); ch.stderr.on('data', (c) => { err += c; });
  return { ch, getOut: () => out, getErr: () => err };
}
function writeUserShutdownIntent(sb) {
  fs.mkdirSync(path.dirname(sb.dp.shutdownIntentFile), { recursive: true });
  fs.writeFileSync(sb.dp.shutdownIntentFile, JSON.stringify({
    reason: 'user_shutdown',
    daemonNonce: 'test-nonce',
    tsMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
    requiresExplicitOpen: true,
  }), 'utf8');
}
async function waitForReady(getOut, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getOut().includes('desktop-host-headless')) return true;
    await sleep(60);
  }
  return false;
}

afterEach(async () => {
  while (spawned.length > 0) {
    const ch = spawned.pop();
    if (ch.exitCode === null) { try { ch.kill('SIGKILL'); } catch {} await waitForExit(ch, 2000); }
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1.4 C-16 & C-21: zero-kill native close handshake & USER_SHUTDOWN > MAINTENANCE precedence', () => {
  it('C-16: hub-monitor closeWindow() contains zero process.kill calls and parses logicalWidth/logicalHeight/pinned safely', () => {
    const src = fs.readFileSync(MONITOR_BIN, 'utf8');
    assert.equal(src.includes('process.kill(child.pid)'), false, 'closeWindow must NEVER force-kill child.pid');
    assert.ok(src.includes('raw.logicalWidth ?? raw.width'), 'must parse logicalWidth from EmitPersistentState');
    assert.ok(src.includes('raw.logicalHeight ?? raw.height'), 'must parse logicalHeight from EmitPersistentState');
    assert.ok(src.includes('raw.pinned !== undefined'), 'must parse pinned flag from EmitPersistentState');
    assert.ok(src.includes('HANDOFF_PIPE_UNAVAILABLE'), 'must abort handoff conservatively when pipe unavailable');
    assert.ok(src.includes('HANDOFF_WINDOW_CLOSE_TIMEOUT'), 'must abort handoff conservatively on close timeout');
  });

  it('C-21 (1): simultaneous maintenance.lock + user_shutdown intent -> USER_SHUTDOWN wins and host exits 0 without restarting daemon', async () => {
    const sb = makeSandbox('c21-both');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
    const host = spawnHost(sb);
    assert.equal(await waitForReady(host.getOut), true, host.getErr());

    // Place BOTH maintenance.lock AND user_shutdown intent simultaneously, then stop daemon
    const maint = acquireNamedLock(sb.dp.maintenanceLockFile, { dataDir: sb.dataDir, mode: 'maintenance', version: '2.0.0' });
    writeUserShutdownIntent(sb);
    await daemon.stop('sim_crash');

    const code = await waitForExit(host.ch, 6000);
    assert.equal(code, 0, `expected clean exit 0 on USER_SHUTDOWN > MAINTENANCE; stderr=${host.getErr()}`);
    assert.equal(fs.existsSync(sb.dp.daemonEndpointFile), false, 'daemon must NOT restart');
    assert.equal(host.getErr().includes('PAUSED_MAINTENANCE'), false, 'USER_SHUTDOWN must preempt PAUSED_MAINTENANCE');
    maint.release();
  });

  it('C-21 (2): PAUSED_MAINTENANCE followed by user_shutdown -> host immediately exits 0', async () => {
    const sb = makeSandbox('c21-maint-then-shutdown');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
    const host = spawnHost(sb);
    assert.equal(await waitForReady(host.getOut), true, host.getErr());

    const maint = acquireNamedLock(sb.dp.maintenanceLockFile, { dataDir: sb.dataDir, mode: 'maintenance', version: '2.0.0' });
    await daemon.stop('sim_crash');
    // Wait until host enters PAUSED_MAINTENANCE
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !host.getErr().includes('PAUSED_MAINTENANCE')) await sleep(60);
    assert.ok(host.getErr().includes('PAUSED_MAINTENANCE'), `expected PAUSED_MAINTENANCE; stderr=${host.getErr()}`);

    // Now write user_shutdown while maintenance.lock is STILL held!
    writeUserShutdownIntent(sb);
    const code = await waitForExit(host.ch, 10000);
    assert.equal(code, 0, `USER_SHUTDOWN must break out of PAUSED_MAINTENANCE; stderr=${host.getErr()}`);
    assert.equal(fs.existsSync(sb.dp.daemonEndpointFile), false);
    maint.release();
  });

  it('C-21 (3): DEGRADED_EXHAUSTED followed by user_shutdown -> host immediately exits 0', async () => {
    const sb = makeSandbox('c21-exhausted-then-shutdown');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
    const host = spawnHost(sb);
    assert.equal(await waitForReady(host.getOut), true, host.getErr());

    await daemon.stop('sim_crash');
    const blocker = acquireNamedLock(sb.dp.monitorLockFile, { dataDir: sb.dataDir, mode: 'standalone', version: '1.7.3' });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !host.getErr().includes('DEGRADED_EXHAUSTED')) await sleep(60);
    assert.ok(host.getErr().includes('DEGRADED_EXHAUSTED'), host.getErr());

    writeUserShutdownIntent(sb);
    const code = await waitForExit(host.ch, 10000);
    assert.equal(code, 0, `USER_SHUTDOWN must exit DEGRADED_EXHAUSTED; stderr=${host.getErr()}`);
    blocker.release();
  });
});
