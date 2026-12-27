/*
 * Single-source-of-truth null-safe formatters & tri-state / 4-state display helpers.
 * Units contract:
 *  - cacheHitRate / weightedCacheRate: 0-1 ratio or null -> fmtRatioPct()
 *  - usedPct / contextWarningPct / sharePct: 0-100 pct or null -> fmtPct()
 *  - elapsedMs / gapMsFromPrev / durationMs / ttftMs / decodeMs: ms or null -> fmtElapsedMs()
 *  - estimatedCostUsd / totalCostUsd / pricedSubtotalUsd: USD float or null -> getCostDisplay()
 */

export const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export function icon(name, size = 14, cls = '') {
  const sym = String(name).startsWith('ico-') ? name : `ico-${name}`;
  return `<svg width="${size}" height="${size}" class="agy-ico ${cls}" aria-hidden="true"><use href="#${sym}"/></svg>`;
}

let _tokenNumberFormat = 'en';
let _cnyPerUsd = 7.2;

export function setTokenNumberFormat(mode) {
  _tokenNumberFormat = mode === 'zh' ? 'zh' : 'en';
  return _tokenNumberFormat;
}

export function getTokenNumberFormat() {
  return _tokenNumberFormat;
}

export function setCnyPerUsd(rate) {
  const n = Number(rate);
  if (Number.isFinite(n) && n > 0 && n < 100) {
    _cnyPerUsd = Number(n.toFixed(4));
  }
  return _cnyPerUsd;
}

export function getCnyPerUsd() {
  return _cnyPerUsd;
}

export function fmtCurrency(usdVal, { currency = 'USD', cnyPerUsd = null, decimals = 3 } = {}) {
  if (usdVal == null || !Number.isFinite(Number(usdVal))) return '—';
  const cny = currency === 'CNY';
  const fx = cny ? (Number(cnyPerUsd) > 0 ? Number(cnyPerUsd) : _cnyPerUsd) : 1;
  const sym = cny ? '¥' : '$';
  const val = Number(usdVal) * fx;
  const minUnit = Math.pow(10, -decimals);
  if (val > 0 && val < minUnit) return `< ${sym}${minUnit.toFixed(decimals)}`;
  return `${sym}${val.toFixed(decimals)}`;
}

export function fmtK(n, modeOverride = null) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const abs = Math.abs(v);
  const mode = modeOverride === 'zh' || modeOverride === 'en' ? modeOverride : _tokenNumberFormat;
  if (mode === 'zh') {
    if (abs >= 1e8) return `${(v / 1e8).toFixed(2)}亿`;
    if (abs >= 1e4) return `${(v / 1e4).toFixed(abs >= 1e5 ? 1 : 2)}万`;
    return Math.round(v).toLocaleString();
  }
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

export function fmtInt(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return Number(n).toLocaleString();
}

export function fmtDelta(n, modeOverride = null) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const abs = Math.abs(v);
  const sign = v > 0 ? '+' : '';
  const mode = modeOverride === 'zh' || modeOverride === 'en' ? modeOverride : _tokenNumberFormat;
  if (mode === 'zh') {
    if (abs >= 1e8) return `${sign}${(v / 1e8).toFixed(2)}亿`;
    if (abs >= 1e4) return `${sign}${(v / 1e4).toFixed(abs >= 1e5 ? 1 : 2)}万`;
    return `${sign}${Math.round(v)}`;
  }
  if (abs >= 1e9) return `${sign}${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}${(v / 1e3).toFixed(1)}K`;
  return `${sign}${Math.round(v)}`;
}

export function fmtRatioPct(ratio) {
  if (ratio == null || !Number.isFinite(Number(ratio))) return '—';
  return `${(Number(ratio) * 100).toFixed(1)}%`;
}

export function fmtPct(pct, decimals = 1) {
  if (pct == null || !Number.isFinite(Number(pct))) return '—';
  return `${Number(pct).toFixed(decimals)}%`;
}

export function fmtElapsedMs(ms, emptyFallback = '—') {
  if (ms == null || !Number.isFinite(Number(ms))) return emptyFallback;
  const s = Math.max(0, Math.floor(Number(ms) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function fmtSecCompact(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '';
  const s = Math.max(0, Math.floor(Number(sec)));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function formatShortModel(model) {
  const m = String(model || '').trim();
  if (!m) return '';
  if (m.length <= 18) return m;
  return m
    .replace(/^gemini-/, 'gem-')
    .replace(/-preview-\d+/g, '')
    .replace(/-extended-context/g, '-ext')
    .slice(0, 20);
}

export function normalizeMiniBarModules(mods) {
  const allowed = new Set(['context', 'cache', 'elapsed', 'tps', 'model']);
  const def = ['context', 'cache', 'elapsed', 'tps', 'model'];
  if (!Array.isArray(mods)) return def.slice();
  const out = [];
  for (const raw of mods) {
    const mapped = raw === 'kv' ? 'elapsed' : String(raw || '').trim();
    if (allowed.has(mapped) && !out.includes(mapped)) out.push(mapped);
  }
  return out.length > 0 ? out : def.slice();
}

export function getTimingDisplay(code, timedCount, totalCount, lang, t) {
  const raw = code || 'transcript_fallback';
  const labelKey = `timing.${raw}`;
  const looked = t(labelKey);
  const label = looked !== labelKey ? looked : raw;
  const cov =
    timedCount != null && totalCount != null
      ? lang === 'en-US'
        ? ` | ${timedCount}/${totalCount} timed`
        : ` | ${timedCount}/${totalCount} 步有实测耗时`
      : '';
  return {
    label,
    raw,
    tooltip: `${raw}${cov}`,
    tone: raw === 'transcript_fallback' || raw === 'estimated' || raw === 'db_unavailable' ? 'warning' : 'neutral',
  };
}

export function getCacheStepDisplay(step, t) {
  const inTok = step?.inputTokens;
  const cacheTok = step?.cacheReadTokens;
  const rate = step?.cacheHitRate;

  if (cacheTok == null && rate == null) {
    if (inTok == null || inTok <= 0) {
      return { text: '—', badge: '', toneClass: 'text-muted', pillTone: 'neutral', isUnknown: false, isDash: true };
    }
    return {
      text: t('calls.cacheUnknown'),
      badge: '',
      toneClass: 'text-muted',
      pillTone: 'neutral',
      isUnknown: true,
      isDash: false,
    };
  }

  if (rate == null) {
    return { text: '—', badge: '', toneClass: 'text-muted', pillTone: 'neutral', isUnknown: false, isDash: true };
  }

  if (step.isFirstRequest && cacheTok === 0 && inTok > 0) {
    return {
      text: fmtRatioPct(0),
      badge: t('calls.cacheFirstTurn'),
      toneClass: 'text-muted',
      pillTone: 'neutral',
      isUnknown: false,
      isDash: false,
    };
  }

  if (step.isZeroHit) {
    return {
      text: fmtRatioPct(rate),
      badge: t('calls.cacheMidZero'),
      toneClass: 'text-warning font-semibold',
      pillTone: 'warning',
      isUnknown: false,
      isDash: false,
    };
  }

  return {
    text: fmtRatioPct(rate),
    badge: '',
    toneClass: Number(rate) >= 0.85 ? 'text-success font-medium' : 'text-fg',
    pillTone: Number(rate) >= 0.85 ? 'success' : 'neutral',
    isUnknown: false,
    isDash: false,
  };
}

export function getCostDisplay(costUsd, pricingStatus, opts = {}, lang = 'zh-CN', t = (k) => k) {
  const status = pricingStatus || (costUsd != null ? 'priced' : 'unconfigured');
  const cny = Boolean(opts.useCurrency && opts.currency === 'CNY');
  const fx = cny ? (Number(opts.cnyPerUsd) > 0 ? Number(opts.cnyPerUsd) : _cnyPerUsd) : 1;
  const sym = cny ? '¥' : '$';
  const en = lang === 'en-US';

  if (status === 'free') {
    const zeroStr = `${sym}0.000`;
    const lbl = en ? `${zeroStr} (Free)` : `${zeroStr}（免费）`;
    return {
      main: lbl,
      short: lbl,
      sub: en ? 'Free tier ($0 rate)' : '明确免费档位',
      muted: false,
      tone: 'success',
    };
  }

  if (status === 'partial') {
    const subStr =
      opts.pricedSubtotalUsd != null && opts.pricedRequestCount != null && opts.requestCount != null
        ? en
          ? `Priced ${sym}${(Number(opts.pricedSubtotalUsd) * fx).toFixed(3)} (${opts.pricedRequestCount}/${opts.requestCount})`
          : `已定价 ${sym}${(Number(opts.pricedSubtotalUsd) * fx).toFixed(3)} (${opts.pricedRequestCount}/${opts.requestCount} 步)`
        : en
          ? 'Mixed models: partial rates'
          : '混合模型部分缺价';
    return {
      main: t('ctx.costPartial'),
      short: t('ctx.costPartial'),
      sub: subStr,
      muted: true,
      tone: 'warning',
    };
  }

  if (status === 'priced' && costUsd != null && Number.isFinite(Number(costUsd))) {
    const val = Number(costUsd) * fx;
    if (val === 0) {
      return {
        main: `${sym}0.000`,
        short: `${sym}0.000`,
        sub: en ? 'Configured rate, zero usage' : '已配置费率，用量为零',
        muted: false,
        tone: 'neutral',
      };
    }
    if (val > 0 && val < 0.001) {
      const tiny = `< ${sym}0.001`;
      return { main: tiny, short: tiny, sub: t('ctx.costRefNote'), muted: false, tone: 'neutral' };
    }
    const amt = `${sym}${val.toFixed(3)}`;
    return { main: amt, short: amt, sub: t('ctx.costRefNote'), muted: false, tone: 'neutral' };
  }

  return {
    main: t('ctx.costUnconfigured'),
    short: t('ctx.costUnconfigured'),
    sub: en ? 'No official rate, no fake $0' : '未配费率，不填假零',
    muted: true,
    tone: 'muted',
  };
}

const KIND_COLOR_MAP = {
  read_file: 'var(--chart-1)',
  edit_write: 'var(--chart-3)',
  run_command: 'var(--chart-4)',
  search: 'var(--chart-6)',
  mcp: 'var(--chart-2)',
  user_input: 'var(--chart-5)',
  system_inject: 'var(--chart-4)',
  media: 'var(--chart-5)',
  batch_output: 'var(--chart-unknown)',
  prev_output: 'var(--slate-8)',
  other_tool: 'var(--chart-unknown)',
};

export function getBatchKindColor(kind) {
  return KIND_COLOR_MAP[kind] || 'var(--chart-1)';
}

export function buildPrivacyFileSummaryHtml(batchSummary, t) {
  if (!batchSummary) return '';
  const count = Number(batchSummary.touchedFileCount || 0);
  const exts = Array.isArray(batchSummary.touchedFileExtensions) ? batchSummary.touchedFileExtensions : [];
  if (count <= 0 && exts.length === 0) return '';
  const extChips = exts
    .map((e) => {
      const raw = e?.extension || '';
      const label = raw === 'other' || raw === '其他' || !raw ? t('calls.filesExtOther') : raw;
      return `<span class="ext-summary-pill mono-num">${esc(label)} ×${Number(e?.count || 0)}</span>`;
    })
    .join('');
  return `<div class="privacy-file-summary"><span class="font-medium text-fg">${esc(t('calls.filesSummary', { count }))}</span>${extChips}</div>`;
}
