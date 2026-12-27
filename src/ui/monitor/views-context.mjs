/*
 * Tab 1: Context View Renderer (Strictly bound to real R1-A.3 snapshot data).
 */
import {
  esc,
  fmtK,
  fmtPct,
  fmtRatioPct,
  fmtSecCompact,
  getCostDisplay,
  getTimingDisplay,
} from './format.mjs';

function renderStepStatusIcon(status) {
  if (status === 'done') {
    return '<svg class="step-ico step-ico-done" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M5.4 8.2l1.8 1.8 3.5-3.8"/></svg>';
  }
  if (status === 'active' || status === 'in_progress') {
    return '<svg class="step-ico step-ico-active" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="4" width="2.4" height="8" rx="0.8"/><rect x="9.1" y="4" width="2.4" height="8" rx="0.8"/></svg>';
  }
  return '<svg class="step-ico step-ico-pending" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/></svg>';
}

export function renderContextView({
  $,
  state,
  cur,
  handoff,
  analysis,
  t,
  renderCustomSelectHtml,
}) {
  const emptyState = $('ctxEmptyState');
  const heroCard = $('ctxHeroCard');
  const obsStrip = $('ctxObsStrip');
  const lowerGrid = $('ctxLowerGrid');
  const stepsCard = $('ctxStepsCard');
  const noTaskRow = $('ctxNoTaskRow');

  if (!cur) {
    emptyState?.classList.remove('hidden');
    heroCard?.classList.add('hidden');
    obsStrip?.classList.add('hidden');
    lowerGrid?.classList.add('hidden');
    stepsCard?.classList.add('hidden');
    noTaskRow?.classList.add('hidden');
    return;
  }

  emptyState?.classList.add('hidden');
  heroCard?.classList.remove('hidden');
  obsStrip?.classList.remove('hidden');
  lowerGrid?.classList.remove('hidden');

  const en = state.lang === 'en-US';
  const thresholds = handoff?.thresholds || { softPct: 72, hardPct: 84, emergencyPct: 91, maxHops: 4 };
  const warnPct = Number(state.prefs.contextWarningPct ?? 75);

  // Task progress card (per-session collapse memory + 4-step cap prioritizing active step)
  const tracker = cur.stepsTracker;
  const items = tracker && Array.isArray(tracker.items) ? tracker.items : [];
  const hasSteps = items.length > 0;
  stepsCard?.classList.toggle('hidden', !hasSteps);
  noTaskRow?.classList.toggle('hidden', hasSteps);

  if (hasSteps) {
    const done = tracker.completed != null ? tracker.completed : items.filter((i) => i.status === 'done').length;
    const total = tracker.total || items.length;
    const isCollapsed = Boolean(state.stepsCollapsedBySession[cur.conversationId]);
    const showAll = Boolean(state.stepsShowAllBySession[cur.conversationId]);

    const toggle = $('ctxStepsToggle');
    const body = $('ctxStepsBody');
    if (toggle) {
      toggle.dataset.open = String(!isCollapsed);
      toggle.setAttribute('aria-expanded', String(!isCollapsed));
    }
    body?.classList.toggle('hidden', isCollapsed);

    const sum = $('ctxStepsSummary');
    if (sum) sum.textContent = `${done}/${total} steps`;
    const elp = $('ctxStepsElapsed');
    const elpTxt = fmtSecCompact(tracker.elapsedSec);
    if (elp) {
      elp.textContent = elpTxt;
      elp.classList.toggle('hidden', !elpTxt);
    }
    const arc = $('ctxStepsRingArc');
    if (arc) {
      const circ = 50.27;
      arc.style.strokeDashoffset = (circ * (1 - done / Math.max(1, total))).toFixed(2);
      arc.dataset.complete = String(done >= total);
    }
    const focusEl = $('ctxStepsFocus');
    if (focusEl) {
      focusEl.textContent = tracker.focusText || '';
      focusEl.classList.toggle('hidden', !tracker.focusText || done >= total);
    }

    const MAX_VISIBLE = 4;
    let visibleItems = items;
    if (!showAll && items.length > MAX_VISIBLE) {
      const activeIdx = items.findIndex((x) => x.status === 'active' || x.status === 'in_progress');
      if (activeIdx >= 0) {
        const start = Math.max(0, Math.min(items.length - MAX_VISIBLE, activeIdx - 2));
        visibleItems = items.slice(start, start + MAX_VISIBLE);
      } else {
        visibleItems = items.slice(0, MAX_VISIBLE);
      }
    }
    const ul = $('ctxStepsList');
    if (ul) {
      ul.classList.toggle('steps-list-capped', !showAll && items.length > MAX_VISIBLE);
      const listSig = visibleItems.map((st) => `${st.status}:${st.title}`).join('\u001f');
      if (ul.dataset.sig !== listSig) {
        ul.dataset.sig = listSig;
        ul.innerHTML = visibleItems
          .map((st) => `<li class="step-row" data-status="${esc(st.status)}">${renderStepStatusIcon(st.status)}<span>${esc(st.title)}</span></li>`)
          .join('');
      }
    }
    const showAllBtn = $('ctxStepsShowAllBtn');
    if (showAllBtn) {
      if (items.length > MAX_VISIBLE) {
        showAllBtn.classList.remove('hidden');
        showAllBtn.dataset.expanded = String(showAll);
        showAllBtn.setAttribute('aria-expanded', String(showAll));
        const btnLabel = showAll
          ? en
            ? 'Show fewer steps'
            : '收起部分步骤'
          : en
            ? `Show all ${items.length} steps`
            : `展开全部 ${items.length} 步`;
        showAllBtn.innerHTML = `<span>${esc(btnLabel)}</span><svg class="steps-expand-chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>`;
      } else {
        showAllBtn.classList.add('hidden');
      }
    }
  }

  // Hero numbers
  const limit = Number(cur.limitTokens || 0);
  const used = cur.usedTokens != null ? Number(cur.usedTokens) : null;
  const free = used != null && limit > 0 ? Math.max(0, limit - used) : null;
  const pct = cur.usedPct != null ? Number(cur.usedPct) : used != null && limit > 0 ? (used / limit) * 100 : null;

  const pctEl = $('ctxPctBig');
  if (pctEl) {
    pctEl.textContent = pct != null ? fmtPct(pct, 1) : '—';
    pctEl.style.color =
      pct == null
        ? 'var(--muted-foreground)'
        : pct >= thresholds.emergencyPct
          ? 'var(--error)'
          : pct >= warnPct
            ? 'var(--warning)'
            : 'var(--foreground)';
  }
  const ratioEl = $('ctxRatioLabel');
  if (ratioEl) ratioEl.textContent = `${fmtK(used)} / ${fmtK(limit || null)}`;

  const hopBadge = $('ctxRelayHopBadge');
  if (hopBadge) {
    if (handoff && handoff.hop != null) {
      hopBadge.textContent = `Hop ${handoff.hop}/${handoff.maxHops ?? thresholds.maxHops ?? '—'}`;
      hopBadge.classList.remove('hidden');
    } else {
      hopBadge.classList.add('hidden');
    }
  }

  const timingInfo = getTimingDisplay(cur.timingQuality, cur.timedRequestCount, cur.requestCount, state.lang, t);
  const timingBadge = $('ctxTimingBadge');
  const timingTip = $('ctxTimingTooltip');
  if (timingBadge) {
    timingBadge.textContent = timingInfo.label;
    timingBadge.dataset.tone = timingInfo.tone;
    timingBadge.title = timingInfo.tooltip;
    timingBadge.setAttribute('aria-label', `${timingInfo.label} (${timingInfo.tooltip})`);
  }
  if (timingTip) timingTip.textContent = timingInfo.tooltip;

  // Threshold ticks (auto-hidden when neither built-in nor external auto-relay is active)
  const isRelayActive =
    handoff?.relayActive !== undefined ? Boolean(handoff.relayActive) : Boolean(handoff?.configFound);
  const showRelayTicks = Boolean(isRelayActive || handoff?.chain || handoff?.hop != null);
  const setTick = (tickId, lblId, val) => {
    const tickEl = $(tickId);
    const lblEl = $(lblId);
    if (tickEl) {
      tickEl.classList.toggle('hidden', !showRelayTicks);
      tickEl.style.left = `${Math.max(0, Math.min(100, Number(val) || 0))}%`;
    }
    if (lblEl) lblEl.textContent = `${Math.round(Number(val) || 0)}%`;
  };
  setTick('ctxRelaySoftTick', 'ctxRelaySoftLbl', thresholds.softPct);
  setTick('ctxRelayHardTick', 'ctxRelayHardLbl', thresholds.hardPct);
  setTick('ctxRelayEmergTick', 'ctxRelayEmergLbl', thresholds.emergencyPct);
  const relayLegendWrap = $('ctxRelayLegendWrap');
  if (relayLegendWrap) relayLegendWrap.classList.toggle('hidden', !showRelayTicks);
  const legendVals = $('ctxRelayTicksLegendVals');
  if (legendVals) legendVals.textContent = `${thresholds.softPct} / ${thresholds.hardPct} / ${thresholds.emergencyPct}%`;

  const threshLine = $('ctxThresholdLine');
  const threshLbl = $('ctxThresholdLabel');
  if (threshLine) threshLine.style.left = `${warnPct}%`;
  if (threshLbl) threshLbl.textContent = `${en ? 'Alert ' : '预警 '}${warnPct}%`;
  const alertLegend = $('ctxAlertLegendVal');
  if (alertLegend) alertLegend.textContent = `${warnPct}%`;

  // Measured composition ONLY (Phase 1 honest degradation: NO fabricated residual or static estimate)
  const compMeasured = cur.composition?.measured || null;
  const segments = [];
  if (compMeasured && compMeasured.totalContextTokens != null) {
    if (compMeasured.cacheReadTokens != null && compMeasured.cacheReadTokens > 0) {
      segments.push({
        id: 'measured_cache',
        label: en ? 'Cache Read (Measured)' : '缓存读取（实测）',
        tokens: Number(compMeasured.cacheReadTokens),
        color: 'var(--chart-3)',
        source: 'measured',
      });
    }
    if (compMeasured.inputTokens != null && compMeasured.inputTokens > 0) {
      segments.push({
        id: 'measured_input',
        label: en ? 'Uncached Input (Measured)' : '未缓存输入（实测）',
        tokens: Number(compMeasured.inputTokens),
        color: 'var(--chart-1)',
        source: 'measured',
      });
    }
    if (segments.length === 0 && compMeasured.totalContextTokens > 0) {
      segments.push({
        id: 'measured_total',
        label: en ? 'Measured Context Total' : '实测已用上下文总量',
        tokens: Number(compMeasured.totalContextTokens),
        color: 'var(--chart-1)',
        source: 'measured',
      });
    }
  } else if (used != null && used > 0) {
    segments.push({
      id: 'measured_total',
      label: en ? 'Measured Context Total' : '实测已用上下文总量',
      tokens: used,
      color: 'var(--chart-1)',
      source: 'measured',
    });
  }

  const segBar = $('ctxSegBar');
  const barDenom = Math.max(limit, used || 0, 1);
  if (segBar) {
    segBar.innerHTML = segments
      .map((b) => {
        const w = b.tokens > 0 ? Math.max(1.2, (b.tokens / barDenom) * 100) : 0;
        return `<div class="ctx-seg" data-seg-id="${esc(b.id)}" style="flex:0 0 ${w.toFixed(2)}%;background:${b.color};" title="${esc(b.label)}: ${esc(fmtK(b.tokens))}"></div>`;
      })
      .join('');
  }

  // 4-Column KPIs
  const kpiCache = $('kpiCache');
  if (kpiCache) {
    kpiCache.textContent = fmtRatioPct(cur.weightedCacheRate);
    kpiCache.className = `text-base font-semibold mono-num ${
      cur.weightedCacheRate != null && cur.weightedCacheRate >= 0.85 ? 'text-success' : 'text-fg'
    }`;
  }
  const kpiCacheSub = $('kpiCacheSub');
  if (kpiCacheSub) {
    const zeroTxt = t('ctx.midZeroSub', { n: cur.midZeroHitCount || 0 });
    const unkCnt = Number(cur.cacheUnknownRequestCount || 0);
    if (unkCnt > 0) {
      const covTxt = t('ctx.cacheCovSub', { known: cur.cacheKnownRequestCount || 0, total: cur.requestCount || 0 });
      kpiCacheSub.textContent = zeroTxt;
      kpiCacheSub.title = `${zeroTxt} | ${covTxt}`;
    } else {
      kpiCacheSub.textContent = zeroTxt;
      kpiCacheSub.title = '';
    }
  }

  const kpiTps = $('kpiTps');
  if (kpiTps) kpiTps.textContent = cur.avgTps != null ? `${Number(cur.avgTps).toFixed(1)} tok/s` : '—';
  const kpiTpsSubHost = $('kpiTpsSubHost');
  if (kpiTpsSubHost) {
    if (cur.latestTtftMs != null) {
      const latestStr = cur.latestTps != null ? Number(cur.latestTps).toFixed(1) : '—';
      kpiTpsSubHost.innerHTML = `<span class="mono-num">TTFT ${(Number(cur.latestTtftMs) / 1000).toFixed(2)}s</span>`;
      kpiTpsSubHost.title = en
        ? `Latest: ${latestStr} tok/s | Avg: ${cur.avgTps != null ? Number(cur.avgTps).toFixed(1) : '—'} tok/s | ${timingInfo.tooltip}`
        : `最近请求: ${latestStr} tok/s | 会话均速: ${cur.avgTps != null ? Number(cur.avgTps).toFixed(1) : '—'} tok/s | ${timingInfo.tooltip}`;
    } else {
      kpiTpsSubHost.innerHTML = `<span class="tech-tip-wrap" data-align="right"><button type="button" id="kpiTimingFallbackBtn" class="tech-status-inline" title="${esc(timingInfo.tooltip)}" aria-describedby="kpiTimingTooltip">${esc(timingInfo.label)}</button><span id="kpiTimingTooltip" class="tech-tip-popover mono-num" role="tooltip">${esc(timingInfo.tooltip)}</span></span>`;
    }
  }

  const kpiFree = $('kpiFree');
  if (kpiFree) kpiFree.textContent = fmtK(free);
  const kpiFreeSub = $('kpiFreeSub');
  if (kpiFreeSub) kpiFreeSub.textContent = t('ctx.uncachedSub', { val: fmtK(cur.totalInputTokens) });

  const costInfo = getCostDisplay(
    cur.totalCostUsd,
    cur.pricingStatus,
    {
      useCurrency: true,
      currency: state.statsCurrency,
      cnyPerUsd: state.prefs?.cnyPerUsd,
      pricedSubtotalUsd: cur.pricedSubtotalUsd,
      pricedRequestCount: cur.pricedRequestCount,
      requestCount: cur.requestCount,
    },
    state.lang,
    t
  );
  const kpiCost = $('kpiCost');
  const kpiCostSub = $('kpiCostSub');
  if (kpiCost) {
    kpiCost.textContent = costInfo.main;
    kpiCost.className = `text-base font-semibold ${
      costInfo.muted ? 'text-muted' : costInfo.tone === 'success' ? 'mono-num text-success' : 'mono-num text-fg'
    }`;
  }
  if (kpiCostSub) kpiCostSub.textContent = costInfo.sub;

  // Model window simulator
  const simHost = $('ctxModelSimSelectHost');
  if (simHost) {
    simHost.innerHTML = renderCustomSelectHtml({
      id: 'modelSim',
      value: state.modelSimLimit,
      compact: true,
      options: [
        { value: '', label: t('ctx.modelSimNone') },
        { value: '200000', label: '200K (Claude)' },
        { value: '256000', label: '256K' },
        { value: '512000', label: '512K (Helium / Neon)' },
        { value: '1000000', label: '1M (Gemini Pro)' },
      ],
    });
  }
  const simRes = $('ctxModelSimResult');
  if (simRes) {
    const target = Number(state.modelSimLimit) || 0;
    if (!target || used == null) {
      simRes.textContent = t('ctx.modelSimHint');
      simRes.style.color = 'var(--muted-foreground)';
    } else {
      const sp = (used / target) * 100;
      simRes.textContent =
        sp >= 100
          ? t('ctx.modelSimOverflow', { pct: sp.toFixed(1), over: fmtK(used - target) })
          : t('ctx.modelSimResult', { pct: sp.toFixed(1), free: fmtK(Math.max(0, target - used)) });
      simRes.style.color = sp >= 95 ? 'var(--error)' : sp >= warnPct ? 'var(--warning)' : 'var(--success)';
    }
  }

  // Latest observation summary built from real latest alert / latest step
  const attrEl = $('ctxAttribution');
  if (attrEl) {
    let summary = '';
    if (Array.isArray(cur.alerts) && cur.alerts.length > 0) {
      summary = cur.alerts[0].title;
    } else if (analysis?.steps?.length) {
      const lastStep = analysis.steps[analysis.steps.length - 1];
      if (lastStep.batchPrimaryDriver) {
        summary = `Step #${lastStep.stepIndex}: ${lastStep.batchPrimaryDriver}`;
      } else if (lastStep.cacheDiagObserved) {
        summary = `Step #${lastStep.stepIndex}: ${lastStep.cacheDiagObserved}`;
      } else {
        summary = en
          ? `Latest step #${lastStep.stepIndex} | Cache ${fmtRatioPct(lastStep.cacheHitRate)}`
          : `最新步骤 #${lastStep.stepIndex} | 缓存 ${fmtRatioPct(lastStep.cacheHitRate)}`;
      }
    } else {
      summary = en
        ? `${cur.requestCount || 0} requests indexed | Weighted cache ${fmtRatioPct(cur.weightedCacheRate)}`
        : `已索引 ${cur.requestCount || 0} 步 | 加权缓存 ${fmtRatioPct(cur.weightedCacheRate)}`;
    }
    attrEl.textContent = summary;
  }

  // Breakdown card (measured only)
  const bdHost = $('ctxBreakdownList');
  if (bdHost) {
    const measuredLabel = en ? 'Measured' : '实测';
    const rowsHtml = segments.length
      ? segments
          .map((b) => {
            const bp = limit > 0 ? ((b.tokens / limit) * 100).toFixed(1) : '—';
            return `
              <div class="ctx-row flex items-center justify-between gap-2 text-xs" data-seg-id="${esc(b.id)}">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="dot-md" style="background:${b.color};"></span>
                  <span class="font-medium text-fg truncate">${esc(b.label)}</span>
                  <span class="agy-pill" data-tone="primary">${esc(measuredLabel)}</span>
                </div>
                <div class="flex items-center gap-3 shrink-0 mono-num">
                  <span class="text-muted">${esc(fmtK(b.tokens))}</span>
                  <span style="width:44px;" class="text-right font-semibold">${bp === '—' ? '—' : `${bp}%`}</span>
                </div>
              </div>`;
          })
          .join('')
      : `<div class="py-2 text-xs text-muted">${esc(en ? 'No measured context tokens yet.' : '暂无实测上下文用量数据。')}</div>`;

    const freePct = pct != null ? `${Math.max(0, 100 - pct).toFixed(1)}%` : '—';
    bdHost.innerHTML =
      rowsHtml +
      `<div class="flex items-center justify-between gap-2 text-xs pt-2 mt-1 border-t">
        <div class="flex items-center gap-2">
          <span class="dot-md" style="border:1px solid var(--border);background:var(--background);"></span>
          <span class="text-muted">${esc(t('ctx.freeSpace'))}</span>
        </div>
        <div class="flex items-center gap-3 mono-num text-muted">
          <span>${esc(fmtK(free))}</span>
          <span style="width:44px;" class="text-right">${freePct}</span>
        </div>
      </div>`;
  }

  // Subagents card (isolated; never mixed into main deltas)
  const subs = Array.isArray(analysis?.subagents) ? analysis.subagents : [];
  const subCard = $('subagentsCard');
  const rightCol = $('ctxRightCol');
  const hasRight = subs.length > 0;
  subCard?.classList.toggle('hidden', !hasRight);
  rightCol?.classList.toggle('hidden', !hasRight);
  if (lowerGrid) lowerGrid.style.gridTemplateColumns = hasRight ? '' : 'minmax(0, 1fr)';

  if (hasRight) {
    const subCnt = $('subagentsCountPill');
    if (subCnt) subCnt.textContent = String(subs.length);
    const subList = $('subagentsList');
    if (subList) {
      subList.innerHTML = subs
        .map(
          (sb) => `
          <div class="agy-subtle px-3 py-2 flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0">
              <div class="font-medium text-fg truncate">${esc(sb.agentTag || sb.conversationId.slice(0, 12))}</div>
              <div class="text-muted mono-num">${sb.requestCount || 0} ${en ? 'calls' : '次请求'} / ${en ? 'Peak' : '峰值'} ${esc(fmtK(sb.peakContextTokens))}</div>
            </div>
            <div class="text-right mono-num shrink-0">
              <div class="text-fg">${esc(fmtK(sb.totalInputTokens))} in</div>
              <div class="text-muted">${esc(fmtK(sb.totalCacheReadTokens))} cache</div>
            </div>
          </div>`
        )
        .join('');
    }
  }
}
