/**
 * Antigravity Hub v1.6.0 — Unified Modular Frontend Entry Point (<650 lines).
 * Zero @modelcontextprotocol/ext-apps / zod dependency; powered by lightweight SEP-1865 client.
 */

import { App, applyDocumentTheme, applyHostStyleVariables, applyHostFonts, getDocumentTheme } from './core/mcp-app-client.mjs';
import {
  OPTIONAL_MODULE_IDS, isModuleEnabled, resolveModuleTarget,
} from '../core/module-registry.mjs';
import {
  APP_VERSION, VALID_CONSOLE_MODULES, createUiState, createPrevDisplay,
  resetSessionViewState, isPopoutOpen, isPopoutClosed, detectCurrentTheme, parseSizeDimensions,
} from './core/store.mjs';
import {
  esc, showToast, positionIndicator, positionFloatingLayer,
  clampOpenSelectMenus, clampOpenKvPopovers, createResizeScheduler,
} from './core/dom.mjs';
import { createRpcClient } from './core/rpc.mjs';
import { bindGlobalUiEvents } from './core/events.mjs';
import { ensureIconSprite } from './components/icons.mjs';
import {
  getPopoutSizes, renderCustomSelect, renderPollSelect, renderFollowToggle,
  renderSessionSelect, renderCallsSelects as renderCallsSelectsBase, renderVaultSelects as renderVaultSelectsBase,
} from './components/custom-select.mjs';
import { createModalController } from './components/modal.mjs';
import { createMonitorContextModule } from './modules/monitor-context.mjs';
import { createMonitorCallsModule } from './modules/monitor-calls.mjs';
import { createMonitorStatsModule } from './modules/monitor-stats.mjs';
import { createMonitorVaultModule } from './modules/monitor-vault.mjs';
import { createMcpAppBridgeTransport } from './monitor/transport.mjs';
import { createMonitorController } from './monitor/controller.mjs';
import { enhanceMcpVaultPanel } from './monitor/vault-mcp-bridge.mjs';
import { createReviewModule } from './modules/review-module.mjs';
import { createGovernanceModule } from './modules/governance-module.mjs';
import { createPromptsModule } from './modules/prompts-module.mjs';
import { createAppearanceModule } from './modules/appearance-module.mjs';
import { createClientModsModule } from './modules/client-mods-module.mjs';
import { createSettingsModule } from './modules/settings-module.mjs';
import { createModelParamsModalModule } from './modules/model-params-modal.mjs';
import { createNativeChromeModule, postHostWindowMsg } from './modules/native-chrome.mjs';
import {
  DEFAULT_UI_LANG, normalizeUiLang, t as tUi, applyStaticTranslations,
  localizeBreakdownItem, localizeDeferredItem, localizeInventoryGroup,
} from './i18n-ui.mjs';

const urlParams = new URLSearchParams(window.location.search);
const POPOUT_TOKEN = urlParams.get('token');
const IS_POPOUT = Boolean(POPOUT_TOKEN);
const IS_NATIVE_POPOUT = IS_POPOUT && urlParams.get('native') === '1';
const POPOUT_CLIENT_ID = IS_POPOUT ? `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}` : null;

const state = createUiState({ isPopout: IS_POPOUT, isNativePopout: IS_NATIVE_POPOUT });
const prevDisplay = createPrevDisplay();

let currentUiLang = DEFAULT_UI_LANG;
const getUiLang = () => currentUiLang;
const tr = (key, vars = null) => tUi(currentUiLang, key, vars);

let mcpApp = null;
let pollTimer = null;
let autoPopoutTimer = null;
let monitorCtrl = null;
let monitorTransport = null;

const rpc = createRpcClient({ getMcpApp: () => mcpApp, popoutToken: POPOUT_TOKEN });
const callAppTool = (name, args = {}, options = {}) => rpc.callAppTool(name, args, options);

const modalCtrl = createModalController({ onClose: (id) => { if (id === 'appRotationPoolModal') appearanceModule.onPoolModalClosed?.(); } });
const renderSelect = (hostId, cfg) => renderCustomSelect(hostId, cfg, { state, tr });
const renderCallsSelects = () => renderCallsSelectsBase({ state, tr });
const renderVaultSelects = () => renderVaultSelectsBase({ state, tr });
const closeSelectMenus = () => { if (state.openSelectId) { state.openSelectId = null; renderAllSelects(); } };

function closeKvPopovers() {
  for (const id of ['kvHelpPopover', 'settingsKvHelpPopover']) {
    const el = document.getElementById(id);
    if (el) { el.dataset.open = 'false'; el.classList.add('hidden'); }
  }
}

function toggleKvPopover(popoverId, anchorEl) {
  const pop = document.getElementById(popoverId);
  if (!pop || !anchorEl) return;
  const next = pop.classList.contains('hidden') || pop.dataset.open !== 'true';
  closeKvPopovers();
  if (!next) return;
  pop.classList.remove('hidden');
  pop.dataset.open = 'true';
  positionFloatingLayer(pop, anchorEl, { alignRight: popoverId === 'kvHelpPopover', maxWidthCap: 300, maxHeightCap: 260, gap: 8, pad: 10, matchTriggerMinWidth: false });
}

const canSendToAgent = () => !IS_POPOUT && Boolean(mcpApp && (state.canSendMessage || state.canUpdateModelContext));
async function sendToAgent(text) {
  if (!text || IS_POPOUT || !mcpApp) return { mode: 'clipboard' };
  if (state.canSendMessage && typeof mcpApp.sendMessage === 'function') {
    await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
    return { mode: 'sent' };
  }
  if (state.canUpdateModelContext && typeof mcpApp.updateModelContext === 'function') {
    await mcpApp.updateModelContext({ content: [{ type: 'text', text }] });
    return { mode: 'attached' };
  }
  return { mode: 'clipboard' };
}

async function persistConfigPatch(patch) {
  const res = await callAppTool('app_config_manage', { action: 'update', patch });
  if (res?.config) state.config = res.config;
  if (res?.defaults) state.configDefaults = res.defaults;
  if (res?.popoutStatus) state.popoutStatus = res.popoutStatus;
  if (res?.patchSummary) state.patchSummary = res.patchSummary;
  return res;
}

function renderAllSelects(fromPoll = false) {
  renderPollSelect(fromPoll, { state, tr, getUiLang });
  renderFollowToggle({ state, tr, getUiLang });
  renderSessionSelect(fromPoll, { state, tr, getUiLang });
  renderCallsSelects();
  monitorStats.renderSelects?.();
  renderVaultSelects();
  monitorContext.renderContextModelSim();
  renderSelect('popoutSizeSelectHost', { id: 'popoutSize', value: state.config?.popout?.size || '460x720', options: getPopoutSizes(tr), fullWidth: true, skipIfOpen: fromPoll });
  reviewModule.renderSelects?.();
  promptsModule.renderSelects?.();
  appearanceModule.renderSelects?.();
  clampOpenSelectMenus();
}

// =========================================================================
// Instantiate Modular Subsystems
// =========================================================================
const nativeChrome = createNativeChromeModule({
  state, tr, getUiLang, isNativePopout: IS_NATIVE_POPOUT, popoutToken: POPOUT_TOKEN, popoutClientId: POPOUT_CLIENT_ID,
  persistConfigPatch, showToast,
  onSessionFollowSwitch: (convId) => { state.activeConversationId = convId; resetSessionViewState(state, prevDisplay); rpc.invalidateRev(); void pollAll(true); },
  onSizeMoveChange: (active) => {
    const isActive = Boolean(active);
    state.sizeMoveActive = isActive;
    document.body?.classList?.toggle('is-sizemove', isActive);
    if (!isActive) resizeScheduler.schedule();
  },
  onModeChanged: (mode) => { if (mode === 'console') resizeScheduler.schedule(); },
});

const monitorCalls = createMonitorCallsModule({ state, tr, getUiLang, callAppTool, renderCallsSelects, positionIndicator });
const monitorStats = createMonitorStatsModule({ state, tr, getUiLang, callAppTool, persistConfigPatch, renderCustomSelect: renderSelect, showToast, onOpenCapsule: () => monitorVault.openCapsuleModal() });
const fitCallsTableLayout = () => {
  // Keeps col-model-full / col-model-short visibility synced with dynamic table container width
  const tbl = document.getElementById('callsTable');
  if (tbl && !tbl.dataset.modelMode) tbl.dataset.modelMode = 'full';
  monitorCalls.fitCallsTableLayout();
};
const monitorVault = createMonitorVaultModule({
  state, tr, getUiLang, callAppTool, getMcpApp: () => mcpApp, showToast,
  openModal: modalCtrl.openModal, closeModal: modalCtrl.closeModal, positionIndicator, renderVaultSelects,
});
const modelParamsModal = createModelParamsModalModule({
  state, tr, persistConfigPatch, showToast, openModal: modalCtrl.openModal, closeModal: modalCtrl.closeModal, positionIndicator,
  onAfterSave: async () => {
    settingsModule.renderSettings();
    monitorContext.syncKvCountdownUi();
    rpc.invalidateRev();
    await pollAll(true);
  },
});
const monitorContext = createMonitorContextModule({
  state, prevDisplay, tr, getUiLang, localizeBreakdownItem, localizeDeferredItem, localizeInventoryGroup,
  callAppTool, getMcpApp: () => mcpApp, showToast, openModal: modalCtrl.openModal, closeModal: modalCtrl.closeModal,
  switchModule, switchTab, positionIndicator,
  onTelemetryUpdate: (ctx, metrics) => { nativeChrome.updateNativeTitleBarTelemetry(ctx, metrics); },
  onOpenCallsMatch: (alert, hay) => monitorCalls.focusAlertCall(alert, hay),
  onOpenCapsule: () => monitorVault.openCapsuleModal(),
  onOpenModelParams: (tab) => modelParamsModal.open(tab),
});
const reviewModule = createReviewModule({
  callAppTool, esc, tr, getUiLang, showToast, openModal: modalCtrl.openModal, closeModal: modalCtrl.closeModal,
  renderCustomSelect: renderSelect, getProjectDir: () => state.activeProjectDir,
  getConversationId: () => state.activeConversationId, canSendMessage: canSendToAgent, sendToAgent,
});
const governanceModule = createGovernanceModule({
  callAppTool, esc, tr, getUiLang, showToast, positionIndicator,
  onOpenSettings: () => openSettingsPage(), getProjectDir: () => state.activeProjectDir,
  canSendMessage: canSendToAgent, sendToAgent,
});
const promptsModule = createPromptsModule({
  callAppTool, esc, tr, showToast, openModal: modalCtrl.openModal, closeModal: modalCtrl.closeModal,
  renderCustomSelect: renderSelect, getMcpApp: () => mcpApp, isPopout: IS_POPOUT,
  getHostCaps: () => ({ canSendMessage: state.canSendMessage, canUpdateModelContext: state.canUpdateModelContext }),
});
const appearanceModule = createAppearanceModule({
  callAppTool, esc, showToast, openModal: modalCtrl.openModal, closeModal: modalCtrl.closeModal,
  positionIndicator, renderCustomSelect: renderSelect, onOpenSettings: () => openSettingsPage(),
  onGoI18nPatch: () => switchModule('clientMods', 'runtime'), popoutToken: POPOUT_TOKEN,
});
const clientModsModule = createClientModsModule({
  state, tr, esc, callAppTool, persistConfigPatch, appearanceModule,
  positionIndicator, showToast, openModal: modalCtrl.openModal, closeModal: modalCtrl.closeModal,
  onOpenRuntime: () => switchModule('clientMods', 'runtime'),
  onSettingsSync: () => settingsModule.renderSettings(),
  onModulesChanged: () => { syncModuleVisibility(); settingsModule.renderSettings(); },
});
const settingsModule = createSettingsModule({
  state, tr, getUiLang, normalizeUiLang, defaultUiLang: DEFAULT_UI_LANG,
  isPopout: IS_POPOUT, isNativePopout: IS_NATIVE_POPOUT, getDocumentTheme,
  callAppTool, getMcpApp: () => mcpApp, persistConfigPatch, applyUiLanguage, restartPollTimer,
  renderContext: (anim) => monitorContext.renderContext(anim), syncKvCountdownUi: () => monitorContext.syncKvCountdownUi(),
  renderNativePinButton: () => nativeChrome.renderNativePinButton(),
  onMiniBarOrderChanged: () => {
    nativeChrome.resetCache();
    const ctx = state.contextData;
    if (ctx) {
      const { kv, health } = monitorContext.syncKvCountdownUi();
      nativeChrome.updateNativeTitleBarTelemetry(ctx, { pct: Number(ctx.usedPercent) || 0, cache: Number(ctx.latestCacheHitRate) || 0, tps: Number(ctx.avgTps) || 0, kv, health });
    }
  },
  onOpenPopout: () => void openPopoutWindow({ manual: true }),
  onSetSharedWidth: (w) => nativeChrome.setSharedWidth(w),
  onRequestEnableClientMods: () => clientModsModule.openRiskModal(),
  onRequestRestorePatch: () => void clientModsModule.openRestoreConfirm(),
  onModulesChanged: () => {
    syncModuleVisibility();
    monitorContext.renderContext(false);
  },
  onOpenModelParams: (tab) => modelParamsModal.open(tab),
  onAfterConfigReset: async () => { rpc.invalidateRev(); syncModuleVisibility(); await pollAll(true); },
  onSoftReload: async () => {
    rpc.invalidateRev();
    monitorContext.resetCache();
    monitorCalls.resetCache();
    monitorStats.resetCache();
    monitorVault.resetCache();
    nativeChrome.resetCache();
    await hydrateInitialConfig();
    await pollAll(true);
    resizeScheduler.schedule();
  },
  showToast, openModal: modalCtrl.openModal, closeModal: modalCtrl.closeModal,
});

function repositionActiveIndicators() {
  if (state.activeModule === 'monitor') {
    positionIndicator('mainSegNav', 'mainSegIndicator');
    if (state.activeTab === 'calls') positionIndicator('callsModeNav', 'callsModeIndicator');
  } else if (state.activeModule === 'governance') governanceModule.positionSubNav?.();
  else if (state.activeModule === 'clientMods') clientModsModule.positionSubNav?.();
}

const resizeScheduler = createResizeScheduler(() => {
  repositionActiveIndicators();
  if (state.sizeMoveActive) return;
  if (state.activeModule === 'monitor' && state.activeTab === 'calls') fitCallsTableLayout();
  clampOpenSelectMenus();
  clampOpenKvPopovers();
  nativeChrome.fitNativeTitleBar();
});

// =========================================================================
// Navigation, Settings & i18n
// =========================================================================
function syncModuleVisibility() {
  for (const modId of OPTIONAL_MODULE_IDS) {
    const enabled = isModuleEnabled(state.config, modId);
    document.querySelectorAll(`#consoleRail [data-module="${modId}"], #consoleTopBar [data-module="${modId}"]`).forEach((btn) => btn.classList.toggle('hidden', !enabled));
  }
  if (!isModuleEnabled(state.config, state.activeModule)) state.activeModule = 'monitor';
  if (!isModuleEnabled(state.config, 'clientMods')) document.getElementById('i18nUpdateBanner')?.classList.add('hidden');
  syncNavState();
}

function syncNavState() {
  const activeKey = state.settingsOpen ? 'settings' : state.activeModule;
  for (const mod of VALID_CONSOLE_MODULES) document.getElementById(`module-${mod}`)?.classList.toggle('hidden', state.settingsOpen || state.activeModule !== mod);
  document.getElementById('module-settings')?.classList.toggle('hidden', !state.settingsOpen);
  document.querySelectorAll('#consoleRail [data-module], #consoleTopBar [data-module]').forEach((btn) => { btn.dataset.active = String(btn.dataset.module === activeKey); });
  for (const id of ['railSettingsBtn', 'topBarSettingsBtn']) { const btn = document.getElementById(id); if (btn) btn.dataset.active = String(state.settingsOpen); }
  // R2-2: Strict controller activate/deactivate on module transitions (zero idle timers/rAF when away)
  if (!IS_POPOUT && monitorCtrl) {
    if (!state.settingsOpen && state.activeModule === 'monitor') monitorCtrl.activate();
    else monitorCtrl.deactivate();
  }
}

function openSettingsPage() {
  if (!state.settingsOpen) state.prevModuleBeforeSettings = state.activeModule;
  state.settingsOpen = true;
  state.inSettings = true;
  syncNavState();
  settingsModule.renderSettings();
  renderAllSelects();
}

function closeSettingsPage() {
  state.settingsOpen = false;
  state.inSettings = false;
  if (!isModuleEnabled(state.config, state.activeModule)) state.activeModule = 'monitor';
  syncNavState();
  resizeScheduler.schedule();
}

function switchModule(mod, subTab = null, nestedTab = null) {
  const resolved = resolveModuleTarget(mod, subTab);
  const next = resolved.module;
  const targetSub = resolved.subTab;
  const targetNested = nestedTab || resolved.nestedTab;
  if (!isModuleEnabled(state.config, next)) {
    openSettingsPage();
    showToast(tr('toast.moduleDisabledOpenSettings'));
    return;
  }
  state.settingsOpen = false;
  state.inSettings = false;
  state.activeModule = next;
  syncNavState();
  if (next === 'monitor') {
    if (targetSub) switchTab(targetSub);
    else resizeScheduler.schedule();
  } else if (next === 'review') void reviewModule.activate();
  else if (next === 'governance') void governanceModule.activate(targetSub);
  else if (next === 'prompts') void promptsModule.activate();
  else if (next === 'clientMods') void clientModsModule.activate(targetSub, targetNested);
}

function switchTab(tab) {
  const valid = ['context', 'calls', 'stats', 'vault'];
  const next = valid.includes(tab) ? tab : 'context';
  state.activeTab = next;
  if (!IS_POPOUT && monitorCtrl) {
    monitorCtrl.switchTab(next);
    return;
  }
  for (const t of valid) {
    document.getElementById(`panel-${t}`)?.classList.toggle('hidden', t !== next);
  }
  document.querySelectorAll('#mainSegNav .seg-tab').forEach((b) => {
    b.dataset.active = String(b.dataset.tab === next);
  });
  requestAnimationFrame(() => positionIndicator('mainSegNav', 'mainSegIndicator'));
  if (next === 'calls') void monitorCalls.loadCalls(true);
  else if (next === 'stats') void monitorStats.loadStats(false);
  else if (next === 'vault') void monitorVault.loadVault();
}

function applyUiLanguage(lang) {
  const next = normalizeUiLang(lang || DEFAULT_UI_LANG);
  currentUiLang = next;
  if (state.config) state.config.uiLanguage = next;
  applyStaticTranslations(document, next);
  if (!IS_POPOUT && monitorCtrl) {
    monitorCtrl.setLang(next === 'en' ? 'en-US' : 'zh-CN');
  }
  monitorContext.resetCache();
  monitorCalls.resetCache();
  monitorStats.resetCache();
  monitorVault.resetCache();
  nativeChrome.resetCache();
  nativeChrome.renderNativePinButton();
  if (state.contextData) monitorContext.renderContext(false);
  if (state.callsData) monitorCalls.renderCalls();
  if (state.statsData) monitorStats.renderStats();
  if (state.vaultData) monitorVault.renderVault();
  reviewModule.renderAll?.();
  governanceModule.renderAll?.();
  promptsModule.renderAll?.();
  if (state.settingsOpen) settingsModule.renderSettings();
  renderAllSelects();
  resizeScheduler.schedule();
}

// =========================================================================
// R2: Desktop Open/Focus (Legacy globalLauncherView hijack removed per Rev.1 §1.1/§8.3)
// =========================================================================
let pollEpoch = 0;

function exitGlobalLauncherMode() {
  state.launcherMode = false;
  document.getElementById('appShell')?.classList.remove('hidden');
  resizeScheduler.schedule();
  if (!IS_POPOUT && monitorCtrl) void monitorCtrl.refresh({ force: true });
}

async function openPopoutWindow({ manual = false } = {}) {
  try {
    if (!IS_POPOUT && monitorTransport) {
      const res = await monitorTransport.openDesktop({ mode: state.config?.popout?.windowMode || 'console' });
      if (res?.ok && manual) {
        showToast(res.focused ? tr('toast.popoutFocused', { port: '' }) : tr('toast.popoutOpened'), 'success');
      } else if (!res?.ok && manual) {
        showToast(tr('toast.popoutFailed', { error: res?.code || res?.error || 'unavailable' }), 'error');
      }
      return;
    }
    const { width, height } = parseSizeDimensions(state.config?.popout?.size || '460x720');
    const res = await callAppTool('app_config_manage', {
      action: 'open_popout',
      theme: detectCurrentTheme(),
      width,
      height,
      alwaysOnTop: state.config?.popout?.alwaysOnTop !== false,
      windowMode: state.config?.popout?.windowMode || 'console',
    });
    if (res?.popoutStatus) state.popoutStatus = res.popoutStatus;
    if ((res?.opened || isPopoutOpen(res?.popoutStatus)) && manual) {
      const port = res?.popoutStatus?.port || state.popoutStatus?.port || '';
      const msgKey = res?.alreadyOpen ? 'toast.popoutFocused' : 'toast.popoutLaunched';
      showToast(port ? tr(msgKey, { port }) : tr('toast.popoutOpened'), 'success');
    } else if (manual) {
      showToast(tr('toast.popoutFailed', { error: res?.error || 'unavailable' }), 'error');
    }
  } catch (err) {
    if (manual) showToast(tr('toast.syncFailed', { error: err?.message || String(err) }), 'error');
  }
}

async function pollAll(force = false) {
  if (!IS_POPOUT && monitorCtrl) {
    if (!force && document.visibilityState !== 'visible') return;
    if (state.activeModule === 'monitor' && !state.settingsOpen) {
      await monitorCtrl.refresh({ force });
    }
    return;
  }
  if (state.launcherMode || state.sizeMoveActive) return;
  if (!force && document.visibilityState !== 'visible' && !(IS_NATIVE_POPOUT && state.windowMode === 'orb')) return;
  const epoch = ++pollEpoch;
  const svg = document.getElementById('refreshSvg');
  if (force && svg) svg.classList.add('spin-once');
  try {
    const ctx = await callAppTool(
      'app_get_context_breakdown',
      {
        conversationId: state.followMode === 'pinned' ? state.activeConversationId || undefined : undefined,
        projectDir: state.activeProjectDir || undefined,
        force: force ? true : undefined,
      },
      { useRevCache: !force }
    );
    if (epoch !== pollEpoch) return;
    if (ctx) {
      if (ctx.unchanged && state.contextData) {
        monitorContext.syncKvCountdownUi?.();
      } else {
        const prevConv = state.activeConversationId;
        state.contextData = ctx;
        if (ctx.conversationId) state.activeConversationId = ctx.conversationId;
        if (ctx.projectDir) state.activeProjectDir = ctx.projectDir;
        if (prevConv && ctx.conversationId && prevConv !== ctx.conversationId) resetSessionViewState(state, prevDisplay);
        monitorContext.renderContext(!force);
        renderSessionSelect(!force, { state, tr, getUiLang });
        renderFollowToggle({ state, tr, getUiLang });
      }
    }
    if (epoch !== pollEpoch) return;
    if (state.activeModule === 'monitor' && state.activeTab === 'calls') await monitorCalls.loadCalls(force);
    else if (state.activeModule === 'monitor' && state.activeTab === 'stats') await monitorStats.loadStats(force);
    else if (state.activeModule === 'monitor' && state.activeTab === 'vault' && force) await monitorVault.loadVault();
  } catch (err) {
    if (force && epoch === pollEpoch) showToast(tr('toast.syncFailed', { error: err?.message || String(err) }), 'error');
  } finally {
    if (force && svg) setTimeout(() => svg.classList.remove('spin-once'), 360);
  }
}

function restartPollTimer() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  const sec = Number(state.config?.pollIntervalSec ?? 5);
  if (sec > 0 && !state.launcherMode) {
    pollTimer = setInterval(() => void pollAll(false), Math.max(2, sec) * 1000);
  }
}

// =========================================================================
// Bootstrap (SEP-1865 Host or Standalone Popout)
// =========================================================================
async function hydrateInitialConfig() {
  try {
    const res = await callAppTool('app_config_manage', { action: 'get' });
    if (res?.config) state.config = res.config;
    if (res?.defaults) state.configDefaults = res.defaults;
    if (res?.popoutStatus) state.popoutStatus = res.popoutStatus;
    if (res?.patchSummary) state.patchSummary = res.patchSummary;
    syncModuleVisibility();
    applyUiLanguage(state.config?.uiLanguage || DEFAULT_UI_LANG);
    state.windowPinned = state.config?.popout?.alwaysOnTop !== false;
    nativeChrome.renderNativePinButton();

    if (IS_NATIVE_POPOUT) {
      nativeChrome.setWindowMode(state.config?.popout?.windowMode || 'console', { fromHost: true });
      postHostWindowMsg(state.windowPinned ? 'pin:1' : 'pin:0');
    }
    // R2: Never hijack sidebar into globalLauncherView when desktop window is open.
    const defMod = state.config?.console?.defaultModule;
    if (defMod && VALID_CONSOLE_MODULES.includes(defMod) && isModuleEnabled(state.config, defMod) && defMod !== state.activeModule) {
      switchModule(defMod);
    }
    // I18N_ISOLATED: Keep localization update banner permanently hidden (zero disturbance).
    document.getElementById('i18nUpdateBanner')?.classList.add('hidden');
  } catch {
    applyUiLanguage(DEFAULT_UI_LANG);
  }
}

async function bootstrap() {
  ensureIconSprite();
  applyStaticTranslations(document, currentUiLang);
  nativeChrome.setupNativeFramelessChrome();
  if (IS_POPOUT || !document.getElementById('hubMonitorRoot')) {
    monitorContext.bindEvents(); monitorCalls.bindEvents(); monitorStats.bindEvents(); monitorVault.bindEvents();
  }
  reviewModule.init();
  governanceModule.init();
  promptsModule.init();
  appearanceModule.init();
  clientModsModule.init();
  settingsModule.bindEvents();
  modelParamsModal.bindEvents();
  bindGlobalUiEvents({
    state, prevDisplay, tr, getUiLang, isNativePopout: IS_NATIVE_POPOUT, rpc, callAppTool, persistConfigPatch, modalCtrl,
    monitorContext, monitorCalls, monitorStats, monitorVault, reviewModule, governanceModule, promptsModule, appearanceModule,
    settingsModule, nativeChrome, resizeScheduler, renderCallsSelects, renderVaultSelects, renderAllSelects,
    closeSelectMenus, closeKvPopovers, toggleKvPopover, switchModule, switchTab, openSettingsPage, closeSettingsPage,
    openPopoutWindow, exitGlobalLauncherMode, pollAll, restartPollTimer,
  });
  document.getElementById('railDesktopBtn')?.addEventListener('click', () => void openPopoutWindow({ manual: true }));
  syncModuleVisibility();
  resizeScheduler.observe(document.getElementById('appShell'));
  resizeScheduler.observe(document.getElementById('mainSegNav'));

  const initialTheme = urlParams.get('theme');
  applyDocumentTheme(initialTheme === 'light' || initialTheme === 'dark' ? initialTheme : getDocumentTheme());

  if (IS_POPOUT) {
    document.body.classList.add('is-popout');
    nativeChrome.startPopoutClientLifecycle();
  } else {
    mcpApp = new App({ name: 'antigravity-hub', version: APP_VERSION });
    mcpApp.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) monitorCtrl ? monitorCtrl.handleHostThemeChange(ctx.theme) : applyDocumentTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
      if (ctx?.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
    };
    mcpApp.ontoolresult = (res) => {
      const sc = res?.structuredContent;
      if (!sc) return;
      if (sc.context) {
        state.contextData = sc.context;
        if (sc.context.conversationId) state.activeConversationId = sc.context.conversationId;
        if (sc.context.projectDir) state.activeProjectDir = sc.context.projectDir;
      }
      if (sc.config) {
        state.config = sc.config;
        syncModuleVisibility();
      }
      if (sc.disabledRequestedModule) {
        openSettingsPage();
        showToast(tr('toast.moduleDisabledOpenSettings'));
      } else if (sc.initialModule) {
        switchModule(sc.initialModule, sc.initialSubTab || sc.initialTab || null);
      } else if (sc.initialTab) {
        switchTab(sc.initialTab);
      }
    };
    try {
      await mcpApp.connect();
      const caps = mcpApp.getHostCapabilities();
      state.canUpdateModelContext = Boolean(caps?.updateModelContext);
      state.canSendMessage = Boolean(caps?.sendMessage);
      const hostCtx = mcpApp.getHostContext();
      if (hostCtx?.theme) applyDocumentTheme(hostCtx.theme);
      if (hostCtx?.styles?.variables) applyHostStyleVariables(hostCtx.styles.variables);
      if (hostCtx?.styles?.css?.fonts) applyHostFonts(hostCtx.styles.css.fonts);
    } catch {
      /* Standalone preview fallback */
    }

    // R2-2: Mount shared monitor controller inside #hubMonitorRoot (zero global ID hijack)
    const monitorRoot = document.getElementById('hubMonitorRoot');
    if (monitorRoot) {
      monitorTransport = createMcpAppBridgeTransport({
        getMcpApp: () => mcpApp,
        entryKind: urlParams.get('entryKind') || 'panel',
      });
      monitorCtrl = createMonitorController({
        rootEl: monitorRoot,
        transport: monitorTransport,
        hostAdapter: {
          initialLanguage: currentUiLang === 'en' ? 'en-US' : 'zh-CN',
          initialHostTheme: mcpApp?.getHostContext?.()?.theme || getDocumentTheme(),
          getScrollContainer: () => document.getElementById('consoleWorkspace'),
          onResolvedTheme: (effTheme, prefTheme) => {
            applyDocumentTheme(effTheme);
            if (prefTheme === 'light' || prefTheme === 'dark') document.documentElement.dataset.themeOverride = 'true';
            else delete document.documentElement.dataset.themeOverride;
            monitorRoot.dataset.theme = effTheme;
          },
          onOpenSettings: () => openSettingsPage(),
          showToast: (msg, tone) => showToast(msg, tone),
          onAfterRender: ({ cur }) => {
            if (cur?.conversationId) state.activeConversationId = cur.conversationId;
          },
          enhanceVaultPanel: (ctx) => enhanceMcpVaultPanel({
            ...ctx,
            transport: monitorTransport,
            openSaveModal: () => modalCtrl.openModal('vaultSaveModal'),
            openCapsuleModal: () => void monitorVault.openCapsuleModal(),
            onAfterMutate: () => monitorCtrl?.refreshVault(),
            showToast: (msg, tone) => showToast(msg, tone),
          }),
        },
      });
      window.__HUB_R2_MONITOR_CTRL__ = monitorCtrl;
      window.addEventListener('beforeunload', () => { monitorCtrl?.dispose(); }, { once: true });
    }
  }

  await hydrateInitialConfig();
  if (!IS_POPOUT && monitorCtrl) {
    if (!state.settingsOpen && state.activeModule === 'monitor') monitorCtrl.activate();
  } else if (!state.launcherMode) {
    await pollAll(true);
    restartPollTimer();
    monitorContext.startKvCountdownTimer();
  }
}

void bootstrap();
