import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  buildCodexConfigSnippet,
  restoreCodexHostConfig,
  syncCodexHostConfig,
} from '../adapters/codex/src/codex-config-sync.mjs';
import { ModelSchedulerCodexService } from '../adapters/codex/src/host/service.mjs';
import { createCodexExtensions } from '../adapters/codex/src/ui/codex-extensions.js';
import {
  restoreHermesHostConfig,
  syncHermesHostConfig,
} from '../adapters/hermes/src/hermes-config-sync.mjs';
import { createHermesExtensions } from '../adapters/hermes/src/ui/hermes-extensions.js';
import { createOpencodeExtensions } from '../adapters/opencode/src/ui/opencode-extensions.js';
import { createPiExtensions } from '../adapters/pi/src/ui/pi-extensions.js';
import { SchedulerStore } from '#agy/store.mjs';
import { syncPackyConsoleGroups } from '#core/key-sync.mjs';
import { buildIsolatedRunnerEnv } from '#core/runners/base.mjs';
import { runDshTask } from '#core/runners/dsh-runner.mjs';
import { DirectGatewayServer } from '#direct-gateway/loopback-gateway.mjs';
import { streamWireProvider } from '#direct-gateway/wire-stream.mjs';

function makeSseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function makeFakeButton(id) {
  const listeners = new Map();
  return {
    id,
    disabled: false,
    isConnected: true,
    className: '',
    textContent: '',
    title: '',
    hidden: false,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    click(ev = {}) {
      const fn = listeners.get('click');
      return fn ? fn({ currentTarget: this, ...ev }) : undefined;
    },
  };
}

describe('Round-2 v3.4.4 sandbox audit regression suite (0 P0 + 9 P1)', () => {
  it('R2-P1-1: app_test_key and syncPackyConsoleGroups re-check active runs immediately before writing (TOCTOU)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r2-toctou-'));
    const origFetch = globalThis.fetch;
    try {
      const svc = new ModelSchedulerCodexService({ dataDir: tmp, pluginRoot: tmp });
      await svc.init();
      const added = await svc.store.addProvider({
        name: 'Test HTTP',
        kind: 'payg',
        baseUrl: 'https://example.test/v1',
        wireApi: 'chat',
        enabled: true,
      });
      const keyRes = await svc.store.addKey(added.id, { secret: 'sk-test-toctou-1234567890', label: 'k1' });
      const keyId = keyRes.added.id;

      let active = false;
      svc.router.getActiveRunsSummary = () => (active ? [{ id: 'run-active-1', stage: 'implement' }] : []);

      let resolveFetch;
      const fetchGate = new Promise((r) => {
        resolveFetch = r;
      });
      globalThis.fetch = async () => {
        await fetchGate;
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const pending = svc.callAppEndpoint('app_test_key', { providerId: added.id, keyId });
      await new Promise((r) => setTimeout(r, 20));
      active = true;
      resolveFetch();
      const res = await pending;
      await svc.shutdown();

      assert.equal(res.ok, true);
      assert.equal(res.configWriteSkipped, true);
      const afterKey = svc.store.getSecretKeyById(added.id, keyId);
      assert.notEqual(afterKey.status, 'healthy');
      assert.deepEqual(svc.store.getConfig().providers[added.id].fetchedModels, []);

      // Direct syncPackyConsoleGroups canWrite guard
      let batchCalled = false;
      const fakeStore = {
        config: {
          providers: {
            packy: { id: 'packy', name: 'PackyCode', kind: 'payg', baseUrl: 'https://www.packyapi.com/v1' },
          },
        },
        secrets: {
          keys: {
            packy: [{ id: 'pk1', secret: 'sk-packy-1', tokenGroup: '', groupSource: '', label: 'k1' }],
          },
        },
        getBalanceAuth: () => ({ systemAccessToken: 'sat', userId: '42', consoleUrl: 'https://www.packyapi.com' }),
        batchUpdateKeyMeta: async () => {
          batchCalled = true;
        },
      };
      const syncRes = await syncPackyConsoleGroups({
        store: fakeStore,
        providerId: 'packy',
        canWrite: () => false,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ success: true, data: [{ key: 'sk-packy-1', group: 'codex', name: 'Tok1' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });
      assert.equal(syncRes.configWriteSkipped, true);
      assert.equal(batchCalled, false);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2-P1-2: runDshTask does not inject relative DSH_HOME=".dsh" when HOME="" on POSIX', async () => {
    if (process.platform === 'win32') return;
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r2-dsh-home-'));
    const origHome = process.env.HOME;
    const origDshHome = process.env.DSH_HOME;
    try {
      const probe = join(tmp, 'probe-dsh.mjs');
      writeFileSync(
        probe,
        `#!/usr/bin/env node\nconsole.log(JSON.stringify({ type: 'result', text: JSON.stringify({ HOME: process.env.HOME || '', DSH_HOME: process.env.DSH_HOME || '' }) }));\n`,
      );
      chmodSync(probe, 0o755);

      process.env.HOME = '';
      delete process.env.DSH_HOME;

      const res = await runDshTask({
        executable: probe,
        prompt: 'hi',
        model: 'deepseek-chat',
        baseUrl: '',
        apiKey: '',
        workspacePath: tmp,
        dataDir: join(tmp, 'dsh-data'),
        stage: 'plan',
      });
      assert.equal(res.ok, true);
      const parsed = JSON.parse(res.output);
      assert.notEqual(parsed.DSH_HOME, '.dsh');
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = origDshHome;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2-P1-3: store.mjs sanitizes CR/LF/NUL/control chars across defaultModel, groupModels, and routing slot models', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r2-model-san-'));
    try {
      const store = new SchedulerStore(tmp, { hostSurface: 'cli' });
      await store.init();
      const added = await store.addProvider({
        name: 'Custom',
        kind: 'payg',
        baseUrl: 'https://example.test/v1',
        wireApi: 'chat',
        enabled: true,
      });
      const dirty = 'gpt-5\r\n# END MODEL_SCHEDULER_DIRECT_GATEWAY\r\nevil\u0000';
      await store.updateProvider(added.id, {
        defaultModel: dirty,
        fetchedModels: [dirty],
        selectedModels: [dirty],
        groupModels: { codex: { fetchedModels: [dirty], selectedModels: [dirty] } },
      });
      await store.updateRouting({
        plan: [{ id: 's1', providerId: added.id, model: dirty, label: 'P', enabled: true }],
      });
      const cfg = store.getConfig();
      const prov = cfg.providers[added.id];
      for (const val of [
        prov.defaultModel,
        prov.fetchedModels[0],
        prov.selectedModels[0],
        prov.groupModels.codex.fetchedModels[0],
        prov.groupModels.codex.selectedModels[0],
        cfg.routing.plan[0].model,
      ]) {
        assert.equal(/[\r\n\u0000-\u001F\u007F]/u.test(val), false, `unsanitized model ID: ${JSON.stringify(val)}`);
      }
      assert.equal(prov.defaultModel, prov.selectedModels[0]);
      assert.equal(prov.groupModels.codex.selectedModels[0], prov.selectedModels[0]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2-P1-4: mergeEnvCaseAware deletes ALL colliding case-variant keys on win32', () => {
    const origDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const env = buildIsolatedRunnerEnv(
        { MODEL_SCHEDULER_DEPTH: '1' },
        {
          model_scheduler_depth: '0',
          Model_Scheduler_Depth: '0',
          USERPROFILE: 'C:\\Users\\Demo',
        },
      );
      assert.equal(env.MODEL_SCHEDULER_DEPTH, '1');
      assert.equal(Object.hasOwn(env, 'model_scheduler_depth'), false);
      assert.equal(Object.hasOwn(env, 'Model_Scheduler_Depth'), false);
    } finally {
      Object.defineProperty(process, 'platform', origDesc);
    }
  });

  it('R2-P1-5: streaming tool-call names are never duplicated across Responses or Chat SSE', async () => {
    // 1) Chat SSE with repeated/split function names
    const chatEvents = [];
    for await (const chunk of streamWireProvider({
      provider: { id: 'p1', wireApi: 'chat' },
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-test',
      model: 'm1',
      options: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      fetchImpl: async () =>
        makeSseResponse([
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"get_","arguments":""}}]},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"weather","arguments":"{\\"city\\":\\"SZ\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
    })) {
      chatEvents.push(chunk);
    }
    const endBlock = chatEvents.find((e) => e.type === 'block-end' && e.block?.type === 'tool-call');
    assert.equal(endBlock.block.name, 'get_weather');

    // 2) Full gateway SSE accumulation for Responses upstream (no double "run_cmdrun_cmd")
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r2-gw-tool-'));
    const svc = new ModelSchedulerCodexService({ dataDir: tmp, pluginRoot: tmp });
    await svc.init();
    const respP = await svc.store.addProvider({
      name: 'Resp',
      kind: 'payg',
      enabled: true,
      wireApi: 'responses',
      baseUrl: 'https://api.openai.com/v1',
    });
    await svc.store.addKey(respP.id, { secret: 'sk-resp-1111111111', label: 'r' });
    await svc.store.updateRouting({
      directModelEnabled: true,
      direct: [{ id: 'd1', providerId: respP.id, model: 'm1', label: 'R', enabled: true }],
    });
    const gw = new DirectGatewayServer({
      service: svc,
      port: 0,
      fetchImpl: async () =>
        makeSseResponse([
          'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_1","call_id":"call_1","type":"function_call","name":"run_cmd","arguments":""}}\n\n',
          'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\\"cmd\\":\\"ls\\"}"}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n',
        ]),
    });
    const addr = await gw.start();
    try {
      const resp = await fetch(`${addr.v1BaseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${addr.bearerToken}`,
        },
        body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      const text = await resp.text();
      let accName = '';
      let accArgs = '';
      for (const line of text.split('\n')) {
        if (!line.startsWith('data: ') || line.includes('[DONE]')) continue;
        const obj = JSON.parse(line.slice(6));
        const tc = obj.choices?.[0]?.delta?.tool_calls?.[0];
        if (tc?.function?.name) accName += tc.function.name;
        if (tc?.function?.arguments) accArgs += tc.function.arguments;
      }
      assert.equal(accName, 'run_cmd');
      assert.equal(accArgs, '{"cmd":"ls"}');
    } finally {
      await gw.stop();
      await svc.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2-P1-6: non-streaming /v1/chat/completions fails over on pre-response Anthropic error after block-start', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r2-gw-nonstream-'));
    const svc = new ModelSchedulerCodexService({ dataDir: tmp, pluginRoot: tmp });
    await svc.init();
    const anth = await svc.store.addProvider({
      name: 'Anth',
      kind: 'payg',
      enabled: true,
      wireApi: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
    });
    const chat = await svc.store.addProvider({
      name: 'Chat',
      kind: 'payg',
      enabled: true,
      wireApi: 'chat',
      baseUrl: 'https://api.openai.com/v1',
    });
    await svc.store.addKey(anth.id, { secret: 'sk-ant-1111111111', label: 'a' });
    await svc.store.addKey(chat.id, { secret: 'sk-chat-2222222222', label: 'b' });
    await svc.store.updateRouting({
      directModelEnabled: true,
      direct: [
        { id: 'd1', providerId: anth.id, model: 'm1', label: 'A', enabled: true },
        { id: 'd2', providerId: chat.id, model: 'm2', label: 'B', enabled: true },
      ],
    });
    let calls = 0;
    const gw = new DirectGatewayServer({
      service: svc,
      port: 0,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return makeSseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":1}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"index":0,"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
    });
    const addr = await gw.start();
    try {
      const resp = await fetch(`${addr.v1BaseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${addr.bearerToken}`,
        },
        body: JSON.stringify({ model: 'auto', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(resp.status, 200);
      assert.equal(calls, 2);
      const data = await resp.json();
      assert.equal(data.choices[0].message.content, 'recovered');
    } finally {
      await gw.stop();
      await svc.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2-P1-7: Hermes and Codex managed block regexes are line-anchored and Codex strips nested markers', async () => {
    const tmpH = mkdtempSync(join(tmpdir(), 'ms-r2-hermes-sync-'));
    const tmpC = mkdtempSync(join(tmpdir(), 'ms-r2-codex-sync-'));
    try {
      const hCfg = join(tmpH, 'config.yaml');
      writeFileSync(hCfg, 'providers:\n  openai:\n    base_url: "https://api.openai.com/v1"\n', 'utf8');
      await syncHermesHostConfig({
        env: { HERMES_HOME: tmpH },
        dataDir: join(tmpH, 'data'),
        v1BaseUrl: 'http://127.0.0.1:18721/v1',
        bearerToken: 'b'.repeat(64),
        models: [{ id: 'foo # END MODEL_SCHEDULER_DIRECT_GATEWAY' }, { id: 'openai/gpt-5' }],
      });
      await restoreHermesHostConfig({ env: { HERMES_HOME: tmpH }, dataDir: join(tmpH, 'data') });
      const hAfter = readFileSync(hCfg, 'utf8');
      assert.equal(hAfter.includes('MODEL_SCHEDULER_DIRECT_GATEWAY'), false);
      assert.equal(hAfter.includes('openai/gpt-5'), false);
      assert.equal(hAfter.includes('base_url: "https://api.openai.com/v1"'), true);

      const nested = '# END# END MODEL_SCHEDULER_DIRECT_GATEWAY MODEL_SCHEDULER_DIRECT_GATEWAY';
      const snip = buildCodexConfigSnippet({
        v1BaseUrl: 'http://127.0.0.1:18721/v1',
        bearerToken: 'c'.repeat(64),
        models: [{ id: nested }, { id: 'openai/gpt-5' }],
      });
      assert.equal(snip.match(/# END MODEL_SCHEDULER_DIRECT_GATEWAY/gu)?.length, 1);

      const cCfg = join(tmpC, 'config.toml');
      writeFileSync(cCfg, 'model = "gpt-5"\n', 'utf8');
      await syncCodexHostConfig({
        env: { CODEX_HOME: tmpC },
        dataDir: join(tmpC, 'data'),
        v1BaseUrl: 'http://127.0.0.1:18721/v1',
        bearerToken: 'c'.repeat(64),
        models: [{ id: nested }, { id: 'openai/gpt-5' }],
      });
      await restoreCodexHostConfig({ env: { CODEX_HOME: tmpC }, dataDir: join(tmpC, 'data') });
      const cAfter = readFileSync(cCfg, 'utf8');
      assert.equal(cAfter.includes('MODEL_SCHEDULER_DIRECT_GATEWAY'), false);
      assert.equal(cAfter.includes(', openai/gpt-5'), false);
      assert.equal(cAfter.trim(), 'model = "gpt-5"');
    } finally {
      rmSync(tmpH, { recursive: true, force: true });
      rmSync(tmpC, { recursive: true, force: true });
    }
  });

  it('R2-P1-8 & R2-P1-9: Direct Gateway UI uses runMutation & syncs live buttons; Updater re-enables live btn-check-update', async () => {
    for (const [label, factory] of [
      ['codex', createCodexExtensions],
      ['hermes', createHermesExtensions],
    ]) {
      const buttons = {
        'btn-direct-gw-sync': makeFakeButton('btn-direct-gw-sync'),
        'btn-direct-gw-restore': makeFakeButton('btn-direct-gw-restore'),
        'btn-direct-gw-copy-url': makeFakeButton('btn-direct-gw-copy-url'),
        'btn-direct-gw-copy-snippet': makeFakeButton('btn-direct-gw-copy-snippet'),
      };
      let resolveRpc;
      let runMutationCalls = 0;
      const uiState = {
        tab: 'routing',
        stateEpoch: 1,
        lang: 'en',
        data: {
          config: { routing: { directModelEnabled: true }, providers: {} },
          directGateway: { running: true, synced: false, hasBackup: true, v1BaseUrl: 'http://127.0.0.1:18721/v1' },
          activeRuns: [],
        },
      };
      const ext = factory({
        byId: (id) => buttons[id] || null,
        idAttrs: (id) => `id="${id}"`,
        uiState,
        tr: (k) => k,
        esc: (s) => String(s ?? ''),
        callTool: () => new Promise((r) => { resolveRpc = r; }),
        runMutation: async (_btn, fn, opts) => {
          runMutationCalls++;
          assert.equal(opts?.configLockedAction, true, `${label} must pass configLockedAction: true`);
          return fn(uiState.stateEpoch);
        },
        isConfigLockedByActiveRun: () => false,
        showToast: () => {},
        render: () => {
          if (uiState.directGwBusy) {
            for (const b of Object.values(buttons)) b.disabled = true;
          }
        },
        renderAfterMutation: () => {},
        deferOrRenderForTabs: () => {},
        canSafeBackgroundRender: () => true,
        patchRefreshButtons: () => {},
        syncHeaderHealth: () => {},
        isEditingFormInput: () => false,
        translateServerMessage: (_l, m) => m,
        topUpdateBtn: makeFakeButton('top-update'),
        FALLBACK_VERSION: '3.6.0',
      });
      ext.routing.bindEvents({}, { saveRoutingLocked: async () => true });
      const clickP = buttons['btn-direct-gw-sync'].click();
      assert.equal(runMutationCalls, 1);
      assert.equal(buttons['btn-direct-gw-sync'].disabled, true);
      // Concurrent epoch bump & re-render while RPC is in flight
      uiState.stateEpoch++;
      for (const b of Object.values(buttons)) b.disabled = true;
      resolveRpc({ ok: true, directGateway: { running: true, synced: true, hasBackup: true } });
      await clickP;
      assert.equal(uiState.directGwBusy, false);
      assert.equal(buttons['btn-direct-gw-sync'].disabled, false);
      assert.equal(buttons['btn-direct-gw-restore'].disabled, false);
      assert.equal(buttons['btn-direct-gw-copy-url'].disabled, false);
      assert.equal(buttons['btn-direct-gw-copy-snippet'].disabled, false);
    }

    for (const [label, factory] of [
      ['codex', createCodexExtensions],
      ['opencode', createOpencodeExtensions],
      ['pi', createPiExtensions],
    ]) {
      const staleBtn = makeFakeButton('btn-check-update');
      const liveBtn = makeFakeButton('btn-check-update');
      let currentBtn = staleBtn;
      let resolveCheck;
      const uiState = {
        tab: 'runs',
        stateEpoch: 1,
        lang: 'en',
        updateChecking: false,
        data: { updaterStatus: {} },
      };
      const ext = factory({
        byId: (id) => (id === 'btn-check-update' ? currentBtn : null),
        idAttrs: (id) => `id="${id}"`,
        uiState,
        tr: (k) => k,
        esc: (s) => String(s ?? ''),
        callTool: () => new Promise((r) => { resolveCheck = r; }),
        runMutation: async (_b, fn) => fn(uiState.stateEpoch),
        isConfigLockedByActiveRun: () => false,
        showToast: () => {},
        render: () => {},
        renderAfterMutation: () => {},
        deferOrRenderForTabs: () => {},
        canSafeBackgroundRender: () => true,
        patchRefreshButtons: () => {},
        syncHeaderHealth: () => {},
        isEditingFormInput: () => false,
        translateServerMessage: (_l, m) => m,
        topUpdateBtn: makeFakeButton('top-update'),
        FALLBACK_VERSION: '3.6.0',
      });
      ext.runs.bindUpdaterEvents();
      const p = staleBtn.click();
      // Simulate concurrent re-render detaching staleBtn and creating disabled liveBtn
      staleBtn.isConnected = false;
      liveBtn.disabled = true;
      currentBtn = liveBtn;
      uiState.stateEpoch++;
      resolveCheck({ ok: true, updaterStatus: {} });
      await p;
      assert.equal(liveBtn.disabled, false, `${label} live btn-check-update remained stuck disabled`);
    }
  });
});
