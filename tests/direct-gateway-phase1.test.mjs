import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { FORBIDDEN_AGY_PATTERNS } from '#compliance/verify-agy-boundary.mjs';
import {
  AUTO_FAILOVER_MODEL_ID,
  buildDirectModelCatalog,
  DIRECT_PROVIDER_ID,
} from '#direct-gateway/direct-catalog.mjs';
import { DirectGatewayServer } from '#direct-gateway/loopback-gateway.mjs';
import {
  createDirectRoutingExtension,
  isDirectModelActive,
} from '#direct-gateway/routing-extension.mjs';
import { createDirectRoutingUiMixin } from '#direct-gateway/ui-direct-routing.js';
import { registerOpencodeDirectProvider } from '#opencode/host/direct-provider.mjs';
import { createOpencodeHookController } from '#opencode/host/hooks.mjs';
import { ModelSchedulerOpencodeService } from '#opencode/host/service.mjs';
import { registerOpencodeSkill } from '#opencode/host/skill-provider.mjs';
import { createPiExtension } from '#pi/host/extension.mjs';
import { ModelSchedulerPiService } from '#pi/host/service.mjs';

const tempDirs = [];

async function makeTempDir(prefix = 'ms-dg-') {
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
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
  );
  frames.push('data: [DONE]\n\n');
  return new Response(frames.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function httpRequest({ port, hostHeader, path, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          Host: hostHeader || `127.0.0.1:${port}`,
          ...headers,
        },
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Phase 1 direct-gateway & decoupled dual-switch suite', () => {
  it('createDirectRoutingExtension handles defaults, orthogonal patches, and legacy workflowEnabled:false migration', () => {
    const ext = createDirectRoutingExtension();
    assert.deepEqual(ext.defaults(), {
      workflowEnabled: true,
      directModelEnabled: false,
      direct: [],
    });

    // Legacy disk load: workflowEnabled: false without directModelEnabled -> activates directModelEnabled
    const legacyOut = { workflowEnabled: true, directModelEnabled: false, direct: [] };
    ext.merge(legacyOut, { workflowEnabled: false });
    assert.equal(legacyOut.workflowEnabled, false);
    assert.equal(legacyOut.directModelEnabled, true);
    assert.equal(isDirectModelActive({ routing: { workflowEnabled: false } }), true);
    assert.equal(isDirectModelActive({ routing: { workflowEnabled: false, directModelEnabled: false } }), false);
    assert.equal(isDirectModelActive({ routing: { workflowEnabled: true, directModelEnabled: true } }), true);

    // Live patch toggling workflowEnabled: false must NOT auto-enable directModelEnabled
    const patch = ext.preparePatch({ workflowEnabled: false });
    const patchedOut = { workflowEnabled: true, directModelEnabled: false, direct: [] };
    ext.merge(patchedOut, patch);
    ext.afterMerge(patchedOut);
    assert.equal(patchedOut.workflowEnabled, false);
    assert.equal(patchedOut.directModelEnabled, false);
    assert.equal('_isPatch' in patchedOut, false);
    assert.equal('_preserveDirect' in patchedOut, false);

    // Validation rejects non-boolean directModelEnabled
    assert.throws(() => ext.validatePatch({ directModelEnabled: 'yes' }), /配置参数错误/u);
    assert.throws(() => ext.validateBackup({ routing: { directModelEnabled: 1 } }, () => new Error('bad')), /bad/u);
  });

  it('DirectGatewayServer enforces Host/Bearer security, filters AGY/restricted groups, streams SSE & non-stream JSON, and fails over on 429', async () => {
    const dir = await makeTempDir('ms-dg-gw-');
    const secretA = 'sk-secret-alpha-999999999999';
    const secretB = 'sk-secret-beta-888888888888';
    const service = new ModelSchedulerPiService({ dataDir: dir, env: { MODEL_SCHEDULER_DEPTH: '0' } });
    await service.init();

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
    await service.store.addKey(p1.id, { label: 'A1', secret: secretA });
    await service.store.addKey(p2.id, { label: 'B1', secret: secretB });
    await service.store.addSubscriptionProvider?.('agy');
    await service.store.updateRouting({
      workflowEnabled: true,
      directModelEnabled: true,
      direct: [
        { id: 'd1', providerId: p1.id, model: 'model-a', label: 'Primary A', enabled: true },
        { id: 'd2', providerId: p2.id, model: 'model-b', label: 'Backup B', enabled: true },
      ],
    });

    const catalog = buildDirectModelCatalog(service.store.config, { nativeCli: 'pi' });
    assert.equal(catalog[0].id, AUTO_FAILOVER_MODEL_ID);
    assert.equal(catalog.some((m) => /agy/iu.test(m.id)), false);

    let failMode = '429-on-a';
    const fetchCalls = [];
    const gw = new DirectGatewayServer({
      service,
      nativeCli: 'pi',
      version: '3.6.0',
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url, auth: init.headers.authorization });
        if (failMode === 'all-fail') {
          return new Response(JSON.stringify({ error: { message: `bad key ${secretA}` } }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes('relay-a.example.com')) {
          return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          });
        }
        return makeChatSseResponse('Hello from B', 'thinking...');
      },
    });
    const info = await gw.start();

    try {
      assert.match(info.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/u);
      // Host header guard (403)
      const badHost = await httpRequest({
        port: info.port,
        hostHeader: 'evil.example.com:1234',
        path: '/v1/models',
        headers: { Authorization: `Bearer ${info.bearerToken}` },
      });
      assert.equal(badHost.status, 403);

      // Bearer auth guard (401)
      const badAuth = await httpRequest({
        port: info.port,
        path: '/v1/models',
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(badAuth.status, 401);

      // GET /v1/models
      const modelsRes = await httpRequest({
        port: info.port,
        path: '/v1/models',
        headers: { Authorization: `Bearer ${info.bearerToken}` },
      });
      assert.equal(modelsRes.status, 200);
      const modelsJson = JSON.parse(modelsRes.text);
      assert.equal(modelsJson.object, 'list');
      assert.ok(modelsJson.data.some((m) => m.id === AUTO_FAILOVER_MODEL_ID));

      // Streaming POST /v1/chat/completions with 429 failover
      const sseRes = await httpRequest({
        port: info.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'auto',
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.text, /Hello from B/u);
      assert.match(sseRes.text, /thinking\.\.\./u);
      assert.match(sseRes.text, /data: \[DONE\]/u);
      assert.equal(fetchCalls.length, 2);

      // Non-streaming POST /v1/chat/completions
      const jsonRes = await httpRequest({
        port: info.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: `${p2.id}/model-b`,
          stream: false,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      assert.equal(jsonRes.status, 200);
      const parsed = JSON.parse(jsonRes.text);
      assert.equal(parsed.choices[0].message.content, 'Hello from B');
      assert.equal(parsed.choices[0].message.reasoning_content, 'thinking...');
      assert.equal(parsed.usage.total_tokens, 15);

      // All-fail redacts upstream secret
      service.store.clearProviderCooldown(p1.id);
      service.store.clearProviderCooldown(p2.id);
      failMode = 'all-fail';
      const errRes = await httpRequest({
        port: info.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'auto', stream: false, messages: [{ role: 'user', content: 'x' }] }),
      });
      assert.equal(errRes.status, 500);
      assert.equal(errRes.text.includes(secretA), false);
      assert.equal(errRes.text.includes(secretB), false);
    } finally {
      await gw.stop();
      await service.shutdown();
    }
  });

  it('Pi extension registers model-scheduler via pi.registerProvider while workflowEnabled stays true and pauses hooks when workflowEnabled=false', async () => {
    const dir = await makeTempDir('ms-dg-pi-');
    const service = new ModelSchedulerPiService({ dataDir: dir, env: { MODEL_SCHEDULER_DEPTH: '0' } });
    await service.init();
    const prov = await service.store.addProvider({
      templateId: 'custom',
      name: 'Pi Relay',
      baseUrl: 'https://pi-relay.example.com/v1',
      wireApi: 'chat',
    });
    await service.store.updateProvider(prov.id, { selectedModels: ['pi-chat'] });
    await service.store.updateRouting({
      workflowEnabled: true,
      directModelEnabled: true,
      direct: [{ id: 'd1', providerId: prov.id, model: 'pi-chat', label: 'Pi Relay', enabled: true }],
    });

    const registeredProviders = new Map();
    const handlers = new Map();
    const mockPi = {
      registerTool() {},
      registerCommand() {},
      registerProvider(id, cfg) {
        registeredProviders.set(id, cfg);
      },
      on(ev, fn) {
        handlers.set(ev, fn);
      },
    };

    const ext = createPiExtension({ service, env: { MODEL_SCHEDULER_DEPTH: '0' } });
    await ext(mockPi);
    try {
      const reg = registeredProviders.get(DIRECT_PROVIDER_ID);
      assert.ok(reg, 'model-scheduler provider must be registered');
      assert.match(reg.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/u);
      assert.ok(reg.apiKey.length >= 32);
      assert.ok(reg.models.some((m) => m.id === AUTO_FAILOVER_MODEL_ID));
      assert.ok(reg.models.some((m) => m.id === `${prov.id}/pi-chat`));

      // workflowEnabled === false skips prompt injection & write blocking
      await service.store.updateRouting({ workflowEnabled: false });
      await service.store.updateTriggerMode('global');
      const promptOut = await handlers.get('before_agent_start')({ prompt: 'refactor src/app.js' });
      assert.equal(promptOut, undefined);
      const toolOut = await handlers.get('tool_call')({ toolName: 'edit', input: { path: 'src/app.js' } }, { cwd: dir });
      assert.equal(toolOut, undefined);
    } finally {
      await handlers.get('session_shutdown')?.();
    }
  });

  it('OpenCode direct-provider registers/reloads ctx.provider & ctx.model transforms live and respects workflowEnabled=false', async () => {
    const dir = await makeTempDir('ms-dg-oc-');
    const service = new ModelSchedulerOpencodeService({ dataDir: dir, env: { MODEL_SCHEDULER_DEPTH: '0' } });
    await service.init();
    const prov = await service.store.addProvider({
      templateId: 'custom',
      name: 'OC Relay',
      baseUrl: 'https://oc-relay.example.com/v1',
      wireApi: 'chat',
    });
    await service.store.updateProvider(prov.id, { selectedModels: ['oc-chat'] });

    const providersMap = new Map();
    const modelsMap = new Map();
    const skillsMap = new Map();
    const provTransforms = [];
    const modelTransforms = [];
    const skillTransforms = [];

    const runProvTransforms = () => {
      const editor = {
        add: (d) => providersMap.set(d.id, d),
        remove: (id) => providersMap.delete(id),
        update: (id, fn) => {
          const cur = providersMap.get(id) || { id };
          fn(cur);
          providersMap.set(id, cur);
        },
      };
      for (const fn of provTransforms) fn(editor);
    };
    const runModelTransforms = () => {
      const editor = {
        add: (m) => modelsMap.set(`${m.provider}/${m.id}`, m),
        remove: (p, id) => modelsMap.delete(`${p}/${id}`),
      };
      for (const fn of modelTransforms) fn(editor);
    };
    const runSkillTransforms = () => {
      const editor = {
        add: (s) => skillsMap.set(s.id, s),
        remove: (id) => skillsMap.delete(id),
      };
      for (const fn of skillTransforms) fn(editor);
    };

    const ctx = {
      provider: {
        async transform(fn) {
          provTransforms.push(fn);
          runProvTransforms();
          return { dispose() {} };
        },
        async reload() {
          runProvTransforms();
        },
      },
      model: {
        async transform(fn) {
          modelTransforms.push(fn);
          runModelTransforms();
          return { dispose() {} };
        },
        async reload() {
          runModelTransforms();
        },
      },
      skill: {
        async transform(fn) {
          skillTransforms.push(fn);
          runSkillTransforms();
          return { dispose() {} };
        },
        async reload() {
          runSkillTransforms();
        },
      },
    };

    const disposeDirect = await registerOpencodeDirectProvider(ctx, service);
    const disposeSkill = await registerOpencodeSkill(ctx, service);
    const hooks = createOpencodeHookController(service, { defaultCwd: dir });

    try {
      // Initial: workflowEnabled=true, directModelEnabled=false
      assert.equal(providersMap.has(DIRECT_PROVIDER_ID), false);
      assert.equal(skillsMap.has('tri-model-workflow'), true);

      // Dual-ON
      await service.dispatchRpc('app_save_routing', { routing: { directModelEnabled: true } });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(providersMap.has(DIRECT_PROVIDER_ID), true);
      assert.match(providersMap.get(DIRECT_PROVIDER_ID).options.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/u);
      assert.ok(modelsMap.has(`${DIRECT_PROVIDER_ID}/${prov.id}/oc-chat`));
      assert.equal(skillsMap.has('tri-model-workflow'), true);

      // Workflow OFF while Direct stays ON
      await service.dispatchRpc('app_save_routing', { routing: { workflowEnabled: false } });
      await service.dispatchRpc('app_manage_triggers', { action: 'set_mode', mode: 'global' });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(providersMap.has(DIRECT_PROVIDER_ID), true);
      assert.equal(skillsMap.has('tri-model-workflow'), false);
      const permEv = { action: 'edit', sessionID: 's1', resources: [join(dir, 'app.js')], effect: 'allow' };
      hooks.onPermissionEvaluate(permEv);
      assert.equal(permEv.effect, 'allow');

      // Direct OFF
      await service.dispatchRpc('app_save_routing', { routing: { directModelEnabled: false } });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(providersMap.has(DIRECT_PROVIDER_ID), false);
      assert.equal(modelsMap.size, 0);
    } finally {
      await disposeSkill();
      await disposeDirect();
      await service.shutdown();
    }
  });

  it('AGY boundary verifier strictly blocks direct-gateway and dual-switch identifiers (Redline A1)', () => {
    const samples = [
      ['dsh-workflow-enabled', 'routing.workflowEnabled = false'],
      ['dsh-routing-direct', 'config.routing.direct = []'],
      ['direct-model-enabled', 'routing.directModelEnabled = true'],
      ['direct-gateway-server', 'new DirectGatewayServer()'],
      ['direct-gateway-pkg', "import '#direct-gateway/loopback-gateway.mjs'"],
    ];
    for (const [id, sample] of samples) {
      const rule = FORBIDDEN_AGY_PATTERNS.find((r) => r.id === id);
      assert.ok(rule, `Missing AGY boundary rule ${id}`);
      assert.match(sample, rule.pattern, `Rule ${id} failed to match ${sample}`);
    }
  });

  it('DirectGatewayServer forwards/derives x-opencode-session for OpenCode Go/Zen on chat & responses and preserves failover budget across restricted PackyCode slots', async () => {
    const dir = await makeTempDir('ms-dg-oc-sess-');
    const service = new ModelSchedulerPiService({ dataDir: dir, env: { MODEL_SCHEDULER_DEPTH: '0' } });
    await service.init();

    const packy = await service.store.addProvider({ templateId: 'packycode', name: 'PackyCode' });
    await service.store.addKey(packy.id, {
      label: 'CodexKey',
      secret: 'sk-packy-codex-gw-111111111111',
      tokenGroups: ['codex'],
      groupSource: 'api',
    });

    const ocGo = await service.store.addProvider({
      templateId: 'opencode',
      name: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      wireApi: 'chat',
    });
    await service.store.updateProvider(ocGo.id, { selectedModels: ['deepseek-v4.1-flash'] });
    await service.store.addKey(ocGo.id, { label: 'GO1', secret: 'oc_sk_gw_111111111111' });

    const other = await service.store.addProvider({
      templateId: 'custom',
      name: 'Plain Relay',
      baseUrl: 'https://plain-relay.example.com/v1',
      wireApi: 'chat',
    });
    await service.store.updateProvider(other.id, { selectedModels: ['plain-m'] });
    await service.store.addKey(other.id, { label: 'P1', secret: 'sk-plain-111111111111' });

    await service.store.updateRouting({
      workflowEnabled: false,
      directModelEnabled: true,
      maxProviderSwitches: 1,
      direct: [
        { id: 'd-packy', providerId: packy.id, model: 'gpt-5.4', tokenGroup: 'codex', enabled: true },
        { id: 'd-oc', providerId: ocGo.id, model: 'deepseek-v4.1-flash', enabled: true },
      ],
    });

    const seen = [];
    const gw = new DirectGatewayServer({
      service,
      nativeCli: 'pi',
      version: '3.6.0',
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), headers: { ...(init?.headers || {}) } });
        return makeChatSseResponse('ok');
      },
    });
    const info = await gw.start();
    try {
      // 1) Restricted PackyCode slot does not consume maxProviderSwitches=1 budget; OpenCode Go gets derived stable session
      const r1 = await httpRequest({
        port: info.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'auto',
          stream: false,
          messages: [{ role: 'user', content: 'same conv first turn' }],
        }),
      });
      assert.equal(r1.status, 200, r1.text);

      // 2) Turn 2 of same conversation keeps the exact same derived x-opencode-session
      const r2 = await httpRequest({
        port: info.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'auto',
          stream: false,
          messages: [
            { role: 'user', content: 'same conv first turn' },
            { role: 'assistant', content: 'ok' },
            { role: 'user', content: 'follow up' },
          ],
        }),
      });
      assert.equal(r2.status, 200, r2.text);

      // 3) Explicit header x-opencode-session is forwarded verbatim
      const r3 = await httpRequest({
        port: info.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
          'x-opencode-session': 'ses_client_header_123',
        },
        body: JSON.stringify({
          model: `${ocGo.id}/deepseek-v4.1-flash`,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      assert.equal(r3.status, 200, r3.text);

      // 4) /v1/responses forwards prompt_cache_key as x-opencode-session
      const r4 = await httpRequest({
        port: info.port,
        path: '/v1/responses',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: `${ocGo.id}/deepseek-v4.1-flash`,
          prompt_cache_key: 'ses_codex_prompt_cache_42',
          input: 'hi responses',
          stream: false,
        }),
      });
      assert.equal(r4.status, 200, r4.text);

      // 5) Non-OpenCode provider does NOT receive x-opencode-session
      const r5 = await httpRequest({
        port: info.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.bearerToken}`,
          'Content-Type': 'application/json',
          'x-opencode-session': 'ses_should_not_leak',
        },
        body: JSON.stringify({
          model: `${other.id}/plain-m`,
          stream: false,
          messages: [{ role: 'user', content: 'hi plain' }],
        }),
      });
      assert.equal(r5.status, 200, r5.text);

      assert.equal(seen.length, 5);
      assert.match(seen[0].headers['x-opencode-session'], /^ses_[0-9a-f]{24}$/u);
      assert.equal(seen[0].headers['x-opencode-session'], seen[1].headers['x-opencode-session']);
      assert.equal(seen[2].headers['x-opencode-session'], 'ses_client_header_123');
      assert.equal(seen[3].headers['x-opencode-session'], 'ses_codex_prompt_cache_42');
      assert.equal('x-opencode-session' in seen[4].headers, false);
    } finally {
      await gw.stop();
      await service.shutdown();
    }
  });

  it('createDirectRoutingUiMixin filters restricted PackyCode providers and token groups out of direct queue pickers', () => {
    const restricted = new Set(['cc', 'codex', 'codex-sale']);
    const groupsByProv = {
      'packy-only-restricted': ['codex', 'cc'],
      'packy-mixed': ['codex', 'deepseek-officially', 'gemini'],
      'packy-empty': [],
    };
    const mixin = createDirectRoutingUiMixin(
      {
        byId: () => null,
        idAttrs: () => '',
        uiState: { data: {} },
        tr: (k) => k,
        esc: (s) => String(s),
        renderInfoTip: () => '',
        isConfigLockedByActiveRun: () => false,
        getConfiguredPackyGroupsUi: (id) => groupsByProv[id] || [],
        isPackyGroupRestrictedUi: (g) => restricted.has(String(g || '').trim().toLowerCase()),
        isPackyRestrictedGroupUi: (p) =>
          p?.templateId === 'packycode-codex' || p?.templateId === 'packycode-claude',
        isUnifiedPackyProviderUi: (p) => p?.templateId === 'packycode',
      },
      { platformId: 'dsh', builtinCli: 'dsh', allowBuiltinInDirect: true },
    );

    const providers = [
      { id: 'opencode', cli: 'opencode', kind: 'subscription', templateId: 'opencode' },
      { id: 'dsh', cli: 'dsh', kind: 'subscription', templateId: 'dsh' },
      { id: 'agy', cli: 'agy', kind: 'subscription', templateId: 'agy' },
      { id: 'packy-codex', cli: 'codex', kind: 'payg', templateId: 'packycode-codex' },
      { id: 'packy-claude', cli: 'claude', kind: 'payg', templateId: 'packycode-claude' },
      { id: 'packy-only-restricted', cli: 'auto', kind: 'payg', templateId: 'packycode' },
      { id: 'packy-mixed', cli: 'auto', kind: 'payg', templateId: 'packycode' },
      { id: 'packy-empty', cli: 'auto', kind: 'payg', templateId: 'packycode' },
    ];

    const directProviders = mixin.routing.filterAddSlotProviders('direct', providers).map((p) => p.id);
    assert.deepEqual(directProviders, ['opencode', 'dsh', 'packy-mixed', 'packy-empty']);
    assert.equal(mixin.routing.filterAddSlotProviders('plan', providers).length, providers.length);

    const allGroups = ['codex', 'codex-sale', 'cc', 'gemini', 'deepseek-officially'];
    assert.deepEqual(mixin.routing.filterSlotPackyGroups('direct', allGroups), ['gemini', 'deepseek-officially']);
    assert.deepEqual(mixin.routing.filterSlotPackyGroups('plan', allGroups), allGroups);
  });

  it('DirectGatewayServer records stage: chat execution traces with failover attempts, redacted errors, and zero token-stats double-count', async () => {
    const dataDir = await makeTempDir('ms-dg-trace-');
    const service = new ModelSchedulerOpencodeService({ dataDir });
    await service.init();

    const badSecret = 'sk-trace-secret-should-not-leak-999';
    const provBad = await service.store.addProvider({
      name: 'Fail Relay',
      baseUrl: 'https://fail.example.test/v1',
      wireApi: 'chat',
      kind: 'payg',
      enabled: true,
      defaultModel: 'm-bad',
      selectedModels: ['m-bad'],
    });
    await service.store.addKey(provBad.id, { label: 'Bad Key', secret: badSecret });

    const provGood = await service.store.addProvider({
      name: 'Good Relay',
      baseUrl: 'https://good.example.test/v1',
      wireApi: 'chat',
      kind: 'payg',
      enabled: true,
      defaultModel: 'm-good',
      selectedModels: ['m-good'],
    });
    await service.store.addKey(provGood.id, { label: 'Good Key', secret: 'sk-good-key-888' });

    await service.store.updateRouting({
      directModelEnabled: true,
      direct: [
        { id: 'd1', providerId: provBad.id, model: 'm-bad', label: 'Fail', enabled: true, runner: 'auto', effort: '' },
        { id: 'd2', providerId: provGood.id, model: 'm-good', label: 'Good', enabled: true, runner: 'auto', effort: '' },
      ],
    });

    const fetchImpl = async (url) => {
      if (String(url).includes('fail.example.test')) {
        return new Response(JSON.stringify({ error: { message: `bad auth ${badSecret}` } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      const sse = makeChatSseResponse('ok from good');
      return new Response(sse.body, {
        status: sse.status,
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_gw_r1_ok' },
      });
    };

    const gw = new DirectGatewayServer({ service, fetchImpl });
    const started = await gw.start();
    try {
      const r1 = await httpRequest({
        port: started.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { Authorization: `Bearer ${started.bearerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'auto',
          stream: true,
          messages: [{ role: 'user', content: 'sensitive-user-prompt-text' }],
        }),
      });
      assert.equal(r1.status, 200, r1.text);

      const r2 = await httpRequest({
        port: started.port,
        path: '/v1/responses',
        method: 'POST',
        headers: { Authorization: `Bearer ${started.bearerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'auto',
          stream: false,
          input: 'another-private-prompt',
        }),
      });
      assert.equal(r2.status, 200, r2.text);

      // Allow fire-and-forget recordChatRun / recordChatTokenUsage writes to flush
      await new Promise((r) => setTimeout(r, 80));

      const runs = service.store.getRuns().filter((r) => r.stage === 'chat');
      assert.equal(runs.length, 2);
      // getRuns() is newest-first: runs[1] is /v1/chat/completions (failed -> succeeded), runs[0] is /v1/responses (skipped -> succeeded)
      const first = runs[1];
      const second = runs[0];
      assert.equal(first.status, 'succeeded');
      assert.equal(first.winnerProviderId, provGood.id);
      assert.equal(first.winnerModel, 'm-good');
      assert.equal(first.usage.input_tokens, 10);
      assert.equal(first.usage.output_tokens, 5);
      assert.equal(first.attempts.length, 2);
      assert.equal(first.attempts[0].outcome, 'failed');
      assert.equal(first.attempts[0].keySlot, 1);
      assert.equal(first.attempts[0].httpStatus, 401);
      assert.equal(first.attempts[1].outcome, 'succeeded');
      assert.equal(first.attempts[1].keySlot, 1);
      assert.equal(first.attempts[1].requestId, 'req_gw_r1_ok');
      assert.equal(first.attempts[1].httpStatus, 200);
      assert.equal(first.outputChars, 'ok from good'.length);
      assert.equal(second.status, 'succeeded');
      assert.equal(second.attempts[0].outcome, 'skipped');
      assert.equal(second.attempts[1].outcome, 'succeeded');
      assert.equal(second.attempts[1].keySlot, 1);
      assert.equal(second.attempts[1].httpStatus, 200);
      assert.equal(second.attempts[1].finishReason, 'stop');
      assert.equal(typeof second.attempts[1].ttfbMs, 'number');
      assert.equal(second.attempts[1].wireApi, 'chat');
      assert.equal(second.finishReason, 'stop');
      assert.equal(typeof second.ttfbMs, 'number');
      assert.equal(JSON.stringify(runs).includes(badSecret), false, 'secret must be redacted from chat traces');
      assert.equal(JSON.stringify(runs).includes('sensitive-user-prompt-text'), false, 'raw prompt must never be stored');

      // Token stats must count each turn once (no double-counting from runs.json)
      const stats = await service.store.getTokenStats({ range: '1h', source: 'chat' });
      assert.equal(stats.summary.eventCount, 2);
      assert.equal(stats.summary.inputTokens, 20);
      assert.equal(stats.summary.outputTokens, 10);
    } finally {
      await gw.stop();
      await service.shutdown();
    }
  });

  it('R1-P1-6 & R1-P1-7: streams valid "{}" for zero-arg tool calls and preserves metadata on 429 & mid-stream terminal errors', async () => {
    const dataDir = await makeTempDir('ms-dg-r1-');
    const service = new ModelSchedulerOpencodeService({ dataDir });
    await service.init();

    const prov = await service.store.addProvider({
      name: 'Meta Relay',
      baseUrl: 'https://meta.example.test/v1',
      wireApi: 'anthropic',
      kind: 'payg',
      enabled: true,
      defaultModel: 'claude-test',
      selectedModels: ['claude-test'],
    });
    await service.store.addKey(prov.id, { label: 'K1', secret: 'sk-meta-key-11111111' });
    await service.store.updateRouting({
      directModelEnabled: true,
      direct: [{ providerId: prov.id, model: 'claude-test', enabled: true, effort: 'high' }],
    });

    let step = 0;
    const gw = new DirectGatewayServer({
      service,
      fetchImpl: async () => {
        step++;
        if (step === 1) {
          // Anthropic zero-argument tool_use block (no input_json_delta)
          const sse = [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":10}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_time","input":{}}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join('');
          return new Response(sse, {
            status: 200,
            headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req-zero-arg' },
          });
        }
        if (step === 2) {
          // Mid-stream SSE error after partial output (before 429 puts key on cooldown)
          const midErrSse = [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":12}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
            'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"mid-stream reset"}}\n\n',
          ].join('');
          return new Response(midErrSse, {
            status: 200,
            headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req-mid-999' },
          });
        }
        // Pre-header HTTP 429 with x-request-id
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'x-request-id': 'req-429-abc' },
        });
      },
    });
    const info = await gw.start();
    try {
      // 1. Zero-arg tool call streaming
      const r1 = await fetch(`${info.v1BaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${info.bearerToken}` },
        body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'time?' }] }),
      });
      const raw1 = await r1.text();
      const argsStr = raw1
        .split('\n')
        .filter((l) => l.startsWith('data: {'))
        .map((l) => JSON.parse(l.slice(6)))
        .flatMap((c) => c.choices?.[0]?.delta?.tool_calls || [])
        .map((tc) => tc.function?.arguments ?? '')
        .join('');
      assert.equal(argsStr, '{}');
      assert.deepEqual(JSON.parse(argsStr), {});

      // 2. Mid-stream SSE error metadata
      const r2 = await fetch(`${info.v1BaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${info.bearerToken}` },
        body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'stream' }] }),
      });
      await r2.text();

      // 3. HTTP 429 error metadata
      await fetch(`${info.v1BaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${info.bearerToken}` },
        body: JSON.stringify({ model: 'auto', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      });
      await new Promise((r) => setTimeout(r, 40));

      const chatRuns = service.store.getRuns().filter((r) => r.stage === 'chat');
      assert.equal(chatRuns.length, 3);
      // newest-first: [0]=429, [1]=mid-stream error, [2]=zero-arg ok
      const rateRun = chatRuns[0];
      assert.equal(rateRun.attempts[0].httpStatus, 429);
      assert.equal(rateRun.attempts[0].requestId, 'req-429-abc');
      assert.equal(rateRun.attempts[0].wireApi, 'anthropic');
      assert.equal(rateRun.attempts[0].effort, 'high');

      const midRun = chatRuns[1];
      assert.equal(typeof midRun.ttfbMs, 'number');
      assert.equal(midRun.outputChars, 'partial'.length);
      assert.equal(midRun.attempts[0].keySlot, 1);
      assert.equal(midRun.attempts[0].wireApi, 'anthropic');
      assert.equal(midRun.attempts[0].effort, 'high');
      assert.equal(midRun.attempts[0].httpStatus, 200);
      assert.equal(midRun.attempts[0].requestId, 'req-mid-999');
      assert.equal(typeof midRun.attempts[0].ttfbMs, 'number');
    } finally {
      await gw.stop();
      await service.shutdown();
    }
  });
});
