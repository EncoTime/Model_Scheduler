/**
 * Authenticated UI-only RPC channel `/model-scheduler` over DSH `ctx.connection`.
 * Strictly rejects non-owner peers; never exposed to `ctx.tools`.
 */

import { safeShortMessage } from '#core/redactor.mjs';

export const RPC_CHANNEL = '/model-scheduler';

export function createRpcHandler(service) {
  return async (endpoint, payload, signal, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      return {
        ok: false,
        error: {
          code: 'model-scheduler/forbidden',
          message: 'Owner peer is required to access Model Scheduler management APIs.',
          details: {},
        },
      };
    }
    try {
      const value = await service.dispatchRpc(String(endpoint || ''), payload, signal);
      return { ok: true, value };
    } catch (err) {
      const code = err?.code || 'model-scheduler/error';
      const details = {};
      if (Array.isArray(err?.activeRuns)) {
        details.activeRuns = err.activeRuns;
      }
      const secrets = service.store?.getAllSecretValues?.() || [];
      return {
        ok: false,
        error: {
          code: String(code),
          message: safeShortMessage(err instanceof Error ? err.message : String(err), secrets, 400),
          details,
        },
      };
    }
  };
}

export function registerSchedulerRpc(ctx, service) {
  ctx.inject(['connection'], (connCtx) => {
    const handler = createRpcHandler(service);
    connCtx.effect(
      () => connCtx.connection.rpc.handle(RPC_CHANNEL, handler),
      'model-scheduler: authenticated admin RPC channel',
    );
  });
}
