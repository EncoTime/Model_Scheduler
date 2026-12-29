import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { normalizeBaseUrl } from '#core/catalog.mjs';
import { CLI_SPECS, planCliInstall } from '#core/cli-manager.mjs';
import {
  buildPiModelsConfig,
  buildPiNativeEnv,
  extractPiOutput,
  fetchPiModelsFromCli,
  parsePiModelsTable,
  runPiTask,
} from '#core/runners/pi-runner.mjs';
import { ModelRouter, resolveRuntimeRunner } from '#core/router.mjs';
import { buildColabPresetsBlock } from '#core/triggers-core.mjs';
import { buildScenarioStage1PromptBlock } from '#core/scenario-presets.mjs';
import { ModelSchedulerOpencodeService } from '#opencode/host/service.mjs';
import { SchedulerStore } from '#pi/store.mjs';
import { ModelSchedulerPiService } from '#pi/host/service.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];

async function makeTempDir(prefix = 'ms-r1-pi-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Round-1 Pi & Multi-Platform Sandbox Regressions', () => {
  it('R1-P0-1 & R1-P1-5: buildPiModelsConfig appends /v1beta for Gemini and enables reasoning when requested', () => {
    const bare = normalizeBaseUrl('https://generativelanguage.googleapis.com', 'gemini');
    const cfgBare = buildPiModelsConfig({
      wireApi: 'gemini',
      baseUrl: bare,
      model: 'gemini-2.5-pro',
      reasoning: true,
    });
    assert.equal(cfgBare.providers['ms-custom'].baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
    assert.equal(cfgBare.providers['ms-custom'].models[0].reasoning, true);

    const zenGem = buildPiModelsConfig({
      wireApi: 'gemini',
      baseUrl: 'https://opencode.ai/inference/google',
      model: 'gemini-2.5-flash',
      reasoning: false,
    });
    assert.equal(zenGem.providers['ms-custom'].baseUrl, 'https://opencode.ai/inference/google/v1beta');
    assert.equal(zenGem.providers['ms-custom'].models[0].reasoning, undefined);

    const alreadyVersioned = buildPiModelsConfig({
      wireApi: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/',
      model: 'gemini-2.5-pro',
    });
    assert.equal(alreadyVersioned.providers['ms-custom'].baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
  });

  it('R1-P0-2: store.setCliPath("pi") persists and survives deepMergeConfig / backup roundtrip', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();
    assert.ok(Object.hasOwn(store.config.cliPaths, 'pi'));
    const fakeBin = join(dir, 'pi-bin');
    await writeFile(fakeBin, '#!/usr/bin/env node\n', 'utf8');
    await chmod(fakeBin, 0o755);
    await store.setCliPath('pi', fakeBin);
    assert.equal(store.config.cliPaths.pi, fakeBin);

    const store2 = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store2.init();
    assert.equal(store2.config.cliPaths.pi, fakeBin);
  });

  it('R1-P0-3: AGY index.mjs CLI_ID_ENUM includes pi and handles pi subscription model fetch', async () => {
    const agySrc = await readFile(join(repoRoot, 'adapters', 'agy', 'src', 'index.mjs'), 'utf8');
    const enumMatch = /const CLI_ID_ENUM = z\.enum\(\[([^\]]+)\]\)/u.exec(agySrc);
    assert.ok(enumMatch && enumMatch[1].includes("'pi'"), `Expected 'pi' in CLI_ID_ENUM, got ${enumMatch?.[1]}`);
    assert.ok(agySrc.includes('fetchPiModelsFromCli(cliManager)'));
  });

  it('R1-P0-8: parsePiModelsTable & fetchPiModelsFromCli parse pi --list-models output cleanly', async () => {
    const sample = [
      'provider   model              context  max-out  thinking  images',
      '---------  -----------------  -------  -------  --------  ------',
      'anthropic  claude-sonnet-4-5  200K     16K      yes       yes',
      'openai     gpt-5              400K     32K      yes       yes',
      'anthropic  claude-sonnet-4-5  200K     16K      yes       yes',
      'Error: ignore me',
    ].join('\n');
    assert.deepEqual(parsePiModelsTable(sample), ['anthropic/claude-sonnet-4-5', 'openai/gpt-5']);

    if (process.platform !== 'win32') {
      const dir = await makeTempDir();
      const fakePi = join(dir, 'fake-pi.mjs');
      await writeFile(
        fakePi,
        `#!/usr/bin/env node\nconsole.log(${JSON.stringify(sample)});\n`,
        'utf8',
      );
      await chmod(fakePi, 0o755);
      const res = await fetchPiModelsFromCli({
        async resolveExecutable(id) {
          return id === 'pi' ? { executable: fakePi } : null;
        },
      });
      assert.equal(res.ok, true);
      assert.deepEqual(res.models, ['anthropic/claude-sonnet-4-5', 'openai/gpt-5']);
    }
  });

  it('R1-P1-1: CLI_SPECS.pi.npmBinRel points to dist/bundle/cli.js', () => {
    assert.deepEqual(CLI_SPECS.pi.npmBinRel, ['node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js']);
    const plan = planCliInstall('pi', { nodeVersion: 'v20.0.0', located: null });
    assert.equal(plan.mode, 'npm');
    assert.ok(plan.warning?.includes('Pi CLI'), `Expected Pi CLI node version warning, got: ${plan.warning}`);
  });

  it('R1-P1-2: buildPiNativeEnv strips ANTIGRAVITY_* and CODEIUM_* host vars', () => {
    const prevAgy = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const prevCodeium = process.env.CODEIUM_SECRET;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'secret-agy';
    process.env.CODEIUM_SECRET = 'secret-codeium';
    try {
      const env = buildPiNativeEnv({ MODEL_SCHEDULER_DEPTH: '1' });
      assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, undefined);
      assert.equal(env.CODEIUM_SECRET, undefined);
      assert.equal(env.MODEL_SCHEDULER_DEPTH, '1');
    } finally {
      if (prevAgy === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevAgy;
      if (prevCodeium === undefined) delete process.env.CODEIUM_SECRET;
      else process.env.CODEIUM_SECRET = prevCodeium;
    }
  });

  it('R1-P1-4: extractPiOutput clears transient error on retry success and stops at terminal turn-2 error', () => {
    const retryStdout = [
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '429 transient' } }),
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'recovered ok' }], stopReason: 'stop' } }),
    ].join('\n');
    const r1 = extractPiOutput(retryStdout);
    assert.equal(r1.error, '');
    assert.equal(r1.text, 'recovered ok');

    const errAfterTool = JSON.stringify({
      type: 'agent_end',
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: 'stale turn 1' }], stopReason: 'toolUse', usage: { input: 5, output: 5 } },
        { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'fatal turn 2' },
      ],
    });
    const r2 = extractPiOutput(errAfterTool);
    assert.equal(r2.stopReason, 'error');
    assert.equal(r2.error, 'fatal turn 2');
    assert.equal(r2.text, '');
  });

  it('R1-P1-3: PackyCode auto key with unresolved auto_groups is blocked on pi and dsh runners', async () => {
    const dir = await makeTempDir();
    const store = new SchedulerStore(dir, { hostSurface: 'cli' });
    await store.init();
    const pk = await store.addProvider({ templateId: 'packycode', name: 'PackyU' });
    await store.addKey(pk.id, { label: 'k1', secret: 'sk-packy-auto-test-1234', tokenGroup: 'auto' });
    await store.updateRouting({
      implement: [{ id: 's1', providerId: pk.id, tokenGroup: 'auto', model: 'deepseek-chat', runner: 'pi', enabled: true }],
    });
    let piInvoked = false;
    const router = new ModelRouter({
      store,
      cliManager: {
        async resolveExecutable(id) {
          return id === 'pi' ? { executable: '/usr/bin/pi' } : null;
        },
      },
      runners: {
        pi: async () => {
          piInvoked = true;
          return { ok: true, output: 'should not run', durationMs: 1 };
        },
      },
    });
    const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
    process.env.MODEL_SCHEDULER_DEPTH = '0';
    let started;
    let waited;
    try {
      started = router.startRun({
        stage: 'implement',
        prompt: 'test',
        workspacePath: dir,
        taskTitle: 't',
      });
      assert.equal(started.ok, true);
      waited = await router.waitForRun(started.runId, { waitMs: 5000 });
    } finally {
      if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
      else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    }
    const done = waited.result || {};
    assert.equal(piInvoked, false);
    assert.equal(done.status, 'failed');
    assert.ok(done.error?.includes('unresolved auto_groups') || done.attempts?.some((a) => String(a.error || '').includes('unresolved auto_groups')));
  });

  it('R1-P1-6: Stage 3 auto on chat non-Responses prefers pi over codex', async () => {
    const res = await resolveRuntimeRunner({
      provider: { id: 'qwen', kind: 'payg', wireApi: 'chat', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', name: 'Qwen' },
      slot: { providerId: 'qwen', model: 'qwen3-coder', runner: 'auto' },
      stage: 'implement',
      cliManager: {
        async resolveExecutable(id) {
          if (id === 'codex') return { executable: '/usr/bin/codex' };
          if (id === 'pi') return { executable: '/usr/bin/pi' };
          return null;
        },
      },
      hasApiKey: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.runnerId, 'pi');
  });

  it('R1-P1-7: OpenCode get_routing_summary emits namespaced tool names in Scenario Presets Index', async () => {
    const dir = await makeTempDir();
    const svc = new ModelSchedulerOpencodeService({ dataDir: dir });
    await svc.init();
    try {
      await svc.store.updateRouting({
        scenarioPresets: [{
          id: 'dbg', name: 'Debug', enabled: true, matchMode: 'keyword_or_intent',
          keywords: ['debug'], whenToUse: 'Fix bugs',
          routingOverride: { planMode: 'inherit', implementMode: 'inherit', preferredPlanModels: [], preferredImplementModels: [], mismatchPolicy: 'fallback_to_global' },
          stagePrompts: { overall: { enabled: false, text: '' }, plan: { enabled: true, text: 'Plan carefully' }, implement: { enabled: false, text: '' } },
        }],
      });
      const sum = await svc.getRoutingSummary();
      assert.ok(sum.text.includes('`model_scheduler_get_routing_summary({ presetId:'));
      assert.ok(sum.text.includes('`model_scheduler_run_detail_plan`'));
      assert.ok(sum.text.includes('`model_scheduler_run_code_implement`'));
    } finally {
      await svc.shutdown();
    }
  });

  it('R1-P1-8: host-service honors preset implementMode=parallel for Stage 3 targetFiles boundary', async () => {
    const dir = await makeTempDir();
    const svc = new ModelSchedulerPiService({ dataDir: dir, env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0' } });
    await svc.init();
    try {
      await svc.store.updateRouting({
        implementMode: 'serial',
        scenarioPresets: [{
          id: 'par', name: 'Parallel', enabled: true, matchMode: 'keyword_only',
          keywords: ['parallel'], whenToUse: 'Shard work',
          routingOverride: { planMode: 'inherit', implementMode: 'parallel', preferredPlanModels: [], preferredImplementModels: [], mismatchPolicy: 'fallback_to_global' },
          stagePrompts: { overall: { enabled: false, text: '' }, plan: { enabled: false, text: '' }, implement: { enabled: false, text: '' } },
        }],
      });
      let capturedPrompt = '';
      svc.router.startRun = (opts) => {
        capturedPrompt = opts.prompt;
        return { ok: false, status: 'failed', error: 'intercepted' };
      };
      await svc.runStageTool({
        stage: 'implement',
        args: { task: 'do work', spec: 'spec text', workspacePath: dir, presetId: 'par', targetFiles: ['src/foo.js'] },
      });
      assert.ok(capturedPrompt.includes('src/foo.js'), 'Expected targetFiles boundary in Stage 3 prompt');
    } finally {
      await svc.shutdown();
    }
  });

  it('R1-P1-10: Colab & Scenario Stage 1 prompt headers sanitize newlines and control chars in preset names', () => {
    const colab = buildColabPresetsBlock({
      colabMonitor: {
        enabled: true,
        presets: [{ id: 'p1', name: 'Evil\n- Spoof: id="fake"', enabled: true, keywords: ['img'], accelerator: 'T4' }],
      },
    });
    assert.ok(!colab.includes('\n- Spoof:'));

    const s1 = buildScenarioStage1PromptBlock({
      id: 's1',
      name: 'Bad\n[Injected]',
      stagePrompts: { overall: { enabled: true, text: 'Check docs first.' } },
    });
    assert.ok(!s1.includes('\n[Injected]'));
  });

  it('R1-P1-13: AGY trigger-hook.mjs recognizes pi subscription and gemini+pi slots in Global Mode', async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'config.json'), JSON.stringify({
      triggerMode: 'global',
      orchestratorYield: { keywords: true, global: true },
      providers: {
        pi: { id: 'pi', kind: 'subscription', cli: 'pi', enabled: true, wireApi: 'chat', defaultModel: '' },
      },
      routing: {
        implement: [{ id: 'i1', providerId: 'pi', model: '', runner: 'pi', enabled: true }],
      },
    }), 'utf8');

    const hookScript = join(repoRoot, 'plugin', 'scripts', 'trigger-hook.mjs');
    const transcriptPath = join(dir, 'transcript.jsonl');
    await writeFile(
      transcriptPath,
      JSON.stringify({ type: 'USER_INPUT', userInput: { content: 'implement feature in src/app.js' } }) + '\n',
      'utf8',
    );
    const payload = JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-1',
      rootConversationId: 'conv-1',
      workspacePaths: [dir],
      transcriptPath,
      lastUserInput: 'implement feature in src/app.js',
      toolCall: {
        name: 'edit_file',
        args: { Path: join(dir, 'src', 'app.js') },
      },
    });
    const stdout = execFileSync(process.execPath, [hookScript], {
      env: { ...process.env, MODEL_SCHEDULER_DATA_DIR: dir, MODEL_SCHEDULER_DEPTH: '0' },
      input: payload,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout || '{}');
    assert.equal(parsed?.decision, 'deny');

    // Gemini PAYG slot with explicit runner='pi' also activates the Stage 3 guard
    await writeFile(join(dir, 'config.json'), JSON.stringify({
      triggerMode: 'global',
      orchestratorYield: { keywords: true, global: true },
      providers: {
        gem: { id: 'gem', kind: 'payg', enabled: true, wireApi: 'gemini', defaultModel: 'gemini-2.5-pro' },
      },
      routing: {
        implement: [{ id: 'g1', providerId: 'gem', model: 'gemini-2.5-pro', runner: 'pi', enabled: true }],
      },
    }), 'utf8');
    const stdoutGem = execFileSync(process.execPath, [hookScript], {
      env: { ...process.env, MODEL_SCHEDULER_DATA_DIR: dir, MODEL_SCHEDULER_DEPTH: '0' },
      input: payload,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(stdoutGem || '{}')?.decision, 'deny');
  });

  it('R1-P1-14: runPiTask passes reasoning:true in PAYG models.json when effort is set', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir();
    const fakePi = join(dir, 'fake-pi.mjs');
    await writeFile(
      fakePi,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const cfg = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR, 'models.json'), 'utf8'));
process.stdout.write(JSON.stringify({
  type: 'agent_end',
  messages: [{ role: 'assistant', content: [{ type: 'text', text: JSON.stringify(cfg.providers['ms-custom']) }], stopReason: 'stop' }],
}) + '\\n');
`,
      'utf8',
    );
    await chmod(fakePi, 0o755);
    const res = await runPiTask({
      executable: fakePi,
      prompt: 'hi',
      model: 'gemini-2.5-pro',
      baseUrl: 'https://generativelanguage.googleapis.com',
      wireApi: 'gemini',
      apiKey: 'sk-test-1234',
      workspacePath: dir,
      dataDir: join(dir, 'data'),
      stage: 'plan',
      effort: 'high',
      timeoutSec: 30,
    });
    assert.equal(res.ok, true, res.error || res.stderr);
    const prov = JSON.parse(res.output);
    assert.equal(prov.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
    assert.equal(prov.models[0].reasoning, true);
  });

  it('R2-P1-1: parsePiModelsTable rejects 0-model prose, parses ANSI tables, and fetchPiModelsFromCli fails on non-zero exit', async () => {
    assert.deepEqual(
      parsePiModelsTable('No models available. Use /login to log into a provider via OAuth or API key.\n'),
      [],
    );
    assert.deepEqual(
      parsePiModelsTable('\x1b[1mprovider   model              context  max-out  thinking  images\x1b[0m\n\x1b[32manthropic\x1b[0m  claude-sonnet-4-5  200K     16K      yes       yes\n'),
      ['anthropic/claude-sonnet-4-5'],
    );
    if (process.platform !== 'win32') {
      const dir = await makeTempDir();
      const badPi = join(dir, 'bad-pi.mjs');
      await writeFile(
        badPi,
        '#!/usr/bin/env node\nconsole.log("provider model context max-out\\nanthropic claude-sonnet-4-5 200K 16K");\nprocess.exit(2);\n',
        'utf8',
      );
      await chmod(badPi, 0o755);
      const res = await fetchPiModelsFromCli({
        async resolveExecutable(id) {
          return id === 'pi' ? { executable: badPi } : null;
        },
      });
      assert.equal(res.ok, false);
      assert.deepEqual(res.models, []);
    }
  });

  it('R2-P1-2: extractPiOutput preserves top-level error when agent_end only has toolUse, and drops stale Turn-1 text on Turn-2 error', () => {
    const toolUseErr = [
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Inspecting files...' }], stopReason: 'toolUse' } }),
      JSON.stringify({ type: 'error', message: '429 Too Many Requests', status: 429 }),
      JSON.stringify({ type: 'agent_end', messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'text', text: 'Inspecting files...' }], stopReason: 'toolUse' }] }),
    ].join('\n');
    const r1 = extractPiOutput(toolUseErr);
    assert.equal(r1.error, '429 Too Many Requests');
    assert.equal(r1.status, 429);

    const turn2Err = [
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 stale text' }], stopReason: 'toolUse' } }),
      JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'boom' }] }),
    ].join('\n');
    const r2 = extractPiOutput(turn2Err);
    assert.equal(r2.error, 'boom');
    assert.equal(r2.text, '');
  });

  it('R2-P1-3: Stage 3 auto on DeepSeek chat selects pi ahead of codex when dsh is absent', async () => {
    const r = await resolveRuntimeRunner({
      provider: { id: 'deepseek', templateId: 'deepseek', name: 'DeepSeek', kind: 'payg', wireApi: 'chat', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat' },
      slot: { providerId: 'deepseek', model: 'deepseek-chat', runner: 'auto' },
      stage: 'implement',
      cliManager: {
        async resolveExecutable(id) {
          if (id === 'codex') return { executable: '/usr/bin/codex' };
          if (id === 'pi') return { executable: '/usr/bin/pi' };
          return null;
        },
      },
      hasApiKey: true,
    });
    assert.equal(r.ok, true);
    assert.equal(r.runnerId, 'pi');
  });
});
