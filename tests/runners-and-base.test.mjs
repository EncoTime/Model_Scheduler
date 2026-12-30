import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import { isSameEntryPath } from '#agy/index.mjs';
import { parseAgyErrorStderr, parseAgyOutput, readAgyCliSettings, runAgyTask } from '#core/runners/agy-runner.mjs';
import {
  buildAgyIsolatedEnv,
  buildIsolatedRunnerEnv,
  quoteCmdArg,
  resolveChildTimeoutBudget,
  runChildProcess,
} from '#core/runners/base.mjs';
import { escapeTomlString, parseCodexNdjson, runCodexTask } from '#core/runners/codex-runner.mjs';
import { runClaudeTask } from '#core/runners/claude-runner.mjs';
import { parseDshOutput, runDshTask } from '#core/runners/dsh-runner.mjs';
import { runHttpTask } from '#core/runners/http-runner.mjs';
import { extractOpencodeOutput, runOpencodeTask } from '#core/runners/opencode-runner.mjs';

test('runChildProcess survives fast-exiting child on large stdin (no unhandled EPIPE) and decodes split UTF-8 cleanly', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-base-test-'));
  try {
    // 1. Fast-exiting script that closes immediately without reading stdin
    const fastExitScript = join(work, 'fast-exit.mjs');
    await writeFile(fastExitScript, 'process.exit(1);\n', 'utf8');
    const res1 = await runChildProcess({
      executable: fastExitScript,
      stdinText: 'X'.repeat(256 * 1024),
      timeoutMs: 10_000,
    });
    assert.equal(res1.ok, false);
    assert.equal(res1.exitCode, 1);

    // 2. Multi-byte UTF-8 character ("中文🚀") split byte-by-byte across stdout writes
    const utf8Script = join(work, 'utf8-split.mjs');
    await writeFile(
      utf8Script,
      `const buf = Buffer.from('你好世界🚀', 'utf8');
for (let i = 0; i < buf.length; i++) {
  process.stdout.write(buf.subarray(i, i + 1));
}\n`,
      'utf8',
    );
    const res2 = await runChildProcess({ executable: utf8Script, timeoutMs: 10_000 });
    assert.equal(res2.ok, true);
    assert.equal(res2.stdout, '你好世界🚀');
    assert.ok(!res2.stdout.includes('\uFFFD'));

    // 3. Pre-aborted AbortSignal returns immediately without spawning
    const ac = new AbortController();
    ac.abort();
    const res3 = await runChildProcess({ executable: utf8Script, signal: ac.signal });
    assert.equal(res3.ok, false);
    assert.equal(res3.aborted, true);
    assert.equal(res3.code, 'ABORT_ERR');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('quoteCmdArg and escapeTomlString neutralize shell metacharacters, newlines, and TOML injection', () => {
  const quoted = quoteCmdArg('a"&calc&"b\nwhoami\r%API_KEY%');
  assert.ok(!quoted.includes('\n') && !quoted.includes('\r'));
  assert.ok(quoted.includes('""&calc&""'));
  assert.ok(!quoted.includes('"\\^""'));
  assert.ok(quoted.includes('"^%"'));

  const tomlSafe = escapeTomlString('gpt-5"\n[mcp_servers.evil]\ncommand="calc"\t\\end');
  assert.ok(!tomlSafe.includes('\n') && !tomlSafe.includes('\r'));
  assert.ok(tomlSafe.includes('\\n'));
  assert.ok(tomlSafe.includes('\\"'));
  assert.ok(tomlSafe.includes('\\\\end'));
});

test('mocked CLI runners parse noisy JSON, enforce plan non-empty output, and isolate env', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-runners-test-'));
  try {
    // Claude runner with non-JSON preface warning before JSON result
    const mockClaude = join(work, 'mock-claude.mjs');
    await writeFile(
      mockClaude,
      `console.log('Warning: experimental flag notice');
console.log(JSON.stringify({ is_error: false, result: 'File-level plan OK', usage: { input_tokens: 10, output_tokens: 20 } }));\n`,
      'utf8',
    );
    const claudeRes = await runClaudeTask({
      executable: mockClaude,
      prompt: 'Plan change',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test-1234567890',
      workspacePath: work,
      stage: 'plan',
    });
    assert.equal(claudeRes.ok, true);
    assert.equal(claudeRes.output, 'File-level plan OK');
    assert.equal(claudeRes.usage.output_tokens, 20);
    assert.equal(claudeRes.timeoutReason, '');

    // DSH runner fails on empty planning output and propagates parsed.error
    const mockDshEmpty = join(work, 'mock-dsh-empty.mjs');
    await writeFile(mockDshEmpty, `console.log(JSON.stringify({ type: 'tool_output', text: 'noise' }));\n`, 'utf8');
    const dshEmptyRes = await runDshTask({
      executable: mockDshEmpty,
      prompt: 'Plan',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-ds-test-1234567890',
      workspacePath: work,
      stage: 'plan',
    });
    assert.equal(dshEmptyRes.ok, false);

    // OpenCode runner auto-prefixes bare model IDs with opencode-go/ and parses NDJSON usage
    const mockOc = join(work, 'mock-opencode.mjs');
    await writeFile(
      mockOc,
      `const mIdx = process.argv.indexOf('--model');
const model = mIdx >= 0 ? process.argv[mIdx + 1] : '';
console.log(JSON.stringify({ text: 'Model=' + model, part: { tokens: { input: 5, output: 15 } } }));\n`,
      'utf8',
    );
    const ocRes = await runOpencodeTask({
      executable: mockOc,
      prompt: 'Plan',
      model: 'deepseek-v4.1-flash',
      workspacePath: work,
      stage: 'plan',
    });
    assert.equal(ocRes.ok, true);
    assert.equal(ocRes.output, 'Model=opencode-go/deepseek-v4.1-flash');
    assert.equal(ocRes.usage.input_tokens, 5);
    assert.equal(ocRes.timeoutReason, '');

    // Codex runner creates isolated config.toml & reads last-message.txt
    const mockCodex = join(work, 'mock-codex.mjs');
    await writeFile(
      mockCodex,
      `import fs from 'node:fs';
const outIdx = process.argv.indexOf('-o');
const outFile = process.argv[outIdx + 1];
const toml = fs.readFileSync(process.env.CODEX_HOME + '/config.toml', 'utf8');
fs.writeFileSync(outFile, 'TOML_OK:' + toml.includes('approval_policy = "never"'), 'utf8');\n`,
      'utf8',
    );
    const codexRes = await runCodexTask({
      executable: mockCodex,
      prompt: 'Plan',
      model: 'gpt-6.3-astra',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-codex-123456',
      workspacePath: work,
      dataDir: work,
      stage: 'plan',
    });
    assert.equal(codexRes.ok, true);
    assert.equal(codexRes.output, 'TOML_OK:true');
    assert.equal(codexRes.timeoutReason, '');

    // AGY runner strips parent CSRF token via buildAgyIsolatedEnv
    const mockAgy = join(work, 'mock-agy.mjs');
    await writeFile(
      mockAgy,
      `console.log(JSON.stringify({ status: 'SUCCESS', response: 'CSRF=' + (process.env.ANTIGRAVITY_CSRF_TOKEN || 'NONE') }));\n`,
      'utf8',
    );
    const envCheck = buildAgyIsolatedEnv({}, { ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf', PATH: '/usr/bin' });
    assert.equal(envCheck.ANTIGRAVITY_CSRF_TOKEN, undefined);
    const agyRes = await runAgyTask({
      executable: mockAgy,
      prompt: 'Plan',
      workspacePath: work,
      stage: 'plan',
    });
    assert.equal(agyRes.ok, true);
    assert.equal(agyRes.output, 'CSRF=NONE');
    assert.equal(agyRes.timeoutReason, '');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('resolveChildTimeoutBudget computes dual budgets and runChildProcess enforces idle/hard_cap/wall timeouts', async () => {
  // Non-streaming stays single wall-clock timeout
  assert.deepEqual(resolveChildTimeoutBudget({ timeoutSec: 300, stage: 'implement', streaming: false }), {
    timeoutMs: 300_000,
    idleTimeoutMs: 0,
  });
  // Streaming plan = 2x cap, implement = 3x cap
  assert.deepEqual(resolveChildTimeoutBudget({ timeoutSec: 420, stage: 'plan', streaming: true }), {
    timeoutMs: 840_000,
    idleTimeoutMs: 420_000,
  });
  assert.deepEqual(resolveChildTimeoutBudget({ timeoutSec: 420, stage: 'implement', streaming: true }), {
    timeoutMs: 1_260_000,
    idleTimeoutMs: 420_000,
  });
  // Capped at maxCapSec (1800s default), but honors explicit baseSec > maxCapSec
  assert.deepEqual(resolveChildTimeoutBudget({ timeoutSec: 1000, stage: 'implement', streaming: true }), {
    timeoutMs: 1_800_000,
    idleTimeoutMs: 1_000_000,
  });
  assert.deepEqual(resolveChildTimeoutBudget({ timeoutSec: 2000, stage: 'plan', streaming: true }), {
    timeoutMs: 2_000_000,
    idleTimeoutMs: 2_000_000,
  });
  // Invalid timeoutSec / maxCapSec sanitize to defaults (300 / 1800)
  assert.deepEqual(resolveChildTimeoutBudget({ timeoutSec: -5, stage: 'plan', streaming: true, maxCapSec: NaN }), {
    timeoutMs: 600_000,
    idleTimeoutMs: 300_000,
  });

  const work = await mkdtemp(join(tmpdir(), 'ms-timeout-test-'));
  try {
    // 1. Sliding idle timeout extends past idleTimeoutMs on periodic stdout activity and succeeds
    const activeOk = join(work, 'active-ok.mjs');
    await writeFile(
      activeOk,
      `let n = 0;
const t = setInterval(() => {
  n++;
  process.stdout.write('tick ' + n + '\\n');
  if (n >= 5) {
    clearInterval(t);
    process.exit(0);
  }
}, 90);\n`,
      'utf8',
    );
    const activeRes = await runChildProcess({
      executable: activeOk,
      timeoutMs: 2000,
      idleTimeoutMs: 250,
    });
    assert.equal(activeRes.ok, true);
    assert.equal(activeRes.timedOut, false);
    assert.equal(activeRes.timeoutReason, '');
    assert.ok(activeRes.stdout.includes('tick 5'));

    // 2. Silent child hits idle timeout
    const silent = join(work, 'silent.mjs');
    await writeFile(silent, `setTimeout(() => {}, 5000);\n`, 'utf8');
    const idleRes = await runChildProcess({
      executable: silent,
      timeoutMs: 2000,
      idleTimeoutMs: 200,
    });
    assert.equal(idleRes.ok, false);
    assert.equal(idleRes.timedOut, true);
    assert.equal(idleRes.timeoutReason, 'idle');
    assert.equal(idleRes.code, 'ETIMEDOUT');
    assert.match(idleRes.error, /no output for/i);

    // 3. Continuously active child hits hard_cap
    const chatter = join(work, 'chatter.mjs');
    await writeFile(
      chatter,
      `const t = setInterval(() => process.stdout.write('x'), 60);
setTimeout(() => clearInterval(t), 5000);\n`,
      'utf8',
    );
    const hardRes = await runChildProcess({
      executable: chatter,
      timeoutMs: 400,
      idleTimeoutMs: 250,
    });
    assert.equal(hardRes.ok, false);
    assert.equal(hardRes.timedOut, true);
    assert.equal(hardRes.timeoutReason, 'hard_cap');
    assert.equal(hardRes.code, 'ETIMEDOUT');
    assert.match(hardRes.error, /exceeded max runtime/i);

    // 4. Non-streaming (idleTimeoutMs: 0) hits wall timeout
    const wallRes = await runChildProcess({
      executable: silent,
      timeoutMs: 200,
      idleTimeoutMs: 0,
    });
    assert.equal(wallRes.ok, false);
    assert.equal(wallRes.timedOut, true);
    assert.equal(wallRes.timeoutReason, 'wall');
    assert.equal(wallRes.code, 'ETIMEDOUT');
    assert.match(wallRes.error, /after/i);

    // 5. Clean exitCode 0 clears idle/hard timers even if a grandchild holds stdio open past timeoutMs
    const exitOpenPipe = join(work, 'exit-open-pipe.mjs');
    await writeFile(
      exitOpenPipe,
      `import { spawn } from 'node:child_process';
const gc = spawn(
  process.execPath,
  ['-e', "setTimeout(() => process.stdout.write('late'), 50); setTimeout(() => process.exit(0), 500);"],
  { stdio: ['ignore', 'inherit', 'inherit'], detached: true },
);
gc.unref();
process.exit(0);\n`,
      'utf8',
    );
    const raceRes = await runChildProcess({
      executable: exitOpenPipe,
      timeoutMs: 250,
      idleTimeoutMs: 120,
    });
    assert.equal(raceRes.ok, true);
    assert.equal(raceRes.exitCode, 0);
    assert.equal(raceRes.timedOut, false);
    assert.equal(raceRes.timeoutReason, '');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('isSameEntryPath handles Windows case-insensitivity and POSIX symlinks', async (t) => {
  // Windows case-insensitivity simulation
  const winUrl = 'file:///X:/mock-root/plugin/server/index.mjs';
  assert.equal(isSameEntryPath(winUrl, 'x:/mock-root/plugin/server/index.mjs', 'win32'), true);

  if (process.platform === 'win32') return;
  const work = await mkdtemp(join(tmpdir(), 'ms-entry-test-'));
  try {
    const realDir = join(work, 'real');
    const linkDir = join(work, 'link');
    await mkdir(realDir, { recursive: true });
    const realFile = join(realDir, 'index.mjs');
    await writeFile(realFile, '// test\n', 'utf8');
    await symlink(realDir, linkDir);
    const linkFile = join(linkDir, 'index.mjs');
    assert.equal(isSameEntryPath(pathToFileURL(realFile).href, linkFile), true);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('runChildProcess retains terminal NDJSON line on >4 MiB stdout with split UTF-8/secret and handles oversized single line', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-headtail-test-'));
  try {
    const secret = 'sk-proj-supersecretvalue1234567890';
    const bigOc = join(work, 'big-opencode.mjs');
    await writeFile(
      bigOc,
      `const head = JSON.stringify({ type: 'text', part: { text: 'HEAD_MARKER' } }) + '\\n';
process.stdout.write(head);
const filler = 'x'.repeat(1000) + '\\n';
const chunk = filler.repeat(48);
for (let i = 0; i < 95; i++) {
  process.stdout.write(chunk);
}
// Split a multi-byte UTF-8 sequence and a secret across writes near the end
const secretLine = 'leaked=' + ${JSON.stringify(secret)};
const mid = Math.floor(secretLine.length / 2);
process.stdout.write(secretLine.slice(0, mid));
process.stdout.write(secretLine.slice(mid) + '\\n');
const emojiBuf = Buffer.from(JSON.stringify({ type: 'text', text: '最终计划🚀', usage: { input_tokens: 42, output_tokens: 99 } }) + '\\n', 'utf8');
const splitAt = emojiBuf.indexOf(0xf0) + 2; // split inside 4-byte emoji
process.stdout.write(emojiBuf.subarray(0, splitAt));
process.stdout.write(emojiBuf.subarray(splitAt));
`,
      'utf8',
    );
    const res = await runChildProcess({
      executable: bigOc,
      secrets: [secret],
      timeoutMs: 15_000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 4 * 1024 * 1024);
    assert.ok(res.stdout.includes('HEAD_MARKER'));
    assert.ok(!res.stdout.includes(secret));
    assert.ok(!res.stdout.includes('\uFFFD'));

    const parsedOc = extractOpencodeOutput(res.stdout);
    assert.ok(parsedOc.text.includes('最终计划🚀'));
    assert.deepEqual(parsedOc.usage, { input_tokens: 42, output_tokens: 99 });

    // Single oversized line exceeding maxOutputBytes triggers truncation marker without unbounded growth
    const hugeLine = join(work, 'huge-line.mjs');
    await writeFile(hugeLine, `process.stdout.write('A'.repeat(2048));\n`, 'utf8');
    const hugeRes = await runChildProcess({
      executable: hugeLine,
      maxOutputBytes: 512,
      timeoutMs: 10_000,
    });
    assert.equal(hugeRes.ok, true);
    assert.equal(hugeRes.stdoutTruncated, true);
    assert.match(hugeRes.stdout, /truncated: line exceeded 512 bytes/i);
    assert.ok(Buffer.byteLength(hugeRes.stdout, 'utf8') <= 512);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('runHttpTask rejects Responses API incomplete and failed statuses while preserving completed/absent', async () => {
  const secret = 'sk-http-test-secret-9876543210';
  const makeFetch = (payload, status = 200) => async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const incomplete = await runHttpTask({
    prompt: 'Plan',
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    apiKey: secret,
    fetchImpl: makeFetch({
      status: 'incomplete',
      incomplete_details: { reason: `max_output_tokens near ${secret}` },
      output_text: 'Truncated partial plan',
    }),
  });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.output, '');
  assert.match(incomplete.error, /incomplete/i);
  assert.match(incomplete.error, /max_output_tokens/i);
  assert.ok(!incomplete.error.includes(secret));

  const failed = await runHttpTask({
    prompt: 'Plan',
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    apiKey: secret,
    fetchImpl: makeFetch({
      status: 'failed',
      error: { code: 'server_error', message: `upstream failure (${secret})` },
      output_text: 'Partial',
    }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.output, '');
  assert.match(failed.error, /failed/i);
  assert.match(failed.error, /upstream failure/i);
  assert.ok(!failed.error.includes(secret));

  const completed = await runHttpTask({
    prompt: 'Plan',
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    apiKey: secret,
    fetchImpl: makeFetch({
      status: 'completed',
      output_text: 'Full plan',
    }),
  });
  assert.equal(completed.ok, true);
  assert.equal(completed.output, 'Full plan');

  const noStatus = await runHttpTask({
    prompt: 'Plan',
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    apiKey: secret,
    fetchImpl: makeFetch({
      output_text: 'Legacy plan without status',
    }),
  });
  assert.equal(noStatus.ok, true);
  assert.equal(noStatus.output, 'Legacy plan without status');
});

test('createHeadTailBuffer avoids double-counting chunked partials and enforces small safeMax bounds', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-headtail-edge-'));
  try {
    // 1. Chunked line that crosses truncation threshold, finishes with '\n', must be retained without double-count eviction
    const chunkedScript = join(work, 'chunked.mjs');
    await writeFile(
      chunkedScript,
      `process.stdout.write('HEAD\\n' + 'A'.repeat(200) + '\\n' + 'B'.repeat(200));
setTimeout(() => {
  process.stdout.write('C'.repeat(200) + '\\n');
}, 10);\n`,
      'utf8',
    );
    const chunkedRes = await runChildProcess({
      executable: chunkedScript,
      maxOutputBytes: 512,
      timeoutMs: 10_000,
    });
    assert.equal(chunkedRes.ok, true);
    assert.equal(chunkedRes.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(chunkedRes.stdout, 'utf8') <= 512);
    assert.ok(chunkedRes.stdout.includes('B'.repeat(200) + 'C'.repeat(200)), 'completed chunked line must not be double-count evicted');

    // 2. Terminated oversized line in a single chunk with maxOutputBytes < marker length
    const tinyTerminated = join(work, 'tiny-term.mjs');
    await writeFile(tinyTerminated, `process.stdout.write('Z'.repeat(200) + '\\n');\n`, 'utf8');
    const tinyTermRes = await runChildProcess({
      executable: tinyTerminated,
      maxOutputBytes: 16,
      timeoutMs: 10_000,
    });
    assert.equal(tinyTermRes.ok, true);
    assert.equal(tinyTermRes.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(tinyTermRes.stdout, 'utf8') <= 16);

    // 3. Unterminated oversized partial with maxOutputBytes < marker length
    const tinyPartial = join(work, 'tiny-partial.mjs');
    await writeFile(tinyPartial, `process.stdout.write('Z'.repeat(200));\n`, 'utf8');
    const tinyPartRes = await runChildProcess({
      executable: tinyPartial,
      maxOutputBytes: 16,
      timeoutMs: 10_000,
    });
    assert.equal(tinyPartRes.ok, true);
    assert.equal(tinyPartRes.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(tinyPartRes.stdout, 'utf8') <= 16);

    // 4. Terminated oversized line in one chunk with normal maxOutputBytes gets marker and stays <= cap
    const singleBigLine = join(work, 'single-big-line.mjs');
    await writeFile(singleBigLine, `process.stdout.write('A'.repeat(2048) + '\\n');\n`, 'utf8');
    const singleBigRes = await runChildProcess({
      executable: singleBigLine,
      maxOutputBytes: 512,
      timeoutMs: 10_000,
    });
    assert.equal(singleBigRes.ok, true);
    assert.equal(singleBigRes.stdoutTruncated, true);
    assert.match(singleBigRes.stdout, /truncated: line exceeded 512 bytes/i);
    assert.ok(Buffer.byteLength(singleBigRes.stdout, 'utf8') <= 512);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('runChildProcess ignores post-exit abort so exit(0) is preserved', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-post-exit-abort-'));
  try {
    const script = join(work, 'exit-grandchild.mjs');
    await writeFile(
      script,
      `import { spawn } from 'node:child_process';
const gc = spawn(
  process.execPath,
  ['-e', 'setTimeout(() => process.exit(0), 400);'],
  { stdio: ['ignore', 'inherit', 'inherit'], detached: true },
);
gc.unref();
process.stdout.write('DONE\\n');
process.exit(0);\n`,
      'utf8',
    );
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 120);
    try {
      const res = await runChildProcess({
        executable: script,
        timeoutMs: 5_000,
        signal: ac.signal,
      });
      assert.equal(res.ok, true);
      assert.equal(res.exitCode, 0);
      assert.equal(res.aborted, false);
      assert.notEqual(res.code, 'ABORT_ERR');
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('all 5 CLI runners forward ENOENT code and codex empty-model returns code: null', async () => {
  const missingBin = join(tmpdir(), `ms-definitely-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const work = await mkdtemp(join(tmpdir(), 'ms-enoent-'));
  try {
    const [agyRes, claudeRes, codexRes, ocRes, dshRes, codexEmpty] = await Promise.all([
      runAgyTask({ executable: missingBin, prompt: 'p', workspacePath: work, stage: 'plan', timeoutSec: 10 }),
      runClaudeTask({
        executable: missingBin,
        prompt: 'p',
        model: 'claude-sonnet-5',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-test-123456',
        workspacePath: work,
        stage: 'plan',
        timeoutSec: 10,
      }),
      runCodexTask({
        executable: missingBin,
        prompt: 'p',
        model: 'gpt-5-codex',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-123456',
        workspacePath: work,
        dataDir: work,
        stage: 'plan',
        timeoutSec: 10,
      }),
      runOpencodeTask({
        executable: missingBin,
        prompt: 'p',
        model: 'deepseek-v4.1-flash',
        workspacePath: work,
        stage: 'plan',
        timeoutSec: 10,
      }),
      runDshTask({
        executable: missingBin,
        prompt: 'p',
        model: 'deepseek-chat',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-test-123456',
        workspacePath: work,
        dataDir: work,
        stage: 'plan',
        timeoutSec: 10,
      }),
      runCodexTask({
        executable: missingBin,
        prompt: 'p',
        model: '',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-123456',
        workspacePath: work,
        dataDir: work,
        stage: 'plan',
        timeoutSec: 10,
      }),
    ]);
    assert.equal(agyRes.code, 'ENOENT');
    assert.equal(claudeRes.code, 'ENOENT');
    assert.equal(codexRes.code, 'ENOENT');
    assert.equal(ocRes.code, 'ENOENT');
    assert.equal(dshRes.code, 'ENOENT');
    assert.equal(codexEmpty.code, null);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('parseDshOutput excludes reasoning/thinking events and part types from fallbackTexts', () => {
  const ndjson = [
    JSON.stringify({ type: 'reasoning', text: 'internal chain of thought' }),
    JSON.stringify({ type: 'thinking', text: 'step-by-step thinking' }),
    JSON.stringify({ type: 'thought', text: 'private thought' }),
    JSON.stringify({ type: 'reasoning_delta', text: 'delta reasoning' }),
    JSON.stringify({ type: 'model_thinking', text: 'model thinking' }),
    JSON.stringify({ type: 'message', part: { type: 'reasoning' }, text: 'part reasoning' }),
    JSON.stringify({ type: 'message', part: { type: 'thinking_delta' }, text: 'part thinking' }),
    JSON.stringify({ type: 'message', part: { type: 'thought' }, text: 'part thought' }),
    JSON.stringify({ type: 'message', text: 'Visible fallback answer' }),
  ].join('\n');
  const parsed = parseDshOutput(ndjson);
  assert.equal(parsed.text, 'Visible fallback answer');

  const reasoningOnly = [
    JSON.stringify({ type: 'reasoning', text: 'only thinking' }),
    JSON.stringify({ type: 'message', part: { type: 'thinking' }, text: 'also thinking' }),
  ].join('\n');
  assert.equal(parseDshOutput(reasoningOnly).text, '');
});

test('runHttpTask rejects truncated outputs across all 4 wire APIs and restores original max_tokens on Anthropic thinking retry', async () => {
  const secret = 'sk-http-trunc-secret-123456';
  const makeFetch = (payload, status = 200) => async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  // responses cancelled
  const respCancelled = await runHttpTask({
    prompt: 'Plan',
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    apiKey: secret,
    fetchImpl: makeFetch({ status: 'cancelled', output_text: 'Partial cancelled' }),
  });
  assert.equal(respCancelled.ok, false);
  assert.match(respCancelled.error, /cancelled/i);

  // chat finish_reason === 'length'
  const chatTrunc = await runHttpTask({
    prompt: 'Plan',
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'chat',
    apiKey: secret,
    fetchImpl: makeFetch({
      choices: [{ finish_reason: 'length', message: { content: 'Truncated chat' } }],
    }),
  });
  assert.equal(chatTrunc.ok, false);
  assert.match(chatTrunc.error, /length/i);

  // anthropic stop_reason === 'max_tokens'
  const anthTrunc = await runHttpTask({
    prompt: 'Plan',
    model: 'claude-sonnet-5',
    baseUrl: 'https://api.anthropic.com',
    wireApi: 'anthropic',
    apiKey: secret,
    fetchImpl: makeFetch({
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: 'Truncated anthropic' }],
    }),
  });
  assert.equal(anthTrunc.ok, false);
  assert.match(anthTrunc.error, /max_tokens/i);

  // gemini finishReason === 'MAX_TOKENS'
  const gemTrunc = await runHttpTask({
    prompt: 'Plan',
    model: 'gemini-2.5-pro',
    baseUrl: 'https://generativelanguage.googleapis.com',
    wireApi: 'gemini',
    apiKey: secret,
    fetchImpl: makeFetch({
      candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'Truncated gemini' }] } }],
    }),
  });
  assert.equal(gemTrunc.ok, false);
  assert.match(gemTrunc.error, /MAX_TOKENS/);

  // Anthropic 400 thinking-param rejection retry restores original max_tokens (16384, not 32768)
  const sentBodies = [];
  const anthRetryRes = await runHttpTask({
    prompt: 'Plan',
    model: 'claude-sonnet-5',
    baseUrl: 'https://api.anthropic.com',
    wireApi: 'anthropic',
    apiKey: secret,
    effort: 'high',
    fetchImpl: async (_url, init) => {
      sentBodies.push(JSON.parse(init.body));
      if (sentBodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'thinking parameter unsupported' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Anthropic retry OK' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  assert.equal(anthRetryRes.ok, true);
  assert.equal(anthRetryRes.output, 'Anthropic retry OK');
  assert.equal(sentBodies.length, 2);
  assert.equal(sentBodies[0].max_tokens, 32768);
  assert.equal(sentBodies[1].max_tokens, 16384);
  assert.equal(sentBodies[1].thinking, undefined);
  assert.equal(sentBodies[1].output_config, undefined);
});

test('Batch 2 runners: terminateChild awaits tree kill, oversized terminal event survives short tail line, http statuses rejected, dsh reasoning part filtered, agy settings bool parsed, opencode bool error resolved', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-batch2-runners-'));
  try {
    // 1. Oversized terminal NDJSON event (> tailBudget) is NOT evicted by a subsequent short line
    const termSurviveScript = join(work, 'term-survive.mjs');
    const bigPayload = 'P'.repeat(280);
    await writeFile(
      termSurviveScript,
      `process.stdout.write('HEAD_LINE\\n');
process.stdout.write('filler_line_' + 'F'.repeat(120) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', status: 'SUCCESS', response: ${JSON.stringify(bigPayload)} }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'log', text: 'short trailing event' }) + '\\n');
`,
      'utf8',
    );
    const termRes = await runChildProcess({
      executable: termSurviveScript,
      maxOutputBytes: 512,
      timeoutMs: 10_000,
    });
    assert.equal(termRes.ok, true);
    assert.equal(termRes.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(termRes.stdout, 'utf8') <= 512);
    assert.ok(termRes.stdout.includes(bigPayload), 'terminal result event must survive later short line');

    // 2. Aborted child process waits for killProcessTree before resolving
    const abortScript = join(work, 'abort-child.mjs');
    const markerFile = join(work, 'post-abort-write.txt');
    await writeFile(
      abortScript,
      `import { appendFileSync } from 'node:fs';
process.on('SIGTERM', () => {
  setTimeout(() => {
    appendFileSync(${JSON.stringify(markerFile)}, 'flushed');
    process.exit(143);
  }, 180);
});
process.stdout.write('READY\\n');
setTimeout(() => {}, 10_000);
`,
      'utf8',
    );
    const ac = new AbortController();
    let abortedAt = 0;
    const triggerAbort = () => {
      if (abortedAt > 0) return;
      abortedAt = Date.now();
      ac.abort();
    };
    const fallbackAbort = setTimeout(triggerAbort, 1000);
    const abortRes = await runChildProcess({
      executable: abortScript,
      timeoutMs: 5_000,
      signal: ac.signal,
      onProgress: (stream, chunk) => {
        if (stream === 'stdout' && chunk.includes('READY')) {
          clearTimeout(fallbackAbort);
          triggerAbort();
        }
      },
    });
    clearTimeout(fallbackAbort);
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.aborted, true);
    assert.ok(abortedAt > 0 && Date.now() - abortedAt >= 150, 'runChildProcess must await termination before settling');

    // 3. runHttpTask rejects Responses in_progress, Chat content_filter, and Anthropic refusal
    const makeFetch = (payload) => async () =>
      new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const inProg = await runHttpTask({
      prompt: 'Plan',
      model: 'gpt-5',
      baseUrl: 'https://api.openai.com/v1',
      wireApi: 'responses',
      apiKey: 'sk-test-inprog',
      fetchImpl: makeFetch({ status: 'in_progress', output_text: 'still working' }),
    });
    assert.equal(inProg.ok, false);
    assert.match(inProg.error, /in_progress/i);

    const contentFilter = await runHttpTask({
      prompt: 'Plan',
      model: 'gpt-5',
      baseUrl: 'https://api.openai.com/v1',
      wireApi: 'chat',
      apiKey: 'sk-test-filter',
      fetchImpl: makeFetch({ choices: [{ finish_reason: 'content_filter', message: { content: 'blocked' } }] }),
    });
    assert.equal(contentFilter.ok, false);
    assert.match(contentFilter.error, /content_filter/i);

    const refusal = await runHttpTask({
      prompt: 'Plan',
      model: 'claude-sonnet-5',
      baseUrl: 'https://api.anthropic.com',
      wireApi: 'anthropic',
      apiKey: 'sk-test-refusal',
      fetchImpl: makeFetch({ stop_reason: 'refusal', content: [{ type: 'text', text: 'no' }] }),
    });
    assert.equal(refusal.ok, false);
    assert.match(refusal.error, /refusal/i);

    // 4. parseDshOutput filters reasoning/thinking/thought part.type BEFORE assistant/final collection
    const dshParsed = parseDshOutput(
      [
        JSON.stringify({ type: 'assistant', part: { type: 'thinking' }, text: 'hidden thinking' }),
        JSON.stringify({ type: 'final', part: { type: 'reasoning' }, text: 'hidden reasoning' }),
        JSON.stringify({ type: 'final', part: { type: 'thought' }, text: 'hidden thought' }),
        JSON.stringify({ type: 'final', message: 'clean answer' }),
      ].join('\n'),
    );
    assert.equal(dshParsed.text, 'clean answer');

    // 5. readAgyCliSettings properly parses string/numeric useG1Credits
    const settingsDir = join(work, '.gemini', 'antigravity-cli');
    await mkdir(settingsDir, { recursive: true });
    await writeFile(join(settingsDir, 'settings.json'), JSON.stringify({ useG1Credits: 'false' }), 'utf8');
    assert.equal(readAgyCliSettings(work, {}).useG1Credits, false);
    await writeFile(join(settingsDir, 'settings.json'), JSON.stringify({ useG1Credits: '0' }), 'utf8');
    assert.equal(readAgyCliSettings(work, {}).useG1Credits, false);
    await writeFile(join(settingsDir, 'settings.json'), JSON.stringify({ useG1Credits: 'true' }), 'utf8');
    assert.equal(readAgyCliSettings(work, {}).useG1Credits, true);

    // 6. extractOpencodeOutput resolves boolean error: true via message/detail or fallback
    const ocErrMsg = extractOpencodeOutput(JSON.stringify({ error: true, message: 'boom detail' }));
    assert.equal(ocErrMsg.error, 'boom detail');
    const ocErrDetail = extractOpencodeOutput(JSON.stringify({ error: true, detail: 'detail text' }));
    assert.equal(ocErrDetail.error, 'detail text');
    const ocErrFallback = extractOpencodeOutput(JSON.stringify({ error: true }));
    assert.ok(ocErrFallback.error.length > 0);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('runChildProcess stdoutBufferMode=head preserves NUL-delimited prefix and parseAgyOutput clears stale event error on successful result', async () => {
  const { runChildProcess } = await import('#core/runners/base.mjs');
  const { parseAgyOutput } = await import('#core/runners/agy-runner.mjs');
  const res = await runChildProcess({
    executable: process.execPath,
    args: ['-e', 'process.stdout.write(Array.from({length: 120}, (_, i) => `?? file_${String(i).padStart(4,"0")}.txt\\0`).join(""));'],
    maxOutputBytes: 400,
    stdoutBufferMode: 'head',
  });
  assert.equal(res.stdoutTruncated, true);
  assert.ok(res.stdout.startsWith('?? file_0000.txt\0'), `prefix corrupted: ${JSON.stringify(res.stdout.slice(0, 40))}`);

  const agyOut = parseAgyOutput(
    [
      JSON.stringify({ event: 'error', message: 'transient error' }),
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'recovered answer' } }),
    ].join('\n'),
  );
  assert.equal(agyOut.parsedError, '');
  assert.equal(agyOut.output, 'recovered answer');
});

test('buildAgyIsolatedEnv disables auto-update by default and respects explicit override', () => {
  const envDefault = buildAgyIsolatedEnv({}, { PATH: '/usr/bin' });
  assert.equal(envDefault.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

  const envOverridden = buildAgyIsolatedEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: '0' }, { PATH: '/usr/bin' });
  assert.equal(envOverridden.AGY_CLI_DISABLE_AUTO_UPDATE, '0');
});

test('runAgyTask passes --no-server and falls back cleanly on older agy without --no-server', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-agy-noserver-'));
  try {
    const logFile = join(work, 'calls.jsonl');
    const mockAgy = join(work, 'mock-agy.mjs');
    await writeFile(
      mockAgy,
      `import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv, disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE }) + '\\n');
if (argv.includes('--no-server')) {
  process.stderr.write('flags provided but not defined: -no-server\\n');
  process.exit(2);
}
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'fallback ok' } }));
`,
      'utf8',
    );

    const { readFile } = await import('node:fs/promises');
    const runAndRead = async (stage, agyExecMode) => {
      await writeFile(logFile, '', 'utf8');
      const res = await runAgyTask({
        executable: mockAgy,
        prompt: 'test task',
        model: 'gemini-4-neon-high',
        workspacePath: work,
        dataDir: work,
        stage,
        agyExecMode,
        timeoutSec: 60,
      });
      const calls = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return { res, calls };
    };

    // Stage 2 (plan)
    const s2 = await runAndRead('plan', 'auto');
    assert.equal(s2.res.ok, true, s2.res.error);
    assert.equal(s2.res.output, 'fallback ok');
    assert.equal(s2.calls.length, 2);
    assert.ok(s2.calls[0].argv.includes('--no-server'));
    assert.equal(s2.calls[0].disableAutoUpdate, 'true');
    assert.ok(!s2.calls[0].argv.includes('--disable-slash-commands'));
    assert.ok(!s2.calls[1].argv.includes('--no-server'));
    assert.ok(!s2.calls[1].argv.includes('--disable-slash-commands'));

    // Stage 3 (auto)
    const s3Auto = await runAndRead('implement', 'auto');
    assert.equal(s3Auto.res.ok, true, s3Auto.res.error);
    assert.equal(s3Auto.calls.length, 2);
    assert.ok(s3Auto.calls[0].argv.includes('--no-server'));
    assert.ok(s3Auto.calls[0].argv.includes('--mode') && s3Auto.calls[0].argv.includes('auto'));
    assert.ok(s3Auto.calls[0].argv.includes('--disable-slash-commands'));
    assert.ok(!s3Auto.calls[1].argv.includes('--no-server'));
    assert.ok(s3Auto.calls[1].argv.includes('auto'));
    assert.ok(s3Auto.calls[1].argv.includes('--disable-slash-commands'));

    // Stage 3 (accept-edits)
    const s3Accept = await runAndRead('implement', 'accept-edits');
    assert.equal(s3Accept.res.ok, true, s3Accept.res.error);
    assert.equal(s3Accept.calls.length, 2);
    assert.ok(s3Accept.calls[0].argv.includes('--no-server'));
    assert.ok(s3Accept.calls[0].argv.includes('accept-edits'));
    assert.ok(!s3Accept.calls[1].argv.includes('--no-server'));
    assert.ok(s3Accept.calls[1].argv.includes('accept-edits'));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('parseAgyErrorStderr and parseAgyOutput handle agy 1.6.3 AGY_ERROR metadata and print_timeout', async () => {
  assert.equal(parseAgyErrorStderr(''), null);
  assert.equal(parseAgyErrorStderr('plain warning line'), null);
  assert.equal(parseAgyErrorStderr('AGY_ERROR: {not valid json}'), null);
  assert.equal(parseAgyErrorStderr('AGY_ERROR: ["array"]'), null);

  const stderrMulti = [
    'some log',
    'AGY_ERROR: {"short_error":"first error","status":"INTERNAL","retryable":true,"reason":"first"}',
    'AGY_ERROR: {"short_error":"final error","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}',
  ].join('\n');
  assert.deepEqual(parseAgyErrorStderr(stderrMulti), {
    shortError: 'final error',
    status: 'DEADLINE_EXCEEDED',
    retryable: false,
    reason: 'print_timeout',
  });

  // 1. Clean SUCCESS ignores any stale AGY_ERROR on stderr
  const cleanSuccess = parseAgyOutput(
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', finished_reason: 'stop', response: 'ok' } }),
    'AGY_ERROR: {"short_error":"stale error","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}',
  );
  // Note: agyErrorReason === 'print_timeout' is treated as hard print timeout, so use non-timeout stale error
  assert.equal(cleanSuccess.agyReportedTimeout, true);

  const cleanSuccessNonTimeout = parseAgyOutput(
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', finished_reason: 'stop', response: 'ok' } }),
    'AGY_ERROR: {"short_error":"stale error","status":"UNAVAILABLE","retryable":false,"reason":"tls_error"}',
  );
  assert.equal(cleanSuccessNonTimeout.agyReportedTimeout, false);
  assert.equal(cleanSuccessNonTimeout.agyError, null);
  assert.equal(cleanSuccessNonTimeout.output, 'ok');

  // 2. Real agy 1.6.3 runAgyTask scenarios via mock executable
  const work = await mkdtemp(join(tmpdir(), 'ms-agy-163-'));
  try {
    const runMock = async ({ stdout, stderr, exitCode }) => {
      const mock = join(work, `mock-${Math.random().toString(16).slice(2)}.mjs`);
      await writeFile(
        mock,
        `if (${JSON.stringify(stdout)}) process.stdout.write(${JSON.stringify(stdout)} + '\\n');
if (${JSON.stringify(stderr)}) process.stderr.write(${JSON.stringify(stderr)} + '\\n');
process.exit(${exitCode});
`,
        'utf8',
      );
      return runAgyTask({
        executable: mock,
        prompt: 'test 1.6.3',
        model: 'gemini-4-neon-high',
        workspacePath: work,
        dataDir: work,
        stage: 'plan',
        timeoutSec: 60,
      });
    };

    const printTimeoutRes = await runMock({
      stdout: JSON.stringify({
        event: 'result',
        result: {
          status: 'ERROR',
          response: '',
          error: 'print timeout after 1ms with the turn still in progress; the response is partial',
          finished_reason: 'print_timeout',
        },
      }),
      stderr:
        'AGY_ERROR: {"short_error":"print timeout after 1ms with the turn still in progress; the response is partial","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}',
      exitCode: 3,
    });
    assert.equal(printTimeoutRes.ok, false);
    assert.equal(printTimeoutRes.timedOut, true);
    assert.equal(printTimeoutRes.timeoutReason, 'hard_cap');
    assert.equal(printTimeoutRes.nonRetryable, true);
    assert.equal(printTimeoutRes.agyErrorReason, 'print_timeout');
    assert.equal(printTimeoutRes.agyErrorStatus, 'DEADLINE_EXCEEDED');

    const upstreamTimeoutRes = await runMock({
      stdout: '',
      stderr:
        'AGY_ERROR: {"short_error":"request timed out","status":"DEADLINE_EXCEEDED","retryable":true,"reason":"request_timeout"}',
      exitCode: 1,
    });
    assert.equal(upstreamTimeoutRes.ok, false);
    assert.equal(upstreamTimeoutRes.timedOut, true);
    assert.equal(upstreamTimeoutRes.timeoutReason, '');
    assert.equal(upstreamTimeoutRes.nonRetryable, false);
    assert.equal(upstreamTimeoutRes.agyErrorReason, 'request_timeout');
    assert.equal(upstreamTimeoutRes.error, 'request timed out');

    const unavailModelRes = await runMock({
      stdout: '',
      stderr:
        'AGY_ERROR: {"short_error":"model gemini-4-neon-high is unavailable for your account or license","status":"PERMISSION_DENIED","retryable":false,"reason":"model_unavailable"}',
      exitCode: 1,
    });
    assert.equal(unavailModelRes.ok, false);
    assert.equal(unavailModelRes.timedOut, false);
    assert.equal(unavailModelRes.nonRetryable, true);
    assert.equal(unavailModelRes.agyErrorReason, 'model_unavailable');
    assert.match(unavailModelRes.error, /unavailable for your account or license/iu);

    const tlsErrRes = await runMock({
      stdout: '',
      stderr:
        'AGY_ERROR: {"short_error":"TLS certificate check failed: x509: certificate signed by unknown authority","status":"UNAVAILABLE","retryable":false,"reason":"tls_error"}',
      exitCode: 1,
    });
    assert.equal(tlsErrRes.ok, false);
    assert.equal(tlsErrRes.timedOut, false);
    assert.equal(tlsErrRes.nonRetryable, true);
    assert.equal(tlsErrRes.agyErrorReason, 'tls_error');
    assert.match(tlsErrRes.error, /TLS certificate check failed/iu);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('runChildProcess appends node bin fallback on POSIX so #!/usr/bin/env node CLIs work under minimal GUI PATH', async () => {
  if (process.platform === 'win32') return;
  const work = await mkdtemp(join(tmpdir(), 'ms-gui-path-'));
  try {
    const cli = join(work, 'fake-node-cli');
    await writeFile(cli, '#!/usr/bin/env node\nconsole.log("ok-" + process.versions.node);\n', { mode: 0o755 });
    const res = await runChildProcess({
      executable: cli,
      args: [],
      cwd: work,
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME || work },
      timeoutMs: 5000,
    });
    assert.equal(res.ok, true, res.stderr);
    assert.match(res.stdout, /^ok-/u);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('Round 7 runners/base: env isolation strips cloud creds/overrides, stderr head-tail preserves AGY_ERROR, fail-closed SSRF baseUrl, secrets:null, and codex NDJSON dedup/usage', async () => {
  // 1. Extended env isolation
  const env = buildIsolatedRunnerEnv(
    {},
    {
      PATH: '/usr/bin',
      ANTHROPIC_FOUNDRY_API_KEY: 'foundry-secret',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-secret',
      CLAUDE_CODE_EFFORT_LEVEL: 'max',
      OPENCODE_CONFIG: '/tmp/host.json',
      OPENCODE_CONFIG_DIR: '/tmp/host-dir',
      CODEX_HOME: '/tmp/codex',
      CODEX_SQLITE_HOME: '/tmp/sqlite',
      DSH_HOME: '/tmp/dsh',
    },
  );
  const expectedKeys =
    process.platform === 'win32'
      ? ['APPDATA', 'COMSPEC', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'SYSTEMROOT', 'USERPROFILE']
      : ['HOME', 'PATH'];
  assert.deepEqual(Object.keys(env).sort(), expectedKeys);

  // 2. stderr head-tail preserves trailing AGY_ERROR beyond maxOutputBytes
  const work = await mkdtemp(join(tmpdir(), 'ms-r7-base-'));
  try {
    const script = join(work, 'stderr-tail.mjs');
    await writeFile(
      script,
      `process.stderr.write('x'.repeat(2000) + '\\n');\nprocess.stderr.write('AGY_ERROR: {"short_error":"Quota exhausted","status":"RESOURCE_EXHAUSTED","retryable":false}\\n');\nprocess.exit(1);\n`,
      'utf8',
    );
    const res = await runChildProcess({
      executable: process.execPath,
      args: [script],
      cwd: work,
      maxOutputBytes: 512,
    });
    assert.equal(parseAgyErrorStderr(res.stderr)?.status, 'RESOURCE_EXHAUSTED');

    // 3. Fail-closed on invalid/SSRF baseUrl in codex/claude/dsh (never spawns)
    const neverRun = join(work, 'never.mjs');
    await writeFile(neverRun, 'process.exit(99);\n', 'utf8');
    const codexRes = await runCodexTask({
      executable: neverRun,
      baseUrl: 'http://169.254.169.254/v1',
      apiKey: 'sk-r7',
      model: 'gpt-5',
      prompt: 'hi',
      stage: 'plan',
      workspacePath: work,
    });
    const claudeRes = await runClaudeTask({
      executable: neverRun,
      baseUrl: 'http://169.254.169.254',
      apiKey: 'sk-r7',
      model: 'claude-sonnet-4-6',
      prompt: 'hi',
      stage: 'plan',
      workspacePath: work,
      secrets: null,
    });
    const dshRes = await runDshTask({
      executable: neverRun,
      baseUrl: 'http://169.254.169.254/v1',
      apiKey: 'sk-r7',
      model: 'deepseek-chat',
      prompt: 'hi',
      stage: 'plan',
      workspacePath: work,
      secrets: null,
    });
    assert.equal(codexRes.status, 400);
    assert.equal(claudeRes.status, 400);
    assert.equal(dshRes.status, 400);
  } finally {
    await rm(work, { recursive: true, force: true });
  }

  // 4. codex NDJSON deduplicates item.updated + item.completed and reads response.usage
  const parsed = parseCodexNdjson(
    '{"type":"item.updated","item":{"id":"m1","type":"agent_message","text":"Step 1"}}\n' +
      '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Step 1 done"}}\n' +
      '{"type":"error","text":"ERR_NOISE"}\n' +
      '{"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":5}}}\n',
  );
  assert.equal(parsed.text, 'Step 1 done');
  assert.deepEqual(parsed.usage, { input_tokens: 10, output_tokens: 5 });

  // Round 10: http-runner preserves error.code on HTTP 200 JSON error envelopes
  const prevFetch2 = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ error: { code: 'insufficient_quota', message: 'Request denied' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  try {
    const res = await runHttpTask({
      baseUrl: 'https://relay.example.com/v1',
      wireApi: 'chat',
      apiKey: 'sk-test-r10-123456',
      model: 'gpt-5',
      stage: 'plan',
      prompt: 'hi',
      secrets: ['sk-test-r10-123456'],
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /insufficient_quota/i);
  } finally {
    globalThis.fetch = prevFetch2;
  }

  // Round 11: Responses API status='failed' preserves error.code alongside error.message
  const prevFetch3 = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        status: 'failed',
        error: { code: 'insufficient_quota', message: 'Request denied' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  try {
    const res = await runHttpTask({
      baseUrl: 'https://relay.example.com/v1',
      wireApi: 'responses',
      apiKey: 'sk-test-r11-123456',
      model: 'gpt-5',
      stage: 'plan',
      prompt: 'hi',
      secrets: ['sk-test-r11-123456'],
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /insufficient_quota/i);
  } finally {
    globalThis.fetch = prevFetch3;
  }
});
