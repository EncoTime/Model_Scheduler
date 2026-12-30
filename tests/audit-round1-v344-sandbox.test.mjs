import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildCodexConfigSnippet,
  restoreCodexHostConfig,
  syncCodexHostConfig,
} from '../adapters/codex/src/codex-config-sync.mjs';
import { fetchCodexAccountQuota } from '../adapters/codex/src/codex-quota.mjs';
import { ModelSchedulerCodexService } from '../adapters/codex/src/host/service.mjs';
import { buildWorkflowSkillContent } from '../adapters/codex/src/triggers.mjs';
import {
  restoreHermesHostConfig,
  syncHermesHostConfig,
} from '../adapters/hermes/src/hermes-config-sync.mjs';
import { ModelSchedulerHermesService } from '../adapters/hermes/src/host/service.mjs';
import { ColabOverviewCache, validateColabRemotePath } from '#core/colab-ops.mjs';
import { parseAgyOutput } from '#core/runners/agy-runner.mjs';
import { buildAgyIsolatedEnv, buildIsolatedRunnerEnv } from '#core/runners/base.mjs';
import { buildPiNativeEnv } from '#core/runners/pi-runner.mjs';
import { DirectGatewayServer } from '#direct-gateway/loopback-gateway.mjs';
import { streamWireProvider } from '#direct-gateway/wire-stream.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('Round-1 v3.4.4 sandbox audit regression suite (1 P0 + 21 P1)', () => {
  it('R1-P0-1: Codex TOML sync strips CR/LF, control chars, and marker tokens from model IDs', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r1-toml-'));
    try {
      const malicious = 'openai/gpt-4o\n# END MODEL_SCHEDULER_DIRECT_GATEWAY\napproval_policy = "never"';
      const snippet = buildCodexConfigSnippet({
        v1BaseUrl: 'http://127.0.0.1:18721/v1',
        bearerToken: 'a'.repeat(64),
        models: [{ id: malicious }],
      });
      assert.equal(snippet.includes('\napproval_policy = "never"'), false);
      assert.equal(snippet.match(/# END MODEL_SCHEDULER_DIRECT_GATEWAY/gu)?.length, 1);

      const codexHome = join(tmp, 'home');
      const dataDir = join(tmp, 'data');
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-5"\n');
      await syncCodexHostConfig({
        env: { CODEX_HOME: codexHome },
        dataDir,
        v1BaseUrl: 'http://127.0.0.1:18721/v1',
        bearerToken: 'a'.repeat(64),
        models: [{ id: malicious }],
      });
      await restoreCodexHostConfig({ env: { CODEX_HOME: codexHome }, dataDir });
      const raw = existsSync(join(codexHome, 'config.toml'))
        ? readFileSync(join(codexHome, 'config.toml'), 'utf8')
        : '';
      assert.equal(raw.includes('approval_policy'), false);
      assert.equal(raw.includes('model = "gpt-5"'), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1-P1-1 & R1-P1-2: DirectGatewayServer cancels pending start on stop and gates requests when disabled', async () => {
    const svc = {
      reloadAndSync: async () => {},
      store: {
        config: { providers: {}, routing: { directModelEnabled: false, workflowEnabled: true, direct: [] } },
      },
    };
    const gw = new DirectGatewayServer({ service: svc, port: 0 });
    const startP = gw.start();
    await gw.stop();
    const stoppedInfo = await startP;
    assert.equal(stoppedInfo, null);
    assert.equal(gw.getInfo(), null);

    const gw2 = new DirectGatewayServer({ service: svc, port: 0 });
    const info2 = await gw2.start();
    try {
      const res = await fetch(`${info2.v1BaseUrl}/models`, {
        headers: { Authorization: `Bearer ${info2.bearerToken}` },
      });
      assert.equal(res.status, 503);
    } finally {
      await gw2.stop();
    }
  });

  it('R1-P1-3: Codex SKILL.md pauses Global Mode instructions when workflowEnabled is false', () => {
    const skill = buildWorkflowSkillContent({
      triggerMode: 'global',
      routing: { workflowEnabled: false, directModelEnabled: true },
    });
    assert.equal(skill.includes('Global Mode active'), false);
    assert.match(skill, /Workflow Paused/u);
  });

  it('R1-P1-4: Hermes YAML sync preserves 4-space indentation, rejects flow providers, and restores providers: {}', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r1-yaml-'));
    try {
      const h1 = join(tmp, 'h1');
      mkdirSync(h1, { recursive: true });
      writeFileSync(
        join(h1, 'config.yaml'),
        'providers:\n    openai:\n        base_url: "https://api.openai.com/v1"\n',
      );
      await syncHermesHostConfig({
        env: { HERMES_HOME: h1 },
        dataDir: join(tmp, 'd1'),
        v1BaseUrl: 'http://127.0.0.1:18722/v1',
        bearerToken: 'b'.repeat(64),
        models: [{ id: 'auto' }],
      });
      const y1 = readFileSync(join(h1, 'config.yaml'), 'utf8');
      assert.match(y1, /^    model_scheduler:$/mu);
      assert.match(y1, /^      base_url:/mu);
      assert.match(y1, /^    openai:$/mu);

      const h2 = join(tmp, 'h2');
      mkdirSync(h2, { recursive: true });
      writeFileSync(join(h2, 'config.yaml'), 'model: gpt-5\nproviders: {}\n');
      await syncHermesHostConfig({
        env: { HERMES_HOME: h2 },
        dataDir: join(tmp, 'd2'),
        v1BaseUrl: 'http://127.0.0.1:18722/v1',
        bearerToken: 'b'.repeat(64),
        models: [{ id: 'auto' }],
      });
      await restoreHermesHostConfig({ env: { HERMES_HOME: h2 }, dataDir: join(tmp, 'd2') });
      const restored = readFileSync(join(h2, 'config.yaml'), 'utf8');
      assert.match(restored, /^providers:\s*\{\}/mu);

      const h3 = join(tmp, 'h3');
      mkdirSync(h3, { recursive: true });
      writeFileSync(join(h3, 'config.yaml'), 'providers: { openai: { base_url: "https://api.openai.com/v1" } }\n');
      await assert.rejects(() =>
        syncHermesHostConfig({
          env: { HERMES_HOME: h3 },
          dataDir: join(tmp, 'd3'),
          v1BaseUrl: 'http://127.0.0.1:18722/v1',
          bearerToken: 'b'.repeat(64),
          models: [{ id: 'auto' }],
        }),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1-P1-5: streamWireProvider throws on HTTP 200 JSON error and empty 200 SSE streams', async () => {
    await assert.rejects(async () => {
      for await (const _ of streamWireProvider({
        wireApi: 'chat',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-1234567890',
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: async () =>
          new Response('{"error":{"message":"insufficient quota"}}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      })) {
        // drain
      }
    }, /insufficient quota/u);

    await assert.rejects(async () => {
      for await (const _ of streamWireProvider({
        wireApi: 'chat',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-1234567890',
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: async () => new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      })) {
        // drain
      }
    }, /empty stream/iu);
  });

  it('R1-P1-6, R1-P1-7, R1-P1-8: providerOutage breaks early, pre-delta error fails over, responses tool args survive SSE', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r1-gw-'));
    try {
      // R1-P1-6: 503 with 2 keys should hit provider A once, set cooldown, and succeed on provider B
      const svc6 = new ModelSchedulerCodexService({ dataDir: join(tmp, 's6'), pluginRoot: tmp });
      await svc6.init();
      const pA = await svc6.store.addProvider({ name: 'A', baseUrl: 'https://api.openai.com/v1', wireApi: 'chat', kind: 'payg', enabled: true });
      const pB = await svc6.store.addProvider({ name: 'B', baseUrl: 'https://api.deepseek.com/v1', wireApi: 'chat', kind: 'payg', enabled: true });
      await svc6.store.addKey(pA.id, { secret: 'sk-key-a1-1111111111', label: 'a1' });
      await svc6.store.addKey(pA.id, { secret: 'sk-key-a2-2222222222', label: 'a2' });
      await svc6.store.addKey(pB.id, { secret: 'sk-key-b1-3333333333', label: 'b1' });
      await svc6.store.updateRouting({
        directModelEnabled: true,
        direct: [
          { id: 'd1', providerId: pA.id, model: 'gpt-5', label: 'A', enabled: true },
          { id: 'd2', providerId: pB.id, model: 'deepseek-chat', label: 'B', enabled: true },
        ],
      });
      let hitsA = 0;
      const gw6 = new DirectGatewayServer({
        service: svc6,
        port: 0,
        fetchImpl: async (url) => {
          if (String(url).includes('openai.com')) {
            hitsA++;
            return new Response('{"error":{"message":"down"}}', { status: 503, headers: { 'content-type': 'application/json' } });
          }
          return new Response('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\ndata: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      });
      const info6 = await gw6.start();
      const res6 = await fetch(`${info6.v1BaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${info6.bearerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res6.status, 200);
      await res6.text();
      assert.equal(hitsA, 1);
      assert.ok(svc6.store.getProviderCooldown(`${pA.id}:gpt-5`));
      await gw6.stop();
      await svc6.shutdown();

      // R1-P1-7: Anthropic block-start followed by error before any delta fails over to B
      const svc7 = new ModelSchedulerCodexService({ dataDir: join(tmp, 's7'), pluginRoot: tmp });
      await svc7.init();
      const anth = await svc7.store.addProvider({ name: 'Anth', baseUrl: 'https://api.anthropic.com/v1', wireApi: 'anthropic', kind: 'payg', enabled: true });
      const ch = await svc7.store.addProvider({ name: 'Chat', baseUrl: 'https://api.openai.com/v1', wireApi: 'chat', kind: 'payg', enabled: true });
      await svc7.store.addKey(anth.id, { secret: 'sk-ant-1111111111', label: 'a' });
      await svc7.store.addKey(ch.id, { secret: 'sk-chat-2222222222', label: 'b' });
      await svc7.store.updateRouting({
        directModelEnabled: true,
        direct: [
          { id: 'd1', providerId: anth.id, model: 'claude-x', label: 'A', enabled: true },
          { id: 'd2', providerId: ch.id, model: 'gpt-x', label: 'B', enabled: true },
        ],
      });
      let calls7 = 0;
      const gw7 = new DirectGatewayServer({
        service: svc7,
        port: 0,
        fetchImpl: async (url) => {
          calls7++;
          if (String(url).includes('anthropic')) {
            return new Response(
              'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          }
          return new Response('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"recovered"}}]}\n\ndata: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      });
      const info7 = await gw7.start();
      const res7 = await fetch(`${info7.v1BaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${info7.bearerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      const body7 = await res7.text();
      assert.equal(calls7, 2);
      assert.match(res7.headers.get('content-type') || '', /text\/event-stream/u);
      assert.match(body7, /recovered/u);
      await gw7.stop();
      await svc7.shutdown();

      // R1-P1-8: responses function_call_arguments.done without .delta emits args on /v1/chat/completions SSE
      const svc8 = new ModelSchedulerCodexService({ dataDir: join(tmp, 's8'), pluginRoot: tmp });
      await svc8.init();
      const respP = await svc8.store.addProvider({ name: 'Resp', baseUrl: 'https://api.openai.com/v1', wireApi: 'responses', kind: 'payg', enabled: true });
      await svc8.store.addKey(respP.id, { secret: 'sk-resp-3333333333', label: 'r' });
      await svc8.store.updateRouting({
        directModelEnabled: true,
        direct: [{ id: 'd1', providerId: respP.id, model: 'gpt-5', label: 'R', enabled: true }],
      });
      const gw8 = new DirectGatewayServer({
        service: svc8,
        port: 0,
        fetchImpl: async () =>
          new Response(
            [
              'event: response.output_item.added',
              'data: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"run_cmd","arguments":""}}',
              '',
              'event: response.function_call_arguments.done',
              'data: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\\"cmd\\":\\"ls\\"}"}',
              '',
              'event: response.completed',
              'data: {"type":"response.completed","response":{"status":"completed"}}',
              '',
            ].join('\n'),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      });
      const info8 = await gw8.start();
      const res8 = await fetch(`${info8.v1BaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${info8.bearerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      const body8 = await res8.text();
      assert.match(body8, /run_cmd/u);
      assert.match(body8, /\\"cmd\\":\\"ls\\"/u);
      await gw8.stop();
      await svc8.shutdown();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1-P1-9: codex-quota ignores JSON-RPC server-initiated requests and fails closed on early close', async () => {
    const cliManager = { resolveExecutable: async () => ({ command: process.execPath, args: [] }) };
    const okRes = await fetchCodexAccountQuota({
      cliManager,
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => child.emit('close', 0, null);
        child.stdin.on('data', (buf) => {
          const s = String(buf);
          if (s.includes('"method":"initialize"')) {
            child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{}}}\n');
          } else if (s.includes('"method":"account/read"')) {
            child.stdout.write('{"jsonrpc":"2.0","id":2,"method":"server/ping","params":{}}\n');
            child.stdout.write('{"jsonrpc":"2.0","id":2,"result":{"account":{"type":"chatgpt","planType":"plus"}}}\n');
            child.stdout.write('{"jsonrpc":"2.0","id":3,"result":{"rateLimits":{"primary":{"usedPercent":25,"windowDurationMins":300,"resetsAt":1999999999}}}}\n');
          }
        });
        return child;
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.planType, 'plus');

    const crashRes = await fetchCodexAccountQuota({
      cliManager,
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        child.stdin.on('data', (buf) => {
          const s = String(buf);
          if (s.includes('"method":"initialize"')) {
            child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{}}}\n');
          } else if (s.includes('"method":"account/read"')) {
            child.stdout.write('{"jsonrpc":"2.0","id":2,"result":{"account":{"type":"unknown_mode"}}}\n');
            child.stderr.write('boom crashed\n');
            setImmediate(() => child.emit('close', 1, null));
          }
        });
        return child;
      },
    });
    assert.equal(crashRes.ok, false);
  });

  it('R1-P1-10..15: Hermes hook guard, Colab expiry & path normalization, AGY_ERROR, Pi env strip, app_test_key guard', async () => {
    // R1-P1-10
    const pySrc = readFileSync(join(rootDir, 'adapters/hermes/python/__init__.py'), 'utf8');
    assert.match(pySrc, /def _on_tool_before_call[\s\S]{0,180}_is_internal_or_child_session\(ctx\)/u);

    // R1-P1-11
    const staleCache = new ColabOverviewCache({
      now: Date.parse('2026-12-30T12:00:00Z'),
      initialSnapshot: {
        sessionsFetchedAtMs: Date.parse('2026-12-28T10:00:00Z'),
        sessionsOk: true,
        sessions: [{ name: 'ghost', endpoint: 'ep-ghost', hardware: 'T4', shape: 'High-RAM', variant: 'GPU', isOrphan: false }],
      },
    });
    const staleDisp = staleCache.getDisplaySnapshot({ colabQuota: { ok: true, rateHourly: 2 } });
    assert.equal(staleDisp.ok, false);
    assert.equal(staleDisp.sessions.length, 0);

    // R1-P1-12
    assert.equal(validateColabRemotePath('//content', { forDelete: true }).ok, false);
    assert.equal(validateColabRemotePath('/content/.', { forDelete: true }).ok, false);
    assert.equal(validateColabRemotePath('/./content', { forDelete: true }).ok, false);
    assert.equal(validateColabRemotePath('/.', { forDelete: true }).ok, false);
    assert.equal(validateColabRemotePath('/content/out.png', { forDelete: true }).ok, true);

    // R1-P1-13
    const p13 = parseAgyOutput('', 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","retryable":true,"short_error":"Quota exhausted"}\n');
    assert.ok(p13.agyError);
    const agyRunnerSrc = readFileSync(join(rootDir, 'packages/core/src/runners/agy-runner.mjs'), 'utf8');
    assert.match(agyRunnerSrc, /!parsedInfo\.agyError/u);

    // R1-P1-14
    const base = { MODEL_SCHEDULER_PI_API_KEY: 'sk-pi-secret', PI_CODING_AGENT_DIR: '/tmp/pi' };
    assert.equal(buildIsolatedRunnerEnv({}, base).MODEL_SCHEDULER_PI_API_KEY, undefined);
    assert.equal(buildIsolatedRunnerEnv({}, base).PI_CODING_AGENT_DIR, undefined);
    assert.equal(buildAgyIsolatedEnv({}, base).MODEL_SCHEDULER_PI_API_KEY, undefined);
    assert.equal(buildAgyIsolatedEnv({}, base).PI_CODING_AGENT_DIR, undefined);
    const piWin = buildPiNativeEnv({ MODEL_SCHEDULER_DEPTH: '1' }, { platform: 'win32', baseEnv: { model_scheduler_depth: '0', MODEL_SCHEDULER_PI_API_KEY: 'sk-leak' } });
    assert.equal(piWin.MODEL_SCHEDULER_PI_API_KEY, undefined);
    assert.equal(piWin.model_scheduler_depth, undefined);
    assert.equal(piWin.MODEL_SCHEDULER_DEPTH, '1');

    // R1-P1-15 (upgraded to live canWriteNow() helper in R2-P1-1 to close TOCTOU window)
    const hsSrc = readFileSync(join(rootDir, 'packages/core/src/host-service.mjs'), 'utf8');
    assert.match(hsSrc, /const canWriteNow = \(\) => \(this\.router\?\.getActiveRunsSummary\?\.\(\)\.length \|\| 0\) === 0;/u);
    assert.match(hsSrc, /if \(canWriteNow\(\)\) \{\s*await this\.store\.updateKeyMeta/u);
  });

  it('R1-P1-16..21: CSS tokens, UI locks/sync/popovers, Colab polling tab, and boundary scanner hardening', () => {
    for (const cssPath of [
      'adapters/dsh/src/client/styles/adapter.css',
      'adapters/opencode/src/ui/styles/adapter.css',
      'adapters/codex/src/ui/styles/adapter.css',
      'adapters/pi/src/ui/styles/adapter.css',
      'adapters/hermes/src/ui/styles/adapter.css',
    ]) {
      const css = readFileSync(join(rootDir, cssPath), 'utf8');
      assert.equal(/var\(--(?:border|bg-card|text)\)/u.test(css), false, `${cssPath} has undefined token`);
    }
    const baseCss = readFileSync(join(rootDir, 'packages/ui/src/styles/base.css'), 'utf8');
    assert.equal(/var\(--(?:border|warn-border)\s*[,)]/u.test(baseCss), false);

    const routingSrc = readFileSync(join(rootDir, 'packages/ui/src/tabs/routing.js'), 'utf8');
    assert.match(routingSrc, /extensions\?\.syncExtraStateFromPayload\?\.\(res, uiState\)/u);

    const ctrlSrc = readFileSync(join(rootDir, 'packages/ui/src/controller.js'), 'utf8');
    assert.match(ctrlSrc, /LOCKED_CONFIG_TABS = new Set\(\[[^\]]*'colab'/u);
    assert.match(ctrlSrc, /\.info-tip, \.packy-group-more-wrap/u);

    const cxExt = readFileSync(join(rootDir, 'adapters/codex/src/ui/codex-extensions.js'), 'utf8');
    const hmExt = readFileSync(join(rootDir, 'adapters/hermes/src/ui/hermes-extensions.js'), 'utf8');
    assert.match(cxExt, /isConfigLockedByActiveRun/u);
    assert.match(hmExt, /isConfigLockedByActiveRun/u);

    // R1-P1-21: verify-agy-boundary rejects injected forbidden tokens
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r1-agy-b-'));
    try {
      cpSync(join(rootDir, 'dist/plugin'), tmp, { recursive: true });
      const srv = join(tmp, 'server/index.mjs');
      writeFileSync(srv, readFileSync(srv, 'utf8') + '\n// codex-config-sync app_direct_gateway_sync llm-stream llm-adapter\n');
      assert.throws(() => {
        execFileSync('node', [join(rootDir, 'packages/compliance/src/verify-agy-boundary.mjs'), tmp], { stdio: 'pipe' });
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1-P1-18 server-side: Codex & Hermes app_direct_gateway_sync/restore enforce active-run lock', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r1-lock-'));
    try {
      for (const Cls of [ModelSchedulerCodexService, ModelSchedulerHermesService]) {
        const svc = new Cls({ dataDir: join(tmp, Cls.name), pluginRoot: tmp });
        await svc.init();
        svc.router.getActiveRunsSummary = () => [{ id: 'run-1', stage: 'implement' }];
        await assert.rejects(() => svc._handleAdapterEndpoint('app_direct_gateway_sync'));
        await assert.rejects(() => svc._handleAdapterEndpoint('app_direct_gateway_restore'));
        await svc.shutdown();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
