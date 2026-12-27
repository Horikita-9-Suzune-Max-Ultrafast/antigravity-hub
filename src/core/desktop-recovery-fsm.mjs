/**
 * C-12: Explicit 6-state desktop recovery FSM with hard DEGRADED_EXHAUSTED latch.
 *
 * State precedence:
 *   EXITING > USER_SHUTDOWN > PAUSED_MAINTENANCE > DEGRADED_EXHAUSTED > RECOVERING > RUNNING
 *
 * Rules:
 *  - Bounded backoff retries (default [1000, 3000, 8000]ms) within rolling 60s window.
 *  - Once 3 retries are exhausted in window -> DEGRADED_EXHAUSTED (hard latch).
 *  - Even after the 60s rolling window expires, DEGRADED_EXHAUSTED MUST NOT auto-retry
 *    or auto-leave; only explicit manualRetry() (or maintenance/shutdown/exit) can transition out.
 *  - PAUSED_MAINTENANCE pauses recovery without consuming retry budget.
 *  - USER_SHUTDOWN and EXITING are terminal and block all future recovery attempts.
 */

export const RECOVERY_STATES = Object.freeze({
  RUNNING: 'RUNNING',
  RECOVERING: 'RECOVERING',
  DEGRADED_EXHAUSTED: 'DEGRADED_EXHAUSTED',
  PAUSED_MAINTENANCE: 'PAUSED_MAINTENANCE',
  USER_SHUTDOWN: 'USER_SHUTDOWN',
  EXITING: 'EXITING',
});

export const DEFAULT_BACKOFF_MS = Object.freeze([1000, 3000, 8000]);
export const DEFAULT_RETRY_WINDOW_MS = 60_000;

export function createDesktopRecoveryFsm({
  backoffMs = DEFAULT_BACKOFF_MS,
  windowMs = DEFAULT_RETRY_WINDOW_MS,
  nowFn = () => Date.now(),
  onStateChange = null,
} = {}) {
  const backoffs = Array.isArray(backoffMs) && backoffMs.length > 0 ? [...backoffMs] : [...DEFAULT_BACKOFF_MS];
  const maxAttempts = backoffs.length;
  const rollingWindowMs = Math.max(1, Number(windowMs) || DEFAULT_RETRY_WINDOW_MS);

  let state = RECOVERY_STATES.RUNNING;
  let recoveryTimestamps = [];
  let currentAttempt = 0;
  let lastCode = null;
  let lastMessage = null;
  let singleFlightActive = false;
  const history = [];

  const recordHistory = (next, reason, meta = {}) => {
    const entry = {
      atMs: nowFn(),
      from: state,
      to: next,
      reason: reason || null,
      attempt: meta.attempt ?? currentAttempt,
      code: meta.code ?? lastCode,
    };
    history.push(entry);
    if (history.length > 60) history.shift();
  };

  const getStatus = () => ({
    state,
    attempt: currentAttempt,
    maxAttempts,
    code: lastCode,
    message: lastMessage,
    canRetry: state === RECOVERY_STATES.DEGRADED_EXHAUSTED || state === RECOVERY_STATES.PAUSED_MAINTENANCE,
  });

  const emitChange = (prevState) => {
    if (typeof onStateChange === 'function' && prevState !== state) {
      try {
        onStateChange(getStatus(), prevState);
      } catch {}
    }
  };

  const transition = (next, { reason = null, code = undefined, message = undefined, attempt = undefined } = {}) => {
    // Enforce strict terminal precedence: EXITING > USER_SHUTDOWN > others
    if (state === RECOVERY_STATES.EXITING) return false;
    if (state === RECOVERY_STATES.USER_SHUTDOWN && next !== RECOVERY_STATES.EXITING) return false;

    const prev = state;
    if (code !== undefined) lastCode = code;
    if (message !== undefined) lastMessage = message;
    if (attempt !== undefined) currentAttempt = attempt;
    if (prev !== next) {
      recordHistory(next, reason, { attempt: currentAttempt, code: lastCode });
      state = next;
      emitChange(prev);
    }
    return true;
  };

  const pruneWindow = (now) => {
    recoveryTimestamps = recoveryTimestamps.filter((ts) => now - ts < rollingWindowMs);
  };

  return {
    getState: () => state,
    getStatus,
    getHistory: () => [...history],
    getRecentAttemptsCount: () => {
      pruneWindow(nowFn());
      return recoveryTimestamps.length;
    },
    isRecoveryInFlight: () => singleFlightActive,

    /**
     * Gate check for heartbeat / control loop / disconnect signals.
     * Returns true ONLY if caller is allowed to enter automatic recovery now.
     */
    canAutoRecover() {
      if (singleFlightActive) return false;
      return state === RECOVERY_STATES.RUNNING;
    },

    markExiting(reason = 'cleanup') {
      singleFlightActive = false;
      return transition(RECOVERY_STATES.EXITING, { reason, code: 'EXITING', message: null });
    },

    markUserShutdown(reason = 'user_shutdown') {
      singleFlightActive = false;
      return transition(RECOVERY_STATES.USER_SHUTDOWN, {
        reason,
        code: 'USER_SHUTDOWN',
        message: 'Hub 已由用户关闭，不再自动恢复。',
      });
    },

    markMaintenancePaused(reason = 'maintenance_lock') {
      if (state === RECOVERY_STATES.EXITING || state === RECOVERY_STATES.USER_SHUTDOWN) return false;
      return transition(RECOVERY_STATES.PAUSED_MAINTENANCE, {
        reason,
        code: 'MAINTENANCE_LOCKED',
        message: '检测到维护锁，已暂停自动恢复。',
      });
    },

    /**
     * Clears maintenance pause only if caller explicitly confirmed lock is gone.
     */
    clearMaintenanceIfResolved() {
      if (state === RECOVERY_STATES.PAUSED_MAINTENANCE) {
        return transition(RECOVERY_STATES.RUNNING, {
          reason: 'maintenance_cleared',
          code: null,
          message: null,
          attempt: 0,
        });
      }
      return false;
    },

    /**
     * Run a single-flight bounded recovery sequence.
     * @param {object} hooks
     * @param {(attemptIdx: number, delayMs: number) => Promise<void>} hooks.sleepFn
     * @param {() => 'exit'|'user_shutdown'|'maintenance'|null} hooks.checkInterrupt
     * @param {() => Promise<{ok: boolean, code?: string, error?: string}>} hooks.attemptFn
     * @param {boolean} [opts.isManualRetry]
     */
    async runRecovery({ sleepFn, checkInterrupt, attemptFn }, { isManualRetry = false } = {}) {
      if (state === RECOVERY_STATES.EXITING || state === RECOVERY_STATES.USER_SHUTDOWN) {
        return { ok: false, state, skipped: true, reason: 'terminal_state' };
      }
      if (singleFlightActive) {
        return { ok: false, state, skipped: true, reason: 'already_recovering' };
      }
      if (!isManualRetry && state === RECOVERY_STATES.DEGRADED_EXHAUSTED) {
        // HARD LATCH: even if 60s expired, NEVER auto-retry out of DEGRADED_EXHAUSTED!
        return { ok: false, state, skipped: true, reason: 'degraded_exhausted_latched' };
      }

      const preInterrupt = checkInterrupt?.();
      if (preInterrupt === 'exit') {
        this.markExiting('pre_recovery_interrupt');
        return { ok: false, state, aborted: true, reason: 'exit' };
      }
      if (preInterrupt === 'user_shutdown') {
        this.markUserShutdown('pre_recovery_intent');
        return { ok: false, state, aborted: true, reason: 'user_shutdown' };
      }
      if (preInterrupt === 'maintenance') {
        this.markMaintenancePaused('pre_recovery_maintenance');
        return { ok: false, state, aborted: true, reason: 'maintenance' };
      }

      if (isManualRetry) {
        recoveryTimestamps = [];
        currentAttempt = 0;
      } else {
        pruneWindow(nowFn());
        if (recoveryTimestamps.length >= maxAttempts) {
          transition(RECOVERY_STATES.DEGRADED_EXHAUSTED, {
            reason: 'budget_already_exhausted',
            code: 'DAEMON_RECOVERY_EXHAUSTED',
            message: '后台核心连续恢复失败，已暂停自动重试。请点击重试连接或关闭窗口。',
          });
          return { ok: false, state, exhausted: true };
        }
      }

      singleFlightActive = true;
      transition(RECOVERY_STATES.RECOVERING, {
        reason: isManualRetry ? 'manual_retry' : 'daemon_disconnected',
        code: 'RECOVERING',
        message: isManualRetry ? '正在手动重试连接后台核心...' : '正在恢复后台核心连接...',
        attempt: recoveryTimestamps.length,
      });

      try {
        for (let idx = recoveryTimestamps.length; idx < maxAttempts; idx++) {
          const delayMs = backoffs[idx];
          await sleepFn(delayMs, idx);

          if (state === RECOVERY_STATES.EXITING) {
            return { ok: false, state, aborted: true, reason: 'exit' };
          }
          if (state === RECOVERY_STATES.USER_SHUTDOWN) {
            return { ok: false, state, aborted: true, reason: 'user_shutdown' };
          }

          const interrupt = checkInterrupt?.();
          if (interrupt === 'exit') {
            this.markExiting('mid_recovery_exit');
            return { ok: false, state, aborted: true, reason: 'exit' };
          }
          if (interrupt === 'user_shutdown') {
            this.markUserShutdown('mid_recovery_user_shutdown');
            return { ok: false, state, aborted: true, reason: 'user_shutdown' };
          }
          if (interrupt === 'maintenance') {
            this.markMaintenancePaused('mid_recovery_maintenance');
            return { ok: false, state, aborted: true, reason: 'maintenance' };
          }

          recoveryTimestamps.push(nowFn());
          currentAttempt = idx + 1;
          lastCode = 'RECOVERING';
          lastMessage = `正在恢复后台核心 (${currentAttempt}/${maxAttempts})...`;
          if (typeof onStateChange === 'function') {
            try { onStateChange(getStatus(), state); } catch {}
          }

          const res = await attemptFn(currentAttempt);
          if (state === RECOVERY_STATES.EXITING || state === RECOVERY_STATES.USER_SHUTDOWN) {
            return { ok: false, state, aborted: true, reason: state };
          }
          if (res?.ok) {
            transition(RECOVERY_STATES.RUNNING, {
              reason: 'recovery_succeeded',
              code: null,
              message: null,
              attempt: 0,
            });
            return { ok: true, state, attempt: currentAttempt };
          }

          if (res?.code === 'DAEMON_USER_SHUTDOWN') {
            this.markUserShutdown('daemon_reported_user_shutdown');
            return { ok: false, state, aborted: true, reason: 'user_shutdown' };
          }
          if (res?.code === 'MAINTENANCE_LOCKED') {
            // Undo attempt charge if maintenance appeared during connect
            recoveryTimestamps.pop();
            this.markMaintenancePaused('daemon_reported_maintenance');
            return { ok: false, state, aborted: true, reason: 'maintenance' };
          }
        }

        transition(RECOVERY_STATES.DEGRADED_EXHAUSTED, {
          reason: 'retries_exhausted',
          code: 'DAEMON_RECOVERY_EXHAUSTED',
          message: '后台核心连续 3 次恢复失败，已锁定降级状态（不会再自动重连）。',
          attempt: maxAttempts,
        });
        return { ok: false, state, exhausted: true };
      } finally {
        singleFlightActive = false;
      }
    },

    /**
     * Explicit user action to exit DEGRADED_EXHAUSTED (or retry after PAUSED_MAINTENANCE).
     */
    async manualRetry(hooks) {
      if (state !== RECOVERY_STATES.DEGRADED_EXHAUSTED && state !== RECOVERY_STATES.PAUSED_MAINTENANCE) {
        return { ok: false, state, skipped: true, reason: 'retry_not_allowed_in_state' };
      }
      if (singleFlightActive) {
        return { ok: false, state, skipped: true, reason: 'already_recovering' };
      }
      return this.runRecovery(hooks, { isManualRetry: true });
    },
  };
}
