import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getCandidateAppDataDirs } from './paths.mjs';
import { createLruCache, safeStatSig } from './fs-utils.mjs';

const MIN_VALID_EPOCH_MS = 1_600_000_000_000; // ~2020-09
const MAX_VALID_EPOCH_MS = 2_500_000_000_000; // ~2049-03
const MAX_TTFT_MS = 300_000;
const MAX_MODEL_DURATION_MS = 600_000;

const nativeMetricsCache = createLruCache(32); // normDbPath -> { sig, dbSize, maxIdx, incompleteIdxs: Set<number>, map, quality }
const TRAILING_RECHECK_WINDOW = 6;
const MAX_INCOMPLETE_TRACKED = 32;
const MAX_INCOMPLETE_LAG = 20;

export function clearNativeStepMetricsCache() {
  nativeMetricsCache.clear();
}

function isCompleteNativeMetric(m) {
  return (
    m != null &&
    m.modelDurationMs != null &&
    m.ttftMs != null &&
    m.thinkingTokens != null &&
    m.contentTokens != null
  );
}

function pruneIncompleteIdxs(incompleteIdxs, maxIdx) {
  if (!(incompleteIdxs instanceof Set) || incompleteIdxs.size === 0) return new Set();
  const kept = [...incompleteIdxs]
    .filter((idx) => Number.isFinite(idx) && idx >= 0 && maxIdx - idx <= MAX_INCOMPLETE_LAG)
    .sort((a, b) => b - a)
    .slice(0, MAX_INCOMPLETE_TRACKED);
  return new Set(kept);
}

function getFileSizeOrNeg(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return -1;
  }
}

/**
 * Locate Antigravity's read-only local conversation SQLite DB (<appDataDir>/conversations/<id>.db).
 */
export function findNativeConversationDbPath(conversationId, options = {}) {
  if (!conversationId || typeof conversationId !== 'string') return null;
  const safeId = path.basename(conversationId);
  if (!safeId || safeId === '.' || safeId === '..') return null;

  for (const appDir of getCandidateAppDataDirs(options)) {
    const dbPath = path.join(appDir, 'conversations', `${safeId}.db`);
    if (fs.existsSync(dbPath)) return dbPath;
  }
  return null;
}

/**
 * Return a cheap stat signature covering both <id>.db and <id>.db-wal so callers know when metrics changed.
 */
export function getNativeDbSignature(conversationId, options = {}) {
  const dbPath = findNativeConversationDbPath(conversationId, options);
  if (!dbPath) return '-';
  return `${safeStatSig(dbPath)}|${safeStatSig(`${dbPath}-wal`)}`;
}

// ==================== Zero-Dep Protobuf Wire Reader ====================

function decodeVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let off = offset;
  while (off < buf.length) {
    const b = buf[off++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return [result, off];
    }
    shift += 7n;
    if (shift > 64n) return [null, buf.length];
  }
  return [null, buf.length];
}

function parseProtoFields(buf) {
  const fields = {};
  let off = 0;
  while (off < buf.length) {
    const [tag, o1] = decodeVarint(buf, off);
    if (tag === null) return null;
    off = o1;
    const fieldNum = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (fieldNum <= 0 || fieldNum > 10_000) return null;

    if (wire === 0) {
      const [val, o2] = decodeVarint(buf, off);
      if (val === null) return null;
      off = o2;
      const numVal = Number(val);
      (fields[fieldNum] ||= []).push(numVal);
    } else if (wire === 1) {
      if (off + 8 > buf.length) return null;
      off += 8;
    } else if (wire === 2) {
      const [lenBig, o2] = decodeVarint(buf, off);
      if (lenBig === null) return null;
      const len = Number(lenBig);
      if (len < 0 || o2 + len > buf.length) return null;
      const sub = buf.subarray(o2, o2 + len);
      off = o2 + len;
      (fields[fieldNum] ||= []).push(sub);
    } else if (wire === 5) {
      if (off + 4 > buf.length) return null;
      off += 4;
    } else {
      return null;
    }
  }
  return fields;
}

function parseProtoTimestampMs(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  const msg = parseProtoFields(buf);
  if (!msg) return null;
  const seconds = msg[1]?.[0];
  const nanos = msg[2]?.[0] ?? 0;
  if (!Number.isFinite(seconds) || !Number.isFinite(nanos)) return null;
  if (nanos < 0 || nanos >= 1_000_000_000) return null;
  const ms = seconds * 1000 + nanos / 1_000_000;
  if (ms < MIN_VALID_EPOCH_MS || ms > MAX_VALID_EPOCH_MS) return null;
  return ms;
}

/**
 * Parse a single Antigravity `steps.metadata` protobuf blob into validated timing + exact token split.
 * Strictly self-validating & fail-open: returns null if any invariant fails (immune to future schema drift).
 */
export function parseNativeStepMetadataBlob(blob) {
  if (!blob) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  if (buf.length < 8) return null;

  const root = parseProtoFields(buf);
  if (!root) return null;

  const createdAtMs = parseProtoTimestampMs(root[1]?.[0]);
  const firstTokenAtMs = parseProtoTimestampMs(root[6]?.[0]);
  const completedAtMs = parseProtoTimestampMs(root[7]?.[0]) ?? parseProtoTimestampMs(root[8]?.[0]);

  let ttftMs = null;
  let modelDurationMs = null;
  let decodeDurationMs = null;

  if (createdAtMs != null && completedAtMs != null) {
    const total = completedAtMs - createdAtMs;
    if (total >= 50 && total <= MAX_MODEL_DURATION_MS) {
      modelDurationMs = Number(total.toFixed(1));
      if (firstTokenAtMs != null) {
        const ttft = firstTokenAtMs - createdAtMs;
        const decode = completedAtMs - firstTokenAtMs;
        if (ttft >= 10 && ttft <= MAX_TTFT_MS && decode >= -5 && ttft <= total + 5) {
          ttftMs = Number(ttft.toFixed(1));
          decodeDurationMs = Number(Math.max(0, decode).toFixed(1));
        }
      }
    }
  }

  let thinkingTokens = null;
  let contentTokens = null;
  const usageBuf = root[9]?.[0];
  if (Buffer.isBuffer(usageBuf)) {
    const u = parseProtoFields(usageBuf);
    if (u) {
      const outTok = u[3]?.[0];
      const thinkTok = u[9]?.[0];
      const contentTok = u[10]?.[0];
      if (
        Number.isFinite(outTok) &&
        outTok > 0 &&
        Number.isFinite(thinkTok) &&
        Number.isFinite(contentTok) &&
        thinkTok >= 0 &&
        contentTok >= 0 &&
        thinkTok + contentTok === outTok
      ) {
        thinkingTokens = thinkTok;
        contentTokens = contentTok;
      }
    }
  }

  if (modelDurationMs == null && thinkingTokens == null) return null;
  return {
    createdAtMs,
    firstTokenAtMs,
    completedAtMs,
    ttftMs,
    modelDurationMs,
    decodeDurationMs,
    thinkingTokens,
    contentTokens,
  };
}

function computeQuality(map, hasDb, hadError) {
  if (!hasDb) return 'db_unavailable';
  if (hadError && map.size === 0) return 'db_unavailable';
  if (map.size === 0) return 'transcript_fallback';
  let complete = 0;
  for (const m of map.values()) {
    if (isCompleteNativeMetric(m)) complete++;
  }
  if (complete === map.size) return 'native_db_full';
  return 'native_db_partial';
}

/**
 * Load per-step native millisecond TTFT, pure model duration, exact thinking/content token split,
 * and quality metadata from Antigravity's local read-only SQLite conversation store.
 *
 * Fixes in-place update blind spot:
 * - Detects DB shrink/replacement and triggers full rescan.
 * - Re-checks trailing 6 steps + tracked incompleteIdxs (bounded to 32, dropped after lagging > 20 steps).
 */
export function loadNativeStepMetricsDetailed(conversationId, options = {}) {
  const dbPath = findNativeConversationDbPath(conversationId, options);
  if (!dbPath) {
    return { map: new Map(), quality: 'db_unavailable', completeCount: 0, totalCount: 0, maxIdx: -1, dbPath: null, dbSize: -1, sig: '-', error: null };
  }

  const key = process.platform === 'win32' ? path.resolve(dbPath).toLowerCase() : path.resolve(dbPath);
  const dbSize = getFileSizeOrNeg(dbPath);
  const sig = `${safeStatSig(dbPath)}|${safeStatSig(`${dbPath}-wal`)}`;
  const cached = nativeMetricsCache.get(key);
  if (cached && cached.sig === sig) {
    let completeCount = 0;
    for (const m of cached.map.values()) {
      if (isCompleteNativeMetric(m)) completeCount++;
    }
    return {
      map: cached.map,
      quality: cached.quality,
      completeCount,
      totalCount: cached.map.size,
      maxIdx: cached.maxIdx,
      dbPath,
      dbSize: cached.dbSize,
      sig,
      error: null,
    };
  }

  let map = new Map();
  let maxIdx = -1;
  let incompleteIdxs = new Set();
  let db = null;
  let errMsg = null;

  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 500;');

    let canIncremental = false;
    let dbMaxIdx = -1;
    if (
      cached &&
      cached.maxIdx >= 0 &&
      cached.map instanceof Map &&
      dbSize >= 0 &&
      cached.dbSize >= 0 &&
      dbSize >= cached.dbSize
    ) {
      const maxRow = db.prepare('SELECT MAX(idx) AS maxIdx FROM steps').get();
      if (maxRow && maxRow.maxIdx != null) {
        dbMaxIdx = Number(maxRow.maxIdx);
        if (Number.isFinite(dbMaxIdx) && dbMaxIdx >= cached.maxIdx) {
          canIncremental = true;
        }
      } else if (maxRow && maxRow.maxIdx == null && cached.maxIdx < 0) {
        canIncremental = true;
      }
    }

    if (canIncremental) {
      map = new Map(cached.map);
      maxIdx = Math.max(cached.maxIdx, dbMaxIdx);
      incompleteIdxs = new Set(cached.incompleteIdxs instanceof Set ? cached.incompleteIdxs : []);
      const windowStart = Math.max(0, cached.maxIdx - TRAILING_RECHECK_WINDOW);
      const extraIdxs = [...incompleteIdxs].filter((idx) => Number.isFinite(idx) && idx >= 0 && idx < windowStart);

      let rows;
      if (extraIdxs.length > 0) {
        const placeholders = extraIdxs.map(() => '?').join(',');
        rows = db
          .prepare(`SELECT idx, metadata FROM steps WHERE idx > ? OR idx >= ? OR idx IN (${placeholders})`)
          .all(cached.maxIdx, windowStart, ...extraIdxs);
      } else {
        rows = db
          .prepare('SELECT idx, metadata FROM steps WHERE idx > ? OR idx >= ?')
          .all(cached.maxIdx, windowStart);
      }

      for (const row of rows) {
        if (row == null || !Number.isFinite(Number(row.idx))) continue;
        const idxNum = Number(row.idx);
        if (idxNum > maxIdx) maxIdx = idxNum;
        if (!row.metadata) {
          incompleteIdxs.add(idxNum);
          continue;
        }
        const parsed = parseNativeStepMetadataBlob(row.metadata);
        if (parsed) {
          map.set(idxNum, parsed);
          if (isCompleteNativeMetric(parsed)) {
            incompleteIdxs.delete(idxNum);
          } else {
            incompleteIdxs.add(idxNum);
          }
        } else {
          incompleteIdxs.add(idxNum);
        }
      }
      incompleteIdxs = pruneIncompleteIdxs(incompleteIdxs, maxIdx);
    } else {
      const rows = db.prepare('SELECT idx, metadata FROM steps').all();
      for (const row of rows) {
        if (row == null || !Number.isFinite(Number(row.idx))) continue;
        const idxNum = Number(row.idx);
        if (idxNum > maxIdx) maxIdx = idxNum;
        if (!row.metadata) {
          incompleteIdxs.add(idxNum);
          continue;
        }
        const parsed = parseNativeStepMetadataBlob(row.metadata);
        if (parsed) {
          map.set(idxNum, parsed);
          if (!isCompleteNativeMetric(parsed)) {
            incompleteIdxs.add(idxNum);
          }
        } else {
          incompleteIdxs.add(idxNum);
        }
      }
      incompleteIdxs = pruneIncompleteIdxs(incompleteIdxs, maxIdx);
    }

    const quality = computeQuality(map, true, false);
    nativeMetricsCache.set(key, { sig, dbSize, maxIdx, incompleteIdxs, map, quality });

    let completeCount = 0;
    for (const m of map.values()) {
      if (isCompleteNativeMetric(m)) completeCount++;
    }
    return { map, quality, completeCount, totalCount: map.size, maxIdx, dbPath, dbSize, sig, error: null };
  } catch (err) {
    errMsg = err?.message || String(err);
    // Strictly fail-open: never block telemetry when host DB is absent, locked, or changed
    if (cached && cached.map instanceof Map) {
      let completeCount = 0;
      for (const m of cached.map.values()) {
        if (isCompleteNativeMetric(m)) completeCount++;
      }
      return {
        map: cached.map,
        quality: cached.quality || 'transcript_fallback',
        completeCount,
        totalCount: cached.map.size,
        maxIdx: cached.maxIdx,
        dbPath,
        dbSize: cached.dbSize,
        sig,
        error: errMsg,
      };
    }
    return { map: new Map(), quality: 'db_unavailable', completeCount: 0, totalCount: 0, maxIdx: -1, dbPath, dbSize, sig, error: errMsg };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Backward-compatible loader returning only the Map<stepIdx, NativeMetric>.
 */
export function loadNativeStepMetrics(conversationId, options = {}) {
  return loadNativeStepMetricsDetailed(conversationId, options).map;
}
