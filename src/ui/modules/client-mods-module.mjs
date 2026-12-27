/**
 * Client Mods Coordinator Module (v2.0.0 — i18n Isolated):
 * Focuses strictly on optional Local Wallpaper + read-only app.asar runtime status
 * and lossless original app.asar restore (localization is permanently isolated).
 */

import { isModuleEnabled } from '../../core/module-registry.mjs';

const RUNTIME_STATUS_META = {
  unpatched: {
    pill: '官方原版',
    tone: 'neutral',
    title: 'Antigravity 当前为官方纯净原版',
    desc: '未注入任何客户端补丁；如需启用本地壁纸，可先开启「客户端增强」并应用零翻译壁纸运行时。',
  },
  patched_by_console: {
    pill: '运行时已就绪',
    tone: 'success',
    title: '本地壁纸共享运行时运行正常（零汉化）',
    desc: '汉化翻译已彻底隔离关闭，绝不干扰 Antigravity 官方中文界面；随时可一键无损还原官方原版。',
  },
  patched_by_other: {
    pill: '检测到第三方补丁',
    tone: 'warning',
    title: '检测到第三方 app.asar 补丁',
    desc: '建议优先点击下方「一键还原原版」恢复官方纯净客户端。',
  },
  outdated_after_update: {
    pill: '官方更新已覆盖',
    tone: 'warning',
    title: 'Antigravity 已升级为新版本',
    desc: '客户端已恢复官方新版本；如仍需本地壁纸，可按需重新应用零翻译壁纸运行时。',
  },
  not_found: {
    pill: '未检测到客户端',
    tone: 'error',
    title: '未自动探测到 Antigravity 安装目录',
    desc: '仅影响本地壁纸与旧补丁还原，不影响监控、审查、治理与记忆库核心功能。',
  },
};

function fmtBytes(n) {
  const num = Number(n) || 0;
  if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MiB`;
  if (num >= 1024) return `${(num / 1024).toFixed(1)} KiB`;
  return num > 0 ? `${num} B` : '';
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return String(iso);
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

export function createClientModsModule({
  state,
  tr,
  esc = (s) => String(s ?? ''),
  callAppTool,
  persistConfigPatch,
  appearanceModule,
  positionIndicator,
  showToast,
  openModal,
  closeModal,
  onModulesChanged,
  onSettingsSync,
  onOpenRuntime,
}) {
  const cmState = {
    activeSubTab: 'runtime', // 'runtime' | 'appearance'
    loaded: false,
    statusData: null,
    pendingPatchAction: null, // 'apply' | 'restore'
    busyPatch: false,
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function positionSubNav() {
    positionIndicator('cmSegNav', 'cmSegIndicator');
    if (cmState.activeSubTab === 'appearance') {
      appearanceModule.positionSubNav?.();
    }
  }

  function renderRuntimeStatus() {
    const data = cmState.statusData;
    const code = data?.status || 'not_found';
    const meta = RUNTIME_STATUS_META[code] || RUNTIME_STATUS_META.not_found;
    const modsEnabled = isModuleEnabled(state.config, 'clientMods');
    const hasMatchingCleanBackup = Boolean(data?.hasMatchingCleanBackup);
    const jobRefTs = Date.parse(data?.lastJob?.updatedAt || data?.lastJob?.startedAt || '');
    const jobRunning =
      (data?.lastJob?.status === 'running' || data?.lastJob?.status === 'queued') &&
      Number.isFinite(jobRefTs) &&
      Date.now() - jobRefTs <= 120000;

    const headerPill = byId('i18nHeaderStatusPill');
    if (headerPill) {
      headerPill.textContent = meta.pill;
      headerPill.dataset.tone = meta.tone;
    }
    const statusPill = byId('i18nStatusPill');
    if (statusPill) {
      statusPill.textContent = meta.pill;
      statusPill.dataset.tone = meta.tone;
    }
    const verEl = byId('i18nAppVersion');
    if (verEl) {
      verEl.textContent = data?.appVersion ? `Antigravity v${data.appVersion}` : '版本未探测';
      if (data?.electronVersion) {
        verEl.title = data?.appVersion
          ? `Antigravity v${data.appVersion} / Electron v${data.electronVersion}`
          : `Electron v${data.electronVersion}`;
      } else {
        verEl.removeAttribute?.('title');
      }
    }
    const titleEl = byId('i18nStatusTitle');
    if (titleEl) titleEl.textContent = meta.title;
    const descEl = byId('i18nStatusDesc');
    if (descEl) {
      let detail = meta.desc;
      if (code === 'patched_by_console' && data?.consolePatchMeta?.patchedAt) {
        detail += `（应用时间：${fmtDateTime(data.consolePatchMeta.patchedAt)}）`;
      }
      descEl.textContent = detail;
    }

    const pathEl = byId('i18nDetectedPathInfo');
    if (pathEl) {
      pathEl.textContent = data?.asarPath || data?.installDir || '未检测到 Antigravity 安装目录';
    }

    const tpCard = byId('i18nThirdPartyPlanCard');
    const tpBadge = byId('i18nThirdPartyBadge');
    const tpDesc = byId('i18nThirdPartyPlanDesc');
    const tpRestoreBtn = byId('i18nRestoreFromThirdPartyBtn');
    if (tpCard) {
      const isThirdParty = code === 'patched_by_other';
      tpCard.classList.toggle('hidden', !isThirdParty);
      if (isThirdParty) {
        if (tpBadge) {
          tpBadge.textContent = data?.thirdPartyMeta?.tool || '第三方补丁';
        }
        if (tpDesc) {
          tpDesc.textContent = hasMatchingCleanBackup
            ? '检测到同版本纯净原版备份，可一键移除第三方补丁并恢复官方原版。'
            : '仅检测到版本不匹配的旧备份或无原版备份，已锁定还原以防误降级；建议重新安装官方客户端。';
        }
        if (tpRestoreBtn) {
          tpRestoreBtn.disabled = cmState.busyPatch || jobRunning || !hasMatchingCleanBackup;
        }
      }
    }

    const applyBtn = byId('i18nApplyBtn');
    if (applyBtn) {
      applyBtn.disabled =
        cmState.busyPatch ||
        jobRunning ||
        !modsEnabled ||
        code === 'not_found' ||
        (code === 'patched_by_other' && !hasMatchingCleanBackup);
    }

    const restoreBtn = byId('i18nRestoreBtn');
    if (restoreBtn) {
      const canRestore =
        (code === 'patched_by_console' && (hasMatchingCleanBackup || !data?.hasCleanBackup)) ||
        (code === 'patched_by_other' && hasMatchingCleanBackup);
      restoreBtn.disabled = cmState.busyPatch || jobRunning || !canRestore;
    }

    const backups = Array.isArray(data?.backups) ? data.backups : [];
    const backupCountEl = byId('i18nBackupCountBadge');
    if (backupCountEl) backupCountEl.textContent = `${backups.length} 个`;
    const backupsListEl = byId('i18nBackupsList');
    if (backupsListEl) {
      if (backups.length === 0) {
        backupsListEl.innerHTML = '<div class="px-5 py-4 text-xs text-muted">暂无原版备份记录</div>';
      } else {
        backupsListEl.innerHTML = backups
          .map((b) => {
            const verTag = b.appVersion ? `v${esc(b.appVersion)}` : '未知版本';
            const staleTag = b.matchesCurrentVersion === false ? ' <span class="agy-pill text-xs">旧版备份</span>' : '';
            return `<div class="px-5 py-3 flex items-center justify-between gap-2 text-xs">
              <div class="min-w-0">
                <div class="font-medium text-fg mono-num truncate">${esc(b.name || 'app.asar.bak')}</div>
                <div class="text-muted mt-0.5 mono-num">${verTag} ${fmtBytes(b.size)}</div>
              </div>
              <div class="shrink-0">${staleTag}</div>
            </div>`;
          })
          .join('');
      }
    }

    const jobBadge = byId('i18nLastJobBadge');
    const jobBox = byId('i18nLastJobBox');
    if (jobBadge && jobBox) {
      const job = data?.lastJob;
      if (!job) {
        jobBadge.textContent = '空闲';
        jobBox.textContent = '尚未执行过运行时补丁或还原任务。';
      } else {
        jobBadge.textContent = job.status || '未知';
        jobBox.textContent = `${job.message || job.action || ''}${job.updatedAt ? `（${fmtDateTime(job.updatedAt)}）` : ''}`;
      }
    }
  }

  function handleRuntimeStatusChange(data) {
    if (data?.status) {
      state.patchSummary = {
        status: data.status,
        patched: data.status === 'patched_by_console' || data.status === 'patched_by_other',
        outdated: data.status === 'outdated_after_update',
        hasCleanBackup: Boolean(data.hasCleanBackup),
        installedVersion: data.appVersion || null,
      };
    }
    onSettingsSync?.();
    // Never disturb users with localization banners when wallpaper/clientMods is disabled.
    byId('i18nUpdateBanner')?.classList.add('hidden');
    const modsOn = isModuleEnabled(state.config, 'clientMods');
    const shouldAlert = modsOn && (data?.status === 'outdated_after_update' || data?.status === 'patched_by_other');
    byId('railClientModsAlertDot')?.classList.toggle('hidden', !shouldAlert);
    byId('topBarClientModsDot')?.classList.toggle('hidden', !shouldAlert);
  }

  async function loadRuntimeStatus(showErrorToast = false) {
    try {
      const res = await callAppTool('app_i18n_manage', { action: 'status' });
      cmState.statusData = res?.status ? res : res?.data || res;
      renderRuntimeStatus();
      handleRuntimeStatusChange(cmState.statusData);
      return cmState.statusData;
    } catch (err) {
      if (showErrorToast) showToast(tr('toast.syncFailed', { error: err?.message || String(err) }), 'error');
      return null;
    }
  }

  function openPatchConfirm(action) {
    const isApply = action === 'apply';
    if (isApply && !isModuleEnabled(state.config, 'clientMods')) {
      openRiskModal();
      showToast('客户端增强默认已关闭，请先阅读风险提示并确认开启');
      return;
    }
    cmState.pendingPatchAction = action;
    const data = cmState.statusData || {};
    const titleEl = byId('i18nPatchConfirmTitle');
    const submitBtn = byId('i18nPatchConfirmSubmitBtn');
    const metaEl = byId('i18nPatchConfirmMeta');
    const riskWarnEl = byId('i18nPatchRiskWarn');

    if (riskWarnEl) riskWarnEl.classList.toggle('hidden', !isApply);
    if (titleEl) {
      titleEl.textContent = isApply ? '确认应用本地壁纸运行时（零汉化）' : '确认还原 Antigravity 官方原版';
    }
    if (submitBtn) {
      submitBtn.textContent = isApply ? '确认应用并重启' : '确认还原并重启';
    }
    if (metaEl) {
      metaEl.innerHTML = `
        <div>目标目录：${esc(data.installDir || '未探测')}</div>
        <div>客户端版本：${esc(data.appVersion ? `v${data.appVersion}` : '未知')}${data.electronVersion ? `（Electron v${esc(data.electronVersion)}）` : ''}</div>
        <div>纯净原版备份：${data.hasMatchingCleanBackup ? '同版本已就绪' : data.hasCleanBackup ? '仅存在旧版备份（已防降级锁定）' : isApply ? '将自动创建' : '无'}</div>
      `;
    }
    openModal('i18nPatchConfirmModal');
  }

  async function executeConfirmedPatch() {
    const action = cmState.pendingPatchAction;
    if (!action) return;
    closeModal('i18nPatchConfirmModal');
    cmState.busyPatch = true;
    renderRuntimeStatus();
    const isApply = action === 'apply';
    try {
      const res = isApply
        ? await callAppTool('app_appearance_manage', { action: 'apply_runtime' })
        : await callAppTool('app_i18n_manage', { action: 'restore_patch' });
      showToast(
        res?.message ||
          (isApply
            ? '已启动后台壁纸运行时任务，Antigravity 将在约 3~5 秒内短暂重启生效'
            : '已启动后台还原任务，Antigravity 将在约 3~5 秒内短暂重启恢复原版')
      );
      await loadRuntimeStatus(false);
    } catch (err) {
      showToast(`${isApply ? '应用运行时' : '还原原版'}失败：${err?.message || String(err)}`, 'error');
    } finally {
      cmState.busyPatch = false;
      renderRuntimeStatus();
    }
  }

  function setSubTab(tab, nestedTab = null) {
    const valid = ['runtime', 'appearance'];
    const next = valid.includes(tab) ? tab : 'runtime';
    cmState.activeSubTab = next;

    valid.forEach((t) => {
      byId(`cm-panel-${t}`)?.classList.toggle('hidden', t !== next);
      const btn = document.querySelector(`#cmSegNav [data-cm-tab="${t}"]`);
      if (btn) btn.dataset.active = String(t === next);
    });

    requestAnimationFrame(positionSubNav);

    if (next === 'runtime') {
      void loadRuntimeStatus(false);
      void appearanceModule.loadStatus(false);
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
    await loadRuntimeStatus(false);
    openPatchConfirm('restore');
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
    await Promise.all([loadRuntimeStatus(false), appearanceModule.loadStatus(false)]);
    if (showFeedback) {
      showToast(tr('toast.clientModsRefreshed'));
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
    byId('cmGoAppearanceBtn')?.addEventListener('click', () => setSubTab('appearance'));
    byId('appGoRuntimePatchBtn')?.addEventListener('click', () => setSubTab('runtime'));
    byId('i18nApplyBtn')?.addEventListener('click', () => openPatchConfirm('apply'));
    byId('i18nRestoreBtn')?.addEventListener('click', () => openPatchConfirm('restore'));
    byId('i18nRestoreFromThirdPartyBtn')?.addEventListener('click', () => openPatchConfirm('restore'));
    byId('i18nPatchConfirmSubmitBtn')?.addEventListener('click', () => void executeConfirmedPatch());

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
    const target = subTab && ['runtime', 'appearance'].includes(subTab) ? subTab : cmState.activeSubTab;
    setSubTab(target, nestedTab);
  }

  return {
    init,
    activate,
    setSubTab,
    positionSubNav,
    loadRuntimeStatus,
    openRiskModal,
    openRestoreConfirm,
    refreshAll,
  };
}
