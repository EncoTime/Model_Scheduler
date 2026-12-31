/**
 * Antigravity (AGY) store profile driving `#core/store.mjs`.
 * Keeps all AGY-specific defaults, data-dir unification, and `orchestratorYield`
 * configuration isolated outside the shared core layer.
 */

import { join, resolve } from 'node:path';

import { PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { resolveSafeHomedir, stripWinExtendedPrefix } from '#core/runners/base.mjs';
import { VALID_HOST_SURFACES } from '#core/store.mjs';
import {
  measureSkillDescriptionLength as agyMeasureSkillDescriptionLength,
  resolveOrchestratorYieldForMode,
} from '#agy/triggers.mjs';

export function resolveHostDataSurface(
  rawDataDir = '',
  { env = process.env, home = null, platform = process.platform } = {},
) {
  const effectiveHome = home !== null && home !== undefined ? String(home).trim() : resolveSafeHomedir();
  const explicitSurface = String(env?.MODEL_SCHEDULER_SURFACE || '').trim().toLowerCase();
  const explicitOverride = String(env?.MODEL_SCHEDULER_DATA_DIR || '').trim();
  const trimmedRaw = stripWinExtendedPrefix(String(rawDataDir || '').trim());
  const normRaw = trimmedRaw.replace(/\\/gu, '/').toLowerCase();

  let hostSurface = VALID_HOST_SURFACES.has(explicitSurface) ? explicitSurface : '';
  if (!hostSurface) {
    if (normRaw.includes('/.gemini/antigravity-cli/plugin_data/')) {
      hostSurface = 'cli';
    } else if (normRaw.includes('/.gemini/antigravity-ide/plugin_data/')) {
      hostSurface = 'ide';
    } else if (normRaw.includes('/.gemini/antigravity/plugin_data/')) {
      hostSurface = 'app';
    } else if (Number(env?.MODEL_SCHEDULER_DEPTH || 0) >= 1 && !trimmedRaw) {
      hostSurface = 'cli';
    } else {
      hostSurface = 'app';
    }
  }

  const canonicalHomeDir = effectiveHome
    ? join(effectiveHome, '.gemini', 'antigravity', 'plugin_data', 'model-scheduler')
    : join('.gemini', 'antigravity', 'plugin_data', 'model-scheduler');
  const caseInsensitive = platform === 'win32' || platform === 'darwin';
  const normHome = effectiveHome
    ? stripWinExtendedPrefix(resolve(effectiveHome)).replace(/\\/gu, '/').replace(/\/+$/u, '')
    : '';
  const cmpHome = caseInsensitive ? normHome.toLowerCase() : normHome;
  const isDefaultSurfacePath = (candidate) => {
    if (!candidate || !cmpHome) return false;
    const normAbs = stripWinExtendedPrefix(resolve(stripWinExtendedPrefix(candidate)))
      .replace(/\\/gu, '/')
      .replace(/\/+$/u, '');
    const cmpAbs = caseInsensitive ? normAbs.toLowerCase() : normAbs;
    return ['antigravity', 'antigravity-cli', 'antigravity-ide'].some(
      (surfaceDir) => cmpAbs === `${cmpHome}/.gemini/${surfaceDir}/plugin_data/model-scheduler`,
    );
  };

  if (explicitOverride && (!trimmedRaw || isDefaultSurfacePath(trimmedRaw))) {
    return { canonicalDataDir: resolve(explicitOverride), hostSurface, rawDataDir: trimmedRaw };
  }

  if (!trimmedRaw) {
    return { canonicalDataDir: canonicalHomeDir, hostSurface, rawDataDir: '' };
  }

  const resolvedRaw = resolve(trimmedRaw);
  if (isDefaultSurfacePath(resolvedRaw)) {
    return { canonicalDataDir: canonicalHomeDir, hostSurface, rawDataDir: resolvedRaw };
  }
  return { canonicalDataDir: resolvedRaw, hostSurface, rawDataDir: resolvedRaw };
}

export const AGY_STORE_PROFILE = {
  builtinProvider: {
    id: 'agy',
    name: 'Antigravity',
    cli: 'agy',
    templateId: 'agy',
    extraFields: {
      agyAllowCreditOverages: false,
      agyExecMode: 'auto',
    },
  },
  optionalSingleSubscriptionClis: ['opencode'],
  providerTemplates: PROVIDER_TEMPLATES,
  backupFormat: 'model-scheduler-backup',
  defaultHostSurface: 'app',
  defaultPluginVersion: '3.5.3',
  defaultUpdaterRepo: 'EncoTime/Model_Scheduler',
  defaultUpdaterAssetName: 'model-scheduler-plugin.zip',
  resolveHostDataSurface,
  extraRoutingStages: [],
  routingExtension: null,
  emitSessionId: false,
  measureSkillDescriptionLength: agyMeasureSkillDescriptionLength,
  builtinErrorMessages: {
    bindBuiltin: '自定义渠道不可绑定内置 agy CLI',
    bindSubscription: (cli) => `Custom providers cannot bind the official ${cli} subscription CLI.`,
    addBuiltin: 'Antigravity 为内置唯一渠道，无需重复添加',
    addSubDuplicate: (name) => `${name} is a single official subscription channel and cannot be added more than once.`,
    deleteBuiltin: '内置 Antigravity 渠道不可删除',
    noKeysBuiltin: (providerId) =>
      `Provider "${providerId}" uses official Antigravity CLI OAuth login and does not accept API keys.`,
    noKeysSubscription: (providerId) =>
      `Provider "${providerId}" uses official subscription CLI login and does not support API key storage.`,
  },
  configExtension: {
    defaults: () => ({
      orchestratorYield: { keywords: true, global: true },
    }),
    merge: (out, incoming) => {
      out.orchestratorYield = {
        keywords: resolveOrchestratorYieldForMode(out, 'keywords'),
        global: resolveOrchestratorYieldForMode(out, 'global'),
      };
      delete out.yieldToOrchestrator;
      if (typeof incoming.yieldToOrchestrator === 'boolean') {
        out.orchestratorYield.keywords = incoming.yieldToOrchestrator;
        out.orchestratorYield.global = incoming.yieldToOrchestrator;
      }
      if (
        incoming.orchestratorYield &&
        typeof incoming.orchestratorYield === 'object' &&
        !Array.isArray(incoming.orchestratorYield)
      ) {
        if (typeof incoming.orchestratorYield.keywords === 'boolean') {
          out.orchestratorYield.keywords = incoming.orchestratorYield.keywords;
        }
        if (typeof incoming.orchestratorYield.global === 'boolean') {
          out.orchestratorYield.global = incoming.orchestratorYield.global;
        }
      }
    },
    validateBackup: (cfg, paramErr) => {
      if (cfg.yieldToOrchestrator !== undefined && typeof cfg.yieldToOrchestrator !== 'boolean') {
        throw paramErr();
      }
      if (cfg.orchestratorYield !== undefined) {
        if (
          !cfg.orchestratorYield ||
          typeof cfg.orchestratorYield !== 'object' ||
          Array.isArray(cfg.orchestratorYield)
        ) {
          throw paramErr();
        }
        if (
          cfg.orchestratorYield.keywords !== undefined &&
          typeof cfg.orchestratorYield.keywords !== 'boolean'
        ) {
          throw paramErr();
        }
        if (
          cfg.orchestratorYield.global !== undefined &&
          typeof cfg.orchestratorYield.global !== 'boolean'
        ) {
          throw paramErr();
        }
      }
    },
    attachMethods: (proto) => {
      proto.setOrchestratorYield = async function setOrchestratorYield(mode, enabled) {
        if ((mode !== 'keywords' && mode !== 'global') || typeof enabled !== 'boolean') {
          throw new Error('配置参数错误');
        }
        return this._mutateConfig(() => {
          this.config.orchestratorYield = {
            keywords: resolveOrchestratorYieldForMode(this.config, 'keywords'),
            global: resolveOrchestratorYieldForMode(this.config, 'global'),
            [mode]: enabled,
          };
          delete this.config.yieldToOrchestrator;
          return { ...this.config.orchestratorYield };
        });
      };
    },
  },
};
