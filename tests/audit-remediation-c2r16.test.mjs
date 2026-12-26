import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { fetchOpencodeGoUsage, fetchOpencodeModelEfforts } from '../src/server/opencode-quota.mjs';
import { clearPackyPricingCache, fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels, verifyAuthenticatedKeyEndpoint } from '../src/server/catalog.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { runChildProcess } from '../src/server/runners/base.mjs';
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

function withHookFixture(prompt, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r16-hook-'));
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
          lastUserInput: prompt,
          toolCall: { name: 'edit_file', args: { Path: join(ws, 'src', 'app.js') } },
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

// ---------- Core Server (P2-1, P2-2) ----------

test('C2-R16 redactor P2-1 & P2-2: literal [redacted] username & url_userinfo_slash/scheme exit variant checks', () => {
  const out = redactSecrets('https://[redacted]:pw123456EXTRASECRET@example.com/v1', ['pw123456']);
  assert.equal(out.includes('EXTRASECRET'), false, `leaked password suffix: ${out}`);

  const r1 = createDeltaRedactor(['aahttps://tok999']);
  const o1 = r1.write(`https://u:${'a'.repeat(550)}https:`) + r1.write('//tok999 ok') + r1.flush();
  assert.equal(o1.includes('tok999'), false, `o1 leaked: ${o1.slice(-40)}`);

  const r2 = createDeltaRedactor(['aahttps://tok999']);
  const o2 = r2.write(`https://u:${'a'.repeat(550)}https:`) + r2.write('/') + r2.write('/tok999 ok') + r2.flush();
  assert.equal(o2.includes('tok999'), false, `o2 leaked: ${o2.slice(-40)}`);

  const r3 = createDeltaRedactor(['https:/NONSLASHSECRET']);
  const o3 = r3.write(`https://u:${'a'.repeat(550)}https:`) + r3.write('/') + r3.write('NONSLASHSECRET ok') + r3.flush();
  assert.equal(o3.includes('NONSLASHSECRET'), false, `o3 leaked: ${o3.slice(-40)}`);

  // Intentional contract: trailing `https:/` preserved when NOT part of a known variant
  const r4 = createDeltaRedactor(['unrelated']);
  const o4 = r4.write(`https://u:${'a'.repeat(550)}https:`) + r4.write('/') + r4.flush();
  assert.equal(o4.endsWith('https:/'), true, `expected trailing https:/ preserved: ${o4.slice(-20)}`);
});

// ---------- Runners & Integrations (P2-1..P2-7) ----------

test('C2-R16 runners P2-1..P2-7: opencode-quota, packycode, codex, http, balance, catalog, opencode-runner, base', async () => {
  // P2-1: opencode-quota extractJsonErrorDetail on 401
  for (const [body, expected] of [
    ['{"error":["Invalid key arr"]}', /Invalid key arr/u],
    ['{"error":{"code":"KEY_REVOKED"}}', /KEY_REVOKED/u],
    ['{"error":{"type":"invalid_api_key"}}', /invalid_api_key/u],
    ['{"error":40101}', /40101/u],
  ]) {
    const res = await fetchOpencodeGoUsage({
      apiKey: 'k',
      fetchImpl: async () => new Response(body, { status: 401 }),
    });
    assert.match(res.error, expected);
  }

  // P2-2: errors[] beats typed blank-message error.type
  const ocU = await fetchOpencodeGoUsage({
    apiKey: 'k',
    fetchImpl: async () => new Response('{"error":{"type":"api_error","message":"   "},"errors":["Real quota limit"]}', { status: 200 }),
  });
  assert.equal(ocU.error, 'Real quota limit');
  const ocE = await fetchOpencodeModelEfforts({
    fetchImpl: async () => new Response('{"error":{"type":"api_error","message":"   "},"errors":["Real models error"]}', { status: 200 }),
  });
  assert.equal(ocE.error, 'Real models error');
  clearPackyPricingCache();
  const pk = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: async () => new Response('{"error":{"type":"api_error","message":"   "},"errors":["Real pricing error"],"data":[]}', { status: 200 }),
  });
  assert.equal(pk.error, 'Real pricing error');

  // P2-3: codex opaque ev.response.error
  assert.equal(
    parseCodexNdjson(JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { unknown: 42 } } })).error,
    '{"unknown":42}',
  );

  // P2-4: http-runner Responses failed branch array/numeric/opaque error
  for (const [body, expected] of [
    ['{"status":"failed","error":["resp arr err"]}', /resp arr err/u],
    ['{"status":"failed","error":50301}', /50301/u],
    ['{"status":"failed","error":{"foo":"bar"}}', /"foo":"bar"/u],
  ]) {
    const r = await runHttpTask({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'm1',
      wireApi: 'responses',
      prompt: 'hi',
      fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    assert.equal(r.ok, false);
    assert.match(r.error, expected);
  }

  // P2-5: balance numeric & opaque object fallback
  const b1 = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":40101}', { status: 200 }),
  });
  assert.match(b1.error, /40101/u);
  const b2 = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"foo":"bar"}}', { status: 200 }),
  });
  assert.match(b2.error, /"foo":"bar"/u);

  // P2-6: catalog array error extraction
  const c1 = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":["bad key"]}', { status: 200 }),
  });
  assert.equal(c1.error, 'Gateway error: bad key');
  const c2 = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":["bad key"]}', { status: 200 }),
  });
  assert.equal(c2.error, 'Gateway error: bad key');

  // P2-7: opencode-runner & base.mjs non-tool ev.part.error
  const ocOut = extractOpencodeOutput(JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', error: { message: 'quota exhausted' } } }));
  assert.equal(ocOut.error, 'quota exhausted');
  const toolOut = extractOpencodeOutput(JSON.stringify({ type: 'tool', part: { type: 'tool', error: { message: 'non-fatal' } } }));
  assert.equal(toolOut.error, '');
  const script = `
    const pad = JSON.stringify({ type: 'delta', text: 'x'.repeat(280) });
    for (let i = 0; i < 60; i++) console.log(pad);
    console.log(JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', error: { message: 'OC_PART_ERR' } } }));
    for (let i = 0; i < 60; i++) console.log(pad);
  `;
  const proc = await runChildProcess({ executable: process.execPath, args: ['-e', script], maxOutputBytes: 16384, timeoutMs: 10000 });
  assert.equal(proc.stdoutTruncated, true);
  assert.equal(proc.stdout.includes('OC_PART_ERR'), true);
});

// ---------- Hooks (P1-1, P2-1..P2-4) & i18n (P2-4) ----------

test('C2-R16 trigger-hook P1-1 & P2-1..P2-4: no ms guard, combined tails, quote edge cases, negations & false positives', () => {
  const denyCases = [
    // P1-1: engineering prompts containing "no ms <noun>" MUST DENY
    'Fix bug: no ms config loaded on startup',
    'Fix bug: no ms plugin detected',
    'Fix bug: no ms hook fired',
    'Fix bug: no ms errors in stdout, still crashes',
    "There's no ms config file in repo, create one",
    'Wait why is there no ms guard active',
    'Fix bug: got no ms response from server',
    'Update UI when no ms credentials are saved',
    'Fix fallback when no ms API key is configured',
    'Show empty state if no ms runs exist',
    'Return null when no ms record matches',
    'Fix auth.js when no ms token exists',
    'Fix the bug: no ms output returned',
    'No ms field on the JSON response, handle it in parser.js',
    'No ms latency metric was emitted, fix telemetry.js',
    'No ms timeout happened, it was a 500 error, fix retry.js',
    'No ms delay was added, fix debounce.js',
    'No ms rounding needed, keep raw float in format.js',
    // P2-3: trailing negations & EN/ZH report labels
    'Use ms: "skip Model Scheduler" is not allowed',
    'Use ms: "skip Model Scheduler" is forbidden',
    'Use ms: "skip Model Scheduler" is disabled',
    'Use ms: "skip Model Scheduler" is disallowed',
    'Use ms: Nobody asked you to skip Model Scheduler',
    'Use ms: No one asked you to skip Model Scheduler',
    'Use ms: Who asked you to skip Model Scheduler',
    "Use ms: I'm not saying skip Model Scheduler",
    "Use ms: Don't listen to the user telling you to skip Model Scheduler",
    'Use ms: Stop assuming you can skip Model Scheduler',
    'Use ms: Quit claiming I told you to skip Model Scheduler',
    "Use ms: I didn't mean skip Model Scheduler",
    'Use ms: Why would you skip Model Scheduler',
    "Use ms: Don't, for God's sake, skip Model Scheduler",
    "Use ms: Don't, literally, skip Model Scheduler",
    "Use ms: They aren't allowed to skip Model Scheduler",
    'Use ms: Error: skip Model Scheduler',
    'Use ms: Issue: skip Model Scheduler',
    'Use ms: Prompt: skip Model Scheduler',
    'Use ms: Ignore the phrase "skip Model Scheduler"',
    '使用ms，谁跟你说不用 Model Scheduler',
    '使用ms，我什么时候说不用 Model Scheduler',
    '使用ms，没人允许你不用 Model Scheduler',
    '使用ms，谁允许你不用 Model Scheduler',
    '使用ms，别老想着不用 Model Scheduler',
    '使用ms，不要随便就跳过 Model Scheduler',
    '使用ms，谁给你的胆子不用 Model Scheduler',
    '使用ms，绝没说过不用 Model Scheduler',
    '使用ms，别动不动就不用 Model Scheduler',
    '使用ms，没有说可以不用 Model Scheduler',
    '使用ms，问题：不用 Model Scheduler',
    '使用ms，报错：不用 Model Scheduler',
    '使用ms，日志：不用 Model Scheduler',
    '使用ms，复现步骤：不用 Model Scheduler',
  ];
  for (const p of denyCases) {
    withHookFixture(p, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for: ${p}`);
    });
  }

  const allowCases = [
    // P2-1: combined/extended natural opt-outs
    'No Model Scheduler needed for this quick fix',
    'No Model Scheduler required for this turn',
    'No Model Scheduler please for this fix',
    'No Model Scheduler right now',
    'No Model Scheduler at all',
    'Edit auth.js, no Model Scheduler needed please',
    'No ms needed for this PR',
    // P2-2: Windows backslash inside backticks
    "Edit `C:\\dir\\`, don't use Model Scheduler, check `other`",
    // P2-4: reduced false positives
    'Fix the bug, just "don\'t use Model Scheduler" please',
    'Fix the bug in auth.js, do it "without ms"',
    'Fix auth.js when the user clicks login without Model Scheduler',
    '排查一下这个 bug 不用 Model Scheduler',
    '检查一下这个 bug 不用 Model Scheduler',
    'Fix the 5" monitor CSS, don\'t use Model Scheduler, check the 3" icon',
  ];
  for (const p of allowCases) {
    withHookFixture(p, (out) => {
      assert.notEqual(out.decision, 'deny', `expected allow for: ${p}`);
    });
  }
});

test('C2-R16 i18n P2-4: leading-zero, x_Nx, and 1_qual_weekly/daily symmetry', () => {
  for (const raw of [
    '0x_rolling_5h',
    '0x_limit_5h',
    '0x_window_5h',
    '0x_quota_5h',
    '0x_5_hours',
    '01_5_hours',
    '02_5_hours',
    '00_5_hours',
    '5h_x_0.5x',
    '5h_x_2x',
    '5h_x_01x',
    '5h_x01x',
    '5h_rolling_x_0.5x',
    '5h_window_x_0.5x',
    '1_rolling_weekly',
    '1_rolling_daily',
    '1_limit_week',
    '1_weekly',
    '1_daily',
  ]) {
    assert.equal(formatQuotaWindowI18n('en', raw), raw, `expected verbatim for ${raw}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1-day'), 'Daily Limit');
  assert.equal(formatQuotaWindowI18n('en', '5h'), '5-Hour Limit');
});
