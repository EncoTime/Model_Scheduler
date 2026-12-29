/**
 * Build & Deploy Pipeline for Model_Scheduler.
 * - Bundles src/server/index.mjs into a standalone single ESM file (zero runtime node_modules)
 * - Bundles adapters/agy/src/ui/app.js + layered CSS + index.html into a single CSP-compliant app.html
 * - Copies plugin/ metadata, subagents, and on-demand skill into dist/plugin/
 * - With --deploy, atomically syncs dist/plugin/ to ~/.gemini/config/plugins/model-scheduler/
 *   without touching ${PLUGIN_DATA} (config.json / secrets.json).
 */

import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

import {
  createZipFromDirectory,
  DEFAULT_MAX_ZIP_ENTRIES,
  DEFAULT_MAX_ZIP_TOTAL_BYTES,
} from '#agy/zip-util.mjs';
import { hasCustomTriggers, resolveOrchestratorYieldForMode, syncSkillTriggers } from '#agy/triggers.mjs';
import { copyTreeWithRetry, MAX_UPDATE_ARCHIVE_BYTES, pathsOverlap } from '#agy/updater.mjs';
import { verifyAgyBoundary } from '#compliance/verify-agy-boundary.mjs';
import { verifyLocales } from '#compliance/verify-locales.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const distPluginDir = join(distDir, 'plugin');
const deployTargetDir = join(homedir(), '.gemini', 'config', 'plugins', 'model-scheduler');

function resolveDataDir(dataDir = '') {
  return resolve(
    dataDir ||
      process.env.MODEL_SCHEDULER_DATA_DIR ||
      join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'model-scheduler'),
  );
}

/**
 * Strip 38+ unused Zod v4 validation error locales (Tamil, Pashto, Khmer, etc.) from bundles,
 * aliasing them cleanly to `./en.js` so every named export remains valid while saving ~140 KiB.
 */
const stripUnusedZodLocalesPlugin = {
  name: 'strip-unused-zod-locales',
  setup(build) {
    build.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/][^\\/]+\.js$/ }, (args) => {
      const norm = args.path.replace(/\\/gu, '/');
      if (norm.endsWith('/en.js') || norm.endsWith('/index.js')) return null;
      return {
        contents: 'export { default } from "./en.js";\n',
        loader: 'js',
      };
    });
  },
};

async function validateVersionParity() {
  const pkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
  const expected = String(pkg.version ?? '').trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(expected)) {
    throw new Error(`Invalid SemVer version in package.json: "${expected}"`);
  }
  const manifest = JSON.parse(await readFile(join(rootDir, 'plugin', 'plugin.json'), 'utf8'));
  const serverSrc = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'index.mjs'), 'utf8');
  const storeSrc = await readFile(join(rootDir, 'packages', 'core', 'src', 'store.mjs'), 'utf8');
  const storeProfileSrc = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'store-profile.mjs'), 'utf8');
  const diagSrc = await readFile(join(rootDir, 'packages', 'core', 'src', 'diagnostics.mjs'), 'utf8');
  const uiHtml = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'ui', 'index.html'), 'utf8');
  const uiJs = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'ui', 'app.js'), 'utf8');

  const serverVer = /export const PLUGIN_VERSION = '([^']+)'/u.exec(serverSrc)?.[1] || '';
  const storeProfileVer = /defaultPluginVersion:\s*'([^']+)'/u.exec(storeProfileSrc)?.[1] || '';
  const storeExportVer = /exportSafeConfig\(pluginVersion = DEFAULT_VERSION\)/u.test(storeSrc) ? storeProfileVer : (/exportSafeConfig\(pluginVersion = '([^']+)'\)/u.exec(storeSrc)?.[1] || '');
  const storePluginVer = /pluginVersion: String\(pluginVersion \|\| DEFAULT_VERSION\)/u.test(storeSrc) ? storeProfileVer : (/pluginVersion: String\(pluginVersion \|\| '([^']+)'\)/u.exec(storeSrc)?.[1] || '');
  const storeValidateVer = /_validateBackupPayload\(raw, currentPluginVersion = DEFAULT_VERSION\)/u.test(storeSrc) ? storeProfileVer : (/_validateBackupPayload\(raw, currentPluginVersion = '([^']+)'\)/u.exec(storeSrc)?.[1] || '');
  const storeImportVer = /async importSafeConfig\(raw, \{ currentPluginVersion = DEFAULT_VERSION \} = \{\}\)/u.test(storeSrc) ? storeProfileVer : (/async importSafeConfig\(raw, \{ currentPluginVersion = '([^']+)' \} = \{\}\)/u.exec(storeSrc)?.[1] || '');
  const diagVer = /pluginVersion = '([^']+)'/u.exec(diagSrc)?.[1] || '';
  const htmlVer = /id="plugin-version">v([^<]+)</u.exec(uiHtml)?.[1] || '';
  const appVer = /new App\(\{\s*name:\s*'Model_Scheduler',\s*version:\s*'([^']+)'/u.exec(uiJs)?.[1] || '';
  const fallbackVer = /const FALLBACK_VERSION = '([^']+)'/u.exec(uiJs)?.[1] || '';

  const mismatches = [];
  if (manifest.version !== expected) mismatches.push(`plugin/plugin.json (${manifest.version})`);
  if (serverVer !== expected) mismatches.push(`adapters/agy/src/index.mjs (${serverVer})`);
  if (storeProfileVer !== expected) mismatches.push(`adapters/agy/src/store-profile.mjs (${storeProfileVer})`);
  if (storeExportVer !== expected) mismatches.push(`packages/core/src/store.mjs:exportSafeConfig (${storeExportVer})`);
  if (storePluginVer !== expected) mismatches.push(`packages/core/src/store.mjs:pluginVersion (${storePluginVer})`);
  if (storeValidateVer !== expected) mismatches.push(`packages/core/src/store.mjs:_validateBackupPayload (${storeValidateVer})`);
  if (storeImportVer !== expected) mismatches.push(`packages/core/src/store.mjs:importSafeConfig (${storeImportVer})`);
  if (diagVer !== expected) mismatches.push(`packages/core/src/diagnostics.mjs (${diagVer})`);
  if (htmlVer !== expected) mismatches.push(`adapters/agy/src/ui/index.html (${htmlVer})`);
  if (appVer !== expected) mismatches.push(`adapters/agy/src/ui/app.js:App (${appVer})`);
  if (fallbackVer !== expected) mismatches.push(`adapters/agy/src/ui/app.js:FALLBACK_VERSION (${fallbackVer})`);

  const lockPath = join(rootDir, 'package-lock.json');
  if (existsSync(lockPath)) {
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    if (lock.version !== expected) {
      mismatches.push(`package-lock.json:version (${lock.version})`);
    }
    if (lock.packages?.['']?.version && lock.packages[''].version !== expected) {
      mismatches.push(`package-lock.json:packages[''].version (${lock.packages[''].version})`);
    }
  }

  const bugTplPath = join(rootDir, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml');
  if (existsSync(bugTplPath)) {
    const bugTpl = await readFile(bugTplPath, 'utf8');
    const tplVer = /placeholder:\s*e\.g\.\s*v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/u.exec(bugTpl)?.[1] || '';
    if (tplVer !== expected) {
      mismatches.push(`.github/ISSUE_TEMPLATE/bug_report.yml (${tplVer || 'missing'})`);
    }
  }

  if (mismatches.length > 0) {
    throw new Error(`Version parity check failed (package.json=${expected}): ${mismatches.join(', ')}`);
  }
  return expected;
}

async function validateLocales() {
  return verifyLocales({
    coreDir: join(rootDir, 'packages', 'ui', 'src', 'locales-core'),
    overlayDir: join(rootDir, 'adapters', 'agy', 'src', 'ui', 'locales-overlay'),
  });
}

async function buildUiHtml() {
  const jsBuild = await esbuild.build({
    entryPoints: [join(rootDir, 'adapters', 'agy', 'src', 'ui', 'app.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    charset: 'utf8',
    minify: true,
    plugins: [stripUnusedZodLocalesPlugin],
    write: false,
  });

  const jsCode = jsBuild.outputFiles[0].text.replace(/<\/script/giu, '<\\/script');
  const [tokensCss, baseCss] = await Promise.all([
    readFile(join(rootDir, 'adapters', 'agy', 'src', 'ui', 'tokens.css'), 'utf8'),
    readFile(join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8'),
  ]);
  const rawCss = `${tokensCss}\n${baseCss}`;
  const cssCode = (await esbuild.transform(rawCss, { loader: 'css', minify: true, charset: 'utf8' }))
    .code.trim()
    .replace(/<\/style/giu, '<\\/style');
  const template = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'ui', 'index.html'), 'utf8');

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
    entryPoints: [join(rootDir, 'adapters', 'agy', 'src', 'index.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    outfile: join(outServerDir, 'index.mjs'),
    banner: {
      js: 'import { createRequire as __msCreateRequire } from "node:module"; const require = __msCreateRequire(import.meta.url);',
    },
    minify: true,
    keepNames: true,
    plugins: [stripUnusedZodLocalesPlugin],
    sourcemap: false,
  });
}

async function buildColabDriveCliScript() {
  const outScriptsDir = join(distPluginDir, 'scripts');
  await mkdir(outScriptsDir, { recursive: true });
  await esbuild.build({
    entryPoints: [join(rootDir, 'adapters', 'agy', 'src', 'colab-drive-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    outfile: join(outScriptsDir, 'colab-drive-upload.mjs'),
    banner: {
      js: 'import { createRequire as __msCreateRequire } from "node:module"; const require = __msCreateRequire(import.meta.url);',
    },
    minify: true,
    keepNames: true,
    plugins: [stripUnusedZodLocalesPlugin],
    sourcemap: false,
  });
}

async function buildColabCreateCliScript() {
  const outScriptsDir = join(distPluginDir, 'scripts');
  await mkdir(outScriptsDir, { recursive: true });
  await esbuild.build({
    entryPoints: [join(rootDir, 'adapters', 'agy', 'src', 'colab-create-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    outfile: join(outScriptsDir, 'colab-create-runtime.mjs'),
    banner: {
      js: 'import { createRequire as __msCreateRequire } from "node:module"; const require = __msCreateRequire(import.meta.url);',
    },
    minify: true,
    keepNames: true,
    plugins: [stripUnusedZodLocalesPlugin],
    sourcemap: false,
  });
}

async function copyPluginAssets() {
  await cp(join(rootDir, 'plugin'), distPluginDir, { recursive: true, force: true });
  // Package pure-English README for Antigravity Plugin Overview (Antigravity renders a single README.md
  // and does not navigate relative local .md links, so strip the GitHub-only language switcher and
  // convert relative repo links to HTTPS while keeping GitHub root README.md + README.zh-CN.md intact).
  const rawReadme = await readFile(join(rootDir, 'README.md'), 'utf8');
  const pluginReadme = rawReadme
    .replace(/<!--\s*GITHUB-DSH-ONLY-START\s*-->[\s\S]*?<!--\s*GITHUB-DSH-ONLY-END\s*-->\r?\n?/gu, '')
    .replace(/<!--\s*GITHUB-ONLY-START\s*-->[\s\S]*?<!--\s*GITHUB-ONLY-END\s*-->\r?\n?/gu, '')
    .replace(/\.\/plugin\/assets\//gu, './assets/')
    .replace(/\.\/docs\/images\//gu, 'https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/docs/images/')
    .replace(/\r?\n<p align="center">\r?\n\s*<strong>English<\/strong>[^\n]*README\.zh-CN\.md[^\n]*\r?\n<\/p>\r?\n/u, '\n')
    .replace(/\[([^\]]+)\]\(\.\/LICENSE\)/gu, '[$1](https://github.com/EncoTime/Model_Scheduler/blob/main/LICENSE)')
    .replace(
      /\[([^\]]+)\]\(\.\/THIRD_PARTY_NOTICES\.md\)/gu,
      '[$1](https://github.com/EncoTime/Model_Scheduler/blob/main/THIRD_PARTY_NOTICES.md)',
    )
    .replace(
      /href="\.\/docs\/GUIDE\.md((?:#[^"]*)?)"/gu,
      'href="https://github.com/EncoTime/Model_Scheduler/blob/main/docs/GUIDE.md$1"',
    )
    .replace(
      /\]\(\.\/docs\/GUIDE\.md((?:#[^)]*)?)\)/gu,
      '](https://github.com/EncoTime/Model_Scheduler/blob/main/docs/GUIDE.md$1)',
    )
    .replace(
      /href="\.\/docs\/TEMPLATES\.md((?:#[^"]*)?)"/gu,
      'href="https://github.com/EncoTime/Model_Scheduler/blob/main/docs/TEMPLATES.md$1"',
    )
    .replace(
      /\]\(\.\/docs\/TEMPLATES\.md((?:#[^)]*)?)\)/gu,
      '](https://github.com/EncoTime/Model_Scheduler/blob/main/docs/TEMPLATES.md$1)',
    )
    .replace(/\n{3,}/gu, '\n\n');
  await writeFile(join(distPluginDir, 'README.md'), pluginReadme, 'utf8');
  await cp(join(rootDir, 'LICENSE'), join(distPluginDir, 'LICENSE'), { force: true });
  if (existsSync(join(rootDir, 'THIRD_PARTY_NOTICES.md'))) {
    await cp(join(rootDir, 'THIRD_PARTY_NOTICES.md'), join(distPluginDir, 'THIRD_PARTY_NOTICES.md'), { force: true });
  }
}

export async function syncDeployedTriggers(targetPluginDir, dataDir) {
  const resolvedDataDir = resolveDataDir(dataDir);
  const configPath = join(resolvedDataDir, 'config.json');
  if (!targetPluginDir || !existsSync(configPath)) return { synced: false };
  try {
    let rawCfg;
    let lastReadErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        rawCfg = await readFile(configPath, 'utf8');
        lastReadErr = null;
        break;
      } catch (err) {
        lastReadErr = err;
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') break;
        await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
      }
    }
    if (lastReadErr) throw lastReadErr;
    const cfg = JSON.parse(rawCfg);
    const triggerMode = cfg?.triggerMode === 'global' ? 'global' : 'keywords';
    const yieldToOrchestrator = resolveOrchestratorYieldForMode(cfg, triggerMode);
    if (!hasCustomTriggers(cfg?.triggers, triggerMode, { yieldToOrchestrator })) return { synced: false };
    const res = await syncSkillTriggers(targetPluginDir, cfg?.triggers, { triggerMode, yieldToOrchestrator });
    if (res?.changed) {
      console.log(`  Synced ${res.activePhrases?.length || 0} custom trigger phrase(s) into deployed SKILL.md`);
    }
    return res;
  } catch (err) {
    console.warn(`  Failed custom trigger sync during deploy: ${err?.message || err}`);
    return { synced: false, error: err?.message || String(err) };
  }
}

function normalizeDeployRelKey(rel) {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? rel.normalize('NFC').toLowerCase()
    : rel.normalize('NFC');
}

async function collectRelEntries(rootDir, relBase = '', out = new Set()) {
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    out.add(normalizeDeployRelKey(rel));
    if (entry.isDirectory()) {
      await collectRelEntries(join(rootDir, entry.name), rel, out);
    }
  }
  return out;
}

async function pruneStaleDeployEntries(targetDir, validRelEntries, relBase = '') {
  const failures = [];
  const entries = await readdir(targetDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = join(targetDir, entry.name);
    if (!validRelEntries.has(normalizeDeployRelKey(rel))) {
      try {
        await rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
      } catch (err) {
        failures.push({ rel, err });
      }
    } else if (entry.isDirectory()) {
      const nestedFailures = await pruneStaleDeployEntries(full, validRelEntries, rel);
      failures.push(...nestedFailures);
    }
  }
  if (relBase === '' && failures.length > 0) {
    const details = failures
      .slice(0, 10)
      .map(({ rel, err }) => `${rel} (${err?.code || err?.message || String(err)})`)
      .join(', ');
    const suffix = failures.length > 10 ? `; and ${failures.length - 10} more` : '';
    throw new Error(
      `Failed to remove ${failures.length} stale deploy entr${failures.length === 1 ? 'y' : 'ies'}: ${details}${suffix}`,
    );
  }
  return failures;
}

async function deployBundle() {
  const resolvedDataDir = resolveDataDir();
  if (pathsOverlap(deployTargetDir, rootDir)) {
    throw new Error(
      `Refusing to deploy: deploy target directory (${deployTargetDir}) overlaps repository root (${rootDir})`,
    );
  }
  if (pathsOverlap(deployTargetDir, resolvedDataDir)) {
    throw new Error(
      `Refusing to deploy: deploy target directory (${deployTargetDir}) overlaps data directory (${resolvedDataDir})`,
    );
  }
  // Copy in-place without rmdir on the live plugin root, because Antigravity holds
  // a directory watch/cwd handle on Windows while the MCP server is active.
  await mkdir(deployTargetDir, { recursive: true });
  await copyTreeWithRetry(distPluginDir, deployTargetDir, { allowSymlinks: false });
  const validRelEntries = await collectRelEntries(distPluginDir);
  await pruneStaleDeployEntries(deployTargetDir, validRelEntries);
  const triggerSync = await syncDeployedTriggers(deployTargetDir);
  if (triggerSync?.error) {
    throw new Error(`Trigger synchronization failed after deploy: ${triggerSync.error}`);
  }
}

async function packReleaseAssets() {
  const zipName = 'model-scheduler-plugin.zip';
  const zipPath = join(distDir, zipName);
  await rm(zipPath, { force: true });

  // Pure-JS cross-platform PKZIP creation (zero external zip / PowerShell dependency).
  // Limits mirror updater.mjs extraction bounds so packaging can never produce an archive the updater rejects.
  const zipBuf = await createZipFromDirectory(distPluginDir, zipPath, {
    maxEntries: DEFAULT_MAX_ZIP_ENTRIES,
    maxTotalBytes: DEFAULT_MAX_ZIP_TOTAL_BYTES,
  });
  if (zipBuf.length > MAX_UPDATE_ARCHIVE_BYTES) {
    throw new Error(
      `Release archive exceeds updater limit (${zipBuf.length} > ${MAX_UPDATE_ARCHIVE_BYTES} bytes)`,
    );
  }
  const sha256 = createHash('sha256').update(zipBuf).digest('hex');
  const sumsPath = join(distDir, 'SHA256SUMS.txt');
  const lines = [];
  if (existsSync(sumsPath)) {
    const prev = await readFile(sumsPath, 'utf8').catch(() => '');
    for (const line of prev.split(/\r?\n/u)) {
      const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)$/.exec(line.trim());
      if (m && m[2] !== zipName && existsSync(join(distDir, m[2]))) {
        lines.push(`${m[1].toLowerCase()}  ${m[2]}`);
      }
    }
  }
  lines.unshift(`${sha256}  ${zipName}`);
  await writeFile(sumsPath, `${lines.join('\n')}\n`, 'utf8');
  console.log(`Packed GitHub Release asset -> ${zipPath} (${(zipBuf.length / 1024).toFixed(1)} KiB)`);
  console.log(`  SHA-256: ${sha256}`);
}

async function main() {
  const shouldDeploy = process.argv.includes('--deploy');
  const shouldPack = process.argv.includes('--pack');
  const version = await validateVersionParity();
  const localeStats = await validateLocales();
  const resolvedDataDir = resolveDataDir();
  if (pathsOverlap(distPluginDir, resolvedDataDir)) {
    throw new Error(
      `Refusing to build: plugin build directory (${distPluginDir}) overlaps data directory (${resolvedDataDir})`,
    );
  }
  await rm(distPluginDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  await mkdir(distPluginDir, { recursive: true });

  const [uiBytes] = await Promise.all([
    buildUiHtml(),
    buildServerBundle(),
    copyPluginAssets(),
    buildColabDriveCliScript(),
    buildColabCreateCliScript(),
  ]);

  const boundary = await verifyAgyBoundary({ distPluginDir });
  console.log(`Validated version -> v${version} (package.json / plugin.json / server / UI synced)`);
  console.log(`Validated locales -> ${localeStats.langCount} languages x ${localeStats.keyCount} keys (0 missing)`);
  console.log(`Validated AGY boundary -> ${boundary.scannedFiles} files scanned (0 violations)`);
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

function isDirectBuildEntry() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(resolve(process.argv[1]));
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    const selfPath = fileURLToPath(import.meta.url);
    const entryPath = resolve(process.argv[1]);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  }
}

if (isDirectBuildEntry()) {
  main().catch((err) => {
    console.error('Build failed:', err);
    process.exit(1);
  });
}
