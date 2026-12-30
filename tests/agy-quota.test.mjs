import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgyQuotaCache,
  DEFAULT_AGY_STALE_MAX_AGE_SEC,
  DEFAULT_AGY_STALE_MIN_REMAINING_PERCENT,
  evaluateAgyQuotaGate,
  matchQuotaGroup,
  parseAgyUsageDetails,
  parseAgyUsageJson,
} from '#core/agy-quota.mjs';
import { isAgyNotSignedInMessage } from '#core/runners/agy-runner.mjs';
import { buildAgyIsolatedEnv, buildIsolatedRunnerEnv, ensureEssentialPlatformEnv } from '#core/runners/base.mjs';

test('parseAgyUsageJson parses quota buckets and evaluates reserve gate accurately', () => {
  const sample = JSON.stringify({
    quotas: [
      { group: 'Claude & GPT', window: '5h', remaining_percent: 3, reset_at: '2026-12-17T18:00:00Z' },
      { group: 'Claude & GPT', window: 'weekly', remaining_percent: 40, reset_at: '2026-12-22T00:00:00Z' },
      { group: 'Gemini Pro', window: '5h', remaining_percent: 78, reset_at: '2026-12-17T18:00:00Z' },
    ],
  });

  const groups = parseAgyUsageJson(sample);
  assert.equal(groups.length, 2);

  const claudeGroup = matchQuotaGroup(groups, 'Claude Opus 5.5 (thinking)');
  assert.equal(claudeGroup.group, 'Claude & GPT');
  assert.equal(claudeGroup.minRemainingPercent, 3);

  const gateBlocked = evaluateAgyQuotaGate({ ok: true, groups }, 'Claude Opus 5.5 (thinking)', 5);
  assert.equal(gateBlocked.allowed, false);
  assert.equal(gateBlocked.resetAt, '2026-12-17T18:00:00.000Z');

  const gateAllowed = evaluateAgyQuotaGate({ ok: true, groups }, 'Gemini 4 Neon (High)', 5);
  assert.equal(gateAllowed.allowed, true);
  assert.equal(gateAllowed.remainingPercent, 78);
});

test('parseAgyUsageJson parses real nested command.data.groups[].buckets[] with remaining_fraction', () => {
  const realPayload = JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response:
      'Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-24T04:00:52Z\nGemini Models\tFive Hour Limit Remaining\t49%\t2026-12-17T09:00:52Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t\n',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                window: 'weekly',
                remaining_fraction: 0.87168914,
                reset_time: '2026-12-24T04:00:52Z',
              },
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.48675659,
                reset_time: '2026-12-17T09:00:52Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
              { id: '3p-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });

  const groups = parseAgyUsageJson(realPayload);
  assert.equal(groups.length, 2);

  const gemini = groups.find((g) => g.group === 'Gemini Models');
  assert.ok(gemini);
  assert.equal(gemini.minRemainingPercent, 49);
  // 5h sorted before weekly
  assert.equal(gemini.windows[0].window, '5h');
  assert.equal(gemini.windows[0].remainingPercent, 49);
  assert.equal(gemini.windows[1].window, 'weekly');
  assert.equal(gemini.windows[1].remainingPercent, 87);

  const partner = groups.find((g) => g.group === 'Claude and GPT Models');
  assert.ok(partner);
  assert.equal(partner.minRemainingPercent, 100);
  assert.equal(partner.windows[0].window, '5h');
  assert.equal(partner.windows[0].remainingPercent, 100);
  assert.equal(partner.windows[1].window, 'weekly');
  assert.equal(partner.windows[1].remainingPercent, 100);

  const gatePartner = evaluateAgyQuotaGate({ ok: true, groups }, 'Claude Opus 5.5', 5);
  assert.equal(gatePartner.allowed, true);
  assert.equal(gatePartner.group, 'Claude and GPT Models');
  assert.equal(gatePartner.remainingPercent, 100);
});

test('parseAgyUsageDetails parses authMode, overageEnabled, and credits metadata', () => {
  const details = parseAgyUsageDetails(
    JSON.stringify({
      command: {
        name: 'usage',
        data: {
          auth_mode: 'gemini_api_key',
          overage_enabled: true,
          credits: { enabled: true, remaining: 420, total: 1000, used: 580 },
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ window: '5h', remaining_fraction: 0.02, reset_time: '2026-12-17T09:00:52Z' }],
            },
          ],
        },
      },
    }),
  );

  assert.equal(details.authMode, 'gemini_api_key');
  assert.equal(details.overageEnabled, true);
  assert.equal(details.credits?.enabled, true);
  assert.equal(details.credits?.remaining, 420);
  assert.equal(details.credits?.total, 1000);
  assert.equal(details.credits?.used, 580);
  assert.equal(details.groups.length, 1);

  const directCredits = parseAgyUsageDetails(
    JSON.stringify({
      authMode: 'adc',
      credits_remaining: 50,
      credits_total: 200,
      credits_used: 150,
      groups: [],
    }),
  );
  assert.equal(directCredits.authMode, 'adc');
  assert.equal(directCredits.overageEnabled, false);
  assert.equal(directCredits.credits?.remaining, 50);
  assert.equal(directCredits.groups.length, 0);
});

test('evaluateAgyQuotaGate bypasses gemini_api_key, empty adc groups, and allows credit overages', () => {
  const lowGroups = [
    {
      group: 'Gemini Models',
      minRemainingPercent: 1,
      earliestResetAt: '2026-12-17T18:00:00.000Z',
      windows: [],
    },
  ];

  // gemini_api_key bypasses reserve gate even when groups are low
  const apiKeyGate = evaluateAgyQuotaGate(
    { ok: true, authMode: 'gemini_api_key', groups: lowGroups },
    'Gemini 4 Neon',
    5,
  );
  assert.equal(apiKeyGate.allowed, true);
  assert.equal(apiKeyGate.checked, true);
  assert.equal(apiKeyGate.usingCreditOverage, false);

  // adc with empty groups bypasses reserve gate
  const adcGate = evaluateAgyQuotaGate({ ok: true, authMode: 'adc', groups: [] }, 'Gemini 4 Neon', 5);
  assert.equal(adcGate.allowed, true);
  assert.equal(adcGate.checked, true);
  assert.equal(adcGate.usingCreditOverage, false);

  // Blocked without credit overage flags
  const blocked = evaluateAgyQuotaGate({ ok: true, groups: lowGroups }, 'Gemini 4 Neon', 5);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.usingCreditOverage, false);

  // Allowed via options.allowCreditOverages
  const viaOption = evaluateAgyQuotaGate({ ok: true, groups: lowGroups }, 'Gemini 4 Neon', 5, '', {
    allowCreditOverages: true,
  });
  assert.equal(viaOption.allowed, true);
  assert.equal(viaOption.usingCreditOverage, true);

  // Allowed via snapshot.cliCreditsEnabled
  const viaCliCredits = evaluateAgyQuotaGate(
    { ok: true, cliCreditsEnabled: true, groups: lowGroups },
    'Gemini 4 Neon',
    5,
  );
  assert.equal(viaCliCredits.allowed, true);
  assert.equal(viaCliCredits.usingCreditOverage, true);

  // Allowed via snapshot.overageEnabled
  const viaOverage = evaluateAgyQuotaGate(
    { ok: true, overageEnabled: true, groups: lowGroups },
    'Gemini 4 Neon',
    5,
  );
  assert.equal(viaOverage.allowed, true);
  assert.equal(viaOverage.usingCreditOverage, true);
});

test('AgyQuotaCache SWR returns stale snapshot immediately and triggers one background refresh when healthy', async () => {
  assert.equal(DEFAULT_AGY_STALE_MAX_AGE_SEC, 900);
  assert.equal(DEFAULT_AGY_STALE_MIN_REMAINING_PERCENT, 20);

  const staleFetchedAtMs = Date.now() - 300_000;
  const staleSnapshot = {
    ok: true,
    groups: [{ group: 'Gemini Models', minRemainingPercent: 80, windows: [] }],
    authMode: 'account',
    fetchedAt: new Date(staleFetchedAtMs).toISOString(),
    fetchedAtMs: staleFetchedAtMs,
    error: '',
  };
  let fetchCalls = 0;
  let resolveFetch;
  const cache = new AgyQuotaCache(
    () => {
      fetchCalls++;
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    },
    { initialSnapshot: staleSnapshot },
  );

  const first = await cache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true });
  assert.equal(first, staleSnapshot);
  assert.equal(fetchCalls, 1);

  const second = await cache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true });
  assert.equal(second, staleSnapshot);
  assert.equal(fetchCalls, 1, 'in-flight background refresh must be reused');

  const inFlight = cache.inFlight;
  resolveFetch({
    ok: true,
    groups: [{ group: 'Gemini Models', minRemainingPercent: 90, windows: [] }],
    authMode: 'account',
  });
  await inFlight;
  assert.equal(cache.getCached().groups[0].minRemainingPercent, 90);

  // gemini_api_key mode is eligible for SWR even when groups are below threshold or empty.
  const apiKeyFetchedAtMs = Date.now() - 300_000;
  const lowApiKeySnapshot = {
    ok: true,
    groups: [{ group: 'Gemini Models', minRemainingPercent: 5, windows: [] }],
    authMode: 'gemini_api_key',
    fetchedAt: new Date(apiKeyFetchedAtMs).toISOString(),
    fetchedAtMs: apiKeyFetchedAtMs,
    error: '',
  };
  let apiKeyFetches = 0;
  let releaseApiKey;
  const apiKeyCache = new AgyQuotaCache(
    () => {
      apiKeyFetches++;
      return new Promise((resolve) => {
        releaseApiKey = resolve;
      });
    },
    { initialSnapshot: lowApiKeySnapshot },
  );
  const apiKeyStale = await apiKeyCache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true });
  assert.equal(apiKeyStale, lowApiKeySnapshot);
  assert.equal(apiKeyFetches, 1);
  const apiKeyInFlight = apiKeyCache.inFlight;
  releaseApiKey({ ok: true, groups: [], authMode: 'gemini_api_key' });
  await apiKeyInFlight;
});

test('AgyQuotaCache SWR falls back to synchronous refresh when unhealthy, too old, failed snapshot, or forceRefresh', async () => {
  const staleAgeMs = 300_000;
  const makeStale = (overrides = {}) => {
    const ts = Date.now() - staleAgeMs;
    return {
      ok: true,
      groups: [{ group: 'Gemini Models', minRemainingPercent: 80, windows: [] }],
      authMode: 'account',
      fetchedAt: new Date(ts).toISOString(),
      fetchedAtMs: ts,
      error: '',
      ...overrides,
    };
  };
  const freshResult = () => ({
    ok: true,
    groups: [{ group: 'Gemini Models', minRemainingPercent: 88, windows: [] }],
    authMode: 'account',
    error: '',
  });

  // Low remaining (<20%) -> synchronous refresh.
  let calls = 0;
  const lowCache = new AgyQuotaCache(
    async () => {
      calls++;
      return freshResult();
    },
    {
      initialSnapshot: makeStale({
        groups: [{ group: 'Gemini Models', minRemainingPercent: 19, windows: [] }],
      }),
    },
  );
  const lowRes = await lowCache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true });
  assert.equal(calls, 1);
  assert.equal(lowRes.groups[0].minRemainingPercent, 88);

  // Past staleMaxAgeSec -> synchronous refresh.
  calls = 0;
  const oldCache = new AgyQuotaCache(
    async () => {
      calls++;
      return freshResult();
    },
    { initialSnapshot: makeStale() },
  );
  const oldRes = await oldCache.getQuota({
    ttlSec: 120,
    allowStaleWhileRevalidate: true,
    staleMaxAgeSec: 299,
  });
  assert.equal(calls, 1);
  assert.equal(oldRes.groups[0].minRemainingPercent, 88);

  // snapshot.ok === false -> synchronous refresh.
  calls = 0;
  const failedTs = Date.now() - 60_000;
  const failedCache = new AgyQuotaCache(
    async () => {
      calls++;
      return freshResult();
    },
    {
      initialSnapshot: {
        ok: false,
        groups: [],
        authMode: null,
        fetchedAt: new Date(failedTs).toISOString(),
        fetchedAtMs: failedTs,
        error: 'cli failed',
      },
    },
  );
  const failedRes = await failedCache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true });
  assert.equal(calls, 1);
  assert.equal(failedRes.ok, true);
  assert.equal(failedRes.groups[0].minRemainingPercent, 88);

  // forceRefresh: true -> synchronous refresh (age > 10s burst guard).
  calls = 0;
  const forcedCache = new AgyQuotaCache(
    async () => {
      calls++;
      return freshResult();
    },
    { initialSnapshot: makeStale() },
  );
  const forcedRes = await forcedCache.getQuota({
    ttlSec: 120,
    forceRefresh: true,
    allowStaleWhileRevalidate: true,
  });
  assert.equal(calls, 1);
  assert.equal(forcedRes.groups[0].minRemainingPercent, 88);

  // Custom staleMinRemainingPercent threshold respected.
  calls = 0;
  const customThresholdCache = new AgyQuotaCache(
    async () => {
      calls++;
      return freshResult();
    },
    {
      initialSnapshot: makeStale({
        groups: [{ group: 'Gemini Models', minRemainingPercent: 25, windows: [] }],
      }),
    },
  );
  const customRes = await customThresholdCache.getQuota({
    ttlSec: 120,
    allowStaleWhileRevalidate: true,
    staleMinRemainingPercent: 30,
  });
  assert.equal(calls, 1);
  assert.equal(customRes.groups[0].minRemainingPercent, 88);
});

test('Batch 2 agy-quota: family-specific matching, flat creditsEnabled propagation, string bool normalization, and preserved fetchedAtMs on failure', async () => {
  // 1. matchQuotaGroup prefers family-specific bucket before shared/partner bucket
  const splitGroups = [
    { group: 'Claude and GPT Models', minRemainingPercent: 50, windows: [] },
    { group: 'Claude Models', minRemainingPercent: 10, windows: [] },
    { group: 'GPT Models', minRemainingPercent: 90, windows: [] },
  ];
  assert.equal(matchQuotaGroup(splitGroups, 'claude-opus-4-8')?.group, 'Claude Models');
  assert.equal(matchQuotaGroup(splitGroups, 'gpt-5-codex')?.group, 'GPT Models');

  // 2. Flat creditsEnabled: true propagates to overageEnabled
  const flatDetails = parseAgyUsageDetails(
    JSON.stringify({
      authMode: 'account',
      creditsEnabled: true,
      creditsRemaining: 100,
      groups: [],
    }),
  );
  assert.equal(flatDetails.credits?.enabled, true);
  assert.equal(flatDetails.overageEnabled, true);

  // 3. String/numeric false values never bypass reserve gate
  const lowGroups = [{ group: 'Gemini Models', minRemainingPercent: 1, windows: [] }];
  const blockedStr = evaluateAgyQuotaGate(
    { ok: true, cliCreditsEnabled: 'false', overageEnabled: '0', groups: lowGroups },
    'Gemini 4 Neon',
    5,
  );
  assert.equal(blockedStr.allowed, false);
  assert.equal(blockedStr.usingCreditOverage, false);

  // 4. Failed refresh preserves true acquisition fetchedAtMs while tracking retry backoff separately
  const trueFetchedAtMs = Date.now() - 1000_000; // older than default staleMaxAgeSec (900s)
  let calls = 0;
  const cache = new AgyQuotaCache(
    async () => {
      calls++;
      if (calls === 1) return { ok: false, error: 'temporary cli error' };
      return { ok: true, groups: [{ group: 'Gemini Models', minRemainingPercent: 77, windows: [] }] };
    },
    {
      initialSnapshot: {
        ok: true,
        groups: [{ group: 'Gemini Models', minRemainingPercent: 80, windows: [] }],
        authMode: 'account',
        fetchedAt: new Date(trueFetchedAtMs).toISOString(),
        fetchedAtMs: trueFetchedAtMs,
        error: '',
      },
    },
  );
  const afterFail = await cache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true });
  assert.equal(calls, 1);
  assert.equal(afterFail.fetchedAtMs, trueFetchedAtMs, 'fetchedAtMs must remain true acquisition timestamp');
  assert.ok(afterFail.nextRetryAtMs > Date.now(), 'nextRetryAtMs must be tracked separately');

  // Within backoff window, CLI is not hammered again
  await cache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true });
  assert.equal(calls, 1);

  // Once backoff window expires, staleMaxAgeSec is STILL enforced (synchronous refresh, not stale return)
  cache.snapshot.nextRetryAtMs = Date.now() - 1;
  const afterBackoff = await cache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true, staleMaxAgeSec: 900 });
  assert.equal(calls, 2);
  assert.equal(afterBackoff.groups[0].minRemainingPercent, 77);
  assert.equal(afterBackoff.nextRetryAtMs, 0);
});

test('AgyQuotaCache.clear() ignores stale pre-clear in-flight result and preserves newer post-clear inFlight promise', async () => {
  const resolvers = [];
  const updates = [];
  const cache = new AgyQuotaCache(
    () =>
      new Promise((resolve) => {
        resolvers.push(resolve);
      }),
    { onUpdate: (snap) => updates.push(snap) },
  );

  // Start refresh #1 (stale), clear mid-flight, then start refresh #2 (fresh)
  const p1 = cache.getQuota({ ttlSec: 60, forceRefresh: true });
  cache.clear();
  const p2 = cache.getQuota({ ttlSec: 60, forceRefresh: true });
  const inFlight2 = cache.inFlight;
  assert.ok(inFlight2);
  assert.equal(resolvers.length, 2);

  // Resolve #1 AFTER clear & start of #2: must NOT overwrite snapshot, trigger onUpdate, or clear inFlight
  resolvers[0]({
    ok: true,
    groups: [{ group: 'Stale Group', minRemainingPercent: 1, windows: [] }],
  });
  await p1;
  assert.equal(cache.getCached(), null);
  assert.equal(updates.length, 0);
  assert.equal(cache.inFlight, inFlight2);

  // Resolve #2: must update snapshot, notify onUpdate, and clear inFlight
  resolvers[1]({
    ok: true,
    groups: [{ group: 'Fresh Group', minRemainingPercent: 95, windows: [] }],
  });
  const snap2 = await p2;
  assert.equal(snap2.groups[0].group, 'Fresh Group');
  assert.equal(cache.getCached()?.groups[0].group, 'Fresh Group');
  assert.equal(updates.length, 1);
  assert.equal(cache.inFlight, null);
});

test('Round 6 agy-quota: SWR respects lastError after backoff, matchQuotaGroup avoids cross-family fallback, strict parsing, and safe onUpdate', async () => {
  // 1. Strict numeric & percent parsing
  assert.equal(parseAgyUsageJson(JSON.stringify([{ group: 'G', remaining_percent: '-5%' }]))[0]?.minRemainingPercent, 0);
  assert.equal(parseAgyUsageJson(JSON.stringify([{ group: 'G', used_percent: false }]))[0]?.minRemainingPercent, null);
  assert.equal(parseAgyUsageJson(JSON.stringify([{ group: 'G', used_percent: '25%' }]))[0]?.minRemainingPercent, 75);
  assert.equal(parseAgyUsageJson(JSON.stringify([{ group: 'G', remaining: 0.5, total: null }]))[0]?.minRemainingPercent, 50);

  // 2. matchQuotaGroup never attributes Claude or o3-pro to Gemini buckets
  const geminiOnly = [
    { group: 'Gemini Flash Models', minRemainingPercent: 80, windows: [] },
    { group: 'Gemini Pro Models', minRemainingPercent: 10, windows: [] },
  ];
  assert.equal(matchQuotaGroup(geminiOnly, 'claude-sonnet-4-6'), null);
  assert.equal(matchQuotaGroup(geminiOnly, 'o3-pro'), null);

  // 3. SWR forces synchronous refresh when lastError is set and backoff has expired
  const fetchedAtMs = Date.now() - 200_000;
  let calls = 0;
  const cache = new AgyQuotaCache(
    async () => {
      calls++;
      if (calls === 1) return { ok: false, error: 'transient cli error' };
      return { ok: true, groups: [{ group: 'Gemini Models', minRemainingPercent: 42, windows: [] }] };
    },
    {
      initialSnapshot: {
        ok: true,
        groups: [{ group: 'Gemini Models', minRemainingPercent: 90, windows: [] }],
        authMode: 'account',
        fetchedAt: new Date(fetchedAtMs).toISOString(),
        fetchedAtMs,
        error: '',
      },
      onUpdate: () => {
        throw new Error('listener boom');
      },
    },
  );
  await cache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(cache.getCached()?.lastError);
  cache.snapshot.nextRetryAtMs = Date.now() - 1;
  const afterBackoff = await cache.getQuota({ ttlSec: 120, allowStaleWhileRevalidate: true });
  assert.equal(calls, 2);
  assert.equal(afterBackoff.groups[0].minRemainingPercent, 42);
  assert.equal(afterBackoff.lastError, undefined);
});

test('ensureEssentialPlatformEnv backfills stripped Windows and POSIX user profile env vars without overwriting existing values', () => {
  const winBackfilled = ensureEssentialPlatformEnv(
    { PATH: 'C:\\Windows\\System32' },
    { platform: 'win32', home: 'C:\\Users\\demo' },
  );
  assert.equal(winBackfilled.USERPROFILE, 'C:\\Users\\demo');
  assert.equal(winBackfilled.HOME, 'C:\\Users\\demo');
  assert.equal(winBackfilled.APPDATA, 'C:\\Users\\demo\\AppData\\Roaming');
  assert.equal(winBackfilled.LOCALAPPDATA, 'C:\\Users\\demo\\AppData\\Local');
  assert.equal(winBackfilled.HOMEDRIVE, 'C:');
  assert.equal(winBackfilled.HOMEPATH, '\\Users\\demo');
  assert.equal(winBackfilled.SYSTEMROOT, 'C:\\Windows');
  assert.equal(winBackfilled.COMSPEC, 'C:\\Windows\\System32\\cmd.exe');

  const winPreserved = ensureEssentialPlatformEnv(
    {
      userprofile: 'D:\\CustomProfile',
      appdata: 'D:\\CustomRoaming',
      localappdata: 'D:\\CustomLocal',
      SystemRoot: 'D:\\Win',
      ComSpec: 'D:\\Win\\System32\\cmd.exe',
      HOME: 'D:\\CustomHome',
    },
    { platform: 'win32', home: 'C:\\Users\\demo' },
  );
  assert.equal(winPreserved.userprofile, 'D:\\CustomProfile');
  assert.equal(winPreserved.appdata, 'D:\\CustomRoaming');
  assert.equal(winPreserved.localappdata, 'D:\\CustomLocal');
  assert.equal(winPreserved.SystemRoot, 'D:\\Win');
  assert.equal(winPreserved.ComSpec, 'D:\\Win\\System32\\cmd.exe');
  assert.equal(winPreserved.HOME, 'D:\\CustomHome');

  const posixBackfilled = ensureEssentialPlatformEnv({}, { platform: 'linux', home: '/home/demo' });
  assert.equal(posixBackfilled.HOME, '/home/demo');
  assert.equal(posixBackfilled.APPDATA, undefined);

  const agyEnv = buildAgyIsolatedEnv({ HOME: '/tmp/override-home' }, { PATH: '/usr/bin' });
  assert.equal(agyEnv.HOME, '/tmp/override-home');
  const isoEnv = buildIsolatedRunnerEnv({ HOME: '/tmp/iso-home' }, { PATH: '/usr/bin' });
  assert.equal(isoEnv.HOME, '/tmp/iso-home');
});

test('isAgyNotSignedInMessage and AgyQuotaCache preserve not_signed_in errorCode', async () => {
  assert.equal(
    isAgyNotSignedInMessage('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.'),
    true,
  );
  assert.equal(isAgyNotSignedInMessage('You are not logged in'), true);
  assert.equal(isAgyNotSignedInMessage('HTTP 502 Bad Gateway'), false);

  const cache = new AgyQuotaCache(async () => ({
    ok: false,
    groups: [],
    errorCode: 'not_signed_in',
    error: 'Please sign in to view account usage.',
  }));
  const snap = await cache.getQuota({ ttlSec: 120, forceRefresh: true });
  assert.equal(snap.ok, false);
  assert.equal(snap.errorCode, 'not_signed_in');
});
