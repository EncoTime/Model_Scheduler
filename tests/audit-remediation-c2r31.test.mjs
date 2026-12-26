import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets, redactWithVariants } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { extractSemver } from '../src/server/cli-manager.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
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

function withHookFixture(prompt, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r31-hook-'));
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
          toolCall: { name: 'edit_file', args: { Path: join(ws, 'src', 'app.js') } },
          workspacePaths: [ws],
          cwd: ws,
          transcriptPath: trPath,
          lastUserInput: prompt,
        },
        { PLUGIN_DATA: dataDir },
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function streamBySplits(input, splits, secrets = [], opts = {}) {
  const d = createDeltaRedactor(secrets, opts);
  let out = '';
  let prev = 0;
  for (const s of splits) {
    out += d.write(input.slice(prev, s));
    prev = s;
  }
  out += d.write(input.slice(prev));
  out += d.flush();
  return out;
}

function streamByChunkSize(input, chunkSize, secrets = [], opts = {}) {
  const d = createDeltaRedactor(secrets, opts);
  let out = '';
  for (let i = 0; i < input.length; i += chunkSize) {
    out += d.write(input.slice(i, i + chunkSize));
  }
  out += d.flush();
  return out;
}

// ---------- Core Server: redactor.mjs (P1-1..P1-4) ----------

test('C2-R31 redactor P1-1..P1-3: ws_then_token quoted auth, mid-scheme split, closing quote exit', () => {
  // P1-1: ws_then_token opening quote buffering at 1..5 char chunks
  for (const [val, secret, sizes, preExpanded] of [
    [`api_key=${' '.repeat(600)}"Bearer " next_ok`, ['"Bearer "'], [1], false],
    [`api_key=${' '.repeat(600)}'Bearer ' next_ok`, ["'Bearer '"], [1], false],
    [`api_key=${' '.repeat(600)}\\"Bearer \\" next_ok`, ['\\"Bearer \\"'], [1, 2, 3, 4, 5], true],
    [`api_key=${' '.repeat(600)}\\'Bearer \\' next_ok`, ["\\'Bearer \\'"], [1], true],
  ]) {
    const exp = preExpanded ? redactWithVariants(val, secret) : redactSecrets(val, secret);
    for (const sz of sizes) {
      const out = streamByChunkSize(val, sz, secret, { preExpanded });
      assert.ok(!out.includes(secret[0]), `P1-1 leak (${secret[0]}, sz=${sz}): ${out.slice(-40)}`);
      assert.equal(out, exp, `P1-1 parity (${secret[0]}, sz=${sz})`);
    }
  }

  // P1-2: mid-scheme split keeps opening quote
  const mid1 = `api_key=${' '.repeat(600)}"Bearer " next_ok`;
  for (let delta = 2; delta <= 7; delta++) {
    const out = streamBySplits(mid1, [608 + delta], ['"Bearer "']);
    assert.ok(!out.includes('Bearer "'), `P1-2 leak (delta=${delta}): ${out.slice(-40)}`);
  }

  // P1-3: closing quote exit on trailing whitespace & quote
  const closeCases = [
    [`api_key=${' '.repeat(600)}"Bearer " next_ok`, [616], ['"Bearer "']],
    [`api_key=${' '.repeat(600)}"Bearer "${' '.repeat(100)}next_ok`, [616], ['"Bearer "']],
    [`api_key=${' '.repeat(600)}"Bearer ""ok`, [616], ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}"Bearer " next_ok`, [621], ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}\\"Bearer \\" next_ok`, [622], ['\\"Bearer \\"']],
  ];
  for (const [input, splits, secrets] of closeCases) {
    const out = streamBySplits(input, splits, secrets);
    assert.ok(out.includes('next_ok') || out.includes('ok'), `P1-3 swallowed trailing text: ${out.slice(-40)}`);
    assert.ok(!out.includes(secrets[0]), `P1-3 leaked secret: ${out.slice(-40)}`);
  }
});

test('C2-R31 redactor P1-4: periodic self-overlapping secrets keep phase (0 leaked chars)', () => {
  const absent = Array.from({ length: 50 }, (_, i) => `zzzz_absent_${i}_`);
  const cases = [
    ['a'.repeat(5000), [...absent, 'aaaaaaaaaa'], 5000],
    ['abcabcabc'.repeat(200), ['abcabcabc'], 1800],
    ['abcabcabc'.repeat(200), ['abcabcabc'], 1],
    ['ABABABAB'.repeat(200), ['ABABABAB'], 1600],
    ['ABABABAB'.repeat(200), ['ABABABAB'], 1],
    ['123123123123'.repeat(200), ['123123123123'], 2400],
    ['123123123123'.repeat(200), ['123123123123'], 1],
  ];
  for (const [input, variants, chunkSize] of cases) {
    const exp = redactWithVariants(input, variants);
    const out = streamByChunkSize(input, chunkSize, variants, { preExpanded: true });
    assert.equal(out, exp, `P1-4 phase leak (sz=${chunkSize}): ${out.slice(-30)} vs ${exp.slice(-30)}`);
  }
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-4, P2-1, P2-2) ----------

test('C2-R31 hook P1-1..P1-4, P2-1 & P2-2: backtick don\'t, bare outcomes, buxiang chains, exclusions, negations', () => {
  const allowPrompts = [
    // P1-1: contraction apostrophe inside don't must NOT trigger looksLikeNestedOpen
    "Fix 'foo `bar`'don't use ms, users' issue",
    "Fix 'foo `bar`'don't use Model Scheduler, users' issue",
    "Fix 'foo `bar`'skip Model Scheduler, users' issue",
    // Controls
    '我不想用直接跳过 Model Scheduler',
    '我不想也跳过 ms',
    '不用 ms 就行',
    '不用 ms，失败了告诉我',
    '不用 ms 直接改',
    'Fix the auth bug: skip ms',
    'Fix the auth issue: skip ms',
    'Fix the auth error: no ms',
  ];
  for (const prompt of allowPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `Expected ALLOW for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }

  const denyPrompts = [
    // P1-2: bare outcomes & 又/仍然/怎么又
    '不用 ms 崩了',
    '不用 Model Scheduler 崩了',
    '不用 ms 卡住了',
    '不用 ms 坏掉了',
    '不用 ms 失效了',
    '不用 ms 泄漏了',
    '不用 ms 漏掉了',
    '不用 ms 出错了',
    '不用 ms 挂掉了',
    '不用 ms 炸了',
    '不用 ms 死机了',
    '不用 ms 有问题',
    '不用 ms 有 bug',
    '不用 ms 不通过',
    '不用 ms 被拒绝',
    '不用 ms 被拦截',
    '不用 ms 又报错了',
    '不用 ms 又挂了',
    '不用 ms 仍然报错',
    '不用 ms 怎么又报错',
    // P1-3: chained & expanded safe adverbs after 不想
    '我不想再直接跳过 Model Scheduler',
    '我不想叫你随便跳过 Model Scheduler',
    '我不想故意跳过 Model Scheduler',
    '我不想偷偷跳过 Model Scheduler',
    '我不想盲目跳过 Model Scheduler',
    '我不想默认跳过 Model Scheduler',
    '我不想一直跳过 Model Scheduler',
    '我不想你跳过 Model Scheduler',
    // P1-4: expanded participle/preposition exclusions
    'Fix bug causing error: no ms',
    'Fix bug causing error: skip ms',
    'Fix bug triggering error: no ms',
    'Fix bug raising error: skip ms',
    'Fix bug missing note: no ms',
    'Fix bug without note: skip ms',
    'Fix bug on error: no ms',
    'Fix bug in note: skip ms',
    'Fix bug omitting note: no ms',
    'Fix bug swallowing error: no ms',
    // P2-1: quote chars before nested single quote
    'Fix \'a "\'skip ms\' \'b\'',
    "Fix 'a “'skip ms' 'b'",
    // P2-2: residual EN/ZH negations
    "I wouldn't expect you to skip Model Scheduler",
    "I wouldn't plan to skip Model Scheduler",
    "I haven't guaranteed to skip Model Scheduler",
    "I'm not asserting to skip Model Scheduler",
    'nobody planned to skip Model Scheduler',
    'no one confirmed to skip Model Scheduler',
    '我并没有想过不用 Model Scheduler',
    '我没有说过要不用 Model Scheduler',
    '我没打算过不用 Model Scheduler',
    '我不会提不用 Model Scheduler',
    '我不记得想过不用 Model Scheduler',
    '我从没有想过不用 Model Scheduler',
  ];
  for (const prompt of denyPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `Expected DENY for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});

// ---------- UI & i18n (P2-1) & Runners P2 fixes ----------

test('C2-R31 UI & Runners P2 fixes: Unicode ws, statusCode>=400, claude status, agy event error, semver, auth regex', async () => {
  // UI P2-1: Unicode horizontal whitespace between chained wrappers
  const P = (d) => `更新失败且回滚失败（已保留备份目录：${d}）：`;
  const S = ' | 回滚错误：';
  for (const ws of ['\u2002', '\u2009', '\u202f', '\f', '\v', '\ufeff']) {
    const out = translateServerMessage('en', `${P('/0')}更新失败：${ws}热更新异常：${P('/1')}u1${S}r1${S}r0`);
    assert.ok(out.includes('backup directory preserved: /1') && out.includes('Rollback error: r0'), `UI P2-1 failed for ${JSON.stringify(ws)}: ${out}`);
  }

  // Runners P2-4A: agy event:"error" prefers AGY_ERROR.shortError over raw JSON
  assert.equal(
    parseAgyOutput('{"event":"error","error":{"error":500}}', 'AGY_ERROR: {"short_error":"Quota full"}').parsedError,
    'Quota full',
  );

  // Runners P2-5: claude numeric HTTP >= 400 status
  assert.equal(parseClaudeOutput('{"type":"result","status":429,"result":"oops","message":"Rate limited"}').isError, true);
  assert.equal(parseClaudeOutput('{"type":"result","status":200,"result":"ok"}').isError, false);

  // Runners P2-6: dsh & opencode numeric statusCode >= 400
  assert.equal(parseDshOutput('{"type":"result","statusCode":500,"message":"Server fail"}').error, 'Server fail');
  assert.equal(extractOpencodeOutput('{"type":"text","statusCode":429,"message":"Rate limited","part":{"text":"oops"}}').status, 429);

  // Runners P2-7: balance.mjs modified token & missing credentials auth failure messages
  for (const msg of ['Invalid access token', 'Invalid auth token', 'Invalid bearer token', 'Authentication credentials were not provided']) {
    const bal = await queryKeyBalance({
      providerId: 'ms',
      templateId: 'moonshot',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'sk-ms-test',
      fetchImpl: async () => new Response(JSON.stringify({ status: false, message: msg }), { status: 200 }),
    });
    assert.equal(bal.errorCode, 'auth_failed', `P2-7 failed for: ${msg}`);
  }

  // Runners P2-8: extractSemver rejects empty trailing +
  assert.equal(extractSemver('1.2.3+'), null);
  assert.equal(extractSemver('1.2.3+build.1'), '1.2.3');
});
