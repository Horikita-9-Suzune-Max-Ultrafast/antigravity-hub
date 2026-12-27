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
  const reqTxt = n.requestCount != null ? `${n.requestCount}` : '—';

  let relTone = 'neutral';
  let relLabel = en ? 'Root' : '根会话';
  let relTitle = relLabel;
  if (isOrphan) {
    relTone = 'warning';
    relLabel = reason === 'relation_unknown' ? (en ? 'Parent unknown' : '关系未知') : (en ? 'Missing parent' : '缺少父节点');
    relTitle =
      reason === 'relation_unknown'
        ? relLabel
        : en
          ? `Missing parent (${String(missingParentId || '')})`
          : `缺少父节点 (${String(missingParentId || '')})`;
  } else if (n.parentConversationId) {
    if (n.releasedTokens != null) {
      if (n.releasedTokens < 0) {
        relTone = 'warning';
        relLabel = `${en ? 'Net +' : '净增 '}${fmtK(Math.abs(n.releasedTokens))}`;
      } else {
        relTone = 'success';
        relLabel = `${en ? 'Freed ' : '释放 '}${fmtK(n.releasedTokens)}`;
      }
      relTitle = relLabel;
    } else {
      relLabel = en ? 'Child' : '接力子节点';
      relTitle = relLabel;
    }
  } else {
    relTone = 'primary';
  }

  const endLbl = en ? 'End' : '终点';
  const peakLbl = en ? 'Peak' : '峰值';
  const stepsLbl = en ? 'Req' : '步数';
  const shortTitle = n.title || n.conversationId.slice(0, 12);
  const cacheStr = fmtRatioPct(n.weightedCacheRate);
  const cacheCls = n.weightedCacheRate != null && n.weightedCacheRate >= 0.85 ? 'text-success' : '';

  return `
    <div class="relay-node-col">
      <button type="button" class="relay-node" data-relay-conv-id="${esc(n.conversationId)}" data-active="${isSel}" data-orphan="${Boolean(isOrphan)}" aria-pressed="${isSel}">
        <span class="relay-node-top">
          <span class="relay-node-badges">
            <span class="relay-hop-badge mono-num">
              ${n.isActiveBranch === true ? `<span class="relay-active-branch-dot" title="${esc(en ? 'Active branch' : '活跃分支')}"></span>` : ''}
              <span>${esc(hopTxt)}</span>
            </span>
            <span class="relay-role-pill mono-num" data-tone="${relTone}" title="${esc(relTitle)}">${esc(relLabel)}</span>
          </span>
          <span class="relay-cache-pill mono-num ${cacheCls}" title="${esc(en ? 'Weighted cache hit rate' : '加权缓存命中率')}">${esc(cacheStr)}</span>
        </span>
        <span class="relay-node-title" title="${esc(shortTitle)}">${esc(shortTitle)}</span>
        <span class="relay-node-metrics mono-num">
          <span class="relay-metric"><span>${esc(endLbl)}</span><strong>${esc(endTxt)}</strong></span>
          <span class="relay-metric"><span>${esc(peakLbl)}</span><strong>${esc(peakTxt)}</strong></span>
          <span class="relay-metric"><span>${esc(stepsLbl)}</span><strong>${esc(reqTxt)}</strong></span>
        </span>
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
  const relTone = isUnlinked ? 'warning' : sel.releasedTokens != null && sel.releasedTokens > 0 ? 'success' : 'primary';

  return `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="font-semibold text-fg truncate">${esc(title)} <span class="mono-num text-muted">(${esc(sel.conversationId.slice(0, 12))})</span></span>
      <span class="agy-pill mono-num" data-tone="${relTone}">${esc(relDisp)}</span>
    </div>
    <div class="relay-delta-grid mono-num">
      <div class="relay-delta-cell">
        <span class="text-muted">${esc(parent ? (en ? 'Parent handoff' : '父交接终点/快照') : en ? 'Parent' : '父节点')}</span>
        <strong class="text-fg">${esc(parent ? parentEndDisp : '—')}</strong>
      </div>
      <div class="relay-delta-cell">
        <span class="text-muted">${esc(en ? 'Child start' : '子会话起点')}</span>
        <strong class="text-fg">${esc(childStartDisp)}</strong>
      </div>
      <div class="relay-delta-cell">
        <span class="text-muted">${esc(en ? 'End / Peak' : '终点 / 峰值')}</span>
        <strong class="text-fg">${esc(fmtK(sel.endTokens))} / ${esc(fmtK(sel.peakTokens))}</strong>
      </div>
      <div class="relay-delta-cell">
        <span class="text-muted">${esc(en ? 'Requests' : '请求步数')}</span>
        <strong class="text-fg">${esc(String(sel.requestCount ?? 0))} ${esc(en ? 'req' : '步')}</strong>
      </div>
    </div>
    <div class="text-muted pt-1">${esc(basisNote)}</div>`;
}
