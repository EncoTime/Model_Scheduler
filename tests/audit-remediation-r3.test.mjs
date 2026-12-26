import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ProviderBalanceCache, queryKeyBalance } from '../src/server/balance.mjs';
import { parseAgyModelsOutput } from '../src/server/catalog.mjs';
import { captureGitBaseline, computeGitChangesSinceBaseline } from '../src/server/git-handoff.mjs';
import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { ModelRouter } from '../src/server/router.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { checkGithubRelease, PluginUpdater } from '../src/server/updater.mjs';
import { readUiAppSource } from './helpers/ui-source.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hookScript = join(rootDir, 'plugin', 'scripts', 'trigger-hook.mjs');

function runHook(env = {}, stdinPayload = {}) {
  const out = execFileSync(process.execPath, [hookScript], {
    input: JSON.stringify(stdinPayload),
    env: {
      ...process.env,
      MODEL_SCHEDULER_DEPTH: '0',
      MODEL_SCHEDULER_DISABLE_HOOKS: '',
      MODEL_SCHEDULER_NO_SKILL_SYNC: '1',
      ...env,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  return JSON.parse(out.trim() || '{}');
}

function streamChunks(chunks, secrets = []) {
  const r = createDeltaRedactor(secrets);
  let out = '';
  for (const ch of chunks) out += r.write(ch);
  return out + r.flush();
}

function streamOneByte(text, secrets = []) {
  const r = createDeltaRedactor(secrets);
  let out = '';
  for (const ch of text) out += r.write(ch);
  return out + r.flush();
}

test('R3 P0-1..P0-5 & P2-3..P2-4: streaming redactor closes pre-sep, url_authority, quoted auth, env colon, >64sp, and empty-quote cases', () => {
  // P0-1: >512 spaces before separator (multi-chunk & 1-byte)
  for (const out of [
    streamChunks(['api_key' + ' '.repeat(600), ':SECRET_TOKEN_12345678']),
    streamOneByte('api_key' + ' '.repeat(600) + ':SECRET_TOKEN_12345678'),
  ]) {
    assert.ok(!out.includes('SECRET_TOKEN_12345678'), `P0-1 api_key leaked: ${out.slice(-80)}`);
    assert.ok(out.includes(':[redacted]'), `P0-1 expected :[redacted], got: ${out.slice(-80)}`);
  }

  for (const out of [
    streamChunks(['OPENAI_API_KEY' + ' '.repeat(600), '= SECRET_ENV_12345678']),
    streamOneByte('OPENAI_API_KEY' + ' '.repeat(600) + '= SECRET_ENV_12345678'),
  ]) {
    assert.ok(!out.includes('SECRET_ENV_12345678'), `P0-1 env leaked: ${out.slice(-80)}`);
    assert.ok(out.includes('= [redacted]'), `P0-1 expected = [redacted], got: ${out.slice(-80)}`);
  }

  const prose = streamChunks(['api_key' + ' '.repeat(600), 'is not configured']);
  assert.ok(prose.includes('is not configured'), `P0-1 corrupted non-secret prose: ${prose.slice(-60)}`);
  assert.ok(!prose.includes('[redacted]'), `P0-1 falsely redacted prose: ${prose.slice(-60)}`);

  // P0-2: url_authority_pre_colon must still hold back split tokens & known variants
  for (const out of [
    streamChunks(['https://' + 'a'.repeat(600), '.sk-1234', '56789012.example.com/path']),
    streamOneByte('https://' + 'a'.repeat(600) + '.sk-123456789012.example.com/path'),
  ]) {
    assert.ok(!out.includes('56789012'), `P0-2 split sk- leaked in long URL: ${out.slice(-80)}`);
    assert.ok(out.includes('sk-[redacted]'), `P0-2 expected sk-[redacted], got: ${out.slice(-80)}`);
  }
  for (const out of [
    streamChunks(['https://' + 'a'.repeat(600), '.MY_SUPER_', 'SECRET_KEY_99.example.com/path'], ['MY_SUPER_SECRET_KEY_99']),
    streamOneByte('https://' + 'a'.repeat(600) + '.MY_SUPER_SECRET_KEY_99.example.com/path', ['MY_SUPER_SECRET_KEY_99']),
  ]) {
    assert.ok(!out.includes('MY_SUPER_SECRET_KEY_99'), `P0-2 known variant leaked in long URL`);
    assert.ok(!out.includes('SECRET_KEY_99'), `P0-2 known variant tail leaked in long URL`);
  }

  // P0-3: windowStart > 0 quoted Basic/Token Authorization
  for (const scheme of ['Basic', 'Token']) {
    const out = streamChunks(['Authorization:' + ' '.repeat(1100) + `"${scheme} abcd`, 'efgh12345678"']);
    assert.ok(!out.includes('efgh12345678'), `P0-3 quoted ${scheme} leaked: ${out.slice(-80)}`);
    assert.ok(out.includes('[redacted]'), `P0-3 quoted ${scheme} missing [redacted]`);
  }

  // P0-4: windowStart > 0 env secret using `:` delimiter with special char `!`
  const envColon1 = streamChunks(['OPENAI_API_KEY:' + 'a!'.repeat(600), 'SECRET_ENV_TAIL_9999']);
  assert.ok(!envColon1.includes('SECRET_ENV_TAIL_9999'), `P0-4 env colon leaked (1): ${envColon1.slice(-80)}`);
  const envColon2 = streamChunks(['OPENAI_API_KEY:abc!' + 'a'.repeat(1100), 'SECRET_ENV_TAIL_9999']);
  assert.ok(!envColon2.includes('SECRET_ENV_TAIL_9999'), `P0-4 env colon leaked (2): ${envColon2.slice(-80)}`);

  // P0-5: windowStart > 0 with >64 spaces before `:`/`=`
  const wide1 = streamChunks(['api_key' + ' '.repeat(70) + '=' + 'a'.repeat(1100), 'SECRET_TAIL_9999']);
  assert.ok(!wide1.includes('SECRET_TAIL_9999'), `P0-5 >64sp api_key leaked: ${wide1.slice(-80)}`);
  const wide2 = streamChunks(['Authorization' + ' '.repeat(70) + ':' + ' '.repeat(1100) + 'abcd', 'efgh12345678']);
  assert.ok(!wide2.includes('efgh12345678'), `P0-5 >64sp Authorization leaked: ${wide2.slice(-80)}`);

  // P2-3: MyBearer left boundary prevents false positive
  const myBearer = streamChunks(['MyBearer ' + 'a'.repeat(1100), 'hello_world_123456']);
  assert.ok(!myBearer.includes('[redacted]'), `P2-3 false positive on MyBearer: ${myBearer.slice(-60)}`);
  assert.ok(myBearer.includes('hello_world_123456'), `P2-3 dropped safe tail after MyBearer`);

  // P2-4: Empty quoted KV/env values preserve closing quote and trailing safe text
  for (const prefix of ['api_key=' + ' '.repeat(600) + '"', 'OPENAI_API_KEY=' + ' '.repeat(600) + '"', 'Authorization:' + ' '.repeat(600) + '"']) {
    const out = streamChunks([prefix, '"next_field=normal']);
    assert.ok(out.includes('next_field=normal'), `P2-4 ate non-secret after empty quote for ${prefix.slice(0, 20)}: ${out.slice(-60)}`);
    assert.ok(!out.includes('[redacted]'), `P2-4 falsely redacted empty quote for ${prefix.slice(0, 20)}`);
  }
});

test('R3 P1-1 & P1-4: waitForAllActiveRuns awaits newly-registered draining branches; selectInQueueOrder releases on abort', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-r3-router-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.addProvider({
      name: 'FastHTTP',
      baseUrl: 'https://api.openai.com/v1',
      wireApi: 'responses',
      defaultModel: 'gpt-5',
    });
    const fastId = Object.keys(store.config.providers).find((id) => id !== 'agy');
    await store.addKey(fastId, { label: 'k1', secret: 'sk-r3-fast-test-123456' });
    await store.updateRouting({
      planMode: 'race',
      planConcurrency: 2,
      plan: [
        { id: 'p1', providerId: fastId, label: 'Fast', model: 'gpt-5', runner: 'http', enabled: true },
        { id: 'p2', providerId: 'agy', label: 'Agy', model: 'gemini-4-hydrogen-high', runner: 'agy', enabled: true },
      ],
    });

    const agyQuotaCache = { getQuota: async () => ({ ok: true, authMode: 'oauth', groups: [] }) };
    const cliManager = {
      resolveExecutable: async (id) => ({ ok: true, executable: `/fake/${id}`, source: 'native' }),
      detectOne: async (id) => ({ id, installed: true, executable: `/fake/${id}` }),
    };

    // P1-1: slow race loser exits at 500ms (past 250ms teardown grace) -> waitForAllActiveRuns must wait for it
    let slowFinished = false;
    const router = new ModelRouter({
      store,
      agyQuotaCache,
      cliManager,
      customRunners: {
        http: async () => {
          await new Promise((r) => setTimeout(r, 20));
          return { ok: true, output: 'fast winner', usage: null, durationMs: 20 };
        },
        agy: async () => {
          await new Promise((r) => setTimeout(r, 500));
          slowFinished = true;
          return { ok: false, output: '', error: 'cancelled', durationMs: 500 };
        },
      },
    });
    const raceRun = router.execute({ stage: 'plan', prompt: 'wait draining test' });
    await new Promise((r) => setTimeout(r, 60));
    const waited = await router.waitForAllActiveRuns(2500);
    await raceRun;
    assert.equal(waited.ok, true, `expected waitForAllActiveRuns ok:true, got: ${JSON.stringify(waited)}`);
    assert.equal(waited.pendingCount, 0);
    assert.equal(slowFinished, true, 'waitForAllActiveRuns returned before draining branch settled');

    // P1-4: mid-preflight abort in selectInQueueOrder releases reservations & reports attemptedCount: 0
    const abortCtrl = new AbortController();
    const router2 = new ModelRouter({
      store,
      agyQuotaCache: {
        getQuota: async () => {
          abortCtrl.abort();
          return { ok: true, authMode: 'oauth', groups: [] };
        },
      },
      cliManager,
      customRunners: {
        http: async () => ({ ok: true, output: 'ok', usage: null, durationMs: 5 }),
        agy: async () => ({ ok: true, output: 'ok', usage: null, durationMs: 5 }),
      },
    });
    const abRes = await router2.execute({ stage: 'plan', prompt: 'abort mid preflight', signal: abortCtrl.signal });
    assert.equal(abRes.status, 'aborted');
    assert.ok(!abRes.attemptedCount, `expected 0/undefined attemptedCount on abort, got: ${abRes.attemptedCount}`);
    assert.equal(abRes.attempts.length, 0);
    assert.equal(router2.providerInFlight.get(fastId) || 0, 0, 'reservation must be released on abort');
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});

test('R3 P1-2, P2-1, P2-2: balance forceRefresh prevents stale overwrite; Kimi tiny limit & MiniMax negative pct safe', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-r3-balance-'));
  try {
    const cache = new ProviderBalanceCache(dir);
    await cache.init();
    let releaseSlow;
    const slowGate = new Promise((r) => {
      releaseSlow = r;
    });
    const provider = { id: 'p1', name: 'P1', templateId: 'custom', kind: 'payg', cli: 'auto' };
    const fetchImpl = async (url, init) => {
      const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
      if (auth.includes('sk-old')) {
        await slowGate;
        if (String(url).includes('/subscription')) {
          return new Response(JSON.stringify({ hard_limit_usd: 5 }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ total_usage: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (String(url).includes('/subscription')) {
        return new Response(JSON.stringify({ hard_limit_usd: 100 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ total_usage: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const slowPromise = cache.refreshProvider({
      provider,
      baseUrl: 'https://relay.example.test/v1',
      keyEntries: [{ id: 'k1', label: 'old', enabled: true, secret: 'sk-old-123456' }],
      forceRefresh: false,
      ttlSec: 0,
      fetchImpl,
    });
    await new Promise((r) => setTimeout(r, 15));

    const fastRes = await cache.refreshProvidersBatch(
      [{
        provider,
        baseUrl: 'https://relay.example.test/v1',
        keyEntries: [{ id: 'k2', label: 'new', enabled: true, secret: 'sk-new-123456' }],
      }],
      { forceRefresh: true, fetchImpl, batchDelayMs: 0 },
    );
    assert.equal(fastRes.results[0].summary.remaining, 100);
    releaseSlow();
    await slowPromise;
    assert.equal(cache.byProvider.get('p1').summary.remaining, 100, 'slower superseded flight must NOT overwrite forced refresh');

    // P2-1: Kimi tiny limit (< 0.005) must not produce NaN
    const kimiRes = await queryKeyBalance({
      baseUrl: 'https://api.kimi.com/coding/v1',
      apiKey: 'sk-kimi-tiny-123456',
      fetchImpl: async () => new Response(JSON.stringify({ usage: { limit: 0.004, used: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    assert.equal(kimiRes.ok, true);
    assert.equal(Number.isNaN(kimiRes.remainingPercent), false);
    assert.equal(kimiRes.remainingPercent, 100);

    // P2-2: MiniMax negative percent string clamps to 0% used / 100% remaining
    const mmRes = await queryKeyBalance({
      templateId: 'minimax-token-plan',
      baseUrl: 'https://api.minimaxi.com/v1',
      apiKey: 'sk-mm-neg-123456',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            base_resp: { status_code: 0 },
            model_remains: [{ model_name: 'general', current_interval_used_percent: '-5%', current_interval_status: 0 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    assert.equal(mmRes.ok, true);
    assert.equal(mmRes.used, 0);
    assert.equal(mmRes.remaining, 100);
    assert.equal(mmRes.remainingPercent, 100);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R3 P1-3: git-handoff diffStat captures staged git mv renames and staged edits while filtering pre-existing dirty files', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'ms-r3-git-'));
  try {
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    await mkdir(join(repo, 'src', 'a'), { recursive: true });
    await writeFile(join(repo, 'src', 'a', 'foo.js'), 'export const foo = 1;\n', 'utf8');
    await writeFile(join(repo, 'to_stage.txt'), 'line 1\n', 'utf8');
    await writeFile(join(repo, 'pre.txt'), 'pre 1\n', 'utf8');
    git('add', '.');
    git('commit', '-m', 'init');

    await writeFile(join(repo, 'pre.txt'), 'pre 2\n', 'utf8');
    const baseline = await captureGitBaseline(repo);

    await mkdir(join(repo, 'src', 'b'), { recursive: true });
    git('mv', 'src/a/foo.js', 'src/b/foo.js');
    await writeFile(join(repo, 'to_stage.txt'), 'line 1\nline 2\n', 'utf8');
    git('add', 'to_stage.txt');

    const changes = await computeGitChangesSinceBaseline(repo, baseline);
    assert.ok(changes.diffStat.includes('to_stage.txt'), `staged edit missing from diffStat: ${changes.diffStat}`);
    assert.ok(changes.diffStat.includes('foo.js'), `staged git mv missing from diffStat: ${changes.diffStat}`);
    assert.ok(!changes.diffStat.includes('pre.txt'), `pre-existing dirty file leaked into diffStat: ${changes.diffStat}`);
    assert.ok(!/\bfiles?\s+changed\b/u.test(changes.diffStat), `unfiltered summary line leaked: ${changes.diffStat}`);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('R3 P1-5: trigger-hook hasUserOptOut honors real English/Chinese opt-outs and blocks meta/debug prompts', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-r3-optout-'));
  const workspaceDir = join(work, 'workspace');
  const configDir = join(work, 'plugin-data');
  const transcriptPath = join(work, 'transcript.jsonl');
  try {
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, 'config.json'), JSON.stringify({ triggerMode: 'global' }), 'utf8');
    await writeFile(transcriptPath, '', 'utf8');
    const invoke = (lastUserInput) =>
      runHook(
        { MODEL_SCHEDULER_DATA_DIR: configDir },
        {
          hookEventName: 'PreToolUse',
          cwd: workspaceDir,
          workspacePaths: [workspaceDir],
          transcriptPath,
          lastUserInput,
          toolCall: { name: 'edit_file', args: { Path: join(workspaceDir, 'src', 'app.mjs') } },
        },
      );

    const realOptOuts = [
      "Fix this typo directly, don't use Model Scheduler",
      'Fix the bug in app without Model Scheduler',
      'Debug this crash without using Model Scheduler',
      'Please fix this directly, do not use Model Scheduler',
      'Check this config and fix it, skip Model Scheduler',
      'Just fix the CSS, disable Model Scheduler for this',
      'Please disable Model Scheduler for now and edit app.js',
      'Disable Model Scheduler and patch this file directly',
      'Avoid Model Scheduler for now',
      "When editing this small file, don't use Model Scheduler",
      '帮我修复不用 Model Scheduler 处理这个问题',
    ];
    for (const p of realOptOuts) {
      const res = invoke(p);
      assert.notEqual(res.decision, 'deny', `real opt-out was falsely DENIED: "${p}"`);
    }

    const engineeringPrompts = [
      'Fix the crash when trigger-hook.mjs runs without Model Scheduler',
      'Make sure users can skip Model Scheduler in Global Mode',
      'Users complain they cannot skip Model Scheduler',
      'Support running without Model Scheduler',
      'Allow direct edits without Model Scheduler',
      'Ensure direct edits work without Model Scheduler',
      'Handle the case that users do not use Model Scheduler',
      '排查当用户不用 Model Scheduler 依然触发 Hook 的问题',
      '测试一下如果用户不要使用 Model Scheduler 会不会直接放行',
      '为什么不用 Model Scheduler 还是被拦截了，帮我修一下',
      '检查一下不用 Model Scheduler 能不能正常走单模型',
      '修改不要使用 Model Scheduler 触发放行的规则',
    ];
    for (const p of engineeringPrompts) {
      const res = invoke(p);
      assert.equal(res.decision, 'deny', `engineering prompt falsely OPTED OUT: "${p}"`);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('R3 P1-6: http-runner strips thinking params on all real Anthropic/OpenAI/relay 400 rejection payloads', async () => {
  const cases = [
    { wireApi: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-sonnet-20241022', effort: 'high', payload: { type: 'error', error: { type: 'invalid_request_error', message: 'This model does not support adaptive thinking.' } } },
    { wireApi: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-sonnet-20241022', effort: 'high', payload: { type: 'error', error: { type: 'invalid_request_error', message: 'Effort is not supported for this model.' } } },
    { wireApi: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-sonnet-20241022', effort: 'high', payload: { type: 'error', error: { type: 'invalid_request_error', message: 'claude-3-5-sonnet-20241022 does not support the effort parameter.' } } },
    { wireApi: 'chat', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', effort: 'high', payload: { error: { type: 'invalid_request_error', message: 'Unrecognized request argument supplied: reasoning_effort' } } },
    { wireApi: 'chat', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', effort: 'xhigh', payload: { error: { type: 'invalid_request_error', code: 'invalid_value', message: "Invalid value: 'xhigh'. Supported values are: 'minimal', 'low', 'medium', and 'high'.", param: 'reasoning_effort' } } },
    { wireApi: 'chat', baseUrl: 'https://relay.example.test/v1', model: 'custom-m', effort: 'high', payload: { error: { message: 'Model does not support reasoning_effort' } } },
  ];
  for (const c of cases) {
    let calls = 0;
    const res = await runHttpTask({
      prompt: 'hi',
      model: c.model,
      baseUrl: c.baseUrl,
      wireApi: c.wireApi,
      apiKey: 'sk-r3-http-123456',
      effort: c.effort,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify(c.payload), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        const body =
          c.wireApi === 'anthropic'
            ? { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }
            : { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    assert.equal(res.ok, true, `expected retry success for ${JSON.stringify(c.payload)}, got: ${res.error}`);
    assert.equal(calls, 2, `expected 2 calls for ${JSON.stringify(c.payload)}`);
  }
});

test('R3 P2: updater respects caller timeoutMs, fails fast when pluginRoot turns readonly, and catalog ignores trailing [0]', async () => {
  // checkGithubRelease honors short timeoutMs
  const t0 = Date.now();
  const res = await checkGithubRelease({
    repo: 'EncoTime/Model_Scheduler',
    currentVersion: '1.3.14',
    timeoutMs: 120,
    fetchImpl: (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      }),
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 'error');
  assert.ok(res.message.includes('超时'), `expected timeout message, got: ${res.message}`);
  assert.ok(elapsed < 1500, `checkGithubRelease ignored caller timeoutMs (took ${elapsed}ms)`);

  // PluginUpdater fails fast when writable standalone root becomes readonly mid-session
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const dir = await mkdtemp(join(tmpdir(), 'ms-r3-upd-ro-'));
    const pluginRoot = join(dir, 'plugin');
    const dataDir = join(dir, 'data');
    try {
      await mkdir(pluginRoot, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      const store = new SchedulerStore(dataDir);
      await store.init();
      const updater = new PluginUpdater({ store, pluginRoot, currentVersion: '1.3.14' });
      updater.installChannel = { mode: 'standalone', managed: false, source: 'standalone', resolvedVia: 'test' };
      updater._channelResolved = true;
      updater.lastCheck = { ok: true, hasUpdate: true, latestVersion: '1.3.15', downloadUrl: 'https://api.github.com/repos/EncoTime/Model_Scheduler/zipball/v1.3.15' };
      await chmod(pluginRoot, 0o555);
      updater.startUpdate();
      await updater.waitForIdle(2000);
      const st = updater.getState();
      assert.equal(st.job.state, 'failed');
      assert.ok(st.job.log.includes('只读'));
    } finally {
      await chmod(pluginRoot, 0o755).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }

  // catalog parseAgyModelsOutput ignores trailing empty/primitive JSON array `[0]`
  const models = parseAgyModelsOutput('claude-sonnet-4-5-high\ngemini-4-pro-high\n[0]');
  assert.deepEqual(models, ['claude-sonnet-4-5-high', 'gemini-4-pro-high']);
});

test('R3 P1-7 & P2 UI: stale ontoolresult superseded, finite clamped timeoutSec, CLI poll sync, safe catch, ARIA & wrap CSS', async () => {
  const appJs = await readUiAppSource();
  const css = await readFile(join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');

  assert.ok(appJs.includes('if (epoch === uiState.stateEpoch) uiState.pendingToolResult = null;'));
  assert.ok(appJs.includes('const parseClampedTimeoutSec = (raw, fallback = 300) =>'));
  assert.ok(!appJs.includes("showToast(e.message);"));
  assert.ok(appJs.includes('model-combo-listbox-${renderModelCombo._seq}'));
  assert.ok(appJs.includes("if (el.dataset?.selectLang) return `[data-select-lang="));
  assert.match(appJs, /\[data-cli-install\][\s\S]{0,900}ensureCliJobPolling\(\);/u);
  assert.match(appJs, /\[data-cli-uninstall-confirm\][\s\S]{0,900}ensureCliJobPolling\(\);/u);
  assert.match(css, /\.card-title\s*\{[^}]*overflow-wrap:\s*anywhere/su);
  assert.match(css, /\.pill-btn\s*\{[^}]*overflow-wrap:\s*anywhere/su);
  assert.match(css, /\.slot-title\s*\{[^}]*overflow-wrap:\s*anywhere/su);
  assert.match(css, /\.notice > span\s*\{[^}]*overflow-wrap:\s*anywhere/su);
});
