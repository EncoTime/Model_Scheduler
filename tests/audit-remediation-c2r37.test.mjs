import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { STRIPPED_THIRD_PARTY_ENV_KEYS, buildIsolatedRunnerEnv, extractObjectHttpStatus, extractDeepErrorStatus } from '../src/server/runners/base.mjs';
import { fetchPackyPricingCatalog } from '../src/server/packycode.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import { queryKeyBalance } from '../src/server/balance.mjs';
import { fetchOpencodeGoUsage, fetchOpencodeModelEfforts } from '../src/server/opencode-quota.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { parseClaudeOutput, runClaudeTask } from '../src/server/runners/claude-runner.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r37-hook-'));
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

test('C2-R37 UI & i18n: O(N) translateUpdaterLog, whitespace rollback sep, sibling nested envelopes, WCAG tokens', () => {
  const appSrc = readUiAppSourceSync();
  const fnM = /function translateUpdaterLog\(rawLog\) \{[\s\S]*?\n\}/u.exec(appSrc);
  assert.ok(fnM, 'translateUpdaterLog must exist');
  const translateUpdaterLog = vm.runInNewContext(`(${fnM[0]})`, {
    uiState: { lang: 'en' },
    translateServerMessage: (lang, s) => translateServerMessage(lang, s),
  });

  // P1-1: 12k unpaired envMarker lines run in O(N) (< 150ms)
  const manyUnpaired = '更新失败且回滚失败（已保留备份目录：/tmp/b）：e\n'.repeat(12000);
  const t0 = performance.now();
  translateUpdaterLog(manyUnpaired);
  const dt = performance.now() - t0;
  assert.ok(dt < 200, `translateUpdaterLog O(n^2) regression: ${dt.toFixed(1)}ms`);

  // P1-2: whitespace-variant rollback separator (double space, tab)
  for (const rbSep of ['|  回滚错误：', '|\t回滚错误：']) {
    const inp = `更新失败且回滚失败（已保留备份目录：/a）：e1 ${rbSep}r1\n更新失败且回滚失败（已保留备份目录：/b）：更新失败：e2\n| 回滚错误：r2`;
    const out = translateUpdaterLog(inp);
    assert.equal(out.includes('更新失败且回滚失败'), false, `swallowed envelope for ${JSON.stringify(rbSep)}: ${out}`);
  }

  // P1-3: sibling nested envelope after non-empty line in rollbackErr
  const sib = '更新失败且回滚失败（已保留备份目录：/o）：更新失败且回滚失败（已保留备份目录：/i1）：e1 | 回滚错误：r1\n更新失败且回滚失败（已保留备份目录：/i2）：e2 | 回滚错误：r2 | 回滚错误：outerRb';
  const sibOut = translateUpdaterLog(sib);
  assert.equal(sibOut.includes('更新失败且回滚失败'), false, sibOut);
  assert.equal(sibOut.includes('回滚错误：'), false, sibOut);

  // P2-2: whitespace-only blank lines preserved between consecutive envelopes
  const wsBlank = `更新失败且回滚失败（已保留备份目录：/a）：e1 | 回滚错误：r1\n${' \n'.repeat(500)}  更新失败且回滚失败（已保留备份目录：/b）：e2 | 回滚错误：r2`;
  const wsOut = translateUpdaterLog(wsBlank);
  assert.ok(wsOut.includes(' \n \n'), 'whitespace-only blank lines should be preserved');

  // P2-3: broken first envelope does not swallow valid second envelope
  const broken = '更新失败且回滚失败（已保留备份目录：/a）：broken line\n更新失败且回滚失败（已保留备份目录：/b）：e2 | 回滚错误：r2';
  const brokenOut = translateUpdaterLog(broken);
  assert.match(brokenOut, /Update and rollback failed \(backup directory preserved: \/b\): e2 \| Rollback error: r2/u, brokenOut);

  // P2-1: CSS accent-ring tokens
  const css = readFileSync(join(process.cwd(), 'src', 'ui', 'styles.css'), 'utf8');
  assert.match(css, /\.model-combo-dot\s*\{[^}]*background:\s*var\(--accent-ring,/u);
  assert.match(css, /\.runs-conv-copy-btn:hover\s*\{[^}]*border-color:\s*var\(--accent-ring,/u);
});

test('C2-R37 Core Server: redactor P1-1..P1-4 and P2-2 across all chunk sizes', () => {
  const pad = ' '.repeat(600);
  const chunkSizes = [1, 2, 3, 5, 8, 16, 64, 512, 999999];
  const cases = [
    ['P1-1a', `OPENAI_API_KEY=${pad}"\\\\Bea :!MYSECRET123456"`, ['Bea :!'], ['MYSECRET123456']],
    ['P1-1b', `OPENAI_API_KEY=${pad}"\\Bea :!MYSECRET123456"`, ['Bea :!'], ['MYSECRET123456']],
    ['P1-1c', `OPENAI_API_KEY=${pad}'\\\\Bea :!MYSECRET123456'`, ['Bea :!'], ['MYSECRET123456']],
    ['P1-1d', `OPENAI_API_KEY=${pad}\\"\\\\Bea :!MYSECRET123456\\"`, ['Bea :!'], ['MYSECRET123456']],
    ['P1-1e', `OPENAI_API_KEY=${pad}"\\\\Foo :!MYSECRET123456"`, ['Foo :!'], ['MYSECRET123456']],
    ['P1-1f', `OPENAI_API_KEY=${pad}"\\\\sk- :!MYSECRET123456"`, ['sk- :!'], ['MYSECRET123456']],
    ['P1-2a', 'OPENAI_API_KEY=\\\\\\Bea :!MYSECRET123456', ['\\Bea :!'], ['MYSECRET123456']],
    ['P1-2b', 'OPENAI_API_KEY=\\\\\\Bea :!MYSECRET123456', ['\\\\Bea :!'], ['MYSECRET123456']],
    ['P1-2c', 'OPENAI_API_KEY= \\\\Bea :!MYSECRET123456', ['\\Bea :!'], ['MYSECRET123456']],
    ['P1-2d', 'OPENAI_API_KEY="\\\\Bea :!MYSECRET123456"', ['\\\\Bea :!'], ['MYSECRET123456']],
    ['P1-2e', 'OPENAI_API_KEY=\\\\\\Bearer :!MYSECRET123456', ['\\Bearer :!'], ['MYSECRET123456']],
    ['P1-3a', `OPENAI_API_KEY=${pad}Bea :!\\\\Bea :!OTHERSECRET789`, ['Bea :!'], ['OTHERSECRET789']],
    ['P1-3b', 'OPENAI_API_KEY=Bea :!\\\\Bea :!OTHERSECRET789', ['Bea :!'], ['OTHERSECRET789']],
    ['P1-3c', 'OPENAI_API_KEY=\\\\Bea :!OTHERSECRET789', ['Bea :!'], ['OTHERSECRET789']],
    ['P1-3d', 'OPENAI_API_KEY=Bearer :!Bea :!OTHERSECRET789', ['Bearer :!', 'Bea :!'], ['OTHERSECRET789']],
    ['P1-4a', `OPENAI_API_KEY=${pad}Bearer :!\\\\Bearer :!Bearer OTHERSECRET789`, ['Bearer :!'], ['OTHERSECRET789']],
    ['P1-4b', `OPENAI_API_KEY=${pad}Bearer :!\\Bearer :!Bearer OTHERSECRET789`, ['Bearer :!'], ['OTHERSECRET789']],
    ['P1-4c', `OPENAI_API_KEY=${pad}\\\\Bearer :!\\\\Bearer :!Bearer OTHERSECRET789`, ['Bearer :!'], ['OTHERSECRET789']],
    ['P1-4d', 'OPENAI_API_KEY=\\\\Bearer :!\\\\Bearer :!Bearer OTHERSECRET789', ['Bearer :!'], ['OTHERSECRET789']],
  ];
  for (const [label, input, secrets, forbidden] of cases) {
    for (const cs of chunkSizes) {
      const out = streamByChunkSize(input, cs, secrets);
      for (const bad of forbidden) {
        assert.equal(out.includes(bad), false, `${label} cs=${cs} leaked ${bad}: ${out.slice(-80)}`);
      }
    }
  }
  // P2-2: no spurious [redacted] before space
  assert.equal(streamByChunkSize(`OPENAI_API_KEY=${pad}\\\\ MYSECRET123456`, 1, []).includes('[redacted]'), false);
  assert.equal(redactSecrets('hello sk-1234567890abcdef world', ['sk-1234567890abcdef']), 'hello [redacted] world');
});

test('C2-R37 Runners & Integrations: P1-1..P1-6 and P2-1..P2-7', async () => {
  const jsonFetch = (body, status = 200) => async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(body),
  });

  // P1-1: HTTP-range numeric code (400-599) detected while non-HTTP business codes (1004/1008) ignored
  assert.equal(extractObjectHttpStatus({ code: 429 }), 429);
  assert.equal(extractObjectHttpStatus({ code: 1008 }), null);
  assert.equal(extractDeepErrorStatus({ base_resp: { status_code: 429 } }), 429);
  assert.equal(extractDeepErrorStatus({ base_resp: { status_code: 1008 } }), null);

  const pkCode429 = await fetchPackyPricingCatalog({ forceRefresh: true, fetchImpl: jsonFetch({ code: 429, message: 'rl', data: [] }) });
  assert.equal(pkCode429.ok, false);
  assert.equal(pkCode429.status, 429);

  // P1-2: deprecated item status: 410 does NOT reject valid packycode / opencode-quota catalogs
  const pk410Ok = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: jsonFetch({ data: [{ model_name: 'old-model', status: 410, quota_type: 0, model_ratio: 1, enable_groups: ['default'] }] }),
  });
  assert.equal(pk410Ok.ok, true);
  const oc410Ok = await fetchOpencodeModelEfforts({
    fetchImpl: jsonFetch({ data: [{ id: 'opencode-go/old-model', status: 410, capabilities: { reasoning: { effort: ['low'] } } }] }),
  });
  assert.equal(oc410Ok.ok, true);

  const ocUsage429 = await fetchOpencodeGoUsage({
    apiKey: 'oc_sk_test1234567890',
    fetchImpl: jsonFetch({ code: 429, message: 'rate limited', usage: { rolling: { status: 'ok', percent: 10 } } }),
  });
  assert.equal(ocUsage429.ok, false);

  const http429 = await runHttpTask({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-1234567890',
    model: 'gpt-5',
    wireApi: 'chat',
    prompt: 'hi',
    fetchImpl: jsonFetch({ code: 429, message: 'rate limited', choices: [{ message: { content: 'x' } }] }),
  });
  assert.equal(http429.ok, false);

  // P1-3: MiniMax base_resp.status_code 429/401
  const mm429 = await queryKeyBalance({
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-cp-test-1234567890',
    fetchImpl: jsonFetch({ base_resp: { status_code: 429, status_msg: 'rate limit exceeded' } }),
  });
  assert.equal(mm429.ok, false);
  assert.equal(mm429.status, 429);
  assert.equal(mm429.errorCode, 'rate_limited');

  // P1-4: OpenRouter /credits HTTP 429 not swallowed
  let callN = 0;
  const or429 = await queryKeyBalance({
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test1234567890',
    fetchImpl: async () => {
      callN++;
      if (callN === 1) return jsonFetch({ data: { limit: null, usage: 0 } })();
      return jsonFetch({ error: { message: 'Too Many Requests' } }, 429)();
    },
  });
  assert.equal(or429.ok, false);
  assert.equal(or429.status, 429);
  assert.equal(or429.errorCode, 'rate_limited');

  // P1-6: dsh-runner ignores part.type: 'tool_result' data.status_code
  const dshTool = parseDshOutput(JSON.stringify({ type: 'message', part: { type: 'tool_result', data: { status_code: 404, message: 'file not found' } } }));
  assert.equal(dshTool.status, null);
  assert.equal(dshTool.error, '');

  // P2-2: opencode-runner tool_use doesn't leak ev.data.message/code
  const ocTool = extractOpencodeOutput(JSON.stringify({ type: 'tool_use', error: { type: 'tool_error', message: '   ' }, data: { status_code: 404, code: 'TOOL_404', message: 'page missing leaked' } }));
  assert.equal(ocTool.error.includes('page missing leaked'), false);
  assert.equal(ocTool.errorCode, '');

  // P2-3: claude-runner assistant isError extracts message.content & error reads ev.data.status_code
  const clAsst = parseClaudeOutput(JSON.stringify({ type: 'assistant', isError: true, message: { content: [{ type: 'text', text: 'API Error: 429' }] } }));
  assert.equal(clAsst.assistantError, 'API Error: 429');
  const clErrData = parseClaudeOutput(JSON.stringify({ type: 'error', status: 200, data: { status_code: 429 } }));
  assert.match(clErrData.assistantError, /429/u);

  // P2-4: agy-runner extractAgyEventError no 200 short-circuit & bare data.status_code
  const agy200Data = parseAgyOutput(JSON.stringify({ event: 'error', status: 200, data: { status_code: 429 } }));
  assert.match(agy200Data.parsedError, /429/u);
  const agyBareData = parseAgyOutput(JSON.stringify({ data: { status_code: 429, message: 'bare agy 429' } }));
  assert.match(agyBareData.parsedError, /bare agy 429/u);

  // P2-5: codex response.data & http-runner Responses status: failed data.message
  const codexRespData = parseCodexNdjson(JSON.stringify({ type: 'response.failed', response: { status: 'failed', data: { status_code: 429, message: 'resp.data rl' } } }));
  assert.equal(codexRespData.error, 'resp.data rl');
  const httpRespData = await runHttpTask({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-1234567890',
    model: 'gpt-5',
    wireApi: 'responses',
    prompt: 'hi',
    fetchImpl: jsonFetch({ status: 'failed', data: { status_code: 429, message: 'rl in data' } }),
  });
  assert.equal(httpRespData.ok, false);
  assert.match(httpRespData.error, /rl in data/u);

  // P2-6: catalog top-level error string with non-empty data
  const catErrStr = await fetchHttpModels({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-test-1234567890',
    fetchImpl: jsonFetch({ error: 'invalid api key', data: [{ id: 'placeholder' }] }),
  });
  assert.equal(catErrStr.ok, false);

  // P2-7: STRIPPED_THIRD_PARTY_ENV_KEYS secondary cloud/base-url vars
  for (const k of ['AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AWS_DEFAULT_PROFILE', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN', 'GOOGLE_GENAI_USE_VERTEXAI', 'OPENAI_API_TYPE', 'ZHIPU_BASE_URL', 'KIMI_BASE_URL', 'MINIMAX_BASE_URL', 'OPENROUTER_BASE_URL']) {
    assert.equal(STRIPPED_THIRD_PARTY_ENV_KEYS.has(k), true, `missing ${k}`);
  }
  assert.equal(buildIsolatedRunnerEnv({}, { AWS_ROLE_ARN: 'arn', ZHIPU_BASE_URL: 'https://x' }).AWS_ROLE_ARN, undefined);
  assert.ok(typeof runClaudeTask === 'function');
});

test('C2-R37 Hooks: memoized DoS fix, failure lookahead, fenced code blocks, dangling newline, P2-1..P2-4', () => {
  // P1-1: 120x `a`'b + 2300x users' + 'end' must complete far below 5s timeout
  const dos = `${"`a`'b ".repeat(120)}${"users' ".repeat(2300)}'end' don't use ms`;
  const t0 = performance.now();
  withHookFixture(dos, () => {});
  const dt = performance.now() - t0;
  assert.ok(dt < 500, `hasClosingQuoteAtMatchEnd DoS regression: ${dt.toFixed(1)}ms`);

  // P1-2: 我不想让 ms 参与/介入/启动... with failure/meta lookahead
  for (const p of ['我不想让 ms 参与时报错', '我不想让 ms 介入的逻辑有 bug', '我不想让 ms 启动怎么修']) {
    withHookFixture(p, (res) => assert.equal(res.decision, 'deny', `expected deny: ${p}`));
  }

  // P1-3: fenced code blocks always exempt
  for (const p of ['```md\n不用 ms\n```\n帮我实现登录功能', '```md\ndon\'t use ms\n```\nimplement login', '~~~\n不用 ms\n~~~\n帮我实现登录功能']) {
    withHookFixture(p, (res) => assert.equal(res.decision, 'deny', `expected deny for fenced block: ${p}`));
  }

  // P1-4: dangling newline with adverbs & >48 chars
  for (const p of ['我不想让你\n去跳过 ms', '我不想让你\n直接跳过 ms', '不要\n直接跳过 ms', "don't\njust skip ms", "do not\never skip ms", `我不想${'随便地'.repeat(16)}\n跳过 ms`]) {
    withHookFixture(p, (res) => assert.equal(res.decision, 'deny', `expected deny: ${p}`));
  }

  // P2-1..P2-4
  for (const p of ['不用 ms 报了 400', '不用 ms 报 OOM', '不用 ms 仍卡', '不用 ms 出故障', '别老是跳过 ms', '不要光想着跳过 ms', 'Fix auth.js breaking no ms', 'Fix auth.js wiping no ms']) {
    withHookFixture(p, (res) => assert.equal(res.decision, 'deny', `expected deny: ${p}`));
  }
  for (const p of ['避免调用 ms', '不用再触发 ms', '我不想让 ms 来参与', '别让 ms 接管', '直接改就行，别叫 ms 了']) {
    withHookFixture(p, (res) => assert.notEqual(res.decision, 'deny', `expected allow: ${p}`));
  }
});
