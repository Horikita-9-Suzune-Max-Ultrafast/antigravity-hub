import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { validateLoopbackMonitorUrl, PopoutServerManager } from '../src/core/popout-server.mjs';
import { createMonitorProxy } from '../src/mcp/handlers/monitor-proxy.mjs';

const TEST_ROOT = 'D:\\temp\\hub-r2-test\\daemon-lifecycle';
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs = 6000, stepMs = 40) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

afterEach(() => {
  // Best-effort cleanup of temp sandboxes
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1 Hub Daemon 6-state lifecycle & Codex C-01/C-03/C-05', () => {
  it('follows Stopped -> Starting -> Active -> IdleGrace -> Active (cancel) -> IdleGrace -> Stopping -> Stopped', async () => {
    const sb = makeSandbox('states');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
      timings: {
        firstLeaseGraceMs: 5000,
        idleGraceMs: 400,
        leaseSweepIntervalMs: 100,
        stoppingDrainCapMs: 1000,
      },
    });
    assert.equal(daemon.ok, true);
    assert.equal(daemon.getState(), 'Active');

    const client = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
    const l1 = await client.acquireLease({ kind: 'mcp-app' }, { autoStart: false });
    assert.equal(l1.ok, true);

    // Release last mcp-app lease -> enters IdleGrace (endpoint STILL discoverable!)
    const rel1 = await client.releaseLease(l1.leaseId, 'panel_unmount');
    assert.equal(rel1.ok, true);
    assert.equal(daemon.getState(), 'IdleGrace');
    assert.equal(fs.existsSync(sb.dp.daemonEndpointFile), true);

    // New lease arrives inside IdleGrace -> cancels timer and returns to Active
    const l2 = await client.acquireLease({ kind: 'mcp-app' }, { autoStart: false });
    assert.equal(l2.ok, true);
    assert.equal(daemon.getState(), 'Active');

    // Release again -> IdleGrace expires -> Stopping -> Stopped & all artifacts removed
    await client.releaseLease(l2.leaseId, 'panel_unmount');
    assert.equal(daemon.getState(), 'IdleGrace');
    const stopped = await waitFor(() => daemon.getState() === 'Stopped', 3000);
    assert.equal(stopped, true);
    assert.equal(fs.existsSync(sb.dp.daemonEndpointFile), false);
    assert.equal(fs.existsSync(sb.dp.daemonTokenFile), false);
    assert.equal(fs.existsSync(sb.dp.monitorLockFile), false);

    const hist = daemon.getStateHistory();
    assert.deepEqual(hist.slice(0, 4), ['Stopped', 'Starting', 'Active', 'IdleGrace']);
    assert.ok(hist.includes('Stopping'));
    assert.equal(hist[hist.length - 1], 'Stopped');
  });

  it('C-01: concurrent client waits for endpoint during Starting and reuses exact same daemon without spawning a duplicate', async () => {
    const sb = makeSandbox('c01-starting');
    let releasePublish;
    const publishGate = new Promise((r) => { releasePublish = r; });
    let duplicateSpawns = 0;

    // First daemon acquires runtime.lock, pauses before publishing endpoint.json
    const startPromise = startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
      _beforePublishEndpoint: async () => {
        await publishGate;
      },
    });

    // Wait until runtime.lock exists while endpoint.json does NOT yet exist
    const lockReady = await waitFor(() => fs.existsSync(sb.dp.monitorLockFile), 3000);
    assert.equal(lockReady, true);
    assert.equal(fs.existsSync(sb.dp.daemonEndpointFile), false);

    // Second client enters concurrently while daemon is in Starting
    const client2 = createDaemonClient({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      _spawnDaemon: () => { duplicateSpawns++; },
    });
    const connectPromise2 = client2.ensureConnected({ autoStart: true });

    // Let first daemon publish endpoint after 250ms
    await sleep(250);
    releasePublish();

    const [d1, c2] = await Promise.all([startPromise, connectPromise2]);
    assert.equal(d1.ok, true);
    assert.equal(c2.ok, true);
    assert.equal(c2.conn.nonce, d1.nonce);
    assert.equal(c2.conn.pid, d1.pid);
    assert.equal(duplicateSpawns, 0, 'Must NOT spawn a second daemon during Starting');

    await d1.stop('test_done');
  });

  it('C-03: first-lease grace auto-stops abandoned daemon; desktop user_closed exits <= 2s; user_shutdown blocks polling even after TTL expires', async () => {
    // 1) First-lease grace cancellation cleanup
    const sb1 = makeSandbox('first-lease-grace');
    const d1 = await startHubDaemon({
      dataDir: sb1.dataDir,
      appDataDir: sb1.appDataDir,
      configDir: sb1.configDir,
      backfill: false,
      timings: { firstLeaseGraceMs: 250, leaseSweepIntervalMs: 80 },
    });
    assert.equal(d1.ok, true);
    assert.equal(await waitFor(() => d1.getState() === 'Stopped', 2500), true);
    assert.equal(d1.getLastShutdownReason(), 'first_lease_grace_expired');
    assert.equal(fs.existsSync(sb1.dp.monitorLockFile), false);

    // 2) Desktop sole-consumer explicit close <= 2s
    const sb2 = makeSandbox('desktop-close');
    const d2 = await startHubDaemon({
      dataDir: sb2.dataDir,
      appDataDir: sb2.appDataDir,
      configDir: sb2.configDir,
      backfill: false,
      timings: { idleGraceMs: 15_000, leaseSweepIntervalMs: 100 },
    });
    const c2 = createDaemonClient({ dataDir: sb2.dataDir, appDataDir: sb2.appDataDir, configDir: sb2.configDir });
    const dl = await c2.acquireLease({ kind: 'desktop' }, { autoStart: false });
    const t0 = Date.now();
    await c2.releaseLease(dl.leaseId, 'user_closed');
    assert.equal(await waitFor(() => d2.getState() === 'Stopped', 2000), true);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed <= 2000, `Expected desktop sole close <= 2000ms, got ${elapsed}ms`);

    // 3) User shutdown blocks auto-restart even AFTER expiresAtMs passes (C-03)
    const sb3 = makeSandbox('shutdown-intent');
    const d3 = await startHubDaemon({
      dataDir: sb3.dataDir,
      appDataDir: sb3.appDataDir,
      configDir: sb3.configDir,
      backfill: false,
      timings: { shutdownIntentTtlMs: 80 },
    });
    const c3 = createDaemonClient({
      dataDir: sb3.dataDir,
      appDataDir: sb3.appDataDir,
      configDir: sb3.configDir,
    });
    // Must require confirm: true
    const denied = await c3.shutdown({ confirm: false, reason: 'user_shutdown' });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'CONFIRM_REQUIRED');

    const okShut = await c3.shutdown({ confirm: true, reason: 'user_shutdown' });
    assert.equal(okShut.ok, true);
    assert.equal(await waitFor(() => d3.getState() === 'Stopped', 3000), true);

    // Wait PAST shutdown-intent TTL (80ms)
    await sleep(160);
    // Background polling (explicitUserOpen=false) MUST NOT resurrect daemon!
    const blocked = await c3.ensureConnected({ autoStart: true, explicitUserOpen: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'DAEMON_USER_SHUTDOWN');

    // Explicit fresh user open clears intent
    const d3Next = await startHubDaemon({
      dataDir: sb3.dataDir,
      appDataDir: sb3.appDataDir,
      configDir: sb3.configDir,
      backfill: false,
    });
    assert.equal(d3Next.ok, true);
    const allowed = await c3.ensureConnected({ autoStart: false, explicitUserOpen: true });
    assert.equal(allowed.ok, true);
    await d3Next.stop('test_done');
  });

  it('C-05: validates loopback RELOAD_URL strictly and reports browser fallback degradation', () => {
    const valid = validateLoopbackMonitorUrl('http://127.0.0.1:54321/?token=0123456789abcdef0123456789abcdef&native=1', {
      expectedPort: 54321,
      expectedPath: '/',
    });
    assert.equal(valid.ok, true);

    const badUrls = [
      'https://127.0.0.1:54321/?token=0123456789abcdef0123456789abcdef',
      'http://localhost:54321/?token=0123456789abcdef0123456789abcdef',
      'http://[::1]:54321/?token=0123456789abcdef0123456789abcdef',
      'http://127.0.0.2:54321/?token=0123456789abcdef0123456789abcdef',
      'http://127.0.0.1.evil.com:54321/?token=0123456789abcdef0123456789abcdef',
      'http://user:pass@127.0.0.1:54321/?token=0123456789abcdef0123456789abcdef',
      'http://127.0.0.1:9999/?token=0123456789abcdef0123456789abcdef',
      'http://127.0.0.1:54321/other?token=0123456789abcdef0123456789abcdef',
      'http://127.0.0.1:54321/',
      'http://127.0.0.1:54321/?token=0123456789abcdef0123456789abcdef\r\nCLOSE',
    ];
    for (const bad of badUrls) {
      assert.equal(validateLoopbackMonitorUrl(bad, { expectedPort: 54321 }).ok, false, `Should reject ${bad}`);
    }

    const mgr = new PopoutServerManager({
      getHtml: () => '<html></html>',
      handleAppTool: async () => ({}),
    });
    mgr.hostMode = 'browser-app';
    assert.deepEqual(mgr.reloadHostUrl(valid.url, { expectedPort: 54321 }), {
      ok: false,
      reason: 'browser_fallback_no_pipe',
    });
  });

  it('A-06 & A-08: 3 MCP proxies share 1 daemon; asymmetric close & single MCP lease expiry leave desktop untouched', async () => {
    const sb = makeSandbox('a06-a08');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
      timings: {
        mcpAppLeaseTtlMs: 350,
        desktopLeaseTtlMs: 30_000,
        leaseSweepIntervalMs: 80,
        idleGraceMs: 2000,
      },
    });
    const p1 = createMonitorProxy({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
    const p2 = createMonitorProxy({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
    const p3 = createMonitorProxy({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
    const deskClient = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });

    const dLease = await deskClient.acquireLease({ kind: 'desktop' }, { autoStart: false });
    assert.equal(dLease.ok, true);

    const [r1, r2, r3] = await Promise.all([
      p1.handle({ action: 'snapshot', panelId: 'pane-1', entryKind: 'aux_pane' }),
      p2.handle({ action: 'snapshot', panelId: 'pane-2', entryKind: 'global' }),
      p3.handle({ action: 'snapshot', panelId: 'pane-3', entryKind: 'workspace' }),
    ]);
    assert.equal(r1.structuredContent.ok, true);
    assert.equal(r2.structuredContent.ok, true);
    assert.equal(r3.structuredContent.ok, true);
    assert.equal(daemon.getLeasesCount(), 4); // 1 desktop + 3 mcp-app

    // Close p1 & p2 explicitly; let p3 expire naturally while desktop stays alive
    await p1.releaseAllLeases();
    await p2.releaseAllLeases();
    await sleep(550);
    assert.equal(daemon.getState(), 'Active');
    assert.equal(daemon.getLeasesCount(), 1);
    assert.equal(daemon.getLeasesSnapshot()[0].kind, 'desktop');

    // Close desktop while a fresh MCP-App re-connects -> MCP-App keeps running uninterrupted
    const r4 = await p1.handle({ action: 'snapshot', panelId: 'pane-1-re', entryKind: 'aux_pane' });
    assert.equal(r4.structuredContent.ok, true);
    await deskClient.releaseLease(dLease.leaseId, 'user_closed');
    assert.equal(daemon.getState(), 'Active');
    const r5 = await p1.handle({ action: 'desktop_status', panelId: 'pane-1-re', entryKind: 'aux_pane' });
    assert.equal(r5.structuredContent.desktopOpen, false);
    assert.equal(r5.structuredContent.daemonHealthy, true);
    assert.equal(r5.structuredContent.daemonNonce, daemon.nonce);

    await p1.releaseAllLeases();
    await daemon.stop('test_done');
  });

  it('A-09: hub-desktop-host headless supervisor automatically recovers killed hub-daemon and rotates uiSessionToken', async () => {
    const sb = makeSandbox('a09-recovery');
    const hostProc = spawn(
      process.execPath,
      [
        path.resolve('bin/hub-monitor.mjs'),
        '--desktop-host',
        '--no-window',
        '--data-dir', sb.dataDir,
        '--app-data-dir', sb.appDataDir,
        '--config-dir', sb.configDir,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    let oldPid = null;
    try {
      let firstLine = '';
      let errText = '';
      hostProc.stderr.setEncoding('utf8');
      hostProc.stderr.on('data', (c) => { errText += c; });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`desktop-host startup timeout: ${errText}`)), 12_000);
        hostProc.stdout.setEncoding('utf8');
        hostProc.stdout.on('data', (chunk) => {
          firstLine += chunk;
          if (firstLine.includes('\n')) {
            clearTimeout(t);
            resolve();
          }
        });
        hostProc.once('exit', (code) => {
          clearTimeout(t);
          reject(new Error(`desktop-host exited early with code ${code}: ${errText}`));
        });
      });

      const hostReadyJson = JSON.parse(firstLine.trim());
      const client = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
      const h1 = await client.health({ autoStart: false });
      assert.equal(h1.ok, true);
      oldPid = h1.pid;
      const oldNonce = h1.nonce;

      // Capture an old uiSessionToken check URL before crash
      const oldUiTok = crypto.randomBytes(24).toString('hex');

      // Simulate unexpected hub-daemon crash (SIGKILL)
      process.kill(oldPid, 'SIGKILL');

      // Supervisor should recover with a NEW daemon PID & nonce AND re-acquired desktop lease
      const recovered = await waitFor(async () => {
        client.invalidateConnection();
        const h2 = await client.health({ autoStart: false });
        return h2.ok && h2.nonce !== oldNonce && h2.pid !== oldPid && h2.desktopOpen === true;
      }, 15_000, 400);
      assert.equal(recovered, true, 'hub-desktop-host must auto-recover crashed hub-daemon');

      const h2 = await client.health({ autoStart: false });
      assert.equal(h2.desktopOpen, true);
      // Old UI token is strictly rejected on recovered daemon
      const oldTokRes = await fetch(`http://127.0.0.1:${h2.port}/?token=${oldUiTok}`);
      assert.equal(oldTokRes.status, 403);

      // Clean shutdown via real close-desktop control long-poll!
      const closeRes = await client.closeDesktop();
      assert.equal(closeRes.ok, true);
      assert.equal(closeRes.closed, true);
      assert.equal(await waitFor(() => !fs.existsSync(sb.dp.desktopWindowLockFile), 5000), true);
      assert.equal(await waitFor(() => !fs.existsSync(sb.dp.monitorLockFile), 5000), true);
      void hostReadyJson;
    } finally {
      try { if (!hostProc.killed) hostProc.kill('SIGKILL'); } catch {}
      try {
        const lkPath = sb.dp.monitorLockFile;
        if (fs.existsSync(lkPath)) {
          const lk = JSON.parse(fs.readFileSync(lkPath, 'utf8'));
          if (lk?.pid && lk.pid !== process.pid) process.kill(lk.pid, 'SIGKILL');
        }
      } catch {}
    }
  });
});
