import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { classifyFailure, FAILURE_KINDS } from '../src/server/failures.mjs';
import { fetchAgyUsageFromCli, parseAgyErrorStderr, parseAgyOutput, runAgyTask } from '../src/server/runners/agy-runner.mjs';
import { resolveChildTimeoutBudget } from '../src/server/runners/base.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { runCodexTask } from '../src/server/runners/codex-runner.mjs';
import {
  buildOpencodeHeadlessConfig,
  extractOpencodeOutput,
  resolveOpencodeModelArg,
  runOpencodeTask,
} from '../src/server/runners/opencode-runner.mjs';

function argAfter(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

test('parseAgyOutput parses stream-json NDJSON, delta fallback, legacy JSON envelopes, and timeout flags', () => {
  // stream-json NDJSON: final result envelope unwrapped, response + usage preferred
  const ndjson = [
    JSON.stringify({ event: 'init', session_id: 'sess-1' }),
    JSON.stringify({ event: 'step_update', step_update: { text_delta: 'Hello ', usage: { input_tokens: 2, output_tokens: 1 } } }),
    JSON.stringify({ event: 'step_update', step_update: { text_delta: 'world' } }),
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'Final answer',
        usage: { input_tokens: 10, output_tokens: 20 },
        finished_reason: 'stop',
      },
    }),
  ].join('\n');
  const full = parseAgyOutput(ndjson);
  assert.equal(full.output, 'Final answer');
  assert.deepEqual(full.usage, { input_tokens: 10, output_tokens: 20 });
  assert.equal(full.agyReportedTimeout, false);
  assert.equal(full.parsed?.response, 'Final answer');

  // No result event: concatenate text_delta chunks with '' (not newlines) and use last step usage
  const deltaOnly = [
    JSON.stringify({ event: 'step_update', step_update: { text_delta: 'A', usage: { input_tokens: 1, output_tokens: 1 } } }),
    JSON.stringify({ event: 'step_update', step_update: { text_delta: 'B', usage: { input_tokens: 3, output_tokens: 4 } } }),
  ].join('\n');
  const delta = parseAgyOutput(deltaOnly);
  assert.equal(delta.output, 'AB');
  assert.deepEqual(delta.usage, { input_tokens: 3, output_tokens: 4 });
  assert.equal(delta.parsed, null);

  // Empty parsed response falls back to accumulated delta chunks
  const emptyResult = [
    JSON.stringify({ event: 'step_update', step_update: { text_delta: 'streamed text' } }),
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', usage: { input_tokens: 5, output_tokens: 6 } } }),
  ].join('\n');
  const emptyParsed = parseAgyOutput(emptyResult);
  assert.equal(emptyParsed.output, 'streamed text');
  assert.deepEqual(emptyParsed.usage, { input_tokens: 5, output_tokens: 6 });

  // Legacy single-object JSON envelope remains supported
  const legacy = parseAgyOutput(JSON.stringify({ status: 'SUCCESS', response: 'legacy response', usage: { output_tokens: 9 } }));
  assert.equal(legacy.output, 'legacy response');
  assert.equal(legacy.parsed?.status, 'SUCCESS');
  assert.deepEqual(legacy.usage, { output_tokens: 9 });
  assert.equal(legacy.agyReportedTimeout, false);

  // Single result event object (not NDJSON) unwraps and detects finished_reason timeout
  const singleTimeout = parseAgyOutput(
    JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS', response: 'partial', finished_reason: 'timeout' },
    }),
  );
  assert.equal(singleTimeout.output, 'partial');
  assert.equal(singleTimeout.agyReportedTimeout, true);

  // Legacy status TIMEOUT detection returns empty output (not raw JSON); plain-text stdout still falls back
  const statusTimeout = parseAgyOutput(JSON.stringify({ status: 'TIMEOUT', response: '' }));
  assert.equal(statusTimeout.agyReportedTimeout, true);
  assert.equal(statusTimeout.output, '');
  const emptyStepOnly = parseAgyOutput(
    JSON.stringify({ event: 'step_update', step_update: { usage: { input_tokens: 1, output_tokens: 0 } } }),
  );
  assert.equal(emptyStepOnly.output, '');
  const plain = parseAgyOutput('not json at all');
  assert.equal(plain.output, 'not json at all');
  assert.equal(plain.parsed, null);
});

test('runAgyTask uses stream-json, aligns --print-timeout with dual timeout budget, supports Stage 3 retry, and reports agy timeout', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-stream-agy-'));
  try {
    const mockAgy = join(work, 'mock-agy-stream.mjs');
    const argvLog = join(work, 'agy-argv.jsonl');
    await writeFile(
      mockAgy,
      `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ event: 'step_update', step_update: { text_delta: 'streamed draft', usage: { input_tokens: 4, output_tokens: 1 } } }));
console.log(JSON.stringify({
  event: 'result',
  result: { status: 'SUCCESS', response: 'Final agy plan', usage: { input_tokens: 12, output_tokens: 34 }, finished_reason: 'stop' },
}));
`,
      'utf8',
    );

    // Stage 2 plan: timeoutSec=300 -> idle 300s, hard cap 600s (2x)
    const planRes = await runAgyTask({
      executable: mockAgy,
      prompt: 'Plan X',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 300,
    });
    assert.equal(planRes.ok, true);
    assert.equal(planRes.output, 'Final agy plan');
    assert.equal(planRes.usage.output_tokens, 34);
    assert.equal(planRes.timedOut, false);
    assert.equal(planRes.timeoutReason, '');

    // Stage 3 implement: timeoutSec=300 -> idle 300s, hard cap 900s (3x)
    const implRes = await runAgyTask({
      executable: mockAgy,
      prompt: 'Edit X',
      workspacePath: work,
      stage: 'implement',
      timeoutSec: 300,
      agyExecMode: 'accept-edits',
    });
    assert.equal(implRes.ok, true);
    assert.equal(implRes.output, 'Final agy plan');

    const callArgs = (await readFile(argvLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(callArgs.length, 2);
    assert.equal(argAfter(callArgs[0], '--output-format'), 'stream-json');
    assert.equal(argAfter(callArgs[0], '--print-timeout'), '600s');
    assert.equal(argAfter(callArgs[1], '--output-format'), 'stream-json');
    assert.equal(argAfter(callArgs[1], '--print-timeout'), '900s');
    assert.equal(argAfter(callArgs[1], '--mode'), 'accept-edits');
    assert.equal(callArgs[1].includes('--sandbox'), false);

    // Stage 3 auto -> sandbox retry reuses remaining hard budget for --print-timeout
    const retryLog = join(work, 'agy-retry-argv.jsonl');
    const retryCount = join(work, 'agy-retry-count.txt');
    const mockAgyRetry = join(work, 'mock-agy-retry.mjs');
    await writeFile(
      mockAgyRetry,
      `import fs from 'node:fs';
const logFile = ${JSON.stringify(retryLog)};
const countFile = ${JSON.stringify(retryCount)};
let count = 0;
try { count = Number(fs.readFileSync(countFile, 'utf8')); } catch {}
fs.writeFileSync(countFile, String(count + 1), 'utf8');
fs.appendFileSync(logFile, JSON.stringify(process.argv.slice(2)) + '\\n');
if (count === 0) {
  console.error('sandbox unavailable: bubblewrap failed');
  process.exit(1);
}
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Retry succeeded' } }));
`,
      'utf8',
    );
    const retryRes = await runAgyTask({
      executable: mockAgyRetry,
      prompt: 'Implement with retry',
      workspacePath: work,
      stage: 'implement',
      timeoutSec: 300,
      agyExecMode: 'auto',
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.output, 'Retry succeeded');
    const retryArgs = (await readFile(retryLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(retryArgs.length, 2);
    assert.equal(argAfter(retryArgs[0], '--mode'), 'auto');
    assert.equal(retryArgs[0].includes('--sandbox'), true);
    assert.equal(argAfter(retryArgs[0], '--print-timeout'), '900s');
    assert.equal(argAfter(retryArgs[1], '--mode'), 'accept-edits');
    assert.equal(retryArgs[1].includes('--sandbox'), false);
    const retrySec = Number(String(argAfter(retryArgs[1], '--print-timeout')).replace(/s$/u, ''));
    assert.ok(Number.isFinite(retrySec) && retrySec >= 30 && retrySec <= 900, `unexpected retry print-timeout ${retrySec}`);
    const agySrc = runAgyTask.toString();
    assert.match(agySrc, /timeoutMs:\s*effectiveHardSec \* 1000 \+ 15_000/);
    assert.match(agySrc, /idleTimeoutMs:\s*Math\.min\(budget\.idleTimeoutMs,\s*remHardMs\)/);

    // agy internal finished_reason: 'timeout' => ok=false, timedOut=true, timeoutReason='hard_cap'
    const mockAgyTimeout = join(work, 'mock-agy-timeout.mjs');
    await writeFile(
      mockAgyTimeout,
      `console.log(JSON.stringify({
  event: 'result',
  result: { status: 'SUCCESS', finished_reason: 'timeout', response: 'Partial agy output', usage: { input_tokens: 1, output_tokens: 2 } },
}));\n`,
      'utf8',
    );
    const timeoutRes = await runAgyTask({
      executable: mockAgyTimeout,
      prompt: 'Plan timeout',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 300,
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
    assert.equal(timeoutRes.timeoutReason, 'hard_cap');
    assert.equal(timeoutRes.output, 'Partial agy output');
    assert.ok(timeoutRes.error.length > 0);

    // Dual activity-aware idle timeout is actually wired into agy runner
    const mockAgySilent = join(work, 'mock-agy-silent.mjs');
    await writeFile(mockAgySilent, `setTimeout(() => {}, 5000);\n`, 'utf8');
    const idleRes = await runAgyTask({
      executable: mockAgySilent,
      prompt: 'Silent plan',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 0.2,
    });
    assert.equal(idleRes.ok, false);
    assert.equal(idleRes.timedOut, true);
    assert.equal(idleRes.timeoutReason, 'idle');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('parseClaudeOutput parses stream-json NDJSON, single-object result/assistant/legacy JSON, usage fallbacks, and error subtypes', () => {
  // NDJSON: assistant messages joined by '\n', blocks joined by '', final result wins
  const ndjson = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'tool_use', name: 'Read' },
          { type: 'text', text: ' world' },
        ],
        usage: { input_tokens: 2, output_tokens: 3 },
      },
    }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Second line' }] } }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Final claude plan',
      usage: { input_tokens: 10, output_tokens: 20 },
    }),
  ].join('\n');
  const full = parseClaudeOutput(ndjson);
  assert.equal(full.isError, false);
  assert.equal(full.output, 'Final claude plan');
  assert.deepEqual(full.usage, { input_tokens: 10, output_tokens: 20 });

  // Assistant-only NDJSON falls back to assistantTexts.join('\n') and last message usage
  const assistantOnly = [
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Part 1' }], usage: { input_tokens: 4, output_tokens: 5 } },
    }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Part 2' }], usage: { input_tokens: 6, output_tokens: 7 } },
    }),
  ].join('\n');
  const assistantRes = parseClaudeOutput(assistantOnly);
  assert.equal(assistantRes.output, 'Part 1\nPart 2');
  assert.deepEqual(assistantRes.usage, { input_tokens: 6, output_tokens: 7 });
  assert.equal(assistantRes.isError, false);

  // Single-object result with synthesized total token usage
  const singleResult = parseClaudeOutput(
    JSON.stringify({ type: 'result', subtype: 'success', result: 'Single result', total_input_tokens: 5, total_output_tokens: 8 }),
  );
  assert.equal(singleResult.output, 'Single result');
  assert.deepEqual(singleResult.usage, { input_tokens: 5, output_tokens: 8 });
  assert.equal(singleResult.isError, false);

  // Single-object assistant
  const singleAssistant = parseClaudeOutput(
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'AB' },
          { type: 'text', text: 'CD' },
        ],
        usage: { input_tokens: 1, output_tokens: 2 },
      },
    }),
  );
  assert.equal(singleAssistant.output, 'ABCD');
  assert.deepEqual(singleAssistant.usage, { input_tokens: 1, output_tokens: 2 });
  assert.equal(singleAssistant.isError, false);

  // Legacy single-object JSON envelope
  const legacy = parseClaudeOutput(
    JSON.stringify({ is_error: false, result: 'Legacy claude result', usage: { input_tokens: 9, output_tokens: 11 } }),
  );
  assert.equal(legacy.output, 'Legacy claude result');
  assert.deepEqual(legacy.usage, { input_tokens: 9, output_tokens: 11 });
  assert.equal(legacy.isError, false);

  // Error detection via is_error and result subtype starting with "error"
  const errFlag = parseClaudeOutput(
    JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'API failed', usage: { input_tokens: 1 } }),
  );
  assert.equal(errFlag.isError, true);
  assert.equal(errFlag.output, 'API failed');
  const errSubtype = parseClaudeOutput(
    JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: false, result: '' }),
  );
  assert.equal(errSubtype.isError, true);

  // Trailing legacy envelope is captured when no type:'result' line exists
  const trailingLegacy = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ result: 'Trailing legacy output', is_error: false, usage: { input_tokens: 3, output_tokens: 4 } }),
  ].join('\n');
  const trailing = parseClaudeOutput(trailingLegacy);
  assert.equal(trailing.output, 'Trailing legacy output');
  assert.deepEqual(trailing.usage, { input_tokens: 3, output_tokens: 4 });
});

test('runClaudeTask passes stream-json + --verbose, supports legacy JSON, and enforces dual idle/hard timeout wiring', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-stream-claude-'));
  try {
    const mockClaude = join(work, 'mock-claude-stream.mjs');
    const argvLog = join(work, 'claude-argv.jsonl');
    await writeFile(
      mockClaude,
      `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init' }));
console.log(JSON.stringify({
  type: 'assistant',
  message: { content: [{ type: 'text', text: 'draft' }], usage: { input_tokens: 2, output_tokens: 3 } },
}));
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Final claude stream plan',
  usage: { input_tokens: 10, output_tokens: 20 },
}));
`,
      'utf8',
    );

    const res = await runClaudeTask({
      executable: mockClaude,
      prompt: 'Plan Y',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-stream-test-123456',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 300,
    });
    assert.equal(res.ok, true);
    assert.equal(res.output, 'Final claude stream plan');
    assert.deepEqual(res.usage, { input_tokens: 10, output_tokens: 20 });
    assert.equal(res.timedOut, false);

    const args = JSON.parse((await readFile(argvLog, 'utf8')).trim());
    assert.equal(argAfter(args, '--output-format'), 'stream-json');
    assert.equal(argAfter(args, '--output-format') === 'stream-json' && args.includes('--verbose'), true);
    assert.equal(argAfter(args, '--model'), 'claude-sonnet-5');

    // Legacy single-object JSON compatibility through the full runner
    const mockLegacy = join(work, 'mock-claude-legacy.mjs');
    await writeFile(
      mockLegacy,
      `console.log(JSON.stringify({ is_error: false, result: 'Legacy plan', usage: { input_tokens: 7, output_tokens: 8 } }));\n`,
      'utf8',
    );
    const legacyRes = await runClaudeTask({
      executable: mockLegacy,
      prompt: 'Legacy plan',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-legacy-test-123456',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 300,
    });
    assert.equal(legacyRes.ok, true);
    assert.equal(legacyRes.output, 'Legacy plan');
    assert.deepEqual(legacyRes.usage, { input_tokens: 7, output_tokens: 8 });

    // Dual budgets for streaming CLI: timeoutSec=0.2 plan -> idle 200ms, hard cap 400ms
    assert.deepEqual(resolveChildTimeoutBudget({ timeoutSec: 0.2, stage: 'plan', streaming: true }), {
      timeoutMs: 400,
      idleTimeoutMs: 200,
    });

    const silent = join(work, 'silent.mjs');
    await writeFile(silent, `setTimeout(() => {}, 5000);\n`, 'utf8');
    const idleRes = await runClaudeTask({
      executable: silent,
      prompt: 'Silent',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-silent-test-123456',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 0.2,
    });
    assert.equal(idleRes.ok, false);
    assert.equal(idleRes.timedOut, true);
    assert.equal(idleRes.timeoutReason, 'idle');
    assert.match(idleRes.error, /no output for/i);

    const chatter = join(work, 'chatter.mjs');
    await writeFile(
      chatter,
      `const t = setInterval(() => process.stdout.write('x'), 50);
setTimeout(() => clearInterval(t), 5000);\n`,
      'utf8',
    );
    const hardRes = await runClaudeTask({
      executable: chatter,
      prompt: 'Chatter',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-chatter-test-123456',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 0.2,
    });
    assert.equal(hardRes.ok, false);
    assert.equal(hardRes.timedOut, true);
    assert.equal(hardRes.timeoutReason, 'hard_cap');
    assert.match(hardRes.error, /exceeded max runtime/i);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('empty structured JSON/NDJSON returns empty output for agy/claude/codex and claude surfaces errors array', async () => {
  // agy empty structured result / legacy envelope
  assert.equal(parseAgyOutput(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } })).output, '');
  assert.equal(parseAgyOutput(JSON.stringify({ status: 'SUCCESS', response: '' })).output, '');
  assert.equal(parseAgyOutput('plain agy text').output, 'plain agy text');

  // claude empty structured result / system-only NDJSON vs plain text
  assert.equal(parseClaudeOutput(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '' })).output, '');
  assert.equal(parseClaudeOutput(JSON.stringify({ type: 'system', subtype: 'init' })).output, '');
  assert.equal(parseClaudeOutput('plain claude text').output, 'plain claude text');

  const work = await mkdtemp(join(tmpdir(), 'ms-empty-struct-'));
  try {
    // claude is_error: true with errors array surfaces error message
    const mockClaudeErr = join(work, 'mock-claude-errors.mjs');
    await writeFile(
      mockClaudeErr,
      `console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Rate limit exceeded'] }));\n`,
      'utf8',
    );
    const claudeErrRes = await runClaudeTask({
      executable: mockClaudeErr,
      prompt: 'Plan Z',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-err-test-123456',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(claudeErrRes.ok, false);
    assert.equal(claudeErrRes.output, '');
    assert.equal(claudeErrRes.error, 'Rate limit exceeded');

    // codex empty JSON/NDJSON stdout without last-message.txt returns empty output and fails Stage 2 plan
    const mockCodexEmptyJson = join(work, 'mock-codex-empty-json.mjs');
    await writeFile(
      mockCodexEmptyJson,
      `console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 0 } }));\n`,
      'utf8',
    );
    const codexEmptyRes = await runCodexTask({
      executable: mockCodexEmptyJson,
      prompt: 'Plan codex',
      model: 'gpt-5-codex',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-codex-empty-123456',
      workspacePath: work,
      dataDir: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(codexEmptyRes.ok, false);
    assert.equal(codexEmptyRes.output, '');

    // codex plain-text stdout still falls back when not JSON
    const mockCodexPlain = join(work, 'mock-codex-plain.mjs');
    await writeFile(mockCodexPlain, `console.log('Plain codex plan output');\n`, 'utf8');
    const codexPlainRes = await runCodexTask({
      executable: mockCodexPlain,
      prompt: 'Plan codex plain',
      model: 'gpt-5-codex',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-codex-plain-123456',
      workspacePath: work,
      dataDir: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(codexPlainRes.ok, true);
    assert.equal(codexPlainRes.output, 'Plain codex plan output');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('agy timeout prefers real timeout reason over SIGTERM interrupted parsedError', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-agy-term-err-'));
  try {
    const mockAgySigterm = join(work, 'mock-agy-sigterm.mjs');
    await writeFile(
      mockAgySigterm,
      `process.on('SIGTERM', () => {
  console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'interrupted' } }));
  process.exit(143);
});
setTimeout(() => {}, 10_000);\n`,
      'utf8',
    );
    const res = await runAgyTask({
      executable: mockAgySigterm,
      prompt: 'Timeout test',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 0.2,
    });
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.equal(res.timeoutReason, 'idle');
    assert.match(res.error, /Process timed out \(no output for/i);
    assert.ok(!/^interrupted$/i.test(res.error));

    // Verify hard_cap timedOut also takes precedence over SIGTERM interrupted parsedError without a 15s wait
    const agySrc = runAgyTask.toString();
    assert.match(agySrc, /res\.timedOut\s*\?\s*res\.error\s*\|\|\s*parsedError\s*:\s*parsedError\s*\|\|\s*res\.error/);

    // Verify non-timed-out parsedError still wins over generic exit error
    const mockAgyNonTimeoutErr = join(work, 'mock-agy-err.mjs');
    await writeFile(
      mockAgyNonTimeoutErr,
      `console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'bad model' } }));
process.exit(1);\n`,
      'utf8',
    );
    const nonTimeoutRes = await runAgyTask({
      executable: mockAgyNonTimeoutErr,
      prompt: 'Non-timeout error test',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(nonTimeoutRes.ok, false);
    assert.equal(nonTimeoutRes.timedOut, false);
    assert.equal(nonTimeoutRes.error, 'bad model');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('>4 MiB agy, claude, and codex NDJSON streams preserve terminal result and error events', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-big-stream-runners-'));
  try {
    const bigAgy = join(work, 'big-agy.mjs');
    await writeFile(
      bigAgy,
      `const filler = JSON.stringify({ event: 'step_update', step_update: { text_delta: 'x'.repeat(1000) } }) + '\\n';
const chunk = filler.repeat(40);
for (let i = 0; i < 115; i++) process.stdout.write(chunk);
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'BIG_AGY_OK', usage: { input_tokens: 1, output_tokens: 2 } } }));\n`,
      'utf8',
    );
    const agyRes = await runAgyTask({
      executable: bigAgy,
      prompt: 'Big agy',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(agyRes.ok, true);
    assert.equal(agyRes.output, 'BIG_AGY_OK');
    assert.deepEqual(agyRes.usage, { input_tokens: 1, output_tokens: 2 });

    const bigClaude = join(work, 'big-claude.mjs');
    await writeFile(
      bigClaude,
      `const filler = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'y'.repeat(1000) }] } }) + '\\n';
const chunk = filler.repeat(40);
for (let i = 0; i < 115; i++) process.stdout.write(chunk);
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'BIG_CLAUDE_OK', usage: { input_tokens: 3, output_tokens: 4 } }));\n`,
      'utf8',
    );
    const claudeRes = await runClaudeTask({
      executable: bigClaude,
      prompt: 'Big claude',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-big-123456',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(claudeRes.ok, true);
    assert.equal(claudeRes.output, 'BIG_CLAUDE_OK');
    assert.deepEqual(claudeRes.usage, { input_tokens: 3, output_tokens: 4 });

    const bigCodex = join(work, 'big-codex.mjs');
    await writeFile(
      bigCodex,
      `const filler = JSON.stringify({ type: 'log', text: 'z'.repeat(1000) }) + '\\n';
const chunk = filler.repeat(40);
for (let i = 0; i < 115; i++) process.stdout.write(chunk);
console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'BIG_CODEX_QUOTA_ERR' } }));\n`,
      'utf8',
    );
    const codexRes = await runCodexTask({
      executable: bigCodex,
      prompt: 'Big codex',
      model: 'gpt-5-codex',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-codex-big-123456',
      workspacePath: work,
      dataDir: work,
      stage: 'implement',
      timeoutSec: 30,
    });
    assert.equal(codexRes.ok, false);
    assert.equal(codexRes.error, 'BIG_CODEX_QUOTA_ERR');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('exit-0 Claude error/errors envelopes and Codex turn.failed fail while recovered runs succeed', async () => {
  // Claude parser unit assertions
  assert.equal(parseClaudeOutput(JSON.stringify({ error: { message: 'bad request' } })).isError, true);
  assert.equal(parseClaudeOutput(JSON.stringify({ errors: ['boom'] })).isError, true);
  assert.equal(parseClaudeOutput(JSON.stringify({ error: false, errors: [], result: 'OK' })).isError, false);
  const superseded = parseClaudeOutput(
    [
      JSON.stringify({ error: { message: 'transient glitch' } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Recovered plan' }),
    ].join('\n'),
  );
  assert.equal(superseded.isError, false);
  assert.equal(superseded.output, 'Recovered plan');

  const work = await mkdtemp(join(tmpdir(), 'ms-exit0-errs-'));
  try {
    const claudeErrObj = join(work, 'claude-err-obj.mjs');
    await writeFile(
      claudeErrObj,
      `console.log(JSON.stringify({ error: { message: 'quota exhausted' } }));\n`,
      'utf8',
    );
    const c1 = await runClaudeTask({
      executable: claudeErrObj,
      prompt: 'Plan',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-c1-123456',
      workspacePath: work,
      stage: 'implement',
      timeoutSec: 30,
    });
    assert.equal(c1.ok, false);
    assert.match(c1.error, /quota exhausted/i);

    const claudeErrorsArr = join(work, 'claude-errors-arr.mjs');
    await writeFile(
      claudeErrorsArr,
      `console.log(JSON.stringify({ errors: ['first failure', { message: 'second failure' }] }));\n`,
      'utf8',
    );
    const c2 = await runClaudeTask({
      executable: claudeErrorsArr,
      prompt: 'Plan',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-c2-123456',
      workspacePath: work,
      stage: 'implement',
      timeoutSec: 30,
    });
    assert.equal(c2.ok, false);
    assert.equal(c2.error, 'first failure; second failure');

    // Codex Stage 3 exit-0 turn.failed fails
    const codexFailed = join(work, 'codex-failed.mjs');
    await writeFile(
      codexFailed,
      `console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }));\n`,
      'utf8',
    );
    const cx1 = await runCodexTask({
      executable: codexFailed,
      prompt: 'Implement',
      model: 'gpt-5-codex',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-codex-cx1-123456',
      workspacePath: work,
      dataDir: work,
      stage: 'implement',
      timeoutSec: 30,
    });
    assert.equal(cx1.ok, false);
    assert.equal(cx1.error, 'usage limit reached');

    // Codex Stage 3 exit-0 error followed by turn.completed succeeds
    const codexRecovered = join(work, 'codex-recovered.mjs');
    await writeFile(
      codexRecovered,
      `console.log(JSON.stringify({ type: 'error', message: 'retrying stream' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } }));\n`,
      'utf8',
    );
    const cx2 = await runCodexTask({
      executable: codexRecovered,
      prompt: 'Implement',
      model: 'gpt-5-codex',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-codex-cx2-123456',
      workspacePath: work,
      dataDir: work,
      stage: 'implement',
      timeoutSec: 30,
    });
    assert.equal(cx2.ok, true);
    assert.equal(cx2.error, '');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('runAgyTask skips Stage 3 fallback retry when remaining hard budget is below 15s', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-agy-low-rem-'));
  try {
    const countFile = join(work, 'count.txt');
    const mockAgyLowRem = join(work, 'mock-agy-low-rem.mjs');
    await writeFile(
      mockAgyLowRem,
      `import fs from 'node:fs';
let c = 0;
try { c = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')); } catch {}
fs.writeFileSync(${JSON.stringify(countFile)}, String(c + 1), 'utf8');
console.error('sandbox unavailable: bubblewrap failed');
process.exit(1);\n`,
      'utf8',
    );
    // timeoutSec=2 -> budget.timeoutMs = 6000ms (< 15_000ms), so retry must be skipped
    const res = await runAgyTask({
      executable: mockAgyLowRem,
      prompt: 'Low budget retry check',
      workspacePath: work,
      stage: 'implement',
      timeoutSec: 2,
      agyExecMode: 'auto',
    });
    assert.equal(res.ok, false);
    const attempts = Number((await readFile(countFile, 'utf8')).trim());
    assert.equal(attempts, 1);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('claude assistant error tracking fails until superseded by a successful terminal result', async () => {
  const errAssistantOnly = parseClaudeOutput(
    JSON.stringify({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'bad' }] } }),
  );
  assert.equal(errAssistantOnly.isError, true);
  assert.equal(errAssistantOnly.assistantError, 'authentication_failed');

  const errAssistantThenOkResult = parseClaudeOutput(
    [
      JSON.stringify({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'partial' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Recovered OK' }),
    ].join('\n'),
  );
  assert.equal(errAssistantThenOkResult.isError, false);
  assert.equal(errAssistantThenOkResult.assistantError, null);
  assert.equal(errAssistantThenOkResult.output, 'Recovered OK');

  const errAssistantThenErrResult = parseClaudeOutput(
    [
      JSON.stringify({ type: 'assistant', error: 'overloaded', message: { content: [] } }),
      JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '' }),
    ].join('\n'),
  );
  assert.equal(errAssistantThenErrResult.isError, true);
  assert.equal(errAssistantThenErrResult.assistantError, 'overloaded');

  const work = await mkdtemp(join(tmpdir(), 'ms-claude-asst-err-'));
  try {
    const mockErr = join(work, 'claude-asst-err.mjs');
    await writeFile(
      mockErr,
      `console.log(JSON.stringify({ type: 'assistant', error: { message: 'assistant boom' }, message: { content: [] } }));\n`,
      'utf8',
    );
    const res = await runClaudeTask({
      executable: mockErr,
      prompt: 'Plan',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-asst-123456',
      workspacePath: work,
      stage: 'implement',
      timeoutSec: 30,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'assistant boom');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('Batch 2 stream runners: agy error event & usage authMode, agy stdout retry guard, claude standalone error event, codex single-pass precedence', async () => {
  // 1. parseAgyOutput handles { event: 'error', message: ... } explicitly (never returning raw JSON)
  const agySingleErr = parseAgyOutput(JSON.stringify({ event: 'error', message: 'quota failed' }));
  assert.equal(agySingleErr.parsedError, 'quota failed');
  assert.equal(agySingleErr.output, '');

  const agyStreamErr = parseAgyOutput(
    [
      JSON.stringify({ event: 'step_update', step_update: { text_delta: 'partial' } }),
      JSON.stringify({ event: 'error', message: 'stream crashed' }),
    ].join('\n'),
  );
  assert.equal(agyStreamErr.parsedError, 'stream crashed');

  // 2. parseClaudeOutput recognizes standalone { type: 'error', message: ... }
  const claudeSingleErr = parseClaudeOutput(JSON.stringify({ type: 'error', message: 'standalone boom' }));
  assert.equal(claudeSingleErr.isError, true);
  assert.equal(claudeSingleErr.assistantError, 'standalone boom');
  assert.equal(claudeSingleErr.output, '');

  const claudeNdjsonErr = parseClaudeOutput(
    [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({ type: 'error', message: 'mid-stream boom' }),
    ].join('\n'),
  );
  assert.equal(claudeNdjsonErr.isError, true);
  assert.equal(claudeNdjsonErr.assistantError, 'mid-stream boom');

  const work = await mkdtemp(join(tmpdir(), 'ms-batch2-stream-'));
  try {
    // 3. fetchAgyUsageFromCli does NOT treat "Gemini API key mode disabled" as gemini_api_key mode
    const mockUsageDisabled = join(work, 'agy-usage-disabled.mjs');
    await writeFile(
      mockUsageDisabled,
      `console.log(JSON.stringify({
  command: { name: 'usage', data: { authMode: 'account', groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.7 }] }] } }
}));
console.error('Gemini API key mode disabled');
`,
      'utf8',
    );
    const usageRes = await fetchAgyUsageFromCli({
      async resolveExecutable() {
        return { executable: mockUsageDisabled };
      },
    });
    assert.equal(usageRes.ok, true);
    assert.equal(usageRes.authMode, 'account');
    assert.equal(usageRes.groups.length, 1);

    // 4. Stage 3 retry ignores sandbox/permission words in stdout (only inspects error/stderr)
    const countFile = join(work, 'stdout-guard-count.txt');
    const mockAgyStdoutOnly = join(work, 'agy-stdout-only.mjs');
    await writeFile(
      mockAgyStdoutOnly,
      `import fs from 'node:fs';
let c = 0;
try { c = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')); } catch {}
fs.writeFileSync(${JSON.stringify(countFile)}, String(c + 1), 'utf8');
console.log('Task output mentioned bubblewrap sandbox unavailable in tests');
process.exit(1);
`,
      'utf8',
    );
    const noRetryRes = await runAgyTask({
      executable: mockAgyStdoutOnly,
      prompt: 'Implement',
      workspacePath: work,
      stage: 'implement',
      timeoutSec: 60,
      agyExecMode: 'auto',
    });
    assert.equal(noRetryRes.ok, false);
    assert.equal(Number((await readFile(countFile, 'utf8')).trim()), 1);

    // 5. Codex single-pass parser preserves lastMsgFile precedence and recovers from transient error on turn.completed
    const mockCodexPrec = join(work, 'codex-prec.mjs');
    await writeFile(
      mockCodexPrec,
      `import fs from 'node:fs';
const outFile = process.argv[process.argv.indexOf('-o') + 1];
fs.writeFileSync(outFile, 'LAST_MSG_WINS', 'utf8');
console.log(JSON.stringify({ type: 'error', message: 'transient hiccup' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'stream text' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 9, output_tokens: 11 } }));
`,
      'utf8',
    );
    const cxRes = await runCodexTask({
      executable: mockCodexPrec,
      prompt: 'Plan',
      model: 'gpt-5-codex',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-codex-prec-123456',
      workspacePath: work,
      dataDir: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(cxRes.ok, true);
    assert.equal(cxRes.output, 'LAST_MSG_WINS');
    assert.deepEqual(cxRes.usage, { input_tokens: 9, output_tokens: 11 });
    assert.equal(cxRes.error, '');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('opencode-runner: headless config overlay, isolation env, --thinking keepalive, and compatibility fallbacks', async () => {
  // Default 300s idle -> capped headerTimeout=120s, chunkTimeout=90s and non-interactive denies
  const defCfg = buildOpencodeHeadlessConfig({ idleTimeoutMs: 300_000 });
  assert.equal(defCfg.provider['opencode-go'].options.headerTimeout, 120_000);
  assert.equal(defCfg.provider['opencode-go'].options.chunkTimeout, 90_000);
  assert.deepEqual(defCfg.permission, {
    question: 'deny',
    websearch: 'deny',
    webfetch: 'deny',
    subagent: 'deny',
  });

  // Smaller idleTimeoutMs scales proportionally and clamps >= 15s
  const midCfg = buildOpencodeHeadlessConfig({ idleTimeoutMs: 100_000 });
  assert.equal(midCfg.provider['opencode-go'].options.headerTimeout, 45_000);
  assert.equal(midCfg.provider['opencode-go'].options.chunkTimeout, 35_000);
  const tinyCfg = buildOpencodeHeadlessConfig({ idleTimeoutMs: 10_000 });
  assert.equal(tinyCfg.provider['opencode-go'].options.headerTimeout, 15_000);
  assert.equal(tinyCfg.provider['opencode-go'].options.chunkTimeout, 15_000);

  const work = await mkdtemp(join(tmpdir(), 'ms-oc-opt-'));
  try {
    // 1. Env isolation, OPENCODE_CONFIG_CONTENT, and --thinking flag
    const envMock = join(work, 'oc-env.mjs');
    await writeFile(
      envMock,
      `const payload = {
  argv: process.argv.slice(2),
  disableAutoUpdate: process.env.OPENCODE_DISABLE_AUTOUPDATE,
  disableWatcher: process.env.OPENCODE_FILEWATCHER_DISABLE,
  disableWatcherAlias: process.env.OPENCODE_DISABLE_FILEWATCHER,
  disableClaude: process.env.OPENCODE_DISABLE_CLAUDE_CODE,
  disableProjectCfg: process.env.OPENCODE_CONFIG_PROJECT_DISABLE,
  disableProjectCfgAlias: process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
  configContent: process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : null,
};
console.log(JSON.stringify({ type: 'text', part: { text: JSON.stringify(payload) } }));
`,
      'utf8',
    );
    const envRes = await runOpencodeTask({
      executable: envMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 300,
    });
    assert.equal(envRes.ok, true);
    const info = JSON.parse(envRes.output);
    assert.ok(info.argv.includes('--thinking'));
    assert.equal(info.disableAutoUpdate, '1');
    assert.equal(info.disableWatcher, '1');
    assert.equal(info.disableWatcherAlias, '1');
    assert.equal(info.disableClaude, '1');
    assert.equal(info.disableProjectCfg, '1');
    assert.equal(info.disableProjectCfgAlias, '1');
    assert.equal(info.configContent.provider['opencode-go'].options.headerTimeout, 120_000);
    assert.equal(info.configContent.provider['opencode-go'].options.chunkTimeout, 90_000);
    assert.equal(info.configContent.permission.subagent, 'deny');
    assert.equal(info.configContent.permission.question, 'deny');

    // 2. reasoning events keep idleTimer alive without leaking into final output
    const thinkMock = join(work, 'oc-think-keepalive.mjs');
    await writeFile(
      thinkMock,
      `setTimeout(() => console.log(JSON.stringify({ type: 'reasoning', part: { type: 'reasoning', text: 'secret thought 1' } })), 140);
setTimeout(() => console.log(JSON.stringify({ type: 'reasoning', part: { type: 'reasoning', text: 'secret thought 2' } })), 280);
setTimeout(() => {
  console.log(JSON.stringify({ type: 'text', part: { text: 'Final clean answer' } }));
  console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', tokens: { input: 3, output: 7 } } }));
}, 400);
`,
      'utf8',
    );
    const thinkRes = await runOpencodeTask({
      executable: thinkMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 0.3,
    });
    assert.equal(thinkRes.ok, true);
    assert.equal(thinkRes.output, 'Final clean answer');
    assert.equal(thinkRes.output.includes('secret thought'), false);
    assert.deepEqual(thinkRes.usage, { input_tokens: 3, output_tokens: 7 });

    // 3. Compatibility fallback: unrecognized --thinking flag retries once without --thinking
    const oldFlagLog = join(work, 'oc-oldflag.jsonl');
    const oldFlagMock = join(work, 'oc-oldflag.mjs');
    await writeFile(
      oldFlagMock,
      `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(oldFlagLog)}, JSON.stringify(args) + '\\n');
if (args.includes('--thinking')) {
  console.error('Unrecognized flag: --thinking');
  process.exit(1);
}
console.log(JSON.stringify({ type: 'text', part: { text: 'Fallback ok (no thinking)' } }));
`,
      'utf8',
    );
    const oldFlagRes = await runOpencodeTask({
      executable: oldFlagMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(oldFlagRes.ok, true);
    assert.equal(oldFlagRes.output, 'Fallback ok (no thinking)');
    const oldFlagCalls = (await readFile(oldFlagLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(oldFlagCalls.length, 2);
    assert.equal(oldFlagCalls[0].includes('--thinking'), true);
    assert.equal(oldFlagCalls[1].includes('--thinking'), false);

    // 4. Compatibility fallback: rejected OPENCODE_CONFIG_CONTENT retries once without overlay
    const badCfgLog = join(work, 'oc-badcfg.jsonl');
    const badCfgMock = join(work, 'oc-badcfg.mjs');
    await writeFile(
      badCfgMock,
      `import fs from 'node:fs';
const hasCfg = Boolean(process.env.OPENCODE_CONFIG_CONTENT);
fs.appendFileSync(${JSON.stringify(badCfgLog)}, JSON.stringify({ hasCfg }) + '\\n');
if (hasCfg) {
  console.error('OPENCODE_CONFIG_CONTENT: rejected canonical configuration after final validation');
  process.exit(1);
}
console.log(JSON.stringify({ type: 'text', part: { text: 'Fallback ok (no cfg overlay)' } }));
`,
      'utf8',
    );
    const badCfgRes = await runOpencodeTask({
      executable: badCfgMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(badCfgRes.ok, true);
    assert.equal(badCfgRes.output, 'Fallback ok (no cfg overlay)');
    const badCfgCalls = (await readFile(badCfgLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(badCfgCalls.length, 2);
    assert.equal(badCfgCalls[0].hasCfg, true);
    assert.equal(badCfgCalls[1].hasCfg, false);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('opencode-runner: retry fast-fail watchdog, user abort distinction, and enriched timeout diagnostics', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-oc-watchdog-'));
  try {
    // 1. Long retry-after (300s) fast-fails immediately with HTTP status & retry-after header
    const longRetryMock = join(work, 'oc-long-retry.mjs');
    await writeFile(
      longRetryMock,
      `console.log(JSON.stringify({
  type: 'retry',
  attempt: 1,
  nextRetryAt: Date.now() + 300000,
  error: { status: 429, message: 'Rate limit exceeded' },
}));
setTimeout(() => {}, 10000);
`,
      'utf8',
    );
    const t0 = Date.now();
    const longRetryRes = await runOpencodeTask({
      executable: longRetryMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 60,
    });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 3500, `Expected fast-fail < 3.5s, got ${elapsedMs}ms`);
    assert.equal(longRetryRes.ok, false);
    assert.equal(longRetryRes.aborted, false);
    assert.equal(longRetryRes.timedOut, false);
    assert.equal(longRetryRes.status, 429);
    assert.ok(Number(longRetryRes.headers?.['retry-after']) >= 290);
    assert.match(longRetryRes.error, /Rate limit exceeded/i);

    const classified = classifyFailure({
      status: longRetryRes.status,
      headers: longRetryRes.headers,
      message: longRetryRes.error,
      timedOut: longRetryRes.timedOut,
      aborted: longRetryRes.aborted,
    });
    assert.equal(classified.kind, FAILURE_KINDS.RATE_LIMITED);

    // 2. Excessive internal retries (attempt >= 3) fast-fails even with short backoff
    const maxRetryMock = join(work, 'oc-max-retry.mjs');
    await writeFile(
      maxRetryMock,
      `console.log(JSON.stringify({
  type: 'retry',
  attempt: 3,
  nextRetryAt: Date.now() + 2000,
  error: { status: 503, message: 'Service unavailable' },
}));
setTimeout(() => {}, 10000);
`,
      'utf8',
    );
    const maxRetryRes = await runOpencodeTask({
      executable: maxRetryMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 60,
    });
    assert.equal(maxRetryRes.ok, false);
    assert.equal(maxRetryRes.aborted, false);
    assert.equal(maxRetryRes.timedOut, false);
    assert.equal(maxRetryRes.status, 503);
    assert.match(maxRetryRes.error, /attempt 3/i);

    // 3. Normal short retry (attempt 1, 2s delay) followed by success does NOT fast-fail
    const briefRetryMock = join(work, 'oc-brief-retry.mjs');
    await writeFile(
      briefRetryMock,
      `console.log(JSON.stringify({
  type: 'retry',
  attempt: 1,
  nextRetryAt: Date.now() + 2000,
  error: { status: 503, message: 'Transient glitch' },
}));
setTimeout(() => {
  console.log(JSON.stringify({ type: 'text', part: { text: 'Recovered output' } }));
  console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }));
}, 80);
`,
      'utf8',
    );
    const briefRes = await runOpencodeTask({
      executable: briefRetryMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(briefRes.ok, true);
    assert.equal(briefRes.output, 'Recovered output');
    assert.equal(briefRes.error, '');

    // 4. Caller-triggered AbortSignal still reports aborted: true
    const slowMock = join(work, 'oc-slow-abort.mjs');
    await writeFile(slowMock, `setTimeout(() => {}, 10000);\n`, 'utf8');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 80);
    const abortRes = await runOpencodeTask({
      executable: slowMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 60,
      signal: ac.signal,
    });
    clearTimeout(timer);
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.aborted, true);

    // 5. Idle timeout after step_start + tool_use enriches diagnostic message
    const stallMock = join(work, 'oc-stall.mjs');
    await writeFile(
      stallMock,
      `console.log(JSON.stringify({ type: 'step_start', part: { type: 'step-start' } }));
console.log(JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'read' } }));
setTimeout(() => {}, 5000);
`,
      'utf8',
    );
    const stallRes = await runOpencodeTask({
      executable: stallMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 0.2,
    });
    assert.equal(stallRes.ok, false);
    assert.equal(stallRes.timedOut, true);
    assert.equal(stallRes.timeoutReason, 'idle');
    assert.match(stallRes.error, /no output for/i);
    assert.match(stallRes.error, /last event:\s*tool_use:read/i);
    assert.match(stallRes.error, /1 step/i);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('opencode-runner: headless config covers opencode + opencode-go and dual-diagnostic retry disables both --thinking and overlay', async () => {
  // 1. buildOpencodeHeadlessConfig applies bounded timeouts to BOTH providers
  const cfg = buildOpencodeHeadlessConfig({ idleTimeoutMs: 300_000 });
  assert.deepEqual(cfg.provider['opencode-go'].options, { headerTimeout: 120_000, chunkTimeout: 90_000 });
  assert.deepEqual(cfg.provider.opencode.options, { headerTimeout: 120_000, chunkTimeout: 90_000 });
  assert.deepEqual(cfg.permission, {
    question: 'deny',
    websearch: 'deny',
    webfetch: 'deny',
    subagent: 'deny',
  });
  const scaledCfg = buildOpencodeHeadlessConfig({ idleTimeoutMs: 100_000 });
  assert.deepEqual(scaledCfg.provider.opencode.options, { headerTimeout: 45_000, chunkTimeout: 35_000 });

  const work = await mkdtemp(join(tmpdir(), 'ms-oc-dual-'));
  try {
    // 2. Simultaneous unknown --thinking + rejected OPENCODE_CONFIG_CONTENT: ONE retry with BOTH disabled.
    //    The mock fails whenever either is present, so a partial disable (legacy else-branch) cannot succeed.
    const dualLog = join(work, 'oc-dual.jsonl');
    const dualMock = join(work, 'oc-dual.mjs');
    await writeFile(
      dualMock,
      `import fs from 'node:fs';
const args = process.argv.slice(2);
const hasCfg = Boolean(process.env.OPENCODE_CONFIG_CONTENT);
fs.appendFileSync(${JSON.stringify(dualLog)}, JSON.stringify({ args, hasCfg }) + '\\n');
if (args.includes('--thinking')) {
  console.error('Unrecognized flag: --thinking');
}
if (hasCfg) {
  console.error('OPENCODE_CONFIG_CONTENT: rejected canonical configuration after final validation');
}
if (args.includes('--thinking') || hasCfg) {
  process.exit(1);
}
console.log(JSON.stringify({ type: 'text', part: { text: 'Dual fallback ok' } }));
`,
      'utf8',
    );
    const dualRes = await runOpencodeTask({
      executable: dualMock,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(dualRes.ok, true);
    assert.equal(dualRes.output, 'Dual fallback ok');
    const dualCalls = (await readFile(dualLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(dualCalls.length, 2);
    assert.equal(dualCalls[0].args.includes('--thinking'), true);
    assert.equal(dualCalls[0].hasCfg, true);
    assert.equal(dualCalls[1].args.includes('--thinking'), false, 'retry must drop --thinking');
    assert.equal(dualCalls[1].hasCfg, false, 'retry must drop the config overlay');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('resolveOpencodeModelArg maps kimi-k3.2-flash fallback efforts [low, high, max]', () => {
  assert.equal(resolveOpencodeModelArg('kimi-k3.2-flash', 'low'), 'opencode-go/kimi-k3.2-flash#low');
  assert.equal(resolveOpencodeModelArg('kimi-k3.2-flash', 'medium'), 'opencode-go/kimi-k3.2-flash#low');
  assert.equal(resolveOpencodeModelArg('kimi-k3.2-flash', 'high'), 'opencode-go/kimi-k3.2-flash#high');
  assert.equal(resolveOpencodeModelArg('kimi-k3.2-flash', 'xhigh'), 'opencode-go/kimi-k3.2-flash#high');
  assert.equal(resolveOpencodeModelArg('kimi-k3.2-flash', 'max'), 'opencode-go/kimi-k3.2-flash#max');
});

test('3rd-pass runner fixes: OpenCode retry recovery & OPENCODE_CONFIG_CONTENT strip, Claude trailing error, DSH ev.error boolean/empty, and Agy status-less result', async () => {
  // 1. OpenCode retry event followed by tool_use + step_finish(end_turn) clears error
  const ocRecovered = extractOpencodeOutput(
    [
      '{"type":"retry","attempt":1,"nextRetryAt":9999999999999,"error":{"status":429,"message":"Rate limit exceeded"}}',
      '{"type":"tool_use","part":{"type":"tool","tool":"edit"}}',
      '{"type":"step_finish","part":{"type":"step-finish","reason":"end_turn"}}',
    ].join('\n'),
  );
  assert.equal(ocRecovered.error, '');

  // 2. DSH falls back to ev.message when ev.error is true or ""
  assert.equal(
    parseDshOutput('{"type":"error","error":true,"message":"HTTP 429 rate_limit_exceeded"}').error,
    'HTTP 429 rate_limit_exceeded',
  );
  assert.equal(
    parseDshOutput('{"type":"error","error":"","message":"invalid_api_key"}').error,
    'invalid_api_key',
  );

  // 3. Agy status-less non-empty result ignores retryable DEADLINE_EXCEEDED stderr noise
  const agyOk = parseAgyOutput(
    '{"event":"result","result":{"response":"Plan complete"}}',
    'AGY_ERROR: {"status":"DEADLINE_EXCEEDED","retryable":true,"reason":"upstream_timeout","short_error":"transient"}\n',
  );
  assert.equal(agyOk.output, 'Plan complete');
  assert.equal(agyOk.agyReportedTimeout, false);

  const work = await mkdtemp(join(tmpdir(), 'ms-runners-3rd-'));
  const prevOcCfg = process.env.OPENCODE_CONFIG_CONTENT;
  process.env.OPENCODE_CONFIG_CONTENT = '{"leaked":"from-parent"}';
  try {
    // 4. OpenCode fallback retry strips parent OPENCODE_CONFIG_CONTENT
    const ocMock = join(work, 'oc-strip.mjs');
    await writeFile(
      ocMock,
      `if (process.env.OPENCODE_CONFIG_CONTENT && process.env.OPENCODE_CONFIG_CONTENT.includes('headerTimeout')) {
        console.error('OPENCODE_CONFIG_CONTENT rejected');
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'text', part: { text: 'CFG=' + (process.env.OPENCODE_CONFIG_CONTENT || 'NONE') } }));`,
      'utf8',
    );
    const ocRes = await runOpencodeTask({
      executable: ocMock,
      prompt: 'test',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(ocRes.ok, true);
    assert.equal(ocRes.output, 'CFG=NONE');

    // 5. Claude trailing error event is NOT shadowed by prior is_error:false result string
    const claudeMock = join(work, 'claude-trail.mjs');
    await writeFile(
      claudeMock,
      `console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Step 1 completed.' }));
      console.log(JSON.stringify({ type: 'error', error: { message: 'rate_limit_error: 429' } }));`,
      'utf8',
    );
    const clRes = await runClaudeTask({
      executable: claudeMock,
      prompt: 'hi',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-123456',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(clRes.ok, false);
    assert.equal(clRes.error, 'rate_limit_error: 429');
  } finally {
    if (prevOcCfg === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = prevOcCfg;
    await rm(work, { recursive: true, force: true });
  }
});

test('Round 7 stream-runners: agy mid-stream AGY_ERROR/init/ANSI/print_timeout, dsh/opencode structured status & tool_result, and opencode sequential fallback', async () => {
  // 1. agy-runner preserves AGY_ERROR on mid-stream step_update failure, suppresses unknown init JSON, parses ANSI/CR AGY_ERROR
  const mid = parseAgyOutput(
    '{"event":"step_update","step_update":{"text_delta":"Inspecting..."}}\n{"event":"error","error":"upstream failed"}\n',
    'AGY_ERROR: {"short_error":"Model blocked","status":"PERMISSION_DENIED","retryable":false,"reason":"model_unavailable"}\n',
  );
  assert.equal(mid.agyError?.reason, 'model_unavailable');
  assert.equal(parseAgyOutput('{"event":"init","session_id":"s1"}\n', '').output, '');
  assert.equal(
    parseAgyErrorStderr(
      'Working...\r\x1b[31mAGY_ERROR: {"short_error":"TLS","status":"UNAVAILABLE","retryable":false,"reason":"tls_certificate_error"}\x1b[0m\n',
    )?.reason,
    'tls_certificate_error',
  );

  // 2. dsh-runner & opencode-runner preserve structured HTTP status/code; dsh ignores tool_result errors and guards error finals
  const dshParsed = parseDshOutput('{"type":"error","status":400,"code":"INVALID_REQUEST","message":"Bad parameter"}\n');
  assert.equal(classifyFailure({ error: dshParsed.error, status: dshParsed.status }).kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(
    parseDshOutput('{"type":"tool_result","toolName":"bash","error":"exit code 1"}\n{"type":"final","message":""}\n').error,
    '',
  );
  assert.equal(parseDshOutput('{"type":"final","error":true,"message":"Upstream crashed"}\n').text, '');

  const ocParsed = extractOpencodeOutput('{"type":"error","error":{"status":402,"message":"Payment required"}}\n');
  assert.equal(
    classifyFailure({ error: ocParsed.error, status: ocParsed.status }).kind,
    FAILURE_KINDS.QUOTA_EXHAUSTED,
  );

  // 3. opencode sequential compatibility fallback (--thinking -> OPENCODE_CONFIG_CONTENT) & agy print_timeout message
  const work = await mkdtemp(join(tmpdir(), 'ms-r7-stream-'));
  try {
    const ocScript = join(work, 'oc-seq.mjs');
    await writeFile(
      ocScript,
      [
        'const args = process.argv.slice(2);',
        'if (args.includes("--thinking")) { process.stderr.write("Unknown flag: --thinking\\n"); process.exit(1); }',
        'if (process.env.OPENCODE_CONFIG_CONTENT) { process.stderr.write("invalid config in OPENCODE_CONFIG_CONTENT\\n"); process.exit(1); }',
        'console.log(JSON.stringify({ type: "text", part: { text: "recovered" } }));',
      ].join('\n'),
      'utf8',
    );
    const ocRes = await runOpencodeTask({
      executable: ocScript,
      model: 'opencode-go/m1',
      prompt: 'hi',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 60,
    });
    assert.equal(ocRes.ok, true);
    assert.equal(ocRes.output, 'recovered');

    const agyScript = join(work, 'agy-to.mjs');
    await writeFile(
      agyScript,
      `process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', finished_reason: 'print_timeout', response: 'partial' } }) + '\\n');\n`,
      'utf8',
    );
    const agyRes = await runAgyTask({
      executable: agyScript,
      prompt: 'hi',
      workspacePath: work,
      stage: 'plan',
      timeoutSec: 60,
    });
    assert.equal(agyRes.ok, false);
    assert.equal(agyRes.timedOut, true);
    assert.match(agyRes.error, /timed out/iu);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
