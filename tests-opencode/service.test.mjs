import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { ModelSchedulerOpencodeService, PLUGIN_VERSION } from '#opencode/host/service.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-oc-svc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('ModelSchedulerOpencodeService', () => {
  it('initializes and returns full state payload with OpenCode defaults', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerOpencodeService({ dataDir: dir });
    await service.init();
    try {
      const state = await service.callAppEndpoint('app_get_state', {});
      assert.equal(state.ok, true);
      assert.equal(state.pluginVersion, PLUGIN_VERSION);
      assert.ok(state.config.providers.opencode);
      assert.ok(Array.isArray(state.providerTemplates));
      assert.ok(state.providerTemplates.some((t) => t.id === 'agy'));
      assert.ok(state.providerTemplates.some((t) => t.id === 'opencode'));
      assert.equal(state.dshQuota, undefined);
      assert.ok(state.updaterStatus.updateCommand.includes('opencode plugin update'));
    } finally {
      await service.shutdown();
    }
  });

  it('produces routing summary and handles trigger mode mutations', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerOpencodeService({ dataDir: dir });
    await service.init();
    try {
      let triggerEvents = 0;
      const off = service.onTriggersChanged(() => { triggerEvents++; });

      const summary = await service.getRoutingSummary();
      assert.ok(summary.text.includes('OpenCode Go'));
      assert.equal(summary.data.triggerMode, 'keywords');

      const res = await service.callAppEndpoint('app_manage_triggers', {
        action: 'set_mode',
        mode: 'global',
      });
      assert.equal(res.ok, true);
      assert.equal(res.config.triggerMode, 'global');
      assert.equal(triggerEvents, 1);
      off();
    } finally {
      await service.shutdown();
    }
  });

  it('enforces config write lock while active runs exist', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerOpencodeService({ dataDir: dir });
    await service.init();
    try {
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
          assets: [{ name: 'opencode-model-scheduler-9.9.9.tgz' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const service = new ModelSchedulerOpencodeService({ dataDir: dir, fetchImpl: mockFetch });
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
