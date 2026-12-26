import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { extractErrorArrayText } from '../src/server/runners/base.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { translateServerMessage } from '../src/ui/i18n.js';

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

function withHookFixture(prompt, fn, { transcriptExtra = [], toolCallOverride = null, modelName = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r22-hook-'));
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
  const lines = [{ type: 'USER_INPUT', content: prompt }, ...transcriptExtra];
  writeFileSync(trPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  const defaultTc = { name: 'edit_file', args: { Path: join(ws, 'src', 'app.js') } };
  try {
    return fn(
      runHook(
        {
          hookEventName: 'PreToolUse',
          toolCall: toolCallOverride ? toolCallOverride(ws) : defaultTc,
          workspacePaths: [ws],
          cwd: ws,
          transcriptPath: trPath,
          lastUserInput: prompt,
          ...(modelName ? { modelName } : {}),
        },
        { PLUGIN_DATA: dataDir },
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function streamChunks(chunks, secrets = []) {
  const d = createDeltaRedactor(secrets);
  let out = '';
  for (const ch of chunks) out += d.write(ch);
  out += d.flush();
  return out;
}

// ---------- Core Server: redactor.mjs (P1-1..P1-6) ----------

test('C2-R22 redactor P1-1..P1-5: suppressSyntheticPrefix handles quotes+ws, %, chained Bearer, URL schemes, and KV keys', () => {
  const pad = ' '.repeat(600);
  const cases = [
    // P1-1: whitespace after opening quote
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', '" MYSECRET123456"'], forbid: ['MYSECRET123456', 'bearer'] },
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', "' MYSECRET123456'"], forbid: ['MYSECRET123456', 'bearer'] },
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', '\\"', ' MYSECRET123456'], forbid: ['MYSECRET123456', 'bearer'] },
    // P1-2: percent-encoded token
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', '%2FMYSECRET123456'], forbid: ['MYSECRET123456', 'bearer'] },
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', 'abc%20MYSECRET123456'], forbid: ['MYSECRET123456', 'bearer'] },
    // P1-3: consecutive Bearer prefix
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', 'Bearer ', 'MYSECRET123456'], forbid: ['MYSECRET123456'] },
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', '"Bearer MYSECRET123456"'], forbid: ['MYSECRET123456'] },
    // P1-4: URL scheme before ://
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', 'https', '://u:MYSECRET1234@h'], forbid: ['MYSECRET1234'] },
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', 'abcdefg', 'https://u:MYSECRET1234@h'], forbid: ['MYSECRET1234'] },
    // P1-5: KV key names before :
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', 'api_key:MYSECRET1234'], forbid: ['MYSECRET1234'] },
    { chunks: [`OPENAI_API_KEY=${pad}`, 'Bearer ', 'authorization:MYSECRET1234'], forbid: ['MYSECRET1234'] },
  ];
  for (const { chunks, forbid } of cases) {
    const out = streamChunks(chunks);
    for (const bad of forbid) {
      assert.ok(!out.toLowerCase().includes(bad.toLowerCase()), `leaked ${bad} in: ${out.slice(-80)}`);
    }
  }
  // Exact single-shot parity on base short & long Bearer
  assert.equal(streamChunks([`OPENAI_API_KEY=${pad}`, 'bearer ', 'foo']), redactSecrets(`OPENAI_API_KEY=${pad}bearer foo`));
  assert.equal(
    streamChunks([`OPENAI_API_KEY=${pad}`, 'Bearer ', 'MYSECRET123456']),
    redactSecrets(`OPENAI_API_KEY=${pad}Bearer MYSECRET123456`),
  );
  // Contract #9 preserved
  const c9 = streamChunks([`OPENAI_API_KEY=${pad}`, 'Bearer ', '"MYSECRET123456"']);
  assert.ok(!c9.includes('MYSECRET123456'));
  assert.ok(!c9.toLowerCase().includes('bearer'));
  assert.ok(c9.endsWith('"[redacted]"'));
});

test('C2-R22 redactor P1-6: URL authority split between inner scheme slashes with crossing variant', () => {
  const shortOut = streamChunks(['https://u:aaahttps:/', '/u2:MYSECRET1234@h'], ['ahttps://']);
  assert.ok(!shortOut.includes('MYSECRET1234'), `short leak: ${shortOut}`);
  assert.ok(!shortOut.includes('aaahttps'), `short userinfo leak: ${shortOut}`);

  const longOut = streamChunks([`https://u:${'a'.repeat(520)}https:/`, '/u2:MYSECRET1234@h'], ['ahttps://']);
  assert.ok(!longOut.includes('MYSECRET1234'), `long leak: ${longOut.slice(-80)}`);
  assert.ok(!longOut.includes('aaa'), `long userinfo leak: ${longOut.slice(0, 40)}`);

  const nestedOut = streamChunks([`https://u:${'a'.repeat(520)}https:/`, '/u2:PASS2@h'], ['ahttps://u2']);
  assert.ok(!nestedOut.includes('PASS2'), `nested leak: ${nestedOut.slice(-80)}`);
  assert.ok(!nestedOut.includes('aaa'), `nested userinfo leak: ${nestedOut.slice(0, 40)}`);

  // Contract #7 preserved
  const c7 = streamChunks([`https://u:${'a'.repeat(520)}https:`, '/'], []);
  assert.ok(c7.endsWith('https:/'), `expected trailing https:/, got ${c7.slice(-20)}`);
});

// ---------- Hooks: trigger-hook.mjs (P1-1, P1-2, P2-1..P2-6) ----------

test('C2-R22 trigger-hook P1-1, P2-1, P2-2: unified quotes, fenced blocks, backticks, mixed pairs', () => {
  const mustDeny = [
    "'不用ms'不该放行",
    "他说'不用ms'不行",
    "用户反馈'不用 Model Scheduler'依然被拦截",
    "测试'skip ms'不生效",
    "测试'skip Model Scheduler'不生效",
    "修复'don't use ms'误判",
    "```\ndon't use ms\n``` fix bug",
    '```\nno ms\n``` in the test output',
    'v1‘不用ms’不该放行',
    '‘不用ms’v1不生效',
    '他说‘不用ms’bug',
    "Test ‘不用ms' 不该放行",
    "Test '不用ms’ 不该放行",
    'Test “skip ms" bug',
  ];
  for (const prompt of mustDeny) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for: ${prompt}`);
    });
  }
  const mustAllow = [
    "Fix bug, don't use ms",
    "Fix `“` parsing, don't use ms, it's fine”",
    "Fix `‘` parsing, don't use ms, it's fine’",
  ];
  for (const prompt of mustAllow) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `expected allow for: ${prompt}`);
    });
  }
});

test('C2-R22 trigger-hook P1-2 & P2-3: eager/malformed run_code_implement guards & Orchestrator malformed/direct yield', () => {
  const badTranscripts = [
    [{ name: 'mcp_model-scheduler_scheduler_run_code_implement', ToolName: 'other_tool', args: { task: 'x' } }],
    [{ name: 'mcp_model-scheduler_scheduler_run_code_implement', serverName: 'other_server', args: { task: 'x' } }],
    [{ name: 'run_code_implement', args: { task: 'x' }, argsJson: '{"ServerName":"other"' }],
    [{ name: 'call_mcp_tool', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' }, argsJson: '{"ServerName":"other"' }],
  ];
  for (const tcs of badTranscripts) {
    withHookFixture(
      'Fix bug',
      (out) => {
        assert.equal(out.decision, 'deny', `expected deny for transcript call: ${JSON.stringify(tcs)}`);
      },
      {
        transcriptExtra: [
          { type: 'TOOL_CALL', status: 'DONE', tool_calls: tcs },
          { type: 'GENERIC', status: 'DONE' },
        ],
      },
    );
  }

  // P2-3: Orchestrator yield on malformed call_mcp_tool referencing scheduler run tool & direct run_code_implement
  withHookFixture(
    'Plan task',
    (out) => {
      assert.equal(out.decision, 'deny');
    },
    {
      modelName: 'Orchestrator (Neon)',
      toolCallOverride: () => ({
        name: 'call_mcp_tool',
        argsJson: '{"ServerName":"model-scheduler_scheduler","ToolName":"run_detail_plan"',
      }),
    },
  );
  withHookFixture(
    'Implement task',
    (out) => {
      assert.equal(out.decision, 'deny');
    },
    {
      modelName: 'Orchestrator (Neon)',
      toolCallOverride: () => ({
        name: 'run_code_implement',
        args: { task: 'x' },
      }),
    },
  );
});

test('C2-R22 trigger-hook P2-4..P2-6: residual negations, descriptive no ms, and zhOptOutRe', () => {
  for (const prompt of [
    "I'm not proposing to skip ms",
    'Stop encouraging users to skip ms',
    'Avoid telling users to skip ms',
    "We'd rather you not skip Model Scheduler",
    "It's banned to bypass ms",
    'Not once did I say skip ms',
    '我从来没说过不用 ms',
    '我啥时候说过不用 ms',
    '没有人允许你不用 ms',
    '不要自作主张不用 ms',
    '你无权跳过 ms',
    'Result: no ms',
    'Fix zero|no ms',
    'Compare 0 vs no ms',
    'Currently no ms',
    'The spec mentions no ms',
    '检查不用 ms 的场景',
    '优化不用 ms 性能',
    '修复不用 ms 崩溃',
    '把不用 ms 改成默认开启',
    '跳过 ms 节点后状态错误',
  ]) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for: ${prompt}`);
    });
  }
  withHookFixture('不启动 ms，修一下拼写', (out) => {
    assert.equal(out.decision, undefined);
  });
});

// ---------- Runners & Integrations (P1-1..P1-4, P2-1..P2-5) ----------

test('C2-R22 runners P1-1..P1-4: opencode part.error/tool_use, agy outer/prior error, claude result ok', async () => {
  const ocDir = mkdtempSync(join(tmpdir(), 'ms-c2r22-oc-'));
  const fakeOc = join(ocDir, 'opencode');
  const runOcLine = async (lineObj) => {
    writeFileSync(fakeOc, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify(lineObj))});\n`, { mode: 0o755 });
    return runOpencodeTask({
      executable: fakeOc,
      model: 'm1',
      prompt: 'hi',
      workspacePath: ocDir,
      stage: 'plan',
      timeoutSec: 10,
    });
  };
  try {
    // P1-1: non-descriptive ev.error falls back to part.error coherently
    const r1 = await runOcLine({
      type: 'error',
      error: { type: 'api_error', code: 500 },
      part: { error: { message: 'Part real error', data: { statusCode: 429, code: 'RATE_PART' } } },
    });
    assert.equal(r1.status, 429);
    assert.equal(r1.code, 'RATE_PART');
    assert.match(r1.error, /Part real error/u);

    // P1-2: tool_use event does NOT pull status/code from ev.part.error
    const r2 = await runOcLine({
      type: 'tool_use',
      error: 'outer tool crash',
      part: { type: 'tool', error: { status: 404, code: 'ENOENT' } },
    });
    assert.equal(r2.status ?? null, null);
    assert.equal(r2.code || '', '');
    assert.equal(r2.error, 'outer tool crash');

    // P2-1: extractRetryInfo skips invalid status string and zero retryAfterMs
    const r3 = await runOcLine({
      type: 'retry',
      attempt: 3,
      error: { status: 'error', statusCode: 429, retryAfterMs: 0, data: { retryAfterMs: 45000, message: 'rate limited' } },
    });
    assert.equal(r3.status, 429);
    assert.match(r3.error, /45s/u);
  } finally {
    rmSync(ocDir, { recursive: true, force: true });
  }

  // P1-3: agy-runner generic result string never shadows outer ev.error or prior error event
  assert.equal(
    parseAgyOutput(JSON.stringify({ event: 'result', result: { status: 'ERROR' }, error: 'Quota exceeded' })).parsedError,
    'Quota exceeded',
  );
  assert.equal(
    parseAgyOutput(
      [JSON.stringify({ event: 'error', message: 'Quota exceeded' }), JSON.stringify({ event: 'result', result: { status: 'ERROR' } })].join('\n'),
    ).parsedError,
    'Quota exceeded',
  );
  assert.equal(
    parseAgyOutput(JSON.stringify({ event: 'result', result: { status: 'CANCELLED' }, error: 'User cancelled' })).parsedError,
    'User cancelled',
  );

  // P1-4: claude-runner prefers errors[] over benign result: 'ok'
  const clDir = mkdtempSync(join(tmpdir(), 'ms-c2r22-cl-'));
  const fakeCl = join(clDir, 'claude');
  writeFileSync(
    fakeCl,
    `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify({ type: 'result', is_error: false, result: 'ok', error: { type: 'api_error', message: '   ' }, errors: ['real quota error'] }))});\n`,
    { mode: 0o755 },
  );
  try {
    const cr = await runClaudeTask({
      executable: fakeCl,
      prompt: 'hi',
      model: 'claude-3-7-sonnet',
      apiKey: 'sk-test',
      workspacePath: clDir,
      stage: 'plan',
      timeoutSec: 10,
    });
    assert.equal(cr.ok, false);
    assert.equal(cr.error, 'real quota error');
  } finally {
    rmSync(clDir, { recursive: true, force: true });
  }
});

test('C2-R22 runners P2-2..P2-5: base nested arrays, data.status, deep error.error/data.errors, balance trailing dot', async () => {
  // P2-2: base extractErrorArrayText
  assert.equal(extractErrorArrayText([['inner error']]), 'inner error');
  assert.equal(extractErrorArrayText([{ code: 'E1', data: { errors: ['nested data err'] } }]), 'nested data err');
  assert.equal(extractErrorArrayText([{ code: 'E1', error: { data: { errors: ['deep data err'] } } }]), 'deep data err');
  assert.equal(extractErrorArrayText([{ code: 'E1', error: 'quota exceeded' }]), 'quota exceeded');
  assert.equal(extractErrorArrayText([{ code: 'E1', error: { detail: 'real reason' } }]), 'real reason');
  assert.equal(extractErrorArrayText([{ error: { msg: 'real reason' } }]), 'real reason');
  assert.equal(extractErrorArrayText([{ code: 'E1', error: { error: { message: 'deep nested' } } }]), 'deep nested');
  assert.equal(extractErrorArrayText([{ code: 'E1', data: { detail: 'data detail' } }]), 'data detail');

  // P2-3 & P2-4: dsh, codex, http
  const dshS = parseDshOutput(JSON.stringify({ type: 'error', error: { data: { status: 429, code: 'RATE', message: 'limited' } } }));
  assert.equal(dshS.status, 429);
  assert.match(dshS.error, /HTTP 429/u);
  assert.equal(
    parseDshOutput(JSON.stringify({ type: 'error', error: { code: 'E1', error: { data: { message: 'deep msg' } } } })).error,
    'E1: deep msg',
  );
  assert.equal(
    parseCodexNdjson(JSON.stringify({ type: 'error', message: 'outer', item: { error: { error: { errors: ['deep item err'] } } } })).error,
    'deep item err',
  );
  assert.equal(
    parseCodexNdjson(JSON.stringify({ type: 'error', message: 'outer', item: { error: { data: { errors: ['deep data err'] } } } })).error,
    'deep data err',
  );
  const hChat = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"error":{"code":"E1","error":{"data":{"message":"deep data msg"}}},"message":"generic"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.match(hChat.error, /deep data msg/u);

  const hResp = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"status":"failed","error":{"code":"E1","error":{"errors":["deep err"]}},"message":"generic"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.match(hResp.error, /deep err/u);

  // P2-5: balance.mjs trailing-dot FQDN official hosts
  let openaiProbed = false;
  const ds = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com./v1',
    apiKey: 'sk-ds-test-123456',
    fetchImpl: async () =>
      new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '10.00' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(ds.ok, true);
  assert.equal(ds.source, 'deepseek');

  const ms = await queryKeyBalance({
    baseUrl: 'https://api.moonshot.ai./v1',
    apiKey: 'sk-ms-test-123456',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: true, code: 0, data: { available_balance: 5.5 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(ms.ok, true);
  assert.equal(ms.currency, 'USD');

  const oa = await queryKeyBalance({
    baseUrl: 'https://api.openai.com./v1',
    apiKey: 'sk-oa-test-123456',
    fetchImpl: async () => {
      openaiProbed = true;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(openaiProbed, false);
  assert.equal(oa.supported, false);
});

// ---------- UI & i18n (P2-1..P2-5) ----------

test('C2-R22 i18n P2-1..P2-5: rollback double-wrap/literal delimiter, multiline entity rules, substring hijack, empty dl asset', () => {
  // P2-1: truncated nested rollback does not double-wrap; complete nested missing outer sep does not steal inner sep
  const trunc = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/outer）：更新失败且回滚失败（已保留备份目录：/tmp/trunc | 回滚错误：rbErr',
  );
  assert.equal((trunc.match(/backup directory preserved:/gu) || []).length, 1, `double-wrapped: ${trunc}`);

  const stolen = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/outer）：更新失败且回滚失败（已保留备份目录：/tmp/inner）：inUp | 回滚错误：inRb',
  );
  assert.equal((stolen.match(/backup directory preserved:/gu) || []).length, 1, `double-wrapped: ${stolen}`);

  // P2-4: literal `）：` inside backupDir
  const litDir = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/dir）：real）：outerErr | 回滚错误：rbErr',
  );
  assert.match(litDir, /backup directory preserved: \/tmp\/dir）：real\): outerErr \| Rollback error: rbErr/u);

  // P2-2: multiline API key labels stay intact
  const mlKey = translateServerMessage('en', 'This API Key already exists (line1\nAnother update is already running)');
  assert.match(mlKey, /line1\nAnother update is already running/u);
  assert.ok(!/in progress/iu.test(mlKey));

  // P2-3: anchored status/entity rules beat broad .includes
  const noRun = translateServerMessage('en', 'No active run with id Another update is already running.');
  assert.ok(!/in progress/iu.test(noRun), `hijacked: ${noRun}`);
  const ghHttp = translateServerMessage('en', 'GitHub API 返回 HTTP 503 Another update is already running');
  assert.equal(ghHttp, 'GitHub API HTTP 503 Another update is already running');
  const dupBracket = translateServerMessage('en', '渠道名称「a」Another update is already running」已存在，请使用其他名称。');
  assert.match(dupBracket, /a」Another update is already running/u);
  assert.ok(!/in progress/iu.test(dupBracket));

  // P2-5: empty asset name before `...` omits stray `(.)`
  assert.equal(translateServerMessage('en', '发现新版本 v2.0.0，正在下载 ...'), 'New version available: v2.0.0');
});
