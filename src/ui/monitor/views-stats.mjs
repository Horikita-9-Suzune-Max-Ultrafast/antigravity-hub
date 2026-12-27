/*
 * Tab 3: Stats, Comparison, True Parent-Child Branched Relay Tree, & Paginated History.
 */
import { esc, fmtInt, fmtK, fmtRatioPct, getCostDisplay, getTokenNumberFormat } from './format.mjs';
import { buildRelayTopology, renderRelayDeltaBoxHtml, renderRelayTreeHtml } from './relay.mjs';

export function renderStatsView({
  $,
  state,
  cur,
  handoff,
  history,
  indexing,
  t,
  renderCustomSelectHtml,
}) {
  const en = state.lang === 'en-US';
  document.querySelectorAll('#statsRangeNav [data-range]').forEach((b) => {
    b.dataset.active = String(b.dataset.range === state.statsRange);
  });
  const numFmt = state.prefs?.tokenNumberFormat || getTokenNumberFormat();
  const numFmtLabel = numFmt === 'zh' ? t('stats.numFmtZh') : t('stats.numFmtEn');
  const numFmtBtn = $('statsNumFmtBtn');
  if (numFmtBtn) {
    numFmtBtn.textContent = numFmtLabel;
    numFmtBtn.title = t('stats.numFmtTitle');
  }
  const curBtn = $('statsCurrencyBtn');
  if (curBtn) curBtn.textContent = state.statsCurrency === 'CNY' ? '¥ CNY' : '$ USD';

  const idxBanner = $('statsIndexingBanner');
  if (idxBanner) {
    const idx = history?.indexing || indexing;
    if (idx && idx.running) {
      idxBanner.classList.remove('hidden');
      idxBanner.textContent = en
        ? `Discovering & indexing local sessions: ${idx.indexed}/${idx.total}…`
        : `后台正在全量发现与回填本地会话：${idx.indexed}/${idx.total}…`;
    } else {
      idxBanner.classList.add('hidden');
    }
  }

  const bento = history?.summaryBento || null;
  const bentoGrid = $('statsBentoGrid');
  if (bentoGrid) {
    const totalSessions = Number(history?.total ?? 0);
    const reqs = bento?.requestCount ?? 0;
    const totalIn = bento?.totalInputTokens ?? 0;
    const totalCache = bento?.totalCacheReadTokens ?? 0;
    const wRate = bento?.weightedCacheRate ?? null;
    const midZero = bento?.midZeroHitCount ?? 0;
    const unkCnt = bento?.cacheUnknownRequestCount ?? 0;
    const costDisp = getCostDisplay(
      bento?.totalCostUsd,
      bento?.pricingStatus,
      {
        useCurrency: true,
        currency: state.statsCurrency,
        cnyPerUsd: state.prefs?.cnyPerUsd,
        pricedSubtotalUsd: bento?.pricedSubtotalUsd,
        pricedRequestCount: bento?.pricedRequestCount,
        requestCount: reqs,
      },
      state.lang,
      t
    );
    const outTokens = bento?.totalOutputTokens ?? 0;
    const totalTokens = Number.isFinite(Number(bento?.totalTokens))
      ? Number(bento.totalTokens)
      : totalIn + totalCache + outTokens;
    const pctIn = totalTokens > 0 ? (totalIn / totalTokens) * 100 : 0;
    const pctCache = totalTokens > 0 ? (totalCache / totalTokens) * 100 : 0;
    const pctOut = totalTokens > 0 ? Math.max(0, 100 - pctIn - pctCache) : 0;
    const tokParts = [
      ['input', totalIn, pctIn, t('stats.tokInShort'), t('costModal.inputType')],
      ['cache', totalCache, pctCache, t('stats.tokCacheShort'), t('costModal.cacheType')],
      ['output', outTokens, pctOut, t('stats.tokOutShort'), t('costModal.outputType')],
    ];
    const totalTokTitle = `${fmtInt(totalTokens)} tokens (${tokParts.map(([, v, , , f]) => `${f} ${fmtInt(v)}`).join(' | ')})`;
    const tokSegsHtml = tokParts
      .map(([p, v, pct]) => `<div class="stats-token-seg" data-part="${p}" data-nonzero="${v > 0}" style="flex:${pct.toFixed(3)} 1 0%;"></div>`)
      .join('');
    const tokItemsHtml = tokParts
      .map(
        ([p, v, pct, s, f]) =>
          `<span class="stats-token-item" title="${esc(`${f}: ${fmtInt(v)} (${pct.toFixed(1)}%)`)}"><span class="stats-token-dot" data-part="${p}"></span><span>${esc(s)}</span><strong class="text-fg">${esc(fmtK(v))}</strong></span>`
      )
      .join('');
    const hitPctScale = wRate != null ? Math.max(0, Math.min(1, Number(wRate))) : 0;
    bentoGrid.innerHTML = `
      <div class="agy-group stats-card">
        <span class="stats-lbl">${esc(en ? 'Filtered Requests' : '筛选内请求总量')}</span>
        <span class="stats-kpi-val mono-num" title="${esc(fmtInt(reqs))}">${esc(reqs.toLocaleString())}</span>
        <span class="text-xs text-muted mono-num">${esc(t('stats.reqSessionsSub', { n: totalSessions.toLocaleString() }))}</span>
      </div>
      <div class="agy-group stats-card">
        <span class="stats-lbl">${esc(en ? 'Weighted Cache Rate' : '加权缓存命中率')}</span>
        <span class="stats-kpi-val mono-num ${wRate != null && wRate >= 0.85 ? 'text-success' : 'text-fg'}">${esc(fmtRatioPct(wRate))}</span>
        <div class="stats-hit-track"><div class="stats-hit-fill" style="transform:scaleX(${hitPctScale.toFixed(3)});"></div></div>
        <span class="text-xs text-muted mono-num">${esc(t('ctx.midZeroSub', { n: midZero }))}${unkCnt > 0 ? ` | ${unkCnt} ${en ? 'unknown' : '未知'}` : ''}</span>
      </div>
      <div class="agy-group stats-card">
        <div class="flex items-center justify-between gap-1.5">
          <span class="stats-lbl">${esc(t('stats.totalTokensLabel'))}</span>
          <button type="button" class="num-fmt-chip mono-num" data-action="toggle-num-fmt" title="${esc(t('stats.numFmtTitle'))}">${esc(numFmtLabel)}</button>
        </div>
        <span class="stats-kpi-val mono-num" title="${esc(totalTokTitle)}">${esc(fmtK(totalTokens))}</span>
        <div class="stats-token-bar" aria-label="${esc(t('stats.totalTokensLabel'))}">${tokSegsHtml}</div>
        <div class="stats-token-breakdown mono-num">${tokItemsHtml}</div>
      </div>
      <button type="button" class="agy-group stats-card stats-card-interactive" data-action="open-cost-breakdown">
        <span class="flex items-center justify-between gap-1.5 w-full">
          <span class="stats-lbl">${esc(en ? 'Estimated Cost' : '参考费用合计')}</span>
          <span class="stats-detail-link">${esc(t('stats.costDetailLink'))}</span>
        </span>
        <span class="stats-kpi-val ${costDisp.muted ? 'text-muted' : 'mono-num text-fg'}" style="font-size:20px;">${esc(costDisp.main)}</span>
        <span class="text-xs text-muted">${esc(costDisp.sub)}</span>
      </button>`;
  }

  // Pick comparison target from history or current chain
  const histSessions = Array.isArray(history?.sessions) ? history.sessions : [];
  const compareItem = histSessions.find((s) => s.conversationId === state.compareSessionId) || histSessions.find((s) => s.conversationId !== cur?.conversationId) || null;
  if (compareItem && !state.compareSessionId) state.compareSessionId = compareItem.conversationId;

  const cmpBody = $('statsCompareBody');
  if (cmpBody) {
    const renderCmpCol = (label, item, isCur) => {
      if (!item) {
        return `<div class="compare-col"><span class="text-xs font-semibold text-muted">${esc(label)}</span><span class="text-xs text-muted">—</span></div>`;
      }
      const peakVal = item.peakContextTokens ?? item.usedTokens ?? null;
      const wRate = item.weightedCacheRate ?? null;
      const reqs = item.requestCount ?? 0;
      const model = item.model || item.lastModel || item.firstModel || '—';
      const midZ = item.midZeroHitCount ?? 0;
      return `
        <div class="compare-col">
          <div class="flex items-center justify-between gap-2">
            <span class="agy-pill" data-tone="${isCur ? 'primary' : 'neutral'}">${esc(label)}</span>
            <span class="text-xs mono-num text-muted">${reqs} ${en ? 'req' : '步'}</span>
          </div>
          <div class="text-xs font-semibold text-fg truncate" title="${esc(item.title || '')}">${esc(item.title || item.conversationId)}</div>
          <div class="text-xs mono-num text-muted truncate">${esc(model)}</div>
          <div class="flex items-center justify-between text-xs mono-num pt-1 border-t">
            <span class="text-muted">${en ? 'Peak' : '峰值'}</span>
            <strong class="text-fg">${esc(fmtK(peakVal))}</strong>
          </div>
          <div class="flex items-center justify-between text-xs mono-num">
            <span class="text-muted">${en ? 'Cache' : '加权缓存'}</span>
            <strong class="${wRate != null && wRate >= 0.85 ? 'text-success' : 'text-fg'}">${esc(fmtRatioPct(wRate))}</strong>
          </div>
          <div class="flex items-center justify-between text-xs mono-num">
            <span class="text-muted">${en ? 'Mid 0-hit' : '中途零命中'}</span>
            <strong class="${midZ > 0 ? 'text-warning' : 'text-fg'}">${midZ}</strong>
          </div>
        </div>`;
    };
    cmpBody.innerHTML =
      renderCmpCol(t('stats.currentSession'), cur, true) +
      renderCmpCol(t('stats.compareTarget'), compareItem, false);
  }

  // Real Branched Relay Chain (auto-hidden when neither built-in nor external auto-relay is active)
  const chains = Array.isArray(history?.chains) ? history.chains : [];
  const activeChain = handoff?.chain || chains[0] || null;
  const hasNodes = Boolean(activeChain && Array.isArray(activeChain.nodes) && activeChain.nodes.length > 0);
  const isRelayActive =
    handoff?.relayActive !== undefined ? Boolean(handoff.relayActive) : Boolean(handoff?.configFound);
  const showRelayCard = Boolean(isRelayActive || hasNodes);
  const relayCard = $('statsRelayCard');
  const relayTrack = $('statsRelayTrack');
  const relayChainPill = $('statsRelayChainId');
  const relayDeltaBox = $('statsRelayDeltaBox');

  if (relayCard) relayCard.classList.toggle('hidden', !showRelayCard);

  if (!showRelayCard || !hasNodes) {
    if (relayChainPill) relayChainPill.classList.add('hidden');
    if (relayTrack) relayTrack.innerHTML = `<div class="text-xs text-muted py-2">${esc(t('stats.relayEmpty'))}</div>`;
    if (relayDeltaBox) relayDeltaBox.classList.add('hidden');
  } else {
    if (relayChainPill) {
      relayChainPill.textContent = activeChain.chainId || '';
      relayChainPill.classList.toggle('hidden', !activeChain.chainId);
    }
    const topo = buildRelayTopology(activeChain.nodes);
    if (!state.selectedRelayConversationId || !topo.byId.has(state.selectedRelayConversationId)) {
      state.selectedRelayConversationId =
        cur?.conversationId && topo.byId.has(cur.conversationId)
          ? cur.conversationId
          : activeChain.nodes[0].conversationId;
    }
    if (relayTrack) relayTrack.innerHTML = renderRelayTreeHtml(topo, state.selectedRelayConversationId, state.lang);
    const selNode = topo.byId.get(state.selectedRelayConversationId) || null;
    if (relayDeltaBox) {
      relayDeltaBox.classList.toggle('hidden', !selNode);
      relayDeltaBox.innerHTML = renderRelayDeltaBoxHtml(selNode, topo, state.lang);
    }
  }

  // History controls
  const modelSet = new Set();
  for (const s of histSessions) {
    if (s.lastModel) modelSet.add(s.lastModel);
    if (s.firstModel) modelSet.add(s.firstModel);
  }
  const modelHost = $('historyModelSelectHost');
  if (modelHost) {
    const opts = [{ value: '', label: en ? 'All Models' : '全部模型' }, ...[...modelSet].sort().map((m) => ({ value: m, label: m }))];
    modelHost.innerHTML = renderCustomSelectHtml({ id: 'historyModel', value: state.historyModelFilter, compact: true, options: opts });
  }
  const sortHost = $('historySortSelectHost');
  if (sortHost) {
    sortHost.innerHTML = renderCustomSelectHtml({
      id: 'historySort',
      value: state.historyOrderBy,
      compact: true,
      alignRight: true,
      options: [
        { value: 'transcript_mtime_ms', label: en ? 'Latest Activity' : '最近活动' },
        { value: 'last_view_ms', label: en ? 'Last Viewed' : '最近查看' },
        { value: 'peak_context_tokens', label: en ? 'Peak Context' : '峰值上下文' },
        { value: 'total_input_tokens', label: en ? 'Uncached Input' : '未缓存输入' },
        { value: 'mid_zero_hit_count', label: en ? 'Mid 0-hits' : '中途零命中' },
        { value: 'request_count', label: en ? 'Requests' : '请求步数' },
      ],
    });
  }

  const total = Number(history?.total || 0);
  const countPill = $('statsHistoryCount');
  if (countPill) countPill.textContent = String(total);

  const histList = $('statsHistoryList');
  if (histList) {
    if (histSessions.length === 0) {
      histList.innerHTML = `
        <div class="p-5 text-center space-y-2">
          <div class="text-sm font-semibold text-fg">${esc(t('stats.historyEmptyTitle'))}</div>
          <div class="text-xs text-muted">${esc(t('stats.historyEmptyBody'))}</div>
          <button type="button" id="historyRescanBtn" class="agy-btn agy-btn-secondary agy-btn-sm">${esc(t('stats.rescan'))}</button>
        </div>`;
    } else {
      histList.innerHTML = histSessions
        .map((s) => {
          const isCmp = s.conversationId === compareItem?.conversationId;
          const isPinned = state.prefs.followMode === 'pin' && state.prefs.pinnedConversationId === s.conversationId;
          return `
            <div class="px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="font-medium text-fg truncate" title="${esc(s.title)}">${esc(s.title)}</span>
                  ${isPinned ? `<span class="agy-pill" data-tone="warning">${esc(t('follow.pin'))}</span>` : ''}
                </div>
                <div class="mono-num text-muted flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span>${esc(s.lastModel || s.firstModel || '—')}</span>
                  <span>|</span>
                  <span>${s.requestCount || 0} ${en ? 'req' : '步'}</span>
                  <span>|</span>
                  <span>${en ? 'Peak' : '峰值'} ${esc(fmtK(s.peakContextTokens))}</span>
                  <span>|</span>
                  <span class="${s.weightedCacheRate != null && s.weightedCacheRate >= 0.85 ? 'text-success' : ''}">${esc(fmtRatioPct(s.weightedCacheRate))}</span>
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" class="agy-btn agy-btn-secondary agy-btn-sm" data-hist-compare="${esc(s.conversationId)}">${esc(isCmp ? t('stats.comparingBtn') : t('stats.compareBtn'))}</button>
                <button type="button" class="agy-btn agy-btn-secondary agy-btn-sm" data-hist-pin="${esc(s.conversationId)}">${esc(t('stats.pinInspect'))}</button>
              </div>
            </div>`;
        })
        .join('');
    }
  }

  const loadWrap = $('statsHistoryLoadMoreWrap');
  const loadBtn = $('statsHistoryLoadMoreBtn');
  const remain = Math.max(0, total - histSessions.length);
  if (loadWrap && loadBtn) {
    if (history?.hasMore && remain > 0) {
      loadWrap.classList.remove('hidden');
      loadBtn.textContent = t('stats.loadMore', { remain });
    } else {
      loadWrap.classList.add('hidden');
    }
  }
}
