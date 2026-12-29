import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { ModelSchedulerPiService, PLUGIN_VERSION } from '#pi/host/service.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-pi-svc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('ModelSchedulerPiService', () => {
  it('initializes and returns full state payload with Pi defaults', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerPiService({ dataDir: dir });
    await service.init();
    try {
      const state = await service.callAppEndpoint('app_get_state', {});
      assert.equal(state.ok, true);
      assert.equal(state.pluginVersion, PLUGIN_VERSION);
      assert.ok(state.config.providers.pi);
      assert.ok(Array.isArray(state.providerTemplates));
      assert.ok(state.providerTemplates.some((t) => t.id === 'agy'));
      assert.ok(state.providerTemplates.some((t) => t.id === 'opencode'));
      assert.ok(state.providerTemplates.some((t) => t.id === 'dsh'));
      assert.ok(state.updaterStatus.updateCommand.includes('pi install git:github.com/EncoTime/Model_Scheduler@dist/pi'));

      // app_fetch_models for built-in pi calls pi CLI (never falls through to HTTP empty baseUrl)
      const origResolve = service.cliManager.resolveExecutable;
      service.cliManager.resolveExecutable = async (id) => (id === 'pi' ? null : origResolve.call(service.cliManager, id));
      const fetchMissingCli = await service.callAppEndpoint('app_fetch_models', { providerId: 'pi' });
      service.cliManager.resolveExecutable = origResolve;
      assert.equal(fetchMissingCli.ok, false);
      assert.ok(String(fetchMissingCli.error || '').includes('pi'), `Expected pi CLI error, got: ${fetchMissingCli.error}`);
    } finally {
      await service.shutdown();
    }
  });

  it('produces routing summary and enforces config write lock while running', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerPiService({ dataDir: dir });
    await service.init();
    try {
      const summary = await service.getRoutingSummary();
      assert.ok(summary.text.includes('Pi'));
      assert.ok(summary.text.includes('Plan queue'));
      assert.ok(summary.text.includes('Implement queue'));
      assert.ok(summary.text.includes('[Triggers]:'));
      assert.equal(summary.data.triggerMode, 'keywords');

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
          assets: [{ name: 'pi-model-scheduler-9.9.9.tgz' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const service = new ModelSchedulerPiService({ dataDir: dir, fetchImpl: mockFetch });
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
