/**
 * ModelSchedulerService — Thin DeepSeek Harness adapter subclass over
 * `#core/host-service.mjs`, adding DSH account balance tracking, direct-mode
 * routing summaries, live `llm.listModels()` discovery, and DSH release updates.
 */

import {
  BASE_CONFIG_WRITE_LOCKED_ENDPOINTS,
  CONFIG_LOCKED_WHILE_RUNNING_MSG,
  MAX_TOOL_OUTPUT_BYTES,
  ModelSchedulerHostService,
} from '#core/host-service.mjs';
import { DSH_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { isDirectModelActive } from '#direct-gateway/routing-extension.mjs';
import {
  DEFAULT_DSH_QUOTA_TTL_SEC,
  DshQuotaCache,
  fetchDshAccountQuota,
} from '#dsh/dsh-quota.mjs';
import { ReleaseChecker } from '#dsh/release-check.mjs';
import * as dshStoreModule from '#dsh/store.mjs';
import * as dshTriggersModule from '#dsh/triggers.mjs';

export const PLUGIN_VERSION = '3.6.2';
export { CONFIG_LOCKED_WHILE_RUNNING_MSG, MAX_TOOL_OUTPUT_BYTES };

export const CONFIG_WRITE_LOCKED_ENDPOINTS = new Set([
  ...BASE_CONFIG_WRITE_LOCKED_ENDPOINTS,
  'app_apply_update',
]);

export class ModelSchedulerService extends ModelSchedulerHostService {
  constructor({
    dataDir = '',
    hostProfile = 'web',
    env = process.env,
    logger: hostLogger = null,
    getDeepSeekAccount = null,
    getDeepSeekAuth = null,
    getPluginManager = null,
    getHmr = null,
    getLlm = null,
    getAgentTeams = null,
  } = {}) {
    super({
      dataDir,
      hostProfile,
      env,
      logger: hostLogger,
      storeModule: dshStoreModule,
      triggersModule: dshTriggersModule,
      providerTemplates: DSH_PROVIDER_TEMPLATES,
      pluginVersion: PLUGIN_VERSION,
      pollToolName: 'poll_scheduler_run',
      includeStageHeader: true,
      initLogLabel: 'Model Scheduler initialized',
      writeLockedEndpoints: CONFIG_WRITE_LOCKED_ENDPOINTS,
    });
    this._getDeepSeekAccount = typeof getDeepSeekAccount === 'function' ? getDeepSeekAccount : null;
    this._getDeepSeekAuth = typeof getDeepSeekAuth === 'function' ? getDeepSeekAuth : null;
    this._getPluginManager = typeof getPluginManager === 'function' ? getPluginManager : null;
    this._getHmr = typeof getHmr === 'function' ? getHmr : null;
    this._getLlm = typeof getLlm === 'function' ? getLlm : null;
    this._getAgentTeams = typeof getAgentTeams === 'function' ? getAgentTeams : null;
    this.dshQuotaCache = null;
  }

  isAgentTeamsEnabledForAgent(agent) {
    if (!agent) return false;
    const agentTeams = this._getAgentTeams?.() || null;
    if (!agentTeams || typeof agentTeams.isEnabled !== 'function') return false;
    try {
      return Boolean(agentTeams.isEnabled(agent));
    } catch {
      return false;
    }
  }

  shouldYieldToAgentTeam(agent) {
    return this.isAgentTeamsEnabledForAgent(agent);
  }

  _initAdapterCaches() {
    this.dshQuotaCache = new DshQuotaCache(
      () =>
        fetchDshAccountQuota({
          deepseekAccount: this._getDeepSeekAccount?.() || null,
          deepseekAuth: this._getDeepSeekAuth?.() || null,
          uiLanguage: this.store.config?.uiLanguage || 'host',
          pluginVersion: PLUGIN_VERSION,
        }),
      {
        initialSnapshot: this.providerBalanceCache.getExtraQuotaSnapshot('dshQuota'),
        onUpdate: (snap) => this.providerBalanceCache.setExtraQuotaSnapshot('dshQuota', snap),
      },
    );
    void this.releaseChecker?.detectInstall?.().catch(() => {});
  }

  _createReleaseChecker() {
    return new ReleaseChecker({
      currentVersion: PLUGIN_VERSION,
      store: this.store,
      logger: this.logger,
      hostProfile: this.hostProfile,
      env: this.env,
      ownPackageJsonUrl: new URL('../package.json', import.meta.url),
      getPluginManager: () => this._getPluginManager?.() || null,
      getHmr: () => this._getHmr?.() || null,
    });
  }

  _onImportConfigReset() {
    this.dshQuotaCache?.clear();
  }

  _getExtraStateFields() {
    return {
      dshQuota: this.dshQuotaCache?.getCached?.() ?? null,
    };
  }

  _getUpdaterStatus() {
    return this.releaseChecker?.getStatus?.() || null;
  }

  async _checkUpdate(repoOverride = '') {
    return this.releaseChecker?.check?.({ repoOverride: repoOverride || '' }) || null;
  }

  _onAfterSaveRouting(prevConfig, nextConfig) {
    const prevWorkflowEnabled = prevConfig?.routing?.workflowEnabled !== false;
    const nextWorkflowEnabled = nextConfig?.routing?.workflowEnabled !== false;
    if (nextWorkflowEnabled !== prevWorkflowEnabled) {
      this._emitTriggersChanged();
    }
  }

  _shouldIncludeStage1Prompt(config) {
    return config?.routing?.workflowEnabled !== false;
  }

  _checkStageRunAllowed(stage) {
    if (this.store.config?.routing?.workflowEnabled === false) {
      return {
        isError: true,
        text: 'Detail Planning & Implementation workflow is disabled (Direct Model Failover mode is active). Enable it in the Model Scheduler console to run multi-stage workflows.',
        meta: { ok: false, status: 'disabled', stage },
      };
    }
    return null;
  }

  _getRoutingSummaryExtras(config, mapSlots) {
    const workflowEnabled = config.routing.workflowEnabled !== false;
    const directModelEnabled = isDirectModelActive(config);
    const direct = mapSlots('direct');
    const plan = mapSlots('plan');
    const implement = mapSlots('implement');
    const activeTriggers = dshTriggersModule.getActiveTriggerPhrases(config.triggers);
    const dshSnap = this.dshQuotaCache?.getCached?.() || null;
    const modeLabel =
      workflowEnabled && directModelEnabled
        ? '4-stage workflow + direct model gateway & auto-failover'
        : workflowEnabled
          ? '4-stage workflow'
          : directModelEnabled
            ? 'direct model gateway & auto-failover'
            : 'both disabled';
    return {
      extraData: {
        workflowEnabled,
        directModelEnabled,
        direct,
        dshQuota: dshSnap
          ? {
              ok: Boolean(dshSnap.ok),
              signedIn: Boolean(dshSnap.signedIn),
              authMode: dshSnap.authMode || 'none',
              wallets: Array.isArray(dshSnap.wallets)
                ? dshSnap.wallets.map((w) => ({
                    currency: w.currency,
                    total: w.total,
                  }))
                : [],
            }
          : null,
      },
      modeLine: `Mode: ${modeLabel}`,
      planLine: workflowEnabled
        ? undefined
        : directModelEnabled
          ? `Direct failover queue: ${direct.map((s) => `${s.order}.${s.label}${s.model ? `(${s.model})` : ''}${s.enabled ? '' : '[off]'}`).join(' -> ') || '(empty)'}`
          : 'Direct failover queue: (disabled)',
      implementLine: workflowEnabled
        ? `Implement queue (${config.routing.implementMode}, cap=${config.routing.implementConcurrency}): ${implement.map((s) => `${s.order}.${s.label}${s.model ? `(${s.model})` : ''}${s.enabled ? '' : '[off]'}`).join(' -> ') || '(empty)'}`
        : '',
      extraLines:
        workflowEnabled && directModelEnabled
          ? [
              `Direct failover queue: ${direct.map((s) => `${s.order}.${s.label}${s.model ? `(${s.model})` : ''}${s.enabled ? '' : '[off]'}`).join(' -> ') || '(empty)'}`,
            ]
          : [],
      triggersLine: workflowEnabled
        ? `[Triggers]: mode=${config.triggerMode || 'keywords'} active=${activeTriggers.join(', ')}`
        : '',
    };
  }

  async _fetchAdapterCliModels(provider) {
    if (!(provider?.cli === 'dsh' && provider.kind === 'subscription')) return null;
    const llm = this._getLlm?.() || null;
    const started = Date.now();
    const liveModels = [];
    if (llm && typeof llm.listModels === 'function') {
      const routes = ['deepseek-account', 'deepseek-api-key', 'deepseek-official'];
      const settled = await Promise.allSettled(routes.map((route) => llm.listModels(route)));
      const seen = new Set();
      for (const r of settled) {
        if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue;
        for (const m of r.value) {
          const id = typeof m === 'string' ? m.trim() : typeof m?.id === 'string' ? m.id.trim() : '';
          if (id && !seen.has(id)) {
            seen.add(id);
            liveModels.push(id);
          }
        }
      }
    }
    return liveModels.length > 0
      ? {
          ok: true,
          models: liveModels,
          latencyMs: Math.max(0, Date.now() - started),
          source: 'dsh-llm',
          error: '',
        }
      : {
          ok: true,
          models: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'],
          latencyMs: 0,
          source: 'builtin',
          error: '',
        };
  }

  async _handleAdapterEndpoint(endpoint, args) {
    if (endpoint === 'app_refresh_dsh_quota') {
      await this.reloadAndSync();
      const ttlSec = this.store.config.failover?.agyUsageCacheSec || DEFAULT_DSH_QUOTA_TTL_SEC;
      const prevFetchedAt = this.dshQuotaCache.getCached()?.fetchedAt || '';
      const snap = await this.dshQuotaCache.getQuota({
        ttlSec,
        forceRefresh: args.forceRefresh !== false,
      });
      const fetchedFresh = Boolean(snap?.fetchedAt && snap.fetchedAt !== prevFetchedAt);
      const refreshError =
        !fetchedFresh && snap?.lastError ? snap.lastError : !snap?.ok ? snap?.error || '' : '';
      return {
        ok: true,
        dshQuota: snap,
        fetchedFresh,
        refreshError,
      };
    }

    if (endpoint === 'app_apply_update') {
      const status = this.releaseChecker.startUpdate({ repoOverride: args.repo || '' });
      return { ok: true, updaterStatus: status };
    }

    return undefined;
  }

  invalidateDshAccountCache() {
    this.dshQuotaCache?.clear();
    this.providerBalanceCache?.setExtraQuotaSnapshot('dshQuota', null);
  }
}
