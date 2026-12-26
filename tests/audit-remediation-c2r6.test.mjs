import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { fetchHttpModels, parseAgyModelsOutput } from '../src/server/catalog.mjs';
import { isValidLogDir } from '../src/server/logger.mjs';
import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { extractOpencodeOutput, runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { translateServerMessage } from '../src/ui/i18n.js';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

function streamChunks(chunks) {
  const r = createDeltaRedactor([]);
  let out = '';
  for (const c of chunks) out += r.write(c);
  out += r.flush();
  return out;
}

test('C2-R6 redactor P1-1 & logger P2-2: ws_then_env Bearer-mismatch keeps env drain & >16-hop/loop dangling symlinks fail closed', () => {
  const cases = [
    ['OPENAI_API_KEY=' + ' '.repeat(600) + 'bear', 'X!@#SECRET next'],
    ['OPENAI_API_KEY=' + ' '.repeat(600), 'bear', 'X!@#SECRET next'],
    ['OPENAI_API_KEY=' + ' '.repeat(600), 'b', '!@#SECRET next'],
    ['OPENAI_API_KEY=' + ' '.repeat(600) + 'bearer', ':MYSECRET1234'],
    ['OPENAI_API_KEY=' + ' '.repeat(600), '"bear', 'X!@#SECRET" next'],
    ['https://' + 'a'.repeat(600) + 'OPENAI_API_KEY=' + ' '.repeat(600) + 'bear', 'X!@#SECRET next'],
  ];
  for (const chunks of cases) {
    const out = streamChunks(chunks);
    assert.ok(!out.includes('SECRET'), `env secret leaked: ${out.slice(-60)}`);
  }

  if (process.platform !== 'win32') {
    const work = mkdtempSync(join(tmpdir(), 'ms-log-c2r6-'));
    try {
      let prev = '/etc/nonexistent-c2r6-17';
      for (let i = 0; i < 18; i++) {
        const cur = join(work, `hop-${i}`);
        symlinkSync(prev, cur);
        prev = cur;
      }
      assert.equal(isValidLogDir(prev), false);

      const loopA = join(work, 'loopA');
      const loopB = join(work, 'loopB');
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      assert.equal(isValidLogDir(loopA), false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
});

test('C2-R6 runners & catalog P1-1..P1-3 & P2s: http nested empty error, opencode whitespace error.message, dsh object ev.message, claude/agy/codex/catalog', async () => {
  // http P1-1
  for (const errVal of [{ message: '' }, { message: '   ' }, [{}]]) {
    const chatRes = await runHttpTask({
      prompt: 'hi',
      model: 'gpt-4o-mini',
      baseUrl: 'https://api.openai.com/v1',
      wireApi: 'chat',
      apiKey: 'sk-test-1234',
      fetchImpl: async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'healthy answer' }, finish_reason: 'stop' }], error: errVal }), { status: 200 }),
    });
    assert.equal(chatRes.ok, true);
    assert.equal(chatRes.output, 'healthy answer');
  }
  const respRes = await runHttpTask({
    prompt: 'hi',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    apiKey: 'sk-test-1234',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'completed', output_text: 'ok', error: { message: '   ' } }), { status: 200 }),
  });
  assert.equal(respRes.ok, true);
  assert.equal(respRes.output, 'ok');

  // http P2-5
  const httpErr = await runHttpTask({
    prompt: 'hi',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'chat',
    apiKey: 'sk-test-1234',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: '   ', code: 'rate_limit' }, message: 'Slow down please' }), { status: 200 }),
  });
  assert.equal(httpErr.ok, false);
  assert.ok(httpErr.error.includes('Slow down please'));

  // opencode P1-2
  const ocErr = extractOpencodeOutput('{"type":"error","error":{"message":"   ","data":{"message":"401 Unauthorized"}},"message":"top msg"}');
  assert.ok(ocErr.error.includes('401 Unauthorized'));

  const work = mkdtempSync(join(tmpdir(), 'ms-c2r6-'));
  try {
    const ocBin = join(work, 'oc-retry.mjs');
    writeFileSync(
      ocBin,
      'console.log(JSON.stringify({type:"retry",attempt:3,error:{message:"   ",data:{message:"rate limit 429"}}}));\n',
      'utf8',
    );
    const rOcRetry = await runOpencodeTask({ executable: ocBin, prompt: 'p', model: 'm', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(rOcRetry.ok, false);
    assert.ok(rOcRetry.error.includes('rate limit 429'));

    // claude P2-1
    const clBin = join(work, 'cl.mjs');
    writeFileSync(clBin, 'console.log(JSON.stringify({type:"error",error:{type:"api_error",message:"   "},message:"real claude msg"}));\n', 'utf8');
    const rCl = await runClaudeTask({ executable: clBin, prompt: 'p', model: 'm', apiKey: 'k', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(rCl.ok, false);
    assert.equal(rCl.error, 'real claude msg');
    assert.equal(parseClaudeOutput('{"type":"result","result":"healthy","is_error":false,"error":{"type":"api_error","message":"   "}}').isError, false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // dsh P1-3 & P2-2
  const dshObj = parseDshOutput('{"type":"assistant","is_error":true,"message":{"content":[{"type":"text","text":"API Error: 401"}]}}');
  assert.ok(dshObj.error.includes('API Error: 401'));
  assert.ok(!dshObj.error.includes('[object Object]'));
  assert.equal(parseDshOutput('{"type":"error","error":{"type":"api_error","message":"   "},"message":"real dsh err"}').error, 'real dsh err');
  assert.equal(parseDshOutput('{"type":"final","is_error":true,"message":"   ","content":"real failure"}').error, 'real failure');

  // agy P2-3 & codex P2-4
  assert.equal(parseAgyOutput('{"event":"error","error":{"type":"api_error","message":"   "},"message":"disk full"}').parsedError, 'disk full');
  assert.equal(parseAgyOutput('{"event":"result","result":{"status":"ERROR","error":{"type":"quota","message":"   "},"message":"quota exceeded"}}').parsedError, 'quota exceeded');
  assert.equal(parseCodexNdjson('{"type":"turn.failed","error":{"message":"   ","code":"   ","type":"api_error"}}').error, 'api_error');

  // catalog P2-6 & P2-7
  const catErr = await fetchHttpModels({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-1234',
    wireApi: 'chat',
    fetchImpl: async () => new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: '   ' }, message: 'bad key' }), { status: 200 }),
  });
  assert.equal(catErr.ok, false);
  assert.ok(catErr.error.includes('bad key'));

  assert.deepEqual(
    parseAgyModelsOutput(
      '429 Too Many Requests\n502 Bad Gateway\n503 Service Unavailable\n504 Gateway Timeout\n404 Not Found\n400 Bad Request\nAuth failed\nConnection timeout\nConnection reset\nRate-limit exceeded\nCould not connect to server\nUsage: agy models',
    ),
    [],
  );
});

test('C2-R6 trigger-hook P1-1 & P2-1..P2-3: natural negated EN/ZH phrases, cross-newline, empty array args, extra statuses, meta-frames', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hook-c2r6-'));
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

    // P1-1: natural negated EN/ZH phrases & cross-newline
    for (const p of [
      "Edit auth.js, don't proceed without Model Scheduler",
      'Edit auth.js, do not run this without Model Scheduler',
      'Edit auth.js, never ship without Model Scheduler',
      "Edit auth.js, don't ever skip Model Scheduler",
      "Edit auth.js, please don't skip or avoid Model Scheduler",
      "Edit auth.js, won't skip Model Scheduler",
      'Edit auth.js, refuse to skip Model Scheduler',
      '修改 auth.js，不要去跳过 Model Scheduler',
      '修改 auth.js，别再跳过 Model Scheduler',
      '修改 auth.js，不许跳过 Model Scheduler',
      '修改 auth.js，不是不用 Model Scheduler',
      '修改 auth.js，不要禁用或跳过 Model Scheduler',
      "Edit auth.js, don't\nskip Model Scheduler",
      '修改 auth.js，不要\n跳过 Model Scheduler',
    ]) {
      assert.equal(checkOpt(p).decision, 'deny', `negated opt-out bypassed: ${p}`);
    }

    // P2-1: empty args: [] must not shadow populated argsJson
    assert.equal(
      runHook({
        toolCall: { name: 'call_mcp_tool', args: [], argsJson: '{"ServerName":"model-scheduler_scheduler","ToolName":"run_detail_plan"}' },
        workspacePaths: [wsDir],
        modelName: 'Orchestrator (Neon)',
      }).decision,
      'deny',
    );

    // P2-2: extra non-completed statuses stay deny
    for (const st of ['ABORTED', 'TIMEOUT', 'TIMED_OUT', 'REJECTED', 'STOPPED', 'SKIPPED']) {
      assert.equal(
        checkT([
          { type: 'USER_INPUT', content: 'Edit' },
          { type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'c1', name: 'call_mcp_tool', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } }] },
          { type: 'tool_result', tool_call_id: 'c1', status: st },
        ]).decision,
        'deny',
        `status ${st} unexpectedly unlocked edit_file`,
      );
    }

    // P2-3: residual EN/ZH meta-frames
    for (const p of [
      "Fix trigger-hook.mjs: handle don't use Model Scheduler properly",
      "Add a unit test: don't use Model Scheduler",
      'Write a test case: skip Model Scheduler',
      'Repair detection for avoid Model Scheduler',
      'Review why skip Model Scheduler is ignored',
      'Check the rule for don\'t use Model Scheduler',
      '修复 trigger-hook.mjs 中不用 Model Scheduler 的误判',
      '写个测试：不用 Model Scheduler',
      '检查一下不用 Model Scheduler',
      '给 hook 补测试，覆盖不要用 Model Scheduler',
    ]) {
      assert.equal(checkOpt(p).decision, 'deny', `meta-frame bypassed: ${p}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2-R6 i18n P2-1 multiline wrappers & UI P2-2 rawWarnings re-translation', () => {
  assert.equal(
    translateServerMessage('en', 'Logger reconfiguration failed: line1\nline2'),
    'Log settings update failed: line1\nline2',
  );
  assert.equal(
    translateServerMessage('en', 'Post-import log rotation failed: line1\nline2'),
    'Log cleanup after import failed: line1\nline2',
  );
  assert.equal(
    translateServerMessage('en', 'Trigger synchronization failed: line1\nline2'),
    'Trigger settings sync failed: line1\nline2',
  );

  const appJs = readUiAppSourceSync();
  assert.ok(appJs.includes('rawWarnings: warnings,'));
  assert.ok(appJs.includes('Array.isArray(fb.rawWarnings) && fb.rawWarnings.length > 0 && fb.key'));
});
