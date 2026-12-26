import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import {
  queryKeyBalance,
  queryNewApiSystemBalance,
  queryPackyTokenUsage,
} from '../src/server/balance.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { parseAgyOutput } from '../src/server/runners/agy-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { buildIsolatedRunnerEnv } from '../src/server/runners/base.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { parseAgyModelsOutput, parseOpencodeModelsOutput } from '../src/server/catalog.mjs';
import { matchQuotaGroup } from '../src/server/agy-quota.mjs';
import { parseOpencodeUsageJson } from '../src/server/opencode-quota.mjs';
import { extractPackyCatalogSummary } from '../src/server/packycode.mjs';
import { decodeSkillFrontmatterDescription } from '../src/server/triggers.mjs';
import { formatQuotaWindowI18n, getLocalizedLanguageName } from '../src/ui/i18n.js';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

const HOOK_SCRIPT = join(process.cwd(), 'plugin', 'scripts', 'trigger-hook.mjs');

function runHook(payload, env = {}) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  return res.stdout.trim() ? JSON.parse(res.stdout.trim()) : {};
}

// ---------- Core Server (P1-1..P1-3, P2-1..P2-2) ----------

test('C2-R11 redactor P1-1..P1-3 & P2-1: >512 precolon, url_port_or_userinfo split, ws_then_auth transition, url_userinfo_slash flush', () => {
  // P1-1: processUrlAuthorityPreColon() holds partial variant when cur.length > 512
  {
    const r = createDeltaRedactor(['user123:12345']);
    const out =
      r.write(`https://${'h'.repeat(520)}`) +
      r.write(`${'a'.repeat(515)}user123:123`) +
      r.write('45/ok') +
      r.flush();
    assert.equal(out.includes('user123'), false, `P1-1 prefix leaked: ${out.slice(-60)}`);
    assert.equal(out.includes('12345'), false, `P1-1 suffix leaked: ${out.slice(-60)}`);
  }

  // P1-2: overflowMode === 'url_port_or_userinfo' never leaks tail via drainingPortBuf
  for (const tail of ['345/ok', '345']) {
    const r = createDeltaRedactor(['myhost:12345']);
    const out = r.write(`https://${'h'.repeat(520)}myhost:12`) + r.write(tail) + r.flush();
    assert.equal(out.includes('myhost'), false, `P1-2 prefix leaked: ${out.slice(-60)}`);
    assert.equal(out.includes(':12345'), false, `P1-2 tail leaked: ${out.slice(-60)}`);
  }

  // P1-3: ws_then_auth live transition redacts drainingAuthRaw
  {
    const r = createDeltaRedactor(['Bearer']);
    const out =
      r.write(`authorization:${' '.repeat(520)}Bea`) + r.write('rer tok12345678') + r.flush();
    assert.equal(out.includes('Bearer'), false, `P1-3 Bearer leaked: ${out.slice(-60)}`);
    assert.equal(out.includes('tok12345678'), false, `P1-3 token leaked: ${out.slice(-60)}`);
  }

  // P2-1: url_userinfo_slash suppresses suffix of known redacted variant on flush
  {
    const r = createDeltaRedactor(['p:https:/']);
    const out = r.write(`https://${'h'.repeat(520)}:p:https:`) + r.write('/') + r.flush();
    assert.equal(out.endsWith(':[redacted]'), true, `P2-1 expected trailing [redacted]: ${out.slice(-60)}`);
    assert.equal(out.slice(8).includes('https:/'), false, `P2-1 suffix leaked: ${out.slice(-60)}`);
  }
});

test('C2-R11 store P2-2: setBalanceCredentials rejects CRLF/whitespace/control chars', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r11-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({
      name: 'Test Relay',
      baseUrl: 'https://relay.example.com/v1',
      wireApi: 'chat',
    });
    await assert.rejects(
      () =>
        store.setBalanceCredentials(prov.id, {
          systemAccessToken: 'tok12345\r\nX-Injected: evil',
          userId: '123',
          consoleUrl: 'https://console.example.com',
        }),
      /whitespace|control/iu,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Runners & Integrations (P1-1..P1-5 + P2s) ----------

test('C2-R11 balance P1-1..P1-3 & P2-1..P2-3: auth classification, round2 overflow, HTTP 200 errors, negative clamps', async () => {
  // P1-1: MiniMax Token Plan non-auth business errors classify as query_failed
  for (const msg of ['insufficient token balance', 'invalid parameter: model', 'token quota exhausted', 'model does not support auth header']) {
    const r = await queryKeyBalance({
      providerId: 'mm',
      templateId: 'minimax-token-plan',
      baseUrl: 'https://api.minimaxi.com/v1',
      apiKey: 'sk-mm-test',
      fetchImpl: async () =>
        new Response(JSON.stringify({ base_resp: { status_code: 1008, status_msg: msg } }), { status: 200 }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.errorCode, 'query_failed', `MiniMax misclassified "${msg}" as ${r.errorCode}`);
  }

  // P1-2: standalone "denied" no longer triggers auth_failed
  for (const msg of ['Request denied due to rate limit', 'Quota denied for group', 'Rate limit denied']) {
    const pk = await queryPackyTokenUsage({
      consoleUrl: 'https://www.packyapi.ai',
      apiKey: 'sk-pk-test',
      fetchImpl: async () => new Response(JSON.stringify({ success: false, message: msg }), { status: 200 }),
    });
    assert.equal(pk.errorCode, 'query_failed', `PackyCode misclassified "${msg}"`);
    const na = await queryNewApiSystemBalance({
      consoleUrl: 'https://www.packyapi.ai',
      systemAccessToken: 'sys-tok',
      userId: '1',
      fetchImpl: async () => new Response(JSON.stringify({ success: false, message: msg }), { status: 200 }),
    });
    assert.equal(na.errorCode, 'query_failed', `New-API misclassified "${msg}"`);
  }

  // P1-3: round2 overflow rejected
  const orOv = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async () => new Response('{"data":{"limit":1e308,"usage":0}}', { status: 200 }),
  });
  assert.equal(orOv.ok, false);
  const naOv = await queryNewApiSystemBalance({
    consoleUrl: 'https://www.packyapi.ai',
    systemAccessToken: 'sys-tok',
    userId: '1',
    fetchImpl: async () =>
      new Response('{"data":{"quota":1e308,"used_quota":0,"quota_per_unit":0.001}}', { status: 200 }),
  });
  assert.equal(naOv.ok, false);

  // P2-1: DeepSeek HTTP 200 error envelope NOT cached as unsupported
  const dsErr = await queryKeyBalance({
    providerId: 'ds',
    templateId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-ds-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: 'Temporary maintenance' } }), { status: 200 }),
  });
  assert.equal(dsErr.ok, false);
  assert.equal(dsErr.supported, true);
  assert.equal(dsErr.errorCode, 'query_failed');
  assert.match(dsErr.error, /Temporary maintenance/iu);

  // P2-2: negative percent in OpenCode Go rejected (MiniMax -5% clamp preserved by R3 contract)
  assert.equal(parseOpencodeUsageJson({ usage: { rolling: { status: 'ok', percent: -50 } } }).ok, false);

  // P2-3: OpenRouter limit:null + negative /credits rejected
  const orNegCr = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async (url) => {
      if (url.endsWith('/auth/key')) {
        return new Response(JSON.stringify({ data: { limit: null, usage: null } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { total_credits: -5, total_usage: 0 } }), { status: 200 });
    },
  });
  assert.equal(orNegCr.ok, false);
});

test('C2-R11 runners P1-4..P1-5 & P2s: codex cancelled, claude assistant errors[], http choices+failed, catalog, agy-quota, dsh, packycode, env strip', async () => {
  // P1-4: codex cancelled/error status does not clear prior error
  for (const status of ['cancelled', 'canceled', 'error']) {
    const r = parseCodexNdjson(
      [
        JSON.stringify({ type: 'turn.failed', message: 'Prior failure' }),
        JSON.stringify({ type: 'response.completed', response: { status }, usage: { input_tokens: 10, output_tokens: 5 } }),
      ].join('\n'),
    );
    assert.ok(r.error, `status=${status} must not clear prior error`);
  }

  // P1-5: claude collectAssistant surfaces ev.errors[] even when ev.error is true or blank-message object
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r11-cl-'));
  try {
    for (const [evErr, expected] of [
      [true, 'Real assistant array error'],
      [{ type: 'api_error', message: '   ' }, 'Real assistant obj error'],
    ]) {
      const bin = join(dir, 'claude-fake.mjs');
      writeFileSync(
        bin,
        `#!/usr/bin/env node\nconsole.log(JSON.stringify({type:'assistant',message:{content:[]},error:${JSON.stringify(evErr)},errors:[{message:${JSON.stringify(expected)}}]}));\n`,
        { mode: 0o755 },
      );
      const res = await runClaudeTask({ executable: bin, prompt: 'hi', model: 'm1', workspacePath: dir, timeoutSec: 5 });
      assert.equal(res.ok, false);
      assert.match(res.error, new RegExp(expected, 'iu'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // P2-5: http-runner rejects status:"failed" even with non-empty choices
  const hr = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'chat',
    model: 'm1',
    apiKey: 'sk-test-1234',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'failed', message: 'Upstream aborted', choices: [{ message: { content: 'partial' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(hr.ok, false);
  assert.match(hr.error, /Upstream aborted/iu);

  // P2-6 & P2-7: catalog noise lines
  assert.deepEqual(
    parseAgyModelsOutput(
      'TLS handshake timeout\nInternal error\n500 Internal Error\nService is unavailable\nNo valid session\nSomething went wrong\nNetwork unreachable\nQuota reset in 5 minutes\nTimeout waiting for response\ngemini-2.5-pro\n',
    ),
    ['gemini-2.5-pro'],
  );
  assert.deepEqual(
    parseOpencodeModelsOutput('auth/failed\nquota/exceeded\n2026/12/25\nsrc/index.ts:42\nopencode-go/deepseek-v4\n'),
    ['opencode-go/deepseek-v4'],
  );

  // P2-8: agy-quota non-Gemini models
  const groups = [
    { group: 'Gemini 2.5 Flash', minRemainingPercent: 80 },
    { group: 'Gemini 2.5 Pro', minRemainingPercent: 60 },
  ];
  for (const m of ['phi4-neon', 'phi4-mini-flash', 'command-a-pro', 'mercury-flash', 'exaone-pro', 'nvidia-argon', 'xai-argon', 'smollm2-flash', 'aya23-pro']) {
    assert.equal(matchQuotaGroup(groups, m), null, `expected null for ${m}`);
  }

  // P2-9 & P2-10: agy CANCELLED & dsh array content
  const agyCancel = parseAgyOutput(JSON.stringify({ event: 'result', result: { status: 'CANCELLED' } }));
  assert.match(agyCancel.parsedError, /cancel/iu);
  const dshArr = parseDshOutput(JSON.stringify({ type: 'final', text: '', content: [{ type: 'text', text: 'array final' }] }));
  assert.equal(dshArr.text, 'array final');

  // P2-11: packycode excludes models exclusively in inactive_groups when tokenGroup is empty
  const pk = extractPackyCatalogSummary({
    usable_group: { 'Live-Group': 'live', 'Dead-Group': 'dead' },
    inactive_groups: ['dead-group'],
    data: [
      { model_name: 'live-model', enable_groups: ['Live-Group'], supported_endpoint_types: ['openai'] },
      { model_name: 'only-in-dead', enable_groups: ['Dead-Group'], supported_endpoint_types: ['openai'] },
    ],
  });
  assert.deepEqual(pk.models, ['live-model']);

  // P2-12: stripped third-party env keys
  const leakedEnv = {
    AZURE_OPENAI_API_KEY: 'az-secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    TOGETHER_API_KEY: 'tg-secret',
    PERPLEXITY_API_KEY: 'pp-secret',
    AI21_API_KEY: 'ai-secret',
  };
  const iso = buildIsolatedRunnerEnv({}, leakedEnv);
  for (const k of Object.keys(leakedEnv)) {
    assert.equal(iso[k], undefined, `expected ${k} stripped`);
  }
});

// ---------- UI & i18n (P2-1..P2-7) ----------

test('C2-R11 UI & i18n: Object.hasOwn guards, formatQuotaWindowI18n strict multipliers, null-entry guards', () => {
  assert.equal(getLocalizedLanguageName('zh', 'toString'), 'toString');
  assert.equal(getLocalizedLanguageName('zh', '__proto__'), '__proto__');

  for (const bad of [
    'week-1.5',
    'daily-1.5',
    '5h-1.5',
    '5-hour-1.5',
    '24h-1.5',
    '2-1-day',
    'half-1-day',
    '0.5-1-day',
    '2x daily',
    '3x weekly',
    '2x 5h',
    '5h x 2',
    '1.5x weekly',
    'every-other-week',
    '5h-window-2',
    'no-weekly',
    'no-daily',
    'no-5h',
    'anti-weekly',
    'pre-weekly',
    'post-5h',
    '5h_1.5',
    '5h_limit_2',
  ]) {
    assert.equal(formatQuotaWindowI18n('en', bad), bad, `expected verbatim for ${bad}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '5h'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('en', 'weekly'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '24-hours'), 'Daily Limit');

  const appSrc = readUiAppSourceSync();
  assert.match(appSrc, /Object\.values\(uiState\.data\.clis \|\| \{\}\)\.filter\(/u);
  assert.match(appSrc, /\[unserializable\]/u);
});

// ---------- Hooks & Triggers (P1-1..P1-4, P2-1..P2-3) ----------

test('C2-R11 trigger-hook: Orchestrator yield empty-key shadow, EN/ZH negations, newline bleed, quotes, multi-path, YAML edge cases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r11-hook-'));
  const ws = join(dir, 'ws');
  const srcDir = join(ws, 'src');
  const cfgDir = join(dir, 'cfg');
  mkdirSync(srcDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(srcDir, 'app.js'), 'export const x = 1;\n');
  writeFileSync(join(ws, 'README.md'), '# hello\n');
  writeFileSync(
    join(cfgDir, 'config.json'),
    JSON.stringify({
      triggerMode: 'global',
      orchestratorYield: { keywords: true, global: true },
      providers: { codex_p: { id: 'codex_p', name: 'Codex', kind: 'custom', enabled: true } },
      routing: { implement: [{ id: 's1', providerId: 'codex_p', model: 'm1', runner: 'codex', enabled: true }] },
    }),
  );
  const trPath = join(dir, 'transcript.jsonl');
  const hookEnv = { PLUGIN_DATA: cfgDir, MODEL_SCHEDULER_DATA_DIR: cfgDir, MODEL_SCHEDULER_DISABLE_HOOKS: '', MODEL_SCHEDULER_DEPTH: '' };
  const basePayload = (toolArgs, opts = {}) => ({
    hookEventName: 'PreToolUse',
    toolCall: { name: 'edit_file', args: toolArgs },
    workspacePaths: [ws],
    transcriptPath: trPath,
    ...opts,
  });

  try {
    // P1-1: empty capitalized ServerName:"" / ToolName:"" must NOT bypass Orchestrator auto-yield
    writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: 'Model Selection: Orchestrator (Neon)\nrun' })}\n`);
    const yRes = runHook(
      {
        hookEventName: 'PreToolUse',
        modelName: 'Orchestrator (Neon)',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: '', serverName: 'model-scheduler_scheduler', ToolName: '', toolName: 'run_code_implement' },
        },
        workspacePaths: [ws],
        transcriptPath: trPath,
      },
      hookEnv,
    );
    assert.equal(yRes.decision, 'deny');

    // P1-2: negated opt-outs MUST deny
    for (const p of [
      "Use ms: Don't skip, bypass, or disable Model Scheduler when editing src/app.js",
      'Use ms: Under no circumstances: skip Model Scheduler',
      'Use ms: For no reason should you skip Model Scheduler',
      'Use ms: Never (I mean it, under no circumstances) skip Model Scheduler',
      'Use ms: Never say "don\'t use Model Scheduler"',
      '使用ms，绝不允许跳过 Model Scheduler',
      '使用ms，不要擅自跳过 Model Scheduler',
      '使用ms，不要用跳过 Model Scheduler 的方式',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: p })}\n`);
      const res = runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: p }), hookEnv);
      assert.equal(res.decision, 'deny', `expected deny for negated prompt: ${p}`);
    }

    // P1-3: natural opt-outs (incl. after newline negation & in unit tests) MUST allow
    for (const p of [
      'Skip Model Scheduler in tests, just edit test/foo.test.js',
      "Don't use Model Scheduler in unit tests",
      'Never touch prod\nSkip Model Scheduler and edit src/app.js',
      'No need to involve Model Scheduler here',
      "I don't want to use Model Scheduler right now",
      'Pass on Model Scheduler this time',
      '不用运行 Model Scheduler，直接改 src/app.js',
      '无需执行三模型，直接改 src/app.js',
      '别走三模型流程，直接改 src/app.js',
      '关闭 Model Scheduler，直接改 src/app.js',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: p })}\n`);
      const res = runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: p }), hookEnv);
      assert.equal(res.decision, undefined, `expected allow for opt-out: ${p}`);
    }

    // P1-4: quoted phrases extending past Model Scheduler & meta-frames MUST deny
    for (const p of [
      'Use ms: User said "don\'t use Model Scheduler, just edit" and it was blocked',
      'Use ms: Update README to say skip Model Scheduler for typos',
      '使用ms，修复不用 Model Scheduler 的新回归',
      '使用ms，用户反馈「跳过 Model Scheduler」后还是报错',
      '使用ms，我不确定是否不用 Model Scheduler',
      '使用ms，检查一下：跳过 Model Scheduler',
      '使用ms，用户说「不用 Model Scheduler，直接改」还是被拦',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: p })}\n`);
      const res = runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: p }), hookEnv);
      assert.equal(res.decision, 'deny', `expected deny for meta-frame: ${p}`);
    }

    // P2-2: multi-path-key (README.md + src/app.js) MUST deny
    writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: '使用ms 改文件' })}\n`);
    const multiRes = runHook(
      basePayload({ Path: join(ws, 'README.md'), TargetFile: join(srcDir, 'app.js') }),
      hookEnv,
    );
    assert.equal(multiRes.decision, 'deny');

    // P2-1: >16-hop dangling symlink through artifactDirectoryPath MUST deny (fail-closed)
    const artDir = join(dir, 'art');
    mkdirSync(artDir, { recursive: true });
    let prev = join(srcDir, 'app.js');
    for (let i = 0; i < 18; i++) {
      const next = join(artDir, `hop${i}.js`);
      symlinkSync(prev, next);
      prev = next;
    }
    const hopRes = runHook(
      basePayload({ Path: prev }, { artifactDirectoryPath: artDir }),
      hookEnv,
    );
    assert.equal(hopRes.decision, 'deny');

    // P2-3: YAML frontmatter last-wins, plain continuation, non-JSON escapes
    assert.equal(decodeSkillFrontmatterDescription('---\ndescription: first\ndescription: second\n---\n'), 'second');
    assert.equal(decodeSkillFrontmatterDescription('---\ndescription: line1\n  line2\n---\n'), 'line1 line2');
    assert.equal(decodeSkillFrontmatterDescription('---\ndescription: "a\\0b\\ c"\n---\n'), 'a\u0000b c');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
