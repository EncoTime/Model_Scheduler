import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildDiagnosticsReport } from '#core/diagnostics.mjs';
import { PluginLogger } from '#core/logger.mjs';
import { computeDiagnosticsInsights } from '#core/shared/diagnostics-insights.mjs';

test('computeDiagnosticsInsights returns 0 findings for empty or healthy runs', () => {
  const empty = computeDiagnosticsInsights({ runs: [] });
  assert.equal(empty.summary.totalFindings, 0);
  assert.deepEqual(empty.findings, []);

  const healthy = computeDiagnosticsInsights({
    runs: [
      {
        id: 'r1',
        status: 'succeeded',
        usage: { input_tokens: 5000, output_tokens: 500, cache_read_input_tokens: 4000, reasoning_tokens: 100 },
        attempts: [{ providerId: 'p1', outcome: 'succeeded', ttfbMs: 800, tokensPerSec: 65 }],
      },
    ],
  });
  assert.equal(healthy.summary.totalFindings, 0);
});

test('computeDiagnosticsInsights triggers all 9 deterministic rules accurately', () => {
  const runs = [
    {
      id: 'r1',
      status: 'failed',
      outputTruncated: true,
      presetFallbackApplied: true,
      outOfScopeChangedFiles: ['oops.js'],
      persistenceWarnings: ['warn'],
      usage: { input_tokens: 6000, output_tokens: 1000, cache_read_input_tokens: 100, reasoning_tokens: 800 },
      wastedUsage: { total_tokens: 2500 },
      attempts: [
        { providerId: 'flaky', outcome: 'failed', cooldownTriggeredSec: 60 },
        { providerId: 'slow', outcome: 'succeeded', ttfbMs: 12000, tokensPerSec: 8 },
      ],
    },
    {
      id: 'r2',
      status: 'succeeded',
      finishReason: 'length',
      presetFallbackApplied: true,
      usage: { input_tokens: 5000, output_tokens: 1000, cache_read_input_tokens: 0, reasoning_tokens: 700 },
      wastedUsage: { total_tokens: 2000 },
      attempts: [
        { providerId: 'flaky', outcome: 'failed', cooldownTriggeredSec: 60 },
        { providerId: 'slow', outcome: 'succeeded', ttfbMs: 10000, tokensPerSec: 10 },
      ],
    },
    {
      id: 'r3',
      status: 'succeeded',
      usage: { input_tokens: 5000, output_tokens: 1000, cache_read_input_tokens: 200, reasoning_tokens: 750 },
      attempts: [
        { providerId: 'flaky', outcome: 'succeeded', ttfbMs: 500, tokensPerSec: 50 },
        { providerId: 'slow', outcome: 'succeeded', ttfbMs: 9500, tokensPerSec: 9 },
      ],
    },
  ];
  const logIssues = {
    totalWarnings: 1,
    totalErrors: 4,
    groups: [{ level: 'error', category: 'model', event: 'run.attempt.failed', providerId: 'flaky', count: 4, latestTs: new Date().toISOString(), sampleMsg: 'HTTP 429' }],
  };

  const res = computeDiagnosticsInsights({ runs, logIssues });
  const codes = new Set(res.findings.map((f) => f.code));
  for (const expected of [
    'high_failure_provider',
    'out_of_scope_edits',
    'frequent_truncation',
    'preset_fallback_repeat',
    'slow_provider',
    'high_wasted_tokens',
    'low_cache_hit_rate',
    'high_reasoning_ratio',
    'recurring_log_errors',
  ]) {
    assert.ok(codes.has(expected), `Expected insight code "${expected}", got ${[...codes].join(', ')}`);
  }
  assert.ok(res.summary.warnCount >= 4);
  assert.ok(res.summary.infoCount >= 3);
});

test('PluginLogger.summarizeRecentIssues aggregates warn/error and redacts secrets & paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-log-agg-'));
  try {
    const secret = 'sk-proj-supersecretvalue12345678';
    const logger = new PluginLogger({ defaultDir: dir, config: { enabled: true, level: 'info', retentionHours: 24 } });
    await logger.init();
    logger.info('plugin', 'boot', 'Started cleanly');
    logger.warn('model', 'run.retry', `Retry ${secret} at /Users/alice/project/foo.mjs`, { providerId: 'p1' });
    logger.error('model', 'run.attempt.failed', `Boom ${secret} at /Users/alice/project/foo.mjs`, { providerId: 'p1' });
    logger.error('model', 'run.attempt.failed', 'Boom 2', { providerId: 'p1' });
    logger.error('model', 'run.attempt.failed', 'Boom 3', { providerId: 'p1' });
    await logger.flush();

    const summary = await logger.summarizeRecentIssues({ secrets: [secret] });
    assert.equal(summary.totalWarnings, 1);
    assert.equal(summary.totalErrors, 3);
    assert.equal(summary.groups[0].event, 'run.attempt.failed');
    assert.equal(summary.groups[0].count, 3);
    const dumped = JSON.stringify(summary);
    assert.equal(dumped.includes(secret), false, 'Secrets must be redacted in summarizeRecentIssues');
    assert.equal(dumped.includes('/Users/alice/'), false, 'Local paths must be redacted in summarizeRecentIssues');

    const report = buildDiagnosticsReport({
      config: { providers: {}, routing: {} },
      runs: [],
      tokenStatsSummary: { range: '1d', totals: { totalTokens: 1234 } },
      logIssues: summary,
    });
    assert.equal(report.tokenStats.totals.totalTokens, 1234);
    assert.equal(report.logIssues.totalErrors, 3);
    assert.ok(report.insights.findings.some((f) => f.code === 'recurring_log_errors'));

    // Direct UI path: Rule 9 must fire when logIssues is passed even with runs: []
    const uiInsights = computeDiagnosticsInsights({ runs: [], logIssues: summary });
    assert.ok(uiInsights.findings.some((f) => f.code === 'recurring_log_errors'));

    // R1-P0-1: empty secrets array must still redact generic secrets & Windows/home/space paths
    const leakLogger = new PluginLogger({ defaultDir: dir, getSettings: () => ({ enabled: true, level: 'info', retentionHours: 72 }) });
    leakLogger.readRecent = async () => ({
      entries: [{
        ts: '2026-01-01T00:00:00.000Z',
        level: 'error',
        category: 'model',
        event: 'http.fail',
        msg: 'Bearer sk-proj-supersecret1234567890 at ~/priv/a.js and C:/Proj/a.ts and /Users/john doe/k.pem',
        meta: { providerId: 'openai' },
      }],
    });
    const leakSummary = await leakLogger.summarizeRecentIssues({ secrets: [] });
    const leakReport = buildDiagnosticsReport({ runs: [], logIssues: leakSummary, secrets: [] });
    const sample = leakReport.logIssues.groups[0].sampleMsg;
    assert.equal(sample.includes('supersecret1234567890'), false, `Secret leaked: ${sample}`);
    assert.equal(sample.includes('~/priv/a.js'), false, `Home path leaked: ${sample}`);
    assert.equal(sample.includes('C:/Proj/a.ts'), false, `Windows path leaked: ${sample}`);
    assert.equal(sample.includes('doe/k.pem'), false, `Spaced path tail leaked: ${sample}`);

    // R1-P1-8: null ttfbMs must never be coerced to 0 and hide slow_provider (needs >= 3 non-null samples)
    const slowRuns = [12000, 11000, 10000, null, null, null, null].map((ttfbMs, i) => ({
      id: `slow_${i}`,
      attempts: [{ providerId: 'p_slow', outcome: 'succeeded', ttfbMs }],
    }));
    const slowInsights = computeDiagnosticsInsights({ runs: slowRuns });
    assert.ok(slowInsights.findings.some((f) => f.code === 'slow_provider'), 'null ttfbMs must not drag median to 0');

    // R1-P1-10: malformed missing count on logIssues group must not emit NaN warning
    const nanInsights = computeDiagnosticsInsights({ logIssues: { groups: [{ level: 'error', event: 'oops' }] } });
    assert.equal(nanInsights.findings.some((f) => f.code === 'recurring_log_errors'), false);

    // R2-P1-1 & R2-P1-3: buildDiagnosticsReport must pass sanitized logIssues into insights & redact colon-prefixed POSIX paths
    const customSec = 'my-custom-secret-token-99999';
    const r2Report = buildDiagnosticsReport({
      runs: [],
      secrets: [customSec],
      logIssues: {
        totalWarnings: 0,
        totalErrors: 4,
        groups: [{
          level: 'error',
          category: 'model',
          event: `fail:/Users/alice/project/${customSec}`,
          providerId: 'prov-sk-ant-1234567890abcdef',
          count: 4,
          latestTs: '2026-01-01T00:00:00.000Z',
          sampleMsg: 'PATH=/usr/local/bin:/Users/alice/.nvm/bin Error:/Users/alice/secret/app.js:42 cwd:/home/bob/repo',
        }],
      },
    });
    const r2Dumped = JSON.stringify({ logIssues: r2Report.logIssues, insights: r2Report.insights });
    assert.equal(r2Dumped.includes(customSec), false, `Secret leaked into report/insights: ${r2Dumped}`);
    assert.equal(r2Dumped.includes('1234567890abcdef'), false, `Provider secret leaked into insights: ${r2Dumped}`);
    assert.equal(r2Dumped.includes('/Users/alice'), false, `Colon-prefixed POSIX path leaked: ${r2Dumped}`);
    assert.equal(r2Dumped.includes('/home/bob'), false, `Colon-prefixed /home path leaked: ${r2Dumped}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R1-P1-1: app_get_diagnostics maps rawStats.summary and rawStats.providers on host-service and AGY', async () => {
  const { readFile } = await import('node:fs/promises');
  const { ModelSchedulerOpencodeService } = await import('../adapters/opencode/src/host/service.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'ms-diag-r1-'));
  try {
    const service = new ModelSchedulerOpencodeService({ dataDir: dir });
    await service.init();
    try {
      await service.store.appendRun({
        id: 'diag-tok-1',
        stage: 'plan',
        mode: 'serial',
        status: 'succeeded',
        ts: new Date().toISOString(),
        durationMs: 250,
        winnerProviderId: 'openai',
        winnerModel: 'gpt-5',
        attempts: [
          {
            providerId: 'openai',
            model: 'gpt-5',
            outcome: 'succeeded',
            durationMs: 250,
            usage: { input_tokens: 1000, output_tokens: 200 },
          },
        ],
      });
      const res = await service.dispatchRpc('app_get_diagnostics', {});
      const report = res.diagnostics || res.report || res;
      assert.equal(report.tokenStats?.totals?.totalTokens, 1200);
      assert.equal(report.tokenStats?.topProviders?.length, 1);
      assert.equal(report.tokenStats?.topProviders?.[0]?.providerId, 'openai');
    } finally {
      await service.shutdown();
    }
    const agySrc = await readFile(join(process.cwd(), 'adapters', 'agy', 'src', 'index.mjs'), 'utf8');
    assert.doesNotMatch(agySrc, /rawStats\.totals\b|rawStats\.byProvider\b/u);
    assert.match(agySrc, /totals:\s*rawStats\.summary\s*\|\|\s*null/u);
    assert.match(agySrc, /topProviders:\s*\(Array\.isArray\(rawStats\.providers\)/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R1-P1-3: computeDiagnosticsInsights avoids false low_cache_hit_rate and detects high_reasoning_ratio for Gemini/OpenCode/Pi', () => {
  const geminiRuns = Array.from({ length: 5 }, (_, i) => ({
    id: `gem-${i}`,
    stage: 'plan',
    status: 'succeeded',
    winnerProviderId: 'gemini',
    winnerModel: 'gemini-2.5-pro',
    usage: { input_tokens: 20000, output_tokens: 500, cache_read_tokens: 18000, thinking_tokens: 15000 },
  }));
  const res = computeDiagnosticsInsights({ runs: geminiRuns });
  assert.equal(
    res.findings.some((f) => f.id === 'low_cache_hit_rate' || f.code === 'low_cache_hit_rate'),
    false,
    '90% Gemini cache_read_tokens must not trigger low_cache_hit_rate',
  );
  assert.equal(
    res.findings.some((f) => f.id === 'high_reasoning_ratio' || f.code === 'high_reasoning_ratio'),
    true,
    'High Gemini thinking_tokens must trigger high_reasoning_ratio',
  );
});
