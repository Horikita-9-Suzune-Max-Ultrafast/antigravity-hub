import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getDataPaths } from '../src/core/paths.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { createMonitorProxy } from '../src/mcp/handlers/monitor-proxy.mjs';
import { handleConfigManage } from '../src/mcp/handlers/config.mjs';
import { updateMonitorPrefsV2Cas, loadMonitorPrefsV2 } from '../src/standalone/monitor-store.mjs';
import { buildProbeMonitorUi } from '../src/ui/build-ui.mjs';

const TEST_ROOT = 'D:\\temp\\hub-r2-test\\r2-1-1-regressions';
const SERVER_SCRIPT = path.resolve('src/mcp/server.mjs');
const createdDirs = [];

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  const pluginDir = path.join(root, 'plugin');
  const tempDir = path.join(root, 'tmp');
  const homeDir = path.join(root, 'home');
  const logsDir = path.join(root, 'logs');
  for (const d of [
    dataDir,
    path.join(appDataDir, 'brain'),
    path.join(appDataDir, 'annotations'),
    configDir,
    pluginDir,
    tempDir,
    homeDir,
    logsDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  createdDirs.push(root);
  return {
    root,
    dataDir,
    appDataDir,
    configDir,
    pluginDir,
    tempDir,
    homeDir,
    auditLogPath: path.join(logsDir, 'language_server.log'),
    dp: getDataPaths({ dataDir }),
  };
}

function makeIsolatedEnv(sb, extra = {}) {
  return {
    ...process.env,
    TEMP: sb.tempDir,
    TMP: sb.tempDir,
    USERPROFILE: sb.homeDir,
    HOME: sb.homeDir,
    APPDATA: path.join(sb.homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(sb.homeDir, 'AppData', 'Local'),
    CONTEXT_CACHE_DATA_DIR: sb.dataDir,
    ANTIGRAVITY_APP_DATA_DIR: sb.appDataDir,
    ANTIGRAVITY_CONFIG_DIR: sb.configDir,
    CONTEXT_CACHE_PLUGIN_DIR: sb.pluginDir,
    ANTIGRAVITY_AUDIT_LOG_PATH: sb.auditLogPath,
    CONTEXT_CACHE_DISABLE_AUTOSTART: '1',
    ...extra,
  };
}

function spawnMcpServer(sb, extraEnv = {}) {
  const child = spawn(process.execPath, ['--no-warnings', SERVER_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: makeIsolatedEnv(sb, extraEnv),
  });
  let buf = '';
  let nextId = 1;
  const pending = new Map();
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && pending.has(msg.id)) {
        const { resolve, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  return {
    pid: child.pid,
    getStderr: () => stderr,
    request(method, params = {}, timeoutMs = 10_000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP RPC timeout for ${method}: ${stderr}`));
        }, timeoutMs);
        pending.set(id, { resolve, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    async close() {
      const exitPromise = new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        const t = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 4000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
      try { child.stdin.end(); } catch {}
      await exitPromise;
    },
  };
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
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1.1 Gate A remediation regressions (P1-01..P1-04, A-01, A-06)', () => {
  it('P1-01 & A-06: 3 real MCP Server stdio processes share 1 daemon; concurrent first requests create 1 lease; clean exit leaves []', async () => {
    const sb = makeSandbox('p1-01-stdio');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
      timings: { idleGraceMs: 15_000, mcpAppLeaseTtlMs: 30_000 },
    });
    const s1 = spawnMcpServer(sb);
    const s2 = spawnMcpServer(sb);
    const s3 = spawnMcpServer(sb);

    try {
      for (const s of [s1, s2, s3]) {
        const init = await s.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
        assert.ok(init.result?.serverInfo?.name);
        s.notify('notifications/initialized');
      }

      const [r1, r2, r3] = await Promise.all([
        s1.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'pane-s1', entryKind: 'aux_pane' } }),
        s2.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'pane-s2', entryKind: 'aux_pane' } }),
        s3.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'pane-s3', entryKind: 'aux_pane' } }),
      ]);
      assert.equal(r1.result.structuredContent.ok, true);
      assert.equal(r2.result.structuredContent.ok, true);
      assert.equal(r3.result.structuredContent.ok, true);
      assert.deepEqual(
        daemon.getLeasesSnapshot().map((l) => l.ownerPid).sort((a, b) => a - b),
        [s1.pid, s2.pid, s3.pid].sort((a, b) => a - b)
      );

      // Close third MCP server -> only s1 & s2 remain
      await s3.close();
      assert.equal(daemon.getLeasesCount(), 2);

      // Concurrent first requests (snapshot + history + analysis + prefs) on SAME brand-new panelId
      const conc = await Promise.all([
        s1.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'pane-conc', entryKind: 'aux_pane' } }),
        s1.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'pane-conc', entryKind: 'aux_pane' } }),
        s1.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'history', panelId: 'pane-conc', entryKind: 'aux_pane' } }),
        s1.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'prefs', panelId: 'pane-conc', entryKind: 'aux_pane', payload: { op: 'get' } } }),
      ]);
      for (const c of conc) {
        assert.equal(c.result.structuredContent.ok, true, JSON.stringify(c.result.structuredContent));
      }
      // Exactly 3 leases total: s1:pane-s1, s2:pane-s2, s1:pane-conc (NO duplicate lease!)
      assert.equal(daemon.getLeasesCount(), 3);

      // Release concurrent panel -> back to 2
      const rel = await s1.request('tools/call', {
        name: 'app_monitor_rpc',
        arguments: { action: 'release', panelId: 'pane-conc', entryKind: 'aux_pane' },
      });
      assert.equal(rel.result.structuredContent.released, true);
      assert.equal(daemon.getLeasesCount(), 2);

      // Close remaining servers -> EXACTLY [] (0 residual leases, without waiting for TTL!)
      await Promise.all([s1.close(), s2.close()]);
      assert.deepEqual(daemon.getLeasesSnapshot(), []);
    } finally {
      await Promise.allSettled([s1.close(), s2.close(), s3.close()]);
      await daemon.stop('test_done');
    }
  });

  it('A-06 cold start: 3 real MCP Server stdio processes cold-start daemon simultaneously and share 1 daemon instance', async () => {
    const sb = makeSandbox('a06-cold-start');
    const s1 = spawnMcpServer(sb);
    const s2 = spawnMcpServer(sb);
    const s3 = spawnMcpServer(sb);
    try {
      for (const s of [s1, s2, s3]) {
        await s.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cold', version: '1.0' } });
        s.notify('notifications/initialized');
      }
      // Simultaneous cold start trigger from 3 independent MCP stdio processes
      const [r1, r2, r3] = await Promise.all([
        s1.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'cold-1', entryKind: 'aux_pane', payload: { explicitUserOpen: true } } }, 15_000),
        s2.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'cold-2', entryKind: 'aux_pane', payload: { explicitUserOpen: true } } }, 15_000),
        s3.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'snapshot', panelId: 'cold-3', entryKind: 'aux_pane', payload: { explicitUserOpen: true } } }, 15_000),
      ]);
      assert.equal(r1.result.structuredContent.ok, true);
      assert.equal(r2.result.structuredContent.ok, true);
      assert.equal(r3.result.structuredContent.ok, true);

      const [st1, st2, st3] = await Promise.all([
        s1.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'desktop_status', panelId: 'cold-1', entryKind: 'aux_pane' } }),
        s2.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'desktop_status', panelId: 'cold-2', entryKind: 'aux_pane' } }),
        s3.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'desktop_status', panelId: 'cold-3', entryKind: 'aux_pane' } }),
      ]);
      const nonces = new Set([
        st1.result.structuredContent.daemonNonce,
        st2.result.structuredContent.daemonNonce,
        st3.result.structuredContent.daemonNonce,
      ]);
      assert.equal(nonces.size, 1, 'All 3 stdio MCP servers must share the exact same daemon nonce');
      assert.equal(st1.result.structuredContent.leasesCount, 3);

      // Graceful shutdown so no background daemon lingers
      const shut = await s1.request('tools/call', {
        name: 'app_monitor_rpc',
        arguments: { action: 'shutdown_daemon', panelId: 'cold-1', entryKind: 'aux_pane', payload: { confirm: true } },
      });
      assert.equal(shut.result.structuredContent.ok, true);
      await waitFor(() => !fs.existsSync(sb.dp.monitorLockFile), 4000);
    } finally {
      await Promise.allSettled([s1.close(), s2.close(), s3.close()]);
      try {
        if (fs.existsSync(sb.dp.monitorLockFile)) {
          const lk = JSON.parse(fs.readFileSync(sb.dp.monitorLockFile, 'utf8'));
          if (lk?.pid && lk.pid !== process.pid) process.kill(lk.pid, 'SIGKILL');
        }
      } catch {}
    }
  });

  it('P1-01 in-flight release & expiry: release during acquire returns late lease; concurrent LEASE_EXPIRED reacquires once', async () => {
    let acquireCalls = 0;
    let releasedIds = [];
    let resolveAcquire;
    const mockClient = {
      acquireLease: async () => {
        acquireCalls++;
        if (acquireCalls === 1) {
          return await new Promise((r) => { resolveAcquire = r; });
        }
        return { ok: true, leaseId: `lease-${acquireCalls}` };
      },
      releaseLease: async (leaseId) => {
        releasedIds.push(leaseId);
        return { ok: true };
      },
      rpc: async (tool, _args, { leaseId }) => {
        if (leaseId === 'lease-2') {
          return { ok: false, code: 'LEASE_EXPIRED', statusCode: 401 };
        }
        return { ok: true, tool, leaseId };
      },
    };
    const proxy = createMonitorProxy({ _daemonClient: mockClient });

    // Start acquire and release BEFORE it resolves
    const snapPromise = proxy.handle({ action: 'snapshot', panelId: 'race-1', entryKind: 'aux_pane' });
    await sleep(10);
    const relPromise = proxy.handle({ action: 'release', panelId: 'race-1', entryKind: 'aux_pane' });
    resolveAcquire({ ok: true, leaseId: 'late-lease-1' });
    const [snapRes, relRes] = await Promise.all([snapPromise, relPromise]);

    assert.equal(snapRes.structuredContent.ok, false);
    assert.equal(snapRes.structuredContent.code, 'PANEL_RELEASED');
    assert.equal(relRes.structuredContent.ok, true);
    assert.deepEqual(releasedIds, ['late-lease-1']);
    assert.equal(proxy.getActivePanelCount(), 0);

    // Remount fresh panel -> gets lease-2; concurrent LEASE_EXPIRED calls trigger ONLY ONE reacquire -> lease-3
    const [exp1, exp2] = await Promise.all([
      proxy.handle({ action: 'snapshot', panelId: 'race-1', entryKind: 'aux_pane' }),
      proxy.handle({ action: 'history', panelId: 'race-1', entryKind: 'aux_pane' }),
    ]);
    assert.equal(exp1.structuredContent.ok, true);
    assert.equal(exp2.structuredContent.ok, true);
    assert.equal(acquireCalls, 3, 'Must acquire only once for initial mount and once for concurrent expiry');
    assert.equal(proxy.getPanelLeasesSnapshot()[0].leaseId, 'lease-3');

    await proxy.releaseAllLeases();
    assert.equal(proxy.getActivePanelCount(), 0);
  });

  it('P1-02: strictly enforces scope & normalized field paths in both directions (MCP-App <-> desktop)', async () => {
    const sb = makeSandbox('p1-02-scope');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
    });
    const mcp = spawnMcpServer(sb);
    const deskClient = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });

    try {
      await mcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      mcp.notify('notifications/initialized');

      const dl = await deskClient.acquireLease({ kind: 'desktop' }, { autoStart: false });
      const uiSess = await deskClient.issueUiSession(dl.leaseId);
      const p0 = await deskClient.rpc('monitor_prefs_manage', { op: 'get' }, { leaseId: dl.leaseId, safeRead: true });
      const revs = p0.fieldRevs;

      // 1) Invalid panelId / entryKind rejected (never silently collapsed to 'default')
      const badPanel = await mcp.request('tools/call', {
        name: 'app_monitor_rpc',
        arguments: { action: 'snapshot', panelId: 'x', entryKind: 'aux_pane' },
      });
      assert.equal(badPanel.result.structuredContent.code, 'INVALID_PANEL_ID');

      // 2) MCP-App attempts to mutate desktop scope directly -> 403 SCOPE_FORBIDDEN
      for (const badPayload of [
        { op: 'update', scope: 'desktop', patch: { followMode: 'pin', pinnedConversationId: 'demo-only' }, baseFieldRevs: { 'desktop.followMode': revs['desktop.followMode'], 'desktop.pinnedConversationId': revs['desktop.pinnedConversationId'] } },
        { op: 'update', scope: 'shared', patch: { 'desktop.pinnedConversationId': 'demo-only' }, baseFieldRevs: { 'desktop.pinnedConversationId': revs['desktop.pinnedConversationId'] } },
        { op: 'update', scope: 'mcpApp', patch: { desktop: { pinnedConversationId: 'demo-only' } }, baseFieldRevs: { 'desktop.pinnedConversationId': revs['desktop.pinnedConversationId'] } },
        { op: 'update', scope: 'desktop_bar', patch: { miniBarWidth: 800, followMode: 'pin' }, baseFieldRevs: { 'desktop.miniBarWidth': revs['desktop.miniBarWidth'], 'desktop.followMode': revs['desktop.followMode'] } },
        { op: 'update', scope: 'shared', patch: { popout: { alwaysOnTop: false } }, baseFieldRevs: { 'desktop.popout': revs['desktop.popout'] } },
        { op: 'update', scope: 'mcpApp', patch: { consumerKind: 'desktop' } },
      ]) {
        const res = await mcp.request('tools/call', {
          name: 'app_monitor_rpc',
          arguments: { action: 'prefs', panelId: 'sec-pane', entryKind: 'aux_pane', payload: badPayload },
        });
        assert.equal(res.result.structuredContent.ok, false);
        assert.ok(
          ['SCOPE_FORBIDDEN', 'SPOOFED_SCOPE_REJECTED'].includes(res.result.structuredContent.code),
          `Expected 403 scope rejection, got ${JSON.stringify(res.result.structuredContent)}`
        );
      }

      // 3) Unknown / mixed field rejected atomically with 400 INVALID_PREFS_FIELD
      const unknown = await mcp.request('tools/call', {
        name: 'app_monitor_rpc',
        arguments: {
          action: 'prefs',
          panelId: 'sec-pane',
          entryKind: 'aux_pane',
          payload: { op: 'update', scope: 'shared', patch: { theme: 'dark', noSuchField: 1 }, baseFieldRevs: { 'shared.theme': revs['shared.theme'] } },
        },
      });
      assert.equal(unknown.result.structuredContent.code, 'INVALID_PREFS_FIELD');

      // Verify desktop prefs & shared theme untouched!
      const pAfterBad = await deskClient.rpc('monitor_prefs_manage', { op: 'get' }, { leaseId: dl.leaseId, safeRead: true });
      assert.equal(pAfterBad.prefs.desktop.pinnedConversationId, null);
      assert.equal(pAfterBad.prefs.desktop.followMode, 'view');
      assert.equal(pAfterBad.prefs.shared.theme, p0.prefs.shared.theme);

      // 4) Allowed MCP-App updates succeed (shared, mcpApp, desktop_bar)
      const okBar = await mcp.request('tools/call', {
        name: 'app_monitor_rpc',
        arguments: {
          action: 'prefs',
          panelId: 'sec-pane',
          entryKind: 'aux_pane',
          payload: { op: 'update', scope: 'desktop_bar', patch: { miniBarWidth: 812 }, baseFieldRevs: { 'desktop.miniBarWidth': revs['desktop.miniBarWidth'] } },
        },
      });
      assert.equal(okBar.result.structuredContent.ok, true);
      assert.equal(okBar.result.structuredContent.prefs.desktop.miniBarWidth, 812);

      // 5) Desktop /api/tool (using { name, arguments }) CANNOT mutate mcpApp scope or spoof consumerKind
      const deskBad1 = await fetch(`http://127.0.0.1:${daemon.port}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cc-token': uiSess.uiSessionToken },
        body: JSON.stringify({
          name: 'monitor_prefs_manage',
          arguments: { action: 'update', scope: 'mcpApp', patch: { pinnedConversationId: 'bad' }, baseFieldRevs: { 'mcpApp.pinnedConversationId': revs['mcpApp.pinnedConversationId'] } },
        }),
      });
      assert.equal(deskBad1.status, 403);

      const deskBad2 = await fetch(`http://127.0.0.1:${daemon.port}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cc-token': uiSess.uiSessionToken },
        body: JSON.stringify({
          name: 'monitor_prefs_manage',
          arguments: { action: 'update', scope: 'desktop', consumerKind: 'mcp-app', patch: { 'mcpApp.pinnedConversationId': 'bad' }, baseFieldRevs: { 'mcpApp.pinnedConversationId': revs['mcpApp.pinnedConversationId'] } },
        }),
      });
      assert.equal(deskBad2.status, 403);

      // 6) Desktop valid update via /api/tool with { name, arguments } + baseFieldRevs succeeds!
      const deskOk = await fetch(`http://127.0.0.1:${daemon.port}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cc-token': uiSess.uiSessionToken },
        body: JSON.stringify({
          name: 'monitor_prefs_manage',
          arguments: { action: 'update', scope: 'desktop', patch: { miniBarWidth: 780 }, baseFieldRevs: { 'desktop.miniBarWidth': okBar.result.structuredContent.fieldRevs['desktop.miniBarWidth'] } },
        }),
      });
      assert.equal(deskOk.status, 200);
      const deskOkJson = await deskOk.json();
      assert.equal(deskOkJson.structuredContent.prefs.desktop.miniBarWidth, 780);

      // 7) Explicit sync_pin_all synchronizes both desktop & mcpApp atomically
      const syncRes = await mcp.request('tools/call', {
        name: 'app_monitor_rpc',
        arguments: {
          action: 'sync_pin_all',
          panelId: 'sec-pane',
          entryKind: 'aux_pane',
          payload: { followMode: 'pin', conversationId: 'conv-sync-99', baseSyncSeq: 0 },
        },
      });
      assert.equal(syncRes.result.structuredContent.ok, true);
      assert.equal(syncRes.result.structuredContent.desktop.pinnedConversationId, 'conv-sync-99');
      assert.equal(syncRes.result.structuredContent.mcpApp.pinnedConversationId, 'conv-sync-99');

      await deskClient.releaseLease(dl.leaseId, 'user_closed');
    } finally {
      await mcp.close();
      await daemon.stop('test_done');
    }
  });

  it('P1-03: rejects missing, partial-missing, invalid, and stale baseFieldRevs atomically', () => {
    const sb = makeSandbox('p1-03-cas');
    const p0 = loadMonitorPrefsV2({ dataDir: sb.dataDir });

    const rMissing = updateMonitorPrefsV2Cas({ scope: 'shared', patch: { contextWarningPct: 88 } }, { dataDir: sb.dataDir, basePrefs: p0 });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.statusCode, 400);
    assert.equal(rMissing.code, 'PREFS_REVISION_REQUIRED');

    const rPartial = updateMonitorPrefsV2Cas(
      { scope: 'shared', patch: { contextWarningPct: 88, theme: 'dark' }, baseFieldRevs: { 'shared.contextWarningPct': 1 } },
      { dataDir: sb.dataDir, basePrefs: p0 }
    );
    assert.equal(rPartial.ok, false);
    assert.equal(rPartial.code, 'PREFS_REVISION_REQUIRED');
    assert.deepEqual(rPartial.missing, ['shared.theme']);

    for (const badRev of [0, -1, 1.5, '1', null, NaN]) {
      const rBad = updateMonitorPrefsV2Cas(
        { scope: 'shared', patch: { theme: 'dark' }, baseFieldRevs: { 'shared.theme': badRev } },
        { dataDir: sb.dataDir, basePrefs: p0 }
      );
      assert.equal(rBad.ok, false);
      assert.equal(rBad.code, 'INVALID_PREFS_REVISION');
    }

    // Valid commit advances rev to 2
    const rOk = updateMonitorPrefsV2Cas(
      { scope: 'shared', patch: { theme: 'dark' }, baseFieldRevs: { 'shared.theme': 1 } },
      { dataDir: sb.dataDir, basePrefs: p0 }
    );
    assert.equal(rOk.ok, true);
    assert.equal(rOk.fieldRevs['shared.theme'], 2);

    // Stale rev -> 409 PREFS_CONFLICT
    const rStale = updateMonitorPrefsV2Cas(
      { scope: 'shared', patch: { theme: 'light' }, baseFieldRevs: { 'shared.theme': 1 } },
      { dataDir: sb.dataDir, basePrefs: rOk.prefs }
    );
    assert.equal(rStale.ok, false);
    assert.equal(rStale.statusCode, 409);
    assert.equal(rStale.code, 'PREFS_CONFLICT');
  });

  it('P1-04: real MCP stdio maintenance/prefs op & action normalization, export_diagnostics, rebuild_cache confirm', async () => {
    const sb = makeSandbox('p1-04-ops');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
    });
    const mcp = spawnMcpServer(sb);
    try {
      await mcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      mcp.notify('notifications/initialized');

      // status via op & action
      const stOp = await mcp.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'maintenance', panelId: 'op-pane', payload: { op: 'status' } } });
      assert.equal(stOp.result.structuredContent.ok, true);
      assert.ok(stOp.result.structuredContent.storeStats);

      const stAct = await mcp.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'maintenance', panelId: 'op-pane', payload: { action: 'status' } } });
      assert.equal(stAct.result.structuredContent.ok, true);
      assert.ok(stAct.result.structuredContent.storeStats);

      // export_diagnostics via op MUST return redacted diagnostics!
      const exp = await mcp.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'maintenance', panelId: 'op-pane', payload: { op: 'export_diagnostics' } } });
      assert.equal(exp.result.structuredContent.ok, true);
      assert.ok(exp.result.structuredContent.diagnostics, 'export_diagnostics must return diagnostics object');
      assert.equal(exp.result.structuredContent.storeStats, undefined);

      // Conflicting op/action rejected
      const conf = await mcp.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'maintenance', panelId: 'op-pane', payload: { op: 'export_diagnostics', action: 'status' } } });
      assert.equal(conf.result.structuredContent.code, 'CONFLICTING_OP_ACTION');

      // Unknown op rejected (never degraded to status)
      const unk = await mcp.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'maintenance', panelId: 'op-pane', payload: { op: 'unknown_magic' } } });
      assert.equal(unk.result.structuredContent.code, 'INVALID_OPERATION');

      // rebuild_cache requires explicit confirm: true
      const noConf = await mcp.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'maintenance', panelId: 'op-pane', payload: { op: 'rebuild_cache' } } });
      assert.equal(noConf.result.structuredContent.code, 'CONFIRM_REQUIRED');

      const withConf = await mcp.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'maintenance', panelId: 'op-pane', payload: { op: 'rebuild_cache', confirm: true } } });
      assert.equal(withConf.result.structuredContent.ok, true);
      assert.equal(withConf.result.structuredContent.rebuilt, true);

      // prefs conflicting op/action rejected
      const pConf = await mcp.request('tools/call', { name: 'app_monitor_rpc', arguments: { action: 'prefs', panelId: 'op-pane', payload: { op: 'get', action: 'update' } } });
      assert.equal(pConf.result.structuredContent.code, 'CONFLICTING_OP_ACTION');
    } finally {
      await mcp.close();
      await daemon.stop('test_done');
    }
  });

  it('A-01 & Rev.1 §15: probe MCP server returns new probe UI; legacy config open_popout/close_popout/restart_plugin route to R2 proxy', async () => {
    const sb = makeSandbox('a01-probe-ui');
    const probeOut = path.join(sb.root, 'probe-monitor.html');
    await buildProbeMonitorUi({ outPath: probeOut });

    const mcp = spawnMcpServer(sb, {
      CONTEXT_CACHE_ENABLE_PROBE_UI: '1',
      CONTEXT_CACHE_PROBE_HTML: probeOut,
    });
    try {
      await mcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '1' } });
      mcp.notify('notifications/initialized');

      const rList = await mcp.request('resources/list');
      assert.equal(rList.result.resources.length, 1);
      assert.equal(rList.result.resources[0].uri, 'ui://context-cache-probe/monitor.html');

      const rRead = await mcp.request('resources/read', { uri: 'ui://context-cache-probe/monitor.html' });
      const html = rRead.result.contents[0].text;
      assert.equal(html.includes('app_monitor_rpc'), true, 'Probe UI must call app_monitor_rpc');
      assert.equal(html.includes('globalLauncherView'), false, 'Probe UI must NOT contain legacy globalLauncherView');

      const tList = await mcp.request('tools/list');
      const openTool = tList.result.tools.find((t) => t.name === 'ctx_open_monitor');
      assert.equal(openTool._meta.ui.resourceUri, 'ui://context-cache-probe/monitor.html');
    } finally {
      await mcp.close();
    }

    // Rev.1 §15: config.mjs routes open_popout / close_popout / restart_plugin through monitorProxy & blocks shared config divergence
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      backfill: false,
    });
    let legacyLaunchCount = 0;
    let proxyOpenCalls = 0;
    let proxyCloseCalls = 0;
    const proxy = createMonitorProxy({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      pluginDir: sb.pluginDir,
      auditLogPath: sb.auditLogPath,
      _launchDesktop: () => {
        proxyOpenCalls++;
        return { pid: 99999 };
      },
    });
    const origHandle = proxy.handle;
    proxy.handle = async (a, m) => {
      if (a?.action === 'close_desktop') {
        proxyCloseCalls++;
        return { structuredContent: { ok: true, closed: true } };
      }
      return origHandle(a, m);
    };
    const fakePopout = {
      getStatus: () => ({ running: false }),
      launchWindow: async () => { legacyLaunchCount++; return { launched: true }; },
      stop: async () => ({ running: false }),
    };

    try {
      const openRes = await handleConfigManage(
        { action: 'open_popout', mode: 'console' },
        { options: { dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir }, popout: fakePopout, monitorProxy: proxy }
      );
      assert.equal(proxyOpenCalls, 1);
      assert.equal(legacyLaunchCount, 0);
      assert.equal(openRes.structuredContent.popoutStatus.managedBy, 'hub-desktop-host');

      const closeRes = await handleConfigManage(
        { action: 'close_popout' },
        { options: { dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir }, popout: fakePopout, monitorProxy: proxy }
      );
      assert.equal(proxyCloseCalls, 1);
      assert.equal(closeRes.structuredContent.popoutStatus.managedBy, 'hub-desktop-host');

      const restartRes = await handleConfigManage(
        { action: 'restart_plugin', relaunchPopout: true },
        { options: { dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir }, popout: fakePopout, monitorProxy: proxy }
      );
      assert.equal(legacyLaunchCount, 0);
      assert.equal(restartRes.structuredContent.managedBy, 'hub-desktop-host');

      // Shared config write while daemon is alive must NOT silently diverge config.json!
      const divRes = await handleConfigManage(
        { action: 'update', patch: { theme: 'dark' } },
        { options: { dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir }, popout: fakePopout, monitorProxy: proxy }
      );
      assert.equal(divRes.isError, true);
      assert.equal(divRes.structuredContent.code, 'USE_MONITOR_PREFS_CAS');
    } finally {
      await proxy.releaseAllLeases();
      await daemon.stop('test_done');
    }
  });
});
