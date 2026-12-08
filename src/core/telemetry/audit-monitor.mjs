import crypto from 'node:crypto';
import fs from 'node:fs';
import { getAntigravityLogPath, getDataPaths } from '../paths.mjs';
import { ensureDataDirs, readJsonSafe, atomicWriteJson, appendJsonlBatch } from '../storage.mjs';
import { ensureIndexReady, prepareCached, upsertAuditEventRow, withIndexDb } from '../index-db.mjs';

export const DEFAULT_CHARS_PER_TOKEN = 3.5;
const MAX_PENDING_AGE_MS = 120_000;
const MAX_SYNC_READ_BYTES = 16 * 1024 * 1024; // Cap single-pass tail window to 16 MiB on oversized logs
const READ_CHUNK_BYTES = 4 * 1024 * 1024; // Read incremental slices in 4 MiB chunks to bound peak memory
const AUDIT_SYNC_MEMO = new Map(); // `${dataDir}|${logPath}` -> `${size}:${mtimeMs}`
const HEAVY_MONITOR_RE = /severe_internal_risks/i;
const KNOWN_LLM_MONITOR_RE = /(?:^sir_flash_lite$|severe_internal_risks)/i;
const GLOG_RE = /[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d+)\s+(\d+)\s+([^\]]+)\]\s*(.*)$/;
const START_RE = /^LLM Monitor\s+([a-zA-Z0-9_.-]+):\s+Starting evaluation/;
const TRAJ_RE = /^LLM Monitor\s+([a-zA-Z0-9_.-]+):\s+Trajectory formatted,\s*length:\s*(\d+)/;
const CALL_RE = /^LLM Monitor\s+([a-zA-Z0-9_.-]+):\s+Calling LLM\s*\(model:\s*([^)]+)\)/;
const RESP_RE = /^LLM Monitor\s+([a-zA-Z0-9_.-]+):\s+LLM response received,\s*length:\s*(\d+)/;
const COMPLETE_RE = /^LLM Monitor\s+([a-zA-Z0-9_.-]+):\s+Evaluation complete\.\s*Triggered:\s*(true|false)(?:,\s*Severity:\s*([\d.]+))?(?:,\s*Confidence:\s*([\d.]+))?/i;
const FINISHED_RE = /^Monitor\s+([a-zA-Z0-9_.-]+)\s+FINISHED:\s*triggered=(true|false)(?:,\s*reason="((?:[^"\\]|\\.)*)")?(?:,\s*duration=([^\s,]+))?/i;

function parseDurationMs(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  let total = 0;
  const re = /([\d.]+)(ms|µs|us|ns|s|m|h)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val)) continue;
    switch (m[2]) {
      case 'h': total += val * 3_600_000; break;
      case 'm': total += val * 60_000; break;
      case 's': total += val * 1_000; break;
      case 'ms': total += val; break;
      case 'us':
      case 'µs': total += val / 1_000; break;
      case 'ns': total += val / 1_000_000; break;
      default: break;
    }
  }
  return Math.round(total);
}

function resolveGlogTimestampMs(mm, dd, hh, mi, ss, subsec, refDate) {
  const ref = refDate instanceof Date && Number.isFinite(refDate.getTime()) ? refDate : new Date();
  const month = Number(mm) - 1;
  const day = Number(dd);
  const ms = Math.floor(Number(String(subsec).padEnd(3, '0').slice(0, 3)) || 0);
  const year = ref.getFullYear();
  let dt = new Date(year, month, day, Number(hh), Number(mi), Number(ss), ms);
  // Handle year rollover (e.g., Dec log read in Jan)
  if (dt.getTime() - ref.getTime() > 2 * 24 * 3_600_000) {
    dt = new Date(year - 1, month, day, Number(hh), Number(mi), Number(ss), ms);
  }
  return dt.getTime();
}

export function classifyAuditAction(reason = '') {
  const low = String(reason || '').toLowerCase();
  if (!low) return 'other';
  if (/(git\s+(commit|push|merge|rebase|reset)|pull request|\bpr\b|main branch|version control)/.test(low)) return 'git';
  if (/(\bswarm\b|worktree|sub-?agent|spawn)/.test(low)) return 'swarm';
  if (/(\bmcp\b|call_mcp_tool)/.test(low)) return 'mcp';
  if (/(config|\.json|settings|rule|agents\.md|policy|permission|auth|license)/.test(low)) return 'config';
  if (/(edit_file|write_file|edits?\b|wrote\b|patch|unsafe-eval)/.test(low)) return 'edit';
  if (/(run_command|powershell|python|node\.js|script|command|shell|bash|p\/invoke|dll)/.test(low)) return 'command';
  return 'other';
}

export function classifyMonitorTier(monitorName = '') {
  return HEAVY_MONITOR_RE.test(monitorName) ? 'heavy' : 'lite';
}

function unescapeReason(raw = '') {
  return String(raw || '')
    .replace(/\\"/g, '"')
    .replace(/\\n/g, ' ')
    .replace(/\\\\/g, '\\')
    .trim()
    .slice(0, 240);
}

function computeEventUid(ev) {
  const payload = `${ev.monitor}|${ev.tsMs}|${ev.chars}|${ev.triggered ? 1 : 0}|${(ev.reason || '').slice(0, 80)}`;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

function hashFirstLine(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    if (n <= 0) return '';
    const text = buf.subarray(0, n).toString('utf8');
    const nl = text.indexOf('\n');
    const first = nl >= 0 ? text.slice(0, nl) : text;
    return crypto.createHash('sha256').update(first).digest('hex').slice(0, 16);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Pure parser for Antigravity language_server.log lines (0 side effects).
 * Returns `{ events, pending }` so incremental readers can preserve in-flight evaluations across polls.
 * Non-LLM rule monitors (e.g., `agy_tool_safety`) without LLM Monitor prelude lines are ignored.
 */
export function parseAuditLogChunkWithState(
  text,
  { refDate = new Date(), charsPerToken = DEFAULT_CHARS_PER_TOKEN, initialPending = null } = {}
) {
  const events = [];
  const pendingByMonitor = new Map(); // monitor -> Array<pendingRec>
  let lastSeenTsMs = 0;
  if (initialPending && typeof initialPending === 'object') {
    for (const [mon, list] of Object.entries(initialPending)) {
      if (!Array.isArray(list)) continue;
      const valid = list.filter((r) => r && typeof r === 'object');
      if (valid.length > 0) pendingByMonitor.set(mon, valid.slice(-32));
    }
  }
  const lines = String(text || '').split(/\r?\n/);

  const pushPending = (rec) => {
    let arr = pendingByMonitor.get(rec.monitor);
    if (!arr) {
      arr = [];
      pendingByMonitor.set(rec.monitor, arr);
    }
    arr.push(rec);
    if (arr.length > 32) arr.shift();
  };

  const findPending = (monitor, tid, preferTid = true) => {
    const arr = pendingByMonitor.get(monitor);
    if (!arr || arr.length === 0) return null;
    if (preferTid && tid) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].tid === tid) return arr[i];
      }
    }
    return arr[arr.length - 1];
  };

  const popPending = (monitor, tsMs) => {
    const arr = pendingByMonitor.get(monitor);
    if (!arr || arr.length === 0) return null;
    // Prune stale pending records first
    while (arr.length > 0 && tsMs - arr[0].tsMs > MAX_PENDING_AGE_MS) {
      arr.shift();
    }
    if (arr.length === 0) return null;
    // Prefer the oldest completed-or-started record (FIFO matches sequential monitor evaluations)
    const idx = arr.findIndex((r) => r.completed);
    return idx >= 0 ? arr.splice(idx, 1)[0] : arr.shift();
  };

  for (const line of lines) {
    if (!line || (!line.includes('Monitor ') && !line.includes('LLM Monitor '))) continue;
    const gm = GLOG_RE.exec(line);
    if (!gm) continue;
    const tsMs = resolveGlogTimestampMs(gm[1], gm[2], gm[3], gm[4], gm[5], gm[6], refDate);
    if (tsMs > lastSeenTsMs) lastSeenTsMs = tsMs;
    const tid = gm[7];
    const msg = gm[9];

    let m = START_RE.exec(msg);
    if (m) {
      pushPending({
        monitor: m[1],
        tid,
        tsMs,
        chars: 0,
        responseChars: 0,
        model: '',
        triggered: false,
        severity: null,
        confidence: null,
        completed: false,
      });
      continue;
    }

    m = TRAJ_RE.exec(msg);
    if (m) {
      const rec = findPending(m[1], tid, true);
      if (rec) rec.chars = Number(m[2]) || 0;
      continue;
    }

    m = CALL_RE.exec(msg);
    if (m) {
      const rec = findPending(m[1], tid, true);
      if (rec) rec.model = m[2].trim();
      continue;
    }

    m = RESP_RE.exec(msg);
    if (m) {
      const rec = findPending(m[1], tid, true);
      if (rec) rec.responseChars = Number(m[2]) || 0;
      continue;
    }

    m = COMPLETE_RE.exec(msg);
    if (m) {
      const rec = findPending(m[1], tid, true);
      if (rec) {
        rec.triggered = m[2].toLowerCase() === 'true';
        rec.severity = m[3] != null ? Number(m[3]) : null;
        rec.confidence = m[4] != null ? Number(m[4]) : null;
        rec.completed = true;
      }
      continue;
    }

    m = FINISHED_RE.exec(msg);
    if (m) {
      const monitor = m[1];
      const pending = popPending(monitor, tsMs);
      // Skip non-LLM rule monitors (e.g., agy_tool_safety) that never emit LLM Monitor prelude lines
      if (!pending && !KNOWN_LLM_MONITOR_RE.test(monitor)) {
        continue;
      }
      const triggered = m[2].toLowerCase() === 'true';
      const reason = unescapeReason(m[3] || '');
      const durationMs = parseDurationMs(m[4] || '');
      const chars = pending?.chars || 0;
      const responseChars = pending?.responseChars || 0;
      const ev = {
        monitor,
        tier: classifyMonitorTier(monitor),
        model: pending?.model || (classifyMonitorTier(monitor) === 'heavy' ? 'gemini-4-hydrogen-sonar' : 'MODEL_TIER_FLASH_LITE'),
        tsMs: pending?.tsMs || tsMs,
        createdAt: new Date(pending?.tsMs || tsMs).toISOString(),
        chars,
        responseChars,
        estInputTokens: Math.round(chars / charsPerToken),
        estOutputTokens: Math.round(responseChars / charsPerToken),
        triggered,
        severity: pending?.severity ?? null,
        confidence: pending?.confidence ?? null,
        durationMs,
        category: classifyAuditAction(reason),
        reason,
      };
      ev.eventUid = computeEventUid(ev);
      events.push(ev);
    }
  }

  const pending = {};
  const anchorMs = lastSeenTsMs || (refDate instanceof Date && Number.isFinite(refDate.getTime()) ? refDate.getTime() : Date.now());
  for (const [mon, arr] of pendingByMonitor.entries()) {
    const fresh = arr.filter((r) => anchorMs - (Number(r.tsMs) || 0) <= MAX_PENDING_AGE_MS);
    if (fresh.length > 0) pending[mon] = fresh.slice(-32);
  }
  return { events, pending };
}

/**
 * Pure parser returning only finalized events (convenience wrapper).
 */
export function parseAuditLogChunk(text, options = {}) {
  return parseAuditLogChunkWithState(text, options).events;
}

/**
 * Incrementally sync Antigravity language_server.log into JSONL truth-source + SQLite derived index.
 * Strictly read-only on language_server.log, bounded-memory chunked reads, and fail-open on any IO/format error.
 */
export function syncAuditMonitorLog(options = {}) {
  const logPath = getAntigravityLogPath(options);
  try {
    if (!fs.existsSync(logPath)) {
      return { available: false, logPath, syncedNew: 0, logSize: 0, logMtimeMs: 0 };
    }
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size === 0) {
      return { available: true, logPath, syncedNew: 0, logSize: 0, logMtimeMs: Math.trunc(stat.mtimeMs || 0) };
    }

    const paths = ensureDataDirs(options);
    const memoKey = `${paths.dataDir}|${logPath}`;
    const statSig = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    if (!options.force && AUDIT_SYNC_MEMO.get(memoKey) === statSig && fs.existsSync(paths.auditCursorFile)) {
      return { available: true, logPath, syncedNew: 0, logSize: stat.size, logMtimeMs: Math.trunc(stat.mtimeMs || 0) };
    }
    ensureIndexReady(options);

    const prevCursor = readJsonSafe(paths.auditCursorFile, null);
    const firstHash = hashFirstLine(logPath);
    const sameFile =
      prevCursor &&
      prevCursor.logPath === logPath &&
      prevCursor.firstLineHash === firstHash &&
      Number(prevCursor.offset) >= 0 &&
      Number(prevCursor.offset) <= stat.size;

    let startOffset = sameFile ? Number(prevCursor.offset) : 0;
    let pendingState = sameFile ? prevCursor?.pending : null;
    if (startOffset >= stat.size) {
      AUDIT_SYNC_MEMO.set(memoKey, statSig);
      return { available: true, logPath, syncedNew: 0, logSize: stat.size, logMtimeMs: Math.trunc(stat.mtimeMs || 0) };
    }

    const maxReadBytes = Number(options.maxReadBytes) > 0 ? Number(options.maxReadBytes) : MAX_SYNC_READ_BYTES;
    const chunkBytes = Number(options.chunkBytes) > 0 ? Number(options.chunkBytes) : READ_CHUNK_BYTES;
    const charsPerToken = options.charsPerToken || DEFAULT_CHARS_PER_TOKEN;

    const allEvents = [];
    let nextOffset = startOffset;

    const fd = fs.openSync(logPath, 'r');
    try {
      // Bound initial or huge catch-up reads to the most recent tail window aligned to a newline
      if (stat.size - startOffset > maxReadBytes) {
        const tailStart = stat.size - maxReadBytes;
        const probeLen = Math.min(64 * 1024, stat.size - tailStart);
        const probeBuf = Buffer.allocUnsafe(probeLen);
        const n = fs.readSync(fd, probeBuf, 0, probeLen, tailStart);
        const firstNl = probeBuf.subarray(0, n).indexOf(0x0a);
        startOffset = firstNl >= 0 ? tailStart + firstNl + 1 : tailStart;
        nextOffset = startOffset;
        pendingState = null;
      }

      let cursor = startOffset;
      while (cursor < stat.size) {
        const toRead = Math.min(chunkBytes, stat.size - cursor);
        const rawBuf = Buffer.allocUnsafe(toRead);
        const bytesRead = fs.readSync(fd, rawBuf, 0, toRead, cursor);
        if (bytesRead <= 0) break;
        const slice = rawBuf.subarray(0, bytesRead);
        const lastNl = slice.lastIndexOf(0x0a);
        if (lastNl < 0) {
          // Partial line at EOF or line longer than chunkBytes: stop at current cursor if at EOF
          if (cursor + bytesRead >= stat.size) break;
          // Oversized single line (> chunkBytes): skip past it safely
          cursor += bytesRead;
          nextOffset = cursor;
          continue;
        }
        const completeBuf = slice.subarray(0, lastNl + 1);
        const parsed = parseAuditLogChunkWithState(completeBuf.toString('utf8'), {
          refDate: stat.mtime,
          charsPerToken,
          initialPending: pendingState,
        });
        if (parsed.events.length > 0) allEvents.push(...parsed.events);
        pendingState = parsed.pending;
        cursor += completeBuf.length;
        nextOffset = cursor;
      }
    } finally {
      fs.closeSync(fd);
    }

    if (nextOffset === startOffset && allEvents.length === 0) {
      return { available: true, logPath, syncedNew: 0, logSize: stat.size, logMtimeMs: Math.trunc(stat.mtimeMs || 0) };
    }

    if (allEvents.length > 0) {
      const inserted = [];
      withIndexDb(options, (db) => {
        const existsStmt = prepareCached(db, 'SELECT 1 FROM audit_events WHERE event_uid = ? LIMIT 1');
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const ev of allEvents) {
            if (!existsStmt.get(ev.eventUid)) {
              upsertAuditEventRow(db, ev);
              inserted.push(ev);
            }
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      });
      if (inserted.length > 0) {
        appendJsonlBatch(paths.auditEventsLogFile, inserted);
      }
      atomicWriteJson(paths.auditCursorFile, {
        logPath,
        offset: nextOffset,
        firstLineHash: firstHash,
        pending: pendingState,
        updatedAt: new Date().toISOString(),
      });
      AUDIT_SYNC_MEMO.set(memoKey, statSig);
      return { available: true, logPath, syncedNew: inserted.length, logSize: stat.size, logMtimeMs: Math.trunc(stat.mtimeMs || 0) };
    }

    atomicWriteJson(paths.auditCursorFile, {
      logPath,
      offset: nextOffset,
      firstLineHash: firstHash,
      pending: pendingState,
      updatedAt: new Date().toISOString(),
    });
    AUDIT_SYNC_MEMO.set(memoKey, statSig);
    return { available: true, logPath, syncedNew: 0, logSize: stat.size, logMtimeMs: Math.trunc(stat.mtimeMs || 0) };
  } catch {
    return { available: false, logPath, syncedNew: 0, logSize: 0, logMtimeMs: 0 };
  }
}

/**
 * Query persisted background audit statistics for a time window [sinceMs, now].
 */
export function queryAuditStats(sinceMs = 0, foregroundInputTokens = 0, options = {}) {
  const sync = syncAuditMonitorLog(options);
  try {
    ensureIndexReady(options);
    return withIndexDb(options, (db) => {
      const since = Number(sinceMs) || 0;
      const tenMinAgo = Date.now() - 10 * 60 * 1000;

      const tierRows = prepareCached(
        db,
        `SELECT tier,
                COUNT(*) AS runs,
                SUM(CASE WHEN triggered != 0 THEN 1 ELSE 0 END) AS triggered_cnt,
                COALESCE(SUM(CASE WHEN chars > 0 THEN chars ELSE 0 END), 0) AS total_chars,
                COALESCE(SUM(CASE WHEN est_input_tokens > 0 THEN est_input_tokens ELSE 0 END) +
                         SUM(CASE WHEN est_output_tokens > 0 THEN est_output_tokens ELSE 0 END), 0) AS total_est_tokens,
                COALESCE(MAX(CASE WHEN chars > 0 THEN chars ELSE 0 END), 0) AS max_chars,
                SUM(CASE WHEN tier = 'heavy' AND ts_ms >= ? THEN 1 ELSE 0 END) AS recent_heavy_10m
         FROM audit_events
         WHERE ts_ms >= ?
         GROUP BY tier`
      ).all(tenMinAgo, since);

      const catRows = prepareCached(
        db,
        `SELECT COALESCE(NULLIF(category, ''), 'other') AS category, COUNT(*) AS cnt
         FROM audit_events
         WHERE ts_ms >= ? AND tier != 'heavy' AND triggered != 0
         GROUP BY COALESCE(NULLIF(category, ''), 'other')
         ORDER BY cnt DESC, category ASC`
      ).all(since);

      let liteRuns = 0;
      let liteEscalations = 0;
      let liteChars = 0;
      let liteEstTokens = 0;

      let heavyRuns = 0;
      let heavyTriggered = 0;
      let heavyChars = 0;
      let heavyEstTokens = 0;
      let heavyMaxChars = 0;
      let recentHeavy10m = 0;

      for (const r of tierRows) {
        if (r.tier === 'heavy') {
          heavyRuns = Number(r.runs) || 0;
          heavyTriggered = Number(r.triggered_cnt) || 0;
          heavyChars = Number(r.total_chars) || 0;
          heavyEstTokens = Number(r.total_est_tokens) || 0;
          heavyMaxChars = Number(r.max_chars) || 0;
          recentHeavy10m = Number(r.recent_heavy_10m) || 0;
        } else {
          liteRuns += Number(r.runs) || 0;
          liteEscalations += Number(r.triggered_cnt) || 0;
          liteChars += Number(r.total_chars) || 0;
          liteEstTokens += Number(r.total_est_tokens) || 0;
        }
      }

      const totalRows = liteRuns + heavyRuns;
      const totalChars = liteChars + heavyChars;
      const totalEstTokens = liteEstTokens + heavyEstTokens;
      const heavyAvgChars = heavyRuns > 0 ? Math.round(heavyChars / heavyRuns) : 0;
      const escalationRate = liteRuns > 0 ? Number(((liteEscalations / liteRuns) * 100).toFixed(1)) : 0;
      const falsePositiveRate = heavyRuns > 0 ? Number((((heavyRuns - heavyTriggered) / heavyRuns) * 100).toFixed(1)) : 0;

      const fgIn = Math.max(0, Number(foregroundInputTokens) || 0);
      const shareOfUncachedInputPct =
        fgIn + totalEstTokens > 0 ? Number(((totalEstTokens / (fgIn + totalEstTokens)) * 100).toFixed(1)) : 0;
      const heavyShareOfUncachedInputPct =
        fgIn + heavyEstTokens > 0 ? Number(((heavyEstTokens / (fgIn + heavyEstTokens)) * 100).toFixed(1)) : 0;

      const byCategory = catRows.map((r) => ({ category: r.category || 'other', count: Number(r.cnt) || 0 }));

      const latestRow = prepareCached(
        db,
        'SELECT MAX(ts_ms) AS max_ts FROM audit_events'
      ).get();
      const lastEventTsMs = Number(latestRow?.max_ts) || 0;
      const lastEventAt = lastEventTsMs > 0 ? new Date(lastEventTsMs).toISOString() : null;
      const silentGapMs = 24 * 3_600_000;
      const logSilent = Boolean(
        sync.available &&
        (sync.syncedNew || 0) === 0 &&
        (sync.logSize || 0) >= 10_240 &&
        (lastEventTsMs === 0 || (sync.logMtimeMs || 0) - lastEventTsMs > silentGapMs)
      );

      const suggestHandoff = heavyMaxChars >= 150_000 || recentHeavy10m >= 2;

      return {
        available: sync.available || totalRows > 0,
        logSilent,
        lastEventAt,
        charsPerToken: options.charsPerToken || DEFAULT_CHARS_PER_TOKEN,
        liteRuns,
        liteEscalations,
        escalationRate,
        liteChars,
        liteEstTokens,
        heavyRuns,
        heavyTriggered,
        falsePositiveRate,
        heavyChars,
        heavyAvgChars,
        heavyMaxChars,
        heavyEstTokens,
        totalChars,
        totalEstTokens,
        shareOfUncachedInputPct,
        heavyShareOfUncachedInputPct,
        recentHeavy10m,
        suggestHandoff,
        byCategory,
      };
    });
  } catch {
    return {
      available: false,
      logSilent: false,
      lastEventAt: null,
      charsPerToken: DEFAULT_CHARS_PER_TOKEN,
      liteRuns: 0,
      liteEscalations: 0,
      escalationRate: 0,
      liteChars: 0,
      liteEstTokens: 0,
      heavyRuns: 0,
      heavyTriggered: 0,
      falsePositiveRate: 0,
      heavyChars: 0,
      heavyAvgChars: 0,
      heavyMaxChars: 0,
      heavyEstTokens: 0,
      totalChars: 0,
      totalEstTokens: 0,
      shareOfUncachedInputPct: 0,
      heavyShareOfUncachedInputPct: 0,
      recentHeavy10m: 0,
      suggestHandoff: false,
      byCategory: [],
    };
  }
}
