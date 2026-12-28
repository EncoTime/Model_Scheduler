/**
 * Unified release packer for Model_Scheduler (AGY + DSH).
 * Produces:
 *   - dist/plugin/ + dist/model-scheduler-plugin.zip
 *   - dist/dsh/ + dist/dsh-model-scheduler-<dshVersion>.tgz
 *   - dist/SHA256SUMS.txt (unified checksums for all release artifacts)
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyAgyBoundary } from '#compliance/verify-agy-boundary.mjs';
import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const dshOnly = process.argv.includes('--dsh-only');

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

function packDshTarball(dshDistDir) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const out = execFileSync(npmCmd, ['pack', '--pack-destination', distDir, '--json'], {
    cwd: dshDistDir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  const parsed = JSON.parse(out);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!entry?.filename) {
    throw new Error(`npm pack did not report output filename: ${out}`);
  }
  return entry.filename;
}

async function main() {
  const checksumEntries = [];

  if (!dshOnly) {
    runNodeScript('scripts/build.mjs', ['--pack']);
    const agyZipName = 'model-scheduler-plugin.zip';
    const agyZipPath = join(distDir, agyZipName);
    const boundary = await verifyAgyBoundary({ distPluginDir: join(distDir, 'plugin') });
    const agyMeta = await sha256File(agyZipPath);
    checksumEntries.push({ name: agyZipName, ...agyMeta, note: `AGY boundary OK (${boundary.scannedFiles} files)` });
  }

  runNodeScript('adapters/dsh/scripts/build.mjs');
  const dshDistDir = join(distDir, 'dsh');
  const dshPkg = JSON.parse(await readFile(join(dshDistDir, 'package.json'), 'utf8'));
  const oldTgzPath = join(distDir, `${dshPkg.name}-${dshPkg.version}.tgz`);
  if (existsSync(oldTgzPath)) await rm(oldTgzPath, { force: true });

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

  const dshTgzName = packDshTarball(dshDistDir);
  const dshMeta = await sha256File(join(distDir, dshTgzName));
  checksumEntries.push({ name: dshTgzName, ...dshMeta, note: `DSH bundle v${dshPkg.version}` });

  if (!dshOnly) {
    const sumsContent = `${checksumEntries.map((e) => `${e.sha256}  ${e.name}`).join('\n')}\n`;
    await writeFile(join(distDir, 'SHA256SUMS.txt'), sumsContent, 'utf8');
  } else {
    const sumsPath = join(distDir, 'SHA256SUMS.dsh.txt');
    await writeFile(sumsPath, `${dshMeta.sha256}  ${dshTgzName}\n`, 'utf8');
  }

  console.log('\nUnified Pack Summary:');
  for (const e of checksumEntries) {
    console.log(`  - ${e.name} (${(e.bytes / 1024).toFixed(1)} KiB) SHA-256: ${e.sha256} [${e.note}]`);
  }
  if (!dshOnly) {
    console.log('  - dist/SHA256SUMS.txt updated with both AGY and DSH artifacts.');
  }
}

await main();
