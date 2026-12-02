/**
 * Client Mods Coordinator Module (v1.7.0):
 * Unifies the shared app.asar runtime (i18n + local wallpaper) behind a single high-risk module
 * with 3 decoupled sub-tabs:
 *   - runtime    : shared app.asar patch/restore lifecycle + independent feature sub-toggles
 *   - i18n       : dictionary management + immunity/brand rules
 *   - appearance : local wallpaper library + live tuning + rotation pool
 */

import { isModuleEnabled } from '../../core/module-registry.mjs';

export function createClientModsModule({
  state,
  tr,
  callAppTool,
  persistConfigPatch,
  i18nModule,
  appearanceModule,
  positionIndicator,
  showToast,
  openModal,
  closeModal,
  onModulesChanged,
  onOpenRuntime,
}) {
  const cmState = {
    activeSubTab: 'runtime', // 'runtime' | 'i18n' | 'appearance'
    loaded: false,
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function positionSubNav() {
    positionIndicator('cmSegNav', 'cmSegIndicator');
    if (cmState.activeSubTab === 'i18n') {
      i18nModule.positionSubNav?.();
    } else if (cmState.activeSubTab === 'appearance') {
      appearanceModule.positionSubNav?.();
    }
  }

  function syncFeatureSwitches() {
    const i18nOn = Boolean(state.config?.i18n?.enabled);
    const sw = byId('cmI18nFeatureSwitch');
    if (sw) {
      sw.dataset.on = String(i18nOn);
      sw.setAttribute('aria-checked', String(i18nOn));
    }
    const pill = byId('cmI18nStatePill');
    if (pill) {
      pill.textContent = i18nOn ? tr('common.on') : tr('common.off');
      pill.style.color = i18nOn ? 'var(--success)' : 'var(--muted-foreground)';
      pill.style.borderColor = i18nOn ? 'var(--success)' : 'var(--border)';
    }
  }

  function setSubTab(tab, nestedTab = null) {
    const valid = ['runtime', 'i18n', 'appearance'];
    const next = valid.includes(tab) ? tab : 'runtime';
    cmState.activeSubTab = next;

    valid.forEach((t) => {
      byId(`cm-panel-${t}`)?.classList.toggle('hidden', t !== next);
      const btn = document.querySelector(`#cmSegNav [data-cm-tab="${t}"]`);
      if (btn) btn.dataset.active = String(t === next);
    });

    requestAnimationFrame(positionSubNav);

    if (next === 'runtime') {
      syncFeatureSwitches();
      void i18nModule.loadStatus(false);
      void appearanceModule.loadStatus(false);
    } else if (next === 'i18n') {
      const inner = nestedTab && ['dict', 'rules'].includes(nestedTab) ? nestedTab : null;
      void i18nModule.activate(inner);
    } else if (next === 'appearance') {
      const inner = nestedTab && ['gallery', 'tuning', 'rotation'].includes(nestedTab) ? nestedTab : null;
      void appearanceModule.activate(inner);
    }
  }

  function openRiskModal() {
    const ackBox = byId('i18nRiskAckCheckbox');
    const confirmBtn = byId('i18nRiskConfirmBtn');
    if (ackBox) ackBox.checked = false;
    if (confirmBtn) confirmBtn.disabled = true;
    openModal('i18nRiskModal');
  }

  async function openRestoreConfirm() {
    await i18nModule.loadStatus(false);
    i18nModule.openPatchConfirm?.('restore');
  }

  async function refreshAll(showFeedback = false) {
    const svg = byId('cmRefreshSvg');
    if (svg) {
      svg.style.transition = 'transform 480ms cubic-bezier(0.22, 1, 0.36, 1)';
      svg.style.transform = 'rotate(360deg)';
      setTimeout(() => {
        svg.style.transition = 'none';
        svg.style.transform = 'rotate(0deg)';
      }, 500);
    }
    await Promise.all([i18nModule.loadStatus(false), appearanceModule.loadStatus(false)]);
    syncFeatureSwitches();
    if (showFeedback) {
      showToast(tr('toast.clientModsRefreshed'));
    }
  }

  function handleI18nStatusChange(data, onSettingsSync) {
    if (data?.config && state.config) {
      state.config.i18n = { ...(state.config.i18n || {}), ...data.config };
    }
    if (data?.status) {
      state.patchSummary = {
        status: data.status,
        patched: data.status === 'patched_by_console' || data.status === 'patched_by_other',
        outdated: data.status === 'outdated_after_update',
        hasCleanBackup: Boolean(data.hasCleanBackup),
        installedVersion: data.appVersion || null,
      };
    }
    syncFeatureSwitches();
    onSettingsSync?.();
    const modsOn = isModuleEnabled(state.config, 'clientMods');
    const shouldAlert = modsOn && (data?.status === 'outdated_after_update' || data?.status === 'patched_by_other');
    byId('railClientModsAlertDot')?.classList.toggle('hidden', !shouldAlert);
    byId('topBarClientModsDot')?.classList.toggle('hidden', !shouldAlert);
    const banner = byId('i18nUpdateBanner');
    if (banner) {
      const showBanner = modsOn && data?.status === 'outdated_after_update' && !state.i18nBannerDismissed && data?.config?.updateReminderEnabled !== false;
      banner.classList.toggle('hidden', !showBanner);
    }
  }

  function init() {
    byId('i18nBannerGoBtn')?.addEventListener('click', () => {
      byId('i18nUpdateBanner')?.classList.add('hidden');
      onOpenRuntime?.();
    });
    byId('i18nBannerDismissBtn')?.addEventListener('click', () => {
      state.i18nBannerDismissed = true;
      byId('i18nUpdateBanner')?.classList.add('hidden');
    });
    document.querySelectorAll('#cmSegNav [data-cm-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setSubTab(btn.dataset.cmTab));
    });

    byId('cmRefreshBtn')?.addEventListener('click', () => void refreshAll(true));
    byId('cmGoI18nBtn')?.addEventListener('click', () => setSubTab('i18n'));
    byId('cmGoAppearanceBtn')?.addEventListener('click', () => setSubTab('appearance'));
    byId('i18nGoRuntimeBtn')?.addEventListener('click', () => setSubTab('runtime'));
    byId('appGoRuntimePatchBtn')?.addEventListener('click', () => setSubTab('runtime'));

    byId('cmI18nFeatureSwitch')?.addEventListener('click', () => {
      const next = !Boolean(state.config?.i18n?.enabled);
      void (async () => {
        try {
          const res = await callAppTool('app_i18n_manage', {
            action: 'update_config',
            patch: { enabled: next },
          });
          if (res?.config && state.config) {
            state.config.i18n = { ...(state.config.i18n || {}), ...res.config };
          }
          syncFeatureSwitches();
          await i18nModule.loadStatus(false);
          showToast(next ? tr('toast.i18nSubOn') : tr('toast.i18nSubOff'));
        } catch (err) {
          showToast(tr('toast.syncFailed', { error: err?.message || String(err) }), 'error');
        }
      })();
    });

    byId('cmDisableModuleBtn')?.addEventListener('click', () => {
      void (async () => {
        try {
          await persistConfigPatch({ modules: { clientMods: false } });
          onModulesChanged?.();
          showToast(tr('toast.clientModsDisabled'));
        } catch (err) {
          showToast(tr('toast.syncFailed', { error: err?.message || String(err) }), 'error');
        }
      })();
    });

    byId('i18nRiskAckCheckbox')?.addEventListener('change', (e) => {
      const confirmBtn = byId('i18nRiskConfirmBtn');
      if (confirmBtn) confirmBtn.disabled = !e.target.checked;
    });

    byId('i18nRiskConfirmBtn')?.addEventListener('click', () => {
      const ackBox = byId('i18nRiskAckCheckbox');
      if (ackBox && !ackBox.checked) return;
      closeModal('i18nRiskModal');
      const ackTs = new Date().toISOString();
      void (async () => {
        try {
          await persistConfigPatch({
            modules: { clientMods: true },
            clientMods: { riskAcknowledgedAt: ackTs },
          });
          onModulesChanged?.({ autoOpenClientMods: false });
          showToast(tr('toast.clientModsEnabled'));
        } catch (err) {
          showToast(tr('toast.syncFailed', { error: err?.message || String(err) }), 'error');
        }
      })();
    });
  }

  async function activate(subTab = null, nestedTab = null) {
    cmState.loaded = true;
    const target = subTab && ['runtime', 'i18n', 'appearance'].includes(subTab) ? subTab : cmState.activeSubTab;
    setSubTab(target, nestedTab);
  }

  return {
    init,
    activate,
    setSubTab,
    positionSubNav,
    syncFeatureSwitches,
    handleI18nStatusChange,
    openRiskModal,
    openRestoreConfirm,
    refreshAll,
  };
}
