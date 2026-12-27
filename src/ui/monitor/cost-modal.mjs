/*
 * Shared three-stage Estimated Cost Breakdown Modal renderer (Desktop & MCP-App).
 */
import { esc, fmtCurrency, fmtK, getCnyPerUsd, getCostDisplay, icon } from './format.mjs';

function fmtRateCompact(rate, en, t) {
  if (!rate || rate.status === 'unconfigured') return esc(t('ctx.costUnconfigured'));
  if (rate.status === 'free' || rate.free) return esc(t('ctx.costFree'));
  const fmtN = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return n >= 1 ? String(Number(n.toFixed(2))) : String(Number(n.toFixed(3)));
  };
  return `${fmtN(rate.input)} / ${fmtN(rate.cacheRead)} / ${fmtN(rate.output)}`;
}

function resolveRangeBadge(state, breakdown, cur, t) {
  if (breakdown?.scope === 'session') {
    return breakdown?.meta?.title || cur?.title || cur?.conversationId || '—';
  }
  const r = breakdown?.meta?.range || state.statsRange || 'all';
  const map = {
    today: t('stats.rangeToday'),
    '24h': t('stats.range24h'),
    '7d': t('stats.range7d'),
    '30d': t('stats.range30d'),
    all: t('stats.rangeAll'),
  };
  const parts = [map[r] || r];
  if (breakdown?.meta?.model) parts.push(breakdown.meta.model);
  if (breakdown?.meta?.search) parts.push(`"${breakdown.meta.search}"`);
  return parts.join(' / ');
}

export function renderCostBreakdownModal({ $, state, breakdown, summary, cur, t }) {
  const host = $('costModalContent');
  if (!host) return;
  const en = state.lang === 'en-US';
  const currency = state.statsCurrency === 'CNY' ? 'CNY' : 'USD';
  const cnyPerUsd = Number(breakdown?.cnyPerUsd || state.prefs?.cnyPerUsd || getCnyPerUsd() || 7.2);
  const isSession = breakdown?.scope === 'session';
  const titleText = isSession ? t('costModal.titleSession') : t('costModal.titleFiltered');
  const scopeBadge = resolveRangeBadge(state, breakdown, cur, t);

  const byToken = breakdown?.byTokenType || {
    inputCostUsd: 0,
    cacheReadCostUsd: 0,
    outputCostUsd: 0,
    totalPricedUsd: 0,
    cacheSavingsUsd: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalOutputTokens: 0,
  };
  const byModel = Array.isArray(breakdown?.byModel) ? breakdown.byModel : [];
  const topSessions = !isSession && Array.isArray(breakdown?.topSessions) ? breakdown.topSessions : [];

  const reqCount = Number(summary?.requestCount ?? breakdown?.meta?.requestCount ?? 0);
  const pricedCount = Number(summary?.pricedRequestCount ?? breakdown?.meta?.pricedRequestCount ?? 0);
  const totalCostUsd = summary?.totalCostUsd ?? (byToken.totalPricedUsd > 0 ? byToken.totalPricedUsd : null);
  const pricingStatus = summary?.pricingStatus ?? breakdown?.meta?.pricingStatus ?? 'unconfigured';

  const heroCost = getCostDisplay(
    totalCostUsd,
    pricingStatus,
    {
      useCurrency: true,
      currency,
      cnyPerUsd,
      pricedSubtotalUsd: summary?.pricedSubtotalUsd ?? byToken.totalPricedUsd,
      pricedRequestCount: pricedCount,
      requestCount: reqCount,
    },
    state.lang,
    t
  );

  const totalSplit = Math.max(0, Number(byToken.inputCostUsd || 0) + Number(byToken.cacheReadCostUsd || 0) + Number(byToken.outputCostUsd || 0));
  const pctIn = totalSplit > 0 ? (Number(byToken.inputCostUsd || 0) / totalSplit) * 100 : 0;
  const pctCache = totalSplit > 0 ? (Number(byToken.cacheReadCostUsd || 0) / totalSplit) * 100 : 0;
  const pctOut = totalSplit > 0 ? Math.max(0, 100 - pctIn - pctCache) : 0;
  const hasSavings = Number(byToken.cacheSavingsUsd || 0) > 0;
  const savedStr = fmtCurrency(byToken.cacheSavingsUsd, { currency, cnyPerUsd });

  const modelRowsHtml = byModel.length
    ? byModel
        .map((m) => {
          const shareW = Math.max(0, Math.min(100, Number(m.sharePct || 0)));
          const statusTag =
            m.pricingStatus === 'free'
              ? `<span class="agy-pill" data-tone="success">${esc(t('ctx.costFree'))}</span>`
              : m.pricingStatus === 'unconfigured'
                ? `<span class="agy-pill">${esc(t('ctx.costUnconfigured'))}</span>`
                : m.pricingStatus === 'partial'
                  ? `<span class="agy-pill" data-tone="warning">${esc(t('ctx.costPartial'))}</span>`
                  : '';
          const costCell =
            m.pricingStatus === 'unconfigured'
              ? `<span class="text-muted">${esc(t('ctx.costUnconfigured'))}</span>`
              : m.pricingStatus === 'free'
                ? `<span class="mono-num text-success">${esc(fmtCurrency(0, { currency, cnyPerUsd }))}</span>`
                : `<span class="mono-num font-semibold text-fg">${esc(fmtCurrency(m.costUsd, { currency, cnyPerUsd }))}</span>`;
          return `
            <div class="cost-model-row">
              <div class="cost-model-head">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="font-medium text-fg truncate mono-num" title="${esc(m.model)}">${esc(m.model)}</span>
                  ${statusTag}
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  ${costCell}
                  <span class="text-xs mono-num text-muted">${shareW.toFixed(1)}%</span>
                </div>
              </div>
              <div class="cost-share-track"><div class="cost-share-fill" style="transform:scaleX(${(shareW / 100).toFixed(3)});"></div></div>
              <div class="cost-model-meta mono-num text-muted">
                <span>${m.requestCount} ${en ? 'req' : '步'}</span>
                <span>${esc(fmtK(m.inputTokens))} / ${esc(fmtK(m.cacheReadTokens))} / ${esc(fmtK(m.outputTokens))}</span>
                <span title="${esc(t('costModal.colRate'))}">$/1M: ${fmtRateCompact(m.rate, en, t)}</span>
              </div>
            </div>`;
        })
        .join('')
    : `<div class="py-4 text-center text-xs text-muted">${esc(t('costModal.empty'))}</div>`;

  const topSessionsHtml = !isSession
    ? `
      <div class="cost-section-block">
        <div class="cost-section-head">
          <span class="text-xs font-semibold text-fg">${esc(t('costModal.sessionsSection'))}</span>
          <span class="text-xs text-muted">${esc(t('costModal.sessionsHint'))}</span>
        </div>
        <div class="divide-y">
          ${
            topSessions.length
              ? topSessions
                  .map((s) => {
                    const sShare = Math.max(0, Math.min(100, Number(s.sharePct || 0)));
                    const sCost =
                      s.pricingStatus === 'unconfigured'
                        ? esc(t('ctx.costUnconfigured'))
                        : esc(fmtCurrency(s.costUsd, { currency, cnyPerUsd }));
                    return `
                      <button type="button" class="cost-session-row text-left" data-cost-jump-conv="${esc(s.conversationId)}">
                        <div class="min-w-0 flex-1 space-y-0.5 text-left">
                          <div class="text-xs font-medium text-fg truncate" title="${esc(s.title)}">${esc(s.title)}</div>
                          <div class="text-xs mono-num text-muted truncate">${esc(s.lastModel || '—')} | ${s.requestCount} ${en ? 'req' : '步'}</div>
                        </div>
                        <div class="flex items-center gap-2 shrink-0">
                          <div class="text-right mono-num">
                            <div class="text-xs font-semibold text-fg">${sCost}</div>
                            <div class="text-xs text-muted">${sShare.toFixed(1)}%</div>
                          </div>
                          <span class="agy-pill" data-tone="primary">${esc(t('costModal.inspectBtn'))}</span>
                        </div>
                      </button>`;
                  })
                  .join('')
              : `<div class="py-4 text-center text-xs text-muted">${esc(t('costModal.empty'))}</div>`
          }
        </div>
      </div>`
    : '';

  const isUnpricedEmpty = pricedCount === 0 && totalSplit === 0;
  const fmtSubCost = (usd) => (isUnpricedEmpty ? '—' : fmtCurrency(usd, { currency, cnyPerUsd }));
  const fmtSubTok = (tok, pct) => (isUnpricedEmpty && reqCount === 0 ? '—' : `${fmtK(tok)} tok (${pct.toFixed(0)}%)`);

  host.innerHTML = `
    <div class="px-5 py-2.5 border-b flex items-center justify-between gap-2 shrink-0">
      <div class="flex items-center gap-2 min-w-0">
        <span id="costModalTitle" class="text-base font-semibold text-fg truncate">${esc(titleText)}</span>
        <span class="agy-pill truncate" style="max-width:180px;" title="${esc(scopeBadge)}">${esc(scopeBadge)}</span>
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        <button type="button" class="agy-btn agy-btn-secondary agy-btn-sm mono-num" data-action="toggle-cost-currency">${currency === 'CNY' ? '¥ CNY' : '$ USD'}</button>
        <button type="button" data-close-modal="costBreakdownModal" class="agy-btn agy-btn-secondary agy-icon-btn" aria-label="${esc(t('costModal.close'))}">${icon('close', 14)}</button>
      </div>
    </div>

    <div class="p-3.5 space-y-3 modal-body-scroll text-xs">
      <div class="cost-summary-band">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="space-y-0.5">
            <div class="text-xs text-muted">${esc(t('costModal.totalLabel'))}</div>
            <div class="text-3xl font-semibold ${heroCost.muted ? 'text-muted' : 'mono-num text-fg'} tracking-tight">${esc(heroCost.main)}</div>
            <div class="text-xs text-muted mono-num">${esc(t('costModal.coverageNote', { priced: pricedCount, total: reqCount }))}${currency === 'CNY' ? ` | ${esc(t('costModal.fxNote', { fx: cnyPerUsd }))}` : ''}</div>
          </div>
          ${hasSavings ? `<span class="agy-pill mono-num" data-tone="success">${esc(t('costModal.cacheSaved', { val: savedStr }))}</span>` : ''}
        </div>

        <div class="space-y-2">
          <div class="cost-stack-bar" aria-label="${esc(t('costModal.tokenSection'))}">
            <div class="cost-stack-seg" data-part="input" style="flex:0 0 ${pctIn.toFixed(2)}%;"></div>
            <div class="cost-stack-seg" data-part="cache" style="flex:0 0 ${pctCache.toFixed(2)}%;"></div>
            <div class="cost-stack-seg" data-part="output" style="flex:0 0 ${pctOut.toFixed(2)}%;"></div>
          </div>
          <div class="cost-token-grid">
            <div class="cost-token-tile">
              <div class="flex items-center gap-1.5 text-muted"><span class="dot-sm" style="background:var(--chart-1);"></span><span>${esc(t('costModal.inputType'))}</span></div>
              <div class="font-semibold mono-num ${isUnpricedEmpty ? 'text-muted' : 'text-fg'}">${esc(fmtSubCost(byToken.inputCostUsd))}</div>
              <div class="mono-num text-muted">${esc(fmtSubTok(byToken.totalInputTokens, pctIn))}</div>
            </div>
            <div class="cost-token-tile">
              <div class="flex items-center gap-1.5 text-muted"><span class="dot-sm" style="background:var(--chart-3);"></span><span>${esc(t('costModal.cacheType'))}</span></div>
              <div class="font-semibold mono-num ${isUnpricedEmpty ? 'text-muted' : 'text-fg'}">${esc(fmtSubCost(byToken.cacheReadCostUsd))}</div>
              <div class="mono-num text-muted">${esc(fmtSubTok(byToken.totalCacheReadTokens, pctCache))}</div>
            </div>
            <div class="cost-token-tile">
              <div class="flex items-center gap-1.5 text-muted"><span class="dot-sm" style="background:var(--chart-5);"></span><span>${esc(t('costModal.outputType'))}</span></div>
              <div class="font-semibold mono-num ${isUnpricedEmpty ? 'text-muted' : 'text-fg'}">${esc(fmtSubCost(byToken.outputCostUsd))}</div>
              <div class="mono-num text-muted">${esc(fmtSubTok(byToken.totalOutputTokens, pctOut))}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="cost-section-block">
        <div class="cost-section-head">
          <span class="text-xs font-semibold text-fg">${esc(t('costModal.modelSection'))}</span>
          <span class="text-xs mono-num text-muted">${byModel.length} ${en ? 'models' : '个模型'}</span>
        </div>
        <div class="divide-y">${modelRowsHtml}</div>
      </div>

      ${topSessionsHtml}
    </div>

    <div class="px-5 py-2.5 border-t flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
      <span class="text-muted flex-1 min-w-0">${esc(t('costModal.footnote'))}</span>
      <button type="button" data-close-modal="costBreakdownModal" class="agy-btn agy-btn-primary agy-btn-sm shrink-0">${esc(t('costModal.close'))}</button>
    </div>`;
}
