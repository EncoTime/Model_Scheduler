/**
 * ModelSchedulerCodexService — Thin OpenAI Codex adapter subclass over
 * `#core/host-service.mjs`, adding writable SKILL.md trigger synchronization.
 */

import {
  BASE_CONFIG_WRITE_LOCKED_ENDPOINTS,
  CONFIG_LOCKED_WHILE_RUNNING_MSG,
  MAX_TOOL_OUTPUT_BYTES,
  ModelSchedulerHostService,
} from '#core/host-service.mjs';
import { CODEX_PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { CodexReleaseChecker } from '#codex/release-check.mjs';
import * as codexStoreModule from '#codex/store.mjs';
import * as codexTriggersModule from '#codex/triggers.mjs';

export const PLUGIN_VERSION = '3.4.2';
export { CONFIG_LOCKED_WHILE_RUNNING_MSG, MAX_TOOL_OUTPUT_BYTES };
export const CONFIG_WRITE_LOCKED_ENDPOINTS = new Set(BASE_CONFIG_WRITE_LOCKED_ENDPOINTS);

export class ModelSchedulerCodexService extends ModelSchedulerHostService {
  constructor({
    dataDir = '',
    pluginRoot = '',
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
      storeModule: codexStoreModule,
      triggersModule: codexTriggersModule,
      providerTemplates: CODEX_PROVIDER_TEMPLATES,
      pluginVersion: PLUGIN_VERSION,
      pollToolName: 'poll_scheduler_run',
      planToolName: 'run_detail_plan',
      includeStageHeader: true,
      initLogLabel: 'Model Scheduler Codex adapter initialized',
      writeLockedEndpoints: CONFIG_WRITE_LOCKED_ENDPOINTS,
    });
    this.pluginRoot = String(pluginRoot || env?.PLUGIN_ROOT || env?.CLAUDE_PLUGIN_ROOT || '').trim();
    this._pendingSkillSync = null;
  }

  _createReleaseChecker() {
    return new CodexReleaseChecker({
      currentVersion: PLUGIN_VERSION,
      fetchImpl: this.fetchImpl,
    });
  }

  _onTriggersChangedExtra() {
    if (this.pluginRoot && !this.isNested && this.env?.MODEL_SCHEDULER_NO_SKILL_SYNC !== '1') {
      const p = codexTriggersModule.syncSkillTriggersIfWritable(this.pluginRoot, this.store.config).catch(() => {});
      this._pendingSkillSync = p;
      p.finally(() => {
        if (this._pendingSkillSync === p) this._pendingSkillSync = null;
      });
    }
  }

  async shutdown() {
    await super.shutdown();
    if (this._pendingSkillSync) {
      await this._pendingSkillSync.catch(() => {});
    }
  }
}
