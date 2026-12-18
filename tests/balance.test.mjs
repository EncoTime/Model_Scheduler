import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProviderBalanceCache, queryKeyBalance } from '../src/server/balance.mjs';
import { findProviderTemplate } from '../src/server/provider-templates.mjs';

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
