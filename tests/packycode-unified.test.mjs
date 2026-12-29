import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProviderBalanceCache, queryPackyTokenUsage } from '#core/balance.mjs';
import { syncAfterKeysAdded, syncPackyConsoleGroups } from '#core/key-sync.mjs';
import {
  clearPackyPricingCache,
  fetchPackyConsoleTokens,
  getPackyGroupCompliance,
  inferPackyKeyGroupFromHints,
  isUnifiedPackyProvider,
  matchesMaskedPackyKey,
  matchPackyKeyInConsoleTokens,
  resolvePackyGroupWireApi,
} from '#core/packycode.mjs';
import { findProviderTemplate, PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { resolveRuntimeRunner } from '#core/router.mjs';
import { countEligibleStageModels, resolveSlotCooldownModelKey } from '#core/store.mjs';
import { SchedulerStore } from '#agy/store.mjs';
import { buildDirectModelCatalog, createModelSchedulerLlmAdapter } from '#dsh/host/llm-adapter.mjs';

test('PROVIDER_TEMPLATES exposes single unified PackyCode while legacy aliases still resolve', () => {
  const packyEntries = PROVIDER_TEMPLATES.filter((t) => t.id.startsWith('packycode'));
  assert.equal(packyEntries.length, 1);
  assert.equal(packyEntries[0].id, 'packycode');
  assert.equal(packyEntries[0].unifiedGroups, true);
  assert.ok(findProviderTemplate('packycode-codex'));
  assert.ok(findProviderTemplate('packycode-claude'));
  assert.ok(findProviderTemplate('packycode-gemini'));
});

test('matchesMaskedPackyKey handles New-API stripped sk- prefix and short keys', () => {
  const fullKey = 'sk-abcd1234567890wxyz';
  assert.equal(matchesMaskedPackyKey(fullKey, 'abcd**********wxyz'), true);
  assert.equal(matchesMaskedPackyKey(fullKey, 'sk-a**********wxyz'), true);
  assert.equal(matchesMaskedPackyKey(fullKey, 'abce**********wxyz'), false);
  assert.equal(matchesMaskedPackyKey('sk-123456', '12****56'), true);
  assert.equal(matchesMaskedPackyKey(fullKey, fullKey), true);
  assert.equal(matchesMaskedPackyKey('', 'abcd**********wxyz'), false);
});

test('matchPackyKeyInConsoleTokens applies deterministic tie-breakers on colliding masks', () => {
  const key = 'sk-aaaa11112222bbbb';
  const tokens = [
    { id: 1, name: 'Codex Old', maskedKey: 'aaaa**********bbbb', group: 'codex', status: 2, unlimitedQuota: false, usedQuota: 100 },
    { id: 2, name: 'CC Sale Key', maskedKey: 'aaaa**********bbbb', group: 'cc-sale', status: 1, unlimitedQuota: true, usedQuota: 500_000 },
    { id: 3, name: 'Codex Active', maskedKey: 'aaaa**********bbbb', group: 'codex', status: 1, unlimitedQuota: false, usedQuota: 2_500_000 },
  ];
  const byName = matchPackyKeyInConsoleTokens(key, tokens, { tokenName: 'CC Sale Key' });
  assert.equal(byName.matched, true);
  assert.equal(byName.group, 'cc-sale');

  const byUsage = matchPackyKeyInConsoleTokens(key, tokens, { unlimited: false, used: 5 });
  assert.equal(byUsage.matched, true);
  assert.equal(byUsage.group, 'codex');
  assert.equal(byUsage.tokenName, 'Codex Active');
});

test('inferPackyKeyGroupFromHints matches longest group name first and supports model_limits', () => {
  const pricingPayload = {
    usable_group: {
      cc: 'cc',
      'cc-sale': 'cc-sale',
      codex: 'codex',
      'codex-sale': 'codex-sale',
      'gemini-slb': 'gemini-slb',
    },
    data: [
      { model_name: 'unique-gem-model', enable_groups: ['gemini-slb'] },
    ],
  };
  assert.deepEqual(
    inferPackyKeyGroupFromHints({ tokenName: 'My codex-sale token', pricingPayload }),
    { group: 'codex-sale', source: 'inferred', reason: 'name' },
  );
  assert.deepEqual(
    inferPackyKeyGroupFromHints({ tokenName: 'Claude Code Daily', pricingPayload }),
    { group: 'cc', source: 'inferred', reason: 'name' },
  );
  assert.deepEqual(
    inferPackyKeyGroupFromHints({ tokenName: 'Special', modelLimits: ['unique-gem-model'], modelLimitsEnabled: true, pricingPayload }),
    { group: 'gemini-slb', source: 'inferred', reason: 'model_limits' },
  );
  assert.deepEqual(
    inferPackyKeyGroupFromHints({ tokenName: 'Key 1', pricingPayload }),
    { group: '', source: '', reason: '' },
  );
});

test('unified PackyCode compliance blocks HTTP probes on ungrouped keys and enforces per-group routing', async () => {
  const prov = {
    id: 'packycode',
    name: 'PackyCode',
    templateId: 'packycode',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://cf.api.fan',
    baseUrl: '',
    wireApi: 'chat',
    tokenGroup: '',
    unifiedGroups: true,
  };
  assert.equal(isUnifiedPackyProvider(prov), true);
  assert.equal(getPackyGroupCompliance(prov).skipHttpProbe, true);
  assert.equal(getPackyGroupCompliance(prov, '', { tokenGroupOverride: 'auto', autoGroups: ['cc-sale', 'codex'] }).restricted, true);
  assert.equal(resolvePackyGroupWireApi('codex'), 'responses');
  assert.equal(resolvePackyGroupWireApi('cc-sale'), 'anthropic');
  assert.equal(resolvePackyGroupWireApi('gemini-slb'), 'gemini');
  assert.equal(resolvePackyGroupWireApi('deepseek-sale'), 'chat');

  const noCli = { async resolveExecutable() { return null; } };
  const codexOnly = { async resolveExecutable(id) { return id === 'codex' ? { executable: '/bin/codex' } : null; } };

  const ungrouped = await resolveRuntimeRunner({ provider: prov, slot: { runner: 'auto', model: 'gpt-5.4' }, stage: 'plan', cliManager: codexOnly, hasApiKey: true });
  assert.equal(ungrouped.ok, false);

  const codexBlocked = await resolveRuntimeRunner({ provider: prov, slot: { runner: 'http', tokenGroup: 'codex', model: 'gpt-5.4' }, stage: 'plan', cliManager: codexOnly, hasApiKey: true });
  assert.equal(codexBlocked.ok, false);

  const codexOk = await resolveRuntimeRunner({ provider: prov, slot: { runner: 'auto', tokenGroup: 'codex', model: 'gpt-5.4' }, stage: 'plan', cliManager: codexOnly, hasApiKey: true });
  assert.equal(codexOk.ok, true);
  assert.equal(codexOk.runnerId, 'codex');

  const geminiPlan = await resolveRuntimeRunner({ provider: prov, slot: { runner: 'auto', tokenGroup: 'gemini-slb', model: 'gemini-2.5-pro' }, stage: 'plan', cliManager: noCli, hasApiKey: true });
  assert.equal(geminiPlan.ok, true);
  assert.equal(geminiPlan.runnerId, 'http');

  const ccSalePlan = await resolveRuntimeRunner({ provider: prov, slot: { runner: 'auto', tokenGroup: 'cc-sale', model: 'claude-sonnet-4-6' }, stage: 'plan', cliManager: noCli, hasApiKey: true });
  assert.equal(ccSalePlan.ok, true);
  assert.equal(ccSalePlan.runnerId, 'http');
});

test('unified PackyCode isolates keys, cooldowns, round-robin cursors, and unconfirmed inferred keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-packy-uni-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({ templateId: 'packycode', name: 'PackyCode' });
    await store.updateProvider(prov.id, { rotationMode: 'round_robin' });

    const kCodex1 = await store.addKey(prov.id, { label: 'Codex 1', secret: 'sk-codex111111111111', tokenGroup: 'codex', groupSource: 'console' });
    const kCodex2 = await store.addKey(prov.id, { label: 'Codex 2', secret: 'sk-codex222222222222', tokenGroup: 'codex', groupSource: 'manual' });
    await store.addKey(prov.id, { label: 'CC Sale', secret: 'sk-ccsale11111111111', tokenGroup: 'cc-sale', groupSource: 'console' });
    await store.addKey(prov.id, { label: 'CC Inferred', secret: 'sk-ccinf111111111111', tokenGroup: 'cc', groupSource: 'inferred' });

    // Ungrouped query returns empty (safety lock)
    assert.deepEqual(store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false }), []);
    // Unconfirmed inferred key is NEVER dispatched
    assert.deepEqual(store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false, tokenGroup: 'cc' }), []);

    // Per-group round-robin rotates only codex keys
    const r1 = store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: true, tokenGroup: 'codex' });
    const r2 = store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: true, tokenGroup: 'codex' });
    assert.equal(r1.length, 2);
    assert.equal(r1[0].id, kCodex1.added.id);
    assert.equal(r2[0].id, kCodex2.added.id);

    // cc-sale pool stays isolated
    const ccSale = store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false, tokenGroup: 'cc-sale' });
    assert.equal(ccSale.length, 1);
    assert.equal(ccSale[0].tokenGroup, 'cc-sale');

    // Cooldown key includes tokenGroup so identical model names across groups do not collide
    assert.notEqual(
      resolveSlotCooldownModelKey({ model: 'claude-sonnet-4-6', tokenGroup: 'cc' }, prov),
      resolveSlotCooldownModelKey({ model: 'claude-sonnet-4-6', tokenGroup: 'cc-sale' }, prov),
    );

    // Race dedup keeps same model name distinct across groups
    assert.equal(
      countEligibleStageModels(
        [
          { providerId: prov.id, tokenGroup: 'cc', model: 'claude-sonnet-4-6', enabled: true, runner: 'auto' },
          { providerId: prov.id, tokenGroup: 'cc-sale', model: 'claude-sonnet-4-6', enabled: true, runner: 'auto' },
        ],
        store.config.providers,
        { mode: 'race' },
      ),
      2,
    );

    // Backup round-trip preserves groupModels and slot.tokenGroup without secrets
    await store.updateProvider(prov.id, {
      groupModels: {
        codex: { fetchedModels: ['gpt-5.4'], selectedModels: ['gpt-5.4'] },
        'cc-sale': { fetchedModels: ['claude-sonnet-4-6'], selectedModels: ['claude-sonnet-4-6'] },
      },
    });
    await store.updateRouting({
      plan: [{ id: 'p1', providerId: prov.id, tokenGroup: 'cc-sale', model: 'claude-sonnet-4-6', label: 'PackyCode', enabled: true, runner: 'auto' }],
    });
    const backup = store.exportSafeConfig('3.0.2');
    assert.equal(backup.config.routing.plan[0].tokenGroup, 'cc-sale');
    assert.deepEqual(backup.config.providers[prov.id].groupModels.codex.selectedModels, ['gpt-5.4']);

    const restored = new SchedulerStore(join(dir, 'restored'));
    await restored.init();
    await restored.importSafeConfig(backup, { currentPluginVersion: '3.0.2' });
    assert.equal(restored.config.routing.plan[0].tokenGroup, 'cc-sale');
    assert.deepEqual(restored.config.providers[prov.id].groupModels['cc-sale'].fetchedModels, ['claude-sonnet-4-6']);

    // DSH direct model catalog excludes restricted groups & ungrouped slots, emits group-qualified IDs
    const dshCatalog = buildDirectModelCatalog({
      providers: {
        [prov.id]: {
          ...prov,
          groupModels: {
            codex: { fetchedModels: ['gpt-5.4'], selectedModels: ['gpt-5.4'] },
            'cc-sale': { fetchedModels: ['claude-sonnet-4-6'], selectedModels: ['claude-sonnet-4-6'] },
          },
        },
      },
      routing: {
        direct: [
          { providerId: prov.id, tokenGroup: 'codex', model: 'gpt-5.4', enabled: true },
          { providerId: prov.id, tokenGroup: '', model: 'gpt-5.4', enabled: true },
          { providerId: prov.id, tokenGroup: 'cc-sale', model: 'claude-sonnet-4-6', enabled: true },
        ],
      },
    });
    assert.equal(dshCatalog.some((m) => m.id.includes('::codex/')), false);
    assert.equal(dshCatalog.some((m) => m.id === `${prov.id}/gpt-5.4`), false);
    assert.equal(dshCatalog.some((m) => m.id === `${prov.id}::cc-sale/claude-sonnet-4-6`), true);

    // DSH llm-adapter blocks restricted PackyCode direct stream
    const adapter = createModelSchedulerLlmAdapter(
      { store, reloadAndSync: async () => {} },
      () => null,
    );
    const chunks = [];
    for await (const c of adapter.stream({ model: `${prov.id}::codex/gpt-5.4`, messages: [] })) {
      chunks.push(c);
    }
    const finish = chunks.at(-1);
    assert.equal(finish?.reason?.kind, 'error');
    assert.match(finish?.reason?.failure?.message || '', /No enabled|forbids|All configured/iu);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('3-tier PackyCode auto-grouping & zero gateway HTTP probes during syncAfterKeysAdded / syncPackyConsoleGroups', async () => {
  clearPackyPricingCache();
  const dir = await mkdtemp(join(tmpdir(), 'ms-packy-tier-'));
  const seenUrls = [];
  const fakeFetch = async (url) => {
    seenUrls.push(String(url));
    if (String(url).includes('/api/pricing')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            usable_group: { codex: 'codex', 'cc-sale': 'cc-sale', 'gemini-slb': 'gemini-slb' },
            group_ratio: { codex: 0.5, 'cc-sale': 0.8, 'gemini-slb': 1 },
            data: [
              { model_name: 'gpt-5.4', enable_groups: ['codex'], supported_endpoint_types: ['openai-response'] },
              { model_name: 'claude-sonnet-4-6', enable_groups: ['cc-sale'], supported_endpoint_types: ['anthropic'] },
              { model_name: 'gemini-2.5-pro', enable_groups: ['gemini-slb'], supported_endpoint_types: ['gemini'] },
            ],
          }),
      };
    }
    if (String(url).includes('/api/usage/token/')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            code: true,
            data: {
              name: 'My Codex Token',
              total_granted: 10_000_000,
              total_used: 2_500_000,
              total_available: 7_500_000,
              unlimited_quota: false,
              expires_at: Math.floor((Date.now() + 3 * 24 * 3600 * 1000) / 1000),
              user_quota: { total_available: 25_000_000, total_used: 5_000_000 },
            },
          }),
      };
    }
    if (String(url).includes('/api/user/self')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            success: true,
            data: { quota: 25_000_000, used_quota: 5_000_000, quota_per_unit: 500_000 },
          }),
      };
    }
    if (String(url).includes('/api/token/')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            success: true,
            data: {
              total: 1,
              items: [
                {
                  id: 7,
                  name: 'Exact Console Token',
                  key: 'abcd**********wxyz',
                  group: 'cc-sale',
                  status: 1,
                  unlimited_quota: false,
                  used_quota: 2_500_000,
                },
              ],
            },
          }),
      };
    }
    throw new Error(`Unexpected URL probed: ${url}`);
  };

  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({ templateId: 'packycode', name: 'PackyCode' });
    const balCache = new ProviderBalanceCache();

    // Without console creds -> Tier 3 inferred from tokenName, auto-fills blank label, exposes userQuota
    const { added } = await store.addKey(prov.id, { label: '', secret: 'sk-abcd111122223333wxyz' });
    const sync1 = await syncAfterKeysAdded({
      store,
      providerId: prov.id,
      addedKeyIds: [added.id],
      providerBalanceCache: balCache,
      fetchImpl: fakeFetch,
      sleepImpl: async () => {},
    });
    assert.equal(sync1.packyGrouping.inferred, 1);
    assert.equal(sync1.accountBalanceRemaining, 50);
    const kAfter1 = store.getPublicKeys(prov.id)[0];
    assert.equal(kAfter1.tokenGroup, 'codex');
    assert.equal(kAfter1.groupSource, 'inferred');
    assert.equal(kAfter1.label, 'My Codex Token');
    assert.ok(kAfter1.expiresAt);

    // Ensure ZERO requests hit cf.api.fan or slb-v1.api.fan!
    assert.equal(seenUrls.some((u) => u.includes('api.fan')), false);

    // Now bind console credentials -> Tier 2 upgrades inferred key to exact 'console' group 'cc-sale'!
    await store.setBalanceCredentials(prov.id, {
      systemAccessToken: 'sys-token-123456',
      userId: '42',
      consoleUrl: 'https://www.packyapi.ai',
    });
    const consoleRes = await syncPackyConsoleGroups({
      store,
      providerId: prov.id,
      providerBalanceCache: balCache,
      fetchImpl: fakeFetch,
    });
    assert.equal(consoleRes.ok, true);
    assert.equal(consoleRes.matchedCount, 1);
    assert.deepEqual(consoleRes.groups, ['cc-sale']);
    const kAfter2 = store.getPublicKeys(prov.id)[0];
    assert.equal(kAfter2.tokenGroup, 'cc-sale');
    assert.equal(kAfter2.groupSource, 'console');
    assert.equal(seenUrls.some((u) => u.includes('api.fan')), false);

    // Direct queryPackyTokenUsage returns parsed metadata
    const usage = await queryPackyTokenUsage({ apiKey: 'sk-abcd111122223333wxyz', fetchImpl: fakeFetch });
    assert.equal(usage.tokenName, 'My Codex Token');
    assert.equal(usage.userQuota.remaining, 50);

    // Direct fetchPackyConsoleTokens returns normalized items
    const listRes = await fetchPackyConsoleTokens({ systemAccessToken: 'sys-token-123456', userId: '42', fetchImpl: fakeFetch });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.tokens[0].group, 'cc-sale');
  } finally {
    clearPackyPricingCache();
    await rm(dir, { recursive: true, force: true });
  }
});
