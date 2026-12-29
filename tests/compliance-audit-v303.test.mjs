import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProviderBalanceCache, queryKeyBalance } from '#core/balance.mjs';
import {
  ADC_DRIVE_ERROR_RETRY_TTL_SEC,
  AdcDriveStatusCache,
  buildColabVmResumableUploadPython,
  clearAdcFallbackProjectCache,
  DEFAULT_ADC_DRIVE_STATUS_TTL_SEC,
  MANUAL_ADC_DRIVE_BURST_GUARD_SEC,
} from '#core/colab-drive.mjs';
import { ColabQuotaCache } from '#core/colab-quota.mjs';
import { OpencodeQuotaCache, fetchOpencodeGoUsage } from '#core/opencode-quota.mjs';
import {
  clearPackyConsoleTokensCache,
  clearPackyPricingCache,
  extractPackyCatalogSummary,
  fetchPackyConsoleTokens,
  fetchPackyPricingCatalog,
  getPackyGroupCompliance,
  isPackyCodeProvider,
  isPackyConsoleUrl,
} from '#core/packycode.mjs';
import { buildAgyIsolatedEnv } from '#core/runners/base.mjs';
import { runClaudeTask, sweepStaleClaudeTmp } from '#core/runners/claude-runner.mjs';
import { runHttpTask } from '#core/runners/http-runner.mjs';
import { buildOpencodeHeadlessConfig } from '#core/runners/opencode-runner.mjs';
import { SchedulerStore } from '#agy/store.mjs';
import { readUiAppSource } from './helpers/ui-source.mjs';

test('P0-1: ColabQuotaCache dedups overlapping force/bypass refreshes and sets logged out without spawning subprocess', async () => {
  let calls = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const cache = new ColabQuotaCache(async () => {
    calls += 1;
    await firstGate;
    return {
      ok: true,
      balance: 50,
      rateHourly: 0,
      assignmentsCount: 0,
      errorCode: '',
      error: '',
    };
  });

  const p1 = cache.getQuota({ forceRefresh: true, bypassBurstGuard: true });
  const p2 = cache.getQuota({ forceRefresh: true, bypassBurstGuard: true });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);

  const loggedOut = cache.setLoggedOut({ authMode: 'gcloud' });
  assert.equal(loggedOut.ok, false);
  assert.equal(loggedOut.errorCode, 'not_logged_in');
  assert.equal(calls, 1);
});

test('P0-1: ColabQuotaCache applies 30s auth_failed backoff even when forceRefresh is true', async () => {
  let calls = 0;
  let nowMs = 1_000_000;
  const cache = new ColabQuotaCache(async () => {
    calls += 1;
    return { ok: false, errorCode: 'auth_failed', error: '401 Unauthorized' };
  });

  const r1 = await cache.getQuota({ forceRefresh: true, now: nowMs });
  assert.equal(r1.errorCode, 'auth_failed');
  assert.equal(calls, 1);

  nowMs += 5_000;
  const r2 = await cache.getQuota({ forceRefresh: true, now: nowMs });
  assert.equal(r2.errorCode, 'auth_failed');
  assert.equal(calls, 1);

  nowMs += 31_000;
  await cache.getQuota({ forceRefresh: true, now: nowMs });
  assert.equal(calls, 2);
});

test('P0-2: AdcDriveStatusCache enforces TTL, manual burst guard, error backoff, and single-flight dedup', async () => {
  assert.equal(DEFAULT_ADC_DRIVE_STATUS_TTL_SEC, 300);
  assert.equal(ADC_DRIVE_ERROR_RETRY_TTL_SEC, 30);
  assert.equal(MANUAL_ADC_DRIVE_BURST_GUARD_SEC, 10);
  clearAdcFallbackProjectCache();

  let nowMs = 2_000_000;
  let calls = 0;
  const cache = new AdcDriveStatusCache(async ({ quotaProject }) => {
    calls += 1;
    return { ok: true, email: 'user@example.com', quotaProject, expiresInSec: 120 };
  });

  const [a, b] = await Promise.all([
    cache.getStatus({ quotaProject: 'my-proj', now: nowMs }),
    cache.getStatus({ quotaProject: 'my-proj', now: nowMs }),
  ]);
  assert.equal(calls, 1);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);

  // Within burst guard
  nowMs += 2_000;
  await cache.getStatus({ quotaProject: 'my-proj', forceRefresh: true, now: nowMs });
  assert.equal(calls, 1);

  // Past burst guard
  nowMs += 10_000;
  await cache.getStatus({ quotaProject: 'my-proj', forceRefresh: true, now: nowMs });
  assert.equal(calls, 2);

  // Different quotaProject bypasses previous project's cache entry
  await cache.getStatus({ quotaProject: 'other-proj', now: nowMs });
  assert.equal(calls, 3);

  // Error backoff
  let errCalls = 0;
  const errCache = new AdcDriveStatusCache(async () => {
    errCalls += 1;
    return { ok: false, errorCode: 'adc_error', error: 'temporary failure' };
  });
  await errCache.getStatus({ forceRefresh: true, now: nowMs });
  nowMs += 5_000;
  await errCache.getStatus({ forceRefresh: true, now: nowMs });
  assert.equal(errCalls, 1);
  nowMs += 30_000;
  await errCache.getStatus({ forceRefresh: true, now: nowMs });
  assert.equal(errCalls, 2);
});

test('P0-3: buildAgyIsolatedEnv strips parent session/auth prefixes and optionally Gemini API keys', () => {
  const env = buildAgyIsolatedEnv(
    {},
    {
      PATH: '/usr/bin',
      ANTIGRAVITY_SESSION_ID: 'sess-123',
      ANTIGRAVITY_IPC_SOCK: '/tmp/ipc.sock',
      ANTIGRAVITY_TOKEN: 'tok',
      ANTIGRAVITY_AUTH_HEADER: 'Bearer x',
      ANTIGRAVITY_AGENT_ID: 'agent-1',
      ANTIGRAVITY_PARENT_PID: '999',
      GEMINI_API_KEY: 'gm-key',
      GOOGLE_API_KEY: 'go-key',
      GOOGLE_GEMINI_BASE_URL: 'https://proxy.example.com',
      CLAUDE_CONFIG_DIR: '/tmp/claude-cfg',
      CLAUDE_CODE_SIMPLE: '1',
      OPENAI_ORGANIZATION: 'org-1',
      OPENAI_ADMIN_KEY: 'admin-1',
    },
    { preserveGeminiApiKey: false },
  );
  assert.equal(env.ANTIGRAVITY_SESSION_ID, undefined);
  assert.equal(env.ANTIGRAVITY_IPC_SOCK, undefined);
  assert.equal(env.ANTIGRAVITY_TOKEN, undefined);
  assert.equal(env.ANTIGRAVITY_AUTH_HEADER, undefined);
  assert.equal(env.ANTIGRAVITY_AGENT_ID, undefined);
  assert.equal(env.ANTIGRAVITY_PARENT_PID, undefined);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.GOOGLE_API_KEY, undefined);
  assert.equal(env.GOOGLE_GEMINI_BASE_URL, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(env.CLAUDE_CODE_SIMPLE, undefined);
  assert.equal(env.OPENAI_ORGANIZATION, undefined);
  assert.equal(env.OPENAI_ADMIN_KEY, undefined);
});

test('P2-1 & P2-2: UI Colab live sync is throttled to 120s and Drive script disables redirects + retries offset query', async () => {
  const uiSrc = await readUiAppSource();
  assert.match(uiSrc, /COLAB_LIVE_SYNC_INTERVAL_MS\s*=\s*120_000/u);
  assert.match(uiSrc, /COLAB_FOCUS_REFRESH_MIN_GAP_MS\s*=\s*10_000/u);
  assert.match(uiSrc, /COLAB_FAST_AUTH_POLL_CODES/u);

  const py = buildColabVmResumableUploadPython({
    sessionUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc123',
    remotePath: '/content/output.mp4',
    fileSize: 1024,
  });
  assert.match(py, /class _NoRedirect\(urllib\.request\.HTTPRedirectHandler\)/u);
  assert.match(py, /_opener\.open\(/u);
  assert.match(py, /429,\s*500,\s*502,\s*503,\s*504/u);
});

test('P0-4, P0-5, P0-6 & P2-4: PackyCode domain matching, console block, dynamic restricted groups, and caches', async () => {
  clearPackyPricingCache();
  clearPackyConsoleTokensCache();

  assert.equal(isPackyCodeProvider({ baseUrl: 'https://www.api.fan/v1' }), true);
  assert.equal(isPackyCodeProvider({ baseUrl: 'https://cf.api.fan/v1' }), true);
  assert.equal(isPackyCodeProvider({ baseUrl: 'https://api.fan/v1' }), true);
  assert.equal(isPackyCodeProvider({ baseUrl: 'https://www.packyapi.ai/v1' }), true);
  assert.equal(isPackyCodeProvider({ baseUrl: 'https://www.packycode.com/v1' }), true);
  assert.equal(isPackyCodeProvider({ baseUrl: 'https://notpackycode.com/v1' }), false);

  assert.equal(isPackyCodeProvider({ templateId: 'packycode', baseUrl: 'http://127.0.0.1:9999/v1' }), true);
  assert.equal(isPackyCodeProvider({ templateId: 'packycode-cc' }), true);
  assert.equal(isPackyCodeProvider({ templateId: 'packycode-cc', baseUrl: 'https://mirror.example.com/v1' }), false);
  assert.equal(isPackyConsoleUrl('https://www.packyapi.ai/api/token/'), true);
  assert.equal(isPackyConsoleUrl('https://docs.packycode.com/guide'), true);
  assert.equal(isPackyConsoleUrl('https://api.fan/v1'), false);

  // Extract dynamic restricted group from pricing payload
  const summary = extractPackyCatalogSummary({
    data: [{ model_name: 'gpt-5', enable_groups: ['default', 'locked_grp'], supported_endpoint_types: ['openai'] }],
    usable_group: { default: 'Default', locked_grp: 'Locked' },
    group_ratio: { default: 1, locked_grp: 1 },
    group_third_party: { default: true, locked_grp: false },
  });
  assert.ok(summary);
  const comp = getPackyGroupCompliance(
    { templateId: 'packycode', baseUrl: 'https://www.packyapi.ai/v1', tokenGroup: 'locked_grp' },
    '',
    { tokenGroupOverride: 'locked_grp' },
  );
  assert.equal(comp.restricted, true);
  assert.equal(comp.skipHttpProbe, true);

  // Console URL blocked in HTTP runner
  const httpRes = await runHttpTask({
    baseUrl: 'https://www.packyapi.ai/api/token/',
    apiKey: 'sk-test',
    model: 'gpt-4o',
    prompt: 'hello',
    fetchImpl: async () => {
      throw new Error('fetch should not be called');
    },
  });
  assert.equal(httpRes.ok, false);
  assert.equal(httpRes.status, 400);

  // fetchPackyPricingCatalog burst guard & fetchPackyConsoleTokens TTL cache
  let pricingCalls = 0;
  const pricingFetch = async () => {
    pricingCalls += 1;
    return new Response(JSON.stringify({ data: [], group_ratio: { default: 1 } }), { status: 200 });
  };
  await fetchPackyPricingCatalog({ fetchImpl: pricingFetch });
  await fetchPackyPricingCatalog({ fetchImpl: pricingFetch });
  assert.equal(pricingCalls, 1);

  let tokenCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    tokenCalls += 1;
    return new Response(JSON.stringify({ success: true, data: [{ id: 1, name: 'k1', key: 'sk-abc', group: 'default', status: 1 }] }), { status: 200 });
  };
  try {
    await fetchPackyConsoleTokens({ systemAccessToken: 'sys-tok', userId: '1' });
    await fetchPackyConsoleTokens({ systemAccessToken: 'sys-tok', userId: '1' });
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(tokenCalls, 1);

  clearPackyPricingCache();
  clearPackyConsoleTokensCache();
});

test('P1-5 & P1-8: queryKeyBalance skips unified/inferred PackyCode HTTP probe and ProviderBalanceCache honors Retry-After', async () => {
  const seenUrls = [];
  const packyFetchImpl = async (url) => {
    seenUrls.push(String(url));
    return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
  };

  // Unified PackyCode key with inferred group must skip gateway /v1/dashboard/billing probe
  const inferredRes = await queryKeyBalance({
    providerId: 'packy',
    templateId: 'packycode',
    unifiedGroups: true,
    tokenGroup: 'default',
    groupSource: 'inferred',
    baseUrl: 'https://api.fan/v1',
    apiKey: 'sk-test-1',
    fetchImpl: packyFetchImpl,
  });
  assert.equal(inferredRes.ok, false);
  assert.ok(
    seenUrls.every((u) => !u.includes('/v1/dashboard/billing')),
    `Unexpected gateway HTTP probe for inferred group: ${seenUrls.join(', ')}`,
  );

  // Direct provider 429 Retry-After keeps cache fresh even on forceRefresh
  let calls = 0;
  const retryFetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
      status: 429,
      headers: { 'retry-after': '120' },
    });
  };
  const cache = new ProviderBalanceCache();
  const prov = {
    id: 'retry-test',
    name: 'RetryTest',
    templateId: 'openai',
    baseUrl: 'https://api.example.com/v1',
    balanceMode: 'newapi_billing',
  };
  const keyEntries = [{ id: 'k1', secret: 'sk-retry-1', enabled: true }];
  const baseNow = Date.now();
  await cache.refreshProvider({
    provider: prov,
    baseUrl: prov.baseUrl,
    keyEntries,
    forceRefresh: true,
    now: baseNow,
    fetchImpl: retryFetchImpl,
  });
  assert.equal(calls, 1);
  await cache.refreshProvider({
    provider: prov,
    baseUrl: prov.baseUrl,
    keyEntries,
    forceRefresh: true,
    now: baseNow + 50_000,
    fetchImpl: retryFetchImpl,
  });
  assert.equal(calls, 1);
});

test('P0-6: Claude runner guards empty apiKey when baseUrl is set and sweeps stale tmp dirs', async () => {
  const res = await runClaudeTask({
    baseUrl: 'https://api.example.com',
    apiKey: '',
    model: 'claude-sonnet-4-5',
    prompt: 'hi',
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);

  const dir = await mkdtemp(join(tmpdir(), 'ms-claude-sweep-'));
  try {
    const staleDir = join(dir, 'claude-tmp-old');
    await mkdir(staleDir, { recursive: true });
    const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(staleDir, oldTime, oldTime);
    await sweepStaleClaudeTmp(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2, P1-3 & P2-3: OpencodeQuotaCache enforces 429 Retry-After backoff, store clamps opencode pool to 1, opencode plan denies edit/bash', async () => {
  const usageRes = await fetchOpencodeGoUsage({
    apiKey: 'oc-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: 'Too many requests' } }), {
        status: 429,
        headers: { 'retry-after': '90' },
      }),
  });
  assert.equal(usageRes.ok, false);
  assert.equal(usageRes.status, 429);
  assert.equal(usageRes.retryAfterMs, 90_000);

  let nowMs = 3_000_000;
  let usageCalls = 0;
  const ocCache = new OpencodeQuotaCache(async () => {
    usageCalls += 1;
    return {
      ok: false,
      status: 429,
      retryAfterMs: 90_000,
      errorCode: 'rate_limited',
      error: 'rate limited',
      windows: [],
    };
  });
  await ocCache.getQuota({ forceRefresh: true, now: nowMs });
  assert.equal(usageCalls, 1);
  nowMs += 20_000;
  await ocCache.getQuota({ forceRefresh: true, now: nowMs });
  assert.equal(usageCalls, 1);

  const planCfg = buildOpencodeHeadlessConfig({ idleTimeoutMs: 60_000, stage: 'plan' });
  assert.equal(planCfg.permission.edit, 'deny');
  assert.equal(planCfg.permission.bash, 'deny');

  const dir = await mkdtemp(join(tmpdir(), 'ms-oc-clamp-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({
      name: 'OpenCode Go',
      templateId: 'opencode',
      cli: 'opencode',
      kind: 'subscription',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      rotationMode: 'round_robin',
    });
    assert.equal(prov.cli, 'opencode');
    assert.equal(prov.rotationMode, 'ordered');
    await store.addKey(prov.id, { label: 'k1', secret: 'oc-key-1111111111' });
    await assert.rejects(() => store.addKey(prov.id, { label: 'k2', secret: 'oc-key-2222222222' }));
    // Simulate legacy pre-clamp secrets.json with 2 keys
    store.secrets.keys[prov.id].push({
      id: 'legacy-k2',
      label: 'k2',
      secret: 'oc-key-2222222222',
      enabled: true,
      status: 'healthy',
    });
    const candidates = store.selectCandidateKeys(prov.id);
    assert.equal(candidates.length, 1);
    store._clampSingleKeySubscriptionPoolsInPlace();
    assert.equal(store.secrets.keys[prov.id].length, 1);
    await writeFile(join(dir, 'sentinel.txt'), 'ok', 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
