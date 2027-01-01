/**
 * Build pipeline for the OpenCode v2 adapter (`opencode-model-scheduler`).
 * Outputs a completely self-contained publishable package under `dist/opencode/`
 * (zero `workspace:*` deps, zero references back into the monorepo).
 */

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyOpencodeBoundary } from '#compliance/verify-opencode-boundary.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';

const ocRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(ocRoot, '..', '..');
const outDir = join(repoRoot, 'dist', 'opencode');
const distSubDir = join(outDir, 'dist');
const uiOutDir = join(distSubDir, 'ui');
const guiOutDir = join(outDir, 'gui');

async function verifyOpencodeVersionParity() {
  const rootPkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const rootVersion = String(rootPkg.version || '').trim();
  const pkg = JSON.parse(await readFile(join(ocRoot, 'manifest', 'package.json'), 'utf8'));
  const expected = String(pkg.version || '').trim();
  const tomlSrc = await readFile(join(ocRoot, 'gui', 'plugin.toml'), 'utf8');
  const guiInitSrc = await readFile(join(ocRoot, 'gui', 'init.js'), 'utf8');
  const serviceSrc = await readFile(join(ocRoot, 'src', 'host', 'service.mjs'), 'utf8');
  const storeProfileSrc = await readFile(join(ocRoot, 'src', 'store-profile.mjs'), 'utf8');
  const releaseSrc = await readFile(join(ocRoot, 'src', 'release-check.mjs'), 'utf8');
  const extSrc = await readFile(join(ocRoot, 'src', 'ui', 'opencode-extensions.js'), 'utf8');

  const checks = [
    ['root package.json', rootVersion],
    ['gui/plugin.toml', /^version\s*=\s*"([^"]+)"/mu.exec(tomlSrc)?.[1]],
    ['gui/init.js:state.version', /version:\s*'([^']+)'/u.exec(guiInitSrc)?.[1]],
    ['gui/init.js:fallback', /info\.version\s*\|\|\s*'([^']+)'/u.exec(guiInitSrc)?.[1]],
    ['host/service.mjs', /export const PLUGIN_VERSION = '([^']+)'/u.exec(serviceSrc)?.[1]],
    ['store-profile.mjs', /defaultPluginVersion:\s*'([^']+)'/u.exec(storeProfileSrc)?.[1]],
    ['release-check.mjs', /export const DEFAULT_VERSION = '([^']+)'/u.exec(releaseSrc)?.[1]],
    ['ui/opencode-extensions.js', /export const FALLBACK_VERSION = '([^']+)'/u.exec(extSrc)?.[1]],
  ];
  const mismatches = checks
    .filter(([, ver]) => ver !== expected)
    .map(([name, ver]) => `${name} (${ver || 'missing'})`);
  if (mismatches.length > 0) {
    throw new Error(`OpenCode version parity failed (manifest=${expected}): ${mismatches.join(', ')}`);
  }
  return expected;
}

async function buildHostAndTui() {
  await esbuild.build({
    entryPoints: [join(ocRoot, 'src', 'host', 'server.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    external: ['@opencode/*'],
    outfile: join(distSubDir, 'server.js'),
  });

  await esbuild.build({
    entryPoints: [join(ocRoot, 'src', 'host', 'rpc-contract.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    external: ['@opencode/*'],
    outfile: join(distSubDir, 'rpc.js'),
  });

  await esbuild.build({
    entryPoints: [join(ocRoot, 'src', 'tui', 'index.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    external: ['@opencode/*'],
    outfile: join(distSubDir, 'tui.js'),
  });

  await esbuild.build({
    entryPoints: [join(ocRoot, 'src', 'colab-drive-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    outfile: join(distSubDir, 'colab-drive-upload.mjs'),
  });

  await esbuild.build({
    entryPoints: [join(ocRoot, 'src', 'colab-create-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    outfile: join(distSubDir, 'colab-create-runtime.mjs'),
  });
}

async function buildConsoleUi() {
  const [tokensCss, baseCss, adapterCss] = await Promise.all([
    readFile(join(ocRoot, 'src', 'ui', 'styles', 'tokens.css'), 'utf8'),
    readFile(join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8'),
    readFile(join(ocRoot, 'src', 'ui', 'styles', 'adapter.css'), 'utf8'),
  ]);
  const rawCss = `${tokensCss}\n${baseCss}\n${adapterCss}`;
  const cssCode = (await esbuild.transform(rawCss, { loader: 'css', minify: true, charset: 'utf8' })).code.trim();
  await writeFile(join(uiOutDir, 'console.css'), `${cssCode}\n`, 'utf8');

  await esbuild.build({
    entryPoints: [join(ocRoot, 'src', 'ui', 'app.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    charset: 'utf8',
    minify: true,
    outfile: join(uiOutDir, 'console.js'),
  });

  await cp(join(ocRoot, 'src', 'ui', 'index.html'), join(uiOutDir, 'index.html'), { force: true });
}

async function copyPackageFiles() {
  const rawManifest = JSON.parse(await readFile(join(ocRoot, 'manifest', 'package.json'), 'utf8'));
  await writeFile(join(outDir, 'package.json'), `${JSON.stringify(rawManifest, null, 2)}\n`, 'utf8');
  await cp(join(ocRoot, 'gui'), guiOutDir, { recursive: true, force: true });
  await cp(join(ocRoot, 'assets'), join(outDir, 'assets'), { recursive: true, force: true });
  await cp(join(repoRoot, 'LICENSE'), join(outDir, 'LICENSE'), { force: true });
  if (existsSync(join(repoRoot, 'THIRD_PARTY_NOTICES.md'))) {
    await cp(join(repoRoot, 'THIRD_PARTY_NOTICES.md'), join(outDir, 'THIRD_PARTY_NOTICES.md'), { force: true });
  }
  const standaloneReadme = [
    '<p align="center">',
    '  <img src="./assets/logo.png" alt="Model Scheduler" width="96" />',
    '</p>',
    '',
    '# Model Scheduler for OpenCode',
    '',
    'Multi-model orchestration plugin for OpenCode v2 with automatic failover, quota tracking, custom trigger words, Google Colab presets, and a 6-language 11-tab visual console.',
    '',
    '## Requirements',
    '',
    '- OpenCode v2 (`>= 2.0.0`)',
    '- Node.js `>= 20.0.0`',
    '',
    '## Installation',
    '',
    'Add this package as a plugin in OpenCode:',
    '',
    '```sh',
    'opencode plugin add opencode-model-scheduler',
    '```',
    '',
    'Or add a local folder path to `opencode.jsonc`:',
    '',
    '```jsonc',
    '{',
    '  "plugins": ["./path/to/opencode-model-scheduler"]',
    '}',
    '```',
    '',
    '## Usage',
    '',
    '- In the OpenCode TUI, run `/ms` (or `/model-scheduler`) to open the 11-tab visual console, view the routing summary, or toggle trigger mode.',
    '- In OpenCode Desktop, click **Model Scheduler** in the titlebar to open the embedded console panel.',
    '',
    '## License',
    '',
    'Apache-2.0. See [LICENSE](https://github.com/EncoTime/Model_Scheduler/blob/main/LICENSE) and [THIRD_PARTY_NOTICES.md](https://github.com/EncoTime/Model_Scheduler/blob/main/THIRD_PARTY_NOTICES.md).',
    '',
  ].join('\n');
  await writeFile(join(outDir, 'README.md'), standaloneReadme, 'utf8');
}

async function verifyGuiLocalesParity() {
  const guiLocalesDir = join(ocRoot, 'gui', 'locales');
  const entries = (await readdir(guiLocalesDir)).filter((f) => f.endsWith('.json')).sort();
  if (entries.length === 0) throw new Error('OpenCode gui/locales directory is empty');
  const dicts = {};
  for (const name of entries) {
    dicts[name] = JSON.parse(await readFile(join(guiLocalesDir, name), 'utf8'));
  }
  const baseName = dicts['en.json'] ? 'en.json' : entries[0];
  const baseKeys = Object.keys(dicts[baseName]);
  const errors = [];
  for (const [name, dict] of Object.entries(dicts)) {
    for (const k of baseKeys) {
      if (!Object.hasOwn(dict, k) || typeof dict[k] !== 'string' || !dict[k].trim()) {
        errors.push(`gui/locales/${name} missing/empty key "${k}"`);
      }
    }
    for (const k of Object.keys(dict)) {
      if (!Object.hasOwn(dicts[baseName], k)) {
        errors.push(`gui/locales/${name} has extra key "${k}"`);
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(`OpenCode GUI locale parity failed:\n  - ${errors.join('\n  - ')}`);
  }
}

async function main() {
  const version = await verifyOpencodeVersionParity();
  await verifyGuiLocalesParity();
  const localeInfo = await verifyLocales({
    coreDir: join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
    overlayDir: join(ocRoot, 'src', 'ui', 'locales-overlay'),
  });
  await verifyStyleRules({
    cssPaths: [
      join(ocRoot, 'src', 'ui', 'styles', 'tokens.css'),
      join(ocRoot, 'src', 'ui', 'styles', 'adapter.css'),
    ],
    clientDirs: [join(ocRoot, 'src', 'ui')],
    allowColorLiterals: true,
  });
  await verifyStyleRules({
    cssPaths: [
      join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'),
      join(ocRoot, 'src', 'ui', 'styles', 'adapter.css'),
    ],
    clientDirs: [join(repoRoot, 'packages', 'ui', 'src'), join(ocRoot, 'src', 'ui')],
  });

  await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  await mkdir(uiOutDir, { recursive: true });
  await mkdir(guiOutDir, { recursive: true });

  await buildHostAndTui();
  await buildConsoleUi();
  await copyPackageFiles();
  await verifyOpencodeBoundary({ distOpencodeDir: outDir });

  console.log(
    `Build OK: opencode-model-scheduler v${version} (${localeInfo.langCount} locales x ${localeInfo.keyCount} keys) -> dist/opencode/`,
  );
}

await main();
