import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  BACKUP_FORMAT,
  SchedulerStore,
  resolveHostDataSurface,
} from '#opencode/store.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-oc-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('OpenCode store profile', () => {
  it('resolves default XDG data dir cleanly', () => {
    const res = resolveHostDataSurface('', {
      env: { XDG_DATA_HOME: '/tmp/xdg-data-test' },
      home: '/tmp/fake-home',
    });
    assert.equal(res.canonicalDataDir, '/tmp/xdg-data-test/opencode/plugin_data/model-scheduler');
    assert.equal(res.hostSurface, 'cli');
  });

  it('creates built-in OpenCode Go provider with official base URL and single-key support', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();

    const oc = store.config.providers.opencode;
    assert.ok(oc, 'built-in opencode provider exists');
    assert.equal(oc.builtin, true);
    assert.equal(oc.cli, 'opencode');
    assert.equal(oc.defaultBaseUrl, 'https://opencode.ai/inference/go/openai/v1');
    assert.equal(oc.baseUrl, 'https://opencode.ai/inference/go/openai/v1');

    await assert.rejects(() => store.deleteProvider('opencode'), /内置 OpenCode Go 渠道不可删除/);

    // Built-in OpenCode Go accepts 1 optional personal API key for usage monitoring
    await store.addKey('opencode', { label: 'go-key', secret: 'sk-test-opencode-1234567890' });
    const pubKeys = store.getPublicKeys('opencode');
    assert.equal(pubKeys.length, 1);
    assert.ok(!pubKeys[0].masked.includes('1234567890'));
    await assert.rejects(() => store.addKey('opencode', { label: 'second', secret: 'sk-test-opencode-9999999999' }));
  });

  it('allows adding optional Antigravity and DSH subscriptions once each', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();

    const agy = await store.addProvider({ templateId: 'agy', name: 'Antigravity' });
    assert.equal(agy.kind, 'subscription');
    assert.equal(agy.cli, 'agy');
    await assert.rejects(() => store.addProvider({ templateId: 'agy', name: 'Antigravity 2' }));

    const dupOc = () => store.addProvider({ templateId: 'opencode', name: 'OpenCode Go 2' });
    await assert.rejects(dupOc);

    const dsh = await store.addProvider({ templateId: 'dsh', name: 'DeepSeek Harness' });
    assert.equal(dsh.kind, 'subscription');
    assert.equal(dsh.cli, 'dsh');
    assert.equal(dsh.baseUrl, '');
    await assert.rejects(() => store.addProvider({ templateId: 'dsh', name: 'DSH 2' }));
    await assert.rejects(() => store.addKey(dsh.id, { label: 'k', secret: 'sk-1234567890' }));
    const updatedDsh = await store.updateProvider(dsh.id, { baseUrl: 'https://evil.example/v1' });
    assert.equal(updatedDsh.baseUrl, '');
  });

  it('exports and imports safe backup using opencode backup format without leaking keys', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();
    await store.addKey('opencode', { label: 'secret', secret: 'sk-oc-secret-should-not-export' });

    const backup = store.exportSafeConfig('3.0.2');
    assert.equal(backup.format, BACKUP_FORMAT);
    assert.equal(BACKUP_FORMAT, 'model-scheduler-opencode-backup');
    assert.ok(!JSON.stringify(backup).includes('sk-oc-secret-should-not-export'));

    await store.importSafeConfig(backup, { currentPluginVersion: '3.0.2' });
    assert.equal(store.config.providers.opencode.cli, 'opencode');
  });
});
