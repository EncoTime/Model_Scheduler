/**
 * DeepSeek Harness (DSH) store profile driving `#core/store.mjs`.
 * Keeps DSH's built-in `dsh` provider, `workflowEnabled` + `routing.direct` failover queue,
 * and `$DSH_HOME/plugin_data/model-scheduler` resolver cleanly isolated inside `adapters/dsh/`.
 */

import { DSH_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { normalizePathForCompare, resolveSafeHomedir } from '#core/runners/base.mjs';
import { VALID_HOST_SURFACES } from '#core/store.mjs';
import { createDirectRoutingExtension } from '#direct-gateway/routing-extension.mjs';

import { join, resolve } from 'node:path';

export function resolveHostDataSurface(
  rawDataDir = '',
  { env = process.env, home = null, hostProfile = '' } = {},
) {
  const effectiveHome = home !== null && home !== undefined ? String(home).trim() : resolveSafeHomedir();
  const explicitSurface = String(hostProfile || env?.MODEL_SCHEDULER_SURFACE || '').trim().toLowerCase();
  const explicitOverride = String(env?.MODEL_SCHEDULER_DSH_DATA_DIR || env?.MODEL_SCHEDULER_DATA_DIR || '').trim();
  const trimmedRaw = String(rawDataDir || '').trim();
  const dshHome = String(env?.DSH_HOME || '').trim() || (effectiveHome ? join(effectiveHome, '.dsh') : '.dsh');
  const canonicalHomeDir = resolve(join(dshHome, 'plugin_data', 'model-scheduler'));

  const hostSurface = VALID_HOST_SURFACES.has(explicitSurface)
    ? explicitSurface
    : Number(env?.MODEL_SCHEDULER_DEPTH || 0) >= 1
      ? 'headless'
      : 'web';

  if (explicitOverride) {
    if (!trimmedRaw || normalizePathForCompare(trimmedRaw) === normalizePathForCompare(canonicalHomeDir)) {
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
  defaultPluginVersion: '3.5.2',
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
  routingExtension: createDirectRoutingExtension({
    defaultDirectSlot: {
      id: 'direct-dsh-default',
      providerId: 'dsh',
      model: '',
      label: 'DeepSeek Harness',
      enabled: true,
      quotaGroup: '',
      runner: 'auto',
      effort: '',
    },
  }),
};
