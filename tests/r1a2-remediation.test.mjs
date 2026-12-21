import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { redactSensitiveText, sanitizeDisplayTitle } from '../src/core/redact.mjs';
import { getDataPaths } from '../src/core/paths.mjs';
import { PRIVACY_SCHEMA_REV } from '../src/standalone/monitor-store.mjs';
import { createMonitorService } from '../src/standalone/monitor-service.mjs';
import { createStandaloneToolHandler, STANDALONE_OFFLINE_CSP } from '../src/standalone/http-api.mjs';
import { PopoutServerManager } from '../src/core/popout-server.mjs';
import { analyzeGrowthBatch } from '../src/standalone/growth-analyzer.mjs';
import { evaluateCacheDiagnostics } from '../src/core/telemetry/sync-engine.mjs';
import { queryVaultReadonly } from '../src/standalone/vault-readonly.mjs';
import {
  acquireSingleInstanceLock,
  getRuntimeWindowLockStatus,
} from '../src/core/standalone-lock.mjs';
import {
  handleConfigManage,
  hasLegacyWindowLock,
  releaseLegacyWindowLock,
} from '../src/mcp/handlers/config.mjs';
import { maybeAutoLaunchPopoutOnStartup, createMcpDispatcher } from '../src/mcp/server.mjs';

function makeTempRoot(prefix) {
  const base = fs.existsSync('D:\\temp') ? 'D:\\temp' : os.tmpdir();
  const dir = path.join(base, `${prefix}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeTranscript(appDir, convId, lines) {
  const logDir = path.join(appDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const tPath = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(tPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return tPath;
}

function scanBytes(filePath, markers) {
  if (!fs.existsSync(filePath)) return [];
  const buf = fs.readFileSync(filePath);
  const hits = [];
  for (const m of markers) {
    if (m && buf.includes(m)) hits.push(m);
  }
  return hits;
}

function scanText(val, markers) {
  const str = typeof val === 'string' ? val : JSON.stringify(val ?? '');
  return markers.filter((m) => m && str.includes(m));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('R1-A.2 P1-01: redactSensitiveText handles spaced Windows/UNC/POSIX/file URI paths (quoted, unquoted, Chinese, consecutive spaces) while preserving natural prose', () => {
  const mid = `Dir${crypto.randomBytes(4).toString('hex')}`;
  const tail = `File${crypto.randomBytes(4).toString('hex')}`;
  const host = `Srv${crypto.randomBytes(3).toString('hex')}`;

  const cases = [
    `Review C:/Users/QA Team/${mid}/${tail}.txt`,
    `Review C:/Users/QA  Team/中文  目录/${mid}/${tail} notes.txt`,
    `Review C:\\Users\\QA Team\\${mid}\\${tail}.txt`,
    `Review "C:/Users/QA Team/${mid}/${tail}.txt" done`,
    `Review 'C:\\Users\\QA  Team\\${mid}\\${tail}.txt' done`,
    `Review \`C:/Users/QA Team/${mid}/${tail}.txt\` done`,
    `Check \\\\${host}\\share\\QA Team\\${mid}\\${tail}.txt`,
    `Check //${host}/share/QA Team/${mid}/${tail}.txt`,
    `Open file:///C:/Users/QA Team/${mid}/${tail}.txt`,
    `Open file:///C:/Users/QA%20Team/${mid}/${tail}.txt`,
    `Inspect /srv/QA  Team/${mid}/${tail}.txt`,
    `Inspect "/custom-root/QA Team/${mid}/${tail} notes.txt"`,
    `Inspect /custom-root/QA Team/${mid}/${tail}.txt`,
    `检查 C:/Users/测试  团队/${mid}/最终 ${tail}.txt，确认状态`,
    `检查 /Users/Alice  Smith/${mid}/${tail} folder`,
  ];

  for (const input of cases) {
    const out = redactSensitiveText(input);
    assert.equal(out.includes(mid), false, `middle marker leaked for: ${input} -> ${out}`);
    assert.equal(out.includes(tail), false, `tail marker leaked for: ${input} -> ${out}`);
    assert.equal(out.includes('[REDACTED_PATH]'), true, `expected [REDACTED_PATH] for: ${input} -> ${out}`);
  }

  // Natural language titles must remain intact
  const natural = [
    '修复侧边栏 UI / UX 对齐问题',
    '优化首屏加载速度',
    'Review API latency chart',
    'Read/write throughput summary',
    'Refactor theme tokens and shadows',
  ];
  for (const title of natural) {
    assert.equal(sanitizeDisplayTitle(title, 80), title);
  }
});

test('R1-A.2 P1-01: polluted privacy_schema_rev=3 DB is purged on v4 open and zero spaced-path markers leak across DB/WAL/snapshot/history/analysis/RPC/export', async () => {
  const root = makeTempRoot('r1a2-priv');
  const dataDir = path.join(root, 'data');
  const appDir = path.join(root, 'app');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });

  const midDir = `Case${crypto.randomBytes(5).toString('hex')}`;
  const tailFile = `Note${crypto.randomBytes(5).toString('hex')}`;
  const spacedWinFwd = `C:/Users/QA  Team/${midDir}/${tailFile}.txt`;
  const spacedWinBack = `C:\\Users\\测试  团队\\${midDir}\\${tailFile} doc.txt`;
  const spacedPosix = `/srv/QA Team/${midDir}/${tailFile}.md`;
  const spacedFileUri = `file:///C:/Users/QA Team/${midDir}/${tailFile}.log`;
  const markers = [midDir, tailFile];

  try {
    // Seed a polluted v3 derived cache DB (privacy_schema_rev = 3)
    const { monitorDir, monitorDbFile } = getDataPaths({ dataDir });
    fs.mkdirSync(monitorDir, { recursive: true });
    const v3 = new DatabaseSync(monitorDbFile);
    v3.exec('PRAGMA journal_mode = WAL;');
    v3.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT);');
    v3.exec("INSERT INTO schema_meta(key, value) VALUES ('schema_version', '2');");
    v3.exec("INSERT INTO schema_meta(key, value) VALUES ('privacy_schema_rev', '3');");
    v3.exec('CREATE TABLE sessions (conversation_id TEXT PRIMARY KEY, title TEXT);');
    v3.exec(`INSERT INTO sessions VALUES ('polluted-v3', 'Review [REDACTED_PATH] Team/${midDir}/${tailFile}.txt');`);
    v3.close();

    // Seed live conversation + annotation with spaced paths
    const convId = 'r1a2-spaced-conv';
    const annDir = path.join(appDir, 'annotations');
    fs.mkdirSync(annDir, { recursive: true });
    fs.writeFileSync(path.join(annDir, `${convId}.pbtxt`), `title: "Review ${spacedWinFwd}"\n`, 'utf8');
    writeTranscript(appDir, convId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-helium',
        created_at: '2026-12-21T10:00:00Z',
        input_tokens: 120,
        cache_read_tokens: 60,
        output_tokens: 30,
        tool_calls: [
          { name: 'update_steps', args: { steps: [{ title: `检查 ${spacedWinBack} 完成`, status: 'in_progress' }] } },
          { name: 'update_focus', args: { focus: `Opening ${spacedFileUri}` } },
        ],
      },
      { step_index: 2, type: 'TOOL_RESULT', source: 'file', content: `loaded ${spacedPosix}` },
    ]);

    const svc = createMonitorService({
      dataDir,
      appDataDir: appDir,
      growthAnalyzer: analyzeGrowthBatch,
      vaultReadonlyFn: queryVaultReadonly,
      cacheDiagnosticsFn: evaluateCacheDiagnostics,
    });
    const popMgr = new PopoutServerManager({
      getHtml: () => '<html></html>',
      handleAppTool: createStandaloneToolHandler(svc),
      dataDir,
      cspHeader: STANDALONE_OFFLINE_CSP,
    });

    try {
      assert.equal(PRIVACY_SCHEMA_REV, 4);
      assert.equal(svc.store.migratedPrivacyV4, true, 'polluted v3 cache must trigger v4 purge');

      svc.syncConversation(convId);
      const snap = await svc.getSnapshot({ conversationId: convId });
      const an = await svc.getAnalysis({ conversationId: convId });
      const hist = await svc.getHistory({});
      const vault = await svc.getVaultReadonly({});
      const diag = await svc.maintenance({ action: 'export_diagnostics' });

      const st = await popMgr.start();
      const httpHist = await (
        await fetch(`${st.url}/api/tool`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Context-Cache-Token': st.token },
          body: JSON.stringify({ name: 'monitor_get_history', arguments: {} }),
        })
      ).json();
      const httpSnap = await (
        await fetch(`${st.url}/api/tool`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Context-Cache-Token': st.token },
          body: JSON.stringify({ name: 'monitor_get_snapshot', arguments: { conversationId: convId } }),
        })
      ).json();

      for (const [label, payload] of [
        ['snapshot', snap],
        ['analysis', an],
        ['history', hist],
        ['vault', vault],
        ['export_diagnostics', diag],
        ['rpc_history', httpHist],
        ['rpc_snapshot', httpSnap],
      ]) {
        assert.deepEqual(scanText(payload, markers), [], `${label} leaked spaced path marker`);
      }

      assert.equal(hist.sessions[0].title, 'Review [REDACTED_PATH]');
    } finally {
      await popMgr.stop();
      svc.stop();
    }

    assert.deepEqual(scanBytes(monitorDbFile, markers), [], 'SQLite DB leaked marker');
    assert.deepEqual(scanBytes(`${monitorDbFile}-wal`, markers), [], 'SQLite WAL leaked marker');

    // Cold restart check: polluted v3 row stays gone, new row stays clean
    const svc2 = createMonitorService({ dataDir, appDataDir: appDir });
    try {
      assert.equal(svc2.store.migratedPrivacyV4, false, 'already-migrated v4 DB should not re-purge');
      const hist2 = await svc2.getHistory({});
      assert.deepEqual(scanText(hist2, markers), [], 'cold restart history leaked marker');
      assert.equal(hist2.sessions.find((s) => s.conversationId === 'polluted-v3'), undefined);
    } finally {
      svc2.stop();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R1-A.2 P1-02: open_popout atomically acquires lock BEFORE launchWindow, blocking interleaved standalone lock', async () => {
  const root = makeTempRoot('r1a2-race-open');
  const options = { dataDir: root };
  const entering = deferred();
  const gate = deferred();
  let live = false;
  let launchCount = 0;

  const popout = {
    getStatus: () => ({ running: live }),
    launchWindow: async () => {
      launchCount++;
      entering.resolve();
      await gate.promise;
      live = true;
      return { running: true, launched: true, hostPid: 50001 };
    },
    stop: async () => {
      live = false;
      return { running: false };
    },
  };

  try {
    const p1 = handleConfigManage({ action: 'open_popout' }, { options, popout });
    await entering.promise;

    // While launchWindow is paused, standalone tries to acquire lock — MUST fail!
    const standalone = acquireSingleInstanceLock({ ...options, mode: 'standalone' });
    assert.equal(standalone.acquired, false, 'standalone must not acquire lock while legacy launch is in flight');
    assert.equal(standalone.ownerMode, 'legacy_popout');

    // Concurrent duplicate open_popout in same process — MUST NOT launch a second window!
    const dup = await handleConfigManage({ action: 'open_popout' }, { options, popout });
    assert.equal(dup.structuredContent.popoutStatus.launched, false);
    assert.equal(dup.structuredContent.popoutStatus.reason, 'launch_in_progress');
    assert.equal(launchCount, 1);

    gate.resolve();
    const res1 = await p1;
    assert.equal(res1.structuredContent.popoutStatus.launched, true);
    assert.equal(live, true);
    const st = getRuntimeWindowLockStatus(options);
    assert.equal(st.running, true);
    assert.equal(st.mode, 'legacy_popout');
    assert.equal(st.lock.hostPid, 50001);
    assert.equal(st.lock.focusEventName, 'Local\\ContextCacheFocus_50001');

    // close_popout releases the lock cleanly
    await handleConfigManage({ action: 'close_popout' }, { options, popout });
    assert.equal(hasLegacyWindowLock(popout), false);
    assert.equal(getRuntimeWindowLockStatus(options).running, false);
  } finally {
    releaseLegacyWindowLock(popout);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R1-A.2 P1-02: launch failure / false status releases only its own lock so reopen succeeds', async () => {
  const root = makeTempRoot('r1a2-race-fail');
  const options = { dataDir: root };

  // Case A: launchWindow throws
  const failingPopout = {
    getStatus: () => ({ running: false }),
    launchWindow: async () => {
      throw new Error('simulated launch error');
    },
    stop: async () => ({ running: false }),
  };

  // Case B: launchWindow resolves with launched: false
  const cancelledPopout = {
    getStatus: () => ({ running: false }),
    launchWindow: async () => ({ running: false, launched: false, reason: 'cancelled' }),
    stop: async () => ({ running: false }),
  };

  // Case C: healthy reopen
  const okPopout = {
    getStatus: () => ({ running: true }),
    launchWindow: async () => ({ running: true, launched: true, hostPid: 60002 }),
    stop: async () => ({ running: false }),
  };

  try {
    await assert.rejects(
      () => handleConfigManage({ action: 'open_popout' }, { options, popout: failingPopout }),
      /simulated launch error/
    );
    assert.equal(hasLegacyWindowLock(failingPopout), false);
    assert.equal(getRuntimeWindowLockStatus(options).running, false);

    const cancelled = await handleConfigManage({ action: 'open_popout' }, { options, popout: cancelledPopout });
    assert.equal(cancelled.content[0].text, 'launch_failed');
    assert.equal(hasLegacyWindowLock(cancelledPopout), false);
    assert.equal(getRuntimeWindowLockStatus(options).running, false);

    const ok = await handleConfigManage({ action: 'open_popout' }, { options, popout: okPopout });
    assert.equal(ok.structuredContent.popoutStatus.launched, true);
    assert.equal(getRuntimeWindowLockStatus(options).mode, 'legacy_popout');
    assert.equal(getRuntimeWindowLockStatus(options).lock.hostPid, 60002);
  } finally {
    releaseLegacyWindowLock(failingPopout);
    releaseLegacyWindowLock(cancelledPopout);
    releaseLegacyWindowLock(okPopout);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R1-A.2 P1-02: maybeAutoLaunchPopoutOnStartup acquires lock BEFORE launchWindow and blocks interleaved standalone', async () => {
  const root = makeTempRoot('r1a2-race-auto');
  const options = { dataDir: root, enableStartupAutoPopout: true };
  const entering = deferred();
  const gate = deferred();
  let live = false;

  const popout = {
    hasActiveClient: () => live,
    launchWindow: async () => {
      entering.resolve();
      await gate.promise;
      live = true;
      return { running: true, launched: true, hostPid: 70003 };
    },
    stop: async () => {
      live = false;
    },
  };

  try {
    const p = maybeAutoLaunchPopoutOnStartup({ popout, options, ppid: 12345, env: {} });
    await entering.promise;

    const standalone = acquireSingleInstanceLock({ ...options, mode: 'standalone' });
    assert.equal(standalone.acquired, false, 'standalone must fail while autostart launch is in flight');
    assert.equal(standalone.ownerMode, 'legacy_popout');

    gate.resolve();
    const res = await p;
    assert.equal(res.launched, true);
    assert.equal(getRuntimeWindowLockStatus(options).lock.hostPid, 70003);
  } finally {
    releaseLegacyWindowLock(popout);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R1-A.2 P1-02: unified lock lifecycle in createMcpDispatcher (close releases lock; stale dead-PID lock recovers cleanly)', async () => {
  const root = makeTempRoot('r1a2-race-disp');
  const { monitorDir, monitorLockFile } = getDataPaths({ dataDir: root });
  fs.mkdirSync(monitorDir, { recursive: true });

  // Simulate abnormal exit with dead PID lock
  fs.writeFileSync(
    monitorLockFile,
    JSON.stringify({ pid: 999999, mode: 'legacy_popout', nonce: 'dead-nonce', startedAtMs: Date.now() - 60000 }),
    'utf8'
  );

  const disp = createMcpDispatcher({ dataDir: root, enableStartupAutoPopout: false });
  try {
    const recovered = acquireSingleInstanceLock({ dataDir: root, mode: 'standalone' });
    assert.equal(recovered.acquired, true, 'stale dead-PID lock must be recoverable');

    // While standalone holds the lock, open_popout must refuse cleanly
    const refused = await disp.callTool('app_config_manage', { action: 'open_popout' });
    assert.equal(refused.structuredContent.popoutStatus.launched, false);
    assert.equal(refused.structuredContent.popoutStatus.managedBy, 'standalone');
    assert.equal(hasLegacyWindowLock(disp.popout), false);

    recovered.release();
    assert.equal(getRuntimeWindowLockStatus({ dataDir: root }).running, false);
  } finally {
    await disp.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
