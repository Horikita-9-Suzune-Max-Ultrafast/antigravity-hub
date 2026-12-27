/**
 * C-10: Serial, generation-guarded, field-level CAS queue for desktop popout state persistence.
 * Ensures:
 *  - Stale callbacks from old host/recovery generations are dropped.
 *  - On 409 PREFS_CONFLICT, only fields NOT superseded by newer pending edits are merged and retried (bounded).
 *  - Distinct fields from consecutive edits are preserved atomically.
 *  - Normal close accepts final closing patch, stops normal events, and drains boundedly.
 */

function withTimeout(promise, ms, label = 'timeout', { unrefTimer = true } = {}) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(label);
        err.code = 'POPOUT_WRITE_TIMEOUT';
        reject(err);
      }, Math.max(50, Number(ms) || 2500));
      if (unrefTimer) timer.unref?.();
    }),
  ]);
}

function redactErrorMsg(err) {
  const raw = String(err?.code || err?.message || err || 'unknown_error');
  return raw.replace(/[A-Fa-f0-9]{32,}/g, '[REDACTED_TOKEN]').slice(0, 160);
}

export function createPopoutStateQueue({
  saveRpc,
  getLatestRev,
  initialRev = null,
  initialGeneration = 1,
  maxRetries = 2,
  writeTimeoutMs = 2500,
  drainTimeoutMs = 3000,
  onError = null,
} = {}) {
  let currentRev = Number.isInteger(initialRev) && initialRev >= 1 ? initialRev : null;
  let currentGeneration = Number.isInteger(initialGeneration) ? initialGeneration : 1;
  let accepting = true;
  let globalSeq = 0;
  let pendingFields = {};
  let fieldSeq = {};
  let fieldRetries = {};
  let inFlightKeys = [];
  let activeLoop = null;
  let activeLoopGen = null;
  const errors = [];

  const getUnpersistedKeys = () => [...new Set([...inFlightKeys, ...Object.keys(pendingFields)])];

  const switchGeneration = (nextGen) => {
    currentGeneration = nextGen;
    activeLoop = null;
    activeLoopGen = null;
    pendingFields = {};
    fieldSeq = {};
    fieldRetries = {};
    inFlightKeys = [];
  };

  const recordError = (entry) => {
    const safe = {
      atMs: Date.now(),
      code: entry.code || 'WRITE_FAILED',
      fields: Array.isArray(entry.fields) ? [...entry.fields] : [],
      message: redactErrorMsg(entry.message || entry.code),
    };
    errors.push(safe);
    if (errors.length > 20) errors.shift();
    if (typeof onError === 'function') {
      try { onError(safe); } catch {}
    }
  };

  const mergePatch = (patch, { forceAccept = false, seqOverride = null } = {}) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false;
    const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
    if (keys.length === 0) return false;
    if (!accepting && !forceAccept) return false;
    const seq = seqOverride ?? ++globalSeq;
    for (const k of keys) {
      pendingFields[k] = patch[k];
      fieldSeq[k] = seq;
      if (seqOverride === null) {
        fieldRetries[k] = 0;
      }
    }
    return true;
  };

  const runLoop = async (loopGen) => {
    while (loopGen === currentGeneration && Object.keys(pendingFields).length > 0) {
      const batch = pendingFields;
      const batchSeq = fieldSeq;
      const batchRetries = fieldRetries;
      pendingFields = {};
      fieldSeq = {};
      fieldRetries = {};
      const batchKeys = Object.keys(batch);
      inFlightKeys = batchKeys;

      try {
        if (!Number.isInteger(currentRev) || currentRev < 1) {
          const freshRev = await withTimeout(getLatestRev(), writeTimeoutMs, 'POPOUT_GET_REV_TIMEOUT');
          if (loopGen !== currentGeneration) return;
          if (!Number.isInteger(freshRev) || freshRev < 1) {
            recordError({ code: 'MISSING_POPOUT_REV', fields: batchKeys, message: 'No valid desktop.popout fieldRev' });
            break;
          }
          currentRev = freshRev;
        }

        const res = await withTimeout(saveRpc(batch, currentRev), writeTimeoutMs, 'POPOUT_SAVE_TIMEOUT');
        if (loopGen !== currentGeneration) return;
        inFlightKeys = [];
        if (res?.ok) {
          const nextRev = res.fieldRevs?.['desktop.popout'];
          if (Number.isInteger(nextRev) && nextRev >= 1) {
            currentRev = nextRev;
          }
          continue;
        }

        if (res?.code === 'PREFS_CONFLICT') {
          const serverRev = res.currentFieldRevs?.['desktop.popout'];
          if (Number.isInteger(serverRev) && serverRev >= 1) {
            currentRev = serverRev;
          } else {
            const refreshed = await withTimeout(getLatestRev(), writeTimeoutMs, 'POPOUT_REFRESH_REV_TIMEOUT').catch(() => null);
            if (loopGen !== currentGeneration) return;
            if (Number.isInteger(refreshed) && refreshed >= 1) currentRev = refreshed;
          }

          // Field-by-field merge: only re-queue fields NOT superseded by a newer pending edit, within retry cap.
          let reQueued = false;
          const dropped = [];
          for (const k of batchKeys) {
            if (Object.prototype.hasOwnProperty.call(pendingFields, k) && fieldSeq[k] > batchSeq[k]) {
              // Newer edit for this exact field already waiting — discard stale value!
              continue;
            }
            const nextRetry = (batchRetries[k] || 0) + 1;
            if (nextRetry > maxRetries) {
              dropped.push(k);
              continue;
            }
            pendingFields[k] = batch[k];
            fieldSeq[k] = batchSeq[k];
            fieldRetries[k] = nextRetry;
            reQueued = true;
          }
          if (dropped.length > 0) {
            recordError({ code: 'PREFS_CONFLICT_RETRY_EXHAUSTED', fields: dropped, message: 'Conflict retry limit reached' });
          }
          if (!reQueued && Object.keys(pendingFields).length === 0) {
            break;
          }
          continue;
        }

        recordError({
          code: res?.code || 'POPOUT_SAVE_FAILED',
          fields: batchKeys,
          message: res?.error || res?.code || 'Save rejected',
        });
        break;
      } catch (err) {
        if (loopGen !== currentGeneration) return;
        inFlightKeys = [];
        recordError({
          code: err?.code || 'POPOUT_SAVE_ERROR',
          fields: batchKeys,
          message: err,
        });
        break;
      } finally {
        if (loopGen === currentGeneration && inFlightKeys === batchKeys) {
          inFlightKeys = [];
        }
      }
    }
  };

  const ensureLoop = () => {
    const loopGen = currentGeneration;
    if ((!activeLoop || activeLoopGen !== loopGen) && Object.keys(pendingFields).length > 0) {
      let myPromise = null;
      myPromise = runLoop(loopGen).finally(() => {
        if (activeLoop === myPromise) {
          activeLoop = null;
          activeLoopGen = null;
        }
        if (loopGen === currentGeneration && Object.keys(pendingFields).length > 0 && accepting) {
          ensureLoop();
        }
      });
      activeLoop = myPromise;
      activeLoopGen = loopGen;
    }
    return activeLoopGen === currentGeneration ? activeLoop : null;
  };

  return {
    getGeneration: () => currentGeneration,
    getRev: () => currentRev,
    getPendingKeys: () => getUnpersistedKeys(),
    getErrors: () => [...errors],
    isAccepting: () => accepting,

    setGenerationAndRev(nextGeneration, nextRev) {
      if (Number.isInteger(nextGeneration) && nextGeneration >= currentGeneration) {
        if (nextGeneration > currentGeneration) {
          switchGeneration(nextGeneration);
        }
      } else if (nextGeneration !== undefined && nextGeneration !== null) {
        return;
      }
      if (nextRev === null) {
        currentRev = null;
      } else if (Number.isInteger(nextRev) && nextRev >= 1) {
        currentRev = nextRev;
      }
      if (Object.keys(pendingFields).length > 0 && accepting) {
        ensureLoop();
      }
    },

    invalidateCallbacks() {
      switchGeneration(currentGeneration + 1);
      return currentGeneration;
    },

    enqueue(patch, { generation = currentGeneration, final = false } = {}) {
      if (generation !== currentGeneration) {
        return { accepted: false, reason: 'stale_generation' };
      }
      if (!accepting && !final) {
        return { accepted: false, reason: 'closing' };
      }
      const merged = mergePatch(patch, { forceAccept: final });
      if (!merged) return { accepted: false, reason: 'empty_patch' };
      ensureLoop();
      return { accepted: true, seq: globalSeq };
    },

    async drain({ finalPatch = null, generation = currentGeneration, timeoutMs = drainTimeoutMs } = {}) {
      accepting = false;
      if (finalPatch && generation === currentGeneration) {
        mergePatch(finalPatch, { forceAccept: true });
      }
      ensureLoop();
      let timedOut = false;
      const deadline = Date.now() + Math.max(50, Number(timeoutMs) || drainTimeoutMs);
      while (activeLoop && activeLoopGen === currentGeneration) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          timedOut = true;
          break;
        }
        try {
          // Keep drain deadline timer ref'd so Node never exits silently mid-drain before ACK/unlock!
          await withTimeout(activeLoop, remaining, 'POPOUT_DRAIN_TIMEOUT', { unrefTimer: false });
        } catch (err) {
          if (err?.code === 'POPOUT_WRITE_TIMEOUT') {
            timedOut = true;
            recordError({ code: 'POPOUT_DRAIN_TIMEOUT', fields: getUnpersistedKeys(), message: 'Close drain timed out' });
            break;
          }
        }
      }
      const unpersistedKeys = getUnpersistedKeys();
      return {
        ok: !timedOut && unpersistedKeys.length === 0 && errors.length === 0,
        timedOut,
        pendingKeys: unpersistedKeys,
        errors: [...errors],
      };
    },
  };
}
