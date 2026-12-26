import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import { fetchOpencodeGoUsage } from '../src/server/opencode-quota.mjs';
import { clearPackyPricingCache, fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
import { extractErrorArrayText } from '../src/server/runners/base.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { parseDshOutput, runDshTask } from '../src/server/runners/dsh-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { parseAgyOutput, runAgyTask } from '../src/server/runners/agy-runner.mjs';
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

function withHookFixture(prompt, fn, { transcriptExtra = [], toolCallOverride = null, modelName = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r26-hook-'));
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

// ---------- Core Server: redactor.mjs (P1-1..P1-3) ----------

test('C2-R26 redactor P1-1..P1-3: scheme:/ variant crossing re-entry & >1024-char scanUrlBack', () => {
  // P1-1
  const p11a = streamChunks([`https://${'a'.repeat(520)}`, 'https:/', '/u2:MYSECRET1234@h'], ['https:/']);
  assert.ok(!p11a.includes('MYSECRET1234'), `P1-1a leak: ${p11a.slice(-80)}`);
  const p11b = streamChunks([`https://${'a'.repeat(520)}https:`, '//u2:MYSECRET1234@h'], ['https:/']);
  assert.ok(!p11b.includes('MYSECRET1234'), `P1-1b leak: ${p11b.slice(-80)}`);
  const p11c = streamChunks([...'https://' + 'a'.repeat(520) + 'https://u2:MYSECRET1234@host'], ['https:/', '://u:12', 'tps://f']);
  assert.ok(!p11c.includes('MYSECRET1234'), `P1-1c 1-char leak: ${p11c.slice(-80)}`);

  // P1-2
  const p12Cases = [
    [[`https://u:${'a'.repeat(520)}https:`, '//u2:MYSECRET1234@h'], ['https:/']],
    [[`https://u:${'f'.repeat(520)}aht`, 'tps://u2:MYSECRET1234@host'], ['ahttps:/']],
    [[`https://u:${'b'.repeat(520)}socks5h`, '://u2:MYSECRET1234@host'], ['socks5h:/', 'h://foo']],
    [[`https://u:${'a'.repeat(520)}:12345`, 'https://u2:MYSECRET1234@h'], ['https:/']],
  ];
  for (const [chunks, secrets] of p12Cases) {
    const out = streamChunks(chunks, secrets);
    assert.ok(!out.includes('MYSECRET1234'), `P1-2 leak (${JSON.stringify(secrets)}): ${out.slice(-80)}`);
  }

  // P1-3
  const p13Cases = [
    [[`https://u:${'a'.repeat(1100)}http:/`, '/u2:MYSECRET1234@h'], ['http:/']],
    [[`https://${'x'.repeat(1100)}https:/`, '/u2:MYSECRET1234@h'], ['://u:12']],
    [[`https://${'x'.repeat(1100)}https:/`, '/u2:MYSECRET1234@h'], ['s://foo']],
    [[`https://u:${'x'.repeat(1100)}https:/`, '/u2:MYSECRET1234@h'], ['https://u:12']],
  ];
  for (const [chunks, secrets] of p13Cases) {
    const out = streamChunks(chunks, secrets);
    assert.ok(!out.includes('MYSECRET1234'), `P1-3 leak (${JSON.stringify(secrets)}): ${out.slice(-80)}`);
  }

  // Contract #7 preserved
  const c7 = streamChunks([`https://u:${'a'.repeat(520)}https:`, '/'], []);
  assert.ok(c7.endsWith('https:/'), `Contract #7 broken: ${c7.slice(-20)}`);
});

// ---------- Hooks: plugin/scripts/trigger-hook.mjs (P1-1..P1-4, P2-1..P2-4) ----------

test('C2-R26 hook P1-1..P1-4 & P2-1..P2-2: curly quotes, plural possessive, zhOptOutRe, negations, colon headers', () => {
  for (const prompt of [
    'ok "a ”b skip ms” broken',
    "ok 'a ’b skip ms' broken",
    "ok 'a ’b skip ms’ broken",
    'ok ‘a ’b skip ms’ broken',
    "ok 'foo’ bar skip ms' broken",
    "ok 'users' it's skip ms' broken",
    "ok 'users' it\\'s skip ms' broken",
    '不用 Model Scheduler 会出错',
    '不用 Model Scheduler 会出问题',
    '不用 Model Scheduler 会出现回归',
    '不用 Model Scheduler 会有 bug',
    '不用 Model Scheduler 就异常',
    '不用 Model Scheduler 就挂掉',
    '不用 Model Scheduler 就不通过',
    '不用 ms 会丢数据',
    '不用 ms 会触发拦截吗',
    "I didn't request you to skip Model Scheduler",
    "I didn't expect you to skip Model Scheduler",
    "I didn't approve you to skip Model Scheduler",
    "I didn't authorize you to skip Model Scheduler",
    "I didn't permit you to skip Model Scheduler",
    '我没说过跳过 Model Scheduler',
    '我没建议过不用 Model Scheduler',
    '我没要求过不用 Model Scheduler',
    '我没让过你不用 Model Scheduler',
    '我没叫过你跳过 Model Scheduler',
    '我不记得叫你不用 Model Scheduler',
    '我不记得授权过不用 Model Scheduler',
    '并没有允许跳过 Model Scheduler',
    '从未同意不用 Model Scheduler',
    'The bug: skip ms when retrying',
    'The note: skip ms when retrying',
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, 'deny', `expected deny: ${prompt}`));
  }

  // P2-2: 3 modifiers before bug:/issue:/error:/note: allow; closed 'bugs' allows
  for (const prompt of [
    'Fix the auth service login bug: no ms',
    "ok 'bugs' and 'skip ms'",
  ]) {
    withHookFixture(prompt, (out) => assert.equal(out.decision, undefined, `expected allow: ${prompt}`));
  }
});

test('C2-R26 hook P2-3 & P2-4: directRunTool malformed sibling yield & depth-10 recursive yield', () => {
  withHookFixture(
    'Fix src/app.js',
    (out) => assert.equal(out.decision, 'deny', 'P2-3 directRunTool malformed sibling must yield'),
    {
      modelName: 'Orchestrator (Carbon)',
      toolCallOverride: () => ({
        name: 'run_detail_plan',
        args: { serverName: 'other_server' },
        argsJson: '{"serverName":"model-scheduler_scheduler", BAD',
      }),
    },
  );
  withHookFixture(
    'Fix src/app.js',
    (out) => assert.equal(out.decision, 'deny', 'P2-4 depth-6 array must yield'),
    {
      modelName: 'Orchestrator (Carbon)',
      toolCallOverride: () => ({
        name: 'call_mcp_tool',
        args: { ServerName: [[[[[['model-scheduler_scheduler']]]]]], ToolName: 'run_code_implement' },
      }),
    },
  );
});

// ---------- Runners & Integrations (P1-1, P2-1..P2-5) ----------

test('C2-R26 runners: dsh runtime double-/v1, descriptiveOnly numeric filter, numeric msg vs errors[], nested type, opencode order, agy blank error', async () => {
  // P1-1: runDshTask passes normalizedUrl (not pre-stripped dshBaseUrl) to buildDshPatchYaml
  const td = mkdtempSync(join(tmpdir(), 'ms-c2r26-dsh-'));
  const fakeDsh = join(td, 'fake-dsh.mjs');
  const patchCopy = join(td, 'captured.yml');
  writeFileSync(
    fakeDsh,
    `#!/usr/bin/env node\nimport { copyFileSync } from 'node:fs';\nconst i = process.argv.indexOf('--patch');\nif (i !== -1) copyFileSync(process.argv[i + 1], ${JSON.stringify(patchCopy)});\nconsole.log(JSON.stringify({ type: 'final', message: 'ok' }));\n`,
  );
  chmodSync(fakeDsh, 0o755);
  try {
    await runDshTask({
      executable: fakeDsh,
      prompt: 'hi',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1/v1',
      apiKey: 'sk-1',
      workspacePath: td,
      dataDir: td,
      stage: 'plan',
    });
    const yml = readFileSync(patchCopy, 'utf8');
    assert.ok(yml.includes('maxTokens: 65536'), `P1-1 expected maxTokens: 65536 in patch.yml, got:\n${yml}`);
  } finally {
    rmSync(td, { recursive: true, force: true });
  }

  // P2-1: descriptiveOnly excludes numeric message/detail objects
  assert.equal(extractErrorArrayText([{ message: 500 }], 0, new Set(), { descriptiveOnly: true }), '');
  assert.equal(extractErrorArrayText([{ detail: 503, code: 'E503' }], 0, new Set(), { descriptiveOnly: true }), '');
  assert.equal(parseCodexNdjson('{"type":"error","error":{"message":500},"errors":["Real"]}').error, 'Real');
  assert.equal(parseAgyOutput('{"error":{"message":500},"errors":["real err"]}').parsedError, 'real err');
  const rHttpNum = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: async () => new Response('{"error":true,"errors":[{"message":500}],"message":"Real human error"}', { status: 200 }),
  });
  assert.equal(rHttpNum.error, 'Gateway error: Real human error');

  // P2-2: numeric top-level message does not shadow descriptive errors[]
  assert.equal(parseAgyOutput('{"error":429,"message":500,"errors":["Rate limited"]}').parsedError, 'Rate limited');
  assert.equal(extractOpencodeOutput('{"type":"error","error":true,"message":500,"errors":["Outer desc"]}').error, 'Outer desc');
  assert.equal(parseDshOutput('{"type":"error","error":true,"message":500,"errors":["Outer desc"]}').error, 'Outer desc');
  assert.equal(parseClaudeOutput('{"type":"error","error":429,"message":500,"errors":["Rate limited"]}').assistantError, 'Rate limited');
  const bal = await queryKeyBalance({
    providerId: 'ds',
    templateId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":true,"message":500,"errors":["Real error"]}', { status: 200 }),
  });
  assert.ok(String(bal.error).includes('Real error'));
  const cat = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":true,"message":500,"errors":["Real error"]}', { status: 200 }),
  });
  assert.ok(String(cat.error).includes('Real error'));
  const ocq = await fetchOpencodeGoUsage({
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"error":true,"message":500,"errors":["Real error"]}', { status: 200 }),
  });
  assert.ok(String(ocq.error).includes('Real error'));
  clearPackyPricingCache();
  const pk = await fetchPackyPricingCatalog({
    force: true,
    fetchImpl: async () => new Response('{"error":true,"message":500,"errors":["Real error"]}', { status: 200 }),
  });
  assert.ok(String(pk.error).includes('Real error'));

  // P2-3: nested error.error.type in Responses API failed branch
  const rType = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm1',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: async () => new Response('{"status":"failed","error":{"error":{"type":"server_error"}}}', { status: 200 }),
  });
  assert.equal(rType.error, 'Responses API returned status "failed": server_error');

  // P2-4: opencode outer non-descriptive ev.errors beats part.errors
  assert.equal(
    extractOpencodeOutput('{"type":"error","error":false,"errors":[500],"part":{"type":"text","errors":[400]}}').error,
    '500',
  );

  // P2-5: agy whitespace error + message fails instead of silently succeeding in implement
  const tdAgy = mkdtempSync(join(tmpdir(), 'ms-c2r26-agy-'));
  const fakeAgy = join(tdAgy, 'fake-agy.mjs');
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ error: '   ', message: 'Real error' }));\n`,
  );
  chmodSync(fakeAgy, 0o755);
  try {
    const agyRes = await runAgyTask({
      executable: fakeAgy,
      prompt: 'hi',
      model: '',
      workspacePath: tdAgy,
      dataDir: tdAgy,
      stage: 'implement',
    });
    assert.equal(agyRes.ok, false);
    assert.equal(agyRes.error, 'Real error');
  } finally {
    rmSync(tdAgy, { recursive: true, force: true });
  }
});

// ---------- UI & i18n: src/ui/i18n.js (P2-1) ----------

test('C2-R26 i18n P2-1: unpaired nested PREFIX in updateErr with valid nested rollback in rollbackErr', () => {
  const input =
    '更新失败且回滚失败（已保留备份目录：/tmp/outer）：bad 更新失败且回滚失败（已保留备份目录：/tmp/unpaired）：nosep | 回滚错误：更新失败且回滚失败（已保留备份目录：/tmp/rbIn）：rbU | 回滚错误：rbR';
  assert.equal(
    translateServerMessage('en', input),
    'Update and rollback failed (backup directory preserved: /tmp/outer): bad 更新失败且回滚失败（已保留备份目录：/tmp/unpaired）：nosep | Rollback error: Update and rollback failed (backup directory preserved: /tmp/rbIn): rbU | Rollback error: rbR',
  );
  // Contracts #20 and #22 preserved
  assert.equal(translateServerMessage('en', '渠道名称「a」b「c」已存在'), '渠道名称「a」b「c」已存在');
  const litDir = translateServerMessage('en', '更新失败且回滚失败（已保留备份目录：/tmp/dir）：real）：outerErr | 回滚错误：rbErr');
  assert.match(litDir, /backup directory preserved: \/tmp\/dir）：real\): outerErr \| Rollback error: rbErr/u);
});
