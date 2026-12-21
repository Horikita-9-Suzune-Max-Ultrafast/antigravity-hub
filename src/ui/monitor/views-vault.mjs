/*
 * Tab 4: Read-only Memory Vault Viewer (zero write, zero auto-inject, zero rawMarkdown list transfer).
 */
import { esc, icon } from './format.mjs';

export function renderVaultView({ $, state, vault, t, renderCustomSelectHtml }) {
  const en = state.lang === 'en-US';
  const kindHost = $('vaultKindSelectHost');
  if (kindHost) {
    kindHost.innerHTML = renderCustomSelectHtml({
      id: 'vaultKind',
      value: state.vaultKind,
      compact: true,
      alignRight: true,
      options: [
        { value: '', label: en ? 'All Kinds' : '全部类型' },
        { value: 'decision', label: en ? 'Decision' : '决策' },
        { value: 'architecture', label: en ? 'Architecture' : '架构' },
        { value: 'pitfall', label: en ? 'Pitfall' : '踩坑' },
        { value: 'working_state', label: en ? 'Working State' : '工作状态' },
        { value: 'memory', label: en ? 'Memory' : '常规记忆' },
      ],
    });
  }

  const listEl = $('vaultList');
  if (!listEl) return;
  const items = Array.isArray(vault?.items) ? vault.items : [];
  if (items.length === 0) {
    listEl.innerHTML = `<div class="p-5 text-center text-xs text-muted">${esc(vault?.note || t('vault.empty'))}</div>`;
    return;
  }

  listEl.innerHTML = items
    .map((it) => {
      const dateStr = it.updatedAtMs ? new Date(it.updatedAtMs).toLocaleDateString() : '';
      return `
        <div class="p-4 space-y-2 text-xs">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="agy-pill">${esc(it.kind || 'memory')}</span>
                <span class="font-semibold text-sm text-fg">${esc(it.title)}</span>
              </div>
              <div class="text-muted mono-num">${esc(it.project || '')}${dateStr ? ` | ${esc(dateStr)}` : ''}</div>
            </div>
            <button type="button" class="agy-btn agy-btn-secondary agy-btn-sm shrink-0" data-vault-copy="${esc(it.id)}">
              ${icon('copy', 12)}
              <span>${esc(t('vault.copyBtn'))}</span>
            </button>
          </div>
          ${it.snippet ? `<div class="text-muted leading-relaxed">${esc(it.snippet)}</div>` : ''}
        </div>`;
    })
    .join('');
}
