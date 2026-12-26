import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { queryKeyBalance, resolveBalanceRequestTarget } from '../src/server/balance.mjs';
import { extractDeepErrorMessage } from '../src/server/runners/base.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { buildDshPatchYaml, parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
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

function withHookFixture(prompt, fn, { transcriptExtra = [], toolCallOverride = null, modelName = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r25-hook-'));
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
          ...(modelName ? { modelName } : {}),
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

// ---------- Core Server: redactor.mjs (P1-1..P1-4) ----------

test('C2-R25 redactor P1-1..P1-4: single-slash split, colon-ending variant, nested scheme hold, url_userinfo_slash', () => {
  // P1-1: 3-chunk single-slash nested scheme split
  for (const pad of [520, 1100]) {
    const out = streamChunks([`https://${'a'.repeat(pad)}`, 'https:/', '/u2:MYSECRET1234@h'], []);
    assert.ok(!out.includes('MYSECRET1234'), `P1-1 leak (pad=${pad}): ${out.slice(-80)}`);
  }
  for (const scheme of ['https', 'HTTPS', 'http', 'ws', 'wss', 'ftp', 'socks5', 'socks5h']) {
    const out = streamChunks([`https://${'a'.repeat(520)}`, `${scheme}:/`, '/u2:MYSECRET1234@h'], []);
    assert.ok(!out.includes('MYSECRET1234'), `P1-1 leak (${scheme}): ${out.slice(-80)}`);
  }

  // P1-2: slash variants ending in ':' must not hide the colon in processUrlAuthorityPreColon
  for (const secret of ['https://u2:', 's://u2:', '://u2:', 'tps://u2:']) {
    const out = streamChunks([`https://${'a'.repeat(520)}https://u2:`, 'MYSECRET1234@h'], [secret]);
    assert.ok(!out.includes('MYSECRET1234'), `P1-2 leak (${secret}): ${out.slice(-80)}`);
  }

  // P1-3: partial slash variant hold expands leftward to cover full enclosing URL scheme
  const p13a = streamChunks([`https://${'x'.repeat(520)}https://`, 'u2:MYSECRET1234@h'], ['://u:12']);
  assert.ok(!p13a.includes('MYSECRET1234'), `P1-3a leak: ${p13a.slice(-80)}`);
  const p13b = streamChunks([`https://${'x'.repeat(520)}https:`, '//u2:MYSECRET1234@h'], ['s://foo']);
  assert.ok(!p13b.includes('MYSECRET1234'), `P1-3b leak: ${p13b.slice(-80)}`);
  const p13c = streamChunks([`https://${'x'.repeat(520)}https://`, 'u2:MYSECRET1234@h'], ['ps://fo']);
  assert.ok(!p13c.includes('MYSECRET1234'), `P1-3c leak: ${p13c.slice(-80)}`);

  // P1-4: url_userinfo_slash matching <scheme>:/ secret variant must re-enter url_authority_pre_colon
  for (const secret of ['https:/', 'http:/', 'socks5:/', 'socks5h:/', 'ahttps:/']) {
    const scheme = secret.replace(/^a/u, '');
    const out2 = streamChunks([`https://u:${'a'.repeat(520)}${secret}`, '/u2:MYSECRET1234@h'], [secret]);
    assert.ok(!out2.includes('MYSECRET1234'), `P1-4 2-chunk leak (${secret}): ${out2.slice(-80)}`);
    const out3 = streamChunks([`https://u:${'a'.repeat(520)}`, secret, '/u2:MYSECRET1234@h'], [secret]);
    assert.ok(!out3.includes('MYSECRET1234'), `P1-4 3-chunk leak (${secret}): ${out3.slice(-80)}`);
    void scheme;
  }

  // Contract #7 preserved
  const c7 = streamChunks([`https://u:${'a'.repeat(520)}https:`, '/'], []);
  assert.ok(c7.endsWith('https:/'), `Contract #7 broken: ${c7.slice(-20)}`);
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-5, P2-1..P2-4) ----------

test('C2-R25 hook P1-1, P1-5, P2-1, P2-2: nested quote stacks, escaped single quotes, plural possessives, curly open after backtick', () => {
  for (const prompt of [
    'ok "foo “bar” skip ms" broken',
    'ok "foo \\“bar\\” skip ms" broken',
    "ok 'foo ‘bar’ skip ms' broken",
    "ok ‘foo 'bar' skip ms’ broken",
    "ok 'it\\'s skip ms' broken",
    "ok 'foo\\' skip ms' broken",
    "ok 'users' skip ms' broken",
    "ok 'cats' bowls skip ms' broken",
    "ok `a`’b skip ms’ broken",
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, 'deny', `expected deny: ${prompt}`));
  }

  // Contracts #5, #21, and C2-R23 mustAllow preserved
  withHookFixture("Fix bug, 'skip Model Scheduler', it's small", (out) => assert.equal(out.decision, 'deny'));
  withHookFixture("Fix `a`'b, don't use Model Scheduler, check 'c'", (out) => assert.equal(out.decision, undefined));
  withHookFixture("Test 'bar's behavior; don't use ms, that 'x' is fine", (out) => assert.equal(out.decision, undefined));
  withHookFixture("Test 'skip ms it's bug", (out) => assert.equal(out.decision, 'deny'));
});

test('C2-R25 hook P1-2, P1-3, P1-4, P2-3: imperative lookbehind, zhOptOutRe, negations', () => {
  for (const prompt of [
    'The bug: no ms',
    'The issue: no ms',
    'The error: no ms',
    'This issue: skip ms when retrying',
    'The bug: no ms. Fix it',
    'The error: no ms, just empty string',
    'The issue: no ms, please fix it',
    'Fix: no ms',
    '不用 ms 的 bug',
    '跳过 ms 的 bug',
    '别管 ms 的 bug',
    '不用 Model Scheduler 的 测试',
    '不用 Model Scheduler 会崩溃',
    '不用 Model Scheduler 会报错',
    '不用 Model Scheduler 会挂掉',
    '不用 Model Scheduler 会失败',
    '不用 Model Scheduler 会卡死',
    '不用 Model Scheduler 会导致回归',
    "I didn't instruct you to skip Model Scheduler",
    "I'm not requesting to skip Model Scheduler",
    "I'm not instructing you to skip Model Scheduler",
    "I'm not expecting you to skip Model Scheduler",
    'It is not acceptable to skip Model Scheduler',
    'It is not valid to skip Model Scheduler',
    '我不记得说过不用 Model Scheduler',
    '我没允许过不用 Model Scheduler',
    '我没同意过不用 Model Scheduler',
    '我没批准过不用 Model Scheduler',
    '我没授权过不用 Model Scheduler',
    '我不希望你跳过 Model Scheduler',
    '我没希望你跳过 Model Scheduler',
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, 'deny', `expected deny: ${prompt}`));
  }

  for (const prompt of [
    'Fix the bug: no ms',
    'Fix this bug: no ms',
    'Fix the issue: no ms',
    'Fix the error: no ms',
    'Fix the UI bug: no ms',
    'Fix the login issue: no ms',
    'Fix the null error: no ms',
    'Fix the note: no ms',
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, undefined, `expected allow: ${prompt}`));
  }
});

test('C2-R25 hook P2-4: recursive collectYieldIdentityValues catches nested arrays and objects', () => {
  for (const serverVal of [
    [['model-scheduler_scheduler']],
    { name: 'model-scheduler_scheduler' },
  ]) {
    withHookFixture(
      'Fix src/app.js',
      (out) => assert.equal(out.decision, 'deny', `expected yield deny for ${JSON.stringify(serverVal)}`),
      {
        modelName: 'Orchestrator (Carbon)',
        toolCallOverride: () => ({
          name: 'call_mcp_tool',
          args: { ServerName: serverVal, ToolName: 'run_code_implement' },
        }),
      },
    );
  }
});

// ---------- Runners & Integrations (P1-1..P1-4, P2-1..P2-5) ----------

test('C2-R25 runners & balance: single-dot, numeric agy error, opencode precedence & tool isolation, http/dsh/base', async () => {
  // balance.mjs P1-1: double-dot rejected, openrouter single-dot dedupKey matches canonical
  const doubleDot = resolveBalanceRequestTarget({ baseUrl: 'https://api.deepseek.com../v1', apiKey: 'sk-test' });
  assert.notEqual(doubleDot.host, 'api.deepseek.com');
  assert.ok(!doubleDot.dedupKey.startsWith('deepseek|'), `double-dot matched deepseek: ${doubleDot.dedupKey}`);

  const orCanon = resolveBalanceRequestTarget({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-test' });
  const orDot = resolveBalanceRequestTarget({ baseUrl: 'https://openrouter.ai./api/v1', apiKey: 'sk-test' });
  assert.equal(orCanon.dedupKey, orDot.dedupKey);

  const dsDouble = await queryKeyBalance({
    baseUrl: 'https://api.deepseek.com../v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"balance_infos":[{"currency":"CNY","total_balance":"10"}]}', { status: 200 }),
  });
  assert.notEqual(dsDouble.source, 'deepseek');

  // agy-runner.mjs P1-2: standalone numeric error JSON envelope
  const agyNum = parseAgyOutput('{"error":429,"message":"Rate limited"}');
  assert.equal(agyNum.parsedError, 'Rate limited');
  assert.equal(agyNum.output, '');
  const agyNumOnly = parseAgyOutput('{"error":500}');
  assert.equal(agyNumOnly.parsedError, '500');
  assert.equal(agyNumOnly.output, '');

  // opencode-runner.mjs P1-3, P1-4, P2-1
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":true,"errors":["Outer descriptive error"],"part":{"type":"text","error":"Part string error"}}').error,
    'Outer descriptive error',
  );
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":false,"errors":["Outer descriptive error"],"part":{"type":"text","error":{"message":"Part obj error"}}}').error,
    'Outer descriptive error',
  );
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":null,"errors":["Outer descriptive error"],"part":{"type":"text","errors":["Part arr error"]}}').error,
    'Outer descriptive error',
  );
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":500,"errors":["Outer descriptive error"],"part":{"type":"text","message":"Part msg"}}').error,
    'Outer descriptive error',
  );
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":500,"part":{"type":"tool","tool":"bash","message":"Tool stdout leak"}}').error,
    '500',
  );
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":{"code":"E500"},"part":{"type":"tool","tool":"bash","message":"Tool stdout leak"}}').error,
    'E500',
  );
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":true,"part":{"type":"tool","tool":"bash","message":"Tool stdout leak"}}').error,
    'OpenCode returned an error event.',
  );
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":[{"code":"E_OUTER"}],"part":{"type":"text","errors":["Descriptive part error"]}}').error,
    'Descriptive part error',
  );

  // http-runner.mjs P2-2: Responses failed prefers errCode over raw JSON
  const rCode = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: async () => new Response('{"status":"failed","error":{"code":"E500"}}', { status: 200 }),
  });
  assert.equal(rCode.error, 'Responses API returned status "failed": E500');
  const rNested = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: async () => new Response('{"status":"failed","error":{"error":{"code":"E_NESTED"}}}', { status: 200 }),
  });
  assert.equal(rNested.error, 'Responses API returned status "failed": E_NESTED');

  // dsh-runner.mjs P2-3 & P2-4
  assert.ok(buildDshPatchYaml({ baseUrl: 'https://api.deepseek.com/v1/v1' }).includes('maxTokens: 65536'));
  assert.ok(buildDshPatchYaml({ baseUrl: 'https://u:p@api.deepseek.com/v1' }).includes('maxTokens: 65536'));
  assert.ok(!buildDshPatchYaml({ baseUrl: 'https://api.deepseek.com/v1' }).includes('maxTokens: 65536'));
  const dshFail1 = parseDshOutput('{"type":"final","status":"failed","text":"partial","error":{"type":"none"},"data":{"status":429,"code":"RATE_LIMIT","message":"Slow down"}}');
  assert.equal(dshFail1.status, 429);
  assert.equal(dshFail1.errorCode, 'RATE_LIMIT');
  const dshFail2 = parseDshOutput('{"type":"turn","status":"failed","data":{"status":429,"code":"RATE_LIMIT","message":"Slow down"}}');
  assert.equal(dshFail2.status, 429);
  assert.equal(dshFail2.errorCode, 'RATE_LIMIT');
  assert.equal(dshFail2.error, 'Slow down');

  // base.mjs P2-5: numeric message does not short-circuit descriptive error/errors
  assert.equal(extractDeepErrorMessage({ message: 500, error: { message: 'Real error' } }), 'Real error');
  assert.equal(extractDeepErrorMessage({ message: 429, errors: ['Rate limited'] }), 'Rate limited');
  assert.equal(extractDeepErrorMessage({ message: 503 }), '503');
});

// ---------- UI & i18n: src/ui/i18n.js (P2-2, P2-3 + Contract #22 litDir) ----------

test('C2-R25 i18n P2-2, P2-3 & Contract #22: single-line trigSyncWarn, unpaired nested rollback PREFIX, litDir', () => {
  const twoWarns = translateServerMessage(
    'en',
    '提示：更新后同步自定义触发词失败（a），请在“触发词”页重新保存一次。\n提示：更新后同步自定义触发词失败（b），请在“触发词”页重新保存一次。',
  );
  assert.equal(
    twoWarns,
    'Note: Failed to sync custom trigger phrases after update (a). Please re-save on the Triggers tab.\nNote: Failed to sync custom trigger phrases after update (b). Please re-save on the Triggers tab.',
  );

  const unpaired = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/outer）：bad 更新失败且回滚失败（已保留备份目录：/tmp/x）：no-sep | 回滚错误：rbOut',
  );
  assert.equal(
    unpaired,
    'Update and rollback failed (backup directory preserved: /tmp/outer): bad 更新失败且回滚失败（已保留备份目录：/tmp/x）：no-sep | Rollback error: rbOut',
  );

  // Contract #22 (litDir) preserved
  const litDir = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/dir）：real）：outerErr | 回滚错误：rbErr',
  );
  assert.match(litDir, /backup directory preserved: \/tmp\/dir）：real\): outerErr \| Rollback error: rbErr/u);
});
