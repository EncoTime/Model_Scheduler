/**
 * Dynamic OpenCode v2 provider/model registration backed by the shared
 * loopback-only `DirectGatewayServer` (`127.0.0.1:0` + in-memory Bearer token).
 *
 * Strictly complies with OpenCode redlines O1–O4:
 *   - Never reads private `opencode/auth.json` or mutates `opencode.config.policy`.
 *   - Never writes upstream API keys to disk.
 *   - Excludes `agy` and PackyCode strict-CLI restricted groups via `buildDirectModelCatalog`.
 */

import { buildDirectModelCatalog, DIRECT_PROVIDER_ID } from '#direct-gateway/direct-catalog.mjs';
import { DirectGatewayServer } from '#direct-gateway/loopback-gateway.mjs';
import { isDirectModelActive } from '#direct-gateway/routing-extension.mjs';
import { PLUGIN_VERSION } from '#opencode/host/service.mjs';

export async function registerOpencodeDirectProvider(ctx, service, { fetchImpl = fetch } = {}) {
  const gateway = new DirectGatewayServer({
    service,
    nativeCli: 'opencode',
    version: PLUGIN_VERSION,
    fetchImpl,
  });

  const hasProviderTransform = typeof ctx?.provider?.transform === 'function';
  const hasModelTransform = typeof ctx?.model?.transform === 'function';
  const addedModelIds = new Set();
  const regs = [];

  const syncGateway = async () => {
    if (isDirectModelActive(service.store.config)) {
      return gateway.start();
    }
    await gateway.stop();
    return null;
  };

  let disposed = false;
  await syncGateway();

  try {
    if (hasProviderTransform) {
      const provReg = await ctx.provider.transform((editor) => {
        editor?.remove?.(DIRECT_PROVIDER_ID);
        if (disposed || !isDirectModelActive(service.store.config)) return;
        const info = gateway.getInfo();
        if (!info) return;
        const def = {
          id: DIRECT_PROVIDER_ID,
          name: 'Model Scheduler',
          npm: '@ai-sdk/openai-compatible',
          options: {
            baseURL: info.v1BaseUrl,
            apiKey: info.bearerToken,
          },
        };
        if (typeof editor?.add === 'function') {
          editor.add(def);
        } else if (typeof editor?.update === 'function') {
          editor.update(DIRECT_PROVIDER_ID, (provider) => {
            provider.name = def.name;
            provider.npm = def.npm;
            provider.options = { ...(provider.options || {}), ...def.options };
          });
        }
      });
      regs.push(provReg);
    }

    if (hasModelTransform) {
      const modelReg = await ctx.model.transform((editor) => {
        for (const oldId of [...addedModelIds]) {
          editor?.remove?.(DIRECT_PROVIDER_ID, oldId);
        }
        addedModelIds.clear();
        if (disposed || !isDirectModelActive(service.store.config)) return;
        if (!gateway.getInfo()) return;
        const catalog = buildDirectModelCatalog(service.store.config, { nativeCli: 'opencode' });
        for (const m of catalog) {
          const modelDef = {
            provider: DIRECT_PROVIDER_ID,
            id: m.id,
            name: m.name,
            ...(m.description ? { description: m.description } : {}),
            limit: { context: 128_000, output: 8_192 },
          };
          if (typeof editor?.add === 'function') {
            editor.add(modelDef);
            addedModelIds.add(m.id);
          } else if (typeof editor?.update === 'function') {
            editor.update(DIRECT_PROVIDER_ID, m.id, (model) => {
              model.name = modelDef.name;
              if (modelDef.description) model.description = modelDef.description;
              model.limit = modelDef.limit;
            });
            addedModelIds.add(m.id);
          }
        }
      });
      regs.push(modelReg);
    }
  } catch (err) {
    for (const reg of regs.splice(0).reverse()) {
      await reg?.dispose?.().catch(() => {});
    }
    await gateway.stop().catch(() => {});
    throw err;
  }

  let syncing = false;
  let queued = false;
  const refresh = async () => {
    if (disposed) return;
    if (syncing) {
      queued = true;
      return;
    }
    syncing = true;
    try {
      do {
        if (disposed) break;
        queued = false;
        await syncGateway();
        if (disposed) {
          await gateway.stop().catch(() => {});
          break;
        }
        if (hasProviderTransform) {
          await Promise.resolve(ctx.provider.reload?.()).catch(() => {});
        }
        if (hasModelTransform) {
          await Promise.resolve(ctx.model.reload?.()).catch(() => {});
        }
      } while (queued && !disposed);
    } finally {
      syncing = false;
    }
  };

  const offChanged =
    typeof service.onConfigChanged === 'function'
      ? service.onConfigChanged(() => {
          if (disposed) return;
          void refresh().catch(() => {});
        })
      : () => {};

  return async () => {
    disposed = true;
    offChanged();
    addedModelIds.clear();
    for (const reg of regs.splice(0).reverse()) {
      await reg?.dispose?.();
    }
    await gateway.stop().catch(() => {});
  };
}
