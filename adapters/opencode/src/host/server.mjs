/**
 * OpenCode v2 Server Plugin entrypoint (`opencode-model-scheduler` -> `./dist/server.js`).
 * Uses official `@opencode/plugin` v2 lifecycle, typed RPC, transforms, and hooks.
 * Never reads private OpenCode auth files and never exposes `app_*` admin tools to LLMs.
 */

import { openLoopbackUrlInBrowser } from '#core/loopback-console-server.mjs';

import { registerOpencodeCommands } from './commands.mjs';
import { OpencodeConsoleServer } from './console-server.mjs';
import { registerOpencodeDirectProvider } from './direct-provider.mjs';
import { registerOpencodeHooks } from './hooks.mjs';
import { resolveRpcContract } from './rpc-contract.mjs';
import { ModelSchedulerOpencodeService, PLUGIN_VERSION } from './service.mjs';
import { registerOpencodeSkill } from './skill-provider.mjs';
import { registerOpencodeTools } from './tools.mjs';

export const ModelSchedulerPlugin = {
  id: 'model-scheduler',
  async setup(ctx) {
    const dataDir =
      typeof ctx?.options?.dataDir === 'string' ? ctx.options.dataDir : '';
    const service = new ModelSchedulerOpencodeService({
      dataDir,
      hostProfile: ctx?.options?.hostProfile || 'cli',
      logger: ctx?.logger || null,
    });
    await service.init();

    const consoleServer = new OpencodeConsoleServer({
      service,
      logger: ctx?.logger || null,
    });

    const ensureConsoleUrl = async ({ openBrowser = false } = {}) => {
      const url = await consoleServer.start();
      const opened = openBrowser ? openLoopbackUrlInBrowser(url) : false;
      return { ok: true, url, port: consoleServer.port, opened };
    };

    const disposers = [];

    if (ctx?.rpc && typeof ctx.rpc.register === 'function') {
      const contract = await resolveRpcContract();
      const rpcReg = await ctx.rpc.register(contract, {
        async console_info() {
          const info = await ensureConsoleUrl({ openBrowser: false });
          return {
            ok: true,
            url: info.url,
            port: info.port,
            version: PLUGIN_VERSION,
            triggerMode: service.store.config.triggerMode || 'keywords',
            activeRunsCount: service.router?.getActiveRunsSummary?.().length || 0,
            dataDir: service.dataDir,
          };
        },
        async console_open(input = {}) {
          const info = await ensureConsoleUrl({ openBrowser: Boolean(input.openBrowser) });
          return {
            ok: true,
            url: info.url,
            opened: info.opened,
            message: info.opened
              ? `Opened Model Scheduler console at ${info.url}`
              : `Model Scheduler console is available at ${info.url}`,
          };
        },
        async routing_summary() {
          const res = await service.getRoutingSummary();
          return { ok: true, text: res.text, summary: res.data };
        },
        async set_trigger_mode(input = {}) {
          try {
            const mode = input.mode === 'global' ? 'global' : 'keywords';
            await service.callAppEndpoint('app_manage_triggers', {
              action: 'set_mode',
              mode,
            });
            return { ok: true, triggerMode: service.store.config.triggerMode || mode };
          } catch (err) {
            return {
              ok: false,
              triggerMode: service.store.config.triggerMode || 'keywords',
              error: err?.message || String(err),
            };
          }
        },
      });
      disposers.push(() => rpcReg?.dispose?.());
    }

    if (ctx?.tool && typeof ctx.tool.transform === 'function') {
      const toolReg = await registerOpencodeTools(ctx, service, { ensureConsoleUrl });
      disposers.push(() => toolReg?.dispose?.());
    }

    if (!service.isNested && ctx?.skill && typeof ctx.skill.transform === 'function') {
      const disposeSkill = await registerOpencodeSkill(ctx, service);
      disposers.push(disposeSkill);
    }

    if (ctx?.command && typeof ctx.command.transform === 'function') {
      const cmdReg = await registerOpencodeCommands(ctx, service, { ensureConsoleUrl });
      disposers.push(() => cmdReg?.dispose?.());
    }

    if (!ctx?.options?.disableHooks) {
      const disposeHooks = await registerOpencodeHooks(ctx, service);
      disposers.push(disposeHooks);
    }

    if (!service.isNested) {
      const disposeDirectProvider = await registerOpencodeDirectProvider(ctx, service);
      disposers.push(disposeDirectProvider);
    }

    return async () => {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          await dispose?.();
        } catch {
          // ignore cleanup failures
        }
      }
      await consoleServer.stop().catch(() => {});
      await service.shutdown().catch(() => {});
    };
  },
};

export default ModelSchedulerPlugin;
export { ModelSchedulerOpencodeService, OpencodeConsoleServer, PLUGIN_VERSION };
