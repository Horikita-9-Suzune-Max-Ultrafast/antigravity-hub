import { handlePromptsAction, listPromptsState } from '../../core/prompts/index.mjs';

export const APP_PROMPTS_TOOL_DEF = {
  name: 'app_prompts_manage',
  title: 'App: Manage Prompt Presets',
  description:
    'Private UI tool for listing, creating, editing, pinning, tracking usage, importing/exporting, and configuring global prompt presets.',
  inputSchema: {
    type: 'object',
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        enum: [
          'list',
          'upsert',
          'delete',
          'toggle_pin',
          'record_use',
          'update_prefs',
          'export_json',
          'import_json',
          'clear_starters',
          'reset_starters',
          'build_creator_prompt',
        ],
      },
      lastRev: { type: 'string' },
      userRequest: { type: 'string' },
      lang: { type: 'string' },
      id: { type: 'string' },
      title: { type: 'string' },
      content: { type: 'string' },
      category: { type: 'string' },
      pinned: { type: 'boolean' },
      presetAction: { type: 'string', enum: ['inherit', 'send', 'attach', 'copy'] },
      defaultAction: { type: 'string', enum: ['send', 'attach', 'copy'] },
      sortBy: { type: 'string', enum: ['smart', 'recent', 'frequent', 'title'] },
      categories: { type: 'array', items: { type: 'string' } },
      addCategory: { type: 'string' },
      removeCategory: { type: 'string' },
      payload: {},
      mode: { type: 'string', enum: ['merge', 'replace'] },
    },
    additionalProperties: false,
  },
  _meta: { ui: { visibility: ['app'] } },
};

function toolOk(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function toolErr(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: String(message || 'Unknown error') }],
  };
}

export function dispatchPromptsTool(args = {}, options = {}) {
  try {
    const res = handlePromptsAction(args, options);
    const label = args.action === 'list' ? `Loaded ${res.totalCount ?? 0} prompt presets.` : `Prompt presets action "${args.action}" completed.`;
    return toolOk(label, res);
  } catch (err) {
    return toolErr(err?.message || String(err));
  }
}

export function handleOpenPrompts(args = {}, ctx = {}) {
  try {
    const data = listPromptsState(ctx.options || {});
    return toolOk(`Prompt Presets ready (${data.totalCount} presets).`, {
      prompts: data,
    });
  } catch (err) {
    return toolErr(err?.message || String(err));
  }
}
