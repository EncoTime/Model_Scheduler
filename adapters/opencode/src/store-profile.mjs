/**
 * OpenCode v2 store profile driving `#core/store.mjs`.
 * Keeps OpenCode's built-in `opencode` provider (OpenCode Go), XDG plugin_data resolver,
 * and optional `agy`/`dsh` subscription channels isolated inside `adapters/opencode/`.
 */

import { join, resolve } from 'node:path';

import { OPENCODE_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import {
  getEnvCaseInsensitive,
  normalizePathForCompare,
  resolveSafeHomedir,
} from '#core/runners/base.mjs';
import { VALID_HOST_SURFACES } from '#core/store.mjs';
import { createDirectRoutingExtension } from '#direct-gateway/routing-extension.mjs';

export function resolveHostDataSurface(
  rawDataDir = '',
  { env = process.env, home = null, hostProfile = '' } = {},
) {
  const effectiveHome = home !== null && home !== undefined ? String(home).trim() : resolveSafeHomedir();
  const explicitSurface = String(hostProfile || env?.MODEL_SCHEDULER_SURFACE || '').trim().toLowerCase();
  const explicitOverride = String(env?.MODEL_SCHEDULER_OPENCODE_DATA_DIR || env?.MODEL_SCHEDULER_DATA_DIR || '').trim();
  const trimmedRaw = String(rawDataDir || '').trim();
  const xdgDataHome =
    String(getEnvCaseInsensitive(env, 'XDG_DATA_HOME') || '').trim() ||
    (effectiveHome ? join(effectiveHome, '.local', 'share') : join('.local', 'share'));
  const canonicalHomeDir = resolve(join(xdgDataHome, 'opencode', 'plugin_data', 'model-scheduler'));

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

export const OPENCODE_STORE_PROFILE = {
  builtinProvider: {
    id: 'opencode',
    name: 'OpenCode Go',
    cli: 'opencode',
    templateId: 'opencode',
    extraFields: {
      defaultBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    },
  },
  optionalSingleSubscriptionClis: ['agy', 'dsh'],
  providerTemplates: OPENCODE_PROVIDER_TEMPLATES,
  backupFormat: 'model-scheduler-opencode-backup',
  defaultHostSurface: 'cli',
  defaultPluginVersion: '3.5.2',
  defaultUpdaterRepo: 'EncoTime/Model_Scheduler',
  defaultUpdaterAssetName: 'opencode-model-scheduler.tgz',
  resolveHostDataSurface,
  extraRoutingStages: ['direct'],
  routingExtension: createDirectRoutingExtension({ defaultDirectSlot: null }),
  emitSessionId: true,
  builtinErrorMessages: {
    bindBuiltin: 'Custom providers cannot bind the built-in opencode subscription CLI.',
    bindSubscription: (cli) =>
      cli === 'agy'
        ? 'Custom providers cannot bind the official Antigravity subscription CLI.'
        : 'Custom providers cannot bind the official DeepSeek Harness subscription CLI.',
    addBuiltin: 'OpenCode Go 为内置唯一渠道，无需重复添加',
    addSubDuplicate: (name) =>
      `${name} is a single official subscription channel and cannot be added more than once.`,
    deleteBuiltin: '内置 OpenCode Go 渠道不可删除',
    noKeysBuiltin: (providerId) =>
      `Provider "${providerId}" uses official OpenCode Go CLI login.`,
    noKeysSubscription: (providerId, name) =>
      `Provider "${providerId}" uses official ${name} CLI login and does not accept API keys.`,
  },
  configExtension: null,
};
