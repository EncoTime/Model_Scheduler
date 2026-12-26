import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { fetchHttpModels, parseAgyModelsOutput } from '../src/server/catalog.mjs';
import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseDshOutput, runDshTask } from '../src/server/runners/dsh-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { translateServerMessage } from '../src/ui/i18n.js';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

function streamChunks(chunks) {
  const r = createDeltaRedactor([]);
  let out = '';
  for (const c of chunks) out += r.write(c);
  out += r.flush();
  return out;
}

test('C2-R5 redactor P1-1, P1-2 & P2-1: overflow Bearer prefix across KV/ENV/bare Bearer, ws_then_env Bearer fallback, ws_then_auth drainingAuthRaw', () => {
  const leakCases = [
    ['api_key:' + ' '.repeat(600) + 'bear', 'er "MYSECRET123456" ok'],
    ['api_key:' + ' '.repeat(600) + 'Bearer', ' "MYSECRET123456" ok'],
    ['x-api-key:' + ' '.repeat(600) + 'b', 'earer "MYSECRET123456" ok'],
    ['api_key:' + ' '.repeat(600) + '"Bearer', ' MYSECRET123456 ok'],
    ['api_key:' + ' '.repeat(600) + 'Bea', 'rer\nMYSECRET123456'],
    ['api_key:' + ' '.repeat(1200) + 'Bearer', ' MYSECRET123456 ok'],
    ['Bearer' + ' '.repeat(600) + 'bear', 'er "MYSECRET123456" ok'],
    ['Bearer\v' + ' '.repeat(600) + 'Bear', 'er MYSECRET123456'],
    ['OPENAI_API_KEY=' + ' '.repeat(600), 'Bearer "MYSECRET123456"'],
    ['OPENAI_API_KEY=' + ' '.repeat(600), 'Bearer MYSECRET123456'],
    ['OPENAI_API_KEY=' + ' '.repeat(600), 'bear', 'er "MYSECRET123456"'],
    ['OPENAI_API_KEY=' + ' '.repeat(600) + 'Bearer', ' "MYSECRET123456"'],
  ];
  for (const chunks of leakCases) {
    const out = streamChunks(chunks);
    assert.ok(!out.includes('MYSECRET123456'), `secret leaked for ${JSON.stringify(chunks.map((c) => c.slice(-15)))}: ${out.slice(-60)}`);
  }

  // P2-1: ws_then_auth preserves scheme/quote on overflow-with-scheme and flush
  const bearEmpty = streamChunks(['Authorization:' + ' '.repeat(600) + 'Bear', 'er ""next=ok']);
  assert.ok(bearEmpty.endsWith('Bearer ""next=ok'), `lost Bearer/quote: ${bearEmpty.slice(-30)}`);
  const flushBear = streamChunks(['Authorization:' + ' '.repeat(600), 'Bear']);
  assert.ok(flushBear.endsWith('Bear'), `lost partial scheme on flush: ${flushBear.slice(-20)}`);
});

test('C2-R5 runners & catalog P1-1..P1-3 & P2-1..P2-3', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ms-c2r5-'));
  try {
    // claude P1-1: type: error with error: 0 fails and preserves message
    const cl0 = join(work, 'cl0.mjs');
    writeFileSync(cl0, 'console.log(JSON.stringify({type:"error",error:0,message:"fatal claude error"}));\n', 'utf8');
    const rCl0 = await runClaudeTask({ executable: cl0, prompt: 'p', model: 'm', apiKey: 'k', workspacePath: work, dataDir: work, stage: 'implement' });
    assert.equal(rCl0.ok, false);
    assert.equal(rCl0.error, 'fatal claude error');

    // claude P1-3: type: assistant with is_error: true fails
    const clA = join(work, 'clA.mjs');
    writeFileSync(clA, 'console.log(JSON.stringify({type:"assistant",is_error:true,message:{content:[{type:"text",text:"API Error: 401"}]}}));\n', 'utf8');
    const rClA = await runClaudeTask({ executable: clA, prompt: 'p', model: 'm', apiKey: 'k', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(rClA.ok, false);
    assert.ok(rClA.error.includes('401'));

    // claude P2-2: empty error.message & errors: [{}]
    assert.equal(parseClaudeOutput('{"type":"result","result":"healthy","error":{"message":""}}').isError, false);
    assert.equal(parseClaudeOutput('{"type":"result","result":"healthy","errors":[{}]}').isError, false);

    // dsh P1-2: type: assistant with is_error: true without ev.text fails
    const dshA = join(work, 'dshA.mjs');
    writeFileSync(dshA, 'console.log(JSON.stringify({type:"assistant",is_error:true,content:"API failed"}));\n', 'utf8');
    const rDshA = await runDshTask({ executable: dshA, prompt: 'p', model: 'm', apiKey: 'k', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(rDshA.ok, false);
    assert.ok(rDshA.error.includes('API failed'));
    assert.ok(parseDshOutput('{"type":"assistant","is_error":true}').error.length > 0);
    assert.equal(parseDshOutput('{"type":"error","error":{"message":"   "},"message":"real dsh err"}').error, 'real dsh err');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // agy P2-1
  assert.equal(parseAgyOutput('{"event":"error","error":0,"message":"disk full"}').parsedError, 'disk full');
  assert.equal(parseAgyOutput('{"event":"error","error":{"message":"   "},"message":"disk full"}').parsedError, 'disk full');
  assert.equal(parseAgyOutput('{"event":"result","result":{"status":"SUCCESS","response":"hi","error":{"message":""}}}').parsedError, '');

  // opencode / codex / http P2-2
  assert.equal(extractOpencodeOutput('{"type":"error","error":{"message":"   "},"message":"real oc err"}').error, 'real oc err');
  assert.equal(extractOpencodeOutput('{"type":"error","error":{"data":{"message":"   "}},"message":"real data msg"}').error, 'real data msg');
  assert.equal(extractOpencodeOutput('{"type":"text","text":"hi","error":{"code":"","message":""}}').text, 'hi');
  assert.equal(parseCodexNdjson('{"type":"turn.failed","error":{"message":"   ","type":"api_error"},"message":"quota exceeded"}').error, 'quota exceeded');

  const httpRes = await runHttpTask({
    prompt: 'hi',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'chat',
    apiKey: 'sk-test-1234',
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: '   ' }, message: 'real http err' }), { status: 200 }),
  });
  assert.equal(httpRes.ok, false);
  assert.ok(httpRes.error.includes('real http err'));

  // catalog P2-3
  for (const errObj of [{ message: '' }, { message: '   ' }]) {
    const r = await fetchHttpModels({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-1234',
      wireApi: 'chat',
      fetchImpl: async () => new Response(JSON.stringify({ error: errObj, data: [] }), { status: 200 }),
    });
    assert.equal(r.ok, true);
  }
  assert.deepEqual(
    parseAgyModelsOutput(
      '401 Unauthorized\n403 Forbidden\n500 Internal Server Error\nHTTP 401: invalid key\nToken expired\nSession expired\nUnauthenticated\nCannot connect to server\nUnable to fetch models\nNetwork error\nRequest failed\nUnknown flag: --foo\nFatal: something broke\ngemini-2.5-flash',
    ),
    ['gemini-2.5-flash'],
  );
});

test('C2-R5 trigger-hook P1-1, P1-2 & P2-1..P2-3: negated opt-outs, direct argsJson, empty args shadowing, sibling callIds, meta-frames', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hook-c2r5-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  try {
    execFileSync('mkdir', ['-p', dataDir, join(wsDir, 'src')]);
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
        input: JSON.stringify({ hookEventName: 'PreToolUse', ...payload }),
        env: { ...process.env, PLUGIN_DATA: dataDir, MODEL_SCHEDULER_DATA_DIR: dataDir, MODEL_SCHEDULER_DISABLE_HOOKS: '', MODEL_SCHEDULER_DEPTH: '' },
        encoding: 'utf8',
      });
      return JSON.parse(out.trim() || '{}');
    };
    const checkOpt = (prompt) => {
      const tp = join(dir, `opt-${Math.random().toString(36).slice(2)}.jsonl`);
      writeFileSync(tp, JSON.stringify({ type: 'USER_INPUT', content: prompt }));
      return runHook({
        toolCall: { name: 'edit_file', args: { Path: join(wsDir, 'src/app.js') } },
        workspacePaths: [wsDir],
        transcriptPath: tp,
        lastUserInput: prompt,
        modelName: 'gemini-4-hydrogen-high',
      });
    };
    const checkT = (lines) => {
      const tp = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
      writeFileSync(tp, lines.map((l) => JSON.stringify(l)).join('\n'));
      return runHook({
        toolCall: { name: 'edit_file', args: { Path: join(wsDir, 'src/app.js') } },
        workspacePaths: [wsDir],
        transcriptPath: tp,
        modelName: 'gemini-4-hydrogen-high',
      });
    };

    // P1-1: negated opt-outs MUST stay deny
    for (const p of [
      "Edit auth.js, don't skip Model Scheduler",
      'Edit auth.js and do not skip Model Scheduler',
      'Refactor auth.js, never skip Model Scheduler',
      'Fix bug in auth.js, do not avoid Model Scheduler',
      "Please don't disable Model Scheduler for this task",
      '修改 auth.js，不要跳过 Model Scheduler',
      '重构 auth.js，别跳过三模型',
      '重构 auth.js，不能不用 Model Scheduler',
    ]) {
      assert.equal(checkOpt(p).decision, 'deny', `negated opt-out bypassed guard: ${p}`);
    }

    // P1-2: direct run_code_implement argsJson/argumentsJson & non-{ malformed args
    for (const tc of [
      { name: 'run_code_implement', argsJson: '{"ServerName":"other-server"}' },
      { name: 'run_code_implement', argumentsJson: '{"ServerName":"other-server"}' },
      { name: 'run_code_implement', argsJson: '{"ServerName":"other-server", broken' },
      { name: 'run_code_implement', args: 'not-json-at-all' },
    ]) {
      assert.equal(checkT([{ type: 'USER_INPUT', content: 'Edit' }, { type: 'PLANNER_RESPONSE', tool_calls: [tc] }]).decision, 'deny');
    }

    // P2-1: empty args: {} must NOT shadow populated argsJson
    assert.equal(
      runHook({
        toolCall: { name: 'call_mcp_tool', args: {}, argsJson: '{"ServerName":"model-scheduler_scheduler","ToolName":"run_detail_plan"}' },
        workspacePaths: [wsDir],
        modelName: 'Orchestrator (Neon)',
      }).decision,
      'deny',
    );
    assert.equal(
      checkT([
        { type: 'USER_INPUT', content: 'Edit' },
        { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'call_mcp_tool', args: {}, argsJson: '{"ServerName":"model-scheduler_scheduler","ToolName":"run_code_implement"}' }] },
      ]).decision,
      undefined,
    );

    // P2-2: un-ID'd parallel batch with sibling callIds
    assert.equal(
      checkT([
        { type: 'USER_INPUT', content: 'Edit' },
        {
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { id: 'r1', name: 'read_file', args: { Path: join(wsDir, 'src/app.js') } },
            { name: 'call_mcp_tool', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } },
          ],
        },
        { type: 'tool_result', tool_call_id: 'r1', tool: '', status: 'DONE' },
        { type: 'tool_result', tool_call_id: 'other-999', tool: '', status: 'DONE' },
      ]).decision,
      'deny',
    );

    // P2-3: residual EN/ZH opt-out meta-frames
    assert.equal(checkOpt("Fix the hook: why does don't use Model Scheduler fail?").decision, 'deny');
    assert.equal(checkOpt('给 trigger-hook.mjs 加个单测：不用 Model Scheduler').decision, 'deny');
    assert.equal(checkOpt('修复正则以支持不要用 Model Scheduler').decision, 'deny');
    assert.equal(checkOpt('更新文档，说明跳过 Model Scheduler 的方法').decision, 'deny');
    assert.equal(checkOpt("Edit auth.js when the plugin is slow and don't use Model Scheduler").decision, undefined);
    assert.equal(checkOpt('Make sure it stays simple and avoid Model Scheduler').decision, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2-R5 i18n P2-2 & UI P1-1/P1-2 invariants', () => {
  assert.equal(
    translateServerMessage('en', 'Trigger synchronization failed: Another update is already running'),
    'Trigger settings sync failed: Another update is already in progress. Please try again shortly.',
  );

  const appJs = readUiAppSourceSync();
  assert.ok(appJs.includes('async function runMutation(btn, fn, { configLockedAction = false } = {})'));
  assert.ok(
    appJs.includes(
      "  } catch (e) {\n    if (epoch !== uiState.stateEpoch) return false;\n    showToast(e?.message || tr('actionFailed'));",
    ),
  );
  assert.ok(
    !appJs.includes(
      "          if (epoch === uiState.stateEpoch && keysSeq === uiState.keysReqSeq) {\n            showToast(e?.message || tr('actionFailed'));\n          }\n          if (isConfigLockedError(e)) await syncActiveRunsAfterLockError(e);",
    ),
  );
});
