import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { matchQuotaGroup } from '../src/server/agy-quota.mjs';
import { queryKeyBalance, queryNewApiSystemBalance } from '../src/server/balance.mjs';
import { parseAgyModelsOutput, verifyAuthenticatedKeyEndpoint } from '../src/server/catalog.mjs';
import { isNativePostinstallStub } from '../src/server/cli-manager.mjs';
import { fetchWithRetry } from '../src/server/net-retry.mjs';
import { parseAgyOutput, runAgyTask } from '../src/server/runners/agy-runner.mjs';
import { extractErrorArrayText, hasMeaningfulErrorValue } from '../src/server/runners/base.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { parseCodexNdjson, runCodexTask } from '../src/server/runners/codex-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { extractOpencodeOutput, runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { parseSafeHttpUrl } from '../src/server/store.mjs';
import { decodeSkillFrontmatterDescription, skillFrontmatterIncludesPhrase } from '../src/server/triggers.mjs';
import { createZipBuffer, extractZipBuffer } from '../src/server/zip-util.mjs';
import { formatQuotaWindowI18n, translateServerMessage } from '../src/ui/i18n.js';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

test('C2-R8 core P1-1 & P2-3..P2-4: 6to4 compressed a9fe::, Set/generator headers, zip CONIN$/dot', async () => {
  // P1-1: compressed 6to4 169.254.0.0/112
  for (const url of [
    'http://[2002:a9fe::]/latest/meta-data',
    'http://[2002:a9fe:0000::]/latest/meta-data',
    'http://[2002:a9fe:0000:0000:0000:0000:0000:0001]/',
    'http://[2002:A9FE:0::1]/',
  ]) {
    assert.equal(parseSafeHttpUrl(url), null, `should block ${url}`);
  }
  assert.ok(parseSafeHttpUrl('http://[2002:0102:0304::]/'));

  // P2-3: Set & generator iterables force redirect:'error' and stay intact for fetchImpl
  function* genHeaders() {
    yield ['Proxy-Authorization', 'Basic abc'];
  }
  for (const headers of [new Set([['Cookie', 'sid=secret']]), genHeaders()]) {
    let seenRedirect = null;
    let seenHeadersCount = 0;
    await fetchWithRetry('https://example.com/api', {
      headers,
      fetchImpl: async (_url, init) => {
        seenRedirect = init.redirect;
        seenHeadersCount = Array.isArray(init.headers) ? init.headers.length : 0;
        return new Response('ok', { status: 200 });
      },
    });
    assert.equal(seenRedirect, 'error');
    assert.equal(seenHeadersCount, 1);
  }

  // P2-4: zip-util rejects CONIN$, CONOUT$, and a/./b.txt
  const work = mkdtempSync(join(tmpdir(), 'ms-zip-c2r8-'));
  try {
    for (const badName of ['CONIN$', 'CONOUT$', 'sub/conin$.txt']) {
      const zipBuf = createZipBuffer([{ name: badName, data: Buffer.from('x') }]);
      await assert.rejects(() => extractZipBuffer(zipBuf, work));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('C2-R8 runners, catalog, balance, agy-quota & cli-manager P1-1..P1-6 & P2-1..P2-10', async () => {
  // P1-6 & P2-1: base.mjs typed empty error & extractErrorArrayText
  assert.equal(hasMeaningfulErrorValue({ type: 'api_error', message: '   ' }), true);
  assert.equal(hasMeaningfulErrorValue({ type: 'none', message: '   ' }), false);
  assert.equal(extractErrorArrayText([{ type: 'none', message: '   ' }]), '');
  const circ = { foo: 1 };
  circ.self = circ;
  assert.doesNotThrow(() => extractErrorArrayText([circ]));

  // P1-1 & P1-2: claude & codex empty result / turn.completed do not clear prior error
  const work = mkdtempSync(join(tmpdir(), 'ms-run-c2r8-'));
  try {
    const clBin = join(work, 'cl.mjs');
    writeFileSync(
      clBin,
      'console.log(JSON.stringify({type:"error",message:"Upstream 500 error"}));\nconsole.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"   "}));\n',
      'utf8',
    );
    const clRes = await runClaudeTask({ executable: clBin, prompt: 'p', model: 'm', apiKey: 'k', workspacePath: work, dataDir: work, stage: 'implement' });
    assert.equal(clRes.ok, false);
    assert.ok(clRes.error.includes('Upstream 500 error'));

    const cxBin = join(work, 'cx.mjs');
    writeFileSync(
      cxBin,
      'console.log(JSON.stringify({type:"error",message:"Upstream 500 error"}));\nconsole.log(JSON.stringify({type:"turn.completed"}));\n',
      'utf8',
    );
    const cxRes = await runCodexTask({ executable: cxBin, prompt: 'p', model: 'm', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test-1234', workspacePath: work, dataDir: work, stage: 'implement' });
    assert.equal(cxRes.ok, false);
    assert.ok(cxRes.error.includes('Upstream 500 error'));

    // P2-2: opencode extractRetryInfo checks outer message before errObj.type
    const ocRetryBin = join(work, 'oc.mjs');
    writeFileSync(ocRetryBin, 'console.log(JSON.stringify({type:"retry",attempt:3,error:{type:"none",message:"   "},message:"Upstream 503"}));\n', 'utf8');
    const ocRes = await runOpencodeTask({ executable: ocRetryBin, prompt: 'p', model: 'm', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(ocRes.ok, false);
    assert.ok(ocRes.error.includes('Upstream 503'));
    assert.ok(!ocRes.error.includes('none'));

    // P2-10: 0-byte POSIX executable is stub
    const zeroPosix = join(work, 'opencode');
    writeFileSync(zeroPosix, '');
    assert.equal(isNativePostinstallStub(zeroPosix, 'darwin'), true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // P2-3: agy & claude never emit literal "none"
  assert.notEqual(parseAgyOutput('{"event":"error","error":{"type":"none","message":"   "}}').parsedError, 'none');
  assert.notEqual(parseClaudeOutput('{"type":"error","error":{"type":"none","message":"   "}}').assistantError, 'none');

  // P1-3: verifyAuthenticatedKeyEndpoint catches typed empty & status:'error'
  for (const body of [
    { error: { type: 'invalid_api_key', message: '' } },
    { error: { type: 'unauthorized', message: '   ' } },
    { status: 'error', message: 'bad key' },
  ]) {
    const v = await verifyAuthenticatedKeyEndpoint({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-test-1234',
      provider: { id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' },
      fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }),
    });
    assert.equal(v.checked, true);
    assert.equal(v.ok, false);
  }

  // P1-4, P1-5 & P2-5: dsh extractDshText(0), empty ev.message fallback, assistant ev.message
  assert.equal(
    parseDshOutput('{"type":"error","error":{"code":0,"extra":true,"message":"   "},"message":"Real error message"}').error,
    'Real error message',
  );
  assert.equal(parseDshOutput('{"type":"final","message":{},"result":"real output"}').text, 'real output');
  assert.equal(
    parseDshOutput('{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"assistant hi"}]}}').text,
    'assistant hi',
  );

  // P1-6: opencode & agy & http do not suppress api_error with blank message
  assert.ok(extractOpencodeOutput('{"type":"text","part":{"text":"ok"},"error":{"type":"api_error","message":"   "}}').error.includes('api_error'));
  assert.ok(parseAgyOutput('{"event":"result","result":{"status":"SUCCESS","response":"hi","error":{"type":"api_error","message":"   "}}}').parsedError.includes('api_error'));
  const httpTypedErr = await runHttpTask({
    prompt: 'hi',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'chat',
    apiKey: 'sk-test-1234',
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: '' } }], error: { type: 'api_error', message: '   ' } }), { status: 200 }),
  });
  assert.equal(httpTypedErr.ok, false);
  assert.ok(httpTypedErr.error.includes('api_error'));

  // P2-6: Responses status:'failed' with empty error:{} gets HTTP_200_TERMINAL
  const respEmptyErr = await runHttpTask({
    prompt: 'hi',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    apiKey: 'sk-test-1234',
    fetchImpl: async () => new Response(JSON.stringify({ status: 'failed', error: {} }), { status: 200 }),
  });
  assert.equal(respEmptyErr.ok, false);
  assert.equal(respEmptyErr.code, 'HTTP_200_TERMINAL');

  // P2-4: catalog residual noise lines
  assert.deepEqual(
    parseAgyModelsOutput(
      'Quota limit reached\nService overloaded\nBad gateway\nInternal server error\nInvalid token\nAPI key expired\nAccount suspended\nPayment required\nToo many requests\nHTTP/1.1 401\n401: Unauthorized\ngoogleapi: Error 403: Permission denied\nLogin expired\nBilling not enabled\nDeadline exceeded\nFatal error: crash\nEOF\ngemini-2.5-pro',
    ),
    ['gemini-2.5-pro'],
  );

  // P2-7: OpenRouter 404+200 malformed & 400+500
  const orMalformed = await queryKeyBalance({
    providerId: 'openrouter',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test-1234567890',
    fetchImpl: async (url) =>
      String(url).includes('/auth/key')
        ? new Response('not found', { status: 404 })
        : new Response(JSON.stringify({ data: { total_credits: 'bad' } }), { status: 200 }),
  });
  assert.equal(orMalformed.errorCode, 'query_failed');
  assert.notEqual(orMalformed.error, 'HTTP 200');

  const or400500 = await queryKeyBalance({
    providerId: 'openrouter',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test-1234567890',
    fetchImpl: async (url) =>
      String(url).includes('/auth/key') ? new Response('bad', { status: 400 }) : new Response('err', { status: 500 }),
  });
  assert.equal(or400500.status, 500);

  // P2-8: queryNewApiSystemBalance rejects success:false
  const sysFail = await queryNewApiSystemBalance({
    consoleUrl: 'https://example.com',
    systemAccessToken: 'sys-token-1234567890',
    userId: '1',
    fetchImpl: async () => new Response(JSON.stringify({ success: false, message: 'unauthorized', data: { quota: 0 } }), { status: 200 }),
  });
  assert.equal(sysFail.ok, false);
  assert.equal(sysFail.errorCode, 'auth_failed');

  // P2-9: agy-quota non-Gemini flash/pro models return null
  const geminiGroups = [
    { group: 'Gemini Flash', windows: [], minRemainingPercent: 50 },
    { group: 'Gemini Pro', windows: [], minRemainingPercent: 50 },
  ];
  for (const m of ['hy4-flash', 'step-5-flash', 'doubao-1.5-pro']) {
    assert.equal(matchQuotaGroup(geminiGroups, m), null, `${m} must not match Gemini bucket`);
  }
});

test('C2-R8 UI & i18n P1-1, P1-2 & P2-1..P2-4', () => {
  // P1-1: all uiState.data.cooldowns assignments use filterStaleIncomingCooldowns or nextCooldowns
  const appJs = readUiAppSourceSync();
  const rawAssigns = appJs.match(/uiState\.data\.cooldowns\s*=\s*res\.cooldowns/g) || [];
  assert.equal(rawAssigns.length, 0);
  assert.ok(appJs.includes('function getValidPackyGroups('));
  assert.ok(appJs.includes('Object.hasOwn(EFFORT_LABEL_KEYS, norm)'));
  assert.ok(appJs.includes('Object.hasOwn(EFFORT_BADGE_LABELS, norm)'));

  // P1-2: multiline messages preserve preceding lines
  assert.ok(translateServerMessage('en', 'step 1\n触发词不能为空\nAnother update is already running').includes('step 1'));
  assert.ok(translateServerMessage('zh', 'step 1\nAnother update is already running').includes('step 1'));
  assert.ok(
    translateServerMessage('en', 'line1\n更新失败且回滚失败（已保留备份目录：/tmp/b1）：日志目录必须为空 | 回滚错误：下载更新包失败').includes('line1'),
  );

  // P2-2: bi-weekly is not Weekly Limit
  assert.equal(formatQuotaWindowI18n('en', 'bi-weekly'), 'bi-weekly');

  // P2-3: empty-tail rollback & dangling punctuation
  assert.ok(!translateServerMessage('en', 'Logger reconfiguration failed:   ').endsWith(':'));
  assert.ok(!translateServerMessage('en', '提示：更新后同步自定义触发词失败（），请在“触发词”页重新保存一次').includes('()'));
  assert.ok(
    translateServerMessage('en', '更新失败且回滚失败（已保留备份目录：/tmp/b1）：   | 回滚错误：').includes('/tmp/b1'),
  );
});

test('C2-R8 trigger-hook & triggers.mjs P1-1..P1-5 & P2-1..P2-3', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hook-c2r8-'));
  const dataDir = join(dir, 'data');
  const wsReal = join(dir, 'ws-real');
  const wsLink = join(dir, 'ws-link');
  try {
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(wsReal, 'src'), { recursive: true });
    mkdirSync(join(wsReal, 'docs'), { recursive: true });
    symlinkSync(wsReal, wsLink);
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({
        triggerMode: 'global',
        orchestratorYield: { keywords: true, global: true },
        providers: { agy: { id: 'agy', kind: 'subscription', cli: 'agy', enabled: true, defaultModel: 'gemini-2.5-pro' } },
        routing: { implement: [{ id: 's1', providerId: 'agy', model: 'gemini-2.5-pro', enabled: true, runner: 'auto' }] },
      }),
    );
    const runHook = (payload, ws = wsReal) => {
      const out = execFileSync(process.execPath, ['plugin/scripts/trigger-hook.mjs'], {
        input: JSON.stringify({ hookEventName: 'PreToolUse', workspacePaths: [ws], ...payload }),
        env: { ...process.env, PLUGIN_DATA: dataDir, MODEL_SCHEDULER_DATA_DIR: dataDir, MODEL_SCHEDULER_DISABLE_HOOKS: '', MODEL_SCHEDULER_DEPTH: '' },
        encoding: 'utf8',
      });
      return JSON.parse(out.trim() || '{}');
    };
    const checkOpt = (prompt) => {
      const tp = join(dir, `opt-${Math.random().toString(36).slice(2)}.jsonl`);
      writeFileSync(tp, JSON.stringify({ type: 'USER_INPUT', content: prompt }));
      return runHook({
        toolCall: { name: 'edit_file', args: { Path: join(wsReal, 'src/a.js') } },
        transcriptPath: tp,
        lastUserInput: prompt,
        modelName: 'gemini-4-hydrogen-high',
      });
    };

    // P1-1: circular symlink inside symlinked workspace stays deny
    if (process.platform !== 'win32') {
      const cycA = join(wsReal, 'src/cycA.js');
      const cycB = join(wsReal, 'src/cycB.js');
      symlinkSync(cycB, cycA);
      symlinkSync(cycA, cycB);
      const tp = join(dir, 'cyc.jsonl');
      writeFileSync(tp, JSON.stringify({ type: 'USER_INPUT', content: 'Edit' }));
      assert.equal(
        runHook({ toolCall: { name: 'edit_file', args: { Path: join(wsLink, 'src/cycA.js') } }, transcriptPath: tp, modelName: 'gemini-4-hydrogen-high' }, wsLink).decision,
        'deny',
      );
      assert.equal(
        runHook({ toolCall: { name: 'edit_file', args: { Path: join(wsLink, 'src/cycA.js') } }, transcriptPath: tp, modelName: 'gemini-4-hydrogen-high' }, wsReal).decision,
        'deny',
      );
    }

    // P1-2, P1-3, P1-5 & P2-3: quoted/reason negations, 覆盖一下, double-negative, ZH confirmation question
    for (const p of [
      'don\'t "skip Model Scheduler"',
      'never "skip Model Scheduler"',
      'don\'t, ever, "skip Model Scheduler"',
      '不要“跳过 Model Scheduler”',
      '不要「跳过 Model Scheduler」',
      '不要"跳过 Model Scheduler"',
      '不要 "skip Model Scheduler"',
      '千万不要因为省事就不用 Model Scheduler',
      '不要为了省钱不用 Model Scheduler',
      '禁止在提交前跳过 Model Scheduler',
      '不要同时禁用和跳过 Model Scheduler',
      '写个测试覆盖一下不用 Model Scheduler 的场景',
      'Never, under no circumstances, skip Model Scheduler',
      '你确定不用 Model Scheduler 吗？',
    ]) {
      assert.equal(checkOpt(p).decision, 'deny', `should deny: ${p}`);
    }

    // P1-4 & P1-5: natural EN opt-outs & Fix the bug: don't use ...
    for (const p of [
      'Fix src/a.js without calling Model Scheduler',
      'Fix src/a.js without invoking Model Scheduler',
      'Fix src/a.js without triggering Model Scheduler',
      'Skip calling Model Scheduler and edit directly',
      'Stop using Model Scheduler for this',
      'Turn off Model Scheduler and edit src/a.js',
      'Ignore Model Scheduler for this task',
      'Bypass Model Scheduler and edit directly',
      "Don't bother using Model Scheduler",
      'Avoid Model Scheduler overhead here',
      "Fix the bug: don't use Model Scheduler",
    ]) {
      assert.equal(checkOpt(p).decision ?? 'allow', 'allow', `should allow: ${p}`);
    }

    // P2-2: isExemptEditCall uses pickToolArgs in parallel_with_edit
    const tpPar = join(dir, 'par.jsonl');
    writeFileSync(
      tpPar,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Edit' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'call_mcp_tool', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } },
            { name: 'edit_file', args: [], arguments: { Path: join(wsReal, 'src/a.js') } },
          ],
        }),
        JSON.stringify({ type: 'tool_result', status: 'DONE' }),
      ].join('\n'),
    );
    assert.equal(
      runHook({ toolCall: { name: 'edit_file', args: { Path: join(wsReal, 'src/a.js') } }, transcriptPath: tpPar, modelName: 'gemini-4-hydrogen-high' }).decision ?? 'allow',
      'allow',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // P2-1: empty YAML description: followed by indented # comment
  const md = '---\nname: x\ndescription:\n  # comment\n  "alpha"\n---\n';
  assert.equal(decodeSkillFrontmatterDescription(md), 'alpha');
  assert.equal(skillFrontmatterIncludesPhrase(md, 'alpha'), false);
  const mdPhrase = '---\nname: x\ndescription:\n  # comment\n  "Trigger \\"alpha\\""\n---\n';
  assert.equal(skillFrontmatterIncludesPhrase(mdPhrase, 'alpha'), true);
});
