/**
 * GitHub Release version checker for OpenAI Codex (`codex-model-scheduler`).
 * Read-only check with manual update guidance via `codex plugin marketplace upgrade`
 * so the plugin never overwrites Codex-managed cache directories.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { compareSemver } from '#core/cli-manager.mjs';
import { parseGithubRepo } from '#core/github-repo.mjs';
import { fetchWithRetry, formatNetworkError } from '#core/net-retry.mjs';
import { safeShortMessage } from '#core/redactor.mjs';
import { resolveSafeHomedir } from '#core/runners/base.mjs';

export const DEFAULT_CODEX_REPO = 'EncoTime/Model_Scheduler';
export const DEFAULT_CODEX_ASSET_NAME = 'codex-model-scheduler.zip';
export const DEFAULT_VERSION = '3.7.0';
const MARKETPLACE_NAME = 'model-scheduler-marketplace';

/**
 * Inspects `$CODEX_HOME/config.toml` (never credential files) to determine whether
 * `model-scheduler-marketplace` was added as a local directory marketplace (e.g. via
 * `install.ps1` / `install.sh` / GitHub Release ZIP) or a remote Git marketplace.
 *
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 * @returns {'local' | 'git'}
 */
export function detectCodexMarketplaceSourceType({ env = process.env } = {}) {
  const safeHome = resolveSafeHomedir();
  const codexHomeRaw =
    String(env?.CODEX_HOME || '').trim() || (safeHome ? join(safeHome, '.codex') : '');
  if (!codexHomeRaw) return 'git';
  const codexHome = resolve(codexHomeRaw);

  try {
    const configPath = join(codexHome, 'config.toml');
    if (existsSync(configPath)) {
      const content = readFileSync(configPath, 'utf8');
      const lines = content.split(/\r?\n/u);
      let inTargetSection = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const header = /^\[\s*([^\]]+)\s*\]/u.exec(line);
        if (header) {
          const normalized = header[1].replace(/["']/gu, '').replace(/\s+/gu, '');
          inTargetSection = normalized === `marketplaces.${MARKETPLACE_NAME}`;
          continue;
        }
        if (inTargetSection) {
          const match = /^source_type\s*=\s*["']([^"']+)["']/u.exec(line);
          if (match) {
            const val = match[1].trim().toLowerCase();
            if (val === 'local') return 'local';
            if (val === 'git') return 'git';
          }
        }
      }
    }
  } catch {
    // Fall through to directory check
  }

  try {
    if (
      existsSync(
        join(codexHome, 'marketplaces', MARKETPLACE_NAME, '.agents', 'plugins', 'marketplace.json'),
      )
    ) {
      return 'local';
    }
  } catch {
    // Ignore fs errors
  }
  return 'git';
}

/**
 * Builds a shell-compatible update command for the current platform and Codex marketplace mode.
 * - On Windows (`win32`), avoids `&&` so Windows PowerShell 5.1 (`powershell.exe`) never fails
 *   with `ParserError: InvalidEndOfLine`.
 * - For local marketplace installs (`install.ps1` / `install.sh` / ZIP), returns the verified
 *   one-line installer command because `codex plugin marketplace upgrade` only supports Git marketplaces.
 */
export function buildCodexUpdateCommand({
  platform = process.platform,
  repo = DEFAULT_CODEX_REPO,
  sourceType = 'git',
} = {}) {
  const effectiveRepo = parseGithubRepo(repo) || DEFAULT_CODEX_REPO;
  const isWin = platform === 'win32';

  if (sourceType === 'local') {
    if (isWin) {
      const repoArg = effectiveRepo !== DEFAULT_CODEX_REPO ? ` -Repo "${effectiveRepo}"` : '';
      return `& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/${effectiveRepo}/main/scripts/install.ps1"))) -Platform codex${repoArg}`;
    }
    const repoArg = effectiveRepo !== DEFAULT_CODEX_REPO ? ` --repo "${effectiveRepo}"` : '';
    return `curl -fsSL https://raw.githubusercontent.com/${effectiveRepo}/main/scripts/install.sh | bash -s -- --platform codex${repoArg}`;
  }

  const sep = isWin ? ';' : ' &&';
  return `codex plugin marketplace upgrade ${MARKETPLACE_NAME}${sep} codex plugin add model-scheduler@${MARKETPLACE_NAME}`;
}

export const UPDATE_COMMAND = buildCodexUpdateCommand({
  platform: process.platform,
  repo: DEFAULT_CODEX_REPO,
  sourceType: 'git',
});

export function normalizeVersionTag(raw) {
  const s = String(raw || '').trim();
  const stripped = s.replace(/^v/iu, '');
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(stripped) ? stripped : '';
}

export class CodexReleaseChecker {
  constructor({
    currentVersion = DEFAULT_VERSION,
    defaultRepo = DEFAULT_CODEX_REPO,
    assetName = DEFAULT_CODEX_ASSET_NAME,
    fetchImpl = fetch,
    env = process.env,
    platform = process.platform,
  } = {}) {
    this.currentVersion = normalizeVersionTag(currentVersion) || DEFAULT_VERSION;
    this.defaultRepo = defaultRepo;
    this.assetName = assetName;
    this.fetchImpl = fetchImpl;
    this.env = env;
    this.platform = platform;
    this.lastCheck = null;
    this.lastRepo = '';
    this.job = { state: 'idle', targetVersion: '', log: '', restartRequired: false };
    this.inFlight = null;
  }

  getUpdateCommand(configuredRepo = '') {
    const effectiveRepo = parseGithubRepo(configuredRepo || this.defaultRepo) || this.defaultRepo;
    const sourceType = detectCodexMarketplaceSourceType({ env: this.env });
    return buildCodexUpdateCommand({
      platform: this.platform,
      repo: effectiveRepo,
      sourceType,
    });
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
    const updateCommand = this.getUpdateCommand(effectiveRepo);
    return {
      currentVersion: this.currentVersion,
      effectiveRepo,
      defaultRepo: this.defaultRepo,
      assetName: this.assetName,
      updateCommand,
      lastCheck: this.lastCheck,
      job: { ...this.job },
    };
  }

  async check(configuredRepo = '', { timeoutMs = 12_000, channel = 'stable' } = {}) {
    if (this.inFlight) return this.inFlight;
    const effectiveRepo = parseGithubRepo(configuredRepo || this.defaultRepo) || this.defaultRepo;
    const updateCommand = this.getUpdateCommand(effectiveRepo);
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
            'User-Agent': `codex-model-scheduler/${this.currentVersion}`,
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
            updateCommand,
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
            updateCommand,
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
            updateCommand,
            message: 'Invalid release version tag.',
            checkedAt,
          };
          return this.getStatus(effectiveRepo);
        }

        const assets = Array.isArray(json?.assets) ? json.assets : [];
        const assetFound = assets.some((a) => {
          const name = String(a?.name || '').toLowerCase();
          return name === this.assetName.toLowerCase() || /^codex-model-scheduler-.*\.zip$/iu.test(name);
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
          updateCommand,
          message: hasUpdate
            ? `New version v${latestVersion} available. Run: ${updateCommand}`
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
          updateCommand,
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
