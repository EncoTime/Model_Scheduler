/**
 * Build & Deploy Pipeline for Model_Scheduler.
 * - Bundles src/server/index.mjs into a standalone single ESM file (zero runtime node_modules)
 * - Bundles src/ui/app.js + styles.css + index.html into a single CSP-compliant app.html
 * - Copies plugin/ metadata, subagents, and on-demand skill into dist/plugin/
 * - With --deploy, atomically syncs dist/plugin/ to ~/.gemini/config/plugins/model-scheduler/
 *   without touching ${PLUGIN_DATA} (config.json / secrets.json).
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import * as esbuild from 'esbuild';

const execFileAsync = promisify(execFile);
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const distPluginDir = join(distDir, 'plugin');
const deployTargetDir = join(homedir(), '.gemini', 'config', 'plugins', 'model-scheduler');

async function validateVersionParity() {
  const pkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
  const expected = String(pkg.version ?? '').trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(expected)) {
    throw new Error(`Invalid SemVer version in package.json: "${expected}"`);
  }
  const manifest = JSON.parse(await readFile(join(rootDir, 'plugin', 'plugin.json'), 'utf8'));
  const serverSrc = await readFile(join(rootDir, 'src', 'server', 'index.mjs'), 'utf8');
  const storeSrc = await readFile(join(rootDir, 'src', 'server', 'store.mjs'), 'utf8');
  const diagSrc = await readFile(join(rootDir, 'src', 'server', 'diagnostics.mjs'), 'utf8');
  const uiHtml = await readFile(join(rootDir, 'src', 'ui', 'index.html'), 'utf8');
  const uiJs = await readFile(join(rootDir, 'src', 'ui', 'app.js'), 'utf8');

  const serverVer = /export const PLUGIN_VERSION = '([^']+)'/u.exec(serverSrc)?.[1] || '';
  const storeVer = /exportSafeConfig\(pluginVersion = '([^']+)'\)/u.exec(storeSrc)?.[1] || '';
  const diagVer = /pluginVersion = '([^']+)'/u.exec(diagSrc)?.[1] || '';
  const htmlVer = /id="plugin-version">v([^<]+)</u.exec(uiHtml)?.[1] || '';
  const appVer = /new App\(\{\s*name:\s*'Model_Scheduler',\s*version:\s*'([^']+)'/u.exec(uiJs)?.[1] || '';

  const mismatches = [];
  if (manifest.version !== expected) mismatches.push(`plugin/plugin.json (${manifest.version})`);
  if (serverVer !== expected) mismatches.push(`src/server/index.mjs (${serverVer})`);
  if (storeVer !== expected) mismatches.push(`src/server/store.mjs (${storeVer})`);
  if (diagVer !== expected) mismatches.push(`src/server/diagnostics.mjs (${diagVer})`);
  if (htmlVer !== expected) mismatches.push(`src/ui/index.html (${htmlVer})`);
  if (appVer !== expected) mismatches.push(`src/ui/app.js (${appVer})`);

  if (mismatches.length > 0) {
    throw new Error(`Version parity check failed (package.json=${expected}): ${mismatches.join(', ')}`);
  }
  return expected;
}

async function validateLocales() {
  const localesDir = join(rootDir, 'src', 'ui', 'locales');
  const index = JSON.parse(await readFile(join(localesDir, 'index.json'), 'utf8'));
  const langIds = index.languages.map((l) => l.id);
  const baseDict = JSON.parse(await readFile(join(localesDir, 'zh.json'), 'utf8'));
  const baseKeys = Object.keys(baseDict);
  const errors = [];

  for (const lang of langIds) {
    const dict = JSON.parse(await readFile(join(localesDir, `${lang}.json`), 'utf8'));
    for (const k of baseKeys) {
      if (!(k in dict) || typeof dict[k] !== 'string' || !dict[k].trim()) {
        errors.push(`${lang}.json missing/empty key "${k}"`);
      } else {
        const expVars = [...new Set((baseDict[k].match(/\{[A-Za-z0-9_]+\}/gu) || []))].sort().join(',');
        const gotVars = [...new Set((dict[k].match(/\{[A-Za-z0-9_]+\}/gu) || []))].sort().join(',');
        if (expVars !== gotVars) {
          errors.push(`${lang}.json["${k}"] placeholder mismatch (expected "${expVars}", got "${gotVars}")`);
        }
      }
    }
    for (const k of Object.keys(dict)) {
      if (!(k in baseDict)) errors.push(`${lang}.json has extra key "${k}"`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`Locale validation failed:\n  - ${errors.slice(0, 20).join('\n  - ')}`);
  }
  return { langCount: langIds.length, keyCount: baseKeys.length };
}

async function buildUiHtml() {
  const jsBuild = await esbuild.build({
    entryPoints: [join(rootDir, 'src', 'ui', 'app.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    write: false,
  });

  const jsCode = jsBuild.outputFiles[0].text.replace(/<\/script/giu, '<\\/script');
  const cssCode = await readFile(join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');
  const template = await readFile(join(rootDir, 'src', 'ui', 'index.html'), 'utf8');

  const html = template
    .replace('/* __INLINE_CSS__ */', () => cssCode)
    .replace('/* __INLINE_JS__ */', () => jsCode);

  const outUiDir = join(distPluginDir, 'ui');
  await mkdir(outUiDir, { recursive: true });
  await writeFile(join(outUiDir, 'app.html'), html, 'utf8');
  return Buffer.byteLength(html, 'utf8');
}

async function buildServerBundle() {
  const outServerDir = join(distPluginDir, 'server');
  await mkdir(outServerDir, { recursive: true });

  await esbuild.build({
    entryPoints: [join(rootDir, 'src', 'server', 'index.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    outfile: join(outServerDir, 'index.mjs'),
    banner: {
      js: 'import { createRequire as __msCreateRequire } from "node:module"; const require = __msCreateRequire(import.meta.url);',
    },
    minify: false,
    sourcemap: false,
  });
}

async function copyPluginAssets() {
  await cp(join(rootDir, 'plugin'), distPluginDir, { recursive: true, force: true });
  // Include README & LICENSE in the packaged plugin bundle for Antigravity Plugin UI / Marketplace
  for (const docFile of ['README.md', 'README.zh-CN.md']) {
    const raw = await readFile(join(rootDir, docFile), 'utf8');
    const adjusted = raw.replace(/\.\/plugin\/assets\//gu, './assets/');
    await writeFile(join(distPluginDir, docFile), adjusted, 'utf8');
  }
  await cp(join(rootDir, 'LICENSE'), join(distPluginDir, 'LICENSE'), { force: true });
  // Keep plugin.json version synchronized with package.json
  const pkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
  const manifestPath = join(distPluginDir, 'plugin.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.version = pkg.version;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

async function deployBundle() {
  // Copy in-place without rmdir on the live plugin root, because Antigravity holds
  // a directory watch/cwd handle on Windows while the MCP server is active.
  await mkdir(deployTargetDir, { recursive: true });
  await cp(distPluginDir, deployTargetDir, { recursive: true, force: true });
}

async function packReleaseAssets() {
  const zipName = 'model-scheduler-plugin.zip';
  const zipPath = join(distDir, zipName);
  await rm(zipPath, { force: true });

  if (process.platform === 'win32') {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Compress-Archive -Path '${join(distPluginDir, '*').replace(/'/gu, "''")}' -DestinationPath '${zipPath.replace(/'/gu, "''")}' -Force`,
      ],
      { windowsHide: true },
    );
  } else {
    await execFileAsync('zip', ['-rq', zipPath, '.'], { cwd: distPluginDir });
  }

  const zipBuf = await readFile(zipPath);
  const sha256 = createHash('sha256').update(zipBuf).digest('hex');
  const sumsPath = join(distDir, 'SHA256SUMS.txt');
  await writeFile(sumsPath, `${sha256}  ${zipName}\n`, 'utf8');
  console.log(`Packed GitHub Release asset -> ${zipPath}`);
  console.log(`  SHA-256: ${sha256}`);
}

async function main() {
  const shouldDeploy = process.argv.includes('--deploy');
  const shouldPack = process.argv.includes('--pack');
  const version = await validateVersionParity();
  const localeStats = await validateLocales();
  await rm(distPluginDir, { recursive: true, force: true });
  await mkdir(distPluginDir, { recursive: true });

  const [uiBytes] = await Promise.all([buildUiHtml(), buildServerBundle(), copyPluginAssets()]);

  console.log(`Validated version -> v${version} (package.json / plugin.json / server / UI synced)`);
  console.log(`Validated locales -> ${localeStats.langCount} languages x ${localeStats.keyCount} keys (0 missing)`);
  console.log(`Built Model_Scheduler plugin bundle -> ${distPluginDir}`);
  console.log(`  UI single-file size: ${(uiBytes / 1024).toFixed(1)} KiB`);

  if (shouldDeploy) {
    await deployBundle();
    console.log(`Deployed Model_Scheduler plugin -> ${deployTargetDir}`);
    console.log('  Tip: If Antigravity is already running, restart/refresh the plugin MCP server from Plugins UI to load the new bundle.');
  }
  if (shouldPack) {
    await packReleaseAssets();
  }
}

main().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
