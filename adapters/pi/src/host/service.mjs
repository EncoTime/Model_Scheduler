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
import { PiReleaseChecker } from '#pi/release-check.mjs';
import * as piStoreModule from '#pi/store.mjs';
import * as piTriggersModule from '#pi/triggers.mjs';

export const PLUGIN_VERSION = '3.4.1';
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

  _createReleaseChecker() {
    return new PiReleaseChecker({
      currentVersion: PLUGIN_VERSION,
      fetchImpl: this.fetchImpl,
    });
  }
}
