import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { matchQuotaGroup } from '../src/server/agy-quota.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels, normalizeBaseUrl } from '../src/server/catalog.mjs';
import { CLI_SPECS, planCliInstall, planCliUninstall } from '../src/server/cli-manager.mjs';
import { OpencodeModelEffortsCache } from '../src/server/opencode-quota.mjs';
import { findProviderTemplate, PROVIDER_TEMPLATES, resolveTemplateDefaultBaseUrl } from '../src/server/provider-templates.mjs';
import { runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { runCodexTask } from '../src/server/runners/codex-runner.mjs';
import { buildDshPatchYaml, mapEffortToDsh, runDshTask, sweepStaleDshTmp } from '../src/server/runners/dsh-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { resolveOpencodeModelArg, runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { OFFICIAL_BASE_URLS, parseSafeHttpUrl, SchedulerStore } from '../src/server/store.mjs';

test('dsh-runner: maps effort, isolates DSH_HOME, writes --patch overlay disabling session-title-llm, and sweeps stale dirs', async () => {
  assert.deepEqual(mapEffortToDsh('none'), { reasoningEffort: 'off', thinking: 'disabled' });
  assert.deepEqual(mapEffortToDsh('low'), { reasoningEffort: 'low', thinking: 'enabled' });
  assert.deepEqual(mapEffortToDsh('medium'), { reasoningEffort: 'low', thinking: 'enabled' });
  assert.deepEqual(mapEffortToDsh('high'), { reasoningEffort: 'high', thinking: 'enabled' });
  assert.deepEqual(mapEffortToDsh('xhigh'), { reasoningEffort: 'high', thinking: 'enabled' });
  assert.deepEqual(mapEffortToDsh('max'), { reasoningEffort: 'max', thinking: 'enabled' });
  assert.equal(mapEffortToDsh(''), null);

  const yaml = buildDshPatchYaml({
    model: 'deepseek-v4-pro',
    baseUrl: 'https://cf.api.fan/v1',
    effort: 'max',
  });
  assert.ok(yaml.includes('id: session-title-llm'));
  assert.ok(yaml.includes('disabled: true'));
  assert.ok(yaml.includes('model: "deepseek-v4-pro"'));
  assert.ok(yaml.includes('baseURL: "https://cf.api.fan"'));
  assert.ok(yaml.includes('thinking: "enabled"'));
  assert.ok(yaml.includes('reasoningEffort: "max"'));

  const work = await mkdtemp(join(tmpdir(), 'ms-dsh-compliance-'));
  try {
    const fakeDsh = join(work, 'fake-dsh.mjs');
    await writeFile(
      fakeDsh,
      `import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const pIdx = args.indexOf('--patch');
const patchPath = pIdx >= 0 ? args[pIdx + 1] : '';
const patchContent = patchPath ? readFileSync(patchPath, 'utf8') : '';
console.log(JSON.stringify({
  type: 'final',
  message: JSON.stringify({
    dshHome: process.env.DSH_HOME || '',
    baseUrlEnv: process.env.DEEPSEEK_BASE_URL || '',
    disableHooksEnv: process.env.MODEL_SCHEDULER_DISABLE_HOOKS || '',
    patchPath,
    patchContent,
  }),
}));
`,
      'utf8',
    );
    const res = await runDshTask({
      executable: fakeDsh,
      prompt: 'Plan task',
      model: 'deepseek-v4-pro',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-ds-test-12345678',
      workspacePath: work,
      dataDir: work,
      stage: 'plan',
      effort: 'none',
    });
    assert.equal(res.ok, true);
    const captured = JSON.parse(res.output);
    assert.ok(captured.dshHome.includes('.dsh-tmp'));
    assert.equal(captured.baseUrlEnv, 'https://api.deepseek.com');
    assert.equal(captured.disableHooksEnv, '1');
    assert.ok(captured.patchContent.includes('model: "deepseek-v4-pro"'));
    assert.ok(captured.patchContent.includes('thinking: "disabled"'));
    assert.ok(captured.patchContent.includes('reasoningEffort: "off"'));
    assert.equal(existsSync(captured.dshHome), false, 'ephemeral DSH_HOME must be removed after run');

    // Verify sweepStaleDshTmp cleans expired directories
    const staleDir = join(work, '.dsh-tmp', 'run-stale');
    await mkdir(staleDir, { recursive: true });
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    await utimes(staleDir, oldTime, oldTime);
    await sweepStaleDshTmp(work, 24 * 3600 * 1000);
    assert.equal(existsSync(staleDir), false);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('opencode-runner: snaps #variant to model capabilities, omits unsupported variants, and passes --agent plan in Stage 2', async () => {
  // Fallback catalog snapping (prevents `provider.no-route: Variant unavailable`)
  assert.equal(resolveOpencodeModelArg('deepseek-v4.1-flash', 'max'), 'opencode-go/deepseek-v4.1-flash#max');
  assert.equal(resolveOpencodeModelArg('deepseek-v4.1-flash', 'xhigh'), 'opencode-go/deepseek-v4.1-flash#high');
  assert.equal(resolveOpencodeModelArg('deepseek-v4.1-flash', 'medium'), 'opencode-go/deepseek-v4.1-flash#low');
  assert.equal(resolveOpencodeModelArg('deepseek-v4.1-flash', 'none'), 'opencode-go/deepseek-v4.1-flash');
  assert.equal(resolveOpencodeModelArg('grok-4.7', 'max'), 'opencode-go/grok-4.7#xhigh');
  assert.equal(resolveOpencodeModelArg('qwen3.8-max', 'high'), 'opencode-go/qwen3.8-max#medium');
  assert.equal(resolveOpencodeModelArg('qwen3.8-max', 'max'), 'opencode-go/qwen3.8-max#xhigh');
  assert.equal(resolveOpencodeModelArg('mimo-v2.6-flash', 'high'), 'opencode-go/mimo-v2.6-flash');
  assert.equal(resolveOpencodeModelArg('opencode-go/gpt-6-luna', 'none'), 'opencode-go/gpt-6-luna#none');
  // Explicit #variant is always preserved
  assert.equal(resolveOpencodeModelArg('opencode-go/deepseek-v4.1-flash#low', 'max'), 'opencode-go/deepseek-v4.1-flash#low');
  // Live capability map overrides fallback
  assert.equal(
    resolveOpencodeModelArg('opencode-go/custom-future-model', 'max', { 'custom-future-model': ['low', 'high'] }),
    'opencode-go/custom-future-model#high',
  );
  // Unknown third-party model passes through verbatim
  assert.equal(resolveOpencodeModelArg('my-provider/custom-x', 'xhigh'), 'my-provider/custom-x#xhigh');

  const work = await mkdtemp(join(tmpdir(), 'ms-oc-compliance-'));
  try {
    const fakeOc = join(work, 'fake-oc.mjs');
    await writeFile(
      fakeOc,
      `console.log(JSON.stringify({ type: 'text', part: { text: JSON.stringify(process.argv.slice(2)) } }));`,
      'utf8',
    );
    const planRes = await runOpencodeTask({
      executable: fakeOc,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      effort: 'xhigh',
      workspacePath: work,
      stage: 'plan',
    });
    assert.equal(planRes.ok, true);
    const planArgs = JSON.parse(planRes.output);
    assert.ok(planArgs.includes('--agent') && planArgs[planArgs.indexOf('--agent') + 1] === 'plan');
    assert.equal(planArgs.includes('--auto'), false);
    assert.equal(planArgs[planArgs.indexOf('--model') + 1], 'opencode-go/deepseek-v4.1-flash#high');

    const implRes = await runOpencodeTask({
      executable: fakeOc,
      prompt: 'Impl',
      model: 'mimo-v2.6-flash',
      effort: 'max',
      workspacePath: work,
      stage: 'implement',
    });
    assert.equal(implRes.ok, true);
    const implArgs = JSON.parse(implRes.output);
    assert.ok(implArgs.includes('--auto'));
    assert.equal(implArgs.includes('--agent'), false);
    assert.equal(implArgs[implArgs.indexOf('--model') + 1], 'opencode-go/mimo-v2.6-flash');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('codex-runner & claude-runner: clean flags (--ephemeral, --no-session-persistence), no deprecated Codex keys, legacy o3 effort clamping', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-cc-compliance-'));
  try {
    const fakeCodex = join(work, 'fake-codex.mjs');
    await writeFile(
      fakeCodex,
      `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const toml = readFileSync(join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ argv: process.argv.slice(2), toml }) } }));
`,
      'utf8',
    );
    const legacyO3 = await runCodexTask({
      executable: fakeCodex,
      prompt: 'plan',
      model: 'o3-mini',
      baseUrl: 'https://cf.api.fan',
      apiKey: 'sk-codex-123456',
      workspacePath: work,
      dataDir: work,
      stage: 'plan',
      effort: 'max',
    });
    assert.equal(legacyO3.ok, true);
    const o3Info = JSON.parse(legacyO3.output);
    assert.ok(o3Info.argv.includes('--ephemeral'));
    assert.equal(o3Info.toml.includes('disable_response_storage'), false);
    assert.equal(o3Info.toml.includes('model_catalog_url'), false);
    assert.ok(o3Info.toml.includes('model_reasoning_effort = "high"'));

    // Modern Codex models clamp max -> xhigh and use the plain provider name.
    const modernMax = await runCodexTask({
      executable: fakeCodex,
      prompt: 'plan',
      model: 'gpt-5.4',
      baseUrl: 'https://cf.api.fan',
      apiKey: 'sk-codex-modern-123456',
      workspacePath: work,
      dataDir: work,
      stage: 'plan',
      effort: 'max',
    });
    assert.equal(modernMax.ok, true);
    const modernInfo = JSON.parse(modernMax.output);
    assert.ok(modernInfo.toml.includes('model_reasoning_effort = "xhigh"'));
    assert.ok(modernInfo.toml.includes('name = "Model Scheduler Gateway"'));
    assert.equal(modernInfo.toml.includes('Model_Scheduler Gateway'), false);

    const fakeClaude = join(work, 'fake-claude.mjs');
    await writeFile(
      fakeClaude,
      `console.log(JSON.stringify({ is_error: false, result: JSON.stringify(process.argv.slice(2)) }));`,
      'utf8',
    );
    const claudeRes = await runClaudeTask({
      executable: fakeClaude,
      prompt: 'plan',
      model: 'claude-sonnet-5-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-123456',
      workspacePath: work,
      stage: 'plan',
      effort: 'xhigh',
    });
    assert.equal(claudeRes.ok, true);
    const claudeArgs = JSON.parse(claudeRes.output);
    assert.ok(claudeArgs.includes('--no-session-persistence'));
    assert.equal(claudeArgs[claudeArgs.indexOf('--effort') + 1], 'xhigh');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('http-runner: Anthropic adaptive thinking + provider-specific chat mappings + 400/422 thinking-param auto-retry guard', async () => {
  const seen = [];
  const okFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, body });
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'ok' } }], content: [{ type: 'text', text: 'ok' }], output_text: 'ok' }),
      { status: 200 },
    );
  };

  // 1. Anthropic xhigh -> thinking.adaptive + output_config.effort=xhigh + max_tokens>=32768
  await runHttpTask({
    baseUrl: 'https://api.anthropic.com',
    wireApi: 'anthropic',
    model: 'claude-opus-5-5',
    apiKey: 'sk-ant-123',
    prompt: 'hi',
    effort: 'xhigh',
    fetchImpl: okFetch,
  });
  assert.deepEqual(seen[0].body.thinking, { type: 'adaptive' });
  assert.deepEqual(seen[0].body.output_config, { effort: 'xhigh' });
  assert.ok(seen[0].body.max_tokens >= 32768);

  // 2. Anthropic none -> thinking.disabled, no output_config
  await runHttpTask({
    baseUrl: 'https://api.anthropic.com',
    wireApi: 'anthropic',
    model: 'claude-sonnet-5-5',
    apiKey: 'sk-ant-123',
    prompt: 'hi',
    effort: 'none',
    fetchImpl: okFetch,
  });
  assert.deepEqual(seen[1].body.thinking, { type: 'disabled' });
  assert.equal(seen[1].body.output_config, undefined);

  // 3. Xiaomi MiMo -> thinking.enabled / disabled (not reasoning_effort)
  await runHttpTask({
    baseUrl: 'https://api.xiaomimimo.com/v1',
    wireApi: 'chat',
    model: 'mimo-v2.6-pro',
    apiKey: 'sk-mimo-123',
    prompt: 'hi',
    effort: 'high',
    fetchImpl: okFetch,
  });
  assert.deepEqual(seen[2].body.thinking, { type: 'enabled' });
  assert.equal(seen[2].body.reasoning_effort, undefined);

  // 4. MiniMax -> reasoning_effort=max + reasoning_split=true
  await runHttpTask({
    baseUrl: 'https://api.minimax.io/v1',
    wireApi: 'chat',
    model: 'MiniMax-M4',
    apiKey: 'sk-mm-123',
    prompt: 'hi',
    effort: 'max',
    fetchImpl: okFetch,
  });
  assert.equal(seen[3].body.reasoning_effort, 'max');
  assert.equal(seen[3].body.reasoning_split, true);

  // 5. Zhipu / Kimi -> max preserved, none omitted
  await runHttpTask({
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    wireApi: 'chat',
    model: 'glm-5.4',
    apiKey: 'sk-zhipu-123',
    prompt: 'hi',
    effort: 'max',
    fetchImpl: okFetch,
  });
  assert.equal(seen[4].body.reasoning_effort, 'max');
  assert.deepEqual(seen[4].body.thinking, { type: 'enabled' });
  await runHttpTask({
    baseUrl: 'https://api.kimi.com/coding/v1',
    wireApi: 'chat',
    model: 'kimi-k3.1-pro',
    apiKey: 'sk-kimi-123',
    prompt: 'hi',
    effort: 'none',
    fetchImpl: okFetch,
  });
  assert.equal(seen[5].body.reasoning_effort, undefined);
  assert.equal(seen[5].body.thinking, undefined);

  // 6. 400/422 thinking-param rejection auto-retries once cleanly without thinking params (e.g. Mistral 3051 / xAI non-reasoning)
  const retryBodies = [];
  const strictRes = await runHttpTask({
    baseUrl: 'https://api.mistral.ai/v1',
    wireApi: 'chat',
    model: 'mistral-small-latest',
    apiKey: 'sk-mistral-123',
    prompt: 'hi',
    effort: 'high',
    fetchImpl: async (_url, init) => {
      const b = JSON.parse(init.body);
      retryBodies.push(b);
      if (b.reasoning_effort) {
        return new Response(JSON.stringify({ code: '3051', message: 'Invalid parameter reasoning_effort for this model' }), { status: 422 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'recovered ok' } }] }), { status: 200 });
    },
  });
  assert.equal(strictRes.ok, true);
  assert.equal(strictRes.output, 'recovered ok');
  assert.equal(retryBodies.length, 2);
  assert.equal(retryBodies[0].reasoning_effort, 'high');
  assert.equal(retryBodies[1].reasoning_effort, undefined);

  // 7. Unrelated 400 (context_length_exceeded) must NOT trigger thinking retry
  let ctxCalls = 0;
  const ctxRes = await runHttpTask({
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'chat',
    model: 'gpt-5.4',
    apiKey: 'sk-oa-123',
    prompt: 'hi',
    effort: 'high',
    fetchImpl: async () => {
      ctxCalls++;
      return new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too long' } }), { status: 400 });
    },
  });
  assert.equal(ctxRes.ok, false);
  assert.equal(ctxCalls, 1);
});

test('http-runner chat thinking params: Zhipu/Kimi/Qwen relay matching, OpenRouter immunity, Gemini OpenAI-compat, and enable_thinking retry stripping', async () => {
  const captured = [];
  const okFetch = async (_url, init) => {
    captured.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  };
  const send = (baseUrl, model, effort, fetchImpl = okFetch) =>
    runHttpTask({
      baseUrl,
      wireApi: 'chat',
      model,
      apiKey: 'sk-chat-test-12345678',
      prompt: 'hi',
      effort,
      fetchImpl,
    });

  // Zhipu: host or non-OpenRouter glm-* model -> thinking.enabled + mapped reasoning_effort; none omitted.
  await send('https://relay.example.com/v1', 'glm-5', 'medium');
  assert.deepEqual(captured.at(-1).thinking, { type: 'enabled' });
  assert.equal(captured.at(-1).reasoning_effort, 'low');
  await send('https://api.z.ai/api/paas/v4', 'custom-model', 'xhigh');
  assert.deepEqual(captured.at(-1).thinking, { type: 'enabled' });
  assert.equal(captured.at(-1).reasoning_effort, 'high');
  await send('https://relay.example.com/v1', 'glm-5', 'none');
  assert.equal(captured.at(-1).thinking, undefined);
  assert.equal(captured.at(-1).reasoning_effort, undefined);

  // Kimi: host or non-OpenRouter kimi-* model -> reasoning_effort only.
  await send('https://relay.example.com/v1', 'kimi-k2', 'medium');
  assert.equal(captured.at(-1).reasoning_effort, 'low');
  assert.equal(captured.at(-1).thinking, undefined);
  await send('https://relay.example.com/v1', 'kimi-k2', 'xhigh');
  assert.equal(captured.at(-1).reasoning_effort, 'high');

  // Qwen: host or non-OpenRouter qwen* model -> enable_thinking toggle; none omits reasoning_effort.
  await send('https://relay.example.com/v1', 'qwen3-max', 'max');
  assert.equal(captured.at(-1).enable_thinking, true);
  assert.equal(captured.at(-1).reasoning_effort, 'xhigh');
  await send('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'custom-model', 'none');
  assert.equal(captured.at(-1).enable_thinking, false);
  assert.equal(captured.at(-1).reasoning_effort, undefined);
  assert.equal(captured.at(-1).thinking, undefined);

  // Gemini OpenAI-compat: max -> xhigh, no enable_thinking.
  await send('https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-pro', 'max');
  assert.equal(captured.at(-1).reasoning_effort, 'xhigh');
  assert.equal(captured.at(-1).enable_thinking, undefined);

  // OpenRouter pass-through immunity for glm/kimi/qwen model names.
  for (const model of ['glm-5', 'kimi-k2', 'qwen3-max']) {
    await send('https://openrouter.ai/api/v1', model, 'max');
    const body = captured.at(-1);
    assert.equal(body.reasoning_effort, 'max', `OpenRouter ${model}`);
    assert.equal(body.thinking, undefined, `OpenRouter ${model} thinking`);
    assert.equal(body.enable_thinking, undefined, `OpenRouter ${model} enable_thinking`);
  }

  // enable_thinking 400 rejection retries once with enable_thinking and reasoning_effort stripped.
  const retryBodies = [];
  const retryRes = await runHttpTask({
    baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
    wireApi: 'chat',
    model: 'qwen3.8-max',
    apiKey: 'sk-qwen-retry-12345678',
    prompt: 'hi',
    effort: 'high',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      retryBodies.push(body);
      if (body.enable_thinking !== undefined) {
        return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: enable_thinking' } }), {
          status: 400,
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'recovered qwen' } }] }), { status: 200 });
    },
  });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.output, 'recovered qwen');
  assert.equal(retryBodies.length, 2);
  assert.equal(retryBodies[0].enable_thinking, true);
  assert.equal(retryBodies[0].reasoning_effort, 'high');
  assert.equal(retryBodies[1].enable_thinking, undefined);
  assert.equal(retryBodies[1].reasoning_effort, undefined);
});

test('third-party APIs: Kimi Coding usages & template, OpenCode URL migration & #variant pricing/efforts, OpenRouter credits, Anthropic limit=100, agy Helium/Orchestrator, dsh npm', async () => {
  // 1. Updated official default Base URLs & legacy migration
  assert.equal(findProviderTemplate('kimi-coding')?.defaultBaseUrl, 'https://api.kimi.com/coding/v1');
  assert.equal(findProviderTemplate('opencode')?.defaultBaseUrl, 'https://opencode.ai/inference/go/openai/v1');
  assert.equal(OFFICIAL_BASE_URLS.opencode, 'https://opencode.ai/inference/go/openai/v1');

  const dir = await mkdtemp(join(tmpdir(), 'ms-thirdparty-store-'));
  try {
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({
        schemaVersion: 2,
        providers: {
          opencode: {
            id: 'opencode',
            name: 'OpenCode Go',
            templateId: 'opencode',
            kind: 'subscription',
            cli: 'opencode',
            defaultBaseUrl: 'https://opencode.ai/zen/go/v1',
            baseUrl: '',
            enabled: true,
          },
        },
      }),
      'utf8',
    );
    const store = new SchedulerStore(dir);
    await store.init();
    assert.equal(store.config.providers.opencode.defaultBaseUrl, 'https://opencode.ai/inference/go/openai/v1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 2. Kimi Coding /usages balance query
  let kimiUrl = '';
  const kimiBal = await queryKeyBalance({
    providerId: 'kimi-coding',
    templateId: 'kimi-coding',
    baseUrl: 'https://api.kimi.com/coding/v1',
    apiKey: 'sk-kimi-123',
    fetchImpl: async (url) => {
      kimiUrl = url;
      return new Response(
        JSON.stringify({ usage: { limit: '100', used: '15', remaining: '85', resetTime: '2026-12-28T00:00:00Z' } }),
        { status: 200 },
      );
    },
  });
  assert.equal(kimiUrl, 'https://api.kimi.com/coding/v1/usages');
  assert.equal(kimiBal.ok, true);
  assert.equal(kimiBal.currency, '%');
  assert.equal(kimiBal.remaining, 85);
  assert.equal(kimiBal.remainingPercent, 85);

  // 3. OpenRouter unlimited per-key cap falls through to /credits (and keeps /auth/key if /credits 403)
  const orWallet = await queryKeyBalance({
    providerId: 'openrouter',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-admin',
    fetchImpl: async (url) => {
      if (url.endsWith('/auth/key')) {
        return new Response(JSON.stringify({ data: { limit: null, usage: 2.5, limit_remaining: null } }), { status: 200 });
      }
      if (url.endsWith('/credits')) {
        return new Response(JSON.stringify({ data: { total_credits: 50, total_usage: 12.5 } }), { status: 200 });
      }
      return new Response('404', { status: 404 });
    },
  });
  assert.equal(orWallet.ok, true);
  assert.equal(orWallet.unlimited, false);
  assert.equal(orWallet.remaining, 37.5);
  assert.equal(orWallet.total, 50);

  const orScoped = await queryKeyBalance({
    providerId: 'openrouter',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-scoped',
    fetchImpl: async (url) => {
      if (url.endsWith('/auth/key')) {
        return new Response(JSON.stringify({ data: { limit: null, usage: 2.5, limit_remaining: null } }), { status: 200 });
      }
      return new Response('Forbidden', { status: 403 });
    },
  });
  assert.equal(orScoped.ok, true);
  assert.equal(orScoped.unlimited, true);
  assert.equal(orScoped.used, 2.5);

  // 4. Anthropic official GET /v1/models?limit=100 vs custom relay /v1/models
  const fetchedUrls = [];
  const modelMock = async (url) => {
    fetchedUrls.push(url);
    return new Response(JSON.stringify({ data: [{ id: 'claude-opus-5-5' }] }), { status: 200 });
  };
  await fetchHttpModels({ baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant', wireApi: 'anthropic', fetchImpl: modelMock });
  await fetchHttpModels({ baseUrl: 'https://relay.example.com', apiKey: 'sk-rel', wireApi: 'anthropic', fetchImpl: modelMock });
  assert.equal(fetchedUrls[0], 'https://api.anthropic.com/v1/models?limit=100');
  assert.equal(fetchedUrls[1], 'https://relay.example.com/v1/models');

  // 5. OpencodeModelEffortsCache extracts OpenCode reasoning effort capabilities cleanly
  const effortsCache = new OpencodeModelEffortsCache({
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'deepseek-v4.1-flash',
              type: 'chat',
              capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
            },
            {
              id: 'mimo-v2.6-flash',
              type: 'chat',
              capabilities: { reasoning: { supported: false } },
            },
          ],
        }),
        { status: 200 },
      ),
  });
  await effortsCache.refresh({ forceRefresh: true });
  assert.deepEqual(effortsCache.getModelEfforts(), {
    'deepseek-v4.1-flash': ['low', 'high', 'max'],
    'mimo-v2.6-flash': null,
  });

  // 6. agy-quota matches Helium and Orchestrator to Gemini Models
  const agyGroups = [
    { group: 'Claude and GPT Models', minRemainingPercent: 100 },
    { group: 'Gemini Models', minRemainingPercent: 80 },
  ];
  assert.equal(matchQuotaGroup(agyGroups, 'Helium')?.group, 'Gemini Models');
  assert.equal(matchQuotaGroup(agyGroups, 'Orchestrator (Neon)')?.group, 'Gemini Models');

  // 7. cli-manager dsh npm spec works on Linux/Windows while preserving native uninstall protection
  assert.equal(CLI_SPECS.dsh.npmPackage, '@deepseek-ai/dsh');
  const tmpCli = await mkdtemp(join(tmpdir(), 'ms-dsh-npm-'));
  try {
    const nodeBin = join(tmpCli, 'node', 'bin');
    const npmBin = join(tmpCli, 'node', 'lib', 'node_modules', 'npm', 'bin');
    await mkdir(nodeBin, { recursive: true });
    await mkdir(npmBin, { recursive: true });
    const fakeNode = join(nodeBin, 'node');
    await writeFile(fakeNode, '', 'utf8');
    await writeFile(join(npmBin, 'npm-cli.js'), '', 'utf8');
    const linuxDshInstall = planCliInstall('dsh', { platform: 'linux', env: { PATH: nodeBin }, home: tmpCli, execPath: fakeNode });
    assert.equal(linuxDshInstall.mode, 'npm');
    assert.ok(linuxDshInstall.installArgs.includes('@deepseek-ai/dsh@latest'));
    const nativeDshUninstall = planCliUninstall('dsh', { displayPath: '/usr/local/bin/dsh', source: 'native' }, { platform: 'linux', env: { PATH: nodeBin }, home: tmpCli, execPath: fakeNode });
    assert.equal(nativeDshUninstall.mode, 'manual');
  } finally {
    await rm(tmpCli, { recursive: true, force: true });
  }
});

test('CN/Global & Coding/Token Plan templates: unique valid presets, wireApi auto-endpoint sync, Qianfan URL normalization, MiniMax Token Plan & Kimi Global balance, subagent model env', async () => {
  // 1. All templates have unique IDs, unique <=40-char names, and safe URLs
  assert.ok(PROVIDER_TEMPLATES.length >= 34);
  const seenIds = new Set();
  const seenNames = new Set();
  for (const tpl of PROVIDER_TEMPLATES) {
    assert.ok(!seenIds.has(tpl.id), `Duplicate template id: ${tpl.id}`);
    seenIds.add(tpl.id);
    const lowerName = tpl.name.trim().toLowerCase();
    assert.ok(!seenNames.has(lowerName), `Duplicate template name: ${tpl.name}`);
    seenNames.add(lowerName);
    assert.ok(tpl.name.length <= 40, `Template name too long (>40): ${tpl.name}`);
    assert.ok(parseSafeHttpUrl(tpl.defaultBaseUrl), `Unsafe defaultBaseUrl on ${tpl.id}`);
    if (tpl.wireBaseUrls) {
      for (const url of Object.values(tpl.wireBaseUrls)) {
        assert.ok(parseSafeHttpUrl(url), `Unsafe wireBaseUrls entry on ${tpl.id}: ${url}`);
      }
    }
  }

  // 2. Verify key CN vs Global + API vs Coding/Token Plan official endpoints
  assert.equal(findProviderTemplate('kimi-coding')?.defaultBaseUrl, 'https://api.kimi.com/coding/v1');
  assert.equal(findProviderTemplate('kimi-coding-global')?.defaultBaseUrl, 'https://api.kimi.ai/coding/v1');
  assert.equal(findProviderTemplate('moonshot-cn')?.defaultBaseUrl, 'https://api.moonshot.cn/v1');
  assert.equal(findProviderTemplate('moonshot')?.defaultBaseUrl, 'https://api.moonshot.ai/v1');
  assert.equal(findProviderTemplate('zhipu')?.name, 'Zhipu AI (CN)');
  assert.equal(findProviderTemplate('zhipu')?.defaultBaseUrl, 'https://open.bigmodel.cn/api/paas/v4');
  assert.equal(findProviderTemplate('zhipu-global')?.name, 'Z.AI (Global)');
  assert.equal(findProviderTemplate('zhipu-global')?.defaultBaseUrl, 'https://api.z.ai/api/paas/v4');
  assert.equal(findProviderTemplate('zhipu-coding')?.name, 'Zhipu AI Coding Plan (CN)');
  assert.equal(findProviderTemplate('zhipu-coding')?.defaultBaseUrl, 'https://open.bigmodel.cn/api/coding/paas/v4');
  assert.equal(findProviderTemplate('zhipu-coding-global')?.name, 'Z.AI Coding Plan (Global)');
  assert.equal(findProviderTemplate('zhipu-coding-global')?.defaultBaseUrl, 'https://api.z.ai/api/coding/paas/v4');
  assert.equal(findProviderTemplate('minimax')?.defaultBaseUrl, 'https://api.minimaxi.com/v1');
  assert.equal(findProviderTemplate('minimax-global')?.defaultBaseUrl, 'https://api.minimax.io/v1');
  assert.equal(findProviderTemplate('minimax-token-plan')?.defaultBaseUrl, 'https://api.minimaxi.com/anthropic');
  assert.equal(findProviderTemplate('minimax-token-plan-global')?.defaultBaseUrl, 'https://api.minimax.io/anthropic');
  assert.equal(findProviderTemplate('qwen-coding')?.defaultBaseUrl, 'https://coding.dashscope.aliyuncs.com/v1');
  assert.equal(findProviderTemplate('qwen-coding-global')?.defaultBaseUrl, 'https://coding-intl.dashscope.aliyuncs.com/v1');
  assert.equal(findProviderTemplate('xiaomi-token-plan')?.defaultBaseUrl, 'https://token-plan-cn.xiaomimimo.com/v1');
  assert.equal(findProviderTemplate('xiaomi-token-plan-global')?.defaultBaseUrl, 'https://token-plan-sgp.xiaomimimo.com/v1');
  assert.equal(findProviderTemplate('qianfan-token-plan')?.defaultBaseUrl, 'https://qianfan.baidubce.com/v2/tokenplan/personal');

  // 3. normalizeBaseUrl preserves Qianfan Token Plan & Zhipu Coding /paas/v4 paths without appending /v1
  assert.equal(
    normalizeBaseUrl('https://qianfan.baidubce.com/v2/tokenplan/personal', 'chat'),
    'https://qianfan.baidubce.com/v2/tokenplan/personal',
  );
  assert.equal(
    normalizeBaseUrl('https://open.bigmodel.cn/api/coding/paas/v4', 'chat'),
    'https://open.bigmodel.cn/api/coding/paas/v4',
  );
  assert.equal(
    resolveTemplateDefaultBaseUrl(findProviderTemplate('qwen-coding'), 'anthropic'),
    'https://coding.dashscope.aliyuncs.com/apps/anthropic',
  );

  // 4. Store addProvider & updateProvider automatically sync defaultBaseUrl when toggling wireApi between chat & anthropic
  const dir = await mkdtemp(join(tmpdir(), 'ms-wire-sync-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const zc = await store.addProvider({ templateId: 'zhipu-coding', wireApi: 'anthropic' });
    assert.equal(zc.defaultBaseUrl, 'https://open.bigmodel.cn/api/anthropic');
    const zcChat = await store.updateProvider(zc.id, { wireApi: 'chat' });
    assert.equal(zcChat.defaultBaseUrl, 'https://open.bigmodel.cn/api/coding/paas/v4');

    const mmTp = await store.addProvider({ templateId: 'minimax-token-plan-global' });
    assert.equal(mmTp.wireApi, 'anthropic');
    assert.equal(mmTp.defaultBaseUrl, 'https://api.minimax.io/anthropic');
    const mmChat = await store.updateProvider(mmTp.id, { wireApi: 'chat' });
    assert.equal(mmChat.defaultBaseUrl, 'https://api.minimax.io/v1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 5. MiniMax Token Plan /v1/token_plan/remains & Kimi Coding Global /usages & official big-vendor fast unsupported
  let mmUrl = '';
  const mmRem = await queryKeyBalance({
    providerId: 'minimax-token-plan',
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com/anthropic',
    apiKey: 'sk-cp-test-1234',
    fetchImpl: async (url) => {
      mmUrl = url;
      return new Response(
        JSON.stringify({
          base_resp: { status_code: 0, status_msg: 'success' },
          model_remains: [
            { model_name: 'general', current_interval_used_percent: '20%', current_interval_status: 1 },
          ],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(mmUrl, 'https://api.minimaxi.com/v1/token_plan/remains');
  assert.equal(mmRem.ok, true);
  assert.equal(mmRem.currency, '%');
  assert.equal(mmRem.remaining, 80);
  assert.equal(mmRem.remainingPercent, 80);

  let kimiGlobalUrl = '';
  const kimiGlobal = await queryKeyBalance({
    providerId: 'kimi-coding-global',
    templateId: 'kimi-coding-global',
    baseUrl: 'https://api.kimi.ai/coding',
    apiKey: 'sk-kimi-global',
    fetchImpl: async (url) => {
      kimiGlobalUrl = url;
      return new Response(JSON.stringify({ usage: { limit: '100', used: '30', remaining: '70' } }), { status: 200 });
    },
  });
  assert.equal(kimiGlobalUrl, 'https://api.kimi.ai/coding/v1/usages');
  assert.equal(kimiGlobal.ok, true);
  assert.equal(kimiGlobal.remainingPercent, 70);

  let unexpectedCalls = 0;
  const zaiUnsupported = await queryKeyBalance({
    providerId: 'zhipu-coding-global',
    templateId: 'zhipu-coding-global',
    baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    apiKey: 'zhipu-key',
    fetchImpl: async () => {
      unexpectedCalls++;
      return new Response('404', { status: 404 });
    },
  });
  assert.equal(zaiUnsupported.ok, false);
  assert.equal(zaiUnsupported.errorCode, 'unsupported');
  assert.equal(unexpectedCalls, 0);

  // 6. http-runner widens host detection to Token Plan / Coding Plan subdomains
  const seenBodies = [];
  const capFetch = async (_u, init) => {
    seenBodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  };
  await runHttpTask({
    baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
    wireApi: 'chat',
    model: 'mimo-v2.6-pro',
    apiKey: 'tp-mimo-123',
    prompt: 'hi',
    effort: 'high',
    fetchImpl: capFetch,
  });
  assert.deepEqual(seenBodies[0].thinking, { type: 'enabled' });
  assert.equal(seenBodies[0].reasoning_effort, undefined);

  await runHttpTask({
    baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1',
    wireApi: 'chat',
    model: 'qwen3.8-max',
    apiKey: 'sk-sp-qwen-123',
    prompt: 'hi',
    effort: 'max',
    fetchImpl: capFetch,
  });
  assert.equal(seenBodies[1].reasoning_effort, 'xhigh');
  assert.equal(seenBodies[1].enable_thinking, true);

  // 7. claude-runner pins CLAUDE_CODE_SUBAGENT_MODEL for non-Claude Coding Plan models
  const claudeTmp = await mkdtemp(join(tmpdir(), 'ms-claude-subagent-'));
  try {
    const fakeClaude = join(claudeTmp, 'fake-claude.mjs');
    await writeFile(
      fakeClaude,
      `console.log(JSON.stringify({ is_error: false, result: process.env.CLAUDE_CODE_SUBAGENT_MODEL || '' }));`,
      'utf8',
    );
    const cr = await runClaudeTask({
      executable: fakeClaude,
      prompt: 'hi',
      model: 'qwen3.8-max',
      baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
      apiKey: 'sk-sp-1234',
      workspacePath: claudeTmp,
      stage: 'plan',
    });
    assert.equal(cr.ok, true);
    assert.equal(cr.output, 'qwen3.8-max');
  } finally {
    await rm(claudeTmp, { recursive: true, force: true });
  }
});

test('Batch 2 dsh-runner: buildDshPatchYaml emits maxTokens: 65536 for non-deepseek models or non-official hosts', () => {
  const officialDs = buildDshPatchYaml({
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1',
  });
  assert.equal(officialDs.includes('maxTokens:'), false);

  const glmOnOfficial = buildDshPatchYaml({
    model: 'glm-5.3',
    baseUrl: 'https://api.deepseek.com/v1',
  });
  assert.ok(glmOnOfficial.includes('maxTokens: 65536'));

  const dsOnRelay = buildDshPatchYaml({
    model: 'deepseek-v4-pro',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  });
  assert.ok(dsOnRelay.includes('maxTokens: 65536'));
});

test('Round 5 provider-templates fixes: minimax-token-plan responses mapping, deep-freeze, and case-insensitive lookup', async () => {
  const { PROVIDER_TEMPLATES, resolveTemplateDefaultBaseUrl } = await import('../src/server/provider-templates.mjs');
  assert.equal(resolveTemplateDefaultBaseUrl(findProviderTemplate('minimax-token-plan'), 'responses'), 'https://api.minimaxi.com/v1');
  assert.equal(resolveTemplateDefaultBaseUrl(findProviderTemplate('minimax-token-plan-global'), 'responses'), 'https://api.minimax.io/v1');
  assert.equal(Object.isFrozen(PROVIDER_TEMPLATES[0]), true);
  assert.equal(Object.isFrozen(PROVIDER_TEMPLATES[0].keywords), true);
  assert.equal(findProviderTemplate('DeepSeek')?.id, 'deepseek');
});

test('Round 7 http-runner compliance: fail-closed SSRF/empty Gemini modelId, Input should be & Budget 0 retries, thinking filter, refusal HTTP_200_TERMINAL, and >8MiB CLIENT_ERROR', async () => {
  const { classifyFailure, FAILURE_KINDS } = await import('../src/server/failures.mjs');
  let called = false;
  const badUrlRes = await runHttpTask({
    baseUrl: 'http://169.254.169.254/latest/meta-data',
    wireApi: 'chat',
    model: 'gpt-5',
    apiKey: 'sk-r7-123456',
    prompt: 'hi',
    fetchImpl: async () => {
      called = true;
      return new Response('{}', { status: 200 });
    },
  });
  const emptyGemRes = await runHttpTask({
    baseUrl: 'https://generativelanguage.googleapis.com',
    wireApi: 'gemini',
    model: 'models/',
    apiKey: 'AIzaTestKey123456789012345678901234',
    prompt: 'hi',
    fetchImpl: async () => {
      called = true;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(called, false);
  assert.equal(badUrlRes.status, 400);
  assert.equal(emptyGemRes.status, 400);

  let antCalls = 0;
  const antRes = await runHttpTask({
    baseUrl: 'https://api.anthropic.com',
    wireApi: 'anthropic',
    model: 'claude-sonnet-4-6',
    apiKey: 'sk-ant-r7',
    effort: 'max',
    prompt: 'hi',
    fetchImpl: async () => {
      antCalls++;
      if (antCalls === 1) {
        return new Response(
          JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: "output_config.effort: Input should be 'low', 'medium' or 'high'" } }),
          { status: 400 },
        );
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }), { status: 200 });
    },
  });
  assert.equal(antCalls, 2);
  assert.equal(antRes.ok, true);

  let gemCalls = 0;
  const gemRes = await runHttpTask({
    baseUrl: 'https://generativelanguage.googleapis.com',
    wireApi: 'gemini',
    model: 'gemini-2.5-pro',
    apiKey: 'AIzaTestKey123456789012345678901234',
    effort: 'none',
    prompt: 'hi',
    fetchImpl: async () => {
      gemCalls++;
      if (gemCalls === 1) {
        return new Response(
          JSON.stringify({ error: { code: 400, message: 'Budget 0 is invalid. This model only works in thinking mode.' } }),
          { status: 400 },
        );
      }
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }), { status: 200 });
    },
  });
  assert.equal(gemCalls, 2);
  assert.equal(gemRes.ok, true);

  const chatThink = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'chat',
    model: 'm1',
    apiKey: 'sk-r7',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: [{ type: 'thinking', text: 'INTERNAL' }, { type: 'text', text: 'PLAN' }] } }] }),
        { status: 200 },
      ),
  });
  assert.equal(chatThink.output, 'PLAN');

  const respRefusal = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'responses',
    model: 'm1',
    apiKey: 'sk-r7',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', text: 'Refused' }] }] }),
        { status: 200 },
      ),
  });
  assert.equal(respRefusal.ok, false);
  assert.equal(respRefusal.code, 'HTTP_200_TERMINAL');

  const bigRes = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'chat',
    model: 'm1',
    apiKey: 'sk-r7',
    prompt: 'hi',
    fetchImpl: async () => new Response('x'.repeat(8 * 1024 * 1024 + 1024), { status: 200 }),
  });
  assert.equal(classifyFailure(bigRes).kind, FAILURE_KINDS.CLIENT_ERROR);
});
