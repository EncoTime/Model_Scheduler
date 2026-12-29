import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProviderBalanceCache } from '#core/balance.mjs';
import { syncAfterKeysAdded } from '#core/key-sync.mjs';
import { fetchOpencodeGoUsage, OpencodeQuotaCache } from '#core/opencode-quota.mjs';
import { SchedulerStore } from '#agy/store.mjs';

test('syncAfterKeysAdded fetches balance + models for DeepSeek and keeps invalid keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-autosync-ds-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({ templateId: 'deepseek', name: 'DeepSeek' });
    const balCache = new ProviderBalanceCache();

    const { added } = await store.addKey(prov.id, { label: 'DS1', secret: 'sk-deepseek-valid-1234' });
    let modelsCalls = 0;
    const fakeFetch = async (url) => {
      if (String(url).includes('/user/balance')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () =>
            JSON.stringify({
              is_available: true,
              balance_infos: [{ currency: 'CNY', total_balance: '88.50', topped_up_balance: '88.50', granted_balance: '0' }],
            }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const res = await syncAfterKeysAdded({
      store,
      providerId: prov.id,
      addedKeyIds: [added.id],
      providerBalanceCache: balCache,
      fetchModelsForProvider: async () => {
        modelsCalls++;
        return { ok: true, models: ['deepseek-chat', 'deepseek-reasoner'] };
      },
      fetchImpl: fakeFetch,
      sleepImpl: async () => {},
    });
    assert.equal(res.balanceOk, true);
    assert.equal(res.balanceRemaining, 88.5);
    assert.equal(res.balanceCurrency, 'CNY');
    assert.equal(res.modelsOk, true);
    assert.equal(res.modelCount, 2);
    assert.equal(modelsCalls, 1);
    assert.equal(store.getPublicKeys(prov.id)[0].status, 'healthy');

    // Invalid key is preserved and marked invalid
    const { added: badKey } = await store.addKey(prov.id, { label: 'DS Bad', secret: 'sk-deepseek-bad-999999' });
    const badFetch = async () => ({
      ok: false,
      status: 401,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: { message: 'Invalid key' } }),
    });
    const badRes = await syncAfterKeysAdded({
      store,
      providerId: prov.id,
      addedKeyIds: [badKey.id],
      providerBalanceCache: balCache,
      fetchModelsForProvider: async () => ({ ok: true, models: ['deepseek-chat'] }),
      fetchImpl: badFetch,
      sleepImpl: async () => {},
    });
    assert.equal(badRes.invalidKeys, 1);
    const keysAfter = store.getPublicKeys(prov.id);
    assert.equal(keysAfter.length, 2);
    assert.equal(keysAfter.find((k) => k.id === badKey.id)?.status, 'invalid');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncAfterKeysAdded caps bulk import at 10 keys, paces per host, and short-circuits on HTTP 429', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-autosync-bulk-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({ templateId: 'deepseek', name: 'DeepSeek' });
    const balCache = new ProviderBalanceCache();

    const lines = Array.from({ length: 14 }, (_, i) => `K${i + 1}|sk-bulk-key-00000000${String(i + 1).padStart(2, '0')}`).join('\n');
    const imported = await store.bulkImportKeys(prov.id, lines);
    assert.equal(imported.addedCount, 14);

    let hits = 0;
    const hit429Fetch = async () => {
      hits++;
      if (hits === 2) {
        return {
          ok: false,
          status: 429,
          headers: new Headers(),
          text: async () => JSON.stringify({ error: { message: 'Too many requests' } }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            is_available: true,
            balance_infos: [{ currency: 'USD', total_balance: '10.00' }],
          }),
      };
    };

    const res = await syncAfterKeysAdded({
      store,
      providerId: prov.id,
      addedKeyIds: imported.addedKeyIds,
      providerBalanceCache: balCache,
      fetchModelsForProvider: async () => ({ ok: true, models: ['deepseek-chat'] }),
      maxBulkSyncKeys: 10,
      fetchImpl: hit429Fetch,
      sleepImpl: async () => {},
    });

    assert.equal(res.queriedKeys, 10);
    assert.equal(res.skippedKeys, 4);
    assert.equal(res.rateLimited, true);
    // First batch of concurrency=2 hit 429; remaining batches short-circuited!
    assert.equal(hits, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncAfterKeysAdded skips balance on official no-balance host and refreshes OpenCode Go usage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-autosync-other-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const balCache = new ProviderBalanceCache();

    // OpenAI: official no-balance host -> skips balance, fetches models once
    const openai = await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    const { added: oaKey } = await store.addKey(openai.id, { label: 'OA', secret: 'sk-openai-valid-12345' });
    const oaRes = await syncAfterKeysAdded({
      store,
      providerId: openai.id,
      addedKeyIds: [oaKey.id],
      providerBalanceCache: balCache,
      fetchModelsForProvider: async () => ({ ok: true, models: ['gpt-4o'] }),
      fetchImpl: async () => { throw new Error('Should not hit balance endpoint on official OpenAI'); },
      sleepImpl: async () => {},
    });
    assert.equal(oaRes.balanceUnsupported, true);
    assert.equal(oaRes.modelsOk, true);
    assert.equal(oaRes.modelCount, 1);

    // OpenCode Go: refreshes /inference/go/v1/usage and models
    const oc = await store.addProvider({ templateId: 'opencode', name: 'OpenCode Go' });
    const { added: ocKey } = await store.addKey(oc.id, { label: 'OC', secret: 'oc-personal-key-12345' });
    const ocQuota = new OpencodeQuotaCache(async () =>
      fetchOpencodeGoUsage({
        apiKey: 'oc-personal-key-12345',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () =>
            JSON.stringify({
              usage: {
                rolling: { status: 'ok', percent: 15, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
              },
            }),
        }),
      }),
    );
    const ocRes = await syncAfterKeysAdded({
      store,
      providerId: oc.id,
      addedKeyIds: [ocKey.id],
      providerBalanceCache: balCache,
      opencodeQuotaCache: ocQuota,
      fetchModelsForProvider: async () => ({ ok: true, models: ['opencode-go/model-a'] }),
      sleepImpl: async () => {},
    });
    assert.equal(ocRes.opencodeQuotaOk, true);
    assert.equal(ocRes.validKeys, 1);
    assert.equal(ocRes.modelsOk, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
