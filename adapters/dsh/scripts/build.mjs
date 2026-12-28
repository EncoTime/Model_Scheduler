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
  const pkg = JSON.parse(await readFile(join(dshRoot, 'manifest', 'package.json'), 'utf8'));
  const expected = String(pkg.version || '').trim();
  const serviceSrc = await readFile(join(dshRoot, 'src', 'host', 'service.mjs'), 'utf8');
  const storeProfileSrc = await readFile(join(dshRoot, 'src', 'store-profile.mjs'), 'utf8');
  const quotaSrc = await readFile(join(dshRoot, 'src', 'dsh-quota.mjs'), 'utf8');
  const releaseSrc = await readFile(join(dshRoot, 'src', 'release-check.mjs'), 'utf8');
  const clientSrc = await readFile(join(dshRoot, 'src', 'client', 'dsh-extensions.js'), 'utf8');

  const checks = [
    ['host/service.mjs', /export const PLUGIN_VERSION = '([^']+)'/u.exec(serviceSrc)?.[1]],
    ['store-profile.mjs', /defaultPluginVersion:\s*'([^']+)'/u.exec(storeProfileSrc)?.[1]],
    ['dsh-quota.mjs', /pluginVersion = '([^']+)'/u.exec(quotaSrc)?.[1]],
    ['release-check.mjs', /currentVersion = '([^']+)'/u.exec(releaseSrc)?.[1]],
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

async function copyPackageFiles() {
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
  // Ship a standalone README.md in dist/dsh/ with canonical HTTPS asset/license links.
  if (existsSync(join(repoRoot, 'README.md'))) {
    const rawReadme = await readFile(join(repoRoot, 'README.md'), 'utf8');
    const standaloneReadme = rawReadme
      .replace(/<!--\s*GITHUB-DSH-ONLY-(?:START|END)\s*-->\r?\n?/gu, '')
      .replace(/\.\/plugin\/assets\//gu, './assets/')
      .replace(/\.\/docs\/images\//gu, 'https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/docs/images/')
      .replace(/\r?\n<p align="center">\r?\n\s*<strong>English<\/strong>[^\n]*README\.zh-CN\.md[^\n]*\r?\n<\/p>\r?\n/u, '\n')
      .replace(/\[([^\]]+)\]\(\.\/LICENSE\)/gu, '[$1](https://github.com/EncoTime/Model_Scheduler/blob/main/LICENSE)')
      .replace(
        /\[([^\]]+)\]\(\.\/THIRD_PARTY_NOTICES\.md\)/gu,
        '[$1](https://github.com/EncoTime/Model_Scheduler/blob/main/THIRD_PARTY_NOTICES.md)',
      );
    await writeFile(join(outDir, 'README.md'), standaloneReadme, 'utf8');
  }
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

  await rm(outDir, { recursive: true, force: true });
  await mkdir(join(libDir, 'scripts'), { recursive: true });
  await mkdir(join(libDir, 'assets'), { recursive: true });

  await buildHost();
  await buildClient(pkg.name);
  await copyPackageFiles();

  console.log(
    `Build OK: dsh-model-scheduler v${version} (${localeInfo.langCount} locales x ${localeInfo.keyCount} keys) -> dist/dsh/`,
  );
}

await main();
