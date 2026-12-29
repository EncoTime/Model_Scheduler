import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import test from 'node:test';

import { queryPackyTokenUsage } from '#core/balance.mjs';
import { buildUnifiedPackyGroupModelsUpdate } from '#core/key-sync.mjs';
import {
  extractPackyCatalogSummary,
  fetchPackyConsoleTokens,
  getPackyGroupCompliance,
  matchPackyKeyInConsoleTokens,
  normalizePackyGroupList,
} from '#core/packycode.mjs';
import { SchedulerStore } from '#agy/store.mjs';

const PRICING_PAYLOAD = {
  usable_group: {
    'deepseek-officially': 'DeepSeek Official',
    'zai-officially': 'ZAI Official',
    'minimax-officially': 'MiniMax Official',
    codex: 'Codex CLI only',
    cc: 'Claude Code CLI only',
    'aws-q': 'AWS Claude',
  },
  group_ratio: {
    'deepseek-officially': 1,
    'zai-officially': 1,
    'minimax-officially': 0.5,
    codex: 0.5,
    cc: 2.5,
    'aws-q': 0.5,
  },
  data: [
    {
      model_name: 'deepseek-chat',
      enable_groups: ['deepseek-officially'],
      supported_endpoint_types: ['openai'],
    },
    {
      model_name: 'glm-4.6',
      enable_groups: ['zai-officially'],
      supported_endpoint_types: ['openai'],
    },
    {
      model_name: 'minimax-m2',
      enable_groups: ['minimax-officially'],
      supported_endpoint_types: ['openai'],
    },
    {
      model_name: 'gpt-5.3-codex',
      enable_groups: ['codex'],
      supported_endpoint_types: ['openai-response'],
    },
    {
      model_name: 'claude-sonnet-4-6',
      enable_groups: ['cc', 'aws-q'],
      supported_endpoint_types: ['anthropic'],
    },
  ],
};

function loadUiBadgeHarness({ providers, keys, clis = {}, packyCatalog = null, withDshExtensions = false }) {
  const src = fs.readFileSync('packages/ui/src/controller.js', 'utf8');
  const sliceFn = (n) => {
    const s = src.indexOf(`function ${n}(`);
    let d = 0;
    let i = src.indexOf('{', s);
    for (; i < src.length; i++) {
      if (src[i] === '{') d++;
      else if (src[i] === '}' && --d === 0) return src.slice(s, i + 1);
    }
    throw new Error(`Missing function ${n}`);
  };
  const legacyConstMatch = src.match(/const LEGACY_PACKY_FIXED_TEMPLATE_IDS_UI = [^;]+;/u);
  const code =
    (legacyConstMatch ? `${legacyConstMatch[0]}\n` : '') +
    [
      'isPackyProviderUi',
      'isUnifiedPackyProviderUi',
      'getPackyGroupUi',
      'isPackyGroupRestrictedUi',
      'isPackyRestrictedGroupUi',
      'getPackyGroupRequiredCliUi',
      'getPackyGroupRecommendedWireUi',
      'getPackyRequiredCliUi',
      'resolveSubscriptionCliUi',
      'getPreferredCliCandidatesUi',
      'isKeyUsableUi',
      'getSlotStatusBadge',
    ]
      .map(sliceFn)
      .join('\n') +
    '\ngetSlotStatusBadge;';

  let extensions;
  if (withDshExtensions) {
    const extSrc = fs.readFileSync('adapters/dsh/src/client/dsh-extensions.js', 'utf8');
    const s = extSrc.indexOf('getCustomSlotStatusBadge(');
    let d = 0;
    let i = extSrc.indexOf('{', s);
    let methodSrc = '';
    for (; i < extSrc.length; i++) {
      if (extSrc[i] === '{') d++;
      else if (extSrc[i] === '}' && --d === 0) {
        methodSrc = extSrc.slice(s, i + 1);
        break;
      }
    }
    extensions = vm.runInNewContext(`({ ${methodSrc} })`, {});
  }

  return vm.runInNewContext(code, {
    URL,
    extensions,
    tr: (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k),
    esc: (s) => String(s ?? ''),
    cliDisplayName: (x) => x,
    getValidPackyGroups: () => packyCatalog?.groups || [],
    uiState: {
      packyCatalog,
      data: {
        config: { providers },
        cooldowns: {},
        keys,
        clis,
      },
    },
  });
}

test('queryPackyTokenUsage allows negative sentinel values when unlimited_quota is true and rejects NaN/Infinity or non-unlimited negatives', async () => {
  const okUnlim = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-packy-unlimited',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          code: true,
          data: {
            name: 'AntiGravity-MAGiS',
            unlimited_quota: true,
            total_available: -1,
            total_granted: -1,
            total_used: 500_000,
            group: 'deepseek-officially,zai-officially,minimax-officially,codex',
          },
        }),
        { status: 200 },
      ),
  });
  assert.equal(okUnlim.ok, true);
  assert.equal(okUnlim.unlimited, true);
  assert.equal(okUnlim.remaining, null);
  assert.equal(okUnlim.used, 1);
  assert.deepEqual(okUnlim.directGroups, [
    'deepseek-officially',
    'zai-officially',
    'minimax-officially',
    'codex',
  ]);
  assert.equal(okUnlim.directGroup, 'deepseek-officially');

  const badNaN = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-packy-bad',
    fetchImpl: async () =>
      new Response('{"code":true,"data":{"unlimited_quota":true,"total_available":1e309,"total_used":0}}', {
        status: 200,
      }),
  });
  assert.equal(badNaN.ok, false);

  const badLimitedNeg = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-packy-neg',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ data: { unlimited_quota: false, total_available: -100, total_granted: 1000, total_used: 0 } }),
        { status: 200 },
      ),
  });
  assert.equal(badLimitedNeg.ok, false);
});

test('normalizePackyGroupList and fetchPackyConsoleTokens parse comma-separated, array, and auto_groups formats', async () => {
  assert.deepEqual(
    normalizePackyGroupList('deepseek-officially, zai-officially, deepseek-officially, auto, codex'),
    ['deepseek-officially', 'zai-officially', 'codex'],
  );
  assert.deepEqual(normalizePackyGroupList(['auto']), ['auto']);

  const tokRes = await fetchPackyConsoleTokens({
    consoleUrl: 'https://www.packyapi.ai',
    systemAccessToken: 'sys-tok-test',
    userId: '1',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            total: 3,
            items: [
              { id: 1, name: 'Multi', key: 'abcd****TeDw', group: 'deepseek-officially,zai-officially,minimax-officially,codex', status: 1 },
              { id: 2, name: 'Arr', key: 'efgh****Wxyz', groups: ['codex', 'cc'], status: 1 },
              { id: 3, name: 'AutoResolved', key: 'ijkl****1234', group: 'auto', auto_groups: ['codex', 'cc'], status: 1 },
            ],
          },
        }),
        { status: 200 },
      ),
  });
  assert.equal(tokRes.ok, true);
  assert.deepEqual(matchPackyKeyInConsoleTokens('sk-abcd0000TeDw', tokRes.tokens).groups, [
    'deepseek-officially',
    'zai-officially',
    'minimax-officially',
    'codex',
  ]);
  assert.deepEqual(matchPackyKeyInConsoleTokens('sk-efgh0000Wxyz', tokRes.tokens).groups, ['codex', 'cc']);
  assert.deepEqual(matchPackyKeyInConsoleTokens('sk-ijkl00001234', tokRes.tokens).groups, ['codex', 'cc']);
});

test('store and buildUnifiedPackyGroupModelsUpdate support single key bound to multiple PackyCode groups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-packy-multi-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({ templateId: 'packycode', name: 'PackyCode' });
    const groups = ['deepseek-officially', 'zai-officially', 'minimax-officially', 'codex'];
    const { added } = await store.addKey(prov.id, {
      label: 'AntiGravity-MAGiS',
      secret: 'sk-packymulti1234567890',
      tokenGroups: groups,
      groupSource: 'manual',
    });
    assert.deepEqual(added.tokenGroups, groups);
    assert.equal(added.tokenGroup, 'deepseek-officially');
    assert.equal(added.groupSource, 'manual');

    for (const g of groups) {
      const picked = store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false, tokenGroup: g });
      assert.equal(picked.length, 1, `Expected key selected for group ${g}`);
    }
    assert.equal(store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false, tokenGroup: 'cc' }).length, 0);

    const summary = extractPackyCatalogSummary(PRICING_PAYLOAD);
    const gmUpdate = buildUnifiedPackyGroupModelsUpdate({
      provider: prov,
      keyEntries: store.getPublicKeys(prov.id),
      summary,
    });
    assert.deepEqual(Object.keys(gmUpdate.groupModels).sort(), [...groups].sort());

    await store.updateKeyMeta(prov.id, added.id, { tokenGroups: ['codex', 'cc'], groupSource: 'manual' });
    assert.equal(store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false, tokenGroup: 'codex' }).length, 1);
    assert.equal(store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false, tokenGroup: 'cc' }).length, 1);
    assert.equal(
      store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false, tokenGroup: 'deepseek-officially' }).length,
      0,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('multi-group compliance guardrails isolate disjoint models, block overlapping restricted models, and always skip bare HTTP probes', () => {
  const pricingSummary = extractPackyCatalogSummary(PRICING_PAYLOAD);
  const prov = {
    id: 'packy-u',
    kind: 'payg',
    enabled: true,
    templateId: 'packycode',
    unifiedGroups: true,
    tokenGroup: '',
    baseUrl: 'https://cf.api.fan',
    wireApi: 'chat',
    defaultModel: 'deepseek-chat',
  };

  // [deepseek-officially, codex]: disjoint deepseek-chat allows direct HTTP but skips bare /v1/models probes
  const cDs = getPackyGroupCompliance(prov, prov.baseUrl, {
    tokenGroupOverride: 'deepseek-officially',
    keyTokenGroups: ['deepseek-officially', 'codex'],
    targetModel: 'deepseek-chat',
    pricingSummary,
  });
  assert.equal(cDs.restricted, false);
  assert.equal(cDs.allowDirectHttp, true);
  assert.equal(cDs.skipHttpProbe, true);

  // [deepseek-officially, codex]: codex slot requires codex CLI
  const cCodex = getPackyGroupCompliance(prov, prov.baseUrl, {
    tokenGroupOverride: 'codex',
    keyTokenGroups: ['deepseek-officially', 'codex'],
    targetModel: 'gpt-5.3-codex',
    pricingSummary,
  });
  assert.equal(cCodex.restricted, true);
  assert.equal(cCodex.requiredCli, 'codex');
  assert.equal(cCodex.allowDirectHttp, false);
  assert.equal(cCodex.skipHttpProbe, true);

  // [aws-q, cc]: claude-sonnet-4-6 overlaps with cc -> blocked on HTTP/direct, requires claude CLI
  const cOverlap = getPackyGroupCompliance(prov, prov.baseUrl, {
    tokenGroupOverride: 'aws-q',
    keyTokenGroups: ['aws-q', 'cc'],
    targetModel: 'claude-sonnet-4-6',
    pricingSummary,
  });
  assert.equal(cOverlap.restricted, true);
  assert.equal(cOverlap.requiredCli, 'claude');
  assert.equal(cOverlap.overlapRestrictedGroup, 'cc');
  assert.equal(cOverlap.allowDirectHttp, false);
  assert.equal(cOverlap.skipHttpProbe, true);

  // Verify UI workflow & DSH direct badges mirror these exact decisions
  const keys = {
    'packy-u': [
      { id: 'k1', enabled: true, status: 'healthy', tokenGroup: 'deepseek-officially', tokenGroups: ['deepseek-officially', 'codex'], groupSource: 'manual' },
      { id: 'k2', enabled: true, status: 'healthy', tokenGroup: 'aws-q', tokenGroups: ['aws-q', 'cc'], groupSource: 'manual' },
    ],
  };
  const wfBadge = loadUiBadgeHarness({
    providers: { 'packy-u': prov },
    keys,
    clis: { codex: { installed: true }, claude: { installed: false } },
    packyCatalog: pricingSummary,
  });
  assert.equal(
    wfBadge({ id: 's1', providerId: 'packy-u', tokenGroup: 'deepseek-officially', model: 'deepseek-chat', runner: 'http', enabled: true }, 'plan').state,
    'ok',
  );
  assert.equal(
    wfBadge({ id: 's2', providerId: 'packy-u', tokenGroup: 'codex', model: 'gpt-5.3-codex', runner: 'http', enabled: true }, 'plan').state,
    'err',
  );
  assert.equal(
    wfBadge({ id: 's3', providerId: 'packy-u', tokenGroup: 'codex', model: 'gpt-5.3-codex', runner: 'codex', enabled: true }, 'implement').state,
    'ok',
  );
  const bOverlapWf = wfBadge(
    { id: 's4', providerId: 'packy-u', tokenGroup: 'aws-q', model: 'claude-sonnet-4-6', runner: 'http', enabled: true },
    'plan',
  );
  assert.equal(bOverlapWf.state, 'err');
  assert.match(bOverlapWf.title, /packyOverlapCliNotice/u);

  const dshBadge = loadUiBadgeHarness({
    providers: { 'packy-u': prov },
    keys,
    clis: {},
    packyCatalog: pricingSummary,
    withDshExtensions: true,
  });
  assert.equal(
    dshBadge({ id: 's1', providerId: 'packy-u', tokenGroup: 'deepseek-officially', model: 'deepseek-chat', runner: 'auto', enabled: true }, 'direct').state,
    'ok',
  );
  assert.equal(
    dshBadge({ id: 's4', providerId: 'packy-u', tokenGroup: 'aws-q', model: 'claude-sonnet-4-6', runner: 'auto', enabled: true }, 'direct').state,
    'err',
  );
});
