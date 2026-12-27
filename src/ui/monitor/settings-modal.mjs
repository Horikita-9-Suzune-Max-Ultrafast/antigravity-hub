/*
 * Settings & Module Compatibility Modal Renderer.
 * Consolidates peripheral legacy plugin modules here (wide-screen left rail removed per v1.0.1).
 */
import { esc, normalizeMiniBarModules } from './format.mjs';

const COMPAT_MODULES = [
  {
    id: 'review',
    nameZh: '本地代码审查（Review）',
    nameEn: 'Local Code Review',
    descZh: '保留于原插件；独立监控零挂载审查路由，不触发后台 diff 写入。',
    descEn: 'Retained in legacy plugin; zero review routes mounted in standalone monitor.',
  },
  {
    id: 'governance',
    nameZh: '生态治理快照（Governance）',
    nameEn: 'Ecosystem Governance',
    descZh: '保留于原插件；独立监控不扫描或改写插件配置资产。',
    descEn: 'Retained in legacy plugin; standalone monitor never modifies plugin configs.',
  },
  {
    id: 'prompts',
    nameZh: '提示词预设库（Prompts）',
    nameEn: 'Prompt Presets',
    descZh: '保留于原插件；独立监控仅聚焦观测与统计。',
    descEn: 'Retained in legacy plugin; standalone monitor focuses on observation only.',
  },
  {
    id: 'client-mods',
    nameZh: '客户端外观模组（Client Mods）',
    nameEn: 'Client Appearance Mods',
    descZh: '本地壁纸可选模块保留于控制台，界面汉化已隔离停用；独立监控保持纯离线零外链。',
    descEn: 'Optional local wallpaper stays in console (localization isolated); monitor stays offline and self-contained.',
  },
  {
    id: 'vault-write',
    nameZh: '记忆库写入与注入（Vault Write）',
    nameEn: 'Vault Write & Auto-Inject',
    descZh: 'Phase 1 独立监控严格只读浏览既有记忆，写入与归档由原插件按需执行。',
    descEn: 'Phase 1 monitor is strictly read-only; writes stay in legacy plugin on demand.',
  },
];

const MINI_MOD_LABELS = {
  context: { zh: '上下文', en: 'Context' },
  cache: { zh: '缓存', en: 'Cache' },
  elapsed: { zh: '距上次', en: 'Elapsed' },
  tps: { zh: '速度', en: 'TPS' },
  model: { zh: '模型', en: 'Model' },
};

export function renderSettingsModal({ $, state, handoff, maintStatus, maintDiagJson, t }) {
  const en = state.lang === 'en-US';
  document.querySelectorAll('#settingsThemeSeg [data-set-theme]').forEach((b) => {
    b.dataset.active = String(b.dataset.setTheme === state.prefs.theme);
  });
  document.querySelectorAll('#settingsLangSeg [data-set-lang]').forEach((b) => {
    b.dataset.active = String(b.dataset.setLang === state.lang);
  });
  const curNumFmt = state.prefs.tokenNumberFormat === 'zh' ? 'zh' : 'en';
  document.querySelectorAll('#settingsNumFmtSeg [data-set-num-fmt]').forEach((b) => {
    b.dataset.active = String(b.dataset.setNumFmt === curNumFmt);
  });

  const warnInput = $('settingsWarnPctInput');
  if (warnInput && document.activeElement !== warnInput) {
    warnInput.value = String(state.prefs.contextWarningPct ?? 75);
  }

  const th = handoff?.thresholds || { softPct: 72, hardPct: 84, emergencyPct: 91 };
  const relayTicks = $('settingsRelayTicksVal');
  if (relayTicks) {
    relayTicks.textContent = en
      ? `Soft ${th.softPct}% / Hard ${th.hardPct}% / Emerg ${th.emergencyPct}%`
      : `软 ${th.softPct}% / 硬 ${th.hardPct}% / 紧急 ${th.emergencyPct}%`;
  }

  const curW = Number(state.prefs.miniBarWidth || 744);
  document.querySelectorAll('#settingsMiniWidthRow [data-mini-w]').forEach((b) => {
    b.dataset.active = String(Number(b.dataset.miniW) === curW);
  });

  const track = $('settingsMiniTrack');
  if (track) {
    const mods = normalizeMiniBarModules(state.prefs.miniBarModules);
    track.innerHTML = mods
      .map((m, idx) => {
        const lbl = MINI_MOD_LABELS[m]?.[en ? 'en' : 'zh'] || m;
        return `
          <span class="minibar-slot-chip">
            <span>${esc(lbl)}</span>
            <button type="button" class="minibar-nudge-btn" data-mini-move="${idx}" data-mini-dir="-1" ${idx === 0 ? 'disabled' : ''} aria-label="${esc(en ? 'Move left' : '左移')}">‹</button>
            <button type="button" class="minibar-nudge-btn" data-mini-move="${idx}" data-mini-dir="1" ${idx === mods.length - 1 ? 'disabled' : ''} aria-label="${esc(en ? 'Move right' : '右移')}">›</button>
          </span>`;
      })
      .join('');
  }

  const statusPill = $('settingsMaintStatusPill');
  const maintSum = $('settingsMaintSummary');
  if (maintStatus) {
    const stats = maintStatus.storeStats || {};
    const idx = maintStatus.indexing || {};
    if (statusPill) {
      statusPill.textContent = idx.running
        ? en
          ? `Indexing ${idx.indexed}/${idx.total}`
          : `索引中 ${idx.indexed}/${idx.total}`
        : en
          ? 'Ready'
          : '就绪';
      statusPill.dataset.tone = idx.running ? 'primary' : 'success';
    }
    if (maintSum) {
      const sessCnt = stats.sessionCount ?? stats.sessions ?? 0;
      const reqCnt = stats.requestCount ?? stats.requests ?? 0;
      const dbInfo = stats.dbSizeBytes
        ? `${(stats.dbSizeBytes / 1024).toFixed(1)} KiB`
        : stats.dbFileName || '—';
      const w = maintStatus.watcher;
      const watchInfo = w
        ? w.mode || `${w.watcherCount ?? 0}/${w.maxWatchers ?? 4}`
        : '—';
      maintSum.textContent = en
        ? `Sessions: ${sessCnt} | Requests: ${reqCnt} | Cache DB: ${dbInfo} | Watcher: ${watchInfo}`
        : `会话数：${sessCnt} | 请求数：${reqCnt} | 缓存库：${dbInfo} | 监听：${watchInfo}`;
    }
  }

  const diagPre = $('maintDiagPreview');
  if (diagPre) {
    if (maintDiagJson) {
      diagPre.textContent = maintDiagJson;
      diagPre.classList.remove('hidden');
    } else {
      diagPre.classList.add('hidden');
    }
  }

  const list = $('settingsFutureModulesList');
  if (list) {
    list.innerHTML = COMPAT_MODULES.map(
      (m) => `
      <div class="px-4 py-3 flex items-start justify-between gap-3">
        <div class="min-w-0 space-y-0.5">
          <div class="text-sm font-medium text-fg">${esc(en ? m.nameEn : m.nameZh)}</div>
          <div class="text-xs text-muted leading-relaxed">${esc(en ? m.descEn : m.descZh)}</div>
        </div>
        <span class="agy-pill shrink-0">${esc(en ? 'Legacy Plugin' : '原插件保留')}</span>
      </div>`
    ).join('');
  }
}
