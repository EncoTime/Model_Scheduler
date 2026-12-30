import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  CODEX_GATEWAY_BEGIN,
  CODEX_GATEWAY_END,
  getCodexConfigSyncStatus,
  restoreCodexHostConfig,
  syncCodexHostConfig,
} from '#codex/codex-config-sync.mjs';
import { handleCodexHookEvent } from '#codex/host/hook.mjs';
import { ModelSchedulerCodexService } from '#codex/host/service.mjs';
import {
  DirectGatewayServer,
  loadOrCreateGatewayToken,
  translateResponsesBodyToWireOptions,
} from '#direct-gateway/loopback-gateway.mjs';
import {
  getHermesConfigSyncStatus,
  HERMES_GATEWAY_BEGIN,
  HERMES_GATEWAY_END,
  restoreHermesHostConfig,
  syncHermesHostConfig,
} from '#hermes/hermes-config-sync.mjs';
import { createHermesBridgeHandler } from '#hermes/host/bridge.mjs';
import { ModelSchedulerHermesService } from '#hermes/host/service.mjs';

const tempDirs = [];

async function makeTempDir(prefix = 'ms-dg2-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeChatSseResponse(text, reasoning = '', toolCalls = null) {
  const frames = [];
  if (reasoning) {
    frames.push(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\n`);
  }
  if (text) {
    frames.push(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  }
  if (toolCalls) {
    frames.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls } }] })}\n\n`);
  }
  frames.push(
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } })}\n\n`,
  );
  frames.push('data: [DONE]\n\n');
  return new Response(frames.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function httpRequest({ port, path, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: { Host: `127.0.0.1:${port}`, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function parseSseEvents(raw) {
  const events = [];
  for (const block of raw.split(/\r?\n\r?\n/u)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let eventName = '';
    const dataLines = [];
    for (const line of trimmed.split(/\r?\n/u)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return events;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Phase 2 direct-gateway /v1/responses + Codex & Hermes integration', () => {
  it('translateResponsesBodyToWireOptions maps instructions, items, tool calls, tool outputs, and flat tools', () => {
    const opts = translateResponsesBodyToWireOptions({
      instructions: 'Be concise.',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check file' }] },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Need to inspect foo.js' }] },
        { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"foo.js"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'console.log(1)' },
      ],
      tools: [
        { type: 'function', name: 'read_file', description: 'Read a file', parameters: { type: 'object' } },
      ],
      max_output_tokens: 512,
      temperature: 0.2,
    });

    assert.equal(opts.system, 'Be concise.');
    assert.equal(opts.maxTokens, 512);
    assert.equal(opts.temperature, 0.2);
    assert.equal(opts.tools.length, 1);
    assert.equal(opts.tools[0].name, 'read_file');
    assert.equal(opts.messages.length, 3);
    assert.equal(opts.messages[0].role, 'user');
    assert.equal(opts.messages[1].role, 'assistant');
    assert.equal(opts.messages[1].content[0].type, 'reasoning');
    assert.equal(opts.messages[1].content[1].type, 'tool-call');
    assert.equal(opts.messages[2].role, 'tool');
    assert.equal(opts.messages[2].toolCallId, 'call_1');
  });

  it('DirectGatewayServer serves POST /v1/responses (JSON + SSE + failover + port fallback + secret redaction)', async () => {
    const dataDir = await makeTempDir('ms-dg2-resp-');
    const secretA = 'sk-phase2-primary-secret-999999';
    const secretB = 'sk-phase2-backup-secret-888888';
    const calls = [];

    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), auth: init?.headers?.Authorization || init?.headers?.authorization });
      if (String(url).includes('primary.example')) {
        return new Response(JSON.stringify({ error: { message: `Rate limited for ${secretA}` } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }
      const parsed = JSON.parse(init?.body || '{}');
      if (parsed.messages?.some((m) => m.role === 'user' && String(m.content).includes('tool-test'))) {
        return makeChatSseResponse('Done', 'Thinking first', [
          { index: 0, id: 'call_42', function: { name: 'lookup', arguments: '{"q":"ok"}' } },
        ]);
      }
      return makeChatSseResponse('Hello from backup', 'Brief thought');
    };

    const service = new ModelSchedulerCodexService({
      dataDir,
      env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0', MODEL_SCHEDULER_NO_SKILL_SYNC: '1', CODEX_HOME: join(dataDir, 'codex-home') },
      fetchImpl,
    });
    await service.init();

    // Occupy a random loopback port to verify preferred-port EADDRINUSE fallback
    const blocker = http.createServer((_req, res) => res.end('busy'));
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const busyPort = blocker.address().port;

    let gw = null;
    try {
      const p1 = await service.store.addProvider({
        name: 'Primary',
        baseUrl: 'https://primary.example/v1',
        wireApi: 'chat',
        defaultModel: 'm-a',
        selectedModels: ['m-a'],
      });
      const p2 = await service.store.addProvider({
        name: 'Backup',
        baseUrl: 'https://backup.example/v1',
        wireApi: 'chat',
        defaultModel: 'm-b',
        selectedModels: ['m-b'],
      });
      await service.store.addKey(p1.id, { label: 'k1', secret: secretA });
      await service.store.addKey(p2.id, { label: 'k2', secret: secretB });
      await service.store.updateRouting({
        workflowEnabled: false,
        directModelEnabled: true,
        direct: [
          { id: 'd1', providerId: p1.id, model: 'm-a', enabled: true },
          { id: 'd2', providerId: p2.id, model: 'm-b', enabled: true },
        ],
      });

      const tok1 = await loadOrCreateGatewayToken(dataDir);
      const tok2 = await loadOrCreateGatewayToken(dataDir);
      assert.equal(tok1, tok2);
      assert.ok(tok1.length >= 64);

      gw = new DirectGatewayServer({
        service,
        nativeCli: 'codex',
        fetchImpl,
        port: busyPort,
        bearerToken: tok1,
      });
      const info = await gw.start();
      assert.notEqual(info.port, busyPort, 'Should fall back to ephemeral port when preferred port is busy');
      assert.equal(info.bearerToken, tok1);

      // 1) Non-streaming /v1/responses with failover from primary (429) -> backup
      const jsonRes = await httpRequest({
        port: info.port,
        path: '/v1/responses',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'auto',
          instructions: 'You are helpful.',
          input: 'Say hi',
          stream: false,
        }),
      });
      assert.equal(jsonRes.status, 200, jsonRes.text);
      const jsonBody = JSON.parse(jsonRes.text);
      assert.equal(jsonBody.object, 'response');
      assert.equal(jsonBody.status, 'completed');
      assert.equal(jsonBody.output_text, 'Hello from backup');
      assert.equal(jsonBody.output[0].type, 'reasoning');
      assert.equal(jsonBody.output[1].type, 'message');
      assert.equal(jsonBody.usage.input_tokens, 12);
      assert.equal(jsonBody.usage.output_tokens, 7);
      assert.ok(calls.some((c) => c.url.includes('primary.example')));
      assert.ok(calls.some((c) => c.url.includes('backup.example')));

      // 2) Streaming /v1/responses SSE with reasoning + message + function_call
      const sseRes = await httpRequest({
        port: info.port,
        path: '/v1/responses',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: `${p2.id}/m-b`,
          input: [{ type: 'message', role: 'user', content: 'run tool-test' }],
          stream: true,
        }),
      });
      assert.equal(sseRes.status, 200, sseRes.text);
      const events = parseSseEvents(sseRes.text);
      const names = events.map((e) => e.event);
      assert.ok(names.includes('response.created'));
      assert.ok(names.includes('response.in_progress'));
      assert.ok(names.includes('response.reasoning_summary_text.delta'));
      assert.ok(names.includes('response.output_text.delta'));
      assert.ok(names.includes('response.function_call_arguments.delta'));
      assert.ok(names.includes('response.completed'));
      const completed = events.find((e) => e.event === 'response.completed').data.response;
      assert.equal(completed.output.length, 3);
      assert.equal(completed.output[2].type, 'function_call');
      assert.equal(completed.output[2].call_id, 'call_42');
      assert.equal(completed.output[2].name, 'lookup');
      assert.equal(completed.output[2].arguments, '{"q":"ok"}');

      // 3) Error path must redact upstream secrets (fresh provider so key isn't already cooling down from step 1)
      const p3 = await service.store.addProvider({
        name: 'PrimaryFresh',
        baseUrl: 'https://primary.example/v1',
        wireApi: 'chat',
        defaultModel: 'm-a',
        selectedModels: ['m-a'],
      });
      await service.store.addKey(p3.id, { label: 'k3', secret: secretA });
      await service.store.updateRouting({
        direct: [{ id: 'd3', providerId: p3.id, model: 'm-a', enabled: true }],
      });
      const errRes = await httpRequest({
        port: info.port,
        path: '/v1/responses',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'auto', input: 'fail', stream: false }),
      });
      assert.equal(errRes.status, 429);
      assert.ok(!errRes.text.includes(secretA), 'Upstream secret must be redacted');
    } finally {
      await gw?.stop();
      await service.shutdown();
      await new Promise((resolve) => blocker.close(() => resolve()));
    }
  });

  it('codex-config-sync preserves user tables, backs up, updates idempotently, and restores losslessly', async () => {
    const root = await makeTempDir('ms-dg2-cx-sync-');
    const codexHome = join(root, 'codex-home');
    const dataDir = join(root, 'data');
    const env = { ...process.env, CODEX_HOME: codexHome };
    await mkdir(codexHome, { recursive: true });
    const configPath = join(codexHome, 'config.toml');
    const originalToml = [
      'model_provider = "packycode"',
      '',
      '[model_providers.packycode]',
      'name = "packycode"',
      'base_url = "https://cf.api.fan/v1"',
      'wire_api = "responses"',
      '',
    ].join('\n');
    await writeFile(configPath, originalToml, 'utf8');

    const status0 = await getCodexConfigSyncStatus({ env, dataDir });
    assert.equal(status0.synced, false);
    assert.equal(status0.hasBackup, false);

    const sync1 = await syncCodexHostConfig({
      env,
      dataDir,
      v1BaseUrl: 'http://127.0.0.1:18721/v1',
      bearerToken: 'tok_abcdef1234567890abcdef1234567890',
      models: [{ id: 'auto', name: 'Auto Failover', description: 'Queue' }],
    });
    assert.equal(sync1.synced, true);
    assert.equal(sync1.hasBackup, true);
    assert.equal(existsSync(join(codexHome, 'model-scheduler-catalog.json')), true);
    assert.equal(existsSync(join(dataDir, 'codex-config.toml.backup')), true);

    const after1 = await readFile(configPath, 'utf8');
    assert.ok(after1.includes('[model_providers.packycode]'));
    assert.ok(after1.includes(CODEX_GATEWAY_BEGIN));
    assert.ok(after1.includes(CODEX_GATEWAY_END));
    assert.ok(after1.includes('wire_api = "responses"'));

    // User edits unrelated setting after sync; re-sync & restore must preserve it
    await writeFile(configPath, `${after1}\n# user custom note\n`, 'utf8');
    await syncCodexHostConfig({
      env,
      dataDir,
      v1BaseUrl: 'http://127.0.0.1:18999/v1',
      bearerToken: 'tok_updated1234567890abcdef12345678',
      models: [{ id: 'auto', name: 'Auto Failover' }],
    });
    const after2 = await readFile(configPath, 'utf8');
    assert.equal(after2.split(CODEX_GATEWAY_BEGIN).length - 1, 1, 'Managed block must not duplicate');
    assert.ok(after2.includes('http://127.0.0.1:18999/v1'));
    assert.ok(after2.includes('# user custom note'));

    const restored = await restoreCodexHostConfig({ env, dataDir });
    assert.equal(restored.synced, false);
    assert.equal(existsSync(join(codexHome, 'model-scheduler-catalog.json')), false);
    const finalRaw = await readFile(configPath, 'utf8');
    assert.ok(!finalRaw.includes(CODEX_GATEWAY_BEGIN));
    assert.ok(finalRaw.includes('[model_providers.packycode]'));
    assert.ok(finalRaw.includes('# user custom note'));
  });

  it('Codex service dual-switch: workflow off bypasses hooks & stage runs while direct gateway + admin endpoints stay active', async () => {
    const root = await makeTempDir('ms-dg2-cx-svc-');
    const codexHome = join(root, 'codex-home');
    const dataDir = join(codexHome, 'plugin_data', 'model-scheduler');
    const env = { ...process.env, CODEX_HOME: codexHome, MODEL_SCHEDULER_DEPTH: '0', MODEL_SCHEDULER_NO_SKILL_SYNC: '1' };

    const service = new ModelSchedulerCodexService({ dataDir, env });
    await service.init();
    try {
      const p = await service.store.addProvider({
        name: 'Compat',
        baseUrl: 'https://compat.example/v1',
        wireApi: 'chat',
        defaultModel: 'gpt-x',
        selectedModels: ['gpt-x'],
      });
      await service.store.addKey(p.id, { label: 'k1', secret: 'sk-cx-secret-123456' });
      await service.callAppEndpoint('app_save_routing', {
        routing: {
          workflowEnabled: false,
          directModelEnabled: true,
          direct: [{ id: 'd1', providerId: p.id, model: 'gpt-x', enabled: true }],
        },
      });
      await service.callAppEndpoint('app_manage_triggers', { action: 'set_mode', mode: 'global' });

      // Hooks bypass when workflowEnabled === false
      const sessionStartOut = await handleCodexHookEvent(
        { hook_event_name: 'SessionStart', session_id: 's1' },
        { env },
      );
      assert.equal(sessionStartOut, null);
      const preToolOut = await handleCodexHookEvent(
        { hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'apply_patch', tool_input: '*** Update File: src/a.js' },
        { env },
      );
      assert.equal(preToolOut, null);

      // Stage run is blocked cleanly
      const blocked = await service.runStageTool({ stage: 'plan', args: { task: 'test', workspacePath: root } });
      assert.equal(blocked.isError, true);
      assert.equal(blocked.meta.status, 'disabled');

      // Status endpoint exposes no bearer token
      const statusRes = await service.callAppEndpoint('app_direct_gateway_status', {});
      assert.equal(statusRes.ok, true);
      assert.equal(statusRes.directGateway.running, true);
      assert.equal('bearerToken' in statusRes.directGateway, false);

      // Snippet endpoint returns TOML + token on explicit request
      const snipRes = await service.callAppEndpoint('app_direct_gateway_snippet', {});
      assert.equal(snipRes.ok, true);
      assert.ok(snipRes.tomlSnippet.includes('[model_providers.model-scheduler]'));
      assert.ok(snipRes.bearerToken.length >= 32);

      // Sync & restore through console endpoints
      const syncRes = await service.callAppEndpoint('app_direct_gateway_sync', {});
      assert.equal(syncRes.directGateway.synced, true);
      assert.equal(existsSync(join(codexHome, 'config.toml')), true);

      const restoreRes = await service.callAppEndpoint('app_direct_gateway_restore', {});
      assert.equal(restoreRes.directGateway.synced, false);
    } finally {
      await service.shutdown();
    }
    assert.equal(service.directGateway, null);
  });

  it('hermes-config-sync handles existing providers: block and fresh config.yaml creation cleanly', async () => {
    const root = await makeTempDir('ms-dg2-hm-sync-');
    const hermesHome = join(root, 'hermes-home');
    const dataDir = join(root, 'data');
    const env = { ...process.env, HERMES_HOME: hermesHome };
    const configPath = join(hermesHome, 'config.yaml');

    // Case 1: file does not exist initially -> sync creates it, restore removes it
    await syncHermesHostConfig({
      env,
      dataDir,
      v1BaseUrl: 'http://127.0.0.1:18722/v1',
      bearerToken: 'tok_hermes1234567890abcdef12345678',
      models: [{ id: 'auto' }, { id: 'p1/m1' }],
    });
    const createdRaw = await readFile(configPath, 'utf8');
    assert.ok(createdRaw.includes('providers:'));
    assert.ok(createdRaw.includes('model_scheduler:'));
    assert.ok(createdRaw.includes(HERMES_GATEWAY_BEGIN));
    assert.ok(createdRaw.includes(HERMES_GATEWAY_END));

    await restoreHermesHostConfig({ env, dataDir });
    assert.equal(existsSync(configPath), false, 'Should remove config.yaml when originally absent and now empty');

    // Case 2: existing config.yaml with `providers:` -> nests inside it and preserves sibling keys
    const root2 = await makeTempDir('ms-dg2-hm-sync2-');
    const hermesHome2 = join(root2, 'hermes-home');
    const dataDir2 = join(root2, 'data');
    const env2 = { ...process.env, HERMES_HOME: hermesHome2 };
    await mkdir(hermesHome2, { recursive: true });
    const configPath2 = join(hermesHome2, 'config.yaml');
    const origYaml = [
      'model: default-model',
      'providers:',
      '  existing_provider:',
      '    base_url: "https://example.org/v1"',
      '',
    ].join('\n');
    await writeFile(configPath2, origYaml, 'utf8');

    await syncHermesHostConfig({
      env: env2,
      dataDir: dataDir2,
      v1BaseUrl: 'http://127.0.0.1:18722/v1',
      bearerToken: 'tok_hermes_existing_1234567890abcd',
      models: [{ id: 'auto' }],
    });
    const nestedRaw = await readFile(configPath2, 'utf8');
    assert.equal(nestedRaw.split(/^providers:/gmu).length - 1, 1, 'Must reuse existing top-level providers: key');
    assert.ok(nestedRaw.includes('  model_scheduler:'));
    assert.ok(nestedRaw.includes('  existing_provider:'));

    const status = await getHermesConfigSyncStatus({ env: env2, dataDir: dataDir2 });
    assert.equal(status.synced, true);
    assert.equal(status.hasBackup, true);

    await restoreHermesHostConfig({ env: env2, dataDir: dataDir2 });
    const restoredRaw = await readFile(configPath2, 'utf8');
    assert.ok(!restoredRaw.includes(HERMES_GATEWAY_BEGIN));
    assert.ok(restoredRaw.includes('existing_provider:'));
    assert.ok(restoredRaw.includes('model: default-model'));
  });

  it('Hermes bridge & service bypass hooks when workflowEnabled=false while keeping direct gateway endpoints active', async () => {
    const root = await makeTempDir('ms-dg2-hm-svc-');
    const hermesHome = join(root, 'hermes-home');
    const dataDir = join(hermesHome, 'plugin-data', 'model-scheduler');
    const env = { ...process.env, HERMES_HOME: hermesHome, MODEL_SCHEDULER_DEPTH: '0' };

    const service = new ModelSchedulerHermesService({ dataDir, env });
    await service.init();
    const bridge = createHermesBridgeHandler({ env, serviceFactory: () => service });
    try {
      const p = await service.store.addProvider({
        name: 'HM Prov',
        baseUrl: 'https://hm.example/v1',
        wireApi: 'chat',
        defaultModel: 'hm-model',
        selectedModels: ['hm-model'],
      });
      await service.store.addKey(p.id, { label: 'k1', secret: 'sk-hm-secret-123456' });
      await service.callAppEndpoint('app_save_routing', {
        routing: {
          workflowEnabled: false,
          directModelEnabled: true,
          direct: [{ id: 'd1', providerId: p.id, model: 'hm-model', enabled: true }],
        },
      });
      await service.callAppEndpoint('app_manage_triggers', { action: 'set_mode', mode: 'global' });

      const turnRes = await bridge.handle('hook.turn_before_start', {
        dataDir,
        sessionId: 'hm-1',
        userMessage: 'Refactor foo.js',
      });
      assert.equal(turnRes.context, null);

      const toolRes = await bridge.handle('hook.tool_before_call', {
        dataDir,
        sessionId: 'hm-1',
        toolName: 'write_file',
        cwd: root,
        args: { path: 'src/app.js' },
      });
      assert.equal(toolRes.block, null);

      const blocked = await service.runStageTool({ stage: 'implement', args: { spec: 'do it', workspacePath: root } });
      assert.equal(blocked.isError, true);
      assert.equal(blocked.meta.status, 'disabled');

      const st = await service.callAppEndpoint('app_direct_gateway_status', {});
      assert.equal(st.directGateway.running, true);
      assert.equal('bearerToken' in st.directGateway, false);

      const snip = await service.callAppEndpoint('app_direct_gateway_snippet', {});
      assert.ok(snip.yamlSnippet.includes('model_scheduler:'));
      assert.ok(snip.bearerToken.length >= 32);

      const synced = await service.callAppEndpoint('app_direct_gateway_sync', {});
      assert.equal(synced.directGateway.synced, true);
      assert.equal(existsSync(join(hermesHome, 'config.yaml')), true);

      const restored = await service.callAppEndpoint('app_direct_gateway_restore', {});
      assert.equal(restored.directGateway.synced, false);
    } finally {
      await bridge.shutdown();
    }
    assert.equal(service.directGateway, null);
  });
});
