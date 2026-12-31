/**
 * Offline update metadata provider for Hermes Agent (`hermes-model-scheduler`).
 *
 * Strictly complies with Hermes Plugin Catalog Rule 3:
 * NO in-app update checks, NO GitHub Releases API fetching, and NO self-updating code.
 * Upgrades are performed exclusively by the user via the official Hermes CLI.
 */

import { parseGithubRepo } from '#core/github-repo.mjs';

export const DEFAULT_HERMES_REPO = 'EncoTime/Model_Scheduler';
export const DEFAULT_HERMES_ASSET_NAME = 'hermes-model-scheduler.zip';
export const DEFAULT_VERSION = '3.6.1';
export const UPDATE_COMMAND = 'hermes plugins update model-scheduler';
export const MANAGED_UPDATE_MESSAGE = `Updates are managed by Hermes CLI. Run: ${UPDATE_COMMAND}`;

export function normalizeVersionTag(raw) {
  const s = String(raw || '').trim();
  const stripped = s.replace(/^v/iu, '');
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(stripped) ? stripped : '';
}

export class HermesReleaseChecker {
  constructor({
    currentVersion = DEFAULT_VERSION,
    defaultRepo = DEFAULT_HERMES_REPO,
    assetName = DEFAULT_HERMES_ASSET_NAME,
  } = {}) {
    this.currentVersion = normalizeVersionTag(currentVersion) || DEFAULT_VERSION;
    this.defaultRepo = defaultRepo;
    this.assetName = assetName;
    this.lastCheck = null;
    this.lastRepo = '';
    this.job = { state: 'idle', targetVersion: '', log: '', restartRequired: false };
  }

  clearCache() {
    this.lastCheck = null;
    this.lastRepo = '';
  }

  getStatus(configuredRepo = '') {
    const effectiveRepo = parseGithubRepo(configuredRepo || this.defaultRepo) || this.defaultRepo;
    if (this.lastRepo && this.lastRepo !== effectiveRepo) {
      this.lastCheck = null;
      this.lastRepo = '';
    }
    return {
      currentVersion: this.currentVersion,
      effectiveRepo,
      defaultRepo: this.defaultRepo,
      assetName: this.assetName,
      updateCommand: UPDATE_COMMAND,
      managedExternally: true,
      lastCheck: this.lastCheck,
      job: { ...this.job },
    };
  }

  async check(configuredRepo = '') {
    const effectiveRepo = parseGithubRepo(configuredRepo || this.defaultRepo) || this.defaultRepo;
    this.lastRepo = effectiveRepo;
    this.lastCheck = {
      status: 'managed_by_hermes',
      hasUpdate: false,
      latestVersion: '',
      releaseUrl: '',
      assetFound: false,
      updateCommand: UPDATE_COMMAND,
      message: MANAGED_UPDATE_MESSAGE,
      checkedAt: new Date().toISOString(),
    };
    return this.getStatus(effectiveRepo);
  }
}
