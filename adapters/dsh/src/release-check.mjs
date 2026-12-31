/**
 * Release checker & profile-native pnpm self-updater for Model Scheduler (DeepSeek Harness adapter).
 *
 * Inspired by BaronCyrus/dsh-packycode-api's host-bundled pnpm updater:
 *   - Never overwrites `node_modules` directly and never invokes `dsh plugin --profile desktop`.
 *   - Resolves the owning profile under `$DSH_HOME/profiles/<profile>` and locates the host's bundled `pnpm`.
 *   - Supports all 3 DSH install channels:
 *       * `npm` registry (`dsh-model-scheduler@<ver>`)
 *       * `git` / Market Index & GitHub Release `tarball` (mandatory SHA-256 verification against `SHA256SUMS.txt`)
 *   - Never updates `link:` / local checkout installs.
 *   - Never leaks raw pnpm stdout/stderr, local paths, or credentials to browser clients.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fetchWithRetry } from '#core/net-retry.mjs';
import {
  getEnvCaseInsensitive,
  normalizePathForCompare,
  quoteCmdArg,
  realpathNativeSync,
  resolveSafeHomedir,
} from '#core/runners/base.mjs';

export const PACKAGE_NAME = 'dsh-model-scheduler';
export const DEFAULT_VERSION = '3.6.1';
export const DEFAULT_UPDATE_TIMEOUT_MS = 180_000;
export const DEFAULT_SETTLE_DELAY_MS = 250;

const GITHUB_API_ORIGIN = 'https://api.github.com';
const DEFAULT_MAX_RELEASE_BYTES = 2 * 1024 * 1024;
const MAX_CHECKSUM_BYTES = 64 * 1024;
const MAX_TARBALL_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const UPDATE_TIMED_OUT = 'Model Scheduler plugin update timed out';

const TRUSTED_RELEASE_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/gu;
const RELEASE_AGE_ERROR_RE = /ERR_PNPM_(?:NO_MATURE_MATCHING_VERSION|MINIMUM_RELEASE_AGE_VIOLATION)/u;
const RELEASE_AGE_ENTRY_RE = /(\S+@\S+) was published at (\S+?), within the minimumReleaseAge cutoff \((\S+?)\)/gu;
const NOT_SYNCED_RE = /ERR_PNPM_NO_MATCHING_VERSION|\bETARGET\b|No matching version found|ERR_PNPM_FETCH_404|\bE404\b|404 Not Found|Not Found - 404/u;
const UNREACHABLE_RE = /ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_5\d\d|ERR_PNPM_FETCH_TIMEOUT|\bENOTFOUND\b|\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bEAI_AGAIN\b|\bFETCH_ERROR\b|socket hang up/u;
const REGISTRY_URL_RE = /(?:while fetching it from|GET)\s+(https?:\/\/\S+)/u;
const PNPM_SCRIPT_RE = /[\\/]pnpm\.(?:mjs|cjs|js)$/u;

import { parseGithubRepo } from '#core/github-repo.mjs';
export { parseGithubRepo };

export function compareSemver(a, b) {
  const parse = (v) => {
    const clean = String(v ?? '').trim().replace(/^v/iu, '');
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(clean);
    if (!m) return null;
    return {
      major: BigInt(m[1]),
      minor: BigInt(m[2]),
      patch: BigInt(m[3]),
      pre: m[4] ? m[4].split('.') : [],
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] > pb[k]) return 1;
    if (pa[k] < pb[k]) return -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === y) continue;
    const xNum = /^\d+$/u.test(x);
    const yNum = /^\d+$/u.test(y);
    if (xNum && yNum) return BigInt(x) > BigInt(y) ? 1 : -1;
    if (xNum) return -1;
    if (yNum) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export function buildUpgradeCommands(latestVersion, profile = 'web') {
  const safeProfile = /^[a-z0-9-]+$/iu.test(String(profile || '')) ? profile : 'web';
  const ver = String(latestVersion || 'latest').trim().replace(/^v/iu, '').replace(/[^0-9A-Za-z.-]/gu, '') || 'latest';
  return {
    npm: `dsh plugin --profile ${safeProfile} add ${PACKAGE_NAME}@${ver === 'latest' ? 'latest' : ver}`,
    tarball: `dsh plugin --profile ${safeProfile} add ./${PACKAGE_NAME}-${ver}.tgz`,
  };
}

/**
 * Classify how the running plugin package was installed in its DSH profile.
 * Local `link:` / non-tarball `file:` checkouts are never auto-updated.
 */
export function classifyInstallSpec(spec) {
  if (typeof spec !== 'string' || spec.trim() === '') return 'unknown';
  const s = spec.trim();
  if (/^(?:file:.*\.tgz|https:\/\/.*\.tgz)(?:[?#].*)?$/iu.test(s)) return 'tarball';
  if (/^(?:link|file):/iu.test(s)) return 'link';
  if (/^(?:git\+https?:\/\/|github:|https?:\/\/.+\.git(?:#|$))/iu.test(s)) return 'git';
  if (/^(?:\d|[~^*])/u.test(s)) return 'npm';
  return 'unknown';
}

function registryHostFromLine(line) {
  const match = REGISTRY_URL_RE.exec(line);
  if (!match) return '';
  try {
    const parsed = new URL(match[1].replace(/[.,:;)\]]+$/u, ''));
    return parsed.host || '';
  } catch {
    return '';
  }
}

/**
 * Detect pnpm refusing a version younger than the profile's `minimumReleaseAge`.
 */
export function releaseAgeRefusal(output, finishedAt = Date.now()) {
  const text = String(output ?? '').replace(ANSI_ESCAPE_RE, '');
  if (!RELEASE_AGE_ERROR_RE.test(text)) return undefined;
  let availableAt;
  for (const [, , published, cutoff] of text.matchAll(RELEASE_AGE_ENTRY_RE)) {
    const clears = Date.parse(published) + (finishedAt - Date.parse(cutoff));
    if (Number.isFinite(clears) && (availableAt === undefined || clears > availableAt)) {
      availableAt = clears;
    }
  }
  return availableAt === undefined ? {} : { availableAt };
}

/**
 * Classify transient/recoverable pnpm install failures into `syncing` or `unreachable`.
 * Only a sanitized registry hostname (never paths or credentials) may be returned.
 */
export function classifyInstallFailure(output, packageName = PACKAGE_NAME) {
  const lines = String(output ?? '').replace(ANSI_ESCAPE_RE, '').split('\n');
  const syncing = lines.find((line) => NOT_SYNCED_RE.test(line) && line.includes(packageName));
  if (syncing !== undefined) {
    const registry = registryHostFromLine(syncing);
    return { reason: 'syncing', ...(registry ? { registry } : {}) };
  }
  const unreachable = lines.find((line) => UNREACHABLE_RE.test(line));
  if (unreachable !== undefined) {
    const registry = registryHostFromLine(unreachable);
    return { reason: 'unreachable', ...(registry ? { registry } : {}) };
  }
  return undefined;
}

/**
 * Parse a standard `SHA256SUMS.txt` file and return the lowercase 64-hex digest for `fileName`.
 */
export function parseSha256Sums(text, fileName) {
  const target = String(fileName || '').trim();
  if (!target) return '';
  for (const rawLine of String(text ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(line);
    if (!match) continue;
    const entryName = match[2].trim().replace(/^\.\//u, '');
    if (entryName === target) {
      return match[1].toLowerCase();
    }
  }
  return '';
}

async function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function resolveOwnManifestRealpath(ownPackageJsonUrl) {
  const candidates = [];
  if (ownPackageJsonUrl) {
    try {
      candidates.push(fileURLToPath(ownPackageJsonUrl));
    } catch {
      // ignore invalid URL
    }
  }
  candidates.push(
    fileURLToPath(new URL('../package.json', import.meta.url)),
    fileURLToPath(new URL('../../package.json', import.meta.url)),
  );
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    try {
      return await realpath(cand);
    } catch {
      // try next
    }
  }
  return '';
}

/**
 * Locate the DSH profile under `$DSH_HOME/profiles/<name>` owning this running plugin copy.
 */
export async function findInstall({
  dshHome = '',
  ownPackageJsonUrl = null,
  packageName = PACKAGE_NAME,
} = {}) {
  const safeHome = resolveSafeHomedir();
  const resolvedHome =
    typeof dshHome === 'string' && dshHome.trim()
      ? dshHome.trim()
      : safeHome
        ? join(safeHome, '.dsh')
        : '.dsh';
  const ownReal = await resolveOwnManifestRealpath(ownPackageJsonUrl);

  let entries = [];
  try {
    entries = await readdir(join(resolvedHome, 'profiles'), { withFileTypes: true });
  } catch {
    return { kind: 'unknown', profile: '', spec: '', canAutoUpdate: false };
  }

  const declared = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const profileDir = join(resolvedHome, 'profiles', entry.name);
    const pkg = await readJsonSafe(join(profileDir, 'package.json'));
    const spec = pkg?.dependencies?.[packageName];
    if (typeof spec !== 'string' || !spec.trim()) continue;
    const kind = classifyInstallSpec(spec);
    declared.push({ profile: entry.name, spec, kind });
    if (!ownReal) continue;
    try {
      const installedReal = await realpath(join(profileDir, 'node_modules', packageName, 'package.json'));
      if (normalizePathForCompare(installedReal) === normalizePathForCompare(ownReal)) {
        return {
          kind,
          profile: entry.name,
          spec,
          canAutoUpdate: ['npm', 'git', 'tarball'].includes(kind),
        };
      }
    } catch {
      // declared but not resolved in this profile
    }
  }

  if (declared.length === 1) {
    const only = declared[0];
    return {
      kind: only.kind,
      profile: only.profile,
      spec: only.spec,
      canAutoUpdate: ['npm', 'git', 'tarball'].includes(only.kind),
    };
  }

  return { kind: 'unknown', profile: '', spec: '', canAutoUpdate: false };
}

function searchPnpmUpward(startPath) {
  if (typeof startPath !== 'string' || !startPath.trim()) return '';
  let cur;
  try {
    cur = dirname(realpathNativeSync(startPath));
  } catch {
    cur = dirname(startPath);
  }
  const relCandidates = [
    join('pnpm', 'bin', 'pnpm.mjs'),
    join('pnpm', 'bin', 'pnpm.cjs'),
    join('dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    join('dependencies', 'pnpm', 'bin', 'pnpm.cjs'),
    join('primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    join('primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs'),
  ];
  for (let depth = 0; depth < 5; depth++) {
    for (const rel of relCandidates) {
      const full = join(cur, rel);
      if (existsSync(full)) return full;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

function findDshOnPath(env = process.env) {
  const pathVal = String(getEnvCaseInsensitive(env, 'PATH') || '');
  if (!pathVal) return '';
  const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh'] : ['dsh'];
  for (const dir of pathVal.split(delimiter)) {
    const cleanDir = dir.trim().replace(/^"(.*)"$/u, '$1').trim();
    if (!cleanDir) continue;
    for (const name of names) {
      const cand = join(cleanDir, name);
      if (existsSync(cand)) return cand;
    }
  }
  return '';
}

/**
 * Locate the host-bundled pnpm script (supporting DSH 0.2.x / 0.3.x / 0.4.x layouts),
 * falling back to `pnpm` on PATH if no bundled runtime script is found.
 */
export function resolvePnpm({
  argv = process.argv,
  execPath = process.execPath,
  env = process.env,
} = {}) {
  const entries = Array.isArray(argv) ? argv : [];
  for (const entry of entries) {
    if (typeof entry === 'string' && existsSync(entry) && PNPM_SCRIPT_RE.test(entry)) {
      return { command: execPath, prefix: [entry], bundled: true };
    }
  }
  const searchSeeds = [execPath, ...entries.filter((e) => typeof e === 'string' && existsSync(e))];
  for (const seed of searchSeeds) {
    const found = searchPnpmUpward(seed);
    if (found) return { command: execPath, prefix: [found], bundled: true };
  }
  const dshBin = findDshOnPath(env);
  if (dshBin) {
    const found = searchPnpmUpward(dshBin);
    if (found) return { command: execPath, prefix: [found], bundled: true };
  }
  return { command: 'pnpm', prefix: [], bundled: false };
}

/**
 * Confirm the requested version actually landed in `<profileDir>/node_modules/<pkg>/package.json`.
 */
export async function confirmInstalled({
  profileDir,
  packageName = PACKAGE_NAME,
  expectedVersion,
  settleDelayMs = DEFAULT_SETTLE_DELAY_MS,
  attempts = 3,
}) {
  const targetVer = String(expectedVersion || '').trim().replace(/^v/iu, '');
  for (let i = 1; i <= attempts; i++) {
    const manifest = await readJsonSafe(join(profileDir, 'node_modules', packageName, 'package.json'));
    if (manifest?.version === targetVer) return true;
    if (i < attempts) {
      await new Promise((r) => setTimeout(r, settleDelayMs));
    }
  }
  throw new Error('Installed version did not match expected version');
}

function isTrustedGithubReleaseUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port && parsed.port !== '443') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return TRUSTED_RELEASE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function readBoundedBuffer(response, maxBytes, signal = undefined) {
  const contentLen = Number(response.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`Asset exceeds size limit (${maxBytes} bytes)`);
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`Asset exceeds size limit (${maxBytes} bytes)`);
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let doneCleanly = false;
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      throw signal.reason instanceof Error ? signal.reason : new Error('Asset download aborted');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    while (true) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Asset download aborted');
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Asset download aborted');
      }
      if (done) {
        doneCleanly = true;
        break;
      }
      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Asset exceeds size limit (${maxBytes} bytes)`);
      }
      chunks.push(chunk);
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (!doneCleanly) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return Buffer.concat(chunks, total);
}

async function fetchTrustedGithubAsset(rawUrl, { fetchImpl = fetch, timeoutMs = 30_000, maxBytes = MAX_TARBALL_BYTES } = {}) {
  let currentUrl = String(rawUrl || '');
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isTrustedGithubReleaseUrl(currentUrl)) {
      throw new Error('Untrusted release asset URL');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Asset download timed out')), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        headers: { 'User-Agent': `${PACKAGE_NAME}/updater` },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location') || '';
        await res.body?.cancel?.().catch(() => {});
        if (!location || hop === MAX_REDIRECTS) throw new Error('Too many redirects downloading asset');
        currentUrl = new URL(location, currentUrl).href;
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(`Asset download returned HTTP ${res.status}`);
      }
      return await readBoundedBuffer(res, maxBytes, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('Asset download failed');
}

function defaultSpawnRunCommand({ command, args, cwd }, { signal, timeoutMs = DEFAULT_UPDATE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Model Scheduler plugin update aborted'));
      return;
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error(UPDATE_TIMED_OUT)), timeoutMs);
    let settled = false;
    const settle = (cb, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      cb(value);
    };
    let child;
    try {
      if (process.platform === 'win32' && command === 'pnpm') {
        const cmdLine = [quoteCmdArg('pnpm'), ...args.map((a) => quoteCmdArg(String(a)))].join(' ');
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', `"${cmdLine}"`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          signal: controller.signal,
          windowsHide: true,
          windowsVerbatimArguments: true,
          ...(cwd ? { cwd } : {}),
        });
      } else {
        child = spawn(command, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          signal: controller.signal,
          windowsHide: true,
          ...(cwd ? { cwd } : {}),
        });
      }
    } catch (err) {
      settle(reject, err);
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-8192);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    const abortReason = () =>
      controller.signal.reason instanceof Error
        ? controller.signal.reason
        : new Error('Model Scheduler plugin update aborted');
    child.on('error', (err) => settle(reject, controller.signal.aborted ? abortReason() : err));
    child.on('close', (code) => {
      if (controller.signal.aborted) {
        settle(reject, abortReason());
        return;
      }
      settle(resolve, { code: code ?? 1, stdout, stderr });
    });
  });
}

function createEmptyJob() {
  return {
    state: 'idle',
    targetVersion: '',
    profile: '',
    step: '',
    code: '',
    error: '',
    registry: '',
    availableAt: null,
    restartRequired: false,
    liveReloaded: false,
    startedAt: null,
    finishedAt: null,
    log: '',
  };
}

function extractReleaseAssets(release, repo, latestVersion) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const prefix = `https://github.com/${repo}/releases/download/`;
  const expectedTarball = `${PACKAGE_NAME}-${latestVersion}.tgz`;
  let tarballName = '';
  let tarballUrl = '';
  let checksumUrl = '';
  for (const a of assets) {
    if (!a || typeof a !== 'object') continue;
    const name = String(a.name || '').trim();
    const url = String(a.browser_download_url || '').trim();
    if (!url.startsWith(prefix) || !isTrustedGithubReleaseUrl(url)) continue;
    if (name === 'SHA256SUMS.txt') checksumUrl = url;
    else if (name === expectedTarball) {
      tarballName = name;
      tarballUrl = url;
    }
  }
  return { tarballName, tarballUrl, checksumUrl };
}

export class ReleaseChecker {
  constructor({
    currentVersion = DEFAULT_VERSION,
    store,
    logger,
    hostProfile = 'web',
    fetchImpl = fetch,
    runCommand = defaultSpawnRunCommand,
    execPath = process.execPath,
    argv = process.argv,
    env = process.env,
    ownPackageJsonUrl = null,
    now = Date.now,
    updateTimeoutMs = DEFAULT_UPDATE_TIMEOUT_MS,
    settleDelayMs = DEFAULT_SETTLE_DELAY_MS,
    getPluginManager = null,
    getHmr = null,
  } = {}) {
    this.currentVersion = String(currentVersion || DEFAULT_VERSION);
    this.store = store;
    this.logger = logger;
    this.hostProfile = hostProfile || 'web';
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    this.runCommand = typeof runCommand === 'function' ? runCommand : defaultSpawnRunCommand;
    this.execPath = execPath;
    this.argv = argv;
    this.env = env || process.env;
    this.ownPackageJsonUrl = ownPackageJsonUrl;
    this.now = typeof now === 'function' ? now : Date.now;
    this.updateTimeoutMs = updateTimeoutMs;
    this.settleDelayMs = settleDelayMs;
    this._getPluginManager = typeof getPluginManager === 'function' ? getPluginManager : null;
    this._getHmr = typeof getHmr === 'function' ? getHmr : null;
    this._activeJobPromise = null;
    this.lastStatus = {
      state: 'idle',
      currentVersion: this.currentVersion,
      latestVersion: '',
      hasUpdate: false,
      repo: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      checkedAt: null,
      error: '',
      upgradeCommands: buildUpgradeCommands(this.currentVersion, this.hostProfile),
      managedByPnpm: true,
      install: { kind: 'unknown', profile: '', spec: '', canAutoUpdate: false },
      releaseAssets: { tarballName: '', tarballUrl: '', checksumUrl: '' },
      job: createEmptyJob(),
    };
  }

  _getDshHome() {
    const raw = this.env?.DSH_HOME;
    const safeHome = resolveSafeHomedir();
    return typeof raw === 'string' && raw.trim()
      ? raw.trim()
      : safeHome
        ? join(safeHome, '.dsh')
        : '.dsh';
  }

  getStatus() {
    return structuredClone(this.lastStatus);
  }

  clearCache() {
    const prevInstall = this.lastStatus?.install || {
      kind: 'unknown',
      profile: '',
      spec: '',
      canAutoUpdate: false,
    };
    const prevJob =
      this.lastStatus?.job?.state === 'running' ? this.lastStatus.job : createEmptyJob();
    this.lastStatus = {
      state: 'idle',
      currentVersion: this.currentVersion,
      latestVersion: '',
      hasUpdate: false,
      repo: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      checkedAt: null,
      error: '',
      upgradeCommands: buildUpgradeCommands(this.currentVersion, prevInstall.profile || this.hostProfile),
      managedByPnpm: true,
      install: prevInstall,
      releaseAssets: { tarballName: '', tarballUrl: '', checksumUrl: '' },
      job: prevJob,
    };
  }

  getEffectiveRepo() {
    const updater = this.store?.config?.updater || {};
    return parseGithubRepo(updater.repo) || parseGithubRepo(updater.defaultRepo) || 'EncoTime/Model_Scheduler';
  }

  async detectInstall() {
    const install = await findInstall({
      dshHome: this._getDshHome(),
      ownPackageJsonUrl: this.ownPackageJsonUrl,
      packageName: PACKAGE_NAME,
    });
    this.lastStatus = {
      ...this.lastStatus,
      install,
      upgradeCommands: buildUpgradeCommands(
        this.lastStatus.latestVersion || this.currentVersion,
        install.profile || this.hostProfile,
      ),
    };
    return install;
  }

  async check({ timeoutMs = 15_000, repoOverride = '' } = {}) {
    const repo = parseGithubRepo(repoOverride) || this.getEffectiveRepo();
    const channel = this.store?.config?.updater?.channel === 'prerelease' ? 'prerelease' : 'stable';
    const checkedAt = new Date().toISOString();
    const installPromise = this.detectInstall().catch(() => this.lastStatus.install);
    this.lastStatus = {
      ...this.lastStatus,
      state: 'checking',
      repo,
      error: '',
    };

    try {
      const apiPath = channel === 'prerelease' ? `/repos/${repo}/releases?per_page=10` : `/repos/${repo}/releases/latest`;
      const [{ response: res, data: rawBody }, install] = await Promise.all([
        fetchWithRetry(`${GITHUB_API_ORIGIN}${apiPath}`, {
          fetchImpl: this.fetchImpl,
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `${PACKAGE_NAME}/${this.currentVersion}`,
          },
          redirect: 'error',
          timeoutMs,
          maxRetries: 1,
          maxBodyBytes: DEFAULT_MAX_RELEASE_BYTES,
          readBody: 'text',
        }),
        installPromise,
      ]);

      const activeProfile = install?.profile || this.hostProfile;

      if (res.status === 404) {
        this.lastStatus = {
          ...this.lastStatus,
          state: 'up_to_date',
          currentVersion: this.currentVersion,
          latestVersion: this.currentVersion,
          hasUpdate: false,
          repo,
          releaseUrl: `https://github.com/${repo}/releases`,
          publishedAt: '',
          notes: '',
          checkedAt,
          error: '',
          install,
          releaseAssets: { tarballName: '', tarballUrl: '', checksumUrl: '' },
          upgradeCommands: buildUpgradeCommands(this.currentVersion, activeProfile),
        };
        return this.getStatus();
      }
      if (!res.ok) {
        throw new Error(`GitHub API returned HTTP ${res.status}`);
      }
      let data = null;
      try {
        data = JSON.parse(typeof rawBody === 'string' ? rawBody : '');
      } catch {
        throw new Error('Invalid JSON response from GitHub Releases API');
      }
      const release = Array.isArray(data)
        ? data
            .filter((r) => r && !r.draft && String(r.tag_name || '').trim())
            .sort((a, b) => {
              const ta = String(a.tag_name || '').trim().replace(/^v/iu, '');
              const tb = String(b.tag_name || '').trim().replace(/^v/iu, '');
              return compareSemver(tb, ta);
            })[0] || null
        : data;
      if (!release || typeof release !== 'object') {
        this.lastStatus = {
          ...this.lastStatus,
          state: 'up_to_date',
          latestVersion: this.currentVersion,
          hasUpdate: false,
          checkedAt,
          error: '',
          install,
          releaseAssets: { tarballName: '', tarballUrl: '', checksumUrl: '' },
          upgradeCommands: buildUpgradeCommands(this.currentVersion, activeProfile),
        };
        return this.getStatus();
      }
      const tag = String(release.tag_name || '').trim().replace(/^v/iu, '');
      const hasUpdate = Boolean(tag) && compareSemver(tag, this.currentVersion) > 0;
      const safeUrl =
        typeof release.html_url === 'string' && /^https:\/\/github\.com\//iu.test(release.html_url)
          ? release.html_url
          : `https://github.com/${repo}/releases`;
      const releaseAssets = tag
        ? extractReleaseAssets(release, repo, tag)
        : { tarballName: '', tarballUrl: '', checksumUrl: '' };

      this.lastStatus = {
        ...this.lastStatus,
        state: hasUpdate ? 'update_available' : 'up_to_date',
        currentVersion: this.currentVersion,
        latestVersion: tag || this.currentVersion,
        hasUpdate,
        repo,
        releaseUrl: safeUrl,
        publishedAt: typeof release.published_at === 'string' ? release.published_at : '',
        notes: typeof release.body === 'string' ? release.body.slice(0, 4000) : '',
        checkedAt,
        error: '',
        install,
        releaseAssets,
        upgradeCommands: buildUpgradeCommands(tag || this.currentVersion, activeProfile),
      };
      return this.getStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.warn('plugin', 'release.check.failed', msg, { repo });
      this.lastStatus = {
        ...this.lastStatus,
        state: 'failed',
        checkedAt,
        error: msg,
      };
      return this.getStatus();
    }
  }

  _appendJobLog(line) {
    if (!this.lastStatus.job) {
      this.lastStatus.job = createEmptyJob();
    }
    const cur = this.lastStatus.job.log || '';
    const next = cur ? `${cur}\n${line}` : line;
    this.lastStatus.job = {
      ...this.lastStatus.job,
      log: next.slice(-4000),
    };
  }

  startUpdate({ repoOverride = '' } = {}) {
    if (!this.lastStatus.job) {
      this.lastStatus.job = createEmptyJob();
    }
    if (this.lastStatus.job.state === 'running') {
      return this.getStatus();
    }
    this.lastStatus.job = {
      state: 'running',
      targetVersion: '',
      profile: this.lastStatus.install?.profile || '',
      step: 'checking',
      code: '',
      error: '',
      registry: '',
      availableAt: null,
      restartRequired: false,
      liveReloaded: false,
      startedAt: new Date(this.now()).toISOString(),
      finishedAt: null,
      log: 'Checking latest release...',
    };
    this._activeJobPromise = this._runUpdateJob({ repoOverride }).catch(() => {});
    return this.getStatus();
  }

  async waitForUpdateJob() {
    if (this._activeJobPromise) await this._activeJobPromise;
    return this.getStatus();
  }

  async _runUpdateJob({ repoOverride = '' } = {}) {
    const finish = (patch) => {
      this.lastStatus.job = {
        ...this.lastStatus.job,
        ...patch,
        finishedAt: new Date(this.now()).toISOString(),
      };
    };

    try {
      const install = await this.detectInstall();
      this.lastStatus.job.profile = install.profile || '';

      if (install.kind === 'link') {
        this._appendJobLog('Local checkout detected; in-place update skipped.');
        finish({ state: 'failed', step: 'done', code: 'local_checkout', error: 'Local checkout cannot be auto-updated.' });
        return;
      }
      if (!install.canAutoUpdate || !install.profile) {
        this._appendJobLog('Unable to identify owning DeepSeek Harness profile.');
        finish({ state: 'failed', step: 'done', code: 'profile_unknown', error: 'Could not determine owning profile.' });
        return;
      }

      const checked = await this.check({ repoOverride });
      if (checked.state === 'failed') {
        this._appendJobLog('Release check failed.');
        finish({ state: 'failed', step: 'done', code: 'check_failed', error: checked.error || 'Release check failed.' });
        return;
      }
      if (!checked.hasUpdate || !checked.latestVersion) {
        this._appendJobLog('Already on the latest version.');
        finish({
          state: 'succeeded',
          step: 'done',
          targetVersion: this.currentVersion,
          code: 'already_up_to_date',
          restartRequired: false,
        });
        return;
      }

      const latest = checked.latestVersion;
      this.lastStatus.job.targetVersion = latest;
      let installSpec = `${PACKAGE_NAME}@${latest}`;
      let verifiedTarballUrl = '';

      if (install.kind === 'git' || install.kind === 'tarball') {
        const assets = checked.releaseAssets || {};
        if (!assets.checksumUrl) {
          this._appendJobLog('Release is missing SHA256SUMS.txt; update aborted.');
          finish({ state: 'failed', step: 'done', code: 'missing_checksum', error: 'Missing SHA256SUMS.txt.' });
          return;
        }
        if (!assets.tarballUrl || !assets.tarballName) {
          this._appendJobLog('Release is missing prebuilt tarball; update aborted.');
          finish({ state: 'failed', step: 'done', code: 'missing_asset', error: 'Missing release tarball.' });
          return;
        }
        this.lastStatus.job.step = 'verifying_sha256';
        this._appendJobLog('Verifying SHA-256 integrity...');
        const [sumsBuf, tarballBuf] = await Promise.all([
          fetchTrustedGithubAsset(assets.checksumUrl, { fetchImpl: this.fetchImpl, maxBytes: MAX_CHECKSUM_BYTES }),
          fetchTrustedGithubAsset(assets.tarballUrl, { fetchImpl: this.fetchImpl, maxBytes: MAX_TARBALL_BYTES }),
        ]);
        const expectedSha = parseSha256Sums(sumsBuf.toString('utf8'), assets.tarballName);
        if (!expectedSha) {
          this._appendJobLog('Checksum entry not found in SHA256SUMS.txt.');
          finish({ state: 'failed', step: 'done', code: 'missing_checksum', error: 'Checksum entry missing.' });
          return;
        }
        const actualSha = createHash('sha256').update(tarballBuf).digest('hex').toLowerCase();
        if (actualSha !== expectedSha) {
          this._appendJobLog('SHA-256 verification failed; update aborted.');
          finish({ state: 'failed', step: 'done', code: 'sha_mismatch', error: 'SHA-256 mismatch.' });
          return;
        }
        this._appendJobLog('SHA-256 verification passed.');
        verifiedTarballUrl = assets.tarballUrl;
        installSpec = `${PACKAGE_NAME}@${assets.tarballUrl}`;
      }

      const pluginManager = this._getPluginManager?.() || null;
      const hmr = this._getHmr?.() || null;
      const applyManagerFailure = (errResult, rawOutput = '') => {
        const diagnostic = String(rawOutput || errResult?.error?.diagnostic || errResult?.packageResult?.output || '');
        const refusal = releaseAgeRefusal(diagnostic, this.now());
        if (refusal !== undefined) {
          this._appendJobLog('Version is held back by profile minimumReleaseAge cooldown.');
          finish({
            state: 'pending',
            step: 'done',
            code: 'release_age',
            availableAt: typeof refusal.availableAt === 'number' ? refusal.availableAt : null,
            error: 'Held back by minimumReleaseAge.',
          });
          return;
        }
        const failure = classifyInstallFailure(diagnostic, PACKAGE_NAME);
        if (failure !== undefined) {
          this._appendJobLog(
            failure.reason === 'syncing'
              ? 'Package source has not synced this version yet.'
              : 'Package source is unreachable.',
          );
          finish({
            state: 'blocked',
            step: 'done',
            code: failure.reason,
            registry: failure.registry || '',
            error: failure.reason === 'syncing' ? 'Source still syncing.' : 'Source unreachable.',
          });
          return;
        }
        this._appendJobLog('Package install failed.');
        finish({ state: 'failed', step: 'done', code: 'install_failed', error: 'Package install failed.' });
      };

      // Live Hot-Reload Path A: npm install via official pluginManager.updateBundle()
      if (install.kind === 'npm' && pluginManager && typeof pluginManager.updateBundle === 'function') {
        this.lastStatus.job.step = 'installing';
        this._appendJobLog('Applying live update via DeepSeek Harness Plugin Manager (hot reload)...');
        const updRes = await pluginManager.updateBundle(PACKAGE_NAME, latest, {});
        const appState = updRes?.result?.application;
        if (appState === 'applied') {
          this._appendJobLog(`Live-updated to v${latest}. No restart needed.`);
          finish({
            state: 'succeeded',
            step: 'done',
            targetVersion: latest,
            code: 'hot_reloaded',
            restartRequired: false,
            liveReloaded: true,
            error: '',
          });
          return;
        }
        if (appState === 'restart-required') {
          this._appendJobLog(`Successfully installed v${latest}. Quit and reopen DeepSeek Harness to apply.`);
          finish({
            state: 'succeeded',
            step: 'done',
            targetVersion: latest,
            code: 'updated',
            restartRequired: true,
            liveReloaded: false,
            error: '',
          });
          return;
        }
        applyManagerFailure(updRes?.result);
        return;
      }

      // Live Hot-Reload Path B: git / tarball install via official pluginManager + HMR
      if (
        (install.kind === 'git' || install.kind === 'tarball') &&
        verifiedTarballUrl &&
        pluginManager &&
        hmr &&
        typeof pluginManager.removeBundle === 'function' &&
        typeof pluginManager.installBundle === 'function'
      ) {
        this.lastStatus.job.step = 'installing';
        this._appendJobLog('Applying live update via DeepSeek Harness Plugin Manager (hot reload)...');
        const previousSpec = install.spec || '';
        const removal = await pluginManager.removeBundle(PACKAGE_NAME);
        if (removal?.application === 'failed' || removal?.application === 'cancelled') {
          applyManagerFailure(removal);
          return;
        }
        const installRes = await pluginManager.installBundle(verifiedTarballUrl, {
          saveExact: true,
          enabled: true,
          expected: { name: PACKAGE_NAME, version: latest },
        });
        if (installRes?.application === 'applied') {
          this._appendJobLog(`Live-updated to v${latest}. No restart needed.`);
          finish({
            state: 'succeeded',
            step: 'done',
            targetVersion: latest,
            code: 'hot_reloaded',
            restartRequired: false,
            liveReloaded: true,
            error: '',
          });
          return;
        }
        if (installRes?.application === 'restart-required') {
          this._appendJobLog(`Successfully installed v${latest}. Quit and reopen DeepSeek Harness to apply.`);
          finish({
            state: 'succeeded',
            step: 'done',
            targetVersion: latest,
            code: 'updated',
            restartRequired: true,
            liveReloaded: false,
            error: '',
          });
          return;
        }
        // Roll back previous spec if new install failed after removal
        if (previousSpec) {
          this._appendJobLog('Live install failed; restoring previous version...');
          await pluginManager.installBundle(previousSpec, { enabled: true }).catch(() => {});
        }
        applyManagerFailure(installRes);
        return;
      }

      // Path C: fallback via profile pnpm + optional hmr.reconcileProfile()
      this.lastStatus.job.step = 'installing';
      this._appendJobLog(`Installing v${latest} via profile pnpm (${install.profile})...`);
      const profileDir = join(this._getDshHome(), 'profiles', install.profile);
      const launcher = resolvePnpm({ argv: this.argv, execPath: this.execPath, env: this.env });

      let result;
      try {
        result = await this.runCommand(
          {
            command: launcher.command,
            args: [...launcher.prefix, 'add', '--save-exact', installSpec],
            cwd: profileDir,
          },
          { timeoutMs: this.updateTimeoutMs },
        );
      } catch (err) {
        if (err?.message === UPDATE_TIMED_OUT) {
          this._appendJobLog('Package install timed out.');
          finish({ state: 'blocked', step: 'done', code: 'unreachable', error: 'Install source timed out.' });
          return;
        }
        this._appendJobLog('Package install failed.');
        finish({ state: 'failed', step: 'done', code: 'install_failed', error: 'Package install failed.' });
        return;
      }

      if (result.code !== 0) {
        const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
        const refusal = releaseAgeRefusal(combined, this.now());
        if (refusal !== undefined) {
          this._appendJobLog('Version is held back by profile minimumReleaseAge cooldown.');
          finish({
            state: 'pending',
            step: 'done',
            code: 'release_age',
            availableAt: typeof refusal.availableAt === 'number' ? refusal.availableAt : null,
            error: 'Held back by minimumReleaseAge.',
          });
          return;
        }
        const failure = classifyInstallFailure(combined, PACKAGE_NAME);
        if (failure !== undefined) {
          this._appendJobLog(
            failure.reason === 'syncing'
              ? 'Package source has not synced this version yet.'
              : 'Package source is unreachable.',
          );
          finish({
            state: 'blocked',
            step: 'done',
            code: failure.reason,
            registry: failure.registry || '',
            error: failure.reason === 'syncing' ? 'Source still syncing.' : 'Source unreachable.',
          });
          return;
        }
        this.logger?.warn('plugin', 'release.update.failed', 'pnpm exited non-zero', {
          profile: install.profile,
          code: result.code,
        });
        this._appendJobLog('Package install failed.');
        finish({ state: 'failed', step: 'done', code: 'install_failed', error: 'Package install failed.' });
        return;
      }

      await confirmInstalled({
        profileDir,
        packageName: PACKAGE_NAME,
        expectedVersion: latest,
        settleDelayMs: this.settleDelayMs,
      });

      if (hmr && typeof hmr.runExclusive === 'function' && typeof hmr.reconcileProfile === 'function') {
        try {
          const rec = await hmr.runExclusive(() => hmr.reconcileProfile());
          const needsRestart = Boolean(rec?.restartReason) || (Array.isArray(rec?.pending) && rec.pending.length > 0);
          if (!needsRestart) {
            this._appendJobLog(`Live-updated to v${latest}. No restart needed.`);
            finish({
              state: 'succeeded',
              step: 'done',
              targetVersion: latest,
              code: 'hot_reloaded',
              restartRequired: false,
              liveReloaded: true,
              error: '',
            });
            return;
          }
        } catch {
          // fall through to restartRequired: true
        }
      }

      this._appendJobLog(`Successfully installed v${latest}. Quit and reopen DeepSeek Harness to apply.`);
      finish({
        state: 'succeeded',
        step: 'done',
        targetVersion: latest,
        code: 'updated',
        restartRequired: true,
        liveReloaded: false,
        error: '',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.warn('plugin', 'release.update.exception', msg);
      this._appendJobLog('Update failed unexpectedly.');
      finish({ state: 'failed', step: 'done', code: 'install_failed', error: 'Update failed.' });
    }
  }
}
