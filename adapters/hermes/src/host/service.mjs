/**
 * ModelSchedulerHermesService — Thin Hermes Agent adapter subclass over
 * `#core/host-service.mjs`.
 */

import {
  BASE_CONFIG_WRITE_LOCKED_ENDPOINTS,
  CONFIG_LOCKED_WHILE_RUNNING_MSG,
  MAX_TOOL_OUTPUT_BYTES,
  ModelSchedulerHostService,
} from '#core/host-service.mjs';
import { HERMES_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { buildDirectModelCatalog } from '#direct-gateway/direct-catalog.mjs';
import { DirectGatewayServer, loadOrCreateGatewayToken } from '#direct-gateway/loopback-gateway.mjs';
import { isDirectModelActive } from '#direct-gateway/routing-extension.mjs';
import {
  buildHermesConfigSnippet,
  getHermesConfigSyncStatus,
  restoreHermesHostConfig,
  syncHermesHostConfig,
} from '#hermes/hermes-config-sync.mjs';
import { HermesReleaseChecker } from '#hermes/release-check.mjs';
import * as hermesStoreModule from '#hermes/store.mjs';
import * as hermesTriggersModule from '#hermes/triggers.mjs';

export const PLUGIN_VERSION = '3.6.0';
export const HERMES_DIRECT_GATEWAY_PORT = 18722;
export { CONFIG_LOCKED_WHILE_RUNNING_MSG, MAX_TOOL_OUTPUT_BYTES };
export const CONFIG_WRITE_LOCKED_ENDPOINTS = new Set(BASE_CONFIG_WRITE_LOCKED_ENDPOINTS);

export class ModelSchedulerHermesService extends ModelSchedulerHostService {
  constructor({
    dataDir = '',
    hostProfile = 'cli',
    env = process.env,
    logger: hostLogger = null,
    fetchImpl = fetch,
  } = {}) {
    super({
      dataDir,
      hostProfile,
      env,
      logger: hostLogger,
      fetchImpl,
      storeModule: hermesStoreModule,
      triggersModule: hermesTriggersModule,
      providerTemplates: HERMES_PROVIDER_TEMPLATES,
      pluginVersion: PLUGIN_VERSION,
      pollToolName: 'poll_scheduler_run',
      planToolName: 'run_detail_plan',
      includeStageHeader: true,
      initLogLabel: 'Model Scheduler Hermes adapter initialized',
      writeLockedEndpoints: CONFIG_WRITE_LOCKED_ENDPOINTS,
    });
    this.directGateway = null;
    this._directGatewayToken = '';
    this._directGatewaySyncPromise = null;
    this._directGatewaySyncQueued = false;
    this._directGatewaySyncForceStart = false;
    this._shuttingDown = false;
    this._directGatewaySyncCache = {
      configPath: '',
      synced: false,
      managedBlockPresent: false,
      hasBackup: false,
      currentBaseUrl: '',
    };
  }

  async init() {
    await super.init();
    await this._refreshDirectGatewaySyncCache().catch(() => {});
    await this._syncDirectGatewayLifecycle().catch(() => {});
  }

  async _refreshDirectGatewaySyncCache() {
    this._directGatewaySyncCache = await getHermesConfigSyncStatus({
      env: this.env,
      dataDir: this.dataDir,
    });
    return this._directGatewaySyncCache;
  }

  _buildDirectCatalog() {
    return buildDirectModelCatalog(this.store.config, { nativeCli: '' });
  }

  _getDirectGatewayStateSnapshot() {
    const info = this.directGateway?.getInfo?.() || null;
    const sync = this._directGatewaySyncCache || {};
    const models = this._buildDirectCatalog();
    return {
      running: Boolean(info),
      v1BaseUrl: info?.v1BaseUrl || '',
      port: info?.port || 0,
      synced: Boolean(sync.synced),
      managedBlockPresent: Boolean(sync.managedBlockPresent),
      hasBackup: Boolean(sync.hasBackup),
      configPath: sync.configPath || '',
      currentBaseUrl: sync.currentBaseUrl || '',
      modelCount: models.length,
    };
  }

  async _syncDirectGatewayLifecycle({ forceStart = false } = {}) {
    if (this.isNested || this._shuttingDown) return null;
    if (forceStart) this._directGatewaySyncForceStart = true;
    if (this._directGatewaySyncPromise) {
      this._directGatewaySyncQueued = true;
      await this._directGatewaySyncPromise;
      return this.directGateway?.getInfo?.() || null;
    }
    const run = async () => {
      let lastInfo = null;
      do {
        this._directGatewaySyncQueued = false;
        const wantForce = this._directGatewaySyncForceStart;
        this._directGatewaySyncForceStart = false;
        if (this._shuttingDown) {
          if (this.directGateway) {
            await this.directGateway.stop().catch(() => {});
            this.directGateway = null;
          }
          return null;
        }
        const shouldRun = wantForce || isDirectModelActive(this.store.config);
        if (!shouldRun) {
          if (this.directGateway) {
            await this.directGateway.stop().catch(() => {});
            this.directGateway = null;
          }
          lastInfo = null;
          continue;
        }
        if (!this._directGatewayToken) {
          this._directGatewayToken = await loadOrCreateGatewayToken(this.dataDir);
        }
        if (this._shuttingDown) return null;
        if (!this.directGateway) {
          this.directGateway = new DirectGatewayServer({
            service: this,
            nativeCli: '',
            version: PLUGIN_VERSION,
            fetchImpl: this.fetchImpl,
            logger: this.logger,
            port: HERMES_DIRECT_GATEWAY_PORT,
            bearerToken: this._directGatewayToken,
          });
        }
        lastInfo = await this.directGateway.start();
      } while (this._directGatewaySyncQueued && !this._shuttingDown);
      return lastInfo;
    };
    this._directGatewaySyncPromise = run().finally(() => {
      this._directGatewaySyncPromise = null;
    });
    return await this._directGatewaySyncPromise;
  }

  async _onAfterSaveRouting(prevConfig, nextConfig) {
    const prevWorkflowEnabled = prevConfig?.routing?.workflowEnabled !== false;
    const nextWorkflowEnabled = nextConfig?.routing?.workflowEnabled !== false;
    if (nextWorkflowEnabled !== prevWorkflowEnabled) {
      this._emitTriggersChanged();
    }
    const prevDirect = isDirectModelActive(prevConfig);
    const nextDirect = isDirectModelActive(nextConfig);
    if (nextDirect !== prevDirect || (nextDirect && !this.directGateway?.getInfo?.()) || (!nextDirect && this.directGateway)) {
      await this._syncDirectGatewayLifecycle().catch(() => {});
    }
  }

  _getSaveRoutingExtras() {
    return {
      directGateway: this._getDirectGatewayStateSnapshot(),
    };
  }

  async _onImportConfigReset() {
    await this._syncDirectGatewayLifecycle().catch(() => {});
  }

  _shouldIncludeStage1Prompt(config) {
    return config?.routing?.workflowEnabled !== false;
  }

  _checkStageRunAllowed(stage) {
    if (this.store.config?.routing?.workflowEnabled === false) {
      return {
        isError: true,
        text: 'Detail Planning & Implementation workflow is disabled. Enable it in the Model Scheduler console to run multi-stage workflows.',
        meta: { ok: false, status: 'disabled', stage },
      };
    }
    return null;
  }

  _getExtraStateFields() {
    return {
      directGateway: this._getDirectGatewayStateSnapshot(),
    };
  }

  _getRoutingSummaryExtras(config, mapSlots) {
    const workflowEnabled = config?.routing?.workflowEnabled !== false;
    const directModelEnabled = isDirectModelActive(config);
    const direct = typeof mapSlots === 'function' ? mapSlots('direct') : [];
    const implement = typeof mapSlots === 'function' ? mapSlots('implement') : [];
    const modeLabel =
      workflowEnabled && directModelEnabled
        ? '4-stage workflow + direct model gateway & auto-failover'
        : workflowEnabled
          ? '4-stage workflow'
          : directModelEnabled
            ? 'direct model gateway & auto-failover'
            : 'both disabled';
    return {
      extraData: { workflowEnabled, directModelEnabled, direct },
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
    };
  }

  async _handleAdapterEndpoint(endpoint) {
    if (endpoint === 'app_direct_gateway_status') {
      await this.reloadAndSync();
      await this._refreshDirectGatewaySyncCache();
      await this._syncDirectGatewayLifecycle().catch(() => {});
      return {
        ok: true,
        directGateway: this._getDirectGatewayStateSnapshot(),
      };
    }
    if (endpoint === 'app_direct_gateway_snippet') {
      await this.reloadAndSync();
      const info = isDirectModelActive(this.store.config)
        ? await this._syncDirectGatewayLifecycle()
        : this.directGateway?.getInfo?.() || null;
      if (!this._directGatewayToken && !this.isNested) {
        this._directGatewayToken = await loadOrCreateGatewayToken(this.dataDir).catch(() => '');
      }
      const models = this._buildDirectCatalog();
      const v1BaseUrl = info?.v1BaseUrl || `http://127.0.0.1:${HERMES_DIRECT_GATEWAY_PORT}/v1`;
      const bearerToken = info?.bearerToken || this._directGatewayToken || '';
      return {
        ok: true,
        v1BaseUrl,
        bearerToken,
        yamlSnippet: buildHermesConfigSnippet({ v1BaseUrl, bearerToken, models }),
        models: models.map((m) => ({ id: m.id, name: m.name })),
        directGateway: this._getDirectGatewayStateSnapshot(),
      };
    }
    if (endpoint === 'app_direct_gateway_sync') {
      this._guardConfigWritable();
      await this.reloadAndSync();
      const info = await this._syncDirectGatewayLifecycle({ forceStart: true });
      if (!info) {
        throw new Error('Direct gateway cannot be started in nested mode.');
      }
      const models = this._buildDirectCatalog();
      const syncRes = await syncHermesHostConfig({
        env: this.env,
        dataDir: this.dataDir,
        v1BaseUrl: info.v1BaseUrl,
        bearerToken: info.bearerToken,
        models,
      });
      this._directGatewaySyncCache = syncRes;
      return {
        ok: true,
        synced: true,
        directGateway: this._getDirectGatewayStateSnapshot(),
      };
    }
    if (endpoint === 'app_direct_gateway_restore') {
      this._guardConfigWritable();
      const syncRes = await restoreHermesHostConfig({
        env: this.env,
        dataDir: this.dataDir,
      });
      this._directGatewaySyncCache = syncRes;
      return {
        ok: true,
        restored: true,
        directGateway: this._getDirectGatewayStateSnapshot(),
      };
    }
    return undefined;
  }

  _createReleaseChecker() {
    return new HermesReleaseChecker({
      currentVersion: PLUGIN_VERSION,
      fetchImpl: this.fetchImpl,
    });
  }

  async shutdown() {
    this._shuttingDown = true;
    if (this._directGatewaySyncPromise) {
      await this._directGatewaySyncPromise.catch(() => {});
    }
    if (this.directGateway) {
      await this.directGateway.stop().catch(() => {});
      this.directGateway = null;
    }
    await super.shutdown();
  }
}
