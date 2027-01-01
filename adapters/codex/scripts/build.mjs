/**
 * Build pipeline for the OpenAI Codex adapter (`codex-model-scheduler`).
 * Outputs:
 *   - `dist/codex/` (self-contained portable Agent Plugins package)
 *   - `dist/codex-marketplace/` (ready for `codex plugin marketplace add`)
 */

import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

import { verifyCodexBoundary } from '#compliance/verify-codex-boundary.mjs';
import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';
import { buildWorkflowSkillContent, createDefaultTriggers } from '#codex/triggers.mjs';

const cxRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(cxRoot, '..', '..');
const outDir = join(repoRoot, 'dist', 'codex');
const marketplaceDir = join(repoRoot, 'dist', 'codex-marketplace');
const serverOutDir = join(outDir, 'server');
const scriptsOutDir = join(outDir, 'scripts');
const uiOutDir = join(outDir, 'ui');
const skillsOutDir = join(outDir, 'skills', 'tri-model-workflow');

async function verifyCodexVersionParity() {
  const rootPkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const rootVersion = String(rootPkg.version || '').trim();
  const pkg = JSON.parse(await readFile(join(cxRoot, 'manifest', 'plugin.json'), 'utf8'));
  const expected = String(pkg.version || '').trim();
  const serviceSrc = await readFile(join(cxRoot, 'src', 'host', 'service.mjs'), 'utf8');
  const storeProfileSrc = await readFile(join(cxRoot, 'src', 'store-profile.mjs'), 'utf8');
  const releaseSrc = await readFile(join(cxRoot, 'src', 'release-check.mjs'), 'utf8');
  const extSrc = await readFile(join(cxRoot, 'src', 'ui', 'codex-extensions.js'), 'utf8');
  const quotaSrc = await readFile(join(cxRoot, 'src', 'codex-quota.mjs'), 'utf8');

  const checks = [
    ['root package.json', rootVersion],
    ['host/service.mjs', /export const PLUGIN_VERSION = '([^']+)'/u.exec(serviceSrc)?.[1]],
    ['store-profile.mjs', /defaultPluginVersion:\s*'([^']+)'/u.exec(storeProfileSrc)?.[1]],
    ['release-check.mjs', /export const DEFAULT_VERSION = '([^']+)'/u.exec(releaseSrc)?.[1]],
    ['ui/codex-extensions.js', /export const FALLBACK_VERSION = '([^']+)'/u.exec(extSrc)?.[1]],
    ['codex-quota.mjs', /export const DEFAULT_PLUGIN_VERSION = '([^']+)'/u.exec(quotaSrc)?.[1]],
  ];
  const mismatches = checks
    .filter(([, ver]) => ver !== expected)
    .map(([name, ver]) => `${name} (${ver || 'missing'})`);
  if (mismatches.length > 0) {
    throw new Error(`Codex version parity failed (plugin.json=${expected}): ${mismatches.join(', ')}`);
  }
  return expected;
}

async function buildHostAndHooks() {
  await esbuild.build({
    entryPoints: [join(cxRoot, 'src', 'host', 'mcp-server.mjs')],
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
    outfile: join(serverOutDir, 'index.mjs'),
  });

  await esbuild.build({
    entryPoints: [join(cxRoot, 'src', 'host', 'hook.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    outfile: join(scriptsOutDir, 'hook.mjs'),
  });

  await esbuild.build({
    entryPoints: [join(cxRoot, 'src', 'colab-drive-cli.mjs')],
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
    entryPoints: [join(cxRoot, 'src', 'colab-create-cli.mjs')],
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
    readFile(join(cxRoot, 'src', 'ui', 'styles', 'tokens.css'), 'utf8'),
    readFile(join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8'),
    readFile(join(cxRoot, 'src', 'ui', 'styles', 'adapter.css'), 'utf8'),
  ]);
  const rawCss = `${tokensCss}\n${baseCss}\n${adapterCss}`;
  const cssCode = (await esbuild.transform(rawCss, { loader: 'css', minify: true, charset: 'utf8' })).code.trim();
  await writeFile(join(uiOutDir, 'console.css'), `${cssCode}\n`, 'utf8');

  await esbuild.build({
    entryPoints: [join(cxRoot, 'src', 'ui', 'app.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    charset: 'utf8',
    minify: true,
    outfile: join(uiOutDir, 'console.js'),
  });

  await cp(join(cxRoot, 'src', 'ui', 'index.html'), join(uiOutDir, 'index.html'), { force: true });
}

async function copyPackageFiles() {
  await cp(join(cxRoot, 'manifest', 'plugin.json'), join(outDir, 'plugin.json'), { force: true });
  await cp(join(cxRoot, 'manifest', 'mcp.json'), join(outDir, 'mcp.json'), { force: true });
  await cp(join(cxRoot, 'manifest', 'hooks'), join(outDir, 'hooks'), { recursive: true, force: true });
  await cp(join(cxRoot, 'assets'), join(outDir, 'assets'), { recursive: true, force: true });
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
    '# Model Scheduler for OpenAI Codex',
    '',
    'Multi-model orchestration plugin for OpenAI Codex with automatic failover, quota tracking, custom multilingual triggers, Google Colab presets, and a 6-language 11-tab visual console.',
    '',
    '## Requirements',
    '',
    '- OpenAI Codex CLI (`codex`) or ChatGPT Desktop app',
    '- Node.js `>= 20.0.0`',
    '',
    '## Installation',
    '',
    'Add the local or remote marketplace and install the plugin:',
    '',
    '```sh',
    'codex plugin marketplace add <path-to-codex-marketplace>',
    'codex plugin add model-scheduler@model-scheduler-marketplace',
    '```',
    '',
    'Or review and trust lifecycle hooks inside Codex using `/hooks`.',
    '',
    '## Usage',
    '',
    '- Ask Codex to **Open the Model Scheduler console** to launch the 11-tab local visual console.',
    '- Ask Codex to **Show the Model Scheduler routing summary** to check active queues and quotas.',
    '- Trigger the 4-stage workflow with `Model Scheduler` or `$tri-model-workflow`.',
    '',
    '## License',
    '',
    'Apache-2.0. See [LICENSE](https://github.com/EncoTime/Model_Scheduler/blob/main/LICENSE) and [THIRD_PARTY_NOTICES.md](https://github.com/EncoTime/Model_Scheduler/blob/main/THIRD_PARTY_NOTICES.md).',
    '',
  ].join('\n');
  await writeFile(join(outDir, 'README.md'), standaloneReadme, 'utf8');

  // Stage self-contained local marketplace directory ready for `codex plugin marketplace add`
  await rm(marketplaceDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  await mkdir(join(marketplaceDir, '.agents', 'plugins'), { recursive: true });
  await mkdir(join(marketplaceDir, 'plugins'), { recursive: true });
  await cp(
    join(cxRoot, 'manifest', 'marketplace.json'),
    join(marketplaceDir, '.agents', 'plugins', 'marketplace.json'),
    { force: true },
  );
  await cp(outDir, join(marketplaceDir, 'plugins', 'model-scheduler'), { recursive: true, force: true });
}

async function main() {
  const version = await verifyCodexVersionParity();
  const localeInfo = await verifyLocales({
    coreDir: join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
    overlayDir: join(cxRoot, 'src', 'ui', 'locales-overlay'),
  });
  await verifyStyleRules({
    cssPaths: [
      join(cxRoot, 'src', 'ui', 'styles', 'tokens.css'),
      join(cxRoot, 'src', 'ui', 'styles', 'adapter.css'),
    ],
    clientDirs: [join(cxRoot, 'src', 'ui')],
    allowColorLiterals: true,
  });
  await verifyStyleRules({
    cssPaths: [
      join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'),
      join(cxRoot, 'src', 'ui', 'styles', 'adapter.css'),
    ],
    clientDirs: [join(repoRoot, 'packages', 'ui', 'src'), join(cxRoot, 'src', 'ui')],
  });

  await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  await mkdir(serverOutDir, { recursive: true });
  await mkdir(scriptsOutDir, { recursive: true });
  await mkdir(uiOutDir, { recursive: true });
  await mkdir(skillsOutDir, { recursive: true });

  await buildHostAndHooks();
  await buildConsoleUi();
  await copyPackageFiles();
  await verifyCodexBoundary({ distCodexDir: outDir, marketplaceDir });

  console.log(
    `Build OK: codex-model-scheduler v${version} (${localeInfo.langCount} locales x ${localeInfo.keyCount} keys) -> dist/codex/ & dist/codex-marketplace/`,
  );
}

await main();
