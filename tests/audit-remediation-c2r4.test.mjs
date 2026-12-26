import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { fetchHttpModels, parseAgyModelsOutput } from '../src/server/catalog.mjs';
import { isValidLogDir } from '../src/server/logger.mjs';
import {
  containsSecretFragment,
  createDeltaRedactor,
  redactSecrets,
  SECRET_FRAGMENT_RE,
} from '../src/server/redactor.mjs';
import { runAgyTask } from '../src/server/runners/agy-runner.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseDshOutput, runDshTask } from '../src/server/runners/dsh-runner.mjs';
import { extractOpencodeOutput, runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { createZipBuffer, extractZipBuffer } from '../src/server/zip-util.mjs';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

function streamChunks(chunks) {
  const r = createDeltaRedactor([]);
  let out = '';
  for (const c of chunks) out += r.write(c);
  out += r.flush();
  return out;
}

test('C2-R4 redactor P0-1 ReDoS, P1-1..P1-3, P2-1..P2-3: linear time, >1072-sp quotes, exotic ws Bearer, api_key+Bearer, SECRET_FRAGMENT_RE', () => {
  // P0-1: linear-time ReDoS checks (previously 1.5s–10s)
  const redosAuth = 'authorization:' + ' '.repeat(2000) + 'bearer' + ' '.repeat(2000) + '!';
  const redosEnv = 'OPENAI_API_KEY=' + ' '.repeat(50000) + '!';
  const redosBearer = 'Bearer' + ' '.repeat(50000) + '!';
  const t0 = performance.now();
  redactSecrets(redosAuth);
  containsSecretFragment(redosAuth);
  streamChunks([redosAuth]);
  redactSecrets(redosEnv);
  redactSecrets(redosBearer);
  streamChunks(['Authorization:' + ' '.repeat(50000) + 'MYSECRET123456']);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 250, `ReDoS regression detected: took ${elapsedMs.toFixed(1)}ms`);

  // P1-1: >1072-space Authorization: Basic/Token + quote and Bearer + quote
  const overflowCases = [
    ['Authorization:' + ' '.repeat(1100) + '  Basic  "  ', 'MYSECRET123456" end'],
    ['Authorization:' + ' '.repeat(1100) + '"  Basic  \\"  ', 'MYSECRET123456\\" end'],
    ['Authorization:' + ' '.repeat(1100) + '  Token  "  ', 'MYSECRET123456" end'],
    ['Authorization:' + ' '.repeat(1100) + '"  Token  \\"  ', 'MYSECRET123456\\" end'],
    ['Bearer ' + ' '.repeat(1100) + '"  ', 'MYSECRET123456" end'],
    ['Bearer ' + ' '.repeat(1100) + '\\"  ', 'MYSECRET123456\\" end'],
  ];
  for (const chunks of overflowCases) {
    const out = streamChunks(chunks);
    assert.ok(!out.includes('MYSECRET123456'), `overflow leak: ${out.slice(-60)}`);
  }

  // P1-2: Bearer + exotic whitespace (\v, \f, \u00a0, \u3000)
  for (const ws of ['\v', '\f', '\u00a0', '\u3000']) {
    assert.ok(!streamChunks([`Bearer${ws}`, '"MYSECRET123456" end']).includes('MYSECRET123456'));
    assert.ok(!streamChunks([...`Bearer${ws}"MYSECRET123456" end`]).includes('MYSECRET123456'));
  }

  // P1-3: api_key:<600sp> followed by Bearer "SECRET"
  const apiThenBearer = streamChunks(['api_key:' + ' '.repeat(600), 'Bearer "MYSECRET123456" end']);
  assert.ok(!apiThenBearer.includes('MYSECRET123456'), `api_key+Bearer leak: ${apiThenBearer.slice(-60)}`);
  assert.ok(apiThenBearer.includes('Bearer "[redacted]"'), `expected Bearer preserved: ${apiThenBearer.slice(-60)}`);

  // P2-1: SECRET_FRAGMENT_RE parity
  for (const s of ['api_key: "  MYSECRET123456"', 'OPENAI_API_KEY="  S3CR3T!@#99"', 'Bearer "MYSECRET123456"']) {
    assert.equal(SECRET_FRAGMENT_RE.test(s), true, `SECRET_FRAGMENT_RE missed ${s}`);
    assert.equal(containsSecretFragment(s), true);
  }

  // P2-2: ws_then_auth preserves Bearer + whitespace on empty quoted value
  const emptyBearer = streamChunks(['Authorization:' + ' '.repeat(600) + '"  ', 'Bearer   ', '"" end']);
  assert.ok(emptyBearer.endsWith('"  Bearer   "" end'), `lost Bearer on empty quote: ${emptyBearer.slice(-40)}`);

  // P2-3: url_userinfo flush after https:/ preserves https:/
  const flushUrl = streamChunks(['http://u:' + 'a'.repeat(600), 'https:/']);
  assert.ok(flushUrl.endsWith('https:/'), `lost https: on flush: ${flushUrl.slice(-40)}`);
});

test('C2-R4 logger P2-4 dangling symlink & zip-util P2-4 symlink dir inside destDir', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ms-sec-c2r4-'));
  try {
    // logger: dangling symlink pointing into /etc must be rejected
    if (process.platform !== 'win32') {
      const link = join(work, 'bad-etc-link');
      symlinkSync('/etc/nonexistent-ms-c2r4-dir', link);
      assert.equal(isValidLogDir(link), false);
      assert.equal(isValidLogDir(join(link, 'sub')), false);
    }

    // zip-util: pre-existing symlink directory inside destDir must be rejected
    if (process.platform !== 'win32') {
      const outside = join(work, 'outside');
      const dest = join(work, 'dest');
      mkdirSync(outside, { recursive: true });
      mkdirSync(dest, { recursive: true });
      symlinkSync(outside, join(dest, 'sub'));
      const zip = createZipBuffer([{ name: 'sub/pwn.txt', data: 'owned' }]);
      await assert.rejects(() => extractZipBuffer(zip, dest), /symlink/iu);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('C2-R4 runners & catalog P1-1..P1-3 & P2-1..P2-3: empty error objects/arrays/0 across opencode, claude, agy, dsh, codex, catalog', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ms-run-c2r4-'));
  try {
    // opencode P1-1
    for (const errVal of [{}, [], 0]) {
      const parsed = extractOpencodeOutput(JSON.stringify({ type: 'text', text: 'hello world', error: errVal }));
      assert.equal(parsed.text, 'hello world');
      assert.equal(parsed.error, '');
    }
    const ocBin = join(work, 'oc.mjs');
    writeFileSync(ocBin, 'console.log(JSON.stringify({type:"text",text:"healthy impl",error:{}}));\n', 'utf8');
    const rOc = await runOpencodeTask({ executable: ocBin, prompt: 'p', model: 'm', workspacePath: work, dataDir: work, stage: 'implement' });
    assert.equal(rOc.ok, true);
    assert.equal(rOc.output, 'healthy impl');

    // claude P1-2
    const clBin1 = join(work, 'cl1.mjs');
    writeFileSync(clBin1, 'console.log(JSON.stringify({type:"result",result:"healthy result",error:{}}));\n', 'utf8');
    const rCl1 = await runClaudeTask({ executable: clBin1, prompt: 'p', model: 'm', apiKey: 'k', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(rCl1.ok, true);
    assert.equal(rCl1.output, 'healthy result');

    const clBin2 = join(work, 'cl2.mjs');
    writeFileSync(clBin2, 'console.log(JSON.stringify({type:"result",is_error:true,error:{},message:"rate limited"}));\n', 'utf8');
    const rCl2 = await runClaudeTask({ executable: clBin2, prompt: 'p', model: 'm', apiKey: 'k', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(rCl2.ok, false);
    assert.equal(rCl2.error, 'rate limited');

    assert.equal(parseClaudeOutput(JSON.stringify({ type: 'result', result: 'hello', error: 0 })).isError, false);
    assert.equal(parseClaudeOutput(JSON.stringify({ type: 'result', result: 'hello', error: [] })).isError, false);

    // agy P1-3
    const agyBin = join(work, 'agy.mjs');
    writeFileSync(agyBin, 'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"hi",error:{}}}));\n', 'utf8');
    const rAgy = await runAgyTask({ executable: agyBin, prompt: 'p', model: 'gemini-2.5-pro', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(rAgy.ok, true);
    assert.equal(rAgy.output, 'hi');

    // dsh P2-1
    const dshBin = join(work, 'dsh.mjs');
    writeFileSync(dshBin, 'console.log(JSON.stringify({type:"final",message:"healthy dsh",error:0}));\n', 'utf8');
    const rDsh = await runDshTask({ executable: dshBin, prompt: 'p', model: 'm', apiKey: 'k', workspacePath: work, dataDir: work, stage: 'plan' });
    assert.equal(rDsh.ok, true);
    assert.equal(rDsh.output, 'healthy dsh');
    assert.equal(parseDshOutput('{"type":"error","error":0,"message":"real dsh error"}').error, 'real dsh error');
    assert.equal(parseDshOutput('{"type":"assistant","is_error":true,"text":"oops"}').error, 'oops');

    // codex P2-2
    assert.equal(parseCodexNdjson('{"type":"turn.failed","error":0,"message":"real codex err"}').error, 'real codex err');
    assert.equal(parseCodexNdjson('{"type":"turn.failed","error":{"message":""},"message":"real"}').error, 'real');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // catalog P2-3
  for (const e of [{}, []]) {
    const r = await fetchHttpModels({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-1234',
      wireApi: 'chat',
      fetchImpl: async () => new Response(JSON.stringify({ error: e, data: [] }), { status: 200 }),
    });
    assert.equal(r.ok, true);
  }
  assert.deepEqual(
    parseAgyModelsOutput(
      'Invalid API key\nAccess denied\nPermission denied\nQuota exceeded\nRate limit exceeded\nService unavailable\nConnection refused\nTimed out\nERROR_CODE=401\nAuthentication failed\ngemini-2.5-flash',
    ),
    ['gemini-2.5-flash'],
  );
});

test('C2-R4 trigger-hook P1-1, P1-2 & P2s: un-IDd unrelated tool results, empty callId other-server, malformed direct args, argsJson, opt-outs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hook-c2r4-'));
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

    // P1-1: un-ID'd calls with all unrelated named tool results stay deny
    assert.equal(
      checkT([
        { type: 'USER_INPUT', content: 'Edit' },
        {
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'read_file', args: { Path: join(wsDir, 'src/app.js') } },
            { name: 'call_mcp_tool', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } },
          ],
        },
        { type: 'tool_result', tool: 'read_file', status: 'DONE' },
        { type: 'tool_result', tool: 'run_command', status: 'DONE' },
      ]).decision,
      'deny',
    );
    // P1-2: empty callId with other-server/run_code_implement stays deny
    assert.equal(
      checkT([
        { type: 'USER_INPUT', content: 'Edit' },
        {
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'c1', name: 'call_mcp_tool', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } }],
        },
        { type: 'tool_result', tool: 'other-server/run_code_implement', status: 'DONE' },
      ]).decision,
      'deny',
    );
    // P2-1: direct run_code_implement malformed JSON args fails closed
    assert.equal(
      checkT([
        { type: 'USER_INPUT', content: 'Edit' },
        { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_code_implement', args: '{"ServerName":"other-server", broken' }] },
      ]).decision,
      'deny',
    );
    // P2-2: toolCall.argsJson / argumentsJson under Orchestrator
    assert.equal(
      runHook({
        toolCall: { name: 'call_mcp_tool', argsJson: JSON.stringify({ ServerName: 'model-scheduler_scheduler', ToolName: 'run_detail_plan' }) },
        workspacePaths: [wsDir],
        modelName: 'Orchestrator (Neon)',
      }).decision,
      'deny',
    );

    // P2-4 & P2-5: opt-out precision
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
    assert.equal(checkOpt('Users report "don\'t use Model Scheduler" is ignored').decision, 'deny');
    assert.equal(checkOpt("fix the hook so without Model Scheduler doesn't get blocked").decision, 'deny');
    assert.equal(checkOpt('fix docs explaining don\'t use Model Scheduler').decision, 'deny');
    assert.equal(checkOpt('avoid Model Scheduler when editing auth.js').decision, undefined);
    assert.equal(checkOpt('修复文档中关于不要用 Model Scheduler 的说明').decision, 'deny');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2-R4 UI P1-1 & P2-1..P2-3 invariants', () => {
  const appJs = readUiAppSourceSync();
  assert.ok(appJs.includes('cooldownClearCompletionSeq: 0'));
  assert.ok(appJs.includes('cooldownClearCompletedByProvider: Object.create(null)'));
  assert.ok(appJs.includes('entry.completionSeq > startCompletionSeq'));
  assert.ok(appJs.includes('if (epoch !== uiState.stateEpoch) return { ok: false, stale: true };'));
  assert.ok(appJs.includes('const validModels = Array.isArray(res.models) ? res.models.filter('));
});
