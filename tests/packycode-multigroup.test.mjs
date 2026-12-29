import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import test from 'node:test';

import { queryPackyTokenUsage } from '#core/balance.mjs';
import { buildUnifiedPackyGroupModelsUpdate, syncPackyConsoleGroups } from '#core/key-sync.mjs';
import {
  extractPackyCatalogSummary,
  fetchPackyConsoleTokens,
  firstNonEmptyPackyGroups,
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

test('packy-group-picker supports outside-click dismiss, viewport auto-flip, and aria-disabled guard', () => {
  const controllerSrc = fs.readFileSync('packages/ui/src/controller.js', 'utf8');
  const keysSrc = fs.readFileSync('packages/ui/src/tabs/keys.js', 'utf8');
  const cssSrc = fs.readFileSync('packages/ui/src/styles/base.css', 'utf8');

  // 1. Extract the actual addDocListener("pointerdown", ...) callback from controller.js
  const marker = 'addDocListener("pointerdown",';
  const startIdx = controllerSrc.indexOf(marker);
  assert.ok(startIdx >= 0, 'Expected addDocListener("pointerdown", ...) in controller.js');
  const fnStart = controllerSrc.indexOf('(', startIdx + marker.length);
  const bodyStart = controllerSrc.indexOf('{', fnStart);
  let depth = 0;
  let endIdx = -1;
  for (let i = bodyStart; i < controllerSrc.length; i++) {
    if (controllerSrc[i] === '{') depth++;
    else if (controllerSrc[i] === '}' && --depth === 0) {
      endIdx = i;
      break;
    }
  }
  assert.ok(endIdx > bodyStart, 'Failed to slice pointerdown handler body');
  const handlerSrc = controllerSrc.slice(fnStart, endIdx + 1);

  const pickerA = { open: true };
  const pickerB = { open: true };
  const comboMenu = { hidden: false, closest: () => null };
  const onPointerDown = vm.runInNewContext(`(${handlerSrc})`, {
    disposed: false,
    qsa: (sel) => {
      if (sel === '.packy-group-picker[open]') return [pickerA, pickerB].filter((p) => p.open);
      if (sel === '.model-combo-menu:not([hidden])') return comboMenu.hidden ? [] : [comboMenu];
      return [];
    },
  });

  // Clicking inside pickerA keeps pickerA open while closing sibling pickerB and open combo menus
  onPointerDown({
    target: {
      closest: (sel) => (sel === '.packy-group-picker' ? pickerA : null),
    },
  });
  assert.equal(pickerA.open, true);
  assert.equal(pickerB.open, false);
  assert.equal(comboMenu.hidden, true);

  // Clicking blank area outside any picker closes pickerA
  onPointerDown({
    target: {
      closest: () => null,
    },
  });
  assert.equal(pickerA.open, false);

  // 2. Verify keys.js guards aria-disabled summaries and flips/clamps viewport overflow
  assert.match(keysSrc, /ev\.currentTarget\?\.getAttribute\('aria-disabled'\) === 'true'/u);
  assert.match(keysSrc, /ev\.preventDefault\(\)/u);
  assert.match(keysSrc, /menu\.classList\.add\('open-up'\)/u);
  assert.match(keysSrc, /menu\.classList\.add\('align-left'\)/u);
  assert.match(keysSrc, /menu\?\.classList\.remove\('open-up', 'align-left'\)/u);

  // 3. Verify CSS rules exist with zero color literals
  assert.match(cssSrc, /\.ms-root \.packy-group-picker-btn\[aria-disabled="true"\]\s*\{/u);
  assert.match(cssSrc, /\.ms-root \.packy-group-picker-menu\.open-up\s*\{[^}]*top:\s*auto;[^}]*bottom:\s*calc\(100%\s*\+\s*4px\);/su);
  assert.match(cssSrc, /\.ms-root \.packy-group-picker-menu\.align-left\s*\{[^}]*left:\s*0;[^}]*right:\s*auto;/su);
});

test('PackyAPI real /api/token/ schema: key_prefix + key_hint, JSON-encoded groups string, and empty groups fallback to group', async () => {
  // 1. JSON array string parsing & non-short-circuiting fallback
  assert.deepEqual(
    normalizePackyGroupList('["deepseek-officially","zai-officially","minimax-officially","codex"]'),
    ['deepseek-officially', 'zai-officially', 'minimax-officially', 'codex'],
  );
  assert.deepEqual(
    firstNonEmptyPackyGroups('', [], 'deepseek-officially'),
    ['deepseek-officially'],
  );

  // 2. Real PackyAPI /api/token/ item shapes (no `key` field; uses `key_prefix` + 8-char `key_hint`)
  const tokRes = await fetchPackyConsoleTokens({
    consoleUrl: 'https://www.packyapi.ai',
    systemAccessToken: 'sys-tok-real-schema',
    userId: '1',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          success: true,
          message: '',
          data: {
            page: 1,
            page_size: 20,
            total: 2,
            items: [
              {
                id: 573390,
                name: 'MultiToken',
                key_prefix: 'sk',
                key_hint: 'Ab12jgPy',
                status: 1,
                group: '',
                group_mode: 'multi',
                groups: '["deepseek-officially","zai-officially","minimax-officially","codex"]',
                unlimited_quota: true,
              },
              {
                id: 458412,
                name: 'SingleToken',
                key_prefix: 'sk',
                key_hint: 'Zz99Ww11',
                status: 1,
                group: 'deepseek-officially',
                group_mode: 'single',
                groups: '',
                unlimited_quota: true,
              },
            ],
          },
        }),
        { status: 200 },
      ),
  });
  assert.equal(tokRes.ok, true);

  const mMulti = matchPackyKeyInConsoleTokens('sk-Ab12xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxjgPy', tokRes.tokens);
  assert.equal(mMulti.matched, true);
  assert.deepEqual(mMulti.groups, [
    'deepseek-officially',
    'zai-officially',
    'minimax-officially',
    'codex',
  ]);
  assert.equal(mMulti.tokenName, 'MultiToken');

  const mSingle = matchPackyKeyInConsoleTokens('sk-Zz99yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyWw11', tokRes.tokens);
  assert.equal(mSingle.matched, true);
  assert.deepEqual(mSingle.groups, ['deepseek-officially']);

  const mMiss = matchPackyKeyInConsoleTokens('sk-NoMatch000000000000000000000000000000000000xxxx', tokRes.tokens);
  assert.equal(mMiss.matched, false);

  // Prefix mismatch must be rejected
  const mWrongPrefix = matchPackyKeyInConsoleTokens('pk-Ab12xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxjgPy', tokRes.tokens);
  assert.equal(mWrongPrefix.matched, false);

  // 3. queryPackyTokenUsage fallback when groups is "" or [] and group holds the value
  const uResEmptyStr = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-packy-usage-fallback',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          code: true,
          data: {
            unlimited_quota: true,
            total_available: 0,
            total_granted: 500_000,
            total_used: 0,
            groups: '',
            group: 'codex',
          },
        }),
        { status: 200 },
      ),
  });
  assert.equal(uResEmptyStr.ok, true);
  assert.deepEqual(uResEmptyStr.directGroups, ['codex']);

  const uResEmptyArr = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-packy-usage-fallback-arr',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          code: true,
          data: {
            unlimited_quota: true,
            total_available: 0,
            total_granted: 500_000,
            total_used: 0,
            groups: [],
            group: 'deepseek-officially',
          },
        }),
        { status: 200 },
      ),
  });
  assert.equal(uResEmptyArr.ok, true);
  assert.deepEqual(uResEmptyArr.directGroups, ['deepseek-officially']);

  // 4. syncPackyConsoleGroups refreshes console-sourced keys when refreshConsoleSourced=true, preserves manual keys
  const dir = await mkdtemp(join(tmpdir(), 'ms-packy-sync-real-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({ templateId: 'packycode', name: 'PackyCode' });
    await store.setBalanceCredentials(prov.id, {
      consoleUrl: 'https://www.packyapi.ai',
      userId: '1',
      systemAccessToken: 'sys-tok-real-sync',
    });
    const { added: kConsole } = await store.addKey(prov.id, {
      label: 'ConsoleKey',
      secret: 'sk-Ab12xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxjgPy',
      tokenGroups: ['deepseek-officially'],
      groupSource: 'console',
    });
    const { added: kManual } = await store.addKey(prov.id, {
      label: 'ManualKey',
      secret: 'sk-Zz99yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyWw11',
      tokenGroups: ['codex'],
      groupSource: 'manual',
    });
    const syncRes = await syncPackyConsoleGroups({
      store,
      providerId: prov.id,
      refreshConsoleSourced: true,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              page: 1,
              page_size: 20,
              total: 2,
              items: [
                {
                  id: 573390,
                  name: 'MultiToken',
                  key_prefix: 'sk',
                  key_hint: 'Ab12jgPy',
                  status: 1,
                  group: '',
                  group_mode: 'multi',
                  groups: '["deepseek-officially","zai-officially","minimax-officially","codex"]',
                },
                {
                  id: 458412,
                  name: 'SingleToken',
                  key_prefix: 'sk',
                  key_hint: 'Zz99Ww11',
                  status: 1,
                  group: 'deepseek-officially',
                  group_mode: 'single',
                  groups: '',
                },
              ],
            },
          }),
          { status: 200 },
        ),
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.matchedCount, 1);
    assert.equal(syncRes.matchedTotal, 1);
    const pubKeys = store.getPublicKeys(prov.id);
    const updatedConsole = pubKeys.find((k) => k.id === kConsole.id);
    const preservedManual = pubKeys.find((k) => k.id === kManual.id);
    assert.deepEqual(updatedConsole.tokenGroups, [
      'deepseek-officially',
      'zai-officially',
      'minimax-officially',
      'codex',
    ]);
    assert.equal(updatedConsole.groupSource, 'console');
    assert.deepEqual(preservedManual.tokenGroups, ['codex']);
    assert.equal(preservedManual.groupSource, 'manual');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
