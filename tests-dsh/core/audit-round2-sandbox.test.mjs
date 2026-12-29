import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelSchedulerHostService } from '#core/host-service.mjs';
import { isThinkingParamRejection } from '#core/runners/http-runner.mjs';
import { createModelSchedulerLlmAdapter } from '#dsh/host/llm-adapter.mjs';
import { ModelSchedulerService as DshService } from '#dsh/host/service.mjs';
import {
  buildAnthropicStreamRequest,
  buildGeminiStreamRequest,
  streamWireProvider,
} from '#dsh/llm-stream.mjs';
import { ReleaseChecker as DshReleaseChecker } from '#dsh/release-check.mjs';
import { SchedulerStore as DshStore } from '#dsh/store.mjs';

test('R2-P1-5: DSH native failover cooldown uses 2-arg setProviderCooldown with exhausted status and retry-after', async () => {
  const store = new DshStore('/nonexistent-unused');
  store.config = {
    providers: {
      dsh: { id: 'dsh', name: 'DSH', kind: 'subscription', cli: 'dsh', enabled: true, defaultModel: 'deepseek-reasoner' },
    },
    routing: {
      workflowEnabled: false,
      direct: [{ providerId: 'dsh', label: 'DSH', model: 'deepseek-reasoner', enabled: true }],
    },
    failover: { rateLimitCooldownSec: 60, quotaExhaustedCooldownSec: 1800, maxProviderSwitches: 3, maxKeyRetriesPerProvider: 1 },
  };
  store.secrets = { keys: {}, balanceAuth: {} };
  const fakeLlm = {
    listProviders: () => [{ id: 'deepseek-account' }],
    async *stream() {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { code: 'QUOTA_EXHAUSTED', status: 402, message: 'insufficient_quota: balance depleted' },
        },
      };
    },
  };
  const adapter = createModelSchedulerLlmAdapter({ store, reloadAndSync: async () => {} }, () => fakeLlm);
  for await (const _ of adapter.stream({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] })) {
    // consume stream
  }
  const cd = store.getProviderCooldown('dsh:deepseek-reasoner');
  assert.ok(cd);
  assert.equal(cd.status, 'exhausted');
  assert.ok(cd.reason.length > 0);
  const ttlSec = Math.round((Date.parse(cd.until) - Date.now()) / 1000);
  assert.ok(ttlSec >= 1700, `expected ~1800s exhausted TTL, got ${ttlSec}s`);
});

test('R2-P1-6: DSH ReleaseChecker.clearCache preserves valid idle status and job object across reset', async () => {
  const checker = new DshReleaseChecker({
    currentVersion: '3.0.2',
    store: { config: { updater: { repo: 'owner/fork', channel: 'stable' } } },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v3.1.0',
          html_url: 'https://github.com/owner/fork/releases/tag/v3.1.0',
          assets: [],
        }),
        { status: 200 },
      ),
  });
  ModelSchedulerHostService.prototype._resetReleaseCheckerCache.call({ releaseChecker: checker });
  const checked = await checker.check();
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.job.state, 'idle');
  const started = checker.startUpdate();
  assert.equal(started.job.state, 'running');
});

test('R2-P1-7: Anthropic stream strips temperature !== 1 when thinking is enabled and matches error fallback', () => {
  const req = buildAnthropicStreamRequest({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant-test-0000000000001',
    model: 'claude-sonnet-4-6',
    options: { temperature: 0.7, messages: [{ role: 'user', content: 'hi' }] },
    effort: 'high',
  });
  assert.equal(req.body.temperature, undefined);
  assert.ok(req.body.thinking);
  assert.equal(
    isThinkingParamRejection(400, '`temperature` may only be set to 1 when thinking is enabled.'),
    true,
  );
});

test('R2-P1-8: Gemini SSE preserves thoughtSignature and replays it on subsequent functionCall part', async () => {
  const sseBody =
    'data: ' +
    JSON.stringify({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              { thought: true, text: 'Checking file.' },
              {
                functionCall: { id: 'gcall_r2_sig', name: 'read_file', args: { path: 'app.js' } },
                thoughtSignature: 'EosBCogB_sig_r2_xyz',
              },
            ],
          },
          finishReason: 'STOP',
        },
      ],
    }) +
    '\n\n';
  const toolCalls = [];
  for await (const c of streamWireProvider({
    provider: { id: 'gemini', wireApi: 'gemini' },
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKey: 'AIza-test-r2',
    model: 'gemini-3.1-pro-preview',
    options: { messages: [{ role: 'user', content: 'Inspect app.js' }] },
    effort: 'high',
    fetchImpl: async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })) {
    if (c.type === 'block-end' && c.block?.type === 'tool-call') toolCalls.push(c.block);
  }
  const nextReq = buildGeminiStreamRequest({
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKey: 'AIza-test-r2',
    model: 'gemini-3.1-pro-preview',
    options: {
      messages: [
        { role: 'user', content: 'Inspect app.js' },
        { role: 'assistant', content: toolCalls },
        { role: 'tool', toolCallId: toolCalls[0].id, content: 'ok' },
      ],
    },
    effort: 'high',
  });
  const modelPart = nextReq.body.contents.find((c) => c.role === 'model').parts[0];
  assert.equal(modelPart.thoughtSignature, 'EosBCogB_sig_r2_xyz');
});

test('R2-P1-9: DSH _getRoutingSummaryExtras defers workflow planLine to host-service so [http-only] is preserved', () => {
  const svc = Object.create(DshService.prototype);
  svc.dshQuotaCache = { getCached: () => null };
  const extras = svc._getRoutingSummaryExtras(
    {
      triggerMode: 'keywords',
      triggers: { keywords: ['Model Scheduler'] },
      providers: { gemini: { id: 'gemini', name: 'Gemini', kind: 'payg', wireApi: 'gemini', enabled: true } },
      routing: {
        workflowEnabled: true,
        planMode: 'serial',
        planConcurrency: 1,
        implementMode: 'serial',
        implementConcurrency: 1,
        plan: [{ providerId: 'gemini', label: 'Gemini Plan', model: 'gemini-3.1-pro-preview', enabled: true }],
        implement: [],
        direct: [],
      },
    },
    (stage) => (stage === 'plan' ? [{ order: 1, label: 'Gemini Plan', httpOnly: true }] : []),
  );
  assert.equal(extras.planLine, undefined);
});

test('R2-P2: Anthropic redacted_thinking keeps visible block indices contiguous starting at 0', async () => {
  const sseBody = [
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"opaque"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hi"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');
  const starts = [];
  for await (const c of streamWireProvider({
    provider: { id: 'ant', wireApi: 'anthropic' },
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant-test-r2-p2',
    model: 'claude-sonnet-4-6',
    options: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl: async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })) {
    if (c.type === 'block-start') starts.push(c.index);
  }
  assert.deepEqual(starts, [0]);
});
