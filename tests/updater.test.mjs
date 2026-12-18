import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildIsolatedRunnerEnv } from '../src/server/runners/base.mjs';
import {
  checkGithubRelease,
  detectInstallChannel,
  isAllowedGithubUrl,
  isMarketplaceSource,
  parseAgyPluginListJson,
  parseChecksumForAsset,
  parseGithubRepo,
  PluginUpdater,
  verifySha256,
} from '../src/server/updater.mjs';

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
  const updaterSrc = await readFile(join(rootDir, 'src', 'server', 'updater.mjs'), 'utf8');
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
