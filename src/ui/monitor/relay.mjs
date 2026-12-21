/*
 * Pure parentConversationId-based Relay Chain topology builder & renderer.
 * - NEVER guesses parent edges from array order or hop - 1.
 * - Supports multiple hop=1 siblings under the same parent.
 * - Uniquely highlights selected node by conversationId (NOT hop).
 * - Separates endTokens from peakTokens; preserves negative releasedTokens.
 * - Isolates missing-parent / unknown-relation nodes into dashed orphan box.
 */
import { esc, fmtK, fmtRatioPct, icon } from './format.mjs';

export function buildRelayTopology(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const byId = new Map();
  list.forEach((n) => {
    if (!n || !n.conversationId) return;
    const isPhantom =
      n.isMissingPlaceholder === true &&
      !n.title &&
      n.endTokens == null &&
      n.peakTokens == null &&
      !(Number(n.requestCount) > 0);
    if (isPhantom) return;
    byId.set(n.conversationId, n);
  });

  const childrenMap = new Map();
  const roots = [];
  const orphans = [];

  list.forEach((n) => {
    if (!n || !n.conversationId || !byId.has(n.conversationId)) return;
    const pid = n.parentConversationId || null;
    if (n.relationKnown === false) {
      orphans.push({ node: n, missingParentId: pid, reason: 'relation_unknown' });
      return;
    }
    if (!pid) {
      roots.push(n);
      return;
    }
    if (!byId.has(pid)) {
      orphans.push({ node: n, missingParentId: pid, reason: 'missing_parent' });
      return;
    }
    if (!childrenMap.has(pid)) childrenMap.set(pid, []);
    childrenMap.get(pid).push(n);
  });

  const sortNodes = (a, b) =>
    (a.hop || 0) - (b.hop || 0) ||
    (a.createdAtMs || 0) - (b.createdAtMs || 0) ||
    String(a.conversationId).localeCompare(String(b.conversationId));

  roots.sort(sortNodes);
  orphans.sort((a, b) => sortNodes(a.node, b.node));
  for (const arr of childrenMap.values()) arr.sort(sortNodes);

  return { byId, roots, childrenMap, orphans };
}

function renderNodeCard(n, selectedConvId, { isOrphan, missingParentId, reason, lang }) {
  const en = lang === 'en-US';
  const isSel = n.conversationId === selectedConvId;
  const maxH = n.maxHops ?? '—';
  const hopTxt = `Hop ${n.hop ?? 0}/${maxH}`;
  const endTxt = n.endTokens != null ? fmtK(n.endTokens) : '—';
  const peakTxt = n.peakTokens != null ? fmtK(n.peakTokens) : '—';
  const relLabel = isOrphan
    ? reason === 'relation_unknown'
      ? en
        ? 'Parent unknown'
        : '父子关系未知'
      : en
        ? `Missing parent (${String(missingParentId).slice(0, 8)})`
        : `缺少父节点 (${String(missingParentId).slice(0, 8)})`
    : n.parentConversationId
      ? n.releasedTokens != null
        ? n.releasedTokens < 0
          ? `${en ? 'Net +' : '净增加 '}${fmtK(Math.abs(n.releasedTokens))}`
          : `${en ? 'Rel ' : '释放 '}${fmtK(n.releasedTokens)}`
        : en
          ? 'Rel —'
          : '释放 —'
      : en
        ? 'Root session'
        : '根会话';

  const endLbl = en ? 'End' : '终点';
  const peakLbl = en ? 'Peak' : '峰值';
  const shortTitle = n.title || n.conversationId.slice(0, 12);

  return `
    <div class="relay-node-col">
      <button type="button" class="relay-node" data-relay-conv-id="${esc(n.conversationId)}" data-active="${isSel}" data-orphan="${Boolean(isOrphan)}" aria-pressed="${isSel}">
        <span class="flex items-center justify-between gap-1">
          <span class="inline-flex items-center gap-1 text-xs font-semibold mono-num ${isSel ? 'text-primary' : 'text-fg'}">
            ${n.isActiveBranch === true ? `<span class="relay-active-branch-dot" title="${esc(en ? 'Active branch' : '活跃分支')}"></span>` : ''}
            <span>${esc(hopTxt)}</span>
          </span>
          <span class="text-xs mono-num text-muted">${esc(fmtRatioPct(n.weightedCacheRate))}</span>
        </span>
        <span class="text-xs font-medium text-fg truncate" title="${esc(shortTitle)}">${esc(shortTitle)}</span>
        <span class="text-xs mono-num text-muted whitespace-nowrap">${endLbl} ${esc(endTxt)} | ${peakLbl} ${esc(peakTxt)}</span>
        <span class="text-xs mono-num ${isOrphan ? 'text-warning' : 'text-muted'}">${esc(relLabel)}</span>
      </button>
    </div>`;
}

export function renderRelayTreeHtml(topo, selectedConvId, lang) {
  const en = lang === 'en-US';
  const renderSubtree = (node, visited) => {
    if (!node || visited.has(node.conversationId)) return '';
    const nextVisited = new Set(visited);
    nextVisited.add(node.conversationId);
    const children = topo.childrenMap.get(node.conversationId) || [];
    const cardHtml = renderNodeCard(node, selectedConvId, { isOrphan: false, lang });
    if (!children.length) {
      return `<div class="relay-subtree">${cardHtml}</div>`;
    }
    return `
      <div class="relay-subtree">
        ${cardHtml}
        <div class="relay-children-group">
          ${children.map((ch) => `<div class="relay-child-branch">${renderSubtree(ch, nextVisited)}</div>`).join('')}
        </div>
      </div>`;
  };

  const rootsHtml = topo.roots.map((r) => renderSubtree(r, new Set())).join('');
  const orphanHtml = topo.orphans.length
    ? `
      <div class="relay-orphan-box">
        <div class="relay-orphan-head">
          ${icon('info', 13)}
          <span>${esc(en ? 'Unlinked / Missing Parent Nodes (Not guessed by array order)' : '孤立 / 关系未知节点（禁止按数组顺序臆测父节点）')}</span>
        </div>
        <div class="flex flex-wrap gap-2">
          ${topo.orphans
            .map((o) =>
              renderNodeCard(o.node, selectedConvId, {
                isOrphan: true,
                missingParentId: o.missingParentId,
                reason: o.reason,
                lang,
              })
            )
            .join('')}
        </div>
      </div>`
    : '';

  return `<div class="relay-tree-wrap">${rootsHtml}${orphanHtml}</div>`;
}

export function renderRelayDeltaBoxHtml(sel, topo, lang) {
  const en = lang === 'en-US';
  if (!sel) return '';
  const parent = sel.parentConversationId ? topo.byId.get(sel.parentConversationId) || null : null;
  const branchSnap =
    parent && parent.handoffFromTokensByChild && parent.handoffFromTokensByChild[sel.conversationId] != null
      ? parent.handoffFromTokensByChild[sel.conversationId]
      : null;

  const isUnlinked = sel.relationKnown === false || (sel.parentConversationId && !parent);
  const basisNote = isUnlinked
    ? en
      ? sel.relationKnown === false
        ? 'Parent relation unknown in legacy record; release delta unavailable.'
        : `Parent session (${String(sel.parentConversationId).slice(0, 8)}) is missing; release delta unavailable.`
      : sel.releaseBasis === 'branch_snapshot'
        ? en
          ? 'Basis: Per-branch parent handoff snapshot (exact branch fork point).'
          : '口径：父会话该分支交接时点快照（精确分叉点，非历史峰值）。'
        : sel.releaseBasis === 'parent_end_estimate'
          ? en
            ? 'Basis: Parent session endTokens (NOT peakTokens) minus child startTokens.'
            : '口径：父会话交接终点 endTokens（非历史峰值）减去子起点 startTokens。'
          : en
            ? 'Release delta unavailable (root session or missing measurement).'
            : '无释放量（根会话或缺少起止实测值）。'
    : sel.releaseBasis === 'branch_snapshot'
      ? en
        ? 'Basis: Per-branch parent handoff snapshot.'
        : '口径：父会话该分支交接时点快照（精确分叉点）。'
      : sel.releaseBasis === 'parent_end_estimate'
        ? en
          ? 'Basis: Parent endTokens (NOT peakTokens) minus child startTokens.'
          : '口径：父会话终点 endTokens（非历史峰值）减去子起点 startTokens。'
        : en
          ? 'No release delta (root session or missing measurement).'
          : '无释放量（根会话或缺少起止实测值）。';

  const parentEndDisp = branchSnap != null ? fmtK(branchSnap) : parent?.endTokens != null ? fmtK(parent.endTokens) : '—';
  const childStartDisp = sel.startTokens != null ? fmtK(sel.startTokens) : '—';
  const relDisp =
    sel.releasedTokens != null
      ? sel.releasedTokens < 0
        ? `${en ? 'Net +' : '净增加 '}${fmtK(Math.abs(sel.releasedTokens))}`
        : `${en ? 'Released ' : '释放 '}${fmtK(sel.releasedTokens)}`
      : '—';

  const title = sel.title || sel.conversationId.slice(0, 12);
  const peakRow = `${en ? 'End' : '终点'} ${fmtK(sel.endTokens)} | ${en ? 'Peak' : '峰值'} ${fmtK(sel.peakTokens)} | ${sel.requestCount ?? 0} ${en ? 'req' : '步'}`;

  return `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="font-semibold text-fg">${esc(title)} <span class="mono-num text-muted">(${esc(sel.conversationId.slice(0, 12))})</span></span>
      <span class="agy-pill mono-num" data-tone="${isUnlinked ? 'warning' : 'primary'}">${esc(relDisp)}</span>
    </div>
    <div class="mono-num text-muted">
      ${esc(parent ? (en ? 'Parent snapshot/end' : '父交接终点/快照') : en ? 'Parent' : '父节点')}: <strong class="text-fg">${esc(parent ? parentEndDisp : '—')}</strong>
      → ${esc(en ? 'Child start' : '子起点')}: <strong class="text-fg">${esc(childStartDisp)}</strong>
      | ${esc(peakRow)}
    </div>
    <div class="text-muted">${esc(basisNote)}</div>`;
}
