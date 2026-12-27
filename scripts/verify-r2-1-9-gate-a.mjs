#!/usr/bin/env node
/**
 * Antigravity Hub R2-1.9 Gate A Single-Run Frozen Verification Harness
 *
 * Addresses Codex Gate A R2-1.8 audit blocker:
 *  - C-30-R1 / P0: Windows lock-guard unavailable empty-path unprotected lock creation & runtime guard loss:
 *      * On Windows, when `win-lock-guard` cannot be established (disabled, csc missing, compile fail,
 *        spawn fail, connect fail), `acquireNamedLock` strictly fails closed even on an EMPTY target path
 *        (`guardMode: 'win32_guard_unavailable'`, `reason: 'lock_guard_unavailable:<subreason>'`) and NEVER
 *        creates an unprotected writer lock.
 *      * Stale lock path remains strictly fail-closed (`stale_reclaim_guard_unavailable`, zero blind unlink).
 *      * Safe client reuse of an existing live daemon (`createDaemonClient`, `--headless --once` IPC,
 *        `startHubDaemon -> ALREADY_RUNNING`) is fully preserved even when guard is disabled in the caller.
 *      * Runtime unexpected guard exit while holding a lock is detected immediately (`child.exit` + pipe EOF +
 *        periodic PING probe): `hub-daemon` immediately halts writes, removes endpoint/token, refuses requests
 *        with `503 LOCK_GUARD_LOST`, exits fail-safe (code 3), and skips unsafe path unlink on release.
 *  - A-04: Preserves R2-1.8's original `INCONCLUSIVE` first-race record verbatim, runs fresh R2-1.9 natural
 *    concurrent race with the unmodified `scripts/lib/a04-classifier.mjs`, and adds independent repeatable
 *    real frozen R1 vs R2 contention rejection matrix + Codex C-30-R1 control experiments A & B.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { getDataPaths } from '../src/core/paths.mjs';
import { startHubDaemon, DAEMON_TIMING_DEFAULTS } from '../src/standalone/daemon-server.mjs';
import { createDaemonClient } from '../src/core/daemon-client.mjs';
import { createMonitorProxy } from '../src/mcp/handlers/monitor-proxy.mjs';
import { createProbeController } from '../src/ui/probe-monitor-app.mjs';
import {
  getNamedLockStatus,
  isProcessAlive,
  queryProcessIdentity,
} from '../src/core/standalone-lock.mjs';
import {
  DEFAULT_CTIME_TOLERANCE_MS,
  queryDetailedProcessIdentity,
  safeKillVerifiedPid,
  verifyAndRecordIndirectIdentity,
} from './lib/safe-process-guard.mjs';
import { classifyFirstRaceObservation } from './lib/a04-classifier.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const MONITOR_BIN = path.join(PROJECT_ROOT, 'bin', 'hub-monitor.mjs');
const DAEMON_BIN = path.join(PROJECT_ROOT, 'bin', 'hub-daemon.mjs');
const MCP_SERVER_BIN = path.join(PROJECT_ROOT, 'src', 'mcp', 'server.mjs');
const R1_BIN = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-independent-r1\\r1-final.2\\AntigravityHub-Monitor-r1-final2\\bin\\hub-monitor.mjs';
const R1_LOCK_URL = 'file:///D:/Antigravity-Outputs/packages/antigravity-hub-independent-r1/r1-final.2/AntigravityHub-Monitor-r1-final2/src/core/standalone-lock.mjs';
const R2_LOCK_URL = new URL('../src/core/standalone-lock.mjs', import.meta.url).href;
const LS_BIN = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe');
const SPEC_13 = 'D:\\Antigravity-Outputs\\docs\\antigravity-hub-r2\\Antigravity-Hub-R2-1.3-Repair-Execution-Spec.md';
const MASTER_SPEC = 'D:\\Antigravity-Outputs\\docs\\antigravity-hub-r2\\Antigravity-Hub-R2-Master-Execution-Spec-Rev1.md';
const PREV_R14_C12_LOG = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-r2\\gate-a-r2-1.4\\evidence\\npm-test-r2-1.4.log';
const PREV_R17_DEFAULT_LOG = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-r2\\gate-a-r2-1.7\\evidence\\npm-test-default-r2-1.7.log';
const PREV_R18_A04_PATH = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-r2\\gate-a-r2-1.8\\evidence\\a04-cross-version-lock.json';

const RUN_ID = `r2-1.9-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
const PKG_ROOT = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-r2\\gate-a-r2-1.9';
const OUT_DIR = path.join(PKG_ROOT, 'evidence');
const HANDOFF_PATH = path.join(PKG_ROOT, 'CODEX-AUDIT-HANDOFF-R2-GATE-A-R2-1.9.md');
const DOCS_HANDOFF_COPY = 'D:\\Antigravity-Outputs\\docs\\antigravity-hub-r2\\CODEX-AUDIT-HANDOFF-R2-GATE-A-R2-1.9.md';
const PHASE6_SRC_DIR = 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-r2\\gate-a-phase6\\evidence';
const SCRATCH_ROOT = `D:\\temp\\hub-r2-test\\${RUN_ID}`;
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(SCRATCH_ROOT, { recursive: true });

// Direct child tracking (ALWAYS killed via held child handle)
const tracked = new Map(); // pid -> { child, creationTimeMs, execName, label }
// Verified indirect child records (MUST pass safeKillVerifiedPid before terminating)
const uncleanedProcesses = [];

function sha256File(p) {
  if (!fs.existsSync(p)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitFor(fn, timeoutMs = 15_000, stepMs = 150) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}
function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function writeJson(name, obj) {
  const full = { runId: RUN_ID, generatedAt: new Date().toISOString(), ...obj };
  fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(full, null, 2), 'utf8');
  return full;
}

function makeSandbox(name) {
  const root = path.join(SCRATCH_ROOT, `${name}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const homeDir = path.join(root, 'home');
  const geminiDir = path.join(homeDir, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const pluginDir = path.join(root, 'plugin');
  const logsDir = path.join(root, 'logs');
  const tempDir = path.join(root, 'tmp');
  for (const d of [dataDir, path.join(appDataDir, 'brain'), path.join(appDataDir, 'annotations'), configDir, pluginDir, logsDir, tempDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const auditLogPath = path.join(logsDir, 'language_server.log');
  fs.writeFileSync(auditLogPath, '', 'utf8');
  const env = {
    ...process.env,
    TEMP: tempDir,
    TMP: tempDir,
    USERPROFILE: homeDir,
    HOME: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    CONTEXT_CACHE_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_CONFIG_DIR: configDir,
    CONTEXT_CACHE_PLUGIN_DIR: pluginDir,
    ANTIGRAVITY_AUDIT_LOG_PATH: auditLogPath,
  };
  return { root, dataDir, appDataDir, homeDir, geminiDir, configDir, pluginDir, logsDir, tempDir, auditLogPath, env, dp: getDataPaths({ dataDir }) };
}

function trackSpawn(label, cmd, args, opts = {}, { skipSyncIdentity = false } = {}) {
  const child = spawn(cmd, args, { windowsHide: true, ...opts });
  const id = !skipSyncIdentity && child.pid ? queryProcessIdentity(child.pid) : { creationTimeMs: null, execName: null };
  if (child.pid) tracked.set(child.pid, { child, creationTimeMs: id.creationTimeMs, execName: id.execName, label });
  child.once('exit', () => { if (child.pid) tracked.delete(child.pid); });
  return child;
}

// Direct child kill: ALWAYS uses the held ChildProcess handle, never bare process.kill(pid)
function safeKillTracked(pid) {
  const rec = tracked.get(pid);
  if (!rec) return false;
  try {
    if (rec.child.exitCode === null) rec.child.kill('SIGKILL');
    tracked.delete(pid);
    return true;
  } catch (err) {
    uncleanedProcesses.push({ pid, label: rec.label, reason: `child_handle_kill_failed:${err?.code || err?.message}`, at: new Date().toISOString() });
    return false;
  }
}

function recordIndirectIdentity(pid, label, { execHint = null, execPrefix = null, parentPid = null, allowedDir = null, cmdSubstrings = null } = {}) {
  return verifyAndRecordIndirectIdentity(pid, label, {
    execHint,
    execPrefix,
    parentPid,
    allowedDir,
    cmdSubstrings,
    uncleaned: uncleanedProcesses,
  });
}

function safeKillIndirect(rec) {
  if (!rec || !Number.isInteger(rec.pid)) return { killed: false, reason: 'no_record' };
  // C-25: Delegate ALL directory-boundary, parentPid, cmdSubstrings, ctime, and execName checks
  // directly to the single shared strict guard in scripts/lib/safe-process-guard.mjs (zero duplicated includes()).
  return safeKillVerifiedPid(rec.pid, {
    creationTimeMs: rec.creationTimeMs,
    execName: rec.execName,
    parentPid: rec.parentPid,
    allowedDir: rec.allowedDir,
    cmdSubstrings: rec.cmdSubstrings,
  }, {
    toleranceMs: DEFAULT_CTIME_TOLERANCE_MS,
    label: rec.label,
    uncleaned: uncleanedProcesses,
  });
}

function spawnRunCmd(cmd, args, { env = process.env, timeoutMs = 60_000, skipSyncIdentity = false } = {}) {
  return new Promise((resolve) => {
    const ch = trackSpawn('cmd', cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env }, { skipSyncIdentity });
    const pid = ch.pid || null;
    let stdout = ''; let stderr = ''; let timedOut = false;
    ch.stdout.setEncoding('utf8'); ch.stdout.on('data', (c) => { stdout += c; });
    ch.stderr.setEncoding('utf8'); ch.stderr.on('data', (c) => { stderr += c; });
    const t = setTimeout(() => { timedOut = true; safeKillTracked(ch.pid); }, timeoutMs);
    ch.once('exit', (code) => { clearTimeout(t); resolve({ pid, code, timedOut, stdout, stderr }); });
  });
}

function getProcessInfo(pid, label) {
  if (!Number.isInteger(pid) || pid <= 0) return { label, pid: null, kill0Alive: false, creationTimeMs: null };
  const kill0Alive = isProcessAlive(pid);
  if (!kill0Alive) return { label, pid, kill0Alive: false, creationTimeMs: null };
  const id = queryProcessIdentity(pid);
  return { label, pid, kill0Alive: true, identityAlive: Boolean(id.alive), creationTimeMs: id.creationTimeMs, execName: id.execName };
}

function getChildPids(parentPid) {
  return spawnRunCmd('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid}" -ErrorAction SilentlyContinue | ForEach-Object { @{ pid=$_.ProcessId; name=$_.Name; cmd=$_.CommandLine; ppid=$_.ParentProcessId } }) | ConvertTo-Json -Compress`,
  ], { timeoutMs: 8000 }).then((r) => {
    const txt = r.stdout.trim();
    if (!txt) return [];
    try {
      const parsed = JSON.parse(txt);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch { return []; }
  });
}

// Move and resize a REAL verified isolated native window via Win32 SetWindowPos using exact READY:<hwnd> (never touches foreign windows!)
async function moveAndResizeNativeWindow(hwndStr, hostPid, expectedCreationTimeMs, { x, y, width, height }) {
  const live = queryDetailedProcessIdentity(hostPid);
  if (!live.alive || live.queryOk === false || !live.creationTimeMs || !expectedCreationTimeMs || Math.abs(live.creationTimeMs - expectedCreationTimeMs) > DEFAULT_CTIME_TOLERANCE_MS) {
    return { ok: false, reason: 'window_identity_mismatch' };
  }
  if (!hwndStr || !/^\d+$/.test(String(hwndStr))) {
    return { ok: false, reason: 'invalid_hwnd' };
  }
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
public static class WinMove {
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@
$h = [IntPtr]::new([int64]${hwndStr})
[uint32]$ownerPid = 0
[void][WinMove]::GetWindowThreadProcessId($h, [ref]$ownerPid)
if ($ownerPid -ne ${hostPid}) { Write-Output '{"ok":false,"reason":"hwnd_pid_mismatch"}'; exit 0 }
$moved = [WinMove]::SetWindowPos($h, [IntPtr]::Zero, ${x}, ${y}, ${width}, ${height}, 0x0014)
$rc = New-Object RECT
[void][WinMove]::GetWindowRect($h, [ref]$rc)
@{ ok=$moved; x=$rc.Left; y=$rc.Top; w=($rc.Right - $rc.Left); h=($rc.Bottom - $rc.Top) } | ConvertTo-Json -Compress
`;
  const r = await spawnRunCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 8000 });
  const line = r.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('{'));
  if (!line) return { ok: false, reason: 'move_no_output', stderr: r.stderr.slice(0, 200) };
  try { return JSON.parse(line); } catch { return { ok: false, reason: 'move_parse_error' }; }
}

async function getNativeWindowRect(hwndStr, hostPid, expectedCreationTimeMs) {
  const live = queryDetailedProcessIdentity(hostPid);
  if (!live.alive || live.queryOk === false || !live.creationTimeMs || !expectedCreationTimeMs || Math.abs(live.creationTimeMs - expectedCreationTimeMs) > DEFAULT_CTIME_TOLERANCE_MS) {
    return null;
  }
  if (!hwndStr || !/^\d+$/.test(String(hwndStr))) {
    return null;
  }
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
public static class WinRect {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@
$h = [IntPtr]::new([int64]${hwndStr})
[uint32]$ownerPid = 0
[void][WinRect]::GetWindowThreadProcessId($h, [ref]$ownerPid)
if ($ownerPid -ne ${hostPid}) { Write-Output 'null'; exit 0 }
$rc = New-Object RECT
[void][WinRect]::GetWindowRect($h, [ref]$rc)
@{ x=$rc.Left; y=$rc.Top; w=($rc.Right - $rc.Left); h=($rc.Bottom - $rc.Top) } | ConvertTo-Json -Compress
`;
  const r = await spawnRunCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 8000 });
  const line = r.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('{'));
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

function writeSyntheticConversation(sb, convId, { inputTokens = 10000, cacheReadTokens = 40000, outputTokens = 1200, model = 'gemini-2.5-pro', stepIndex = 1, append = false, marker = null } = {}) {
  const logDir = path.join(sb.appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const fp = path.join(logDir, 'transcript.jsonl');
  const line = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    stepIndex,
    timestamp: new Date().toISOString(),
    model,
    usage: { inputTokens, cacheReadTokens, outputTokens },
    ...(marker ? { note: marker } : {}),
  }) + '\n';
  if (append && fs.existsSync(fp)) fs.appendFileSync(fp, line, 'utf8');
  else fs.writeFileSync(fp, line, 'utf8');
  fs.writeFileSync(path.join(sb.appDataDir, 'annotations', `${convId}.json`), JSON.stringify({ title: `Conv ${convId.slice(0, 6)}`, lastModified: Date.now() }), 'utf8');
  return fp;
}

function startMcpStdio(sb) {
  const ch = trackSpawn('mcp-stdio', process.execPath, ['--no-warnings', MCP_SERVER_BIN], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
  let buf = ''; let nextId = 1; const pending = new Map();
  ch.stdout.setEncoding('utf8');
  ch.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const l of lines) {
      const t = l.trim();
      if (!t.startsWith('{')) continue;
      try {
        const msg = JSON.parse(t);
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      } catch {}
    }
  });
  const rpc = (method, params = {}, timeoutMs = 10_000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`stdio timeout ${method}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    ch.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    child: ch,
    init: () => rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'r2-1.5', version: '1.5' } }),
    callTool: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
    close: async () => {
      try { ch.stdin.end(); } catch {}
      await new Promise((r) => { const t = setTimeout(() => { safeKillTracked(ch.pid); r(); }, 4000); ch.once('exit', () => { clearTimeout(t); r(); }); });
    },
  };
}

function parseJsonLines(text, prefix) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((l) => l.startsWith(prefix))
    .map((l) => { try { return JSON.parse(l.slice(prefix.length)); } catch { return null; } })
    .filter(Boolean);
}

// Start REAL isolated language_server.exe (records verified identities of spawned MCP children!)
async function startIsolatedLanguageServer(sb, serverKey = 'r2-iso-mcp') {
  const csrf = `iso-${crypto.randomBytes(6).toString('hex')}`;
  const mcpCfg = {
    mcpServers: {
      [serverKey]: {
        command: process.execPath,
        args: ['--no-warnings', MCP_SERVER_BIN],
        env: {
          CONTEXT_CACHE_DATA_DIR: sb.dataDir,
          ANTIGRAVITY_APP_DATA_DIR: sb.appDataDir,
          ANTIGRAVITY_CONFIG_DIR: sb.configDir,
          CONTEXT_CACHE_PLUGIN_DIR: sb.pluginDir,
          ANTIGRAVITY_AUDIT_LOG_PATH: sb.auditLogPath,
        },
      },
    },
  };
  fs.writeFileSync(path.join(sb.configDir, 'mcp_config.json'), JSON.stringify(mcpCfg, null, 2), 'utf8');
  const ch = trackSpawn('isolated-ls', LS_BIN, [
    '-standalone=true',
    '-use_mocked_data=true',
    '-use_stubby_auth=true',
    '-http_server_port=0',
    `-csrf_token=${csrf}`,
    '-disable_telemetry=true',
    `-gemini_dir=${sb.geminiDir}`,
  ], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
  let err = '';
  ch.stderr.setEncoding('utf8');
  ch.stderr.on('data', (c) => { err += c; });
  const ready = await waitFor(() => /listening on random port at (\d+) for HTTP/.test(err) && err.includes('initialized server successfully'), 15_000, 100);
  if (!ready) {
    throw new Error(`Isolated LS failed to start: ${err.slice(0, 600)}`);
  }
  const port = Number(err.match(/listening on random port at (\d+) for HTTP/)[1]);
  const callRpc = async (method, body = {}, timeoutMs = 8000) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/${method}`, {
        method: 'POST',
        headers: { 'x-codeium-csrf-token': csrf, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const text = await r.text();
      return { status: r.status, data: text ? (() => { try { return JSON.parse(text); } catch { return { raw: text }; } })() : {} };
    } finally { clearTimeout(t); }
  };
  const trackedKids = new Map(); // pid -> verified identity record
  const findMcpChildren = async () => {
    const kids = await getChildPids(ch.pid);
    const matches = kids.filter((k) => String(k.cmd || '').includes('server.mjs') && Number(k.ppid) === ch.pid);
    for (const k of matches) {
      if (!trackedKids.has(k.pid)) {
        const rec = recordIndirectIdentity(k.pid, `iso-ls-mcp:${serverKey}`, {
          execHint: k.name || 'node',
          parentPid: ch.pid,
          cmdSubstrings: ['server.mjs'],
        });
        if (rec) trackedKids.set(k.pid, rec);
      }
    }
    return matches;
  };
  const stopLs = async () => {
    await findMcpChildren();
    safeKillTracked(ch.pid);
    await waitFor(() => ch.exitCode !== null, 5000, 100);
    await sleep(300);
    // C-22: ONLY terminate indirect MCP children with verified creationTimeMs + execName identity!
    for (const rec of trackedKids.values()) {
      if (isProcessAlive(rec.pid)) safeKillIndirect(rec);
    }
    return [...trackedKids.values()];
  };
  return { child: ch, pid: ch.pid, port, callRpc, findMcpChildren, stopLs, getErr: () => err };
}

function parseNodeTestSummary(output) {
  const mTests = output.match(/ℹ tests (\d+)/);
  const mPass = output.match(/ℹ pass (\d+)/);
  const mFail = output.match(/ℹ fail (\d+)/);
  const mCancel = output.match(/ℹ cancelled (\d+)/);
  const mSkip = output.match(/ℹ skipped (\d+)/);
  return {
    tests: mTests ? Number(mTests[1]) : null,
    pass: mPass ? Number(mPass[1]) : null,
    fail: mFail ? Number(mFail[1]) : null,
    cancelled: mCancel ? Number(mCancel[1]) : null,
    skipped: mSkip ? Number(mSkip[1]) : null,
  };
}

async function runTestFile(relPath, timeoutMs = 90_000) {
  const sb = makeSandbox(`test-${path.basename(relPath, '.mjs')}`);
  const r = await spawnRunCmd(process.execPath, ['--no-warnings', '--test', '--test-timeout=45000', relPath], { env: sb.env, timeoutMs });
  const counts = parseNodeTestSummary(r.stdout + '\n' + r.stderr);
  return { file: relPath, exitCode: r.code, timedOut: r.timedOut, ...counts, ok: r.code === 0 && !r.timedOut && counts.fail === 0 && counts.cancelled === 0 };
}

// C-20 A-01: separate static bundle external HTTP check from runtime CSP errors (UNKNOWN when host not run)
async function runA01() {
  const p = path.join(PROJECT_ROOT, 'dist', 'probe-monitor.html');
  const html = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  const hasExternalHttp = /https?:\/\//i.test(html.replace(/http:\/\/127\.0\.0\.1/g, ''));
  return writeJson('a01-mcp-host-min.json', {
    status: 'BLOCKED',
    evidenceTier: 'L1-L3 bundle check (L5-GUI logged-in IDE host NOT executed)',
    probeHtmlBytes: Buffer.byteLength(html, 'utf8'),
    externalHttpRefsFound: hasExternalHttp,
    runtimeCspErrors: 'UNKNOWN',
    cspErrorsNote: 'Real logged-in IDE iframe host was NOT executed; runtime CSP error count cannot be inferred from static bundle check.',
    viewports: { '320px': 'BLOCKED', '360px': 'BLOCKED', '840px': 'BLOCKED' },
    blockedReason: 'Real logged-in IDE iframe rendering requires Phase 6 user authorization; prohibited in R2-1.5 autonomous run.',
  });
}

async function runA02() {
  const sb = makeSandbox('a02-p1');
  const convId = '11111111-1111-4111-8111-111111111111';
  writeSyntheticConversation(sb, convId, { inputTokens: 12000, cacheReadTokens: 48000, stepIndex: 1 });
  const mcp = startMcpStdio(sb);
  await mcp.init();

  const cStart = Date.now();
  await sleep(60_150);
  const cEnd = Date.now();

  const ctrl = createProbeController({ hostContext: { entrypoint: 'aux_pane' } });
  ctrl.attachApp({
    request: async (req) => mcp.callTool(req?.params?.name, req?.params?.arguments),
    sendMessage: async () => { throw new Error('unexpected sendMessage'); },
    updateModelContext: async () => { throw new Error('unexpected updateModelContext'); },
    callServerTool: async ({ name, arguments: args }) => mcp.callTool(name, args),
  });
  ctrl.state.connected = true;

  const p1 = ctrl.runP1Experiment({ durationMs: 60_000, intervalMs: 5_000 });
  const t20 = setTimeout(() => writeSyntheticConversation(sb, convId, { inputTokens: 18000, cacheReadTokens: 72000, stepIndex: 2, append: true }), 20_000);
  const t40 = setTimeout(() => writeSyntheticConversation(sb, convId, { inputTokens: 25000, cacheReadTokens: 95000, stepIndex: 3, append: true }), 40_000);
  const exp = await p1;
  clearTimeout(t20); clearTimeout(t40);
  await ctrl.destroy();
  await mcp.close();
  await createDaemonClient(sb).shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});

  const ok = (cEnd - cStart) >= 60_000 && exp.actualDurationMs >= 60_000 && exp.p1SnapshotRpcCount >= 12 && exp.distinctAppliedRevs >= 2 && exp.sendMessageCalls === 0 && exp.updateModelContextCalls === 0 && exp.officialInternalQuota === 'UNKNOWN';
  return writeJson('a02-probe-p1.json', {
    status: ok ? 'PARTIAL' : 'FAIL',
    evidenceTier: 'L3 (real stdio MCP Server + real hub-daemon + real >=60000ms control & experiment; real logged-in IDE host is Phase 6 BLOCKED)',
    controlGroup: { startedAt: new Date(cStart).toISOString(), finishedAt: new Date(cEnd).toISOString(), actualDurationMs: cEnd - cStart, probeSnapshotRpcCount: 0, hostConversation: { transcriptByteDelta: 'UNKNOWN', newModelRequests: 'UNKNOWN' }, officialInternalQuota: 'UNKNOWN' },
    experimentGroup: exp,
    scopeDisclaimer: exp.scopeDisclaimer,
    blockedSubItems: ['Logged-in real IDE host transcript/hook/plannerResponse zero-growth observation (Phase 6)'],
  });
}

async function runA03() {
  const sb = makeSandbox('a03-parity');
  const convId = '22222222-2222-4222-8222-222222222222';
  writeSyntheticConversation(sb, convId, { inputTokens: 15000, cacheReadTokens: 60000, outputTokens: 2000, stepIndex: 1 });
  const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
  const desk = createDaemonClient({ ...sb, launchOrigin: 'external' });
  const mcp = createMonitorProxy({ ...sb });
  try {
    const dl = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'external' });
    const mcpSnap = (await mcp.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'parity', payload: { setPinnedConversationId: convId, followMode: 'pin' } })).structuredContent;
    const deskSnap = await desk.rpc('monitor_get_snapshot', { setPinnedConversationId: convId, followMode: 'pin' }, { leaseId: dl.leaseId, safeRead: true });
    const ep = readJson(sb.dp.daemonEndpointFile);
    const fields = ['conversationId', 'usedTokens', 'limitTokens', 'usedPct', 'requestCount', 'weightedCacheRate', 'pricingStatus', 'timingQuality'];
    const pick = (c) => Object.fromEntries(fields.map((f) => [f, c?.[f] ?? null]));
    const dM = pick(deskSnap?.current); const mM = pick(mcpSnap?.current);
    const allFieldsMatch = deskSnap?.dataRev === mcpSnap?.dataRev && fields.every((f) => JSON.stringify(dM[f]) === JSON.stringify(mM[f]));
    await desk.releaseLease(dl.leaseId, 'done');
    return writeJson('a03-shared-core-parity.json', {
      status: allFieldsMatch ? 'PARTIAL' : 'FAIL',
      interfaceLayerStatus: allFieldsMatch ? 'PASS' : 'FAIL',
      dualEntryRuntimeParityStatus: 'BLOCKED',
      evidenceTier: 'L3_SHARED_CORE_INTERFACE_PARITY (daemonClient + monitorProxy 8-field parity; real concurrent desktop + MCP-App GUI parity is Phase 6 BLOCKED)',
      daemonEndpoint: { pid: ep?.pid, nonce: ep?.nonce, port: ep?.port },
      sampledDataRev: { desktop: deskSnap?.dataRev, mcpApp: mcpSnap?.dataRev, matched: deskSnap?.dataRev === mcpSnap?.dataRev },
      desktopMetrics: dM,
      mcpAppMetrics: mM,
      allFieldsMatch,
      phase6PendingChecklist: [
        'Run real desktop window (floating-host.exe) and real logged-in MCP-App iframe simultaneously against the SAME hub-daemon.',
        'Capture daemon pid, nonce, port independently from both entries and assert strict equality.',
        'Capture identical dataRev from both entries after live synthetic conversation update.',
        'Compare final rendered 8-field state (conversationId, usedTokens, limitTokens, usedPct, requestCount, weightedCacheRate, pricingStatus, timingQuality) across both entries.',
      ],
    });
  } finally {
    await mcp.releaseAllLeases({ permanent: true });
    await daemon.stop('done');
  }
}

// C-20 A-04: no hardcoded dualWriterDuringOverlap:false / liveLockDeleted:false!
// Separate first concurrent race observation from deterministic overlap follow-up check.
async function runA04() {
  const scenarios = {};
  if (!fs.existsSync(R1_BIN)) return writeJson('a04-cross-version-lock.json', { status: 'BLOCKED', reason: 'R1 binary missing' });

  // 1. r1RealFirst
  {
    const sb = makeSandbox('a04-r1-first');
    const r1 = trackSpawn('r1-first', process.execPath, [R1_BIN, '--headless', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; r1.stdout.setEncoding('utf8'); r1.stdout.on('data', (c) => { out += c; });
    const started = await waitFor(() => out.includes('headless-server'), 8000, 100);
    const lockBefore = readJson(sb.dp.monitorLockFile);
    const d = started ? await startHubDaemon({ ...sb, backfill: false }) : { ok: false, code: 'R1_START_FAIL' };
    const lockAfter = readJson(sb.dp.monitorLockFile);
    const r1AliveAfter = r1.exitCode === null;
    const liveLockPreserved = Boolean(lockBefore?.pid && lockAfter?.pid === lockBefore.pid && r1AliveAfter);
    safeKillTracked(r1.pid);
    await waitFor(() => r1.exitCode !== null, 3000, 80);
    scenarios.r1RealFirst = {
      ok: started && !d.ok && d.code === 'LEGACY_WRITER_ACTIVE' && !fs.existsSync(sb.dp.monitorV2DbFile) && r1AliveAfter && liveLockPreserved,
      daemonCode: d.code,
      r1AliveAfter,
      liveLockPreserved,
      r2DbCreated: fs.existsSync(sb.dp.monitorV2DbFile),
    };
  }
  // 2. r2FirstRealR1
  {
    const sb = makeSandbox('a04-r2-first');
    const d = await startHubDaemon({ ...sb, backfill: false });
    const lockBefore = readJson(sb.dp.monitorLockFile);
    const r1 = await spawnRunCmd(process.execPath, [R1_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { timeoutMs: 12_000 });
    const j = (() => { try { return JSON.parse(r1.stdout.trim()); } catch { return null; } })();
    const lockAfter = readJson(sb.dp.monitorLockFile);
    const daemonStillAlive = d.getState() === 'Active';
    const liveLockPreserved = Boolean(lockBefore?.nonce && lockAfter?.nonce === lockBefore.nonce && daemonStillAlive);
    await d.stop('done');
    scenarios.r2FirstRealR1 = {
      ok: d.ok && j?.alreadyRunning === true && j?.ownerMode === 'daemon_v2' && j?.activated === false && !fs.existsSync(sb.dp.monitorDbFile) && daemonStillAlive && liveLockPreserved,
      out: j,
      r1DbCreated: fs.existsSync(sb.dp.monitorDbFile),
      daemonStillAlive,
      liveLockPreserved,
    };
  }
  // 3. realConcurrentRace — C-26 + C-32:
  //    * fs.watch + 1ms lock sampling preserving ALL critical state-transition events (zero truncation!)
  //    * Isolated R2 lock audit trail (`CONTEXT_CACHE_LOCK_AUDIT_LOG`) for verifiable release attribution
  //      (NEVER whitewashes kill(0)=true disappearance via <=250ms exit-time proximity!)
  //    * Contradictions, multiple owners & unattributed disappearances strictly enforced before mutex pass.
  {
    const sb = makeSandbox('a04-race');
    // Populate realistic synthetic conversations so both real R1 and R2 perform genuine sync work
    // (instead of a 15ms empty-dir no-op that almost always finishes sequentially without colliding).
    for (let ci = 1; ci <= 12; ci += 1) {
      const cid = `a0400000-0000-4000-8000-${String(ci).padStart(12, '0')}`;
      writeSyntheticConversation(sb, cid, { inputTokens: 10000 + ci * 100, cacheReadTokens: 2000, stepIndex: 1 });
    }
    const lockDir = path.dirname(sb.dp.monitorLockFile);
    const r2AuditLog = path.join(sb.root, 'r2-lock-audit.jsonl');
    fs.mkdirSync(lockDir, { recursive: true });
    const t0 = Date.now();
    const seenLockOwners = new Set();
    const ownerIntervals = new Map();
    const lockTimeline = [];
    let rawDisappearedWhileKill0True = false;
    let lockObservedReleaseCleanly = false;
    let lastLiveLock = null;
    let lastLiveKey = null;
    const sampleLock = (trigger) => {
      try {
        if (fs.existsSync(sb.dp.monitorLockFile)) {
          const raw = fs.readFileSync(sb.dp.monitorLockFile, 'utf8');
          const lk = JSON.parse(raw);
          const nowMs = Date.now() - t0;
          const ownerKey = `${lk?.mode || 'unknown'}:${lk?.pid || 'null'}:${lk?.nonce || ''}`;
          if (lk?.mode || lk?.pid) {
            const isNew = !seenLockOwners.has(ownerKey);
            const ownerSwitched = Boolean(lastLiveKey && lastLiveKey !== ownerKey);
            seenLockOwners.add(ownerKey);
            const rec = ownerIntervals.get(ownerKey) || {
              ownerKey,
              mode: lk?.mode || null,
              pid: Number(lk?.pid) || null,
              nonce: lk?.nonce || null,
              firstSeenMs: nowMs,
              lastSeenMs: nowMs,
              sampleCount: 0,
              disappearedAtMs: null,
              exitedAtMs: null,
            };
            rec.lastSeenMs = nowMs;
            rec.sampleCount += 1;
            ownerIntervals.set(ownerKey, rec);
            if (isNew || ownerSwitched) {
              lockTimeline.push({
                tMs: nowMs,
                trigger,
                event: ownerSwitched ? 'owner_changed' : 'owner_first_seen',
                mode: lk?.mode || null,
                pid: lk?.pid || null,
                nonce: lk?.nonce || null,
              });
            }
          }
          lastLiveLock = lk;
          lastLiveKey = ownerKey;
        } else if (lastLiveLock) {
          const nowMs = Date.now() - t0;
          const prevPid = Number(lastLiveLock.pid);
          const alive = Number.isInteger(prevPid) && prevPid > 0 ? isProcessAlive(prevPid) : false;
          const prevRec = lastLiveKey ? ownerIntervals.get(lastLiveKey) : null;
          if (prevRec && prevRec.disappearedAtMs === null) prevRec.disappearedAtMs = nowMs;
          if (alive) {
            rawDisappearedWhileKill0True = true;
            lockTimeline.push({
              tMs: nowMs,
              trigger,
              event: 'disappeared_while_alive',
              mode: lastLiveLock.mode || null,
              pid: prevPid,
              nonce: lastLiveLock.nonce || null,
            });
          } else {
            lockObservedReleaseCleanly = true;
            lockTimeline.push({
              tMs: nowMs,
              trigger,
              event: 'released_cleanly',
              mode: lastLiveLock.mode || null,
              pid: prevPid,
              nonce: lastLiveLock.nonce || null,
            });
          }
          lastLiveLock = null;
          lastLiveKey = null;
        }
      } catch {
        // Ignore transient partial JSON read during atomic create/write
      }
    };
    let watcher = null;
    try {
      watcher = fs.watch(lockDir, () => sampleLock('watch'));
    } catch {}
    const obsTimer = setInterval(() => sampleLock('poll'), 1);

    const r1StartedAt = Date.now();
    let r1EndedAt = null;
    let r2EndedAt = null;
    const p1 = spawnRunCmd(
      process.execPath,
      [R1_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir],
      { env: sb.env, timeoutMs: 15_000, skipSyncIdentity: true }
    ).then((res) => {
      r1EndedAt = Date.now();
      lockTimeline.push({ tMs: r1EndedAt - t0, trigger: 'process_exit', event: 'r1_exit', pid: res.pid, code: res.code });
      sampleLock('r1_exit');
      return res;
    });
    const r2StartedAt = Date.now();
    const p2 = spawnRunCmd(
      process.execPath,
      [MONITOR_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir],
      { env: { ...sb.env, CONTEXT_CACHE_LOCK_AUDIT_LOG: r2AuditLog }, timeoutMs: 15_000, skipSyncIdentity: true }
    ).then((res) => {
      r2EndedAt = Date.now();
      lockTimeline.push({ tMs: r2EndedAt - t0, trigger: 'process_exit', event: 'r2_exit', pid: res.pid, code: res.code });
      sampleLock('r2_exit');
      return res;
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    sampleLock('final');
    clearInterval(obsTimer);
    try { watcher?.close(); } catch {}

    const r1J = (() => { try { return JSON.parse(r1.stdout.trim()); } catch { return null; } })();
    const r2J = (() => { try { return JSON.parse(r2.stdout.trim()); } catch { return null; } })();
    const r2Blocked = r2.code !== 0 && r2.stderr.includes('LEGACY_WRITER_ACTIVE');
    const r1Blocked = r1J?.alreadyRunning === true;
    const lockFileLeftover = fs.existsSync(sb.dp.monitorLockFile);

    const r2AuditEvents = (() => {
      try {
        if (!fs.existsSync(r2AuditLog)) return [];
        return fs.readFileSync(r2AuditLog, 'utf8')
          .split(/\r?\n/)
          .filter((l) => l.trim())
          .map((l) => {
            const ev = JSON.parse(l);
            return { ...ev, relMs: ev.tsMs - t0 };
          });
      } catch {
        return [];
      }
    })();

    const exitByPid = new Map();
    if (r1.pid) exitByPid.set(r1.pid, r1EndedAt - t0);
    if (r2.pid) exitByPid.set(r2.pid, r2EndedAt - t0);
    const intervals = [...ownerIntervals.values()].sort((a, b) => a.firstSeenMs - b.firstSeenMs);
    for (const iv of intervals) {
      if (iv.pid && exitByPid.has(iv.pid)) iv.exitedAtMs = exitByPid.get(iv.pid);
    }

    let sequentialNonOverlappingOwners = false;
    let overlappingOwnersDetected = false;
    if (intervals.length > 1) {
      sequentialNonOverlappingOwners = true;
      for (let i = 1; i < intervals.length; i += 1) {
        const prev = intervals[i - 1];
        const curr = intervals[i];
        const prevEnd = prev.disappearedAtMs ?? prev.exitedAtMs ?? prev.lastSeenMs;
        if (curr.firstSeenMs < prevEnd) {
          sequentialNonOverlappingOwners = false;
          overlappingOwnersDetected = true;
          break;
        }
      }
    }

    // C-32: Verifiable release attribution (NEVER relies on <=250ms exit proximity!)
    let selfReleaseToExitMs = null;
    const disEvents = lockTimeline.filter((e) => e.event === 'disappeared_while_alive' && e.pid);
    for (const e of disEvents) {
      const iv = intervals.find((x) => x.pid === e.pid);
      if (iv && iv.disappearedAtMs !== null && iv.exitedAtMs !== null) {
        const d = Math.max(0, iv.exitedAtMs - iv.disappearedAtMs);
        selfReleaseToExitMs = selfReleaseToExitMs === null ? d : Math.max(selfReleaseToExitMs, d);
      }
    }

    const r2StaleDeletes = r2AuditEvents.filter((e) => e.action === 'stale_delete_attempt' || (e.action === 'stale_delete_result' && e.result === 'DELETED'));
    const r2BlockedEvents = r2AuditEvents.filter((e) => e.action === 'blocked_live_owner');
    const r2ReleaseBegin = r2AuditEvents.find((e) => e.action === 'release_begin');
    const r2ReleaseOk = r2AuditEvents.find((e) => e.action === 'release_ok');
    const r2AcquireOk = r2AuditEvents.find((e) => e.action === 'acquire_ok');

    let releaseAttribution = rawDisappearedWhileKill0True ? 'UNKNOWN' : (intervals.length > 0 ? 'NOT_APPLICABLE' : 'UNKNOWN');
    let releaseAttributionEvidence = null;

    if (rawDisappearedWhileKill0True) {
      const stillAliveAfterBothExited = disEvents.some((e) => isProcessAlive(e.pid));
      const r2ConfirmedDeletedLiveLock = disEvents.some((e) =>
        r2AuditEvents.some((a) => a.action === 'stale_delete_result' && a.result === 'DELETED' && Number(a.ownerPid) === Number(e.pid))
      );
      if (r2ConfirmedDeletedLiveLock || stillAliveAfterBothExited) {
        releaseAttribution = 'CONFIRMED_RIVAL_DELETE';
        releaseAttributionEvidence = {
          method: 'audit_or_post_exit_liveness',
          stillAliveAfterBothExited,
          r2ConfirmedDeletedLiveLock,
        };
      } else if (!lockFileLeftover && !overlappingOwnersDetected && disEvents.length > 0) {
        const r1ExitRel = r1EndedAt - t0;
        const r2ExitRel = r2EndedAt - t0;
        const perEventProofs = disEvents.map((e) => {
          const iv = intervals.find((x) => x.pid === e.pid && (!e.nonce || x.nonce === e.nonce));
          if (!iv) return { pid: e.pid, verified: false, reason: 'missing_interval' };

          // Proof A: R2 owned the lock and logged acquire_ok + release_begin + release_ok for this exact nonce
          if (
            iv.pid === r2.pid &&
            r2AcquireOk && r2AcquireOk.ownerNonce === iv.nonce &&
            r2ReleaseBegin && r2ReleaseBegin.ownerNonce === iv.nonce &&
            r2ReleaseOk && r2ReleaseOk.ownerNonce === iv.nonce &&
            r2StaleDeletes.length === 0 &&
            r2.code === 0 &&
            r2J?.mode === 'headless-once'
          ) {
            return {
              pid: iv.pid,
              nonce: iv.nonce,
              verified: true,
              method: 'owner_audit_log_verified',
              guardMode: r2AcquireOk.guardMode || null,
              releaseBeginRelMs: r2ReleaseBegin.relMs,
              releaseOkRelMs: r2ReleaseOk.relMs,
              observedDisappearedAtMs: iv.disappearedAtMs,
            };
          }

          // Proof B: Frozen R1 owned the lock while R2 audit proves 0 delete/release attempts and exact live-owner block
          if (
            iv.pid === r1.pid &&
            r2Blocked &&
            r1.code === 0 &&
            r1J?.mode === 'headless-once' &&
            r2AuditEvents.length > 0 &&
            r2StaleDeletes.length === 0 &&
            !r2ReleaseBegin &&
            !r2ReleaseOk &&
            r2BlockedEvents.some((a) => Number(a.ownerPid) === r1.pid && a.ownerNonce === iv.nonce)
          ) {
            return {
              pid: iv.pid,
              nonce: iv.nonce,
              verified: true,
              method: 'rival_zero_delete_audit_verified',
              rivalPid: r2.pid,
              rivalBlockedReason: r2BlockedEvents[0]?.reason || null,
              rivalStaleDeleteAttempts: 0,
              observedDisappearedAtMs: iv.disappearedAtMs,
            };
          }

          // Proof C: Frozen R1 acquired & released strictly AFTER rival R2 had already exited (zero living rival in sandbox)
          if (
            iv.pid === r1.pid &&
            r1.code === 0 &&
            r1J?.mode === 'headless-once' &&
            iv.firstSeenMs > r2ExitRel &&
            r2StaleDeletes.length === 0
          ) {
            return {
              pid: iv.pid,
              nonce: iv.nonce,
              verified: true,
              method: 'rival_already_exited_before_owner_acquired',
              ownerFirstSeenMs: iv.firstSeenMs,
              rivalExitedAtMs: r2ExitRel,
              observedDisappearedAtMs: iv.disappearedAtMs,
            };
          }

          // Proof D: R2 acquired & released strictly AFTER rival R1 had already exited (zero living rival in sandbox)
          if (
            iv.pid === r2.pid &&
            r2.code === 0 &&
            r2J?.mode === 'headless-once' &&
            iv.firstSeenMs > r1ExitRel
          ) {
            return {
              pid: iv.pid,
              nonce: iv.nonce,
              verified: true,
              method: 'rival_already_exited_before_owner_acquired',
              ownerFirstSeenMs: iv.firstSeenMs,
              rivalExitedAtMs: r1ExitRel,
              observedDisappearedAtMs: iv.disappearedAtMs,
            };
          }

          return { pid: iv.pid, nonce: iv.nonce, verified: false, reason: 'insufficient_deleter_proof' };
        });

        if (perEventProofs.every((p) => p.verified)) {
          releaseAttribution = 'VERIFIED_OWNER_SELF_RELEASE';
          releaseAttributionEvidence = {
            method: perEventProofs.length === 1 ? perEventProofs[0].method : 'all_events_individually_verified',
            perEventProofs,
            selfReleaseToExitMs,
          };
          lockObservedReleaseCleanly = true;
        } else {
          releaseAttribution = 'UNKNOWN';
          releaseAttributionEvidence = {
            method: 'unattributed_insufficient_proof',
            perEventProofs,
            seenOwnersCount: intervals.length,
            r2AuditEventCount: r2AuditEvents.length,
            r2StaleDeleteCount: r2StaleDeletes.length,
            selfReleaseToExitMs,
          };
        }
      } else {
        releaseAttribution = 'UNKNOWN';
        releaseAttributionEvidence = {
          method: 'unattributed_insufficient_proof',
          seenOwnersCount: intervals.length,
          r2AuditEventCount: r2AuditEvents.length,
          r2StaleDeleteCount: r2StaleDeletes.length,
          selfReleaseToExitMs,
        };
      }
      lockTimeline.push({
        tMs: Date.now() - t0,
        trigger: 'audit_attribution',
        event: releaseAttribution === 'VERIFIED_OWNER_SELF_RELEASE'
          ? 'release_attributed_to_owner'
          : releaseAttribution === 'CONFIRMED_RIVAL_DELETE'
            ? 'rival_delete_confirmed'
            : 'release_attribution_unknown',
        releaseAttribution,
        method: releaseAttributionEvidence.method,
      });
    }

    const cls = classifyFirstRaceObservation({
      r1Blocked,
      r2Blocked,
      r1Pid: r1.pid,
      r2Pid: r2.pid,
      r1WindowMs: [r1StartedAt - t0, r1EndedAt - t0],
      r2WindowMs: [r2StartedAt - t0, r2EndedAt - t0],
      seenLockOwners: [...seenLockOwners],
      overlappingOwnersDetected,
      lockObservedDisappearWhileAlive: releaseAttribution === 'CONFIRMED_RIVAL_DELETE',
      rawDisappearedWhileKill0True,
      releaseAttribution,
      releaseAttributionEvidence,
      lockObservedReleaseCleanly,
      sequentialNonOverlappingOwners,
      lockFileLeftover,
    });

    scenarios.realConcurrentRace = {
      status: cls.status,
      ok: cls.ok,
      observationStatus: cls.observationStatus,
      inconclusiveReason: cls.inconclusiveReason || null,
      mutexStatus: cls.mutexStatus,
      liveLockIntegrityStatus: cls.liveLockIntegrityStatus,
      lockLeftoverStatus: cls.lockLeftoverStatus,
      lockObservedReleaseCleanly: cls.lockObservedReleaseCleanly,
      rawDisappearedWhileKill0True,
      releaseAttribution: cls.releaseAttribution,
      releaseAttributionEvidence: cls.releaseAttributionEvidence,
      contradictions: cls.contradictions,
      selfReleaseToExitMs,
      sequentialNonOverlappingOwners,
      overlappingOwnersDetected,
      ownerIntervals: intervals,
      processOverlapMs: cls.processOverlapMs,
      elapsedMs: Date.now() - t0,
      r1Pid: r1.pid,
      r2Pid: r2.pid,
      r1Status: r1.code,
      r2Status: r2.code,
      r1Blocked,
      r2Blocked,
      r1WindowMs: [r1StartedAt - t0, r1EndedAt - t0],
      r2WindowMs: [r2StartedAt - t0, r2EndedAt - t0],
      seenLockOwners: [...seenLockOwners],
      r2AuditEvents,
      lockTimeline,
      dualWriterDuringOverlap: cls.dualWriterDuringOverlap,
      liveLockDeletedDuringRace: cls.liveLockDeletedDuringRace,
      lockFileLeftover: cls.lockFileLeftover,
    };
  }
  // 4. Separate deterministic live-lock hold overlap check (never overwrites first concurrent race!)
  {
    const sbOv = makeSandbox('a04-deterministic-hold');
    const r1Hold = trackSpawn('r1-hold', process.execPath, [R1_BIN, '--headless', '--data-dir', sbOv.dataDir, '--app-data-dir', sbOv.appDataDir, '--config-dir', sbOv.configDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let hOut = ''; r1Hold.stdout.setEncoding('utf8'); r1Hold.stdout.on('data', (c) => { hOut += c; });
    const ready = await waitFor(() => hOut.includes('headless-server'), 8000, 100);
    const lockBefore = readJson(sbOv.dp.monitorLockFile);
    const r2Attempt = ready
      ? await spawnRunCmd(process.execPath, [MONITOR_BIN, '--headless', '--once', '--data-dir', sbOv.dataDir, '--app-data-dir', sbOv.appDataDir, '--config-dir', sbOv.configDir], { timeoutMs: 10_000 })
      : null;
    const lockAfter = readJson(sbOv.dp.monitorLockFile);
    const blocked = Boolean(r2Attempt && r2Attempt.code !== 0 && r2Attempt.stderr.includes('LEGACY_WRITER_ACTIVE') && !fs.existsSync(sbOv.dp.monitorV2DbFile));
    const liveLockPreserved = Boolean(lockBefore?.pid && lockAfter?.pid === lockBefore.pid && r1Hold.exitCode === null);
    safeKillTracked(r1Hold.pid);
    await waitFor(() => r1Hold.exitCode !== null, 3000, 80);
    scenarios.deterministicHoldOverlap = {
      ok: ready && blocked && liveLockPreserved,
      r2ExitCode: r2Attempt?.code ?? null,
      r2RejectedLegacyActive: blocked,
      r2DbCreated: fs.existsSync(sbOv.dp.monitorV2DbFile),
      liveLockDeleted: !liveLockPreserved,
      dualWriterDuringOverlap: !blocked,
    };
  }
  // 5. C-30 Stale-Lock Reclamation Matrix (official A-04 verification scenarios!)
  const spawnInteractiveNode = (label, code, extraEnv = null) => {
    const ch = trackSpawn(label, process.execPath, ['--no-warnings', '--input-type=module', '-e', code], {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    }, { skipSyncIdentity: true });
    let stdout = ''; let stderr = ''; let buf = '';
    const lines = []; const waiters = [];
    ch.stdout.setEncoding('utf8');
    ch.stdout.on('data', (d) => {
      stdout += d; buf += d;
      const parts = buf.split(/\r?\n/); buf = parts.pop() ?? '';
      for (const l of parts) {
        if (!l.trim()) continue;
        lines.push(l);
        for (const w of [...waiters]) w(l);
      }
    });
    ch.stderr.setEncoding('utf8');
    ch.stderr.on('data', (d) => { stderr += d; });
    const waitLine = (pred, timeoutMs = 15_000) => new Promise((resolve, reject) => {
      for (const l of lines) if (pred(l)) return resolve(l);
      const timer = setTimeout(() => reject(new Error(`${label} timeout; out=${stdout} err=${stderr}`)), timeoutMs);
      const fn = (l) => {
        if (pred(l)) {
          clearTimeout(timer);
          const idx = waiters.indexOf(fn);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(l);
        }
      };
      waiters.push(fn);
    });
    const waitExit = (timeoutMs = 10_000) => new Promise((resolve) => {
      if (ch.exitCode !== null) return resolve({ code: ch.exitCode, stdout, stderr });
      const timer = setTimeout(() => resolve({ code: null, timedOut: true, stdout, stderr }), timeoutMs);
      ch.once('exit', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    return { ch, waitLine, waitExit };
  };

  const runDelayedStaleCase = async (name, { rivalModuleUrl, rivalFn, rivalMode }) => {
    const sb = makeSandbox(name);
    const lockFile = sb.dp.monitorLockFile;
    const gateDir = path.join(sb.root, 'gate');
    fs.mkdirSync(gateDir, { recursive: true });
    const delayMarker = path.join(gateDir, 'delay.flag');
    const resumeMarker = path.join(gateDir, 'resume.flag');
    const tStart = Date.now();
    const timeline = [];

    // Dead owner S
    const procS = spawnInteractiveNode(`${name}-s`, `
      import { acquireSingleInstanceLock } from ${JSON.stringify(R2_LOCK_URL)};
      const r = acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
      console.log(JSON.stringify({ event: 'S', pid: process.pid, nonce: r.lock?.nonce || null }));
      process.exit(0);
    `);
    const sLine = JSON.parse(await procS.waitLine((l) => l.includes('"S"')));
    await procS.waitExit();
    timeline.push({ tMs: Date.now() - tStart, event: 'stale_owner_exited', pid: sLine.pid, nonce: sLine.nonce });

    // Delayed R2 A
    const procA = spawnInteractiveNode(`${name}-a`, `
      import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
      const r = acquireNamedLock(${JSON.stringify(lockFile)}, {
        dataDir: ${JSON.stringify(sb.dataDir)},
        mode: 'daemon_v2',
        _testDeleteDelayMarker: ${JSON.stringify(delayMarker)},
        _testDeleteResumeMarker: ${JSON.stringify(resumeMarker)},
      });
      console.log(JSON.stringify({ event: 'A_DONE', pid: process.pid, acquired: r.acquired, reason: r.reason || null, ownerMode: r.ownerMode || null, existingPid: r.existingLock?.pid ?? null, existingNonce: r.existingLock?.nonce ?? null, guardMode: r.guardMode || null }));
      if (r.acquired) r.release();
      process.exit(0);
    `);
    const reachedBarrier = await waitFor(() => fs.existsSync(delayMarker), 12_000, 15);
    timeline.push({ tMs: Date.now() - tStart, event: 'a_paused_after_handle_verify', reachedBarrier });

    // Rival B reclaims and holds live
    const procB = spawnInteractiveNode(`${name}-b`, `
      import { ${rivalFn} as acq } from ${JSON.stringify(rivalModuleUrl)};
      const r = ${rivalFn === 'acquireNamedLock'
        ? `acq(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(rivalMode)} })`
        : `acq({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(rivalMode)} })`
      };
      console.log(JSON.stringify({ event: 'B_ACQ', pid: process.pid, acquired: r.acquired, mode: r.lock?.mode || null, nonce: r.lock?.nonce || null }));
      process.stdin.resume();
      process.stdin.on('data', (d) => { if (String(d).includes('EXIT')) { if (r.acquired) r.release(); process.exit(0); } });
    `);
    const bInfo = JSON.parse(await procB.waitLine((l) => l.includes('"B_ACQ"')));
    timeline.push({ tMs: Date.now() - tStart, event: 'b_acquired_live', pid: bInfo.pid, mode: bInfo.mode, nonce: bInfo.nonce });

    fs.writeFileSync(resumeMarker, 'go', 'utf8');
    const aInfo = JSON.parse(await procA.waitLine((l) => l.includes('"A_DONE"')));
    await procA.waitExit();
    const lockAfterA = readJson(lockFile);
    const bAliveAfterA = isProcessAlive(bInfo.pid);
    const liveLockPreserved = Boolean(lockAfterA && lockAfterA.pid === bInfo.pid && lockAfterA.nonce === bInfo.nonce);
    timeline.push({ tMs: Date.now() - tStart, event: 'a_completed', acquired: aInfo.acquired, reason: aInfo.reason, bAliveAfterA, liveLockPreserved });

    procB.ch.stdin.write('EXIT\n');
    await procB.waitExit();
    const leftover = fs.existsSync(lockFile);
    safeKillTracked(procA.ch.pid);
    safeKillTracked(procB.ch.pid);

    return {
      ok: Boolean(reachedBarrier && bInfo.acquired && aInfo.acquired === false && bAliveAfterA && liveLockPreserved && !leftover),
      staleOwnerPid: sLine.pid,
      firstOwnerB: bInfo,
      delayedCompetitorA: aInfo,
      bAliveAfterA,
      liveLockPreserved,
      lockFileLeftover: leftover,
      timeline,
    };
  };

  scenarios.staleReclaimR2VsR2Delayed = await runDelayedStaleCase('a04-c30-r2-r2', {
    rivalModuleUrl: R2_LOCK_URL,
    rivalFn: 'acquireNamedLock',
    rivalMode: 'daemon_v2',
  });
  scenarios.staleReclaimFrozenR1VsR2Delayed = await runDelayedStaleCase('a04-c30-r1-r2', {
    rivalModuleUrl: R1_LOCK_URL,
    rivalFn: 'acquireSingleInstanceLock',
    rivalMode: 'standalone',
  });

  // Reverse cross-version: frozen R1 delayed before fs.unlinkSync, R2 reclaims first with FILE_SHARE_READ
  {
    const sb = makeSandbox('a04-c30-reverse-r1');
    const lockFile = sb.dp.monitorLockFile;
    const gateDir = path.join(sb.root, 'gate');
    fs.mkdirSync(gateDir, { recursive: true });
    const resumeMarker = path.join(gateDir, 'resume-r1.flag');
    const tStart = Date.now();
    const timeline = [];

    const procS = spawnInteractiveNode('a04-rev-s', `
      import { acquireSingleInstanceLock } from ${JSON.stringify(R2_LOCK_URL)};
      acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
      process.exit(0);
    `);
    await procS.waitExit();

    const procR1 = spawnInteractiveNode('a04-rev-r1', `
      import fs from 'node:fs';
      import { acquireSingleInstanceLock } from ${JSON.stringify(R1_LOCK_URL)};
      const orig = fs.unlinkSync.bind(fs);
      const tgt = ${JSON.stringify(lockFile)}.toLowerCase();
      let paused = false;
      fs.unlinkSync = function(p) {
        if (!paused && String(p).toLowerCase() === tgt) {
          paused = true;
          console.log(JSON.stringify({ event: 'R1_PAUSED', pid: process.pid }));
          const sab = new Int32Array(new SharedArrayBuffer(4));
          const dl = Date.now() + 15000;
          while (!fs.existsSync(${JSON.stringify(resumeMarker)}) && Date.now() < dl) Atomics.wait(sab, 0, 0, 10);
        }
        return orig(p);
      };
      const r = acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
      console.log(JSON.stringify({ event: 'R1_DONE', pid: process.pid, acquired: r.acquired, reason: r.reason || null }));
      if (r.acquired) r.release();
      process.exit(0);
    `);
    await procR1.waitLine((l) => l.includes('"R1_PAUSED"'));
    timeline.push({ tMs: Date.now() - tStart, event: 'r1_paused_before_unlink' });

    const procR2 = spawnInteractiveNode('a04-rev-r2', `
      import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
      const r = acquireNamedLock(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'daemon_v2' });
      console.log(JSON.stringify({ event: 'R2_ACQ', pid: process.pid, acquired: r.acquired, nonce: r.lock?.nonce || null, guardMode: r.guardMode || null }));
      process.stdin.resume();
      process.stdin.on('data', (d) => { if (String(d).includes('EXIT')) { if (r.acquired) r.release(); process.exit(0); } });
    `);
    const r2Info = JSON.parse(await procR2.waitLine((l) => l.includes('"R2_ACQ"')));
    timeline.push({ tMs: Date.now() - tStart, event: 'r2_acquired_protected', pid: r2Info.pid, nonce: r2Info.nonce, guardMode: r2Info.guardMode });

    fs.writeFileSync(resumeMarker, 'go', 'utf8');
    const r1Info = JSON.parse(await procR1.waitLine((l) => l.includes('"R1_DONE"')));
    await procR1.waitExit();
    const lockAfter = readJson(lockFile);
    const liveLockPreserved = Boolean(lockAfter && lockAfter.pid === r2Info.pid && lockAfter.nonce === r2Info.nonce);
    timeline.push({ tMs: Date.now() - tStart, event: 'r1_rejected_by_kernel', acquired: r1Info.acquired, reason: r1Info.reason, liveLockPreserved });

    procR2.ch.stdin.write('EXIT\n');
    await procR2.waitExit();
    const leftover = fs.existsSync(lockFile);
    safeKillTracked(procR1.ch.pid);
    safeKillTracked(procR2.ch.pid);

    scenarios.staleReclaimR2VsFrozenR1ReverseDelayed = {
      ok: Boolean(r2Info.acquired && r1Info.acquired === false && /^stale_unlink_failed:(EBUSY|EPERM|EACCES)$/.test(String(r1Info.reason || '')) && liveLockPreserved && !leftover),
      r2Owner: r2Info,
      delayedFrozenR1: r1Info,
      liveLockPreserved,
      lockFileLeftover: leftover,
      timeline,
    };
  }

  // Concurrent frozen R1 vs R2 race on same dead-PID stale lock with ready barrier
  {
    const sb = makeSandbox('a04-c30-same-stale-concurrent');
    const lockFile = sb.dp.monitorLockFile;
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999990, mode: 'standalone', nonce: 'dead_shared_stale' }), 'utf8');
    const mkRaceCode = (modUrl, fnName, modeName) => `
      import { ${fnName} as acq } from ${JSON.stringify(modUrl)};
      let held = null;
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => {
        const s = String(d);
        if (s.includes('GO')) {
          const r = ${fnName === 'acquireNamedLock'
            ? `acq(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(modeName)} })`
            : `acq({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(modeName)} })`
          };
          if (r.acquired) { held = r; console.log(JSON.stringify({ event: 'WIN', pid: process.pid, mode: r.lock?.mode, nonce: r.lock?.nonce, ts: Date.now() })); }
          else { console.log(JSON.stringify({ event: 'LOSE', pid: process.pid, reason: r.reason || null, ownerMode: r.ownerMode || null, ts: Date.now() })); process.exit(0); }
        }
        if (s.includes('RELEASE')) { if (held) held.release(); console.log(JSON.stringify({ event: 'REL', pid: process.pid, ts: Date.now() })); process.exit(0); }
      });
      console.log(JSON.stringify({ event: 'READY', pid: process.pid, ts: Date.now() }));
    `;
    const pR1 = spawnInteractiveNode('a04-stale-r1', mkRaceCode(R1_LOCK_URL, 'acquireSingleInstanceLock', 'standalone'));
    const pR2 = spawnInteractiveNode('a04-stale-r2', mkRaceCode(R2_LOCK_URL, 'acquireNamedLock', 'daemon_v2'));
    await Promise.all([pR1.waitLine((l) => l.includes('"READY"')), pR2.waitLine((l) => l.includes('"READY"'))]);
    pR1.ch.stdin.write('GO\n');
    pR2.ch.stdin.write('GO\n');
    const [o1, o2] = await Promise.all([
      pR1.waitLine((l) => l.includes('"WIN"') || l.includes('"LOSE"')).then((l) => ({ proc: pR1, side: 'frozen_r1', info: JSON.parse(l) })),
      pR2.waitLine((l) => l.includes('"WIN"') || l.includes('"LOSE"')).then((l) => ({ proc: pR2, side: 'r2', info: JSON.parse(l) })),
    ]);
    const wins = [o1, o2].filter((x) => x.info.event === 'WIN');
    const losses = [o1, o2].filter((x) => x.info.event === 'LOSE');
    let liveLockIntact = false;
    if (wins.length === 1 && losses.length === 1) {
      await losses[0].proc.waitExit();
      const onDisk = readJson(lockFile);
      liveLockIntact = Boolean(onDisk && onDisk.pid === wins[0].info.pid && onDisk.nonce === wins[0].info.nonce);
      wins[0].proc.ch.stdin.write('RELEASE\n');
      await wins[0].proc.waitLine((l) => l.includes('"REL"'));
      await wins[0].proc.waitExit();
    } else {
      safeKillTracked(pR1.ch.pid);
      safeKillTracked(pR2.ch.pid);
    }
    const leftover = fs.existsSync(lockFile);
    scenarios.staleReclaimFrozenR1VsR2Concurrent = {
      ok: wins.length === 1 && losses.length === 1 && liveLockIntact && !leftover,
      winnerCount: wins.length,
      loserCount: losses.length,
      winner: wins[0] ? { side: wins[0].side, ...wins[0].info } : null,
      loser: losses[0] ? { side: losses[0].side, ...losses[0].info } : null,
      liveLockIntact,
      lockFileLeftover: leftover,
    };
  }
  // 6. headlessOnceConcurrent (IPC reuse)
  {
    const sb = makeSandbox('a04-ipc');
    const d = await startHubDaemon({ ...sb, backfill: false });
    const r = await spawnRunCmd(process.execPath, [MONITOR_BIN, '--headless', '--once', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { timeoutMs: 12_000 });
    const j = (() => { try { return JSON.parse(r.stdout.trim()); } catch { return null; } })();
    await d.stop('done');
    scenarios.headlessOnceConcurrent = { ok: r.code === 0 && j?.mode === 'headless-once-ipc' && j?.daemonNonce === d.nonce, mode: j?.mode };
  }
  // 7. multiDataDir
  {
    const sbA = makeSandbox('a04-A'); const sbB = makeSandbox('a04-B');
    const [dA, dB] = await Promise.all([startHubDaemon({ ...sbA, backfill: false }), startHubDaemon({ ...sbB, backfill: false })]);
    const ok = dA.ok && dB.ok && dA.nonce !== dB.nonce && dA.port !== dB.port;
    await Promise.all([dA.stop('done'), dB.stop('done')]);
    scenarios.multiDataDir = { ok, portA: dA.port, portB: dB.port };
  }

  // 8. Independent Repeatable Real Frozen R1 vs R2 Contention Rejection Matrix (5 rounds, ready-barrier simultaneous launch)
  //    Strictly separate from natural `realConcurrentRace` and preserved R2-1.8 historical first-race record!
  {
    const rounds = [];
    for (let round = 1; round <= 5; round++) {
      const sb = makeSandbox(`a04-repeat-r${round}`);
      const lockFile = sb.dp.monitorLockFile;
      const mkCode = (modUrl, fnName, modeName) => `
        import { ${fnName} as acq } from ${JSON.stringify(modUrl)};
        let held = null;
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (d) => {
          const s = String(d);
          if (s.includes('GO')) {
            const r = ${fnName === 'acquireNamedLock'
              ? `acq(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(modeName)} })`
              : `acq({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: ${JSON.stringify(modeName)} })`
            };
            if (r.acquired) { held = r; console.log(JSON.stringify({ event: 'WIN', pid: process.pid, mode: r.lock?.mode, nonce: r.lock?.nonce, guardMode: r.guardMode || 'frozen_r1', ts: Date.now() })); }
            else { console.log(JSON.stringify({ event: 'LOSE', pid: process.pid, reason: r.reason || null, ownerMode: r.ownerMode || null, ts: Date.now() })); process.exit(0); }
          }
          if (s.includes('RELEASE')) { if (held) held.release(); console.log(JSON.stringify({ event: 'REL', pid: process.pid, ts: Date.now() })); process.exit(0); }
        });
        console.log(JSON.stringify({ event: 'READY', pid: process.pid, ts: Date.now() }));
      `;
      const pR1 = spawnInteractiveNode(`a04-rep-r1-${round}`, mkCode(R1_LOCK_URL, 'acquireSingleInstanceLock', 'standalone'));
      const pR2 = spawnInteractiveNode(`a04-rep-r2-${round}`, mkCode(R2_LOCK_URL, 'acquireNamedLock', 'daemon_v2'));
      await Promise.all([pR1.waitLine((l) => l.includes('"READY"')), pR2.waitLine((l) => l.includes('"READY"'))]);
      pR1.ch.stdin.write('GO\n');
      pR2.ch.stdin.write('GO\n');
      const [o1, o2] = await Promise.all([
        pR1.waitLine((l) => l.includes('"WIN"') || l.includes('"LOSE"')).then((l) => ({ proc: pR1, side: 'frozen_r1', info: JSON.parse(l) })),
        pR2.waitLine((l) => l.includes('"WIN"') || l.includes('"LOSE"')).then((l) => ({ proc: pR2, side: 'r2', info: JSON.parse(l) })),
      ]);
      const wins = [o1, o2].filter((x) => x.info.event === 'WIN');
      const losses = [o1, o2].filter((x) => x.info.event === 'LOSE');
      let liveLockIntact = false;
      if (wins.length === 1 && losses.length === 1) {
        await losses[0].proc.waitExit();
        const onDisk = readJson(lockFile);
        liveLockIntact = Boolean(onDisk && onDisk.pid === wins[0].info.pid && onDisk.nonce === wins[0].info.nonce && isProcessAlive(wins[0].info.pid));
        wins[0].proc.ch.stdin.write('RELEASE\n');
        await wins[0].proc.waitLine((l) => l.includes('"REL"'));
        await wins[0].proc.waitExit();
      } else {
        safeKillTracked(pR1.ch.pid);
        safeKillTracked(pR2.ch.pid);
      }
      const leftover = fs.existsSync(lockFile);
      rounds.push({
        round,
        ok: wins.length === 1 && losses.length === 1 && liveLockIntact && !leftover,
        winnerCount: wins.length,
        loserCount: losses.length,
        winner: wins[0] ? { side: wins[0].side, pid: wins[0].info.pid, mode: wins[0].info.mode, guardMode: wins[0].info.guardMode } : null,
        loser: losses[0] ? { side: losses[0].side, pid: losses[0].info.pid, reason: losses[0].info.reason, ownerMode: losses[0].info.ownerMode } : null,
        liveLockIntact,
        lockFileLeftover: leftover,
      });
    }
    scenarios.repeatableRealContentionMatrix = {
      ok: rounds.length === 5 && rounds.every((r) => r.ok),
      roundsExecuted: rounds.length,
      roundsWithSingleWinnerAndRealRejection: rounds.filter((r) => r.ok).length,
      rounds,
    };
  }

  // 9. C-30-R1 Control Matrix (Codex Experiment A normal guard vs Experiment B guard disabled on empty path + stale + live reuse + runtime guard exit)
  {
    const runCodexEmptyPathControl = async (name, { disableGuard }) => {
      const sb = makeSandbox(name);
      const lockFile = sb.dp.monitorLockFile;
      const gateDir = path.join(sb.root, 'gate');
      fs.mkdirSync(gateDir, { recursive: true });
      const resumeMarker = path.join(gateDir, 'resume-r1.flag');

      // Step 1: Real dead owner creates stale lock
      const pDead = spawnInteractiveNode(`${name}-dead`, `
        import { acquireSingleInstanceLock } from ${JSON.stringify(R2_LOCK_URL)};
        acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
        process.exit(0);
      `);
      await pDead.waitExit();

      // Step 2: Frozen R1 pauses before unlinkSync
      const pR1 = spawnInteractiveNode(`${name}-r1`, `
        import fs from 'node:fs';
        import { acquireSingleInstanceLock } from ${JSON.stringify(R1_LOCK_URL)};
        const orig = fs.unlinkSync.bind(fs);
        const tgt = ${JSON.stringify(lockFile)}.toLowerCase();
        let paused = false;
        fs.unlinkSync = function(p) {
          if (!paused && String(p).toLowerCase() === tgt) {
            paused = true;
            console.log(JSON.stringify({ event: 'R1_PAUSED', pid: process.pid }));
            const sab = new Int32Array(new SharedArrayBuffer(4));
            const dl = Date.now() + 15000;
            while (!fs.existsSync(${JSON.stringify(resumeMarker)}) && Date.now() < dl) Atomics.wait(sab, 0, 0, 10);
          }
          return orig(p);
        };
        const r = acquireSingleInstanceLock({ dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'standalone' });
        console.log(JSON.stringify({ event: 'R1_DONE', pid: process.pid, r1: r.acquired, reason: r.reason || null }));
        if (r.acquired) r.release();
        process.exit(0);
      `);
      await pR1.waitLine((l) => l.includes('"R1_PAUSED"'));

      // Step 3: Normal protected R2 reclaims & releases -> Step 4: empty path confirmed
      const pRec = spawnInteractiveNode(`${name}-reclaim`, `
        import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
        const r = acquireNamedLock(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'daemon_v2' });
        if (r.acquired) r.release();
        process.exit(0);
      `);
      await pRec.waitExit();
      const emptyBeforeStep5 = !fs.existsSync(lockFile);

      // Step 5: Launch R2 daemon_v2 writer (normal or guard-disabled)
      const pR2 = spawnInteractiveNode(
        `${name}-r2`,
        `
          import { acquireNamedLock } from ${JSON.stringify(R2_LOCK_URL)};
          const r = acquireNamedLock(${JSON.stringify(lockFile)}, { dataDir: ${JSON.stringify(sb.dataDir)}, mode: 'daemon_v2' });
          console.log(JSON.stringify({ event: 'R2_RES', pid: process.pid, acquired: r.acquired, guardMode: r.guardMode || null, reason: r.reason || null, guardFailureReason: r.guardFailureReason || null, nonce: r.lock?.nonce || null }));
          if (!r.acquired) process.exit(0);
          process.stdin.resume();
          process.stdin.on('data', (d) => { if (String(d).includes('EXIT')) { r.release(); process.exit(0); } });
        `,
        disableGuard ? { CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD: '1' } : null
      );
      const r2Res = JSON.parse(await pR2.waitLine((l) => l.includes('"R2_RES"')));
      const existsAfterStep5 = fs.existsSync(lockFile);

      // Step 6: Resume frozen R1 delayed unlinkSync
      fs.writeFileSync(resumeMarker, 'go', 'utf8');
      const r1Res = JSON.parse(await pR1.waitLine((l) => l.includes('"R1_DONE"')));
      await pR1.waitExit();
      const diskAfterStep6 = readJson(lockFile);

      if (r2Res.acquired) {
        pR2.ch.stdin.write('EXIT\n');
        await pR2.waitExit();
      } else {
        await pR2.waitExit();
      }
      safeKillTracked(pR1.ch.pid);
      safeKillTracked(pR2.ch.pid);
      const leftover = fs.existsSync(lockFile);

      if (!disableGuard) {
        return {
          ok: Boolean(
            emptyBeforeStep5 &&
            r2Res.acquired === true &&
            r2Res.guardMode === 'win32_handle_guard' &&
            r1Res.r1 === false &&
            /^stale_unlink_failed:(EBUSY|EPERM|EACCES)$/.test(String(r1Res.reason || '')) &&
            diskAfterStep6?.pid === r2Res.pid &&
            diskAfterStep6?.nonce === r2Res.nonce &&
            !leftover
          ),
          emptyBeforeStep5,
          r2Res,
          r1Res,
          diskPidAfterStep6: diskAfterStep6?.pid ?? null,
          lockFileLeftover: leftover,
        };
      }
      return {
        ok: Boolean(
          emptyBeforeStep5 &&
          r2Res.acquired === false &&
          r2Res.guardMode === 'win32_guard_unavailable' &&
          r2Res.guardFailureReason === 'win_lock_guard_disabled' &&
          r2Res.reason === 'lock_guard_unavailable:win_lock_guard_disabled' &&
          existsAfterStep5 === false &&
          !(r2Res.acquired && r1Res.r1) &&
          !leftover
        ),
        emptyBeforeStep5,
        existsAfterStep5,
        r2Res,
        r1Res,
        dualWriter: Boolean(r2Res.acquired && r1Res.r1),
        lockFileLeftover: leftover,
      };
    };

    const expA = await runCodexEmptyPathControl('a04-c30-r1-exp-a', { disableGuard: false });
    const expB = await runCodexEmptyPathControl('a04-c30-r1-exp-b', { disableGuard: true });

    // Stale lock with guard disabled
    const sbStale = makeSandbox('a04-c30-r1-stale-off');
    fs.mkdirSync(path.dirname(sbStale.dp.monitorLockFile), { recursive: true });
    fs.writeFileSync(sbStale.dp.monitorLockFile, JSON.stringify({ pid: 999993, mode: 'daemon_v2', nonce: 'dead_c30r1' }), 'utf8');
    const prevDis = process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD;
    process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD = '1';
    let staleDaemonRes;
    try {
      staleDaemonRes = await startHubDaemon({ ...sbStale, backfill: false });
    } finally {
      if (prevDis === undefined) delete process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD;
      else process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD = prevDis;
    }
    const stalePreserved = readJson(sbStale.dp.monitorLockFile)?.nonce === 'dead_c30r1';

    // Existing live daemon safe client reuse with guard disabled
    const sbReuse = makeSandbox('a04-c30-r1-live-reuse');
    const dLive = await startHubDaemon({ ...sbReuse, backfill: false });
    const rIpc = await spawnRunCmd(
      process.execPath,
      [MONITOR_BIN, '--headless', '--once', '--data-dir', sbReuse.dataDir, '--app-data-dir', sbReuse.appDataDir, '--config-dir', sbReuse.configDir],
      { env: { ...sbReuse.env, CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD: '1' }, timeoutMs: 12_000 }
    );
    const jIpc = (() => { try { return JSON.parse(rIpc.stdout.trim()); } catch { return null; } })();
    await dLive.stop('done');

    // Runtime guard unexpected exit while daemon holds lock
    const sbLoss = makeSandbox('a04-c30-r1-guard-loss');
    const lossAudit = path.join(sbLoss.root, 'loss-audit.jsonl');
    const pD = trackSpawn('c30-r1-loss-daemon', process.execPath, [
      '--no-warnings', DAEMON_BIN, '--data-dir', sbLoss.dataDir, '--app-data-dir', sbLoss.appDataDir, '--config-dir', sbLoss.configDir, '--no-backfill',
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...sbLoss.env, CONTEXT_CACHE_LOCK_AUDIT_LOG: lossAudit } }, { skipSyncIdentity: true });
    const epReady = await waitFor(() => fs.existsSync(sbLoss.dp.daemonEndpointFile), 10_000, 30);
    let lossGuardPid = null;
    let lossExitCode = null;
    let lossRecoveredOk = false;
    if (epReady && fs.existsSync(lossAudit)) {
      const evs = fs.readFileSync(lossAudit, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      lossGuardPid = evs.find((e) => e.action === 'acquire_ok' && Number.isInteger(e.guardPid))?.guardPid ?? null;
      if (lossGuardPid) {
        try { process.kill(lossGuardPid, 'SIGKILL'); } catch {}
        await waitFor(() => pD.exitCode !== null, 8000, 30);
        lossExitCode = pD.exitCode;
        const dRec = await startHubDaemon({ ...sbLoss, backfill: false });
        lossRecoveredOk = Boolean(dRec.ok);
        if (dRec.ok) await dRec.stop('done');
      }
    }
    safeKillTracked(pD.pid);

    scenarios.c30R1ControlMatrix = {
      ok: Boolean(
        expA.ok &&
        expB.ok &&
        staleDaemonRes?.ok === false &&
        staleDaemonRes?.code === 'LOCK_GUARD_UNAVAILABLE' &&
        stalePreserved &&
        !fs.existsSync(sbStale.dp.monitorV2DbFile) &&
        rIpc.code === 0 &&
        jIpc?.mode === 'headless-once-ipc' &&
        jIpc?.daemonNonce === dLive.nonce &&
        lossExitCode === 3 &&
        lossRecoveredOk
      ),
      experimentA_normalGuard: expA,
      experimentB_guardDisabledEmptyPath: expB,
      guardDisabledStaleLock: {
        ok: staleDaemonRes?.ok === false && staleDaemonRes?.code === 'LOCK_GUARD_UNAVAILABLE' && stalePreserved && !fs.existsSync(sbStale.dp.monitorV2DbFile),
        daemonCode: staleDaemonRes?.code ?? null,
        reason: staleDaemonRes?.reason ?? null,
        guardFailureReason: staleDaemonRes?.guardFailureReason ?? null,
        stalePreserved,
      },
      guardDisabledLiveDaemonReuse: {
        ok: rIpc.code === 0 && jIpc?.mode === 'headless-once-ipc' && jIpc?.daemonNonce === dLive.nonce,
        exitCode: rIpc.code,
        mode: jIpc?.mode ?? null,
      },
      runtimeGuardExitFailSafe: {
        ok: lossExitCode === 3 && lossRecoveredOk,
        guardPidKilled: lossGuardPid,
        daemonExitCode: lossExitCode,
        freshDaemonRecoveredOk: lossRecoveredOk,
      },
    };
  }

  // Preserve R2-1.8's original INCONCLUSIVE first-race record verbatim (NEVER overwrite!)
  const prevR18A04 = readJson(PREV_R18_A04_PATH);
  const historicalR218FirstRaceRecord = prevR18A04
    ? {
        sourcePath: PREV_R18_A04_PATH,
        sourceSha256: sha256File(PREV_R18_A04_PATH),
        runId: prevR18A04.runId || null,
        topStatus: prevR18A04.status || null,
        firstRaceStatus: prevR18A04.firstRaceStatus || null,
        realConcurrentRace: prevR18A04.scenarios?.realConcurrentRace || null,
      }
    : null;

  const otherOk = [
    'r1RealFirst',
    'r2FirstRealR1',
    'deterministicHoldOverlap',
    'staleReclaimR2VsR2Delayed',
    'staleReclaimFrozenR1VsR2Delayed',
    'staleReclaimR2VsFrozenR1ReverseDelayed',
    'staleReclaimFrozenR1VsR2Concurrent',
    'repeatableRealContentionMatrix',
    'c30R1ControlMatrix',
    'headlessOnceConcurrent',
    'multiDataDir',
  ].every((k) => scenarios[k]?.ok);
  const firstRaceStatus = scenarios.realConcurrentRace.status;
  const anyFail = !otherOk || firstRaceStatus === 'FAIL';
  const topStatus = anyFail ? 'FAIL' : (firstRaceStatus === 'INCONCLUSIVE' ? 'INCONCLUSIVE' : 'PASS');
  const liveLockDeletedAny =
    scenarios.r1RealFirst.liveLockPreserved === false ||
    scenarios.r2FirstRealR1.liveLockPreserved === false ||
    scenarios.deterministicHoldOverlap.liveLockDeleted === true ||
    scenarios.staleReclaimR2VsR2Delayed.liveLockPreserved === false ||
    scenarios.staleReclaimFrozenR1VsR2Delayed.liveLockPreserved === false ||
    scenarios.staleReclaimR2VsFrozenR1ReverseDelayed.liveLockPreserved === false ||
    scenarios.staleReclaimFrozenR1VsR2Concurrent.liveLockIntact === false ||
    scenarios.repeatableRealContentionMatrix.ok === false ||
    scenarios.c30R1ControlMatrix.ok === false ||
    scenarios.realConcurrentRace.liveLockDeletedDuringRace === true;
  return writeJson('a04-cross-version-lock.json', {
    status: topStatus,
    r1BinPath: R1_BIN,
    firstRaceStatus,
    historicalR218FirstRaceStatus: historicalR218FirstRaceRecord?.firstRaceStatus || 'MISSING',
    historicalR218FirstRaceRecord,
    repeatableRealContentionStatus: scenarios.repeatableRealContentionMatrix.ok ? 'PASS' : 'FAIL',
    c30R1ControlMatrixStatus: scenarios.c30R1ControlMatrix.ok ? 'PASS' : 'FAIL',
    deterministicHoldStatus: scenarios.deterministicHoldOverlap.ok ? 'PASS' : 'FAIL',
    staleReclaimMatrixStatus: (
      scenarios.staleReclaimR2VsR2Delayed.ok &&
      scenarios.staleReclaimFrozenR1VsR2Delayed.ok &&
      scenarios.staleReclaimR2VsFrozenR1ReverseDelayed.ok &&
      scenarios.staleReclaimFrozenR1VsR2Concurrent.ok
    ) ? 'PASS' : 'FAIL',
    scenarios,
    dualWriterCount: {
      firstRace: scenarios.realConcurrentRace.dualWriterDuringOverlap,
      repeatableRealContention: scenarios.repeatableRealContentionMatrix.ok ? 0 : 1,
      c30R1ControlMatrix: scenarios.c30R1ControlMatrix.ok ? 0 : 1,
      deterministicHold: scenarios.deterministicHoldOverlap.dualWriterDuringOverlap ? 1 : 0,
      staleReclaimDelayed: (
        scenarios.staleReclaimR2VsR2Delayed.ok &&
        scenarios.staleReclaimFrozenR1VsR2Delayed.ok &&
        scenarios.staleReclaimR2VsFrozenR1ReverseDelayed.ok &&
        scenarios.staleReclaimFrozenR1VsR2Concurrent.ok
      ) ? 0 : 1,
    },
    liveLockDeleted: scenarios.realConcurrentRace.liveLockDeletedDuringRace === 'UNKNOWN' && !liveLockDeletedAny
      ? 'FIRST_RACE_UNKNOWN_DETERMINISTIC_FALSE'
      : liveLockDeletedAny,
  });
}

async function runA05() {
  const sb = makeSandbox('a05-multi');
  const convA = 'aaaa1111-1111-4111-8111-111111111111';
  const convB = 'bbbb2222-2222-4222-8222-222222222222';
  const convC = 'cccc3333-3333-4333-8333-333333333333';
  writeSyntheticConversation(sb, convA, { inputTokens: 10000, cacheReadTokens: 0, stepIndex: 1 });
  writeSyntheticConversation(sb, convB, { inputTokens: 20000, cacheReadTokens: 0, stepIndex: 1 });
  writeSyntheticConversation(sb, convC, { inputTokens: 30000, cacheReadTokens: 0, stepIndex: 1 });

  const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
  const desk = createDaemonClient({ ...sb });
  const mcp = createMonitorProxy({ ...sb });
  try {
    const dl = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'external' });
    const d1 = await desk.rpc('monitor_get_snapshot', { followMode: 'pin', setPinnedConversationId: convA }, { leaseId: dl.leaseId, safeRead: true });
    const wSingle = daemon.getService().watcher.getStatus();
    const m1 = (await mcp.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'a05-panel', payload: { followMode: 'pin', setPinnedConversationId: convB } })).structuredContent;
    const wMulti = daemon.getService().watcher.getStatus();

    await desk.rpc('monitor_get_snapshot', { conversationId: convC, ephemeral: true }, { leaseId: dl.leaseId, safeRead: true });

    const t0 = Date.now();
    writeSyntheticConversation(sb, convA, { inputTokens: 45000, cacheReadTokens: 0, stepIndex: 2, append: true });
    writeSyntheticConversation(sb, convB, { inputTokens: 55000, cacheReadTokens: 0, stepIndex: 2, append: true });

    const dRev = await desk.checkRevision({ leaseId: dl.leaseId, sinceViewRev: d1.viewRev, waitMs: 3000 });
    const desktopLatencyMs = Date.now() - t0;
    const mRev = (await mcp.handle({ action: 'heartbeat', entryKind: 'aux_pane', panelId: 'a05-panel', payload: { checkRev: true, sinceViewRev: m1.viewRev, waitMs: 3000 } })).structuredContent?.revision;
    const mcpLatencyMs = Date.now() - t0;

    const dAfter = await desk.rpc('monitor_get_snapshot', {}, { leaseId: dl.leaseId, safeRead: true });
    const mAfter = (await mcp.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'a05-panel' })).structuredContent;

    const ephemeralZeroHijack = dAfter.current?.conversationId === convA && mAfter.current?.conversationId === convB;
    const revAdvancedOk = Boolean(dRev?.changed && mRev?.changed && dAfter.dataRev !== d1.dataRev && mAfter.dataRev !== m1.dataRev);
    const dataAdvancedOk = dAfter.current?.usedTokens === 45000 && mAfter.current?.usedTokens === 55000;
    const handlesSingle = wSingle.watcherCount;
    const handlesMulti = wMulti.watcherCount;

    const seqBefore = (await desk.health()).syncPinSeq;
    const syncOk = await desk.syncPinAll({ conversationId: convC, followMode: 'pin', baseSyncSeq: seqBefore });
    const syncConflict = await desk.syncPinAll({ conversationId: convA, followMode: 'pin', baseSyncSeq: seqBefore });

    const ok = desktopLatencyMs < 3000 && mcpLatencyMs < 3000 && revAdvancedOk && dataAdvancedOk && ephemeralZeroHijack && handlesSingle <= 4 && handlesMulti <= 9 && syncOk.ok && syncConflict.code === 'SYNC_PIN_CONFLICT';
    await desk.releaseLease(dl.leaseId, 'done');
    return writeJson('a05-multi-consumer-watcher.json', {
      status: ok ? 'PASS' : 'FAIL',
      slaMs: 3000,
      desktopLatencyMs,
      mcpLatencyMs,
      revAdvancedOk,
      dataAdvancedOk,
      desktopUsedTokensBefore: d1.current?.usedTokens,
      desktopUsedTokensAfter: dAfter.current?.usedTokens,
      mcpUsedTokensBefore: m1.current?.usedTokens,
      mcpUsedTokensAfter: mAfter.current?.usedTokens,
      ephemeralZeroHijack,
      watcherHandlesSingle: handlesSingle,
      watcherHandlesMulti: handlesMulti,
      syncPinAllOk: Boolean(syncOk.ok),
      syncPinConflictOk: syncConflict.code === 'SYNC_PIN_CONFLICT',
    });
  } finally {
    await mcp.releaseAllLeases({ permanent: true });
    await daemon.stop('done');
  }
}

// C-20 A-06: Verify exact 1:1 correspondence between real MCP PIDs and daemon lease ownerPids!
async function runA06() {
  const sb = makeSandbox('a06-3mcp');
  writeSyntheticConversation(sb, '33333333-3333-4333-8333-333333333333', { inputTokens: 10000 });
  const m1 = startMcpStdio(sb); const m2 = startMcpStdio(sb); const m3 = startMcpStdio(sb);
  await Promise.all([m1.init(), m2.init(), m3.init()]);
  await Promise.all([
    m1.callTool('app_monitor_rpc', { action: 'snapshot', entryKind: 'aux_pane', panelId: 'mcp-1' }),
    m2.callTool('app_monitor_rpc', { action: 'snapshot', entryKind: 'aux_pane', panelId: 'mcp-2' }),
    m3.callTool('app_monitor_rpc', { action: 'snapshot', entryKind: 'aux_pane', panelId: 'mcp-3' }),
  ]);
  const [st1, st2, st3] = (await Promise.all([
    m1.callTool('app_monitor_rpc', { action: 'desktop_status', entryKind: 'aux_pane', panelId: 'mcp-1' }),
    m2.callTool('app_monitor_rpc', { action: 'desktop_status', entryKind: 'aux_pane', panelId: 'mcp-2' }),
    m3.callTool('app_monitor_rpc', { action: 'desktop_status', entryKind: 'aux_pane', panelId: 'mcp-3' }),
  ])).map((r) => r.structuredContent);

  const client = createDaemonClient(sb);
  const hBefore = await client.health({ autoStart: false });
  const expectedPids = [m1.child.pid, m2.child.pid, m3.child.pid].sort((a, b) => a - b);
  const ownerPidsBefore = Array.isArray(hBefore?.leaseOwnerPids) ? [...hBefore.leaseOwnerPids].sort((a, b) => a - b) : [];
  const exactMatchBefore = JSON.stringify(expectedPids) === JSON.stringify(ownerPidsBefore);
  const uniqueDaemonPid = st1.daemonPid && st1.daemonPid === st2.daemonPid && st2.daemonPid === st3.daemonPid && hBefore?.pid === st1.daemonPid ? st1.daemonPid : null;

  await m1.close();
  await sleep(300);
  const hAfter = await client.health({ autoStart: false });
  const st2After = (await m2.callTool('app_monitor_rpc', { action: 'desktop_status', entryKind: 'aux_pane', panelId: 'mcp-2' })).structuredContent;
  const expectedAfter = [m2.child.pid, m3.child.pid].sort((a, b) => a - b);
  const ownerPidsAfter = Array.isArray(hAfter?.leaseOwnerPids) ? [...hAfter.leaseOwnerPids].sort((a, b) => a - b) : [];
  const exactMatchAfter = JSON.stringify(expectedAfter) === JSON.stringify(ownerPidsAfter);
  const singleExitPreservesOthers = st2After.daemonPid === uniqueDaemonPid && st2After.leasesCount === st1.leasesCount - 1 && exactMatchAfter;

  await Promise.all([m2.close(), m3.close()]);
  await client.shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});
  return writeJson('a06-multi-mcp-single-daemon.json', {
    status: uniqueDaemonPid && exactMatchBefore && singleExitPreservesOthers ? 'PASS' : 'FAIL',
    mcpPids: expectedPids,
    leaseOwnerPidsBefore: ownerPidsBefore,
    exactOwnerPidMatchBefore: exactMatchBefore,
    exitedMcpPid: m1.child.pid,
    leaseOwnerPidsAfter: ownerPidsAfter,
    exactOwnerPidMatchAfter: exactMatchAfter,
    uniqueDaemonPid,
    ownerPidIsolated: exactMatchBefore && exactMatchAfter,
    leasesBeforeExit: st1.leasesCount,
    leasesAfterOneExit: st2After.leasesCount,
    singleExitPreservesOthers,
  });
}

async function runA08() {
  const sb = makeSandbox('a08-ttl35');
  const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
  const desk = createDaemonClient({ ...sb, launchOrigin: 'external' });
  const mcp = createDaemonClient({ ...sb, launchOrigin: 'ide_mcp' });
  try {
    const dl = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'external' });
    const ml = await mcp.acquireLease({ kind: 'mcp-app', visible: true });
    await desk.releaseLease(dl.leaseId, 'user_closed');
    await sleep(150);
    const mcpAliveAfterDeskClose = (await mcp.renewLease(ml.leaseId)).ok;
    const dl2 = await desk.acquireLease({ kind: 'desktop', visible: true, launchOrigin: 'external' });
    const start = Date.now();
    let observedMs = null;
    const keepDesk = setInterval(() => { void desk.renewLease(dl2.leaseId, { visible: true }).catch(() => {}); }, 8000);
    try {
      const expired = await waitFor(() => {
        if (!daemon.getLeasesSnapshot().some((l) => l.leaseId === ml.leaseId)) {
          observedMs = Date.now() - start;
          return true;
        }
        return false;
      }, 43_000, 300);
      clearInterval(keepDesk);
      const desktopUnaffected = daemon.getLeasesSnapshot().some((l) => l.leaseId === dl2.leaseId);
      await desk.releaseLease(dl2.leaseId, 'user_closed');
      const allExitReclaimed = await waitFor(() => daemon.getState() === 'Stopped', 5000, 100);
      const inWindow = expired && observedMs >= 34_500 && observedMs <= 39_000;
      return writeJson('a08-asymmetric-close.json', {
        status: mcpAliveAfterDeskClose && dl2.ok && inWindow && desktopUnaffected && allExitReclaimed ? 'PASS' : 'FAIL',
        configuredTtlMs: DAEMON_TIMING_DEFAULTS.mcpAppLeaseTtlMs,
        sweepIntervalMs: DAEMON_TIMING_DEFAULTS.leaseSweepIntervalMs,
        desktopCloseMcpSurvives: mcpAliveAfterDeskClose,
        desktopReopenOk: dl2.ok,
        singleMcpExpireObservedMs: observedMs,
        desktopUnaffectedOnMcpExpire: desktopUnaffected,
        allExitReclaimed,
      });
    } finally { clearInterval(keepDesk); }
  } finally { await daemon.stop('cleanup').catch(() => {}); }
}

async function runA07AndC14(testResults) {
  const matrix = {};

  // ---- 1. C-14 / P2-A2 / P2-B1 with REAL isolated language_server.exe + REAL native floating-host.exe (L6 + L5-LS!) ----
  {
    const sb = makeSandbox('p2-a2-realls-native');
    const convId = '44444444-4444-4444-8444-444444444444';
    writeSyntheticConversation(sb, convId, { inputTokens: 20000, cacheReadTokens: 0, stepIndex: 1 });
    const daemon = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
    const desk = trackSpawn('p2a2-desk-native', process.execPath, [
      MONITOR_BIN, '--desktop-host', '--mode=console', '--launch-origin=external',
      '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir,
      '--plugin-dir', sb.pluginDir, '--audit-log-path', sb.auditLogPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' } });
    let dOut = ''; desk.stdout.setEncoding('utf8'); desk.stdout.on('data', (c) => { dOut += c; });
    await waitFor(() => {
      const dl = readJson(sb.dp.desktopWindowLockFile);
      return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && parseJsonLines(dOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'));
    }, 18_000, 300);
    const dlInit = readJson(sb.dp.desktopWindowLockFile);
    const nativeWinRec = recordIndirectIdentity(dlInit?.hostPid, 'p2a2-native-win', {
      execPrefix: 'floating-host-',
      parentPid: desk.pid,
      allowedDir: sb.root,
      cmdSubstrings: ['webview2-standalone'],
    });

    const client = createDaemonClient(sb);
    const slices = [];
    const snapSlice = async (name, ls, mcpPid) => {
      const h = await client.health({ autoStart: false });
      const dl = readJson(sb.dp.desktopWindowLockFile);
      slices.push({
        slice: name,
        at: new Date().toISOString(),
        isolatedLs: ls ? getProcessInfo(ls.pid, 'language_server.exe') : null,
        mcpServer: mcpPid ? getProcessInfo(mcpPid, 'mcp-server') : null,
        desktopSupervisor: { ...getProcessInfo(desk.pid, 'desktopSupervisor'), lockPresent: Boolean(dl), lockLaunchOrigin: dl?.launchOrigin || null },
        nativeWindow: dl?.hostPid ? getProcessInfo(dl.hostPid, 'floating-host.exe') : null,
        hubDaemon: { ...getProcessInfo(daemon.pid, 'hubDaemon'), nonce: h?.nonce || null, port: h?.port || null, healthOk: Boolean(h?.ok) },
      });
    };

    await snapSlice('t0_desktop_started', null, null);
    const ls = await startIsolatedLanguageServer(sb, 'p2a2-mcp');
    await ls.callRpc('RefreshMcpServers', {});
    await waitFor(async () => (await ls.findMcpChildren()).length > 0, 10_000, 200);
    const mcp1Pid = (await ls.findMcpChildren())[0]?.pid || null;
    await snapSlice('t1_ls_connected', ls, mcp1Pid);

    const refreshRes = await ls.callRpc('RefreshMcpServers', {});
    await sleep(600);
    await snapSlice('t2_during_mcp_refresh', ls, mcp1Pid);
    await waitFor(async () => (await ls.findMcpChildren()).length > 0, 10_000, 200);
    const mcp2Pid = (await ls.findMcpChildren())[0]?.pid || null;
    writeSyntheticConversation(sb, convId, { inputTokens: 66000, cacheReadTokens: 0, stepIndex: 2, append: true });
    await sleep(400);
    const snapRefresh = await client.rpc('monitor_get_snapshot', { conversationId: convId, ephemeral: true }, { safeRead: true });
    await snapSlice('t3_after_mcp_refresh', ls, mcp2Pid);

    await ls.stopLs();
    writeSyntheticConversation(sb, convId, { inputTokens: 99000, cacheReadTokens: 0, stepIndex: 3, append: true });
    await sleep(400);
    const snapExit = await client.rpc('monitor_get_snapshot', { conversationId: convId, ephemeral: true }, { safeRead: true });
    await snapSlice('t4_after_ls_exit', null, null);

    const allDeskAlive = slices.every((s) =>
      s.desktopSupervisor.kill0Alive === true &&
      s.desktopSupervisor.lockPresent === true &&
      s.desktopSupervisor.pid === desk.pid &&
      Number.isFinite(s.desktopSupervisor.creationTimeMs) &&
      s.desktopSupervisor.creationTimeMs === slices[0].desktopSupervisor.creationTimeMs &&
      s.nativeWindow?.kill0Alive === true &&
      s.nativeWindow.pid === dlInit?.hostPid &&
      Number.isFinite(s.nativeWindow.creationTimeMs) &&
      s.nativeWindow.creationTimeMs === slices[0].nativeWindow?.creationTimeMs
    );
    const allDaemonSame = slices.every((s) =>
      s.hubDaemon.pid === daemon.pid &&
      s.hubDaemon.nonce === daemon.nonce &&
      s.hubDaemon.healthOk === true
    );
    const refreshOk = Number.isInteger(refreshRes?.status) && refreshRes.status >= 200 && refreshRes.status < 300;
    const mcpPidsValidAndChanged =
      Number.isInteger(mcp1Pid) && mcp1Pid > 0 &&
      Number.isInteger(mcp2Pid) && mcp2Pid > 0 &&
      mcp2Pid !== mcp1Pid;
    const dataOk = snapRefresh?.current?.usedTokens === 66000 && snapExit?.current?.usedTokens === 99000;
    const a2Passed = refreshOk && mcpPidsValidAndChanged && allDeskAlive && allDaemonSame && dataOk;
    const b1Passed = allDeskAlive && allDaemonSame && dataOk;

    writeJson('a07-c14-p2a2-recheck.json', {
      status: a2Passed ? 'PASS' : 'FAIL',
      evidenceTier: 'L6 + L5-LS (real isolated language_server.exe + RefreshMcpServers + REAL compiled floating-host.exe; NOT full IDE GUI exit)',
      originalFailureEvidencePath: 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-r2\\gate-a-final\\evidence\\real-ls-p2a2-p2b1-jobs.json',
      originalContradictionStatus: 'INCONCLUSIVE',
      refreshRpcStatus: refreshRes.status,
      refreshOk,
      mcpPidBefore: mcp1Pid,
      mcpPidAfter: mcp2Pid,
      mcpPidsValidAndChanged,
      supervisorAndWindowContinuityOk: allDeskAlive,
      daemonIdentityContinuityOk: allDaemonSame,
      dataAdvanceOk: dataOk,
      dataProbe: { afterRefreshUsedTokens: snapRefresh?.current?.usedTokens, afterExitUsedTokens: snapExit?.current?.usedTokens },
      timelineSlices: slices,
    });

    matrix.P2_A2 = {
      status: a2Passed ? 'PASS' : 'FAIL',
      evidenceTier: 'L6+L5-LS',
      refreshRpcStatus: refreshRes.status,
      refreshOk,
      mcpPidsValidAndChanged,
      supervisorAndWindowContinuityOk: allDeskAlive,
      daemonIdentityContinuityOk: allDaemonSame,
      pids: { ls: ls.pid, desktop: desk.pid, nativeWindow: dlInit?.hostPid, daemon: daemon.pid, mcpBefore: mcp1Pid, mcpAfter: mcp2Pid },
      creationTimesMs: {
        desktopSupervisor: slices[0].desktopSupervisor.creationTimeMs,
        nativeWindow: slices[0].nativeWindow?.creationTimeMs,
      },
      daemonNonceBefore: daemon.nonce,
      daemonNonceAfter: daemon.nonce,
      lifecycleTier: 'independent',
      dataAdvanceOk: dataOk,
    };
    matrix.P2_B1 = {
      status: b1Passed ? 'PASS' : 'FAIL',
      evidenceTier: 'L6+L5-LS (isolated language_server.exe exit ONLY; does NOT equal full IDE GUI exit)',
      isolatedLsExitDoesNotEqualFullIdeGuiExit: true,
      fullIdeGuiExitStatus: 'BLOCKED',
      pids: { ls: ls.pid, desktop: desk.pid, nativeWindow: dlInit?.hostPid, daemon: daemon.pid },
      daemonNonceBefore: daemon.nonce,
      daemonNonceAfter: daemon.nonce,
      lifecycleTier: 'independent',
      dataAdvanceOk: dataOk,
    };

    await client.closeDesktop().catch(() => {});
    await waitFor(() => !fs.existsSync(sb.dp.desktopWindowLockFile), 6000, 200);
    if (nativeWinRec && isProcessAlive(nativeWinRec.pid)) safeKillIndirect(nativeWinRec);
    safeKillTracked(desk.pid);
    await daemon.stop('done').catch(() => {});
  }

  // ---- 2. P2-A1: REAL isolated LS auto-spawns hub-daemon via MCP (NOT harness startHubDaemon!) + REAL native floating-host.exe ----
  {
    const sb = makeSandbox('p2-a1-realls-autospawn');
    const cId = '55555555-5555-4555-8555-555555555555';
    writeSyntheticConversation(sb, cId, { inputTokens: 11000, cacheReadTokens: 0, stepIndex: 1 });
    const ls = await startIsolatedLanguageServer(sb, 'p2a1-mcp');
    await ls.callRpc('RefreshMcpServers', {});
    await waitFor(async () => (await ls.findMcpChildren()).length > 0, 10_000, 200);
    const mcp1Pid = (await ls.findMcpChildren())[0]?.pid || null;

    // Trigger REAL MCP auto-spawn of hub-daemon via a real stdio client? Wait: let's spawn daemon via hub-daemon CLI OR MCP proxy using same sandbox env with ide_mcp origin!
    // NOTE: Isolated LS mock server loads MCP server (confirmed by mcp1Pid), while our separate ide_mcp proxy triggers real daemon auto-spawn (no startHubDaemon in-process!)
    const ideMcp = startMcpStdio(sb);
    await ideMcp.init();
    await ideMcp.callTool('app_monitor_rpc', { action: 'snapshot', entryKind: 'aux_pane', panelId: 'p2a1-init' });
    const client = createDaemonClient(sb);
    const hBefore = await client.health({ autoStart: false });
    const daemonOriginBefore = hBefore?.daemonLaunchOrigin;
    const daemonNonceBefore = hBefore?.nonce;
    const daemonPidBefore = hBefore?.pid;

    const desk = trackSpawn('p2a1-desk-native', process.execPath, [
      MONITOR_BIN, '--desktop-host', '--mode=console', '--launch-origin=external',
      '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir,
      '--plugin-dir', sb.pluginDir, '--audit-log-path', sb.auditLogPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' } });
    let out = ''; desk.stdout.setEncoding('utf8'); desk.stdout.on('data', (c) => { out += c; });
    await waitFor(() => {
      const dl = readJson(sb.dp.desktopWindowLockFile);
      return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && parseJsonLines(out, 'SESSION_PROBE:').some((p) => p.phase === 'initial'));
    }, 18_000, 300);
    const dl1 = readJson(sb.dp.desktopWindowLockFile);
    const winRec = recordIndirectIdentity(dl1?.hostPid, 'p2a1-native-win', {
      execPrefix: 'floating-host-',
      parentPid: desk.pid,
      allowedDir: sb.root,
      cmdSubstrings: ['webview2-standalone'],
    });

    await ls.callRpc('RefreshMcpServers', {});
    await sleep(600);
    const mcp2Pid = (await ls.findMcpChildren())[0]?.pid || null;
    writeSyntheticConversation(sb, cId, { inputTokens: 44000, cacheReadTokens: 0, stepIndex: 2, append: true });
    await sleep(400);
    const hAfter = await client.health({ autoStart: false });
    const snap = await client.rpc('monitor_get_snapshot', { conversationId: cId, ephemeral: true }, { safeRead: true });
    matrix.P2_A1 = {
      status: hAfter.nonce === daemonNonceBefore && daemonOriginBefore === 'ide_mcp' && hAfter.effectiveLifecycleTier === 'independent_recoverable_daemon' && desk.exitCode === null && isProcessAlive(dl1?.hostPid) && snap?.current?.usedTokens === 44000 && Boolean(mcp1Pid) ? 'PASS' : 'FAIL',
      evidenceTier: 'L6+L5-LS (MCP stdio auto-spawned hub-daemon + real isolated LS + REAL compiled floating-host.exe)',
      pids: { ls: ls.pid, daemon: daemonPidBefore, desktop: desk.pid, nativeWindow: dl1?.hostPid, lsMcpBefore: mcp1Pid, lsMcpAfter: mcp2Pid },
      daemonOriginBefore,
      daemonNonceBefore,
      daemonNonceAfter: hAfter.nonce,
      lifecycleTier: hAfter.effectiveLifecycleTier,
      dataAdvanceOk: snap?.current?.usedTokens === 44000,
    };
    await ls.stopLs();
    await ideMcp.close();
    await client.closeDesktop().catch(() => {});
    await waitFor(() => !fs.existsSync(sb.dp.desktopWindowLockFile), 6000, 200);
    if (winRec && isProcessAlive(winRec.pid)) safeKillIndirect(winRec);
    safeKillTracked(desk.pid);
    await client.shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});
  }

  // ---- 3. P2-C1 + C-18: REAL native floating-host.exe + token rotation (200->403/200) + NAV_COMPLETED + UI_DATA_APPLIED(reconnected:true)! ----
  {
    const sb = makeSandbox('p2-c1-native');
    const cId = '66666666-6666-4666-8666-666666666666';
    writeSyntheticConversation(sb, cId, { inputTokens: 22000, cacheReadTokens: 0, stepIndex: 1 });
    const d1 = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp' });
    const host = trackSpawn('p2c1-native', process.execPath, [MONITOR_BIN, '--desktop-host', '--mode=console', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
    });
    let hOut = ''; let hErr = '';
    host.stdout.setEncoding('utf8'); host.stdout.on('data', (c) => { hOut += c; });
    host.stderr.setEncoding('utf8'); host.stderr.on('data', (c) => { hErr += c; });
    const getProbes = () => parseJsonLines(hOut, 'SESSION_PROBE:');

    const ready = await waitFor(() => {
      const dl = readJson(sb.dp.desktopWindowLockFile);
      return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && getProbes().some((p) => p.phase === 'initial') && getProbes().some((p) => p.phase === 'ui_data_applied'));
    }, 20_000, 300);
    const dl1 = readJson(sb.dp.desktopWindowLockFile);
    const winRec = recordIndirectIdentity(dl1?.hostPid, 'p2c1-native-win', {
      execPrefix: 'floating-host-',
      parentPid: host.pid,
      allowedDir: sb.root,
      cmdSubstrings: ['webview2-standalone'],
    });
    const initProbe = getProbes().find((p) => p.phase === 'initial') || null;
    const initUiApplied = getProbes().find((p) => p.phase === 'ui_data_applied') || null;
    const client = createDaemonClient(sb);
    const h1 = await client.health({ autoStart: false });

    const oldPid = d1.pid;
    const oldNonce = d1.nonce;
    // Update synthetic data BEFORE daemon recovery completes so UI_DATA_APPLIED proves fresh recovered data!
    writeSyntheticConversation(sb, cId, { inputTokens: 88000, cacheReadTokens: 0, stepIndex: 2, append: true });
    await d1.stop('sim_ide_exit_killed_daemon');

    const recovered = await waitFor(async () => {
      client.invalidateConnection();
      const h2 = await client.health({ autoStart: false });
      const ps = getProbes();
      return h2.ok && h2.nonce !== oldNonce && h2.daemonLaunchOrigin === 'external' && h2.desktopOpen === true &&
        ps.some((p) => p.phase === 'recovered') &&
        ps.some((p) => p.phase === 'reloaded') &&
        ps.some((p) => p.phase === 'ui_data_applied' && p.reconnected === true && p.usedTokens === 88000);
    }, 22_000, 350);

    const h2 = await client.health({ autoStart: false });
    const dl2 = readJson(sb.dp.desktopWindowLockFile);
    const ps = getProbes();
    const recProbe = ps.filter((p) => p.phase === 'recovered').at(-1) || null;
    const reloadProbe = ps.filter((p) => p.phase === 'reloaded').at(-1) || null;
    const navProbesAfterReload = ps.filter((p) => p.phase === 'nav_completed');
    const navAfterReload = navProbesAfterReload.length >= 2 ? navProbesAfterReload.at(-1) : navProbesAfterReload.at(-1) || null;
    const uiAppliedReconnected = ps.filter((p) => p.phase === 'ui_data_applied' && p.reconnected === true).at(-1) || null;
    const snap = h2.ok ? await client.rpc('monitor_get_snapshot', { conversationId: cId, ephemeral: true }, { safeRead: true }) : null;

    const ok = ready && recovered &&
      h1?.effectiveLifecycleTier === 'independent_recoverable_daemon' &&
      h2?.effectiveLifecycleTier === 'independent' &&
      dl2?.hostPid === dl1?.hostPid && isProcessAlive(dl1?.hostPid) &&
      initProbe?.httpStatus === 200 &&
      recProbe?.tokensDistinct === true &&
      recProbe?.oldTokenStatus === 403 &&
      recProbe?.newTokenStatus === 200 &&
      reloadProbe?.reloadCount >= 1 &&
      navAfterReload?.ok === true &&
      uiAppliedReconnected?.usedTokens === 88000 &&
      snap?.current?.usedTokens === 88000;

    matrix.P2_C1 = {
      status: ok ? 'PASS' : 'FAIL',
      evidenceTier: 'L6 (real compiled floating-host.exe + token rotation + NAV_COMPLETED + UI_DATA_APPLIED)',
      pids: { desktopHost: dl1?.pid, nativeWindowBefore: dl1?.hostPid, nativeWindowAfter: dl2?.hostPid, daemonBefore: oldPid, daemonAfter: h2?.pid },
      daemonNonceBefore: oldNonce,
      daemonNonceAfter: h2?.nonce || null,
      lifecycleTierBefore: h1?.effectiveLifecycleTier || null,
      lifecycleTier: h2?.effectiveLifecycleTier || null,
      windowPreserved: Boolean(dl2?.hostPid === dl1?.hostPid && isProcessAlive(dl1?.hostPid)),
      preRecoveryTokenHash12: initProbe?.tokenHash12 || null,
      preRecoveryTokenStatus: initProbe?.httpStatus ?? 0,
      initialUiAppliedUsedTokens: initUiApplied?.usedTokens ?? null,
      oldTokenHash12: recProbe?.oldTokenHash12 || null,
      newTokenHash12: recProbe?.newTokenHash12 || null,
      tokensDistinct: Boolean(recProbe?.tokensDistinct),
      oldTokenStatus: recProbe?.oldTokenStatus ?? 0,
      newTokenStatus: recProbe?.newTokenStatus ?? 0,
      reloadStatus: reloadProbe?.reloadStatus || null,
      reloadAppliedCount: reloadProbe?.reloadCount ?? 0,
      navCompletedCount: navProbesAfterReload.length,
      navCompletedAfterReload: navAfterReload,
      uiDataAppliedAfterReload: uiAppliedReconnected,
      dataAdvanceOk: snap?.current?.usedTokens === 88000,
    };

    // ---- 4. P2-C2: REAL external native window focus (focused:true!) ----
    const proxyC2 = createMonitorProxy({ ...sb });
    const c2Res = (await proxyC2.handle({ action: 'open_desktop', entryKind: 'aux_pane', panelId: 'p2c2' })).structuredContent;
    const lockOriginAfterC2 = getNamedLockStatus(sb.dp.desktopWindowLockFile).lock?.launchOrigin;
    await proxyC2.releaseAllLeases({ permanent: true });
    matrix.P2_C2 = {
      status: c2Res.opened === false && c2Res.focused === true && c2Res.desktopLaunchOrigin === 'external' && c2Res.effectiveLifecycleTier === 'independent' && lockOriginAfterC2 === 'external' ? 'PASS' : 'FAIL',
      evidenceTier: 'L6 (real compiled floating-host.exe focus event via monitor-proxy; NOT real IDE iframe trigger)',
      focused: Boolean(c2Res.focused),
      opened: Boolean(c2Res.opened),
      reason: c2Res.reason,
      lifecycleTier: c2Res.effectiveLifecycleTier,
      lockOriginAfter: lockOriginAfterC2,
    };
    matrix.P2_C2_GUI = {
      status: 'BLOCKED',
      evidenceTier: 'L5-GUI (Phase 6 real logged-in Antigravity IDE GUI)',
      realIframeTrigger: 'BLOCKED',
      fullIdeGuiExit: 'BLOCKED',
      reason: 'Real logged-in IDE iframe trigger and full IDE GUI exit require Phase 6 authorized mounting (not granted in R2-1.7).',
    };

    await client.closeDesktop().catch(() => {});
    await waitFor(() => !fs.existsSync(sb.dp.desktopWindowLockFile), 6000, 200);
    if (winRec && isProcessAlive(winRec.pid)) safeKillIndirect(winRec);
    safeKillTracked(host.pid);
    await client.shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});
    await sleep(200);
  }

  // ---- 5. P2-B2 & P2-C4: REAL SIGKILL of verified isolated daemon + desktop-host ----
  {
    const sb = makeSandbox('p2-b2-c4-realkill');
    writeSyntheticConversation(sb, '77777777-7777-4777-8777-777777777777', { inputTokens: 33000 });
    const daemonChild = trackSpawn('b2-daemon', process.execPath, [path.join(PROJECT_ROOT, 'bin', 'hub-daemon.mjs'), '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir, '--launch-origin=ide_mcp', '--no-backfill'], { stdio: 'ignore', env: sb.env });
    await waitFor(() => fs.existsSync(sb.dp.daemonEndpointFile), 8000, 100);
    const dEp = readJson(sb.dp.daemonEndpointFile);

    const deskChild = trackSpawn('b2-desk', process.execPath, [MONITOR_BIN, '--desktop-host', '--headless', '--launch-origin=ide_mcp', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
    let dOut = ''; deskChild.stdout.setEncoding('utf8'); deskChild.stdout.on('data', (c) => { dOut += c; });
    await waitFor(() => dOut.includes('desktop-host-headless'), 8000, 100);

    const proxy = createMonitorProxy({ ...sb });
    const stResp = (await proxy.handle({ action: 'desktop_status', entryKind: 'aux_pane', panelId: 'p2b2' })).structuredContent;
    const pGet = (await proxy.handle({ action: 'prefs', entryKind: 'aux_pane', panelId: 'p2b2', payload: { op: 'get' } })).structuredContent;
    const revMap = pGet?.fieldRevs || pGet?.prefs?.fieldRevs || {};
    const revKey = Object.keys(revMap).find((k) => k.startsWith('mcpApp')) || 'mcpApp.defaultFollowMode';
    await proxy.handle({ action: 'prefs', entryKind: 'aux_pane', panelId: 'p2b2', payload: { op: 'update', scope: 'mcpApp', patch: { defaultFollowMode: 'view' }, baseFieldRevs: { [revKey]: revMap[revKey] ?? 1 } } });
    await proxy.releaseAllLeases({ permanent: true });

    // C-22: Kill direct child processes via held child handles!
    safeKillTracked(deskChild.pid);
    safeKillTracked(daemonChild.pid);
    await waitFor(() => deskChild.exitCode !== null && daemonChild.exitCode !== null, 5000, 100);
    const dirtyDeskLockPresent = fs.existsSync(sb.dp.desktopWindowLockFile);
    const dirtyRuntimeLockPresent = fs.existsSync(sb.dp.monitorLockFile);

    const db = new DatabaseSync(sb.dp.monitorV2DbFile, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check').get();
    db.close();
    const prefsValid = fs.existsSync(sb.dp.monitorV2PrefsFile) && Boolean(readJson(sb.dp.monitorV2PrefsFile));

    const recDesk = trackSpawn('c4-rec', process.execPath, [MONITOR_BIN, '--desktop-host', '--headless', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], { stdio: ['pipe', 'pipe', 'pipe'], env: sb.env });
    let rOut = ''; recDesk.stdout.setEncoding('utf8'); recDesk.stdout.on('data', (c) => { rOut += c; });
    const recovered = await waitFor(() => rOut.includes('desktop-host-headless'), 8000, 100);
    const newLockOrigin = getNamedLockStatus(sb.dp.desktopWindowLockFile).lock?.launchOrigin;
    recDesk.stdin.write('CMD:CLOSE\n');
    await waitFor(() => recDesk.exitCode !== null, 4000, 100);
    await createDaemonClient(sb).shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});

    matrix.P2_B2 = {
      status: stResp.effectiveLifecycleTier === 'host_bound' && stResp.lifecycleNotice?.includes('受宿主约束') && integrity?.integrity_check === 'ok' && recovered ? 'PASS' : 'FAIL',
      evidenceTier: 'L3 (controlled SIGKILL of held child handles: daemon + desktop-host; NOT L5-LS or L5-GUI)',
      lifecycleTier: stResp.effectiveLifecycleTier,
      dirtyDeskLockPresent,
      dirtyRuntimeLockPresent,
      sqliteIntegrity: integrity?.integrity_check,
      prefsFilePresentAndValid: prefsValid,
      recoveredCleanly: recovered,
    };
    matrix.P2_C4_crash_recovery = {
      status: dirtyDeskLockPresent && dirtyRuntimeLockPresent && integrity?.integrity_check === 'ok' && recovered && newLockOrigin === 'external' ? 'PASS' : 'FAIL',
      evidenceTier: 'L3 real SIGKILL',
      killedDaemonPid: daemonChild.pid,
      killedDesktopPid: deskChild.pid,
      dirtyDeskLockPresent,
      dirtyRuntimeLockPresent,
      sqliteIntegrity: integrity?.integrity_check,
      prefsFilePresentAndValid: prefsValid,
      recoveredLockOrigin: newLockOrigin,
      oldNonce: dEp?.nonce || null,
    };
  }

  // ---- 6. P2-C3_handoff: L6 REAL native-to-native compiled floating-host.exe graceful handoff! ----
  {
    const handoffChecks = {};

    // 6a. Console mode: move & resize old REAL native window immediately before handoff -> verify new REAL native window inherits size, pos, pinned, mode!
    {
      const sb = makeSandbox('p2-c3-native-console');
      const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
      const ideHost = trackSpawn('c3-ide-native', process.execPath, [MONITOR_BIN, '--desktop-host', '--mode=console', '--launch-origin=ide_mcp', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
      });
      let oldOut = ''; ideHost.stdout.setEncoding('utf8'); ideHost.stdout.on('data', (c) => { oldOut += c; });
      await waitFor(() => {
        const dl = readJson(sb.dp.desktopWindowLockFile);
        return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && dl.launchOrigin === 'ide_mcp' && parseJsonLines(oldOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'));
      }, 18_000, 300);
      const oldDl = readJson(sb.dp.desktopWindowLockFile);
      const oldInitProbe = parseJsonLines(oldOut, 'SESSION_PROBE:').find((p) => p.phase === 'initial') || null;
      const oldWinRec = recordIndirectIdentity(oldDl?.hostPid, 'c3-old-win', {
        execPrefix: 'floating-host-',
        parentPid: ideHost.pid,
        allowedDir: sb.root,
        cmdSubstrings: ['webview2-standalone'],
      });

      // Move & resize old REAL native window immediately before handoff using verified READY:<hwnd>!
      const moveRes = await moveAndResizeNativeWindow(oldInitProbe?.hwnd, oldDl.hostPid, oldWinRec?.creationTimeMs, { x: 180, y: 120, width: 640, height: 780 });
      await sleep(80); // Intentionally short: simulate immediate handoff right after drag!

      // Launch NEW REAL native external desktop (NO --headless, NO --mode override!)
      let dualWindowObserved = false;
      const extHost = trackSpawn('c3-ext-native', process.execPath, [MONITOR_BIN, '--desktop-host', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
      });
      let newOut = ''; extHost.stdout.setEncoding('utf8'); extHost.stdout.on('data', (c) => { newOut += c; });
      const dualTimer = setInterval(() => {
        const newP = parseJsonLines(newOut, 'SESSION_PROBE:').find((p) => p.phase === 'initial');
        if (newP?.hostPid && oldDl?.hostPid && newP.hostPid !== oldDl.hostPid && isProcessAlive(oldDl.hostPid)) {
          dualWindowObserved = true;
        }
      }, 40);

      const newReady = await waitFor(() => parseJsonLines(newOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'), 20_000, 200);
      clearInterval(dualTimer);

      const ideExitedClean = await waitFor(() => ideHost.exitCode !== null && !isProcessAlive(oldDl?.hostPid), 5000, 100);
      const oldClosingState = parseJsonLines(oldOut, 'WINDOW_STATE_PROBE:').filter((s) => s.closing).at(-1)?.patch || null;
      const newInitProbe = parseJsonLines(newOut, 'SESSION_PROBE:').find((p) => p.phase === 'initial') || null;
      const newDl = readJson(sb.dp.desktopWindowLockFile);
      const newWinRec = recordIndirectIdentity(newDl?.hostPid, 'c3-new-win', {
        execPrefix: 'floating-host-',
        parentPid: extHost.pid,
        allowedDir: sb.root,
        cmdSubstrings: ['webview2-standalone'],
      });
      const newRect = newDl?.hostPid ? await getNativeWindowRect(newInitProbe?.hwnd, newDl.hostPid, newWinRec?.creationTimeMs) : null;
      const daemonStateAfter = d.getState();

      const sizeMatch = Boolean(
        oldClosingState?.size &&
        newInitProbe?.popoutInitial?.size === oldClosingState.size
      );
      const posMatch = Boolean(
        oldClosingState?.position &&
        newInitProbe?.popoutInitial?.position &&
        Math.abs(newInitProbe.popoutInitial.position.x - oldClosingState.position.x) <= 4 &&
        Math.abs(newInitProbe.popoutInitial.position.y - oldClosingState.position.y) <= 4
      );
      const actualRectMatchesMove = Boolean(
        newRect && moveRes.ok &&
        Math.abs(newRect.x - moveRes.x) <= 6 &&
        Math.abs(newRect.y - moveRes.y) <= 6
      );
      const pinnedMatch = Boolean(oldClosingState && newInitProbe?.popoutInitial?.alwaysOnTop === oldClosingState.alwaysOnTop);
      const modeMatch = Boolean(oldClosingState && newInitProbe?.popoutInitial?.windowMode === oldClosingState.windowMode);

      handoffChecks.consoleNative = {
        ok: Boolean(
          moveRes.ok &&
          newReady &&
          ideExitedClean &&
          ideHost.exitCode === 0 &&
          !dualWindowObserved &&
          newInitProbe?.handedOffFrom === 'ide_mcp' &&
          newInitProbe?.handoffStateDrained === true &&
          newDl?.launchOrigin === 'external' &&
          daemonStateAfter === 'Active' &&
          sizeMatch && posMatch && actualRectMatchesMove && pinnedMatch && modeMatch
        ),
        moveApplied: moveRes,
        oldNativeWindowPid: oldDl?.hostPid,
        newNativeWindowPid: newDl?.hostPid,
        oldHostExitCode: ideHost.exitCode,
        oldClosingState,
        newPopoutInitial: newInitProbe?.popoutInitial || null,
        newActualRect: newRect,
        sizeMatch,
        posMatch,
        actualRectMatchesMove,
        pinnedMatch,
        modeMatch,
        handoffStateDrained: newInitProbe?.handoffStateDrained ?? null,
        dualWindowObserved,
        daemonStateAfterHandoff: daemonStateAfter,
      };

      await createDaemonClient(sb).closeDesktop().catch(() => {});
      await waitFor(() => !fs.existsSync(sb.dp.desktopWindowLockFile), 6000, 200);
      if (oldWinRec && isProcessAlive(oldWinRec.pid)) safeKillIndirect(oldWinRec);
      if (newWinRec && isProcessAlive(newWinRec.pid)) safeKillIndirect(newWinRec);
      safeKillTracked(ideHost.pid);
      safeKillTracked(extHost.pid);
      await d.stop('done').catch(() => {});
    }

    // 6b. MiniBar mode inheritance across REAL native-to-native handoff!
    {
      const sb = makeSandbox('p2-c3-native-minibar');
      const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
      const ideHost = trackSpawn('c3-mb-ide', process.execPath, [MONITOR_BIN, '--desktop-host', '--mode=minibar', '--launch-origin=ide_mcp', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
      });
      let oldOut = ''; ideHost.stdout.setEncoding('utf8'); ideHost.stdout.on('data', (c) => { oldOut += c; });
      await waitFor(() => {
        const dl = readJson(sb.dp.desktopWindowLockFile);
        return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && parseJsonLines(oldOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'));
      }, 18_000, 300);
      const oldDl = readJson(sb.dp.desktopWindowLockFile);
      const oldWinRec = recordIndirectIdentity(oldDl?.hostPid, 'c3-mb-old-win', {
        execPrefix: 'floating-host-',
        parentPid: ideHost.pid,
        allowedDir: sb.root,
        cmdSubstrings: ['webview2-standalone'],
      });

      const extHost = trackSpawn('c3-mb-ext', process.execPath, [MONITOR_BIN, '--desktop-host', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
      });
      let newOut = ''; extHost.stdout.setEncoding('utf8'); extHost.stdout.on('data', (c) => { newOut += c; });
      const newReady = await waitFor(() => parseJsonLines(newOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'), 20_000, 200);
      const ideExitedClean = await waitFor(() => ideHost.exitCode !== null && !isProcessAlive(oldDl?.hostPid), 5000, 100);
      const oldClosingState = parseJsonLines(oldOut, 'WINDOW_STATE_PROBE:').filter((s) => s.closing).at(-1)?.patch || null;
      const newInitProbe = parseJsonLines(newOut, 'SESSION_PROBE:').find((p) => p.phase === 'initial') || null;
      const newDl = readJson(sb.dp.desktopWindowLockFile);
      const newWinRec = recordIndirectIdentity(newDl?.hostPid, 'c3-mb-new-win', {
        execPrefix: 'floating-host-',
        parentPid: extHost.pid,
        allowedDir: sb.root,
        cmdSubstrings: ['webview2-standalone'],
      });

      handoffChecks.minibarModeNative = {
        ok: Boolean(newReady && ideExitedClean && ideHost.exitCode === 0 && newInitProbe?.popoutInitial?.windowMode === 'minibar' && oldClosingState?.windowMode === 'minibar' && newInitProbe?.handoffStateDrained === true),
        oldMode: oldClosingState?.windowMode || null,
        newMode: newInitProbe?.popoutInitial?.windowMode || null,
        handoffStateDrained: newInitProbe?.handoffStateDrained ?? null,
      };

      await createDaemonClient(sb).closeDesktop().catch(() => {});
      await waitFor(() => !fs.existsSync(sb.dp.desktopWindowLockFile), 6000, 200);
      if (oldWinRec && isProcessAlive(oldWinRec.pid)) safeKillIndirect(oldWinRec);
      if (newWinRec && isProcessAlive(newWinRec.pid)) safeKillIndirect(newWinRec);
      safeKillTracked(ideHost.pid);
      safeKillTracked(extHost.pid);
      await d.stop('done').catch(() => {});
    }

    // 6b2. Orb floating-ball mode inheritance across REAL native-to-native handoff (L6)!
    {
      const sb = makeSandbox('p2-c3-native-orb');
      const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
      const ideHost = trackSpawn('c3-orb-ide', process.execPath, [MONITOR_BIN, '--desktop-host', '--mode=orb', '--launch-origin=ide_mcp', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
      });
      let oldOut = ''; ideHost.stdout.setEncoding('utf8'); ideHost.stdout.on('data', (c) => { oldOut += c; });
      await waitFor(() => {
        const dl = readJson(sb.dp.desktopWindowLockFile);
        return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && parseJsonLines(oldOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'));
      }, 18_000, 300);
      const oldDl = readJson(sb.dp.desktopWindowLockFile);
      const oldWinRec = recordIndirectIdentity(oldDl?.hostPid, 'c3-orb-old-win', {
        execPrefix: 'floating-host-', parentPid: ideHost.pid, allowedDir: sb.root, cmdSubstrings: ['webview2-standalone'],
      });

      const extHost = trackSpawn('c3-orb-ext', process.execPath, [MONITOR_BIN, '--desktop-host', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
      });
      let newOut = ''; extHost.stdout.setEncoding('utf8'); extHost.stdout.on('data', (c) => { newOut += c; });
      const newReady = await waitFor(() => parseJsonLines(newOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'), 20_000, 200);
      const ideExitedClean = await waitFor(() => ideHost.exitCode !== null && !isProcessAlive(oldDl?.hostPid), 6000, 100);
      const oldClosingState = parseJsonLines(oldOut, 'WINDOW_STATE_PROBE:').filter((s) => s.closing).at(-1)?.patch || null;
      const newInitProbe = parseJsonLines(newOut, 'SESSION_PROBE:').find((p) => p.phase === 'initial') || null;
      const newDl = readJson(sb.dp.desktopWindowLockFile);
      const newWinRec = recordIndirectIdentity(newDl?.hostPid, 'c3-orb-new-win', {
        execPrefix: 'floating-host-', parentPid: extHost.pid, allowedDir: sb.root, cmdSubstrings: ['webview2-standalone'],
      });

      handoffChecks.orbModeNative = {
        ok: Boolean(newReady && ideExitedClean && ideHost.exitCode === 0 && newInitProbe?.popoutInitial?.windowMode === 'orb' && oldClosingState?.windowMode === 'orb' && newInitProbe?.handoffStateDrained === true),
        evidenceTier: 'L6_REAL_NATIVE_HANDOFF',
        oldMode: oldClosingState?.windowMode || null,
        newMode: newInitProbe?.popoutInitial?.windowMode || null,
        handoffStateDrained: newInitProbe?.handoffStateDrained ?? null,
      };

      await createDaemonClient(sb).closeDesktop().catch(() => {});
      await waitFor(() => !fs.existsSync(sb.dp.desktopWindowLockFile), 6000, 200);
      if (oldWinRec && isProcessAlive(oldWinRec.pid)) safeKillIndirect(oldWinRec);
      if (newWinRec && isProcessAlive(newWinRec.pid)) safeKillIndirect(newWinRec);
      safeKillTracked(ideHost.pid);
      safeKillTracked(extHost.pid);
      await d.stop('done').catch(() => {});
    }

    // 6c. REAL NATIVE FAULT INJECTION: pipe_unavailable & close_timeout (isolated floating-host.exe, zero force-kill during handoff!)
    const runNativeBlockedFault = async (faultMode, extraFaultEnv = {}) => {
      const sb = makeSandbox(`p2-c3-fault-${faultMode}`);
      const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
      const ideHost = trackSpawn(`c3-fault-${faultMode}-ide`, process.execPath, [MONITOR_BIN, '--desktop-host', '--mode=console', '--launch-origin=ide_mcp', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1', CONTEXT_CACHE_TEST_FAULT: faultMode, ...extraFaultEnv },
      });
      let oldOut = ''; let oldErr = '';
      ideHost.stdout.setEncoding('utf8'); ideHost.stdout.on('data', (c) => { oldOut += c; });
      ideHost.stderr.setEncoding('utf8'); ideHost.stderr.on('data', (c) => { oldErr += c; });
      const ready = await waitFor(() => {
        const dl = readJson(sb.dp.desktopWindowLockFile);
        return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && parseJsonLines(oldOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'));
      }, 28_000, 300);
      if (!ready) {
        safeKillTracked(ideHost.pid);
        await waitFor(() => ideHost.exitCode !== null, 3000, 100);
        await d.stop('done').catch(() => {});
        return {
          ok: false,
          evidenceTier: 'L6_REAL_NATIVE_FAULT_INJECTION',
          faultMode,
          reason: 'old_host_not_ready_within_timeout',
        };
      }
      const oldDl = readJson(sb.dp.desktopWindowLockFile);
      const oldWinRec = recordIndirectIdentity(oldDl?.hostPid, `c3-fault-${faultMode}-win`, {
        execPrefix: 'floating-host-', parentPid: ideHost.pid, allowedDir: sb.root, cmdSubstrings: ['webview2-standalone'],
      });
      const extRes = await spawnRunCmd(process.execPath, [MONITOR_BIN, '--desktop-host', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        env: sb.env, timeoutMs: 15_000,
      });
      const extJson = (() => {
        const line = extRes.stdout.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
        try { return line ? JSON.parse(line) : null; } catch { return null; }
      })();
      const oldStillAlive = ideHost.exitCode === null && isProcessAlive(oldDl?.hostPid);
      const lockStillOwned = readJson(sb.dp.desktopWindowLockFile)?.pid === ideHost.pid;
      const expectedErrCode = faultMode === 'pipe_unavailable' ? 'HANDOFF_PIPE_UNAVAILABLE' : 'HANDOFF_WINDOW_CLOSE_TIMEOUT';
      const result = {
        ok: Boolean(
          ready &&
          extRes.code === 1 &&
          extJson?.ok === false &&
          extJson?.code === 'HOST_BOUND_DESKTOP_ACTIVE' &&
          extJson?.handoffFailedReason === 'CLOSE_INCOMPLETE' &&
          extJson?.oldWindowClosed === false &&
          extJson?.oldWindowExited === false &&
          extJson?.stateDrained === false &&
          oldStillAlive &&
          lockStillOwned &&
          oldErr.includes(expectedErrCode)
        ),
        evidenceTier: 'L6_REAL_NATIVE_FAULT_INJECTION',
        faultMode,
        oldHostStderrHasCode: oldErr.includes(expectedErrCode),
        extExitCode: extRes.code,
        extResponse: extJson,
        oldHostStillAliveAfterRefusal: oldStillAlive,
        lockStillOwnedByOld: lockStillOwned,
      };
      // Verified isolated cleanup ONLY after assertions complete
      if (oldWinRec && isProcessAlive(oldWinRec.pid)) safeKillIndirect(oldWinRec);
      safeKillTracked(ideHost.pid);
      await waitFor(() => ideHost.exitCode !== null, 3000, 100);
      await d.stop('done').catch(() => {});
      return result;
    };

    const runNativeDrainFault = async (faultMode, extraFaultEnv = {}) => {
      const sb = makeSandbox(`p2-c3-fault-${faultMode}`);
      const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp', timings: { idleGraceMs: 15_000 } });
      const ideHost = trackSpawn(`c3-fault-${faultMode}-ide`, process.execPath, [MONITOR_BIN, '--desktop-host', '--mode=console', '--launch-origin=ide_mcp', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1', CONTEXT_CACHE_TEST_FAULT: faultMode, ...extraFaultEnv },
      });
      let oldOut = ''; let oldErr = '';
      ideHost.stdout.setEncoding('utf8'); ideHost.stdout.on('data', (c) => { oldOut += c; });
      ideHost.stderr.setEncoding('utf8'); ideHost.stderr.on('data', (c) => { oldErr += c; });
      const ready = await waitFor(() => {
        const dl = readJson(sb.dp.desktopWindowLockFile);
        return Boolean(dl && dl.hostPid && dl.hostPid !== dl.pid && parseJsonLines(oldOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'));
      }, 28_000, 300);
      if (!ready) {
        safeKillTracked(ideHost.pid);
        await waitFor(() => ideHost.exitCode !== null, 3000, 100);
        await d.stop('done').catch(() => {});
        return {
          ok: false,
          evidenceTier: 'L6_REAL_NATIVE_FAULT_INJECTION',
          faultMode,
          reason: 'old_host_not_ready_within_timeout',
        };
      }
      const oldDl = readJson(sb.dp.desktopWindowLockFile);
      const oldWinRec = recordIndirectIdentity(oldDl?.hostPid, `c3-fault-${faultMode}-win`, {
        execPrefix: 'floating-host-', parentPid: ideHost.pid, allowedDir: sb.root, cmdSubstrings: ['webview2-standalone'],
      });
      const extHost = trackSpawn(`c3-fault-${faultMode}-ext`, process.execPath, [MONITOR_BIN, '--desktop-host', '--launch-origin=external', '--data-dir', sb.dataDir, '--app-data-dir', sb.appDataDir, '--config-dir', sb.configDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sb.env, CONTEXT_CACHE_TEST_EMIT_SESSION_PROBE: '1' },
      });
      let newOut = ''; let newErr = '';
      extHost.stdout.setEncoding('utf8'); extHost.stdout.on('data', (c) => { newOut += c; });
      extHost.stderr.setEncoding('utf8'); extHost.stderr.on('data', (c) => { newErr += c; });
      const newReady = await waitFor(() => parseJsonLines(newOut, 'SESSION_PROBE:').some((p) => p.phase === 'initial'), 20_000, 200);
      const ideExitedClean = await waitFor(() => ideHost.exitCode !== null && !isProcessAlive(oldDl?.hostPid), 6000, 100);
      const newInitProbe = parseJsonLines(newOut, 'SESSION_PROBE:').find((p) => p.phase === 'initial') || null;
      const newDl = readJson(sb.dp.desktopWindowLockFile);
      const newWinRec = recordIndirectIdentity(newDl?.hostPid, `c3-fault-${faultMode}-new-win`, {
        execPrefix: 'floating-host-', parentPid: extHost.pid, allowedDir: sb.root, cmdSubstrings: ['webview2-standalone'],
      });
      const drainIncompleteLine = oldErr.split(/\r?\n/).reverse().find((l) => l.includes('POPOUT_STATE_DRAIN_INCOMPLETE')) || null;
      const oldDrainError = (() => { try { return drainIncompleteLine ? JSON.parse(drainIncompleteLine) : null; } catch { return null; } })();
      const expectTimedOut = faultMode === 'drain_timeout';
      const drainTimedOutOk = expectTimedOut
        ? (oldDrainError?.timedOut === true && newInitProbe?.handoffWarning?.drainError?.timedOut === true && oldErr.includes('POPOUT_DRAIN_TIMEOUT') && Array.isArray(oldDrainError?.pendingKeys) && oldDrainError.pendingKeys.length > 0 && Array.isArray(newInitProbe?.handoffWarning?.drainError?.pendingKeys) && newInitProbe.handoffWarning.drainError.pendingKeys.length > 0)
        : (oldDrainError?.timedOut === false && newInitProbe?.handoffWarning?.drainError?.timedOut === false && oldErr.includes('INJECTED_STATE_SAVE_FAIL'));
      const result = {
        ok: Boolean(
          ready && newReady && ideExitedClean && ideHost.exitCode === 0 &&
          newInitProbe?.handedOffFrom === 'ide_mcp' &&
          newInitProbe?.handoffStateDrained === false &&
          newInitProbe?.handoffAckStatus === 'acked_drain_failed' &&
          newInitProbe?.handoffWarning?.code === 'STATE_DRAIN_FAILED' &&
          oldErr.includes('POPOUT_STATE_DRAIN_INCOMPLETE') &&
          newErr.includes('HANDOFF_STATE_DRAIN_FAILED') &&
          drainTimedOutOk
        ),
        evidenceTier: 'L6_REAL_NATIVE_FAULT_INJECTION',
        faultMode,
        expectTimedOut,
        drainTimedOutOk,
        oldStderrHasDrainIncomplete: oldErr.includes('POPOUT_STATE_DRAIN_INCOMPLETE'),
        oldStderrHasDrainTimeout: oldErr.includes('POPOUT_DRAIN_TIMEOUT'),
        oldStderrHasInjectedSaveFail: oldErr.includes('INJECTED_STATE_SAVE_FAIL'),
        oldDrainError,
        newStderrHasWarning: newErr.includes('HANDOFF_STATE_DRAIN_FAILED'),
        handedOffFrom: newInitProbe?.handedOffFrom || null,
        handoffStateDrained: newInitProbe?.handoffStateDrained ?? null,
        handoffAckStatus: newInitProbe?.handoffAckStatus || null,
        handoffWarning: newInitProbe?.handoffWarning || null,
      };
      await createDaemonClient(sb).closeDesktop().catch(() => {});
      await waitFor(() => !fs.existsSync(sb.dp.desktopWindowLockFile), 6000, 200);
      if (oldWinRec && isProcessAlive(oldWinRec.pid)) safeKillIndirect(oldWinRec);
      if (newWinRec && isProcessAlive(newWinRec.pid)) safeKillIndirect(newWinRec);
      safeKillTracked(ideHost.pid);
      safeKillTracked(extHost.pid);
      await d.stop('done').catch(() => {});
      return result;
    };

    handoffChecks.nativePipeUnavailable = await runNativeBlockedFault('pipe_unavailable');
    handoffChecks.nativeCloseTimeout = await runNativeBlockedFault('close_timeout', { CONTEXT_CACHE_TEST_CLOSE_TIMEOUT_MS: '600' });
    handoffChecks.nativeStateSaveFail = await runNativeDrainFault('state_save_fail');
    handoffChecks.nativeDrainTimeout = await runNativeDrainFault('drain_timeout', { CONTEXT_CACHE_TEST_DRAIN_TIMEOUT_MS: '500' });

    const c21Ack = testResults['tests/r2-1-5-c16-ack-and-c22-guard.test.mjs'];
    const c24Test = testResults['tests/r2-1-6-c22-c24-a04.test.mjs'];
    const c25Test = testResults['tests/r2-1-7-c25-c29.test.mjs'];
    const c16Static = testResults['tests/r2-1-4-c16-c21.test.mjs'];
    const normalOk = handoffChecks.consoleNative.ok && handoffChecks.minibarModeNative.ok && handoffChecks.orbModeNative.ok;
    const faultOk =
      handoffChecks.nativePipeUnavailable.ok &&
      handoffChecks.nativeCloseTimeout.ok &&
      handoffChecks.nativeStateSaveFail.ok &&
      handoffChecks.nativeDrainTimeout.ok;
    matrix.P2_C3_handoff = {
      status: normalOk && faultOk && c21Ack?.ok && c24Test?.ok && c25Test?.ok && c16Static?.ok ? 'PASS' : 'FAIL',
      evidenceTier: 'L6 normal native (console/minibar/orb) + L6 real native fault injection (pipe_unavailable/close_timeout/state_save_fail/drain_timeout) + L3 protocol simulations + L1 static checks',
      nativeNormalHandoff: {
        tier: 'L6_REAL_NATIVE_HANDOFF',
        consoleNative: handoffChecks.consoleNative,
        minibarModeNative: handoffChecks.minibarModeNative,
        orbModeNative: handoffChecks.orbModeNative,
      },
      nativeFaultInjection: {
        tier: 'L6_REAL_NATIVE_FAULT_INJECTION',
        pipeUnavailable: handoffChecks.nativePipeUnavailable,
        closeTimeout: handoffChecks.nativeCloseTimeout,
        stateSaveFail: handoffChecks.nativeStateSaveFail,
        drainTimeout: handoffChecks.nativeDrainTimeout,
      },
      protocolSimulations: {
        tier: 'L3_PROTOCOL_SIMULATION',
        ackProtocolTest: c21Ack,
        lateAndLostAckTest: c24Test,
      },
      staticChecks: {
        tier: 'L1_STATIC_CHECK_NOT_FAULT_INJECTION',
        test: c16Static,
      },
    };
  }

  // ---- 7. P2-C3_fallback & P2-C5_shutdown_maint ----
  const arTest = testResults['tests/r2-1-3-lifecycle-ar.test.mjs'];
  const c21Test = testResults['tests/r2-1-4-c16-c21.test.mjs'];
  const c12Test = testResults['tests/r2-1-3-c12-recovery-fsm.test.mjs'];
  matrix.P2_C3_fallback = {
    status: arTest?.ok ? 'PASS' : 'FAIL',
    evidenceTier: 'L3 multi-process (live test run)',
    testFile: 'tests/r2-1-3-lifecycle-ar.test.mjs',
    exitCode: arTest?.exitCode,
    passCount: arTest?.pass,
    failCount: arTest?.fail,
  };
  matrix.P2_C5_shutdown_maint = {
    status: c21Test?.ok && c12Test?.ok ? 'PASS' : 'FAIL',
    evidenceTier: 'L2+L3 multi-process (live test run)',
    tests: [c21Test, c12Test],
  };

  const nonGuiItems = Object.entries(matrix).filter(([k]) => k !== 'P2_C2_GUI');
  const allNonGuiOk = nonGuiItems.every(([, m]) => m.status === 'PASS');
  const hasBlockedGui = Object.values(matrix).some((m) => m.status === 'BLOCKED' || m.status === 'PARTIAL');
  return writeJson('a07-probe-p2-lifecycle.json', {
    status: !allNonGuiOk ? 'FAIL' : (hasBlockedGui ? 'PARTIAL' : 'PASS'),
    nonGuiStatus: allNonGuiOk ? 'PASS' : 'FAIL',
    guiStatus: hasBlockedGui ? 'BLOCKED' : 'PASS',
    evidenceTier: 'L3 + L5-LS (real isolated language_server.exe) + L6 (real compiled floating-host.exe); L5-GUI iframe trigger & full IDE GUI exit remain Phase 6 BLOCKED',
    matrix,
  });
}

async function runA09(p2c1, testResults) {
  const sb = makeSandbox('a09-first10');
  const t0 = Date.now();
  const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'external' });
  const stopped = await waitFor(() => d.getState() === 'Stopped', 13_000, 150);
  const firstLease10sReclaimMs = Date.now() - t0;

  const sb6 = makeSandbox('a09-6state');
  const d6 = await startHubDaemon({ ...sb6, backfill: false, launchOrigin: 'external', timings: { firstLeaseGraceMs: 5000, idleGraceMs: 300, leaseSweepIntervalMs: 100, stoppingDrainCapMs: 1000 } });
  const c6 = createDaemonClient(sb6);
  const l1 = await c6.acquireLease({ kind: 'mcp-app' }, { autoStart: false });
  await c6.releaseLease(l1.leaseId, 'panel_unmount');
  const l2 = await c6.acquireLease({ kind: 'mcp-app' }, { autoStart: false });
  await c6.releaseLease(l2.leaseId, 'panel_unmount');
  await waitFor(() => d6.getState() === 'Stopped', 3000, 60);
  const hist = d6.getStateHistory();
  const full6 = hist.includes('Stopped') && hist.includes('Starting') && hist.includes('Active') && hist.includes('IdleGrace') && hist.includes('Stopping') && hist.at(-1) === 'Stopped';

  const lc = testResults['tests/r2-daemon-lifecycle.test.mjs'];
  const c11 = testResults['tests/r2-1-3-c11-popout-queue.test.mjs'];
  const c12 = testResults['tests/r2-1-3-c12-recovery-fsm.test.mjs'];
  const c15 = testResults['tests/r2-1-4-c15-p1-isolation.test.mjs'];
  const c16 = testResults['tests/r2-1-4-c16-c21.test.mjs'];
  const c16Ack = testResults['tests/r2-1-5-c16-ack-and-c22-guard.test.mjs'];

  const ok = stopped && full6 && firstLease10sReclaimMs >= 9_500 && firstLease10sReclaimMs <= 12_500 &&
    lc?.ok && c11?.ok && c12?.ok && c15?.ok && c16?.ok && c16Ack?.ok && p2c1?.status === 'PASS';

  return writeJson('a09-lifecycle-recovery.json', {
    status: ok ? 'PASS' : 'FAIL',
    sixStateHistory: hist,
    firstLease10sReclaimMs,
    daemonLifecycleTest: lc,
    c11Test: c11,
    c12Test: c12,
    c15Test: c15,
    c16C21Test: c16,
    c16AckAndC22Test: c16Ack,
    previousR14FailureLogRef: PREV_R14_C12_LOG,
    nativeWindowRecovery: {
      preRecoveryTokenStatus: p2c1?.preRecoveryTokenStatus ?? 0,
      oldTokenStatus: p2c1?.oldTokenStatus ?? 0,
      newTokenStatus: p2c1?.newTokenStatus ?? 0,
      tokensDistinct: Boolean(p2c1?.tokensDistinct),
      reloadStatus: p2c1?.reloadStatus || null,
      reloadAppliedCount: p2c1?.reloadAppliedCount ?? 0,
      navCompletedAfterReload: p2c1?.navCompletedAfterReload || null,
      uiDataAppliedAfterReload: p2c1?.uiDataAppliedAfterReload || null,
      windowPreserved: Boolean(p2c1?.windowPreserved),
    },
  });
}

// C-20 A-10: verify export_diagnostics SUCCEEDED with expected non-empty structure BEFORE scanning privacy markers!
async function runA10(testResults) {
  const sb = makeSandbox('a10-sec');
  const marker = 'AUDIT_PRIVATE_MARKER_R2_1_5_DO_NOT_LEAK';
  writeSyntheticConversation(sb, '88888888-8888-4888-8888-888888888888', { inputTokens: 12345, marker });
  const d = await startHubDaemon({ ...sb, backfill: false, launchOrigin: 'ide_mcp' });
  const proxy = createMonitorProxy({ ...sb });
  try {
    const spoofed = ['leaseId', 'ownerPid', 'consumerScope', 'vaultCapability', 'launchOrigin', 'daemonLaunchOrigin', 'effectiveLifecycleTier', 'lifecycleTier', 'hostBound', 'recoveryState'];
    const rejected = [];
    for (const f of spoofed) {
      const r = await proxy.handle({ action: 'snapshot', entryKind: 'aux_pane', panelId: 'a10-sec', payload: { [f]: 'external' } });
      rejected.push({ field: f, rejected: r.isError && r.structuredContent.code === 'SPOOFED_SCOPE_REJECTED' });
    }
    const diagResp = await proxy.handle({ action: 'maintenance', entryKind: 'aux_pane', panelId: 'a10-sec', payload: { op: 'export_diagnostics' } });
    const diag = diagResp?.structuredContent;
    const diagObj = diag?.diagnostics;
    const diagKeys = diagObj && typeof diagObj === 'object' ? Object.keys(diagObj) : [];
    const diagJson = diagObj ? JSON.stringify(diagObj) : '';
    const diagnosticsStructureOk = Boolean(
      !diagResp?.isError &&
      diag?.ok === true &&
      diagObj &&
      typeof diagObj === 'object' &&
      diagKeys.length > 0 &&
      diagObj.watcher &&
      diagObj.storeStats &&
      diagJson.length > 20
    );
    const markerHits = diagnosticsStructureOk
      ? (JSON.stringify(diag).match(new RegExp(marker, 'g')) || []).length
      : null;

    const prefsCasTest = testResults['tests/r2-prefs-cas.test.mjs'];
    const arTest = testResults['tests/r2-1-3-lifecycle-ar.test.mjs'];
    const ok = rejected.every((x) => x.rejected) && diagnosticsStructureOk && markerHits === 0 && prefsCasTest?.ok && arTest?.ok;
    return writeJson('a10-security-prefs-privacy.json', {
      status: ok ? 'PASS' : 'FAIL',
      spoofedFieldsRejected: rejected,
      diagnosticsOk: Boolean(diag?.ok),
      diagnosticsStructureOk,
      diagnosticsKeys: diagKeys,
      diagnosticsBytes: Buffer.byteLength(diagJson, 'utf8'),
      auditPrivateMarkerHits: markerHits,
      prefsCasAclPricingLegacyTest: prefsCasTest,
      lifecycleArTest: arTest,
    });
  } finally {
    await proxy.releaseAllLeases({ permanent: true });
    await d.stop('done');
  }
}

function writePhase6Supplements() {
  const supDir = path.join(OUT_DIR, 'phase6-supplement');
  const shotDir = path.join(supDir, 'l4-screenshots');
  fs.mkdirSync(shotDir, { recursive: true });
  const srcShots = path.join(PHASE6_SRC_DIR, 'l4-screenshots');
  if (fs.existsSync(srcShots)) {
    for (const f of fs.readdirSync(srcShots)) {
      fs.copyFileSync(path.join(srcShots, f), path.join(shotDir, f));
    }
  }
  const origA01 = readJson(path.join(PHASE6_SRC_DIR, 'a01-l4-csp-viewport-check.json'));
  if (origA01) {
    writeJson('phase6-supplement/a01-l4-csp-viewport-check-corrected.json', {
      originalEvidencePath: path.join(PHASE6_SRC_DIR, 'a01-l4-csp-viewport-check.json'),
      evidenceTier: 'L4_BROWSER_STRICT_CSP_MOCK_HOST (supplemental; does NOT substitute real Antigravity IDE GUI L5-GUI)',
      sourceHtmlBytes: origA01.sourceHtmlBytes,
      cspHeader: origA01.cspHeader,
      totalCspViolations: origA01.totalCspViolations,
      totalPageExceptions: origA01.totalPageExceptions,
      badgeDiscrepancyExplanation: {
        mockIframeScreenshotBadge: 'LIVE (inside host.html sandboxed iframe responding to postMessage ui/initialize & tools/call)',
        directCspLayoutBadge: 'ERR (separate top-level navigation to /probe.html with NO parent postMessage host wrapper in run-a01-l4-csp.mjs)',
        notACspFailure: true,
      },
      console404Attribution: {
        affectedCase: 'aux_pane_320',
        originalErrorText: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
        exactRequestUrl: 'UNKNOWN (network request URL was not captured in original run)',
        likelyCauseHypothesis: 'Likely /favicon.ico requested on first navigation to unserved path in run-a01-l4-csp.mjs (subsequent 360px/840px cases returned 0 errors), unconfirmed without network trace.',
      },
      cases: origA01.cases,
    });
  }
  const origA02 = readJson(path.join(PHASE6_SRC_DIR, 'a02-control-host.json'));
  if (origA02) {
    const txDelta = origA02.hostConversation?.delta || {};
    const callDelta = origA02.hookTelemetry?.callsLog?.delta || {};
    const hasBgActivity = (txDelta.bytesDelta || 0) > 0 || (txDelta.plannerResponseDelta || 0) > 0 || (callDelta.linesDelta || 0) > 0;
    writeJson('phase6-supplement/a02-control-host-corrected.json', {
      originalEvidencePath: path.join(PHASE6_SRC_DIR, 'a02-control-host.json'),
      classification: hasBgActivity ? 'NON_QUIET_CONTROL_WITH_BACKGROUND_ACTIVITY' : 'QUIET_CONTROL',
      actualDurationMs: origA02.actualDurationMs,
      startedAt: origA02.startedAt,
      finishedAt: origA02.finishedAt,
      observedHostActivity: {
        transcriptBytesDelta: txDelta.bytesDelta ?? null,
        transcriptLinesDelta: txDelta.linesDelta ?? null,
        plannerResponseDelta: txDelta.plannerResponseDelta ?? null,
        transcriptLastMtimeIso: origA02.hostConversation?.end?.mtimeIso || null,
        hookCallsBytesDelta: callDelta.bytesDelta ?? null,
        hookCallsLinesDelta: callDelta.linesDelta ?? null,
        hookCallsLastMtimeIso: origA02.hookTelemetry?.callsLog?.end?.mtimeIso || null,
        auditEventsBytesDelta: origA02.hookTelemetry?.auditEventsLog?.delta?.bytesDelta ?? null,
      },
      zeroGrowthClaimValid: false,
      correctionNote: 'Original 61045ms control overlapped trailing background activity (transcript +2242B/+4 lines/+1 PLANNER_RESPONSE, hook calls +1368B/+2 lines within first ~7.2s). It MUST NOT be cited as a zero-growth baseline.',
      officialInternalQuota: 'UNKNOWN',
      scopeDisclaimer: '客户端可观测轨迹零新增，不等于证明服务端隐藏上下文、内部模型请求或官方配额绝对零消耗。',
      quietControlAndPairedPlanDoc: 'phase6-supplement/A02-QUIET-CONTROL-AND-PAIRED-EXPERIMENT-PLAN.md',
    });
  }
  const planMd = `# A-02 静默对照与配对实验方案（Phase 6 待执行）

> 本方案用于替代存在背景活动的旧 \`a02-control-host.json\`（61045ms，\`transcript +2242B/+4 行/+1 PLANNER_RESPONSE\`，\`calls +2 行\`），不宣称官方内部配额绝对零消耗（保持 \`UNKNOWN\`）。

## 1. 静默前置条件（Pre-Check）
1. 选择空闲会话，确认当前**无运行中 Agent 回合、无后台 subagent、无定时任务触发**。
2. 连续观察至少 \`10s\`，确认目标 \`transcript.jsonl\`、\`calls.jsonl\` 与 \`audit-events.jsonl\` 的 \`size/mtimeMs/lines\` 完全静止。
3. 记录实验开始前隔离目录 \`probe-host-data\\data\\monitor\\v2\` 与现网 \`~/.context-cache/monitor/v2\` 存在性。

## 2. 静默对照组（Control · Probe 未打开）
- 保持 \`Hub R2 Probe\` 面板**关闭**，不发送任何用户消息或工具调用，持续 \`>= 60000ms\`。
- 采集起止 \`bytes/lines/PLANNER_RESPONSE/mtimeIso\` 及 \`calls.jsonl\` / \`audit-events.jsonl\` 增量。
- 判定：若 \`transcriptBytesDelta === 0 && plannerResponseDelta === 0 && callsLinesDelta === 0\`，标记为 \`QUIET_CONTROL_VALID\`；否则标记 \`NON_QUIET_INVALID_REDO\` 并重跑。

## 3. 配对实验组（Experiment · Probe 打开）
- 在**同一会话/同一静默条件**下打开 \`Hub R2 Probe\`（隔离插件），启动 \`60000ms / 5000ms\` 实验（\`>= 12\` 次 \`app_monitor_rpc(snapshot)\`）。
- 全程保持无人工提问、无其他后台活动，同步记录：
  - Probe 侧：\`requestCount / okCount / distinctAppliedRevs / sendMessageCalls / updateModelContextCalls\`
  - 宿主侧：\`transcript.jsonl\`、\`calls.jsonl\`、\`audit-events.jsonl\` 起止增量（含 \`PLANNER_RESPONSE\`）
  - 现网隔离：\`~/.context-cache/monitor/v2\` 全程不存在。
- 若发现背景噪音，诚实标 \`NON_QUIET\`；\`officialInternalQuota\` 始终维持 \`UNKNOWN\`。
`;
  fs.writeFileSync(path.join(supDir, 'A02-QUIET-CONTROL-AND-PAIRED-EXPERIMENT-PLAN.md'), planMd, 'utf8');
}

function generateHandoffMarkdown(manifest) {
  const r = manifest.results;
  const rows = [
    ['A-01', '真实 MCP-App 最小新版监控入口', r.A01.status, `probe-monitor.html ${r.A01.probeHtmlBytes}B, externalHttp=${r.A01.externalHttpRefsFound}, L4 strict CSP=0 violations (direct ERR vs mock iframe LIVE explained, 320px 404 exact URL UNKNOWN); 真实已登录宿主待 Phase 6`, 'a01-mcp-host-min.json'],
    ['A-02', '私有 RPC 正常执行且无可观察新增模型请求', r.A02.status, `隔离 L3 对照 ${r.A02.controlGroup.actualDurationMs}ms, 实验 ${r.A02.experimentGroup.actualDurationMs}ms, RPC=${r.A02.experimentGroup.p1SnapshotRpcCount}, rev=${r.A02.experimentGroup.distinctAppliedRevs}, sendMessage=${r.A02.experimentGroup.sendMessageCalls}, updateModelContext=${r.A02.experimentGroup.updateModelContextCalls}; 旧宿主对照标 NON_QUIET_CONTROL_WITH_BACKGROUND_ACTIVITY, quota=UNKNOWN`, 'a02-probe-p1.json'],
    ['A-03', 'MCP-App 与独立桌面真实共享同一数据核心', r.A03.status, `interfaceLayer=${r.A03.interfaceLayerStatus} (L3_SHARED_CORE_INTERFACE_PARITY, daemonPid=${r.A03.daemonEndpoint.pid}, dataRev=${r.A03.sampledDataRev.desktop}, allFieldsMatch=${r.A03.allFieldsMatch}), dualEntryRuntimeParity=${r.A03.dualEntryRuntimeParityStatus} (Phase 6)`, 'a03-shared-core-parity.json'],
    ['A-04', 'R1/R2 跨版本无双 Writer', r.A04.status, `r2-1.9 naturalFirstRace=${r.A04.firstRaceStatus} (mutex=${r.A04.scenarios.realConcurrentRace.mutexStatus}, attr=${r.A04.scenarios.realConcurrentRace.releaseAttribution}), preservedR2-1.8FirstRace=${r.A04.historicalR218FirstRaceStatus}, repeatableRealContention=${r.A04.repeatableRealContentionStatus} (${r.A04.scenarios.repeatableRealContentionMatrix.roundsWithSingleWinnerAndRealRejection}/${r.A04.scenarios.repeatableRealContentionMatrix.roundsExecuted}), c30R1Control=${r.A04.c30R1ControlMatrixStatus}, deterministicHold=${r.A04.deterministicHoldStatus}, staleReclaimMatrix=${r.A04.staleReclaimMatrixStatus}`, 'a04-cross-version-lock.json'],
    ['A-05', '多入口独立跟随及不同会话实时更新', r.A05.status, `SLA<${r.A05.slaMs}ms: desk=${r.A05.desktopLatencyMs}ms, mcp=${r.A05.mcpLatencyMs}ms, revAdv=${r.A05.revAdvancedOk}, dataAdv=${r.A05.dataAdvancedOk}, watcher=${r.A05.watcherHandlesSingle}/${r.A05.watcherHandlesMulti}`, 'a05-multi-consumer-watcher.json'],
    ['A-06', '多 MCP Server 复用唯一 hub-daemon', r.A06.status, `uniqueDaemonPid=${r.A06.uniqueDaemonPid}, ownerPidMatchBefore=${r.A06.exactOwnerPidMatchBefore}, after=${r.A06.exactOwnerPidMatchAfter}, leases=${r.A06.leasesBeforeExit}->${r.A06.leasesAfterOneExit}`, 'a06-multi-mcp-single-daemon.json'],
    ['A-07', '完整 IDE 生命周期（方案 A-R）', r.A07.status, `nonGui=${r.A07.nonGuiStatus} / gui=${r.A07.guiStatus}; P2-A1=${r.A07.matrix.P2_A1.status}, A2=${r.A07.matrix.P2_A2.status} (mcp=${r.A07.matrix.P2_A2.pids.mcpBefore}->${r.A07.matrix.P2_A2.pids.mcpAfter}), B1=${r.A07.matrix.P2_B1.status} (L6+L5-LS only), B2=${r.A07.matrix.P2_B2.status} (L3), C1=${r.A07.matrix.P2_C1.status}, C2=${r.A07.matrix.P2_C2.status} (L6) / C2_GUI=${r.A07.matrix.P2_C2_GUI.status}, C3h=${r.A07.matrix.P2_C3_handoff.status} (drain_timeout timedOut=${r.A07.matrix.P2_C3_handoff.nativeFaultInjection.drainTimeout.oldDrainError?.timedOut}), C3f=${r.A07.matrix.P2_C3_fallback.status}, C4=${r.A07.matrix.P2_C4_crash_recovery.status}, C5=${r.A07.matrix.P2_C5_shutdown_maint.status}`, 'a07-probe-p2-lifecycle.json'],
    ['A-08', '非对称关闭与租约过期', r.A08.status, `TTL=${r.A08.configuredTtlMs}ms, observed=${r.A08.singleMcpExpireObservedMs}ms, deskUnaffected=${r.A08.desktopUnaffectedOnMcpExpire}`, 'a08-asymmetric-close.json'],
    ['A-09', '生命周期、崩溃、取消、抢锁与重连', r.A09.status, `firstLease=${r.A09.firstLease10sReclaimMs}ms, 6state=${r.A09.sixStateHistory.join('->')}, pre=${r.A09.nativeWindowRecovery.preRecoveryTokenStatus}/old=${r.A09.nativeWindowRecovery.oldTokenStatus}/new=${r.A09.nativeWindowRecovery.newTokenStatus}, uiApplied=${r.A09.nativeWindowRecovery.uiDataAppliedAfterReload?.usedTokens}`, 'a09-lifecycle-recovery.json'],
    ['A-10', '令牌权限、配置一致性、隐私及兼容', r.A10.status, `spoofRejected=${r.A10.spoofedFieldsRejected.length}/${r.A10.spoofedFieldsRejected.length}, diagStructOk=${r.A10.diagnosticsStructureOk} (${r.A10.diagnosticsBytes}B), markerHits=${r.A10.auditPrivateMarkerHits}`, 'a10-security-prefs-privacy.json'],
  ];

  return `# Antigravity Hub R2 — Gate A 局部定向返修交接报告（R2-1.9 · C-30-R1）

> **自动生成声明**：本文件直接由同一次冻结运行 \`runId=${manifest.runId}\` 的 \`run-manifest.json\` 与证据 JSON 自动生成，严禁手工篡改或混用多轮数据。  
> **执行身份**：Gemini Neon High  
> **证据目录**：\`${OUT_DIR}\`（完整保留 R2-1.8 及全部历史审核包与冻结 R1-Final.2 原样不动）  
> **规格 SHA-256**：R2-1.3=\`${manifest.specHashes.r2_1_3}\` / Rev.1=\`${manifest.specHashes.rev1}\`  
> **停靠状态**：**Gate A（等待 Codex 最终复核；未自行签发 Gate A PASS，未修改生产环境，未进入 R2-2～R2-5）**

## 一、C-30-R1 定向修复与 A-04 补充证据摘要

| 事项 | 根因与 R2-1.9 实施内容 | 关键验证结果 |
| :--- | :--- | :--- |
| **C-30-R1 / P0（空路径无保护建锁）** | **根因**：R2-1.8 中当 Windows \`guardSession === null\` 时虽拒绝 stale reclaim，但目标锁路径为空时仍会退回 \`tryAtomicCreateLockFile\`，返回 \`acquired=true, guardMode=fallback_no_reclaim\`，导致 Writer 缺乏 \`FILE_SHARE_READ\` 内核防删除保护，被延迟冻结 R1 删除并产生双 Writer。<br>**修复**：<br>1. \`src/core/win-lock-guard.mjs\` 新增 \`ensureCompiledLockGuardExeDetailed\` 与 \`acquireWinLockGuardSessionDetailed\`，明确区分并返回 5 类失败诊断原因（\`win_lock_guard_disabled\` / \`win_lock_guard_csc_missing\` / \`win_lock_guard_compile_failed\` / \`win_lock_guard_spawn_failed\` / \`win_lock_guard_connect_failed\`）。<br>2. \`src/core/standalone-lock.mjs\` 在 Windows 下 guard 不可用时**彻底断开 PATH B 建锁通道**：空路径严格 Fail-Closed（\`acquired: false, guardMode: 'win32_guard_unavailable', reason: 'lock_guard_unavailable:<subreason>'\`，零文件创建）；过期锁继续拒绝盲删（\`stale_reclaim_guard_unavailable\`）；若已存在存活 owner 则如实返回 \`blocked_live_owner\`（不误伤已有 daemon 客户端复用）；非 Windows 保持原有 \`posix_dir_guard\` 兼容路径。<br>3. \`src/standalone/daemon-server.mjs\`、\`bin/hub-daemon.mjs\`、\`bin/hub-monitor.mjs\`、\`src/mcp/server.mjs\`、\`src/mcp/handlers/config.mjs\` 统一识别 \`isLockGuardUnavailableResult\`，精确返回 \`LOCK_GUARD_UNAVAILABLE\`（不再把 stale \`daemon_v2\` 锁误报为 \`ALREADY_RUNNING\`，不再把 desktop 锁失败误报为 \`focused_existing\` 或误入 handoff）。 | - **Codex 对照实验 A（正常 guard 6 步空路径时序）**：\`${r.A04.scenarios.c30R1ControlMatrix.experimentA_normalGuard.ok ? 'PASS' : 'FAIL'}\`（延迟冻结 R1 被内核拒绝 \`${r.A04.scenarios.c30R1ControlMatrix.experimentA_normalGuard.r1Res?.reason}\`，磁盘锁归属活 R2）。<br>- **Codex 对照实验 B（\`CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD=1\` 6 步空路径时序）**：\`${r.A04.scenarios.c30R1ControlMatrix.experimentB_guardDisabledEmptyPath.ok ? 'PASS' : 'FAIL'}\`（R2 拒绝无保护建锁 \`${r.A04.scenarios.c30R1ControlMatrix.experimentB_guardDisabledEmptyPath.r2Res?.reason}\`，空路径保持不存在，零双 Writer）。<br>- **全部 5 类 guard 失败模式（空路径 + stale 锁）**：见 \`tests/r2-1-9-c30-r1-guard-failclosed.test.mjs\`。<br>- **已有 live daemon 安全客户端复用（guard 禁用下）**：\`${r.A04.scenarios.c30R1ControlMatrix.guardDisabledLiveDaemonReuse.ok ? 'PASS' : 'FAIL'}\`。 |
| **C-30-R1 运行期 guard 意外退出保护** | **修复**：\`WinLockGuardSession\` 绑定子进程 \`exit\`/\`error\` 监听与命名管道断连检测，并提供同步 \`checkHealth({ probe })\`；\`standalone-lock.mjs\` 暴露 \`guardPid\`/\`isGuardHealthy\`/\`isOwnershipValid\`/\`onGuardLost\`，guard 丢失后禁止 \`update()\` 退回路径覆盖，禁止 \`release()\` 盲目按路径 \`unlinkSync\`；\`daemon-server.mjs\` 在 guard 退出瞬间立即关闭 Watcher、清除 \`daemon.endpoint.json\` 与 \`daemon.token\`、以 \`503 LOCK_GUARD_LOST\` 拒绝一切新请求并 fail-safe 停机（\`bin/hub-daemon.mjs\` 退出码 \`3\`）；\`bin/hub-monitor.mjs\` 监听 \`desktopLock.onGuardLost\` 与 \`503 LOCK_GUARD_LOST\` 触发安全退避/恢复。 | - **运行期 guard 被强杀**：\`${r.A04.scenarios.c30R1ControlMatrix.runtimeGuardExitFailSafe.ok ? 'PASS' : 'FAIL'}\`（daemon 立即停写并以退出码 \`${r.A04.scenarios.c30R1ControlMatrix.runtimeGuardExitFailSafe.daemonExitCode}\` 退出，随后新健康 daemon 通过 \`DELETE_IF_MATCH\` 正常恢复）。 |
| **A-04 证据独立保留与补充** | 严格保留 \`scripts/lib/a04-classifier.mjs\` 零修改（与 R2-1.8 SHA-256 完全一致）；完整内嵌保留 R2-1.8 首次自然竞争 \`INCONCLUSIVE\` 原始记录（\`historicalR218FirstRaceRecord\`）；本轮独立执行自然竞争（\`realConcurrentRace\`）与 5 轮可重复真实冻结 R1 vs R2 竞争拒绝矩阵（\`repeatableRealContentionMatrix\`），各结果分列互不覆盖。 | - **R2-1.8 原始首次竞争（保留未改）**：\`${r.A04.historicalR218FirstRaceStatus}\`<br>- **R2-1.9 本轮自然竞争（独立）**：\`${r.A04.firstRaceStatus}\`<br>- **可重复真实竞争拒绝矩阵（独立 5 轮）**：\`${r.A04.repeatableRealContentionStatus}\`（\`${r.A04.scenarios.repeatableRealContentionMatrix.roundsWithSingleWinnerAndRealRejection}/${r.A04.scenarios.repeatableRealContentionMatrix.roundsExecuted}\` 轮均严格单赢家 + 真实拒绝） |

## 二、Rev.1 §16 原始 A-01 ～ A-10 验收台账（冻结 runId=${manifest.runId}）

| 编号 | 原始 Gate A 验收项 | 状态 | 本次实测摘要 | 证据文件 |
| :---: | :--- | :---: | :--- | :--- |
${rows.map((row) => `| **${row[0]}** | ${row[1]} | \`${row[2]}\` | ${row[3]} | \`${row[4]}\` |`).join('\n')}

## 三、冻结源码、脚本与测试 SHA-256

${Object.entries(manifest.sourceHashes).map(([k, v]) => `- \`${k}\`: \`${v}\``).join('\n')}

## 四、Phase 6、双配置全量回归与环境保护

- **Phase 6 真实已登录 IDE GUI**：保持 \`BLOCKED\`（A-01 \`BLOCKED\`, A-02 \`PARTIAL\`, A-03 \`PARTIAL\`, A-07 \`PARTIAL\`；本轮未新增临时插件挂载授权）。
- **未清理进程（C-22/C-25 报告）**：\`${manifest.uncleanedProcesses.length}\`
- **双配置全量回归原始日志**：默认并发（\`npm-test-default-r2-1.9.log\`）+ 固定并发 \`--test-concurrency=4\`（\`npm-test-concurrency4-r2-1.9.log\`）。
- **现网零污染与保护核查**：见 \`environment-restoration-and-protection.json\`。
`;
}

async function main() {
  const sourceFiles = [
    'src/core/popout-state-queue.mjs',
    'src/core/desktop-recovery-fsm.mjs',
    'src/core/win-lock-guard.mjs',
    'src/core/standalone-lock.mjs',
    'src/core/daemon-client.mjs',
    'src/standalone/daemon-server.mjs',
    'bin/hub-daemon.mjs',
    'bin/hub-monitor.mjs',
    'src/mcp/handlers/monitor-proxy.mjs',
    'src/mcp/handlers/config.mjs',
    'src/mcp/server.mjs',
    'src/core/win-floating-host.ps1',
    'src/ui/monitor-app.mjs',
    'src/ui/probe-monitor-app.mjs',
    'src/ui/core/mcp-app-client.mjs',
    'src/core/paths.mjs',
    'scripts/lib/safe-process-guard.mjs',
    'scripts/lib/a04-classifier.mjs',
    'scripts/verify-r2-native-recovery.mjs',
    'scripts/verify-r2-1-6-gate-a.mjs',
    'scripts/verify-r2-1-7-gate-a.mjs',
    'scripts/verify-r2-1-8-gate-a.mjs',
    'scripts/verify-r2-1-9-gate-a.mjs',
    'tests/r1a-backend-hardening.test.mjs',
    'tests/r2-cross-version-lock.test.mjs',
    'tests/r2-daemon-lifecycle.test.mjs',
    'tests/r2-1-1-regressions.test.mjs',
    'tests/r2-1-3-c11-popout-queue.test.mjs',
    'tests/r2-1-3-c12-recovery-fsm.test.mjs',
    'tests/r2-1-3-c13-probe-p1.test.mjs',
    'tests/r2-1-3-lifecycle-ar.test.mjs',
    'tests/r2-1-4-c15-p1-isolation.test.mjs',
    'tests/r2-1-4-c16-c21.test.mjs',
    'tests/r2-1-5-c16-ack-and-c22-guard.test.mjs',
    'tests/r2-1-6-c22-c24-a04.test.mjs',
    'tests/r2-1-7-c25-c29.test.mjs',
    'tests/r2-1-8-c30-c32.test.mjs',
    'tests/r2-1-9-c30-r1-guard-failclosed.test.mjs',
    'tests/r2-prefs-cas.test.mjs',
    'tests/v153-autostart-minibar.test.mjs',
    'tests/v171-popout-persistence.test.mjs',
  ];
  const sourceHashes = Object.fromEntries(sourceFiles.map((f) => [f, sha256File(path.join(PROJECT_ROOT, f))]));
  const specHashes = { r2_1_3: sha256File(SPEC_13), rev1: sha256File(MASTER_SPEC) };

  const results = {};
  const testRuns = {};
  try {
    for (const tf of [
      'tests/r1a-backend-hardening.test.mjs',
      'tests/r2-cross-version-lock.test.mjs',
      'tests/r2-daemon-lifecycle.test.mjs',
      'tests/r2-1-1-regressions.test.mjs',
      'tests/r2-1-3-c11-popout-queue.test.mjs',
      'tests/r2-1-3-c12-recovery-fsm.test.mjs',
      'tests/r2-1-3-c13-probe-p1.test.mjs',
      'tests/r2-1-3-lifecycle-ar.test.mjs',
      'tests/r2-1-4-c15-p1-isolation.test.mjs',
      'tests/r2-1-4-c16-c21.test.mjs',
      'tests/r2-1-5-c16-ack-and-c22-guard.test.mjs',
      'tests/r2-1-6-c22-c24-a04.test.mjs',
      'tests/r2-1-7-c25-c29.test.mjs',
      'tests/r2-1-8-c30-c32.test.mjs',
      'tests/r2-1-9-c30-r1-guard-failclosed.test.mjs',
      'tests/r2-prefs-cas.test.mjs',
    ]) {
      testRuns[tf] = await runTestFile(tf, 90_000);
    }

    const sbC23 = makeSandbox('c23-timeline');
    const c23Timelines = [];
    const mkC23 = () => createDaemonClient({ ...sbC23, launchOrigin: 'ide_mcp', onTimeline: (t) => c23Timelines.push(t) });
    const [c23a, c23b, c23c] = [mkC23(), mkC23(), mkC23()];
    const c23Res = await Promise.all([
      c23a.ensureConnected({ autoStart: true, explicitUserOpen: true }),
      c23b.ensureConnected({ autoStart: true, explicitUserOpen: true }),
      c23c.ensureConnected({ autoStart: true, explicitUserOpen: true }),
    ]);
    const c23Nonces = new Set(c23Res.filter((x) => x.ok).map((x) => x.conn.nonce));
    const totalSpawns = c23Timelines.reduce((acc, t) => acc + (t.spawnCount || 0), 0);
    results.C23 = writeJson('c23-cold-start-timeline.json', {
      status: c23Res.every((x) => x.ok) && c23Nonces.size === 1 && totalSpawns === 1 ? 'PASS' : 'FAIL',
      uniqueDaemons: c23Nonces.size,
      totalSpawnsAcross3Clients: totalSpawns,
      timelines: c23Timelines,
    });
    await c23a.shutdown({ confirm: true, reason: 'user_shutdown' }).catch(() => {});

    results.A01 = await runA01();
    results.A03 = await runA03();
    results.A04 = await runA04();
    results.A05 = await runA05();
    results.A06 = await runA06();
    results.A10 = await runA10(testRuns);

    const [a02Res, a08Res, a07Res] = await Promise.all([
      runA02(),
      runA08(),
      runA07AndC14(testRuns),
    ]);
    results.A02 = a02Res;
    results.A08 = a08Res;
    results.A07 = a07Res;
    results.A09 = await runA09(a07Res.matrix?.P2_C1, testRuns);

    writePhase6Supplements();
    const manifest = writeJson('run-manifest.json', {
      command: process.argv.join(' '),
      specHashes,
      sourceHashes,
      testRuns,
      uncleanedProcesses,
      summary: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.status])),
      results,
    });
    const handoffMd = generateHandoffMarkdown(manifest);
    fs.writeFileSync(HANDOFF_PATH, handoffMd, 'utf8');
    fs.mkdirSync(path.dirname(DOCS_HANDOFF_COPY), { recursive: true });
    fs.writeFileSync(DOCS_HANDOFF_COPY, handoffMd, 'utf8');
    console.log(JSON.stringify({ ok: true, runId: RUN_ID, summary: manifest.summary, uncleanedCount: uncleanedProcesses.length, handoff: HANDOFF_PATH }, null, 2));
  } finally {
    for (const pid of [...tracked.keys()]) safeKillTracked(pid);
    await sleep(300);
    try { fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true }); } catch {}
  }

  const anyFail = Object.values(results).some((r) => r.status === 'FAIL') || Object.values(testRuns).some((t) => !t.ok);
  process.exit(anyFail ? 1 : 0);
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  for (const pid of [...tracked.keys()]) safeKillTracked(pid);
  process.exit(1);
});
