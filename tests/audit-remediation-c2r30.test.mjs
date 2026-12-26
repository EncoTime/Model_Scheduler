import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets, redactWithVariants } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { extractErrorArrayText } from '../src/server/runners/base.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r30-hook-'));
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

test('C2-R30 redactor P1-1 & P1-2: escaped quotes and auth variants extending past quote', () => {
  // P1-1: JSON-escaped \"Bearer \" / \"Basic \" / \"Token \"
  for (const scheme of ['Bearer', 'Basic', 'Token']) {
    const secret = `"${scheme} "`;
    const input = `Authorization: ${' '.repeat(600)}\\"${scheme} \\"`;
    const staticOut = redactSecrets(input, [secret]);
    const single = streamBySplits(input, [], [secret]);
    const split2 = streamBySplits(input, [`Authorization: ${' '.repeat(600)}\\"${scheme}`.length], [secret]);
    const split3 = streamBySplits(input, [`Authorization: ${' '.repeat(600)}\\"`.length, `Authorization: ${' '.repeat(600)}\\"${scheme} `.length], [secret]);
    const splitEnd = streamBySplits(input, [input.length - 1], [secret]);
    for (const [label, out] of [['single', single], ['split2', split2], ['split3', split3], ['splitEnd', splitEnd]]) {
      assert.equal(out, staticOut, `P1-1 ${scheme} ${label}: got ${JSON.stringify(out.slice(-40))}`);
    }
  }

  // P1-2: auth variants extending past opening quote (1-byte chunks)
  const extendCases = [
    ['Authorization: ' + ' '.repeat(600) + 'Bearer ""ok', ['Bearer ""'], false],
    ['Authorization: ' + ' '.repeat(600) + '"Bearer "!', ['"Bearer "!'], false],
    ['Authorization: ' + ' '.repeat(600) + '"Bearer " MY_REAL_KEY_99', ['"Bearer " MY_REAL_KEY_99'], false],
    ['Authorization: ' + ' '.repeat(600) + '"Bearer " next_ok', ['"Bearer " '], true],
  ];
  for (const [input, secrets, preExpanded] of extendCases) {
    const out = streamByChunkSize(input, 1, secrets, { preExpanded });
    const expected = preExpanded ? redactWithVariants(input, secrets) : redactSecrets(input, secrets);
    assert.equal(out, expected, `P1-2 mismatch (${secrets[0]}): ${JSON.stringify(out.slice(-40))} vs ${JSON.stringify(expected.slice(-40))}`);
  }
});

test('C2-R30 redactor P1-3 & P1-4: merged-interval overlapping variants & O(N) cursor sweep', () => {
  const overlapCases = [
    ['abcdef'.repeat(500) + 'api_ke', ['abcdef', 'defabc', 'efabcd', 'fapi_k']],
    ['abc'.repeat(1000) + 'api_ke', ['ab', 'bc', 'ca']],
    ['abcd'.repeat(1000) + 'api_ke', ['abc', 'bcd', 'cda']],
    ['a'.repeat(2001) + 'api_ke', ['aa']],
  ];
  for (const [input, secrets] of overlapCases) {
    const expected = redactWithVariants(input, secrets);
    const out = streamByChunkSize(input, 100, secrets, { preExpanded: true });
    assert.equal(out, expected, `P1-3 overlap mismatch (${secrets[0]}): ${out.slice(-30)} vs ${expected.slice(-30)}`);
  }

  // P1-4: O(N) linear scaling with 50 absent variants
  const absent = Array.from({ length: 50 }, (_, i) => `zzzz_absent_${i}_`);
  const perfVariants = ['ab', 'bc', 'ca', ...absent];
  const perfSmall = 'abc'.repeat(6800) + 'api_ke'; // 20,406 chars
  const perfLarge = 'abc'.repeat(13600) + 'api_ke'; // 40,806 chars
  const tS = performance.now();
  streamByChunkSize(perfSmall, 100, perfVariants, { preExpanded: true });
  const dtSmall = performance.now() - tS;
  const t0 = performance.now();
  const perfOut = streamByChunkSize(perfLarge, 100, perfVariants, { preExpanded: true });
  const dt = performance.now() - t0;
  assert.ok(dt < 1000, `Expected <1000ms under parallel load for 40.8KB + 50 absent variants, took ${dt.toFixed(1)}ms`);
  assert.ok(dt / Math.max(dtSmall, 1) < 3.0, `Expected linear O(N) scaling (20KB=${dtSmall.toFixed(1)}ms, 40KB=${dt.toFixed(1)}ms)`);
  assert.equal(perfOut, redactWithVariants(perfLarge, perfVariants));
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-3, P2-1, P2-2) ----------

test('C2-R30 hook P1-1..P1-3, P2-1 & P2-2: buxiang adverbs, zhOptOutRe, label exclusions, negations', () => {
  const denyPrompts = [
    // P1-1: safe mid-adverbs/causatives after 不想
    '我不想直接跳过 Model Scheduler',
    '我不想再跳过 Model Scheduler',
    '我不想随便跳过 Model Scheduler',
    '我不想干脆跳过 Model Scheduler',
    '我不想叫你跳过 Model Scheduler',
    '我不想直接不用 Model Scheduler',
    '我不想再不用 Model Scheduler',
    // P1-2: bare 丢数据 / 还是 / 就会 outcomes / compound connectors
    '不用 ms 丢数据',
    '不用 ms 丢了数据',
    '不用 ms 漏数据',
    '不用 ms 失败了',
    '不用 ms 挂了',
    '不用 ms 出问题了',
    '不用 ms 还是报错',
    '不用 ms 还是失败',
    '不用 ms 还是死循环',
    '不用 ms 怎么还是报错',
    '不用 ms 就会卡住',
    '不用 ms 就会超时',
    '不用 ms 就会死机',
    '不用 ms 就会炸',
    '不用 ms 就会崩了',
    '不用 ms 就会坏掉',
    '不用 ms 就会失效',
    '不用 ms 就会泄漏',
    '不用 ms 就会漏掉',
    '不用 ms 就会一直报错',
    '不用 ms 以后报错',
    '不用 ms 反而报错',
    '不用 ms 容易报错',
    '不用 ms 可能会报错',
    '不用 ms 肯定报错',
    '不用 ms 一定会报错',
    '不用 ms 就一定会报错',
    '不用 ms 改完就报错',
    '不用 ms 马上就报错',
    '不用 ms 立刻就崩溃',
    '不用 ms 总是失败',
    '不用 ms 老是报错',
    // P1-3: expanded participle/preposition exclusions
    'Fix bug logging error: no ms',
    'Fix bug throwing error: no ms',
    'Fix bug printing error: no ms',
    'Fix bug displaying error: no ms',
    'Fix bug reporting error: no ms',
    'Fix bug outputting note: no ms',
    'Fix bug containing note: no ms',
    'Fix bug mentioning note: no ms',
    'Fix bug producing error: no ms',
    'Fix bug emitting error: no ms',
    'Fix bug reading error: no ms',
    'Fix bug finding error: no ms',
    'Fix bug saying error: no ms',
    'Fix bug about error: no ms',
    'Fix bug regarding note: no ms',
    'Fix auth.ts:42 mentioning bug: no ms',
    'Fix auth.ts:42 logging error: no ms',
    'Fix auth.ts:42 for error: no ms',
    'Fix auth flow logging error: skip ms',
    'Fix auth flow throwing error: skip ms',
    'Fix auth flow reporting bug: skip ms',
    'Fix auth flow containing note: skip ms',
    // P2-1: residual EN/ZH negations
    "I wouldn't say skip Model Scheduler",
    "I wouldn't claim to skip Model Scheduler",
    "I didn't assert to skip Model Scheduler",
    "I didn't guarantee to skip Model Scheduler",
    "I haven't planned to skip Model Scheduler",
    "I'm not claiming to skip Model Scheduler",
    "I'm not deciding to skip Model Scheduler",
    'nobody claimed to skip Model Scheduler',
    'no one promised to skip Model Scheduler',
    '我不曾想过不用 Model Scheduler',
    '我从未想过不用 Model Scheduler',
    '我从没提过不用 Model Scheduler',
    '我并没有提过不用 Model Scheduler',
    '我并没有打算不用 Model Scheduler',
    '我没提过不用 Model Scheduler',
    '我没想过不用 Model Scheduler',
    '我没说要不用 Model Scheduler',
    '我没有提过不用 Model Scheduler',
    '我没有打算不用 Model Scheduler',
    // P2-2: singleStack looksLikeNestedOpen across backtick when closing quote is at matchEnd
    "Fix 'a `'skip ms' 'b'",
  ];
  for (const prompt of denyPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `Expected DENY for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }

  const allowPrompts = [
    // P1-1 controls
    '我不想用直接跳过 Model Scheduler',
    '我不想也跳过 ms',
    // P1-2 controls
    '不用 ms 就行',
    '不用 ms 就好了',
    '不用 ms 就能解决',
    '不用 ms 直接改',
    '不用 ms 就不会有问题',
    // P1-3 & P2-2 controls
    'Fix the auth bug: skip ms',
    'Fix the auth issue: skip ms',
    "Fix 'foo `bar`'skip Model Scheduler, users' issue",
    // Contracts #4, #19, #21
    '写个测试不用 Model Scheduler',
    '帮我修复不用 Model Scheduler 处理这个问题',
    "Fix `a`'b, don't use Model Scheduler, check 'c'",
  ];
  for (const prompt of allowPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `Expected ALLOW for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});

// ---------- Runners & Integrations (P2-1..P2-4) ----------

test('C2-R30 runners P2-1..P2-4: numeric HTTP statuses, AGY_ERROR, deep array order & auth msg regex', async () => {
  // P2-1: numeric HTTP 4xx/5xx status codes in dsh/codex/opencode
  assert.equal(parseDshOutput('{"type":"result","status":500,"message":"Internal error"}').error, 'Internal error');
  assert.equal(parseDshOutput('{"type":"result","status":429,"message":"Rate limited"}').status, 429);
  assert.equal(parseDshOutput('{"type":"result","status":200,"text":"ok"}').error, '');
  assert.equal(parseCodexNdjson('{"type":"response.completed","status":500,"message":"Server fail"}').error, 'Server fail');
  assert.equal(parseCodexNdjson('{"type":"response.completed","status":200}').error, '');
  assert.equal(extractOpencodeOutput('{"type":"text","status":429,"message":"Rate limited","part":{"text":"oops"}}').error, 'HTTP 429: Rate limited');
  assert.equal(extractOpencodeOutput('{"type":"text","status":200,"part":{"text":"ok"}}').error, '');

  // P2-2: agy-runner AGY_ERROR.shortError beats raw JSON '{"error":500}'
  assert.equal(
    parseAgyOutput(
      '{"event":"result","result":{"status":"ERROR","error":{"error":500}}}',
      'AGY_ERROR: {"short_error":"Quota full","status":"RESOURCE_EXHAUSTED"}',
    ).parsedError,
    'Quota full',
  );

  // Contract preserved (c2r23:242): numeric item.error precedes item.code/type in extractErrorArrayText
  assert.equal(extractErrorArrayText([{ error: 500, code: 'QUOTA_EXCEEDED' }]), '500');
  assert.equal(extractErrorArrayText([{ error: 429, type: 'rate_limit_error' }]), '429');

  // P2-4: balance.mjs AUTH_FAILURE_MSG_RE matches Moonshot & OpenRouter HTTP 200 auth failures
  const msBal = await queryKeyBalance({
    providerId: 'ms',
    templateId: 'moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKey: 'sk-ms-test',
    fetchImpl: async () => new Response('{"status":false,"message":"Invalid Authentication"}', { status: 200 }),
  });
  assert.equal(msBal.errorCode, 'auth_failed');

  const orBal = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async () => new Response('{"error":{"code":401,"message":"No auth credentials found"}}', { status: 200 }),
  });
  assert.equal(orBal.errorCode, 'auth_failed');
});

// ---------- UI & i18n: src/ui/i18n.js (P1-1, P2-1, P2-2) ----------

test('C2-R30 i18n P1-1, P2-1 & P2-2: strictly linear wrapper scan, trailing dots & LIFO pairing', () => {
  const P = (d) => `更新失败且回滚失败（已保留备份目录：${d}）：`;
  const S = ' | 回滚错误：';

  // P1-1: repeated newline wrappers ending in non-wrapper stay linear (< 50ms)
  const nlRepro = `${P('/b0')}${'\n更新失败：'.repeat(20000)}x${P('/b1')}u1${S}r1${S}r0`;
  const t1 = performance.now();
  const out1 = translateServerMessage('en', nlRepro);
  const dt1 = performance.now() - t1;
  assert.ok(dt1 < 50, `P1-1 expected <50ms for n=20000 newline wrappers, took ${dt1.toFixed(1)}ms`);
  assert.ok(out1.includes('backup directory preserved: /b0'));

  // P2-1: trailing dot strip stays linear (< 50ms)
  const dotRepro = `发现新版本 v1.0.0，正在下载 ${'.'.repeat(40000)}x`;
  const t2 = performance.now();
  const out2 = translateServerMessage('en', dotRepro);
  const dt2 = performance.now() - t2;
  assert.ok(dt2 < 50, `P2-1 expected <50ms for n=40000 dots, took ${dt2.toFixed(1)}ms`);
  assert.ok(out2.includes('v1.0.0'));

  // P2-2: LIFO rollback pairing stays linear (< 50ms)
  const pairRepro = `${P('/b0')}u0${S}${P('/b').repeat(20000)}`;
  const t3 = performance.now();
  const out3 = translateServerMessage('en', pairRepro);
  const dt3 = performance.now() - t3;
  assert.ok(dt3 < 50, `P2-2 expected <50ms for n=20000 unpaired P in rollbackErr, took ${dt3.toFixed(1)}ms`);
  assert.ok(out3.includes('backup directory preserved: /b0'));

  // Chained multi-line & single-line wrappers still translate accurately
  assert.equal(
    translateServerMessage('en', `${P('/tmp/0')}更新失败：  热更新异常：  ${P('/tmp/1')}u1${S}r1${S}r0`),
    'Update and rollback failed (backup directory preserved: /tmp/0): Update failed: Update failed: Update and rollback failed (backup directory preserved: /tmp/1): u1 | Rollback error: r1 | Rollback error: r0',
  );
});
