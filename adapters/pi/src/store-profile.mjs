/**
 * Pi Coding Agent store profile driving `#core/store.mjs`.
 * Keeps Pi's built-in `pi` provider, `PI_CODING_AGENT_DIR` plugin_data resolver,
 * and optional `agy`/`opencode`/`dsh` subscription channels isolated inside `adapters/pi/`.
 */

import { join, resolve } from 'node:path';

import { PI_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { normalizePathForCompare, resolveSafeHomedir } from '#core/runners/base.mjs';
import { VALID_HOST_SURFACES } from '#core/store.mjs';
import { createDirectRoutingExtension } from '#direct-gateway/routing-extension.mjs';

export function resolveHostDataSurface(
  rawDataDir = '',
  { env = process.env, home = null, hostProfile = '' } = {},
) {
  const effectiveHome = home !== null && home !== undefined ? String(home).trim() : resolveSafeHomedir();
  const explicitSurface = String(hostProfile || env?.MODEL_SCHEDULER_SURFACE || '').trim().toLowerCase();
  const explicitOverride = String(env?.MODEL_SCHEDULER_PI_DATA_DIR || env?.MODEL_SCHEDULER_DATA_DIR || '').trim();
  const trimmedRaw = String(rawDataDir || '').trim();
  const piAgentDir =
    String(env?.PI_CODING_AGENT_DIR || '').trim() ||
    (effectiveHome ? join(effectiveHome, '.pi', 'agent') : join('.pi', 'agent'));
  const canonicalHomeDir = resolve(join(piAgentDir, 'plugin_data', 'model-scheduler'));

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

export const PI_STORE_PROFILE = {
  builtinProvider: {
    id: 'pi',
    name: 'Pi',
    cli: 'pi',
    templateId: 'pi',
    extraFields: {},
  },
  optionalSingleSubscriptionClis: ['agy', 'opencode', 'dsh'],
  providerTemplates: PI_PROVIDER_TEMPLATES,
  backupFormat: 'model-scheduler-pi-backup',
  defaultHostSurface: 'cli',
  defaultPluginVersion: '3.5.1',
  defaultUpdaterRepo: 'EncoTime/Model_Scheduler',
  defaultUpdaterAssetName: 'pi-model-scheduler.tgz',
  resolveHostDataSurface,
  extraRoutingStages: ['direct'],
  routingExtension: createDirectRoutingExtension({ defaultDirectSlot: null }),
  emitSessionId: true,
  builtinErrorMessages: {
    bindBuiltin: 'Custom providers cannot bind the built-in pi subscription CLI.',
    bindSubscription: (cli) =>
      cli === 'agy'
        ? 'Custom providers cannot bind the official Antigravity subscription CLI.'
        : cli === 'opencode'
          ? 'Custom providers cannot bind the official OpenCode subscription CLI.'
          : 'Custom providers cannot bind the official DeepSeek Harness subscription CLI.',
    addBuiltin: 'Pi 为内置唯一渠道，无需重复添加',
    addSubDuplicate: (name) =>
      `${name} is a single official subscription channel and cannot be added more than once.`,
    deleteBuiltin: '内置 Pi 渠道不可删除',
    noKeysBuiltin: (providerId) =>
      `Provider "${providerId}" uses official Pi CLI login and does not accept API keys.`,
    noKeysSubscription: (providerId, name) =>
      `Provider "${providerId}" uses official ${name} CLI login and does not accept API keys.`,
  },
  configExtension: null,
};
