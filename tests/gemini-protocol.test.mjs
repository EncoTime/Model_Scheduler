import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { fetchHttpModels, normalizeBaseUrl } from '#core/catalog.mjs';
import {
  extractPackyCatalogSummary,
  getPackyGroupCompliance,
  mapPackyEndpointsToWireApis,
  PACKYCODE_GROUP_DEFAULTS,
} from '#core/packycode.mjs';
import { findProviderTemplate, PROVIDER_TEMPLATES, WIRE_API_OPTIONS } from '#core/provider-templates.mjs';
import { getPreferredCliCandidates, resolveRuntimeRunner } from '#core/router.mjs';
import {
  buildGeminiRequest,
  isChatProtocolUnsupportedForGemini,
  resolveGeminiFallbackBaseUrl,
  runHttpTask,
} from '#core/runners/http-runner.mjs';
import { getEffectiveBaseUrl, SchedulerStore } from '#agy/store.mjs';

const GEMINI_NATIVE_BASE = 'https://generativelanguage.googleapis.com';
const GEMINI_OPENAI_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';

test('http-runner native Gemini REST: endpoint/headers/body, thought filtering, usageMetadata, and thinkingConfig levels', async () => {
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { text: 'hidden reasoning', thought: true },
                { text: 'final line 1' },
                { text: '' },
                { text: 'final line 2' },
                { thought: true },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 40,
          thoughtsTokenCount: 25,
          cachedContentTokenCount: 12,
        },
      }),
      { status: 200 },
    );
  };

  const res = await runHttpTask({
    prompt: 'Plan the feature',
    model: 'models/gemini-2.5-pro',
    baseUrl: GEMINI_OPENAI_BASE,
    wireApi: 'gemini',
    apiKey: 'AIza-test-key-1234',
    stage: 'plan',
    effort: 'none',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.output, 'final line 1\nfinal line 2');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, `${GEMINI_NATIVE_BASE}/v1beta/models/gemini-2.5-pro:generateContent`);
  assert.equal(seen[0].headers['x-goog-api-key'], 'AIza-test-key-1234');
  assert.equal(seen[0].headers.Authorization, undefined);
  assert.ok(seen[0].body.systemInstruction.parts[0].text.length > 0);
  assert.deepEqual(seen[0].body.contents, [{ role: 'user', parts: [{ text: 'Plan the feature' }] }]);
  assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  assert.deepEqual(res.usage, {
    input_tokens: 100,
    output_tokens: 40,
    thinking_tokens: 25,
    cache_read_tokens: 12,
  });

  // buildGeminiRequest maps effort levels to canonical uppercase Gemini thinkingLevel and keeps native base path.
  const highReq = buildGeminiRequest({
    baseUrl: GEMINI_NATIVE_BASE,
    model: 'gemini-3-pro',
    apiKey: 'AIza-key',
    sysPrompt: 'Sys',
    prompt: 'Prompt',
    effort: 'xhigh',
  });
  assert.equal(highReq.endpoint, `${GEMINI_NATIVE_BASE}/v1beta/models/gemini-3-pro:generateContent`);
  assert.deepEqual(highReq.headers, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-goog-api-key': 'AIza-key',
  });
  assert.deepEqual(highReq.body.systemInstruction, { parts: [{ text: 'Sys' }] });
  assert.deepEqual(highReq.body.contents, [{ role: 'user', parts: [{ text: 'Prompt' }] }]);
  assert.deepEqual(highReq.body.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' });

  const maxReq = buildGeminiRequest({
    baseUrl: GEMINI_NATIVE_BASE,
    model: 'gemini-3-pro',
    apiKey: 'AIza-key',
    sysPrompt: 'Sys',
    prompt: 'Prompt',
    effort: 'max',
  });
  assert.deepEqual(maxReq.body.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' });

  const lowReq = buildGeminiRequest({
    baseUrl: GEMINI_NATIVE_BASE,
    model: 'gemini-3-pro',
    apiKey: 'AIza-key',
    sysPrompt: 'Sys',
    prompt: 'Prompt',
    effort: 'low',
  });
  assert.deepEqual(lowReq.body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
});

test('http-runner retries once without thinkingConfig when Gemini rejects it (Google RPC Unknown name)', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (calls.length === 1) {
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: 'Invalid JSON payload received. Unknown name "thinkingConfig": Cannot find field.',
            status: 'INVALID_ARGUMENT',
          },
        }),
        { status: 400 },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'plan after stripping thinkingConfig' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7 },
      }),
      { status: 200 },
    );
  };

  const res = await runHttpTask({
    prompt: 'Plan',
    model: 'gemini-2.5-pro',
    baseUrl: GEMINI_NATIVE_BASE,
    wireApi: 'gemini',
    apiKey: 'AIza-key',
    stage: 'plan',
    effort: 'high',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.output, 'plan after stripping thinkingConfig');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingBudget: 24576 });
  assert.equal('generationConfig' in calls[1].body, false);
  assert.equal(calls[1].url, calls[0].url);
  assert.deepEqual(res.usage, { input_tokens: 5, output_tokens: 7 });
});

test('http-runner auto-falls back from chat to native Gemini on 400 protocol_not_supported and strips thinkingConfig after fallback', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (url.endsWith('/chat/completions')) {
      return new Response(
        JSON.stringify({
          error: {
            message: 'protocol_not_supported: gemini models do not support chat completions endpoint',
          },
        }),
        { status: 400 },
      );
    }
    if (calls.length === 2) {
      return new Response(
        JSON.stringify({
          error: { code: 400, message: 'Unknown name "thinkingConfig": Cannot find field.' },
        }),
        { status: 400 },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'fallback gemini plan' }] } }],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 },
      }),
      { status: 200 },
    );
  };

  const res = await runHttpTask({
    prompt: 'Plan via fallback',
    model: 'gemini-2.5-pro',
    baseUrl: 'https://cf.api.fan/v1',
    wireApi: 'chat',
    apiKey: 'sk-packy-gemini-key',
    stage: 'plan',
    effort: 'medium',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.output, 'fallback gemini plan');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://cf.api.fan/v1/chat/completions');
  assert.equal(calls[1].url, 'https://cf.api.fan/v1beta/models/gemini-2.5-pro:generateContent');
  assert.deepEqual(calls[1].headers, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-goog-api-key': 'sk-packy-gemini-key',
  });
  assert.deepEqual(calls[1].body.generationConfig.thinkingConfig, { thinkingBudget: 8192 });
  assert.ok(Array.isArray(calls[1].body.systemInstruction.parts));
  assert.deepEqual(calls[1].body.contents, [{ role: 'user', parts: [{ text: 'Plan via fallback' }] }]);
  assert.equal('generationConfig' in calls[2].body, false);
  assert.equal(calls[2].url, calls[1].url);
  assert.deepEqual(res.usage, { input_tokens: 9, output_tokens: 4 });

  assert.equal(
    isChatProtocolUnsupportedForGemini(
      400,
      '{"error":{"message":"protocol_not_supported"}}',
      'gemini-2.5-pro',
    ),
    true,
  );
  assert.equal(
    isChatProtocolUnsupportedForGemini(400, 'Gemini does not support chat completions.', 'gemini-2.5-pro'),
    true,
  );
  assert.equal(
    isChatProtocolUnsupportedForGemini(400, 'chat_completions is unsupported for this model', 'gemini-2.5-pro'),
    true,
  );
  assert.equal(
    isChatProtocolUnsupportedForGemini(400, '该模型不支持 chat_completions', 'gemini-2.5-pro'),
    true,
  );
  assert.equal(isChatProtocolUnsupportedForGemini(401, 'protocol_not_supported', 'gemini-2.5-pro'), false);
  assert.equal(isChatProtocolUnsupportedForGemini(400, 'protocol_not_supported', 'gpt-4o'), false);
  assert.equal(isChatProtocolUnsupportedForGemini(400, 'bad request', 'gemini-2.5-pro'), false);
});

test('catalog normalizeBaseUrl and fetchHttpModels support native Gemini REST', async () => {
  assert.equal(normalizeBaseUrl(GEMINI_OPENAI_BASE, 'gemini'), GEMINI_NATIVE_BASE + '/v1beta');
  assert.equal(normalizeBaseUrl(GEMINI_NATIVE_BASE, 'gemini'), GEMINI_NATIVE_BASE);
  assert.equal(normalizeBaseUrl('https://cf.api.fan/', 'gemini'), 'https://cf.api.fan');
  assert.equal(normalizeBaseUrl('https://cf.api.fan/v1beta/openai/', 'gemini'), 'https://cf.api.fan/v1beta');
  assert.equal(normalizeBaseUrl('https://example.com', 'chat'), 'https://example.com/v1');
  assert.equal(normalizeBaseUrl('https://api.anthropic.com', 'anthropic'), 'https://api.anthropic.com');

  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return new Response(
      JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
          { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/plain-model' },
        ],
      }),
      { status: 200 },
    );
  };

  const res = await fetchHttpModels({
    baseUrl: GEMINI_OPENAI_BASE,
    apiKey: 'AIza-models-key',
    wireApi: 'gemini',
    providerId: 'gemini',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, `${GEMINI_NATIVE_BASE}/v1beta/models?pageSize=100`);
  assert.equal(seen[0].headers['x-goog-api-key'], 'AIza-models-key');
  assert.equal(seen[0].headers.Authorization, undefined);
  assert.deepEqual(res.models, ['gemini-2.5-flash', 'gemini-2.5-pro', 'plain-model']);

  // Native base plus /v1beta resolves directly to /models; fallback parsed.data shape is supported.
  const seen2 = [];
  const mockFetch2 = async (url, init) => {
    seen2.push({ url, headers: init.headers });
    return new Response(
      JSON.stringify({
        data: [{ id: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] }],
      }),
      { status: 200 },
    );
  };
  const res2 = await fetchHttpModels({
    baseUrl: `${GEMINI_NATIVE_BASE}/v1beta`,
    apiKey: 'AIza-models-key-2',
    wireApi: 'gemini',
    providerId: 'gemini',
    fetchImpl: mockFetch2,
  });
  assert.equal(res2.ok, true);
  assert.equal(seen2[0].url, `${GEMINI_NATIVE_BASE}/v1beta/models?pageSize=100`);
  assert.deepEqual(res2.models, ['gemini-2.5-pro']);
});

test('gemini native thinkingConfig: Gemini 2.5 budgets, Gemini 4.x thinkingLevel, /v1 relay stripping, and official pageSize=100', async () => {
  // Gemini 2.5 maps effort to thinkingBudget and omits unknown efforts.
  const expectedBudgets = [
    ['none', 0],
    ['low', 2048],
    ['medium', 8192],
    ['high', 24576],
    ['max', 24576],
  ];
  for (const [effort, budget] of expectedBudgets) {
    const req = buildGeminiRequest({
      baseUrl: GEMINI_NATIVE_BASE,
      model: 'gemini-2.5-pro',
      apiKey: 'AIza-key',
      sysPrompt: 'Sys',
      prompt: 'Prompt',
      effort,
    });
    assert.deepEqual(req.body.generationConfig.thinkingConfig, { thinkingBudget: budget }, `2.5 ${effort}`);
    assert.equal(req.appliedThinkingParams, true);
  }
  const unknown25 = buildGeminiRequest({
    baseUrl: GEMINI_NATIVE_BASE,
    model: 'gemini-2.5-pro',
    apiKey: 'AIza-key',
    sysPrompt: 'Sys',
    prompt: 'Prompt',
    effort: 'minimal',
  });
  assert.equal(unknown25.body.generationConfig, undefined);
  assert.equal(unknown25.appliedThinkingParams, false);

  // Gemini 4.x omits thinkingConfig for none and uses uppercase thinkingLevel for others.
  const gemini4None = buildGeminiRequest({
    baseUrl: GEMINI_NATIVE_BASE,
    model: 'gemini-4-pro',
    apiKey: 'AIza-key',
    sysPrompt: 'Sys',
    prompt: 'Prompt',
    effort: 'none',
  });
  assert.equal(gemini4None.body.generationConfig, undefined);
  assert.equal(gemini4None.appliedThinkingParams, false);
  for (const [effort, level] of [
    ['low', 'LOW'],
    ['medium', 'MEDIUM'],
    ['high', 'HIGH'],
    ['xhigh', 'HIGH'],
    ['max', 'HIGH'],
  ]) {
    const req = buildGeminiRequest({
      baseUrl: GEMINI_NATIVE_BASE,
      model: 'gemini-4-pro',
      apiKey: 'AIza-key',
      sysPrompt: 'Sys',
      prompt: 'Prompt',
      effort,
    });
    assert.deepEqual(req.body.generationConfig.thinkingConfig, { thinkingLevel: level }, `4.x ${effort}`);
    assert.equal(req.appliedThinkingParams, true);
  }

  // Gemini 3.x none -> thinkingBudget 0, medium -> MEDIUM.
  const gemini3None = buildGeminiRequest({
    baseUrl: GEMINI_NATIVE_BASE,
    model: 'gemini-3-pro',
    apiKey: 'AIza-key',
    sysPrompt: 'Sys',
    prompt: 'Prompt',
    effort: 'none',
  });
  assert.deepEqual(gemini3None.body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  const gemini3Medium = buildGeminiRequest({
    baseUrl: GEMINI_NATIVE_BASE,
    model: 'gemini-3-pro',
    apiKey: 'AIza-key',
    sysPrompt: 'Sys',
    prompt: 'Prompt',
    effort: 'medium',
  });
  assert.deepEqual(gemini3Medium.body.generationConfig.thinkingConfig, { thinkingLevel: 'MEDIUM' });

  // Non-Google Gemini relays strip trailing /v1 while official generativelanguage.googleapis.com preserves it.
  assert.equal(normalizeBaseUrl('https://cf.api.fan/v1', 'gemini'), 'https://cf.api.fan');
  assert.equal(normalizeBaseUrl('https://slb-v1.api.fan/v1', 'gemini'), 'https://slb-v1.api.fan');
  assert.equal(
    normalizeBaseUrl('https://generativelanguage.googleapis.com/v1', 'gemini'),
    'https://generativelanguage.googleapis.com/v1',
  );
  assert.equal(
    normalizeBaseUrl('https://generativelanguage.googleapis.com/v1beta', 'gemini'),
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(
    normalizeBaseUrl('https://generativelanguage.googleapis.com/v1alpha', 'gemini'),
    'https://generativelanguage.googleapis.com/v1alpha',
  );

  for (const relayBase of ['https://cf.api.fan/v1', 'https://slb-v1.api.fan/v1']) {
    const req = buildGeminiRequest({
      baseUrl: relayBase,
      model: 'gemini-3-pro',
      apiKey: 'AIza-key',
      sysPrompt: 'Sys',
      prompt: 'Prompt',
      effort: 'high',
    });
    const expectedHost = new URL(relayBase).origin;
    assert.equal(req.normalizedBaseUrl, expectedHost);
    assert.equal(req.endpoint, `${expectedHost}/v1beta/models/gemini-3-pro:generateContent`);
  }
  assert.equal(
    buildGeminiRequest({
      baseUrl: 'https://generativelanguage.googleapis.com/v1',
      model: 'gemini-3-pro',
      apiKey: 'AIza-key',
      sysPrompt: 'Sys',
      prompt: 'Prompt',
    }).endpoint,
    'https://generativelanguage.googleapis.com/v1/models/gemini-3-pro:generateContent',
  );
  assert.equal(
    buildGeminiRequest({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3-pro',
      apiKey: 'AIza-key',
      sysPrompt: 'Sys',
      prompt: 'Prompt',
    }).endpoint,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:generateContent',
  );
  assert.equal(
    buildGeminiRequest({
      baseUrl: 'https://generativelanguage.googleapis.com/v1alpha',
      model: 'gemini-3-pro',
      apiKey: 'AIza-key',
      sysPrompt: 'Sys',
      prompt: 'Prompt',
    }).endpoint,
    'https://generativelanguage.googleapis.com/v1alpha/models/gemini-3-pro:generateContent',
  );

  // fetchHttpModels appends pageSize=100 only on official Google host, never on relays.
  const fetched = [];
  const mockFetch = async (url) => {
    fetched.push(url);
    return new Response(JSON.stringify({ models: [] }), { status: 200 });
  };
  await fetchHttpModels({ baseUrl: 'https://cf.api.fan/v1', apiKey: 'AIza-key', wireApi: 'gemini', fetchImpl: mockFetch });
  await fetchHttpModels({ baseUrl: 'https://slb-v1.api.fan/v1', apiKey: 'AIza-key', wireApi: 'gemini', fetchImpl: mockFetch });
  await fetchHttpModels({ baseUrl: 'https://generativelanguage.googleapis.com/v1', apiKey: 'AIza-key', wireApi: 'gemini', fetchImpl: mockFetch });
  assert.equal(fetched[0], 'https://cf.api.fan/v1beta/models');
  assert.equal(fetched[1], 'https://slb-v1.api.fan/v1beta/models');
  assert.equal(fetched[2], 'https://generativelanguage.googleapis.com/v1/models?pageSize=100');
});

test('provider templates and PackyCode helpers expose gemini wire protocol and packycode-gemini preset', () => {
  assert.deepEqual(
    WIRE_API_OPTIONS.map((o) => o.id),
    ['chat', 'responses', 'anthropic', 'gemini'],
  );
  assert.deepEqual(WIRE_API_OPTIONS[WIRE_API_OPTIONS.length - 1], {
    id: 'gemini',
    label: 'Gemini Native',
  });

  const geminiTpl = findProviderTemplate('gemini');
  assert.equal(geminiTpl.name, 'Gemini (Google AI Studio)');
  assert.ok(geminiTpl.keywords.includes('ai studio'));
  assert.ok(geminiTpl.keywords.includes('aistudio'));
  assert.equal(geminiTpl.defaultBaseUrl, GEMINI_OPENAI_BASE);
  assert.equal(geminiTpl.wireApi, 'chat');
  assert.deepEqual(geminiTpl.wireBaseUrls, {
    chat: GEMINI_OPENAI_BASE,
    gemini: GEMINI_NATIVE_BASE,
  });

  const packyGemini = findProviderTemplate('packycode-gemini');
  assert.ok(packyGemini);
  assert.equal(packyGemini.name, 'PackyCode (Gemini)');
  assert.equal(packyGemini.group, 'P');
  assert.equal(packyGemini.kind, 'payg');
  assert.equal(packyGemini.cli, 'auto');
  assert.equal(packyGemini.defaultBaseUrl, 'https://cf.api.fan');
  assert.equal(packyGemini.wireApi, 'gemini');
  assert.equal(packyGemini.tokenGroup, 'gemini');
  assert.equal(packyGemini.consoleUrl, 'https://www.packyapi.ai');
  assert.equal(packyGemini.endpointFailover, true);
  assert.ok(Array.isArray(packyGemini.endpoints) && packyGemini.endpoints.length === 2);
  assert.equal(packyGemini.docsUrl, 'https://docs.packyapi.ai/');
  assert.equal(packyGemini.pricingUrl, 'https://www.packyapi.ai/pricing');
  assert.equal(packyGemini.monitorUrl, 'https://check.linux.do/group/Packy');
  assert.deepEqual(packyGemini.keywords, ['packy', 'packycode', 'gemini']);

  const templateIds = PROVIDER_TEMPLATES.map((t) => t.id);
  assert.ok(templateIds.includes('packycode'), 'unified packycode template must be listed');
  assert.ok(!templateIds.includes('packycode-codex'), 'legacy split template must not clutter picker');
  assert.ok(!templateIds.includes('packycode-claude'), 'legacy split template must not clutter picker');
  assert.ok(!templateIds.includes('packycode-gemini'), 'legacy split template must not clutter picker');

  assert.equal(PACKYCODE_GROUP_DEFAULTS.gemini.wireApi, 'gemini');
  assert.equal(PACKYCODE_GROUP_DEFAULTS['gemini-slb'].wireApi, 'gemini');
  assert.equal(PACKYCODE_GROUP_DEFAULTS['gemini-officially'].wireApi, 'gemini');

  const compliance = getPackyGroupCompliance({
    templateId: 'packycode-gemini',
    name: 'PackyCode (Gemini)',
    defaultBaseUrl: 'https://cf.api.fan',
    tokenGroup: '',
  });
  assert.equal(compliance.isPacky, true);
  assert.equal(compliance.group, 'gemini');
  assert.equal(compliance.restricted, false);
  assert.equal(compliance.recommendedWireApi, 'gemini');
  assert.equal(compliance.skipHttpProbe, false);

  const slbCompliance = getPackyGroupCompliance({
    templateId: 'packycode',
    tokenGroup: 'gemini-slb',
    defaultBaseUrl: 'https://cf.api.fan',
  });
  assert.equal(slbCompliance.recommendedWireApi, 'gemini');

  assert.ok(mapPackyEndpointsToWireApis(['gemini', 'openai']).includes('gemini'));
  assert.deepEqual(
    new Set(mapPackyEndpointsToWireApis(['gemini', 'openai', 'anthropic', 'openai-response'])),
    new Set(['gemini', 'chat', 'anthropic', 'responses']),
  );

  const payload = {
    usable_group: {
      gemini: 'Gemini group',
      'gemini-custom': 'Custom Gemini-only group',
    },
    group_ratio: { gemini: 0.8, 'gemini-custom': 1 },
    data: [
      { model_name: 'gemini-2.5-pro', enable_groups: ['gemini'], supported_endpoint_types: ['gemini'] },
      { model_name: 'gemini-3-flash', enable_groups: ['gemini-custom'], supported_endpoint_types: ['gemini'] },
    ],
  };
  const summary = extractPackyCatalogSummary(payload, { tokenGroup: 'gemini' });
  assert.deepEqual(summary.models, ['gemini-2.5-pro']);
  assert.equal(summary.selectedGroup.recommendedWireApi, 'gemini');
  assert.ok(summary.selectedGroup.supportedWireApis.includes('gemini'));

  const customSummary = extractPackyCatalogSummary(payload, { tokenGroup: 'gemini-custom' });
  assert.equal(customSummary.selectedGroup.recommendedWireApi, 'gemini');
});

test('store supports wireApi gemini, wireBaseUrls sync on template providers, and backup round-trip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-gemini-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();

    const gem = await store.addProvider({ templateId: 'gemini', name: 'Gemini' });
    assert.equal(gem.wireApi, 'chat');
    assert.equal(gem.defaultBaseUrl, GEMINI_OPENAI_BASE);
    assert.equal(getEffectiveBaseUrl(gem), GEMINI_OPENAI_BASE);

    const updatedGem = await store.updateProvider(gem.id, { wireApi: 'gemini' });
    assert.equal(updatedGem.wireApi, 'gemini');
    assert.equal(updatedGem.defaultBaseUrl, GEMINI_NATIVE_BASE);
    assert.equal(getEffectiveBaseUrl(updatedGem), GEMINI_NATIVE_BASE);

    const backToChat = await store.updateProvider(gem.id, { wireApi: 'chat' });
    assert.equal(backToChat.wireApi, 'chat');
    assert.equal(backToChat.defaultBaseUrl, GEMINI_OPENAI_BASE);
    await store.updateProvider(gem.id, { wireApi: 'gemini' });

    const packyGemini = await store.addProvider({
      templateId: 'packycode-gemini',
      name: 'PackyCode (Gemini)',
    });
    assert.equal(packyGemini.id, 'packycode-gemini');
    assert.equal(packyGemini.wireApi, 'gemini');
    assert.equal(packyGemini.defaultBaseUrl, 'https://cf.api.fan');
    assert.equal(packyGemini.tokenGroup, 'gemini');
    assert.equal(packyGemini.kind, 'payg');

    const customGemini = await store.addProvider({
      templateId: 'custom',
      name: 'Custom Gemini',
      baseUrl: 'https://proxy.example.com',
      wireApi: 'gemini',
    });
    assert.equal(customGemini.wireApi, 'gemini');
    assert.equal(getEffectiveBaseUrl(customGemini), 'https://proxy.example.com');

    const backup = store.exportSafeConfig('1.1.7');
    assert.equal(backup.config.providers[gem.id].wireApi, 'gemini');
    assert.equal(backup.config.providers[gem.id].defaultBaseUrl, GEMINI_NATIVE_BASE);
    assert.equal(backup.config.providers[packyGemini.id].wireApi, 'gemini');

    const restored = new SchedulerStore(join(dir, 'restored'));
    await restored.init();
    await restored.importSafeConfig(backup, { currentPluginVersion: '1.1.7' });
    assert.equal(restored.config.providers[gem.id].wireApi, 'gemini');
    assert.equal(restored.config.providers[gem.id].defaultBaseUrl, GEMINI_NATIVE_BASE);
    assert.equal(restored.config.providers[packyGemini.id].wireApi, 'gemini');
    assert.equal(restored.config.providers[packyGemini.id].tokenGroup, 'gemini');
    assert.equal(restored.config.providers[customGemini.id].wireApi, 'gemini');

    // Backup record missing defaultBaseUrl resolves template fallback through wireBaseUrls[wireApi].
    const backupMissingDefault = structuredClone(backup);
    delete backupMissingDefault.config.providers[gem.id].defaultBaseUrl;
    const restored2 = new SchedulerStore(join(dir, 'restored2'));
    await restored2.init();
    await restored2.importSafeConfig(backupMissingDefault, { currentPluginVersion: '1.1.7' });
    assert.equal(restored2.config.providers[gem.id].wireApi, 'gemini');
    assert.equal(restored2.config.providers[gem.id].defaultBaseUrl, GEMINI_NATIVE_BASE);
    assert.equal(getEffectiveBaseUrl(restored2.config.providers[gem.id]), GEMINI_NATIVE_BASE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('router resolves native Gemini to HTTP for Stage 2 planning and returns clear Stage 3 error', async () => {
  const geminiProvider = {
    id: 'packycode-gemini',
    name: 'PackyCode (Gemini)',
    templateId: 'packycode-gemini',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://cf.api.fan',
    baseUrl: '',
    wireApi: 'gemini',
    tokenGroup: 'gemini',
  };
  const cliManager = {
    async resolveExecutable() {
      return null;
    },
  };

  assert.deepEqual(getPreferredCliCandidates(geminiProvider), []);

  for (const runner of ['auto', '', 'http']) {
    const planRes = await resolveRuntimeRunner({
      provider: geminiProvider,
      slot: { runner, model: 'gemini-2.5-pro' },
      stage: 'plan',
      cliManager,
      hasApiKey: true,
    });
    assert.equal(planRes.ok, true);
    assert.equal(planRes.runnerId, 'http');
    assert.equal(planRes.executable, null);
    assert.equal(planRes.error, '');
  }

  const paygWithoutFlag = await resolveRuntimeRunner({
    provider: geminiProvider,
    slot: { runner: 'auto', model: 'gemini-2.5-pro' },
    stage: 'plan',
    cliManager,
    hasApiKey: false,
  });
  assert.equal(paygWithoutFlag.ok, true);
  assert.equal(paygWithoutFlag.runnerId, 'http');

  const keylessProvider = {
    id: 'custom-gemini',
    name: 'Custom Gemini',
    templateId: 'custom',
    kind: 'trial',
    cli: 'auto',
    defaultBaseUrl: 'https://example.com',
    baseUrl: '',
    wireApi: 'gemini',
    tokenGroup: '',
  };
  const keylessRes = await resolveRuntimeRunner({
    provider: keylessProvider,
    slot: { runner: 'auto', model: 'gemini-2.5-pro' },
    stage: 'plan',
    cliManager,
    hasApiKey: false,
  });
  assert.equal(keylessRes.ok, false);
  assert.equal(keylessRes.runnerId, 'http');
  assert.match(keylessRes.error, /requires an API key for Stage 2 HTTP planning/iu);

  for (const runner of ['auto', '', 'http']) {
    const implRes = await resolveRuntimeRunner({
      provider: geminiProvider,
      slot: { runner, model: 'gemini-2.5-pro' },
      stage: 'implement',
      cliManager,
      hasApiKey: true,
    });
    assert.equal(implRes.ok, false);
    assert.equal(implRes.runnerId, 'http');
    assert.match(implRes.error, /Native Gemini REST protocol supports read-only Stage 2 planning via HTTP only/iu);
  }
});

test('http-runner rewrites OpenCode Zen OpenAI-compat Gemini 400 fallback to /inference/google', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (url.endsWith('/chat/completions')) {
      return new Response(
        JSON.stringify({ error: { message: 'protocol_not_supported: gemini models do not support chat completions endpoint' } }),
        { status: 400 },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'zen gemini plan' }] } }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 5 },
      }),
      { status: 200 },
    );
  };

  const res = await runHttpTask({
    prompt: 'Plan on OpenCode Zen',
    model: 'gemini-3-pro',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    wireApi: 'chat',
    apiKey: 'sk-opencode-zen-key',
    stage: 'plan',
    effort: 'high',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.output, 'zen gemini plan');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://opencode.ai/inference/openai/v1/chat/completions');
  assert.equal(calls[1].url, 'https://opencode.ai/inference/google/v1beta/models/gemini-3-pro:generateContent');
  assert.equal(calls[1].headers['x-goog-api-key'], 'sk-opencode-zen-key');
  assert.deepEqual(res.usage, { input_tokens: 3, output_tokens: 5 });

  // resolveGeminiFallbackBaseUrl rewrites OpenCode Zen hosts only; other gateways keep stripOpenAiV1Path.
  assert.equal(
    resolveGeminiFallbackBaseUrl('https://opencode.ai/inference/openai/v1'),
    'https://opencode.ai/inference/google',
  );
  assert.equal(
    resolveGeminiFallbackBaseUrl('https://opencode.ai/inference/openai/'),
    'https://opencode.ai/inference/google',
  );
  assert.equal(
    resolveGeminiFallbackBaseUrl('https://zen.opencode.ai/inference/openai/v1'),
    'https://zen.opencode.ai/inference/google',
  );
  assert.equal(resolveGeminiFallbackBaseUrl('https://cf.api.fan/v1'), 'https://cf.api.fan');
  assert.equal(resolveGeminiFallbackBaseUrl('https://cf.api.fan/v1/openai'), 'https://cf.api.fan');
});

test('http-runner handles scheme-less opencode.ai Gemini fallback and reports ETIMEDOUT on body-stall timeout', async () => {
  assert.equal(
    resolveGeminiFallbackBaseUrl('opencode.ai/inference/openai/v1'),
    'https://opencode.ai/inference/google',
  );
  const seenUrls = [];
  await runHttpTask({
    baseUrl: 'opencode.ai/inference/openai/v1',
    apiKey: 'oc_sk_test123456',
    wireApi: 'chat',
    model: 'gemini-2.5-pro',
    prompt: 'hi',
    timeoutSec: 5,
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      if (seenUrls.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'protocol_not_supported' } }), { status: 400 });
      }
      return new Response('not found', { status: 404 });
    },
  });
  assert.equal(seenUrls[1], 'https://opencode.ai/inference/google/v1beta/models/gemini-2.5-pro:generateContent');

  const keepAlive = setInterval(() => {}, 100);
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => origSetTimeout(fn, ms >= 10000 ? 50 : ms, ...rest);
  try {
    const stallRes = await runHttpTask({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test123456',
      wireApi: 'chat',
      model: 'gpt-4o',
      prompt: 'hi',
      timeoutSec: 10,
      fetchImpl: async () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
    });
    assert.equal(stallRes.timedOut, true);
    assert.equal(stallRes.code, 'ETIMEDOUT');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    clearInterval(keepAlive);
  }
});
