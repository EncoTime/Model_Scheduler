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

test('Agent Teams concurrent requests spill over from busy subscription slot to PAYG without cooldown, and FIFO-queue when subscription is the only slot', async (t) => {
  const service = await createTempService(t);
  const ocGo = await service.store.addProvider({
    templateId: 'opencode',
    name: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    wireApi: 'chat',
  });
  const payg = await service.store.addProvider({
    templateId: 'custom',
    name: 'Team Spillover PAYG',
    baseUrl: 'https://spillover.example.com/v1',
    wireApi: 'chat',
  });
  await service.store.updateProvider(ocGo.id, { selectedModels: ['deepseek-v4.1-flash'] });
  await service.store.updateProvider(payg.id, { selectedModels: ['deepseek-chat'] });
  await service.store.addKey(ocGo.id, { label: 'GO1', secret: 'oc_sk_go_team_111111111111' });
  await service.store.addKey(payg.id, { label: 'P1', secret: 'sk-payg-team-111111111111' });

  // Scenario A: [OpenCode Go (sub), PAYG] — concurrent request 2 spills over cleanly to PAYG
  await service.store.updateRouting({
    workflowEnabled: false,
    directModelEnabled: true,
    direct: [
      { id: 'd-sub', providerId: ocGo.id, model: 'deepseek-v4.1-flash', label: 'OpenCode Go', enabled: true },
      { id: 'd-payg', providerId: payg.id, model: 'deepseek-chat', label: 'Team Spillover PAYG', enabled: true },
    ],
  });

  let releaseFirst;
  const firstEntered = new Promise((res) => {
    releaseFirst = { markEntered: res };
  });
  let unblockFirst;
  const firstGate = new Promise((res) => {
    unblockFirst = res;
  });

  let subInFlight = 0;
  let maxSubInFlight = 0;
  const hitUrls = [];
  const fetchSpillover = async (url) => {
    const sUrl = String(url);
    hitUrls.push(sUrl);
    if (sUrl.includes('opencode.ai')) {
      subInFlight++;
      maxSubInFlight = Math.max(maxSubInFlight, subInFlight);
      releaseFirst.markEntered();
      await firstGate;
      subInFlight--;
      return makeSseTextResponse('from-sub');
    }
    return makeSseTextResponse('from-spillover-payg');
  };

  const adapterA = createModelSchedulerLlmAdapter(service, () => null, {
    fetchImpl: fetchSpillover,
    subscriptionWaitTimeoutMs: 500,
  });

  const collectText = async (gen) => {
    const chunks = [];
    for await (const c of gen) chunks.push(c);
    return {
      text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''),
      finish: chunks.at(-1),
    };
  };

  const req1 = collectText(adapterA.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'Lead task' }],
  }));
  await firstEntered;

  const req2 = collectText(adapterA.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'Teammate task' }],
  }));
  const res2 = await req2;
  unblockFirst();
  const res1 = await req1;

  assert.equal(res1.text, 'from-sub');
  assert.equal(res2.text, 'from-spillover-payg');
  assert.equal(maxSubInFlight, 1, 'Subscription slot must never exceed concurrency 1');
  assert.equal(service.store.getProviderCooldown(ocGo.id), null, 'Spillover must not mark subscription slot in cooldown');

  // Scenario B: [OpenCode Go (sub)] only — concurrent teammate waits in bounded FIFO queue and succeeds sequentially
  await service.store.updateRouting({
    direct: [
      { id: 'd-sub', providerId: ocGo.id, model: 'deepseek-v4.1-flash', label: 'OpenCode Go', enabled: true },
    ],
  });

  let queueInFlight = 0;
  let maxQueueInFlight = 0;
  const order = [];
  let enterOne;
  const oneStarted = new Promise((r) => { enterOne = r; });
  let finishOne;
  const oneGate = new Promise((r) => { finishOne = r; });
  let callNum = 0;

  const fetchQueue = async () => {
    const myNum = ++callNum;
    queueInFlight++;
    maxQueueInFlight = Math.max(maxQueueInFlight, queueInFlight);
    order.push(`start-${myNum}`);
    if (myNum === 1) {
      enterOne();
      await oneGate;
    }
    order.push(`end-${myNum}`);
    queueInFlight--;
    return makeSseTextResponse(`queued-${myNum}`);
  };

  const adapterB = createModelSchedulerLlmAdapter(service, () => null, {
    fetchImpl: fetchQueue,
    subscriptionWaitTimeoutMs: 2_000,
  });

  const q1 = collectText(adapterB.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'Team A' }],
  }));
  await oneStarted;

  const q2 = collectText(adapterB.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'Team B' }],
  }));

  // Also test signal abort while waiting in FIFO queue
  const ac = new AbortController();
  const qAborted = collectText(adapterB.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    signal: ac.signal,
    messages: [{ role: 'user', content: 'Team C aborted' }],
  }));
  ac.abort();
  const abortedRes = await qAborted;
  assert.equal(abortedRes.finish?.reason?.kind, 'aborted');

  finishOne();
  const [r1, r2] = await Promise.all([q1, q2]);
  assert.equal(r1.text, 'queued-1');
  assert.equal(r2.text, 'queued-2');
  assert.equal(maxQueueInFlight, 1, 'Queued subscription slot must strictly serialize concurrency at 1');
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);

  // Scenario C: Bounded queue timeout returns a clean concurrency error without corrupting the in-flight slot
  let enterHold;
  const holdEntered = new Promise((r) => { enterHold = r; });
  let releaseHold;
  const holdGate = new Promise((r) => { releaseHold = r; });
  const adapterC = createModelSchedulerLlmAdapter(service, () => null, {
    fetchImpl: async () => {
      enterHold();
      await holdGate;
      return makeSseTextResponse('held-ok');
    },
    subscriptionWaitTimeoutMs: 40,
  });
  const h1 = collectText(adapterC.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'Hold' }],
  }));
  await holdEntered;
  const hTimeout = await collectText(adapterC.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'Timeout' }],
  }));
  assert.equal(hTimeout.finish?.reason?.kind, 'error');
  assert.match(hTimeout.finish?.reason?.failure?.message || '', /subscription channel busy \(max concurrency 1\)/iu);
  releaseHold();
  const h1Res = await h1;
  assert.equal(h1Res.text, 'held-ok');
});

test('DSH llm-adapter records main-chat token usage for both native dsh and HTTP routes and serves RPC stats/cleanup', async (t) => {
  const service = await createTempService(t);
  const p1 = await service.store.addProvider({
    templateId: 'custom',
    name: 'StatsRelay',
    baseUrl: 'https://stats-relay.example.com/v1',
    wireApi: 'chat',
  });
  await service.store.addKey(p1.id, { label: 'S1', secret: 'sk-stats-111111111111' });
  await service.store.updateRouting({
    workflowEnabled: false,
    direct: [
      { id: 'ds-http', providerId: p1.id, model: 'stats-model', label: 'StatsHTTP', enabled: true },
      { id: 'ds-dsh', providerId: 'dsh', model: 'deepseek-chat', label: 'DSH', enabled: true },
    ],
  });

  // 1. Third-party HTTP stream with usage chunk
  const enc = new TextEncoder();
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' } }] })}\n\n`));
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 420, completion_tokens: 80 } })}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

  const mockLlm = {
    listProviders: () => [
      { id: DIRECT_PROVIDER_ID, name: 'Model Scheduler' },
      { id: 'deepseek-account', name: 'DeepSeek Account' },
    ],
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'native hi' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'native hi' } };
      yield { type: 'usage', inputTokens: 300, outputTokens: 120, cacheReadTokens: 50 };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };

  const adapter = createModelSchedulerLlmAdapter(service, () => mockLlm, { fetchImpl });

  // Stream HTTP route
  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    sessionId: 'dsh-sess-1',
    messages: [{ role: 'user', content: 'hi http' }],
  })) { /* drain */ }

  // Stream native DSH route explicitly
  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: 'dsh/deepseek-chat',
    sessionId: 'dsh-sess-1',
    messages: [{ role: 'user', content: 'hi native' }],
  })) { /* drain */ }

  // Give fire-and-forget recordChatTokenUsage promises a moment to flush to store
  await new Promise((r) => setTimeout(r, 60));

  const statsRes = await service.dispatchRpc('app_get_token_stats', { range: '1h', source: 'chat' });
  assert.equal(statsRes.ok, true);
  assert.equal(statsRes.summary.inputTokens, 720);
  assert.equal(statsRes.summary.outputTokens, 200);
  assert.equal(statsRes.summary.cacheReadTokens, 50);
  assert.equal(statsRes.summary.sessionCount, 1);
  assert.equal(statsRes.selectedSession.conversationId, 'dsh-sess-1');
  assert.equal(statsRes.selectedSession.tasks.length, 2);

  // Clear via RPC
  const clearRes = await service.dispatchRpc('app_clear_token_stats', { mode: 'all', dryRun: false });
  assert.equal(clearRes.ok, true);
  assert.equal(clearRes.deletedEvents, 2);
  const afterClear = await service.dispatchRpc('app_get_token_stats', { range: '1h', source: 'all' });
  assert.equal(afterClear.summary.totalTokens, 0);

  // Verify both direct main-chat turns were recorded as stage: 'chat' execution traces without raw prompts
  // getRuns() is newest-first: chatRuns[0] is native dsh, chatRuns[1] is HTTP
  const chatRuns = service.store.getRuns().filter((r) => r.stage === 'chat');
  assert.equal(chatRuns.length, 2);
  assert.equal(chatRuns[0].sessionId, 'dsh-sess-1');
  assert.equal(chatRuns[1].sessionId, 'dsh-sess-1');
  assert.equal(chatRuns[0].attempts.at(-1).outcome, 'succeeded');
  assert.equal(chatRuns[0].attempts.at(-1).runner, 'dsh');
  assert.equal(chatRuns[1].attempts.at(-1).outcome, 'succeeded');
  assert.equal(chatRuns[1].attempts.at(-1).runner, 'http');
  assert.equal(JSON.stringify(chatRuns).includes('hi http'), false);
  assert.equal(JSON.stringify(chatRuns).includes('hi native'), false);
});

test('R1-P1-7: DSH adapter preserves requestId, wireApi, effort, httpStatus, ttfbMs, outputChars on 429 and mid-stream errors', async (t) => {
  const service = await createTempService(t);
  const prov = await service.store.addProvider({
    name: 'DSH Meta Relay',
    baseUrl: 'https://dsh-meta.example.com/v1',
    wireApi: 'chat',
    kind: 'payg',
    enabled: true,
    defaultModel: 'm-meta',
    selectedModels: ['m-meta'],
  });
  await service.store.addKey(prov.id, { label: 'K1', secret: 'sk-dsh-meta-1111111' });
  await service.store.updateRouting({
    workflowEnabled: false,
    direct: [{ providerId: prov.id, model: 'm-meta', enabled: true, effort: 'high' }],
  });

  let step = 0;
  const fetchImpl = async () => {
    step++;
    if (step === 1) {
      const midSse = [
        'data: {"id":"c1","choices":[{"delta":{"content":"hello"}}]}\n\n',
        'data: {"error":{"message":"mid-stream boom"}}\n\n',
      ].join('');
      return new Response(midSse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'dsh-req-mid' },
      });
    }
    return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'x-request-id': 'dsh-req-429' },
    });
  };
  const adapter = createModelSchedulerLlmAdapter(service, () => null, { fetchImpl });

  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'first' }],
  })) { /* drain */ }

  for await (const _c of adapter.stream({
    provider: DIRECT_PROVIDER_ID,
    model: AUTO_FAILOVER_MODEL_ID,
    messages: [{ role: 'user', content: 'second' }],
  })) { /* drain */ }

  await new Promise((r) => setTimeout(r, 60));

  const chatRuns = service.store.getRuns().filter((r) => r.stage === 'chat');
  assert.equal(chatRuns.length, 2);
  // newest-first: [0]=429, [1]=mid-stream error
  const rateRun = chatRuns[0];
  assert.equal(rateRun.attempts[0].httpStatus, 429);
  assert.equal(rateRun.attempts[0].requestId, 'dsh-req-429');
  assert.equal(rateRun.attempts[0].wireApi, 'chat');
  assert.equal(rateRun.attempts[0].effort, 'high');

  const midRun = chatRuns[1];
  assert.equal(typeof midRun.ttfbMs, 'number');
  assert.equal(midRun.outputChars, 5);
  assert.equal(midRun.attempts[0].keySlot, 1);
  assert.equal(midRun.attempts[0].wireApi, 'chat');
  assert.equal(midRun.attempts[0].effort, 'high');
  assert.equal(midRun.attempts[0].httpStatus, 200);
  assert.equal(midRun.attempts[0].requestId, 'dsh-req-mid');
  assert.equal(typeof midRun.attempts[0].ttfbMs, 'number');
});
