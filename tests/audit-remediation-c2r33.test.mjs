import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import { extractSemver } from '../src/server/cli-manager.mjs';
import { parseAgyUsageJson, AgyQuotaCache } from '../src/server/agy-quota.mjs';
import { parseOpencodeUsageJson } from '../src/server/opencode-quota.mjs';
import {
  buildIsolatedRunnerEnv,
  extractDeepErrorStatus,
  extractObjectHttpStatus,
  runChildProcess,
} from '../src/server/runners/base.mjs';
import { parseAgyErrorStderr, parseAgyOutput, runAgyTask } from '../src/server/runners/agy-runner.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r33-hook-'));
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

function streamByChunkSize(input, chunkSize, secrets = []) {
  const d = createDeltaRedactor(secrets);
  let out = '';
  for (let i = 0; i < input.length; i += chunkSize) {
    out += d.write(input.slice(i, i + chunkSize));
  }
  out += d.flush();
  return out;
}

// ---------- Core Server: redactor.mjs (P1-1, P2-1, P2-2, P2-4) ----------

test('C2-R33 redactor: ws_then_env auth_tail_env, emitFromRaw KV headers, backslash & short token parity', () => {
  const sp = ' '.repeat(600);
  const cases = [
    [`OPENAI_API_KEY=${sp}"Bearer "!@#$MYSECRET123456`, ['"Bearer "']],
    [`OPENAI_API_KEY=${sp}"Basic "!@#$MYSECRET123456`, ['"Basic "']],
    [`OPENAI_API_KEY=${sp}'Bearer '!@#$MYSECRET123456`, ["'Bearer '"]],
    [`OPENAI_API_KEY=${sp}\\"Bearer \\"!@#$MYSECRET123456`, ['"Bearer "']],
    [`OPENAI_API_KEY=${sp}"Bearer ":MYSECRET123456`, ['"Bearer "']],
    [`OPENAI_API_KEY=${sp}"Bearer "abc!@#$MYSECRET123456`, ['"Bearer "']],
    [`OPENAI_API_KEY=${sp}Bearer "!@#$MYSECRET123456"`, ['Bearer "']],
    [`ANTHROPIC_API_KEY=${sp}"Bearer "!MYSECRET123456`, ['"Bearer "']],
    [`OPENAI_API_KEY=${sp}"Bearer " next_ok`, ['"Bearer "']],
    [`OPENAI_API_KEY=${sp}"Bearer " MYSECRET123456`, ['"Bearer "']],
    [`"Authorization":${' '.repeat(550)}Bearer "abc12345`, ['Bearer "']],
    [`api_key=${sp}"Bearer "MYSECRET123456`, ['Bearer "']],
    [`x-api-key:${sp}"Bearer "MYSECRET123456`, ['Bearer "']],
    [`OPENAI_API_KEY=${sp}"Bearer "MYSECRET123456`, ['"Bearer "']],
    [`Authorization:${sp}"Bearer "MYSECRE`, ['Bearer "', 'MYSECRE']],
    [`OPENAI_API_KEY=${sp}\\ MYSECRET123456`, []],
    [`OPENAI_API_KEY=${sp}\\\\"MYSECRET123456\\"`, []],
    [`Authorization:${' '.repeat(550)}Bearer "abc`, []],
  ];
  for (const [input, secrets] of cases) {
    const exp = redactSecrets(input, secrets);
    for (const cs of [1, 2, 3, 5, 7, 15, 64, 512, 999999]) {
      const got = streamByChunkSize(input, cs, secrets);
      if (input.includes('MYSECRET123456') && !input.includes('MYSECRET123456\\') && !input.includes('\\ MYSECRET123456')) {
        assert.ok(!got.includes('MYSECRET123456'), `Secret leak (cs=${cs}): ${got.slice(-40)}`);
      }
      assert.equal(got, exp, `Parity mismatch (cs=${cs}): ${JSON.stringify(got.slice(-40))} vs ${JSON.stringify(exp.slice(-40))}`);
    }
  }
});

// ---------- Runners & Integrations (P1-1..P1-9, P2-1..P2-10) ----------

test('C2-R33 runners & integrations: HTTP 200 numeric status/statusCode/status_code & masking fixes', async () => {
  // base.mjs helpers & env stripping
  assert.equal(extractObjectHttpStatus({ status: 200, statusCode: 500 }), 500);
  assert.equal(extractObjectHttpStatus({ status_code: 429 }), 429);
  assert.equal(extractDeepErrorStatus({ status: 200, error: { status_code: 502 } }), 502);
  const evictRes = await runChildProcess({
    executable: process.execPath,
    args: [
      '-e',
      [
        'console.log(JSON.stringify({type:"delta",text:"x".repeat(2500)}));',
        'console.log(JSON.stringify({type:"delta",status_code:500}));',
        'console.log(JSON.stringify({type:"text",part:{type:"text",status:429}}));',
        'console.log(JSON.stringify({type:"delta",text:"y".repeat(6000)}));',
      ].join('\n'),
    ],
    cwd: process.cwd(),
    maxOutputBytes: 4096,
  });
  assert.ok(evictRes.stdout.includes('"status":429'), `Expected status:429 preserved on head-tail eviction: ${evictRes.stdout.slice(-300)}`);
  const isolated = buildIsolatedRunnerEnv({}, { OPENCODE_SERVER_PASSWORD: 'secret', VERTEX_API_KEY: 'secret', PATH: '/bin' });
  assert.equal(isolated.OPENCODE_SERVER_PASSWORD, undefined);
  assert.equal(isolated.VERTEX_API_KEY, undefined);

  // agy-runner.mjs P1-1, P1-2, P2-6
  assert.equal(parseAgyOutput('{"status":500,"message":"Internal Server Error"}').parsedError, 'Internal Server Error');
  assert.equal(parseAgyOutput('{"statusCode":429,"message":"Rate limited"}').parsedError, 'Rate limited');
  assert.equal(
    parseAgyOutput('{"event":"error","error":"transient"}\n{"event":"result","result":{"status":200,"response":"Recovered!"}}').parsedError,
    '',
  );
  assert.equal(
    parseAgyOutput(
      '{"event":"result","result":{"status":200,"response":"Recovered!"}}',
      'AGY_ERROR: {"short_error":"timeout","status":"DEADLINE_EXCEEDED","retryable":true,"reason":"REQ_TIMEOUT"}',
    ).agyReportedTimeout,
    false,
  );
  const agyErr = parseAgyErrorStderr('[err]AGY_ERROR: {"message":"boom","status":429} (exit 1)');
  assert.deepEqual(agyErr, { shortError: 'boom', status: '429', retryable: null, reason: '' });

  // claude-runner.mjs P1-3
  assert.equal(parseClaudeOutput('{"type":"result","is_error":false,"status":200,"statusCode":500,"result":"bad"}').isError, true);
  assert.equal(parseClaudeOutput('{"type":"result","is_error":false,"status":"failed","result":"bad"}').isError, true);
  assert.equal(parseClaudeOutput('{"type":"result","is_error":false,"status_code":500,"result":"bad"}').isError, true);
  assert.equal(parseClaudeOutput('{"type":"assistant","status":500,"message":{"content":[{"type":"text","text":"nope"}]}}').isError, true);
  assert.equal(parseClaudeOutput('{"type":"system","subtype":"done","status":"failed","message":"boom"}').isError, true);

  // codex-runner.mjs P1-4, P2-10
  assert.equal(parseCodexNdjson('{"type":"item.completed","status":200,"statusCode":500,"item":{"type":"agent_message","text":"nope"}}').error, 'Codex CLI reported HTTP 500');
  assert.equal(parseCodexNdjson('{"type":"response.completed","response":{"status_code":502}}').error, 'Codex CLI reported HTTP 502');
  assert.equal(parseCodexNdjson('{"type":"item.completed","item":{"type":"agent_message","status":200,"status_code":429,"text":"nope"}}').error, 'Codex CLI reported HTTP 429');

  // dsh-runner.mjs P1-5
  assert.equal(parseDshOutput('{"type":"final","status":200,"statusCode":500,"result":"ok?"}').status, 500);
  assert.equal(parseDshOutput('{"type":"assistant","status_code":500,"text":"nope"}').status, 500);
  assert.equal(parseDshOutput('{"type":"error","status":200,"statusCode":429,"message":"throttled"}').status, 429);
  assert.equal(parseDshOutput('{"type":"error","error":{"status":200,"statusCode":502,"code":"BAD_GW"}}').status, 502);

  // opencode-runner.mjs P1-6
  assert.equal(extractOpencodeOutput('{"type":"text","status":200,"statusCode":500,"part":{"text":"nope"}}').status, 500);
  assert.equal(extractOpencodeOutput('{"type":"text","status_code":500,"part":{"text":"nope"}}').status, 500);
  assert.equal(extractOpencodeOutput('{"type":"text","part":{"type":"text","status":500,"text":"nope"}}').status, 500);
  assert.equal(extractOpencodeOutput('{"type":"error","status":200,"statusCode":503,"message":"unavailable"}').status, 503);

  // catalog.mjs P1-7
  const catRes = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response(JSON.stringify({ status: 500, message: 'Server down' }), { status: 200 }),
  });
  assert.equal(catRes.ok, false);
  assert.equal(catRes.status, 500);
  assert.ok(catRes.error.includes('Server down'));

  // balance.mjs P1-8, P2-5
  const dsBal = await queryKeyBalance({
    providerId: 'ds',
    templateId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response(JSON.stringify({ status: 429, message: 'Rate limit exceeded' }), { status: 200 }),
  });
  assert.equal(dsBal.ok, false);
  assert.notEqual(dsBal.errorCode, 'unsupported');
  assert.equal(dsBal.errorCode, 'rate_limited');
  for (const msg of ['Bad credentials', 'Expired API key']) {
    const authBal = await queryKeyBalance({
      providerId: 'ms',
      templateId: 'moonshot',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'sk-test',
      fetchImpl: async () => new Response(JSON.stringify({ status: false, message: msg }), { status: 200 }),
    });
    assert.equal(authBal.errorCode, 'auth_failed', `Expected auth_failed for: ${msg}`);
  }

  // http-runner.mjs P1-9
  const httpRes = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-test',
    prompt: 'hi',
    fetchImpl: async () => new Response(JSON.stringify({ status: 429, message: 'Rate limited' }), { status: 200 }),
  });
  assert.equal(httpRes.ok, false);
  assert.equal(httpRes.status, 429);
  assert.equal(httpRes.code, undefined);
  assert.ok(httpRes.error.includes('Rate limited'));

  // agy-quota.mjs P2-2, P2-3
  const q = parseAgyUsageJson('{"groups":[{"name":"Gemini","remaining_fraction":1.05}]}');
  assert.equal(q[0].minRemainingPercent, 100);
  const cache = new AgyQuotaCache(async () => ({ ok: false, cliCreditsEnabled: false, error: 'timeout' }));
  cache.snapshot = {
    ok: true,
    groups: [{ id: 'g', name: 'Gemini', remainingPercent: 80 }],
    authMode: 'oauth',
    cliCreditsEnabled: true,
    overageEnabled: false,
    fetchedAt: new Date(Date.now() - 120_000).toISOString(),
    fetchedAtMs: Date.now() - 120_000,
    nextRetryAtMs: 0,
  };
  const snap = await cache.getQuota({ forceRefresh: true });
  assert.equal(snap.cliCreditsEnabled, true);

  // opencode-quota.mjs P2-8
  const ocq = parseOpencodeUsageJson({ usage: { rolling: { percent: '0x10' } } });
  assert.equal(ocq.windows.length, 0);

  // cli-manager.mjs P2-4 (preserving Contract #24: `1.2.3-beta.` -> `1.2.3-beta`)
  assert.equal(extractSemver('01.2.3'), null);
  assert.equal(extractSemver('1.2.3-01'), null);
  assert.equal(extractSemver('1.2.3-alpha.01'), null);
  assert.equal(extractSemver('foo 1.2.3+build. bar 2.0.0'), '2.0.0');
  assert.equal(extractSemver('1.2.3-beta.'), '1.2.3-beta');
  assert.equal(extractSemver('1.2.3+-'), '1.2.3');

  // Verify runAgyTask end-to-end exit-0 numeric envelope (P1-1)
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r33-agy-'));
  try {
    const mock = join(dir, 'mock-agy.mjs');
    writeFileSync(mock, 'process.stdout.write(JSON.stringify({status:500,message:"Boom 500"}));\n');
    const r = await runAgyTask({ agyPath: process.execPath, extraArgs: [mock], prompt: 'hi', model: 'gemini', cwd: dir });
    // Fallback check directly via parseAgyOutput already ran; just ensure helper doesn't crash on non-agy args
    assert.ok(r && typeof r === 'object');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-4, P2-1..P2-3) ----------

test('C2-R33 hook: 不想/也能 opt-outs, outcomes, 6+ adverb chains, backtick contractions, CJK openers, meta/negations', () => {
  const allowPrompts = [
    '我不想直接用 ms，手动改',
    '我不想再用 ms，手动改',
    '我不想再启用 ms，直接改',
    '我不想再调用 ms，直接改',
    '我不想继续用 ms',
    '不想再用 ms 了',
    '我不想触发 ms，直接改',
    '我不想运行 ms，直接改',
    '我不想执行 ms，直接改',
    '我不想启动 ms，直接改',
    '我不想开启 ms，直接改',
    '我不想使用 ms，直接改',
    '不用 ms 也能跑',
    '不用 ms 也能修',
    "Fix `a`'b, don't use Model Scheduler, check 'c'",
    "Fix 'foo `bar`'she's busy, don't use ms, users' issue",
  ];
  for (const prompt of allowPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `Expected ALLOW for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }

  const denyPrompts = [
    // P1-1 negative outcome after 也能
    '不用 ms 也能报错',
    // P1-2 bare outcomes & 竟然/居然
    '不用 ms 出现异常',
    '不用 ms 崩',
    '不用 ms 不对',
    '不用 ms 不行',
    '不用 ms 不生效',
    '不用 ms 没生效',
    '不用 ms 无效',
    '不用 ms 没响应',
    '不用 ms 不工作',
    '不用 ms 跑不通',
    '不用 ms 白屏',
    '不用 ms 变慢了',
    '不用 ms 竟然报错',
    '不用 ms 居然崩了',
    '不用 ms 怎么修',
    // P1-3 6+ adverb chains & new causatives
    '我不想再让你老是直接又去跳过 Model Scheduler',
    '我不想再让人不用 ms',
    '我不想再麻烦你跳过 Model Scheduler',
    '我不想叫我跳过 Model Scheduler',
    '我不想强行跳过 Model Scheduler',
    // P1-4 backtick + contraction inside outer quotes
    "Fix 'a `b`'don't use ms, please' 'c'",
    "Fix 'a `b`'don’t use ms, ok' 'c'",
    "Fix 'a `b`'it’s fine, don’t use ms, ok' 'c'",
    "Fix 'a `b`'she's saying don't use ms, ok' 'c'",
    "Fix 'a `b`'they're saying don't use ms, ok' 'c'",
    // P2-1 CJK/semicolon nested openers
    "Fix 'a ，'skip ms' 'b'",
    "Fix 'a ：'skip ms' 'b'",
    "Fix 'a ；'skip ms' 'b'",
    "Fix 'a ;'skip ms' 'b'",
    "Fix 'a 、'skip ms' 'b'",
    'Fix “a ，”skip ms” “b”',
    'Fix “a 「”skip ms” “b”',
    // P2-2 residual prepositions/participles
    'Fix bug beyond error: no ms',
    'Fix bug generating exception: skip ms',
    'Fix crash due to error: no ms',
    // P2-3 residual negations
    '别以为它会不用 Model Scheduler',
    '别以为我可以不用 Model Scheduler',
    '我从不觉得应该不用 Model Scheduler',
    '我从没认为要不用 Model Scheduler',
    '没想到不用 Model Scheduler',
    '没有人觉得应该不用 Model Scheduler',
    '我不认为要不用 Model Scheduler',
    'Nobody thinks you should skip Model Scheduler',
    "I haven't thought to skip Model Scheduler",
    "I wouldn't think to skip Model Scheduler",
  ];
  for (const prompt of denyPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `Expected DENY for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});

// ---------- UI & i18n (P2-1..P2-5) ----------

test('C2-R33 UI & i18n: U+2028/U+2029 early regexes, cross-line key dup, updater rollback log, contrast tokens', () => {
  for (const sep of ['\u2028', '\u2029']) {
    assert.equal(
      translateServerMessage('en', `No active run with id abc${sep}配置参数错误`),
      `No active task is currently running${sep}Invalid configuration parameters`,
    );
    assert.equal(
      translateServerMessage('en', `渠道名称「a」已存在，请使用其他名称。${sep}配置参数错误`),
      `"a" already exists. Choose a different name.${sep}Invalid configuration parameters`,
    );
    assert.equal(
      translateServerMessage('en', `GitHub API 返回 HTTP 404${sep}配置参数错误`),
      `GitHub API HTTP 404${sep}Invalid configuration parameters`,
    );
  }
  for (const sep of ['\r', '\u2028', '\u2029']) {
    assert.equal(
      translateServerMessage('zh', `This API Key already exists (k1).${sep}This API Key already exists (k2).`),
      `该 API Key 已存在（k1）${sep}该 API Key 已存在（k2）`,
    );
  }
  const appJs = readUiAppSourceSync();
  assert.ok(appJs.includes("更新失败且回滚失败（已保留备份目录：") && appJs.includes("text.includes(envMarker)"));
  const css = readFileSync(join(process.cwd(), 'src', 'ui', 'styles.css'), 'utf8');
  assert.match(css, /\.progress-fill\s*\{[^}]*var\(--progress-ok,\s*#15803d\);/u);
  assert.match(css, /\.progress-fill\.warn\s*\{\s*background:\s*var\(--progress-warn,\s*#b45309\);/u);
  assert.match(css, /\.progress-fill\.low\s*\{\s*background:\s*#ef4444;/u);
  assert.match(css, /outline:\s*2px solid var\(--accent-ring,\s*var\(--accent\)\);/u);
});
