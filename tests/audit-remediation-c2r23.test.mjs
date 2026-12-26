import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { queryKeyBalance, resolveBalanceRequestTarget } from '../src/server/balance.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import { fetchOpencodeGoUsage } from '../src/server/opencode-quota.mjs';
import { clearPackyPricingCache, fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
import {
  extractDeepErrorMessage,
  extractErrorArrayText,
  parseHttpStatusCode,
} from '../src/server/runners/base.mjs';
import { applyThinkingParams, resolveGeminiFallbackBaseUrl, runHttpTask } from '../src/server/runners/http-runner.mjs';
import { parseDshOutput, buildDshPatchYaml } from '../src/server/runners/dsh-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { runClaudeTask } from '../src/server/runners/claude-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r23-hook-'));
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

// ---------- Core Server: redactor.mjs (P1-1, P1-2, P2-1) ----------

test('C2-R23 redactor P1-1, P1-2, P2-1: nested slash-variant URL authority & >1024-space env Bearer', () => {
  // P1-1: nested scheme:// inside URL authority with crossing/matching variant
  const p11Cases = [
    { chunks: ['https://u:aaahttps://', 'u2:MYSECRET1234@h'], secrets: ['ahttps://'] },
    { chunks: [`https://u:${'a'.repeat(520)}https://`, 'u2:MYSECRET1234@h'], secrets: ['ahttps://'] },
    { chunks: [`https://u:${'a'.repeat(520)}https://u2:MYSECRET1234`, '@h'], secrets: ['ahttps://'] },
    { chunks: [`https://u:${'a'.repeat(520)}https://`, 'u2:MYSECRET1234@h'], secrets: ['ahttps://u2'] },
    { chunks: [`OPENAI_API_KEY=${' '.repeat(530)}Bearer https://u:${'a'.repeat(520)}https://`, 'u2:MYSECRET1234@h'], secrets: ['ahttps://'] },
  ];
  for (const { chunks, secrets } of p11Cases) {
    const out = streamChunks(chunks, secrets);
    assert.ok(!out.includes('MYSECRET1234'), `P1-1 leak for ${JSON.stringify(secrets)}: ${out.slice(-80)}`);
  }

  // P1-2: url_userinfo_slash skipped when no colon before inner scheme:/
  const p12a = streamChunks([`https://${'a'.repeat(520)}https:/`, '/u2:MYSECRET1234@h'], ['ahttps://']);
  assert.ok(!p12a.includes('MYSECRET1234'), `P1-2a leak: ${p12a.slice(-80)}`);
  const p12b = streamChunks([`https://${'a'.repeat(520)}https:/`, '/u2:MYSECRET1234@h'], ['ahttps://u2']);
  assert.ok(!p12b.includes('MYSECRET1234'), `P1-2b leak: ${p12b.slice(-80)}`);

  // Contract #7 preserved
  const c7 = streamChunks([`https://u:${'a'.repeat(520)}https:`, '/'], []);
  assert.ok(c7.endsWith('https:/'), `expected trailing https:/, got ${c7.slice(-20)}`);

  // P2-1: >1024-space env var followed by Bearer
  const pad1100 = ' '.repeat(1100);
  const envBearerShort = streamChunks([`OPENAI_API_KEY=${pad1100}Bearer foo`]);
  assert.equal(envBearerShort, redactSecrets(`OPENAI_API_KEY=${pad1100}Bearer foo`));
  assert.ok(!envBearerShort.toLowerCase().includes('bearer'));
  const envBearerLong = streamChunks([`OPENAI_API_KEY=${pad1100}Bearer `, 'MYSECRET123456']);
  assert.equal(envBearerLong, redactSecrets(`OPENAI_API_KEY=${pad1100}Bearer MYSECRET123456`));
  assert.ok(!envBearerLong.toLowerCase().includes('bearer'));
  assert.ok(!envBearerLong.includes('MYSECRET123456'));
});

// ---------- Hooks: trigger-hook.mjs (P1-1..P1-4, P2-1..P2-6) ----------

test('C2-R23 trigger-hook P1-1 & P1-4: array coercion rejected & case/snake_case identity keys checked', () => {
  const badTranscripts = [
    [{ name: 'call_mcp_tool', args: { ServerName: ['model-scheduler_scheduler'], ToolName: ['run_code_implement'] } }],
    [{ name: 'call_mcp_tool', args: { ServerName: ['"model-scheduler_scheduler"'], ToolName: ['"run_code_implement"'] } }],
    [{ name: 'mcp_model-scheduler_scheduler_run_code_implement', servername: 'other_server', args: { task: 'x' } }],
    [{ name: 'mcp_model-scheduler_scheduler_run_code_implement', SERVERNAME: 'other_server', args: { task: 'x' } }],
    [{ name: 'mcp_model-scheduler_scheduler_run_code_implement', server_name: 'other_server', args: { task: 'x' } }],
    [{ name: 'mcp_model-scheduler_scheduler_run_code_implement', toolname: 'other_tool', args: { task: 'x' } }],
    [{ name: 'mcp_model-scheduler_scheduler_run_code_implement', tool_name: 'other_tool', args: { task: 'x' } }],
    [{ name: 'run_code_implement', args: { servername: 'other_server', task: 'x' } }],
  ];
  for (const tcs of badTranscripts) {
    withHookFixture(
      'Fix bug',
      (out) => {
        assert.equal(out.decision, 'deny', `expected deny for: ${JSON.stringify(tcs)}`);
      },
      {
        transcriptExtra: [
          { type: 'TOOL_CALL', status: 'DONE', tool_calls: tcs },
          { type: 'GENERIC', status: 'DONE' },
        ],
      },
    );
  }
});

test('C2-R23 trigger-hook P1-2 & P2-5: split malformed MCP ref & Unicode escape under Orchestrator yield', () => {
  const cases = [
    { name: 'call_mcp_tool', ServerName: 'model-scheduler_scheduler', argsJson: '{"ToolName":"run_detail_plan"' },
    { name: 'call_mcp_tool', args: { ToolName: 'run_detail_plan' }, argsJson: '{"ServerName":"model-scheduler_scheduler"' },
    { name: 'call_mcp_tool', args: { ServerName: 'model-scheduler_scheduler' }, argsJson: '{"ToolName":"run_code_implement"' },
    { name: 'call_mcp_tool', argsJson: '{"ServerName":"model-scheduler_scheduler","ToolName":"run\\u005fdetail_plan"' },
  ];
  for (const tc of cases) {
    withHookFixture(
      'Plan task',
      (out) => {
        assert.equal(out.decision, 'deny', `expected Orchestrator yield deny for: ${JSON.stringify(tc)}`);
      },
      { modelName: 'Orchestrator (Neon)', toolCallOverride: () => tc },
    );
  }
});

test('C2-R23 trigger-hook P1-3 & P2-1..P2-4 & P2-6: possessive quotes, long/multiline quotes, unclosed backticks, negations', () => {
  const mustDeny = [
    "他说 'skip ms foo's 不该放行",
    "Test 'skip ms foo's bug",
    "Test 'skip ms it's bug",
    'Test ‘skip ms word’s bug',
    "他说 `x`'please skip ms' 不该放行",
    `他说 "${'a'.repeat(81)} skip ms" 不该放行`,
    `他说 "skip ms ${'a'.repeat(141)}" 不该放行`,
    '"line1\ndon\'t use ms\nline3" bug',
    '「\n不用ms\n」不生效',
    'Test "skip ms `foo" bug',
    "他说 'skip ms `foo' 不该放行",
    '他说 “skip ms\\" 不该放行',
    "I didn't allow you to skip ms",
    "I'm not recommending to skip ms",
    "It's against policy to skip ms",
    "It's not ok to skip ms",
    'He refused to skip ms',
    'Fix: no ms',
    '我从未让你不用 ms',
    '谁同意你不用 ms',
    '禁用 ms 后出现异常',
    '不用 ms 之后状态不对',
  ];
  for (const prompt of mustDeny) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for: ${prompt}`);
    });
  }
  const mustAllow = [
    "Test 'bar's behavior; don't use ms, that 'x' is fine",
    "测试 'x's 不用ms，然后 'y' 也行",
    "Fix bug, don't use ms",
  ];
  for (const prompt of mustAllow) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `expected allow for: ${prompt}`);
    });
  }
});

// ---------- Runners & Integrations (P1-1..P1-4, P2-1..P2-9) ----------

test('C2-R23 runners P1-1..P1-4 & P2-1..P2-9: trailing-dot hosts, unified deep error/status/code helpers', async () => {
  // P1-1: http-runner trailing-dot FQDN
  const bResp = { reasoning: { effort: 'max' } };
  applyThinkingParams(bResp, { wireApi: 'responses', normalizedBaseUrl: 'https://api.openai.com./v1', model: 'gpt-5', effort: 'max' });
  assert.equal(bResp.reasoning.effort, 'xhigh');
  const bOr = {};
  applyThinkingParams(bOr, { wireApi: 'chat', normalizedBaseUrl: 'https://openrouter.ai./api/v1', model: 'glm-5', effort: 'medium' });
  assert.equal(bOr.thinking, undefined);
  assert.equal(bOr.reasoning_effort, 'medium');
  assert.match(resolveGeminiFallbackBaseUrl('https://opencode.ai./inference/openai/v1'), /\/inference\/google$/u);

  // P2-2: dsh-runner trailing-dot api.deepseek.com.
  const yaml = buildDshPatchYaml({ model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com./v1' });
  assert.ok(!yaml.includes('maxTokens: 65536'), `unexpected maxTokens in: ${yaml}`);

  // P2-5: strict parseHttpStatusCode
  assert.equal(parseHttpStatusCode(429), 429);
  assert.equal(parseHttpStatusCode('429'), 429);
  assert.equal(parseHttpStatusCode('429.9'), null);
  assert.equal(parseHttpStatusCode('0x1ad'), null);
  assert.equal(parseHttpStatusCode(['429']), null);

  // P2-8: base extractErrorArrayText depth cap & nested shapes
  assert.equal(extractErrorArrayText([[[[[['deep5']]]]]]), 'deep5');
  assert.equal(extractErrorArrayText([{ code: 'E1', error: 429 }]), '429');
  assert.equal(extractErrorArrayText([{ code: 'E1', error: ['quota exceeded'] }]), 'quota exceeded');
  assert.equal(extractErrorArrayText([{ code: 'E1', error: { error: { data: { message: 'err_err_data_msg' } } } }]), 'err_err_data_msg');
  assert.equal(extractDeepErrorMessage({ code: 'E1', error: { error: { data: { errors: ['deep_arr'] } } } }), 'deep_arr');

  // P1-2, P2-3, P2-4: opencode-runner
  const ocDir = mkdtempSync(join(tmpdir(), 'ms-c2r23-oc-'));
  const fakeOc = join(ocDir, 'opencode');
  const runOc = async (obj) => {
    writeFileSync(fakeOc, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify(obj))});\n`, { mode: 0o755 });
    return runOpencodeTask({ executable: fakeOc, model: 'm1', prompt: 'hi', workspacePath: ocDir, stage: 'plan', timeoutSec: 10 });
  };
  try {
    const rNoBleed = await runOc({
      type: 'error',
      error: { type: 'api_error', code: 'OUTER_CODE' },
      message: 'outer real message',
      part: { error: { status: 404, code: 'PART_CODE' } },
    });
    assert.equal(rNoBleed.status ?? null, null);
    assert.equal(rNoBleed.code, 'OUTER_CODE');
    assert.match(rNoBleed.error, /outer real message/u);

    const rRetry = await runOc({
      type: 'retry',
      attempt: 3,
      error: { code: 'E1', error: { status: 429, data: { message: 'Upstream 429 limit' } } },
    });
    assert.equal(rRetry.status, 429);
    assert.match(rRetry.error, /Upstream 429 limit/u);

    const rDeep = await runOc({
      type: 'error',
      error: { error: { status: 429, code: 'RATE', message: 'rate limited' } },
    });
    assert.equal(rDeep.status, 429);
    assert.equal(rDeep.code, 'RATE');

    const rPartArr = await runOc({
      type: 'error',
      part: { errors: ['part errors msg'] },
    });
    assert.match(rPartArr.error, /part errors msg/u);
  } finally {
    rmSync(ocDir, { recursive: true, force: true });
  }

  // P1-3 & P2-6: agy-runner
  assert.equal(
    parseAgyOutput(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: { type: 'api_error', message: '   ' }, message: '   ' }, error: 'Real outer error' })).parsedError,
    'Real outer error',
  );
  assert.equal(
    parseAgyOutput(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: { code: 'INNER_CODE' } }, error: 'Real outer quota exceeded' })).parsedError,
    'Real outer quota exceeded',
  );
  assert.equal(
    parseAgyOutput(JSON.stringify({ event: 'error', error: { code: 'E1', error: { data: { message: 'deep agy msg' } } } })).parsedError,
    'deep agy msg',
  );

  // P1-4, P2-1 & P2-7: claude-runner
  const clDir = mkdtempSync(join(tmpdir(), 'ms-c2r23-cl-'));
  const fakeCl = join(clDir, 'claude');
  writeFileSync(
    fakeCl,
    `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify({ type: 'result', is_error: true, result: 'Rate limit exceeded', error: { type: 'api_error', code: 'ERR_UNKNOWN', message: '   ' } }))});\n`,
    { mode: 0o755 },
  );
  try {
    const cr = await runClaudeTask({ executable: fakeCl, prompt: 'hi', model: 'claude-3-7-sonnet', apiKey: 'sk-test', workspacePath: clDir, stage: 'plan', timeoutSec: 10 });
    assert.equal(cr.error, 'Rate limit exceeded');
  } finally {
    rmSync(clDir, { recursive: true, force: true });
  }

  // P2-9: cross-module deep error & balance trailing-dot dedupKey
  const t1 = resolveBalanceRequestTarget({ baseUrl: 'https://api.deepseek.com./v1', apiKey: 'sk-test-123456' });
  const t2 = resolveBalanceRequestTarget({ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test-123456' });
  assert.equal(t1.dedupKey, t2.dedupKey);

  assert.equal(parseDshOutput(JSON.stringify({ type: 'error', error: { error: { status: 429, error: { message: 'dsh deep' } } } })).status, 429);
  assert.equal(parseCodexNdjson(JSON.stringify({ type: 'error', message: 'outer', item: { error: { error: { error: { message: 'codex deep' } } } } })).error, 'codex deep');
  const hChat = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () => new Response('{"error":{"code":"E1","error":{"data":{"errors":["http deep"]}}},"message":"outer"}', { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  assert.match(hChat.error, /http deep/u);

  const bal = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"code":"E1","error":{"data":{"message":"bal deep"}}}}', { status: 200 }),
  });
  assert.equal(bal.error, 'bal deep');
  const cat = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"code":"E1","error":{"data":{"message":"cat deep"}}}}', { status: 200 }),
  });
  assert.equal(cat.error, 'Gateway error: cat deep');
  const ocq = await fetchOpencodeGoUsage({
    apiKey: 'k',
    fetchImpl: async () => new Response('{"error":{"code":"E1","error":{"data":{"message":"ocq deep"}}}}', { status: 200 }),
  });
  assert.equal(ocq.error, 'ocq deep');
  clearPackyPricingCache();
  const pk = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: async () => new Response('{"error":{"code":"E1","error":{"data":{"message":"pk deep"}}},"data":[]}', { status: 200 }),
  });
  assert.equal(pk.error, 'pk deep');
});

// ---------- UI & i18n (P2-1..P2-5) ----------

test('C2-R23 i18n P2-1..P2-5: hasClosingBackupDelim stop, literal ）： before sep, multiline anchored rules, annotated dup, fromRollbackInner', () => {
  // P2-1
  const p21 = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/outer）：更新失败且回滚失败（已保留备份目录：/tmp/trunc | 回滚错误：原因）：权限不足',
  );
  assert.match(p21, /backup directory preserved: \/tmp\/outer\):/u);

  // P2-2
  const p22 = translateServerMessage('en', '更新失败且回滚失败（已保留备份目录：/tmp/bk）：err）： | 回滚错误：rb');
  assert.match(p22, /backup directory preserved: \/tmp\/bk\): err）： \| Rollback error: rb/u);

  // P2-3
  const p23a = translateServerMessage('en', 'No active run with id r1.\nAnother update is already running');
  assert.equal(p23a.split('\n').length, 2);
  assert.match(p23a.split('\n')[1], /in progress/iu);
  const p23b = translateServerMessage('en', 'GitHub API 返回 HTTP 503\n更新失败：下载更新包失败');
  assert.match(p23b, /^GitHub API HTTP 503\nUpdate failed:/u);
  const p23c = translateServerMessage('en', 'This API Key already exists (k1)\nAnother update is already running (update lock busy)');
  assert.match(p23c.split('\n')[1], /in progress/iu);

  // P2-4 (also preserves Contract #20 C2-R18)
  assert.equal(translateServerMessage('en', '渠道名称「不可删除」已存在（补充说明）'), '渠道名称「不可删除」已存在（补充说明）');
  assert.equal(
    translateServerMessage('en', '渠道名称「Another update is already running」已存在（补充说明）'),
    '渠道名称「Another update is already running」已存在（补充说明）',
  );
  assert.equal(translateServerMessage('en', '渠道名称「a」b「c」已存在'), '渠道名称「a」b「c」已存在');

  // P2-5
  const p25 = translateServerMessage('en', '更新失败：更新失败且回滚失败');
  assert.match(p25, /^Update failed: Update and rollback failed/u);
});
