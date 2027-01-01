/**
 * Build pipeline for the DeepSeek Harness adapter (`dsh-model-scheduler`).
 * Outputs a completely self-contained publishable package under `dist/dsh/`
 * (zero `workspace:*` deps, zero references back into the monorepo).
 */

import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

import { verifyDshBoundary } from '#compliance/verify-dsh-boundary.mjs';
import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';

const dshRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(dshRoot, '..', '..');
const outDir = join(repoRoot, 'dist', 'dsh');
const libDir = join(outDir, 'lib');

const PLATFORM_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
];

async function verifyDshVersionParity() {
  const rootPkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const rootVersion = String(rootPkg.version || '').trim();
  const pkg = JSON.parse(await readFile(join(dshRoot, 'manifest', 'package.json'), 'utf8'));
  const expected = String(pkg.version || '').trim();
  const serviceSrc = await readFile(join(dshRoot, 'src', 'host', 'service.mjs'), 'utf8');
  const storeProfileSrc = await readFile(join(dshRoot, 'src', 'store-profile.mjs'), 'utf8');
  const quotaSrc = await readFile(join(dshRoot, 'src', 'dsh-quota.mjs'), 'utf8');
  const releaseSrc = await readFile(join(dshRoot, 'src', 'release-check.mjs'), 'utf8');
  const clientSrc = await readFile(join(dshRoot, 'src', 'client', 'dsh-extensions.js'), 'utf8');

  const checks = [
    ['root package.json', rootVersion],
    ['host/service.mjs', /export const PLUGIN_VERSION = '([^']+)'/u.exec(serviceSrc)?.[1]],
    ['store-profile.mjs', /defaultPluginVersion:\s*'([^']+)'/u.exec(storeProfileSrc)?.[1]],
    ['dsh-quota.mjs', /export const DEFAULT_PLUGIN_VERSION = '([^']+)'/u.exec(quotaSrc)?.[1]],
    ['release-check.mjs', /export const DEFAULT_VERSION = '([^']+)'/u.exec(releaseSrc)?.[1]],
    ['client/dsh-extensions.js', /export const FALLBACK_VERSION = '([^']+)'/u.exec(clientSrc)?.[1]],
  ];
  const mismatches = checks.filter(([, ver]) => ver !== expected).map(([name, ver]) => `${name} (${ver || 'missing'})`);
  if (mismatches.length > 0) {
    throw new Error(`DSH version parity failed (manifest=${expected}): ${mismatches.join(', ')}`);
  }
  return expected;
}

async function buildHost() {
  await esbuild.build({
    entryPoints: [join(dshRoot, 'src', 'host', 'index.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node24'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    external: ['@deepseek-ai/cordis'],
    outfile: join(libDir, 'index.js'),
  });

  await esbuild.build({
    entryPoints: [join(dshRoot, 'src', 'colab-drive-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node24'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    outfile: join(libDir, 'scripts', 'colab-drive-upload.mjs'),
  });

  await esbuild.build({
    entryPoints: [join(dshRoot, 'src', 'colab-create-cli.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node24'],
    charset: 'utf8',
    keepNames: true,
    minify: true,
    outfile: join(libDir, 'scripts', 'colab-create-runtime.mjs'),
  });
}

async function buildClient(pkgName) {
  const [tokensCss, baseCss, adapterCss] = await Promise.all([
    readFile(join(dshRoot, 'src', 'client', 'styles', 'tokens.css'), 'utf8'),
    readFile(join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8'),
    readFile(join(dshRoot, 'src', 'client', 'styles', 'adapter.css'), 'utf8'),
  ]);
  const rawCss = `${tokensCss}\n${baseCss}\n${adapterCss}`;
  const cssCode = (await esbuild.transform(rawCss, { loader: 'css', minify: true, charset: 'utf8' })).code.trim();

  const clientBuild = await esbuild.build({
    entryPoints: [join(dshRoot, 'src', 'client', 'index.js')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['es2022'],
    charset: 'utf8',
    minify: true,
    external: PLATFORM_EXTERNALS,
    write: false,
  });

  const cjsBody = clientBuild.outputFiles[0].text;
  const wrapped = [
    `window.__ModuleLoader__.load({`,
    `  id: ${JSON.stringify(pkgName)},`,
    `  meta() {`,
    `    return {`,
    `      stylesheets: {`,
    `        'console.css': {`,
    `          text: () => ${JSON.stringify(cssCode)},`,
    `        },`,
    `      },`,
    `    };`,
    `  },`,
    `  factory(require) {`,
    `    var module = { exports: {} };`,
    `    var exports = module.exports;`,
    cjsBody,
    `    return module.exports;`,
    `  },`,
    `});`,
    ``,
  ].join('\n');

  await writeFile(join(libDir, 'client.js'), wrapped, 'utf8');
}

async function copyPackageFiles(version) {
  const rawManifest = JSON.parse(await readFile(join(dshRoot, 'manifest', 'package.json'), 'utf8'));
  // Strip dev-only `prepare` script so installing the prebuilt tarball never tries to run scripts/build.mjs
  const publishPkg = { ...rawManifest };
  if (publishPkg.scripts) {
    publishPkg.scripts = {};
  }
  await writeFile(join(outDir, 'package.json'), `${JSON.stringify(publishPkg, null, 2)}\n`, 'utf8');
  await cp(join(dshRoot, 'cordis.patch.yml'), join(outDir, 'cordis.patch.yml'), { force: true });
  await cp(join(dshRoot, 'locale'), join(outDir, 'locale'), { recursive: true, force: true });
  await cp(join(dshRoot, 'assets'), join(outDir, 'assets'), { recursive: true, force: true });
  await cp(join(dshRoot, 'assets'), join(libDir, 'assets'), { recursive: true, force: true });
  await cp(join(repoRoot, 'LICENSE'), join(outDir, 'LICENSE'), { force: true });
  if (existsSync(join(repoRoot, 'THIRD_PARTY_NOTICES.md'))) {
    await cp(join(repoRoot, 'THIRD_PARTY_NOTICES.md'), join(outDir, 'THIRD_PARTY_NOTICES.md'), { force: true });
  }
  // Ship a standalone DeepSeek Harness README.md in dist/dsh/ with canonical HTTPS asset/license links.
  const standaloneReadme = `<p align="center">
  <img src="./assets/logo.png" alt="Model Scheduler" width="96" height="96" />
</p>

<h1 align="center">Model Scheduler for DeepSeek Harness</h1>

<p align="center">
  Multi-model priority routing, automatic failover, quota & balance dashboard, official CLI manager, custom multilingual triggers, optional Google Colab workbench, and a 6-language 11-tab Web Client console for <strong>DeepSeek Harness</strong>.
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/docs/images/console-dsh-routing-en.png" alt="Model Scheduler Console — DeepSeek Harness" width="100%" />
</p>

## Requirements

- DeepSeek Harness (\`dsh\`) \`>= 0.4.0-rc.1\`
- Node.js \`>= 24.0.0\`

## Installation

**Option A: Install from release tarball**

\`\`\`bash
dsh plugin --profile web add ./dist/dsh-model-scheduler-${version}.tgz
\`\`\`

Use \`--profile desktop\` when installing into the DeepSeek Harness desktop app.

**Option B: Custom Plugin Index (Discover Page)**

In DeepSeek Harness, open **Plugins → Experimental → Custom Plugin Index**, then add this index URL under **Discover → Add Index Source**:

\`\`\`text
https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/adapters/dsh/market/index.json
\`\`\`

**Option C: Release Archive**

Download \`dsh-model-scheduler-${version}.tgz\` from the [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) page, verify it against \`SHA256SUMS.txt\`, and install it with \`dsh plugin --profile web add\`.

## Usage

- **Two Native Entry Points**: Open the full-page console from the DeepSeek Harness left sidebar, or keep a companion tab docked in the right sidebar during sessions.
- **Workflow & Failover Modes**: Toggle **Detail Planning & Implementation** on for 4-stage multi-model collaboration, or turn it off for direct failover-only model routing in chat.
- **Optional Google Colab Workbench**: Enable Colab monitoring in **CLI Tools** to check compute balance, manage runtimes, run quick presets, and browse remote files.
- **6 Languages**: Choose **Sync App Language** (defaulting to English for other languages) or manually select Chinese, English, Japanese, Korean, Russian, or Latin.

## Privacy & Compliance

- Runs locally on your machine. API keys stay on your device, are excluded from backups, redacted from logs, and never exposed to AI models.
- Uses your own accounts, API keys, and official CLIs without token extraction or account sharing.

## License

[Apache-2.0 License](https://github.com/EncoTime/Model_Scheduler/blob/main/LICENSE) · [Third-Party Notices](https://github.com/EncoTime/Model_Scheduler/blob/main/THIRD_PARTY_NOTICES.md) · Contact: \`CoffeeOwl@encotime.com\`
`;
  await writeFile(join(outDir, 'README.md'), standaloneReadme, 'utf8');
}

async function main() {
  const version = await verifyDshVersionParity();
  const localeInfo = await verifyLocales({
    coreDir: join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
    overlayDir: join(dshRoot, 'src', 'client', 'locales-overlay'),
  });
  await verifyStyleRules({
    cssPaths: [
      join(dshRoot, 'src', 'client', 'styles', 'tokens.css'),
      join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'),
      join(dshRoot, 'src', 'client', 'styles', 'adapter.css'),
    ],
    clientDirs: [join(repoRoot, 'packages', 'ui', 'src'), join(dshRoot, 'src', 'client')],
  });

  const pkg = JSON.parse(await readFile(join(dshRoot, 'manifest', 'package.json'), 'utf8'));

  await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  await mkdir(join(libDir, 'scripts'), { recursive: true });
  await mkdir(join(libDir, 'assets'), { recursive: true });

  await buildHost();
  await buildClient(pkg.name);
  await copyPackageFiles(version);
  await verifyDshBoundary({ distDshDir: outDir });

  console.log(
    `Build OK: dsh-model-scheduler v${version} (${localeInfo.langCount} locales x ${localeInfo.keyCount} keys) -> dist/dsh/`,
  );
}

await main();
