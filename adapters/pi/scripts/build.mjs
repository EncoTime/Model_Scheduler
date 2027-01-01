/**
 * Build pipeline for the Pi Coding Agent adapter (`pi-model-scheduler`).
 * Outputs self-contained Pi package to `dist/pi/`.
 */

import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyPiBoundary } from '#compliance/verify-pi-boundary.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';
import { buildWorkflowSkillContent, createDefaultTriggers } from '#pi/triggers.mjs';

const piRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(piRoot, '..', '..');
const outDir = join(repoRoot, 'dist', 'pi');
const distDir = join(outDir, 'dist');
const scriptsOutDir = join(outDir, 'scripts');
const uiOutDir = join(outDir, 'ui');
const skillsOutDir = join(outDir, 'skills', 'model-scheduler');

async function verifyPiVersionParity() {
  const rootPkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const rootVersion = String(rootPkg.version || '').trim();
  const pkg = JSON.parse(await readFile(join(piRoot, 'manifest', 'package.json'), 'utf8'));
  const expected = String(pkg.version || '').trim();
  const serviceSrc = await readFile(join(piRoot, 'src', 'host', 'service.mjs'), 'utf8');
  const storeProfileSrc = await readFile(join(piRoot, 'src', 'store-profile.mjs'), 'utf8');
  const releaseSrc = await readFile(join(piRoot, 'src', 'release-check.mjs'), 'utf8');
  const extSrc = await readFile(join(piRoot, 'src', 'ui', 'pi-extensions.js'), 'utf8');

  const checks = [
    ['root package.json', rootVersion],
    ['host/service.mjs', /export const PLUGIN_VERSION = '([^']+)'/u.exec(serviceSrc)?.[1]],
    ['store-profile.mjs', /defaultPluginVersion:\s*'([^']+)'/u.exec(storeProfileSrc)?.[1]],
    ['release-check.mjs', /export const DEFAULT_VERSION = '([^']+)'/u.exec(releaseSrc)?.[1]],
    ['ui/pi-extensions.js', /export const FALLBACK_VERSION = '([^']+)'/u.exec(extSrc)?.[1]],
  ];
  const mismatches = checks
    .filter(([, ver]) => ver !== expected)
    .map(([name, ver]) => `${name} (${ver || 'missing'})`);
  if (mismatches.length > 0) {
    throw new Error(`Pi version parity failed (package.json=${expected}): ${mismatches.join(', ')}`);
  }
  return expected;
}

async function buildExtensionAndScripts() {
  await esbuild.build({
    entryPoints: [join(piRoot, 'src', 'host', 'extension.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    banner: {
      js: 'import { createRequire as __msCreateRequire } from "node:module"; const require = __msCreateRequire(import.meta.url);',
    },
    outfile: join(distDir, 'extension.js'),
  });

  await esbuild.build({
    entryPoints: [join(piRoot, 'src', 'colab-drive-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    outfile: join(scriptsOutDir, 'colab-drive-upload.mjs'),
  });

  await esbuild.build({
    entryPoints: [join(piRoot, 'src', 'colab-create-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    outfile: join(scriptsOutDir, 'colab-create-runtime.mjs'),
  });
}

async function buildConsoleUi() {
  const [tokensCss, baseCss, adapterCss] = await Promise.all([
    readFile(join(piRoot, 'src', 'ui', 'styles', 'tokens.css'), 'utf8'),
    readFile(join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8'),
    readFile(join(piRoot, 'src', 'ui', 'styles', 'adapter.css'), 'utf8'),
  ]);
  const rawCss = `${tokensCss}\n${baseCss}\n${adapterCss}`;
  const cssCode = (await esbuild.transform(rawCss, { loader: 'css', minify: true, charset: 'utf8' })).code.trim();
  await writeFile(join(uiOutDir, 'console.css'), `${cssCode}\n`, 'utf8');

  await esbuild.build({
    entryPoints: [join(piRoot, 'src', 'ui', 'app.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    charset: 'utf8',
    minify: true,
    outfile: join(uiOutDir, 'console.js'),
  });

  await cp(join(piRoot, 'src', 'ui', 'index.html'), join(uiOutDir, 'index.html'), { force: true });
}

async function copyPackageFiles() {
  await cp(join(piRoot, 'manifest', 'package.json'), join(outDir, 'package.json'), { force: true });
  await cp(join(piRoot, 'assets'), join(outDir, 'assets'), { recursive: true, force: true });
  await cp(join(repoRoot, 'LICENSE'), join(outDir, 'LICENSE'), { force: true });
  if (existsSync(join(repoRoot, 'THIRD_PARTY_NOTICES.md'))) {
    await cp(join(repoRoot, 'THIRD_PARTY_NOTICES.md'), join(outDir, 'THIRD_PARTY_NOTICES.md'), { force: true });
  }

  const defaultSkill = buildWorkflowSkillContent({
    triggerMode: 'keywords',
    triggers: createDefaultTriggers(),
    colabMonitor: { enabled: false, presets: [] },
  });
  await writeFile(join(skillsOutDir, 'SKILL.md'), defaultSkill, 'utf8');

  const standaloneReadme = [
    '<p align="center">',
    '  <img src="./assets/logo.png" alt="Model Scheduler" width="96" />',
    '</p>',
    '',
    '# Model Scheduler for Pi Coding Agent',
    '',
    'Multi-model orchestration extension package for Pi Coding Agent with automatic failover, quota tracking, scenario presets, custom multilingual triggers, Google Colab presets, and a 6-language 11-tab visual console.',
    '',
    '## Install',
    '',
    '```bash',
    'pi install git:github.com/EncoTime/Model_Scheduler@dist/pi',
    '```',
    '',
    '## Usage',
    '',
    '- Run `/ms` in Pi to open the authenticated local visual console, check routing status, or toggle trigger mode (`keywords` / `global`).',
    '- Data is stored separately in `~/.pi/agent/plugin_data/model-scheduler/` (`auth.json` and `settings.json` are never touched).',
    '',
    '## License',
    '',
    'Apache-2.0 — see [LICENSE](./LICENSE).',
    '',
  ].join('\n');
  await writeFile(join(outDir, 'README.md'), standaloneReadme, 'utf8');
}

async function main() {
  const version = await verifyPiVersionParity();
  const loc = await verifyLocales({
    coreDir: join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
    overlayDir: join(piRoot, 'src', 'ui', 'locales-overlay'),
  });
  await verifyStyleRules({
    cssPaths: [join(piRoot, 'src', 'ui', 'styles', 'tokens.css')],
    clientDirs: [],
    allowColorLiterals: true,
  });
  await verifyStyleRules({
    cssPaths: [join(piRoot, 'src', 'ui', 'styles', 'adapter.css')],
    clientDirs: [join(piRoot, 'src', 'ui')],
  });

  await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  await mkdir(distDir, { recursive: true });
  await mkdir(scriptsOutDir, { recursive: true });
  await mkdir(uiOutDir, { recursive: true });
  await mkdir(skillsOutDir, { recursive: true });

  await buildExtensionAndScripts();
  await buildConsoleUi();
  await copyPackageFiles();

  await verifyPiBoundary({ distPiDir: outDir });
  console.log(`Build OK: pi-model-scheduler v${version} (${loc.langCount} locales x ${loc.keyCount} keys) -> dist/pi/`);
}

await main();
