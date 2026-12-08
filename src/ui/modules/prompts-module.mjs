/**
 * Antigravity Hub — Prompt Presets Module (Embedded Hub + 127.0.0.1 Popout).
 */

import { extractPromptVariables, renderPromptTemplate } from '../../core/prompts/template.mjs';

async function copyTextFallback(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fallback below */
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export function createPromptsModule({
  callAppTool,
  esc,
  tr,
  showToast,
  openModal,
  closeModal,
  renderCustomSelect,
  getMcpApp,
  getHostCaps,
  isPopout = false,
}) {
  const local = {
    initialized: false,
    loading: false,
    rev: null,
    defaultAction: 'send',
    sortBy: 'smart',
    categories: [],
    presets: [],
    starterCount: 0,
    search: '',
    categoryFilter: '__all__',
    runningPreset: null,
    runningAction: 'send',
  };

  function resolveCaps() {
    const caps = getHostCaps?.() || {};
    return {
      send: !isPopout && Boolean(caps.canSendMessage),
      attach: !isPopout && Boolean(caps.canUpdateModelContext),
    };
  }

  function effectiveAction(preset) {
    const raw = preset?.action && preset.action !== 'inherit' ? preset.action : local.defaultAction;
    return ['send', 'attach', 'copy'].includes(raw) ? raw : 'send';
  }

  function actionLabel(mode) {
    if (mode === 'attach') return tr('prompts.mode.attach');
    if (mode === 'copy') return tr('prompts.mode.copy');
    return tr('prompts.mode.send');
  }

  function applyPayload(res) {
    if (!res || res.unchanged) return;
    if (res.rev) local.rev = res.rev;
    if (res.defaultAction) local.defaultAction = res.defaultAction;
    if (res.sortBy) local.sortBy = res.sortBy;
    if (Array.isArray(res.categories)) local.categories = res.categories;
    if (Array.isArray(res.presets)) local.presets = res.presets;
    local.starterCount = Number(res.starterCount) || 0;
  }

  async function loadPrompts(force = false) {
    if (local.loading) return;
    local.loading = true;
    try {
      const args = { action: 'list', ...(force || !local.rev ? {} : { lastRev: local.rev }) };
      const res = await callAppTool('app_prompts_manage', args);
      applyPayload(res);
      renderAll();
    } catch (err) {
      showToast(tr('toast.syncFailed', { error: err?.message || String(err) }), 'error');
    } finally {
      local.loading = false;
    }
  }

  function getFilteredPresets() {
    const q = local.search.trim().toLowerCase();
    return local.presets.filter((p) => {
      if (local.categoryFilter === '__pinned__' && !p.pinned) return false;
      if (local.categoryFilter !== '__all__' && local.categoryFilter !== '__pinned__' && p.category !== local.categoryFilter) {
        return false;
      }
      if (!q) return true;
      return (
        p.title.toLowerCase().includes(q) ||
        p.content.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q)
      );
    });
  }

  function renderSelects() {
    renderCustomSelect?.('promptsSortSelectHost', {
      id: 'promptsSort',
      value: local.sortBy,
      options: [
        { value: 'smart', label: tr('prompts.sort.smart') },
        { value: 'recent', label: tr('prompts.sort.recent') },
        { value: 'frequent', label: tr('prompts.sort.frequent') },
        { value: 'title', label: tr('prompts.sort.title') },
      ],
    });
  }

  function renderCategories() {
    const host = document.getElementById('promptsCatChips');
    if (host) {
      const pinnedCount = local.presets.filter((p) => p.pinned).length;
      const chips = [
        { key: '__all__', label: `${tr('prompts.filter.all')} (${local.presets.length})`, removable: false },
        { key: '__pinned__', label: `${tr('prompts.filter.pinned')} (${pinnedCount})`, removable: false },
        ...local.categories.map((c) => ({
          key: c,
          label: c,
          removable: c !== '常用',
        })),
      ];
      host.innerHTML = chips
        .map(
          (ch) =>
            `<span class="prompts-chip-wrap" data-active="${String(local.categoryFilter === ch.key)}">` +
            `<button type="button" class="prompts-chip-btn" data-prompt-cat="${esc(ch.key)}">${esc(ch.label)}</button>` +
            (ch.removable
              ? `<button type="button" class="prompts-chip-del" data-del-cat="${esc(ch.key)}" title="${esc(tr('prompts.action.delCat'))}" aria-label="${esc(tr('prompts.action.delCat'))}">x</button>`
              : '') +
            `</span>`
        )
        .join('');
    }
    const dl = document.getElementById('promptCategoryDatalist');
    if (dl) {
      dl.innerHTML = local.categories.map((c) => `<option value="${esc(c)}"></option>`).join('');
    }
  }

  function armDangerBtn(btn, armedText) {
    if (!btn) return true;
    if (btn.dataset.armed === 'true') {
      clearTimeout(Number(btn.dataset.armTimer) || 0);
      delete btn.dataset.armed;
      delete btn.dataset.armTimer;
      return true;
    }
    const prevText = btn.textContent;
    btn.dataset.armed = 'true';
    btn.textContent = armedText;
    const tid = setTimeout(() => {
      if (btn.dataset.armed === 'true') {
        delete btn.dataset.armed;
        btn.textContent = prevText;
      }
    }, 3000);
    btn.dataset.armTimer = String(tid);
    return false;
  }

  function renderList() {
    const countEl = document.getElementById('promptsCountPill');
    if (countEl) countEl.textContent = String(local.presets.length);

    document.querySelectorAll('#promptsDefaultActionSeg [data-def-action]').forEach((btn) => {
      btn.dataset.active = String(btn.dataset.defAction === local.defaultAction);
    });

    const caps = resolveCaps();
    const hintEl = document.getElementById('promptsCapabilityHint');
    if (hintEl) {
      hintEl.textContent = isPopout
        ? tr('prompts.hint.popoutCopy')
        : caps.send
          ? tr('prompts.hint.directReady')
          : caps.attach
            ? tr('prompts.hint.attachOnly')
            : tr('prompts.hint.copyFallback');
    }

    const starterBar = document.getElementById('promptsStarterBar');
    const starterText = document.getElementById('promptsStarterText');
    if (starterBar) {
      starterBar.classList.toggle('hidden', local.starterCount <= 0);
      if (starterText) starterText.textContent = tr('prompts.starter.banner', { n: local.starterCount });
    }

    const items = getFilteredPresets();
    const wrap = document.getElementById('promptsListWrap');
    const empty = document.getElementById('promptsEmptyState');
    if (!wrap || !empty) return;

    const isEmpty = items.length === 0;
    wrap.classList.toggle('hidden', isEmpty);
    empty.classList.toggle('hidden', !isEmpty);
    if (isEmpty) {
      wrap.innerHTML = '';
      const hasFilter = Boolean(local.search.trim()) || local.categoryFilter !== '__all__';
      const hasPresets = local.presets.length > 0;
      document.getElementById('promptsClearFilterBtn')?.classList.toggle('hidden', !(hasFilter && hasPresets));
      document.getElementById('promptsEmptyNewBtn')?.classList.toggle('hidden', hasFilter && hasPresets);
      document.getElementById('promptsResetStartersBtn')?.classList.toggle('hidden', hasFilter && hasPresets);
      return;
    }

    wrap.innerHTML = items
      .map((p) => {
        const eff = effectiveAction(p);
        const vars = Array.isArray(p.variables) ? p.variables : extractPromptVariables(p.content);
        const primaryText =
          vars.length > 0 ? tr('prompts.action.fillAnd', { act: actionLabel(eff) }) : actionLabel(eff);
        const preview = p.content.replace(/\s+/g, ' ').trim().slice(0, 140);
        const altActions = ['send', 'attach', 'copy'].filter((a) => a !== eff);
        const altSvg = (a) =>
          a === 'send'
            ? '<path d="M14 2L7.2 8.8M14 2l-4.2 12-2.6-5.2L2 6.2z"/>'
            : a === 'attach'
              ? '<path d="M12.2 7.4L7.1 12.5a3 3 0 0 1-4.2-4.2l5.6-5.6a2 2 0 0 1 2.8 2.8L5.7 11.1a1 1 0 0 1-1.4-1.4l4.8-4.8"/>'
              : '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5H3A1.5 1.5 0 0 1 1.5 9V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5"/>';
        return `<article class="agy-group prompts-card-item p-3.5 space-y-1.5" data-preset-id="${esc(p.id)}">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 min-w-0 flex-1">
              <button type="button" class="prompts-pin-btn" data-p-act="pin" data-id="${esc(p.id)}" data-pinned="${String(Boolean(p.pinned))}" title="${esc(tr(p.pinned ? 'prompts.action.unpin' : 'prompts.action.pin'))}">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l1.8 3.7 4 .6-2.9 2.8.7 4-3.6-1.9L4.4 13l.7-4-2.9-2.8 4-.6z"/></svg>
              </button>
              <span class="text-sm font-semibold text-fg truncate">${esc(p.title)}</span>
              <span class="agy-pill text-xs shrink-0">${esc(p.category)}</span>
              ${vars.length > 0 ? `<span class="agy-pill mono-num text-xs shrink-0" style="color:var(--primary);border-color:var(--primary);">${vars.length} ${esc(tr('prompts.varUnit'))}</span>` : ''}
            </div>
            <div class="flex flex-wrap items-center gap-1 shrink-0">
              <button type="button" class="agy-btn agy-btn-primary agy-btn-sm text-xs" data-p-act="run" data-mode="${eff}" data-id="${esc(p.id)}">${esc(primaryText)}</button>
              ${altActions
                .map(
                  (a) =>
                    `<button type="button" class="agy-btn agy-btn-secondary agy-icon-btn" data-p-act="run" data-mode="${a}" data-id="${esc(p.id)}" title="${esc(actionLabel(a))}"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${altSvg(a)}</svg></button>`
                )
                .join('')}
              <button type="button" class="agy-btn agy-btn-secondary agy-btn-sm text-xs" data-p-act="edit" data-id="${esc(p.id)}">${esc(tr('prompts.action.edit'))}</button>
              <button type="button" class="agy-btn agy-btn-secondary agy-btn-sm text-xs prompts-del-btn" data-p-act="delete" data-id="${esc(p.id)}">${esc(tr('prompts.action.delete'))}</button>
            </div>
          </div>
          <div class="prompts-card-preview">${esc(preview)}</div>
          <div class="flex items-center gap-1.5 text-xs text-muted mono-num">
            <span>${esc(tr('prompts.meta.used', { n: p.useCount || 0 }))}</span>
            ${p.action !== 'inherit' ? `<span>/ ${esc(tr('prompts.meta.override', { act: actionLabel(p.action) }))}</span>` : ''}
            ${p.isStarter ? `<span>/ ${esc(tr('prompts.meta.starter'))}</span>` : ''}
          </div>
        </article>`;
      })
      .join('');
  }

  function renderAll() {
    renderSelects();
    renderCategories();
    renderList();
  }

  async function dispatchText(text, requestedMode, presetId, { customToast = null } = {}) {
    const caps = resolveCaps();
    const mcpApp = getMcpApp?.();
    let executed = 'copy';
    let fallbackReason = '';

    if (requestedMode === 'send') {
      if (caps.send && mcpApp && typeof mcpApp.sendMessage === 'function') {
        try {
          await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
          executed = 'send';
        } catch {
          await copyTextFallback(text);
          executed = 'copy';
          fallbackReason = 'error';
        }
      } else {
        await copyTextFallback(text);
        executed = 'copy';
        fallbackReason = isPopout ? 'popout' : 'unsupported';
      }
    } else if (requestedMode === 'attach') {
      if (caps.attach && mcpApp && typeof mcpApp.updateModelContext === 'function') {
        try {
          await mcpApp.updateModelContext({ content: [{ type: 'text', text }] });
          executed = 'attach';
        } catch {
          await copyTextFallback(text);
          executed = 'copy';
          fallbackReason = 'error';
        }
      } else {
        await copyTextFallback(text);
        executed = 'copy';
        fallbackReason = isPopout ? 'popout' : 'unsupported';
      }
    } else {
      await copyTextFallback(text);
      executed = 'copy';
    }

    if (customToast && executed === requestedMode) showToast(customToast);
    else if (executed === 'send') showToast(tr('prompts.toast.sent'));
    else if (executed === 'attach') showToast(tr('prompts.toast.attached'));
    else if (fallbackReason) showToast(tr('prompts.toast.copiedFallback'));
    else showToast(tr('prompts.toast.copied'));

    if (presetId) {
      try {
        const res = await callAppTool('app_prompts_manage', { action: 'record_use', id: presetId });
        applyPayload(res);
        renderList();
      } catch {
        /* ignore usage stat error */
      }
    }
    return { executed, fallbackReason };
  }

  function updateRunPreview() {
    const p = local.runningPreset;
    if (!p) return;
    const vals = {};
    document.querySelectorAll('#promptRunFields [data-var-name]').forEach((inp) => {
      vals[inp.dataset.varName] = inp.value;
    });
    const rendered = renderPromptTemplate(p.content, vals);
    const prev = document.getElementById('promptRunPreview');
    if (prev) prev.textContent = rendered.text;
  }

  function openRunModal(preset, mode) {
    local.runningPreset = preset;
    local.runningAction = mode;
    const titleEl = document.getElementById('promptRunTitle');
    if (titleEl) titleEl.textContent = preset.title;
    const vars = extractPromptVariables(preset.content);
    const fields = document.getElementById('promptRunFields');
    if (fields) {
      fields.innerHTML = vars
        .map(
          (v, idx) => `<div class="space-y-1">
            <label class="text-xs font-medium text-muted">${esc(v.name)}${v.required ? ' *' : ''}</label>
            <input type="text" class="agy-input w-full text-xs" data-var-name="${esc(v.name)}" data-idx="${idx}" value="${esc(v.defaultValue)}" placeholder="${esc(v.defaultValue || v.name)}" />
          </div>`
        )
        .join('');
    }
    const subBtn = document.getElementById('promptRunSubmitBtn');
    if (subBtn) subBtn.textContent = actionLabel(mode);
    updateRunPreview();
    openModal?.('promptRunModal');
    setTimeout(() => {
      document.querySelector('#promptRunFields input')?.focus();
    }, 30);
  }

  async function executeRunModal(modeOverride = null) {
    const p = local.runningPreset;
    if (!p) return;
    const vals = {};
    document.querySelectorAll('#promptRunFields [data-var-name]').forEach((inp) => {
      vals[inp.dataset.varName] = inp.value;
    });
    const rendered = renderPromptTemplate(p.content, vals);
    if (rendered.missing.length > 0) {
      showToast(tr('prompts.toast.missingVars', { vars: rendered.missing.join(', ') }), 'error');
      return;
    }
    closeModal?.('promptRunModal');
    await dispatchText(rendered.text, modeOverride || local.runningAction, p.id);
  }

  function triggerPreset(id, mode) {
    const preset = local.presets.find((p) => p.id === id);
    if (!preset) return;
    const targetMode = mode || effectiveAction(preset);
    const vars = extractPromptVariables(preset.content);
    if (vars.length > 0) {
      openRunModal(preset, targetMode);
      return;
    }
    void dispatchText(preset.content, targetMode, preset.id);
  }

  function updateEditVarsPreview() {
    const ta = document.getElementById('promptEditContent');
    const host = document.getElementById('promptEditVarsPreview');
    if (!ta || !host) return;
    const vars = extractPromptVariables(ta.value);
    host.classList.toggle('hidden', vars.length === 0);
    if (vars.length === 0) {
      host.innerHTML = '';
      return;
    }
    host.innerHTML =
      `<span class="text-xs text-muted">${esc(tr('prompts.editModal.detectedVars'))}</span>` +
      vars
        .map((v) => `<span class="agy-pill mono-num text-xs">${esc(v.defaultValue ? `${v.name}=${v.defaultValue}` : v.name)}</span>`)
        .join('');
  }

  function openEditModal(preset = null) {
    const isEdit = Boolean(preset);
    const titleEl = document.getElementById('promptEditModalTitle');
    if (titleEl) titleEl.textContent = tr(isEdit ? 'prompts.editModal.titleEdit' : 'prompts.editModal.titleNew');
    document.getElementById('promptEditId').value = isEdit ? preset.id : '';
    document.getElementById('promptEditTitle').value = isEdit ? preset.title : '';
    document.getElementById('promptEditCategory').value = isEdit
      ? preset.category
      : local.categoryFilter !== '__all__' && local.categoryFilter !== '__pinned__'
        ? local.categoryFilter
        : local.categories[0] || '常用';
    document.getElementById('promptEditAction').value = isEdit ? preset.action || 'inherit' : 'inherit';
    document.getElementById('promptEditContent').value = isEdit ? preset.content : '';
    document.getElementById('promptEditPinned').checked = isEdit ? Boolean(preset.pinned) : false;
    updateEditVarsPreview();
    openModal?.('promptEditModal');
    setTimeout(() => document.getElementById('promptEditTitle')?.focus(), 30);
  }

  async function openIoModal() {
    openModal?.('promptIoModal');
    const ta = document.getElementById('promptIoTextarea');
    if (ta) ta.value = '';
    try {
      const res = await callAppTool('app_prompts_manage', { action: 'export_json' });
      if (ta && res?.bundle) ta.value = JSON.stringify(res.bundle, null, 2);
    } catch {
      /* allow manual paste */
    }
  }

  async function openCreatorModal() {
    const inp = document.getElementById('promptCreatorInput');
    if (inp) inp.value = '';
    openModal?.('promptCreatorModal');
    try {
      const res = await callAppTool('app_prompts_manage', { action: 'build_creator_prompt' });
      const prev = document.getElementById('promptCreatorPreview');
      if (prev && res?.prompt) prev.textContent = res.prompt;
    } catch {
      /* ignore preview error */
    }
    setTimeout(() => inp?.focus(), 30);
  }

  async function runCreator(mode) {
    const userRequest = document.getElementById('promptCreatorInput')?.value?.trim() || '';
    try {
      const res = await callAppTool('app_prompts_manage', {
        action: 'build_creator_prompt',
        userRequest: mode === 'attach' ? '' : userRequest,
      });
      const text = res?.prompt || '';
      if (!text) return;
      closeModal?.('promptCreatorModal');
      const targetMode = mode === 'send' && !userRequest && resolveCaps().attach ? 'attach' : mode;
      await dispatchText(text, targetMode, null, {
        customToast: targetMode === 'attach' ? tr('prompts.creator.attachedHint') : null,
      });
    } catch (err) {
      showToast(err?.message || String(err), 'error');
    }
  }

  function init() {
    if (local.initialized) return;
    local.initialized = true;

    document.getElementById('promptsCreatorBtn')?.addEventListener('click', () => void openCreatorModal());
    document.getElementById('promptsAddBtn')?.addEventListener('click', () => openEditModal(null));
    document.getElementById('promptsEmptyNewBtn')?.addEventListener('click', () => openEditModal(null));
    document.getElementById('promptsRefreshBtn')?.addEventListener('click', () => void loadPrompts(true));
    document.getElementById('promptsIoBtn')?.addEventListener('click', () => void openIoModal());

    document.getElementById('promptsDefaultActionSeg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-def-action]');
      if (!btn) return;
      const next = btn.dataset.defAction;
      if (!next || next === local.defaultAction) return;
      local.defaultAction = next;
      renderList();
      void callAppTool('app_prompts_manage', { action: 'update_prefs', defaultAction: next })
        .then((res) => { applyPayload(res); renderAll(); })
        .catch((err) => showToast(err?.message || String(err), 'error'));
    });

    document.getElementById('promptsSearchInput')?.addEventListener('input', (e) => {
      local.search = String(e.target.value || '');
      renderList();
    });

    document.getElementById('promptsClearFilterBtn')?.addEventListener('click', () => {
      local.search = '';
      local.categoryFilter = '__all__';
      const inp = document.getElementById('promptsSearchInput');
      if (inp) inp.value = '';
      renderAll();
    });

    document.getElementById('promptsCatChips')?.addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-del-cat]');
      if (delBtn) {
        if (!armDangerBtn(delBtn, '?')) return;
        const cat = delBtn.dataset.delCat;
        void callAppTool('app_prompts_manage', { action: 'update_prefs', removeCategory: cat })
          .then((res) => {
            if (local.categoryFilter === cat) local.categoryFilter = '__all__';
            applyPayload(res);
            renderAll();
            showToast(tr('prompts.toast.catRemoved', { name: cat }));
          })
          .catch((err) => showToast(err?.message || String(err), 'error'));
        return;
      }
      const btn = e.target.closest('[data-prompt-cat]');
      if (!btn) return;
      local.categoryFilter = btn.dataset.promptCat || '__all__';
      renderCategories();
      renderList();
    });

    const addCatForm = document.getElementById('promptsAddCatForm');
    const addCatInp = document.getElementById('promptsAddCatInput');
    const closeAddCat = () => {
      addCatForm?.classList.add('hidden');
      if (addCatInp) addCatInp.value = '';
    };
    document.getElementById('promptsAddCatBtn')?.addEventListener('click', () => {
      if (!addCatForm) return;
      const opening = addCatForm.classList.contains('hidden');
      addCatForm.classList.toggle('hidden', !opening);
      if (opening) addCatInp?.focus();
    });
    document.getElementById('promptsAddCatCancelBtn')?.addEventListener('click', closeAddCat);
    addCatInp?.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAddCat(); });
    addCatForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = addCatInp?.value?.trim() || '';
      if (!name) return;
      closeAddCat();
      void callAppTool('app_prompts_manage', { action: 'update_prefs', addCategory: name })
        .then((res) => {
          applyPayload(res);
          local.categoryFilter = name;
          renderAll();
          showToast(tr('prompts.toast.catAdded', { name }));
        })
        .catch((err) => showToast(err?.message || String(err), 'error'));
    });

    document.getElementById('promptsClearStartersBtn')?.addEventListener('click', (e) => {
      if (!armDangerBtn(e.currentTarget, tr('prompts.action.confirm'))) return;
      void callAppTool('app_prompts_manage', { action: 'clear_starters' })
        .then((res) => {
          applyPayload(res);
          renderAll();
          showToast(tr('prompts.toast.startersCleared', { n: res?.removed || 0 }));
        })
        .catch((err) => showToast(err?.message || String(err), 'error'));
    });

    const handleResetStarters = () => {
      void callAppTool('app_prompts_manage', { action: 'reset_starters' })
        .then((res) => {
          applyPayload(res);
          renderAll();
          showToast(tr('prompts.toast.startersReset', { n: res?.restored || 0 }));
        })
        .catch((err) => showToast(err?.message || String(err), 'error'));
    };
    document.getElementById('promptsResetStartersBtn')?.addEventListener('click', handleResetStarters);
    document.getElementById('promptIoResetStartersBtn')?.addEventListener('click', handleResetStarters);

    document.getElementById('promptsListWrap')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-p-act]');
      if (!btn) return;
      const act = btn.dataset.pAct;
      const id = btn.dataset.id;
      if (!id) return;
      if (act === 'run') {
        triggerPreset(id, btn.dataset.mode);
      } else if (act === 'pin') {
        void callAppTool('app_prompts_manage', { action: 'toggle_pin', id })
          .then((res) => { applyPayload(res); renderAll(); })
          .catch((err) => showToast(err?.message || String(err), 'error'));
      } else if (act === 'edit') {
        const target = local.presets.find((p) => p.id === id);
        if (target) openEditModal(target);
      } else if (act === 'delete') {
        if (!armDangerBtn(btn, tr('prompts.action.confirm'))) return;
        void callAppTool('app_prompts_manage', { action: 'delete', id })
          .then((res) => {
            applyPayload(res);
            renderAll();
            showToast(tr('prompts.toast.deleted'));
          })
          .catch((err) => showToast(err?.message || String(err), 'error'));
      }
    });

    document.getElementById('promptEditContent')?.addEventListener('input', updateEditVarsPreview);
    document.getElementById('promptInsertVarBtn')?.addEventListener('click', () => {
      const ta = document.getElementById('promptEditContent');
      if (!ta) return;
      const snippet = '{{变量}}';
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      ta.value = ta.value.slice(0, start) + snippet + ta.value.slice(end);
      ta.focus();
      ta.setSelectionRange(start + 2, start + 4);
      updateEditVarsPreview();
    });

    document.getElementById('promptEditForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const id = document.getElementById('promptEditId')?.value?.trim() || undefined;
      const title = document.getElementById('promptEditTitle')?.value?.trim() || '';
      const category = document.getElementById('promptEditCategory')?.value?.trim() || '常用';
      const presetAction = document.getElementById('promptEditAction')?.value || 'inherit';
      const content = document.getElementById('promptEditContent')?.value || '';
      const pinned = Boolean(document.getElementById('promptEditPinned')?.checked);
      void callAppTool('app_prompts_manage', { action: 'upsert', id, title, category, presetAction, content, pinned })
        .then((res) => {
          applyPayload(res);
          renderAll();
          closeModal?.('promptEditModal');
          showToast(tr('prompts.toast.saved'));
        })
        .catch((err) => showToast(err?.message || String(err), 'error'));
    });

    document.getElementById('promptRunFields')?.addEventListener('input', updateRunPreview);
    document.getElementById('promptRunForm')?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void executeRunModal();
      }
    });
    document.getElementById('promptRunForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      void executeRunModal();
    });
    document.getElementById('promptRunCopyBtn')?.addEventListener('click', () => void executeRunModal('copy'));
    document.getElementById('promptRunAttachBtn')?.addEventListener('click', () => void executeRunModal('attach'));

    document.getElementById('promptExportCopyBtn')?.addEventListener('click', async () => {
      const txt = document.getElementById('promptIoTextarea')?.value || '';
      if (!txt.trim()) return;
      await copyTextFallback(txt);
      showToast(tr('prompts.toast.exported'));
    });

    document.getElementById('promptExportDownloadBtn')?.addEventListener('click', () => {
      const txt = document.getElementById('promptIoTextarea')?.value || '';
      if (!txt.trim()) return;
      const blob = new Blob([txt], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `antigravity-prompts-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(tr('prompts.toast.exported'));
    });

    const fileInput = document.getElementById('promptImportFileInput');
    document.getElementById('promptImportFileBtn')?.addEventListener('click', () => fileInput?.click());
    fileInput?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      const ta = document.getElementById('promptIoTextarea');
      if (ta) ta.value = text;
      fileInput.value = '';
    });

    const runImport = (mode) => {
      const raw = document.getElementById('promptIoTextarea')?.value?.trim() || '';
      if (!raw) return;
      void callAppTool('app_prompts_manage', { action: 'import_json', payload: raw, mode })
        .then((res) => {
          applyPayload(res);
          renderAll();
          closeModal?.('promptIoModal');
          const info = res?.importResult || {};
          showToast(tr('prompts.toast.imported', { added: info.added || 0, skipped: info.skipped || 0 }));
        })
        .catch((err) => showToast(err?.message || String(err), 'error'));
    };
    document.getElementById('promptImportMergeBtn')?.addEventListener('click', () => runImport('merge'));
    document.getElementById('promptImportReplaceBtn')?.addEventListener('click', (e) => {
      if (!armDangerBtn(e.currentTarget, tr('prompts.action.confirm'))) return;
      runImport('replace');
    });

    document.getElementById('promptCreatorForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      void runCreator('send');
    });
    document.getElementById('promptCreatorForm')?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void runCreator('send');
      }
    });
    document.getElementById('promptCreatorAttachBtn')?.addEventListener('click', () => void runCreator('attach'));
    document.getElementById('promptCreatorCopyBtn')?.addEventListener('click', () => void runCreator('copy'));

    window.addEventListener('focus', () => {
      const panel = document.getElementById('module-prompts');
      if (panel && !panel.classList.contains('hidden')) void loadPrompts(false);
    });
  }

  function handleSelectPick(id, val) {
    if (id !== 'promptsSort') return false;
    local.sortBy = val || 'smart';
    renderSelects();
    void callAppTool('app_prompts_manage', { action: 'update_prefs', sortBy: local.sortBy })
      .then((res) => { applyPayload(res); renderAll(); })
      .catch((err) => showToast(err?.message || String(err), 'error'));
    return true;
  }

  return {
    init,
    activate: () => loadPrompts(false),
    renderAll,
    renderSelects,
    handleSelectPick,
  };
}
