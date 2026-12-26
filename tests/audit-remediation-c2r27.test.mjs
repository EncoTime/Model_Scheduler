import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import { fetchOpencodeGoUsage } from '../src/server/opencode-quota.mjs';
import { clearPackyPricingCache, fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
import { extractDeepErrorMessage, extractErrorArrayText } from '../src/server/runners/base.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r27-hook-'));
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

test('C2-R27 redactor P1-1 & P1-2: colon-ending scheme variants crossing :', () => {
  for (const secret of ['https:', 'socks5:', 'socks5h:', 'ahttp:', 'ahttps:', 'HTTPS:']) {
    const scheme = secret.replace(/^a/u, '').toLowerCase();
    const out1 = streamChunks([`https://${'a'.repeat(520)}${secret}`, '//u2:MYSECRET1234@h'], [secret]);
    assert.ok(!out1.includes('MYSECRET1234'), `P1-1 leak (${secret}): ${out1.slice(-80)}`);
    const out2 = streamChunks([`https://${'a'.repeat(520)}${secret}`, '/', '/u2:MYSECRET1234@h'], [secret]);
    assert.ok(!out2.includes('MYSECRET1234'), `P1-1 3-chunk leak (${secret}): ${out2.slice(-80)}`);
    const out3 = streamChunks([`https://${'a'.repeat(520)}`, `${scheme}//u2:MYSECRET1234@h`], [secret]);
    assert.ok(!out3.includes('MYSECRET1234'), `P1-2A leak (${secret}): ${out3.slice(-80)}`);
    const out4 = streamChunks([`https://${'a'.repeat(520)}`, secret, '//u2:MYSECRET1234@h'], [secret]);
    assert.ok(!out4.includes('MYSECRET1234'), `P1-2B leak (${secret}): ${out4.slice(-80)}`);
  }
  const outC = streamChunks(
    [`https://${'a'.repeat(520)}http:/`, `/${'b'.repeat(10)}https:`, '//u2:MYSECRET1234@h'],
    ['http:/', 'https:'],
  );
  assert.ok(!outC.includes('MYSECRET1234'), `P1-2C leak: ${outC.slice(-80)}`);
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-4, P2-1) ----------

test('C2-R27 hook P1-1..P1-4 & P2-1: curly quotes, plural possessives, zhOptOutRe, negations, slash path lookbehind', () => {
  for (const prompt of [
    'ok "a ”你好 skip ms” broken',
    'ok “a ”b skip ms” broken',
    'ok "a \\”b skip ms" broken',
    "ok 'users' `foo 'bar'` skip ms' broken",
    "ok 'users' (foo)’ skip ms' broken",
    "ok 'users' 123 skip ms' broken",
    "ok 'users' “a” skip ms' broken",
    "ok 'users' 测试 skip ms' broken",
    "ok 'users', skip ms' broken",
    '不用 Model Scheduler 会有问题',
    '不用 Model Scheduler 会有回归',
    '不用 Model Scheduler 会被拦截吗',
    '不用 Model Scheduler 就出错',
    '不用 Model Scheduler 就出问题',
    '不用 Model Scheduler 就丢数据',
    '不用 Model Scheduler 就触发拦截',
    '不用 Model Scheduler 导致出错',
    '不用 Model Scheduler 导致丢数据',
    "I didn't suggest you skip Model Scheduler",
    "I didn't advise you to skip Model Scheduler",
    "I didn't recommend you skip Model Scheduler",
    "I didn't encourage you to skip Model Scheduler",
    "We didn't agree to skip Model Scheduler",
    "I haven't asked you to skip Model Scheduler",
    "I haven't told you to skip Model Scheduler",
    "I haven't said to skip Model Scheduler",
    '我没答应过不用 Model Scheduler',
    '我并没有要求不用 Model Scheduler',
    '我并没有建议不用 Model Scheduler',
    '我并没有说过不用 Model Scheduler',
    '我不记得要求过不用 Model Scheduler',
    '我不记得建议过不用 Model Scheduler',
    '我不记得允许过不用 Model Scheduler',
    '我不记得同意过不用 Model Scheduler',
    '我不记得批准过不用 Model Scheduler',
    '从未要求不用 Model Scheduler',
    '从未建议不用 Model Scheduler',
    '从未叫你不用 Model Scheduler',
    'The auth/login bug: no ms',
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, 'deny', `expected deny: ${prompt}`));
  }

  for (const prompt of [
    'Fix the src/auth login bug: no ms',
    'Fix the src/auth login bug: skip ms',
    'Fix the auth/login bug: no ms',
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, undefined, `expected allow: ${prompt}`));
  }
});

// ---------- Runners & Integrations (P2-1..P2-8) ----------

test('C2-R27 runners P2-1..P2-8: descriptiveOnly recursion, numeric message demotion, extractDeepErrorType', async () => {
  // P2-1: base.mjs
  assert.equal(extractDeepErrorMessage({ error: { message: 500 }, errors: ['Real'] }), 'Real');
  assert.equal(extractDeepErrorMessage({ data: { message: 500 }, errors: ['Real'] }), 'Real');
  assert.equal(extractErrorArrayText([{ error: { message: 500 }, errors: ['real'] }]), 'real');
  assert.equal(extractDeepErrorMessage({ error: { message: 500 } }), '500');

  // P2-2: dsh-runner
  assert.equal(parseDshOutput('{"type":"error","error":{"type":"api_error"},"message":500,"errors":["Real"]}').error, 'Real');
  assert.equal(parseDshOutput('{"type":"error","error":{"message":500},"errors":["Real"]}').error, 'Real');
  assert.equal(parseDshOutput('{"type":"error","error":{"message":500},"message":"Top"}').error, 'Top');
  assert.equal(parseDshOutput('{"type":"error","error":{"message":500},"data":{"message":"Data"}}').error, 'Data');

  // P2-3: agy-runner
  assert.equal(parseAgyOutput('{"event":"error","error":{"message":500},"errors":["Real"]}').parsedError, 'Real');
  assert.equal(parseAgyOutput('{"event":"error","error":{"message":500},"message":"Top"}').parsedError, 'Top');

  // P2-4: opencode-runner
  assert.equal(extractOpencodeOutput('{"type":"error","error":{"message":500},"errors":["Real"]}').error, 'Real');
  assert.equal(extractOpencodeOutput('{"type":"error","error":{"message":500},"part":{"type":"text","error":"Real part"}}').error, 'Real part');
  assert.equal(extractOpencodeOutput('{"type":"error","message":500,"part":{"type":"text","error":"Real part"}}').error, 'Real part');

  // P2-5: http-runner
  const rResp = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: async () => new Response('{"status":"failed","error":{"message":500},"errors":["Real"]}', { status: 200 }),
  });
  assert.equal(rResp.error, 'Responses API returned status "failed": Real');
  const rEnv = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () => new Response('{"error":{"message":500},"errors":["Real"]}', { status: 200 }),
  });
  assert.equal(rEnv.error, 'Gateway error: Real');

  // P2-6: codex-runner
  assert.equal(parseCodexNdjson('{"type":"turn.failed","message":500,"response":{"message":"Real resp"}}').error, 'Real resp');

  // P2-7: claude-runner
  assert.equal(parseClaudeOutput('{"type":"result","is_error":true,"error":{"message":500},"result":"Real result"}').output, 'Real result');

  // P2-8: extractDeepErrorType across HTTP 200 envelope & integrations
  const rTypeEnv = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () => new Response('{"error":{"error":{"type":"server_error"}}}', { status: 200 }),
  });
  assert.equal(rTypeEnv.error, 'Gateway error: server_error');
  assert.equal(parseDshOutput('{"type":"error","error":{"error":{"type":"server_error"}}}').error, 'server_error');
  assert.equal(extractOpencodeOutput('{"type":"error","error":{"error":{"type":"server_error"}}}').error, 'server_error');
  const bal = await queryKeyBalance({
    providerId: 'ds',
    templateId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"error":{"type":"server_error"}}}', { status: 200 }),
  });
  assert.equal(bal.error, 'server_error');
  const cat = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"error":{"type":"server_error"}}}', { status: 200 }),
  });
  assert.equal(cat.error, 'Gateway error: server_error');
  const ocq = await fetchOpencodeGoUsage({
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":{"error":{"type":"server_error"}}}', { status: 200 }),
  });
  assert.equal(ocq.error, 'server_error');
  clearPackyPricingCache();
  const pk = await fetchPackyPricingCatalog({
    force: true,
    fetchImpl: async () => new Response('{"error":{"error":{"type":"server_error"}}}', { status: 200 }),
  });
  assert.equal(pk.error, 'server_error');
});

// ---------- UI & i18n: src/ui/i18n.js (P2-1 & P2-2) ----------

test('C2-R27 i18n P2-1 & P2-2: single-pass O(n) parseRollbackFailEnvelope', () => {
  const reproA =
    '更新失败且回滚失败（已保留备份目录：/tmp/L1）：更新失败且回滚失败（已保留备份目录：/tmp/L2）：u2 | 回滚错误：r2 更新失败且回滚失败（已保留备份目录：/tmp/unp）：nosep | 回滚错误：r1';
  assert.equal(
    translateServerMessage('en', reproA),
    'Update and rollback failed (backup directory preserved: /tmp/L1): Update and rollback failed (backup directory preserved: /tmp/L2): u2 | Rollback error: r2 更新失败且回滚失败（已保留备份目录：/tmp/unp）：nosep | Rollback error: r1',
  );

  const reproB =
    '更新失败且回滚失败（已保留备份目录：/tmp/outer）：更新失败且回滚失败（已保留备份目录：/tmp/a）：uA | 回滚错误：rA 更新失败且回滚失败（已保留备份目录：/tmp/unp）：nosep | 回滚错误：更新失败且回滚失败（已保留备份目录：/tmp/rbIn）：rbU | 回滚错误：rbR';
  assert.equal(
    translateServerMessage('en', reproB),
    'Update and rollback failed (backup directory preserved: /tmp/outer): Update and rollback failed (backup directory preserved: /tmp/a): uA | Rollback error: rA 更新失败且回滚失败（已保留备份目录：/tmp/unp）：nosep | Rollback error: Update and rollback failed (backup directory preserved: /tmp/rbIn): rbU | Rollback error: rbR',
  );

  const reproC =
    '更新失败且回滚失败（已保留备份目录：/tmp/outer）：bad 更新失败且回滚失败（已保留备份目录：/tmp/unpaired）：nosep | 回滚错误：rb1 | 回滚错误：rb2';
  assert.equal(
    translateServerMessage('en', reproC),
    'Update and rollback failed (backup directory preserved: /tmp/outer): bad 更新失败且回滚失败（已保留备份目录：/tmp/unpaired）：nosep | Rollback error: rb1 | 回滚错误：rb2',
  );

  // P2-2: n = 1500 repeated PREFIX stays linear (< 50ms)
  const huge =
    '更新失败且回滚失败（已保留备份目录：/tmp/a）：' +
    '更新失败且回滚失败（已保留备份目录：/tmp/x）：'.repeat(1500) +
    'end | 回滚错误：rb';
  const t0 = performance.now();
  const out = translateServerMessage('en', huge);
  const dt = performance.now() - t0;
  assert.ok(out.includes('backup directory preserved: /tmp/a'));
  assert.ok(dt < 50, `expected < 50ms for n=1500, took ${dt.toFixed(1)}ms`);
});
