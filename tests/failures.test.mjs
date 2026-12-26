import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyFailure, FAILURE_KINDS, parseResetTimeIso, parseRetryAfterMs } from '../src/server/failures.mjs';

test('400 / model_not_found and HTTP 404 route not found are client_error (never cli_missing)', () => {
  const res = classifyFailure({ status: 400, message: 'invalid_request_error: model_not_found' });
  assert.equal(res.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(res.retryable, false);
  assert.equal(res.penalizeKey, false);

  const res404 = classifyFailure({ status: 404, message: 'HTTP 404: page not found' });
  assert.equal(res404.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(res404.retryable, false);
  assert.equal(res404.penalizeKey, false);
});

test('401/403 is auth_invalid and marks key invalid', () => {
  const res = classifyFailure({ status: 401, message: 'Incorrect API key provided: sk-1234567890abcdef' });
  assert.equal(res.kind, FAILURE_KINDS.AUTH_INVALID);
  assert.equal(res.retryable, true);
  assert.equal(res.penalizeKey, true);
  assert.equal(res.keyStatus, 'invalid');
  assert.ok(!res.summary.includes('1234567890abcdef'));
});

test('402 / quota exceeded is quota_exhausted with reset time parsing', () => {
  const future = new Date(Date.now() + 600_000).toISOString();
  const res = classifyFailure({ status: 402, stderr: `insufficient_quota; resets at ${future}` });
  assert.equal(res.kind, FAILURE_KINDS.QUOTA_EXHAUSTED);
  assert.equal(res.retryable, true);
  assert.equal(res.keyStatus, 'exhausted');
  assert.equal(res.resetAt, future);
});

test('429 respects Retry-After header', () => {
  const res = classifyFailure({ status: 429, headers: { 'retry-after': '12' }, message: 'Too Many Requests' });
  assert.equal(res.kind, FAILURE_KINDS.RATE_LIMITED);
  assert.equal(res.retryable, true);
  assert.equal(res.cooldownMs, 12_000);
});

test('503 / timeout is transient_network', () => {
  const res = classifyFailure({ timedOut: true, message: 'ETIMEDOUT' }, { networkCooldownSec: 25 });
  assert.equal(res.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(res.retryable, true);
  assert.equal(res.cooldownMs, 25_000);
});

test('headless permission auto-deny is permission_denied (skipSlotOnly, never transient_network) and stdout numbers do not misclassify', () => {
  const perm = classifyFailure({
    message: 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.',
    stdout: 'line 502: some unrelated stdout mentioning 429 and file not found',
  });
  assert.equal(perm.kind, FAILURE_KINDS.PERMISSION_DENIED);
  assert.equal(perm.retryable, true);
  assert.equal(perm.skipSlotOnly, true);
  assert.equal(perm.penalizeKey, false);

  const noisyStdout = classifyFailure({
    stderr: 'AssertionError: expected 1 to equal 2',
    stdout: 'Test server listening on port 502, saw 429 items and file not found in fixture',
  });
  assert.equal(noisyStdout.kind, FAILURE_KINDS.UNKNOWN);

  const modelNotFound = classifyFailure({ status: 404, message: 'model_not_found' });
  assert.equal(modelNotFound.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(modelNotFound.skipSlotOnly, true);
  assert.equal(modelNotFound.globalFatal, false);

  const ctxLimit = classifyFailure({ status: 400, message: 'context_length_exceeded' });
  assert.equal(ctxLimit.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(ctxLimit.skipSlotOnly, true);
  assert.equal(ctxLimit.globalFatal, false);
  assert.equal(ctxLimit.penalizeKey, false);
});

test('cancelled input request in headless run classifies as permission_denied (skipSlotOnly, no key penalty)', () => {
  const res = classifyFailure({
    stderr: 'Cancelled a request for input this run cannot answer: Web Search',
  });
  assert.equal(res.kind, FAILURE_KINDS.PERMISSION_DENIED);
  assert.equal(res.retryable, true);
  assert.equal(res.skipSlotOnly, true);
  assert.equal(res.penalizeKey, false);
});

test('process timeouts with timeoutReason classify as FAILURE_KINDS.TIMEOUT even with noisy 502/429 stderr, while empty timeoutReason stays transient_network', () => {
  for (const reason of ['idle', 'hard_cap', 'wall']) {
    const res = classifyFailure({
      timedOut: true,
      timeoutReason: reason,
      message: `Process timed out (${reason})`,
      stderr: 'HTTP 502 Bad Gateway; 429 Too Many Requests; rate_limit_exceeded',
    });
    assert.equal(res.kind, FAILURE_KINDS.TIMEOUT);
    assert.equal(res.retryable, true);
    assert.equal(res.skipSlotOnly, true);
    assert.equal(res.providerOutage, false);
    assert.equal(res.penalizeKey, false);
    assert.equal(res.keyStatus, null);
    assert.equal(res.cooldownMs, 0);
    assert.equal(res.resetAt, null);
  }

  const legacy = classifyFailure({
    timedOut: true,
    message: 'ETIMEDOUT',
  }, { networkCooldownSec: 25 });
  assert.equal(legacy.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(legacy.providerOutage, true);
  assert.equal(legacy.cooldownMs, 25_000);
});

test('structured timeout beats textual AbortError, while explicit aborted and un-timed-out AbortError remain ABORTED', () => {
  const timeoutWithAbortText = classifyFailure({
    timedOut: true,
    timeoutReason: 'idle',
    stderr: 'AbortError: signal timed out',
  });
  assert.equal(timeoutWithAbortText.kind, FAILURE_KINDS.TIMEOUT);
  assert.equal(timeoutWithAbortText.retryable, true);
  assert.equal(timeoutWithAbortText.skipSlotOnly, true);
  assert.equal(timeoutWithAbortText.globalFatal, undefined);

  const explicitAbortAndTimeout = classifyFailure({
    aborted: true,
    timedOut: true,
    timeoutReason: 'idle',
    stderr: 'Process timed out',
  });
  assert.equal(explicitAbortAndTimeout.kind, FAILURE_KINDS.ABORTED);
  assert.equal(explicitAbortAndTimeout.retryable, false);
  assert.equal(explicitAbortAndTimeout.globalFatal, true);

  const textAbortOnly = classifyFailure({
    stderr: 'AbortError: operation aborted',
  });
  assert.equal(textAbortOnly.kind, FAILURE_KINDS.ABORTED);
  assert.equal(textAbortOnly.retryable, false);
  assert.equal(textAbortOnly.globalFatal, true);
});

test('parseRetryAfterMs distinguishes ms vs s units and caps at 3600s', () => {
  assert.equal(parseRetryAfterMs(null, 'Please retry after 250ms'), 250);
  assert.equal(parseRetryAfterMs(null, 'retry-after: 250 ms'), 250);
  assert.equal(parseRetryAfterMs(null, 'try again in 500ms'), 500);
  assert.equal(parseRetryAfterMs(null, 'retry after 30s'), 30_000);
  assert.equal(parseRetryAfterMs(null, 'retry after 30'), 30_000);
  assert.equal(parseRetryAfterMs(null, 'try again in 15s'), 15_000);
  assert.equal(parseRetryAfterMs(null, 'retry after 9999999ms'), 3_600_000);
  assert.equal(parseRetryAfterMs(null, 'retry after 9999s'), 3_600_000);
  assert.equal(parseRetryAfterMs(null, 'retry after 250sec'), null);
});

test('explicit HTTP status takes precedence over textual auth keywords', () => {
  const res400 = classifyFailure({ status: 400, message: 'forbidden parameter: reasoning_effort' });
  assert.equal(res400.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(res400.penalizeKey, false);

  const res503 = classifyFailure({ status: 503, message: 'Forbidden' });
  assert.equal(res503.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(res503.penalizeKey, false);

  const res403 = classifyFailure({ status: 403, message: 'Access denied' });
  assert.equal(res403.kind, FAILURE_KINDS.AUTH_INVALID);
  assert.equal(res403.penalizeKey, true);

  const resNull = classifyFailure({ status: null, message: 'unauthorized access' });
  assert.equal(resNull.kind, FAILURE_KINDS.AUTH_INVALID);
  assert.equal(resNull.penalizeKey, true);
});

test('dsh HTTP_400/HTTP_404/HTTP_422/INVALID_REQUEST classify as client_error without key penalty', () => {
  for (const msg of [
    'HTTP_404: endpoint not found',
    'HTTP_400: bad argument',
    'HTTP_422: unprocessable payload',
    'INVALID_REQUEST: missing field',
  ]) {
    const res = classifyFailure({ status: null, message: msg });
    assert.equal(res.kind, FAILURE_KINDS.CLIENT_ERROR, msg);
    assert.equal(res.retryable, false, msg);
    assert.equal(res.penalizeKey, false, msg);
    assert.equal(res.skipSlotOnly, true, msg);
    assert.equal(res.globalFatal, false, msg);
  }

  const ctx = classifyFailure({ status: null, message: 'INVALID_REQUEST: context_length_exceeded' });
  assert.equal(ctx.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(ctx.globalFatal, false);
  assert.equal(ctx.skipSlotOnly, true);
  assert.equal(ctx.penalizeKey, false);

  const maxCtx = classifyFailure({ status: 400, message: 'maximum context length exceeded' });
  assert.equal(maxCtx.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(maxCtx.globalFatal, false);
  assert.equal(maxCtx.skipSlotOnly, true);
  assert.equal(maxCtx.penalizeKey, false);
});

test('explicit HTTP 503/429/400 status beats textual AbortError, quota exceeded, and usage limit (while 400 billing quota stays quota_exhausted)', () => {
  const res503 = classifyFailure({ status: 503, message: 'AbortError: quota exceeded and usage limit hit' });
  assert.equal(res503.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(res503.providerOutage, true);
  assert.equal(res503.penalizeKey, false);

  const res429 = classifyFailure({ status: 429, message: 'usage limit exceeded; retry after 5s' });
  assert.equal(res429.kind, FAILURE_KINDS.RATE_LIMITED);
  assert.equal(res429.cooldownMs, 5_000);
  assert.equal(res429.penalizeKey, true);

  const res400Abort = classifyFailure({ status: 400, message: 'AbortError: invalid parameter' });
  assert.equal(res400Abort.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(res400Abort.penalizeKey, false);

  const res400Quota = classifyFailure({ status: 400, message: 'credit balance is too low' });
  assert.equal(res400Quota.kind, FAILURE_KINDS.QUOTA_EXHAUSTED);
  assert.equal(res400Quota.penalizeKey, true);

  const enoent = classifyFailure({ status: null, code: 'ENOENT', message: 'spawn model-cli ENOENT' });
  assert.equal(enoent.kind, FAILURE_KINDS.CLI_MISSING);
  assert.equal(enoent.skipSlotOnly, true);

  const packy = classifyFailure({ status: 403, message: 'usage_not_included' });
  assert.equal(packy.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(packy.sameKeyRetry, true);
  assert.equal(packy.penalizeKey, false);
});

test('parseRetryAfterMs handles zero, decimals, injected now for HTTP dates, and rejects non-second units', () => {
  const fixedNow = Date.parse('2026-01-01T00:00:00.000Z');
  assert.equal(parseRetryAfterMs({ 'retry-after': 0 }, '', fixedNow), 0);
  assert.equal(parseRetryAfterMs({ 'retry-after': '0' }, '', fixedNow), 0);
  assert.equal(parseRetryAfterMs({ 'retry-after': '1.5' }, '', fixedNow), 1_500);
  assert.equal(parseRetryAfterMs({ 'retry-after': '   ' }, '', fixedNow), null);
  assert.equal(parseRetryAfterMs({ 'retry-after': 'Thu, 01 Jan 2026 00:00:15 GMT' }, '', fixedNow), 15_000);
  assert.equal(parseRetryAfterMs({ 'retry-after': 'Wed, 31 Dec 2025 23:59:50 GMT' }, '', fixedNow), 0);
  assert.equal(parseRetryAfterMs(null, 'retry after 1.5s', fixedNow), 1_500);
  assert.equal(parseRetryAfterMs(null, 'retry after 0.5', fixedNow), 500);
  assert.equal(parseRetryAfterMs(null, 'retry after 0s', fixedNow), 0);
  assert.equal(parseRetryAfterMs(null, 'retry after 250.4ms', fixedNow), 250);
  assert.equal(parseRetryAfterMs(null, 'retry after 2 minutes', fixedNow), null);
  assert.equal(parseRetryAfterMs(null, 'retry after 1 hour', fixedNow), null);
  assert.equal(parseRetryAfterMs(null, 'try again in 2 minutes', fixedNow), null);
  assert.equal(parseRetryAfterMs(null, 'retry after 20minutes', fixedNow), null);

  // classifyFailure passes injected now into parseRetryAfterMs
  const r429 = classifyFailure(
    { status: 429, headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:20 GMT' }, message: 'Too Many Requests' },
    { now: fixedNow },
  );
  assert.equal(r429.cooldownMs, 20_000);
  assert.equal(r429.resetAt, new Date(fixedNow + 20_000).toISOString());

  const r429Zero = classifyFailure(
    { status: 429, headers: { 'retry-after': '0' }, message: 'Too Many Requests' },
    { now: fixedNow, rateLimitCooldownSec: 60 },
  );
  assert.equal(r429Zero.cooldownMs, 60_000);
  assert.equal(r429Zero.resetAt, new Date(fixedNow + 60_000).toISOString());
});

test('quota_exhausted clamps near-term resetAt to at least 10s from now', () => {
  const fixedNow = Date.parse('2026-01-01T00:00:00.000Z');
  const soonIso = new Date(fixedNow + 2_000).toISOString();
  const clamped = classifyFailure(
    { status: 402, stderr: `insufficient_quota; resets at ${soonIso}` },
    { now: fixedNow },
  );
  assert.equal(clamped.kind, FAILURE_KINDS.QUOTA_EXHAUSTED);
  assert.equal(clamped.cooldownMs, 10_000);
  assert.equal(clamped.resetAt, new Date(fixedNow + 10_000).toISOString());

  const laterIso = new Date(fixedNow + 60_000).toISOString();
  const kept = classifyFailure(
    { status: 402, stderr: `insufficient_quota; resets at ${laterIso}` },
    { now: fixedNow },
  );
  assert.equal(kept.kind, FAILURE_KINDS.QUOTA_EXHAUSTED);
  assert.equal(kept.cooldownMs, 60_000);
  assert.equal(kept.resetAt, laterIso);
});

test('Batch 2 failures: HTTP 429 definitive billing errors route to quota_exhausted and parseResetTimeIso prioritizes future reset timestamp', () => {
  const fixedNow = Date.parse('2026-06-01T00:00:00.000Z');
  const pastTs = '2026-05-31T23:55:00.000Z';
  const unrelatedFuture = '2026-06-01T00:05:00.000Z';
  const resetFuture = '2026-06-01T02:00:00.000Z';

  assert.equal(
    parseResetTimeIso(`event at ${pastTs}, ticket expires ${unrelatedFuture}, resets at ${resetFuture}`, fixedNow),
    resetFuture,
  );
  assert.equal(
    parseResetTimeIso(`event at ${pastTs}, available again ${resetFuture}`, fixedNow),
    resetFuture,
  );

  for (const msg of ['insufficient_quota', 'quota_exceeded', 'billing_hard_limit_reached']) {
    const res = classifyFailure(
      { status: 429, message: `${msg}; resets at ${resetFuture}` },
      { now: fixedNow },
    );
    assert.equal(res.kind, FAILURE_KINDS.QUOTA_EXHAUSTED, msg);
    assert.equal(res.keyStatus, 'exhausted', msg);
    assert.equal(res.resetAt, resetFuture, msg);
  }
});

test('agy 1.6.2-1.6.3 unavailable-model, TLS certificate, and timeout error classification', () => {
  const unavailableMessages = [
    'model gemini-4-neon-high is unavailable for your account or license',
    'This model is not available on your plan',
    'model gemini-4-carbon-high requires a paid billing account in a supported region',
    'Google Cloud organization policy blocks the requested model',
    'model gemini-4-neon-high is blocked by your organization policy',
  ];
  for (const message of unavailableMessages) {
    const res = classifyFailure({ message });
    assert.equal(res.kind, FAILURE_KINDS.CLIENT_ERROR, message);
    assert.equal(res.retryable, false, message);
    assert.equal(res.skipSlotOnly, true, message);
    assert.equal(res.globalFatal, false, message);
    assert.equal(res.penalizeKey, false, message);
    assert.equal(res.cooldownMs, 0, message);
  }

  const byReason = classifyFailure({
    message: 'request rejected',
    agyErrorReason: 'model_unavailable',
    nonRetryable: true,
  });
  assert.equal(byReason.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(byReason.skipSlotOnly, true);
  assert.equal(byReason.globalFatal, false);

  // Transient availability errors must NOT be misclassified as CLIENT_ERROR
  const svc503 = classifyFailure({ message: 'HTTP 503 Service Unavailable' });
  assert.equal(svc503.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(Boolean(svc503.skipJitterRetry), false);

  const tempModel = classifyFailure({ message: 'model temporarily unavailable, please retry' });
  assert.notEqual(tempModel.kind, FAILURE_KINDS.CLIENT_ERROR);

  // TLS certificate verification errors classify as TRANSIENT_NETWORK with skipJitterRetry=true
  for (const tlsInput of [
    { message: 'TLS certificate check failed: x509: certificate signed by unknown authority' },
    { message: 'SELF_SIGNED_CERT_IN_CHAIN' },
    { message: 'upstream connection failed', agyErrorReason: 'tls_error' },
    { message: 'socket hang up', nonRetryable: true },
  ]) {
    const res = classifyFailure(tlsInput);
    assert.equal(res.kind, FAILURE_KINDS.TRANSIENT_NETWORK, JSON.stringify(tlsInput));
    assert.equal(res.retryable, true, JSON.stringify(tlsInput));
    assert.equal(res.skipJitterRetry, true, JSON.stringify(tlsInput));
    assert.equal(res.providerOutage, true, JSON.stringify(tlsInput));
    assert.equal(res.penalizeKey, false, JSON.stringify(tlsInput));
  }

  // Request timeout vs hard print_timeout
  const reqTimeout = classifyFailure({ message: 'request timed out (DEADLINE_EXCEEDED)' });
  assert.equal(reqTimeout.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(reqTimeout.retryable, true);
  assert.equal(Boolean(reqTimeout.skipJitterRetry), false);

  const printTimeout = classifyFailure({
    timedOut: true,
    timeoutReason: 'hard_cap',
    nonRetryable: true,
    agyErrorReason: 'print_timeout',
    message: 'print timeout after 300s',
  });
  assert.equal(printTimeout.kind, FAILURE_KINDS.TIMEOUT);
  assert.equal(printTimeout.skipSlotOnly, true);
  assert.equal(printTimeout.cooldownMs, 0);
});

test('3rd-pass failures fixes: HTTP 403 org-policy/quota, CLI 429/5xx before unauthorized/forbidden, parseResetTimeIso JSON keys, and CLI_MISSING with Model_Scheduler path', () => {
  // HTTP 403 org-policy -> CLIENT_ERROR (not permanent AUTH_INVALID)
  const policy403 = classifyFailure({
    status: 403,
    message: 'model gemini-4-neon-high is blocked by your google cloud organization policy',
  });
  assert.equal(policy403.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(policy403.penalizeKey, false);

  // HTTP 403 insufficient_quota -> QUOTA_EXHAUSTED (not permanent AUTH_INVALID)
  const quota403 = classifyFailure({ status: 403, message: 'HTTP 403: insufficient_quota (余额不足)' });
  assert.equal(quota403.kind, FAILURE_KINDS.QUOTA_EXHAUSTED);

  // CLI status: null prefers HTTP 503 / 429 over generic forbidden/unauthorized text
  assert.equal(
    classifyFailure({ status: null, stderr: 'HTTP 503 Service Unavailable: upstream gateway returned Forbidden' }).kind,
    FAILURE_KINDS.TRANSIENT_NETWORK,
  );
  assert.equal(
    classifyFailure({ status: null, stderr: 'HTTP 429 Too Many Requests: unauthorized burst rate' }).kind,
    FAILURE_KINDS.RATE_LIMITED,
  );

  // parseResetTimeIso recognizes resets_at / reset_time / resetAt
  const base = Date.parse('2026-06-01T00:00:00Z');
  assert.equal(
    parseResetTimeIso('{"expires_at":"2026-06-01T00:05:00Z","resets_at":"2026-06-01T02:00:00Z"}', base),
    '2026-06-01T02:00:00.000Z',
  );
  assert.equal(
    parseResetTimeIso('{"expires_at":"2026-06-01T00:05:00Z","resetAt":"2026-06-01T03:00:00Z"}', base),
    '2026-06-01T03:00:00.000Z',
  );

  // CLI_MISSING is not suppressed by "Model_Scheduler" in cwd path
  assert.equal(
    classifyFailure({ status: null, stderr: 'sh: 1: codex: command not found (cwd: /work/Model_Scheduler)' }).kind,
    FAILURE_KINDS.CLI_MISSING,
  );
});

test('Round 4 failures fixes: clamped cooldowns, Retry-After edge cases, textual HTTP precedence, gRPC status, TLS skipJitterRetry, and reset key boundaries', () => {
  const now = Date.parse('2026-06-01T00:00:00Z');
  assert.equal(classifyFailure({ status: 503, message: 'err' }, { networkCooldownSec: Number.NaN, now }).cooldownMs, 30_000);
  assert.equal(classifyFailure({ status: 503, message: 'err' }, { networkCooldownSec: -10, now }).cooldownMs, 30_000);
  assert.ok(classifyFailure({ status: 503, message: 'err' }, { networkCooldownSec: 1e20, now }).cooldownMs <= 30 * 86400 * 1000);
  assert.equal(classifyFailure({ status: 503, headers: { 'retry-after': '0' }, message: 'err' }, { networkCooldownSec: 30, now }).cooldownMs, 30_000);
  assert.equal(classifyFailure({ status: 503, nonRetryable: true, message: 'TLS certificate verify failed' }).skipJitterRetry, true);
  assert.equal(classifyFailure({ status: 500, message: '   ', stderr: 'real upstream error' }).summary, 'real upstream error');

  assert.equal(parseRetryAfterMs({ 'retry-after': '-5' }, '', now), null);
  assert.equal(parseRetryAfterMs({ 'retry-after': ['10', '20'] }, '', now), 10_000);
  assert.equal(parseRetryAfterMs({ 'retry-after': '10, 20' }, '', now), 10_000);
  assert.equal(parseRetryAfterMs({ 'RETRY-AFTER': '15' }, '', now), 15_000);
  assert.equal(parseRetryAfterMs(null, 'retry-after: 2026-06-01T00:00:15Z', now), 15_000);

  assert.equal(classifyFailure({ status: null, stderr: 'HTTP 400 Bad Request: forbidden parameter' }).kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(classifyFailure({ status: null, stderr: 'HTTP 404 Not Found: model gpt-99 not found' }).kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(classifyFailure({ timedOut: true, message: 'AbortError: The operation was aborted' }).kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(classifyFailure({ status: null, stderr: 'HTTP 429 Too Many Requests: usage limit exceeded; retry after 5s' }).kind, FAILURE_KINDS.RATE_LIMITED);
  assert.equal(classifyFailure({ status: null, stderr: 'HTTP 503 Service Unavailable: authentication_error' }).kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(classifyFailure({ status: null, stderr: 'HTTP 402 Payment Required' }).kind, FAILURE_KINDS.QUOTA_EXHAUSTED);
  assert.equal(classifyFailure({ status: null, agyErrorStatus: 'RESOURCE_EXHAUSTED', message: 'limit hit' }).kind, FAILURE_KINDS.RATE_LIMITED);

  assert.equal(
    parseResetTimeIso('{"expires_at":"2026-06-01T00:05:00Z","quota_reset_at":"2026-06-01T02:00:00Z"}', now),
    '2026-06-01T02:00:00.000Z',
  );
  assert.equal(
    parseResetTimeIso('{"expires_at":"2026-06-01T00:05:00Z","quotaResetAt":"2026-06-01T03:00:00Z"}', now),
    '2026-06-01T03:00:00.000Z',
  );
});
