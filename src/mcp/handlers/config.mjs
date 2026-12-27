import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../../core/config.mjs';
import { buildPopoutLaunchOpts } from '../../core/popout-server.mjs';
import { getI18nStatus } from '../../core/i18n/detector.mjs';
import { clearTelemetryCache } from '../../core/telemetry.mjs';
import { recordActiveSession } from '../../core/session-tracker.mjs';
import { restartAntigravity } from '../../core/client-restart.mjs';
import { checkForUpdate, applySelfUpdate } from '../../core/self-update.mjs';
import { getHooksModeStatus, setHooksMode, setRelayHookEnabled, restoreCustomHooksBackup } from '../../core/hooks-mode.mjs';
import {
  loadRelayConfig,
  saveRelayConfig,
  detectExternalRelayHook,
  resolveRelayPaths,
  readJsonSafe as readRelayJsonSafe,
} from '../../core/relay/engine.mjs';
import {
  getStandaloneMonitorStatus,
  getRuntimeWindowLockStatus,
  getNamedLockStatus,
  activateStandaloneMonitor,
  acquireSingleInstanceLock,
  isLockGuardUnavailableResult,
} from '../../core/standalone-lock.mjs';
import { getDataPaths } from '../../core/paths.mjs';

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
  if (isLockGuardUnavailableResult(lockRes)) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Windows lock guard unavailable (${lockRes.guardFailureReason || lockRes.reason}); refusing unprotected writer lock` }],
      structuredContent: {
        ok: false,
        code: 'LOCK_GUARD_UNAVAILABLE',
        reason: lockRes.reason || 'lock_guard_unavailable',
        guardFailureReason: lockRes.guardFailureReason || null,
        config: loadConfig(options),
        popoutStatus: {
          running: false,
          launched: false,
          managedBy: lockRes.ownerMode || 'unknown',
          activated: false,
          reason: lockRes.reason || 'lock_guard_unavailable',
        },
      },
    };
  }
  const ownerMode = lockRes?.ownerMode || lockRes?.existingLock?.mode || null;
  const act = activateStandaloneMonitor(lockRes?.existingLock);
  if (ownerMode === 'standalone' || ownerMode === 'daemon_v2') {
    return toolOk(ownerMode === 'daemon_v2' ? 'managed_by_daemon_v2' : 'managed_by_standalone', {
      config: loadConfig(options),
      popoutStatus: {
        running: false,
        launched: false,
        managedBy: ownerMode,
        activated: act.activated,
        reason: ownerMode === 'daemon_v2' ? 'managed_by_daemon_v2' : 'managed_by_standalone',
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

const R2_SHARED_CONFIG_KEYS = new Set([
  'theme',
  'language',
  'contextWarningPct',
  'pollIntervalMs',
  'idlePollIntervalMs',
  'cnyPerUsd',
  'modelLimits',
  'customModelLimits',
]);

function extractR2OwnedConfigFields(patch = {}) {
  const sharedFields = [];
  if (!patch || typeof patch !== 'object') return sharedFields;
  for (const k of Object.keys(patch)) {
    if (R2_SHARED_CONFIG_KEYS.has(k)) sharedFields.push(k);
  }
  if (patch.alerts && typeof patch.alerts === 'object' && patch.alerts.contextWarningPct !== undefined) {
    sharedFields.push('alerts.contextWarningPct');
  }
  if (patch.pricing && typeof patch.pricing === 'object') {
    if (patch.pricing.cnyPerUsd !== undefined) sharedFields.push('pricing.cnyPerUsd');
    if (patch.pricing.models !== undefined) sharedFields.push('pricing.models');
  }
  if (patch.popout && typeof patch.popout === 'object') {
    for (const pk of ['windowMode', 'size', 'position', 'miniBarPosition', 'orbPosition', 'alwaysOnTop', 'maximized', 'miniBarModules', 'miniBarWidth']) {
      if (patch.popout[pk] !== undefined) sharedFields.push(`popout.${pk}`);
    }
  }
  return sharedFields;
}

function shouldRouteToR2Desktop({ options, monitorProxy }) {
  if (options?.useR2Desktop === true) return true;
  if (!monitorProxy) return false;
  const dp = getDataPaths(options);
  if (getNamedLockStatus(dp.desktopWindowLockFile).running) return true;
  const rt = getRuntimeWindowLockStatus(options);
  if (rt.running && rt.mode === 'daemon_v2') return true;
  if (rt.running && (rt.mode === 'standalone' || rt.mode === 'legacy_popout')) return false;
  // Default production path when monitorProxy is wired: unified R2 desktop supervisor
  return true;
}

function unwrapProxySc(resp) {
  return resp?.structuredContent && typeof resp.structuredContent === 'object' ? resp.structuredContent : { ok: false, error: 'Invalid proxy response' };
}

export async function handleConfigManage(args, { options, popout, monitorProxy = null, invalidateActiveConvCache, clearUiHtmlCache }) {
  if (args.action === 'get') {
    let popoutStatus = popout.getStatus();
    if (monitorProxy && shouldRouteToR2Desktop({ options, monitorProxy })) {
      const ds = unwrapProxySc(await monitorProxy.handle({ action: 'desktop_status' }));
      if (ds.ok) {
        popoutStatus = {
          ...popoutStatus,
          running: Boolean(ds.desktopOpen),
          windowOpen: Boolean(ds.desktopOpen),
          hostPid: ds.hostPid ?? null,
          windowMode: ds.windowMode || null,
          managedBy: 'hub-desktop-host',
          daemonHealthy: Boolean(ds.daemonHealthy),
          daemonPid: ds.daemonPid ?? null,
        };
      }
    }
    return toolOk('ok', {
      config: loadConfig(options),
      defaults: getEditableDefaults(),
      popoutStatus,
      patchSummary: getPatchSummary(options),
    });
  }
  if (args.action === 'update') {
    const patch = args.patch || {};
    const r2Owned = extractR2OwnedConfigFields(patch);
    // Rev.1 §15: Guard R2 single source of truth — do not let legacy config.json silently diverge when hub-daemon is live!
    if (monitorProxy && r2Owned.length > 0) {
      const health = await monitorProxy.client.health({ autoStart: false }).catch(() => ({ ok: false }));
      if (health?.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'USE_MONITOR_PREFS_CAS', fields: r2Owned }) }],
          structuredContent: {
            ok: false,
            statusCode: 409,
            code: 'USE_MONITOR_PREFS_CAS',
            fields: r2Owned,
            error: `Shared/desktop monitor fields (${r2Owned.join(', ')}) are owned by hub-daemon monitor/v2/prefs.json; update via app_monitor_rpc prefs with baseFieldRevs.`,
          },
        };
      }
    }
    const next = saveConfig(patch, options);
    clearTelemetryCache();
    let popoutStatus = popout.getStatus();
    if (patch?.popout && Object.prototype.hasOwnProperty.call(patch.popout, 'enabled') && !next.popout?.enabled) {
      cancelLegacyWindowLaunch(popout);
      await popout.stop({ userClosed: true });
      releaseLegacyWindowLock(popout);
      if (monitorProxy && shouldRouteToR2Desktop({ options, monitorProxy })) {
        const closed = unwrapProxySc(await monitorProxy.handle({ action: 'close_desktop' }));
        popoutStatus = {
          running: false,
          windowOpen: false,
          closed: Boolean(closed.closed),
          managedBy: 'hub-desktop-host',
        };
      } else {
        popoutStatus = popout.getStatus();
      }
    }
    return toolOk('updated', {
      config: next,
      defaults: getEditableDefaults(),
      popoutStatus,
      patchSummary: getPatchSummary(options),
    });
  }
  if (args.action === 'open_popout') {
    if (monitorProxy && shouldRouteToR2Desktop({ options, monitorProxy })) {
      const opened = unwrapProxySc(
        await monitorProxy.handle({
          action: 'open_desktop',
          payload: {
            mode: args.mode === 'console' || args.mode === 'minibar' || args.mode === 'orb' ? args.mode : null,
          },
        })
      );
      if (opened.ok) {
        return toolOk(opened.focused ? 'already_running' : 'launched', {
          config: loadConfig(options),
          popoutStatus: {
            running: Boolean(opened.opened || opened.focused),
            windowOpen: Boolean(opened.opened || opened.focused),
            launched: Boolean(opened.opened),
            focused: Boolean(opened.focused),
            hostPid: opened.hostPid ?? null,
            managedBy: opened.managedBy || 'hub-desktop-host',
            reason: opened.reason || null,
          },
        });
      }
      if (opened.code === 'LEGACY_WRITER_ACTIVE') {
        return toolOk('managed_by_standalone', {
          config: loadConfig(options),
          popoutStatus: {
            running: false,
            launched: false,
            managedBy: opened.ownerMode || 'standalone',
            activated: Boolean(opened.activated),
            existingPid: opened.existingPid ?? null,
            reason: opened.code,
          },
        });
      }
      return toolOk('launch_failed', {
        config: loadConfig(options),
        popoutStatus: {
          running: false,
          launched: false,
          managedBy: 'hub-desktop-host',
          code: opened.code || 'DESKTOP_LAUNCH_FAILED',
          error: opened.error || 'Failed to launch desktop supervisor',
        },
      });
    }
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
    const legacyStatus = await popout.stop({ userClosed: true });
    releaseLegacyWindowLock(popout);
    if (monitorProxy && shouldRouteToR2Desktop({ options, monitorProxy })) {
      const closed = unwrapProxySc(await monitorProxy.handle({ action: 'close_desktop' }));
      return toolOk('closed', {
        config: loadConfig(options),
        popoutStatus: {
          running: false,
          windowOpen: false,
          closed: Boolean(closed.closed),
          managedBy: 'hub-desktop-host',
          reason: closed.reason || closed.code || null,
        },
      });
    }
    const next = saveConfig({ popout: { enabled: false } }, options);
    return toolOk('closed', { config: next, popoutStatus: legacyStatus });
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
    if (monitorProxy && shouldRouteToR2Desktop({ options, monitorProxy })) {
      const ds = unwrapProxySc(await monitorProxy.handle({ action: 'desktop_status' }));
      let focusedOrOpened = false;
      if (args.relaunchPopout && !args.dryRun && ds.desktopOpen) {
        const focused = unwrapProxySc(await monitorProxy.handle({ action: 'open_desktop' }));
        focusedOrOpened = Boolean(focused.ok);
      }
      return toolOk(
        args.relaunchPopout && ds.desktopOpen ? 'managed_by_daemon_v2' : 'reloaded',
        {
          ok: true,
          mode: args.relaunchPopout && ds.desktopOpen ? 'managed_by_daemon_v2' : 'reload',
          managedBy: 'hub-desktop-host',
          focused: focusedOrOpened,
          clearedCaches: true,
          config: cfg,
          popoutStatus: {
            running: Boolean(ds.desktopOpen),
            windowOpen: Boolean(ds.desktopOpen),
            hostPid: ds.hostPid ?? null,
            managedBy: 'hub-desktop-host',
            daemonHealthy: Boolean(ds.daemonHealthy),
          },
        }
      );
    }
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
  if (args.action === 'get_hooks_mode') {
    const res = getHooksModeStatus(options);
    return toolOk(res.detectedMode, res);
  }
  if (args.action === 'set_hooks_mode') {
    const res = setHooksMode({
      mode: args.mode,
      confirm: args.confirm === true,
      overwriteCustom: args.overwriteCustom === true,
      options,
    });
    if (!res.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: res.error || res.code }],
        structuredContent: res,
      };
    }
    return toolOk(`hooks_mode:${res.mode}`, res);
  }
  if (args.action === 'restore_custom_hooks') {
    const res = restoreCustomHooksBackup({
      backupPath: args.backupPath || null,
      confirm: args.confirm === true,
      options,
    });
    if (!res.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: res.error || res.code }],
        structuredContent: res,
      };
    }
    return toolOk('custom_hooks_restored', res);
  }
  if (args.action === 'get_relay_config') {
    const relayCfg = loadRelayConfig(options);
    const hooksSt = getHooksModeStatus(options);
    const ext = detectExternalRelayHook(options);
    const { chainsPath } = resolveRelayPaths(options);
    const chainsRaw = readRelayJsonSafe(chainsPath);
    const chainsCount = chainsRaw?.byConversation ? Object.keys(chainsRaw.byConversation).length : 0;
    return toolOk('ok', {
      ok: true,
      experimental: true,
      config: relayCfg,
      hooksEnabled: Boolean(hooksSt.relayEnabled),
      externalConflict: ext,
      chainsCount,
      hooksFile: hooksSt.hooksFile,
    });
  }
  if (args.action === 'update_relay_config') {
    if (args.patch !== undefined && (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch))) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'INVALID_ARGUMENT: patch must be a plain object' }],
        structuredContent: {
          ok: false,
          statusCode: 400,
          code: 'INVALID_ARGUMENT',
          error: 'patch 必须为 JSON 对象。',
        },
      };
    }
    const patch = args.patch ? { ...args.patch } : {};
    delete patch.allowExternalHookOverride;
    const hasEnabled = Object.prototype.hasOwnProperty.call(patch, 'enabled');
    if (hasEnabled && typeof patch.enabled !== 'boolean') {
      return {
        isError: true,
        content: [{ type: 'text', text: 'INVALID_ARGUMENT: patch.enabled must be a boolean' }],
        structuredContent: {
          ok: false,
          statusCode: 400,
          code: 'INVALID_ARGUMENT',
          error: 'patch.enabled 必须为严格布尔值（true 或 false）。',
        },
      };
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'excludeSubagents') && typeof patch.excludeSubagents !== 'boolean') {
      return {
        isError: true,
        content: [{ type: 'text', text: 'INVALID_ARGUMENT: patch.excludeSubagents must be a boolean' }],
        structuredContent: {
          ok: false,
          statusCode: 400,
          code: 'INVALID_ARGUMENT',
          error: 'patch.excludeSubagents 必须为严格布尔值。',
        },
      };
    }
    for (const flagName of ['confirm', 'force', 'overwriteCustom']) {
      if (args[flagName] !== undefined && typeof args[flagName] !== 'boolean') {
        return {
          isError: true,
          content: [{ type: 'text', text: `INVALID_ARGUMENT: ${flagName} must be a boolean` }],
          structuredContent: {
            ok: false,
            statusCode: 400,
            code: 'INVALID_ARGUMENT',
            error: `${flagName} 必须为严格布尔值。`,
          },
        };
      }
    }

    const current = loadRelayConfig(options);
    const ext = detectExternalRelayHook(options);
    const confirm = args.confirm === true;
    const force = args.force === true;
    const overwriteCustom = args.overwriteCustom === true;
    const targetEnabled = hasEnabled ? patch.enabled : current.enabled === true;
    const togglingEnable = hasEnabled && targetEnabled !== (current.enabled === true);

    if (hasEnabled && targetEnabled === true && !confirm) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'CONFIRM_REQUIRED: confirm: true is required to enable experimental auto-relay' }],
        structuredContent: {
          ok: false,
          statusCode: 400,
          code: 'CONFIRM_REQUIRED',
          error: '启用实验性自动接力需要显式确认（confirm: true）。',
        },
      };
    }
    if (hasEnabled && targetEnabled === true && ext.externalDetected && !force) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'EXTERNAL_RELAY_HOOK_DETECTED' }],
        structuredContent: {
          ok: false,
          statusCode: 409,
          code: 'EXTERNAL_RELAY_HOOK_DETECTED',
          error: `检测到全局 hooks.json 已存在外部接力 Hook（${ext.externalHookNames.join(', ')}）。为防双重触发，请先停用外部 Hook 或仅使用只读接力链观测。`,
          externalConflict: ext,
        },
      };
    }

    if (hasEnabled) {
      patch.allowExternalHookOverride = targetEnabled === true && ext.externalDetected && force;
    }
    if (patch.language === undefined) {
      const hubCfg = loadConfig(options);
      patch.language = hubCfg?.uiLanguage === 'en' ? 'en-US' : 'zh-CN';
    }

    let hookRes = null;
    if (togglingEnable || hasEnabled) {
      hookRes = setRelayHookEnabled({
        enabled: targetEnabled,
        confirm: true,
        overwriteCustom,
        options,
      });
      if (!hookRes.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: hookRes.error || hookRes.code }],
          structuredContent: hookRes,
        };
      }
    }
    const saved = saveRelayConfig(patch, options);
    const hooksSt = getHooksModeStatus(options);
    return toolOk(saved.enabled ? 'relay_enabled' : 'relay_updated', {
      ok: true,
      experimental: true,
      config: saved,
      hooksEnabled: Boolean(hooksSt.relayEnabled),
      externalConflict: ext,
      reloadRequired: Boolean(hookRes?.reloadRequired),
      reloadHint: hookRes?.reloadHint || null,
      hooksFile: hooksSt.hooksFile,
    });
  }
  return toolErr(`Unsupported config action: ${args.action}`);
}
