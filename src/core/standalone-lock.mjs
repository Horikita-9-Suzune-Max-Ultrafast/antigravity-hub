import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { getDataPaths } from './paths.mjs';

export const STANDALONE_FOCUS_EVENT_PREFIX = 'Local\\AntigravityHubMonitorFocus_';
const PENDING_LOCK_GRACE_MS = 500;
const CREATION_TIME_TOLERANCE_MS = 2000;

export function buildFocusEventName(pid, prefix = STANDALONE_FOCUS_EVENT_PREFIX) {
  const num = Number(pid);
  if (!Number.isFinite(num) || num <= 0) return null;
  return `${prefix}${Math.floor(num)}`;
}

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user/elevation
    return err?.code === 'EPERM';
  }
}

/**
 * Query OS-level process identity (creation time + executable base name).
 * Returns { alive: boolean, creationTimeMs: number | null, creationTimeIso: string | null, execName: string | null }.
 * Used to defeat PID-reuse false positives without ever terminating processes.
 */
export function queryProcessIdentity(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) {
    return { alive: false, creationTimeMs: null, creationTimeIso: null, execName: null };
  }
  if (!isProcessAlive(num)) {
    return { alive: false, creationTimeMs: null, creationTimeIso: null, execName: null };
  }

  if (process.platform === 'win32') {
    const script = [
      '$ErrorActionPreference = "Stop"',
      'try {',
      `  $p = Get-Process -Id ${num} -ErrorAction Stop`,
      '  $t = $p.StartTime.ToUniversalTime().ToString("o")',
      '  $n = $p.ProcessName',
      '  Write-Output ("OK|" + $t + "|" + $n)',
      '} catch {',
      '  Write-Output "ERR"',
      '}',
    ].join('\n');
    try {
      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { encoding: 'utf8', timeout: 3000, windowsHide: true }
      );
      const line = String(res.stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.startsWith('OK|') || l === 'ERR');
      if (line && line.startsWith('OK|')) {
        const parts = line.split('|');
        const iso = parts[1] || null;
        const ms = iso ? Date.parse(iso) : NaN;
        const execName = parts[2] ? String(parts[2]).toLowerCase() : null;
        return {
          alive: true,
          creationTimeMs: Number.isFinite(ms) ? ms : null,
          creationTimeIso: iso,
          execName,
        };
      }
    } catch {
      // fail open: PID is alive per kill(0), identity unavailable
    }
  } else if (process.platform === 'linux') {
    try {
      const stat = fs.statSync(`/proc/${num}`);
      let execName = null;
      try {
        execName = path.basename(fs.readlinkSync(`/proc/${num}/exe`)).toLowerCase();
      } catch {
        // ignore
      }
      return {
        alive: true,
        creationTimeMs: Math.round(stat.ctimeMs),
        creationTimeIso: new Date(stat.ctimeMs).toISOString(),
        execName,
      };
    } catch {
      // ignore
    }
  }

  return { alive: true, creationTimeMs: null, creationTimeIso: null, execName: null };
}

function normalizeExecBaseName(val) {
  if (!val || typeof val !== 'string') return '';
  return path.basename(val.trim()).toLowerCase().replace(/\.exe$/i, '');
}

/**
 * Signal or probe a Windows named EventWaitHandle without spawning heavy loops.
 * Returns { ok: boolean, exists: boolean, error?: string }.
 */
export function touchWindowsFocusEvent(eventName, { signal = true } = {}) {
  if (process.platform !== 'win32' || !eventName || !/^[A-Za-z0-9_\\-]+$/.test(eventName)) {
    return { ok: false, exists: false, error: 'unsupported_or_invalid' };
  }
  const escaped = eventName.replace(/'/g, "''");
  const action = signal
    ? '$ev.Set() | Out-Null; $ev.Dispose(); Write-Output "SIGNALED"'
    : '$ev.Dispose(); Write-Output "EXISTS"';
  const script = [
    '$ErrorActionPreference = "Stop"',
    'try {',
    `  $ev = [System.Threading.EventWaitHandle]::OpenExisting('${escaped}')`,
    `  ${action}`,
    '} catch [System.Threading.WaitHandleCannotBeOpenedException] {',
    '  Write-Output "MISSING"',
    '} catch {',
    '  Write-Output "ERROR"',
    '}',
  ].join('\n');

  try {
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', timeout: 3000, windowsHide: true }
    );
    const out = String(res.stdout || '').trim();
    if (out.includes('SIGNALED')) return { ok: true, exists: true };
    if (out.includes('EXISTS')) return { ok: true, exists: true };
    if (out.includes('MISSING')) return { ok: false, exists: false };
    return { ok: false, exists: false, error: out || res.stderr || 'event_probe_failed' };
  } catch (err) {
    return { ok: false, exists: false, error: err?.message || String(err) };
  }
}

function readLockFileState(lockFile) {
  try {
    if (!fs.existsSync(lockFile)) {
      return { exists: false, lock: null, pendingWrite: false, corrupt: false };
    }
    const stat = fs.statSync(lockFile);
    const rawText = fs.readFileSync(lockFile, 'utf8');
    if (!rawText || !rawText.trim()) {
      const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
      return {
        exists: true,
        lock: null,
        pendingWrite: ageMs < PENDING_LOCK_GRACE_MS,
        corrupt: ageMs >= PENDING_LOCK_GRACE_MS,
      };
    }
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object') {
      const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
      return {
        exists: true,
        lock: null,
        pendingWrite: ageMs < PENDING_LOCK_GRACE_MS,
        corrupt: ageMs >= PENDING_LOCK_GRACE_MS,
      };
    }
    return { exists: true, lock: parsed, pendingWrite: false, corrupt: false };
  } catch {
    try {
      const stat = fs.statSync(lockFile);
      const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
      return {
        exists: true,
        lock: null,
        pendingWrite: ageMs < PENDING_LOCK_GRACE_MS,
        corrupt: ageMs >= PENDING_LOCK_GRACE_MS,
      };
    } catch {
      return { exists: false, lock: null, pendingWrite: false, corrupt: false };
    }
  }
}

function sanitizeLockPayload(payload = {}) {
  // Explicitly strip any sensitive keys (token, secret, password, auth)
  const creationTimeMs = Number(payload.processCreationTimeMs);
  return {
    pid: Number(payload.pid) || process.pid,
    hostPid: Number.isInteger(Number(payload.hostPid)) && Number(payload.hostPid) > 0 ? Number(payload.hostPid) : null,
    startedAtMs: Number(payload.startedAtMs) || Date.now(),
    processCreationTime:
      typeof payload.processCreationTime === 'string' && payload.processCreationTime.length > 0
        ? payload.processCreationTime
        : Number.isFinite(creationTimeMs) && creationTimeMs > 0
          ? new Date(creationTimeMs).toISOString()
          : null,
    processCreationTimeMs: Number.isFinite(creationTimeMs) && creationTimeMs > 0 ? Math.round(creationTimeMs) : null,
    execHint: normalizeExecBaseName(payload.execHint || path.basename(process.execPath)) || 'node',
    nonce:
      typeof payload.nonce === 'string' && payload.nonce.length > 0
        ? payload.nonce
        : crypto.randomBytes(8).toString('hex'),
    focusEventName:
      typeof payload.focusEventName === 'string' && payload.focusEventName.length > 0
        ? payload.focusEventName
        : null,
    mode: payload.mode === 'standalone' ? 'standalone' : String(payload.mode || 'standalone'),
    version: typeof payload.version === 'string' ? payload.version : '1.7.3',
  };
}

function sleepSync(ms) {
  const waitMs = Math.max(1, Math.round(Number(ms) || 1));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      // bounded fallback busy-wait
    }
  }
}

function verifyLockLive(lock, { queryIdentityFn = queryProcessIdentity } = {}) {
  if (!lock || !Number.isInteger(Number(lock.pid)) || Number(lock.pid) <= 0) {
    return { alive: false, reason: 'invalid_lock' };
  }

  const identity =
    Number(lock.pid) === process.pid
      ? {
          alive: true,
          creationTimeMs: null,
          creationTimeIso: null,
          execName: normalizeExecBaseName(process.execPath),
        }
      : queryIdentityFn(lock.pid);

  if (!identity || !identity.alive) {
    // Fallback check: host event might still exist momentarily during teardown
    if (process.platform === 'win32' && lock.hostPid && lock.focusEventName) {
      const probe = touchWindowsFocusEvent(lock.focusEventName, { signal: false });
      if (probe.exists) return { alive: true, reason: 'focus_event_exists' };
    }
    return { alive: false, reason: 'pid_dead' };
  }

  // Strong identity verification to defeat PID reuse
  if (Number(lock.pid) !== process.pid) {
    if (lock.execHint && identity.execName) {
      const expected = normalizeExecBaseName(lock.execHint);
      const actual = normalizeExecBaseName(identity.execName);
      if (expected && actual && expected !== actual) {
        return { alive: false, reason: 'pid_reused_exec_mismatch' };
      }
    }

    const expectedMs =
      Number.isFinite(Number(lock.processCreationTimeMs)) && Number(lock.processCreationTimeMs) > 0
        ? Number(lock.processCreationTimeMs)
        : lock.processCreationTime
          ? Date.parse(lock.processCreationTime)
          : NaN;
    const actualMs =
      Number.isFinite(Number(identity.creationTimeMs)) && Number(identity.creationTimeMs) > 0
        ? Number(identity.creationTimeMs)
        : identity.creationTimeIso
          ? Date.parse(identity.creationTimeIso)
          : NaN;

    if (Number.isFinite(expectedMs) && Number.isFinite(actualMs)) {
      if (Math.abs(actualMs - expectedMs) > CREATION_TIME_TOLERANCE_MS) {
        return { alive: false, reason: 'pid_reused_creation_time_mismatch' };
      }
    }
  }

  if (process.platform === 'win32' && lock.hostPid && lock.focusEventName) {
    const probe = touchWindowsFocusEvent(lock.focusEventName, { signal: false });
    if (probe.exists) {
      return { alive: true, reason: 'pid_and_event_alive' };
    }
  }
  return { alive: true, reason: 'pid_alive' };
}

/**
 * Inspect the shared runtime window lock for ANY active owner ('standalone' or 'legacy_popout').
 * Read-only safe (never modifies lock file).
 */
export function getRuntimeWindowLockStatus(options = {}) {
  const { monitorLockFile } = getDataPaths(options);
  const queryIdentityFn = typeof options._queryProcessIdentity === 'function' ? options._queryProcessIdentity : queryProcessIdentity;
  const state = readLockFileState(monitorLockFile);
  if (!state.exists) return { running: false, mode: null, lockFile: monitorLockFile, lock: null, reason: 'no_lock' };
  if (state.pendingWrite) return { running: true, mode: null, lockFile: monitorLockFile, lock: null, reason: 'lock_initializing' };
  if (!state.lock) return { running: false, mode: null, lockFile: monitorLockFile, lock: null, reason: 'corrupt_lock' };
  const mode = state.lock.mode === 'legacy_popout' ? 'legacy_popout' : state.lock.mode === 'standalone' ? 'standalone' : null;
  if (!mode) return { running: false, mode: null, lockFile: monitorLockFile, lock: state.lock, reason: 'wrong_mode' };
  const live = verifyLockLive(state.lock, { queryIdentityFn });
  return {
    running: live.alive,
    mode: live.alive ? mode : null,
    lockFile: monitorLockFile,
    lock: state.lock,
    reason: live.reason,
  };
}

/**
 * Check if a standalone monitor instance is currently running for the given dataDir.
 * Read-only safe (never modifies lock file). Used by legacy MCP plugin to prevent double windows.
 */
export function getStandaloneMonitorStatus(options = {}) {
  const st = getRuntimeWindowLockStatus(options);
  if (!st.lock) return { running: st.running, lockFile: st.lockFile, lock: null, reason: st.reason };
  if (st.lock.mode !== 'standalone') return { running: false, lockFile: st.lockFile, lock: st.lock, reason: 'wrong_mode' };
  return {
    running: st.running,
    lockFile: st.lockFile,
    lock: st.lock,
    reason: st.reason,
  };
}

export function isStandaloneMonitorRunning(options = {}) {
  return getStandaloneMonitorStatus(options).running;
}

/**
 * Try to activate an already-running standalone monitor window via its Win32 focus event.
 * Never kills or terminates any process.
 */
export function activateStandaloneMonitor(lock) {
  if (!lock || !lock.focusEventName) return { activated: false, reason: 'no_focus_event' };
  const res = touchWindowsFocusEvent(lock.focusEventName, { signal: true });
  return {
    activated: res.ok,
    reason: res.ok ? 'signaled' : res.error || (res.exists ? 'signal_failed' : 'missing'),
  };
}

/**
 * Atomically publish lock payload via temp file + hard-link (falls back to wx create on unsupported FS).
 * Guarantees lock readers never see a half-written file from this writer.
 */
function tryAtomicCreateLockFile(lockFile, content) {
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpFile = `${lockFile}.${process.pid}.${nonce}.tmp`;
  fs.writeFileSync(tmpFile, content, 'utf8');
  try {
    fs.linkSync(tmpFile, lockFile);
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw err;
    }
    // Fallback for filesystems that disallow hard links
    const fd = fs.openSync(lockFile, 'wx');
    try {
      fs.writeFileSync(fd, content, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }
}

/**
 * Acquire an exclusive atomic single-instance lock at `<dataDir>/monitor/runtime.lock`.
 */
export function acquireSingleInstanceLock(options = {}) {
  const { monitorDir, monitorLockFile } = getDataPaths(options);
  fs.mkdirSync(monitorDir, { recursive: true });

  const queryIdentityFn = typeof options._queryProcessIdentity === 'function' ? options._queryProcessIdentity : queryProcessIdentity;
  const version = options.version || '1.7.3';
  const myPid = process.pid;
  const myIdentity = queryIdentityFn(myPid);
  const myNonce = crypto.randomBytes(8).toString('hex');
  const mode = options.mode === 'legacy_popout' ? 'legacy_popout' : 'standalone';
  const payload = sanitizeLockPayload({
    pid: myPid,
    hostPid: options.hostPid ?? null,
    startedAtMs: Date.now(),
    processCreationTime: myIdentity?.creationTimeIso || null,
    processCreationTimeMs: myIdentity?.creationTimeMs || null,
    execHint: myIdentity?.execName || path.basename(process.execPath),
    nonce: myNonce,
    focusEventName: options.focusEventName || (mode === 'standalone' ? buildFocusEventName(myPid) : null),
    mode,
    version,
  });

  const maxAttempts = 6;
  const pendingGraceMs = Number.isFinite(Number(options._pendingGraceMs)) ? Number(options._pendingGraceMs) : PENDING_LOCK_GRACE_MS;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      tryAtomicCreateLockFile(monitorLockFile, JSON.stringify(payload, null, 2));
      let currentLock = { ...payload };
      let released = false;

      const update = (patch = {}) => {
        if (released) return currentLock;
        currentLock = sanitizeLockPayload({
          ...currentLock,
          ...patch,
          pid: myPid,
          startedAtMs: currentLock.startedAtMs,
          processCreationTime: currentLock.processCreationTime,
          processCreationTimeMs: currentLock.processCreationTimeMs,
          execHint: currentLock.execHint,
          nonce: currentLock.nonce,
        });
        const tmpFile = `${monitorLockFile}.${myPid}.${Date.now()}.tmp`;
        try {
          fs.writeFileSync(tmpFile, JSON.stringify(currentLock, null, 2), 'utf8');
          fs.renameSync(tmpFile, monitorLockFile);
        } catch {
          try {
            if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
          } catch {
            // ignore
          }
        }
        return currentLock;
      };

      const release = () => {
        if (released) return;
        released = true;
        try {
          const state = readLockFileState(monitorLockFile);
          if (!state.lock || (Number(state.lock.pid) === myPid && state.lock.nonce === myNonce)) {
            if (fs.existsSync(monitorLockFile)) fs.unlinkSync(monitorLockFile);
          }
        } catch {
          // ignore
        }
      };

      return { acquired: true, lockFile: monitorLockFile, lock: currentLock, update, release };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }

      const state = readLockFileState(monitorLockFile);
      if (!state.exists) {
        continue;
      }

      if (state.pendingWrite && attempt < maxAttempts - 1) {
        // Respect grace period for a lock file actively being written
        sleepSync(Math.min(180, Math.max(40, Math.floor(pendingGraceMs / 4))));
        continue;
      }

      if (state.lock) {
        const live = verifyLockLive(state.lock, { queryIdentityFn });
        if (live.alive) {
          return {
            acquired: false,
            lockFile: monitorLockFile,
            existingLock: state.lock,
            ownerMode: state.lock.mode || 'standalone',
            reason: state.lock.mode === 'legacy_popout' ? 'legacy_popout_active' : live.reason,
          };
        }
      } else if (state.pendingWrite) {
        return {
          acquired: false,
          lockFile: monitorLockFile,
          existingLock: null,
          reason: 'lock_initializing',
        };
      }

      // Stale / corrupt / PID-reused lock: remove safely and retry atomically
      try {
        fs.unlinkSync(monitorLockFile);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') {
          return {
            acquired: false,
            lockFile: monitorLockFile,
            existingLock: state.lock,
            reason: `stale_unlink_failed:${unlinkErr?.code || 'err'}`,
          };
        }
      }
    }
  }

  const finalState = readLockFileState(monitorLockFile);
  return {
    acquired: false,
    lockFile: monitorLockFile,
    existingLock: finalState.lock,
    reason: finalState.pendingWrite ? 'lock_initializing' : 'lock_contention',
  };
}
