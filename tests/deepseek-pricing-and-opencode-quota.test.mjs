import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProviderBalanceCache } from '../src/server/balance.mjs';
import {
  detectDeepSeekPricingChannel,
  evaluateDeepSeekPeakPricing,
  LivePricingCache,
  parseOpencodeTimeMultipliers,
} from '../src/server/deepseek-pricing.mjs';
import {
  fetchOpencodeGoUsage,
  OpencodeQuotaCache,
  OPENCODE_GO_USAGE_URL,
  parseOpencodeUsageJson,
} from '../src/server/opencode-quota.mjs';

test('DeepSeek Official: peak/off-peak windows, countdowns, and Chinese statutory holiday exemption', () => {
  const dsOfficial = {
    id: 'deepseek',
    templateId: 'deepseek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    baseUrl: '',
    defaultModel: 'deepseek-flash',
  };

  // Wed 2026-12-16 10:30 Beijing (02:30 UTC) -> peak, 90 min until 12:00 off-peak
  const morningPeak = evaluateDeepSeekPeakPricing({
    provider: dsOfficial,
    now: Date.parse('2026-12-16T02:30:00Z'),
  });
  assert.equal(morningPeak.applicable, true);
  assert.equal(morningPeak.channelType, 'deepseek-official');
  assert.equal(morningPeak.isPeak, true);
  assert.equal(morningPeak.factor, 2);
  assert.equal(morningPeak.nextChangeType, 'to_off_peak');
  assert.equal(morningPeak.nextChangeInMin, 90);

  // Wed 2026-12-16 12:30 Beijing (04:30 UTC) -> lunch off-peak, 90 min until 14:00 peak
  const lunchOffPeak = evaluateDeepSeekPeakPricing({
    provider: dsOfficial,
    now: Date.parse('2026-12-16T04:30:00Z'),
  });
  assert.equal(lunchOffPeak.isPeak, false);
  assert.equal(lunchOffPeak.factor, 1);
  assert.equal(lunchOffPeak.nextChangeType, 'to_peak');
  assert.equal(lunchOffPeak.nextChangeInMin, 90);

  // Thu 2026-10-01 10:30 Beijing (National Day statutory holiday) -> off-peak ALL DAY on DeepSeek Official
  const nationalDay = evaluateDeepSeekPeakPricing({
    provider: dsOfficial,
    now: Date.parse('2026-10-01T02:30:00Z'),
  });
  assert.equal(nationalDay.isPeak, false);
  assert.equal(nationalDay.isChinaHoliday, true);
  assert.equal(nationalDay.holidayExempt, true);
});

test('OpenCode Go DeepSeek: 2x peak on paid models (no CN holiday exemption) & excluded on *-free models', () => {
  const opencodeProv = {
    id: 'opencode',
    templateId: 'opencode',
    cli: 'opencode',
    defaultBaseUrl: 'https://opencode.ai/zen/go/v1',
  };

  // Paid DeepSeek model during Beijing 10:30 (02:30 UTC) on Oct 1 2026 (Thursday) -> STILL PEAK (pure UTC weekday rule)
  const paidOct1 = evaluateDeepSeekPeakPricing({
    provider: opencodeProv,
    model: 'opencode-go/deepseek-v4.1-flash',
    now: Date.parse('2026-10-01T02:30:00Z'),
  });
  assert.equal(paidOct1.applicable, true);
  assert.equal(paidOct1.channelType, 'opencode-go');
  assert.equal(paidOct1.isPeak, true);
  assert.equal(paidOct1.holidayExempt, false);

  // Free tier model -> no peak pricing badge
  assert.equal(detectDeepSeekPricingChannel(opencodeProv, 'deepseek-v4.1-flash-free'), null);
  assert.equal(detectDeepSeekPricingChannel(opencodeProv, 'opencode-go/kimi-k3'), null);
});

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

test('API-First PackyCode peak_active overrides local schedule with live server factor (e.g. 1.5x or off-peak)', () => {
  const packyProv = {
    id: 'packy-ds',
    templateId: 'packycode',
    defaultBaseUrl: 'https://cf.api.fan',
    tokenGroup: 'deepseek-officially',
  };
  // Even during an off-peak local hour (Sunday 2026-12-20 10:30 Beijing), if fresh server peak_active reports 1.5x, trust server!
  const nowMs = Date.parse('2026-12-20T02:30:00Z');
  const liveRes = evaluateDeepSeekPeakPricing({
    provider: packyProv,
    model: 'deepseek-v4-pro',
    now: nowMs,
    livePricing: {
      clockOffsetMs: 0,
      packycode: {
        ok: true,
        fetchedAt: new Date(nowMs - 60_000).toISOString(),
        clockOffsetMs: 0,
        peakActive: { 'deepseek-v4-pro': 1.5 },
        peakPricing: { enabled: true, rules: [] },
      },
    },
  });
  assert.equal(liveRes.source, 'packy-api-live');
  assert.equal(liveRes.isPeak, true);
  assert.equal(liveRes.factor, 1.5);

  // During a weekday peak hour (Wed 10:30 Beijing), if fresh server peak_active is empty ({}), trust server off-peak!
  const wedPeakMs = Date.parse('2026-12-16T02:30:00Z');
  const liveOffRes = evaluateDeepSeekPeakPricing({
    provider: packyProv,
    model: 'deepseek-v4-pro',
    now: wedPeakMs,
    livePricing: {
      clockOffsetMs: 0,
      packycode: {
        ok: true,
        fetchedAt: new Date(wedPeakMs - 30_000).toISOString(),
        clockOffsetMs: 0,
        peakActive: {},
        peakPricing: { enabled: true, rules: [] },
      },
    },
  });
  assert.equal(liveOffRes.source, 'packy-api-live');
  assert.equal(liveOffRes.isPeak, false);
  assert.equal(liveOffRes.factor, 1);
});

test('API-First OpenCode cost.multipliers parser + LivePricingCache HTTP Date clock calibration & TTL', async () => {
  // Custom server rule: 3x peak on Mon–Fri 05:00–07:00 UTC
  const customMultipliers = [
    {
      when: {
        utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
        any: [{ all: [{ utc_hours: { gte: '05:00' } }, { utc_hours: { lt: '07:00' } }] }],
      },
      factor: 3,
    },
  ];
  const parsedRules = parseOpencodeTimeMultipliers(customMultipliers);
  assert.equal(parsedRules.length, 1);
  assert.equal(parsedRules[0].factor, 3);
  assert.deepEqual(parsedRules[0].weekdays, [1, 2, 3, 4, 5]);

  let packyCalls = 0;
  let ocCalls = 0;
  // Simulate a client clock 2 hours behind the real server time (Wed 04:00 UTC local vs 06:00 UTC server)
  const localNow = Date.parse('2026-12-16T04:00:00Z');
  const serverDateStr = 'Wed, 16 Dec 2026 06:00:00 GMT';

  const cache = new LivePricingCache({
    fetchImpl: async (url) => {
      if (url.includes('packyapi.ai')) {
        packyCalls++;
        return new Response(
          JSON.stringify({
            peak_active: { 'deepseek-flash': 2 },
            peak_pricing: { enabled: true, rules: [] },
          }),
          { status: 200, headers: { Date: serverDateStr } },
        );
      }
      ocCalls++;
      return new Response(
        JSON.stringify({
          data: [
            { id: 'deepseek-v4.1-flash', cost: { multipliers: customMultipliers } },
            { id: 'deepseek-v4.1-flash-free', cost: { multipliers: [] } },
          ],
        }),
        { status: 200, headers: { Date: serverDateStr } },
      );
    },
  });

  const snap1 = await cache.refresh({ includePacky: true, includeOpencode: true, now: localNow });
  const snap2 = await cache.refresh({ includePacky: true, includeOpencode: true, now: localNow + 10_000 });
  assert.equal(packyCalls, 1);
  assert.equal(ocCalls, 1);
  assert.equal(snap1.clockOffsetMs, 2 * 3600 * 1000);
  assert.deepEqual(snap1, snap2);

  // With server clock calibration (+2h -> 06:00 UTC, inside custom 05:00-07:00 UTC window), OpenCode Go hits 3x!
  const ocProv = { id: 'opencode', templateId: 'opencode', cli: 'opencode' };
  const evalOc = evaluateDeepSeekPeakPricing({
    provider: ocProv,
    model: 'opencode-go/deepseek-v4.1-flash',
    livePricing: snap1,
    now: localNow,
  });
  assert.equal(evalOc.source, 'opencode-api-rules');
  assert.equal(evalOc.isPeak, true);
  assert.equal(evalOc.factor, 3);
  assert.equal(evalOc.nextChangeInMin, 60);
});
