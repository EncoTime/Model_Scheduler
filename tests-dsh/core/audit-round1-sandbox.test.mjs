import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildAnthropicStreamRequest,
  buildChatStreamRequest,
  streamWireProvider,
} from '#dsh/llm-stream.mjs';
import { resolveDirectFailoverChain } from '#dsh/host/llm-adapter.mjs';

function makeSseResponse(events, contentType = 'text/event-stream') {
  const payload = events.map((e) => (typeof e === 'string' ? e : `data: ${JSON.stringify(e)}\n\n`)).join('');
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': contentType } });
}

test('R1 DSH llm-stream: DeepSeek assistant tool_calls always include reasoning_content after last user msg', () => {
  const req = buildChatStreamRequest({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds-test-0000000000001',
    model: 'deepseek-reasoner',
    options: {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'tc_1', name: 'read_file', arguments: '{"path":"a"}' }],
        },
        { role: 'tool', toolCallId: 'tc_1', content: [{ type: 'text', text: 'ok' }] },
      ],
    },
  });
  const parsed = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  const assistantMsg = parsed.messages.find((m) => m.role === 'assistant');
  assert.ok(assistantMsg);
  assert.equal(assistantMsg.reasoning_content, '');
});

test('R1 DSH llm-stream: Anthropic sends x-api-key only and omits thinking when tool_use lacks preserved signature', () => {
  const req = buildAnthropicStreamRequest({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant-test-0000000000001',
    model: 'claude-sonnet-4-5',
    effort: 'high',
    options: {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'check' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'toolu_no_sig_r1', name: 'ls', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 'toolu_no_sig_r1', content: [{ type: 'text', text: 'done' }] },
      ],
    },
  });
  assert.equal(req.headers['x-api-key'], 'sk-ant-test-0000000000001');
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.headers.Authorization, undefined);
  const parsed = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  assert.equal(parsed.thinking, undefined);
});

test('R1 DSH llm-stream: Anthropic redacted_thinking is not emitted as text', async () => {
  const chunks = [];
  for await (const c of streamWireProvider({
    provider: { id: 'ant', baseUrl: 'https://api.anthropic.com/v1', wireApi: 'anthropic' },
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant-test-0000000000002',
    model: 'claude-sonnet-4-5',
    fetchImpl: async () =>
      makeSseResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"opaque"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hello"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    options: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
  })) {
    chunks.push(c);
  }
  const texts = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
  assert.equal(texts, 'hello');
  assert.equal(texts.includes('opaque'), false);
});

test('R1 DSH llm-stream: Chat SSE without tc.index allocates separate tool slots by tc.id', async () => {
  const chunks = [];
  for await (const c of streamWireProvider({
    provider: { id: 'oa', baseUrl: 'https://api.openai.com/v1', wireApi: 'openai' },
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-oa-test-0000000000001',
    model: 'gpt-4o-mini',
    fetchImpl: async () =>
      makeSseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'tool_a', arguments: '{"x":1}' } }],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ id: 'call_b', type: 'function', function: { name: 'tool_b', arguments: '{"y":2}' } }],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        'data: [DONE]\n\n',
      ]),
    options: { messages: [{ role: 'user', content: [{ type: 'text', text: 'run' }] }] },
  })) {
    chunks.push(c);
  }
  const calls = chunks.filter((c) => c.type === 'tool-call' || c.type === 'tool-call-end' || (c.type === 'finish' && c.toolCalls));
  const names = [];
  for (const c of chunks) {
    if (c.type === 'tool-call-start' || c.type === 'tool-call') names.push(c.toolName || c.name);
    if (c.name) names.push(c.name);
  }
  assert.ok(names.includes('tool_a') && names.includes('tool_b'), `expected both tool_a and tool_b, got ${JSON.stringify(chunks)}`);
  assert.ok(calls.length >= 1 || names.length >= 2);
});

test('R1 DSH llm-adapter: explicit model inherits label, effort, and quotaGroup from directSlots', () => {
  const chain = resolveDirectFailoverChain('deepseek::deepseek-reasoner', {
    providers: {
      deepseek: { id: 'deepseek', name: 'DeepSeek', kind: 'payg', wireApi: 'chat', baseUrl: 'https://api.deepseek.com/v1', enabled: true },
    },
    routing: {
      direct: [
        {
          providerId: 'deepseek',
          model: 'deepseek-reasoner',
          label: 'DS Reasoner Custom',
          effort: 'high',
          quotaGroup: 'ds-vip',
          enabled: true,
        },
      ],
    },
  });
  assert.equal(chain.length, 1);
  assert.equal(chain[0].label, 'DS Reasoner Custom');
  assert.equal(chain[0].effort, 'high');
  assert.equal(chain[0].quotaGroup, 'ds-vip');
});
