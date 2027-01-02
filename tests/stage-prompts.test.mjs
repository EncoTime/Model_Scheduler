import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SchedulerStore } from '#agy/store.mjs';
import { buildDiagnosticsReport } from '#core/diagnostics.mjs';
import {
  MAX_STAGE_PROMPT_CHARS,
  STAGE_PROMPTS_EXPORT_FORMAT,
  STAGE_PROMPT_KEYS,
  buildStage1PromptBlock,
  buildStage2DetailPlanPrompt,
  buildStage3ImplementPrompt,
  createDefaultStagePrompts,
  exportStagePromptsPayload,
  getActiveStagePrompt,
  normalizeStagePrompts,
  parseStagePromptsImportJson,
  sanitizeStagePromptText,
  summarizeStagePrompts,
  validateStagePromptsPatch,
} from '#core/stage-prompts.mjs';
import { buildWorkflowSkillContent as buildDshSkill } from '#dsh/triggers.mjs';
import { registerSchedulerPromptSections } from '#dsh/host/prompt-section.mjs';
import { buildWorkflowSkillContent as buildOpencodeSkill } from '#opencode/triggers.mjs';
import {
  buildSessionHookContext as buildCodexHookContext,
  buildWorkflowSkillContent as buildCodexSkill,
} from '#codex/triggers.mjs';
import { ModelSchedulerOpencodeService } from '#opencode/host/service.mjs';
import { buildStagePromptsAiTemplate } from '#ui/tabs/routing.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOOK_SCRIPT = join(rootDir, 'plugin', 'scripts', 'trigger-hook.mjs');

function runAgyHook(payload, dataDir) {
  const out = execFileSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify(payload),
    env: {
      ...process.env,
      PLUGIN_DATA: dataDir,
      MODEL_SCHEDULER_DEPTH: '0',
      MODEL_SCHEDULER_DISABLE_HOOKS: '0',
      MODEL_SCHEDULER_NO_SKILL_SYNC: '1',
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  return JSON.parse(out.trim() || '{}');
}

test('stage-prompts defaults, sanitization, validation, and secret/length guards', () => {
  const defs = createDefaultStagePrompts();
  assert.deepEqual(Object.keys(defs), [...STAGE_PROMPT_KEYS]);
  for (const key of STAGE_PROMPT_KEYS) {
    assert.deepEqual(defs[key], { enabled: false, text: '' });
  }

  // Control characters stripped and CRLF normalized
  assert.equal(sanitizeStagePromptText('  line1\r\nline2\u0000\u0007  '), 'line1\nline2');
  assert.throws(() => sanitizeStagePromptText('bad\uD800surrogate'), /非法字符/u);

  // Length limit
  assert.doesNotThrow(() => validateStagePromptsPatch({ overall: { enabled: true, text: 'a'.repeat(MAX_STAGE_PROMPT_CHARS) } }));
  assert.throws(
    () => validateStagePromptsPatch({ plan: { enabled: true, text: 'a'.repeat(MAX_STAGE_PROMPT_CHARS + 1) } }),
    /1500/u,
  );

  // Secret fragment blocking
  assert.throws(
    () => validateStagePromptsPatch({ implement: { enabled: true, text: 'use key sk-proj-1234567890abcdefghijklmnop' } }),
    /密钥片段/u,
  );

  // Unknown or prototype keys rejected
  assert.throws(() => validateStagePromptsPatch({ extra: { enabled: true, text: 'hi' } }), /配置参数错误/u);
  assert.throws(() => validateStagePromptsPatch({ ['__proto__']: { enabled: true, text: 'hi' } }), /配置参数错误/u);
  assert.throws(() => validateStagePromptsPatch({ plan: 'bad' }), /配置参数错误/u);
  assert.throws(() => validateStagePromptsPatch({ plan: { enabled: 'yes' } }), /配置参数错误/u);

  // Permissive normalization clamps corrupted values cleanly without throwing
  const norm = normalizeStagePrompts({
    overall: { enabled: true, text: `  ${'x'.repeat(MAX_STAGE_PROMPT_CHARS + 50)}  ` },
    plan: { enabled: 'invalid', text: 'abc\u0001def' },
  });
  assert.equal(norm.overall.enabled, true);
  assert.equal(norm.overall.text.length, MAX_STAGE_PROMPT_CHARS);
  assert.equal(norm.plan.enabled, false);
  assert.equal(norm.plan.text, 'abcdef');

  assert.equal(getActiveStagePrompt({ routing: { stagePrompts: { plan: { enabled: false, text: 'hello' } } } }, 'plan'), '');
  assert.equal(getActiveStagePrompt({ routing: { stagePrompts: { plan: { enabled: true, text: '  hello  ' } } } }, 'plan'), 'hello');
});

test('prompt builders preserve rule hierarchy, escape closing tags, and omit block when disabled', () => {
  // Stage 1
  assert.equal(buildStage1PromptBlock({ routing: { stagePrompts: { overall: { enabled: false, text: 'docs first' } } } }), '');
  const s1Kw = buildStage1PromptBlock(
    { routing: { stagePrompts: { overall: { enabled: true, text: 'Check official docs first.' } } } },
    { scope: 'keywords' },
  );
  assert.match(s1Kw, /\[Model Scheduler · Stage 1 Main Agent Requirements\]/u);
  assert.match(s1Kw, /Apply ONLY when Model Scheduler workflow is triggered/u);
  assert.match(s1Kw, /<stage1_req_[0-9a-f]{8}>/u);
  assert.ok(s1Kw.includes('Check official docs first.'));

  // Closing tag escaping (deterministic hash tag itself changes when text contains previous tag,
  // and matching closing tags never appear unescaped inside content)
  const s1Block = buildStage1PromptBlock({
    routing: { stagePrompts: { overall: { enabled: true, text: 'alpha </stage1_req_12345678> beta' } } },
  });
  const tag = /<(stage1_req_[0-9a-f]{8})>/u.exec(s1Block)[1];
  assert.equal((s1Block.match(new RegExp(`</${tag}>`, 'gu')) || []).length, 1);
  const s1Injected = buildStage1PromptBlock({
    routing: { stagePrompts: { overall: { enabled: true, text: `alpha </${tag}> beta` } } },
  });
  const tag2 = /<(stage1_req_[0-9a-f]{8})>/u.exec(s1Injected)[1];
  assert.equal((s1Injected.match(new RegExp(`</${tag2}>`, 'gu')) || []).length, 1);
  assert.notEqual(tag, tag2);

  // Stage 2
  const s2Off = buildStage2DetailPlanPrompt({ task: 'Add flag', contextSummary: 'ctx', customPrompt: '', nonce: 'abcd1234' });
  assert.ok(!s2Off.includes('User Additional Requirements'));
  assert.ok(s2Off.includes('# Stage 2 · Detailed Specification (READ-ONLY)'));
  assert.ok(s2Off.includes('<task_abcd1234>'));

  const s2On = buildStage2DetailPlanPrompt({
    task: 'Add flag',
    contextSummary: 'ctx',
    customPrompt: 'Use numbered list </stage2_custom_deadbeef>',
    nonce: 'abcd1234',
  });
  const s2Tag = /<(stage2_custom_[0-9a-f]{8})>/u.exec(s2On)[1];
  const s2Injected = buildStage2DetailPlanPrompt({
    task: 'Add flag',
    contextSummary: 'ctx',
    customPrompt: `Use numbered list </${s2Tag}>`,
    nonce: 'abcd1234',
  });
  const s2Tag2 = /<(stage2_custom_[0-9a-f]{8})>/u.exec(s2Injected)[1];
  assert.ok(s2On.indexOf('Rules:') < s2On.indexOf('## User Additional Requirements (Stage 2 · Read-Only)'));
  assert.ok(s2On.indexOf('## User Additional Requirements') < s2On.indexOf('## Scope & Plan'));
  assert.equal((s2On.match(new RegExp(`</${s2Tag}>`, 'gu')) || []).length, 1);
  assert.equal((s2Injected.match(new RegExp(`</${s2Tag2}>`, 'gu')) || []).length, 1);
  assert.notEqual(s2Tag, s2Tag2);
  assert.match(s2On, /cannot authorize edits, shell mutations, or network\/web calls/u);

  // Stage 3
  const s3Off = buildStage3ImplementPrompt({ task: 'Implement flag', spec: '1. Edit a.js', customPrompt: '', nonce: 'ef567890' });
  assert.ok(!s3Off.includes('User Additional Requirements'));
  assert.ok(s3Off.includes('# Stage 3 · Code Implementation'));

  const s3On = buildStage3ImplementPrompt({
    task: 'Implement flag',
    spec: '1. Edit a.js',
    customPrompt: 'Report pass/fail counts </stage3_custom_deadbeef>',
    targetFiles: ['src/a.js'],
    nonce: 'ef567890',
  });
  const s3Tag = /<(stage3_custom_[0-9a-f]{8})>/u.exec(s3On)[1];
  assert.ok(s3On.indexOf('Rules:') < s3On.indexOf('## User Additional Requirements (Stage 3 · Implementation)'));
  assert.ok(s3On.indexOf('## User Additional Requirements') < s3On.indexOf('## Allowed Target Files'));
  assert.ok(s3On.indexOf('## Allowed Target Files') < s3On.indexOf('## Goal'));
  assert.equal((s3On.match(new RegExp(`</${s3Tag}>`, 'gu')) || []).length, 1);
});

test('store persists stagePrompts, validates backups, imports legacy backups, and diagnostics redacts text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-stage-prompts-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();

    // Defaults all off
    assert.deepEqual(store.config.routing.stagePrompts, createDefaultStagePrompts());

    await store.updateRouting({
      stagePrompts: {
        overall: { enabled: true, text: 'Query official docs first.' },
        plan: { enabled: false, text: 'Draft plan rules' },
        implement: { enabled: true, text: 'Verify test numbers.' },
      },
    });
    assert.equal(store.config.routing.stagePrompts.overall.enabled, true);
    assert.equal(store.config.routing.stagePrompts.plan.enabled, false);
    assert.equal(store.config.routing.stagePrompts.implement.text, 'Verify test numbers.');

    // Round-trip backup
    const backup = store.exportSafeConfig('3.0.2');
    assert.equal(backup.config.routing.stagePrompts.overall.text, 'Query official docs first.');

    // Legacy backup without stagePrompts imports cleanly as all off
    const legacyBackup = structuredClone(backup);
    delete legacyBackup.config.routing.stagePrompts;
    await store.importSafeConfig(legacyBackup, { currentPluginVersion: '3.0.2' });
    assert.deepEqual(store.config.routing.stagePrompts, createDefaultStagePrompts());

    // Re-import backup with prompts
    await store.importSafeConfig(backup, { currentPluginVersion: '3.0.2' });
    assert.equal(store.config.routing.stagePrompts.overall.enabled, true);

    // Reject direct routing save with secret fragment
    await assert.rejects(
      () =>
        store.updateRouting({
          stagePrompts: { overall: { enabled: true, text: 'key=sk-proj-1234567890abcdefghijklmnop' } },
        }),
      /密钥片段/u,
    );

    // Reject backup with secret fragment (top-level backup secret scan or field guard)
    const badBackup = structuredClone(backup);
    badBackup.config.routing.stagePrompts.overall.text = 'key=sk-proj-1234567890abcdefghijklmnop';
    await assert.rejects(
      () => store.importSafeConfig(badBackup, { currentPluginVersion: '3.0.2' }),
      /配置参数错误|密钥片段/u,
    );

    // Diagnostics never leaks prompt text
    const diag = buildDiagnosticsReport({ config: store.config });
    assert.deepEqual(diag.stagePrompts, summarizeStagePrompts(store.config));
    assert.equal(diag.stagePrompts.overall.enabled, true);
    assert.equal(diag.stagePrompts.overall.chars, 'Query official docs first.'.length);
    assert.ok(!JSON.stringify(diag).includes('Query official docs first.'));
    assert.ok(!JSON.stringify(diag).includes('Verify test numbers.'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AGY trigger-hook injects Stage 1 requirements only when enabled and respects Orchestrator yield', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-hook-stage1-'));
  try {
    const configPath = join(dir, 'config.json');
    // Default OFF -> empty output
    await writeFile(
      configPath,
      JSON.stringify({
        triggerMode: 'keywords',
        orchestratorYield: { keywords: true, global: true },
        routing: { stagePrompts: createDefaultStagePrompts() },
      }),
    );
    assert.deepEqual(runAgyHook({ hookEventName: 'SessionStart' }, dir), {});

    // Keywords mode ON -> scoped injection
    await writeFile(
      configPath,
      JSON.stringify({
        triggerMode: 'keywords',
        orchestratorYield: { keywords: true, global: true },
        routing: {
          stagePrompts: {
            overall: { enabled: true, text: 'Always check official docs before Stage 2.' },
            plan: { enabled: false, text: '' },
            implement: { enabled: false, text: '' },
          },
        },
      }),
    );
    const kwRes = runAgyHook({ hookEventName: 'SessionStart' }, dir);
    const kwMsg = kwRes?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(kwMsg, /\[Model Scheduler · Stage 1 Main Agent Requirements\]/u);
    assert.match(kwMsg, /Apply ONLY when Model Scheduler workflow is triggered/u);
    assert.ok(kwMsg.includes('Always check official docs before Stage 2.'));

    // Global mode ON -> workflow injection
    await writeFile(
      configPath,
      JSON.stringify({
        triggerMode: 'global',
        orchestratorYield: { keywords: true, global: true },
        routing: {
          stagePrompts: {
            overall: { enabled: true, text: 'Always check official docs before Stage 2.' },
            plan: { enabled: false, text: '' },
            implement: { enabled: false, text: '' },
          },
        },
      }),
    );
    const gRes = runAgyHook({ hookEventName: 'SessionStart' }, dir);
    const gMsg = gRes?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(gMsg, /\[Model Scheduler · Stage 1 Main Agent Requirements\]/u);
    assert.ok(!gMsg.includes('Apply ONLY when Model Scheduler workflow is triggered'));

    // Yield to native Orchestrator suppresses Stage 1 injection
    const yieldRes = runAgyHook(
      { hookEventName: 'SessionStart', modelName: 'Orchestrator (Neon)' },
      dir,
    );
    assert.deepEqual(yieldRes, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DSH, OpenCode, Codex builders and host-service wire Stage 1/2/3 prompts and emit trigger reload', async () => {
  const cfg = {
    triggerMode: 'global',
    triggers: [],
    routing: {
      workflowEnabled: true,
      stagePrompts: {
        overall: { enabled: true, text: 'Read official docs in Stage 1.' },
        plan: { enabled: true, text: 'Use numbered plan items.' },
        implement: { enabled: true, text: 'Print test counts.' },
      },
    },
  };

  // DSH skill & prompt section
  assert.ok(buildDshSkill(cfg).includes('Read official docs in Stage 1.'));
  const sections = [];
  registerSchedulerPromptSections(
    {
      inject: (_deps, fn) => fn({ systemPrompt: { section: (def) => sections.push(def) } }),
    },
    { store: { config: cfg } },
  );
  const s1Sec = sections.find((s) => s.name === 'model-scheduler:stage1-prompt');
  assert.ok(s1Sec, 'Expected model-scheduler:stage1-prompt section');
  assert.equal(s1Sec.interpolate, false);
  assert.ok(s1Sec.text().includes('Read official docs in Stage 1.'));

  const cfgOff = structuredClone(cfg);
  cfgOff.routing.workflowEnabled = false;
  assert.equal(buildDshSkill(cfgOff).includes('Read official docs in Stage 1.'), false);

  // OpenCode & Codex skills + Codex hook ceiling
  assert.ok(buildOpencodeSkill(cfg).includes('Read official docs in Stage 1.'));
  assert.ok(buildCodexSkill(cfg).includes('Read official docs in Stage 1.'));
  const longCfg = structuredClone(cfg);
  longCfg.routing.stagePrompts.overall.text = 'D'.repeat(1500);
  const codexHook = buildCodexHookContext(longCfg);
  assert.ok(codexHook.includes('D'.repeat(1500)), 'Codex hook must not truncate 1500-char Stage 1 prompt');

  // host-service: getRoutingSummary, runStageTool, and trigger-change emission on Stage 1 edit
  const dir = await mkdtemp(join(tmpdir(), 'ms-host-stage-prompts-'));
  const svc = new ModelSchedulerOpencodeService({ dataDir: dir });
  try {
    await svc.init();
    let triggerReloads = 0;
    svc.onTriggersChanged(() => {
      triggerReloads++;
    });

    await svc.dispatchRpc('app_save_routing', {
      routing: {
        stagePrompts: {
          overall: { enabled: true, text: 'Consult official docs.' },
          plan: { enabled: true, text: 'Output numbered bullets.' },
          implement: { enabled: true, text: 'Show measured output.' },
        },
      },
    });
    assert.equal(triggerReloads, 1);

    const summary = await svc.getRoutingSummary();
    assert.ok(summary.text.includes('Consult official docs.'));
    assert.equal(summary.data.stage1Prompt, 'Consult official docs.');
    assert.equal(summary.data.stagePrompts.plan.enabled, true);

    const capturedPrompts = [];
    svc.router.startRun = (opts) => {
      capturedPrompts.push(opts.prompt);
      return { ok: false, status: 'mock_stop', error: 'stopped' };
    };
    const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
    const prevNested = svc.isNested;
    delete process.env.MODEL_SCHEDULER_DEPTH;
    svc.isNested = false;
    try {
      await svc.runStageTool({ stage: 'plan', args: { task: 'Plan X', workspacePath: dir } });
      await svc.runStageTool({ stage: 'implement', args: { task: 'Impl X', spec: '1. Edit', workspacePath: dir } });
    } finally {
      svc.isNested = prevNested;
      if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
      else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    }
    assert.ok(capturedPrompts[0].includes('Output numbered bullets.'));
    assert.ok(capturedPrompts[0].includes('# Stage 2 · Detailed Specification (READ-ONLY)'));
    assert.ok(capturedPrompts[1].includes('Show measured output.'));
    assert.ok(capturedPrompts[1].includes('# Stage 3 · Code Implementation'));
  } finally {
    await svc.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('exportStagePromptsPayload, parseStagePromptsImportJson, and buildStagePromptsAiTemplate work end-to-end', async () => {
  const existing = {
    overall: { enabled: true, text: 'Stage 1 baseline' },
    plan: { enabled: true, text: 'Stage 2 baseline' },
    implement: { enabled: false, text: 'Stage 3 saved draft' },
  };

  // Export payload schema
  const exported = exportStagePromptsPayload(existing);
  assert.equal(exported.format, STAGE_PROMPTS_EXPORT_FORMAT);
  assert.ok(typeof exported.exportedAt === 'string' && exported.exportedAt.length > 0);
  assert.deepEqual(exported.stagePrompts, existing);

  // Merge mode with markdown fenced AI reply (Step 1 review + Step 2 JSON block)
  const aiReply = [
    '### Step 1: Feasibility Review',
    '| Item | Verdict |',
    '| Check docs | Move to Stage 1 |',
    '',
    '### Step 2: Importable JSON',
    '```json',
    JSON.stringify({
      format: STAGE_PROMPTS_EXPORT_FORMAT,
      stagePrompts: {
        overall: { enabled: true, text: 'Query official docs first.' },
        implement: { enabled: true },
      },
    }),
    '```',
  ].join('\n');

  const merged = parseStagePromptsImportJson(aiReply, { mode: 'merge', existing });
  assert.equal(merged.updatedCount, 2);
  assert.deepEqual(merged.updatedStages, ['overall', 'implement']);
  assert.equal(merged.enabledCount, 3);
  assert.deepEqual(merged.stagePrompts, {
    overall: { enabled: true, text: 'Query official docs first.' },
    plan: { enabled: true, text: 'Stage 2 baseline' },
    implement: { enabled: true, text: 'Stage 3 saved draft' },
  });

  // Replace mode resets omitted stages to default OFF/empty
  const replaced = parseStagePromptsImportJson(
    JSON.stringify({
      format: STAGE_PROMPTS_EXPORT_FORMAT,
      stagePrompts: {
        implement: { enabled: true, text: 'Run targeted checks.' },
      },
    }),
    { mode: 'replace', existing },
  );
  assert.equal(replaced.enabledCount, 1);
  assert.deepEqual(replaced.stagePrompts, {
    overall: { enabled: false, text: '' },
    plan: { enabled: false, text: '' },
    implement: { enabled: true, text: 'Run targeted checks.' },
  });

  // Validation rejections
  assert.throws(() => parseStagePromptsImportJson(''), /配置参数错误/u);
  assert.throws(() => parseStagePromptsImportJson('{"format":"wrong","stagePrompts":{}}'), /配置参数错误/u);
  assert.throws(
    () => parseStagePromptsImportJson(JSON.stringify({ format: STAGE_PROMPTS_EXPORT_FORMAT, stagePrompts: {} })),
    /配置参数错误/u,
  );
  assert.throws(
    () =>
      parseStagePromptsImportJson(
        JSON.stringify({ format: STAGE_PROMPTS_EXPORT_FORMAT, stagePrompts: { extra: { enabled: true, text: 'x' } } }),
      ),
    /配置参数错误/u,
  );
  assert.throws(
    () =>
      parseStagePromptsImportJson(
        `{"format":"${STAGE_PROMPTS_EXPORT_FORMAT}","stagePrompts":{"__proto__":{"enabled":true}}}`,
      ),
    /配置参数错误/u,
  );
  assert.throws(
    () =>
      parseStagePromptsImportJson(
        JSON.stringify({
          format: STAGE_PROMPTS_EXPORT_FORMAT,
          stagePrompts: { plan: { enabled: true, text: 'x'.repeat(MAX_STAGE_PROMPT_CHARS + 1) } },
        }),
      ),
    /1500/u,
  );

  // Secret fragment blocked when persisting imported payload through store
  const dir = await mkdtemp(join(tmpdir(), 'ms-stage-prompts-import-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const secretParsed = parseStagePromptsImportJson(
      JSON.stringify({
        format: STAGE_PROMPTS_EXPORT_FORMAT,
        stagePrompts: { overall: { enabled: true, text: 'key sk-proj-1234567890abcdefghijklmnop' } },
      }),
    );
    await assert.rejects(() => store.updateRouting({ stagePrompts: secretParsed.stagePrompts }), /密钥片段/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // AI templates include real boundaries, current prompts, 4-verdict protocol, and parseable example JSON
  for (const lang of ['zh', 'en']) {
    const tpl = buildStagePromptsAiTemplate(lang, existing);
    assert.ok(tpl.includes('Stage 1 baseline'));
    assert.ok(tpl.includes('Stage 2 baseline'));
    assert.ok(tpl.includes('Stage 3 saved draft'));
    assert.ok(tpl.includes(STAGE_PROMPTS_EXPORT_FORMAT));
    assert.ok(tpl.includes('AGENTS.md'));
    assert.ok(tpl.includes('websearch'));
    assert.ok(tpl.includes('Read,Glob,Grep'));
    assert.ok(tpl.includes('targetFiles'));
    assert.ok(tpl.includes('✅') && tpl.includes('🔀') && tpl.includes('❌') && tpl.includes('⚠️'));
    const exParsed = parseStagePromptsImportJson(tpl, { mode: 'replace' });
    assert.equal(exParsed.updatedCount, 3);
    assert.equal(exParsed.stagePrompts.overall.enabled, true);
    assert.equal(exParsed.stagePrompts.plan.enabled, false);
    assert.equal(exParsed.stagePrompts.implement.enabled, true);

    // Routing-mode & model-aware context snapshot (live lookup, no hardcoded model rules)
    const awareTpl = buildStagePromptsAiTemplate(lang, existing, {
      triggerMode: 'global',
      planMode: 'ensemble',
      planConcurrency: 2,
      implementMode: 'parallel',
      implementConcurrency: 3,
      planSlots: [
        { rank: 1, providerName: 'Antigravity', model: 'gemini-4-neon-high', runner: 'auto', effort: '', isHttpOnly: false },
        { rank: 2, providerName: 'OpenCode Go', model: 'deepseek-v4.1-flash', runner: 'http', effort: 'max', isHttpOnly: true },
      ],
      implementSlots: [
        { rank: 1, providerName: 'DeepSeek', model: 'deepseek-flash', runner: 'auto', effort: 'max' },
      ],
    });
    assert.ok(awareTpl.includes('gemini-4-neon-high'));
    assert.ok(awareTpl.includes('deepseek-v4.1-flash'));
    assert.ok(awareTpl.includes('effort=max'));
    assert.ok(awareTpl.includes('12,000'));
    assert.ok(awareTpl.includes('ensemble'));
    assert.ok(awareTpl.includes('parallel'));
    assert.ok(awareTpl.includes('contextSummary'));
    assert.ok(!awareTpl.includes('sk-proj-'));
    assert.ok(!awareTpl.includes('DeepSeek-R1'));
    assert.ok(!awareTpl.includes('o1/o3'));
    assert.ok(!awareTpl.includes('Gemini thinking'));
    if (lang === 'zh') {
      assert.ok(awareTpl.includes('联网'));
      assert.ok(awareTpl.includes('未联网核实'));
    } else {
      assert.ok(awareTpl.includes('online'));
      assert.ok(awareTpl.includes('UNVERIFIED - offline'));
    }

    // Any arbitrary future model ID surfaces directly in the live-lookup instruction
    const futureTpl = buildStagePromptsAiTemplate(lang, existing, {
      triggerMode: 'keywords',
      planMode: 'serial',
      planConcurrency: 1,
      implementMode: 'serial',
      implementConcurrency: 1,
      planSlots: [
        { rank: 1, providerName: 'FutureLab', model: 'future-model-v9-pro', runner: 'auto', effort: 'high', isHttpOnly: false },
      ],
      implementSlots: [],
    });
    assert.ok(futureTpl.includes('future-model-v9-pro'));
    assert.ok(lang === 'zh' ? futureTpl.includes('未联网核实') : futureTpl.includes('UNVERIFIED - offline'));
  }
});
