#!/usr/bin/env node
/**
 * R2-5 Transactional Installer, Upgrader, Crash Recovery & Data-Safe Rollback (Rev.1 §14.2).
 *
 * Hardened in Gate B remediation:
 *  - Exclusive atomic maintenance.lock acquisition ('wx'), PID liveness check, owner-token release,
 *    and fail-closed protection against concurrent --recover / --install / --rollback / --uninstall.
 *  - Strict transaction identity, targetDir, oldDir, stageDir, and backup ownership verification
 *    before recovery or rollback.
 *  - Never deletes the last valid old program (.old) before verifying full integrity of the new target.
 *  - Full stage coverage: PRE_BACKUP, STAGING, SWAPPING, VERIFIED, COMMITTED, RECOVERED + idempotent re-recovery.
 *  - Explicit expected-SHA-256 exception verification for preserved hooks.json while verifying 100% of remaining files.
 *  - Rollback & uninstall transaction/path/data-safety hardening.
 *
 * Compatible with parallel-qa `run-install-rollback-suite.mjs --mode external-installer`:
 *   Install/Upgrade:
 *     node scripts/install-hub.mjs --package <pkgDir> --target <installDir> --data-dir <dataDir> [--backup-dir <backupDir>]
 *   Rollback (NEVER deletes/overwrites post-upgrade Vault/reviews/governance/prompts/wallpapers/appearance/i18n):
 *     node scripts/install-hub.mjs --rollback --backup <backupDir> --target <installDir> --data-dir <dataDir>
 *   Recover interrupted transaction:
 *     node scripts/install-hub.mjs --recover --target <installDir> --data-dir <dataDir>
 *   Uninstall:
 *     node scripts/install-hub.mjs --uninstall [--desktop-only | --keep-data] --target <installDir> --data-dir <dataDir>
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  acquireWinLockGuardSessionDetailed,
  releaseWinLockGuardSessionIfIdle,
} from '../src/core/win-lock-guard.mjs';

const PROTECTED_DATA_DIRS = new Set([
  'projects',
  'reviews',
  'governance',
  'prompts',
  'relay',
  'wallpapers',
  'appearance',
  'i18n',
]);

const VALID_TX_STATES = new Set([
  'PRE_BACKUP',
  'STAGING',
  'SWAPPING',
  'VERIFIED',
  'COMMITTED',
  'RECOVERED',
]);

const INCOMPLETE_TX_STATES = new Set([
  'PRE_BACKUP',
  'STAGING',
  'SWAPPING',
  'VERIFIED',
]);

const ALLOWED_EXCEPTION_REL_PATHS = new Set(['hooks.json']);
const ALLOWED_GENERATED_REL_PATHS = new Set(['mcp_config.json']);
const MCP_TEMPLATE_REL_PATH = 'mcp_config.template.json';
const MCP_CONFIG_REL_PATH = 'mcp_config.json';

function makeError(code, message, extra = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(fp) {
  return sha256Buffer(fs.readFileSync(fp));
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(String(p || ''));
  const stripped = resolved.length > 3 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

function samePath(a, b) {
  if (!a || !b) return false;
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

function isAncestorPath(parentPath, childPath) {
  const parent = normalizePathForCompare(parentPath);
  const child = normalizePathForCompare(childPath);
  if (parent === child) return false;
  const sep = path.sep;
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child.startsWith(prefix);
}

function isFilesystemRoot(p) {
  const resolved = path.resolve(p);
  return normalizePathForCompare(path.parse(resolved).root) === normalizePathForCompare(resolved);
}

function assertSafeTargetAndDataDirs(targetDir, dataDir) {
  if (!targetDir || !dataDir) {
    throw makeError('INVALID_ARGS', 'targetDir and dataDir are required');
  }
  const resolvedTarget = path.resolve(targetDir);
  const resolvedData = path.resolve(dataDir);
  if (isFilesystemRoot(resolvedTarget)) {
    throw makeError('UNSAFE_TARGET_PATH', `Refusing to operate on filesystem root: ${resolvedTarget}`);
  }
  if (samePath(resolvedTarget, resolvedData)) {
    throw makeError('UNSAFE_TARGET_PATH', `targetDir must not equal dataDir: ${resolvedTarget}`);
  }
  if (isAncestorPath(resolvedTarget, resolvedData)) {
    throw makeError('UNSAFE_TARGET_PATH', `targetDir must not be an ancestor of dataDir: ${resolvedTarget}`);
  }
  if (isAncestorPath(resolvedData, resolvedTarget)) {
    throw makeError('UNSAFE_TARGET_PATH', `targetDir must not reside inside dataDir: ${resolvedTarget}`);
  }
}

function assertSafeBackupDir(backupDir, targetDir, dataDir) {
  if (!backupDir) return;
  const resolvedBackup = path.resolve(backupDir);
  if (isFilesystemRoot(resolvedBackup)) {
    throw makeError('UNSAFE_BACKUP_PATH', `Refusing to use filesystem root as backupDir: ${resolvedBackup}`);
  }
  if (samePath(resolvedBackup, targetDir) || isAncestorPath(resolvedBackup, targetDir)) {
    throw makeError('UNSAFE_BACKUP_PATH', `backupDir overlaps targetDir: ${resolvedBackup}`);
  }
  if (samePath(resolvedBackup, dataDir) || isAncestorPath(resolvedBackup, dataDir)) {
    throw makeError('UNSAFE_BACKUP_PATH', `backupDir overlaps dataDir: ${resolvedBackup}`);
  }
  for (const sub of PROTECTED_DATA_DIRS) {
    const protectedPath = path.join(path.resolve(dataDir), sub);
    if (samePath(resolvedBackup, protectedPath) || isAncestorPath(protectedPath, resolvedBackup)) {
      throw makeError('UNSAFE_BACKUP_PATH', `backupDir must not reside inside protected user data dir: ${resolvedBackup}`);
    }
  }
}

function listFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(full, base));
    else if (ent.isFile()) out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
  }
  return out;
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else if (ent.isFile()) {
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.copyFileSync(s, d);
    }
  }
}

function copyFileAtomic(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dst);
}

function makeTxId() {
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `tx_${ts}_${crypto.randomBytes(4).toString('hex')}`;
}

function isValidTxId(txId) {
  return typeof txId === 'string' && /^[a-zA-Z0-9_-]{6,80}$/.test(txId);
}

function writeJsonAtomic(fp, obj) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, fp);
}

function readJsonSafe(fp) {
  try {
    return fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  if (num === process.pid) return true;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

function parseArgs(argv) {
  const res = {
    mode: 'install',
    pkgDir: null,
    targetDir: null,
    dataDir: null,
    backupDir: null,
    desktopOnly: false,
    keepData: true,
    injectFailStage: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--rollback') res.mode = 'rollback';
    else if (a === '--recover') res.mode = 'recover';
    else if (a === '--uninstall') res.mode = 'uninstall';
    else if (a === '--desktop-only') res.desktopOnly = true;
    else if (a === '--keep-data') res.keepData = true;
    else if (a === '--package' && argv[i + 1]) res.pkgDir = path.resolve(argv[++i]);
    else if (a.startsWith('--package=')) res.pkgDir = path.resolve(a.slice(10));
    else if (a === '--target' && argv[i + 1]) res.targetDir = path.resolve(argv[++i]);
    else if (a.startsWith('--target=')) res.targetDir = path.resolve(a.slice(9));
    else if (a === '--data-dir' && argv[i + 1]) res.dataDir = path.resolve(argv[++i]);
    else if (a.startsWith('--data-dir=')) res.dataDir = path.resolve(a.slice(11));
    else if ((a === '--backup' || a === '--backup-dir') && argv[i + 1]) res.backupDir = path.resolve(argv[++i]);
    else if (a.startsWith('--backup=')) res.backupDir = path.resolve(a.slice(9));
    else if (a.startsWith('--backup-dir=')) res.backupDir = path.resolve(a.slice(13));
    else if (a === '--inject-fail-stage' && argv[i + 1]) res.injectFailStage = argv[++i];
    else if (a.startsWith('--inject-fail-stage=')) res.injectFailStage = a.slice(20);
  }
  return res;
}

function getMaintenancePaths(dataDir) {
  const v2Dir = path.join(dataDir, 'monitor', 'v2');
  return {
    v2Dir,
    maintLockFile: path.join(v2Dir, 'maintenance.lock'),
    txJournalFile: path.join(v2Dir, 'tx-journal.json'),
    endpointFile: path.join(v2Dir, 'daemon.endpoint.json'),
    tokenFile: path.join(v2Dir, 'daemon.token'),
  };
}

function getTxManifestSnapshotPath(v2Dir, txId) {
  return path.join(v2Dir, `tx-manifest.${txId}.json`);
}

function sleepSync(ms) {
  const waitMs = Math.max(1, Math.round(Number(ms) || 1));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      // bounded fallback
    }
  }
}

function waitTestBarrier(readyMarkerEnv, resumeMarkerEnv, timeoutMs = 15_000) {
  const readyFile = process.env[readyMarkerEnv];
  const resumeFile = process.env[resumeMarkerEnv];
  if (!readyFile || !resumeFile) return;
  try {
    fs.mkdirSync(path.dirname(readyFile), { recursive: true });
    fs.writeFileSync(readyFile, String(process.pid), 'utf8');
  } catch {}
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(resumeFile) && Date.now() < deadline) {
    sleepSync(10);
  }
}

function isHolderAlive(existing, guardSession) {
  const holderPid = Number(existing?.pid);
  if (!Number.isInteger(holderPid) || holderPid <= 0) return false;
  if (holderPid === process.pid) return true;
  if (guardSession) {
    const proc = guardSession.queryProcessIdentity(holderPid);
    if (proc.ok) {
      if (!proc.alive) return false;
      if (
        existing.processCreationTimeMs &&
        proc.creationTimeMs &&
        Math.abs(Number(proc.creationTimeMs) - Number(existing.processCreationTimeMs)) > 2000
      ) {
        return false; // PID was reused by a different process
      }
      return true;
    }
  }
  return isPidAlive(holderPid);
}

/**
 * Exclusive atomic maintenance.lock acquisition backed by Windows native handle protection
 * (src/core/win-lock-guard.mjs: CREATE_NEW with FILE_SHARE_READ only, handle-bound
 * DELETE_IF_MATCH via SetFileInformationByHandle, and handle-bound RELEASE_HOLD).
 *
 * Eliminates the inspect -> delete/rename TOCTOU race during concurrent stale-lock recovery:
 *  - While a live owner holds the lock, Windows kernel blocks any DELETE/RENAME on that lock file.
 *  - Stale-lock cleanup uses handle-bound DELETE_IF_MATCH (volume + fileIndex + creationTime + sha256)
 *    so a paused process can NEVER delete or move a newly acquired lock belonging to another process.
 *  - Release uses handle-bound RELEASE_HOLD so a process can NEVER unlink another process's lock.
 *  - Fail-closed on Windows if win-lock-guard is unavailable (never falls back to racy rename/unlink).
 */
function acquireMaintenanceLock(maintLockFile, { txId, reason, targetDir, dataDir = null, allowStaleTakeover = true }) {
  fs.mkdirSync(path.dirname(maintLockFile), { recursive: true });
  const ownerToken = crypto.randomBytes(16).toString('hex');

  if (process.platform === 'win32') {
    const guardRes = acquireWinLockGuardSessionDetailed(maintLockFile, { dataDir });
    if (!guardRes.ok || !guardRes.session) {
      throw makeError(
        'MAINTENANCE_LOCK_GUARD_UNAVAILABLE',
        `Windows native lock guard unavailable (${guardRes.reason || 'unknown'}: ${guardRes.detail || ''})`
      );
    }
    const guardSession = guardRes.session;
    const selfIdentity = guardSession.queryProcessIdentity(process.pid);
    const payload = {
      schemaVersion: 2,
      txId,
      ownerToken,
      pid: process.pid,
      processCreationTimeMs: selfIdentity?.ok ? selfIdentity.creationTimeMs : null,
      reason,
      targetDir: path.resolve(targetDir),
      startedAtMs: Date.now(),
    };
    const serialized = JSON.stringify(payload, null, 2);

    try {
      for (let attempt = 0; attempt < 15; attempt++) {
        const hold = guardSession.createHold(maintLockFile, serialized);
        if (hold.ok) {
          waitTestBarrier('HUB_INSTALLER_TEST_HOLD_READY_MARKER', 'HUB_INSTALLER_TEST_HOLD_RESUME_MARKER');
          return {
            lockFile: maintLockFile,
            ownerToken,
            payload,
            guardSession,
            holdId: hold.id,
            released: false,
          };
        }

        // Transient NTFS DELETE_PENDING window can return win32=5 (ERROR_ACCESS_DENIED) during CREATE_NEW.
        // Only retry if bounded re-inspection shows the path vanished or changed; persistent ACL denial fails closed.
        if (hold.win32Error === 5) {
          let transientResolved = false;
          for (let retry = 0; retry < 12; retry++) {
            sleepSync(Math.min(40, 5 + retry * 5));
            const recheck = guardSession.inspect(maintLockFile);
            if ((recheck.ok && !recheck.exists) || (!recheck.ok && recheck.busy)) {
              transientResolved = true;
              break;
            }
            if (recheck.ok && recheck.exists) {
              transientResolved = true;
              break;
            }
          }
          if (transientResolved) continue;
          throw makeError('MAINTENANCE_LOCK_IO_ERROR', `createHold failed (${hold.code}, win32=${hold.win32Error})`);
        }

        if (hold.code !== 'EEXIST' && hold.code !== 'EBUSY') {
          throw makeError('MAINTENANCE_LOCK_IO_ERROR', `createHold failed (${hold.code}, win32=${hold.win32Error})`);
        }

        let inspected = guardSession.inspect(maintLockFile);
        // Bounded retry for the tiny CREATE_NEW -> WriteFile window where FILE_SHARE_READ exposes 0 bytes
        // (or transient ACCESS_DENIED during concurrent DELETE_PENDING).
        let emptyRetryCount = 0;
        while (emptyRetryCount < 15) {
          if (inspected.ok && !inspected.exists) break;
          if (!inspected.ok && inspected.busy) break;
          const isEmptyFile = inspected.ok && inspected.exists && inspected.rawText.trim().length === 0;
          const isTransientAccessDenied = !inspected.ok && !inspected.busy && inspected.code === 'ERR' && inspected.raw?.endsWith(' 5');
          if (!isEmptyFile && !isTransientAccessDenied) break;
          emptyRetryCount += 1;
          sleepSync(Math.min(40, 5 + emptyRetryCount * 4));
          inspected = guardSession.inspect(maintLockFile);
        }

        if (inspected.ok && !inspected.exists) {
          continue; // Released concurrently, retry createHold
        }
        if (!inspected.ok && inspected.busy) {
          throw makeError(
            'MAINTENANCE_LOCK_HELD',
            `Maintenance lock is exclusively held by another live process (${maintLockFile})`
          );
        }
        if (!inspected.ok) {
          throw makeError('MAINTENANCE_LOCK_BUSY', `Cannot inspect existing maintenance.lock: ${inspected.code}`);
        }

        let existing = null;
        try {
          existing = JSON.parse(inspected.rawText);
        } catch {
          throw makeError('MAINTENANCE_LOCK_CORRUPT', `Existing maintenance.lock is unreadable/corrupt: ${maintLockFile}`);
        }

        if (!existing || typeof existing !== 'object' || !Number.isInteger(Number(existing.pid)) || Number(existing.pid) <= 0) {
          throw makeError('MAINTENANCE_LOCK_CORRUPT', `Existing maintenance.lock lacks valid pid: ${maintLockFile}`);
        }

        const holderPid = Number(existing.pid);
        if (isHolderAlive(existing, guardSession)) {
          throw makeError(
            'MAINTENANCE_LOCK_HELD',
            `Maintenance lock is held by live process pid=${holderPid} (txId=${existing.txId || 'unknown'}, reason=${existing.reason || 'unknown'})`,
            { holderPid, holderTxId: existing.txId || null, holderReason: existing.reason || null }
          );
        }

        if (!allowStaleTakeover) {
          throw makeError(
            'STALE_MAINTENANCE_LOCK',
            `Stale maintenance.lock found for dead pid=${holderPid}; run --recover first`,
            { holderPid, holderTxId: existing.txId || null }
          );
        }

        // Optional deterministic test barrier AFTER verifying stale lock and BEFORE handle-bound delete
        waitTestBarrier('HUB_INSTALLER_TEST_STALE_READY_MARKER', 'HUB_INSTALLER_TEST_STALE_RESUME_MARKER');

        // Handle-bound atomic delete: kernel verifies volSerial + fileIndex + creationTime + sha256
        // on the opened handle before SetFileInformationByHandle(POSIX delete).
        // If another process already replaced the lock with a live lock, kernel returns SHARING_VIOLATION
        // or fingerprint returns CHANGED — the new live lock is NEVER touched.
        const fingerprint = {
          volSerial: inspected.volSerial,
          fileIndexHi: inspected.fileIndexHi,
          fileIndexLo: inspected.fileIndexLo,
          creationTimeTicks: inspected.creationTimeTicks,
          sha256: inspected.sha256,
        };
        const delOpts = {
          delayMarker: process.env.HUB_INSTALLER_TEST_KERNEL_DELETE_READY_MARKER || '',
          resumeMarker: process.env.HUB_INSTALLER_TEST_KERNEL_DELETE_RESUME_MARKER || '',
        };
        let delRes = guardSession.deleteIfMatch(maintLockFile, fingerprint, delOpts);

        // Under NTFS, concurrent deletion can place the stale file into DELETE_PENDING, making
        // CreateFileW(GENERIC_READ | DELETE) return ERROR_ACCESS_DENIED (win32=5) briefly.
        // Re-inspect and retry ONLY while transient; real persistent ACL denial still fails closed.
        let delRetry = 0;
        while (!delRes.ok && delRes.status === 'ERR' && delRes.win32Error === 5 && delRetry < 10) {
          delRetry += 1;
          sleepSync(Math.min(40, 5 + delRetry * 5));
          const recheck = guardSession.inspect(maintLockFile);
          if (recheck.ok && !recheck.exists) {
            delRes = { ok: true, status: 'ENOENT' };
            break;
          }
          if (!recheck.ok && recheck.busy) {
            throw makeError(
              'MAINTENANCE_LOCK_HELD',
              `Maintenance lock is exclusively held by another live process (${maintLockFile})`
            );
          }
          const sameIdentity =
            recheck.ok &&
            recheck.exists &&
            recheck.volSerial === fingerprint.volSerial &&
            recheck.fileIndexHi === fingerprint.fileIndexHi &&
            recheck.fileIndexLo === fingerprint.fileIndexLo &&
            recheck.creationTimeTicks === fingerprint.creationTimeTicks &&
            recheck.sha256 === fingerprint.sha256;
          if (recheck.ok && recheck.exists && !sameIdentity) {
            delRes = { ok: false, status: 'CHANGED' };
            break;
          }
          delRes = guardSession.deleteIfMatch(maintLockFile, fingerprint, delOpts);
        }

        if (delRes.ok) {
          // DELETED / ALREADY_UNLINKED / ENOENT — retry createHold
          continue;
        }
        if (delRes.status === 'SHARING_VIOLATION' || delRes.status === 'CHANGED') {
          // A concurrent process acquired a new lock; loop to inspect it (will fail with MAINTENANCE_LOCK_HELD if live)
          continue;
        }
        throw makeError('MAINTENANCE_LOCK_IO_ERROR', `Failed to reclaim stale lock: ${delRes.status} (win32=${delRes.win32Error})`);
      }

      throw makeError('MAINTENANCE_LOCK_CONTENTION', `Failed to acquire maintenance.lock after retries: ${maintLockFile}`);
    } catch (err) {
      releaseWinLockGuardSessionIfIdle(guardSession);
      throw err;
    }
  }

  // Non-Windows POSIX fallback (not used on Windows)
  const payload = {
    schemaVersion: 2,
    txId,
    ownerToken,
    pid: process.pid,
    reason,
    targetDir: path.resolve(targetDir),
    startedAtMs: Date.now(),
  };
  const serialized = JSON.stringify(payload, null, 2);

  for (let attempt = 0; attempt < 3; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(maintLockFile, 'wx');
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      return {
        lockFile: maintLockFile,
        ownerToken,
        payload,
        guardSession: null,
        holdId: null,
        released: false,
      };
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
        try { fs.unlinkSync(maintLockFile); } catch {}
      }
      if (err?.code !== 'EEXIST') {
        throw makeError('MAINTENANCE_LOCK_IO_ERROR', err?.message || String(err));
      }
      const existing = readJsonSafe(maintLockFile);
      if (!existing || !Number.isInteger(Number(existing.pid)) || Number(existing.pid) <= 0) {
        throw makeError('MAINTENANCE_LOCK_CORRUPT', `Existing maintenance.lock is unreadable/corrupt: ${maintLockFile}`);
      }
      const holderPid = Number(existing.pid);
      if (isPidAlive(holderPid)) {
        throw makeError(
          'MAINTENANCE_LOCK_HELD',
          `Maintenance lock is held by live process pid=${holderPid}`,
          { holderPid, holderTxId: existing.txId || null, holderReason: existing.reason || null }
        );
      }
      if (!allowStaleTakeover) {
        throw makeError('STALE_MAINTENANCE_LOCK', `Stale maintenance.lock found for dead pid=${holderPid}; run --recover first`);
      }
      try { fs.unlinkSync(maintLockFile); } catch {}
    }
  }
  throw makeError('MAINTENANCE_LOCK_CONTENTION', `Failed to acquire maintenance.lock after retries: ${maintLockFile}`);
}

/**
 * Releases maintenance.lock via handle-bound RELEASE_HOLD on Windows (zero TOCTOU).
 */
function releaseMaintenanceLock(handle) {
  if (!handle || handle.released) return false;
  handle.released = true;
  if (handle.guardSession && handle.holdId) {
    try {
      const res = handle.guardSession.releaseHold(handle.holdId);
      return Boolean(res?.ok);
    } finally {
      releaseWinLockGuardSessionIfIdle(handle.guardSession);
    }
  }
  const cur = readJsonSafe(handle.lockFile);
  if (!cur) return false;
  if (cur.ownerToken !== handle.ownerToken || Number(cur.pid) !== process.pid) {
    return false;
  }
  try {
    fs.unlinkSync(handle.lockFile);
    return true;
  } catch {
    return false;
  }
}

/**
 * Simulates process crash: disconnects guard pipe WITHOUT deleting maintenance.lock
 * so the OS releases the file handle cleanly while leaving the lock file for --recover.
 */
function abandonMaintenanceLockForCrash(handle) {
  if (!handle || handle.released) return;
  handle.released = true;
  if (handle.guardSession) {
    handle.guardSession.forceClose();
  }
}

function resolvePackagePayloadRoot(pkgDir, manifest) {
  const payloadSubdir = path.join(pkgDir, 'payload');
  const fileKeys = Object.keys(manifest?.files || {});
  if (fileKeys.length === 0) return pkgDir;
  const firstNorm = fileKeys[0].replace(/\\/g, '/');
  const directExists = fs.existsSync(path.join(pkgDir, ...firstNorm.split('/')));
  const payloadExists = fs.existsSync(path.join(payloadSubdir, ...firstNorm.split('/')));
  if (!directExists && payloadExists && fs.existsSync(payloadSubdir)) {
    return payloadSubdir;
  }
  return pkgDir;
}

function buildHooksFileExceptions(hooksPreserved) {
  if (!hooksPreserved || !hooksPreserved.preserved) return {};
  const relPath = String(hooksPreserved.relPath || 'hooks.json').replace(/\\/g, '/');
  if (!ALLOWED_EXCEPTION_REL_PATHS.has(relPath)) {
    throw makeError('INVALID_MANIFEST_EXCEPTION', `Disallowed exception path: ${relPath}`);
  }
  if (!hooksPreserved.expectedSha256 || !/^[a-f0-9]{64}$/i.test(hooksPreserved.expectedSha256)) {
    throw makeError('INVALID_MANIFEST_EXCEPTION', `Missing valid expectedSha256 for preserved ${relPath}`);
  }
  return {
    [relPath]: {
      expectedSha256: hooksPreserved.expectedSha256.toLowerCase(),
      reason: hooksPreserved.reason || 'preserved_hooks',
      hooksMode: hooksPreserved.hooksMode || null,
    },
  };
}

function renderMcpConfigForTarget(stageDir, targetDir) {
  const tplPath = path.join(stageDir, MCP_TEMPLATE_REL_PATH);
  if (!fs.existsSync(tplPath)) {
    return { generated: false, relPath: null, expectedSha256: null, templateSha256: null, serverPath: null };
  }
  const serverPath = path.join(path.resolve(targetDir), 'src', 'mcp', 'server.mjs');
  const stagedServerPath = path.join(stageDir, 'src', 'mcp', 'server.mjs');
  if (!fs.existsSync(stagedServerPath)) {
    throw makeError('MCP_SERVER_MISSING', `Cannot generate mcp_config.json without src/mcp/server.mjs in stage: ${stagedServerPath}`);
  }
  let tplObj;
  let tplRaw;
  try {
    tplRaw = fs.readFileSync(tplPath, 'utf8');
    tplObj = JSON.parse(tplRaw);
  } catch (err) {
    throw makeError('MCP_CONFIG_TEMPLATE_INVALID', `Failed to parse ${MCP_TEMPLATE_REL_PATH}: ${err?.message || err}`);
  }
  if (!tplObj || typeof tplObj !== 'object' || !tplObj.mcpServers || typeof tplObj.mcpServers !== 'object') {
    throw makeError('MCP_CONFIG_TEMPLATE_INVALID', `${MCP_TEMPLATE_REL_PATH} is missing mcpServers object`);
  }
  let replacedCount = 0;
  for (const srv of Object.values(tplObj.mcpServers)) {
    if (srv && Array.isArray(srv.args)) {
      srv.args = srv.args.map((a) => {
        if (a === '{{SERVER_PATH}}') {
          replacedCount += 1;
          return serverPath;
        }
        return a;
      });
    }
  }
  const rendered = JSON.stringify(tplObj, null, 2) + '\n';
  if (replacedCount === 0 || rendered.includes('{{SERVER_PATH}}')) {
    throw makeError('MCP_CONFIG_TEMPLATE_INVALID', `${MCP_TEMPLATE_REL_PATH} failed {{SERVER_PATH}} substitution`);
  }
  const outPath = path.join(stageDir, MCP_CONFIG_REL_PATH);
  const tmpPath = `${outPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, rendered, 'utf8');
  fs.renameSync(tmpPath, outPath);
  return {
    generated: true,
    relPath: MCP_CONFIG_REL_PATH,
    expectedSha256: sha256Buffer(Buffer.from(rendered, 'utf8')).toLowerCase(),
    templateSha256: sha256Buffer(Buffer.from(tplRaw, 'utf8')).toLowerCase(),
    serverPath,
  };
}

function buildGeneratedFilesSpec(mcpConfigGenerated) {
  if (!mcpConfigGenerated || !mcpConfigGenerated.generated) return {};
  const relPath = String(mcpConfigGenerated.relPath || MCP_CONFIG_REL_PATH).replace(/\\/g, '/');
  if (!ALLOWED_GENERATED_REL_PATHS.has(relPath)) {
    throw makeError('INVALID_GENERATED_FILE', `Disallowed generated file path: ${relPath}`);
  }
  if (!mcpConfigGenerated.expectedSha256 || !/^[a-f0-9]{64}$/i.test(mcpConfigGenerated.expectedSha256)) {
    throw makeError('INVALID_GENERATED_FILE', `Missing valid expectedSha256 for generated ${relPath}`);
  }
  return {
    [relPath]: {
      expectedSha256: mcpConfigGenerated.expectedSha256.toLowerCase(),
      serverPath: mcpConfigGenerated.serverPath || null,
      templateSha256: mcpConfigGenerated.templateSha256 || null,
    },
  };
}

function verifyGeneratedMcpConfigContent(fullPath, spec) {
  let obj;
  let raw;
  try {
    raw = fs.readFileSync(fullPath, 'utf8');
    obj = JSON.parse(raw);
  } catch (err) {
    throw makeError('GENERATED_FILE_INVALID_JSON', `Generated ${MCP_CONFIG_REL_PATH} is invalid JSON: ${err?.message || err}`);
  }
  if (raw.includes('{{SERVER_PATH}}')) {
    throw makeError('GENERATED_FILE_PLACEHOLDER_UNRENDERED', `${MCP_CONFIG_REL_PATH} still contains {{SERVER_PATH}}`);
  }
  if (!obj || typeof obj !== 'object' || !obj.mcpServers || typeof obj.mcpServers !== 'object') {
    throw makeError('GENERATED_FILE_INVALID', `${MCP_CONFIG_REL_PATH} missing mcpServers`);
  }
  if (spec.serverPath) {
    let found = false;
    for (const srv of Object.values(obj.mcpServers)) {
      if (srv && Array.isArray(srv.args) && srv.args.some((a) => samePath(a, spec.serverPath))) {
        found = true;
      }
    }
    if (!found) {
      throw makeError('GENERATED_MCP_TARGET_MISMATCH', `${MCP_CONFIG_REL_PATH} does not reference expected serverPath: ${spec.serverPath}`);
    }
  }
}

function verifyDirectoryAgainstManifest(dir, manifest, {
  fileExceptions = {},
  generatedFiles = {},
  ignoreExtraFiles = new Set(['release-manifest.json', 'deploy-manifest.json']),
  rejectExtraFiles = false,
} = {}) {
  if (!manifest || typeof manifest !== 'object') {
    throw makeError('MANIFEST_INVALID', 'Manifest object is missing or invalid');
  }
  const files = manifest.files;
  if (!files || typeof files !== 'object' || Object.keys(files).length === 0) {
    throw makeError('MANIFEST_EMPTY', 'release-manifest.json has no files map');
  }
  if (manifest.zeroNodeModules === false) {
    throw makeError('NODE_MODULES_FORBIDDEN', 'release manifest violates zeroNodeModules');
  }
  if (fs.existsSync(path.join(dir, 'node_modules'))) {
    throw makeError('NODE_MODULES_FORBIDDEN', `node_modules found in ${dir}`);
  }

  const normalizedExpected = new Set();
  const verifiedExceptions = [];
  const verifiedGeneratedFiles = [];

  for (const [rel, expectedSpec] of Object.entries(files)) {
    const norm = rel.replace(/\\/g, '/');
    if (norm.includes('node_modules/') || norm.startsWith('../') || path.isAbsolute(norm)) {
      throw makeError('MANIFEST_PATH_FORBIDDEN', norm);
    }
    normalizedExpected.add(norm);
    const full = path.join(dir, ...norm.split('/'));
    if (!fs.existsSync(full)) {
      throw makeError('MANIFEST_FILE_MISSING', norm, { missingFile: norm });
    }
    const actualSha = sha256File(full).toLowerCase();
    const exc = fileExceptions[norm];
    if (exc) {
      if (!ALLOWED_EXCEPTION_REL_PATHS.has(norm)) {
        throw makeError('INVALID_MANIFEST_EXCEPTION', norm);
      }
      if (!exc.expectedSha256 || actualSha !== String(exc.expectedSha256).toLowerCase()) {
        throw makeError('MANIFEST_EXCEPTION_HASH_MISMATCH', `${norm} expected=${exc.expectedSha256} actual=${actualSha}`, { file: norm });
      }
      verifiedExceptions.push({ rel: norm, expectedSha256: actualSha, reason: exc.reason || null });
    } else {
      const wantSha = typeof expectedSpec === 'string' ? expectedSpec : expectedSpec?.sha256;
      if (!wantSha || actualSha !== String(wantSha).toLowerCase()) {
        throw makeError('MANIFEST_HASH_MISMATCH', norm, { file: norm });
      }
    }
  }

  for (const [rel, spec] of Object.entries(generatedFiles)) {
    const norm = rel.replace(/\\/g, '/');
    if (!ALLOWED_GENERATED_REL_PATHS.has(norm)) {
      throw makeError('INVALID_GENERATED_FILE', norm);
    }
    const full = path.join(dir, ...norm.split('/'));
    if (!fs.existsSync(full)) {
      throw makeError('GENERATED_FILE_MISSING', norm, { missingFile: norm });
    }
    const actualSha = sha256File(full).toLowerCase();
    if (!spec?.expectedSha256 || actualSha !== String(spec.expectedSha256).toLowerCase()) {
      throw makeError('GENERATED_FILE_HASH_MISMATCH', `${norm} expected=${spec?.expectedSha256} actual=${actualSha}`, { file: norm });
    }
    if (norm === MCP_CONFIG_REL_PATH) {
      verifyGeneratedMcpConfigContent(full, spec);
    }
    normalizedExpected.add(norm);
    verifiedGeneratedFiles.push({ rel: norm, expectedSha256: actualSha, serverPath: spec.serverPath || null });
  }

  if (rejectExtraFiles) {
    for (const f of listFiles(dir)) {
      if (ignoreExtraFiles.has(f.rel)) continue;
      if (!normalizedExpected.has(f.rel)) {
        throw makeError('MANIFEST_UNEXPECTED_FILE', f.rel, { file: f.rel });
      }
    }
  }

  return {
    ok: true,
    verifiedFiles: normalizedExpected.size,
    verifiedExceptions,
    verifiedGeneratedFiles,
  };
}

function verifyPackageManifest(pkgDir, options = {}) {
  const manifestPath = path.join(pkgDir, 'release-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw makeError('MANIFEST_MISSING', manifestPath);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw makeError('MANIFEST_INVALID_JSON', err?.message || String(err));
  }
  const payloadRoot = resolvePackagePayloadRoot(pkgDir, manifest);
  const check = verifyDirectoryAgainstManifest(payloadRoot, manifest, options);
  return { manifest, payloadRoot, manifestPath, check };
}

function checkTargetFilesWritable(targetDir) {
  if (!fs.existsSync(targetDir)) return { ok: true, locked: [] };
  const locked = [];
  for (const { full, rel } of listFiles(targetDir)) {
    if (PROTECTED_DATA_DIRS.has(rel.split('/')[0])) continue;
    let fd = null;
    try {
      fd = fs.openSync(full, 'r+');
    } catch (err) {
      if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') {
        locked.push({ rel, code: err.code });
      }
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  return { ok: locked.length === 0, locked };
}

async function stopDaemonGracefullyIfRunning(dataDir) {
  const { endpointFile, tokenFile } = getMaintenancePaths(dataDir);
  const ep = readJsonSafe(endpointFile);
  if (!ep?.port || !fs.existsSync(tokenFile)) return false;
  try {
    const tok = fs.readFileSync(tokenFile, 'utf8').trim();
    const res = await fetch(`http://127.0.0.1:${ep.port}/api/daemon/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-daemon-token': tok },
      body: JSON.stringify({ confirm: true, reason: 'maintenance' }),
      signal: AbortSignal.timeout(4000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function createBackup(targetDir, dataDir, backupDir, { txId }) {
  fs.mkdirSync(backupDir, { recursive: true });
  const programBackup = path.join(backupDir, 'program');
  const dataBackup = path.join(backupDir, 'data');
  const checksumLines = [];
  const hadExistingTarget = fs.existsSync(targetDir);

  if (hadExistingTarget) {
    if (fs.existsSync(programBackup)) {
      fs.rmSync(programBackup, { recursive: true, force: true });
    }
    copyTree(targetDir, programBackup);
    const files = listFiles(programBackup).sort((a, b) => a.rel.localeCompare(b.rel));
    for (const f of files) {
      checksumLines.push(`${sha256File(f.full)}  ${f.rel}`);
    }
  }

  // Backup config.json & legacy monitor/prefs.json ONLY (never duplicate bulk user Vault/wallpapers)
  const cfgPath = path.join(dataDir, 'config.json');
  if (fs.existsSync(cfgPath)) {
    fs.mkdirSync(dataBackup, { recursive: true });
    copyFileAtomic(cfgPath, path.join(dataBackup, 'config.json'));
  }
  const legacyPrefs = path.join(dataDir, 'monitor', 'prefs.json');
  if (fs.existsSync(legacyPrefs)) {
    const dst = path.join(dataBackup, 'monitor', 'prefs.json');
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    copyFileAtomic(legacyPrefs, dst);
  }

  const sumsPath = path.join(backupDir, 'BACKUP-SHA256SUMS.txt');
  const sumsContent = checksumLines.join('\n') + (checksumLines.length ? '\n' : '');
  const sumsTmp = `${sumsPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(sumsTmp, sumsContent, 'utf8');
  fs.renameSync(sumsTmp, sumsPath);

  const meta = {
    schemaVersion: 1,
    txId,
    targetDir: path.resolve(targetDir),
    dataDir: path.resolve(dataDir),
    hadExistingTarget,
    fileCount: checksumLines.length,
    sumsSha256: sha256Buffer(Buffer.from(sumsContent, 'utf8')),
    createdAtMs: Date.now(),
  };
  const metaPath = path.join(backupDir, 'BACKUP-META.json');
  writeJsonAtomic(metaPath, meta);

  return {
    backupDir: path.resolve(backupDir),
    sumsPath,
    metaPath,
    meta,
    fileCount: checksumLines.length,
    sumsSha256: meta.sumsSha256,
  };
}

function parseBackupSums(sumsPath) {
  if (!fs.existsSync(sumsPath)) {
    throw makeError('BACKUP_SUMS_MISSING', sumsPath);
  }
  const lines = fs.readFileSync(sumsPath, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const expected = new Map();
  for (const line of lines) {
    const m = /^([a-f0-9]{64})\s+(.+)$/i.exec(line);
    if (!m) throw makeError('BACKUP_SUMS_INVALID_LINE', line);
    const normRel = m[2].replace(/\\/g, '/');
    if (normRel.startsWith('../') || path.isAbsolute(normRel)) {
      throw makeError('BACKUP_PATH_FORBIDDEN', normRel);
    }
    expected.set(normRel, m[1].toLowerCase());
  }
  return expected;
}

function verifyTreeMatchesBackupSums(dir, sumsPath) {
  const expected = parseBackupSums(sumsPath);
  for (const [rel, wantSha] of expected.entries()) {
    const fp = path.join(dir, ...rel.split('/'));
    if (!fs.existsSync(fp)) {
      throw makeError('BACKUP_FILE_MISSING', rel);
    }
    const actual = sha256File(fp).toLowerCase();
    if (actual !== wantSha) {
      throw makeError('BACKUP_HASH_MISMATCH', rel);
    }
  }
  const actualFiles = listFiles(dir);
  for (const f of actualFiles) {
    if (!expected.has(f.rel)) {
      throw makeError('BACKUP_UNEXPECTED_FILE', f.rel);
    }
  }
  return { ok: true, verifiedFiles: expected.size };
}

function verifyBackupOwnershipAndSums(backupDir, { expectedTargetDir = null, expectedDataDir = null, expectedTxId = null, expectedSumsSha256 = null } = {}) {
  const resolvedBackup = path.resolve(backupDir);
  const sumsPath = path.join(resolvedBackup, 'BACKUP-SHA256SUMS.txt');
  if (!fs.existsSync(sumsPath)) {
    throw makeError('BACKUP_SUMS_MISSING', sumsPath);
  }
  const metaPath = path.join(resolvedBackup, 'BACKUP-META.json');
  const meta = readJsonSafe(metaPath);
  if (meta) {
    if (expectedTargetDir && meta.targetDir && !samePath(meta.targetDir, expectedTargetDir)) {
      throw makeError('BACKUP_TARGET_MISMATCH', `backup targetDir=${meta.targetDir} != expected=${expectedTargetDir}`);
    }
    if (expectedDataDir && meta.dataDir && !samePath(meta.dataDir, expectedDataDir)) {
      throw makeError('BACKUP_DATA_DIR_MISMATCH', `backup dataDir=${meta.dataDir} != expected=${expectedDataDir}`);
    }
    if (expectedTxId && meta.txId && meta.txId !== expectedTxId) {
      throw makeError('BACKUP_TX_MISMATCH', `backup txId=${meta.txId} != expected=${expectedTxId}`);
    }
  }

  const actualSumsSha = sha256File(sumsPath).toLowerCase();
  if (expectedSumsSha256 && actualSumsSha !== String(expectedSumsSha256).toLowerCase()) {
    throw makeError('BACKUP_SUMS_TAMPERED', 'BACKUP-SHA256SUMS.txt digest does not match transaction journal');
  }
  if (meta?.sumsSha256 && actualSumsSha !== String(meta.sumsSha256).toLowerCase()) {
    throw makeError('BACKUP_SUMS_TAMPERED', 'BACKUP-SHA256SUMS.txt digest does not match BACKUP-META.json');
  }

  const expected = parseBackupSums(sumsPath);
  const progDir = path.join(resolvedBackup, 'program');
  if (expected.size === 0) {
    if (fs.existsSync(progDir) && listFiles(progDir).length > 0) {
      throw makeError('BACKUP_UNEXPECTED_FILE', 'program/ contains files not listed in empty BACKUP-SHA256SUMS.txt');
    }
    return { ok: true, verifiedFiles: 0, meta, programDir: progDir };
  }

  if (fs.existsSync(progDir)) {
    const res = verifyTreeMatchesBackupSums(progDir, sumsPath);
    return { ...res, meta, programDir: progDir };
  }

  // Legacy flat backup compatibility
  for (const [rel, wantSha] of expected.entries()) {
    const fp = path.join(resolvedBackup, ...rel.split('/'));
    if (!fs.existsSync(fp)) throw makeError('BACKUP_FILE_MISSING', rel);
    const actual = sha256File(fp).toLowerCase();
    if (actual !== wantSha) throw makeError('BACKUP_HASH_MISMATCH', rel);
  }
  return { ok: true, verifiedFiles: expected.size, meta, programDir: resolvedBackup };
}

function preserveExistingHooksMode(oldTargetDir, dataDir, stageDir) {
  const oldHooks = path.join(oldTargetDir, 'hooks.json');
  const newHooks = path.join(stageDir, 'hooks.json');
  if (!fs.existsSync(oldHooks) || !fs.existsSync(newHooks)) {
    return { preserved: false, relPath: null, expectedSha256: null, packageSha256: null, hooksMode: null, relayEnabled: false, reason: null };
  }
  const cfg = readJsonSafe(path.join(dataDir, 'config.json'));
  const relayCfg = readJsonSafe(path.join(dataDir, 'relay', 'config.json'));
  const oldHooksJson = readJsonSafe(oldHooks);
  const hooksModeActive = cfg?.hooksMode === 'session_start_only' || cfg?.hooksMode === 'legacy_full';
  const relayEnabled = relayCfg?.enabled === true;
  const oldHasRelayBlock = Boolean(oldHooksJson && typeof oldHooksJson === 'object' && oldHooksJson['antigravity-hub-relay']);

  // Preserve hooks.json when config.json records an active hooksMode OR relay/config.json has enabled=true
  // (including hooksMode='off' + relay=true so standalone experimental relay hooks survive upgrades).
  if (hooksModeActive || (relayEnabled && oldHasRelayBlock) || relayEnabled) {
    const packageSha256 = sha256File(newHooks).toLowerCase();
    const expectedSha256 = sha256File(oldHooks).toLowerCase();
    copyFileAtomic(oldHooks, newHooks);
    const actualSha256 = sha256File(newHooks).toLowerCase();
    if (actualSha256 !== expectedSha256) {
      throw makeError('HOOKS_PRESERVE_HASH_MISMATCH', 'Preserved hooks.json digest mismatch immediately after copy');
    }
    const reason = hooksModeActive && relayEnabled
      ? `config_hooks_mode:${cfg.hooksMode}+relay_enabled`
      : hooksModeActive
        ? `config_hooks_mode:${cfg.hooksMode}`
        : 'relay_config_enabled';
    return {
      preserved: true,
      relPath: 'hooks.json',
      reason,
      hooksMode: cfg?.hooksMode || 'off',
      relayEnabled,
      expectedSha256,
      packageSha256,
    };
  }
  return { preserved: false, relPath: null, expectedSha256: null, packageSha256: null, hooksMode: null, relayEnabled: false, reason: null };
}

function readJsonStrictIfExists(fp, errorCode) {
  if (!fs.existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      throw makeError(errorCode, `JSON root is not an object: ${fp}`);
    }
    return parsed;
  } catch (err) {
    if (err?.code === errorCode) throw err;
    throw makeError(errorCode, `Corrupt JSON in ${fp}: ${err?.message || err}`);
  }
}

function assertNoIncompleteTransaction(txJournalFile, modeLabel) {
  const j = readJsonStrictIfExists(txJournalFile, 'TX_JOURNAL_CORRUPT');
  if (!j) return;
  if (INCOMPLETE_TX_STATES.has(j.state)) {
    throw makeError(
      'INCOMPLETE_TRANSACTION_REQUIRES_RECOVER',
      `Cannot run ${modeLabel} while transaction ${j.txId || 'unknown'} is in state ${j.state}; run --recover first`,
      { pendingTxId: j.txId || null, pendingState: j.state }
    );
  }
}

function hasIncompleteOrCorruptJournal(txJournalFile) {
  if (!fs.existsSync(txJournalFile)) return false;
  try {
    const j = JSON.parse(fs.readFileSync(txJournalFile, 'utf8'));
    return !j || typeof j !== 'object' || INCOMPLETE_TX_STATES.has(j.state);
  } catch {
    return true;
  }
}

function validateTxJournalIdentity(j, cliTargetDir, cliDataDir) {
  if (!j || typeof j !== 'object') {
    throw makeError('TX_JOURNAL_INVALID', 'Transaction journal is not a valid JSON object');
  }
  if (!isValidTxId(j.txId)) {
    throw makeError('TX_JOURNAL_INVALID', `Invalid txId in journal: ${j.txId}`);
  }
  if (!VALID_TX_STATES.has(j.state)) {
    throw makeError('TX_JOURNAL_INVALID', `Unknown transaction state: ${j.state}`);
  }
  if (!j.targetDir || !samePath(j.targetDir, cliTargetDir)) {
    throw makeError(
      'TX_TARGET_MISMATCH',
      `Journal targetDir (${j.targetDir}) does not match requested targetDir (${cliTargetDir})`
    );
  }
  if (j.dataDir && !samePath(j.dataDir, cliDataDir)) {
    throw makeError(
      'TX_DATA_DIR_MISMATCH',
      `Journal dataDir (${j.dataDir}) does not match requested dataDir (${cliDataDir})`
    );
  }
  const resolvedTarget = path.resolve(cliTargetDir);
  const expectedStageDir = `${resolvedTarget}.stage.${j.txId}`;
  const expectedOldDir = `${resolvedTarget}.old.${j.txId}`;
  if (j.stageDir && !samePath(j.stageDir, expectedStageDir)) {
    throw makeError('TX_STAGE_DIR_MISMATCH', `Journal stageDir (${j.stageDir}) does not belong to txId=${j.txId}`);
  }
  if (j.oldDir && !samePath(j.oldDir, expectedOldDir)) {
    throw makeError('TX_OLD_DIR_MISMATCH', `Journal oldDir (${j.oldDir}) does not belong to txId=${j.txId}`);
  }
  if (j.backupDir) {
    assertSafeBackupDir(j.backupDir, cliTargetDir, cliDataDir);
  }
  return { expectedStageDir, expectedOldDir };
}

function loadManifestForRecovery(j, cliTargetDir, v2Dir) {
  // 1. Prefer immutable transaction manifest snapshot stored under monitor/v2
  const snapshotPath = j.manifestSnapshotPath || getTxManifestSnapshotPath(v2Dir, j.txId);
  if (snapshotPath && fs.existsSync(snapshotPath)) {
    const resolvedV2 = path.resolve(v2Dir);
    const resolvedSnap = path.resolve(snapshotPath);
    if (!isAncestorPath(resolvedV2, resolvedSnap)) {
      throw makeError('TX_MANIFEST_PATH_FORBIDDEN', `Manifest snapshot outside monitor/v2: ${snapshotPath}`);
    }
    const raw = fs.readFileSync(resolvedSnap, 'utf8');
    if (j.manifestSha256) {
      const actualSha = sha256Buffer(Buffer.from(raw, 'utf8')).toLowerCase();
      if (actualSha !== String(j.manifestSha256).toLowerCase()) {
        throw makeError('TX_MANIFEST_TAMPERED', 'Transaction manifest snapshot SHA-256 mismatch');
      }
    }
    return { manifest: JSON.parse(raw), source: 'tx_snapshot', path: resolvedSnap };
  }

  // 2. Fallback to release-manifest.json inside targetDir (e.g. mid-swap crash before cleanup)
  const targetManifestPath = path.join(cliTargetDir, 'release-manifest.json');
  if (fs.existsSync(targetManifestPath)) {
    const raw = fs.readFileSync(targetManifestPath, 'utf8');
    if (j.manifestSha256 && sha256Buffer(Buffer.from(raw, 'utf8')).toLowerCase() !== String(j.manifestSha256).toLowerCase()) {
      return { manifest: null, source: 'target_manifest_tampered', path: targetManifestPath };
    }
    try {
      return { manifest: JSON.parse(raw), source: 'target_dir', path: targetManifestPath };
    } catch {
      return { manifest: null, source: 'target_manifest_invalid', path: targetManifestPath };
    }
  }

  // 3. Fallback to original pkgDir/release-manifest.json if recorded
  if (j.pkgDir) {
    const pkgManifestPath = path.join(j.pkgDir, 'release-manifest.json');
    if (fs.existsSync(pkgManifestPath)) {
      const raw = fs.readFileSync(pkgManifestPath, 'utf8');
      if (!j.manifestSha256 || sha256Buffer(Buffer.from(raw, 'utf8')).toLowerCase() === String(j.manifestSha256).toLowerCase()) {
        try {
          return { manifest: JSON.parse(raw), source: 'pkg_dir', path: pkgManifestPath };
        } catch {
          return { manifest: null, source: 'pkg_manifest_invalid', path: pkgManifestPath };
        }
      }
    }
  }

  return { manifest: null, source: 'missing', path: null };
}

function tryVerifyInstalledTarget(targetDir, manifestInfo, hooksPreserved, mcpConfigGenerated = null) {
  if (!fs.existsSync(targetDir)) {
    return { ok: false, code: 'TARGET_MISSING', error: 'Target directory does not exist' };
  }
  if (!manifestInfo?.manifest) {
    return { ok: false, code: 'MANIFEST_UNAVAILABLE', error: `Cannot verify target integrity (${manifestInfo?.source || 'missing'})` };
  }
  try {
    const fileExceptions = buildHooksFileExceptions(hooksPreserved);
    const hasTemplate = Boolean(manifestInfo.manifest?.files?.[MCP_TEMPLATE_REL_PATH]);
    if (hasTemplate && !mcpConfigGenerated?.generated) {
      throw makeError('GENERATED_FILE_MISSING', `${MCP_CONFIG_REL_PATH} generation record missing for unified package`);
    }
    const generatedFiles = buildGeneratedFilesSpec(mcpConfigGenerated);
    const res = verifyDirectoryAgainstManifest(targetDir, manifestInfo.manifest, {
      fileExceptions,
      generatedFiles,
      ignoreExtraFiles: new Set(['release-manifest.json', 'deploy-manifest.json']),
      rejectExtraFiles: false,
    });
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, code: err?.code || 'TARGET_VERIFY_FAILED', error: err?.message || String(err) };
  }
}

function isOldDirValidAgainstBackup(oldDir, j, cliTargetDir, cliDataDir) {
  if (!oldDir || !fs.existsSync(oldDir)) return { ok: false, reason: 'old_dir_missing' };
  if (!j.backupDir) return { ok: true, reason: 'no_backup_dir_recorded' };
  const sumsPath = path.join(j.backupDir, 'BACKUP-SHA256SUMS.txt');
  if (!fs.existsSync(sumsPath)) return { ok: true, reason: 'no_backup_sums_present' };
  try {
    // Also verify backup ownership if metadata is present
    const meta = readJsonSafe(path.join(j.backupDir, 'BACKUP-META.json'));
    if (meta && meta.targetDir && !samePath(meta.targetDir, cliTargetDir)) {
      return { ok: false, reason: 'backup_target_mismatch' };
    }
    if (meta && meta.txId && meta.txId !== j.txId) {
      return { ok: false, reason: 'backup_tx_mismatch' };
    }
    if (meta && meta.dataDir && !samePath(meta.dataDir, cliDataDir)) {
      return { ok: false, reason: 'backup_data_dir_mismatch' };
    }
    verifyTreeMatchesBackupSums(oldDir, sumsPath);
    return { ok: true, reason: 'matched_backup_sums' };
  } catch (err) {
    return { ok: false, reason: err?.code || 'old_dir_mismatch', error: err?.message || String(err) };
  }
}

function restoreTargetFromBackupSafe(backupDir, targetDir, { expectedTargetDir, expectedDataDir, expectedTxId, expectedSumsSha256, txId }) {
  const verified = verifyBackupOwnershipAndSums(backupDir, {
    expectedTargetDir,
    expectedDataDir,
    expectedTxId,
    expectedSumsSha256,
  });
  const sumsPath = path.join(backupDir, 'BACKUP-SHA256SUMS.txt');
  const stageDir = `${path.resolve(targetDir)}.restore.${txId}.${crypto.randomBytes(3).toString('hex')}`;
  const displacedDir = `${path.resolve(targetDir)}.broken.${txId}.${crypto.randomBytes(3).toString('hex')}`;

  if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
  try {
    if (verified.verifiedFiles > 0) {
      copyTree(verified.programDir, stageDir);
      verifyTreeMatchesBackupSums(stageDir, sumsPath);
    } else {
      fs.mkdirSync(stageDir, { recursive: true });
    }

    const hadTarget = fs.existsSync(targetDir);
    if (hadTarget) {
      fs.renameSync(targetDir, displacedDir);
    }
    try {
      fs.renameSync(stageDir, targetDir);
    } catch (swapErr) {
      if (hadTarget && !fs.existsSync(targetDir) && fs.existsSync(displacedDir)) {
        try { fs.renameSync(displacedDir, targetDir); } catch {}
      }
      throw swapErr;
    }

    if (verified.verifiedFiles > 0) {
      verifyTreeMatchesBackupSums(targetDir, sumsPath);
    }
    if (fs.existsSync(displacedDir)) {
      fs.rmSync(displacedDir, { recursive: true, force: true });
    }
    return { ok: true, verifiedFiles: verified.verifiedFiles };
  } finally {
    if (fs.existsSync(stageDir)) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function cleanupTxManifestSnapshot(j, v2Dir) {
  const snap = j?.manifestSnapshotPath || (j?.txId ? getTxManifestSnapshotPath(v2Dir, j.txId) : null);
  if (snap && fs.existsSync(snap)) {
    try { fs.unlinkSync(snap); } catch {}
  }
}

async function runInstall(cli) {
  if (!cli.pkgDir || !cli.targetDir || !cli.dataDir) {
    throw makeError('USAGE_ERROR', 'Usage: install-hub.mjs --package <pkgDir> --target <installDir> --data-dir <dataDir> [--backup-dir <backupDir>]');
  }
  assertSafeTargetAndDataDirs(cli.targetDir, cli.dataDir);

  const mp = getMaintenancePaths(cli.dataDir);
  const txId = makeTxId();
  const backupDir = cli.backupDir || path.join(path.dirname(cli.targetDir), `.backup-${txId}`);
  assertSafeBackupDir(backupDir, cli.targetDir, cli.dataDir);

  const stageDir = `${cli.targetDir}.stage.${txId}`;
  const oldDir = `${cli.targetDir}.old.${txId}`;
  const manifestSnapshotPath = getTxManifestSnapshotPath(mp.v2Dir, txId);

  // Stage 0: Verify release-manifest.json BEFORE acquiring lock or touching anything
  const { manifest, payloadRoot, manifestPath } = verifyPackageManifest(cli.pkgDir);

  // Stage 1: Exclusive atomic maintenance.lock acquisition
  // If a dead lock coexists with an incomplete/corrupt tx-journal, refuse takeover so --recover handles both atomically.
  const lockHandle = acquireMaintenanceLock(mp.maintLockFile, {
    txId,
    reason: 'upgrade',
    targetDir: cli.targetDir,
    dataDir: cli.dataDir,
    allowStaleTakeover: !hasIncompleteOrCorruptJournal(mp.txJournalFile),
  });

  let keepLockForRecovery = false;
  try {
    assertNoIncompleteTransaction(mp.txJournalFile, 'install');

    // Stage 2: Gracefully stop daemon & preflight target file locks
    await stopDaemonGracefullyIfRunning(cli.dataDir);
    const lockChk = checkTargetFilesWritable(cli.targetDir);
    if (!lockChk.ok) {
      throw makeError(
        'TARGET_FILES_IN_USE',
        lockChk.locked.map((x) => x.rel).join(', '),
        { locked: lockChk.locked }
      );
    }

    // Stage 3: Immutable backup & tx-journal PRE_BACKUP
    const hadExistingTarget = fs.existsSync(cli.targetDir);
    const backup = createBackup(cli.targetDir, cli.dataDir, backupDir, { txId });
    const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
    const manifestSha256 = sha256Buffer(Buffer.from(manifestRaw, 'utf8')).toLowerCase();
    fs.mkdirSync(mp.v2Dir, { recursive: true });
    copyFileAtomic(manifestPath, manifestSnapshotPath);

    const baseJournal = {
      schemaVersion: 2,
      txId,
      state: 'PRE_BACKUP',
      pkgDir: cli.pkgDir,
      targetDir: cli.targetDir,
      dataDir: cli.dataDir,
      backupDir: backup.backupDir,
      backupSumsSha256: backup.sumsSha256,
      stageDir,
      oldDir,
      hadExistingTarget,
      manifestSnapshotPath,
      manifestSha256,
      hooksPreserved: { preserved: false, relPath: null, expectedSha256: null, packageSha256: null, hooksMode: null, reason: null },
      startedAtMs: Date.now(),
    };
    writeJsonAtomic(mp.txJournalFile, baseJournal);
    if (cli.injectFailStage === 'PRE_BACKUP') {
      keepLockForRecovery = true;
      throw makeError('INJECTED_FAIL_PRE_BACKUP', 'Injected crash at PRE_BACKUP');
    }

    // Stage 4: Stage files into sibling dir on same volume & verify 100% of files (including Hooks exception)
    fs.mkdirSync(path.dirname(cli.targetDir), { recursive: true });
    if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
    copyTree(payloadRoot, stageDir);
    // Ensure release-manifest.json is present in stageDir for post-swap verification
    if (!fs.existsSync(path.join(stageDir, 'release-manifest.json'))) {
      copyFileAtomic(manifestPath, path.join(stageDir, 'release-manifest.json'));
    }
    verifyDirectoryAgainstManifest(stageDir, manifest, {
      ignoreExtraFiles: new Set(['release-manifest.json']),
      rejectExtraFiles: true,
    });

    const hooksPreserved = preserveExistingHooksMode(cli.targetDir, cli.dataDir, stageDir);
    const fileExceptions = buildHooksFileExceptions(hooksPreserved);
    const mcpConfigGenerated = renderMcpConfigForTarget(stageDir, cli.targetDir);
    const generatedFiles = buildGeneratedFilesSpec(mcpConfigGenerated);
    // Re-verify ALL files in stageDir after hooks preservation & mcp_config.json rendering
    verifyDirectoryAgainstManifest(stageDir, manifest, {
      fileExceptions,
      generatedFiles,
      ignoreExtraFiles: new Set(['release-manifest.json']),
      rejectExtraFiles: true,
    });

    const stagingJournal = {
      ...baseJournal,
      state: 'STAGING',
      hooksPreserved,
      mcpConfigGenerated,
      updatedAtMs: Date.now(),
    };
    writeJsonAtomic(mp.txJournalFile, stagingJournal);
    if (cli.injectFailStage === 'STAGING') {
      keepLockForRecovery = true;
      throw makeError('INJECTED_FAIL_STAGING', 'Injected crash at STAGING');
    }

    // Stage 5: Swap old -> .old, stage -> target
    const swappingJournal = {
      ...stagingJournal,
      state: 'SWAPPING',
      updatedAtMs: Date.now(),
    };
    writeJsonAtomic(mp.txJournalFile, swappingJournal);

    if (hadExistingTarget) {
      fs.renameSync(cli.targetDir, oldDir);
    }
    if (cli.injectFailStage === 'SWAPPING') {
      keepLockForRecovery = true;
      throw makeError('INJECTED_FAIL_SWAPPING', 'Injected crash at SWAPPING');
    }
    fs.renameSync(stageDir, cli.targetDir);

    // Stage 6: Post-swap full integrity verification (NEVER skip when hooksPreserved.preserved is true!)
    const targetVerification = verifyDirectoryAgainstManifest(cli.targetDir, manifest, {
      fileExceptions,
      generatedFiles,
      ignoreExtraFiles: new Set(['release-manifest.json', 'deploy-manifest.json']),
      rejectExtraFiles: true,
    });

    const verifiedJournal = {
      ...swappingJournal,
      state: 'VERIFIED',
      verifiedFiles: targetVerification.verifiedFiles,
      verifiedExceptions: targetVerification.verifiedExceptions,
      verifiedGeneratedFiles: targetVerification.verifiedGeneratedFiles,
      verifiedAtMs: Date.now(),
    };
    writeJsonAtomic(mp.txJournalFile, verifiedJournal);
    if (cli.injectFailStage === 'VERIFIED') {
      keepLockForRecovery = true;
      throw makeError('INJECTED_FAIL_VERIFIED', 'Injected crash at VERIFIED');
    }

    // Stage 7: Commit — remove duplicate release-manifest.json, write deploy-manifest.json, record COMMITTED
    const installedManifest = path.join(cli.targetDir, 'release-manifest.json');
    if (fs.existsSync(installedManifest)) {
      fs.unlinkSync(installedManifest);
    }
    writeJsonAtomic(path.join(cli.targetDir, 'deploy-manifest.json'), {
      txId,
      version: manifest.version || '2.0.0',
      installedAt: new Date().toISOString(),
      backupDir: backup.backupDir,
      hooksPreserved,
      mcpConfigGenerated,
      verifiedFiles: targetVerification.verifiedFiles,
      verifiedExceptions: targetVerification.verifiedExceptions,
      verifiedGeneratedFiles: targetVerification.verifiedGeneratedFiles,
    });
    const committedJournal = {
      ...verifiedJournal,
      state: 'COMMITTED',
      committedAtMs: Date.now(),
    };
    writeJsonAtomic(mp.txJournalFile, committedJournal);
    if (cli.injectFailStage === 'COMMITTED') {
      keepLockForRecovery = true;
      throw makeError('INJECTED_FAIL_COMMITTED', 'Injected crash at COMMITTED before cleanup');
    }

    // Stage 8: Safe cleanup ONLY after VERIFIED + COMMITTED
    if (fs.existsSync(oldDir)) {
      fs.rmSync(oldDir, { recursive: true, force: true });
    }
    cleanupTxManifestSnapshot(committedJournal, mp.v2Dir);

    return {
      ok: true,
      txId,
      state: 'COMMITTED',
      backupDir: backup.backupDir,
      targetDir: cli.targetDir,
      hooksPreserved,
      mcpConfigGenerated,
      verifiedFiles: targetVerification.verifiedFiles,
      verifiedExceptions: targetVerification.verifiedExceptions,
      verifiedGeneratedFiles: targetVerification.verifiedGeneratedFiles,
      backupFiles: backup.fileCount,
    };
  } catch (err) {
    const j = readJsonSafe(mp.txJournalFile);
    if (j && j.txId === txId && INCOMPLETE_TX_STATES.has(j.state)) {
      keepLockForRecovery = true;
    }
    // Never delete stageDir when simulating a crash at STAGING/SWAPPING so --recover tests observe real leftovers
    if (!keepLockForRecovery && fs.existsSync(stageDir) && fs.existsSync(cli.targetDir)) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    }
    throw err;
  } finally {
    if (keepLockForRecovery) {
      abandonMaintenanceLockForCrash(lockHandle);
    } else {
      releaseMaintenanceLock(lockHandle);
    }
  }
}

async function runRollback(cli) {
  if (!cli.backupDir || !cli.targetDir || !cli.dataDir) {
    throw makeError('USAGE_ERROR', 'Usage: install-hub.mjs --rollback --backup <backupDir> --target <installDir> --data-dir <dataDir>');
  }
  assertSafeTargetAndDataDirs(cli.targetDir, cli.dataDir);
  assertSafeBackupDir(cli.backupDir, cli.targetDir, cli.dataDir);

  const mp = getMaintenancePaths(cli.dataDir);
  const txId = makeTxId();
  const lockHandle = acquireMaintenanceLock(mp.maintLockFile, {
    txId,
    reason: 'rollback',
    targetDir: cli.targetDir,
    dataDir: cli.dataDir,
    allowStaleTakeover: !hasIncompleteOrCorruptJournal(mp.txJournalFile),
  });

  try {
    assertNoIncompleteTransaction(mp.txJournalFile, 'rollback');
    await stopDaemonGracefullyIfRunning(cli.dataDir);

    const lockChk = checkTargetFilesWritable(cli.targetDir);
    if (!lockChk.ok) {
      throw makeError(
        'TARGET_FILES_IN_USE',
        lockChk.locked.map((x) => x.rel).join(', '),
        { locked: lockChk.locked }
      );
    }

    const verified = verifyBackupOwnershipAndSums(cli.backupDir, {
      expectedTargetDir: cli.targetDir,
      expectedDataDir: cli.dataDir,
    });
    const sumsPath = path.join(cli.backupDir, 'BACKUP-SHA256SUMS.txt');

    // Restore program files ONLY via verified swap (never delete old target until restored target is verified)
    if (verified.verifiedFiles > 0 && fs.existsSync(verified.programDir)) {
      const stageDir = `${cli.targetDir}.rbstage.${txId}`;
      const oldDir = `${cli.targetDir}.rbold.${txId}`;
      if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
      try {
        copyTree(verified.programDir, stageDir);
        verifyTreeMatchesBackupSums(stageDir, sumsPath);

        const hadTarget = fs.existsSync(cli.targetDir);
        if (hadTarget) {
          fs.renameSync(cli.targetDir, oldDir);
        }
        try {
          fs.renameSync(stageDir, cli.targetDir);
          verifyTreeMatchesBackupSums(cli.targetDir, sumsPath);
        } catch (swapErr) {
          // Restore previous targetDir if swap or post-swap verification failed
          if (hadTarget && fs.existsSync(oldDir)) {
            if (fs.existsSync(cli.targetDir)) {
              try { fs.rmSync(cli.targetDir, { recursive: true, force: true }); } catch {}
            }
            try { fs.renameSync(oldDir, cli.targetDir); } catch {}
          }
          throw swapErr;
        }
        if (fs.existsSync(oldDir)) {
          fs.rmSync(oldDir, { recursive: true, force: true });
        }
      } finally {
        if (fs.existsSync(stageDir)) {
          try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
        }
      }
    }

    // Preserve copy of v2 config.json before restoring old config.json (NEVER touch protected user data dirs!)
    const oldCfgBackup = path.join(cli.backupDir, 'data', 'config.json');
    const liveCfg = path.join(cli.dataDir, 'config.json');
    if (fs.existsSync(oldCfgBackup)) {
      if (fs.existsSync(liveCfg)) {
        copyFileAtomic(liveCfg, path.join(cli.dataDir, 'config.v2-before-rollback.json'));
      }
      copyFileAtomic(oldCfgBackup, liveCfg);
    }

    return {
      ok: true,
      txId,
      mode: 'rollback',
      verifiedBackupFiles: verified.verifiedFiles,
      protectedDataUntouched: true,
    };
  } finally {
    releaseMaintenanceLock(lockHandle);
  }
}

async function runRecover(cli) {
  if (!cli.targetDir || !cli.dataDir) {
    throw makeError('USAGE_ERROR', 'Usage: install-hub.mjs --recover --target <installDir> --data-dir <dataDir>');
  }
  assertSafeTargetAndDataDirs(cli.targetDir, cli.dataDir);

  const mp = getMaintenancePaths(cli.dataDir);
  const recoverTxId = makeTxId();

  // B-01 fix: Acquire exclusive maintenance.lock FIRST.
  // If a live process holds maintenance.lock (even with no tx-journal.json), this throws MAINTENANCE_LOCK_HELD
  // and NEVER deletes the live lock. Concurrent --recover invocations are also serialized/rejected.
  const lockHandle = acquireMaintenanceLock(mp.maintLockFile, {
    txId: recoverTxId,
    reason: 'recover',
    targetDir: cli.targetDir,
    dataDir: cli.dataDir,
    allowStaleTakeover: true,
  });

  try {
    const j = readJsonStrictIfExists(mp.txJournalFile, 'TX_JOURNAL_CORRUPT');
    if (!j) {
      return { ok: true, recovered: false, reason: 'no_incomplete_transaction' };
    }

    const { expectedStageDir, expectedOldDir } = validateTxJournalIdentity(j, cli.targetDir, cli.dataDir);
    const stageDir = j.stageDir || expectedStageDir;
    const oldDir = j.oldDir || expectedOldDir;

    if (j.state === 'RECOVERED') {
      return { ok: true, recovered: false, reason: 'already_recovered', txId: j.txId };
    }

    if (j.state === 'COMMITTED') {
      // Handle crash that happened AFTER writing COMMITTED but BEFORE cleaning up .old / .stage / snapshot
      const hasStage = fs.existsSync(stageDir);
      const hasOld = fs.existsSync(oldDir);
      const snapPath = j.manifestSnapshotPath || getTxManifestSnapshotPath(mp.v2Dir, j.txId);
      const hasSnap = fs.existsSync(snapPath);

      if (!hasStage && !hasOld && !hasSnap) {
        return { ok: true, recovered: false, reason: 'no_incomplete_transaction', txId: j.txId };
      }

      // Only clean .old if targetDir exists and deploy-manifest.json confirms this committed txId
      if (hasOld) {
        const deployManifest = readJsonSafe(path.join(cli.targetDir, 'deploy-manifest.json'));
        if (!fs.existsSync(cli.targetDir) || deployManifest?.txId !== j.txId) {
          // Fallback: verify targetDir against manifest before touching .old
          const manifestInfo = loadManifestForRecovery(j, cli.targetDir, mp.v2Dir);
          const verifyRes = tryVerifyInstalledTarget(cli.targetDir, manifestInfo, j.hooksPreserved, j.mcpConfigGenerated);
          if (!verifyRes.ok) {
            throw makeError(
              'COMMITTED_TARGET_INCONSISTENT',
              `Committed txId=${j.txId} targetDir failed verification (${verifyRes.code}); refusing to delete ${oldDir}`
            );
          }
        }
        fs.rmSync(oldDir, { recursive: true, force: true });
      }
      if (hasStage) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
      cleanupTxManifestSnapshot(j, mp.v2Dir);
      return { ok: true, recovered: true, txId: j.txId, action: 'cleaned_committed_residuals' };
    }

    // Incomplete transaction states: PRE_BACKUP | STAGING | SWAPPING | VERIFIED
    let action = null;
    let details = {};

    if (j.state === 'PRE_BACKUP' || j.state === 'STAGING') {
      // Swap has not started; targetDir should still be the old installation (or absent on fresh install).
      if (!fs.existsSync(cli.targetDir) && fs.existsSync(oldDir)) {
        fs.renameSync(oldDir, cli.targetDir);
        action = 'restored_old_dir';
      } else {
        action = j.state === 'PRE_BACKUP' ? 'cleaned_pre_backup' : 'cleaned_staging';
      }
      if (fs.existsSync(stageDir)) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    } else if (j.state === 'SWAPPING' || j.state === 'VERIFIED') {
      const targetExists = fs.existsSync(cli.targetDir);
      const oldExists = fs.existsSync(oldDir);
      const manifestInfo = loadManifestForRecovery(j, cli.targetDir, mp.v2Dir);

      if (targetExists) {
        // B-02 fix: ALWAYS verify full target integrity BEFORE deciding whether to keep new target or rollback to .old.
        const verifyRes = tryVerifyInstalledTarget(cli.targetDir, manifestInfo, j.hooksPreserved, j.mcpConfigGenerated);

        if (verifyRes.ok) {
          // New target is 100% verified (including explicit Hooks exception & generated mcp_config.json if applicable) -> roll forward safely
          const installedManifest = path.join(cli.targetDir, 'release-manifest.json');
          if (fs.existsSync(installedManifest)) {
            fs.unlinkSync(installedManifest);
          }
          const deployManifestPath = path.join(cli.targetDir, 'deploy-manifest.json');
          if (!fs.existsSync(deployManifestPath)) {
            writeJsonAtomic(deployManifestPath, {
              txId: j.txId,
              version: manifestInfo.manifest?.version || '2.0.0',
              installedAt: new Date().toISOString(),
              backupDir: j.backupDir || null,
              hooksPreserved: j.hooksPreserved || { preserved: false },
              mcpConfigGenerated: j.mcpConfigGenerated || { generated: false },
              recoveredFromState: j.state,
              verifiedFiles: verifyRes.verifiedFiles,
              verifiedExceptions: verifyRes.verifiedExceptions,
              verifiedGeneratedFiles: verifyRes.verifiedGeneratedFiles || [],
            });
          }
          if (oldExists) {
            fs.rmSync(oldDir, { recursive: true, force: true });
          }
          if (fs.existsSync(stageDir)) {
            fs.rmSync(stageDir, { recursive: true, force: true });
          }
          action = j.state === 'VERIFIED' ? 'finalized_verified_tx' : 'completed_verified_swap';
          details = {
            verifiedFiles: verifyRes.verifiedFiles,
            verifiedExceptions: verifyRes.verifiedExceptions,
            verifiedGeneratedFiles: verifyRes.verifiedGeneratedFiles || [],
          };
        } else {
          // Target exists but FAILED integrity verification!
          // NEVER delete oldDir before restoring a valid old program.
          details = { targetVerifyCode: verifyRes.code, targetVerifyError: verifyRes.error };

          if (oldExists) {
            const oldCheck = isOldDirValidAgainstBackup(oldDir, j, cli.targetDir, cli.dataDir);
            if (oldCheck.ok) {
              const brokenDir = `${cli.targetDir}.broken.${j.txId}.${crypto.randomBytes(3).toString('hex')}`;
              fs.renameSync(cli.targetDir, brokenDir);
              try {
                fs.renameSync(oldDir, cli.targetDir);
              } catch (restoreErr) {
                if (!fs.existsSync(cli.targetDir) && fs.existsSync(brokenDir)) {
                  try { fs.renameSync(brokenDir, cli.targetDir); } catch {}
                }
                throw restoreErr;
              }
              if (fs.existsSync(brokenDir)) {
                fs.rmSync(brokenDir, { recursive: true, force: true });
              }
              if (fs.existsSync(stageDir)) {
                fs.rmSync(stageDir, { recursive: true, force: true });
              }
              action = 'rolled_back_incomplete_target_to_old_dir';
            } else if (j.backupDir && fs.existsSync(path.join(j.backupDir, 'BACKUP-SHA256SUMS.txt'))) {
              // oldDir is also damaged; restore from verified backup before deleting oldDir
              restoreTargetFromBackupSafe(j.backupDir, cli.targetDir, {
                expectedTargetDir: cli.targetDir,
                expectedDataDir: cli.dataDir,
                expectedTxId: j.txId,
                expectedSumsSha256: j.backupSumsSha256 || null,
                txId: j.txId,
              });
              fs.rmSync(oldDir, { recursive: true, force: true });
              if (fs.existsSync(stageDir)) {
                fs.rmSync(stageDir, { recursive: true, force: true });
              }
              action = 'rolled_back_incomplete_target_to_backup';
            } else {
              throw makeError(
                'RECOVERY_ABORTED_NO_VALID_FALLBACK',
                `New target failed integrity (${verifyRes.code}) and oldDir validation failed (${oldCheck.reason}); preserving both for manual inspection`
              );
            }
          } else if (j.hadExistingTarget === false) {
            // Fresh install with incomplete target and no previous installation
            fs.rmSync(cli.targetDir, { recursive: true, force: true });
            if (fs.existsSync(stageDir)) {
              fs.rmSync(stageDir, { recursive: true, force: true });
            }
            action = 'cleaned_incomplete_fresh_install';
          } else if (j.backupDir && fs.existsSync(path.join(j.backupDir, 'BACKUP-SHA256SUMS.txt'))) {
            restoreTargetFromBackupSafe(j.backupDir, cli.targetDir, {
              expectedTargetDir: cli.targetDir,
              expectedDataDir: cli.dataDir,
              expectedTxId: j.txId,
              expectedSumsSha256: j.backupSumsSha256 || null,
              txId: j.txId,
            });
            if (fs.existsSync(stageDir)) {
              fs.rmSync(stageDir, { recursive: true, force: true });
            }
            action = 'rolled_back_incomplete_target_to_backup';
          } else {
            throw makeError(
              'RECOVERY_ABORTED_NO_VALID_FALLBACK',
              `New target failed integrity (${verifyRes.code}) and neither oldDir nor valid backupDir is available`
            );
          }
        }
      } else {
        // targetDir does NOT exist
        if (oldExists) {
          const oldCheck = isOldDirValidAgainstBackup(oldDir, j, cli.targetDir, cli.dataDir);
          if (oldCheck.ok) {
            fs.renameSync(oldDir, cli.targetDir);
            if (fs.existsSync(stageDir)) {
              fs.rmSync(stageDir, { recursive: true, force: true });
            }
            action = 'restored_old_dir';
          } else if (j.backupDir && fs.existsSync(path.join(j.backupDir, 'BACKUP-SHA256SUMS.txt'))) {
            restoreTargetFromBackupSafe(j.backupDir, cli.targetDir, {
              expectedTargetDir: cli.targetDir,
              expectedDataDir: cli.dataDir,
              expectedTxId: j.txId,
              expectedSumsSha256: j.backupSumsSha256 || null,
              txId: j.txId,
            });
            fs.rmSync(oldDir, { recursive: true, force: true });
            if (fs.existsSync(stageDir)) {
              fs.rmSync(stageDir, { recursive: true, force: true });
            }
            action = 'restored_from_backup';
          } else {
            throw makeError(
              'RECOVERY_ABORTED_OLD_DIR_CORRUPT',
              `oldDir failed validation (${oldCheck.reason}) and no valid backupDir is available`
            );
          }
        } else if (j.hadExistingTarget === false) {
          if (fs.existsSync(stageDir)) {
            fs.rmSync(stageDir, { recursive: true, force: true });
          }
          action = 'cleaned_incomplete_fresh_install';
        } else if (j.backupDir && fs.existsSync(path.join(j.backupDir, 'BACKUP-SHA256SUMS.txt'))) {
          restoreTargetFromBackupSafe(j.backupDir, cli.targetDir, {
            expectedTargetDir: cli.targetDir,
            expectedDataDir: cli.dataDir,
            expectedTxId: j.txId,
            expectedSumsSha256: j.backupSumsSha256 || null,
            txId: j.txId,
          });
          if (fs.existsSync(stageDir)) {
            fs.rmSync(stageDir, { recursive: true, force: true });
          }
          action = 'restored_from_backup';
        } else {
          throw makeError(
            'RECOVERY_ABORTED_NO_SOURCE',
            'targetDir is missing and neither oldDir nor valid backupDir exists'
          );
        }
      }
    }

    cleanupTxManifestSnapshot(j, mp.v2Dir);
    writeJsonAtomic(mp.txJournalFile, {
      ...j,
      state: 'RECOVERED',
      recoveredFromState: j.state,
      recoveryAction: action,
      recoveryDetails: details,
      recoveredAtMs: Date.now(),
    });
    return {
      ok: true,
      recovered: true,
      txId: j.txId,
      recoveredFromState: j.state,
      action,
      details,
    };
  } finally {
    releaseMaintenanceLock(lockHandle);
  }
}

async function runUninstall(cli) {
  if (!cli.targetDir || !cli.dataDir) {
    throw makeError('USAGE_ERROR', 'Usage: install-hub.mjs --uninstall [--desktop-only|--keep-data] --target <installDir> --data-dir <dataDir>');
  }
  assertSafeTargetAndDataDirs(cli.targetDir, cli.dataDir);

  const mp = getMaintenancePaths(cli.dataDir);
  const txId = makeTxId();
  const lockHandle = acquireMaintenanceLock(mp.maintLockFile, {
    txId,
    reason: cli.desktopOnly ? 'uninstall_desktop_only' : 'uninstall',
    targetDir: cli.targetDir,
    dataDir: cli.dataDir,
    allowStaleTakeover: !hasIncompleteOrCorruptJournal(mp.txJournalFile),
  });

  try {
    assertNoIncompleteTransaction(mp.txJournalFile, 'uninstall');

    if (cli.desktopOnly) {
      const removed = [];
      for (const f of ['Launch-AntigravityHub.cmd', 'Launch-AntigravityHub.vbs']) {
        const fp = path.join(cli.targetDir, f);
        if (fs.existsSync(fp)) {
          fs.unlinkSync(fp);
          removed.push(f);
        }
      }
      return { ok: true, txId, mode: 'uninstall_desktop_only', removed, dataPreserved: true };
    }

    await stopDaemonGracefullyIfRunning(cli.dataDir);
    const lockChk = checkTargetFilesWritable(cli.targetDir);
    if (!lockChk.ok) {
      throw makeError(
        'TARGET_FILES_IN_USE',
        lockChk.locked.map((x) => x.rel).join(', '),
        { locked: lockChk.locked }
      );
    }

    if (fs.existsSync(cli.targetDir)) {
      fs.rmSync(cli.targetDir, { recursive: true, force: true });
    }
    return { ok: true, txId, mode: 'uninstall_keep_data', dataPreserved: true };
  } finally {
    releaseMaintenanceLock(lockHandle);
  }
}

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  let result;
  if (cli.mode === 'rollback') result = await runRollback(cli);
  else if (cli.mode === 'recover') result = await runRecover(cli);
  else if (cli.mode === 'uninstall') result = await runUninstall(cli);
  else result = await runInstall(cli);
  console.log(JSON.stringify(result, null, 2));
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    console.error(JSON.stringify({
      ok: false,
      code: err?.code || 'INSTALL_ERROR',
      error: err?.message || String(err),
      locked: err?.locked || null,
      holderPid: err?.holderPid || null,
      holderTxId: err?.holderTxId || null,
    }));
    process.exit(1);
  });
}
