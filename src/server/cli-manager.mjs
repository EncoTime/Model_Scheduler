/**
 * Unified Official CLI Manager for Model_Scheduler:
 * Manages detection, version checks, custom path validation, and isolated background
 * one-click install/upgrade for: agy, codex, claude, opencode, dsh.
 */

import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { runChildProcess } from './runners/base.mjs';

const DETECT_TTL_MS = 5 * 60_000;

export const CLI_SPECS = Object.freeze({
  agy: {
    id: 'agy',
    name: 'Antigravity CLI',
    ecosystem: 'Google Antigravity 内置 Claude / GPT / Gemini 额度',
    npmPackage: null,
    installMethod: 'official-script',
    homebrew: { type: 'cask', name: 'antigravity-cli' },
    installHintWin: 'irm https://antigravity.google/cli/install.ps1 | iex',
    installHintUnix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    versionArgs: ['--version'],
  },
  codex: {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    ecosystem: 'OpenAI GPT-6.3 Astra 细节规划 / 实施',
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
    ecosystem: 'Anthropic Claude 按量 API 渠道',
    npmPackage: '@anthropic-ai/claude-code',
    npmBinRel: ['node_modules', '@anthropic-ai', 'claude-code', 'cli.js'],
    installMethod: 'npm',
    homebrew: { type: 'cask', name: 'claude-code' },
    installArgs: ['install', '-g', '@anthropic-ai/claude-code@latest'],
    versionArgs: ['--version'],
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode CLI',
    ecosystem: 'OpenCode Go 官方原生客户端（DeepSeek Flash 1214 等）',
    npmPackage: '@opencode/cli',
    npmBinRel: ['node_modules', '@opencode', 'cli', 'bin', 'opencode.js'],
    installMethod: 'npm',
    homebrew: { type: 'formula', name: 'opencode' },
    installArgs: ['install', '-g', '@opencode/cli@latest'],
    versionArgs: ['--version'],
  },
  dsh: {
    id: 'dsh',
    name: 'DeepSeek Harness CLI',
    ecosystem: 'DeepSeek 官方 CLI（按量兜底实施）',
    npmPackage: null,
    installMethod: 'manual-or-npm',
    homebrew: {
      type: 'cask',
      name: 'deepseek-harness',
      appRelBin: ['DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin'],
    },
    installHintWin: '请安装 DeepSeek Harness 桌面版/CLI 并在下方指定 dsh.cmd 绝对路径',
    installHintUnix: '请参考 DeepSeek Harness 官方文档安装 dsh',
    versionArgs: ['--version'],
  },
});

export function validateConfiguredCliPath(rawPath, platform = process.platform) {
  if (typeof rawPath !== 'string') return { ok: false, path: '', error: 'Path must be a string.' };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: true, path: '' };
  if (trimmed.length > 4096) return { ok: false, path: '', error: 'Path is too long.' };
  if (/[\x00-\x1f\x7f]|sk-[A-Za-z0-9_-]{8,}|bearer\s/iu.test(trimmed)) {
    return { ok: false, path: '', error: 'Path contains forbidden characters or credentials.' };
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, path: '', error: 'Path must be an absolute path.' };
  }
  if (platform === 'win32' && !/^[a-zA-Z]:[\\/]/u.test(trimmed)) {
    return { ok: false, path: '', error: 'Windows path must start with a drive letter (e.g. <Drive>:\\path\\to\\cli).' };
  }
  return { ok: true, path: trimmed };
}

export function extractSemver(text) {
  const m = /(?:^|[^0-9A-Za-z.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/iu.exec(String(text ?? ''));
  return m ? m[1] : null;
}

export function compareSemver(a, b) {
  if (!a || !b) return 0;
  const parse = (v) =>
    String(v)
      .split('-')[0]
      .split('.')
      .map((n) => Number(n) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function getPathDirs(env = process.env, platform = process.platform) {
  const raw = env.PATH || env.Path || '';
  const parts =
    platform === 'win32'
      ? raw.split(';')
      : process.platform === 'win32'
        ? raw.split(/:(?![\\/])/u)
        : raw.split(':');
  return parts
    .map((p) => p.trim().replace(/^"|"$/gu, ''))
    .filter(Boolean);
}

function resolveWindowsShimToJs(filePath, spec) {
  if (process.platform !== 'win32' || !/\.(?:cmd|bat|exe)$/iu.test(filePath)) return filePath;
  const dir = dirname(filePath);
  if (spec?.id === 'opencode') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const nativeCandidates = [
      join(dir, 'node_modules', '@opencode', 'cli', 'node_modules', '@opencode', `cli-windows-${arch}`, 'bin', 'opencode.exe'),
      join(dir, 'node_modules', '@opencode', 'cli', 'node_modules', '@opencode', `cli-windows-${arch}-baseline`, 'bin', 'opencode.exe'),
      join(dir, 'node_modules', '@opencode', `cli-windows-${arch}`, 'bin', 'opencode.exe'),
    ];
    for (const c of nativeCandidates) {
      if (existsSync(c)) return c;
    }
  }
  if (/\.(?:cmd|bat)$/iu.test(filePath) && spec?.npmBinRel) {
    const candidate = join(dir, ...spec.npmBinRel);
    if (existsSync(candidate)) return candidate;
  }
  return filePath;
}

function isRegularFile(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function dedupeKey(dir, platform = process.platform) {
  return platform === 'win32' ? dir.toLowerCase() : dir;
}

function prependPathDir(env, dir, platform = process.platform) {
  if (!dir) return;
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey =
    platform === 'win32'
      ? Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'Path'
      : 'PATH';
  const current = env[pathKey] || '';
  const parts = current.split(sep).filter(Boolean);
  const exists = parts.some((p) => (platform === 'win32' ? p.toLowerCase() === dir.toLowerCase() : p === dir));
  if (!exists) {
    env[pathKey] = [dir, ...parts].join(sep);
  }
}

function getPlatformNpmFallbackDirs({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    const programFiles = env.ProgramFiles;
    return [
      join(appData, 'npm'),
      ...(programFiles ? [join(programFiles, 'nodejs')] : []),
      join(home, '.volta', 'bin'),
    ];
  }
  if (platform === 'darwin') {
    return [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/opt/local/bin',
      join(home, '.volta', 'bin'),
      join(home, '.local', 'bin'),
    ];
  }
  // Linux and other POSIX systems
  return [
    '/usr/local/bin',
    '/usr/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    '/snap/node/current/bin',
    join(home, '.volta', 'bin'),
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
  { execPath = process.execPath, home = homedir(), platform = process.platform } = {},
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
  { execPath = process.execPath, home = homedir(), platform = process.platform } = {},
) {
  const npmCli = findNpmCliJs(env, { execPath, home, platform });
  if (npmCli) {
    return { executable: npmCli, viaNode: true };
  }

  // Fallback for shim managers (e.g. Volta / asdf / mise / Scoop) where `npm` is a shim binary or .cmd
  const nodeDir = dirname(execPath);
  const searchDirs = [
    nodeDir,
    ...getPathDirs(env, platform),
    ...getPlatformNpmFallbackDirs({ env, home, platform }),
  ];
  const binNames = platform === 'win32' ? ['npm.cmd', 'npm.exe'] : ['npm'];
  const seen = new Set();
  for (const dir of searchDirs) {
    if (!dir) continue;
    const key = dedupeKey(dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of binNames) {
      const candidate = join(dir, name);
      if (isRegularFile(candidate)) {
        return { executable: candidate, viaNode: false };
      }
    }
  }
  return null;
}

export function locateCliBinary(
  cliId,
  { customPath = '', env = process.env, home = homedir(), platform = process.platform, execPath = process.execPath } = {},
) {
  const spec = CLI_SPECS[cliId];
  if (!spec) return null;

  if (customPath) {
    const check = validateConfiguredCliPath(customPath, platform);
    if (check.ok && check.path && isRegularFile(check.path)) {
      const resolved = resolveWindowsShimToJs(check.path, spec);
      return {
        executable: resolved,
        displayPath: check.path,
        source: 'custom',
      };
    }
  }

  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
  const searchDirs = [...getPathDirs(env, platform)];

  if (platform === 'win32') {
    const programFiles = env.ProgramFiles;
    searchDirs.push(
      dirname(execPath),
      join(appData, 'npm'),
      join(localAppData, 'agy', 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.local', 'bin'),
      ...(programFiles ? [join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin')] : []),
    );
  } else if (platform === 'darwin') {
    searchDirs.push(
      dirname(execPath),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/opt/local/bin',
      join(home, '.local', 'bin'),
      join(home, '.npm-global', 'bin'),
      join(home, '.volta', 'bin'),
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
    searchDirs.push(
      dirname(execPath),
      join(home, '.local', 'bin'),
      join(home, '.npm-global', 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.local', 'share', 'mise', 'shims'),
      '/usr/local/bin',
      '/usr/bin',
      '/home/linuxbrew/.linuxbrew/bin',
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
      if (isRegularFile(candidate)) {
        const resolved = resolveWindowsShimToJs(candidate, spec);
        const source = detectCliSource(candidate, resolved, spec, { platform, brewExecutable });
        return {
          executable: resolved,
          displayPath: candidate,
          source,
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
    try {
      if (existsSync(r)) r = realpathSync(r);
    } catch {
      // keep resolved path
    }
    return platform === 'win32' ? r.replace(/\//gu, '\\').toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

export function locateBrewBinary(env = process.env, { platform = process.platform, extraDirs = [] } = {}) {
  if (platform !== 'darwin') return null;
  const dirs = [...getPathDirs(env, 'darwin'), ...extraDirs, '/opt/homebrew/bin', '/usr/local/bin'];
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, 'brew');
    if (isRegularFile(candidate)) return candidate;
  }
  return null;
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

function detectCliSource(candidate, resolved, spec, { platform = process.platform, brewExecutable = null } = {}) {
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
      (candidate.includes(spec.homebrew.appRelBin[0]) || realTarget.includes(spec.homebrew.appRelBin[0])) &&
      brewExecutable &&
      isBrewPackageInstalled(spec, brewExecutable)
    ) {
      return 'homebrew';
    }
  }

  if (/node_modules/iu.test(resolved) || /node_modules/iu.test(realTarget) || /npm/iu.test(dirname(candidate))) {
    return 'npm';
  }
  return 'native';
}

function collectOfficialAgyScriptFiles(home, env, platform) {
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const officialPath =
    platform === 'win32'
      ? join(localAppData, 'agy', 'bin', 'agy.exe')
      : join(home, '.local', 'bin', 'agy');
  const binDir = dirname(officialPath);
  const files = [];
  if (isRegularFile(officialPath)) files.push(officialPath);
  try {
    if (existsSync(binDir)) {
      for (const entry of readdirSync(binDir)) {
        if (/^agy(?:\.exe)?\.\d+\.old$/iu.test(entry)) {
          const full = join(binDir, entry);
          if (isRegularFile(full)) files.push(full);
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
  { home = homedir(), appRoots = ['/Applications', join(home, 'Applications')] } = {},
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
  try {
    const st = lstatSync(linkPath);
    if (!st.isSymbolicLink()) {
      return { linked: false, reason: 'occupied', linkPath };
    }
    const existingTarget = readlinkSync(linkPath);
    if (existingTarget === appBinary) {
      return { linked: true, linkPath, target: appBinary, unchanged: true };
    }
    if (!existingTarget.includes(appName)) {
      return { linked: false, reason: 'occupied', linkPath };
    }
    await rm(linkPath, { force: true });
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
    const st = lstatSync(linkPath);
    if (!st.isSymbolicLink()) {
      return { removed: false, reason: 'not_symlink', linkPath };
    }
    const target = readlinkSync(linkPath);
    if (!target.includes(appName)) {
      return { removed: false, reason: 'different_target', linkPath };
    }
    await rm(linkPath, { force: true });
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
 * Determine the cross-platform install / upgrade plan for an official CLI.
 * On macOS with Homebrew available, all 5 CLIs are managed via Homebrew (Cask / Formula).
 * On Windows, Linux, or macOS without Homebrew, falls back to npm or official installer scripts.
 */
export function planCliInstall(
  cliId,
  {
    located = null,
    env = process.env,
    home = homedir(),
    platform = process.platform,
    execPath = process.execPath,
    brewExecutable = undefined,
  } = {},
) {
  const spec = CLI_SPECS[cliId];
  if (!spec) {
    return { mode: 'manual', errorCode: 'failed', reason: `Unknown CLI: ${cliId}` };
  }

  const resolvedBrew = brewExecutable !== undefined ? brewExecutable : locateBrewBinary(env, { platform });

  if (platform === 'darwin' && spec.homebrew && resolvedBrew) {
    const brewInstalled = isBrewPackageInstalled(spec, resolvedBrew);
    const migrateFromNpm =
      !brewInstalled && located?.source === 'npm' && spec.npmPackage
        ? (() => {
            const runner = resolveNpmRunner(env, { execPath, home, platform });
            return runner ? { packageName: spec.npmPackage, runner } : null;
          })()
        : null;
    const cleanupAgyScriptFiles =
      cliId === 'agy' ? collectOfficialAgyScriptFiles(home, env, platform).files : [];
    const force =
      !brewInstalled &&
      spec.homebrew.type === 'cask' &&
      Boolean(spec.homebrew.appRelBin && located?.displayPath && located.source !== 'homebrew');

    return {
      mode: 'brew',
      action: brewInstalled ? 'upgrade' : 'install',
      brewType: spec.homebrew.type,
      packageName: spec.homebrew.name,
      brewExecutable: resolvedBrew,
      force,
      migrateFromNpm,
      cleanupAgyScriptFiles,
    };
  }

  if (spec.installMethod === 'npm' && spec.npmPackage) {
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
      installArgs: [...spec.installArgs, '--no-audit', '--no-fund'],
      runner,
    };
  }

  if (spec.installMethod === 'official-script' && cliId === 'agy') {
    return {
      mode: 'official-script',
      platform,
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
    home = homedir(),
    platform = process.platform,
    execPath = process.execPath,
    brewExecutable = undefined,
  } = {},
) {
  const spec = CLI_SPECS[cliId];
  if (!spec) {
    return { mode: 'manual', reason: `Unknown CLI: ${cliId}` };
  }

  const resolvedBrew = brewExecutable !== undefined ? brewExecutable : locateBrewBinary(env, { platform });
  const targetPath = located?.displayPath || located?.executable || '';

  // 1. macOS Homebrew-managed CLI (Formula or Cask)
  if (platform === 'darwin' && spec.homebrew && resolvedBrew) {
    const source = targetPath
      ? detectCliSource(targetPath, located?.executable || targetPath, spec, {
          platform,
          brewExecutable: resolvedBrew,
        })
      : null;
    if (source === 'homebrew' || (!targetPath && isBrewPackageInstalled(spec, resolvedBrew))) {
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

  // 3. Official agy script install location (~/.local/bin/agy or %LOCALAPPDATA%\agy\bin\agy.exe)
  if (cliId === 'agy') {
    if (!targetPath || !isRegularFile(targetPath)) {
      return {
        mode: 'manual',
        reason: 'Antigravity CLI (agy) is not currently installed.',
      };
    }

    const { officialPath, binDir, files } = collectOfficialAgyScriptFiles(home, env, platform);
    if (samePath(targetPath, officialPath, platform)) {
      return {
        mode: 'remove-files',
        dir: binDir,
        files: files.length > 0 ? files : [targetPath],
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const raw = homebrewSpec.type === 'cask' ? data?.version : data?.versions?.stable;
    return extractSemver(raw);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchNpmLatestVersion(pkgName, timeoutMs = 6000) {
  if (!pkgName) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.version === 'string' ? data.version : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function classifyManageFailure(res) {
  const combined = `${res.error || ''}\n${res.stderr || ''}\n${res.stdout || ''}`;
  if (res.timedOut) return 'timeout';
  if (/EACCES|EPERM|EROFS|permission denied|Access is denied/iu.test(combined)) return 'permission';
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network/iu.test(combined)) return 'network';
  return 'failed';
}

export class CliManager {
  constructor(store) {
    this.store = store;
    this.cache = new Map(); // cliId -> { state, detectedAtMs }
    this.jobs = new Map(); // cliId -> { state, startedAt, finishedAt, errorCode, log }
  }

  getCachedStates() {
    const hasBrew = Boolean(locateBrewBinary(process.env));
    const out = {};
    for (const cliId of Object.keys(CLI_SPECS)) {
      const entry = this.cache.get(cliId);
      const spec = CLI_SPECS[cliId];
      const brewManaged = process.platform === 'darwin' && hasBrew && Boolean(spec.homebrew);
      out[cliId] = entry?.state
        ? { ...entry.state, installJob: this.getJob(cliId) }
        : {
            id: cliId,
            name: spec.name,
            ecosystem: spec.ecosystem,
            installed: false,
            version: null,
            latestVersion: null,
            updateAvailable: false,
            executable: null,
            displayPath: '',
            customPath: this.store.config.cliPaths[cliId] || '',
            source: null,
            canAutoInstall: spec.installMethod === 'npm' || spec.installMethod === 'official-script' || brewManaged,
            canAutoUninstall: spec.installMethod === 'npm' || cliId === 'agy' || brewManaged,
            installHint: getInstallHintForPlatform(spec, { hasBrew }),
            checkedAt: null,
            installJob: this.getJob(cliId),
          };
    }
    return out;
  }

  getJob(cliId) {
    return (
      this.jobs.get(cliId) || {
        state: 'idle',
        action: 'install',
        startedAt: null,
        finishedAt: null,
        errorCode: null,
        log: '',
      }
    );
  }

  async detectOne(cliId, { forceRefresh = false, checkLatest = false } = {}) {
    const spec = CLI_SPECS[cliId];
    if (!spec) throw new Error(`Unknown CLI: ${cliId}`);
    const existing = this.cache.get(cliId);
    if (!forceRefresh && existing && Date.now() - existing.detectedAtMs < DETECT_TTL_MS && (!checkLatest || existing.state.latestVersion)) {
      return { ...existing.state, installJob: this.getJob(cliId) };
    }

    const customPath = this.store.config.cliPaths[cliId] || '';
    const located = locateCliBinary(cliId, { customPath });

    let version = null;
    let installed = false;
    let detectError = '';

    if (located) {
      // Run --version in os.tmpdir() with NO API keys (zero per-probe temp dir churn)
      const cleanEnv = { ...process.env };
      for (const k of Object.keys(cleanEnv)) {
        if (/(?:API_KEY|TOKEN|SECRET)/iu.test(k)) delete cleanEnv[k];
      }
      const res = await runChildProcess({
        executable: located.executable,
        args: spec.versionArgs,
        cwd: tmpdir(),
        env: cleanEnv,
        timeoutMs: 12_000,
      });
      const combined = `${res.stdout}\n${res.stderr}`.trim();
      version = extractSemver(combined);
      installed = res.ok || Boolean(version);
      if (!installed) detectError = combined.slice(0, 160) || res.error || 'Version check failed';
    }

    const hasBrew = Boolean(locateBrewBinary(process.env));
    const brewManaged = process.platform === 'darwin' && hasBrew && Boolean(spec.homebrew);

    let latestVersion = existing?.state?.latestVersion || null;
    if (checkLatest) {
      if (brewManaged) {
        latestVersion = (await fetchHomebrewLatestVersion(spec.homebrew)) || latestVersion;
      }
      if (!latestVersion && spec.npmPackage) {
        latestVersion = await fetchNpmLatestVersion(spec.npmPackage);
      }
    }

    const updateAvailable = Boolean(installed && version && latestVersion && compareSemver(latestVersion, version) > 0);
    const state = {
      id: cliId,
      name: spec.name,
      ecosystem: spec.ecosystem,
      installed,
      version,
      latestVersion,
      updateAvailable,
      executable: located?.executable || null,
      displayPath: located?.displayPath || '',
      customPath,
      source: located?.source || null,
      canAutoInstall: spec.installMethod === 'npm' || spec.installMethod === 'official-script' || brewManaged,
      canAutoUninstall: spec.installMethod === 'npm' || cliId === 'agy' || brewManaged,
      installHint: getInstallHintForPlatform(spec, { hasBrew }),
      detectError,
      checkedAt: new Date().toISOString(),
    };

    this.cache.set(cliId, { state, detectedAtMs: Date.now() });
    return { ...state, installJob: this.getJob(cliId) };
  }

  async detectAll({ forceRefresh = false, checkLatest = false } = {}) {
    const ids = Object.keys(CLI_SPECS);
    const results = await Promise.all(ids.map((id) => this.detectOne(id, { forceRefresh, checkLatest })));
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
  startInstallJob(cliId) {
    const spec = CLI_SPECS[cliId];
    if (!spec) throw new Error(`Unknown CLI: ${cliId}`);
    const current = this.jobs.get(cliId);
    if (current?.state === 'running') {
      return current;
    }

    const hasBrew = Boolean(locateBrewBinary(process.env));
    const brewManaged = process.platform === 'darwin' && hasBrew && Boolean(spec.homebrew);

    if (spec.installMethod !== 'npm' && spec.installMethod !== 'official-script' && !brewManaged) {
      const manual = {
        state: 'failed',
        action: 'install',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        errorCode: 'manual_required',
        log: getInstallHintForPlatform(spec, { hasBrew }),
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
    this._executeInstallJob(cliId, spec, job).catch((err) => {
      job.state = 'failed';
      job.finishedAt = new Date().toISOString();
      job.errorCode = 'failed';
      job.log += `\nUnexpected error: ${err?.message || String(err)}`;
    });

    return { ...job };
  }

  async _executeInstallJob(cliId, spec, job) {
    const tempDir = await mkdtemp(join(tmpdir(), `ms-cli-install-${cliId}-`));
    try {
      const cleanEnv = { ...process.env };
      for (const k of Object.keys(cleanEnv)) {
        if (/(?:API_KEY|TOKEN|SECRET)/iu.test(k)) delete cleanEnv[k];
      }

      const customPath = this.store.config.cliPaths[cliId] || '';
      const located = locateCliBinary(cliId, { customPath, env: cleanEnv });
      const plan = planCliInstall(cliId, { located, env: cleanEnv });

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
        if (plan.migrateFromNpm) {
          const npmExec = plan.migrateFromNpm.runner.executable;
          const npmArgs = ['uninstall', '-g', plan.migrateFromNpm.packageName, '--no-audit', '--no-fund'];
          prependPathDir(cleanEnv, dirname(process.execPath), process.platform);
          job.log += `Migrating ${spec.name} from npm to Homebrew...\n`;
          job.log += plan.migrateFromNpm.runner.viaNode
            ? `$ node "${basename(npmExec)}" ${npmArgs.join(' ')}\n`
            : `$ "${basename(npmExec)}" ${npmArgs.join(' ')}\n`;
          await runChildProcess({
            executable: npmExec,
            args: npmArgs,
            cwd: tempDir,
            env: cleanEnv,
            timeoutMs: 300_000,
            onProgress: (_stream, chunk) => {
              if (job.log.length < 32_000) job.log += chunk;
            },
          });
        }
        executable = plan.brewExecutable;
        args = [plan.action];
        if (plan.brewType === 'cask') args.push('--cask');
        if (plan.force) args.push('--force');
        args.push(plan.packageName);
        job.log += `$ brew ${args.join(' ')}\n`;
      } else if (plan.mode === 'npm') {
        executable = plan.runner.executable; // .js executes directly via node (bypasses Windows PowerShell policy)
        args = plan.installArgs;
        prependPathDir(cleanEnv, dirname(process.execPath), process.platform);
        job.log += plan.runner.viaNode
          ? `$ node "${basename(executable)}" ${args.join(' ')}\n`
          : `$ "${basename(executable)}" ${args.join(' ')}\n`;
      } else if (plan.mode === 'official-script') {
        if (process.platform === 'win32') {
          executable = 'powershell.exe';
          args = [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            'irm https://antigravity.google/cli/install.ps1 | iex',
          ];
          job.log += '$ powershell.exe (official Antigravity CLI installer)\n';
        } else {
          executable = 'bash';
          args = ['-lc', 'curl -fsSL https://antigravity.google/cli/install.sh | bash'];
          job.log += '$ bash (official Antigravity CLI installer)\n';
        }
      }

      const res = await runChildProcess({
        executable,
        args,
        cwd: tempDir,
        env: runEnv,
        timeoutMs: 900_000,
        onProgress: (_stream, chunk) => {
          if (job.log.length < 32_000) {
            job.log += chunk;
          }
        },
      });

      if (res.ok) {
        if (plan.mode === 'brew') {
          if (plan.cleanupAgyScriptFiles?.length > 0) {
            for (const oldFile of plan.cleanupAgyScriptFiles) {
              job.log += `Cleaning up legacy script binary: ${oldFile}\n`;
              await rm(oldFile, { force: true }).catch(() => {});
            }
          }
          if (spec.homebrew?.appRelBin) {
            const linkRes = await ensureHomebrewAppBinLink(cliId, spec, plan.brewExecutable);
            if (linkRes.linked && !linkRes.unchanged) {
              job.log += `Linked ${linkRes.linkPath} -> ${linkRes.target}\n`;
            }
          }
        }
        job.state = 'succeeded';
        job.finishedAt = new Date().toISOString();
        job.errorCode = null;
        job.log += '\nInstallation finished. Re-detecting CLI...\n';
        await this.detectOne(cliId, { forceRefresh: true, checkLatest: true });
      } else {
        job.state = 'failed';
        job.finishedAt = new Date().toISOString();
        job.errorCode = classifyManageFailure(res);
        job.log += `\nInstallation failed (exit=${res.exitCode}, code=${job.errorCode}).\n`;
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Starts an isolated background uninstall job for an official CLI.
   * Preserves user config/auth directories (~/.codex, ~/.claude, ~/.gemini/antigravity-cli, etc.).
   */
  startUninstallJob(cliId) {
    const spec = CLI_SPECS[cliId];
    if (!spec) throw new Error(`Unknown CLI: ${cliId}`);
    const current = this.jobs.get(cliId);
    if (current?.state === 'running') {
      return current;
    }

    const hasBrew = Boolean(locateBrewBinary(process.env));
    const brewManaged = process.platform === 'darwin' && hasBrew && Boolean(spec.homebrew);

    if (spec.installMethod !== 'npm' && cliId !== 'agy' && !brewManaged) {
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
      job.log += `\nUnexpected error: ${err?.message || String(err)}`;
    });

    return { ...job };
  }

  async _executeUninstallJob(cliId, spec, job) {
    const tempDir = await mkdtemp(join(tmpdir(), `ms-cli-uninstall-${cliId}-`));
    try {
      const cleanEnv = { ...process.env };
      for (const k of Object.keys(cleanEnv)) {
        if (/(?:API_KEY|TOKEN|SECRET)/iu.test(k)) delete cleanEnv[k];
      }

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
          await rm(filePath, { force: true });
        }
        job.log += 'User configuration and login state were preserved.\n';
        job.log += '\nUninstallation finished. Re-detecting CLI...\n';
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
        executable = plan.runner.executable;
        args = ['uninstall', '-g', plan.packageName, '--no-audit', '--no-fund'];
        prependPathDir(cleanEnv, dirname(process.execPath), process.platform);
        job.log += plan.runner.viaNode
          ? `$ node "${basename(executable)}" ${args.join(' ')}\n`
          : `$ "${basename(executable)}" ${args.join(' ')}\n`;
      } else if (plan.mode === 'brew') {
        runEnv = buildHomebrewEnv(cleanEnv);
        executable = plan.brewExecutable;
        args = plan.brewType === 'cask' ? ['uninstall', '--cask', plan.packageName] : ['uninstall', plan.packageName];
        job.log += `$ brew ${args.join(' ')}\n`;
      }

      const res = await runChildProcess({
        executable,
        args,
        cwd: tempDir,
        env: runEnv,
        timeoutMs: 300_000,
        onProgress: (_stream, chunk) => {
          if (job.log.length < 32_000) {
            job.log += chunk;
          }
        },
      });

      if (res.ok) {
        if (plan.mode === 'brew' && spec.homebrew?.appRelBin) {
          const unlinkRes = await cleanupHomebrewAppBinLink(cliId, spec, plan.brewExecutable);
          if (unlinkRes.removed) {
            job.log += `Removed symlink ${unlinkRes.linkPath}\n`;
          }
        }
        job.log += '\nUninstallation finished. Re-detecting CLI...\n';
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
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
