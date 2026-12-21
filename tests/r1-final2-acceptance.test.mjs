import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { extractHostCSharpSource, findWindowsCscCompiler } from '../src/core/popout-server.mjs';
import {
  classifyProcessRole,
  classifyExternalSocket,
  evaluateOptionAGates,
  shouldRejectPrimaryCandidate,
  classifyWindowMode,
  isMiniBarBand,
  isOrbBand,
  isConsoleBand,
  logicalToPhysicalPx,
  analyzeNetLogFile,
} from '../scripts/g10-policy-helpers.mjs';

test('DPI-aware window filtering rejects ToolTip and accepts 40px MiniBar/64px Orb/460px Console at 100%/125%/150%/200%', () => {
  const dpis = [
    { dpi: 96, scale: 1.0 },
    { dpi: 120, scale: 1.25 },
    { dpi: 144, scale: 1.5 },
    { dpi: 192, scale: 2.0 },
  ];
  const formCls = 'WindowsForms10.Window.8.app.0.141b42a_r6_ad1';
  const tipCls = 'tooltips_class32';

  for (const { dpi } of dpis) {
    // 40px logical MiniBar MUST be accepted as a primary window candidate at every DPI (including 100%!)
    const miniW = logicalToPhysicalPx(420, dpi);
    const miniH = logicalToPhysicalPx(40, dpi);
    assert.equal(
      shouldRejectPrimaryCandidate({ className: formCls, widthPx: miniW, heightPx: miniH, dpi }),
      false,
      `MiniBar 40px logical (${miniH}px phys) must NOT be rejected at DPI ${dpi}`
    );
    assert.equal(classifyWindowMode({ className: formCls, widthPx: miniW, heightPx: miniH, dpi, layered: false }), 'minibar');
    assert.equal(isMiniBarBand(miniH, dpi, { layered: false }), true);

    // 64px logical Orb MUST be accepted & classified as orb
    const orbPx = logicalToPhysicalPx(64, dpi);
    assert.equal(
      shouldRejectPrimaryCandidate({ className: formCls, widthPx: orbPx, heightPx: orbPx, dpi }),
      false,
      `Orb 64px logical (${orbPx}px phys) must NOT be rejected at DPI ${dpi}`
    );
    assert.equal(classifyWindowMode({ className: formCls, widthPx: orbPx, heightPx: orbPx, dpi, layered: true }), 'orb');
    assert.equal(isOrbBand(orbPx, orbPx, dpi, { layered: true }), true);
    assert.equal(isMiniBarBand(orbPx, dpi, { layered: true }), false);

    // 460px logical Console min size MUST be classified as console
    const conW = logicalToPhysicalPx(360, dpi);
    const conH = logicalToPhysicalPx(460, dpi);
    assert.equal(classifyWindowMode({ className: formCls, widthPx: conW, heightPx: conH, dpi, layered: false }), 'console');
    assert.equal(isConsoleBand(conH, dpi, { layered: false }), true);

    // ToolTip MUST ALWAYS be rejected regardless of size (even the 343x34px one observed in R1-Final.1!)
    assert.equal(
      shouldRejectPrimaryCandidate({ className: tipCls, widthPx: 343, heightPx: 34, dpi }),
      true,
      `ToolTip must be rejected by class at DPI ${dpi}`
    );
    assert.equal(
      shouldRejectPrimaryCandidate({ className: tipCls, widthPx: 500, heightPx: 120, dpi }),
      true,
      `Large ToolTip must still be rejected by class at DPI ${dpi}`
    );
    // WinForms tooltip class variant
    assert.equal(
      shouldRejectPrimaryCandidate({ className: 'WindowsForms10.tooltips_class32.app.0', widthPx: 343, heightPx: 34, dpi }),
      true
    );
    // Real height too tiny even on a form class (e.g., 16px logical < 24px min)
    assert.equal(
      shouldRejectPrimaryCandidate({ className: formCls, widthPx: 200, heightPx: logicalToPhysicalPx(16, dpi), dpi }),
      true
    );
  }
});

test('Option A process role & external socket classifier never blanket-exempts msedgewebview2', () => {
  const rootNodePid = 1000;
  const hostPid = 2000;

  assert.equal(
    classifyProcessRole({
      pid: 3001,
      parentPid: hostPid,
      name: 'msedgewebview2',
      commandLine: '"msedgewebview2.exe" --embedded-browser-webview=1 --webview-exe-name=host.exe',
      rootNodePid,
      hostPid,
    }),
    'webview2_browser_main'
  );
  assert.equal(
    classifyProcessRole({
      pid: 3002,
      parentPid: 3001,
      name: 'msedgewebview2',
      commandLine: '"msedgewebview2.exe" --type=utility --utility-sub-type=network.mojom.NetworkService',
      rootNodePid,
      hostPid,
    }),
    'webview2_network_service'
  );
  assert.equal(
    classifyProcessRole({
      pid: 3003,
      parentPid: 3001,
      name: 'msedgewebview2',
      commandLine: '"msedgewebview2.exe" --type=renderer --enable-webgl',
      rootNodePid,
      hostPid,
    }),
    'webview2_renderer'
  );
  assert.equal(
    classifyProcessRole({
      pid: 3004,
      parentPid: 3001,
      name: 'msedgewebview2',
      commandLine: '',
      rootNodePid,
      hostPid,
    }),
    'webview2_unknown'
  );

  // Only verified browser main process is accepted as disclosed runtime exception
  assert.deepEqual(
    classifyExternalSocket({
      role: 'webview2_browser_main',
      parentIsHost: true,
      commandLineType: null,
      hasEmbeddedFlag: true,
    }),
    { bucket: 'runtime_exception_browser_main', allowedUnderOptionA: true }
  );

  // NetworkService MUST fail
  assert.deepEqual(
    classifyExternalSocket({
      role: 'webview2_network_service',
      parentIsHost: false,
      commandLineType: 'utility',
      hasEmbeddedFlag: false,
    }),
    { bucket: 'network_service_violation', allowedUnderOptionA: false }
  );

  // Renderer MUST fail
  assert.deepEqual(
    classifyExternalSocket({
      role: 'webview2_renderer',
      parentIsHost: false,
      commandLineType: 'renderer',
      hasEmbeddedFlag: false,
    }),
    { bucket: 'child_violation', allowedUnderOptionA: false }
  );

  // Unattributed msedgewebview2 MUST be UNKNOWN and NEVER auto-allowed
  assert.deepEqual(
    classifyExternalSocket({
      role: 'webview2_unknown',
      parentIsHost: false,
      commandLineType: null,
      hasEmbeddedFlag: false,
    }),
    { bucket: 'UNKNOWN', allowedUnderOptionA: false }
  );

  // Gate evaluation: browser main exception keeps fullTreeExternalSocketFree=false while applicationOfflineOk=true
  const okGates = evaluateOptionAGates({
    allModeExternalSockets: [
      { mode: 'orb', role: 'webview2_browser_main', parentIsHost: true, commandLineType: null, hasEmbeddedFlag: true, remoteAddress: '198.18.0.54', remotePort: 443 },
    ],
    pageExternalRequests: 0,
    netLogSummary: { available: true, externalUrlRequests: [] },
    interactiveOk: true,
    skipBench: true,
    priorBenchmarkRef: { available: true, cleanExitAllThree: true },
  });
  assert.equal(okGates.fullTreeExternalSocketFree, false);
  assert.equal(okGates.applicationOfflineOk, true);
  assert.equal(okGates.runtimeExternalExceptions.length, 1);
  assert.equal(okGates.idleBenchmarkCleanExitOk, null);
  assert.equal(okGates.overallOptionAOk, true);

  // Missing prior benchmark with --skip-bench MUST NOT auto-pass
  const missingBench = evaluateOptionAGates({
    allModeExternalSockets: [],
    pageExternalRequests: 0,
    netLogSummary: { available: true, externalUrlRequests: [] },
    interactiveOk: true,
    skipBench: true,
    priorBenchmarkRef: null,
  });
  assert.equal(missingBench.benchmarkSatisfied, false);
  assert.equal(missingBench.overallOptionAOk, false);

  // Unknown external socket MUST fail applicationOfflineOk
  const unkGates = evaluateOptionAGates({
    allModeExternalSockets: [
      { mode: 'console', role: 'webview2_unknown', parentIsHost: false, commandLineType: null, hasEmbeddedFlag: false },
    ],
    pageExternalRequests: 0,
    netLogSummary: { available: true, externalUrlRequests: [] },
    interactiveOk: true,
    skipBench: true,
    priorBenchmarkRef: { available: true, cleanExitAllThree: true },
  });
  assert.equal(unkGates.applicationOfflineOk, false);
  assert.equal(unkGates.unknownExternalSockets.length, 1);
  assert.equal(unkGates.overallOptionAOk, false);
});

test('analyzeNetLogFile distinguishes loopback vs external URL requests', () => {
  const tmpDir = 'D:\\temp\\hub-r1-test\\netlog-unit';
  fs.mkdirSync(tmpDir, { recursive: true });
  const nlPath = path.join(tmpDir, 'sample-netlog.json');
  fs.writeFileSync(
    nlPath,
    JSON.stringify({
      events: [
        { params: { url: 'http://127.0.0.1:48782/index.html' } },
        { params: { url: 'http://localhost:48782/api/snapshot' } },
        { params: { url: 'https://example.invalid/telemetry' } },
      ],
    }),
    'utf8'
  );
  const res = analyzeNetLogFile(nlPath);
  assert.equal(res.available, true);
  assert.equal(res.loopbackUrlRequests, 2);
  assert.equal(res.externalUrlRequests.length, 1);
  assert.equal(res.externalUrlRequests[0].host, 'example.invalid');
  assert.equal(res.ok, false);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test(
  'R1-Final.2 MergeOfflineWebViewArgs merges partial flags, preserves debug args & disable-features, and is idempotent',
  { skip: process.platform !== 'win32' },
  () => {
    const csc = findWindowsCscCompiler();
    assert.ok(csc, 'csc.exe compiler must be available');
    const hostCs = extractHostCSharpSource();
    assert.ok(hostCs, 'Embedded C# source must be extractable');

    const driverCs = `
using System;
namespace ContextCacheHost {
  public static class OfflineArgsRunner {
    static int AssertTrue(bool cond, string msg) {
      if (!cond) { Console.WriteLine("FAIL:" + msg); return 1; }
      return 0;
    }
    public static int Main() {
      // Case 1: Empty input gets all required flags
      string r1 = FloatingForm.MergeOfflineWebViewArgs("");
      string[] reqSimple = new[] {
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-domain-reliability",
        "--disable-breakpad",
        "--disable-client-side-phishing-detection",
        "--disable-sync",
        "--no-first-run",
        "--no-default-browser-check",
        "--no-pings",
        "--safebrowsing-disable-auto-update",
        "--disable-quic"
      };
      foreach (var f in reqSimple) {
        if (AssertTrue(r1.Contains(f), "case1_missing_" + f) != 0) return 2;
      }
      if (AssertTrue(r1.Contains("--disable-features=") && r1.Contains("msSmartScreenProtection") && r1.Contains("Translate"), "case1_features") != 0) return 3;
      if (AssertTrue(r1.Contains("--host-resolver-rules="), "case1_host_rules") != 0) return 4;

      // Case 2: Only --disable-background-networking present MUST STILL add all remaining flags!
      string r2 = FloatingForm.MergeOfflineWebViewArgs("--disable-background-networking");
      foreach (var f in reqSimple) {
        if (AssertTrue(r2.Contains(f), "case2_missing_" + f) != 0) return 5;
      }
      if (AssertTrue(r2.Split(new[] { "--disable-background-networking" }, StringSplitOptions.None).Length == 2, "case2_no_dup_bg") != 0) return 6;
      if (AssertTrue(r2.Contains("--disable-component-update") && r2.Contains("--disable-quic") && r2.Contains("--host-resolver-rules="), "case2_remaining_added") != 0) return 7;

      // Case 3: Existing debug args (with quoted path containing spaces) + custom disable-features merged cleanly
      string input3 = "--remote-debugging-port=9222 --log-net-log=\\"D:\\\\temp\\\\my dir\\\\net.json\\" --disable-features=CustomFeatureA,msSmartScreenProtection --disable-background-networking";
      string r3 = FloatingForm.MergeOfflineWebViewArgs(input3);
      if (AssertTrue(r3.Contains("--remote-debugging-port=9222"), "case3_debug_port") != 0) return 8;
      if (AssertTrue(r3.Contains("--log-net-log=\\"D:\\\\temp\\\\my dir\\\\net.json\\""), "case3_quoted_path") != 0) return 9;
      if (AssertTrue(r3.Split(new[] { "--disable-features=" }, StringSplitOptions.None).Length == 2, "case3_single_disable_features") != 0) return 10;
      if (AssertTrue(r3.Contains("CustomFeatureA") && r3.Contains("msSmartScreenProtection") && r3.Contains("OptimizationHints"), "case3_merged_features") != 0) return 11;
      if (AssertTrue(r3.Split(new[] { "msSmartScreenProtection" }, StringSplitOptions.None).Length == 2, "case3_dedup_feature") != 0) return 12;

      // Case 4: Custom --host-resolver-rules preserved without duplicating
      string input4 = "--host-resolver-rules=\\"MAP * 127.0.0.1\\" --disable-quic --disable-quic";
      string r4 = FloatingForm.MergeOfflineWebViewArgs(input4);
      if (AssertTrue(r4.Split(new[] { "--host-resolver-rules=" }, StringSplitOptions.None).Length == 2, "case4_single_host_rules") != 0) return 13;
      if (AssertTrue(r4.Contains("MAP * 127.0.0.1"), "case4_preserve_custom_host_rules") != 0) return 14;
      if (AssertTrue(r4.Split(new[] { "--disable-quic" }, StringSplitOptions.None).Length == 2, "case4_dedup_quic") != 0) return 15;

      // Case 5: Idempotency (applying MergeOfflineWebViewArgs twice yields identical result)
      string r5a = FloatingForm.MergeOfflineWebViewArgs(r3);
      string r5b = FloatingForm.MergeOfflineWebViewArgs(r5a);
      if (AssertTrue(r5a == r5b, "case5_idempotent") != 0) return 16;

      Console.WriteLine("PASS:OFFLINE_ARGS_MERGE");
      return 0;
    }
  }
}
`;

    const tmpDir = 'D:\\temp\\hub-r1-test\\offline-args-unit';
    fs.mkdirSync(tmpDir, { recursive: true });
    const cs1 = path.join(tmpDir, 'host.cs');
    const cs2 = path.join(tmpDir, 'driver.cs');
    const exe = path.join(tmpDir, 'offline-args-runner.exe');
    fs.writeFileSync(cs1, '\uFEFF' + hostCs, 'utf8');
    fs.writeFileSync(cs2, '\uFEFF' + driverCs, 'utf8');

    execFileSync(
      csc,
      [
        '/target:exe',
        '/optimize+',
        '/nologo',
        '/utf8output',
        '/main:ContextCacheHost.OfflineArgsRunner',
        `/out:${exe}`,
        '/r:System.Windows.Forms.dll',
        '/r:System.Drawing.dll',
        '/r:System.Core.dll',
        cs1,
        cs2,
      ],
      { windowsHide: true, timeout: 15_000 }
    );

    const out = execFileSync(exe, [], { encoding: 'utf8', windowsHide: true, timeout: 15_000 }).trim();
    assert.equal(out, 'PASS:OFFLINE_ARGS_MERGE', `Unexpected output: ${out}`);
  }
);
