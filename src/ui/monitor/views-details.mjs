/*
 * Tab 2: Details View Renderer (4 sub-views, cache tri-state, privacy-safe batch breakdown).
 */
import {
  buildPrivacyFileSummaryHtml,
  esc,
  fmtDelta,
  fmtElapsedMs,
  fmtInt,
  fmtK,
  fmtRatioPct,
  getBatchKindColor,
  getCacheStepDisplay,
  getCostDisplay,
  getTimingDisplay,
} from './format.mjs';

function buildStepAnatomyHtml(c, lang, t, { showJumpToGrowth = false } = {}) {
  const en = lang === 'en-US';
  const obs = c.cacheDiagObserved || '';
  const note = c.cacheDiagNote || '';
  const prevCtx = c.contextTokens != null && c.deltaContextTokens != null ? c.contextTokens - c.deltaContextTokens : null;
  const prevStr = fmtInt(prevCtx);
  const curStr = fmtInt(c.contextTokens);
  const deltaStr =
    c.deltaContextTokens != null
      ? `${c.deltaContextTokens > 0 ? '+' : ''}${Number(c.deltaContextTokens).toLocaleString()}`
      : '—';
  const inStr = fmtInt(c.inputTokens);
  const cacheReadStr =
    c.cacheReadTokens != null ? fmtInt(c.cacheReadTokens) : c.inputTokens != null && c.inputTokens > 0 ? t('calls.cacheUnknown') : '—';
  const cacheDisp = getCacheStepDisplay(c, t);
  const gapStr = fmtElapsedMs(c.gapMsFromPrev, '—');

  const timingStr =
    c.ttftMs != null && c.durationMs != null
      ? `TTFT ${(Number(c.ttftMs) / 1000).toFixed(2)}s / Decode ${c.decodeMs != null ? `${(Number(c.decodeMs) / 1000).toFixed(2)}s` : '—'} / Total ${(Number(c.durationMs) / 1000).toFixed(2)}s (${c.timingSource || 'native_db'})`
      : `${getTimingDisplay(c.timingSource, null, null, lang, t).label} (${c.timingSource || 'transcript_fallback'}, TTFT / Decode —)`;

  const thinkStr =
    c.thinkingTokens != null && c.contentTokens != null
      ? `${en ? 'Thinking' : '思考'} ${fmtK(c.thinkingTokens)} / ${en ? 'Content' : '正文'} ${fmtK(c.contentTokens)}`
      : `${en ? 'Thinking / Content' : '思考 / 正文'}: —`;

  const diagTone = c.isZeroHit || c.cacheDiagCode === 'context_shrunk' ? 'neutral-warn' : cacheDisp.isUnknown ? 'neutral' : 'info';
  const bs = c.batchSummary || null;
  const breakdown = Array.isArray(bs?.batchBreakdown) ? bs.batchBreakdown : [];
  const privacyFilesHtml = buildPrivacyFileSummaryHtml(bs, t);
  const isTruncated = Boolean(bs?.outputTruncated);
  const isBatchFallback = bs?.pairingConfidence === 'batch_fallback';

  return `
    <div class="anatomy-panel panel-enter">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 mono-num">
          <span class="font-semibold text-fg">Step #${esc(c.stepIndex)}</span>
          <span class="text-muted">${esc(prevStr)} → <strong class="text-fg">${esc(curStr)}</strong> (${esc(deltaStr)})</span>
          <span class="text-muted">${en ? 'Uncached' : '未缓存输入'} <strong class="text-fg">${esc(inStr)}</strong></span>
          <span class="text-muted">${en ? 'Cache Read' : '缓存读取'} <strong class="${cacheDisp.isUnknown ? 'text-muted' : 'text-fg'}">${esc(cacheReadStr)}</strong> (${esc(cacheDisp.text)}${cacheDisp.badge ? ` | ${esc(cacheDisp.badge)}` : ''})</span>
          <span class="text-muted">${en ? 'Gap' : '间隔'} ${esc(gapStr)}</span>
        </div>
        ${
          showJumpToGrowth
            ? `<button type="button" class="agy-btn agy-btn-primary agy-btn-sm" data-jump-growth-step="${esc(c.stepIndex)}" data-jump-growth-uid="${esc(c.callUid)}">${esc(t('calls.jumpToGrowth'))}</button>`
            : ''
        }
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 text-muted mono-num">
        <span>${esc(timingStr)}</span>
        <span>${esc(thinkStr)}</span>
      </div>

      ${
        obs
          ? `<div class="diag-box" data-tone="${diagTone}">
              <div class="flex items-center justify-between gap-2">
                <span class="font-semibold text-fg">${esc(t('calls.diagObserved'))}</span>
                ${c.cacheDiagCode ? `<span class="agy-pill mono-num">${esc(c.cacheDiagCode)}</span>` : cacheDisp.isUnknown ? `<span class="agy-pill">${esc(t('calls.cacheUnknown'))}</span>` : ''}
              </div>
              <div class="text-fg leading-relaxed">${esc(obs)}</div>
              ${note ? `<div class="text-muted leading-relaxed"><strong>${esc(t('calls.diagNote'))}：</strong>${esc(note)}</div>` : ''}
            </div>`
          : ''
      }

      ${isTruncated ? `<div class="notice-strip" data-tone="warning"><span>${esc(t('calls.truncatedBanner'))}</span></div>` : ''}
      ${isBatchFallback ? `<div class="notice-strip" data-tone="info"><span>${esc(t('calls.batchFallbackBanner'))}</span></div>` : ''}

      ${
        breakdown.length
          ? `<div class="space-y-1.5">
              <div class="text-muted">${esc(t('calls.mixedBatchNote'))}</div>
              <div class="batch-driver-bar">
                ${breakdown
                  .map((b) => {
                    const color = getBatchKindColor(b.kind);
                    const pct = Math.max(0, Number(b.sharePct || 0));
                    return `<div style="flex:0 0 ${pct}%;background:${color};" title="${esc(b.label)} (~${pct}%)"></div>`;
                  })
                  .join('')}
              </div>
              <div class="flex flex-wrap items-center gap-2">
                ${breakdown
                  .map((b) => {
                    const color = getBatchKindColor(b.kind);
                    const cnt = b.count ? ` ×${b.count}` : '';
                    const pct = b.sharePct != null ? `~${b.sharePct}%` : '—';
                    return `<span class="agy-pill mono-num"><span class="dot-sm" style="background:${color};"></span>${esc(b.label)}${cnt} ${pct}</span>`;
                  })
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${privacyFilesHtml}
      ${bs?.prevOutputTokens != null ? `<div class="text-muted mono-num">${esc(t('calls.prevOutputNote', { val: fmtK(bs.prevOutputTokens) }))}</div>` : ''}
    </div>`;
}

export function renderDetailsView({ $, state, cur, analysis, t, renderCustomSelectHtml }) {
  const en = state.lang === 'en-US';
  document.querySelectorAll('#callsModeNav [data-cmode]').forEach((b) => {
    b.dataset.active = String(b.dataset.cmode === state.callsMode);
  });

  const midBtn = $('onlyMidTurnBtn');
  if (midBtn) {
    midBtn.classList.toggle('hidden', state.callsMode !== 'uncached');
    midBtn.dataset.on = String(state.callsOnlyMidTurn);
    const dot = $('onlyMidTurnDot');
    if (dot) dot.style.background = state.callsOnlyMidTurn ? 'var(--primary)' : 'var(--border)';
  }
  const diagBtn = $('onlyDiagBtn');
  if (diagBtn) {
    diagBtn.classList.toggle('hidden', state.callsMode === 'summary');
    diagBtn.dataset.on = String(state.callsOnlyDiag);
    const dot = $('onlyDiagDot');
    if (dot) dot.style.background = state.callsOnlyDiag ? 'var(--warning)' : 'var(--border)';
  }

  const agentHost = $('callsAgentSelectHost');
  if (agentHost) {
    agentHost.innerHTML = renderCustomSelectHtml({
      id: 'callsAgent',
      value: state.callsAgentFilter,
      compact: true,
      alignRight: true,
      options: [
        { value: 'all', label: en ? 'All Agents' : '全部 Agent' },
        { value: 'main', label: en ? 'Main Only' : '仅主会话' },
        { value: 'sub', label: en ? 'Subagents' : '仅子代理' },
      ],
    });
  }

  const reqCount = cur?.requestCount ?? analysis?.steps?.length ?? 0;
  const heroSteps = $('callsHeroSteps');
  if (heroSteps) heroSteps.textContent = `${reqCount}${en ? ' req' : ' 步'}`;
  const heroCache = $('callsHeroCache');
  if (heroCache) {
    heroCache.textContent = fmtRatioPct(cur?.weightedCacheRate);
    heroCache.className = `calls-hero-val mono-num ${
      cur?.weightedCacheRate != null && cur.weightedCacheRate >= 0.85 ? 'text-success' : 'text-fg'
    }`;
  }
  const heroCacheCov = $('callsHeroCacheCov');
  if (heroCacheCov) {
    const unk = Number(analysis?.cacheUnknownRequestCount ?? cur?.cacheUnknownRequestCount ?? 0);
    const known = Number(analysis?.cacheKnownRequestCount ?? cur?.cacheKnownRequestCount ?? 0);
    if (unk > 0) {
      heroCacheCov.textContent = t('ctx.cacheCovSub', { known, total: reqCount });
      heroCacheCov.classList.remove('hidden');
    } else {
      heroCacheCov.classList.add('hidden');
    }
  }
  const heroUncached = $('callsHeroUncached');
  if (heroUncached) heroUncached.textContent = fmtK(cur?.totalInputTokens);
  const heroTps = $('callsHeroTps');
  const avgTps = analysis?.avgTps ?? cur?.avgTps ?? null;
  if (heroTps) heroTps.textContent = avgTps != null ? `${Number(avgTps).toFixed(1)} tok/s` : '—';

  const timingInfo = getTimingDisplay(
    analysis?.timingQuality || cur?.timingQuality,
    analysis?.timedRequestCount ?? cur?.timedRequestCount,
    reqCount,
    state.lang,
    t
  );
  const timingPill = $('callsTimingQualityPill');
  const timingTip = $('callsTimingQualityTooltip');
  if (timingPill) {
    timingPill.textContent = timingInfo.label;
    timingPill.dataset.tone = timingInfo.tone;
    timingPill.title = timingInfo.tooltip;
    timingPill.setAttribute('aria-label', `${timingInfo.label} (${timingInfo.tooltip})`);
  }
  if (timingTip) timingTip.textContent = timingInfo.tooltip;

  const host = $('callsContentHost');
  if (!host) return;

  const steps = Array.isArray(analysis?.steps) ? analysis.steps : [];
  const subs = Array.isArray(analysis?.subagents) ? analysis.subagents : [];

  // Mode 4: Summary
  if (state.callsMode === 'summary') {
    const costDisp = getCostDisplay(
      analysis?.totalCostUsd ?? cur?.totalCostUsd,
      analysis?.pricingStatus || cur?.pricingStatus,
      {
        pricedSubtotalUsd: analysis?.pricedSubtotalUsd ?? cur?.pricedSubtotalUsd,
        pricedRequestCount: analysis?.pricedRequestCount ?? cur?.pricedRequestCount,
        requestCount: reqCount,
      },
      state.lang,
      t
    );
    const subReqTotal = subs.reduce((acc, s) => acc + Number(s.requestCount || 0), 0);
    const subInTotal = subs.reduce((acc, s) => acc + Number(s.totalInputTokens || 0), 0);
    const subCacheTotal = subs.reduce((acc, s) => acc + Number(s.totalCacheReadTokens || 0), 0);

    const modelMap = new Map();
    for (const s of steps) {
      const k = s.model || 'unknown';
      const g = modelMap.get(k) || { model: k, count: 0, inTok: 0, cacheTok: 0, outTok: 0 };
      g.count++;
      if (s.inputTokens != null) g.inTok += s.inputTokens;
      if (s.cacheReadTokens != null) g.cacheTok += s.cacheReadTokens;
      if (s.outputTokens != null) g.outTok += s.outputTokens;
      modelMap.set(k, g);
    }

    host.innerHTML = `
      <div class="split-2 panel-enter">
        <div class="agy-group overflow-hidden">
          <div class="px-4 py-3 border-b text-sm font-semibold">${esc(en ? 'By Agent (Isolated)' : '按主 / 子 Agent 汇总')}</div>
          <div class="divide-y text-xs">
            <div class="px-4 py-3 flex items-center justify-between gap-2">
              <div><span class="agent-badge" data-agent="main">${esc(en ? 'Main' : '主会话')}</span><span class="mono-num text-muted">${reqCount} ${en ? 'req' : '步'}</span></div>
              <div class="mono-num flex items-center gap-3">
                <span class="text-success">${esc(fmtRatioPct(cur?.weightedCacheRate))}</span>
                <span>${avgTps != null ? `${Number(avgTps).toFixed(1)} tok/s` : '—'}</span>
              </div>
            </div>
            <div class="px-4 py-3 flex items-center justify-between gap-2">
              <div><span class="agent-badge" data-agent="sub">${esc(en ? 'Sub' : '子代理')}</span><span class="mono-num text-muted">${subReqTotal} ${en ? 'req' : '步'}</span></div>
              <div class="mono-num text-muted">${esc(fmtK(subInTotal))} in / ${esc(fmtK(subCacheTotal))} cache</div>
            </div>
          </div>
        </div>

        <div class="agy-group overflow-hidden">
          <div class="px-4 py-3 border-b text-sm font-semibold">${esc(en ? 'By Pricing & Quality' : '费用与计时口径')}</div>
          <div class="divide-y text-xs">
            <div class="px-4 py-3 flex items-center justify-between gap-2">
              <span class="text-muted">${esc(t('ctx.kpiCost'))}</span>
              <span class="mono-num font-semibold ${costDisp.muted ? 'text-muted' : 'text-fg'}">${esc(costDisp.main)}</span>
            </div>
            <div class="px-4 py-3 flex items-center justify-between gap-2">
              <span class="text-muted">${esc(en ? 'Timing Source' : '计时来源')}</span>
              <span class="agy-pill mono-num">${esc(timingInfo.label)}</span>
            </div>
            <div class="px-4 py-3 flex items-center justify-between gap-2">
              <span class="text-muted">${esc(en ? 'Cache Field Coverage' : '缓存字段覆盖')}</span>
              <span class="mono-num text-fg">${esc(t('ctx.cacheCovSub', { known: analysis?.cacheKnownRequestCount ?? cur?.cacheKnownRequestCount ?? 0, total: reqCount }))}</span>
            </div>
          </div>
        </div>
      </div>

      ${
        modelMap.size > 0
          ? `<div class="agy-group overflow-hidden panel-enter mt-2">
              <div class="px-4 py-3 border-b text-sm font-semibold">${esc(en ? 'By Model' : '按模型分布')}</div>
              <div class="divide-y text-xs">
                ${[...modelMap.values()]
                  .sort((a, b) => b.count - a.count)
                  .map(
                    (m) => `
                  <div class="px-4 py-2.5 flex items-center justify-between gap-2">
                    <span class="mono-num font-medium text-fg truncate">${esc(m.model)}</span>
                    <span class="mono-num text-muted shrink-0">${m.count} ${en ? 'req' : '步'} | ${esc(fmtK(m.inTok))} in | ${esc(fmtK(m.cacheTok))} cache | ${esc(fmtK(m.outTok))} out</span>
                  </div>`
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }`;
    return;
  }

  // Handle sub-agent filter honestly (backend analysis.steps is main session; subagents are isolated aggregates)
  if (state.callsAgentFilter === 'sub') {
    host.innerHTML = subs.length
      ? `<div class="agy-group overflow-hidden panel-enter">
          <div class="px-4 py-3 border-b text-xs text-muted">${esc(t('ctx.subagentNote'))}</div>
          <div class="divide-y text-xs">
            ${subs
              .map(
                (sb) => `
              <div class="px-4 py-3 flex items-center justify-between gap-2">
                <span class="inline-flex items-center gap-2 min-w-0">
                  <span class="agent-badge" data-agent="sub">${esc(en ? 'Sub' : '子')}</span>
                  <span class="font-medium text-fg truncate">${esc(sb.agentTag || sb.conversationId.slice(0, 12))}</span>
                </span>
                <span class="mono-num text-muted shrink-0">${sb.requestCount || 0} ${en ? 'req' : '步'} | ${esc(fmtK(sb.totalInputTokens))} in | ${esc(fmtK(sb.totalCacheReadTokens))} cache | ${en ? 'Peak' : '峰值'} ${esc(fmtK(sb.peakContextTokens))}</span>
              </div>`
              )
              .join('')}
          </div>
        </div>`
      : `<div class="agy-group p-5 text-center text-xs text-muted">${esc(t('calls.empty'))}</div>`;
    return;
  }

  const filterDiag = (list) =>
    state.callsOnlyDiag
      ? list.filter(
          (c) =>
            c.isZeroHit ||
            (Boolean(c.cacheDiagCode) && c.cacheDiagCode !== 'first_request' && c.cacheDiagCode !== 'insufficient_data')
        )
      : list;

  // Mode 2: Growth Top
  if (state.callsMode === 'growth') {
    const base = Array.isArray(analysis?.growthTop) ? analysis.growthTop : [];
    const list = filterDiag(base);
    if (!list.length) {
      host.innerHTML = `<div class="agy-group p-5 text-center text-xs text-muted">${esc(t('calls.empty'))}</div>`;
      return;
    }
    host.innerHTML = `
      <div class="agy-group overflow-hidden panel-enter">
        <div class="rank-list divide-y">
          ${list
            .map((c) => {
              const expanded = state.expandedCallUid === c.callUid;
              const hl = state.highlightStepIndex === c.stepIndex ? 'jump-highlight-pulse' : '';
              const sign = c.deltaContextTokens > 0 ? 'pos' : c.deltaContextTokens < 0 ? 'neg' : '';
              const driver = c.batchPrimaryDriver || (en ? 'Normal turn' : '常规推进');
              return `
                <div class="rank-row ${hl}" data-call-uid="${esc(c.callUid)}" data-step-idx="${esc(c.stepIndex)}" data-expanded="${expanded}">
                  <div class="rank-row-top">
                    <div class="rank-row-left">
                      <span class="mono-num font-semibold text-fg">#${esc(c.stepIndex)}</span>
                      <span class="delta-pill mono-num" data-sign="${sign}">${esc(fmtDelta(c.deltaContextTokens))}</span>
                      <span class="text-xs text-fg truncate">${esc(driver)}</span>
                    </div>
                    <div class="rank-row-right mono-num text-xs">
                      <span class="text-muted">${esc(fmtK(c.contextTokens))}</span>
                      <span class="text-muted">${esc(fmtElapsedMs(c.gapMsFromPrev, '—'))}</span>
                    </div>
                  </div>
                </div>
                ${expanded ? buildStepAnatomyHtml(c, state.lang, t) : ''}`;
            })
            .join('')}
        </div>
        <div class="px-4 py-2 border-t text-xs text-muted">${esc(t('calls.footerHint'))}</div>
      </div>`;
    return;
  }

  // Mode 3: Uncached Input Top
  if (state.callsMode === 'uncached') {
    let base = steps.filter((c) => (!state.callsOnlyMidTurn || !c.isFirstRequest) && c.inputTokens != null && c.inputTokens > 0);
    base.sort((a, b) => (b.inputTokens || 0) - (a.inputTokens || 0));
    base = base.slice(0, 30);
    const list = filterDiag(base);
    if (!list.length) {
      host.innerHTML = `<div class="agy-group p-5 text-center text-xs text-muted">${esc(t('calls.empty'))}</div>`;
      return;
    }
    host.innerHTML = `
      <div class="agy-group overflow-hidden panel-enter">
        <div class="rank-list divide-y">
          ${list
            .map((c) => {
              const expanded = state.expandedCallUid === c.callUid;
              const cacheDisp = getCacheStepDisplay(c, t);
              const badgeHtml = cacheDisp.badge
                ? `<span class="agy-pill" data-tone="${cacheDisp.pillTone}">${esc(cacheDisp.badge)}</span>`
                : cacheDisp.isUnknown
                  ? `<span class="agy-pill">${esc(t('calls.cacheUnknown'))}</span>`
                  : '';
              return `
                <div class="rank-row" data-call-uid="${esc(c.callUid)}" data-step-idx="${esc(c.stepIndex)}" data-expanded="${expanded}">
                  <div class="rank-row-top">
                    <div class="rank-row-left">
                      <span class="mono-num font-semibold text-fg">#${esc(c.stepIndex)}</span>
                      <span class="delta-pill mono-num" data-sign="${c.isZeroHit ? 'warn' : ''}">${esc(fmtK(c.inputTokens))} in</span>
                      ${badgeHtml}
                      <span class="text-xs text-muted truncate">${esc(c.model || '—')}</span>
                    </div>
                    <div class="rank-row-right mono-num text-xs">
                      <span class="${cacheDisp.toneClass}">${esc(cacheDisp.text)}</span>
                      <span class="text-muted">${esc(fmtElapsedMs(c.gapMsFromPrev, '—'))}</span>
                    </div>
                  </div>
                </div>
                ${expanded ? buildStepAnatomyHtml(c, state.lang, t, { showJumpToGrowth: true }) : ''}`;
            })
            .join('')}
        </div>
        <div class="px-4 py-2 border-t text-xs text-muted">${esc(t('calls.footerHint'))}</div>
      </div>`;
    return;
  }

  // Mode 1: Timeline Table
  const list = filterDiag(steps.slice());
  if (!list.length) {
    host.innerHTML = `<div class="agy-group p-5 text-center text-xs text-muted">${esc(t('calls.empty'))}</div>`;
    return;
  }

  host.innerHTML = `
    <div class="agy-group overflow-hidden panel-enter">
      <div class="overflow-x-auto">
        <table class="calls-table calls-table-r2">
          <thead>
            <tr>
              <th>${esc(t('calls.colStep'))}</th>
              <th>${esc(t('calls.colModel'))}</th>
              <th class="text-right">${esc(t('calls.colDelta'))}</th>
              <th class="text-right">${esc(t('calls.colUncached'))}</th>
              <th class="text-right">${esc(t('calls.colTps'))}</th>
              <th class="text-right">${esc(t('calls.colCache'))}</th>
              <th class="text-right">${esc(t('calls.colCost'))}</th>
            </tr>
          </thead>
          <tbody>
            ${list
              .map((c) => {
                const expanded = state.expandedCallUid === c.callUid;
                const hl = state.highlightStepIndex === c.stepIndex ? 'jump-highlight-pulse' : '';
                const cacheDisp = getCacheStepDisplay(c, t);
                const costDisp = getCostDisplay(c.estimatedCostUsd, c.pricingStatus, {}, state.lang, t);
                const tpsTxt = c.effectiveTps != null ? `${Number(c.effectiveTps).toFixed(1)}` : '—';
                const durTxt = c.durationMs != null ? `${(Number(c.durationMs) / 1000).toFixed(1)}s` : '—';
                const deltaLbl = en ? 'Delta' : '增长';
                const inLbl = en ? 'In' : '未缓存';
                return `
                  <tr class="call-row ${hl}" data-call-uid="${esc(c.callUid)}" data-step-idx="${esc(c.stepIndex)}" data-expanded="${expanded}">
                    <td class="calls-col-step mono-num font-medium whitespace-nowrap">#${esc(c.stepIndex)}</td>
                    <td class="calls-col-model calls-model-cell truncate" title="${esc(c.model || '')}">${esc(c.model || '—')}</td>
                    <td class="calls-col-delta text-right mono-num whitespace-nowrap"><span class="calls-col-label">${esc(deltaLbl)}</span>${esc(fmtDelta(c.deltaContextTokens))}</td>
                    <td class="calls-col-uncached text-right mono-num whitespace-nowrap"><span class="calls-col-label">${esc(inLbl)}</span>${esc(fmtK(c.inputTokens))}</td>
                    <td class="calls-col-tps text-right mono-num whitespace-nowrap text-muted">${esc(tpsTxt)} / ${esc(durTxt)}</td>
                    <td class="calls-col-cache text-right mono-num whitespace-nowrap ${cacheDisp.toneClass}">${esc(cacheDisp.text)}${cacheDisp.badge ? ` <span class="agy-pill" data-tone="${cacheDisp.pillTone}">${esc(cacheDisp.badge)}</span>` : ''}</td>
                    <td class="calls-col-cost text-right mono-num whitespace-nowrap ${costDisp.muted ? 'text-muted' : 'text-fg'}">${esc(costDisp.short)}</td>
                  </tr>
                  ${expanded ? `<tr class="call-anatomy-row"><td colspan="7" style="padding:0;">${buildStepAnatomyHtml(c, state.lang, t, { showJumpToGrowth: true })}</td></tr>` : ''}`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
      <div class="px-4 py-2 border-t text-xs text-muted">${esc(t('calls.footerHint'))}</div>
    </div>`;
}
