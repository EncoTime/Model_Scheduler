import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { parseSafeHttpUrl, SchedulerStore } from '../src/server/store.mjs';
import { queryKeyBalance, queryNewApiSystemBalance, queryPackyTokenUsage } from '../src/server/balance.mjs';
import { parseCodexNdjson } from '../src/server/runners/codex-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { fetchHttpModels, parseAgyModelsOutput, parseOpencodeModelsOutput } from '../src/server/catalog.mjs';
import { extractPackyCatalogSummary } from '../src/server/packycode.mjs';
import { decodeSkillFrontmatterDescription } from '../src/server/triggers.mjs';
import { formatQuotaWindowI18n } from '../src/ui/i18n.js';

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

// ---------- Core Server (P1-1, P1-2, P2-1, P2-2) ----------

test('C2-R12 store P1-1 & P1-2: Teredo compressed IPv6 SSRF & balanceUserId CRLF rejection', async () => {
  for (const u of [
    'http://[2001:0000:0000:0001:0000:0000:5601:5601]/',
    'http://[2001:0000:0000:0001:8000:63bf:5601:5601]/',
    'http://[2001:0000:0000:0001:0000:0000:9b9b:9b37]/',
    'http://[2001:0000:0000:0000:0000:0000:5601:5601]/',
    'http://[2002:a9fe::]/',
  ]) {
    assert.equal(parseSafeHttpUrl(u), null, `expected SSRF blocked: ${u}`);
  }
  assert.ok(parseSafeHttpUrl('http://[::1]:8080/v1'), 'IPv6 loopback must remain allowed');

  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r12-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({
      name: 'Relay Test',
      baseUrl: 'https://relay.example.com/v1',
      wireApi: 'chat',
    });
    await assert.rejects(
      () =>
        store.setBalanceCredentials(prov.id, {
          systemAccessToken: 'validtok12345',
          userId: '42\r\nX-Injected: pwn',
          consoleUrl: 'https://console.example.com',
        }),
      /whitespace|control/iu,
    );
    await store.updateProvider(prov.id, { balanceUserId: '99\nX-Bad: 1' });
    assert.equal(store.config.providers[prov.id].balanceUserId, '');

    const backup = store.exportSafeConfig('1.3.15');
    backup.config.providers[prov.id].balanceUserId = '77\r\nX-Backup: 1';
    await assert.rejects(() => store.importSafeConfig(backup, { currentPluginVersion: '1.3.15' }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2-R12 redactor P2-1 & P2-2: long url_userinfo_slash variant & flush({ boundary: true })', () => {
  const vLong = '1234567:https:/';
  const r1 = createDeltaRedactor([vLong]);
  const out1 = r1.write(`https://${'h'.repeat(520)}:${vLong.slice(0, -1)}`) + r1.write('/') + r1.flush();
  assert.equal(out1.slice(8).includes('https:/'), false, `long variant suffix leaked: ${out1.slice(-40)}`);

  const r2 = createDeltaRedactor([':123456']);
  const out2 = r2.write(`https://${'h'.repeat(520)}host:123`) + r2.write('45') + r2.flush({ boundary: true });
  assert.equal(out2.includes(':12345'), false, `drainingPortBuf boundary leaked: ${out2.slice(-30)}`);

  const r3 = createDeltaRedactor(['BearerX']);
  const out3 = r3.write(`authorization:${' '.repeat(520)}Bea`) + r3.write('rer') + r3.flush({ boundary: true });
  assert.equal(out3.includes('Bearer'), false, `drainingAuthRaw boundary leaked: ${out3.slice(-30)}`);
});

// ---------- Runners & Integrations (P1-1..P1-4 + P2s) ----------

test('C2-R12 balance P1-1..P1-4 & P2-1..P2-2: overflow guards, neg string credits, HTTP 200 envelopes, Kimi neg limit', async () => {
  const relayOv = await queryKeyBalance({
    providerId: 'r1',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async (url) =>
      url.includes('/subscription')
        ? new Response('{"hard_limit_usd":1e308}', { status: 200 })
        : new Response('{"total_usage":500}', { status: 200 }),
  });
  assert.equal(relayOv.ok, false);

  const mmOv = await queryKeyBalance({
    providerId: 'mm',
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-mm-test',
    fetchImpl: async () =>
      new Response('{"base_resp":{"status_code":0},"model_remains":[{"model_name":"general","current_interval_used_percent":1e308}]}', { status: 200 }),
  });
  assert.equal(mmOv.ok, false);

  const orFbOv = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async (url) =>
      url.endsWith('/auth/key')
        ? new Response('', { status: 404 })
        : new Response('{"data":{"total_credits":1e308,"total_usage":0}}', { status: 200 }),
  });
  assert.equal(orFbOv.ok, false);

  const orNegStr = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async (url) =>
      url.endsWith('/auth/key')
        ? new Response(JSON.stringify({ data: { limit: null, usage: null } }), { status: 200 })
        : new Response(JSON.stringify({ data: { total_credits: '-5', total_usage: '0' } }), { status: 200 }),
  });
  assert.equal(orNegStr.ok, false);

  // P2-1: HTTP 200 error envelope with data/usage/hard_limit_usd still present
  const orDataErr = await queryKeyBalance({
    providerId: 'or',
    templateId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'error', message: 'Key disabled', data: { limit: 100, usage: 10 } }), { status: 200 }),
  });
  assert.equal(orDataErr.ok, false);

  const msStatusFalse = await queryKeyBalance({
    providerId: 'ms',
    templateId: 'moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKey: 'sk-ms-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ code: 1, status: false, message: 'Bad moonshot request', data: null }), { status: 200 }),
  });
  assert.equal(msStatusFalse.ok, false);
  assert.match(msStatusFalse.error, /Bad moonshot request/iu);

  const pkErr = await queryPackyTokenUsage({
    consoleUrl: 'https://www.packyapi.ai',
    apiKey: 'sk-pk-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'error', message: 'Token paused', data: { total_available: 500000 } }), { status: 200 }),
  });
  assert.equal(pkErr.ok, false);

  const naErr = await queryNewApiSystemBalance({
    consoleUrl: 'https://www.packyapi.ai',
    systemAccessToken: 'sys-tok',
    userId: '1',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'error', message: 'Account locked', data: { quota: 500000 } }), { status: 200 }),
  });
  assert.equal(naErr.ok, false);

  // P2-2: Kimi negative limit rejected
  const kimiNeg = await queryKeyBalance({
    providerId: 'km',
    templateId: 'kimi-coding',
    baseUrl: 'https://api.kimi.com/coding/v1',
    apiKey: 'sk-km-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ usage: { limit: -10, used: 0 } }), { status: 200 }),
  });
  assert.equal(kimiNeg.ok, false);
});

test('C2-R12 runners P2-4..P2-10: claude error/system errors[], http canceled/success:false, dsh, opencode, codex item.status, catalog, packycode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r12-cl-'));
  try {
    for (const evType of ['error', 'system']) {
      const bin = join(dir, `cl-${evType}.mjs`);
      writeFileSync(
        bin,
        `#!/usr/bin/env node\nconsole.log(JSON.stringify({type:${JSON.stringify(evType)},subtype:'error',error:{code:500,message:'   '},errors:[{message:'Real ${evType} array error'}]}));\n`,
        { mode: 0o755 },
      );
      const res = await runClaudeTask({ executable: bin, prompt: 'hi', model: 'm1', workspacePath: dir, timeoutSec: 5 });
      assert.equal(res.ok, false);
      assert.match(res.error, new RegExp(`Real ${evType} array error`, 'iu'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const rCanceled = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'responses',
    model: 'm1',
    apiKey: 'sk-test-1234',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'canceled', output_text: 'partial text' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(rCanceled.ok, false);

  const rSuccessFalse = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'chat',
    model: 'm1',
    apiKey: 'sk-test-1234',
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: false, message: 'Quota blocked', choices: [{ message: { content: 'partial' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(rSuccessFalse.ok, false);

  const dshAsstArr = parseDshOutput(
    JSON.stringify({ type: 'assistant', content: [{ type: 'text', text: 'asst array' }] }),
  );
  assert.equal(dshAsstArr.text, 'asst array');
  const dshInc = parseDshOutput(JSON.stringify({ type: 'final', status: 'incomplete', text: 'partial' }));
  assert.ok(dshInc.error);

  assert.ok(extractOpencodeOutput(JSON.stringify({ type: 'step', is_error: true, message: 'Upstream crash' })).error);
  assert.ok(extractOpencodeOutput(JSON.stringify({ type: 'step', status: 'failed', message: 'Upstream crash' })).error);
  assert.match(
    extractOpencodeOutput(JSON.stringify({ type: 'error', error: { type: 'api_error', message: '   ' }, part: { error: 'Real part error' } })).error,
    /Real part error/iu,
  );

  const codexItem = parseCodexNdjson(
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', status: 'failed', text: 'partial failed text' } }),
  );
  assert.ok(codexItem.error);

  const catErr = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 'error', message: 'Stale', data: [{ id: 'stale-model' }] }), { status: 200 }),
  });
  assert.equal(catErr.ok, false);

  assert.deepEqual(
    parseAgyModelsOutput('500 Server Error\n400 Invalid Request\n403 Access Denied\n401 Authentication Failed\nRequest timed out\nConnection timed out\nFound 0 models\ngemini-2.5-pro\n'),
    ['gemini-2.5-pro'],
  );
  assert.deepEqual(
    parseOpencodeModelsOutput('i/o\nread/write\nand/or\nopencode-go/deepseek-v4\n'),
    ['opencode-go/deepseek-v4'],
  );

  const pk = extractPackyCatalogSummary({
    usable_group: { Default: 'default' },
    group_ratio: { Default: NaN },
    data: [{ model_name: 'gpt-5', enable_groups: ['default'], supported_endpoint_types: ['openai'] }],
  });
  assert.equal(pk.groups.length, 1);
  assert.equal(Number.isNaN(pk.groups[0].ratio), false);
});

// ---------- i18n P2-9 ----------

test('C2-R12 i18n P2-9: formatQuotaWindowI18n rejects trailing/leading Nx and word multipliers', () => {
  for (const bad of [
    'weekly-2x',
    'daily-2x',
    '5h-2x',
    '24h-2x',
    '1-week-2x',
    '1-day-2x',
    'weekly_window_1.5x',
    '2x-1-week',
    '2x_week',
    'twice daily',
    'twice-weekly',
    'triple-5h',
    'double-daily',
    '5h_twice',
    'weekly_twice',
  ]) {
    assert.equal(formatQuotaWindowI18n('en', bad), bad, `expected verbatim for ${bad}`);
  }
  assert.equal(formatQuotaWindowI18n('en', '1_week'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('en', '1-day'), 'Daily Limit');
});

// ---------- Hooks & Triggers (P1-1..P1-5, P2-1, P2-2) ----------

test('C2-R12 trigger-hook & YAML: quoted empty merge, >64-hop symlink, EN/ZH negations/opt-outs/meta-frames, YAML gaps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-c2r12-hook-'));
  const ws = join(dir, 'ws');
  const srcDir = join(ws, 'src');
  const cfgDir = join(dir, 'cfg');
  mkdirSync(srcDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(srcDir, 'app.js'), 'export const x = 1;\n');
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
    // P1-1: quoted empty '""' gets filled by argsJson -> Orchestrator yield deny
    writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: 'run' })}\n`);
    const yRes = runHook(
      {
        hookEventName: 'PreToolUse',
        modelName: 'Orchestrator (Neon)',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: '""', ToolName: '""' },
          argsJson: '{"ServerName":"model-scheduler_scheduler","ToolName":"run_code_implement"}',
        },
        workspacePaths: [ws],
        transcriptPath: trPath,
      },
      hookEnv,
    );
    assert.equal(yRes.decision, 'deny');

    // P1-2: >64-hop symlink chain through artifactDirectoryPath -> ws/src MUST deny
    const artDir = join(dir, 'art');
    mkdirSync(artDir, { recursive: true });
    let prev = join(srcDir, 'app.js');
    for (let i = 0; i < 66; i++) {
      const next = join(artDir, `hop${i}.js`);
      symlinkSync(prev, next);
      prev = next;
    }
    const hopRes = runHook(basePayload({ Path: prev }, { artifactDirectoryPath: artDir }), hookEnv);
    assert.equal(hopRes.decision, 'deny');

    // P1-3: negated opt-outs MUST deny
    for (const p of [
      'Use ms: In no event skip Model Scheduler',
      'Use ms: On no account skip Model Scheduler',
      'Use ms: Neither skip nor bypass Model Scheduler',
      "Use ms: Don't ever, under any circumstances, skip Model Scheduler",
      "Use ms: Don't (even for a tiny one-line change in auth.js!) skip Model Scheduler",
      "Use ms: Don't — even for a quick typo or comment fix in auth.js — skip Model Scheduler",
      "Use ms: Avoid saying 'skip Model Scheduler'",
      '使用ms，绝不跳过 Model Scheduler',
      '使用ms，不建议跳过 Model Scheduler',
      '使用ms，不要选择跳过 Model Scheduler',
      '使用ms，禁止使用「跳过 Model Scheduler」的方式',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: p })}\n`);
      assert.equal(runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: p }), hookEnv).decision, 'deny', `deny expected: ${p}`);
    }

    // P1-4: long quoted phrases & meta-frames MUST deny
    for (const p of [
      'Use ms: User said "don\'t use Model Scheduler, just go ahead and directly modify all files right now" and it was blocked',
      'Use ms: Update docs to mention "don\'t use Model Scheduler"',
      "Use ms: Add a comment saying don't use Model Scheduler here",
      'Use ms: Check the behavior of skip Model Scheduler',
      'Use ms: Should I skip Model Scheduler?',
      '使用ms，在 README 里加上「不用 Model Scheduler」的说明',
      '使用ms，看看「跳过 Model Scheduler」是不是有 bug',
      '使用ms，修一下不用 Model Scheduler 误拦的问题',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: p })}\n`);
      assert.equal(runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: p }), hookEnv).decision, 'deny', `deny expected: ${p}`);
    }

    // P1-5: natural opt-outs MUST allow
    for (const p of [
      'Opt out of Model Scheduler for this task',
      "I don't want Model Scheduler on this task",
      'Not using Model Scheduler this time',
      'Never mind Model Scheduler, just edit src/app.js',
      '别启动 Model Scheduler，直接改',
      '关掉 Model Scheduler，直接改',
      '不需要 Model Scheduler，直接改',
      '放弃使用 Model Scheduler',
    ]) {
      writeFileSync(trPath, `${JSON.stringify({ type: 'USER_INPUT', content: p })}\n`);
      assert.equal(runHook(basePayload({ Path: join(srcDir, 'app.js') }, { lastUserInput: p }), hookEnv).decision, undefined, `allow expected: ${p}`);
    }

    // P2-2: YAML decoding gaps
    assert.equal(decodeSkillFrontmatterDescription('---\ndescription: "line1\n  line2"\n---\n'), 'line1 line2');
    assert.equal(decodeSkillFrontmatterDescription("---\ndescription: 'line1\n  line2'\n---\n"), 'line1 line2');
    assert.equal(decodeSkillFrontmatterDescription('---\ndescription: >\n  line1\n\n  line2\n---\n'), 'line1\nline2');
    assert.equal(decodeSkillFrontmatterDescription('---\ndescription: |2\n    indented\n  base\n---\n'), '  indented\nbase');
    assert.equal(decodeSkillFrontmatterDescription('---\ndescription: line1\n\n  line2\n---\n'), 'line1\nline2');
    assert.equal(decodeSkillFrontmatterDescription('---\ndescription: "a\\0\\u0041"\n---\n'), 'a\u0000A');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
