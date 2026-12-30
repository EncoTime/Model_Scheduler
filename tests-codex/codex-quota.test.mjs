import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  CodexQuotaCache,
  parseCodexRateLimitsPayload,
} from '#codex/codex-quota.mjs';
import { ModelSchedulerCodexService } from '#codex/host/service.mjs';
import { createCodexExtensions } from '#codex/ui/codex-extensions.js';

test('parseCodexRateLimitsPayload handles signed-out, ChatGPT, API key, unsupported, and errors', () => {
  const nowMs = Date.parse('2026-12-30T07:00:00.000Z');

  const signedOut = parseCodexRateLimitsPayload({
    accountResp: { account: null, requiresOpenaiAuth: true },
    rateLimitsError: { code: -32600, message: 'codex account authentication required to read rate limits' },
    fetchedAtMs: nowMs,
  });
  assert.equal(signedOut.ok, false);
  assert.equal(signedOut.signedIn, false);
  assert.equal(signedOut.errorCode, 'not_signed_in');

  const apiKeyMode = parseCodexRateLimitsPayload({
    accountResp: { account: { type: 'apiKey' }, requiresOpenaiAuth: true },
    fetchedAtMs: nowMs,
  });
  assert.equal(apiKeyMode.ok, true);
  assert.equal(apiKeyMode.signedIn, true);
  assert.equal(apiKeyMode.authMode, 'api_key');
  assert.deepEqual(apiKeyMode.buckets, []);

  const chatgpt = parseCodexRateLimitsPayload({
    accountResp: {
      account: { type: 'chatgpt', email: 'demo@example.com', planType: 'plus' },
      requiresOpenaiAuth: true,
    },
    rateLimitsResp: {
      ordinaryUsageAllowed: true,
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          limitName: null,
          planType: 'plus',
          primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 1798620000 },
          secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1799000000 },
          credits: { hasCredits: true, unlimited: false, balance: '12.50' },
        },
      },
    },
    fetchedAtMs: nowMs,
  });
  assert.equal(chatgpt.ok, true);
  assert.equal(chatgpt.signedIn, true);
  assert.equal(chatgpt.authMode, 'chatgpt');
  assert.equal(chatgpt.planType, 'plus');
  assert.equal(chatgpt.buckets.length, 1);
  assert.equal(chatgpt.buckets[0].limitName, 'Codex');
  assert.equal(chatgpt.buckets[0].windows[0].window, '5h');
  assert.equal(chatgpt.buckets[0].windows[0].remainingPercent, 72);
  assert.equal(chatgpt.buckets[0].windows[1].window, 'weekly');
  assert.equal(chatgpt.buckets[0].windows[1].remainingPercent, 40);
  assert.deepEqual(chatgpt.credits, { hasCredits: true, unlimited: false, balance: '12.50' });
  assert.equal(JSON.stringify(chatgpt).includes('demo@example.com'), false);

  const unsupported = parseCodexRateLimitsPayload({
    accountError: { code: -32601, message: 'Method not found' },
    rateLimitsError: { code: -32601, message: 'Method not found' },
    fetchedAtMs: nowMs,
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.errorCode, 'unsupported');

  const transientErr = parseCodexRateLimitsPayload({
    accountResp: { account: { type: 'chatgpt', email: 'demo@example.com', planType: 'pro' } },
    rateLimitsError: { code: -32000, message: 'Upstream timeout' },
    fetchedAtMs: nowMs,
  });
  assert.equal(transientErr.ok, false);
  assert.equal(transientErr.signedIn, true);
  assert.equal(transientErr.errorCode, 'query_failed');
});

test('CodexQuotaCache honors TTL, burst guard, preserves on transient error, and clears on logout', async () => {
  let seq = 0;
  const cache = new CodexQuotaCache(async () => {
    seq++;
    if (seq === 1) {
      return {
        ok: true,
        signedIn: true,
        authMode: 'chatgpt',
        planType: 'plus',
        buckets: [{ limitId: 'codex', limitName: 'Codex', windows: [{ window: '5h', remainingPercent: 80 }], credits: null }],
        credits: null,
      };
    }
    if (seq === 2) {
      return { ok: false, signedIn: true, authMode: 'chatgpt', errorCode: 'query_failed', error: 'temporary outage' };
    }
    return { ok: false, signedIn: false, authMode: 'none', errorCode: 'not_signed_in', error: 'Not signed in to OpenAI Codex.' };
  });

  const first = await cache.getQuota({ ttlSec: 120, forceRefresh: true });
  assert.equal(first.ok, true);
  assert.equal(seq, 1);

  // Within burst guard -> returns cached without re-fetching
  const burst = await cache.getQuota({ ttlSec: 120, forceRefresh: true });
  assert.equal(burst, first);
  assert.equal(seq, 1);

  // Simulate age beyond burst guard -> transient failure keeps last-known-good snapshot
  cache.snapshot.fetchedAtMs = Date.now() - 20_000;
  const afterTransient = await cache.getQuota({ ttlSec: 120, forceRefresh: true });
  assert.equal(seq, 2);
  assert.equal(afterTransient.ok, true);
  assert.equal(afterTransient.lastError, 'temporary outage');

  // Logout (not_signed_in) immediately clears stale signed-in snapshot
  cache.snapshot.fetchedAtMs = Date.now() - 20_000;
  const afterLogout = await cache.getQuota({ ttlSec: 120, forceRefresh: true });
  assert.equal(seq, 3);
  assert.equal(afterLogout.ok, false);
  assert.equal(afterLogout.errorCode, 'not_signed_in');
  assert.deepEqual(afterLogout.buckets, []);
});

test('ModelSchedulerCodexService exposes codexQuota via app_refresh_codex_quota RPC', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-codex-quota-'));
  const service = new ModelSchedulerCodexService({ dataDir });
  try {
    await service.init();
    service.codexQuotaCache = new CodexQuotaCache(async () => ({
      ok: true,
      signedIn: true,
      authMode: 'chatgpt',
      planType: 'pro',
      buckets: [
        {
          limitId: 'codex',
          limitName: 'Codex',
          windows: [{ window: '5h', remainingPercent: 95, resetsAt: null }],
          credits: null,
        },
      ],
      credits: null,
    }));

    const refreshed = await service.dispatchRpc('app_refresh_codex_quota', { forceRefresh: true });
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.fetchedFresh, true);
    assert.equal(refreshed.codexQuota.ok, true);
    assert.equal(refreshed.codexQuota.planType, 'pro');

    const state = await service.dispatchRpc('app_get_state', {});
    assert.equal(state.codexQuota.planType, 'pro');
    assert.equal(state.codexQuota.buckets[0].windows[0].remainingPercent, 95);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('Codex extensions hide Row-1 quota card when signed out/missing and render when signed in', () => {
  const mkExt = (codexQuota) =>
    createCodexExtensions({
      uiState: {
        data: { codexQuota, config: { failover: { agyReservePercent: 5 } }, clis: { codex: { installed: true } } },
        codexQuotaLoading: false,
        lang: 'zh',
      },
      tr: (k) => k,
      esc: (s) => String(s ?? ''),
      idAttrs: (id) => `id="${id}"`,
      formatQueryTime: () => '15:20:00',
      formatQuotaWindowI18n: (_lang, w) => w,
      formatResetCountdownI18n: () => '2h',
      renderRefreshButtonMarkup: ({ id }) => `<button id="${id}"></button>`,
      translateServerMessage: (_lang, m) => m || '',
    });

  assert.equal(mkExt(null).routing.renderTopCards(), '');
  assert.equal(mkExt({ ok: false, signedIn: false, errorCode: 'not_signed_in' }).routing.renderTopCards(), '');
  assert.equal(mkExt({ ok: false, signedIn: false, errorCode: 'cli_missing' }).routing.renderTopCards(), '');
  assert.equal(mkExt({ ok: false, signedIn: false, errorCode: 'unsupported' }).routing.renderTopCards(), '');

  const signedInHtml = mkExt({
    ok: true,
    signedIn: true,
    authMode: 'chatgpt',
    planType: 'plus',
    buckets: [
      {
        limitId: 'codex',
        limitName: 'Codex',
        windows: [{ window: '5h', remainingPercent: 85, resetsAt: '2026-12-30T12:00:00.000Z' }],
      },
    ],
    credits: { hasCredits: true, unlimited: false, balance: '10.00' },
    fetchedAt: '2026-12-30T07:20:00.000Z',
  }).routing.renderTopCards();
  assert.match(signedInHtml, /codex-quota-card/u);
  assert.match(signedInHtml, /Plus/u);
  assert.match(signedInHtml, /85%/u);
  assert.match(signedInHtml, /10\.00/u);

  const apiKeyHtml = mkExt({
    ok: true,
    signedIn: true,
    authMode: 'api_key',
    buckets: [],
    credits: null,
    fetchedAt: '2026-12-30T07:20:00.000Z',
  }).routing.renderTopCards();
  assert.match(apiKeyHtml, /codex-quota-card/u);
  assert.match(apiKeyHtml, /codexApiKeyModeBadge/u);
});
