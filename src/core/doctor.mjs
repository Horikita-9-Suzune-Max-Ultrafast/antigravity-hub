import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDataPaths, getPluginDeployDir, formatDisplayPath } from './paths.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version ? pkg.version : '2.0.0';
  } catch {
    return '2.0.0';
  }
}
import { ensureDataDirs, readJsonSafe, readJsonlSafe, scanAllMemoryFiles, atomicWriteJson, atomicWriteFile } from './storage.mjs';
import { rebuildIndex, withIndexDb } from './index-db.mjs';
import { redactObject } from './redact.mjs';
import { isDriftEntryResolvedByKnownKeys } from '../adapters/antigravity/normalize.mjs';

/**
 * Run comprehensive health & anti-fragile update diagnostics.
 */
export function runDoctor(options = {}) {
  const paths = ensureDataDirs(options);
  const pluginDir = getPluginDeployDir(options);
  const issues = [];

  // 1. Truth sources
  const truthMemories = scanAllMemoryFiles(options);
  const memoryIdCounts = new Map();
  for (const m of truthMemories) {
    if (m && m.id) {
      memoryIdCounts.set(m.id, (memoryIdCounts.get(m.id) || 0) + 1);
    }
  }
  const truthUniqueMemories = memoryIdCounts.size;
  const duplicateMemoryIds = [...memoryIdCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);
  const truthCalls = readJsonlSafe(paths.callsLogFile);
  const truthRawCallLines = truthCalls.length;
  const uniqueCallUids = new Set();
  for (const c of truthCalls) {
    if (c && c.callUid) uniqueCallUids.add(c.callUid);
  }
  const truthUniqueCalls = uniqueCallUids.size;

  // 2. SQLite WAL + FTS5 index status
  let dbMemories = 0;
  let dbCalls = 0;
  let dbOk = true;
  try {
    if (fs.existsSync(paths.dbFile)) {
      const stats = withIndexDb(options, (db) => {
        const m = db.prepare('SELECT COUNT(*) AS n FROM memories').get().n;
        const c = db.prepare('SELECT COUNT(*) AS n FROM calls').get().n;
        const fts = db.prepare('SELECT COUNT(*) AS n FROM memories_fts').get().n;
        return { m, c, fts };
      });
      dbMemories = stats.m;
      dbCalls = stats.c;
      if (stats.m !== truthUniqueMemories || stats.fts !== stats.m) {
        dbOk = false;
        issues.push(`SQLite 索引与真相源不一致（DB=${stats.m}, FTS=${stats.fts}, Truth=${truthUniqueMemories}）`);
      } else if (duplicateMemoryIds.length > 0) {
        issues.push(`检测到 ${duplicateMemoryIds.length} 个跨目录重复记忆 ID（文件数 ${truthMemories.length}，唯一 ID ${truthUniqueMemories}，SQLite 已去重索引：${duplicateMemoryIds.slice(0, 3).join(', ')}）`);
      }
    } else if (truthUniqueMemories > 0 || truthCalls.length > 0) {
      dbOk = false;
      issues.push('SQLite 索引缺失但存在真相源文件，需重建索引');
    }
  } catch (err) {
    dbOk = false;
    issues.push(`SQLite 索引读取异常：${err.message}`);
  }

  // 3. Schema drift diagnostics
  const driftEntries = readJsonlSafe(paths.driftLogFile);
  if (driftEntries.length > 0) {
    issues.push(`检测到 ${driftEntries.length} 条 Hook 契约漂移记录（已安全降级处理）`);
  }

  // 4. Circuit breaker status
  const circuit = readJsonSafe(paths.circuitFile, { failures: 0, openUntil: 0, lastError: null });
  const now = Date.now();
  const circuitState = circuit.openUntil && now < circuit.openUntil ? 'OPEN' : 'CLOSED';
  if (circuitState === 'OPEN') {
    issues.push(`Fail-Open 熔断器当前处于 OPEN 状态（连续失败 ${circuit.failures} 次）`);
  }

  // 5. Deployed plugin bundle verification
  const requiredFiles = [
    'plugin.json',
    'hooks.json',
    'mcp_config.json',
    'rules/AGENTS.md',
    'skills/context-cache/SKILL.md',
    'dist/dashboard.html',
    'dist/monitor.html',
    'dist/steps.html',
    'dist/prompts.html',
    'bin/hub-monitor.mjs',
    'bin/hub-daemon.mjs',
    'src/standalone/daemon-server.mjs',
    'src/mcp/server.mjs',
    'src/adapters/antigravity/hook.mjs',
  ];
  const deployedExists = fs.existsSync(pluginDir);
  const missingDeployFiles = deployedExists
    ? requiredFiles.filter((rel) => {
        const stat = fs.statSync(path.join(pluginDir, rel), { throwIfNoEntry: false });
        return !stat?.isFile() || !stat.size;
      })
    : requiredFiles;
  const hasNodeModules = deployedExists && fs.existsSync(path.join(pluginDir, 'node_modules'));
  const deployManifest = deployedExists ? readJsonSafe(path.join(pluginDir, 'deploy-manifest.json'), null) : null;

  let uiSizeBytes = 0;
  let uiHasExternalLinks = false;
  const uiPath = path.join(pluginDir, 'dist', 'dashboard.html');
  if (!missingDeployFiles.includes('dist/dashboard.html')) {
    const html = fs.readFileSync(uiPath, 'utf8');
    uiSizeBytes = Buffer.byteLength(html, 'utf8');
    uiHasExternalLinks = /<(?:script|link)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(html);
  }

  let mcpConfigValid = true;
  let mcpConfigError = null;
  const mcpConfigPath = path.join(pluginDir, 'mcp_config.json');
  if (deployedExists && fs.existsSync(mcpConfigPath)) {
    try {
      const rawMcp = fs.readFileSync(mcpConfigPath, 'utf8');
      if (rawMcp.includes('{{SERVER_PATH}}')) {
        mcpConfigValid = false;
        mcpConfigError = 'mcp_config.json 仍包含未渲染占位符 {{SERVER_PATH}}';
      } else {
        const parsed = JSON.parse(rawMcp);
        const servers = parsed && typeof parsed === 'object' ? parsed.mcpServers : null;
        if (!servers || typeof servers !== 'object' || Object.keys(servers).length === 0) {
          mcpConfigValid = false;
          mcpConfigError = 'mcp_config.json 缺少有效的 mcpServers 配置';
        } else {
          const expected = path.join(pluginDir, 'src', 'mcp', 'server.mjs');
          const pointsHere = Object.values(servers).some((srv) =>
            typeof srv?.command === 'string' && srv.command.trim() && Array.isArray(srv.args) &&
            srv.args.some((arg) => typeof arg === 'string' && path.isAbsolute(arg) &&
              path.relative(expected, arg) === '')
          );
          if (!pointsHere) {
            mcpConfigValid = false;
            mcpConfigError = 'mcp_config.json 未指向当前安装目录的 src/mcp/server.mjs';
          }
        }
      }
    } catch (err) {
      mcpConfigValid = false;
      mcpConfigError = `mcp_config.json 解析失败：${err.message}`;
    }
  } else if (deployedExists) {
    mcpConfigValid = false;
    mcpConfigError = '缺少 mcp_config.json';
  }

  if (!deployedExists) {
    issues.push(`插件尚未部署至 ${formatDisplayPath(pluginDir)}`);
  } else {
    if (missingDeployFiles.length > 0) {
      issues.push(`部署目录缺少必要文件或文件为空：${missingDeployFiles.join(', ')}`);
    }
    if (!mcpConfigValid && mcpConfigError) {
      issues.push(mcpConfigError);
    }
    if (hasNodeModules) {
      issues.push('部署目录包含 node_modules（违反零运行时依赖规范）');
    }
    if (uiHasExternalLinks) {
      issues.push('单文件 UI 包含外部 script/link 链接（违反 MCP App CSP）');
    }
  }

  const healthy =
    dbOk &&
    circuitState === 'CLOSED' &&
    missingDeployFiles.length === 0 &&
    mcpConfigValid &&
    !hasNodeModules &&
    !uiHasExternalLinks;

  return {
    healthy,
    status: healthy ? 'healthy' : 'attention',
    version: deployManifest?.version || readPackageVersion(),
    dataDir: formatDisplayPath(paths.dataDir),
    pluginDir: formatDisplayPath(pluginDir),
    drift: {
      count: driftEntries.length,
      recent: driftEntries.slice(-5),
    },
    circuit: {
      state: circuitState,
      failures: Number(circuit.failures) || 0,
      threshold: 3,
      openUntil: circuit.openUntil || 0,
      lastError: circuit.lastError || null,
    },
    index: {
      ok: dbOk,
      truthMemories: truthUniqueMemories,
      truthRawMemoryFiles: truthMemories.length,
      duplicateMemoryIds,
      dbMemories,
      truthCalls: truthRawCallLines,
      truthUniqueCalls,
      truthRawCallLines,
      dbCalls,
    },
    deployment: {
      exists: deployedExists,
      missingFiles: missingDeployFiles,
      zeroNodeModules: !hasNodeModules,
      uiSizeBytes,
      uiUnder10MiB: uiSizeBytes > 0 && uiSizeBytes < 10 * 1024 * 1024,
      uiSelfContained: !uiHasExternalLinks,
      deployedAt: deployManifest?.deployedAt || deployManifest?.installedAt || null,
    },
    issues,
  };
}

/**
 * Reset circuit breaker back to CLOSED.
 */
export function resetCircuitBreaker(options = {}) {
  const paths = ensureDataDirs(options);
  atomicWriteJson(paths.circuitFile, { failures: 0, openUntil: 0, lastError: null, resetAt: new Date().toISOString() });
  return { state: 'CLOSED', failures: 0 };
}

/**
 * Export a sanitized JSON backup bundle of truth sources & config to <dataDir>/exports/.
 */
export function exportBackup(options = {}) {
  const paths = ensureDataDirs(options);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(paths.exportsDir, `context-cache-backup-${stamp}.json`);

  const memories = scanAllMemoryFiles(options).map((m) => redactObject(m));
  const calls = readJsonlSafe(paths.callsLogFile).map((c) => redactObject(c));
  const config = redactObject(readJsonSafe(paths.configFile, {}));
  const rawPrompts = readJsonSafe(paths.promptsFile, null);
  const prompts = rawPrompts ? redactObject(rawPrompts) : null;

  const payload = {
    exportedAt: new Date().toISOString(),
    version: readPackageVersion(),
    counts: {
      memories: memories.length,
      calls: calls.length,
      prompts: Array.isArray(prompts?.presets) ? prompts.presets.length : 0,
    },
    config,
    memories,
    calls,
    ...(prompts ? { prompts } : {}),
  };

  atomicWriteJson(outFile, payload);
  return {
    exportPath: outFile,
    displayPath: formatDisplayPath(outFile),
    counts: payload.counts,
  };
}

/**
 * Remove historical drift log lines whose unknown keys are now officially supported in KNOWN_KEYS.
 */
export function pruneResolvedDriftEntries(options = {}) {
  const paths = ensureDataDirs(options);
  if (!fs.existsSync(paths.driftLogFile)) {
    return { removed: 0, remaining: 0 };
  }
  const entries = readJsonlSafe(paths.driftLogFile);
  if (entries.length === 0) {
    return { removed: 0, remaining: 0 };
  }
  const kept = entries.filter((entry) => !isDriftEntryResolvedByKnownKeys(entry));
  const removed = entries.length - kept.length;
  if (removed > 0) {
    const content = kept.length > 0 ? `${kept.map((item) => JSON.stringify(item)).join('\n')}\n` : '';
    atomicWriteFile(paths.driftLogFile, content);
  }
  return { removed, remaining: kept.length };
}

/**
 * Self-healing repair: optionally resync historical telemetry, rebuild SQLite WAL+FTS5 index
 * from truth sources, prune resolved contract drift entries & reset circuit breaker.
 */
export async function repairLocalState(options = {}) {
  let telemetryResync = null;
  if (options.resyncTelemetry) {
    const mod = await import('./telemetry.mjs');
    if (typeof mod.resyncAllHistoricalTelemetry === 'function') {
      telemetryResync = await mod.resyncAllHistoricalTelemetry(options);
    }
  }
  const rebuild = telemetryResync?.rebuild || rebuildIndex(options);
  const driftPruned = pruneResolvedDriftEntries(options);
  const circuit = resetCircuitBreaker(options);
  const report = runDoctor(options);
  return {
    repaired: true,
    ...(telemetryResync ? { telemetryResync } : {}),
    rebuild,
    driftPruned,
    circuit,
    report,
  };
}
