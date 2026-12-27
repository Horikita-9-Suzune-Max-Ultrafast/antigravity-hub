/**
 * Shared Antigravity Hub Monitor Controller (R2-2).
 *
 * Implements the formal Rev.1 §8.2 lifecycle contract:
 *  - mount(rootEl): scopes ALL DOM lookups to rootEl (zero document.getElementById leakage).
 *  - activate(): starts controlled visible polling, visibilitychange & ResizeObserver.
 *  - deactivate(): pauses timers and observers while keeping lightweight lease awareness.
 *  - dispose(): increments activeEpoch, aborts in-flight RPCs, removes all listeners, releases lease.
 *
 * Binds scroll container to hostAdapter.getScrollContainer(rootEl) || rootEl.querySelector('#workspaceViewport').
 * Handles all 6 Rev.1 §7.4 daemon states cleanly without auto-reviving user_shutdown.
 */
import { normalizeLang, tr } from './i18n.mjs';
import {
  esc,
  fmtElapsedMs,
  fmtK,
  fmtPct,
  fmtRatioPct,
  formatShortModel,
  getTimingDisplay,
  icon,
  setCnyPerUsd,
  setTokenNumberFormat,
} from './format.mjs';
import { applyPrefsPatch, flattenPrefsForUi, syncFieldRevs } from './prefs-sync.mjs';
import {
  DAEMON_STATE_NOTICES,
  clampOpenSelectMenus as clampOpenSelectMenusBase,
  positionSegIndicator as positionSegIndicatorEl,
  renderCustomSelectHtml as renderCustomSelectBase,
  renderMonitorHeader,
  setContextSegHighlight as setContextSegHighlightBase,
} from './shared-ui.mjs';
import { renderCostBreakdownModal } from './cost-modal.mjs';
import { renderContextView } from './views-context.mjs';
import { renderDetailsView } from './views-details.mjs';
import { renderStatsView } from './views-stats.mjs';
import { renderVaultView } from './views-vault.mjs';

function makeScopedQuery(getRoot) {
  return (id) => {
    const root = getRoot();
    if (!root || !id) return null;
    const safe = String(id).replace(/"/g, '\\"');
    return root.querySelector(`[id="${safe}"]`);
  };
}

export function createMonitorController({
  rootEl = null,
  transport,
  hostAdapter = {},
} = {}) {
  const isMcpHost = transport?.hostMode === 'mcp-app';
  const state = {
    lang: normalizeLang(hostAdapter.initialLanguage || 'zh-CN'),
    prefs: {
      theme: 'auto',
      language: 'zh-CN',
      tokenNumberFormat: 'en',
      followMode: 'view',
      pinnedConversationId: null,
      pollIntervalMs: 8000,
      idlePollIntervalMs: 20000,
      contextWarningPct: 75,
      syncPinSeq: 0,
      fieldRevs: {},
    },
    fieldRevs: {},
    hostTheme: hostAdapter.initialHostTheme || 'light',
    daemonStateCode: null,
    daemonStateMessage: null,
    userShutdownPaused: false,
    lastRev: '',
    lastError: null,
    activeConvId: null,
    snapshot: null,
    analysis: null,
    analysisConvId: null,
    history: null,
    historyOffset: 0,
    historyRows: [],
    vault: null,
    activeTab: 'context',
    stepsCollapsedBySession: {},
    stepsShowAllBySession: {},
    savedScrollTopByTab: {},
    alertsOpen: false,
    modelSimLimit: '',
    callsMode: 'timeline',
    callsOnlyMidTurn: true,
    callsOnlyDiag: false,
    callsAgentFilter: 'all',
    expandedCallUid: null,
    highlightStepIndex: null,
    statsRange: 'today',
    statsCurrency: 'USD',
    compareSessionId: null,
    selectedRelayConversationId: null,
    historySearch: '',
    historyModelFilter: '',
    historyOrderBy: 'transcript_mtime_ms',
    vaultSearch: '',
    vaultKind: '',
    openSelectId: null,
    openPopoverId: null,
    openModalId: null,
    costModalScope: 'filtered',
    lastFocusBeforeModal: null,
    desktopOpen: false,
  };

  let mountedRoot = null;
  let listenerAc = null;
  let inflightAc = null;
  let resizeObserver = null;
  let pollTimer = null;
  let heartbeatTimer = null;
  let mounted = false;
  let active = false;
  let disposed = false;
  let activeEpoch = 0;
  let refreshingManual = false;

  const $ = makeScopedQuery(() => mountedRoot);
  const t = (key, vars) => tr(state.lang, key, vars);
  const toast = (msg, tone) => hostAdapter.showToast?.(msg, tone);

  const getScrollContainer = () => {
    if (!mountedRoot) return null;
    if (typeof hostAdapter.getScrollContainer === 'function') {
      const injected = hostAdapter.getScrollContainer(mountedRoot);
      if (injected) return injected;
    }
    return mountedRoot.querySelector('#workspaceViewport') || mountedRoot.closest?.('#consoleWorkspace') || null;
  };

  function resolveEffectiveTheme() {
    const pref = state.prefs.theme;
    if (pref === 'dark' || pref === 'light') return pref;
    // 'auto' follows host context in MCP-App; defaults to 'light' on standalone desktop
    return isMcpHost && (state.hostTheme === 'dark' || state.hostTheme === 'light')
      ? state.hostTheme
      : 'light';
  }

  function applyThemeAndLang() {
    const effTheme = resolveEffectiveTheme();
    setTokenNumberFormat(state.prefs.tokenNumberFormat || 'en');
    setCnyPerUsd(state.prefs.cnyPerUsd || 7.2);
    if (typeof hostAdapter.onResolvedTheme === 'function') {
      hostAdapter.onResolvedTheme(effTheme, state.prefs.theme);
    } else if (mountedRoot) {
      mountedRoot.dataset.theme = effTheme;
      document.documentElement.dataset.theme = effTheme;
      if (state.prefs.theme === 'light' || state.prefs.theme === 'dark') {
        document.documentElement.dataset.themeOverride = 'true';
      } else {
        delete document.documentElement.dataset.themeOverride;
      }
    }
    if (mountedRoot) {
      mountedRoot.querySelectorAll('[data-i18n]').forEach((el) => {
        const k = el.getAttribute('data-i18n');
        if (k) el.textContent = t(k);
      });
    }
    const hs = $('historySearchInput');
    if (hs) hs.placeholder = t('stats.historySearchPlaceholder');
    const vs = $('vaultSearchInput');
    if (vs) vs.placeholder = t('vault.searchPlaceholder');
    const thSvg = $('headerThemeSvg');
    if (thSvg) thSvg.innerHTML = `<use href="#${effTheme === 'dark' ? 'ico-sun' : 'ico-moon'}"/>`;
    const numFmtBtn = $('statsNumFmtBtn');
    if (numFmtBtn) {
      numFmtBtn.textContent = state.prefs.tokenNumberFormat === 'zh' ? t('stats.numFmtZh') : t('stats.numFmtEn');
      numFmtBtn.title = t('stats.numFmtTitle');
    }
  }

  function clampOpenSelectMenus() {
    clampOpenSelectMenusBase(mountedRoot, state);
  }

  function setContextSegHighlight(segId) {
    if (!mountedRoot) return;
    setContextSegHighlightBase($, segId);
  }

  function renderCustomSelectHtml(opts) {
    return renderCustomSelectBase(state, opts);
  }

  function positionSegIndicator(navId, indId) {
    positionSegIndicatorEl($(navId), $(indId));
  }

  function positionAllIndicators() {
    if (!mountedRoot || !active) return;
    positionSegIndicator('mainSegNav', 'mainSegIndicator');
    if (state.activeTab === 'calls') {
      positionSegIndicator('callsModeNav', 'callsModeIndicator');
    }
  }

  function renderHeader(snap) {
    renderMonitorHeader({
      $,
      rootEl: mountedRoot,
      state,
      snap,
      t,
      canSyncPinAll: Boolean(transport?.canSyncPinAll),
    });
  }

  function renderAll() {
    if (!mountedRoot || disposed) return;
    applyThemeAndLang();
    const snap = state.snapshot;
    const cur = snap?.current || null;
    const handoff = snap?.handoff || null;

    renderHeader(snap);

    mountedRoot.querySelectorAll('#mainSegNav [data-tab]').forEach((b) => {
      const isAct = b.dataset.tab === state.activeTab;
      b.dataset.active = String(isAct);
      b.setAttribute('aria-selected', String(isAct));
    });
    ['context', 'calls', 'stats', 'vault'].forEach((tab) => {
      $(`panel-${tab}`)?.classList.toggle('hidden', state.activeTab !== tab);
    });

    if (state.activeTab === 'context') {
      renderContextView({ $, state, cur, handoff, analysis: state.analysis, t, renderCustomSelectHtml });
    } else if (state.activeTab === 'calls') {
      renderDetailsView({ $, state, cur, analysis: state.analysis, t, renderCustomSelectHtml });
    } else if (state.activeTab === 'stats') {
      const mergedHistory = state.history ? { ...state.history, sessions: state.historyRows } : null;
      renderStatsView({ $, state, cur, handoff, history: mergedHistory, indexing: snap?.indexing, t, renderCustomSelectHtml });
    } else if (state.activeTab === 'vault') {
      renderVaultView({ $, state, vault: state.vault, t, renderCustomSelectHtml });
      // Inject Vault CRUD + Capsule controls when running inside authorized MCP-App host
      if (transport?.canWriteVault && typeof hostAdapter.enhanceVaultPanel === 'function') {
        hostAdapter.enhanceVaultPanel({ rootEl: mountedRoot, $, state, vault: state.vault, t });
      }
    }

    if (state.openModalId === 'costBreakdownModal') {
      const isSess = state.costModalScope === 'session';
      renderCostBreakdownModal({
        $,
        state,
        breakdown: isSess ? state.analysis?.costBreakdown : state.history?.summaryBento?.costBreakdown,
        summary: isSess ? cur : state.history?.summaryBento,
        cur,
        t,
      });
    }

    hostAdapter.onAfterRender?.({ cur, handoff, snap, state });
    positionAllIndicators();
    if (state.openSelectId) requestAnimationFrame(() => clampOpenSelectMenus());
  }

  function handleRpcError(err) {
    const code = err?.code || null;
    if (code && DAEMON_STATE_NOTICES[code]) {
      state.daemonStateCode = code;
      state.daemonStateMessage = err?.message || code;
      if (code === 'DAEMON_USER_SHUTDOWN') {
        state.userShutdownPaused = true;
        stopTimers();
      }
      if (DAEMON_STATE_NOTICES[code].pausePolling) {
        stopTimers();
      }
      renderHeader(state.snapshot);
      return;
    }
    state.lastError = err?.message || String(err);
    renderHeader(state.snapshot);
  }

  function makeSignal() {
    if (!inflightAc) inflightAc = new AbortController();
    return inflightAc.signal;
  }

  async function refreshSnapshot({ force = false, explicitUserOpen = false } = {}) {
    if (disposed || !mounted) return;
    if (state.userShutdownPaused && !explicitUserOpen) return;
    const myEpoch = activeEpoch;
    const args = {};
    if (!force && state.lastRev) args.lastRev = state.lastRev;
    if (state.prefs.followMode === 'pin' && state.prefs.pinnedConversationId) {
      args.conversationId = state.prefs.pinnedConversationId;
    }
    if (explicitUserOpen) args.explicitUserOpen = true;
    try {
      const snap = await transport.getSnapshot(args, { signal: makeSignal() });
      if (disposed || myEpoch !== activeEpoch) return;
      state.lastError = null;
      state.daemonStateCode = null;
      state.userShutdownPaused = false;
      if (snap?.unchanged) return;
      state.snapshot = snap;
      state.lastRev = snap?.rev || snap?.viewRev || '';
      if (typeof snap?.desktopOpen === 'boolean') state.desktopOpen = snap.desktopOpen;
      if (snap?.prefs) {
        syncFieldRevs(state, snap.prefs);
        state.prefs = flattenPrefsForUi(state.prefs, snap.prefs, { isMcpHost });
        state.lang = normalizeLang(state.prefs.language);
        if (state.prefs.statsCurrency === 'CNY' || state.prefs.statsCurrency === 'USD') {
          state.statsCurrency = state.prefs.statsCurrency;
        }
      }
      const nextConvId = snap?.current?.conversationId || null;
      const convChanged = nextConvId !== state.activeConvId;
      state.activeConvId = nextConvId;
      renderAll();
      if (nextConvId && (convChanged || state.activeTab === 'calls' || !state.analysis)) {
        await refreshAnalysis(nextConvId, { force });
      }
    } catch (err) {
      if (disposed || myEpoch !== activeEpoch || err?.code === 'ABORTED' || err?.name === 'AbortError') return;
      handleRpcError(err);
    }
  }

  async function refreshAnalysis(convId = state.activeConvId, { force = false } = {}) {
    if (!convId || disposed) return;
    const myEpoch = activeEpoch;
    try {
      const res = await transport.getAnalysis(
        { conversationId: convId, force, onlyMidTurn: state.callsOnlyMidTurn },
        { signal: makeSignal() }
      );
      if (disposed || myEpoch !== activeEpoch) return;
      if (convId === state.activeConvId) {
        state.analysis = res;
        state.analysisConvId = convId;
        renderAll();
      }
    } catch (err) {
      if (disposed || myEpoch !== activeEpoch || err?.code === 'ABORTED' || err?.name === 'AbortError') return;
      handleRpcError(err);
    }
  }

  async function refreshHistory({ append = false } = {}) {
    if (disposed) return;
    const myEpoch = activeEpoch;
    const offset = append ? state.historyRows.length : 0;
    try {
      const res = await transport.getHistory(
        {
          range: state.statsRange,
          search: state.historySearch,
          model: state.historyModelFilter,
          orderBy: state.historyOrderBy,
          limit: 30,
          offset,
        },
        { signal: makeSignal() }
      );
      if (disposed || myEpoch !== activeEpoch) return;
      state.history = res;
      state.historyRows = append ? [...state.historyRows, ...(res.sessions || [])] : res.sessions || [];
      state.historyOffset = state.historyRows.length;
      renderAll();
    } catch (err) {
      if (disposed || myEpoch !== activeEpoch || err?.code === 'ABORTED' || err?.name === 'AbortError') return;
      handleRpcError(err);
    }
  }

  async function refreshVault() {
    if (disposed) return;
    const myEpoch = activeEpoch;
    try {
      const res = await transport.getVault(
        { query: state.vaultSearch, kind: state.vaultKind || undefined, limit: 50 },
        { signal: makeSignal() }
      );
      if (disposed || myEpoch !== activeEpoch) return;
      state.vault = res;
      renderAll();
    } catch (err) {
      if (disposed || myEpoch !== activeEpoch || err?.code === 'ABORTED' || err?.name === 'AbortError') return;
      handleRpcError(err);
    }
  }

  async function updatePrefs(patch) {
    try {
      const res = await applyPrefsPatch({
        state,
        patch,
        managePrefs: (args) => transport.managePrefs(args),
        fetchLatestPrefs: () => transport.getSnapshot({ force: true }),
        isMcpHost,
        normalizeLangFn: normalizeLang,
      });
      await refreshSnapshot({ force: true });
      if (state.activeTab === 'stats') await refreshHistory({ append: false });
      return res;
    } catch (err) {
      toast(t('toast.error', { msg: err?.message || String(err) }), 'error');
      if (err?.code === 'PREFS_CONFLICT' || err?.code === 'PREFS_REVISION_REQUIRED') {
        void refreshSnapshot({ force: true });
      }
      throw err;
    }
  }

  async function applyFollowModeUpdate(nextMode, nextPinnedId, { switchToContext = false } = {}) {
    const prevMode = state.prefs.followMode;
    const prevPinnedId = state.prefs.pinnedConversationId;
    const pinned = nextMode === 'pin' ? (nextPinnedId ?? null) : null;
    state.prefs.followMode = nextMode;
    state.prefs.pinnedConversationId = pinned;
    const patch = isMcpHost
      ? { defaultFollowMode: nextMode, mcpPinnedConversationId: pinned }
      : { followMode: nextMode, pinnedConversationId: pinned };
    try {
      const res = await updatePrefs(patch);
      if (switchToContext) {
        switchTab('context');
        const targetCid = pinned || state.activeConvId;
        if (targetCid) await refreshAnalysis(targetCid, { force: true });
      }
      return res;
    } catch {
      state.prefs.followMode = prevMode;
      state.prefs.pinnedConversationId = prevPinnedId;
      renderAll();
      return null;
    }
  }

  async function syncPinAll(conversationId, followMode = 'pin') {
    if (!transport?.canSyncPinAll) return null;
    try {
      const res = await transport.syncPinAll({
        conversationId: conversationId ?? null,
        followMode,
        baseSyncSeq: Number(state.prefs.syncPinSeq || 0),
      });
      if (res?.syncPinSeq != null) state.prefs.syncPinSeq = Number(res.syncPinSeq);
      toast(state.lang === 'en-US' ? 'Synced session across Desktop & Panel' : '已同步当前会话到桌面与面板', 'success');
      await refreshSnapshot({ force: true });
      return res;
    } catch (err) {
      toast(err?.message || String(err), 'error');
      if (err?.code === 'SYNC_PIN_CONFLICT') void refreshSnapshot({ force: true });
      return null;
    }
  }

  function stopTimers() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
  }

  function startTimers() {
    stopTimers();
    if (!active || disposed || state.userShutdownPaused) return;
    const intervalMs = Math.max(3000, Number(state.prefs.pollIntervalMs || 8000));
    pollTimer = setInterval(() => {
      if (!active || disposed || document.visibilityState === 'hidden' || state.userShutdownPaused) return;
      void refreshSnapshot({ force: false });
    }, intervalMs);
    if (isMcpHost && typeof transport.heartbeat === 'function') {
      const handleHeartbeatErrCode = (code) => {
        if (code === 'DAEMON_USER_SHUTDOWN') {
          state.userShutdownPaused = true;
          state.daemonStateCode = 'DAEMON_USER_SHUTDOWN';
          stopTimers();
          renderAll();
          return;
        }
        if (
          (code === 'LEASE_EXPIRED' || code === 'DAEMON_OFFLINE' || code === 'DAEMON_DISCONNECTED') &&
          active && !disposed && !state.userShutdownPaused && document.visibilityState !== 'hidden'
        ) {
          void refreshSnapshot({ force: true });
        }
      };
      heartbeatTimer = setInterval(() => {
        if (disposed || state.userShutdownPaused || document.visibilityState === 'hidden') return;
        void transport.heartbeat({ visible: true }).then((res) => {
          if (res?.code) {
            handleHeartbeatErrCode(res.code);
          } else if (typeof res?.desktopOpen === 'boolean') {
            state.desktopOpen = res.desktopOpen;
          }
        }).catch((err) => {
          handleHeartbeatErrCode(err?.code || null);
        });
      }, 10_000);
    }
    if (typeof ResizeObserver !== 'undefined' && mountedRoot) {
      resizeObserver = new ResizeObserver(() => positionAllIndicators());
      resizeObserver.observe(mountedRoot);
    }
  }

  async function openCostBreakdownModal(scope = 'filtered') {
    state.lastFocusBeforeModal = document.activeElement;
    state.costModalScope = scope === 'session' ? 'session' : 'filtered';
    state.openModalId = 'costBreakdownModal';
    state.openSelectId = null;
    const el = $('costBreakdownModal');
    if (el) el.dataset.open = 'true';
    renderAll();
    el?.querySelector('[data-close-modal]')?.focus?.();
    if (state.costModalScope === 'filtered' && !state.history) {
      await refreshHistory({ append: false });
    } else if (state.costModalScope === 'session' && state.activeConvId && state.analysisConvId !== state.activeConvId) {
      await refreshAnalysis(state.activeConvId, { force: false });
    }
  }

  function closeCostBreakdownModal() {
    if (!state.openModalId) return;
    const el = $(state.openModalId);
    if (el) el.dataset.open = 'false';
    state.openModalId = null;
    state.lastFocusBeforeModal?.focus?.();
    state.lastFocusBeforeModal = null;
  }

  function toggleStatsCurrency() {
    const prev = state.statsCurrency === 'CNY' ? 'CNY' : 'USD';
    const next = prev === 'CNY' ? 'USD' : 'CNY';
    state.statsCurrency = next;
    state.prefs.statsCurrency = next;
    renderAll();
    void updatePrefs({ statsCurrency: next }).catch(() => {
      state.statsCurrency = prev;
      state.prefs.statsCurrency = prev;
      renderAll();
    });
  }

  function switchTab(tab) {
    const valid = ['context', 'calls', 'stats', 'vault'];
    const next = valid.includes(tab) ? tab : 'context';
    const vp = getScrollContainer();
    if (vp) state.savedScrollTopByTab[state.activeTab] = vp.scrollTop;
    state.activeTab = next;
    renderAll();
    if (vp && typeof state.savedScrollTopByTab[next] === 'number') {
      vp.scrollTop = state.savedScrollTopByTab[next];
    }
    if (next === 'calls' && state.activeConvId) void refreshAnalysis(state.activeConvId, { force: false });
    if (next === 'stats') void refreshHistory({ append: false });
    if (next === 'vault') void refreshVault();
  }

  function bindScopedEvents() {
    if (!mountedRoot) return;
    listenerAc?.abort();
    listenerAc = new AbortController();
    const { signal } = listenerAc;

    mountedRoot.addEventListener('click', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;

      if (!target.closest('.elapsed-pill-wrap')) {
        $('elapsedHelpPopover')?.classList.add('hidden');
        $('elapsedHelpBtn')?.setAttribute('aria-expanded', 'false');
      }

      if (target.closest('[data-close-modal="costBreakdownModal"]') || (state.openModalId === 'costBreakdownModal' && target === $('costBreakdownModal'))) {
        closeCostBreakdownModal();
        return;
      }
      if (target.closest('[data-action="open-cost-breakdown"]')) {
        void openCostBreakdownModal('filtered');
        return;
      }
      if (target.closest('[data-action="open-session-cost-breakdown"]')) {
        void openCostBreakdownModal('session');
        return;
      }
      if (target.closest('[data-action="toggle-cost-currency"]')) {
        toggleStatsCurrency();
        return;
      }
      const costJump = target.closest('[data-cost-jump-conv]');
      if (costJump) {
        const cid = costJump.dataset.costJumpConv;
        closeCostBreakdownModal();
        if (cid) {
          void applyFollowModeUpdate('pin', cid, { switchToContext: true });
        }
        return;
      }

      const tabBtn = target.closest('#mainSegNav [data-tab]');
      if (tabBtn) {
        switchTab(tabBtn.dataset.tab);
        return;
      }

      const modeBtn = target.closest('#followModeSeg [data-mode]');
      if (modeBtn) {
        const nextMode = modeBtn.dataset.mode;
        void applyFollowModeUpdate(nextMode, nextMode === 'pin' ? state.activeConvId : null);
        return;
      }

      const cModeBtn = target.closest('#callsModeNav [data-cmode]');
      if (cModeBtn) {
        state.callsMode = cModeBtn.dataset.cmode;
        state.highlightStepIndex = null;
        renderAll();
        return;
      }

      const rangeBtn = target.closest('#statsRangeNav [data-range]');
      if (rangeBtn) {
        state.statsRange = rangeBtn.dataset.range;
        void refreshHistory({ append: false });
        return;
      }

      const selToggle = target.closest('[data-select-toggle]');
      if (selToggle) {
        const id = selToggle.dataset.selectToggle;
        state.openSelectId = state.openSelectId === id ? null : id;
        if (id === 'sessionSelect') {
          renderHeader(state.snapshot);
          if (state.openSelectId) requestAnimationFrame(() => clampOpenSelectMenus());
        } else {
          renderAll();
        }
        return;
      }

      const selPick = target.closest('[data-select-pick]');
      if (selPick) {
        const id = selPick.dataset.selectPick;
        const val = selPick.dataset.selectVal;
        state.openSelectId = null;
        if (id === 'sessionSelect') {
          if (val === '__open_all_history__') switchTab('stats');
          else if (val === '__sync_pin_all__') void syncPinAll(state.activeConvId, state.prefs.followMode === 'pin' ? 'pin' : 'view');
          else if (val === '__mode_view__' || val === '__mode_recent__') {
            const fm = val === '__mode_view__' ? 'view' : 'recent';
            void applyFollowModeUpdate(fm, null);
          } else {
            void applyFollowModeUpdate('pin', val);
          }
        } else if (id === 'callsAgent') {
          state.callsAgentFilter = val;
          renderAll();
        } else if (id === 'historyModel') {
          state.historyModelFilter = val;
          void refreshHistory({ append: false });
        } else if (id === 'historySort') {
          state.historyOrderBy = val;
          void refreshHistory({ append: false });
        } else if (id === 'vaultKind') {
          state.vaultKind = val;
          void refreshVault();
        } else if (id === 'modelSim' || id === 'ctxModelSim') {
          state.modelSimLimit = val;
          renderAll();
        }
        return;
      }

      if (target.closest('#refreshBtn')) {
        if (refreshingManual) return;
        refreshingManual = true;
        const svg = $('refreshSvg');
        if (svg) {
          svg.classList.remove('spin-once');
          void svg.offsetWidth;
          svg.classList.add('spin-once');
        }
        void (async () => {
          try {
            await refreshSnapshot({ force: true });
            if (state.activeTab === 'stats') await refreshHistory({ append: false });
            if (state.activeTab === 'vault') await refreshVault();
            toast(t('toast.refreshed'), 'success');
          } finally {
            refreshingManual = false;
          }
        })();
        return;
      }
      if (target.closest('#headerThemeBtn')) {
        const prevTheme = state.prefs.theme;
        const nextTheme = resolveEffectiveTheme() === 'dark' ? 'light' : 'dark';
        state.prefs.theme = nextTheme;
        applyThemeAndLang();
        void updatePrefs({ theme: nextTheme }).catch(() => {
          state.prefs.theme = prevTheme;
          applyThemeAndLang();
        });
        return;
      }
      if (target.closest('#statsNumFmtBtn') || target.closest('[data-action="toggle-num-fmt"]')) {
        const prevFmt = state.prefs.tokenNumberFormat === 'zh' ? 'zh' : 'en';
        const nextFmt = prevFmt === 'zh' ? 'en' : 'zh';
        state.prefs.tokenNumberFormat = nextFmt;
        setTokenNumberFormat(nextFmt);
        renderAll();
        void updatePrefs({ tokenNumberFormat: nextFmt }).catch(() => {
          state.prefs.tokenNumberFormat = prevFmt;
          setTokenNumberFormat(prevFmt);
          renderAll();
        });
        return;
      }
      if (target.closest('#elapsedHelpBtn')) {
        ev.stopPropagation();
        const pop = $('elapsedHelpPopover');
        const btn = $('elapsedHelpBtn');
        const willOpen = pop?.classList.contains('hidden');
        pop?.classList.toggle('hidden', !willOpen);
        btn?.setAttribute('aria-expanded', String(Boolean(willOpen)));
        return;
      }
      if (target.closest('#ctxRelayHopBadge')) {
        switchTab('stats');
        requestAnimationFrame(() => {
          $('statsRelayCard')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        });
        return;
      }
      if (target.closest('#openSettingsBtn') || target.closest('#ctxLimitEditBtn')) {
        hostAdapter.onOpenSettings?.();
        return;
      }
      if (target.closest('#jumpCallsBtn')) {
        switchTab('calls');
        return;
      }
      if (target.closest('#alertBtn')) {
        state.alertsOpen = !state.alertsOpen;
        renderHeader(state.snapshot);
        return;
      }
      if (target.closest('#alertsCloseBtn')) {
        state.alertsOpen = false;
        renderHeader(state.snapshot);
        return;
      }
      if (target.closest('#ctxStepsToggle')) {
        if (state.activeConvId) {
          state.stepsCollapsedBySession[state.activeConvId] = !state.stepsCollapsedBySession[state.activeConvId];
          renderAll();
        }
        return;
      }
      if (target.closest('#ctxStepsShowAllBtn')) {
        if (state.activeConvId) {
          state.stepsShowAllBySession[state.activeConvId] = !state.stepsShowAllBySession[state.activeConvId];
          renderAll();
        }
        return;
      }
      if (target.closest('#onlyMidTurnBtn')) {
        state.callsOnlyMidTurn = !state.callsOnlyMidTurn;
        if (state.activeConvId) void refreshAnalysis(state.activeConvId, { force: true });
        return;
      }
      if (target.closest('#onlyDiagBtn')) {
        state.callsOnlyDiag = !state.callsOnlyDiag;
        renderAll();
        return;
      }
      if (target.closest('#statsCurrencyBtn')) {
        toggleStatsCurrency();
        return;
      }
      if (target.closest('#historyRescanBtn')) {
        void (async () => {
          await refreshSnapshot({ force: true });
          await refreshHistory({ append: false });
        })();
        return;
      }
      if (target.closest('#statsHistoryLoadMoreBtn')) {
        void refreshHistory({ append: true });
        return;
      }
      const unpinBtn = target.closest('[data-action="unpin-follow"]');
      if (unpinBtn) {
        void applyFollowModeUpdate('view', null);
        return;
      }
      const restartBtn = target.closest('[data-action="restart-daemon"]');
      if (restartBtn) {
        state.userShutdownPaused = false;
        state.daemonStateCode = null;
        void refreshSnapshot({ force: true, explicitUserOpen: true }).then(() => startTimers());
        return;
      }
      const vaultCopy = target.closest('[data-vault-copy]');
      if (vaultCopy) {
        const vid = vaultCopy.dataset.vaultCopy;
        const item = (state.vault?.items || []).find((x) => x.id === vid);
        if (item) {
          const text = [item.title, item.snippet].filter(Boolean).join('\n\n');
          navigator.clipboard?.writeText?.(text).then(
            () => toast(t('toast.copied'), 'success'),
            () => {}
          );
        }
        return;
      }
      const cmpBtn = target.closest('[data-hist-compare], [data-history-conv]');
      if (cmpBtn) {
        state.compareSessionId = cmpBtn.dataset.histCompare || cmpBtn.dataset.historyConv;
        renderAll();
        return;
      }
      const pinHistBtn = target.closest('[data-hist-pin]');
      if (pinHistBtn) {
        const cid = pinHistBtn.dataset.histPin;
        if (cid) void applyFollowModeUpdate('pin', cid, { switchToContext: true });
        return;
      }
      const relayNode = target.closest('[data-relay-conv-id], [data-relay-conv]');
      if (relayNode) {
        const cid = relayNode.dataset.relayConvId || relayNode.dataset.relayConv;
        state.selectedRelayConversationId = cid;
        state.compareSessionId = cid;
        renderAll();
        return;
      }
      const alertRow = target.closest('[data-alert-uid], [data-alert-step]');
      if (alertRow) {
        const uid = alertRow.dataset.alertUid || null;
        const step = alertRow.dataset.alertStep !== '' && alertRow.dataset.alertStep != null ? Number(alertRow.dataset.alertStep) : null;
        if (uid || step != null) {
          state.alertsOpen = false;
          state.activeTab = 'calls';
          state.callsMode = 'timeline';
          state.expandedCallUid = uid;
          state.highlightStepIndex = step;
          renderAll();
          if (state.activeConvId && !state.analysis) void refreshAnalysis(state.activeConvId, { force: false });
          if (step != null) toast(t('toast.jumpedStep', { step }), 'info');
          requestAnimationFrame(() => {
            mountedRoot?.querySelector('.jump-highlight-pulse')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          });
        }
        return;
      }
      const jumpGrowth = target.closest('[data-jump-growth-step]');
      if (jumpGrowth) {
        const step = Number(jumpGrowth.dataset.jumpGrowthStep);
        const uid = jumpGrowth.dataset.jumpGrowthUid || null;
        state.callsMode = 'growth';
        state.expandedCallUid = uid;
        state.highlightStepIndex = step;
        renderAll();
        toast(t('toast.jumpedStep', { step }), 'info');
        requestAnimationFrame(() => {
          mountedRoot?.querySelector('.jump-highlight-pulse')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        });
        return;
      }
      const callRow = target.closest('[data-call-uid]');
      if (callRow && !target.closest('button')) {
        const uid = callRow.dataset.callUid;
        const vp = getScrollContainer();
        const prevScrollTop = vp ? vp.scrollTop : null;
        const prevTopOffset = callRow.getBoundingClientRect().top;
        state.expandedCallUid = state.expandedCallUid === uid ? null : uid;
        state.highlightStepIndex = null;
        renderDetailsView({ $, state, cur: state.snapshot?.current || null, analysis: state.analysis, t, renderCustomSelectHtml });
        if (vp && prevScrollTop != null) {
          vp.scrollTop = prevScrollTop;
          const safeUid = String(uid).replace(/"/g, '\\"');
          const nextRow = mountedRoot?.querySelector(`[data-call-uid="${safeUid}"]`);
          if (nextRow) {
            const delta = nextRow.getBoundingClientRect().top - prevTopOffset;
            if (Math.abs(delta) > 1) vp.scrollTop = Math.max(0, vp.scrollTop + delta);
          }
        }
        return;
      }

      if (state.openSelectId) {
        state.openSelectId = null;
        renderAll();
      }
    }, { signal });

    mountedRoot.addEventListener('mouseover', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      const segEl = target?.closest('#ctxSegBar .ctx-seg[data-seg-id], #ctxBreakdownList .ctx-row[data-seg-id]');
      if (segEl) setContextSegHighlight(segEl.dataset.segId);
    }, { signal });

    mountedRoot.addEventListener('mouseout', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      const related = ev.relatedTarget instanceof Element ? ev.relatedTarget : null;
      if (
        target?.closest('#ctxSegBar .ctx-seg[data-seg-id], #ctxBreakdownList .ctx-row[data-seg-id]') &&
        !related?.closest('#ctxSegBar .ctx-seg[data-seg-id], #ctxBreakdownList .ctx-row[data-seg-id]')
      ) {
        setContextSegHighlight(null);
      }
    }, { signal });

    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape' || !active || disposed) return;
      if (state.openModalId) {
        closeCostBreakdownModal();
      } else if (state.openSelectId) {
        state.openSelectId = null;
        renderAll();
      } else if (!$('elapsedHelpPopover')?.classList.contains('hidden')) {
        $('elapsedHelpPopover')?.classList.add('hidden');
        $('elapsedHelpBtn')?.setAttribute('aria-expanded', 'false');
      } else if (state.alertsOpen) {
        state.alertsOpen = false;
        renderHeader(state.snapshot);
      }
    }, { signal });

    let searchTimer = null;
    mountedRoot.addEventListener('input', (ev) => {
      const target = ev.target instanceof HTMLInputElement ? ev.target : null;
      if (!target) return;
      if (target.id === 'historySearchInput') {
        state.historySearch = target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => void refreshHistory({ append: false }), 220);
      } else if (target.id === 'vaultSearchInput') {
        state.vaultSearch = target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => void refreshVault(), 220);
      }
    }, { signal });

    document.addEventListener('visibilitychange', () => {
      if (!active || disposed) return;
      if (document.visibilityState === 'visible') {
        activeEpoch += 1;
        void refreshSnapshot({ force: false });
      }
    }, { signal });
  }

  function mount(el = rootEl) {
    if (!el) throw new Error('createMonitorController.mount requires a rootEl');
    mountedRoot = el;
    mounted = true;
    disposed = false;
    bindScopedEvents();
    renderAll();
    return api;
  }

  function activate() {
    if (disposed || !mounted) return api;
    active = true;
    activeEpoch += 1;
    void refreshSnapshot({ force: false });
    if (state.activeTab === 'stats' && !state.history) void refreshHistory({ append: false });
    if (state.activeTab === 'vault' && !state.vault) void refreshVault();
    startTimers();
    requestAnimationFrame(() => positionAllIndicators());
    return api;
  }

  function deactivate() {
    active = false;
    stopTimers();
    if (inflightAc) {
      inflightAc.abort();
      inflightAc = null;
    }
    return api;
  }

  function dispose() {
    if (disposed) return api;
    disposed = true;
    active = false;
    activeEpoch += 1;
    stopTimers();
    if (inflightAc) {
      inflightAc.abort();
      inflightAc = null;
    }
    if (listenerAc) {
      listenerAc.abort();
      listenerAc = null;
    }
    try {
      void transport?.release?.('panel_unmount');
    } catch { /* best-effort */ }
    mountedRoot = null;
    mounted = false;
    return api;
  }

  const api = {
    mount,
    activate,
    deactivate,
    dispose,
    refresh: (opts) => refreshSnapshot(opts),
    refreshHistory,
    refreshVault,
    switchTab,
    updatePrefs,
    syncPinAll,
    handleHostThemeChange(nextTheme) {
      if (nextTheme === 'dark' || nextTheme === 'light') {
        state.hostTheme = nextTheme;
        if (state.prefs.theme === 'auto') renderAll();
      }
    },
    setLang(lang) {
      state.lang = normalizeLang(lang);
      state.prefs.language = state.lang;
      renderAll();
    },
    getState: () => ({ ...state, active, mounted, disposed, activeEpoch }),
    getScrollContainer,
  };

  if (rootEl) mount(rootEl);
  return api;
}
