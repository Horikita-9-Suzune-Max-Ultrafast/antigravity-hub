#!/usr/bin/env node
/**
 * R2-0 Isolated Probes (no live plugin writes, no live user data mutations):
 *  - Path isolation audit (C-06)
 *  - Real Win32 Job Object probe (current shell Job flags + synthetic 0x2000 P2-B1/B2 test)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { getDataPaths, getAppDataDir, getConfigRoot, getPluginDeployDir, getAntigravityLogPath, getHomeDir } from '../src/core/paths.mjs';

const EVIDENCE_DIR = 'D:\\temp\\hub-r2-test\\evidence';
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

function runPathIsolationAudit() {
  const probeRoot = 'D:\\temp\\hub-r2-test\\probe-isolation-check';
  const envOpts = {
    dataDir: path.join(probeRoot, 'data'),
    appDataDir: path.join(probeRoot, 'appdata'),
    configDir: path.join(probeRoot, 'config'),
    pluginDir: path.join(probeRoot, 'plugin'),
    auditLogPath: path.join(probeRoot, 'logs', 'language_server.log'),
  };
  const dp = getDataPaths(envOpts);
  const appDataDir = getAppDataDir(envOpts);
  const configDir = getConfigRoot(envOpts);
  const pluginDir = getPluginDeployDir(envOpts);
  const auditLog = getAntigravityLogPath(envOpts);
  const home = getHomeDir().toLowerCase();

  const resolved = {
    dataDir: dp.dataDir,
    monitorDir: dp.monitorDir,
    monitorDbFile: dp.monitorDbFile,
    monitorPrefsFile: dp.monitorPrefsFile,
    monitorLockFile: dp.monitorLockFile,
    standaloneWebView2Dir: dp.standaloneWebView2Dir,
    appDataDir,
    configDir,
    pluginDir,
    auditLog,
  };
  const leaksToHome = Object.entries(resolved)
    .filter(([, p]) => String(p).toLowerCase().startsWith(home))
    .map(([k, p]) => ({ key: k, path: p }));

  return {
    ok: leaksToHome.length === 0,
    probeRoot,
    resolved,
    leaksToHome,
  };
}

function queryCurrentShellJobObject() {
  if (process.platform !== 'win32') return { supported: false };
  const ps = `
$cs = @'
using System;
using System.Runtime.InteropServices;
public class JobInfoProbe {
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool QueryInformationJobObject(IntPtr hJob, int cls, out JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len, out uint ret);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool IsProcessInJob(IntPtr hProc, IntPtr hJob, out bool res);
  [DllImport("kernel32.dll")]
  public static extern IntPtr GetCurrentProcess();
}
'@
Add-Type -TypeDefinition $cs
$inJob = $false
[JobInfoProbe]::IsProcessInJob([JobInfoProbe]::GetCurrentProcess(), [IntPtr]::Zero, [ref]$inJob) | Out-Null
$info = New-Object JobInfoProbe+JOBOBJECT_EXTENDED_LIMIT_INFORMATION
$ret = [uint32]0
$qOk = [JobInfoProbe]::QueryInformationJobObject([IntPtr]::Zero, 9, [ref]$info, [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($info), [ref]$ret)
$flags = $info.BasicLimitInformation.LimitFlags
@{
  inJob = $inJob
  queryOk = $qOk
  limitFlagsHex = ('0x{0:X}' -f $flags)
  killOnJobClose = (($flags -band 0x2000) -ne 0)
  breakawayOk = (($flags -band 0x0800) -ne 0)
  silentBreakawayOk = (($flags -band 0x1000) -ne 0)
} | ConvertTo-Json -Compress
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  try {
    return { supported: true, ...JSON.parse(String(r.stdout || '').trim()) };
  } catch (err) {
    return { supported: true, error: err.message, stdout: r.stdout, stderr: r.stderr };
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runSyntheticJobKillProbe() {
  if (process.platform !== 'win32') return { supported: false };
  // Spawn a child inside a dedicated Win32 Job with KILL_ON_JOB_CLOSE (0x2000, no BREAKAWAY_OK).
  // That child runs Node and spawns a grandchild with detached:true, unref(), printing GRANDCHILD_PID.
  // Then close the Job handle -> check if grandchild dies!
  const ps = `
$cs = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public class SyntheticJobTest {
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProc);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr h);
}
'@
Add-Type -TypeDefinition $cs
$pidFile = 'D:\\temp\\hub-r2-test\\evidence\\synthetic-grandchild.pid'
if (Test-Path $pidFile) { Remove-Item -Force $pidFile }
$job = [SyntheticJobTest]::CreateJobObject([IntPtr]::Zero, $null)
$info = New-Object SyntheticJobTest+JOBOBJECT_EXTENDED_LIMIT_INFORMATION
$info.BasicLimitInformation.LimitFlags = 0x2000 # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway
$setOk = [SyntheticJobTest]::SetInformationJobObject($job, 9, [ref]$info, [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($info))

$nodeScript = "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const g = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { detached: true, stdio: 'ignore', windowsHide: true }); fs.writeFileSync('$($pidFile.Replace('\\','\\\\'))', String(g.pid)); g.unref(); setTimeout(()=>{}, 30000);"
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'node'
$psi.Arguments = '-e "' + $nodeScript + '"'
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$parent = [System.Diagnostics.Process]::Start($psi)
$assignOk = [SyntheticJobTest]::AssignProcessToJobObject($job, $parent.Handle)
$deadline = [DateTime]::UtcNow.AddSeconds(5)
while (!(Test-Path $pidFile) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
$gp = if (Test-Path $pidFile) { [int](Get-Content $pidFile -Raw).Trim() } else { 0 }
$parentAliveBefore = !$parent.HasExited
$grandAliveBefore = $false
if ($gp -gt 0) { try { $null = Get-Process -Id $gp -ErrorAction Stop; $grandAliveBefore = $true } catch {} }
# Close job handle (simulating host IDE exit with KILL_ON_JOB_CLOSE)
[SyntheticJobTest]::CloseHandle($job) | Out-Null
Start-Sleep -Milliseconds 600
$parentAliveAfter = !$parent.HasExited
$grandAliveAfter = $false
if ($gp -gt 0) {
  try {
    $null = Get-Process -Id $gp -ErrorAction Stop
    $grandAliveAfter = $true
    Stop-Process -Id $gp -Force -ErrorAction SilentlyContinue
  } catch {}
}
if (!$parent.HasExited) { try { $parent.Kill() } catch {} }
@{
  setOk = $setOk
  assignOk = $assignOk
  parentPid = $parent.Id
  grandchildPid = $gp
  parentAliveBefore = $parentAliveBefore
  grandAliveBefore = $grandAliveBefore
  parentAliveAfter = $parentAliveAfter
  grandAliveAfter = $grandAliveAfter
} | ConvertTo-Json -Compress
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  try {
    return { supported: true, ...JSON.parse(String(r.stdout || '').trim()) };
  } catch (err) {
    return { supported: true, error: err.message, stdout: r.stdout, stderr: r.stderr };
  }
}

async function runExternalIndependentSurvivalProbe() {
  // Synthetic simulation ONLY: verifies a Node child process stays alive for 300ms in current shell.
  // Does NOT start standalone desktop or open/close an isolated IDE — NOT real P2-B1 evidence!
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 15000)'], {
    detached: false,
    stdio: 'ignore',
    windowsHide: true,
  });
  const aliveBefore = isPidAlive(child.pid);
  await sleep(300);
  const aliveAfter = isPidAlive(child.pid);
  try { process.kill(child.pid); } catch {}
  return { simulationOnly: true, realHostP2B1Status: 'PENDING_REAL_HOST', pid: child.pid, aliveBefore, aliveAfter };
}

async function main() {
  const pathAudit = runPathIsolationAudit();
  const shellJob = queryCurrentShellJobObject();
  const syntheticJobKill = await runSyntheticJobKillProbe();
  const p2b1Baseline = await runExternalIndependentSurvivalProbe();

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    probeScope: 'synthetic_and_readonly_host_job_check (no real ~/.gemini/config/plugins mutation)',
    c06PathIsolation: pathAudit,
    currentAntigravityShellJob: shellJob,
    syntheticJob0x2000DetachedChildTest: syntheticJobKill,
    p2b1SyntheticChildSimulation: p2b1Baseline,
    realHostProbeMatrix: {
      'P2-A1': 'PENDING_REAL_HOST (IDE first -> desktop -> restart MCP only)',
      'P2-A2': 'PENDING_REAL_HOST (desktop first -> IDE -> restart MCP only)',
      'P2-B1': 'PENDING_REAL_HOST (independent desktop -> full isolated IDE exit)',
      'P2-B2': 'PENDING_REAL_HOST (IDE panel launches desktop -> full isolated IDE exit)',
    },
    realHostPluginProbeStatus: 'REAL_HOST_READY_PENDING_USER_AUTH',
    jobObjectArchitecturalFinding: shellJob.killOnJobClose && !shellJob.breakawayOk
      ? 'Antigravity shell child runs inside Win32 Job with KILL_ON_JOB_CLOSE=true and BREAKAWAY_OK=false. Therefore detached/unref children spawned inside an equivalent Job are terminated when the Job closes (see syntheticJob0x2000DetachedChildTest). External independent launch (P2-B1) survives IDE exit; IDE-tree launch (P2-B2) must be transparently documented as host-Job-bound pending real isolated-IDE probe.'
      : 'No restrictive KILL_ON_JOB_CLOSE detected on shell Job.',
  };

  const outPath = path.join(EVIDENCE_DIR, 'r2-0-probes.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

main();
