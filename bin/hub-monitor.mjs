#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDataPaths } from '../src/core/paths.mjs';
import { loadConfig, evaluateCallPricing } from '../src/core/config.mjs';
import { PopoutServerManager } from '../src/core/popout-server.mjs';
import { evaluateCacheDiagnostics } from '../src/core/telemetry/sync-engine.mjs';
import {
  acquireSingleInstanceLock,
  activateStandaloneMonitor,
  STANDALONE_FOCUS_EVENT_PREFIX,
} from '../src/core/standalone-lock.mjs';
import { createMonitorService } from '../src/standalone/monitor-service.mjs';
import { createStandaloneToolHandler, STANDALONE_OFFLINE_CSP } from '../src/standalone/http-api.mjs';
import { analyzeGrowthBatch } from '../src/standalone/growth-analyzer.mjs';
import { readHandoffContext } from '../src/standalone/handoff-reader.mjs';
import { queryVaultReadonly } from '../src/standalone/vault-readonly.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseCliArgs(argv) {
  const opts = {
    headless: false,
    once: false,
    noWindow: false,
    mode: null,
    dataDir: null,
    appDataDir: null,
    configDir: null,
    conversationId: null,
    background: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--headless') opts.headless = true;
    else if (a === '--once') opts.once = true;
    else if (a === '--no-window') opts.noWindow = true;
    else if (a === '--background') opts.background = true;
    else if (a.startsWith('--mode=')) opts.mode = a.slice(7);
    else if (a.startsWith('--data-dir=')) opts.dataDir = a.slice(11);
    else if (a === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (a.startsWith('--app-data-dir=')) opts.appDataDir = a.slice(15);
    else if (a === '--app-data-dir' && argv[i + 1]) opts.appDataDir = argv[++i];
    else if (a.startsWith('--config-dir=')) opts.configDir = a.slice(13);
    else if (a === '--config-dir' && argv[i + 1]) opts.configDir = argv[++i];
    else if (a.startsWith('--conversation=')) opts.conversationId = a.slice(15);
    else if (a === '--conversation' && argv[i + 1]) opts.conversationId = argv[++i];
  }
  return opts;
}

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version || '1.7.3';
  } catch {
    return '1.7.3';
  }
}

function loadMonitorHtml() {
  const htmlPath = path.join(PROJECT_ROOT, 'dist', 'monitor.html');
  if (!fs.existsSync(htmlPath)) {
    return '<!DOCTYPE html><html><body><p>dist/monitor.html missing. Run npm run build:monitor.</p></body></html>';
  }
  return fs.readFileSync(htmlPath, 'utf8');
}

function createService(pathOpts) {
  let readonlyCfg = null;
  try {
    readonlyCfg = loadConfig(pathOpts);
  } catch {
    readonlyCfg = null;
  }
  return createMonitorService({
    ...pathOpts,
    growthAnalyzer: analyzeGrowthBatch,
    handoffReader: readHandoffContext,
    cacheDiagnosticsFn: evaluateCacheDiagnostics,
    vaultReadonlyFn: queryVaultReadonly,
    // 4-state pricing contract (R1A-08): unconfigured | free | priced | partial
    modelPricingFn: (args) => evaluateCallPricing(args, readonlyCfg || undefined),
  });
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const version = readVersion();
  const pathOpts = {};
  if (opts.dataDir) pathOpts.dataDir = path.resolve(opts.dataDir);
  if (opts.appDataDir) pathOpts.appDataDir = path.resolve(opts.appDataDir);
  if (opts.configDir) pathOpts.configDir = path.resolve(opts.configDir);

  const lockRes = acquireSingleInstanceLock({ ...pathOpts, version });
  if (!lockRes.acquired) {
    const act = activateStandaloneMonitor(lockRes.existingLock);
    console.log(
      JSON.stringify({
        ok: true,
        alreadyRunning: true,
        ownerMode: lockRes.ownerMode || lockRes.existingLock?.mode || 'standalone',
        activated: act.activated,
        reason: lockRes.reason || act.reason,
        existingPid: lockRes.existingLock?.pid ?? null,
      })
    );
    process.exit(0);
  }

  const service = createService(pathOpts);
  let popout = null;
  let shuttingDown = false;

  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (popout) await popout.stop({ userClosed: true });
    } catch {
      // ignore
    }
    try {
      service.stop();
    } catch {
      // ignore
    }
    lockRes.release();
    process.exit(exitCode);
  };

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  try {
    if (opts.headless && opts.once) {
      service.start({ backfill: false });
      const snap = await service.getSnapshot(opts.conversationId ? { conversationId: opts.conversationId } : {});
      console.log(
        JSON.stringify({
          ok: true,
          mode: 'headless-once',
          version,
          isolated: true,
          conversationCount: snap.sessionCount,
          current: snap.current
            ? {
                conversationId: snap.current.conversationId,
                requests: snap.current.requestCount,
                peakContextTokens: snap.current.peakContextTokens,
                timingQuality: snap.current.timingQuality,
                pricingStatus: snap.current.pricingStatus,
                weightedCacheRate: snap.current.weightedCacheRate,
              }
            : null,
          stats: snap.storeStats,
        })
      );
      await shutdown(0);
      return;
    }

    service.start({ backfill: true });
    const dataPaths = getDataPaths(pathOpts);
    const toolHandler = createStandaloneToolHandler(service);
    const prefs = service.getPrefs();
    const initialMode =
      opts.mode === 'console' || opts.mode === 'minibar' || opts.mode === 'orb'
        ? opts.mode
        : prefs.popout?.windowMode || 'console';

    popout = new PopoutServerManager({
      getHtml: loadMonitorHtml,
      handleAppTool: toolHandler,
      getActiveConversationId: () => service.getPrefs().pinnedConversationId || null,
      dataDir: dataPaths.dataDir,
      userDataDir: dataPaths.standaloneWebView2Dir,
      focusEventPrefix: STANDALONE_FOCUS_EVENT_PREFIX,
      windowTitle: 'Antigravity Hub Monitor',
      cspHeader: STANDALONE_OFFLINE_CSP,
      onHostState: (patch) => {
        service.managePrefs({ action: 'update', patch: { popout: patch } }).catch(() => {});
      },
      onHostReady: (hostPid) => {
        if (hostPid) {
          lockRes.update({
            hostPid,
            focusEventName: `${STANDALONE_FOCUS_EVENT_PREFIX}${hostPid}`,
          });
        }
      },
      onHostClosed: () => {
        if (!opts.background) shutdown(0);
      },
      onAutoStop: () => {
        if (!opts.background) shutdown(0);
      },
    });

    if (opts.noWindow || opts.headless) {
      const st = await popout.start();
      console.log(
        JSON.stringify({
          ok: true,
          mode: 'headless-server',
          version,
          port: st.port,
          isolated: true,
          watcher: service.watcher.getStatus(),
        })
      );
      return;
    }

    const launchRes = await popout.launchWindow({
      windowMode: initialMode,
      size: prefs.popout?.size || '560x760',
      position: prefs.popout?.position || null,
      miniBarPosition: prefs.popout?.miniBarPosition || null,
      orbPosition: prefs.popout?.orbPosition || null,
      alwaysOnTop: prefs.popout?.alwaysOnTop !== false,
      maximized: Boolean(prefs.popout?.maximized),
      theme: prefs.theme === 'dark' ? 'dark' : 'light',
    });

    if (!launchRes.launched) {
      console.error(JSON.stringify({ ok: false, error: launchRes.lastHostError || 'Failed to launch window' }));
      await shutdown(1);
    }
  } catch (err) {
    console.error(err?.stack || err?.message || String(err));
    await shutdown(1);
  }
}

main();
