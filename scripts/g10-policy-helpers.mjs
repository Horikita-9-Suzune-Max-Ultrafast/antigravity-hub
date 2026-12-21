/**
 * Pure policy helpers for G-10 native WebView2 verification (P1-02 Option A + DPI-aware window filtering).
 * Shared directly between scripts/verify-r1b-native-g10.mjs and tests/r1-final2-acceptance.test.mjs.
 */
import fs from 'node:fs';

// ==================== DPI-Aware Window Filtering & Classification ====================

export const LOGICAL_HEIGHT_BANDS = {
  minPrimary: 24, // Always below 40px MiniBar at every DPI (24@100%, 30@125%, 36@150%, 48@200%)
  minibarMin: 28,
  minibarMax: 54,
  orbMin: 48,
  orbMax: 80,
  consoleMin: 400,
};

export function normalizeDpi(dpi) {
  const n = Number(dpi);
  return Number.isFinite(n) && n >= 72 && n <= 480 ? n : 96;
}

export function dpiScaleFromDpi(dpi) {
  return normalizeDpi(dpi) / 96.0;
}

export function logicalToPhysicalPx(logicalPx, dpi) {
  return Math.round(Number(logicalPx) * dpiScaleFromDpi(dpi));
}

export function physicalToLogicalPx(physicalPx, dpi) {
  return Number(physicalPx) / dpiScaleFromDpi(dpi);
}

export function minPrimaryWidthPx(dpi) {
  return Math.max(16, logicalToPhysicalPx(20, dpi));
}

export function minPrimaryHeightPx(dpi) {
  return Math.max(16, logicalToPhysicalPx(LOGICAL_HEIGHT_BANDS.minPrimary, dpi));
}

export function isToolTipClass(className) {
  const cls = String(className || '').toLowerCase();
  if (!cls) return false;
  return (
    cls.includes('tooltips') ||
    cls.includes('sysshadow') ||
    cls.includes('combobox')
  );
}

export function isWinFormsAppClass(className) {
  const cls = String(className || '');
  if (!cls || isToolTipClass(cls)) return false;
  return cls.startsWith('WindowsForms10.Window.');
}

export function isMiniBarBand(heightPx, dpi, { layered = false } = {}) {
  if (layered) return false;
  const hLog = physicalToLogicalPx(heightPx, dpi);
  return hLog >= LOGICAL_HEIGHT_BANDS.minibarMin && hLog <= LOGICAL_HEIGHT_BANDS.minibarMax;
}

export function isOrbBand(widthPx, heightPx, dpi, { layered = false } = {}) {
  const wLog = physicalToLogicalPx(widthPx, dpi);
  const hLog = physicalToLogicalPx(heightPx, dpi);
  const square = Math.abs(wLog - hLog) <= 4;
  return (
    layered === true &&
    square &&
    wLog >= LOGICAL_HEIGHT_BANDS.orbMin &&
    wLog <= LOGICAL_HEIGHT_BANDS.orbMax &&
    hLog >= LOGICAL_HEIGHT_BANDS.orbMin &&
    hLog <= LOGICAL_HEIGHT_BANDS.orbMax
  );
}

export function isConsoleBand(heightPx, dpi, { layered = false } = {}) {
  if (layered) return false;
  const hLog = physicalToLogicalPx(heightPx, dpi);
  return hLog >= LOGICAL_HEIGHT_BANDS.consoleMin;
}

export function shouldRejectPrimaryCandidate({ className, widthPx, heightPx, dpi, visible = true }) {
  if (!visible) return true;
  if (isToolTipClass(className)) return true;
  if (!isWinFormsAppClass(className)) return true;
  if (Number(widthPx) < minPrimaryWidthPx(dpi)) return true;
  if (Number(heightPx) < minPrimaryHeightPx(dpi)) return true;
  return false;
}

export function classifyWindowMode({ className, widthPx, heightPx, dpi, layered = false }) {
  if (isToolTipClass(className)) return 'tooltip_or_aux';
  if (!isWinFormsAppClass(className)) return 'non_form';
  if (isOrbBand(widthPx, heightPx, dpi, { layered })) return 'orb';
  if (isMiniBarBand(heightPx, dpi, { layered })) return 'minibar';
  if (isConsoleBand(heightPx, dpi, { layered })) return 'console';
  return 'unknown';
}

// ==================== Option A Process Role & Socket Classification ====================

export function parseChromiumCommandLineType(commandLine) {
  const cmd = String(commandLine || '');
  const typeMatch = cmd.match(/--type=([^\s"]+)/i);
  const subTypeMatch = cmd.match(/--utility-sub-type=([^\s"]+)/i);
  return {
    type: typeMatch ? typeMatch[1].toLowerCase() : null,
    utilitySubType: subTypeMatch ? subTypeMatch[1].toLowerCase() : null,
    hasEmbeddedFlag: /--embedded-browser-webview=1\b/i.test(cmd),
    hasCommandLine: cmd.trim().length > 0,
  };
}

export function classifyProcessRole({ pid, parentPid, name, commandLine, rootNodePid, hostPid }) {
  if (Number(pid) === Number(rootNodePid)) return 'node_backend';
  if (Number(pid) === Number(hostPid)) return 'native_host';
  const normName = String(name || '').toLowerCase();
  if (normName === 'conhost' || normName === 'conhost.exe') return 'conhost';
  if (normName.includes('msedgewebview2')) {
    const parsed = parseChromiumCommandLineType(commandLine);
    if (!parsed.hasCommandLine) return 'webview2_unknown';
    if (!parsed.type) {
      if (Number(parentPid) === Number(hostPid) && parsed.hasEmbeddedFlag) {
        return 'webview2_browser_main';
      }
      if (Number(parentPid) === Number(hostPid)) {
        return 'webview2_browser_main_unverified';
      }
      return 'webview2_unknown';
    }
    if (parsed.type === 'utility') {
      if (parsed.utilitySubType === 'network.mojom.networkservice') {
        return 'webview2_network_service';
      }
      return parsed.utilitySubType ? `webview2_utility:${parsed.utilitySubType}` : 'webview2_utility';
    }
    if (parsed.type === 'renderer') return 'webview2_renderer';
    if (parsed.type === 'gpu-process') return 'webview2_gpu';
    if (parsed.type === 'crashpad-handler') return 'webview2_crashpad';
    return `webview2_other:${parsed.type}`;
  }
  return 'unknown';
}

/**
 * Classifies one observed external TCP socket under P1-02 Option A:
 * - node_backend -> backend_violation
 * - native_host -> host_violation
 * - webview2_network_service -> network_service_violation
 * - webview2_browser_main (parentIsHost + no --type + --embedded-browser-webview=1) -> runtime_exception_browser_main
 * - any other WebView2 subprocess -> child_violation
 * - anything unattributable -> UNKNOWN (never auto-allowed!)
 */
export function classifyExternalSocket(entry) {
  const role = String(entry?.role || 'unknown');
  if (role === 'node_backend') return { bucket: 'backend_violation', allowedUnderOptionA: false };
  if (role === 'native_host') return { bucket: 'host_violation', allowedUnderOptionA: false };
  if (role === 'webview2_network_service') {
    return { bucket: 'network_service_violation', allowedUnderOptionA: false };
  }
  if (
    role === 'webview2_browser_main' &&
    entry?.parentIsHost === true &&
    !entry?.commandLineType &&
    entry?.hasEmbeddedFlag === true
  ) {
    return { bucket: 'runtime_exception_browser_main', allowedUnderOptionA: true };
  }
  if (
    role === 'webview2_renderer' ||
    role === 'webview2_gpu' ||
    role === 'webview2_crashpad' ||
    role.startsWith('webview2_utility') ||
    role.startsWith('webview2_other')
  ) {
    return { bucket: 'child_violation', allowedUnderOptionA: false };
  }
  return { bucket: 'UNKNOWN', allowedUnderOptionA: false };
}

export function isLoopbackOrLocalHost(host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h) return true;
  return (
    h === '127.0.0.1' ||
    h === 'localhost' ||
    h === '::1' ||
    h === '[::1]' ||
    h.startsWith('127.') ||
    h.startsWith('data:') ||
    h.startsWith('blob:') ||
    h.startsWith('about:') ||
    h.startsWith('chrome-extension:')
  );
}

/**
 * Inspect a Chromium NetLog JSON file for any external URL_REQUESTs.
 * Note: Truncated NetLog streams (missing closing `]}`) are salvaged cleanly line-by-line.
 */
export function analyzeNetLogFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { available: false, reason: 'netlog_missing', totalUrlRequests: 0, loopbackUrlRequests: 0, externalUrlRequests: [] };
  }
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { available: false, reason: err?.message || 'read_error', totalUrlRequests: 0, loopbackUrlRequests: 0, externalUrlRequests: [] };
  }

  let events = [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.events)) events = parsed.events;
  } catch {
    // Handle live/unclosed NetLog arrays by scanning JSON lines containing url
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim().replace(/,$/, '');
      if (!trimmed.startsWith('{') || !trimmed.includes('"url"')) continue;
      try {
        events.push(JSON.parse(trimmed));
      } catch {
        /* ignore incomplete trailing line */
      }
    }
  }

  const seenUrls = new Set();
  let loopbackUrlRequests = 0;
  const externalUrlRequests = [];
  for (const ev of events) {
    const urlStr = ev?.params?.url;
    if (typeof urlStr !== 'string' || !urlStr) continue;
    if (!/^https?:\/\//i.test(urlStr)) continue;
    if (seenUrls.has(urlStr)) continue;
    seenUrls.add(urlStr);
    try {
      const u = new URL(urlStr);
      if (isLoopbackOrLocalHost(u.hostname)) {
        loopbackUrlRequests++;
      } else {
        externalUrlRequests.push({
          url: urlStr,
          host: u.hostname,
          protocol: u.protocol,
          sourceType: ev?.source?.type ?? null,
        });
      }
    } catch {
      externalUrlRequests.push({ url: urlStr, host: 'unparseable', protocol: 'unknown', sourceType: ev?.source?.type ?? null });
    }
  }

  return {
    available: true,
    path: filePath,
    sizeBytes: raw.length,
    totalUrlRequests: seenUrls.size,
    loopbackUrlRequests,
    externalUrlRequests,
    ok: externalUrlRequests.length === 0,
  };
}

/**
 * Computes transparent Option A gate summary over ALL collected external sockets across every phase.
 */
export function evaluateOptionAGates({
  allModeExternalSockets = [],
  pageExternalRequests = null,
  netLogSummary = null,
  interactiveOk = false,
  skipBench = false,
  idleBenchmark = null,
  priorBenchmarkRef = null,
}) {
  const backendViolations = [];
  const hostViolations = [];
  const networkServiceViolations = [];
  const childViolations = [];
  const unknownExternalSockets = [];
  const runtimeExternalExceptions = [];

  for (const item of allModeExternalSockets) {
    const cls = classifyExternalSocket(item);
    const enriched = { ...item, classification: cls.bucket, allowedUnderOptionA: cls.allowedUnderOptionA };
    if (cls.bucket === 'backend_violation') backendViolations.push(enriched);
    else if (cls.bucket === 'host_violation') hostViolations.push(enriched);
    else if (cls.bucket === 'network_service_violation') networkServiceViolations.push(enriched);
    else if (cls.bucket === 'runtime_exception_browser_main') runtimeExternalExceptions.push(enriched);
    else if (cls.bucket === 'child_violation') childViolations.push(enriched);
    else unknownExternalSockets.push(enriched);
  }

  const backendOfflineOk = backendViolations.length === 0;
  const hostOfflineOk = hostViolations.length === 0;
  const networkServiceOfflineOk = networkServiceViolations.length === 0;
  const pageOfflineOk = pageExternalRequests === null ? null : pageExternalRequests === 0;
  const netLogOfflineOk = netLogSummary?.available === true ? netLogSummary.externalUrlRequests.length === 0 : null;
  const fullTreeExternalSocketFree = allModeExternalSockets.length === 0;

  const applicationOfflineOk =
    backendOfflineOk &&
    hostOfflineOk &&
    networkServiceOfflineOk &&
    childViolations.length === 0 &&
    unknownExternalSockets.length === 0 &&
    pageOfflineOk === true &&
    (netLogOfflineOk === null ? true : netLogOfflineOk === true);

  const idleBenchmarkCleanExitOk = skipBench
    ? null
    : Boolean(
        idleBenchmark?.console?.closeCleanup?.exitedCleanly === true &&
          idleBenchmark?.minibar?.closeCleanup?.exitedCleanly === true &&
          idleBenchmark?.orb?.closeCleanup?.exitedCleanly === true
      );

  const priorBenchValid =
    priorBenchmarkRef?.available === true &&
    priorBenchmarkRef?.cleanExitAllThree === true;

  const benchmarkSatisfied = skipBench
    ? priorBenchValid
    : Boolean(idleBenchmarkCleanExitOk === true);

  return {
    backendOfflineOk,
    hostOfflineOk,
    pageOfflineOk,
    networkServiceOfflineOk,
    netLogOfflineOk,
    runtimeExternalExceptions,
    backendViolations,
    hostViolations,
    networkServiceViolations,
    childViolations,
    unknownExternalSockets,
    fullTreeExternalSocketFree,
    applicationOfflineOk,
    interactiveOk: Boolean(interactiveOk),
    idleBenchmarkCleanExitOk,
    priorIdleBenchmarkCleanExitOk: skipBench ? (priorBenchmarkRef?.cleanExitAllThree ?? null) : null,
    benchmarkSatisfied,
    overallOptionAOk: Boolean(applicationOfflineOk && interactiveOk && benchmarkSatisfied),
  };
}
