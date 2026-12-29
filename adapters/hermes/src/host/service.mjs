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
import { HermesReleaseChecker } from '#hermes/release-check.mjs';
import * as hermesStoreModule from '#hermes/store.mjs';
import * as hermesTriggersModule from '#hermes/triggers.mjs';

export const PLUGIN_VERSION = '3.4.0';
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
  }

  _createReleaseChecker() {
    return new HermesReleaseChecker({
      currentVersion: PLUGIN_VERSION,
      fetchImpl: this.fetchImpl,
    });
  }
}
