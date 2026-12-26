import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { runChildProcess } from '../src/server/runners/base.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { fetchOpencodeGoUsage, fetchOpencodeModelEfforts } from '../src/server/opencode-quota.mjs';
import { clearPackyPricingCache, fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r15-hook-'));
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

// ---------- Core Server (P2-1..P2-3) ----------

test('C2-R15 store P2-1: systemAccessToken, addKey, bulkImportKeys reject C1/non-ASCII/zero-width', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r15-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({
      templateId: 'custom',
      name: 'Relay',
      baseUrl: 'https://relay.example.com/v1',
      consoleUrl: 'https://console.example.com',
    });
    for (const bad of ['sys_tok\u200b123456', 'sys_tok\x80123456', 'sys_tok\x85123456', 'sys_toké123456']) {
      await assert.rejects(() => store.setBalanceCredentials(prov.id, { systemAccessToken: bad, userId: '12345' }));
    }
    for (const bad of ['sk-test\u200b12345678', 'sk-test\x8012345678', 'sk-test\x8512345678']) {
      await assert.rejects(() => store.addKey(prov.id, { label: 'bad', secret: bad }));
    }
    const bulk = await store.bulkImportKeys(prov.id, 'bad1|sk-bulk\u200b12345678\nbad2|sk-bulk\x8012345678\ngood|sk-bulk1234567890');
    assert.equal(bulk.addedCount, 1);
    assert.equal(bulk.skippedCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2-R15 redactor P2-2 & P2-3: prefix-sharing variant span merge & pw@https:/ across @', () => {
  assert.equal(redactSecrets('hello sk-1234567890abcdef world', ['sk-1234567890abcdef']), 'hello [redacted] world');
  for (const [input, secret, leaked] of [
    ['https://host:pass12345@example.com/ok', 'host:pass', '12345'],
    ['Authorization: Bearer abc_defghijklmnop', 'Bearer abc', '_defghijklmnop'],
    ['api_key=1234567890abcdef', 'api_key=12', '34567890abcdef'],
    ['OPENAI_API_KEY=sk-1234567890abcdef', 'OPENAI_API_KEY=sk', '1234567890abcdef'],
    ['token=sk-abc123XYZ789012345', 'sk-abc123', 'XYZ789012345'],
    ['ghp_1234567890abcdefghijklmnop', 'ghp_1234', '567890abcdefghijklmnop'],
  ]) {
    const out = redactSecrets(input, [secret]);
    assert.equal(out.includes(leaked), false, `leaked ${leaked} from ${input}: ${out}`);
  }

  for (const cs of [1, 2, 13, 64, 540]) {
    const dr = createDeltaRedactor(['pw@https:/']);
    const text = `https://${'a'.repeat(520)}u:pw@https:/`;
    let out = '';
    for (let i = 0; i < text.length; i += cs) out += dr.write(text.slice(i, i + cs));
    out += dr.flush();
    assert.equal(out.slice(8).includes('https:/'), false, `chunkSize=${cs} leaked: ${out.slice(-40)}`);
  }
});

// ---------- Runners & Integrations (P2-1..P2-4) ----------

test('C2-R15 runners P2-1..P2-4: base item truncation, codex ERROR/msg/detail/opaque, opencode-quota & packycode details', async () => {
  // base.mjs retains item.type=error, item.error, item.errors under truncation
  const script = `
    const pad = JSON.stringify({ type: 'delta', text: 'x'.repeat(280) });
    for (let i = 0; i < 60; i++) console.log(pad);
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'error', message: 'fatal codex item error' } }));
    for (let i = 0; i < 60; i++) console.log(pad);
  `;
  const proc = await runChildProcess({
    executable: process.execPath,
    args: ['-e', script],
    maxOutputBytes: 16384,
    timeoutMs: 10000,
  });
  assert.equal(proc.stdoutTruncated, true);
  assert.equal(proc.stdout.includes('fatal codex item error'), true);

  // codex case-insensitive ERROR, item.msg, item.detail, opaque item.error
  assert.equal(parseCodexNdjson(JSON.stringify({ type: 'item.completed', item: { type: 'ERROR', message: 'upper boom' } })).error, 'upper boom');
  assert.equal(parseCodexNdjson(JSON.stringify({ type: 'item.completed', item: { type: 'error', msg: 'item msg' } })).error, 'item msg');
  assert.equal(parseCodexNdjson(JSON.stringify({ type: 'item.completed', item: { type: 'error', detail: 'item detail' } })).error, 'item detail');
  assert.equal(parseCodexNdjson(JSON.stringify({ type: 'item.completed', item: { type: 'error', error: { unknown: 1 } } })).error, '{"unknown":1}');

  // opencode-quota error[] & error.type
  const ocU1 = await fetchOpencodeGoUsage({ apiKey: 'k', fetchImpl: async () => new Response('{"error":{"type":"api_error"}}', { status: 200 }) });
  assert.equal(ocU1.ok, false);
  assert.match(ocU1.error, /api_error/u);
  const ocU2 = await fetchOpencodeGoUsage({ apiKey: 'k', fetchImpl: async () => new Response('{"error":["arr err"]}', { status: 200 }) });
  assert.equal(ocU2.ok, false);
  assert.match(ocU2.error, /arr err/u);
  const ocE1 = await fetchOpencodeModelEfforts({ fetchImpl: async () => new Response('{"error":{"type":"api_error"}}', { status: 200 }) });
  assert.equal(ocE1.ok, false);
  assert.match(ocE1.error, /api_error/u);

  // packycode error.code / error.type / numeric error
  clearPackyPricingCache();
  const pk1 = await fetchPackyPricingCatalog({ forceRefresh: true, fetchImpl: async () => new Response('{"error":{"code":500},"data":[]}', { status: 200 }) });
  assert.equal(pk1.ok, false);
  assert.match(pk1.error, /500/u);
  const pk2 = await fetchPackyPricingCatalog({ forceRefresh: true, fetchImpl: async () => new Response('{"error":{"type":"api_error"},"data":[]}', { status: 200 }) });
  assert.equal(pk2.ok, false);
  assert.match(pk2.error, /api_error/u);
  const pk3 = await fetchPackyPricingCatalog({ forceRefresh: true, fetchImpl: async () => new Response('{"error":500,"data":[]}', { status: 200 }) });
  assert.equal(pk3.ok, false);
  assert.match(pk3.error, /500/u);
});

// ---------- Hooks, YAML & i18n (P1-1, P1-2, P2-1..P2-3, i18n P2-1) ----------

test('C2-R15 trigger-hook P1-1, P1-2, P2-1 & P2-2: quote parity, EN/ZH negations & natural opt-outs', () => {
  const allowCases = [
    // P1-1 flanking separate quoted tokens must NOT trigger isWrappedInQuotes
    "Fix the `auth.js` bug, don't use Model Scheduler, check `login.js`",
    'Fix the "login" bug, don\'t use Model Scheduler, rename "foo"',
    "Fix the 'login' bug, skip Model Scheduler, update 'logout'",
    'Fix the “login” bug, skip Model Scheduler, update “logout”',
    '修复「登录」bug，不用 Model Scheduler，顺便改「登出」',
    'Fix the "save" bug, 不用 Model Scheduler, 也别改 "load"',
    "Check the user's `foo.js` file, skip Model Scheduler, don't break `bar.js`",
    // P2-1 expanded no ms / no Model Scheduler & narrowed EN_MS_TIME_CTX_RE
    'No Model Scheduler for this small auth bug fix',
    'No ms for this PR',
    'No ms, just edit auth.js',
    'Fix this bug, no ms',
    'Convert this file to TypeScript without ms',
    'Parse the YAML header without ms',
    'Round corners on button without ms',
    'Update print layout without ms',
  ];
  for (const p of allowCases) {
    withHookFixture(p, (out) => {
      assert.notEqual(out.decision, 'deny', `expected allow for: ${p}`);
    });
  }

  const denyCases = [
    // Real quoted meta-frames stay denied
    'Fix the hook bug where "don\'t use Model Scheduler" fails',
    "Fix the hook bug where 'skip Model Scheduler' fails",
    'Fix the hook bug where `avoid ms` fails',
    // Time-unit contexts stay denied
    'Format elapsed time without ms precision',
    'Print timestamps without ms',
    'Display duration without ms',
    'Round seconds without ms',
    // P1-2 EN/ZH negations & meta-frames
    "Use ms: You weren't supposed to skip Model Scheduler",
    "Use ms: You aren't supposed to skip Model Scheduler",
    'Use ms: Nobody told you to skip Model Scheduler',
    'Use ms: Who told you to skip Model Scheduler',
    'Use ms: Who said skip Model Scheduler',
    "Use ms: I didn't tell you to skip Model Scheduler",
    "Use ms: I didn't say skip Model Scheduler",
    'Use ms: Stop insisting I skip Model Scheduler',
    'Use ms: Quit telling me to skip Model Scheduler',
    'Use ms: Debugging: skip Model Scheduler',
    '使用ms，我没说不用 Model Scheduler',
    '使用ms，没人让你不用 Model Scheduler',
    '使用ms，谁教你不用 Model Scheduler',
    '使用ms，别以为你可以不用 Model Scheduler',
    '使用ms，不要听他们说不用 Model Scheduler',
    '使用ms，排障：不用 Model Scheduler',
    '使用ms，凭什么不用 Model Scheduler',
    // P2-2 rare comma-delimited parenthetical negations
    "Use ms: Don't, I repeat, skip Model Scheduler",
    "Use ms: Don't, actually, skip Model Scheduler",
  ];
  for (const p of denyCases) {
    withHookFixture(p, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for: ${p}`);
    });
  }
});

test('C2-R15 YAML P2-3 byte-parity & i18n P2-1 symmetry', () => {
  assert.equal(
    decodeSkillFrontmatterDescription('---\ndescription: "line1\\\t\n  line2"\n---\n'),
    'line1\t line2',
  );
  const hookSrc = readFileSync(HOOK_SCRIPT, 'utf8');
  const trigSrc = readFileSync(join(process.cwd(), 'src', 'server', 'triggers.mjs'), 'utf8');
  const hookDec = hookSrc.match(/function decodeFrontmatterDescription[\s\S]*?\n\}/)?.[0].replace('decodeFrontmatterDescription', 'FN');
  const trigDec = trigSrc.match(/export function decodeSkillFrontmatterDescription[\s\S]*?\n\}/)?.[0].replace('export function decodeSkillFrontmatterDescription', 'function FN');
  assert.equal(hookDec, trigDec, 'YAML decoders diverged!');

  for (const raw of [
    '2x_rolling_5h',
    '2x_limit_5h',
    'not_limit_5h',
    'no_limit_5h',
    'non_rolling_5h',
    'double_quota_5h',
    '2x_window_5h',
    '0_limit_5h',
    'x2_limit_5h',
    'one_limit_5h',
    '1_rolling_5h',
    '1_five_hours',
    '5h_01x',
    '5h_x_half',
    '5h_x_two',
  ]) {
    assert.equal(formatQuotaWindowI18n('en', raw), raw, `expected verbatim for ${raw}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '5h'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', '5_hours'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', 'five_hours'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1-day'), 'Daily Limit');
});
