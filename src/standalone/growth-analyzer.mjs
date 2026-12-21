import path from 'node:path';

const TRUNCATION_RE = /\b(truncated|omitted|partial read|showing bytes \d+-\d+ of \d+)\b|截断|省略/i;

const ALLOWED_COMMAND_BINARIES = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'git',
  'pwsh',
  'powershell',
  'cmd',
  'python',
  'python3',
  'pip',
  'cargo',
  'rustc',
  'go',
  'rg',
  'esbuild',
  'sqlite3',
  'dotnet',
  'csc',
  'curl',
  'wget',
  'code',
]);

const ALLOWED_EXTENSIONS = new Set([
  '.mjs',
  '.js',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.css',
  '.scss',
  '.html',
  '.htm',
  '.json',
  '.md',
  '.mdx',
  '.py',
  '.rs',
  '.go',
  '.sql',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.ps1',
  '.sh',
  '.cmd',
  '.bat',
  '.txt',
  '.csv',
]);

function classifyToolName(rawName) {
  const name = String(rawName || '').toLowerCase();
  if (name === 'read_file' || name === 'view_file' || name === 'view_file_outline' || name === 'view_code_item') {
    return 'read_file';
  }
  if (name === 'edit_file' || name === 'write_file' || name === 'replace_file_content' || name === 'multi_replace_file_content') {
    return 'edit_write';
  }
  if (name === 'run_command' || name === 'command_status') {
    return 'run_command';
  }
  if (name.includes('search') || name.includes('grep') || name.includes('find')) {
    return 'search';
  }
  if (name.includes('mcp') || name.startsWith('call_mcp')) {
    return 'mcp';
  }
  return 'other_tool';
}

function toolCategoryLabel(kind) {
  const map = {
    read_file: '读取文件',
    edit_write: '编辑文件',
    run_command: '命令输出',
    search: '搜索查询',
    user_input: '用户输入',
    system_inject: '系统注入',
    media: '媒体附件',
    mcp: 'MCP 工具',
    other_tool: '其他工具',
    batch_output: '批次工具输出',
    prev_output: '上轮模型输出',
  };
  return map[kind] || '其他工具';
}

function toolDisplayLabel(kind, count) {
  const map = {
    read_file: '多文件读取',
    edit_write: '文件编辑/写入',
    run_command: '命令输出',
    search: '搜索查询',
    user_input: '用户输入',
    system_inject: '系统/Hook 注入',
    media: '媒体附件',
    mcp: 'MCP 工具',
    other_tool: '其他工具',
    batch_output: '批次工具输出',
    prev_output: '上轮模型输出',
  };
  const base = map[kind] || '其他工具';
  return count > 1 ? `${base} ×${count}` : base;
}

/**
 * Extract ONLY a whitelisted executable name (zero arguments, zero paths) from CommandLine.
 */
function extractSafeProgramName(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return 'command';
  const trimmed = commandLine.trim();
  if (!trimmed) return 'command';
  // Extract first token without crossing args
  const firstMatch = trimmed.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const rawToken = (firstMatch && (firstMatch[1] || firstMatch[2] || firstMatch[3])) || '';
  if (!rawToken) return 'command';
  const base = path.basename(rawToken).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, '');
  if (ALLOWED_COMMAND_BINARIES.has(base)) return base;
  return 'command';
}

/**
 * Classify a file path into a whitelisted extension (or '其他' for unknown/sensitive extensions).
 * NEVER returns basename, directory, or full path.
 */
function extractSafeExtension(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const clean = rawPath.replace(/^"|"$/g, '').trim();
  if (!clean) return null;
  const ext = path.extname(clean).toLowerCase();
  if (ALLOWED_EXTENSIONS.has(ext)) return ext;
  return '其他';
}

function getToolCallId(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const raw = tc.id ?? tc.call_id ?? tc.callId ?? tc.tool_call_id ?? tc.toolCallId ?? null;
  return raw ? String(raw) : null;
}

function getToolResultCallId(step) {
  if (!step || typeof step !== 'object') return null;
  const raw = step.toolCallId ?? step.tool_call_id ?? step.call_id ?? step.callId ?? null;
  return raw ? String(raw) : null;
}

function safeEstChars(val) {
  if (!val) return 0;
  if (typeof val === 'string') return val.length;
  try {
    return JSON.stringify(val).length;
  } catch {
    return 0;
  }
}

/**
 * Privacy-safe, non-invasive growth batch attribution (R1A-05 + R1A-07 + Contract §2.4).
 *
 * Guarantees:
 * - ZERO raw command lines, command arguments, tool outputs, absolute/relative paths, or filenames (basenames).
 * - File ops expose ONLY deduplicated touchedFileCount + whitelisted extensions ('其他' for unknown/sensitive).
 * - Command ops expose ONLY controlled category or whitelisted executable name.
 * - Tool results match tool calls by explicit call ID first; falls back honestly to 'batch_fallback'
 *   whenever IDs are missing and counts mismatch, order is ambiguous, or user/system messages interleave.
 * - Checks both content truncation markers AND structured truncated_fields.
 */
export function analyzeGrowthBatch({ steps, prevPlannerIdx, curPlannerIdx, prevPlannerStep = null }) {
  if (!Array.isArray(steps) || curPlannerIdx <= prevPlannerIdx || curPlannerIdx >= steps.length) {
    return null;
  }

  const counts = new Map();
  const charsByKind = new Map();
  const items = [];
  const touchedFileKeys = new Set();
  const extCounts = new Map();
  let outputTruncated = false;

  const recordTouchedFile = (rawPath) => {
    if (!rawPath || typeof rawPath !== 'string') return;
    const norm = rawPath.replace(/^"|"$/g, '').trim().replace(/\\/g, '/').toLowerCase();
    if (!norm) return;
    if (touchedFileKeys.has(norm)) return;
    touchedFileKeys.add(norm);
    const ext = extractSafeExtension(rawPath) || '其他';
    extCounts.set(ext, (extCounts.get(ext) || 0) + 1);
  };

  const addEntry = (kind, safeLabel, estChars, stepIndex) => {
    counts.set(kind, (counts.get(kind) || 0) + 1);
    charsByKind.set(kind, (charsByKind.get(kind) || 0) + Math.max(0, estChars));
    if (items.length < 12) {
      items.push({
        kind,
        label: String(safeLabel || toolCategoryLabel(kind)).slice(0, 32),
        estChars: Math.max(0, Math.round(estChars)),
        stepIndex,
      });
    }
  };

  const prevToolCalls = prevPlannerStep && Array.isArray(prevPlannerStep.toolCalls) ? prevPlannerStep.toolCalls : [];
  if (prevPlannerStep && Array.isArray(prevPlannerStep.truncatedFields) && prevPlannerStep.truncatedFields.length > 0) {
    outputTruncated = true;
  }

  const tcById = new Map();
  const tcKindByIdx = [];
  for (let idx = 0; idx < prevToolCalls.length; idx++) {
    const tc = prevToolCalls[idx];
    const kind = classifyToolName(tc?.name);
    tcKindByIdx.push(kind);
    const args = tc?.args || {};

    let safeLabel = toolCategoryLabel(kind);
    if (kind === 'run_command') {
      const prog = extractSafeProgramName(args.CommandLine || args.commandLine || '');
      safeLabel = prog !== 'command' ? `命令:${prog}` : '命令';
    } else if (kind === 'read_file' || kind === 'edit_write') {
      const rawPath = args.Path || args.path || args.AbsolutePath || args.TargetFile || '';
      if (rawPath) {
        recordTouchedFile(String(rawPath));
        const ext = extractSafeExtension(String(rawPath)) || '其他';
        safeLabel = `${toolCategoryLabel(kind)} (${ext})`;
      }
    } else if (kind === 'search') {
      const rawPath = args.SearchPath || args.path || '';
      if (rawPath) {
        const ext = extractSafeExtension(String(rawPath));
        safeLabel = ext && ext !== '其他' ? `搜索 (${ext})` : '搜索';
      }
    }

    const est = safeEstChars(tc?.args);
    addEntry(kind, safeLabel, est, prevPlannerStep.stepIndex);
    const id = getToolCallId(tc);
    if (id) tcById.set(id, { idx, kind });
  }

  // Gather intermediate steps
  let sawInterleavedNonTool = false;
  let sawToolResultAfterInterleave = false;
  const toolResultSteps = [];
  for (let i = Math.max(0, prevPlannerIdx + 1); i < curPlannerIdx; i++) {
    const s = steps[i];
    if (!s) continue;
    const contentLen = typeof s.content === 'string' ? s.content.length : 0;
    if (Array.isArray(s.truncatedFields) && s.truncatedFields.length > 0) {
      outputTruncated = true;
    }
    if (typeof s.content === 'string' && TRUNCATION_RE.test(s.content)) {
      outputTruncated = true;
    }

    if (s.type === 'USER_INPUT') {
      sawInterleavedNonTool = true;
      addEntry('user_input', `Step #${s.stepIndex} 用户输入`, contentLen, s.stepIndex);
      if (s.mediaCount > 0) {
        addEntry('media', `附件 ×${s.mediaCount}`, 0, s.stepIndex);
      }
      continue;
    }

    if (s.type === 'SYSTEM_MESSAGE') {
      sawInterleavedNonTool = true;
      addEntry('system_inject', `Step #${s.stepIndex} 系统注入`, contentLen, s.stepIndex);
      continue;
    }

    if (s.mediaCount > 0) {
      addEntry('media', `媒体附件 ×${s.mediaCount}`, 0, s.stepIndex);
    }

    if (s.type !== 'PLANNER_RESPONSE') {
      if (sawInterleavedNonTool) sawToolResultAfterInterleave = true;
      toolResultSteps.push({ step: s, contentLen });
    }
  }

  // Determine pairing confidence honestly
  let pairingConfidence = 'exact';
  const matchedResultsById = new Map();
  let allResultsHaveIds = toolResultSteps.length > 0;
  for (const entry of toolResultSteps) {
    const rid = getToolResultCallId(entry.step);
    if (!rid || !tcById.has(rid)) {
      allResultsHaveIds = false;
    } else {
      matchedResultsById.set(entry, tcById.get(rid));
    }
  }

  if (toolResultSteps.length === 0) {
    pairingConfidence = prevToolCalls.length === 0 ? 'exact' : 'batch_fallback';
  } else if (allResultsHaveIds) {
    // Explicit ID match succeeded for every tool result regardless of order
    pairingConfidence = 'exact';
    for (const entry of toolResultSteps) {
      const m = matchedResultsById.get(entry);
      charsByKind.set(m.kind, (charsByKind.get(m.kind) || 0) + Math.max(0, entry.contentLen));
      if (items[m.idx]) {
        items[m.idx].estChars += Math.max(0, Math.round(entry.contentLen));
      }
    }
  } else {
    // Check whether positional pairing is trustworthy
    const canPairSequentially =
      prevToolCalls.length > 0 &&
      toolResultSteps.length === prevToolCalls.length &&
      !sawToolResultAfterInterleave;

    if (canPairSequentially) {
      pairingConfidence = 'exact';
      for (let i = 0; i < toolResultSteps.length; i++) {
        const entry = toolResultSteps[i];
        const pairedKind = tcKindByIdx[i];
        // Guard against obvious source mismatch (e.g. command output paired with read_file)
        if (entry.step.source && /command/i.test(entry.step.source) && pairedKind !== 'run_command') {
          pairingConfidence = 'batch_fallback';
          break;
        }
      }
    } else {
      pairingConfidence = 'batch_fallback';
    }

    if (pairingConfidence === 'exact') {
      for (let i = 0; i < toolResultSteps.length; i++) {
        const entry = toolResultSteps[i];
        const pairedKind = tcKindByIdx[i];
        charsByKind.set(pairedKind, (charsByKind.get(pairedKind) || 0) + Math.max(0, entry.contentLen));
        if (items[i]) {
          items[i].estChars += Math.max(0, Math.round(entry.contentLen));
        }
      }
    } else {
      // Honest batch fallback: DO NOT guess 1-to-1 pairing
      let batchOutputChars = 0;
      let batchCommandChars = 0;
      let batchCommandCount = 0;
      let batchOtherCount = 0;
      for (const entry of toolResultSteps) {
        if (entry.step.source && /command/i.test(entry.step.source)) {
          batchCommandChars += Math.max(0, entry.contentLen);
          batchCommandCount++;
        } else {
          batchOutputChars += Math.max(0, entry.contentLen);
          batchOtherCount++;
        }
      }
      if (batchCommandCount > 0) {
        addEntry('run_command', `命令输出批次 ×${batchCommandCount}`, batchCommandChars, toolResultSteps[0].step.stepIndex);
      }
      if (batchOtherCount > 0) {
        addEntry('batch_output', `批次工具输出 ×${batchOtherCount}`, batchOutputChars, toolResultSteps[0].step.stepIndex);
      }
    }
  }

  const totalChars = [...charsByKind.values()].reduce((a, b) => a + b, 0);
  const distinctKinds = [...counts.keys()].filter((k) => k !== 'prev_output');
  const mixedBatch = distinctKinds.length > 1;

  const sortedByImpact = [...counts.entries()].sort((a, b) => {
    const ca = charsByKind.get(a[0]) || 0;
    const cb = charsByKind.get(b[0]) || 0;
    if (cb !== ca) return cb - ca;
    return b[1] - a[1];
  });

  const primaryEntry = sortedByImpact[0] || null;
  let primaryDriver = primaryEntry ? toolDisplayLabel(primaryEntry[0], primaryEntry[1]) : '常规推进';
  if (mixedBatch) {
    primaryDriver = `混合批次 / ${primaryDriver}`;
  }

  const batchBreakdown = sortedByImpact.map(([kind, count]) => {
    const approxChars = Math.round(charsByKind.get(kind) || 0);
    const sharePct = totalChars > 0 ? Math.round((approxChars / totalChars) * 100) : null;
    return {
      kind,
      label: toolCategoryLabel(kind),
      count,
      sharePct,
      approxChars,
    };
  });

  const touchedFileExtensions = [...extCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([extension, count]) => ({ extension, count }));

  return {
    primaryDriver,
    mixedBatch,
    pairingConfidence,
    outputTruncated,
    totalEstChars: Math.round(totalChars),
    prevOutputTokens: Number(prevPlannerStep?.outputTokens ?? 0),
    prevOutputNote: '上轮模型输出单列参考，不能假定 100% 进入下轮上下文。',
    batchBreakdown,
    touchedFileCount: touchedFileKeys.size,
    touchedFileExtensions,
    // Safe backwards-compatible aliases (zero private paths/commands)
    shares: batchBreakdown.map((b) => ({
      kind: b.kind,
      label: toolDisplayLabel(b.kind, b.count),
      count: b.count,
      estChars: b.approxChars,
      estPct: b.sharePct,
    })),
    items,
  };
}
