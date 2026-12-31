import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  BACKUP_FORMAT,
  SchedulerStore,
  resolveHostDataSurface,
} from '#hermes/store.mjs';

describe('Hermes store profile', () => {
  it('resolves MODEL_SCHEDULER_HERMES_DATA_DIR, PLUGIN_DATA, and HERMES_HOME cleanly', () => {
    const mockHome = '/mock-home';
    assert.equal(
      resolveHostDataSurface('', { env: {}, home: mockHome }).canonicalDataDir,
      join(mockHome, '.hermes', 'plugin-data', 'model-scheduler'),
    );
    assert.equal(
      resolveHostDataSurface('', { env: { HERMES_HOME: '/custom-hermes' }, home: mockHome }).canonicalDataDir,
      join('/custom-hermes', 'plugin-data', 'model-scheduler'),
    );
    assert.equal(
      resolveHostDataSurface('', { env: { PLUGIN_DATA: '/hermes-plugin-data' }, home: mockHome }).canonicalDataDir,
      '/hermes-plugin-data',
    );
    assert.equal(
      resolveHostDataSurface('/profile-data', { env: { MODEL_SCHEDULER_HERMES_DATA_DIR: '/override' }, home: mockHome }).canonicalDataDir,
      '/profile-data',
    );
    assert.equal(
      resolveHostDataSurface('', { env: { MODEL_SCHEDULER_HERMES_DATA_DIR: '/override' }, home: mockHome }).canonicalDataDir,
      '/override',
    );
  });

  it('initializes with builtinProvider: null (empty providers & routing queues)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hermes-store-'));
    try {
      const store = new SchedulerStore(dir);
      await store.init();
      const cfg = store.getConfig();
      assert.deepEqual(cfg.providers, {});
      assert.deepEqual(cfg.routing.plan, []);
      assert.deepEqual(cfg.routing.implement, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('supports adding/deleting PAYG providers and optional single agy/opencode/dsh subscriptions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hermes-store-'));
    try {
      const store = new SchedulerStore(dir);
      await store.init();

      const ds = await store.addProvider({ templateId: 'deepseek', name: 'DeepSeek' });
      assert.equal(ds.kind, 'payg');
      await store.addKey(ds.id, { label: 'Primary', secret: 'sk-test-hermes-123456' });

      const agy = await store.addProvider({ templateId: 'agy', name: 'Antigravity' });
      assert.equal(agy.cli, 'agy');
      assert.equal(agy.kind, 'subscription');
      await assert.rejects(() => store.addProvider({ templateId: 'agy', name: 'Antigravity 2' }), /single official subscription/iu);

      const oc = await store.addProvider({ templateId: 'opencode', name: 'OpenCode Go' });
      assert.equal(oc.cli, 'opencode');
      await assert.rejects(() => store.addProvider({ templateId: 'opencode', name: 'OpenCode 2' }), /single official subscription/iu);

      const dsh = await store.addProvider({ templateId: 'dsh', name: 'DeepSeek Harness' });
      assert.equal(dsh.cli, 'dsh');
      await assert.rejects(() => store.addProvider({ templateId: 'dsh', name: 'DSH 2' }), /single official subscription/iu);

      await store.deleteProvider(ds.id);
      assert.equal(store.getConfig().providers[ds.id], undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('exports and imports safe backup using hermes backup format without leaking keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hermes-backup-'));
    try {
      const store = new SchedulerStore(dir);
      await store.init();
      const ds = await store.addProvider({ templateId: 'deepseek', name: 'DeepSeek' });
      await store.addKey(ds.id, { label: 'Key1', secret: 'sk-secret-do-not-export-999' });

      const exported = store.exportSafeConfig('3.6.1');
      assert.equal(exported.format, BACKUP_FORMAT);
      assert.equal(BACKUP_FORMAT, 'model-scheduler-hermes-backup');
      assert.equal(JSON.stringify(exported).includes('sk-secret-do-not-export-999'), false);

      const dir2 = await mkdtemp(join(tmpdir(), 'ms-hermes-backup-in-'));
      try {
        const store2 = new SchedulerStore(dir2);
        await store2.init();
        await store2.importSafeConfig(exported);
        assert.ok(store2.getConfig().providers[ds.id]);
      } finally {
        await rm(dir2, { recursive: true, force: true });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
