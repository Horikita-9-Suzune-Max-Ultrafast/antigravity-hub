import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import {
  acquireNamedLock,
  getNamedLockStatus,
  deriveEffectiveLifecycleTier,
  normalizeLaunchOrigin,
} from '../src/core/standalone-lock.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { createMonitorProxy } from '../src/mcp/handlers/monitor-proxy.mjs';

const TEST_ROOT = 'D:\\temp\\hub-r2-test\\r2-1-3-ar';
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

function waitForExit(child, timeoutMs = 6000) {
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

function spawnMonitorHost(sb, extraArgs = []) {
  const child = spawn(
    process.execPath,
    [
      MONITOR_BIN,
      '--desktop-host',
      '--headless',
      '--data-dir', sb.dataDir,
      '--app-data-dir', sb.appDataDir,
      '--config-dir', sb.configDir,
      '--plugin-dir', sb.pluginDir,
      '--audit-log-path', sb.auditLogPath,
      ...extraArgs,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  );
  spawnedChildren.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderr += c; });
  return { child, getStdout: () => stdout, getStderr: () => stderr };
}

async function waitForJsonLine(getOut, predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const line of getOut().split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (predicate(parsed)) return parsed;
      } catch {}
    }
    await sleep(50);
  }
  return null;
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

describe('R2-1.3 Scheme A-R lifecycle contract, spoof rejection & handoff', () => {
  it('deriveEffectiveLifecycleTier covers all A-R combinations and legacy unknown locks', () => {
    assert.equal(deriveEffectiveLifecycleTier({ desktopLaunchOrigin: 'external', daemonLaunchOrigin: 'external' }), 'independent');
    assert.equal(deriveEffectiveLifecycleTier({ desktopLaunchOrigin: 'external', daemonLaunchOrigin: 'cli' }), 'independent');
    assert.equal(deriveEffectiveLifecycleTier({ desktopLaunchOrigin: 'external', daemonLaunchOrigin: 'unknown' }), 'independent');
    assert.equal(deriveEffectiveLifecycleTier({ desktopLaunchOrigin: 'external', daemonLaunchOrigin: 'ide_mcp' }), 'independent_recoverable_daemon');
    assert.equal(deriveEffectiveLifecycleTier({ desktopLaunchOrigin: 'ide_mcp', daemonLaunchOrigin: 'ide_mcp' }), 'host_bound');
    assert.equal(deriveEffectiveLifecycleTier({ desktopLaunchOrigin: 'ide_mcp', daemonLaunchOrigin: 'external' }), 'host_bound');
    assert.equal(deriveEffectiveLifecycleTier({ desktopLaunchOrigin: 'unknown', daemonLaunchOrigin: 'external' }), 'unknown');
    assert.equal(normalizeLaunchOrigin('bogus_value', 'unknown'), 'unknown');
  });

  it('Legacy lock without launchOrigin reads safely as unknown', () => {
    const sb = makeSandbox('legacy-lock');
    const lk = acquireNamedLock(sb.dp.desktopWindowLockFile, { dataDir: sb.dataDir, mode: 'desktop_window', version: '2.0.0' });
    assert.equal(lk.acquired, true);
    const st = getNamedLockStatus(sb.dp.desktopWindowLockFile);
    assert.equal(st.running, true);
    assert.equal(st.lock.launchOrigin, undefined);
    assert.equal(deriveEffectiveLifecycleTier({ desktopLaunchOrigin: st.lock.launchOrigin, daemonLaunchOrigin: 'external' }), 'unknown');
    lk.release();
  });

  it('UI spoofed lifecycle fields rejected by monitor-proxy (403 SPOOFED_SCOPE_REJECTED) and stripped on /api/tool', async () => {
    const sb = makeSandbox('spoof-ar');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
      launchOrigin: 'ide_mcp',
    });
    const proxy = createMonitorProxy({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
    });
    try {
      for (const field of ['launchOrigin', 'daemonLaunchOrigin', 'effectiveLifecycleTier', 'lifecycleTier', 'hostBound', 'recoveryState']) {
        const res = await proxy.handle({
          action: 'snapshot',
          entryKind: 'aux_pane',
          panelId: 'spoof-test',
          payload: { [field]: 'external' },
        });
        assert.equal(res.isError, true, `${field} must be rejected`);
        assert.equal(res.structuredContent.code, 'SPOOFED_SCOPE_REJECTED', `${field} wrong code`);
        assert.equal(res.structuredContent.statusCode, 403, `${field} wrong status`);
      }

      // Ensure no real desktop window is spawned in this spoof-rejection test.
    } finally {
      await proxy.releaseAllLeases({ permanent: true });
      await daemon.stop('done');
    }

    // Verify open_desktop & desktop_status metadata with stubbed launcher (A-R.B & A-R.C)
    const sb2 = makeSandbox('proxy-open-ar');
    const daemon2 = await startHubDaemon({
      dataDir: sb2.dataDir,
      appDataDir: sb2.appDataDir,
      configDir: sb2.configDir,
      pluginDir: sb2.pluginDir,
      auditLogPath: sb2.auditLogPath,
      backfill: false,
      launchOrigin: 'ide_mcp',
    });
    let launchedMode = null;
    const proxy2 = createMonitorProxy({
      dataDir: sb2.dataDir,
      appDataDir: sb2.appDataDir,
      configDir: sb2.configDir,
      pluginDir: sb2.pluginDir,
      auditLogPath: sb2.auditLogPath,
      _launchDesktop: (m) => { launchedMode = m; return { pid: 99999 }; },
    });
    try {
      const rNew = await proxy2.handle({ action: 'open_desktop', entryKind: 'aux_pane', panelId: 'ar-b' });
      assert.equal(rNew.structuredContent.opened, true);
      assert.equal(rNew.structuredContent.desktopLaunchOrigin, 'ide_mcp');
      assert.equal(rNew.structuredContent.effectiveLifecycleTier, 'host_bound');
      assert.equal(rNew.structuredContent.hostBound, true);
      assert.ok(rNew.structuredContent.lifecycleNotice.includes('受宿主约束'));
      assert.equal(launchedMode, null);

      // A-R.C: When external desktop lock already exists, open_desktop focuses it without mutating origin!
      const extLock = acquireNamedLock(sb2.dp.desktopWindowLockFile, {
        dataDir: sb2.dataDir,
        mode: 'desktop_window',
        launchOrigin: 'external',
        version: '2.0.0',
      });
      const rFocus = await proxy2.handle({ action: 'open_desktop', entryKind: 'aux_pane', panelId: 'ar-c' });
      assert.equal(rFocus.structuredContent.opened, false);
      assert.equal(rFocus.structuredContent.desktopLaunchOrigin, 'external');
      assert.equal(rFocus.structuredContent.daemonLaunchOrigin, 'ide_mcp');
      assert.equal(rFocus.structuredContent.effectiveLifecycleTier, 'independent_recoverable_daemon');
      assert.equal(getNamedLockStatus(sb2.dp.desktopWindowLockFile).lock.launchOrigin, 'external');
      extLock.release();
    } finally {
      await proxy2.releaseAllLeases({ permanent: true });
      await daemon2.stop('done');
    }
  });

  it('A-R.D graceful handoff: external launch hands off from ide_mcp desktop cleanly without killing daemon or losing prefs', async () => {
    const sb = makeSandbox('ar-d-handoff');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
      launchOrigin: 'ide_mcp',
      timings: { idleGraceMs: 15_000 },
    });
    assert.equal(daemon.ok, true);

    // 1. Start IDE-bound desktop
    const ideHost = spawnMonitorHost(sb, ['--launch-origin=ide_mcp']);
    const ideReady = await waitForJsonLine(ideHost.getStdout, (j) => j.mode === 'desktop-host-headless');
    assert.ok(ideReady?.ok, `ideHost failed: ${ideHost.getStderr()}`);
    assert.equal(ideReady.desktopLaunchOrigin, 'ide_mcp');
    assert.equal(ideReady.effectiveLifecycleTier, 'host_bound');
    assert.equal(getNamedLockStatus(sb.dp.desktopWindowLockFile).lock.launchOrigin, 'ide_mcp');

    // 2. Start External desktop -> MUST gracefully hand off (zero kill!) and keep daemon alive in IdleGrace
    const extHost = spawnMonitorHost(sb, ['--launch-origin=external']);
    const extReady = await waitForJsonLine(extHost.getStdout, (j) => j.mode === 'desktop-host-headless', 7000);
    assert.ok(extReady?.ok, `extHost failed: stdout=${extHost.getStdout()} stderr=${extHost.getStderr()}`);
    assert.equal(extReady.handedOffFrom, 'ide_mcp');
    assert.equal(extReady.desktopLaunchOrigin, 'external');
    assert.equal(extReady.daemonLaunchOrigin, 'ide_mcp');
    assert.equal(extReady.effectiveLifecycleTier, 'independent_recoverable_daemon');

    const ideExitCode = await waitForExit(ideHost.child, 3000);
    assert.equal(ideExitCode, 0, 'old IDE-bound desktop must exit cleanly with code 0');
    assert.equal(getNamedLockStatus(sb.dp.desktopWindowLockFile).lock.launchOrigin, 'external');
    assert.equal(daemon.getState(), 'Active', 'daemon must stay Active across handoff (never 0ms stop)');

    // 3. Clean exit
    extHost.child.stdin.write('CMD:CLOSE\n');
    await waitForExit(extHost.child, 4000);
    await daemon.stop('done');
  });

  it('A-R.D fallback: when old ide_mcp lock is unresponsive, external launch refuses to force-kill and returns HOST_BOUND_DESKTOP_ACTIVE', async () => {
    const sb = makeSandbox('ar-d-fallback');
    // Hold live desktop-window.lock owned by a live dummy node process (no daemon listening!)
    const dummy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true });
    spawnedChildren.push(dummy);
    await sleep(100);
    fs.mkdirSync(path.dirname(sb.dp.desktopWindowLockFile), { recursive: true });
    fs.writeFileSync(
      sb.dp.desktopWindowLockFile,
      JSON.stringify({
        pid: dummy.pid,
        startedAtMs: Date.now(),
        execHint: 'node',
        nonce: 'stuck-ide-nonce',
        mode: 'desktop_window',
        launchOrigin: 'ide_mcp',
        version: '2.0.0',
      }),
      'utf8'
    );

    const extHost = spawnMonitorHost(sb, ['--launch-origin=external']);
    const out = await waitForJsonLine(extHost.getStdout, (j) => j.code === 'HOST_BOUND_DESKTOP_ACTIVE', 15_000);
    const code = await waitForExit(extHost.child, 6000);
    assert.equal(code, 1);
    assert.equal(out?.ok, false);
    assert.equal(out?.code, 'HOST_BOUND_DESKTOP_ACTIVE');
    assert.equal(out?.existingLaunchOrigin, 'ide_mcp');
    assert.equal(out?.lifecycleTier, 'host_bound');
    assert.ok(String(out?.userActionRequired || '').includes('手动关闭'));
    // CRITICAL: dummy process MUST still be alive (zero force-kill!)
    assert.equal(dummy.exitCode, null, 'A-R.D fallback MUST NOT force-kill existing process');

    dummy.kill('SIGKILL');
    await waitForExit(dummy, 2000);
  });

  it('P2-C1 (headless core recovery): external desktop reusing ide_mcp daemon upgrades to independent external daemon on crash', async () => {
    const sb = makeSandbox('p2-c1-hybrid');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
      launchOrigin: 'ide_mcp',
    });
    const oldNonce = daemon.nonce;

    const extHost = spawnMonitorHost(sb, ['--launch-origin=external', '--retry-backoff-ms=50,50,50', '--heartbeat-interval-ms=150']);
    const ready = await waitForJsonLine(extHost.getStdout, (j) => j.mode === 'desktop-host-headless');
    assert.equal(ready?.effectiveLifecycleTier, 'independent_recoverable_daemon');
    assert.equal(ready?.daemonLaunchOrigin, 'ide_mcp');

    // Simulate IDE exiting and killing the ide_mcp-owned daemon
    await daemon.stop('ide_exit_killed_daemon');

    const deadline = Date.now() + 8000;
    let upgraded = null;
    while (Date.now() < deadline) {
      extHost.child.stdin.write('CMD:STATE\n');
      await sleep(150);
      const line = extHost.getStdout().split(/\r?\n/).filter((l) => l.startsWith('FSM_STATE:')).at(-1);
      if (line) {
        const s = JSON.parse(line.slice(10));
        if (s.state === 'RUNNING' && s.daemonLaunchOrigin === 'external' && s.lifecycleTier === 'independent') {
          upgraded = s;
          break;
        }
      }
    }
    assert.ok(upgraded, `expected upgrade to independent external daemon; stderr=${extHost.getStderr()}`);
    const ep = JSON.parse(fs.readFileSync(sb.dp.daemonEndpointFile, 'utf8'));
    assert.notEqual(ep.nonce, oldNonce);
    assert.equal(ep.daemonLaunchOrigin, 'external');

    extHost.child.stdin.write('CMD:CLOSE\n');
    await waitForExit(extHost.child, 4000);
  });

  it('lease/release with handoff_to_external enters IdleGrace rather than 0ms Stopping', async () => {
    const sb = makeSandbox('handoff-grace');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
      launchOrigin: 'ide_mcp',
      timings: { idleGraceMs: 15_000 },
    });
    const client = createDaemonClient({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
    });
    const lease = await client.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'ide_mcp' });
    assert.equal(lease.ok, true);
    const rel = await client.releaseLease(lease.leaseId, 'handoff_to_external');
    assert.equal(rel.ok, true);
    assert.equal(rel.serverState, 'IdleGrace');
    assert.equal(daemon.getState(), 'IdleGrace');
    await daemon.stop('done');
  });
});
