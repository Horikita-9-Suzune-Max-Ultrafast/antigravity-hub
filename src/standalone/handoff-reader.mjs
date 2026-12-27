import fs from 'node:fs';
import path from 'node:path';
import { getConfigRoot, getAppDataDir, getDataPaths } from '../core/paths.mjs';
import { sanitizeDisplayTitle } from '../core/redact.mjs';

const RELAY_TAG_RE = /\[CONTEXT_RELAY\s+chain=([^\s\]]+)\s+hop=(\d+)\/(\d+)\]/i;

const FALLBACK_THRESHOLDS = Object.freeze({
  softPct: 72,
  hardPct: 84,
  emergencyPct: 91,
  maxHops: 4,
});

function readJsonReadonly(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

function finiteOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function normalizeThresholdsFromRaw(raw) {
  const soft = Number(raw.softThresholdPct ?? raw.soft_threshold_pct ?? raw.thresholds?.soft ?? FALLBACK_THRESHOLDS.softPct);
  const hard = Number(raw.hardThresholdPct ?? raw.hard_threshold_pct ?? raw.thresholds?.hard ?? FALLBACK_THRESHOLDS.hardPct);
  const emergency = Number(
    raw.emergencyTerminatePct ?? raw.emergency_terminate_pct ?? raw.thresholds?.emergency ?? FALLBACK_THRESHOLDS.emergencyPct
  );
  const maxHops = Number(raw.maxHops ?? raw.max_hops ?? FALLBACK_THRESHOLDS.maxHops);
  return {
    softPct: Number.isFinite(soft) && soft > 0 && soft <= 100 ? soft : FALLBACK_THRESHOLDS.softPct,
    hardPct: Number.isFinite(hard) && hard > 0 && hard <= 100 ? hard : FALLBACK_THRESHOLDS.hardPct,
    emergencyPct: Number.isFinite(emergency) && emergency > 0 && emergency <= 100 ? emergency : FALLBACK_THRESHOLDS.emergencyPct,
    maxHops: Number.isFinite(maxHops) && maxHops >= 1 ? Math.round(maxHops) : FALLBACK_THRESHOLDS.maxHops,
  };
}

export function loadHandoffConfig(options = {}) {
  // 1. Prefer Hub's built-in experimental auto-relay config (<dataDir>/relay/config.json) when enabled
  const dp = getDataPaths(options);
  const builtinRaw = readJsonReadonly(dp.relayConfigFile);
  if (builtinRaw && builtinRaw.enabled === true) {
    return {
      found: true,
      active: true,
      source: 'hub_builtin',
      thresholds: normalizeThresholdsFromRaw(builtinRaw),
      modelContextLimits:
        builtinRaw.modelContextLimits && typeof builtinRaw.modelContextLimits === 'object'
          ? builtinRaw.modelContextLimits
          : {},
    };
  }

  // 2. Fallback to external personal hook config (~/.gemini/config/hooks/context-handoff.config.json)
  const cfgRoot = getConfigRoot(options);
  const cfgPath = path.join(cfgRoot, 'hooks', 'context-handoff.config.json');
  const raw = readJsonReadonly(cfgPath);
  if (!raw) {
    return {
      found: false,
      active: false,
      source: 'none',
      thresholds: { ...FALLBACK_THRESHOLDS },
      modelContextLimits: {},
    };
  }

  return {
    found: true,
    active: raw.enabled === undefined ? true : raw.enabled === true,
    source: 'external_hook',
    thresholds: normalizeThresholdsFromRaw(raw),
    modelContextLimits: raw.modelContextLimits && typeof raw.modelContextLimits === 'object' ? raw.modelContextLimits : {},
  };
}

function readRelayTagFromTranscriptHead(conversationId, options = {}) {
  if (!conversationId) return null;
  const appDir = getAppDataDir(options);
  const tPath = path.join(appDir, 'brain', path.basename(conversationId), '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(tPath)) return null;
  try {
    const fd = fs.openSync(tPath, 'r');
    const buf = Buffer.alloc(16 * 1024);
    let n = 0;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.subarray(0, n).toString('utf8');
    const m = text.match(RELAY_TAG_RE);
    if (!m) return null;
    return {
      chainId: m[1],
      hop: Number(m[2]),
      maxHops: Number(m[3]),
    };
  } catch {
    return null;
  }
}

function readScratchHandoffState(conversationId, options = {}) {
  if (!conversationId) return null;
  const appDir = getAppDataDir(options);
  const statePath = path.join(appDir, 'brain', path.basename(conversationId), 'scratch', '.context_handoff_state.json');
  return readJsonReadonly(statePath);
}

/**
 * Normalize a single RelayNode matching Contract §2.5.
 * Never guesses parent edges from array order; separates endTokens from peakTokens.
 */
function buildNodeBase(raw = {}, fallback = {}) {
  const convId = String(raw.conversationId || raw.id || fallback.conversationId || '').trim();
  const explicitParent = raw.parentConversationId || raw.parent || null;
  const hop = finiteOrNull(raw.hop) ?? fallback.hop ?? 0;
  const relationKnown =
    typeof raw.relationKnown === 'boolean'
      ? raw.relationKnown
      : Boolean(explicitParent || (hop === 0 && !raw._legacyUnknown));

  const handoffByChildRaw = raw.handoffFromTokensByChild;
  let handoffFromTokensByChild = null;
  if (handoffByChildRaw && typeof handoffByChildRaw === 'object' && !Array.isArray(handoffByChildRaw)) {
    const cleaned = {};
    for (const [k, v] of Object.entries(handoffByChildRaw)) {
      const n = finiteOrNull(v);
      if (k && n !== null) cleaned[k] = Math.round(n);
    }
    if (Object.keys(cleaned).length > 0) handoffFromTokensByChild = cleaned;
  }

  return {
    conversationId: convId,
    parentConversationId: explicitParent,
    childConversationId: raw.childConversationId || raw.child || null,
    relationKnown,
    hop,
    maxHops: finiteOrNull(raw.maxHops) ?? fallback.maxHops ?? null,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
    title: typeof raw.title === 'string' && raw.title.trim() ? sanitizeDisplayTitle(raw.title, 80) : null,
    startTokens: finiteOrNull(raw.startTokens ?? raw.afterTokens ?? raw.handoffToTokens),
    endTokens: finiteOrNull(raw.endTokens ?? raw.beforeTokens ?? raw.handoffFromTokens),
    peakTokens: finiteOrNull(raw.peakTokens),
    handoffFromTokensByChild,
    limitTokens: finiteOrNull(raw.limitTokens),
    releasedTokens: null,
    releaseBasis: 'unavailable',
    requestCount: finiteOrNull(raw.requestCount) ?? 0,
    weightedCacheRate: finiteOrNull(raw.weightedCacheRate),
    midZeroHitCount: finiteOrNull(raw.midZeroHitCount) ?? 0,
    createdAtMs: finiteOrNull(raw.createdAtMs),
    isActiveBranch: typeof raw.isActiveBranch === 'boolean' ? raw.isActiveBranch : undefined,
    isMissingPlaceholder: raw.isMissingPlaceholder === true ? true : undefined,
    triggerPct: finiteOrNull(raw.triggerPct),
  };
}

/**
 * Strictly normalize chain topology from `.context-handoff-chains.json`.
 * - NEVER merges conversations heuristically by title.
 * - NEVER guesses parentConversationId from list/hops index order.
 * - Supports multiple hop=1 siblings under the same chainId.
 */
function parseChains(rawChains) {
  if (!rawChains || typeof rawChains !== 'object') return [];

  // Native on-disk format: { version: 1, byConversation: { [convId]: { chainId, parentConversationId, hop, maxHops, ... } } }
  if (rawChains.byConversation && typeof rawChains.byConversation === 'object' && !Array.isArray(rawChains.byConversation)) {
    const grouped = new Map(); // chainId -> Map<convId, node>
    for (const [convId, entry] of Object.entries(rawChains.byConversation)) {
      if (!convId || !entry || typeof entry !== 'object') continue;
      const chainId = String(entry.chainId || '').trim();
      if (!chainId) continue;
      if (!grouped.has(chainId)) grouped.set(chainId, new Map());
      const nodeMap = grouped.get(chainId);
      const node = buildNodeBase(entry, { conversationId: convId, hop: 0 });
      nodeMap.set(convId, node);

      // Record explicit parent->child branch handoff snapshot if present on child entry
      const parentId = node.parentConversationId;
      if (parentId) {
        if (!nodeMap.has(parentId)) {
          nodeMap.set(
            parentId,
            buildNodeBase(
              {
                conversationId: parentId,
                parentConversationId: null,
                relationKnown: true,
                isMissingPlaceholder: true,
                hop: Math.max(0, node.hop - 1),
                maxHops: node.maxHops,
              },
              { conversationId: parentId }
            )
          );
        }
        const snapTokens = finiteOrNull(entry.beforeTokens ?? entry.handoffFromTokens);
        if (snapTokens !== null) {
          const p = nodeMap.get(parentId);
          p.handoffFromTokensByChild = p.handoffFromTokensByChild || {};
          p.handoffFromTokensByChild[convId] = Math.round(snapTokens);
        }
      }
    }

    const out = [];
    for (const [chainId, nodeMap] of grouped.entries()) {
      for (const n of nodeMap.values()) {
        if (n.parentConversationId && nodeMap.has(n.parentConversationId)) {
          const p = nodeMap.get(n.parentConversationId);
          if (!p.childConversationId) p.childConversationId = n.conversationId;
        }
      }
      const nodes = [...nodeMap.values()].sort(
        (a, b) => a.hop - b.hop || (a.createdAtMs || 0) - (b.createdAtMs || 0) || a.conversationId.localeCompare(b.conversationId)
      );
      out.push({ chainId, nodes });
    }
    return out;
  }

  const entries = Array.isArray(rawChains.chains)
    ? rawChains.chains
    : Array.isArray(rawChains)
      ? rawChains
      : Object.entries(rawChains.chains || rawChains).map(([k, v]) => ({ chainId: k, ...(typeof v === 'object' && v ? v : {}) }));

  const out = [];
  for (const ch of entries) {
    if (!ch || typeof ch !== 'object') continue;
    const chainId = ch.chainId || ch.id || null;
    if (!chainId) continue;

    let nodes = [];
    if (Array.isArray(ch.nodes)) {
      nodes = ch.nodes
        .filter((n) => n && (n.conversationId || n.id))
        .map((n, idx) => buildNodeBase(n, { hop: finiteOrNull(n.hop) ?? idx }));
    } else if (Array.isArray(ch.hops)) {
      // Legacy `hops` format: DO NOT guess parentConversationId from ch.hops[idx - 1]!
      nodes = ch.hops
        .filter((n) => n && (n.conversationId || n.id))
        .map((n, idx) => {
          const hasExplicitParent = Boolean(n.parentConversationId || n.parent);
          const hop = finiteOrNull(n.hop) ?? idx;
          return buildNodeBase(
            {
              ...n,
              parentConversationId: n.parentConversationId || n.parent || null,
              childConversationId: n.childConversationId || n.child || null,
              relationKnown: typeof n.relationKnown === 'boolean' ? n.relationKnown : hasExplicitParent || hop === 0,
              _legacyUnknown: !hasExplicitParent && hop > 0,
            },
            { hop }
          );
        });
    } else if (ch.conversationId || ch.parentConversationId || ch.childConversationId) {
      nodes = [buildNodeBase(ch, { hop: finiteOrNull(ch.hop) ?? 0 })];
    }

    if (nodes.length > 0) {
      // Populate parent handoffFromTokensByChild from explicit node snapshots if available
      const byId = new Map(nodes.map((n) => [n.conversationId, n]));
      for (const n of nodes) {
        if (n.parentConversationId && byId.has(n.parentConversationId)) {
          const p = byId.get(n.parentConversationId);
          if (!p.childConversationId) p.childConversationId = n.conversationId;
        }
      }
      nodes.sort((a, b) => a.hop - b.hop || (a.createdAtMs || 0) - (b.createdAtMs || 0) || a.conversationId.localeCompare(b.conversationId));
      out.push({ chainId: String(chainId), nodes });
    }
  }
  return out;
}

/**
 * Enrich chain nodes with measured session metrics and compute honest releasedTokens / releaseBasis.
 */
function enrichChainNodes(chains, getNodeMetrics = null, pathOpts = {}) {
  for (const ch of chains) {
    const byId = new Map();
    for (const n of ch.nodes) {
      if (typeof getNodeMetrics === 'function') {
        try {
          const m = getNodeMetrics(n.conversationId);
          if (m && typeof m === 'object') {
            if (m.model && !n.model) n.model = m.model;
            if (m.title && !n.title) n.title = sanitizeDisplayTitle(m.title, 80);
            if (finiteOrNull(m.startTokens) !== null) n.startTokens = Math.round(Number(m.startTokens));
            if (finiteOrNull(m.endTokens) !== null) n.endTokens = Math.round(Number(m.endTokens));
            if (finiteOrNull(m.peakTokens) !== null) n.peakTokens = Math.round(Number(m.peakTokens));
            if (finiteOrNull(m.limitTokens) !== null) n.limitTokens = Math.round(Number(m.limitTokens));
            if (finiteOrNull(m.requestCount) !== null) n.requestCount = Math.round(Number(m.requestCount));
            if (m.weightedCacheRate !== undefined) n.weightedCacheRate = finiteOrNull(m.weightedCacheRate);
            if (finiteOrNull(m.midZeroHitCount) !== null) n.midZeroHitCount = Math.round(Number(m.midZeroHitCount));
            if (finiteOrNull(m.createdAtMs) !== null && n.createdAtMs === null) n.createdAtMs = Math.round(Number(m.createdAtMs));
            if (typeof m.isActiveBranch === 'boolean') n.isActiveBranch = m.isActiveBranch;
            if (n.isMissingPlaceholder && (m.title || finiteOrNull(m.endTokens) !== null || (finiteOrNull(m.requestCount) ?? 0) > 0)) {
              delete n.isMissingPlaceholder;
            }
          }
        } catch {
          // fail open
        }
      }

      // Check per-branch snapshot inside parent scratch state if available
      if (n.parentConversationId && pathOpts?.appDataDir) {
        const scratch = readScratchHandoffState(n.parentConversationId, pathOpts);
        const snap = finiteOrNull(
          scratch?.handoffFromTokensByChild?.[n.conversationId] ??
            (scratch?.childConversationId === n.conversationId ? scratch?.handoffFromTokens ?? scratch?.beforeTokens : null)
        );
        if (snap !== null) {
          n._parentBranchSnapshotTokens = Math.round(snap);
        }
      }
      byId.set(n.conversationId, n);
    }

    for (const n of ch.nodes) {
      if (!n.relationKnown || !n.parentConversationId) {
        n.releasedTokens = null;
        n.releaseBasis = 'unavailable';
        continue;
      }
      const parent = byId.get(n.parentConversationId);
      if (!parent) {
        n.releasedTokens = null;
        n.releaseBasis = 'unavailable';
        continue;
      }
      const branchSnap =
        parent.handoffFromTokensByChild?.[n.conversationId] ??
        n._parentBranchSnapshotTokens ??
        null;

      if (finiteOrNull(branchSnap) !== null && n.startTokens !== null) {
        n.releasedTokens = Math.round(Number(branchSnap) - n.startTokens);
        n.releaseBasis = 'branch_snapshot';
      } else if (parent.endTokens !== null && n.startTokens !== null) {
        n.releasedTokens = Math.round(parent.endTokens - n.startTokens);
        n.releaseBasis = 'parent_end_estimate';
      } else {
        n.releasedTokens = null;
        n.releaseBasis = 'unavailable';
      }
      delete n._parentBranchSnapshotTokens;
    }
  }
  return chains;
}

function mergeParsedChains(primaryChains = [], secondaryChains = []) {
  const byChainId = new Map();
  for (const list of [secondaryChains, primaryChains]) {
    for (const ch of list) {
      if (!ch?.chainId || !Array.isArray(ch.nodes)) continue;
      if (!byChainId.has(ch.chainId)) {
        byChainId.set(ch.chainId, new Map());
      }
      const nodeMap = byChainId.get(ch.chainId);
      for (const n of ch.nodes) {
        if (!n?.conversationId) continue;
        nodeMap.set(n.conversationId, n);
      }
    }
  }
  const merged = [];
  for (const [chainId, nodeMap] of byChainId.entries()) {
    const nodes = [...nodeMap.values()].sort(
      (a, b) => a.hop - b.hop || (a.createdAtMs || 0) - (b.createdAtMs || 0) || a.conversationId.localeCompare(b.conversationId)
    );
    if (nodes.length > 0) merged.push({ chainId, nodes });
  }
  return merged;
}

export function readHandoffContext({ conversationId = null, listChains = false, pathOpts = {}, getNodeMetrics = null } = {}) {
  const cfg = loadHandoffConfig(pathOpts);
  const dp = getDataPaths(pathOpts);
  const builtinChains = parseChains(readJsonReadonly(dp.relayChainsFile));
  const externalChainsPath = path.join(getConfigRoot(pathOpts), 'hooks', '.context-handoff-chains.json');
  const externalChains = parseChains(readJsonReadonly(externalChainsPath));
  const chains = enrichChainNodes(mergeParsedChains(builtinChains, externalChains), getNodeMetrics, pathOpts);

  if (listChains && !conversationId) {
    return {
      ok: true,
      configFound: cfg.found,
      relayActive: Boolean(cfg.active || chains.length > 0),
      configSource: cfg.source || 'none',
      thresholds: cfg.thresholds,
      modelContextLimits: cfg.modelContextLimits,
      chains,
    };
  }

  let matchedChain = null;
  let matchedNode = null;
  if (conversationId) {
    for (const c of chains) {
      const n = c.nodes.find((x) => x.conversationId === conversationId);
      if (n) {
        matchedChain = c;
        matchedNode = n;
        break;
      }
    }
  }

  const tag = conversationId ? readRelayTagFromTranscriptHead(conversationId, pathOpts) : null;
  const scratchState = conversationId ? readScratchHandoffState(conversationId, pathOpts) : null;

  const hop = matchedNode?.hop ?? tag?.hop ?? (Number.isFinite(Number(scratchState?.hop)) ? Number(scratchState.hop) : null);
  const maxHops = matchedNode?.maxHops ?? tag?.maxHops ?? cfg.thresholds.maxHops;
  const chainId = matchedChain?.chainId ?? tag?.chainId ?? scratchState?.chainId ?? null;
  const relayActive = Boolean(cfg.active || chains.length > 0 || matchedChain || tag || scratchState);

  return {
    ok: true,
    configFound: cfg.found,
    relayActive,
    configSource: cfg.source || 'none',
    thresholds: cfg.thresholds,
    modelContextLimits: cfg.modelContextLimits,
    chainId,
    hop,
    maxHops,
    parentConversationId: matchedNode?.parentConversationId || scratchState?.parentConversationId || null,
    childConversationId: matchedNode?.childConversationId || scratchState?.childConversationId || null,
    relationKnown: matchedNode ? matchedNode.relationKnown : Boolean(scratchState?.parentConversationId || hop === 0),
    chain: matchedChain,
    chains: listChains ? chains : undefined,
    source: matchedNode ? 'chains_json' : tag ? 'transcript_tag' : scratchState ? 'scratch_state' : 'config_only',
  };
}
