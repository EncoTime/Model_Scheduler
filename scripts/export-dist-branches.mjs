/**
 * Clean orphan distribution branch exporter (Option A) for Model_Scheduler.
 * Stages completely isolated runtime trees for:
 *   - dist/agy      -> exact dist/plugin/ contents (validated with verifyAgyBoundary)
 *   - dist/dsh      -> exact standalone dist/dsh/ contents (validated with verifyDshBoundary, zero workspace:* deps)
 *   - dist/opencode -> exact standalone dist/opencode/ contents (validated with verifyOpencodeBoundary)
 *   - dist/codex    -> exact standalone dist/codex-marketplace/ contents (validated with verifyCodexBoundary)
 *   - dist/pi       -> exact standalone dist/pi/ contents (validated with verifyPiBoundary)
 *   - dist/hermes   -> exact standalone dist/hermes/ contents (validated with verifyHermesBoundary)
 *
 * Defaults to --dry-run. Never pushes unless --push is explicitly passed.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyAgyBoundary } from '#compliance/verify-agy-boundary.mjs';
import { verifyCodexBoundary } from '#compliance/verify-codex-boundary.mjs';
import { verifyDshBoundary } from '#compliance/verify-dsh-boundary.mjs';
import { verifyHermesBoundary } from '#compliance/verify-hermes-boundary.mjs';
import { verifyOpencodeBoundary } from '#compliance/verify-opencode-boundary.mjs';
import { verifyPiBoundary } from '#compliance/verify-pi-boundary.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');

function parseArgs(argv) {
  let target = 'all';
  let commit = false;
  let push = false;
  let dryRun = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) {
      target = argv[++i];
    } else if (a === '--commit') {
      commit = true;
      dryRun = false;
    } else if (a === '--push') {
      push = true;
      commit = true;
      dryRun = false;
    } else if (a === '--dry-run') {
      dryRun = true;
      commit = false;
      push = false;
    }
  }
  if (!['agy', 'dsh', 'opencode', 'codex', 'pi', 'hermes', 'all'].includes(target)) {
    throw new Error(`Invalid --target "${target}". Expected agy, dsh, opencode, codex, pi, hermes, or all.`);
  }
  return { target, dryRun, commit, push };
}

async function countFiles(dir) {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += await countFiles(full);
    else total += 1;
  }
  return total;
}

function assertNoWorkspaceDeps(pkg, label = 'package.json') {
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkg?.[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec === 'string' && spec.trim().startsWith('workspace:')) {
        throw new Error(`Forbidden workspace dependency in ${label}: ${field}.${name}=${spec}`);
      }
    }
  }
}

async function stageAgyTree(stageDir) {
  const srcDir = join(distDir, 'plugin');
  if (!existsSync(join(srcDir, 'plugin.json'))) {
    throw new Error('dist/plugin/plugin.json not found. Run npm run pack:all first.');
  }
  await cp(srcDir, stageDir, { recursive: true, force: true });
  const boundary = await verifyAgyBoundary({ distPluginDir: stageDir });
  const manifest = JSON.parse(await readFile(join(stageDir, 'plugin.json'), 'utf8'));
  const fileCount = await countFiles(stageDir);
  return { branch: 'dist/agy', version: manifest.version, fileCount, boundaryScanned: boundary.scannedFiles };
}

async function stageDshTree(stageDir) {
  const srcDir = join(distDir, 'dsh');
  if (!existsSync(join(srcDir, 'package.json'))) {
    throw new Error('dist/dsh/package.json not found. Run npm run pack:all first.');
  }
  await cp(srcDir, stageDir, { recursive: true, force: true });
  const boundary = await verifyDshBoundary({ distDshDir: stageDir });
  const pkg = JSON.parse(await readFile(join(stageDir, 'package.json'), 'utf8'));
  assertNoWorkspaceDeps(pkg, 'dist/dsh package.json');
  const fileCount = await countFiles(stageDir);
  return { branch: 'dist/dsh', name: pkg.name, version: pkg.version, fileCount, boundaryScanned: boundary.scannedFiles };
}

async function stageOpencodeTree(stageDir) {
  const srcDir = join(distDir, 'opencode');
  if (!existsSync(join(srcDir, 'package.json'))) {
    throw new Error('dist/opencode/package.json not found. Run npm run pack:all first.');
  }
  await cp(srcDir, stageDir, { recursive: true, force: true });
  const boundary = await verifyOpencodeBoundary({ distOpencodeDir: stageDir });
  const pkg = JSON.parse(await readFile(join(stageDir, 'package.json'), 'utf8'));
  assertNoWorkspaceDeps(pkg, 'dist/opencode package.json');
  const fileCount = await countFiles(stageDir);
  return { branch: 'dist/opencode', name: pkg.name, version: pkg.version, fileCount, boundaryScanned: boundary.scannedFiles };
}

async function stageCodexTree(stageDir) {
  const srcDir = join(distDir, 'codex-marketplace');
  const pluginDir = join(srcDir, 'plugins', 'model-scheduler');
  if (!existsSync(join(pluginDir, 'plugin.json'))) {
    throw new Error('dist/codex-marketplace/plugins/model-scheduler/plugin.json not found. Run npm run pack:all first.');
  }
  await cp(srcDir, stageDir, { recursive: true, force: true });
  const boundary = await verifyCodexBoundary({
    distCodexDir: join(stageDir, 'plugins', 'model-scheduler'),
    marketplaceDir: stageDir,
  });
  const pj = JSON.parse(await readFile(join(stageDir, 'plugins', 'model-scheduler', 'plugin.json'), 'utf8'));
  const fileCount = await countFiles(stageDir);
  return { branch: 'dist/codex', name: pj.name, version: pj.version, fileCount, boundaryScanned: boundary.scannedFiles };
}

async function stagePiTree(stageDir) {
  const srcDir = join(distDir, 'pi');
  if (!existsSync(join(srcDir, 'package.json'))) {
    throw new Error('dist/pi/package.json not found. Run npm run pack:all first.');
  }
  await cp(srcDir, stageDir, { recursive: true, force: true });
  const boundary = await verifyPiBoundary({ distPiDir: stageDir });
  const pkg = JSON.parse(await readFile(join(stageDir, 'package.json'), 'utf8'));
  assertNoWorkspaceDeps(pkg, 'dist/pi package.json');
  const fileCount = await countFiles(stageDir);
  return { branch: 'dist/pi', name: pkg.name, version: pkg.version, fileCount, boundaryScanned: boundary.scannedFiles };
}

async function stageHermesTree(stageDir) {
  const srcDir = join(distDir, 'hermes');
  if (!existsSync(join(srcDir, 'plugin.yaml'))) {
    throw new Error('dist/hermes/plugin.yaml not found. Run npm run pack:all first.');
  }
  await cp(srcDir, stageDir, { recursive: true, force: true });
  const boundary = await verifyHermesBoundary({ distHermesDir: stageDir });
  const yaml = await readFile(join(stageDir, 'plugin.yaml'), 'utf8');
  const version = /^version:\s*["']?([^"'\r\n]+)["']?/mu.exec(yaml)?.[1]?.trim() || '';
  const fileCount = await countFiles(stageDir);
  return { branch: 'dist/hermes', name: 'model-scheduler', version, fileCount, boundaryScanned: boundary.scannedFiles };
}

export function commitOrphanBranch(branch, stageDir, version, { push = false, expectedFileCount = null, targetRepoDir = rootDir } = {}) {
  const env = { ...process.env };
  const strippedGitVars = new Set([
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ]);
  for (const key of Object.keys(env)) {
    if (strippedGitVars.has(process.platform === 'win32' ? key.toUpperCase() : key)) {
      delete env[key];
    }
  }
  const commitEnv = {
    ...env,
    GIT_AUTHOR_NAME: env.GIT_AUTHOR_NAME || 'Model Scheduler Bot',
    GIT_AUTHOR_EMAIL: env.GIT_AUTHOR_EMAIL || 'noreply@encotime.com',
    GIT_COMMITTER_NAME: env.GIT_COMMITTER_NAME || 'Model Scheduler Bot',
    GIT_COMMITTER_EMAIL: env.GIT_COMMITTER_EMAIL || 'noreply@encotime.com',
  };
  const tmpGit = join(stageDir, '.git');
  execFileSync('git', ['-c', 'core.excludesFile=', '-c', 'core.autocrlf=false', 'init', '--initial-branch', branch], {
    cwd: stageDir,
    env,
    stdio: 'inherit',
  });
  execFileSync('git', ['-c', 'core.excludesFile=', '-c', 'core.autocrlf=false', 'add', '-f', '-A'], {
    cwd: stageDir,
    env,
    stdio: 'inherit',
  });
  execFileSync(
    'git',
    ['-c', 'core.excludesFile=', '-c', 'core.autocrlf=false', 'commit', '--no-verify', '--no-gpg-sign', '-m', `dist(${branch}): export v${version}`],
    { cwd: stageDir, env: commitEnv, stdio: 'inherit' },
  );
  if (Number.isInteger(expectedFileCount)) {
    const trackedOut = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], {
      cwd: stageDir,
      env,
      encoding: 'utf8',
    });
    const trackedCount = trackedOut.split(/\r?\n/u).filter(Boolean).length;
    if (trackedCount !== expectedFileCount) {
      throw new Error(`Committed tree mismatch for ${branch}: tracked ${trackedCount} files !== staged ${expectedFileCount} files.`);
    }
  }
  execFileSync('git', ['fetch', '--force', tmpGit, `+${branch}:refs/heads/${branch}`], {
    cwd: targetRepoDir,
    env,
    stdio: 'inherit',
  });
  if (push) {
    let hasRemoteRef = false;
    try {
      execFileSync('git', ['rev-parse', '--verify', `refs/remotes/origin/${branch}`], {
        cwd: targetRepoDir,
        env,
        stdio: 'ignore',
      });
      hasRemoteRef = true;
    } catch {
      hasRemoteRef = false;
    }
    if (!hasRemoteRef) {
      try {
        execFileSync('git', ['fetch', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`], {
          cwd: targetRepoDir,
          env,
          stdio: 'ignore',
        });
      } catch {
        // remote branch may not exist yet on first push
      }
    }
    execFileSync('git', ['push', '--force-with-lease', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], {
      cwd: targetRepoDir,
      env,
      stdio: 'inherit',
    });
  }
}

async function main() {
  const { target, dryRun, commit, push } = parseArgs(process.argv.slice(2));
  const rootPkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
  const rootVersion = String(rootPkg.version || '').trim();
  const targets = target === 'all' ? ['agy', 'dsh', 'opencode', 'codex', 'pi', 'hermes'] : [target];
  const scratchRoot = await mkdtemp(join(tmpdir(), 'ms-dist-export-'));

  try {
    for (const t of targets) {
      const stageDir = join(scratchRoot, t);
      await mkdir(stageDir, { recursive: true });
      const info =
        t === 'agy'
          ? await stageAgyTree(stageDir)
          : t === 'dsh'
            ? await stageDshTree(stageDir)
            : t === 'opencode'
              ? await stageOpencodeTree(stageDir)
              : t === 'codex'
                ? await stageCodexTree(stageDir)
                : t === 'pi'
                  ? await stagePiTree(stageDir)
                  : await stageHermesTree(stageDir);
      if (info.version !== rootVersion) {
        throw new Error(
          `Version mismatch for ${info.branch}: staged v${info.version} !== root package.json v${rootVersion}. Run npm run pack:all first.`,
        );
      }
      if (dryRun) {
        console.log(
          `[dry-run] Validated ${info.branch} tree: v${info.version} (${info.fileCount} files` +
            (info.boundaryScanned ? `, boundary ${info.boundaryScanned} files OK` : ', zero workspace:* deps') +
            ')',
        );
      } else if (commit) {
        commitOrphanBranch(info.branch, stageDir, info.version, { push, expectedFileCount: info.fileCount });
        console.log(`Updated branch ${info.branch} (v${info.version}, ${info.fileCount} files)${push ? ' and pushed.' : ' locally.'}`);
      }
    }
  } finally {
    await rm(scratchRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

import { isSameEntryPath } from '#core/runners/base.mjs';
if (isSameEntryPath(import.meta.url, process.argv[1])) {
  await main();
}
