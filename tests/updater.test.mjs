import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { syncDeployedTriggers } from '../scripts/build.mjs';
import { buildIsolatedRunnerEnv } from '#core/runners/base.mjs';
import { translateServerMessage } from '#agy/ui/i18n.js';
import { createZipBuffer } from '#agy/zip-util.mjs';
import {
  checkGithubRelease,
  copyTreeWithRetry,
  detectInstallChannel,
  isAllowedGithubUrl,
  isMarketplaceSource,
  parseAgyPluginListJson,
  parseChecksumForAsset,
  pruneExtraneousEntries,
  parseGithubRepo,
  pathsOverlap,
  PluginUpdater,
  verifySha256,
} from '#agy/updater.mjs';

test('parseGithubRepo validates owner/repo and full GitHub URLs', () => {
  assert.equal(parseGithubRepo('EncoTime/Model_Scheduler'), 'EncoTime/Model_Scheduler');
  assert.equal(parseGithubRepo('https://github.com/EncoTime/Model_Scheduler.git'), 'EncoTime/Model_Scheduler');
  assert.equal(parseGithubRepo('invalid repo/name'), null);
  assert.equal(parseGithubRepo('http://evil.com/a/b'), null);
});

test('isAllowedGithubUrl restricts downloads strictly to trusted HTTPS GitHub hosts', () => {
  assert.equal(isAllowedGithubUrl('https://api.github.com/repos/EncoTime/Model_Scheduler/releases/latest'), true);
  assert.equal(isAllowedGithubUrl('https://objects.githubusercontent.com/file.zip'), true);
  assert.equal(isAllowedGithubUrl('http://github.com/EncoTime/Model_Scheduler'), false);
  assert.equal(isAllowedGithubUrl('https://evil.example.com/model-scheduler-plugin.zip'), false);
});

test('SHA-256 verification parses SHA256SUMS.txt and catches mismatches', () => {
  const payload = Buffer.from('hello-release-zip');
  const hash = createHash('sha256').update(payload).digest('hex');
  const sums = `${hash}  model-scheduler-plugin.zip\n`;
  const parsed = parseChecksumForAsset(sums, 'model-scheduler-plugin.zip');
  assert.equal(parsed, hash);
  assert.equal(verifySha256(payload, parsed), true);
  assert.equal(verifySha256(Buffer.from('tampered'), parsed), false);
});

test('checkGithubRelease handles 404 gracefully and detects newer semver releases', async () => {
  const notPub = await checkGithubRelease({
    currentVersion: '0.2.0',
    repo: 'EncoTime/Model_Scheduler',
    fetchImpl: async () => new Response('Not Found', { status: 404 }),
  });
  assert.equal(notPub.ok, true);
  assert.equal(notPub.status, 'not_published');
  assert.equal(notPub.hasUpdate, false);

  const hasNew = await checkGithubRelease({
    currentVersion: '0.2.0',
    repo: 'EncoTime/Model_Scheduler',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v0.3.0',
          html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v0.3.0',
          body: 'New features',
          assets: [
            {
              name: 'model-scheduler-plugin.zip',
              browser_download_url: 'https://github.com/EncoTime/Model_Scheduler/releases/download/v0.3.0/model-scheduler-plugin.zip',
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url: 'https://github.com/EncoTime/Model_Scheduler/releases/download/v0.3.0/SHA256SUMS.txt',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
  });
  assert.equal(hasNew.ok, true);
  assert.equal(hasNew.status, 'update_available');
  assert.equal(hasNew.latestVersion, '0.3.0');
  assert.equal(hasNew.hasUpdate, true);
  assert.ok(hasNew.assetUrl.endsWith('model-scheduler-plugin.zip'));
});

test('compliance hardening: third-party runner env strips host tokens and shipped bundle has zero internal RPC calls', async () => {
  const env = buildIsolatedRunnerEnv(
    { DEEPSEEK_API_KEY: 'sk-only-deepseek' },
    {
      PATH: '/usr/bin',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-host-csrf',
      ANTIGRAVITY_LS_ADDRESS: 'localhost:5387',
      CODEIUM_INTERNAL_KEY: 'secret-codeium',
      OPENAI_API_KEY: 'sk-other-openai',
      ANTHROPIC_API_KEY: 'sk-other-claude',
      OPENCODE_API_KEY: 'oc-other-key',
    },
  );
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.DEEPSEEK_API_KEY, 'sk-only-deepseek');
  assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(env.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(env.CODEIUM_INTERNAL_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.OPENCODE_API_KEY, undefined);

  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const updaterSrc = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'updater.mjs'), 'utf8');
  const buildSrc = await readFile(join(rootDir, 'scripts', 'build.mjs'), 'utf8');
  for (const src of [updaterSrc, buildSrc]) {
    assert.ok(!src.includes('exa.language_server_pb'));
    assert.ok(!src.includes('RefreshMcpServers'));
    assert.ok(!src.includes('x-codeium-csrf-token'));
  }
});

test('Marketplace compatibility: detects Marketplace-managed installs and yields self-updates cleanly', async () => {
  assert.equal(isMarketplaceSource('antigravity-plugins-partners'), true);
  assert.equal(isMarketplaceSource('antigravity-plugins-official'), true);
  assert.equal(isMarketplaceSource('local'), false);
  assert.equal(isMarketplaceSource('https://github.com/EncoTime/Model_Scheduler'), false);
  assert.equal(isMarketplaceSource('/tmp/plugin'), false);
  assert.equal(isMarketplaceSource(''), false);

  // 1. Legacy numeric catalog ID directory detection
  const legacyDir = await detectInstallChannel({
    pluginRoot: '/home/user/.gemini/config/plugins/-1870732469773246571',
    env: {},
  });
  assert.equal(legacyDir.managed, true);
  assert.equal(legacyDir.mode, 'marketplace');

  // 2. Official `agy plugin list --json` detection (partner marketplace vs standalone local)
  const parsedList = parseAgyPluginListJson(
    '[{"name":"model-scheduler","version":"1.0.0","source":"antigravity-plugins-partners","path":"/home/user/.gemini/config/plugins/model-scheduler"}]',
  );
  assert.equal(parsedList.length, 1);

  const mpChannel = await detectInstallChannel({
    pluginRoot: '/home/user/.gemini/config/plugins/model-scheduler',
    env: {},
    listPluginsImpl: async () => parsedList,
  });
  assert.equal(mpChannel.managed, true);
  assert.equal(mpChannel.source, 'antigravity-plugins-partners');

  const localChannel = await detectInstallChannel({
    pluginRoot: '/home/user/.gemini/config/plugins/model-scheduler',
    env: {},
    listPluginsImpl: async () => [
      { name: 'model-scheduler', version: '1.0.0', path: '/home/user/.gemini/config/plugins/model-scheduler' },
    ],
  });
  assert.equal(localChannel.managed, false);
  assert.equal(localChannel.mode, 'standalone');

  // 3. PluginUpdater yields cleanly when Marketplace-managed (never overwrites pluginRoot)
  const fakeStore = { config: { updater: { repo: 'EncoTime/Model_Scheduler' } } };
  const updater = new PluginUpdater({
    currentVersion: '1.0.0',
    pluginRoot: '/home/user/.gemini/config/plugins/model-scheduler',
    store: fakeStore,
    cliManager: null,
    listPluginsImpl: async () => parsedList,
  });
  const checkState = await updater.check();
  assert.equal(checkState.installChannel.managed, true);
  assert.equal(checkState.lastCheck.status, 'marketplace_managed');
  assert.equal(checkState.lastCheck.hasUpdate, false);

  const updState = updater.startUpdate();
  assert.equal(updState.job.state, 'succeeded');
  assert.equal(updState.job.restartRequired, false);
  assert.ok(updState.job.log.includes('Marketplace'));
});

test('pathsOverlap detects equal, nested, parent, .., Windows case variants, symlink aliases, and avoids sibling prefixes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-paths-overlap-'));
  try {
    const plugin = join(root, 'plugin');
    const data = join(root, 'plugin-data');
    await mkdir(plugin, { recursive: true });
    await mkdir(data, { recursive: true });

    assert.equal(pathsOverlap(plugin, plugin), true);
    assert.equal(pathsOverlap(plugin, join(plugin, 'nested', 'data')), true);
    assert.equal(pathsOverlap(join(plugin, 'nested', 'data'), plugin), true);
    assert.equal(pathsOverlap(join(root, 'other', '..', 'plugin'), join(plugin, 'data')), true);
    assert.equal(pathsOverlap(plugin, data), false);
    assert.equal(pathsOverlap('/opt/plugin', '/opt/plugin-data'), false);
    assert.equal(pathsOverlap('', plugin), false);

    // Windows case-insensitive comparisons only when platform=win32
    assert.equal(
      pathsOverlap('C:\\Plugins\\ModelScheduler', 'c:/plugins/modelscheduler/data', { platform: 'win32' }),
      true,
    );
    assert.equal(
      pathsOverlap('C:\\Plugins\\ModelScheduler', 'c:/plugins/modelscheduler-data', { platform: 'win32' }),
      false,
    );

    // Windows extended-length and UNC prefixes are normalized before overlap comparison
    assert.equal(
      pathsOverlap('\\\\?\\C:\\Plugins\\ModelScheduler', '\\\\?\\C:\\Plugins\\ModelScheduler\\data', { platform: 'win32' }),
      true,
    );
    assert.equal(
      pathsOverlap('\\\\?\\C:\\Plugins\\ModelScheduler', '\\\\?\\C:\\Plugins\\ModelScheduler-data', { platform: 'win32' }),
      false,
    );
    assert.equal(
      pathsOverlap('//?/C:/Plugins/ModelScheduler', '\\\\?\\UNC\\server\\share\\plugin', { platform: 'win32' }),
      false,
    );
    assert.equal(
      pathsOverlap('\\\\?\\UNC\\server\\share\\plugin', '//?/UNC/server/share/plugin/data', { platform: 'win32' }),
      true,
    );

    // macOS default filesystems are case-insensitive
    assert.equal(pathsOverlap('/opt/Plugin', '/opt/plugin/data', { platform: 'darwin' }), true);
    assert.equal(pathsOverlap('/opt/Plugin', '/opt/Plugin-Data', { platform: 'darwin' }), false);

    // Symlink alias whose nested data dir does not exist yet is caught via nearest existing ancestor
    const alias = join(root, 'plugin-alias');
    try {
      await symlink(plugin, alias, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(pathsOverlap(plugin, join(alias, 'nested', 'data')), true);
      assert.equal(pathsOverlap(join(alias, 'nested', 'data'), plugin), true);
    } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(err?.code)) throw err;
    }

    // Filesystem root is an ancestor of every absolute path
    assert.equal(pathsOverlap('/', plugin), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PluginUpdater blocks hot-update when dataDir overlaps pluginRoot and leaves nested data untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-updater-overlap-'));
  const origFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (...args) => {
    fetchCalls.push(args);
    throw new Error('unexpected network fetch');
  };
  try {
    const pluginRoot = join(root, 'plugin');
    const dataDir = join(pluginRoot, 'data'); // nested inside pluginRoot
    await mkdir(dataDir, { recursive: true });
    const sentinelConfig = join(dataDir, 'config.json');
    const sentinelSecret = join(dataDir, 'secrets.json');
    const pluginManifest = join(pluginRoot, 'plugin.json');
    await writeFile(sentinelConfig, '{"sentinel":"config"}\n', 'utf8');
    await writeFile(sentinelSecret, '{"sentinel":"secret"}\n', 'utf8');
    await writeFile(pluginManifest, '{"name":"model-scheduler","version":"1.0.0"}\n', 'utf8');

    const store = {
      dataDir,
      config: {
        updater: {
          repo: 'EncoTime/Model_Scheduler',
          defaultRepo: 'EncoTime/Model_Scheduler',
          assetName: 'model-scheduler-plugin.zip',
          checksumAssetName: 'SHA256SUMS.txt',
        },
      },
    };
    const updater = new PluginUpdater({
      currentVersion: '1.0.0',
      pluginRoot,
      store,
      cliManager: null,
    });

    const state = updater.startUpdate();
    assert.equal(state.job.state, 'failed');
    assert.equal(state.job.restartRequired, false);
    assert.ok(state.job.finishedAt);
    assert.match(state.job.log, /数据目录与插件安装目录重叠/u);
    assert.match(state.job.log, /数据目录=/u);
    assert.match(state.job.log, /插件目录=/u);
    assert.doesNotMatch(state.job.log, /\bdataDir\b|\bpluginRoot\b/u);
    assert.equal(fetchCalls.length, 0);

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await readFile(sentinelConfig, 'utf8'), '{"sentinel":"config"}\n');
    assert.equal(await readFile(sentinelSecret, 'utf8'), '{"sentinel":"secret"}\n');
    assert.equal(await readFile(pluginManifest, 'utf8'), '{"name":"model-scheduler","version":"1.0.0"}\n');

    // Reverse nesting: pluginRoot inside dataDir is also blocked
    const outerData = join(root, 'outer-data');
    const innerPlugin = join(outerData, 'plugin');
    await mkdir(join(innerPlugin, 'data'), { recursive: true });
    const innerSentinel = join(innerPlugin, 'data', 'keep.txt');
    await writeFile(innerSentinel, 'untouched', 'utf8');
    const updater2 = new PluginUpdater({
      currentVersion: '1.0.0',
      pluginRoot: innerPlugin,
      store: { ...store, dataDir: outerData },
      cliManager: null,
    });
    const state2 = updater2.startUpdate();
    assert.equal(state2.job.state, 'failed');
    assert.equal(state2.job.restartRequired, false);
    assert.equal(await readFile(innerSentinel, 'utf8'), 'untouched');
    assert.equal(fetchCalls.length, 0);

    // Defense-in-depth: direct _runUpdateJob execution also refuses before fetch/mutation
    const updater3 = new PluginUpdater({
      currentVersion: '1.0.0',
      pluginRoot,
      store,
      cliManager: null,
    });
    updater3.job = {
      state: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      restartRequired: false,
      log: '',
    };
    await updater3._runUpdateJob();
    assert.equal(updater3.job.state, 'failed');
    assert.equal(updater3.job.restartRequired, false);
    assert.equal(fetchCalls.length, 0);
    assert.equal(await readFile(sentinelConfig, 'utf8'), '{"sentinel":"config"}\n');
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

test('checkGithubRelease honors prerelease channel release-list selection and draft filtering', async () => {
  const seenUrls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.includes('/releases/latest')) {
      return new Response(JSON.stringify({ tag_name: 'v1.2.0', assets: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify([
        { tag_name: 'v9.0.0-draft', draft: true },
        { tag_name: 'v1.2.0', draft: false },
        { tag_name: 'v1.3.0-beta.1', draft: false },
        { tag_name: 'not-a-semver', draft: false },
        { tag_name: 'v1.1.0', draft: false },
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const stable = await checkGithubRelease({
    currentVersion: '1.0.0',
    repo: 'EncoTime/Model_Scheduler',
    channel: 'stable',
    fetchImpl,
  });
  assert.equal(stable.ok, true);
  assert.equal(stable.latestVersion, '1.2.0');
  assert.ok(seenUrls[0].endsWith('/releases/latest'));

  const prerelease = await checkGithubRelease({
    currentVersion: '1.0.0',
    repo: 'EncoTime/Model_Scheduler',
    channel: 'prerelease',
    fetchImpl,
  });
  assert.ok(seenUrls[1].includes('/releases?per_page=10'));
  assert.equal(prerelease.ok, true);
  assert.equal(prerelease.status, 'update_available');
  assert.equal(prerelease.latestVersion, '1.3.0-beta.1');
  assert.equal(prerelease.hasUpdate, true);

  const none = await checkGithubRelease({
    currentVersion: '1.0.0',
    repo: 'EncoTime/Model_Scheduler',
    channel: 'prerelease',
    fetchImpl: async () =>
      new Response(
        JSON.stringify([
          { tag_name: 'v9.0.0', draft: true },
          { tag_name: 'nightly' },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
  });
  assert.equal(none.ok, true);
  assert.equal(none.status, 'not_published');
  assert.equal(none.latestVersion, null);
  assert.equal(none.hasUpdate, false);
});

test('checkGithubRelease stable non-SemVer tag returns unparseable_version error instead of up_to_date', async () => {
  const res = await checkGithubRelease({
    currentVersion: '1.2.0',
    repo: 'EncoTime/Model_Scheduler',
    channel: 'stable',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          tag_name: 'nightly',
          html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/nightly',
          assets: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'unparseable_version');
  assert.equal(res.latestVersion, null);
  assert.equal(res.hasUpdate, false);
  assert.match(res.message, /SemVer|nightly/iu);
});

test('copyTreeWithRetry rejects symlinks in extracted update bundles and preserves symlinks for backup/rollback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ms-updater-symlink-'));
  try {
    const src = join(root, 'src');
    const dstReject = join(root, 'dst-reject');
    const dstAllow = join(root, 'dst-allow');
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'plugin.json'), '{"name":"model-scheduler"}\n', 'utf8');
    await writeFile(join(src, 'target.txt'), 'target-content', 'utf8');
    try {
      await symlink('target.txt', join(src, 'link.txt'));
    } catch (err) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(err?.code)) {
        t.skip('File symlink creation requires Developer Mode or Administrator privileges on Windows');
        return;
      }
      throw err;
    }

    await assert.rejects(() => copyTreeWithRetry(src, dstReject), /symlink/i);

    await copyTreeWithRetry(src, dstAllow, { allowSymlinks: true });
    assert.equal((await lstat(join(dstAllow, 'link.txt'))).isSymbolicLink(), true);
    assert.equal(await readlink(join(dstAllow, 'link.txt')), 'target.txt');
    assert.equal(await readFile(join(dstAllow, 'target.txt'), 'utf8'), 'target-content');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('syncDeployedTriggers forwards per-mode orchestratorYield into deployed SKILL.md', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-build-trigger-yield-'));
  try {
    const pluginDir = join(root, 'plugin');
    const dataDir = join(root, 'data');
    const skillDir = join(pluginDir, 'skills', 'tri-model-workflow');
    await mkdir(skillDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const skillPath = join(skillDir, 'SKILL.md');
    await writeFile(
      skillPath,
      '---\nname: tri-model-workflow\ndescription: "old"\n---\n\nbody\n',
      'utf8',
    );
    const yieldSuffix = 'Yield unconditionally to Antigravity native Orchestrator mode';

    await writeFile(
      join(dataDir, 'config.json'),
      JSON.stringify({
        triggerMode: 'keywords',
        orchestratorYield: { keywords: false, global: true },
        triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true }],
      }),
      'utf8',
    );
    const noYield = await syncDeployedTriggers(pluginDir, dataDir);
    assert.equal(noYield.synced, true);
    const noYieldSkill = await readFile(skillPath, 'utf8');
    assert.ok(noYieldSkill.includes('Model Scheduler'));
    assert.ok(!noYieldSkill.includes(yieldSuffix));

    await writeFile(
      join(dataDir, 'config.json'),
      JSON.stringify({
        triggerMode: 'global',
        orchestratorYield: { keywords: false, global: true },
        triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true }],
      }),
      'utf8',
    );
    const yielded = await syncDeployedTriggers(pluginDir, dataDir);
    assert.equal(yielded.synced, true);
    const yieldedSkill = await readFile(skillPath, 'utf8');
    assert.ok(yieldedSkill.includes(yieldSuffix));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PluginUpdater cross-process lock blocks concurrent updates and honors dead-PID locks', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-updater-lock-'));
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error('fetch must not run while updater lock is held');
  };
  try {
    const pluginRoot = join(work, 'plugin');
    const dataDir = join(work, 'data');
    await mkdir(pluginRoot, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const manifestPath = join(pluginRoot, 'plugin.json');
    await writeFile(manifestPath, '{"name":"model-scheduler","version":"1.0.0"}\n', 'utf8');
    const store = {
      dataDir,
      config: {
        updater: {
          repo: 'EncoTime/Model_Scheduler',
          defaultRepo: 'EncoTime/Model_Scheduler',
          assetName: 'model-scheduler-plugin.zip',
          checksumAssetName: 'SHA256SUMS.txt',
          channel: 'stable',
        },
      },
    };
    const updater = new PluginUpdater({
      currentVersion: '1.0.0',
      pluginRoot,
      store,
      listPluginsImpl: async () => [],
    });
    assert.ok(updater.updateLockPath);
    await writeFile(
      updater.updateLockPath,
      `${process.pid}:${Date.now()}:held-by-other-instance\n`,
      'utf8',
    );

    updater.startUpdate();
    for (let i = 0; i < 120 && updater.getState().job.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const blockedState = updater.getState();
    assert.equal(blockedState.job.state, 'failed', blockedState.job.log);
    assert.match(blockedState.job.log, /lock/iu);
    assert.equal(fetchCalls, 0);
    assert.equal(await readFile(manifestPath, 'utf8'), '{"name":"model-scheduler","version":"1.0.0"}\n');

    await rm(updater.updateLockPath, { force: true });
    await writeFile(updater.updateLockPath, `999999:${Date.now()}:dead-owner\n`, 'utf8');
    const release = await updater._acquireUpdateLock({ timeoutMs: 300, staleMs: 60_000 });
    await release();
    await assert.rejects(() => readFile(updater.updateLockPath, 'utf8'), { code: 'ENOENT' });
  } finally {
    globalThis.fetch = origFetch;
    await rm(work, { recursive: true, force: true });
  }
});

test('copyTreeWithRetry reconciles file-to-directory and directory-to-file conflicts for copy and rollback', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-updater-typeflip-'));
  try {
    const src = join(work, 'src');
    const dst = join(work, 'dst');
    await mkdir(join(src, 'block'), { recursive: true });
    await writeFile(join(src, 'flip'), 'new-file-content', 'utf8');
    await writeFile(join(src, 'block', 'child.txt'), 'child-content', 'utf8');

    await mkdir(join(dst, 'flip'), { recursive: true });
    await writeFile(join(dst, 'flip', 'old.txt'), 'old-child', 'utf8');
    await writeFile(join(dst, 'block'), 'old-file-content', 'utf8');

    await copyTreeWithRetry(src, dst);
    assert.equal((await lstat(join(dst, 'flip'))).isFile(), true);
    assert.equal(await readFile(join(dst, 'flip'), 'utf8'), 'new-file-content');
    assert.equal((await lstat(join(dst, 'block'))).isDirectory(), true);
    assert.equal(await readFile(join(dst, 'block', 'child.txt'), 'utf8'), 'child-content');
    assert.equal(
      await lstat(join(dst, 'block', 'old.txt')).then(
        () => true,
        () => false,
      ),
      false,
    );

    // Simulate rollback restoring the previous file/directory layout.
    const backup = join(work, 'backup');
    await mkdir(join(backup, 'flip'), { recursive: true });
    await writeFile(join(backup, 'flip', 'old.txt'), 'old-child', 'utf8');
    await writeFile(join(backup, 'block'), 'old-file-content', 'utf8');
    await copyTreeWithRetry(backup, dst);
    assert.equal((await lstat(join(dst, 'flip'))).isDirectory(), true);
    assert.equal(await readFile(join(dst, 'flip', 'old.txt'), 'utf8'), 'old-child');
    assert.equal((await lstat(join(dst, 'block'))).isFile(), true);
    assert.equal(await readFile(join(dst, 'block'), 'utf8'), 'old-file-content');

    // Top-level destination that is currently a file must become a directory.
    const topSrc = join(work, 'top-src');
    const topDst = join(work, 'top-dst');
    await mkdir(topSrc, { recursive: true });
    await writeFile(join(topSrc, 'a.txt'), 'top-file', 'utf8');
    await writeFile(topDst, 'was-a-file', 'utf8');
    await copyTreeWithRetry(topSrc, topDst);
    assert.equal((await lstat(topDst)).isDirectory(), true);
    assert.equal(await readFile(join(topDst, 'a.txt'), 'utf8'), 'top-file');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('PluginUpdater logs explicit warning when syncSkillTriggers returns { synced: false } and translates cleanly in English', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-updater-syncfalse-'));
  const origFetch = globalThis.fetch;
  try {
    const pluginRoot = join(work, 'plugin');
    const dataDir = join(work, 'data');
    await mkdir(pluginRoot, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(pluginRoot, 'plugin.json'), '{"name":"model-scheduler","version":"1.0.0"}\n', 'utf8');

    // Create a minimal valid update zip WITHOUT skills/tri-model-workflow/SKILL.md
    const zipBuf = createZipBuffer([
      { name: 'plugin.json', data: Buffer.from('{"name":"model-scheduler","version":"1.1.0"}\n', 'utf8') },
      { name: 'server/index.mjs', data: Buffer.from('// stub\n', 'utf8') },
      { name: 'ui/app.html', data: Buffer.from('<!doctype html>\n', 'utf8') },
    ]);
    const zipSha = createHash('sha256').update(zipBuf).digest('hex');
    const checksumTxt = `${zipSha}  model-scheduler-plugin.zip\n`;

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('api.github.com/repos/')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.1.0',
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v1.1.0',
            assets: [
              {
                name: 'model-scheduler-plugin.zip',
                browser_download_url:
                  'https://github.com/EncoTime/Model_Scheduler/releases/download/v1.1.0/model-scheduler-plugin.zip',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://github.com/EncoTime/Model_Scheduler/releases/download/v1.1.0/SHA256SUMS.txt',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.endsWith('SHA256SUMS.txt')) {
        return new Response(checksumTxt, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      if (u.endsWith('model-scheduler-plugin.zip')) {
        return new Response(zipBuf, { status: 200, headers: { 'content-type': 'application/zip' } });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const store = {
      dataDir,
      config: {
        triggerMode: 'keywords',
        orchestratorYield: { keywords: true, global: true },
        triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true }],
        updater: {
          repo: 'EncoTime/Model_Scheduler',
          defaultRepo: 'EncoTime/Model_Scheduler',
          assetName: 'model-scheduler-plugin.zip',
          checksumAssetName: 'SHA256SUMS.txt',
          channel: 'stable',
        },
      },
    };
    const updater = new PluginUpdater({
      currentVersion: '1.0.0',
      pluginRoot,
      store,
      listPluginsImpl: async () => [],
    });

    updater.startUpdate();
    for (let i = 0; i < 200 && updater.getState().job.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const state = updater.getState();
    assert.equal(state.job.state, 'succeeded', state.job.log);
    const warnLine = state.job.log.split('\n').find((line) => line.includes('提示：更新后同步自定义触发词失败'));
    assert.ok(warnLine, `Expected trigger sync warning in job.log, got:\n${state.job.log}`);
    const translated = translateServerMessage('en', warnLine);
    assert.ok(!/[\u4e00-\u9fff]/u.test(translated), `Expected pure English translation, got: ${translated}`);
  } finally {
    globalThis.fetch = origFetch;
    await rm(work, { recursive: true, force: true });
  }
});

test('copyTreeWithRetry preserves a symlinked pluginRoot directory and updates target contents', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-updater-symlink-root-'));
  try {
    const src = join(work, 'src');
    const targetDir = join(work, 'real-plugin');
    const linkRoot = join(work, 'plugin-link');
    await mkdir(src, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(src, 'plugin.json'), '{"version":"2.0.0"}\n', 'utf8');
    await writeFile(join(targetDir, 'plugin.json'), '{"version":"1.0.0"}\n', 'utf8');
    await symlink(targetDir, linkRoot);

    await copyTreeWithRetry(src, linkRoot, { allowSymlinks: false });
    const st = await lstat(linkRoot);
    assert.equal(st.isSymbolicLink(), true, 'symlinked pluginRoot must be preserved');
    assert.equal(await readFile(join(targetDir, 'plugin.json'), 'utf8'), '{"version":"2.0.0"}\n');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('Round 8 updater: parseGithubRepo .git/, readonly non-latch, stale lastCheck reset, and NFD/NFC pruning', async () => {
  assert.equal(parseGithubRepo('https://github.com/EncoTime/Model_Scheduler.git/'), 'EncoTime/Model_Scheduler');

  const work = await mkdtemp(join(tmpdir(), 'ms-upd-r8-'));
  try {
    const { chmod } = await import('node:fs/promises');
    const roRoot = join(work, 'ro-plugin');
    await mkdir(roRoot, { recursive: true });
    await chmod(roRoot, 0o555);
    const updater = new PluginUpdater({
      store: { config: { updater: { defaultRepo: 'EncoTime/Model_Scheduler', repo: '', channel: 'stable' } } },
      pluginRoot: roRoot,
      currentVersion: '1.3.13',
      listPluginsImpl: async () => [],
    });
    const ch1 = await updater.resolveInstallChannel();
    await chmod(roRoot, 0o755);
    const ch2 = await updater.resolveInstallChannel();
    assert.equal(ch1.mode, 'readonly');
    assert.equal(ch2.mode, 'standalone');

    updater.lastCheck = { repo: 'old/repo', hasUpdate: true };
    assert.equal(updater.getState().lastCheck, null);

    const nfcRoot = join(work, 'nfc-root');
    await mkdir(nfcRoot, { recursive: true });
    const nfdName = 'cafe\u0301.md';
    await writeFile(join(nfcRoot, nfdName), 'hello', 'utf8');
    await pruneExtraneousEntries(nfcRoot, new Set(['caf\u00e9.md'.normalize('NFC').toLowerCase()]));
    assert.equal(await readFile(join(nfcRoot, nfdName), 'utf8'), 'hello');

    // C2-R1 Option A: standalone install without agy CLI does not latch _channelResolved so later-installed agy can re-probe
    const noAgyRoot = join(work, 'no-agy-root');
    await mkdir(noAgyRoot, { recursive: true });
    const noAgyUpdater = new PluginUpdater({
      pluginRoot: noAgyRoot,
      currentVersion: '1.3.13',
      store: { dataDir: work, getConfig: () => ({ updater: {} }) },
      cliManager: { resolveExecutable: async () => null },
    });
    const noAgyChannel = await noAgyUpdater.resolveInstallChannel();
    assert.equal(noAgyChannel.resolvedVia, 'no-agy-cli');
    assert.equal(noAgyUpdater._channelResolved, false);

    // Transient listPluginsImpl failure fails closed BEFORE network/download AND does NOT lock out retries
    const retryRoot = join(work, 'retry-root');
    await mkdir(retryRoot, { recursive: true });
    let listCalls = 0;
    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 404 });
    };
    try {
      const retryUpdater = new PluginUpdater({
        pluginRoot: retryRoot,
        currentVersion: '1.3.13',
        store: {
          dataDir: join(work, 'retry-data'),
          config: { updater: { defaultRepo: 'EncoTime/Model_Scheduler', repo: '', channel: 'stable' } },
        },
        listPluginsImpl: async () => {
          listCalls += 1;
          if (listCalls <= 2) throw new Error('agy temporarily unavailable');
          return [{ name: 'model-scheduler', source: 'marketplace', path: retryRoot }];
        },
      });
      const probe1 = await retryUpdater.resolveInstallChannel();
      assert.equal(probe1.listProbeFailed, true);
      retryUpdater.startUpdate();
      await retryUpdater.waitForIdle();
      assert.equal(retryUpdater.job.state, 'failed');
      assert.equal(listCalls, 2);
      assert.equal(fetchCalls, 0, 'listProbeFailed must abort before hitting GitHub API');

      // Once agy recovers, retry succeeds without permanent lock-out and honors Marketplace托管 (A4)
      retryUpdater.startUpdate();
      await retryUpdater.waitForIdle();
      assert.equal(listCalls, 3);
      assert.equal(retryUpdater.installChannel.managed, true);
      assert.equal(retryUpdater.job.state, 'succeeded');
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
