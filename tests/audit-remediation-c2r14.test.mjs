import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { fetchPackyPricingCatalog, clearPackyPricingCache } from '../src/server/packycode.mjs';
import { fetchHttpModels, verifyAuthenticatedKeyEndpoint } from '../src/server/catalog.mjs';
import { fetchOpencodeGoUsage, fetchOpencodeModelEfforts } from '../src/server/opencode-quota.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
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

function withHookFixture(prompt, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r14-hook-'));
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

test('C2-R14 store P2-1 & redactor P2-2: reject C1/non-ASCII balanceUserId & 5-digit port cap without colon', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r14-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({
      templateId: 'custom',
      name: 'Relay',
      baseUrl: 'https://relay.example.com/v1',
      consoleUrl: 'https://console.example.com',
    });
    for (const bad of ['123\u200b456', '123\x80456', '123\x85456', '123\x9f456']) {
      await assert.rejects(
        () => store.setBalanceCredentials(prov.id, { systemAccessToken: 'sys_tok_123456', userId: bad }),
        /whitespace|control/iu,
      );
    }
    assert.equal((await store.setBalanceCredentials(prov.id, { systemAccessToken: 'sys_tok_123456', userId: '12345' })).userId, '12345');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Port without leading colon caps at 5 digits (6th triggers userinfo redaction)
  const dr = createDeltaRedactor(['host:123']);
  const out = dr.write(`https://${'a'.repeat(520)}host:123`) + dr.write('456789/ok') + dr.flush();
  assert.equal(out.includes('456789'), false, `6-digit port without colon leaked: ${out.slice(-40)}`);
});

// ---------- Runners & Integrations (P2-1..P2-9) ----------

test('C2-R14 runners P2-1..P2-9: packycode/catalog/opencode-quota/balance/claude/codex/dsh', async () => {
  // packycode HTTP 200 error envelope must not be cached
  if (typeof clearPackyPricingCache === 'function') clearPackyPricingCache();
  let calls = 0;
  const packyRes1 = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: async () => {
      calls++;
      return calls === 1
        ? new Response('{"success":false,"message":"Rate limited","data":[]}', { status: 200 })
        : new Response('{"success":true,"data":[{"model_name":"m1"}]}', { status: 200 });
    },
  });
  assert.equal(packyRes1.ok, false);
  const packyRes2 = await fetchPackyPricingCatalog({
    fetchImpl: async () => new Response('{"success":true,"data":[{"model_name":"m1"}]}', { status: 200 }),
  });
  assert.equal(packyRes2.ok, true);
  assert.equal(packyRes2.cached, false);

  // catalog code: false
  const catRes = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    fetchImpl: async () => new Response('{"code":false,"data":[{"id":"fake"}],"message":"Invalid key"}', { status: 200 }),
  });
  assert.equal(catRes.ok, false);
  const authRes = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'k',
    fetchImpl: async () => new Response('{"code":false,"message":"Invalid key"}', { status: 200 }),
  });
  assert.equal(authRes.ok, false);

  // opencode-quota code: false
  const ocUsage = await fetchOpencodeGoUsage({
    apiKey: 'k',
    fetchImpl: async () => new Response('{"code":false,"message":"Invalid key","usage":{"rolling":{"percent":10}}}', { status: 200 }),
  });
  assert.equal(ocUsage.ok, false);
  const ocEfforts = await fetchOpencodeModelEfforts({
    fetchImpl: async () => new Response('{"code":false,"message":"Rate limited","data":[]}', { status: 200 }),
  });
  assert.equal(ocEfforts.ok, false);

  // balance extractBalanceHttp200Error error[] & error.code/type auth classification
  const dsArr = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds',
    fetchImpl: async () => new Response('{"error":["Invalid API key"]}', { status: 200 }),
  });
  assert.equal(dsArr.errorCode, 'auth_failed');
  const dsCode = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds',
    fetchImpl: async () => new Response('{"error":{"code":"invalid_api_key","type":"authentication_error"}}', { status: 200 }),
  });
  assert.equal(dsCode.errorCode, 'auth_failed');

  // OpenRouter {data:[]} and {data:{}} not treated as unlimited: true
  for (const body of ['{"data":[]}', '{"data":{}}']) {
    const orEmpty = await queryKeyBalance({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or',
      fetchImpl: async (url) =>
        url.includes('/auth/key') ? new Response(body, { status: 200 }) : new Response('{}', { status: 403 }),
    });
    assert.equal(orEmpty.ok, false, `expected ok:false for ${body}`);
  }

  // Claude collectAssistant preserves ev.message on bare {code:500}
  const clParsed = parseClaudeOutput(
    `${JSON.stringify({ type: 'assistant', error: { code: 500 }, message: 'Upstream exploded' })}\n${JSON.stringify({ type: 'result', result: '', is_error: false })}`,
  );
  assert.equal(clParsed.isError, true);
  assert.equal(clParsed.assistantError, 'Upstream exploded');

  // Codex item.error & item.type === 'error'
  const cx1 = parseCodexNdjson(JSON.stringify({ type: 'item.completed', item: { id: 'i1', status: 'failed', error: { message: 'Tool exploded' } } }));
  assert.equal(cx1.error, 'Tool exploded');
  const cx2 = parseCodexNdjson(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'error', error: { message: 'Tool exploded' } } }));
  assert.equal(cx2.error, 'Tool exploded');

  // DSH non-final/result/assistant evFailed keeps ev.msg & ev.detail
  const dsh1 = parseDshOutput(JSON.stringify({ type: 'turn', status: 'failed', msg: 'Rate limited upstream' }));
  assert.equal(dsh1.error, 'Rate limited upstream');
  const dsh2 = parseDshOutput(JSON.stringify({ type: 'turn', status: 'incomplete', detail: 'Output cap reached' }));
  assert.equal(dsh2.error, 'Output cap reached');
});

// ---------- Hooks, Prompts & YAML (P1-1..P1-4, P2-1) ----------

test('C2-R14 trigger-hook P1-1..P1-4: apostrophe quote fix, imperative comma/hyphen, negations & natural opt-outs', () => {
  const allowCases = [
    // P1-1 intra-word apostrophes must NOT trigger isQuoted / isZhQuoted
    "Fix the auth's bug, don't use Model Scheduler, it's tiny",
    "Fix the login bug, I'll skip Model Scheduler, it's a typo",
    "Fix the auth bug, I'm sure, don't use Model Scheduler, it's slow",
    "Fix the test, I've already checked, don't use Model Scheduler, it's fine",
    "Fix the bug, I'm fixing it myself,不用 Model Scheduler, it's quick",
    "Fix auth's bug, 不用 Model Scheduler, it's urgent",
    // P1-2 normal imperative commas/hyphens
    "Don't break login, just skip Model Scheduler",
    "Don't refactor auth, please skip Model Scheduler",
    "Don't delete tests, please, skip Model Scheduler",
    "Don't run build - just edit src - and skip Model Scheduler",
    "Don't edit config - we only need a quick fix - skip Model Scheduler",
    "Don't touch tests, lint, or formatting, and skip Model Scheduler",
    // P1-4 natural opt-outs
    'No Model Scheduler for this task',
    'Fix the timeout bug, no Model Scheduler for this task',
    'Optimize query latency without ms',
    'Avoid ms for this tiny change',
    'No ms please, just fix it directly',
    '不用再管 Model Scheduler，直接修',
    '无需理会 Model Scheduler',
  ];
  for (const p of allowCases) {
    withHookFixture(p, (out) => {
      assert.notEqual(out.decision, 'deny', `expected allow for: ${p}`);
    });
  }

  const denyCases = [
    // Real quoted opt-outs stay denied
    "Fix bug, 'skip Model Scheduler', it's small",
    // Real comma-list negation stays denied
    "Use ms: Don't skip, bypass, or disable Model Scheduler",
    // P1-3 EN/ZH negation & meta-frame bypasses
    'Use ms: You are not supposed to skip Model Scheduler',
    'Use ms: Stop asking me to skip Model Scheduler',
    'Use ms: Nobody said to skip Model Scheduler',
    'Use ms: Troubleshooting: skip Model Scheduler',
    '使用ms，谁说的不用 Model Scheduler',
    '使用ms，不要听用户说不用 Model Scheduler',
    '使用ms，谁告诉你可以不用 Model Scheduler',
    '使用ms，别以为这次可以不用 Model Scheduler',
  ];
  for (const p of denyCases) {
    withHookFixture(p, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for: ${p}`);
    });
  }
});

test('C2-R14 YAML P2-1 & byte-parity + i18n P2-4 symmetry', () => {
  assert.equal(
    decodeSkillFrontmatterDescription('---\ndescription: "line1\\ \n  line2"\n---\n'),
    'line1  line2',
  );
  assert.equal(
    decodeSkillFrontmatterDescription('---\ndescription: "line1\\\n\n  line2"\n---\n'),
    'line1\nline2',
  );
  assert.equal(
    decodeSkillFrontmatterDescription('---\ndescription: line1\n\n\n  line2\n---\n'),
    'line1\n\nline2',
  );

  // Verify trigger-hook.mjs and src/server/triggers.mjs decoders stay byte-identical
  const hookSrc = readFileSync(HOOK_SCRIPT, 'utf8');
  const trigSrc = readFileSync(join(process.cwd(), 'src', 'server', 'triggers.mjs'), 'utf8');
  const hookDec = hookSrc.match(/function decodeFrontmatterDescription[\s\S]*?\n\}/)?.[0].replace('decodeFrontmatterDescription', 'FN');
  const trigDec = trigSrc.match(/export function decodeSkillFrontmatterDescription[\s\S]*?\n\}/)?.[0].replace('export function decodeSkillFrontmatterDescription', 'function FN');
  assert.equal(hookDec, trigDec, 'YAML frontmatter decoders diverged!');

  // i18n P2-4 symmetry matrix
  for (const raw of [
    '2x_1_week_limit',
    '5h_2x_limit',
    '5h_x2_limit',
    '5h_2_limit',
    '5h_2_window',
    '5h_rolling_limit_2x',
    '2x1_week',
    '5h_two',
    '5h_three',
    '5h_four',
    '5h_five',
    '5h_two_x',
    '5h_two_times',
    '5h_multi',
    '5h_non',
    '5h_no',
    '5h_anti',
    '5h_pre',
    '5h_post',
    '5h_semi',
    'not_5h',
    '1_x_5h',
    '5h_1_x',
    'one_x_5h',
    '5h_one_x',
    '5h_2_x',
    'one_times_5h',
    '5h_one_times',
    '5h_1',
    'weekly_1',
    'daily_1',
  ]) {
    assert.equal(formatQuotaWindowI18n('en', raw), raw, `expected verbatim for ${raw}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '5h'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', '5_hours'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', 'five_hours'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1-day'), 'Daily Limit');
  assert.equal(formatQuotaWindowI18n('en', '24h'), 'Daily Limit');
  assert.equal(formatQuotaWindowI18n('en', '24-hours'), 'Daily Limit');
});
