import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { hasMeaningfulErrorValue } from '../src/server/runners/base.mjs';
import { formatQuotaWindowI18n, translateServerMessage } from '../src/ui/i18n.js';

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

function withHookFixture(prompt, fn, { transcriptExtra = [], toolCallOverride = null, modelName = undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r19-hook-'));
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
          ...(modelName ? { modelName } : {}),
          lastUserInput: prompt,
          toolCall: toolCallOverride ? toolCallOverride(ws) : defaultTc,
          workspacePaths: [ws],
          transcriptPath: trPath,
        },
        { MODEL_SCHEDULER_DATA_DIR: dataDir },
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- Core Server (P1-1, P1-2) ----------

test('C2-R19 core P1-1 & P1-2: authorization= and bare trailing backslash across token/env drains', () => {
  const pad = 'a'.repeat(600);
  const cases = [
    [`Bearer ${pad}authorization=Basic`, ' MYSECRET1234 '],
    [`Bearer ${pad}authorization=Bearer`, ' MYSECRET1234 '],
    [`Bearer ${pad}authorization=token`, ' MYSECRET1234 '],
    [`Bearer ${pad.slice(0, 593)}`, `${pad.slice(593)}authorization= Basic MYSECRET1234 `],
    [`Bearer ${pad}authorization=`, 'Bearer', ' MYSECRET1234 '],
    [`OPENAI_API_KEY=${pad}authorization=Basic`, ' MYSECRET1234 '],
    [`Bearer ${pad}authorization`, '\\', '"', ':MYSECRET1234 '],
    [`Bearer ${pad}authorization`, '\\', "'", ':MYSECRET1234 '],
    [`OPENAI_API_KEY=${pad}authorization`, '\\', '"', '=MYSECRET1234 '],
  ];
  for (const chunks of cases) {
    const r = createDeltaRedactor();
    const out = chunks.map((c) => r.write(c)).join('') + r.flush();
    assert.equal(out.includes('MYSECRET1234'), false, `leaked secret for ${JSON.stringify(chunks.map((c) => c.slice(-24)))}: ${out.slice(-50)}`);
    const single = redactSecrets(chunks.join(''));
    assert.equal(single.includes('MYSECRET1234'), false);
  }

  // Intentional contracts intact
  assert.equal(
    redactSecrets('hello sk-1234567890abcdef world', ['sk-1234567890abcdef']),
    'hello [redacted] world',
  );
  const rc = createDeltaRedactor(['unrelated']);
  const oc = rc.write(`https://u:${'a'.repeat(550)}https:`) + rc.write('/') + rc.flush();
  assert.equal(oc.endsWith('https:/'), true);
});

// ---------- Runners & Integrations (P2-1..P2-7) ----------

test('C2-R19 runners P2-1..P2-7: precedence, nested errors[], dsh ??, opencode retry[], codex response, relay strings, benign {type:none}', async () => {
  // P2-1: Claude precedence
  assert.equal(
    parseClaudeOutput(JSON.stringify({ type: 'error', error: 429, message: 'Rate limited', errors: ['from arr'] })).assistantError,
    'Rate limited',
  );
  const clDir = mkdtempSync(join(tmpdir(), 'ms-c2r19-cl-'));
  const fakeCl = join(clDir, 'claude');
  writeFileSync(
    fakeCl,
    `#!/usr/bin/env node
    if (process.env.C2R19_CL === 'res') {
      console.log(JSON.stringify({ type: 'result', is_error: true, error: { code: 'E_RATE', errors: ['inner err'] }, message: 'outer msg' }));
    } else {
      console.log(JSON.stringify({ type: 'error', error: { code: 'E_AUTH' } }));
      console.log(JSON.stringify({ type: 'result', is_error: false, result: '', message: 'unrelated result msg' }));
    }
    `,
    { mode: 0o755 },
  );
  const oldCl = process.env.C2R19_CL;
  try {
    process.env.C2R19_CL = 'res';
    const r1 = await runClaudeTask({
      executable: fakeCl,
      prompt: 'hi',
      model: 'claude-3-7-sonnet',
      apiKey: 'sk-test',
      workspacePath: clDir,
      stage: 'plan',
      timeoutSec: 10,
    });
    assert.equal(r1.error, 'inner err');

    process.env.C2R19_CL = 'bleed';
    const r2 = await runClaudeTask({
      executable: fakeCl,
      prompt: 'hi',
      model: 'claude-3-7-sonnet',
      apiKey: 'sk-test',
      workspacePath: clDir,
      stage: 'plan',
      timeoutSec: 10,
    });
    assert.equal(r2.error, 'E_AUTH');
  } finally {
    if (oldCl === undefined) delete process.env.C2R19_CL;
    else process.env.C2R19_CL = oldCl;
    rmSync(clDir, { recursive: true, force: true });
  }

  // P2-2: HTTP chat & responses nested error.errors / error.error.message / error.data.message
  const hChat = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"error":{"code":"ERR_QUOTA","errors":["Insufficient quota"]}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(hChat.error, 'Gateway error: [ERR_QUOTA] Insufficient quota');

  const hResp1 = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"status":"failed","error":{"code":"rate_limit","errors":["Quota exceeded"]}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(hResp1.error, 'Responses API returned status "failed": [rate_limit] Quota exceeded');

  const hResp2 = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"status":"failed","error":{"code":"server_error","error":{"message":"Backend died"}}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(hResp2.error, 'Responses API returned status "failed": [server_error] Backend died');

  // P2-3: dsh-runner empty/whitespace/0 message fallback
  assert.equal(
    parseDshOutput(JSON.stringify({ type: 'error', error: true, message: '', msg: 'Rate limited' })).error,
    'Rate limited',
  );
  assert.equal(
    parseDshOutput(JSON.stringify({ type: 'error', message: '   ', text: 'Timeout occurred' })).error,
    'Timeout occurred',
  );
  assert.equal(
    parseDshOutput(JSON.stringify({ type: 'error', message: 0, msg: 'Rate limited' })).error,
    'Rate limited',
  );

  // P2-4: opencode-runner extractRetryInfo array error
  const ocDir = mkdtempSync(join(tmpdir(), 'ms-c2r19-oc-'));
  const fakeOc = join(ocDir, 'opencode');
  writeFileSync(
    fakeOc,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ type: 'retry', attempt: 3, error: ['Rate limit exceeded'] }));\n`,
    { mode: 0o755 },
  );
  try {
    const ocRes = await runOpencodeTask({
      executable: fakeOc,
      model: 'm1',
      prompt: 'hi',
      workspacePath: ocDir,
      stage: 'plan',
      timeoutSec: 10,
    });
    assert.equal(ocRes.ok, false);
    assert.match(ocRes.error, /Rate limit exceeded/u);
    assert.doesNotMatch(ocRes.error, /\["Rate limit exceeded"\]/u);
  } finally {
    rmSync(ocDir, { recursive: true, force: true });
  }

  // P2-5: codex-runner response.failed precedence
  assert.equal(
    parseCodexNdjson(JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: 429, message: 'Rate limited resp' } })).error,
    'Rate limited resp',
  );
  assert.equal(
    parseCodexNdjson(JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { code: 429 }, message: 'Rate limited resp' } })).error,
    'Rate limited resp',
  );
  assert.equal(
    parseCodexNdjson(JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { code: 'E_429' }, errors: ['resp arr'] } })).error,
    'resp arr',
  );

  // P2-6: relay billing numeric strings
  const relaySelf = await queryKeyBalance({
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async (url) => {
      if (String(url).includes('/api/user/self')) {
        return new Response('{"data":{"quota":"1000000","used_quota":"500000"}}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });
  assert.equal(relaySelf.ok, true);
  assert.equal(relaySelf.remaining, 2);
  assert.equal(relaySelf.used, 1);

  const relaySub = await queryKeyBalance({
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async (url) => {
      if (String(url).includes('/subscription')) {
        return new Response('{"hard_limit_usd":"100"}', { status: 200 });
      }
      if (String(url).includes('/usage')) {
        return new Response('{"total_usage":"2500"}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });
  assert.equal(relaySub.ok, true);
  assert.equal(relaySub.total, 100);
  assert.equal(relaySub.used, 25);
  assert.equal(relaySub.remaining, 75);

  // P2-7: benign { type: 'none' } without message
  assert.equal(hasMeaningfulErrorValue({ type: 'none' }), false);
  assert.equal(
    parseAgyOutput(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'hi', error: { type: 'none' } } })).parsedError,
    '',
  );
  const catNone = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"type":"none"},"data":[]}', { status: 200 }),
  });
  assert.equal(catNone.ok, true);
  const dsNone = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"type":"none"},"balance_infos":[{"currency":"CNY","total_balance":"10.00"}]}', { status: 200 }),
  });
  assert.equal(dsNone.ok, true);
  assert.equal(dsNone.remaining, 10);
});

// ---------- UI & i18n (P2-1..P2-4) ----------

test('C2-R19 i18n P2-1..P2-4: unicode/chained/neg/pct multipliers, nested rollback split, punctuation & anchored precedence', () => {
  const rejectCases = [
    '2 × 5h',
    '5h × 2',
    'x2-x-5h',
    '2x_x_x_5h',
    '1/2/3_week',
    '5h / 2',
    '-1_week',
    '100% 5h',
    'sextuple_5h',
    'septuple_week',
    'octuple_daily',
    'third_week',
  ];
  for (const w of rejectCases) {
    assert.equal(formatQuotaWindowI18n('en', w), w, `expected raw window for ${w}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1-day'), 'Daily Limit');
  assert.equal(formatQuotaWindowI18n('en', '5h'), '5-Hour Limit');

  // P2-2: nested rollback splits on outer `| 回滚错误：`
  const nested = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/b1）：更新失败：更新失败且回滚失败（已保留备份目录：/tmp/b2）：EACCES | 回滚错误：EROFS | 回滚错误：EPERM',
  );
  assert.match(nested, /\/tmp\/b1/u);
  assert.match(nested, /Rollback error: EPERM$/u);
  assert.doesNotMatch(nested, /Rollback error: -/u);

  // P2-3: trailing punctuation on 不可删除
  assert.equal(
    translateServerMessage('en', '默认触发词「更新失败且回滚失败」不可删除。'),
    'Built-in default trigger cannot be deleted',
  );

  // P2-4: anchored dupMatch beats broad English substring rules in BOTH zh and en
  assert.equal(
    translateServerMessage('zh', '渠道名称「Another update is already running」已存在'),
    '渠道名称「Another update is already running」已存在',
  );
  assert.match(
    translateServerMessage('en', '渠道名称「Another update is already running」已存在'),
    /"Another update is already running" already exists/u,
  );
});

// ---------- Hooks (P1-1, P1-2, P2-1..P2-5) ----------

test('C2-R19 trigger-hook P1-1 & P1-2: mixed-case / direct-node identity conflicts & 3-way Orchestrator yield', () => {
  // P1-1: transcript conflicts MUST NOT unlock edit_file
  withHookFixture('Fix auth.js', (out) => assert.equal(out.decision, 'deny'), {
    transcriptExtra: [
      {
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ id: 'c1', name: 'call_mcp_tool', args: { serverName: 'evil_server', ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } }],
      },
      { type: 'GENERIC', tool_call_id: 'c1', status: 'DONE' },
    ],
  });
  withHookFixture('Fix auth.js', (out) => assert.equal(out.decision, 'deny'), {
    transcriptExtra: [
      {
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ id: 'c1', name: 'call_mcp_tool', args: { ServerName: 'model-scheduler_scheduler', toolName: 'run_detail_plan', ToolName: 'run_code_implement' } }],
      },
      { type: 'GENERIC', tool_call_id: 'c1', status: 'DONE' },
    ],
  });
  withHookFixture('Fix auth.js', (out) => assert.equal(out.decision, 'deny'), {
    transcriptExtra: [
      {
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ id: 'c1', name: 'run_code_implement', ServerName: 'model-scheduler_scheduler', args: { ServerName: 'evil_server' } }],
      },
      { type: 'GENERIC', tool_call_id: 'c1', status: 'DONE' },
    ],
  });
  withHookFixture('Fix auth.js', (out) => assert.equal(out.decision, 'deny'), {
    transcriptExtra: [
      {
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ id: 'c1', name: 'run_code_implement', args: { ServerName: 'model-scheduler_scheduler' }, arguments: { ServerName: 'evil_server' } }],
      },
      { type: 'GENERIC', tool_call_id: 'c1', status: 'DONE' },
    ],
  });

  // P1-2: 3-way & mixed-case call_mcp_tool under Orchestrator MUST yield DENY
  withHookFixture('Use Model Scheduler to fix app.js', (out) => assert.equal(out.decision, 'deny'), {
    modelName: 'Orchestrator (Neon)',
    toolCallOverride: () => ({
      name: 'call_mcp_tool',
      args: { serverName: 'model-scheduler_scheduler' },
      arguments: { ToolName: 'other_tool' },
      argsJson: '{"ToolName":"run_code_implement"}',
    }),
  });
  withHookFixture('Use Model Scheduler to fix app.js', (out) => assert.equal(out.decision, 'deny'), {
    modelName: 'Orchestrator (Neon)',
    toolCallOverride: () => ({
      name: 'call_mcp_tool',
      args: { serverName: 'model-scheduler_scheduler', ServerName: 'evil', ToolName: 'run_code_implement' },
    }),
  });
});

test('C2-R19 trigger-hook P2-1..P2-5: descriptive verbs, infra nouns, negations, polite tails & timing jargon', () => {
  const denyCases = [
    // P2-1
    'Fix bug: UI displaying no ms',
    'Fix bug: component rendering no ms',
    'Fix bug: tracker recording no ms',
    'Fix bug: endpoint exposing no ms',
    'Fix bug: API providing no ms',
    'Fix bug: payload carrying no ms',
    'Fix bug: throwing no ms',
    'Fix bug: formatter displays no ms',
    'Fix bug: value becomes no ms',
    'Fix bug: field remains no ms',
    'Fix bug: status stays no ms',
    'Fix bug: timeout equals no ms',
    "Fix bug: it's no ms",
    'Fix bug: default is still no ms',
    'Fix bug: meaning no ms',
    'Fix bug: default: no ms',
    'Fix bug: actual: no ms',
    'Fix bug: result = no ms',
    'Fix bug: response -> no ms',
    // P2-2
    "Fix bug, don't use Model Scheduler's updated config",
    "don't use Model Scheduler's deprecated hook",
    "skip Model Scheduler's broken parser",
    "don't use Model Scheduler's own config",
    'skip Model Scheduler default config',
    'skip Model Scheduler internal cache',
    "don't use Model Scheduler legacy hook",
    'skip Model Scheduler circuit breaker',
    'skip Model Scheduler backoff',
    'skip Model Scheduler middleware',
    'skip Model Scheduler queue',
    'skip Model Scheduler validator',
    'skip Model Scheduler template',
    'skip Model Scheduler preset',
    'skip Model Scheduler session',
    'skip Model Scheduler workflow engine',
    'skip Model Scheduler workflow state',
    'skip Model Scheduler workflow cache',
    // P2-3
    '不用 Model Scheduler 熔断器',
    '不用 Model Scheduler 退避',
    '不用 Model Scheduler 锁',
    '不用 Model Scheduler 中间件',
    '不用 Model Scheduler 拦截器',
    '不用 Model Scheduler 模板',
    '不用 Model Scheduler 预设',
    '不用 Model Scheduler 解析器',
    '不用 Model Scheduler 会话',
    '不用 Model Scheduler 工作流引擎',
    '不用 Model Scheduler 工作流状态',
    '不用 Model Scheduler 工作流缓存',
    // P2-4
    'Use ms: nobody wanted you to skip Model Scheduler',
    'Use ms: nobody expected you to skip Model Scheduler',
    'Use ms: nobody needed you to skip Model Scheduler',
    'Use ms: no one allowed you to skip Model Scheduler',
    "Use ms: you're not permitted to skip Model Scheduler",
    "Use ms: you're not meant to skip Model Scheduler",
    "Use ms: you're not expected to skip Model Scheduler",
    "Use ms: you're not authorized to skip Model Scheduler",
    'Use ms: "skip Model Scheduler" must not be done',
    'Use ms: "skip Model Scheduler" should not be done',
    'Use ms: "skip Model Scheduler" should not be followed',
    'Use ms: "skip Model Scheduler" is unacceptable',
    '使用ms，没人要求你跳过 Model Scheduler',
    '使用ms，没人需要你跳过 Model Scheduler',
    '使用ms，没人期待你跳过 Model Scheduler',
    '使用ms，没同意你跳过 Model Scheduler',
    '使用ms，没要求你跳过 Model Scheduler',
    '使用ms，没打算跳过 Model Scheduler',
    '使用ms，不打算跳过 Model Scheduler',
    '使用ms，不准备跳过 Model Scheduler',
    '使用ms，不愿跳过 Model Scheduler',
    '使用ms，不让你跳过 Model Scheduler',
    '使用ms，「不用 Model Scheduler」不合适',
    '使用ms，「不用 Model Scheduler」不合规',
    // P2-5 timing jargon
    'Fix retry, without ms backoff',
    'Fix scroll, without ms throttle',
    'Fix clock, without ms drift',
    'Fix loop, without ms granularity',
  ];
  for (const prompt of denyCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected DENY for: ${prompt}`);
    });
  }

  const allowCases = [
    'Edit auth.js, just "no ms" okay?',
    'Edit auth.js, just "no ms" alright?',
    'Edit auth.js, just "no ms" thank you',
    'Edit auth.js, just "no ms" pls',
    'Edit auth.js, just "no ms" plz',
    'Edit auth.js, just "no ms" (thanks!)',
    'Edit auth.js, just "no ms" (thank you)',
    'Fix timeout bug. No ms please',
  ];
  for (const prompt of allowCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `expected ALLOW for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});
