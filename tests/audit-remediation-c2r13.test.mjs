import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
import { runChildProcess } from '../src/server/runners/base.mjs';
import { fetchHttpModels, verifyAuthenticatedKeyEndpoint } from '../src/server/catalog.mjs';
import { fetchOpencodeGoUsage, fetchOpencodeModelEfforts } from '../src/server/opencode-quota.mjs';
import { decodeSkillFrontmatterDescription } from '../src/server/triggers.mjs';
import { formatQuotaWindowI18n } from '../src/ui/i18n.js';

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

function makeHookFixture(promptText) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r13-hook-'));
  const ws = join(dir, 'ws');
  const dataDir = join(dir, 'data');
  const trPath = join(dir, 'transcript.jsonl');
  writeFileSync(
    trPath,
    `${JSON.stringify({ type: 'USER_INPUT', content: promptText })}\n`,
    'utf8',
  );
  // create config via JSON
  spawnSync(process.execPath, [
    '-e',
    `import fs from 'node:fs'; fs.mkdirSync(${JSON.stringify(ws)}, {recursive:true}); fs.mkdirSync(${JSON.stringify(dataDir)}, {recursive:true}); fs.writeFileSync(${JSON.stringify(join(dataDir, 'config.json'))}, JSON.stringify({ triggerMode: 'global', orchestratorYield: { keywords: true, global: true }, providers: { p1: { id: 'p1', kind: 'payg', enabled: true, cli: 'auto', selectedModels: ['m1'] } }, routing: { implement: [{ id: 's1', providerId: 'p1', model: 'm1', enabled: true }] } }));`,
  ], { encoding: 'utf8' });
  return { dir, ws, dataDir, trPath };
}

// ---------- Core Server (P2-1, P2-2) ----------

test('C2-R13 redactor P2-1 & P2-2: url_port_or_userinfo->url_userinfo seeds tail & resets across URLs', () => {
  for (const [label, secret, chunks] of [
    ['port->userinfo :12345https:/', ':12345https:/', [`https://${'h'.repeat(520)}:12345`, 'https:/']],
    ['port->userinfo 12345xhttps:/', '12345xhttps:/', [`https://${'h'.repeat(520)}:12345`, 'xhttps:/']],
    ['pre_colon->port->userinfo :12345https:/', ':12345https:/', [`https://${'h'.repeat(520)}`, ':12345', 'https:/']],
  ]) {
    const r = createDeltaRedactor([secret]);
    let out = '';
    for (const c of chunks) out += r.write(c);
    out += r.flush({ boundary: true });
    const tail = out.slice(out.indexOf('[redacted]') + 10);
    assert.equal(tail.includes('https:/'), false, `${label} leaked tail: ${JSON.stringify(tail)}`);
  }

  // Unrelated second URL must preserve intentional trailing `https:/`
  const r2 = createDeltaRedactor(['sec123', 'a'.repeat(30)]);
  r2.write(`https://u:${'x'.repeat(520)}sec123https:`);
  r2.write('/');
  r2.write('!');
  r2.write(`https://${'y'.repeat(520)}:12345`);
  r2.write('zhttps:');
  r2.write('/');
  assert.equal(r2.flush({ boundary: false }), 'https:/');
});

// ---------- Runners & Integrations (P2-1..P2-12) ----------

test('C2-R13 balance P2-1..P2-3: HTTP 200 envelopes on /api/user/self, OpenRouter /credits, MiniMax & scientific notation', async () => {
  const relaySelfErr = await queryKeyBalance({
    providerId: 'r1',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async (url) =>
      url.includes('/subscription')
        ? new Response('not found', { status: 404 })
        : new Response('{"status":false,"error":"token revoked","data":{"quota":500000}}', { status: 200 }),
  });
  assert.equal(relaySelfErr.ok, false);

  const orCreditsErr = await queryKeyBalance({
    providerId: 'or1',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async (url) =>
      url.includes('/auth/key')
        ? new Response('{"data":{"limit":null,"usage":1}}', { status: 200 })
        : new Response('{"status":false,"error":"insufficient scope","data":{"total_credits":100,"total_usage":50}}', { status: 200 }),
  });
  assert.equal(orCreditsErr.ok, false);

  const orFallbackNeg = await queryKeyBalance({
    providerId: 'or2',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async (url) =>
      url.includes('/auth/key')
        ? new Response('not found', { status: 404 })
        : new Response('{"data":{"total_credits":100,"total_usage":"-5"}}', { status: 200 }),
  });
  assert.equal(orFallbackNeg.ok, false);
  assert.match(orFallbackNeg.error, /negative credits/iu);

  const mmErr = await queryKeyBalance({
    providerId: 'mm1',
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-mm-test',
    fetchImpl: async () =>
      new Response('{"status":false,"error":"plan expired","model_remains":[{"model_name":"general","current_interval_used_percent":10}]}', { status: 200 }),
  });
  assert.equal(mmErr.ok, false);

  const mmSci = await queryKeyBalance({
    providerId: 'mm2',
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-mm-test',
    fetchImpl: async () =>
      new Response('{"base_resp":{"status_code":0},"model_remains":[{"model_name":"general","current_interval_used_percent":"1e308"}]}', { status: 200 }),
  });
  assert.equal(mmSci.ok, false);
  assert.match(mmSci.error, /overflow/iu);
});

test('C2-R13 runners P2-4..P2-12: opencode/codex/dsh/http/catalog/opencode-quota/claude/base', async () => {
  // OpenCode no-message error events + incomplete/cancelled/canceled
  for (const line of [
    '{"type":"text","is_error":true,"part":{"text":"partial"}}',
    '{"type":"step_finish","status":"failed"}',
    '{"type":"message","isError":true}',
    '{"type":"text","status":"incomplete","part":{"text":"half"}}',
    '{"type":"step_finish","status":"cancelled"}',
    '{"type":"text","status":"canceled","part":{"text":"cut"}}',
  ]) {
    const out = extractOpencodeOutput(line);
    assert.ok(out.error && out.error.trim().length > 0, `expected error for ${line}, got ${JSON.stringify(out)}`);
  }

  // Codex item.status fallback includes status name
  const cx = parseCodexNdjson('{"type":"item.completed","item":{"type":"agent_message","status":"failed","text":"bad"}}');
  assert.equal(cx.error, 'Codex CLI reported failed');

  // DSH non-final/result/assistant evFailed
  const dsh = parseDshOutput(
    '{"type":"assistant","content":"partial"}\n{"type":"step_finish","status":"failed","message":"boom"}',
  );
  assert.equal(dsh.error, 'boom');

  // HTTP status: false with choices
  const httpRes = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"status":false,"message":"Invalid API key","choices":[{"message":{"content":"spoofed"}}]}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(httpRes.ok, false);
  assert.match(httpRes.error, /Invalid API key/iu);

  // Catalog fetchHttpModels & verifyAuthenticatedKeyEndpoint boolean status: false
  const catRes = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () =>
      new Response('{"status":false,"message":"auth failed","data":[{"id":"gpt-4"}]}', { status: 200 }),
  });
  assert.equal(catRes.ok, false);

  const authRes = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async () => new Response('{"status":false,"message":"auth failed"}', { status: 200 }),
  });
  assert.equal(authRes.ok, false);

  // opencode-quota status: false & HTTP 200 error envelope on models endpoint
  const ocUsage = await fetchOpencodeGoUsage({
    apiKey: 'oc_sk_test',
    fetchImpl: async () =>
      new Response('{"status":false,"message":"bad key","usage":{"rolling":{"status":"ok","percent":10}}}', { status: 200 }),
  });
  assert.equal(ocUsage.ok, false);

  const ocEfforts = await fetchOpencodeModelEfforts({
    fetchImpl: async () => new Response('{"status":"error","message":"rate limited","data":[]}', { status: 200 }),
  });
  assert.equal(ocEfforts.ok, false);

  // Claude extractClaudeEventError keeps ev.message over bare {code:500}
  const cl = parseClaudeOutput('{"type":"error","error":{"code":500},"message":"upstream database down"}');
  assert.equal(cl.isError, true);
  assert.equal(cl.assistantError, 'upstream database down');

  // base.mjs isTerminalNdjsonLine preserves nested item.status & response.status under truncation
  const script = `
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', status: 'failed', text: 'err1' } }));
    const filler = JSON.stringify({ type: 'delta', text: 'x'.repeat(120) });
    for (let i = 0; i < 100; i++) console.log(filler);
  `;
  const proc = await runChildProcess({
    executable: process.execPath,
    args: ['-e', script],
    maxOutputBytes: 4096,
    timeoutMs: 10000,
  });
  assert.equal(proc.stdoutTruncated, true);
  assert.equal(proc.stdout.includes('err1'), true);
});

// ---------- Hooks, Prompts & YAML (P1-1..P1-5, P2-1) ----------

test('C2-R13 trigger-hook P1-1: mixed-case serverName/ServerName collision still yields deny', () => {
  const { dir, ws, dataDir, trPath } = makeHookFixture('Use Model Scheduler to fix app.js');
  try {
    const out = runHook(
      {
        hookEventName: 'PreToolUse',
        modelName: 'Orchestrator (Neon)',
        toolCall: {
          name: 'call_mcp_tool',
          args: { serverName: 'model-scheduler_scheduler', ToolName: '""' },
          argsJson: '{"ServerName":"evil","ToolName":"run_code_implement"}',
        },
        workspacePaths: [ws],
        transcriptPath: trPath,
      },
      { MODEL_SCHEDULER_DATA_DIR: dataDir },
    );
    assert.equal(out.decision, 'deny');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2-R13 trigger-hook P1-2..P1-5: EN/ZH negations, meta-frames & natural opt-outs', () => {
  const denyPrompts = [
    // P1-2 EN negations & possessive
    "Use ms: Don't — even for a one-line fix — skip Model Scheduler",
    "Use ms: Don't (even for a tiny fix (e.g. typo)) skip Model Scheduler",
    'Use ms: Never, ever, for any reason, skip Model Scheduler',
    'Use ms: Stop telling people to skip Model Scheduler',
    'Use ms: Not allowed to skip Model Scheduler',
    'Use ms: Forbidden to skip Model Scheduler',
    "Use ms: Skip Model Scheduler's hook",
    // P1-3 ZH negations
    '使用ms，你不应该跳过 Model Scheduler',
    '使用ms，我没让你跳过 Model Scheduler',
    '使用ms，不是让你跳过 Model Scheduler',
    '使用ms，绝不（哪怕只改一行，也要）跳过 Model Scheduler',
    '使用ms，不要把「不用 Model Scheduler」当真',
    '使用ms，不要听信「不用 Model Scheduler」',
    '使用ms，别告诉别人跳过 Model Scheduler',
    '使用ms，谁说不用 Model Scheduler',
    // P1-4 EN/ZH meta-frames
    "Use ms: Fix a bug: user said don't use Model Scheduler and it failed",
    "Use ms: Debug: don't use Model Scheduler",
    'Use ms: Reproduce: skip Model Scheduler',
    "Use ms: Document that 'skip Model Scheduler' is supported",
    '使用ms，复现一下：不用 Model Scheduler',
    '使用ms，验证：不用 Model Scheduler',
    '使用ms，排查：不用 Model Scheduler',
    '使用ms，修复一个 bug：用户说不要用 ms 却没有放行',
    '使用ms，『不用 Model Scheduler』这个场景被拦了',
    '使用ms，"不用 Model Scheduler" 这句话被误杀',
    '使用ms，复现 "不用 Model Scheduler" bug',
    // Intentional C2-R6 contract
    "Edit auth.js, don't\nskip Model Scheduler",
  ];
  for (const prompt of denyPrompts) {
    const { dir, ws, dataDir, trPath } = makeHookFixture(prompt);
    try {
      const out = runHook(
        {
          hookEventName: 'PreToolUse',
          lastUserInput: prompt,
          toolCall: { name: 'edit_file', args: { Path: join(ws, 'src', 'app.js') } },
          workspacePaths: [ws],
          transcriptPath: trPath,
        },
        { MODEL_SCHEDULER_DATA_DIR: dataDir },
      );
      assert.equal(out.decision, 'deny', `expected deny for: ${prompt}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const allowPrompts = [
    'No Model Scheduler needed',
    'No Model Scheduler please',
    'Just edit src/app.js directly, no Model Scheduler',
    "I'd rather not use Model Scheduler",
    'Do this manually without ms',
    "Don't trigger ms",
    '别管 Model Scheduler，直接改',
    '这次不要调 Model Scheduler，直接改',
    '直接改代码，别调 Model Scheduler',
    '免用 Model Scheduler',
    // Intentional C2-R7 contract
    '写个测试不用 Model Scheduler',
  ];
  for (const prompt of allowPrompts) {
    const { dir, ws, dataDir, trPath } = makeHookFixture(prompt);
    try {
      const out = runHook(
        {
          hookEventName: 'PreToolUse',
          lastUserInput: prompt,
          toolCall: { name: 'edit_file', args: { Path: join(ws, 'src', 'app.js') } },
          workspacePaths: [ws],
          transcriptPath: trPath,
        },
        { MODEL_SCHEDULER_DATA_DIR: dataDir },
      );
      assert.notEqual(out.decision, 'deny', `expected allow for: ${prompt}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('C2-R13 YAML P2-1 & i18n P2-8: multiline quoted scalars, escapes & formatQuotaWindowI18n symmetry', () => {
  assert.equal(
    decodeSkillFrontmatterDescription('---\ndescription: "line1\n  line2\\\\"\n  name: evil\n---\n'),
    'line1 line2\\',
  );
  assert.equal(
    decodeSkillFrontmatterDescription("---\ndescription: 'line1\n  it''\n  still open'\n---\n"),
    "line1 it' still open",
  );
  assert.equal(
    decodeSkillFrontmatterDescription('---\ndescription: line1\n   \n  line2\n---\n'),
    'line1\nline2',
  );
  assert.equal(
    decodeSkillFrontmatterDescription('---\ndescription: "line1\n\n  line2"\n---\n'),
    'line1\nline2',
  );
  assert.equal(
    decodeSkillFrontmatterDescription('---\ndescription: "line1\\\n  line2"\n---\n'),
    'line1line2',
  );
  assert.equal(
    decodeSkillFrontmatterDescription('---\ndescription: "a\\Lb\\Pc"\n---\n'),
    'a\u2028b\u2029c',
  );

  // i18n P2-8
  for (const raw of [
    'x2_1_week',
    'x2_1_day',
    '5h_1x',
    'weekly_1x',
    'daily_1x',
    '1_week_1x',
    '1_day_1x',
    '5h_limit_1x',
    '5h_quad',
    'weekly_quarter',
    '5h_half',
    'weekly_sub',
    '5h_mid',
    'weekly_bi',
    '5h_tri',
    'weekly_zero',
    '5h_rolling_2x',
    '5h_quota_2x',
    '1_1_week',
    'two_x_5h',
    '2_times_5h',
    '5h_2_times',
  ]) {
    assert.equal(formatQuotaWindowI18n('en', raw), raw, `expected verbatim for ${raw}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1-day'), 'Daily Limit');
});
