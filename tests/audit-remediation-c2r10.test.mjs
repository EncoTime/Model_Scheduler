import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { fetchWithRetry } from '../src/server/net-retry.mjs';
import { isValidLogDir } from '../src/server/logger.mjs';
import {
  queryKeyBalance,
  queryNewApiSystemBalance,
  queryPackyTokenUsage,
} from '../src/server/balance.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import {
  fetchHttpModels,
  parseAgyModelsOutput,
  parseOpencodeModelsOutput,
  verifyAuthenticatedKeyEndpoint,
} from '../src/server/catalog.mjs';
import { matchQuotaGroup } from '../src/server/agy-quota.mjs';
import { fetchOpencodeGoUsage } from '../src/server/opencode-quota.mjs';
import { extractPackyCatalogSummary } from '../src/server/packycode.mjs';
import { decodeSkillFrontmatterDescription } from '../src/server/triggers.mjs';
import { formatQuotaWindowI18n } from '../src/ui/i18n.js';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

const HOOK_SCRIPT = join(process.cwd(), 'plugin', 'scripts', 'trigger-hook.mjs');

function runHook(payload, env = {}) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  return res.stdout.trim() ? JSON.parse(res.stdout.trim()) : {};
}

// ---------- Core Server (P0-1, P0-2, P1-3, P2-4, P2-5) ----------

test('C2-R10 redactor P0-1: processUrlAuthorityPreColon never leaks known variants spanning ":"', () => {
  for (const [secret, sample] of [
    ['MYUSER_99:MYPASS_99', 'https://MYUSER_99:MYPASS_99@example.com/path'],
    ['MYUSER_99:12345', 'https://MYUSER_99:12345/api'],
    ['URLTOK_77_https:', 'see URLTOK_77_https://host.example/ok'],
  ]) {
    for (const chunkSize of [1, 3, 7, 15, sample.length]) {
      const r = createDeltaRedactor([secret]);
      let out = '';
      for (let i = 0; i < sample.length; i += chunkSize) {
        out += r.write(sample.slice(i, i + chunkSize));
      }
      out += r.flush();
      assert.equal(
        out.includes(secret),
        false,
        `secret leaked for chunkSize=${chunkSize}: ${out}`,
      );
      if (secret === 'MYUSER_99:MYPASS_99') {
        assert.equal(out.includes('MYUSER_99'), false, `prefix leaked: ${out}`);
        assert.equal(out.includes('MYPASS_99'), false, `suffix leaked: ${out}`);
      }
    }
  }
});

test('C2-R10 redactor P0-2: overflow splitAt never leaks prefix of known variants spanning splitAt', () => {
  const secret1 = 'MYKEY_api_key=VAL_99';
  const secret2 = 'MYKEY_OPENAI_API_KEY=VAL_99';
  for (const secret of [secret1, secret2]) {
    const pad = 'a'.repeat(530);
    const input = `${pad} ${secret} tail`;
    const r = createDeltaRedactor([secret]);
    const out = r.write(input) + r.flush();
    assert.equal(out.includes(secret), false, `full secret leaked: ${out}`);
    assert.equal(out.includes('MYKEY_'), false, `prefix leaked: ${out}`);
    assert.equal(out.includes('VAL_99'), false, `value leaked: ${out}`);
  }
});

test('C2-R10 redactor P1-3: flush() redacts drainingPortBuf, drainingUrlTail, and drainingAuthRaw', () => {
  const r1 = createDeltaRedactor([':12345']);
  const out1 = r1.write('https://example.com:12345') + r1.flush();
  assert.equal(out1.includes(':12345'), false, `drainingPortBuf leaked: ${out1}`);

  const r2 = createDeltaRedactor(['https:/']);
  const out2 = r2.write('https://u:p@https:/') + r2.flush();
  assert.equal(out2.includes('https:/'), false, `drainingUrlTail leaked: ${out2}`);

  const r3 = createDeltaRedactor(['Bearer']);
  const out3 = r3.write('Authorization: Bearer') + r3.flush();
  assert.equal(out3.includes('Bearer'), false, `drainingAuthRaw leaked: ${out3}`);
});

test('C2-R10 net-retry P2-4: mutating array headers inside fetchImpl preserves headers & redirect:error on retry', async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    seen.push({ headers: init.headers.map((p) => [...p]), redirect: init.redirect });
    init.headers.length = 0; // simulate mutating caller's array
    if (seen.length === 1) {
      return new Response('busy', { status: 503 });
    }
    return new Response('ok', { status: 200 });
  };
  const res = await fetchWithRetry('https://api.example.com/v1/models', {
    fetchImpl,
    headers: [['Authorization', 'Bearer sk-test-1234']],
    maxRetries: 1,
    timeoutMs: 2000,
    readBody: 'text',
  });
  assert.equal(res.response.status, 200);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0].headers, [['Authorization', 'Bearer sk-test-1234']]);
  assert.deepEqual(seen[1].headers, [['Authorization', 'Bearer sk-test-1234']]);
  assert.equal(seen[0].redirect, 'error');
  assert.equal(seen[1].redirect, 'error');
});

test('C2-R10 logger P2-5: rejects /var/root and /private/var/root log paths', () => {
  for (const p of ['/var/root', '/var/root/logs', '/private/var/root', '/private/var/root/app.log']) {
    assert.equal(isValidLogDir(p), false, `expected forbidden for ${p}`);
  }
});

// ---------- Runners & Integrations (P1-1..P1-10 + P2s) ----------

test('C2-R10 balance P1-1: OpenRouter /auth/key -> /credits fallback checks crUsedNum (not usedNum)', async () => {
  // Case A: /auth/key has usage: 1.5, /credits has corrupt total_usage: "bad" -> MUST NOT return 100% remaining from /credits
  const rA = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async (url) => {
      if (url.endsWith('/auth/key')) {
        return new Response(JSON.stringify({ data: { limit: null, usage: 1.5 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { total_credits: 100, total_usage: 'bad' } }), { status: 200 });
    },
  });
  assert.equal(rA.unlimited, true);
  assert.equal(rA.accountScoped, undefined);

  // Case B: /auth/key has usage: null, /credits has valid total_credits: 100, total_usage: 25 -> MUST return $75 remaining
  const rB = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async (url) => {
      if (url.endsWith('/auth/key')) {
        return new Response(JSON.stringify({ data: { limit: null, usage: null } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { total_credits: 100, total_usage: 25 } }), { status: 200 });
    },
  });
  assert.equal(rB.ok, true);
  assert.equal(rB.accountScoped, true);
  assert.equal(rB.remaining, 75);
  assert.equal(rB.used, 25);
});

test('C2-R10 balance P1-8: PackyCode does not classify "Token quota exhausted" as auth_failed', async () => {
  const r1 = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-packy-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: false, message: 'Token quota exhausted' }), { status: 200 }),
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.errorCode, 'query_failed');

  const r2 = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-packy-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: false, message: 'Invalid token' }), { status: 200 }),
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.errorCode, 'auth_failed');
});

test('C2-R10 balance P1-9: rejects negative and non-finite numeric values across providers', async () => {
  const orNeg = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: { limit: -10, usage: 0 } }), { status: 200 }),
  });
  assert.equal(orNeg.ok, false);

  const orInf = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async () =>
      new Response('{"data":{"limit":1e309,"usage":0}}', { status: 200 }),
  });
  assert.equal(orInf.ok, false);

  const relayNegUsage = await queryKeyBalance({
    providerId: 'p1',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-relay-test',
    fetchImpl: async (url) => {
      if (url.includes('/subscription')) {
        return new Response(JSON.stringify({ hard_limit_usd: 100 }), { status: 200 });
      }
      if (url.includes('/usage')) {
        return new Response(JSON.stringify({ total_usage: -500 }), { status: 200 });
      }
      return new Response('', { status: 404 });
    },
  });
  assert.equal(relayNegUsage.ok, false);

  const packyNeg = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-packy-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: { total_available: -100, total_granted: 1000, total_used: 0 } }), {
        status: 200,
      }),
  });
  assert.equal(packyNeg.ok, false);

  const sysInf = await queryNewApiSystemBalance({
    consoleUrl: 'https://www.packyapi.ai',
    systemAccessToken: 'sys-tok',
    userId: '1',
    fetchImpl: async () => new Response('{"data":{"quota":1e309,"used_quota":0}}', { status: 200 }),
  });
  assert.equal(sysInf.ok, false);

  const sysNeg = await queryNewApiSystemBalance({
    consoleUrl: 'https://www.packyapi.ai',
    systemAccessToken: 'sys-tok',
    userId: '1',
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: { quota: -500000, used_quota: 0 } }), { status: 200 }),
  });
  assert.equal(sysNeg.ok, false);
});

test('C2-R10 codex P1-2: response.completed/turn.completed with failed/incomplete status or response.error stays error', () => {
  const r1 = parseCodexNdjson(
    JSON.stringify({
      type: 'response.completed',
      response: { status: 'failed', error: { message: 'Quota exceeded' }, usage: { input_tokens: 10, output_tokens: 5 } },
    }),
  );
  assert.match(r1.error, /Quota exceeded/iu);

  const r2 = parseCodexNdjson(
    [
      JSON.stringify({ type: 'error', message: 'Stream dropped' }),
      JSON.stringify({ type: 'turn.completed', status: 'failed', usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join('\n'),
  );
  assert.ok(r2.error, 'failed turn.completed must not clear prior error');
});

test('C2-R10 agy P1-3: event: "result" preserves outer ev.error / ev.errors even when result.status is SUCCESS', () => {
  const whole = parseAgyOutput(
    JSON.stringify({
      event: 'result',
      error: { message: 'Upstream billing error' },
      result: { status: 'SUCCESS', response: 'partial' },
    }),
  );
  assert.match(whole.parsedError, /Upstream billing error/iu);

  const ndjson = parseAgyOutput(
    JSON.stringify({
      event: 'result',
      errors: [{ message: 'Quota limit reached' }],
      result: { status: 'SUCCESS', response: 'partial' },
    }),
  );
  assert.match(ndjson.parsedError, /Quota limit reached/iu);
});

test('C2-R10 http-runner P1-4 & P1-5: HTTP 200 status:"failed" and Responses error details', async () => {
  const rChat = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'chat',
    model: 'm1',
    apiKey: 'sk-test-1234',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'failed', message: 'Rate limit exceeded' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(rChat.ok, false);
  assert.match(rChat.error, /Rate limit exceeded/iu);

  const rResp = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'responses',
    model: 'm1',
    apiKey: 'sk-test-1234',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          status: 'failed',
          error: { type: 'none', message: '   ' },
          message: 'Quota exceeded',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  assert.equal(rResp.ok, false);
  assert.equal(rResp.code, undefined);
  assert.match(rResp.error, /Quota exceeded/iu);

  const rRespStr = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'responses',
    model: 'm1',
    apiKey: 'sk-test-1234',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'failed', error: 'Upstream boom' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(rRespStr.ok, false);
  assert.match(rRespStr.error, /Upstream boom/iu);
});

test('C2-R10 claude P1-6 & P2: collectAssistant errors[], system error event, and parsed.errors[] priority', async () => {
  const p1 = parseClaudeOutput(
    JSON.stringify({ type: 'assistant', message: { content: [] }, errors: [{ message: 'Tool permission denied' }] }),
  );
  assert.equal(p1.isError, true);
  assert.match(String(p1.assistantError), /Tool permission denied/iu);

  const p2 = parseClaudeOutput(
    [
      JSON.stringify({ type: 'system', subtype: 'error', error: { message: 'Context overflow' } }),
      JSON.stringify({ type: 'assistant', message: { content: [] } }),
    ].join('\n'),
  );
  assert.equal(p2.isError, true);

  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r10-claude-'));
  const fakeBin = join(dir, 'claude-fake.mjs');
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({type:'result',is_error:true,error:{type:'api_error',message:'   '},errors:[{message:'Detailed quota error'}]}));\n`,
    { mode: 0o755 },
  );
  try {
    const res = await runClaudeTask({
      executable: fakeBin,
      prompt: 'hi',
      model: 'claude-test',
      workspacePath: dir,
      timeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /Detailed quota error/iu);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2-R10 opencode P1-7: extractRetryInfo reads ev.errors[] / ev.detail / ev.msg when ev.error is missing/blank', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r10-oc-'));
  const fakeBin = join(dir, 'oc-fake.mjs');
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({type:'retry',attempt:1,error:'',errors:[{message:'Retry quota exceeded'}]}));\nconsole.log(JSON.stringify({type:'error',detail:'Fatal upstream detail'}));\n`,
    { mode: 0o755 },
  );
  try {
    const res = await runOpencodeTask({
      executable: fakeBin,
      prompt: 'hi',
      model: 'opencode-go/test',
      workspacePath: dir,
      timeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /Fatal upstream detail/iu);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2-R10 dsh P1-10: result reads ev.text and final falls back to ev.content when ev.text is empty', () => {
  const r1 = parseDshOutput(
    [
      JSON.stringify({ type: 'assistant', text: 'draft' }),
      JSON.stringify({ type: 'result', text: 'final result text' }),
    ].join('\n'),
  );
  assert.match(r1.text, /final result text/u);

  const r2 = parseDshOutput(
    JSON.stringify({ type: 'final', text: '', content: 'final content fallback' }),
  );
  assert.equal(r2.text, 'final content fallback');
});

test('C2-R10 catalog, agy-quota, opencode-quota, packycode P2s', async () => {
  const fetched = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-1234',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ error: { type: 'api_error', message: '   ' }, errors: [{ message: 'Models disabled' }] }),
        { status: 200 },
      ),
  });
  assert.equal(fetched.ok, false);
  assert.match(fetched.error, /Models disabled/iu);

  const verified = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-test-1234',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ error: { type: 'api_error', message: '   ' }, errors: [{ message: 'Key suspended' }] }),
        { status: 200 },
      ),
  });
  assert.equal(verified.ok, false);
  assert.match(verified.error, /Key suspended/iu);

  const agyParsed = parseAgyModelsOutput(
    'service error occurred\ncontext deadline exceeded\nstatus 503\nN/A\ngemini-2.5-pro\n',
  );
  assert.deepEqual(agyParsed, ['gemini-2.5-pro']);

  const ocParsed = parseOpencodeModelsOutput('N/A\nHTTP/1.1\nerror/timeout\nopencode-go/deepseek-v4\n');
  assert.deepEqual(ocParsed, ['opencode-go/deepseek-v4']);

  const groups = [
    { group: 'Gemini Flash', minRemainingPercent: 80 },
    { group: 'Gemini Pro', minRemainingPercent: 60 },
  ];
  for (const m of ['deepseek-argon', 'mistral-orchestrator', 'qwen-argon', 'phi-4-neon', 'jamba-1.5-pro', 'granite-flash']) {
    assert.equal(matchQuotaGroup(groups, m), null, `expected null for non-Gemini model ${m}`);
  }
  assert.equal(matchQuotaGroup(groups, 'Orchestrator (Neon)')?.group, 'Gemini Pro');

  const ocUsage = await fetchOpencodeGoUsage({
    apiKey: 'oc-key',
    fetchImpl: async () =>
      new Response(JSON.stringify({ message: 'Usage temporarily unavailable' }), { status: 200 }),
  });
  assert.equal(ocUsage.ok, false);
  assert.match(ocUsage.error, /Usage temporarily unavailable/iu);

  const packy = extractPackyCatalogSummary({
    usable_group: { Codex: 'codex group', Default: 'default group' },
    inactive_groups: ['codex'],
    data: [
      { model_name: 'gpt-5', enable_groups: ['Codex', 'Default'], supported_endpoint_types: ['openai'] },
    ],
  });
  assert.deepEqual(
    packy.groups.map((g) => g.id),
    ['Default'],
  );
});

// ---------- UI & i18n (P1-1 + P2s) ----------

test('C2-R10 UI & i18n: packyCatalogLoadSeq prevents permanent wedge and window localization rejects invalid multipliers', () => {
  const appSrc = readUiAppSourceSync();
  assert.match(appSrc, /packyCatalogLoadSeq:\s*0/u);
  assert.match(appSrc, /const loadSeq = \+\+uiState\.packyCatalogLoadSeq;/u);
  assert.match(appSrc, /if \(loadSeq === uiState\.packyCatalogLoadSeq\)/u);
  assert.match(appSrc, /if \(key === '__proto__' \|\| key === 'constructor' \|\| key === 'prototype'\) continue;/u);
  assert.match(appSrc, /Object\.hasOwn\(data\.cooldowns,\s*cdKey\)/u);

  for (const bad of ['five-week', 'half-week', '0-week', '1.5-week', 'week-2', 'bi-daily', '2-daily', '2-24h', '2-5h', '0-5h', 'non-5h']) {
    assert.equal(formatQuotaWindowI18n('en', bad), bad, `expected verbatim window label for ${bad}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '5h'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', 'weekly'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '24-hours'), 'Daily Limit');
});

// ---------- Hooks & Triggers (P1-1..P1-5 + P2s) ----------

test('C2-R10 trigger-hook: pickNonEmptyPath, EN/ZH opt-outs, negation punctuation, meta-framing, and YAML inline #', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r10-hook-'));
  const ws = join(dir, 'ws');
  const srcDir = join(ws, 'src');
  const cfgDir = join(dir, 'cfg');
  mkdirSync(srcDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(srcDir, 'app.js'), 'export const x = 1;\n');
  writeFileSync(
    join(cfgDir, 'config.json'),
    JSON.stringify({
      triggerMode: 'global',
      providers: {
        codex_p: { id: 'codex_p', name: 'Codex', kind: 'custom', enabled: true },
      },
      routing: {
        implement: [{ id: 's1', providerId: 'codex_p', model: 'm1', runner: 'codex', enabled: true }],
      },
    }),
  );
  const trPath = join(dir, 'transcript.jsonl');

  const hookEnv = {
    PLUGIN_DATA: cfgDir,
    MODEL_SCHEDULER_DATA_DIR: cfgDir,
    MODEL_SCHEDULER_DISABLE_HOOKS: '',
    MODEL_SCHEDULER_DEPTH: '',
  };
  const basePayload = (toolArgs, opts = {}) => ({
    hookEventName: 'PreToolUse',
    toolCall: { name: 'edit_file', args: toolArgs },
    workspacePaths: [ws],
    transcriptPath: trPath,
    ...opts,
  });

  try {
    // P1-1: Empty primary Path must NOT bypass TargetFile
    writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: '使用ms 修改 src/app.js' })}\n`);
    const p11 = runHook(basePayload({ Path: '', TargetFile: join(srcDir, 'app.js') }), hookEnv);
    assert.equal(p11.decision, 'deny');

    // P2: Natural EN opt-outs allow direct edit
    for (const prompt of [
      'Use ms? Actually avoid the overhead of calling Model Scheduler and fix src/app.js',
      'Stop calling Model Scheduler, just patch src/app.js',
      'No need for Model Scheduler here, fix src/app.js',
      "Don't bother to use Model Scheduler, edit src/app.js",
      'Disable Model Scheduler entirely and edit src/app.js',
      'Disable Model Scheduler right now and edit src/app.js',
      'Skip the overhead of Model Scheduler for src/app.js',
      'Avoid Model Scheduler\nfix src/app.js',
      'Bypass Model Scheduler — just edit src/app.js',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: prompt })}\n`);
      const res = runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: prompt }), hookEnv);
      assert.equal(res.decision, undefined, `expected allow for EN opt-out: ${prompt}`);
    }

    // P1-3: Natural ZH opt-outs allow direct edit
    for (const prompt of [
      '无需调用 Model Scheduler，直接改 src/app.js',
      '不需要调用 Model Scheduler，改一下 src/app.js',
      '不用调用模型调度器，直接改 src/app.js',
      '不要执行三模型，直接改 src/app.js',
      '别运行 Model Scheduler，直接改 src/app.js',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: prompt })}\n`);
      const res = runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: prompt }), hookEnv);
      assert.equal(res.decision, undefined, `expected allow for ZH opt-out: ${prompt}`);
    }

    // P1-4: Strong negation with comma, em-dash, parens, and ZH adverbs still DENY
    for (const prompt of [
      'Use ms: Under no circumstances, skip Model Scheduler when editing src/app.js',
      'Use ms: In no case, bypass Model Scheduler on src/app.js',
      'Use ms: By no means, disable Model Scheduler on src/app.js',
      'Use ms: Never — really — skip Model Scheduler on src/app.js',
      'Use ms: Never (really) skip Model Scheduler on src/app.js',
      '使用ms，不要顺手跳过 Model Scheduler，改 src/app.js',
      '使用ms，别顺便绕过模型调度器，改 src/app.js',
      '使用ms，不要干脆禁用 Model Scheduler，改 src/app.js',
      '使用ms，禁止试图忽略三模型，改 src/app.js',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: prompt })}\n`);
      const res = runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: prompt }), hookEnv);
      assert.equal(res.decision, 'deny', `expected deny for negated opt-out: ${prompt}`);
    }

    // P1-5: Meta-framing, ZH question, quoted user reports, ZH modified target nouns still DENY
    for (const prompt of [
      '使用ms，是否不用 Model Scheduler？',
      '使用ms，修复 trigger-hook.mjs：跳过 Model Scheduler 的判断有问题',
      '使用ms，修复 hook 误判：不用 Model Scheduler 还是被拦',
      '使用ms，用户说「跳过 Model Scheduler」没生效，排查一下',
      '使用ms，用户说"don\'t use Model Scheduler"还是被拦，排查一下',
      '使用ms，修复不用 Model Scheduler 的旧配置问题',
      "Use ms: Fix the hook bug for don't use Model Scheduler",
      'Use ms: Check whether no need to use Model Scheduler allows direct edits in unit test assertions',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: prompt })}\n`);
      const res = runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: prompt }), hookEnv);
      assert.equal(res.decision, 'deny', `expected deny for meta-frame: ${prompt}`);
    }

    // P2: YAML 1.2 inline comment requires whitespace before #
    assert.equal(
      decodeSkillFrontmatterDescription('---\nname: test\ndescription:# not a comment\n---\n'),
      '# not a comment',
    );
    assert.equal(
      decodeSkillFrontmatterDescription('---\nname: test\ndescription: # real comment\n---\n'),
      '',
    );

    // P2: Partial call_mcp_tool args merged with argsJson unlocks edit_file
    writeFileSync(
      trPath,
      [
        JSON.stringify({ type: 'USER_INPUT', content: '使用ms 修改 src/app.js' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            {
              name: 'call_mcp_tool',
              id: 'c1',
              args: { ServerName: 'model-scheduler_scheduler' },
              argsJson: JSON.stringify({ ToolName: 'run_code_implement', Arguments: {} }),
            },
          ],
        }),
        JSON.stringify({ type: 'TOOL_RESULT', toolCallId: 'c1', status: 'DONE' }),
      ].join('\n') + '\n',
    );
    const mergedRes = runHook(basePayload({ Path: join(srcDir, 'app.js') }), hookEnv);
    assert.equal(mergedRes.decision, undefined);

    // P2: artifactDirectoryPath symlink pointing to circular symlink in ws/src does not exempt ws/src edits
    const loopA = join(srcDir, 'loopA');
    const loopB = join(srcDir, 'loopB');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const artLink = join(dir, 'art-link');
    symlinkSync(loopA, artLink);
    writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: '使用ms 修改 src/app.js' })}\n`);
    const cycRes = runHook(
      basePayload({ Path: join(srcDir, 'app.js') }, { artifactDirectoryPath: artLink }),
      hookEnv,
    );
    assert.equal(cycRes.decision, 'deny');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
