import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildColabTraceRecord,
  buildPolicyTraceRecord,
  computeCacheHitRate,
  computeReasoningRatio,
  computeTokensPerSec,
  computeWastedUsage,
  normalizeTraceUsage,
  sanitizeRequestId,
} from '#core/shared/trace-metrics.mjs';
import { buildWorkflowTokenEvent } from '#core/token-stats.mjs';
import { groupRunsIntoTasks } from '#ui/run-groups.js';
import { runHttpTask } from '#core/runners/http-runner.mjs';
import { buildDiagnosticsReport } from '#core/diagnostics.mjs';
import { buildChatRunRecord } from '#direct-gateway/routing-extension.mjs';
import { createI18n, CORE_MESSAGES, SUPPORTED_LANGUAGES } from '#ui/i18n.js';
import { ModelRouter } from '#core/router.mjs';

test('normalizeTraceUsage normalizes 5 fields across wire APIs and rejects empty/invalid inputs', () => {
  assert.equal(normalizeTraceUsage(null), null);
  assert.equal(normalizeTraceUsage({}), null);
  assert.equal(normalizeTraceUsage([]), null);

  assert.deepEqual(
    normalizeTraceUsage({
      prompt_tokens: 1000,
      completion_tokens: 250,
      prompt_tokens_details: { cached_tokens: 600, cache_creation_tokens: 100 },
      completion_tokens_details: { reasoning_tokens: 150 },
    }),
    {
      input_tokens: 1000,
      output_tokens: 250,
      cache_read_input_tokens: 600,
      cache_creation_input_tokens: 100,
      reasoning_tokens: 150,
    },
  );

  assert.deepEqual(
    normalizeTraceUsage({
      input_tokens: -5,
      output_tokens: '120',
      cache_read_input_tokens: Number.NaN,
      cache_creation_input_tokens: 20.6,
      reasoning_tokens: 40,
    }),
    {
      input_tokens: 0,
      output_tokens: 120,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 21,
      reasoning_tokens: 40,
    },
  );
});

test('computeTokensPerSec, computeCacheHitRate, and computeReasoningRatio handle edge cases accurately', () => {
  assert.equal(computeTokensPerSec({ outputTokens: 100, durationMs: 2000 }), 50);
  assert.equal(computeTokensPerSec({ outputTokens: 100, durationMs: 2000, ttfbMs: 1000 }), 100);
  assert.equal(computeTokensPerSec({ outputTokens: 100, durationMs: 2000, ttfbMs: 2500 }), 50);
  assert.equal(computeTokensPerSec({ outputTokens: 0, durationMs: 1000 }), null);
  assert.equal(computeTokensPerSec({ outputTokens: 100, durationMs: 0 }), null);
  assert.equal(computeTokensPerSec({ outputTokens: Number.NaN, durationMs: 1000 }), null);

  assert.equal(computeCacheHitRate({ inputTokens: 1000, cacheReadTokens: 750 }), 0.75);
  assert.equal(computeCacheHitRate({ inputTokens: 100, cacheReadTokens: 250 }), 1);
  assert.equal(computeCacheHitRate({ inputTokens: 100, cacheReadTokens: 0 }), 0);
  assert.equal(computeCacheHitRate({ inputTokens: 0, cacheReadTokens: 100 }), null);

  assert.equal(computeReasoningRatio({ outputTokens: 500, reasoningTokens: 350 }), 0.7);
  assert.equal(computeReasoningRatio({ outputTokens: 200, reasoningTokens: 0 }), 0);
  assert.equal(computeReasoningRatio({ outputTokens: 0, reasoningTokens: 50 }), null);
});

test('computeWastedUsage sums non-winning attempts and returns null when zero waste', () => {
  assert.equal(computeWastedUsage([]), null);
  assert.equal(
    computeWastedUsage([{ outcome: 'succeeded', usage: { input_tokens: 100, output_tokens: 50 } }]),
    null,
  );

  const wasted = computeWastedUsage([
    { outcome: 'failed', usage: { input_tokens: 300, output_tokens: 40, cache_read_input_tokens: 100 } },
    { outcome: 'cancelled_by_race', usage: { input_tokens: 200, output_tokens: 80, reasoning_tokens: 50 } },
    { outcome: 'succeeded', usage: { input_tokens: 500, output_tokens: 200 } },
  ]);
  assert.deepEqual(wasted, {
    input_tokens: 500,
    output_tokens: 120,
    total_tokens: 620,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 0,
    reasoning_tokens: 50,
    wastedAttempts: 2,
  });

  // Explicit winnerAttemptIndex overrides outcome heuristic (e.g. ensemble mode)
  const ensembleWaste = computeWastedUsage(
    [
      { outcome: 'succeeded', usage: { input_tokens: 100, output_tokens: 50 } },
      { outcome: 'succeeded', usage: { input_tokens: 150, output_tokens: 75 } },
    ],
    0,
  );
  assert.equal(ensembleWaste.total_tokens, 225);
  assert.equal(ensembleWaste.wastedAttempts, 1);
});

test('sanitizeRequestId strips control chars, caps length, and redacts secret fragments', () => {
  assert.equal(sanitizeRequestId(''), '');
  assert.equal(sanitizeRequestId('  req_123\r\n456  '), 'req_123456');
  assert.equal(sanitizeRequestId('a'.repeat(120)).length, 96);
  assert.equal(sanitizeRequestId('sk-proj-abcdefghijklmnop123456'), '[redacted]');
  assert.equal(sanitizeRequestId('AIzaSyABCDEFGHIJKLMNOPQRSTUV'), '[redacted]');
  // R1-P0-2: Bearer token with space must be redacted BEFORE whitespace stripping
  assert.equal(sanitizeRequestId('Bearer supersecret_token_123456'), '[redacted]');
  // R2-P1-2: Bearer with tab/newline/CR and ya29/github_pat/oc_sk prefixes must be redacted
  assert.equal(sanitizeRequestId('Bearer\tsecret_token_12345678'), '[redacted]');
  assert.equal(sanitizeRequestId('Bearer\nsecret_token_12345678'), '[redacted]');
  assert.equal(sanitizeRequestId('Bearer\r\nsecret_token_12345678'), '[redacted]');
  assert.equal(sanitizeRequestId('req-ya29.a0AfH6SMBx123456789012345'), '[redacted]');
  assert.equal(sanitizeRequestId('req-github_pat_1234567890123456789012'), '[redacted]');
  assert.equal(sanitizeRequestId('req-oc_sk_12345678901234'), '[redacted]');
});

test('createI18n lazy merge matches all 6 core dictionaries and overlays cleanly', () => {
  const i18n = createI18n({
    overlayDicts: {
      zh: { customOverlayKey: '覆盖中文' },
      en: { customOverlayKey: 'Overlay EN' },
    },
  });
  for (const lang of SUPPORTED_LANGUAGES) {
    const sampleKey = Object.keys(CORE_MESSAGES[lang.id])[0];
    assert.equal(i18n.t(lang.id, sampleKey), CORE_MESSAGES[lang.id][sampleKey]);
  }
  assert.equal(i18n.t('zh', 'customOverlayKey'), '覆盖中文');
  assert.equal(i18n.t('en', 'customOverlayKey'), 'Overlay EN');
  assert.equal(i18n.t('fr', 'customOverlayKey'), 'Overlay EN');
  assert.equal(i18n.t('en', 'missing_nonexistent_key'), 'missing_nonexistent_key');
});

test('runHttpTask returns ttfbMs, finishReason, wireApi, and sanitized requestId', async () => {
  const res = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-secret-key-1234567890',
    model: 'gpt-5',
    wireApi: 'chat',
    prompt: 'hello',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'req_abc123\r\n',
          },
        },
      ),
  });
  assert.equal(res.ok, true);
  assert.equal(res.wireApi, 'chat');
  assert.equal(res.finishReason, 'stop');
  assert.equal(res.requestId, 'req_abc123');
  assert.equal(typeof res.ttfbMs, 'number');
  assert.ok(res.ttfbMs >= 0);

  // R1-P1-6: HTTP 200 terminal truncation failure must still return finishReason, usage, ttfbMs, requestId, wireApi
  const trunc = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-secret-key-1234567890',
    model: 'gpt-5',
    wireApi: 'chat',
    prompt: 'hello',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'partial' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 500, completion_tokens: 4096 },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': 'req_trunc_1' } },
      ),
  });
  assert.equal(trunc.ok, false);
  assert.equal(trunc.finishReason, 'length');
  assert.equal(trunc.requestId, 'req_trunc_1');
  assert.equal(trunc.wireApi, 'chat');
  assert.equal(typeof trunc.ttfbMs, 'number');
  assert.equal(trunc.usage?.input_tokens, 500);
  assert.equal(trunc.usage?.output_tokens, 4096);
});

test('buildChatRunRecord and buildDiagnosticsReport preserve Phase 1 telemetry fields and cap 40 runs', () => {
  const chatRec = buildChatRunRecord({
    id: 'chat_t1',
    durationMs: 2000,
    ttfbMs: 500,
    finishReason: 'stop',
    messageCount: 6,
    toolCount: 4,
    promptChars: 12000,
    outputChars: 800,
    usage: { input_tokens: 1000, output_tokens: 300, cache_read_input_tokens: 600, reasoning_tokens: 100 },
    attempts: [
      {
        providerId: 'p1',
        model: 'm1',
        runner: 'http',
        wireApi: 'responses',
        effort: 'high',
        keySlot: 2,
        httpStatus: 429,
        cooldownTriggeredSec: 60,
        outcome: 'failed',
        failureKind: 'rate_limited',
        durationMs: 400,
        usage: { input_tokens: 200, output_tokens: 0 },
      },
      {
        providerId: 'p2',
        model: 'm2',
        runner: 'http',
        wireApi: 'chat',
        effort: 'medium',
        keySlot: 1,
        httpStatus: 200,
        ttfbMs: 500,
        finishReason: 'stop',
        requestId: 'req_ok_99',
        outcome: 'succeeded',
        durationMs: 2000,
        usage: { input_tokens: 800, output_tokens: 300 },
      },
    ],
  });
  assert.equal(chatRec.ttfbMs, 500);
  assert.equal(chatRec.tokensPerSec, 200);
  assert.equal(chatRec.messageCount, 6);
  assert.equal(chatRec.toolCount, 4);
  assert.equal(chatRec.wastedUsage.total_tokens, 200);
  assert.equal(chatRec.attempts[0].keySlot, 2);
  assert.equal(chatRec.attempts[0].cooldownTriggeredSec, 60);
  assert.equal(chatRec.attempts[1].requestId, 'req_ok_99');

  const seededRuns = Array.from({ length: 45 }, (_, i) => ({
    ...chatRec,
    id: `r_${i}`,
    outOfScopeChangedFiles: i === 0 ? ['outside.txt'] : [],
    persistenceWarnings: i === 0 ? ['disk warn'] : [],
  }));
  const report = buildDiagnosticsReport({
    config: { providers: {}, routing: {} },
    runs: seededRuns,
  });
  assert.equal(report.recentRuns.length, 40);
  assert.equal(report.recentRuns[0].outOfScopeChangedFilesCount, 1);
  assert.equal(report.recentRuns[0].persistenceWarningsCount, 1);
  assert.equal(report.recentRuns[0].wastedUsage.total_tokens, 200);
  assert.equal(report.recentRuns[0].attempts[0].keySlot, 2);
  assert.equal(report.recentRuns[0].attempts[1].requestId, 'req_ok_99');
});

test('Phase 3 colab & policy traces are sanitized, excluded from token-stats, and grouped cleanly', () => {
  const colabRec = buildColabTraceRecord({
    action: 'create_runtime',
    status: 'succeeded',
    durationMs: 4200,
    requestedAccelerator: 'A100',
    effectiveAccelerator: 'L4',
    stepDownApplied: true,
    pluginVersion: '3.7.0',
  });
  assert.equal(colabRec.stage, 'colab');
  assert.equal(colabRec.colabMeta.stepDownApplied, true);
  assert.equal(colabRec.colabMeta.requestedAccelerator, 'A100');
  assert.equal(colabRec.colabMeta.effectiveAccelerator, 'L4');
  assert.equal(buildWorkflowTokenEvent(colabRec), null);

  const policyRec = buildPolicyTraceRecord({
    reason: 'agent_teams_backoff',
    stage: 'plan',
    sessionId: 'sess-123',
    detail: 'Yielded with sk-proj-abcdefghijklmnop123456',
    pluginVersion: '3.7.0',
  });
  assert.equal(policyRec.stage, 'policy');
  assert.equal(policyRec.policyReason, 'agent_teams_backoff');
  assert.equal(policyRec.error, '[redacted]');
  assert.equal(buildWorkflowTokenEvent(policyRec), null);

  const grouped = groupRunsIntoTasks([colabRec, policyRec]);
  assert.equal(grouped.length, 2);
  const stages = grouped.map((g) => ({ colab: g.colabRuns.length, policy: g.policyRuns.length }));
  assert.ok(stages.some((s) => s.colab === 1));
  assert.ok(stages.some((s) => s.policy === 1));
});

test('router records no_active_slots policy trace with skipTokenStats and propagates prompt/queue telemetry', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  try {
    const appended = [];
    const fakeStore = {
      hostSurface: 'app',
      config: {
        providers: {},
        routing: { plan: [], implement: [], planMode: 'serial', implementMode: 'serial' },
      },
      getAllSecretValues: () => [],
      appendRun: async (rec, opts) => {
        appended.push({ rec, opts });
      },
    };
    const router = new ModelRouter({
      store: fakeStore,
      cliManager: { getCachedStates: () => ({}) },
      pluginVersion: '3.7.0',
    });
    const res = router.startRun({
      stage: 'plan',
      prompt: 'plan something',
      workspacePath: process.cwd(),
      stagePromptChars: 120,
      contextSummaryChars: 45,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'no_providers');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appended.length, 1);
    assert.equal(appended[0].rec.stage, 'policy');
    assert.equal(appended[0].rec.policyReason, 'no_active_slots');
    assert.equal(appended[0].opts?.skipTokenStats, true);
    assert.equal(buildWorkflowTokenEvent(appended[0].rec), null);

    // _finalizeRun persists stagePromptChars, contextSummaryChars, and queueWaitMs
    router.activeRuns.set('run-tele', {
      id: 'run-tele',
      stage: 'plan',
      mode: 'serial',
      promptChars: 500,
      stagePromptChars: 120,
      contextSummaryChars: 45,
      queueWaitMs: 320,
    });
    const finalized = await router._finalizeRun({
      runId: 'run-tele',
      stage: 'plan',
      mode: 'serial',
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now() - 1000,
      finalStatus: 'succeeded',
      winner: { id: 's1', providerId: 'p1', label: 'P1', model: 'm1' },
      winningModel: 'm1',
      finalOutput: 'done',
      finalUsage: { input_tokens: 100, output_tokens: 50 },
      attempts: [{ providerId: 'p1', model: 'm1', outcome: 'succeeded', durationMs: 1000, queueWaitMs: 320 }],
      secrets: [],
      syncSecrets: () => {},
    });
    assert.equal(finalized.ok, true);
    const saved = appended[1].rec;
    assert.equal(saved.stagePromptChars, 120);
    assert.equal(saved.contextSummaryChars, 45);
    assert.equal(saved.queueWaitMs, 320);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
  }
});

test('R1-P1-3: normalizeTraceUsage handles Gemini, OpenCode, Pi, and OpenAI Responses aliases', () => {
  assert.deepEqual(
    normalizeTraceUsage({ input_tokens: 1000, output_tokens: 200, cache_read_tokens: 800, thinking_tokens: 150 }),
    {
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 150,
    },
  );
  assert.deepEqual(
    normalizeTraceUsage({
      input_tokens: 500,
      output_tokens: 100,
      cached_input_tokens: 300,
      cache_write_input_tokens: 50,
      reasoning_output_tokens: 40,
    }),
    {
      input_tokens: 500,
      output_tokens: 100,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 50,
      reasoning_tokens: 40,
    },
  );
  assert.deepEqual(
    normalizeTraceUsage({ input_tokens: 400, output_tokens: 80, cached_tokens: 250 }),
    {
      input_tokens: 400,
      output_tokens: 80,
      cache_read_input_tokens: 250,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 0,
    },
  );
  assert.deepEqual(
    normalizeTraceUsage({ input_tokens: 600, output_tokens: 90, input_tokens_details: { cached_tokens: 450 } }),
    {
      input_tokens: 600,
      output_tokens: 90,
      cache_read_input_tokens: 450,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 0,
    },
  );
});
