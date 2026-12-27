/**
 * R2-3 Authorized MCP-App Vault CRUD + Handoff Capsule Toolbar Bridge.
 * Only mounted inside MCP-App (.hub-monitor-root); standalone desktop stays strictly read-only.
 */
export function enhanceMcpVaultPanel({
  rootEl,
  $,
  state: monState,
  transport,
  openSaveModal,
  openCapsuleModal,
  onAfterMutate,
  showToast,
}) {
  const listEl = $('vaultList');
  if (!listEl || !transport?.canWriteVault) return;
  const en = monState.lang === 'en-US';
  const parent = listEl.parentElement;
  if (!parent) return;

  // Replace read-only badge with R2 read-write badge in MCP-App host
  const badge = rootEl.querySelector('[data-i18n="vault.readonlyBadge"]');
  if (badge) {
    badge.textContent = en ? 'Read / Write' : '读写已授权';
    badge.dataset.tone = 'success';
  }

  let toolbar = rootEl.querySelector('#vaultMcpToolbar');
  if (!toolbar) {
    toolbar = document.createElement('div');
    toolbar.id = 'vaultMcpToolbar';
    toolbar.className = 'vault-mcp-toolbar px-4 pb-3';
    toolbar.innerHTML = `<button type="button" class="agy-btn agy-btn-primary agy-btn-sm" id="vaultMcpNewBtn">${en ? '+ Save Memory' : '+ 新增记忆'}</button><button type="button" class="agy-btn agy-btn-secondary agy-btn-sm" id="vaultMcpCapsuleBtn">${en ? 'Handoff Capsule' : '交接胶囊'}</button>`;
    parent.insertBefore(toolbar, listEl);
    toolbar.querySelector('#vaultMcpNewBtn')?.addEventListener('click', () => openSaveModal?.());
    toolbar.querySelector('#vaultMcpCapsuleBtn')?.addEventListener('click', () => openCapsuleModal?.());
  }

  // Attach Archive buttons onto rendered memory items (idempotent)
  listEl.querySelectorAll('[data-vault-copy]').forEach((copyBtn) => {
    const id = copyBtn.getAttribute('data-vault-copy');
    const row = copyBtn.parentElement;
    if (!id || !row || row.querySelector(`[data-vault-archive="${id}"]`)) return;
    const archBtn = document.createElement('button');
    archBtn.type = 'button';
    archBtn.className = 'agy-btn agy-btn-secondary agy-btn-sm shrink-0';
    archBtn.setAttribute('data-vault-archive', id);
    archBtn.textContent = en ? 'Archive' : '归档';
    archBtn.addEventListener('click', async () => {
      try {
        await transport.archiveVault?.({ id });
        showToast?.(en ? 'Archived memory' : '已归档记忆', 'success');
        await onAfterMutate?.();
      } catch (err) {
        showToast?.(err?.message || String(err), 'error');
      }
    });
    row.appendChild(archBtn);
  });
}
