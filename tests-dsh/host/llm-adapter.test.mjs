import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createHookController } from '#dsh/host/hooks.mjs';
import {
  AUTO_FAILOVER_MODEL_ID,
  buildDirectModelCatalog,
  createModelSchedulerLlmAdapter,
  DIRECT_PROVIDER_ID,
  DIRECT_REASONING_EFFORTS,
  mapEffortForNativeDsh,
  normalizeWireEffort,
  registerSchedulerLlmAdapter,
} from '#dsh/host/llm-adapter.mjs';
import { ModelSchedulerService } from '#dsh/host/service.mjs';
import { registerSchedulerSkill } from '#dsh/host/skill-provider.mjs';
import { registerSchedulerTools } from '#dsh/host/tools.mjs';
import { buildWorkflowPromptText } from '#dsh/triggers.mjs';

function makeSseTextResponse(text) {
  const payload =
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\n` +
    `data: [DONE]\n\n`;
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function createTempService(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ms-dsh-adapter-'));
  const service = new ModelSchedulerService({ dataDir: dir, hostProfile: 'web' });
  await service.init();
  t.after(async () => {
    await service.shutdown();
    await rm(dir, { recursive: true, force: true });
  });
  return service;
}

test('workflowEnabled and directModelEnabled decouple cleanly (single-on, dual-on, both-off, and live refresh)', async (t) => {
  const service = await createTempService(t);
  assert.equal(service.store.config.routing.workflowEnabled, true);
  assert.equal(service.store.config.routing.directModelEnabled, false);
  assert.ok(Array.isArray(service.store.config.routing.direct));

  // Mock Cordis ctx supporting inject, effect, llm, skills, tools
  const registeredRoutes = new Set();
  const registeredSkills = new Map();
  const registeredTools = new Map();
  const emittedEvents = [];

  const mockLlm = {
    registerCalls: 0,
    replaceCalls: [],
    registerAdapter(providers, adapter) {
      mockLlm.registerCalls++;
      const policy = adapter.providerRetryPolicy(providers[0]);
      assert.equal(policy.mode, 'normal');
      assert.equal(policy.maxRetries, 0);
      assert.ok(Array.isArray(policy.retryableCodes) && policy.retryableCodes.length > 0);
      for (const p of providers) registeredRoutes.add(p);
      const handle = () => {
        for (const p of providers) registeredRoutes.delete(p);
      };
      handle.replace = (next) => {
        mockLlm.replaceCalls.push([...next]);
        registeredRoutes.clear();
        for (const p of next) registeredRoutes.add(p);
      };
      return handle;
    },
    listProviders() {
      return [...registeredRoutes].map((id) => ({ id, name: id }));
    },
  };

  const mockSkills = {
    register(def) {
      registeredSkills.set(def.name, def);
      return () => registeredSkills.delete(def.name);
    },
  };

  const mockTools = {
    register(def) {
      registeredTools.set(def.name, def);
      return () => registeredTools.delete(def.name);
    },
  };

  const cleanups = [];
  const mockCtx = {
    llm: mockLlm,
    skills: mockSkills,
    tools: mockTools,
    inject(_deps, fn) {
      fn(mockCtx);
    },
    emit(event, ...args) {
      emittedEvents.push([event, ...args]);
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
    },
    get(key) {
      if (key === 'llm') return mockLlm;
      return null;
    },
  };

  registerSchedulerLlmAdapter(mockCtx, service);
  registerSchedulerSkill(mockCtx, service);
  registerSchedulerTools(mockCtx, service);
  const hooks = createHookController(mockCtx, service);

  // Initial state: registered eagerly then replaced to [] because workflowEnabled === true
  assert.equal(mockLlm.registerCalls, 1);
  assert.deepEqual(mockLlm.replaceCalls[0], []);
  assert.equal(registeredRoutes.has(DIRECT_PROVIDER_ID), false);
  assert.equal(registeredSkills.has('tri-model-workflow'), true);
  assert.equal(registeredTools.has('run_detail_plan'), true);
  assert.equal(registeredTools.has('run_code_implement'), true);
  assert.equal(registeredTools.has('poll_scheduler_run'), true);
  assert.equal(registeredTools.has('open_scheduler_console'), true);

  // DUAL-ON: Enable directModelEnabled while keeping workflowEnabled === true
  await service.dispatchRpc('app_save_routing', { routing: { directModelEnabled: true } });
  assert.equal(service.store.config.routing.workflowEnabled, true);
  assert.equal(service.store.config.routing.directModelEnabled, true);
  assert.equal(registeredRoutes.has(DIRECT_PROVIDER_ID), true);
  assert.equal(registeredSkills.has('tri-model-workflow'), true);
  assert.equal(registeredTools.has('run_detail_plan'), true);
  assert.equal(registeredTools.has('run_code_implement'), true);
  assert.ok(emittedEvents.some(([ev, p]) => ev === 'llm/models-updated' && p === DIRECT_PROVIDER_ID));

  // Toggle workflow OFF while directModelEnabled stays ON -> Direct-Only mode
  await service.dispatchRpc('app_save_routing', { routing: { workflowEnabled: false } });
  assert.equal(service.store.config.routing.workflowEnabled, false);
  assert.equal(service.store.config.routing.directModelEnabled, true);
  assert.equal(registeredRoutes.has(DIRECT_PROVIDER_ID), true);
  assert.equal(registeredSkills.has('tri-model-workflow'), false);
  assert.equal(registeredTools.has('run_detail_plan'), false);
  assert.equal(registeredTools.has('run_code_implement'), false);
  assert.equal(registeredTools.has('poll_scheduler_run'), false);
  assert.equal(registeredTools.has('open_scheduler_console'), true);
  assert.equal(registeredTools.has('get_routing_summary'), true);

  // Editing config while directModelEnabled === true still calls replace([DIRECT_PROVIDER_ID])
  // so LlmRuntime emits `llm/adapters-updated` on its root context and refreshes DSH's picker.
  const replaceCountBeforeEdit = mockLlm.replaceCalls.length;
  await service.dispatchRpc('app_add_provider', {
    templateId: 'custom',
    name: 'LivePickerTest',
    baseUrl: 'https://live.example.com/v1',
    wireApi: 'chat',
  });
  assert.equal(mockLlm.replaceCalls.length, replaceCountBeforeEdit + 1);
  assert.deepEqual(mockLlm.replaceCalls.at(-1), [DIRECT_PROVIDER_ID]);

  // Hooks & prompt section bypass when workflow disabled
  assert.equal(buildWorkflowPromptText({ ...service.store.config, triggerMode: 'global' }), '');
  assert.deepEqual(
    hooks.evaluatePreExecute({ name: 'write_file', arguments: { path: '/tmp/app.js' } }),
    { kind: 'allow' },
  );

  // runStageTool refuses cleanly when disabled (or blocks recursion in nested mode)
  if (service.isNested) {
    await assert.rejects(
      () => service.runStageTool({ stage: 'plan', args: { task: 'x', workspacePath: '/tmp' } }),
      /Recursive Model Scheduler invocation blocked/u,
    );
  } else {
    const denied = await service.runStageTool({ stage: 'plan', args: { task: 'x', workspacePath: '/tmp' } });
    assert.equal(denied.isError, true);
    assert.equal(denied.meta.status, 'disabled');
  }

  // BOTH-OFF: disable directModelEnabled while workflowEnabled === false
  await service.dispatchRpc('app_save_routing', { routing: { directModelEnabled: false } });
  assert.equal(registeredRoutes.has(DIRECT_PROVIDER_ID), false);
  assert.equal(registeredSkills.has('tri-model-workflow'), false);

  // Toggle workflow back ON -> 4-stage workflow restored & direct route remains withdrawn
  await service.dispatchRpc('app_save_routing', { routing: { workflowEnabled: true } });
  assert.equal(registeredRoutes.has(DIRECT_PROVIDER_ID), false);
  assert.equal(registeredSkills.has('tri-model-workflow'), true);
  assert.equal(registeredTools.has('run_detail_plan'), true);

  for (const c of cleanups) c();
});

test('adapter exposes auto + third-party models, rotates keys on 429, and fails over to next model', async (t) => {
  const service = await createTempService(t);

  const p1 = await service.store.addProvider({
    templateId: 'custom',
    name: 'Relay A',
    baseUrl: 'https://relay-a.example.com/v1',
    wireApi: 'chat',
  });
  const p2 = await service.store.addProvider({
    templateId: 'custom',
    name: 'Relay B',
    baseUrl: 'https://relay-b.example.com/v1',
    wireApi: 'chat',
  });
  await service.store.updateProvider(p1.id, { selectedModels: ['model-a'] });
  await service.store.updateProvider(p2.id, { selectedModels: ['model-b'] });
  await service.store.addKey(p1.id, { label: 'A1', secret: 'sk-a-111111111111' });
  await service.store.addKey(p1.id, { label: 'A2', secret: 'sk-a-222222222222' });
  await service.store.addKey(p2.id, { label: 'B1', secret: 'sk-b-111111111111' });

  await service.store.updateRouting({
    workflowEnabled: false,
    direct: [
      { id: 'd1', providerId: p1.id, model: 'model-a', label: 'Primary A', enabled: true },
      { id: 'd2', providerId: p2.id, model: 'model-b', label: 'Backup B', enabled: true },
    ],
  });

  const catalog = buildDirectModelCatalog(service.store.config);
  assert.equal(catalog[0].id, AUTO_FAILOVER_MODEL_ID);
  assert.ok(catalog.some((m) => m.id === `${p1.id}/model-a`));
  assert.ok(catalog.some((m) => m.id === `${p2.id}/model-b`));

  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization });
    if (url.includes('relay-a.example.com')) {
      return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    }
    return makeSseTextResponse('Recovered from Relay B');
  };

  const adapter = createModelSchedulerLlmAdapter(service, () => null, { fetchImpl });
  const chunks = [];
  for await (const c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'ping' }],
  })) {
    chunks.push(c);
  }

  // Should have rotated across A1 and A2 (both 429), then succeeded on B1
  assert.equal(calls.length, 3);
  assert.equal(calls[0].auth, 'Bearer sk-a-111111111111');
  assert.equal(calls[1].auth, 'Bearer sk-a-222222222222');
  assert.equal(calls[2].auth, 'Bearer sk-b-111111111111');

  const text = chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => c.text)
    .join('');
  assert.equal(text, 'Recovered from Relay B');
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });

  // Deleting provider also prunes routing.direct
  await service.store.deleteProvider(p1.id);
  assert.equal(service.store.config.routing.direct.some((s) => s.providerId === p1.id), false);
});

test('adapter delegates built-in dsh slot to native route and avoids mid-stream failover after first chunk', async (t) => {
  const service = await createTempService(t);
  await service.store.updateRouting({
    workflowEnabled: false,
    direct: [{ id: 'd-dsh', providerId: 'dsh', model: 'deepseek-flash', label: 'DSH', enabled: true }],
  });

  const mockLlm = {
    listProviders() {
      return [
        { id: DIRECT_PROVIDER_ID, name: 'Model Scheduler' },
        { id: 'deepseek-account', name: 'DeepSeek Account' },
      ];
    },
    async *stream(opts) {
      assert.equal(opts.provider, 'deepseek-account');
      assert.equal(opts.model, 'deepseek-flash');
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'Native OK' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Native OK' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };

  const adapter = createModelSchedulerLlmAdapter(service, () => mockLlm);
  const out = [];
  for await (const c of adapter.stream({ provider: DIRECT_PROVIDER_ID, model: AUTO_FAILOVER_MODEL_ID, messages: [] })) {
    out.push(c);
  }
  assert.equal(out.find((c) => c.type === 'text-delta')?.text, 'Native OK');

  // Verify no mid-stream failover once output chunk was emitted
  const p1 = await service.store.addProvider({ templateId: 'custom', name: 'HalfStream', baseUrl: 'https://half.example.com/v1', wireApi: 'chat' });
  const p2 = await service.store.addProvider({ templateId: 'custom', name: 'BackupAfterHalf', baseUrl: 'https://backup.example.com/v1', wireApi: 'chat' });
  await service.store.addKey(p1.id, { label: 'H1', secret: 'sk-h-111111111111' });
  await service.store.addKey(p2.id, { label: 'B1', secret: 'sk-b-222222222222' });
  await service.store.updateRouting({
    workflowEnabled: false,
    direct: [
      { id: 'dh1', providerId: p1.id, model: 'm1', label: 'Half', enabled: true },
      { id: 'dh2', providerId: p2.id, model: 'm2', label: 'Backup', enabled: true },
    ],
  });

  let backupCalled = false;
  const fetchImpl = async (url) => {
    if (url.includes('backup.example.com')) {
      backupCalled = true;
      return makeSseTextResponse('should never happen');
    }
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`));
        controller.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: 'connection dropped' } })}\n\n`));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const halfAdapter = createModelSchedulerLlmAdapter(service, () => null, { fetchImpl });
  const halfChunks = [];
  for await (const c of halfAdapter.stream({ provider: DIRECT_PROVIDER_ID, model: AUTO_FAILOVER_MODEL_ID, messages: [] })) {
    halfChunks.push(c);
  }
  assert.equal(backupCalled, false, 'must NOT fail over to backup model after yielding content');
  assert.equal(halfChunks.at(-1)?.type, 'finish');
  assert.equal(halfChunks.at(-1)?.reason?.kind, 'error');
});

test('adapter advertises reasoning efforts and forwards composer selection to HTTP and native dsh routes', async (t) => {
  const service = await createTempService(t);
  assert.equal(normalizeWireEffort('off'), 'none');
  assert.equal(normalizeWireEffort('xhigh'), 'xhigh');
  assert.equal(normalizeWireEffort('unknown'), '');
  assert.equal(mapEffortForNativeDsh('medium'), 'high');
  assert.equal(mapEffortForNativeDsh('xhigh'), 'max');
  assert.equal(mapEffortForNativeDsh('xhigh', ['off']), 'off');
  assert.equal(mapEffortForNativeDsh('max', ['off', 'low', 'high']), 'high');

  const p1 = await service.store.addProvider({
    templateId: 'custom',
    name: 'ReasonRelay',
    baseUrl: 'https://openrouter.ai/api/v1',
    wireApi: 'chat',
  });
  await service.store.updateProvider(p1.id, { selectedModels: ['openai/gpt-5'] });
  await service.store.addKey(p1.id, { label: 'R1', secret: 'sk-r-111111111111' });
  await service.store.updateRouting({
    workflowEnabled: false,
    direct: [
      { id: 'dr1', providerId: p1.id, model: 'openai/gpt-5', label: 'Reason', enabled: true, effort: 'low' },
    ],
  });

  const capturedBodies = [];
  const fetchImpl = async (_url, init) => {
    capturedBodies.push(JSON.parse(init.body));
    return makeSseTextResponse('ok');
  };

  const adapter = createModelSchedulerLlmAdapter(service, () => null, { fetchImpl });
  const autoInfo = await adapter.resolveModel(DIRECT_PROVIDER_ID, AUTO_FAILOVER_MODEL_ID);
  assert.deepEqual(
    autoInfo.reasoning.efforts.map((e) => e.id),
    DIRECT_REASONING_EFFORTS.map((e) => e.id),
  );
  assert.equal(autoInfo.reasoning.defaultEffort, undefined);

  // Composer reasoningEffort overrides slot default (`low` -> `xhigh`)
  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    reasoningEffort: 'xhigh',
    messages: [{ role: 'user', content: 'hi' }],
  })) {
    // drain
  }
  assert.equal(capturedBodies[0].reasoning_effort, 'xhigh');

  // Composer `off` maps to wire `none`
  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    reasoningEffort: 'off',
    messages: [{ role: 'user', content: 'hi' }],
  })) {
    // drain
  }
  assert.equal(capturedBodies[1].reasoning_effort, 'none');

  // Native dsh delegation maps `medium` -> `high` and honors supported effort list
  await service.store.updateRouting({
    workflowEnabled: false,
    direct: [{ id: 'dr-dsh', providerId: 'dsh', model: 'deepseek-flash', label: 'DSH', enabled: true }],
  });
  const seenNativeEfforts = [];
  const mockLlm = {
    listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
    resolveModelInfo: async () => ({
      provider: 'deepseek-account',
      id: 'deepseek-flash',
      name: 'DeepSeek Flash',
      reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
    }),
    async *stream(opts) {
      seenNativeEfforts.push(opts.reasoningEffort);
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const dshAdapter = createModelSchedulerLlmAdapter(service, () => mockLlm);
  for await (const _c of dshAdapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    reasoningEffort: 'medium',
    messages: [],
  })) {
    // drain
  }
  assert.deepEqual(seenNativeEfforts, ['high']);
});

test('adapter sends stable x-opencode-session to OpenCode Go/Zen across multi-turn loops and omits it for other hosts', async (t) => {
  const service = await createTempService(t);
  const ocGo = await service.store.addProvider({
    templateId: 'opencode',
    name: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    wireApi: 'chat',
  });
  const other = await service.store.addProvider({
    templateId: 'custom',
    name: 'Other Relay',
    baseUrl: 'https://other-relay.example.com/v1',
    wireApi: 'chat',
  });
  await service.store.updateProvider(ocGo.id, { selectedModels: ['deepseek-v4.1-flash'] });
  await service.store.updateProvider(other.id, { selectedModels: ['other-m1'] });
  await service.store.addKey(ocGo.id, { label: 'GO1', secret: 'oc_sk_go_test_111111111111' });
  await service.store.addKey(other.id, { label: 'O1', secret: 'sk-other-111111111111' });
  await service.store.updateRouting({
    workflowEnabled: false,
    directModelEnabled: true,
    direct: [
      { id: 'd-oc', providerId: ocGo.id, model: 'deepseek-v4.1-flash', label: 'OpenCode Go', enabled: true },
    ],
  });

  const captured = [];
  const fetchImpl = async (url, init) => {
    captured.push({ url: String(url), headers: { ...(init?.headers || {}) } });
    return makeSseTextResponse('ok');
  };
  const adapter = createModelSchedulerLlmAdapter(service, () => null, { fetchImpl });

  // Turn 1 of conversation A
  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    system: 'Runtime time: 2026-01-01T00:00:00Z',
    messages: [{ role: 'user', content: 'Fix the DSH adapter issue' }],
  })) {
    // drain
  }

  // Turn 2 of conversation A (with changed dynamic system timestamp + tool call history)
  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    system: 'Runtime time: 2026-01-01T00:02:00Z',
    messages: [
      { role: 'user', content: 'Fix the DSH adapter issue' },
      { role: 'assistant', content: 'Checking...' },
      { role: 'user', content: 'Now run tests' },
    ],
  })) {
    // drain
  }

  // Conversation B (different first user prompt)
  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    system: 'Runtime time: 2026-01-01T00:03:00Z',
    messages: [{ role: 'user', content: 'Completely different conversation' }],
  })) {
    // drain
  }

  // Explicit sessionId takes precedence
  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    sessionId: 'ses_explicit_dsh_001',
    messages: [{ role: 'user', content: 'Fix the DSH adapter issue' }],
  })) {
    // drain
  }

  // Non-OpenCode host must NOT receive x-opencode-session
  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: `${other.id}/other-m1`,
    sessionId: 'ses_explicit_dsh_001',
    messages: [{ role: 'user', content: 'hello' }],
  })) {
    // drain
  }

  assert.equal(captured.length, 5);
  const ses1 = captured[0].headers['x-opencode-session'];
  const ses2 = captured[1].headers['x-opencode-session'];
  const ses3 = captured[2].headers['x-opencode-session'];
  const ses4 = captured[3].headers['x-opencode-session'];
  assert.match(ses1, /^ses_[0-9a-f]{24}$/u);
  assert.equal(ses1, ses2, 'Multi-turn conversation must reuse the exact same x-opencode-session');
  assert.notEqual(ses1, ses3, 'Different conversations must get different x-opencode-session');
  assert.equal(ses4, 'ses_explicit_dsh_001');
  assert.equal('x-opencode-session' in captured[4].headers, false);
});

test('adapter skips restricted PackyCode codex slot without consuming maxProviderSwitches budget and surfaces clear error when all fail', async (t) => {
  const service = await createTempService(t);
  const packy = await service.store.addProvider({
    templateId: 'packycode',
    name: 'PackyCode',
  });
  const backup = await service.store.addProvider({
    templateId: 'custom',
    name: 'Healthy Backup',
    baseUrl: 'https://healthy-backup.example.com/v1',
    wireApi: 'chat',
  });
  await service.store.addKey(packy.id, {
    label: 'CodexKey',
    secret: 'sk-packy-codex-111111111111',
    tokenGroups: ['codex'],
    groupSource: 'api',
  });
  await service.store.addKey(backup.id, {
    label: 'BackupKey',
    secret: 'sk-backup-111111111111',
  });
  await service.store.updateProvider(backup.id, { selectedModels: ['backup-m1'] });

  await service.store.updateRouting({
    workflowEnabled: false,
    directModelEnabled: true,
    maxProviderSwitches: 1,
    direct: [
      { id: 'd-packy', providerId: packy.id, model: 'gpt-5.4', tokenGroup: 'codex', label: 'PackyCode', enabled: true },
      { id: 'd-ok', providerId: backup.id, model: 'backup-m1', label: 'Healthy Backup', enabled: true },
    ],
  });

  const calledUrls = [];
  const fetchImpl = async (url) => {
    calledUrls.push(String(url));
    return makeSseTextResponse('Reached healthy backup');
  };
  const adapter = createModelSchedulerLlmAdapter(service, () => null, { fetchImpl });

  const chunks = [];
  for await (const c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'ping' }],
  })) {
    chunks.push(c);
  }
  const text = chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => c.text)
    .join('');
  assert.equal(text, 'Reached healthy backup');
  assert.equal(calledUrls.length, 1);
  assert.ok(calledUrls[0].includes('healthy-backup.example.com'));

  // When only restricted PackyCode slot is configured, no HTTP request is made and compliance error is surfaced
  await service.store.updateRouting({
    direct: [
      { id: 'd-packy', providerId: packy.id, model: 'gpt-5.4', tokenGroup: 'codex', label: 'PackyCode', enabled: true },
    ],
  });
  const errChunks = [];
  for await (const c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'ping' }],
  })) {
    errChunks.push(c);
  }
  assert.equal(calledUrls.length, 1, 'Restricted PackyCode slot must never perform HTTP streaming');
  assert.equal(errChunks.at(-1)?.reason?.kind, 'error');
  assert.match(errChunks.at(-1)?.reason?.failure?.message || '', /forbids direct HTTP streaming/iu);
});
