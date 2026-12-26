import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { extractErrorArrayText } from '../src/server/runners/base.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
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

function withHookFixture(prompt, fn, { transcriptExtra = [], toolCallOverride = null, artifactDirectoryPath = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r21-hook-'));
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
          toolCall: toolCallOverride ? toolCallOverride(ws) : defaultTc,
          workspacePaths: [ws],
          cwd: ws,
          transcriptPath: trPath,
          lastUserInput: prompt,
          ...(artifactDirectoryPath ? { artifactDirectoryPath } : {}),
        },
        { PLUGIN_DATA: dataDir },
      ),
      ws,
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

test('C2-R21 redactor P1-1: known secret variant crossing delimiter stays in url_userinfo drain', () => {
  const cases = [
    {
      chunks: [`https://${'a'.repeat(550)}x:foo`, '/bar:MYSECRET1234@host'],
      secrets: ['foo/bar'],
    },
    {
      chunks: [`https://${'a'.repeat(550)}x:https:`, '//us', 'er:MYSECRET1234@host'],
      secrets: ['https://user'],
    },
    {
      chunks: [`https://${'a'.repeat(550)}x:https:`, '/', 'u:MYSECRET1234@host'],
      secrets: ['https:/u'],
    },
    {
      chunks: [`https://${'a'.repeat(550)}x:foo`, '/bar', ':MYSECRET1234@host'],
      secrets: ['foo/bar'],
    },
  ];
  for (const { chunks, secrets } of cases) {
    const out = streamChunks(chunks, secrets);
    assert.ok(!out.includes('MYSECRET1234'), `leaked password for ${JSON.stringify(secrets)}: ${out.slice(-80)}`);
  }

  // Delimiter after variant still exits cleanly (path after `/` preserved)
  const cleanExit = streamChunks(
    [`https://${'a'.repeat(550)}x:foo`, '/bar/public-path ok'],
    ['foo/bar'],
  );
  assert.ok(cleanExit.includes('/public-path ok'), `expected clean delimiter exit: ${cleanExit.slice(-80)}`);
  assert.ok(!cleanExit.includes('foo/bar'));

  // Contract #7 preserved: url_userinfo_slash flush keeps trailing https:/ when not part of known variant
  const c7 = streamChunks([`https://${'a'.repeat(550)}x:https:`, '/'], []);
  assert.ok(c7.endsWith('https:/'), `expected trailing https:/, got ${c7.slice(-20)}`);
});

test('C2-R21 redactor P1-2: ws_then_env redacts bearer keyword while matching single-shot for short and long values', () => {
  const pad = ' '.repeat(600);

  // Short value after bearer: single-shot -> [redacted] foo
  const shortFull = `OPENAI_API_KEY=${pad}bearer foo`;
  const shortStream = streamChunks([`OPENAI_API_KEY=${pad}`, 'bearer ', 'foo']);
  assert.equal(shortStream, redactSecrets(shortFull));
  assert.ok(!shortStream.toLowerCase().includes('bearer'), `leaked bearer: ${shortStream.slice(-40)}`);
  assert.ok(shortStream.endsWith('[redacted] foo'));

  // Long value after Bearer: single-shot -> [redacted] [redacted]
  const longFull = `OPENAI_API_KEY=${pad}Bearer MYSECRET123456`;
  const longStream = streamChunks([`OPENAI_API_KEY=${pad}`, 'Bearer ', 'MYSECRET123456']);
  assert.equal(longStream, redactSecrets(longFull));
  assert.ok(!longStream.toLowerCase().includes('bearer'));
  assert.ok(!longStream.includes('MYSECRET123456'));

  // Split-chunk long value across bearer_post_env
  const splitLong = streamChunks([`OPENAI_API_KEY=${pad}`, 'Bea', 'rer ', 'MY', 'SECRET123456" next']);
  assert.ok(!splitLong.toLowerCase().includes('bearer'));
  assert.ok(!splitLong.includes('MYSECRET123456'));
  assert.ok(splitLong.endsWith('" next'), `unexpected tail: ${splitLong.slice(-40)}`);

  // Quoted Bearer secret (Contract #9 parity)
  const quoted = streamChunks([`OPENAI_API_KEY=${pad}`, 'Bearer ', '"MYSECRET123456"']);
  assert.ok(!quoted.toLowerCase().includes('bearer'));
  assert.ok(!quoted.includes('MYSECRET123456'));
  assert.ok(quoted.endsWith('"[redacted]"'), `unexpected tail: ${quoted.slice(-40)}`);

  // Split-chunk short value flushed before EOF
  const flushShort = streamChunks([`OPENAI_API_KEY=${pad}`, 'bearer ', 'ab', 'c']);
  assert.ok(!flushShort.toLowerCase().includes('bearer'));
  assert.ok(flushShort.endsWith('[redacted] abc'), `unexpected tail: ${flushShort.slice(-40)}`);
});

// ---------- Hooks: trigger-hook.mjs (P1-1, P2-1..P2-5) ----------

test('C2-R21 trigger-hook P1-1: CJK-adjacent smart single quotes deny as quoted opt-out', () => {
  for (const prompt of ['‘不用ms’不该放行', '他说‘不用ms’不行', '修复“‘不用ms’”误判的问题']) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for: ${prompt}`);
    });
  }
  // English contractions remain unaffected (plain opt-out still allows)
  withHookFixture("Fix bug, don't use ms", (out) => {
    assert.equal(out.decision, undefined);
  });
});

test('C2-R21 trigger-hook P2-1 & P2-2: malformed sibling arg string fails closed & direct run_code_implement checks ToolName', () => {
  // P2-1: malformed sibling JSON string beside an exempt README.md object MUST DENY
  withHookFixture(
    'Edit README',
    (out) => {
      assert.equal(out.decision, 'deny');
    },
    {
      toolCallOverride: (ws) => ({
        name: 'edit_file',
        args: { Path: join(ws, 'README.md') },
        argsJson: '{"Path":"src/app.js"',
      }),
    },
  );

  // P2-1: malformed sibling prevents transcript edit call from counting as exempt (guardedEditCount=1 -> nonEditCallCount=1, so 1 DONE step suffices),
  // whereas a clean exempt edit call counts as non-edit (nonEditCallCount=2 -> 1 DONE step denies).
  withHookFixture(
    'Fix bug',
    (out) => {
      assert.equal(out.decision, undefined);
    },
    {
      transcriptExtra: [
        {
          type: 'TOOL_CALL',
          status: 'DONE',
          tool_calls: [
            { name: 'run_code_implement', args: { task: 'x' } },
            { name: 'edit_file', args: { Path: 'README.md' }, argsJson: '{"Path":"src/app.js"' },
          ],
        },
        { type: 'GENERIC', status: 'DONE', tool_name: 'run_code_implement' },
      ],
    },
  );
  withHookFixture(
    'Fix bug',
    (out) => {
      assert.equal(out.decision, 'deny');
    },
    {
      transcriptExtra: [
        {
          type: 'TOOL_CALL',
          status: 'DONE',
          tool_calls: [
            { name: 'run_code_implement', args: { task: 'x' } },
            { name: 'edit_file', args: { Path: 'README.md' } },
          ],
        },
        { type: 'GENERIC', status: 'DONE', tool_name: 'run_code_implement' },
      ],
    },
  );

  // P2-2: direct run_code_implement with conflicting ToolName MUST NOT unlock edit
  withHookFixture(
    'Fix bug',
    (out) => {
      assert.equal(out.decision, 'deny');
    },
    {
      transcriptExtra: [
        {
          type: 'TOOL_CALL',
          status: 'DONE',
          tool_calls: [{ name: 'run_code_implement', ToolName: 'other_tool', args: { task: 'x' } }],
        },
        { type: 'GENERIC', status: 'DONE' },
      ],
    },
  );
});

test('C2-R21 trigger-hook P2-3..P2-5: residual negations, NO_DESC_BEFORE_RE, and zhOptOutRe', () => {
  // P2-3: EN & ZH negations MUST DENY
  for (const prompt of [
    "I wasn't telling you to skip ms",
    "We weren't asking to skip Model Scheduler",
    'I forbid you to skip ms',
    "It's illegal to bypass Model Scheduler",
    '我从未说过不用 ms',
    '什么时候让你不用 ms 了',
    '我没叫你不用 ms',
    '你怎么可以不用 ms',
    '别听他说的不用 ms',
  ]) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for negation: ${prompt}`);
    });
  }

  // P2-4: NO_DESC_BEFORE_RE adds lists/listed/listing and slash
  for (const prompt of [
    'The report lists no ms in payload',
    'Fix missing/no ms field',
  ]) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for descriptive no: ${prompt}`);
    });
  }

  // P2-5: 不开启 triggers opt-out (allow); new UI/engineering nouns prevent opt-out (deny)
  withHookFixture('这次不开启 ms', (out) => {
    assert.equal(out.decision, undefined);
  });
  for (const prompt of [
    '去掉不用 ms 按钮',
    '优化不用 ms 兜底',
    '修改不用 ms 的文案',
    '移除不用 ms 依赖',
  ]) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected deny for engineering noun: ${prompt}`);
    });
  }
  // Contract #19 preserved
  withHookFixture('帮我修复不用 Model Scheduler 处理这个问题', (out) => {
    assert.equal(out.decision, undefined);
  });
});

// ---------- Runners & balance (P1-1..P1-3, P2-1..P2-3) ----------

test('C2-R21 runners P1-1: dsh-runner clears stale status/errorCode on subsequent evFailed final/result/assistant', () => {
  const out = parseDshOutput(
    [
      JSON.stringify({ type: 'error', status: 503, code: 'OLD_CODE', error: 'transient' }),
      JSON.stringify({ type: 'final', status: 'failed', is_error: true, message: 'final failure' }),
    ].join('\n'),
  );
  assert.equal(out.status, null);
  assert.equal(out.errorCode, '');
  assert.equal(out.error, 'final failure');

  const outNew = parseDshOutput(
    [
      JSON.stringify({ type: 'error', status: 503, code: 'OLD_CODE', error: 'transient' }),
      JSON.stringify({ type: 'result', is_error: true, statusCode: 429, code: 'NEW_CODE', result: 'rate limited' }),
    ].join('\n'),
  );
  assert.equal(outNew.status, 429);
  assert.equal(outNew.errorCode, 'NEW_CODE');
  assert.equal(outNew.error, 'rate limited');
});

test('C2-R21 runners P1-2: codex-runner prefers nested item/response error & errors[] over outer message while preserving C2-R18', () => {
  assert.equal(
    parseCodexNdjson(
      JSON.stringify({ type: 'error', message: 'outer generic', item: { error: { message: 'item inner error' } } }),
    ).error,
    'item inner error',
  );
  assert.equal(
    parseCodexNdjson(
      JSON.stringify({ type: 'error', message: 'outer generic', item: { errors: ['item arr err'] } }),
    ).error,
    'item arr err',
  );
  assert.equal(
    parseCodexNdjson(
      JSON.stringify({ type: 'error', message: 'outer generic', response: { error: { message: 'resp inner error' } } }),
    ).error,
    'resp inner error',
  );
  assert.equal(
    parseCodexNdjson(
      JSON.stringify({ type: 'error', message: 'outer generic', errors: ['ev arr err'] }),
    ).error,
    'ev arr err',
  );
  // Contract #16 (C2-R18) preserved
  assert.equal(
    parseCodexNdjson(
      JSON.stringify({ type: 'error', error: { code: 500 }, message: 'Quota exceeded' }),
    ).error,
    'Quota exceeded',
  );
});

test('C2-R21 runners P1-3: opencode-runner reads status/code from ev.part.error on usePartFallback', async () => {
  const ocDir = mkdtempSync(join(tmpdir(), 'ms-c2r21-oc-'));
  const fakeOc = join(ocDir, 'opencode');
  writeFileSync(
    fakeOc,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ type: 'error', error: { type: 'api_error', message: '   ' }, part: { error: { data: { statusCode: 429, code: 'RATE_PART', message: 'Part rate limited' } } } }));\n`,
    { mode: 0o755 },
  );
  try {
    const res = await runOpencodeTask({
      executable: fakeOc,
      model: 'm1',
      prompt: 'hi',
      workspacePath: ocDir,
      stage: 'plan',
      timeoutSec: 10,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 429);
    assert.equal(res.code, 'RATE_PART');
    assert.match(res.error, /Part rate limited/u);
  } finally {
    rmSync(ocDir, { recursive: true, force: true });
  }
});

test('C2-R21 runners P2-1..P2-3: http errors[] precedence, base extractErrorArrayText nesting, MiniMax parsePct anchor', async () => {
  // P2-1: http-runner responses & HTTP 200 envelope prefer parsed.errors over generic parsed.message
  const rResp = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"status":"failed","message":"generic fail","errors":["specific resp error"]}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.match(rResp.error, /specific resp error/u);

  const rEnv = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response('{"error":429,"message":"generic envelope","errors":["specific env error"]}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.match(rEnv.error, /specific env error/u);

  // Contract #17 (C2-R19) preserved in claude-runner
  assert.equal(
    parseClaudeOutput(JSON.stringify({ type: 'error', error: 429, message: 'Rate limited', errors: ['from arr'] })).assistantError,
    'Rate limited',
  );

  // P2-2: base.mjs extractErrorArrayText reads nested error.data.message, error.errors[], errors[] before code/type
  assert.equal(
    extractErrorArrayText([{ code: 'E1', type: 'api_error', error: { data: { message: 'nested data msg' } } }]),
    'nested data msg',
  );
  assert.equal(
    extractErrorArrayText([{ code: 'E1', error: { errors: ['deep err'] } }]),
    'deep err',
  );
  assert.equal(
    extractErrorArrayText([{ type: 'bad', errors: ['item inner'] }]),
    'item inner',
  );

  // P2-3: balance.mjs MiniMax parsePct rejects non-numeric junk & preserves Contract #6 '-5%'
  const junk = await queryKeyBalance({
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-mm-test-123456',
    fetchImpl: async () =>
      new Response(JSON.stringify({ base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general', current_interval_used_percent: 'error 500', current_interval_status: 0 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(junk.ok, false);
  assert.equal(junk.remainingPercent ?? null, null);

  const neg = await queryKeyBalance({
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-mm-test-123456',
    fetchImpl: async () =>
      new Response(JSON.stringify({ base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general', current_interval_used_percent: '-5%', current_interval_status: 0 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(neg.ok, true);
  assert.equal(neg.used, 0);
  assert.equal(neg.remaining, 100);
  assert.equal(neg.remainingPercent, 100);
});

// ---------- UI & i18n (P2-1..P2-3) ----------

test('C2-R21 i18n P2-1..P2-3: keyDupEnMatch precedence, hardened rollback parser, recursive nested translation', () => {
  // P2-1: keyDupEnMatch runs before broad .includes rules
  const dup = translateServerMessage('en', 'This API Key already exists (Another update is already running)');
  assert.match(dup, /Another update is already running/u);
  assert.ok(!/wait for it to finish/iu.test(dup), `mis-matched lock busy message: ${dup}`);

  // P2-2: unbalanced `）` in backupDir & separator-less nested prefix in updateErr
  const unbal = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/bak）1）：outerErr | 回滚错误：rbErr',
  );
  assert.match(unbal, /backup directory preserved: \/tmp\/bak）1\): outerErr \| Rollback error: rbErr/u);

  const noSepNest = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/outer）：更新失败且回滚失败（已保留备份目录：/tmp/trunc | 回滚错误：rbErr',
  );
  assert.match(noSepNest, /backup directory preserved: \/tmp\/outer\).*Rollback error: rbErr/u);

  // P2-3: nested rollback envelopes translate recursively in non-zh locales
  const nestedEn = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/b1）：Another update is already running | 回滚错误：更新失败且回滚失败（已保留备份目录：/tmp/b0）：API Key is too short. | 回滚错误：innerRb',
  );
  assert.ok(!nestedEn.includes('更新失败且回滚失败'), `outer/inner zh prefix leaked in en: ${nestedEn}`);
  assert.ok(!nestedEn.includes('回滚错误：'), `zh rollback separator leaked in en: ${nestedEn}`);
  assert.match(nestedEn, /backup directory preserved: \/tmp\/b1/u);
  assert.match(nestedEn, /backup directory preserved: \/tmp\/b0/u);

  const nestedJa = translateServerMessage(
    'ja',
    '更新失败且回滚失败（已保留备份目录：/tmp/b1）：outer | 回滚错误：更新失败且回滚失败（已保留备份目录：/tmp/b0）：inner | 回滚错误：rb',
  );
  assert.ok(!nestedJa.includes('更新失败且回滚失败'), `zh prefix leaked in ja: ${nestedJa}`);
});
