/**
 * GitHub Release version checker for Pi Coding Agent (`pi-model-scheduler`).
 * Read-only check with manual update guidance via `pi install git:...`
 * so the extension never overwrites Pi-managed package directories.
 */

import { compareSemver } from '#core/cli-manager.mjs';
import { parseGithubRepo } from '#core/github-repo.mjs';
import { fetchWithRetry, formatNetworkError } from '#core/net-retry.mjs';
import { safeShortMessage } from '#core/redactor.mjs';

export const DEFAULT_PI_REPO = 'EncoTime/Model_Scheduler';
export const DEFAULT_PI_ASSET_NAME = 'pi-model-scheduler.tgz';
export const DEFAULT_VERSION = '3.7.1';
export const UPDATE_COMMAND = 'pi install git:github.com/EncoTime/Model_Scheduler@dist/pi';

export function normalizeVersionTag(raw) {
  const s = String(raw || '').trim();
  const stripped = s.replace(/^v/iu, '');
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(stripped) ? stripped : '';
}

export class PiReleaseChecker {
  constructor({
    currentVersion = DEFAULT_VERSION,
    defaultRepo = DEFAULT_PI_REPO,
    assetName = DEFAULT_PI_ASSET_NAME,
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
            'User-Agent': `pi-model-scheduler/${this.currentVersion}`,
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
        let release = null;
        if (Array.isArray(parsed)) {
          const candidates = parsed
            .filter((r) => r && typeof r === 'object' && !r.draft && (isPrerelease || !r.prerelease))
            .map((r) => ({ r, ver: normalizeVersionTag(r.tag_name || r.name) }))
            .filter((x) => Boolean(x.ver));
          candidates.sort((a, b) => compareSemver(b.ver, a.ver));
          release = candidates[0]?.r || null;
        } else {
          release = parsed;
        }
        if (!release || typeof release !== 'object') {
          this.lastCheck = {
            status: 'not_published',
            hasUpdate: false,
            latestVersion: '',
            releaseUrl: `https://github.com/${effectiveRepo}/releases`,
            assetFound: false,
            updateCommand: UPDATE_COMMAND,
            message: 'No matching release found.',
            checkedAt,
          };
          return this.getStatus(effectiveRepo);
        }

        const latestVersion = normalizeVersionTag(release.tag_name || release.name);
        if (!latestVersion) {
          this.lastCheck = {
            status: 'error',
            hasUpdate: false,
            latestVersion: '',
            releaseUrl: String(release.html_url || `https://github.com/${effectiveRepo}/releases`),
            assetFound: false,
            updateCommand: UPDATE_COMMAND,
            message: 'Latest release tag is not valid SemVer.',
            checkedAt,
          };
          return this.getStatus(effectiveRepo);
        }

        const assets = Array.isArray(release.assets) ? release.assets : [];
        const assetFound = assets.some((a) => {
          const name = String(a?.name || '').trim().toLowerCase();
          return name === this.assetName.toLowerCase() || /^pi-model-scheduler-.*\.tgz$/iu.test(name);
        });
        const cmp = compareSemver(latestVersion, this.currentVersion);
        const hasUpdate = cmp > 0;
        this.lastCheck = {
          status: hasUpdate ? 'update_available' : 'up_to_date',
          hasUpdate,
          latestVersion,
          releaseUrl: String(release.html_url || `https://github.com/${effectiveRepo}/releases`),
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
          message: safeShortMessage(formatNetworkError(err), [], 200),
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
