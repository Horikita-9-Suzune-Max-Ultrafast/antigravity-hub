/*
 * Shared Monitor UI primitives (single source of truth for Desktop & MCP-App).
 */
import { esc, fmtElapsedMs, icon } from './format.mjs';

export const DAEMON_STATE_NOTICES = Object.freeze({
  DAEMON_DRAINING: {
    zh: '监控核心正在优雅停机，稍后将自动重连…',
    en: 'Monitor core is draining; reconnecting shortly…',
    tone: 'warning',
    pausePolling: false,
  },
  LEGACY_WRITER_ACTIVE: {
    zh: '检测到旧版 R1 独立监控正在运行，已暂停写库以防冲突。请关闭旧版后重试。',
    en: 'Legacy R1 standalone monitor is active; writes paused to prevent conflict.',
    tone: 'warning',
    pausePolling: true,
  },
  MAINTENANCE_LOCKED: {
    zh: '正在执行维护升级，监控已暂停自动拉起。',
    en: 'Maintenance upgrade in progress; auto-start paused.',
    tone: 'info',
    pausePolling: true,
  },
  DAEMON_USER_SHUTDOWN: {
    zh: '监控核心已手动停止。不会自动重启，点击下方按钮可重新启动。',
    en: 'Monitor core was manually stopped. Click below to restart.',
    tone: 'warning',
    pausePolling: true,
    showRestartBtn: true,
  },
  VERSION_MISMATCH: {
    zh: '监控核心协议版本不兼容，请更新或重启相关进程。',
    en: 'Monitor core protocol version mismatch.',
    tone: 'warning',
    pausePolling: true,
  },
});

export function renderCustomSelectHtml(state, { id, value, options, compact, fullWidth, alignRight }) {
  const isOpen = state.openSelectId === id;
  const opts = options.length ? options : [{ value: '', label: '—' }];
  const current = opts.find((o) => String(o.value) === String(value)) || opts[0];
  return `<button type="button" class="agy-select-trigger ${compact ? 'compact-trigger' : ''} ${fullWidth ? 'w-full' : ''}" aria-expanded="${isOpen}" data-select-toggle="${esc(id)}"><span class="truncate">${esc(current.label)}</span>${icon('chevron-down', compact ? 12 : 14, 'agy-select-chevron')}</button><div class="agy-select-menu ${alignRight ? 'align-right' : ''} ${fullWidth ? 'w-full' : ''}" data-open="${isOpen}">${opts
    .map(
      (o) =>
        `<button type="button" class="agy-select-opt" data-selected="${String(o.value) === String(current.value)}" data-select-pick="${esc(id)}" data-select-val="${esc(o.value)}"><span class="truncate">${esc(o.label)}</span>${String(o.value) === String(current.value) ? icon('check', 13) : ''}</button>`
    )
    .join('')}</div>`;
}

export function clampOpenSelectMenus(rootEl, state) {
  if (!rootEl || !state?.openSelectId) return;
  const menus = rootEl.querySelectorAll('.agy-select-menu[data-open="true"]');
  const rootRect = rootEl.getBoundingClientRect ? rootEl.getBoundingClientRect() : { left: 0, right: window.innerWidth || 0 };
  const viewW = window.innerWidth || rootRect.right || 0;
  const minLeft = Math.max(8, (rootRect.left || 0) + 8);
  const maxRight = Math.min(viewW - 8, (rootRect.right || viewW) - 8);
  menus.forEach((menu) => {
    menu.style.transform = '';
    const rect = menu.getBoundingClientRect();
    if (rect.width <= 0) return;
    let shiftX = 0;
    if (rect.right > maxRight) shiftX -= rect.right - maxRight;
    if (rect.left + shiftX < minLeft) shiftX += minLeft - (rect.left + shiftX);
    if (Math.abs(shiftX) >= 1) menu.style.transform = `translate3d(${Math.round(shiftX)}px, 0, 0)`;
  });
}

export function positionSegIndicator(nav, ind) {
  if (!nav || !ind) return;
  const activeBtn = nav.querySelector('.seg-tab[data-active="true"]');
  if (!activeBtn) {
    ind.style.opacity = '0';
    return;
  }
  const navRect = nav.getBoundingClientRect();
  const btnRect = activeBtn.getBoundingClientRect();
  if (navRect.width <= 0 || btnRect.width <= 0) return;
  ind.style.opacity = '1';
  ind.style.width = `${btnRect.width.toFixed(1)}px`;
  ind.style.transform = `translate3d(${(btnRect.left - navRect.left).toFixed(1)}px, 0, 0)`;
}

export function setContextSegHighlight($, segId) {
  const segBar = $('ctxSegBar');
  const bdList = $('ctxBreakdownList');
  const hint = $('ctxHoverHint');
  const segs = segBar ? segBar.querySelectorAll('.ctx-seg[data-seg-id]') : [];
  const rows = bdList ? bdList.querySelectorAll('.ctx-row[data-seg-id]') : [];
  if (!segId) {
    segs.forEach((el) => el.classList.remove('ctx-dimmed'));
    rows.forEach((el) => {
      el.classList.remove('ctx-dimmed');
      el.dataset.hl = 'false';
    });
    if (hint) hint.dataset.show = 'false';
    return;
  }
  let matchedTitle = '';
  segs.forEach((el) => {
    const hit = el.dataset.segId === segId;
    el.classList.toggle('ctx-dimmed', !hit);
    if (hit && el.title) matchedTitle = el.title;
  });
  rows.forEach((el) => {
    const hit = el.dataset.segId === segId;
    el.classList.toggle('ctx-dimmed', !hit);
    el.dataset.hl = String(hit);
  });
  if (hint && matchedTitle) {
    hint.textContent = matchedTitle;
    hint.dataset.show = 'true';
  }
}

export function renderMonitorHeader({ $, rootEl, state, snap, t, canSyncPinAll = false }) {
  const cur = snap?.current || null;
  const follow = snap?.follow || { mode: state.prefs.followMode, reason: null, missingPinned: false };
  const list = Array.isArray(snap?.sessionList) ? snap.sessionList : [];
  const en = state.lang === 'en-US';

  const errBar = $('errorNoticeBar');
  if (errBar) {
    const stateMeta = state.daemonStateCode ? DAEMON_STATE_NOTICES[state.daemonStateCode] : null;
    if (stateMeta) {
      errBar.dataset.tone = stateMeta.tone || 'warning';
      const txt = en ? stateMeta.en : stateMeta.zh;
      const restartHtml = stateMeta.showRestartBtn
        ? ` <button type="button" class="agy-btn agy-btn-primary agy-btn-sm ml-2" data-action="restart-daemon">${esc(en ? 'Restart Core' : '重新启动核心')}</button>`
        : '';
      errBar.innerHTML = `<span>${esc(txt)}</span>${restartHtml}`;
      errBar.classList.remove('hidden');
    } else {
      const msg = state.lastError || snap?.lastSyncError || '';
      if (msg) {
        errBar.dataset.tone = 'warning';
        errBar.textContent = msg;
        errBar.classList.remove('hidden');
      } else {
        errBar.classList.add('hidden');
      }
    }
  }

  const effectiveMode =
    follow.mode === 'recent' || follow.mode === 'pin' || follow.mode === 'view'
      ? follow.mode
      : state.prefs.followMode;

  const host = $('sessionSelectHost');
  if (host) {
    const isOpen = state.openSelectId === 'sessionSelect';
    const chipLabel = t(`follow.chip.${effectiveMode}`);
    const curTitle = cur?.title || (en ? 'No session' : '暂无会话');

    host.innerHTML = `<button type="button" class="agy-select-trigger w-full" aria-expanded="${isOpen}" data-select-toggle="sessionSelect"><span class="session-trigger-inner"><span class="session-mode-chip" data-mode="${esc(effectiveMode)}"><span class="session-mode-dot"></span><span>${esc(chipLabel)}</span></span><span class="truncate text-fg">${esc(curTitle)}</span></span>${icon('chevron-down', 14, 'agy-select-chevron')}</button><div class="agy-select-menu w-full" data-open="${isOpen}"><div class="session-menu-caption">${esc(en ? 'Follow Strategy' : '会话跟随策略')}</div><button type="button" class="agy-select-opt" data-selected="${effectiveMode === 'view'}" data-select-pick="sessionSelect" data-select-val="__mode_view__"><span class="flex items-center gap-2"><span class="session-mode-chip" data-mode="view"><span class="session-mode-dot"></span>${esc(t('follow.chip.view'))}</span><span class="text-muted">${esc(en ? 'Follow active tab' : '严格跟随当前查看')}</span></span>${effectiveMode === 'view' ? icon('check', 13) : ''}</button><button type="button" class="agy-select-opt" data-selected="${effectiveMode === 'recent'}" data-select-pick="sessionSelect" data-select-val="__mode_recent__"><span class="flex items-center gap-2"><span class="session-mode-chip" data-mode="recent"><span class="session-mode-dot"></span>${esc(t('follow.chip.recent'))}</span><span class="text-muted">${esc(en ? 'Follow latest call' : '追踪最近产生请求')}</span></span>${effectiveMode === 'recent' ? icon('check', 13) : ''}</button><div class="session-menu-divider"></div><div class="session-menu-caption">${esc(en ? 'Pin Specific Session' : '固定到指定会话')}</div>${list
      .map((s) => {
        const isCur = s.conversationId === cur?.conversationId;
        const isPinned = effectiveMode === 'pin' && (follow.pinnedConversationId || state.prefs.pinnedConversationId || cur?.conversationId) === s.conversationId;
        return `<button type="button" class="agy-select-opt" data-selected="${isCur}" data-select-pick="sessionSelect" data-select-val="${esc(s.conversationId)}"><span class="flex items-center gap-1.5 min-w-0">${s.isActive === true ? '<span class="session-live-dot"></span>' : ''}<span class="truncate">${esc(s.title || s.conversationId)}</span></span><span class="flex items-center gap-1.5 shrink-0 mono-num text-muted">${isPinned ? `<span class="agy-pill" data-tone="warning">${esc(t('follow.pin'))}</span>` : ''}<span>${s.requestCount != null ? s.requestCount : '—'} ${en ? 'req' : '步'}</span>${isCur ? icon('check', 13) : ''}</span></button>`;
      })
      .join('')}${canSyncPinAll ? `<div class="session-menu-divider"></div><button type="button" class="agy-select-opt" data-select-pick="sessionSelect" data-select-val="__sync_pin_all__"><span class="text-primary font-medium">${esc(en ? 'Sync current session to Desktop & Panel' : '一键同步当前会话到桌面与面板')}</span></button>` : ''}<div class="session-menu-divider"></div><button type="button" class="agy-select-opt" data-select-pick="sessionSelect" data-select-val="__open_all_history__"><span class="text-primary font-medium">${esc(en ? 'Search all discovered sessions in Stats →' : '在「统计」中搜索全部已发现历史会话 →')}</span></button></div>`;
  }

  if (rootEl) {
    rootEl.querySelectorAll('#followModeSeg [data-mode]').forEach((b) => {
      b.dataset.active = String(b.dataset.mode === effectiveMode);
    });
  }

  const notice = $('followNoticeBar');
  if (notice) {
    if (follow.missingPinned) {
      notice.dataset.tone = 'warning';
      notice.innerHTML = `<span>${esc(t('follow.missingPinned'))}</span><button type="button" class="agy-btn agy-btn-secondary agy-btn-sm" id="unpinFollowBtn" data-action="unpin-follow">${esc(t('follow.unpin'))}</button>`;
      notice.classList.remove('hidden');
    } else if (effectiveMode === 'view' && follow.reason === 'fallback_recent') {
      notice.dataset.tone = 'warning';
      notice.innerHTML = `<span>${esc(t('follow.degraded'))}</span>`;
      notice.classList.remove('hidden');
    } else if (effectiveMode === 'pin') {
      notice.dataset.tone = 'warning';
      notice.innerHTML = `<span class="inline-flex items-center gap-1.5">${icon('lock', 12)}<span>${esc(t('follow.pinnedHint'))}</span></span><button type="button" class="agy-btn agy-btn-secondary agy-btn-sm" id="unpinFollowBtn" data-action="unpin-follow">${esc(t('follow.unpin'))}</button>`;
      notice.classList.remove('hidden');
    } else {
      notice.classList.add('hidden');
    }
  }

  const gitPill = $('gitBadgePill');
  const gitBranch = $('gitBranchLabel');
  const gitHead = $('gitHeadLabel');
  const gitDirty = $('gitDirtyDot');
  const git = cur?.git || null;
  const isRepo = Boolean(git && git.isGitRepo === true);
  if (gitPill) gitPill.dataset.nogit = String(!isRepo);
  if (gitBranch) {
    if (isRepo) gitBranch.textContent = git.branch || (en ? 'detached' : '分支未知');
    else if (git && git.isGitRepo === false) gitBranch.textContent = t('meta.noGit');
    else gitBranch.textContent = t('meta.gitUnknown');
  }
  if (gitHead) {
    gitHead.textContent = isRepo && git.headShort ? git.headShort : '';
    gitHead.classList.toggle('hidden', !(isRepo && git.headShort));
  }
  if (gitDirty) gitDirty.classList.toggle('hidden', !(isRepo && git.dirty === true));

  const elGroup = $('elapsedPillGroup');
  const elText = $('elapsedPillText');
  if (elGroup) elGroup.dataset.neutral = String(cur?.elapsedMs == null || cur.elapsedMs >= 300000);
  if (elText) {
    elText.textContent = cur?.elapsedMs != null ? `${t('meta.elapsedPrefix')} ${fmtElapsedMs(cur.elapsedMs)}` : t('meta.elapsedNone');
  }

  const alertsNull = !cur || cur.alerts === null || cur.alerts === undefined;
  const alerts = Array.isArray(cur?.alerts) ? cur.alerts : [];
  const alertLbl = $('alertCountLabel');
  if (alertLbl) alertLbl.textContent = alertsNull ? t('meta.alertsNotEvaluated') : t('meta.alertsCount', { count: alerts.length });
  const alertDot = $('alertDot');
  if (alertDot) {
    alertDot.style.background = alertsNull
      ? 'var(--slate-8)'
      : alerts.some((a) => a.severity === 'critical')
        ? 'var(--error)'
        : alerts.length > 0
          ? 'var(--warning)'
          : 'var(--success)';
  }
  const alertBtn = $('alertBtn');
  if (alertBtn) alertBtn.setAttribute('aria-expanded', String(state.alertsOpen));
  const alertsAcc = $('alertsAcc');
  if (alertsAcc) alertsAcc.dataset.open = String(state.alertsOpen);
  const alertsList = $('alertsList');
  if (alertsList) {
    if (alertsNull) alertsList.innerHTML = `<div class="py-2 text-xs text-muted">${esc(t('meta.alertsNullBody'))}</div>`;
    else if (alerts.length === 0) alertsList.innerHTML = `<div class="py-2 text-xs text-muted">${esc(t('meta.alertsEmpty'))}</div>`;
    else {
      alertsList.innerHTML = alerts
        .map((a) => {
          const dotCol = a.severity === 'critical' ? 'var(--error)' : a.severity === 'info' ? 'var(--primary)' : 'var(--warning)';
          const hasTarget = a.targetCallUid != null || a.targetStepIndex != null;
          return `<button type="button" class="w-full py-2 px-1 text-left flex items-start justify-between gap-2 ${hasTarget ? 'cursor-pointer' : ''}" style="border:0;background:transparent;color:inherit;" data-alert-uid="${esc(a.targetCallUid || '')}" data-alert-step="${a.targetStepIndex != null ? a.targetStepIndex : ''}" data-alert-conv="${esc(a.conversationId || '')}"><span class="flex items-start gap-2 min-w-0"><span class="dot-sm mt-1.5" style="background:${dotCol};"></span><span class="space-y-0.5 min-w-0"><span class="block text-xs font-medium text-fg">${esc(a.title)}</span><span class="block text-xs text-muted">${esc(a.detail || '')}</span></span></span>${hasTarget ? icon('chevron-right', 13, 'text-muted shrink-0') : ''}</button>`;
        })
        .join('');
    }
  }

  const tc = $('tabCallsCount');
  if (tc) tc.textContent = String(cur?.requestCount || 0);
}
