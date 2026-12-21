import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { extractHostCSharpSource, findWindowsCscCompiler } from '../src/core/popout-server.mjs';

test(
  'R1-Final.1 native OrbOverlayForm click/double-click 240ms contract, cancel paths, close routing & offline args',
  { skip: process.platform !== 'win32' },
  () => {
    const csc = findWindowsCscCompiler();
    assert.ok(csc, 'csc.exe compiler must be available on Windows');
    const hostCs = extractHostCSharpSource();
    assert.ok(hostCs, 'Embedded C# source must be extractable from win-floating-host.ps1');

    // Expose OrbOverlayForm + ApplyOfflineWebViewArgs only in the isolated test harness binary
    const testCs = hostCs
      .replace('internal sealed class OrbOverlayForm', 'public sealed class OrbOverlayForm')
      .replace('private static void ApplyOfflineWebViewArgs()', 'public static void ApplyOfflineWebViewArgs()');

    const driverCs = `
using System;
using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Windows.Forms;

namespace ContextCacheHost {
  public static class OrbContractRunner {
    static void Pump(int ms) {
      var sw = Stopwatch.StartNew();
      while (sw.ElapsedMilliseconds < ms) {
        Application.DoEvents();
        System.Threading.Thread.Sleep(5);
      }
    }

    static void ClickLeft(OrbOverlayForm orb, int holdMs) {
      var miDown = typeof(OrbOverlayForm).GetMethod("OnMouseDown", BindingFlags.Instance | BindingFlags.NonPublic);
      var miUp = typeof(OrbOverlayForm).GetMethod("OnMouseUp", BindingFlags.Instance | BindingFlags.NonPublic);
      var args = new MouseEventArgs(MouseButtons.Left, 1, 32, 32, 0);
      miDown.Invoke(orb, new object[] { args });
      if (holdMs > 0) Pump(holdMs);
      miUp.Invoke(orb, new object[] { args });
    }

    [STAThread]
    public static int Main() {
      // 1. Verify frozen constant == 240ms
      if (OrbOverlayForm.DOUBLE_CLICK_WINDOW_MS != 240) {
        Console.WriteLine("FAIL:DOUBLE_CLICK_WINDOW_MS=" + OrbOverlayForm.DOUBLE_CLICK_WINDOW_MS);
        return 2;
      }

      // 2. Verify ApplyOfflineWebViewArgs injects required offline flags without clobbering existing args
      Environment.SetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--custom-flag=1");
      var miOffline = typeof(FloatingForm).GetMethod("ApplyOfflineWebViewArgs", BindingFlags.Static | BindingFlags.Public);
      miOffline.Invoke(null, null);
      string merged = Environment.GetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") ?? "";
      string[] required = new[] {
        "--custom-flag=1",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--disable-sync",
        "--host-resolver-rules="
      };
      foreach (var r in required) {
        if (!merged.Contains(r)) {
          Console.WriteLine("FAIL:MISSING_OFFLINE_FLAG:" + r);
          return 3;
        }
      }

      // 3. Test real timer + state machine behavior on OrbOverlayForm
      using (var orb = new OrbOverlayForm(1.0f, false, true)) {
        int singles = 0;
        int doubles = 0;
        int closes = 0;
        int menus = 0;
        double lastSingleDelayMs = -1;
        long firstClickStamp = 0;
        orb.OnSingleClick = delegate {
          singles++;
          lastSingleDelayMs = (Stopwatch.GetTimestamp() - firstClickStamp) * 1000.0 / Stopwatch.Frequency;
        };
        orb.OnDoubleClick = delegate { doubles++; };
        orb.OnCloseRequested = delegate { closes++; };
        orb.OnContextMenuRequested = delegate { menus++; };
        orb.ShowAt(new Point(200, 200), true);
        Pump(40);

        // 3a. Single click waits >= 240ms (never fires at 160ms)
        singles = 0; doubles = 0;
        firstClickStamp = Stopwatch.GetTimestamp();
        ClickLeft(orb, 10);
        Pump(180);
        if (singles != 0) {
          Console.WriteLine("FAIL:PREMATURE_SINGLE_AT_180MS");
          return 4;
        }
        Pump(160);
        if (singles != 1 || doubles != 0 || lastSingleDelayMs < 235.0) {
          Console.WriteLine("FAIL:SINGLE_CONTRACT singles=" + singles + " doubles=" + doubles + " delayMs=" + lastSingleDelayMs.ToString("0.0"));
          return 5;
        }

        // 3b. Double clicks across 160, 180, 200, 220ms NEVER fire single-click prematurely
        int[] intervals = new[] { 160, 180, 200, 220 };
        foreach (var gap in intervals) {
          singles = 0; doubles = 0;
          ClickLeft(orb, 0);
          Pump(gap);
          if (singles != 0) {
            Console.WriteLine("FAIL:PREMATURE_SINGLE_BEFORE_DBL_GAP_" + gap);
            return 6;
          }
          ClickLeft(orb, 0);
          Pump(320);
          if (singles != 0 || doubles != 1) {
            Console.WriteLine("FAIL:DBL_GAP_" + gap + " singles=" + singles + " doubles=" + doubles);
            return 7;
          }
        }

        // 3c. Interval 320ms (>240ms) commits first click as single-click
        singles = 0; doubles = 0;
        ClickLeft(orb, 0);
        Pump(320);
        if (singles != 1 || doubles != 0) {
          Console.WriteLine("FAIL:SLOW_CLICK_EXPECTED_SINGLE singles=" + singles + " doubles=" + doubles);
          return 8;
        }

        // 3d. Pending click canceled by HideOrb()
        singles = 0; doubles = 0;
        ClickLeft(orb, 0);
        Pump(80);
        orb.HideOrb();
        Pump(300);
        if (singles != 0 || doubles != 0) {
          Console.WriteLine("FAIL:HIDE_DID_NOT_CANCEL singles=" + singles + " doubles=" + doubles);
          return 9;
        }
        orb.ShowAt(new Point(200, 200), true);
        Pump(40);

        // 3e. Pending click canceled by right-click context menu
        singles = 0; doubles = 0; menus = 0;
        ClickLeft(orb, 0);
        Pump(80);
        var miDown = typeof(OrbOverlayForm).GetMethod("OnMouseDown", BindingFlags.Instance | BindingFlags.NonPublic);
        var miUp = typeof(OrbOverlayForm).GetMethod("OnMouseUp", BindingFlags.Instance | BindingFlags.NonPublic);
        var rArgs = new MouseEventArgs(MouseButtons.Right, 1, 32, 32, 0);
        miDown.Invoke(orb, new object[] { rArgs });
        miUp.Invoke(orb, new object[] { rArgs });
        Pump(300);
        if (singles != 0 || doubles != 0 || menus != 1) {
          Console.WriteLine("FAIL:RIGHTCLICK_CANCEL singles=" + singles + " doubles=" + doubles + " menus=" + menus);
          return 10;
        }

        // 3f. Pending click canceled by CancelPendingClick() (mode transition)
        singles = 0; doubles = 0;
        ClickLeft(orb, 0);
        Pump(80);
        orb.CancelPendingClick();
        Pump(300);
        if (singles != 0 || doubles != 0) {
          Console.WriteLine("FAIL:EXPLICIT_CANCEL singles=" + singles + " doubles=" + doubles);
          return 11;
        }

        // 3g. UserClosing routes to OnCloseRequested instead of closing orphaned orb
        closes = 0;
        orb.Close();
        if (closes != 1 || orb.IsDisposed) {
          Console.WriteLine("FAIL:CLOSE_ROUTING closes=" + closes + " disposed=" + orb.IsDisposed);
          return 12;
        }

        orb.AllowAndDispose();
        Console.WriteLine("PASS:ALL_ORB_CONTRACTS lastSingleDelayMs=" + lastSingleDelayMs.ToString("0.0"));
      }
      return 0;
    }
  }
}
`;

    const tmpDir = 'D:\\temp\\hub-r1-test\\orb-unit-test';
    fs.mkdirSync(tmpDir, { recursive: true });
    const cs1 = path.join(tmpDir, 'host.cs');
    const cs2 = path.join(tmpDir, 'driver.cs');
    const exe = path.join(tmpDir, 'orb-contract-runner.exe');
    fs.writeFileSync(cs1, '\uFEFF' + testCs, 'utf8');
    fs.writeFileSync(cs2, '\uFEFF' + driverCs, 'utf8');

    execFileSync(
      csc,
      [
        '/target:exe',
        '/optimize+',
        '/nologo',
        '/utf8output',
        '/main:ContextCacheHost.OrbContractRunner',
        `/out:${exe}`,
        '/r:System.Windows.Forms.dll',
        '/r:System.Drawing.dll',
        '/r:System.Core.dll',
        cs1,
        cs2,
      ],
      { windowsHide: true, timeout: 15_000 }
    );

    const out = execFileSync(exe, [], { encoding: 'utf8', windowsHide: true, timeout: 20_000 }).trim();
    assert.match(out, /^PASS:ALL_ORB_CONTRACTS/, `Unexpected runner output: ${out}`);
  }
);
