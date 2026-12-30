/**
 * Unified release packer for Model_Scheduler (AGY + DSH + OpenCode + Codex + Pi + Hermes).
 * Produces:
 *   - dist/plugin/ + dist/model-scheduler-plugin.zip
 *   - dist/dsh/ + dist/dsh-model-scheduler-<dshVersion>.tgz
 *   - dist/opencode/ + dist/opencode-model-scheduler-<opencodeVersion>.tgz
 *   - dist/codex/ + dist/codex-marketplace/ + dist/codex-model-scheduler-<codexVersion>.zip
 *   - dist/pi/ + dist/pi-model-scheduler-<piVersion>.tgz
 *   - dist/hermes/ + dist/hermes-model-scheduler-<hermesVersion>.zip
 *   - dist/SHA256SUMS.txt (unified checksums for all release artifacts)
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createZipFromDirectory } from '#agy/zip-util.mjs';
import { verifyAgyBoundary } from '#compliance/verify-agy-boundary.mjs';
import { verifyCodexBoundary } from '#compliance/verify-codex-boundary.mjs';
import { verifyDshBoundary } from '#compliance/verify-dsh-boundary.mjs';
import { verifyHermesBoundary } from '#compliance/verify-hermes-boundary.mjs';
import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyOpencodeBoundary } from '#compliance/verify-opencode-boundary.mjs';
import { verifyPiBoundary } from '#compliance/verify-pi-boundary.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const dshOnly = process.argv.includes('--dsh-only');
const opencodeOnly = process.argv.includes('--opencode-only');
const codexOnly = process.argv.includes('--codex-only');
const piOnly = process.argv.includes('--pi-only');
const hermesOnly = process.argv.includes('--hermes-only');

const selectedOnlyFlags = [dshOnly, opencodeOnly, codexOnly, piOnly, hermesOnly].filter(Boolean).length;
if (selectedOnlyFlags > 1) {
  throw new Error('Pass at most one of --dsh-only, --opencode-only, --codex-only, --pi-only, or --hermes-only.');
}

async function sha256File(filePath) {
  const buf = await readFile(filePath);
  return {
    bytes: buf.byteLength,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

function runNodeScript(relScript, args = []) {
  execFileSync(process.execPath, [join(rootDir, relScript), ...args], {
    cwd: rootDir,
    stdio: 'inherit',
  });
}

async function pruneOldArtifacts(pattern) {
  if (!existsSync(distDir)) return;
  const entries = await readdir(distDir);
  for (const name of entries) {
    if (pattern.test(name)) {
      await rm(join(distDir, name), { force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

function packNpmTarball(targetDistDir) {
  const args = ['pack', '--pack-destination', '..', '--json'];
  let out = '';
  const npmExecPath = process.env.npm_execpath || '';
  if (npmExecPath && existsSync(npmExecPath) && /npm-cli\.c?m?js$/iu.test(npmExecPath)) {
    out = execFileSync(process.execPath, [npmExecPath, ...args], {
      cwd: targetDistDir,
      encoding: 'utf8',
    });
  } else {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    out = execFileSync(npmCmd, args, {
      cwd: targetDistDir,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
  }
  const trimmed = String(out || '').trim();
  const arrStart = trimmed.indexOf('[');
  const parsed = JSON.parse(arrStart >= 0 ? trimmed.slice(arrStart) : trimmed);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!entry?.filename) {
    throw new Error(`npm pack did not report output filename: ${trimmed}`);
  }
  return entry.filename;
}

async function main() {
  const checksumEntries = [];
  const runAll = selectedOnlyFlags === 0;

  if (runAll) {
    runNodeScript('scripts/build.mjs', ['--pack']);
    const agyZipName = 'model-scheduler-plugin.zip';
    const agyZipPath = join(distDir, agyZipName);
    const boundary = await verifyAgyBoundary({ distPluginDir: join(distDir, 'plugin') });
    const agyMeta = await sha256File(agyZipPath);
    checksumEntries.push({ name: agyZipName, ...agyMeta, note: `AGY boundary OK (${boundary.scannedFiles} files)` });
  }

  if (runAll || dshOnly) {
    runNodeScript('adapters/dsh/scripts/build.mjs');
    const dshDistDir = join(distDir, 'dsh');
    const dshPkg = JSON.parse(await readFile(join(dshDistDir, 'package.json'), 'utf8'));
    await pruneOldArtifacts(/^dsh-model-scheduler-.*\.tgz$/u);

    await verifyLocales({
      coreDir: join(rootDir, 'packages', 'ui', 'src', 'locales-core'),
      overlayDir: join(rootDir, 'adapters', 'dsh', 'src', 'client', 'locales-overlay'),
    });
    await verifyStyleRules({
      cssPaths: [
        join(rootDir, 'adapters', 'dsh', 'src', 'client', 'styles', 'tokens.css'),
        join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'),
        join(rootDir, 'adapters', 'dsh', 'src', 'client', 'styles', 'adapter.css'),
      ],
      clientDirs: [join(rootDir, 'packages', 'ui', 'src'), join(rootDir, 'adapters', 'dsh', 'src', 'client')],
    });

    const dshBoundary = await verifyDshBoundary({ distDshDir: dshDistDir });
    const dshTgzName = packNpmTarball(dshDistDir);
    const dshMeta = await sha256File(join(distDir, dshTgzName));
    checksumEntries.push({
      name: dshTgzName,
      ...dshMeta,
      note: `DSH bundle v${dshPkg.version} (${dshBoundary.scannedFiles} files OK)`,
    });
  }

  if (runAll || opencodeOnly) {
    runNodeScript('adapters/opencode/scripts/build.mjs');
    const ocDistDir = join(distDir, 'opencode');
    const ocPkg = JSON.parse(await readFile(join(ocDistDir, 'package.json'), 'utf8'));
    await pruneOldArtifacts(/^opencode-model-scheduler-.*\.tgz$/u);

    const ocBoundary = await verifyOpencodeBoundary({ distOpencodeDir: ocDistDir });
    const ocTgzName = packNpmTarball(ocDistDir);
    const ocMeta = await sha256File(join(distDir, ocTgzName));
    checksumEntries.push({
      name: ocTgzName,
      ...ocMeta,
      note: `OpenCode bundle v${ocPkg.version} (${ocBoundary.scannedFiles} files OK)`,
    });
  }

  if (runAll || codexOnly) {
    runNodeScript('adapters/codex/scripts/build.mjs');
    const cxMarketplaceDir = join(distDir, 'codex-marketplace');
    const cxPluginDir = join(cxMarketplaceDir, 'plugins', 'model-scheduler');
    const cxPkg = JSON.parse(await readFile(join(cxPluginDir, 'plugin.json'), 'utf8'));
    const cxZipName = `codex-model-scheduler-${cxPkg.version}.zip`;
    const cxZipPath = join(distDir, cxZipName);
    await pruneOldArtifacts(/^codex-model-scheduler-.*\.zip$/u);

    const cxBoundary = await verifyCodexBoundary({
      distCodexDir: cxPluginDir,
      marketplaceDir: cxMarketplaceDir,
    });
    await createZipFromDirectory(cxMarketplaceDir, cxZipPath);
    const cxMeta = await sha256File(cxZipPath);
    checksumEntries.push({
      name: cxZipName,
      ...cxMeta,
      note: `Codex marketplace v${cxPkg.version} (${cxBoundary.scannedFiles} files OK)`,
    });
  }

  if (runAll || piOnly) {
    runNodeScript('adapters/pi/scripts/build.mjs');
    const piDistDir = join(distDir, 'pi');
    const piPkg = JSON.parse(await readFile(join(piDistDir, 'package.json'), 'utf8'));
    await pruneOldArtifacts(/^pi-model-scheduler-.*\.tgz$/u);

    const piBoundary = await verifyPiBoundary({ distPiDir: piDistDir });
    const piTgzName = packNpmTarball(piDistDir);
    const piMeta = await sha256File(join(distDir, piTgzName));
    checksumEntries.push({
      name: piTgzName,
      ...piMeta,
      note: `Pi bundle v${piPkg.version} (${piBoundary.scannedFiles} files OK)`,
    });
  }

  if (runAll || hermesOnly) {
    runNodeScript('adapters/hermes/scripts/build.mjs');
    const hermesDistDir = join(distDir, 'hermes');
    const hermesYaml = await readFile(join(hermesDistDir, 'plugin.yaml'), 'utf8');
    const hermesVersion = /^version:\s*["']?([^"'\r\n]+)["']?/mu.exec(hermesYaml)?.[1]?.trim() || '0.0.0';
    const hermesZipName = `hermes-model-scheduler-${hermesVersion}.zip`;
    const hermesZipPath = join(distDir, hermesZipName);
    await pruneOldArtifacts(/^hermes-model-scheduler-.*\.zip$/u);

    const hermesBoundary = await verifyHermesBoundary({ distHermesDir: hermesDistDir });
    await createZipFromDirectory(hermesDistDir, hermesZipPath);
    const hermesMeta = await sha256File(hermesZipPath);
    checksumEntries.push({
      name: hermesZipName,
      ...hermesMeta,
      note: `Hermes bundle v${hermesVersion} (${hermesBoundary.scannedFiles} files OK)`,
    });
  }

  if (runAll) {
    for (const stale of ['SHA256SUMS.dsh.txt', 'SHA256SUMS.opencode.txt', 'SHA256SUMS.codex.txt', 'SHA256SUMS.pi.txt', 'SHA256SUMS.hermes.txt']) {
      await rm(join(distDir, stale), { force: true });
    }
    const sumsContent = `${checksumEntries.map((e) => `${e.sha256}  ${e.name}`).join('\n')}\n`;
    await writeFile(join(distDir, 'SHA256SUMS.txt'), sumsContent, 'utf8');
  } else {
    const target = dshOnly
      ? { file: 'SHA256SUMS.dsh.txt', re: /^dsh-model-scheduler-.*\.tgz$/u }
      : opencodeOnly
        ? { file: 'SHA256SUMS.opencode.txt', re: /^opencode-model-scheduler-.*\.tgz$/u }
        : codexOnly
          ? { file: 'SHA256SUMS.codex.txt', re: /^codex-model-scheduler-.*\.zip$/u }
          : piOnly
            ? { file: 'SHA256SUMS.pi.txt', re: /^pi-model-scheduler-.*\.tgz$/u }
            : { file: 'SHA256SUMS.hermes.txt', re: /^hermes-model-scheduler-.*\.zip$/u };
    const entry = checksumEntries[0];
    await writeFile(join(distDir, target.file), `${entry.sha256}  ${entry.name}\n`, 'utf8');

    const unifiedPath = join(distDir, 'SHA256SUMS.txt');
    if (existsSync(unifiedPath)) {
      const existingLines = (await readFile(unifiedPath, 'utf8'))
        .split(/\r?\n/u)
        .filter((line) => line.trim().length > 0);
      const kept = existingLines.filter((line) => {
        const m = /^[0-9a-f]{64}\s+\*?(.+)$/iu.exec(line.trim());
        return m ? !target.re.test(m[1].trim()) : true;
      });
      kept.push(`${entry.sha256}  ${entry.name}`);
      await writeFile(unifiedPath, `${kept.join('\n')}\n`, 'utf8');
    }
  }

  console.log('\nUnified Pack Summary:');
  for (const e of checksumEntries) {
    console.log(`  - ${e.name} (${(e.bytes / 1024).toFixed(1)} KiB) SHA-256: ${e.sha256} [${e.note}]`);
  }
  if (runAll) {
    console.log('  - dist/SHA256SUMS.txt updated with AGY, DSH, OpenCode, Codex, Pi, and Hermes artifacts.');
  }
}

await main();
