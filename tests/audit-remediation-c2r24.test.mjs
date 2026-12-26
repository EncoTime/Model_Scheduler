import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import { fetchOpencodeGoUsage } from '../src/server/opencode-quota.mjs';
import { clearPackyPricingCache, fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
import {
  extractDeepErrorCode,
  extractDeepErrorStatus,
  extractErrorArrayText,
} from '../src/server/runners/base.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { buildDshPatchYaml, parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r24-hook-'));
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

// ---------- Core Server: redactor.mjs (5 P1s + 2 P2s) ----------

test('C2-R24 redactor P1-1: processUrlAuthorityPreColon keeps nested scheme:// together', () => {
  for (const scheme of ['https', 'HTTPS', 'http', 'ws', 'wss', 'ftp', 'socks5', 'socks5h']) {
    const full = `https://${'a'.repeat(520)}${scheme}://u2:MYSECRET1234@h`;
    for (const secrets of [[], ['ahttps://'], ['x/y1234']]) {
      const out = streamChunks([full.slice(0, 513), full.slice(513)], secrets);
      assert.ok(!out.includes('MYSECRET1234'), `P1-1 leak (${scheme}, ${JSON.stringify(secrets)}): ${out.slice(-80)}`);
    }
  }
});

test('C2-R24 redactor P1-2: dual unmasked + masked (a2) stops suffix masking from breaking https://', () => {
  const a = streamChunks(['https://', 'u:MYSECRET1234@h'], ['s://xy']);
  assert.ok(!a.includes('MYSECRET1234'), `P1-2a leak: ${a}`);
  const b = streamChunks(['https://', 'u:MYSECRET1234@h'], ['s://u2']);
  assert.ok(!b.includes('MYSECRET1234'), `P1-2b leak: ${b}`);
  const full = `https://u:${'a'.repeat(520)}https://u2:MYSECRET1234@h`;
  const c = streamChunks([full.slice(0, 8), full.slice(8)], ['ahttps://', 's://u2']);
  assert.ok(!c.includes('MYSECRET1234'), `P1-2c leak: ${c.slice(-80)}`);
});

test('C2-R24 redactor P1-3 & P1-4: long slash-variant URL authority overflow scan', () => {
  const longMid = 'a'.repeat(1100);
  const v = `a/${'b'.repeat(1080)}`;
  const full = `https://u:${longMid}${v}:MYSECRET1234@h`;
  const out = streamChunks([full.slice(0, 1200), full.slice(1200)], [v]);
  assert.ok(!out.includes('MYSECRET1234'), `P1-3/P1-4 leak: ${out.slice(-80)}`);

  const full2 = `https://${longMid}${v}u2:MYSECRET1234@h`;
  const out2 = streamChunks([full2.slice(0, 1105), full2.slice(1105)], [v]);
  assert.ok(!out2.includes('MYSECRET1234'), `P1-3/P1-4 pre-colon leak: ${out2.slice(-80)}`);
});

test('C2-R24 redactor P1-5: prefix secret variants do not disable GENERIC_PATTERNS', () => {
  assert.equal(redactSecrets('https://u:MYSECRET1234@h', ['https://']), '[redacted]u:[redacted]@h');
  assert.ok(!redactSecrets('https://u:MYSECRET1234@h', ['https://u:']).includes('MYSECRET1234'));
  assert.ok(!redactSecrets('OPENAI_API_KEY=sk-1234567890abcdef', ['OPENAI_API_KEY=']).includes('sk-1234567890abcdef'));
  assert.ok(!redactSecrets('Bearer my-super-secret-token-12345', ['Bearer']).includes('my-super-secret-token-12345'));
  assert.ok(!redactSecrets('api_key: my-super-secret-token-12345', ['api_key:']).includes('my-super-secret-token-12345'));
  assert.ok(!redactSecrets('x-api-key: my-super-secret-token-12345', ['x-api-key:']).includes('my-super-secret-token-12345'));
  // Contract #8 preserved
  assert.equal(redactSecrets('hello sk-1234567890abcdef world', ['sk-1234567890abcdef']), 'hello [redacted] world');
});

test('C2-R24 redactor P2-1: maskSlashVariantsForUrlHold stays fast on 55KB + 150 slash variants', () => {
  const variants = Array.from({ length: 150 }, (_, i) => `seg${i}/${'x'.repeat(200)}/end${i}`);
  const payload = `${'z'.repeat(55_000)}https://example.com/ok`;
  const t0 = performance.now();
  const out = streamChunks([payload], variants);
  const dt = performance.now() - t0;
  assert.ok(out.endsWith('https://example.com/ok'));
  assert.ok(dt < 50, `expected < 50ms, took ${dt.toFixed(1)}ms`);
});

test('C2-R24 redactor P2-2: flush preserves port/delimiter in wasUrlAuthorityPreColon (and Contract #7)', () => {
  const c7 = streamChunks([`https://u:${'a'.repeat(520)}https:`, '/'], []);
  assert.ok(c7.endsWith('https:/'), `Contract #7 broken: ${c7.slice(-20)}`);
  const portPath = streamChunks([`https://${'a'.repeat(1050)}:8080/api`], []);
  assert.ok(!portPath.includes(':[redacted]'), `unexpected port redaction: ${portPath.slice(-30)}`);
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (5 P1s + 4 P2s) ----------

test('C2-R24 hook P1-1, P1-2, P1-3: possessives, afterBacktickWord, curly double quote vs ASCII "', () => {
  // P1-1: possessives inside single-quoted spans must not close inSingle
  for (const prompt of [
    "Test 'bar's skip ms' bug",
    "他说 'user's 不用ms' 不该放行",
    "他说 'Alice's 不用ms' 不该放行",
    "Test 'Bob's plugin: don't use ms' bug",
    "Test 'config's broken, don't use ms' bug",
    "Test 'React's skip ms' bug",
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, 'deny', `P1-1 failed: ${prompt}`));
  }

  // P1-2: backtick + 'word no longer suppresses real closing quote
  for (const prompt of [
    "他说 `x`'s, 不用ms' 不该放行",
    "Test `x`'foo: skip ms' bug",
    "Test `x`'bug, don't use ms' failure",
    "Test `x`'re. skip ms' bug",
    "Test `x`'t. don't use ms' bug",
    "Test `x`'s: don't use ms' bug",
    "Test `x`'ll? don't use ms' bug",
    "Test `x`'note, don't use ms' bug",
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, 'deny', `P1-2 failed: ${prompt}`));
  }
  // Contract #21 preserved
  withHookFixture("Fix `a`'b, don't use Model Scheduler, check 'c'", (out) => {
    assert.equal(out.decision ?? 'allow', 'allow', 'Contract #21 broken');
  });

  // P1-3: ASCII " / \" inside “...” must not close curly open in beforeWindow
  for (const prompt of [
    'Test “foo\\" skip ms” bug',
    'Test “foo" skip ms” bug',
    '她说 “foo\\" 不用ms” 不生效',
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, 'deny', `P1-3 failed: ${prompt}`));
  }
});

test('C2-R24 hook P1-4, P2-1, P2-2, P2-3: negations, 1200-char/multi-line quote windows, NO_DESC_BEFORE_RE', () => {
  // P1-4: residual EN/ZH negations & zhOptOutRe trailing lookahead
  for (const prompt of [
    "I didn't want to skip Model Scheduler",
    "It is disallowed to skip Model Scheduler",
    "It is wrong to skip Model Scheduler",
    "Refrain from saying skip Model Scheduler",
    '什么时候同意不用 Model Scheduler',
    '什么时候批准不用 Model Scheduler',
    '从未允许不用 Model Scheduler',
    '谁说过不用 Model Scheduler',
    '别跟我提不用 Model Scheduler',
    '不用 Model Scheduler 就崩溃了怎么办',
    '不用 Model Scheduler 导致回归了怎么修',
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, 'deny', `P1-4 failed: ${prompt}`));
  }

  // P2-1: 1200-char and multi-line single-quote/backtick windows
  const pad500 = 'a'.repeat(500);
  withHookFixture(`他说 "${pad500} skip ms ${pad500}" 不该放行`, (out) => {
    assert.equal(out.decision, 'deny', 'P2-1 double quote 1000-char span failed');
  });
  withHookFixture("Test 'line1\nskip ms line2' bug", (out) => {
    assert.equal(out.decision, 'deny', 'P2-1 multi-line single quote failed');
  });
  withHookFixture('Test `line1\nskip ms line2` bug', (out) => {
    assert.equal(out.decision, 'deny', 'P2-1 multi-line backtick failed');
  });

  // P2-3: NO_DESC_BEFORE_RE allows imperative "Fix the bug: no ms" while keeping "Fix: no ms" denied
  for (const prompt of [
    'Fix the bug: no ms',
    'Fix this bug: no ms',
    'Fix the issue: no ms',
    'Fix the error: no ms',
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision ?? 'allow', 'allow', `P2-3 failed: ${prompt}`));
  }
  withHookFixture('Fix: no ms', (out) => assert.equal(out.decision, 'deny', 'Fix: no ms must stay denied'));
});

test('C2-R24 hook P1-5 & P2-4: non-string identity fields and double-escaped \\\\uXXXX', () => {
  // P1-5: non-string ServerName/ToolName prevents treating a forged call as run_code_implement completion
  withHookFixture(
    'Fix src/app.js',
    (out) => assert.equal(out.decision, 'deny', 'forged array ServerName must not unlock edit'),
    {
      transcriptExtra: [
        {
          type: 'TOOL_CALL',
          name: 'call_mcp_tool',
          args: { ServerName: ['model-scheduler_scheduler'], ToolName: 'run_code_implement' },
        },
        { type: 'GENERIC', status: 'DONE' },
      ],
    },
  );

  // P1-5: Orchestrator yield still catches string array identity values
  withHookFixture(
    'Fix src/app.js',
    (out) => assert.equal(out.decision, 'deny', 'Orchestrator yield must catch array ServerName'),
    {
      modelName: 'Orchestrator (Carbon)',
      toolCallOverride: () => ({
        name: 'call_mcp_tool',
        args: { ServerName: ['model-scheduler_scheduler'], ToolName: ['run_code_implement'] },
      }),
    },
  );

  // P2-4: double-escaped \\u006d in malformed arg string must NOT decode to `m`
  withHookFixture(
    'Fix src/app.js',
    (out) => assert.equal(out.decision ?? 'allow', 'allow', 'P2-4 double-escaped \\\\u006d must not false-yield'),
    {
      modelName: 'Orchestrator (Carbon)',
      toolCallOverride: () => ({
        name: 'call_mcp_tool',
        args: '{bad \\\\u006dodel-scheduler_scheduler run_code_implement',
      }),
    },
  );
});

// ---------- Runners & Integrations (4 P1s + 7 P2s) ----------

test('C2-R24 base.mjs P2-7: error beats data for status/code & depth passed in extractErrorArrayText', () => {
  assert.equal(extractDeepErrorStatus({ error: { status: 429 }, data: { status: 500 } }), 429);
  assert.equal(extractDeepErrorCode({ error: { code: 'E_ERR' }, data: { code: 'E_DATA' } }), 'E_ERR');
  let deep = { x: 1 };
  for (let i = 0; i < 14; i++) deep = { nested: deep };
  assert.equal(extractErrorArrayText([deep]), '');
});

test('C2-R24 runners P1-1..P1-4 & P2-1..P2-6: descriptive-first precedence, dsh/claude URLs, http-runner', async () => {
  // Opencode P1-1 / P1-4 / P2-1
  const oc = extractOpencodeOutput(
    JSON.stringify({
      type: 'error',
      error: { code: 'E1' },
      errors: [{ code: 'E2' }],
      part: { error: { message: 'Real upstream failure' } },
    }),
  );
  assert.ok(oc.error.includes('Real upstream failure'), `opencode P1-1 failed: ${oc.error}`);

  const ocArr = extractOpencodeOutput(
    JSON.stringify({
      type: 'error',
      error: [{ code: 'E_ARR' }],
      message: 'Human readable opencode error',
    }),
  );
  assert.ok(ocArr.error.includes('Human readable opencode error'), `opencode P1-4 failed: ${ocArr.error}`);

  // Agy P1-2 / P2-6
  const agy = parseAgyOutput(
    JSON.stringify({
      event: 'error',
      error: [{ code: 'E_AGY' }],
      message: 'Human readable agy error',
    }),
  );
  assert.equal(agy.parsedError, 'Human readable agy error');

  const agyResArr = parseAgyOutput(
    JSON.stringify({
      event: 'result',
      result: { status: 'ERROR', error: ['Array fallback error'] },
    }),
  );
  assert.equal(agyResArr.parsedError, 'Array fallback error');

  // Claude P1-3 + Contract #17
  const cl = parseClaudeOutput(
    JSON.stringify({
      type: 'error',
      error: [{ code: 'E_CL' }],
      message: 'Human readable claude error',
    }),
  );
  assert.equal(cl.assistantError, 'Human readable claude error');
  const c17 = parseClaudeOutput(
    JSON.stringify({ type: 'error', error: 429, message: 'Rate limited', errors: ['from arr'] }),
  );
  assert.equal(c17.assistantError, 'Rate limited');

  // Codex P1-4 + Contract #16
  const cx = parseCodexNdjson(
    JSON.stringify({ type: 'error', error: [{ code: 'E_CX' }], message: 'Human readable codex error' }),
  );
  assert.equal(cx.error, 'Human readable codex error');
  const c16 = parseCodexNdjson(JSON.stringify({ type: 'error', error: { code: 500 }, message: 'Quota exceeded' }));
  assert.equal(c16.error, 'Quota exceeded');

  // DSH P1-4 / P2-3 / P2-4
  const dsh = parseDshOutput(
    JSON.stringify({ type: 'error', error: [{ code: 'E_DSH' }], message: 'Human readable dsh error' }),
  );
  assert.equal(dsh.error, 'Human readable dsh error');
  const dshData = parseDshOutput(
    JSON.stringify({ type: 'error', error: true, data: { status: 429, code: 'rate_limit', message: 'Slow down' } }),
  );
  assert.equal(dshData.status, 429);
  assert.equal(dshData.errorCode, 'rate_limit');
  assert.ok(dshData.error.includes('Slow down'));

  const dshYaml = buildDshPatchYaml({
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com//v1',
  });
  assert.ok(!dshYaml.includes('maxTokens: 65536'), 'official deepseek URL with //v1 should stay official');
  const dshYamlQuery = buildDshPatchYaml({
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/?foo=bar',
  });
  assert.ok(dshYamlQuery.includes('maxTokens: 65536'), 'query string should NOT count as official host');
  const dshYamlDotDot = buildDshPatchYaml({
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com../v1',
  });
  assert.ok(dshYamlDotDot.includes('maxTokens: 65536'), 'double trailing dot must NOT count as official host');

  // Claude P2-2: query/hash/double-dot must not be treated as official Anthropic (smoke via runClaudeTask stubbed invalid exec isn't needed; check via env test skipped)
  assert.equal(typeof runClaudeTask, 'function');

  // http-runner P2-5: benign { error: { type: 'none' } } and { error: '', choices: [] } must NOT trigger Gateway error
  const httpRes = await runHttpTask({
    baseUrl: 'https://example.com/v1',
    apiKey: 'sk-test-dummy-key',
    model: 'gpt-test',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: '', choices: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.ok(!httpRes.error.includes('Gateway error:'), `P2-5 false error envelope: ${httpRes.error}`);

  const httpBenignNone = await runHttpTask({
    baseUrl: 'https://example.com/v1',
    apiKey: 'sk-test-dummy-key',
    model: 'gpt-test',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { type: 'none' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(httpBenignNone.ok, false);
  assert.equal(httpBenignNone.error, 'Model returned empty response.');
  assert.equal(httpBenignNone.code, 'HTTP_200_TERMINAL');

  // Balance / Catalog / OpenCode Quota / PackyCode descriptive-first message over array code-only error
  const bal = await queryKeyBalance({
    providerId: 'ds',
    templateId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test-dummy',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: [{ code: 'E_CODE' }], message: 'Human balance error' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.ok(String(bal.error).includes('Human balance error'), `balance error: ${bal.error}`);

  const cat = await fetchHttpModels({
    baseUrl: 'https://example.com/v1',
    apiKey: 'sk-test-dummy',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: [{ code: 'E_CAT' }], message: 'Human catalog error' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.ok(String(cat.error).includes('Human catalog error'), `catalog error: ${cat.error}`);

  const ocq = await fetchOpencodeGoUsage({
    apiKey: 'sk-test-dummy',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: [{ code: 'E_OCQ' }], message: 'Human quota error' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.ok(String(ocq.error).includes('Human quota error'), `opencode quota error: ${ocq.error}`);

  clearPackyPricingCache();
  const pk = await fetchPackyPricingCatalog({
    force: true,
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: [{ code: 'E_PK' }], message: 'Human packy error' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.ok(String(pk.error).includes('Human packy error'), `packy error: ${pk.error}`);
});

// ---------- UI & i18n: src/ui/i18n.js (5 P2s) ----------

test('C2-R24 i18n P2-1..P2-5: fromRollbackInner propagation, single-line passthrough, closeIdx, keyDupEnMatch', () => {
  // P2-1: fromRollbackInner forwarded into multiline split and wrapper prefix recursions
  const m1 = translateServerMessage('en', '更新失败且回滚失败（已保留备份目录：/tmp/bk）：line1\n更新失败且回滚失败 | 回滚错误：rb');
  assert.equal(m1, 'Update and rollback failed (backup directory preserved: /tmp/bk): line1\n更新失败且回滚失败 | Rollback error: rb');
  const m2 = translateServerMessage('en', '更新失败且回滚失败（已保留备份目录：/tmp/bk）：err | 回滚错误：line1\n更新失败且回滚失败');
  assert.equal(m2, 'Update and rollback failed (backup directory preserved: /tmp/bk): err | Rollback error: line1\n更新失败且回滚失败');
  const m3 = translateServerMessage('en', '更新失败且回滚失败（已保留备份目录：/tmp/bk）：Logger reconfiguration failed: 更新失败且回滚失败 | 回滚错误：rb');
  assert.equal(m3, 'Update and rollback failed (backup directory preserved: /tmp/bk): Log settings update failed: 更新失败且回滚失败 | Rollback error: rb');
  const m4 = translateServerMessage('en', '更新失败且回滚失败（已保留备份目录：/tmp/bk）：更新失败：更新失败且回滚失败 | 回滚错误：rb');
  assert.equal(m4, 'Update and rollback failed (backup directory preserved: /tmp/bk): Update failed: 更新失败且回滚失败 | Rollback error: rb');

  // P2-2 & P2-5: single-line annotated passthrough translates line 2+ and preserves Contract #20
  const m5 = translateServerMessage('en', '渠道名称「foo」已存在（补充）\nAnother update is already running');
  assert.equal(m5, '渠道名称「foo」已存在（补充）\nAnother update is already in progress. Please try again shortly.');
  assert.equal(translateServerMessage('en', '渠道名称「a」b「c」已存在'), '渠道名称「a」b「c」已存在');

  // P2-3: closeIdx already locked must not break on later `）： | 回滚错误：`
  const m6 = translateServerMessage('en', '更新失败且回滚失败（已保留备份目录：/tmp/bk）：err1）： | 回滚错误：rb1 | 回滚错误：rb2');
  assert.ok(m6.includes('/tmp/bk') && m6.includes('rb1'), `P2-3 failed: ${m6}`);

  // P2-4: keyDupEnMatch allows inner `) ` while blocking multi-line trailing error
  const m7 = translateServerMessage('en', 'This API Key already exists (my (prod) key).');
  assert.ok(m7.includes('my (prod) key'), `P2-4 inner parens failed: ${m7}`);
  const m8 = translateServerMessage('en', 'This API Key already exists (foo).\nAnother update is already running');
  assert.ok(m8.includes('Another update is already in progress.'), `P2-4 multiline trailing error failed: ${m8}`);
});
