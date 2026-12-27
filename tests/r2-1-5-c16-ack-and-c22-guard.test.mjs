import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { createMonitorProxy } from '../src/mcp/handlers/monitor-proxy.mjs';
import { safeKillVerifiedPid } from '../scripts/lib/safe-process-guard.mjs';

const SCRATCH_ROOT = path.join('D:\\temp\\hub-r2-test', `r2-1.5-ack-c22-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`);
const sandboxes = [];

function makeSandbox(name) {
  const root = path.join(SCRATCH_ROOT, name);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  const pluginDir = path.join(root, 'plugin');
  const auditLogPath = path.join(root, 'logs', 'ls.log');
  for (const d of [dataDir, path.join(appDataDir, 'brain'), path.join(appDataDir, 'annotations'), configDir, pluginDir, path.dirname(auditLogPath)]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(auditLogPath, '', 'utf8');
  sandboxes.push(root);
  return { dataDir, appDataDir, configDir, pluginDir, auditLogPath };
}

after(() => {
  for (const r of sandboxes) {
    try { fs.rmSync(r, { recursive: true, force: true }); } catch {}
  }
  try { fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true }); } catch {}
});

describe('R2-1.5 C-16: stateDrained & windowExited ACK IPC integration', () => {
  it('1. Codex repro A: ACK {closed:true, stateDrained:false} MUST return ok:false, STATE_DRAIN_FAILED, 409 and preserve stateDrained/windowExited', async () => {
    const sb = makeSandbox('repro-a');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { closeDesktopTimeoutMs: 3000 } });
    const desk = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
    const caller = createDaemonClient({ ...sb, launchOrigin: 'external' });
    const proxy = createMonitorProxy({ ...sb });
    try {
      const lease = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'ide_mcp' });
      assert.equal(lease.ok, true);

      const waitP = desk.waitDesktopControl(lease.leaseId, 3000);
      const closeP = caller.closeDesktop({ reason: 'handoff_to_external', timeoutMs: 3000 });
      const cmdRes = await waitP;
      assert.equal(cmdRes.command?.command, 'close_desktop');

      const ackRes = await desk.ackDesktopControl(cmdRes.command.id, {
        closed: true,
        windowExited: true,
        stateDrained: false,
        handoffComplete: false,
        reason: 'handoff_to_external',
        drainError: { code: 'POPOUT_STATE_DRAIN_INCOMPLETE', timedOut: true, pendingKeys: ['position'] },
      });
      assert.equal(ackRes.ok, true);

      const closeRes = await closeP;
      assert.equal(closeRes.ok, false, 'stateDrained:false must NOT return ok:true');
      assert.equal(closeRes.statusCode, 409);
      assert.equal(closeRes.code, 'STATE_DRAIN_FAILED');
      assert.equal(closeRes.closed, true);
      assert.equal(closeRes.windowExited, true);
      assert.equal(closeRes.stateDrained, false);
      assert.equal(closeRes.handoffComplete, false);
      assert.equal(closeRes.drainError?.code, 'POPOUT_STATE_DRAIN_INCOMPLETE');

      // Also verify MCP proxy preserves all fields & error code!
      const waitP2 = desk.waitDesktopControl(lease.leaseId, 3000);
      const proxyCloseP = proxy.handle({ action: 'close_desktop', entryKind: 'aux_pane', panelId: 'ack-test' });
      const cmdRes2 = await waitP2;
      await desk.ackDesktopControl(cmdRes2.command.id, { closed: true, windowExited: true, stateDrained: false, reason: 'user_closed' });
      const pRes = await proxyCloseP;
      assert.equal(pRes.isError, true);
      assert.equal(pRes.structuredContent.code, 'STATE_DRAIN_FAILED');
      assert.equal(pRes.structuredContent.closed, true);
      assert.equal(pRes.structuredContent.windowExited, true);
      assert.equal(pRes.structuredContent.stateDrained, false);
      assert.equal(pRes.structuredContent.handoffComplete, false);
    } finally {
      await proxy.releaseAllLeases({ permanent: true });
      await daemon.stop('done');
    }
  });

  it('2. Codex repro B: ACK {closed:false, stateDrained:false} MUST return ok:false, CLOSE_INCOMPLETE, 409 and preserve stateDrained/windowExited', async () => {
    const sb = makeSandbox('repro-b');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { closeDesktopTimeoutMs: 3000 } });
    const desk = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
    const caller = createDaemonClient({ ...sb, launchOrigin: 'external' });
    try {
      const lease = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'ide_mcp' });
      const waitP = desk.waitDesktopControl(lease.leaseId, 3000);
      const closeP = caller.closeDesktop({ reason: 'handoff_to_external', timeoutMs: 3000 });
      const cmdRes = await waitP;

      await desk.ackDesktopControl(cmdRes.command.id, {
        closed: false,
        stateDrained: false,
        reason: 'window_close_timeout',
      });

      const closeRes = await closeP;
      assert.equal(closeRes.ok, false, 'closed:false,stateDrained:false must NOT return ok:true');
      assert.equal(closeRes.statusCode, 409);
      assert.equal(closeRes.code, 'CLOSE_INCOMPLETE');
      assert.equal(closeRes.closed, false);
      assert.equal(closeRes.windowExited, false);
      assert.equal(closeRes.stateDrained, false);
      assert.equal(closeRes.handoffComplete, false);
    } finally {
      await daemon.stop('done');
    }
  });

  it('3. Full success ACK {closed:true, windowExited:true, stateDrained:true} returns ok:true, 200, handoffComplete:true', async () => {
    const sb = makeSandbox('repro-ok');
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { closeDesktopTimeoutMs: 3000 } });
    const desk = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
    const caller = createDaemonClient({ ...sb, launchOrigin: 'external' });
    try {
      const lease = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'ide_mcp' });
      const waitP = desk.waitDesktopControl(lease.leaseId, 3000);
      const closeP = caller.closeDesktop({ reason: 'handoff_to_external', timeoutMs: 3000 });
      const cmdRes = await waitP;

      await desk.ackDesktopControl(cmdRes.command.id, {
        closed: true,
        windowExited: true,
        stateDrained: true,
        handoffComplete: true,
        reason: 'handoff_to_external',
      });

      const closeRes = await closeP;
      assert.equal(closeRes.ok, true);
      assert.equal(closeRes.statusCode, 200);
      assert.equal(closeRes.closed, true);
      assert.equal(closeRes.windowExited, true);
      assert.equal(closeRes.stateDrained, true);
      assert.equal(closeRes.handoffComplete, true);
    } finally {
      await daemon.stop('done');
    }
  });
});

describe('R2-1.5 C-22: fail-closed verified process kill guard', () => {
  it('refuses kill when expectedCreationTimeMs is missing/null, identity lookup fails, or identity mismatches', () => {
    const killed = [];
    const uncleaned = [];
    const killFn = (pid) => { killed.push(pid); };

    // Missing expectedCreationTimeMs
    const r1 = safeKillVerifiedPid(12345, { creationTimeMs: null }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ alive: true, creationTimeMs: 1000, execName: 'node' }),
      killFn,
      uncleaned,
      label: 'missing-ctime',
    });
    assert.equal(r1.killed, false);
    assert.equal(r1.reason, 'missing_expected_creation_time');

    // Current identity query fails (creationTimeMs: null)
    const r2 = safeKillVerifiedPid(12345, { creationTimeMs: 1000, execName: 'node', parentPid: 999 }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ alive: true, creationTimeMs: null, execName: null, parentPid: 999 }),
      killFn,
      uncleaned,
      label: 'query-failed',
    });
    assert.equal(r2.killed, false);
    assert.equal(r2.reason, 'current_identity_unavailable');

    // Creation time mismatch (PID reused!)
    const r3 = safeKillVerifiedPid(12345, { creationTimeMs: 1000, execName: 'node', parentPid: 999 }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ alive: true, creationTimeMs: 99_999, execName: 'node', parentPid: 999 }),
      killFn,
      uncleaned,
      label: 'ctime-mismatch',
    });
    assert.equal(r3.killed, false);
    assert.equal(r3.reason, 'creation_time_mismatch');

    // Executable name mismatch
    const r4 = safeKillVerifiedPid(12345, { creationTimeMs: 1000, execName: 'node', parentPid: 999 }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ alive: true, creationTimeMs: 1000, execName: 'antigravity', parentPid: 999 }),
      killFn,
      uncleaned,
      label: 'exec-mismatch',
    });
    assert.equal(r4.killed, false);
    assert.equal(r4.reason, 'exec_name_mismatch');

    assert.equal(killed.length, 0, 'MUST NOT invoke killFn for any unverified/mismatched PID');
    assert.equal(uncleaned.length, 4, 'must record all 4 uncleaned processes');

    // Valid exact match succeeds (must include strong ownership constraint under C-22 strict mode)
    const r5 = safeKillVerifiedPid(12345, { creationTimeMs: 1000, execName: 'node.exe', parentPid: 999 }, {
      isAliveFn: () => true,
      queryIdentityFn: () => ({ alive: true, creationTimeMs: 1200, execName: 'node', parentPid: 999 }),
      killFn,
      uncleaned,
      label: 'verified-match',
    });
    assert.equal(r5.killed, true);
    assert.deepEqual(killed, [12345]);
  });
});
