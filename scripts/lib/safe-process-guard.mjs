import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isProcessAlive } from '../../src/core/standalone-lock.mjs';

export const DEFAULT_CTIME_TOLERANCE_MS = 500;

function normExec(name) {
  return path.basename(String(name || '').trim()).toLowerCase().replace(/\.exe$/i, '');
}

function normPathStr(val) {
  return String(val || '').trim().toLowerCase().replace(/\//g, '\\');
}

function normalizeDirPath(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.includes('\0')) return null;
  // Strip wrapping matching quotes
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s || s.includes('\0')) return null;
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(s);
  const isUnc = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(s);
  const isPosixAbs = !isWinAbs && !isUnc && s.startsWith('/');
  if (!isWinAbs && !isUnc && !isPosixAbs) return null;

  if (isPosixAbs) {
    const parts = s.split('/');
    if (parts.some((p) => p === '..')) return null;
    const collapsed = s.replace(/\/+/g, '/').replace(/\/+$/, '');
    // Reject bare root '/'
    if (!collapsed || collapsed === '/') return null;
    return { kind: 'posix', norm: collapsed };
  }

  // Windows absolute or UNC path
  let win = s.replace(/\//g, '\\');
  const prefix = isUnc ? '\\\\' : '';
  const body = isUnc ? win.slice(2).replace(/\\+/g, '\\') : win.replace(/\\+/g, '\\');
  const full = prefix + body;
  const segs = full.split('\\').filter((seg) => seg.length > 0);
  if (segs.some((seg) => seg === '..')) return null;
  const trimmed = full.replace(/\\+$/, '');
  // Reject bare drive root like 'd:' or 'd:\' or bare UNC server root
  if (!trimmed || /^[a-zA-Z]:$/.test(trimmed)) return null;
  if (isUnc && segs.length < 2) return null;
  return { kind: 'win', norm: trimmed.toLowerCase() };
}

/**
 * Strict directory containment check (Windows + POSIX).
 * Accepts ONLY exact directory match or child path separated by the OS path separator.
 * Rejects sibling prefixes (e.g. D:\sandbox\run1 vs D:\sandbox\run10\server.mjs), traversal ('..'),
 * relative paths, null bytes, and bare drive roots.
 */
export function isPathStrictlyWithinDir(candidatePath, allowedDir) {
  const dir = normalizeDirPath(allowedDir);
  const cand = normalizeDirPath(candidatePath);
  if (!dir || !cand || dir.kind !== cand.kind) return false;
  if (cand.norm === dir.norm) return true;
  const sep = dir.kind === 'posix' ? '/' : '\\';
  return cand.norm.startsWith(`${dir.norm}${sep}`);
}

/**
 * Tokenize a Windows or POSIX command line honoring double/single quotes.
 * Does NOT drop internal quotes inconsistently; returns raw unquoted tokens and
 * marks whether each token came from a quoted span.
 */
function tokenizeCommandLine(cmdLine) {
  const s = String(cmdLine || '');
  const tokens = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) i += 1;
    if (i >= n) break;
    let tok = '';
    let quoted = false;
    while (i < n && !/\s/.test(s[i])) {
      const ch = s[i];
      if (ch === '"') {
        quoted = true;
        i += 1;
        while (i < n) {
          if (s[i] === '"' && s[i + 1] === '"') {
            tok += '"';
            i += 2;
          } else if (s[i] === '"') {
            i += 1;
            break;
          } else {
            tok += s[i];
            i += 1;
          }
        }
      } else if (ch === "'") {
        quoted = true;
        i += 1;
        while (i < n) {
          if (s[i] === "'") {
            i += 1;
            break;
          }
          tok += s[i];
          i += 1;
        }
      } else {
        tok += ch;
        i += 1;
      }
    }
    if (tok.length > 0) tokens.push({ value: tok, quoted });
  }
  return tokens;
}

// Known path-bearing CLI flag names (prevents arbitrary text flags like --note=D:\sandbox\run1 from passing!)
const PATH_FLAG_RE = /^[-/]{1,2}(?:[a-z0-9]+[-_])*(?:dir|path|file|script|root|folder|config|log|data|home|cwd|bin|exe|profile|out|userdatadir|appdatadir|configdir|plugindir|auditlogpath|datadir)$/i;

/**
 * Strict ownership directory verification against live process identity.
 * Checks executablePath OR strictly bounded command-line path tokens / path-flag values.
 * Never uses substring `.includes(dirNorm)`.
 */
export function matchesAllowedDir(live, allowedDir) {
  const dir = normalizeDirPath(allowedDir);
  if (!dir) return { ok: false, reason: 'invalid_allowed_dir' };
  const hasExe = typeof live?.executablePath === 'string' && live.executablePath.trim().length > 0;
  const hasCmd = typeof live?.commandLine === 'string' && live.commandLine.trim().length > 0;
  if (!hasExe && !hasCmd) {
    return { ok: false, reason: 'dir_identity_unavailable' };
  }
  if (hasExe && isPathStrictlyWithinDir(live.executablePath, allowedDir)) {
    return { ok: true, matchSource: 'executable_path' };
  }
  if (hasCmd) {
    const tokens = tokenizeCommandLine(live.commandLine);
    let prevWasNonPathFlag = false;
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const tok = tokens[idx].value;
      // Handle --flag=value (split on first '=' only if before/not inside a Windows drive prefix)
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 0 && /^[-/]{1,2}[a-zA-Z]/.test(tok)) {
        const flagName = tok.slice(0, eqIdx);
        const flagVal = tok.slice(eqIdx + 1);
        prevWasNonPathFlag = false;
        if (PATH_FLAG_RE.test(flagName) && isPathStrictlyWithinDir(flagVal, allowedDir)) {
          return { ok: true, matchSource: 'command_line_path_flag' };
        }
        continue;
      }
      // Handle flag token followed by separate value token (e.g. -UserDataDir "D:\...\wv2", --note "D:\...")
      if (/^[-/]{1,2}[a-zA-Z][a-zA-Z0-9_-]*$/.test(tok)) {
        prevWasNonPathFlag = !PATH_FLAG_RE.test(tok);
        continue;
      }
      // Plain positional / flag-argument token: reject if directly bound to a known non-path flag (like --note <path>)
      if (!prevWasNonPathFlag && isPathStrictlyWithinDir(tok, allowedDir)) {
        return { ok: true, matchSource: 'command_line_token' };
      }
      prevWasNonPathFlag = false;
    }
  }
  return { ok: false, reason: 'dir_ownership_mismatch' };
}

function hashShort(val) {
  if (!val) return null;
  return crypto.createHash('sha256').update(String(val)).digest('hex').slice(0, 12);
}

/**
 * Unified OS-level detailed process identity query for fail-closed test cleanup.
 * Uses ONE authoritative source per platform:
 *  - Windows: Win32_Process via Get-CimInstance (CreationDate, Name, ExecutablePath, ParentProcessId, CommandLine)
 *  - Linux: /proc/<pid>/{stat,exe,cmdline}
 *
 * Fail-closed: if the process is alive per kill(0) but metadata query fails or times out,
 * returns { alive: true, queryOk: false, creationTimeMs: null, execName: null, executablePath: null, parentPid: null, commandLine: null }.
 */
export function queryDetailedProcessIdentity(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) {
    return { alive: false, queryOk: true, creationTimeMs: null, creationTimeIso: null, execName: null, executablePath: null, parentPid: null, commandLine: null };
  }
  if (!isProcessAlive(num)) {
    return { alive: false, queryOk: true, creationTimeMs: null, creationTimeIso: null, execName: null, executablePath: null, parentPid: null, commandLine: null };
  }

  if (process.platform === 'win32') {
    const script = [
      '$ErrorActionPreference = "Stop"',
      'try {',
      `  $p = Get-CimInstance Win32_Process -Filter "ProcessId=${num}" -ErrorAction Stop`,
      '  if (-not $p) { Write-Output "NOTFOUND"; exit 0 }',
      '  $t = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") } else { $null }',
      '  $obj = @{',
      '    alive = $true',
      '    creationTimeIso = $t',
      '    execName = $p.Name',
      '    executablePath = $p.ExecutablePath',
      '    parentPid = $p.ParentProcessId',
      '    commandLine = $p.CommandLine',
      '  }',
      '  Write-Output ("JSON|" + ($obj | ConvertTo-Json -Compress))',
      '} catch {',
      '  Write-Output "ERR"',
      '}',
    ].join('\n');
    try {
      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { encoding: 'utf8', timeout: 5000, windowsHide: true }
      );
      const lines = String(res.stdout || '').split(/\r?\n/).map((l) => l.trim());
      if (lines.includes('NOTFOUND')) {
        return { alive: false, queryOk: true, creationTimeMs: null, creationTimeIso: null, execName: null, executablePath: null, parentPid: null, commandLine: null };
      }
      const jsonLine = lines.find((l) => l.startsWith('JSON|'));
      if (jsonLine) {
        const parsed = JSON.parse(jsonLine.slice(5));
        const iso = typeof parsed.creationTimeIso === 'string' && parsed.creationTimeIso ? parsed.creationTimeIso : null;
        const ms = iso ? Date.parse(iso) : NaN;
        const ppid = Number(parsed.parentPid);
        return {
          alive: true,
          queryOk: true,
          creationTimeMs: Number.isFinite(ms) && ms > 0 ? ms : null,
          creationTimeIso: iso,
          execName: parsed.execName ? normExec(parsed.execName) : null,
          executablePath: typeof parsed.executablePath === 'string' && parsed.executablePath ? parsed.executablePath : null,
          parentPid: Number.isInteger(ppid) && ppid > 0 ? ppid : null,
          commandLine: typeof parsed.commandLine === 'string' ? parsed.commandLine : null,
        };
      }
    } catch {
      // fall through to queryOk: false
    }
    return { alive: true, queryOk: false, creationTimeMs: null, creationTimeIso: null, execName: null, executablePath: null, parentPid: null, commandLine: null };
  }

  if (process.platform === 'linux') {
    try {
      const stat = fs.statSync(`/proc/${num}`);
      let execName = null;
      let executablePath = null;
      try {
        executablePath = fs.readlinkSync(`/proc/${num}/exe`);
        execName = normExec(executablePath);
      } catch {}
      let parentPid = null;
      try {
        const statTxt = fs.readFileSync(`/proc/${num}/stat`, 'utf8');
        const closeIdx = statTxt.lastIndexOf(')');
        if (closeIdx !== -1) {
          const rest = statTxt.slice(closeIdx + 2).split(' ');
          const pp = Number(rest[1]);
          if (Number.isInteger(pp) && pp > 0) parentPid = pp;
        }
      } catch {}
      let commandLine = null;
      try {
        commandLine = fs.readFileSync(`/proc/${num}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
      } catch {}
      return {
        alive: true,
        queryOk: true,
        creationTimeMs: Math.round(stat.ctimeMs),
        creationTimeIso: new Date(stat.ctimeMs).toISOString(),
        execName,
        executablePath,
        parentPid,
        commandLine,
      };
    } catch {
      return { alive: true, queryOk: false, creationTimeMs: null, creationTimeIso: null, execName: null, executablePath: null, parentPid: null, commandLine: null };
    }
  }

  return { alive: true, queryOk: false, creationTimeMs: null, creationTimeIso: null, execName: null, executablePath: null, parentPid: null, commandLine: null };
}

function hasStrongOwnershipSpec(expectedIdentity, verifyOwnershipFn) {
  if (typeof verifyOwnershipFn === 'function') return true;
  if (Number.isInteger(expectedIdentity?.parentPid) && expectedIdentity.parentPid > 0) return true;
  if (typeof expectedIdentity?.allowedDir === 'string' && expectedIdentity.allowedDir.trim().length > 0) return true;
  if (Array.isArray(expectedIdentity?.cmdSubstrings) && expectedIdentity.cmdSubstrings.some((s) => typeof s === 'string' && s.trim().length > 0)) return true;
  return false;
}

function checkOwnershipAgainstLive(pid, expectedIdentity, live, verifyOwnershipFn) {
  // 1. Strict parentPid verification when supplied
  if (expectedIdentity?.parentPid !== undefined && expectedIdentity?.parentPid !== null) {
    const expPpid = Number(expectedIdentity.parentPid);
    if (!Number.isInteger(expPpid) || expPpid <= 0) {
      return { ok: false, reason: 'invalid_expected_parent_pid' };
    }
    if (!Number.isInteger(live.parentPid) || live.parentPid <= 0) {
      return { ok: false, reason: 'parent_pid_unavailable' };
    }
    if (live.parentPid !== expPpid) {
      return { ok: false, reason: 'parent_pid_mismatch' };
    }
  }

  // 2. Strict controlled directory verification when supplied (single shared boundary matcher)
  if (typeof expectedIdentity?.allowedDir === 'string' && expectedIdentity.allowedDir.trim().length > 0) {
    const dirCheck = matchesAllowedDir(live, expectedIdentity.allowedDir);
    if (!dirCheck.ok) {
      return { ok: false, reason: dirCheck.reason };
    }
  }

  // 3. Strict command-line substring ownership hints when supplied
  if (Array.isArray(expectedIdentity?.cmdSubstrings)) {
    const reqSubs = expectedIdentity.cmdSubstrings
      .filter((s) => typeof s === 'string' && s.trim().length > 0)
      .map((s) => normPathStr(s));
    if (reqSubs.length > 0) {
      const cmdNorm = normPathStr(live.commandLine);
      if (!cmdNorm) {
        return { ok: false, reason: 'command_line_unavailable' };
      }
      if (!reqSubs.every((sub) => cmdNorm.includes(sub))) {
        return { ok: false, reason: 'cmd_hint_mismatch' };
      }
    }
  }

  // 4. Custom verifier hook when supplied
  if (typeof verifyOwnershipFn === 'function') {
    let owned = false;
    try {
      owned = Boolean(verifyOwnershipFn(pid, live));
    } catch {
      owned = false;
    }
    if (!owned) {
      return { ok: false, reason: 'ownership_verification_failed' };
    }
  }

  return { ok: true };
}

/**
 * C-22 strict fail-closed identity recorder for indirect child processes.
 * Verifies expected ownership (execHint, parentPid, allowedDir, cmdSubstrings) AT RECORD TIME.
 * Returns null and records an entry in `uncleaned` if identity cannot be verified.
 */
export function verifyAndRecordIndirectIdentity(
  pid,
  label,
  {
    execHint = null,
    execPrefix = null,
    parentPid = null,
    allowedDir = null,
    cmdSubstrings = null,
    queryIdentityFn = queryDetailedProcessIdentity,
    verifyOwnershipFn = null,
    uncleaned = null,
  } = {}
) {
  const reject = (reason) => {
    const entry = {
      pid,
      label,
      stage: 'record',
      reason,
      expectedExecName: execHint ? normExec(execHint) : null,
      expectedParentPid: Number.isInteger(parentPid) ? parentPid : null,
      at: new Date().toISOString(),
    };
    if (Array.isArray(uncleaned)) uncleaned.push(entry);
    return null;
  };

  if (!Number.isInteger(pid) || pid <= 0) return reject('invalid_pid');
  let live;
  try {
    live = queryIdentityFn(pid);
  } catch {
    return reject('record_identity_query_threw');
  }
  if (!live || live.alive !== true || live.queryOk === false) {
    return reject(live?.alive === false ? 'not_alive_at_record' : 'record_identity_unavailable');
  }
  if (typeof live.creationTimeMs !== 'number' || !Number.isFinite(live.creationTimeMs) || live.creationTimeMs <= 0) {
    return reject('record_missing_creation_time');
  }
  const expExec = execHint ? normExec(execHint) : null;
  const expPrefix = execPrefix ? String(execPrefix).trim().toLowerCase() : null;
  const liveExec = live.execName ? normExec(live.execName) : null;
  if (!liveExec) {
    return reject('record_exec_name_unavailable');
  }
  if (expExec && liveExec !== expExec) {
    return reject('record_exec_name_mismatch');
  }
  if (expPrefix && !liveExec.startsWith(expPrefix)) {
    return reject('record_exec_prefix_mismatch');
  }
  const spec = {
    execName: normExec(live.execName),
    parentPid,
    allowedDir,
    cmdSubstrings,
  };
  if (!hasStrongOwnershipSpec(spec, verifyOwnershipFn)) {
    return reject('record_missing_ownership_constraints');
  }
  const ownCheck = checkOwnershipAgainstLive(pid, spec, live, verifyOwnershipFn);
  if (!ownCheck.ok) {
    return reject(`record_${ownCheck.reason}`);
  }
  return {
    pid,
    label,
    creationTimeMs: live.creationTimeMs,
    execName: normExec(live.execName),
    parentPid: live.parentPid ?? null,
    allowedDir: typeof allowedDir === 'string' && allowedDir.trim() ? allowedDir.trim() : null,
    cmdSubstrings: Array.isArray(cmdSubstrings) ? cmdSubstrings.filter((s) => typeof s === 'string' && s.trim()) : null,
    executablePathHash: hashShort(live.executablePath),
    commandLineHash: hashShort(live.commandLine),
    recordedAt: new Date().toISOString(),
  };
}

/**
 * C-22 strict fail-closed process terminator for isolated test harnesses.
 * NEVER kills a PID unless:
 *  - expectedIdentity.creationTimeMs is a positive finite number
 *  - expectedIdentity.execName is present and matches live.execName (case-insensitive, .exe-normalized)
 *  - live query succeeds with alive:true, queryOk!==false, positive finite creationTimeMs
 *  - |live.creationTimeMs - expected.creationTimeMs| <= toleranceMs (default 500ms, same OS identity source)
 *  - at least one strong ownership constraint is provided (parentPid / allowedDir / cmdSubstrings / verifyOwnershipFn)
 *  - ALL supplied ownership constraints pass against live process identity
 * When refusing to kill an alive process, records it in `uncleaned` so callers report it honestly.
 */
export function safeKillVerifiedPid(
  pid,
  expectedIdentity,
  {
    toleranceMs = DEFAULT_CTIME_TOLERANCE_MS,
    label = 'indirect-process',
    requireOwnership = true,
    isAliveFn = isProcessAlive,
    queryIdentityFn = queryDetailedProcessIdentity,
    killFn = (targetPid) => process.kill(targetPid, 'SIGKILL'),
    uncleaned = null,
    verifyOwnershipFn = null,
  } = {}
) {
  const recordUncleaned = (reason) => {
    const entry = {
      pid,
      label,
      stage: 'kill',
      reason,
      expectedCreationTimeMs: expectedIdentity?.creationTimeMs ?? null,
      expectedExecName: expectedIdentity?.execName ?? null,
      expectedParentPid: expectedIdentity?.parentPid ?? null,
      at: new Date().toISOString(),
    };
    if (Array.isArray(uncleaned)) uncleaned.push(entry);
    return { killed: false, reason, entry };
  };

  if (!Number.isInteger(pid) || pid <= 0) {
    return { killed: false, reason: 'invalid_pid' };
  }
  if (!isAliveFn(pid)) {
    return { killed: false, reason: 'already_exited' };
  }
  const expMs = expectedIdentity?.creationTimeMs;
  if (typeof expMs !== 'number' || !Number.isFinite(expMs) || expMs <= 0) {
    return recordUncleaned('missing_expected_creation_time');
  }
  if (!expectedIdentity?.execName || !normExec(expectedIdentity.execName)) {
    return recordUncleaned('missing_expected_exec_name');
  }
  if (requireOwnership && !hasStrongOwnershipSpec(expectedIdentity, verifyOwnershipFn)) {
    return recordUncleaned('missing_ownership_constraints');
  }

  let live;
  try {
    live = queryIdentityFn(pid);
  } catch {
    return recordUncleaned('identity_query_threw');
  }
  if (!live || live.alive !== true || live.queryOk === false || typeof live.creationTimeMs !== 'number' || !Number.isFinite(live.creationTimeMs) || live.creationTimeMs <= 0) {
    return recordUncleaned('current_identity_unavailable');
  }
  if (Math.abs(live.creationTimeMs - expMs) > toleranceMs) {
    return recordUncleaned('creation_time_mismatch');
  }
  const expExec = normExec(expectedIdentity.execName);
  const liveExec = normExec(live.execName);
  if (!liveExec || expExec !== liveExec) {
    return recordUncleaned('exec_name_mismatch');
  }

  const ownCheck = checkOwnershipAgainstLive(pid, expectedIdentity, live, verifyOwnershipFn);
  if (!ownCheck.ok) {
    return recordUncleaned(ownCheck.reason);
  }

  try {
    killFn(pid);
    return { killed: true, reason: 'killed_verified' };
  } catch (err) {
    return recordUncleaned(`kill_failed:${err?.code || err?.message || 'error'}`);
  }
}
