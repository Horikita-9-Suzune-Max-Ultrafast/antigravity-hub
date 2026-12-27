import { App, applyDocumentTheme, applyHostStyleVariables, applyHostFonts } from './core/mcp-app-client.mjs';

const state = {
  panelId: `steps-${Math.random().toString(16).slice(2, 10)}`,
  followActive: true,
  conversationId: '',
  lastRev: '',
  inflight: false,
  sessions: [],
};

let mcpApp = null;
let pollTimer = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatElapsed(startedAtMs, updatedAtMs, elapsedSec = null) {
  let sec = null;
  if (elapsedSec != null && Number.isFinite(Number(elapsedSec)) && Number(elapsedSec) >= 0) {
    sec = Math.floor(Number(elapsedSec));
  } else if (startedAtMs) {
    const end = updatedAtMs && updatedAtMs >= startedAtMs ? updatedAtMs : Date.now();
    sec = Math.max(0, Math.floor((end - startedAtMs) / 1000));
  }
  if (sec === null) return '';
  if (sec < 60) return `Worked for ${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `Worked for ${min}m`;
  const h = Math.floor(min / 60);
  const remM = min % 60;
  return remM > 0 ? `Worked for ${h}h ${remM}m` : `Worked for ${h}h`;
}

function renderStatusIcon(status) {
  if (status === 'done') {
    return '<svg class="step-ico step-ico-done" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M5.4 8.2l1.8 1.8 3.5-3.8"/></svg>';
  }
  if (status === 'in_progress' || status === 'active') {
    return '<svg class="step-ico step-ico-active" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="4" width="2.4" height="8" rx="0.8"/><rect x="9.1" y="4" width="2.4" height="8" rx="0.8"/></svg>';
  }
  if (status === 'failed') {
    return '<svg class="step-ico step-ico-failed" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"/></svg>';
  }
  if (status === 'skipped') {
    return '<svg class="step-ico step-ico-skipped" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M5.5 8h5"/></svg>';
  }
  return '<svg class="step-ico step-ico-pending" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/></svg>';
}

function renderSessions(sessions, currentId) {
  const sel = document.getElementById('sessionSelect');
  if (!sel || !Array.isArray(sessions)) return;
  const sig = `${currentId}|${sessions.map((s) => `${s.id}:${s.label}`).join('\u001f')}`;
  if (sel.dataset.sig === sig) return;
  sel.dataset.sig = sig;
  sel.innerHTML = sessions
    .map((s) => {
      const label = s.label || s.id.slice(0, 8);
      const selected = s.id === currentId ? ' selected' : '';
      return `<option value="${esc(s.id)}"${selected}>${esc(label)}</option>`;
    })
    .join('');
}

function renderPayload(ctx) {
  if (!ctx || ctx.unchanged) return;
  if (ctx.rev) state.lastRev = ctx.rev;
  if (Array.isArray(ctx.sessions)) {
    state.sessions = ctx.sessions;
    renderSessions(ctx.sessions, ctx.conversationId || state.conversationId);
  }

  const tracker = ctx.stepsTracker || {};
  const steps = Array.isArray(tracker.items) ? tracker.items : Array.isArray(tracker.steps) ? tracker.steps : [];
  const doneCount =
    tracker.completed != null
      ? Number(tracker.completed) || 0
      : tracker.doneCount != null
        ? Number(tracker.doneCount) || 0
        : steps.filter((s) => s?.status === 'done').length;
  const totalCount = tracker.total != null ? Number(tracker.total) || steps.length : steps.length;
  const focus = String(tracker.focusText ?? tracker.focus ?? '').trim();

  const countEl = document.getElementById('stepsCountLabel');
  if (countEl) countEl.textContent = `${doneCount}/${totalCount} steps`;

  const elapsedEl = document.getElementById('stepsElapsedLabel');
  const elapsed = formatElapsed(Number(tracker.startedAtMs) || 0, Number(tracker.updatedAtMs) || 0, tracker.elapsedSec);
  if (elapsedEl) {
    elapsedEl.textContent = elapsed;
    elapsedEl.classList.toggle('hidden', !elapsed);
  }

  const arcEl = document.getElementById('stepsRingArc');
  if (arcEl) {
    const circ = 50.27;
    const ratio = totalCount > 0 ? Math.max(0, Math.min(1, doneCount / totalCount)) : 0;
    arcEl.style.strokeDashoffset = (circ * (1 - ratio)).toFixed(2);
    arcEl.dataset.complete = String(totalCount > 0 && doneCount >= totalCount);
  }

  const focusEl = document.getElementById('stepsFocusBanner');
  if (focusEl) {
    const showFocus = Boolean(focus) && (totalCount === 0 || doneCount < totalCount);
    focusEl.textContent = showFocus ? focus : '';
    focusEl.classList.toggle('hidden', !showFocus);
  }

  const listEl = document.getElementById('stepsList');
  const emptyEl = document.getElementById('stepsEmptyState');
  const hasAny = totalCount > 0 || Boolean(focus);
  if (emptyEl) emptyEl.classList.toggle('hidden', hasAny);
  if (listEl) {
    listEl.classList.toggle('hidden', totalCount === 0);
    const listSig = steps.map((item) => `${item.status}:${item.title}`).join('\u001f');
    if (listSig !== state.lastListSig) {
      state.lastListSig = listSig;
      listEl.innerHTML = steps
        .map(
          (item) => `<li class="step-row" data-status="${esc(item.status)}">${renderStatusIcon(item.status)}<span class="step-title">${esc(item.title)}</span></li>`
        )
        .join('');
    }
  }
}

async function pollSteps(force = false) {
  if (!mcpApp || state.inflight) return;
  state.inflight = true;
  try {
    const rpcPayload = {
      visible: document.visibilityState !== 'hidden',
      followMode: state.followActive ? 'view' : 'pin',
      ...(state.followActive ? {} : state.conversationId ? { setPinnedConversationId: state.conversationId } : {}),
      ...(!force && state.lastRev ? { lastRev: state.lastRev } : {}),
    };
    const res = await mcpApp.callServerTool({
      name: 'app_monitor_rpc',
      arguments: {
        action: 'snapshot',
        panelId: state.panelId,
        entryKind: 'steps',
        payload: rpcPayload,
      },
    });
    const sc = res?.structuredContent;
    if (sc?.ok !== false && sc?.current) {
      renderPayload({
        rev: sc.viewRev || sc.rev || '',
        conversationId: sc.current.conversationId || state.conversationId,
        stepsTracker: sc.current.stepsTracker || {},
        sessions: Array.isArray(sc.sessionList)
          ? sc.sessionList.map((s) => ({ id: s.conversationId, label: s.title || s.conversationId }))
          : [],
      });
      return;
    }
    if (sc?.unchanged) return;
    // Fallback for compatibility when hub-daemon is temporarily unavailable
    const args = {
      followActive: state.followActive,
      force: Boolean(force),
    };
    if (!state.followActive && state.conversationId) args.conversationId = state.conversationId;
    if (!force && state.lastRev) args.lastRev = state.lastRev;
    const legacy = await mcpApp.callServerTool({
      name: 'app_get_context_breakdown',
      arguments: args,
    });
    if (legacy?.structuredContent) renderPayload(legacy.structuredContent);
  } catch {
    // fail open on transient poll errors
  } finally {
    state.inflight = false;
  }
}

function applyHostContext(hostCtx) {
  if (!hostCtx) return;
  if (hostCtx.theme) applyDocumentTheme(hostCtx.theme);
  if (hostCtx.styles?.variables) applyHostStyleVariables(hostCtx.styles.variables);
  if (hostCtx.styles?.css?.fonts) applyHostFonts(hostCtx.styles.css.fonts);
}

function syncFollowButton() {
  const btn = document.getElementById('followBtn');
  if (!btn) return;
  btn.dataset.active = String(state.followActive);
  btn.title = state.followActive ? '自动跟随活跃对话（点击锁定当前对话）' : '已锁定当前对话（点击恢复自动跟随）';
}

function bindEvents() {
  const followBtn = document.getElementById('followBtn');
  if (followBtn) {
    followBtn.addEventListener('click', () => {
      state.followActive = !state.followActive;
      state.lastRev = '';
      syncFollowButton();
      void pollSteps(true);
    });
  }

  const refreshBtn = document.getElementById('refreshBtn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      state.lastRev = '';
      void pollSteps(true);
    });
  }

  const sel = document.getElementById('sessionSelect');
  if (sel) {
    sel.addEventListener('change', () => {
      const nextId = String(sel.value || '').trim();
      if (!nextId) return;
      state.conversationId = nextId;
      state.followActive = false;
      state.lastRev = '';
      syncFollowButton();
      void pollSteps(true);
    });
  }
}

async function boot() {
  bindEvents();
  syncFollowButton();

  mcpApp = new App({ name: 'Antigravity Steps', version: '1.6.1' }, {});
  mcpApp.onhostcontextchanged = applyHostContext;
  mcpApp.ontoolresult = (result) => {
    const sc = result?.structuredContent;
    if (sc?.context) renderPayload(sc.context);
  };

  try {
    await mcpApp.connect();
    applyHostContext(mcpApp.getHostContext());
  } catch {
    // Allow standalone preview or delayed host handshake without aborting boot
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void pollSteps(false);
    }
  });
  window.addEventListener('beforeunload', () => {
    if (mcpApp) {
      void mcpApp.callServerTool({
        name: 'app_monitor_rpc',
        arguments: { action: 'release', panelId: state.panelId, entryKind: 'steps', payload: { reason: 'panel_unmount' } },
      }).catch(() => {});
    }
  });

  void pollSteps(true);
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      void pollSteps(false);
    }
  }, 2000);
}

void boot();
