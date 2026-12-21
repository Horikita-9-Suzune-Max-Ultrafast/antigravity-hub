import fs from 'node:fs';
import path from 'node:path';
import { redactSensitiveText } from '../core/redact.mjs';

/**
 * Bounded-handle filesystem watcher for standalone monitor (max 4 live fs.watch handles):
 * 1) <appDataDir>/annotations (top-level, 250ms debounce)
 * 2) <appDataDir>/brain (top-level non-recursive, 400ms debounce)
 * 3) Active session transcript directory (200ms debounce)
 * 4) Active session conversations/<id>.db-wal directory/file filter (300ms debounce)
 *
 * Plus a low-frequency adaptive compensation timer (8s visible -> 20s idle/hidden).
 * Resilient against Windows EBUSY/EPERM/ENOENT with zero uncaught exceptions.
 */
export function createMonitorWatcher({
  appDataDir,
  pollIntervalMs = 8000,
  idlePollIntervalMs = 20000,
  onAnnotationChange = () => {},
  onBrainChange = () => {},
  onActiveTranscriptChange = () => {},
  onActiveDbChange = () => {},
  onPoll = () => {},
} = {}) {
  const watchers = {
    annotations: null,
    brain: null,
    transcript: null,
    db: null,
  };
  const timers = {
    annotations: null,
    brain: null,
    transcript: null,
    db: null,
    poll: null,
    retry: null,
  };

  let closed = false;
  let visible = true;
  let activeTranscriptDir = null;
  let activeDbDir = null;
  let activeDbPrefix = null;
  let retryCount = 0;
  let lastError = null;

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

  const closeSlot = (slot) => {
    if (timers[slot]) {
      clearTimeout(timers[slot]);
      timers[slot] = null;
    }
    if (watchers[slot]) {
      try {
        watchers[slot].close();
      } catch {
        // ignore
      }
      watchers[slot] = null;
    }
  };

  const attachWatch = (slot, targetDir, handler) => {
    closeSlot(slot);
    if (closed || !targetDir) return false;
    try {
      if (!fs.existsSync(targetDir)) return false;
      const w = fs.watch(targetDir, { persistent: false }, (eventType, filename) => {
        if (closed) return;
        handler(eventType, filename ? String(filename) : '');
      });
      w.on('error', (err) => {
        lastError = redactSensitiveText(err?.message || String(err));
        closeSlot(slot);
        scheduleRetry();
      });
      watchers[slot] = w;
      retryCount = 0;
      return true;
    } catch (err) {
      lastError = redactSensitiveText(err?.message || String(err));
      return false;
    }
  };

  const scheduleRetry = () => {
    if (closed || timers.retry) return;
    const delay = Math.min(30_000, 1000 * Math.pow(2, Math.min(retryCount++, 5)));
    timers.retry = setTimeout(() => {
      timers.retry = null;
      if (closed) return;
      attachStaticWatchers();
      if (activeTranscriptDir) {
        attachWatch('transcript', activeTranscriptDir, (_ev, fname) => {
          if (!fname || fname.toLowerCase().includes('transcript')) {
            scheduleDebounce('transcript', 200, () => onActiveTranscriptChange());
          }
        });
      }
      if (activeDbDir && activeDbPrefix) {
        attachWatch('db', activeDbDir, (_ev, fname) => {
          if (!fname || fname.toLowerCase().startsWith(activeDbPrefix)) {
            scheduleDebounce('db', 300, () => onActiveDbChange());
          }
        });
      }
    }, delay);
    timers.retry.unref?.();
  };

  const attachStaticWatchers = () => {
    if (!appDataDir) return;
    const annDir = path.join(appDataDir, 'annotations');
    const brainDir = path.join(appDataDir, 'brain');
    if (!watchers.annotations && fs.existsSync(annDir)) {
      attachWatch('annotations', annDir, (_ev, fname) => {
        if (!fname || fname.endsWith('.pbtxt')) {
          scheduleDebounce('annotations', 250, () => onAnnotationChange(fname));
        }
      });
    }
    if (!watchers.brain && fs.existsSync(brainDir)) {
      attachWatch('brain', brainDir, (_ev, fname) => {
        scheduleDebounce('brain', 400, () => onBrainChange(fname));
      });
    }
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

  const setActiveTarget = (conversationId, transcriptPath = null, dbPath = null) => {
    if (closed) return;
    const nextTransDir = transcriptPath ? path.dirname(transcriptPath) : null;
    if (nextTransDir !== activeTranscriptDir) {
      activeTranscriptDir = nextTransDir;
      if (activeTranscriptDir) {
        attachWatch('transcript', activeTranscriptDir, (_ev, fname) => {
          if (!fname || fname.toLowerCase().includes('transcript')) {
            scheduleDebounce('transcript', 200, () => onActiveTranscriptChange(conversationId));
          }
        });
      } else {
        closeSlot('transcript');
      }
    }

    const nextDbDir = dbPath ? path.dirname(dbPath) : null;
    const nextDbPrefix = conversationId ? `${path.basename(conversationId).toLowerCase()}.db` : null;
    if (nextDbDir !== activeDbDir || nextDbPrefix !== activeDbPrefix) {
      activeDbDir = nextDbDir;
      activeDbPrefix = nextDbPrefix;
      if (activeDbDir && activeDbPrefix) {
        attachWatch('db', activeDbDir, (_ev, fname) => {
          if (!fname || fname.toLowerCase().startsWith(activeDbPrefix)) {
            scheduleDebounce('db', 300, () => onActiveDbChange(conversationId));
          }
        });
      } else {
        closeSlot('db');
      }
    }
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

  const getWatcherCount = () =>
    Object.values(watchers).filter(Boolean).length;

  const getStatus = () => ({
    watcherCount: getWatcherCount(),
    maxWatchers: 4,
    visible,
    lastError,
    slots: {
      annotations: Boolean(watchers.annotations),
      brain: Boolean(watchers.brain),
      transcript: Boolean(watchers.transcript),
      db: Boolean(watchers.db),
    },
  });

  const close = () => {
    closed = true;
    closeSlot('annotations');
    closeSlot('brain');
    closeSlot('transcript');
    closeSlot('db');
    if (timers.poll) {
      clearTimeout(timers.poll);
      timers.poll = null;
    }
    if (timers.retry) {
      clearTimeout(timers.retry);
      timers.retry = null;
    }
  };

  return {
    start,
    setActiveTarget,
    setVisible,
    getWatcherCount,
    getStatus,
    close,
  };
}
