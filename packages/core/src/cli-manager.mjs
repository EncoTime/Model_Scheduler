/**
 * Unified Official CLI Manager for Model_Scheduler:
 * Manages detection, version checks, custom path validation, and isolated background
 * one-click install/upgrade for: agy, codex, claude, opencode, dsh.
 */

import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { lstat, mkdtemp, readlink, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix as posixPath, resolve, win32 as win32Path } from 'node:path';

import { fetchWithRetry, isRetryableHttpStatus } from './net-retry.mjs';
import { getPackyGroupCompliance, isUnifiedPackyProvider, resolvePackyGroupWireApi } from './packycode.mjs';
import { getEffectiveBaseUrl } from './store-helpers.mjs';
import { containsSecretFragment, redactSecrets } from './redactor.mjs';
import {
  ensureEssentialPlatformEnv,
  normalizePathForCompare,
  realpathNativeSync,
  resolveSafeHomedir,
  runChildProcess,
  STRIPPED_THIRD_PARTY_ENV_KEYS,
} from './runners/base.mjs';

const DETECT_TTL_MS = 5 * 60_000;
const DETECT_MISSING_TTL_MS = 30_000;
const MAX_DETECT_RETRIES = 3;

export const CLI_SPECS = Object.freeze({
  agy: {
    id: 'agy',
    name: 'Antigravity CLI',
    npmPackage: null,
    installMethod: 'official-script',
    homebrew: { type: 'cask', name: 'antigravity-cli' },
    installHintWin: 'irm https://antigravity.google/cli/install.ps1 | iex',
    installHintUnix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    githubReleaseRepo: 'google-antigravity/antigravity-cli',
    releaseFeedUrl: 'https://antigravity.google/api/releases.json',
    versionArgs: ['--version'],
  },
  colab: {
    id: 'colab',
    name: 'Google Colab CLI',
    optional: true,
    npmPackage: null,
    pypiPackage: 'google-colab-cli',
    installMethod: 'pypi',
    homebrew: { type: 'formula', name: 'google-colab-cli' },
    installHintUnix: 'uv tool install google-colab-cli',
    installHintWin: 'uv tool install google-colab-cli',
    versionArgs: ['version'],
  },
  codex: {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    npmPackage: '@openai/codex',
    npmBinRel: ['node_modules', '@openai', 'codex', 'bin', 'codex.js'],
    installMethod: 'npm',
    homebrew: { type: 'cask', name: 'codex' },
    installArgs: ['install', '-g', '@openai/codex@latest', '--include=optional', '--ignore-scripts'],
    versionArgs: ['--version'],
  },
  claude: {
    id: 'claude',
    name: 'Claude Code CLI',
    npmPackage: '@anthropic-ai/claude-code',
    npmBinRel: ['node_modules', '@anthropic-ai', 'claude-code', 'cli.js'],
    installMethod: 'npm',
    homebrew: { type: 'cask', name: 'claude-code' },
    installArgs: ['install', '-g', '@anthropic-ai/claude-code@latest'],
    npmAllowScripts: ['@anthropic-ai/claude-code'],
    versionArgs: ['--version'],
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode CLI',
    npmPackage: '@opencode/cli',
    npmBinRel: ['node_modules', '@opencode', 'cli', 'bin', 'opencode.js'],
    installMethod: 'npm',
    homebrew: { type: 'formula', name: 'opencode' },
    installArgs: ['install', '-g', '@opencode/cli@latest'],
    npmAllowScripts: ['@opencode/cli'],
    versionArgs: ['--version'],
  },
  dsh: {
    id: 'dsh',
    name: 'DeepSeek Harness CLI',
    npmPackage: '@deepseek-ai/dsh',
    npmBinRel: ['node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'],
    installMethod: 'npm',
    homebrew: {
      type: 'cask',
      name: 'deepseek-harness',
      appRelBin: ['DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin'],
    },
    installArgs: ['install', '-g', '@deepseek-ai/dsh@latest'],
    versionArgs: ['--version'],
  },
  pi: {
    id: 'pi',
    name: 'Pi CLI',
    npmPackage: '@earendil-works/pi-coding-agent',
    npmBinRel: ['node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'],
    installMethod: 'npm',
    installArgs: ['install', '-g', '@earendil-works/pi-coding-agent@latest', '--ignore-scripts'],
    versionArgs: ['--version'],
  },
});

// Strictly allow local drive-letter absolute paths on Windows; reject UNC (`\\host\share`) and device (`\\.\`, `\\?\`) paths.
const WIN_CLI_ABS_RE = /^[a-zA-Z]:[\\/]/u;

export function isHostAbsoluteCliPath(trimmed, platform = process.platform) {
  if (platform === 'win32') return WIN_CLI_ABS_RE.test(trimmed);
  return trimmed.startsWith('/') && !trimmed.startsWith('//');
}

export function validateConfiguredCliPath(rawPath, platform = process.platform, { allowAnyOs = false } = {}) {
  if (typeof rawPath !== 'string') return { ok: false, path: '', error: 'Path must be a string.' };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: true, path: '' };
  if (trimmed.length > 4096) return { ok: false, path: '', error: 'Path is too long.' };
  if (/[\x00-\x1f\x7f]/u.test(trimmed) || containsSecretFragment(trimmed) || /\bbearer\s/iu.test(trimmed)) {
    return { ok: false, path: '', error: 'Path contains forbidden characters or credentials.' };
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
    return {
      ok: false,
      path: '',
      error:
        platform === 'win32'
          ? 'Windows path must start with a drive letter (e.g. <Drive>:\\path\\to\\cli).'
          : 'Path must be a local absolute path (UNC/network paths are not allowed).',
    };
  }
  if (allowAnyOs) {
    if (!(trimmed.startsWith('/') && !trimmed.startsWith('//')) && !WIN_CLI_ABS_RE.test(trimmed)) {
      return { ok: false, path: '', error: 'Path must be an absolute path.' };
    }
    if (WIN_CLI_ABS_RE.test(trimmed)) {
      const rest = trimmed.slice(2);
      if (rest.includes(':') || rest.split(/[\\/]/u).some((seg) => seg && /[.\s]$/u.test(seg))) {
        return { ok: false, path: '', error: 'Windows path contains invalid trailing dot/space or alternate data stream.' };
      }
    }
    return { ok: true, path: trimmed };
  }
  if (!isHostAbsoluteCliPath(trimmed, platform)) {
    return {
      ok: false,
      path: '',
      error:
        platform === 'win32'
          ? 'Windows path must start with a drive letter (e.g. <Drive>:\\path\\to\\cli).'
          : 'Path must be an absolute path.',
    };
  }
  if (platform === 'win32') {
    const rest = trimmed.slice(2);
    if (rest.includes(':') || rest.split(/[\\/]/u).some((seg) => seg && /[.\s]$/u.test(seg))) {
      return { ok: false, path: '', error: 'Windows path contains invalid trailing dot/space or alternate data stream.' };
    }
  }
  return { ok: true, path: trimmed };
}

export function extractSemver(text) {
  const src = String(text ?? '');
  const re =
    /(?:^|[^0-9A-Za-z.])v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?![0-9A-Za-z_+-]|\.[0-9A-Za-z.])/giu;
  let m;
  while ((m = re.exec(src)) !== null) {
    // Reject malformed SemVer build metadata trailing dot like `1.2.3+build.` while keeping `1.2.3-beta.` contract
    const after = src.slice(m.index + m[0].length);
    if (after.startsWith('.') && m[0].includes('+')) continue;
    return m[1];
  }
  return null;
}

export function compareSemver(a, b) {
  if (!a || !b) return 0;
  const splitVer = (v) => {
    const clean = String(v).trim().replace(/^v/iu, '').split('+')[0];
    const dash = clean.indexOf('-');
    const coreStr = dash === -1 ? clean : clean.slice(0, dash);
    const preStr = dash === -1 ? '' : clean.slice(dash + 1);
    const core = coreStr.split('.').map((n) => (/^\d+$/u.test(n) ? BigInt(n) : 0n));
    const pre = preStr ? preStr.split('.') : [];
    return { core, pre };
  };
  const va = splitVer(a);
  const vb = splitVer(b);
  for (let i = 0; i < 3; i++) {
    const na = va.core[i] ?? 0n;
    const nb = vb.core[i] ?? 0n;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  // SemVer 2.0.0: release (no pre-release) has higher precedence than pre-release
  if (va.pre.length === 0 && vb.pre.length === 0) return 0;
  if (va.pre.length === 0) return 1;
  if (vb.pre.length === 0) return -1;
  const maxLen = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < maxLen; i++) {
    const ia = va.pre[i];
    const ib = vb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const aNum = /^\d+$/u.test(ia);
    const bNum = /^\d+$/u.test(ib);
    if (aNum && bNum) {
      const ba = BigInt(ia);
      const bb = BigInt(ib);
      if (ba !== bb) return ba > bb ? 1 : -1;
      continue;
    }
    if (aNum) return -1;
    if (bNum) return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

export function checkDshNodeVersionWarning(nodeVersion = process.versions.node) {
  const ver = extractSemver(nodeVersion);
  if (
    ver &&
    (compareSemver(ver, '22.19.0') < 0 ||
      (compareSemver(ver, '23.0.0') >= 0 && compareSemver(ver, '24.0.0') < 0))
  ) {
    return `Note: @deepseek-ai/dsh requires Node.js >= 22.19.0 (or >= 24.0.0); current runtime is v${ver}.`;
  }
  return null;
}

export function getEnvValue(env = process.env, name = '', platform = process.platform) {
  if (!env || typeof env !== 'object' || !name) return '';
  if (platform !== 'win32') return env[name] || '';
  if (Object.hasOwn(env, name) && env[name]) return env[name];
  const lower = name.toLowerCase();
  const hit = Object.keys(env).find((k) => k.toLowerCase() === lower && env[k]);
  return hit ? env[hit] || '' : '';
}

function getPathDirs(env = process.env, platform = process.platform) {
  const raw = getEnvValue(env, 'PATH', platform);
  const parts =
    platform === 'win32'
      ? raw.split(';')
      : process.platform === 'win32'
        ? raw.split(/:(?!\\)/u)
        : raw.split(':');
  return parts
    .map((p) => p.trim().replace(/^"|"$/gu, ''))
    .filter(Boolean);
}

/**
 * Detect placeholder binaries left behind when npm 12+ (`allowScripts`) or `ignore-scripts`
 * skips a CLI package's `postinstall` script (e.g. `@opencode/cli/bin/opencode.exe` is a 229-byte
 * shell text stub, causing Windows `spawn UNKNOWN` / POSIX exit 1).
 */
export function isNativePostinstallStub(filePath, platform = process.platform) {
  if (!filePath) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > 4096) return false;
    if (st.size === 0) return true;
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, 4096));
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead <= 0) return false;
      const slice = buf.subarray(0, bytesRead);
      const text = slice.toString('utf8');
      if (/postinstall(?:\s+script)?\s+was\s+not\s+run|reinstall\s+with\s+scripts\s+enabled/iu.test(text)) {
        return true;
      }
      // On Windows, any small non-PE `.exe` (missing DOS MZ signature) cannot be executed via CreateProcess
      if (platform === 'win32' && /\.exe$/iu.test(filePath) && !(slice[0] === 0x4d && slice[1] === 0x5a)) {
        return true;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  return false;
}

function isAlpineLinux(platform) {
  return platform === 'linux' && process.platform === 'linux' && existsSync('/etc/alpine-release');
}

function collectOpencodePkgRoots(filePath, realPath, platform) {
  const roots = [];
  const add = (p) => {
    if (p && !roots.includes(p)) roots.push(p);
  };
  for (const p of [realPath, filePath]) {
    if (!p) continue;
    const norm = p.replace(/\\/gu, '/');
    if (/\/@opencode\/cli\/bin\/[^/]+$/iu.test(norm)) {
      add(resolve(dirname(p), '..'));
    }
  }
  const dir = dirname(filePath);
  if (platform === 'win32') {
    add(join(dir, 'node_modules', '@opencode', 'cli'));
  } else {
    add(resolve(dir, '..', 'lib', 'node_modules', '@opencode', 'cli'));
    add(join(dir, 'node_modules', '@opencode', 'cli'));
  }
  return roots;
}

function collectClaudePkgRoots(filePath, realPath, platform) {
  const roots = [];
  const add = (p) => {
    if (p && !roots.includes(p)) roots.push(p);
  };
  for (const p of [realPath, filePath]) {
    if (!p) continue;
    const norm = p.replace(/\\/gu, '/');
    if (/\/@anthropic-ai\/claude-code\/bin\/[^/]+$/iu.test(norm)) {
      add(resolve(dirname(p), '..'));
    }
  }
  const dir = dirname(filePath);
  if (platform === 'win32') {
    add(join(dir, 'node_modules', '@anthropic-ai', 'claude-code'));
  } else {
    add(resolve(dir, '..', 'lib', 'node_modules', '@anthropic-ai', 'claude-code'));
    add(join(dir, 'node_modules', '@anthropic-ai', 'claude-code'));
  }
  return roots;
}

function resolveOpencodeNativeBinary(filePath, realPath, platform, arch = process.arch) {
  const normArch = arch === 'arm64' ? 'arm64' : 'x64';
  const pkgRoots = collectOpencodePkgRoots(filePath, realPath, platform);
  const binName = platform === 'win32' ? 'opencode.exe' : 'opencode';

  let pkgNames;
  if (platform === 'win32') {
    pkgNames =
      normArch === 'arm64'
        ? ['cli-windows-arm64', 'cli-windows-x64-baseline', 'cli-windows-x64']
        : ['cli-windows-x64', 'cli-windows-x64-baseline'];
  } else if (platform === 'darwin') {
    pkgNames = normArch === 'arm64' ? ['cli-darwin-arm64'] : ['cli-darwin-x64', 'cli-darwin-x64-baseline'];
  } else {
    const musl = isAlpineLinux(platform);
    if (normArch === 'arm64') {
      pkgNames = musl
        ? ['cli-linux-arm64-musl', 'cli-linux-arm64']
        : ['cli-linux-arm64', 'cli-linux-arm64-musl'];
    } else {
      pkgNames = musl
        ? ['cli-linux-x64-musl', 'cli-linux-x64-baseline-musl', 'cli-linux-x64', 'cli-linux-x64-baseline']
        : ['cli-linux-x64', 'cli-linux-x64-baseline', 'cli-linux-x64-musl', 'cli-linux-x64-baseline-musl'];
    }
  }

  const checkValid = (c) =>
    (platform === 'win32' ? isRegularFile(c) : isExecutableFile(c, platform)) &&
    !isNativePostinstallStub(c, platform);

  for (const pkgRoot of pkgRoots) {
    // 1. Installed postinstall target (`bin/opencode.exe`) when it is a real binary
    const postinstallTarget = join(pkgRoot, 'bin', 'opencode.exe');
    if (checkValid(postinstallTarget)) return postinstallTarget;

    // 2. Platform optionalDependency packages (nested inside `@opencode/cli/node_modules` or hoisted sibling)
    for (const pkgName of pkgNames) {
      const nested = join(pkgRoot, 'node_modules', '@opencode', pkgName, 'bin', binName);
      if (checkValid(nested)) return nested;
      const hoisted = join(pkgRoot, '..', pkgName, 'bin', binName);
      if (checkValid(hoisted)) return hoisted;
    }
  }
  return null;
}

function resolveClaudeNativeBinary(filePath, realPath, platform, arch = process.arch) {
  const normArch = arch === 'arm64' ? 'arm64' : 'x64';
  const pkgRoots = collectClaudePkgRoots(filePath, realPath, platform);
  const binName = platform === 'win32' ? 'claude.exe' : 'claude';

  let pkgNames;
  if (platform === 'win32') {
    pkgNames = normArch === 'arm64' ? ['claude-code-win32-arm64', 'claude-code-win32-x64'] : ['claude-code-win32-x64'];
  } else if (platform === 'darwin') {
    pkgNames = normArch === 'arm64' ? ['claude-code-darwin-arm64'] : ['claude-code-darwin-x64'];
  } else {
    const musl = isAlpineLinux(platform);
    pkgNames = musl
      ? [`claude-code-linux-${normArch}-musl`, `claude-code-linux-${normArch}`]
      : [`claude-code-linux-${normArch}`, `claude-code-linux-${normArch}-musl`];
  }

  const checkValid = (c) =>
    (platform === 'win32' ? isRegularFile(c) : isExecutableFile(c, platform)) &&
    !isNativePostinstallStub(c, platform);

  for (const pkgRoot of pkgRoots) {
    const postinstallTarget = join(pkgRoot, 'bin', 'claude.exe');
    if (checkValid(postinstallTarget)) return postinstallTarget;

    for (const pkgName of pkgNames) {
      const nested = join(pkgRoot, 'node_modules', '@anthropic-ai', pkgName, binName);
      if (checkValid(nested)) return nested;
      const hoisted = join(pkgRoot, '..', pkgName, binName);
      if (checkValid(hoisted)) return hoisted;
    }

    for (const jsRel of ['cli-wrapper.cjs', 'cli.js']) {
      const jsCandidate = join(pkgRoot, jsRel);
      if (isRegularFile(jsCandidate)) return jsCandidate;
    }
  }
  return null;
}

function resolveWindowsShimToJs(filePath, spec, platform = process.platform, arch = process.arch) {
  let realPath = filePath;
  try {
    if (existsSync(filePath)) realPath = realpathSync(filePath);
  } catch {
    // keep original path
  }

  if (platform !== 'win32') {
    // On macOS / Linux, keep valid native/Homebrew/npm binaries untouched; only unwrap when
    // npm 12+ or ignore-scripts left behind an un-postinstalled placeholder stub.
    if (spec?.id === 'opencode' && isNativePostinstallStub(realPath, platform)) {
      return resolveOpencodeNativeBinary(filePath, realPath, platform, arch) || filePath;
    }
    if (spec?.id === 'claude' && isNativePostinstallStub(realPath, platform)) {
      return resolveClaudeNativeBinary(filePath, realPath, platform, arch) || filePath;
    }
    return filePath;
  }

  if (!/\.(?:cmd|bat|exe)$/iu.test(filePath)) return filePath;
  const dir = dirname(filePath);
  if (spec?.id === 'opencode' && (/\.(?:cmd|bat)$/iu.test(filePath) || isNativePostinstallStub(realPath, platform))) {
    const hit = resolveOpencodeNativeBinary(filePath, realPath, platform, arch);
    if (hit) return hit;
  }
  if (spec?.id === 'claude' && (/\.(?:cmd|bat)$/iu.test(filePath) || isNativePostinstallStub(realPath, platform))) {
    const hit = resolveClaudeNativeBinary(filePath, realPath, platform, arch);
    if (hit) return hit;
  }
  if (/\.(?:cmd|bat)$/iu.test(filePath) && spec?.npmBinRel) {
    const candidate = join(dir, ...spec.npmBinRel);
    if (isRegularFile(candidate)) return candidate;
  }
  return filePath;
}

function isRegularFile(filePath) {
  if (!filePath) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath, platform = process.platform) {
  if (!isRegularFile(filePath)) return false;
  if (platform !== 'win32' && process.platform !== 'win32') {
    try {
      accessSync(filePath, fsConstants.X_OK);
    } catch {
      return false;
    }
  }
  return true;
}

function normalizeDirForCompare(dir, platform = process.platform) {
  const cleaned = String(dir ?? '').trim().replace(/^"|"$/gu, '');
  if (!cleaned) return '';
  if (platform === 'win32') {
    return cleaned.replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase();
  }
  return cleaned.length > 1 ? cleaned.replace(/\/+$/u, '') : cleaned;
}

export function isExecutableInPath(filePath, env = process.env, platform = process.platform) {
  if (!filePath) return false;
  const rawDir = platform === 'win32' ? win32Path.dirname(filePath) : posixPath.dirname(filePath);
  const targetDir = normalizeDirForCompare(rawDir, platform);
  if (!targetDir) return false;
  return getPathDirs(env, platform).some((dir) => normalizeDirForCompare(dir, platform) === targetDir);
}

function collectWindowsPythonScriptDirs(env = process.env, home = resolveSafeHomedir()) {
  const dirs = [];
  const add = (p) => {
    if (p && !dirs.includes(p)) dirs.push(p);
  };
  const localAppData = getEnvValue(env, 'LOCALAPPDATA', 'win32') || join(home, 'AppData', 'Local');
  const appData = getEnvValue(env, 'APPDATA', 'win32') || join(home, 'AppData', 'Roaming');
  const programFiles = getEnvValue(env, 'ProgramFiles', 'win32');
  const programFilesX86 = getEnvValue(env, 'ProgramFiles(x86)', 'win32');

  const scanVersionedSubdirs = (baseDir, prefixRe) => {
    if (!baseDir || !existsSync(baseDir)) return;
    try {
      const entries = readdirSync(baseDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && prefixRe.test(e.name))
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const name of entries) {
        add(join(baseDir, name, 'Scripts'));
      }
    } catch {
      // ignore unreadable directories
    }
  };

  scanVersionedSubdirs(join(localAppData, 'Programs', 'Python'), /^Python\d/iu);
  scanVersionedSubdirs(join(appData, 'Python'), /^Python\d/iu);
  scanVersionedSubdirs(join(localAppData, 'Python'), /^(?:pythoncore-|Python\d)/iu);
  add(join(localAppData, 'Python', 'bin'));
  if (programFiles) scanVersionedSubdirs(programFiles, /^Python\d/iu);
  if (programFilesX86) scanVersionedSubdirs(programFilesX86, /^Python\d/iu);
  return dirs;
}

function dedupeKey(dir, platform = process.platform) {
  return platform === 'win32' ? dir.toLowerCase() : dir;
}

function resolveCanonicalPathEnvKey(env, platform) {
  if (platform !== 'win32') return 'PATH';
  const matches = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
  if (matches.length === 0) return 'Path';
  const nonEmpty = matches.find((k) => String(env[k] ?? '').trim().length > 0);
  const chosen = nonEmpty || matches[0];
  for (const k of matches) {
    if (k !== chosen) delete env[k];
  }
  return chosen;
}

function normalizePathListEntry(p, platform) {
  const cleaned = String(p ?? '').trim().replace(/^"(.*)"$/u, '$1').trim();
  if (platform === 'win32') {
    return cleaned.replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase();
  }
  return cleaned.replace(/\/+$/u, '');
}

function prependPathDir(env, dir, platform = process.platform, { forceFront = false } = {}) {
  if (!dir) return;
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey = resolveCanonicalPathEnvKey(env, platform);
  const current = env[pathKey] || '';
  const parts = current.split(sep).filter(Boolean);
  const targetNorm = normalizePathListEntry(dir, platform);
  const matches = (p) => normalizePathListEntry(p, platform) === targetNorm;
  if (forceFront) {
    env[pathKey] = [dir, ...parts.filter((p) => !matches(p))].join(sep);
    return;
  }
  if (!parts.some(matches)) {
    env[pathKey] = [dir, ...parts].join(sep);
  }
}

function appendPathDir(env, dir, platform = process.platform) {
  if (!dir) return;
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey = resolveCanonicalPathEnvKey(env, platform);
  const current = env[pathKey] || '';
  const parts = current.split(sep).filter(Boolean);
  const targetNorm = normalizePathListEntry(dir, platform);
  const exists = parts.some((p) => normalizePathListEntry(p, platform) === targetNorm);
  if (!exists) {
    env[pathKey] = [...parts, dir].join(sep);
  }
}

const VM_BINS_CACHE_TTL_MS = 30_000;
const cachedDefaultVmBins = { checkedAtMs: 0, value: null };

/**
 * Discover Node.js `bin` directories managed by `nvm` or `fnm` even when a GUI desktop launcher
 * starts Antigravity without sourcing `~/.zshrc` / `~/.bashrc` and falls back to a bundled Node runtime.
 */
export function collectVersionManagerNodeBins({ env = process.env, home = resolveSafeHomedir(), platform = process.platform } = {}) {
  const isDefaultCall = env === process.env && home === resolveSafeHomedir() && platform === process.platform;
  if (isDefaultCall && cachedDefaultVmBins.value && Date.now() - cachedDefaultVmBins.checkedAtMs < VM_BINS_CACHE_TTL_MS) {
    return [...cachedDefaultVmBins.value];
  }
  const bins = [];
  const nvmBin = getEnvValue(env, 'NVM_BIN', platform);
  if (nvmBin) bins.push(nvmBin);

  const fnmMultishell = getEnvValue(env, 'FNM_MULTISHELLS', platform) || getEnvValue(env, 'FNM_MULTISHELL_PATH', platform);
  if (fnmMultishell) {
    bins.push(platform === 'win32' ? fnmMultishell : join(fnmMultishell, 'bin'));
    bins.push(fnmMultishell);
  }

  const listSortedVersionDirs = (parentDir, subTail = ['bin']) => {
    try {
      if (!parentDir || !existsSync(parentDir)) return [];
      const entries = readdirSync(parentDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() || d.isSymbolicLink())
        .map((d) => d.name)
        .filter((name) => Boolean(extractSemver(name)));
      entries.sort((a, b) => compareSemver(extractSemver(b) || '0.0.0', extractSemver(a) || '0.0.0'));
      const found = [];
      for (const ver of entries.slice(0, 4)) {
        const candidate = join(parentDir, ver, ...subTail);
        if (existsSync(candidate)) found.push(candidate);
      }
      return found;
    } catch {
      return [];
    }
  };

  if (platform === 'win32') {
    const appData = getEnvValue(env, 'APPDATA', platform) || join(home, 'AppData', 'Roaming');
    const fnmDir = getEnvValue(env, 'FNM_DIR', platform) || join(appData, 'fnm');
    bins.push(...listSortedVersionDirs(join(fnmDir, 'node-versions'), ['installation']));
    const nvmHome = getEnvValue(env, 'NVM_HOME', platform);
    const defaultNvmHome = join(appData, 'nvm');
    const nvmRoots = [];
    if (nvmHome) nvmRoots.push(nvmHome);
    if (!nvmHome || dedupeKey(defaultNvmHome, platform) !== dedupeKey(nvmHome, platform)) {
      nvmRoots.push(defaultNvmHome);
    }
    for (const root of nvmRoots) {
      bins.push(...listSortedVersionDirs(root, []));
    }
  } else {
    const nvmDir = getEnvValue(env, 'NVM_DIR', platform) || join(home, '.nvm');
    bins.push(...listSortedVersionDirs(join(nvmDir, 'versions', 'node'), ['bin']));

    const fnmRoots = [
      getEnvValue(env, 'FNM_DIR', platform),
      join(home, '.local', 'share', 'fnm'),
      ...(platform === 'darwin' ? [join(home, 'Library', 'Application Support', 'fnm')] : []),
      join(home, '.fnm'),
    ].filter(Boolean);
    for (const root of fnmRoots) {
      bins.push(...listSortedVersionDirs(join(root, 'node-versions'), ['installation', 'bin']));
    }
  }
  if (isDefaultCall) {
    cachedDefaultVmBins.checkedAtMs = Date.now();
    cachedDefaultVmBins.value = [...bins];
  }
  return [...bins];
}

export function isNodeInShellPath(env = process.env, platform = process.platform) {
  const names = platform === 'win32' ? ['node.exe', 'node.cmd', 'node.bat'] : ['node'];
  const seen = new Set();
  for (const dir of getPathDirs(env, platform)) {
    if (!dir) continue;
    const key = dedupeKey(dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      if (isExecutableFile(join(dir, name), platform)) return true;
    }
  }
  return false;
}

function getPlatformNpmFallbackDirs({ env = process.env, home = resolveSafeHomedir(), platform = process.platform } = {}) {
  const vmBins = collectVersionManagerNodeBins({ env, home, platform });
  if (platform === 'win32') {
    const appData = getEnvValue(env, 'APPDATA', platform) || join(home, 'AppData', 'Roaming');
    const localAppData = getEnvValue(env, 'LOCALAPPDATA', platform) || join(home, 'AppData', 'Local');
    const programFiles = getEnvValue(env, 'ProgramFiles', platform);
    const nvmSymlink = getEnvValue(env, 'NVM_SYMLINK', platform);
    const nvmHome = getEnvValue(env, 'NVM_HOME', platform);
    const scoopDir = getEnvValue(env, 'SCOOP', platform);
    return [
      ...vmBins,
      join(appData, 'npm'),
      ...(programFiles ? [join(programFiles, 'nodejs')] : []),
      join(localAppData, 'Programs', 'nodejs'),
      ...(nvmSymlink ? [nvmSymlink] : []),
      ...(nvmHome ? [nvmHome] : []),
      join(appData, 'nvm'),
      ...(scoopDir ? [join(scoopDir, 'shims')] : []),
      join(home, 'scoop', 'shims'),
      join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      join(home, '.volta', 'bin'),
    ];
  }
  if (platform === 'darwin') {
    return [
      ...vmBins,
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/opt/local/bin',
      join(home, '.volta', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.local', 'share', 'mise', 'shims'),
      join(home, '.local', 'bin'),
    ];
  }
  // Linux and other POSIX systems
  return [
    ...vmBins,
    '/usr/local/bin',
    '/usr/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    '/snap/bin',
    '/snap/node/current/bin',
    join(home, '.volta', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.local', 'share', 'mise', 'shims'),
    join(home, '.local', 'bin'),
  ];
}

function resolveNpmSymlink(npmBinPath) {
  if (!existsSync(npmBinPath)) return null;
  try {
    const target = realpathSync(npmBinPath);
    if (/(?:^|[\\/])npm-cli\.js$/iu.test(target) && isRegularFile(target)) {
      return target;
    }
  } catch {
    // ignore broken symlink or permission error
  }
  return null;
}

export function findNpmCliJs(
  env = process.env,
  { execPath = process.execPath, home = resolveSafeHomedir(), platform = process.platform } = {},
) {
  const nodeDir = dirname(execPath);
  const checkDir = (dir) => {
    if (!dir) return null;
    const directCandidates = [
      // Windows standard & global npm layout
      join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      // Standard macOS / Linux / nvm / fnm / Fedora / Arch / Snap layout
      join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      // macOS Homebrew & Linuxbrew Cellar layout
      join(dir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      // Debian / Ubuntu apt package layouts
      join(dir, '..', 'share', 'nodejs', 'npm', 'bin', 'npm-cli.js'),
      join(dir, '..', 'share', 'npm', 'bin', 'npm-cli.js'),
    ];
    for (const c of directCandidates) {
      if (isRegularFile(c)) return c;
    }
    if (platform !== 'win32') {
      const resolved = resolveNpmSymlink(join(dir, 'npm'));
      if (resolved) return resolved;
    }
    return null;
  };

  const searchDirs = [
    nodeDir,
    ...getPathDirs(env, platform),
    ...getPlatformNpmFallbackDirs({ env, home, platform }),
  ];

  const seen = new Set();
  for (const dir of searchDirs) {
    if (!dir) continue;
    const key = dedupeKey(dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = checkDir(dir);
    if (hit) return hit;
  }

  return null;
}

export function resolveNpmRunner(
  env = process.env,
  { execPath = process.execPath, home = resolveSafeHomedir(), platform = process.platform } = {},
) {
  const nodeDir = dirname(execPath);
  const searchDirs = [
    nodeDir,
    ...getPathDirs(env, platform),
    ...getPlatformNpmFallbackDirs({ env, home, platform }),
  ];
  const checkDirForCliJs = (dir) => {
    const directCandidates = [
      join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(dir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(dir, '..', 'share', 'nodejs', 'npm', 'bin', 'npm-cli.js'),
      join(dir, '..', 'share', 'npm', 'bin', 'npm-cli.js'),
    ];
    for (const c of directCandidates) {
      if (isRegularFile(c)) return c;
    }
    if (platform !== 'win32') {
      const resolved = resolveNpmSymlink(join(dir, 'npm'));
      if (resolved) return resolved;
    }
    return null;
  };
  const binNames = platform === 'win32' ? ['npm.cmd', 'npm.exe'] : ['npm'];
  const seen = new Set();
  for (const dir of searchDirs) {
    if (!dir) continue;
    const key = dedupeKey(dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    const hitJs = checkDirForCliJs(dir);
    if (hitJs) {
      return { executable: hitJs, viaNode: true };
    }
    for (const name of binNames) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) {
        return { executable: candidate, viaNode: false };
      }
    }
  }
  return null;
}

export function resolveNpmExecution(
  runner,
  npmArgs = [],
  baseEnv = process.env,
  { platform = process.platform, execPath = process.execPath } = {},
) {
  const env = { ...baseEnv };
  const rawArgs = [...npmArgs];
  if (!runner?.executable) {
    return { executable: '', args: rawArgs, env, viaNode: false, logCommand: '' };
  }
  if (!runner.viaNode) {
    prependPathDir(env, dirname(runner.executable), platform, { forceFront: true });
    appendPathDir(env, dirname(execPath), platform);
    return {
      executable: runner.executable,
      args: rawArgs,
      env,
      viaNode: false,
      logCommand: `$ "${basename(runner.executable)}" ${rawArgs.join(' ')}`,
    };
  }

  // Derive the Node/npm prefix owning `npm-cli.js` so bundled Antigravity/Electron Node
  // never installs or uninstalls global CLIs into its own read-only or ephemeral prefix
  // while leaving the user's real npm global prefix untouched.
  const normCli = runner.executable.replace(/\\/gu, '/');
  let derivedPrefix = '';
  let siblingNode = '';
  const siblingBinName = platform === 'win32' ? 'node.exe' : 'node';
  const layoutMatchers = [
    /^(.*)\/libexec\/lib\/node_modules\/npm\/bin\/npm-cli\.js$/iu,
    /^(.*)\/lib\/node_modules\/npm\/bin\/npm-cli\.js$/iu,
    /^(.*)\/share\/nodejs\/npm\/bin\/npm-cli\.js$/iu,
    /^(.*)\/share\/npm\/bin\/npm-cli\.js$/iu,
    /^(.*)\/node_modules\/npm\/bin\/npm-cli\.js$/iu,
  ];
  for (const re of layoutMatchers) {
    const m = re.exec(normCli);
    if (m && m[1]) {
      derivedPrefix = m[1];
      break;
    }
  }
  if (derivedPrefix) {
    const nodeCandidates =
      platform === 'win32'
        ? [join(derivedPrefix, siblingBinName), join(derivedPrefix, 'bin', siblingBinName)]
        : [join(derivedPrefix, 'bin', siblingBinName), join(derivedPrefix, siblingBinName)];
    for (const candidate of nodeCandidates) {
      if (isExecutableFile(candidate, platform)) {
        siblingNode = candidate;
        break;
      }
    }
  }

  prependPathDir(env, dirname(runner.executable), platform);
  if (siblingNode) {
    prependPathDir(env, dirname(siblingNode), platform, { forceFront: true });
    return {
      executable: siblingNode,
      args: [runner.executable, ...rawArgs],
      env,
      viaNode: true,
      logCommand: `$ "${basename(siblingNode)}" "${basename(runner.executable)}" ${rawArgs.join(' ')}`,
    };
  }

  prependPathDir(env, dirname(execPath), platform);
  const existingPrefix = getEnvValue(env, 'npm_config_prefix', platform);
  const execPrefix = platform === 'win32' ? dirname(execPath) : resolve(dirname(execPath), '..');
  if (
    derivedPrefix &&
    !existingPrefix &&
    !samePath(derivedPrefix, execPrefix, platform) &&
    !rawArgs.some((a) => String(a) === '--prefix' || String(a).startsWith('--prefix='))
  ) {
    env.npm_config_prefix = derivedPrefix;
    prependPathDir(env, platform === 'win32' ? derivedPrefix : join(derivedPrefix, 'bin'), platform);
  }
  return {
    executable: runner.executable,
    args: rawArgs,
    env,
    viaNode: true,
    logCommand: `$ node "${basename(runner.executable)}" ${rawArgs.join(' ')}`,
  };
}

export function detectNpmMajorVersion(runner) {
  if (!runner?.executable || !runner.viaNode) return null;
  try {
    const pkgPath = resolve(dirname(runner.executable), '..', 'package.json');
    if (!isRegularFile(pkgPath)) return null;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const ver = extractSemver(pkg?.version);
    if (!ver) return null;
    const major = Number.parseInt(ver.split('.')[0], 10);
    return Number.isFinite(major) ? major : null;
  } catch {
    return null;
  }
}

function getCliSpec(cliId) {
  return typeof cliId === 'string' && Object.hasOwn(CLI_SPECS, cliId) ? CLI_SPECS[cliId] : null;
}

export function locateCliBinary(
  cliId,
  {
    customPath = '',
    env = process.env,
    home = resolveSafeHomedir(),
    platform = process.platform,
    arch = process.arch,
    execPath = process.execPath,
  } = {},
) {
  const spec = getCliSpec(cliId);
  if (!spec) return null;

  if (customPath) {
    const check = validateConfiguredCliPath(customPath, platform);
    const isNodeEntry = check.ok && /\.(?:m?js|cjs)$/iu.test(check.path);
    if (check.ok && check.path && (isNodeEntry ? isRegularFile(check.path) : isExecutableFile(check.path, platform))) {
      const resolved = resolveWindowsShimToJs(check.path, spec, platform, arch);
      return {
        executable: resolved,
        displayPath: check.path,
        source: 'custom',
        inPath: isExecutableInPath(check.path, env, platform),
      };
    }
  }

  const localAppData = getEnvValue(env, 'LOCALAPPDATA', platform) || join(home, 'AppData', 'Local');
  const appData = getEnvValue(env, 'APPDATA', platform) || join(home, 'AppData', 'Roaming');
  const pnpmHome = getEnvValue(env, 'PNPM_HOME', platform);
  const uvToolBinDir = getEnvValue(env, 'UV_TOOL_BIN_DIR', platform);
  const pipxBinDir = getEnvValue(env, 'PIPX_BIN_DIR', platform);
  const xdgBinHome = getEnvValue(env, 'XDG_BIN_HOME', platform);
  const vmBins = collectVersionManagerNodeBins({ env, home, platform });
  const searchDirs = [...getPathDirs(env, platform)];

  if (platform === 'win32') {
    const programFiles = getEnvValue(env, 'ProgramFiles', platform);
    const nvmSymlink = getEnvValue(env, 'NVM_SYMLINK', platform);
    const nvmHome = getEnvValue(env, 'NVM_HOME', platform);
    const scoopDir = getEnvValue(env, 'SCOOP', platform);
    const pyScriptDirs = spec.pypiPackage ? collectWindowsPythonScriptDirs(env, home) : [];
    searchDirs.push(
      ...(uvToolBinDir ? [uvToolBinDir] : []),
      ...(pipxBinDir ? [pipxBinDir] : []),
      dirname(execPath),
      ...vmBins,
      join(appData, 'npm'),
      join(localAppData, 'agy', 'bin'),
      ...(pnpmHome ? [pnpmHome] : []),
      join(localAppData, 'pnpm'),
      join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      join(localAppData, 'Programs', 'nodejs'),
      join(localAppData, 'uv', 'bin'),
      join(home, '.opencode', 'bin'),
      join(home, '.claude', 'local'),
      ...(scoopDir ? [join(scoopDir, 'shims')] : []),
      join(home, 'scoop', 'shims'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.cargo', 'bin'),
      join(home, '.local', 'bin'),
      join(home, '.local', 'pipx', 'bin'),
      ...pyScriptDirs,
      ...(nvmSymlink ? [nvmSymlink] : []),
      ...(nvmHome ? [nvmHome] : []),
      join(appData, 'nvm'),
      join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin'),
      ...(programFiles ? [join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin')] : []),
    );
  } else if (platform === 'darwin') {
    searchDirs.push(
      ...(uvToolBinDir ? [uvToolBinDir] : []),
      ...(pipxBinDir ? [pipxBinDir] : []),
      ...(xdgBinHome ? [xdgBinHome] : []),
      dirname(execPath),
      ...vmBins,
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/opt/local/bin',
      join(home, '.opencode', 'bin'),
      join(home, '.local', 'bin'),
      join(home, '.local', 'pipx', 'bin'),
      join(home, '.npm-global', 'bin'),
      ...(pnpmHome ? [pnpmHome] : []),
      join(home, 'Library', 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.cargo', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.local', 'share', 'mise', 'shims'),
      ...(spec.homebrew?.appRelBin
        ? [
            join('/Applications', ...spec.homebrew.appRelBin),
            join(home, 'Applications', ...spec.homebrew.appRelBin),
          ]
        : []),
    );
  } else {
    // Linux and other POSIX systems
    const xdgDataHome = getEnvValue(env, 'XDG_DATA_HOME', platform);
    searchDirs.push(
      ...(uvToolBinDir ? [uvToolBinDir] : []),
      ...(pipxBinDir ? [pipxBinDir] : []),
      ...(xdgBinHome ? [xdgBinHome] : []),
      dirname(execPath),
      ...vmBins,
      join(home, '.opencode', 'bin'),
      join(home, '.local', 'bin'),
      join(home, '.local', 'pipx', 'bin'),
      join(home, '.npm-global', 'bin'),
      ...(pnpmHome ? [pnpmHome] : []),
      ...(xdgDataHome ? [join(xdgDataHome, 'pnpm')] : []),
      join(home, '.local', 'share', 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.cargo', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.local', 'share', 'mise', 'shims'),
      '/usr/local/bin',
      '/usr/bin',
      '/home/linuxbrew/.linuxbrew/bin',
      '/snap/bin',
      '/snap/node/current/bin',
    );
  }

  const names =
    platform === 'win32'
      ? [`${cliId}.exe`, `${cliId}.cmd`, `${cliId}.bat`]
      : [cliId];

  const brewExecutable = locateBrewBinary(env, { platform });
  const seen = new Set();
  for (const dir of searchDirs) {
    if (!dir) continue;
    const key = dedupeKey(dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) {
        const resolved = resolveWindowsShimToJs(candidate, spec, platform, arch);
        const source = detectCliSource(candidate, resolved, spec, { platform, brewExecutable, env, home });
        return {
          executable: resolved,
          displayPath: candidate,
          source,
          inPath: isExecutableInPath(candidate, env, platform),
        };
      }
    }
  }
  return null;
}

function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const norm = (p) => {
    let r = resolve(p);
    if (platform === process.platform) {
      try {
        if (existsSync(r)) r = realpathNativeSync(r);
      } catch {
        // keep resolved path
      }
    }
    return normalizePathForCompare(r, platform);
  };
  return norm(a) === norm(b);
}

let cachedDefaultBrew = { checkedAtMs: 0, value: null };
const BREW_CACHE_TTL_MS = 60_000;

export function locateBrewBinary(env = process.env, { platform = process.platform, extraDirs = [] } = {}) {
  if (platform !== 'darwin') return null;
  const useDefaultCache = env === process.env && platform === process.platform && extraDirs.length === 0;
  if (useDefaultCache && Date.now() - cachedDefaultBrew.checkedAtMs < BREW_CACHE_TTL_MS) {
    return cachedDefaultBrew.value;
  }
  const dirs = [...getPathDirs(env, 'darwin'), ...extraDirs, '/opt/homebrew/bin', '/usr/local/bin'];
  const seen = new Set();
  let found = null;
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, 'brew');
    if (isExecutableFile(candidate, 'darwin')) {
      found = candidate;
      break;
    }
  }
  if (useDefaultCache) {
    cachedDefaultBrew = { checkedAtMs: Date.now(), value: found };
  }
  return found;
}

function getBrewPrefix(brewExecutable) {
  if (!brewExecutable) return null;
  return resolve(dirname(brewExecutable), '..');
}

function isBrewPackageInstalled(spec, brewExecutable) {
  if (!spec?.homebrew || !brewExecutable) return false;
  const prefix = getBrewPrefix(brewExecutable);
  if (!prefix) return false;
  const storeDir = spec.homebrew.type === 'cask' ? 'Caskroom' : 'Cellar';
  return existsSync(join(prefix, storeDir, spec.homebrew.name));
}

function isUvToolInstalled(pkgName, env = process.env, home = resolveSafeHomedir(), platform = process.platform) {
  if (!pkgName) return false;
  const uvToolDir = getEnvValue(env, 'UV_TOOL_DIR', platform);
  const xdgDataHome = getEnvValue(env, 'XDG_DATA_HOME', platform);
  const appData = getEnvValue(env, 'APPDATA', platform) || join(home, 'AppData', 'Roaming');
  const localAppData = getEnvValue(env, 'LOCALAPPDATA', platform) || join(home, 'AppData', 'Local');
  const toolRoots = [
    ...(uvToolDir ? [uvToolDir] : []),
    ...(platform === 'win32'
      ? [join(appData, 'uv', 'data', 'tools'), join(localAppData, 'uv', 'tools')]
      : [
          ...(xdgDataHome ? [join(xdgDataHome, 'uv', 'tools')] : []),
          join(home, '.local', 'share', 'uv', 'tools'),
        ]),
  ];
  return toolRoots.some((root) => root && existsSync(join(root, pkgName)));
}

function isPipxVenvInstalled(pkgName, env = process.env, home = resolveSafeHomedir(), platform = process.platform) {
  if (!pkgName) return false;
  const pipxHome = getEnvValue(env, 'PIPX_HOME', platform);
  const xdgDataHome = getEnvValue(env, 'XDG_DATA_HOME', platform);
  const venvRoots = [
    ...(pipxHome ? [join(pipxHome, 'venvs')] : []),
    ...(platform === 'win32'
      ? [join(home, 'pipx', 'venvs'), join(home, '.local', 'pipx', 'venvs')]
      : [
          ...(xdgDataHome ? [join(xdgDataHome, 'pipx', 'venvs')] : []),
          join(home, '.local', 'pipx', 'venvs'),
          join(home, '.local', 'share', 'pipx', 'venvs'),
        ]),
  ];
  return venvRoots.some((root) => root && existsSync(join(root, pkgName)));
}

function locateUvBinary(env = process.env, { home = resolveSafeHomedir(), platform = process.platform } = {}) {
  const names = platform === 'win32' ? ['uv.exe', 'uv.cmd', 'uv.bat'] : ['uv'];
  const localAppData = getEnvValue(env, 'LOCALAPPDATA', platform) || join(home, 'AppData', 'Local');
  const scoopDir = getEnvValue(env, 'SCOOP', platform);
  const uvToolBinDir = getEnvValue(env, 'UV_TOOL_BIN_DIR', platform);
  const xdgBinHome = getEnvValue(env, 'XDG_BIN_HOME', platform);
  const searchDirs = [
    ...getPathDirs(env, platform),
    ...(uvToolBinDir ? [uvToolBinDir] : []),
    ...(xdgBinHome ? [xdgBinHome] : []),
    join(home, '.local', 'bin'),
    join(home, '.cargo', 'bin'),
    ...(platform === 'win32'
      ? [
          join(localAppData, 'uv', 'bin'),
          join(localAppData, 'Programs', 'uv'),
          join(localAppData, 'Microsoft', 'WinGet', 'Links'),
          ...(scoopDir ? [join(scoopDir, 'shims')] : []),
          join(home, 'scoop', 'shims'),
        ]
      : []),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
    ...(platform !== 'win32' && platform !== 'darwin'
      ? ['/usr/local/bin', '/usr/bin', '/home/linuxbrew/.linuxbrew/bin', '/snap/bin']
      : []),
  ];
  const seen = new Set();
  for (const dir of searchDirs) {
    if (!dir) continue;
    const key = dedupeKey(dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function locatePipxBinary(env = process.env, { home = resolveSafeHomedir(), platform = process.platform } = {}) {
  const names = platform === 'win32' ? ['pipx.exe', 'pipx.cmd', 'pipx.bat'] : ['pipx'];
  const localAppData = getEnvValue(env, 'LOCALAPPDATA', platform) || join(home, 'AppData', 'Local');
  const scoopDir = getEnvValue(env, 'SCOOP', platform);
  const pipxBinDir = getEnvValue(env, 'PIPX_BIN_DIR', platform);
  const xdgBinHome = getEnvValue(env, 'XDG_BIN_HOME', platform);
  const searchDirs = [
    ...getPathDirs(env, platform),
    ...(pipxBinDir ? [pipxBinDir] : []),
    ...(xdgBinHome ? [xdgBinHome] : []),
    join(home, '.local', 'bin'),
    join(home, '.local', 'pipx', 'bin'),
    ...(platform === 'win32'
      ? [
          join(localAppData, 'Microsoft', 'WinGet', 'Links'),
          ...(scoopDir ? [join(scoopDir, 'shims')] : []),
          join(home, 'scoop', 'shims'),
          ...collectWindowsPythonScriptDirs(env, home),
        ]
      : []),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
    ...(platform !== 'win32' && platform !== 'darwin'
      ? ['/usr/local/bin', '/usr/bin', '/home/linuxbrew/.linuxbrew/bin', '/snap/bin']
      : []),
  ];
  const seen = new Set();
  for (const dir of searchDirs) {
    if (!dir) continue;
    const key = dedupeKey(dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function isWindowsStorePythonStub(filePath, platform = process.platform) {
  if (platform !== 'win32' || !filePath) return false;
  if (/[\\/]Microsoft[\\/]WindowsApps[\\/]/iu.test(filePath)) return true;
  try {
    return statSync(filePath).size === 0;
  } catch {
    return true;
  }
}

function locatePythonForPip(env = process.env, { home = resolveSafeHomedir(), platform = process.platform } = {}) {
  const names = platform === 'win32' ? ['python3.exe', 'python.exe'] : ['python3', 'python'];
  const pyParents =
    platform === 'win32' ? collectWindowsPythonScriptDirs(env, home).map((dir) => dirname(dir)) : [];
  const searchDirs = [
    ...getPathDirs(env, platform),
    ...pyParents,
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] : []),
    ...(platform !== 'win32' && platform !== 'darwin' ? ['/usr/local/bin', '/usr/bin'] : []),
  ];
  const seen = new Set();
  for (const dir of searchDirs) {
    if (!dir) continue;
    const key = dedupeKey(dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform) && !isWindowsStorePythonStub(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

function locatePipBinary(env = process.env, { home = resolveSafeHomedir(), platform = process.platform } = {}) {
  const names =
    platform === 'win32' ? ['pip3.exe', 'pip.exe', 'pip3.cmd', 'pip.cmd'] : ['pip3', 'pip'];
  const xdgBinHome = getEnvValue(env, 'XDG_BIN_HOME', platform);
  const searchDirs = [
    ...getPathDirs(env, platform),
    ...(xdgBinHome ? [xdgBinHome] : []),
    ...(platform === 'win32' ? collectWindowsPythonScriptDirs(env, home) : []),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
    join(home, '.local', 'bin'),
    ...(platform !== 'win32' && platform !== 'darwin' ? ['/usr/local/bin', '/usr/bin'] : []),
  ];
  const seen = new Set();
  for (const dir of searchDirs) {
    if (!dir) continue;
    const key = dedupeKey(dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function detectCliSource(
  candidate,
  resolved,
  spec,
  { platform = process.platform, brewExecutable = null, env = process.env, home = resolveSafeHomedir() } = {},
) {
  let realTarget = resolved;
  try {
    if (existsSync(candidate)) realTarget = realpathSync(candidate);
  } catch {
    // keep resolved
  }

  if (platform === 'darwin' && spec?.homebrew) {
    const escaped = spec.homebrew.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const storePattern = new RegExp(`/(?:Caskroom|Cellar)/${escaped}/`, 'u');
    if (storePattern.test(realTarget)) {
      return 'homebrew';
    }
    if (
      spec.homebrew.appRelBin &&
      (candidate.split(/[\\/]/u).includes(spec.homebrew.appRelBin[0]) ||
        realTarget.split(/[\\/]/u).includes(spec.homebrew.appRelBin[0])) &&
      brewExecutable &&
      isBrewPackageInstalled(spec, brewExecutable)
    ) {
      return 'homebrew';
    }
  }

  if (
    Boolean(spec?.npmPackage) &&
    (/node_modules/iu.test(resolved) ||
      /node_modules/iu.test(realTarget) ||
      /(?:^|[\\/])(?:\.npm-global|npm)(?:[\\/]|$)/iu.test(dirname(candidate)))
  ) {
    return 'npm';
  }
  if (Boolean(spec?.pypiPackage)) {
    const pkg = spec.pypiPackage;
    const escapedPkg = pkg.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const uvPathRe = new RegExp(`[\\\\/]uv[\\\\/]tools[\\\\/]${escapedPkg}(?:[\\\\/]|$)`, 'iu');
    const pipxPathRe = new RegExp(`[\\\\/]pipx[\\\\/]venvs[\\\\/]${escapedPkg}(?:[\\\\/]|$)`, 'iu');
    if (uvPathRe.test(realTarget) || uvPathRe.test(resolved) || /[\\/]uv[\\/]tools[\\/]/iu.test(realTarget) || /[\\/]uv[\\/]tools[\\/]/iu.test(resolved)) {
      return 'uv';
    }
    if (pipxPathRe.test(realTarget) || pipxPathRe.test(resolved) || /[\\/]pipx[\\/]venvs[\\/]/iu.test(realTarget) || /[\\/]pipx[\\/]venvs[\\/]/iu.test(resolved)) {
      return 'pipx';
    }
    const candDir = dirname(candidate);
    const uvToolBinDir = getEnvValue(env, 'UV_TOOL_BIN_DIR', platform);
    const pipxBinDir = getEnvValue(env, 'PIPX_BIN_DIR', platform);
    const inLocalOrUvBin =
      /[\\/]\.local[\\/]bin(?:[\\/]|$)/iu.test(candDir) ||
      /[\\/]uv[\\/]bin(?:[\\/]|$)/iu.test(candDir) ||
      (uvToolBinDir && normalizeDirForCompare(candDir, platform) === normalizeDirForCompare(uvToolBinDir, platform));
    const inPipxBin =
      /[\\/]pipx[\\/]bin(?:[\\/]|$)/iu.test(candDir) ||
      (pipxBinDir && normalizeDirForCompare(candDir, platform) === normalizeDirForCompare(pipxBinDir, platform));
    if (inLocalOrUvBin && isUvToolInstalled(pkg, env, home, platform)) {
      return 'uv';
    }
    if (inPipxBin || (inLocalOrUvBin && isPipxVenvInstalled(pkg, env, home, platform))) {
      return 'pipx';
    }
    if (
      /site-packages|Library[\\/]Python|[\\/]Python\d*[\\/]Scripts|[\\/]pythoncore-[^\\/]+[\\/]Scripts|[\\/]\.local[\\/]bin(?:[\\/]|$)/iu.test(realTarget) ||
      /site-packages|Library[\\/]Python|[\\/]Python\d*[\\/]Scripts|[\\/]pythoncore-[^\\/]+[\\/]Scripts|[\\/]\.local[\\/]bin(?:[\\/]|$)/iu.test(resolved) ||
      /[\\/]\.local[\\/]bin(?:[\\/]|$)|[\\/]Python\d*[\\/]Scripts(?:[\\/]|$)|[\\/]pythoncore-[^\\/]+[\\/]Scripts(?:[\\/]|$)/iu.test(candDir)
    ) {
      return 'pip';
    }
  }
  return 'native';
}

function isNonSymlinkRegularFile(p) {
  try {
    const st = lstatSync(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function collectOfficialAgyScriptFiles(home, env, platform) {
  const localAppData = getEnvValue(env, 'LOCALAPPDATA', platform) || join(home, 'AppData', 'Local');
  const officialPath =
    platform === 'win32'
      ? join(localAppData, 'agy', 'bin', 'agy.exe')
      : join(home, '.local', 'bin', 'agy');
  const binDir = dirname(officialPath);
  const files = [];
  if (!isNonSymlinkRegularFile(officialPath)) {
    return { officialPath, binDir, files: [] };
  }
  files.push(officialPath);
  try {
    if (existsSync(binDir)) {
      for (const entry of readdirSync(binDir)) {
        if (/^agy(?:\.exe)?\.\d+\.old$/iu.test(entry)) {
          const full = join(binDir, entry);
          if (isNonSymlinkRegularFile(full)) files.push(full);
        }
      }
    }
  } catch {
    // ignore listing errors
  }
  return { officialPath, binDir, files };
}

function buildHomebrewEnv(baseEnv) {
  return {
    ...baseEnv,
    HOMEBREW_NO_ASK: '1',
    NONINTERACTIVE: '1',
    HOMEBREW_NO_AUTO_UPDATE: '1',
  };
}

/**
 * For macOS Homebrew Cask desktop apps that bundle a CLI (e.g. DeepSeek Harness.app -> dsh)
 * without creating a `<brewPrefix>/bin/<cli>` symlink, safely create that symlink when the
 * target path is unoccupied (or already points into the same `.app`).
 */
export async function ensureHomebrewAppBinLink(
  cliId,
  spec,
  brewExecutable,
  { home = resolveSafeHomedir(), appRoots = ['/Applications', join(home, 'Applications')] } = {},
) {
  if (!spec?.homebrew?.appRelBin || !brewExecutable) {
    return { linked: false, reason: 'not_applicable' };
  }
  const appName = spec.homebrew.appRelBin[0];
  let appBinary = null;
  for (const root of appRoots) {
    const candidate = join(root, ...spec.homebrew.appRelBin, cliId);
    if (isRegularFile(candidate)) {
      appBinary = candidate;
      break;
    }
  }
  if (!appBinary) {
    return { linked: false, reason: 'app_binary_missing' };
  }

  const linkPath = join(dirname(brewExecutable), cliId);
  const resolvedAppBinary = resolve(appBinary);
  try {
    const st = await lstat(linkPath);
    if (!st.isSymbolicLink()) {
      return { linked: false, reason: 'occupied', linkPath };
    }
    const rawTarget = await readlink(linkPath);
    const existingTarget = resolve(dirname(linkPath), rawTarget);
    if (existingTarget === resolvedAppBinary || rawTarget === appBinary) {
      return { linked: true, linkPath, target: appBinary, unchanged: true };
    }
    if (!existingTarget.split(/[\\/]/u).includes(appName)) {
      return { linked: false, reason: 'occupied', linkPath };
    }
    await rm(linkPath, { force: true, maxRetries: 3, retryDelay: 100 });
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { linked: false, reason: err?.message || 'stat_failed', linkPath };
    }
  }

  try {
    await symlink(appBinary, linkPath);
    return { linked: true, linkPath, target: appBinary };
  } catch (err) {
    return { linked: false, reason: err?.message || 'symlink_failed', linkPath };
  }
}

/**
 * Remove the `<brewPrefix>/bin/<cli>` symlink on Cask uninstall ONLY if it is a symlink
 * pointing into the corresponding `.app` bundle.
 */
export async function cleanupHomebrewAppBinLink(cliId, spec, brewExecutable) {
  if (!spec?.homebrew?.appRelBin || !brewExecutable) {
    return { removed: false, reason: 'not_applicable' };
  }
  const appName = spec.homebrew.appRelBin[0];
  const linkPath = join(dirname(brewExecutable), cliId);
  try {
    const st = await lstat(linkPath);
    if (!st.isSymbolicLink()) {
      return { removed: false, reason: 'not_symlink', linkPath };
    }
    const target = await readlink(linkPath);
    const resolvedTarget = resolve(dirname(linkPath), target);
    if (!resolvedTarget.split(/[\\/]/u).includes(appName)) {
      return { removed: false, reason: 'different_target', linkPath };
    }
    await rm(linkPath, { force: true, maxRetries: 3, retryDelay: 100 });
    return { removed: true, linkPath };
  } catch (err) {
    if (err?.code === 'ENOENT') return { removed: false, reason: 'not_found', linkPath };
    return { removed: false, reason: err?.message || 'failed', linkPath };
  }
}

function getInstallHintForPlatform(spec, { platform = process.platform, hasBrew = false } = {}) {
  if (platform === 'darwin' && hasBrew && spec.homebrew) {
    return spec.homebrew.type === 'cask'
      ? `brew install --cask ${spec.homebrew.name}`
      : `brew install ${spec.homebrew.name}`;
  }
  if (platform === 'win32') {
    return spec.installHintWin || (spec.installArgs ? `npm ${spec.installArgs.join(' ')}` : '');
  }
  return spec.installHintUnix || (spec.installArgs ? `npm ${spec.installArgs.join(' ')}` : '');
}

/**
 * Determine the cross-platform install / upgrade plan for an official CLI:
 * - If the CLI is ALREADY installed, strictly preserve its original installation source
 *   (`homebrew` -> `brew upgrade`, `npm` -> `npm install -g`, official `agy` script -> official installer),
 *   never silently migrating package managers or uninstalling existing npm/script binaries.
 * - If the CLI is NOT installed (fresh install or reinstall after uninstall), on macOS with Homebrew
 *   detected, `preferHomebrew` controls whether Homebrew manages the new installation.
 */
export function planCliInstall(
  cliId,
  {
    located = null,
    preferHomebrew = true,
    env = process.env,
    home = resolveSafeHomedir(),
    platform = process.platform,
    execPath = process.execPath,
    brewExecutable = undefined,
    nodeVersion = process.versions.node,
  } = {},
) {
  const spec = getCliSpec(cliId);
  if (!spec) {
    return { mode: 'manual', errorCode: 'failed', reason: `Unknown CLI: ${cliId}` };
  }

  const resolvedBrew = brewExecutable !== undefined ? brewExecutable : locateBrewBinary(env, { platform });

  if (platform === 'darwin' && spec.homebrew && resolvedBrew) {
    const brewInstalled = isBrewPackageInstalled(spec, resolvedBrew);
    const existingSource = located?.source || null;

    // 1. Existing installation: upgrade strictly according to its original install source
    if (located) {
      if (existingSource === 'homebrew') {
        return {
          mode: 'brew',
          action: brewInstalled ? 'upgrade' : 'install',
          brewType: spec.homebrew.type,
          packageName: spec.homebrew.name,
          brewExecutable: resolvedBrew,
          force: false,
          cleanupAgyScriptFiles: [],
        };
      }
      // Preserve existing non-Homebrew installations (`npm`, native `.app`/binary, custom path,
      // or script-installed `agy`) instead of forcing a Homebrew takeover. Only Homebrew-managed
      // installs use brew upgrade; other sources continue to their original install branch.
    } else if (preferHomebrew !== false) {
      // 2. Fresh installation (or reinstall after uninstall) with "Managed by Homebrew" enabled
      const cleanupAgyScriptFiles =
        cliId === 'agy' ? collectOfficialAgyScriptFiles(home, env, platform).files : [];
      return {
        mode: 'brew',
        action: brewInstalled ? 'upgrade' : 'install',
        brewType: spec.homebrew.type,
        packageName: spec.homebrew.name,
        brewExecutable: resolvedBrew,
        force: false,
        cleanupAgyScriptFiles,
      };
    }
  }

  if (spec.installMethod === 'npm' && spec.npmPackage) {
    const existingSource = located?.source || null;
    if (located && existingSource && existingSource !== 'npm') {
      const installedAt = located.displayPath || located.executable || '';
      return {
        mode: 'manual',
        errorCode: 'manual_required',
        reason:
          `${spec.name} is already installed from ${existingSource} source` +
          `${installedAt ? ` (${installedAt})` : ''}; update it with its original installer ` +
          'instead of forcing a package-manager switch.',
      };
    }
    const runner = resolveNpmRunner(env, { execPath, home, platform });
    if (!runner) {
      return {
        mode: 'manual',
        errorCode: 'missing_npm',
        reason: 'Could not locate npm-cli.js or npm executable alongside Node.js runtime or PATH.',
      };
    }
    const installArgs = [...spec.installArgs, '--no-audit', '--no-fund'];
    if (Array.isArray(spec.npmAllowScripts) && spec.npmAllowScripts.length > 0) {
      const npmMajor = detectNpmMajorVersion(runner);
      if (npmMajor !== null && npmMajor >= 12) {
        for (const pkg of spec.npmAllowScripts) {
          installArgs.push(`--allow-scripts=${pkg}`);
        }
      }
    }
    const plan = {
      mode: 'npm',
      installArgs,
      runner,
    };
    if (cliId === 'dsh') {
      const warning = checkDshNodeVersionWarning(nodeVersion);
      if (warning) plan.warning = warning;
    } else if (cliId === 'pi') {
      const warning = checkDshNodeVersionWarning(nodeVersion);
      if (warning) {
        plan.warning = `Note: @earendil-works/pi-coding-agent (Pi CLI) requires Node.js >= 22.19.0 (or >= 24.0.0); current runtime is ${String(nodeVersion || '').trim() || 'unknown'}.`;
      }
    }
    return plan;
  }

  if (spec.installMethod === 'official-script' && cliId === 'agy') {
    if (located) {
      const targetPath = located.displayPath || located.executable || '';
      const { officialPath } = collectOfficialAgyScriptFiles(home, env, platform);
      if (located.source === 'custom' || (targetPath && !samePath(targetPath, officialPath, platform))) {
        return {
          mode: 'manual',
          errorCode: 'manual_required',
          reason:
            `${spec.name} is already installed at a custom/non-standard path` +
            `${targetPath ? ` (${targetPath})` : ''}; update it manually via its original installer ` +
            'instead of overwriting the default script location.',
        };
      }
    }
    return {
      mode: 'official-script',
      platform,
    };
  }

  if (spec.installMethod === 'pypi' && spec.pypiPackage) {
    const uvExecutable = locateUvBinary(env, { home, platform });
    const pipxExecutable = locatePipxBinary(env, { home, platform });
    const pipExecutable = locatePipBinary(env, { home, platform });
    const pythonExecutable = pipExecutable ? null : locatePythonForPip(env, { home, platform });
    const makePipPlan = (action) => {
      if (pipExecutable) {
        return { mode: 'pip', action, packageName: spec.pypiPackage, pipExecutable, pipPrefixArgs: [] };
      }
      if (pythonExecutable) {
        return { mode: 'pip', action, packageName: spec.pypiPackage, pipExecutable: pythonExecutable, pipPrefixArgs: ['-m', 'pip'] };
      }
      return null;
    };
    if (located) {
      const existingSource = located.source || null;
      if (existingSource === 'uv') {
        if (!uvExecutable) {
          return {
            mode: 'manual',
            errorCode: 'missing_python_tool',
            reason: `${spec.name} is installed via uv, but uv could not be found in PATH.`,
          };
        }
        return {
          mode: 'uv',
          action: 'upgrade',
          packageName: spec.pypiPackage,
          uvExecutable,
        };
      }
      if (existingSource === 'pipx') {
        if (!pipxExecutable) {
          return {
            mode: 'manual',
            errorCode: 'missing_python_tool',
            reason: `${spec.name} is installed via pipx, but pipx could not be found in PATH.`,
          };
        }
        return {
          mode: 'pipx',
          action: 'upgrade',
          packageName: spec.pypiPackage,
          pipxExecutable,
        };
      }
      if (existingSource === 'pip') {
        const pipPlan = makePipPlan('upgrade');
        if (!pipPlan) {
          return {
            mode: 'manual',
            errorCode: 'missing_python_tool',
            reason: `${spec.name} is installed via pip, but pip3/pip could not be found in PATH.`,
          };
        }
        return pipPlan;
      }
      const installedAt = located.displayPath || located.executable || '';
      return {
        mode: 'manual',
        errorCode: 'manual_required',
        reason:
          `${spec.name} is already installed from ${existingSource || 'external'} source` +
          `${installedAt ? ` (${installedAt})` : ''}; update it with its original installer.`,
      };
    }
    if (uvExecutable) {
      return {
        mode: 'uv',
        action: 'install',
        packageName: spec.pypiPackage,
        uvExecutable,
      };
    }
    if (pipxExecutable) {
      return {
        mode: 'pipx',
        action: 'install',
        packageName: spec.pypiPackage,
        pipxExecutable,
      };
    }
    const freshPipPlan = makePipPlan('install');
    if (freshPipPlan) {
      return freshPipPlan;
    }
    return {
      mode: 'manual',
      errorCode: 'missing_python_tool',
      reason: 'Install uv (recommended), pipx, or pip, or enable Homebrew on macOS: uv tool install google-colab-cli',
    };
  }

  return {
    mode: 'manual',
    errorCode: 'manual_required',
    reason: platform === 'win32' ? spec.installHintWin : spec.installHintUnix,
  };
}

/**
 * Determine the safe, cross-platform uninstall plan for a detected CLI.
 * Never removes user config/auth directories or arbitrary paths outside known install locations.
 */
export function planCliUninstall(
  cliId,
  located,
  {
    env = process.env,
    home = resolveSafeHomedir(),
    platform = process.platform,
    execPath = process.execPath,
    brewExecutable = undefined,
  } = {},
) {
  const spec = getCliSpec(cliId);
  if (!spec) {
    return { mode: 'manual', reason: `Unknown CLI: ${cliId}` };
  }

  const resolvedBrew = brewExecutable !== undefined ? brewExecutable : locateBrewBinary(env, { platform });
  const targetPath = located?.displayPath || located?.executable || '';
  const detectedSource =
    located?.source ||
    (targetPath
      ? detectCliSource(targetPath, located?.executable || targetPath, spec, {
          platform,
          brewExecutable: resolvedBrew,
        })
      : null);

  // 1. macOS Homebrew-managed CLI (Formula or Cask)
  if (platform === 'darwin' && spec.homebrew && resolvedBrew) {
    if (detectedSource === 'homebrew' || (!targetPath && isBrewPackageInstalled(spec, resolvedBrew))) {
      return {
        mode: 'brew',
        brewType: spec.homebrew.type,
        packageName: spec.homebrew.name,
        brewExecutable: resolvedBrew,
      };
    }
  }

  // 2. npm-managed CLIs (Windows, Linux, or macOS npm install)
  if (spec.installMethod === 'npm' && spec.npmPackage) {
    if (located && detectedSource && detectedSource !== 'npm') {
      return {
        mode: 'manual',
        reason: `${spec.name} is installed via ${detectedSource} (${targetPath || 'external'}); refusing to run npm uninstall -g.`,
      };
    }
    const runner = resolveNpmRunner(env, { execPath, home, platform });
    if (!runner) {
      return {
        mode: 'manual',
        errorCode: 'missing_npm',
        reason: 'Could not locate npm-cli.js or npm executable alongside Node.js runtime or PATH.',
      };
    }
    return {
      mode: 'npm',
      packageName: spec.npmPackage,
      runner,
    };
  }

  // 2.5. PyPI-managed CLIs (uv tool / pipx / pip)
  if (spec.installMethod === 'pypi' && spec.pypiPackage) {
    if (detectedSource === 'uv') {
      const uvExecutable = locateUvBinary(env, { home, platform });
      if (!uvExecutable) {
        return {
          mode: 'manual',
          errorCode: 'missing_python_tool',
          reason: `${spec.name} is installed via uv, but uv could not be found in PATH.`,
        };
      }
      return {
        mode: 'uv',
        packageName: spec.pypiPackage,
        uvExecutable,
      };
    }
    if (detectedSource === 'pipx') {
      const pipxExecutable = locatePipxBinary(env, { home, platform });
      if (!pipxExecutable) {
        return {
          mode: 'manual',
          errorCode: 'missing_python_tool',
          reason: `${spec.name} is installed via pipx, but pipx could not be found in PATH.`,
        };
      }
      return {
        mode: 'pipx',
        packageName: spec.pypiPackage,
        pipxExecutable,
      };
    }
    if (detectedSource === 'pip') {
      const pipExecutable = locatePipBinary(env, { home, platform });
      if (pipExecutable) {
        return {
          mode: 'pip',
          packageName: spec.pypiPackage,
          pipExecutable,
          pipPrefixArgs: [],
        };
      }
      const pythonExecutable = locatePythonForPip(env, { home, platform });
      if (pythonExecutable) {
        return {
          mode: 'pip',
          packageName: spec.pypiPackage,
          pipExecutable: pythonExecutable,
          pipPrefixArgs: ['-m', 'pip'],
        };
      }
      return {
        mode: 'manual',
        errorCode: 'missing_python_tool',
        reason: `${spec.name} is installed via pip, but pip3/pip could not be found in PATH.`,
      };
    }
    if (located && detectedSource && detectedSource !== 'homebrew') {
      return {
        mode: 'manual',
        reason: `${spec.name} is installed via ${detectedSource} (${targetPath || 'external'}); please uninstall it manually.`,
      };
    }
  }

  // 3. Official agy script install location (~/.local/bin/agy or %LOCALAPPDATA%\agy\bin\agy.exe)
  if (cliId === 'agy') {
    if (located?.source === 'custom') {
      return {
        mode: 'manual',
        reason: `Antigravity CLI (agy) is configured via a custom path (${targetPath}). Please uninstall it manually.`,
      };
    }
    if (!targetPath || !isNonSymlinkRegularFile(targetPath)) {
      return {
        mode: 'manual',
        reason: 'Antigravity CLI (agy) is not installed as a standard standalone binary.',
      };
    }

    const { officialPath, binDir, files } = collectOfficialAgyScriptFiles(home, env, platform);
    if (files.length > 0 && samePath(targetPath, officialPath, platform)) {
      return {
        mode: 'remove-files',
        dir: binDir,
        files,
      };
    }

    return {
      mode: 'manual',
      reason: `Detected agy at non-standard path (${targetPath}). Please uninstall it manually via its original package manager.`,
    };
  }

  return {
    mode: 'manual',
    reason: `${spec.name} is managed outside Model Scheduler. Please uninstall it manually.`,
  };
}

async function fetchHomebrewLatestVersion(homebrewSpec, timeoutMs = 6000) {
  if (!homebrewSpec?.name) return null;
  const endpoint =
    homebrewSpec.type === 'cask'
      ? `https://formulae.brew.sh/api/cask/${encodeURIComponent(homebrewSpec.name)}.json`
      : `https://formulae.brew.sh/api/formula/${encodeURIComponent(homebrewSpec.name)}.json`;
  try {
    const { response: res, data } = await fetchWithRetry(endpoint, {
      fetchImpl: fetch,
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      timeoutMs,
      maxRetries: 1,
      shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
      readBody: 'text',
    });
    if (!res.ok) return null;
    const text = typeof data === 'string' ? data : '';
    const json = text ? JSON.parse(text) : null;
    const raw = homebrewSpec.type === 'cask' ? json?.version : json?.versions?.stable;
    return extractSemver(raw);
  } catch {
    return null;
  }
}

async function fetchNpmLatestVersion(pkgName, timeoutMs = 6000) {
  if (!pkgName) return null;
  try {
    const { response: res, data } = await fetchWithRetry(
      `https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`,
      {
        fetchImpl: fetch,
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        timeoutMs,
        maxRetries: 1,
        shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
        readBody: 'text',
      },
    );
    if (!res.ok) return null;
    const text = typeof data === 'string' ? data : '';
    const json = text ? JSON.parse(text) : null;
    return typeof json?.version === 'string' ? json.version : null;
  } catch {
    return null;
  }
}

export async function fetchPyPiLatestVersion(pkgName, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  if (!pkgName) return null;
  try {
    const { response: res, data } = await fetchWithRetry(
      `https://pypi.org/pypi/${encodeURIComponent(pkgName)}/json`,
      {
        fetchImpl,
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        timeoutMs,
        maxRetries: 1,
        shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
        readBody: 'text',
      },
    );
    if (!res.ok) return null;
    const text = typeof data === 'string' ? data : '';
    const json = text ? JSON.parse(text) : null;
    return extractSemver(json?.info?.version);
  } catch {
    return null;
  }
}

export async function fetchAgyOfficialReleaseVersion({
  githubReleaseRepo = 'google-antigravity/antigravity-cli',
  releaseFeedUrl = 'https://antigravity.google/api/releases.json',
  timeoutMs = 6000,
  fetchImpl = fetch,
} = {}) {
  if (process.env.MODEL_SCHEDULER_HERMES_CATALOG !== '1' && githubReleaseRepo) {
    try {
      const endpoint = `https://api.github.com/repos/${githubReleaseRepo}/releases/latest`;
      const { response: res, data } = await fetchWithRetry(endpoint, {
        fetchImpl,
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Model-Scheduler',
        },
        redirect: 'error',
        timeoutMs,
        maxRetries: 1,
        shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
        readBody: 'text',
      });
      if (res.ok) {
        const text = typeof data === 'string' ? data : '';
        const json = text ? JSON.parse(text) : null;
        if (json && typeof json === 'object' && !json.draft && !json.prerelease) {
          const ver = extractSemver(json.tag_name || json.name);
          if (ver) return ver;
        }
      }
    } catch {
      // Fall through to official releases.json feed
    }
  }
  if (releaseFeedUrl) {
    try {
      const { response: res, data } = await fetchWithRetry(releaseFeedUrl, {
        fetchImpl,
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        timeoutMs,
        maxRetries: 1,
        shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
        readBody: 'text',
      });
      if (res.ok) {
        const text = typeof data === 'string' ? data : '';
        const json = text ? JSON.parse(text) : null;
        const ver = extractSemver(json?.latest?.cli?.version);
        if (ver) return ver;
      }
    } catch {
      // Ignore network/parse errors like other latest-version probes
    }
  }
  return null;
}

function buildSanitizedCliEnv(baseEnv = process.env) {
  const cleanEnv = { ...baseEnv };
  for (const k of Object.keys(cleanEnv)) {
    const upper = k.toUpperCase();
    if (
      upper.startsWith('ANTIGRAVITY_') ||
      upper.startsWith('CODEIUM_') ||
      STRIPPED_THIRD_PARTY_ENV_KEYS.has(upper) ||
      /(?:API_KEY|TOKEN|SECRET|PASSWORD|ACCESS_KEY)/iu.test(k)
    ) {
      delete cleanEnv[k];
    }
  }
  const normalized = ensureEssentialPlatformEnv(cleanEnv);
  normalized.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return normalized;
}

function classifyManageFailure(res) {
  const combined = `${res.error || ''}\n${res.stderr || ''}\n${res.stdout || ''}`;
  if (res.timedOut) return 'timeout';
  if (/EACCES|EPERM|EROFS|permission denied|Access is denied/iu.test(combined)) return 'permission';
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network/iu.test(combined)) return 'network';
  return 'failed';
}

const MAX_JOB_LOG_CHARS = 32_000;
const JOB_LOG_HEAD_CHARS = 8_000;
const JOB_LOG_TRUNC_MARKER = '\n...[truncated]...\n';

function appendBoundedJobLog(job, chunk, secrets = []) {
  const raw = String(chunk ?? '');
  if (!raw) return;
  const safe = redactSecrets(raw, secrets);
  const combined = `${job.log || ''}${safe}`;
  if (combined.length <= MAX_JOB_LOG_CHARS) {
    job.log = combined;
    return;
  }
  const existingHead =
    job.log && job.log.includes(JOB_LOG_TRUNC_MARKER)
      ? job.log.slice(0, JOB_LOG_HEAD_CHARS)
      : combined.slice(0, JOB_LOG_HEAD_CHARS);
  const tailBudget = Math.max(0, MAX_JOB_LOG_CHARS - existingHead.length - JOB_LOG_TRUNC_MARKER.length);
  job.log = `${existingHead}${JOB_LOG_TRUNC_MARKER}${combined.slice(-tailBudget)}`;
}

export class CliManager {
  constructor(store) {
    this.store = store;
    this.cache = new Map(); // cliId -> { state, detectedAtMs, latestCheckedAtMs }
    this.inFlight = new Map(); // `${cliId}:${checkLatest}:${gen}` -> Promise
    this.jobs = new Map(); // cliId -> { state, startedAt, finishedAt, errorCode, log }
    this.detectGen = new Map(); // cliId -> detection generation
    this.lastCustomPaths = new Map(); // cliId -> last observed custom CLI path
    this.lastPreferHomebrew = null;
  }

  _getSecrets() {
    return typeof this.store?.getAllSecretValues === 'function' ? this.store.getAllSecretValues() : [];
  }

  invalidate(cliId) {
    const ids = cliId ? [cliId] : Object.keys(CLI_SPECS);
    for (const id of ids) {
      this.detectGen.set(id, (this.detectGen.get(id) || 0) + 1);
      this.cache.delete(id);
      const prefix = `${id}:`;
      for (const key of [...this.inFlight.keys()]) {
        if (String(key).startsWith(prefix)) {
          this.inFlight.delete(key);
        }
      }
    }
  }

  getCachedStates() {
    const hasBrew = Boolean(locateBrewBinary(process.env));
    const preferHomebrew = this.store?.config?.preferHomebrew !== false;
    const out = {};
    for (const cliId of Object.keys(CLI_SPECS)) {
      const entry = this.cache.get(cliId);
      const spec = CLI_SPECS[cliId];
      const brewManaged = process.platform === 'darwin' && hasBrew && Boolean(spec.homebrew);
      out[cliId] = entry?.state
        ? { ...entry.state, optional: Boolean(spec.optional), installJob: this.getJob(cliId) }
        : {
            id: cliId,
            name: spec.name,
            optional: Boolean(spec.optional),
            installed: false,
            version: null,
            latestVersion: null,
            updateAvailable: false,
            executable: null,
            displayPath: '',
            customPath: this.store.config.cliPaths[cliId] || '',
            source: null,
            inPath: false,
            canAutoInstall:
              spec.installMethod === 'npm' ||
              spec.installMethod === 'official-script' ||
              spec.installMethod === 'pypi' ||
              brewManaged,
            canAutoUninstall: false,
            homebrewAvailable: brewManaged,
            installHint: getInstallHintForPlatform(spec, { hasBrew: brewManaged && preferHomebrew }),
            checkedAt: null,
            installJob: this.getJob(cliId),
          };
    }
    return out;
  }

  getJob(cliId) {
    const existing = this.jobs.get(cliId);
    return existing
      ? { ...existing }
      : {
          state: 'idle',
          action: 'install',
          startedAt: null,
          finishedAt: null,
          errorCode: null,
          log: '',
        };
  }

  async detectOne(cliId, { forceRefresh = false, checkLatest = false, _forceLatest, _retry = 0 } = {}) {
    const spec = getCliSpec(cliId);
    if (!spec) throw new Error(`Unknown CLI: ${cliId}`);
    const preferHomebrew = this.store?.config?.preferHomebrew !== false;
    if (this.lastPreferHomebrew !== null && this.lastPreferHomebrew !== preferHomebrew) {
      this.invalidate();
    }
    this.lastPreferHomebrew = preferHomebrew;
    const customPath = this.store?.config?.cliPaths?.[cliId] || '';
    if (this.lastCustomPaths.get(cliId) !== customPath) {
      this.lastCustomPaths.set(cliId, customPath);
      this.detectGen.set(cliId, (this.detectGen.get(cliId) || 0) + 1);
      this.cache.delete(cliId);
    }
    if (forceRefresh) {
      this.detectGen.set(cliId, (this.detectGen.get(cliId) || 0) + 1);
    }
    const forceLatest = _forceLatest !== undefined ? Boolean(_forceLatest) : Boolean(forceRefresh && checkLatest);
    const gen = this.detectGen.get(cliId) || 0;
    const existing = this.cache.get(cliId);
    const now = Date.now();
    const effectiveLocalTtl = existing?.state?.installed ? DETECT_TTL_MS : DETECT_MISSING_TTL_MS;
    const localFresh = existing && now - existing.detectedAtMs < effectiveLocalTtl;
    const latestFailedBackoffActive = Boolean(existing?.latestFailedAtMs && now - existing.latestFailedAtMs < 15_000);
    const latestFresh =
      !checkLatest ||
      (!forceLatest &&
        (Boolean(existing?.latestCheckedAtMs && now - existing.latestCheckedAtMs < DETECT_TTL_MS) ||
          latestFailedBackoffActive));
    if (!forceRefresh && localFresh && latestFresh) {
      return { ...existing.state, installJob: this.getJob(cliId) };
    }

    const flightKey = `${cliId}:${checkLatest ? 'latest' : 'local'}:${gen}`;
    if (!forceRefresh && this.inFlight.has(flightKey)) {
      return this.inFlight.get(flightKey);
    }

    const promise = (async () => {
      const located = locateCliBinary(cliId, { customPath });

      let version = null;
      let installed = false;
      let detectError = '';
      const secrets = this._getSecrets();

      if (located) {
        // Run --version in os.tmpdir() with NO API keys (zero per-probe temp dir churn)
        const cleanEnv = buildSanitizedCliEnv(process.env);
        if (cliId === 'colab') {
          cleanEnv.PYTHONUTF8 = '1';
          cleanEnv.PYTHONIOENCODING = 'utf-8';
        }
        const res = await runChildProcess({
          executable: located.executable,
          args: spec.versionArgs,
          cwd: tmpdir(),
          env: cleanEnv,
          timeoutMs: 12_000,
          secrets,
        });
        const combined = `${res.stdout}\n${res.stderr}`.trim();
        installed = Boolean(res.ok);
        version = installed ? extractSemver(res.stdout) || extractSemver(res.stderr) : null;
        if (!installed) {
          detectError = redactSecrets(combined.slice(0, 160) || res.error || 'Version check failed', secrets);
        }
      }

      const hasBrew = Boolean(locateBrewBinary(process.env));
      const homebrewAvailable = process.platform === 'darwin' && hasBrew && Boolean(spec.homebrew);
      const usesHomebrewForLatest =
        homebrewAvailable &&
        (located
          ? located.source === 'homebrew' || (located.source === 'native' && Boolean(spec.homebrew?.appRelBin) && preferHomebrew)
          : preferHomebrew);

      let latestVersion = existing?.state?.latestVersion || null;
      let latestCheckedAtMs = existing?.latestCheckedAtMs || 0;
      let latestFailedAtMs = existing?.latestFailedAtMs || 0;
      let fetchedLatest = null;
      if (checkLatest) {
        if (usesHomebrewForLatest) {
          fetchedLatest = await fetchHomebrewLatestVersion(spec.homebrew);
        }
        if (!fetchedLatest && spec.npmPackage) {
          fetchedLatest = await fetchNpmLatestVersion(spec.npmPackage);
        }
        if (!fetchedLatest && spec.pypiPackage) {
          fetchedLatest = await fetchPyPiLatestVersion(spec.pypiPackage);
        }
        if (!fetchedLatest && (spec.githubReleaseRepo || spec.releaseFeedUrl)) {
          fetchedLatest = await fetchAgyOfficialReleaseVersion({
            githubReleaseRepo: spec.githubReleaseRepo,
            releaseFeedUrl: spec.releaseFeedUrl,
          });
        }
        if (fetchedLatest) {
          latestVersion = fetchedLatest;
          latestCheckedAtMs = Date.now();
          latestFailedAtMs = 0;
        } else {
          latestFailedAtMs = Date.now();
        }
      }

      // Preserve newer latestVersion / latestCheckedAtMs / latestFailedAtMs cached by a concurrent probe;
      // on TTL-expired refreshes where a fresh value was fetched, accept the authoritative fetched value.
      const cachedNow = this.cache.get(cliId);
      const cachedLatest = cachedNow?.state?.latestVersion || null;
      const cacheIsNewer = Boolean(cachedNow?.latestCheckedAtMs && cachedNow.latestCheckedAtMs > latestCheckedAtMs);
      if (cachedLatest && cacheIsNewer) {
        latestVersion = cachedLatest;
        latestCheckedAtMs = cachedNow.latestCheckedAtMs;
        latestFailedAtMs = cachedNow.latestFailedAtMs || 0;
      } else if (!checkLatest && cachedNow) {
        latestFailedAtMs =
          cachedNow.latestCheckedAtMs && cachedNow.latestCheckedAtMs >= (cachedNow.latestFailedAtMs || 0)
            ? 0
            : cachedNow.latestFailedAtMs || latestFailedAtMs;
        if (cachedLatest && (!latestVersion || compareSemver(cachedLatest, latestVersion) > 0)) {
          latestVersion = cachedLatest;
        }
      } else if (
        cachedLatest &&
        !fetchedLatest &&
        (!latestVersion || compareSemver(cachedLatest, latestVersion) > 0)
      ) {
        latestVersion = cachedLatest;
      }
      const updateAvailable = Boolean(installed && version && latestVersion && compareSemver(latestVersion, version) > 0);
      const state = {
        id: cliId,
        name: spec.name,
        optional: Boolean(spec.optional),
        installed,
        version,
        latestVersion,
        updateAvailable,
        executable: located?.executable || null,
        displayPath: located?.displayPath || '',
        customPath,
        source: located?.source || null,
        inPath: Boolean(located?.inPath),
        homebrewAvailable,
        canAutoInstall:
          spec.installMethod === 'npm' ||
          spec.installMethod === 'official-script' ||
          spec.installMethod === 'pypi' ||
          homebrewAvailable,
        canAutoUninstall: Boolean(located) && planCliUninstall(cliId, located).mode !== 'manual',
        installHint: getInstallHintForPlatform(spec, { hasBrew: homebrewAvailable && preferHomebrew }),
        detectError,
        checkedAt: new Date().toISOString(),
      };

      const genNow = this.detectGen.get(cliId) || 0;
      const pathNow = this.store?.config?.cliPaths?.[cliId] || '';
      if ((genNow !== gen || pathNow !== customPath) && _retry < MAX_DETECT_RETRIES) {
        return this.detectOne(cliId, {
          forceRefresh: false,
          checkLatest,
          _forceLatest: forceLatest,
          _retry: _retry + 1,
        });
      }
      if (genNow === gen && pathNow === customPath) {
        this.cache.set(cliId, { state, detectedAtMs: Date.now(), latestCheckedAtMs, latestFailedAtMs });
      }
      return { ...state, installJob: this.getJob(cliId) };
    })();

    this.inFlight.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(flightKey) === promise) {
        this.inFlight.delete(flightKey);
      }
    }
  }

  _getRequiredCliIds() {
    const required = new Set();
    const providers = this.store?.config?.providers;
    const routing = this.store?.config?.routing;
    if (providers && typeof providers === 'object') {
      for (const p of Object.values(providers)) {
        if (!p || typeof p !== 'object' || p.enabled === false) continue;
        const cli = String(p.cli || '').trim().toLowerCase();
        if (cli && Object.hasOwn(CLI_SPECS, cli)) required.add(cli);
      }
    }
    if (routing && typeof routing === 'object' && providers && typeof providers === 'object') {
      for (const stage of ['plan', 'implement', 'direct']) {
        const slots = Array.isArray(routing[stage]) ? routing[stage] : [];
        for (const slot of slots) {
          if (!slot || typeof slot !== 'object' || slot.enabled === false) continue;
          const prov = Object.hasOwn(providers, slot.providerId) ? providers[slot.providerId] : null;
          if (!prov || prov.enabled === false) continue;
          const runner = String(slot.runner || '').trim().toLowerCase();
          if (runner && runner !== 'auto' && runner !== 'http' && Object.hasOwn(CLI_SPECS, runner)) {
            required.add(runner);
          }
          const effectiveBaseUrl = getEffectiveBaseUrl(prov);
          const effectiveGroup = String(slot.tokenGroup || prov.tokenGroup || '').trim().toLowerCase();
          const compliance = getPackyGroupCompliance(prov, effectiveBaseUrl, {
            tokenGroupOverride: effectiveGroup,
          });
          if (compliance.restricted && compliance.requiredCli && Object.hasOwn(CLI_SPECS, compliance.requiredCli)) {
            required.add(compliance.requiredCli);
          }
          if (stage === 'implement' && (!runner || runner === 'auto') && String(prov.cli || 'auto').toLowerCase() === 'auto') {
            const wire =
              isUnifiedPackyProvider(prov, effectiveBaseUrl) && effectiveGroup
                ? resolvePackyGroupWireApi(effectiveGroup)
                : String(prov.wireApi || 'chat').trim().toLowerCase();
            if (wire === 'anthropic') {
              required.add('claude');
              required.add('pi');
            } else if (wire === 'responses') {
              required.add('codex');
              required.add('pi');
            } else if (wire === 'gemini') {
              required.add('pi');
            } else {
              required.add('dsh');
              required.add('pi');
              required.add('codex');
            }
          }
        }
      }
    }
    if (this.store?.config?.colabMonitor?.enabled) {
      required.add('colab');
    }
    const builtinCli = String(this.store?.builtinProvider?.cli || '').trim().toLowerCase();
    if (builtinCli && Object.hasOwn(CLI_SPECS, builtinCli)) {
      required.add(builtinCli);
    }
    return required;
  }

  async detectAll({ forceRefresh = false, checkLatest = false, includeHidden = false } = {}) {
    const ids = Object.keys(CLI_SPECS);
    const rawHidden = this.store?.config?.routing?.hiddenClis;
    const hiddenSet = new Set(Array.isArray(rawHidden) ? rawHidden.map((id) => String(id || '').trim().toLowerCase()) : []);
    const skipHidden = !includeHidden && !forceRefresh && !checkLatest && hiddenSet.size > 0;
    const requiredSet = skipHidden ? this._getRequiredCliIds() : null;
    const cachedSnapshot = skipHidden ? this.getCachedStates() : null;
    const results = await Promise.all(
      ids.map((id) => {
        if (skipHidden && hiddenSet.has(id) && !requiredSet.has(id)) {
          return Promise.resolve(cachedSnapshot[id]);
        }
        return this.detectOne(id, { forceRefresh, checkLatest });
      }),
    );
    return Object.fromEntries(results.map((r) => [r.id, r]));
  }

  async resolveExecutable(cliId) {
    const st = await this.detectOne(cliId, { forceRefresh: false, checkLatest: false });
    return st.installed && st.executable ? st : null;
  }

  /**
   * Starts a background install/upgrade job so closing the MCP App pane never
   * aborts an in-flight installation.
   */
  startInstallJob(cliId, { preferHomebrew } = {}) {
    const spec = getCliSpec(cliId);
    if (!spec) throw new Error(`Unknown CLI: ${cliId}`);
    const current = this.jobs.get(cliId);
    if (current?.state === 'running') {
      return { ...current };
    }

    const effectivePreferBrew =
      typeof preferHomebrew === 'boolean' ? preferHomebrew : this.store?.config?.preferHomebrew !== false;
    const hasBrew = Boolean(locateBrewBinary(process.env));
    const brewManaged = process.platform === 'darwin' && hasBrew && Boolean(spec.homebrew);

    if (
      spec.installMethod !== 'npm' &&
      spec.installMethod !== 'official-script' &&
      spec.installMethod !== 'pypi' &&
      !brewManaged
    ) {
      const manual = {
        state: 'failed',
        action: 'install',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        errorCode: 'manual_required',
        log: getInstallHintForPlatform(spec, { hasBrew: brewManaged && effectivePreferBrew }),
      };
      this.jobs.set(cliId, manual);
      return manual;
    }

    const job = {
      state: 'running',
      action: 'install',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      errorCode: null,
      log: `Starting installation for ${spec.name}...\n`,
    };
    this.jobs.set(cliId, job);

    // Fire-and-forget background task inside MCP server process
    this._executeInstallJob(cliId, spec, job, { preferHomebrew: effectivePreferBrew }).catch((err) => {
      job.state = 'failed';
      job.finishedAt = new Date().toISOString();
      job.errorCode = 'failed';
      appendBoundedJobLog(job, `\nUnexpected error: ${err?.message || String(err)}`, this._getSecrets());
    });

    return { ...job };
  }

  async _executeInstallJob(cliId, spec, job, { preferHomebrew = true } = {}) {
    const tempDir = await mkdtemp(join(tmpdir(), `ms-cli-install-${cliId}-`));
    try {
      const cleanEnv = buildSanitizedCliEnv(process.env);

      const customPath = this.store.config.cliPaths[cliId] || '';
      const located = locateCliBinary(cliId, { customPath, env: cleanEnv });
      const plan = planCliInstall(cliId, {
        located,
        preferHomebrew,
        env: cleanEnv,
        nodeVersion: process.versions.node,
      });

      if (plan.mode === 'manual') {
        job.state = 'failed';
        job.finishedAt = new Date().toISOString();
        job.errorCode = plan.errorCode || 'manual_required';
        job.log += `${plan.reason}\n`;
        return;
      }

      let executable;
      let args;
      let runEnv = cleanEnv;

      if (plan.mode === 'brew') {
        runEnv = buildHomebrewEnv(cleanEnv);
        executable = plan.brewExecutable;
        args = [plan.action];
        if (plan.brewType === 'cask') args.push('--cask');
        if (plan.force) args.push('--force');
        args.push(plan.packageName);
        job.log += `$ brew ${args.join(' ')}\n`;
      } else if (plan.mode === 'npm') {
        if (plan.warning) job.log += `${plan.warning}\n`;
        const npmExec = resolveNpmExecution(plan.runner, plan.installArgs, cleanEnv);
        executable = npmExec.executable;
        args = npmExec.args;
        runEnv = npmExec.env;
        job.log += `${npmExec.logCommand}\n`;
      } else if (plan.mode === 'uv') {
        runEnv = { ...cleanEnv, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
        executable = plan.uvExecutable;
        args = plan.action === 'upgrade' ? ['tool', 'upgrade', plan.packageName] : ['tool', 'install', plan.packageName];
        job.log += `$ uv ${args.join(' ')}\n`;
      } else if (plan.mode === 'pipx') {
        runEnv = { ...cleanEnv, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
        executable = plan.pipxExecutable;
        args = plan.action === 'upgrade' ? ['upgrade', plan.packageName] : ['install', plan.packageName];
        job.log += `$ pipx ${args.join(' ')}\n`;
      } else if (plan.mode === 'pip') {
        runEnv = { ...cleanEnv, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
        executable = plan.pipExecutable;
        const prefix = Array.isArray(plan.pipPrefixArgs) ? plan.pipPrefixArgs : [];
        args = [...prefix, 'install', '--user', '--upgrade', plan.packageName];
        job.log += `$ ${basename(plan.pipExecutable)} ${args.join(' ')}\n`;
      } else if (plan.mode === 'official-script') {
        if (process.platform === 'win32') {
          const sysRoot = getEnvValue(process.env, 'SystemRoot', 'win32') || 'C:\\Windows';
          const psFull = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
          executable = existsSync(psFull) ? psFull : 'powershell.exe';
          args = [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            "$ErrorActionPreference = 'Stop'; irm https://antigravity.google/cli/install.ps1 | iex",
          ];
          job.log += '$ powershell.exe (official Antigravity CLI installer)\n';
        } else {
          // Download installer script inside our isolated tempDir (avoids BSD/BusyBox mktemp suffix bugs
          // and `curl | (bash || sh)` pipeline traps that mask download failures as exit 0).
          executable = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
          const scriptCmd =
            'set -e; ' +
            'TMP_SCRIPT="./ms-agy-install.sh"; ' +
            'if command -v curl >/dev/null 2>&1; then curl -fsSL https://antigravity.google/cli/install.sh -o "$TMP_SCRIPT"; ' +
            'elif command -v wget >/dev/null 2>&1; then wget -qO "$TMP_SCRIPT" https://antigravity.google/cli/install.sh; ' +
            'else echo "Neither curl nor wget is installed" >&2; exit 127; fi; ' +
            'if [ ! -s "$TMP_SCRIPT" ]; then echo "Downloaded installer script is empty" >&2; exit 1; fi; ' +
            'if command -v bash >/dev/null 2>&1; then bash "$TMP_SCRIPT"; else sh "$TMP_SCRIPT"; fi';
          args = ['-c', scriptCmd];
          job.log += `$ ${basename(executable)} (official Antigravity CLI installer)\n`;
        }
      }

      const secrets = this._getSecrets();
      let res = await runChildProcess({
        executable,
        args,
        cwd: tempDir,
        env: runEnv,
        timeoutMs: 900_000,
        secrets,
        onProgress: (_stream, chunk) => {
          appendBoundedJobLog(job, chunk, secrets);
        },
      });

      // Fallback for npm 12+ shim runners (`viaNode: false`) or backported allowScripts where
      // npm blocked required CLI postinstall scripts on the first pass.
      if (
        plan.mode === 'npm' &&
        res.ok &&
        Array.isArray(spec.npmAllowScripts) &&
        spec.npmAllowScripts.length > 0 &&
        !args.some((a) => String(a).startsWith('--allow-scripts=')) &&
        /install-scripts|allowScripts|--allow-scripts=/iu.test(`${res.stdout}\n${res.stderr}`)
      ) {
        const retryNpmArgs = [...plan.installArgs, ...spec.npmAllowScripts.map((pkg) => `--allow-scripts=${pkg}`)];
        const retryExec = resolveNpmExecution(plan.runner, retryNpmArgs, cleanEnv);
        appendBoundedJobLog(
          job,
          `\nDetected blocked npm postinstall scripts. Re-running with explicit allow-scripts...\n${retryExec.logCommand}\n`,
          secrets,
        );
        res = await runChildProcess({
          executable: retryExec.executable,
          args: retryExec.args,
          cwd: tempDir,
          env: retryExec.env,
          timeoutMs: 900_000,
          secrets,
          onProgress: (_stream, chunk) => {
            appendBoundedJobLog(job, chunk, secrets);
          },
        });
      }

      // Fallback for Linux PEP 668 externally-managed Python environments when installing with pip.
      if (
        plan.mode === 'pip' &&
        !res.ok &&
        process.platform !== 'win32' &&
        !args.includes('--break-system-packages') &&
        /externally-managed-environment|PEP\s*668|--break-system-packages/iu.test(`${res.stdout}\n${res.stderr}`)
      ) {
        const retryArgs = [...args, '--break-system-packages'];
        appendBoundedJobLog(
          job,
          `\nDetected externally-managed Python (PEP 668). Retrying with --break-system-packages...\n$ ${basename(executable)} ${retryArgs.join(' ')}\n`,
          secrets,
        );
        res = await runChildProcess({
          executable,
          args: retryArgs,
          cwd: tempDir,
          env: runEnv,
          timeoutMs: 900_000,
          secrets,
          onProgress: (_stream, chunk) => {
            appendBoundedJobLog(job, chunk, secrets);
          },
        });
      }

      if (res.ok) {
        if (plan.mode === 'uv' && plan.action === 'install') {
          try {
            const shellRes = await runChildProcess({
              executable: plan.uvExecutable,
              args: ['tool', 'update-shell'],
              cwd: tempDir,
              env: runEnv,
              timeoutMs: 10_000,
              secrets,
            });
            if (shellRes.ok) {
              appendBoundedJobLog(job, '\nUpdated shell PATH via `uv tool update-shell`.\n', secrets);
            } else {
              appendBoundedJobLog(
                job,
                `\nNote: \`uv tool update-shell\` exited with ${shellRes.exitCode ?? 'error'}. You may need to add uv's bin directory to PATH.\n`,
                secrets,
              );
            }
          } catch {
            // best-effort only
          }
        }
        if (plan.mode === 'brew') {
          if (plan.cleanupAgyScriptFiles?.length > 0) {
            for (const oldFile of plan.cleanupAgyScriptFiles) {
              job.log += `Cleaning up legacy script binary: ${oldFile}\n`;
              await rm(oldFile, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
            }
          }
          if (spec.homebrew?.appRelBin) {
            const linkRes = await ensureHomebrewAppBinLink(cliId, spec, plan.brewExecutable);
            if (linkRes.linked && !linkRes.unchanged) {
              job.log += `Linked ${linkRes.linkPath} -> ${linkRes.target}\n`;
            }
          }
        }
        job.log += '\nInstallation finished. Re-detecting CLI...\n';
        this.invalidate(cliId);
        let detected = null;
        let redetectError = null;
        try {
          detected = await this.detectOne(cliId, { forceRefresh: true, checkLatest: true });
        } catch (err) {
          redetectError = err;
        }
        if (redetectError) {
          job.state = 'failed';
          job.finishedAt = new Date().toISOString();
          job.errorCode = 'redetect_failed';
          appendBoundedJobLog(
            job,
            `\nInstallation finished, but CLI re-detection failed: ${redetectError?.message || String(redetectError)}\n`,
            secrets,
          );
        } else if (detected?.installed === true) {
          job.state = 'succeeded';
          job.finishedAt = new Date().toISOString();
          job.errorCode = null;
        } else {
          job.state = 'failed';
          job.finishedAt = new Date().toISOString();
          job.errorCode = 'redetect_failed';
          job.log += '\nInstallation finished, but CLI re-detection did not find an installed binary (installed=false).\n';
        }
      } else {
        job.state = 'failed';
        job.finishedAt = new Date().toISOString();
        job.errorCode = classifyManageFailure(res);
        job.log += `\nInstallation failed (exit=${res.exitCode}, code=${job.errorCode}).\n`;
        if (plan.mode === 'npm' && plan.warning) job.log += `${plan.warning}\n`;
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
  }

  /**
   * Starts an isolated background uninstall job for an official CLI.
   * Preserves user config/auth directories (~/.codex, ~/.claude, ~/.gemini/antigravity-cli, etc.).
   */
  startUninstallJob(cliId) {
    const spec = getCliSpec(cliId);
    if (!spec) throw new Error(`Unknown CLI: ${cliId}`);
    const current = this.jobs.get(cliId);
    if (current?.state === 'running') {
      return { ...current };
    }

    const hasBrew = Boolean(locateBrewBinary(process.env));
    const brewManaged = process.platform === 'darwin' && hasBrew && Boolean(spec.homebrew);

    if (spec.installMethod !== 'npm' && spec.installMethod !== 'pypi' && cliId !== 'agy' && !brewManaged) {
      const manual = {
        state: 'failed',
        action: 'uninstall',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        errorCode: 'manual_required',
        log: `${spec.name} is managed externally. Please uninstall it manually.\n`,
      };
      this.jobs.set(cliId, manual);
      return manual;
    }

    const job = {
      state: 'running',
      action: 'uninstall',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      errorCode: null,
      log: `Starting uninstallation for ${spec.name}...\n`,
    };
    this.jobs.set(cliId, job);

    this._executeUninstallJob(cliId, spec, job).catch((err) => {
      job.state = 'failed';
      job.finishedAt = new Date().toISOString();
      job.errorCode = 'failed';
      appendBoundedJobLog(job, `\nUnexpected error: ${err?.message || String(err)}`, this._getSecrets());
    });

    return { ...job };
  }

  async _executeUninstallJob(cliId, spec, job) {
    const tempDir = await mkdtemp(join(tmpdir(), `ms-cli-uninstall-${cliId}-`));
    try {
      const cleanEnv = buildSanitizedCliEnv(process.env);

      const customPath = this.store.config.cliPaths[cliId] || '';
      const located = locateCliBinary(cliId, { customPath, env: cleanEnv });
      const plan = planCliUninstall(cliId, located, { env: cleanEnv });

      if (plan.mode === 'manual') {
        job.state = 'failed';
        job.finishedAt = new Date().toISOString();
        job.errorCode = plan.errorCode || 'manual_required';
        job.log += `${plan.reason}\n`;
        return;
      }

      if (plan.mode === 'remove-files') {
        for (const filePath of plan.files) {
          job.log += `Removing ${filePath}\n`;
          await rm(filePath, { force: true, maxRetries: 3, retryDelay: 100 });
        }
        job.log += 'User configuration and login state were preserved.\n';
        job.log += '\nUninstallation finished. Re-detecting CLI...\n';
        this.invalidate(cliId);
        const after = await this.detectOne(cliId, { forceRefresh: true, checkLatest: false });
        if (after.installed) {
          job.state = 'failed';
          job.finishedAt = new Date().toISOString();
          job.errorCode = 'manual_required';
          job.log += `Another ${spec.name} binary is still present at ${after.displayPath}. Remove it manually if desired.\n`;
        } else {
          job.state = 'succeeded';
          job.finishedAt = new Date().toISOString();
          job.errorCode = null;
        }
        return;
      }

      let executable;
      let args;
      let runEnv = cleanEnv;

      if (plan.mode === 'npm') {
        const uninstallArgs = ['uninstall', '-g', plan.packageName, '--no-audit', '--no-fund'];
        const npmExec = resolveNpmExecution(plan.runner, uninstallArgs, cleanEnv);
        executable = npmExec.executable;
        args = npmExec.args;
        runEnv = npmExec.env;
        job.log += `${npmExec.logCommand}\n`;
      } else if (plan.mode === 'brew') {
        runEnv = buildHomebrewEnv(cleanEnv);
        executable = plan.brewExecutable;
        args = plan.brewType === 'cask' ? ['uninstall', '--cask', plan.packageName] : ['uninstall', plan.packageName];
        job.log += `$ brew ${args.join(' ')}\n`;
      } else if (plan.mode === 'uv') {
        runEnv = { ...cleanEnv, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
        executable = plan.uvExecutable;
        args = ['tool', 'uninstall', plan.packageName];
        job.log += `$ uv ${args.join(' ')}\n`;
      } else if (plan.mode === 'pipx') {
        runEnv = { ...cleanEnv, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
        executable = plan.pipxExecutable;
        args = ['uninstall', plan.packageName];
        job.log += `$ pipx ${args.join(' ')}\n`;
      } else if (plan.mode === 'pip') {
        runEnv = { ...cleanEnv, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
        executable = plan.pipExecutable;
        const prefix = Array.isArray(plan.pipPrefixArgs) ? plan.pipPrefixArgs : [];
        args = [...prefix, 'uninstall', '-y', plan.packageName];
        job.log += `$ ${basename(plan.pipExecutable)} ${args.join(' ')}\n`;
      }

      const secrets = this._getSecrets();
      let res = await runChildProcess({
        executable,
        args,
        cwd: tempDir,
        env: runEnv,
        timeoutMs: 300_000,
        secrets,
        onProgress: (_stream, chunk) => {
          appendBoundedJobLog(job, chunk, secrets);
        },
      });

      if (
        plan.mode === 'pip' &&
        !res.ok &&
        process.platform !== 'win32' &&
        !args.includes('--break-system-packages') &&
        /externally-managed-environment|PEP\s*668|--break-system-packages/iu.test(`${res.stdout}\n${res.stderr}`)
      ) {
        const retryArgs = [...args, '--break-system-packages'];
        appendBoundedJobLog(
          job,
          `\nDetected externally-managed Python (PEP 668). Retrying uninstall with --break-system-packages...\n$ ${basename(executable)} ${retryArgs.join(' ')}\n`,
          secrets,
        );
        res = await runChildProcess({
          executable,
          args: retryArgs,
          cwd: tempDir,
          env: runEnv,
          timeoutMs: 300_000,
          secrets,
          onProgress: (_stream, chunk) => {
            appendBoundedJobLog(job, chunk, secrets);
          },
        });
      }

      if (res.ok) {
        if (plan.mode === 'brew' && spec.homebrew?.appRelBin) {
          const unlinkRes = await cleanupHomebrewAppBinLink(cliId, spec, plan.brewExecutable);
          if (unlinkRes.removed) {
            job.log += `Removed symlink ${unlinkRes.linkPath}\n`;
          }
        }
        job.log += '\nUninstallation finished. Re-detecting CLI...\n';
        this.invalidate(cliId);
        const after = await this.detectOne(cliId, { forceRefresh: true, checkLatest: false });
        if (after.installed) {
          job.state = 'failed';
          job.finishedAt = new Date().toISOString();
          job.errorCode = 'manual_required';
          job.log += `CLI is still detected at ${after.displayPath} (may be installed outside npm or set via custom path).\n`;
        } else {
          job.state = 'succeeded';
          job.finishedAt = new Date().toISOString();
          job.errorCode = null;
        }
      } else {
        job.state = 'failed';
        job.finishedAt = new Date().toISOString();
        job.errorCode = classifyManageFailure(res);
        job.log += `\nUninstallation failed (exit=${res.exitCode}, code=${job.errorCode}).\n`;
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
  }
}
