import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels, verifyAuthenticatedKeyEndpoint } from '../src/server/catalog.mjs';
import { fetchOpencodeGoUsage } from '../src/server/opencode-quota.mjs';
import { clearPackyPricingCache, fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { formatQuotaWindowI18n, translateServerMessage } from '../src/ui/i18n.js';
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

function withHookFixture(prompt, fn, { transcriptExtra = [], toolCallOverride = null, artifactDirectoryPath = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r20-hook-'));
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
          ...(artifactDirectoryPath ? { artifactDirectoryPath } : {}),
        },
        { MODEL_SCHEDULER_DATA_DIR: dataDir },
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- Core Server (P1-1, P1-2) ----------

test('C2-R20 core P1-1 & P1-2: url_userinfo and url_port_or_userinfo recover KV/ENV keys & schemes', () => {
  const p = 'a'.repeat(600);
  const p2 = 'a'.repeat(550);
  const urlUserinfoCases = [
    [`https://u:${p}authorization=Basic`, ' MYSECRET1234 '],
    [`https://u:${p}authorization=Bearer`, ' MYSECRET1234 '],
    [`https://u:${p}authorization=token`, ' MYSECRET1234 '],
    [`https://u:${p}authorization=`, 'Bearer', ' MYSECRET1234 '],
    [`https://u:${p}`, 'authorization\\":\\"MYSECRET1234\\"'],
    [`https://u:${p}authorization`, '\\', '"', ':MYSECRET1234 '],
    [`https://u:${p}OPENAI_API_KEY=`, ' MYSECRET1234 '],
    [`https://u:${p}api_key:`, ' MYSECRET1234 '],
    [`https://u:${p}:12345`, 'authorization=Basic MYSECRET1234 '],
    [`https://${p2}api_key:\\`, '"', 'MYSECRET1234\\"'],
    [`https://${p2}authorization:\\`, '"', 'MYSECRET1234\\"'],
    [`https://${p2}OPENAI_API_KEY:\\`, '"', 'MYSECRET1234\\"'],
  ];
  const urlPortCases = [
    [`https://${p}api_key:`, ' MYSECRET1234 '],
    [`https://${p}api_key:`, '"MYSECRET1234" '],
    [`https://${p}authorization:`, ' MYSECRET1234 '],
    [`https://${p}OPENAI_API_KEY:`, ' MYSECRET1234 '],
    [`https://${p}https:`, '//u:MYSECRET1234@h '],
    [`https://${p}https:`, '/', '/u:MYSECRET1234@h '],
  ];
  for (const cs of [...urlUserinfoCases, ...urlPortCases]) {
    const r = createDeltaRedactor();
    const out = cs.map((c) => r.write(c)).join('') + r.flush();
    assert.equal(out.includes('MYSECRET1234'), false, `leaked secret for ${JSON.stringify(cs.map((x) => x.slice(-24)))}: ${out.slice(-52)}`);
    assert.equal(redactSecrets(cs.join('')).includes('MYSECRET1234'), false);
  }

  // Normal URL with port remains readable & intentional contracts hold
  const rn = createDeltaRedactor();
  assert.equal(rn.write('https://example.com:8080/path') + rn.flush(), 'https://example.com:8080/path');
  const rc = createDeltaRedactor(['unrelated']);
  const oc = rc.write(`https://u:${'a'.repeat(550)}https:`) + rc.write('/') + rc.flush();
  assert.equal(oc.endsWith('https:/'), true);
});

// ---------- Runners & Integrations (P2-1..P2-6) ----------

test('C2-R20 runners P2-1..P2-6: error.data.message, error.errors[] & Responses error[] precedence', async () => {
  // P2-1: HTTP Responses failed array error beats top-level message
  const hr = await runHttpTask({
    prompt: 'hi',
    model: 'gpt-4o',
    baseUrl: 'https://example.com/v1',
    wireApi: 'responses',
    apiKey: 'sk-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'failed', error: [{ message: 'array error detail' }], message: 'top wrapper' }), {
        status: 200,
      }),
  });
  assert.equal(hr.error, 'Responses API returned status "failed": array error detail');

  // P2-2: Codex response.failed precedence & data.message
  assert.equal(
    parseCodexNdjson(JSON.stringify({ type: 'response.failed', response: { message: 'resp.message wrapper', errors: ['from resp.errors'] } })).error,
    'from resp.errors',
  );
  assert.equal(
    parseCodexNdjson(JSON.stringify({ type: 'response.failed', response: { message: 'resp.message wrapper', error: { message: 'from resp.error.message' } } })).error,
    'from resp.error.message',
  );
  assert.equal(
    parseCodexNdjson(JSON.stringify({ type: 'response.failed', response: { error: { type: 'api_error', data: { message: 'codex data msg' } } } })).error,
    'codex data msg',
  );

  // P2-3: Claude error.data.message
  const clDir = mkdtempSync(join(tmpdir(), 'ms-c2r20-cl-'));
  const fakeCl = join(clDir, 'claude');
  writeFileSync(
    fakeCl,
    `#!/usr/bin/env node\nconsole.log(process.env.CL_LINE);\n`,
    { mode: 0o755 },
  );
  const oldLine = process.env.CL_LINE;
  try {
    for (const [line, expected] of [
      ['{"type":"result","is_error":true,"result":"","error":{"type":"api_error","data":{"message":"quota exhausted"}}}', 'quota exhausted'],
      ['{"type":"error","error":{"type":"api_error","data":{"message":"real nested error"}},"message":"wrapper msg"}', 'real nested error'],
      ['{"type":"assistant","error":{"type":"api_error","data":{"message":"asst data msg"}},"message":{"content":[]}}', 'asst data msg'],
    ]) {
      process.env.CL_LINE = line;
      const cr = await runClaudeTask({
        executable: fakeCl,
        prompt: 'hi',
        model: 'claude-3-7-sonnet',
        apiKey: 'sk-test',
        workspacePath: clDir,
        stage: 'plan',
        timeoutSec: 10,
      });
      assert.equal(cr.error, expected);
    }
  } finally {
    if (oldLine === undefined) delete process.env.CL_LINE;
    else process.env.CL_LINE = oldLine;
    rmSync(clDir, { recursive: true, force: true });
  }

  // P2-4: DSH data.message & data.statusCode
  const dsh1 = parseDshOutput(JSON.stringify({ type: 'error', error: { type: 'api_error', data: { message: 'dsh nested data error' } } }));
  assert.equal(dsh1.error, 'dsh nested data error');
  const dsh2 = parseDshOutput(JSON.stringify({ type: 'error', error: { data: { statusCode: 429, message: 'rate limited' } } }));
  assert.equal(dsh2.status, 429);
  assert.equal(dsh2.error, 'HTTP 429: rate limited');

  // P2-5: Agy data.message
  assert.equal(
    parseAgyOutput(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: { type: 'api_error', data: { message: 'agy real quota error' } } } })).parsedError,
    'agy real quota error',
  );
  assert.equal(
    parseAgyOutput(JSON.stringify({ event: 'error', error: { type: 'api_error', data: { message: 'agy ev data msg' } } })).parsedError,
    'agy ev data msg',
  );

  // P2-6: balance, catalog, opencode-quota, packycode shared HTTP 200 extractor alignment
  const ds = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"type":"api_error","data":{"message":"Invalid API key"}}}', { status: 200 }),
  });
  assert.equal(ds.errorCode, 'auth_failed');
  assert.equal(ds.error, 'Invalid API key');

  const cm1 = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"type":"api_error","errors":["key disabled"]},"message":"request failed"}', { status: 200 }),
  });
  assert.equal(cm1.error, 'Gateway error: key disabled');

  const cm2 = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"type":"api_error","data":{"message":"Invalid key"}}}', { status: 200 }),
  });
  assert.equal(cm2.error, 'Gateway error: Invalid key');

  const oc = await fetchOpencodeGoUsage({
    apiKey: 'k',
    fetchImpl: async () => new Response('{"error":{"type":"api_error","data":{"message":"subscription expired"}}}', { status: 200 }),
  });
  assert.equal(oc.error, 'subscription expired');

  clearPackyPricingCache();
  const pk = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: async () => new Response('{"error":{"type":"api_error","data":{"message":"service busy"}},"data":[]}', { status: 200 }),
  });
  assert.equal(pk.error, 'service busy');
});

// ---------- UI & i18n (P2-1..P2-5) ----------

test('C2-R20 i18n & UI P2-1..P2-5: allowlist quota window, balanced rollback parser, dupMatch punctuation, attr & DNS dot', () => {
  // P2-3: strict allowlist rejects all weird modifiers
  for (const w of ['2 * 5h', '5h * 2', '-weekly', '−1_week', 'nonuple_5h', '2nd_week', '100% of week', '5h_x_times_2', '2x_5h']) {
    assert.equal(formatQuotaWindowI18n('en', w), w, `expected raw window for ${w}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1-day'), 'Daily Limit');
  assert.equal(formatQuotaWindowI18n('en', '5h'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', 'rolling_5h'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', '5h_rolling'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', 'five_hours'), '5-Hour Limit');

  // P2-1: balanced rollback nesting inside rollbackErr & backupDir containing `）`
  const r1 = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/b1）：outerErr | 回滚错误：更新失败且回滚失败（已保留备份目录：/tmp/b0）：innerErr | 回滚错误：innerRb',
  );
  assert.match(r1, /backup directory preserved: \/tmp\/b1\): outerErr \| Rollback error:/u);
  const r2 = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/bak（1））：outerErr | 回滚错误：rbErr',
  );
  assert.match(r2, /backup directory preserved: \/tmp\/bak（1）\): outerErr \| Rollback error: rbErr/u);

  // P2-2: dupMatchEarly accepts optional trailing `[。.]?`
  for (const m of [
    '渠道名称「Another update is already running」已存在。',
    '渠道名称「Another update is already running」已存在，请使用其他名称。',
  ]) {
    assert.equal(translateServerMessage('zh', m), m);
    assert.match(translateServerMessage('en', m), /"Another update is already running" already exists/u);
  }

  // P2-4 & P2-5: source checks for boolean data-enabled coercion & DNS trailing dot stripping
  const appSrc = readUiAppSourceSync();
  assert.match(appSrc, /data-enabled="\$\{k\.enabled \? 'true' : 'false'\}"/u);
  assert.match(appSrc, /data-enabled="\$\{item\.enabled \? 'true' : 'false'\}"/u);
  assert.equal((appSrc.match(/while \(hEnd > 0 && host\[hEnd - 1\] === '\.'\) hEnd--;/gu) || []).length >= 2, true);
});

// ---------- Hooks (P1-1, P1-2, P2-1..P2-6) ----------

test('C2-R20 trigger-hook P1-1 & P1-2: edit sibling-arg shadowing & direct-node call_mcp_tool conflicts', () => {
  // P1-1: all 4 FILE_EDIT_TOOLS sibling shadowing cases MUST DENY
  for (const tcFn of [
    (ws) => ({ name: 'edit_file', args: { TargetContent: 'foo' }, arguments: { Path: join(ws, 'src/app.js') } }),
    (ws) => ({ name: 'edit_file', args: { ArtifactMetadata: { kind: 'a' } }, argsJson: JSON.stringify({ Path: join(ws, 'src/app.js') }) }),
    (ws) => ({ name: 'edit_file', args: { Path: '' }, arguments: { Path: join(ws, 'src/app.js') } }),
    (ws) => ({ name: 'edit_file', args: { Path: join(ws, 'README.md') }, arguments: { Path: join(ws, 'src/app.js') } }),
    (ws) => ({ name: 'edit_file', args: { Path: join(ws, 'src/app.js') }, arguments: { ArtifactMetadata: { kind: 'a' } } }),
  ]) {
    withHookFixture('Fix app.js', (out) => assert.equal(out.decision, 'deny'), { toolCallOverride: tcFn });
  }
  // Contract #1 intact: single arg object with Path + ArtifactMetadata and no artifactDirectoryPath ALLOWS
  withHookFixture('Fix app.js', (out) => assert.equal(out.decision, undefined), {
    toolCallOverride: (ws) => ({ name: 'edit_file', args: { Path: join(ws, 'plan.md'), ArtifactMetadata: { Summary: 'x' } } }),
  });

  // P1-2: direct-node conflicting call_mcp_tool MUST NOT unlock edit_file
  for (const tc of [
    { id: 'c1', name: 'call_mcp_tool', ServerName: 'evil', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } },
    { id: 'c1', name: 'call_mcp_tool', serverName: 'evil', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } },
    { id: 'c1', name: 'call_mcp_tool', ToolName: 'run_detail_plan', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } },
  ]) {
    withHookFixture('Fix app.js', (out) => assert.equal(out.decision, 'deny'), {
      transcriptExtra: [
        { type: 'PLANNER_RESPONSE', tool_calls: [tc] },
        { type: 'GENERIC', tool_call_id: 'c1', status: 'DONE' },
      ],
    });
  }
});

test('C2-R20 trigger-hook P2-1..P2-6: residual labels/verbs, infra nouns, negations, timing jargon & polite tails', () => {
  const denyCases = [
    // P2-1
    'Fix bug: result => no ms',
    'Fix bug: observed: no ms',
    'Fix bug: value: no model scheduler',
    'Fix bug: parser missing no ms',
    'Fix bug: API lacks no ms',
    'Fix bug: field holds no ms',
    'Fix bug: encoder omits no ms',
    'Fix bug: helper drops no ms',
    'Fix bug: it is currently no ms',
    "Fix bug: what's no ms",
    // P2-2
    "Fix bug, don't use Model Scheduler's latest config",
    "don't use Model Scheduler's stale cache",
    'skip Model Scheduler interceptor',
    'skip Model Scheduler workflow lock',
    'skip Model Scheduler workflow runner',
    'skip Model Scheduler workflow timeout',
    // P2-3
    '修复问题，不用 Model Scheduler 校验器',
    '修复问题，不用 Model Scheduler 格式化器',
    '修复问题，不用 Model Scheduler 工作流锁',
    '修复问题，不用 Model Scheduler 工作流回退',
    '修复重试，不用 ms 节流',
    '修复退避，不用 ms 抖动',
    '不用 Model Scheduler cache',
    // P2-4
    'Use ms: nobody approved you to skip Model Scheduler',
    'Use ms: nobody authorized you to skip Model Scheduler',
    "Use ms: you're not advised to skip Model Scheduler",
    'Use ms: "skip Model Scheduler" is inappropriate',
    'Use ms: "skip Model Scheduler" is against policy',
    '使用ms，没人批准你跳过 Model Scheduler',
    '使用ms，没授权你跳过 Model Scheduler',
    '使用ms，不想让你跳过 Model Scheduler',
    '使用ms，「不用 Model Scheduler」不恰当',
    '使用ms，「不用 Model Scheduler」未经允许',
    // P2-5
    'Fix scroll, without ms throttling',
    'Fix input, without ms debouncing',
    'Fix clock, without ms drifting',
    'Fix poll, without ms interval',
    'Fix cache, without ms ttl',
    'Fix clock, without ms epoch',
    'Fix metrics, without ms elapsed',
  ];
  for (const prompt of denyCases) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, 'deny', `expected DENY for: ${prompt}`));
  }

  const allowCases = [
    'Edit auth.js, just "no ms" (pls)',
    'Edit auth.js, just "no ms" (plz)',
    'Edit auth.js, just "no ms" (thx!)',
    'Edit auth.js, just "no ms" cheers',
    'Edit auth.js, just "no ms" thanks in advance',
    'Edit auth.js, just "no ms" for now',
    'Edit auth.js, just "no ms" if possible',
    'Edit auth.js, just "no ms" please thanks',
    'Edit auth.js, just "no ms" cool?',
    'Fix timeout bug. No ms please',
  ];
  for (const prompt of allowCases) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, undefined, `expected ALLOW for: ${prompt}`));
  }
});
