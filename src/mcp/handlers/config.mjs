import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../../core/config.mjs';
import { buildPopoutLaunchOpts } from '../../core/popout-server.mjs';
import { getI18nStatus } from '../../core/i18n/detector.mjs';
import { clearTelemetryCache } from '../../core/telemetry.mjs';
import { recordActiveSession } from '../../core/session-tracker.mjs';
import { restartAntigravity } from '../../core/client-restart.mjs';
import { checkForUpdate, applySelfUpdate } from '../../core/self-update.mjs';
import {
  getStandaloneMonitorStatus,
  getRuntimeWindowLockStatus,
  activateStandaloneMonitor,
  acquireSingleInstanceLock,
} from '../../core/standalone-lock.mjs';

const legacyWindowLocks = new WeakMap();
const legacyLaunchInFlight = new WeakMap();

export function cancelLegacyWindowLaunch(popout) {
  if (!popout) return;
  const active = legacyLaunchInFlight.get(popout);
  if (active) {
    active.cancelled = true;
    legacyLaunchInFlight.delete(popout);
  }
}

export function hasLegacyWindowLock(popout) {
  return Boolean(popout && legacyWindowLocks.has(popout));
}

export function releaseLegacyWindowLock(popout, expectedHandle = null) {
  if (!popout) return false;
  const handle = legacyWindowLocks.get(popout);
  if (!handle) return false;
  if (expectedHandle && handle !== expectedHandle) return false;
  legacyWindowLocks.delete(popout);
  try {
    handle.release();
  } catch {
    // ignore
  }
  return true;
}

export function acquireLegacyWindowLock(popout, options = {}, status = {}) {
  if (!popout) {
    return { acquired: false, ownerMode: null, existingLock: null, reason: 'missing_popout' };
  }
  const existing = legacyWindowLocks.get(popout);
  if (existing) {
    if (status?.hostPid) {
      existing.update({
        hostPid: status.hostPid,
        focusEventName: `Local\\ContextCacheFocus_${status.hostPid}`,
      });
    }
    return { acquired: true, reused: true, lock: existing.lock, handle: existing };
  }
  const acquired = acquireSingleInstanceLock({
    ...options,
    mode: 'legacy_popout',
    hostPid: status?.hostPid ?? null,
    focusEventName: status?.hostPid ? `Local\\ContextCacheFocus_${status.hostPid}` : null,
  });
  if (acquired.acquired) {
    legacyWindowLocks.set(popout, acquired);
  }
  return acquired;
}

export function updateLegacyWindowLockHost(popout, options = {}, hostPid = null, expectedHandle = null) {
  if (!popout) return { acquired: false, reason: 'missing_popout' };
  const validHostPid = Number.isInteger(Number(hostPid)) && Number(hostPid) > 0 ? Number(hostPid) : null;
  const existing = legacyWindowLocks.get(popout);
  if (expectedHandle && existing !== expectedHandle) {
    return { acquired: false, reason: 'lock_replaced' };
  }
  if (existing) {
    existing.update({
      hostPid: validHostPid,
      focusEventName: validHostPid ? `Local\\ContextCacheFocus_${validHostPid}` : null,
    });
    return { acquired: true, reused: true, lock: existing.lock };
  }
  if (expectedHandle) {
    return { acquired: false, reason: 'lock_released' };
  }
  return acquireLegacyWindowLock(popout, options, { hostPid: validHostPid });
}

function buildLockRefusalResponse(lockRes, options, { reasonFallback = 'legacy_popout_active' } = {}) {
  const ownerMode = lockRes?.ownerMode || lockRes?.existingLock?.mode || null;
  const act = activateStandaloneMonitor(lockRes?.existingLock);
  if (ownerMode === 'standalone') {
    return toolOk('managed_by_standalone', {
      config: loadConfig(options),
      popoutStatus: {
        running: false,
        launched: false,
        managedBy: 'standalone',
        activated: act.activated,
        reason: 'managed_by_standalone',
      },
    });
  }
  return toolOk('already_running', {
    config: loadConfig(options),
    popoutStatus: {
      running: ownerMode === 'legacy_popout',
      launched: false,
      managedBy: ownerMode || 'unknown',
      activated: act.activated,
      reason: lockRes?.reason || reasonFallback,
    },
  });
}

function getPatchSummary(options = {}) {
  try {
    const st = getI18nStatus(options);
    const status = st?.status || 'unknown';
    return {
      status,
      patched: status === 'patched_by_console' || status === 'patched_by_other',
      outdated: status === 'outdated_after_update',
      hasCleanBackup: Boolean(st?.hasCleanBackup),
      installedVersion: st?.installedVersion || null,
    };
  } catch {
    return {
      status: 'unknown',
      patched: false,
      outdated: false,
      hasCleanBackup: false,
      installedVersion: null,
    };
  }
}

function getEditableDefaults() {
  return {
    modelLimits: structuredClone(DEFAULT_CONFIG.modelLimits),
    pricing: structuredClone(DEFAULT_CONFIG.pricing),
    alerts: structuredClone(DEFAULT_CONFIG.alerts),
    sessionStartBudgetTokens: DEFAULT_CONFIG.sessionStartBudgetTokens,
    kvCache: structuredClone(DEFAULT_CONFIG.kvCache),
    cnyPerUsd: DEFAULT_CONFIG.cnyPerUsd,
  };
}

function toolOk(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function toolErr(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: String(message || 'Unknown error') }],
  };
}

export async function handleConfigManage(args, { options, popout, invalidateActiveConvCache, clearUiHtmlCache }) {
  if (args.action === 'get') {
    return toolOk('ok', {
      config: loadConfig(options),
      defaults: getEditableDefaults(),
      popoutStatus: popout.getStatus(),
      patchSummary: getPatchSummary(options),
    });
  }
  if (args.action === 'update') {
    const next = saveConfig(args.patch || {}, options);
    clearTelemetryCache();
    if (args.patch?.popout && Object.prototype.hasOwnProperty.call(args.patch.popout, 'enabled') && !next.popout?.enabled) {
      cancelLegacyWindowLaunch(popout);
      await popout.stop({ userClosed: true });
      releaseLegacyWindowLock(popout);
    }
    return toolOk('updated', {
      config: next,
      defaults: getEditableDefaults(),
      popoutStatus: popout.getStatus(),
      patchSummary: getPatchSummary(options),
    });
  }
  if (args.action === 'open_popout') {
    if (legacyLaunchInFlight.has(popout)) {
      const existingLock = getRuntimeWindowLockStatus(options);
      const act = activateStandaloneMonitor(existingLock.lock);
      return toolOk('already_running', {
        config: loadConfig(options),
        popoutStatus: {
          running: false,
          launched: false,
          managedBy: existingLock.mode || 'legacy_popout',
          activated: act.activated,
          reason: 'launch_in_progress',
        },
      });
    }
    const lockRes = acquireLegacyWindowLock(popout, options);
    if (!lockRes.acquired) {
      return buildLockRefusalResponse(lockRes, options);
    }
    const ownedLockHandle = !lockRes.reused ? lockRes : null;
    const lockHandle = lockRes.handle || lockRes;
    const cfg = loadConfig(options);
    if (!cfg.popout?.enabled) {
      saveConfig({ popout: { enabled: true } }, options);
    }
    const launchAttempt = { cancelled: false };
    legacyLaunchInFlight.set(popout, launchAttempt);
    try {
      const status = await popout.launchWindow(
        buildPopoutLaunchOpts(cfg, {
          theme: args.theme === 'dark' ? 'dark' : 'light',
          forceNew: Boolean(args.forceNew),
        })
      );
      if (launchAttempt.cancelled || status?.cancelled) {
        if (ownedLockHandle) {
          releaseLegacyWindowLock(popout, ownedLockHandle);
        }
        return toolOk('launch_failed', {
          config: loadConfig(options),
          popoutStatus: {
            ...(status && typeof status === 'object' ? status : {}),
            running: false,
            windowOpen: false,
            launched: false,
            reused: false,
            cancelled: true,
            reason: 'cancelled',
          },
        });
      }
      if (status?.launched || status?.running) {
        if (status?.hostPid) {
          updateLegacyWindowLockHost(popout, options, status.hostPid, lockHandle);
        }
        return toolOk('launched', { config: loadConfig(options), popoutStatus: status });
      }
      if (ownedLockHandle) {
        releaseLegacyWindowLock(popout, ownedLockHandle);
      }
      return toolOk('launch_failed', { config: loadConfig(options), popoutStatus: status || { running: false, launched: false } });
    } catch (err) {
      if (ownedLockHandle) {
        releaseLegacyWindowLock(popout, ownedLockHandle);
      }
      throw err;
    } finally {
      if (legacyLaunchInFlight.get(popout) === launchAttempt) {
        legacyLaunchInFlight.delete(popout);
      }
    }
  }
  if (args.action === 'close_popout') {
    cancelLegacyWindowLaunch(popout);
    const status = await popout.stop({ userClosed: true });
    releaseLegacyWindowLock(popout);
    const next = saveConfig({ popout: { enabled: false } }, options);
    return toolOk('closed', { config: next, popoutStatus: status });
  }
  if (args.action === 'set_active_session') {
    const convId = String(args.conversationId || '').trim();
    if (!convId) {
      return toolErr('conversationId is required for set_active_session');
    }
    const activeSession = recordActiveSession(
      {
        conversationId: convId,
        projectDir: args.projectDir || '',
        source: 'ui_sync',
        event: 'ui_select',
      },
      options
    );
    invalidateActiveConvCache(convId);
    return toolOk('synced', { activeSession });
  }
  if (args.action === 'restart_plugin') {
    clearTelemetryCache();
    invalidateActiveConvCache?.('');
    clearUiHtmlCache?.();
    const cfg = loadConfig(options);
    const status = popout?.getStatus ? popout.getStatus() : { running: false };
    const standaloneStatus = getStandaloneMonitorStatus(options);
    const shouldRelaunch = Boolean(args.relaunchPopout) && Boolean(status.running) && !args.dryRun && !standaloneStatus.running;
    if (Boolean(args.relaunchPopout) && standaloneStatus.running) {
      activateStandaloneMonitor(standaloneStatus.lock);
    }
    if (shouldRelaunch) {
      const theme = args.theme === 'dark' ? 'dark' : 'light';
      const timer = setTimeout(() => {
        void (async () => {
          const liveStandalone = getStandaloneMonitorStatus(options);
          if (liveStandalone.running) {
            activateStandaloneMonitor(liveStandalone.lock);
            return;
          }
          cancelLegacyWindowLaunch(popout);
          try {
            await popout.stop({ userClosed: false });
          } catch {
            /* ignore stop error during relaunch */
          }
          releaseLegacyWindowLock(popout);
          const lockRes = acquireLegacyWindowLock(popout, options);
          if (!lockRes.acquired) {
            activateStandaloneMonitor(lockRes.existingLock);
            return;
          }
          const ownedLockHandle = !lockRes.reused ? lockRes : null;
          const lockHandle = lockRes.handle || lockRes;
          const launchAttempt = { cancelled: false };
          legacyLaunchInFlight.set(popout, launchAttempt);
          try {
            const latestCfg = loadConfig(options);
            const nextStatus = await popout.launchWindow(
              buildPopoutLaunchOpts(latestCfg, {
                theme,
                forceNew: true,
              })
            );
            if (launchAttempt.cancelled || nextStatus?.cancelled) {
              if (ownedLockHandle) {
                releaseLegacyWindowLock(popout, ownedLockHandle);
              }
              return;
            }
            if (nextStatus?.launched || nextStatus?.running) {
              if (nextStatus?.hostPid) {
                updateLegacyWindowLockHost(popout, options, nextStatus.hostPid, lockHandle);
              }
            } else if (ownedLockHandle) {
              releaseLegacyWindowLock(popout, ownedLockHandle);
            }
          } catch {
            if (ownedLockHandle) {
              releaseLegacyWindowLock(popout, ownedLockHandle);
            }
            /* ignore relaunch error */
          } finally {
            if (legacyLaunchInFlight.get(popout) === launchAttempt) {
              legacyLaunchInFlight.delete(popout);
            }
          }
        })();
      }, 140);
      timer.unref?.();
    }
    return toolOk(
      shouldRelaunch ? 'restarting_plugin' : standaloneStatus.running && args.relaunchPopout ? 'managed_by_standalone' : 'reloaded',
      {
        ok: true,
        mode: shouldRelaunch ? 'relaunch_popout' : standaloneStatus.running && args.relaunchPopout ? 'managed_by_standalone' : 'reload',
        managedBy: standaloneStatus.running ? 'standalone' : undefined,
        clearedCaches: true,
        config: cfg,
        popoutStatus: status,
      }
    );
  }
  if (args.action === 'restart_antigravity') {
    const restartOpts = {
      ...options,
      dryRun: Boolean(args.dryRun),
    };
    if (typeof args.installDir === 'string' && args.installDir.trim()) {
      restartOpts.installDir = args.installDir.trim();
    }
    const res = restartAntigravity(restartOpts);
    return toolOk(res.message, res);
  }
  if (args.action === 'check_update') {
    const res = await checkForUpdate(options);
    return toolOk(res.ok ? 'checked' : res.message || 'check_failed', res);
  }
  if (args.action === 'apply_update') {
    cancelLegacyWindowLaunch(popout);
    try {
      await popout.stop();
    } catch {
      /* best-effort release of floating window before directory swap */
    }
    releaseLegacyWindowLock(popout);
    const res = await applySelfUpdate({
      ...options,
      force: Boolean(args.force),
    });
    return toolOk(res.message || res.status || 'done', res);
  }
  return toolErr(`Unsupported config action: ${args.action}`);
}
