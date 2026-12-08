import {
  listPromptsState,
  upsertPrompt,
  deletePrompt,
  togglePinPrompt,
  recordPromptUse,
  updatePromptPrefs,
  exportPromptsBundle,
  importPromptsBundle,
  clearStarterPrompts,
  resetStarterPrompts,
  loadPromptsStore,
} from './store.mjs';
import { extractPromptVariables, renderPromptTemplate } from './template.mjs';
import { DEFAULT_PROMPT_CATEGORIES, buildStarterPresets } from './seeds.mjs';
import { buildPromptCreatorMetaPrompt, buildPromptsCliAddCommand } from './creator.mjs';

export {
  listPromptsState,
  upsertPrompt,
  deletePrompt,
  togglePinPrompt,
  recordPromptUse,
  updatePromptPrefs,
  exportPromptsBundle,
  importPromptsBundle,
  clearStarterPrompts,
  resetStarterPrompts,
  loadPromptsStore,
  extractPromptVariables,
  renderPromptTemplate,
  DEFAULT_PROMPT_CATEGORIES,
  buildStarterPresets,
  buildPromptCreatorMetaPrompt,
  buildPromptsCliAddCommand,
};

export function handlePromptsAction(args = {}, options = {}) {
  const action = String(args.action || 'list').trim();
  switch (action) {
    case 'list':
      return listPromptsState({ ...options, lastRev: args.lastRev || null });
    case 'upsert':
      return upsertPrompt(
        {
          id: args.id,
          title: args.title,
          content: args.content,
          category: args.category,
          pinned: args.pinned,
          action: args.presetAction ?? args.defaultAction,
        },
        options
      );
    case 'delete':
      return deletePrompt(args.id, options);
    case 'toggle_pin':
      return togglePinPrompt(args.id, args.pinned, options);
    case 'record_use':
      return recordPromptUse(args.id, options);
    case 'update_prefs':
      return updatePromptPrefs(
        {
          defaultAction: args.defaultAction,
          sortBy: args.sortBy,
          categories: args.categories,
          addCategory: args.addCategory,
          removeCategory: args.removeCategory,
        },
        options
      );
    case 'export_json':
      return { bundle: exportPromptsBundle(options) };
    case 'import_json':
      return importPromptsBundle(args.payload, args.mode, options);
    case 'clear_starters':
      return clearStarterPrompts(options);
    case 'reset_starters':
      return resetStarterPrompts(options);
    case 'build_creator_prompt':
      return buildPromptCreatorMetaPrompt(
        { userRequest: args.userRequest || '', lang: args.lang },
        options
      );
    default:
      throw new Error(`Unknown prompts action: ${action}`);
  }
}
