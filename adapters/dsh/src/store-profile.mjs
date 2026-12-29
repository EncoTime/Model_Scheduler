/**
 * DeepSeek Harness (DSH) store profile driving `#core/store.mjs`.
 * Keeps DSH's built-in `dsh` provider, `workflowEnabled` + `routing.direct` failover queue,
 * and `$DSH_HOME/plugin_data/model-scheduler` resolver cleanly isolated inside `adapters/dsh/`.
 */

import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { DSH_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { VALID_HOST_SURFACES } from '#core/store.mjs';

export function resolveHostDataSurface(
  rawDataDir = '',
  { env = process.env, home = homedir(), hostProfile = '' } = {},
) {
  const explicitSurface = String(hostProfile || env?.MODEL_SCHEDULER_SURFACE || '').trim().toLowerCase();
  const explicitOverride = String(env?.MODEL_SCHEDULER_DSH_DATA_DIR || env?.MODEL_SCHEDULER_DATA_DIR || '').trim();
  const trimmedRaw = String(rawDataDir || '').trim();
  const dshHome = String(env?.DSH_HOME || '').trim() || join(home, '.dsh');
  const canonicalHomeDir = join(dshHome, 'plugin_data', 'model-scheduler');

  const hostSurface = VALID_HOST_SURFACES.has(explicitSurface)
    ? explicitSurface
    : Number(env?.MODEL_SCHEDULER_DEPTH || 0) >= 1
      ? 'headless'
      : 'web';

  if (explicitOverride) {
    if (!trimmedRaw || resolve(trimmedRaw) === resolve(canonicalHomeDir)) {
      return { canonicalDataDir: resolve(explicitOverride), hostSurface, rawDataDir: trimmedRaw };
    }
  }
  if (!trimmedRaw) {
    return { canonicalDataDir: canonicalHomeDir, hostSurface, rawDataDir: '' };
  }
  return { canonicalDataDir: resolve(trimmedRaw), hostSurface, rawDataDir: resolve(trimmedRaw) };
}

export const DSH_STORE_PROFILE = {
  builtinProvider: {
    id: 'dsh',
    name: 'DeepSeek Harness',
    cli: 'dsh',
    templateId: 'dsh',
    extraFields: {},
  },
  optionalSingleSubscriptionClis: ['opencode', 'agy'],
  providerTemplates: DSH_PROVIDER_TEMPLATES,
  backupFormat: 'model-scheduler-dsh-backup',
  defaultHostSurface: 'web',
  defaultPluginVersion: '3.3.1',
  defaultUpdaterRepo: 'EncoTime/Model_Scheduler',
  defaultUpdaterAssetName: 'dsh-model-scheduler.tgz',
  resolveHostDataSurface,
  extraRoutingStages: ['direct'],
  emitSessionId: true,
  configExtension: {
    defaults: () => ({}),
    merge: (out) => {
      if (out?.updater?.repo && /^EncoTime\/Model_Scheduler_DSH$/iu.test(String(out.updater.repo).trim())) {
        out.updater.repo = 'EncoTime/Model_Scheduler';
      }
      if (out?.updater?.defaultRepo && /^EncoTime\/Model_Scheduler_DSH$/iu.test(String(out.updater.defaultRepo).trim())) {
        out.updater.defaultRepo = 'EncoTime/Model_Scheduler';
      }
    },
  },
  builtinErrorMessages: {
    bindBuiltin: 'Custom providers cannot bind the built-in dsh CLI.',
    bindSubscription: (cli) =>
      cli === 'agy'
        ? 'Custom providers cannot bind the official Antigravity subscription CLI.'
        : 'Custom providers cannot bind the official OpenCode subscription CLI.',
    addBuiltin: 'DeepSeek Harness 为内置唯一渠道，无需重复添加',
    addSubDuplicate: (name) =>
      `${name} is a single official subscription channel and cannot be added more than once.`,
    deleteBuiltin: '内置 DeepSeek Harness 渠道不可删除',
    noKeysBuiltin: (providerId) =>
      `Provider "${providerId}" uses official DeepSeek Harness CLI login and does not accept API keys.`,
    noKeysSubscription: (providerId, name) =>
      `Provider "${providerId}" uses official ${name} CLI login and does not accept API keys.`,
  },
  routingExtension: {
    defaults: () => ({
      workflowEnabled: true,
      direct: [
        {
          id: 'direct-dsh-default',
          providerId: 'dsh',
          model: '',
          label: 'DeepSeek Harness',
          enabled: true,
          quotaGroup: '',
          runner: 'auto',
          effort: '',
        },
      ],
    }),
    merge: (outRouting, incomingRouting) => {
      if (typeof incomingRouting.workflowEnabled === 'boolean') {
        outRouting.workflowEnabled = incomingRouting.workflowEnabled;
      } else if (typeof outRouting.workflowEnabled !== 'boolean') {
        outRouting.workflowEnabled = true;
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
                : `direct-${item.id || randomUUID().slice(0, 8)}`,
          }));
        } else if (!Array.isArray(outRouting.direct)) {
          outRouting.direct = [];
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
        'direct' in routingPatch &&
        routingPatch.direct !== undefined &&
        !Array.isArray(routingPatch.direct)
      ) {
        throw new Error('配置参数错误');
      }
    },
    preparePatch: (routingPatch) =>
      routingPatch && typeof routingPatch === 'object' && !Array.isArray(routingPatch)
        ? { ...routingPatch, _preserveDirect: !('direct' in routingPatch) }
        : routingPatch,
    afterMerge: (routing) => {
      if (routing && typeof routing === 'object') {
        delete routing._preserveDirect;
      }
    },
    validateBackup: (cfg, paramErr) => {
      if (
        cfg.routing?.workflowEnabled !== undefined &&
        typeof cfg.routing.workflowEnabled !== 'boolean'
      ) {
        throw paramErr();
      }
    },
  },
};
