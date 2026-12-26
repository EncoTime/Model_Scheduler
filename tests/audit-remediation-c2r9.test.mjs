import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { matchQuotaGroup } from '../src/server/agy-quota.mjs';
import { queryKeyBalance, queryNewApiSystemBalance } from '../src/server/balance.mjs';
import { fetchHttpModels, parseAgyModelsOutput, verifyAuthenticatedKeyEndpoint } from '../src/server/catalog.mjs';
import { fetchWithRetry } from '../src/server/net-retry.mjs';
import { fetchOpencodeGoUsage } from '../src/server/opencode-quota.mjs';
import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { parseAgyOutput, runAgyTask } from '../src/server/runners/agy-runner.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { parseCodexNdjson, runCodexTask } from '../src/server/runners/codex-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { extractOpencodeOutput, runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { parseSafeHttpUrl } from '../src/server/store.mjs';
import { decodeSkillFrontmatterDescription } from '../src/server/triggers.mjs';
import { formatQuotaWindowI18n } from '../src/ui/i18n.js';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

test('C2-R9 core P0-1, P1-1 & P2-1..P2-2: redactor complete-secret hold, generator retry headers, Teredo SSRF', async () => {
  // P0-1: complete known secrets must never leak when genericHold slices trailing chars
  for (const secret of [
    'my_custom_api_token_12345s',
    'vendor_key_99887766h',
    'MY_CUSTOM_API_TOKEN_12345S',
    'sk-test/a+b=c\\d"e\nf',
  ]) {
    const r = createDeltaRedactor([secret]);
    const streamed = r.write('key=' + secret) + r.write(' end') + r.flush();
    assert.equal(streamed, redactSecrets('key=' + secret + ' end', [secret]));
    assert.ok(!streamed.includes(secret), `leaked secret ${secret}: ${streamed}`);
  }
  const urlSecret = 'tok_zzzzzzzzzzs';
  const ru = createDeltaRedactor([urlSecret]);
  const urlOut = ru.write(`https://${'h'.repeat(40)}${urlSecret}/path`) + ru.flush();
  assert.ok(!urlOut.includes(urlSecret), `url_authority_pre_colon leaked: ${urlOut}`);

  // P1-1: single-use generator headers survive retries and keep redirect:'error'
  function* authGen() {
    yield ['Authorization', 'Bearer secret-token-123'];
  }
  const attempts = [];
  await fetchWithRetry('https://example.com/api', {
    headers: authGen(),
    maxRetries: 1,
    baseDelayMs: 1,
    fetchImpl: async (_url, init) => {
      attempts.push({ redirect: init.redirect, headers: init.headers });
      return attempts.length === 1 ? new Response('busy', { status: 503 }) : new Response('ok', { status: 200 });
    },
  });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].redirect, 'error');
  assert.equal(attempts[1].redirect, 'error');
  assert.equal(attempts[1].headers.length, 1);

  // P2-2: Teredo IPv6 metadata blocked
  assert.equal(parseSafeHttpUrl('http://[2001:0000:4136:e378:8000:63bf:5601:5601]/'), null);
  assert.equal(parseSafeHttpUrl('http://[2001:0000:0000:0000:0000:0000:9b9b:9b37]/'), null);
});

test('C2-R9 runners, catalog, balance, agy-quota & opencode-quota P1-1..P1-8 & P2-1..P2-6', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ms-run-c2r9-'));
  try {
    // P1-1: claude pre-error assistant text + error + whitespace result must NOT swallow error
    const clBin = join(work, 'cl.mjs');
    writeFileSync(
      clBin,
      [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working...' }] } }),
        JSON.stringify({ type: 'error', message: 'Upstream 500 error' }),
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '   ' }),
      ]
        .map((l) => `console.log(${JSON.stringify(l)});`)
        .join('\n'),
      'utf8',
    );
    const clRes = await runClaudeTask({ executable: clBin, prompt: 'p', model: 'm', apiKey: 'k', workspacePath: work, dataDir: work, stage: 'implement' });
    assert.equal(clRes.ok, false);
    assert.ok(clRes.error.includes('Upstream 500 error'));

    // P1-2: codex pre-error agent_message + error + bare turn.completed must NOT swallow error
    const cxBin = join(work, 'cx.mjs');
    writeFileSync(
      cxBin,
      [
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Step 1 done' } }),
        JSON.stringify({ type: 'error', message: 'Upstream 500 error' }),
        JSON.stringify({ type: 'turn.completed' }),
      ]
        .map((l) => `console.log(${JSON.stringify(l)});`)
        .join('\n'),
      'utf8',
    );
    const cxRes = await runCodexTask({ executable: cxBin, prompt: 'p', model: 'm', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test-1234', workspacePath: work, dataDir: work, stage: 'implement' });
    assert.equal(cxRes.ok, false);
    assert.ok(cxRes.error.includes('Upstream 500 error'));

    // P1-4: agy exit-0 {error:true,message} and {errors:[...]}
    const agyBin = join(work, 'agy.mjs');
    writeFileSync(agyBin, 'console.log(JSON.stringify({error:true,message:"Fatal auth failure"}));\n', 'utf8');
    const agyRes = await runAgyTask({ executable: agyBin, prompt: 'p', model: 'm', workspacePath: work, dataDir: work, stage: 'implement' });
    assert.equal(agyRes.ok, false);
    assert.ok(agyRes.error.includes('Fatal auth failure'));

    // P2-3: opencode retry errors[] beats empty type
    const ocBin = join(work, 'oc.mjs');
    writeFileSync(ocBin, 'console.log(JSON.stringify({type:"retry",attempt:3,error:{type:"none",message:"   "},errors:["Upstream 502 from pool"]}));\n', 'utf8');
    const ocRes = await runOpencodeTask({ executable: ocBin, prompt: 'p', model: 'm', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(ocRes.ok, false);
    assert.ok(ocRes.error.includes('Upstream 502 from pool'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // P1-3: codex ev.error on response.completed & item.completed
  assert.ok(
    parseCodexNdjson(
      '{"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1,"output_tokens":2}},"error":{"type":"api_error","message":"Stream corrupted"}}',
    ).error.includes('Stream corrupted'),
  );
  assert.ok(
    parseCodexNdjson(
      '{"type":"item.completed","item":{"type":"agent_message","text":"partial"},"error":{"type":"rate_limit_error","message":"Rate limited"}}',
    ).error.includes('Rate limited'),
  );

  // P1-4 & P2-3: agy errors[]
  assert.equal(parseAgyOutput('{"errors":["Quota exceeded"]}').parsedError, 'Quota exceeded');
  assert.equal(parseAgyOutput('{"event":"result","result":{"status":"ERROR","error":{"type":"api_error","message":"   "},"errors":["Quota limit 100%"]}}').parsedError, 'Quota limit 100%');
  assert.equal(parseClaudeOutput('{"type":"error","error":{"type":"rate_limit_error","message":"   "},"errors":["Retry after 60s"]}').assistantError, 'Retry after 60s');
  assert.equal(parseDshOutput('{"type":"error","error":{"type":"api_error","message":"   "},"errors":["Token expired"]}').error, 'Token expired');
  assert.equal(extractOpencodeOutput('{"type":"error","error":{"type":"api_error","message":"   "},"errors":["Pool exhausted"]}').error, 'Pool exhausted');

  // P1-5: dsh empty ev.result/ev.text fallback & result string ev.message
  assert.equal(parseDshOutput('{"type":"final","result":"","text":"real final text"}').text, 'real final text');
  assert.equal(parseDshOutput('{"type":"assistant","text":"","message":{"role":"assistant","content":[{"type":"text","text":"real assistant text"}]}}').text, 'real assistant text');
  assert.equal(parseDshOutput('{"type":"result","message":"real result msg"}').text, 'real result msg');

  // P1-6 & P2-6: catalog status:error/failed, benign type:ok, residual noise lines
  const catErr = await fetchHttpModels({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-1234',
    wireApi: 'chat',
    fetchImpl: async () => new Response(JSON.stringify({ status: 'error', message: 'Invalid API key' }), { status: 200 }),
  });
  assert.equal(catErr.ok, false);
  const catOkType = await fetchHttpModels({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-1234',
    wireApi: 'chat',
    fetchImpl: async () => new Response(JSON.stringify({ error: { type: 'ok', message: '' }, data: [] }), { status: 200 }),
  });
  assert.equal(catOkType.ok, true);
  const vFailed = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-test-1234',
    provider: { id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' },
    fetchImpl: async () => new Response(JSON.stringify({ status: 'failed', message: 'Invalid key' }), { status: 200 }),
  });
  assert.equal(vFailed.ok, false);
  assert.deepEqual(
    parseAgyModelsOutput(
      'Gateway timeout\nRequest entity too large\nSSL certificate problem\nDNS resolution failed\nNot found\nConflict\nNo active session\nInvalid request\nInvalid argument\nEndpoint not found\nRetry limit exceeded\nServer error\nUnknown error\nUnexpected error\nConnection closed\nSocket hang up\nProxy error\nECONNREFUSED\nENOTFOUND\nETIMEDOUT\nPERMISSION_DENIED\nRESOURCE_EXHAUSTED\nDEADLINE_EXCEEDED\nUNAVAILABLE\nSession invalidated\nAccount disabled\nAccount banned\nBalance insufficient\nCredit exhausted\nUpstream error\nTemporary failure\nTry again later\nRun agy login\ngoogleapis: nope\ngemini-2.5-pro',
    ),
    ['gemini-2.5-pro'],
  );

  // P1-7 & P1-8 & P2-2: balance.mjs
  const relayFail = await queryKeyBalance({
    providerId: 'relay',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test-123456',
    fetchImpl: async (url) =>
      String(url).includes('/api/user/self')
        ? new Response(JSON.stringify({ success: false, message: 'unauthorized', data: { quota: 0 } }), { status: 200 })
        : new Response('not found', { status: 404 }),
  });
  assert.equal(relayFail.ok, false);
  const sysCodeFalse = await queryNewApiSystemBalance({
    consoleUrl: 'https://example.com',
    systemAccessToken: 'sys-token-1234567890',
    userId: '1',
    fetchImpl: async () => new Response(JSON.stringify({ code: false, message: 'unauthorized', data: { quota: 0 } }), { status: 200 }),
  });
  assert.equal(sysCodeFalse.ok, false);

  let packyCalls = 0;
  const pkAuthFail = await queryKeyBalance({
    providerId: 'packy',
    templateId: 'packycode',
    tokenGroup: 'deepseek-sale',
    baseUrl: 'https://cf.api.fan/v1',
    apiKey: 'sk-pk-1234567890',
    fetchImpl: async () => {
      packyCalls++;
      return new Response(JSON.stringify({ code: false, message: 'Invalid API key / unauthorized' }), { status: 200 });
    },
  });
  assert.equal(pkAuthFail.errorCode, 'auth_failed');
  assert.equal(packyCalls, 1);

  const orCorrupt = await queryKeyBalance({
    providerId: 'openrouter',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test-1234567890',
    fetchImpl: async (url) =>
      String(url).includes('/auth/key')
        ? new Response('not found', { status: 404 })
        : new Response(JSON.stringify({ data: { total_credits: 100, total_usage: 'corrupt' } }), { status: 200 }),
  });
  assert.equal(orCorrupt.ok, false);

  const relayNeg = await queryKeyBalance({
    providerId: 'relay',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test-123456',
    fetchImpl: async (url) =>
      String(url).includes('/billing/subscription')
        ? new Response(JSON.stringify({ hard_limit_usd: -5 }), { status: 200 })
        : new Response('not found', { status: 404 }),
  });
  assert.equal(relayNeg.ok, false);

  // P2-4: http Responses status:'failed' preserves outer parsed.message
  const httpRespMsg = await runHttpTask({
    prompt: 'hi',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    apiKey: 'sk-test-1234',
    fetchImpl: async () => new Response(JSON.stringify({ status: 'failed', error: { type: 'api_error', message: '   ' }, message: 'Real upstream failure' }), { status: 200 }),
  });
  assert.equal(httpRespMsg.ok, false);
  assert.ok(httpRespMsg.error.includes('Real upstream failure'));

  // P2-1: agy-quota non-Gemini flash/pro models return null
  const gemGroups = [
    { group: 'Gemini Flash', windows: [], minRemainingPercent: 50 },
    { group: 'Gemini Pro', windows: [], minRemainingPercent: 50 },
  ];
  for (const m of ['sonar-pro', 'solar-pro', 'phi-4-flash', 'nemotron-flash', 'longcat-2.5-flash', 'gemma-3-pro']) {
    assert.equal(matchQuotaGroup(gemGroups, m), null, m);
  }

  // P2-5: opencode-quota HTTP 200 error detail preserved
  const ocUsageErr = await fetchOpencodeGoUsage({
    apiKey: 'oc_sk_test_123456',
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Subscription expired' } }), { status: 200 }),
  });
  assert.equal(ocUsageErr.ok, false);
  assert.ok(ocUsageErr.error.includes('Subscription expired'));
});

test('C2-R9 UI & i18n P1-1 & P2-1..P2-5', () => {
  const appJs = readUiAppSourceSync();
  assert.ok(appJs.includes('const canApplyPackyCatalog = Boolean(res.packyCatalog) && packySeq === uiState.packyCatalogReqSeq;'));
  assert.ok(appJs.includes('cooldownClearReqSeqByProvider: Object.create(null)'));
  assert.ok(appJs.includes('cooldownClearCompletedByProvider: Object.create(null)'));
  assert.ok(appJs.includes('.map((g) => ({ ...g, id: g.id.trim() }))'));
  for (const w of ['2-week', '2 week', 'two-week', 'semi-weekly', 'tri-weekly', 'multi-week', 'non-weekly', '2-weekly', '4_week']) {
    assert.equal(formatQuotaWindowI18n('en', w), w, w);
  }
  assert.equal(formatQuotaWindowI18n('en', 'weekly'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
});

test('C2-R9 trigger-hook & triggers.mjs P1-1..P1-4 & P2-1..P2-4', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hook-c2r9-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  const artDir = join(wsDir, 'artifacts');
  try {
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(wsDir, 'src'), { recursive: true });
    mkdirSync(artDir, { recursive: true });
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({
        triggerMode: 'global',
        orchestratorYield: { keywords: true, global: true },
        providers: { agy: { id: 'agy', kind: 'subscription', cli: 'agy', enabled: true, defaultModel: 'gemini-2.5-pro' } },
        routing: { implement: [{ id: 's1', providerId: 'agy', model: 'gemini-2.5-pro', enabled: true, runner: 'auto' }] },
      }),
    );
    const runHook = (payload) => {
      const out = execFileSync(process.execPath, ['plugin/scripts/trigger-hook.mjs'], {
        input: JSON.stringify({ hookEventName: 'PreToolUse', workspacePaths: [wsDir], ...payload }),
        env: { ...process.env, PLUGIN_DATA: dataDir, MODEL_SCHEDULER_DATA_DIR: dataDir, MODEL_SCHEDULER_DISABLE_HOOKS: '', MODEL_SCHEDULER_DEPTH: '' },
        encoding: 'utf8',
      });
      return JSON.parse(out.trim() || '{}');
    };
    const checkOpt = (prompt) => {
      const tp = join(dir, `opt-${Math.random().toString(36).slice(2)}.jsonl`);
      writeFileSync(tp, JSON.stringify({ type: 'USER_INPUT', content: prompt }));
      return runHook({
        toolCall: { name: 'edit_file', args: { Path: join(wsDir, 'src/a.js') } },
        transcriptPath: tp,
        lastUserInput: prompt,
        modelName: 'gemini-4-hydrogen-high',
      });
    };

    // P1-1 & P2-2: natural EN opt-outs allowed
    for (const p of [
      "Don't call Model Scheduler",
      'Do not call Model Scheduler',
      "Don't execute Model Scheduler",
      'Bypass Model Scheduler this turn',
      'Disable Model Scheduler completely',
      'Ignore Model Scheduler altogether',
      'Without executing Model Scheduler',
      "Avoid Model Scheduler's overhead",
      "Don't bother with Model Scheduler",
      'Refrain from using Model Scheduler',
      'No need to use Model Scheduler here',
      'Edit directly instead of using Model Scheduler',
      'Edit directly rather than using Model Scheduler',
      'Avoid the overhead of Model Scheduler',
    ]) {
      assert.equal(checkOpt(p).decision ?? 'allow', 'allow', `should allow: ${p}`);
    }

    // P1-2, P1-3, P2-1 & P2-3: compound ZH, standalone EN negations, 确认 question, 修复 hook：
    for (const p of [
      '别同时跳过 Model Scheduler',
      '不要同时不用三模型',
      '不要一并跳过 Model Scheduler',
      '不要一起跳过 Model Scheduler',
      '不要一边改一边跳过 Model Scheduler',
      'Under no circumstances bypass Model Scheduler',
      'In no case skip Model Scheduler',
      'By no means disable Model Scheduler',
      'Under no circumstances should you bypass Model Scheduler',
      'You must under no circumstances skip Model Scheduler',
      'Do not, really, bypass Model Scheduler',
      '确认不用 Model Scheduler 吗？',
      '修复 hook：不用 Model Scheduler',
    ]) {
      assert.equal(checkOpt(p).decision, 'deny', `should deny: ${p}`);
    }

    // P2-4: circular symlink inside in-workspace artifactDirectoryPath returns allow
    if (process.platform !== 'win32') {
      const artLoop = join(artDir, 'artloop.md');
      symlinkSync(artLoop, artLoop);
      const tp = join(dir, 'art.jsonl');
      writeFileSync(tp, JSON.stringify({ type: 'USER_INPUT', content: 'Write artifact' }));
      assert.equal(
        runHook({
          toolCall: { name: 'write_file', args: { Path: artLoop } },
          artifactDirectoryPath: artDir,
          transcriptPath: tp,
          modelName: 'gemini-4-hydrogen-high',
        }).decision ?? 'allow',
        'allow',
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // P1-4: inline YAML # comment on empty description:
  assert.equal(decodeSkillFrontmatterDescription('---\nname: x\ndescription: #comment\n---\n'), '');
  assert.equal(
    decodeSkillFrontmatterDescription('---\nname: tri-model-workflow\ndescription: # inline comment\n  "Trigger ONLY when"\n---\n'),
    'Trigger ONLY when',
  );
});
