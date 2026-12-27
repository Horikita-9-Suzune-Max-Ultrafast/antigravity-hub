/**
 * R2-3 Safe Hooks Mode Controller (Rev.1 §12.2).
 *
 * Strictly scoped to <PLUGIN_ROOT>/hooks.json (NEVER touches ~/.gemini/config/hooks/).
 * Supports 3 official templates:
 *  - 'off' (default): zero hooks, zero subprocess overhead
 *  - 'session_start_only': SessionStart brief only
 *  - 'legacy_full': all 4 events matching hooks.legacy-optin.json
 *
 * Protects user-customized hooks.json by comparing SHA-256 against canonical templates;
 * refuses blind overwrite with 409 CUSTOM_HOOKS_DETECTED and backs up to <dataDir>/backups/.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDataPaths, getPluginDeployDir } from './paths.mjs';
import { loadConfig, saveConfig } from './config.mjs';

export const HOOKS_MODES = ['off', 'session_start_only', 'legacy_full'];

const HOOK_TEMPLATES = {
  off: {
    'context-cache': {},
  },
  session_start_only: {
    'context-cache': {
      SessionStart: [
        {
          type: 'command',
          command: 'node --no-warnings ./src/adapters/antigravity/hook.mjs --event SessionStart',
          timeout: 5,
        },
      ],
    },
  },
  legacy_full: {
    'context-cache': {
      SessionStart: [
        {
          type: 'command',
          command: 'node --no-warnings ./src/adapters/antigravity/hook.mjs --event SessionStart',
          timeout: 5,
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: 'node --no-warnings ./src/adapters/antigravity/hook.mjs --event PreInvocation',
          timeout: 5,
        },
      ],
      PostInvocation: [
        {
          type: 'command',
          command: 'node --no-warnings ./src/adapters/antigravity/hook.mjs --event PostInvocation',
          timeout: 5,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: 'node --no-warnings ./src/adapters/antigravity/hook.mjs --event Stop',
          timeout: 5,
        },
      ],
    },
  },
};

const RELAY_HOOK_BLOCK = Object.freeze({
  PreInvocation: [
    {
      type: 'command',
      command: 'node --no-warnings ./src/adapters/antigravity/relay-hook.mjs --event PreInvocation',
      timeout: 5,
    },
  ],
  PostInvocation: [
    {
      type: 'command',
      command: 'node --no-warnings ./src/adapters/antigravity/relay-hook.mjs --event PostInvocation',
      timeout: 5,
    },
  ],
  Stop: [
    {
      type: 'command',
      command: 'node --no-warnings ./src/adapters/antigravity/relay-hook.mjs --event Stop',
      timeout: 5,
    },
  ],
});

function buildHooksObject(mode, relayEnabled = false) {
  const m = HOOKS_MODES.includes(mode) ? mode : 'off';
  const base = { ...HOOK_TEMPLATES[m] };
  if (relayEnabled) {
    base['antigravity-hub-relay'] = RELAY_HOOK_BLOCK;
  }
  return base;
}

function sha256(str) {
  return crypto.createHash('sha256').update(String(str ?? ''), 'utf8').digest('hex');
}

function canonicalJson(obj) {
  return JSON.stringify(obj, null, 2);
}

function normalizeJsonHash(raw) {
  try {
    return sha256(JSON.stringify(JSON.parse(String(raw || ''))));
  } catch {
    return sha256(String(raw || '').trim());
  }
}

const TEMPLATE_CANON_META = new Map();
for (const m of HOOKS_MODES) {
  for (const relayEnabled of [false, true]) {
    TEMPLATE_CANON_META.set(
      normalizeJsonHash(canonicalJson(buildHooksObject(m, relayEnabled))),
      { mode: m, relayEnabled }
    );
  }
}

export function getHooksTemplate(mode, { relayEnabled = false, eol = '\n' } = {}) {
  const lineEnd = eol === '\r\n' ? '\r\n' : '\n';
  const json = canonicalJson(buildHooksObject(mode, relayEnabled === true)) + '\n';
  return lineEnd === '\r\n' ? json.replace(/\n/g, '\r\n') : json;
}

function detectFileEol(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '\n';
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.includes('\r\n') ? '\r\n' : '\n';
  } catch {
    return '\n';
  }
}

export function resolvePluginHooksPath(options = {}) {
  const pluginDir = options.pluginDir || getPluginDeployDir(options);
  return path.join(pluginDir, 'hooks.json');
}

export function detectCurrentHooksMode(options = {}) {
  const hooksFile = resolvePluginHooksPath(options);
  if (!fs.existsSync(hooksFile)) {
    return { exists: false, hooksFile, mode: 'off', relayEnabled: false, isCustom: false, sha256: null };
  }
  const raw = fs.readFileSync(hooksFile, 'utf8');
  const normHash = normalizeJsonHash(raw);
  const rawHash = sha256(raw);
  const matched = TEMPLATE_CANON_META.get(normHash) || null;
  let relayEnabled = Boolean(matched?.relayEnabled);
  if (!matched) {
    try {
      const parsed = JSON.parse(raw);
      relayEnabled = Boolean(parsed && typeof parsed === 'object' && parsed['antigravity-hub-relay']);
    } catch {
      relayEnabled = false;
    }
  }
  return {
    exists: true,
    hooksFile,
    mode: matched ? matched.mode : 'custom',
    relayEnabled,
    isCustom: matched === null,
    sha256: rawHash,
    canonicalSha256: normHash,
  };
}

function modeToConfigFlags(mode) {
  if (mode === 'legacy_full') {
    return {
      sessionStartBrief: true,
      postInvocationBanner: true,
      stopAutoSnapshot: true,
      timingHooks: true,
    };
  }
  if (mode === 'session_start_only') {
    return {
      sessionStartBrief: true,
      postInvocationBanner: false,
      stopAutoSnapshot: false,
      timingHooks: false,
    };
  }
  return {
    sessionStartBrief: false,
    postInvocationBanner: false,
    stopAutoSnapshot: false,
    timingHooks: false,
  };
}

function writeFileAtomic(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, targetPath);
}

export function setHooksMode({ mode, confirm = false, overwriteCustom = false, options = {} } = {}) {
  if (confirm !== true) {
    return { ok: false, statusCode: 400, code: 'CONFIRM_REQUIRED', error: 'confirm: true is required to change hooks mode' };
  }
  if (!HOOKS_MODES.includes(mode)) {
    return { ok: false, statusCode: 400, code: 'INVALID_HOOKS_MODE', error: `Invalid hooks mode: ${mode}` };
  }

  const dp = getDataPaths(options);
  const current = detectCurrentHooksMode(options);
  const existingEol = current.exists ? detectFileEol(current.hooksFile) : '\n';
  let backupPath = null;

  if (current.isCustom) {
    const backupDir = path.join(dp.dataDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(backupDir, `hooks-custom-${ts}.json`);
    const raw = fs.readFileSync(current.hooksFile, 'utf8');
    writeFileAtomic(backupPath, raw);
    if (overwriteCustom !== true) {
      return {
        ok: false,
        statusCode: 409,
        code: 'CUSTOM_HOOKS_DETECTED',
        error: 'Custom hooks.json detected. Backed up existing file; confirm with overwriteCustom: true to replace.',
        backupPath,
        currentMode: current.mode,
        currentSha256: current.sha256,
      };
    }
  }

  const preserveRelay = current.isCustom ? false : Boolean(current.relayEnabled);
  const templateStr = getHooksTemplate(mode, { relayEnabled: preserveRelay, eol: existingEol });
  writeFileAtomic(current.hooksFile, templateStr);

  // Sync config.json hooksMode & boolean flags (never writes monitor/v2/prefs.json)
  const cfg = loadConfig(options);
  const nextFlags = modeToConfigFlags(mode);
  const updated = saveConfig(
    {
      ...cfg,
      hooksMode: mode,
      hooks: { ...(cfg.hooks || {}), ...nextFlags },
      ...(backupPath ? { lastCustomHooksBackup: backupPath } : {}),
    },
    options
  );

  return {
    ok: true,
    mode,
    hooksFile: current.hooksFile,
    hooksSha256: sha256(templateStr),
    backupPath,
    reloadRequired: true,
    reloadHint: 'Hooks 已写入本插件 hooks.json；请重载或重启 Antigravity 插件（或开启新会话）后生效。',
    config: updated,
  };
}

export function restoreCustomHooksBackup({ backupPath = null, confirm = false, options = {} } = {}) {
  if (confirm !== true) {
    return { ok: false, statusCode: 400, code: 'CONFIRM_REQUIRED', error: 'confirm: true is required to restore custom hooks backup' };
  }
  const dp = getDataPaths(options);
  const cfg = loadConfig(options);
  const targetBackup = backupPath || cfg.lastCustomHooksBackup || null;
  if (!targetBackup || !fs.existsSync(targetBackup)) {
    return { ok: false, statusCode: 404, code: 'BACKUP_NOT_FOUND', error: 'No custom hooks backup found' };
  }
  // Restrict restore source strictly inside <dataDir>/backups/
  const backupsRoot = path.resolve(dp.dataDir, 'backups');
  const resolvedBackup = path.resolve(targetBackup);
  const rel = path.relative(backupsRoot, resolvedBackup);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, statusCode: 403, code: 'BACKUP_PATH_FORBIDDEN', error: 'Backup path outside dataDir/backups' };
  }
  const raw = fs.readFileSync(resolvedBackup, 'utf8');
  const hooksFile = resolvePluginHooksPath(options);
  writeFileAtomic(hooksFile, raw);
  const detected = detectCurrentHooksMode(options);
  return {
    ok: true,
    restoredFrom: resolvedBackup,
    hooksFile,
    mode: detected.mode,
    hooksSha256: detected.sha256,
    reloadRequired: true,
  };
}

export function setRelayHookEnabled({ enabled = false, confirm = false, overwriteCustom = false, options = {} } = {}) {
  if (confirm !== true) {
    return { ok: false, statusCode: 400, code: 'CONFIRM_REQUIRED', error: 'confirm: true is required to toggle auto-relay hook' };
  }
  if (typeof enabled !== 'boolean') {
    return { ok: false, statusCode: 400, code: 'INVALID_ARGUMENT', error: 'enabled must be a strict boolean' };
  }
  const dp = getDataPaths(options);
  const current = detectCurrentHooksMode(options);
  const existingEol = current.exists ? detectFileEol(current.hooksFile) : '\n';
  let backupPath = null;

  if (current.isCustom) {
    const backupDir = path.join(dp.dataDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(backupDir, `hooks-custom-${ts}.json`);
    const raw = fs.readFileSync(current.hooksFile, 'utf8');
    writeFileAtomic(backupPath, raw);
    if (overwriteCustom !== true) {
      return {
        ok: false,
        statusCode: 409,
        code: 'CUSTOM_HOOKS_DETECTED',
        error: 'Custom hooks.json detected. Backed up existing file; confirm with overwriteCustom: true to update.',
        backupPath,
        currentMode: current.mode,
        currentSha256: current.sha256,
      };
    }
  }

  const baseMode = HOOKS_MODES.includes(current.mode) ? current.mode : 'off';
  const templateStr = getHooksTemplate(baseMode, { relayEnabled: enabled, eol: existingEol });
  writeFileAtomic(current.hooksFile, templateStr);

  return {
    ok: true,
    mode: baseMode,
    relayEnabled: enabled,
    hooksFile: current.hooksFile,
    hooksSha256: sha256(templateStr),
    backupPath,
    reloadRequired: true,
    reloadHint: enabled
      ? '实验性自动接力 Hook 已写入本插件 hooks.json；请重载或重启 Antigravity（或开启新会话）后生效。'
      : '实验性自动接力 Hook 已从本插件 hooks.json 移除；重载或开启新会话后生效。',
  };
}

export function getHooksModeStatus(options = {}) {
  const cfg = loadConfig(options);
  const detected = detectCurrentHooksMode(options);
  return {
    ok: true,
    hooksFile: detected.hooksFile,
    detectedMode: detected.mode,
    relayEnabled: Boolean(detected.relayEnabled),
    configuredMode: HOOKS_MODES.includes(cfg.hooksMode) ? cfg.hooksMode : 'off',
    isCustom: detected.isCustom,
    sha256: detected.sha256,
    lastCustomHooksBackup: cfg.lastCustomHooksBackup || null,
    modes: HOOKS_MODES,
  };
}
