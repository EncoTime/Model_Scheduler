/**
 * Generator & strict Format-1 validator for DeepSeek Harness Plugin Market Index (`market/index.json`).
 * Mirrors `@deepseek-ai/dsh-plugin-market-index` rules with zero external runtime dependencies.
 */

import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';

const dshRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = resolve(dshRoot, '..', '..');

export const MAX_INLINE_ICON_BYTES = 32 * 1024;
const MAX_PUBLISH_TIMESTAMP = 1e11;
const PACKAGE_NAME_MAX_LENGTH = 214;

const LANGUAGE_ID_RE = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/u;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const NUMERIC = '(?:0|[1-9]\\d*)';
const PRERELEASE_PART = `(?:${NUMERIC}|\\d*[a-zA-Z-][0-9a-zA-Z-]*)`;
const SEMVER_RE = new RegExp(
  `^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}(?:-${PRERELEASE_PART}(?:\\.${PRERELEASE_PART})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?$`,
  'u',
);
const COMMIT_RE = /^[0-9a-f]{40}$/u;
const PATH_SEGMENT_RE = /^[A-Za-z0-9._@+-]+$/u;
const DATA_ICON_RE = /^data:(?:image\/svg\+xml|image\/png|image\/jpeg|image\/webp);base64,([A-Za-z0-9+/]*={0,2})$/u;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export const DEFAULT_HTTPS_INDEX_URL =
  'https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/adapters/dsh/market/index.json';
export const DEFAULT_GIT_INDEX_URL =
  'git+https://github.com/EncoTime/Model_Scheduler.git';

function fail(path, reason) {
  throw new Error(`${path} ${reason}`);
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function assertObject(value, path) {
  if (!isPlainObject(value)) fail(path, 'must be an object');
  return value;
}

function assertNonEmptyString(value, path) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(path, 'must be a string with a non-whitespace character');
  }
  return value;
}

function assertLocalizedText(value, path) {
  if (typeof value === 'string') return assertNonEmptyString(value, path);
  const obj = assertObject(value, path);
  for (const [lang, text] of Object.entries(obj)) {
    if (!LANGUAGE_ID_RE.test(lang)) fail(`${path}.${lang}`, 'must be keyed by a lowercase language id');
    assertNonEmptyString(text, `${path}.${lang}`);
  }
  if (!Object.hasOwn(obj, 'en')) fail(path, 'must contain en');
  return obj;
}

function assertHttpUrl(value, path, protocols) {
  const text = assertNonEmptyString(value, path);
  let url;
  try {
    url = new URL(text);
  } catch {
    fail(path, 'must be an absolute URL');
  }
  if (!protocols.includes(url.protocol)) fail(path, `must use ${protocols.join(' or ')}`);
  if (url.username !== '' || url.password !== '') fail(path, 'must not contain credentials');
  if (url.href.includes('?') || url.href.includes('#')) fail(path, 'must not contain a query or fragment');
  return url;
}

function assertPackagePath(value, path) {
  const text = assertNonEmptyString(value, path);
  const segs = text.split('/');
  if (segs.some((seg) => seg === '.' || seg === '..' || !PATH_SEGMENT_RE.test(seg))) {
    fail(path, 'must be a relative directory of safe segments without . or ..');
  }
  return text;
}

function assertIcon(value, path, indexUrl) {
  const text = assertNonEmptyString(value, path);
  if (text.startsWith('data:')) {
    const match = DATA_ICON_RE.exec(text);
    const payload = match?.[1];
    if (!payload || !BASE64_RE.test(payload)) {
      fail(path, 'must be a base64 SVG, PNG, JPEG, or WebP data URL');
    }
    const decodedBytes =
      (payload.length / 4) * 3 - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
    if (decodedBytes > MAX_INLINE_ICON_BYTES) {
      fail(path, `must not exceed ${MAX_INLINE_ICON_BYTES / 1024} KiB of decoded bytes`);
    }
    return { decodedBytes, url: text };
  }
  if (indexUrl.protocol.startsWith('git+') && !URL.canParse(text)) {
    fail(path, 'Git indexes require an absolute HTTPS or inline icon URL');
  }
  let resolved;
  try {
    resolved = new URL(text, indexUrl);
  } catch {
    fail(path, 'must be a URL reference');
  }
  if (resolved.protocol !== 'https:' && (resolved.origin === 'null' || resolved.origin !== indexUrl.origin)) {
    fail(path, 'must resolve to https or the index origin');
  }
  return { decodedBytes: 0, url: resolved.href };
}

export function validateMarketIndex(doc, indexUrlStr = DEFAULT_HTTPS_INDEX_URL) {
  if (!URL.canParse(indexUrlStr)) fail('$', `index URL ${JSON.stringify(indexUrlStr)} must be an absolute URL`);
  const baseUrl = new URL(indexUrlStr);
  const root = assertObject(doc, '$');
  if (root.format !== 1) fail('$.format', 'must be 1');
  assertLocalizedText(root.title, '$.title');
  if (Object.hasOwn(root, 'description')) assertLocalizedText(root.description, '$.description');

  const meta = root.metadata === undefined ? {} : assertObject(root.metadata, '$.metadata');
  const categories = meta.categories === undefined ? {} : assertObject(meta.categories, '$.metadata.categories');
  for (const [id, entry] of Object.entries(categories)) {
    if (!id) fail('$.metadata.categories', 'must not declare an empty id');
    assertLocalizedText(assertObject(entry, `$.metadata.categories.${id}`).title, `$.metadata.categories.${id}.title`);
  }
  const labels = meta.labels === undefined ? {} : assertObject(meta.labels, '$.metadata.labels');
  for (const [id, entry] of Object.entries(labels)) {
    if (!id) fail('$.metadata.labels', 'must not declare an empty id');
    assertLocalizedText(assertObject(entry, `$.metadata.labels.${id}`).title, `$.metadata.labels.${id}.title`);
  }
  const sortKeys = meta.sortKeys === undefined ? {} : assertObject(meta.sortKeys, '$.metadata.sortKeys');
  for (const [id, entry] of Object.entries(sortKeys)) {
    if (!id) fail('$.metadata.sortKeys', 'must not declare an empty id');
    const decl = assertObject(entry, `$.metadata.sortKeys.${id}`);
    assertLocalizedText(decl.title, `$.metadata.sortKeys.${id}.title`);
    if (decl.order !== 'asc' && decl.order !== 'desc') fail(`$.metadata.sortKeys.${id}.order`, 'must be "asc" or "desc"');
  }

  if (!Array.isArray(root.plugins)) fail('$.plugins', 'must be an array');
  const seenPlugins = new Set();
  for (let i = 0; i < root.plugins.length; i++) {
    const pPath = `$.plugins[${i}]`;
    const p = assertObject(root.plugins[i], pPath);
    const name = assertNonEmptyString(p.name, `${pPath}.name`);
    if (name.length > PACKAGE_NAME_MAX_LENGTH || !PACKAGE_NAME_RE.test(name)) {
      fail(`${pPath}.name`, 'must be a valid npm package name');
    }
    if (seenPlugins.has(name)) fail(`${pPath}.name`, `duplicates ${name}`);
    seenPlugins.add(name);

    if (Object.hasOwn(p, 'title')) assertLocalizedText(p.title, `${pPath}.title`);
    if (Object.hasOwn(p, 'description')) assertLocalizedText(p.description, `${pPath}.description`);
    if (Object.hasOwn(p, 'icon')) assertIcon(p.icon, `${pPath}.icon`, baseUrl);
    if (Object.hasOwn(p, 'author')) assertNonEmptyString(p.author, `${pPath}.author`);
    if (Object.hasOwn(p, 'homepage')) {
      const hpText = assertNonEmptyString(p.homepage, `${pPath}.homepage`);
      if (!URL.canParse(hpText)) fail(`${pPath}.homepage`, 'must be an absolute URL');
      const hpUrl = new URL(hpText);
      if (hpUrl.protocol !== 'https:' && hpUrl.protocol !== 'http:') {
        fail(`${pPath}.homepage`, 'must use https: or http:');
      }
    }
    if (Object.hasOwn(p, 'repository')) {
      const repo = assertObject(p.repository, `${pPath}.repository`);
      assertHttpUrl(repo.url, `${pPath}.repository.url`, ['https:', 'http:']);
      if (Object.hasOwn(repo, 'directory')) assertPackagePath(repo.directory, `${pPath}.repository.directory`);
    }

    if (p.metadata !== undefined && p.metadata !== null) {
      const pm = assertObject(p.metadata, `${pPath}.metadata`);
      if (pm.category !== undefined && pm.category !== null) {
        const cat = assertNonEmptyString(pm.category, `${pPath}.metadata.category`);
        if (!Object.hasOwn(categories, cat)) fail(`${pPath}.metadata.category`, `references undeclared id "${cat}"`);
      }
      if (pm.keywords !== undefined && pm.keywords !== null) {
        if (!Array.isArray(pm.keywords)) fail(`${pPath}.metadata.keywords`, 'must be an array');
        pm.keywords.forEach((kw, j) => {
          if (typeof kw !== 'string') fail(`${pPath}.metadata.keywords[${j}]`, 'must be a string');
        });
      }
      if (pm.labels !== undefined && pm.labels !== null) {
        if (!Array.isArray(pm.labels)) fail(`${pPath}.metadata.labels`, 'must be an array');
        const seenLabels = new Set();
        pm.labels.forEach((lb, j) => {
          const lbId = assertNonEmptyString(lb, `${pPath}.metadata.labels[${j}]`);
          if (!Object.hasOwn(labels, lbId)) fail(`${pPath}.metadata.labels[${j}]`, `references undeclared id "${lbId}"`);
          if (seenLabels.has(lbId)) fail(`${pPath}.metadata.labels`, `repeats label "${lbId}"`);
          seenLabels.add(lbId);
        });
      }
      if (pm.sortKeys !== undefined && pm.sortKeys !== null) {
        const sk = assertObject(pm.sortKeys, `${pPath}.metadata.sortKeys`);
        for (const [k, v] of Object.entries(sk)) {
          if (!Object.hasOwn(sortKeys, k)) fail(`${pPath}.metadata.sortKeys.${k}`, `references undeclared id "${k}"`);
          if (v !== null && (typeof v !== 'number' || !Number.isFinite(v))) {
            fail(`${pPath}.metadata.sortKeys.${k}`, 'must be a finite number or null');
          }
        }
      }
    }

    if (!Array.isArray(p.versions) || p.versions.length === 0) {
      fail(`${pPath}.versions`, 'must be a non-empty array');
    }
    const seenVersions = new Set();
    for (let j = 0; j < p.versions.length; j++) {
      const vPath = `${pPath}.versions[${j}]`;
      const ver = assertObject(p.versions[j], vPath);
      const verStr = assertNonEmptyString(ver.version, `${vPath}.version`);
      if (!SEMVER_RE.test(verStr)) fail(`${vPath}.version`, 'must be an exact SemVer version');
      if (seenVersions.has(verStr)) fail(`${vPath}.version`, `duplicates ${verStr}`);
      seenVersions.add(verStr);
      if (
        typeof ver.publishTimestamp !== 'number' ||
        !Number.isInteger(ver.publishTimestamp) ||
        ver.publishTimestamp < 0 ||
        ver.publishTimestamp >= MAX_PUBLISH_TIMESTAMP
      ) {
        fail(`${vPath}.publishTimestamp`, 'must be an integer number of Unix seconds in [0, 10^11)');
      }
      const src = assertObject(ver.source, `${vPath}.source`);
      if (src.type === 'npm') {
        if (Object.hasOwn(src, 'registry')) {
          assertHttpUrl(src.registry, `${vPath}.source.registry`, ['https:', 'http:']);
        }
      } else if (src.type === 'git') {
        const gUrl = assertHttpUrl(src.url, `${vPath}.source.url`, ['https:']);
        if (gUrl.href !== src.url) fail(`${vPath}.source.url`, 'must be a canonical URL');
        if (!/^(?:\/[^/]+){2,}$/u.test(gUrl.pathname)) {
          fail(`${vPath}.source.url`, 'must name a repository with at least two path segments');
        }
        if (/\.(?:tgz|tar\.gz)$/iu.test(gUrl.pathname)) {
          fail(`${vPath}.source.url`, 'must name a repository, not a tarball');
        }
        const commit = assertNonEmptyString(src.commit, `${vPath}.source.commit`);
        if (!COMMIT_RE.test(commit)) fail(`${vPath}.source.commit`, 'must be a lowercase 40-hex-digit commit SHA');
        if (Object.hasOwn(src, 'path')) assertPackagePath(src.path, `${vPath}.source.path`);
      } else {
        fail(`${vPath}.source.type`, 'must be "npm" or "git"');
      }
      if (ver.engines !== undefined) {
        const eng = assertObject(ver.engines, `${vPath}.engines`);
        if (Object.hasOwn(eng, 'dsh')) {
          const range = assertNonEmptyString(eng.dsh, `${vPath}.engines.dsh`);
          if (range.startsWith('workspace:')) fail(`${vPath}.engines.dsh`, 'must not be a workspace: range');
        }
      }
    }
  }
  return { ok: true, pluginCount: root.plugins.length };
}

function normalizeAuthorName(author) {
  const raw = typeof author === 'string' ? author : author?.name || '';
  return String(raw)
    .replace(/<[^>]*>/gu, '')
    .replace(/\([^)]*\)/gu, '')
    .trim();
}

function normalizeRepoWebUrl(repoField) {
  const raw = typeof repoField === 'string' ? repoField : repoField?.url || '';
  return String(raw)
    .trim()
    .replace(/^git\+/iu, '')
    .replace(/\.git$/iu, '')
    .replace(/\/+$/u, '');
}

function resolveGitVersions(pkgName, repoUrl, sourceType) {
  const manifestPkgRaw = execFileSync('git', ['show', 'HEAD:adapters/dsh/manifest/package.json'], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  const manifestPkg = JSON.parse(manifestPkgRaw);
  const expectedVersion = String(manifestPkg.version || '').trim();

  // Prefer the clean orphan `dist/dsh` distribution branch (local or origin remote),
  // so market index entries point straight to the standalone publishable package tree.
  const candidates = ['refs/heads/dist/dsh', 'refs/remotes/origin/dist/dsh'];
  for (const ref of candidates) {
    let refSha = '';
    try {
      refSha = execFileSync('git', ['rev-parse', '--verify', ref], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      continue;
    }
    if (!COMMIT_RE.test(refSha)) continue;
    const distPkgRaw = execFileSync('git', ['show', `${ref}:package.json`], {
      cwd: rootDir,
      encoding: 'utf8',
    });
    const distPkg = JSON.parse(distPkgRaw);
    const tsLine = execFileSync('git', ['show', '-s', '--format=%ct', refSha], {
      cwd: rootDir,
      encoding: 'utf8',
    }).trim();
    const publishTimestamp = Number.parseInt(tsLine, 10);
    if (distPkg.name !== pkgName || !SEMVER_RE.test(distPkg.version) || !Number.isInteger(publishTimestamp)) {
      throw new Error(`Invalid package metadata on ${ref}: name=${distPkg.name}, version=${distPkg.version}`);
    }
    if (sourceType === 'git' && distPkg.version !== expectedVersion) {
      throw new Error(
        `Stale ${ref} branch (v${distPkg.version} !== manifest v${expectedVersion}). Run "npm run pack:all && node scripts/export-dist-branches.mjs --target dsh --commit" first.`,
      );
    }
    return [
      {
        version: distPkg.version,
        publishTimestamp,
        source: sourceType === 'npm' ? { type: 'npm' } : { type: 'git', url: repoUrl, commit: refSha },
        ...(distPkg.engines?.dsh ? { engines: { dsh: String(distPkg.engines.dsh).trim() } } : {}),
      },
    ];
  }

  if (sourceType === 'git') {
    throw new Error(
      'Missing dist/dsh branch (checked refs/heads/dist/dsh and refs/remotes/origin/dist/dsh). Run "npm run pack:all && node scripts/export-dist-branches.mjs --target dsh --commit" before generating a git market index.',
    );
  }

  const versions = [];

  const rawTags = execFileSync('git', ['tag', '-l', 'v*'], { cwd: rootDir, encoding: 'utf8' })
    .split(/\r?\n/u)
    .map((t) => t.trim())
    .filter(Boolean);

  for (const tag of rawTags) {
    const ver = tag.replace(/^v/u, '');
    if (!SEMVER_RE.test(ver)) continue;
    try {
      const tagPkgRaw = execFileSync('git', ['show', `${tag}:adapters/dsh/manifest/package.json`], {
        cwd: rootDir,
        encoding: 'utf8',
      });
      const tagPkg = JSON.parse(tagPkgRaw);
      if (tagPkg.name !== pkgName || tagPkg.version !== ver) continue;
      const metaLine = execFileSync('git', ['show', '-s', '--format=%H %ct', `${tag}^{commit}`], {
        cwd: rootDir,
        encoding: 'utf8',
      }).trim();
      const [commit, tsStr] = metaLine.split(/\s+/u);
      const publishTimestamp = Number.parseInt(tsStr, 10);
      if (!COMMIT_RE.test(commit) || !Number.isInteger(publishTimestamp)) continue;
      versions.push({
        version: ver,
        publishTimestamp,
        source: sourceType === 'npm' ? { type: 'npm' } : { type: 'git', url: repoUrl, commit },
        ...(tagPkg.engines?.dsh ? { engines: { dsh: String(tagPkg.engines.dsh).trim() } } : {}),
      });
    } catch {
      // skip non-matching or non-commit tags
    }
  }

  if (versions.length === 0) {
    const pkgRaw = execFileSync('git', ['show', 'HEAD:adapters/dsh/manifest/package.json'], { cwd: rootDir, encoding: 'utf8' });
    const headPkg = JSON.parse(pkgRaw);
    const metaLine = execFileSync('git', ['show', '-s', '--format=%H %ct', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
    }).trim();
    const [commit, tsStr] = metaLine.split(/\s+/u);
    versions.push({
      version: headPkg.version,
      publishTimestamp: Number.parseInt(tsStr, 10),
      source: sourceType === 'npm' ? { type: 'npm' } : { type: 'git', url: repoUrl, commit },
      ...(headPkg.engines?.dsh ? { engines: { dsh: String(headPkg.engines.dsh).trim() } } : {}),
    });
  }

  versions.sort((a, b) => b.publishTimestamp - a.publishTimestamp);
  return versions;
}

export async function buildMarketIndex({
  sourceType = 'git',
  outPath = join(dshRoot, 'market', 'index.json'),
} = {}) {
  const pkg = JSON.parse(await readFile(join(dshRoot, 'manifest', 'package.json'), 'utf8'));
  const localeEn = JSON.parse(await readFile(join(dshRoot, 'locale', 'en.json'), 'utf8'));
  const localeZh = JSON.parse(await readFile(join(dshRoot, 'locale', 'zh.json'), 'utf8'));
  const logoBuf = await readFile(join(dshRoot, 'assets', 'logo.png'));
  if (logoBuf.byteLength > MAX_INLINE_ICON_BYTES) {
    throw new Error(`assets/logo.png (${logoBuf.byteLength} bytes) exceeds 32 KiB inline icon limit`);
  }

  const repoUrl = normalizeRepoWebUrl(pkg.repository);
  const author = normalizeAuthorName(pkg.author);
  const versions = resolveGitVersions(pkg.name, repoUrl, sourceType);

  const indexDoc = {
    format: 1,
    title: {
      en: 'Model Scheduler for DeepSeek Harness',
      zh: 'Model Scheduler（DeepSeek Harness 插件源）',
    },
    description: {
      en: 'Official plugin index for Model Scheduler on DeepSeek Harness.',
      zh: 'DeepSeek Harness 多模型合规调度器（Model Scheduler）官方插件索引源。',
    },
    metadata: {
      categories: {
        orchestration: {
          title: {
            en: 'Multi-Model & Routing',
            zh: '多模型调度',
          },
        },
      },
      labels: {
        'multi-model': {
          title: {
            en: 'Multi-Model',
            zh: '多模型',
          },
        },
        failover: {
          title: {
            en: 'Auto-Failover',
            zh: '自动故障转移',
          },
        },
        'quota-monitor': {
          title: {
            en: 'Quota Monitor',
            zh: '额度监控',
          },
        },
        'console-ui': {
          title: {
            en: 'Visual Console',
            zh: '可视化控制台',
          },
        },
        colab: {
          title: {
            en: 'Colab (Optional)',
            zh: 'Colab（可选）',
          },
        },
      },
    },
    plugins: [
      {
        name: pkg.name,
        title: {
          en: localeEn.meta?.title || pkg.name,
          zh: localeZh.meta?.title || localeEn.meta?.title || pkg.name,
        },
        description: {
          en: localeEn.meta?.description || pkg.description,
          zh: localeZh.meta?.description || localeEn.meta?.description || pkg.description,
        },
        icon: `data:image/png;base64,${logoBuf.toString('base64')}`,
        ...(author ? { author } : {}),
        ...(pkg.homepage ? { homepage: pkg.homepage } : {}),
        ...(repoUrl ? { repository: { url: repoUrl } } : {}),
        metadata: {
          category: 'orchestration',
          labels: ['multi-model', 'failover', 'quota-monitor', 'console-ui', 'colab'],
          keywords: Array.isArray(pkg.keywords) ? pkg.keywords : [],
        },
        versions,
      },
    ],
  };

  validateMarketIndex(indexDoc, DEFAULT_HTTPS_INDEX_URL);
  validateMarketIndex(indexDoc, DEFAULT_GIT_INDEX_URL);

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(indexDoc, null, 2)}\n`, 'utf8');

  return {
    outPath,
    iconBytes: logoBuf.byteLength,
    versionCount: versions.length,
    latestVersion: versions[0]?.version || '',
    commit: versions[0]?.source?.commit || '',
  };
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  const sourceFlagIdx = process.argv.indexOf('--source');
  const sourceType = sourceFlagIdx !== -1 && process.argv[sourceFlagIdx + 1] === 'npm' ? 'npm' : 'git';
  const result = await buildMarketIndex({ sourceType });
  console.log(
    `Market index OK: ${result.outPath} (${result.versionCount} version(s), latest=v${result.latestVersion}, icon=${result.iconBytes}B, source=${sourceType})`,
  );
}
