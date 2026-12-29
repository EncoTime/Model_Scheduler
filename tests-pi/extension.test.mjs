import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { createPiExtension } from '#pi/host/extension.mjs';
import { ModelSchedulerPiService } from '#pi/host/service.mjs';
import { buildPiSystemPromptInjection, buildSkillDescription } from '#pi/triggers.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-pi-ext-'));
  tempDirs.push(dir);
  return dir;
}

function createMockPiHost() {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  return {
    tools,
    commands,
    handlers,
    pi: {
      registerTool(def) {
        tools.set(def.name, def);
      },
      registerCommand(name, def) {
        commands.set(name, def);
      },
      on(event, fn) {
        handlers.set(event, fn);
      },
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Pi extension entry & lifecycle hooks', () => {
  it('registers ONLY the 5 non-admin business tools and /ms + /model-scheduler commands', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerPiService({ dataDir: dir, env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0' } });
    await service.init();
    const host = createMockPiHost();
    const ext = createPiExtension({ service, env: { MODEL_SCHEDULER_DEPTH: '0' } });
    ext(host.pi);

    try {
      const toolNames = [...host.tools.keys()].sort();
      assert.deepEqual(toolNames, [
        'get_routing_summary',
        'open_scheduler_console',
        'poll_scheduler_run',
        'run_code_implement',
        'run_detail_plan',
      ]);
      assert.equal(toolNames.some((n) => n.startsWith('app_')), false);
      assert.ok(host.commands.has('ms'));
      assert.ok(host.commands.has('model-scheduler'));
      assert.ok(host.handlers.has('session_start'));
      assert.ok(host.handlers.has('before_agent_start'));
      assert.ok(host.handlers.has('tool_call'));
      assert.ok(host.handlers.has('tool_result'));
      assert.ok(host.handlers.has('session_shutdown'));

      // Exercise /ms mode global command
      const notices = [];
      const statuses = [];
      const ctx = {
        ui: {
          notify: (msg) => notices.push(msg),
          setStatus: (k, v) => statuses.push([k, v]),
        },
      };
      await host.commands.get('ms').handler('mode global', ctx);
      assert.equal(service.store.config.triggerMode, 'global');
      assert.ok(notices.some((m) => m.includes('global')));
      assert.deepEqual(statuses, [['model-scheduler', 'MS: global']]);

      // Real open_scheduler_console returns valid loopback auth URL (never undefined)
      const consoleRes = await host.tools.get('open_scheduler_console').execute('c-console', {});
      assert.match(consoleRes.details?.consoleUrl || '', /^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}$/u);
      assert.ok(consoleRes.content[0].text.includes(consoleRes.details.consoleUrl));

      // run_code_implement accepts canonical `spec` param
      const origStart = service.router.startRun;
      service.router.startRun = () => ({ ok: false, status: 'failed', error: 'mocked-stop' });
      const implRes = await host.tools.get('run_code_implement').execute(
        'c-impl',
        { task: 't', spec: 's', workspacePath: dir },
        undefined,
        undefined,
        { cwd: dir },
      );
      service.router.startRun = origStart;
      assert.equal(implRes.isError, true);
      assert.ok(implRes.content[0].text.includes('mocked-stop'));

      // poll_scheduler_run calls pollSchedulerRun (never TypeError: svc.pollRun is not a function)
      const pollRes = await host.tools.get('poll_scheduler_run').execute('c-poll', { runId: 'nonexistent' });
      assert.equal(pollRes.isError, true);
    } finally {
      await host.handlers.get('session_shutdown')?.();
    }
  });

  it('injects system prompt & scenario index, enforces global-mode write blocking with exemptions, and unlocks fail-closed', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerPiService({ dataDir: dir });
    await service.init();
    await service.store.updateTriggerMode('global');
    await service.store.updateRouting({
      scenarioPresets: [
        {
          id: 'debug',
          name: 'Debug Preset',
          enabled: true,
          matchMode: 'keyword_or_intent',
          keywords: ['debug', 'bug'],
          whenToUse: 'Focus on root-cause debugging.',
          routingOverride: {
            planMode: 'inherit',
            implementMode: 'inherit',
            preferredPlanModels: [],
            preferredImplementModels: [],
            mismatchPolicy: 'fallback_to_global',
          },
          stagePrompts: {
            overall: { enabled: false, text: '' },
            plan: { enabled: true, text: 'Trace root cause before proposing edits.' },
            implement: { enabled: false, text: '' },
          },
        },
      ],
    });

    const host = createMockPiHost();
    const ext = createPiExtension({ service, env: { MODEL_SCHEDULER_DEPTH: '0' } });
    ext(host.pi);

    try {
      const before = await host.handlers.get('before_agent_start')({
        prompt: 'help fix a bug in parser',
        systemPrompt: 'BASE_PROMPT',
      });
      assert.ok(before?.systemPrompt?.includes('BASE_PROMPT'));
      assert.ok(before?.systemPrompt?.includes('Global Mode Active'));
      assert.ok(before?.systemPrompt?.includes('debug'));

      // Source edit blocked in global mode before Stage 3
      const blocked = await host.handlers.get('tool_call')({
        toolName: 'edit',
        input: { path: 'src/app.js' },
      }, { cwd: dir });
      assert.equal(blocked?.block, true);

      // Prose doc edit allowed
      const allowedDoc = await host.handlers.get('tool_call')({
        toolName: 'write',
        input: { path: 'README.md' },
      }, { cwd: dir });
      assert.equal(allowedDoc, undefined);

      // Relative symlink README.md -> src/app.js inside ctx.cwd must be blocked (never bypassed)
      if (process.platform !== 'win32') {
        await mkdir(join(dir, 'src'), { recursive: true });
        await writeFile(join(dir, 'src', 'app.js'), 'export const x = 1;\n', 'utf8');
        await symlink('src/app.js', join(dir, 'LINK.md'));
        const symlinkBlocked = await host.handlers.get('tool_call')({
          toolName: 'edit',
          input: { path: 'LINK.md' },
        }, { cwd: dir });
        assert.equal(symlinkBlocked?.block, true);
      }

      // Failed run_code_implement must NOT unlock (fail-closed)
      await host.handlers.get('tool_result')({
        toolName: 'run_code_implement',
        isError: true,
        content: [{ type: 'text', text: 'Run failed' }],
      });
      const stillBlocked1 = await host.handlers.get('tool_call')({
        toolName: 'edit',
        input: { path: 'src/app.js' },
      }, { cwd: dir });
      assert.equal(stillBlocked1?.block, true);

      await host.handlers.get('tool_result')({
        toolName: 'run_code_implement',
        isError: false,
        content: [{ type: 'text', text: '[Model Scheduler | stage=implement | status=failed]\nboom' }],
      });
      const stillBlocked2 = await host.handlers.get('tool_call')({
        toolName: 'edit',
        input: { path: 'src/app.js' },
      }, { cwd: dir });
      assert.equal(stillBlocked2?.block, true);

      // poll_scheduler_run for plan stage must NOT unlock implement edits
      await host.handlers.get('tool_result')({
        toolName: 'poll_scheduler_run',
        isError: false,
        content: [{ type: 'text', text: '[Model Scheduler | stage=plan | status=succeeded]\nPlan.' }],
        details: { stage: 'plan', status: 'succeeded', ok: true },
      });
      const stillBlockedPlanPoll = await host.handlers.get('tool_call')({
        toolName: 'edit',
        input: { path: 'src/app.js' },
      }, { cwd: dir });
      assert.equal(stillBlockedPlanPoll?.block, true);

      // poll_scheduler_run with real host-service Stage 2 header & stripped details stays blocked
      await host.handlers.get('tool_result')({
        toolName: 'poll_scheduler_run',
        isError: false,
        content: [{ type: 'text', text: '[Model Scheduler Stage 2 Detail Plan] | status=succeeded runId=r0 mode=serial durationMs=900\n\nPlan.' }],
      });
      const stillBlockedRealPlan = await host.handlers.get('tool_call')({
        toolName: 'edit',
        input: { path: 'src/app.js' },
      }, { cwd: dir });
      assert.equal(stillBlockedRealPlan?.block, true);

      // poll_scheduler_run with real host-service Stage 3 header & stripped details unlocks Stage 4 edits
      await host.handlers.get('tool_result')({
        toolName: 'poll_scheduler_run',
        isError: false,
        content: [{ type: 'text', text: '[Model Scheduler Stage 3 Implementation] | status=succeeded runId=r1 mode=serial durationMs=1200\n\nDone.' }],
      });
      const unlockedByPoll = await host.handlers.get('tool_call')({
        toolName: 'edit',
        input: { path: 'src/app.js' },
      }, { cwd: dir });
      assert.equal(unlockedByPoll, undefined);

      // Reset turn via before_agent_start, then unlock via direct run_code_implement
      await host.handlers.get('before_agent_start')({
        prompt: [{ type: 'text', text: 'fix another bug' }],
        systemPrompt: 'BASE_PROMPT',
      });
      await host.handlers.get('tool_result')({
        toolName: 'run_code_implement',
        isError: false,
        content: [{ type: 'text', text: '[Model Scheduler | stage=implement | status=succeeded]\nDone.' }],
      });
      const unlocked = await host.handlers.get('tool_call')({
        toolName: 'edit',
        input: { path: 'src/app.js' },
      }, { cwd: dir });
      assert.equal(unlocked, undefined);

      // When 0 eligible Stage 3 CLI models exist, Global Mode tool_call must NOT deadlock edits
      await host.handlers.get('before_agent_start')({
        prompt: 'fix bug',
        systemPrompt: 'BASE_PROMPT',
      });
      await service.store.updateRouting({ implement: [] });
      const noDeadlock = await host.handlers.get('tool_call')({
        toolName: 'edit',
        input: { path: 'src/app.js' },
      }, { cwd: dir });
      assert.equal(noDeadlock, undefined);

      // Explicit opt-out (including structured array prompt) skips injection and allows direct source edit
      const optOut = await host.handlers.get('before_agent_start')({
        prompt: [{ type: 'text', text: 'quick tweak, skip ms' }],
        systemPrompt: 'BASE_PROMPT',
      });
      assert.equal(optOut, undefined);
      const optOutWrite = await host.handlers.get('tool_call')({
        toolName: 'edit',
        input: { path: 'src/app.js' },
      }, { cwd: dir });
      assert.equal(optOutWrite, undefined);

      // Default keyword mode with no presets/colab returns empty injection (zero context churn)
      assert.equal(buildPiSystemPromptInjection({ triggerMode: 'keywords' }), '');

      // Colab script paths forwarded when supplied
      const colabInj = buildPiSystemPromptInjection(
        {
          triggerMode: 'global',
          colabMonitor: {
            enabled: true,
            driveDirectUpload: { enabled: true },
            presets: [{ id: 'p1', name: 'Fast', enabled: true, keywords: ['img'], accelerator: 'T4', autoFallback: true, outputMode: 'drive_resumable' }],
          },
        },
        { createScript: '/opt/ms/colab-create-runtime.mjs', uploadScript: '/opt/ms/colab-drive-upload.mjs' },
      );
      assert.ok(colabInj.includes('/opt/ms/colab-create-runtime.mjs'));
      assert.ok(colabInj.includes('/opt/ms/colab-drive-upload.mjs'));

      // buildSkillDescription preserves negative guardrail even with 20 long custom phrases
      const longTriggers = Array.from({ length: 20 }, (_, i) => ({
        id: `t${i}`,
        phrase: `custom-trigger-phrase-number-${i}-${'x'.repeat(40)}`,
        enabled: true,
      }));
      const desc = buildSkillDescription(longTriggers, 'keywords');
      assert.ok(desc.length <= 1024);
      assert.ok(desc.includes('Do NOT trigger for simple Q&A'));
    } finally {
      await host.handlers.get('session_shutdown')?.();
    }
  });

  it('becomes a complete no-op in hooks when MODEL_SCHEDULER_DEPTH >= 1', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerPiService({ dataDir: dir });
    await service.init();
    await service.store.updateTriggerMode('global');

    const host = createMockPiHost();
    const ext = createPiExtension({ service, env: { MODEL_SCHEDULER_DEPTH: '1' } });
    ext(host.pi);

    try {
      const before = await host.handlers.get('before_agent_start')({
        prompt: 'implement feature',
        systemPrompt: 'BASE',
      });
      assert.equal(before, undefined);

      const tc = await host.handlers.get('tool_call')({
        toolName: 'write',
        input: { path: 'src/index.js' },
      });
      assert.equal(tc, undefined);
    } finally {
      await host.handlers.get('session_shutdown')?.();
    }
  });
});
