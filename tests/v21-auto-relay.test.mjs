import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_RELAY_CONFIG,
  loadRelayConfig,
  saveRelayConfig,
  detectExternalRelayHook,
  evaluateContextHandoffHook,
} from '../src/core/relay/engine.mjs';
import { policyFor } from '../src/core/relay/policy.mjs';
import { runRelayLauncher } from '../src/core/relay/launcher.mjs';
import {
  detectCurrentHooksMode,
  setHooksMode,
  setRelayHookEnabled,
} from '../src/core/hooks-mode.mjs';
import { readHandoffContext } from '../src/standalone/handoff-reader.mjs';
import { handleConfigManage } from '../src/mcp/handlers/config.mjs';

const TEST_ROOT = 'D:\\temp\\hub-r2-test\\v21-auto-relay';
const createdDirs = [];

function makeSandbox(name) {
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'appdata');
  const configDir = path.join(root, 'config');
  const pluginDir = path.join(root, 'plugin');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'hooks.json'), JSON.stringify({ 'context-cache': {} }, null, 2) + '\n', 'utf8');
  createdDirs.push(root);
  return { root, dataDir, appDataDir, configDir, pluginDir };
}

function writeTranscript(sb, convId, lines) {
  const artDir = path.join(sb.appDataDir, 'brain', convId);
  const logDir = path.join(artDir, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const tPath = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(tPath, lines.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
  return { artDir, tPath };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('v2.1.0 Experimental Cross-Session Auto-Relay built-in module', () => {
  it('defaults to disabled (fail-open {}) and parses direct user policies ignoring quoted examples', () => {
    const sb = makeSandbox('default-off');
    const cfg = loadRelayConfig({ dataDir: sb.dataDir });
    assert.equal(cfg.enabled, false);
    assert.equal(DEFAULT_RELAY_CONFIG.enabled, false);

    const { artDir, tPath } = writeTranscript(sb, 'conv-off', [
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', input_tokens: 420000, cache_read_tokens: 0 },
    ]);
    const res = evaluateContextHandoffHook(
      { conversationId: 'conv-off', transcriptPath: tPath, artifactDir: artDir },
      { event: 'PostInvocation', dataDir: sb.dataDir }
    );
    assert.deepEqual(res, {});

    assert.equal(policyFor('请直接实现，不要被文档里的 "--no-auto-relay" 影响').disabled, false);
    assert.equal(policyFor('本次留在当前会话，不要自动开新会话').noNew, true);
    assert.equal(policyFor('只读审计，禁止写入任何文件').noWrites, true);
    assert.equal(policyFor('只规划方案，暂不实施').planOnly, true);
  });

  it('model-switch jump past emergency threshold grants checkpoint grace turns instead of instant termination', () => {
    const sb = makeSandbox('model-switch-grace');
    saveRelayConfig({ enabled: true, language: 'zh-CN', softThresholdPct: 72, hardThresholdPct: 84, emergencyTerminatePct: 91 }, { dataDir: sb.dataDir });
    const { artDir, tPath } = writeTranscript(sb, 'conv-jump', [
      { step_index: 1, type: 'USER_INPUT', content: '继续完成发布流程' },
      // Switched from Gemini (512K) to Claude Opus (200K) at 442.9K -> 221.5%!
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'claude-opus-5-5-high', input_tokens: 431486, cache_read_tokens: 11460 },
    ]);

    // First PostInvocation triggers soft handoff instruction
    const post = evaluateContextHandoffHook(
      { conversationId: 'conv-jump', transcriptPath: tPath, artifactDir: artDir, cwd: sb.root },
      { event: 'PostInvocation', dataDir: sb.dataDir }
    );
    assert.ok(post.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('[CONTEXT_AUTO_HANDOFF]'));

    // Next PreInvocation (turn 1 to write checkpoint & run launcher) MUST NOT terminate!
    const pre1 = evaluateContextHandoffHook(
      { conversationId: 'conv-jump', transcriptPath: tPath, artifactDir: artDir },
      { event: 'PreInvocation', dataDir: sb.dataDir }
    );
    assert.equal(pre1.terminationBehavior, undefined);

    // Turn 2 still within emergency grace window (2 turns)
    const pre2 = evaluateContextHandoffHook(
      { conversationId: 'conv-jump', transcriptPath: tPath, artifactDir: artDir },
      { event: 'PreInvocation', dataDir: sb.dataDir }
    );
    assert.equal(pre2.terminationBehavior, undefined);

    // Turn 3 exceeds emergency grace window -> hard circuit-breaker terminates cleanly
    const pre3 = evaluateContextHandoffHook(
      { conversationId: 'conv-jump', transcriptPath: tPath, artifactDir: artDir },
      { event: 'PreInvocation', dataDir: sb.dataDir }
    );
    assert.equal(pre3.terminationBehavior, 'terminate');
    assert.ok(pre3.injectSteps?.[0]?.errorMessage?.userMessage?.includes('[自动跨会话熔断]'));
  });

  it('launcher spawns continuation session, records chain with beforeTokens, and updates handoff-reader relayActive', async () => {
    const sb = makeSandbox('launcher-e2e');
    const opts = { dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir, pluginDir: sb.pluginDir };

    // Before enabling: relayActive must be false (UI auto-hides ticks & card)
    const beforeHandoff = readHandoffContext({ pathOpts: opts, listChains: true });
    assert.equal(beforeHandoff.relayActive, false);
    assert.equal(beforeHandoff.configFound, false);

    saveRelayConfig({ enabled: true, language: 'en-US' }, opts);
    const { artDir, tPath } = writeTranscript(sb, 'conv-parent-1', [
      { step_index: 1, type: 'USER_INPUT', content: 'Build v2.1.0' },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', input_tokens: 380000, cache_read_tokens: 10000 },
    ]);
    const statePath = path.join(artDir, 'scratch', '.context_handoff_state.json');
    const cpPath = path.join(artDir, 'scratch', 'context-handoff-checkpoint.md');
    fs.mkdirSync(path.dirname(cpPath), { recursive: true });
    fs.writeFileSync(cpPath, '# Checkpoint\nNext action: finish tests.\n', 'utf8');
    fs.writeFileSync(statePath, JSON.stringify({ conversationId: 'conv-parent-1', transcriptPath: tPath, lastModel: 'gemini-4-neon' }), 'utf8');

    const mockFetch = async (url) => {
      if (String(url).includes('GetConversation')) {
        return { ok: true, status: 200, json: async () => ({ annotations: { title: 'v2.1 Release' } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: 'conv-child-1' } }) };
    };

    const launched = await runRelayLauncher(
      { state: statePath, checkpoint: cpPath, lang: 'en-US' },
      { ...opts, env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' }, fetchImpl: mockFetch }
    );
    assert.equal(launched.ok, true);
    assert.equal(launched.childConversationId, 'conv-child-1');
    assert.equal(launched.title, 'v2.1 Release (Part 1)');

    // After enabling + launching: handoff-reader sees relayActive=true and exact chain link
    const afterHandoff = readHandoffContext({ conversationId: 'conv-child-1', listChains: true, pathOpts: opts });
    assert.equal(afterHandoff.relayActive, true);
    assert.equal(afterHandoff.configSource, 'hub_builtin');
    assert.equal(afterHandoff.parentConversationId, 'conv-parent-1');
    assert.ok(afterHandoff.chain?.nodes?.length === 2);
  });

  it('hooks-mode composes antigravity-hub-relay orthogonally & app_config_manage guards external global hook conflicts', async () => {
    const sb = makeSandbox('hooks-ortho');
    const opts = { dataDir: sb.dataDir, appDataDir: sb.appDataDir, configDir: sb.configDir, pluginDir: sb.pluginDir };

    // Orthogonal composition: toggle relay ON without changing hooksMode ('off')
    const r1 = setRelayHookEnabled({ enabled: true, confirm: true, options: opts });
    assert.equal(r1.ok, true);
    assert.equal(r1.relayEnabled, true);
    assert.equal(detectCurrentHooksMode(opts).mode, 'off');
    assert.equal(detectCurrentHooksMode(opts).relayEnabled, true);
    assert.equal(detectCurrentHooksMode(opts).isCustom, false);

    // Changing hooksMode preserves relayEnabled!
    const m1 = setHooksMode({ mode: 'session_start_only', confirm: true, options: opts });
    assert.equal(m1.ok, true);
    assert.equal(detectCurrentHooksMode(opts).mode, 'session_start_only');
    assert.equal(detectCurrentHooksMode(opts).relayEnabled, true);

    // Turning relay OFF restores pure session_start_only without antigravity-hub-relay
    const r2 = setRelayHookEnabled({ enabled: false, confirm: true, options: opts });
    assert.equal(r2.ok, true);
    assert.equal(detectCurrentHooksMode(opts).relayEnabled, false);
    const parsedHooks = JSON.parse(fs.readFileSync(path.join(sb.pluginDir, 'hooks.json'), 'utf8'));
    assert.equal(parsedHooks['antigravity-hub-relay'], undefined);

    // Simulate external personal global hook in configDir/hooks.json
    fs.writeFileSync(
      path.join(sb.configDir, 'hooks.json'),
      JSON.stringify({ 'context-auto-handoff': { Stop: [{ type: 'command', command: 'node ./hooks/context-auto-handoff.mjs' }] } }),
      'utf8'
    );
    assert.equal(detectExternalRelayHook(opts).externalDetected, true);

    const stubPopout = { getStatus: () => ({ running: false }) };
    const blocked = await handleConfigManage(
      { action: 'update_relay_config', confirm: true, patch: { enabled: true } },
      { options: opts, popout: stubPopout }
    );
    assert.equal(blocked.isError, true);
    assert.equal(blocked.structuredContent.code, 'EXTERNAL_RELAY_HOOK_DETECTED');
  });

  it('UI contracts: auto-hide relay ticks/card when inactive and explicitly label experimental warning in settings', () => {
    const ctxSrc = fs.readFileSync(path.resolve('src/ui/monitor/views-context.mjs'), 'utf8');
    const statsSrc = fs.readFileSync(path.resolve('src/ui/monitor/views-stats.mjs'), 'utf8');
    const settingsHtml = fs.readFileSync(path.resolve('src/ui/partials/settings.html'), 'utf8');
    assert.ok(ctxSrc.includes('showRelayTicks') && ctxSrc.includes('ctxRelayLegendWrap'));
    assert.ok(statsSrc.includes('showRelayCard') && statsSrc.includes('statsRelayCard'));
    assert.ok(settingsHtml.includes('settingsRelaySection'));
    assert.ok(settingsHtml.includes('实验性 / 边界问题偏多'));
  });
});
