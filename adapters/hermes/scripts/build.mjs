/**
 * Build pipeline for the Hermes Agent adapter (`hermes-model-scheduler`).
 * Outputs a self-contained Hermes `hermes_sdk` + Node.js bridge plugin to `dist/hermes/`.
 */

import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

import { verifyHermesBoundary } from '#compliance/verify-hermes-boundary.mjs';
import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';
import { buildWorkflowSkillContent, createDefaultTriggers } from '#hermes/triggers.mjs';

const hermesRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(hermesRoot, '..', '..');
const outDir = join(repoRoot, 'dist', 'hermes');
const distDir = join(outDir, 'dist');
const scriptsOutDir = join(outDir, 'scripts');
const uiOutDir = join(outDir, 'ui');
const skillsOutDir = join(outDir, 'skills', 'model-scheduler');

async function verifyHermesVersionParity() {
  const rootPkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const rootVersion = String(rootPkg.version || '').trim();
  const yamlText = await readFile(join(hermesRoot, 'manifest', 'plugin.yaml'), 'utf8');
  const expected = /^version:\s*["']?([^"'\r\n]+)["']?/mu.exec(yamlText)?.[1]?.trim() || '';
  const serviceSrc = await readFile(join(hermesRoot, 'src', 'host', 'service.mjs'), 'utf8');
  const storeProfileSrc = await readFile(join(hermesRoot, 'src', 'store-profile.mjs'), 'utf8');
  const releaseSrc = await readFile(join(hermesRoot, 'src', 'release-check.mjs'), 'utf8');
  const extSrc = await readFile(join(hermesRoot, 'src', 'ui', 'hermes-extensions.js'), 'utf8');

  const checks = [
    ['root package.json', rootVersion],
    ['host/service.mjs', /export const PLUGIN_VERSION = '([^']+)'/u.exec(serviceSrc)?.[1]],
    ['store-profile.mjs', /defaultPluginVersion:\s*'([^']+)'/u.exec(storeProfileSrc)?.[1]],
    ['release-check.mjs', /export const DEFAULT_VERSION = '([^']+)'/u.exec(releaseSrc)?.[1]],
    ['ui/hermes-extensions.js', /export const FALLBACK_VERSION = '([^']+)'/u.exec(extSrc)?.[1]],
  ];
  const mismatches = checks
    .filter(([, ver]) => ver !== expected)
    .map(([name, ver]) => `${name} (${ver || 'missing'})`);
  if (!expected || mismatches.length > 0) {
    throw new Error(`Hermes version parity failed (plugin.yaml=${expected || 'missing'}): ${mismatches.join(', ')}`);
  }
  return expected;
}

async function buildBridgeAndScripts() {
  const hermesDefine = {
    'process.env.MODEL_SCHEDULER_HERMES_CATALOG': '"1"',
  };

  await esbuild.build({
    entryPoints: [join(hermesRoot, 'src', 'host', 'bridge.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    define: hermesDefine,
    banner: {
      js: 'import { createRequire as __msCreateRequire } from "node:module"; const require = __msCreateRequire(import.meta.url);',
    },
    outfile: join(distDir, 'bridge.mjs'),
  });

  await esbuild.build({
    entryPoints: [join(hermesRoot, 'src', 'colab-drive-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    define: hermesDefine,
    outfile: join(scriptsOutDir, 'colab-drive-upload.mjs'),
  });

  await esbuild.build({
    entryPoints: [join(hermesRoot, 'src', 'colab-create-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    define: hermesDefine,
    outfile: join(scriptsOutDir, 'colab-create-runtime.mjs'),
  });
}

async function buildConsoleUi() {
  const [tokensCss, baseCss, adapterCss] = await Promise.all([
    readFile(join(hermesRoot, 'src', 'ui', 'styles', 'tokens.css'), 'utf8'),
    readFile(join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8'),
    readFile(join(hermesRoot, 'src', 'ui', 'styles', 'adapter.css'), 'utf8'),
  ]);
  const rawCss = `${tokensCss}\n${baseCss}\n${adapterCss}`;
  const cssCode = (await esbuild.transform(rawCss, { loader: 'css', minify: true, charset: 'utf8' })).code.trim();
  await writeFile(join(uiOutDir, 'console.css'), `${cssCode}\n`, 'utf8');

  await esbuild.build({
    entryPoints: [join(hermesRoot, 'src', 'ui', 'app.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    charset: 'utf8',
    minify: true,
    outfile: join(uiOutDir, 'console.js'),
  });

  await cp(join(hermesRoot, 'src', 'ui', 'index.html'), join(uiOutDir, 'index.html'), { force: true });
}

async function copyPackageFiles() {
  await cp(join(hermesRoot, 'manifest', 'plugin.yaml'), join(outDir, 'plugin.yaml'), { force: true });
  await cp(join(hermesRoot, 'python', '__init__.py'), join(outDir, '__init__.py'), { force: true });
  await cp(join(hermesRoot, 'python', '_bridge.py'), join(outDir, '_bridge.py'), { force: true });
  await cp(join(hermesRoot, 'assets'), join(outDir, 'assets'), { recursive: true, force: true });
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
    '# Model Scheduler for Hermes Agent',
    '',
    'Multi-model orchestration plugin for NousResearch Hermes Agent powered by a thin `hermes_sdk` Python shell and a shared Node.js scheduling core, with automatic failover, quota tracking, scenario presets, custom multilingual triggers, Google Colab presets, and a 6-language 11-tab visual console.',
    '',
    '## Requirements',
    '',
    '- Hermes Agent `>= 1.1.0` (`hermes_sdk`)',
    '- Node.js `>= 20.0.0` in `PATH` (for the local bridge worker and visual console)',
    '',
    '## Usage',
    '',
    '- Run `/ms` in Hermes to open the authenticated local visual console, check routing status (`/ms status`), or switch trigger mode (`/ms mode keywords|global`).',
    '- Configure your model providers and API keys inside the **Providers & Models** and **Keys** tabs of the console.',
    '',
    '## Disclosures',
    '',
    '- **Local Node.js bridge process**: On first tool/command/hook invocation, the Python shell lazily launches `dist/bridge.mjs` via `node` over stdio NDJSON and shuts it down cleanly on unload.',
    '- **Loopback console server**: Opening the console starts an authenticated HTTP server bound strictly to `127.0.0.1:0` with a one-time session token cookie (`HttpOnly; SameSite=Lax`) and CSRF protection.',
    '- **External services & CLIs**: Depending on the providers you configure, tasks and prompts are sent to your chosen provider APIs or official CLIs you install and sign in to separately. Downstream CLI install/uninstall actions (via `npm`, `brew`, `uv`, `pipx`, or official vendor installers) run only when you explicitly click them in the **CLI Environment** tab. Optional Google Colab Drive uploads invoke the local `gcloud` CLI using your own ADC/OAuth login.',
    '- **Isolated storage**: All configuration and API keys are stored separately inside your active Hermes profile data directory (`plugin-data/model-scheduler/`). Hermes credential files are never read or modified.',
    '- **No self-updates or in-app update fetching**: This plugin contains no updater or GitHub release polling. Upgrade exclusively via `hermes plugins update model-scheduler`.',
    '',
    '## License',
    '',
    'Apache-2.0 — see [LICENSE](./LICENSE).',
    '',
  ].join('\n');
  await writeFile(join(outDir, 'README.md'), standaloneReadme, 'utf8');
}

async function main() {
  const version = await verifyHermesVersionParity();
  const loc = await verifyLocales({
    coreDir: join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
    overlayDir: join(hermesRoot, 'src', 'ui', 'locales-overlay'),
  });
  await verifyStyleRules({
    cssPaths: [join(hermesRoot, 'src', 'ui', 'styles', 'tokens.css')],
    clientDirs: [],
    allowColorLiterals: true,
  });
  await verifyStyleRules({
    cssPaths: [
      join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'),
      join(hermesRoot, 'src', 'ui', 'styles', 'adapter.css'),
    ],
    clientDirs: [join(repoRoot, 'packages', 'ui', 'src'), join(hermesRoot, 'src', 'ui')],
  });

  await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  await mkdir(distDir, { recursive: true });
  await mkdir(scriptsOutDir, { recursive: true });
  await mkdir(uiOutDir, { recursive: true });
  await mkdir(skillsOutDir, { recursive: true });

  await buildBridgeAndScripts();
  await buildConsoleUi();
  await copyPackageFiles();

  await verifyHermesBoundary({ distHermesDir: outDir });
  console.log(`Build OK: hermes-model-scheduler v${version} (${loc.langCount} locales x ${loc.keyCount} keys) -> dist/hermes/`);
}

await main();
