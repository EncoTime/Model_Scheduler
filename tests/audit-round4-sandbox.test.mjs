import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

function loadUiBadgeHarness({ providers, keys, clis = {}, cooldowns = {}, withDshExtensions = false }) {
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
      'isRunnerOptionDisabledUi',
    ]
      .map(sliceFn)
      .join('\n') +
    '\n({ getSlotStatusBadge, isRunnerOptionDisabledUi });';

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
    assert.ok(methodSrc, 'Expected getCustomSlotStatusBadge in dsh-extensions.js');
    extensions = vm.runInNewContext(`({ ${methodSrc} })`, {});
  }

  return vm.runInNewContext(code, {
    URL,
    extensions,
    tr: (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k),
    esc: (s) => String(s ?? ''),
    cliDisplayName: (x) => x,
    getValidPackyGroups: () => [],
    uiState: {
      data: {
        config: { providers },
        cooldowns,
        keys,
        clis,
      },
    },
  });
}

test('R4-P1-1: DSH direct stage badge validates PAYG HTTP readiness, Packy restrictions, and OpenCode model', () => {
  const providers = {
    anthropic: {
      id: 'anthropic',
      kind: 'payg',
      enabled: true,
      wireApi: 'anthropic',
      defaultModel: 'claude-sonnet-4-5',
      baseUrl: 'https://api.anthropic.com',
    },
    packy: {
      id: 'packy',
      kind: 'payg',
      enabled: true,
      templateId: 'packycode',
      unifiedGroups: true,
      tokenGroup: '',
      baseUrl: 'https://cf.api.fan',
      wireApi: 'chat',
      defaultModel: 'claude-sonnet-4-5',
    },
    oc: {
      id: 'oc',
      kind: 'subscription',
      cli: 'opencode',
      enabled: true,
      defaultModel: '',
    },
    codexSub: {
      id: 'codexSub',
      kind: 'subscription',
      cli: 'codex',
      enabled: true,
      defaultModel: 'gpt-5',
    },
  };
  const keys = {
    anthropic: [{ id: 'k-a', enabled: true, status: 'healthy' }],
    packy: [
      { id: 'k-cc', enabled: true, status: 'healthy', tokenGroup: 'cc', groupSource: 'console' },
      { id: 'k-auto-empty', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: [] },
      { id: 'k-auto-ok', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: ['aws'] },
    ],
    oc: [{ id: 'k-oc', enabled: true, status: 'healthy' }],
  };
  const { getSlotStatusBadge } = loadUiBadgeHarness({
    providers,
    keys,
    clis: { claude: { installed: true }, codex: { installed: false }, opencode: { installed: false } },
    withDshExtensions: true,
  });

  // Healthy Anthropic PAYG slot in DSH direct does not require claude CLI
  const bAnthropic = getSlotStatusBadge(
    { id: 's1', providerId: 'anthropic', model: 'claude-sonnet-4-5', runner: 'claude', enabled: true },
    'direct',
  );
  assert.equal(bAnthropic.state, 'ok');
  assert.match(bAnthropic.title, /^readyWithKeys:/u);

  // Blocked PackyCode cc slot in DSH direct stays err even when claude CLI is installed
  const bCc = getSlotStatusBadge(
    { id: 's2', providerId: 'packy', tokenGroup: 'cc', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'direct',
  );
  assert.equal(bCc.state, 'err');
  assert.match(bCc.html, /packyStrictCliBadge/u);

  // Unresolved PackyCode auto (autoGroups: []) in DSH direct fails closed
  const harnessUnresolved = loadUiBadgeHarness({
    providers,
    keys: {
      ...keys,
      packy: [
        { id: 'k-auto-empty', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: [] },
      ],
    },
    clis: { claude: { installed: true } },
    withDshExtensions: true,
  });
  const bAutoEmpty = harnessUnresolved.getSlotStatusBadge(
    { id: 's3', providerId: 'packy', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'direct',
  );
  assert.equal(bAutoEmpty.state, 'err');
  assert.match(bAutoEmpty.html, /packyStrictCliBadge/u);

  // Resolved non-restricted PackyCode auto (autoGroups: ['aws']) in DSH direct is ok
  const harnessAutoOk = loadUiBadgeHarness({
    providers,
    keys: {
      ...keys,
      packy: [
        { id: 'k-auto-ok', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: ['aws'] },
      ],
    },
    clis: {},
    withDshExtensions: true,
  });
  const bAutoOk = harnessAutoOk.getSlotStatusBadge(
    { id: 's4', providerId: 'packy', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'direct',
  );
  assert.equal(bAutoOk.state, 'ok');

  // OpenCode subscription with empty model reports noModelSelected
  const bOcNoModel = getSlotStatusBadge(
    { id: 's5', providerId: 'oc', model: '', runner: 'auto', enabled: true },
    'direct',
  );
  assert.equal(bOcNoModel.state, 'err');
  assert.equal(bOcNoModel.title, 'noModelSelected');

  // Unsupported codex subscription in DSH direct reports unsupported
  const bCodexSub = getSlotStatusBadge(
    { id: 's6', providerId: 'codexSub', model: 'gpt-5', runner: 'auto', enabled: true },
    'direct',
  );
  assert.equal(bCodexSub.state, 'err');
  assert.equal(bCodexSub.title, 'directAgyUnsupportedBadge');
});

test('R4-P1-2: workflow PackyCode auto/legacy key filtering, HTTP compliance, and runner option gating', () => {
  const unifiedPacky = {
    id: 'packy-u',
    kind: 'payg',
    enabled: true,
    templateId: 'packycode',
    unifiedGroups: true,
    tokenGroup: '',
    baseUrl: 'https://cf.api.fan',
    wireApi: 'chat',
    defaultModel: 'claude-sonnet-4-5',
  };
  const legacyPackyClaude = {
    id: 'packy-legacy',
    kind: 'payg',
    enabled: true,
    templateId: 'packycode-claude',
    unifiedGroups: false,
    tokenGroup: 'cc',
    baseUrl: 'https://cf.api.fan',
    wireApi: 'anthropic',
    defaultModel: 'claude-sonnet-4-5',
  };

  // plan PackyCode auto (autoGroups: ['cc']) with runner: 'http' -> err
  const hCcHttp = loadUiBadgeHarness({
    providers: { 'packy-u': unifiedPacky },
    keys: {
      'packy-u': [{ id: 'k1', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: ['cc'] }],
    },
    clis: { claude: { installed: true } },
  });
  const bCcHttp = hCcHttp.getSlotStatusBadge(
    { id: 's1', providerId: 'packy-u', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'http', enabled: true },
    'plan',
  );
  assert.equal(bCcHttp.state, 'err');
  assert.match(bCcHttp.html, /packyStrictCliBadge/u);

  // plan PackyCode auto (autoGroups: ['cc']) with runner: 'auto' and claude CLI installed -> err (backend resolves http)
  const bCcAutoPlan = hCcHttp.getSlotStatusBadge(
    { id: 's1b', providerId: 'packy-u', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'plan',
  );
  assert.equal(bCcAutoPlan.state, 'err');
  assert.match(bCcAutoPlan.html, /packyStrictCliBadge/u);

  // plan PackyCode auto (autoGroups: ['cc']) with explicit runner: 'claude' and claude CLI installed -> ok
  const bCcExplicitOk = hCcHttp.getSlotStatusBadge(
    { id: 's1c', providerId: 'packy-u', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'claude', enabled: true },
    'plan',
  );
  assert.equal(bCcExplicitOk.state, 'ok');

  // implement PackyCode auto (autoGroups: ['cc']) with runner: 'auto' and only claude installed -> err (missingCli)
  const bCcAutoImpl = hCcHttp.getSlotStatusBadge(
    { id: 's1d', providerId: 'packy-u', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'implement',
  );
  assert.equal(bCcAutoImpl.state, 'err');
  assert.match(bCcAutoImpl.title, /^missingCli:/u);

  // plan PackyCode auto (autoGroups: []) with no CLIs -> err
  const hEmptyNoCli = loadUiBadgeHarness({
    providers: { 'packy-u': unifiedPacky },
    keys: {
      'packy-u': [{ id: 'k2', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: [] }],
    },
    clis: {},
  });
  const bEmptyPlan = hEmptyNoCli.getSlotStatusBadge(
    { id: 's2', providerId: 'packy-u', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'plan',
  );
  assert.equal(bEmptyPlan.state, 'err');
  assert.match(bEmptyPlan.html, /packyStrictCliBadge/u);

  // R5-P1-1: plan PackyCode auto (autoGroups: []) with claude-sonnet-4-5 and codex installed -> err (plan skips codex -> http)
  const hEmptyWithCodex = loadUiBadgeHarness({
    providers: { 'packy-u': unifiedPacky },
    keys: {
      'packy-u': [{ id: 'k2b', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: [] }],
    },
    clis: { codex: { installed: true } },
  });
  const bEmptyWithCodex = hEmptyWithCodex.getSlotStatusBadge(
    { id: 's2b', providerId: 'packy-u', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'plan',
  );
  assert.equal(bEmptyWithCodex.state, 'err');
  assert.match(bEmptyWithCodex.html, /packyStrictCliBadge/u);

  // R5-P1-1: implement PackyCode auto (autoGroups: ['codex']) with claude-sonnet-4-5 and dsh+codex installed -> err (dsh checked before codex)
  const hAutoCodexDsh = loadUiBadgeHarness({
    providers: { 'packy-u': unifiedPacky },
    keys: {
      'packy-u': [{ id: 'k2c', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: ['codex'] }],
    },
    clis: { dsh: { installed: true }, codex: { installed: true } },
  });
  const bAutoCodexDsh = hAutoCodexDsh.getSlotStatusBadge(
    { id: 's2c', providerId: 'packy-u', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'implement',
  );
  assert.equal(bAutoCodexDsh.state, 'err');
  assert.match(bAutoCodexDsh.html, /packyStrictCliBadge/u);

  // R5-P1-1: plan legacy Packy wireApi=gemini tokenGroup='' with unresolved auto([]) -> err (checkPackyKeyRunnerCompat('http'))
  const hLegacyGem = loadUiBadgeHarness({
    providers: {
      'packy-gem': {
        id: 'packy-gem',
        kind: 'payg',
        enabled: true,
        baseUrl: 'https://cf.api.fan',
        wireApi: 'gemini',
        tokenGroup: '',
        defaultModel: 'gemini-2.5-pro',
      },
    },
    keys: {
      'packy-gem': [{ id: 'k-g', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: [] }],
    },
    clis: {},
  });
  const bLegacyGem = hLegacyGem.getSlotStatusBadge(
    { id: 's2d', providerId: 'packy-gem', model: 'gemini-2.5-pro', runner: 'auto', enabled: true },
    'plan',
  );
  assert.equal(bLegacyGem.state, 'err');
  assert.match(bLegacyGem.html, /packyStrictCliBadge/u);

  // plan PackyCode auto (autoGroups: ['cc']) with only codex CLI installed -> err
  const hOnlyCodex = loadUiBadgeHarness({
    providers: { 'packy-u': unifiedPacky },
    keys: {
      'packy-u': [{ id: 'k3', enabled: true, status: 'healthy', tokenGroup: 'auto', groupSource: 'console', autoGroups: ['cc'] }],
    },
    clis: { codex: { installed: true }, claude: { installed: false } },
  });
  const bOnlyCodex = hOnlyCodex.getSlotStatusBadge(
    { id: 's3', providerId: 'packy-u', tokenGroup: 'auto', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'plan',
  );
  assert.equal(bOnlyCodex.state, 'err');
  assert.match(bOnlyCodex.html, /packyStrictCliBadge/u);

  // Legacy packycode-claude rejects inferred or mismatched codex keys
  const hLegacy = loadUiBadgeHarness({
    providers: { 'packy-legacy': legacyPackyClaude },
    keys: {
      'packy-legacy': [
        { id: 'k-inf', enabled: true, status: 'healthy', tokenGroup: 'cc', groupSource: 'inferred' },
        { id: 'k-bad', enabled: true, status: 'healthy', tokenGroup: 'codex', groupSource: 'console' },
      ],
    },
    clis: { claude: { installed: true } },
  });
  const bLegacy = hLegacy.getSlotStatusBadge(
    { id: 's4', providerId: 'packy-legacy', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true },
    'implement',
  );
  assert.equal(bLegacy.state, 'err');
  assert.equal(bLegacy.title, 'noKeyConfigured');

  // isRunnerOptionDisabledUi allows 'claude', 'codex', 'dsh', 'http' for unified PackyCode tokenGroup: 'auto'
  const { isRunnerOptionDisabledUi } = hCcHttp;
  assert.equal(isRunnerOptionDisabledUi(unifiedPacky, 'claude', 'auto'), false);
  assert.equal(isRunnerOptionDisabledUi(unifiedPacky, 'codex', 'auto'), false);
  assert.equal(isRunnerOptionDisabledUi(unifiedPacky, 'dsh', 'auto'), false);
  assert.equal(isRunnerOptionDisabledUi(unifiedPacky, 'http', 'auto'), false);
  assert.equal(isRunnerOptionDisabledUi(unifiedPacky, 'opencode', 'auto'), true);
});
