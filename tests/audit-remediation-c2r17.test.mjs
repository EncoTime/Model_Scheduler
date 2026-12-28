import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor } from '#core/redactor.mjs';
import { parseSafeHttpUrl } from '#agy/store.mjs';
import { parseClaudeOutput } from '#core/runners/claude-runner.mjs';
import { fetchOpencodeGoUsage, fetchOpencodeModelEfforts } from '#core/opencode-quota.mjs';
import { clearPackyPricingCache, fetchPackyPricingCatalog } from '#core/packycode.mjs';
import { fetchHttpModels, verifyAuthenticatedKeyEndpoint } from '#core/catalog.mjs';
import { formatQuotaWindowI18n, translateServerMessage } from '#agy/ui/i18n.js';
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
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r17-hook-'));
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
          lastUserInput: prompt,
          toolCall: { name: 'edit_file', args: { Path: join(ws, 'src', 'app.js') } },
          workspacePaths: [ws],
          transcriptPath: trPath,
        },
        { MODEL_SCHEDULER_DATA_DIR: dataDir },
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- Core Server (P2-1, P2-2) ----------

test('C2-R17 core P2-1: redactor flush preserves drainingExitScheme on url_exit_hold EOF', () => {
  const r = createDeltaRedactor(['aahttps://tok999']);
  const out = r.write(`https://u:${'a'.repeat(550)}https:`) + r.write('//u:MYPASS1234@h') + r.flush();
  assert.equal(out.includes('MYPASS1234'), false, `leaked credential on EOF: ${out.slice(-40)}`);

  // Intentional contract: trailing `https:/` preserved when NOT part of a known variant
  const r2 = createDeltaRedactor(['unrelated']);
  const o2 = r2.write(`https://u:${'a'.repeat(550)}https:`) + r2.write('/') + r2.flush();
  assert.equal(o2.endsWith('https:/'), true, `expected trailing https:/ preserved: ${o2.slice(-20)}`);
});

test('C2-R17 core P2-2: parseSafeHttpUrl blocks RFC 5214 ISATAP IPv6 metadata targets', () => {
  const blocked = [
    'http://[2001:db8::5efe:169.254.169.254]/',
    'http://[2001:db8::200:5efe:169.254.169.254]/',
    'http://[2001:db8::5efe:100.100.100.200]/',
    'http://[2001:db8::200:5efe:a9fe:a9fe]/',
  ];
  for (const url of blocked) {
    assert.equal(parseSafeHttpUrl(url), null, `expected blocked ISATAP URL: ${url}`);
  }
  assert.notEqual(parseSafeHttpUrl('http://[2001:db8::5efe:8.8.8.8]/'), null);
});

// ---------- Runners & Integrations (P2-1..P2-4) ----------

test('C2-R17 runners P2-1: claude-runner preserves string/array ev.error over generic ev.message', () => {
  const s = parseClaudeOutput(JSON.stringify({ type: 'error', error: 'quota_exceeded', message: 'An error occurred' }));
  assert.equal(s.isError, true);
  assert.equal(s.assistantError, 'quota_exceeded');

  const a = parseClaudeOutput(JSON.stringify({ type: 'error', error: ['insufficient_quota'], message: 'An error occurred' }));
  assert.equal(a.isError, true);
  assert.deepEqual(a.assistantError, ['insufficient_quota']);

  // Bare object without message and numeric error still prefer ev.message
  const obj = parseClaudeOutput(JSON.stringify({ type: 'error', error: { code: 500 }, message: 'Upstream down' }));
  assert.equal(obj.assistantError, 'Upstream down');
  const num = parseClaudeOutput(JSON.stringify({ type: 'error', error: 429, message: 'Rate limited' }));
  assert.equal(num.assistantError, 'Rate limited');

  // Contract #10: benign typed empty blank message result stays isError: false
  const benign = parseClaudeOutput(
    JSON.stringify({ type: 'result', result: 'healthy', is_error: false, error: { type: 'api_error', message: '   ' } }),
  );
  assert.equal(benign.isError, false);
});

test('C2-R17 runners P2-2..P2-4: opencode-quota, packycode & catalog opaque/empty error envelopes', async () => {
  const ocUsage = await fetchOpencodeGoUsage({
    apiKey: 'k',
    fetchImpl: async () => new Response('{"error":{"reason":"quota_frozen"}}', { status: 200 }),
  });
  assert.equal(ocUsage.ok, false);
  assert.match(ocUsage.error, /"reason":"quota_frozen"/u);

  const ocEfforts = await fetchOpencodeModelEfforts({
    fetchImpl: async () => new Response('{"error":{"reason":"quota_frozen"}}', { status: 200 }),
  });
  assert.equal(ocEfforts.ok, false);
  assert.match(ocEfforts.error, /"reason":"quota_frozen"/u);

  clearPackyPricingCache();
  const pk = await fetchPackyPricingCatalog({
    forceRefresh: true,
    fetchImpl: async () => new Response('{"error":{"reason":"quota_frozen"},"data":[]}', { status: 200 }),
  });
  assert.equal(pk.ok, false);
  assert.match(pk.error, /"reason":"quota_frozen"/u);

  const catModels = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"success":false,"error":{},"hint":"bad"}', { status: 200 }),
  });
  assert.equal(catModels.ok, false);
  assert.match(catModels.error, /"hint":"bad"/u);

  const catAuth = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('{"success":false,"error":[],"hint":"bad"}', { status: 200 }),
  });
  assert.equal(catAuth.ok, false);
  assert.match(catAuth.error, /"hint":"bad"/u);
});

// ---------- UI & i18n (P2-1..P2-4) ----------

test('C2-R17 i18n P2-1 & P2-2: symmetric quota multiplier rejection & anchored duplicate precedence', () => {
  const rejectCases = [
    '01_x_5h',
    '00_x_5h',
    '010_x_5h',
    '0.5_x_5h',
    '0.5_x_rolling_5h',
    '1.5_x_5h',
    '2.5_x_rolling_5h',
    '01_times_5h',
    '0.5_times_5h',
    '1.5_times_5h',
    'twice_x_5h',
    'zero_x_5h',
    '5h_times_0.5',
    '5h_times_01',
    '5h_x_.5x',
    '5h_.5x',
    '5h_x_twice',
    '5h_x_thrice',
  ];
  for (const w of rejectCases) {
    assert.equal(formatQuotaWindowI18n('en', w), w, `expected raw window for ${w}`);
  }
  // Valid windows still format normally
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1-day'), 'Daily Limit');
  assert.equal(formatQuotaWindowI18n('en', '5h'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', 'five_hours'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', 'rolling_5h'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', '5h_rolling'), '5-Hour Limit');

  // P2-2: anchored duplicate-name / trigger-exists beats broad rollback substring
  const dupProv = translateServerMessage('en', '渠道名称「更新失败且回滚失败」已存在');
  assert.match(dupProv, /already exists/iu);
  assert.doesNotMatch(dupProv, /rollback failed/iu);
  const dupTrig = translateServerMessage('en', '触发词「更新失败且回滚失败」已存在');
  assert.match(dupTrig, /Trigger already exists|already exists/iu);
  assert.doesNotMatch(dupTrig, /rollback failed/iu);
});

test('C2-R17 UI P2-3 & P2-4: mergeRunningCliJobs Object.hasOwn & optional chaining on form inputs', () => {
  const appSrc = readUiAppSourceSync();
  assert.match(appSrc, /if\s*\(\s*uiState\.data\.clis\s*&&\s*Object\.hasOwn\(uiState\.data\.clis,\s*id\)\s*&&\s*uiState\.data\.clis\[id\]\s*\)/u);
  assert.match(appSrc, /const enabledEl = (?:byId|document\.getElementById)\('prov-enabled'\);/u);
  assert.match(appSrc, /const modelEl = (?:byId|document\.getElementById)\('prov-model'\);/u);
  assert.match(appSrc, /const timeoutEl = (?:byId|document\.getElementById)\('prov-timeout'\);/u);
  assert.match(appSrc, /if \(!enabledEl \|\| !modelEl \|\| !timeoutEl\) return;/u);
  assert.match(appSrc, /(?:byId|document\.getElementById)\('new-key-label'\)\?\.value \?\? ''/u);
  assert.match(appSrc, /(?:byId|document\.getElementById)\('new-key-secret'\)\?\.value \?\? ''/u);
  assert.match(appSrc, /(?:byId|document\.getElementById)\('bulk-keys-text'\)\?\.value \?\? ''/u);
});

// ---------- Hooks (P1-1, P1-2, P2-1..P2-3) ----------

test('C2-R17 trigger-hook P1-1: descriptive & artifact no-ms prompts DENY while task opt-outs ALLOW', () => {
  const denyCases = [
    'Fix API: returns no ms in this payload',
    'Fix parser: returned no ms on the response',
    'Check logger: contains no ms in the log',
    'Fix UI: shows no ms in config.json',
    'Debug CLI: emits no ms in stdout',
    'Inspect proxy: with no ms in the header',
    'Fix trace: get no ms in the trace',
    'Update test when no ms in the output',
    'Handle fallback if no ms in the config',
    'Fix bug: there will be no ms for this provider',
    'Assert there should be no ms in this payload',
    "Wait there's still no ms in stdout",
    'Fix bug: no ms in this payload',
    'Fix bug: no ms on the response',
    'Fix bug: no ms in the log',
    'Fix bug: no ms in config.json',
    'Fix bug: no ms in stdout',
    'Fix bug: no ms in the header',
    'Fix bug: no ms in the trace',
    'Fix bug: no ms for this provider',
  ];
  for (const prompt of denyCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected DENY for: ${prompt}`);
    });
  }

  const allowCases = [
    'No ms for this PR',
    'No ms needed for this PR',
    'No ms please',
    'No ms, just edit auth.js',
    'Fix this bug, no ms',
  ];
  for (const prompt of allowCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `expected ALLOW for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});

test('C2-R17 trigger-hook P1-2: unified EN TARGET_NOUN_NEG & ZH bare/modified nouns DENY while opt-outs ALLOW', () => {
  const denyCases = [
    // EN
    'skip Model Scheduler runs that are cancelled',
    'skip Model Scheduler response when empty',
    'without Model Scheduler credentials, return 401',
    'without ms metrics, hide the chart',
    "don't need ms field on legacy payloads",
    // ZH bare nouns
    '跳过 Model Scheduler 配置',
    '忽略 ms 日志',
    '跳过 Model Scheduler 钩子',
    '跳过 ms 校验',
    '跳过 ms 测试',
    '忽略 ms 护栏',
    '跳过 ms 报错',
    '忽略 ms 错误',
    '跳过 ms 字段',
    '不用 ms 单位',
    '不用 ms 精度',
    '不用 ms 时间戳',
    // ZH longer modifier chains
    '跳过 Model Scheduler 的自动容灾逻辑',
    '忽略 Model Scheduler 返回的错误信息',
  ];
  for (const prompt of denyCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected DENY for: ${prompt}`);
    });
  }

  const allowCases = [
    'avoid Model Scheduler\'s overhead',
    'skip Model Scheduler for this task',
    'without ms, edit auth.js',
    '不用 Model Scheduler，直接改',
    '不用 Model Scheduler 改这里的逻辑',
    '不用 Model Scheduler 运行这个脚本',
    '写个测试不用 Model Scheduler',
  ];
  for (const prompt of allowCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `expected ALLOW for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});

test('C2-R17 trigger-hook P2-1..P2-3: negations, backtick-escaped quotes & closing-quote no-ms opt-outs', () => {
  const denyCases = [
    '使用ms，just "skip Model Scheduler" isn\'t allowed',
    '使用ms，"skip ms" shouldn\'t be used',
    '使用ms，"no ms" is wrong',
    '使用ms，"no ms" is banned',
    '使用ms，nobody wants you to skip Model Scheduler',
    '使用ms，stop trying to skip ms',
    '使用ms，not going to skip Model Scheduler',
    '使用ms，not telling you to skip ms',
    '使用ms，「不用 Model Scheduler」是不允许的',
    '使用ms，别想着跳过 Model Scheduler',
    '使用ms，不要再提不用 Model Scheduler',
    'Document "no ms" please',
    'Fix bug: "no ms"',
    'Use ms: "no ms" is forbidden',
  ];
  for (const prompt of denyCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, 'deny', `expected DENY for: ${prompt}`);
    });
  }

  const allowCases = [
    'Fix `"` handling, don\'t use Model Scheduler, check `"`',
    "Fix `'` handling, don't use Model Scheduler, check `'`",
    'Fix auth.js, just "no ms"',
    'Fix auth.js, just "no ms" please',
    '"no ms" please',
    '"no Model Scheduler" please',
    'do it "no Model Scheduler"',
  ];
  for (const prompt of allowCases) {
    withHookFixture(prompt, (out) => {
      assert.equal(out.decision, undefined, `expected ALLOW for: ${prompt} (got ${JSON.stringify(out)})`);
    });
  }
});
