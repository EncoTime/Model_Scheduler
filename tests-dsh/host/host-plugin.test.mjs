import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { apply } from '#dsh/host/index.mjs';
import { CONFIG_WRITE_LOCKED_ENDPOINTS } from '#dsh/host/service.mjs';
import { createHookController } from '#dsh/host/hooks.mjs';
import { createRpcHandler, RPC_CHANNEL } from '#dsh/host/rpc.mjs';
import { createModelSchedulerTools } from '#dsh/host/tools.mjs';

const ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
]);

function assertSupportedSchema(node, path = 'root') {
  assert.equal(typeof node, 'object', `${path} must be object`);
  for (const key of Object.keys(node)) {
    assert.ok(ALLOWED_SCHEMA_KEYS.has(key), `${path} uses unsupported JSON Schema keyword "${key}"`);
  }
  if (node.properties) {
    for (const [k, v] of Object.entries(node.properties)) {
      assertSupportedSchema(v, `${path}.properties.${k}`);
    }
  }
  if (node.items) assertSupportedSchema(node.items, `${path}.items`);
}

function createMockCtx(services = {}) {
  const events = new Map();
  const disposers = [];
  const provided = new Map(Object.entries(services));
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(key) {
      return provided.get(key);
    },
    provide(key, val) {
      provided.set(key, val);
    },
    inject(deps, fn) {
      if (deps.every((d) => provided.has(d))) {
        fn(ctx);
      }
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return d || (() => {});
    },
    on(event, listener) {
      if (!events.has(event)) events.set(event, []);
      events.get(event).push(listener);
      return () => {};
    },
    async emit(event, ...args) {
      for (const l of events.get(event) || []) await l(...args);
    },
    async runWaterfall(event, arg, fallback) {
      const list = events.get(event) || [];
      let idx = 0;
      const next = async () => (idx < list.length ? list[idx++](arg, next) : fallback());
      return next();
    },
    async disposeAll() {
      for (const d of disposers.reverse()) await d();
    },
  };
  for (const [k, v] of Object.entries(services)) ctx[k] = v;
  return ctx;
}

test('tools obey DSH ToolDefinition contracts and expose zero app_* admin tools', () => {
  const tools = createModelSchedulerTools({ getRoutingSummary: async () => ({ text: 'ok', data: {} }) });
  assert.equal(tools.length, 5);
  for (const def of tools) {
    assert.ok(!def.name.startsWith('app_'), `admin tool leaked into ctx.tools: ${def.name}`);
    assertSupportedSchema(def.parameters, `${def.name}.parameters`);
    assertSupportedSchema(def.output.schema, `${def.name}.output.schema`);
    assert.equal(typeof def.output.render, 'function');
    assert.equal(typeof def.execute, 'function');
  }
});

test('host plugin mounts full web surface, enforces owner RPC, live llm models, and global edit gate', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-dsh-host-'));
  const registeredTools = [];
  const registeredRpc = new Map();
  const registeredSkills = [];
  const registeredSections = [];

  const ctx = createMockCtx({
    profileContext: { name: 'web' },
    tools: { register: (def) => registeredTools.push(def) },
    connection: {
      rpc: {
        handle(channel, handler) {
          registeredRpc.set(channel, handler);
          return () => registeredRpc.delete(channel);
        },
      },
    },
    skills: {
      register(def) {
        registeredSkills.push(def);
        return () => {};
      },
    },
    systemPrompt: {
      section(sec) {
        registeredSections.push(sec);
        return () => {};
      },
    },
    llm: {
      async listModels(provider) {
        if (provider === 'deepseek-account') {
          return [{ id: 'deepseek-live-flash' }, { id: 'deepseek-live-pro' }];
        }
        return [];
      },
    },
    deepseekAccount: {
      async getState() {
        return {
          status: 'credential-stored',
          links: {
            usageUrl: 'https://platform.deepseek.com/usage',
            topUpUrl: 'https://platform.deepseek.com/top_up',
          },
        };
      },
      async getProfile() {
        return { status: 'ready', value: { id: 'u-demo', name: 'DSH Tester', contact: 'tester@example.com' } };
      },
      async getBalance() {
        return {
          status: 'ready',
          value: [{ currency: 'CNY', balance: '100.00' }],
          bonusWallets: [{ currency: 'CNY', balance: '25.50' }],
        };
      },
    },
  });

  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  const prevDisableHooks = process.env.MODEL_SCHEDULER_DISABLE_HOOKS;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DISABLE_HOOKS;

  try {
    await apply(ctx, { dataDir });
    const service = ctx.get('modelScheduler');
    assert.ok(service);
    assert.equal(registeredTools.length, 5);
    assert.ok(registeredRpc.has(RPC_CHANNEL));
    assert.equal(registeredSkills.length, 1);
    assert.equal(registeredSections.length, 4);
    assert.ok(registeredSections.some((s) => s.name === 'model-scheduler:scenario-presets'));
    assert.ok(registeredSections.every((s) => s.interpolate === false));

    // Reject non-owner peer on RPC
    const rpc = registeredRpc.get(RPC_CHANNEL);
    const forbidden = await rpc('app_get_state', {}, undefined, { principal: { kind: 'guest' } });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.error.code, 'model-scheduler/forbidden');

    // Allow owner peer
    const stateRes = await rpc('app_get_state', { refreshClis: false }, undefined, { principal: { kind: 'owner' } });
    assert.equal(stateRes.ok, true);
    assert.equal(stateRes.value.hostProfile, 'web');
    assert.equal(stateRes.value.dshQuota, null);

    // Refresh DSH account balance via official deepseekAccount host service
    const dshRes = await rpc('app_refresh_dsh_quota', { forceRefresh: true }, undefined, { principal: { kind: 'owner' } });
    assert.equal(dshRes.ok, true);
    assert.equal(dshRes.value.dshQuota.ok, true);
    assert.equal(dshRes.value.dshQuota.authMode, 'account');
    assert.equal(dshRes.value.dshQuota.profile.name, 'DSH Tester');
    assert.equal(dshRes.value.dshQuota.wallets[0].total, 125.5);
    assert.equal(dshRes.value.dshQuota.wallets[0].currency, 'CNY');

    // Signed-out event invalidates cached DSH account snapshot
    await ctx.emit('deepseek-account/signed-out');
    const stateAfterSignOut = await rpc('app_get_state', { refreshClis: false }, undefined, { principal: { kind: 'owner' } });
    assert.equal(stateAfterSignOut.ok, true);
    assert.equal(stateAfterSignOut.value.dshQuota, null);

    // Dynamic skill re-registers when triggers change
    await rpc('app_manage_triggers', { action: 'add', phrase: '多模型协作' }, undefined, { principal: { kind: 'owner' } });
    assert.equal(registeredSkills.length, 2);

    // Enforce running write lock on config mutation
    const origGetActive = service.router.getActiveRunsSummary.bind(service.router);
    service.router.getActiveRunsSummary = () => [{ id: 'run-lock-1', stage: 'plan' }];
    const locked = await rpc('app_save_routing', { routing: { planMode: 'race' } }, undefined, { principal: { kind: 'owner' } });
    assert.equal(locked.ok, false);
    assert.equal(locked.error.code, 'CONFIG_LOCKED_WHILE_RUNNING');
    service.router.getActiveRunsSummary = origGetActive;

    // Exercise admin RPC contract coverage
    const addedProv = await rpc(
      'app_add_provider',
      { templateId: 'deepseek', name: 'DeepSeek Test' },
      undefined,
      { principal: { kind: 'owner' } },
    );
    assert.equal(addedProv.ok, true);
    const pid = addedProv.value.provider.id;

    const addKey = await rpc(
      'app_manage_keys',
      { providerId: pid, action: 'add', label: 'Primary', secret: 'sk-test-secret-0001' },
      undefined,
      { principal: { kind: 'owner' } },
    );
    assert.equal(addKey.ok, true);
    assert.equal(addKey.value.keys[pid].length, 1);
    const keyId = addKey.value.keys[pid][0].id;

    const bulkKey = await rpc(
      'app_manage_keys',
      { providerId: pid, action: 'bulk_import', rawText: 'Backup=sk-test-secret-0002' },
      undefined,
      { principal: { kind: 'owner' } },
    );
    assert.equal(bulkKey.ok, true);
    assert.equal(bulkKey.value.addedCount, 1);
    assert.equal(bulkKey.value.keys[pid].length, 2);

    const rotRes = await rpc(
      'app_manage_keys',
      { providerId: pid, action: 'set_rotation', rotationMode: 'round_robin' },
      undefined,
      { principal: { kind: 'owner' } },
    );
    assert.equal(rotRes.ok, true);
    assert.equal(rotRes.value.config.providers[pid].rotationMode, 'round_robin');

    const updKey = await rpc(
      'app_manage_keys',
      { providerId: pid, action: 'update', keyId, label: 'Primary Renamed', enabled: true },
      undefined,
      { principal: { kind: 'owner' } },
    );
    assert.equal(updKey.ok, true);
    assert.equal(updKey.value.keys[pid][0].label, 'Primary Renamed');

    const balSave = await rpc(
      'app_save_balance_auth',
      { providerId: pid, systemAccessToken: 'sys-tok-test-1234', userId: '42', consoleUrl: 'https://api.deepseek.com' },
      undefined,
      { principal: { kind: 'owner' } },
    );
    assert.equal(balSave.ok, true);
    assert.equal(balSave.value.balanceAuth[pid].configured, true);

    const balClear = await rpc(
      'app_save_balance_auth',
      { providerId: pid, action: 'clear' },
      undefined,
      { principal: { kind: 'owner' } },
    );
    assert.equal(balClear.ok, true);
    assert.equal(Boolean(balClear.value.balanceAuth[pid]?.configured), false);

    const delKey = await rpc(
      'app_manage_keys',
      { providerId: pid, action: 'delete', keyId },
      undefined,
      { principal: { kind: 'owner' } },
    );
    assert.equal(delKey.ok, true);
    assert.equal(delKey.value.keys[pid].length, 1);

    const cliPathRes = await rpc('app_cli_set_path', { cliId: 'codex', path: '' }, undefined, { principal: { kind: 'owner' } });
    assert.equal(cliPathRes.ok, true);
    const cliJobsRes = await rpc('app_cli_job_status', { cliId: 'codex' }, undefined, { principal: { kind: 'owner' } });
    assert.equal(cliJobsRes.ok, true);

    const logSave = await rpc(
      'app_save_logging',
      { logging: { enabled: true, level: 'info', retentionHours: 24 } },
      undefined,
      { principal: { kind: 'owner' } },
    );
    assert.equal(logSave.ok, true);
    const logRead = await rpc('app_get_logs', { level: 'all', category: 'all', limit: 20 }, undefined, { principal: { kind: 'owner' } });
    assert.equal(logRead.ok, true);
    assert.ok(Array.isArray(logRead.value.entries));
    const logClear = await rpc('app_clear_logs', {}, undefined, { principal: { kind: 'owner' } });
    assert.equal(logClear.ok, true);

    const stateCompatRes = await rpc('app_get_state', {}, undefined, { principal: { kind: 'owner' } });
    assert.equal(stateCompatRes.ok, true);
    assert.ok(Array.isArray(stateCompatRes.value.providerTemplates));
    assert.ok(Array.isArray(stateCompatRes.value.wireApiOptions));
    assert.ok(stateCompatRes.value.packyMeta?.consoleUrl);
    assert.equal(stateCompatRes.value.maxTriggerCount, 20);

    const updRes = await rpc('app_save_updater', { repo: 'EncoTime/Model_Scheduler' }, undefined, { principal: { kind: 'owner' } });
    assert.equal(updRes.ok, true);
    assert.equal(updRes.value.updater.repo, '');
    assert.equal(CONFIG_WRITE_LOCKED_ENDPOINTS.has('app_apply_update'), true);

    const applyRes = await rpc('app_apply_update', {}, undefined, { principal: { kind: 'owner' } });
    assert.equal(applyRes.ok, true);
    assert.ok(applyRes.value.updaterStatus?.job);
    await service.releaseChecker.waitForUpdateJob();

    const diagRes = await rpc('app_get_diagnostics', {}, undefined, { principal: { kind: 'owner' } });
    assert.equal(diagRes.ok, true);
    assert.equal(diagRes.value.diagnostics.hostProfile, 'web');
    assert.equal(diagRes.value.report.hostProfile, 'web');

    const expRes = await rpc('app_export_config', {}, undefined, { principal: { kind: 'owner' } });
    assert.equal(expRes.ok, true);
    const impRes = await rpc('app_import_config', { backup: expRes.value.backup }, undefined, { principal: { kind: 'owner' } });
    assert.equal(impRes.ok, true);

    const cdClear = await rpc('app_clear_provider_cooldown', {}, undefined, { principal: { kind: 'owner' } });
    assert.equal(cdClear.ok, true);

    // Live DSH model discovery via official ctx.get('llm').listModels()
    const dshModelsRes = await rpc('app_fetch_models', { providerId: 'dsh' }, undefined, { principal: { kind: 'owner' } });
    assert.equal(dshModelsRes.ok, true);
    assert.deepEqual(dshModelsRes.value.models, ['deepseek-live-flash', 'deepseek-live-pro']);

    // Test hooks: global source-write gate & opt-out (no Orchestrator/PlanMode yield)
    const hooks = createHookController(ctx, service);
    const agent = { session: { id: 'sess-1' } };

    // Global mode source-write gate
    await service.store.updateTriggerMode('global');
    hooks.onPreStep({ agent, turn: 2, messages: [{ content: 'implement login validation' }] });
    assert.equal(hooks.evaluatePreExecute({ agent, name: 'edit', arguments: { path: 'src/auth.ts' } }).kind, 'deny');
    assert.equal(hooks.evaluatePreExecute({ agent, name: 'edit', arguments: { path: 'README.md' } }).kind, 'allow');

    // Unlock after run_code_implement succeeds
    hooks.observeToolResult({ agent, name: 'run_code_implement' }, { isError: false, value: { status: 'succeeded' } });
    assert.equal(hooks.evaluatePreExecute({ agent, name: 'edit', arguments: { path: 'src/auth.ts' } }).kind, 'allow');

    // Opt-out bypasses global mode gate
    hooks.onPreStep({ agent, turn: 3, messages: [{ content: '不用 ms，直接改 src/auth.ts' }] });
    assert.equal(hooks.evaluatePreExecute({ agent, name: 'edit', arguments: { path: 'src/auth.ts' } }).kind, 'allow');

    // Stale opt-out in earlier user message must NOT bypass when latest user message does not opt out
    hooks.onPreStep({
      agent,
      turn: 4,
      messages: [
        { role: 'user', content: '不用 ms，直接改' },
        { role: 'assistant', content: '好的' },
        { role: 'user', content: '现在实现新功能' },
      ],
    });
    assert.equal(hooks.evaluatePreExecute({ agent, name: 'edit', arguments: { path: 'src/auth.ts' } }).kind, 'deny');

    // Detached poll_scheduler_run completion for stage === 'implement' unlocks gate
    hooks.observeToolResult(
      { agent, name: 'poll_scheduler_run' },
      { isError: false, value: { stage: 'implement', status: 'succeeded' } },
    );
    assert.equal(hooks.evaluatePreExecute({ agent, name: 'edit', arguments: { path: 'src/auth.ts' } }).kind, 'allow');

    await ctx.disposeAll();
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    if (prevDisableHooks === undefined) delete process.env.MODEL_SCHEDULER_DISABLE_HOOKS;
    else process.env.MODEL_SCHEDULER_DISABLE_HOOKS = prevDisableHooks;
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('headless profile gracefully skips RPC without connection service', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-dsh-headless-'));
  const registeredTools = [];
  const ctx = createMockCtx({
    profileContext: { name: 'headless' },
    tools: { register: (def) => registeredTools.push(def) },
  });
  try {
    await apply(ctx, { dataDir });
    assert.equal(registeredTools.length, 5);
    await ctx.disposeAll();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('built lib/index.js loads cleanly and exports Cordis plugin entry', async () => {
  const built = await import('../../dist/dsh/lib/index.js');
  assert.equal(built.name, 'dsh-model-scheduler');
  assert.equal(typeof built.apply, 'function');
  assert.equal(typeof built.ModelSchedulerService, 'function');
});

test('DSH Agent Teams mandatory session-scoped auto-yield hides workflow tools/prompts and lifts write gate', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-dsh-team-yield-'));
  const registeredTools = [];
  const registeredSections = [];
  const teamSessions = new Set(['team-sess-1']);

  const ctx = createMockCtx({
    profileContext: { name: 'web' },
    agentTeams: {
      isEnabled: (agent) => Boolean(agent?.session?.id && teamSessions.has(agent.session.id)),
    },
    tools: {
      register: (def, opts) => {
        registeredTools.push({ def, opts });
        return () => {};
      },
    },
    skills: {
      register: () => () => {},
    },
    systemPrompt: {
      section: (sec, opts) => {
        registeredSections.push({ sec, opts });
        return () => {};
      },
    },
  });

  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  const prevDisableHooks = process.env.MODEL_SCHEDULER_DISABLE_HOOKS;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DISABLE_HOOKS;

  try {
    await apply(ctx, { dataDir });
    const service = ctx.get('modelScheduler');
    const teamAgent = { session: { id: 'team-sess-1' } };
    const normalAgent = { session: { id: 'normal-sess-2' } };

    // No configurable toggle field is stored — auto-yield is always enforced per session
    assert.equal('agentTeamYield' in service.store.config, false);

    // 1. Workflow tools carry native `{ when }` filter that hides them ONLY for Agent Teams sessions
    const planEntry = registeredTools.find((t) => t.def.name === 'run_detail_plan');
    const implEntry = registeredTools.find((t) => t.def.name === 'run_code_implement');
    const pollEntry = registeredTools.find((t) => t.def.name === 'poll_scheduler_run');
    const consoleEntry = registeredTools.find((t) => t.def.name === 'open_scheduler_console');
    const summaryEntry = registeredTools.find((t) => t.def.name === 'get_routing_summary');
    assert.equal(typeof planEntry?.opts?.when, 'function');
    assert.equal(typeof implEntry?.opts?.when, 'function');
    assert.equal(typeof pollEntry?.opts?.when, 'function');
    assert.equal(consoleEntry?.opts, undefined, 'open_scheduler_console must remain visible in Agent Teams');
    assert.equal(summaryEntry?.opts, undefined, 'get_routing_summary must remain visible in Agent Teams');

    assert.equal(planEntry.opts.when({ agent: teamAgent }), false);
    assert.equal(implEntry.opts.when({ agent: teamAgent }), false);
    assert.equal(pollEntry.opts.when({ agent: teamAgent }), false);
    assert.equal(planEntry.opts.when({ agent: normalAgent }), true);
    assert.equal(implEntry.opts.when({ agent: normalAgent }), true);

    // Defensive execute() guard returns clean yielded status if called anyway
    const yieldedPlan = await planEntry.def.execute({ task: 'x', workspacePath: dataDir }, { agent: teamAgent });
    assert.equal(yieldedPlan.ok, false);
    assert.equal(yieldedPlan.status, 'yielded');

    // 2. Workflow prompt sections hide via `{ when }` while colab-presets stays active
    const wfSec = registeredSections.find((s) => s.sec.name === 'model-scheduler:workflow');
    const presetSec = registeredSections.find((s) => s.sec.name === 'model-scheduler:scenario-presets');
    const stage1Sec = registeredSections.find((s) => s.sec.name === 'model-scheduler:stage1-prompt');
    const colabSec = registeredSections.find((s) => s.sec.name === 'model-scheduler:colab-presets');
    assert.equal(wfSec.opts.when({ agent: teamAgent }), false);
    assert.equal(presetSec.opts.when({ agent: teamAgent }), false);
    assert.equal(stage1Sec.opts.when({ agent: teamAgent }), false);
    assert.equal(wfSec.opts.when({ agent: normalAgent }), true);
    assert.equal(colabSec.opts, undefined, 'colab-presets stays available in Agent Teams');

    // 3. Global mode write-gate always yields for Agent Teams sessions while still gating normal sessions
    await service.store.updateTriggerMode('global');
    const hooks = createHookController(ctx, service);
    hooks.onPreStep({ agent: teamAgent, turn: 1, messages: [{ role: 'user', content: 'implement feature' }] });
    assert.equal(
      hooks.evaluatePreExecute({ agent: teamAgent, name: 'edit', arguments: { path: 'src/app.ts' } }).kind,
      'allow',
    );
    hooks.onPreStep({ agent: normalAgent, turn: 1, messages: [{ role: 'user', content: 'implement feature' }] });
    assert.equal(
      hooks.evaluatePreExecute({ agent: normalAgent, name: 'edit', arguments: { path: 'src/app.ts' } }).kind,
      'deny',
    );

    // 4. Turning off Agent Teams on that session restores workflow tools, prompt sections, and write gate immediately
    teamSessions.delete('team-sess-1');
    assert.equal(planEntry.opts.when({ agent: teamAgent }), true);
    assert.equal(wfSec.opts.when({ agent: teamAgent }), true);
    hooks.onPreStep({ agent: teamAgent, turn: 2, messages: [{ role: 'user', content: 'implement feature' }] });
    assert.equal(
      hooks.evaluatePreExecute({ agent: teamAgent, name: 'edit', arguments: { path: 'src/app.ts' } }).kind,
      'deny',
    );

    await ctx.disposeAll();
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    if (prevDisableHooks === undefined) delete process.env.MODEL_SCHEDULER_DISABLE_HOOKS;
    else process.env.MODEL_SCHEDULER_DISABLE_HOOKS = prevDisableHooks;
    await rm(dataDir, { recursive: true, force: true });
  }
});
