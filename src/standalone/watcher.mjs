import fs from 'node:fs';
import path from 'node:path';
import { redactSensitiveText } from '../core/redact.mjs';

export const MAX_ACTIVE_TRANSCRIPT_WATCHERS = 6;
export const MAX_MULTI_SESSION_WATCHERS = 3 + MAX_ACTIVE_TRANSCRIPT_WATCHERS; // 9 (3 fixed + up to 6 transcripts)

/**
 * Bounded-handle multi-target filesystem watcher (P1-06 / C-04):
 * - 3 fixed shared directory handles:
 *   1) <appDataDir>/annotations (250ms debounce)
 *   2) <appDataDir>/brain (400ms debounce)
 *   3) <appDataDir>/conversations (300ms debounce, single handle filtering ALL watchedConvIds)
 * - Up to K=6 reference-counted deduplicated active session transcript directory handles (200ms debounce).
 *
 * Resource ceiling:
 * - Single session: <= 4 live fs.watch handles (identical to R1).
 * - Multi-session concurrent: <= 9 live fs.watch handles (3 fixed + <= 6 distinct transcript dirs).
 * - > 6 distinct targets: LRU eviction of oldest hidden/least-recently-accessed targets + measurable
 *   low-frequency compensation polling callback for evicted targets.
 */
export function createMonitorWatcher({
  appDataDir,
  pollIntervalMs = 8000,
  idlePollIntervalMs = 20000,
  evictedPollIntervalMs = 4000,
  maxTranscriptWatchers = MAX_ACTIVE_TRANSCRIPT_WATCHERS,
  onAnnotationChange = () => {},
  onBrainChange = () => {},
  onActiveTranscriptChange = () => {},
  onActiveDbChange = () => {},
  onPoll = () => {},
  onEvictedPoll = null,
} = {}) {
  const staticWatchers = {
    annotations: null,
    brain: null,
    conversations: null,
  };
  const timers = {
    annotations: null,
    brain: null,
    conversations: null,
    poll: null,
    evictedPoll: null,
    retry: null,
  };

  // convId -> { convId, refCount, transcriptDir, dbPrefix, watcher, timer, lastAccessMs, visible }
  const watchedSessions = new Map();
  // convId -> target metadata (kept when > K distinct targets requested)
  const desiredTargets = new Map();
  const evictedConvIds = new Set();

  let closed = false;
  let visible = true;
  let retryCount = 0;
  let lastError = null;
  let evictedPollRuns = 0;
  const maxK = Math.max(1, Math.min(MAX_ACTIVE_TRANSCRIPT_WATCHERS, Number(maxTranscriptWatchers) || MAX_ACTIVE_TRANSCRIPT_WATCHERS));

  const scheduleDebounce = (key, delayMs, fn) => {
    if (closed) return;
    if (timers[key]) clearTimeout(timers[key]);
    timers[key] = setTimeout(() => {
      timers[key] = null;
      if (closed) return;
      try {
        fn();
      } catch (err) {
        lastError = redactSensitiveText(err?.message || String(err));
      }
    }, delayMs);
    timers[key].unref?.();
  };

  const closeStaticSlot = (slot) => {
    if (timers[slot]) {
      clearTimeout(timers[slot]);
      timers[slot] = null;
    }
    if (staticWatchers[slot]) {
      try {
        staticWatchers[slot].close();
      } catch {
        // ignore
      }
      staticWatchers[slot] = null;
    }
  };

  const closeSessionEntry = (entry) => {
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.watcher) {
      try {
        entry.watcher.close();
      } catch {
        // ignore
      }
      entry.watcher = null;
    }
  };

  const attachStaticWatch = (slot, targetDir, handler) => {
    closeStaticSlot(slot);
    if (closed || !targetDir) return false;
    try {
      if (!fs.existsSync(targetDir)) return false;
      const w = fs.watch(targetDir, { persistent: false }, (eventType, filename) => {
        if (closed) return;
        handler(eventType, filename ? String(filename) : '');
      });
      w.on('error', (err) => {
        lastError = redactSensitiveText(err?.message || String(err));
        closeStaticSlot(slot);
        scheduleRetry();
      });
      staticWatchers[slot] = w;
      retryCount = 0;
      return true;
    } catch (err) {
      lastError = redactSensitiveText(err?.message || String(err));
      return false;
    }
  };

  const attachTranscriptWatch = (entry) => {
    closeSessionEntry(entry);
    if (closed || !entry.transcriptDir) return false;
    try {
      if (!fs.existsSync(entry.transcriptDir)) return false;
      const w = fs.watch(entry.transcriptDir, { persistent: false }, (_ev, fname) => {
        if (closed) return;
        const name = fname ? String(fname) : '';
        if (!name || name.toLowerCase().includes('transcript')) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = setTimeout(() => {
            entry.timer = null;
            if (closed) return;
            try {
              onActiveTranscriptChange(entry.convId);
            } catch (err) {
              lastError = redactSensitiveText(err?.message || String(err));
            }
          }, 200);
          entry.timer.unref?.();
        }
      });
      w.on('error', (err) => {
        lastError = redactSensitiveText(err?.message || String(err));
        closeSessionEntry(entry);
        scheduleRetry();
      });
      entry.watcher = w;
      retryCount = 0;
      return true;
    } catch (err) {
      lastError = redactSensitiveText(err?.message || String(err));
      return false;
    }
  };

  const handleConversationsDirEvent = (_ev, fname) => {
    const lower = fname ? String(fname).toLowerCase() : '';
    const matchedIds = [];
    for (const entry of watchedSessions.values()) {
      if (!lower || (entry.dbPrefix && lower.startsWith(entry.dbPrefix))) {
        matchedIds.push(entry.convId);
      }
    }
    if (matchedIds.length === 0) return;
    scheduleDebounce('conversations', 300, () => {
      for (const cid of matchedIds) {
        onActiveDbChange(cid);
      }
    });
  };

  const attachStaticWatchers = () => {
    if (!appDataDir) return;
    const annDir = path.join(appDataDir, 'annotations');
    const brainDir = path.join(appDataDir, 'brain');
    const convDir = path.join(appDataDir, 'conversations');

    if (!staticWatchers.annotations && fs.existsSync(annDir)) {
      attachStaticWatch('annotations', annDir, (_ev, fname) => {
        if (!fname || fname.endsWith('.pbtxt')) {
          scheduleDebounce('annotations', 250, () => onAnnotationChange(fname));
        }
      });
    }
    if (!staticWatchers.brain && fs.existsSync(brainDir)) {
      attachStaticWatch('brain', brainDir, (_ev, fname) => {
        scheduleDebounce('brain', 400, () => onBrainChange(fname));
      });
    }
    // Single conversations/ handle watches all active watchedConvIds (only open when needed or dir exists)
    if (!staticWatchers.conversations && watchedSessions.size > 0 && fs.existsSync(convDir)) {
      attachStaticWatch('conversations', convDir, handleConversationsDirEvent);
    }
  };

  const scheduleEvictedPoll = () => {
    if (timers.evictedPoll) {
      clearTimeout(timers.evictedPoll);
      timers.evictedPoll = null;
    }
    if (closed || evictedConvIds.size === 0) return;
    timers.evictedPoll = setTimeout(() => {
      timers.evictedPoll = null;
      if (closed || evictedConvIds.size === 0) return;
      evictedPollRuns++;
      try {
        const list = [...evictedConvIds];
        if (typeof onEvictedPoll === 'function') {
          onEvictedPoll(list);
        } else {
          for (const cid of list) {
            onActiveTranscriptChange(cid);
          }
        }
      } catch (err) {
        lastError = redactSensitiveText(err?.message || String(err));
      } finally {
        scheduleEvictedPoll();
      }
    }, Math.max(1000, evictedPollIntervalMs));
    timers.evictedPoll.unref?.();
  };

  const scheduleRetry = () => {
    if (closed || timers.retry) return;
    const delay = Math.min(30_000, 1000 * Math.pow(2, Math.min(retryCount++, 5)));
    timers.retry = setTimeout(() => {
      timers.retry = null;
      if (closed) return;
      attachStaticWatchers();
      for (const entry of watchedSessions.values()) {
        if (!entry.watcher && entry.transcriptDir) {
          attachTranscriptWatch(entry);
        }
      }
    }, delay);
    timers.retry.unref?.();
  };

  const schedulePoll = () => {
    if (closed) return;
    if (timers.poll) clearTimeout(timers.poll);
    const interval = visible ? pollIntervalMs : idlePollIntervalMs;
    timers.poll = setTimeout(() => {
      timers.poll = null;
      if (closed) return;
      try {
        attachStaticWatchers();
        onPoll();
      } catch (err) {
        lastError = redactSensitiveText(err?.message || String(err));
      } finally {
        schedulePoll();
      }
    }, Math.max(1000, interval));
    timers.poll.unref?.();
  };

  /**
   * Synchronize ref-counted multi-target watched sessions.
   * Each item: { conversationId, transcriptPath, dbPath?, refCount?, visible?, lastAccessMs? }.
   */
  const syncWatchedTargets = (targets = []) => {
    if (closed) return;
    desiredTargets.clear();
    evictedConvIds.clear();

    // Deduplicate by conversationId, aggregating refCount, visible, and latest lastAccessMs
    for (const raw of Array.isArray(targets) ? targets : []) {
      if (!raw || !raw.conversationId) continue;
      const cid = String(raw.conversationId);
      const tDir = raw.transcriptPath ? path.dirname(raw.transcriptPath) : null;
      const dbPrefix = `${path.basename(cid).toLowerCase()}.db`;
      const prev = desiredTargets.get(cid);
      if (prev) {
        prev.refCount += Number(raw.refCount) > 0 ? Number(raw.refCount) : 1;
        prev.visible = prev.visible || raw.visible !== false;
        prev.lastAccessMs = Math.max(prev.lastAccessMs, Number(raw.lastAccessMs) || 0);
        if (!prev.transcriptDir && tDir) prev.transcriptDir = tDir;
        if (!prev.hasDb && raw.dbPath) prev.hasDb = true;
      } else {
        desiredTargets.set(cid, {
          convId: cid,
          transcriptDir: tDir,
          dbPrefix,
          hasDb: Boolean(raw.dbPath),
          refCount: Number(raw.refCount) > 0 ? Number(raw.refCount) : 1,
          visible: raw.visible !== false,
          lastAccessMs: Number(raw.lastAccessMs) || 0,
        });
      }
    }

    // Prioritize visible consumers, then higher refCount, then most recent access
    const sorted = [...desiredTargets.values()].sort((a, b) => {
      if (a.visible !== b.visible) return a.visible ? -1 : 1;
      if (a.refCount !== b.refCount) return b.refCount - a.refCount;
      return b.lastAccessMs - a.lastAccessMs;
    });

    const keepIds = new Set();
    for (let i = 0; i < sorted.length; i++) {
      if (i < maxK) {
        keepIds.add(sorted[i].convId);
      } else {
        evictedConvIds.add(sorted[i].convId);
      }
    }

    // Close entries no longer desired or evicted
    for (const [cid, entry] of watchedSessions.entries()) {
      if (!keepIds.has(cid)) {
        closeSessionEntry(entry);
        watchedSessions.delete(cid);
      }
    }

    // Add or update kept entries
    for (const t of sorted) {
      if (!keepIds.has(t.convId)) continue;
      const existing = watchedSessions.get(t.convId);
      if (existing) {
        existing.refCount = t.refCount;
        existing.visible = t.visible;
        existing.lastAccessMs = t.lastAccessMs;
        existing.dbPrefix = t.dbPrefix;
        existing.hasDb = t.hasDb;
        if (existing.transcriptDir !== t.transcriptDir) {
          existing.transcriptDir = t.transcriptDir;
          if (t.transcriptDir) attachTranscriptWatch(existing);
          else closeSessionEntry(existing);
        } else if (!existing.watcher && t.transcriptDir) {
          attachTranscriptWatch(existing);
        }
      } else {
        const entry = {
          convId: t.convId,
          refCount: t.refCount,
          visible: t.visible,
          lastAccessMs: t.lastAccessMs,
          transcriptDir: t.transcriptDir,
          dbPrefix: t.dbPrefix,
          hasDb: t.hasDb,
          watcher: null,
          timer: null,
        };
        watchedSessions.set(t.convId, entry);
        if (t.transcriptDir) attachTranscriptWatch(entry);
      }
    }

    // Attach shared conversations watcher if any watched session has a native DB (or folder exists)
    const convDir = appDataDir ? path.join(appDataDir, 'conversations') : null;
    if (watchedSessions.size > 0 && convDir && fs.existsSync(convDir)) {
      if (!staticWatchers.conversations) {
        attachStaticWatch('conversations', convDir, handleConversationsDirEvent);
      }
    } else if (watchedSessions.size === 0) {
      closeStaticSlot('conversations');
    }

    scheduleEvictedPoll();
  };

  /**
   * Backward-compatible R1 single-target wrapper.
   */
  const setActiveTarget = (conversationId, transcriptPath = null, dbPath = null) => {
    if (!conversationId) {
      syncWatchedTargets([]);
      return;
    }
    syncWatchedTargets([
      {
        conversationId,
        transcriptPath,
        dbPath,
        refCount: 1,
        visible: true,
        lastAccessMs: Date.now(),
      },
    ]);
  };

  const setVisible = (isVisible) => {
    const next = Boolean(isVisible);
    if (next === visible) return;
    visible = next;
    schedulePoll();
  };

  const start = () => {
    if (closed) return;
    attachStaticWatchers();
    schedulePoll();
  };

  const getTranscriptWatcherCount = () => {
    let cnt = 0;
    for (const entry of watchedSessions.values()) {
      if (entry.watcher) cnt++;
    }
    return cnt;
  };

  const getWatcherCount = () => {
    let cnt = 0;
    if (staticWatchers.annotations) cnt++;
    if (staticWatchers.brain) cnt++;
    if (staticWatchers.conversations) cnt++;
    cnt += getTranscriptWatcherCount();
    return cnt;
  };

  const getStatus = () => {
    const activeTranscriptCount = getTranscriptWatcherCount();
    return {
      watcherCount: getWatcherCount(),
      maxWatchers: watchedSessions.size <= 1 ? 4 : 3 + maxK,
      maxMultiWatchers: 3 + maxK,
      maxTranscriptWatchers: maxK,
      watchedSessionCount: watchedSessions.size,
      watchedConvIds: [...watchedSessions.keys()],
      refCounts: Object.fromEntries([...watchedSessions.entries()].map(([k, v]) => [k, v.refCount])),
      evictedConvIds: [...evictedConvIds],
      evictedPollRuns,
      visible,
      lastError,
      slots: {
        annotations: Boolean(staticWatchers.annotations),
        brain: Boolean(staticWatchers.brain),
        conversations: Boolean(staticWatchers.conversations),
        transcript: activeTranscriptCount > 0,
        transcriptCount: activeTranscriptCount,
        db: Boolean(staticWatchers.conversations),
      },
    };
  };

  const close = () => {
    closed = true;
    closeStaticSlot('annotations');
    closeStaticSlot('brain');
    closeStaticSlot('conversations');
    for (const entry of watchedSessions.values()) {
      closeSessionEntry(entry);
    }
    watchedSessions.clear();
    desiredTargets.clear();
    evictedConvIds.clear();
    if (timers.poll) {
      clearTimeout(timers.poll);
      timers.poll = null;
    }
    if (timers.evictedPoll) {
      clearTimeout(timers.evictedPoll);
      timers.evictedPoll = null;
    }
    if (timers.retry) {
      clearTimeout(timers.retry);
      timers.retry = null;
    }
  };

  return {
    start,
    setActiveTarget,
    syncWatchedTargets,
    setVisible,
    getWatcherCount,
    getStatus,
    close,
  };
}
