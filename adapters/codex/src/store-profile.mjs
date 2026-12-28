/**
 * OpenAI Codex store profile driving `#core/store.mjs`.
 * Keeps Codex's built-in `codex` subscription provider, `PLUGIN_DATA`/`CODEX_HOME`
 * resolver, and optional `agy`/`opencode`/`dsh` subscription channels isolated in `adapters/codex/`.
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { CODEX_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { VALID_HOST_SURFACES } from '#core/store.mjs';

export function resolveHostDataSurface(
  rawDataDir = '',
  { env = process.env, home = homedir(), hostProfile = '' } = {},
) {
  const explicitSurface = String(hostProfile || env?.MODEL_SCHEDULER_SURFACE || '').trim().toLowerCase();
  const explicitOverride = String(env?.MODEL_SCHEDULER_CODEX_DATA_DIR || env?.MODEL_SCHEDULER_DATA_DIR || '').trim();
  const pluginDataEnv = String(env?.PLUGIN_DATA || env?.CLAUDE_PLUGIN_DATA || '').trim();
  const trimmedRaw = String(rawDataDir || '').trim();
  const codexHome = String(env?.CODEX_HOME || '').trim() || join(home, '.codex');
  const canonicalHomeDir = join(codexHome, 'plugin_data', 'model-scheduler');

  const hostSurface = VALID_HOST_SURFACES.has(explicitSurface)
    ? explicitSurface
    : Number(env?.MODEL_SCHEDULER_DEPTH || 0) >= 1
      ? 'headless'
      : 'cli';

  if (explicitOverride) {
    if (!trimmedRaw || resolve(trimmedRaw) === resolve(canonicalHomeDir)) {
      return { canonicalDataDir: resolve(explicitOverride), hostSurface, rawDataDir: trimmedRaw };
    }
  }
  if (!trimmedRaw) {
    if (pluginDataEnv) {
      return { canonicalDataDir: resolve(pluginDataEnv), hostSurface, rawDataDir: '' };
    }
    return { canonicalDataDir: canonicalHomeDir, hostSurface, rawDataDir: '' };
  }
  return { canonicalDataDir: resolve(trimmedRaw), hostSurface, rawDataDir: resolve(trimmedRaw) };
}

export const CODEX_STORE_PROFILE = {
  builtinProvider: {
    id: 'codex',
    name: 'Codex',
    cli: 'codex',
    templateId: 'codex',
    extraFields: {},
  },
  optionalSingleSubscriptionClis: ['agy', 'opencode', 'dsh'],
  providerTemplates: CODEX_PROVIDER_TEMPLATES,
  backupFormat: 'model-scheduler-codex-backup',
  defaultHostSurface: 'cli',
  defaultPluginVersion: '3.0.2',
  defaultUpdaterRepo: 'EncoTime/Model_Scheduler',
  defaultUpdaterAssetName: 'codex-model-scheduler.zip',
  resolveHostDataSurface,
  extraRoutingStages: [],
  routingExtension: null,
  emitSessionId: true,
  builtinErrorMessages: {
    bindBuiltin: 'Custom providers cannot bind the built-in codex subscription CLI.',
    bindSubscription: (cli) =>
      cli === 'agy'
        ? 'Custom providers cannot bind the official Antigravity subscription CLI.'
        : cli === 'opencode'
          ? 'Custom providers cannot bind the official OpenCode subscription CLI.'
          : 'Custom providers cannot bind the official DeepSeek Harness subscription CLI.',
    addBuiltin: 'Codex 为内置唯一渠道，无需重复添加',
    addSubDuplicate: (name) =>
      `${name} is a single official subscription channel and cannot be added more than once.`,
    deleteBuiltin: '内置 Codex 渠道不可删除',
    noKeysBuiltin: (providerId) =>
      `Provider "${providerId}" uses official Codex CLI login and does not accept API keys.`,
    noKeysSubscription: (providerId, name) =>
      `Provider "${providerId}" uses official ${name} CLI login and does not accept API keys.`,
  },
  configExtension: null,
};
