import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ModelSchedulerHermesService, PLUGIN_VERSION } from '#hermes/host/service.mjs';

describe('ModelSchedulerHermesService', () => {
  it('initializes and returns full state payload with Hermes empty-provider defaults', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hermes-svc-'));
    const svc = new ModelSchedulerHermesService({ dataDir: dir, env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0' } });
    try {
      await svc.init();
      const state = await svc.callAppEndpoint('app_get_state', {});
      assert.equal(state.pluginVersion, PLUGIN_VERSION);
      assert.deepEqual(state.config.providers, {});
      assert.equal(state.updaterStatus.updateCommand, 'hermes plugins update model-scheduler');
    } finally {
      await svc.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('produces routing summary and enforces config write lock while running', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hermes-svc-'));
    const svc = new ModelSchedulerHermesService({ dataDir: dir });
    try {
      await svc.init();
      const summary = await svc.getRoutingSummary();
      assert.match(summary.text, /Model Scheduler/u);

      const orig = svc.router.getActiveRunsSummary;
      svc.router.getActiveRunsSummary = () => [{ id: 'run-lock-1', stage: 'plan' }];
      await assert.rejects(
        () => svc.callAppEndpoint('app_save_routing', { routing: {} }),
        (err) => err?.code === 'CONFIG_LOCKED_WHILE_RUNNING' && Array.isArray(err.activeRuns),
      );
      svc.router.getActiveRunsSummary = orig;
    } finally {
      await svc.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns offline managed_by_hermes update metadata without making network requests (Catalog Rule 3)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hermes-svc-'));
    let networkCalls = 0;
    const mockFetch = async () => {
      networkCalls += 1;
      throw new Error('Network call forbidden in Hermes release checker');
    };
    const svc = new ModelSchedulerHermesService({ dataDir: dir, fetchImpl: mockFetch });
    try {
      await svc.init();
      const res = await svc.callAppEndpoint('app_check_update', {});
      assert.equal(networkCalls, 0);
      assert.equal(res.updaterStatus.managedExternally, true);
      assert.equal(res.updaterStatus.lastCheck.status, 'managed_by_hermes');
      assert.equal(res.updaterStatus.lastCheck.hasUpdate, false);
      assert.equal(res.updaterStatus.lastCheck.updateCommand, 'hermes plugins update model-scheduler');
    } finally {
      await svc.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
