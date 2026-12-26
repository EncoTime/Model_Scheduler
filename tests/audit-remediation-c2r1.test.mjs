import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgyModelsOutput, verifyAuthenticatedKeyEndpoint } from '../src/server/catalog.mjs';
import { extractSemver } from '../src/server/cli-manager.mjs';
import { isValidLogDir } from '../src/server/logger.mjs';
import { fetchWithRetry } from '../src/server/net-retry.mjs';
import {
  containsSecretFragment,
  createDeltaRedactor,
  redactSecrets,
  safeShortMessage,
  sliceUtf16Safe,
} from '../src/server/redactor.mjs';
import { extractTaskTitle, extractWorkspaceName, ModelRouter, sanitizeConversationId } from '../src/server/router.mjs';
import { killProcessTree, runChildProcess } from '../src/server/runners/base.mjs';
import { parseClaudeOutput } from '../src/server/runners/claude-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { decodeSkillFrontmatterDescription, rewriteSkillFrontmatter } from '../src/server/triggers.mjs';
import { PluginUpdater } from '../src/server/updater.mjs';
import { formatQuotaWindowI18n } from '../src/ui/i18n.js';
import { readUiAppSourceSync } from './helpers/ui-source.mjs';

function streamChunks(chunks) {
  const r = createDeltaRedactor([]);
  let out = '';
  for (const c of chunks) out += r.write(c);
  out += r.flush();
  return out;
}

test('C2-R1 redactor P0-1, P1-1, P2-4, P2-5: unified backward KV/ENV scan, parity, empty escaped quote, UTF-16 safe slicing', () => {
  const cases = [
    ['CLAUDE_CODE_OAUTH_TOKEN' + ' '.repeat(26) + '=' + 'a'.repeat(1023), 'LEAKED_SECRET_TAIL_9999'],
    ['api_key' + ' '.repeat(42) + '=' + 'a'.repeat(1023), 'LEAKED_API_KEY_TAIL_8888'],
    ['OPENAI_API_KEY' + ' '.repeat(1080) + '=', 'MY_SUPER_SECRET_KEY_123456'],
    ['Authorization:' + ' '.repeat(40) + 'Basic ' + 'a'.repeat(1020), 'LEAKED_BASIC_SECRET_999'],
    ['Authorization:' + ' '.repeat(40) + 'Token ' + 'a'.repeat(1020), 'LEAKED_TOKEN_SECRET_999'],
  ];
  for (const chunks of cases) {
    const out = streamChunks(chunks);
    assert.ok(!out.includes(chunks[1]), `leaked ${chunks[1]}: ${out.slice(-80)}`);
    assert.ok(out.includes('[redacted]'), `missing [redacted] for ${chunks[0].slice(0, 30)}`);
  }

  // P1-1: containsSecretFragment exact parity with GENERIC_PATTERNS
  assert.equal(containsSecretFragment('api_key=key_12345678'), true);
  assert.equal(containsSecretFragment('SK-12345678'), false);
  assert.equal(containsSecretFragment('HF_abcdefghijklmnopqrst'), false);

  // P2-4: ws_then_auth JSON-escaped empty string in one chunk
  const emptyEsc = streamChunks(['Authorization:' + ' '.repeat(520), '\\"\\" next=ok']);
  assert.equal(emptyEsc, 'Authorization:' + ' '.repeat(520) + '\\"\\" next=ok');

  // P2-5: UTF-16 surrogate-safe slicing
  assert.equal(sliceUtf16Safe('a'.repeat(3) + '😀rest', 4).isWellFormed(), true);
  assert.equal(safeShortMessage('a'.repeat(179) + '😀rest', [], 180).isWellFormed(), true);
  assert.equal(extractTaskTitle('a'.repeat(70) + '😀rest').isWellFormed(), true);
  assert.equal(extractWorkspaceName('/tmp/' + 'a'.repeat(63) + '😀rest').isWellFormed(), true);
  assert.equal(sanitizeConversationId('a'.repeat(127) + '😀rest').isWellFormed(), true);
});

test('C2-R1 logger P2-6 & net-retry P2-7: Windows superscript device names & budget-safe retry body read', async () => {
  assert.equal(isValidLogDir('C:\\Users\\a\\COM\u00b9', { allowAnyOs: true, platform: 'win32' }), false);
  assert.equal(isValidLogDir('C:\\Users\\a\\CON .txt', { allowAnyOs: true, platform: 'win32' }), false);

  const mockFetch = async () =>
    new Response(JSON.stringify({ error: 'rate_limited_upstream' }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'retry-after': '1' },
    });
  const res = await fetchWithRetry('https://example.com', {
    fetchImpl: mockFetch,
    timeoutMs: 100,
    maxRetries: 2,
    readBody: 'json',
  });
  assert.equal(res.response.status, 503);
  assert.deepEqual(res.data, { error: 'rate_limited_upstream' });
});

test('C2-R1 runners, catalog, cli-manager & updater: head/tail buffer, OpenCode errors, Zen routing, extractSemver, no-agy-cli latch', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ms-c2r1-'));
  try {
    // base.mjs P1-4: pre-truncation terminal error preserved & no phantom \n on split first line
    const termScript = join(work, 'term.mjs');
    writeFileSync(
      termScript,
      `process.stdout.write(JSON.stringify({ type: 'error', error: 'FATAL_AUTH_ERROR' }) + '\\n');
       process.stdout.write('y'.repeat(480) + '\\n');`,
      'utf8',
    );
    const termRes = await runChildProcess({
      executable: process.execPath,
      args: [termScript],
      cwd: work,
      timeoutMs: 5000,
      maxOutputBytes: 500,
    });
    assert.ok(termRes.stdout.includes('FATAL_AUTH_ERROR'), `lost terminal error: ${termRes.stdout}`);

    const splitScript = join(work, 'split.mjs');
    writeFileSync(
      splitScript,
      `process.stdout.write('{"type":"result","result":"part1');
       setTimeout(() => {
         process.stdout.write('-part2"}\\n' + 'log line\\n'.repeat(80));
       }, 20);`,
      'utf8',
    );
    const splitRes = await runChildProcess({
      executable: process.execPath,
      args: [splitScript],
      cwd: work,
      timeoutMs: 5000,
      maxOutputBytes: 500,
    });
    assert.ok(!splitRes.stdout.includes('part1\nlog line'), `phantom newline injected: ${splitRes.stdout.slice(0, 100)}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // catalog.mjs P1-5: OpenCode Zen with cli: 'opencode' hits /console/api/v2/me, not /inference/go
  const seenUrls = [];
  const zenRes = await verifyAuthenticatedKeyEndpoint({
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    apiKey: 'oc-zen-test-key',
    provider: { id: 'zen', templateId: 'opencode-zen', cli: 'opencode', wireApi: 'chat' },
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(zenRes.checked, true);
  assert.equal(zenRes.ok, true);
  assert.equal(seenUrls[0], 'https://opencode.ai/console/api/v2/me');

  // catalog.mjs P2-8: plain-text sentences rejected
  assert.deepEqual(parseAgyModelsOutput('No models available.\nUsing Gemini API key mode'), []);

  // opencode-runner.mjs P1-6: fatal non-retry error NOT wiped by empty step_finish(stop)
  const ocOut = extractOpencodeOutput(
    '{"type":"error","status":429,"error":{"message":"Rate limit exceeded"}}\n{"type":"step_finish","part":{"reason":"stop","tokens":{"input":10,"output":0}}}',
  );
  assert.equal(ocOut.status, 429);
  assert.ok(ocOut.error.includes('Rate limit exceeded'));

  // claude-runner.mjs P2-7: empty .error payload still sets isError: true
  const clOut = parseClaudeOutput(
    '{"type":"assistant","message":{"content":[{"type":"text","text":"partial"}]}}\n{"type":"error","error":""}',
  );
  assert.equal(clOut.isError, true);
  assert.ok(String(clOut.assistantError).length > 0);

  // cli-manager.mjs P2-5: IPv4 and 4-part versions rejected
  assert.equal(extractSemver('Using proxy http://127.0.0.1:7890\n2.1.357 (Claude Code)'), '2.1.357');
  assert.equal(extractSemver('v1.2.3.4'), null);

  // updater.mjs P2-6: no-agy-cli does not permanently latch _channelResolved
  const updaterDir = mkdtempSync(join(tmpdir(), 'ms-upd-c2r1-'));
  try {
    let agyPath = null;
    let listCalls = 0;
    const upd = new PluginUpdater({
      currentVersion: '1.3.15',
      pluginRoot: updaterDir,
      store: { dataDir: join(updaterDir, 'data') },
      cliManager: { resolveExecutable: async () => agyPath },
    });
    const first = await upd.resolveInstallChannel();
    assert.equal(first.resolvedVia, 'no-agy-cli');
    agyPath = '/usr/local/bin/agy';
    upd.listPluginsImpl = async () => {
      listCalls++;
      return [{ id: 'model-scheduler', name: 'model-scheduler', source: 'antigravity-plugins-partners', path: updaterDir }];
    };
    const second = await upd.resolveInstallChannel();
    assert.equal(listCalls, 1);
    assert.equal(second.managed, true);
  } finally {
    rmSync(updaterDir, { recursive: true, force: true });
  }
});

test('C2-R1 trigger-hook.mjs & triggers.mjs: is_error, quoted args, interior SYSTEM_MESSAGE, EN/ZH opt-outs, YAML block & dup keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hook-c2r1-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  try {
    const runHook = (event, payload) => {
      const out = execFileSync(process.execPath, ['plugin/scripts/trigger-hook.mjs'], {
        input: JSON.stringify({ hookEventName: event, ...payload }),
        env: { ...process.env, PLUGIN_DATA: dataDir, MODEL_SCHEDULER_DATA_DIR: dataDir, MODEL_SCHEDULER_DISABLE_HOOKS: '', MODEL_SCHEDULER_DEPTH: '' },
        encoding: 'utf8',
      });
      return JSON.parse(out.trim() || '{}');
    };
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

    // P1-11: is_error: true blocks edit_file
    const t1 = join(dir, 't1.jsonl');
    writeFileSync(
      t1,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Refactor src/app.js' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'tc1', name: 'call_mcp_tool', args: { ServerName: 'model-scheduler_scheduler', ToolName: 'run_code_implement' } }],
        }),
        JSON.stringify({ type: 'tool_result', tool_call_id: 'tc1', is_error: true, content: 'failed' }),
      ].join('\n'),
    );
    const r1 = runHook('PreToolUse', {
      toolCall: { name: 'edit_file', args: { Path: join(wsDir, 'src/app.js') } },
      workspacePaths: [wsDir],
      transcriptPath: t1,
      modelName: 'gemini-4-hydrogen-high',
    });
    assert.equal(r1.decision, 'deny');

    // P1-12: quoted ServerName/ToolName denied under Orchestrator
    const r2 = runHook('PreToolUse', {
      toolCall: { name: 'call_mcp_tool', args: { ServerName: '"model-scheduler_scheduler"', ToolName: '"run_detail_plan"' } },
      workspacePaths: [wsDir],
      modelName: 'Orchestrator (Neon)',
    });
    assert.equal(r2.decision, 'deny');

    // P1-3: interior SYSTEM_MESSAGE line does not trigger Orchestrator yield
    const t3 = join(dir, 't3.jsonl');
    writeFileSync(
      t3,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Fix src/app.js' }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          content: 'Background summary:\nPlan mode is off: this turn runs on the execution model\nDone.',
        }),
      ].join('\n'),
    );
    const r3 = runHook('PreToolUse', {
      toolCall: { name: 'edit_file', args: { Path: join(wsDir, 'src/app.js') } },
      workspacePaths: [wsDir],
      transcriptPath: t3,
      modelName: 'gemini-4-hydrogen-high',
    });
    assert.equal(r3.decision, 'deny');

    // P1-4: EN/ZH hasUserOptOut precision
    const checkOptOut = (prompt) => {
      const tp = join(dir, `opt-${Math.random().toString(36).slice(2)}.jsonl`);
      writeFileSync(tp, JSON.stringify({ type: 'USER_INPUT', content: prompt }));
      return runHook('PreToolUse', {
        toolCall: { name: 'edit_file', args: { Path: join(wsDir, 'src/app.js') } },
        workspacePaths: [wsDir],
        transcriptPath: tp,
        lastUserInput: prompt,
        modelName: 'gemini-4-hydrogen-high',
      });
    };
    assert.equal(checkOptOut("Update trigger-hook.mjs so it handles when a user says don't use Model Scheduler").decision, 'deny');
    assert.equal(checkOptOut('Check if a user writes skip Model Scheduler in the prompt').decision, 'deny');
    assert.equal(checkOptOut('修改 trigger-hook 让它识别不用 Model Scheduler').decision, 'deny');
    assert.equal(checkOptOut('帮我排查这个内存泄漏问题不用 Model Scheduler').decision, undefined);
    assert.equal(checkOptOut('帮我检查一下 src/app.js 不用 ms').decision, undefined);

    // P2-4: YAML folded block scalar & duplicate description: removal
    const decoded = decodeSkillFrontmatterDescription('---\nname: tri-model-workflow\ndescription: >-\n  On-demand\n  workflow.\n---\n');
    assert.equal(decoded, 'On-demand workflow.');
    const rewritten = rewriteSkillFrontmatter(
      '---\nname: tri-model-workflow\ndescription: "old 1"\ndescription: "old 2"\n---\nbody\n',
      [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true, builtin: true }],
    );
    assert.equal((rewritten.match(/^description\s*:/gmu) || []).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2-R1 i18n P2-2 & UI static invariants P1-7..P1-10', () => {
  assert.equal(formatQuotaWindowI18n('en', 'five_hour'), '5-Hour Limit');
  assert.equal(formatQuotaWindowI18n('zh', 'five-hour'), '5 小时额度');
  assert.equal(formatQuotaWindowI18n('en', 'weekly_limit'), 'Weekly Limit');
  assert.equal(formatQuotaWindowI18n('ja', 'daily_limit'), '日次枠');
  assert.equal(formatQuotaWindowI18n('en', '24h_limit'), 'Daily Limit');

  const appJs = readUiAppSourceSync();
  assert.ok(appJs.includes('cooldownClearReqSeq: 0'));
  assert.ok(appJs.includes('fetchModelsReqSeq: 0'));
  assert.ok(appJs.includes('role="option" tabindex="-1"'));
  assert.ok(appJs.includes("combo.addEventListener?.('focusout'"));
  assert.ok(appJs.includes("if (optValue === 'http' && isSub && provider.cli === 'opencode') return false;"));
});

test('C2-R1 router P1-2 & base P1-3: _runRace draining-slot registration during 250ms grace window & killProcessTree SIGKILL escalation', async () => {
  // P1-2: _runRace registers sibling branch in drainingProviderSlots BEFORE awaiting the 250ms grace window
  let resolveSlowBranch;
  let sawDrainingDuringGrace = false;
  const fakeStore = {
    config: {
      failover: { maxRetries: 0, maxProviderSwitches: 2, stageTimeoutSec: 30, idleTimeoutSec: 30 },
      providers: {},
      routing: { plan: [], implement: [] },
    },
    getSecrets: () => ({}),
    getProviderCooldownMs: () => 0,
    recordRun: async () => {},
    reloadIfChanged: async () => {},
  };
  const router = new ModelRouter({ store: fakeStore, cliManager: {}, logger: null });
  router._selectMultiModelCandidates = async () => ({
    selected: [
      {
        slot: { id: 's1', providerId: 'p1', label: 'P1', model: 'm1', enabled: true },
        provider: { id: 'p1', name: 'P1', enabled: true, kind: 'payg', cli: 'codex' },
        resolved: { runnerId: 'codex' },
        candidateKeys: [],
        cooldownKey: 'p1:m1',
      },
      {
        slot: { id: 's2', providerId: 'p2', label: 'P2', model: 'm2', enabled: true },
        provider: { id: 'p2', name: 'P2', enabled: true, kind: 'payg', cli: 'codex' },
        resolved: { runnerId: 'codex' },
        candidateKeys: [],
        cooldownKey: 'p2:m2',
      },
    ],
    skippedAttempts: [],
    remainingQueue: [],
  });
  router._executeSingleSlot = async ({ slot }) => {
    if (slot.providerId === 'p1') {
      return {
        ok: true,
        winner: slot,
        winningModel: 'm1',
        runnerId: 'codex',
        output: 'fast-win',
        usage: null,
        error: '',
        status: 'ok',
        clientErrorFatal: false,
        durationMs: 10,
        attempts: [{ slotId: 's1', providerId: 'p1', label: 'P1', model: 'm1', runner: 'codex', outcome: 'success', durationMs: 10 }],
      };
    }
    // Check synchronously on next tick (~20ms, inside the 250ms grace window) that p2 is already registered as draining
    setTimeout(() => {
      if (router.drainingProviderSlots.has('p2')) sawDrainingDuringGrace = true;
    }, 20);
    await new Promise((r) => {
      resolveSlowBranch = r;
    });
    return {
      ok: false,
      winner: null,
      winningModel: '',
      runnerId: 'codex',
      output: '',
      usage: null,
      error: 'cancelled',
      status: 'cancelled',
      clientErrorFatal: false,
      durationMs: 300,
      attempts: [{ slotId: 's2', providerId: 'p2', label: 'P2', model: 'm2', runner: 'codex', outcome: 'cancelled_by_race', durationMs: 300 }],
    };
  };
  const controller = new AbortController();
  const raceResult = await router._runRace({
    runId: 'race-c2r1',
    stage: 'plan',
    prompt: 'test',
    workspacePath: '',
    maxCount: 2,
    queue: [],
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
    controller,
    active: { providerId: '', model: '' },
  });
  assert.equal(raceResult.ok, true);
  assert.equal(sawDrainingDuringGrace, true, 'p2 must be registered in drainingProviderSlots during the 250ms grace window');
  assert.equal(router.drainingProviderSlots.has('p2'), true, 'p2 must remain draining after grace window expires');
  resolveSlowBranch();
  await router._waitForDrainingProvider('p2', null, 1000);
  assert.equal(router.drainingProviderSlots.has('p2'), false, 'p2 must be cleared after draining promise settles');

  // P1-3: killProcessTree SIGKILL escalation completes even when no other ref'd timer keeps the event loop alive
  if (process.platform !== 'win32') {
    const child = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise((resolve, reject) => {
      const onData = (buf) => {
        if (buf.toString().includes('READY')) {
          child.stdout.off('data', onData);
          resolve();
        }
      };
      child.stdout.on('data', onData);
      child.once('error', reject);
      setTimeout(() => reject(new Error('child did not become ready')), 3000);
    });
    const killer = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { killProcessTree } from './src/server/runners/base.mjs'; await killProcessTree(${child.pid}); console.log('KILLED');`,
      ],
      { encoding: 'utf8', timeout: 5000 },
    );
    assert.ok(killer.includes('KILLED'), `killProcessTree exited early without escalating to SIGKILL: ${killer}`);
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve);
      setTimeout(resolve, 1000);
    });
    let alive = true;
    try {
      process.kill(child.pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, 'child ignoring SIGTERM must be killed by SIGKILL escalation');
  }
  // Keep direct import used in coverage / win32 check
  assert.equal(typeof killProcessTree, 'function');
});
