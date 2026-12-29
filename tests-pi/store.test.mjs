import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  BACKUP_FORMAT,
  SchedulerStore,
  countEligibleStageModels,
  resolveHostDataSurface,
} from '#pi/store.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-pi-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Pi store profile', () => {
  it('resolves MODEL_SCHEDULER_PI_DATA_DIR and PI_CODING_AGENT_DIR cleanly', () => {
    const fromOverride = resolveHostDataSurface('', {
      env: { MODEL_SCHEDULER_PI_DATA_DIR: '/tmp/pi-custom-data' },
      home: '/tmp/fake-home',
    });
    assert.equal(fromOverride.canonicalDataDir, '/tmp/pi-custom-data');
    assert.equal(fromOverride.hostSurface, 'cli');

    const fromAgentDir = resolveHostDataSurface('', {
      env: { PI_CODING_AGENT_DIR: '/tmp/custom-pi-agent' },
      home: '/tmp/fake-home',
    });
    assert.equal(fromAgentDir.canonicalDataDir, '/tmp/custom-pi-agent/plugin_data/model-scheduler');

    const fromDefault = resolveHostDataSurface('', {
      env: {},
      home: '/tmp/fake-home',
    });
    assert.equal(fromDefault.canonicalDataDir, '/tmp/fake-home/.pi/agent/plugin_data/model-scheduler');
  });

  it('creates protected built-in Pi subscription provider rejecting API keys', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();

    const piProv = store.config.providers.pi;
    assert.ok(piProv, 'built-in pi provider exists');
    assert.equal(piProv.builtin, true);
    assert.equal(piProv.kind, 'subscription');
    assert.equal(piProv.cli, 'pi');

    assert.equal(
      countEligibleStageModels(store.config.routing.implement, store.config.providers, {
        mode: 'parallel',
        preferCliOnly: true,
      }),
      1,
    );

    await assert.rejects(() => store.deleteProvider('pi'), /内置 Pi 渠道不可删除/);
    await assert.rejects(() => store.addKey('pi', { label: 'bad', secret: 'sk-1234567890' }), /official Pi CLI login/);
  });

  it('allows adding optional agy, opencode, and dsh subscriptions once each', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();

    const agy = await store.addProvider({ templateId: 'agy', name: 'Antigravity' });
    assert.equal(agy.kind, 'subscription');
    assert.equal(agy.cli, 'agy');
    await assert.rejects(() => store.addProvider({ templateId: 'agy', name: 'Antigravity 2' }));

    const oc = await store.addProvider({ templateId: 'opencode', name: 'OpenCode Go' });
    assert.equal(oc.kind, 'subscription');
    assert.equal(oc.cli, 'opencode');
    await assert.rejects(() => store.addProvider({ templateId: 'opencode', name: 'OpenCode Go 2' }));

    const dsh = await store.addProvider({ templateId: 'dsh', name: 'DeepSeek Harness' });
    assert.equal(dsh.kind, 'subscription');
    assert.equal(dsh.cli, 'dsh');
    await assert.rejects(() => store.addProvider({ templateId: 'dsh', name: 'DSH 2' }));
    await assert.rejects(() => store.addKey(dsh.id, { label: 'k', secret: 'sk-1234567890' }));
  });

  it('allows Gemini Native PAYG slot with explicit runner=pi in eligible count', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();

    const gProv = await store.addProvider({
      name: 'Gemini Custom',
      wireApi: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    });
    const slots = [{ id: 's1', providerId: gProv.id, model: 'gemini-2.5-pro', runner: 'pi', enabled: true }];
    assert.equal(countEligibleStageModels(slots, store.config.providers, { mode: 'parallel', preferCliOnly: true }), 1);
  });

  it('exports and imports safe backup using pi backup format without leaking keys', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();
    const ds = await store.addProvider({ templateId: 'deepseek', name: 'DeepSeek Test' });
    await store.addKey(ds.id, { label: 'secret', secret: 'sk-pi-secret-should-not-export' });

    const backup = store.exportSafeConfig('3.2.0');
    assert.equal(backup.format, BACKUP_FORMAT);
    assert.equal(BACKUP_FORMAT, 'model-scheduler-pi-backup');
    assert.ok(!JSON.stringify(backup).includes('sk-pi-secret-should-not-export'));

    await store.importSafeConfig(backup, { currentPluginVersion: '3.2.0' });
    assert.equal(store.config.providers.pi.cli, 'pi');
  });
});
