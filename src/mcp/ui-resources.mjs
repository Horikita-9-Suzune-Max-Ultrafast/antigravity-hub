import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_RESOURCE_URI,
  STEPS_RESOURCE_URI,
  PROMPTS_RESOURCE_URI,
  PROBE_RESOURCE_URI,
  APP_RESOURCE_MIME,
  TOOL_DEFINITIONS,
} from './tool-definitions.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

const uiHtmlCache = new Map();
const MAX_UI_HTML_CACHE = 4;

function resolveCandidate(candidates) {
  const filtered = candidates.filter(Boolean);
  for (const p of filtered) {
    if (fs.existsSync(p)) return p;
  }
  return filtered[filtered.length - 1];
}

function readHtmlCached(htmlPath, fallbackTitle) {
  try {
    const stat = fs.statSync(htmlPath);
    const cached = uiHtmlCache.get(htmlPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.html;
    }
    const html = fs.readFileSync(htmlPath, 'utf8');
    if (uiHtmlCache.size >= MAX_UI_HTML_CACHE && !uiHtmlCache.has(htmlPath)) {
      const oldestKey = uiHtmlCache.keys().next().value;
      if (oldestKey !== undefined) uiHtmlCache.delete(oldestKey);
    }
    uiHtmlCache.set(htmlPath, { mtimeMs: stat.mtimeMs, size: stat.size, html });
    return html;
  } catch {
    uiHtmlCache.delete(htmlPath);
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><title>${fallbackTitle}</title></head><body><div style="font-family:system-ui,sans-serif;padding:24px;"><h3>UI 尚未构建</h3><p>请在源码目录执行 <code>npm run build:ui</code> 或 <code>npm run deploy</code>。</p></div></body></html>`;
  }
}

export function clearUiHtmlCache() {
  uiHtmlCache.clear();
}

export function isProbeUiEnabled(options = {}) {
  return options.enableProbeUi === true || process.env.CONTEXT_CACHE_ENABLE_PROBE_UI === '1';
}

export function readUiHtml(options = {}) {
  const p = resolveCandidate([options.uiHtmlPath, process.env.CONTEXT_CACHE_APP_HTML, path.join(ROOT_DIR, 'dist', 'dashboard.html')]);
  return readHtmlCached(p, 'Context Cache');
}

export function readStepsUiHtml(options = {}) {
  const p = resolveCandidate([options.stepsUiHtmlPath, process.env.CONTEXT_CACHE_STEPS_HTML, path.join(ROOT_DIR, 'dist', 'steps.html')]);
  return readHtmlCached(p, 'Antigravity Steps');
}

export function readPromptsUiHtml(options = {}) {
  const p = resolveCandidate([options.promptsUiHtmlPath, process.env.CONTEXT_CACHE_PROMPTS_HTML, path.join(ROOT_DIR, 'dist', 'prompts.html')]);
  return readHtmlCached(p, 'Prompt Presets');
}

export function readProbeUiHtml(options = {}) {
  const p = resolveCandidate([options.probeUiHtmlPath, process.env.CONTEXT_CACHE_PROBE_HTML, path.join(ROOT_DIR, 'dist', 'probe-monitor.html')]);
  return readHtmlCached(p, 'Antigravity Hub R2 Probe');
}

export function listUiResources(options = {}) {
  if (isProbeUiEnabled(options)) {
    return [
      {
        uri: PROBE_RESOURCE_URI,
        name: 'Antigravity Hub R2 Gate A Probe',
        description: 'Minimal isolated MCP-App verification surface using app_monitor_rpc against hub-daemon.',
        mimeType: APP_RESOURCE_MIME,
        _meta: { ui: { prefersBorder: false } },
      },
    ];
  }
  return [
    {
      uri: APP_RESOURCE_URI,
      name: 'Context Cache & Telemetry Monitor',
      description: 'Single-file Antigravity native MCP App dashboard for context inspection, code review, governance, wallpaper, and localization.',
      mimeType: APP_RESOURCE_MIME,
      _meta: { ui: { prefersBorder: false } },
    },
    {
      uri: STEPS_RESOURCE_URI,
      name: 'Pinned Steps Checklist',
      description: 'Compact auxiliary side-pane checklist tracking live update_steps and update_focus progress.',
      mimeType: APP_RESOURCE_MIME,
      _meta: { ui: { prefersBorder: false } },
    },
    {
      uri: PROMPTS_RESOURCE_URI,
      name: 'Prompt Presets Quick Pane',
      description: 'Compact auxiliary side-pane prompt presets library for one-click send, attach, or copy.',
      mimeType: APP_RESOURCE_MIME,
      _meta: { ui: { prefersBorder: false } },
    },
  ];
}

export function readUiResourceByUri(uri, options = {}) {
  if (uri === PROBE_RESOURCE_URI && isProbeUiEnabled(options)) {
    return [{ uri: PROBE_RESOURCE_URI, mimeType: APP_RESOURCE_MIME, text: readProbeUiHtml(options), _meta: { ui: { prefersBorder: false } } }];
  }
  if (uri === APP_RESOURCE_URI) {
    const text = isProbeUiEnabled(options) ? readProbeUiHtml(options) : readUiHtml(options);
    return [{ uri: APP_RESOURCE_URI, mimeType: APP_RESOURCE_MIME, text, _meta: { ui: { prefersBorder: false } } }];
  }
  if (uri === STEPS_RESOURCE_URI) {
    return [{ uri: STEPS_RESOURCE_URI, mimeType: APP_RESOURCE_MIME, text: readStepsUiHtml(options), _meta: { ui: { prefersBorder: false } } }];
  }
  if (uri === PROMPTS_RESOURCE_URI) {
    return [{ uri: PROMPTS_RESOURCE_URI, mimeType: APP_RESOURCE_MIME, text: readPromptsUiHtml(options), _meta: { ui: { prefersBorder: false } } }];
  }
  return null;
}

export function listToolsForMode(options = {}) {
  if (!isProbeUiEnabled(options)) return TOOL_DEFINITIONS;
  return TOOL_DEFINITIONS.map((t) => {
    if (t.name !== 'ctx_open_monitor') return t;
    return {
      ...t,
      _meta: {
        ...t._meta,
        ui: {
          ...t._meta?.ui,
          resourceUri: PROBE_RESOURCE_URI,
        },
      },
    };
  });
}
