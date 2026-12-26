import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import { classifyFailure, FAILURE_KINDS } from '../src/server/failures.mjs';
import {
  abortableSleep,
  computeJitteredDelayMs,
  extractNetworkErrorCode,
  fetchWithRetry,
  formatNetworkError,
  isRetryableHttpStatus,
  isRetryableNetworkError,
} from '../src/server/net-retry.mjs';
import { fetchOpencodeGoUsage, fetchOpencodeModelEfforts } from '../src/server/opencode-quota.mjs';
import { ModelRouter } from '../src/server/router.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { checkGithubRelease } from '../src/server/updater.mjs';

function resetSocket(req) {
  if (typeof req.socket?.resetAndDestroy === 'function') {
    req.socket.resetAndDestroy();
  } else {
    req.socket?.destroy();
  }
}

function sendJson(res, payload, status = 200, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function createChaosHandler(respond) {
  let requests = 0;
  return {
    get requests() {
      return requests;
    },
    handler(req, res) {
      requests++;
      if (requests === 1) {
        resetSocket(req);
        return;
      }
      respond(req, res);
    },
  };
}

async function startServer(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function mapUrlToServer(baseUrl, url) {
  const parsed = new URL(String(url));
  return `${baseUrl}${parsed.pathname}${parsed.search}`;
}

function createCaptureLogger() {
  const events = [];
  const push = (level, category, event, msg, meta) => {
    events.push({ level, category, event, msg, meta });
  };
  return {
    events,
    info: (category, event, msg, meta) => push('info', category, event, msg, meta),
    warn: (category, event, msg, meta) => push('warn', category, event, msg, meta),
    error: (category, event, msg, meta) => push('error', category, event, msg, meta),
    log: (level, category, event, msg, meta) => push(level, category, event, msg, meta),
  };
}

async function withRouterStore(prefix, fn) {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await fn(store);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
}

test('net-retry helpers extract/format errors, classify statuses/errors, sleep abortably, and jitter safely', async () => {
  const resetErr = new TypeError('fetch failed');
  resetErr.cause = { code: 'ECONNRESET' };
  assert.equal(extractNetworkErrorCode(resetErr), 'ECONNRESET');
  assert.equal(formatNetworkError(resetErr), 'fetch failed (ECONNRESET)');
  assert.equal(formatNetworkError({ message: 'already ECONNRESET', code: 'ECONNRESET' }), 'already ECONNRESET');
  assert.equal(formatNetworkError(null), 'Network error');
  assert.equal(formatNetworkError({ message: 'boom', code: 'EPIPE' }, 'fallback'), 'boom (EPIPE)');

  for (const status of [408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 529, 599]) {
    assert.equal(isRetryableHttpStatus(status), true, `expected ${status} retryable`);
  }
  for (const status of [200, 301, 400, 401, 402, 403, 404, 422, 499, 600]) {
    assert.equal(isRetryableHttpStatus(status), false, `expected ${status} non-retryable`);
  }

  for (const code of [
    'ECONNRESET',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'EPIPE',
    'ECONNABORTED',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ECONNREFUSED',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET',
  ]) {
    const err = new Error('wrapped');
    err.code = code;
    assert.equal(isRetryableNetworkError(err), true, `expected ${code} retryable`);
  }
  assert.equal(isRetryableNetworkError(new Error('socket hang up')), true);
  assert.equal(isRetryableNetworkError(new Error('TLS connection failed')), true);
  const abortErr = new Error('aborted');
  abortErr.name = 'AbortError';
  const abortedController = new AbortController();
  abortedController.abort();
  assert.equal(isRetryableNetworkError(abortErr, abortedController.signal), false);

  const sleepController = new AbortController();
  const sleepStarted = Date.now();
  const sleeping = abortableSleep(5000, sleepController.signal);
  sleepController.abort();
  await sleeping;
  assert.ok(Date.now() - sleepStarted < 500, 'abortableSleep must resolve immediately on abort');

  for (let attempt = 0; attempt <= 3; attempt++) {
    const cap = Math.min(4000, 350 * 2 ** attempt);
    const delay = computeJitteredDelayMs({ attempt, baseMs: 350, maxMs: 4000 });
    assert.ok(delay >= Math.floor(cap * 0.5) && delay <= cap, `delay ${delay} out of bounds for cap ${cap}`);
  }
  assert.equal(computeJitteredDelayMs({ retryAfterMs: 5000, maxMs: 1200 }), 5000);
  assert.equal(computeJitteredDelayMs({ retryAfterMs: 250, maxMs: 1200 }), 250);
});

test('fetchWithRetry fails fast near timeoutMs on a stalled response body without retrying', async () => {
  let requests = 0;
  const server = await startServer((req, res) => {
    requests++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders?.();
    res.write('{"partial":');
    // Never end the response; the client per-attempt timeout must abort the stall.
  });
  try {
    const started = Date.now();
    await assert.rejects(
      () =>
        fetchWithRetry(`${server.baseUrl}/stall`, {
          timeoutMs: 400,
          maxRetries: 2,
          baseDelayMs: 20,
          readBody: 'text',
        }),
      (err) => {
        assert.equal(err.timedOut, true);
        assert.equal(err.code, 'ETIMEDOUT');
        assert.equal(err.attempts, 1);
        return true;
      },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 250, `expected to wait for body timeout, got ${elapsed}ms`);
    assert.ok(elapsed < 2500, `stalled body should fail promptly, took ${elapsed}ms`);
    assert.equal(requests, 1, 'stalled body reads must not be retried');
  } finally {
    await server.close();
  }
});

test('fetchWithRetry completes a high-latency successful response when latency stays below timeout', async () => {
  const server = await startServer((req, res) => {
    setTimeout(() => sendJson(res, { data: [{ id: 'slow-model' }] }), 120);
  });
  try {
    const started = Date.now();
    const result = await fetchWithRetry(`${server.baseUrl}/slow`, {
      timeoutMs: 1000,
      maxRetries: 2,
      baseDelayMs: 20,
      readBody: 'json',
    });
    const elapsed = Date.now() - started;
    assert.equal(result.response.status, 200);
    assert.deepEqual(result.data, { data: [{ id: 'slow-model' }] });
    assert.equal(result.timedOut, false);
    assert.equal(result.attempts, 1);
    assert.ok(elapsed >= 100 && elapsed < 1000, `unexpected latency ${elapsed}ms`);
  } finally {
    await server.close();
  }
});

test('fetchHttpModels recovers from a single TCP reset blip', async () => {
  const chaos = createChaosHandler((req, res) => {
    sendJson(res, { data: [{ id: 'model-b' }, { id: 'model-a' }] });
  });
  const server = await startServer(chaos.handler);
  try {
    const result = await fetchHttpModels({
      baseUrl: `${server.baseUrl}/v1`,
      apiKey: 'sk-chaos-key-123456',
      timeoutMs: 3000,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.models, ['model-a', 'model-b']);
    assert.equal(chaos.requests, 2);
  } finally {
    await server.close();
  }
});

test('queryKeyBalance recovers from a single TCP reset blip', async () => {
  const chaos = createChaosHandler((req, res) => {
    sendJson(res, {
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '12.34' }],
    });
  });
  const server = await startServer(chaos.handler);
  try {
    const result = await queryKeyBalance({
      providerId: 'deepseek',
      templateId: 'deepseek',
      baseUrl: server.baseUrl,
      apiKey: 'sk-chaos-key-123456',
      timeoutMs: 3000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.remaining, 12.34);
    assert.equal(chaos.requests, 2);
  } finally {
    await server.close();
  }
});

test('fetchOpencodeGoUsage recovers from a single TCP reset blip', async () => {
  const chaos = createChaosHandler((req, res) => {
    sendJson(res, {
      usage: {
        rolling: { status: 'ok', percent: 20, resetsAt: '2026-12-18T08:00:00.000Z' },
        weekly: { status: 'ok', percent: 10, resetsAt: '2026-12-21T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 5, resetsAt: '2027-01-01T00:00:00.000Z' },
      },
    });
  });
  const server = await startServer(chaos.handler);
  try {
    const result = await fetchOpencodeGoUsage({
      apiKey: 'oc-chaos-key-123456',
      timeoutMs: 3000,
      fetchImpl: (url, init) => fetch(mapUrlToServer(server.baseUrl, url), init),
    });
    assert.equal(result.ok, true);
    assert.equal(result.rolling.remainingPercent, 80);
    assert.equal(chaos.requests, 2);
  } finally {
    await server.close();
  }
});

test('fetchOpencodeModelEfforts recovers from a single TCP reset blip', async () => {
  const chaos = createChaosHandler((req, res) => {
    sendJson(res, {
      data: [
        {
          id: 'deepseek-v4.1-flash',
          capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
        },
      ],
    });
  });
  const server = await startServer(chaos.handler);
  try {
    const result = await fetchOpencodeModelEfforts({
      timeoutMs: 3000,
      fetchImpl: (url, init) => fetch(mapUrlToServer(server.baseUrl, url), init),
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.modelEfforts['deepseek-v4.1-flash'], ['low', 'high', 'max']);
    assert.equal(chaos.requests, 2);
  } finally {
    await server.close();
  }
});

test('checkGithubRelease recovers from a single TCP reset blip', async () => {
  const chaos = createChaosHandler((req, res) => {
    sendJson(res, {
      tag_name: 'v2.0.0',
      html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v2.0.0',
      body: 'chaos recovery release',
      assets: [
        {
          name: 'model-scheduler-plugin.zip',
          browser_download_url:
            'https://github.com/EncoTime/Model_Scheduler/releases/download/v2.0.0/model-scheduler-plugin.zip',
        },
        {
          name: 'SHA256SUMS.txt',
          browser_download_url:
            'https://github.com/EncoTime/Model_Scheduler/releases/download/v2.0.0/SHA256SUMS.txt',
        },
      ],
    });
  });
  const server = await startServer(chaos.handler);
  try {
    const result = await checkGithubRelease({
      currentVersion: '1.0.4',
      repo: 'EncoTime/Model_Scheduler',
      fetchImpl: (url, init) => fetch(mapUrlToServer(server.baseUrl, url), init),
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'update_available');
    assert.equal(result.latestVersion, '2.0.0');
    assert.equal(chaos.requests, 2);
  } finally {
    await server.close();
  }
});

test('runHttpTask preserves err.cause.code (ECONNRESET) in both code and error/stderr message', async () => {
  const server = await startServer((req, res) => {
    resetSocket(req);
  });
  try {
    const result = await runHttpTask({
      prompt: 'Chaos reset',
      model: 'chaos-model',
      baseUrl: `${server.baseUrl}/v1`,
      wireApi: 'chat',
      apiKey: 'sk-chaos-http-runner',
      stage: 'plan',
      timeoutSec: 5,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ECONNRESET');
    assert.ok(result.error.includes('ECONNRESET'), `expected ECONNRESET in error: ${result.error}`);
    assert.ok(result.stderr.includes('ECONNRESET'), `expected ECONNRESET in stderr: ${result.stderr}`);
    assert.notEqual(result.timedOut, true);
    assert.notEqual(result.aborted, true);
  } finally {
    await server.close();
  }
});

test('ModelRouter single-key provider recovers transparently from a single 503 or ECONNRESET blip via one jittered retry without key cooldown', async () => {
  const failureCases = [
    {
      label: '503',
      failure: {
        ok: false,
        status: 503,
        error: '503 Service Unavailable',
        stderr: '503 Service Unavailable',
        stdout: '',
        durationMs: 5,
      },
    },
    {
      label: 'ECONNRESET',
      failure: {
        ok: false,
        error: 'fetch failed (ECONNRESET)',
        stderr: 'fetch failed (ECONNRESET)',
        code: 'ECONNRESET',
        stdout: '',
        durationMs: 5,
      },
    },
  ];

  for (const { label, failure } of failureCases) {
    await withRouterStore('ms-net-router-single-', async (store) => {
      const provider = await store.addProvider({ templateId: 'openai', name: 'Chaos OpenAI' });
      await store.addKey(provider.id, { label: 'K1', secret: 'sk-chaos-single-key-111111' });
      await store.updateRouting({
        plan: [
          {
            id: 'slot-chaos-single',
            providerId: provider.id,
            model: 'chaos-model',
            label: 'Chaos Single',
            enabled: true,
            runner: 'http',
          },
        ],
        implement: [],
      });

      const logger = createCaptureLogger();
      let calls = 0;
      const router = new ModelRouter({
        store,
        cliManager: { resolveExecutable: async () => null },
        agyQuotaCache: { getQuota: async () => ({ ok: true, groups: [] }) },
        logger,
        transientRetryBaseMs: 5,
        customRunners: {
          http: async ({ apiKey }) => {
            calls++;
            assert.equal(apiKey, 'sk-chaos-single-key-111111');
            if (calls === 1) return { ...failure };
            return { ok: true, output: `recovered from ${label}`, durationMs: 10, exitCode: 0 };
          },
        },
      });

      const result = await router.execute({ stage: 'plan', prompt: 'Single blip chaos' });
      assert.equal(result.ok, true, `${label}: should recover via jitter retry`);
      assert.equal(result.output, `recovered from ${label}`);
      assert.equal(calls, 2, `${label}: expected exactly one retry`);
      assert.ok(
        logger.events.some((entry) => entry.event === 'run.attempt.jitter_retry'),
        `${label}: expected run.attempt.jitter_retry log`,
      );

      const slot = store.config.routing.plan[0];
      assert.equal(store.getProviderCooldown(`${slot.providerId}:${slot.model}`), null);
      const key = store.secrets.keys[slot.providerId][0];
      assert.equal(key.cooldownUntil, null, `${label}: healthy key must not be cooled down`);
      assert.notEqual(key.status, 'cooldown', `${label}: healthy key must not be marked cooldown`);
    });
  }
});

test('ModelRouter multi-key provider outage stops after Slot 1 retry, sets provider cooldown, leaves K1/K2/K3 healthy, and fails over to Slot 2 without calling K2/K3', async () => {
  await withRouterStore('ms-net-router-outage-', async (store) => {
    const outageProvider = await store.addProvider({ templateId: 'openai', name: 'Outage Provider' });
    const healthyProvider = await store.addProvider({ templateId: 'openai', name: 'Healthy Provider' });
    await store.addKey(outageProvider.id, { label: 'K1', secret: 'sk-outage-k1-111111' });
    await store.addKey(outageProvider.id, { label: 'K2', secret: 'sk-outage-k2-222222' });
    await store.addKey(outageProvider.id, { label: 'K3', secret: 'sk-outage-k3-333333' });
    await store.addKey(healthyProvider.id, { label: 'K4', secret: 'sk-healthy-k4-444444' });
    await store.updateRouting({
      plan: [
        {
          id: 'slot-outage',
          providerId: outageProvider.id,
          model: 'outage-model',
          label: 'Outage Slot',
          enabled: true,
          runner: 'http',
        },
        {
          id: 'slot-healthy',
          providerId: healthyProvider.id,
          model: 'healthy-model',
          label: 'Healthy Slot',
          enabled: true,
          runner: 'http',
        },
      ],
      implement: [],
    });

    const calls = [];
    const logger = createCaptureLogger();
    const router = new ModelRouter({
      store,
      cliManager: { resolveExecutable: async () => null },
      agyQuotaCache: { getQuota: async () => ({ ok: true, groups: [] }) },
      logger,
      transientRetryBaseMs: 5,
      customRunners: {
        http: async ({ model, apiKey }) => {
          calls.push({ model, apiKey });
          if (model === 'outage-model') {
            return {
              ok: false,
              status: 503,
              error: '503 Service Unavailable',
              stderr: '503 Service Unavailable',
              stdout: '',
              durationMs: 5,
            };
          }
          return { ok: true, output: 'healthy slot 2 output', durationMs: 10, exitCode: 0 };
        },
      },
    });

    const result = await router.execute({ stage: 'plan', prompt: 'Provider outage chaos' });
    assert.equal(result.ok, true);
    assert.equal(result.winnerProviderId, healthyProvider.id);
    assert.equal(result.output, 'healthy slot 2 output');
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0].providerId, outageProvider.id);
    assert.equal(result.attempts[0].outcome, 'failed');
    assert.equal(result.attempts[0].failureKind, FAILURE_KINDS.TRANSIENT_NETWORK);
    assert.equal(result.attempts[1].providerId, healthyProvider.id);
    assert.equal(result.attempts[1].outcome, 'succeeded');

    const outageCalls = calls.filter((call) => call.model === 'outage-model');
    const healthyCalls = calls.filter((call) => call.model === 'healthy-model');
    assert.equal(outageCalls.length, 2, 'Slot 1 should try once + one jitter retry only');
    assert.deepEqual(
      outageCalls.map((call) => call.apiKey),
      ['sk-outage-k1-111111', 'sk-outage-k1-111111'],
      'outage provider must not rotate to K2/K3',
    );
    assert.equal(healthyCalls.length, 1, 'Slot 2 should be invoked once');
    assert.equal(healthyCalls[0].apiKey, 'sk-healthy-k4-444444');
    assert.equal(logger.events.filter((entry) => entry.event === 'run.attempt.jitter_retry').length, 1);

    const cooldownKey = `${outageProvider.id}:outage-model`;
    const cooldown = store.getProviderCooldown(cooldownKey);
    assert.ok(cooldown, 'provider-level cooldown must be set');
    assert.equal(cooldown.status, 'cooldown');
    assert.ok(cooldown.until && Date.parse(cooldown.until) > Date.now(), 'provider cooldown must be active');

    for (const key of store.secrets.keys[outageProvider.id]) {
      assert.equal(key.cooldownUntil, null, `${key.label} must not be cooled down`);
      assert.notEqual(key.status, 'cooldown', `${key.label} must not be marked cooldown`);
    }

    // A subsequent run must skip the cooled-down provider slot cleanly with a skipped attempt record.
    const callsBefore = calls.length;
    const second = await router.execute({ stage: 'plan', prompt: 'Provider outage follow-up' });
    assert.equal(second.ok, true);
    assert.equal(second.winnerProviderId, healthyProvider.id);
    assert.equal(calls.length, callsBefore + 1, 'cooled provider slot must not be invoked again');
    assert.equal(calls.at(-1).model, 'healthy-model');
    assert.equal(second.attempts[0].providerId, outageProvider.id);
    assert.equal(second.attempts[0].outcome, 'skipped');
    assert.equal(second.attempts[0].failureKind, 'cooldown');
  });
});

test('ModelRouter aborts immediately during jitter retry backoff when cancelActiveRun() is called', async () => {
  await withRouterStore('ms-net-router-abort-', async (store) => {
    const provider = await store.addProvider({ templateId: 'openai', name: 'Abort Chaos Provider' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-abort-chaos-key-111111' });
    await store.updateRouting({
      plan: [
        {
          id: 'slot-abort',
          providerId: provider.id,
          model: 'abort-model',
          label: 'Abort Slot',
          enabled: true,
          runner: 'http',
        },
      ],
      implement: [],
    });

    let calls = 0;
    let markJitterStarted;
    const jitterStarted = new Promise((resolve) => {
      markJitterStarted = resolve;
    });
    const logger = {
      info() {},
      log() {},
      error() {},
      warn(category, event) {
        if (event === 'run.attempt.jitter_retry') markJitterStarted();
      },
    };
    const router = new ModelRouter({
      store,
      cliManager: { resolveExecutable: async () => null },
      agyQuotaCache: { getQuota: async () => ({ ok: true, groups: [] }) },
      logger,
      transientRetryBaseMs: 4000,
      customRunners: {
        http: async () => {
          calls++;
          return {
            ok: false,
            status: 503,
            error: '503 Service Unavailable',
            stderr: '503 Service Unavailable',
            stdout: '',
            durationMs: 5,
          };
        },
      },
    });

    const runPromise = router.execute({ stage: 'plan', prompt: 'Abort during jitter backoff' });
    await Promise.race([
      jitterStarted,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('jitter retry was not scheduled')), 2000);
        timer.unref?.();
      }),
    ]);

    const abortStarted = Date.now();
    const cancelResult = router.cancelActiveRun();
    assert.equal(cancelResult.cancelled, true);
    const result = await runPromise;
    const abortElapsed = Date.now() - abortStarted;

    assert.equal(result.ok, false);
    assert.equal(result.status, 'aborted');
    assert.equal(calls, 1, 'aborted run must not invoke the runner a second time');
    assert.ok(abortElapsed < 500, `abort must not wait out jitter backoff (took ${abortElapsed}ms)`);
  });
});

test('classifyFailure covers HTTP 408/529/524, ENETUNREACH, TLS disconnect, Gateway non-JSON HTML 200, and 503/529 Retry-After', () => {
  const transientCases = [
    { status: 408, message: 'Request Timeout' },
    { status: 529, message: 'Overloaded' },
    { status: 524, message: 'A timeout occurred' },
    { message: 'connect ENETUNREACH', code: 'ENETUNREACH' },
    { message: 'Client network socket disconnected before secure TLS connection was established' },
    { status: 200, message: 'Gateway returned non-JSON response. <html>502</html>' },
    { status: 503, message: 'Service Unavailable', headers: { 'retry-after': '6' } },
    { status: 529, message: 'Overloaded', headers: { 'Retry-After': '8' } },
  ];

  for (const input of transientCases) {
    const res = classifyFailure(input);
    assert.equal(res.kind, FAILURE_KINDS.TRANSIENT_NETWORK, JSON.stringify(input));
    assert.equal(res.retryable, true, JSON.stringify(input));
    assert.equal(res.providerOutage, true, JSON.stringify(input));
    assert.equal(res.penalizeKey, false, JSON.stringify(input));
    assert.equal(res.keyStatus, null, JSON.stringify(input));
    assert.ok(res.cooldownMs > 0, JSON.stringify(input));
  }

  const timeout408 = classifyFailure({ status: 408, message: 'Request Timeout' }, { networkCooldownSec: 25 });
  assert.equal(timeout408.cooldownMs, 25_000);
  const retry503 = classifyFailure({ status: 503, message: 'Service Unavailable', headers: { 'retry-after': '6' } });
  assert.equal(retry503.cooldownMs, 6_000);
  const retry529 = classifyFailure({ status: 529, message: 'Overloaded', headers: { 'Retry-After': '8' } });
  assert.equal(retry529.cooldownMs, 8_000);
  const textRetry = classifyFailure({ status: 503, stderr: 'HTTP 503; Retry-After: 9s' });
  assert.equal(textRetry.cooldownMs, 9_000);
  const causeNet = classifyFailure({ message: 'fetch failed', cause: { code: 'ENETUNREACH' } });
  assert.equal(causeNet.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(causeNet.providerOutage, true);
  const tlsErr = classifyFailure({ message: 'fetch failed', cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } });
  assert.equal(tlsErr.kind, FAILURE_KINDS.TRANSIENT_NETWORK);

  const packyPool = classifyFailure({ status: 403, message: 'usage_not_included' });
  assert.equal(packyPool.kind, FAILURE_KINDS.TRANSIENT_NETWORK);
  assert.equal(packyPool.sameKeyRetry, true);
  assert.equal(packyPool.providerOutage, false);
  assert.equal(packyPool.penalizeKey, false);

  assert.equal(classifyFailure({ status: 401, message: 'Unauthorized' }).providerOutage, false);
  assert.equal(classifyFailure({ status: 402, message: 'insufficient_quota' }).providerOutage, false);
  assert.equal(classifyFailure({ status: 429, message: 'Too Many Requests' }).providerOutage, false);
});

test('Batch 2 net-retry: retryAfterMs exceeding remaining budget bails out cleanly and hanging body cancel is bounded', async () => {
  // 1. retryAfterMs exceeding remaining budget returns immediately without sleeping/retrying
  let retryCalls = 0;
  const started1 = Date.now();
  const res1 = await fetchWithRetry('https://example.test/429', {
    timeoutMs: 200,
    maxRetries: 2,
    baseDelayMs: 10,
    maxDelayMs: 50,
    fetchImpl: async () => {
      retryCalls++;
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '10' } });
    },
  });
  assert.equal(retryCalls, 1);
  assert.equal(res1.response.status, 429);
  assert.ok(Date.now() - started1 < 500);

  // 2. Hanging response.body.cancel() is bounded and budget is rechecked before sleeping
  let cancelCalls = 0;
  let fetchCalls = 0;
  const started2 = Date.now();
  const res2 = await fetchWithRetry('https://example.test/503-hang-cancel', {
    timeoutMs: 300,
    maxRetries: 1,
    baseDelayMs: 50,
    maxDelayMs: 100,
    fetchImpl: async () => {
      fetchCalls++;
      return {
        ok: false,
        status: 503,
        headers: new Headers(),
        body: {
          cancel() {
            cancelCalls++;
            return new Promise(() => {}); // never resolves
          },
        },
      };
    },
  });
  assert.equal(cancelCalls, 1);
  assert.equal(fetchCalls, 2);
  assert.equal(res2.response.status, 503);
  assert.ok(Date.now() - started2 < 2500, 'hanging cancelResponseBody must be bounded');

  // 3. Post-cancel budget recheck skips sleep and retry when cancel consumed remaining budget
  let postCancelCalls = 0;
  const started3 = Date.now();
  const res3 = await fetchWithRetry('https://example.test/429-post-cancel-budget', {
    timeoutMs: 200,
    maxRetries: 1,
    baseDelayMs: 10,
    maxDelayMs: 50,
    fetchImpl: async () => {
      postCancelCalls++;
      return {
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '1.35' }), // 1350ms < 2200ms pre-cancel; tight cancel cap hits 850ms timeout -> bail out cleanly
        body: {
          cancel() {
            return new Promise(() => {});
          },
        },
      };
    },
  });
  assert.equal(postCancelCalls, 1, 'must bail out cleanly when post-cancel budget cannot fit retryAfterMs');
  assert.equal(res3.response.status, 429);
  assert.ok(Date.now() - started3 < 2000, 'post-cancel bailout must not sleep for retryAfterMs');
});

test('fetchWithRetry enforces maxBodyBytes for Content-Length, streaming chunks, and fallback readers without retrying', async () => {
  // 1. Content-Length exceeding limit fails fast with ERESPONSE_TOO_LARGE and 1 attempt
  let clCalls = 0;
  let clCancelled = false;
  await assert.rejects(
    () =>
      fetchWithRetry('https://example.test/too-large-header', {
        maxRetries: 2,
        readBody: 'text',
        maxBodyBytes: 100,
        fetchImpl: async () => {
          clCalls++;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': '200' }),
            body: {
              cancel() {
                clCancelled = true;
                return Promise.resolve();
              },
            },
          };
        },
      }),
    (err) => err?.code === 'ERESPONSE_TOO_LARGE',
  );
  assert.equal(clCalls, 1);
  assert.equal(clCancelled, true);

  // 2. Chunked ReadableStream exceeding limit cancels stream and fails fast without retry
  let streamCalls = 0;
  await assert.rejects(
    () =>
      fetchWithRetry('https://example.test/too-large-stream', {
        maxRetries: 2,
        readBody: 'json',
        maxBodyBytes: 16,
        fetchImpl: async () => {
          streamCalls++;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"a":"0123456789'));
                controller.enqueue(new TextEncoder().encode('0123456789"}'));
                controller.close();
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      }),
    (err) => err?.code === 'ERESPONSE_TOO_LARGE',
  );
  assert.equal(streamCalls, 1);

  // 3. Normal payloads within maxBodyBytes succeed for text, json, and arrayBuffer
  const textRes = await fetchWithRetry('https://example.test/ok-text', {
    readBody: 'text',
    maxBodyBytes: 64,
    fetchImpl: async () => new Response('hello world', { status: 200 }),
  });
  assert.equal(textRes.data, 'hello world');

  const jsonRes = await fetchWithRetry('https://example.test/ok-json', {
    readBody: 'json',
    maxBodyBytes: 64,
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  assert.deepEqual(jsonRes.data, { ok: true });

  const abRes = await fetchWithRetry('https://example.test/ok-ab', {
    readBody: 'arrayBuffer',
    maxBodyBytes: 64,
    fetchImpl: async () => new Response('abc', { status: 200 }),
  });
  assert.equal(Buffer.from(abRes.data).toString('utf8'), 'abc');
});

test('Round 6 net-retry: clears stale errors after HTTP response, bounds reader.cancel(), enforces json fallback limit, trims Retry-After, and defaults redirect error for auth headers', async () => {
  // 1. Stale ECONNRESET cleared when a later attempt returns HTTP 503
  let idx = 0;
  const staleRes = await fetchWithRetry('https://example.test/stale', {
    timeoutMs: 120,
    maxRetries: 2,
    baseDelayMs: 60,
    maxDelayMs: 60,
    fetchImpl: async () => {
      idx++;
      if (idx === 1) {
        await new Promise((r) => setTimeout(r, 80));
        const e = new Error('socket hang up');
        e.code = 'ECONNRESET';
        throw e;
      }
      return new Response('busy', { status: 503, headers: { 'Retry-After': '10' } });
    },
  });
  assert.equal(staleRes.response.status, 503);

  // 2. Stalled reader.cancel() still throws ERESPONSE_TOO_LARGE instead of hanging into ETIMEDOUT
  const hangingCancelStream = new ReadableStream({
    pull(ctrl) {
      ctrl.enqueue(new Uint8Array(2048));
    },
    cancel() {
      return new Promise(() => {});
    },
  });
  await assert.rejects(
    () =>
      fetchWithRetry('https://example.test/hang-cancel', {
        timeoutMs: 2500,
        maxRetries: 0,
        maxBodyBytes: 512,
        readBody: 'text',
        fetchImpl: async () => new Response(hangingCancelStream, { status: 200 }),
      }),
    (err) => err?.code === 'ERESPONSE_TOO_LARGE',
  );

  // 3. .json() fallback reader enforces maxBodyBytes
  await assert.rejects(
    () =>
      fetchWithRetry('https://example.test/json-fallback', {
        maxBodyBytes: 16,
        readBody: 'json',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ huge: 'x'.repeat(200) }),
        }),
      }),
    (err) => err?.code === 'ERESPONSE_TOO_LARGE',
  );

  // 4. Whitespace-only Retry-After preserves backoff instead of retrying at 0ms
  let wsCalls = 0;
  const wsStart = Date.now();
  await fetchWithRetry('https://example.test/ws-ra', {
    maxRetries: 1,
    baseDelayMs: 180,
    maxDelayMs: 180,
    fetchImpl: async () => {
      wsCalls++;
      if (wsCalls === 1) return { ok: false, status: 503, headers: { 'Retry-After': '   ' }, body: null };
      return new Response('ok', { status: 200 });
    },
  });
  assert.ok(Date.now() - wsStart >= 80);

  // 5. Sensitive auth headers default redirect to 'error'
  let seenRedirect;
  await fetchWithRetry('https://example.test/auth', {
    headers: { Authorization: 'Bearer test-token' },
    fetchImpl: async (_, init) => {
      seenRedirect = init.redirect;
      return new Response('ok', { status: 200 });
    },
  });
  assert.equal(seenRedirect, 'error');
});
