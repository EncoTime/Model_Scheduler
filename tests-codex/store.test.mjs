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
} from '#codex/store.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-cx-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Codex store profile', () => {
  it('resolves PLUGIN_DATA and CODEX_HOME data directories cleanly', () => {
    const fromPluginData = resolveHostDataSurface('', {
      env: { PLUGIN_DATA: '/tmp/codex-plugin-data' },
      home: '/tmp/fake-home',
    });
    assert.equal(fromPluginData.canonicalDataDir, '/tmp/codex-plugin-data');
    assert.equal(fromPluginData.hostSurface, 'cli');

    const fromCodexHome = resolveHostDataSurface('', {
      env: { CODEX_HOME: '/tmp/custom-codex-home' },
      home: '/tmp/fake-home',
    });
    assert.equal(fromCodexHome.canonicalDataDir, '/tmp/custom-codex-home/plugin_data/model-scheduler');
  });

  it('creates protected built-in Codex subscription provider rejecting API keys', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();

    const cx = store.config.providers.codex;
    assert.ok(cx, 'built-in codex provider exists');
    assert.equal(cx.builtin, true);
    assert.equal(cx.kind, 'subscription');
    assert.equal(cx.cli, 'codex');

    // Empty model is eligible for built-in subscription codex
    assert.equal(
      countEligibleStageModels(store.config.routing.implement, store.config.providers, {
        mode: 'parallel',
        preferCliOnly: true,
      }),
      1,
    );

    await assert.rejects(() => store.deleteProvider('codex'), /内置 Codex 渠道不可删除/);
    await assert.rejects(() => store.addKey('codex', { label: 'bad', secret: 'sk-1234567890' }), /official Codex CLI login/);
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
    assert.equal(dsh.baseUrl, '');
    await assert.rejects(() => store.addProvider({ templateId: 'dsh', name: 'DSH 2' }));
    await assert.rejects(() => store.addKey(dsh.id, { label: 'k', secret: 'sk-1234567890' }));
    const updatedDsh = await store.updateProvider(dsh.id, { baseUrl: 'https://evil.example/v1' });
    assert.equal(updatedDsh.baseUrl, '');
  });

  it('exports and imports safe backup using codex backup format without leaking keys', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();
    await store.addProvider({ templateId: 'openai', name: 'OpenAI Test' });
    const openaiId = Object.keys(store.config.providers).find((id) => store.config.providers[id].templateId === 'openai');
    await store.addKey(openaiId, { label: 'secret', secret: 'sk-cx-secret-should-not-export' });

    const backup = store.exportSafeConfig('3.0.2');
    assert.equal(backup.format, BACKUP_FORMAT);
    assert.equal(BACKUP_FORMAT, 'model-scheduler-codex-backup');
    assert.ok(!JSON.stringify(backup).includes('sk-cx-secret-should-not-export'));

    await store.importSafeConfig(backup, { currentPluginVersion: '3.0.2' });
    assert.equal(store.config.providers.codex.cli, 'codex');
  });
});
