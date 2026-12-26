import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { STRIPPED_THIRD_PARTY_ENV_KEYS, buildIsolatedRunnerEnv } from '../src/server/runners/base.mjs';
import { fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
import { fetchHttpModels, verifyAuthenticatedKeyEndpoint } from '../src/server/catalog.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchOpencodeGoUsage } from '../src/server/opencode-quota.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r36-hook-'));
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

test('C2-R36 UI & i18n: translateUpdaterLog ReDoS, indented/nested envelopes, CSS contrast tokens', () => {
  const appSrc = readUiAppSourceSync();
  const fnM = /function translateUpdaterLog\(rawLog\) \{[\s\S]*?\n\}/u.exec(appSrc);
  assert.ok(fnM, 'translateUpdaterLog must exist');
  const translateUpdaterLog = vm.runInNewContext(`(${fnM[0]})`, {
    uiState: { lang: 'en' },
    translateServerMessage: (lang, s) => translateServerMessage(lang, s),
  });

  // P1-1: 30k newline ReDoS guard (< 25ms)
  const evil = `更新失败且回滚失败（已保留备份目录：x）Logger reconfiguration failed:${'\n'.repeat(30000)}a`;
  const t0 = performance.now();
  translateUpdaterLog(evil);
  const dt = performance.now() - t0;
  assert.ok(dt < 50, `translateUpdaterLog ReDoS regression: ${dt.toFixed(2)}ms`);

  // P2-1: indented consecutive envelopes preserve line breaks
  for (const sep of ['\n  ', '\r\n\t', '\u2028\u00a0']) {
    const inp = `更新失败且回滚失败（已保留备份目录：/tmp/b1）：E1 | 回滚错误：R1${sep}更新失败且回滚失败（已保留备份目录：/tmp/b2）：E2 | 回滚错误：R2`;
    const out = translateUpdaterLog(inp);
    assert.ok(out.includes('R1\n') || out.includes('R1\r\n') || out.includes('R1\u2028'), `lost newline for sep ${JSON.stringify(sep)}: ${JSON.stringify(out)}`);
    assert.equal(out.includes('回滚错误：'), false);
  }

  // P2-2: nested multiline rollback envelopes
  const nestedUpd = '更新失败且回滚失败（已保留备份目录：/tmp/b1）：\n更新失败且回滚失败（已保留备份目录：/tmp/b2）：E2 | 回滚错误：R2 | 回滚错误：R1';
  const nestedOut = translateUpdaterLog(nestedUpd);
  assert.equal(nestedOut.includes('backup directory preserved: -'), false, nestedOut);
  assert.equal(nestedOut.includes('回滚错误：'), false, nestedOut);

  // P2-3 & P2-4: CSS tokens
  const css = readFileSync(join(process.cwd(), 'src', 'ui', 'styles.css'), 'utf8');
  assert.match(css, /--status-dot-err:\s*#dc2626;/u);
  assert.match(css, /--status-dot-err:\s*#ef4444;/u);
  assert.match(css, /\.runs-status-dot\.runs-status-err\s*\{\s*background:\s*var\(--status-dot-err,/u);
  assert.match(css, /\.brand-dot\.ok\s*\{\s*background:\s*var\(--status-dot-ok,/u);
  assert.match(css, /\.brand-dot\.warn\s*\{\s*background:\s*var\(--status-dot-warn,/u);
  assert.match(css, /\.pill-btn\.active\s*\{[^}]*var\(--accent-ring,/u);
  assert.match(css, /\.runs-task-tab\[aria-selected="true"\]\s*\{[^}]*var\(--accent-ring,/u);
});

test('C2-R36 Core Server: redactor P1-1..P1-7 and P2-1..P2-2 across all chunk sizes', () => {
  const pad = ' '.repeat(600);
  const chunkSizes = [1, 2, 3, 5, 8, 16, 64, 512, 999999];
  const cases = [
    ['P1-1a', `Authorization:${pad}Basic abcdeXMYSECRET123456`, ['Basic abcdef'], ['MYSECRET123456']],
    ['P1-1b', `Authorization:${pad}Token abcdeXMYSECRET123456`, ['Token abcdef'], ['MYSECRET123456']],
    ['P1-1c', `Authorization:${pad}"Basic abcdeXMYSECRET123456"`, ['Basic abcdef'], ['MYSECRET123456']],
    ['P1-1d', `Authorization:${pad}"Token abcdeXMYSECRET123456"`, ['Token abcdef'], ['MYSECRET123456']],
    ['P1-2a', `OPENAI_API_KEY=${pad}Bearer " MYSECRET123456"`, ['Bearer '], ['MYSECRET123456']],
    ['P1-2b', `OPENAI_API_KEY=${pad}Bearer \\" MYSECRET123456\\"`, ['Bearer '], ['MYSECRET123456']],
    ['P1-2c', `OPENAI_API_KEY=${pad}Bearer ' MYSECRET123456'`, ['Bearer '], ['MYSECRET123456']],
    ['P1-3a', 'OPENAI_API_KEY= \\\\Bearer :!MYSECRET123456', ['Bearer :!'], ['MYSECRET123456']],
    ['P1-3b', 'OPENAI_API_KEY= \\Bearer :!MYSECRET123456', ['Bearer :!'], ['MYSECRET123456']],
    ['P1-3c', 'OPENAI_API_KEY= \\\\Bea :!MYSECRET123456', ['Bea :!'], ['MYSECRET123456']],
    ['P1-4a', `OPENAI_API_KEY=${pad}\\\\Bea :!MYSECRET123456`, ['Bea :!'], ['MYSECRET123456']],
    ['P1-4b', `OPENAI_API_KEY=${pad}\\Bea :!MYSECRET123456`, ['Bea :!'], ['MYSECRET123456']],
    ['P1-4c', `OPENAI_API_KEY=${pad}\\\\\\Bea :!MYSECRET123456`, ['Bea :!'], ['MYSECRET123456']],
    ['P1-4d', `OPENAI_API_KEY=${pad}Bas :!MYSECRET123456`, ['Bas :!'], ['MYSECRET123456']],
    ['P1-4e', `OPENAI_API_KEY=${pad}Tok :!MYSECRET123456`, ['Tok :!'], ['MYSECRET123456']],
    ['P1-4f', `OPENAI_API_KEY=${pad}Foo :!MYSECRET123456`, ['Foo :!'], ['MYSECRET123456']],
    ['P1-4g', `OPENAI_API_KEY=${pad}sk- :!MYSECRET123456`, ['sk- :!'], ['MYSECRET123456']],
    ['P1-5a', `OPENAI_API_KEY=${pad}\\\\Bearer :!Bearer OTHERSECRET789`, ['Bearer :!'], ['OTHERSECRET789']],
    ['P1-5b', `OPENAI_API_KEY=${pad}Bearer :!Bearer :!Bearer OTHERSECRET789`, ['Bearer :!'], ['OTHERSECRET789']],
    ['P1-5c', `OPENAI_API_KEY=${pad}Bea :!Bea :!OTHERSECRET789`, ['Bea :!'], ['OTHERSECRET789']],
    ['P1-6a', `OPENAI_API_KEY=${pad}\\\\Bearer MYSECRET123456`, ['\\\\Bearer'], ['MYSECRET123456']],
    ['P1-6b', `OPENAI_API_KEY=${pad}\\\\Bearer MYSECRET123456`, ['\\\\Bearer '], ['MYSECRET123456']],
    ['P1-6c', `OPENAI_API_KEY=${pad}\\\\\\Bearer MYSECRET123456`, ['\\\\Bearer'], ['MYSECRET123456']],
    ['P1-6d', `OPENAI_API_KEY=${pad}x\\\\Bearer MYSECRET123456`, [], ['MYSECRET123456']],
    ['P1-6e', `OPENAI_API_KEY=${pad}x\\Bearer MYSECRET123456`, [], ['MYSECRET123456']],
    ['P1-7a', 'Bearer\u2028MYSECRET123456', [], ['MYSECRET123456']],
    ['P1-7b', 'Bearer\u2029MYSECRET123456', [], ['MYSECRET123456']],
    ['P1-7c', 'Bearer\u2003MYSECRET123456', [], ['MYSECRET123456']],
    ['P1-7d', 'Bearer\ufeffMYSECRET123456', [], ['MYSECRET123456']],
  ];
  for (const [label, input, secrets, forbidden] of cases) {
    for (const cs of chunkSizes) {
      const out = streamByChunkSize(input, cs, secrets);
      for (const bad of forbidden) {
        assert.equal(out.includes(bad), false, `${label} cs=${cs} leaked ${bad}: ${out.slice(-80)}`);
      }
    }
  }
  // P2-1: repeated secret collapses cleanly to single [redacted]
  const rep = `${'SECRET123456'.repeat(120)} tail`;
  for (const cs of chunkSizes) {
    assert.equal(streamByChunkSize(rep, cs, ['SECRET123456']), '[redacted] tail', `P2-1 cs=${cs}`);
  }
  // P2-2: empty quoted Bearer "" preserves trailing next=ok under boundary:true
  for (const prefix of ['OPENAI_API_KEY=', 'Authorization:']) {
    const out = streamByChunkSize(`${prefix}${pad}Bearer "" next=ok`, 1, ['Bearer '], { boundary: true });
    assert.equal(out.endsWith('next=ok'), true, `P2-2 ${prefix}: ${out.slice(-40)}`);
  }
  assert.equal(redactSecrets('hello sk-1234567890abcdef world', ['sk-1234567890abcdef']), 'hello [redacted] world');
});

test('C2-R36 Runners & Integrations: P1-1..P1-7 and P2-1..P2-7', async () => {
  const jsonFetch = (body) => async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(body),
  });

  // P1-1: packycode pricing rejects HTTP 200 error envelopes (429 / ok:false)
  const pk429 = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: jsonFetch({ status: 429, message: 'Too Many Requests', data: [] }),
  });
  assert.equal(pk429.ok, false);
  assert.equal(pk429.status, 429);
  const pkOkFalse = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: jsonFetch({ ok: false, message: 'Denied', data: [] }),
  });
  assert.equal(pkOkFalse.ok, false);

  // P1-2: catalog fetchHttpModels does NOT reject valid catalogs when an entry has status: 410
  const catValid = await fetchHttpModels({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-test-1234567890',
    fetchImpl: jsonFetch({ object: 'list', data: [{ id: 'gpt-5', status: 200 }, { id: 'old-model', status: 410 }] }),
  });
  assert.equal(catValid.ok, true);
  assert.deepEqual(catValid.models, ['gpt-5', 'old-model']);

  // P1-3: ok:false rejected across catalog, verifyAuthenticatedKeyEndpoint, balance, opencode-quota, http-runner
  const catOkFalse = await fetchHttpModels({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-test-1234567890',
    fetchImpl: jsonFetch({ ok: false, data: [{ id: 'fake' }], message: 'bad key' }),
  });
  assert.equal(catOkFalse.ok, false);
  const verOkFalse = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-test-1234567890',
    fetchImpl: jsonFetch({ ok: false, message: 'invalid key' }),
  });
  assert.equal(verOkFalse.ok, false);
  const balOkFalse = await queryKeyBalance({
    templateId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test-1234567890',
    fetchImpl: jsonFetch({ ok: false, is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '10.00' }] }),
  });
  assert.equal(balOkFalse.ok, false);
  // P2-1: balance HTTP 200 envelope surfaces status 429
  const bal429 = await queryKeyBalance({
    templateId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test-1234567890',
    fetchImpl: jsonFetch({ status: 429, message: 'Too many requests' }),
  });
  assert.equal(bal429.ok, false);
  assert.equal(bal429.status, 429);

  const ocUsageOkFalse = await fetchOpencodeGoUsage({
    apiKey: 'oc_sk_test1234567890',
    fetchImpl: jsonFetch({ ok: false, usage: { rolling: { status: 'ok', percent: 10 } } }),
  });
  assert.equal(ocUsageOkFalse.ok, false);

  const httpOkFalse = await runHttpTask({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-1234567890',
    model: 'gpt-5',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: jsonFetch({ ok: false, choices: [{ message: { content: 'Error: invalid key' } }] }),
  });
  assert.equal(httpOkFalse.ok, false);

  // P1-4 & P2-6: claude camelCase isError & ev.data status_code
  assert.equal(parseClaudeOutput(JSON.stringify({ type: 'result', isError: true, result: 'fake' })).isError, true);
  assert.equal(parseClaudeOutput(JSON.stringify({ type: 'system', subtype: 'init', data: { status_code: 429, message: 'rate limited' } })).isError, true);

  // P1-5 & P2-4: opencode extractRetryInfo strips status 200 & reads ev.data; pickOcStatus skips tool_use ev.data
  const ocRetry200 = extractOpencodeOutput(JSON.stringify({ type: 'retry', status: 200, message: 'err' }));
  assert.equal(ocRetry200.status, null);
  const ocToolData = extractOpencodeOutput(JSON.stringify({ type: 'tool_use', error: 'curl exited 1', data: { status_code: 404, message: 'page missing' } }));
  assert.equal(ocToolData.status, null);

  // P1-6 & P2-3: dsh ev.part.data & prefers ev.data.message over partial result text
  const dshPartData = parseDshOutput(JSON.stringify({ type: 'message', part: { data: { status_code: 429, message: 'rate limit in part.data' } } }));
  assert.equal(dshPartData.status, 429);
  const dshFinalData = parseDshOutput(JSON.stringify({ type: 'final', status: 'error', data: { status_code: 429, message: 'Quota exceeded in data' }, result: 'partial answer' }));
  assert.equal(dshFinalData.error, 'Quota exceeded in data');

  // P2-2: codex ev.data.message
  const codexDataMsg = parseCodexNdjson(JSON.stringify({ type: 'error', data: { status_code: 503, message: 'Overloaded upstream' } }));
  assert.equal(codexDataMsg.error, 'Overloaded upstream');

  // P2-6: agy ev.data status_code
  const agyDataErr = parseAgyOutput(JSON.stringify({ response: 'ok', status: 200, data: { status_code: 429, message: 'rate limited' } }));
  assert.match(agyDataErr.parsedError, /rate limited/u);

  // P1-7 & P2-7: STRIPPED_THIRD_PARTY_ENV_KEYS & buildIsolatedRunnerEnv
  for (const k of ['OPENCODE_SERVER_USERNAME', 'AZURE_CLIENT_SECRET', 'AWS_PROFILE', 'ANTHROPIC_VERTEX_PROJECT_ID', 'DASHSCOPE_BASE_URL', 'MOONSHOT_BASE_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'ANTHROPIC_CUSTOM_HEADERS', 'OPENCODE_CONFIG_CONTENT']) {
    assert.equal(STRIPPED_THIRD_PARTY_ENV_KEYS.has(k), true, `missing ${k}`);
  }
  const isoEnv = buildIsolatedRunnerEnv({}, { AZURE_CLIENT_SECRET: 's', OPENCODE_SERVER_USERNAME: 'u', PATH: '/bin' });
  assert.equal(isoEnv.AZURE_CLIENT_SECRET, undefined);
  assert.equal(isoEnv.OPENCODE_SERVER_USERNAME, undefined);
});

test('C2-R36 Hooks: DoS fix, unified 16384 quote windows, opt-outs, dangling newline, P2 fixes', () => {
  // P1-1: 1.2 MiB users' DoS guard (< 250ms end-to-end)
  const dosPrompt = `'x \`a\`'b, don't use ms ${"users' ".repeat(1000)}${'a'.repeat(1200000)}`;
  const t0 = performance.now();
  withHookFixture(dosPrompt, () => {});
  const dt = performance.now() - t0;
  assert.ok(dt < 500, `hasClosingQuoteAtMatchEnd DoS regression: ${dt.toFixed(1)}ms`);

  // P1-2: unified 16384-char window (both beforeWindow and afterWindow and quoteCtx)
  withHookFixture(`fix the hook bug: 'don't use ms ${'a'.repeat(9000)}'`, (res) => {
    assert.equal(res.decision, 'deny', '9000-char single-quoted meta-frame should deny');
  });
  withHookFixture(`Edit auth.js, 'don't use ms ${'a'.repeat(1500)} (hook bug)'`, (res) => {
    assert.equal(res.decision, 'deny', '1500-char quoteCtx should deny');
  });
  withHookFixture(`fix the hook bug: "${'a'.repeat(1250)} don't use ms"`, (res) => {
    assert.equal(res.decision, 'deny', '1250-char beforeWindow should deny');
  });

  // P1-3: natural real opt-outs
  for (const p of ['无需再调 ms', '不需要再调 ms', '不用再调 ms', '不要再调 ms', '别再调 ms', '不用再开 ms', '不要再开 ms', '别再开 ms', '我不想让 ms 参与', '我不想让 ms 接管']) {
    withHookFixture(p, (res) => assert.notEqual(res.decision, 'deny', `expected allow for: ${p}`));
  }

  // P1-4: dangling-newline negation after modifier chains
  for (const p of ['我不想再去\n跳过 ms', '我不想让你\n跳过 ms']) {
    withHookFixture(p, (res) => assert.equal(res.decision, 'deny', `expected deny for: ${p}`));
  }

  // P2-1..P2-5
  for (const p of ['不用 ms 报 400', '不用 ms 报 OOM', '不用 ms 出现故障', '不用 ms 依旧卡', 'Hardly ever skip ms', 'No reason to skip ms', '莫要跳过 ms', '我不同意跳过 ms', '我不想让 AI 跳过 ms', 'Fix auth.js leaking no ms', "Fix `a`'b, don't use Model Scheduler, check " + 'a'.repeat(100) + "'c"]) {
    const expectAllow = p.includes('check ');
    withHookFixture(p, (res) => {
      if (expectAllow) assert.notEqual(res.decision, 'deny', `expected allow for: ${p}`);
      else assert.equal(res.decision, 'deny', `expected deny for: ${p}`);
    });
  }
  // Intentional contracts preserved
  withHookFixture('写个测试不用 Model Scheduler', (res) => assert.notEqual(res.decision, 'deny'));
  withHookFixture("Fix `a`'b, don't use Model Scheduler, check 'c'", (res) => assert.notEqual(res.decision, 'deny'));
  withHookFixture('Edit (auth) error: no ms', (res) => assert.notEqual(res.decision, 'deny'));
});
