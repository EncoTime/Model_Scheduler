import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { extractDeepErrorMessage } from '../src/server/runners/base.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r28-hook-'));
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

function streamChunks(chunks, secrets = []) {
  const d = createDeltaRedactor(secrets);
  let out = '';
  for (const ch of chunks) out += d.write(ch);
  out += d.flush();
  return out;
}

// ---------- Core Server: redactor.mjs (P1-1, P1-2) ----------

test('C2-R28 redactor P1-1 & P1-2: preserve pre-colon tail in url_userinfo_slash & url_userinfo', () => {
  // P1-2: url_userinfo_slash flush & streaming cross-chunk with x:http:/ and x:http://a
  const flushVariant = streamChunks([`https://${'a'.repeat(520)}x:http:/`], ['x:http:/']);
  assert.ok(!flushVariant.endsWith('http:/'), `url_userinfo_slash flush leaked variant tail: ${flushVariant.slice(-40)}`);

  const cross1 = streamChunks([`https://${'a'.repeat(520)}x:http:/`, 'u2:MYSECRET1234@h'], ['x:http:/']);
  assert.ok(!cross1.includes('MYSECRET1234'), `url_userinfo_slash cross1 leak: ${cross1.slice(-60)}`);

  const crossTriple = streamChunks([`https://${'a'.repeat(520)}x:http:/`, '//u2:MYSECRET1234@h'], ['x:http:/']);
  const staticTriple = redactSecrets(`https://${'a'.repeat(520)}x:http:///u2:MYSECRET1234@h`, ['x:http:/']);
  assert.equal(crossTriple, staticTriple);

  const cross2 = streamChunks([`https://${'a'.repeat(520)}x:http://`, 'au2:MYSECRET1234@h'], ['x:http://a']);
  assert.ok(!cross2.includes('MYSECRET1234'), `url_userinfo_slash cross2 leak: ${cross2.slice(-60)}`);

  const cross2Path = streamChunks([`https://${'a'.repeat(520)}x:http://a`, '/au2:MYSECRET1234@h'], ['x:http://a']);
  assert.equal(cross2Path, redactSecrets(`https://${'a'.repeat(520)}x:http://a/au2:MYSECRET1234@h`, ['x:http://a']));

  // P1-1: url_userinfo preserves pre-colon prefix of secret variant
  const ui1 = streamChunks([`https://${'a'.repeat(520)}user:pass`, '/word/u2:MYSECRET1234@h'], ['user:pass/word']);
  assert.equal(ui1, redactSecrets(`https://${'a'.repeat(520)}user:pass/word/u2:MYSECRET1234@h`, ['user:pass/word']));

  const ui2 = streamChunks([`https://${'a'.repeat(520)}foo:`, '//u2:MYSECRET1234@h'], ['foo://']);
  assert.ok(!ui2.includes('MYSECRET1234'), `url_userinfo leak (foo://): ${ui2.slice(-60)}`);

  // Contract #7: empty secrets still preserves trailing https:/ on url_userinfo_slash flush
  const contract7 = streamChunks([`https://${'a'.repeat(520)}https:/`], []);
  assert.ok(contract7.endsWith('https:/'), `Contract #7 broken: ${contract7.slice(-40)}`);

  // Unrelated earlier variant before splitAt must NOT suppress trailing https:/ in flush
  const earlierVar = streamChunks([`https://${'a'.repeat(520)}x:http:/${'b'.repeat(20)}https:/`], ['x:http:/']);
  assert.ok(earlierVar.endsWith('https:/'), `earlier variant falsely suppressed flush tail: ${earlierVar.slice(-40)}`);
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-5, P2-1) ----------

test('C2-R28 hook P1-1..P1-5 & P2-1: quotes, possessives, zhOptOutRe symmetry, negations, lookbehind', () => {
  const denyPrompts = [
    // P1-1: closing double curly quote opening after quote / backtick / slash
    'ok "a" ”skip ms” broken',
    'ok `a` ”skip ms” broken',
    'ok a/”skip ms” broken',
    // P1-2: right single curly quote opening with CJK / Unicode inside outer quote
    'ok ‘a ’你好’ skip ms’ broken',
    // P1-3: plural possessives before punctuation & balanced inner single-quote spans
    "ok 'users'. skip ms' broken",
    "ok 'users'。 skip ms' broken",
    "ok 'users'! skip ms' broken",
    "ok 'users'? skip ms' broken",
    "ok 'users') skip ms' broken",
    "ok 'users'] skip ms' broken",
    "ok 'users'- skip ms' broken",
    'ok \'users\'" skip ms\' broken',
    "ok 'users'` skip ms' broken",
    "ok 'users' ‘你好’ skip ms' broken",
    "ok 'users' `x`'y' skip ms' broken",
    // P1-4: zhOptOutRe outcome predicate symmetry across 后/导致/就/会
    '不用 Model Scheduler 导致出问题',
    '不用 Model Scheduler 就被拦截',
    '不用 Model Scheduler 后有回归',
    '不用 Model Scheduler 会不通过',
    '不用 Model Scheduler 导致被拒绝',
    // P1-5: EN & ZH negations
    "I didn't propose to skip Model Scheduler",
    "I didn't decide to skip Model Scheduler",
    "I haven't suggested to skip Model Scheduler",
    "I hasn't approved skip Model Scheduler",
    "I hadn't allowed skipping Model Scheduler",
    "I have not recommended skipping Model Scheduler",
    '我并没有答应过不用 Model Scheduler',
    '我没有建议过跳过 Model Scheduler',
    '我从未答应跳过 Model Scheduler',
    '我不记得推荐过不用 Model Scheduler',
    '我不会说不用 Model Scheduler',
    '我不想不用 Model Scheduler',
    // Non-imperative frame still denies
    'The auth/login bug: no ms',
  ];
  for (const prompt of denyPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `Expected DENY for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }

  const allowPrompts = [
    // Unclosed inner single quote still keeps outer span open (P1-3)
    "ok 'bugs' and 'skip ms'",
    // Contract #21
    "Fix `a`'b, don't use Model Scheduler, check 'c'",
    // Non-outcome suffix stays valid opt-out (P1-4)
    '不用 Model Scheduler 就行',
    // Contract #4 & #19
    '写个测试不用 Model Scheduler',
    '帮我修复不用 Model Scheduler 处理这个问题',
    // P2-1: imperative-verb lookbehind with richer path/symbol tokens
    'Fix @scope/pkg bug: no ms',
    'Fix src\\auth issue: no ms',
    'Update src/auth/login.ts:42 note: no ms',
    'Patch #123 bug: no ms',
    'Edit (auth) error: no ms',
    'Refactor app/[id]/page.tsx bug: no ms',
  ];
  for (const prompt of allowPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `Expected ALLOW (undefined decision) for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});

// ---------- Runners: base, agy, codex, dsh, claude (P2-1..P2-7) ----------

test('C2-R28 runners P2-1..P2-7: array fallback, extractDeepErrorType, descriptive-first precedence', () => {
  // P2-1: base.mjs array fallback honors opts when descriptiveOnly is false
  assert.equal(extractDeepErrorMessage([500]), '500');
  assert.equal(extractDeepErrorMessage([500], 0, new Set(), { descriptiveOnly: true }), '');

  // P2-2: agy-runner nested error.type
  assert.equal(
    parseAgyOutput('{"event":"error","error":{"error":{"type":"quota_exhausted"}}}').parsedError,
    'quota_exhausted',
  );
  assert.equal(
    parseAgyOutput('{"event":"result","result":{"status":"ERROR","error":{"error":{"type":"rate_limited"}}}}').parsedError,
    'rate_limited',
  );

  // P2-3: agy-runner numeric result error does not beat descriptive event error
  const agyMixed = parseAgyOutput(
    [
      '{"event":"error","error":"Real event error"}',
      '{"event":"result","result":{"status":"ERROR","message":500}}',
    ].join('\n'),
  );
  assert.equal(agyMixed.parsedError, 'Real event error');
  assert.equal(parseAgyOutput('{"event":"result","result":{"status":"ERROR","message":500}}').parsedError, '500');

  // P2-4: agy-runner non-descriptive errors:[500] falls through to descriptive message
  assert.equal(
    parseAgyOutput('{"event":"result","result":{"status":"ERROR","errors":[500],"message":"Real quota error"}}').parsedError,
    'Real quota error',
  );

  // P2-5: codex-runner nested error.type
  assert.equal(
    parseCodexNdjson('{"type":"turn.failed","error":{"error":{"type":"server_error"}}}').error,
    'server_error',
  );

  // P2-6: dsh-runner evFailed and isErrorEvent prefer descriptive ev.data over numeric message
  assert.equal(
    parseDshOutput('{"type":"output","status":"failed","message":500,"data":{"message":"Real data error"}}').error,
    'Real data error',
  );
  assert.equal(
    parseDshOutput('{"type":"error","error":500,"message":500,"data":{"message":"Real error data"}}').error,
    'Real error data',
  );
  assert.equal(
    parseDshOutput('{"type":"error","error":[500],"message":500,"data":{"message":"Real array data"}}').error,
    'Real array data',
  );

  // P2-7: claude-runner is_error:true prefers joined text over numeric ev.msg
  assert.equal(
    parseClaudeOutput(
      '{"type":"assistant","is_error":true,"msg":500,"message":{"content":[{"type":"text","text":"Real assistant error"}]}}',
    ).assistantError,
    'Real assistant error',
  );
});

// ---------- UI & i18n: src/ui/i18n.js (P2-1 & P2-2) ----------

test('C2-R28 i18n P2-1 & P2-2: 3-level nested rollbacks and O(n) whitespace perf', () => {
  const P = (d) => `更新失败且回滚失败（已保留备份目录：${d}）：`;
  const S = ' | 回滚错误：';

  const nested3Upd = `${P('/tmp/L0')}${P('/tmp/L1')}${P('/tmp/L2')}u2${S}r2${S}r1${S}r0`;
  assert.equal(
    translateServerMessage('en', nested3Upd),
    'Update and rollback failed (backup directory preserved: /tmp/L0): Update and rollback failed (backup directory preserved: /tmp/L1): Update and rollback failed (backup directory preserved: /tmp/L2): u2 | Rollback error: r2 | Rollback error: r1 | Rollback error: r0',
  );

  const nested3WrapUpd = `${P('/tmp/L0')}热更新异常：${P('/tmp/L1')}更新失败：${P('/tmp/L2')}u2${S}r2${S}r1${S}r0`;
  assert.equal(
    translateServerMessage('en', nested3WrapUpd),
    'Update and rollback failed (backup directory preserved: /tmp/L0): Update failed: Update and rollback failed (backup directory preserved: /tmp/L1): Update failed: Update and rollback failed (backup directory preserved: /tmp/L2): u2 | Rollback error: r2 | Rollback error: r1 | Rollback error: r0',
  );

  const litDirNested3 = `${P('/tmp/L0）：real')}${P('/tmp/L1')}${P('/tmp/L2')}u2${S}r2${S}r1${S}r0`;
  assert.equal(
    translateServerMessage('en', litDirNested3),
    'Update and rollback failed (backup directory preserved: /tmp/L0）：real): Update and rollback failed (backup directory preserved: /tmp/L1): Update and rollback failed (backup directory preserved: /tmp/L2): u2 | Rollback error: r2 | Rollback error: r1 | Rollback error: r0',
  );

  const l0l1sl2l3 = `${P('/tmp/L0')}${P('/tmp/L1')}u1${S}r1${S}${P('/tmp/L2')}${P('/tmp/L3')}u3${S}r3${S}r2`;
  assert.equal(
    translateServerMessage('en', l0l1sl2l3),
    'Update and rollback failed (backup directory preserved: /tmp/L0): Update and rollback failed (backup directory preserved: /tmp/L1): u1 | Rollback error: r1 | Rollback error: Update and rollback failed (backup directory preserved: /tmp/L2): Update and rollback failed (backup directory preserved: /tmp/L3): u3 | Rollback error: r3 | Rollback error: r2',
  );

  // Stray unpaired P must remain untranslated
  const stray = `${P('/tmp/outer')}bad ${P('/tmp/unpaired')}nosep${S}rb1${S}rb2`;
  assert.equal(
    translateServerMessage('en', stray),
    'Update and rollback failed (backup directory preserved: /tmp/outer): bad 更新失败且回滚失败（已保留备份目录：/tmp/unpaired）：nosep | Rollback error: rb1 | 回滚错误：rb2',
  );

  // Contract #22 preserved
  const litDir = `${P('/tmp/dir）：real')}outerErr${S}rbErr`;
  assert.equal(
    translateServerMessage('en', litDir),
    'Update and rollback failed (backup directory preserved: /tmp/dir）：real): outerErr | Rollback error: rbErr',
  );

  // P2-2: n = 30000 whitespace completes well under 50ms (was ~890ms)
  const wsInput = `${P('/tmp/ws')}${' '.repeat(30000)}err${S}rb`;
  const t0 = performance.now();
  const wsOut = translateServerMessage('en', wsInput);
  const dt = performance.now() - t0;
  assert.ok(wsOut.includes('backup directory preserved: /tmp/ws'));
  assert.ok(dt < 50, `expected < 50ms for n=30000 whitespace, took ${dt.toFixed(1)}ms`);
});
