import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createStoreModule } from '#core/store.mjs';
import { FORBIDDEN_AGY_PATTERNS, verifyAgyBoundary } from '#compliance/verify-agy-boundary.mjs';
import { FORBIDDEN_CODEX_PATTERNS } from '#compliance/verify-codex-boundary.mjs';
import { FORBIDDEN_DSH_PATTERNS } from '#compliance/verify-dsh-boundary.mjs';
import { FORBIDDEN_HERMES_PATTERNS } from '#compliance/verify-hermes-boundary.mjs';
import { FORBIDDEN_OPENCODE_PATTERNS } from '#compliance/verify-opencode-boundary.mjs';
import { FORBIDDEN_PI_PATTERNS } from '#compliance/verify-pi-boundary.mjs';

import {
  appendTokenUsageEvent,
  backfillTokenStatsFromRuns,
  buildChatTokenEvent,
  buildWorkflowTokenEvent,
  clearTokenStatsRange,
  computeNiceAxis,
  createEmptyTokenStats,
  extractRunTokenUsage,
  lowerBound,
  normalizeTokenUsage,
  queryTokenStats,
  STATS_RANGE_ORDER,
} from '#core/token-stats.mjs';
import { ModelRouter } from '#core/router.mjs';
import { createSchedulerServer } from '#agy/index.mjs';
import { SchedulerStore } from '#agy/store.mjs';
import { createDirectRoutingUiMixin } from '#direct-gateway/ui-direct-routing.js';
import { createRoutingTab } from '#ui/tabs/routing.js';
import { createStatsTab, formatCompactTokens } from '#ui/tabs/stats.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

test('extractRunTokenUsage sums all executed attempts including failed and race-cancelled branches', () => {
  const run = {
    id: 'run_failover_1',
    stage: 'implement',
    mode: 'serial',
    status: 'succeeded',
    winnerProviderId: 'provider_b',
    winnerModel: 'model-b',
    usage: { input_tokens: 2000, output_tokens: 500 },
    attempts: [
      {
        providerId: 'provider_a',
        model: 'model-a',
        outcome: 'failed',
        usage: { prompt_tokens: 1200, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 400 } },
      },
      {
        providerId: 'provider_c',
        model: 'model-c',
        outcome: 'cancelled_by_race',
        usage: { input_tokens: 500, output_tokens: 100 },
      },
      {
        providerId: 'provider_b',
        model: 'model-b',
        outcome: 'succeeded',
        usage: { input_tokens: 2000, output_tokens: 500, reasoning_tokens: 150 },
      },
    ],
  };

  const extracted = extractRunTokenUsage(run);
  assert.equal(extracted.hasUsage, true);
  assert.equal(extracted.inputTokens, 3700);
  assert.equal(extracted.outputTokens, 900);
  assert.equal(extracted.cacheReadTokens, 400);
  assert.equal(extracted.reasoningTokens, 150);
  assert.equal(extracted.attemptCount, 3);
  assert.equal(extracted.splits.length, 3);

  // Fallback to run.usage when attempts omit per-attempt usage
  const legacy = extractRunTokenUsage({
    id: 'run_legacy',
    winnerProviderId: 'deepseek',
    winnerModel: 'deepseek-chat',
    usage: { input_tokens: 800, output_tokens: 200 },
    attempts: [{ providerId: 'deepseek', model: 'deepseek-chat', outcome: 'succeeded' }],
  });
  assert.equal(legacy.inputTokens, 800);
  assert.equal(legacy.outputTokens, 200);
  assert.equal(legacy.splits, null);
});

test('multi-resolution rollups and prefix-sum queries match exact totals across all 8 time windows', () => {
  const now = Date.UTC(2026, 6, 15, 12, 30, 0);
  const store = createEmptyTokenStats();

  const samples = [
    // Inside 5m (cur)
    { id: 'e1', ts: now - 2 * MINUTE_MS, cid: 'sess-A', pid: 'p1', model: 'm1', src: 'workflow', in: 100, out: 50 },
    // Prior 5m (inside 15m)
    { id: 'e2', ts: now - 7 * MINUTE_MS, cid: 'sess-A', pid: 'p1', model: 'm1', src: 'chat', in: 200, out: 100 },
    // Inside 1h
    { id: 'e3', ts: now - 40 * MINUTE_MS, cid: 'sess-B', pid: 'p2', model: 'm2', src: 'workflow', in: 500, out: 250 },
    // Inside 6h
    { id: 'e4', ts: now - 3 * HOUR_MS, cid: 'sess-B', pid: 'p2', model: 'm2', src: 'workflow', in: 1000, out: 400 },
    // Inside 12h
    { id: 'e5', ts: now - 9 * HOUR_MS, cid: 'sess-C', pid: 'p1', model: 'm1', src: 'chat', in: 2000, out: 600 },
    // Inside 1d
    { id: 'e6', ts: now - 18 * HOUR_MS, cid: 'sess-C', pid: 'p3', model: 'm3', src: 'workflow', in: 3000, out: 1000 },
    // Inside 1M
    { id: 'e7', ts: now - 10 * DAY_MS, cid: 'sess-D', pid: 'p3', model: 'm3', src: 'workflow', in: 5000, out: 2000 },
    // Inside 1Y
    { id: 'e8', ts: now - 180 * DAY_MS, cid: 'sess-E', pid: 'p1', model: 'm1', src: 'chat', in: 9000, out: 3000 },
  ];

  for (const s of samples) {
    const res = appendTokenUsageEvent(store, s, now);
    assert.equal(res.added, true);
  }
  // Idempotent duplicate ignored
  assert.equal(appendTokenUsageEvent(store, samples[0], now).added, false);

  for (const range of STATS_RANGE_ORDER) {
    const q = queryTokenStats(store, { range, source: 'all', nowMs: now });
    const binInSum = q.chart.bins.reduce((s, b) => s + b.inputTokens, 0);
    const binOutSum = q.chart.bins.reduce((s, b) => s + b.outputTokens, 0);
    assert.equal(binInSum, q.summary.inputTokens, `range ${range} input bin sum matches summary`);
    assert.equal(binOutSum, q.summary.outputTokens, `range ${range} output bin sum matches summary`);
  }

  // Exact checks
  const q5m = queryTokenStats(store, { range: '5m', source: 'all', nowMs: now });
  assert.equal(q5m.summary.inputTokens, 100);
  assert.equal(q5m.summary.outputTokens, 50);
  assert.equal(q5m.summary.prevTotalTokens, 300); // e2 was in prior 5m window!
  assert.equal(q5m.summary.deltaPercent, -50);

  const q15mWorkflow = queryTokenStats(store, { range: '15m', source: 'workflow', nowMs: now });
  assert.equal(q15mWorkflow.summary.totalTokens, 150);
  const q15mChat = queryTokenStats(store, { range: '15m', source: 'chat', nowMs: now });
  assert.equal(q15mChat.summary.totalTokens, 300);

  const q1Y = queryTokenStats(store, { range: '1Y', source: 'all', nowMs: now });
  assert.equal(q1Y.summary.inputTokens, 20800);
  assert.equal(q1Y.summary.outputTokens, 7400);
  assert.equal(q1Y.summary.sessionCount, 5);
  assert.equal(q1Y.sessions[0].conversationId, 'sess-E'); // sorted by tokens desc
});

test('clearTokenStatsRange supports dryRun, last, older_than, custom, and all with exact bucket reconciliation', () => {
  const now = Date.UTC(2026, 6, 15, 12, 30, 0);
  const store = createEmptyTokenStats();

  const evs = [
    { id: 'c1', ts: now - 3 * MINUTE_MS, cid: 's1', pid: 'p1', model: 'm1', src: 'workflow', in: 100, out: 40 },
    { id: 'c2', ts: now - 20 * MINUTE_MS, cid: 's1', pid: 'p1', model: 'm1', src: 'workflow', in: 300, out: 120 },
    { id: 'c3', ts: now - 2 * DAY_MS, cid: 's2', pid: 'p2', model: 'm2', src: 'chat', in: 500, out: 200 },
    { id: 'c4', ts: now - 40 * DAY_MS, cid: 's3', pid: 'p2', model: 'm2', src: 'workflow', in: 1000, out: 500 },
  ];
  for (const e of evs) appendTokenUsageEvent(store, e, now);

  // Dry run does not mutate
  const dry = clearTokenStatsRange(store, { mode: 'last', preset: '15m' }, now, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.deletedEvents, 1);
  assert.equal(dry.remainingEvents, 3);
  assert.equal(store.events.length, 4);

  // Delete last 15m (removes c1)
  const resLast = clearTokenStatsRange(store, { mode: 'last', preset: '15m' }, now);
  assert.equal(resLast.ok, true);
  assert.equal(resLast.deletedEvents, 1);
  assert.equal(store.events.length, 3);
  assert.equal(queryTokenStats(store, { range: '5m', nowMs: now }).summary.totalTokens, 0);
  assert.equal(queryTokenStats(store, { range: '1Y', nowMs: now }).summary.totalTokens, 2620);

  // Delete older than 30d (removes c4)
  const resOlder = clearTokenStatsRange(store, { mode: 'older_than', preset: '1M' }, now);
  assert.equal(resOlder.ok, true);
  assert.equal(resOlder.deletedEvents, 1);
  assert.equal(queryTokenStats(store, { range: '1Y', nowMs: now }).summary.totalTokens, 1120);

  // Custom range invalid rejected
  const bad = clearTokenStatsRange(store, { mode: 'custom', fromTs: now, toTs: now - 1000 }, now);
  assert.equal(bad.ok, false);

  // Custom range deletes c3 only
  const resCustom = clearTokenStatsRange(
    store,
    { mode: 'custom', fromTs: now - 3 * DAY_MS, toTs: now - DAY_MS },
    now,
  );
  assert.equal(resCustom.ok, true);
  assert.equal(resCustom.deletedEvents, 1);
  assert.equal(queryTokenStats(store, { range: '1Y', nowMs: now }).summary.totalTokens, 420);

  // Clear all wipes everything cleanly
  const resAll = clearTokenStatsRange(store, { mode: 'all' }, now);
  assert.equal(resAll.ok, true);
  assert.equal(resAll.deletedEvents, 1);
  assert.equal(queryTokenStats(store, { range: '1Y', nowMs: now }).summary.totalTokens, 0);
});

test('computeNiceAxis produces clean Heckbert ticks and scales fast for 5,000 events', () => {
  assert.deepEqual(computeNiceAxis(0, 4).ticks, [0, 1, 2, 3, 4]);
  const axis = computeNiceAxis(37412, 4);
  assert.ok(axis.max >= 37412);
  assert.equal(axis.step % 10000, 0);

  const now = Date.UTC(2026, 11, 31, 12, 0, 0);
  const store = createEmptyTokenStats();
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) {
    appendTokenUsageEvent(
      store,
      {
        id: `perf_${i}`,
        ts: now - (5000 - i) * 30 * MINUTE_MS,
        cid: `conv-${i % 80}`,
        pid: `prov_${i % 4}`,
        model: `model_${i % 6}`,
        src: i % 3 === 0 ? 'chat' : 'workflow',
        in: 1000 + (i % 500),
        out: 250 + (i % 200),
      },
      now,
    );
  }
  for (const r of STATS_RANGE_ORDER) {
    const res = queryTokenStats(store, { range: r, nowMs: now });
    assert.equal(res.ok, true);
  }
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 3000, `5,000 inserts + 8 range queries completed in ${elapsedMs}ms`);
});

test('SchedulerStore persists token-stats.json, backfills runs.json, excludes stats from backup, and ModelRouter records failed+succeeded attempts', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-token-stats-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();

    // Configure two HTTP providers in plan queue for real failover test
    const failProv = await store.addProvider({
      templateId: 'custom',
      name: 'FailFirst',
      cli: 'http',
      wireApi: 'chat',
      baseUrl: 'https://example.invalid/v1',
      defaultModel: 'm-fail',
    });
    const okProv = await store.addProvider({
      templateId: 'custom',
      name: 'SucceedSecond',
      cli: 'http',
      wireApi: 'chat',
      baseUrl: 'https://example.invalid/v1',
      defaultModel: 'm-ok',
    });
    await store.addKey(failProv.id, { label: 'k1', secret: 'sk-test-fail-123456' });
    await store.addKey(okProv.id, { label: 'k2', secret: 'sk-test-ok-123456' });
    await store.updateRouting({
      plan: [
        { id: 's-fail', providerId: failProv.id, model: 'm-fail', runner: 'http', enabled: true },
        { id: 's-ok', providerId: okProv.id, model: 'm-ok', runner: 'http', enabled: true },
      ],
    });

    let failCalls = 0;
    const router = new ModelRouter({
      store,
      cliManager: {
        async resolveExecutable(cli) {
          return { installed: true, executable: `/fake/${cli}` };
        },
      },
      customRunners: {
        http: async ({ model }) => {
          if (model === 'm-fail') {
            failCalls += 1;
            return {
              ok: false,
              status: 500,
              error: 'upstream error after partial tokens',
              stderr: '500 Internal Server Error',
              stdout: '',
              exitCode: 1,
              durationMs: 120,
              usage: { input_tokens: 900, output_tokens: 100 },
            };
          }
          return {
            ok: true,
            output: 'Plan complete',
            stderr: '',
            stdout: '',
            exitCode: 0,
            durationMs: 220,
            usage: { input_tokens: 1500, output_tokens: 400 },
          };
        },
      },
    });

    const runRes = await router.execute({
      stage: 'plan',
      prompt: 'Design token stats module',
      workspacePath: dir,
      conversationId: 'conv-real-failover',
      taskTitle: 'Design token stats module',
    });
    assert.equal(runRes.ok, true);
    assert.ok(failCalls >= 1, 'failed provider should have been attempted (and retried on transient 500)');

    // AGY store profile must NOT expose recordChatTokenUsage (strict Redline A1 isolation)
    assert.equal(typeof store.recordChatTokenUsage, 'undefined');

    // Seed a hypothetical chat event via low-level recordTokenUsageEvent to verify source filtering in store.getTokenStats
    await store.recordTokenUsageEvent(
      buildChatTokenEvent({
        sessionId: 'conv-real-failover',
        providerId: okProv.id,
        model: 'm-ok',
        durationMs: 80,
        usage: { inputTokens: 600, outputTokens: 200 },
      }),
    );

    const allStats = await store.getTokenStats({ range: '1h', source: 'all' });
    // Failed attempts (failCalls * 900/100 including transient retries) + Succeeded attempt (1500/400) + Chat (600/200)
    assert.equal(allStats.summary.inputTokens, failCalls * 900 + 1500 + 600);
    assert.equal(allStats.summary.outputTokens, failCalls * 100 + 400 + 200);
    assert.equal(allStats.summary.sessionCount, 1);
    assert.equal(allStats.selectedSession.conversationId, 'conv-real-failover');
    assert.equal(allStats.selectedSession.tasks.length, 2);

    // Provider breakdown accurately includes failed provider (including retries)!
    const failProvStat = allStats.providers.find((p) => p.providerId === failProv.id);
    assert.ok(failProvStat, 'failed attempt provider must appear in breakdown');
    assert.equal(failProvStat.inputTokens, failCalls * 900);
    assert.equal(failProvStat.outputTokens, failCalls * 100);

    // Reload from disk in fresh store instance
    const store2 = new SchedulerStore(dir);
    await store2.init();
    const reloaded = await store2.getTokenStats({ range: '1h', source: 'workflow' });
    assert.equal(reloaded.summary.inputTokens, failCalls * 900 + 1500);
    assert.equal(reloaded.summary.outputTokens, failCalls * 100 + 400);

    // Backup must NEVER include token stats
    const exported = store2.exportSafeConfig();
    assert.equal('tokenStats' in exported, false);

    // Clear all via store API
    const cleared = await store2.clearTokenStats({ mode: 'all' });
    assert.equal(cleared.ok, true);
    assert.equal((await store2.getTokenStats({ range: '1Y' })).summary.totalTokens, 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});

test('createStatsTab renders AGY compliance notice vs non-AGY source filter, 8 ranges, SVG chart, and cleanup panel', () => {
  const mkCtx = (extensions) => {
    const uiState = {
      tab: 'stats',
      lang: 'zh',
      stateEpoch: 1,
      statsRange: '1d',
      statsSource: 'all',
      statsSortBy: 'tokens',
      statsSearch: '',
      statsClearOpen: true,
      statsClearMode: 'custom',
      statsClearPreview: { ok: true, deletedEvents: 3, remainingEvents: 7 },
      statsData: {
        ok: true,
        range: '1d',
        source: 'all',
        summary: {
          inputTokens: 12000,
          outputTokens: 3000,
          totalTokens: 15000,
          cacheReadTokens: 4000,
          reasoningTokens: 500,
          inputShare: 80,
          outputShare: 20,
          eventCount: 4,
          sessionCount: 1,
          missingUsageCount: 0,
          deltaPercent: 12.5,
        },
        chart: {
          bins: [
            { startTs: Date.now() - HOUR_MS, endTs: Date.now(), inputTokens: 12000, outputTokens: 3000, totalTokens: 15000, cacheReadTokens: 4000, reasoningTokens: 500, count: 4 },
          ],
          yAxis: { max: 20000, step: 5000, ticks: [0, 5000, 10000, 15000, 20000] },
        },
        providers: [{ providerId: 'deepseek', model: 'deepseek-chat', inputTokens: 12000, outputTokens: 3000, totalTokens: 15000, count: 4 }],
        sessions: [
          { sessionKey: 'cid:sess-123', conversationId: 'sess-123', taskCount: 4, inputTokens: 12000, outputTokens: 3000, totalTokens: 15000, latestTs: Date.now() },
        ],
        totalSessionsInRange: 1,
        selectedSession: {
          sessionKey: 'cid:sess-123',
          conversationId: 'sess-123',
          taskCount: 1,
          inputTokens: 12000,
          outputTokens: 3000,
          totalTokens: 15000,
          cacheReadTokens: 4000,
          tasks: [
            { id: 'r1', ts: Date.now(), title: 'Build stats', src: 'workflow', stage: 'implement', providerId: 'deepseek', model: 'deepseek-chat', status: 'succeeded', durationMs: 4200, inputTokens: 12000, outputTokens: 3000, totalTokens: 15000, cacheReadTokens: 4000, reasoningTokens: 500, attempts: 2, hasUsage: true },
          ],
        },
      },
    };
    return {
      byId: () => null,
      domId: (id) => id,
      idAttrs: (id) => `id="${id}"`,
      qs: () => null,
      qsa: () => [],
      callTool: async () => ({ ok: true }),
      copyConversationId: async () => true,
      esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      extensions,
      formatDuration: (ms) => `${Math.round(ms / 1000)}s`,
      panelRoot: { querySelectorAll: () => [] },
      providerDisplayName: (id) => id,
      render: () => {},
      showToast: () => {},
      tr: (k, vars = {}) => `${k}${Object.keys(vars).length ? `:${JSON.stringify(vars)}` : ''}`,
      uiState,
    };
  };

  // AGY mode: compliance tip visible as toolbar ! info-tip, stage filter limited to all/plan/implement (NEVER chat)
  const agyHtml = createStatsTab(
    mkCtx({
      stats: {
        renderComplianceNotice: () => '<span class="info-tip">AGY_COMPLIANCE_TIP</span>',
      },
    }),
  ).renderStatsTab();
  assert.match(agyHtml, /<div class="stats-toolbar-actions">[\s\S]*AGY_COMPLIANCE_TIP[\s\S]*btn-stats-refresh/u);
  assert.doesNotMatch(agyHtml, /<div class="notice stats-compliance-tip"/u);
  assert.match(agyHtml, /data-stats-stage="all"/);
  assert.match(agyHtml, /data-stats-stage="plan"/);
  assert.match(agyHtml, /data-stats-stage="implement"/);
  assert.doesNotMatch(agyHtml, /data-stats-stage="chat"/);
  for (const r of STATS_RANGE_ORDER) {
    assert.match(agyHtml, new RegExp(`data-stats-range="${r}"`));
  }
  assert.match(agyHtml, /<svg class="stats-chart-svg"/);
  assert.match(agyHtml, /sess-123/);
  assert.match(agyHtml, /stats-clear-from/);
  assert.match(agyHtml, /statsClearPreviewSummary/);

  // Non-AGY mode: stage filter includes chat, NO AGY compliance tip
  const dshHtml = createStatsTab(mkCtx({ stats: { supportsSourceFilter: true } })).renderStatsTab();
  assert.match(dshHtml, /data-stats-stage="all"/);
  assert.match(dshHtml, /data-stats-stage="plan"/);
  assert.match(dshHtml, /data-stats-stage="implement"/);
  assert.match(dshHtml, /data-stats-stage="chat"/);
  assert.doesNotMatch(dshHtml, /AGY_COMPLIANCE_TIP/);

  assert.equal(formatCompactTokens(0), '0');
  assert.equal(formatCompactTokens(1500), '1.5K');
  assert.equal(formatCompactTokens(1280000), '1.28M');
});

test('queryTokenStats supports stage filtering (plan/implement/chat), stageBreakdown, per-stage provider attribution, and multi-model splits', () => {
  const now = Date.UTC(2026, 5, 10, 14, 0, 0);
  const store = createEmptyTokenStats();

  // Plan ensemble run calling two different providers/models
  const planEv = buildWorkflowTokenEvent({
    id: 'run-plan-multi',
    stage: 'plan',
    mode: 'ensemble',
    status: 'succeeded',
    conversationId: 'conv-multi',
    taskTitle: 'Design multi-model stats',
    startedAt: new Date(now - 20 * MINUTE_MS).toISOString(),
    completedAt: new Date(now - 19 * MINUTE_MS).toISOString(),
    winnerProviderId: 'packycode',
    winnerModel: 'gpt-5.4',
    attempts: [
      { providerId: 'packycode', model: 'gpt-5.4', status: 'succeeded', usage: { inputTokens: 3000, outputTokens: 900 } },
      { providerId: 'deepseek', model: 'deepseek-reasoner', status: 'succeeded', usage: { inputTokens: 2000, outputTokens: 600, reasoningTokens: 400 } },
    ],
  });
  const implEv = buildWorkflowTokenEvent({
    id: 'run-impl-1',
    stage: 'implement',
    mode: 'serial',
    status: 'succeeded',
    conversationId: 'conv-multi',
    taskTitle: 'Implement stats engine',
    startedAt: new Date(now - 10 * MINUTE_MS).toISOString(),
    completedAt: new Date(now - 9 * MINUTE_MS).toISOString(),
    winnerProviderId: 'deepseek',
    winnerModel: 'deepseek-chat',
    attempts: [
      { providerId: 'deepseek', model: 'deepseek-chat', status: 'succeeded', usage: { inputTokens: 4000, outputTokens: 1500 } },
    ],
  });
  const chatEv = buildChatTokenEvent({
    id: 'chat-1',
    ts: now - 5 * MINUTE_MS,
    sessionId: 'conv-multi',
    providerId: 'deepseek',
    model: 'deepseek-chat',
    usage: { inputTokens: 1000, outputTokens: 300 },
  });

  appendTokenUsageEvent(store, planEv, now);
  appendTokenUsageEvent(store, implEv, now);
  appendTokenUsageEvent(store, chatEv, now);

  const allRes = queryTokenStats(store, { range: '1h', source: 'all', stage: 'all', nowMs: now });
  assert.equal(allRes.stageBreakdown.plan.totalTokens, 6500);
  assert.equal(allRes.stageBreakdown.implement.totalTokens, 5500);
  assert.equal(allRes.stageBreakdown.chat.totalTokens, 1300);

  // Per-stage attribution on deepseek-chat spans implement + chat
  const dsChat = allRes.providers.find((p) => p.providerId === 'deepseek' && p.model === 'deepseek-chat');
  assert.ok(dsChat, 'deepseek-chat provider row should exist');
  assert.equal(dsChat.byStage.implement.totalTokens, 5500);
  assert.equal(dsChat.byStage.chat.totalTokens, 1300);
  assert.equal(dsChat.byStage.plan.totalTokens, 0);

  // Multi-model splits are preserved on selectedSession.tasks
  const planTask = allRes.selectedSession.tasks.find((t) => t.id === 'run-plan-multi');
  assert.ok(planTask && Array.isArray(planTask.splits) && planTask.splits.length === 2);

  // Filtering by stage='plan' isolates plan tokens, chart bins, and providers
  const planRes = queryTokenStats(store, { range: '1h', source: 'all', stage: 'plan', nowMs: now });
  assert.equal(planRes.stage, 'plan');
  assert.equal(planRes.summary.inputTokens, 5000);
  assert.equal(planRes.summary.outputTokens, 1500);
  assert.equal(planRes.summary.totalTokens, 6500);
  assert.equal(planRes.chart.bins.reduce((s, b) => s + b.totalTokens, 0), 6500);
  assert.equal(planRes.providers.length, 2);
  // stageBreakdown still reflects all stages in the window
  assert.equal(planRes.stageBreakdown.implement.totalTokens, 5500);
  assert.equal(planRes.stageBreakdown.chat.totalTokens, 1300);

  // Filtering by stage='implement' isolates implement tokens
  const implRes = queryTokenStats(store, { range: '1h', source: 'all', stage: 'implement', nowMs: now });
  assert.equal(implRes.summary.totalTokens, 5500);
  assert.equal(implRes.providers.length, 1);

  // Filtering by stage='chat' isolates chat tokens
  const chatRes = queryTokenStats(store, { range: '1h', source: 'all', stage: 'chat', nowMs: now });
  assert.equal(chatRes.summary.totalTokens, 1300);

  // Workflow-locked query clamps stage='chat' back to 'all' and excludes chat events
  const wfLocked = queryTokenStats(store, { range: '1h', source: 'workflow', stage: 'chat', nowMs: now });
  assert.equal(wfLocked.source, 'workflow');
  assert.equal(wfLocked.stage, 'all');
  assert.equal(wfLocked.summary.totalTokens, 12000);
  assert.equal(wfLocked.stageBreakdown.chat.totalTokens, 0);

  // Search matches secondary model inside ev.splits
  const splitSearch = queryTokenStats(store, { range: '1h', source: 'all', query: 'deepseek-reasoner', nowMs: now });
  assert.equal(splitSearch.sessions.length, 1);
  assert.equal(splitSearch.sessions[0].conversationId, 'conv-multi');
});

test('createDirectRoutingUiMixin adapts stats scopes to routing switches and unifies routing cards without duplicate badges', () => {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const uiState = {
    routingSaving: false,
    directQueueCollapsed: false,
    data: {
      config: {
        routing: {
          workflowEnabled: true,
          directModelEnabled: true,
          direct: [
            { id: 'd1', providerId: 'opencode', model: 'deepseek-v4', enabled: true },
            { id: 'd2', providerId: 'packycode', model: 'gpt-5.4', enabled: false },
          ],
          plan: [],
          implement: [],
        },
      },
    },
  };
  const mixin = createDirectRoutingUiMixin(
    {
      byId: () => null,
      domId: (id) => `dom-${id}`,
      idAttrs: (id) => `id="${id}" data-id="${id}"`,
      uiState,
      tr: (k, v) => (v ? `${k}:${JSON.stringify(v)}` : k),
      esc,
      render: () => {},
      renderInfoTip: ({ id }) => `<span class="info-tip-stub" data-tip="${id}">!</span>`,
      isConfigLockedByActiveRun: () => false,
    },
    { platformId: 'dsh', builtinCli: 'dsh', allowBuiltinInDirect: true },
  );

  // 1. Routing-switch-aware stats scopes across all 4 combinations + historical retention
  assert.deepEqual(
    mixin.stats.getAvailableScopes({ routing: { workflowEnabled: true, directModelEnabled: true } }, null).scopes,
    ['all', 'plan', 'implement', 'chat'],
  );
  assert.deepEqual(
    mixin.stats.getAvailableScopes({ routing: { workflowEnabled: true, directModelEnabled: false } }, null).scopes,
    ['all', 'plan', 'implement'],
  );
  assert.deepEqual(
    mixin.stats.getAvailableScopes({ routing: { workflowEnabled: false, directModelEnabled: true } }, null).scopes,
    ['chat'],
  );
  const bothOff = mixin.stats.getAvailableScopes({ routing: { workflowEnabled: false, directModelEnabled: false } }, null);
  assert.equal(bothOff.bothDisabled, true);
  assert.deepEqual(bothOff.scopes, ['all']);
  // Historical workflow + chat data remains inspectable even when switches are currently OFF
  assert.deepEqual(
    mixin.stats.getAvailableScopes(
      { routing: { workflowEnabled: false, directModelEnabled: false } },
      { stageBreakdown: { plan: { count: 2 }, implement: { count: 0 }, chat: { count: 1 } } },
    ).scopes,
    ['all', 'plan', 'implement', 'chat'],
  );

  // 2. Unified routing cards: zero top switch bar, zero double card, zero duplicate badges
  assert.equal(mixin.routing.renderBeforeQueues(), '');
  assert.equal(mixin.routing.renderSerialStageBadge('direct', (k) => k, esc), '');

  const calls = [];
  const fakeRenderStageQueue = (stage, title, opts = {}) => {
    calls.push({ stage, opts });
    return opts.bare
      ? `<div class="row-list" data-stage-list="${stage}">BARE_${stage}</div>`
      : `<div class="routing-stage-pane" data-stage-pane="${stage}">PANE_${stage}</div>`;
  };

  const htmlOn = mixin.routing.renderQueues({}, fakeRenderStageQueue);
  assert.deepEqual(calls, [
    { stage: 'direct', opts: { bare: true } },
    { stage: 'plan', opts: { pane: true } },
    { stage: 'implement', opts: { pane: true } },
  ]);
  // Exactly 2 top-level section cards (Direct + Workflow), zero nested <section class="card"> or <details class="direct-queue-fold">
  assert.equal((htmlOn.match(/<section class="card /gu) || []).length, 2);
  assert.doesNotMatch(htmlOn, /direct-queue-fold/);
  assert.doesNotMatch(htmlOn, /dual-mode-switch-bar/);
  // Badge deduplication: directModelBadgeOn & workflowBadgeOn each appear ONCE
  assert.equal((htmlOn.match(/directModelBadgeOn/gu) || []).length, 1);
  assert.equal((htmlOn.match(/workflowBadgeOn/gu) || []).length, 1);
  // Preserved toggle IDs
  assert.match(htmlOn, /id="toggle-direct-model-enabled"/);
  assert.match(htmlOn, /id="toggle-workflow-enabled"/);
  // Info tip sits outside <button>
  assert.doesNotMatch(htmlOn, /<button\b[^>]*>[\s\S]*?info-tip-stub[\s\S]*?<\/button>/u);

  // Collapsed direct card hides direct body cleanly while keeping unified header
  uiState.directQueueCollapsed = true;
  const htmlCollapsed = mixin.routing.renderQueues({}, fakeRenderStageQueue);
  assert.doesNotMatch(htmlCollapsed, /BARE_direct/);
  assert.match(htmlCollapsed, /aria-expanded="false"/);
  assert.match(htmlCollapsed, /PANE_plan/);

  // AGY default routing tab wraps plan/implement inside unified section card with ZERO switches
  const agyRoutingHtml = createRoutingTab({
    byId: () => null,
    domId: (id) => id,
    idAttrs: (id) => `id="${id}"`,
    qs: () => null,
    qsa: () => [],
    GRIP_ICON_SVG: '',
    clampPct: (v) => v,
    countEligibleStageModelsUi: () => 2,
    effortBadgeLabel: (e) => e,
    effortDisplayName: (e) => e,
    esc,
    extensions: {},
    formatMoney: (v) => String(v),
    formatQueryTime: () => '',
    formatQuotaGroupName: (g) => g,
    formatQuotaWindowI18n: (l, w) => w,
    formatResetCountdownI18n: () => '',
    formatSlotDisplayTitle: (s, p) => s.label || p,
    getConfiguredPackyGroupsUi: () => [],
    getSlotStatusBadge: () => ({ state: 'ok', title: 'ok', html: '' }),
    isConfigLockedByActiveRun: () => false,
    isRunnerOptionDisabledUi: () => false,
    isUnifiedPackyProviderUi: () => false,
    normalizeUiConcurrency: (v) => v,
    panelRoot: { querySelectorAll: () => [] },
    platformProfile: { builtinProviderId: 'agy' },
    providerDisplayName: (id) => id,
    renderEffortOptions: () => '',
    renderModelCombo: () => '<input />',
    renderRefreshButtonMarkup: () => '',
    renderInfoTip: ({ id }) => `<span class="info-tip-stub" data-tip="${id}">!</span>`,
    renderRunningLockBanner: () => '',
    runnerDisplayName: (r) => r,
    tr: (k) => k,
    translateServerMessage: (_l, m) => m,
    uiState: {
      lang: 'zh',
      routingSaving: false,
      editingSlot: null,
      stagePromptsDraft: null,
      data: {
        clis: {},
        config: {
          providers: {},
          failover: {},
          routing: { plan: [], implement: [], planMode: 'serial', implementMode: 'serial' },
        },
      },
    },
  }).renderRoutingTab();

  assert.match(agyRoutingHtml, /routing-section-card routing-workflow-card/);
  assert.match(agyRoutingHtml, /routingWorkflowSectionTitle/);
  assert.match(agyRoutingHtml, /routingWorkflowSectionBadge/);
  assert.match(agyRoutingHtml, /data-stage-pane="plan"/);
  assert.match(agyRoutingHtml, /data-stage-pane="implement"/);
  assert.doesNotMatch(agyRoutingHtml, /toggle-workflow-enabled/);
  assert.doesNotMatch(agyRoutingHtml, /toggle-direct-model-enabled/);
});

test('AGY MCP server exposes app_get_token_stats & app_clear_token_stats as app-only and enforces workflow-only scope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-agy-stats-mcp-'));
  const srv = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'agy-stats-test', version: '1.0.0' });
  try {
    await Promise.all([srv.server.connect(s), client.connect(c)]);

    // Both tools must be app-only (visibility: ['app']) and never model-exposed
    const listed = await client.listTools();
    const getTool = listed.tools.find((t) => t.name === 'app_get_token_stats');
    const clearTool = listed.tools.find((t) => t.name === 'app_clear_token_stats');
    assert.ok(getTool, 'app_get_token_stats should be registered');
    assert.ok(clearTool, 'app_clear_token_stats should be registered');
    assert.deepEqual(getTool._meta?.ui?.visibility, ['app']);
    assert.deepEqual(clearTool._meta?.ui?.visibility, ['app']);

    // Seed one workflow event and one hypothetical chat event directly into store
    await srv.store.appendRun({
      id: 'agy-wf-1',
      stage: 'plan',
      status: 'succeeded',
      conversationId: 'conv-agy-1',
      taskTitle: 'AGY workflow task',
      createdAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      winnerProviderId: 'deepseek',
      winnerModel: 'deepseek-chat',
      attempts: [{ providerId: 'deepseek', model: 'deepseek-chat', status: 'succeeded', usage: { inputTokens: 1100, outputTokens: 220 } }],
    });
    assert.equal(typeof srv.store.recordChatTokenUsage, 'undefined');
    await srv.store.recordTokenUsageEvent(
      buildChatTokenEvent({
        sessionId: 'conv-agy-1',
        providerId: 'deepseek',
        model: 'deepseek-chat',
        usage: { inputTokens: 9999, outputTokens: 8888 },
      }),
    );

    // Even if caller asks for source: 'all', AGY strictly enforces source: 'workflow'
    const res = await client.callTool({
      name: 'app_get_token_stats',
      arguments: { range: '1h', source: 'all' },
    });
    assert.equal(res.isError, undefined);
    assert.equal(res.structuredContent?.ok, true);
    assert.equal(res.structuredContent?.source, 'workflow');
    assert.equal(res.structuredContent?.summary?.inputTokens, 1100);
    assert.equal(res.structuredContent?.summary?.outputTokens, 220);

    // AGY supports stage: 'plan' / 'implement' within workflow-only scope
    const planOnly = await client.callTool({
      name: 'app_get_token_stats',
      arguments: { range: '1h', stage: 'plan' },
    });
    assert.equal(planOnly.isError, undefined);
    assert.equal(planOnly.structuredContent?.stage, 'plan');
    assert.equal(planOnly.structuredContent?.summary?.inputTokens, 1100);

    const implOnly = await client.callTool({
      name: 'app_get_token_stats',
      arguments: { range: '1h', stage: 'implement' },
    });
    assert.equal(implOnly.isError, undefined);
    assert.equal(implOnly.structuredContent?.stage, 'implement');
    assert.equal(implOnly.structuredContent?.summary?.inputTokens, 0);

    // AGY schema rejects stage: 'chat' (MCP returns isError or throws)
    let chatStageRejected = false;
    try {
      const chatTry = await client.callTool({
        name: 'app_get_token_stats',
        arguments: { range: '1h', stage: 'chat' },
      });
      chatStageRejected = Boolean(chatTry?.isError) || chatTry?.structuredContent?.stage !== 'chat';
    } catch {
      chatStageRejected = true;
    }
    assert.equal(chatStageRejected, true, 'AGY app_get_token_stats must reject or clamp stage: "chat"');

    // Dry-run preview and real clear via app_clear_token_stats
    const preview = await client.callTool({
      name: 'app_clear_token_stats',
      arguments: { mode: 'all', dryRun: true },
    });
    assert.equal(preview.structuredContent?.ok, true);
    assert.equal(preview.structuredContent?.deletedEvents, 2);

    const cleared = await client.callTool({
      name: 'app_clear_token_stats',
      arguments: { mode: 'all', dryRun: false },
    });
    assert.equal(cleared.structuredContent?.ok, true);
    assert.equal(cleared.structuredContent?.remainingEvents, 0);
  } finally {
    await client.close().catch(() => {});
    await srv.server.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('6-platform boundary scanners reject main-chat transcript/DB probing and AGY stats redline violations', async () => {
  async function createMinimalValidAgyBundle(rootDir, { serverCode, uiCode } = {}) {
    const files = {
      'plugin.json': '{}',
      'mcp_config.json': '{}',
      'hooks.json': '{}',
      'server/index.mjs':
        serverCode ??
        [
          'const M={ui:{visibility:["app"]}};',
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));',
          'server.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));',
          'server.registerTool("app_get_diagnostics",{_meta:M},async()=>buildDiagnostics({source:"workflow"}));',
          'server.registerTool("app_get_runs",{_meta:M},async()=>store.getRuns());',
          'server.registerTool("app_get_logs",{_meta:M},async()=>logger.readRecent({}));',
        ].join('\n'),
      'ui/app.html': uiCode ?? '<html><body>statsAgyComplianceTip</body></html>',
      'scripts/trigger-hook.mjs': 'export {};',
      'scripts/colab-drive-upload.mjs': 'export {};',
      'scripts/colab-create-runtime.mjs': 'export {};',
      'skills/tri-model-workflow/SKILL.md': '# skill',
    };
    for (const [rel, content] of Object.entries(files)) {
      const full = join(rootDir, rel);
      await mkdir(join(full, '..'), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
  }

  const baseDir = await mkdtemp(join(tmpdir(), 'ms-stats-boundary-'));
  try {
    // 1. Clean AGY synthetic bundle passes
    const cleanDir = join(baseDir, 'clean');
    await createMinimalValidAgyBundle(cleanDir);
    const okRes = await verifyAgyBoundary({ distPluginDir: cleanDir });
    assert.equal(okRes.ok, true);

    // 2. Negative vectors: every AGY stats/probing violation must throw
    const agyNegativeCases = [
      {
        name: 'recordChatTokenUsage leaked into AGY server',
        serverCode:
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));\nserver.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));\nstore.recordChatTokenUsage({});',
        expectRe: /direct-chat-stats-recorder/,
      },
      {
        name: 'transcript.jsonl probing',
        serverCode:
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));\nserver.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));\nconst p = "logs/transcript.jsonl";',
        expectRe: /agy-transcript-scrape/,
      },
      {
        name: '.gemini/antigravity/brain directory probing',
        serverCode:
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));\nserver.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));\nconst p = ".gemini/antigravity/brain";',
        expectRe: /agy-brain-dir-scrape/,
      },
      {
        name: 'state.vscdb local SQLite probing',
        serverCode:
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));\nserver.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));\nconst p = "state.vscdb";',
        expectRe: /agy-vscode-db-scrape/,
      },
      {
        name: '/api/conversations probing',
        serverCode:
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));\nserver.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));\nfetch("/api/conversations");',
        expectRe: /agy-conversations-api-scrape/,
      },
      {
        name: 'recordChatRun leaked into AGY server',
        serverCode:
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));\nserver.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));\nfunction recordChatRun(){}',
        expectRe: /direct-chat-run-recorder/,
      },
      {
        name: 'supportsSourceFilter enabled in AGY UI (minified !0)',
        uiCode: '<html><body>statsAgyComplianceTip {supportsSourceFilter:!0}</body></html>',
        expectRe: /agy-ui-source-filter-enabled/,
      },
      {
        name: 'missing workflow-only lock in app_get_token_stats',
        serverCode:
          'server.registerTool("app_get_token_stats",{_meta:M},async(a)=>store.getTokenStats({source:a.source}));\nserver.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));',
        expectRe: /must enforce source: "workflow"/,
      },
      {
        name: 'chat stage exposed in AGY app_get_token_stats schema',
        serverCode:
          'server.registerTool("app_get_token_stats",{inputSchema:{stage:z.enum(["all","plan","implement","chat"])},_meta:M},async()=>store.getTokenStats({source:"workflow"}));\nserver.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));',
        expectRe: /must not expose stage "chat"/,
      },
      {
        name: 'missing _meta app-only visibility on app_clear_token_stats',
        serverCode:
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));\nserver.registerTool("app_clear_token_stats",{},async()=>store.clearTokenStats({}));',
        expectRe: /app_clear_token_stats must declare app-only _meta/,
      },
      {
        name: 'missing AGY compliance notice in ui/app.html',
        uiCode: '<html><body>no compliance notice here</body></html>',
        expectRe: /statsAgyComplianceTip/,
      },
      {
        name: 'supportsChatTraces enabled in AGY UI (minified !0)',
        uiCode: '<html><body>statsAgyComplianceTip {supportsChatTraces:!0}</body></html>',
        expectRe: /agy-ui-chat-traces-enabled/,
      },
      {
        name: 'app_get_diagnostics missing workflow-only lock',
        serverCode: [
          'const M={ui:{visibility:["app"]}};',
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));',
          'server.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));',
          'server.registerTool("app_get_diagnostics",{_meta:M},async()=>buildDiagnostics({source:"all"}));',
          'server.registerTool("app_get_runs",{_meta:M},async()=>store.getRuns());',
          'server.registerTool("app_get_logs",{_meta:M},async()=>logger.readRecent({}));',
        ].join('\n'),
        expectRe: /app_get_diagnostics must enforce source: "workflow"/,
      },
      {
        name: 'app_get_runs missing _meta visibility',
        serverCode: [
          'server.registerTool("app_get_token_stats",{_meta:M},async()=>store.getTokenStats({source:"workflow"}));',
          'server.registerTool("app_clear_token_stats",{_meta:M},async()=>store.clearTokenStats({}));',
          'server.registerTool("app_get_diagnostics",{_meta:M},async()=>buildDiagnostics({source:"workflow"}));',
          'server.registerTool("app_get_runs",{},async()=>store.getRuns());',
          'server.registerTool("app_get_logs",{_meta:M},async()=>logger.readRecent({}));',
        ].join('\n'),
        expectRe: /app_get_runs must declare app-only _meta/,
      },
    ];

    for (let i = 0; i < agyNegativeCases.length; i += 1) {
      const tc = agyNegativeCases[i];
      const caseDir = join(baseDir, `neg-${i}`);
      await createMinimalValidAgyBundle(caseDir, tc);
      await assert.rejects(
        () => verifyAgyBoundary({ distPluginDir: caseDir }),
        tc.expectRe,
        `AGY boundary must reject: ${tc.name}`,
      );
    }

    // 3. Verify all 6 platform rule lists enforce transcript / private session DB bans
    const platformProbes = [
      { name: 'AGY', rules: FORBIDDEN_AGY_PATTERNS, probes: ['transcript.jsonl', 'transcript_full.jsonl', '.gemini/antigravity/brain', 'state.vscdb'] },
      { name: 'DSH', rules: FORBIDDEN_DSH_PATTERNS, probes: ['transcript.jsonl', '.gemini/antigravity/brain', 'state.vscdb', '.dsh/sessions/s1.json'] },
      { name: 'OpenCode', rules: FORBIDDEN_OPENCODE_PATTERNS, probes: ['transcript.jsonl', '.gemini/antigravity/brain', 'state.vscdb', 'opencode/storage/session.json'] },
      { name: 'Codex', rules: FORBIDDEN_CODEX_PATTERNS, probes: ['transcript.jsonl', '.gemini/antigravity/brain', 'state.vscdb', '.codex/sessions/2026.jsonl', '.codex/history.jsonl'] },
      { name: 'Pi', rules: FORBIDDEN_PI_PATTERNS, probes: ['transcript.jsonl', '.gemini/antigravity/brain', 'state.vscdb', '.pi/agent/sessions/s1.jsonl'] },
      { name: 'Hermes', rules: FORBIDDEN_HERMES_PATTERNS, probes: ['transcript.jsonl', '.gemini/antigravity/brain', 'state.vscdb', '.hermes/sessions/s1.jsonl', '.hermes/state.db'] },
    ];
    for (const p of platformProbes) {
      for (const sample of p.probes) {
        assert.ok(
          p.rules.some((r) => r.pattern.test(sample)),
          `${p.name} boundary patterns must block private transcript/session probe: ${sample}`,
        );
      }
    }
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('buildWorkflowTokenEvent ignores stage: chat records so chat traces never double-count into token-stats.json', () => {
  assert.equal(
    buildWorkflowTokenEvent({
      id: 'chat_1',
      stage: 'chat',
      status: 'succeeded',
      completedAt: new Date().toISOString(),
      usage: { input_tokens: 500, output_tokens: 200 },
      attempts: [{ providerId: 'openai', model: 'gpt-5', outcome: 'succeeded' }],
    }),
    null,
  );
  const store = createEmptyTokenStats();
  const added = backfillTokenStatsFromRuns(store, [
    { id: 'chat_1', stage: 'chat', status: 'succeeded', completedAt: new Date().toISOString(), usage: { input_tokens: 500, output_tokens: 200 } },
    { id: 'plan_1', stage: 'plan', status: 'succeeded', completedAt: new Date().toISOString(), usage: { input_tokens: 100, output_tokens: 50 } },
  ]);
  assert.equal(added, 1);
  assert.equal(store.events.length, 1);
  assert.equal(store.events[0].stage, 'plan');
});

test('SchedulerStore coalesces burst token-stats writes (leading+trailing), stays cross-process safe, and raises run cap to 300', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-stats-coalesce-'));
  try {
    const storeA = new SchedulerStore(dir, { tokenStatsFlushDelayMs: 120 });
    const storeB = new SchedulerStore(dir, { tokenStatsFlushDelayMs: 120 });
    await storeA.init();
    await storeB.init();

    const now = Date.now();
    // 1. Burst 15 events rapidly -> leading flush (1) + coalesced trailing flush (1) << 15
    for (let i = 0; i < 15; i++) {
      await storeA.recordTokenUsageEvent({
        id: `burst_${i}`,
        ts: now - (15 - i) * 1000,
        source: 'workflow',
        stage: i % 2 === 0 ? 'plan' : 'implement',
        providerId: 'p1',
        model: 'm1',
        inputTokens: 100,
        outputTokens: 50,
      });
    }
    assert.ok(
      storeA._tokenStatsFlushCount <= 3,
      `Expected leading+coalesced writes <= 3, got ${storeA._tokenStatsFlushCount}`,
    );

    // 2. External process (storeB) writes an event while storeA still has buffered events
    await storeB.recordTokenUsageEvent({
      id: 'external_b',
      ts: now + 50,
      source: 'workflow',
      stage: 'plan',
      providerId: 'p2',
      model: 'm2',
      inputTokens: 200,
      outputTokens: 80,
    });
    await storeB.flushWrites();

    // 3. Flush storeA and verify BOTH burst events and external_b survive on disk
    await storeA.flushWrites();
    const diskRaw = JSON.parse(await readFile(join(dir, 'token-stats.json'), 'utf8'));
    const ids = new Set((diskRaw.events || []).map((e) => e.id));
    assert.equal(ids.size, 16, `Expected 16 unique events on disk, got ${ids.size}`);
    assert.ok(ids.has('external_b'), 'External write must be preserved across coalesced flush');
    for (let i = 0; i < 15; i++) {
      assert.ok(ids.has(`burst_${i}`), `Buffered event burst_${i} must be flushed to disk`);
    }

    // 4. MAX_RUN_HISTORY cap is now 300 (>120 retained, capped at 300)
    const seededRuns = Array.from({ length: 320 }, (_, i) => ({
      id: `run_${i}`,
      stage: 'plan',
      mode: 'serial',
      status: 'succeeded',
      startedAt: new Date(now - (320 - i) * 1000).toISOString(),
      completedAt: new Date(now - (320 - i) * 1000 + 500).toISOString(),
      durationMs: 500,
      attempts: [],
    }));
    await writeFile(join(dir, 'runs.json'), JSON.stringify(seededRuns), 'utf8');
    await storeA.appendRun({
      id: 'run_320',
      stage: 'plan',
      mode: 'serial',
      status: 'succeeded',
      startedAt: new Date(now + 1000).toISOString(),
      completedAt: new Date(now + 1500).toISOString(),
      durationMs: 500,
      attempts: [],
    }, { skipTokenStats: true });
    const savedRuns = storeA.getRuns();
    assert.equal(savedRuns.length, 300, `Expected MAX_RUN_HISTORY=300, got ${savedRuns.length}`);
    assert.equal(savedRuns[0].id, 'run_320');

    // 5. R1-P1-7b: External deletion of token-stats.json must NOT resurrect deleted events
    const delDir = await mkdtemp(join(tmpdir(), 'ms-stats-del-'));
    try {
      const storeDel = new SchedulerStore(delDir, { tokenStatsFlushDelayMs: 500 });
      await storeDel.init();
      await storeDel.recordTokenUsageEvent({ id: 'del_1', ts: now, src: 'chat', stage: 'chat', pid: 'openai', model: 'gpt-5', in: 100, out: 50 });
      await storeDel.recordTokenUsageEvent({ id: 'del_2', ts: now + 1, src: 'chat', stage: 'chat', pid: 'openai', model: 'gpt-5', in: 200, out: 80 });
      await rm(storeDel.tokenStatsPath, { force: true });
      await storeDel.flushTokenStats();
      const afterDel = JSON.parse(await readFile(storeDel.tokenStatsPath, 'utf8'));
      const afterIds = (afterDel.events || []).map((e) => e.id);
      assert.equal(afterIds.includes('del_1'), false, 'Deleted event del_1 must NOT be resurrected');
      assert.equal(afterIds.includes('del_2'), true, 'Unsaved buffered event del_2 must still flush');
    } finally {
      await rm(delDir, { recursive: true, force: true });
    }

    // 6. R2-P0-1: Permanent write failure on beforeExit must fire once without infinite spin loop
    const badStore = new SchedulerStore('/dev/null/impossible-ms-dir', { tokenStatsFlushDelayMs: 5000 });
    badStore._tokenStatsFp = '123:456:789';
    badStore._tokenStatsLoaded = true;
    badStore._tokenStatsDirty = true;
    badStore._tokenStatsPendingEvents = [{
      id: 'spin_1',
      ts: now,
      source: 'workflow',
      stage: 'plan',
      providerId: 'p1',
      model: 'm1',
      inputTokens: 10,
      outputTokens: 5,
    }];
    let flushCalls = 0;
    badStore.flushTokenStats = async () => {
      flushCalls++;
      throw new Error('EROFS: read-only file system');
    };
    badStore._scheduleTokenStatsFlush(5000);
    try {
      const listeners = process.listeners('beforeExit');
      for (const fn of listeners) fn(0);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(flushCalls, 1, 'beforeExit must attempt exactly one best-effort flush');
      assert.equal(badStore._tokenStatsDirty, true);
      // Second beforeExit invocation must NOT re-attempt because store was cleared from PENDING_TOKEN_STATS_STORES
      for (const fn of listeners) fn(0);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(flushCalls, 1, 'Store must not spin infinitely on repeated beforeExit events');
    } finally {
      badStore._clearTokenStatsFlushSchedule();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R1-P1-5: leading token-stats flush failure schedules retry and persists once writes recover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-ts-lead-retry-'));
  try {
    const { SchedulerStore } = createStoreModule({ dataDir: dir });
    const store = new SchedulerStore(dir, { tokenStatsFlushDelayMs: 50 });
    await store.init();
    try {
      await store.appendRun({
        id: 'lead-init',
        stage: 'plan',
        mode: 'serial',
        status: 'succeeded',
        ts: new Date().toISOString(),
        durationMs: 100,
        winnerProviderId: 'openai',
        winnerModel: 'gpt-5',
        attempts: [{ providerId: 'openai', model: 'gpt-5', outcome: 'succeeded', usage: { input_tokens: 10, output_tokens: 5 } }],
      });
      store._tokenStatsLastFlushMs = 0; // force leading flush
      const origFlush = store._flushTokenStatsUnlocked.bind(store);
      let failOnce = true;
      store._flushTokenStatsUnlocked = async () => {
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        }
        return origFlush();
      };
      await store.appendRun({
        id: 'lead-retry-1',
        stage: 'plan',
        mode: 'serial',
        status: 'succeeded',
        ts: new Date().toISOString(),
        durationMs: 100,
        winnerProviderId: 'openai',
        winnerModel: 'gpt-5',
        attempts: [{ providerId: 'openai', model: 'gpt-5', outcome: 'succeeded', usage: { input_tokens: 200, output_tokens: 50 } }],
      });
      assert.equal(store._tokenStatsDirty, true);
      assert.equal(store._tokenStatsPendingEvents.length, 1);
      assert.ok(store._tokenStatsFlushTimer, 'retry timer must be scheduled after leading flush failure');
      // Wait for scheduled backoff retry (>=250ms floor)
      await new Promise((r) => setTimeout(r, 420));
      assert.equal(store._tokenStatsDirty, false, 'scheduled retry must flush pending event cleanly');
      assert.equal(store._tokenStatsPendingEvents.length, 0);
      const queried = await store.getTokenStats({ range: '1h', source: 'workflow' });
      assert.equal(queried.summary.inputTokens, 210);
      assert.equal(queried.summary.outputTokens, 55);
    } finally {
      store._clearTokenStatsFlushSchedule();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R1-P1-12: verifyAgyBoundary enforces app-only _meta visibility and forbids window.open()', async () => {
  const { cp } = await import('node:fs/promises');
  const { verifyAgyBoundary } = await import('#compliance/verify-agy-boundary.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'ms-agy-bnd-r1-'));
  try {
    // 1. Real dist/plugin must pass
    await verifyAgyBoundary({ distPluginDir: join(process.cwd(), 'dist', 'plugin') });

    // 2. Model-exposed app_* _meta must fail
    const badMetaDir = join(dir, 'bad-meta');
    await cp(join(process.cwd(), 'dist', 'plugin'), badMetaDir, { recursive: true });
    const srvPath = join(badMetaDir, 'server', 'index.mjs');
    const srv = await readFile(srvPath, 'utf8');
    const mutatedModel = srv.replace(
      /(registerTool\("app_manage_keys"[\s\S]*?_meta:)([A-Za-z_$][\w$]*|\{[^}]*\})/,
      '$1{ui:{visibility:["model","app"]}}',
    );
    await writeFile(srvPath, mutatedModel, 'utf8');
    await assert.rejects(
      () => verifyAgyBoundary({ distPluginDir: badMetaDir }),
      /app_manage_keys must declare app-only _meta visibility/u,
    );

    // 3. Empty _meta: {} on app_* must fail
    const emptyMetaDir = join(dir, 'empty-meta');
    await cp(join(process.cwd(), 'dist', 'plugin'), emptyMetaDir, { recursive: true });
    const emptySrvPath = join(emptyMetaDir, 'server', 'index.mjs');
    await writeFile(
      emptySrvPath,
      srv.replace(
        /(registerTool\("app_get_token_stats"[\s\S]*?_meta:)([A-Za-z_$][\w$]*|\{[^}]*\})/,
        '$1{}',
      ),
      'utf8',
    );
    await assert.rejects(
      () => verifyAgyBoundary({ distPluginDir: emptyMetaDir }),
      /app_get_token_stats must declare app-only _meta visibility/u,
    );

    // 4. window.open() in ui/app.html must fail
    const winOpenDir = join(dir, 'win-open');
    await cp(join(process.cwd(), 'dist', 'plugin'), winOpenDir, { recursive: true });
    const uiPath = join(winOpenDir, 'ui', 'app.html');
    await writeFile(
      uiPath,
      (await readFile(uiPath, 'utf8')).replace('</body>', '<script>window.open("https://example.com")</script></body>'),
      'utf8',
    );
    await assert.rejects(
      () => verifyAgyBoundary({ distPluginDir: winOpenDir }),
      /agy-ui-window-open/u,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
