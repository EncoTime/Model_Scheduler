import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { parseCodexModelsJson } from '#core/runners/codex-runner.mjs';
import { ModelSchedulerCodexService, PLUGIN_VERSION } from '#codex/host/service.mjs';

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
    const service = new ModelSchedulerCodexService({ dataDir: dir });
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
});
