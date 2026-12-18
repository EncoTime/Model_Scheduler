/**
 * Reserved GitHub Release hot-update manager for Model_Scheduler with Antigravity Marketplace compatibility.
 * Security & Antigravity compliance:
 *   - Automatically detects Marketplace-managed installations (via official `agy plugin list --json` / install path)
 *     and yields updates cleanly to Antigravity Marketplace without self-overwriting `${PLUGIN_ROOT}`
 *   - Strict HTTPS GitHub domain allowlist (no arbitrary redirects)
 *   - Mandatory SHA-256 checksum verification via SHA256SUMS.txt for zip hot-updates
 *   - Extracts into isolated temp dir, validates manifest/bundle structure before syncing
 *   - Overwrites ${PLUGIN_ROOT} in-place without touching ${PLUGIN_DATA} (config/secrets)
 *   - Never probes internal host RPC endpoints from shipped plugin runtime
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import { compareSemver, extractSemver } from './cli-manager.mjs';
import { runChildProcess } from './runners/base.mjs';

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
]);

export function parseGithubRepo(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const cleaned = value
    .replace(/^https?:\/\/github\.com\//iu, '')
    .replace(/\.git$/iu, '')
    .replace(/^\/+|\/+$/gu, '');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(cleaned)) return null;
  return cleaned;
}

export function isAllowedGithubUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function verifySha256(buffer, expectedHex) {
  const cleanExpected = String(expectedHex ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/u.test(cleanExpected)) return false;
  const actual = createHash('sha256').update(buffer).digest('hex');
  return actual === cleanExpected;
}

export function parseChecksumForAsset(checksumsText, assetName) {
  for (const line of String(checksumsText ?? '').split(/\r?\n/u)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/u.exec(line.trim());
    if (m && m[2].trim() === assetName) {
      return m[1].toLowerCase();
    }
  }
  return null;
}

export function isMarketplaceSource(source) {
  const s = String(source ?? '').trim();
  if (!s) return false;
  const lower = s.toLowerCase();
  if (lower === 'local' || lower === 'manual' || lower === 'standalone' || lower === 'github') return false;
  if (/^(?:https?:\/\/|file:\/\/|[a-z]:[\\/]|[\\/.~])/iu.test(s)) return false;
  return /^[a-z0-9][a-z0-9._-]{1,80}$/iu.test(s);
}

export function detectInstallChannelSync({ pluginRoot = '', env = process.env } = {}) {
  const override = String(env?.MODEL_SCHEDULER_MANAGED_BY ?? '').trim().toLowerCase();
  if (override === 'marketplace') {
    return {
      managed: true,
      mode: 'marketplace',
      source: String(env?.MODEL_SCHEDULER_MARKETPLACE_SOURCE ?? '').trim() || 'antigravity-plugins-partners',
      resolvedVia: 'env',
    };
  }
  if (override === 'standalone') {
    return { managed: false, mode: 'standalone', source: 'local', resolvedVia: 'env' };
  }
  const normalizedPath = String(pluginRoot ?? '').replace(/\\/gu, '/');
  if (normalizedPath.includes('/builtin/plugins/')) {
    return { managed: true, mode: 'builtin', source: 'builtin', resolvedVia: 'path' };
  }
  const dirName = normalizedPath ? basename(normalizedPath.replace(/\/+$/u, '')) : '';
  if (/^-?\d{6,}$/u.test(dirName)) {
    return { managed: true, mode: 'marketplace', source: 'antigravity-marketplace', resolvedVia: 'path' };
  }
  return { managed: false, mode: 'standalone', source: 'local', resolvedVia: 'default' };
}

export function parseAgyPluginListJson(rawStdout) {
  const text = String(rawStdout ?? '').trim();
  if (!text) return [];
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function detectInstallChannel({
  pluginRoot = '',
  pluginName = 'model-scheduler',
  env = process.env,
  cliManager = null,
  listPluginsImpl = null,
} = {}) {
  const syncGuess = detectInstallChannelSync({ pluginRoot, env });
  if (syncGuess.resolvedVia !== 'default') {
    return syncGuess;
  }

  let plugins = null;
  if (typeof listPluginsImpl === 'function') {
    try {
      plugins = await listPluginsImpl();
    } catch {
      plugins = null;
    }
  } else if (cliManager) {
    try {
      const agyCli = await cliManager.resolveExecutable('agy');
      if (agyCli?.executable) {
        const res = await runChildProcess({
          executable: agyCli.executable,
          args: ['plugin', 'list', '--json'],
          timeoutMs: 5_000,
        });
        if (res.ok) {
          plugins = parseAgyPluginListJson(res.stdout);
        }
      }
    } catch {
      plugins = null;
    }
  }

  if (Array.isArray(plugins)) {
    const normRoot = pluginRoot ? resolve(pluginRoot).replace(/\\/gu, '/').toLowerCase() : '';
    const matched =
      plugins.find((entry) => {
        const ep = entry?.path ? resolve(String(entry.path)).replace(/\\/gu, '/').toLowerCase() : '';
        return normRoot && ep && ep === normRoot;
      }) || plugins.find((entry) => String(entry?.name ?? '').toLowerCase() === pluginName.toLowerCase());

    if (matched && isMarketplaceSource(matched.source)) {
      return {
        managed: true,
        mode: 'marketplace',
        source: String(matched.source).trim(),
        installedVersion: matched.version ? String(matched.version) : null,
        resolvedVia: 'agy-plugin-list',
      };
    }
    if (matched) {
      return {
        managed: false,
        mode: 'standalone',
        source: 'local',
        installedVersion: matched.version ? String(matched.version) : null,
        resolvedVia: 'agy-plugin-list',
      };
    }
  }

  return syncGuess;
}

async function fetchSafeGithub(url, { headers = {}, timeoutMs = 20_000, fetchImpl = fetch } = {}) {
  let currentUrl = url;
  for (let hop = 0; hop < 5; hop++) {
    if (!isAllowedGithubUrl(currentUrl)) {
      throw new Error(`Blocked untrusted download host: ${currentUrl}`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) throw new Error('Redirect without Location header');
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('Too many redirects');
}

export async function checkGithubRelease({
  currentVersion,
  repo,
  assetName = 'model-scheduler-plugin.zip',
  checksumAssetName = 'SHA256SUMS.txt',
  fetchImpl = fetch,
} = {}) {
  const parsedRepo = parseGithubRepo(repo);
  if (!parsedRepo) {
    return {
      ok: false,
      status: 'invalid_repo',
      currentVersion,
      latestVersion: null,
      hasUpdate: false,
      repo: repo || '',
      message: 'GitHub 仓库格式无效，应为 owner/repo',
    };
  }

  const apiUrl = `https://api.github.com/repos/${parsedRepo}/releases/latest`;
  try {
    const res = await fetchSafeGithub(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Model_Scheduler/${currentVersion}`,
      },
      timeoutMs: 12_000,
      fetchImpl,
    });

    if (res.status === 404) {
      return {
        ok: true,
        status: 'not_published',
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        repo: parsedRepo,
        checkedAt: new Date().toISOString(),
        message: '仓库尚未发布 GitHub Release（热更接口已就绪）',
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: 'error',
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        repo: parsedRepo,
        checkedAt: new Date().toISOString(),
        message: `GitHub API 返回 HTTP ${res.status}`,
      };
    }

    const release = await res.json();
    const latestVersion = extractSemver(release.tag_name || release.name || '');
    const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const zipAsset = assets.find((a) => a?.name === assetName);
    const sumAsset = assets.find((a) => a?.name === checksumAssetName);

    return {
      ok: true,
      status: hasUpdate ? 'update_available' : 'up_to_date',
      currentVersion,
      latestVersion,
      hasUpdate,
      repo: parsedRepo,
      tagName: release.tag_name || '',
      releaseUrl: release.html_url || `https://github.com/${parsedRepo}/releases`,
      releaseNotes: String(release.body ?? '').slice(0, 2000),
      assetUrl: zipAsset?.browser_download_url || '',
      checksumUrl: sumAsset?.browser_download_url || '',
      publishedAt: release.published_at || null,
      checkedAt: new Date().toISOString(),
      message: hasUpdate ? `发现新版本 v${latestVersion}` : `已是最新版本 v${currentVersion}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      currentVersion,
      latestVersion: null,
      hasUpdate: false,
      repo: parsedRepo,
      checkedAt: new Date().toISOString(),
      message: err?.name === 'AbortError' ? '检查更新超时' : err?.message || String(err),
    };
  }
}

export class PluginUpdater {
  constructor({ currentVersion, pluginRoot, store, cliManager, listPluginsImpl = null }) {
    this.currentVersion = currentVersion;
    this.pluginRoot = pluginRoot;
    this.store = store;
    this.cliManager = cliManager;
    this.listPluginsImpl = listPluginsImpl;
    this.installChannel = detectInstallChannelSync({ pluginRoot });
    this._channelResolved = this.installChannel.resolvedVia !== 'default';
    this.lastCheck = null;
    this.job = {
      state: 'idle', // idle | running | succeeded | failed
      startedAt: null,
      finishedAt: null,
      restartRequired: false,
      log: '',
    };
  }

  async resolveInstallChannel({ force = false } = {}) {
    if (this._channelResolved && !force) return this.installChannel;
    this.installChannel = await detectInstallChannel({
      pluginRoot: this.pluginRoot,
      cliManager: this.cliManager,
      listPluginsImpl: this.listPluginsImpl,
    });
    this._channelResolved = true;
    return this.installChannel;
  }

  getEffectiveRepo() {
    const u = this.store.config.updater || {};
    return String(u.repo || '').trim() || u.defaultRepo || 'EncoTime/Model_Scheduler';
  }

  getState() {
    return {
      currentVersion: this.currentVersion,
      effectiveRepo: this.getEffectiveRepo(),
      installChannel: { ...this.installChannel },
      lastCheck: this.lastCheck,
      job: { ...this.job },
    };
  }

  async check() {
    const channel = await this.resolveInstallChannel();
    if (channel.managed) {
      this.lastCheck = {
        ok: true,
        status: 'marketplace_managed',
        currentVersion: this.currentVersion,
        latestVersion: null,
        hasUpdate: false,
        repo: this.getEffectiveRepo(),
        managedBy: channel.source,
        checkedAt: new Date().toISOString(),
        message: `当前由官方 Antigravity Marketplace（${channel.source}）托管更新，请在 Customizations → Installed 中管理`,
      };
      return this.getState();
    }
    const u = this.store.config.updater || {};
    this.lastCheck = await checkGithubRelease({
      currentVersion: this.currentVersion,
      repo: this.getEffectiveRepo(),
      assetName: u.assetName || 'model-scheduler-plugin.zip',
      checksumAssetName: u.checksumAssetName || 'SHA256SUMS.txt',
    });
    return this.getState();
  }

  startUpdate() {
    if (this.job.state === 'running') return this.getState();
    if (this.installChannel.managed) {
      this.job = {
        state: 'succeeded',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        restartRequired: false,
        log: `当前插件由官方 Antigravity Marketplace（${this.installChannel.source}）托管，已跳过 GitHub 覆盖热更。请在 Antigravity 的 Customizations → Installed 中自动或手动更新。\n`,
      };
      return this.getState();
    }
    this.job = {
      state: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      restartRequired: false,
      log: '开始检查并拉取 GitHub 最新版本...\n',
    };

    this._runUpdateJob().catch((err) => {
      this.job.state = 'failed';
      this.job.finishedAt = new Date().toISOString();
      this.job.log += `\n更新失败：${err?.message || String(err)}\n`;
    });

    return this.getState();
  }

  async _runUpdateJob() {
    const channel = await this.resolveInstallChannel();
    if (channel.managed) {
      this.job.state = 'succeeded';
      this.job.finishedAt = new Date().toISOString();
      this.job.restartRequired = false;
      this.job.log += `当前插件由官方 Antigravity Marketplace（${channel.source}）托管，已跳过 GitHub 覆盖热更。请在 Customizations → Installed 中更新。\n`;
      return;
    }
    const u = this.store.config.updater || {};
    const repo = this.getEffectiveRepo();
    const assetName = u.assetName || 'model-scheduler-plugin.zip';
    const check = await checkGithubRelease({
      currentVersion: this.currentVersion,
      repo,
      assetName,
      checksumAssetName: u.checksumAssetName || 'SHA256SUMS.txt',
    });
    this.lastCheck = check;

    if (!check.ok || check.status === 'not_published') {
      this.job.state = 'failed';
      this.job.finishedAt = new Date().toISOString();
      this.job.log += `${check.message}\n`;
      return;
    }

    if (!check.hasUpdate) {
      this.job.state = 'succeeded';
      this.job.finishedAt = new Date().toISOString();
      this.job.restartRequired = false;
      this.job.log += `当前已是最新版本 v${this.currentVersion}，无需更新。\n`;
      return;
    }

    // Path 1: Official GitHub Release Zip Bundle with mandatory SHA-256 verification
    if (check.assetUrl && check.checksumUrl) {
      const tempDir = await mkdtemp(join(tmpdir(), 'ms-plugin-update-'));
      try {
        this.job.log += `发现新版本 v${check.latestVersion}，正在下载 ${assetName}...\n`;
        const zipRes = await fetchSafeGithub(check.assetUrl, {
          headers: { 'User-Agent': `Model_Scheduler/${this.currentVersion}` },
          timeoutMs: 120_000,
        });
        if (!zipRes.ok) throw new Error(`下载更新包失败 (HTTP ${zipRes.status})`);
        const zipBuf = Buffer.from(await zipRes.arrayBuffer());

        this.job.log += '正在强制校验 SHA-256 完整性...\n';
        const sumRes = await fetchSafeGithub(check.checksumUrl, {
          headers: { 'User-Agent': `Model_Scheduler/${this.currentVersion}` },
          timeoutMs: 15_000,
        });
        if (!sumRes.ok) throw new Error(`下载校验文件失败 (HTTP ${sumRes.status})`);
        const expected = parseChecksumForAsset(await sumRes.text(), assetName);
        if (!expected || !verifySha256(zipBuf, expected)) {
          throw new Error('SHA-256 校验未通过，已中止更新以保护本机安全');
        }
        this.job.log += 'SHA-256 校验通过。\n';

        const zipFile = join(tempDir, assetName);
        const extractDir = join(tempDir, 'extracted');
        await writeFile(zipFile, zipBuf);

        this.job.log += '正在解压并验证插件完整性...\n';
        const extractRes =
          process.platform === 'win32'
            ? await runChildProcess({
                executable: 'powershell.exe',
                args: [
                  '-NoProfile',
                  '-ExecutionPolicy',
                  'Bypass',
                  '-Command',
                  `Expand-Archive -LiteralPath '${zipFile.replace(/'/gu, "''")}' -DestinationPath '${extractDir.replace(/'/gu, "''")}' -Force`,
                ],
                cwd: tempDir,
                timeoutMs: 60_000,
              })
            : await runChildProcess({
                executable: 'unzip',
                args: ['-o', zipFile, '-d', extractDir],
                cwd: tempDir,
                timeoutMs: 60_000,
              });

        if (!extractRes.ok) {
          throw new Error(`解压失败：${extractRes.stderr || extractRes.error}`);
        }

        // Validate mandatory bundle files before overwriting live plugin dir
        const required = ['plugin.json', join('server', 'index.mjs'), join('ui', 'app.html')];
        for (const rel of required) {
          if (!existsSync(join(extractDir, rel))) {
            throw new Error(`更新包结构不完整，缺少 ${rel}`);
          }
        }
        const newManifest = JSON.parse(await readFile(join(extractDir, 'plugin.json'), 'utf8'));
        if (newManifest.name !== 'model-scheduler') {
          throw new Error(`插件标识不匹配：${newManifest.name}`);
        }

        this.job.log += '正在原地同步插件文件（保留全部本地配置与 Key）...\n';
        await cp(extractDir, this.pluginRoot, { recursive: true, force: true });

        this.job.state = 'succeeded';
        this.job.finishedAt = new Date().toISOString();
        this.job.restartRequired = true;
        this.job.log += `已成功更新至 v${check.latestVersion}！前端界面将自动刷新；若服务端有变更请在 Customizations 中 Restart 一下 MCP。\n`;
        return;
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (check.assetUrl && !check.checksumUrl) {
      throw new Error(
        `GitHub Release (${check.tagName || check.latestVersion}) 缺少 SHA256SUMS.txt 校验文件，出于安全策略已中止自动更新。请前往 ${check.releaseUrl} 手动核对后安装。`,
      );
    }

    throw new Error(
      `GitHub Release (${check.tagName || check.latestVersion}) 未附带预构建包 ${assetName}，无法自动热更。请前往 ${check.releaseUrl} 下载或从源码构建后通过 agy plugin install ./dist/plugin 更新。`,
    );
  }
}
