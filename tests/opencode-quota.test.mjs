import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProviderBalanceCache } from '../src/server/balance.mjs';
import {
  fetchOpencodeGoUsage,
  fetchOpencodeModelEfforts,
  OpencodeModelEffortsCache,
  OpencodeQuotaCache,
  OPENCODE_GO_USAGE_URL,
  parseOpencodeUsageJson,
} from '../src/server/opencode-quota.mjs';

test('OpenCode Go /v1/usage parser, HTTP client, TTL cache, and disk persistence', async () => {
  const parsed = parseOpencodeUsageJson({
    usage: {
      rolling: { status: 'ok', percent: 30, resetsAt: '2026-12-18T08:00:00.000Z' },
      weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-21T00:00:00.000Z' },
      monthly: { status: 'ok', percent: 45, resetsAt: '2027-01-01T00:00:00.000Z' },
    },
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.rolling.usedPercent, 30);
  assert.equal(parsed.rolling.remainingPercent, 70);
  assert.equal(parsed.weekly.remainingPercent, 0);
  assert.equal(parsed.weekly.status, 'rate-limited');
  assert.equal(parsed.monthly.remainingPercent, 55);

  // No key returns no_key without hitting network
  let hits = 0;
  const noKey = await fetchOpencodeGoUsage({
    apiKey: '',
    fetchImpl: async () => {
      hits++;
      throw new Error('should not fetch');
    },
  });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.errorCode, 'no_key');
  assert.equal(hits, 0);

  // Valid key hits official endpoint with Bearer auth
  let seenUrl = '';
  let seenAuth = '';
  const okRes = await fetchOpencodeGoUsage({
    apiKey: 'oc-secret-key-123456',
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenAuth = init?.headers?.Authorization || '';
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            usage: {
              rolling: { status: 'ok', percent: 20, resetsAt: '2026-12-18T08:00:00.000Z' },
              weekly: { status: 'ok', percent: 10, resetsAt: '2026-12-21T00:00:00.000Z' },
              monthly: { status: 'ok', percent: 5, resetsAt: '2027-01-01T00:00:00.000Z' },
            },
          });
        },
      };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(seenUrl, OPENCODE_GO_USAGE_URL);
  assert.equal(seenAuth, 'Bearer oc-secret-key-123456');
  assert.equal(okRes.rolling.remainingPercent, 80);

  // 403 EntitlementError -> no_subscription
  const noSub = await fetchOpencodeGoUsage({
    apiKey: 'oc-secret-key-123456',
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      async text() {
        return JSON.stringify({ error: { type: 'EntitlementError', message: 'OpenCode Go subscription required.' } });
      },
    }),
  });
  assert.equal(noSub.ok, false);
  assert.equal(noSub.errorCode, 'no_subscription');

  // Cache TTL + persistence via ProviderBalanceCache
  const dir = await mkdtemp(join(tmpdir(), 'ms-oc-quota-'));
  try {
    const cacheFilePath = join(dir, 'quota-cache.json');
    const diskCache1 = new ProviderBalanceCache({ cacheFilePath });
    await diskCache1.init();

    let fetchCount = 0;
    const ocCache = new OpencodeQuotaCache(
      async () => {
        fetchCount++;
        return okRes;
      },
      { onUpdate: (snap) => diskCache1.setOpencodeQuotaSnapshot(snap) },
    );

    const first = await ocCache.getQuota({ ttlSec: 180, forceRefresh: false });
    const second = await ocCache.getQuota({ ttlSec: 180, forceRefresh: false });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(fetchCount, 1);

    await diskCache1.flush();
    const diskCache2 = new ProviderBalanceCache({ cacheFilePath });
    await diskCache2.init();
    assert.equal(diskCache2.getOpencodeQuotaSnapshot()?.rolling?.remainingPercent, 80);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('OpenCode Go model efforts fetcher & TTL cache extract reasoning effort variants cleanly', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return new Response(
      JSON.stringify({
        data: [
          { id: 'opencode-go/deepseek-v4.1-flash', capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } } },
          { id: 'mimo-v2.6-flash', capabilities: { reasoning: { supported: false } } },
        ],
      }),
      { status: 200 },
    );
  };

  const direct = await fetchOpencodeModelEfforts({ fetchImpl: mockFetch });
  assert.equal(direct.ok, true);
  assert.deepEqual(direct.modelEfforts, {
    'deepseek-v4.1-flash': ['low', 'high', 'max'],
    'mimo-v2.6-flash': null,
  });

  const cache = new OpencodeModelEffortsCache({ fetchImpl: mockFetch });
  await cache.refresh({ now: 1000 });
  await cache.refresh({ now: 2000 });
  assert.equal(calls, 2, 'TTL cache must avoid redundant fetches');
  await cache.refresh({ forceRefresh: true, now: 2500 });
  assert.equal(calls, 3, 'forceRefresh must bypass TTL cache');
  assert.deepEqual(cache.getModelEfforts(), {
    'deepseek-v4.1-flash': ['low', 'high', 'max'],
    'mimo-v2.6-flash': null,
  });
});

test('Batch 2 opencode-quota: rejects null/empty/non-numeric percentages and prevents cleared cache repopulation', async () => {
  const parsed = parseOpencodeUsageJson({
    usage: {
      rolling: { status: 'ok', percent: null },
      weekly: { status: 'ok', percent: '' },
      monthly: { status: 'ok', percent: 'not-a-number' },
    },
  });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.windows.length, 0);

  const partial = parseOpencodeUsageJson({
    usage: {
      rolling: { status: 'ok', percent: '   ' },
      weekly: { status: 'ok', percent: false },
      monthly: { status: 'ok', percent: 0 },
    },
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.windows.length, 1);
  assert.equal(partial.monthly.remainingPercent, 100);

  // clear() invalidates pending in-flight refresh so it cannot repopulate cleared cache
  let resolveFirst;
  const updates = [];
  const cache = new OpencodeQuotaCache(
    () =>
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    { onUpdate: (snap) => updates.push(snap) },
  );
  const pending = cache.getQuota({ forceRefresh: true });
  cache.clear();
  resolveFirst({ ok: true, windows: [{ id: 'rolling', remainingPercent: 50 }] });
  await pending;
  assert.equal(cache.getCached(), null);
  assert.equal(updates.at(-1), null);
});

test('fetchOpencodeGoUsage does not retry HTTP 429 rate-limit responses', async () => {
  let calls = 0;
  const res = await fetchOpencodeGoUsage({
    apiKey: 'oc_sk_rate_limited',
    fetchImpl: async () => {
      calls++;
      return new Response('rate limited', { status: 429 });
    },
  });
  assert.equal(res.ok, false);
  assert.equal(calls, 1);
});

test('Round 6 opencode-quota: 429 rate_limited, prototype-safe efforts without empty arrays, and negative clock skew guard', async () => {
  const r429 = await fetchOpencodeGoUsage({
    apiKey: 'oc_sk_rate_limited',
    fetchImpl: async () => new Response(JSON.stringify({ message: 'Too many requests' }), { status: 429 }),
  });
  assert.equal(r429.ok, false);
  assert.equal(r429.errorCode, 'rate_limited');
  assert.match(r429.error, /Too many requests/u);

  const effRes = await fetchOpencodeModelEfforts({
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'opencode-go/__proto__', capabilities: { reasoning: { effort: ['high'] } } },
            { id: 'opencode-go/model-ws', capabilities: { reasoning: { effort: ['   '] } } },
          ],
        }),
        { status: 200 },
      ),
  });
  assert.equal(effRes.ok, true);
  assert.equal(Object.getPrototypeOf(effRes.modelEfforts), Object.prototype);
  assert.equal(effRes.modelEfforts['model-ws'], null);

  let fetchCount = 0;
  const effCache = new OpencodeModelEffortsCache({
    ttlMs: 60_000,
    fetchImpl: async () => {
      fetchCount++;
      return new Response(
        JSON.stringify({ data: [{ id: 'opencode-go/m1', capabilities: { reasoning: { effort: ['low'] } } }] }),
        { status: 200 },
      );
    },
  });
  await effCache.refresh({ now: 200_000 });
  assert.equal(fetchCount, 1);
  await effCache.refresh({ now: 100_000 });
  assert.equal(fetchCount, 2, 'negative clock skew must not pin stale efforts cache');
});
