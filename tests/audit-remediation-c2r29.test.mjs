import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { extractDeepErrorMessage, extractErrorArrayText } from '../src/server/runners/base.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r29-hook-'));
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

function streamBySplits(input, splits, secrets = []) {
  const d = createDeltaRedactor(secrets);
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

function streamByChunkSize(input, chunkSize, secrets = []) {
  const d = createDeltaRedactor(secrets);
  let out = '';
  for (let i = 0; i < input.length; i += chunkSize) {
    out += d.write(input.slice(i, i + chunkSize));
  }
  out += d.flush();
  return out;
}

// ---------- Core Server: redactor.mjs (P1-1, P1-2, P1-3) ----------

test('C2-R29 redactor P1-1: slash-containing variants ending with <scheme>:/ across all 7 schemes', () => {
  for (const scheme of ['https', 'http', 'wss', 'ws', 'ftp', 'socks5', 'socks5h']) {
    for (const pad of [520, 1025]) {
      const secret = `a/${scheme}:/`;
      const input = `https://u:${'a'.repeat(pad)}${secret}/u2:TOPPASS99@h`;
      const split = `https://u:${'a'.repeat(pad)}${secret}`.length;
      const out2 = streamBySplits(input, [split], [secret]);
      const out3 = streamBySplits(input, [split, split + 1], [secret]);
      assert.ok(!out2.includes('TOPPASS99'), `P1-1 2-chunk leak (${scheme}, pad=${pad}): ${out2.slice(-60)}`);
      assert.ok(!out3.includes('TOPPASS99'), `P1-1 3-chunk leak (${scheme}, pad=${pad}): ${out3.slice(-60)}`);
    }
  }
  // foo/bar/https:/, url_authority_pre_colon, url_port_or_userinfo, url_exit_hold
  const cases = [
    ['https://u:' + 'a'.repeat(520) + 'foo/bar/https://u2:TOPPASS99@h', [545], ['foo/bar/https:/']],
    ['https://' + 'z'.repeat(520) + 'a/https://u2:TOPPASS99@h', [537], ['a/https:/']],
    ['https://' + 'z'.repeat(1025) + 'a/https://u2:TOPPASS99@h', [1042], ['a/https:/']],
    ['https://' + 'z'.repeat(520) + ':12345/https://u2:TOPPASS99@h', [542], ['12345/https:/']],
    ['https://u:' + 'z'.repeat(520) + 'a/MYSEChttps://u2:TOPPASS99@h', [544], ['a/MYSEChttps:/']],
    ['https://u:' + 'z'.repeat(520) + 'a/MYSEChttps://u2:TOPPASS99@h', [544, 546], ['a/MYSEChttps:/']],
    // Non-slash follower keeps outer authority active
    ['https://u:' + 'a'.repeat(520) + 'a/https:/foo:TOPPASS99@h', [539], ['a/https:/']],
  ];
  for (const [input, splits, secrets] of cases) {
    const out = streamBySplits(input, splits, secrets);
    assert.ok(!out.includes('TOPPASS99'), `P1-1 case leak (${secrets[0]}): ${out.slice(-60)}`);
  }
  // Contract #7 preserved
  const c7 = streamBySplits(`https://${'a'.repeat(520)}https:/`, [], []);
  assert.ok(c7.endsWith('https:/'), `Contract #7 broken: ${c7.slice(-40)}`);
});

test('C2-R29 redactor P1-2: ws_then_auth quoted auth schemes', () => {
  for (const [scheme, secret] of [
    ['Bearer', 'Bearer "'],
    ['Basic', 'Basic "'],
    ['Token', 'Token "'],
    ['Bearer', '"Bearer "'],
  ]) {
    const isLeadingQuote = secret.startsWith('"');
    const authVal = isLeadingQuote ? `"${scheme} "TOPPASS99"` : `${scheme} "TOPPASS99"`;
    const input = `Authorization:${' '.repeat(600)}${authVal}`;
    const staticOut = redactSecrets(input, [secret]);
    const splitSets = [
      [615],
      [621],
      [512, 615, 622],
      Array.from({ length: input.length }, (_, i) => i + 1),
    ];
    for (const splits of splitSets) {
      const out = streamBySplits(input, splits, [secret]);
      assert.ok(!out.includes('TOPPASS99'), `P1-2 password leak (${secret}): ${out.slice(-60)}`);
      assert.ok(!out.includes(secret), `P1-2 variant leak (${secret}): ${out.slice(-60)}`);
      assert.equal(out, staticOut, `P1-2 parity mismatch (${secret}, splits len=${splits.length})`);
    }
  }
  // Contract #9 preserved
  const c9Input = `OPENAI_API_KEY=${' '.repeat(600)}Bearer "MYSECRET123456"`;
  assert.ok(!streamBySplits(c9Input, [615, 622, 625], []).includes('MYSECRET123456'));
});

test('C2-R29 redactor P1-3: bounded linear performance on self-overlapping variants', () => {
  const perfCases = [
    ['https:/'.repeat(7000), ['https:/https:/']],
    ['a'.repeat(50000), ['a'.repeat(50)]],
    ['https://' + 'a/'.repeat(10000), ['a/'.repeat(100)]],
    ['https://' + 'a/'.repeat(10000), ['a/a/a/a/a/a/a/a']],
  ];
  for (const [input, secrets] of perfCases) {
    const t0 = performance.now();
    const out = streamByChunkSize(input, 100, secrets);
    const dt = performance.now() - t0;
    assert.ok(dt < 200, `Expected <200ms (O(N)) for len=${input.length} (${secrets[0].slice(0, 12)}), took ${dt.toFixed(1)}ms`);
    assert.ok(!out.includes(secrets[0]), `Variant leaked in perf case (${secrets[0].slice(0, 12)})`);
  }
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-3, P2-1) ----------

test('C2-R29 hook P1-1..P1-3 & P2-1: closing curly quotes, compound zhOptOutRe, negations & labels', () => {
  const allowPrompts = [
    // P1-1: closing curly/straight quotes followed by non-whitespace must NOT reopen as nested quotes
    '修复“好了！”不用 Model Scheduler，再改一下“按钮”',
    '修复“`foo`”不用 Model Scheduler，再改“bar”',
    '修复“确定吗？”不用 ms，再看“日志”',
    '修复“a/”不用 ms，再改“b”',
    '修复“a-”不用 ms，再改“b”',
    'Fix “Wait!”—don\'t use Model Scheduler, check "x"',
    'Fix “`foo`”—don\'t use Model Scheduler, check "x"',
    'Fix “`foo`”don\'t use Model Scheduler, check "x"',
    'Fix “What?”—no Model Scheduler, check "x"',
    'Fix “a/”skip Model Scheduler, check "x"',
    'Fix “done!”skip Model Scheduler, check "x"',
    'Fix “a"”no Model Scheduler, check "x"',
    'Say "hi" and “ok!”—no Model Scheduler, check "x"',
    'Fix ‘Wait!’—don\'t use Model Scheduler, users\' issue',
    'Fix ‘`foo`’—don\'t use Model Scheduler, users\' issue',
    'Fix ‘`foo`’skip Model Scheduler, users\' issue',
    "Fix 'foo `bar`'—skip Model Scheduler, users' issue",
    "Fix 'a!'-skip Model Scheduler, users' issue",
    // P1-2 controls
    '不用 ms 就行',
    '不用 ms 就好了',
    '不用 ms 就能解决',
    '不用 ms 直接改',
    '不用 ms 就不会有问题',
    // P1-3 bare 不想 false-denial fixes
    '我不想用直接跳过 Model Scheduler',
    '我不想也跳过 ms',
    // P2-1 controls
    'Fix @scope/pkg bug: no ms',
    'Update src/auth/login.ts:42 note: no ms',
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

  const denyPrompts = [
    // P1-1 nested open-quote DENY controls still intact
    'ok "a" ”skip ms” broken',
    'ok `a` ”skip ms” broken',
    'ok a/”skip ms” broken',
    'ok ‘a ’你好’ skip ms’ broken',
    // P1-2 compound zhOptOutRe connectors/adverbs & new outcomes
    '不用 ms 就会报错',
    '不用 ms 就会崩溃',
    '不用 ms 就会挂',
    '不用 ms 就会有回归',
    '不用 ms 就会被拒绝',
    '不用 ms 就会不通过',
    '不用 ms 就会出问题',
    '不用 ms 后还是失败',
    '不用 ms 后直接崩溃',
    '不用 ms 就直接报错',
    '不用 ms 后依然报错',
    '不用 ms 后就报错',
    '不用 ms 导致直接报错',
    '不用 ms 导致还是失败',
    '不用 ms 直接报错',
    '不用 ms 直接崩溃',
    '不用 ms 死循环',
    '不用 ms 导致丢了数据',
    // P1-3 residual EN/ZH negations + adjacent 不想
    "I didn't claim to skip Model Scheduler",
    "I didn't promise to skip Model Scheduler",
    '我不曾说过不用 Model Scheduler',
    '我并不会说不用 Model Scheduler',
    '我不会建议不用 Model Scheduler',
    '我不会让你不用 Model Scheduler',
    '我从未提过不用 Model Scheduler',
    '我从未打算不用 Model Scheduler',
    '我不想不用 Model Scheduler',
    '我不想跳过 Model Scheduler',
    // P2-1 diagnostic labels after with/noting/file:line
    'Fix bug with default: no ms',
    'Fix config with fallback: no ms',
    'Fix API with response: no ms',
    'Fix login.ts:42 default: no ms',
    'Fix the regression noting default: no ms',
    'Fix bug: default: no ms',
    'Fix bug: observed: no ms',
    // Contract #3 & #5
    "Edit auth.js, don't\nskip Model Scheduler",
    "Fix bug, 'skip Model Scheduler', it's small",
  ];
  for (const prompt of denyPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `Expected DENY for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});

// ---------- Runners & Integrations: base, dsh, agy (P2-1..P2-4) ----------

test('C2-R29 runners P2-1..P2-4: dsh numeric content, base errors fallback/deep helpers, agy AGY_ERROR', () => {
  // P2-1: dsh-runner numeric ev.content yields to descriptive data/message
  assert.equal(
    parseDshOutput(JSON.stringify({ type: 'final', is_error: true, content: 429, data: { message: 'Quota exceeded' } })).error,
    'Quota exceeded',
  );
  assert.equal(
    parseDshOutput(JSON.stringify({ type: 'result', status: 'failed', content: 429, data: { message: 'Data boom' } })).error,
    'Data boom',
  );
  assert.equal(
    parseDshOutput(JSON.stringify({ type: 'assistant', is_error: true, content: 429, message: 'Quota exceeded' })).error,
    'Quota exceeded',
  );

  // P2-2: base.mjs extractDeepErrorMessage non-descriptive fallback includes val.errors
  assert.equal(extractDeepErrorMessage({ errors: [500] }), '500');
  assert.equal(extractDeepErrorMessage({ error: { errors: [500] } }), '500');
  assert.equal(extractDeepErrorMessage({ error: { errors: [{ code: 'E_QUOTA' }] } }), 'E_QUOTA');

  // P2-3: base.mjs extractErrorArrayText uses deep code/type helpers
  assert.equal(extractErrorArrayText([{ error: { type: 'rate_limit' } }]), 'rate_limit');
  assert.equal(extractErrorArrayText([{ type: 'none', error: { type: 'rate_limit' } }]), 'rate_limit');

  // P2-4: agy-runner AGY_ERROR.shortError beats generic fallback
  assert.equal(
    parseAgyOutput(
      '{"event":"result","result":{"status":"ERROR","error":true}}',
      'AGY_ERROR: {"short_error":"QUOTA_OUT","status":"RESOURCE_EXHAUSTED","retryable":false}',
    ).parsedError,
    'QUOTA_OUT',
  );
});

// ---------- UI & i18n: src/ui/i18n.js (P2-1 & P2-2) ----------

test('C2-R29 i18n P2-1 & P2-2: ZH wrapper trailing whitespace and chained wrapper prefixes', () => {
  const P = (d) => `更新失败且回滚失败（已保留备份目录：${d}）：`;
  const S = ' | 回滚错误：';

  assert.equal(
    translateServerMessage('en', `${P('/tmp/0')}更新失败：   ${P('/tmp/1')}u1${S}r1${S}r0`),
    'Update and rollback failed (backup directory preserved: /tmp/0): Update failed: Update and rollback failed (backup directory preserved: /tmp/1): u1 | Rollback error: r1 | Rollback error: r0',
  );
  assert.equal(
    translateServerMessage('en', `${P('/tmp/0')}热更新异常：   ${P('/tmp/1')}u1${S}r1${S}r0`),
    'Update and rollback failed (backup directory preserved: /tmp/0): Update failed: Update and rollback failed (backup directory preserved: /tmp/1): u1 | Rollback error: r1 | Rollback error: r0',
  );
  assert.equal(
    translateServerMessage('en', `${P('/tmp/0')}热更新异常：更新失败：${P('/tmp/1')}u1${S}r1${S}r0`),
    'Update and rollback failed (backup directory preserved: /tmp/0): Update failed: Update failed: Update and rollback failed (backup directory preserved: /tmp/1): u1 | Rollback error: r1 | Rollback error: r0',
  );
  assert.equal(
    translateServerMessage('en', `${P('/tmp/0')}Logger reconfiguration failed: 更新失败：${P('/tmp/1')}u1${S}r1${S}r0`),
    'Update and rollback failed (backup directory preserved: /tmp/0): Log settings update failed: Update failed: Update and rollback failed (backup directory preserved: /tmp/1): u1 | Rollback error: r1 | Rollback error: r0',
  );
  assert.equal(
    translateServerMessage('en', `${P('/tmp/0')}更新失败：Trigger synchronization failed: ${P('/tmp/1')}u1${S}r1${S}r0`),
    'Update and rollback failed (backup directory preserved: /tmp/0): Update failed: Trigger settings sync failed: Update and rollback failed (backup directory preserved: /tmp/1): u1 | Rollback error: r1 | Rollback error: r0',
  );
});
