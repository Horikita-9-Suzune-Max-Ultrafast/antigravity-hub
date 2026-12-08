import { getDataPaths } from '../../core/paths.mjs';
import { appendJsonl, ensureDataDirs } from '../../core/storage.mjs';
import { redactObject } from '../../core/redact.mjs';

export const KNOWN_KEYS = new Set([
  'conversationId',
  'conversation_id',
  'rootConversationId',
  'root_conversation_id',
  'parentConversationId',
  'parent_conversation_id',
  'workspacePaths',
  'workspace_paths',
  'transcriptPath',
  'transcript_path',
  'artifactDirectoryPath',
  'artifact_directory_path',
  'executionId',
  'execution_id',
  'modelName',
  'model_name',
  'model',
  'isBattleMode',
  'is_battle_mode',
  'lastUserInput',
  'last_user_input',
  'agentName',
  'agent_name',
  'callerContext',
  'caller_context',
  'hookEventName',
  'hook_event_name',
  'event',
  'cwd',
  'working_directory',
  'trajectorySource',
  'trajectory_source',
  'invocationNum',
  'invocation_num',
  'initialNumSteps',
  'initial_num_steps',
  'executionNum',
  'execution_num',
  'terminationReason',
  'termination_reason',
  'error',
  'fullyIdle',
  'fully_idle',
  'continuationActive',
  'continuation_active',
  'toolCall',
  'tool_call',
  'stepIdx',
  'step_idx',
  'stepIndex',
  'step_index',
  'invokedBy',
  'invoked_by',
  'modelOutput',
  'model_output',
  'modelThinking',
  'model_thinking',
  'finalModelOutput',
  'final_model_output',
  'result',
]);

const SNAKE_COMPAT_KEYS = [
  'conversation_id',
  'root_conversation_id',
  'parent_conversation_id',
  'workspace_paths',
  'transcript_path',
  'artifact_directory_path',
  'execution_id',
  'model_name',
  'is_battle_mode',
  'agent_name',
  'caller_context',
  'hook_event_name',
  'trajectory_source',
  'invocation_num',
  'continuation_active',
  'termination_reason',
  'working_directory',
  'invoked_by',
  'model_output',
  'model_thinking',
  'final_model_output',
];

/**
 * Returns true if a historical schema-drift entry was solely caused by unknown keys
 * that have since been adopted into KNOWN_KEYS.
 */
export function isDriftEntryResolvedByKnownKeys(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const reasons = Array.isArray(entry.reasons) ? entry.reasons : [];
  if (reasons.length === 0) return false;
  if (!reasons.every((r) => typeof r === 'string' && r.startsWith('unknown_keys:'))) {
    return false;
  }
  const unknownKeys = Array.isArray(entry.unknownKeys)
    ? entry.unknownKeys
    : reasons.flatMap((r) => r.slice('unknown_keys:'.length).split(',').filter(Boolean));
  return unknownKeys.length > 0 && unknownKeys.every((k) => KNOWN_KEYS.has(k));
}

/**
 * Normalize Antigravity Hook stdin payload across schema versions (camelCase & snake_case)
 * and record sanitized contract drift observations without ever throwing.
 */
export function normalizeHookPayload(raw, fallbackEvent = '', options = {}) {
  const driftReasons = [];
  let payload = raw;

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      payload = {};
      driftReasons.push('empty_payload');
    } else {
      try {
        payload = JSON.parse(trimmed);
      } catch (err) {
        recordDrift(
          {
            event: fallbackEvent || 'unknown',
            reasons: ['malformed_json'],
            error: err.message,
            rawPreview: trimmed.slice(0, 240),
          },
          options
        );
        return {
          ok: false,
          malformed: true,
          event: fallbackEvent || 'unknown',
          normalized: null,
          driftReasons: ['malformed_json'],
        };
      }
    }
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    recordDrift(
      {
        event: fallbackEvent || 'unknown',
        reasons: ['non_object_payload'],
        payloadType: Array.isArray(payload) ? 'array' : typeof payload,
      },
      options
    );
    return {
      ok: false,
      malformed: true,
      event: fallbackEvent || 'unknown',
      normalized: null,
      driftReasons: ['non_object_payload'],
    };
  }

  const keys = Object.keys(payload);
  const unknownKeys = keys.filter((k) => !KNOWN_KEYS.has(k));
  const snakeKeys = keys.filter((k) => SNAKE_COMPAT_KEYS.includes(k));

  if (unknownKeys.length > 0) driftReasons.push(`unknown_keys:${unknownKeys.slice(0, 10).join(',')}`);
  if (snakeKeys.length > 0) driftReasons.push(`snake_case_fallback:${snakeKeys.slice(0, 10).join(',')}`);

  const workspacePathsRaw = payload.workspacePaths ?? payload.workspace_paths;
  const workspacePaths = Array.isArray(workspacePathsRaw)
    ? workspacePathsRaw.map(String).filter(Boolean)
    : typeof workspacePathsRaw === 'string' && workspacePathsRaw
      ? [workspacePathsRaw]
      : [];

  const cwd = String(payload.cwd ?? payload.working_directory ?? workspacePaths[0] ?? '').trim();
  const event = String(payload.hookEventName ?? payload.hook_event_name ?? payload.event ?? fallbackEvent ?? '').trim();
  const conversationId = String(payload.conversationId ?? payload.conversation_id ?? '').trim();
  const rootConversationId = String(payload.rootConversationId ?? payload.root_conversation_id ?? '').trim();
  const parentConversationId = String(payload.parentConversationId ?? payload.parent_conversation_id ?? '').trim();
  const executionId = String(payload.executionId ?? payload.execution_id ?? '').trim();
  const agentName = String(payload.agentName ?? payload.agent_name ?? '').trim();
  const transcriptPath = String(payload.transcriptPath ?? payload.transcript_path ?? '').trim();
  const artifactDirectoryPath = String(payload.artifactDirectoryPath ?? payload.artifact_directory_path ?? '').trim();
  const modelName = String(payload.modelName ?? payload.model_name ?? payload.model ?? '').trim();
  const lastUserInput = String(payload.lastUserInput ?? payload.last_user_input ?? '').trim();

  if (!conversationId) driftReasons.push('missing_conversation_id');

  const normalized = {
    event,
    conversationId,
    rootConversationId,
    parentConversationId,
    executionId,
    agentName,
    workspacePaths,
    projectDir: cwd || workspacePaths[0] || '',
    transcriptPath,
    artifactDirectoryPath,
    modelName,
    lastUserInput,
    invocationNum: Number(payload.invocationNum ?? payload.invocation_num ?? 0) || 0,
    initialNumSteps: Number(payload.initialNumSteps ?? payload.initial_num_steps ?? 0) || 0,
    executionNum: Number(payload.executionNum ?? payload.execution_num ?? 0) || 0,
    terminationReason: String(payload.terminationReason ?? payload.termination_reason ?? ''),
    error: String(payload.error ?? ''),
    fullyIdle: Boolean(payload.fullyIdle ?? payload.fully_idle ?? true),
    continuationActive: Boolean(payload.continuationActive ?? payload.continuation_active ?? false),
  };

  if (driftReasons.length > 0) {
    recordDrift(
      {
        event: normalized.event || fallbackEvent || 'unknown',
        reasons: driftReasons,
        unknownKeys,
        sample: redactObject(payload),
      },
      options
    );
  }

  return {
    ok: true,
    malformed: false,
    event: normalized.event,
    normalized,
    driftReasons,
  };
}

export function recordDrift(entry, options = {}) {
  try {
    const paths = ensureDataDirs(options);
    appendJsonl(paths.driftLogFile, {
      ts: new Date().toISOString(),
      ...redactObject(entry),
    });
  } catch {
    // Drift logging must never crash the hook
  }
}
