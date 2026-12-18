import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyFailure, FAILURE_KINDS } from '../src/server/failures.mjs';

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
  assert.equal(ctxLimit.globalFatal, true);
});
