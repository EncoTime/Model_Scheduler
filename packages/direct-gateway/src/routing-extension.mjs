/**
 * Shared decoupled routing extension for non-AGY platforms supporting
 * independent Detail Planning & Implementation (`workflowEnabled`) and
 * Direct Main-Chat Model Integration (`directModelEnabled`) switches.
 *
 * Strictly kept outside `packages/core/`, `packages/ui/`, and `adapters/agy/`
 * to preserve Redline A1 (zero main-chat takeover in Antigravity).
 */

import { buildChatTokenEvent } from '#core/token-stats.mjs';

function makeShortId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID().slice(0, 8);
    }
  } catch {
    // fallback below
  }
  return Math.random().toString(36).slice(2, 10);
}

/**
 * Determine whether direct main-chat model integration is enabled.
 * Falls back cleanly to legacy `workflowEnabled === false` for older configs
 * that have not yet persisted `directModelEnabled`.
 */
export function isDirectModelActive(config) {
  if (typeof config?.routing?.directModelEnabled === 'boolean') {
    return config.routing.directModelEnabled;
  }
  return config?.routing?.workflowEnabled === false;
}

/**
 * Build a `#core/store.mjs` `routingExtension` supporting orthogonal
 * `workflowEnabled`, `directModelEnabled`, and `routing.direct` failover queue.
 */
export function createDirectRoutingExtension({ defaultDirectSlot = null } = {}) {
  const cloneDefaultSlot = () =>
    defaultDirectSlot && typeof defaultDirectSlot === 'object' ? [{ ...defaultDirectSlot }] : [];

  return {
    defaults: () => ({
      workflowEnabled: true,
      directModelEnabled: false,
      direct: cloneDefaultSlot(),
    }),
    merge: (outRouting, incomingRouting) => {
      if (typeof incomingRouting.workflowEnabled === 'boolean') {
        outRouting.workflowEnabled = incomingRouting.workflowEnabled;
      } else if (typeof outRouting.workflowEnabled !== 'boolean') {
        outRouting.workflowEnabled = true;
      }

      if (typeof incomingRouting.directModelEnabled === 'boolean') {
        outRouting.directModelEnabled = incomingRouting.directModelEnabled;
      } else if (
        !incomingRouting._isPatch &&
        incomingRouting.workflowEnabled === false &&
        !('directModelEnabled' in incomingRouting)
      ) {
        // Legacy migration: configs saved before dual-switch decoupling used
        // `workflowEnabled: false` to enable direct main-chat model failover.
        outRouting.directModelEnabled = true;
      } else if (typeof outRouting.directModelEnabled !== 'boolean') {
        outRouting.directModelEnabled = false;
      }
    },
    finalizeMerged: (outRouting, incomingRouting) => {
      // Migrate older configs lacking `routing.direct` by cloning `routing.plan` priorities.
      if (!Array.isArray(incomingRouting.direct)) {
        if (
          Array.isArray(outRouting.plan) &&
          outRouting.plan.length > 0 &&
          !incomingRouting._preserveDirect
        ) {
          outRouting.direct = outRouting.plan.map((item) => ({
            ...item,
            id:
              item.id && item.id.startsWith('direct-')
                ? item.id
                : `direct-${item.id || makeShortId()}`,
          }));
        } else if (!Array.isArray(outRouting.direct)) {
          outRouting.direct = cloneDefaultSlot();
        }
      }
    },
    validatePatch: (routingPatch) => {
      if (
        'workflowEnabled' in routingPatch &&
        routingPatch.workflowEnabled !== undefined &&
        typeof routingPatch.workflowEnabled !== 'boolean'
      ) {
        throw new Error('配置参数错误');
      }
      if (
        'directModelEnabled' in routingPatch &&
        routingPatch.directModelEnabled !== undefined &&
        typeof routingPatch.directModelEnabled !== 'boolean'
      ) {
        throw new Error('配置参数错误');
      }
      if (
        'direct' in routingPatch &&
        routingPatch.direct !== undefined &&
        !Array.isArray(routingPatch.direct)
      ) {
        throw new Error('配置参数错误');
      }
    },
    preparePatch: (routingPatch) =>
      routingPatch && typeof routingPatch === 'object' && !Array.isArray(routingPatch)
        ? { ...routingPatch, _preserveDirect: !('direct' in routingPatch), _isPatch: true }
        : routingPatch,
    afterMerge: (routing) => {
      if (routing && typeof routing === 'object') {
        delete routing._preserveDirect;
        delete routing._isPatch;
      }
    },
    validateBackup: (cfg, paramErr) => {
      if (
        cfg.routing?.workflowEnabled !== undefined &&
        typeof cfg.routing.workflowEnabled !== 'boolean'
      ) {
        throw paramErr();
      }
      if (
        cfg.routing?.directModelEnabled !== undefined &&
        typeof cfg.routing.directModelEnabled !== 'boolean'
      ) {
        throw paramErr();
      }
    },
    attachMethods: (proto) => {
      if (!proto || typeof proto !== 'object') return;
      if (typeof proto.recordChatTokenUsage !== 'function') {
        proto.recordChatTokenUsage = async function recordChatTokenUsage(params) {
          const ev = buildChatTokenEvent(params);
          if (!ev) return { added: false };
          return this.recordTokenUsageEvent(ev);
        };
      }
    },
  };
}
