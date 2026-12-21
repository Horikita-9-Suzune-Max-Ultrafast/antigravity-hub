#!/usr/bin/env node
/**
 * Stage R1-Final.1 G-10 Real Windows Native WebView2 Desktop Verification.
 * Strictly isolated under D:\temp\hub-r1-test\r1b-g10 (zero touch on live plugin or user data).
 *
 * Covers:
 *   - Real unpacked candidate execution (--app-root)
 *   - Full process tree offline assertion (Node + Host + ALL WebView2 children) across ALL modes
 *   - Console <-> MiniBar <-> Orb continuous round-trip via real titlebar buttons & native Orb clicks
 *   - Frameless titlebar drag & position delta verification
 *   - 8-edge resize (N, S, E, W, NW, NE, SW, SE) & minimum size clamp (360x460 logical)
 *   - MiniBar 420-744px real window width tests & captures
 *   - Orb per-pixel alpha transparent edge click-through vs solid disc WindowFromPoint hit-test
 *   - Native Orb single-click (>=240ms), double-click (160/180/200/220ms, zero MiniBar flash!),
 *     slow pair (320ms -> MiniBar), drag (>=4px threshold, zero mode switch), & right-click cancel
 *   - Three-state position memory & relaunch restore verification
 *   - TopMost toggle, single-instance wake event, and REAL graceful exit (WM_CLOSE on Console,
 *     MiniBar, and Orb HWNDs; forced cleanup tracked separately and NEVER counted as clean exit)
 *   - Representative idle resource benchmark: >=30s settle + >=60s idle sampling per mode
 *     (Console, MiniBar, Orb) broken down by Node / Host / WebView2 / Conhost
 *   - Honest UNVERIFIED reporting for multi-monitor, live DPI matrix, and OS scaling changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  classifyProcessRole,
  parseChromiumCommandLineType,
  evaluateOptionAGates,
  analyzeNetLogFile,
  isToolTipClass,
  isMiniBarBand,
  isOrbBand,
  isConsoleBand,
  dpiScaleFromDpi,
} from './g10-policy-helpers.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function parseCli(argv) {
  const opts = {
    appRoot: DEFAULT_ROOT,
    testRoot: 'D:\\temp\\hub-r1-test\\r1b-g10-final2',
    evidenceDir: null,
    g09Report: null,
    benchReport: null,
    skipBench: false,
    skipNetLog: false,
    settleSec: 30,
    sampleSec: 60,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app-root' && argv[i + 1]) opts.appRoot = path.resolve(argv[++i]);
    else if (a.startsWith('--app-root=')) opts.appRoot = path.resolve(a.slice(11));
    else if (a === '--test-root' && argv[i + 1]) opts.testRoot = path.resolve(argv[++i]);
    else if (a.startsWith('--test-root=')) opts.testRoot = path.resolve(a.slice(12));
    else if (a === '--evidence-dir' && argv[i + 1]) opts.evidenceDir = path.resolve(argv[++i]);
    else if (a.startsWith('--evidence-dir=')) opts.evidenceDir = path.resolve(a.slice(15));
    else if (a === '--g09-report' && argv[i + 1]) opts.g09Report = path.resolve(argv[++i]);
    else if (a.startsWith('--g09-report=')) opts.g09Report = path.resolve(a.slice(13));
    else if (a === '--bench-report' && argv[i + 1]) opts.benchReport = path.resolve(argv[++i]);
    else if (a.startsWith('--bench-report=')) opts.benchReport = path.resolve(a.slice(15));
    else if (a === '--skip-bench') opts.skipBench = true;
    else if (a === '--skip-netlog') opts.skipNetLog = true;
    else if (a === '--settle-sec' && argv[i + 1]) opts.settleSec = Math.max(5, Number(argv[++i]) || 30);
    else if (a === '--sample-sec' && argv[i + 1]) opts.sampleSec = Math.max(10, Number(argv[++i]) || 60);
  }
  return opts;
}

const CLI = parseCli(process.argv.slice(2));
const APP_ROOT = CLI.appRoot;
const TEST_ROOT = CLI.testRoot;
const DATA_DIR = path.join(TEST_ROOT, 'data');
const APP_DATA_DIR = path.join(TEST_ROOT, 'app-data');
const CONFIG_DIR = path.join(TEST_ROOT, 'config');
const LOCK_FILE = path.join(DATA_DIR, 'monitor', 'runtime.lock');
const PREFS_FILE = path.join(DATA_DIR, 'monitor', 'prefs.json');
const WAL_FILE = path.join(DATA_DIR, 'monitor', 'monitor-cache.sqlite-wal');
const EVIDENCE_DIR = CLI.evidenceDir || path.join(TEST_ROOT, 'evidence');
const SHOTS_DIR = path.join(EVIDENCE_DIR, 'screenshots');
const HELPER_EXE = path.join(TEST_ROOT, 'g10-win32-helper.exe');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanAndSeed({ wipePrefs = true } = {}) {
  if (wipePrefs && fs.existsSync(TEST_ROOT)) {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(DATA_DIR, 'monitor'), { recursive: true });
  fs.mkdirSync(path.join(APP_DATA_DIR, 'brain', 'conv-g10-main', '.system_generated', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(APP_DATA_DIR, 'annotations'), { recursive: true });
  fs.mkdirSync(path.join(CONFIG_DIR, 'hooks'), { recursive: true });
  fs.mkdirSync(SHOTS_DIR, { recursive: true });

  const now = Date.now();
  fs.writeFileSync(
    path.join(APP_DATA_DIR, 'brain', 'conv-g10-main', '.system_generated', 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        status: 'DONE',
        created_at: new Date(now - 30_000).toISOString(),
        model: 'gemini-helium-high',
        usage: { input_tokens: 42000, cache_read_tokens: 0, output_tokens: 900 },
        duration_ms: 2800,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        status: 'DONE',
        created_at: new Date(now - 5_000).toISOString(),
        model: 'gemini-helium-high',
        usage: { input_tokens: 12000, cache_read_tokens: 185000, output_tokens: 1100 },
        duration_ms: 3100,
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(APP_DATA_DIR, 'annotations', 'conv-g10-main.pbtxt'),
    `title: "G-10 Native WebView2 Test"\nlast_user_view_time {\n  seconds: ${Math.floor(now / 1000)}\n  nanos: 0\n}\n`,
    'utf8'
  );
}

function findCsc() {
  const winDir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const cands = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return cands.find((p) => fs.existsSync(p)) || null;
}

function compileWin32Helper() {
  const csc = findCsc();
  if (!csc) throw new Error('csc.exe not found');
  const csPath = path.join(TEST_ROOT, 'g10-win32-helper.cs');
  const code = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class G10Helper {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Auto)] static extern int GetClassName(IntPtr h, StringBuilder sb, int maxCount);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);

  const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint WM_CLOSE = 0x0010;

  static bool IsExcludedAuxClass(string clsName) {
    if (string.IsNullOrEmpty(clsName)) return true;
    if (clsName.IndexOf("tooltips", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    if (clsName.IndexOf("sysshadow", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    if (clsName.IndexOf("combobox", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    return false;
  }

  static bool IsWinFormsAppClass(string clsName) {
    if (IsExcludedAuxClass(clsName)) return false;
    return clsName.StartsWith("WindowsForms10.Window.", StringComparison.Ordinal);
  }

  static double SafeDpiScale(IntPtr h) {
    uint dpi = 0;
    try { dpi = GetDpiForWindow(h); } catch {}
    if (dpi < 72 || dpi > 480) dpi = 96;
    return dpi / 96.0;
  }

  static IntPtr FindPrimaryHwnd(uint targetPid, out int visibleCount) {
    IntPtr best = IntPtr.Zero;
    int bestArea = -1;
    int count = 0;
    EnumWindows((h, lp) => {
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      if (pid != targetPid || !IsWindowVisible(h)) return true;
      var cls = new StringBuilder(128);
      GetClassName(h, cls, cls.Capacity);
      string clsName = cls.ToString();
      if (!IsWinFormsAppClass(clsName)) return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left;
      int hgt = r.Bottom - r.Top;
      double scale = SafeDpiScale(h);
      int minW = Math.Max(16, (int)Math.Round(20.0 * scale));
      int minH = Math.Max(16, (int)Math.Round(24.0 * scale)); // Always below 40px logical MiniBar at every DPI (100%-200%)
      if (w < minW || hgt < minH) return true;
      count++;
      int area = w * hgt;
      if (area > bestArea) {
        bestArea = area;
        best = h;
      }
      return true;
    }, IntPtr.Zero);
    visibleCount = count;
    return best;
  }

  static void PreciseSleepMs(double ms) {
    var sw = Stopwatch.StartNew();
    if (ms > 18) Thread.Sleep((int)(ms - 14));
    while (sw.Elapsed.TotalMilliseconds < ms) {
      Thread.SpinWait(50);
    }
  }

  static string EscapeJson(string s) {
    if (s == null) return "";
    return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"");
  }

  static void EmitWindowJson(uint pid) {
    int vc;
    IntPtr h = FindPrimaryHwnd(pid, out vc);
    if (h == IntPtr.Zero) {
      Console.WriteLine("{\\"hwnd\\":0,\\"visibleHwnds\\":" + vc + "}");
      return;
    }
    var cls = new StringBuilder(128);
    GetClassName(h, cls, cls.Capacity);
    string clsName = cls.ToString();
    int ex = GetWindowLong(h, -20);
    bool topMost = (ex & 0x00000008) != 0;
    bool layered = (ex & 0x00080000) != 0;
    uint dpi = GetDpiForWindow(h);
    if (dpi < 72 || dpi > 480) dpi = 96;
    double scale = dpi / 96.0;
    RECT r;
    GetWindowRect(h, out r);
    int w = r.Right - r.Left;
    int hgt = r.Bottom - r.Top;
    double logW = Math.Round(w / scale, 1);
    double logH = Math.Round(hgt / scale, 1);
    Console.WriteLine(string.Format(
      CultureInfo.InvariantCulture,
      "{{\\"hwnd\\":{0},\\"className\\":\\"{1}\\",\\"visibleHwnds\\":{2},\\"visible\\":true,\\"exStyleHex\\":\\"0x{3:X8}\\",\\"topMost\\":{4},\\"layered\\":{5},\\"dpi\\":{6},\\"dpiScale\\":{7:0.##},\\"rect\\":{{\\"left\\":{8},\\"top\\":{9},\\"right\\":{10},\\"bottom\\":{11},\\"width\\":{12},\\"height\\":{13}}},\\"logicalSize\\":{{\\"width\\":{14:0.0},\\"height\\":{15:0.0}}}}}",
      h.ToInt64(), EscapeJson(clsName), vc, ex, topMost ? "true" : "false", layered ? "true" : "false",
      dpi, scale, r.Left, r.Top, r.Right, r.Bottom, w, hgt, logW, logH
    ));
  }

  static void ClickAt(int x, int y, int holdMs) {
    SetCursorPos(x, y);
    PreciseSleepMs(12);
    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    if (holdMs > 0) PreciseSleepMs(holdMs);
    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
  }

  static void RightClickAt(int x, int y) {
    SetCursorPos(x, y);
    PreciseSleepMs(12);
    mouse_event(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, UIntPtr.Zero);
    PreciseSleepMs(15);
    mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, UIntPtr.Zero);
  }

  static void DragSmooth(int x1, int y1, int x2, int y2, int steps, int stepMs) {
    SetCursorPos(x1, y1);
    PreciseSleepMs(45);
    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    PreciseSleepMs(55);
    // Cross the 4px drag threshold first and pause briefly for async WM_NCLBUTTONDOWN handoff
    int nudgeDx = Math.Sign(x2 - x1) * Math.Min(10, Math.Abs(x2 - x1));
    int nudgeDy = Math.Sign(y2 - y1) * Math.Min(10, Math.Abs(y2 - y1));
    if (nudgeDx != 0 || nudgeDy != 0) {
      SetCursorPos(x1 + nudgeDx, y1 + nudgeDy);
      PreciseSleepMs(120);
    }
    int sx = x1 + nudgeDx;
    int sy = y1 + nudgeDy;
    for (int i = 1; i <= steps; i++) {
      int cx = sx + (int)Math.Round((x2 - sx) * (i / (double)steps));
      int cy = sy + (int)Math.Round((y2 - sy) * (i / (double)steps));
      SetCursorPos(cx, cy);
      PreciseSleepMs(stepMs);
    }
    PreciseSleepMs(60);
    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    PreciseSleepMs(90);
  }

  [STAThread]
  static int Main(string[] args) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    if (args.Length == 0) return 1;
    string cmd = args[0];

    if (cmd == "info") {
      uint pid = uint.Parse(args[1]);
      EmitWindowJson(pid);
      return 0;
    }
    if (cmd == "capture") {
      uint pid = uint.Parse(args[1]);
      string outPath = args[2];
      string mode = args.Length > 3 ? args[3] : "print";
      int vc;
      IntPtr h = FindPrimaryHwnd(pid, out vc);
      if (h == IntPtr.Zero) { Console.WriteLine("{\\"captured\\":false,\\"reason\\":\\"no_hwnd\\"}"); return 0; }
      RECT r;
      GetWindowRect(h, out r);
      int w = r.Right - r.Left, hgt = r.Bottom - r.Top;
      if (w <= 0 || hgt <= 0) { Console.WriteLine("{\\"captured\\":false,\\"reason\\":\\"empty_rect\\"}"); return 0; }
      bool ok = false;
      using (var bmp = new Bitmap(w, hgt, PixelFormat.Format32bppArgb)) {
        using (var g = Graphics.FromImage(bmp)) {
          if (mode == "screen") {
            g.CopyFromScreen(r.Left, r.Top, 0, 0, new Size(w, hgt), CopyPixelOperation.SourceCopy);
            ok = true;
          } else {
            IntPtr hdc = g.GetHdc();
            ok = PrintWindow(h, hdc, 2);
            g.ReleaseHdc(hdc);
            if (!ok) {
              g.CopyFromScreen(r.Left, r.Top, 0, 0, new Size(w, hgt), CopyPixelOperation.SourceCopy);
              ok = true;
              mode = "screen_fallback";
            }
          }
        }
        if (ok) bmp.Save(outPath, ImageFormat.Png);
      }
      Console.WriteLine(string.Format("{{\\"captured\\":{0},\\"method\\":\\"{1}\\",\\"width\\":{2},\\"height\\":{3}}}", ok ? "true" : "false", mode, w, hgt));
      return 0;
    }
    if (cmd == "focus") {
      uint pid = uint.Parse(args[1]);
      int vc;
      IntPtr h = FindPrimaryHwnd(pid, out vc);
      if (h != IntPtr.Zero) SetForegroundWindow(h);
      Console.WriteLine(h != IntPtr.Zero ? "ok" : "none");
      return 0;
    }
    if (cmd == "close") {
      uint pid = uint.Parse(args[1]);
      int vc;
      IntPtr h = FindPrimaryHwnd(pid, out vc);
      if (h != IntPtr.Zero) {
        PostMessage(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        Console.WriteLine("posted:" + h.ToInt64());
      } else {
        Console.WriteLine("no-hwnd");
      }
      return 0;
    }
    if (cmd == "click") {
      int x = int.Parse(args[1]), y = int.Parse(args[2]);
      int hold = args.Length > 3 ? int.Parse(args[3]) : 15;
      ClickAt(x, y, hold);
      Console.WriteLine("ok");
      return 0;
    }
    if (cmd == "rclick") {
      RightClickAt(int.Parse(args[1]), int.Parse(args[2]));
      Console.WriteLine("ok");
      return 0;
    }
    if (cmd == "drag") {
      int x1 = int.Parse(args[1]), y1 = int.Parse(args[2]), x2 = int.Parse(args[3]), y2 = int.Parse(args[4]);
      int steps = args.Length > 5 ? int.Parse(args[5]) : 16;
      int stepMs = args.Length > 6 ? int.Parse(args[6]) : 16;
      DragSmooth(x1, y1, x2, y2, steps, stepMs);
      Console.WriteLine("ok");
      return 0;
    }
    if (cmd == "hit") {
      uint pid = uint.Parse(args[1]);
      int x = int.Parse(args[2]), y = int.Parse(args[3]);
      int vc;
      IntPtr target = FindPrimaryHwnd(pid, out vc);
      IntPtr got = WindowFromPoint(new POINT { X = x, Y = y });
      uint gotPid = 0;
      GetWindowThreadProcessId(got, out gotPid);
      Console.WriteLine(string.Format(
        "{{\\"targetHwnd\\":{0},\\"hitHwnd\\":{1},\\"hitPid\\":{2},\\"matchesTarget\\":{3}}}",
        target.ToInt64(), got.ToInt64(), gotPid, (got == target && target != IntPtr.Zero) ? "true" : "false"
      ));
      return 0;
    }
    if (cmd == "orb-dblclick") {
      uint pid = uint.Parse(args[1]);
      int x = int.Parse(args[2]), y = int.Parse(args[3]), gapMs = int.Parse(args[4]);
      int watchMs = args.Length > 5 ? int.Parse(args[5]) : 750;
      var heights = new List<int>();
      var sw = Stopwatch.StartNew();
      ClickAt(x, y, 0);
      // Sample during gap before second click
      double nextSample = 20;
      while (sw.Elapsed.TotalMilliseconds < gapMs) {
        if (sw.Elapsed.TotalMilliseconds >= nextSample) {
          int vc0;
          IntPtr h0 = FindPrimaryHwnd(pid, out vc0);
          if (h0 != IntPtr.Zero) { RECT r0; GetWindowRect(h0, out r0); heights.Add(r0.Bottom - r0.Top); }
          nextSample += 25;
        }
        Thread.Sleep(5);
      }
      double actualGapMs = sw.Elapsed.TotalMilliseconds;
      ClickAt(x, y, 0);
      var watchSw = Stopwatch.StartNew();
      int minibarFlashCount = 0;
      int finalH = 0;
      while (watchSw.Elapsed.TotalMilliseconds < watchMs) {
        int vc;
        IntPtr h = FindPrimaryHwnd(pid, out vc);
        if (h != IntPtr.Zero) {
          RECT r; GetWindowRect(h, out r);
          int hgt = r.Bottom - r.Top;
          int exW = GetWindowLong(h, -20);
          bool isLayered = (exW & 0x00080000) != 0;
          double logH = hgt / SafeDpiScale(h);
          heights.Add(hgt);
          finalH = hgt;
          // DPI-aware logical MiniBar band: 28..54 logical px (nominal 40 logical px) and non-layered
          if (!isLayered && logH >= 28.0 && logH <= 54.0) minibarFlashCount++;
        }
        Thread.Sleep(20);
      }
      Console.WriteLine(string.Format(
        CultureInfo.InvariantCulture,
        "{{\\"requestedGapMs\\":{0},\\"actualGapMs\\":{1:0.0},\\"minibarFlashSamples\\":{2},\\"finalHeight\\":{3},\\"sampleCount\\":{4},\\"heights\\":[{5}]}}",
        gapMs, actualGapMs, minibarFlashCount, finalH, heights.Count, string.Join(",", heights)
      ));
      return 0;
    }
    if (cmd == "orb-singleclick") {
      uint pid = uint.Parse(args[1]);
      int x = int.Parse(args[2]), y = int.Parse(args[3]);
      var sw = Stopwatch.StartNew();
      ClickAt(x, y, 0);
      int hAt150 = -1, hAt200 = -1, hFinal = -1;
      while (sw.Elapsed.TotalMilliseconds < 650) {
        int vc;
        IntPtr h = FindPrimaryHwnd(pid, out vc);
        int hgt = -1;
        if (h != IntPtr.Zero) { RECT r; GetWindowRect(h, out r); hgt = r.Bottom - r.Top; }
        double t = sw.Elapsed.TotalMilliseconds;
        if (hAt150 < 0 && t >= 150) hAt150 = hgt;
        if (hAt200 < 0 && t >= 200) hAt200 = hgt;
        hFinal = hgt;
        Thread.Sleep(15);
      }
      Console.WriteLine(string.Format(
        "{{\\"heightAt150ms\\":{0},\\"heightAt200ms\\":{1},\\"finalHeight\\":{2}}}",
        hAt150, hAt200, hFinal
      ));
      return 0;
    }
    return 1;
  }
}
`;
  fs.writeFileSync(csPath, code, 'utf8');
  execFileSync(
    csc,
    ['/target:exe', '/optimize+', '/nologo', `/out:${HELPER_EXE}`, '/r:System.Drawing.dll', csPath],
    { windowsHide: true, timeout: 15_000 }
  );
}

function hlp(...args) {
  return execFileSync(HELPER_EXE, args.map(String), {
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  }).trim();
}

function hlpJson(...args) {
  return JSON.parse(hlp(...args));
}

function runPs(script) {
  return execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  }).trim();
}

function inspectProcessTree(rootNodePid, hostPid) {
  const ps = `
$allProcs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine
$procMap = @{}
foreach ($p in $allProcs) { $procMap[[int]$p.ProcessId] = $p }
$treeIds = New-Object System.Collections.Generic.HashSet[int]
[void]$treeIds.Add(${rootNodePid})
[void]$treeIds.Add(${hostPid})
$changed = $true
while ($changed) {
  $changed = $false
  foreach ($p in $allProcs) {
    if ($treeIds.Contains([int]$p.ParentProcessId) -and -not $treeIds.Contains([int]$p.ProcessId)) {
      [void]$treeIds.Add([int]$p.ProcessId)
      $changed = $true
    }
  }
}
$rows = @()
$extConns = @()
$extDetails = @()
$backendExtConns = @()
$loopConns = @()
foreach ($tid in $treeIds) {
  $gp = Get-Process -Id $tid -ErrorAction SilentlyContinue
  $cim = $procMap[$tid]
  if ($gp) {
    $parentPid = if ($cim) { [int]$cim.ParentProcessId } else { -1 }
    $cmdLine = if ($cim -and $cim.CommandLine) { [string]$cim.CommandLine } else { "" }
    $rows += @{
      pid = $tid
      parentPid = $parentPid
      name = $gp.ProcessName
      commandLine = $cmdLine
      wsMB = [math]::Round($gp.WorkingSet64 / 1MB, 1)
      privMB = [math]::Round($gp.PrivateMemorySize64 / 1MB, 1)
      cpuSec = [math]::Round($gp.CPU, 3)
    }
    $cs = Get-NetTCPConnection -OwningProcess $tid -ErrorAction SilentlyContinue
    foreach ($c in $cs) {
      if ($c.RemoteAddress -in @('0.0.0.0','::','127.0.0.1','::1','') -or $c.State -eq 'Listen') {
        if ($c.LocalAddress -in @('127.0.0.1','::1')) {
          $loopConns += "$($gp.ProcessName):$($c.LocalAddress):$($c.LocalPort)($($c.State))"
        }
      } else {
        $entry = "$($gp.ProcessName)($tid)->$($c.RemoteAddress):$($c.RemotePort)($($c.State))"
        $extConns += $entry
        $extDetails += @{
          pid = $tid
          parentPid = $parentPid
          parentIsHost = ($parentPid -eq ${hostPid})
          name = $gp.ProcessName
          commandLine = $cmdLine
          remoteAddress = [string]$c.RemoteAddress
          remotePort = [int]$c.RemotePort
          state = [string]$c.State
          raw = $entry
        }
        if ($tid -eq ${rootNodePid} -or $tid -eq ${hostPid}) { $backendExtConns += $entry }
      }
    }
  }
}
$screens = @()
Add-Type -AssemblyName System.Windows.Forms
foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
  $screens += @{ device = $s.DeviceName; primary = $s.Primary; width = $s.Bounds.Width; height = $s.Bounds.Height; workW = $s.WorkingArea.Width; workH = $s.WorkingArea.Height }
}
$tsf = $null
try {
  $tsfObj = Get-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Accessibility" -Name TextScaleFactor -ErrorAction Stop
  $tsf = [int]$tsfObj.TextScaleFactor
} catch {}
@{
  processCount = $rows.Count
  processes = $rows
  totalWorkingSetMB = [math]::Round(($rows | Measure-Object -Property wsMB -Sum).Sum, 1)
  totalPrivateMB = [math]::Round(($rows | Measure-Object -Property privMB -Sum).Sum, 1)
  loopbackSockets = $loopConns
  externalSockets = $extConns
  externalSocketDetails = $extDetails
  backendExternalSockets = $backendExtConns
  screenCount = $screens.Count
  screens = $screens
  textScaleFactor = $tsf
} | ConvertTo-Json -Depth 6 -Compress
`;
  const raw = JSON.parse(runPs(ps));
  const procList = Array.isArray(raw.processes) ? raw.processes : raw.processes ? [raw.processes] : [];
  const enrichedProcs = procList.map((p) => {
    const parsed = parseChromiumCommandLineType(p.commandLine);
    const role = classifyProcessRole({
      pid: p.pid,
      parentPid: p.parentPid,
      name: p.name,
      commandLine: p.commandLine,
      rootNodePid,
      hostPid,
    });
    return {
      pid: p.pid,
      parentPid: p.parentPid,
      name: p.name,
      role,
      commandLineType: parsed.type,
      utilitySubType: parsed.utilitySubType,
      hasEmbeddedFlag: parsed.hasEmbeddedFlag,
      wsMB: p.wsMB,
      privMB: p.privMB,
      cpuSec: p.cpuSec,
      // Keep full commandLine for browser main / offline flag verification without dumping huge renderer strings
      commandLine: role === 'webview2_browser_main' || role === 'webview2_network_service' ? p.commandLine : undefined,
    };
  });
  const extDetailList = Array.isArray(raw.externalSocketDetails)
    ? raw.externalSocketDetails
    : raw.externalSocketDetails
      ? [raw.externalSocketDetails]
      : [];
  const enrichedExt = extDetailList.map((d) => {
    const parsed = parseChromiumCommandLineType(d.commandLine);
    const role = classifyProcessRole({
      pid: d.pid,
      parentPid: d.parentPid,
      name: d.name,
      commandLine: d.commandLine,
      rootNodePid,
      hostPid,
    });
    return {
      pid: d.pid,
      parentPid: d.parentPid,
      parentIsHost: Boolean(d.parentIsHost),
      name: d.name,
      role,
      commandLineType: parsed.type,
      utilitySubType: parsed.utilitySubType,
      hasEmbeddedFlag: parsed.hasEmbeddedFlag,
      remoteAddress: d.remoteAddress,
      remotePort: d.remotePort,
      state: d.state,
      raw: d.raw,
    };
  });
  return {
    processCount: raw.processCount,
    processes: enrichedProcs,
    totalWorkingSetMB: raw.totalWorkingSetMB,
    totalPrivateMB: raw.totalPrivateMB,
    loopbackSockets: Array.isArray(raw.loopbackSockets) ? raw.loopbackSockets : raw.loopbackSockets ? [raw.loopbackSockets] : [],
    externalSockets: Array.isArray(raw.externalSockets) ? raw.externalSockets : raw.externalSockets ? [raw.externalSockets] : [],
    externalSocketDetails: enrichedExt,
    backendExternalSockets: Array.isArray(raw.backendExternalSockets) ? raw.backendExternalSockets : raw.backendExternalSockets ? [raw.backendExternalSockets] : [],
    screenCount: raw.screenCount,
    screens: Array.isArray(raw.screens) ? raw.screens : raw.screens ? [raw.screens] : [],
    textScaleFactor: raw.textScaleFactor,
  };
}

function aggregateByCategory(processes) {
  const cats = { node: { wsMB: 0, privMB: 0, cpuSec: 0, count: 0 }, host: { wsMB: 0, privMB: 0, cpuSec: 0, count: 0 }, webview2: { wsMB: 0, privMB: 0, cpuSec: 0, count: 0 }, conhost: { wsMB: 0, privMB: 0, cpuSec: 0, count: 0 }, other: { wsMB: 0, privMB: 0, cpuSec: 0, count: 0 } };
  for (const p of processes || []) {
    const n = String(p.name || '').toLowerCase();
    let k = 'other';
    if (n === 'node') k = 'node';
    else if (n.startsWith('floating-host')) k = 'host';
    else if (n.includes('msedgewebview2')) k = 'webview2';
    else if (n === 'conhost') k = 'conhost';
    cats[k].wsMB += Number(p.wsMB || 0);
    cats[k].privMB += Number(p.privMB || 0);
    cats[k].cpuSec += Number(p.cpuSec || 0);
    cats[k].count += 1;
  }
  for (const k of Object.keys(cats)) {
    cats[k].wsMB = Number(cats[k].wsMB.toFixed(1));
    cats[k].privMB = Number(cats[k].privMB.toFixed(1));
    cats[k].cpuSec = Number(cats[k].cpuSec.toFixed(3));
  }
  return cats;
}

function waitForLockWithHost(timeoutMs = 25_000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fs.existsSync(LOCK_FILE)) {
        try {
          const data = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
          if (data && data.pid && data.hostPid && data.focusEventName) {
            resolve({ lock: data, readyMs: Date.now() - start });
            return;
          }
        } catch {
          /* wait for full write */
        }
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for runtime.lock with hostPid (${timeoutMs}ms)`));
        return;
      }
      setTimeout(tick, 120);
    };
    tick();
  });
}

function spawnMonitor(mode = 'console', extraEnv = null) {
  return spawn(
    process.execPath,
    [
      '--no-warnings',
      path.join(APP_ROOT, 'bin', 'hub-monitor.mjs'),
      `--mode=${mode}`,
      '--data-dir', DATA_DIR,
      '--app-data-dir', APP_DATA_DIR,
      '--config-dir', CONFIG_DIR,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    }
  );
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

async function waitProcessExit(pid, timeoutMs = 10_000) {
  const start = Date.now();
  while (isPidAlive(pid) && Date.now() - start < timeoutMs) {
    await sleep(120);
  }
  return !isPidAlive(pid);
}

function countLingeringTree(pids) {
  const valid = [...new Set(pids.filter((x) => Number.isInteger(x) && x > 0))];
  if (!valid.length) return 0;
  return Number(runPs(`$alive = 0; @(${valid.join(',')}) | ForEach-Object { if (Get-Process -Id $_ -ErrorAction SilentlyContinue) { $alive++ } }; $alive`) || 0);
}

async function gracefulCloseAndVerify(lock, treePids) {
  const closeMsg = hlp('close', lock.hostPid);
  const nodeExited = await waitProcessExit(lock.pid, 10_000);
  const hostExited = await waitProcessExit(lock.hostPid, 10_000);
  await sleep(900);
  const lingeringCount = countLingeringTree(treePids);
  const lockReleased = !fs.existsSync(LOCK_FILE);
  const walRemaining = fs.existsSync(WAL_FILE);
  const exitedCleanly = nodeExited && hostExited && lingeringCount === 0 && lockReleased && !walRemaining;

  // Track forced cleanup strictly SEPARATELY (never counts as exitedCleanly)
  let forcedCleanupUsed = false;
  const forcedPids = [];
  if (!exitedCleanly) {
    for (const pid of [...new Set([lock.pid, lock.hostPid, ...treePids])]) {
      if (isPidAlive(pid)) {
        forcedCleanupUsed = true;
        forcedPids.push(pid);
        try { process.kill(pid); } catch {}
      }
    }
    await sleep(500);
  }
  return { closeMsg, nodeExited, hostExited, lingeringCount, lockReleased, walRemaining, exitedCleanly, forcedCleanupUsed, forcedPids };
}

function runSecondInstanceWake() {
  return new Promise((resolve) => {
    const child = spawnMonitor('console');
    let out = '';
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.once('exit', (code) => {
      try {
        resolve({ code, result: JSON.parse(out.trim().split(/\r?\n/).pop() || '{}') });
      } catch {
        resolve({ code, raw: out.trim() });
      }
    });
  });
}

function buttonCenter(rect, dpiScale, rightOffsetLogical, topOffsetLogical = 19) {
  return {
    x: Math.round(rect.right - rightOffsetLogical * dpiScale),
    y: Math.round(rect.top + topOffsetLogical * dpiScale),
  };
}

function readPrefs() {
  try {
    return JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function runIdleBenchmarkMode(mode, settleSec, sampleSec) {
  const proc = spawnMonitor(mode);
  const { lock, readyMs } = await waitForLockWithHost(25_000);
  await sleep(settleSec * 1000);

  const startedAt = new Date().toISOString();
  const samples = [];
  const intervalMs = 10_000;
  const numIntervals = Math.max(1, Math.round(sampleSec / 10));

  for (let i = 0; i <= numIntervals; i++) {
    if (i > 0) await sleep(intervalMs);
    const tree = inspectProcessTree(lock.pid, lock.hostPid);
    const byCat = aggregateByCategory(tree.processes);
    samples.push({
      tSec: i * 10,
      capturedAt: new Date().toISOString(),
      processCount: tree.processCount,
      totalWorkingSetMB: tree.totalWorkingSetMB,
      totalPrivateMB: tree.totalPrivateMB,
      byCategory: byCat,
      externalSockets: tree.externalSockets,
      externalSocketDetails: tree.externalSocketDetails,
      loopbackSocketCount: tree.loopbackSockets.length,
    });
  }
  const endedAt = new Date().toISOString();
  const first = samples[0];
  const last = samples[samples.length - 1];
  const actualDurationSec = Math.max(1, (new Date(endedAt) - new Date(startedAt)) / 1000);

  const cpuDelta = (cat) => Number(((last.byCategory[cat].cpuSec || 0) - (first.byCategory[cat].cpuSec || 0)).toFixed(3));
  const avgField = (cat, field) => Number((samples.reduce((a, s) => a + s.byCategory[cat][field], 0) / samples.length).toFixed(1));
  const maxField = (cat, field) => Number(Math.max(...samples.map((s) => s.byCategory[cat][field])).toFixed(1));
  const allExt = [...new Set(samples.flatMap((s) => s.externalSockets))];
  const allExtDetails = [];
  const seenExtKey = new Set();
  for (const s of samples) {
    for (const d of s.externalSocketDetails || []) {
      const k = `${d.pid}|${d.remoteAddress}|${d.remotePort}|${d.state}`;
      if (!seenExtKey.has(k)) {
        seenExtKey.add(k);
        allExtDetails.push(d);
      }
    }
  }

  const finalTree = inspectProcessTree(lock.pid, lock.hostPid);
  const close = await gracefulCloseAndVerify(lock, finalTree.processes.map((p) => p.pid));

  const totalCpuDeltaSec = Number((
    cpuDelta('node') + cpuDelta('host') + cpuDelta('webview2') + cpuDelta('conhost') + cpuDelta('other')
  ).toFixed(3));

  return {
    mode,
    readyMs,
    settleSec,
    sampleDurationSec: Number(actualDurationSec.toFixed(1)),
    sampleIntervalSec: 10,
    sampleCount: samples.length,
    startedAt,
    endedAt,
    units: { memory: 'MB', cpu: 'seconds_total_and_pct_of_one_core' },
    summary: {
      totalWorkingSetAvgMB: Number((samples.reduce((a, s) => a + s.totalWorkingSetMB, 0) / samples.length).toFixed(1)),
      totalWorkingSetMaxMB: Number(Math.max(...samples.map((s) => s.totalWorkingSetMB)).toFixed(1)),
      totalPrivateAvgMB: Number((samples.reduce((a, s) => a + s.totalPrivateMB, 0) / samples.length).toFixed(1)),
      totalPrivateMaxMB: Number(Math.max(...samples.map((s) => s.totalPrivateMB)).toFixed(1)),
      totalCpuDeltaSec,
      totalCpuAvgPctOneCore: Number(((totalCpuDeltaSec / actualDurationSec) * 100).toFixed(2)),
      byCategory: {
        node: { wsAvgMB: avgField('node', 'wsMB'), wsMaxMB: maxField('node', 'wsMB'), privAvgMB: avgField('node', 'privMB'), cpuDeltaSec: cpuDelta('node') },
        host: { wsAvgMB: avgField('host', 'wsMB'), wsMaxMB: maxField('host', 'wsMB'), privAvgMB: avgField('host', 'privMB'), cpuDeltaSec: cpuDelta('host') },
        webview2: { wsAvgMB: avgField('webview2', 'wsMB'), wsMaxMB: maxField('webview2', 'wsMB'), privAvgMB: avgField('webview2', 'privMB'), cpuDeltaSec: cpuDelta('webview2') },
        conhost: { wsAvgMB: avgField('conhost', 'wsMB'), wsMaxMB: maxField('conhost', 'wsMB'), privAvgMB: avgField('conhost', 'privMB'), cpuDeltaSec: cpuDelta('conhost') },
      },
      externalSocketsObserved: allExt,
      externalSocketDetails: allExtDetails,
    },
    closeCleanup: close,
    samples,
  };
}

async function run() {
  cleanAndSeed({ wipePrefs: true });
  compileWin32Helper();

  const report = {
    startedAt: new Date().toISOString(),
    appRoot: APP_ROOT,
    testRoot: TEST_ROOT,
    policyStandard: 'P1-02_OPTION_A_APP_OFFLINE',
    hardware: null,
    consoleCycle: null,
    singleInstanceWake: null,
    topMostToggle: null,
    titleBarDrag: null,
    eightEdgeResize: null,
    minSizeClamp: null,
    roundTripAndMiniBar: null,
    orbHitTest: null,
    orbInteractions: null,
    positionMemoryRestore: null,
    netLogProbe: null,
    pageOfflineEvidence: null,
    allModeExternalSockets: [],
    idleBenchmark: null,
    unverified: [],
  };

  const trackExt = (modeLabel, extDetails) => {
    for (const s of extDetails || []) {
      report.allModeExternalSockets.push({ mode: modeLabel, ...s });
    }
  };

  // Wait briefly for primary HWND to appear after runtime.lock is written
  async function waitForHwnd(hostPid, timeoutMs = 6000) {
    const t0 = Date.now();
    let info = hlpJson('info', hostPid);
    while ((!info || !info.hwnd || !info.rect) && Date.now() - t0 < timeoutMs) {
      await sleep(150);
      info = hlpJson('info', hostPid);
    }
    return info;
  }

  const logStep = (msg) => {
    try { process.stderr.write(`[g10] ${new Date().toISOString().slice(11, 23)} ${msg}\n`); } catch {}
  };

  logStep('Cycle 1: Console cold start');
  const proc1 = spawnMonitor('console');
  let stderr1 = '';
  proc1.stderr.on('data', (c) => { stderr1 += c.toString('utf8'); });
  const { lock: lock1, readyMs: coldStartMs } = await waitForLockWithHost(25_000);
  await sleep(4500);

  const win1 = await waitForHwnd(lock1.hostPid);
  const tree1 = inspectProcessTree(lock1.pid, lock1.hostPid);
  trackExt('console', tree1.externalSocketDetails);
  const cap1 = hlpJson('capture', lock1.hostPid, path.join(SHOTS_DIR, 'g10-01-console.png'), 'print');
  const dpiScale = win1.dpiScale || dpiScaleFromDpi(win1.dpi);

  report.hardware = {
    dpi: win1.dpi,
    dpiScale,
    textScaleFactor: tree1.textScaleFactor ?? null,
    screenCount: tree1.screenCount,
    screens: tree1.screens,
  };
  report.consoleCycle = {
    coldStartReadyMs: coldStartMs,
    focusEventName: lock1.focusEventName,
    hostPid: lock1.hostPid,
    nodePid: lock1.pid,
    win32: { ...win1, ...tree1, screenshotCaptured: cap1.captured },
    stderr: stderr1.trim() || null,
  };

  // Single-instance wake
  report.singleInstanceWake = await runSecondInstanceWake();
  await sleep(300);
  hlp('focus', lock1.hostPid);
  await sleep(250);

  // Note: Test TopMost toggle at the END of Console checks (re-pinning immediately with focus)
  // so another TopMost window (e.g., IDE) cannot cover the window during drag/resize/Orb tests.
  // Frameless titlebar drag & position delta
  logStep('Testing titlebar drag');
  hlp('focus', lock1.hostPid);
  await sleep(200);
  const beforeDrag = hlpJson('info', lock1.hostPid);
  const dragStart = { x: beforeDrag.rect.left + Math.round(140 * dpiScale), y: beforeDrag.rect.top + Math.round(20 * dpiScale) };
  const dragEnd = { x: dragStart.x - 180, y: dragStart.y + 90 };
  hlp('drag', dragStart.x, dragStart.y, dragEnd.x, dragEnd.y, 16, 16);
  await sleep(350);
  const afterDrag = hlpJson('info', lock1.hostPid);
  const dragDx = afterDrag.rect.left - beforeDrag.rect.left;
  const dragDy = afterDrag.rect.top - beforeDrag.rect.top;
  report.titleBarDrag = {
    before: beforeDrag.rect,
    after: afterDrag.rect,
    delta: { dx: dragDx, dy: dragDy },
    expected: { dx: -180, dy: 90 },
    ok: Math.abs(dragDx + 180) <= 28 && Math.abs(dragDy - 90) <= 28,
  };
  const savedConsoleRect = afterDrag.rect;

  // 8-edge resize tests (move outward 60px then verify expected axis delta)
  const edges = [
    { name: 'E', sx: (r) => r.right - 3, sy: (r) => Math.round((r.top + r.bottom) / 2), dx: 70, dy: 0, check: (b, a) => (a.right - b.right) >= 40 },
    { name: 'W', sx: (r) => r.left + 3, sy: (r) => Math.round((r.top + r.bottom) / 2), dx: -70, dy: 0, check: (b, a) => (b.left - a.left) >= 40 },
    { name: 'S', sx: (r) => Math.round((r.left + r.right) / 2), sy: (r) => r.bottom - 3, dx: 0, dy: 70, check: (b, a) => (a.bottom - b.bottom) >= 40 },
    { name: 'N', sx: (r) => Math.round((r.left + r.right) / 2), sy: (r) => r.top + 3, dx: 0, dy: -60, check: (b, a) => (b.top - a.top) >= 35 },
    { name: 'SE', sx: (r) => r.right - 5, sy: (r) => r.bottom - 5, dx: 60, dy: 60, check: (b, a) => (a.right - b.right) >= 35 && (a.bottom - b.bottom) >= 35 },
    { name: 'SW', sx: (r) => r.left + 5, sy: (r) => r.bottom - 5, dx: -60, dy: 60, check: (b, a) => (b.left - a.left) >= 35 && (a.bottom - b.bottom) >= 35 },
    { name: 'NE', sx: (r) => r.right - 5, sy: (r) => r.top + 5, dx: 60, dy: -50, check: (b, a) => (a.right - b.right) >= 35 && (b.top - a.top) >= 30 },
    { name: 'NW', sx: (r) => r.left + 5, sy: (r) => r.top + 5, dx: -60, dy: -50, check: (b, a) => (b.left - a.left) >= 35 && (b.top - a.top) >= 30 },
  ];
  const edgeResults = [];
  for (const e of edges) {
    // Keep window well inside working area before each edge test so screen clamping doesn't hide resize
    const b = hlpJson('info', lock1.hostPid);
    const x1 = e.sx(b.rect);
    const y1 = e.sy(b.rect);
    const x2 = Math.max(20, Math.min(2540, x1 + e.dx));
    const y2 = Math.max(20, Math.min(1500, y1 + e.dy));
    hlp('drag', x1, y1, x2, y2, 12, 14);
    await sleep(220);
    const a = hlpJson('info', lock1.hostPid);
    const passed = e.check(b.rect, a.rect);
    edgeResults.push({
      edge: e.name,
      before: b.rect,
      after: a.rect,
      dLeft: a.rect.left - b.rect.left,
      dTop: a.rect.top - b.rect.top,
      dRight: a.rect.right - b.rect.right,
      dBottom: a.rect.bottom - b.rect.bottom,
      ok: passed,
    });
    // Reverse drag to avoid overflowing screen across consecutive edges
    if (passed) {
      hlp('drag', e.sx(a.rect), e.sy(a.rect), e.sx(a.rect) - (x2 - x1), e.sy(a.rect) - (y2 - y1), 10, 12);
      await sleep(180);
    }
  }
  report.eightEdgeResize = {
    passedCount: edgeResults.filter((x) => x.ok).length,
    total: edgeResults.length,
    ok: edgeResults.every((x) => x.ok),
    edges: edgeResults,
  };

  // Minimum size clamp test (drag SE far inward)
  const beforeClamp = hlpJson('info', lock1.hostPid);
  hlp('drag', beforeClamp.rect.right - 5, beforeClamp.rect.bottom - 5, beforeClamp.rect.left + 150, beforeClamp.rect.top + 150, 14, 14);
  await sleep(280);
  const afterClamp = hlpJson('info', lock1.hostPid);
  const expectedMinW = Math.round(360 * dpiScale);
  const expectedMinH = Math.round(460 * dpiScale);
  report.minSizeClamp = {
    expectedMinPx: { width: expectedMinW, height: expectedMinH },
    actualPx: { width: afterClamp.rect.width, height: afterClamp.rect.height },
    ok: afterClamp.rect.width >= expectedMinW - 2 && afterClamp.rect.height >= expectedMinH - 2 &&
        afterClamp.rect.width <= expectedMinW + 16 && afterClamp.rect.height <= expectedMinH + 16,
  };

  // Console -> MiniBar (click winMinBtn, verified right offset 146 logical px)
  logStep('Testing Console -> MiniBar & 420-744px resize');
  hlp('focus', lock1.hostPid);
  await sleep(180);
  const preMiniWin = hlpJson('info', lock1.hostPid);
  const miniBtnPt = buttonCenter(preMiniWin.rect, dpiScale, 146, 20);
  if (preMiniWin.rect.height >= expectedMinH - 10) {
    hlp('click', miniBtnPt.x, miniBtnPt.y);
    await sleep(550);
  }
  const miniWin1 = hlpJson('info', lock1.hostPid);
  const miniTree = inspectProcessTree(lock1.pid, lock1.hostPid);
  trackExt('minibar', miniTree.externalSocketDetails);

  // Resize MiniBar to ~744px logical (1116px @ 1.5x) via real E edge drag
  const target744Px = Math.round(744 * dpiScale);
  const target420Px = Math.round(420 * dpiScale);
  // Drag left side if not enough space on right
  const mbMoveRight = Math.min(target744Px - miniWin1.rect.width, 2540 - miniWin1.rect.right);
  if (miniWin1.rect.width < target744Px && mbMoveRight > 10) {
    hlp('drag', miniWin1.rect.right - 3, Math.round((miniWin1.rect.top + miniWin1.rect.bottom) / 2), miniWin1.rect.right - 3 + mbMoveRight, Math.round((miniWin1.rect.top + miniWin1.rect.bottom) / 2), 14, 14);
    await sleep(300);
  }
  const mbAfterRight = hlpJson('info', lock1.hostPid);
  if (mbAfterRight.rect.width < target744Px - 8) {
    const needLeft = target744Px - mbAfterRight.rect.width;
    hlp('drag', mbAfterRight.rect.left + 3, Math.round((mbAfterRight.rect.top + mbAfterRight.rect.bottom) / 2), Math.max(20, mbAfterRight.rect.left + 3 - needLeft), Math.round((mbAfterRight.rect.top + mbAfterRight.rect.bottom) / 2), 14, 14);
    await sleep(300);
  }
  const mini744 = hlpJson('info', lock1.hostPid);
  hlpJson('capture', lock1.hostPid, path.join(SHOTS_DIR, 'g10-02-minibar-744.png'), 'print');

  // Drag MiniBar to ~420px logical (630px @ 1.5x) via real E edge drag
  hlp('drag', mini744.rect.right - 3, Math.round((mini744.rect.top + mini744.rect.bottom) / 2), mini744.rect.left + target420Px - 3, Math.round((mini744.rect.top + mini744.rect.bottom) / 2), 14, 14);
  await sleep(300);
  const mini420 = hlpJson('info', lock1.hostPid);
  hlpJson('capture', lock1.hostPid, path.join(SHOTS_DIR, 'g10-03-minibar-420.png'), 'print');

  // Drag MiniBar titlebar to a distinct saved position
  const mbDragStart = { x: mini420.rect.left + Math.round(90 * dpiScale), y: Math.round((mini420.rect.top + mini420.rect.bottom) / 2) };
  hlp('drag', mbDragStart.x, mbDragStart.y, mbDragStart.x - 100, mbDragStart.y + 80, 12, 14);
  await sleep(350);
  const savedMiniBarRect = hlpJson('info', lock1.hostPid).rect;
  const beforeOrbBtn = hlpJson('info', lock1.hostPid);

  // MiniBar -> Orb (click winMinimizeBtn, verified right offset 106 logical px)
  const orbBtnPt = buttonCenter(beforeOrbBtn.rect, dpiScale, 106, 20);
  hlp('click', orbBtnPt.x, orbBtnPt.y);
  await sleep(750);
  const orbWin = hlpJson('info', lock1.hostPid);
  const orbTree = inspectProcessTree(lock1.pid, lock1.hostPid);
  trackExt('orb', orbTree.externalSocketDetails);
  const capOrb = hlpJson('capture', lock1.hostPid, path.join(SHOTS_DIR, 'g10-04-orb.png'), 'screen');

  report.roundTripAndMiniBar = {
    minibarInitial: miniWin1.rect,
    minibarInitialClass: miniWin1.className,
    minibar744: mini744.rect,
    minibar420: mini420.rect,
    savedMiniBarRect,
    minibarExternalSockets: miniTree.externalSockets,
    orbHwnd: orbWin.hwnd,
    orbClassName: orbWin.className,
    orbRect: orbWin.rect,
    orbLogicalSize: orbWin.logicalSize,
    orbLayered: orbWin.layered,
    orbTopMost: orbWin.topMost,
    orbVisibleHwnds: orbWin.visibleHwnds,
    orbScreenshotCaptured: capOrb.captured,
    orbExternalSockets: orbTree.externalSockets,
    ok:
      isMiniBarBand(miniWin1.rect.height, miniWin1.dpi, { layered: miniWin1.layered }) &&
      Math.abs(mini744.rect.width - target744Px) <= 24 &&
      Math.abs(mini420.rect.width - target420Px) <= 24 &&
      orbWin.layered === true &&
      orbWin.topMost === true &&
      !isToolTipClass(orbWin.className) &&
      isOrbBand(orbWin.rect.width, orbWin.rect.height, orbWin.dpi, { layered: orbWin.layered }) &&
      orbWin.visibleHwnds === 1,
  };

  // ==================== Orb Alpha Hit-Test (transparent corners vs solid disc) ====================
  const oR = orbWin.rect;
  const cx = Math.round((oR.left + oR.right) / 2);
  const cy = Math.round((oR.top + oR.bottom) / 2);
  const corners = [
    { name: 'topLeft', x: oR.left + 2, y: oR.top + 2 },
    { name: 'topRight', x: oR.right - 3, y: oR.top + 2 },
    { name: 'bottomLeft', x: oR.left + 2, y: oR.bottom - 3 },
    { name: 'bottomRight', x: oR.right - 3, y: oR.bottom - 3 },
  ].map((pt) => ({ ...pt, ...hlpJson('hit', lock1.hostPid, pt.x, pt.y) }));
  const centerHit = hlpJson('hit', lock1.hostPid, cx, cy);
  report.orbHitTest = {
    orbRect: oR,
    centerHit,
    corners,
    ok: centerHit.matchesTarget === true && corners.every((c) => c.matchesTarget === false),
  };

  // ==================== Native Orb Drag, Single-Click, Double-Click (160-220ms) & Slow Pair ====================
  // 1. Drag Orb (should move & NOT switch mode, verifying EXACT Orb HWND & className)
  hlp('drag', cx, cy, cx - 140, cy + 100, 14, 16);
  await sleep(400);
  const orbAfterDrag = hlpJson('info', lock1.hostPid);
  const orbDragOk =
    orbAfterDrag.hwnd === orbWin.hwnd &&
    !isToolTipClass(orbAfterDrag.className) &&
    Math.abs((orbAfterDrag.rect.left - oR.left) + 140) <= 18 &&
    Math.abs((orbAfterDrag.rect.top - oR.top) - 100) <= 18 &&
    orbAfterDrag.layered === true &&
    orbAfterDrag.rect.width === oR.width &&
    orbAfterDrag.rect.height === oR.height;
  const savedOrbRect = orbAfterDrag.rect;
  const ocx = Math.round((savedOrbRect.left + savedOrbRect.right) / 2);
  const ocy = Math.round((savedOrbRect.top + savedOrbRect.bottom) / 2);

  // 2. Single-click Orb -> waits >=240ms -> MiniBar (DPI-aware bands)
  const singleRes = hlpJson('orb-singleclick', lock1.hostPid, ocx, ocy);
  const singleOk =
    singleRes.heightAt150ms >= Math.round(52 * dpiScale) && // still Orb (~64 logical px)
    singleRes.heightAt200ms >= Math.round(52 * dpiScale) && // still Orb (~64 logical px)
    isMiniBarBand(singleRes.finalHeight, orbWin.dpi, { layered: false }); // MiniBar (~40 logical px)

  // Return MiniBar -> Orb
  let tmpWin = hlpJson('info', lock1.hostPid);
  let toOrbPt = buttonCenter(tmpWin.rect, dpiScale, 106, 20);
  hlp('click', toOrbPt.x, toOrbPt.y);
  await sleep(750);

  // 3. Double-click Orb across 160, 180, 200, 220ms -> Console directly, ZERO MiniBar flash!
  logStep('Testing Orb double-click across 160/180/200/220ms');
  const dblIntervals = [];
  for (const gap of [160, 180, 200, 220]) {
    const oNow = hlpJson('info', lock1.hostPid);
    const ox = Math.round((oNow.rect.left + oNow.rect.right) / 2);
    const oy = Math.round((oNow.rect.top + oNow.rect.bottom) / 2);
    const r = hlpJson('orb-dblclick', lock1.hostPid, ox, oy, gap, 800);
    dblIntervals.push({
      ...r,
      ok: r.minibarFlashSamples === 0 && r.finalHeight >= expectedMinH - 4,
    });
    // Console -> Orb for next test
    const cw = hlpJson('info', lock1.hostPid);
    const cb = buttonCenter(cw.rect, dpiScale, 106, 20);
    hlp('click', cb.x, cb.y);
    await sleep(750);
  }

  // 4. Slow click pair (first click alone, wait 320ms -> commits MiniBar)
  const oSlow = hlpJson('info', lock1.hostPid);
  hlp('click', Math.round((oSlow.rect.left + oSlow.rect.right) / 2), Math.round((oSlow.rect.top + oSlow.rect.bottom) / 2));
  await sleep(450);
  const slowAfter = hlpJson('info', lock1.hostPid);
  const slowOk = !isToolTipClass(slowAfter.className) && isMiniBarBand(slowAfter.rect.height, slowAfter.dpi, { layered: slowAfter.layered });
  // Return MiniBar -> Orb
  toOrbPt = buttonCenter(slowAfter.rect, dpiScale, 106, 20);
  hlp('click', toOrbPt.x, toOrbPt.y);
  await sleep(700);

  report.orbInteractions = {
    drag: {
      beforeHwnd: orbWin.hwnd,
      afterHwnd: orbAfterDrag.hwnd,
      beforeClass: orbWin.className,
      afterClass: orbAfterDrag.className,
      before: oR,
      after: orbAfterDrag.rect,
      beforeLogical: orbWin.logicalSize,
      afterLogical: orbAfterDrag.logicalSize,
      dx: orbAfterDrag.rect.left - oR.left,
      dy: orbAfterDrag.rect.top - oR.top,
      ok: orbDragOk,
    },
    singleClick: { ...singleRes, ok: singleOk },
    doubleClickIntervals: dblIntervals,
    slowPair320msToMiniBar: { hwnd: slowAfter.hwnd, className: slowAfter.className, finalHeight: slowAfter.rect.height, ok: slowOk },
    ok: orbDragOk && singleOk && dblIntervals.every((d) => d.ok) && slowOk,
  };

  // ==================== Real Graceful Close from Orb Mode & Three-State Position Restore ====================
  logStep('Testing graceful close from Orb & 3-state restore');
  const orbCloseTree = inspectProcessTree(lock1.pid, lock1.hostPid);
  trackExt('orb_before_close', orbCloseTree.externalSocketDetails);
  const orbGracefulClose = await gracefulCloseAndVerify(lock1, orbCloseTree.processes.map((p) => p.pid));
  const prefsAfterClose = readPrefs();

  // Relaunch in orb -> verify Orb restored position
  const pOrb = spawnMonitor('orb');
  const { lock: lockOrb } = await waitForLockWithHost(25_000);
  await sleep(2200);
  const orbRestored = await waitForHwnd(lockOrb.hostPid);
  const orbRestoredTree = inspectProcessTree(lockOrb.pid, lockOrb.hostPid);
  trackExt('relaunch_orb', orbRestoredTree.externalSocketDetails);
  const orbRestoredClose = await gracefulCloseAndVerify(lockOrb, orbRestoredTree.processes.map((p) => p.pid));

  // Relaunch in minibar -> verify MiniBar restored position
  const pMini = spawnMonitor('minibar');
  const { lock: lockMini } = await waitForLockWithHost(25_000);
  await sleep(2200);
  const miniRestored = await waitForHwnd(lockMini.hostPid);
  const miniRestoredTree = inspectProcessTree(lockMini.pid, lockMini.hostPid);
  trackExt('relaunch_minibar', miniRestoredTree.externalSocketDetails);
  const miniRestoredClose = await gracefulCloseAndVerify(lockMini, miniRestoredTree.processes.map((p) => p.pid));

  // Relaunch in console -> verify Console restored position
  const pCon = spawnMonitor('console');
  const { lock: lockCon, readyMs: reopenMs } = await waitForLockWithHost(25_000);
  await sleep(2200);
  const conRestored = await waitForHwnd(lockCon.hostPid);
  // TopMost toggle via real winPinBtn click (re-focus immediately after unpin so no other window steals hit)
  logStep('Testing TopMost toggle');
  hlp('focus', lockCon.hostPid);
  await sleep(200);
  const beforePinWin = hlpJson('info', lockCon.hostPid);
  const pinPt1 = buttonCenter(beforePinWin.rect, dpiScale, 199, 20);
  hlp('click', pinPt1.x, pinPt1.y);
  await sleep(350);
  const unpinnedWin = hlpJson('info', lockCon.hostPid);
  hlp('focus', lockCon.hostPid);
  await sleep(200);
  const pinPt2 = buttonCenter(unpinnedWin.rect, dpiScale, 193, 20);
  hlp('click', pinPt2.x, pinPt2.y);
  await sleep(350);
  const repinnedWin = hlpJson('info', lockCon.hostPid);
  report.topMostToggle = {
    initialTopMost: beforePinWin.topMost,
    afterUnpinTopMost: unpinnedWin.topMost,
    afterRepinTopMost: repinnedWin.topMost,
    ok: beforePinWin.topMost === true && unpinnedWin.topMost === false && repinnedWin.topMost === true,
  };

  const conRestoredTree = inspectProcessTree(lockCon.pid, lockCon.hostPid);
  trackExt('relaunch_console', conRestoredTree.externalSocketDetails);
  const conRestoredClose = await gracefulCloseAndVerify(lockCon, conRestoredTree.processes.map((p) => p.pid));

  const savedPrefsPop = prefsAfterClose?.popout || {};
  const near = (a, b, tol = 24) => a != null && b != null && Math.abs(a - b) <= tol;

  report.positionMemoryRestore = {
    prefsSavedPopout: savedPrefsPop,
    orb: {
      expected: savedPrefsPop.orbPosition || { x: savedOrbRect.left, y: savedOrbRect.top },
      restored: orbRestored.rect || null,
      gracefulClose: orbGracefulClose,
      relaunchClose: orbRestoredClose,
      ok:
        savedPrefsPop.orbPosition != null &&
        orbRestored.rect != null &&
        near(orbRestored.rect.left, savedPrefsPop.orbPosition.x) &&
        near(orbRestored.rect.top, savedPrefsPop.orbPosition.y) &&
        orbGracefulClose.exitedCleanly &&
        orbRestoredClose.exitedCleanly,
    },
    minibar: {
      expected: savedPrefsPop.miniBarPosition || { x: savedMiniBarRect.left, y: savedMiniBarRect.top },
      restored: miniRestored.rect || null,
      relaunchClose: miniRestoredClose,
      ok:
        savedPrefsPop.miniBarPosition != null &&
        miniRestored.rect != null &&
        near(miniRestored.rect.left, savedPrefsPop.miniBarPosition.x) &&
        near(miniRestored.rect.top, savedPrefsPop.miniBarPosition.y) &&
        miniRestoredClose.exitedCleanly,
    },
    console: {
      reopenReadyMs: reopenMs,
      expected: savedPrefsPop.position || { x: savedConsoleRect.left, y: savedConsoleRect.top },
      restored: conRestored.rect || null,
      relaunchClose: conRestoredClose,
      ok:
        savedPrefsPop.position != null &&
        conRestored.rect != null &&
        near(conRestored.rect.left, savedPrefsPop.position.x) &&
        near(conRestored.rect.top, savedPrefsPop.position.y) &&
        conRestoredClose.exitedCleanly,
    },
  };
  report.positionMemoryRestore.ok =
    report.positionMemoryRestore.orb.ok &&
    report.positionMemoryRestore.minibar.ok &&
    report.positionMemoryRestore.console.ok;

  // ==================== Dedicated NetLog + Partial-Flag Merge Live Probe ====================
  if (!CLI.skipNetLog) {
    logStep('Running NetLog & partial offline-flags merge live probe');
    const netLogPath = path.join(EVIDENCE_DIR, 'webview2-netlog.json');
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    if (fs.existsSync(netLogPath)) fs.unlinkSync(netLogPath);
    const probeArgs = `--disable-background-networking --log-net-log="${netLogPath}" --net-log-capture-mode=Default`;
    spawnMonitor('console', { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: probeArgs });
    const { lock: lockProbe } = await waitForLockWithHost(25_000);
    await sleep(4500);
    const probeTree = inspectProcessTree(lockProbe.pid, lockProbe.hostPid);
    trackExt('netlog_probe', probeTree.externalSocketDetails);
    const probeClose = await gracefulCloseAndVerify(lockProbe, probeTree.processes.map((p) => p.pid));
    await sleep(400);
    const netLogSummary = analyzeNetLogFile(netLogPath);
    const browserMainProc = probeTree.processes.find((p) => p.role === 'webview2_browser_main');
    const cmdLine = String(browserMainProc?.commandLine || '');
    const flagsObserved = {
      hasDisableBackgroundNetworking: cmdLine.includes('--disable-background-networking'),
      hasDisableComponentUpdate: cmdLine.includes('--disable-component-update'),
      hasDisableQuic: cmdLine.includes('--disable-quic'),
      hasDisableFeatures: cmdLine.includes('--disable-features='),
      hasHostResolverRules: cmdLine.includes('--host-resolver-rules='),
      preservedLogNetLog: cmdLine.includes('--log-net-log='),
    };
    report.netLogProbe = {
      injectedPartialEnv: probeArgs,
      flagsObserved,
      allRequiredFlagsPresent: Object.values(flagsObserved).every(Boolean),
      netLogSummary,
      closeCleanup: probeClose,
      ok:
        Object.values(flagsObserved).every(Boolean) &&
        netLogSummary.available === true &&
        netLogSummary.externalUrlRequests.length === 0 &&
        probeClose.exitedCleanly === true,
    };
  }

  // ==================== Load Independent Page Request Evidence (G-09) ====================
  if (CLI.g09Report && fs.existsSync(CLI.g09Report)) {
    try {
      const g09 = JSON.parse(fs.readFileSync(CLI.g09Report, 'utf8'));
      const extReqs = Number(g09.externalRequests ?? g09.summary?.externalRequests ?? g09.network?.externalRequests?.length ?? -1);
      report.pageOfflineEvidence = {
        path: CLI.g09Report,
        ok: g09.ok === true,
        externalRequests: Number.isFinite(extReqs) && extReqs >= 0 ? extReqs : null,
        consoleErrors: g09.consoleErrors?.length ?? g09.summary?.consoleErrors ?? null,
        pageErrors: g09.pageErrors?.length ?? g09.summary?.pageErrors ?? null,
      };
    } catch (err) {
      report.pageOfflineEvidence = { path: CLI.g09Report, error: err?.message || 'parse_failed', externalRequests: null };
    }
  }

  // ==================== Representative Idle Resource Benchmark (30s settle + 60s idle per mode) ====================
  let priorBenchmarkRef = null;
  if (!CLI.skipBench) {
    logStep(`Starting idle benchmark (${CLI.settleSec}s settle + ${CLI.sampleSec}s sample per mode)`);
    cleanAndSeed({ wipePrefs: true });
    compileWin32Helper();
    logStep('Benchmark: console');
    const consoleBench = await runIdleBenchmarkMode('console', CLI.settleSec, CLI.sampleSec);
    trackExt('bench_console', consoleBench.summary.externalSocketDetails);
    logStep('Benchmark: minibar');
    const minibarBench = await runIdleBenchmarkMode('minibar', CLI.settleSec, CLI.sampleSec);
    trackExt('bench_minibar', minibarBench.summary.externalSocketDetails);
    logStep('Benchmark: orb');
    const orbBench = await runIdleBenchmarkMode('orb', CLI.settleSec, CLI.sampleSec);
    trackExt('bench_orb', orbBench.summary.externalSocketDetails);
    report.idleBenchmark = {
      executedInThisRound: true,
      console: consoleBench,
      minibar: minibarBench,
      orb: orbBench,
      ok:
        consoleBench.closeCleanup.exitedCleanly &&
        minibarBench.closeCleanup.exitedCleanly &&
        orbBench.closeCleanup.exitedCleanly,
    };
  } else {
    if (CLI.benchReport && fs.existsSync(CLI.benchReport)) {
      try {
        const prev = JSON.parse(fs.readFileSync(CLI.benchReport, 'utf8'));
        const pb = prev.idleBenchmark || {};
        const cleanExitAllThree =
          pb.console?.closeCleanup?.exitedCleanly === true &&
          pb.minibar?.closeCleanup?.exitedCleanly === true &&
          pb.orb?.closeCleanup?.exitedCleanly === true;
        priorBenchmarkRef = {
          available: Boolean(pb.console && pb.minibar && pb.orb),
          path: CLI.benchReport,
          appRoot: prev.appRoot || null,
          finishedAt: prev.finishedAt || null,
          cleanExitAllThree,
          summary: {
            console: pb.console?.summary || null,
            minibar: pb.minibar?.summary || null,
            orb: pb.orb?.summary || null,
          },
          priorExternalSocketsNote:
            'Prior R1-Final.1 benchmark did not record Win32_Process CommandLine; its observed msedgewebview2 sockets remain transparently disclosed as prior_unattributed_role.',
        };
      } catch (err) {
        priorBenchmarkRef = { available: false, path: CLI.benchReport, error: err?.message || 'parse_failed', cleanExitAllThree: false };
      }
    }
    report.idleBenchmark = {
      executedInThisRound: false,
      skipReason: '--skip-bench specified; referencing prior accepted full 3-mode idle resource benchmark (not re-executed this round)',
      priorReference: priorBenchmarkRef || { available: false, reason: 'no --bench-report supplied', cleanExitAllThree: false },
    };
  }

  // ==================== Honest UNVERIFIED hardware matrix ====================
  if ((report.hardware?.screenCount || 1) < 2) {
    report.unverified.push({
      item: 'multi_monitor_drag_and_disconnect_clamp',
      status: 'UNVERIFIED',
      reason: `Host machine reports screenCount=${report.hardware?.screenCount || 1} (single physical monitor available).`,
    });
  }
  report.unverified.push({
    item: 'dpi_live_matrix_100_125_150_200',
    status: 'UNVERIFIED',
    reason: `Tested current physical DPI (${report.hardware?.dpi} / ${report.hardware?.dpiScale}x, TextScaleFactor=${report.hardware?.textScaleFactor ?? 'unknown'}). Cannot change OS display scaling live without disrupting desktop session.`,
  });

  const interactiveOk =
    report.consoleCycle.win32.hwnd !== 0 &&
    !isToolTipClass(report.consoleCycle.win32.className) &&
    report.consoleCycle.win32.topMost === true &&
    report.singleInstanceWake.code === 0 &&
    report.singleInstanceWake.result?.alreadyRunning === true &&
    report.singleInstanceWake.result?.activated === true &&
    report.topMostToggle.ok === true &&
    report.titleBarDrag.ok === true &&
    report.eightEdgeResize.ok === true &&
    report.minSizeClamp.ok === true &&
    report.roundTripAndMiniBar.ok === true &&
    report.orbHitTest.ok === true &&
    report.orbInteractions.ok === true &&
    report.positionMemoryRestore.ok === true;

  const optionAGates = evaluateOptionAGates({
    allModeExternalSockets: report.allModeExternalSockets,
    pageExternalRequests: report.pageOfflineEvidence?.externalRequests ?? null,
    netLogSummary: report.netLogProbe?.netLogSummary ?? null,
    interactiveOk,
    skipBench: CLI.skipBench,
    idleBenchmark: report.idleBenchmark,
    priorBenchmarkRef,
  });

  report.gates = {
    ...optionAGates,
    netLogProbeOk: report.netLogProbe ? report.netLogProbe.ok : null,
  };

  // Option A acceptance verdict (preserves honest fullTreeExternalSocketFree=false!)
  report.ok =
    report.gates.overallOptionAOk &&
    (CLI.skipNetLog || report.netLogProbe?.ok === true);

  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'g10-report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
