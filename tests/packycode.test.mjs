import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProviderBalanceCache, queryNewApiSystemBalance } from '../src/server/balance.mjs';
import { classifyFailure, FAILURE_KINDS } from '../src/server/failures.mjs';
import {
  buildPackyOpencodeProviderOptions,
  evaluatePackyPeakPricing,
  extractPackyCatalogSummary,
  getAlternatePackyEndpoint,
  getPackyGroupCompliance,
  isPackyCodeProvider,
  isPackyConsoleUrl,
} from '../src/server/packycode.mjs';
import { findProviderTemplate } from '../src/server/provider-templates.mjs';
import { ModelRouter, resolveRuntimeRunner } from '../src/server/router.mjs';
import { buildIsolatedRunnerEnv } from '../src/server/runners/base.mjs';
import { SchedulerStore } from '../src/server/store.mjs';

test('P0-1: PackyCode restricted groups (cc / codex / codex-sale) strictly block direct HTTP fallback', async () => {
  const missingCliManager = {
    async resolveExecutable() {
      return null;
    },
  };
  const codexInstalledCliManager = {
    async resolveExecutable(cliId) {
      return cliId === 'codex' ? { executable: '/usr/local/bin/codex' } : null;
    },
  };

  const codexProvider = {
    id: 'packycode-codex',
    name: 'PackyCode (Codex)',
    templateId: 'packycode-codex',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://cf.api.fan',
    baseUrl: '',
    wireApi: 'responses',
    tokenGroup: 'codex',
  };

  const compliance = getPackyGroupCompliance(codexProvider);
  assert.equal(compliance.isPacky, true);
  assert.equal(compliance.restricted, true);
  assert.equal(compliance.requiredCli, 'codex');
  assert.equal(compliance.skipHttpProbe, true);

  // Even in plan stage with runner='auto', MUST NOT fall back to 'http' when codex CLI is missing
  const blockedAuto = await resolveRuntimeRunner({
    provider: codexProvider,
    slot: { runner: 'auto', model: 'gpt-6.3-astra' },
    stage: 'plan',
    cliManager: missingCliManager,
    hasApiKey: true,
  });
  assert.equal(blockedAuto.ok, false);
  assert.match(blockedAuto.error, /direct HTTP fallback is blocked|forbids third-party/iu);

  // Explicit 'http' runner is also blocked on restricted groups
  const blockedHttp = await resolveRuntimeRunner({
    provider: codexProvider,
    slot: { runner: 'http', model: 'gpt-6.3-astra' },
    stage: 'plan',
    cliManager: codexInstalledCliManager,
    hasApiKey: true,
  });
  assert.equal(blockedHttp.ok, false);
  assert.match(blockedHttp.error, /forbids third-party/iu);

  // When official codex CLI is installed, auto resolves cleanly to codex
  const allowedCodex = await resolveRuntimeRunner({
    provider: codexProvider,
    slot: { runner: 'auto', model: 'gpt-6.3-astra' },
    stage: 'plan',
    cliManager: codexInstalledCliManager,
    hasApiKey: true,
  });
  assert.equal(allowedCodex.ok, true);
  assert.equal(allowedCodex.runnerId, 'codex');

  // Third-party-allowed group (cc-sale / deepseek-officially) may still fall back to http in plan stage
  const thirdPartyProvider = {
    ...codexProvider,
    id: 'packy-ds',
    templateId: 'packycode',
    wireApi: 'chat',
    tokenGroup: 'deepseek-officially',
  };
  const allowedHttp = await resolveRuntimeRunner({
    provider: thirdPartyProvider,
    slot: { runner: 'auto', model: 'deepseek-v4-pro' },
    stage: 'plan',
    cliManager: missingCliManager,
    hasApiKey: true,
  });
  assert.equal(allowedHttp.ok, true);
  assert.equal(allowedHttp.runnerId, 'http');
});

test('P0-2: PackyCode queries per-key balance directly via API Key (/api/usage/token/ + billing fallback) and prioritizes System Access Token when configured', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, headers: init?.headers || {} });
    if (url.endsWith('/api/usage/token/')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            code: true,
            data: {
              name: 'My Key',
              unlimited_quota: false,
              total_granted: 100_000_000, // $200
              total_used: 35_000_000, // $70
              total_available: 65_000_000, // $130
            },
          });
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          success: true,
          data: { quota: 12_500_000, used_quota: 2_500_000, quota_per_unit: 500_000 },
        });
      },
    };
  };

  const cache = new ProviderBalanceCache();
  const packyProvider = {
    id: 'packycode-codex',
    name: 'PackyCode (Codex)',
    templateId: 'packycode-codex',
    kind: 'payg',
    consoleUrl: 'https://www.packyapi.ai',
  };

  // Without System Access Token -> works directly with API Key via https://www.packyapi.ai/api/usage/token/
  const keyOnlyRes = await cache.refreshProvider({
    provider: packyProvider,
    baseUrl: 'https://cf.api.fan',
    keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-packy-1234567890', enabled: true }],
    balanceAuth: null,
    fetchImpl: fakeFetch,
  });
  assert.equal(keyOnlyRes.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://www.packyapi.ai/api/usage/token/');
  assert.equal(seen[0].headers.Authorization, 'Bearer sk-packy-1234567890');
  assert.equal(keyOnlyRes.summary.remaining, 130);
  assert.equal(keyOnlyRes.summary.used, 70);
  assert.equal(keyOnlyRes.summary.total, 200);

  // Fallback to gateway /v1/dashboard/billing/subscription + /usage when /api/usage/token/ is unavailable
  const fallbackCache = new ProviderBalanceCache();
  const fallbackUrls = [];
  const fallbackRes = await fallbackCache.refreshProvider({
    provider: packyProvider,
    baseUrl: 'https://cf.api.fan',
    keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-packy-1234567890', enabled: true }],
    balanceAuth: null,
    fetchImpl: async (url) => {
      fallbackUrls.push(url);
      if (url.endsWith('/api/usage/token/')) {
        return { ok: false, status: 404, async text() { return 'not found'; } };
      }
      if (url.includes('/dashboard/billing/subscription')) {
        return { ok: true, status: 200, async text() { return JSON.stringify({ hard_limit_usd: 100 }); } };
      }
      if (url.includes('/dashboard/billing/usage')) {
        return { ok: true, status: 200, async text() { return JSON.stringify({ total_usage: 2500 }); } };
      }
      return { ok: false, status: 404, async text() { return ''; } };
    },
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.summary.remaining, 75);
  assert.equal(fallbackRes.summary.used, 25);
  assert.equal(fallbackRes.summary.total, 100);
  assert.ok(fallbackUrls.some((u) => u.includes('/v1/dashboard/billing/subscription')));

  // With System Access Token + User ID -> prioritizes https://www.packyapi.ai/api/user/self for whole-account balance
  seen.length = 0;
  const authRes = await cache.refreshProvider({
    provider: packyProvider,
    baseUrl: 'https://cf.api.fan',
    keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-packy-1234567890', enabled: true }],
    balanceAuth: {
      consoleUrl: 'https://www.packyapi.ai',
      systemAccessToken: 'sys-token-abcdef123456',
      userId: '8842',
    },
    forceRefresh: true,
    fetchImpl: fakeFetch,
  });
  assert.equal(authRes.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://www.packyapi.ai/api/user/self');
  assert.equal(seen[0].headers['New-Api-User'], '8842');
  assert.equal(seen[0].headers.Authorization, 'Bearer sys-token-abcdef123456');
  assert.equal(authRes.summary.remaining, 25);
  assert.equal(authRes.summary.used, 5);
  assert.equal(authRes.summary.total, 30);

  // Direct helper test on 401
  const badRes = await queryNewApiSystemBalance({
    consoleUrl: 'https://www.packyapi.ai',
    systemAccessToken: 'bad-token-123',
    userId: '8842',
    fetchImpl: async () => ({ ok: false, status: 401, async text() { return 'unauthorized'; } }),
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.errorCode, 'auth_failed');
});

test('P0-3: PackyCode 403 usage_not_included retries same key without marking key invalid', async () => {
  const failure = classifyFailure({
    status: 403,
    stderr: 'unexpected status 403 Forbidden: {"error":{"message":"Usage not included in your plan","type":"usage_not_included"}}',
  });
  assert.equal(failure.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(failure.sameKeyRetry, true);
  assert.equal(failure.penalizeKey, false);
  assert.equal(failure.keyStatus, null);

  // End-to-end ModelRouter retry check
  const dir = await mkdtemp(join(tmpdir(), 'ms-packy-pool-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({
      templateId: 'packycode-codex',
      name: 'Packy Codex Test',
    });
    await store.addKey(prov.id, { label: 'Codex Key', secret: 'sk-packy-pool-key-123456' });
    await store.updateRouting({
      plan: [{ id: 's1', providerId: prov.id, model: 'gpt-6.3-astra', label: 'Packy Codex', enabled: true, runner: 'auto' }],
      implement: [],
    });

    let calls = 0;
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return id === 'codex' ? { executable: '/bin/codex' } : null; } },
      agyQuotaCache: { async getQuota() { return null; } },
      customRunners: {
        codex: async () => {
          calls++;
          if (calls === 1) {
            return {
              ok: false,
              status: 403,
              output: '',
              error: 'unexpected status 403 Forbidden: {"error":{"message":"Usage not included in your plan","type":"usage_not_included"}}',
              stderr: 'Usage not included in your plan',
              stdout: '',
              durationMs: 10,
            };
          }
          return { ok: true, output: 'Plan succeeded on healthy pool account', durationMs: 25 };
        },
      },
    });

    const result = await router.execute({ stage: 'plan', prompt: 'Design module' });
    assert.equal(result.ok, true);
    assert.equal(calls, 2);
    const pubKeys = store.getPublicKeys(prov.id);
    assert.equal(pubKeys[0].status, 'healthy');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0-4: buildIsolatedRunnerEnv strips ANTHROPIC_AUTH_TOKEN, OPENAI_BASE_URL, and subagent model vars', () => {
  const clean = buildIsolatedRunnerEnv(
    { ANTHROPIC_API_KEY: 'sk-fresh' },
    {
      PATH: '/usr/bin',
      ANTHROPIC_AUTH_TOKEN: 'sk-stale-auth-token',
      OPENAI_BASE_URL: 'https://stale.example.com/v1',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'stale-haiku',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'stale-sonnet',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'stale-opus',
    },
  );
  assert.equal(clean.ANTHROPIC_API_KEY, 'sk-fresh');
  assert.equal(clean.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(clean.OPENAI_BASE_URL, undefined);
  assert.equal(clean.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
  assert.equal(clean.ANTHROPIC_DEFAULT_SONNET_MODEL, undefined);
  assert.equal(clean.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined);
});

test('P1-5: extractPackyCatalogSummary parses PackyCode /api/pricing schema accurately', () => {
  const mockPayload = {
    usable_group: {
      codex: 'codex专用',
      cc: 'claude code专用',
      'deepseek-officially': 'deepseek官方渠道',
      image: 'image聚合',
      disabled_grp: '停用分组',
    },
    inactive_groups: ['disabled_grp'],
    group_ratio: { codex: 0.5, cc: 2.5, 'deepseek-officially': 1 },
    model_group_endpoints: {
      codex: { 'gpt-6.3-astra': ['openai-response'] },
    },
    data: [
      { model_name: 'gpt-6.3-astra', enable_groups: ['codex'], supported_endpoint_types: ['openai', 'openai-response'] },
      { model_name: 'claude-opus-4-8', enable_groups: ['cc'], supported_endpoint_types: ['anthropic'] },
      { model_name: 'deepseek-v4-pro', enable_groups: ['deepseek-officially'], supported_endpoint_types: ['openai', 'anthropic'] },
      { model_name: 'gpt-image-1', enable_groups: ['image'], supported_endpoint_types: ['image-generation'] },
      { model_name: 'old-model', enable_groups: ['disabled_grp'], supported_endpoint_types: ['openai'] },
    ],
  };

  const codexSummary = extractPackyCatalogSummary(mockPayload, { tokenGroup: 'codex' });
  assert.deepEqual(codexSummary.models, ['gpt-6.3-astra']);
  assert.equal(codexSummary.selectedGroup.recommendedWireApi, 'responses');
  assert.equal(codexSummary.selectedGroup.thirdParty, false);
  assert.equal(codexSummary.selectedGroup.ratio, 0.5);
  assert.equal(codexSummary.groups.some((g) => g.id === 'image'), false);
  assert.equal(codexSummary.groups.some((g) => g.id === 'disabled_grp'), false);

  const ccSummary = extractPackyCatalogSummary(mockPayload, { tokenGroup: 'cc' });
  assert.deepEqual(ccSummary.models, ['claude-opus-4-8']);
  assert.equal(ccSummary.selectedGroup.recommendedWireApi, 'anthropic');
  assert.equal(ccSummary.selectedGroup.requiredCli, 'claude');
});

test('P1-6 & P1-8: Console URL guard, dual endpoint failover (cf.api.fan <-> slb-v1.api.fan), and secret isolation', async () => {
  assert.equal(isPackyConsoleUrl('https://www.packyapi.ai'), true);
  assert.equal(isPackyConsoleUrl('https://packyapi.ai/v1'), true);
  assert.equal(isPackyConsoleUrl('https://cf.api.fan'), false);
  assert.equal(getAlternatePackyEndpoint('https://cf.api.fan'), 'https://slb-v1.api.fan');
  assert.equal(getAlternatePackyEndpoint('https://slb-v1.api.fan/v1'), 'https://cf.api.fan/v1');
  assert.equal(isPackyCodeProvider({ templateId: 'packycode-claude' }), true);
  assert.equal(findProviderTemplate('packycode-codex')?.wireApi, 'responses');
  assert.equal(findProviderTemplate('packycode-claude')?.wireApi, 'anthropic');

  const dir = await mkdtemp(join(tmpdir(), 'ms-packy-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();

    // Reject console URL as API Base URL
    await assert.rejects(
      () => store.addProvider({ templateId: 'packycode', name: 'Bad Packy', baseUrl: 'https://www.packyapi.ai' }),
      /packyapi\.ai/iu,
    );

    const prov = await store.addProvider({ templateId: 'packycode-codex', name: 'Packy Failover' });
    await store.addKey(prov.id, { label: 'K1', secret: 'sk-packy-ep-failover-1234' });

    // Balance credentials stored strictly in secrets.json, never in exported config backup
    await store.setBalanceCredentials(prov.id, {
      consoleUrl: 'https://www.packyapi.ai',
      userId: '10086',
      systemAccessToken: 'sys-secret-token-xyz9876',
    });
    assert.ok(store.getAllSecretValues().includes('sys-secret-token-xyz9876'));
    const backup = store.exportSafeConfig('0.2.0');
    assert.equal(JSON.stringify(backup).includes('sys-secret-token-xyz9876'), false);

    // Dual endpoint failover inside ModelRouter on transient network error
    await store.updateRouting({
      plan: [{ id: 's1', providerId: prov.id, model: 'gpt-6.3-astra', label: 'Packy Codex', enabled: true, runner: 'auto' }],
      implement: [],
    });
    const seenUrls = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return id === 'codex' ? { executable: '/bin/codex' } : null; } },
      agyQuotaCache: { async getQuota() { return null; } },
      customRunners: {
        codex: async ({ baseUrl }) => {
          seenUrls.push(baseUrl);
          if (baseUrl.includes('cf.api.fan')) {
            return { ok: false, output: '', error: 'ETIMEDOUT connecting to cf.api.fan', stderr: 'ETIMEDOUT', stdout: '', timedOut: true, durationMs: 50 };
          }
          return { ok: true, output: 'Recovered via SLB endpoint', durationMs: 30 };
        },
      },
    });
    const res = await router.execute({ stage: 'plan', prompt: 'Check endpoint failover' });
    assert.equal(res.ok, true);
    assert.deepEqual(seenUrls, ['https://cf.api.fan', 'https://slb-v1.api.fan']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-9 & P2-10: DeepSeek 2x peak-pricing Asia/Shanghai window evaluation and OpenCode setCacheKey option', () => {
  // 2026-12-16 is Wednesday; 02:30 UTC = 10:30 Asia/Shanghai (inside 09:00-12:00 peak)
  const wedMorning = evaluatePackyPeakPricing({
    tokenGroup: 'deepseek-officially',
    model: 'deepseek-v4-pro',
    now: Date.parse('2026-12-16T02:30:00Z'),
  });
  assert.equal(wedMorning.active, true);
  assert.equal(wedMorning.factor, 2);

  // 07:30 UTC = 15:30 Asia/Shanghai (inside 14:00-18:00 peak)
  const wedAfternoon = evaluatePackyPeakPricing({
    tokenGroup: 'deepseek-sale',
    model: 'deepseek-v4-flash',
    now: Date.parse('2026-12-16T07:30:00Z'),
  });
  assert.equal(wedAfternoon.active, true);

  // 04:30 UTC = 12:30 Asia/Shanghai (lunch break, NOT peak)
  const wedLunch = evaluatePackyPeakPricing({
    tokenGroup: 'deepseek-officially',
    model: 'deepseek-v4-pro',
    now: Date.parse('2026-12-16T04:30:00Z'),
  });
  assert.equal(wedLunch.active, false);

  // 2026-12-20 is Sunday; 02:30 UTC = 10:30 Asia/Shanghai (weekend, NOT peak)
  const sundayMorning = evaluatePackyPeakPricing({
    tokenGroup: 'deepseek-officially',
    model: 'deepseek-v4-pro',
    now: Date.parse('2026-12-20T02:30:00Z'),
  });
  assert.equal(sundayMorning.active, false);

  // OpenCode prompt cache option
  assert.deepEqual(buildPackyOpencodeProviderOptions(), { setCacheKey: true });
});
