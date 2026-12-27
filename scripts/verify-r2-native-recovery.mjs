#!/usr/bin/env node
/**
 * Real Windows native WebView2 verification for hub-desktop-host (C-05 / A-09):
 *  - Launches REAL hub-desktop-host + REAL hub-daemon + REAL compiled floating-host.exe
 *  - Verifies bidirectional stdin/stdout pipe (READY, RELOAD_URL on daemon crash, CLOSE on closeDesktop)
 *  - Kills hub-daemon unexpectedly while native window is open (no IDE involved!)
 *  - Verifies supervisor recovers daemon, rotates uiSessionToken, keeps SAME native window PID alive!
 *  - Sends closeDesktop() via daemon control long-poll -> verifies clean exit, zero lingering locks/processes!
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';

const EVIDENCE_DIR = 'D:\\temp\\hub-r2-test\\evidence';
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs = 15_000, stepMs = 350) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

async function main() {
  const root = `D:\\temp\\hub-r2-test\\native-c05-${Date.now()}`;
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'annotations'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const dp = getDataPaths({ dataDir });

  // Build fresh monitor.html if absent
  const monitorHtml = path.resolve('dist/monitor.html');
  if (!fs.existsSync(monitorHtml)) {
    throw new Error('dist/monitor.html missing');
  }

  const hostProc = spawn(
    process.execPath,
    [
      path.resolve('bin/hub-monitor.mjs'),
      '--desktop-host',
      '--mode=console',
      '--data-dir', dataDir,
      '--app-data-dir', appDataDir,
      '--config-dir', configDir,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
    }
  );
  let hostStdout = '';
  let hostStderr = '';
  hostProc.stdout.setEncoding('utf8');
  hostProc.stdout.on('data', (c) => { hostStdout += c; });
  hostProc.stderr.setEncoding('utf8');
  hostProc.stderr.on('data', (c) => { hostStderr += c; });

  const parseProbes = () => hostStdout
    .split(/\r?\n/)
    .filter((l) => l.startsWith('SESSION_PROBE:'))
    .map((l) => { try { return JSON.parse(l.slice(14)); } catch { return null; } })
    .filter(Boolean);

  const client = createDaemonClient({ dataDir, appDataDir, configDir });
  const result = {
    generatedAt: new Date().toISOString(),
    ok: false,
    stages: {},
  };

  try {
    // 1. Wait for desktop-window.lock with hostPid (real compiled floating-host.exe READY!)
    const launched = await waitFor(() => {
      const dl = readJson(dp.desktopWindowLockFile);
      return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid);
    }, 15_000, 300);
    if (!launched) throw new Error(`Native host did not reach READY: ${hostStderr}`);

    const dl1 = readJson(dp.desktopWindowLockFile);
    const h1 = await client.health({ autoStart: false });
    if (!h1.ok) throw new Error('Initial daemon health failed');
    await waitFor(() => parseProbes().some((p) => p.phase === 'initial'), 5000, 100);
    const initProbe = parseProbes().find((p) => p.phase === 'initial') || null;
    result.stages.initial = {
      ok: Boolean(initProbe && initProbe.httpStatus === 200),
      desktopHostPid: dl1.pid,
      nativeWindowPid: dl1.hostPid,
      daemonPid: h1.pid,
      daemonNonce: h1.nonce,
      daemonPort: h1.port,
      desktopOpen: h1.desktopOpen,
      preRecoveryTokenHash12: initProbe?.tokenHash12 || null,
      preRecoveryTokenHttpStatus: initProbe?.httpStatus ?? 0,
    };

    // 2. Kill hub-daemon unexpectedly while native window stays open (no IDE involved!)
    const oldDaemonPid = h1.pid;
    const oldNonce = h1.nonce;
    process.kill(oldDaemonPid, 'SIGKILL');

    const recovered = await waitFor(async () => {
      client.invalidateConnection();
      const h2 = await client.health({ autoStart: false });
      return h2.ok && h2.pid !== oldDaemonPid && h2.nonce !== oldNonce && h2.desktopOpen === true && parseProbes().some((p) => p.phase === 'recovered') && parseProbes().some((p) => p.phase === 'reloaded');
    }, 18_000, 400);
    if (!recovered) throw new Error(`Daemon did not recover: stdout=${hostStdout} stderr=${hostStderr}`);

    const h2 = await client.health({ autoStart: false });
    const dl2 = readJson(dp.desktopWindowLockFile);
    const recProbe = parseProbes().filter((p) => p.phase === 'recovered').at(-1) || null;
    const reloadProbe = parseProbes().filter((p) => p.phase === 'reloaded').at(-1) || null;
    result.stages.crashRecovery = {
      ok: Boolean(
        h2.pid !== oldDaemonPid &&
        h2.nonce !== oldNonce &&
        dl2?.hostPid === dl1.hostPid &&
        isPidAlive(dl1.hostPid) &&
        recProbe?.tokensDistinct === true &&
        recProbe?.oldTokenStatus === 403 &&
        recProbe?.newTokenStatus === 200 &&
        reloadProbe?.reloadCount >= 1
      ),
      oldDaemonPid,
      newDaemonPid: h2.pid,
      oldNonce,
      newNonce: h2.nonce,
      sameNativeWindowPidKept: dl2?.hostPid === dl1.hostPid,
      nativeWindowStillAlive: isPidAlive(dl1.hostPid),
      oldTokenHash12: recProbe?.oldTokenHash12 || null,
      newTokenHash12: recProbe?.newTokenHash12 || null,
      tokensDistinct: Boolean(recProbe?.tokensDistinct),
      oldTokenRejectedStatus: recProbe?.oldTokenStatus ?? 0,
      newTokenAcceptedStatus: recProbe?.newTokenStatus ?? 0,
      reloadAppliedCount: reloadProbe?.reloadCount ?? 0,
    };

    // 3. Close native window via daemon close-desktop control long-poll -> stdin CLOSE -> CLOSED!
    const closeRes = await client.closeDesktop();
    const cleanExit = await waitFor(
      () => !fs.existsSync(dp.desktopWindowLockFile) && !fs.existsSync(dp.monitorLockFile) && !isPidAlive(dl1.hostPid) && !isPidAlive(dl1.pid),
      8_000,
      250
    );
    result.stages.cleanCloseViaControlPipe = {
      ok: Boolean(closeRes.ok && closeRes.closed && cleanExit),
      closeRes,
      desktopLockGone: !fs.existsSync(dp.desktopWindowLockFile),
      runtimeLockGone: !fs.existsSync(dp.monitorLockFile),
      nativeWindowExited: !isPidAlive(dl1.hostPid),
      desktopHostExited: !isPidAlive(dl1.pid),
    };

    result.ok = Boolean(
      result.stages.initial.ok &&
      result.stages.crashRecovery.ok &&
      result.stages.cleanCloseViaControlPipe.ok
    );
  } catch (err) {
    result.error = err?.message || String(err);
    result.hostStderr = hostStderr;
  } finally {
    try { if (!hostProc.killed) hostProc.kill('SIGKILL'); } catch {}
    try {
      const dl = readJson(dp.desktopWindowLockFile);
      if (dl?.hostPid && isPidAlive(dl.hostPid)) process.kill(dl.hostPid, 'SIGKILL');
      const rl = readJson(dp.monitorLockFile);
      if (rl?.pid && isPidAlive(rl.pid)) process.kill(rl.pid, 'SIGKILL');
    } catch {}
    await sleep(300);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }

  const outPath = path.join(EVIDENCE_DIR, 'native-c05-desktop-recovery.json');
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

main();
