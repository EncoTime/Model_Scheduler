/**
 * DeepSeek Harness Cordis Plugin Entry (`dsh-model-scheduler`).
 * Works seamlessly across `desktop`, `web`, `headless`, and `sdk` profiles.
 */

import { registerSchedulerHooks } from './hooks.mjs';
import { registerSchedulerLlmAdapter } from './llm-adapter.mjs';
import { registerSchedulerPromptSections } from './prompt-section.mjs';
import { registerSchedulerRpc } from './rpc.mjs';
import { ModelSchedulerService, PLUGIN_VERSION } from './service.mjs';
import { registerSchedulerSkill } from './skill-provider.mjs';
import { registerSchedulerTools } from './tools.mjs';

export const name = 'dsh-model-scheduler';
export const inject = [];

export async function apply(ctx, config = {}) {
  const hostProfile = ctx?.get?.('profileContext')?.name || config?.hostProfile || 'web';
  const service = new ModelSchedulerService({
    dataDir: config?.dataDir || '',
    hostProfile,
    logger: ctx?.logger || null,
    getDeepSeekAccount: () => ctx?.get?.('deepseekAccount') || null,
    getDeepSeekAuth: () => ctx?.get?.('deepseekAuth') || null,
    getPluginManager: () => ctx?.get?.('pluginManager') || null,
    getHmr: () => ctx?.get?.('hmr') || null,
    getLlm: () => ctx?.get?.('llm') || null,
    getAgentTeams: () => ctx?.get?.('agentTeams') || ctx?.agentTeams || null,
  });

  await service.init();

  if (typeof ctx.provide === 'function') {
    ctx.provide('modelScheduler', service);
  } else {
    ctx.modelScheduler = service;
  }

  const eventDisposers = [];
  if (typeof ctx?.on === 'function') {
    const safeSub = (event, fn) => {
      try {
        const dispose = ctx.on(event, fn);
        if (typeof dispose === 'function') eventDisposers.push(dispose);
      } catch {
        // ignore missing event support in minimal host mocks
      }
    };
    safeSub('deepseek-account/signed-out', () => service.invalidateDshAccountCache());
    safeSub('credentials/record-updated', () => service.invalidateDshAccountCache());
    safeSub('credentials/reference-updated', (ref) => {
      if (!ref || String(ref) === 'DEEPSEEK_API_KEY') {
        service.invalidateDshAccountCache();
      }
    });
  }

  ctx.effect(() => () => {
    for (const dispose of eventDisposers.splice(0)) {
      try {
        dispose();
      } catch {
        // ignore disposer failures
      }
    }
    return service.shutdown();
  }, 'model-scheduler: graceful shutdown');

  registerSchedulerTools(ctx, service);
  registerSchedulerRpc(ctx, service);
  if (!config?.disableHooks && !service.isNested) {
    registerSchedulerHooks(ctx, service);
  }
  if (!service.isNested) {
    registerSchedulerSkill(ctx, service);
    registerSchedulerPromptSections(ctx, service);
  }
  registerSchedulerLlmAdapter(ctx, service);

  ctx?.logger?.info?.(`dsh-model-scheduler v${PLUGIN_VERSION} loaded (profile=${hostProfile})`);
}

export { ModelSchedulerService, PLUGIN_VERSION };
