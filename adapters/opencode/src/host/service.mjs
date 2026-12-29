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
import { OpencodeReleaseChecker } from '#opencode/release-check.mjs';
import * as opencodeStoreModule from '#opencode/store.mjs';
import * as opencodeTriggersModule from '#opencode/triggers.mjs';

export const PLUGIN_VERSION = '3.3.1';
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

  _getRoutingSummaryExtras() {
    const ocSnap = this.opencodeQuotaCache?.getCached?.() || null;
    const opencodeQuota = ocSnap
      ? {
          ok: Boolean(ocSnap.ok),
          windows: Array.isArray(ocSnap.windows) ? ocSnap.windows : [],
        }
      : null;
    return {
      extraData: { opencodeQuota },
      extraLines: opencodeQuota?.ok
        ? [`[OpenCode Go Quota]: ${opencodeQuota.windows.map((w) => `${w.id}:${w.remainingPercent}%`).join(' ')}`]
        : [],
    };
  }
}
