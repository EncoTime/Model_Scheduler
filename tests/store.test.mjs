import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { getEffectiveBaseUrl, OFFICIAL_BASE_URLS, SchedulerStore } from '../src/server/store.mjs';

test('default config contains only Antigravity with empty defaultModel and supports dynamic templates + unique names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-dyn-test-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();

    // Only Antigravity by default, defaultModel empty
    assert.deepEqual(Object.keys(store.config.providers), ['agy']);
    assert.equal(store.config.providers.agy.name, 'Antigravity');
    assert.equal(store.config.providers.agy.defaultModel, '');

    // Add OpenAI from template -> default wireApi is chat, baseUrl empty (resolves to official), defaultModel empty
    const openai = await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    assert.equal(openai.id, 'openai');
    assert.equal(openai.wireApi, 'chat');
    assert.equal(openai.baseUrl, '');
    assert.equal(openai.defaultModel, '');
    assert.equal(getEffectiveBaseUrl(openai), OFFICIAL_BASE_URLS.openai);

    // Add Claude from template -> default wireApi is anthropic
    const claude = await store.addProvider({ templateId: 'claude', name: 'Claude' });
    assert.equal(claude.wireApi, 'anthropic');
    assert.equal(getEffectiveBaseUrl(claude), OFFICIAL_BASE_URLS.claude);

    // Duplicate name rejected (case-insensitive)
    await assert.rejects(() => store.addProvider({ templateId: 'openai', name: 'openai' }));
    await assert.rejects(() => store.updateProvider(claude.id, { name: 'OpenAI' }));

    // Setting exact official URL normalizes back to empty (gray default)
    await store.updateProvider(claude.id, { baseUrl: 'https://api.anthropic.com/' });
    assert.equal(store.config.providers[claude.id].baseUrl, '');

    // Custom URL override persists
    await store.updateProvider(openai.id, { baseUrl: 'https://example.gateway/v1' });
    assert.equal(getEffectiveBaseUrl(store.config.providers[openai.id]), 'https://example.gateway/v1');

    // Add completely custom provider
    const custom = await store.addProvider({
      templateId: 'custom',
      name: 'My Relay',
      baseUrl: 'https://relay.example.com/v1',
      wireApi: 'responses',
      cli: 'codex',
    });
    assert.equal(custom.name, 'My Relay');
    assert.equal(custom.wireApi, 'responses');
    assert.equal(custom.kind, 'payg');

    // Built-in agy cannot be deleted; custom provider can be deleted cleanly
    await assert.rejects(() => store.deleteProvider('agy'));
    await store.deleteProvider(custom.id);
    assert.equal(store.config.providers[custom.id], undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store separates config & secrets, never leaks plaintext keys, and enforces subscription compliance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-test-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    await store.addProvider({ templateId: 'opencode', name: 'OpenCode Go' });

    // Antigravity must reject all API keys; OpenCode Go allows exactly 1 personal API key and rejects multi-key pooling
    await assert.rejects(() => store.addKey('agy', { label: 'bad', secret: 'sk-1234567890' }));
    await store.addKey('opencode', { label: 'Personal Go', secret: 'sk-opencode-single-1234' });
    assert.equal(store.getPublicKeys('opencode').length, 1);
    await assert.rejects(() => store.addKey('opencode', { label: 'Second', secret: 'sk-opencode-second-5678' }));
    await assert.rejects(() => store.bulkImportKeys('opencode', 'sk-opencode-bulk-9999'));

    // Add pay-as-you-go keys
    const r1 = await store.addKey('openai', { label: 'Primary', secret: 'sk-primary-11112222' });
    assert.equal(r1.wasFirst, true);
    await store.addKey('openai', { label: 'Backup', secret: 'sk-backup-33334444' });

    const pub = store.getPublicKeys('openai');
    assert.equal(pub.length, 2);
    assert.equal(pub[0].masked, 'sk-***2222');
    assert.equal(pub[0].secret, undefined);

    // Atomic drag-and-drop reorder preserves all secrets and updates order
    const reordered = await store.reorderKeys('openai', [pub[1].id, pub[0].id]);
    assert.equal(reordered[0].id, pub[1].id);
    assert.equal(reordered[1].id, pub[0].id);
    await store.reorderKeys('openai', [pub[0].id, pub[1].id]);

    // Ordered vs round-robin selection
    assert.equal(store.selectCandidateKeys('openai')[0].label, 'Primary');
    await store.updateProvider('openai', { rotationMode: 'round_robin' });
    const rr1 = store.selectCandidateKeys('openai')[0].label;
    const rr2 = store.selectCandidateKeys('openai')[0].label;
    assert.notEqual(rr1, rr2);

    // Export/import config must include pluginVersion, never include secrets, and preserve secrets.json
    const exported = store.exportSafeConfig('0.1.0');
    assert.equal(exported.format, 'model-scheduler-backup');
    assert.equal(exported.pluginVersion, '0.1.0');
    assert.ok(!JSON.stringify(exported).includes('sk-primary-11112222'));

    // Higher plugin version backup MUST be rejected on lower plugin version
    const higherVersionBackup = structuredClone(exported);
    higherVersionBackup.pluginVersion = '0.2.0';
    await assert.rejects(
      () => store.importSafeConfig(higherVersionBackup, { currentPluginVersion: '0.1.0' }),
      { message: '低版本插件无法导入高版本插件配置' },
    );

    // Invalid parameters / malformed payload MUST be rejected with exact message
    await assert.rejects(
      () => store.importSafeConfig({ format: 'wrong', pluginVersion: '0.1.0', config: {} }, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );
    const badRange = structuredClone(exported);
    badRange.config.failover.agyReservePercent = 999;
    await assert.rejects(
      () => store.importSafeConfig(badRange, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );
    const badRouting = structuredClone(exported);
    badRouting.config.routing.plan.push({ id: 'bad', providerId: 'nonexistent', model: '', label: 'x', enabled: true });
    await assert.rejects(
      () => store.importSafeConfig(badRouting, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );
    const leakedSecret = structuredClone(exported);
    leakedSecret.config.providers.openai.apiKey = 'sk-proj-1234567890abcdef';
    await assert.rejects(
      () => store.importSafeConfig(leakedSecret, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );

    // Valid same-version (or lower-version) backup imports cleanly without wiping secrets
    const badLang = structuredClone(exported);
    badLang.config.uiLanguage = 'jp';
    await assert.rejects(
      () => store.importSafeConfig(badLang, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );

    exported.config.failover.agyReservePercent = 10;
    exported.config.uiLanguage = 'en';
    await store.importSafeConfig(exported, { currentPluginVersion: '0.1.0' });

    const store2 = new SchedulerStore(dir);
    await store2.init();
    assert.equal(store2.config.failover.agyReservePercent, 10);
    assert.equal(store2.config.uiLanguage, 'en');
    assert.equal(store2.getPublicKeys('openai').length, 2);

    await store2.updateUiLanguage('ru');
    assert.equal(store2.config.uiLanguage, 'ru');
    await store2.updateUiLanguage('la');
    assert.equal(store2.config.uiLanguage, 'la');
    await store2.updateUiLanguage('zh');
    assert.equal(store2.config.uiLanguage, 'zh');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
