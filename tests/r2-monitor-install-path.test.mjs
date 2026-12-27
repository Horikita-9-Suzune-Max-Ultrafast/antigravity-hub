import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { PACKAGE_ROOT } from '../src/core/paths.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';

test('desktop HTTP root serves packaged monitor under spaces, Unicode, # and %', async (t) => {
  const base = process.platform === 'win32' ? 'D:/temp/hub-r2-test' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'monitor-path-'));
  const pluginDir = path.join(root, '中文 User #1 100%');
  const opts = { pluginDir, dataDir: path.join(root, 'data'), configDir: path.join(root, 'config'),
    appDataDir: path.join(root, 'app'), auditLogPath: path.join(root, 'audit.log'), backfill: false };
  let daemon;
  t.after(async () => {
    if (daemon?.ok) await daemon.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const dir of ['core', 'standalone', 'adapters']) {
    fs.cpSync(path.join(PACKAGE_ROOT, 'src', dir), path.join(pluginDir, 'src', dir), { recursive: true });
  }
  const html = '<!DOCTYPE html><title>桌面 monitor</title>';
  fs.mkdirSync(path.join(pluginDir, 'dist'));
  fs.writeFileSync(path.join(pluginDir, 'dist', 'monitor.html'), html);
  const { startHubDaemon } = await import(pathToFileURL(path.join(pluginDir, 'src/standalone/daemon-server.mjs')));
  daemon = await startHubDaemon(opts);
  assert.equal(daemon.ok, true, daemon.code);
  const client = createDaemonClient(opts);
  const lease = await client.acquireLease({ kind: 'desktop' }, { autoStart: false });
  assert.equal(lease.ok, true, lease.code);
  const session = await client.issueUiSession(lease.leaseId);
  assert.equal(session.ok, true, session.code);
  const url = 'http://127.0.0.1:' + daemon.port + '/';
  assert.equal((await fetch(url)).status, 403);
  const response = await fetch(url, { headers: { 'x-cc-token': session.uiSessionToken } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), html);
});
