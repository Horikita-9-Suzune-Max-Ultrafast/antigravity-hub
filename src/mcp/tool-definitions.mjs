import { ACCEPTED_MODULE_INPUTS } from '../core/module-registry.mjs';
import { APP_REVIEW_TOOL_DEF } from './handlers/review.mjs';
import { APP_PROMPTS_TOOL_DEF } from './handlers/prompts.mjs';
import { APP_MONITOR_RPC_TOOL_DEF } from './handlers/monitor-proxy.mjs';

export const APP_RESOURCE_URI = 'ui://context-cache/dashboard.html';
export const STEPS_RESOURCE_URI = 'ui://context-cache/steps.html';
export const PROMPTS_RESOURCE_URI = 'ui://context-cache/prompts.html';
export const PROBE_RESOURCE_URI = 'ui://context-cache-probe/monitor.html';
export const APP_RESOURCE_MIME = 'text/html;profile=mcp-app';

const APP_ONLY_META = { ui: { visibility: ['app'] } };

export const TOOL_DEFINITIONS = [
  // ==================== 5 Slim Model-Visible Tools ====================
  {
    name: 'ctx_open_monitor',
    title: 'Antigravity Hub',
    description:
      'Open the modular Antigravity Hub (Context Monitor & Vault, Local Code Review, Ecosystem Governance, and optional Client Mods).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional conversation ID to inspect' },
        projectDir: { type: 'string', description: 'Optional workspace directory' },
        module: { type: 'string', enum: [...ACCEPTED_MODULE_INPUTS], description: 'Initial console module (legacy i18n/appearance aliases map to clientMods)' },
        tab: { type: 'string', enum: ['context', 'calls', 'stats', 'vault', 'settings'], description: 'Initial view tab' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Antigravity Hub' },
          { type: 'global', title: 'Antigravity Hub' },
        ],
      },
    },
  },
  {
    name: 'ctx_brief',
    title: 'Get Project Context Brief',
    description: 'Return a compact (<500 tokens) cross-session project brief with Git branch/HEAD staleness info.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Workspace or repository path' },
        budgetTokens: { type: 'number', description: 'Optional token budget (max 490)' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'ctx_save',
    title: 'Save Cross-Session Memory',
    description: 'Persist a redacted project decision, architecture note, working state, or pitfall to the external Context Vault.',
    inputSchema: {
      type: 'object',
      required: ['title', 'summary'],
      properties: {
        kind: { type: 'string', enum: ['working_state', 'decision', 'architecture', 'pitfall', 'checkpoint'] },
        title: { type: 'string', description: 'Concise title' },
        summary: { type: 'string', description: 'Key conclusion, rationale, or constraint' },
        tags: { type: 'array', items: { type: 'string' } },
        projectDir: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'ctx_search',
    title: 'Search Cross-Session Vault',
    description: 'Full-text search (FTS5) project memories across sessions.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        kind: { type: 'string', enum: ['all', 'working_state', 'decision', 'architecture', 'pitfall', 'checkpoint'] },
        projectDir: { type: 'string' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'ctx_doctor',
    title: 'Run Plugin Health Diagnostics',
    description: 'Check external truth source, SQLite FTS5 index, hook contract drift, circuit breaker, and optionally repair.',
    inputSchema: {
      type: 'object',
      properties: {
        repair: { type: 'boolean', description: 'Rebuild SQLite index and reset circuit breaker if true' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },

  // ==================== 9 App-Only Private Tools (+ Steps Pane) (0 LLM Tokens) ====================
  {
    name: 'app_get_context_breakdown',
    title: 'App: Get Context Breakdown',
    description: 'Private UI tool returning active context breakdown, deferred MCP tools, inventories, bloat attribution, and safe read-only redacted asset preview.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['breakdown', 'preview_asset'] },
        filePath: { type: 'string' },
        conversationId: { type: 'string' },
        followActive: { type: 'boolean' },
        projectDir: { type: 'string' },
        lastRev: { type: 'string' },
        force: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_calls',
    title: 'App: Get Multi-Agent Call Telemetry',
    description: 'Private UI tool returning main and subagent step calls, TPS, cache drop attribution, and summaries.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['calls', 'usage_stats'] },
        range: { type: 'string', enum: ['today', '24h', '7d', '30d', 'all'] },
        conversationId: { type: 'string' },
        followActive: { type: 'boolean' },
        agentFilter: { type: 'string', enum: ['all', 'main', 'sub'] },
        modelFilter: { type: 'string' },
        onlyDrop: { type: 'boolean' },
        lastRev: { type: 'string' },
        force: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_vault_manage',
    title: 'App: Manage Context Vault & Handoff Capsule',
    description: 'Private UI tool for listing, searching, saving, archiving memories and building dual-view handoff capsules.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'archive', 'capsule'] },
        conversationId: { type: 'string' },
        projectDir: { type: 'string' },
        query: { type: 'string' },
        kind: { type: 'string' },
        id: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        selectedDecisionIds: { type: 'array', items: { type: 'string' } },
        selectedFiles: { type: 'array', items: { type: 'string' } },
        selectedArtifacts: { type: 'array', items: { type: 'string' } },
        budgetPreset: { type: 'string', enum: ['compact', 'standard', 'full'] },
        budgetTokens: { type: 'number' },
        activeGoal: { type: 'string' },
        touchedFiles: { type: 'array', items: { type: 'string' } },
        artifacts: { type: 'array', items: { type: 'string' } },
        nextAction: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_config_manage',
    title: 'App: Manage Plugin Settings & Popout Window',
    description: 'Private UI tool for reading/updating plugin settings, syncing active session, restarting Antigravity, and controlling the 127.0.0.1 popout window.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'get', 'update', 'open_popout', 'close_popout',
            'set_active_session', 'restart_plugin', 'restart_antigravity', 'check_update', 'apply_update',
            'get_hooks_mode', 'set_hooks_mode', 'restore_custom_hooks',
            'get_relay_config', 'update_relay_config',
          ],
        },
        mode: { type: 'string' },
        confirm: { type: 'boolean' },
        overwriteCustom: { type: 'boolean' },
        backupPath: { type: 'string' },
        patch: { type: 'object' },
        conversationId: { type: 'string' },
        projectDir: { type: 'string' },
        forceNew: { type: 'boolean' },
        relaunchPopout: { type: 'boolean' },
        force: { type: 'boolean' },
        theme: { type: 'string', enum: ['light', 'dark'] },
        dryRun: { type: 'boolean' },
        installDir: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_doctor_action',
    title: 'App: Run Doctor Maintenance Action',
    description: 'Private UI tool for diagnostics, SQLite FTS5 index rebuild, sanitized backup export, and circuit reset.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['diagnose', 'rebuild_index', 'export_backup', 'reset_circuit', 'repair'] },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_i18n_manage',
    title: 'App: Client Runtime Status & Restore',
    description: 'Read-only ASAR runtime status check and lossless original app.asar restore (localization isolated).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'restore_patch'],
        },
      },
      additionalProperties: true,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_governance_manage',
    title: 'App: Manage Antigravity Ecosystem & Harness Governance',
    description: 'Private UI tool for scanning Effective Harness stack, 4-pillar offline linting, guarded toggles, profiles, and snapshots.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'overview', 'lint', 'preview_file', 'toggle_plugin', 'toggle_mcp',
            'set_plugin_pin', 'set_item_category', 'set_lint_ignore',
            'list_profiles', 'save_profile', 'delete_profile', 'preview_profile',
            'apply_profile', 'list_snapshots', 'preview_rollback', 'rollback_snapshot',
          ],
        },
      },
      additionalProperties: true,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_appearance_manage',
    title: 'App: Manage Antigravity Wallpaper & Appearance',
    description: 'Private UI tool for managing zero-intrusion hot-reload wallpapers, local folders, rotation, and emergency disable.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'status', 'update_config', 'import_wallpaper', 'delete_wallpaper',
            'scan_folder', 'pick_folder', 'next_wallpaper', 'emergency_off', 'apply_runtime',
          ],
        },
      },
      additionalProperties: true,
    },
    _meta: APP_ONLY_META,
  },
  APP_REVIEW_TOOL_DEF,
  APP_PROMPTS_TOOL_DEF,
  APP_MONITOR_RPC_TOOL_DEF,
  {
    name: 'app_open_steps',
    title: '步骤清单',
    description: 'Standalone pinned Steps checklist panel for the auxiliary side pane (auto-tracks update_steps and update_focus).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional conversation ID to track' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: STEPS_RESOURCE_URI,
        visibility: ['app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '步骤清单' },
        ],
      },
    },
  },
  {
    name: 'app_open_prompts',
    title: '提示词预设',
    description: 'Standalone pinned Prompt Presets quick-trigger panel for the auxiliary side pane.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: PROMPTS_RESOURCE_URI,
        visibility: ['app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '提示词预设' },
        ],
      },
    },
  },
];
