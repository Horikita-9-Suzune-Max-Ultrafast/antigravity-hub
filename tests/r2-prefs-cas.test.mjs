import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDataPaths, getEffectivePathAudit } from '../src/core/paths.mjs';
import { writeProtectedTokenFile, verifyTokenFileAcl } from '../src/standalone/token-acl.mjs';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { createMonitorProxy } from '../src/mcp/handlers/monitor-proxy.mjs';
import { TOOL_DEFINITIONS } from '../src/mcp/tool-definitions.mjs';

const TEST_ROOT = 'D:\\temp\\hub-r2-test\\prefs-security';
const createdDirs = [];

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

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

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('R2-1 A-10 & C-06/C-07 Token ACL, anti-spoofing, prefs CAS, pricing recompute & tool freeze', () => {
  it('daemon.token applies Fail-Closed ACL on Windows/POSIX and aborts cleanly on ACL failure', async () => {
    const sb = makeSandbox('acl-ok');
    const tokFile = path.join(sb.dataDir, 'monitor', 'v2', 'daemon.token');
    const tokVal = crypto.randomBytes(32).toString('hex');
    const res = writeProtectedTokenFile(tokFile, tokVal);
    assert.equal(res.ok, true);
    const verified = verifyTokenFileAcl(tokFile);
    assert.equal(verified.ok, true);

    // Fault-injected ACL failure must abort startup, delete lock & never publish endpoint
    const sbFail = makeSandbox('acl-fail');
    const failed = await startHubDaemon({
      dataDir: sbFail.dataDir,
      appDataDir: sbFail.appDataDir,
      configDir: sbFail.configDir,
      backfill: false,
      _applyAcl: () => ({ ok: false, reason: 'simulated_acl_failure' }),
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'TOKEN_ACL_FAILED');
    assert.equal(fs.existsSync(sbFail.dp.daemonTokenFile), false);
    assert.equal(fs.existsSync(sbFail.dp.daemonEndpointFile), false);
    assert.equal(fs.existsSync(sbFail.dp.monitorLockFile), false);
  });

  it('rejects spoofed leaseId/ownerPid/consumerScope/vaultCapability and blocks uiSessionToken from admin/vault tools', async () => {
    const sb = makeSandbox('anti-spoof');
    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    const client = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
    const proxy = createMonitorProxy({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });

    // 1) Proxy rejects spoofed identity/scope fields
    for (const field of ['leaseId', 'ownerPid', 'consumerScope', 'vaultCapability']) {
      const r = await proxy.handle({ action: 'snapshot', payload: { [field]: 'evil' } });
      assert.equal(r.structuredContent.ok, false);
      assert.equal(r.structuredContent.code, 'SPOOFED_SCOPE_REJECTED');
    }

    // 2) uiSessionToken cannot call /api/daemon/* or app_vault_manage
    const dl = await client.acquireLease({ kind: 'desktop' }, { autoStart: false });
    const uiSess = await client.issueUiSession(dl.leaseId);
    assert.equal(uiSess.ok, true);

    const adminTry = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/health`, {
      headers: { 'x-hub-daemon-token': uiSess.uiSessionToken },
    });
    assert.equal(adminTry.status, 401);

    const vaultTry = await fetch(`http://127.0.0.1:${daemon.port}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cc-token': uiSess.uiSessionToken },
      body: JSON.stringify({ name: 'app_vault_manage', args: { action: 'save', title: 'bad' } }),
    });
    assert.equal(vaultTry.status, 403);

    await client.releaseLease(dl.leaseId, 'user_closed');
    await daemon.stop('test_done');
  });

  it('migrates legacy config.json & R1 prefs.json read-only; fieldRevs CAS merges disjoint & rejects stale; pricing recompute reads 0 transcript bytes', async () => {
    const sb = makeSandbox('prefs-cas-pricing');
    const marker = 'AUDIT_PRIVATE_MARKER_DO_NOT_LEAK_9988';

    // Seed legacy config.json and R1 monitor/prefs.json
    fs.writeFileSync(
      sb.dp.configFile,
      JSON.stringify({ theme: 'dark', language: 'en', contextWarningPct: 82, cnyPerUsd: 7.35 }, null, 2),
      'utf8'
    );
    fs.mkdirSync(sb.dp.monitorDir, { recursive: true });
    fs.writeFileSync(
      sb.dp.monitorPrefsFile,
      JSON.stringify({ followMode: 'view', language: 'en', miniBarWidth: 640 }, null, 2),
      'utf8'
    );
    const cfgHashBefore = sha256(sb.dp.configFile);
    const r1PrefsHashBefore = sha256(sb.dp.monitorPrefsFile);

    // Seed one conversation containing sensitive text marker (must be redacted from sqlite/prefs!)
    const logDir = path.join(sb.appDataDir, 'brain', 'conv-price', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, 'transcript.jsonl');
    fs.writeFileSync(
      logPath,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date().toISOString(),
        model: 'unconfigured-test-model',
        content: marker,
        usage: { input_tokens: 100_000, cache_read_tokens: 50_000, output_tokens: 10_000 },
      }) + '\n',
      'utf8'
    );

    const daemon = await startHubDaemon({
      dataDir: sb.dataDir,
      appDataDir: sb.appDataDir,
      configDir: sb.configDir,
      backfill: false,
    });
    const client = createDaemonClient({ dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir });
    const dl = await client.acquireLease({ kind: 'desktop' }, { autoStart: false });

    // Confirm legacy files migrated & originals untouched
    const p0 = await client.rpc('monitor_prefs_manage', { op: 'get' }, { leaseId: dl.leaseId, safeRead: true });
    assert.equal(p0.prefs.shared.theme, 'dark');
    assert.equal(p0.prefs.shared.language, 'en-US'); // normalized from 'en'
    assert.equal(p0.prefs.shared.contextWarningPct, 82);
    assert.equal(p0.prefs.desktop.miniBarWidth, 640);
    assert.equal(sha256(sb.dp.configFile), cfgHashBefore);
    assert.equal(sha256(sb.dp.monitorPrefsFile), r1PrefsHashBefore);

    // Disjoint concurrent CAS merges cleanly
    const u1 = await client.rpc(
      'monitor_prefs_manage',
      { op: 'update', scope: 'shared', patch: { theme: 'auto' }, baseFieldRevs: { 'shared.theme': p0.fieldRevs['shared.theme'] } },
      { leaseId: dl.leaseId }
    );
    const u2 = await client.rpc(
      'monitor_prefs_manage',
      { op: 'update', scope: 'shared', patch: { contextWarningPct: 70 }, baseFieldRevs: { 'shared.contextWarningPct': p0.fieldRevs['shared.contextWarningPct'] } },
      { leaseId: dl.leaseId }
    );
    assert.equal(u1.ok, true);
    assert.equal(u2.ok, true);
    assert.equal(u2.prefs.shared.theme, 'auto');
    assert.equal(u2.prefs.shared.contextWarningPct, 70);

    // Stale CAS on same field returns 409 PREFS_CONFLICT
    const stale = await client.rpc(
      'monitor_prefs_manage',
      { op: 'update', scope: 'shared', patch: { theme: 'light' }, baseFieldRevs: { 'shared.theme': p0.fieldRevs['shared.theme'] } },
      { leaseId: dl.leaseId }
    );
    assert.equal(stale.ok, false);
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.code, 'PREFS_CONFLICT');

    // Sync conversation once, then update pricing -> MUST recompute with 0 transcript read bytes!
    const snap = await client.rpc('monitor_get_snapshot', { conversationId: 'conv-price' }, { leaseId: dl.leaseId });
    assert.equal(snap.current.pricingStatus, 'unconfigured');

    // Remove transcript file temporarily? No — check lastPricingRecomputeMetrics.transcriptReadBytes === 0 AND verify cost changes!
    const priceUpd = await client.rpc(
      'monitor_prefs_manage',
      {
        op: 'update',
        scope: 'shared',
        patch: { pricing: { 'unconfigured-test-model': { inputPer1M: 2, cacheReadPer1M: 0.5, outputPer1M: 10 } } },
        baseFieldRevs: { 'shared.pricing': u2.fieldRevs['shared.pricing'] },
      },
      { leaseId: dl.leaseId }
    );
    assert.equal(priceUpd.ok, true);
    assert.equal(priceUpd.pricingChanged, true);

    const h = await client.health();
    assert.equal(h.lastPricingRecomputeMetrics.transcriptReadBytes, 0);

    const analysis = await client.rpc('monitor_get_analysis', { conversationId: 'conv-price' }, { leaseId: dl.leaseId });
    assert.equal(analysis.pricingStatus, 'priced');
    // (100k*2 + 50k*0.5 + 10k*10)/1e6 = 0.2 + 0.025 + 0.1 = 0.325 USD
    assert.equal(analysis.totalCostUsd, 0.325);

    // Privacy check: AUDIT_PRIVATE_MARKER must be 0 hits in v2 sqlite & prefs
    const prefsText = fs.readFileSync(sb.dp.monitorV2PrefsFile, 'utf8');
    const dbBytes = fs.readFileSync(sb.dp.monitorV2DbFile);
    assert.equal(prefsText.includes(marker), false);
    assert.equal(dbBytes.includes(Buffer.from(marker)), false);

    await client.releaseLease(dl.leaseId, 'user_closed');
    await daemon.stop('test_done');
  });

  it('C-06 path audit isolates all roots; §12.1 freezes exact 5 model-visible tools within byte budgets', () => {
    const audit = getEffectivePathAudit({
      dataDir: 'D:\\temp\\hub-r2-test\\iso\\data',
      appDataDir: 'D:\\temp\\hub-r2-test\\iso\\appdata',
      configDir: 'D:\\temp\\hub-r2-test\\iso\\config',
      pluginDir: 'D:\\temp\\hub-r2-test\\iso\\plugin',
      auditLogPath: 'D:\\temp\\hub-r2-test\\iso\\logs\\language_server.log',
    });
    assert.equal(audit.isolatedFromHome, true);
    assert.deepEqual(audit.inUserHome, []);

    const mv = TOOL_DEFINITIONS.filter((t) => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes('model'));
    assert.deepEqual(
      mv.map((t) => t.name),
      ['ctx_open_monitor', 'ctx_brief', 'ctx_save', 'ctx_search', 'ctx_doctor']
    );
    assert.ok(Buffer.byteLength(JSON.stringify(mv)) <= 3100);
    assert.equal(TOOL_DEFINITIONS.length, 18);
    assert.ok(Buffer.byteLength(JSON.stringify(TOOL_DEFINITIONS)) <= 13200);
  });
});
