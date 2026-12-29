import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildDirectModelCatalog, createModelSchedulerLlmAdapter } from '#dsh/host/llm-adapter.mjs';
import { ModelSchedulerService } from '#dsh/host/service.mjs';
import { buildChatStreamRequest, parseSseLines, streamWireProvider } from '#dsh/llm-stream.mjs';

async function collectChunks(gen) {
  const out = [];
  for await (const c of gen) out.push(c);
  return out;
}

test('P1-6: buildChatStreamRequest echoes reasoning_content on assistant tool_calls after last user message only', () => {
  const req = buildChatStreamRequest({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds-test',
    model: 'deepseek-reasoner',
    effort: 'high',
    options: {
      messages: [
        { role: 'user', content: 'first' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'old thought' },
            { type: 'tool-call', id: 'c0', name: 'ls', arguments: '{}' },
          ],
        },
        { role: 'tool', toolCallId: 'c0', content: 'ok' },
        { role: 'user', content: 'second' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'current thought' },
            { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"a.js"}' },
          ],
        },
        { role: 'tool', toolCallId: 'c1', content: 'contents' },
      ],
    },
  });

  const assistants = req.body.messages.filter((m) => m.role === 'assistant');
  assert.equal(assistants.length, 2);
  assert.equal(assistants[0].reasoning_content, undefined);
  assert.equal(assistants[1].reasoning_content, 'current thought');
});

test('P1-6: parseSseLines invokes onActivity for keep-alive comments', async () => {
  const encoder = new TextEncoder();
  let ticks = 0;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(': keep-alive\n\n'));
      controller.enqueue(encoder.encode('data: {"ok":true}\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  const lines = [];
  for await (const l of parseSseLines(stream, undefined, { onActivity: () => { ticks += 1; } })) {
    lines.push(l);
  }
  assert.deepEqual(lines, ['{"ok":true}']);
  assert.ok(ticks >= 1);
});

test('P1-6: streamWireProvider retries once with thinking params stripped on 400 rejection', async () => {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      return new Response(
        JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };

  const chunks = await collectChunks(
    streamWireProvider({
      provider: { wireApi: 'chat' },
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-test',
      model: 'custom-model',
      effort: 'high',
      options: { messages: [{ role: 'user', content: 'hi' }] },
      fetchImpl,
    }),
  );
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].reasoning_effort, 'high');
  assert.equal(bodies[1].reasoning_effort, undefined);
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'recovered'));
});

test('P1-7: buildDirectModelCatalog hides restricted PackyCode groups and non-dsh/opencode subscription providers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-dsh-cat-'));
  const service = new ModelSchedulerService({ dataDir: dir, hostProfile: 'web' });
  await service.init();
  t.after(async () => {
    await service.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  const restricted = await service.store.addProvider({
    name: 'PackyCC',
    templateId: 'packycode-claude',
    baseUrl: 'https://cf.api.fan',
    tokenGroup: 'cc',
    wireApi: 'anthropic',
  });
  await service.store.updateProvider(restricted.id, { selectedModels: ['claude-sonnet-4-5'] });
  await service.store.addKey(restricted.id, { label: 'cc1', secret: 'sk-packy-cc-1111111', tokenGroup: 'cc' });

  const okProv = await service.store.addProvider({
    name: 'CustomOK',
    templateId: 'custom',
    baseUrl: 'https://relay.example.com/v1',
    wireApi: 'chat',
  });
  await service.store.updateProvider(okProv.id, { selectedModels: ['my-model'] });
  await service.store.addKey(okProv.id, { label: 'ok1', secret: 'sk-ok-111111111111' });

  const catalog = buildDirectModelCatalog({
    providers: {
      [restricted.id]: { ...service.store.config.providers[restricted.id], selectedModels: ['claude-sonnet-4-5'] },
      codexSub: {
        id: 'codexSub',
        name: 'CodexSub',
        kind: 'subscription',
        cli: 'codex',
        enabled: true,
        baseUrl: 'https://api.openai.com/v1',
        wireApi: 'responses',
        selectedModels: ['gpt-5'],
      },
      [okProv.id]: { ...service.store.config.providers[okProv.id], selectedModels: ['my-model'] },
    },
    routing: {
      workflowEnabled: false,
      direct: [
        { id: 'd1', providerId: restricted.id, model: 'claude-sonnet-4-5', label: 'CC', enabled: true },
        { id: 'd2', providerId: 'codexSub', model: 'gpt-5', label: 'CodexSub', enabled: true },
        { id: 'd3', providerId: okProv.id, model: 'my-model', label: 'OK', enabled: true },
      ],
    },
  });
  const ids = catalog.map((m) => m.id);
  assert.ok(!ids.some((id) => id.includes('claude-sonnet-4-5')));
  assert.ok(!ids.some((id) => id.includes('gpt-5')));
  assert.ok(ids.some((id) => id.includes('my-model')));
  const adapter = createModelSchedulerLlmAdapter({ service, store: service.store });
  assert.ok(adapter);
});
