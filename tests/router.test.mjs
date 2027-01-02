import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AgyQuotaCache } from '#core/agy-quota.mjs';
import {
  DEFAULT_ENSEMBLE_QUORUM_GRACE_MS,
  ModelRouter,
  filterGitChangesByTargetFiles,
  findEscapingTargetFiles,
  hasTargetFilesOverlap,
  isPathWithinTargetFiles,
  mergeUsage,
  normalizeTargetFiles,
  normalizeWorkspaceKey,
  resolveRuntimeRunner,
  workspacesOverlap,
} from '#core/router.mjs';
import { runHttpTask } from '#core/runners/http-runner.mjs';
import { SchedulerStore } from '#agy/store.mjs';

test('router skips exhausted agy quota, fails over across payg keys, and respects preferredProvider override', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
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

    // 2. context_length_exceeded (400) skips remaining keys on the slot without penalizing them and allows failover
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
    assert.equal(errRes.attempts.length, 2);
    assert.equal(errRes.attempts[0].providerId, 'openai');
    assert.equal(errRes.attempts[0].failureKind, 'client_error');
    assert.equal(errRes.attempts[1].providerId, 'agy');
    assert.equal(errRes.attempts[1].outcome, 'skipped');
    assert.equal(store.getPublicKeys('openai').every((k) => k.status !== 'invalid'), true);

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
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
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

test('Stage 3 wireApi=chat non-Responses model prefers dsh over codex, falls back cleanly, and preserves codex error id', async () => {
  const relayChat = { id: 'relay', name: 'MyRelay', kind: 'payg', cli: 'auto', wireApi: 'chat', defaultModel: '' };
  const bothInstalled = { async resolveExecutable(id) { return id === 'dsh' || id === 'codex' ? { executable: `/fake/${id}` } : null; } };
  const onlyCodex = { async resolveExecutable(id) { return id === 'codex' ? { executable: '/fake/codex' } : null; } };
  const noneInstalled = { async resolveExecutable() { return null; } };

  const both = await resolveRuntimeRunner({
    provider: relayChat,
    slot: { model: 'gemini-4-neon', runner: 'auto' },
    stage: 'implement',
    cliManager: bothInstalled,
  });
  assert.equal(both.ok, true);
  assert.equal(both.runnerId, 'dsh');

  const fallbackCodex = await resolveRuntimeRunner({
    provider: relayChat,
    slot: { model: 'gemini-4-neon', runner: 'auto' },
    stage: 'implement',
    cliManager: onlyCodex,
  });
  assert.equal(fallbackCodex.ok, true);
  assert.equal(fallbackCodex.runnerId, 'codex');

  const none = await resolveRuntimeRunner({
    provider: relayChat,
    slot: { model: 'gemini-4-neon', runner: 'auto' },
    stage: 'implement',
    cliManager: noneInstalled,
  });
  assert.equal(none.ok, false);
  assert.equal(none.runnerId, 'codex');
});

test('ModelRouter passes agyAllowCreditOverages to quota gate and agyExecMode to runner', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-agy-opts-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.updateProvider('agy', { agyAllowCreditOverages: true, agyExecMode: 'accept-edits' });
    await store.updateRouting({
      plan: [],
      implement: [
        { id: 's-agy', providerId: 'agy', model: 'Gemini 4 Neon (High)', label: 'AGY', enabled: true, quotaGroup: '' },
      ],
    });

    const quotaCache = new AgyQuotaCache(async () => ({
      ok: true,
      groups: [
        { group: 'Gemini Models', minRemainingPercent: 1, earliestResetAt: new Date(Date.now() + 600_000).toISOString(), windows: [] },
      ],
    }));
    const cliManager = { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } };

    let seenExecMode = '';
    const router = new ModelRouter({
      store,
      cliManager,
      agyQuotaCache: quotaCache,
      customRunners: {
        agy: async ({ agyExecMode }) => {
          seenExecMode = agyExecMode;
          return { ok: true, output: 'done', durationMs: 10, exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });

    const res = await router.execute({ stage: 'implement', prompt: 'Do change', workspacePath: dir });
    assert.equal(res.ok, true);
    assert.equal(seenExecMode, 'accept-edits');
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('ModelRouter scopes runner-specific options (Claude flags, sandbox, agyExecMode) strictly to matching runners', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-scoped-opts-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const codexProv = await store.addProvider({ templateId: 'packycode-codex', name: 'Packy Codex' });
    await store.addKey(codexProv.id, { label: 'K1', secret: 'sk-codex-scoped-123456' });
    const claudeProv = await store.addProvider({ templateId: 'packycode-claude', name: 'Packy Claude' });
    await store.addKey(claudeProv.id, { label: 'K1', secret: 'sk-claude-scoped-123456' });

    await store.updateRouting({
      plan: [
        { id: 's-codex', providerId: codexProv.id, model: 'gpt-5.4', label: 'Codex', enabled: true, runner: 'auto' },
        { id: 's-claude', providerId: claudeProv.id, model: 'claude-sonnet-4-5', label: 'Claude', enabled: true, runner: 'auto' },
      ],
      implement: [],
    });

    const seen = {};
    const cliManager = { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } };
    const router = new ModelRouter({
      store,
      cliManager,
      agyQuotaCache: { async getQuota() { return null; } },
      customRunners: {
        codex: async (opts) => {
          seen.codex = opts;
          return { ok: true, output: 'codex ok', durationMs: 10, exitCode: 0, stdout: '', stderr: '' };
        },
        claude: async (opts) => {
          seen.claude = opts;
          return { ok: true, output: 'claude ok', durationMs: 10, exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });

    const r1 = await router.execute({ stage: 'plan', prompt: 'p1', workspacePath: dir, preferredProvider: codexProv.id });
    assert.equal(r1.ok, true);
    assert.equal(seen.codex.sandbox, 'read-only');
    assert.equal('disableGitInstructions' in seen.codex, false);
    assert.equal('disable1mContext' in seen.codex, false);
    assert.equal('agyExecMode' in seen.codex, false);
    assert.equal('opencodeModelEfforts' in seen.codex, false);

    const r2 = await router.execute({ stage: 'plan', prompt: 'p2', workspacePath: dir, preferredProvider: claudeProv.id });
    assert.equal(r2.ok, true);
    assert.equal(seen.claude.disableGitInstructions, true);
    assert.equal(seen.claude.disable1mContext, false);
    assert.equal('sandbox' in seen.claude, false);
    assert.equal('agyExecMode' in seen.claude, false);
    assert.equal('opencodeModelEfforts' in seen.claude, false);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Scheme A: startRun + waitForRun detaches cleanly before timeout without aborting background run and resumes to completion', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-async-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'packycode', name: 'PackyCode' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-async-test-123456789', tokenGroup: 'deepseek-officially', groupSource: 'manual' });
    await store.updateRouting({
      plan: [
        { id: 'slot-bad-model', providerId: provider.id, tokenGroup: 'deepseek-officially', model: 'deleted-model', label: 'BadModel', enabled: true, runner: 'http' },
        { id: 'slot-good', providerId: provider.id, tokenGroup: 'deepseek-officially', model: 'gemini-4-neon', label: 'GoodModel', enabled: true, runner: 'http' },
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
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Stage 3 TIMEOUT failover skips slot with zero cooldown/penalty, tries 1 key only, injects handoff, and skips PackyCode alternate endpoint retry', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-timeout-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provA = await store.addProvider({ templateId: 'openai', name: 'OpenAI-A' });
    const provB = await store.addProvider({ templateId: 'openai', name: 'OpenAI-B' });
    const { added: k1 } = await store.addKey(provA.id, { label: 'K1', secret: 'sk-timeout-key1-1111' });
    await store.addKey(provA.id, { label: 'K2', secret: 'sk-timeout-key2-2222' });
    await store.addKey(provB.id, { label: 'KB', secret: 'sk-backup-key-3333' });

    const packy = await store.addProvider({ templateId: 'packycode', name: 'PackyTimeout' });
    await store.addKey(packy.id, { label: 'PK1', secret: 'sk-packy-timeout-4444', tokenGroup: 'codex', groupSource: 'manual' });

    await store.updateRouting({
      plan: [],
      implement: [
        { id: 'slot-a', providerId: provA.id, model: 'gpt-6.3-astra', label: 'A', enabled: true, runner: 'codex' },
        { id: 'slot-b', providerId: provB.id, model: 'gpt-6.3-astra', label: 'B', enabled: true, runner: 'codex' },
      ],
    });

    const cliManager = { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } };
    const agyQuotaCache = { async getQuota() { return { ok: false, groups: [] }; } };

    const seenCalls = [];
    let slotBPrompt = '';
    const router = new ModelRouter({
      store,
      cliManager,
      agyQuotaCache,
      customRunners: {
        codex: async ({ apiKey, baseUrl, prompt }) => {
          seenCalls.push({ apiKey: apiKey.slice(-4), baseUrl });
          if (apiKey.endsWith('1111') || apiKey.endsWith('2222')) {
            return {
              ok: false,
              output: '',
              error: 'Process timed out (no output for 300s)',
              stderr: '502 Bad Gateway',
              stdout: '',
              timedOut: true,
              timeoutReason: 'idle',
              durationMs: 300_000,
              exitCode: null,
            };
          }
          if (apiKey.endsWith('4444')) {
            return {
              ok: false,
              output: '',
              error: 'Process timed out (exceeded max runtime 900s while active)',
              stderr: '',
              stdout: '',
              timedOut: true,
              timeoutReason: 'hard_cap',
              durationMs: 900_000,
              exitCode: null,
            };
          }
          slotBPrompt = prompt;
          return { ok: true, output: 'implemented by slot B', durationMs: 120, exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });

    const res = await router.execute({ stage: 'implement', prompt: 'Implement feature Y', workspacePath: dir });
    assert.equal(res.ok, true);
    assert.equal(res.winnerProviderId, provB.id);
    assert.equal(res.attempts.length, 2);
    assert.equal(res.attempts[0].failureKind, 'timeout');
    assert.equal(res.attempts[0].durationMs, 300_000);
    // Only 1 key tried on slot A (did not burn K2)
    assert.deepEqual(
      seenCalls.map((c) => c.apiKey),
      ['1111', '3333'],
    );
    // Zero provider cooldown on slot A
    assert.equal(store.getProviderCooldown(`${provA.id}:gpt-6.3-astra`), null);
    // Zero key penalty on K1
    const storedK1 = store.secrets.keys[provA.id].find((k) => k.id === k1.id);
    assert.notEqual(storedK1.status, 'cooldown');
    assert.notEqual(storedK1.status, 'invalid');
    assert.notEqual(storedK1.status, 'exhausted');
    assert.equal(storedK1.cooldownUntil, null);
    // Immediate failover to slot B includes handoff prompt section
    assert.ok(slotBPrompt.includes('Failover Handoff') || slotBPrompt.includes('Prior attempt'), `expected handoff section in prompt: ${slotBPrompt}`);

    // PackyCode process timeout (hard_cap) must NOT retry alternate endpoint
    seenCalls.length = 0;
    await store.updateRouting({
      plan: [],
      implement: [
        { id: 'slot-packy', providerId: packy.id, tokenGroup: 'codex', model: 'gpt-6.3-astra', label: 'Packy', enabled: true, runner: 'codex' },
      ],
    });
    const packyRes = await router.execute({ stage: 'implement', prompt: 'Implement on Packy', workspacePath: dir });
    assert.equal(packyRes.ok, false);
    assert.equal(packyRes.attempts.length, 1);
    assert.equal(packyRes.attempts[0].failureKind, 'timeout');
    assert.equal(seenCalls.length, 1, 'PackyCode hard_cap timeout must not retry alternate endpoint');
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitUntil timed out');
}

const TIMEOUT_RESULT = {
  ok: false,
  output: '',
  error: 'Process timed out (no output for 300s)',
  stderr: '',
  stdout: '',
  timedOut: true,
  timeoutReason: 'idle',
  durationMs: 15,
  exitCode: null,
};

const ABORTED_RESULT = {
  ok: false,
  output: '',
  error: 'Task aborted by user.',
  stderr: '',
  stdout: '',
  aborted: true,
  durationMs: 1,
  exitCode: null,
};

test('ModelRouter tracks concurrent activeRuns, supports per-run vs cancel-all, provider caps, and concurrency reordering', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-concurrency-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const p1 = await store.addProvider({ templateId: 'openai', name: 'Conc-1' });
    const p2 = await store.addProvider({ templateId: 'openai', name: 'Conc-2' });
    await store.addKey(p1.id, { label: 'K1', secret: 'sk-conc-key-11111111' });
    await store.addKey(p2.id, { label: 'K2', secret: 'sk-conc-key-22222222' });
    await store.updateRouting({
      planMode: 'parallel',
      implementMode: 'serial',
      maxParallel: 4,
      plan: [
        { id: 's1', providerId: p1.id, model: 'm1', label: 'Slot1', enabled: true, runner: 'http' },
        { id: 's2', providerId: p2.id, model: 'm2', label: 'Slot2', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    const invocations = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ signal, model, apiKey }) => {
          invocations.push({ model, apiKey, signal });
          if (signal.aborted) return { ...ABORTED_RESULT };
          await new Promise((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', resolve, { once: true });
          });
          if (signal.aborted) return { ...ABORTED_RESULT };
          return { ok: true, output: `done-${model}`, durationMs: 5, exitCode: 0, stderr: '', stdout: '' };
        },
      },
    });

    const r1 = router.startRun({ stage: 'plan', prompt: 'Plan one', workspacePath: dir });
    assert.equal(r1.ok, true);
    assert.equal(r1.mode, 'parallel');
    const r2 = router.startRun({ stage: 'plan', prompt: 'Plan two', workspacePath: dir });
    assert.equal(r2.ok, true);
    assert.notEqual(r1.runId, r2.runId);

    // Admission dynamically clamps configured concurrency (4) to eligible plan models (2)
    const r3 = router.startRun({ stage: 'plan', prompt: 'Plan three', workspacePath: dir });
    assert.equal(r3.ok, false);
    assert.equal(r3.status, 'busy');
    assert.match(r3.error, /max concurrent plan runs \(2:/);
    assert.deepEqual(r3.attempts, []);
    assert.ok(Array.isArray(r3.activeRunIds) && r3.activeRunIds.includes(r1.runId) && r3.activeRunIds.includes(r2.runId));

    await waitUntil(() => router.activeRuns.size === 2 && invocations.length === 2);
    const summary = router.getActiveRunsSummary();
    assert.equal(summary.length, 2);
    assert.deepEqual(new Set(summary.map((s) => s.id)), new Set([r1.runId, r2.runId]));
    assert.equal(summary.every((s) => s.stage === 'plan' && s.mode === 'parallel'), true);
    assert.equal(router.getActiveRunSummary().id, summary[0].id);
    // Idle-first 3-tier reordering spreads the two concurrent runs across the two idle PAYG providers (cap = 2 each)
    assert.equal(router.providerInFlight.get(p1.id), 1);
    assert.equal(router.providerInFlight.get(p2.id), 1);
    assert.equal(router._isProviderAtCapacity(p1.id), false);
    assert.equal(router._isProviderAtCapacity(p2.id), false);

    // Per-run cancellation only aborts the targeted run
    const cancelOne = router.cancelActiveRun(r2.runId);
    assert.equal(cancelOne.cancelled, true);
    assert.equal(cancelOne.runId, r2.runId);
    assert.deepEqual(cancelOne.cancelledRunIds, [r2.runId]);
    assert.equal(typeof cancelOne.message, 'string');
    await waitUntil(() => invocations.some((i) => i.signal.aborted));
    assert.equal(router.activeRuns.get(r1.runId).controller.signal.aborted, false);
    const r2Result = await router.waitForRun(r2.runId, { waitMs: 2000 });
    assert.equal(r2Result.done, true);
    assert.equal(r2Result.result.ok, false);
    assert.equal(r2Result.result.status, 'aborted');
    await waitUntil(() => router.activeRuns.size === 1 && router.activeRuns.has(r1.runId));
    assert.deepEqual(router.getActiveRunsSummary().map((s) => s.id), [r1.runId]);

    const cancelUnknown = router.cancelActiveRun('run-missing');
    assert.equal(cancelUnknown.cancelled, false);
    assert.equal(cancelUnknown.runId, 'run-missing');
    assert.deepEqual(cancelUnknown.cancelledRunIds, []);

    // Omitting runId cancels all remaining active runs
    const cancelAll = router.cancelActiveRun();
    assert.equal(cancelAll.cancelled, true);
    assert.equal(cancelAll.runId, r1.runId);
    assert.deepEqual(cancelAll.cancelledRunIds, [r1.runId]);
    const r1Result = await router.waitForRun(r1.runId, { waitMs: 2000 });
    assert.equal(r1Result.result.ok, false);
    assert.equal(r1Result.result.status, 'aborted');
    await waitUntil(() => router.activeRuns.size === 0);
    await waitUntil(() => router.providerInFlight.size === 0);

    const cancelEmpty = router.cancelActiveRun();
    assert.equal(cancelEmpty.cancelled, false);
    assert.deepEqual(cancelEmpty.cancelledRunIds, []);

    // Serial plan mode rejects a second concurrent plan run
    await store.updateRouting({ planMode: 'serial' });
    const s1 = router.startRun({ stage: 'plan', prompt: 'Serial one', workspacePath: dir });
    assert.equal(s1.ok, true);
    assert.equal(s1.mode, 'serial');
    const s2 = router.startRun({ stage: 'plan', prompt: 'Serial two', workspacePath: dir });
    assert.equal(s2.ok, false);
    assert.equal(s2.status, 'busy');
    assert.equal(s2.runId, s1.runId);
    assert.ok(Array.isArray(s2.activeRunIds) && s2.activeRunIds.includes(s1.runId));
    assert.deepEqual(s2.attempts, []);
    router.cancelActiveRun();
    const s1Result = await router.waitForRun(s1.runId, { waitMs: 2000 });
    assert.equal(s1Result.result.status, 'aborted');
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // Compliance concurrency caps and reorder helper
    const agy = store.config.providers.agy;
    assert.equal(router._getProviderConcurrencyCap(agy), 1);
    assert.equal(router._getProviderConcurrencyCap(p1), 2);
    assert.equal(router._getProviderConcurrencyCap('agy'), 1);
    assert.equal(router._isProviderAtCapacity(agy), false);
    router._acquireProviderSlot(agy);
    assert.equal(router._isProviderAtCapacity(agy), true);
    assert.equal(router._isProviderAtCapacity('agy'), true);
    const reordered = router._reorderQueueForConcurrency([
      { id: 'q-agy', providerId: 'agy' },
      { id: 'q-p1', providerId: p1.id },
    ]);
    assert.deepEqual(reordered.map((s) => s.id), ['q-p1', 'q-agy']);
    router._releaseProviderSlot('agy');
    assert.equal(router._isProviderAtCapacity(agy), false);
    assert.equal(router.providerInFlight.size, 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Stage 3 parallel admission enforces maxParallel and same-workspace disjoint targetFiles isolation', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-target-files-'));
  try {
    const ws1 = join(dir, 'ws1');
    const ws2 = join(dir, 'ws2');
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });
    const store = new SchedulerStore(dir);
    await store.init();
    const p1 = await store.addProvider({ templateId: 'openai', name: 'Impl-1' });
    const p2 = await store.addProvider({ templateId: 'openai', name: 'Impl-2' });
    await store.addKey(p1.id, { label: 'K1', secret: 'sk-impl-key-11111111' });
    await store.addKey(p2.id, { label: 'K2', secret: 'sk-impl-key-22222222' });
    await store.updateRouting({
      implementMode: 'parallel',
      maxParallel: 4,
      plan: [],
      implement: [
        { id: 'impl-1', providerId: p1.id, model: 'gpt-6.3-astra', label: 'Impl1', enabled: true, runner: 'codex' },
        { id: 'impl-2', providerId: p2.id, model: 'gpt-6.3-astra', label: 'Impl2', enabled: true, runner: 'codex' },
      ],
    });
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        codex: async ({ signal }) => {
          if (signal.aborted) return { ...ABORTED_RESULT };
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
          return { ...ABORTED_RESULT };
        },
      },
    });

    const r1 = router.startRun({
      stage: 'implement',
      prompt: 'Edit A',
      workspacePath: ws1,
      targetFiles: ['src/a.js'],
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.mode, 'parallel');

    // Same workspace with empty targetFiles on new run is rejected
    const rMissing = router.startRun({
      stage: 'implement',
      prompt: 'Edit missing targets',
      workspacePath: ws1,
      targetFiles: [],
    });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.status, 'busy');
    assert.match(rMissing.error, /targetFiles/i);
    assert.deepEqual(rMissing.attempts, []);

    // Same workspace with exact/ancestor/descendant overlaps is rejected
    for (const overlapping of [['src/a.js'], ['src'], ['src/a.js/child.js'], ['./src\\a.js']]) {
      const blocked = router.startRun({
        stage: 'implement',
        prompt: 'Overlapping edit',
        workspacePath: ws1,
        targetFiles: overlapping,
      });
      assert.equal(blocked.ok, false, JSON.stringify(overlapping));
      assert.equal(blocked.status, 'busy');
      assert.match(blocked.error, /overlap/i);
    }

    // Different workspace does not require targetFiles for isolation against ws1
    const rOtherWs = router.startRun({
      stage: 'implement',
      prompt: 'Edit other workspace',
      workspacePath: ws2,
      targetFiles: [],
    });
    assert.equal(rOtherWs.ok, true);
    router.cancelActiveRun(rOtherWs.runId);
    const otherRes = await router.waitForRun(rOtherWs.runId, { waitMs: 2000 });
    assert.equal(otherRes.result.status, 'aborted');
    await waitUntil(() => router.activeRuns.size === 1 && router.activeRuns.has(r1.runId));

    // Disjoint targetFiles in same workspace runs concurrently
    const r2 = router.startRun({
      stage: 'implement',
      prompt: 'Edit B',
      workspacePath: ws1,
      targetFiles: ['src/b.js'],
    });
    assert.equal(r2.ok, true);
    assert.equal(router.activeRuns.size, 2);
    assert.deepEqual(router.activeRuns.get(r1.runId).targetFiles, ['src/a.js']);
    assert.deepEqual(router.activeRuns.get(r2.runId).targetFiles, ['src/b.js']);

    // Concurrency (4) is dynamically clamped to eligible implement models (2)
    const r3 = router.startRun({
      stage: 'implement',
      prompt: 'Edit C',
      workspacePath: ws1,
      targetFiles: ['src/c.js'],
    });
    assert.equal(r3.ok, false);
    assert.equal(r3.status, 'busy');
    assert.match(r3.error, /max concurrent implement runs \(2:/i);
    assert.ok(r3.activeRunIds.includes(r1.runId) && r3.activeRunIds.includes(r2.runId));

    const cancelled = router.cancelActiveRun();
    assert.equal(cancelled.cancelled, true);
    assert.deepEqual(new Set(cancelled.cancelledRunIds), new Set([r1.runId, r2.runId]));
    const [res1, res2] = await Promise.all([
      router.waitForRun(r1.runId, { waitMs: 2000 }),
      router.waitForRun(r2.runId, { waitMs: 2000 }),
    ]);
    assert.equal(res1.result.status, 'aborted');
    assert.equal(res2.result.status, 'aborted');
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Stage 2 race returns fast winner, cancels slow sibling with zero penalty, and caps teardown wait', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-race-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pFast = await store.addProvider({ templateId: 'openai', name: 'RaceFast' });
    const pSlow = await store.addProvider({ templateId: 'openai', name: 'RaceSlow' });
    await store.addKey(pFast.id, { label: 'KF', secret: 'sk-race-fast-11111111' });
    await store.addKey(pSlow.id, { label: 'KS', secret: 'sk-race-slow-22222222' });
    await store.updateRouting({
      planMode: 'race',
      plan: [
        { id: 'race-fast', providerId: pFast.id, model: 'fast', label: 'Fast', enabled: true, runner: 'http' },
        { id: 'race-slow', providerId: pSlow.id, model: 'slow', label: 'Slow', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    let slowMode = 'abort';
    let slowAborted = false;
    let releaseIgnoredSlow = null;
    const calls = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ model, signal }) => {
          calls.push(model);
          if (model === 'fast') {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return { ok: true, output: 'Fast plan A', durationMs: 10, exitCode: 0, stderr: '', stdout: '' };
          }
          if (slowMode === 'abort') {
            return await new Promise((resolve) => {
              const onAbort = () => {
                slowAborted = true;
                resolve({ ok: false, aborted: true, error: 'Process aborted by user', durationMs: 5 });
              };
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort, { once: true });
            });
          }
          // Deliberately ignores AbortSignal until manually released
          await new Promise((resolve) => {
            releaseIgnoredSlow = resolve;
          });
          return { ok: true, output: 'Late slow B', durationMs: 500, exitCode: 0, stderr: '', stdout: '' };
        },
      },
    });

    const res = await router.execute({ stage: 'plan', prompt: 'Race it', workspacePath: dir });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'race');
    assert.equal(res.winnerProviderId, pFast.id);
    assert.equal(res.output, 'Fast plan A');
    assert.equal(slowAborted, true);
    const fastAttempt = res.attempts.find((a) => a.providerId === pFast.id);
    const slowAttempt = res.attempts.find((a) => a.providerId === pSlow.id);
    assert.equal(fastAttempt.outcome, 'succeeded');
    assert.ok(slowAttempt);
    assert.equal(slowAttempt.outcome, 'cancelled_by_race');
    assert.equal(slowAttempt.failureKind, null);
    assert.equal(slowAttempt.error, '');
    assert.equal(calls.filter((m) => m === 'fast').length, 1);
    assert.equal(calls.filter((m) => m === 'slow').length, 1);
    // Zero provider/key cooldown penalty for the cancelled race loser
    assert.equal(store.getProviderCooldown(`${pSlow.id}:slow`), null);
    const slowKey = store.secrets.keys[pSlow.id][0];
    assert.equal(slowKey.cooldownUntil ?? null, null);
    assert.notEqual(slowKey.status, 'cooldown');
    assert.notEqual(slowKey.status, 'invalid');
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // Slow sibling ignoring signal must not block race winner beyond the short grace timer
    slowMode = 'ignore';
    calls.length = 0;
    const startedAt = Date.now();
    const res2 = await Promise.race([
      router.execute({ stage: 'plan', prompt: 'Race stubborn peer', workspacePath: dir }),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('race waited indefinitely for stubborn sibling')), 1500);
        timer.unref?.();
      }),
    ]);
    const elapsed = Date.now() - startedAt;
    assert.equal(res2.ok, true);
    assert.equal(res2.mode, 'race');
    assert.equal(res2.output, 'Fast plan A');
    assert.ok(elapsed < 1200, `race teardown wait was too long: ${elapsed}ms`);
    const stubbornAttempt = res2.attempts.find((a) => a.providerId === pSlow.id);
    assert.ok(stubbornAttempt);
    assert.equal(stubbornAttempt.outcome, 'cancelled_by_race');
    assert.equal(stubbornAttempt.failureKind, null);
    if (releaseIgnoredSlow) releaseIgnoredSlow();
    await waitUntil(() => router.providerInFlight.size === 0, 1000);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Stage 2 race falls back to slots #3+ after both fail, stops on fatal client_error, and falls back with <2 distinct providers', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-race-fallback-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'Race-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'Race-B' });
    const pC = await store.addProvider({ templateId: 'openai', name: 'Race-C' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-race-a-11111111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-race-b-22222222' });
    await store.addKey(pC.id, { label: 'KC', secret: 'sk-race-c-33333333' });
    await store.updateRouting({
      planMode: 'race',
      plan: [
        { id: 'ra', providerId: pA.id, model: 'a', label: 'A', enabled: true, runner: 'http' },
        { id: 'rb', providerId: pB.id, model: 'b', label: 'B', enabled: true, runner: 'http' },
        { id: 'rc', providerId: pC.id, model: 'c', label: 'C', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    let mode = 'both-fail';
    const calls = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ model }) => {
          calls.push(model);
          if (mode === 'fatal') {
            if (model === 'a') {
              return {
                ok: false,
                output: '',
                error: 'invalid_request_error: context_length_exceeded',
                stderr: '400 context_length_exceeded',
                stdout: '',
                durationMs: 10,
                exitCode: 1,
              };
            }
            if (model === 'c') {
              return { ok: true, output: 'Fallback C plan', durationMs: 20, exitCode: 0, stderr: '', stdout: '' };
            }
            return { ...TIMEOUT_RESULT };
          }
          if (model === 'c') {
            return { ok: true, output: 'Fallback C plan', durationMs: 20, exitCode: 0, stderr: '', stdout: '' };
          }
          return { ...TIMEOUT_RESULT };
        },
      },
    });

    const res = await router.execute({ stage: 'plan', prompt: 'Race fallback', workspacePath: dir });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'race');
    assert.equal(res.winnerProviderId, pC.id);
    assert.equal(res.output, 'Fallback C plan');
    assert.equal(res.attempts.length, 3);
    assert.equal(res.attempts.filter((a) => a.outcome === 'failed' && a.failureKind === 'timeout').length, 2);
    assert.equal(res.attempts[2].providerId, pC.id);
    assert.equal(res.attempts[2].outcome, 'succeeded');
    assert.deepEqual(new Set(calls), new Set(['a', 'b', 'c']));
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // context_length_exceeded in raced slots skips that slot without penalizing keys and fails over to #3
    mode = 'fatal';
    calls.length = 0;
    const fatalRes = await router.execute({ stage: 'plan', prompt: 'Race ctx failover', workspacePath: dir });
    assert.equal(fatalRes.ok, true);
    assert.equal(fatalRes.mode, 'race');
    assert.equal(fatalRes.winnerProviderId, pC.id);
    assert.equal(fatalRes.output, 'Fallback C plan');
    assert.equal(fatalRes.attempts.length, 3);
    assert.equal(fatalRes.attempts.some((a) => a.providerId === pA.id && a.failureKind === 'client_error'), true);
    assert.equal(calls.includes('c'), true);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // <2 distinct providers falls back to serial queue and reports mode 'serial'
    mode = 'both-fail';
    calls.length = 0;
    await store.updateRouting({
      plan: [{ id: 'solo', providerId: pA.id, model: 'solo', label: 'Solo', enabled: true, runner: 'http' }],
    });
    const soloRouter = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ model }) => {
          calls.push(model);
          return { ok: true, output: 'Solo plan', durationMs: 10, exitCode: 0, stderr: '', stdout: '' };
        },
      },
    });
    const soloRes = await soloRouter.execute({ stage: 'plan', prompt: 'Race solo', workspacePath: dir });
    assert.equal(soloRes.ok, true);
    assert.equal(soloRes.mode, 'serial');
    assert.equal(soloRes.output, 'Solo plan');
    assert.deepEqual(calls, ['solo']);
    assert.equal(soloRes.attempts.length, 1);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Stage 2 ensemble combines both candidates with summed usage, handles 1/2 success, falls back to #3, and handles <2 providers', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-ensemble-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'Ens-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'Ens-B' });
    const pC = await store.addProvider({ templateId: 'openai', name: 'Ens-C' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-ens-a-11111111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-ens-b-22222222' });
    await store.addKey(pC.id, { label: 'KC', secret: 'sk-ens-c-33333333' });
    await store.updateRouting({
      planMode: 'ensemble',
      plan: [
        { id: 'ea', providerId: pA.id, model: 'a', label: 'Candidate A Slot', enabled: true, runner: 'http' },
        { id: 'eb', providerId: pB.id, model: 'b', label: 'Candidate B Slot', enabled: true, runner: 'http' },
        { id: 'ec', providerId: pC.id, model: 'c', label: 'Candidate C Slot', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    let mode = 'both-succeed';
    const calls = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ model }) => {
          calls.push(model);
          if (model === 'a') {
            if (mode === 'one-succeeds') {
              return {
                ok: true,
                output: 'Only Candidate A spec',
                usage: { input_tokens: 10, output_tokens: 20 },
                durationMs: 40,
                exitCode: 0,
                stderr: '',
                stdout: '',
              };
            }
            if (mode === 'both-succeed') {
              return {
                ok: true,
                output: 'Spec from A',
                usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 3 },
                durationMs: 40,
                exitCode: 0,
                stderr: '',
                stdout: '',
              };
            }
            return { ...TIMEOUT_RESULT };
          }
          if (model === 'b') {
            if (mode === 'both-succeed') {
              return {
                ok: true,
                output: 'Spec from B',
                usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 4 },
                durationMs: 60,
                exitCode: 0,
                stderr: '',
                stdout: '',
              };
            }
            return { ...TIMEOUT_RESULT };
          }
          if (model === 'c') {
            return { ok: true, output: 'Fallback C spec', durationMs: 20, exitCode: 0, stderr: '', stdout: '' };
          }
          return { ...TIMEOUT_RESULT };
        },
      },
    });

    // 1. Both succeed -> combined Candidate A/B output, summed numeric usage, metadata only candidates
    const res = await router.execute({ stage: 'plan', prompt: 'Ensemble both', workspacePath: dir });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'ensemble');
    assert.equal(res.winnerProviderId, pA.id);
    assert.ok(res.output.startsWith('## Candidate A · Candidate A Slot ('));
    assert.ok(res.output.includes('Spec from A'));
    assert.ok(res.output.includes('\n\n---\n\n'));
    assert.ok(res.output.includes('## Candidate B · Candidate B Slot ('));
    assert.ok(res.output.includes('Spec from B'));
    assert.deepEqual(res.usage, { input_tokens: 15, output_tokens: 27, cache_read_input_tokens: 7 });
    assert.equal(res.candidates.length, 2);
    assert.deepEqual(res.candidates.map((c) => c.id), ['A', 'B']);
    assert.equal(res.candidates[0].providerId, pA.id);
    assert.equal(res.candidates[1].providerId, pB.id);
    assert.equal(res.candidates[0].label, 'Candidate A Slot');
    assert.equal(res.candidates[0].model, 'a');
    assert.equal(res.candidates[0].runner, 'http');
    assert.equal(res.candidates[0].durationMs, 40);
    assert.deepEqual(res.candidates[0].usage, { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 3 });
    for (const c of res.candidates) assert.equal(Object.hasOwn(c, 'output'), false);
    assert.equal(res.attempts.length, 2);
    const saved = store.getRuns().find((r) => r.id === res.runId);
    assert.ok(saved);
    assert.equal(saved.mode, 'ensemble');
    assert.equal(saved.candidates.length, 2);
    assert.equal(saved.candidates.every((c) => !Object.hasOwn(c, 'output')), true);
    assert.deepEqual(saved.usage, res.usage);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // 2. Exactly 1 succeeds -> winning output unchanged, 1-element candidates, both attempts recorded
    mode = 'one-succeeds';
    calls.length = 0;
    const oneRes = await router.execute({ stage: 'plan', prompt: 'Ensemble one', workspacePath: dir });
    assert.equal(oneRes.ok, true);
    assert.equal(oneRes.mode, 'ensemble');
    assert.equal(oneRes.winnerProviderId, pA.id);
    assert.equal(oneRes.output, 'Only Candidate A spec');
    assert.equal(oneRes.attemptedCount, 2);
    assert.equal(oneRes.candidates.length, 1);
    assert.equal(oneRes.candidates[0].id, 'A');
    assert.equal(oneRes.candidates[0].providerId, pA.id);
    assert.equal(Object.hasOwn(oneRes.candidates[0], 'output'), false);
    assert.equal(oneRes.attempts.length, 2);
    assert.equal(oneRes.attempts.filter((a) => a.outcome === 'succeeded').length, 1);
    assert.equal(oneRes.attempts.filter((a) => a.outcome === 'failed' && a.failureKind === 'timeout').length, 1);
    assert.deepEqual(new Set(calls), new Set(['a', 'b']));
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // 3. Both fail -> sequentially fall back to remaining #3+ slot while keeping mode ensemble
    mode = 'both-fail';
    calls.length = 0;
    const fallbackRes = await router.execute({ stage: 'plan', prompt: 'Ensemble fallback', workspacePath: dir });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.mode, 'ensemble');
    assert.equal(fallbackRes.attemptedCount, 3);
    assert.equal(fallbackRes.winnerProviderId, pC.id);
    assert.equal(fallbackRes.output, 'Fallback C spec');
    assert.equal(fallbackRes.attempts.length, 3);
    assert.equal(fallbackRes.attempts[2].providerId, pC.id);
    assert.equal(fallbackRes.attempts[2].outcome, 'succeeded');
    assert.deepEqual(new Set(calls), new Set(['a', 'b', 'c']));
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // 4. <2 distinct providers falls back to serial queue
    mode = 'both-succeed';
    calls.length = 0;
    await store.updateRouting({
      plan: [{ id: 'solo-ens', providerId: pA.id, model: 'solo', label: 'Solo Ensemble', enabled: true, runner: 'http' }],
    });
    const soloRouter = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ model }) => {
          calls.push(model);
          return { ok: true, output: 'Solo ensemble plan', durationMs: 10, exitCode: 0, stderr: '', stdout: '' };
        },
      },
    });
    const soloRes = await soloRouter.execute({ stage: 'plan', prompt: 'Ensemble solo', workspacePath: dir });
    assert.equal(soloRes.ok, true);
    assert.equal(soloRes.mode, 'serial');
    assert.equal(soloRes.output, 'Solo ensemble plan');
    assert.deepEqual(calls, ['solo']);
    assert.equal(soloRes.attempts.length, 1);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Stage 2 multi-model race runs 3 models, cancels all slow siblings, waits past early failure, and clamps configured 4 to 3 eligible models', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-race-multi-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pPayg = await store.addProvider({ templateId: 'openai', name: 'RacePayg' });
    await store.addKey(pPayg.id, { label: 'K1', secret: 'sk-race-multi-11111111' });
    await store.updateRouting({
      planMode: 'race',
      planConcurrency: 3,
      plan: [
        { id: 'race-sub', providerId: 'agy', model: 'sub-fast', label: 'Sub Fast', enabled: true, runner: 'auto' },
        { id: 'race-payg-1', providerId: pPayg.id, model: 'payg-one', label: 'PAYG One', enabled: true, runner: 'http' },
        { id: 'race-payg-2', providerId: pPayg.id, model: 'payg-two', label: 'PAYG Two', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    let scenario = 'fast-sub';
    const startedModels = [];
    const abortedModels = new Set();
    const runBranch = async ({ model, signal }) => {
      startedModels.push(model);
      const waitForAbort = () =>
        new Promise((resolve) => {
          const onAbort = () => {
            abortedModels.add(model);
            resolve({ ok: false, aborted: true, error: 'Task aborted by user.', durationMs: 5 });
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        });
      if (scenario === 'fast-sub') {
        if (model === 'sub-fast') {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return { ok: true, output: 'Fast sub plan', durationMs: 15, exitCode: 0, stderr: '', stdout: '' };
        }
        return waitForAbort();
      }
      if (scenario === 'early-fail') {
        if (model === 'sub-fast') {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { ...TIMEOUT_RESULT };
        }
        if (model === 'payg-one') {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { ok: true, output: 'Slow surviving plan', durationMs: 50, exitCode: 0, stderr: '', stdout: '' };
        }
        return waitForAbort();
      }
      if (model === 'sub-fast') {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { ok: true, output: 'Three branch winner', durationMs: 10, exitCode: 0, stderr: '', stdout: '' };
      }
      return waitForAbort();
    };
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: runBranch,
        agy: runBranch,
      },
    });

    // 1. 3-model race: 1 subscription + 2 distinct PAYG models, winner aborts both slow siblings.
    const res = await router.execute({ stage: 'plan', prompt: 'Race three', workspacePath: dir });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'race');
    assert.equal(res.winnerProviderId, 'agy');
    assert.equal(res.winnerModel, 'sub-fast');
    assert.equal(res.output, 'Fast sub plan');
    assert.deepEqual(new Set(startedModels), new Set(['sub-fast', 'payg-one', 'payg-two']));
    assert.equal(res.attempts.length, 3);
    assert.equal(res.attempts.find((a) => a.model === 'sub-fast')?.outcome, 'succeeded');
    for (const model of ['payg-one', 'payg-two']) {
      const attempt = res.attempts.find((a) => a.model === model);
      assert.ok(attempt, `missing attempt for ${model}`);
      assert.equal(attempt.outcome, 'cancelled_by_race');
      assert.equal(attempt.failureKind, null);
      assert.equal(attempt.error, '');
      assert.equal(abortedModels.has(model), true, `${model} should have been aborted`);
    }
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // 2. Early failure waits for remaining in-flight branches instead of short-circuiting.
    scenario = 'early-fail';
    startedModels.length = 0;
    abortedModels.clear();
    const failStart = Date.now();
    const failRes = await router.execute({ stage: 'plan', prompt: 'Race early fail', workspacePath: dir });
    assert.ok(Date.now() - failStart >= 35, 'race should keep waiting for remaining branches after early failure');
    assert.equal(failRes.ok, true);
    assert.equal(failRes.mode, 'race');
    assert.equal(failRes.winnerModel, 'payg-one');
    assert.equal(failRes.output, 'Slow surviving plan');
    assert.equal(failRes.attempts.length, 3);
    assert.equal(failRes.attempts.find((a) => a.model === 'sub-fast')?.outcome, 'failed');
    assert.equal(failRes.attempts.find((a) => a.model === 'payg-one')?.outcome, 'succeeded');
    const cancelledAfterFail = failRes.attempts.find((a) => a.model === 'payg-two');
    assert.ok(cancelledAfterFail);
    assert.equal(cancelledAfterFail.outcome, 'cancelled_by_race');
    assert.equal(cancelledAfterFail.failureKind, null);
    assert.equal(abortedModels.has('payg-two'), true);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // 3. Configured 4 with only 3 eligible models runs strictly 3 branches.
    scenario = 'wide-config';
    startedModels.length = 0;
    abortedModels.clear();
    await store.updateRouting({ maxParallel: 4 });
    assert.equal(store.config.routing.planConcurrency, 4);
    const wideRes = await router.execute({ stage: 'plan', prompt: 'Race configured four', workspacePath: dir });
    assert.equal(wideRes.ok, true);
    assert.equal(wideRes.mode, 'race');
    assert.equal(wideRes.output, 'Three branch winner');
    assert.equal(startedModels.length, 3);
    assert.deepEqual(new Set(startedModels), new Set(['sub-fast', 'payg-one', 'payg-two']));
    assert.equal(wideRes.attempts.length, 3);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Stage 2 multi-model ensemble supports 3 candidates, compactness prompt, summed usage, truncation, 2/3 partial success, and configured 4 clamping to 3', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-ensemble-multi-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'Ens3-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'Ens3-B' });
    const pC = await store.addProvider({ templateId: 'openai', name: 'Ens3-C' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-ens3-a-11111111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-ens3-b-22222222' });
    await store.addKey(pC.id, { label: 'KC', secret: 'sk-ens3-c-33333333' });
    await store.updateRouting({
      planMode: 'ensemble',
      planConcurrency: 3,
      plan: [
        { id: 'e3a', providerId: pA.id, model: 'ea', label: 'Ens A', enabled: true, runner: 'http' },
        { id: 'e3b', providerId: pB.id, model: 'eb', label: 'Ens B', enabled: true, runner: 'http' },
        { id: 'e3c', providerId: pC.id, model: 'ec', label: 'Ens C', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    const compactSuffix =
      '\n\nKeep your specification concise (<= 12,000 chars) since multiple candidate plans will be compared side by side.';
    let mode = 'all-success';
    const calls = [];
    const prompts = new Map();
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ model, prompt }) => {
          calls.push(model);
          prompts.set(model, prompt);
          if (mode === 'all-success') {
            const usageByModel = {
              ea: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 3 },
              eb: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 4 },
              ec: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 1 },
            };
            return {
              ok: true,
              output: `Spec from ${model}`,
              usage: usageByModel[model],
              durationMs: 40,
              exitCode: 0,
              stderr: '',
              stdout: '',
            };
          }
          if (mode === 'long') {
            const letter = model === 'ea' ? 'A' : model === 'eb' ? 'B' : 'C';
            return {
              ok: true,
              output: `${letter.repeat(12_500)}END_MARKER`,
              usage: { input_tokens: 1, output_tokens: 2 },
              durationMs: 20,
              exitCode: 0,
              stderr: '',
              stdout: '',
            };
          }
          if (mode === 'partial-two') {
            if (model === 'eb') return { ...TIMEOUT_RESULT };
            return {
              ok: true,
              output: `Partial spec ${model}`,
              usage:
                model === 'ea'
                  ? { input_tokens: 4, output_tokens: 5 }
                  : { input_tokens: 6, output_tokens: 7 },
              durationMs: 30,
              exitCode: 0,
              stderr: '',
              stdout: '',
            };
          }
          return {
            ok: true,
            output: `Wide spec ${model}`,
            usage: { input_tokens: 1, output_tokens: 1 },
            durationMs: 10,
            exitCode: 0,
            stderr: '',
            stdout: '',
          };
        },
      },
    });

    // 1. All 3 succeed -> A/B/C headers, compactness suffix, summed usage, attemptedCount 3.
    const res = await router.execute({ stage: 'plan', prompt: 'Ensemble three', workspacePath: dir });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'ensemble');
    assert.equal(res.attemptedCount, 3);
    assert.equal(res.candidates.length, 3);
    assert.deepEqual(res.candidates.map((c) => c.id), ['A', 'B', 'C']);
    for (const c of res.candidates) assert.equal(Object.hasOwn(c, 'output'), false);
    assert.ok(res.output.startsWith('## Candidate A · Ens A ('));
    assert.ok(res.output.includes('Spec from ea'));
    assert.ok(res.output.includes('\n\n---\n\n## Candidate B · Ens B ('));
    assert.ok(res.output.includes('Spec from eb'));
    assert.ok(res.output.includes('\n\n---\n\n## Candidate C · Ens C ('));
    assert.ok(res.output.includes('Spec from ec'));
    assert.deepEqual(res.usage, { input_tokens: 17, output_tokens: 30, cache_read_input_tokens: 8 });
    for (const model of ['ea', 'eb', 'ec']) {
      assert.ok(prompts.get(model)?.endsWith(compactSuffix), `${model} prompt missing compactness suffix`);
    }
    assert.equal(res.attempts.length, 3);
    assert.equal(res.attempts.every((a) => a.outcome === 'succeeded'), true);
    const saved = store.getRuns().find((r) => r.id === res.runId);
    assert.ok(saved);
    assert.equal(saved.attemptedCount, 3);
    assert.equal(saved.candidates.length, 3);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // 2. Candidate bodies >12,000 chars are truncated only for >=3 winners.
    mode = 'long';
    calls.length = 0;
    prompts.clear();
    const longRes = await router.execute({ stage: 'plan', prompt: 'Ensemble long', workspacePath: dir });
    assert.equal(longRes.ok, true);
    assert.equal(longRes.mode, 'ensemble');
    assert.equal(longRes.candidates.length, 3);
    assert.equal(longRes.output.split('\n\n[truncated for context budget]').length - 1, 3);
    assert.equal(longRes.output.includes('END_MARKER'), false);
    assert.ok(longRes.output.includes(`${'A'.repeat(12_000)}\n\n[truncated for context budget]`));
    assert.ok(longRes.output.includes(`${'B'.repeat(12_000)}\n\n[truncated for context budget]`));
    assert.ok(longRes.output.includes(`${'C'.repeat(12_000)}\n\n[truncated for context budget]`));
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // 3. 2/3 partial success -> winners relabeled sequentially A/B, usage only from winners, attemptedCount 3.
    mode = 'partial-two';
    calls.length = 0;
    prompts.clear();
    const partialRes = await router.execute({ stage: 'plan', prompt: 'Ensemble partial', workspacePath: dir });
    assert.equal(partialRes.ok, true);
    assert.equal(partialRes.mode, 'ensemble');
    assert.equal(partialRes.attemptedCount, 3);
    assert.equal(partialRes.candidates.length, 2);
    assert.deepEqual(partialRes.candidates.map((c) => c.id), ['A', 'B']);
    assert.deepEqual(partialRes.candidates.map((c) => c.providerId), [pA.id, pC.id]);
    assert.ok(partialRes.output.includes('## Candidate A · Ens A ('));
    assert.ok(partialRes.output.includes('## Candidate B · Ens C ('));
    assert.equal(partialRes.output.includes('## Candidate C'), false);
    assert.deepEqual(partialRes.usage, { input_tokens: 10, output_tokens: 12 });
    assert.equal(partialRes.attempts.length, 3);
    assert.equal(partialRes.attempts.filter((a) => a.outcome === 'succeeded').length, 2);
    assert.equal(partialRes.attempts.filter((a) => a.outcome === 'failed' && a.failureKind === 'timeout').length, 1);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // 4. Configured 4 with only 3 eligible models runs strictly 3 branches.
    mode = 'wide-config';
    calls.length = 0;
    prompts.clear();
    await store.updateRouting({ maxParallel: 4 });
    assert.equal(store.config.routing.planConcurrency, 4);
    const wideRes = await router.execute({ stage: 'plan', prompt: 'Ensemble configured four', workspacePath: dir });
    assert.equal(wideRes.ok, true);
    assert.equal(wideRes.mode, 'ensemble');
    assert.equal(wideRes.attemptedCount, 3);
    assert.equal(calls.length, 3);
    assert.equal(wideRes.candidates.length, 3);
    assert.deepEqual(wideRes.candidates.map((c) => c.id), ['A', 'B', 'C']);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Stage 2 parallel admission dynamically clamps configured concurrency 4 to 3 eligible models across subscription caps', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-parallel-clamp-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const p1 = await store.addProvider({ templateId: 'openai', name: 'Clamp-1' });
    await store.addKey(p1.id, { label: 'K1', secret: 'sk-clamp-key-11111111' });
    await store.updateRouting({
      planMode: 'parallel',
      maxParallel: 4,
      plan: [
        { id: 'c1', providerId: p1.id, model: 'm1', label: 'C1', enabled: true, runner: 'http' },
        { id: 'c2', providerId: p1.id, model: 'm2', label: 'C2', enabled: true, runner: 'http' },
        { id: 'c3', providerId: 'agy', model: 's1', label: 'C3', enabled: true, runner: 'auto' },
        { id: 'c4', providerId: 'agy', model: 's2', label: 'C4', enabled: true, runner: 'auto' },
      ],
      implement: [],
    });
    assert.equal(store.config.routing.planConcurrency, 4);

    const waitForAbort = async ({ signal }) => {
      if (signal.aborted) return { ...ABORTED_RESULT };
      await new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, { once: true });
      });
      return { ...ABORTED_RESULT };
    };
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: waitForAbort,
        agy: waitForAbort,
      },
    });

    const r1 = router.startRun({ stage: 'plan', prompt: 'Clamp one', workspacePath: dir });
    const r2 = router.startRun({ stage: 'plan', prompt: 'Clamp two', workspacePath: dir });
    const r3 = router.startRun({ stage: 'plan', prompt: 'Clamp three', workspacePath: dir });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    assert.equal(r1.mode, 'parallel');

    const r4 = router.startRun({ stage: 'plan', prompt: 'Clamp four', workspacePath: dir });
    assert.equal(r4.ok, false);
    assert.equal(r4.status, 'busy');
    assert.match(r4.error, /max concurrent plan runs \(3:/);

    router.cancelActiveRun();
    const waited = await Promise.all([
      router.waitForRun(r1.runId, { waitMs: 2000 }),
      router.waitForRun(r2.runId, { waitMs: 2000 }),
      router.waitForRun(r3.runId, { waitMs: 2000 }),
    ]);
    for (const w of waited) assert.equal(w.result.status, 'aborted');
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


async function createPluginVersionStore(dir) {
  const store = new SchedulerStore(dir);
  await store.init();
  const provider = await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
  await store.addKey(provider.id, { label: 'K1', secret: 'sk-version-key-1234567890' });
  await store.updateRouting({
    plan: [
      {
        id: 'slot-v',
        providerId: provider.id,
        model: 'gpt-6.3-astra',
        label: 'OpenAI',
        enabled: true,
        runner: 'http',
      },
    ],
    implement: [],
  });
  return store;
}

test('ModelRouter normalizes pluginVersion and persists it on runs.json, results, and run.finish log metadata', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-plugin-version-'));
  try {
    const store = await createPluginVersionStore(dir);
    const logEntries = [];
    const logger = {
      log(...args) {
        logEntries.push(args);
      },
      info() {},
      warn() {},
      error() {},
    };
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      logger,
      pluginVersion: '  v1.2.1  ',
      customRunners: {
        http: async () => ({ ok: true, output: 'versioned plan', durationMs: 12, exitCode: 0, stderr: '', stdout: '' }),
      },
    });
    assert.equal(router.pluginVersion, '1.2.1');

    const res = await router.execute({ stage: 'plan', prompt: 'Persist plugin version' });
    assert.equal(res.ok, true);
    assert.equal(res.pluginVersion, '1.2.1');

    const reloadedStore = new SchedulerStore(dir);
    await reloadedStore.init();
    const persisted = reloadedStore.getRuns().find((run) => run.id === res.runId);
    assert.ok(persisted);
    assert.equal(persisted.pluginVersion, '1.2.1');

    const finishLog = logEntries.find((args) => args[2] === 'run.finish');
    assert.ok(finishLog, 'expected run.finish log entry');
    assert.equal(finishLog[4].pluginVersion, '1.2.1');
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('ModelRouter omits pluginVersion from runs.json, results, and logs when unset or bare v', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-plugin-version-omit-'));
  try {
    const store = await createPluginVersionStore(dir);
    const cases = [
      { name: 'unset', pluginVersionArg: undefined },
      { name: 'empty', pluginVersionArg: '' },
      { name: 'bare v', pluginVersionArg: 'v' },
    ];

    for (const testCase of cases) {
      const logEntries = [];
      const logger = {
        log(...args) {
          logEntries.push(args);
        },
        info() {},
        warn() {},
        error() {},
      };
      const options = {
        store,
        cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
        agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
        logger,
        customRunners: {
          http: async () => ({ ok: true, output: 'unversioned plan', durationMs: 8, exitCode: 0, stderr: '', stdout: '' }),
        },
      };
      if (testCase.pluginVersionArg !== undefined) options.pluginVersion = testCase.pluginVersionArg;
      const router = new ModelRouter(options);
      assert.equal(router.pluginVersion, '', testCase.name);

      const res = await router.execute({ stage: 'plan', prompt: `Omit ${testCase.name}` });
      assert.equal(res.ok, true, testCase.name);
      assert.equal(Object.hasOwn(res, 'pluginVersion'), false, testCase.name);

      const finishLog = logEntries.find((args) => args[2] === 'run.finish');
      assert.ok(finishLog, testCase.name);
      assert.equal(Object.hasOwn(finishLog[4], 'pluginVersion'), false, testCase.name);

      const freshStore = new SchedulerStore(dir);
      await freshStore.init();
      const persisted = freshStore.getRuns().find((run) => run.id === res.runId);
      assert.ok(persisted, testCase.name);
      assert.equal(Object.hasOwn(persisted, 'pluginVersion'), false, testCase.name);
    }
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('ModelRouter startRun .catch fallback carries pluginVersion and omits it when unset or bare v', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-plugin-version-catch-'));
  try {
    const store = await createPluginVersionStore(dir);
    const makeRouter = (pluginVersionArg) => {
      const options = {
        store,
        cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
        agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      };
      if (pluginVersionArg !== undefined) options.pluginVersion = pluginVersionArg;
      const router = new ModelRouter(options);
      router._runQueue = async () => {
        throw new Error('simulated runner rejection');
      };
      return router;
    };

    const versionedRouter = makeRouter('v1.2.1');
    const fallback = await versionedRouter.execute({ stage: 'plan', prompt: 'Reject versioned run' });
    assert.equal(fallback.ok, false);
    assert.equal(fallback.status, 'failed');
    assert.equal(fallback.error, 'simulated runner rejection');
    assert.equal(fallback.pluginVersion, '1.2.1');

    for (const pluginVersionArg of [undefined, '', 'v']) {
      const router = makeRouter(pluginVersionArg);
      const unversionedFallback = await router.execute({ stage: 'plan', prompt: 'Reject unversioned run' });
      assert.equal(unversionedFallback.ok, false);
      assert.equal(unversionedFallback.status, 'failed');
      assert.equal(unversionedFallback.error, 'simulated runner rejection');
      assert.equal(Object.hasOwn(unversionedFallback, 'pluginVersion'), false);
    }
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('A1 workspace multi-model selection prefers CLI slots over pure HTTP and falls back with <2 CLI slots', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-a1-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pCli1 = await store.addProvider({ templateId: 'openai', name: 'A1-CLI1' });
    const pCli2 = await store.addProvider({ templateId: 'openai', name: 'A1-CLI2' });
    const pHttp = await store.addProvider({ templateId: 'openai', name: 'A1-HTTP' });
    await store.addKey(pCli1.id, { label: 'K1', secret: 'sk-a1-cli1-11111111' });
    await store.addKey(pCli2.id, { label: 'K2', secret: 'sk-a1-cli2-22222222' });
    await store.addKey(pHttp.id, { label: 'K3', secret: 'sk-a1-http-33333333' });
    await store.updateRouting({
      planMode: 'race',
      planConcurrency: 2,
      plan: [
        { id: 'http-slot', providerId: pHttp.id, model: 'gpt-6.3-astra', label: 'HTTP Slot', enabled: true, runner: 'http' },
        { id: 'cli-slot-1', providerId: pCli1.id, model: 'gpt-6.3-astra', label: 'CLI Slot 1', enabled: true, runner: 'codex' },
        { id: 'cli-slot-2', providerId: pCli2.id, model: 'gpt-6.3-astra', label: 'CLI Slot 2', enabled: true, runner: 'codex' },
      ],
      implement: [],
    });

    const calls = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        codex: async ({ model }) => {
          calls.push(`codex:${model}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { ok: true, output: `CLI plan ${model}`, durationMs: 5, exitCode: 0, stderr: '', stdout: '' };
        },
        http: async ({ model }) => {
          calls.push(`http:${model}`);
          return { ok: true, output: 'HTTP plan', durationMs: 5, exitCode: 0, stderr: '', stdout: '' };
        },
      },
    });
    const failover = store.config.failover;

    const selected = await router._selectMultiModelCandidates({
      runId: 'a1-select',
      stage: 'plan',
      queue: store.config.routing.plan,
      failover,
      maxCount: 2,
      workspacePath: dir,
    });
    assert.deepEqual(selected.selected.map((p) => p.slot.id), ['cli-slot-1', 'cli-slot-2']);
    assert.deepEqual(selected.remainingQueue.map((s) => s.id), ['http-slot']);

    const raceRes = await router.execute({ stage: 'plan', prompt: 'A1 race', workspacePath: dir });
    assert.equal(raceRes.ok, true);
    assert.equal(raceRes.mode, 'race');
    assert.equal(calls.some((c) => c.startsWith('http:')), false);
    assert.equal(calls.filter((c) => c.startsWith('codex:')).length, 2);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    calls.length = 0;
    await store.updateRouting({ planMode: 'ensemble' });
    const ensembleRes = await router.execute({ stage: 'plan', prompt: 'A1 ensemble', workspacePath: dir });
    assert.equal(ensembleRes.ok, true);
    assert.equal(ensembleRes.mode, 'ensemble');
    assert.equal(ensembleRes.candidates.length, 2);
    assert.deepEqual(
      new Set(ensembleRes.candidates.map((c) => c.providerId)),
      new Set([pCli1.id, pCli2.id]),
    );
    assert.equal(calls.some((c) => c.startsWith('http:')), false);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    calls.length = 0;
    await store.updateRouting({
      planMode: 'race',
      plan: [
        { id: 'http-slot', providerId: pHttp.id, model: 'gpt-6.3-astra', label: 'HTTP Slot', enabled: true, runner: 'http' },
        { id: 'cli-slot-1', providerId: pCli1.id, model: 'gpt-6.3-astra', label: 'CLI Slot 1', enabled: true, runner: 'codex' },
      ],
    });
    const fallbackSelected = await router._selectMultiModelCandidates({
      runId: 'a1-select-fallback',
      stage: 'plan',
      queue: store.config.routing.plan,
      failover,
      maxCount: 2,
      workspacePath: dir,
    });
    assert.deepEqual(fallbackSelected.selected.map((p) => p.slot.id), ['http-slot', 'cli-slot-1']);
    const fallbackRes = await router.execute({ stage: 'plan', prompt: 'A1 fallback', workspacePath: dir });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.mode, 'race');
    assert.equal(calls.some((c) => c.startsWith('http:')), true);
    assert.equal(calls.some((c) => c.startsWith('codex:')), true);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('A2 ensemble quorum grace returns Best-of-2 promptly and records straggler cancelled_by_race without penalty', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-a2-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'A2-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'A2-B' });
    const pC = await store.addProvider({ templateId: 'openai', name: 'A2-C' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-a2-a-11111111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-a2-b-22222222' });
    await store.addKey(pC.id, { label: 'KC', secret: 'sk-a2-c-33333333' });
    await store.updateRouting({
      planMode: 'ensemble',
      planConcurrency: 3,
      plan: [
        { id: 'a2-a', providerId: pA.id, model: 'fast-a', label: 'Fast A', enabled: true, runner: 'http' },
        { id: 'a2-b', providerId: pB.id, model: 'fast-b', label: 'Fast B', enabled: true, runner: 'http' },
        { id: 'a2-c', providerId: pC.id, model: 'slow-c', label: 'Slow C', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    let releaseStraggler = null;
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      ensembleQuorumGraceMs: 40,
      customRunners: {
        http: async ({ model }) => {
          if (model === 'slow-c') {
            return await new Promise((resolve) => {
              releaseStraggler = () =>
                resolve({
                  ok: true,
                  output: 'Late C spec',
                  usage: { input_tokens: 999, output_tokens: 999 },
                  durationMs: 500,
                  exitCode: 0,
                  stderr: '',
                  stdout: '',
                });
            });
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
          return {
            ok: true,
            output: `Fast spec ${model}`,
            usage: { input_tokens: 10, output_tokens: 2 },
            durationMs: 5,
            exitCode: 0,
            stderr: '',
            stdout: '',
          };
        },
      },
    });

    assert.equal(DEFAULT_ENSEMBLE_QUORUM_GRACE_MS, 90_000);
    const startedAt = Date.now();
    const res = await router.execute({ stage: 'plan', prompt: 'A2 ensemble', workspacePath: dir });
    const elapsed = Date.now() - startedAt;
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'ensemble');
    assert.equal(res.candidates.length, 2);
    assert.ok(res.output.includes('Fast spec fast-a'));
    assert.ok(res.output.includes('Fast spec fast-b'));
    assert.equal(res.output.includes('Late C spec'), false);
    assert.ok(elapsed < 1200, `ensemble quorum grace took too long: ${elapsed}ms`);

    const stragglerAttempt = res.attempts.find((a) => a.providerId === pC.id);
    assert.ok(stragglerAttempt);
    assert.equal(stragglerAttempt.outcome, 'cancelled_by_race');
    assert.equal(stragglerAttempt.failureKind, null);
    assert.equal(stragglerAttempt.durationMs, 0);
    assert.equal(stragglerAttempt.exitCode, null);
    assert.equal(stragglerAttempt.error, '');
    assert.equal(res.attempts.filter((a) => a.outcome === 'succeeded').length, 2);
    assert.equal(store.getProviderCooldown(`${pC.id}:slow-c`), null);
    const pCKey = store.secrets.keys[pC.id][0];
    assert.equal(pCKey.cooldownUntil ?? null, null);
    assert.notEqual(pCKey.status, 'cooldown');

    assert.equal(typeof releaseStraggler, 'function');
    releaseStraggler();
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('A3 mergeUsage accounts for per-item total_tokens and omits total_tokens when absent everywhere', () => {
  const merged = mergeUsage(
    { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    { input_tokens: 500, output_tokens: 50 },
  );
  assert.equal(merged.input_tokens, 600);
  assert.equal(merged.output_tokens, 70);
  assert.equal(merged.total_tokens, 670);

  const mergedWithPrompt = mergeUsage(
    { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    { input_tokens: 5, output_tokens: 2 },
  );
  assert.equal(mergedWithPrompt.total_tokens, 20);

  const withoutTotal = mergeUsage(
    { input_tokens: 10, output_tokens: 3 },
    { input_tokens: 4, output_tokens: 2 },
  );
  assert.deepEqual(withoutTotal, { input_tokens: 14, output_tokens: 5 });
  assert.equal(Object.hasOwn(withoutTotal, 'total_tokens'), false);
});

test('B1 parallel startRun reservations distribute simultaneous runs off subscription cap=1 provider', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const payg = await store.addProvider({ templateId: 'openai', name: 'B1-PAYG' });
    await store.addKey(payg.id, { label: 'KP', secret: 'sk-b1-payg-11111111' });
    await store.updateRouting({
      planMode: 'parallel',
      maxParallel: 2,
      planConcurrency: 2,
      plan: [
        { id: 'b1-sub', providerId: 'agy', model: 'sub-model', label: 'Sub Slot', enabled: true, runner: 'auto' },
        { id: 'b1-payg', providerId: payg.id, model: 'payg-model', label: 'Payg Slot', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    let activeSub = 0;
    let maxActiveSub = 0;
    const started = [];
    const waitForAbort = async ({ model, signal }) => {
      if (model === 'sub-model') {
        activeSub++;
        maxActiveSub = Math.max(maxActiveSub, activeSub);
      }
      started.push(model);
      if (signal.aborted) {
        if (model === 'sub-model') activeSub--;
        return { ...ABORTED_RESULT };
      }
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      if (model === 'sub-model') activeSub--;
      return { ...ABORTED_RESULT };
    };
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        agy: waitForAbort,
        http: waitForAbort,
      },
    });

    const r1 = router.startRun({ stage: 'plan', prompt: 'B1 one', workspacePath: dir });
    const r2 = router.startRun({ stage: 'plan', prompt: 'B1 two', workspacePath: dir });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.mode, 'parallel');
    assert.equal(r2.mode, 'parallel');
    await waitUntil(() => started.length === 2);
    assert.deepEqual(new Set(started), new Set(['sub-model', 'payg-model']));
    assert.equal(maxActiveSub, 1);
    assert.equal(router.providerInFlight.get('agy'), 1);
    assert.equal(router.providerInFlight.get(payg.id), 1);

    router.cancelActiveRun();
    const [w1, w2] = await Promise.all([
      router.waitForRun(r1.runId, { waitMs: 2000 }),
      router.waitForRun(r2.runId, { waitMs: 2000 }),
    ]);
    assert.equal(w1.result.status, 'aborted');
    assert.equal(w2.result.status, 'aborted');
    assert.equal(maxActiveSub, 1);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('B2 targetFiles root wildcard, nested workspace admission, and git change filtering helpers', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b2-'));
  try {
    const wsParent = join(dir, 'ws-parent');
    const wsChild = join(wsParent, 'child');
    await mkdir(wsChild, { recursive: true });
    await mkdir(join(wsParent, 'src'), { recursive: true });

    assert.deepEqual(
      normalizeTargetFiles([`  ${join(wsParent, 'src/a.js')}  `, 'src\\b.js', ' . ', ''], wsParent),
      ['src/a.js', 'src/b.js', '.'],
    );
    assert.deepEqual(normalizeTargetFiles([' . '], wsParent), ['.']);
    assert.equal(hasTargetFilesOverlap(['.'], ['src/a.js']), true);
    assert.equal(hasTargetFilesOverlap(['.'], ['src']), true);
    assert.equal(hasTargetFilesOverlap(['src'], ['src/a.js']), true);
    assert.equal(hasTargetFilesOverlap(['src/a.js'], ['lib/a.js']), false);

    assert.equal(workspacesOverlap('/tmp/ws', '/tmp/ws'), true);
    assert.equal(workspacesOverlap('/tmp/ws', '/tmp/ws/child'), true);
    assert.equal(workspacesOverlap('/tmp/ws/child', '/tmp/ws'), true);
    assert.equal(workspacesOverlap('/tmp/ws-a', '/tmp/ws-b'), false);
    assert.equal(workspacesOverlap('/', '/tmp/ws'), true);
    assert.equal(workspacesOverlap('', ''), true);
    assert.equal(workspacesOverlap('', '/tmp/ws'), false);

    const gitSnapshot = {
      isGitRepo: true,
      preExistingFiles: ['src/c.js', 'docs/x.md'],
      newlyChangedFiles: ['src/a.js', 'src/b.js', 'README.md'],
      allChangedFiles: ['src/a.js', 'src/b.js', 'README.md', 'src/c.js', 'docs/x.md'],
      diffStat: '2 files changed',
    };
    const scoped = filterGitChangesByTargetFiles(gitSnapshot, ['src']);
    assert.deepEqual(scoped.newlyChangedFiles, ['src/a.js', 'src/b.js']);
    assert.deepEqual(scoped.preExistingFiles, ['src/c.js']);
    assert.deepEqual(scoped.allChangedFiles, ['src/a.js', 'src/b.js', 'src/c.js']);
    assert.equal(scoped.diffStat, '2 files changed');
    const wildcardScoped = filterGitChangesByTargetFiles(gitSnapshot, ['.']);
    assert.deepEqual(wildcardScoped.newlyChangedFiles, gitSnapshot.newlyChangedFiles);
    assert.deepEqual(wildcardScoped.preExistingFiles, gitSnapshot.preExistingFiles);
    assert.deepEqual(wildcardScoped.allChangedFiles, gitSnapshot.allChangedFiles);

    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'B2-Impl' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-b2-impl-11111111' });
    await store.updateRouting({
      implementMode: 'parallel',
      maxParallel: 4,
      plan: [],
      implement: [
        { id: 'b2-impl-1', providerId: provider.id, model: 'gpt-a', label: 'Impl 1', enabled: true, runner: 'codex' },
        { id: 'b2-impl-2', providerId: provider.id, model: 'gpt-b', label: 'Impl 2', enabled: true, runner: 'codex' },
      ],
    });
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        codex: async ({ signal }) => {
          if (signal.aborted) return { ...ABORTED_RESULT };
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
          return { ...ABORTED_RESULT };
        },
      },
    });

    const parentRun = router.startRun({
      stage: 'implement',
      prompt: 'Edit parent',
      workspacePath: wsParent,
      targetFiles: ['src/a.js'],
    });
    assert.equal(parentRun.ok, true);
    assert.equal(parentRun.mode, 'parallel');

    const nestedRun = router.startRun({
      stage: 'implement',
      prompt: 'Edit nested workspace',
      workspacePath: wsChild,
      targetFiles: ['src/b.js'],
    });
    assert.equal(nestedRun.ok, false);
    assert.equal(nestedRun.status, 'busy');
    assert.equal(nestedRun.runId, parentRun.runId);
    assert.match(nestedRun.error, /nested workspace roots/i);

    router.cancelActiveRun(parentRun.runId);
    const parentResult = await router.waitForRun(parentRun.runId, { waitMs: 2000 });
    assert.equal(parentResult.result.status, 'aborted');
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('B2 Stage 3 parallel finalize scopes git changedFiles to targetFiles', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b2-git-'));
  try {
    const ws = join(dir, 'repo');
    await mkdir(ws, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: ws });
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'B2-Git-Impl' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-b2-git-11111111' });
    await store.updateRouting({
      implementMode: 'parallel',
      maxParallel: 2,
      plan: [],
      implement: [
        { id: 'b2-git-impl', providerId: provider.id, model: 'gpt-a', label: 'Git Impl', enabled: true, runner: 'codex' },
      ],
    });
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        codex: async () => {
          await mkdir(join(ws, 'src'), { recursive: true });
          await writeFile(join(ws, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
          await writeFile(join(ws, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');
          return { ok: true, output: 'Implemented a', durationMs: 10, exitCode: 0, stderr: '', stdout: '' };
        },
      },
    });

    const res = await router.execute({
      stage: 'implement',
      prompt: 'Edit only a.js',
      workspacePath: ws,
      targetFiles: ['src/a.js'],
    });
    assert.equal(res.ok, true);
    assert.ok(res.git);
    assert.deepEqual(res.git.newlyChangedFiles, ['src/a.js']);
    assert.deepEqual(res.git.preExistingFiles, []);
    assert.deepEqual(res.git.allChangedFiles, ['src/a.js']);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('B3 ensemble parent abort overrides one successful branch and finalizes aborted', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b3-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'B3-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'B3-B' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-b3-a-11111111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-b3-b-22222222' });
    await store.updateRouting({
      planMode: 'ensemble',
      planConcurrency: 2,
      plan: [
        { id: 'b3-a', providerId: pA.id, model: 'winner-a', label: 'Winner A', enabled: true, runner: 'http' },
        { id: 'b3-b', providerId: pB.id, model: 'pending-b', label: 'Pending B', enabled: true, runner: 'http' },
      ],
      implement: [],
    });
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ model, signal }) => {
          if (model === 'winner-a') {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return {
              ok: true,
              output: 'Winner A spec',
              durationMs: 5,
              exitCode: 0,
              stderr: '',
              stdout: '',
            };
          }
          return await new Promise((resolve) => {
            const onAbort = () =>
              resolve({
                ok: false,
                aborted: true,
                error: 'Task aborted by user.',
                durationMs: 5,
                exitCode: null,
                stderr: '',
                stdout: '',
              });
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          });
        },
      },
    });

    const started = router.startRun({ stage: 'plan', prompt: 'B3 abort', workspacePath: dir });
    assert.equal(started.ok, true);
    assert.equal(started.mode, 'ensemble');
    await waitUntil(
      () =>
        (router.providerInFlight.get(pA.id) || 0) === 0 &&
        (router.providerInFlight.get(pB.id) || 0) === 1,
    );
    const cancel = router.cancelActiveRun(started.runId);
    assert.equal(cancel.cancelled, true);
    const waited = await router.waitForRun(started.runId, { waitMs: 2000 });
    assert.equal(waited.done, true);
    const res = waited.result;
    assert.equal(res.ok, false);
    assert.equal(res.status, 'aborted');
    assert.equal(res.mode, 'ensemble');
    assert.equal(res.winnerProviderId, null);
    assert.equal(res.output, '');
    assert.equal(res.usage, null);
    assert.equal(res.error, 'Task aborted by user.');
    assert.equal(res.attempts.filter((a) => a.outcome === 'succeeded').length, 1);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 race cancel during sibling teardown finalizes aborted and holds slow sibling slot until exit', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-race-teardown-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pFast = await store.addProvider({ templateId: 'openai', name: 'Fast-Prov' });
    const pSlow = await store.addProvider({ templateId: 'openai', name: 'Slow-Prov' });
    await store.addKey(pFast.id, { label: 'KF', secret: 'sk-b1-fast-11111111' });
    await store.addKey(pSlow.id, { label: 'KS', secret: 'sk-b1-slow-22222222' });
    await store.updateRouting({
      planMode: 'race',
      planConcurrency: 2,
      plan: [
        { id: 'r-fast', providerId: pFast.id, model: 'fast-m', label: 'Fast', enabled: true, runner: 'http' },
        { id: 'r-slow', providerId: pSlow.id, model: 'slow-m', label: 'Slow', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    let releaseSlow = null;
    let slowAborted = false;
    let runId = '';
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ model, signal }) => {
          if (model === 'fast-m') {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return {
              ok: true,
              output: 'Fast winner output',
              usage: { input_tokens: 11, output_tokens: 5 },
              durationMs: 10,
              exitCode: 0,
              stderr: '',
              stdout: '',
            };
          }
          return await new Promise((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                slowAborted = true;
                // Trigger parent abort right during the 250ms teardown grace window
                router.cancelActiveRun(runId);
              },
              { once: true },
            );
            releaseSlow = () =>
              resolve({
                ok: false,
                aborted: true,
                error: 'late exit',
                durationMs: 400,
                exitCode: null,
                stderr: '',
                stdout: '',
              });
          });
        },
      },
    });

    const started = router.startRun({ stage: 'plan', prompt: 'cancel during teardown', workspacePath: dir });
    assert.equal(started.ok, true);
    runId = started.runId;

    const waited = await router.waitForRun(runId, { waitMs: 2000 });
    assert.equal(waited.done, true);
    assert.equal(slowAborted, true);
    assert.equal(waited.result.ok, false);
    assert.equal(waited.result.status, 'aborted');
    assert.equal(waited.result.winnerProviderId, null);
    assert.equal(waited.result.output, '');
    assert.equal(waited.result.usage, null);
    assert.equal(waited.result.error, 'Task aborted by user.');
    assert.ok(waited.result.attempts.some((a) => a.providerId === pFast.id && a.outcome === 'succeeded'));
    assert.ok(waited.result.attempts.some((a) => a.providerId === pSlow.id && a.outcome === 'failed' && a.failureKind === 'aborted'));

    // Slow sibling slot must stay held even past the 250ms teardown grace window
    assert.equal(router.providerInFlight.get(pSlow.id), 1);
    assert.equal(router.providerInFlight.get(pFast.id) || 0, 0);

    releaseSlow();
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 ensemble parent abort with stalled branch finishes bounded by teardown grace', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-ens-stall-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'Ens-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'Ens-B' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-b1-ensa-11111111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-b1-ensb-22222222' });
    await store.updateRouting({
      planMode: 'ensemble',
      planConcurrency: 2,
      plan: [
        { id: 'e-a', providerId: pA.id, model: 'm-a', label: 'A', enabled: true, runner: 'http' },
        { id: 'e-b', providerId: pB.id, model: 'm-b', label: 'B', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    const releases = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async () =>
          await new Promise((resolve) => {
            releases.push(() =>
              resolve({ ok: false, aborted: true, error: 'stalled exit', durationMs: 500, exitCode: null, stderr: '', stdout: '' }),
            );
          }),
      },
    });

    const started = router.startRun({ stage: 'plan', prompt: 'stalled ensemble abort', workspacePath: dir });
    assert.equal(started.ok, true);
    await waitUntil(() => releases.length === 2);

    const cancelAt = Date.now();
    router.cancelActiveRun(started.runId);
    const waited = await router.waitForRun(started.runId, { waitMs: 2000 });
    const elapsed = Date.now() - cancelAt;

    assert.equal(waited.done, true);
    assert.equal(waited.result.status, 'aborted');
    assert.equal(waited.result.winnerProviderId, null);
    assert.equal(waited.result.output, '');
    assert.equal(waited.result.error, 'Task aborted by user.');
    assert.ok(elapsed < 1000, `Expected bounded abort teardown (~250ms), took ${elapsed}ms`);

    // Both stalled branches hold slots until their finally runs
    assert.equal(router.providerInFlight.get(pA.id), 1);
    assert.equal(router.providerInFlight.get(pB.id), 1);
    for (const r of releases) r();
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 strict concurrency caps hold across competing preflights and saturated subscription retries', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-caps-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pPayg = await store.addProvider({ templateId: 'openai', name: 'Cap-PAYG' });
    await store.addKey(pPayg.id, { label: 'KP', secret: 'sk-b1-cap-payg-1111' });
    await store.updateRouting({
      planMode: 'parallel',
      maxParallel: 3,
      planConcurrency: 3,
      plan: [
        { id: 'c-sub', providerId: 'agy', model: 'sub-m', label: 'Sub', enabled: true, runner: 'agy' },
        { id: 'c-payg', providerId: pPayg.id, model: 'payg-m', label: 'PAYG', enabled: true, runner: 'codex' },
        { id: 'c-payg-2', providerId: pPayg.id, model: 'payg-m2', label: 'PAYG 2', enabled: true, runner: 'codex' },
      ],
      implement: [],
    });

    let activeSub = 0;
    let peakSub = 0;
    let activePayg = 0;
    let peakPayg = 0;
    let releaseSub = null;
    const router = new ModelRouter({
      store,
      cliManager: {
        async resolveExecutable(id) {
          // Force async gap during preflight so concurrent runs overlap here
          await new Promise((resolve) => setTimeout(resolve, 15));
          return { installed: true, executable: `/fake/${id}` };
        },
      },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        agy: async () => {
          activeSub++;
          peakSub = Math.max(peakSub, activeSub);
          try {
            return await new Promise((resolve) => {
              releaseSub = () =>
                resolve({ ok: true, output: 'sub ok', durationMs: 20, exitCode: 0, stderr: '', stdout: '' });
            });
          } finally {
            activeSub--;
          }
        },
        codex: async () => {
          activePayg++;
          peakPayg = Math.max(peakPayg, activePayg);
          try {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { ok: true, output: 'payg ok', durationMs: 20, exitCode: 0, stderr: '', stdout: '' };
          } finally {
            activePayg--;
          }
        },
      },
    });

    const r1 = router.startRun({ stage: 'plan', prompt: 'run 1', workspacePath: dir });
    const r2 = router.startRun({ stage: 'plan', prompt: 'run 2', workspacePath: dir });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    await waitUntil(() => typeof releaseSub === 'function');
    // While agy subscription is occupied (cap=1), enqueue a 3rd run targeting agy via preferredProvider
    // with NO healthy alternative (force all remaining to fail/skip) -> must record capacity skipped cleanly
    const r3 = router.startRun({
      stage: 'plan',
      prompt: 'run 3 saturated',
      workspacePath: dir,
      preferredProvider: 'agy',
    });
    assert.equal(r3.ok, true);
    const w3 = await router.waitForRun(r3.runId, { waitMs: 2000 });
    assert.equal(w3.done, true);
    assert.equal(w3.result.ok, true); // deferred agy, succeeded on payg!
    assert.equal(w3.result.winnerProviderId, pPayg.id);

    releaseSub();
    await Promise.all([
      router.waitForRun(r1.runId, { waitMs: 2000 }),
      router.waitForRun(r2.runId, { waitMs: 2000 }),
    ]);

    assert.equal(peakSub, 1);
    assert.ok(peakPayg <= 2, `peak PAYG exceeded cap 2: ${peakPayg}`);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // Saturated-only queue records skipped with failureKind=null, durationMs=0, zero cooldown/penalty
    await store.updateRouting({
      planMode: 'serial',
      plan: [{ id: 'only-sub', providerId: 'agy', model: 'sub-m', label: 'Sub', enabled: true, runner: 'agy' }],
    });
    assert.equal(router._acquireProviderSlot('agy'), true);
    assert.equal(router._acquireProviderSlot('agy'), false);
    const satRes = await router.execute({ stage: 'plan', prompt: 'saturated only' });
    assert.equal(satRes.ok, false);
    const capSkip = satRes.attempts.find((a) => a.providerId === 'agy');
    assert.ok(capSkip);
    assert.equal(capSkip.outcome, 'skipped');
    assert.equal(capSkip.failureKind, null);
    assert.equal(capSkip.durationMs, 0);
    assert.match(capSkip.error, /concurrency capacity/i);
    assert.equal(store.getProviderCooldown('agy:sub-m'), null);
    router._releaseProviderSlot('agy');
    assert.equal(router.providerInFlight.size, 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 preserves remaining queue order when HTTP deferred, avoids cursor advance on peek, and updates active.providerId', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-order-cursor-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pHttp = await store.addProvider({ templateId: 'openai', name: 'HTTP-Peek' });
    await store.updateProvider(pHttp.id, { rotationMode: 'round_robin' });
    const pCli1 = await store.addProvider({ templateId: 'openai', name: 'CLI-1' });
    const pCli2 = await store.addProvider({ templateId: 'openai', name: 'CLI-2' });
    const pCli3 = await store.addProvider({ templateId: 'openai', name: 'CLI-3' });
    await store.addKey(pHttp.id, { label: 'HK1', secret: 'sk-http-k1-11111111' });
    await store.addKey(pHttp.id, { label: 'HK2', secret: 'sk-http-k2-22222222' });
    await store.addKey(pCli1.id, { label: 'C1', secret: 'sk-cli1-k1-11111111' });
    await store.addKey(pCli2.id, { label: 'C2', secret: 'sk-cli2-k1-11111111' });
    await store.addKey(pCli3.id, { label: 'C3', secret: 'sk-cli3-k1-11111111' });

    const queue = [
      { id: 'slot-http-0', providerId: pHttp.id, model: 'http-m0', label: 'HTTP 0', enabled: true, runner: 'http' },
      { id: 'slot-cli-1', providerId: pCli1.id, model: 'cli-m1', label: 'CLI 1', enabled: true, runner: 'codex' },
      { id: 'slot-http-2', providerId: pHttp.id, model: 'http-m2', label: 'HTTP 2', enabled: true, runner: 'http' },
      { id: 'slot-cli-3', providerId: pCli2.id, model: 'cli-m3', label: 'CLI 2', enabled: true, runner: 'codex' },
      { id: 'slot-cli-4', providerId: pCli3.id, model: 'cli-m4', label: 'CLI 3', enabled: true, runner: 'codex' },
    ];
    await store.updateRouting({
      planMode: 'race',
      planConcurrency: 2,
      plan: queue,
      implement: [],
    });

    const cursorBefore = store.secrets.roundRobinCursor[pHttp.id] || 0;
    const observedActive = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        codex: async ({ model }) => {
          const snap = router.getActiveRunSummary();
          if (snap) observedActive.push({ providerId: snap.providerId, model: snap.model });
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { ok: true, output: `ok ${model}`, durationMs: 10, exitCode: 0, stderr: '', stdout: '' };
        },
        http: async ({ apiKey }) => ({ ok: true, output: apiKey, durationMs: 5, exitCode: 0, stderr: '', stdout: '' }),
      },
    });

    const sel = await router._selectMultiModelCandidates({
      runId: 'order-check',
      stage: 'plan',
      queue,
      failover: store.config.failover,
      maxCount: 2,
      workspacePath: dir,
      reserveSlots: false,
    });
    assert.deepEqual(sel.selected.map((p) => p.slot.id), ['slot-cli-1', 'slot-cli-3']);
    // Original queue order preserved across deferred HTTP and overflow CLI
    assert.deepEqual(sel.remainingQueue.map((s) => s.id), ['slot-http-0', 'slot-http-2', 'slot-cli-4']);
    // Excluded HTTP slots must NOT advance round-robin key cursor during peek
    assert.equal(store.secrets.roundRobinCursor[pHttp.id] || 0, cursorBefore);

    // active.providerId reflects first selected CLI in both race and ensemble
    const raceRes = await router.execute({ stage: 'plan', prompt: 'active race', workspacePath: dir });
    assert.equal(raceRes.ok, true);
    assert.equal(observedActive[0].providerId, pCli1.id);
    assert.equal(observedActive[0].model, 'cli-m1');
    assert.equal(store.secrets.roundRobinCursor[pHttp.id] || 0, cursorBefore);

    observedActive.length = 0;
    await store.updateRouting({ planMode: 'ensemble' });
    const ensRes = await router.execute({ stage: 'plan', prompt: 'active ensemble', workspacePath: dir });
    assert.equal(ensRes.ok, true);
    assert.equal(observedActive[0].providerId, pCli1.id);
    assert.equal(observedActive[0].model, 'cli-m1');
    assert.equal(store.secrets.roundRobinCursor[pHttp.id] || 0, cursorBefore);

    // Actual dispatch of HTTP slot advances round-robin cursor once
    const singleHttp = await router.execute({
      stage: 'plan',
      prompt: 'http dispatch',
      preferredProvider: pHttp.id,
    });
    assert.equal(singleHttp.ok, true);
    assert.equal(singleHttp.output, 'sk-http-k1-11111111');
    assert.equal(store.secrets.roundRobinCursor[pHttp.id], cursorBefore + 1);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 maxProviderSwitches counts distinct providers so 2 PAYG models on A + fallback to B succeed', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-switches-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'Switch-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'Switch-B' });
    const pC = await store.addProvider({ templateId: 'openai', name: 'Switch-C' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-sw-a-11111111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-sw-b-22222222' });
    await store.addKey(pC.id, { label: 'KC', secret: 'sk-sw-c-33333333' });
    store.config.failover.maxProviderSwitches = 1;
    await store.updateRouting({
      planMode: 'serial',
      plan: [
        { id: 'sw-a1', providerId: pA.id, model: 'a-1', label: 'A1', enabled: true, runner: 'http' },
        { id: 'sw-a2', providerId: pA.id, model: 'a-2', label: 'A2', enabled: true, runner: 'http' },
        { id: 'sw-b1', providerId: pB.id, model: 'b-1', label: 'B1', enabled: true, runner: 'http' },
        { id: 'sw-c1', providerId: pC.id, model: 'c-1', label: 'C1', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    const called = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      transientRetryBaseMs: 1,
      customRunners: {
        http: async ({ model }) => {
          called.push(model);
          if (model === 'b-1') {
            return { ok: true, output: 'B1 succeeded', durationMs: 5, exitCode: 0, stderr: '', stdout: '' };
          }
          return {
            ok: false,
            timedOut: true,
            error: 'timeout',
            durationMs: 5,
            exitCode: null,
            stderr: '',
            stdout: '',
          };
        },
      },
    });

    const res = await router.execute({ stage: 'plan', prompt: 'distinct switches' });
    assert.equal(res.ok, true);
    assert.equal(res.winnerProviderId, pB.id);
    assert.equal(res.winnerModel, 'b-1');
    assert.equal(called.includes('c-1'), false);
    assert.ok(called.includes('a-1'));
    assert.ok(called.includes('a-2'));
    assert.ok(called.includes('b-1'));

    // Also verify stopping after maxProviderSwitches + 1 (2) distinct providers even when b-1 fails
    called.length = 0;
    const keyA = store.secrets.keys[pA.id][0];
    keyA.status = 'healthy';
    keyA.cooldownUntil = null;
    store.clearProviderCooldown(pA.id, 'a-1');
    store.clearProviderCooldown(pA.id, 'a-2');
    router.runners = {
      http: async ({ model }) => {
        called.push(model);
        return {
          ok: false,
          timedOut: true,
          error: 'timeout',
          durationMs: 5,
          exitCode: null,
          stderr: '',
          stdout: '',
        };
      },
    };
    const resStop = await router.execute({ stage: 'plan', prompt: 'distinct switches stop' });
    assert.equal(resStop.ok, false);
    assert.deepEqual(called, ['a-1', 'a-2', 'b-1']);
    assert.equal(called.includes('c-1'), false);
    assert.match(resStop.error, /maximum provider switches \(1\)/i);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 mergeUsage normalizes mixed input/prompt and output/completion aliases without double-counting', () => {
  const mixed = mergeUsage(
    { input_tokens: 0, prompt_tokens: 50, output_tokens: 7, completion_tokens: 99 },
    { prompt_tokens: 20, completion_tokens: 13 },
  );
  assert.deepEqual(mixed, { input_tokens: 20, output_tokens: 20 });
  assert.equal(Object.hasOwn(mixed, 'prompt_tokens'), false);
  assert.equal(Object.hasOwn(mixed, 'completion_tokens'), false);
  assert.equal(Object.hasOwn(mixed, 'total_tokens'), false);

  const mixedWithTotal = mergeUsage(
    { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
  );
  assert.deepEqual(mixedWithTotal, { input_tokens: 110, output_tokens: 25, total_tokens: 135 });
});

test('Batch 1 targetFiles canonicalizes ../repo/x, rejects escaping paths, injects Stage 3 parallel prompt, and reports outOfScopeChangedFiles', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-targetfiles-'));
  try {
    const ws = join(dir, 'repo');
    await mkdir(join(ws, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: ws });
    // Pre-existing untracked file outside targetFiles must NOT show up as outOfScopeChangedFiles
    await writeFile(join(ws, 'PRE_EXISTING.md'), 'baseline\n', 'utf8');

    assert.deepEqual(normalizeTargetFiles(['src/x.js', '../repo/src/x.js'], ws), ['src/x.js']);
    assert.deepEqual(findEscapingTargetFiles(['src/x.js', '../repo/src/x.js'], ws), []);
    assert.deepEqual(findEscapingTargetFiles(['../outside.js', '..'], ws), ['../outside.js', '..']);

    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'TF-Impl' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-tf-impl-11111111' });
    await store.updateRouting({
      implementMode: 'parallel',
      maxParallel: 2,
      plan: [],
      implement: [
        { id: 'tf-impl', providerId: provider.id, model: 'gpt-a', label: 'TF Impl', enabled: true, runner: 'codex' },
      ],
    });

    let capturedParallelPrompt = '';
    let capturedSerialPrompt = '';
    const warnings = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      logger: {
        log() {},
        info() {},
        warn(_cat, evt, msg) {
          warnings.push({ evt, msg });
        },
        error() {},
      },
      customRunners: {
        codex: async ({ prompt }) => {
          if (!capturedParallelPrompt) {
            capturedParallelPrompt = prompt;
            await writeFile(join(ws, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
            await writeFile(join(ws, 'src', 'out.js'), 'export const out = 2;\n', 'utf8');
          } else {
            capturedSerialPrompt = prompt;
          }
          return { ok: true, output: 'done', durationMs: 5, exitCode: 0, stderr: '', stdout: '' };
        },
      },
    });

    // Reject escaping targetFiles before admission
    const rejected = router.startRun({
      stage: 'implement',
      prompt: 'escape test',
      workspacePath: ws,
      targetFiles: ['../outside.js'],
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, 'client_error');
    assert.match(rejected.error, /outside workspacePath/i);
    assert.equal(router.activeRuns.size, 0);

    // Parallel Stage 3 injects canonical allowed targetFiles boundary and records outOfScopeChangedFiles
    const res = await router.execute({
      stage: 'implement',
      prompt: 'Edit only a.js',
      workspacePath: ws,
      targetFiles: ['src/a.js', '../repo/src/a.js'],
    });
    assert.equal(res.ok, true);
    assert.match(capturedParallelPrompt, /Allowed Target Files/i);
    assert.match(capturedParallelPrompt, /- src\/a\.js/);
    assert.deepEqual(res.git.newlyChangedFiles, ['src/a.js']);
    assert.deepEqual(res.git.outOfScopeChangedFiles, ['src/out.js']);
    assert.equal(res.git.outOfScopeChangedFiles.includes('PRE_EXISTING.md'), false);
    assert.ok(warnings.some((w) => w.evt === 'run.out_of_scope_change'));
    const persisted = store.getRuns().find((r) => r.id === res.runId);
    assert.deepEqual(persisted.outOfScopeChangedFiles, ['src/out.js']);

    // Serial Stage 3 prompt must NOT include parallel boundary section
    await store.updateRouting({ implementMode: 'serial' });
    const serialRes = await router.execute({
      stage: 'implement',
      prompt: 'Serial edit',
      workspacePath: ws,
      targetFiles: ['src/a.js'],
    });
    assert.equal(serialRes.ok, true);
    assert.equal(capturedSerialPrompt.includes('Allowed Target Files'), false);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 ELOCKTIMEOUT on recordKeyOutcome and appendRun preserves succeeded run output and attaches persistenceWarnings', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-lock-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'Lock-Prov' });
    const secret = 'sk-lock-secret-99999999';
    await store.addKey(provider.id, { label: 'KL', secret });
    await store.updateRouting({
      planMode: 'serial',
      plan: [{ id: 'lk-1', providerId: provider.id, model: 'm-lk', label: 'LK', enabled: true, runner: 'http' }],
      implement: [],
    });

    const lockErr = () => {
      const e = new Error(`lock failed for ${secret}`);
      e.code = 'ELOCKTIMEOUT';
      return e;
    };
    const origRecordKeyOutcome = store.recordKeyOutcome.bind(store);
    const origAppendRun = store.appendRun.bind(store);
    store.recordKeyOutcome = async () => {
      throw lockErr();
    };
    store.appendRun = async () => {
      throw lockErr();
    };

    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async () => ({
          ok: true,
          output: 'Valuable succeeded output',
          usage: { input_tokens: 12, output_tokens: 34 },
          durationMs: 9,
          exitCode: 0,
          stderr: '',
          stdout: '',
        }),
      },
    });

    const res = await router.execute({ stage: 'plan', prompt: 'persist resilience' });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'succeeded');
    assert.equal(res.winnerProviderId, provider.id);
    assert.equal(res.output, 'Valuable succeeded output');
    assert.deepEqual(res.usage, { input_tokens: 12, output_tokens: 34 });
    assert.ok(Array.isArray(res.persistenceWarnings));
    assert.equal(res.persistenceWarnings.length, 2);
    for (const w of res.persistenceWarnings) {
      assert.match(w, /ELOCKTIMEOUT/);
      assert.equal(w.includes(secret), false, 'warning must redact secret values');
    }
    assert.ok(res.attempts[0].persistenceWarning);
    assert.equal(res.attempts[0].persistenceWarning.includes(secret), false);

    store.recordKeyOutcome = origRecordKeyOutcome;
    store.appendRun = origAppendRun;
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 key outcome boundary omits latency and skips failCount for non-penalizing failures', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-key-boundary-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'KeyBoundary' });
    const addedKey = await store.addKey(provider.id, { label: 'KB', secret: 'sk-key-boundary-11111111' });
    const keyId = addedKey.added.id;
    await store.updateRouting({
      planMode: 'serial',
      maxParallel: 2,
      plan: [
        {
          id: 'kb-slot',
          providerId: provider.id,
          model: 'kb-model',
          label: 'KB Slot',
          enabled: true,
          runner: 'http',
        },
      ],
      implement: [],
    });

    const calls = [];
    const origRecord = store.recordKeyOutcome.bind(store);
    store.recordKeyOutcome = async (...args) => {
      calls.push(args);
      return origRecord(...args);
    };
    await store.recordKeyOutcome(provider.id, keyId, { ok: true, latencyMs: 42 });
    calls.length = 0;

    let nextResult = {
      ok: true,
      output: 'ok',
      durationMs: 300_000,
      exitCode: 0,
      stderr: '',
      stdout: '',
    };
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      transientRetryBaseMs: 1,
      customRunners: {
        http: async () => nextResult,
      },
    });

    const okRes = await router.execute({ stage: 'plan', prompt: 'success latency boundary' });
    assert.equal(okRes.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][2], { ok: true });
    assert.equal(Object.hasOwn(calls[0][2], 'latencyMs'), false);
    const storedKey = () => store.secrets.keys[provider.id].find((k) => k.id === keyId);
    assert.equal(storedKey().lastLatencyMs, 42);
    assert.equal(storedKey().successCount, 2);

    const nonPenalizingCases = [
      [
        'aborted',
        { ok: false, aborted: true, error: 'Task aborted by user.', durationMs: 5 },
      ],
      [
        'timeout',
        {
          ok: false,
          timedOut: true,
          timeoutReason: 'wall',
          error: 'Process timed out',
          durationMs: 300_000,
        },
      ],
      [
        'client_error',
        {
          ok: false,
          status: 400,
          error: 'invalid_request_error: context_length_exceeded',
          durationMs: 5,
        },
      ],
      [
        'permission_denied',
        {
          ok: false,
          error: 'Command required the "write_file" permission, auto-denied in headless mode',
          durationMs: 5,
        },
      ],
      [
        'cli_missing',
        { ok: false, code: 'ENOENT', error: 'spawn missing ENOENT', durationMs: 5 },
      ],
      [
        'provider_outage',
        { ok: false, status: 503, error: '503 Service Unavailable', durationMs: 5 },
      ],
      [
        'unknown',
        { ok: false, error: 'obscure failure without classification markers', durationMs: 5 },
      ],
    ];
    for (const [label, failureResult] of nonPenalizingCases) {
      calls.length = 0;
      nextResult = { output: '', stderr: '', stdout: '', exitCode: 1, ...failureResult };
      store.clearProviderCooldown(`${provider.id}:kb-model`);
      const beforeFailCount = storedKey().failCount || 0;
      const res = await router.execute({ stage: 'plan', prompt: `non-penalizing ${label}` });
      assert.equal(res.ok, false, `${label}: run fails`);
      assert.equal(calls.length, 0, `${label}: recordKeyOutcome must not be called`);
      assert.equal(storedKey().failCount || 0, beforeFailCount, `${label}: failCount unchanged`);
    }
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 failure-path key outcome persistence errors attach persistenceWarning and never abort failover', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-fail-persist-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'FailPersist-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'FailPersist-B' });
    const keyAId = (
      await store.addKey(pA.id, { label: 'KA', secret: 'sk-fail-persist-aaaa1111' })
    ).added.id;
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-fail-persist-bbbb2222' });
    await store.updateRouting({
      planMode: 'serial',
      plan: [
        { id: 'fp-a', providerId: pA.id, model: 'm-a', label: 'FP A', enabled: true, runner: 'http' },
        { id: 'fp-b', providerId: pB.id, model: 'm-b', label: 'FP B', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    let callsA = 0;
    let callsB = 0;
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ apiKey }) => {
          if (apiKey.endsWith('aaaa1111')) {
            callsA++;
            return {
              ok: false,
              status: 429,
              error: '429 Too Many Requests',
              stderr: 'rate_limit_exceeded',
              stdout: '',
              durationMs: 25,
              exitCode: 1,
            };
          }
          callsB++;
          return {
            ok: true,
            output: 'B succeeded after persistence failure',
            durationMs: 10,
            exitCode: 0,
            stderr: '',
            stdout: '',
          };
        },
      },
    });

    const origRecord = store.recordKeyOutcome.bind(store);
    const lockedSecret = 'sk-fail-persist-aaaa1111';
    store.recordKeyOutcome = async (providerId, keyId, outcome) => {
      if (providerId === pA.id) {
        const err = new Error(`lock failed for ${lockedSecret}`);
        err.code = 'ELOCKTIMEOUT';
        throw err;
      }
      return origRecord(providerId, keyId, outcome);
    };

    const res = await router.execute({ stage: 'plan', prompt: 'persist failure must not abort failover' });
    assert.equal(res.ok, true);
    assert.equal(res.winnerProviderId, pB.id);
    assert.equal(callsA, 1);
    assert.equal(callsB, 1);
    const failedAttempt = res.attempts.find((a) => a.providerId === pA.id);
    assert.ok(failedAttempt);
    assert.equal(failedAttempt.outcome, 'failed');
    assert.ok(failedAttempt.persistenceWarning);
    assert.match(failedAttempt.persistenceWarning, /ELOCKTIMEOUT/);
    assert.equal(failedAttempt.persistenceWarning.includes(lockedSecret), false);
    assert.ok(Array.isArray(res.persistenceWarnings));
    assert.ok(res.persistenceWarnings.some((w) => /ELOCKTIMEOUT/.test(w)));
    assert.equal(res.persistenceWarnings.join('\n').includes(lockedSecret), false);
    const storedA = store.secrets.keys[pA.id].find((k) => k.id === keyAId);
    assert.equal(storedA.failCount || 0, 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 _reorderQueueForConcurrency sorts idle, busyBelowCap, atCap and preserves preferred slice', () => {
  const store = {
    config: {
      providers: {
        pIdle: { id: 'pIdle', enabled: true, kind: 'payg' },
        pBusyLow: { id: 'pBusyLow', enabled: true, kind: 'payg' },
        pBusyHigh: { id: 'pBusyHigh', enabled: true, kind: 'payg' },
        pAtCap: { id: 'pAtCap', enabled: true, kind: 'subscription' },
      },
      routing: {
        plan: [
          { id: 'slot-idle', providerId: 'pIdle', model: 'm', label: 'Idle', enabled: true },
          { id: 'slot-busy-low', providerId: 'pBusyLow', model: 'm', label: 'Busy Low', enabled: true },
          { id: 'slot-busy-high', providerId: 'pBusyHigh', model: 'm', label: 'Busy High', enabled: true },
          { id: 'slot-at-cap', providerId: 'pAtCap', model: 'm', label: 'At Cap', enabled: true },
        ],
        implement: [],
      },
    },
  };
  const router = new ModelRouter({
    store,
    cliManager: {},
    agyQuotaCache: {},
    customRunners: {},
  });
  router._getProviderConcurrencyCap = (provider) =>
    provider?.id === 'pBusyLow' || provider?.id === 'pBusyHigh'
      ? 4
      : provider?.kind === 'subscription'
        ? 1
        : 2;
  router.providerInFlight.set('pBusyLow', 1);
  router.providerInFlight.set('pBusyHigh', 2);
  router.providerInFlight.set('pAtCap', 1);

  const queue = [
    { id: 'at-cap-first', providerId: 'pAtCap' },
    { id: 'busy-high', providerId: 'pBusyHigh' },
    { id: 'idle-a', providerId: 'pIdle' },
    { id: 'busy-low', providerId: 'pBusyLow' },
    { id: 'idle-b', providerId: 'pIdle' },
    { id: 'at-cap-second', providerId: 'pAtCap' },
  ];
  const reordered = router._reorderQueueForConcurrency(queue);
  assert.deepEqual(
    reordered.map((s) => s.id),
    ['idle-a', 'idle-b', 'busy-low', 'busy-high', 'at-cap-first', 'at-cap-second'],
  );

  const preferredQueue = [
    { id: 'pref-busy-low', providerId: 'pBusyLow' },
    { id: 'pref-idle', providerId: 'pIdle' },
    { id: 'other-busy-high', providerId: 'pBusyHigh' },
    { id: 'other-idle', providerId: 'pIdle' },
    { id: 'other-at-cap', providerId: 'pAtCap' },
  ];
  const preferredReordered = router._reorderQueueForConcurrency(preferredQueue, { preferredCount: 2 });
  assert.deepEqual(
    preferredReordered.map((s) => s.id),
    ['pref-idle', 'pref-busy-low', 'other-idle', 'other-busy-high', 'other-at-cap'],
  );

  const prefAtCapQueue = [
    { id: 'pref-at-cap', providerId: 'pAtCap' },
    { id: 'pref-idle', providerId: 'pIdle' },
    { id: 'other-idle', providerId: 'pIdle' },
  ];
  assert.deepEqual(
    router._reorderQueueForConcurrency(prefAtCapQueue, { preferredCount: 2 }).map((s) => s.id),
    ['pref-idle', 'other-idle', 'pref-at-cap'],
  );

  const arrayQueue = router._buildCandidateQueue('plan', '');
  assert.ok(Array.isArray(arrayQueue));
  const metaQueue = router._buildCandidateQueue('plan', 'pIdle', { withMeta: true });
  assert.equal(metaQueue.preferredCount, 1);
  assert.equal(metaQueue.queue[0].providerId, 'pIdle');
});

test('Batch 1 directional isPathWithinTargetFiles rejects ancestor directories and drives git change filtering', () => {
  assert.equal(isPathWithinTargetFiles('src/server/router.mjs', ['src']), true);
  assert.equal(isPathWithinTargetFiles('src/server/router.mjs', ['src/server/router.mjs']), true);
  assert.equal(isPathWithinTargetFiles('src/server/router.mjs', ['src/server']), true);
  assert.equal(isPathWithinTargetFiles('src', ['src/server/router.mjs']), false);
  assert.equal(isPathWithinTargetFiles('src/server', ['src/server/router.mjs']), false);
  assert.equal(isPathWithinTargetFiles('src/server/router.mjs.bak', ['src/server/router.mjs']), false);
  assert.equal(isPathWithinTargetFiles('anything/a.js', ['.']), true);
  assert.equal(isPathWithinTargetFiles('src/server/router.mjs', ['src\\server\\router.mjs']), true);

  const snapshot = {
    isGitRepo: true,
    preExistingFiles: ['src', 'src/server/router.mjs', 'src/server/router.mjs.bak'],
    newlyChangedFiles: ['src', 'src/server/router.mjs', 'src/server/other.mjs'],
    allChangedFiles: ['src', 'src/server/router.mjs', 'src/server/router.mjs.bak', 'src/server/other.mjs'],
  };
  const filtered = filterGitChangesByTargetFiles(snapshot, ['src/server/router.mjs']);
  assert.deepEqual(filtered.preExistingFiles, ['src/server/router.mjs']);
  assert.deepEqual(filtered.newlyChangedFiles, ['src/server/router.mjs']);
  assert.deepEqual(filtered.allChangedFiles, ['src/server/router.mjs']);
});

test('Batch 1 parallel Stage 3 sibling scopes exclude active and recently completed sibling target files from outOfScopeChangedFiles', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-sibling-scopes-'));
  try {
    const ws = join(dir, 'repo');
    await mkdir(join(ws, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: ws });
    const store = new SchedulerStore(dir);
    await store.init();
    const p1 = await store.addProvider({ templateId: 'openai', name: 'Sib-1' });
    const p2 = await store.addProvider({ templateId: 'openai', name: 'Sib-2' });
    await store.addKey(p1.id, { label: 'K1', secret: 'sk-sib-11111111' });
    await store.addKey(p2.id, { label: 'K2', secret: 'sk-sib-22222222' });
    await store.updateRouting({
      implementMode: 'parallel',
      maxParallel: 2,
      plan: [],
      implement: [
        { id: 'sib-a', providerId: p1.id, model: 'm1', label: 'Sib A', enabled: true, runner: 'codex' },
        { id: 'sib-b', providerId: p2.id, model: 'm2', label: 'Sib B', enabled: true, runner: 'codex' },
      ],
    });

    const defer = () => {
      let resolve;
      const promise = new Promise((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const run1Entered = defer();
    const allowRun1Write = defer();
    const run2Entered = defer();
    const releaseRun2 = defer();
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        codex: async ({ model }) => {
          if (model === 'm1') {
            run1Entered.resolve();
            await allowRun1Write.promise;
            await writeFile(join(ws, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
            await writeFile(join(ws, 'src', 'out.js'), 'export const out = 3;\n', 'utf8');
            return { ok: true, output: 'run1', durationMs: 10, exitCode: 0, stderr: '', stdout: '' };
          }
          await writeFile(join(ws, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');
          run2Entered.resolve();
          await releaseRun2.promise;
          return { ok: true, output: 'run2', durationMs: 10, exitCode: 0, stderr: '', stdout: '' };
        },
      },
    });

    const started1 = router.startRun({
      stage: 'implement',
      prompt: 'parallel run 1',
      workspacePath: ws,
      targetFiles: ['src/a.js'],
    });
    assert.equal(started1.ok, true);
    await run1Entered.promise;

    const started2 = router.startRun({
      stage: 'implement',
      prompt: 'parallel run 2',
      workspacePath: ws,
      targetFiles: ['src/b.js'],
    });
    assert.equal(started2.ok, true);
    await run2Entered.promise;

    allowRun1Write.resolve();
    const waited1 = await router.waitForRun(started1.runId, { waitMs: 2000 });
    assert.equal(waited1.done, true);
    assert.equal(waited1.result.ok, true);
    assert.deepEqual(waited1.result.git.newlyChangedFiles, ['src/a.js']);
    assert.deepEqual(waited1.result.git.outOfScopeChangedFiles, ['src/out.js']);
    const recentScope = router.recentParallelScopes.find((entry) => entry.id === started1.runId);
    assert.ok(recentScope);
    assert.deepEqual(recentScope.targetFiles, ['src/a.js']);
    assert.equal(typeof recentScope.workspaceKey, 'string');
    assert.equal(Number.isFinite(recentScope.startedAtMs), true);
    assert.equal(Number.isFinite(recentScope.completedAtMs), true);

    releaseRun2.resolve();
    const waited2 = await router.waitForRun(started2.runId, { waitMs: 2000 });
    assert.equal(waited2.done, true);
    assert.equal(waited2.result.ok, true);
    assert.deepEqual(waited2.result.git.newlyChangedFiles, ['src/b.js']);
    assert.deepEqual(waited2.result.git.outOfScopeChangedFiles, ['src/out.js']);
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);

    // Recent parallel scopes stay bounded to 32 and prune TTL-expired entries.
    const now = Date.now();
    router.recentParallelScopes = [
      {
        id: 'expired',
        workspaceKey: 'x',
        targetFiles: ['x'],
        startedAtMs: now - 31 * 60 * 1000,
        completedAtMs: now - 31 * 60 * 1000,
      },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `extra-${i}`,
        workspaceKey: 'x',
        targetFiles: ['x'],
        startedAtMs: now,
        completedAtMs: now,
      })),
    ];
    router._pruneRecentParallelScopes(now);
    assert.equal(router.recentParallelScopes.length, 32);
    assert.equal(router.recentParallelScopes.some((entry) => entry.id === 'expired'), false);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 maxProviderSwitches allows a second model on an already-attempted provider after the switch limit is reached', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-switches-zero-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'SwitchZero-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'SwitchZero-B' });
    const pC = await store.addProvider({ templateId: 'openai', name: 'SwitchZero-C' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-sw-zero-aaaa1111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-sw-zero-bbbb2222' });
    await store.addKey(pC.id, { label: 'KC', secret: 'sk-sw-zero-cccc3333' });
    store.config.failover.maxProviderSwitches = 1;
    await store.updateRouting({
      planMode: 'serial',
      plan: [
        { id: 'z-a1', providerId: pA.id, model: 'a-1', label: 'A1', enabled: true, runner: 'http' },
        { id: 'z-a2', providerId: pA.id, model: 'a-2', label: 'A2', enabled: true, runner: 'http' },
        { id: 'z-b1', providerId: pB.id, model: 'b-1', label: 'B1', enabled: true, runner: 'http' },
        { id: 'z-b2', providerId: pB.id, model: 'b-2', label: 'B2', enabled: true, runner: 'http' },
        { id: 'z-c1', providerId: pC.id, model: 'c-1', label: 'C1', enabled: true, runner: 'http' },
      ],
      implement: [],
    });
    const called = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      transientRetryBaseMs: 1,
      customRunners: {
        http: async ({ model }) => {
          called.push(model);
          return {
            ok: false,
            timedOut: true,
            timeoutReason: 'wall',
            error: 'timeout',
            durationMs: 5,
            exitCode: null,
            stderr: '',
            stdout: '',
          };
        },
      },
    });

    const res = await router.execute({ stage: 'plan', prompt: 'same provider after max switches' });
    assert.equal(res.ok, false);
    assert.deepEqual(called, ['a-1', 'a-2', 'b-1', 'b-2']);
    assert.equal(called.includes('c-1'), false);
    assert.match(res.error, /maximum provider switches \(1\)/i);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 _runQueue preserves initialError and _finalizeRun distinguishes skipped-only vs failed attempts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-initial-error-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const router = new ModelRouter({
      store,
      cliManager: {},
      agyQuotaCache: {},
      customRunners: {},
    });

    const queueResult = await router._runQueue({
      runId: 'run-initial-error',
      stage: 'plan',
      mode: 'serial',
      prompt: 'initial error propagation',
      workspacePath: '',
      targetFiles: [],
      queue: [],
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now() - 5,
      controller: new AbortController(),
      initialError: 'Earlier raced branches failed with timeout',
    });
    assert.equal(queueResult.ok, false);
    assert.equal(queueResult.status, 'failed');
    assert.equal(queueResult.error, 'Earlier raced branches failed with timeout');

    const baseArgs = {
      stage: 'plan',
      mode: 'serial',
      workspacePath: '',
      targetFiles: [],
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now() - 5,
      gitBaseline: null,
      winner: null,
      winningModel: '',
      finalOutput: '',
      finalUsage: null,
      finalStatus: 'failed',
      finalError: '',
      secrets: [],
      syncSecrets: () => [],
    };
    const skipped = await router._finalizeRun({
      ...baseArgs,
      runId: 'run-err-skipped',
      attempts: [
        {
          providerId: 'pA',
          model: 'm1',
          outcome: 'skipped',
          failureKind: 'cooling',
          error: 'Cooling down',
        },
      ],
    });
    assert.match(skipped.error, /skipped without execution/i);
    assert.match(skipped.error, /pA\/m1/);

    const failed = await router._finalizeRun({
      ...baseArgs,
      runId: 'run-err-failed',
      attempts: [
        {
          providerId: 'pA',
          model: 'm1',
          outcome: 'skipped',
          failureKind: 'cooling',
          error: 'Cooling down',
        },
        {
          providerId: 'pB',
          model: 'm2',
          outcome: 'failed',
          failureKind: 'timeout',
          error: 'Process timed out',
        },
      ],
    });
    assert.match(failed.error, /failed/i);
    assert.match(failed.error, /pB\/m2/);
    assert.match(failed.error, /Process timed out/);
    assert.equal(failed.error.includes('skipped without execution'), false);
    assert.equal(failed.error.includes('pA/m1'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Batch 1 race and ensemble <2 candidate fallback switches active run mode to serial', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-serial-mode-'));
  try {
    for (const planMode of ['race', 'ensemble']) {
      const modeDir = join(dir, planMode);
      await mkdir(modeDir, { recursive: true });
      const store = new SchedulerStore(modeDir);
      await store.init();
      const provider = await store.addProvider({ templateId: 'openai', name: `One-${planMode}` });
      await store.addKey(provider.id, { label: 'K', secret: 'sk-one-slot-11111111' });
      await store.updateRouting({
        planMode,
        plan: [
          {
            id: `one-${planMode}`,
            providerId: provider.id,
            model: 'only-model',
            label: 'Only',
            enabled: true,
            runner: 'http',
          },
        ],
        implement: [],
      });
      let enteredResolve;
      const entered = new Promise((resolve) => {
        enteredResolve = resolve;
      });
      let releaseRunner;
      const release = new Promise((resolve) => {
        releaseRunner = resolve;
      });
      const router = new ModelRouter({
        store,
        cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
        agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
        customRunners: {
          http: async () => {
            enteredResolve();
            await release;
            return {
              ok: true,
              output: `serial ${planMode}`,
              durationMs: 5,
              exitCode: 0,
              stderr: '',
              stdout: '',
            };
          },
        },
      });

      const started = router.startRun({
        stage: 'plan',
        prompt: `one ${planMode}`,
        workspacePath: modeDir,
      });
      assert.equal(started.ok, true);
      assert.equal(started.mode, planMode);
      await entered;
      const activeEntry = router.activeRuns.get(started.runId);
      assert.ok(activeEntry);
      assert.equal(activeEntry.mode, 'serial', `${planMode}: fallback switches active.mode`);
      assert.equal(activeEntry.branches, null, `${planMode}: fallback clears branches`);
      assert.equal(router.getActiveRunSummary().mode, 'serial');
      releaseRunner();
      const waited = await router.waitForRun(started.runId, { waitMs: 2000 });
      assert.equal(waited.done, true);
      assert.equal(waited.result.ok, true);
      assert.equal(waited.result.mode, 'serial');
      await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
    }
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 same-slot key retry receives Stage 3 Git handoff after earlier key made partial edits', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-same-slot-handoff-'));
  try {
    const ws = join(dir, 'repo');
    await mkdir(join(ws, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: ws });
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'Handoff-Key-Prov' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-handoff-key-11111111' });
    await store.addKey(provider.id, { label: 'K2', secret: 'sk-handoff-key-22222222' });
    await store.updateRouting({
      plan: [],
      implement: [
        {
          id: 'handoff-slot',
          providerId: provider.id,
          model: 'gpt-handoff',
          label: 'Handoff Slot',
          enabled: true,
          runner: 'codex',
        },
      ],
    });

    const prompts = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        codex: async ({ apiKey, prompt }) => {
          prompts.push({ apiKey, prompt });
          if (prompts.length === 1) {
            await writeFile(join(ws, 'src', 'partial.js'), 'export const partial = 1;\n', 'utf8');
            return {
              ok: false,
              output: '',
              error: '429 Too Many Requests',
              stderr: 'rate_limit_exceeded',
              stdout: '',
              durationMs: 10,
              exitCode: 1,
            };
          }
          return { ok: true, output: 'completed', durationMs: 10, exitCode: 0, stderr: '', stdout: '' };
        },
      },
    });

    const res = await router.execute({
      stage: 'implement',
      prompt: 'Implement partial change',
      workspacePath: ws,
    });
    assert.equal(res.ok, true);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0].apiKey.endsWith('11111111'), true);
    assert.equal(prompts[1].apiKey.endsWith('22222222'), true);
    assert.match(prompts[1].prompt, /Stage 3 Failover Handoff/);
    assert.match(prompts[1].prompt, /src\/partial\.js/);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 maxProviderSwitches=1 stops consecutive transitions including A -> B -> A', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-aba-switch-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'ABA-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'ABA-B' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-aba-a-11111111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-aba-b-22222222' });
    store.config.failover.maxProviderSwitches = 1;
    await store.updateRouting({
      planMode: 'serial',
      plan: [
        { id: 'aba-a1', providerId: pA.id, model: 'a-1', label: 'A1', enabled: true, runner: 'http' },
        { id: 'aba-b1', providerId: pB.id, model: 'b-1', label: 'B1', enabled: true, runner: 'http' },
        { id: 'aba-a2', providerId: pA.id, model: 'a-2', label: 'A2', enabled: true, runner: 'http' },
      ],
      implement: [],
    });
    const called = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      transientRetryBaseMs: 1,
      customRunners: {
        http: async ({ model }) => {
          called.push(model);
          return {
            ok: false,
            timedOut: true,
            timeoutReason: 'idle',
            error: 'timeout',
            durationMs: 5,
            exitCode: null,
            stderr: '',
            stdout: '',
          };
        },
      },
    });

    const res = await router.execute({ stage: 'plan', prompt: 'A B A switch limit' });
    assert.equal(res.ok, false);
    // Distinct-provider switch budget allows revisiting already-attempted provider A (0 switch cost).
    assert.deepEqual(called, ['a-1', 'b-1', 'a-2']);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 concurrent Stage 3 runs on overlapping workspace reject when existing run is serial', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-serial-conflict-'));
  try {
    const ws = join(dir, 'repo');
    await mkdir(join(ws, 'src'), { recursive: true });
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'Serial-Conflict' });
    await store.addKey(provider.id, { label: 'K', secret: 'sk-serial-conflict-1111' });
    await store.updateRouting({
      implementMode: 'serial',
      maxParallel: 2,
      plan: [],
      implement: [
        { id: 'sc-1', providerId: provider.id, model: 'm-a', label: 'A', enabled: true, runner: 'codex' },
        { id: 'sc-2', providerId: provider.id, model: 'm-b', label: 'B', enabled: true, runner: 'codex' },
      ],
    });

    let enteredResolve;
    const entered = new Promise((resolve) => {
      enteredResolve = resolve;
    });
    let releaseRunner;
    const release = new Promise((resolve) => {
      releaseRunner = resolve;
    });
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable(id) { return { installed: true, executable: `/fake/${id}` }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        codex: async ({ signal }) => {
          enteredResolve();
          await new Promise((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', resolve, { once: true });
            release.then(resolve);
          });
          return { ...ABORTED_RESULT };
        },
      },
    });

    const serialRun = router.startRun({
      stage: 'implement',
      prompt: 'Running serial Stage 3',
      workspacePath: ws,
      targetFiles: ['src/a.js'],
    });
    assert.equal(serialRun.ok, true);
    assert.equal(serialRun.mode, 'serial');
    await entered;

    // Switch config to parallel; the active run is still serial, so overlapping Stage 3 must be rejected.
    await store.updateRouting({ implementMode: 'parallel', maxParallel: 2 });
    const blocked = router.startRun({
      stage: 'implement',
      prompt: 'Parallel Stage 3 on same workspace',
      workspacePath: ws,
      targetFiles: ['src/b.js'],
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'busy');
    assert.equal(blocked.runId, serialRun.runId);
    assert.match(blocked.error, /serial/i);

    router.cancelActiveRun(serialRun.runId);
    releaseRunner();
    const waited = await router.waitForRun(serialRun.runId, { waitMs: 2000 });
    assert.equal(waited.done, true);
    assert.equal(waited.result.status, 'aborted');
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 _runRace parent abort tears down unresponsive branches within bounded grace', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-race-abort-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pA = await store.addProvider({ templateId: 'openai', name: 'RaceAbort-A' });
    const pB = await store.addProvider({ templateId: 'openai', name: 'RaceAbort-B' });
    await store.addKey(pA.id, { label: 'KA', secret: 'sk-race-abort-aaaa1111' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-race-abort-bbbb2222' });
    await store.updateRouting({
      planMode: 'race',
      planConcurrency: 2,
      plan: [
        { id: 'ra-a', providerId: pA.id, model: 'm-a', label: 'A', enabled: true, runner: 'http' },
        { id: 'ra-b', providerId: pB.id, model: 'm-b', label: 'B', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    const releases = [];
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async () =>
          await new Promise((resolve) => {
            releases.push(() =>
              resolve({
                ok: false,
                aborted: true,
                error: 'late exit after abort',
                durationMs: 500,
                exitCode: null,
                stderr: '',
                stdout: '',
              }),
            );
          }),
      },
    });

    const started = router.startRun({ stage: 'plan', prompt: 'Abort race branches', workspacePath: dir });
    assert.equal(started.ok, true);
    assert.equal(started.mode, 'race');
    await waitUntil(() => releases.length === 2);

    const cancelAt = Date.now();
    router.cancelActiveRun(started.runId);
    const waited = await router.waitForRun(started.runId, { waitMs: 3000 });
    const elapsed = Date.now() - cancelAt;
    assert.equal(waited.done, true);
    assert.equal(waited.result.ok, false);
    assert.equal(waited.result.status, 'aborted');
    assert.equal(waited.result.error, 'Task aborted by user.');
    assert.ok(elapsed < 1000, `Expected bounded race abort teardown, took ${elapsed}ms`);

    for (const release of releases) release();
    await waitUntil(() => router.providerInFlight.size === 0 && router.activeRuns.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 cancelActiveRun rejects empty/whitespace runId instead of cancelling all active runs', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-b1-cancel-blank-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'CancelBlank' });
    await store.addKey(provider.id, { label: 'K', secret: 'sk-cancel-blank-11111111' });
    await store.updateRouting({
      planMode: 'serial',
      plan: [{ id: 'cb-1', providerId: provider.id, model: 'cb-m', label: 'CB', enabled: true, runner: 'http' }],
      implement: [],
    });
    let enteredResolve;
    const entered = new Promise((resolve) => {
      enteredResolve = resolve;
    });
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/fake/cli' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        http: async ({ signal }) => {
          enteredResolve();
          if (signal.aborted) return { ...ABORTED_RESULT };
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
          return { ...ABORTED_RESULT };
        },
      },
    });

    const started = router.startRun({ stage: 'plan', prompt: 'stay active', workspacePath: dir });
    assert.equal(started.ok, true);
    await entered;

    for (const blank of ['', '   ', '\t\n']) {
      const res = router.cancelActiveRun(blank);
      assert.equal(res.cancelled, false, `blank runId ${JSON.stringify(blank)} must not cancel`);
      assert.match(res.error || res.message, /runId/i);
      assert.deepEqual(res.cancelledRunIds, []);
      assert.equal(router.activeRuns.get(started.runId)?.controller.signal.aborted, false);
    }

    const cancelled = router.cancelActiveRun(started.runId);
    assert.equal(cancelled.cancelled, true);
    const waited = await router.waitForRun(started.runId, { waitMs: 2000 });
    assert.equal(waited.result.status, 'aborted');
    await waitUntil(() => router.activeRuns.size === 0 && router.providerInFlight.size === 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Batch 1 exact preferredProvider providerId/name beats fuzzy label/model matches including outside queue', () => {
  const providers = {
    pExact: {
      id: 'pExact',
      name: 'Exact Name',
      enabled: true,
      kind: 'payg',
      defaultModel: 'exact-default',
    },
    pFuzzy: { id: 'pFuzzy', name: 'Fuzzy', enabled: true, kind: 'payg' },
  };
  const router = new ModelRouter({
    store: {
      config: {
        providers,
        routing: {
          plan: [
            {
              id: 'fuzzy-slot',
              providerId: 'pFuzzy',
              model: 'pExact-model',
              label: 'Exact Name fuzzy label',
              enabled: true,
            },
            {
              id: 'exact-slot',
              providerId: 'pExact',
              model: 'exact-model',
              label: 'Exact Slot',
              enabled: true,
            },
          ],
          implement: [],
        },
      },
    },
    cliManager: {},
    agyQuotaCache: {},
    customRunners: {},
  });

  const byId = router._buildCandidateQueue('plan', 'pExact');
  assert.equal(byId[0].id, 'exact-slot');
  assert.equal(byId[1].id, 'fuzzy-slot');
  const byName = router._buildCandidateQueue('plan', 'Exact Name');
  assert.equal(byName[0].id, 'exact-slot');
  assert.equal(byName[1].id, 'fuzzy-slot');

  const outsideRouter = new ModelRouter({
    store: {
      config: {
        providers,
        routing: {
          plan: [
            {
              id: 'fuzzy-only',
              providerId: 'pFuzzy',
              model: 'pExact-model',
              label: 'Exact Name fuzzy label',
              enabled: true,
            },
          ],
          implement: [],
        },
      },
    },
    cliManager: {},
    agyQuotaCache: {},
    customRunners: {},
  });
  const outsideById = outsideRouter._buildCandidateQueue('plan', 'pExact', { withMeta: true });
  assert.equal(outsideById.queue[0].providerId, 'pExact');
  assert.equal(outsideById.queue[1].id, 'fuzzy-only');
  const outsideByName = outsideRouter._buildCandidateQueue('plan', 'Exact Name', { withMeta: true });
  assert.equal(outsideByName.queue[0].providerId, 'pExact');
  assert.equal(outsideByName.queue[1].id, 'fuzzy-only');
});

test('Batch 1 recentParallelScopes retains expired overlapping sibling scopes while overlapping parallel run is active', () => {
  const router = new ModelRouter({
    store: { config: { providers: {}, routing: { plan: [], implement: [] } } },
    cliManager: {},
    agyQuotaCache: {},
    customRunners: {},
  });
  const now = Date.now();
  const wsKey = normalizeWorkspaceKey('/tmp/ms-long-parallel-workspace');
  const otherWsKey = normalizeWorkspaceKey('/tmp/ms-other-parallel-workspace');
  const expiredAt = now - 40 * 60 * 1000;
  router.activeRuns.set('run-long-active', {
    id: 'run-long-active',
    stage: 'implement',
    mode: 'parallel',
    workspaceKey: wsKey,
    targetFiles: ['src/long.js'],
    startedAtMs: now - 50 * 60 * 1000,
    controller: new AbortController(),
    promise: Promise.resolve(),
  });
  router.recentParallelScopes = [
    {
      id: 'expired-overlap',
      workspaceKey: wsKey,
      targetFiles: ['src/old.js'],
      startedAtMs: expiredAt - 10 * 60 * 1000,
      completedAtMs: expiredAt,
    },
    {
      id: 'expired-other-ws',
      workspaceKey: otherWsKey,
      targetFiles: ['src/other.js'],
      startedAtMs: expiredAt - 10 * 60 * 1000,
      completedAtMs: expiredAt,
    },
  ];

  router._pruneRecentParallelScopes(now);
  const retainedIds = router.recentParallelScopes.map((entry) => entry.id);
  assert.ok(retainedIds.includes('expired-overlap'));
  assert.equal(retainedIds.includes('expired-other-ws'), false);

  router.activeRuns.delete('run-long-active');
  router._pruneRecentParallelScopes(now);
  assert.equal(
    router.recentParallelScopes.some((entry) => entry.id === 'expired-overlap'),
    false,
  );
});

test('Batch 1 _runQueue records aborted when cancelled during final failed preflight', async () => {
  const router = new ModelRouter({
    store: {
      config: {
        failover: { maxProviderSwitches: 5 },
        providers: { p: { id: 'p', name: 'P', enabled: true, kind: 'payg', defaultModel: 'm' } },
        routing: { plan: [], implement: [] },
      },
      hostSurface: 'app',
      getAllSecretValues() {
        return [];
      },
      getExpandedSecretVariants() {
        return [];
      },
      async appendRun() {},
    },
    cliManager: {},
    agyQuotaCache: {},
    customRunners: {},
  });

  let enteredResolve;
  const entered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  let releasePreflight;
  const blocked = new Promise((resolve) => {
    releasePreflight = resolve;
  });
  router._preflightSlot = async () => {
    enteredResolve();
    await blocked;
    return {
      ok: false,
      skipAttempt: {
        slotId: 'slot-1',
        providerId: 'p',
        label: 'P Slot',
        model: 'm',
        outcome: 'skipped',
        failureKind: null,
        durationMs: 0,
        error: 'cooling',
      },
    };
  };

  const controller = new AbortController();
  const queued = router._runQueue({
    runId: 'run-abort-preflight',
    stage: 'plan',
    mode: 'serial',
    prompt: 'abort during preflight',
    workspacePath: '',
    targetFiles: [],
    queue: [{ id: 'slot-1', providerId: 'p', model: 'm', label: 'P Slot', enabled: true }],
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now() - 5,
    controller,
  });
  await entered;
  controller.abort();
  releasePreflight();
  const res = await queued;
  assert.equal(res.ok, false);
  assert.equal(res.status, 'aborted');
  assert.equal(res.error, 'Task aborted by user.');
});

test('agy 1.6.3 non-retryable TLS cert skips jitter retry and unavailable-model skips slot without cooldown', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-agy163-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const pB = await store.addProvider({ templateId: 'openai', name: 'Backup-OpenAI' });
    await store.addKey(pB.id, { label: 'KB', secret: 'sk-backup-163-1111' });
    await store.updateRouting({
      planMode: 'serial',
      plan: [
        { id: 'slot-agy', providerId: 'agy', model: 'gemini-4-neon-high', label: 'Agy Slot', enabled: true, runner: 'auto' },
        { id: 'slot-b', providerId: pB.id, model: 'gpt-5', label: 'Backup Slot', enabled: true, runner: 'http' },
      ],
      implement: [],
    });

    const cliManager = { async resolveExecutable() { return { executable: '/fake/agy' }; } };
    const agyQuotaCache = {
      async getQuota() {
        return { ok: true, authMode: 'account', groups: [{ group: 'Gemini Models', minRemainingPercent: 80, windows: [] }] };
      },
    };

    // 1. Non-retryable TLS cert error -> ZERO same-slot jitter retries, immediate failover
    let agyCalls = 0;
    const routerTls = new ModelRouter({
      store,
      cliManager,
      agyQuotaCache,
      transientRetryBaseMs: 5,
      customRunners: {
        agy: async () => {
          agyCalls++;
          return {
            ok: false,
            output: '',
            error: 'TLS certificate check failed: x509: certificate signed by unknown authority',
            stderr: '',
            stdout: '',
            timedOut: false,
            nonRetryable: true,
            agyErrorReason: 'tls_error',
            durationMs: 5,
            exitCode: 1,
          };
        },
        http: async () => ({
          ok: true,
          output: 'Backup plan after TLS error',
          durationMs: 5,
          exitCode: 0,
          stderr: '',
          stdout: '',
        }),
      },
    });
    const tlsRes = await routerTls.execute({ stage: 'plan', prompt: 'tls failover', workspacePath: dir });
    assert.equal(tlsRes.ok, true);
    assert.equal(tlsRes.winnerProviderId, pB.id);
    assert.equal(agyCalls, 1, 'non-retryable TLS cert error must not trigger jitter retry');
    assert.equal(tlsRes.attempts.filter((a) => a.providerId === 'agy').length, 1);

    // Clear provider cooldown from TLS outage before second check
    store.clearProviderCooldown('agy', 'gemini-4-neon-high');

    // 2. Unavailable model error -> skip only slot (no provider cooldown), succeed on backup
    agyCalls = 0;
    const routerUnavail = new ModelRouter({
      store,
      cliManager,
      agyQuotaCache,
      transientRetryBaseMs: 5,
      customRunners: {
        agy: async () => {
          agyCalls++;
          return {
            ok: false,
            output: '',
            error: 'model gemini-4-neon-high is unavailable for your account or license',
            stderr: '',
            stdout: '',
            timedOut: false,
            nonRetryable: true,
            agyErrorReason: 'model_unavailable',
            durationMs: 5,
            exitCode: 1,
          };
        },
        http: async () => ({
          ok: true,
          output: 'Backup plan after unavailable model',
          durationMs: 5,
          exitCode: 0,
          stderr: '',
          stdout: '',
        }),
      },
    });
    const unavailRes = await routerUnavail.execute({ stage: 'plan', prompt: 'unavail model failover', workspacePath: dir });
    assert.equal(unavailRes.ok, true);
    assert.equal(unavailRes.winnerProviderId, pB.id);
    assert.equal(agyCalls, 1);
    assert.equal(unavailRes.attempts[0].failureKind, 'client_error');
    // Permanent model_unavailable now sets a slot-level cooldown to avoid hammering dead models.
    assert.equal(store.getProviderCooldown('agy:gemini-4-neon-high')?.status, 'cooldown');
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('findEscapingTargetFiles rejects symlinks escaping workspacePath and accepts canonical in-workspace realpaths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-symlink-escape-'));
  try {
    const ws = join(root, 'ws');
    const outside = join(root, 'outside');
    await mkdir(join(ws, 'src'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(ws, 'src', 'ok.js'), 'ok', 'utf8');
    await writeFile(join(outside, 'secret.txt'), 'secret', 'utf8');
    await symlink(join(outside, 'secret.txt'), join(ws, 'escape-file'));
    await symlink(outside, join(ws, 'escape-dir'));
    await symlink(join(ws, 'src'), join(ws, 'src-link'));

    assert.deepEqual(
      findEscapingTargetFiles(
        ['escape-file', 'escape-dir/new-leaf.txt', 'src/ok.js', 'src-link/ok.js', join(ws, 'src', 'ok.js')],
        ws,
      ),
      ['escape-file', 'escape-dir/new-leaf.txt'],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('router blank-model slot success does not clear sibling model cooldowns on the same provider', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-blank-cooldown-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    await store.addKey(prov.id, { label: 'K1', secret: 'sk-blank-cooldown-111111' });
    await store.updateRouting({
      plan: [{ id: 's-blank', providerId: prov.id, model: '', label: 'Blank', enabled: true, runner: 'codex' }],
      implement: [],
    });

    store.setProviderCooldown(`${prov.id}:gpt-sibling`, { cooldownMs: 60_000, reason: 'rate_limited' });

    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { installed: true, executable: '/fake/codex' }; } },
      agyQuotaCache: { async getQuota() { return { ok: false, groups: [] }; } },
      customRunners: {
        codex: async () => ({ ok: true, output: 'ok', durationMs: 5, exitCode: 0, stderr: '', stdout: '' }),
        http: async () => ({ ok: true, output: 'ok', durationMs: 5, exitCode: 0, stderr: '', stdout: '' }),
      },
    });
    const res = await router.execute({ stage: 'plan', prompt: 'hello', workspacePath: dir });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(store.getProviderCooldown(`${prov.id}:gpt-sibling`), 'sibling model cooldown must remain intact');
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('3rd-pass router fixes: agy defaultModel quota gate, DeepSeek chat Stage 2 HTTP fallback, monorepo sibling scope, diffStat footer, keyless Retry-After:0, preserved targetFiles casing, and null preferredProvider', async () => {
  // 1. DeepSeek chat Stage 2 falls back to HTTP instead of codex when dsh is absent
  const dsRunner = await resolveRuntimeRunner({
    provider: { id: 'deepseek', templateId: 'deepseek', name: 'DeepSeek', kind: 'payg', cli: 'auto', wireApi: 'chat', defaultModel: '' },
    slot: { model: 'deepseek-chat', runner: 'auto' },
    stage: 'plan',
    cliManager: { async resolveExecutable(id) { return id === 'codex' ? { executable: '/bin/codex' } : null; } },
  });
  assert.equal(dsRunner.runnerId, 'http');

  // 2. filterGitChangesByTargetFiles drops summary footer when file lines are filtered out
  const filteredStat = filterGitChangesByTargetFiles(
    { newlyChangedFiles: ['src/b.mjs'], preExistingFiles: [], allChangedFiles: ['src/b.mjs'], diffStat: ' src/b.mjs | 20 ++++++++++++++++++++\n 1 file changed, 20 insertions(+)' },
    ['src/a.mjs'],
  );
  assert.deepEqual(filteredStat.newlyChangedFiles, []);
  assert.equal(filteredStat.diffStat, '');

  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-3rd-'));
  try {
    // 3. Antigravity pre-flight quota gate checks provider.defaultModel when slot.model is blank
    const store1 = new SchedulerStore(join(dir, 'd1'));
    await store1.init();
    await store1.updateProvider('agy', { defaultModel: 'claude-sonnet-4-6' });
    let ranAgy = false;
    const router1 = new ModelRouter({
      store: store1,
      cliManager: { async resolveExecutable() { return { executable: '/bin/agy' }; } },
      agyQuotaCache: {
        async getQuota() {
          return { ok: true, authMode: 'account', groups: [{ group: 'Claude & GPT Models', minRemainingPercent: 0 }] };
        },
      },
      customRunners: { agy: async () => { ranAgy = true; return { ok: true, output: 'bad', durationMs: 1 }; } },
    });
    const res1 = await router1.execute({ stage: 'plan', prompt: 'test' });
    assert.equal(res1.ok, false);
    assert.equal(ranAgy, false);

    // 4. Keyless subscription Retry-After: 0 still applies fallback cooldown
    const store2 = new SchedulerStore(join(dir, 'd2'));
    await store2.init();
    const router2 = new ModelRouter({
      store: store2,
      cliManager: { async resolveExecutable() { return { executable: '/bin/agy' }; } },
      agyQuotaCache: { async getQuota() { return null; } },
      customRunners: {
        agy: async () => ({ ok: false, status: 429, headers: { 'retry-after': '0' }, error: 'HTTP 429', stderr: '', stdout: '', durationMs: 1 }),
      },
    });
    await router2.execute({ stage: 'plan', prompt: 'test' });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(store2.getProviderCooldown('agy:'), 'Retry-After: 0 must fall back to non-zero cooldown');

    // 5. preferredProvider: null does not throw TypeError
    const nullRes = router2.startRun({ stage: 'plan', prompt: 'hi', preferredProvider: null });
    assert.equal(nullRes.ok, true);
    router2.cancelActiveRun(nullRes.runId);
    await router2.waitForRun(nullRes.runId, { waitMs: 2000 });

    // 6. Parallel Stage 3 preserves targetFiles original casing in prompt
    const ws = join(dir, 'ws');
    await mkdir(join(ws, 'src'), { recursive: true });
    await writeFile(join(ws, 'src', 'MyComponent.tsx'), 'export const x = 1;\n');
    const store3 = new SchedulerStore(join(dir, 'd3'));
    await store3.init();
    await store3.updateRouting({ implementMode: 'parallel', implementConcurrency: 2 });
    let seenPrompt = '';
    const router3 = new ModelRouter({
      store: store3,
      cliManager: { async resolveExecutable() { return { executable: '/bin/agy' }; } },
      agyQuotaCache: { async getQuota() { return null; } },
      customRunners: { agy: async ({ prompt }) => { seenPrompt = prompt; return { ok: true, output: 'ok', durationMs: 1 }; } },
    });
    await router3.execute({ stage: 'implement', prompt: 'edit', workspacePath: ws, targetFiles: ['src/MyComponent.tsx'] });
    assert.ok(seenPrompt.includes('- src/MyComponent.tsx'), `Expected preserved case in prompt, got:\n${seenPrompt}`);

    // 7. Monorepo sibling subdirs do not falsely report each other in outOfScopeChangedFiles
    const repo = join(dir, 'mono');
    const pkgA = join(repo, 'packages', 'a');
    const pkgB = join(repo, 'packages', 'b');
    await mkdir(join(pkgA, 'src'), { recursive: true });
    await mkdir(join(pkgB, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await writeFile(join(pkgA, 'src', 'a.mjs'), 'a=1\n');
    await writeFile(join(pkgB, 'src', 'b.mjs'), 'b=1\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
    const store4 = new SchedulerStore(join(dir, 'd4'));
    await store4.init();
    const p1 = await store4.addProvider({ templateId: 'openai', name: 'MonoA' });
    const p2 = await store4.addProvider({ templateId: 'deepseek', name: 'MonoB' });
    await store4.addKey(p1.id, { label: 'k1', secret: 'sk-mono-11111111' });
    await store4.addKey(p2.id, { label: 'k2', secret: 'sk-mono-22222222' });
    await store4.updateRouting({
      implementMode: 'parallel',
      implementConcurrency: 2,
      implement: [
        { id: 'ia', providerId: p1.id, model: 'gpt-5', enabled: true, runner: 'codex' },
        { id: 'ib', providerId: p2.id, model: 'deepseek-chat', enabled: true, runner: 'dsh' },
      ],
    });
    let releaseA;
    const gateA = new Promise((r) => (releaseA = r));
    const router4 = new ModelRouter({
      store: store4,
      cliManager: { async resolveExecutable(id) { return { executable: `/bin/${id}` }; } },
      agyQuotaCache: { async getQuota() { return null; } },
      customRunners: {
        codex: async () => { await writeFile(join(pkgA, 'src', 'a.mjs'), 'a=2\n'); await gateA; return { ok: true, output: 'done A', durationMs: 5 }; },
        dsh: async () => { await writeFile(join(pkgB, 'src', 'b.mjs'), 'b=2\n'); releaseA(); return { ok: true, output: 'done B', durationMs: 5 }; },
      },
    });
    await Promise.all([
      router4.execute({ stage: 'implement', prompt: 'edit A', workspacePath: pkgA, targetFiles: ['src/a.mjs'] }),
      router4.execute({ stage: 'implement', prompt: 'edit B', workspacePath: pkgB, targetFiles: ['src/b.mjs'] }),
    ]);
    for (const r of store4.getRuns()) {
      assert.deepEqual(r.outOfScopeChangedFiles || [], [], `Unexpected outOfScope on ${r.id}: ${JSON.stringify(r.outOfScopeChangedFiles)}`);
    }
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});


test('Round 4 router fixes: dangling symlink escape, diffStat renames, absolute monorepo targets, mergeUsage nested details, resolveRuntimeRunner guards, and pre-aborted execute', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-r4-'));
  const ws = join(dir, 'ws');
  const outside = join(dir, 'outside');
  try {
    await (await import('node:fs/promises')).mkdir(ws, { recursive: true });
    await (await import('node:fs/promises')).mkdir(outside, { recursive: true });
    if (process.platform !== 'win32') {
      const { symlink } = await import('node:fs/promises');
      await symlink(join(outside, 'future-secret.txt'), join(ws, 'link.txt'));
      assert.deepEqual(findEscapingTargetFiles(['link.txt'], ws), ['link.txt']);
    }

    const fRename = filterGitChangesByTargetFiles(
      { repoRoot: '/repo', newlyChangedFiles: ['src/new.mjs'], preExistingFiles: [], allChangedFiles: ['src/new.mjs'], diffStat: ' src/{old.mjs => new.mjs} | 2 +-\n 1 file changed' },
      ['src/new.mjs'],
      { workspacePath: '/repo', repoRoot: '/repo' },
    );
    assert.ok(fRename.diffStat.includes('new.mjs'));

    const fAbs = filterGitChangesByTargetFiles(
      { repoRoot: '/repo', newlyChangedFiles: ['packages/app/src/index.ts'], preExistingFiles: [], allChangedFiles: ['packages/app/src/index.ts'], diffStat: ' packages/app/src/index.ts | 3 +++' },
      ['/repo/packages/app/src/index.ts'],
      { workspacePath: '/repo/packages/app', repoRoot: '/repo' },
    );
    assert.deepEqual(fAbs.newlyChangedFiles, ['packages/app/src/index.ts']);

    assert.equal(mergeUsage({}), null);
    const merged = mergeUsage(
      { input_tokens: 100, completion_tokens_details: { reasoning_tokens: 500 } },
      { input_tokens: 200, completion_tokens_details: { reasoning_tokens: 300 } },
    );
    assert.equal(merged.completion_tokens_details.reasoning_tokens, 800);

    const mockCli = { async resolveExecutable(id) { return { executable: `/bin/${id}` }; } };
    const rOcHttp = await resolveRuntimeRunner({
      provider: { id: 'opencode', kind: 'subscription', cli: 'opencode' },
      slot: { runner: 'http', model: 'm' },
      stage: 'plan',
      cliManager: mockCli,
      hasApiKey: true,
    });
    assert.equal(rOcHttp.runnerId, 'http');

    const rAgyImplHttp = await resolveRuntimeRunner({
      provider: { id: 'agy', kind: 'subscription', cli: 'agy' },
      slot: { runner: 'http', model: '' },
      stage: 'implement',
      cliManager: mockCli,
      hasApiKey: false,
    });
    assert.equal(rAgyImplHttp.ok, false);

    const rPaygAgy = await resolveRuntimeRunner({
      provider: { id: 'openai', kind: 'payg', cli: 'auto', wireApi: 'chat' },
      slot: { runner: 'agy', model: 'gpt-5' },
      stage: 'plan',
      cliManager: mockCli,
      hasApiKey: true,
    });
    assert.equal(rPaygAgy.ok, false);

    const ac = new AbortController();
    ac.abort();
    const router = new ModelRouter({ store: { config: { routing: {}, providers: {} } }, cliManager: {} });
    let startCalled = false;
    router.startRun = () => { startCalled = true; };
    const preExec = await router.execute({ stage: 'implement', prompt: 'x', workspacePath: ws, signal: ac.signal });
    assert.equal(startCalled, false);
    assert.equal(preExec.status, 'aborted');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});