/**
 * Hermes Agent store profile driving `#core/store.mjs`.
 * Hermes hosts have no single built-in subscription provider (`builtinProvider: null`),
 * keeping all channels user-configured in `$HERMES_HOME/plugin-data/model-scheduler/`.
 * Optional single subscription CLIs (`agy`, `opencode`, `dsh`) remain available.
 */

import { join, resolve } from 'node:path';

import { HERMES_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { normalizePathForCompare, resolveSafeHomedir } from '#core/runners/base.mjs';
import { VALID_HOST_SURFACES } from '#core/store.mjs';
import { createDirectRoutingExtension } from '#direct-gateway/routing-extension.mjs';

export function resolveHostDataSurface(
  rawDataDir = '',
  { env = process.env, home = null, hostProfile = '' } = {},
) {
  const effectiveHome = home !== null && home !== undefined ? String(home).trim() : resolveSafeHomedir();
  const explicitSurface = String(hostProfile || env?.MODEL_SCHEDULER_SURFACE || '').trim().toLowerCase();
  const explicitOverride = String(
    env?.MODEL_SCHEDULER_HERMES_DATA_DIR || env?.MODEL_SCHEDULER_DATA_DIR || env?.PLUGIN_DATA || '',
  ).trim();
  const trimmedRaw = String(rawDataDir || '').trim();
  const hermesHome = String(env?.HERMES_HOME || '').trim() || (effectiveHome ? join(effectiveHome, '.hermes') : '.hermes');
  const canonicalHomeDir = resolve(join(hermesHome, 'plugin-data', 'model-scheduler'));

  const hostSurface = VALID_HOST_SURFACES.has(explicitSurface)
    ? explicitSurface
    : Number(env?.MODEL_SCHEDULER_DEPTH || 0) >= 1
      ? 'headless'
      : 'cli';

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

export const HERMES_STORE_PROFILE = {
  builtinProvider: null,
  optionalSingleSubscriptionClis: ['agy', 'opencode', 'dsh'],
  providerTemplates: HERMES_PROVIDER_TEMPLATES,
  backupFormat: 'model-scheduler-hermes-backup',
  defaultHostSurface: 'cli',
  defaultPluginVersion: '3.6.2',
  defaultUpdaterRepo: 'EncoTime/Model_Scheduler',
  defaultUpdaterAssetName: 'hermes-model-scheduler.zip',
  resolveHostDataSurface,
  extraRoutingStages: ['direct'],
  routingExtension: createDirectRoutingExtension({ defaultDirectSlot: null }),
  emitSessionId: true,
  builtinErrorMessages: {
    bindSubscription: (cli) =>
      cli === 'agy'
        ? 'Custom providers cannot bind the official Antigravity subscription CLI.'
        : cli === 'opencode'
          ? 'Custom providers cannot bind the official OpenCode subscription CLI.'
          : 'Custom providers cannot bind the official DeepSeek Harness subscription CLI.',
    addSubDuplicate: (name) =>
      `${name} is a single official subscription channel and cannot be added more than once.`,
    noKeysSubscription: (providerId, name) =>
      `Provider "${providerId}" uses official ${name} CLI login and does not accept API keys.`,
  },
  configExtension: null,
};
