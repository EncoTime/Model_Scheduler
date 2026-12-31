/**
 * ModelSchedulerOpencodeService — Thin OpenCode v2 adapter subclass over
 * `#core/host-service.mjs`.
 */

import {
  BASE_CONFIG_WRITE_LOCKED_ENDPOINTS,
  CONFIG_LOCKED_WHILE_RUNNING_MSG,
  MAX_TOOL_OUTPUT_BYTES,
  ModelSchedulerHostService,
} from '#core/host-service.mjs';
import { OPENCODE_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { isDirectModelActive } from '#direct-gateway/routing-extension.mjs';
import { OpencodeReleaseChecker } from '#opencode/release-check.mjs';
import * as opencodeStoreModule from '#opencode/store.mjs';
import * as opencodeTriggersModule from '#opencode/triggers.mjs';

export const PLUGIN_VERSION = '3.5.3';
export { CONFIG_LOCKED_WHILE_RUNNING_MSG, MAX_TOOL_OUTPUT_BYTES };
export const CONFIG_WRITE_LOCKED_ENDPOINTS = new Set(BASE_CONFIG_WRITE_LOCKED_ENDPOINTS);

export class ModelSchedulerOpencodeService extends ModelSchedulerHostService {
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
      storeModule: opencodeStoreModule,
      triggersModule: opencodeTriggersModule,
      providerTemplates: OPENCODE_PROVIDER_TEMPLATES,
      pluginVersion: PLUGIN_VERSION,
      pollToolName: 'model_scheduler_poll_scheduler_run',
      planToolName: 'model_scheduler_run_detail_plan',
      implToolName: 'model_scheduler_run_code_implement',
      summaryToolName: 'model_scheduler_get_routing_summary',
      includeStageHeader: true,
      initLogLabel: 'Model Scheduler OpenCode adapter initialized',
      writeLockedEndpoints: CONFIG_WRITE_LOCKED_ENDPOINTS,
    });
  }

  _createReleaseChecker() {
    return new OpencodeReleaseChecker({
      currentVersion: PLUGIN_VERSION,
      fetchImpl: this.fetchImpl,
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
    const ocSnap = this.opencodeQuotaCache?.getCached?.() || null;
    const opencodeQuota = ocSnap
      ? {
          ok: Boolean(ocSnap.ok),
          windows: Array.isArray(ocSnap.windows) ? ocSnap.windows : [],
        }
      : null;
    return {
      extraData: { workflowEnabled, directModelEnabled, direct, opencodeQuota },
      modeLine: `Mode: ${modeLabel}`,
      planLine: workflowEnabled
        ? undefined
        : directModelEnabled
          ? `Direct failover queue: ${direct.map((s) => `${s.order}.${s.label}${s.model ? `(${s.model})` : ''}${s.enabled ? '' : '[off]'}`).join(' -> ') || '(empty)'}`
          : 'Direct failover queue: (disabled)',
      implementLine: workflowEnabled
        ? `Implement queue (${config.routing.implementMode}, cap=${config.routing.implementConcurrency}): ${implement.map((s) => `${s.order}.${s.label}${s.model ? `(${s.model})` : ''}${s.enabled ? '' : '[off]'}`).join(' -> ') || '(empty)'}`
        : '',
      extraLines: [
        ...(workflowEnabled && directModelEnabled
          ? [
              `Direct failover queue: ${direct.map((s) => `${s.order}.${s.label}${s.model ? `(${s.model})` : ''}${s.enabled ? '' : '[off]'}`).join(' -> ') || '(empty)'}`,
            ]
          : []),
        ...(opencodeQuota?.ok
          ? [`[OpenCode Go Quota]: ${opencodeQuota.windows.map((w) => `${w.id}:${w.remainingPercent}%`).join(' ')}`]
          : []),
      ],
    };
  }
}
