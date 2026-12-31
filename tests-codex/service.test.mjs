import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { parseCodexModelsJson } from '#core/runners/codex-runner.mjs';
import { ModelSchedulerCodexService, PLUGIN_VERSION } from '#codex/host/service.mjs';
import {
  CodexReleaseChecker,
  buildCodexUpdateCommand,
  detectCodexMarketplaceSourceType,
} from '#codex/release-check.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-cx-svc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('ModelSchedulerCodexService', () => {
  it('parses codex debug models JSON and excludes hidden models', () => {
    const sample = JSON.stringify({
      models: [
        { slug: 'gpt-6.3-astra', visibility: 'list' },
        { slug: 'internal-hidden', visibility: 'hide' },
        { slug: 'gpt-6.3-astra', visibility: 'list' },
        { slug: 'o4-mini', visibility: 'list' },
      ],
    });
    assert.deepEqual(parseCodexModelsJson(sample), ['gpt-6.3-astra', 'o4-mini']);
  });

  it('initializes and returns full state payload with Codex defaults', async () => {
    const dir = await makeTempDir();
    const codexHome = await makeTempDir();
    const service = new ModelSchedulerCodexService({
      dataDir: dir,
      env: { ...process.env, CODEX_HOME: codexHome },
    });
    await service.init();
    try {
      const state = await service.callAppEndpoint('app_get_state', {});
      assert.equal(state.ok, true);
      assert.equal(state.pluginVersion, PLUGIN_VERSION);
      assert.ok(state.config.providers.codex);
      assert.ok(Array.isArray(state.providerTemplates));
      assert.ok(state.providerTemplates.some((t) => t.id === 'agy'));
      assert.ok(state.providerTemplates.some((t) => t.id === 'opencode'));
      assert.ok(state.updaterStatus.updateCommand.includes('codex plugin marketplace upgrade'));
    } finally {
      await service.shutdown();
    }
  });

  it('produces routing summary and enforces config write lock while running', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerCodexService({ dataDir: dir });
    await service.init();
    try {
      const summary = await service.getRoutingSummary();
      assert.ok(summary.text.includes('Codex'));
      assert.ok(summary.text.includes('Plan queue'));
      assert.ok(summary.text.includes('Implement queue'));
      assert.ok(summary.text.includes('[Triggers]:'));
      assert.equal(summary.data.triggerMode, 'keywords');

      // PAYG provider with cli: 'codex' must NOT route model fetch through `codex debug models`
      const payg = await service.callAppEndpoint('app_add_provider', {
        templateId: 'openai',
        name: 'OpenAI PAYG Test',
      });
      assert.equal(payg.ok, true);
      const origExec = service.cliManager.resolveExecutable;
      let codexCliProbed = false;
      service.cliManager.resolveExecutable = async (cliId) => {
        if (cliId === 'codex') codexCliProbed = true;
        return null;
      };
      const fetchRes = await service.callAppEndpoint('app_fetch_models', { providerId: payg.provider.id });
      service.cliManager.resolveExecutable = origExec;
      assert.equal(codexCliProbed, false);
      assert.equal(fetchRes.ok, false);

      const orig = service.router.getActiveRunsSummary;
      service.router.getActiveRunsSummary = () => [{ id: 'run-1', stage: 'implement' }];
      await assert.rejects(
        () => service.callAppEndpoint('app_save_routing', { routing: {} }),
        (err) => err.code === 'CONFIG_LOCKED_WHILE_RUNNING' && Array.isArray(err.activeRuns),
      );
      service.router.getActiveRunsSummary = orig;
    } finally {
      await service.shutdown();
    }
  });

  it('checks GitHub updates with mocked fetchImpl without mutating files', async () => {
    const dir = await makeTempDir();
    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v9.9.9',
          html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v9.9.9',
          assets: [{ name: 'codex-model-scheduler-9.9.9.zip' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const service = new ModelSchedulerCodexService({ dataDir: dir, fetchImpl: mockFetch });
    await service.init();
    try {
      const res = await service.callAppEndpoint('app_check_update', {});
      assert.equal(res.ok, true);
      assert.equal(res.updaterStatus.lastCheck.hasUpdate, true);
      assert.equal(res.updaterStatus.lastCheck.latestVersion, '9.9.9');
      assert.equal(res.updaterStatus.lastCheck.assetFound, true);
    } finally {
      await service.shutdown();
    }
  });

  it('builds PowerShell 5.1-safe and source-aware Codex update commands', async () => {
    // Git marketplace on Windows must use `;` instead of `&&` (PowerShell 5.1 InvalidEndOfLine)
    const winGitCmd = buildCodexUpdateCommand({ platform: 'win32', sourceType: 'git' });
    assert.ok(!winGitCmd.includes('&&'), `Windows update command must not contain &&: ${winGitCmd}`);
    assert.equal(
      winGitCmd,
      'codex plugin marketplace upgrade model-scheduler-marketplace; codex plugin add model-scheduler@model-scheduler-marketplace',
    );

    // Git marketplace on POSIX keeps `&&`
    const posixGitCmd = buildCodexUpdateCommand({ platform: 'darwin', sourceType: 'git' });
    assert.equal(
      posixGitCmd,
      'codex plugin marketplace upgrade model-scheduler-marketplace && codex plugin add model-scheduler@model-scheduler-marketplace',
    );

    // Local marketplace (installer / ZIP) uses verified installer script without `&&`
    const winLocalCmd = buildCodexUpdateCommand({ platform: 'win32', sourceType: 'local' });
    assert.ok(!winLocalCmd.includes('&&'));
    assert.ok(winLocalCmd.includes('scripts/install.ps1'));
    assert.ok(winLocalCmd.includes('-Platform codex'));

    const posixLocalCmd = buildCodexUpdateCommand({
      platform: 'linux',
      repo: 'CustomOwner/CustomRepo',
      sourceType: 'local',
    });
    assert.ok(posixLocalCmd.includes('CustomOwner/CustomRepo/main/scripts/install.sh'));
    assert.ok(posixLocalCmd.includes('--repo "CustomOwner/CustomRepo"'));

    // Detect source_type = "local" from $CODEX_HOME/config.toml
    const localHome = await makeTempDir();
    await writeFile(
      join(localHome, 'config.toml'),
      '[marketplaces.model-scheduler-marketplace]\nsource_type = "local"\nsource = "/tmp/local"\n',
      'utf8',
    );
    assert.equal(detectCodexMarketplaceSourceType({ env: { CODEX_HOME: localHome } }), 'local');

    const checkerWinLocal = new CodexReleaseChecker({
      env: { CODEX_HOME: localHome },
      platform: 'win32',
    });
    const stWinLocal = checkerWinLocal.getStatus();
    assert.ok(stWinLocal.updateCommand.includes('scripts/install.ps1'));
    assert.ok(!stWinLocal.updateCommand.includes('&&'));

    // Detect source_type = "git" from $CODEX_HOME/config.toml
    const gitHome = await makeTempDir();
    await writeFile(
      join(gitHome, 'config.toml'),
      '[marketplaces.model-scheduler-marketplace]\nsource_type = "git"\nsource = "https://github.com/EncoTime/Model_Scheduler"\n',
      'utf8',
    );
    assert.equal(detectCodexMarketplaceSourceType({ env: { CODEX_HOME: gitHome } }), 'git');

    const checkerWinGit = new CodexReleaseChecker({
      env: { CODEX_HOME: gitHome },
      platform: 'win32',
    });
    assert.equal(checkerWinGit.getStatus().updateCommand, winGitCmd);

    // Fallback: detect local marketplace directory when config.toml has no explicit entry
    const dirOnlyHome = await makeTempDir();
    await mkdir(join(dirOnlyHome, 'marketplaces', 'model-scheduler-marketplace', '.agents', 'plugins'), {
      recursive: true,
    });
    await writeFile(
      join(dirOnlyHome, 'marketplaces', 'model-scheduler-marketplace', '.agents', 'plugins', 'marketplace.json'),
      '{}',
      'utf8',
    );
    assert.equal(detectCodexMarketplaceSourceType({ env: { CODEX_HOME: dirOnlyHome } }), 'local');
  });
});
