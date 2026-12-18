import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AgyQuotaCache } from '../src/server/agy-quota.mjs';
import { ModelRouter, resolveRuntimeRunner } from '../src/server/router.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { SchedulerStore } from '../src/server/store.mjs';

test('router skips exhausted agy quota, fails over across payg keys, and respects preferredProvider override', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-test-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    await store.updateRouting({
      plan: [
        { id: 's1', providerId: 'agy', model: 'Claude Opus 5.5 (thinking)', label: 'AGY Claude', enabled: true, quotaGroup: '' },
        { id: 's2', providerId: 'openai', model: 'gpt-6.3-astra', label: 'OpenAI Astra', enabled: true, quotaGroup: '' },
      ],
      implement: [],
    });
    await store.addKey('openai', { label: 'K1', secret: 'sk-key1-aaaaaaaa' });
    await store.addKey('openai', { label: 'K2', secret: 'sk-key2-bbbbbbbb' });

    const fakeCliManager = {
      async resolveExecutable(cli) {
        return { installed: true, executable: `/fake/${cli}` };
      },
    };

    const quotaCache = new AgyQuotaCache(async () => ({
      ok: true,
      groups: [
        { group: 'Claude & GPT', minRemainingPercent: 2, earliestResetAt: new Date(Date.now() + 600_000).toISOString(), windows: [] },
        { group: 'Gemini Pro', minRemainingPercent: 90, earliestResetAt: new Date(Date.now() + 600_000).toISOString(), windows: [] },
      ],
    }));

    const calls = [];
    const router = new ModelRouter({
      store,
      cliManager: fakeCliManager,
      agyQuotaCache: quotaCache,
      customRunners: {
        agy: async ({ model }) => {
          calls.push(`agy:${model}`);
          return { ok: true, output: `agy output (${model})`, durationMs: 50, exitCode: 0, stderr: '', stdout: '' };
        },
        codex: async ({ apiKey, model }) => {
          calls.push(`codex:${apiKey.slice(-4)}:${model}`);
          if (apiKey.endsWith('aaaa')) {
            return { ok: false, output: '', error: '429 Too Many Requests', stderr: 'rate_limit_exceeded', stdout: '', durationMs: 30, exitCode: 1 };
          }
          return { ok: true, output: 'Detailed plan from Astra 6.3', durationMs: 80, exitCode: 0, stderr: '', stdout: '' };
        },
        opencode: async () => ({ ok: true, output: '', durationMs: 10, exitCode: 0, stderr: '', stdout: '' }),
        dsh: async () => ({ ok: true, output: '', durationMs: 10, exitCode: 0, stderr: '', stdout: '' }),
        claude: async () => ({ ok: true, output: '', durationMs: 10, exitCode: 0, stderr: '', stdout: '' }),
      },
    });

    // 1. Default queue: AGY Claude (2% <= 5% skipped) -> OpenAI K1 (429) -> OpenAI K2 (succeeds)
    const res = await router.execute({ stage: 'plan', prompt: 'Plan feature X' });
    assert.equal(res.ok, true);
    assert.equal(res.winnerProviderId, 'openai');
    assert.equal(res.output, 'Detailed plan from Astra 6.3');
    assert.deepEqual(calls, ['codex:aaaa:gpt-6.3-astra', 'codex:bbbb:gpt-6.3-astra']);

    // 2. Global fatal client error (400 context_length_exceeded) stops immediately without burning keys or fallback providers
    const routerClientErr = new ModelRouter({
      store,
      cliManager: fakeCliManager,
      agyQuotaCache: quotaCache,
      customRunners: {
        ...router.runners,
        codex: async () => ({
          ok: false,
          output: '',
          error: 'invalid_request_error: context_length_exceeded',
          stderr: '400 context_length_exceeded',
          stdout: '',
          durationMs: 20,
          exitCode: 1,
        }),
      },
    });
    const errRes = await routerClientErr.execute({ stage: 'plan', prompt: 'Test 400', preferredProvider: 'openai' });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.status, 'client_error');
    assert.equal(errRes.attempts.length, 1);

    // 3. Hard recursion guard
    process.env.MODEL_SCHEDULER_DEPTH = '1';
    try {
      const blocked = await router.execute({ stage: 'plan', prompt: 'Nested call' });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.status, 'blocked_recursion');
    } finally {
      delete process.env.MODEL_SCHEDULER_DEPTH;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveRuntimeRunner dynamically picks CLI by protocol/model and falls back to direct HTTP in plan stage', async () => {
  const relayChat = { id: 'relay', name: 'MyRelay', kind: 'payg', cli: 'auto', wireApi: 'chat', defaultModel: '' };
  const relayAnthropic = { id: 'anth', name: 'AnthRelay', kind: 'payg', cli: 'auto', wireApi: 'anthropic', defaultModel: '' };

  const onlyCodex = { async resolveExecutable(id) { return id === 'codex' ? { executable: '/fake/codex' } : null; } };
  const dshAndCodex = { async resolveExecutable(id) { return id === 'dsh' || id === 'codex' ? { executable: `/fake/${id}` } : null; } };
  const noClis = { async resolveExecutable() { return null; } };

  // DeepSeek model on generic relay prefers dsh when installed, else codex
  const r1 = await resolveRuntimeRunner({ provider: relayChat, slot: { model: 'deepseek-chat', runner: 'auto' }, stage: 'implement', cliManager: dshAndCodex });
  assert.equal(r1.ok, true);
  assert.equal(r1.runnerId, 'dsh');

  const r2 = await resolveRuntimeRunner({ provider: relayChat, slot: { model: 'deepseek-chat', runner: 'auto' }, stage: 'implement', cliManager: onlyCodex });
  assert.equal(r2.ok, true);
  assert.equal(r2.runnerId, 'codex');

  // Zero local CLIs installed: Detail Planning seamlessly falls back to pure HTTP direct API
  const r3 = await resolveRuntimeRunner({ provider: relayChat, slot: { model: 'MiniMax-M4', runner: 'auto' }, stage: 'plan', cliManager: noClis });
  assert.equal(r3.ok, true);
  assert.equal(r3.runnerId, 'http');

  const r4 = await resolveRuntimeRunner({ provider: relayAnthropic, slot: { model: 'claude-sonnet-4-5', runner: 'auto' }, stage: 'plan', cliManager: noClis });
  assert.equal(r4.ok, true);
  assert.equal(r4.runnerId, 'http');

  // Implementation stage still requires a local CLI to edit workspace files
  const r5 = await resolveRuntimeRunner({ provider: relayChat, slot: { model: 'MiniMax-M4', runner: 'auto' }, stage: 'implement', cliManager: noClis });
  assert.equal(r5.ok, false);
  assert.equal(r5.runnerId, 'codex');

  // OpenCode Go with personal API key falls back to direct HTTP in plan stage if opencode CLI missing
  const opencodeProv = { id: 'opencode', name: 'OpenCode Go', kind: 'subscription', cli: 'opencode', wireApi: 'chat', defaultModel: '' };
  const r6 = await resolveRuntimeRunner({ provider: opencodeProv, slot: { model: 'deepseek-flash', runner: 'auto' }, stage: 'plan', cliManager: noClis, hasApiKey: true });
  assert.equal(r6.ok, true);
  assert.equal(r6.runnerId, 'http');

  const r7 = await resolveRuntimeRunner({ provider: opencodeProv, slot: { model: 'deepseek-flash', runner: 'auto' }, stage: 'plan', cliManager: noClis, hasApiKey: false });
  assert.equal(r7.ok, false);
  assert.equal(r7.runnerId, 'opencode');
});

test('runHttpTask supports Chat Completions, Responses API, and Anthropic Messages without any CLI', async () => {
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url.endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'chat plan ok' } }], usage: { prompt_tokens: 10, completion_tokens: 20 } }), { status: 200 });
    }
    if (url.endsWith('/responses')) {
      return new Response(JSON.stringify({ output_text: 'responses plan ok', usage: { input_tokens: 11, output_tokens: 22 } }), { status: 200 });
    }
    if (url.endsWith('/v1/messages')) {
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'anthropic plan ok' }], usage: { input_tokens: 12, output_tokens: 23 } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const cRes = await runHttpTask({ prompt: 'Hi', model: 'MiniMax-M4', baseUrl: 'https://api.minimaxi.com/v1', wireApi: 'chat', apiKey: 'sk-test-1234', stage: 'plan', fetchImpl: mockFetch });
  assert.equal(cRes.ok, true);
  assert.equal(cRes.output, 'chat plan ok');

  const rRes = await runHttpTask({ prompt: 'Hi', model: 'gpt-6.3-astra', baseUrl: 'https://relay.example.com/v1', wireApi: 'responses', apiKey: 'sk-test-1234', stage: 'plan', fetchImpl: mockFetch });
  assert.equal(rRes.ok, true);
  assert.equal(rRes.output, 'responses plan ok');

  const aRes = await runHttpTask({ prompt: 'Hi', model: 'claude-sonnet-4-5', baseUrl: 'https://api.anthropic.com', wireApi: 'anthropic', apiKey: 'sk-ant-1234', stage: 'plan', fetchImpl: mockFetch });
  assert.equal(aRes.ok, true);
  assert.equal(aRes.output, 'anthropic plan ok');
  assert.equal(seen[2].headers['x-api-key'], 'sk-ant-1234');
});

test('wireApi=chat non-Responses models prefer direct HTTP in plan stage even when codex is installed', async () => {
  const relayChat = { id: 'packycode', name: 'PackyCode', kind: 'payg', cli: 'auto', wireApi: 'chat', defaultModel: '' };
  const onlyCodex = { async resolveExecutable(id) { return id === 'codex' ? { executable: '/fake/codex' } : null; } };

  const geminiPlan = await resolveRuntimeRunner({
    provider: relayChat,
    slot: { model: 'gemini-4-neon', runner: 'auto' },
    stage: 'plan',
    cliManager: onlyCodex,
  });
  assert.equal(geminiPlan.ok, true);
  assert.equal(geminiPlan.runnerId, 'http');

  const gptPlan = await resolveRuntimeRunner({
    provider: relayChat,
    slot: { model: 'gpt-6.3-astra', runner: 'auto' },
    stage: 'plan',
    cliManager: onlyCodex,
  });
  assert.equal(gptPlan.ok, true);
  assert.equal(gptPlan.runnerId, 'codex');
});

test('Scheme A: startRun + waitForRun detaches cleanly before timeout without aborting background run and resumes to completion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-async-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'packycode', name: 'PackyCode' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-async-test-123456789' });
    await store.updateRouting({
      plan: [
        { id: 'slot-bad-model', providerId: provider.id, model: 'deleted-model', label: 'BadModel', enabled: true, runner: 'http' },
        { id: 'slot-good', providerId: provider.id, model: 'gemini-4-neon', label: 'GoodModel', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    const cliManager = { async resolveExecutable() { return { executable: '/fake' }; } };
    const agyQuotaCache = { async getQuota() { return { ok: false, groups: [] }; } };

    const router = new ModelRouter({
      store,
      cliManager,
      agyQuotaCache,
      customRunners: {
        http: async ({ model, signal }) => {
          if (model === 'deleted-model') {
            return { ok: false, status: 404, error: 'model_not_found', durationMs: 5 };
          }
          await new Promise((r) => setTimeout(r, 120));
          assert.equal(signal.aborted, false, 'waitForRun timeout must NOT abort the background run');
          return { ok: true, output: 'async completed output', durationMs: 120 };
        },
      },
    });

    const started = router.startRun({ stage: 'plan', prompt: 'Audit', workspacePath: dir });
    assert.equal(started.ok, true);

    // First wait is aborted early by a short-timeout MCP host signal -> must detach WITHOUT aborting background run
    const hostAbort = new AbortController();
    setTimeout(() => hostAbort.abort(), 25);
    const w1 = await router.waitForRun(started.runId, { waitMs: 5000, signal: hostAbort.signal });
    assert.equal(w1.done, false);
    assert.equal(w1.detachedBySignal, true);
    assert.equal(w1.runId, started.runId);
    assert.ok(router.getActiveRunSummary());

    // Second wait (poll_scheduler_run) completes cleanly after slot-bad-model skipped to slot-good
    const w2 = await router.waitForRun(started.runId, { waitMs: 5000 });
    assert.equal(w2.done, true);
    assert.equal(w2.result.ok, true);
    assert.equal(w2.result.winnerModel, 'gemini-4-neon');
    assert.equal(w2.result.output, 'async completed output');
    assert.equal(w2.result.attempts.length, 2);
    assert.equal(w2.result.attempts[0].failureKind, 'client_error');
    assert.ok(w2.result.attempts[1].keyMasked.includes('***'), `expected *** mask, got ${w2.result.attempts[1].keyMasked}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
