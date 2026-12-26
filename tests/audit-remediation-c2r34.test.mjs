import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels, verifyAuthenticatedKeyEndpoint } from '../src/server/catalog.mjs';
import { parseAgyUsageJson } from '../src/server/agy-quota.mjs';
import { fetchOpencodeGoUsage, fetchOpencodeModelEfforts } from '../src/server/opencode-quota.mjs';
import { parseAgyErrorStderr, parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { translateServerMessage } from '../src/ui/i18n.js';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

const HOOK_SCRIPT = join(process.cwd(), 'plugin', 'scripts', 'trigger-hook.mjs');

function runHook(payload, env = {}) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      MODEL_SCHEDULER_DEPTH: '',
      MODEL_SCHEDULER_DISABLE_HOOKS: '',
      ...env,
    },
  });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  return res.stdout.trim() ? JSON.parse(res.stdout.trim()) : {};
}

function withHookFixture(prompt, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r34-hook-'));
  const ws = join(dir, 'ws');
  const dataDir = join(dir, 'data');
  const trPath = join(dir, 'transcript.jsonl');
  mkdirSync(ws, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'config.json'),
    JSON.stringify({
      triggerMode: 'global',
      orchestratorYield: { keywords: true, global: true },
      providers: { p1: { id: 'p1', kind: 'payg', enabled: true, cli: 'auto', selectedModels: ['m1'] } },
      routing: { implement: [{ id: 's1', providerId: 'p1', model: 'm1', enabled: true }] },
    }),
  );
  writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: prompt })}\n`, 'utf8');
  try {
    return fn(
      runHook(
        {
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: join(ws, 'src', 'app.js') } },
          workspacePaths: [ws],
          cwd: ws,
          transcriptPath: trPath,
          lastUserInput: prompt,
        },
        { PLUGIN_DATA: dataDir },
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function streamByChunkSize(input, chunkSize, secrets = [], flushOpts = undefined) {
  const d = createDeltaRedactor(secrets);
  let out = '';
  for (let i = 0; i < input.length; i += chunkSize) {
    out += d.write(input.slice(i, i + chunkSize));
  }
  out += d.flush(flushOpts);
  return out;
}

// ---------- Core Server: redactor.mjs (P1-1..P1-3) ----------

test('C2-R34 redactor P1-1..P1-3: scheme+special variants, \\\\ env secret, short env token flush', () => {
  const sp = ' '.repeat(600);
  const leakCases = [
    [`ANTHROPIC_API_KEY=${sp}Bearer :!MYSECRET123456`, ['Bearer :!']],
    [`OPENAI_API_KEY=${sp}Bearer "!@#MYSECRET123456"`, ['Bearer "!@#']],
    [`OPENAI_API_KEY=${sp}Bearer '!@#MYSECRET123456'`, ["Bearer '!@#"]],
    [`OPENAI_API_KEY=${sp}Bearer !@#MYSECRET123456`, ['Bearer !@#']],
    [`OPENAI_API_KEY=${sp}Bearer :MYSECRET123456`, ['Bearer :']],
    [`OPENAI_API_KEY=${sp}Basic :!MYSECRET123456`, ['Basic :!']],
    [`OPENAI_API_KEY=${sp}Token :!MYSECRET123456`, ['Token :!']],
    [`OPENAI_API_KEY=${sp}\\\\MYSECRET123456`, []],
    [`ANTHROPIC_API_KEY=${sp}"Bearer "MYSECRE`, ['"Bearer "']],
    [`OPENAI_AUTH_TOKEN=${sp}"Bearer "abc`, ['"Bearer "']],
  ];
  for (const [input, secrets] of leakCases) {
    const exp = redactSecrets(input, secrets);
    for (const cs of [1, 2, 3, 5, 7, 15, 64, 512, 999999]) {
      const got = streamByChunkSize(input, cs, secrets, { boundary: false });
      assert.ok(!got.includes('MYSECRET123456'), `Leak (cs=${cs}): ${got.slice(-40)}`);
      assert.ok(!got.includes('MYSECRE'), `MYSECRE leak (cs=${cs}): ${got.slice(-40)}`);
      assert.equal(got, exp, `Parity mismatch (cs=${cs}): ${JSON.stringify(got.slice(-40))} vs ${JSON.stringify(exp.slice(-40))}`);
    }
  }
  // Boundary flush must not leak tail
  assert.ok(!streamByChunkSize(`ANTHROPIC_API_KEY=${sp}Bearer :!MYSECRET123456`, 1, ['Bearer :!'], { boundary: true }).includes('MYSECRET'));
  // Backslash+space and escaped quote still preserved
  assert.equal(streamByChunkSize(`OPENAI_API_KEY=${sp}\\ MYSECRET123456`, 1, []), redactSecrets(`OPENAI_API_KEY=${sp}\\ MYSECRET123456`, []));
});

// ---------- Runners & Integrations (P1-1..P1-3, P2-4..P2-9) ----------

test('C2-R34 runners & integrations: verifyKey, opencode-quota, agy outer result, deep statuses, claude subtype', async () => {
  // catalog.mjs P1-1: verifyAuthenticatedKeyEndpoint
  const vk = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response(JSON.stringify({ status: 401, message: 'Unauthorized' }), { status: 200 }),
  });
  assert.equal(vk.ok, false);
  assert.equal(vk.status, 401);

  // catalog.mjs P2-6: nested error.status_code stops pagination without accepting poisoned data[]
  let page = 0;
  const cat = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => {
      page++;
      if (page === 1) {
        return new Response(JSON.stringify({ data: [{ id: 'm1' }], has_more: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 200, error: { status_code: 500, message: 'boom' }, data: [{ id: 'poisoned' }] }), { status: 200 });
    },
  });
  assert.deepEqual(cat.models, ['m1']);

  // opencode-quota.mjs P1-2
  const ocUsage = await fetchOpencodeGoUsage({
    apiKey: 'sk-test',
    fetchImpl: async () => new Response(JSON.stringify({ status: 500, usage: { rolling: { percent: 0 } } }), { status: 200 }),
  });
  assert.equal(ocUsage.ok, false);
  assert.equal(ocUsage.status, 500);
  const ocEff = await fetchOpencodeModelEfforts({
    fetchImpl: async () => new Response(JSON.stringify({ status: 500, message: 'Upstream error' }), { status: 200 }),
  });
  assert.equal(ocEff.ok, false);

  // agy-runner.mjs P1-3: outer result status/status_code/is_error
  assert.ok(parseAgyOutput('{"event":"result","status_code":500,"result":{"response":"oops"}}').parsedError.includes('500'));
  assert.ok(parseAgyOutput('{"event":"x"}\n{"event":"result","status_code":500,"result":{"response":"oops"}}').parsedError.includes('500'));
  assert.ok(parseAgyOutput('{"event":"x"}\n{"event":"result","is_error":true,"result":{"response":"oops"}}').parsedError);

  // agy-runner.mjs P2-4: parseAgyErrorStderr left-to-right scan
  assert.deepEqual(
    parseAgyErrorStderr('AGY_ERROR: {"status":"INTERNAL","short_error":"upstream said AGY_ERROR: boom"}'),
    { shortError: 'upstream said AGY_ERROR: boom', status: 'INTERNAL', retryable: null, reason: '' },
  );
  assert.deepEqual(
    parseAgyErrorStderr('AGY_ERROR: {"status":500,"short_error":"real error"} note: AGY_ERROR: not json'),
    { shortError: 'real error', status: '500', retryable: null, reason: '' },
  );

  // http-runner.mjs P2-5: nested error.status_code surfaces
  const httpRes = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-test',
    prompt: 'hi',
    fetchImpl: async () => new Response(JSON.stringify({ status: 200, error: { status_code: 503, message: 'Service Unavailable' } }), { status: 200 }),
  });
  assert.equal(httpRes.ok, false);
  assert.equal(httpRes.status, 503);

  // balance.mjs P2-7: nested error.status_code classifies auth_failed
  const dsBal = await queryKeyBalance({
    providerId: 'ds',
    templateId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response(JSON.stringify({ status: 200, error: { status_code: 401, message: 'nope' } }), { status: 200 }),
  });
  assert.equal(dsBal.errorCode, 'auth_failed');

  // agy-quota.mjs P2-8: remaining_fraction >= 2 clamps to 100
  const q = parseAgyUsageJson('[{"group":"Gemini","window":"5h","remaining_fraction":2.5}]');
  assert.equal(q[0].minRemainingPercent, 100);

  // claude-runner.mjs P2-9: case-insensitive subtype & HTTP fallback on type:error
  assert.equal(parseClaudeOutput('{"type":"result","subtype":"ERROR_MAX_TURNS","is_error":false,"result":"cut off"}').isError, true);
  assert.equal(parseClaudeOutput('{"type":"error","status_code":503}').assistantError, 'Claude CLI reported HTTP 503.');
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-5, P2-1..P2-4) ----------

test('C2-R34 hook: isPluralPossessive offset, >80ch backtick quote, 照样/依然/不想/不打算/没必要/不必, meta/negations', () => {
  const allowPrompts = [
    // P1-1: matchIndex > 1200 with plural possessive users'
    `${'P'.repeat(1250)} Fix 'x \`b\`'it's ok, don't use ms, check users' list`,
    `${'P'.repeat(1250)} Fix 'x \`b\`'it's ok, don't use Model Scheduler, check users' list`,
    // P1-4: 依然 with positive outcome
    '不用 ms 依然能修',
    '不用 ms 依然可以',
    '不用 ms 依然跑通了',
    // P1-5: multi-adverb/走/causative 不想 + 不打算/没必要/不必
    '我不想再直接用 ms',
    '我不想继续直接用 ms',
    '我不想走 ms',
    '我不想直接走 ms',
    '我不想让你用 ms',
    '我不想让它调用 ms',
    '我不想麻烦你用 ms',
    '我不打算用 ms',
    '没必要用 ms',
    '不必用 ms',
    // Control
    '不用 ms 照样跑',
  ];
  for (const prompt of allowPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `Expected ALLOW for: ${prompt.slice(-80)} (got ${JSON.stringify(out)})`);
    });
  }

  const denyPrompts = [
    // P1-2: >80 chars closing quote after backtick+contraction
    `Fix 'a \`b\`'don't use ms, ${'x'.repeat(90)}' 'c'`,
    `Fix 'a \`b\`'it's fine, don't use ms, ${'x'.repeat(90)}' 'c'`,
    `Fix 'a \`b\`'we've said don't use ms, ${'x'.repeat(90)}' 'c'`,
    // P1-3: 照样 / 怎么都 / 出现(空白|乱码|死机)
    '不用 ms 照样报错',
    '不用 ms 照样崩溃',
    '不用 ms 怎么都报错',
    '不用 ms 出现空白',
    '不用 ms 出现乱码',
    '不用 ms 出现死机',
    // P2-1: 11+ adverb chain & new causatives
    '我不想再先就只还老又光去直接一直跳过 ms',
    '我不想叫她跳过 ms',
    '我不想贸然跳过 ms',
    '我不想偷偷地跳过 ms',
    // P2-2: residual prepositions (note: `Edit (auth) error: no ms` stays ALLOW per c2r28:115)
    'Fix bug unlike error: no ms',
    'Fix bug handling error: no ms',
    // P2-3: says/states
    'Check if log says no ms',
    'Check if header states no ms',
    // P2-4: residual EN/ZH negations
    'I have no plan to skip Model Scheduler',
    "That doesn't mean skip Model Scheduler",
    'Nobody agreed to skip Model Scheduler',
    '没必要跳过 ms',
    '根本没让不用 Model Scheduler',
    '并不觉得应该不用 Model Scheduler',
    '从来没觉得应该不用 Model Scheduler',
    '没听说过不用 Model Scheduler',
  ];
  for (const prompt of denyPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `Expected DENY for: ${prompt.slice(-80)} (got ${JSON.stringify(out)})`);
    });
  }
});

// ---------- UI & i18n (P2-1..P2-5) ----------

test('C2-R34 UI & i18n: dark progress vars, rollback log tail, switch focus ring, dashed inactive, keyDupEnMatch spaces', () => {
  const css = readFileSync(join(process.cwd(), 'src', 'ui', 'styles.css'), 'utf8');
  assert.match(css, /--progress-ok:\s*#22c55e;/u);
  assert.match(css, /--progress-warn:\s*#f59e0b;/u);
  assert.match(css, /\.trigger-keywords-inactive\s*\{[^}]*border-style:\s*dashed;/su);
  assert.match(css, /input\[type="checkbox"\]\[switch\]:focus-visible\s*\{[^}]*var\(--accent-ring,\s*var\(--accent,\s*#2563eb\)\)/su);

  const appJs = readUiAppSourceSync();
  assert.ok(appJs.includes('更新失败且回滚失败（已保留备份目录：'));
  assert.ok(appJs.includes('更新失败：|热更新异常：'));

  for (const sep of ['\n', '\r\n', '\r', '\u2028', '\u2029']) {
    assert.equal(
      translateServerMessage('zh', `This API Key already exists (k1)  ${sep}No active run with id 1`),
      `该 API Key 已存在（k1）${sep}当前没有正在运行的任务`,
    );
  }
});
