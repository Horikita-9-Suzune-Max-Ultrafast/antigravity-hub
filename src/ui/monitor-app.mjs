/*
 * Antigravity Hub Standalone Monitor Production Controller (R1-B)
 * - Strictly wired to 6-tool offline whitelist backend RPC (zero Mock, zero external assets)
 * - Full v1.0.1 visual parity, tri-state cache, 4-state pricing, privacy-safe attribution
 * - Three-state native WebView2 window bridge (Console <-> MiniBar <-> Orb)
 * - Zero idle rAF loops; preserves tab, filters, scroll & collapse state across transitions
 */
import { bindNativeDragSurface, computeMiniBarFitPlan, postHostWindowMsg } from './modules/native-chrome.mjs';
import { normalizeLang, tr } from './monitor/i18n.mjs';
import {
  esc,
  fmtElapsedMs,
  fmtK,
  fmtPct,
  fmtRatioPct,
  formatShortModel,
  getTimingDisplay,
  icon,
  normalizeMiniBarModules,
  setCnyPerUsd,
  setTokenNumberFormat,
} from './monitor/format.mjs';
import { applyPrefsPatch, flattenPrefsForUi, syncFieldRevs } from './monitor/prefs-sync.mjs';
import { createMonitorRpc } from './monitor/rpc.mjs';
import {
  clampOpenSelectMenus,
  positionSegIndicator as positionSegIndicatorEl,
  renderCustomSelectHtml as renderCustomSelectBase,
  renderMonitorHeader,
  setContextSegHighlight as setContextSegHighlightBase,
} from './monitor/shared-ui.mjs';
import { renderCostBreakdownModal } from './monitor/cost-modal.mjs';
import { renderContextView } from './monitor/views-context.mjs';
import { renderDetailsView } from './monitor/views-details.mjs';
import { renderStatsView } from './monitor/views-stats.mjs';
import { renderVaultView } from './monitor/views-vault.mjs';
import { renderSettingsModal } from './monitor/settings-modal.mjs';

const params = new URLSearchParams(window.location.search);
const TOKEN = params.get('token') || '';
const IS_NATIVE = params.get('native') === '1';
const INITIAL_MODE_PARAM = params.get('mode');
const CLIENT_ID = `hub-mon-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const rpc = createMonitorRpc({ token: TOKEN });

const state = {
  lang: 'zh-CN',
  prefs: {
    followMode: 'view',
    pinnedConversationId: null,
    pollIntervalMs: 8000,
    idlePollIntervalMs: 20000,
    theme: 'light',
    language: 'zh-CN',
    tokenNumberFormat: 'en',
    miniBarModules: ['context', 'cache', 'elapsed', 'tps', 'model'],
    miniBarWidth: 744,
    contextWarningPct: 75,
    popout: {
      windowMode: 'console',
      size: '560x760',
      position: null,
      miniBarPosition: null,
      orbPosition: null,
      alwaysOnTop: true,
      maximized: false,
    },
  },
  windowMode:
    INITIAL_MODE_PARAM === 'minibar' || INITIAL_MODE_PARAM === 'orb' || INITIAL_MODE_PARAM === 'console'
      ? INITIAL_MODE_PARAM
      : 'console',
  windowPinned: true,
  windowMaximized: false,
  lastRev: '',
  lastError: null,
  lastSavedBoundsKey: '',
  lastUiAppliedSignal: '',
  lastOrbSig: '',
  lastOrbTip: '',
  activeConvId: null,

  snapshot: null,
  analysis: null,
  analysisConvId: null,
  history: null,
  historyOffset: 0,
  historyRows: [],
  vault: null,
  maintStatus: null,
  maintDiagJson: '',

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
  contextMenuOpen: false,
};

const $ = (id) => document.getElementById(id);
const t = (key, vars) => tr(state.lang, key, vars);

let toastTimer = null;
function hideToast() {
  clearTimeout(toastTimer);
  toastTimer = null;
  const el = $('toast');
  if (el) el.dataset.show = 'false';
}

function showToast(msg) {
  const el = $('toast');
  if (!el || state.windowMode === 'minibar' || state.windowMode === 'orb') return;
  el.textContent = String(msg || '');
  el.dataset.show = 'true';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.dataset.show = 'false';
  }, 2200);
}

async function copyText(text) {
  const val = String(text || '');
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(val);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = val;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function renderCustomSelectHtml(opts) {
  return renderCustomSelectBase(state, opts);
}

// ==================== Static i18n & Theme ====================
const darkMediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;

function resolveEffectiveTheme() {
  const pref = state.prefs.theme;
  if (pref === 'dark' || pref === 'light') return pref;
  if (darkMediaQuery && darkMediaQuery.matches) return 'dark';
  return 'light';
}

if (darkMediaQuery) {
  const onSchemeChange = () => {
    if (state.prefs.theme === 'auto') applyThemeAndLang();
  };
  if (typeof darkMediaQuery.addEventListener === 'function') {
    darkMediaQuery.addEventListener('change', onSchemeChange);
  }
}

function applyThemeAndLang() {
  const effTheme = resolveEffectiveTheme();
  setTokenNumberFormat(state.prefs.tokenNumberFormat || 'en');
  setCnyPerUsd(state.prefs.cnyPerUsd || 7.2);
  document.documentElement.dataset.theme = effTheme;
  if (state.prefs.theme === 'light' || state.prefs.theme === 'dark') {
    document.documentElement.dataset.themeOverride = 'true';
  } else {
    delete document.documentElement.dataset.themeOverride;
  }
  document.documentElement.lang = state.lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const k = el.getAttribute('data-i18n');
    if (k) el.textContent = t(k);
  });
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

// ==================== Segmented Indicator (On-Demand Only, Zero Idle Loop) ====================
function positionSegIndicator(navId, indId) {
  positionSegIndicatorEl($(navId), $(indId));
}

function positionAllIndicators() {
  if (state.windowMode !== 'console') return;
  positionSegIndicator('mainSegNav', 'mainSegIndicator');
  if (state.activeTab === 'calls') {
    positionSegIndicator('callsModeNav', 'callsModeIndicator');
  }
}

// ==================== Zero-Occupancy Overlay Scrollbar (On-Demand Only) ====================
let scrollHideTimer = null;
let scrollRafId = 0;

function syncOverlayScrollbar() {
  scrollRafId = 0;
  const vp = $('workspaceViewport');
  const track = $('overlayScrollTrack');
  const thumb = $('overlayScrollThumb');
  if (!vp || !track || !thumb) return;
  const ch = vp.clientHeight;
  const sh = vp.scrollHeight;
  const scrollable = sh > ch + 2;
  track.dataset.scrollable = String(scrollable);
  if (!scrollable) return;
  const trackH = track.clientHeight || Math.max(40, ch - 8);
  const thumbH = Math.max(28, Math.round((ch / sh) * trackH));
  const maxScroll = Math.max(1, sh - ch);
  const y = Math.round((vp.scrollTop / maxScroll) * (trackH - thumbH));
  thumb.style.height = `${thumbH}px`;
  thumb.style.transform = `translate3d(0, ${y}px, 0)`;
}

function scheduleScrollbarSync(markActive = false) {
  if (markActive) {
    const vp = $('workspaceViewport');
    if (vp && state.windowMode === 'console') state.savedScrollTopByTab[state.activeTab] = vp.scrollTop;
    const track = $('overlayScrollTrack');
    if (track) {
      track.dataset.active = 'true';
      clearTimeout(scrollHideTimer);
      scrollHideTimer = setTimeout(() => {
        track.dataset.active = 'false';
      }, 900);
    }
  }
  if (!scrollRafId) {
    scrollRafId = requestAnimationFrame(syncOverlayScrollbar);
  }
}

function saveScrollTop() {
  const vp = $('workspaceViewport');
  if (vp && state.windowMode === 'console') {
    state.savedScrollTopByTab[state.activeTab] = vp.scrollTop;
  }
}

function restoreScrollTop() {
  const vp = $('workspaceViewport');
  if (vp && state.windowMode === 'console') {
    const saved = state.savedScrollTopByTab[state.activeTab];
    if (typeof saved === 'number') vp.scrollTop = saved;
  }
}

// ==================== TitleBar, MiniBar & Orb Chrome ====================
function fitTitleBar() {
  const bar = $('nativeTitleBar');
  const drag = $('titleBarDragZone');
  if (!bar || !drag || state.windowMode === 'orb') return;
  const actionsEl = bar.querySelector('.native-titlebar-actions');
  const brandEl = $('titleBarBrandIcon');
  const barW = bar.clientWidth || window.innerWidth || 560;
  const actionsW = actionsEl ? actionsEl.clientWidth : 156;
  const brandW = brandEl ? brandEl.clientWidth || 18 : 18;
  const availW = Math.max(60, barW - actionsW - brandW - 28);

  if (state.windowMode === 'minibar') {
    const host = $('titleBarMiniModules');
    if (!host) return;
    host.classList.remove('hidden');
    const chips = [...host.querySelectorAll('.mini-mod-chip')];
    const specs = chips.map((el) => ({
      mod: el.dataset.mod,
      available: el.dataset.available !== 'false',
      text: el.dataset.fullModel || el.dataset.text || el.textContent || '',
      shortText: el.dataset.shortModel || '',
    }));
    const plan = computeMiniBarFitPlan({ chips: specs, availWidth: availW, gap: 5 });
    for (const el of chips) {
      const entry = plan.get(el.dataset.mod) || { visible: false, useShortModel: false };
      el.classList.toggle('titlebar-fit-hidden', !entry.visible);
      if (el.dataset.mod === 'model' && el.dataset.fullModel) {
        const nextText = entry.useShortModel && el.dataset.shortModel ? el.dataset.shortModel : el.dataset.fullModel;
        if (el.textContent !== nextText) el.textContent = nextText;
      }
    }
    return;
  }

  $('titleBarMiniModules')?.classList.add('hidden');
  const nameEl = drag.querySelector('.native-titlebar-name');
  const tpsEl = $('titleBarTpsBadge');
  const modelEl = $('titleBarModelBadge');
  const nameText = nameEl?.textContent || 'Antigravity Hub';
  const nameW = Math.ceil(nameText.length * 7.2 + 16);
  const hasTps = Boolean(tpsEl && !tpsEl.classList.contains('hidden'));
  const fullModel = modelEl?.dataset.fullModel || '';
  const shortModel = modelEl?.dataset.shortModel || fullModel;
  const hasModel = Boolean(modelEl && fullModel);
  const tpsW = hasTps ? Math.ceil((tpsEl.textContent || '').length * 7.2 + 18) : 0;
  const fullW = hasModel ? Math.ceil(fullModel.length * 7.2 + 18) : 0;
  const shortW = hasModel ? Math.ceil(shortModel.length * 7.2 + 18) : 0;

  let showTps = hasTps;
  let showModel = hasModel;
  let useShort = false;
  if (nameW + (showTps ? tpsW + 8 : 0) + (showModel ? fullW + 8 : 0) > availW) {
    if (showModel && nameW + (showTps ? tpsW + 8 : 0) + shortW + 8 <= availW) {
      useShort = true;
    } else {
      showModel = false;
      if (nameW + (showTps ? tpsW + 8 : 0) > availW) showTps = false;
    }
  }
  tpsEl?.classList.toggle('titlebar-fit-hidden', !showTps);
  if (modelEl) {
    modelEl.classList.toggle('titlebar-fit-hidden', !showModel);
    if (showModel) {
      const txt = useShort ? shortModel : fullModel;
      if (modelEl.textContent !== txt) modelEl.textContent = txt;
    }
  }
}

function renderChrome(cur, handoff) {
  const frame = $('hubWindowFrame');
  if (frame) frame.dataset.winMode = state.windowMode;
  document.body.dataset.winMode = state.windowMode;
  document.body.classList.toggle('window-collapsed', state.windowMode === 'minibar');

  const th = handoff?.thresholds || { softPct: 72, hardPct: 84, emergencyPct: 91 };
  const warnPct = Number(state.prefs.contextWarningPct ?? 75);
  const usedPct = cur?.usedPct != null ? Number(cur.usedPct) : null;
  const health =
    usedPct == null
      ? 'safe'
      : usedPct >= th.emergencyPct
        ? 'danger'
        : usedPct >= warnPct || usedPct >= th.softPct
          ? 'warn'
          : 'safe';

  document.querySelectorAll('#titleBarBrandIcon, #orbBrandSvg').forEach((el) => {
    el.dataset.health = health;
  });

  // Titlebar live TPS badge (explicitly latestTps, tooltip distinguishes avgTps)
  const tpsEl = $('titleBarTpsBadge');
  const liveTps = cur?.latestTps != null ? Number(cur.latestTps) : cur?.avgTps != null ? Number(cur.avgTps) : null;
  if (tpsEl) {
    if (liveTps != null) {
      tpsEl.textContent = `${liveTps.toFixed(1)} tok/s`;
      tpsEl.dataset.tone = liveTps < 15 ? 'warn' : 'ok';
      tpsEl.title =
        state.lang === 'en-US'
          ? `Latest: ${cur.latestTps != null ? Number(cur.latestTps).toFixed(1) : '—'} tok/s | Avg: ${cur.avgTps != null ? Number(cur.avgTps).toFixed(1) : '—'} tok/s`
          : `最近请求: ${cur.latestTps != null ? Number(cur.latestTps).toFixed(1) : '—'} tok/s | 会话均速: ${cur.avgTps != null ? Number(cur.avgTps).toFixed(1) : '—'} tok/s`;
    } else {
      tpsEl.textContent = '— tok/s';
      tpsEl.dataset.tone = 'muted';
      tpsEl.title = cur ? getTimingDisplay(cur.timingQuality, cur.timedRequestCount, cur.requestCount, state.lang, t).tooltip : '';
    }
  }
  const modelEl = $('titleBarModelBadge');
  if (modelEl) {
    const model = cur?.model || '';
    modelEl.dataset.fullModel = model;
    modelEl.dataset.shortModel = formatShortModel(model);
    modelEl.textContent = model;
    modelEl.title = model;
    modelEl.classList.toggle('hidden', !model);
  }

  // Pin button (Window TopMost)
  const pinBtn = $('winPinBtn');
  const pinLbl = $('winPinLabel');
  if (pinBtn) {
    pinBtn.dataset.pinned = String(state.windowPinned);
    pinBtn.setAttribute('aria-pressed', String(state.windowPinned));
    pinBtn.title = state.windowPinned ? t('win.pinnedTitle') : t('win.unpinnedTitle');
  }
  if (pinLbl) pinLbl.textContent = state.windowPinned ? t('win.pinned') : t('win.pin');

  const minSvg = $('winMinSvg');
  if (minSvg) {
    minSvg.innerHTML = state.windowMode === 'minibar' ? '<path d="M4 6l4 4 4-4"/>' : '<path d="M4 10l4-4 4 4"/>';
  }
  const minBtn = $('winMinBtn');
  if (minBtn) minBtn.title = state.windowMode === 'minibar' ? t('win.toConsole') : t('win.toMinibar');
  const orbBtn = $('winMinimizeBtn');
  if (orbBtn) orbBtn.title = t('win.toOrb');
  const maxBtn = $('winMaxBtn');
  if (maxBtn) maxBtn.title = t('win.maximize');
  const closeBtn = $('winCloseBtn');
  if (closeBtn) closeBtn.title = t('win.close');

  // MiniBar chips (strict 0-1 ratio -> fmtRatioPct, ms -> fmtElapsedMs)
  const miniHost = $('titleBarMiniModules');
  if (miniHost) {
    const en = state.lang === 'en-US';
    const elapsedVal = fmtElapsedMs(cur?.elapsedMs, null);
    const elapsedLbl = elapsedVal != null ? (en ? `${elapsedVal} ago` : `距上次 ${elapsedVal}`) : t('meta.elapsedNone');
    const cacheStr = fmtRatioPct(cur?.weightedCacheRate);
    const cacheLbl = en ? `Cache ${cacheStr}` : `缓存 ${cacheStr}`;
    const ctxLbl = usedPct != null ? fmtPct(usedPct, 1) : '—';
    const ctxTitle = cur ? `${fmtK(cur.usedTokens)} / ${fmtK(cur.limitTokens)} (${ctxLbl})` : '';
    const tpsLbl = liveTps != null ? `${liveTps.toFixed(1)} t/s` : '— t/s';
    const fullM = cur?.model || '';
    const shortM = formatShortModel(fullM);
    const modules = normalizeMiniBarModules(state.prefs.miniBarModules);

    miniHost.innerHTML = modules
      .map((mod) => {
        if (mod === 'context') {
          return `<span class="mini-mod-chip mono-num" data-mod="context" data-available="true" data-text="${esc(ctxLbl)}" title="${esc(ctxTitle)}">${esc(ctxLbl)}</span>`;
        }
        if (mod === 'cache') {
          return `<span class="mini-mod-chip mono-num" data-mod="cache" data-available="true" data-text="${esc(cacheLbl)}">${esc(cacheLbl)}</span>`;
        }
        if (mod === 'elapsed') {
          return `<span class="mini-mod-chip mono-num" data-mod="elapsed" data-available="true" data-tone="${cur?.elapsedMs != null ? 'ok' : 'muted'}" data-text="${esc(elapsedLbl)}" title="${esc(t('meta.elapsedHelpTitle'))}">${esc(elapsedLbl)}</span>`;
        }
        if (mod === 'tps') {
          const tone = liveTps == null ? 'muted' : liveTps < 15 ? 'warn' : 'ok';
          return `<span class="mini-mod-chip mono-num" data-mod="tps" data-available="true" data-tone="${tone}" data-text="${esc(tpsLbl)}">${esc(tpsLbl)}</span>`;
        }
        if (mod === 'model') {
          return `<span class="mini-mod-chip mono-num" data-mod="model" data-available="${fullM ? 'true' : 'false'}" data-full-model="${esc(fullM)}" data-short-model="${esc(shortM)}" data-text="${esc(fullM)}" title="${esc(fullM)}">${esc(fullM)}</span>`;
        }
        return '';
      })
      .join('');
  }

  // Browser orb SVG ring & Native orb telemetry sync
  const ratio = Math.max(0.05, Math.min(1, (usedPct ?? 0) / 100));
  const orbEl = $('orbView');
  if (orbEl) orbEl.dataset.health = health;
  const ring = $('orbRingProgress');
  if (ring) {
    ring.style.strokeDashoffset = (119.38 * (1 - ratio)).toFixed(2);
  }
  if (IS_NATIVE) {
    const en = state.lang === 'en-US';
    const tipText = cur
      ? `${en ? 'Ctx' : '上下文'} ${usedPct != null ? fmtPct(usedPct, 1) : '—'} | ${en ? 'Cache' : '缓存'} ${fmtRatioPct(cur.weightedCacheRate)} | ${t('meta.elapsedPrefix')} ${fmtElapsedMs(cur.elapsedMs)}`
      : 'Antigravity Hub';
    if (tipText !== state.lastOrbTip) {
      state.lastOrbTip = tipText;
      postHostWindowMsg(`orb:tip:${tipText}`);
    }
    const sig = `${ratio.toFixed(3)}|${health}|${tipText}`;
    if (sig !== state.lastOrbSig) {
      state.lastOrbSig = sig;
      postHostWindowMsg(`orb:state:${JSON.stringify({ ratio: Number(ratio.toFixed(3)), health, active: false, tip: tipText })}`);
    }
  }

  fitTitleBar();
}

// ==================== Header Renderer ====================
function renderHeader(snap) {
  renderMonitorHeader({
    $,
    rootEl: document,
    state,
    snap,
    t,
    canSyncPinAll: false,
  });
}

// ==================== Master Render ====================
function renderAll() {
  applyThemeAndLang();
  const snap = state.snapshot;
  const cur = snap?.current || null;
  const handoff = snap?.handoff || null;

  renderChrome(cur, handoff);
  renderHeader(snap);

  document.querySelectorAll('#mainSegNav [data-tab]').forEach((b) => {
    const active = b.dataset.tab === state.activeTab;
    b.dataset.active = String(active);
    b.setAttribute('aria-selected', String(active));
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
  }

  if (state.openModalId === 'settingsModal') {
    renderSettingsModal({
      $,
      state,
      handoff,
      maintStatus: state.maintStatus,
      maintDiagJson: state.maintDiagJson,
      t,
    });
  } else if (state.openModalId === 'costBreakdownModal') {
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

  positionAllIndicators();
  scheduleScrollbarSync(false);
  if (state.openSelectId) {
    requestAnimationFrame(() => clampOpenSelectMenus($('hubWindowFrame') || document.body, state));
  }
}

// ==================== Data Fetching ====================
async function refreshSnapshot({ force = false } = {}) {
  try {
    const args = {};
    if (!force && state.lastRev) args.lastRev = state.lastRev;
    if (state.prefs.followMode === 'pin' && state.prefs.pinnedConversationId) {
      args.conversationId = state.prefs.pinnedConversationId;
    }
    const snap = await rpc.getSnapshot(args);
    state.lastError = null;
    if (snap?.unchanged) return;
    state.snapshot = snap;
    state.lastRev = snap?.rev || '';
    if (snap?.prefs) {
      syncFieldRevs(state, snap.prefs);
      state.prefs = flattenPrefsForUi(state.prefs, snap.prefs, { isMcpHost: false });
      state.lang = normalizeLang(state.prefs.language);
      if (state.prefs.statsCurrency === 'CNY' || state.prefs.statsCurrency === 'USD') {
        state.statsCurrency = state.prefs.statsCurrency;
      }
      if (state.prefs.popout && typeof state.prefs.popout.alwaysOnTop === 'boolean') {
        state.windowPinned = state.prefs.popout.alwaysOnTop;
      }
    }
    const nextConvId = snap?.current?.conversationId || null;
    const convChanged = nextConvId !== state.activeConvId;
    state.activeConvId = nextConvId;

    renderAll();

    if (IS_NATIVE) {
      const appliedKey = `${state.lastRev}|${nextConvId || ''}|${snap?.current?.usedTokens ?? ''}|${params.get('reconnected') === '1' ? '1' : '0'}`;
      if (appliedKey !== state.lastUiAppliedSignal) {
        state.lastUiAppliedSignal = appliedKey;
        postHostWindowMsg(
          `ui:data_applied:${JSON.stringify({
            rev: state.lastRev || '',
            dataRev: snap?.dataRev ?? null,
            viewRev: snap?.viewRev ?? null,
            convId: nextConvId,
            usedTokens: snap?.current?.usedTokens ?? null,
            reconnected: params.get('reconnected') === '1',
          })}`
        );
      }
    }

    if (nextConvId && (convChanged || state.activeTab === 'calls' || !state.analysis)) {
      await refreshAnalysis(nextConvId, { force });
    }
  } catch (err) {
    state.lastError = err?.message || String(err);
    renderHeader(state.snapshot);
  }
}

async function refreshAnalysis(convId = state.activeConvId, { force = false } = {}) {
  if (!convId) return;
  try {
    const res = await rpc.getAnalysis({ conversationId: convId, force, onlyMidTurn: state.callsOnlyMidTurn });
    if (convId === state.activeConvId) {
      state.analysis = res;
      state.analysisConvId = convId;
      renderAll();
    }
  } catch (err) {
    state.lastError = err?.message || String(err);
    renderHeader(state.snapshot);
  }
}

async function refreshHistory({ append = false } = {}) {
  const limit = 30;
  const offset = append ? state.historyRows.length : 0;
  try {
    const res = await rpc.getHistory({
      range: state.statsRange,
      search: state.historySearch,
      model: state.historyModelFilter,
      orderBy: state.historyOrderBy,
      limit,
      offset,
    });
    state.history = res;
    state.historyRows = append ? [...state.historyRows, ...(res.sessions || [])] : res.sessions || [];
    state.historyOffset = state.historyRows.length;
    renderAll();
  } catch (err) {
    state.lastError = err?.message || String(err);
    renderHeader(state.snapshot);
  }
}

async function refreshVault() {
  try {
    const res = await rpc.getVaultReadonly({
      query: state.vaultSearch,
      kind: state.vaultKind || undefined,
      limit: 50,
    });
    state.vault = res;
    renderAll();
  } catch (err) {
    state.lastError = err?.message || String(err);
    renderHeader(state.snapshot);
  }
}

async function refreshMaintStatus() {
  try {
    state.maintStatus = await rpc.maintenance({ action: 'status' });
    renderAll();
  } catch (err) {
    showToast(t('toast.error', { msg: err?.message || String(err) }));
  }
}

async function applyPrefsCasPatch(patch) {
  return applyPrefsPatch({
    state,
    patch,
    managePrefs: (args) => rpc.managePrefs(args),
    fetchLatestPrefs: () => rpc.getSnapshot({ force: true }),
    isMcpHost: false,
    normalizeLangFn: normalizeLang,
  });
}

async function updatePrefs(patch) {
  try {
    await applyPrefsCasPatch(patch);
    await refreshSnapshot({ force: true });
    if (state.activeTab === 'stats') await refreshHistory({ append: false });
    return true;
  } catch (err) {
    showToast(t('toast.error', { msg: err?.message || String(err) }));
    if (err?.code === 'PREFS_CONFLICT' || err?.code === 'PREFS_REVISION_REQUIRED' || String(err?.message || '').includes('PREFS_CONFLICT') || String(err?.message || '').includes('baseFieldRevs')) {
      void refreshSnapshot({ force: true }).catch(() => {});
    }
    return false;
  }
}

// ==================== Window Modes & Native WebView2 Host Bridge ====================
function setWindowMode(nextMode, { fromHost = false } = {}) {
  const mode = nextMode === 'minibar' || nextMode === 'orb' || nextMode === 'console' ? nextMode : 'console';
  if (state.windowMode === 'console' && mode !== 'console') saveScrollTop();
  if (mode !== 'console') hideToast();
  const prev = state.windowMode;
  state.windowMode = mode;
  renderChrome(state.snapshot?.current || null, state.snapshot?.handoff || null);
  if (mode === 'console' && prev !== 'console') {
    positionAllIndicators();
    restoreScrollTop();
    scheduleScrollbarSync(false);
  }
  if (!fromHost && IS_NATIVE) {
    postHostWindowMsg(mode === 'minibar' ? 'mode:minibar:40' : `mode:${mode}`);
  }
  if (!fromHost) {
    void applyPrefsCasPatch({ popout: { windowMode: mode } }).catch(() => {});
  }
}

function handleHostMessage(raw) {
  let msg = raw;
  if (typeof msg === 'string') {
    try {
      msg = JSON.parse(msg);
    } catch {
      return;
    }
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'host:state') {
    if (typeof msg.pinned === 'boolean') state.windowPinned = msg.pinned;
    if (typeof msg.maximized === 'boolean') state.windowMaximized = msg.maximized;
    if (msg.mode && (msg.mode === 'console' || msg.mode === 'minibar' || msg.mode === 'orb')) {
      setWindowMode(msg.mode, { fromHost: true });
    } else {
      renderChrome(state.snapshot?.current || null, state.snapshot?.handoff || null);
    }
    return;
  }
  if (msg.type === 'host:sizemove' && !msg.active) {
    const mode = msg.mode === 'console' || msg.mode === 'minibar' || msg.mode === 'orb' ? msg.mode : state.windowMode;
    const patch = { popout: { windowMode: mode } };
    const pt = (x, y) => (x != null && y != null && Number.isFinite(+x) && Number.isFinite(+y) ? { x: Math.round(+x), y: Math.round(+y) } : null);
    if (mode === 'orb') {
      const op = pt(msg.orbX, msg.orbY) || pt(msg.x, msg.y);
      if (op) patch.popout.orbPosition = op;
    } else {
      if (Number.isFinite(+msg.logicalWidth) && +msg.logicalWidth >= 360) {
        const curSize = String(state.prefs.popout?.size || '560x760').split('x');
        const nextW = Math.max(360, Math.min(1600, Math.round(+msg.logicalWidth)));
        const nextH =
          mode === 'console' && +msg.logicalHeight >= 460
            ? Math.max(460, Math.min(1200, Math.round(+msg.logicalHeight)))
            : Math.max(460, Number(curSize[1]) || 760);
        patch.popout.size = `${nextW}x${nextH}`;
        if (mode === 'minibar') patch.miniBarWidth = Math.max(420, Math.min(1400, nextW));
      }
      const pos = pt(msg.x, msg.y);
      if (pos) patch.popout[mode === 'minibar' ? 'miniBarPosition' : 'position'] = pos;
    }
    const key = JSON.stringify(patch);
    if (key !== state.lastSavedBoundsKey) {
      state.lastSavedBoundsKey = key;
      void applyPrefsCasPatch(patch).catch(() => {});
    }
    fitTitleBar();
    positionAllIndicators();
    return;
  }
  if (msg.type === 'host:dpi') {
    fitTitleBar();
    positionAllIndicators();
    return;
  }
  if (msg.type === 'host:anim') {
    const shell = $('appBodyShell');
    if (shell) {
      if (msg.phase === 'expand_start') {
        shell.dataset.anim = msg.direction === 'up' ? 'expand-up' : 'expand';
        requestAnimationFrame(() => {
          if (shell.dataset.anim === 'expand' || shell.dataset.anim === 'expand-up') {
            shell.dataset.anim = 'settled';
          }
        });
      } else if (msg.phase === 'collapse_start') {
        shell.dataset.anim = 'collapse';
      } else if (msg.phase === 'end') {
        delete shell.dataset.anim;
      }
    }
    return;
  }
  if (msg.type === 'host:status' && msg.payload && typeof msg.payload === 'object') {
    renderHostStatusBanner(msg.payload);
    return;
  }
  if (msg.type === 'host:action' && msg.action === 'request_close') {
    rpc.sendClosingBeacon(CLIENT_ID);
    postHostWindowMsg('close');
    window.close();
  }
}

// C-12: Minimal non-intrusive host recovery status banner (no R2-2 redesign)
function renderHostStatusBanner(payload) {
  const st = String(payload?.state || '').toUpperCase();
  let banner = document.getElementById('hostRecoveryBanner');
  if (!st || st === 'RUNNING') {
    if (banner) banner.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'hostRecoveryBanner';
    banner.setAttribute('role', 'status');
    banner.style.cssText = [
      'position:fixed',
      'left:10px',
      'right:10px',
      'bottom:10px',
      'z-index:9999',
      'display:flex',
      'align-items:center',
      'gap:8px',
      'flex-wrap:wrap',
      'padding:8px 10px',
      'border-radius:8px',
      'font-size:12px',
      'line-height:1.4',
      'background:rgba(28,31,38,0.96)',
      'color:#f3f4f6',
      'border:1px solid rgba(255,255,255,0.16)',
      'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
    ].join(';');
    document.body.appendChild(banner);
  }
  const msgText = String(payload?.message || payload?.code || st).slice(0, 180);
  const canRetry = Boolean(payload?.canRetry);
  banner.innerHTML = `<span style="flex:1;min-width:140px">${esc(msgText)}</span>${
    canRetry
      ? '<button type="button" id="hostRetryRecoveryBtn" style="padding:4px 10px;border-radius:6px;border:1px solid rgba(255,255,255,0.28);background:#2563eb;color:#fff;font-size:12px;cursor:pointer">重试连接</button>'
      : ''
  }<button type="button" id="hostCloseWindowBtn" style="padding:4px 10px;border-radius:6px;border:1px solid rgba(255,255,255,0.24);background:transparent;color:#f3f4f6;font-size:12px;cursor:pointer">关闭窗口</button>`;
  const retryBtn = document.getElementById('hostRetryRecoveryBtn');
  if (retryBtn) {
    retryBtn.onclick = () => {
      postHostWindowMsg('cmd:retry_recovery');
    };
  }
  const closeBtn = document.getElementById('hostCloseWindowBtn');
  if (closeBtn) {
    closeBtn.onclick = () => {
      requestCloseWindow();
    };
  }
}

function requestCloseWindow() {
  rpc.sendClosingBeacon(CLIENT_ID);
  if (IS_NATIVE) {
    postHostWindowMsg('close');
  }
  window.close();
}

function switchTab(nextTab) {
  if (!['context', 'calls', 'stats', 'vault'].includes(nextTab)) return;
  saveScrollTop();
  state.activeTab = nextTab;
  state.openSelectId = null;
  renderAll();
  restoreScrollTop();
  if (nextTab === 'calls' && state.activeConvId && state.analysisConvId !== state.activeConvId) {
    void refreshAnalysis(state.activeConvId);
  } else if (nextTab === 'stats' && !state.history) {
    void refreshHistory({ append: false });
  } else if (nextTab === 'vault' && !state.vault) {
    void refreshVault();
  }
}

function openSettingsModal() {
  state.lastFocusBeforeModal = document.activeElement;
  state.openModalId = 'settingsModal';
  state.openSelectId = null;
  const el = $('settingsModal');
  if (el) el.dataset.open = 'true';
  renderAll();
  el?.querySelector('[data-close-modal]')?.focus?.();
  void refreshMaintStatus();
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

async function toggleStatsCurrency() {
  const prev = state.statsCurrency === 'CNY' ? 'CNY' : 'USD';
  const next = prev === 'CNY' ? 'USD' : 'CNY';
  state.statsCurrency = next;
  state.prefs.statsCurrency = next;
  renderAll();
  const ok = await updatePrefs({ statsCurrency: next });
  if (!ok) {
    state.statsCurrency = prev;
    state.prefs.statsCurrency = prev;
    renderAll();
  }
}

function closeModals() {
  if (!state.openModalId) return;
  const el = $(state.openModalId);
  if (el) el.dataset.open = 'false';
  state.openModalId = null;
  state.lastFocusBeforeModal?.focus?.();
  state.lastFocusBeforeModal = null;
}

function showBrowserContextMenu(x, y) {
  const menu = $('simContextMenu');
  if (!menu) return;
  state.contextMenuOpen = true;
  menu.dataset.open = 'true';
  menu.style.left = `${Math.max(6, Math.min(window.innerWidth - 208, x))}px`;
  menu.style.top = `${Math.max(6, Math.min(window.innerHeight - 240, y))}px`;
}

function hideBrowserContextMenu() {
  const menu = $('simContextMenu');
  if (menu) menu.dataset.open = 'false';
  state.contextMenuOpen = false;
}

// ==================== Polling Lifecycle ====================
let pollTimer = null;
let heartbeatTimer = null;

function scheduleNextPoll() {
  clearTimeout(pollTimer);
  const visible = document.visibilityState === 'visible';
  const interval = visible ? Number(state.prefs.pollIntervalMs || 8000) : Number(state.prefs.idlePollIntervalMs || 20000);
  pollTimer = setTimeout(async () => {
    await refreshSnapshot({ force: false });
    scheduleNextPoll();
  }, Math.max(2000, interval));
}

// ==================== Event Wiring ====================
function bindEvents() {
  // Overlay scrollbar drag
  const vp = $('workspaceViewport');
  const track = $('overlayScrollTrack');
  const thumb = $('overlayScrollThumb');
  if (vp && track && thumb) {
    vp.addEventListener('scroll', () => scheduleScrollbarSync(true), { passive: true });
    thumb.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      thumb.setPointerCapture(e.pointerId);
      track.dataset.dragging = 'true';
      track.dataset.active = 'true';
      const startY = e.clientY;
      const startScroll = vp.scrollTop;
      const trackH = track.clientHeight || 1;
      const thumbH = thumb.clientHeight || 28;
      const maxScroll = Math.max(1, vp.scrollHeight - vp.clientHeight);
      const maxTravel = Math.max(1, trackH - thumbH);
      const onMove = (mv) => {
        vp.scrollTop = Math.max(0, Math.min(maxScroll, startScroll + ((mv.clientY - startY) / maxTravel) * maxScroll));
      };
      const onUp = () => {
        track.dataset.dragging = 'false';
        thumb.removeEventListener('pointermove', onMove);
        thumb.removeEventListener('pointerup', onUp);
        thumb.removeEventListener('pointercancel', onUp);
      };
      thumb.addEventListener('pointermove', onMove);
      thumb.addEventListener('pointerup', onUp);
      thumb.addEventListener('pointercancel', onUp);
    });
  }

  // Resize observer (zero idle rAF)
  window.addEventListener('resize', () => {
    fitTitleBar();
    positionAllIndicators();
    scheduleScrollbarSync(false);
  });

  // Native WebView2 chrome & 8-edge handles
  if (IS_NATIVE) {
    $('nativeResizeHandles')?.classList.remove('hidden');
    window.chrome?.webview?.addEventListener?.('message', (e) => handleHostMessage(e?.data));
    postHostWindowMsg('state:sync');
    document.querySelectorAll('#nativeResizeHandles .win-resize').forEach((h) => {
      h.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        if (h.dataset.ht) postHostWindowMsg(`resize:${h.dataset.ht}`);
      });
    });
    const titleBar = $('nativeTitleBar');
    if (titleBar) {
      bindNativeDragSurface(titleBar, {
        ignoreSelector: 'button',
        onDragStart: () => postHostWindowMsg('drag'),
        onDoubleClick: () => {
          if (state.windowMode === 'minibar') setWindowMode('console');
          else postHostWindowMsg('max');
        },
        onContextMenu: () => postHostWindowMsg('orb:menu'),
      });
    }
    const header = document.querySelector('.agy-header');
    if (header) {
      bindNativeDragSurface(header, {
        ignoreSelector: 'button, input, textarea, a, .agy-select-wrap, .seg-nav, .acc-body, .kv-help-popover',
        onDragStart: () => postHostWindowMsg('drag'),
      });
    }
  } else {
    $('nativeTitleBar')?.addEventListener('contextmenu', (e) => {
      if (state.windowMode === 'minibar') {
        e.preventDefault();
        showBrowserContextMenu(e.clientX, e.clientY);
      }
    });
  }

  // 48px Orb click (240ms) vs double-click strict mutual exclusion
  const orbEl = $('orbView');
  if (orbEl) {
    let orbClickTimer = null;
    orbEl.addEventListener('click', () => {
      if (IS_NATIVE) return;
      clearTimeout(orbClickTimer);
      orbClickTimer = setTimeout(() => {
        orbClickTimer = null;
        setWindowMode('minibar');
      }, 240);
    });
    orbEl.addEventListener('dblclick', (e) => {
      e.preventDefault();
      clearTimeout(orbClickTimer);
      orbClickTimer = null;
      setWindowMode('console');
    });
    orbEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (IS_NATIVE) postHostWindowMsg('orb:menu');
      else showBrowserContextMenu(e.clientX, e.clientY);
    });
    if (IS_NATIVE) {
      bindNativeDragSurface(orbEl, {
        ignoreSelector: '',
        onDragStart: () => postHostWindowMsg('drag'),
        onSingleClick: () => setWindowMode('minibar'),
        onDoubleClick: () => setWindowMode('console'),
        onContextMenu: () => postHostWindowMsg('orb:menu'),
        singleClickDelayMs: 240,
      });
    }
  }

  // TitleBar window controls
  $('winPinBtn')?.addEventListener('click', () => {
    state.windowPinned = !state.windowPinned;
    if (IS_NATIVE) postHostWindowMsg(state.windowPinned ? 'pin:1' : 'pin:0');
    renderChrome(state.snapshot?.current || null, state.snapshot?.handoff || null);
    void updatePrefs({ popout: { alwaysOnTop: state.windowPinned } });
  });
  $('winMinBtn')?.addEventListener('click', () => {
    setWindowMode(state.windowMode === 'minibar' ? 'console' : 'minibar');
  });
  $('winMinimizeBtn')?.addEventListener('click', () => setWindowMode('orb'));
  $('winMaxBtn')?.addEventListener('click', () => {
    if (state.windowMode !== 'console') setWindowMode('console');
    else if (IS_NATIVE) postHostWindowMsg('max');
  });
  $('winCloseBtn')?.addEventListener('click', requestCloseWindow);

  // Header buttons
  $('refreshBtn')?.addEventListener('click', async () => {
    const svg = $('refreshSvg');
    if (svg) {
      svg.classList.remove('spin-once');
      void svg.offsetWidth;
      svg.classList.add('spin-once');
    }
    await refreshSnapshot({ force: true });
    if (state.activeTab === 'stats') await refreshHistory({ append: false });
    if (state.activeTab === 'vault') await refreshVault();
    showToast(t('toast.refreshed'));
  });
  $('headerThemeBtn')?.addEventListener('click', async () => {
    const prev = state.prefs.theme;
    const next = resolveEffectiveTheme() === 'dark' ? 'light' : 'dark';
    state.prefs.theme = next;
    applyThemeAndLang();
    if (IS_NATIVE) postHostWindowMsg(`theme:${next}`);
    const ok = await updatePrefs({ theme: next });
    if (!ok) {
      state.prefs.theme = prev;
      applyThemeAndLang();
    }
  });
  $('openSettingsBtn')?.addEventListener('click', openSettingsModal);
  $('ctxLimitEditBtn')?.addEventListener('click', openSettingsModal);

  $('elapsedHelpBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = $('elapsedHelpPopover');
    const open = pop?.classList.contains('hidden');
    pop?.classList.toggle('hidden', !open);
    e.currentTarget.setAttribute('aria-expanded', String(Boolean(open)));
  });

  $('alertBtn')?.addEventListener('click', () => {
    state.alertsOpen = !state.alertsOpen;
    renderHeader(state.snapshot);
    scheduleScrollbarSync(false);
  });
  $('alertsCloseBtn')?.addEventListener('click', () => {
    state.alertsOpen = false;
    renderHeader(state.snapshot);
    scheduleScrollbarSync(false);
  });

  $('jumpCallsBtn')?.addEventListener('click', () => switchTab('calls'));
  $('ctxRelayHopBadge')?.addEventListener('click', () => switchTab('stats'));

  $('ctxStepsToggle')?.addEventListener('click', () => {
    const cid = state.activeConvId;
    if (!cid) return;
    state.stepsCollapsedBySession[cid] = !state.stepsCollapsedBySession[cid];
    renderAll();
  });
  $('ctxStepsShowAllBtn')?.addEventListener('click', () => {
    const cid = state.activeConvId;
    if (!cid) return;
    state.stepsShowAllBySession[cid] = !state.stepsShowAllBySession[cid];
    renderAll();
  });

  $('onlyMidTurnBtn')?.addEventListener('click', () => {
    state.callsOnlyMidTurn = !state.callsOnlyMidTurn;
    renderAll();
  });
  $('onlyDiagBtn')?.addEventListener('click', () => {
    state.callsOnlyDiag = !state.callsOnlyDiag;
    renderAll();
  });
  $('statsCurrencyBtn')?.addEventListener('click', () => {
    void toggleStatsCurrency();
  });
  $('statsNumFmtBtn')?.addEventListener('click', async () => {
    const prev = state.prefs.tokenNumberFormat === 'zh' ? 'zh' : 'en';
    const next = prev === 'zh' ? 'en' : 'zh';
    state.prefs.tokenNumberFormat = next;
    setTokenNumberFormat(next);
    renderAll();
    const ok = await updatePrefs({ tokenNumberFormat: next });
    if (!ok) {
      state.prefs.tokenNumberFormat = prev;
      setTokenNumberFormat(prev);
      renderAll();
    }
  });
  $('statsHistoryLoadMoreBtn')?.addEventListener('click', () => void refreshHistory({ append: true }));

  // Search inputs (debounced)
  let histTimer = null;
  $('historySearchInput')?.addEventListener('input', (e) => {
    state.historySearch = e.target.value;
    clearTimeout(histTimer);
    histTimer = setTimeout(() => void refreshHistory({ append: false }), 220);
  });
  let vaultTimer = null;
  $('vaultSearchInput')?.addEventListener('input', (e) => {
    state.vaultSearch = e.target.value;
    clearTimeout(vaultTimer);
    vaultTimer = setTimeout(() => void refreshVault(), 220);
  });

  // Settings modal inputs
  $('settingsWarnPctInput')?.addEventListener('change', (e) => {
    const raw = Number(e.target.value);
    const clamped = Number.isFinite(raw) ? Math.max(50, Math.min(95, Math.round(raw))) : 75;
    e.target.value = String(clamped);
    state.prefs.contextWarningPct = clamped;
    renderAll();
    void updatePrefs({ contextWarningPct: clamped });
    showToast(t('toast.saved'));
  });
  $('settingsResetMiniBtn')?.addEventListener('click', () => {
    const def = ['context', 'cache', 'elapsed', 'tps', 'model'];
    state.prefs.miniBarModules = def;
    renderAll();
    void updatePrefs({ miniBarModules: def });
  });
  $('maintStatusBtn')?.addEventListener('click', () => void refreshMaintStatus());
  $('maintRebuildBtn')?.addEventListener('click', async () => {
    try {
      await rpc.maintenance({ action: 'rebuild_cache', confirm: true });
      showToast(t('toast.rebuilt'));
      await refreshMaintStatus();
      await refreshSnapshot({ force: true });
    } catch (err) {
      showToast(t('toast.error', { msg: err?.message || String(err) }));
    }
  });
  $('maintExportBtn')?.addEventListener('click', async () => {
    try {
      const res = await rpc.maintenance({ action: 'export_diagnostics' });
      state.maintDiagJson = JSON.stringify(res?.diagnostics || res, null, 2);
      await copyText(state.maintDiagJson);
      renderAll();
      showToast(t('toast.exported'));
    } catch (err) {
      showToast(t('toast.error', { msg: err?.message || String(err) }));
    }
  });

  // Global delegated click handler
  document.addEventListener('click', async (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    // Close context menu / help popover on outside click
    if (state.contextMenuOpen && !target.closest('#simContextMenu')) hideBrowserContextMenu();
    if (!target.closest('.elapsed-pill-wrap')) {
      $('elapsedHelpPopover')?.classList.add('hidden');
      $('elapsedHelpBtn')?.setAttribute('aria-expanded', 'false');
    }

    // Close modal via button or backdrop
    const closeBtn = target.closest('[data-close-modal]');
    if (closeBtn || (state.openModalId && target.classList.contains('modal-backdrop'))) {
      closeModals();
      return;
    }

    // Cost breakdown modal open, currency toggle, and top session jump
    if (target.closest('[data-action="open-cost-breakdown"]')) {
      void openCostBreakdownModal('filtered');
      return;
    }
    if (target.closest('[data-action="open-session-cost-breakdown"]')) {
      void openCostBreakdownModal('session');
      return;
    }
    if (target.closest('[data-action="toggle-cost-currency"]')) {
      void toggleStatsCurrency();
      return;
    }
    const costJump = target.closest('[data-cost-jump-conv]');
    if (costJump) {
      const cid = costJump.dataset.costJumpConv;
      closeModals();
      if (cid) {
        const ok = await updatePrefs({ followMode: 'pin', pinnedConversationId: cid });
        if (ok) {
          switchTab('context');
          await refreshAnalysis(cid, { force: true });
        }
      }
      return;
    }

    // Context menu actions
    const ctxItem = target.closest('[data-ctx-action]');
    if (ctxItem) {
      const act = ctxItem.dataset.ctxAction;
      hideBrowserContextMenu();
      if (act === 'mode:console') setWindowMode('console');
      else if (act === 'mode:minibar') setWindowMode('minibar');
      else if (act === 'mode:orb') setWindowMode('orb');
      else if (act === 'follow:view') void updatePrefs({ followMode: 'view' });
      else if (act === 'follow:recent') void updatePrefs({ followMode: 'recent' });
      else if (act === 'follow:pin' && state.activeConvId) void updatePrefs({ followMode: 'pin', pinnedConversationId: state.activeConvId });
      else if (act === 'win:pin') $('winPinBtn')?.click();
      else if (act === 'win:close') requestCloseWindow();
      return;
    }

    // Main tab nav
    const tabBtn = target.closest('#mainSegNav [data-tab]');
    if (tabBtn) {
      switchTab(tabBtn.dataset.tab);
      return;
    }

    // Follow 3-mode seg
    const followBtn = target.closest('#followModeSeg [data-mode]');
    if (followBtn) {
      const mode = followBtn.dataset.mode;
      const patch = mode === 'pin' && state.activeConvId ? { followMode: 'pin', pinnedConversationId: state.activeConvId } : { followMode: mode };
      await updatePrefs(patch);
      return;
    }

    if (target.closest('#unpinFollowBtn')) {
      await updatePrefs({ followMode: 'view' });
      return;
    }

    // Details sub-mode nav
    const cmodeBtn = target.closest('#callsModeNav [data-cmode]');
    if (cmodeBtn) {
      state.callsMode = cmodeBtn.dataset.cmode;
      state.highlightStepIndex = null;
      renderAll();
      return;
    }

    // Stats range nav
    const rangeBtn = target.closest('#statsRangeNav [data-range]');
    if (rangeBtn) {
      state.statsRange = rangeBtn.dataset.range;
      await refreshHistory({ append: false });
      return;
    }

    // Rescan button
    if (target.closest('#historyRescanBtn')) {
      await refreshSnapshot({ force: true });
      await refreshHistory({ append: false });
      return;
    }

    // Settings theme / lang / numFmt / width / reorder
    const themeBtn = target.closest('[data-set-theme]');
    if (themeBtn) {
      const prev = state.prefs.theme;
      const raw = themeBtn.dataset.setTheme;
      const next = raw === 'dark' || raw === 'light' || raw === 'auto' ? raw : 'light';
      state.prefs.theme = next;
      applyThemeAndLang();
      if (IS_NATIVE) postHostWindowMsg(`theme:${resolveEffectiveTheme()}`);
      const ok = await updatePrefs({ theme: next });
      if (!ok) {
        state.prefs.theme = prev;
        applyThemeAndLang();
      }
      return;
    }
    const numFmtBtn = target.closest('[data-set-num-fmt], [data-action="toggle-num-fmt"]');
    if (numFmtBtn) {
      const prev = state.prefs.tokenNumberFormat === 'zh' ? 'zh' : 'en';
      const next = numFmtBtn.dataset.setNumFmt
        ? (numFmtBtn.dataset.setNumFmt === 'zh' ? 'zh' : 'en')
        : (prev === 'zh' ? 'en' : 'zh');
      state.prefs.tokenNumberFormat = next;
      setTokenNumberFormat(next);
      renderAll();
      const ok = await updatePrefs({ tokenNumberFormat: next });
      if (!ok) {
        state.prefs.tokenNumberFormat = prev;
        setTokenNumberFormat(prev);
        renderAll();
      }
      return;
    }
    const langBtn = target.closest('[data-set-lang]');
    if (langBtn) {
      const next = normalizeLang(langBtn.dataset.setLang);
      state.prefs.language = next;
      state.lang = next;
      applyThemeAndLang();
      await updatePrefs({ language: next });
      return;
    }
    const miniWBtn = target.closest('[data-mini-w]');
    if (miniWBtn) {
      const w = Number(miniWBtn.dataset.miniW);
      if (Number.isFinite(w)) {
        state.prefs.miniBarWidth = w;
        if (IS_NATIVE) postHostWindowMsg(`setwidth:${w}`);
        await updatePrefs({ miniBarWidth: w });
      }
      return;
    }
    const moveBtn = target.closest('[data-mini-move]');
    if (moveBtn) {
      const idx = Number(moveBtn.dataset.miniMove);
      const dir = Number(moveBtn.dataset.miniDir);
      const mods = normalizeMiniBarModules(state.prefs.miniBarModules);
      const dst = idx + dir;
      if (dst >= 0 && dst < mods.length) {
        [mods[idx], mods[dst]] = [mods[dst], mods[idx]];
        state.prefs.miniBarModules = mods;
        renderAll();
        await updatePrefs({ miniBarModules: mods });
      }
      return;
    }

    // Custom select toggle / pick
    const selToggle = target.closest('[data-select-toggle]');
    if (selToggle) {
      const id = selToggle.dataset.selectToggle;
      state.openSelectId = state.openSelectId === id ? null : id;
      if (id === 'sessionSelect') {
        renderHeader(state.snapshot);
        if (state.openSelectId) requestAnimationFrame(() => clampOpenSelectMenus($('hubWindowFrame') || document.body, state));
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
        if (val === '__mode_view__') await updatePrefs({ followMode: 'view' });
        else if (val === '__mode_recent__') await updatePrefs({ followMode: 'recent' });
        else if (val === '__open_all_history__') switchTab('stats');
        else if (val) await updatePrefs({ followMode: 'pin', pinnedConversationId: val });
      } else if (id === 'modelSim') {
        state.modelSimLimit = val;
        renderAll();
      } else if (id === 'callsAgent') {
        state.callsAgentFilter = val || 'all';
        renderAll();
      } else if (id === 'historyModel') {
        state.historyModelFilter = val || '';
        await refreshHistory({ append: false });
      } else if (id === 'historySort') {
        state.historyOrderBy = val || 'transcript_mtime_ms';
        await refreshHistory({ append: false });
      } else if (id === 'vaultKind') {
        state.vaultKind = val || '';
        await refreshVault();
      }
      return;
    }
    if (state.openSelectId && !target.closest('.agy-select-wrap')) {
      state.openSelectId = null;
      renderAll();
    }

    // Relay node selection (strictly keyed by conversationId!)
    const relayBtn = target.closest('[data-relay-conv-id]');
    if (relayBtn) {
      state.selectedRelayConversationId = relayBtn.dataset.relayConvId;
      state.compareSessionId = relayBtn.dataset.relayConvId;
      renderAll();
      return;
    }

    // History row actions
    const cmpBtn = target.closest('[data-hist-compare]');
    if (cmpBtn) {
      state.compareSessionId = cmpBtn.dataset.histCompare;
      renderAll();
      return;
    }
    const pinHistBtn = target.closest('[data-hist-pin]');
    if (pinHistBtn) {
      const cid = pinHistBtn.dataset.histPin;
      if (cid) {
        const ok = await updatePrefs({ followMode: 'pin', pinnedConversationId: cid });
        if (ok) {
          switchTab('context');
          await refreshAnalysis(cid, { force: true });
        }
      }
      return;
    }

    // Vault copy button
    const vaultCopyBtn = target.closest('[data-vault-copy]');
    if (vaultCopyBtn) {
      const id = vaultCopyBtn.dataset.vaultCopy;
      const item = (state.vault?.items || []).find((x) => x.id === id);
      if (item) {
        await copyText(`${item.title}\n${item.snippet || ''}`);
        showToast(t('toast.copied'));
      }
      return;
    }

    // Alert jump (priority: conversationId + targetCallUid)
    const alertRow = target.closest('[data-alert-uid]');
    if (alertRow) {
      const uid = alertRow.dataset.alertUid;
      const step = alertRow.dataset.alertStep ? Number(alertRow.dataset.alertStep) : null;
      if (uid || step != null) {
        state.alertsOpen = false;
        state.activeTab = 'calls';
        state.callsMode = 'timeline';
        state.expandedCallUid = uid || null;
        state.highlightStepIndex = step;
        renderAll();
        if (step != null) showToast(t('toast.jumpedStep', { step }));
      }
      return;
    }

    // Jump from uncached/timeline anatomy to Growth Top
    const jumpGrowth = target.closest('[data-jump-growth-step]');
    if (jumpGrowth) {
      const step = Number(jumpGrowth.dataset.jumpGrowthStep);
      const uid = jumpGrowth.dataset.jumpGrowthUid || null;
      state.callsMode = 'growth';
      state.expandedCallUid = uid;
      state.highlightStepIndex = step;
      renderAll();
      showToast(t('toast.jumpedStep', { step }));
      return;
    }

    // Expand / collapse call row in timeline / growth / uncached (preserve scroll anchor, avoid full-page flash)
    const row = target.closest('[data-call-uid]');
    if (row && !target.closest('button')) {
      const uid = row.dataset.callUid;
      const vp = $('workspaceViewport');
      const prevScrollTop = vp ? vp.scrollTop : null;
      const prevTopOffset = row.getBoundingClientRect().top;
      state.expandedCallUid = state.expandedCallUid === uid ? null : uid;
      state.highlightStepIndex = null;
      renderDetailsView({ $, state, cur: state.snapshot?.current || null, analysis: state.analysis, t, renderCustomSelectHtml });
      if (vp && prevScrollTop != null) {
        vp.scrollTop = prevScrollTop;
        const safeUid = String(uid).replace(/"/g, '\\"');
        const nextRow = document.querySelector(`[data-call-uid="${safeUid}"]`);
        if (nextRow) {
          const delta = nextRow.getBoundingClientRect().top - prevTopOffset;
          if (Math.abs(delta) > 1) vp.scrollTop = Math.max(0, vp.scrollTop + delta);
        }
      }
      scheduleScrollbarSync(false);
    }
  });

  // Context bar <-> breakdown bidirectional hover highlight
  const setContextSegHighlight = (segId) => setContextSegHighlightBase($, segId);
  document.addEventListener('mouseover', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const segEl = target?.closest('#ctxSegBar .ctx-seg[data-seg-id], #ctxBreakdownList .ctx-row[data-seg-id]');
    if (segEl) setContextSegHighlight(segEl.dataset.segId);
  });
  document.addEventListener('mouseout', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const related = e.relatedTarget instanceof Element ? e.relatedTarget : null;
    if (
      target?.closest('#ctxSegBar .ctx-seg[data-seg-id], #ctxBreakdownList .ctx-row[data-seg-id]') &&
      !related?.closest('#ctxSegBar .ctx-seg[data-seg-id], #ctxBreakdownList .ctx-row[data-seg-id]')
    ) {
      setContextSegHighlight(null);
    }
  });

  // Escape closes modals/menus/popovers
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (state.openModalId) closeModals();
    else if (state.openSelectId) {
      state.openSelectId = null;
      renderAll();
    } else if (state.contextMenuOpen) hideBrowserContextMenu();
    else {
      $('elapsedHelpPopover')?.classList.add('hidden');
      $('elapsedHelpBtn')?.setAttribute('aria-expanded', 'false');
    }
  });

  // Visibility sync to backend watcher
  document.addEventListener('visibilitychange', () => {
    const visible = document.visibilityState === 'visible';
    void rpc.managePrefs({ action: 'set_visibility', visible }).catch(() => {});
    if (visible) {
      void refreshSnapshot({ force: false });
      void rpc.sendHeartbeat(CLIENT_ID).catch(() => {});
    }
    scheduleNextPoll();
  });

  // Clean close beacon
  let closingSent = false;
  const sendClose = () => {
    if (closingSent) return;
    closingSent = true;
    rpc.sendClosingBeacon(CLIENT_ID);
  };
  window.addEventListener('pagehide', sendClose);
  window.addEventListener('beforeunload', sendClose);
}

// ==================== Boot ====================
async function boot() {
  bindEvents();
  renderAll();
  await rpc.sendHeartbeat(CLIENT_ID).catch(() => {});
  heartbeatTimer = setInterval(() => {
    if (document.visibilityState === 'visible' || state.windowMode === 'orb') {
      void rpc.sendHeartbeat(CLIENT_ID).catch(() => {});
    }
  }, 5000);
  await refreshSnapshot({ force: true });
  scheduleNextPoll();
}

void boot();
