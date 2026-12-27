import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Resolve home directory safely across Windows/POSIX.
 */
export function getHomeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

/**
 * Resolve external truth-source data directory.
 * Defaults to %USERPROFILE%\.context-cache (or $HOME/.context-cache).
 * Overridable via options.dataDir or CONTEXT_CACHE_DATA_DIR env var.
 */
export function getDataDir(options = {}) {
  const raw = options.dataDir || process.env.CONTEXT_CACHE_DATA_DIR || path.join(getHomeDir(), '.context-cache');
  return path.resolve(raw);
}

/**
 * Resolve Antigravity app data root (~/.gemini/antigravity by default).
 */
export function getAppDataDir(options = {}) {
  const raw = options.appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(getHomeDir(), '.gemini', 'antigravity');
  return path.resolve(raw);
}

/**
 * Resolve Antigravity config root (~/.gemini/config by default).
 */
export function getConfigRoot(options = {}) {
  const raw = options.configDir || process.env.ANTIGRAVITY_CONFIG_DIR || path.join(getHomeDir(), '.gemini', 'config');
  return path.resolve(raw);
}

/**
 * Resolve deployed plugin directory (~/.gemini/config/plugins/context-cache).
 */
export function getPluginDeployDir(options = {}) {
  const raw = options.pluginDir || process.env.CONTEXT_CACHE_PLUGIN_DIR || path.join(getConfigRoot(options), 'plugins', 'context-cache');
  return path.resolve(raw);
}

/**
 * Resolve all standard subdirectories inside dataDir.
 */
export function getDataPaths(options = {}) {
  const dataDir = getDataDir(options);
  return {
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    dbFile: path.join(dataDir, 'index.sqlite'),
    projectsDir: path.join(dataDir, 'projects'),
    telemetryDir: path.join(dataDir, 'telemetry'),
    callsLogFile: path.join(dataDir, 'telemetry', 'calls.jsonl'),
    auditEventsLogFile: path.join(dataDir, 'telemetry', 'audit-events.jsonl'),
    auditCursorFile: path.join(dataDir, 'telemetry', 'audit-cursor.json'),
    cursorsFile: path.join(dataDir, 'telemetry', 'cursors.json'),
    timingsFile: path.join(dataDir, 'telemetry', 'timings.json'),
    activeSessionFile: path.join(dataDir, 'telemetry', 'active-session.json'),
    sessionsRegistryFile: path.join(dataDir, 'telemetry', 'sessions-registry.json'),
    diagnosticsDir: path.join(dataDir, 'diagnostics'),
    driftLogFile: path.join(dataDir, 'diagnostics', 'schema-drift.jsonl'),
    circuitFile: path.join(dataDir, 'diagnostics', 'circuit.json'),
    exportsDir: path.join(dataDir, 'exports'),
    i18nDir: path.join(dataDir, 'i18n'),
    i18nStateFile: path.join(dataDir, 'i18n', 'state.json'),
    i18nCommunityDictFile: path.join(dataDir, 'i18n', 'community-dict.json'),
    i18nCustomDictFile: path.join(dataDir, 'i18n', 'custom-dict.json'),
    i18nBundleFile: path.join(dataDir, 'i18n', 'runtime-bundle.json'),
    i18nJobFile: path.join(dataDir, 'i18n', 'last-job.json'),
    i18nUntranslatedFile: path.join(dataDir, 'i18n', 'untranslated.json'),
    governanceDir: path.join(dataDir, 'governance'),
    governanceProfilesFile: path.join(dataDir, 'governance', 'profiles.json'),
    governancePrefsFile: path.join(dataDir, 'governance', 'preferences.json'),
    governanceDisabledMcpFile: path.join(dataDir, 'governance', 'disabled-mcp.json'),
    governanceAuditLog: path.join(dataDir, 'governance', 'audit.jsonl'),
    hostBackupsDir: path.join(dataDir, 'backups', 'host-config'),
    hostBackupsIndexFile: path.join(dataDir, 'backups', 'host-config', 'index.json'),
    appearanceDir: path.join(dataDir, 'appearance'),
    wallpapersDir: path.join(dataDir, 'wallpapers'),
    appearanceStateFile: path.join(dataDir, 'appearance', 'state.json'),
    appearanceRuntimeFile: path.join(dataDir, 'appearance', 'runtime-appearance.json'),
    reviewsDir: path.join(dataDir, 'reviews'),
    promptsDir: path.join(dataDir, 'prompts'),
    promptsFile: path.join(dataDir, 'prompts', 'presets.json'),
    relayDir: path.join(dataDir, 'relay'),
    relayConfigFile: path.join(dataDir, 'relay', 'config.json'),
    relayChainsFile: path.join(dataDir, 'relay', 'chains.json'),
    runtimeDir: path.join(dataDir, 'runtime'),
    hostExeCacheDir: path.join(dataDir, 'runtime', 'host-bin'),
    standaloneWebView2Dir: path.join(dataDir, 'runtime', 'webview2-standalone'),
    monitorDir: path.join(dataDir, 'monitor'),
    monitorDbFile: path.join(dataDir, 'monitor', 'monitor-cache.sqlite'),
    monitorPrefsFile: path.join(dataDir, 'monitor', 'prefs.json'),
    monitorLockFile: path.join(dataDir, 'monitor', 'runtime.lock'),
    monitorV2Dir: path.join(dataDir, 'monitor', 'v2'),
    monitorV2DbFile: path.join(dataDir, 'monitor', 'v2', 'monitor-cache.sqlite'),
    monitorV2PrefsFile: path.join(dataDir, 'monitor', 'v2', 'prefs.json'),
    daemonEndpointFile: path.join(dataDir, 'monitor', 'v2', 'daemon.endpoint.json'),
    daemonTokenFile: path.join(dataDir, 'monitor', 'v2', 'daemon.token'),
    daemonStartLockFile: path.join(dataDir, 'monitor', 'v2', 'daemon-start.lock'),
    desktopWindowLockFile: path.join(dataDir, 'monitor', 'v2', 'desktop-window.lock'),
    shutdownIntentFile: path.join(dataDir, 'monitor', 'v2', 'shutdown-intent.json'),
    maintenanceLockFile: path.join(dataDir, 'monitor', 'v2', 'maintenance.lock'),
    txJournalFile: path.join(dataDir, 'monitor', 'v2', 'tx-journal.json'),
    localPluginsDir: path.join(dataDir, 'local-plugins'), // Reserved for v1.7.0 R10
  };
}

/**
 * Audit all effective storage/host paths to confirm full isolation from default user directories (C-06).
 */
export function getEffectivePathAudit(options = {}) {
  const dp = getDataPaths(options);
  const appDataDir = getAppDataDir(options);
  const configDir = getConfigRoot(options);
  const pluginDir = getPluginDeployDir(options);
  const auditLogPath = getAntigravityLogPath(options);
  const home = getHomeDir().toLowerCase();
  const entries = {
    dataDir: dp.dataDir,
    monitorDir: dp.monitorDir,
    monitorV2Dir: dp.monitorV2Dir,
    monitorLockFile: dp.monitorLockFile,
    monitorV2DbFile: dp.monitorV2DbFile,
    monitorV2PrefsFile: dp.monitorV2PrefsFile,
    standaloneWebView2Dir: dp.standaloneWebView2Dir,
    appDataDir,
    configDir,
    pluginDir,
    auditLogPath,
  };
  const inUserHome = Object.entries(entries)
    .filter(([, p]) => String(p).toLowerCase().startsWith(home))
    .map(([key, value]) => ({ key, value }));
  return {
    isolatedFromHome: inUserHome.length === 0,
    inUserHome,
    env: {
      CONTEXT_CACHE_DATA_DIR: process.env.CONTEXT_CACHE_DATA_DIR || null,
      ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR || null,
      ANTIGRAVITY_CONFIG_DIR: process.env.ANTIGRAVITY_CONFIG_DIR || null,
      CONTEXT_CACHE_PLUGIN_DIR: process.env.CONTEXT_CACHE_PLUGIN_DIR || null,
      ANTIGRAVITY_AUDIT_LOG_PATH: process.env.ANTIGRAVITY_AUDIT_LOG_PATH || null,
    },
    entries,
  };
}

/**
 * Resolve all candidate Antigravity product directories (2.0, CLI, IDE).
 */
export function getCandidateAppDataDirs(options = {}) {
  const primary = getAppDataDir(options);
  const dirs = [primary];
  if (!options.appDataDir && !process.env.ANTIGRAVITY_APP_DATA_DIR) {
    const geminiRoot = path.join(getHomeDir(), '.gemini');
    for (const variant of ['antigravity-cli', 'antigravity-ide']) {
      const candidate = path.join(geminiRoot, variant);
      if (!dirs.includes(candidate) && fs.existsSync(candidate)) {
        dirs.push(candidate);
      }
    }
  }
  return dirs;
}

/**
 * Locate a conversation's transcript.jsonl file given its conversationId.
 */
export function findTranscriptPath(conversationId, options = {}) {
  if (!conversationId || typeof conversationId !== 'string') return null;
  const safeId = path.basename(conversationId);
  if (!safeId || safeId === '.' || safeId === '..') return null;

  for (const appDir of getCandidateAppDataDirs(options)) {
    const p1 = path.join(appDir, 'brain', safeId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(p1)) return p1;
    const p2 = path.join(appDir, 'brain', safeId, 'transcript.jsonl');
    if (fs.existsSync(p2)) return p2;
  }
  return null;
}

/**
 * Locate Antigravity client language_server.log across Windows/macOS/Linux.
 * Overridable via options.auditLogPath or ANTIGRAVITY_AUDIT_LOG_PATH env var.
 */
export function getAntigravityLogPath(options = {}) {
  const override = options.auditLogPath || process.env.ANTIGRAVITY_AUDIT_LOG_PATH;
  if (override) return path.resolve(override);
  const home = getHomeDir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'logs', 'language_server.log');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Antigravity', 'logs', 'language_server.log');
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdgConfig, 'Antigravity', 'logs', 'language_server.log');
}

/**
 * Display path with %USERPROFILE% / ~ shorthand for UI readability.
 */
export function formatDisplayPath(absPath) {
  if (!absPath) return '';
  const home = getHomeDir();
  if (absPath.toLowerCase().startsWith(home.toLowerCase())) {
    const rel = absPath.slice(home.length);
    return process.platform === 'win32' ? `%USERPROFILE%${rel}` : `~${rel}`;
  }
  return absPath;
}
