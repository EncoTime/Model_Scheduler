import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProviderBalanceCache, queryKeyBalance, queryPackyTokenUsage } from '#core/balance.mjs';
import { findProviderTemplate } from '#core/provider-templates.mjs';

test('PackyCode template is registered with https://cf.api.fan default Base URL', () => {
  const tpl = findProviderTemplate('packycode');
  assert.ok(tpl);
  assert.equal(tpl.name, 'PackyCode');
  assert.equal(tpl.defaultBaseUrl, 'https://cf.api.fan');
  assert.equal(tpl.docsUrl, 'https://docs.packyapi.ai/');
  assert.equal(tpl.wireApi, 'chat');
  assert.equal(tpl.cli, 'auto');
});

test('queryKeyBalance supports PackyCode/New-API billing, New-API /api/user/self, DeepSeek, OpenRouter, Moonshot, and unsupported fallback', async () => {
  // 1. PackyCode / One-API / New-API standard billing endpoints
  const mockBilling = async (url) => {
    if (url.endsWith('/v1/dashboard/billing/subscription')) {
      return new Response(JSON.stringify({ hard_limit_usd: 25.0 }), { status: 200 });
    }
    if (url.includes('/v1/dashboard/billing/usage')) {
      return new Response(JSON.stringify({ total_usage: 650 }), { status: 200 }); // $6.50 in cents
    }
    return new Response('not found', { status: 404 });
  };
  const pkRes = await queryKeyBalance({
    providerId: 'packycode',
    templateId: 'packycode',
    tokenGroup: 'gemini',
    baseUrl: 'https://cf.api.fan',
    apiKey: 'sk-packy-secret-1234',
    fetchImpl: mockBilling,
  });
  assert.equal(pkRes.ok, true);
  assert.equal(pkRes.currency, 'USD');
  assert.equal(pkRes.total, 25);
  assert.equal(pkRes.used, 6.5);
  assert.equal(pkRes.remaining, 18.5);
  assert.equal(pkRes.remainingPercent, 74);

  // 2. New-API /api/user/self fallback (500,000 units = $1)
  const mockSelf = async (url) => {
    if (url.endsWith('/api/user/self')) {
      return new Response(JSON.stringify({ data: { quota: 5_000_000, used_quota: 2_500_000 } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const selfRes = await queryKeyBalance({
    providerId: 'packycode',
    templateId: 'packycode',
    tokenGroup: 'gemini',
    baseUrl: 'https://cf.api.fan',
    apiKey: 'sk-packy-token-5678',
    fetchImpl: mockSelf,
  });
  assert.equal(selfRes.ok, true);
  assert.equal(selfRes.remaining, 10);
  assert.equal(selfRes.used, 5);
  assert.equal(selfRes.total, 15);
  assert.equal(selfRes.estimated, true);
  assert.equal(selfRes.quotaPerUnit, 500_000);

  // 2b. Custom quota_per_unit advertised by New-API deployment
  const mockCustomUnit = async (url) => {
    if (url.endsWith('/api/user/self')) {
      return new Response(
        JSON.stringify({ data: { quota: 200_000, used_quota: 50_000, quota_per_unit: 100_000 } }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };
  const customUnitRes = await queryKeyBalance({
    providerId: 'packycode',
    templateId: 'packycode',
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-custom-unit',
    fetchImpl: mockCustomUnit,
  });
  assert.equal(customUnitRes.ok, true);
  assert.equal(customUnitRes.remaining, 2);
  assert.equal(customUnitRes.used, 0.5);
  assert.equal(customUnitRes.estimated, false);
  assert.equal(customUnitRes.quotaPerUnit, 100_000);

  // 3. DeepSeek official /user/balance
  const mockDs = async (url) => {
    assert.equal(url, 'https://api.deepseek.com/user/balance');
    return new Response(
      JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '42.80' }] }),
      { status: 200 },
    );
  };
  const dsRes = await queryKeyBalance({
    providerId: 'deepseek',
    templateId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds-1234',
    fetchImpl: mockDs,
  });
  assert.equal(dsRes.ok, true);
  assert.equal(dsRes.currency, 'CNY');
  assert.equal(dsRes.remaining, 42.8);

  // 4. OpenRouter /auth/key
  const mockOr = async () =>
    new Response(JSON.stringify({ data: { limit: 20, usage: 4.5, limit_remaining: 15.5 } }), { status: 200 });
  const orRes = await queryKeyBalance({
    providerId: 'openrouter',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-1234',
    fetchImpl: mockOr,
  });
  assert.equal(orRes.ok, true);
  assert.equal(orRes.remaining, 15.5);
  assert.equal(orRes.remainingPercent, 78);

  // 5. Moonshot /users/me/balance
  const mockMs = async () => new Response(JSON.stringify({ data: { available_balance: 18.25 } }), { status: 200 });
  const msRes = await queryKeyBalance({
    providerId: 'moonshot',
    templateId: 'moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKey: 'sk-ms-1234',
    fetchImpl: mockMs,
  });
  assert.equal(msRes.ok, true);
  assert.equal(msRes.currency, 'CNY');
  assert.equal(msRes.remaining, 18.25);

  // 6. Official OpenAI/Anthropic gracefully returns unsupported
  const oaRes = await queryKeyBalance({
    providerId: 'openai',
    templateId: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-oa-1234',
    fetchImpl: async () => new Response('should not call', { status: 500 }),
  });
  assert.equal(oaRes.ok, false);
  assert.equal(oaRes.supported, false);
  assert.equal(oaRes.errorCode, 'unsupported');

  // 7. ProviderBalanceCache aggregates across multiple keys on a generic One-API/New-API relay
  const cache = new ProviderBalanceCache();
  const agg = await cache.refreshProvider({
    provider: { id: 'custom-relay', name: 'Custom Relay', templateId: 'custom' },
    baseUrl: 'https://relay.example.com',
    keyEntries: [
      { id: 'k1', label: 'Key 1', secret: 'sk-k1', enabled: true },
      { id: 'k2', label: 'Key 2', secret: 'sk-k2', enabled: true },
    ],
    fetchImpl: mockBilling,
  });
  assert.equal(agg.ok, true);
  assert.equal(agg.summary.remaining, 37);
  assert.equal(agg.summary.total, 50);
  assert.equal(agg.summary.queriedKeys, 2);
});

test('ProviderBalanceCache persists to disk and enforces TTL to prevent wind-control spam', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-bal-cache-'));
  const cacheFilePath = join(dir, 'quota-cache.json');
  try {
    let fetchCalls = 0;
    const countingFetch = async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.50' }] }),
        { status: 200 },
      );
    };

    const prov = { id: 'deepseek', name: 'DeepSeek', templateId: 'deepseek' };
    const keys = [{ id: 'k1', label: 'Key 1', secret: 'sk-ds-cache-test', enabled: true }];

    const cache1 = new ProviderBalanceCache({ cacheFilePath });
    await cache1.init();

    // First query hits network
    const first = await cache1.refreshProvider({
      provider: prov,
      baseUrl: 'https://api.deepseek.com/v1',
      keyEntries: keys,
      forceRefresh: false,
      ttlSec: 300,
      fetchImpl: countingFetch,
    });
    assert.equal(first.ok, true);
    assert.equal(first.summary.remaining, 88.5);
    assert.equal(fetchCalls, 1);

    // Second auto-refresh within 300s TTL hits cache (0 network requests!)
    const second = await cache1.refreshProvider({
      provider: prov,
      baseUrl: 'https://api.deepseek.com/v1',
      keyEntries: keys,
      forceRefresh: false,
      ttlSec: 300,
      fetchImpl: countingFetch,
    });
    assert.equal(second.summary.remaining, 88.5);
    assert.equal(fetchCalls, 1);

    // Persist to disk and reload in a fresh cache instance (simulating MCP restart)
    await cache1.flush();
    const cache2 = new ProviderBalanceCache({ cacheFilePath });
    await cache2.init();
    assert.equal(cache2.getAll().deepseek?.summary?.remaining, 88.5);

    // Auto-refresh on reloaded instance STILL hits persisted TTL cache (0 network requests!)
    await cache2.refreshProvider({
      provider: prov,
      baseUrl: 'https://api.deepseek.com/v1',
      keyEntries: keys,
      forceRefresh: false,
      ttlSec: 300,
      fetchImpl: countingFetch,
    });
    assert.equal(fetchCalls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ProviderBalanceCache generation-safe persistence keeps mutations arriving during an in-flight write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-bal-gen-'));
  const cacheFilePath = join(dir, 'quota-cache.json');
  try {
    let releaseFirstWrite;
    let markFirstWriteStarted;
    const firstWriteStarted = new Promise((r) => {
      markFirstWriteStarted = r;
    });
    const writes = [];
    const writeImpl = async (filePath, payload) => {
      const index = writes.length;
      writes.push(structuredClone(payload));
      if (index === 0) {
        markFirstWriteStarted();
        await new Promise((r) => {
          releaseFirstWrite = r;
        });
      }
      await writeFile(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    };

    const cache = new ProviderBalanceCache({ cacheFilePath, writeImpl });
    cache.setAgyQuotaSnapshot({ ok: true, groups: [{ group: 'Gemini Models', minRemainingPercent: 80 }] });
    await firstWriteStarted;

    // Second quota mutation arrives while the first write is still in flight.
    cache.setOpencodeQuotaSnapshot({ ok: true, windows: [{ id: 'rolling', usedPercent: 10 }] });
    releaseFirstWrite();

    await cache.flush();
    const persisted = JSON.parse(await readFile(cacheFilePath, 'utf8'));
    assert.equal(persisted.agyQuota.ok, true);
    assert.equal(persisted.agyQuota.groups[0].minRemainingPercent, 80);
    assert.equal(persisted.opencodeQuota.ok, true);
    assert.equal(persisted.opencodeQuota.windows[0].usedPercent, 10);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].agyQuota.ok, true);
    assert.equal(writes[1].opencodeQuota.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('queryKeyBalance normalizes Moonshot and Kimi URLs from origin across /anthropic and /coding paths', async () => {
  const seen = [];
  const mock = async (url) => {
    seen.push(url);
    if (url.endsWith('/v1/users/me/balance')) {
      return new Response(JSON.stringify({ data: { available_balance: 12.5 } }), { status: 200 });
    }
    if (url.endsWith('/coding/v1/usages')) {
      return new Response(JSON.stringify({ usage: { limit: '100', used: '25', remaining: '75' } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const cn = await queryKeyBalance({
    providerId: 'moonshot-cn',
    templateId: 'moonshot-cn',
    baseUrl: 'https://api.moonshot.cn/anthropic',
    apiKey: 'sk-ms-cn-test',
    fetchImpl: mock,
  });
  assert.equal(seen.at(-1), 'https://api.moonshot.cn/v1/users/me/balance');
  assert.equal(cn.ok, true);
  assert.equal(cn.currency, 'CNY');

  const global = await queryKeyBalance({
    providerId: 'moonshot',
    templateId: 'moonshot',
    baseUrl: 'https://api.moonshot.ai/anthropic',
    apiKey: 'sk-ms-global-test',
    fetchImpl: mock,
  });
  assert.equal(seen.at(-1), 'https://api.moonshot.ai/v1/users/me/balance');
  assert.equal(global.ok, true);
  assert.equal(global.currency, 'USD');

  const kimi = await queryKeyBalance({
    providerId: 'kimi-coding',
    templateId: 'kimi-coding',
    baseUrl: 'https://api.kimi.com/coding',
    apiKey: 'sk-kimi-test',
    fetchImpl: mock,
  });
  assert.equal(seen.at(-1), 'https://api.kimi.com/coding/v1/usages');
  assert.equal(kimi.ok, true);
  assert.equal(kimi.remainingPercent, 75);

  const kimiGlobal = await queryKeyBalance({
    providerId: 'kimi-coding-global',
    templateId: 'kimi-coding-global',
    baseUrl: 'https://api.kimi.ai/coding/v1/',
    apiKey: 'sk-kimi-global-test',
    fetchImpl: mock,
  });
  assert.equal(seen.at(-1), 'https://api.kimi.ai/coding/v1/usages');
  assert.equal(kimiGlobal.ok, true);
});

test('ProviderBalanceCache optional lockFn serializes concurrent persist writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-bal-lock-'));
  const cacheFilePath = join(dir, 'quota-cache.json');
  try {
    let lockTail = Promise.resolve();
    let lockCalls = 0;
    const lockFn = (fn) => {
      lockCalls++;
      const run = lockTail.then(() => fn());
      lockTail = run.catch(() => {});
      return run;
    };
    let activeWrites = 0;
    let maxActiveWrites = 0;
    let writeCalls = 0;
    const writeImpl = async (filePath, payload) => {
      activeWrites++;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      writeCalls++;
      await new Promise((r) => setTimeout(r, 25));
      await writeFile(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      activeWrites--;
    };

    const cacheA = new ProviderBalanceCache({ cacheFilePath, writeImpl, lockFn });
    const cacheB = new ProviderBalanceCache({ cacheFilePath, writeImpl, lockFn });
    cacheA.setAgyQuotaSnapshot({ ok: true, fetchedAt: new Date().toISOString(), groups: [] });
    cacheB.setOpencodeQuotaSnapshot({ ok: true, fetchedAt: new Date().toISOString(), windows: [] });

    await Promise.all([cacheA.flush(), cacheB.flush()]);
    assert.equal(writeCalls, 2);
    assert.equal(lockCalls, 2);
    assert.equal(maxActiveWrites, 1, 'lockFn must serialize concurrent disk writes');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Batch 2 balance: failed usage query returns null remaining, OpenRouter /credits excluded from per-key sum, 5xx stays transient, authMode invalidates cache/inFlight, and >6 keys all queried', async () => {
  // 1. Billing subscription OK + usage 403 -> remaining: null, remainingPercent: null
  const usage403 = await queryKeyBalance({
    providerId: 'relay',
    templateId: 'custom',
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-rel-403',
    fetchImpl: async (url) => {
      if (url.includes('/subscription')) {
        return new Response(JSON.stringify({ hard_limit_usd: 100 }), { status: 200 });
      }
      return new Response('forbidden', { status: 403 });
    },
  });
  assert.equal(usage403.ok, true);
  assert.equal(usage403.remaining, null);
  assert.equal(usage403.remainingPercent, null);

  // 2. OpenRouter /credits is accountScoped and excluded from per-key summation
  const orCache = new ProviderBalanceCache();
  const orAgg = await orCache.refreshProvider({
    provider: { id: 'openrouter', name: 'OpenRouter', templateId: 'openrouter' },
    baseUrl: 'https://openrouter.ai/api/v1',
    keyEntries: [
      { id: 'k1', label: 'Key 1', secret: 'sk-or-1', enabled: true },
      { id: 'k2', label: 'Key 2', secret: 'sk-or-2', enabled: true },
    ],
    fetchImpl: async (url) => {
      if (url.endsWith('/auth/key')) {
        return new Response(JSON.stringify({ data: { limit: null, usage: 1, limit_remaining: null } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { total_credits: 50, total_usage: 10 } }), { status: 200 });
    },
  });
  assert.equal(orAgg.ok, true);
  assert.equal(orAgg.keys.k1.accountScoped, true);
  assert.equal(orAgg.summary.accountScoped, true);
  assert.equal(orAgg.summary.remaining, 40, 'must not double-count account-scoped /credits across keys');

  // 3. MiniMax 503 and relay 503 stay transient (never unsupported 24h cache lock)
  const mm503 = await queryKeyBalance({
    providerId: 'minimax-token-plan',
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com/anthropic',
    apiKey: 'sk-cp-503',
    fetchImpl: async () => new Response('service unavailable', { status: 503 }),
  });
  assert.equal(mm503.ok, false);
  assert.equal(mm503.supported, true);
  assert.notEqual(mm503.errorCode, 'unsupported');

  const relay503 = await queryKeyBalance({
    providerId: 'relay-503',
    templateId: 'custom',
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-rel-503',
    fetchImpl: async () => new Response('service unavailable', { status: 503 }),
  });
  assert.equal(relay503.ok, false);
  assert.equal(relay503.supported, true);
  assert.notEqual(relay503.errorCode, 'unsupported');

  // 4. Auth mode change invalidates cache and pending inFlight request
  let resolveApiKeyReq;
  const authCache = new ProviderBalanceCache();
  const pendingApiKey = authCache.refreshProvider({
    provider: { id: 'packy', name: 'Packy', templateId: 'packycode' },
    baseUrl: 'https://cf.api.fan',
    keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-pk-1', enabled: true }],
    balanceAuth: null,
    fetchImpl: () =>
      new Promise((resolve) => {
        resolveApiKeyReq = resolve;
      }),
  });
  const systemRes = await authCache.refreshProvider({
    provider: { id: 'packy', name: 'Packy', templateId: 'packycode' },
    baseUrl: 'https://cf.api.fan',
    keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-pk-1', enabled: true }],
    balanceAuth: { consoleUrl: 'https://www.packyapi.ai', systemAccessToken: 'sys-tok', userId: '42' },
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: { quota: 5_000_000, used_quota: 0, quota_per_unit: 500_000 } }), {
        status: 200,
      }),
  });
  assert.equal(systemRes.source, 'new-api-system');
  resolveApiKeyReq(
    new Response(JSON.stringify({ data: { total_available: 1_000_000, total_used: 0, total_granted: 1_000_000 } }), {
      status: 200,
    }),
  );
  await pendingApiKey;
  assert.equal(authCache.getAll().packy.source, 'new-api-system', 'stale api_key request must not overwrite system mode');

  // 5. All >6 enabled keys are queried through bounded 6-worker concurrency pool
  let active = 0;
  let maxActive = 0;
  const manyKeys = Array.from({ length: 10 }, (_, i) => ({
    id: `k${i + 1}`,
    label: `Key ${i + 1}`,
    secret: `sk-many-${i + 1}`,
    enabled: true,
  }));
  const poolCache = new ProviderBalanceCache();
  const poolRes = await poolCache.refreshProvider({
    provider: { id: 'many-ds', name: 'Many DS', templateId: 'deepseek' },
    baseUrl: 'https://api.deepseek.com/v1',
    keyEntries: manyKeys,
    fetchImpl: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return new Response(
        JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1.00' }] }),
        { status: 200 },
      );
    },
  });
  assert.equal(Object.keys(poolRes.keys).length, 10);
  assert.equal(poolRes.summary.remaining, 10);
  assert.equal(poolRes.summary.queriedKeys, 10);
  assert.ok(maxActive <= 6, `expected concurrency <= 6, got ${maxActive}`);
});

test('ProviderBalanceCache does not resurrect cleared opencodeQuota and clears _deletedProviders tombstone on refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-bal-clear-'));
  const cachePath = join(dir, 'quota-cache.json');
  try {
    const staleOcTs = new Date(Date.now() + 10_000).toISOString();
    await writeFile(
      cachePath,
      JSON.stringify({
        schemaVersion: 1,
        opencodeQuota: { ok: true, fetchedAt: staleOcTs, windows: [] },
        providerQuotas: {
          ds: { providerId: 'ds', ok: true, checkedAtMs: Date.now() - 10_000, summary: { remaining: 5 } },
        },
      }),
      'utf8',
    );
    const cache = new ProviderBalanceCache({ cacheFilePath: cachePath });
    await cache.init();
    cache.setOpencodeQuotaSnapshot(null);
    await cache.flush();
    assert.equal(cache.getOpencodeQuotaSnapshot(), null);
    const diskAfterClear = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(diskAfterClear.opencodeQuota, null);

    // Delete provider, then re-refresh -> tombstone must be lifted so newer disk writes merge later
    cache.deleteProvider('ds');
    await cache.refreshProvider({
      provider: { id: 'ds', name: 'DeepSeek', templateId: 'deepseek' },
      baseUrl: 'https://api.deepseek.com/v1',
      keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-1234567890', enabled: true }],
      forceRefresh: true,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '10.00' }] }),
          { status: 200 },
        ),
    });
    assert.equal(cache._deletedProviders.has('ds'), false);
    await cache.flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('refreshProvidersBatch deduplicates shared keys/system tokens across PackyCode channels, paces per host (2 / 250ms), and trips 429 circuit breaker', async () => {
  const sharedK1 = { id: 'k1', label: 'Key 1', secret: 'sk-packy-shared-111111', enabled: true };
  const sharedK2 = { id: 'k2', label: 'Key 2', secret: 'sk-packy-shared-222222', enabled: true };
  const pGeneral = { id: 'packy', name: 'PackyCode', templateId: 'packycode', tokenGroup: 'deepseek-officially', consoleUrl: 'https://www.packyapi.ai' };
  const pClaude = { id: 'packy-cc', name: 'PackyCode (Claude Code)', templateId: 'packycode-claude', tokenGroup: 'cc', consoleUrl: 'https://www.packyapi.ai' };
  const pCodex = { id: 'packy-codex', name: 'PackyCode (Codex)', templateId: 'packycode-codex', tokenGroup: 'codex', consoleUrl: 'https://www.packyapi.ai' };

  // 1. Cross-provider API key deduplication: 3 PackyCode channels × 2 shared keys -> ONLY 2 HTTP calls!
  const seenUrls = [];
  const cache1 = new ProviderBalanceCache();
  const batch1 = await cache1.refreshProvidersBatch(
    [
      { provider: pGeneral, baseUrl: 'https://cf.api.fan', keyEntries: [sharedK1, sharedK2] },
      { provider: pClaude, baseUrl: 'https://cf.api.fan', keyEntries: [sharedK1, sharedK2] },
      { provider: pCodex, baseUrl: 'https://cf.api.fan', keyEntries: [sharedK1, sharedK2] },
    ],
    {
      forceRefresh: true,
      batchDelayMs: 0,
      fetchImpl: async (url, init) => {
        seenUrls.push({ url: String(url), auth: init?.headers?.Authorization });
        const avail = init?.headers?.Authorization?.includes('111111') ? 50_000_000 : 25_000_000;
        return new Response(
          JSON.stringify({ code: true, data: { total_available: avail, total_used: 0, total_granted: avail } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    },
  );
  assert.equal(seenUrls.length, 2, '3 PackyCode channels sharing 2 keys must send only 2 requests');
  assert.equal(batch1.stats.plannedKeys, 6);
  assert.equal(batch1.stats.uniqueRequests, 2);
  assert.equal(batch1.stats.deduped, 4);
  for (const r of batch1.results) {
    assert.equal(r.ok, true);
    assert.equal(r.summary.remaining, 150);
    assert.equal(r.summary.queriedKeys, 2);
  }

  // 2. Cross-provider System Access Token dedup: 2 channels sharing same token + userId -> ONLY 1 HTTP call
  let sysCalls = 0;
  const sysAuth = { consoleUrl: 'https://www.packyapi.ai', systemAccessToken: 'sys-shared-999', userId: '42' };
  const cacheSys = new ProviderBalanceCache();
  const sysBatch = await cacheSys.refreshProvidersBatch(
    [
      { provider: pGeneral, baseUrl: 'https://cf.api.fan', balanceAuth: sysAuth },
      { provider: pCodex, baseUrl: 'https://cf.api.fan', balanceAuth: sysAuth },
    ],
    {
      forceRefresh: true,
      batchDelayMs: 0,
      fetchImpl: async () => {
        sysCalls++;
        return new Response(
          JSON.stringify({ success: true, data: { quota: 10_000_000, used_quota: 5_000_000, quota_per_unit: 500_000 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    },
  );
  assert.equal(sysCalls, 1);
  assert.equal(sysBatch.stats.deduped, 1);
  assert.equal(sysBatch.results[0].summary.remaining, 20);
  assert.equal(sysBatch.results[1].summary.remaining, 20);

  // 3. Per-host concurrency = 2 with 250ms delay between batches (5 distinct keys -> 3 batches, 2 sleeps)
  let inFlight = 0;
  let maxInFlight = 0;
  const sleeps = [];
  const dsKeys = Array.from({ length: 5 }, (_, i) => ({
    id: `dk${i + 1}`,
    label: `DK${i + 1}`,
    secret: `sk-ds-pace-${i + 1}`,
    enabled: true,
  }));
  const cachePace = new ProviderBalanceCache();
  const paceRes = await cachePace.refreshProvidersBatch(
    [
      { provider: { id: 'ds', name: 'DeepSeek', templateId: 'deepseek' }, baseUrl: 'https://api.deepseek.com/v1', keyEntries: dsKeys },
    ],
    {
      forceRefresh: true,
      hostConcurrency: 2,
      batchDelayMs: 250,
      sleepImpl: async (ms) => { sleeps.push(ms); },
      fetchImpl: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        return new Response(
          JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '10.00' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    },
  );
  assert.equal(maxInFlight, 2);
  assert.deepEqual(sleeps, [250, 250]);
  assert.equal(paceRes.results[0].summary.remaining, 50);

  // 4. HTTP 429 circuit breaker: no retry on 429, remaining batches skipped, previous good balance preserved!
  const cache429 = new ProviderBalanceCache();
  await cache429.refreshProvidersBatch(
    [{ provider: { id: 'ds429', name: 'DeepSeek 429', templateId: 'deepseek' }, baseUrl: 'https://api.deepseek.com/v1', keyEntries: dsKeys }],
    {
      forceRefresh: true,
      batchDelayMs: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '20.00' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    },
  );
  assert.equal(cache429.getAll().ds429.summary.remaining, 100);

  let hitCount429 = 0;
  const limitedRes = await cache429.refreshProvidersBatch(
    [{ provider: { id: 'ds429', name: 'DeepSeek 429', templateId: 'deepseek' }, baseUrl: 'https://api.deepseek.com/v1', keyEntries: dsKeys }],
    {
      forceRefresh: true,
      now: Date.now() + 20_000,
      hostConcurrency: 2,
      batchDelayMs: 0,
      fetchImpl: async () => {
        hitCount429++;
        return new Response('rate limited', { status: 429 });
      },
    },
  );
  assert.equal(hitCount429, 2, 'must stop after first 2-key batch on 429 with zero retries');
  assert.equal(limitedRes.results[0].ok, true, 'must preserve previous valid snapshot on 429');
  assert.equal(limitedRes.results[0].summary.remaining, 100);
  assert.equal(limitedRes.results[0].rateLimited, true);
});

test('refreshProvider system auth preserves last-known-good balance on HTTP 429 and Moonshot currency uses hostname only', async () => {
  const cache = new ProviderBalanceCache();
  const prov = { id: 'packy-sys-429', name: 'PackyCode Sys 429', templateId: 'packycode', consoleUrl: 'https://www.packyapi.ai' };
  const sysAuth = { consoleUrl: 'https://www.packyapi.ai', systemAccessToken: 'sys-429-token', userId: '7' };

  let mode = 'ok';
  const fetchImpl = async () => {
    if (mode === 'limited') {
      return new Response('rate limited', { status: 429 });
    }
    if (mode === 'broken') {
      return new Response('internal error', { status: 500 });
    }
    return new Response(
      JSON.stringify({ success: true, data: { quota: 10_000_000, used_quota: 5_000_000, quota_per_unit: 500_000 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  // 1. Healthy first query (system auth branch)
  const first = await cache.refreshProvider({
    provider: prov,
    baseUrl: 'https://cf.api.fan',
    balanceAuth: sysAuth,
    forceRefresh: true,
    fetchImpl,
  });
  assert.equal(first.ok, true);
  assert.equal(first.summary.remaining, 20);
  assert.equal(first.checkedAtMs, first.checkedAtMs);
  assert.ok(first.checkedAtMs > 0);

  // 2. Forced refresh answering HTTP 429 must preserve the good snapshot (mirrors refreshProvidersBatch)
  mode = 'limited';
  const limited = await cache.refreshProvider({
    provider: prov,
    baseUrl: 'https://cf.api.fan',
    balanceAuth: sysAuth,
    forceRefresh: true,
    now: Date.now() + 20_000, // advance past the manual burst guard so the network is really hit
    fetchImpl,
  });
  assert.equal(limited.ok, true, '429 must not clobber the healthy snapshot');
  assert.equal(limited.summary.remaining, 20, 'summary must be preserved from last-known-good');
  assert.equal(limited.keys.account.remaining, 20, 'keys payload must be preserved from last-known-good');
  assert.equal(limited.checkedAtMs, first.checkedAtMs, 'checkedAt/checkedAtMs must stay at last-known-good');
  assert.equal(limited.rateLimited, true);
  assert.equal(limited.staleDueToRateLimit, true);
  assert.match(String(limited.lastError), /429/iu);
  assert.equal(cache.getAll()['packy-sys-429']?.summary?.remaining, 20, 'store keeps preserved snapshot');

  // 3. Non-429 failures still overwrite with a fresh error record (429-specific preservation)
  mode = 'broken';
  const broken = await cache.refreshProvider({
    provider: prov,
    baseUrl: 'https://cf.api.fan',
    balanceAuth: sysAuth,
    forceRefresh: true,
    now: Date.now() + 90_000, // advance past the 60s HTTP 429 backoff window
    fetchImpl,
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.summary, null);
  assert.notEqual(broken.errorCode, '');
  assert.equal(broken.staleDueToRateLimit, undefined);

  // 4. Moonshot currency check parses hostname only: a `.ai` inside the path stays CNY
  const mockMs = async () => new Response(JSON.stringify({ data: { available_balance: 6.75 } }), { status: 200 });
  const cnRes = await queryKeyBalance({
    providerId: 'moonshot',
    templateId: 'moonshot',
    baseUrl: 'https://api.moonshot.cn/foo.ai/v1',
    apiKey: 'sk-ms-host-check',
    fetchImpl: mockMs,
  });
  assert.equal(cnRes.ok, true);
  assert.equal(cnRes.currency, 'CNY', 'api.moonshot.cn with /foo.ai path must stay CNY');
  const aiRes = await queryKeyBalance({
    providerId: 'moonshot',
    templateId: 'moonshot',
    baseUrl: 'https://api.moonshot.ai/foo.ai/v1',
    apiKey: 'sk-ms-host-check',
    fetchImpl: mockMs,
  });
  assert.equal(aiRes.ok, true);
  assert.equal(aiRes.currency, 'USD', 'api.moonshot.ai hostname must classify USD');
});

test('3rd-pass balance fixes: relay/MiniMax/OpenRouter/PackyCode 429 handling, authMode guard, and 60s backoff', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-bal-429-3rd-'));
  try {
    const cache = new ProviderBalanceCache(dir);
    await cache.init();
    const provider = { id: 'relay1', name: 'Relay', kind: 'payg', baseUrl: 'https://relay.example.com/v1', templateId: 'custom' };
    const keys = [
      { id: 'k1', secret: 'sk-1111111111111111', enabled: true },
      { id: 'k2', secret: 'sk-2222222222222222', enabled: true },
      { id: 'k3', secret: 'sk-3333333333333333', enabled: true },
    ];
    const t0 = Date.now();
    await cache.refreshProvider({
      provider,
      baseUrl: provider.baseUrl,
      keyEntries: [keys[0]],
      forceRefresh: true,
      now: t0,
      fetchImpl: async (url) =>
        String(url).includes('subscription')
          ? new Response(JSON.stringify({ hard_limit_usd: 100 }), { status: 200 })
          : new Response(JSON.stringify({ total_usage: 2500 }), { status: 200 }),
    });
    assert.equal(cache.getAll().relay1.summary.remaining, 75);

    let hitsOn429 = 0;
    const after429 = await cache.refreshProvider({
      provider,
      baseUrl: provider.baseUrl,
      keyEntries: keys,
      forceRefresh: true,
      now: t0 + 15_000,
      fetchImpl: async () => { hitsOn429++; return new Response('rate limited', { status: 429 }); },
    });
    assert.ok(hitsOn429 <= 2, `Expected host 429 short-circuit <= 2 hits, got ${hitsOn429}`);
    assert.equal(after429.summary.remaining, 75);
    assert.equal(after429.rateLimited, true);
    assert.ok(after429.nextRetryAtMs > t0 + 15_000);

    // Non-forced poll within 60s backoff must NOT hit host
    let backoffHits = 0;
    await cache.refreshProvider({
      provider,
      baseUrl: provider.baseUrl,
      keyEntries: keys,
      forceRefresh: false,
      now: t0 + 30_000,
      fetchImpl: async () => { backoffHits++; return new Response('{}', { status: 200 }); },
    });
    assert.equal(backoffHits, 0);

    // MiniMax Token Plan 429 -> rate_limited (not unsupported)
    const mm429 = await queryKeyBalance({
      providerId: 'mm',
      templateId: 'minimax-token-plan',
      baseUrl: 'https://api.minimaxi.com/v1',
      apiKey: 'sk-cp-1234567890',
      fetchImpl: async () => new Response('rate limited', { status: 429 }),
    });
    assert.equal(mm429.errorCode, 'rate_limited');
    assert.equal(mm429.supported, true);

    // OpenRouter 429 -> 1 request only
    let orHits = 0;
    const or429 = await queryKeyBalance({
      providerId: 'or',
      templateId: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-1234567890',
      fetchImpl: async () => { orHits++; return new Response('rate limited', { status: 429 }); },
    });
    assert.equal(orHits, 1);
    assert.equal(or429.errorCode, 'rate_limited');

    // PackyCode non-restricted 429 must NOT fall back to relay and get overwritten by 401
    const pk429 = await queryKeyBalance({
      providerId: 'pk-gem',
      templateId: 'packycode',
      tokenGroup: 'gemini',
      baseUrl: 'https://cf.api.fan',
      apiKey: 'sk-packy-1234567890',
      fetchImpl: async (url) =>
        String(url).includes('packyapi.ai')
          ? new Response('rate limited', { status: 429 })
          : new Response('unauthorized', { status: 401 }),
    });
    assert.equal(pk429.errorCode, 'rate_limited');
    assert.equal(pk429.status, 429);

    // Switching from system -> api_key mode on 429 must NOT preserve stale system account balance
    const pk = { id: 'pk', name: 'Packy', kind: 'payg', templateId: 'packycode', baseUrl: 'https://cf.api.fan', consoleUrl: 'https://www.packyapi.ai', balanceUserId: '1' };
    await cache.refreshProvider({
      provider: pk,
      baseUrl: pk.baseUrl,
      keyEntries: [keys[0]],
      balanceAuth: { consoleUrl: 'https://www.packyapi.ai', userId: '1', systemAccessToken: 'sys-tok' },
      forceRefresh: true,
      now: t0,
      fetchImpl: async () => new Response(JSON.stringify({ success: true, data: { quota: 250000000, used_quota: 0 } }), { status: 200 }),
    });
    assert.equal(cache.getAll().pk.authMode, 'system');
    const afterSwitch = await cache.refreshProvider({
      provider: { ...pk, balanceUserId: '' },
      baseUrl: pk.baseUrl,
      keyEntries: [keys[0]],
      balanceAuth: null,
      forceRefresh: true,
      now: t0 + 15_000,
      fetchImpl: async () => new Response('rate limited', { status: 429 }),
    });
    assert.equal(afterSwitch.authMode, 'api_key');
    assert.equal(afterSwitch.summary, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Round 6 balance: queryPackyTokenUsage hardening, __proto__ safety, race guards, forceRefresh, clear() poison, Packy compliance dedup, and persistence tombstones', async () => {
  // 1. queryPackyTokenUsage redacts secrets, reports network_error/no_url, rejects {code:false}, marks sentinel unlimited
  const secret = 'sk-packy-r6-secret-999999';
  const rLeak = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: secret,
    fetchImpl: async () => {
      throw new Error(`Proxy rejected Authorization: Bearer ${secret}`);
    },
  });
  assert.equal(rLeak.ok, false);
  assert.equal(rLeak.errorCode, 'network_error');
  assert.ok(!rLeak.error.includes(secret));
  const rFalse = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: secret,
    fetchImpl: async () => new Response(JSON.stringify({ code: false, data: { total_available: 0 } }), { status: 200 }),
  });
  assert.equal(rFalse.ok, false);
  const rBadUrl = await queryPackyTokenUsage({
    consoleUrl: 'http://169.254.169.254',
    apiKey: secret,
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.equal(rBadUrl.errorCode, 'no_url');
  const rUnlimited = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: secret,
    fetchImpl: async () =>
      new Response(JSON.stringify({ code: true, data: { total_available: 60_000_000_000_000 } }), { status: 200 }),
  });
  assert.equal(rUnlimited.unlimited, true);

  // 2. __proto__ provider/key IDs never mutate prototypes
  const protoCache = new ProviderBalanceCache();
  const badProv = await protoCache.refreshProvider({
    provider: { id: '__proto__', name: 'Evil' },
    baseUrl: 'https://api.deepseek.com',
    keyEntries: [{ id: 'k1', secret: 'sk-12345678', enabled: true }],
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.equal(badProv.errorCode, 'invalid_provider');
  const badKeyRec = await protoCache.refreshProvider({
    provider: { id: 'safe', name: 'Safe' },
    baseUrl: 'https://api.deepseek.com',
    keyEntries: [{ id: '__proto__', label: 'bad', secret: 'sk-12345678', enabled: true }],
    fetchImpl: async () =>
      new Response(JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '10' }] }), { status: 200 }),
  });
  assert.equal(Object.getPrototypeOf(badKeyRec.keys), Object.prototype);
  assert.equal(badKeyRec.keys.remaining, undefined);

  // 3. PackyCode restricted skipHttpProbe enforced across deduped batch without breaking uniqueRequests === 1
  const probedUrls = [];
  const pCache = new ProviderBalanceCache();
  const pBatch = await pCache.refreshProvidersBatch(
    [
      { provider: { id: 'p-free', name: 'Free', templateId: 'packycode', tokenGroup: 'cc-d', consoleUrl: 'https://www.packyapi.ai' }, baseUrl: 'https://cf.api.fan', keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-shared-packy-r6', enabled: true }] },
      { provider: { id: 'p-cc', name: 'CC', templateId: 'packycode-claude', tokenGroup: 'cc', consoleUrl: 'https://www.packyapi.ai' }, baseUrl: 'https://cf.api.fan', keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-shared-packy-r6', enabled: true }] },
    ],
    {
      forceRefresh: true,
      batchDelayMs: 0,
      fetchImpl: async (u) => {
        probedUrls.push(String(u));
        return new Response('', { status: 404 });
      },
    },
  );
  assert.equal(pBatch.stats.uniqueRequests, 1);
  assert.ok(!probedUrls.some((u) => u.includes('cf.api.fan')));

  // 4. refreshProvider vs refreshProvidersBatch authMode race, forceRefresh bypassing _credRecent, clear() not poisoning _credRecent
  const raceCache = new ProviderBalanceCache();
  let resolveSlow;
  const slowP = raceCache.refreshProvider({
    provider: { id: 'p1', name: 'P1', templateId: 'packycode' },
    baseUrl: 'https://cf.api.fan',
    keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-race-r6', enabled: true }],
    fetchImpl: () =>
      new Promise((r) => {
        resolveSlow = () => r(new Response(JSON.stringify({ code: true, data: { total_available: 500_000 } }), { status: 200 }));
      }),
  });
  await new Promise((r) => setTimeout(r, 10));
  await raceCache.refreshProvidersBatch(
    [{ provider: { id: 'p1', name: 'P1', templateId: 'packycode' }, baseUrl: 'https://cf.api.fan', balanceAuth: { consoleUrl: 'https://www.packyapi.ai', systemAccessToken: 'sys-r6', userId: '7' } }],
    { forceRefresh: true, fetchImpl: async () => new Response(JSON.stringify({ success: true, data: { quota: 5_000_000, quota_per_unit: 500_000 } }), { status: 200 }) },
  );
  resolveSlow();
  await slowP;
  assert.equal(raceCache.getAll().p1?.authMode, 'system');

  let forceHits = 0;
  const forceCache = new ProviderBalanceCache();
  const forceItem = (id) => ({ provider: { id, name: id, templateId: 'deepseek' }, baseUrl: 'https://api.deepseek.com', keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-force-r6', enabled: true }] });
  const forceFetch = async () => {
    forceHits++;
    return new Response(JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: String(forceHits * 10) }] }), { status: 200 });
  };
  await forceCache.refreshProvidersBatch([forceItem('a')], { forceRefresh: true, fetchImpl: forceFetch });
  await forceCache.refreshProvidersBatch([forceItem('b')], { forceRefresh: true, fetchImpl: forceFetch });
  assert.equal(forceHits, 2);

  // 5. OpenRouter query stripping & 401 short-circuit; MiniMax null usage; first 429 60s backoff
  const orUrls = [];
  await queryKeyBalance({
    baseUrl: 'https://openrouter.ai/api/v1?foo=1',
    apiKey: 'sk-or-r6',
    fetchImpl: async (u) => {
      orUrls.push(String(u));
      return new Response('{}', { status: 401 });
    },
  });
  assert.deepEqual(orUrls, ['https://openrouter.ai/api/v1/auth/key']);

  const mmRes = await queryKeyBalance({
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com',
    apiKey: 'sk-cp-r6',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          base_resp: { status_code: 0 },
          model_remains: [{ model_name: 'general', current_interval_total_count: 100, current_interval_usage_count: null }],
        }),
        { status: 200 },
      ),
  });
  assert.equal(mmRes.ok, false);

  const first429 = await new ProviderBalanceCache().refreshProvider({
    provider: { id: 'ds429', name: 'DS', templateId: 'deepseek' },
    baseUrl: 'https://api.deepseek.com',
    keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-429-r6', enabled: true }],
    fetchImpl: async () => new Response('', { status: 429 }),
  });
  assert.equal(first429.errorCode, 'rate_limited');
  assert.ok(first429.nextRetryAtMs > Date.now());

  // 6. Cross-process deleteProvider (disk-only), clear() with skewed clock, and Infinity checkedAtMs
  const dir = await mkdtemp(join(tmpdir(), 'ms-bal-r6-'));
  try {
    const f1 = join(dir, 'q1.json');
    await writeFile(f1, JSON.stringify({ providerQuotas: { p1: { ok: true, checkedAtMs: Date.now() } } }));
    const c1 = new ProviderBalanceCache({ cacheFilePath: f1 });
    c1.deleteProvider('p1');
    await c1.flush();
    assert.equal(JSON.parse(await readFile(f1, 'utf8')).providerQuotas?.p1, undefined);

    const f2 = join(dir, 'q2.json');
    await writeFile(f2, JSON.stringify({ providerQuotas: { p2: { ok: true, checkedAtMs: Date.now() + 60_000 } } }));
    const c2 = new ProviderBalanceCache({ cacheFilePath: f2 });
    await c2.init();
    c2.clear();
    await c2.flush();
    assert.equal(c2.getAll().p2, undefined);

    const f3 = join(dir, 'q3.json');
    await writeFile(f3, JSON.stringify({ providerQuotas: { p3: { ok: true, checkedAtMs: 'Infinity' } } }));
    const c3 = new ProviderBalanceCache({ cacheFilePath: f3 });
    c3.deleteProvider('p3');
    c3.setAgyQuotaSnapshot({ ok: true, fetchedAt: new Date().toISOString() });
    await c3.flush();
    assert.equal(c3.getAll().p3, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
