import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  getActiveWinLockGuardSession,
  acquireWinLockGuardSession,
  releaseWinLockGuardSessionIfIdle,
} from '../core/win-lock-guard.mjs';

let cachedCurrentUserSid = null;

/**
 * Resolve exact current user SID on Windows (locale-independent).
 */
export function getCurrentWindowsUserSid() {
  if (process.platform !== 'win32') return null;
  if (cachedCurrentUserSid) return cachedCurrentUserSid;
  const res = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    timeout: 4000,
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  const match = String(res.stdout || '').match(/S-1-\d+-\d+(?:-\d+)+/);
  if (!match) return null;
  cachedCurrentUserSid = match[0];
  return cachedCurrentUserSid;
}

/**
 * Apply restrictive ACL to a file so ONLY the current user SID has R/W access (Windows)
 * or mode 0600 (POSIX).
 */
export function applyRestrictiveFileAcl(filePath, { userSid = null } = {}) {
  if (process.platform === 'win32') {
    const sid = userSid || getCurrentWindowsUserSid();
    if (!sid) {
      return { ok: false, reason: 'sid_unavailable' };
    }
    // Grant exact Read + Write + Delete (D is required on NTFS for atomic renameSync & unlinkSync)
    const res = spawnSync(
      'icacls.exe',
      [filePath, '/inheritance:r', '/grant:r', `*${sid}:(R,W,D)`],
      { encoding: 'utf8', timeout: 5000, windowsHide: true }
    );
    if (res.status !== 0) {
      return { ok: false, reason: `icacls_failed:${res.status}`, detail: String(res.stderr || res.stdout || '').trim().slice(0, 240) };
    }
    return { ok: true, sid };
  }

  try {
    fs.chmodSync(filePath, 0o600);
    return { ok: true, mode: '0600' };
  } catch (err) {
    return { ok: false, reason: `chmod_failed:${err?.code || 'err'}` };
  }
}

/**
 * Read back and verify file ACL (locale-proof via Windows SecurityIdentifier translation).
 * Fails closed if ANY non-current-user ACE exists or inheritance is enabled.
 */
export function verifyTokenFileAcl(filePath, { userSid = null } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, reason: 'file_missing' };
  }
  if (process.platform === 'win32') {
    const sid = userSid || getCurrentWindowsUserSid();
    if (!sid) return { ok: false, reason: 'sid_unavailable' };
    const escapedPath = filePath.replace(/'/g, "''");
    // Use .NET File.GetAccessControl directly (zero module autoloading, immune to pwsh/PS5.1 PSModulePath issues)
    const script = [
      '$ErrorActionPreference = "Stop"',
      `$acl = [System.IO.File]::GetAccessControl('${escapedPath}')`,
      '$secType = [System.Security.Principal.SecurityIdentifier]',
      '$rules = $acl.GetAccessRules($true, $true, $secType)',
      '$sids = @()',
      'foreach ($rule in $rules) {',
      '  $sids += @{ sid = $rule.IdentityReference.Value; type = [string]$rule.AccessControlType; rights = [string]$rule.FileSystemRights; inherited = [bool]$rule.IsInherited }',
      '}',
      '@{ protected = [bool]$acl.AreAccessRulesProtected; rules = $sids } | ConvertTo-Json -Compress -Depth 4',
    ].join('\n');
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', timeout: 6000, windowsHide: true }
    );
    if (res.status !== 0) {
      return { ok: false, reason: 'acl_readback_failed', detail: String(res.stderr || res.stdout || '').trim().slice(0, 240) };
    }
    let parsed;
    try {
      parsed = JSON.parse(String(res.stdout || '').trim());
    } catch {
      return { ok: false, reason: 'acl_parse_failed' };
    }
    if (!parsed.protected) {
      return { ok: false, reason: 'inheritance_not_disabled', sid, parsed };
    }
    const rules = Array.isArray(parsed.rules) ? parsed.rules : parsed.rules ? [parsed.rules] : [];
    if (rules.length === 0) {
      return { ok: false, reason: 'empty_acl', sid };
    }
    const foreign = rules.filter((r) => String(r.sid || '').toUpperCase() !== sid.toUpperCase());
    if (foreign.length > 0) {
      return { ok: false, reason: 'unexpected_ace', sid, foreignSids: foreign.map((f) => f.sid) };
    }
    const inherited = rules.filter((r) => r.inherited);
    if (inherited.length > 0) {
      return { ok: false, reason: 'inherited_ace_present', sid };
    }
    return { ok: true, sid, ruleCount: rules.length };
  }

  try {
    const st = fs.statSync(filePath);
    if ((st.mode & 0o077) !== 0) {
      return { ok: false, reason: `insecure_mode:${(st.mode & 0o777).toString(8)}` };
    }
    return { ok: true, mode: (st.mode & 0o777).toString(8) };
  } catch (err) {
    return { ok: false, reason: `stat_failed:${err?.code || 'err'}` };
  }
}

/**
 * Write daemon.token Fail-Closed (C-07):
 *  1. Ensure directory exists (and chmod 0700 on POSIX).
 *  2. Create EMPTY temp file first.
 *  3. Apply restrictive ACL and READ BACK verify BEFORE writing plaintext token!
 *  4. Write plaintext token, fsync, re-verify ACL.
 *  5. Atomically rename to final tokenPath, then verify final tokenPath ACL.
 * On ANY failure, clean up temp file and throw Error with code = 'TOKEN_ACL_FAILED'.
 */
export function writeProtectedTokenFile(tokenPath, tokenValue, options = {}) {
  const hasCustomHooks = typeof options._applyAcl === 'function' || typeof options._verifyAcl === 'function';
  const applyAcl = typeof options._applyAcl === 'function' ? options._applyAcl : applyRestrictiveFileAcl;
  const verifyAcl = typeof options._verifyAcl === 'function' ? options._verifyAcl : verifyTokenFileAcl;
  const token = String(tokenValue || '');
  if (token.length < 32) {
    const err = new Error('Token material too short');
    err.code = 'TOKEN_INVALID';
    throw err;
  }

  const dir = path.dirname(tokenPath);
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch {}
  }

  // Fast path on Windows: reuse active win-lock-guard native .NET FileSecurity ACL write+verify (0 PowerShell spawns)
  if (process.platform === 'win32' && !hasCustomHooks && options._disableGuardFastPath !== true) {
    let guard = getActiveWinLockGuardSession();
    let borrowed = false;
    if (!guard) {
      try {
        guard = acquireWinLockGuardSession(tokenPath, { dataDir: options.dataDir });
        borrowed = Boolean(guard);
      } catch {
        guard = null;
      }
    }
    if (guard && !guard.closed && !guard.lost) {
      try {
        const fastRes = guard.writeProtectedToken(tokenPath, token);
        if (fastRes?.ok) {
          return {
            ok: true,
            tokenPath,
            acl: { ok: true, sid: fastRes.sid, ruleCount: fastRes.ruleCount, via: 'win_lock_guard' },
          };
        }
        if (fastRes?.aclFailed) {
          const err = new Error(`TOKEN_ACL_FAILED: ${fastRes.reason || 'guard_acl_failed'}`);
          err.code = 'TOKEN_ACL_FAILED';
          err.aclDetail = fastRes;
          throw err;
        }
      } catch (err) {
        if (err?.code === 'TOKEN_ACL_FAILED') throw err;
        // Guard pipe disconnected or unavailable; fall through to standard icacls+PS path
      } finally {
        if (borrowed) {
          try { releaseWinLockGuardSessionIfIdle(guard); } catch {}
        }
      }
    }
  }

  const tmpPath = path.join(dir, `.daemon.token.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  const fail = (reason, extra = {}) => {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      fd = null;
    }
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    const err = new Error(`TOKEN_ACL_FAILED: ${reason}`);
    err.code = 'TOKEN_ACL_FAILED';
    err.aclDetail = { reason, ...extra };
    throw err;
  };

  // Step 2: Create EMPTY file first (zero plaintext on disk before ACL lock)
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    fail(`tmp_create_failed:${err?.code || 'err'}`);
  }

  // Step 3: Lock ACL & read back verify on empty file
  const applied = applyAcl(tmpPath);
  if (!applied?.ok) {
    fail(applied?.reason || 'apply_failed', applied);
  }
  const preCheck = verifyAcl(tmpPath);
  if (!preCheck?.ok) {
    fail(preCheck?.reason || 'pre_write_verify_failed', preCheck);
  }

  // Step 4: Write plaintext token into the already-protected file + fsync
  try {
    fd = fs.openSync(tmpPath, 'r+');
    fs.writeFileSync(fd, token, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    fail(`token_write_failed:${err?.code || 'err'}`);
  }

  // Step 5: Atomic publish via rename & final readback verification
  try {
    fs.renameSync(tmpPath, tokenPath);
  } catch (err) {
    fail(`token_rename_failed:${err?.code || 'err'}`);
  }
  const postCheck = verifyAcl(tokenPath);
  if (!postCheck?.ok) {
    // Do NOT leave an unprotected token file on disk
    try { if (fs.existsSync(tokenPath)) fs.unlinkSync(tokenPath); } catch {}
    const err = new Error(`TOKEN_ACL_FAILED: post_rename_${postCheck?.reason || 'verify_failed'}`);
    err.code = 'TOKEN_ACL_FAILED';
    err.aclDetail = postCheck;
    throw err;
  }

  return { ok: true, tokenPath, acl: postCheck };
}

/**
 * Constant-time token equality check.
 */
export function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Remove token file only if its contents match expectedToken (prevents deleting a newer daemon's token).
 */
export function removeTokenFileIfMatch(tokenPath, expectedToken) {
  try {
    if (!fs.existsSync(tokenPath)) return false;
    const current = fs.readFileSync(tokenPath, 'utf8').trim();
    if (safeTokenEqual(current, String(expectedToken || '').trim())) {
      fs.unlinkSync(tokenPath);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
