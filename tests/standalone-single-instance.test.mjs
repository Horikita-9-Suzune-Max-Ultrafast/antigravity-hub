import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireSingleInstanceLock, isStandaloneMonitorRunning } from '../src/standalone/single-instance.mjs';
import { createStandaloneToolHandler, STANDALONE_ALLOWED_TOOLS } from '../src/standalone/http-api.mjs';

function makeTempDir(prefix) {
  const base = process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\temp' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

test('standalone single-instance lock prevents second instance and reports running status', () => {
  const dataDir = makeTempDir('hub-si-');
  try {
    assert.equal(isStandaloneMonitorRunning({ dataDir }), false);
    const l1 = acquireSingleInstanceLock({ dataDir, version: '1.7.3' });
    assert.equal(l1.acquired, true);
    assert.equal(isStandaloneMonitorRunning({ dataDir }), true);

    const l2 = acquireSingleInstanceLock({ dataDir, version: '1.7.3' });
    assert.equal(l2.acquired, false);
    assert.equal(l2.existingLock.pid, process.pid);

    l1.release();
    assert.equal(isStandaloneMonitorRunning({ dataDir }), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('standalone http-api strictly enforces tool whitelist and rejects legacy mutating tools with 403', async () => {
  const fakeService = {
    getSnapshot: async () => ({ ok: true, hit: 'snapshot' }),
    getAnalysis: async () => ({ ok: true, hit: 'analysis' }),
    getHistory: async () => ({ ok: true, hit: 'history' }),
    getVaultReadonly: async () => ({ ok: true, hit: 'vault' }),
    managePrefs: async () => ({ ok: true, hit: 'prefs' }),
    maintenance: async () => ({ ok: true, hit: 'maint' }),
  };
  const handler = createStandaloneToolHandler(fakeService);
  assert.equal(STANDALONE_ALLOWED_TOOLS.size, 6);

  for (const allowed of STANDALONE_ALLOWED_TOOLS) {
    const res = await handler(allowed, {});
    assert.equal(Boolean(res.isError), false, `expected ${allowed} to pass`);
  }

  for (const blocked of ['app_i18n_manage', 'app_review_manage', 'app_governance_manage', 'app_appearance_manage', 'app_doctor_action', 'ctx_save']) {
    const res = await handler(blocked, {});
    assert.equal(res.isError, true, `expected ${blocked} to be rejected`);
    assert.equal(res.statusCode, 403);
  }
});
