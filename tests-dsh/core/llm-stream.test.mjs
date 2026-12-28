import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildAnthropicStreamRequest,
  buildChatStreamRequest,
  buildGeminiStreamRequest,
  buildResponsesStreamRequest,
  getDshAttributionHeaders,
  parseSseLines,
  streamWireProvider,
} from '#dsh/llm-stream.mjs';

function makeSseResponse(events, { status = 200, headers = {} } = {}) {
  const payload = events.map((ev) => (typeof ev === 'string' ? ev : `data: ${JSON.stringify(ev)}\n\n`)).join('');
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      // Split arbitrarily across chunk boundaries to test buffering
      const bytes = encoder.encode(payload);
      const mid = Math.max(1, Math.floor(bytes.length / 2));
      controller.enqueue(bytes.slice(0, mid));
      controller.enqueue(bytes.slice(mid));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream', ...headers },
  });
}

async function collectChunks(gen) {
  const out = [];
  for await (const c of gen) out.push(c);
  return out;
}

test('getDshAttributionHeaders formats standard DSH user-agent and validated suffix', () => {
  const plain = getDshAttributionHeaders({ version: '0.4.0-rc.1', env: {} });
  assert.equal(plain['user-agent'], 'deepseek-harness/0.4.0-rc.1 (+https://github.com/deepseek-ai/deepseek-harness)');

  const withSuffix = getDshAttributionHeaders({
    version: '0.4.0-rc.1',
    env: { DSH_USER_AGENT_SUFFIX: 'dsh-profile/desktop' },
  });
  assert.equal(
    withSuffix['user-agent'],
    'deepseek-harness/0.4.0-rc.1 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/desktop',
  );
});

test('parseSseLines handles CRLF, comments, multi-line data, and [DONE]', async () => {
  const encoder = new TextEncoder();
  const raw = ': keepalive\r\ndata: {"a":1}\r\n\r\ndata: line1\ndata: line2\n\ndata: [DONE]\n\ndata: ignored\n\n';
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(raw));
      controller.close();
    },
  });
  const lines = [];
  for await (const l of parseSseLines(stream)) lines.push(l);
  assert.deepEqual(lines, ['{"a":1}', 'line1\nline2']);
});

test('streamWireProvider translates OpenAI chat SSE with reasoning, text, tool calls, usage, and attribution', async () => {
  let seenHeaders = null;
  let seenUrl = '';
  const fetchImpl = async (url, init) => {
    seenUrl = url;
    seenHeaders = init.headers;
    return makeSseResponse([
      { choices: [{ delta: { reasoning_content: 'think ' } }] },
      { choices: [{ delta: { content: 'Hello ' } }] },
      { choices: [{ delta: { content: 'world' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"/a.js"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 5 } } },
      'data: [DONE]\n\n',
    ]);
  };

  const chunks = await collectChunks(
    streamWireProvider({
      provider: { wireApi: 'chat' },
      baseUrl: 'https://example.com',
      apiKey: 'sk-test-secret',
      model: 'gpt-4o',
      options: {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
      },
      fetchImpl,
    }),
  );

  assert.equal(seenUrl, 'https://example.com/v1/chat/completions');
  assert.match(seenHeaders['user-agent'], /^deepseek-harness\//);
  assert.equal(seenHeaders.authorization, 'Bearer sk-test-secret');

  assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === 'think '));
  assert.deepEqual(
    chunks.filter((c) => c.type === 'text-delta').map((c) => c.text),
    ['Hello ', 'world'],
  );
  const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call');
  assert.deepEqual(toolEnd?.block, {
    type: 'tool-call',
    id: 'call_1',
    name: 'read_file',
    arguments: '{"path":"/a.js"}',
  });
  const usageChunk = chunks.find((c) => c.type === 'usage');
  assert.deepEqual(usageChunk?.usage, {
    inputTokens: 60,
    outputTokens: 20,
    totalTokens: 120,
    cacheReadTokens: 40,
    reasoningTokens: 5,
  });
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
});

test('streamWireProvider translates OpenAI responses SSE', async () => {
  const fetchImpl = async () =>
    makeSseResponse([
      { type: 'response.reasoning_summary_text.delta', delta: 'plan' },
      { type: 'response.output_text.delta', delta: 'Answer' },
      { type: 'response.output_item.added', item: { id: 'item_1', call_id: 'fc_1', type: 'function_call', name: 'ping' } },
      { type: 'response.function_call_arguments.delta', item_id: 'item_1', delta: '{"ok":' },
      { type: 'response.function_call_arguments.delta', item_id: 'item_1', delta: 'true}' },
      { type: 'response.completed', response: { usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 } } },
    ]);

  const chunks = await collectChunks(
    streamWireProvider({
      provider: { wireApi: 'responses' },
      baseUrl: 'https://example.com/v1',
      apiKey: 'sk-r',
      model: 'gpt-5',
      options: { messages: [{ role: 'user', content: 'hi' }] },
      fetchImpl,
    }),
  );

  assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === 'plan'));
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'Answer'));
  const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call');
  assert.equal(toolEnd?.block.id, 'fc_1');
  assert.equal(toolEnd?.block.arguments, '{"ok":true}');
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
});

test('streamWireProvider translates Anthropic messages SSE', async () => {
  const req = buildAnthropicStreamRequest({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant',
    model: 'claude-3-7-sonnet',
    options: { system: 'sys', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(req.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(req.headers['anthropic-version'], '2023-06-01');
  assert.equal(req.headers['x-api-key'], 'sk-ant');

  const fetchImpl = async () =>
    makeSseResponse([
      { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 0, cache_read_input_tokens: 10 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done.' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } },
      { type: 'message_stop' },
    ]);

  const chunks = await collectChunks(
    streamWireProvider({
      provider: { wireApi: 'anthropic' },
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant',
      model: 'claude-3-7-sonnet',
      options: { messages: [{ role: 'user', content: 'hi' }] },
      fetchImpl,
    }),
  );

  assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === 'hmm'));
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'Done.'));
  const usageChunk = chunks.find((c) => c.type === 'usage');
  assert.equal(usageChunk?.usage.inputTokens, 50);
  assert.equal(usageChunk?.usage.outputTokens, 12);
  assert.equal(usageChunk?.usage.cacheReadTokens, 10);
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
});

test('streamWireProvider translates Gemini SSE with thoughts and functionCall', async () => {
  const req = buildGeminiStreamRequest({
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'gk-test',
    model: 'gemini-2.5-pro',
    options: { messages: [{ role: 'user', content: 'hello' }] },
  });
  assert.match(req.url, /\/v1beta\/models\/gemini-2\.5-pro:streamGenerateContent\?alt=sse$/);
  assert.equal(req.headers['x-goog-api-key'], 'gk-test');

  const fetchImpl = async () =>
    makeSseResponse([
      { candidates: [{ content: { parts: [{ text: 'reasoning', thought: true }, { text: 'Hi!' }] } }] },
      {
        candidates: [{ content: { parts: [{ functionCall: { name: 'lookup', args: { q: 'dsh' } } }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 8, totalTokenCount: 33 },
      },
    ]);

  const chunks = await collectChunks(
    streamWireProvider({
      provider: { wireApi: 'gemini' },
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'gk-test',
      model: 'gemini-2.5-pro',
      options: { messages: [{ role: 'user', content: 'hello' }] },
      fetchImpl,
    }),
  );

  assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === 'reasoning'));
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'Hi!'));
  const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call');
  assert.equal(toolEnd?.block.name, 'lookup');
  assert.equal(toolEnd?.block.arguments, '{"q":"dsh"}');
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
});

test('streamWireProvider surfaces HTTP 429 with retryAfterMs and redacts secrets', async () => {
  const secret = 'sk-super-secret-value-12345';
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: { message: `Rate limited for key ${secret}` } }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '7' },
    });

  await assert.rejects(
    async () => {
      await collectChunks(
        streamWireProvider({
          provider: { wireApi: 'chat' },
          baseUrl: 'https://example.com',
          apiKey: secret,
          model: 'gpt-4o',
          options: { messages: [{ role: 'user', content: 'hi' }] },
          secrets: [secret],
          fetchImpl,
        }),
      );
    },
    (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.code, 'RATE_LIMIT');
      assert.equal(err.providerRetryAfterMs, 7000);
      assert.equal(err.afterOutput, false);
      assert.ok(!err.message.includes(secret), 'error message must redact secret');
      return true;
    },
  );
});

test('buildChatStreamRequest and buildResponsesStreamRequest project tool results', () => {
  const chatReq = buildChatStreamRequest({
    baseUrl: 'https://relay.example.com',
    apiKey: 'k1',
    model: 'm1',
    options: {
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'fn', arguments: '{"x":1}' }] },
        { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
      ],
    },
  });
  assert.equal(chatReq.body.messages[0].tool_calls[0].id, 'c1');
  assert.equal(chatReq.body.messages[1].role, 'tool');
  assert.equal(chatReq.body.messages[1].tool_call_id, 'c1');

  const respReq = buildResponsesStreamRequest({
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'k1',
    model: 'm2',
    options: {
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'fn2', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'c2', content: 'done' },
      ],
    },
  });
  assert.equal(respReq.body.input[0].type, 'function_call');
  assert.equal(respReq.body.input[1].type, 'function_call_output');
});

test('llm-stream avoids double /v1beta, enforces redirect:error, and propagates SSE abort error', async () => {
  const gReq = buildGeminiStreamRequest({
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/',
    apiKey: 'gk-test',
    model: 'gemini-2.5-pro',
    options: { messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(gReq.url.includes('/v1beta/v1beta'), false);
  assert.match(gReq.url, /\/v1beta\/models\/gemini-2\.5-pro:streamGenerateContent\?alt=sse$/);

  let seenRedirect = '';
  const fetchAborted = async (_url, init) => {
    seenRedirect = init?.redirect || '';
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
        controller.error(new DOMException('stream aborted', 'AbortError'));
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  await assert.rejects(
    async () => {
      await collectChunks(
        streamWireProvider({
          provider: { wireApi: 'chat' },
          baseUrl: 'https://example.com',
          apiKey: 'sk-test',
          model: 'gpt-4o',
          options: { messages: [{ role: 'user', content: 'hi' }] },
          fetchImpl: fetchAborted,
        }),
      );
    },
    (err) => err?.name === 'AbortError' || /abort/iu.test(err?.message || ''),
  );
  assert.equal(seenRedirect, 'error');
});
