import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const INSTALLER = path.join(ROOT, 'scripts', 'install-hub.mjs');
const SCRATCH_BASE = 'D:\\temp\\hub-r2-test';

function sha256File(fp) {
  return crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
}

function writeJson(fp, obj) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8');
}

function writeText(fp, text) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, text, 'utf8');
}

function makeSandbox(label) {
  const dir = path.join(SCRATCH_BASE, `installer-hardening-${label}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runInstaller(args) {
  const res = spawnSync(process.execPath, ['--no-warnings', INSTALLER, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  let stdoutJson = null;
  let stderrJson = null;
  try { stdoutJson = res.stdout?.trim() ? JSON.parse(res.stdout.trim()) : null; } catch {}
  try { stderrJson = res.stderr?.trim() ? JSON.parse(res.stderr.trim()) : null; } catch {}
  return {
    status: res.status,
    stdout: res.stdout?.trim() || '',
    stderr: res.stderr?.trim() || '',
    stdoutJson,
    stderrJson,
  };
}

function seedV173Install(targetDir, dataDir, { hooksMode = 'off' } = {}) {
  writeJson(path.join(targetDir, 'package.json'), { name: 'context-cache', version: '1.7.3', type: 'module' });
  writeJson(path.join(targetDir, 'plugin.json'), { name: 'context-cache', version: '1.7.3' });
  writeJson(path.join(targetDir, 'hooks.json'), { 'context-cache': { SessionStart: [{ type: 'command', command: 'legacy-v173' }] } });
  writeText(path.join(targetDir, 'bin', 'ctx.mjs'), 'console.log("1.7.3");\n');
  writeText(path.join(targetDir, 'src', 'core', 'marker.mjs'), 'export const VERSION = "1.7.3";\n');

  writeJson(path.join(dataDir, 'config.json'), { version: '1.7.3', hooksMode, theme: 'light' });
  writeText(path.join(dataDir, 'projects', 'ws-a', 'memories', 'm1.md'), 'pre-upgrade memory\n');
  writeJson(path.join(dataDir, 'reviews', 'r1.json'), { id: 'r1' });
  writeJson(path.join(dataDir, 'governance', 'g1.json'), { id: 'g1' });
  writeJson(path.join(dataDir, 'prompts', 'p1.json'), { id: 'p1' });
  writeText(path.join(dataDir, 'wallpapers', 'w1.txt'), 'wall-pre\n');
  writeJson(path.join(dataDir, 'appearance', 'a1.json'), { ok: true });
  writeJson(path.join(dataDir, 'i18n', 'i1.json'), { ok: true });
}

function seedV2Package(pkgDir) {
  writeJson(path.join(pkgDir, 'package.json'), { name: 'antigravity-hub', version: '2.0.0', type: 'module' });
  writeJson(path.join(pkgDir, 'plugin.json'), { name: 'context-cache', version: '2.0.0' });
  writeJson(path.join(pkgDir, 'hooks.json'), { 'context-cache': {} });
  writeText(path.join(pkgDir, 'bin', 'ctx.mjs'), 'console.log("2.0.0");\n');
  writeText(path.join(pkgDir, 'bin', 'hub-daemon.mjs'), 'export const DAEMON = "2.0.0";\n');
  writeText(path.join(pkgDir, 'src', 'core', 'marker.mjs'), 'export const VERSION = "2.0.0";\n');
  writeText(path.join(pkgDir, 'Launch-AntigravityHub.cmd'), '@echo off\r\n');
  writeText(path.join(pkgDir, 'Launch-AntigravityHub.vbs'), 'WScript.Quit 0\r\n');

  const files = {};
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name !== 'release-manifest.json') {
        files[path.relative(pkgDir, full).replace(/\\/g, '/')] = sha256File(full);
      }
    }
  };
  walk(pkgDir);
  writeJson(path.join(pkgDir, 'release-manifest.json'), {
    schemaVersion: 1,
    name: 'antigravity-hub',
    version: '2.0.0',
    zeroNodeModules: true,
    fileCount: Object.keys(files).length,
    files,
  });
  return files;
}

function spawnLiveSleeper() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  return child;
}

function getDeadPid() {
  // Spawn and immediately exit a child process to obtain a guaranteed dead PID
  const res = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  return res.pid;
}

test('B-01: --recover refuses and NEVER deletes maintenance.lock held by a live PID (even with no tx-journal.json)', async (t) => {
  const sb = makeSandbox('b01-live-lock');
  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  const pkgDir = path.join(sb, 'pkg');
  seedV173Install(targetDir, dataDir);
  seedV2Package(pkgDir);

  const sleeper = spawnLiveSleeper();
  t.after(() => {
    try { sleeper.kill('SIGKILL'); } catch {}
    fs.rmSync(sb, { recursive: true, force: true });
  });

  const lockFile = path.join(dataDir, 'monitor', 'v2', 'maintenance.lock');
  const lockPayload = { txId: 'tx_live_holder_001', pid: sleeper.pid, reason: 'upgrade', startedAtMs: Date.now() };
  writeJson(lockFile, lockPayload);

  // 1. --recover must fail with MAINTENANCE_LOCK_HELD and keep lock untouched
  const rec = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
  assert.notEqual(rec.status, 0);
  assert.equal(rec.stderrJson?.code, 'MAINTENANCE_LOCK_HELD');
  assert.equal(rec.stderrJson?.holderPid, sleeper.pid);
  assert.equal(fs.existsSync(lockFile), true, 'live maintenance.lock must NOT be deleted');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).txId, 'tx_live_holder_001');

  // 2. --install and --uninstall must also refuse with MAINTENANCE_LOCK_HELD and keep lock untouched
  const inst = runInstaller(['--package', pkgDir, '--target', targetDir, '--data-dir', dataDir]);
  assert.notEqual(inst.status, 0);
  assert.equal(inst.stderrJson?.code, 'MAINTENANCE_LOCK_HELD');
  assert.equal(fs.existsSync(lockFile), true);

  const uninst = runInstaller(['--uninstall', '--desktop-only', '--target', targetDir, '--data-dir', dataDir]);
  assert.notEqual(uninst.status, 0);
  assert.equal(uninst.stderrJson?.code, 'MAINTENANCE_LOCK_HELD');
  assert.equal(fs.existsSync(lockFile), true);
});

test('B-01b: stale maintenance.lock with dead PID is safely cleaned by --recover; corrupt lock fails closed', (t) => {
  const sb = makeSandbox('b01-stale-corrupt');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  seedV173Install(targetDir, dataDir);

  const lockFile = path.join(dataDir, 'monitor', 'v2', 'maintenance.lock');
  writeText(lockFile, '{not-valid-json');
  const corruptRec = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
  assert.notEqual(corruptRec.status, 0);
  assert.equal(corruptRec.stderrJson?.code, 'MAINTENANCE_LOCK_CORRUPT');
  assert.equal(fs.existsSync(lockFile), true, 'corrupt lock must not be blindly deleted');

  // Replace with dead PID lock
  const deadPid = getDeadPid();
  writeJson(lockFile, { txId: 'tx_dead_001', pid: deadPid, reason: 'upgrade', startedAtMs: Date.now() - 10_000 });
  const staleRec = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
  assert.equal(staleRec.status, 0, staleRec.stderr);
  assert.equal(staleRec.stdoutJson?.ok, true);
  assert.equal(staleRec.stdoutJson?.recovered, false);
  assert.equal(staleRec.stdoutJson?.reason, 'no_incomplete_transaction');
  assert.equal(fs.existsSync(lockFile), false, 'stale lock should be cleaned after verified dead takeover');
});

test('B-02: SWAPPING with incomplete new target NEVER deletes intact .old and rolls back to .old', (t) => {
  const sb = makeSandbox('b02-incomplete-target');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  const pkgDir = path.join(sb, 'pkg');
  const backupDir = path.join(sb, 'backup');
  seedV173Install(targetDir, dataDir);
  seedV2Package(pkgDir);

  // Inject crash at SWAPPING (old moved to .old, stage still at .stage)
  const crash = runInstaller([
    '--package', pkgDir, '--target', targetDir, '--data-dir', dataDir,
    '--backup-dir', backupDir, '--inject-fail-stage', 'SWAPPING',
  ]);
  assert.notEqual(crash.status, 0);

  const journalPath = path.join(dataDir, 'monitor', 'v2', 'tx-journal.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(journal.state, 'SWAPPING');
  assert.equal(fs.existsSync(journal.oldDir), true);
  assert.equal(fs.existsSync(journal.stageDir), true);

  // Simulate swap completed (stage -> target), then delete a required file from new target!
  fs.renameSync(journal.stageDir, targetDir);
  fs.unlinkSync(path.join(targetDir, 'bin', 'hub-daemon.mjs'));
  assert.equal(fs.existsSync(targetDir), true);
  assert.equal(fs.existsSync(journal.oldDir), true);

  // Run --recover: MUST detect missing required file, preserve .old, restore .old -> target
  const rec = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(rec.stdoutJson?.ok, true);
  assert.equal(rec.stdoutJson?.recovered, true);
  assert.equal(rec.stdoutJson?.action, 'rolled_back_incomplete_target_to_old_dir');

  // Verify target was restored to intact v1.7.3 (NOT the broken v2!)
  assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8')).version, '1.7.3');
  assert.equal(fs.existsSync(path.join(targetDir, 'bin', 'ctx.mjs')), true);
  assert.equal(fs.existsSync(journal.oldDir), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'monitor', 'v2', 'maintenance.lock')), false);

  // Idempotent repeat --recover
  const rec2 = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
  assert.equal(rec2.status, 0);
  assert.equal(rec2.stdoutJson?.recovered, false);
  assert.equal(rec2.stdoutJson?.reason, 'already_recovered');
});

test('B-02b: SWAPPING with missing release-manifest.json and no snapshot fails closed and restores .old', (t) => {
  const sb = makeSandbox('b02-no-manifest');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  const oldDir = `${targetDir}.old.tx_20261223000001_deadbeef`;
  seedV173Install(oldDir, dataDir);
  // Broken new target without release-manifest.json
  writeJson(path.join(targetDir, 'package.json'), { name: 'antigravity-hub', version: '2.0.0' });

  writeJson(path.join(dataDir, 'monitor', 'v2', 'tx-journal.json'), {
    txId: 'tx_20261223000001_deadbeef',
    state: 'SWAPPING',
    targetDir,
    oldDir,
    stageDir: `${targetDir}.stage.tx_20261223000001_deadbeef`,
  });

  const rec = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(rec.stdoutJson?.action, 'rolled_back_incomplete_target_to_old_dir');
  assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8')).version, '1.7.3');
});

test('All-stage interrupt recovery & idempotent re-recovery: PRE_BACKUP, STAGING, SWAPPING, VERIFIED, COMMITTED', (t) => {
  const stages = [
    { stage: 'PRE_BACKUP', expectAction: 'cleaned_pre_backup', expectVersion: '1.7.3', repeatReason: 'already_recovered' },
    { stage: 'STAGING', expectAction: 'cleaned_staging', expectVersion: '1.7.3', repeatReason: 'already_recovered' },
    { stage: 'SWAPPING', expectAction: 'restored_old_dir', expectVersion: '1.7.3', repeatReason: 'already_recovered' },
    { stage: 'VERIFIED', expectAction: 'finalized_verified_tx', expectVersion: '2.0.0', repeatReason: 'already_recovered' },
    { stage: 'COMMITTED', expectAction: 'cleaned_committed_residuals', expectVersion: '2.0.0', repeatReason: 'no_incomplete_transaction' },
  ];

  const sb = makeSandbox('all-stages');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  for (const s of stages) {
    const caseDir = path.join(sb, s.stage.toLowerCase());
    const targetDir = path.join(caseDir, 'target');
    const dataDir = path.join(caseDir, 'data');
    const pkgDir = path.join(caseDir, 'pkg');
    const backupDir = path.join(caseDir, 'backup');
    seedV173Install(targetDir, dataDir);
    seedV2Package(pkgDir);

    const crash = runInstaller([
      '--package', pkgDir, '--target', targetDir, '--data-dir', dataDir,
      '--backup-dir', backupDir, '--inject-fail-stage', s.stage,
    ]);
    assert.notEqual(crash.status, 0, `${s.stage} should exit non-zero on injected crash`);

    // While incomplete (all except COMMITTED), starting a new install or rollback must be blocked
    if (s.stage !== 'COMMITTED') {
      const blocked = runInstaller(['--package', pkgDir, '--target', targetDir, '--data-dir', dataDir]);
      assert.notEqual(blocked.status, 0, `new install must be blocked during incomplete ${s.stage}`);
      assert.equal(fs.existsSync(path.join(dataDir, 'monitor', 'v2', 'maintenance.lock')), true);
    }

    const rec1 = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
    assert.equal(rec1.status, 0, `${s.stage} recover failed: ${rec1.stderr}`);
    assert.equal(rec1.stdoutJson?.ok, true);
    assert.equal(rec1.stdoutJson?.recovered, true);
    assert.equal(rec1.stdoutJson?.action, s.expectAction);
    assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8')).version, s.expectVersion);
    assert.equal(fs.existsSync(path.join(dataDir, 'monitor', 'v2', 'maintenance.lock')), false);

    // Repeat --recover must be idempotent
    const rec2 = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
    assert.equal(rec2.status, 0);
    assert.equal(rec2.stdoutJson?.recovered, false);
    assert.equal(rec2.stdoutJson?.reason, s.repeatReason);
  }
});

test('Transaction identity, target path, oldDir/stageDir and backup ownership validation', (t) => {
  const sb = makeSandbox('tx-identity');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const targetDir = path.join(sb, 'target');
  const otherTarget = path.join(sb, 'other-target');
  const unrelatedDir = path.join(sb, 'unrelated-precious');
  const dataDir = path.join(sb, 'data');
  seedV173Install(targetDir, dataDir);
  writeText(path.join(unrelatedDir, 'keep.txt'), 'do not delete\n');

  // 1. Wrong --target passed to --recover
  const jPath = path.join(dataDir, 'monitor', 'v2', 'tx-journal.json');
  writeJson(jPath, {
    txId: 'tx_20261223000002_11223344',
    state: 'STAGING',
    targetDir,
    stageDir: `${targetDir}.stage.tx_20261223000002_11223344`,
    oldDir: `${targetDir}.old.tx_20261223000002_11223344`,
  });
  const wrongTarget = runInstaller(['--recover', '--target', otherTarget, '--data-dir', dataDir]);
  assert.notEqual(wrongTarget.status, 0);
  assert.equal(wrongTarget.stderrJson?.code, 'TX_TARGET_MISMATCH');

  // 2. Tampered oldDir pointing to unrelated directory
  writeJson(jPath, {
    txId: 'tx_20261223000002_11223344',
    state: 'SWAPPING',
    targetDir,
    stageDir: `${targetDir}.stage.tx_20261223000002_11223344`,
    oldDir: unrelatedDir,
  });
  const badOld = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
  assert.notEqual(badOld.status, 0);
  assert.equal(badOld.stderrJson?.code, 'TX_OLD_DIR_MISMATCH');
  assert.equal(fs.existsSync(path.join(unrelatedDir, 'keep.txt')), true, 'unrelated dir must NEVER be touched');

  // 3. Tampered stageDir pointing to unrelated directory
  writeJson(jPath, {
    txId: 'tx_20261223000002_11223344',
    state: 'STAGING',
    targetDir,
    stageDir: unrelatedDir,
    oldDir: `${targetDir}.old.tx_20261223000002_11223344`,
  });
  const badStage = runInstaller(['--recover', '--target', targetDir, '--data-dir', dataDir]);
  assert.notEqual(badStage.status, 0);
  assert.equal(badStage.stderrJson?.code, 'TX_STAGE_DIR_MISMATCH');
  assert.equal(fs.existsSync(path.join(unrelatedDir, 'keep.txt')), true);
});

test('Hooks preservation verifies 100% of remaining files and enforces explicit expectedSha256 on hooks.json', (t) => {
  const sb = makeSandbox('hooks-exception');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  const pkgDir = path.join(sb, 'pkg');
  const backupDir = path.join(sb, 'backup');
  seedV173Install(targetDir, dataDir, { hooksMode: 'legacy_full' });
  const oldHooksSha = sha256File(path.join(targetDir, 'hooks.json'));
  seedV2Package(pkgDir);

  // 1. Clean upgrade with hooksMode=legacy_full preserves hooks.json AND records verifiedFiles + verifiedExceptions
  const up = runInstaller(['--package', pkgDir, '--target', targetDir, '--data-dir', dataDir, '--backup-dir', backupDir]);
  assert.equal(up.status, 0, up.stderr);
  assert.equal(up.stdoutJson?.hooksPreserved?.preserved, true);
  assert.equal(up.stdoutJson?.hooksPreserved?.expectedSha256, oldHooksSha);
  assert.equal(up.stdoutJson?.verifiedFiles, 8);
  assert.equal(up.stdoutJson?.verifiedExceptions?.length, 1);
  assert.equal(up.stdoutJson?.verifiedExceptions?.[0]?.rel, 'hooks.json');
  assert.equal(sha256File(path.join(targetDir, 'hooks.json')), oldHooksSha);

  // 2. If hooks.json is preserved BUT another file is tampered during VERIFIED crash recovery, --recover MUST roll back
  const targetDir2 = path.join(sb, 'target2');
  const dataDir2 = path.join(sb, 'data2');
  const backupDir2 = path.join(sb, 'backup2');
  seedV173Install(targetDir2, dataDir2, { hooksMode: 'legacy_full' });
  const crash = runInstaller([
    '--package', pkgDir, '--target', targetDir2, '--data-dir', dataDir2,
    '--backup-dir', backupDir2, '--inject-fail-stage', 'VERIFIED',
  ]);
  assert.notEqual(crash.status, 0);

  // Corrupt a non-hooks file in targetDir2 while .old still exists
  fs.appendFileSync(path.join(targetDir2, 'bin', 'ctx.mjs'), '// corrupted\n', 'utf8');
  const rec = runInstaller(['--recover', '--target', targetDir2, '--data-dir', dataDir2]);
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(rec.stdoutJson?.action, 'rolled_back_incomplete_target_to_old_dir');
  assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir2, 'package.json'), 'utf8')).version, '1.7.3');

  // 3. If preserved hooks.json itself is tampered (does not match expectedSha256), --recover MUST reject and roll back
  const targetDir3 = path.join(sb, 'target3');
  const dataDir3 = path.join(sb, 'data3');
  const backupDir3 = path.join(sb, 'backup3');
  seedV173Install(targetDir3, dataDir3, { hooksMode: 'legacy_full' });
  const crash3 = runInstaller([
    '--package', pkgDir, '--target', targetDir3, '--data-dir', dataDir3,
    '--backup-dir', backupDir3, '--inject-fail-stage', 'VERIFIED',
  ]);
  assert.notEqual(crash3.status, 0);
  writeJson(path.join(targetDir3, 'hooks.json'), { 'context-cache': { tampered: true } });
  const rec3 = runInstaller(['--recover', '--target', targetDir3, '--data-dir', dataDir3]);
  assert.equal(rec3.status, 0, rec3.stderr);
  assert.equal(rec3.stdoutJson?.action, 'rolled_back_incomplete_target_to_old_dir');
  assert.equal(rec3.stdoutJson?.details?.targetVerifyCode, 'MANIFEST_EXCEPTION_HASH_MISMATCH');
});

test('Rollback and uninstall protect user data, validate backup ownership, and enforce unsafe path guards', (t) => {
  const sb = makeSandbox('rollback-uninstall-safety');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  const pkgDir = path.join(sb, 'pkg');
  const backupDir = path.join(sb, 'backup');
  seedV173Install(targetDir, dataDir);
  seedV2Package(pkgDir);

  // Upgrade cleanly
  const up = runInstaller(['--package', pkgDir, '--target', targetDir, '--data-dir', dataDir, '--backup-dir', backupDir]);
  assert.equal(up.status, 0, up.stderr);

  // Add post-upgrade user data
  const postMem = path.join(dataDir, 'projects', 'ws-a', 'memories', 'm2-post.md');
  writeText(postMem, 'post-upgrade memory must survive\n');

  // Unsafe path guards: target == dataDir, target is ancestor of dataDir, target inside dataDir
  for (const badTarget of [dataDir, sb, path.join(dataDir, 'projects')]) {
    const u = runInstaller(['--uninstall', '--keep-data', '--target', badTarget, '--data-dir', dataDir]);
    assert.notEqual(u.status, 0);
    assert.equal(u.stderrJson?.code, 'UNSAFE_TARGET_PATH');
  }
  assert.equal(fs.existsSync(postMem), true);

  // Backup ownership mismatch on rollback
  const wrongTarget = path.join(sb, 'wrong-target');
  fs.mkdirSync(wrongTarget, { recursive: true });
  const badRb = runInstaller(['--rollback', '--backup', backupDir, '--target', wrongTarget, '--data-dir', dataDir]);
  assert.notEqual(badRb.status, 0);
  assert.equal(badRb.stderrJson?.code, 'BACKUP_TARGET_MISMATCH');

  // Desktop-only uninstall removes only launchers, keeps plugin & data
  const dUninst = runInstaller(['--uninstall', '--desktop-only', '--target', targetDir, '--data-dir', dataDir]);
  assert.equal(dUninst.status, 0, dUninst.stderr);
  assert.equal(fs.existsSync(path.join(targetDir, 'Launch-AntigravityHub.cmd')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'Launch-AntigravityHub.vbs')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'bin', 'ctx.mjs')), true);
  assert.equal(fs.existsSync(postMem), true);

  // Rollback restores v1.7.3 and keeps post-upgrade user data untouched
  writeJson(path.join(dataDir, 'config.json'), { version: '2.0.0', hooksMode: 'off', theme: 'dark' });
  const rb = runInstaller(['--rollback', '--backup', backupDir, '--target', targetDir, '--data-dir', dataDir]);
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8')).version, '1.7.3');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).version, '1.7.3');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.v2-before-rollback.json'), 'utf8')).version, '2.0.0');
  assert.equal(fs.readFileSync(postMem, 'utf8'), 'post-upgrade memory must survive\n');
});

test('Concurrent --recover invocations serialize safely via exclusive maintenance.lock', async (t) => {
  const sb = makeSandbox('concurrent-recover');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  const pkgDir = path.join(sb, 'pkg');
  const backupDir = path.join(sb, 'backup');
  seedV173Install(targetDir, dataDir);
  seedV2Package(pkgDir);

  const crash = runInstaller([
    '--package', pkgDir, '--target', targetDir, '--data-dir', dataDir,
    '--backup-dir', backupDir, '--inject-fail-stage', 'SWAPPING',
  ]);
  assert.notEqual(crash.status, 0);

  const spawnRecover = () => new Promise((resolve) => {
    const p = spawn(process.execPath, ['--no-warnings', INSTALLER, '--recover', '--target', targetDir, '--data-dir', dataDir], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => {
      let outJson = null;
      let errJson = null;
      try { outJson = out.trim() ? JSON.parse(out.trim()) : null; } catch {}
      try { errJson = err.trim() ? JSON.parse(err.trim()) : null; } catch {}
      resolve({ code, outJson, errJson });
    });
  });

  const results = await Promise.all([spawnRecover(), spawnRecover(), spawnRecover()]);
  const recoveredOnes = results.filter((r) => r.code === 0 && r.outJson?.recovered === true);
  assert.equal(recoveredOnes.length, 1, `exactly 1 concurrent recover should perform recovery, got: ${JSON.stringify(results)}`);
  for (const r of results) {
    if (r.code !== 0) {
      assert.ok(
        ['MAINTENANCE_LOCK_HELD', 'MAINTENANCE_LOCK_CONTENTION'].includes(r.errJson?.code),
        `unexpected error code: ${JSON.stringify(r)}`
      );
    }
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8')).version, '1.7.3');
  assert.equal(fs.existsSync(path.join(dataDir, 'monitor', 'v2', 'maintenance.lock')), false);
});

test('Fresh install, backup tampering rejection, backup fallback when .old is damaged, and corrupt tx-journal fail-closed', (t) => {
  const sb = makeSandbox('extra-edge-cases');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const pkgDir = path.join(sb, 'pkg');
  seedV2Package(pkgDir);

  // 1. Fresh install (targetDir does not exist yet) succeeds cleanly
  const freshTarget = path.join(sb, 'fresh-target');
  const freshData = path.join(sb, 'fresh-data');
  const freshRes = runInstaller(['--package', pkgDir, '--target', freshTarget, '--data-dir', freshData]);
  assert.equal(freshRes.status, 0, freshRes.stderr);
  assert.equal(freshRes.stdoutJson?.state, 'COMMITTED');
  assert.equal(JSON.parse(fs.readFileSync(path.join(freshTarget, 'package.json'), 'utf8')).version, '2.0.0');

  // 2. Rollback rejects tampered backup file & unexpected injected file in backup/program
  const rbTarget = path.join(sb, 'rb-target');
  const rbData = path.join(sb, 'rb-data');
  const rbBackup = path.join(sb, 'rb-backup');
  seedV173Install(rbTarget, rbData);
  const up = runInstaller(['--package', pkgDir, '--target', rbTarget, '--data-dir', rbData, '--backup-dir', rbBackup]);
  assert.equal(up.status, 0, up.stderr);

  const injected = path.join(rbBackup, 'program', 'evil.txt');
  writeText(injected, 'unexpected');
  const badRb1 = runInstaller(['--rollback', '--backup', rbBackup, '--target', rbTarget, '--data-dir', rbData]);
  assert.notEqual(badRb1.status, 0);
  assert.equal(badRb1.stderrJson?.code, 'BACKUP_UNEXPECTED_FILE');
  fs.unlinkSync(injected);

  fs.appendFileSync(path.join(rbBackup, 'program', 'bin', 'ctx.mjs'), '// tampered\n', 'utf8');
  const badRb2 = runInstaller(['--rollback', '--backup', rbBackup, '--target', rbTarget, '--data-dir', rbData]);
  assert.notEqual(badRb2.status, 0);
  assert.equal(badRb2.stderrJson?.code, 'BACKUP_HASH_MISMATCH');
  assert.equal(JSON.parse(fs.readFileSync(path.join(rbTarget, 'package.json'), 'utf8')).version, '2.0.0');

  // 3. SWAPPING with BOTH incomplete target AND damaged .old falls back to verified backupDir
  const fbTarget = path.join(sb, 'fb-target');
  const fbData = path.join(sb, 'fb-data');
  const fbBackup = path.join(sb, 'fb-backup');
  seedV173Install(fbTarget, fbData);
  const crash = runInstaller([
    '--package', pkgDir, '--target', fbTarget, '--data-dir', fbData,
    '--backup-dir', fbBackup, '--inject-fail-stage', 'SWAPPING',
  ]);
  assert.notEqual(crash.status, 0);
  const j = JSON.parse(fs.readFileSync(path.join(fbData, 'monitor', 'v2', 'tx-journal.json'), 'utf8'));
  fs.renameSync(j.stageDir, fbTarget);
  fs.unlinkSync(path.join(fbTarget, 'bin', 'hub-daemon.mjs')); // break new target
  fs.appendFileSync(path.join(j.oldDir, 'bin', 'ctx.mjs'), '// damaged old\n', 'utf8'); // damage .old too

  const fbRec = runInstaller(['--recover', '--target', fbTarget, '--data-dir', fbData]);
  assert.equal(fbRec.status, 0, fbRec.stderr);
  assert.equal(fbRec.stdoutJson?.action, 'rolled_back_incomplete_target_to_backup');
  assert.equal(JSON.parse(fs.readFileSync(path.join(fbTarget, 'package.json'), 'utf8')).version, '1.7.3');
  assert.equal(fs.readFileSync(path.join(fbTarget, 'bin', 'ctx.mjs'), 'utf8'), 'console.log("1.7.3");\n');

  // 4. Corrupt tx-journal.json fails closed on --recover and --install
  const cjTarget = path.join(sb, 'cj-target');
  const cjData = path.join(sb, 'cj-data');
  seedV173Install(cjTarget, cjData);
  writeText(path.join(cjData, 'monitor', 'v2', 'tx-journal.json'), '{broken');
  const cjRec = runInstaller(['--recover', '--target', cjTarget, '--data-dir', cjData]);
  assert.notEqual(cjRec.status, 0);
  assert.equal(cjRec.stderrJson?.code, 'TX_JOURNAL_CORRUPT');
});

async function waitForFile(fp, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(fp)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for marker file: ${fp}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

function spawnRecoverChild(targetDir, dataDir, extraEnv = {}) {
  const child = spawn(
    process.execPath,
    ['--no-warnings', INSTALLER, '--recover', '--target', targetDir, '--data-dir', dataDir],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv },
    }
  );
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  const done = new Promise((resolve) => {
    child.on('close', (code) => {
      let outJson = null;
      let errJson = null;
      try { outJson = out.trim() ? JSON.parse(out.trim()) : null; } catch {}
      try { errJson = err.trim() ? JSON.parse(err.trim()) : null; } catch {}
      resolve({ pid: child.pid, code, outJson, errJson, rawOut: out.trim(), rawErr: err.trim() });
    });
  });
  return { child, done };
}

test('B-01 TOCTOU race: paused --recover A NEVER steals or deletes newly acquired live lock held by --recover B', async (t) => {
  const sb = makeSandbox('b01-toctou-stale-race');
  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  seedV173Install(targetDir, dataDir);

  const lockFile = path.join(dataDir, 'monitor', 'v2', 'maintenance.lock');
  const deadPid = getDeadPid();
  writeJson(lockFile, { txId: 'tx_stale_dead_001', pid: deadPid, reason: 'upgrade', startedAtMs: Date.now() - 10_000 });

  const aReady = path.join(sb, 'a-stale-ready.marker');
  const aResume = path.join(sb, 'a-stale-resume.marker');
  const bHoldReady = path.join(sb, 'b-hold-ready.marker');
  const bHoldResume = path.join(sb, 'b-hold-resume.marker');

  // 1. Start A: verifies stale dead lock, pauses right BEFORE deleteIfMatch
  const procA = spawnRecoverChild(targetDir, dataDir, {
    HUB_INSTALLER_TEST_STALE_READY_MARKER: aReady,
    HUB_INSTALLER_TEST_STALE_RESUME_MARKER: aResume,
  });
  let procB = null;
  t.after(() => {
    try { procA.child.kill('SIGKILL'); } catch {}
    try { procB?.child.kill('SIGKILL'); } catch {}
    fs.rmSync(sb, { recursive: true, force: true });
  });

  await waitForFile(aReady);

  // 2. Start B: reclaims stale lock, acquires new live lock via win-lock-guard createHold, and stays alive holding it
  procB = spawnRecoverChild(targetDir, dataDir, {
    HUB_INSTALLER_TEST_HOLD_READY_MARKER: bHoldReady,
    HUB_INSTALLER_TEST_HOLD_RESUME_MARKER: bHoldResume,
  });
  await waitForFile(bHoldReady);

  const lockOwnedByB = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.equal(lockOwnedByB.pid, procB.child.pid, 'B must own the newly acquired lock');
  assert.equal(procB.child.exitCode, null, 'B must still be alive');

  // 3. Resume A: A must NOT move/delete B's live lock and must fail with MAINTENANCE_LOCK_HELD
  writeText(aResume, 'GO');
  const resA = await procA.done;
  assert.notEqual(resA.code, 0, `A must fail when B holds live lock, got: ${JSON.stringify(resA)}`);
  assert.equal(resA.errJson?.code, 'MAINTENANCE_LOCK_HELD');
  assert.equal(resA.errJson?.holderPid, procB.child.pid);

  // 4. Verify B's lock is completely untouched and B is still alive
  assert.equal(fs.existsSync(lockFile), true, 'B lock file must still exist');
  const lockAfterA = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.equal(lockAfterA.pid, procB.child.pid);
  assert.equal(lockAfterA.ownerToken, lockOwnedByB.ownerToken);
  assert.equal(procB.child.exitCode, null);

  // 5. Resume B: B completes cleanly and releases its own handle-bound lock
  writeText(bHoldResume, 'GO');
  const resB = await procB.done;
  assert.equal(resB.code, 0, resB.rawErr);
  assert.equal(resB.outJson?.ok, true);
  assert.equal(fs.existsSync(lockFile), false, 'B must cleanly release its own lock on exit');
});

test('B-01 TOCTOU kernel-barrier race: A paused inside DELETE_IF_MATCH after handle open NEVER deletes B new lock', async (t) => {
  if (process.platform !== 'win32') return;
  const sb = makeSandbox('b01-kernel-delete-race');
  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  seedV173Install(targetDir, dataDir);

  const lockFile = path.join(dataDir, 'monitor', 'v2', 'maintenance.lock');
  const deadPid = getDeadPid();
  writeJson(lockFile, { txId: 'tx_stale_dead_002', pid: deadPid, reason: 'upgrade', startedAtMs: Date.now() - 10_000 });

  const aReady = path.join(sb, 'a-kdel-ready.marker');
  const aResume = path.join(sb, 'a-kdel-resume.marker');
  const bHoldReady = path.join(sb, 'b-kdel-hold-ready.marker');
  const bHoldResume = path.join(sb, 'b-kdel-hold-resume.marker');

  // 1. A opens stale lock handle, verifies volSerial+fileIndex+ctime+sha256, pauses right BEFORE SetFileInformationByHandle
  const procA = spawnRecoverChild(targetDir, dataDir, {
    HUB_INSTALLER_TEST_KERNEL_DELETE_READY_MARKER: aReady,
    HUB_INSTALLER_TEST_KERNEL_DELETE_RESUME_MARKER: aResume,
  });
  let procB = null;
  t.after(() => {
    try { procA.child.kill('SIGKILL'); } catch {}
    try { procB?.child.kill('SIGKILL'); } catch {}
    fs.rmSync(sb, { recursive: true, force: true });
  });

  await waitForFile(aReady);

  // 2. B deletes old stale lock (POSIX delete unlinks old entry while A holds old handle) and creates new lock
  procB = spawnRecoverChild(targetDir, dataDir, {
    HUB_INSTALLER_TEST_HOLD_READY_MARKER: bHoldReady,
    HUB_INSTALLER_TEST_HOLD_RESUME_MARKER: bHoldResume,
  });
  await waitForFile(bHoldReady);

  const lockOwnedByB = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.equal(lockOwnedByB.pid, procB.child.pid);

  // 3. Resume A: A's handle-bound delete operates ONLY on the already-unlinked old object; B's new lock is untouched
  writeText(aResume, 'GO');
  const resA = await procA.done;
  assert.notEqual(resA.code, 0, `A must fail with MAINTENANCE_LOCK_HELD, got: ${JSON.stringify(resA)}`);
  assert.equal(resA.errJson?.code, 'MAINTENANCE_LOCK_HELD');
  assert.equal(resA.errJson?.holderPid, procB.child.pid);

  const lockAfterA = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.equal(lockAfterA.ownerToken, lockOwnedByB.ownerToken);

  writeText(bHoldResume, 'GO');
  const resB = await procB.done;
  assert.equal(resB.code, 0, resB.rawErr);
  assert.equal(fs.existsSync(lockFile), false);
});

test('B-01 fail-closed: when win-lock-guard is disabled on Windows, installer refuses instead of racy fallback', (t) => {
  if (process.platform !== 'win32') return;
  const sb = makeSandbox('b01-guard-disabled');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const targetDir = path.join(sb, 'target');
  const dataDir = path.join(sb, 'data');
  seedV173Install(targetDir, dataDir);
  const lockFile = path.join(dataDir, 'monitor', 'v2', 'maintenance.lock');
  writeJson(lockFile, { txId: 'tx_guard_disabled', pid: getDeadPid(), reason: 'upgrade', startedAtMs: Date.now() });

  const res = spawnSync(process.execPath, ['--no-warnings', INSTALLER, '--recover', '--target', targetDir, '--data-dir', dataDir], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
    env: { ...process.env, CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD: '1' },
  });
  const errJson = JSON.parse(res.stderr.trim());
  assert.notEqual(res.status, 0);
  assert.equal(errJson.code, 'MAINTENANCE_LOCK_GUARD_UNAVAILABLE');
  assert.equal(fs.existsSync(lockFile), true, 'lock must remain untouched when guard is unavailable');
});

test('B-01 unified mcp_config.json lifecycle: Chinese+space paths, fresh/upgrade/recover/rollback, and empty lock fail-closed', (t) => {
  const sb = makeSandbox('b01-mcp-lifecycle');
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));

  const targetDir = path.join(sb, '中文 路径 plugin');
  const dataDir = path.join(sb, '中文 数据 dir');
  const pkgDir = path.join(sb, 'unified-pkg');
  const backupDir = path.join(sb, 'backup');

  // Seed legacy v1.7.3 with mcp_config.json
  seedV173Install(targetDir, dataDir);
  const oldMcpPath = path.join(targetDir, 'mcp_config.json');
  writeJson(oldMcpPath, {
    mcpServers: {
      'context-cache-server': {
        command: 'node',
        args: ['--no-warnings', path.join(targetDir, 'src', 'mcp', 'server.mjs')],
      },
    },
  });
  const oldMcpSha = sha256File(oldMcpPath);

  // Seed unified v2.0.0 package WITH mcp_config.template.json and src/mcp/server.mjs
  writeJson(path.join(pkgDir, 'package.json'), { name: 'antigravity-hub', version: '2.0.0', type: 'module' });
  writeJson(path.join(pkgDir, 'plugin.json'), { name: 'context-cache', version: '2.0.0' });
  writeJson(path.join(pkgDir, 'hooks.json'), { 'context-cache': {} });
  writeJson(path.join(pkgDir, 'mcp_config.template.json'), {
    mcpServers: {
      'context-cache-server': {
        command: 'node',
        args: ['--no-warnings', '{{SERVER_PATH}}'],
      },
    },
  });
  writeText(path.join(pkgDir, 'bin', 'ctx.mjs'), 'console.log("2.0.0");\n');
  writeText(path.join(pkgDir, 'src', 'mcp', 'server.mjs'), 'export const SERVER = "2.0.0";\n');
  writeText(path.join(pkgDir, 'src', 'core', 'marker.mjs'), 'export const VERSION = "2.0.0";\n');
  const files = {};
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name !== 'release-manifest.json') {
        files[path.relative(pkgDir, full).replace(/\\/g, '/')] = sha256File(full);
      }
    }
  };
  walk(pkgDir);
  writeJson(path.join(pkgDir, 'release-manifest.json'), {
    schemaVersion: 1,
    name: 'antigravity-hub',
    version: '2.0.0',
    zeroNodeModules: true,
    fileCount: Object.keys(files).length,
    files,
  });

  // 1. Upgrade into Chinese+space path generates & verifies mcp_config.json
  const up = runInstaller(['--package', pkgDir, '--target', targetDir, '--data-dir', dataDir, '--backup-dir', backupDir]);
  assert.equal(up.status, 0, up.stderr);
  assert.equal(up.stdoutJson?.mcpConfigGenerated?.generated, true);
  assert.equal(up.stdoutJson?.verifiedGeneratedFiles?.length, 1);
  const newMcpCfg = JSON.parse(fs.readFileSync(oldMcpPath, 'utf8'));
  assert.equal(newMcpCfg.mcpServers['context-cache-server'].args[1], path.join(targetDir, 'src', 'mcp', 'server.mjs'));
  assert.equal(fs.existsSync(newMcpCfg.mcpServers['context-cache-server'].args[1]), true);

  // 2. Rollback restores prior mcp_config.json byte-for-byte
  const rb = runInstaller(['--rollback', '--backup', backupDir, '--target', targetDir, '--data-dir', dataDir]);
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(sha256File(oldMcpPath), oldMcpSha);

  // 3. Recovery from VERIFIED crash with missing mcp_config.json MUST fail closed & roll back to .old
  const target2 = path.join(sb, 'target-missing-mcp');
  const data2 = path.join(sb, 'data-missing-mcp');
  const backup2 = path.join(sb, 'backup-missing-mcp');
  seedV173Install(target2, data2);
  writeJson(path.join(target2, 'mcp_config.json'), { mcpServers: { 'context-cache-server': { command: 'node', args: ['old'] } } });
  const crash = runInstaller([
    '--package', pkgDir, '--target', target2, '--data-dir', data2,
    '--backup-dir', backup2, '--inject-fail-stage', 'VERIFIED',
  ]);
  assert.notEqual(crash.status, 0);
  fs.unlinkSync(path.join(target2, 'mcp_config.json'));
  const rec = runInstaller(['--recover', '--target', target2, '--data-dir', data2]);
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(rec.stdoutJson?.action, 'rolled_back_incomplete_target_to_old_dir');
  assert.equal(rec.stdoutJson?.details?.targetVerifyCode, 'GENERATED_FILE_MISSING');
  assert.equal(JSON.parse(fs.readFileSync(path.join(target2, 'package.json'), 'utf8')).version, '1.7.3');

  // 4. Persistent 0-byte empty lock file still fails closed with MAINTENANCE_LOCK_CORRUPT after bounded retry
  const emptyTarget = path.join(sb, 'target-empty-lock');
  const emptyData = path.join(sb, 'data-empty-lock');
  seedV173Install(emptyTarget, emptyData);
  const emptyLock = path.join(emptyData, 'monitor', 'v2', 'maintenance.lock');
  writeText(emptyLock, '');
  const emptyRec = runInstaller(['--recover', '--target', emptyTarget, '--data-dir', emptyData]);
  assert.notEqual(emptyRec.status, 0);
  assert.equal(emptyRec.stderrJson?.code, 'MAINTENANCE_LOCK_CORRUPT');
  assert.equal(fs.existsSync(emptyLock), true);
});
