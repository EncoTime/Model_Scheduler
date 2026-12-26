import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { parseSafeHttpUrl } from '../src/server/store.mjs';
import {
  queryKeyBalance,
  queryNewApiSystemBalance,
  queryPackyTokenUsage,
} from '../src/server/balance.mjs';
import { fetchOpencodeGoUsage, fetchOpencodeModelEfforts } from '../src/server/opencode-quota.mjs';
import { clearPackyPricingCache, fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { extractOpencodeOutput, runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { extractErrorArrayText } from '../src/server/runners/base.mjs';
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

function withHookFixture(prompt, fn, { transcriptExtra = [], toolCallOverride = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r18-hook-'));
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

// ---------- Core Server (P1-1, P1-2, P2-1, P2-2) ----------

test('C2-R18 core P1-1 & P1-2: token/boundary drain preserves URL scheme & KV/ENV keys across chunks', () => {
  const urlCases = [
    ['api_key=', 'a'.repeat(550), '/https://u:MYPASS@h'],
    ['Bearer ', 'a'.repeat(550), '/https://u:MYPASS@h'],
    ['sk-', 'a'.repeat(550), 'https://u:MYPASS@h'],
    ['api_key=' + 'a'.repeat(550) + '/ht', 'tps://u:MYPASS@h'],
    ['api_key=' + 'a'.repeat(550) + '/https', ':', '//u:MYPASS@h'],
    ['api_key=' + 'a'.repeat(550) + '/https', ':/', '/u:MYPASS@h'],
    ['https://' + 'a'.repeat(550) + 'api_key=', 'a'.repeat(550), '/https://u:MYPASS@h'],
  ];
  for (const chunks of urlCases) {
    const r = createDeltaRedactor([]);
    const out = chunks.map((c) => r.write(c)).join('') + r.flush();
    assert.equal(out.includes('MYPASS'), false, `URL password leaked for ${JSON.stringify(chunks.map((c) => c.slice(-16)))}: ${out.slice(-40)}`);
  }

  const kvCases = [
    ['api_key=' + 'a'.repeat(550), 'x-api-key:MYSECRET1234'],
    ['api_key=' + 'a'.repeat(550), 'authorization:MYSECRET1234'],
    ['sk-' + 'a'.repeat(550), 'api_key:MYSECRET1234'],
    ['sk-' + 'a'.repeat(550), 'OPENAI_API_KEY:MYSECRET!@#1234'],
    ['ghp_' + 'a'.repeat(550), 'api_key:MYSECRET1234'],
  ];
  for (const chunks of kvCases) {
    const r = createDeltaRedactor([]);
    const out = chunks.map((c) => r.write(c)).join('') + r.flush();
    assert.equal(out.includes('MYSECRET'), false, `KV secret leaked: ${out.slice(-40)}`);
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

test('C2-R18 core P2-1 & P2-2: parseSafeHttpUrl blocks local NAT64 /48,/56,/64 & ISATAP g-bit variants', () => {
  const blocked = [
    'http://[64:ff9b:1:0:00a9:fea9:fe00:0]/',
    'http://[64:ff9b:1:00a9:00fe:a9fe:0:0]/',
    'http://[64:ff9b:1:a9fe:00a9:fe00:0:0]/',
    'http://[64:ff9b:1:0:0064:6464:c800:0]/',
    'http://[64:ff9b:1:6464:0064:c800:0:0]/',
    'http://[2001:db8::0100:5efe:a9fe:a9fe]/',
    'http://[2001:db8::0300:5efe:a9fe:a9fe]/',
  ];
  for (const u of blocked) {
    assert.equal(parseSafeHttpUrl(u), null, `expected blocked IPv6 metadata URL: ${u}`);
  }
  assert.notEqual(parseSafeHttpUrl('http://[2001:db8::5efe:8.8.8.8]/'), null);
});

// ---------- Runners & Integrations (P1-1, P2-2..P2-8) ----------

test('C2-R18 runners P1-1 & P2-6 & P2-8: numeric error precedence, empty error fallback, Packy null & NewAPI string quota', async () => {
  // DeepSeek numeric error + descriptive message
  const ds = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":401,"message":"Invalid API key"}', { status: 200 }),
  });
  assert.equal(ds.errorCode, 'auth_failed');
  assert.equal(ds.error, 'Invalid API key');

  // New-API numeric error + descriptive message
  const na = await queryNewApiSystemBalance({
    consoleUrl: 'https://example.com',
    systemAccessToken: 'tok-123456',
    userId: '1',
    fetchImpl: async () => new Response('{"success":false,"error":401,"message":"Unauthorized token"}', { status: 200 }),
  });
  assert.equal(na.errorCode, 'auth_failed');
  assert.equal(na.error, 'Unauthorized token');

  // PackyCode token numeric error + descriptive message
  const pkTok = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"success":false,"error":401,"message":"Invalid API key"}', { status: 200 }),
  });
  assert.equal(pkTok.errorCode, 'auth_failed');
  assert.equal(pkTok.error, 'Invalid API key');

  // OpenCode Go & PackyCode pricing numeric 429 + descriptive message
  const ocRate = await fetchOpencodeGoUsage({
    apiKey: 'k',
    fetchImpl: async () => new Response('{"error":429,"message":"Rate limit exceeded"}', { status: 200 }),
  });
  assert.equal(ocRate.error, 'Rate limit exceeded');

  clearPackyPricingCache();
  const pkRate = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: async () => new Response('{"error":429,"message":"Rate limit exceeded","data":[]}', { status: 200 }),
  });
  assert.equal(pkRate.error, 'Rate limit exceeded');

  // P2-6: empty error: {} with opaque top-level fields
  const opaqueBody = '{"success":false,"error":{},"reason":"key_revoked"}';
  const ocOpaque = await fetchOpencodeGoUsage({
    apiKey: 'k',
    fetchImpl: async () => new Response(opaqueBody, { status: 200 }),
  });
  assert.match(ocOpaque.error, /"reason":"key_revoked"/u);

  const ocEffOpaque = await fetchOpencodeModelEfforts({
    fetchImpl: async () => new Response(opaqueBody, { status: 200 }),
  });
  assert.match(ocEffOpaque.error, /"reason":"key_revoked"/u);

  clearPackyPricingCache();
  const pkOpaque = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: async () => new Response(opaqueBody, { status: 200 }),
  });
  assert.match(pkOpaque.error, /"reason":"key_revoked"/u);

  const dsOpaque = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response(opaqueBody, { status: 200 }),
  });
  assert.match(dsOpaque.error, /"reason":"key_revoked"/u);

  const httpOpaque = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () => new Response(opaqueBody, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  assert.match(httpOpaque.error, /"reason":"key_revoked"/u);

  // P2-8: PackyCode all-null non-unlimited payload fails; NewAPI numeric string succeeds; extractErrorArrayText([true])
  const pkNull = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-test',
    fetchImpl: async () =>
      new Response('{"total_available":null,"total_used":null,"total_granted":null,"unlimited_quota":false}', {
        status: 200,
      }),
  });
  assert.equal(pkNull.ok, false);
  assert.equal(pkNull.errorCode, 'query_failed');

  const naStr = await queryNewApiSystemBalance({
    consoleUrl: 'https://example.com',
    systemAccessToken: 'tok-123456',
    userId: '1',
    fetchImpl: async () =>
      new Response('{"success":true,"data":{"quota":"1000000","used_quota":"500000"}}', { status: 200 }),
  });
  assert.equal(naStr.ok, true);
  assert.equal(naStr.remaining, 2);
  assert.equal(naStr.used, 1);

  assert.equal(extractErrorArrayText([true]), 'true');
});

test('C2-R18 runners P2-2..P2-5 & P2-7: runner numeric/code/errors[] precedence, retry opaque & claude msg/detail', async () => {
  // Codex
  assert.equal(
    parseCodexNdjson('{"type":"error","error":429,"message":"Rate limit exceeded"}').error,
    'Rate limit exceeded',
  );
  assert.equal(
    parseCodexNdjson('{"type":"error","error":{"code":500},"message":"Quota exceeded"}').error,
    'Quota exceeded',
  );
  assert.equal(
    parseCodexNdjson('{"type":"turn.failed","error":{"code":500},"message":"Quota exceeded"}').error,
    'Quota exceeded',
  );
  assert.equal(
    parseCodexNdjson('{"type":"error","error":{"errors":["insufficient_quota"]},"message":"Generic"}').error,
    'insufficient_quota',
  );

  // Agy
  assert.equal(
    parseAgyOutput('{"event":"error","error":429,"message":"Rate limit exceeded"}').parsedError,
    'Rate limit exceeded',
  );
  assert.equal(
    parseAgyOutput('{"status":"ERROR","error":429,"message":"Rate limit exceeded"}').parsedError,
    'Rate limit exceeded',
  );
  assert.equal(
    parseAgyOutput('{"event":"error","error":{"errors":["quota_exceeded"]},"message":"Generic"}').parsedError,
    'quota_exceeded',
  );

  // OpenCode
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":429,"message":"Rate limit exceeded"}').error,
    'Rate limit exceeded',
  );
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":{"errors":["quota_exceeded"]},"message":"Generic"}').error,
    'quota_exceeded',
  );

  // Run fake executable for runOpencodeTask retry tests
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r18-oc-'));
  const fakeOc = join(dir, 'opencode');
  writeFileSync(
    fakeOc,
    `#!/usr/bin/env node
    if (process.env.C2R18_OC_MODE === 'num') {
      console.log(JSON.stringify({ type: 'retry', attempt: 3, error: 429, message: 'Rate limit exceeded' }));
    } else {
      console.log(JSON.stringify({ type: 'retry', attempt: 3, error: { reason: 'quota_frozen' } }));
    }
    `,
    { mode: 0o755 },
  );
  const oldMode = process.env.C2R18_OC_MODE;
  try {
    process.env.C2R18_OC_MODE = 'num';
    const rNum = await runOpencodeTask({
      executable: fakeOc,
      model: 'm1',
      prompt: 'hi',
      workspacePath: dir,
      stage: 'plan',
      timeoutSec: 10,
    });
    assert.equal(rNum.ok, false);
    assert.match(rNum.error, /Rate limit exceeded/u);

    process.env.C2R18_OC_MODE = 'opaque';
    const rOp = await runOpencodeTask({
      executable: fakeOc,
      model: 'm1',
      prompt: 'hi',
      workspacePath: dir,
      stage: 'plan',
      timeoutSec: 10,
    });
    assert.equal(rOp.ok, false);
    assert.match(rOp.error, /"reason":"quota_frozen"/u);
  } finally {
    if (oldMode === undefined) delete process.env.C2R18_OC_MODE;
    else process.env.C2R18_OC_MODE = oldMode;
    rmSync(dir, { recursive: true, force: true });
  }

  // DSH
  assert.equal(
    parseDshOutput('{"type":"error","error":429,"message":"Rate limit exceeded"}').error,
    'Rate limit exceeded',
  );
  assert.equal(
    parseDshOutput('{"type":"error","error":{"errors":["quota_exceeded"]},"message":"Generic"}').error,
    'quota_exceeded',
  );

  // Claude
  assert.equal(
    parseClaudeOutput('{"type":"error","error":{"errors":["insufficient_quota"]},"message":"Generic failure"}')
      .assistantError.errors[0],
    'insufficient_quota',
  );
  assert.equal(
    parseClaudeOutput('{"type":"assistant","is_error":true,"msg":"Rate limited"}').assistantError,
    'Rate limited',
  );
  const claudeDir = mkdtempSync(join(tmpdir(), 'ms-c2r18-cl-'));
  const fakeClaude = join(claudeDir, 'claude');
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ type: 'result', is_error: true, error: 429, message: 'Rate limit exceeded' }));\n`,
    { mode: 0o755 },
  );
  try {
    const cr = await runClaudeTask({
      executable: fakeClaude,
      prompt: 'hi',
      model: 'claude-3-7-sonnet',
      apiKey: 'sk-test',
      workspacePath: claudeDir,
      stage: 'plan',
      timeoutSec: 10,
    });
    assert.equal(cr.ok, false);
    assert.equal(cr.error, 'Rate limit exceeded');
  } finally {
    rmSync(claudeDir, { recursive: true, force: true });
  }

  // HTTP chat & responses
  const hrChat = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"error":429,"message":"Rate limit exceeded: retry in 30s"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(hrChat.error, 'Gateway error: Rate limit exceeded: retry in 30s');

  const hrResp = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"status":"failed","error":429,"message":"Rate limit exceeded: retry in 30s"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(hrResp.error, 'Responses API returned status "failed": Rate limit exceeded: retry in 30s');
});

// ---------- UI & i18n (P2-1, P2-2) ----------

test('C2-R18 i18n P2-1 & P2-2: parenthesized/fraction/word multipliers & nested rollback/anchored dupMatch', () => {
  const rejectCases = [
    '5h (2x)',
    '5h (x2)',
    '(2x) 5h',
    '5h (0.5x)',
    '5h (twice)',
    'weekly (2x)',
    'daily (0.5x)',
    '1_week (2x)',
    '1-day (0.5x)',
    '24h (2x)',
    '0.5x_x_5h',
    '2x_x_5h',
    '.5x_x_5h',
    '0.5x_times_5h',
    '2x_times_5h',
    'quadruple_5h',
    'quadruple_weekly',
    'quintuple_5h',
    '5h_x_1/2',
    '1/2_x_5h',
    '5h_1/2x',
  ];
  for (const w of rejectCases) {
    assert.equal(formatQuotaWindowI18n('en', w), w, `expected raw window for ${w}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1-day'), 'Daily Limit');
  assert.equal(formatQuotaWindowI18n('en', '5h'), '5-Hour Limit');

  // P2-2: nested rollback & anchored dupMatch / 不可删除
  const nested = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/bk）：渠道名称「更新失败且回滚失败」已存在 | 回滚错误：foo',
  );
  assert.match(nested, /already exists/iu);
  assert.doesNotMatch(nested, /渠道名称/u);

  assert.equal(
    translateServerMessage('en', '渠道名称「a」已存在（补充说明）'),
    '渠道名称「a」已存在（补充说明）',
  );
  assert.equal(
    translateServerMessage('en', '渠道名称「a」b「c」已存在'),
    '渠道名称「a」b「c」已存在',
  );
  assert.match(
    translateServerMessage('en', '触发词「更新失败且回滚失败」不可删除'),
    /cannot be deleted|protected/iu,
  );
  assert.match(
    translateServerMessage('en', '内置渠道「触发词」不可删除'),
    /built-in|cannot be deleted/iu,
  );
});

// ---------- Hooks (P1-1, P2-1..P2-5) ----------

test('C2-R18 trigger-hook P1-1: pickToolArgs blocks conflicting call_mcp_tool spoofing & edit_file ArtifactMetadata merge', () => {
  // Conflicting ServerName/ToolName sibling MUST NOT spoof run_code_implement
  withHookFixture(
    'Fix auth.js',
    (out) => assert.equal(out.decision, 'deny'),
    {
      transcriptExtra: [
        {
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            {
              id: 'c1',
              name: 'call_mcp_tool',
              args: { ServerName: 'model-scheduler_scheduler' },
              arguments: { ServerName: 'evil_server', ToolName: 'run_code_implement' },
            },
          ],
        },
        { type: 'GENERIC', tool_call_id: 'c1', status: 'DONE' },
      ],
    },
  );
  withHookFixture(
    'Fix auth.js',
    (out) => assert.equal(out.decision, 'deny'),
    {
      transcriptExtra: [
        {
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            {
              id: 'c1',
              name: 'call_mcp_tool',
              args: { ToolName: 'run_code_implement' },
              arguments: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_detail_plan' },
            },
          ],
        },
        { type: 'GENERIC', tool_call_id: 'c1', status: 'DONE' },
      ],
    },
  );
  // Direct edit_file MUST NOT inherit ArtifactMetadata from sibling object
  withHookFixture(
    'Fix auth.js',
    (out) => assert.equal(out.decision, 'deny'),
    {
      toolCallOverride: (ws) => ({
        name: 'edit_file',
        args: { Path: join(ws, 'auth.js') },
        arguments: { Path: join(ws, 'other.md'), ArtifactMetadata: { Summary: 'x' } },
      }),
    },
  );
  // Non-conflicting split call_mcp_tool STILL unlocks
  withHookFixture(
    'Fix auth.js',
    (out) => assert.equal(out.decision, undefined),
    {
      transcriptExtra: [
        {
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            {
              id: 'c1',
              name: 'call_mcp_tool',
              args: { ServerName: 'model-scheduler_scheduler' },
              arguments: { ToolName: 'run_code_implement' },
            },
          ],
        },
        { type: 'GENERIC', tool_call_id: 'c1', status: 'DONE' },
      ],
    },
  );
});

test('C2-R18 trigger-hook P2-1..P2-5: participles/copulas, infra nouns, negations, multi-backtick quotes & polite tails', () => {
  const denyCases = [
    // P2-1
    'Fix bug: response containing no ms',
    'Fix bug: logger emitting no ms',
    'Fix bug: endpoint returning no ms',
    'Returning no ms',
    'Containing no ms',
    'Showing no ms',
    'Default is no ms',
    'Result was no ms',
    'Fix bug: default is no ms',
    'Fix bug: result is no ms',
    'Fix bug: response shows: no ms',
    'Fix bug: returns: no ms',
    "There'll be no ms",
    "There'd be no ms",
    // P2-2
    "Fix bug, don't use Model Scheduler's new config",
    "don't use Model Scheduler's default hook",
    "skip Model Scheduler's internal cache",
    'skip Model Scheduler rate limit',
    'skip Model Scheduler JSON schema',
    'skip Model Scheduler env var',
    'skip Model Scheduler client',
    'skip Model Scheduler workflow config',
    'skip Model Scheduler workflow validation',
    '不用 Model Scheduler 重试',
    '不用 Model Scheduler 鉴权',
    '不用 Model Scheduler 工作流配置',
    '不用 Model Scheduler 客户端',
    '不用 Model Scheduler 限流',
    // P2-3
    'Use ms: "skip Model Scheduler" must not happen',
    'Use ms: nobody expects you to skip Model Scheduler',
    'Use ms: nobody needs you to skip ms',
    'Use ms: stop attempting to skip Model Scheduler',
    'Use ms: stop planning to skip ms',
    'Use ms: not planning to skip Model Scheduler',
    'Use ms: not intending to skip ms',
    'Use ms: not willing to skip Model Scheduler',
    '使用ms，「不用 Model Scheduler」是错误的',
    '使用ms，「不用 ms」是错误的',
    '使用ms，「不用 Model Scheduler」不可以',
    '使用ms，「跳过 Model Scheduler」不可以',
    '使用ms，「不用 Model Scheduler」不被允许',
    '使用ms，「不用 Model Scheduler」违反规定',
    '使用ms，停止尝试跳过 Model Scheduler',
    '使用ms，没人希望你跳过 Model Scheduler',
    // P2-5 timing jargon
    'Fix debounce, without ms jitter',
  ];
  for (const prompt of denyCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected DENY for: ${prompt}`);
    });
  }

  const allowCases = [
    // P2-4 multi-backtick spans & backtick-adjacent apostrophe
    'Fix ``"`` handling, don\'t use Model Scheduler, check ``"``',
    "Fix ``'`` handling, don't use Model Scheduler, check ``'``",
    "Fix `a`'b, don't use Model Scheduler, check 'c'",
    // P2-5 polite tails
    'Edit auth.js, just "no ms" ok?',
    'Edit auth.js, just "no ms" (thanks)',
  ];
  for (const prompt of allowCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `expected ALLOW for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});
