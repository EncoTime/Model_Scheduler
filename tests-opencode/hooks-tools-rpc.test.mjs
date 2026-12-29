import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import ModelSchedulerPlugin from '#opencode/host/server.mjs';
import { createOpencodeHookController } from '#opencode/host/hooks.mjs';
import { ModelSchedulerOpencodeService } from '#opencode/host/service.mjs';
import { runSchedulerMenu } from '#opencode/tui/index.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-oc-hooks-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('OpenCode server plugin, hooks, tools, RPC, and TUI', () => {
  it('registers only non-admin model tools, dynamic skill, commands, hooks, and RPC handlers', async () => {
    const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
    delete process.env.MODEL_SCHEDULER_DEPTH;
    const dir = await makeTempDir();
    const addedTools = [];
    const addedSkills = [];
    const addedCommands = [];
    const registeredHooks = [];
    let rpcHandlers = null;
    let skillReloads = 0;

    const fakeCtx = {
      options: { dataDir: dir },
      location: { directory: dir },
      rpc: {
        async register(_contract, handlers) {
          rpcHandlers = handlers;
          return { dispose() {} };
        },
      },
      tool: {
        async transform(cb) {
          cb({
            namespace() {},
            add(def) { addedTools.push(def); },
            remove() {},
            update() {},
            list() { return addedTools; },
            get() { return undefined; },
          });
          return { dispose() {} };
        },
        async hook(name, fn) {
          registeredHooks.push({ domain: 'tool', name, fn });
          return { dispose() {} };
        },
      },
      skill: {
        async transform(cb) {
          cb({
            add(def) { addedSkills.push(def); },
            remove() {},
            update() {},
            list() { return addedSkills; },
            get() { return undefined; },
          });
          return { dispose() {} };
        },
        async reload() { skillReloads++; },
      },
      command: {
        async transform(cb) {
          cb({ add(def) { addedCommands.push(def); } });
          return { dispose() {} };
        },
      },
      session: {
        async hook(name, fn) {
          registeredHooks.push({ domain: 'session', name, fn });
          return { dispose() {} };
        },
        async synthetic() {},
      },
      permission: {
        async hook(name, fn) {
          registeredHooks.push({ domain: 'permission', name, fn });
          return { dispose() {} };
        },
      },
    };

    const cleanup = await ModelSchedulerPlugin.setup(fakeCtx);
    try {
      const names = addedTools.map((t) => t.name);
      assert.deepEqual(names, [
        'open_scheduler_console',
        'get_routing_summary',
        'run_detail_plan',
        'run_code_implement',
        'poll_scheduler_run',
      ]);
      assert.ok(names.every((n) => !n.startsWith('app_')));
      assert.equal(addedSkills.length, 1);
      assert.equal(addedSkills[0].id, 'tri-model-workflow');
      assert.deepEqual(addedCommands.map((c) => c.name), ['ms', 'model-scheduler']);
      assert.ok(rpcHandlers);

      const info = await rpcHandlers.console_info({});
      assert.equal(info.ok, true);
      assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\/\?token=/u);

      const modeRes = await rpcHandlers.set_trigger_mode({ mode: 'global' });
      assert.equal(modeRes.ok, true);
      assert.equal(modeRes.triggerMode, 'global');
      assert.equal(skillReloads, 1);

      assert.equal(rpcHandlers.call_app_tool, undefined);
      assert.deepEqual(
        Object.keys(rpcHandlers).sort(),
        ['console_info', 'console_open', 'routing_summary', 'set_trigger_mode'],
      );
    } finally {
      await cleanup();
      if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
      else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    }
  });

  it('enforces global-mode permission gate while respecting opt-out, docs, explicit deny, and nested depth', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerOpencodeService({
      dataDir: dir,
      env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0', MODEL_SCHEDULER_DISABLE_HOOKS: '0' },
    });
    await service.init();
    try {
      await service.callAppEndpoint('app_manage_triggers', { action: 'set_mode', mode: 'global' });
      const hooks = createOpencodeHookController(service);

      // Source edit blocked in global mode
      const ev1 = { sessionID: 's1', action: 'edit', resources: ['src/index.js'], effect: 'allow' };
      hooks.onPermissionEvaluate(ev1);
      assert.equal(ev1.effect, 'deny');

      // Nested depth disables global gate to prevent recursion lockouts
      const nestedHooks = createOpencodeHookController({ ...service, isNested: true });
      const evNested = { sessionID: 's1', action: 'edit', resources: ['src/index.js'], effect: 'allow' };
      nestedHooks.onPermissionEvaluate(evNested);
      assert.equal(evNested.effect, 'allow');

      // Pure markdown doc allowed
      const evDoc = { sessionID: 's1', action: 'edit', resources: ['README.md'], effect: 'allow' };
      hooks.onPermissionEvaluate(evDoc);
      assert.equal(evDoc.effect, 'allow');

      // Explicit deny is never overridden
      const evDeny = { sessionID: 's1', action: 'edit', resources: ['README.md'], effect: 'deny', message: 'policy' };
      hooks.onPermissionEvaluate(evDeny);
      assert.equal(evDeny.effect, 'deny');
      assert.equal(evDeny.message, 'policy');

      // User opt-out allows direct edit
      hooks.onPrompt({ sessionID: 's2', prompt: { text: '不用 model scheduler，直接改一下' } });
      const evOpt = { sessionID: 's2', action: 'write', resources: ['src/app.js'], effect: 'allow' };
      hooks.onPermissionEvaluate(evOpt);
      assert.equal(evOpt.effect, 'allow');

      // After run_code_implement completes, edits in that session are allowed
      hooks.onPrompt({ sessionID: 's3', prompt: { text: 'Implement feature' } });
      hooks.onToolExecuteAfter({
        sessionID: 's3',
        tool: 'model_scheduler_run_code_implement',
        status: 'completed',
        result: { content: '[Model Scheduler Stage 3 Implementation] | status=succeeded runId=r-s3\n\nDone' },
      });
      const evAfter = { sessionID: 's3', action: 'edit', resources: ['src/app.js'], effect: 'allow' };
      hooks.onPermissionEvaluate(evAfter);
      assert.equal(evAfter.effect, 'allow');

      // Detached running / failed run_code_implement MUST stay locked; poll_scheduler_run unlocks
      hooks.onPrompt({ sessionID: 's4', prompt: { text: 'Implement another feature' } });
      hooks.onToolExecuteAfter({
        sessionID: 's4',
        tool: 'model_scheduler_run_code_implement',
        status: 'completed',
        result: { content: 'Run `r1` is still running (stage=implement, mode=serial).' },
      });
      const evRunning = { sessionID: 's4', action: 'edit', resources: ['src/app.js'], effect: 'allow' };
      hooks.onPermissionEvaluate(evRunning);
      assert.equal(evRunning.effect, 'deny');

      hooks.onToolExecuteAfter({
        sessionID: 's4',
        tool: 'model_scheduler_run_code_implement',
        status: 'completed',
        result: { content: [{ type: 'text', text: '[Model Scheduler Stage 3 Implementation] status=failed' }] },
      });
      const evFailed = { sessionID: 's4', action: 'edit', resources: ['src/app.js'], effect: 'allow' };
      hooks.onPermissionEvaluate(evFailed);
      assert.equal(evFailed.effect, 'deny');

      hooks.onToolExecuteAfter({
        sessionID: 's4',
        tool: 'model_scheduler_run_code_implement',
        status: 'completed',
        result: {
          content: [{ type: 'text', text: 'Another task (r0, stage=implement) is already running; concurrent Stage 3 runs are rejected while serial mode is active.' }],
        },
      });
      const evBusy = { sessionID: 's4', action: 'edit', resources: ['src/app.js'], effect: 'allow' };
      hooks.onPermissionEvaluate(evBusy);
      assert.equal(evBusy.effect, 'deny');

      hooks.onToolExecuteAfter({
        sessionID: 's4',
        tool: 'model_scheduler_run_code_implement',
        status: 'completed',
        result: { content: 'Reached max concurrent implement runs (2: r1, r2).' },
      });
      const evMax = { sessionID: 's4', action: 'edit', resources: ['src/app.js'], effect: 'allow' };
      hooks.onPermissionEvaluate(evMax);
      assert.equal(evMax.effect, 'deny');

      hooks.onToolExecuteAfter({
        sessionID: 's4',
        tool: 'model_scheduler_poll_scheduler_run',
        status: 'completed',
        result: { meta: { ok: true, stage: 'implement', status: 'succeeded' }, content: 'Done' },
      });
      const evPollDone = { sessionID: 's4', action: 'edit', resources: ['src/app.js'], effect: 'allow' };
      hooks.onPermissionEvaluate(evPollDone);
      assert.equal(evPollDone.effect, 'allow');

      // Quoted opt-out must NOT bypass global mode gate
      hooks.onPrompt({ sessionID: 's5', prompt: { text: '用户提到 "不用 model scheduler" 只是示例文本' } });
      const evQuoted = { sessionID: 's5', action: 'edit', resources: ['src/app.js'], effect: 'allow' };
      hooks.onPermissionEvaluate(evQuoted);
      assert.equal(evQuoted.effect, 'deny');

      // sessionStates stays bounded at <= 200 entries
      for (let i = 0; i < 230; i++) {
        hooks.onPrompt({ sessionID: `bound-${i}`, prompt: { text: 'hello' } });
      }
      assert.ok(hooks.sessionStates.size <= 200, `expected <= 200 sessionStates, got ${hooks.sessionStates.size}`);
    } finally {
      await service.shutdown();
    }
  });

  it('supports TUI menu actions via typed RPC client', async () => {
    const alerts = [];
    const toasts = [];
    let selected = 'routing_summary';
    const ctx = {
      ui: {
        dialog: {
          async select() { return selected; },
          async alert(payload) { alerts.push(payload); },
        },
        toast: { show(payload) { toasts.push(payload); } },
      },
    };
    const rpcClient = {
      async console_info() { return { triggerMode: 'keywords' }; },
      async console_open() { return { ok: true, url: 'http://127.0.0.1:4321/?token=abc', opened: true }; },
      async routing_summary() { return { ok: true, text: 'Summary OK' }; },
      async set_trigger_mode({ mode }) { return { ok: true, triggerMode: mode }; },
    };

    await runSchedulerMenu(ctx, rpcClient);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].message, 'Summary OK');

    selected = 'toggle_mode';
    await runSchedulerMenu(ctx, rpcClient);
    assert.equal(toasts.at(-1).variant, 'success');
    assert.ok(toasts.at(-1).message.includes('global'));
  });
});
