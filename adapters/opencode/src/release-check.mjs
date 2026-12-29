/**
 * GitHub Release version checker for OpenCode v2 (`opencode-model-scheduler`).
 * Read-only check with manual update guidance (`opencode plugin update opencode-model-scheduler`)
 * so the plugin never overwrites OpenCode-managed package directories.
 */

import { compareSemver } from '#core/cli-manager.mjs';
import { parseGithubRepo } from '#core/github-repo.mjs';
import { fetchWithRetry, formatNetworkError } from '#core/net-retry.mjs';
import { safeShortMessage } from '#core/redactor.mjs';

export const DEFAULT_OPENCODE_REPO = 'EncoTime/Model_Scheduler';
export const DEFAULT_VERSION = '3.3.2';
export const DEFAULT_OPENCODE_ASSET_NAME = 'opencode-model-scheduler.tgz';
export const UPDATE_COMMAND = 'opencode plugin update opencode-model-scheduler';

export function normalizeVersionTag(raw) {
  const s = String(raw || '').trim();
  const stripped = s.replace(/^v/iu, '');
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(stripped) ? stripped : '';
}

export class OpencodeReleaseChecker {
  constructor({
    currentVersion = DEFAULT_VERSION,
    defaultRepo = DEFAULT_OPENCODE_REPO,
    assetName = DEFAULT_OPENCODE_ASSET_NAME,
    fetchImpl = fetch,
  } = {}) {
    this.currentVersion = normalizeVersionTag(currentVersion) || DEFAULT_VERSION;
    this.defaultRepo = defaultRepo;
    this.assetName = assetName;
    this.fetchImpl = fetchImpl;
    this.lastCheck = null;
    this.lastRepo = '';
    this.job = { state: 'idle', targetVersion: '', log: '', restartRequired: false };
    this.inFlight = null;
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
      lastCheck: this.lastCheck,
      job: { ...this.job },
    };
  }

  async check(configuredRepo = '', { timeoutMs = 12_000, channel = 'stable' } = {}) {
    if (this.inFlight) return this.inFlight;
    const effectiveRepo = parseGithubRepo(configuredRepo || this.defaultRepo) || this.defaultRepo;
    const isPrerelease = channel === 'prerelease';
    const apiUrl = isPrerelease
      ? `https://api.github.com/repos/${effectiveRepo}/releases?per_page=15`
      : `https://api.github.com/repos/${effectiveRepo}/releases/latest`;
    const checkedAt = new Date().toISOString();
    this.lastRepo = effectiveRepo;

    const task = (async () => {
      try {
        const { response, data } = await fetchWithRetry(apiUrl, {
          fetchImpl: this.fetchImpl,
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `opencode-model-scheduler/${this.currentVersion}`,
          },
          timeoutMs,
          maxRetries: 1,
          readBody: 'text',
        });

        if (response.status === 404) {
          this.lastCheck = {
            status: 'not_published',
            hasUpdate: false,
            latestVersion: '',
            releaseUrl: `https://github.com/${effectiveRepo}/releases`,
            assetFound: false,
            updateCommand: UPDATE_COMMAND,
            message: 'No GitHub release published yet.',
            checkedAt,
          };
          return this.getStatus(effectiveRepo);
        }

        if (!response.ok) {
          this.lastCheck = {
            status: 'error',
            hasUpdate: false,
            latestVersion: '',
            releaseUrl: `https://github.com/${effectiveRepo}/releases`,
            assetFound: false,
            updateCommand: UPDATE_COMMAND,
            message: `HTTP ${response.status} while checking ${effectiveRepo}`,
            checkedAt,
          };
          return this.getStatus(effectiveRepo);
        }

        let parsed = null;
        try {
          parsed = JSON.parse(typeof data === 'string' ? data : '');
        } catch {
          parsed = null;
        }
        const json = Array.isArray(parsed)
          ? parsed
              .filter((r) => r && !r.draft && normalizeVersionTag(r.tag_name || r.name || ''))
              .sort((a, b) =>
                compareSemver(
                  normalizeVersionTag(b.tag_name || b.name || ''),
                  normalizeVersionTag(a.tag_name || a.name || ''),
                ),
              )[0] || null
          : parsed;
        const latestVersion = normalizeVersionTag(json?.tag_name || json?.name || '');
        if (!latestVersion) {
          this.lastCheck = {
            status: 'error',
            hasUpdate: false,
            latestVersion: '',
            releaseUrl: `https://github.com/${effectiveRepo}/releases`,
            assetFound: false,
            updateCommand: UPDATE_COMMAND,
            message: 'Invalid release version tag.',
            checkedAt,
          };
          return this.getStatus(effectiveRepo);
        }

        const assets = Array.isArray(json?.assets) ? json.assets : [];
        const assetFound = assets.some((a) => {
          const name = String(a?.name || '').toLowerCase();
          return name === this.assetName.toLowerCase() || /^opencode-model-scheduler-.*\.tgz$/iu.test(name);
        });
        const hasUpdate = compareSemver(latestVersion, this.currentVersion) > 0;
        const releaseUrl =
          typeof json?.html_url === 'string' && json.html_url.startsWith('https://')
            ? json.html_url
            : `https://github.com/${effectiveRepo}/releases/tag/v${latestVersion}`;

        this.lastCheck = {
          status: hasUpdate ? 'update_available' : 'up_to_date',
          hasUpdate,
          latestVersion,
          releaseUrl,
          assetFound,
          updateCommand: UPDATE_COMMAND,
          message: hasUpdate
            ? `New version v${latestVersion} available. Run: ${UPDATE_COMMAND}`
            : `Up to date (v${this.currentVersion}).`,
          checkedAt,
        };
        return this.getStatus(effectiveRepo);
      } catch (err) {
        this.lastCheck = {
          status: 'error',
          hasUpdate: false,
          latestVersion: '',
          releaseUrl: `https://github.com/${effectiveRepo}/releases`,
          assetFound: false,
          updateCommand: UPDATE_COMMAND,
          message: safeShortMessage(formatNetworkError(err), [], 140),
          checkedAt,
        };
        return this.getStatus(effectiveRepo);
      } finally {
        this.inFlight = null;
      }
    })();

    this.inFlight = task;
    return task;
  }
}
