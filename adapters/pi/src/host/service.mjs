/**
 * ModelSchedulerPiService — Thin Pi Coding Agent adapter subclass over
 * `#core/host-service.mjs`.
 */

import {
  BASE_CONFIG_WRITE_LOCKED_ENDPOINTS,
  CONFIG_LOCKED_WHILE_RUNNING_MSG,
  MAX_TOOL_OUTPUT_BYTES,
  ModelSchedulerHostService,
} from '#core/host-service.mjs';
import { PI_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { isDirectModelActive } from '#direct-gateway/routing-extension.mjs';
import { PiReleaseChecker } from '#pi/release-check.mjs';
import * as piStoreModule from '#pi/store.mjs';
import * as piTriggersModule from '#pi/triggers.mjs';

export const PLUGIN_VERSION = '3.7.0';
export { CONFIG_LOCKED_WHILE_RUNNING_MSG, MAX_TOOL_OUTPUT_BYTES };
export const CONFIG_WRITE_LOCKED_ENDPOINTS = new Set(BASE_CONFIG_WRITE_LOCKED_ENDPOINTS);

export class ModelSchedulerPiService extends ModelSchedulerHostService {
  constructor({
    dataDir = '',
    hostProfile = 'pi',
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
      storeModule: piStoreModule,
      triggersModule: piTriggersModule,
      providerTemplates: PI_PROVIDER_TEMPLATES,
      pluginVersion: PLUGIN_VERSION,
      pollToolName: 'poll_scheduler_run',
      planToolName: 'run_detail_plan',
      includeStageHeader: true,
      initLogLabel: 'Model Scheduler Pi adapter initialized',
      writeLockedEndpoints: CONFIG_WRITE_LOCKED_ENDPOINTS,
    });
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
        text: 'Detail Planning & Implementation workflow is disabled. Enable it in the Model Scheduler console to run multi-stage workflows.',
        meta: { ok: false, status: 'disabled', stage },
      };
    }
    return null;
  }

  _getRoutingSummaryExtras(config, mapSlots) {
    const workflowEnabled = config.routing.workflowEnabled !== false;
    const directModelEnabled = isDirectModelActive(config);
    const direct = mapSlots('direct');
    const implement = mapSlots('implement');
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

  _createReleaseChecker() {
    return new PiReleaseChecker({
      currentVersion: PLUGIN_VERSION,
      fetchImpl: this.fetchImpl,
    });
  }
}
