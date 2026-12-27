/**
 * Gate A Minimal MCP-App Verification Surface (NO legacy globalLauncherView hijack).
 * C-09:
 *  - Separates 10s lease keepalive from visible lightweight revision check (<3s refresh).
 *  - Automatically fetches & applies full snapshot ONLY when observedRev advances past appliedRev.
 *  - Separates observedRev vs appliedRev; snapshot failure never advances appliedRev.
 *  - Mount generation + request epoch prevent stale responses from overwriting current state.
 *  - Detects real entryKind from URL/hostContext/toolinput; honestly reports UNKNOWN if indeterminate.
 *  - Manual Release Lease pauses all polling until explicit Remount.
 *  - Includes dedicated P1 (60s / 5s interval, >=12 snapshots) auto-experiment mode.
 */
import { App, PostMessageTransport, applyDocumentTheme } from './core/mcp-app-client.mjs';

const $ = (id) => document.getElementById(id);

const VALID_ENTRY_KINDS = new Set(['aux_pane', 'global', 'steps', 'workspace', 'panel']);
const HEARTBEAT_INTERVAL_MS = 10_000;
const REV_WAIT_MS = 1_500;
const REV_IDLE_GAP_MS = 250;
const REV_ERROR_BACKOFF_MS = 1_000;

function makePanelId() {
  const rnd = typeof crypto !== 'undefined' && crypto.getRandomValues
    ? Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('')
    : Math.random().toString(16).slice(2, 14);
  return `probe-${rnd}`;
}

function detectEntryKind({ hostContext = null, toolMeta = null } = {}) {
  try {
    const qp = new URLSearchParams(window.location.search || '');
    const fromUrl = qp.get('entryKind') || qp.get('entry');
    if (fromUrl && VALID_ENTRY_KINDS.has(fromUrl)) {
      return { display: fromUrl, wire: fromUrl, source: 'url_param' };
    }
  } catch {}
  const candidates = [
    [hostContext?.entryKind, 'hostContext.entryKind'],
    [hostContext?.entrypoint, 'hostContext.entrypoint'],
    [hostContext?.placement, 'hostContext.placement'],
    [hostContext?.surface, 'hostContext.surface'],
    [toolMeta?.entryKind, 'toolMeta.entryKind'],
    [toolMeta?.entrypoint, 'toolMeta.entrypoint'],
  ];
  for (const [raw, source] of candidates) {
    const norm = String(raw || '').trim().toLowerCase();
    if (!norm) continue;
    if (VALID_ENTRY_KINDS.has(norm)) return { display: norm, wire: norm, source };
    if (norm.includes('aux') || norm.includes('side')) return { display: 'aux_pane', wire: 'aux_pane', source };
    if (norm.includes('global') || norm.includes('launch')) return { display: 'global', wire: 'global', source };
    if (norm.includes('step')) return { display: 'steps', wire: 'steps', source };
    if (norm.includes('workspace')) return { display: 'workspace', wire: 'workspace', source };
  }
  return { display: 'UNKNOWN', wire: 'panel', source: 'none' };
}

function fmtRevPair(dataRev, viewRev) {
  return `${dataRev ?? '-'}:${viewRev ?? '-'}`;
}

export function createProbeController(opts = {}) {
  const initialEntry = detectEntryKind({ hostContext: opts.hostContext || null });
  const state = {
    app: null,
    connected: false,
    destroyed: false,
    manualReleased: false,
    panelId: makePanelId(),
    entryKindDisplay: initialEntry.display,
    entryKindWire: initialEntry.wire,
    entryKindSource: initialEntry.source,
    visible: typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : true,
    mountEpoch: 1,
    reqEpoch: 1,
    rpcOk: 0,
    rpcErr: 0,
    latencies: [],
    observedDataRev: null,
    observedViewRev: null,
    appliedDataRev: null,
    appliedViewRev: null,
    lastSnapshot: null,
    daemonInfo: null,
    pinnedId: null,
    followMode: 'view',
    heartbeatTimer: null,
    revLoopTimer: null,
    revLoopRunning: false,
    p1Running: false,
    p1Timer: null,
    p1CancelSleep: null,
    p1AbortController: null,
    p1Report: null,
    activeP1Run: null,
    p1RunSeq: 0,
    bridgeInstrumentation: {
      attached: false,
      observable: false,
      wrappedMethods: [],
      unknownBridgeMethods: [],
      sendMessageCalls: null,
      updateModelContextCalls: null,
      rawRequestCalls: null,
      callServerToolCalls: null,
      p1SnapshotRpcCount: 0,
      keepaliveHeartbeatRpcCount: 0,
      revCheckRpcCount: 0,
      otherAppMonitorRpcCount: 0,
    },
    logs: [],
  };

  function logLine(msg) {
    const ts = new Date().toISOString().slice(11, 23);
    state.logs.unshift(`[${ts}] ${msg}`);
    if (state.logs.length > 80) state.logs.length = 80;
    const el = typeof document !== 'undefined' ? $('probeLog') : null;
    if (el) el.textContent = state.logs.join('\n');
  }

  function setBadge(text, cls = '') {
    const el = typeof document !== 'undefined' ? $('bridgeBadge') : null;
    if (!el) return;
    el.textContent = text;
    el.className = `probe-badge ${cls}`.trim();
  }

  function setStatus(text) {
    const el = typeof document !== 'undefined' ? $('probeStatus') : null;
    if (el) el.textContent = text;
  }

  function renderMetrics() {
    if (typeof document === 'undefined') return;
    const snap = state.lastSnapshot;
    const cur = snap?.current || null;
    const convEl = $('valConvId');
    if (convEl) convEl.textContent = cur?.conversationId || '-';
    const ctxEl = $('valContext');
    if (ctxEl) {
      const used = Number.isFinite(cur?.usedTokens) ? cur.usedTokens : cur?.contextTokens;
      const lim = Number.isFinite(cur?.limitTokens) ? cur.limitTokens : cur?.contextLimit;
      const pctNum = Number.isFinite(cur?.usedPct) ? cur.usedPct : cur?.contextPct;
      if (cur && Number.isFinite(used)) {
        const kUsed = Math.round(used / 1000);
        const kLim = Number.isFinite(lim) ? Math.round(lim / 1000) : 0;
        const pct = Number.isFinite(pctNum) ? `${pctNum.toFixed(1)}%` : '-';
        ctxEl.textContent = kLim ? `${kUsed}K / ${kLim}K (${pct})` : `${kUsed}K`;
      } else {
        ctxEl.textContent = '-';
      }
    }
    const cacheEl = $('valCache');
    if (cacheEl) {
      const cacheRate = Number.isFinite(cur?.weightedCacheRate) ? cur.weightedCacheRate : cur?.cacheHitRate;
      cacheEl.textContent = cur && Number.isFinite(cacheRate) ? `${(cacheRate * 100).toFixed(1)}%` : '-';
    }
    const revEl = $('valRevs');
    if (revEl) {
      revEl.textContent = `${fmtRevPair(state.observedDataRev, state.observedViewRev)} / ${fmtRevPair(state.appliedDataRev, state.appliedViewRev)}`;
    }
    const cntEl = $('valRpcCount');
    if (cntEl) cntEl.textContent = `${state.rpcOk} / ${state.rpcErr}`;
    const latEl = $('valLatency');
    if (latEl) {
      if (state.latencies.length > 0) {
        const last = state.latencies[state.latencies.length - 1];
        const avg = Math.round(state.latencies.reduce((a, b) => a + b, 0) / state.latencies.length);
        latEl.textContent = `${last} / ${avg} ms`;
      } else {
        latEl.textContent = '- / - ms';
      }
    }
    const panelEl = $('valPanel');
    if (panelEl) {
      panelEl.textContent = `${state.panelId} / ${state.entryKindDisplay} / ${state.manualReleased ? 'released' : state.visible ? 'vis' : 'hid'}`;
    }
    const daemonEl = $('valDaemon');
    if (daemonEl) {
      const d = state.daemonInfo;
      daemonEl.textContent = d ? `pid=${d.daemonPid ?? '-'} desk=${d.desktopOpen ? 'on' : 'off'}` : '-';
    }
    const p1El = $('valP1');
    if (p1El) {
      if (state.p1Running) {
        p1El.textContent = `running (${state.p1Report?.okCount ?? 0} ok)`;
      } else if (state.p1Report) {
        const st = state.p1Report.status || 'completed';
        p1El.textContent = `${st} ok=${state.p1Report.okCount} revs=${state.p1Report.distinctAppliedRevs} ${state.p1Report.actualDurationMs ?? state.p1Report.durationMs ?? 0}ms`;
      } else {
        p1El.textContent = 'idle';
      }
    }
  }

  function populateSessions(list) {
    if (typeof document === 'undefined') return;
    const sel = $('pinSelect');
    if (!sel) return;
    const prev = sel.value;
    const items = Array.isArray(list) ? list : [];
    sel.innerHTML = '<option value="">-- follow active (view) --</option>';
    for (const it of items) {
      const id = it?.conversationId;
      if (!id) continue;
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = `${it.title ? `${it.title} - ` : ''}${id.slice(0, 12)}`;
      sel.appendChild(opt);
    }
    if (state.pinnedId) sel.value = state.pinnedId;
    else if (prev) sel.value = prev;
  }

  function updateEntryKindFromContext(info) {
    const det = detectEntryKind(info);
    if (det.source !== 'none') {
      state.entryKindDisplay = det.display;
      state.entryKindWire = det.wire;
      state.entryKindSource = det.source;
      logLine(`entryKind=${det.display} (wire=${det.wire}, src=${det.source})`);
      renderMetrics();
    }
  }

  function stopPolling() {
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    if (state.revLoopTimer) {
      clearTimeout(state.revLoopTimer);
      state.revLoopTimer = null;
    }
    state.revLoopRunning = false;
  }

  function abortP1(reason = 'aborted') {
    const run = state.activeP1Run;
    if (run) {
      run.aborted = true;
      if (!run.abortReason) run.abortReason = reason;
      if (run.timer) {
        clearTimeout(run.timer);
        run.timer = null;
      }
      if (run.ac) {
        try { run.ac.abort(reason); } catch {}
      }
      if (typeof run.cancelSleep === 'function') {
        const wake = run.cancelSleep;
        run.cancelSleep = null;
        wake(reason);
      }
      run.report.status = 'aborted';
      run.report.abortReason = run.abortReason;
      state.activeP1Run = null;
    }
    if (state.p1Timer) {
      clearTimeout(state.p1Timer);
      state.p1Timer = null;
    }
    state.p1AbortController = null;
    state.p1CancelSleep = null;
    state.p1Running = false;
  }

  function cancellableSleep(ms, runCtx) {
    const waitMs = Math.max(0, Number(ms) || 0);
    if (waitMs === 0 || runCtx.aborted || runCtx.ac?.signal?.aborted) {
      return Promise.resolve({ aborted: Boolean(runCtx.aborted || runCtx.ac?.signal?.aborted) });
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (aborted) => {
        if (done) return;
        done = true;
        if (runCtx.timer) {
          clearTimeout(runCtx.timer);
          runCtx.timer = null;
        }
        if (state.activeP1Run === runCtx) {
          state.p1Timer = null;
        }
        if (runCtx.cancelSleep === onCancel) {
          runCtx.cancelSleep = null;
          if (state.activeP1Run === runCtx) state.p1CancelSleep = null;
        }
        if (runCtx.ac?.signal) runCtx.ac.signal.removeEventListener('abort', onAbort);
        resolve({ aborted: Boolean(aborted) });
      };
      const onCancel = () => finish(true);
      const onAbort = () => finish(true);
      runCtx.cancelSleep = onCancel;
      if (runCtx.ac?.signal) runCtx.ac.signal.addEventListener('abort', onAbort, { once: true });
      const t = setTimeout(() => finish(false), waitMs);
      runCtx.timer = t;
      if (state.activeP1Run === runCtx) {
        state.p1CancelSleep = onCancel;
        state.p1Timer = t;
      }
    });
  }

  function snapshotBridgeCounters() {
    const b = state.bridgeInstrumentation;
    return {
      observable: b.observable,
      unknownBridgeMethods: [...b.unknownBridgeMethods],
      sendMessageCalls: b.sendMessageCalls,
      updateModelContextCalls: b.updateModelContextCalls,
      rawRequestCalls: b.rawRequestCalls,
      callServerToolCalls: b.callServerToolCalls,
      p1SnapshotRpcCount: b.p1SnapshotRpcCount,
      keepaliveHeartbeatRpcCount: b.keepaliveHeartbeatRpcCount,
      revCheckRpcCount: b.revCheckRpcCount,
      otherAppMonitorRpcCount: b.otherAppMonitorRpcCount,
    };
  }

  function diffBridgeCounters(start, end) {
    const sub = (a, b) => (typeof a === 'number' && typeof b === 'number' ? b - a : 'UNKNOWN');
    return {
      observable: Boolean(end.observable),
      unknownBridgeMethods: [...end.unknownBridgeMethods],
      sendMessageCalls: sub(start.sendMessageCalls, end.sendMessageCalls),
      updateModelContextCalls: sub(start.updateModelContextCalls, end.updateModelContextCalls),
      rawRequestCalls: sub(start.rawRequestCalls, end.rawRequestCalls),
      callServerToolCalls: sub(start.callServerToolCalls, end.callServerToolCalls),
      p1SnapshotRpcCount: end.p1SnapshotRpcCount - start.p1SnapshotRpcCount,
      keepaliveHeartbeatRpcCount: end.keepaliveHeartbeatRpcCount - start.keepaliveHeartbeatRpcCount,
      revCheckRpcCount: end.revCheckRpcCount - start.revCheckRpcCount,
      otherAppMonitorRpcCount: end.otherAppMonitorRpcCount - start.otherAppMonitorRpcCount,
    };
  }

  function scheduleRevCheck(delayMs = REV_IDLE_GAP_MS) {
    if (state.revLoopTimer) {
      clearTimeout(state.revLoopTimer);
      state.revLoopTimer = null;
    }
    if (state.destroyed || !state.connected || state.manualReleased || !state.visible || state.p1Running) {
      return;
    }
    state.revLoopTimer = setTimeout(() => {
      state.revLoopTimer = null;
      void runRevCheck();
    }, delayMs);
  }

  function startPolling() {
    stopPolling();
    if (state.destroyed || !state.connected || state.manualReleased || !state.visible) return;
    // Separate 10s lease keepalive (never fetches full snapshot!)
    state.heartbeatTimer = setInterval(() => {
      if (state.connected && state.visible && !state.manualReleased && !state.destroyed) {
        void doHeartbeat();
      }
    }, HEARTBEAT_INTERVAL_MS);
    // Visible lightweight revision watcher (<3s update SLA)
    if (!state.p1Running) {
      scheduleRevCheck(100);
    }
  }

  function makeAbortError(reason = 'aborted') {
    const err = new Error(`P1 RPC aborted: ${String(reason || 'aborted')}`);
    err.name = 'AbortError';
    err.code = 'ABORTED';
    err.abortReason = String(reason || 'aborted');
    return err;
  }

  function isAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORTED'));
  }

  function raceWithAbort(promise, signal) {
    if (!signal) return Promise.resolve(promise);
    if (signal.aborted) {
      Promise.resolve(promise).catch(() => {});
      return Promise.reject(makeAbortError(signal.reason || 'aborted'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(makeAbortError(signal.reason || 'aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(
        (val) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  async function callMonitorRpc(action, payload = {}, { panelIdOverride = null, bucket = null, signal = null } = {}) {
    if (!state.app || !state.connected) {
      throw new Error('MCP Bridge not connected');
    }
    if (signal?.aborted) {
      throw makeAbortError(signal.reason || 'aborted');
    }
    // Classify RPC bucket strictly (C-13)
    const b = state.bridgeInstrumentation;
    if (bucket === 'p1_snapshot') b.p1SnapshotRpcCount += 1;
    else if (bucket === 'keepalive_heartbeat' || (action === 'heartbeat' && !payload?.checkRev)) b.keepaliveHeartbeatRpcCount += 1;
    else if (bucket === 'rev_check' || (action === 'heartbeat' && payload?.checkRev)) b.revCheckRpcCount += 1;
    else b.otherAppMonitorRpcCount += 1;

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
      const toolParams = {
        name: 'app_monitor_rpc',
        arguments: {
          action,
          panelId: panelIdOverride || state.panelId,
          entryKind: state.entryKindWire,
          payload,
        },
      };
      const callPromise = signal
        ? state.app.callServerTool(toolParams, { signal })
        : state.app.callServerTool(toolParams);
      const resp = await raceWithAbort(callPromise, signal);
      if (signal?.aborted) {
        throw makeAbortError(signal.reason || 'aborted');
      }
      const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const ms = Math.round(t1 - t0);
      state.latencies.push(ms);
      if (state.latencies.length > 60) state.latencies.shift();
      const sc = resp?.structuredContent ?? null;
      if (resp?.isError || sc?.ok === false) {
        state.rpcErr += 1;
        const code = sc?.code || 'RPC_ERROR';
        logLine(`ERR ${action} (${ms}ms): ${code} ${sc?.error || ''}`);
        renderMetrics();
        return { ...(sc || { ok: false, code }), _latencyMs: ms };
      }
      state.rpcOk += 1;
      renderMetrics();
      return { ...(sc || { ok: true }), _latencyMs: ms };
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        const abortErr = isAbortError(err) ? err : makeAbortError(signal?.reason || err?.message || 'aborted');
        logLine(`ABORT ${action}: ${abortErr.abortReason || 'aborted'}`);
        throw abortErr;
      }
      const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const ms = Math.round(t1 - t0);
      state.rpcErr += 1;
      logLine(`THROW ${action} (${ms}ms): ${err?.message || String(err)}`);
      renderMetrics();
      throw err;
    }
  }

  function isEpochCurrent(mountEpoch, reqEpoch = null) {
    if (state.destroyed || state.manualReleased) return false;
    if (mountEpoch !== state.mountEpoch) return false;
    if (reqEpoch !== null && reqEpoch !== state.reqEpoch) return false;
    return true;
  }

  async function doSnapshot(extra = {}) {
    if (extra.signal?.aborted) {
      return { ok: false, code: 'ABORTED', aborted: true };
    }
    if (state.manualReleased && !extra.allowWhenReleased) {
      return { ok: false, code: 'MANUAL_RELEASED' };
    }
    const myMount = state.mountEpoch;
    const myReq = extra.bumpReqEpoch ? ++state.reqEpoch : state.reqEpoch;
    const payload = {
      visible: state.visible,
      ...(extra.followMode ? { followMode: extra.followMode } : {}),
      ...(extra.setPinnedConversationId !== undefined ? { setPinnedConversationId: extra.setPinnedConversationId } : {}),
      ...(extra.explicitUserOpen ? { explicitUserOpen: true } : {}),
    };
    let sc;
    try {
      sc = await callMonitorRpc('snapshot', payload, {
        bucket: extra._bucket || null,
        signal: extra.signal || null,
      });
    } catch (err) {
      if (extra.signal?.aborted || isAbortError(err)) {
        return { ok: false, code: 'ABORTED', aborted: true };
      }
      throw err;
    }
    if (extra.signal?.aborted || sc?.aborted) {
      return { ok: false, code: 'ABORTED', aborted: true };
    }
    if (!isEpochCurrent(myMount, myReq)) {
      logLine(`drop stale snapshot (m=${myMount}/${state.mountEpoch} r=${myReq}/${state.reqEpoch})`);
      return { ok: false, code: 'STALE_RESPONSE', dropped: true };
    }
    if (sc?.ok) {
      const nextDataRev = sc.dataRev ?? sc.rev ?? null;
      const nextViewRev = sc.viewRev ?? sc.rev ?? null;
      // Record observedRev and advance appliedRev ONLY on successful, epoch-valid snapshot apply!
      state.observedDataRev = nextDataRev;
      state.observedViewRev = nextViewRev;
      state.appliedDataRev = nextDataRev;
      state.appliedViewRev = nextViewRev;
      state.lastSnapshot = sc;
      populateSessions(sc.sessionList);
      setStatus(`Connected | ${state.followMode}${state.pinnedId ? ` (${state.pinnedId.slice(0, 8)})` : ''} | applied=${fmtRevPair(state.appliedDataRev, state.appliedViewRev)}`);
      logLine(`OK snapshot applied=${fmtRevPair(nextDataRev, nextViewRev)} conv=${sc.current?.conversationId?.slice(0, 8) || '-'} used=${sc.current?.usedTokens ?? '-'}`);
    } else {
      // Snapshot failed: DO NOT advance appliedRev so next rev loop retries automatically!
      logLine(`snapshot failed (appliedRev preserved at ${fmtRevPair(state.appliedDataRev, state.appliedViewRev)})`);
    }
    renderMetrics();
    return sc;
  }

  async function doHeartbeat() {
    if (state.manualReleased || state.destroyed || !state.connected) return null;
    const myMount = state.mountEpoch;
    const sc = await callMonitorRpc('heartbeat', { visible: state.visible }, { bucket: 'keepalive_heartbeat' });
    if (myMount !== state.mountEpoch || state.manualReleased || state.destroyed) return sc;
    if (sc?.code === 'DAEMON_USER_SHUTDOWN' || sc?.code === 'MAINTENANCE_LOCKED' || sc?.code === 'LEGACY_WRITER_ACTIVE') {
      logLine(`${sc.code} on heartbeat -> pausing polling (no auto-restart)`);
      stopPolling();
      setStatus(`Paused: ${sc.code}`);
    } else if (sc?.code === 'LEASE_EXPIRED' || sc?.code === 'DAEMON_OFFLINE' || sc?.code === 'DAEMON_DISCONNECTED') {
      if (state.visible) {
        logLine(`${sc.code} on heartbeat -> reacquiring via snapshot`);
        await doSnapshot({ bumpReqEpoch: true });
      }
    } else if (sc?.ok) {
      if (state.daemonInfo) {
        state.daemonInfo.desktopOpen = sc.desktopOpen;
      }
      logLine(`OK keepalive desk=${sc.desktopOpen ? 'on' : 'off'} state=${sc.serverState || '-'}`);
    }
    renderMetrics();
    return sc;
  }

  async function runRevCheck() {
    if (state.revLoopRunning || state.destroyed || !state.connected || state.manualReleased || !state.visible || state.p1Running) {
      return;
    }
    state.revLoopRunning = true;
    const myMount = state.mountEpoch;
    const myReq = state.reqEpoch;
    try {
      const sc = await callMonitorRpc('heartbeat', {
        visible: true,
        checkRev: true,
        sinceDataRev: state.appliedDataRev,
        sinceViewRev: state.appliedViewRev,
        waitMs: REV_WAIT_MS,
      }, { bucket: 'rev_check' });
      if (!isEpochCurrent(myMount, myReq)) return;
      if (sc?.code === 'DAEMON_USER_SHUTDOWN' || sc?.code === 'MAINTENANCE_LOCKED' || sc?.code === 'LEGACY_WRITER_ACTIVE') {
        logLine(`${sc.code} on revCheck -> pausing polling (no auto-restart)`);
        stopPolling();
        setStatus(`Paused: ${sc.code}`);
        return;
      }
      if (sc?.code === 'LEASE_EXPIRED' || sc?.code === 'DAEMON_OFFLINE' || sc?.code === 'DAEMON_DISCONNECTED') {
        logLine(`${sc.code} on revCheck -> reacquiring snapshot`);
        const snapRes = await doSnapshot({ bumpReqEpoch: true });
        scheduleRevCheck(snapRes?.ok ? REV_IDLE_GAP_MS : REV_ERROR_BACKOFF_MS);
        return;
      }
      if (!sc?.ok) {
        scheduleRevCheck(REV_ERROR_BACKOFF_MS);
        return;
      }
      if (sc.revision) {
        state.observedDataRev = sc.revision.dataRev ?? state.observedDataRev;
        state.observedViewRev = sc.revision.viewRev ?? state.observedViewRev;
        const needsRefresh =
          Boolean(sc.revision.changed) ||
          state.observedDataRev !== state.appliedDataRev ||
          state.observedViewRev !== state.appliedViewRev;
        if (needsRefresh) {
          logLine(`rev changed obs=${fmtRevPair(state.observedDataRev, state.observedViewRev)} app=${fmtRevPair(state.appliedDataRev, state.appliedViewRev)} -> refresh`);
          const snapRes = await doSnapshot();
          if (!snapRes?.ok && isEpochCurrent(myMount, myReq)) {
            scheduleRevCheck(REV_ERROR_BACKOFF_MS);
            return;
          }
        }
      }
      renderMetrics();
      scheduleRevCheck(REV_IDLE_GAP_MS);
    } catch {
      scheduleRevCheck(REV_ERROR_BACKOFF_MS);
    } finally {
      state.revLoopRunning = false;
    }
  }

  async function doDesktopStatus() {
    const myMount = state.mountEpoch;
    const sc = await callMonitorRpc('desktop_status');
    if (myMount !== state.mountEpoch) return sc;
    if (sc?.ok) {
      state.daemonInfo = sc;
      logLine(`OK desktop_status pid=${sc.daemonPid ?? '-'} desk=${sc.desktopOpen ? 'on' : 'off'} tier=${sc.effectiveLifecycleTier || '-'} leases=${sc.leasesCount ?? 0}`);
    }
    renderMetrics();
    return sc;
  }

  async function doOpenDesktop() {
    const sc = await callMonitorRpc('open_desktop', { mode: 'console' });
    logLine(`open_desktop ok=${Boolean(sc?.ok)} opened=${Boolean(sc?.opened)} focused=${Boolean(sc?.focused)} tier=${sc?.effectiveLifecycleTier || '-'} hostPid=${sc?.hostPid ?? '-'}`);
    if (sc?.lifecycleNotice) {
      logLine(`lifecycle: ${sc.lifecycleNotice}`);
      setStatus(sc.lifecycleNotice);
    }
    await doDesktopStatus();
    return sc;
  }

  async function doManualRelease(reason = 'probe_manual_release') {
    state.manualReleased = true;
    state.mountEpoch += 1;
    state.reqEpoch += 1;
    stopPolling();
    abortP1(`manual_release:${reason}`);
    const sc = await callMonitorRpc('release', { reason });
    setBadge('REL', '');
    setStatus('Manually released (polling paused; click Remount to resume)');
    logLine(`manual release ok=${Boolean(sc?.ok)} released=${Boolean(sc?.released)} reason=${sc?.reason || '-'}`);
    renderMetrics();
    return sc;
  }

  async function doRemount() {
    const oldPanelId = state.panelId;
    stopPolling();
    abortP1('remount');
    state.mountEpoch += 1;
    state.reqEpoch += 1;
    await callMonitorRpc('release', { reason: 'probe_remount' }, { panelIdOverride: oldPanelId });
    state.panelId = makePanelId();
    state.manualReleased = false;
    state.observedDataRev = null;
    state.observedViewRev = null;
    state.appliedDataRev = null;
    state.appliedViewRev = null;
    state.lastSnapshot = null;
    setBadge('LIVE', 'ok');
    logLine(`remounted ${oldPanelId} -> ${state.panelId} (epoch=${state.mountEpoch})`);
    await doSnapshot({ followMode: state.followMode, setPinnedConversationId: state.pinnedId, bumpReqEpoch: true });
    await doDesktopStatus();
    startPolling();
  }

  async function runP1Experiment({ durationMs = 60_000, intervalMs = 5_000 } = {}) {
    if (state.activeP1Run) return state.activeP1Run.report;
    if (state.manualReleased) {
      logLine('P1 skipped: panel manually released (remount first)');
      return null;
    }
    const targetDurationMs = Math.max(50, Number(durationMs) || 60_000);
    const stepMs = Math.max(20, Number(intervalMs) || 5_000);
    const runId = ++state.p1RunSeq;
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const startedAtMs = Date.now();
    const countersStart = snapshotBridgeCounters();
    const report = {
      runId,
      status: 'running',
      abortReason: null,
      startedAtMs,
      finishedAtMs: null,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: null,
      targetDurationMs,
      actualDurationMs: 0,
      durationMs: 0,
      intervalMs: stepMs,
      requestCount: 0,
      okCount: 0,
      errCount: 0,
      latenciesMs: [],
      avgLatencyMs: 0,
      appliedRevs: [],
      distinctAppliedRevs: 0,
      contextValues: [],
      distinctContextValues: 0,
      p1SnapshotRpcCount: 0,
      keepaliveHeartbeatRpcCount: 0,
      revCheckRpcCount: 0,
      otherAppMonitorRpcCount: 0,
      sendMessageCalls: 'UNKNOWN',
      updateModelContextCalls: 'UNKNOWN',
      bridgeInstrumentation: null,
      hostConversation: {
        transcriptByteDelta: 'UNKNOWN',
        plannerResponseDelta: 'UNKNOWN',
        newModelRequests: 'UNKNOWN',
        hookObservations: 'UNKNOWN',
        observationSource: 'unavailable_without_logged_in_ide_host',
      },
      targetFixtureConversation: {
        appliedRevs: [],
        distinctAppliedRevs: 0,
        contextValues: [],
        distinctContextValues: 0,
      },
      officialInternalQuota: 'UNKNOWN',
      scopeDisclaimer: '客户端可观测轨迹零新增，不等于证明服务端隐藏上下文、内部模型请求或官方配额绝对零消耗。',
    };
    const runCtx = {
      id: runId,
      ac,
      timer: null,
      cancelSleep: null,
      aborted: false,
      abortReason: null,
      report,
    };
    const isRunActive = () =>
      state.activeP1Run === runCtx &&
      !runCtx.aborted &&
      !state.destroyed &&
      !state.manualReleased &&
      !ac?.signal?.aborted;

    state.activeP1Run = runCtx;
    state.p1Running = true;
    state.p1AbortController = ac;
    state.p1Timer = null;
    state.p1CancelSleep = null;
    state.p1Report = report;
    if (state.revLoopTimer) {
      clearTimeout(state.revLoopTimer);
      state.revLoopTimer = null;
    }
    renderMetrics();
    logLine(`P1#${runId} started duration=${targetDurationMs}ms interval=${stepMs}ms`);

    const tick = async () => {
      if (!isRunActive()) return;
      report.requestCount += 1;
      const sc = await doSnapshot({ _bucket: 'p1_snapshot', signal: ac?.signal || null });
      // C-15: If cancelled while RPC was in flight, DO NOT record late response into report or shared UI state!
      if (!isRunActive() || sc?.aborted) return;
      if (Number.isFinite(sc?._latencyMs)) report.latenciesMs.push(sc._latencyMs);
      if (sc?.ok) {
        report.okCount += 1;
        const revKey = fmtRevPair(state.appliedDataRev, state.appliedViewRev);
        report.appliedRevs.push(revKey);
        const usedVal = sc.current?.usedTokens ?? sc.current?.contextTokens ?? null;
        report.contextValues.push({ tMs: Date.now() - startedAtMs, usedTokens: usedVal, rev: revKey });
      } else {
        report.errCount += 1;
      }
      renderMetrics();
    };

    const endTargetMs = startedAtMs + targetDurationMs;
    const numIntervals = Math.max(1, Math.ceil(targetDurationMs / stepMs));
    for (let i = 0; i < numIntervals; i++) {
      if (!isRunActive()) break;
      await tick();
      if (!isRunActive()) break;
      const nextAtMs = i < numIntervals - 1 ? startedAtMs + (i + 1) * stepMs : endTargetMs;
      const waitMs = Math.max(0, nextAtMs - Date.now());
      if (waitMs > 0) {
        const sRes = await cancellableSleep(waitMs, runCtx);
        if (sRes.aborted || !isRunActive()) break;
      }
    }

    // Guarantee full >= targetDurationMs window before concluding non-aborted experiment
    if (isRunActive()) {
      const rem = endTargetMs - Date.now();
      if (rem > 0) {
        await cancellableSleep(rem, runCtx);
      }
      if (isRunActive()) {
        await tick();
      }
    }

    // Clean up ONLY resources owned by this runCtx!
    if (runCtx.timer) {
      clearTimeout(runCtx.timer);
      runCtx.timer = null;
    }
    runCtx.cancelSleep = null;

    const finishedAtMs = Date.now();
    const bridgeDiff = diffBridgeCounters(countersStart, snapshotBridgeCounters());
    report.finishedAtMs = finishedAtMs;
    report.finishedAt = new Date(finishedAtMs).toISOString();
    report.actualDurationMs = finishedAtMs - startedAtMs;
    report.durationMs = report.actualDurationMs;
    report.avgLatencyMs = report.latenciesMs.length > 0
      ? Math.round(report.latenciesMs.reduce((a, b) => a + b, 0) / report.latenciesMs.length)
      : 0;
    report.distinctAppliedRevs = new Set(report.appliedRevs).size;
    report.distinctContextValues = new Set(report.contextValues.map((x) => x.usedTokens)).size;
    report.p1SnapshotRpcCount = bridgeDiff.p1SnapshotRpcCount;
    report.keepaliveHeartbeatRpcCount = bridgeDiff.keepaliveHeartbeatRpcCount;
    report.revCheckRpcCount = bridgeDiff.revCheckRpcCount;
    report.otherAppMonitorRpcCount = bridgeDiff.otherAppMonitorRpcCount;
    report.sendMessageCalls = bridgeDiff.sendMessageCalls;
    report.updateModelContextCalls = bridgeDiff.updateModelContextCalls;
    report.bridgeInstrumentation = bridgeDiff;
    report.targetFixtureConversation = {
      appliedRevs: [...report.appliedRevs],
      distinctAppliedRevs: report.distinctAppliedRevs,
      contextValues: [...report.contextValues],
      distinctContextValues: report.distinctContextValues,
    };

    const wasAborted = runCtx.aborted || report.status === 'aborted' || !isRunActive();
    if (wasAborted) {
      report.status = 'aborted';
      if (!report.abortReason) report.abortReason = runCtx.abortReason || 'cancelled';
    } else {
      report.status = 'completed';
    }

    // C-15 CRITICAL: Only clear/update shared controller state if THIS runCtx is STILL the owner!
    const isOwner = state.activeP1Run === runCtx;
    if (isOwner) {
      state.activeP1Run = null;
      state.p1Running = false;
      state.p1AbortController = null;
      state.p1CancelSleep = null;
      state.p1Timer = null;
      state.p1Report = report;
      logLine(`P1#${runId} ${report.status.toUpperCase()} dur=${report.actualDurationMs}ms req=${report.requestCount} ok=${report.okCount} err=${report.errCount} revs=${report.distinctAppliedRevs} vals=${report.distinctContextValues}`);
      renderMetrics();
      if (report.status === 'completed' && !state.manualReleased && state.visible && !state.destroyed) {
        scheduleRevCheck(100);
      }
    }
    return report;
  }

  function handleVisibilityChange(nextVisible) {
    state.visible = Boolean(nextVisible);
    logLine(`visibilitychange -> ${state.visible ? 'visible' : 'hidden'}`);
    if (!state.visible) {
      state.reqEpoch += 1;
      stopPolling();
      abortP1('visibility_hidden');
      if (state.connected && !state.manualReleased) {
        void doHeartbeat();
      }
    } else if (state.connected && !state.manualReleased && !state.destroyed) {
      void doSnapshot({ bumpReqEpoch: true }).then(() => startPolling());
    }
    renderMetrics();
  }

  async function destroy() {
    state.destroyed = true;
    state.mountEpoch += 1;
    state.reqEpoch += 1;
    stopPolling();
    abortP1('destroy');
    if (state.connected && !state.manualReleased) {
      try {
        await callMonitorRpc('release', { reason: 'host_teardown' });
      } catch {}
    }
  }

  function attachApp(app) {
    state.app = app;
    const b = state.bridgeInstrumentation;
    b.attached = true;
    b.wrappedMethods = [];
    b.unknownBridgeMethods = [];

    const hasRequest = typeof app?.request === 'function';
    const hasSendMessage = typeof app?.sendMessage === 'function';
    const hasUpdateModelContext = typeof app?.updateModelContext === 'function';
    const hasCallServerTool = typeof app?.callServerTool === 'function';

    if (hasRequest) {
      b.rawRequestCalls = 0;
      const origRequest = app.request.bind(app);
      app.request = function wrappedRequest(req, ...rest) {
        b.rawRequestCalls += 1;
        const m = String(req?.method || '');
        if (m === 'ui/message' && !hasSendMessage) {
          b.sendMessageCalls = (b.sendMessageCalls ?? 0) + 1;
        } else if (m === 'ui/update-model-context' && !hasUpdateModelContext) {
          b.updateModelContextCalls = (b.updateModelContextCalls ?? 0) + 1;
        }
        return origRequest(req, ...rest);
      };
      b.wrappedMethods.push('request');
    } else {
      b.rawRequestCalls = null;
      b.unknownBridgeMethods.push('request');
    }

    if (hasSendMessage) {
      b.sendMessageCalls = 0;
      const origSendMessage = app.sendMessage.bind(app);
      app.sendMessage = function wrappedSendMessage(...args) {
        b.sendMessageCalls += 1;
        return origSendMessage(...args);
      };
      b.wrappedMethods.push('sendMessage');
    } else if (b.sendMessageCalls === null) {
      b.unknownBridgeMethods.push('sendMessage');
    }

    if (hasUpdateModelContext) {
      b.updateModelContextCalls = 0;
      const origUpdate = app.updateModelContext.bind(app);
      app.updateModelContext = function wrappedUpdateModelContext(...args) {
        b.updateModelContextCalls += 1;
        return origUpdate(...args);
      };
      b.wrappedMethods.push('updateModelContext');
    } else if (b.updateModelContextCalls === null) {
      b.unknownBridgeMethods.push('updateModelContext');
    }

    if (hasCallServerTool) {
      b.callServerToolCalls = 0;
      const origCall = app.callServerTool.bind(app);
      app.callServerTool = function wrappedCallServerTool(...args) {
        b.callServerToolCalls += 1;
        return origCall(...args);
      };
      b.wrappedMethods.push('callServerTool');
    } else {
      b.callServerToolCalls = null;
      b.unknownBridgeMethods.push('callServerTool');
    }

    b.observable = hasSendMessage && hasUpdateModelContext && hasCallServerTool;

    app.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      updateEntryKindFromContext({ hostContext: ctx });
    };
    app.ontoolinput = (params) => {
      updateEntryKindFromContext({ toolMeta: params?._meta || params?.arguments || null });
    };
    app.onteardown = async () => {
      await destroy();
      return {};
    };
  }

  return {
    state,
    attachApp,
    doSnapshot,
    doHeartbeat,
    runRevCheck,
    doDesktopStatus,
    doOpenDesktop,
    doManualRelease,
    doRemount,
    runP1Experiment,
    abortP1,
    snapshotBridgeCounters,
    handleVisibilityChange,
    startPolling,
    stopPolling,
    destroy,
    renderMetrics,
    logLine,
    setBadge,
    setStatus,
    updateEntryKindFromContext,
    callMonitorRpc,
  };
}

function bootBrowser() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const ctrl = createProbeController();
  window.__HUB_R2_PROBE__ = ctrl;

  $('btnSnapshot')?.addEventListener('click', () => { void ctrl.doSnapshot({ bumpReqEpoch: true }); });
  $('btnHeartbeat')?.addEventListener('click', () => { void ctrl.doHeartbeat(); });
  $('btnP1')?.addEventListener('click', () => { void ctrl.runP1Experiment({ durationMs: 60_000, intervalMs: 5_000 }); });
  $('btnOpenDesktop')?.addEventListener('click', () => { void ctrl.doOpenDesktop(); });
  $('btnDesktopStatus')?.addEventListener('click', () => { void ctrl.doDesktopStatus(); });
  $('btnRemount')?.addEventListener('click', () => { void ctrl.doRemount(); });
  $('btnRelease')?.addEventListener('click', () => { void ctrl.doManualRelease('probe_manual_release'); });
  $('btnExportDiag')?.addEventListener('click', () => {
    void ctrl.callMonitorRpc('maintenance', { op: 'export_diagnostics' }).then((sc) => {
      ctrl.logLine(`export_diagnostics ok=${Boolean(sc?.ok)} hasDiagnostics=${Boolean(sc?.diagnostics)}`);
    });
  });
  $('btnPin')?.addEventListener('click', () => {
    const id = $('pinSelect')?.value || '';
    if (!id) {
      ctrl.logLine('Select a conversation ID to pin');
      return;
    }
    ctrl.state.followMode = 'pin';
    ctrl.state.pinnedId = id;
    void ctrl.doSnapshot({ followMode: 'pin', setPinnedConversationId: id, bumpReqEpoch: true });
  });
  $('btnFollowView')?.addEventListener('click', () => {
    ctrl.state.followMode = 'view';
    ctrl.state.pinnedId = null;
    void ctrl.doSnapshot({ followMode: 'view', setPinnedConversationId: null, bumpReqEpoch: true });
  });
  $('btnClearLog')?.addEventListener('click', () => {
    ctrl.state.logs = [];
    const el = $('probeLog');
    if (el) el.textContent = '';
  });

  const onVis = () => ctrl.handleVisibilityChange(document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('beforeunload', () => {
    document.removeEventListener('visibilitychange', onVis);
    void ctrl.destroy();
  });

  ctrl.renderMetrics();
  const app = new App({ name: 'context-cache-r2-probe', version: '2.0.0-probe' });
  ctrl.attachApp(app);

  app.connect(new PostMessageTransport())
    .then(async (initRes) => {
      ctrl.state.connected = true;
      if (initRes?.hostContext?.theme) applyDocumentTheme(initRes.hostContext.theme);
      ctrl.updateEntryKindFromContext({ hostContext: initRes?.hostContext });
      ctrl.setBadge('LIVE', 'ok');
      ctrl.logLine(`MCP Bridge connected host=${initRes?.hostInfo?.name || 'unknown'} entry=${ctrl.state.entryKindDisplay}`);
      await ctrl.doSnapshot({ explicitUserOpen: true, bumpReqEpoch: true });
      await ctrl.doDesktopStatus();
      ctrl.startPolling();
    })
    .catch((err) => {
      ctrl.setBadge('ERR', 'err');
      ctrl.setStatus(`Bridge error: ${err?.message || String(err)}`);
      ctrl.logLine(`Bridge connect failed: ${err?.message || String(err)}`);
    });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  bootBrowser();
}
