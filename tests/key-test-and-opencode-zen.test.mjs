import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { queryKeyBalance } from '#core/balance.mjs';
import {
  fetchHttpModels,
  normalizeBaseUrl,
  parseAgyModelsOutput,
  parseOpencodeModelsOutput,
  verifyAuthenticatedKeyEndpoint,
} from '#core/catalog.mjs';
import { createSchedulerServer } from '#agy/index.mjs';
import { findProviderTemplate, PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import { createDeltaRedactor, redactSecrets } from '#core/redactor.mjs';
import {
  buildOpencodeSessionHeaders,
  resolveGeminiFallbackBaseUrl,
  runHttpTask,
} from '#core/runners/http-runner.mjs';

test('OpenCode Zen template is registered as PAYG with all 4 wire protocols', () => {
  assert.ok(PROVIDER_TEMPLATES.length >= 33);
  const tpl = findProviderTemplate('opencode-zen');
  assert.ok(tpl);
  assert.equal(tpl.name, 'OpenCode Zen');
  assert.equal(tpl.group, 'O');
  assert.equal(tpl.kind, 'payg');
  assert.equal(tpl.cli, 'auto');
  assert.equal(tpl.defaultBaseUrl, 'https://opencode.ai/inference/openai/v1');
  assert.deepEqual(tpl.wireBaseUrls, {
    chat: 'https://opencode.ai/inference/openai/v1',
    responses: 'https://opencode.ai/inference/openai/v1',
    anthropic: 'https://opencode.ai/inference/anthropic',
    gemini: 'https://opencode.ai/inference/google',
  });
  // Must stay distinct from OpenCode Go subscription template
  const goTpl = findProviderTemplate('opencode');
  assert.equal(goTpl.kind, 'subscription');
  assert.equal(goTpl.cli, 'opencode');
});

test('catalog.mjs maps OpenCode Zen Gemini model listing to /inference/v1/models and filters non-chat models', async () => {
  const seenUrls = [];
  const res = await fetchHttpModels({
    baseUrl: 'https://opencode.ai/inference/google',
    apiKey: 'oc_sk_test_1234567890abcdef',
    wireApi: 'gemini',
    providerId: 'opencode-zen',
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      return new Response(
        JSON.stringify({
          data: [
            { id: 'gpt-5.4', type: 'chat' },
            { id: 'claude-sonnet-4-5' },
            { id: 'gemini-3-image', type: 'image' },
            { id: 'veo-2', type: 'video' },
            { id: 'text-embedding-3-large', type: 'embedding' },
            { id: 'whisper-1', type: 'audio' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  assert.equal(res.ok, true);
  assert.deepEqual(seenUrls, ['https://opencode.ai/inference/v1/models']);
  assert.deepEqual(res.models, ['claude-sonnet-4-5', 'gpt-5.4']);
});

test('balance.mjs returns unsupported for opencode.ai without network requests', async () => {
  let called = false;
  const res = await queryKeyBalance({
    providerId: 'opencode-zen',
    templateId: 'opencode-zen',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    apiKey: 'oc_sk_test_1234567890abcdef',
    fetchImpl: async () => {
      called = true;
      throw new Error('Should not make network request for opencode.ai balance');
    },
  });
  assert.equal(called, false);
  assert.equal(res.ok, false);
  assert.equal(res.supported, false);
  assert.equal(res.errorCode, 'unsupported');
});

test('redactor.mjs redacts OpenCode Console oc_sk_ keys inline and across stream chunks', () => {
  const token = 'oc_sk_abc123DEF456_xyz789';
  assert.equal(redactSecrets(`Authorization: ${token}`), 'Authorization: oc_sk_[redacted]');

  const delta = createDeltaRedactor([]);
  const out =
    delta.write('leak oc_') +
    delta.write('sk_abc123') +
    delta.write('DEF456_xyz789 done') +
    delta.flush();
  assert.equal(out, 'leak oc_sk_[redacted] done');
});

test('verifyAuthenticatedKeyEndpoint catches invalid keys on public-/models providers and skips loopback', async () => {
  const cases = [
    {
      name: 'OpenCode Go 401',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      provider: { cli: 'opencode', wireApi: 'chat' },
      expectedUrl: 'https://opencode.ai/inference/go/v1/usage',
      status: 401,
    },
    {
      name: 'OpenCode Go 403',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      provider: { cli: 'opencode', wireApi: 'chat' },
      expectedUrl: 'https://opencode.ai/inference/go/v1/usage',
      status: 403,
    },
    {
      name: 'OpenCode Zen 401',
      baseUrl: 'https://opencode.ai/inference/openai/v1',
      provider: { cli: 'auto', wireApi: 'chat' },
      expectedUrl: 'https://opencode.ai/console/api/v2/me',
      status: 401,
    },
    {
      name: 'OpenRouter 401',
      baseUrl: 'https://openrouter.ai/api/v1',
      provider: { cli: 'auto', wireApi: 'chat' },
      expectedUrl: 'https://openrouter.ai/api/v1/auth/key',
      status: 401,
    },
    {
      name: 'Hugging Face 401',
      baseUrl: 'https://router.huggingface.co/v1',
      provider: { cli: 'auto', wireApi: 'chat' },
      expectedUrl: 'https://huggingface.co/api/whoami-v2',
      status: 401,
    },
  ];

  for (const tc of cases) {
    const seen = [];
    const bad = await verifyAuthenticatedKeyEndpoint({
      baseUrl: tc.baseUrl,
      apiKey: 'bad-key-123456',
      provider: tc.provider,
      fetchImpl: async (url) => {
        seen.push(String(url));
        return new Response('nope', { status: tc.status });
      },
    });
    assert.equal(bad.checked, true, tc.name);
    assert.equal(bad.ok, false, tc.name);
    assert.equal(bad.status, tc.status, tc.name);
    assert.deepEqual(seen, [tc.expectedUrl], tc.name);

    const good = await verifyAuthenticatedKeyEndpoint({
      baseUrl: tc.baseUrl,
      apiKey: 'good-key-123456',
      provider: tc.provider,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    assert.equal(good.checked, true, tc.name);
    assert.equal(good.ok, true, tc.name);
  }

  // Loopback mocks must never be intercepted
  const local = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'http://127.0.0.1:4000/v1',
    apiKey: 'sk-local-123456',
    provider: { cli: 'auto', wireApi: 'chat' },
    fetchImpl: async () => {
      throw new Error('Should not probe loopback');
    },
  });
  assert.equal(local.checked, false);
});

test('app_test_key rejects invalid keys even when public /models returns HTTP 200', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-auth-keytest-'));
  const prevNoSync = process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = '1';
  const origFetch = globalThis.fetch;

  let authOk = false;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (
      u === 'https://opencode.ai/console/api/v2/me' ||
      u === 'https://opencode.ai/inference/go/v1/usage' ||
      u === 'https://openrouter.ai/api/v1/auth/key' ||
      u === 'https://huggingface.co/api/whoami-v2'
    ) {
      return authOk
        ? new Response(
            JSON.stringify(
              u.endsWith('/usage')
                ? { usage: { rolling: { status: 'ok', percent: 10 } } }
                : { data: { limit: 100, usage: 5, limit_remaining: 95 } },
            ),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        : new Response('unauthorized', { status: 401 });
    }
    // Public /models returns 200 regardless of key validity
    return new Response(JSON.stringify({ data: [{ id: 'model-a', type: 'chat' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  let providerBalanceCacheRef = null;
  try {
    const { server, store, providerBalanceCache } = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
    providerBalanceCacheRef = providerBalanceCache;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-ui', version: '1.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    for (const templateId of ['opencode-zen', 'opencode', 'openrouter', 'huggingface']) {
      const prov = await store.addProvider({ templateId, name: `Test ${templateId}` });
      await store.addKey(prov.id, { label: 'K1', secret: 'oc_sk_invalid_1234567890' });
      const keyId = store.secrets.keys[prov.id][0].id;

      authOk = false;
      const badRes = await client.callTool({ name: 'app_test_key', arguments: { providerId: prov.id, keyId } });
      assert.equal(badRes.structuredContent.ok, false, `${templateId} must fail on 401`);
      assert.equal(badRes.structuredContent.keys[prov.id][0].status, 'invalid', `${templateId} key must be marked invalid`);

      authOk = true;
      const okRes = await client.callTool({ name: 'app_test_key', arguments: { providerId: prov.id, keyId } });
      assert.equal(okRes.structuredContent.ok, true, `${templateId} must pass on 200`);
      assert.equal(okRes.structuredContent.keys[prov.id][0].status, 'healthy', `${templateId} key must be marked healthy`);
    }

    await client.close();
  } finally {
    await providerBalanceCacheRef?.flush?.();
    globalThis.fetch = origFetch;
    if (prevNoSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
    else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = prevNoSync;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
});

test('fetchHttpModels and verifyAuthenticatedKeyEndpoint do not retry HTTP 429 responses', async () => {
  let modelCalls = 0;
  const mRes = await fetchHttpModels({
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-test-429',
    fetchImpl: async () => {
      modelCalls++;
      return new Response('rate limited', { status: 429 });
    },
  });
  assert.equal(mRes.ok, false);
  assert.equal(mRes.status, 429);
  assert.equal(modelCalls, 1);

  let authCalls = 0;
  const aRes = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-429',
    fetchImpl: async () => {
      authCalls++;
      return new Response('rate limited', { status: 429 });
    },
  });
  assert.equal(aRes.checked, true);
  assert.equal(aRes.ok, false);
  assert.equal(aRes.status, 429);
  assert.equal(authCalls, 1);
});

test('Round 6 catalog security: SSRF/file:// blocked, FQDN dot normalized, OpenRouter HTTPS-only, and CLI parsers hardened', async () => {
  // 1. SSRF and non-HTTP schemes rejected before fetch
  let called = false;
  const ssrfRes = await fetchHttpModels({
    baseUrl: 'http://169.254.169.254/latest/meta-data',
    apiKey: 'sk-test-123456',
    fetchImpl: async () => {
      called = true;
      return new Response('{"data":[]}', { status: 200 });
    },
  });
  assert.equal(ssrfRes.ok, false);
  assert.equal(called, false);
  assert.equal(normalizeBaseUrl('file:///etc/passwd', 'chat'), '');
  assert.equal(normalizeBaseUrl('http://user:pass@example.com/v1', 'chat'), '');

  // 2. Trailing FQDN dot does not bypass auth verification or OpenCode Zen routing
  const dotVerify = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://opencode.ai./inference/go/v1',
    apiKey: 'oc_sk_invalid_123456',
    fetchImpl: async () => new Response('unauthorized', { status: 401 }),
  });
  assert.equal(dotVerify.checked, true);
  assert.equal(dotVerify.ok, false);

  let openRouterProbeUrl = '';
  await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'http://openrouter.ai:8080/api/v1',
    apiKey: 'sk-or-test-123456',
    fetchImpl: async (u) => {
      openRouterProbeUrl = String(u);
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(openRouterProbeUrl, 'https://openrouter.ai/api/v1/auth/key');

  // 3. CLI model output parsers handle parentheses, log-prefixed JSON, and reject URLs/paths
  assert.deepEqual(parseAgyModelsOutput('Claude Opus 5.5 (thinking)   high quality'), ['Claude Opus 5.5 (thinking)']);
  assert.deepEqual(parseAgyModelsOutput('[INFO] querying\n{"models":["m1","m2"]}'), ['m1', 'm2']);
  assert.deepEqual(
    parseOpencodeModelsOutput('https://opencode.ai/docs\n/usr/local/bin/opencode\nopencode-go/deepseek-v4'),
    ['opencode-go/deepseek-v4'],
  );
});

test('http-runner attaches x-opencode-session and User-Agent for OpenCode Go/Zen inference and supports Go Gemini fallback URL', async () => {
  assert.equal(
    resolveGeminiFallbackBaseUrl('https://opencode.ai/inference/go/openai/v1'),
    'https://opencode.ai/inference/go/google',
  );
  assert.equal(
    resolveGeminiFallbackBaseUrl('https://opencode.ai/inference/openai/v1'),
    'https://opencode.ai/inference/google',
  );
  assert.deepEqual(
    buildOpencodeSessionHeaders({ url: 'https://api.openai.com/v1/chat/completions', prompt: 'hi' }),
    {},
  );
  assert.deepEqual(
    buildOpencodeSessionHeaders({ url: 'https://opencode.ai/inference/go/v1/usage', prompt: 'hi' }),
    {},
  );

  const seenHeaders = [];
  const fetchImpl = async (_url, init) => {
    seenHeaders.push({ ...(init?.headers || {}) });
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  // OpenCode Go inference receives derived x-opencode-session + User-Agent
  const res1 = await runHttpTask({
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    wireApi: 'chat',
    apiKey: 'oc_sk_runner_test_111111',
    model: 'deepseek-v4.1-flash',
    prompt: 'Explain the bug',
    fetchImpl,
  });
  assert.equal(res1.ok, true, res1.error);
  assert.match(seenHeaders[0]['x-opencode-session'], /^ses_[0-9a-f]{24}$/u);
  assert.ok(seenHeaders[0]['User-Agent']);

  // Explicit sessionId is honored on OpenCode Zen
  const res2 = await runHttpTask({
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    wireApi: 'chat',
    apiKey: 'oc_sk_runner_test_222222',
    model: 'deepseek-v4.1-flash',
    prompt: 'Explain the bug',
    sessionId: 'ses_explicit_runner_99',
    fetchImpl,
  });
  assert.equal(res2.ok, true, res2.error);
  assert.equal(seenHeaders[1]['x-opencode-session'], 'ses_explicit_runner_99');

  // Non-OpenCode host does NOT receive x-opencode-session
  const res3 = await runHttpTask({
    baseUrl: 'https://other-provider.example.com/v1',
    wireApi: 'chat',
    apiKey: 'sk-other-111111',
    model: 'gpt-x',
    prompt: 'hi',
    sessionId: 'ses_should_not_send',
    fetchImpl,
  });
  assert.equal(res3.ok, true, res3.error);
  assert.equal('x-opencode-session' in seenHeaders[2], false);
});
