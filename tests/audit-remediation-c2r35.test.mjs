import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { extractDeepErrorStatus } from '../src/server/runners/base.mjs';
import { fetchOpencodeModelEfforts } from '../src/server/opencode-quota.mjs';
import { parseAgyErrorStderr, parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
import { compareSemver } from '../src/server/cli-manager.mjs';
import { translateServerMessage } from '../src/ui/i18n.js';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r35-hook-'));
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

function streamByChunkSize(input, chunkSize, secrets = [], flushOpts = undefined) {
  const d = createDeltaRedactor(secrets);
  let out = '';
  for (let i = 0; i < input.length; i += chunkSize) {
    out += d.write(input.slice(i, i + chunkSize));
  }
  out += d.flush(flushOpts);
  return out;
}

test('C2-R35 Core Server: redactor P1-1..P1-5 and P2-1 streaming leak fixes', () => {
  const pad = ' '.repeat(600);
  const chunkSizes = [1, 2, 3, 5, 8, 16, 64, 512, 999999];
  const cases = [
    ['P1-1a', `OPENAI_API_KEY=${pad}\\\\Bearer MYSECRET123456`, [], ['MYSECRET123456']],
    ['P1-1b', `OPENAI_API_KEY=${pad}\\\\Bearer :!MYSECRET123456`, ['Bearer :!'], ['MYSECRET123456']],
    ['P1-1c', `OPENAI_API_KEY=${pad}\\\\\\Bearer MYSECRET123456`, [], ['MYSECRET123456']],
    ['P1-1d', `OPENAI_API_KEY=${pad}\\\\\\\\Bearer MYSECRET123456`, [], ['MYSECRET123456']],
    ['P1-1e', `OPENAI_API_KEY=${pad}\\\\Bearer\tMYSECRET123456`, [], ['MYSECRET123456']],
    ['P1-1f', `OPENAI_API_KEY=${pad}\\\\bEaReR MYSECRET123456`, [], ['MYSECRET123456']],
    ['P1-2a', 'OPENAI_API_KEY= Bea :!MYSECRET123456', ['Bea :!'], ['MYSECRET123456']],
    ['P1-2b', `OPENAI_API_KEY=${pad}Bea :!MYSECRET123456`, ['Bea :!'], ['MYSECRET123456']],
    ['P1-2c', `OPENAI_API_KEY=${pad}Bear :!MYSECRET123456`, ['Bear :!'], ['MYSECRET123456']],
    ['P1-2d', `OPENAI_API_KEY=${pad}Beare :!MYSECRET123456`, ['Beare :!'], ['MYSECRET123456']],
    ['P1-2e', `OPENAI_API_KEY=${pad}bEaR :!MYSECRET123456`, ['bEaR :!'], ['MYSECRET123456']],
    ['P1-3a', `OPENAI_API_KEY=${pad}Bearer "MYSECRET123456"`, ['Bearer '], ['MYSECRET123456']],
    ['P1-3b', `OPENAI_API_KEY=${pad}Bearer \\"MYSECRET123456\\"`, ['Bearer '], ['MYSECRET123456']],
    ['P1-3c', `OPENAI_API_KEY=${pad}Bearer \\'MYSECRET123456\\'`, ['Bearer '], ['MYSECRET123456']],
    ['P1-3d', `OPENAI_API_KEY=${pad}"Bearer \\"MYSECRET123456\\""`, ['Bearer '], ['MYSECRET123456']],
    ['P1-3e', `OPENAI_API_KEY=${pad}\\"Bearer "MYSECRET123456"`, ['Bearer '], ['MYSECRET123456']],
    ['P1-4', `OPENAI_API_KEY=${pad}Bearer :!Bearer OTHERSECRET789`, ['Bearer :!'], ['OTHERSECRET789']],
    ['P1-5a', `OPENAI_API_KEY=${pad}Bearer abcdeXMYSECRET123456`, ['Bearer abcdef'], ['MYSECRET123456']],
    ['P1-5b', `Authorization:${pad}Bearer abcdeXMYSECRET123456`, ['Bearer abcdef'], ['MYSECRET123456']],
    ['C9', `OPENAI_API_KEY=${pad}Bearer "MYSECRET123456"`, [], ['MYSECRET123456']],
  ];
  for (const [label, input, secrets, forbidden] of cases) {
    for (const cs of chunkSizes) {
      const out = streamByChunkSize(input, cs, secrets);
      for (const bad of forbidden) {
        assert.equal(out.includes(bad), false, `${label} cs=${cs} leaked ${bad}: ${out.slice(-80)}`);
      }
    }
  }
  // P2-1: Authorization + Bearer :! must not double-emit [redacted][redacted] at cs=1..64
  for (const cs of [1, 2, 3, 5, 8, 16, 64]) {
    const out = streamByChunkSize(`Authorization:${pad}Bearer :!MYSECRET123456`, cs, ['Bearer :!']);
    assert.equal(out.includes('[redacted][redacted]'), false, `P2-1 cs=${cs} emitted double redacted`);
  }
  // Ensure single-shot secret redaction still works cleanly
  assert.equal(redactSecrets('hello sk-1234567890abcdef world', ['sk-1234567890abcdef']), 'hello [redacted] world');
});

test('C2-R35 Runners & Quota: P1-1..P1-5 and P2-1..P2-6', async () => {
  // P1-1: extractDeepErrorStatus traverses arrays and .errors[]
  assert.equal(extractDeepErrorStatus({ errors: [{ status: 429, message: 'slow down' }] }), 429);
  assert.equal(extractDeepErrorStatus({ error: [{ status_code: 503 }] }), 503);
  assert.equal(extractDeepErrorStatus({ status: 200, errors: [{ status: 200 }, { status_code: 401 }] }), 401);
  assert.equal(extractDeepErrorStatus([{ status: 403 }]), 403);

  // P1-2: fetchOpencodeModelEfforts rejects ok:false and missing data/models
  const makeFetch = (body) => async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(body),
  });
  const okFalse = await fetchOpencodeModelEfforts({ fetchImpl: makeFetch({ ok: false, data: [] }) });
  assert.equal(okFalse.ok, false);
  const missingList = await fetchOpencodeModelEfforts({ fetchImpl: makeFetch({ message: 'unexpected' }) });
  assert.equal(missingList.ok, false);
  const validList = await fetchOpencodeModelEfforts({
    fetchImpl: makeFetch({ data: [{ id: 'acme/m1', capabilities: { reasoning: { effort: ['high'] } } }] }),
  });
  assert.equal(validList.ok, true);
  assert.deepEqual(validList.modelEfforts.m1, ['high']);

  // P1-3 & P2-1: agy-runner is_error/isError, outer TIMEOUT, empty AGY_ERROR: {}
  const agyEmptyErr = parseAgyErrorStderr('AGY_ERROR: {}');
  assert.equal(agyEmptyErr, null);
  const agyTrailingEmpty = parseAgyErrorStderr(
    'AGY_ERROR: {"status":"UNAVAILABLE","short_error":"boom"}\nAGY_ERROR: {}',
  );
  assert.equal(agyTrailingEmpty?.shortError, 'boom');
  const agyResultIsErr = parseAgyOutput(
    JSON.stringify({ event: 'result', result: { is_error: true, message: 'bad model' } }),
  );
  assert.equal(agyResultIsErr.parsedError, 'bad model');
  const agyLegacyIsErr = parseAgyOutput(JSON.stringify({ response: 'x', isError: true, message: 'legacy fail' }));
  assert.equal(agyLegacyIsErr.parsedError, 'legacy fail');
  const agyOuterTimeout = parseAgyOutput(
    JSON.stringify({ event: 'result', status: 'TIMEOUT', result: { response: '' } }),
  );
  assert.equal(agyOuterTimeout.agyReportedTimeout, true);
  assert.equal(agyOuterTimeout.agyTimeoutReason, 'hard_cap');

  // P1-4 & P2-2: opencode-runner ev.data.status_code & no HTTP 200 prefix
  const ocDataFail = extractOpencodeOutput(
    JSON.stringify({ type: 'step_finish', data: { status_code: 429, message: 'quota hit' } }),
  );
  assert.equal(ocDataFail.status, 429);
  assert.match(ocDataFail.error, /quota hit/u);
  const oc200Err = extractOpencodeOutput(
    JSON.stringify({ type: 'error', status_code: 200, message: 'soft failure' }),
  );
  assert.equal(oc200Err.status, null);
  assert.equal(oc200Err.error.includes('HTTP 200'), false);

  // P1-5 & P2-2: dsh-runner ev.data.status_code & no HTTP 200 prefix
  const dshDataFail = parseDshOutput(
    JSON.stringify({ type: 'final', text: 'partial', data: { status_code: 502, message: 'upstream down' } }),
  );
  assert.equal(dshDataFail.status, 502);
  const dsh200Err = parseDshOutput(JSON.stringify({ type: 'error', status_code: 200, message: 'bad req' }));
  assert.equal(dsh200Err.status, null);
  assert.equal(dsh200Err.error.includes('HTTP 200'), false);

  // P2-3: codex-runner ev.data.status_code
  const codexDataFail = parseCodexNdjson(
    JSON.stringify({ type: 'response.completed', data: { status_code: 503 } }),
  );
  assert.match(codexDataFail.error, /503/u);

  // P2-4: claude-runner trimmed system subtype
  const claudeWholeTrim = parseClaudeOutput(JSON.stringify({ type: 'system', subtype: ' error_max_turns ', message: 'stop' }));
  assert.equal(claudeWholeTrim.assistantError, 'stop');
  const claudeNdjsonTrim = parseClaudeOutput(
    `${JSON.stringify({ type: 'system', subtype: '  error_runtime ', message: 'boom' })}\n`,
  );
  assert.equal(claudeNdjsonTrim.assistantError, 'boom');

  // P2-5: BigInt SemVer antisymmetry & precision + Contract #26
  const bigA = `1.0.0-${'9'.repeat(320)}`;
  const bigB = `1.0.0-${'9'.repeat(321)}`;
  assert.equal(compareSemver(bigA, bigB), -1);
  assert.equal(compareSemver(bigB, bigA), 1);
  assert.equal(compareSemver('1.0.0-01', '1.0.0-1'), 0);
  assert.equal(compareSemver('9007199254740993.0.0', '9007199254740992.0.0'), 1);

  // P2-6: buildSanitizedCliEnv strips PASSWORD and ACCESS_KEY
  const cliSrc = readFileSync(join(process.cwd(), 'src', 'server', 'cli-manager.mjs'), 'utf8');
  assert.match(cliSrc, /\(?\?:API_KEY\|TOKEN\|SECRET\|PASSWORD\|ACCESS_KEY\)?\/iu/u);
});

test('C2-R35 Hooks: P1-1..P1-3 and P2-1..P2-5 + ReDoS perf guard', () => {
  // P1-1: ZH_NEG_TOKEN不用/不必/无需/不需要 before skip/disable
  for (const p of ['不用跳过 ms', '不必跳过 ms', '无需禁用 ms', '不需要关闭 ms']) {
    withHookFixture(p, (res) => assert.equal(res.decision, 'deny', `expected deny for: ${p}`));
  }
  // Preserve Contracts #4 and #19
  for (const p of ['写个测试不用 Model Scheduler', '帮我修复不用 Model Scheduler 处理这个问题']) {
    withHookFixture(p, (res) => assert.notEqual(res.decision, 'deny', `expected allow for contract: ${p}`));
  }

  // P1-2: expanded bare 出现(...) & connector outcomes & 报500
  for (const p of [
    '不要用 ms 出现卡顿',
    '不用 ms 也慢',
    '不用 ms 报500',
    '不用 ms 出现内存泄漏',
  ]) {
    withHookFixture(p, (res) => assert.equal(res.decision, 'deny', `expected deny for: ${p}`));
  }

  // P1-3: quote scan cap > 1200 chars
  const longMid = 'a'.repeat(1500);
  withHookFixture(`fix the hook bug: 'don't use ms ${longMid}'`, (res) => {
    assert.equal(res.decision, 'deny', 'long single-quoted meta-frame should not falsely allow');
  });

  // P2-1: ReDoS guard on ZH_ADJACENT_BUXIANG_RE
  const hookSrc = readFileSync(HOOK_SCRIPT, 'utf8');
  const reM = /const ZH_ADJACENT_BUXIANG_SRC =\s*'([\s\S]*?)';/u.exec(hookSrc);
  assert.ok(reM, 'ZH_ADJACENT_BUXIANG_SRC must exist');
  const adjRe = new RegExp(`${vm.runInNewContext(`'${reM[1]}'`)}["'“”‘’「」『』\\s]*$`, 'iu');
  for (const tok of ['随便', '再去', '让你自己']) {
    const sample = `我不想${tok.repeat(25)}!`;
    const t0 = performance.now();
    adjRe.test(sample);
    const dt = performance.now() - t0;
    assert.ok(dt < 20, `ZH_ADJACENT_BUXIANG_RE backtracking on ${tok}: ${dt.toFixed(2)}ms`);
  }

  // P2-2: real opt-outs allowed
  for (const p of [
    '我不想开 ms',
    '不必再调 ms',
    '我不想再让你随便用 ms',
    '我不想让 ms 介入',
    '不想让 ms 启动',
  ]) {
    withHookFixture(p, (res) => assert.notEqual(res.decision, 'deny', `expected allow for: ${p}`));
  }
  // Preserve Contract #28
  withHookFixture('Edit (auth) error: no ms', (res) => {
    assert.notEqual(res.decision, 'deny', 'Contract #28 must allow');
  });
});

test('C2-R35 UI & i18n: P2-1..P2-4', () => {
  // P2-3: Unicode horizontal whitespace before newline in keyDupEnMatch
  const uniKeyMsg = 'This API Key already exists (k1)\u00a0\nsecond line';
  const uniOut = translateServerMessage('zh', uniKeyMsg);
  assert.equal(uniOut.includes('\nsecond line'), true);
  assert.equal(uniOut.includes('second line）'), false);

  // P2-1 & P2-2: translateUpdaterLog extracts all sequential rollback envelopes
  const appSrc = readUiAppSourceSync();
  const fnM = /function translateUpdaterLog\(rawLog\) \{[\s\S]*?\n\}/u.exec(appSrc);
  assert.ok(fnM, 'translateUpdaterLog must exist');
  const sandbox = {
    uiState: { lang: 'en' },
    translateServerMessage: (lang, s) => translateServerMessage(lang, s),
  };
  const translateUpdaterLog = vm.runInNewContext(`(${fnM[0]})`, sandbox);
  const multiLog = [
    '日志提到 更新失败且回滚失败 这句话',
    '  热更新异常：更新失败且回滚失败（已保留备份目录：/tmp/b1）：E1 | 回滚错误：R1',
    '更新失败：更新失败且回滚失败（已保留备份目录：/tmp/b2）：E2 | 回滚错误：R2',
  ].join('\n');
  const out = translateUpdaterLog(multiLog);
  assert.match(out, /\/tmp\/b1/u);
  assert.match(out, /\/tmp\/b2/u);
  assert.equal(out.includes('回滚错误：'), false, 'second envelope rollback wrapper must be localized');

  // P2-4: CSS contrast tokens & scrollbar thumb resting opacity
  const css = readFileSync(join(process.cwd(), 'src', 'ui', 'styles.css'), 'utf8');
  assert.match(css, /--status-dot-ok:\s*#15803d;/u);
  assert.match(css, /--status-dot-warn:\s*#b45309;/u);
  assert.match(css, /--status-dot-ok:\s*#22c55e;/u);
  assert.match(css, /--status-dot-warn:\s*#f59e0b;/u);
  assert.match(css, /\.picker-item\.custom-top\s*\{[^}]*border-color:\s*var\(--accent-ring,/u);
  assert.match(css, /\.vscroll-thumb\s*\{[^}]*opacity:\s*0\.88;/u);
});
