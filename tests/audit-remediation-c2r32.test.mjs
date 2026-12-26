import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { extractSemver } from '../src/server/cli-manager.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r32-hook-'));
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

function streamByChunkSize(input, chunkSize, secrets = []) {
  const d = createDeltaRedactor(secrets);
  let out = '';
  for (let i = 0; i < input.length; i += chunkSize) {
    out += d.write(input.slice(i, i + chunkSize));
  }
  out += d.flush();
  return out;
}

// ---------- Core Server: redactor.mjs (P1-1..P1-3, P2-2) ----------

test('C2-R32 redactor P1-1..P1-3 & P2-2: auth_tail_token parity across chunk sizes', () => {
  const cases = [
    [`Authorization:${' '.repeat(600)}"Bearer " MYSECRET123456`, ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}\\"Bearer \\" MYSECRET123456`, ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}"Bearer "${' '.repeat(100)}MYSECRET123456`, ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}"Basic " MYSECRET123456`, ['"Basic "']],
    [`Authorization:${' '.repeat(600)}"Token " MYSECRET123456`, ['"Token "']],
    [`api_key=${' '.repeat(600)}"Bearer " MYSECRET123456`, ['"Bearer "']],
    [`OPENAI_API_KEY=${' '.repeat(600)}"Bearer " MYSECRET123456`, ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}Bearer MYSECRET123456`, ['Bearer']],
    [`Authorization:${' '.repeat(600)}"Bearer " next_ok`, ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}"Bearer "ok`, ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}"Bearer "MYSECRET123456`, ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}"Bearer " next_ok`, ['Bearer']],
    [`Authorization:${' '.repeat(600)}"Bearer " api_key: MYSECRET123456`, ['"Bearer "']],
    [`Authorization:${' '.repeat(600)}Bearer next_ok`, ['Bearer']],
  ];
  for (const [input, secrets] of cases) {
    const exp = redactSecrets(input, secrets);
    for (const sz of [1, 2, 3, 5, 7, 15, 64, 512, 999999]) {
      const out = streamByChunkSize(input, sz, secrets);
      assert.ok(!out.includes('MYSECRET123456'), `P1-1 leak (${secrets[0]}, sz=${sz}): ${out.slice(-40)}`);
      assert.equal(out, exp, `Parity mismatch (${secrets[0]}, sz=${sz}): ${JSON.stringify(out.slice(-40))} vs ${JSON.stringify(exp.slice(-40))}`);
    }
  }
  // P2-2: escaped empty quote split across chunk boundary in ws_then_env
  const emptyEsc = `OPENAI_API_KEY=${' '.repeat(600)}\\"\\" next=ok`;
  for (const sz of [2, 3]) {
    assert.equal(streamByChunkSize(emptyEsc, sz, []), redactSecrets(emptyEsc, []));
  }
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-4, P2-1, P2-2) ----------

test('C2-R32 hook P1-1..P1-4, P2-1 & P2-2: contractions, 不想用, bare outcomes, exclusions, negations', () => {
  const allowPrompts = [
    // P1-1: valid opt-outs with contractions after backtick
    "Fix 'foo `bar`'i'm not using ms, users' issue",
    "Fix 'foo `bar`'we're not using ms, users' issue",
    "Fix 'foo `bar`'don't run lint, don't use ms, users' issue",
    // P1-2: 不想用 / 不想启用 / 不想调用 opt-outs
    '我不想用 ms，直接改',
    '我不想启用 ms，直接改',
    '我不想调用 ms，直接改',
    '我不想用 ms 直接改',
    '我不想用 Model Scheduler 直接改',
    // Controls
    '不用 ms 就行',
    '不用 ms 直接改',
    'Fix the auth bug: skip ms',
  ];
  for (const prompt of allowPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `Expected ALLOW for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }

  const denyPrompts = [
    // P1-1 regression fix
    "Fix 'a `'don't use ms' 'b'",
    // P1-2 bare outcomes & connectors
    '不用 ms 失败',
    '不用 ms 崩掉了',
    '不用 ms 有回归',
    '不用 ms 死锁',
    '不用 ms 闪退',
    '不用 ms 怎么还报错',
    '不用 ms 为何又报错',
    '不用 ms 却报错了',
    '不用 ms 马上崩了',
    '不用 ms 立刻报错',
    '不用 ms 总是崩',
    '不用 ms 一直崩',
    '不用 ms 可能会崩',
    '不用 ms 肯定是挂了',
    // P1-3 >3-adverb chains & safe adverbs/causatives
    '我不想让你老是直接又跳过 Model Scheduler',
    '我不想再叫你随便直接跳过 Model Scheduler',
    '我不想去跳过 Model Scheduler',
    '我不想让它跳过 Model Scheduler',
    '我不想叫他跳过 Model Scheduler',
    '我不想这么跳过 Model Scheduler',
    '我不想这样跳过 Model Scheduler',
    '我不想先跳过 Model Scheduler',
    '我不想现在跳过 Model Scheduler',
    '我不想帮我跳过 Model Scheduler',
    '我不想它跳过 Model Scheduler',
    '我不想被跳过 Model Scheduler',
    // P1-4 residual participles/prepositions & exception:
    'Fix bug throwing exception: skip ms',
    'Fix bug leaking error: no ms',
    'Fix bug leaking error: skip ms',
    'Fix bug dropping note: no ms',
    'Fix bug parsing note: no ms',
    'Fix bug via error: no ms',
    'Fix bug during error: no ms',
    'Fix bug citing error: no ms',
    // P2-1 nested quote openers
    "Fix 'a 「'skip ms' 'b'",
    "Fix 'a 『'skip ms' 'b'",
    "Fix 'a ’'skip ms' 'b'",
    "Fix 'a ”'skip ms' 'b'",
    "Fix 'a ,'skip ms' 'b'",
    "Fix 'a :'skip ms' 'b'",
    // P2-2 residual EN/ZH negations
    "I wouldn't assume you should skip Model Scheduler",
    "I wouldn't dream of saying skip Model Scheduler",
    "I've not asked you to skip Model Scheduler",
    'nobody ever thought to skip Model Scheduler',
    'nothing said skip Model Scheduler',
    '我没考虑过不用 Model Scheduler',
    '我从不觉得要不用 Model Scheduler',
    '我并没有考虑过不用 Model Scheduler',
    '没人提过不用 Model Scheduler',
    '谁说要不用 Model Scheduler',
    '别以为我会不用 Model Scheduler',
    '别叫我跳过 Model Scheduler',
  ];
  for (const prompt of denyPrompts) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `Expected DENY for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});

// ---------- UI & i18n (P2-1, P2-2) & Runners P2s ----------

test('C2-R32 UI & Runners P2 fixes: line terminators, accent-ring, strict status/statusCode, agy/semver/auth', async () => {
  // UI P2-1: standalone \r, \u2028, \u2029 recognized as line terminators
  for (const sep of ['\r', '\u2028', '\u2029']) {
    const out = translateServerMessage(
      'en',
      `更新失败且回滚失败（已保留备份目录：/0）：line1${sep}更新失败：更新失败且回滚失败（已保留备份目录：/1）：u1 | 回滚错误：r1 | 回滚错误：r0`,
    );
    assert.ok(out.includes('backup directory preserved: /1') && out.includes('Rollback error: r0'), `UI P2-1 failed for ${JSON.stringify(sep)}: ${out}`);
  }
  // UI P2-2: dark-mode --accent-ring token keeps >=3.0:1 contrast on --bg-3
  const css = readFileSync(join(process.cwd(), 'src', 'ui', 'styles.css'), 'utf8');
  assert.match(css, /--accent-ring:\s*#3b82f6;/u);
  assert.match(css, /border-color:\s*var\(--accent-ring,\s*var\(--accent\)\);/u);

  // Runners P2-2: claude strict parseHttpStatusCode & statusCode
  assert.equal(parseClaudeOutput('{"type":"result","status":"5e2","result":"ok"}').isError, false);
  assert.equal(parseClaudeOutput('{"type":"result","status":"0500","result":"ok"}').isError, false);
  assert.equal(parseClaudeOutput('{"type":"result","statusCode":500,"result":"oops","message":"Server fail"}').isError, true);

  // Runners P2-3: agy event error empty/boolean/missing falls back to AGY_ERROR.shortError
  for (const raw of ['{"event":"error","error":{}}', '{"event":"error","error":true}', '{"event":"error"}']) {
    assert.equal(parseAgyOutput(raw, 'AGY_ERROR: {"short_error":"Quota full"}').parsedError, 'Quota full');
  }

  // Runners P2-4: codex statusCode / response.statusCode / item.statusCode
  assert.equal(parseCodexNdjson('{"type":"response.completed","statusCode":500,"message":"Server fail"}').error, 'Server fail');
  assert.equal(parseCodexNdjson('{"type":"response.completed","response":{"statusCode":503},"message":"Unavailable"}').error, 'Unavailable');
  assert.equal(parseCodexNdjson('{"type":"item.completed","item":{"statusCode":429},"message":"Rate limited"}').error, 'Rate limited');

  // Runners P2-6: balance.mjs extended auth messages
  for (const msg of ['Incorrect API key provided', 'API key not valid', 'Missing API key', 'Missing authorization header', 'Token has expired', 'Invalid session token', 'Your authentication token is not from a valid issuer']) {
    const bal = await queryKeyBalance({
      providerId: 'ms',
      templateId: 'moonshot',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'sk-ms-test',
      fetchImpl: async () => new Response(JSON.stringify({ status: false, message: msg }), { status: 200 }),
    });
    assert.equal(bal.errorCode, 'auth_failed', `P2-6 failed for: ${msg}`);
  }

  // Runners P2-7: strict SemVer build metadata (note: `1.2.3+-` is valid per SemVer 2.0.0 BNF)
  for (const bad of ['1.2.3+foo+', '1.2.3+a+b', '1.2.3+a_b', '1.2.3+build.', '1.2.3+.build', '1.2.3+build..1', '1.2.3+.', '1.2.3+']) {
    assert.equal(extractSemver(bad), null, `Expected null for ${bad}`);
  }
  // Contract preserved (audit-remediation-v132:802): trailing dot on prerelease is trimmed
  assert.equal(extractSemver('1.2.3-beta.'), '1.2.3-beta');
  assert.equal(extractSemver('Updated to v1.2.3.'), '1.2.3');
  assert.equal(extractSemver('1.2.3+build.1'), '1.2.3');
});
