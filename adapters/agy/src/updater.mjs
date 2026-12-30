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

import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { access, chmod, cp, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, rm, stat, symlink, unlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { compareSemver, extractSemver } from '#core/cli-manager.mjs';
import { parseGithubRepo as parseGithubRepoCore } from '#core/github-repo.mjs';
import { fetchWithRetry } from '#core/net-retry.mjs';
import { redactSecrets } from '#core/redactor.mjs';
import { buildAgyIsolatedEnv, realpathNativeSync, runChildProcess, stripWinExtendedPrefix } from '#core/runners/base.mjs';
import { resolveOrchestratorYieldForMode, syncSkillTriggers } from '#agy/triggers.mjs';
import { extractZipBuffer } from '#agy/zip-util.mjs';

export const MAX_UPDATE_ARCHIVE_BYTES = 25 * 1024 * 1024; // 25 MiB streaming download ceiling

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
]);

export function parseGithubRepo(raw) {
  return parseGithubRepoCore(raw) || null;
}

export function isAllowedGithubUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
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
  if (normalizedPath.toLowerCase().includes('/builtin/plugins/')) {
    return { managed: true, mode: 'builtin', source: 'builtin', resolvedVia: 'path' };
  }
  if (pluginRoot) {
    const markerPath = join(pluginRoot, '.marketplace-managed');
    if (existsSync(markerPath)) {
      let rawSource = '';
      try {
        rawSource = String(readFileSync(markerPath, 'utf8') ?? '').trim();
      } catch {
        rawSource = '';
      }
      const source = isMarketplaceSource(rawSource) ? rawSource : 'antigravity-marketplace';
      return { managed: true, mode: 'marketplace', source, resolvedVia: 'marker' };
    }
  }
  const dirName = normalizedPath ? basename(normalizedPath.replace(/\/+$/u, '')) : '';
  if (/^-?\d{6,}$/u.test(dirName)) {
    return { managed: true, mode: 'marketplace', source: 'antigravity-marketplace', resolvedVia: 'path' };
  }
  return { managed: false, mode: 'standalone', source: 'local', resolvedVia: 'default' };
}

function canonicalizePathForCompare(p, platform = process.platform) {
  const raw = String(p ?? '').trim();
  if (!raw) return '';
  let resolved = resolve(stripWinExtendedPrefix(raw));
  try {
    resolved = realpathNativeSync(resolved);
  } catch {
    // Path may not exist yet or be inaccessible; keep path.resolve fallback
  }
  const normalized = stripWinExtendedPrefix(resolved).replace(/\\/gu, '/').replace(/\/+$/u, '');
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

function resolveRealPathBestEffort(absolutePath) {
  let current = stripWinExtendedPrefix(absolutePath);
  const missingTail = [];
  while (true) {
    try {
      const real = realpathNativeSync(current);
      return missingTail.length > 0 ? join(real, ...missingTail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (!parent || parent === current) return stripWinExtendedPrefix(absolutePath);
      missingTail.push(basename(current));
      current = parent;
    }
  }
}

function normalizePathForOverlap(rawPath, platform = process.platform) {
  const raw = String(rawPath ?? '').trim();
  if (!raw) return '';
  const stripped = stripWinExtendedPrefix(raw);
  let normalized = resolve(stripped);
  normalized = stripWinExtendedPrefix(resolveRealPathBestEffort(normalized));
  normalized = normalized.replace(/\\/gu, '/');
  if (normalized.length > 1) {
    const strippedTrail = normalized.replace(/\/+$/u, '');
    if (/^[A-Za-z]:$/u.test(strippedTrail)) {
      // Preserve Windows drive roots (e.g. `C:/`) while stripping normal trailing slashes.
      normalized = `${strippedTrail}/`;
    } else {
      normalized = strippedTrail || '/';
    }
  }
  if (platform === 'win32' || platform === 'darwin') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Returns true when two directories are identical or one is an ancestor of the other
 * (by path-component boundary). Resolves symlinks and non-existent descendant paths
 * best-effort so nested dataDir/pluginRoot aliases cannot bypass update safety guards.
 */
export function pathsOverlap(dirA, dirB, { platform = process.platform } = {}) {
  const a = normalizePathForOverlap(dirA, platform);
  const b = normalizePathForOverlap(dirB, platform);
  if (!a || !b) return false;
  const boundary = (path) => (path.endsWith('/') ? path : `${path}/`);
  return (
    a === b ||
    a === '/' ||
    b === '/' ||
    a.startsWith(boundary(b)) ||
    b.startsWith(boundary(a))
  );
}

export function parseAgyPluginListJson(rawStdout) {
  const text = String(rawStdout ?? '').trim();
  if (!text) return null;
  const isPluginListArray = (arr) =>
    Array.isArray(arr) &&
    arr.every((item) => item && typeof item === 'object' && !Array.isArray(item));
  const hasPluginMetadata = (arr) =>
    arr.length > 0 &&
    arr.some(
      (item) =>
        typeof item.name === 'string' ||
        typeof item.path === 'string' ||
        typeof item.source === 'string',
    );

  try {
    const direct = JSON.parse(text);
    if (isPluginListArray(direct)) return direct;
  } catch {
    // Fall through to tolerate leading/trailing CLI log lines like `[INFO] ...`
  }

  // Tolerate both leading and trailing `[INFO]`/`[WARN]` CLI log lines by scanning
  // candidate `[` starts against candidate `]` ends from outermost inward.
  const ends = [];
  for (let i = text.lastIndexOf(']'); i !== -1; i = i > 0 ? text.lastIndexOf(']', i - 1) : -1) {
    ends.push(i);
    if (ends.length >= 32) break;
  }
  if (ends.length === 0) return null;

  let emptyFallback = null;
  let objectFallback = null;
  for (const end of ends) {
    let searchFrom = 0;
    while (searchFrom <= end) {
      const start = text.indexOf('[', searchFrom);
      if (start === -1 || start > end) break;
      try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        if (isPluginListArray(parsed)) {
          if (hasPluginMetadata(parsed)) return parsed;
          if (parsed.length > 0 && !objectFallback) objectFallback = parsed;
          if (parsed.length === 0 && !emptyFallback) emptyFallback = parsed;
        }
      } catch {
        // e.g. `[INFO]` prefix before the real JSON array — advance past this `[`
      }
      searchFrom = start + 1;
    }
  }
  return objectFallback || emptyFallback;
}

export async function isPluginRootWritable(
  pluginRoot,
  { platform = process.platform, accessImpl = access, openImpl = open, unlinkImpl = unlink } = {},
) {
  if (!pluginRoot || !existsSync(pluginRoot)) return true;
  if (platform !== 'win32') {
    try {
      await accessImpl(pluginRoot, fsConstants.W_OK);
      return true;
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS') return false;
      return true;
    }
  }
  const probePath = join(
    pluginRoot,
    `.ms-write-probe-${process.pid}-${randomUUID().slice(0, 8)}.tmp`,
  );
  let handle = null;
  try {
    handle = await openImpl(probePath, 'wx', 0o600);
    return true;
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS') return false;
    return true;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await unlinkImpl(probePath);
          break;
        } catch (unlinkErr) {
          if (unlinkErr?.code === 'ENOENT') break;
          if (unlinkErr?.code !== 'EBUSY' && unlinkErr?.code !== 'EPERM' && unlinkErr?.code !== 'EACCES') break;
          await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
        }
      }
    }
  }
}

export async function detectInstallChannel({
  pluginRoot = '',
  pluginName = 'model-scheduler',
  env = process.env,
  cliManager = null,
  listPluginsImpl = null,
  isWritableImpl = isPluginRootWritable,
} = {}) {
  const syncGuess = detectInstallChannelSync({ pluginRoot, env });
  if (syncGuess.resolvedVia !== 'default') {
    return syncGuess;
  }

  let plugins = null;
  let noAgyCli = false;
  let listProbeFailed = false;
  if (typeof listPluginsImpl === 'function') {
    try {
      plugins = await listPluginsImpl();
      if (!Array.isArray(plugins)) listProbeFailed = true;
    } catch {
      plugins = null;
      listProbeFailed = true;
    }
  } else if (cliManager) {
    try {
      const agyCli = await cliManager.resolveExecutable('agy');
      if (agyCli?.executable) {
        const res = await runChildProcess({
          executable: agyCli.executable,
          args: ['plugin', 'list', '--json'],
          cwd: tmpdir(),
          env: buildAgyIsolatedEnv(),
          timeoutMs: 5_000,
        });
        if (res.ok) {
          plugins = parseAgyPluginListJson(res.stdout);
          if (!Array.isArray(plugins)) listProbeFailed = true;
        } else {
          listProbeFailed = true;
        }
      } else {
        noAgyCli = true;
      }
    } catch {
      plugins = null;
      listProbeFailed = true;
    }
  }

  let candidate = syncGuess;
  if (Array.isArray(plugins)) {
    const normRoot = canonicalizePathForCompare(pluginRoot);
    const matched =
      plugins.find((entry) => {
        const ep = canonicalizePathForCompare(entry?.path);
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
    candidate = matched
      ? {
          managed: false,
          mode: 'standalone',
          source: 'local',
          installedVersion: matched.version ? String(matched.version) : null,
          resolvedVia: 'agy-plugin-list',
        }
      : {
          managed: false,
          mode: 'standalone',
          source: 'local',
          resolvedVia: 'agy-plugin-list',
        };
  } else if (noAgyCli && !candidate.managed) {
    candidate = {
      ...candidate,
      resolvedVia: 'no-agy-cli',
    };
  }

  if (
    !candidate.managed &&
    pluginRoot &&
    existsSync(pluginRoot) &&
    !(await isWritableImpl(pluginRoot))
  ) {
    return {
      managed: true,
      mode: 'readonly',
      source: 'readonly-plugin-root',
      ...(candidate.installedVersion ? { installedVersion: candidate.installedVersion } : {}),
      resolvedVia: 'readonly-root',
      listChecked: !listProbeFailed,
    };
  }

  return listProbeFailed ? { ...candidate, listProbeFailed: true } : candidate;
}

const CANCEL_BODY_TIMEOUT_MS = 1000;

async function cancelBodyBounded(target, maxWaitMs = CANCEL_BODY_TIMEOUT_MS) {
  if (!target || typeof target.cancel !== 'function') return;
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve(target.cancel()).catch(() => {}),
      new Promise((resolvePromise) => {
        timer = setTimeout(resolvePromise, Math.max(1, maxWaitMs));
        timer.unref?.();
      }),
    ]);
  } catch {
    // ignore cancel errors
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function stripCrossOriginAuthHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization') continue;
    out[k] = v;
  }
  return out;
}

function sanitizeUrlForError(rawUrl) {
  try {
    const p = new URL(rawUrl);
    return `${p.protocol}//${p.host}${p.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

function raceWithTimeout(promise, ms, onTimeout) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        // ignore cancel errors
      }
      rejectPromise(
        Object.assign(new Error('下载更新包超时（网络流中断或响应过慢）'), {
          code: 'ETIMEDOUT',
          timedOut: true,
        }),
      );
    }, Math.max(1, ms));
    timer.unref?.();
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolvePromise(val);
      },
      (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

export async function readBoundedBuffer(
  res,
  maxBytes = MAX_UPDATE_ARCHIVE_BYTES,
  { timeoutMs = 120_000, idleTimeoutMs = 20_000 } = {},
) {
  const declaredLen = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await cancelBodyBounded(res.body, CANCEL_BODY_TIMEOUT_MS);
    throw new Error(`更新包体积超出安全上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB）`);
  }

  const deadline = Date.now() + Math.max(100, timeoutMs);
  const effectiveIdleMs = Math.max(100, Math.min(idleTimeoutMs, timeoutMs));

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          await cancelBodyBounded(reader, CANCEL_BODY_TIMEOUT_MS);
          throw Object.assign(new Error('下载更新包超时（网络流中断或响应过慢）'), {
            code: 'ETIMEDOUT',
            timedOut: true,
          });
        }
        const stepTimeoutMs = Math.min(effectiveIdleMs, remainingMs);
        let timedOutStep = false;
        let readRes;
        try {
          readRes = await raceWithTimeout(reader.read(), stepTimeoutMs, () => {
            timedOutStep = true;
          });
        } catch (err) {
          if (timedOutStep) {
            await cancelBodyBounded(reader, CANCEL_BODY_TIMEOUT_MS);
          }
          throw err;
        }
        const { done, value } = readRes;
        if (done) break;
        if (!value) continue;
        const buf = Buffer.isBuffer(value)
          ? value
          : value instanceof Uint8Array
            ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            : Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          await cancelBodyBounded(reader, CANCEL_BODY_TIMEOUT_MS);
          throw new Error(`更新包体积超出安全上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB）`);
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks, total);
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // ignore
      }
    }
  }

  const remainingMs = deadline - Date.now();
  let buf;
  if (typeof res.arrayBuffer === 'function') {
    const ab = await raceWithTimeout(res.arrayBuffer(), Math.max(1, remainingMs), () => {
      void cancelBodyBounded(res.body, CANCEL_BODY_TIMEOUT_MS);
    });
    buf = Buffer.from(ab);
  } else if (typeof res.text === 'function') {
    const txt = await raceWithTimeout(res.text(), Math.max(1, remainingMs), () => {
      void cancelBodyBounded(res.body, CANCEL_BODY_TIMEOUT_MS);
    });
    buf = Buffer.from(String(txt ?? ''), 'utf8');
  } else {
    buf = Buffer.alloc(0);
  }
  if (buf.byteLength > maxBytes) {
    throw new Error(`更新包体积超出安全上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB）`);
  }
  return buf;
}

const MAX_UPDATE_META_BYTES = 2 * 1024 * 1024; // 2 MiB ceiling for GitHub Release JSON & checksum files

async function fetchSafeGithubBody(
  url,
  { headers = {}, timeoutMs = 20_000, fetchImpl = fetch, responseType = 'text', maxBytes = MAX_UPDATE_ARCHIVE_BYTES } = {},
) {
  let currentUrl = url;
  let reqHeaders = { ...(headers || {}) };
  const maxRetries = responseType === 'buffer' ? 1 : 2;
  const effectiveMaxBytes = responseType === 'buffer' ? maxBytes : Math.min(maxBytes, MAX_UPDATE_META_BYTES);
  const overallDeadline = Date.now() + Math.max(100, timeoutMs);
  for (let hop = 0; hop < 5; hop++) {
    if (!isAllowedGithubUrl(currentUrl)) {
      throw new Error(`Blocked untrusted download host: ${sanitizeUrlForError(currentUrl)}`);
    }
    const remainingHopMs = overallDeadline - Date.now();
    if (remainingHopMs <= 0) {
      throw Object.assign(new Error('下载更新包超时（网络流中断或响应过慢）'), {
        code: 'ETIMEDOUT',
        timedOut: true,
      });
    }
    const hopTimeoutMs = Math.min(timeoutMs, remainingHopMs);
    const hopCtrl = new AbortController();
    const hopDeadlineTimer = setTimeout(() => {
      hopCtrl.abort(new Error('下载更新包超时（网络流中断或响应过慢）'));
    }, remainingHopMs);
    hopDeadlineTimer.unref?.();
    let res;
    try {
      ({ response: res } = await fetchWithRetry(currentUrl, {
        fetchImpl,
        method: 'GET',
        headers: reqHeaders,
        redirect: 'manual',
        timeoutMs: hopTimeoutMs,
        signal: hopCtrl.signal,
        maxRetries,
        readBody: 'none',
      }));
    } catch (err) {
      if (hopCtrl.signal.aborted) {
        throw Object.assign(new Error('下载更新包超时（网络流中断或响应过慢）'), {
          code: 'ETIMEDOUT',
          timedOut: true,
        });
      }
      throw err;
    } finally {
      clearTimeout(hopDeadlineTimer);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      await cancelBodyBounded(res.body, CANCEL_BODY_TIMEOUT_MS);
      if (!loc) throw new Error('Redirect without Location header');
      const nextUrl = new URL(loc, currentUrl).toString();
      if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
        reqHeaders = stripCrossOriginAuthHeaders(reqHeaders);
      }
      currentUrl = nextUrl;
      continue;
    }
    if (!res.ok) {
      await cancelBodyBounded(res.body, CANCEL_BODY_TIMEOUT_MS);
      return { ok: false, status: res.status, data: null };
    }
    const remainingBodyMs = overallDeadline - Date.now();
    if (remainingBodyMs <= 0) {
      await cancelBodyBounded(res.body, CANCEL_BODY_TIMEOUT_MS);
      throw Object.assign(new Error('下载更新包超时（网络流中断或响应过慢）'), {
        code: 'ETIMEDOUT',
        timedOut: true,
      });
    }
    const buf = await readBoundedBuffer(res, effectiveMaxBytes, {
      timeoutMs: remainingBodyMs,
      idleTimeoutMs: Math.min(25_000, remainingBodyMs),
    });
    let parsed;
    if (responseType === 'buffer') {
      parsed = buf;
    } else if (responseType === 'json') {
      const text = buf.toString('utf8');
      parsed = text ? JSON.parse(text) : null;
    } else {
      parsed = buf.toString('utf8');
    }
    return { ok: true, status: res.status, data: parsed };
  }
  throw new Error('Too many redirects');
}

function normalizeUpdaterRelKey(rel) {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? rel.normalize('NFC').toLowerCase()
    : rel.normalize('NFC');
}

async function collectTreeRelPaths(rootDir, relBase = '', out = new Set()) {
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    out.add(normalizeUpdaterRelKey(rel));
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await collectTreeRelPaths(join(rootDir, entry.name), rel, out);
    }
  }
  return out;
}

export async function pruneExtraneousEntries(targetDir, allowedRelPaths, relBase = '') {
  const entries = await readdir(targetDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = join(targetDir, entry.name);
    if (!allowedRelPaths.has(normalizeUpdaterRelKey(rel))) {
      await rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await pruneExtraneousEntries(full, allowedRelPaths, rel);
    }
  }
}

async function reconcileDestinationType(destPath, expectedKind, { preserveSymlinkDir = false } = {}) {
  let st;
  try {
    st = await lstat(destPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (expectedKind === 'dir') {
    if (preserveSymlinkDir && st.isSymbolicLink()) {
      try {
        const targetSt = await stat(destPath);
        if (targetSt.isDirectory()) return;
      } catch {
        // Dangling symlink or non-directory target: fall through to replace
      }
    }
    if (!st.isDirectory()) {
      await rm(destPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  } else if (!st.isFile()) {
    await rm(destPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

export async function copyTreeWithRetry(srcDir, destDir, { allowSymlinks = false, _isRoot = true } = {}) {
  await reconcileDestinationType(destDir, 'dir', { preserveSymlinkDir: _isRoot });
  const entries = await readdir(srcDir, { withFileTypes: true });
  await mkdir(destDir, { recursive: true });
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      if (!allowSymlinks) {
        throw new Error(`Unexpected symlink (symbolic link) rejected: ${entry.name}`);
      }
      const rawTarget = await readlink(srcPath);
      try {
        await rm(dstPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (rmErr) {
        if (rmErr?.code !== 'ENOENT') throw rmErr;
      }
      if (process.platform === 'win32') {
        const targetIsDir = await stat(srcPath).then((s) => s.isDirectory(), () => false);
        if (targetIsDir) {
          const absTarget = isAbsolute(rawTarget) ? rawTarget : resolve(dirname(srcPath), rawTarget);
          try {
            await symlink(absTarget, dstPath, 'junction');
          } catch {
            await symlink(absTarget, dstPath, 'dir');
          }
        } else {
          try {
            await symlink(rawTarget, dstPath, 'file');
          } catch (symErr) {
            if (symErr?.code === 'EPERM' || symErr?.code === 'EACCES') {
              await cp(srcPath, dstPath, { force: true });
            } else {
              throw symErr;
            }
          }
        }
      } else {
        await symlink(rawTarget, dstPath);
      }
      continue;
    }
    if (entry.isDirectory()) {
      await reconcileDestinationType(dstPath, 'dir');
      await copyTreeWithRetry(srcPath, dstPath, { allowSymlinks, _isRoot: false });
    } else if (entry.isFile()) {
      await reconcileDestinationType(dstPath, 'file');
      let lastErr;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          await cp(srcPath, dstPath, { force: true });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') break;
          if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
            await chmod(dstPath, 0o666).catch(() => {});
          }
          await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
        }
      }
      if (lastErr) throw lastErr;
    }
  }
}

export async function checkGithubRelease({
  currentVersion,
  repo,
  assetName = 'model-scheduler-plugin.zip',
  checksumAssetName = 'SHA256SUMS.txt',
  channel = 'stable',
  fetchImpl = fetch,
  timeoutMs = 12_000,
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

  const effectiveChannel = channel === 'prerelease' ? 'prerelease' : 'stable';
  const apiUrl =
    effectiveChannel === 'prerelease'
      ? `https://api.github.com/repos/${parsedRepo}/releases?per_page=10`
      : `https://api.github.com/repos/${parsedRepo}/releases/latest`;
  try {
    const res = await fetchSafeGithubBody(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Model_Scheduler/${currentVersion}`,
      },
      timeoutMs: Math.max(100, Number(timeoutMs) || 12_000),
      fetchImpl,
      responseType: 'json',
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

    let release;
    if (effectiveChannel === 'prerelease') {
      const releases = Array.isArray(res.data) ? res.data : [];
      release = null;
      let highestVersion = null;
      for (const candidate of releases) {
        if (!candidate || typeof candidate !== 'object' || candidate.draft) continue;
        const candidateVersion = extractSemver(candidate.tag_name || candidate.name || '');
        if (!candidateVersion) continue;
        if (!release || compareSemver(candidateVersion, highestVersion) > 0) {
          release = candidate;
          highestVersion = candidateVersion;
        }
      }
      if (!release) {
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
    } else {
      release = res.data || {};
    }
    const latestVersion = extractSemver(release.tag_name || release.name || '');
    if (!latestVersion) {
      const tagLabel = release.tag_name || release.name || '';
      return {
        ok: false,
        status: 'unparseable_version',
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        repo: parsedRepo,
        tagName: tagLabel,
        releaseUrl: release.html_url || `https://github.com/${parsedRepo}/releases`,
        checkedAt: new Date().toISOString(),
        message: `Unable to parse SemVer version from GitHub release tag "${tagLabel}"`,
      };
    }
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
      message: err?.name === 'AbortError' || err?.timedOut ? '检查更新超时' : err?.message || String(err),
    };
  }
}

function dataDirOverlapMessage(pluginRoot, dataDir) {
  return `数据目录与插件安装目录重叠，已阻止本次更新以避免误删数据。数据目录=${dataDir}，插件目录=${pluginRoot}。请将数据目录配置在插件安装目录之外后重试。`;
}

export function resolveUpdaterLockPath(dataDir) {
  const dir = String(dataDir ?? '').trim();
  return dir ? join(dir, '.updater.lock') : '';
}

function parseUpdaterLockPid(rawToken) {
  const match = /^(\d+):(\d+):(\S+)$/u.exec(String(rawToken ?? '').trim());
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function isUpdaterPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    return true;
  }
}

function isPluginRootCurrentlyReadonlySync(pluginRoot) {
  if (process.platform === 'win32' || !pluginRoot || !existsSync(pluginRoot)) return false;
  try {
    accessSync(pluginRoot, fsConstants.W_OK);
    return false;
  } catch (err) {
    return err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS';
  }
}

export class PluginUpdater {
  constructor({ currentVersion, pluginRoot, store, cliManager, listPluginsImpl = null }) {
    this.currentVersion = currentVersion;
    this.pluginRoot = pluginRoot;
    this.store = store;
    this.cliManager = cliManager;
    this.listPluginsImpl = listPluginsImpl;
    this.updateLockPath = resolveUpdaterLockPath(this.store?.dataDir);
    this.installChannel = detectInstallChannelSync({ pluginRoot });
    this._channelResolved =
      this.installChannel.resolvedVia !== 'default' &&
      this.installChannel.resolvedVia !== 'readonly-root' &&
      this.installChannel.resolvedVia !== 'no-agy-cli';
    this._channelGeneration = 0;
    this._channelInFlight = null;
    this.lastCheck = null;
    this._activeJobPromise = null;
    this.job = {
      state: 'idle', // idle | running | succeeded | failed
      startedAt: null,
      finishedAt: null,
      restartRequired: false,
      targetVersion: null,
      log: '',
    };
  }

  async resolveInstallChannel({ force = false } = {}) {
    const canReuse =
      this._channelResolved &&
      this.installChannel?.resolvedVia !== 'readonly-root' &&
      !force;
    if (canReuse) return this.installChannel;
    if (this._channelInFlight && !force) return this._channelInFlight;
    if (force) this._channelGeneration++;
    const gen = this._channelGeneration;
    const flight = (async () => {
      try {
        const detected = await detectInstallChannel({
          pluginRoot: this.pluginRoot,
          cliManager: this.cliManager,
          listPluginsImpl: this.listPluginsImpl,
        });
        if (gen === this._channelGeneration) {
          this.installChannel = detected;
          // Only latch `_channelResolved` when channel detection actually succeeded
          // (env, path, or parsed `agy plugin list --json`); allow retry on transient failures or readonly roots.
          if (
            detected.resolvedVia !== 'default' &&
            detected.resolvedVia !== 'readonly-root' &&
            detected.resolvedVia !== 'no-agy-cli'
          ) {
            this._channelResolved = true;
          } else {
            this._channelResolved = false;
          }
        }
        return this.installChannel;
      } finally {
        if (this._channelInFlight === flight) {
          this._channelInFlight = null;
        }
      }
    })();
    this._channelInFlight = flight;
    return flight;
  }

  _dataDirOverlapsPluginRoot() {
    return Boolean(
      this.pluginRoot && this.store?.dataDir && pathsOverlap(this.pluginRoot, this.store.dataDir),
    );
  }

  async _acquireUpdateLock({ timeoutMs = 800, staleMs = 10_000 } = {}) {
    const dataDir = this.store?.dataDir;
    const lockPath = this.updateLockPath || resolveUpdaterLockPath(dataDir);
    if (!dataDir || !lockPath) {
      return async () => {};
    }
    await mkdir(dataDir, { recursive: true });
    const deadline = Date.now() + timeoutMs;
    const unlinkLockWithRetry = async (p) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await unlink(p);
          return;
        } catch (err) {
          if (err?.code === 'ENOENT') return;
          if ((err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') || attempt === 2) return;
          await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        }
      }
    };
    const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
    while (Date.now() < deadline) {
      try {
        const handle = await open(lockPath, 'wx', 0o600);
        let handleStat = null;
        let writeErr = null;
        try {
          await handle.writeFile(`${token}\n`, 'utf8');
          handleStat = await handle.stat();
        } catch (err) {
          writeErr = err;
        } finally {
          await handle.close().catch(() => {});
        }
        if (writeErr) {
          await unlink(lockPath).catch(() => {});
          throw writeErr;
        }
        const pathSt = await stat(lockPath).catch(() => null);
        if (!pathSt || (handleStat && pathSt.ino !== handleStat.ino)) {
          // Only unlink if the file on disk still contains our own token
          const curTok = await readFile(lockPath, 'utf8').catch(() => '');
          if (curTok.trim() === token) {
            await unlinkLockWithRetry(lockPath);
          }
          continue;
        }
        let stopped = false;
        let heartbeatInFlight = null;
        const heartbeatMs = Math.max(
          10,
          Math.min(1000, Math.floor(Math.max(1, staleMs) / 3)),
        );
        const renewHeartbeat = async () => {
          try {
            const [rawToken, st] = await Promise.all([
              readFile(lockPath, 'utf8'),
              stat(lockPath),
            ]);
            if (stopped || rawToken.trim() !== token || st.ino !== pathSt.ino) return;
            const now = new Date();
            await utimes(lockPath, now, now);
          } catch {
            // Best-effort heartbeat; release still verifies token/inode ownership.
          }
        };
        const heartbeatTimer = setInterval(() => {
          if (stopped || heartbeatInFlight) return;
          heartbeatInFlight = renewHeartbeat().finally(() => {
            heartbeatInFlight = null;
          });
        }, heartbeatMs);
        heartbeatTimer.unref?.();
        return async () => {
          stopped = true;
          clearInterval(heartbeatTimer);
          if (heartbeatInFlight) {
            await heartbeatInFlight.catch(() => {});
          }
          try {
            const [rawToken, st] = await Promise.all([
              readFile(lockPath, 'utf8'),
              stat(lockPath),
            ]);
            if (rawToken.trim() === token && st.ino === pathSt.ino) {
              await unlinkLockWithRetry(lockPath);
            }
          } catch {
            // Lock already released or replaced by another owner.
          }
        };
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          const [rawToken, st] = await Promise.all([
            readFile(lockPath, 'utf8'),
            stat(lockPath),
          ]);
          const snapshot = rawToken.trim();
          const ownerPid = parseUpdaterLockPid(snapshot);
          const ownerDead = ownerPid !== null && !isUpdaterPidAlive(ownerPid);
          const staleByAge = Date.now() - st.mtimeMs > staleMs;
          if (ownerDead || staleByAge) {
            const [rawToken2, st2] = await Promise.all([
              readFile(lockPath, 'utf8'),
              stat(lockPath),
            ]);
            if (
              rawToken2.trim() === snapshot &&
              st2.ino === st.ino &&
              st2.mtimeMs === st.mtimeMs
            ) {
              await unlinkLockWithRetry(lockPath);
              continue;
            }
          }
        } catch (inspectErr) {
          if (inspectErr?.code === 'ENOENT') continue;
        }
        await new Promise((r) => setTimeout(r, 12 + Math.floor(Math.random() * 12)));
      }
    }
    const err = new Error(`Another update is already running (update lock busy after ${timeoutMs}ms). Please try again later.`);
    err.code = 'ELOCKTIMEOUT';
    throw err;
  }

  getEffectiveRepo() {
    const u = this.store.config.updater || {};
    const raw = String(u.repo || '').trim() || u.defaultRepo || 'EncoTime/Model_Scheduler';
    return parseGithubRepo(raw) || raw;
  }

  getState() {
    const effectiveRepo = this.getEffectiveRepo();
    const effectiveChannel =
      this.store.config.updater?.channel === 'prerelease' ? 'prerelease' : 'stable';
    if (
      (this.lastCheck?.repo &&
        String(this.lastCheck.repo).toLowerCase() !== effectiveRepo.toLowerCase()) ||
      (this.lastCheck?.channel && this.lastCheck.channel !== effectiveChannel)
    ) {
      this.lastCheck = null;
    }
    return {
      currentVersion: this.currentVersion,
      effectiveRepo,
      installChannel: { ...this.installChannel },
      lastCheck: this.lastCheck,
      job: { ...this.job },
    };
  }

  async check() {
    const channel = await this.resolveInstallChannel();
    if (channel.mode === 'readonly') {
      this.lastCheck = {
        ok: false,
        status: 'readonly_root',
        currentVersion: this.currentVersion,
        latestVersion: null,
        hasUpdate: false,
        repo: this.getEffectiveRepo(),
        managedBy: channel.source,
        checkedAt: new Date().toISOString(),
        message: '插件安装目录当前为只读状态，无法执行自动更新，请检查目录权限或手动更新',
      };
      return this.getState();
    }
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
        message: `当前由官方 Antigravity Marketplace（${channel.source}）托管更新，请在 Plugins → Installed 中管理`,
      };
      return this.getState();
    }
    const u = this.store.config.updater || {};
    const effectiveChannel = u.channel === 'prerelease' ? 'prerelease' : 'stable';
    const checked = await checkGithubRelease({
      currentVersion: this.currentVersion,
      repo: this.getEffectiveRepo(),
      assetName: u.assetName || 'model-scheduler-plugin.zip',
      checksumAssetName: u.checksumAssetName || 'SHA256SUMS.txt',
      channel: effectiveChannel,
    });
    this.lastCheck = checked && typeof checked === 'object' ? { ...checked, channel: effectiveChannel } : checked;
    return this.getState();
  }

  startUpdate() {
    if (this.job.state === 'running') return this.getState();
    if (
      this.installChannel.mode === 'readonly' &&
      (this._channelResolved ||
        (this.installChannel.listChecked !== false && isPluginRootCurrentlyReadonlySync(this.pluginRoot)))
    ) {
      const now = new Date().toISOString();
      this.job = {
        state: 'failed',
        startedAt: now,
        finishedAt: now,
        restartRequired: false,
        targetVersion: null,
        log: '插件安装目录当前为只读状态，无法写入更新文件。请检查目录写入权限或手动重新安装。\n',
      };
      return this.getState();
    }
    if (this._channelResolved && this.installChannel.managed) {
      this.job = {
        state: 'succeeded',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        restartRequired: false,
        targetVersion: null,
        log: `当前插件由官方 Antigravity Marketplace（${this.installChannel.source}）托管，已跳过自动更新。请在 Antigravity 的 Plugins → Installed 中自动或手动更新。\n`,
      };
      return this.getState();
    }
    if (this._dataDirOverlapsPluginRoot()) {
      const now = new Date().toISOString();
      this.job = {
        state: 'failed',
        startedAt: now,
        finishedAt: now,
        restartRequired: false,
        targetVersion: null,
        log: `${dataDirOverlapMessage(this.pluginRoot, this.store.dataDir)}\n`,
      };
      return this.getState();
    }
    this.job = {
      state: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      restartRequired: false,
      targetVersion: null,
      log: '开始检查并拉取 GitHub 最新版本...\n',
    };

    const runPromise = this._runUpdateJob()
      .catch((err) => {
        this.job.state = 'failed';
        this.job.finishedAt = new Date().toISOString();
        this.job.log += `\n更新失败：${err?.message || String(err)}\n`;
      })
      .finally(() => {
        if (this._activeJobPromise === runPromise) {
          this._activeJobPromise = null;
        }
      });
    this._activeJobPromise = runPromise;

    return this.getState();
  }

  async waitForIdle(maxWaitMs = 2500) {
    const active = this._activeJobPromise;
    if (!active) return true;
    const limit = Number.isFinite(Number(maxWaitMs)) && Number(maxWaitMs) > 0 ? Number(maxWaitMs) : 2500;
    let timer = null;
    try {
      await Promise.race([
        active.catch(() => {}),
        new Promise((r) => {
          timer = setTimeout(r, limit);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return this._activeJobPromise === null;
  }

  async _runUpdateJob() {
    if (!this.installChannel.managed && this._dataDirOverlapsPluginRoot()) {
      const now = new Date().toISOString();
      this.job.state = 'failed';
      this.job.finishedAt = now;
      this.job.restartRequired = false;
      const msg = dataDirOverlapMessage(this.pluginRoot, this.store.dataDir);
      if (!this.job.log.includes(msg)) this.job.log += `${msg}\n`;
      return;
    }
    const channel = await this.resolveInstallChannel();
    if (channel.mode === 'readonly') {
      this.job.state = 'failed';
      this.job.finishedAt = new Date().toISOString();
      this.job.restartRequired = false;
      this.job.log += '插件安装目录当前为只读状态，无法写入更新文件。请检查目录写入权限或手动重新安装。\n';
      return;
    }
    if (channel.managed) {
      this.job.state = 'succeeded';
      this.job.finishedAt = new Date().toISOString();
      this.job.restartRequired = false;
      this.job.log += `当前插件由官方 Antigravity Marketplace（${channel.source}）托管，已跳过自动更新。请在 Plugins → Installed 中更新。\n`;
      return;
    }
    if (channel.listProbeFailed && !channel.managed) {
      this.job.state = 'failed';
      this.job.finishedAt = new Date().toISOString();
      this.job.restartRequired = false;
      this.job.log +=
        'Unable to verify install channel because `agy plugin list` did not respond. Please retry once Antigravity CLI is available.\n';
      return;
    }
    if (!(await isPluginRootWritable(this.pluginRoot))) {
      this.job.state = 'failed';
      this.job.finishedAt = new Date().toISOString();
      this.job.restartRequired = false;
      this.job.log += '插件安装目录当前为只读状态，无法写入更新文件。请检查目录写入权限或手动重新安装。\n';
      return;
    }
    let releaseUpdateLock;
    try {
      releaseUpdateLock = await this._acquireUpdateLock();
    } catch (lockErr) {
      const now = new Date().toISOString();
      this.job.state = 'failed';
      this.job.finishedAt = now;
      this.job.restartRequired = false;
      this.job.log += `${lockErr?.message || 'Another update is already running (update lock busy). Please try again later.'}\n`;
      return;
    }
    try {
    const u = this.store.config.updater || {};
    const repo = this.getEffectiveRepo();
    const assetName = u.assetName || 'model-scheduler-plugin.zip';
    const effectiveChannel = u.channel === 'prerelease' ? 'prerelease' : 'stable';
    const check = await checkGithubRelease({
      currentVersion: this.currentVersion,
      repo,
      assetName,
      checksumAssetName: u.checksumAssetName || 'SHA256SUMS.txt',
      channel: effectiveChannel,
    });
    this.lastCheck =
      check && typeof check === 'object' ? { ...check, channel: effectiveChannel } : check;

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
      let preserveTempDir = false;
      try {
        this.job.log += `发现新版本 v${check.latestVersion}，正在下载 ${assetName}...\n`;
        this.job.targetVersion = check.latestVersion || null;
        const sumRes = await fetchSafeGithubBody(check.checksumUrl, {
          headers: { 'User-Agent': `Model_Scheduler/${this.currentVersion}` },
          timeoutMs: 15_000,
          responseType: 'text',
        });
        if (!sumRes.ok) throw new Error(`下载校验文件失败 (HTTP ${sumRes.status})`);
        const expected = parseChecksumForAsset(sumRes.data, assetName);
        if (!expected) {
          throw new Error('SHA-256 校验未通过，已中止更新以保护本机安全');
        }

        const zipRes = await fetchSafeGithubBody(check.assetUrl, {
          headers: { 'User-Agent': `Model_Scheduler/${this.currentVersion}` },
          timeoutMs: 120_000,
          responseType: 'buffer',
          maxBytes: MAX_UPDATE_ARCHIVE_BYTES,
        });
        if (!zipRes.ok) throw new Error(`下载更新包失败 (HTTP ${zipRes.status})`);
        const zipBuf = zipRes.data;

        this.job.log += '正在强制校验 SHA-256 完整性...\n';
        if (!verifySha256(zipBuf, expected)) {
          throw new Error('SHA-256 校验未通过，已中止更新以保护本机安全');
        }
        this.job.log += 'SHA-256 校验通过。\n';

        const extractDir = join(tempDir, 'extracted');
        this.job.log += '正在解压并校验更新包完整性...\n';
        await extractZipBuffer(zipBuf, extractDir);

        // Validate mandatory bundle files before overwriting live plugin dir (must be regular files, never dirs/symlinks)
        const required = ['plugin.json', join('server', 'index.mjs'), join('ui', 'app.html')];
        for (const rel of required) {
          const full = join(extractDir, rel);
          const st = await lstat(full).catch(() => null);
          if (!st || !st.isFile()) {
            throw new Error(`更新包结构不完整或类型异常，缺少合法文件 ${rel}`);
          }
        }
        const newManifest = JSON.parse(await readFile(join(extractDir, 'plugin.json'), 'utf8'));
        if (!newManifest || typeof newManifest !== 'object' || Array.isArray(newManifest)) {
          throw new Error('更新包结构不完整，缺少 plugin.json');
        }
        if (newManifest.name !== 'model-scheduler') {
          throw new Error(`插件标识不匹配：${newManifest.name}`);
        }
        const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
        const rawManifestVer = typeof newManifest.version === 'string' ? newManifest.version.trim() : '';
        const manifestVersion = STRICT_SEMVER_RE.test(rawManifestVer) ? rawManifestVer.split('+')[0] : null;
        const expectedVersion = extractSemver(check.latestVersion || check.tagName || '');
        if (!manifestVersion || (expectedVersion && manifestVersion !== expectedVersion)) {
          throw new Error(
            `更新包版本不匹配：期望 v${expectedVersion || check.latestVersion}，实际 v${rawManifestVer || 'unknown'}`,
          );
        }

        // Defense-in-depth: re-validate roots right before any backup/copy/prune mutation
        if (this.installChannel?.listProbeFailed && !this.installChannel?.managed) {
          throw new Error(
            'Unable to verify install channel because `agy plugin list` did not respond. Please retry once Antigravity CLI is available.',
          );
        }
        if (this._dataDirOverlapsPluginRoot()) {
          throw new Error(dataDirOverlapMessage(this.pluginRoot, this.store.dataDir));
        }

        // Snapshot current plugin root before overwriting; abort immediately if backup fails
        const backupDir = join(tempDir, 'rollback');
        let backupRelPaths = null;
        if (existsSync(this.pluginRoot)) {
          try {
            await copyTreeWithRetry(this.pluginRoot, backupDir, { allowSymlinks: true });
            backupRelPaths = await collectTreeRelPaths(backupDir);
          } catch (backupErr) {
            throw new Error(`备份当前插件目录失败，已中止更新：${backupErr?.message || String(backupErr)}`);
          }
        }

        this.job.log += '正在原地同步插件文件（保留全部本地配置与 Key）...\n';
        const extractedRelPaths = await collectTreeRelPaths(extractDir);
        try {
          await copyTreeWithRetry(extractDir, this.pluginRoot, { allowSymlinks: false });
          await pruneExtraneousEntries(this.pluginRoot, extractedRelPaths);
        } catch (copyErr) {
          if (existsSync(backupDir)) {
            try {
              await copyTreeWithRetry(backupDir, this.pluginRoot, { allowSymlinks: true });
              if (backupRelPaths) {
                await pruneExtraneousEntries(this.pluginRoot, backupRelPaths);
              }
            } catch (rollbackErr) {
              preserveTempDir = true;
              throw new Error(
                `更新失败且回滚失败（已保留备份目录：${backupDir}）：${copyErr?.message || copyErr} | 回滚错误：${rollbackErr?.message || rollbackErr}`,
              );
            }
          }
          throw copyErr;
        }

        // Immediately re-sync user custom triggers into the newly copied SKILL.md
        if (this.store?.config) {
          try {
            const syncRes = await syncSkillTriggers(this.pluginRoot, this.store.config.triggers, {
              triggerMode: this.store.config.triggerMode,
              yieldToOrchestrator: resolveOrchestratorYieldForMode(
                this.store.config,
                this.store.config.triggerMode,
              ),
            });
            if (!syncRes?.synced) {
              const detail = redactSecrets(syncRes?.reason || 'SKILL.md not found', this.store?.getAllSecretValues?.() || []);
              this.job.log += `提示：更新后同步自定义触发词失败（${detail}），请在“触发词”页重新保存一次。\n`;
            }
          } catch (syncErr) {
            const detail = redactSecrets(syncErr?.message || String(syncErr), this.store?.getAllSecretValues?.() || []);
            this.job.log += `提示：更新后同步自定义触发词失败（${detail}），请在“触发词”页重新保存一次。\n`;
          }
        }

        this.job.state = 'succeeded';
        this.job.finishedAt = new Date().toISOString();
        this.job.restartRequired = true;
        this.job.targetVersion = check.latestVersion || this.job.targetVersion || null;
        this.job.log += `已成功更新至 v${check.latestVersion}！请关闭并重新打开控制台面板以加载最新界面；若服务端有变更，请在插件页关闭再重新开启一次插件。\n`;
        return;
      } finally {
        if (!preserveTempDir) {
          await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
        }
      }
    }

    if (check.assetUrl && !check.checksumUrl) {
      throw new Error(
        `GitHub Release (${check.tagName || check.latestVersion}) 缺少 SHA256SUMS.txt 校验文件，出于安全策略已中止自动更新。请前往 ${check.releaseUrl} 手动核对后安装。`,
      );
    }

    throw new Error(
      `GitHub Release (${check.tagName || check.latestVersion}) 未附带预构建包 ${assetName}，无法自动更新。请前往 ${check.releaseUrl} 手动下载安装。`,
    );
    } finally {
      if (releaseUpdateLock) {
        await releaseUpdateLock();
      }
    }
  }
}
