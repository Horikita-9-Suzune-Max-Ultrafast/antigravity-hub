import { App, applyDocumentTheme, applyHostStyleVariables, applyHostFonts } from './core/mcp-app-client.mjs';
import { extractPromptVariables, renderPromptTemplate } from '../core/prompts/template.mjs';

const state = {
  lang: 'zh-CN',
  rev: '',
  defaultAction: 'send',
  categories: [],
  presets: [],
  search: '',
  catFilter: '__all__',
  canSendMessage: false,
  canUpdateModelContext: false,
  runningPreset: null,
  runningMode: 'send',
  inflight: false,
};

let mcpApp = null;
let toastTimer = null;

const DICT = {
  'zh-CN': {
    title: '提示词预设',
    search: '搜索提示词...',
    all: '全部',
    pinned: '置顶',
    send: '发送',
    attach: '附着',
    copy: '复制',
    sendShort: '发',
    attachShort: '附',
    copyShort: '复',
    edit: '改',
    newTitle: '新建预设',
    editTitle: '编辑预设',
    inherit: '跟随全局',
    pinLabel: '置顶',
    cancel: '取消',
    save: '保存',
    emptyTitle: '暂无匹配的提示词预设',
    emptySub: '点击右上角 + 新建一条常用提示词',
    sent: '已发送到当前对话',
    attached: '已附着到下条消息',
    copied: '已复制到剪贴板',
    copiedFallback: '当前不支持直发，已复制到剪贴板',
    saved: '已保存预设',
    missingVars: '请先填写变量：',
    varUnit: '参',
    creatorTitle: 'AI 生成提示词预设',
    creatorDesc: '导入元提示词后，结合你的需求由 AI 自动写入预设库。',
    creatorAttach: '一键附着元提示词到对话框（再去输入框写需求）',
    creatorPlaceholder: '或直接在此写下你想要的预设需求，点下方发送...',
    creatorSend: '结合直接发送',
    creatorAttached: '已附着元提示词！请直接在对话框写下需求并发送',
    del: '删除',
    confirm: '确认?',
    deleted: '已删除预设',
    clearFilter: '清除筛选',
    titlePlaceholder: '标题',
    contentPlaceholder: '输入提示词正文（可用 {{变量}} 或 {{变量=默认}}）',
    refreshTitle: '刷新',
  },
  en: {
    title: 'Prompt Presets',
    search: 'Search prompts...',
    all: 'All',
    pinned: 'Pinned',
    send: 'Send',
    attach: 'Attach',
    copy: 'Copy',
    sendShort: 'S',
    attachShort: 'A',
    copyShort: 'C',
    edit: 'Edit',
    newTitle: 'New Preset',
    editTitle: 'Edit Preset',
    inherit: 'Follow global',
    pinLabel: 'Pin',
    cancel: 'Cancel',
    save: 'Save',
    emptyTitle: 'No matching presets',
    emptySub: 'Click + above to create a prompt preset',
    sent: 'Sent to conversation',
    attached: 'Attached to next message',
    copied: 'Copied to clipboard',
    copiedFallback: 'Direct send unavailable; copied to clipboard',
    saved: 'Preset saved',
    missingVars: 'Missing variables: ',
    varUnit: 'v',
    creatorTitle: 'AI Prompt-Preset Creator',
    creatorDesc: 'Import the creator meta-prompt so AI crafts and saves a preset from your request.',
    creatorAttach: 'Attach Meta-Prompt to Chat (type request in chat)',
    creatorPlaceholder: 'Or write your preset requirement here and click Send...',
    creatorSend: 'Send Combined',
    creatorAttached: 'Meta-prompt attached! Type your request in chat and send',
    del: 'Delete',
    confirm: 'Confirm?',
    deleted: 'Preset deleted',
    clearFilter: 'Clear Filters',
    titlePlaceholder: 'Title',
    contentPlaceholder: 'Enter prompt text (optional {{var}} or {{var=default}})',
    refreshTitle: 'Refresh',
  },
};

function t(key) {
  const table = state.lang === 'en' ? DICT.en : DICT['zh-CN'];
  return table[key] || DICT['zh-CN'][key] || key;
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, tone = 'info') {
  const el = document.getElementById('qpToast');
  if (!el) return;
  el.textContent = msg;
  el.dataset.tone = tone;
  el.dataset.show = 'true';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.dataset.show = 'false';
  }, 2000);
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fallback */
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

function effectiveAction(preset) {
  const raw = preset?.action && preset.action !== 'inherit' ? preset.action : state.defaultAction;
  return ['send', 'attach', 'copy'].includes(raw) ? raw : 'send';
}

function modeLabel(mode) {
  return mode === 'attach' ? t('attach') : mode === 'copy' ? t('copy') : t('send');
}

function modeShort(mode) {
  return mode === 'attach' ? t('attachShort') : mode === 'copy' ? t('copyShort') : t('sendShort');
}

function applyLocale() {
  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  setText('qpTitleLabel', t('title'));
  setText('qpEmptyTitle', t('emptyTitle'));
  setText('qpEmptySub', t('emptySub'));
  setText('qpVarCopyBtn', t('copy'));
  setText('qpVarAttachBtn', t('attach'));
  setText('qpEditPinText', t('pinLabel'));
  setText('qpEditDeleteBtn', t('del'));
  setText('qpEditCancelBtn', t('cancel'));
  setText('qpEditSaveBtn', t('save'));
  setText('qpClearFilterBtn', t('clearFilter'));
  setText('qpCreatorHead', t('creatorTitle'));
  setText('qpCreatorDesc', t('creatorDesc'));
  setText('qpCreatorAttachBtn', t('creatorAttach'));
  setText('qpCreatorCopyBtn', t('copy'));
  setText('qpCreatorSendBtn', t('creatorSend'));
  const creatorInp = document.getElementById('qpCreatorInput');
  if (creatorInp) creatorInp.placeholder = t('creatorPlaceholder');
  const searchEl = document.getElementById('qpSearchInput');
  if (searchEl) searchEl.placeholder = t('search');
  const titleInp = document.getElementById('qpEditTitle');
  if (titleInp) titleInp.placeholder = t('titlePlaceholder');
  const contentInp = document.getElementById('qpEditContent');
  if (contentInp) contentInp.placeholder = t('contentPlaceholder');
  const actSel = document.getElementById('qpEditAction');
  if (actSel) {
    const map = { inherit: t('inherit'), send: t('send'), attach: t('attach'), copy: t('copy') };
    Array.from(actSel.options).forEach((opt) => {
      if (map[opt.value]) opt.textContent = map[opt.value];
    });
  }
  const setTitle = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.title = text;
  };
  setTitle('qpCreatorBtn', t('creatorTitle'));
  setTitle('qpAddBtn', t('newTitle'));
  setTitle('qpRefreshBtn', t('refreshTitle'));
  document.querySelectorAll('#qpModeSeg [data-mode]').forEach((btn) => {
    const m = btn.dataset.mode;
    btn.textContent = modeShort(m);
    btn.title = modeLabel(m);
  });
}

function applyPayload(payload) {
  if (!payload || payload.unchanged) return;
  if (payload.rev) state.rev = payload.rev;
  if (payload.defaultAction) state.defaultAction = payload.defaultAction;
  if (Array.isArray(payload.categories)) state.categories = payload.categories;
  if (Array.isArray(payload.presets)) state.presets = payload.presets;
  if (payload.uiLanguage) {
    state.lang = payload.uiLanguage === 'en' ? 'en' : 'zh-CN';
    applyLocale();
  }
  renderAll();
}

function renderCategories() {
  const bar = document.getElementById('qpCatBar');
  if (bar) {
    const chips = [
      { key: '__all__', label: t('all') },
      { key: '__pinned__', label: t('pinned') },
      ...state.categories.map((c) => ({ key: c, label: c })),
    ];
    bar.innerHTML = chips
      .map(
        (c) =>
          `<button type="button" class="qp-cat-btn" data-cat="${esc(c.key)}" data-active="${String(state.catFilter === c.key)}">${esc(c.label)}</button>`
      )
      .join('');
  }
  const dl = document.getElementById('qpCatList');
  if (dl) dl.innerHTML = state.categories.map((c) => `<option value="${esc(c)}"></option>`).join('');
}

function renderList() {
  const countEl = document.getElementById('qpCountPill');
  if (countEl) countEl.textContent = String(state.presets.length);
  document.querySelectorAll('#qpModeSeg [data-mode]').forEach((btn) => {
    btn.dataset.active = String(btn.dataset.mode === state.defaultAction);
  });

  const q = state.search.trim().toLowerCase();
  const filtered = state.presets.filter((p) => {
    if (state.catFilter === '__pinned__' && !p.pinned) return false;
    if (state.catFilter !== '__all__' && state.catFilter !== '__pinned__' && p.category !== state.catFilter) {
      return false;
    }
    if (!q) return true;
    return p.title.toLowerCase().includes(q) || p.content.toLowerCase().includes(q) || p.category.toLowerCase().includes(q);
  });

  const listEl = document.getElementById('qpList');
  const emptyEl = document.getElementById('qpEmpty');
  if (!listEl || !emptyEl) return;
  const isEmpty = filtered.length === 0;
  listEl.classList.toggle('hidden', isEmpty);
  emptyEl.classList.toggle('hidden', !isEmpty);
  if (isEmpty) {
    listEl.innerHTML = '';
    const hasFilter = Boolean(state.search.trim()) || state.catFilter !== '__all__';
    document.getElementById('qpClearFilterBtn')?.classList.toggle('hidden', !(hasFilter && state.presets.length > 0));
    return;
  }

  listEl.innerHTML = filtered
    .map((p) => {
      const eff = effectiveAction(p);
      const vars = Array.isArray(p.variables) ? p.variables : extractPromptVariables(p.content);
      const preview = p.content.replace(/\s+/g, ' ').trim().slice(0, 110);
      const alts = ['send', 'attach', 'copy'].filter((m) => m !== eff);
      const isOverride = p.action && p.action !== 'inherit' && p.action !== state.defaultAction;
      return `<article class="qp-item" data-id="${esc(p.id)}">
        <div class="qp-item-top">
          <button type="button" class="qp-item-main" data-act="run" data-mode="${eff}" data-id="${esc(p.id)}" title="${esc(modeLabel(eff))}">
            <span class="qp-item-title">${esc(p.title)}</span>
            ${vars.length > 0 ? `<span class="qp-tag qp-tag-var">${vars.length}${esc(t('varUnit'))}</span>` : ''}
            ${isOverride ? `<span class="qp-tag">${esc(modeShort(eff))}</span>` : ''}
          </button>
          <button type="button" class="qp-star" data-act="pin" data-id="${esc(p.id)}" data-pinned="${String(Boolean(p.pinned))}" aria-label="Pin">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6 4.2 13.6l.7-4.3-3.1-3 4.3-.6L8 1.8z"/></svg>
          </button>
        </div>
        <button type="button" class="qp-item-preview" data-act="run" data-mode="${eff}" data-id="${esc(p.id)}">${esc(preview)}</button>
        <div class="qp-item-foot">
          <span class="qp-tag">${esc(p.category)}</span>
          <div class="qp-item-tools">
            ${alts
              .map(
                (m) =>
                  `<button type="button" class="qp-mini-act" data-act="run" data-mode="${m}" data-id="${esc(p.id)}" title="${esc(modeLabel(m))}">${esc(modeShort(m))}</button>`
              )
              .join('')}
            <button type="button" class="qp-mini-act" data-act="edit" data-id="${esc(p.id)}">${esc(t('edit'))}</button>
          </div>
        </div>
      </article>`;
    })
    .join('');
}

function renderAll() {
  renderCategories();
  renderList();
}

async function callManage(args) {
  if (!mcpApp) return null;
  const res = await mcpApp.callServerTool({ name: 'app_prompts_manage', arguments: args });
  return res?.structuredContent || null;
}

async function refresh(force = false) {
  if (!mcpApp || state.inflight) return;
  state.inflight = true;
  try {
    const sc = await callManage({ action: 'list', ...(force || !state.rev ? {} : { lastRev: state.rev }) });
    applyPayload(sc);
  } catch {
    /* ignore transient refresh errors */
  } finally {
    state.inflight = false;
  }
}

async function dispatchText(text, requestedMode, presetId, { customToast = null } = {}) {
  let executed = 'copy';
  let fallback = false;
  if (requestedMode === 'send') {
    if (state.canSendMessage && mcpApp && typeof mcpApp.sendMessage === 'function') {
      try {
        await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
        executed = 'send';
      } catch {
        await copyText(text);
        fallback = true;
      }
    } else {
      await copyText(text);
      fallback = true;
    }
  } else if (requestedMode === 'attach') {
    if (state.canUpdateModelContext && mcpApp && typeof mcpApp.updateModelContext === 'function') {
      try {
        await mcpApp.updateModelContext({ content: [{ type: 'text', text }] });
        executed = 'attach';
      } catch {
        await copyText(text);
        fallback = true;
      }
    } else {
      await copyText(text);
      fallback = true;
    }
  } else {
    await copyText(text);
  }

  if (customToast && executed === requestedMode) showToast(customToast);
  else if (executed === 'send') showToast(t('sent'));
  else if (executed === 'attach') showToast(t('attached'));
  else showToast(fallback ? t('copiedFallback') : t('copied'));

  if (presetId) {
    try {
      const sc = await callManage({ action: 'record_use', id: presetId });
      applyPayload(sc);
    } catch {
      /* ignore stat update failure */
    }
  }
  return { executed, fallback };
}

function closeDrawers() {
  document.getElementById('qpVarDrawer')?.classList.add('hidden');
  document.getElementById('qpEditDrawer')?.classList.add('hidden');
  document.getElementById('qpCreatorDrawer')?.classList.add('hidden');
  const delBtn = document.getElementById('qpEditDeleteBtn');
  if (delBtn) {
    clearTimeout(Number(delBtn.dataset.armTimer) || 0);
    delete delBtn.dataset.armed;
    delBtn.textContent = t('del');
  }
  state.runningPreset = null;
}

async function runCreator(mode) {
  const inp = document.getElementById('qpCreatorInput');
  const userRequest = inp?.value?.trim() || '';
  try {
    const res = await callManage({
      action: 'build_creator_prompt',
      userRequest: mode === 'attach' ? '' : userRequest,
      lang: state.lang,
    });
    const text = res?.prompt || '';
    if (!text) return;
    closeDrawers();
    if (inp) inp.value = '';
    const targetMode = mode === 'send' && !userRequest && state.canUpdateModelContext ? 'attach' : mode;
    await dispatchText(text, targetMode, null, {
      customToast: targetMode === 'attach' ? t('creatorAttached') : null,
    });
  } catch (err) {
    showToast(err?.message || String(err), 'error');
  }
}

function updateVarPreview() {
  const p = state.runningPreset;
  if (!p) return;
  const vals = {};
  document.querySelectorAll('#qpVarFields [data-var-name]').forEach((inp) => {
    vals[inp.dataset.varName] = inp.value;
  });
  const out = renderPromptTemplate(p.content, vals);
  const el = document.getElementById('qpVarPreview');
  if (el) el.textContent = out.text;
}

function openVarDrawer(preset, mode) {
  closeDrawers();
  state.runningPreset = preset;
  state.runningMode = mode;
  document.getElementById('qpVarTitle').textContent = preset.title;
  document.getElementById('qpVarSubmitBtn').textContent = modeLabel(mode);
  const vars = extractPromptVariables(preset.content);
  document.getElementById('qpVarFields').innerHTML = vars
    .map(
      (v) => `<div>
        <label class="qp-field-lbl">${esc(v.name)}${v.required ? ' *' : ''}</label>
        <input type="text" class="qp-input" data-var-name="${esc(v.name)}" value="${esc(v.defaultValue)}" placeholder="${esc(v.defaultValue || v.name)}" />
      </div>`
    )
    .join('');
  updateVarPreview();
  document.getElementById('qpVarDrawer')?.classList.remove('hidden');
  setTimeout(() => document.querySelector('#qpVarFields input')?.focus(), 20);
}

async function submitVarDrawer(modeOverride = null) {
  const p = state.runningPreset;
  if (!p) return;
  const vals = {};
  document.querySelectorAll('#qpVarFields [data-var-name]').forEach((inp) => {
    vals[inp.dataset.varName] = inp.value;
  });
  const out = renderPromptTemplate(p.content, vals);
  if (out.missing.length > 0) {
    showToast(`${t('missingVars')}${out.missing.join(', ')}`, 'error');
    return;
  }
  const targetMode = modeOverride || state.runningMode;
  const pid = p.id;
  closeDrawers();
  await dispatchText(out.text, targetMode, pid);
}

function openEditDrawer(preset = null) {
  closeDrawers();
  const isEdit = Boolean(preset);
  document.getElementById('qpEditHead').textContent = isEdit ? t('editTitle') : t('newTitle');
  document.getElementById('qpEditId').value = isEdit ? preset.id : '';
  document.getElementById('qpEditTitle').value = isEdit ? preset.title : '';
  document.getElementById('qpEditCat').value = isEdit
    ? preset.category
    : state.catFilter !== '__all__' && state.catFilter !== '__pinned__'
      ? state.catFilter
      : state.categories[0] || '常用';
  document.getElementById('qpEditAction').value = isEdit ? preset.action || 'inherit' : 'inherit';
  document.getElementById('qpEditContent').value = isEdit ? preset.content : '';
  document.getElementById('qpEditPinned').checked = isEdit ? Boolean(preset.pinned) : false;
  const delBtn = document.getElementById('qpEditDeleteBtn');
  if (delBtn) {
    delBtn.classList.toggle('hidden', !isEdit);
    delBtn.textContent = t('del');
    delete delBtn.dataset.armed;
  }
  document.getElementById('qpEditDrawer')?.classList.remove('hidden');
  setTimeout(() => document.getElementById('qpEditTitle')?.focus(), 20);
}

function bindEvents() {
  document.getElementById('qpRefreshBtn')?.addEventListener('click', () => void refresh(true));
  document.getElementById('qpCreatorBtn')?.addEventListener('click', () => {
    const drawer = document.getElementById('qpCreatorDrawer');
    if (drawer && !drawer.classList.contains('hidden')) closeDrawers();
    else {
      closeDrawers();
      drawer?.classList.remove('hidden');
    }
  });
  document.getElementById('qpCreatorCloseBtn')?.addEventListener('click', closeDrawers);
  document.getElementById('qpCreatorAttachBtn')?.addEventListener('click', () => void runCreator('attach'));
  document.getElementById('qpCreatorCopyBtn')?.addEventListener('click', () => void runCreator('copy'));
  document.getElementById('qpCreatorForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void runCreator('send');
  });
  document.getElementById('qpCreatorForm')?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void runCreator('send');
    }
  });

  document.getElementById('qpAddBtn')?.addEventListener('click', () => {
    const drawer = document.getElementById('qpEditDrawer');
    if (drawer && !drawer.classList.contains('hidden')) closeDrawers();
    else openEditDrawer(null);
  });

  document.getElementById('qpModeSeg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    const next = btn.dataset.mode;
    if (!next || next === state.defaultAction) return;
    state.defaultAction = next;
    renderList();
    void callManage({ action: 'update_prefs', defaultAction: next }).then((sc) => applyPayload(sc)).catch(() => {});
  });

  document.getElementById('qpSearchInput')?.addEventListener('input', (e) => {
    state.search = String(e.target.value || '');
    renderList();
  });

  document.getElementById('qpCatBar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cat]');
    if (!btn) return;
    state.catFilter = btn.dataset.cat || '__all__';
    renderAll();
  });

  document.getElementById('qpList')?.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const id = el.dataset.id;
    const preset = state.presets.find((p) => p.id === id);
    if (!preset) return;
    if (act === 'run') {
      const mode = el.dataset.mode || effectiveAction(preset);
      const vars = extractPromptVariables(preset.content);
      if (vars.length > 0) openVarDrawer(preset, mode);
      else void dispatchText(preset.content, mode, preset.id);
    } else if (act === 'pin') {
      void callManage({ action: 'toggle_pin', id }).then((sc) => applyPayload(sc)).catch(() => {});
    } else if (act === 'edit') {
      openEditDrawer(preset);
    }
  });

  document.getElementById('qpVarCloseBtn')?.addEventListener('click', closeDrawers);
  document.getElementById('qpVarFields')?.addEventListener('input', updateVarPreview);
  document.getElementById('qpVarForm')?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void submitVarDrawer();
    }
  });
  document.getElementById('qpVarForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void submitVarDrawer();
  });
  document.getElementById('qpVarCopyBtn')?.addEventListener('click', () => void submitVarDrawer('copy'));
  document.getElementById('qpVarAttachBtn')?.addEventListener('click', () => void submitVarDrawer('attach'));

  document.getElementById('qpEditCloseBtn')?.addEventListener('click', closeDrawers);
  document.getElementById('qpEditCancelBtn')?.addEventListener('click', closeDrawers);
  document.getElementById('qpClearFilterBtn')?.addEventListener('click', () => {
    state.search = '';
    state.catFilter = '__all__';
    const inp = document.getElementById('qpSearchInput');
    if (inp) inp.value = '';
    renderAll();
  });
  document.getElementById('qpEditDeleteBtn')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    const id = document.getElementById('qpEditId')?.value?.trim();
    if (!id) return;
    if (btn.dataset.armed !== 'true') {
      btn.dataset.armed = 'true';
      btn.textContent = t('confirm');
      btn.dataset.armTimer = String(setTimeout(() => {
        if (btn.dataset.armed === 'true') {
          delete btn.dataset.armed;
          btn.textContent = t('del');
        }
      }, 3000));
      return;
    }
    clearTimeout(Number(btn.dataset.armTimer) || 0);
    delete btn.dataset.armed;
    void callManage({ action: 'delete', id })
      .then((sc) => {
        applyPayload(sc);
        closeDrawers();
        showToast(t('deleted'));
      })
      .catch((err) => showToast(err?.message || String(err), 'error'));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeDrawers();
      return;
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = document.activeElement?.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault();
        document.getElementById('qpSearchInput')?.focus();
      }
    }
  });
  document.getElementById('qpEditForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const id = document.getElementById('qpEditId')?.value?.trim() || undefined;
    const title = document.getElementById('qpEditTitle')?.value?.trim() || '';
    const category = document.getElementById('qpEditCat')?.value?.trim() || '常用';
    const presetAction = document.getElementById('qpEditAction')?.value || 'inherit';
    const content = document.getElementById('qpEditContent')?.value || '';
    const pinned = Boolean(document.getElementById('qpEditPinned')?.checked);
    void callManage({ action: 'upsert', id, title, category, presetAction, content, pinned })
      .then((sc) => {
        applyPayload(sc);
        closeDrawers();
        showToast(t('saved'));
      })
      .catch((err) => showToast(err?.message || String(err), 'error'));
  });

  window.addEventListener('focus', () => void refresh(false));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refresh(false);
  });
}

async function bootstrap() {
  applyLocale();
  bindEvents();
  mcpApp = new App({ name: 'antigravity-prompts', version: '1.7.1' });
  mcpApp.onhostcontextchanged = (ctx) => {
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx?.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  };
  mcpApp.ontoolresult = (res) => {
    const prompts = res?.structuredContent?.prompts;
    if (prompts) applyPayload(prompts);
  };
  try {
    await mcpApp.connect();
    const caps = mcpApp.getHostCapabilities();
    state.canSendMessage = Boolean(caps?.sendMessage);
    state.canUpdateModelContext = Boolean(caps?.updateModelContext);
    const hostCtx = mcpApp.getHostContext();
    if (hostCtx?.theme) applyDocumentTheme(hostCtx.theme);
    if (hostCtx?.styles?.variables) applyHostStyleVariables(hostCtx.styles.variables);
    if (hostCtx?.styles?.css?.fonts) applyHostFonts(hostCtx.styles.css.fonts);
  } catch {
    /* standalone preview */
  }
  await refresh(true);
}

void bootstrap();
