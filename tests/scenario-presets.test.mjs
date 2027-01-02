import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  SCENARIO_PRESETS_EXPORT_FORMAT,
  buildScenarioPresetsIndexBlock,
  buildScenarioStage1PromptBlock,
  calibrateScenarioPreset,
  calibrateScenarioPresetsList,
  evaluateScenarioPresetCompatibility,
  exportScenarioPresetsPayload,
  findScenarioPresetKeywordConflict,
  normalizeScenarioPresets,
  parseScenarioPresetsImportJson,
  resolveStagePromptForRun,
  validateScenarioPresetsList,
} from '#core/scenario-presets.mjs';
import { ModelRouter } from '#core/router.mjs';
import { ModelSchedulerHostService } from '#core/host-service.mjs';
import { parseStagePromptsImportJson } from '#core/shared/stage-prompts-format.mjs';
import { SchedulerStore } from '#agy/store.mjs';
import { buildSessionHookContext } from '#codex/triggers.mjs';
import {
  buildScenarioPresetCalibrateAiTemplate,
  buildScenarioPresetsAiTemplate,
} from '#ui/tabs/routing.js';

const execFileAsync = promisify(execFile);
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeDebugPreset(overrides = {}) {
  return {
    id: 'debug-fix',
    name: 'Debug Fix',
    enabled: true,
    matchMode: 'keyword_or_intent',
    keywords: ['debug', '排查报错'],
    whenToUse: 'Diagnose and fix runtime errors or regressions',
    routingOverride: {
      planMode: 'inherit',
      implementMode: 'serial',
      preferredPlanModels: [],
      preferredImplementModels: [],
      mismatchPolicy: 'fallback_to_global',
    },
    stagePrompts: {
      overall: { enabled: true, text: 'Gather stack trace into contextSummary.' },
      plan: { enabled: true, text: 'List root cause hypotheses and [UNVERIFIED] items.' },
      implement: { enabled: true, text: 'Apply minimal fix and run targeted tests.' },
    },
    compatibility: {
      requiresPlanFileTools: true,
      authoredModels: ['gemini-4-neon-high'],
    },
    ...overrides,
  };
}

test('scenario preset validation, keyword conflicts, and export/import work end-to-end', () => {
  const debug = makeDebugPreset();
  const game = makeDebugPreset({
    id: 'game-dev',
    name: 'Game Dev',
    keywords: ['游戏开发', 'gameplay'],
    whenToUse: 'Build game mechanics and physics loops',
  });

  assert.equal(validateScenarioPresetsList([debug, game]), true);
  assert.equal(findScenarioPresetKeywordConflict([debug, game]), null);

  // Cross-preset substring overlap is rejected
  const overlap = makeDebugPreset({
    id: 'debug-sub',
    name: 'Sub',
    keywords: ['bug'],
  });
  assert.ok(findScenarioPresetKeywordConflict([debug, overlap]));
  assert.throws(() => validateScenarioPresetsList([debug, overlap]));

  // Duplicate IDs rejected
  assert.throws(() => validateScenarioPresetsList([debug, { ...game, id: 'debug-fix' }]));

  // Secret fragment rejected
  assert.throws(() =>
    validateScenarioPresetsList([
      makeDebugPreset({
        stagePrompts: {
          overall: { enabled: true, text: 'sk-1234567890abcdefghijklmnop123456' },
          plan: { enabled: false, text: '' },
          implement: { enabled: false, text: '' },
        },
      }),
    ]),
  );

  // Export & fenced markdown AI reply import (merge & replace)
  const exported = exportScenarioPresetsPayload([debug]);
  assert.equal(exported.format, SCENARIO_PRESETS_EXPORT_FORMAT);
  assert.equal(exported.presets.length, 1);

  const aiReply = [
    'Here is the reviewed configuration:',
    '```json',
    JSON.stringify({ format: SCENARIO_PRESETS_EXPORT_FORMAT, presets: [game] }, null, 2),
    '```',
  ].join('\n');

  const merged = parseScenarioPresetsImportJson(aiReply, { mode: 'merge', existing: [debug] });
  assert.equal(merged.addedCount, 1);
  assert.equal(merged.updatedCount, 0);
  assert.equal(merged.totalCount, 2);

  const replaced = parseScenarioPresetsImportJson(aiReply, { mode: 'replace', existing: [debug] });
  assert.equal(replaced.totalCount, 1);
  assert.equal(replaced.presets[0].id, 'game-dev');

  // Prototype pollution rejected
  assert.throws(() =>
    parseScenarioPresetsImportJson(
      `{"format":"${SCENARIO_PRESETS_EXPORT_FORMAT}","presets":[{"id":"x","name":"X","keywords":["kwx"],"__proto__":{"polluted":true}}]}`,
    ),
  );
});

test('evaluateScenarioPresetCompatibility detects missing models, mode downgrades, HTTP-only plan, and drift', () => {
  const inheritOk = evaluateScenarioPresetCompatibility(
    makeDebugPreset({
      routingOverride: { planMode: 'inherit', implementMode: 'inherit', preferredPlanModels: [], preferredImplementModels: [] },
      compatibility: { requiresPlanFileTools: false, authoredModels: [] },
    }),
    {
      planMode: 'serial',
      implementMode: 'serial',
      planSlots: [{ providerId: 'agy', effectiveModel: 'gemini-4-neon-high', isHttpOnly: false }],
      implementSlots: [{ providerId: 'agy', effectiveModel: 'gemini-4-neon-high', isHttpOnly: false }],
    },
  );
  assert.equal(inheritOk.status, 'ok');
  assert.deepEqual(inheritOk.reasons, []);

  const warnCase = evaluateScenarioPresetCompatibility(
    makeDebugPreset({
      routingOverride: {
        planMode: 'ensemble',
        implementMode: 'parallel',
        preferredPlanModels: [{ providerId: 'missing', model: 'ghost-model' }],
        preferredImplementModels: [],
      },
      compatibility: { requiresPlanFileTools: true, authoredModels: ['old-model'] },
    }),
    {
      planMode: 'serial',
      implementMode: 'serial',
      planSlots: [{ providerId: 'openai', effectiveModel: 'new-model', isHttpOnly: true }],
      implementSlots: [{ providerId: 'openai', effectiveModel: 'new-model', isHttpOnly: false }],
    },
  );
  assert.equal(warnCase.status, 'warn');
  assert.deepEqual(warnCase.missingPlanModels, ['missing:ghost-model']);
  assert.equal(warnCase.modeDowngrades.length, 2);
  assert.equal(warnCase.httpOnlyPlanWarning, true);
  assert.equal(warnCase.modelDrift, true);
});

test('calibrateScenarioPreset repairs missing models, downgrades, HTTP-only plan warning, and model drift', () => {
  const rc = {
    planMode: 'serial',
    implementMode: 'serial',
    planSlots: [{ providerId: 'openai', effectiveModel: 'new-model', isHttpOnly: true }],
    implementSlots: [{ providerId: 'openai', effectiveModel: 'new-model', isHttpOnly: false }],
  };
  const dirty = makeDebugPreset({
    routingOverride: {
      planMode: 'ensemble',
      implementMode: 'parallel',
      preferredPlanModels: [{ providerId: 'missing', model: 'ghost-model' }],
      preferredImplementModels: [{ providerId: 'gone', model: 'old-impl' }],
    },
    compatibility: { requiresPlanFileTools: true, authoredModels: ['old-model'] },
  });

  const res = calibrateScenarioPreset(dirty, rc);
  assert.equal(res.changed, true);
  assert.equal(res.compatBefore.status, 'warn');
  // requiresPlanFileTools is preserved truthfully (not silently cleared); under serial effectivePlanMode it is info-level.
  assert.equal(res.compatAfter.status, 'info');
  assert.equal(res.compatAfter.httpOnlyPlanWarning, true);
  assert.equal(res.preset.routingOverride.planMode, 'serial');
  assert.equal(res.preset.routingOverride.implementMode, 'serial');
  assert.deepEqual(res.preset.routingOverride.preferredPlanModels, []);
  assert.deepEqual(res.preset.routingOverride.preferredImplementModels, []);
  assert.equal(res.preset.compatibility.requiresPlanFileTools, true);
  assert.deepEqual(res.preset.compatibility.authoredModels, ['new-model']);
  assert.ok(res.changes.includes('preferredPlanModels'));
  assert.ok(res.changes.includes('preferredImplementModels'));
  assert.ok(res.changes.includes('planMode'));
  assert.ok(res.changes.includes('implementMode'));
  assert.ok(!res.changes.includes('requiresPlanFileTools'));
  assert.ok(res.changes.includes('authoredModels'));
  assert.doesNotThrow(() => validateScenarioPresetsList([res.preset]));

  // Re-running calibration is idempotent
  const second = calibrateScenarioPreset(res.preset, rc);
  assert.equal(second.changed, false);
  assert.deepEqual(second.changes, []);
  assert.equal(second.compatAfter.status, 'info');

  // Same model set in different casing stays idempotent (changed: false)
  const recased = {
    ...res.preset,
    compatibility: { ...res.preset.compatibility, authoredModels: ['NEW-MODEL'] },
  };
  const third = calibrateScenarioPreset(recased, rc);
  assert.equal(third.changed, false);
  assert.deepEqual(third.changes, []);
});

test('calibrateScenarioPreset remaps moved/unique-provider models and drops ambiguous ones', () => {
  const rc = {
    planMode: 'ensemble',
    implementMode: 'serial',
    planSlots: [
      { providerId: 'packy', effectiveModel: 'gpt-5', tokenGroup: 'codex', isHttpOnly: false },
      { providerId: 'deepseek', effectiveModel: 'deepseek-reasoner', isHttpOnly: false },
      { providerId: 'multi', effectiveModel: 'm-a', isHttpOnly: false },
      { providerId: 'multi', effectiveModel: 'm-b', isHttpOnly: false },
    ],
    implementSlots: [{ providerId: 'packy', effectiveModel: 'gpt-5', tokenGroup: 'codex', isHttpOnly: false }],
  };
  const preset = makeDebugPreset({
    routingOverride: {
      planMode: 'ensemble',
      implementMode: 'inherit',
      preferredPlanModels: [
        // Exact model moved from old-prov -> packy [codex]
        { providerId: 'old-prov', model: 'gpt-5' },
        // Same provider has unique active slot with upgraded model name
        { providerId: 'deepseek', model: 'deepseek-r1-old' },
        // Provider has multiple slots and model doesn't match any -> dropped rather than guessing
        { providerId: 'multi', model: 'm-retired' },
      ],
      preferredImplementModels: [],
    },
    compatibility: { requiresPlanFileTools: false, authoredModels: [] },
  });

  const res = calibrateScenarioPreset(preset, rc);
  assert.equal(res.changed, true);
  assert.deepEqual(res.preset.routingOverride.preferredPlanModels, [
    { providerId: 'packy', model: 'gpt-5', tokenGroup: 'codex' },
    { providerId: 'deepseek', model: 'deepseek-reasoner' },
  ]);
  assert.equal(res.preset.routingOverride.planMode, 'ensemble');
  assert.deepEqual(res.preset.compatibility.authoredModels, []);
  assert.equal(res.compatAfter.status, 'ok');
});

test('calibrateScenarioPreset leaves compatible universal presets untouched and handles >16 active models', () => {
  const smallRc = {
    planMode: 'serial',
    implementMode: 'serial',
    planSlots: [{ providerId: 'agy', effectiveModel: 'gemini-4-neon-high', isHttpOnly: false }],
    implementSlots: [{ providerId: 'agy', effectiveModel: 'gemini-4-neon-high', isHttpOnly: false }],
  };
  const universal = makeDebugPreset({
    routingOverride: { planMode: 'inherit', implementMode: 'inherit', preferredPlanModels: [], preferredImplementModels: [] },
    compatibility: { requiresPlanFileTools: false, authoredModels: [] },
  });
  const noop = calibrateScenarioPreset(universal, smallRc);
  assert.equal(noop.changed, false);
  assert.deepEqual(noop.preset.compatibility.authoredModels, []);
  assert.equal(noop.compatAfter.status, 'ok');

  const manySlots = Array.from({ length: 18 }, (_, i) => ({
    providerId: `p${i}`,
    effectiveModel: `model-${i}`,
    isHttpOnly: false,
  }));
  const drifted = makeDebugPreset({
    routingOverride: { planMode: 'inherit', implementMode: 'inherit', preferredPlanModels: [], preferredImplementModels: [] },
    compatibility: { requiresPlanFileTools: false, authoredModels: ['legacy-model'] },
  });
  const cleared = calibrateScenarioPreset(drifted, { planSlots: manySlots, implementSlots: [] });
  assert.equal(cleared.changed, true);
  assert.deepEqual(cleared.preset.compatibility.authoredModels, []);
  assert.equal(cleared.compatAfter.status, 'ok');
});

test('calibrateScenarioPresetsList batch-calibrates mixed presets and stays idempotent', () => {
  const rc = {
    planMode: 'serial',
    implementMode: 'serial',
    planSlots: [{ providerId: 'openai', effectiveModel: 'new-model', isHttpOnly: true }],
    implementSlots: [{ providerId: 'openai', effectiveModel: 'new-model', isHttpOnly: false }],
  };
  const okPreset = makeDebugPreset({
    id: 'ok-one',
    name: 'Already OK',
    keywords: ['ok-kw'],
    routingOverride: { planMode: 'inherit', implementMode: 'inherit', preferredPlanModels: [], preferredImplementModels: [] },
    compatibility: { requiresPlanFileTools: false, authoredModels: [] },
  });
  const warnPreset = makeDebugPreset({
    id: 'warn-one',
    name: 'Needs Fix',
    keywords: ['warn-kw'],
    routingOverride: { planMode: 'ensemble', implementMode: 'inherit', preferredPlanModels: [{ providerId: 'gone', model: 'x' }], preferredImplementModels: [] },
    compatibility: { requiresPlanFileTools: true, authoredModels: ['old-model'] },
  });

  const batch = calibrateScenarioPresetsList([okPreset, warnPreset], rc);
  assert.equal(batch.changed, true);
  assert.equal(batch.calibratedCount, 1);
  assert.deepEqual(batch.calibratedIds, ['warn-one']);
  assert.doesNotThrow(() => validateScenarioPresetsList(batch.presets));

  const second = calibrateScenarioPresetsList(batch.presets, rc);
  assert.equal(second.changed, false);
  assert.equal(second.calibratedCount, 0);
  assert.deepEqual(second.calibratedIds, []);
});

test('resolveStagePromptForRun overrides default without stacking and falls back when missing/disabled', () => {
  const cfg = {
    routing: {
      stagePrompts: {
        overall: { enabled: true, text: 'GLOBAL S1' },
        plan: { enabled: true, text: 'GLOBAL S2' },
        implement: { enabled: false, text: '' },
      },
      scenarioPresets: [
        makeDebugPreset({
          stagePrompts: {
            overall: { enabled: true, text: 'PRESET S1' },
            plan: { enabled: false, text: '' },
            implement: { enabled: true, text: 'PRESET S3' },
          },
        }),
        makeDebugPreset({ id: 'off-preset', name: 'Disabled', enabled: false, keywords: ['disabled-kw'] }),
      ],
    },
  };

  assert.equal(resolveStagePromptForRun(cfg, 'overall', 'debug-fix').text, 'PRESET S1');
  // Stage 2 disabled in matched preset must NOT stack global S2
  assert.equal(resolveStagePromptForRun(cfg, 'plan', 'debug-fix').text, '');
  assert.equal(resolveStagePromptForRun(cfg, 'implement', 'debug-fix').text, 'PRESET S3');

  // Unknown or disabled preset falls back cleanly with warning
  const missing = resolveStagePromptForRun(cfg, 'plan', 'off-preset');
  assert.equal(missing.source, 'default_fallback');
  assert.equal(missing.text, 'GLOBAL S2');
  assert.ok(missing.warning);

  // Empty presets -> zero bytes
  assert.equal(buildScenarioPresetsIndexBlock({ routing: { scenarioPresets: [] } }), '');

  // Enabled preset -> hash-tagged XML index with closing tag escaped
  const index = buildScenarioPresetsIndexBlock(cfg, { scope: 'keywords' });
  assert.match(index, /<scenario_presets_index_[a-f0-9]{8}>/u);
  assert.match(index, /Apply ONLY after an active Model Scheduler trigger phrase/u);
  assert.match(index, /"debug-fix"/u);
  assert.doesNotMatch(index, /"off-preset"/u);
  assert.doesNotMatch(index, /PRESET S1/u, 'Layer 1 index must NOT inline full stage prompt bodies');

  const s1Block = buildScenarioStage1PromptBlock(cfg.routing.scenarioPresets[0], { scope: 'workflow' });
  assert.match(s1Block, /<scenario_stage1_[a-f0-9]{8}>/u);
  assert.match(s1Block, /PRESET S1/u);
});

test('Codex SessionStart hook stays within 2850 chars with intact XML closing tags for 12 presets', () => {
  const presets = Array.from({ length: 12 }, (_, i) =>
    makeDebugPreset({
      id: `preset-${i + 1}`,
      name: `Scenario Preset ${i + 1}`,
      keywords: [`trigger-alpha-${i + 1}`, `trigger-beta-${i + 1}`, `trigger-gamma-${i + 1}`, `trigger-delta-${i + 1}`],
      whenToUse: 'A fairly descriptive scenario explanation used for intent routing classification tests.',
    }),
  );
  const ctxText = buildSessionHookContext({
    triggerMode: 'global',
    routing: {
      scenarioPresets: presets,
      stagePrompts: { overall: { enabled: true, text: 'Stage 1 default note.' }, plan: { enabled: false, text: '' }, implement: { enabled: false, text: '' } },
    },
  });
  assert.ok(ctxText.length <= 2850, `Expected <=2850 chars, got ${ctxText.length}`);
  const openMatch = ctxText.match(/<(scenario_presets_index_[a-f0-9]{8})>/u);
  if (openMatch) {
    assert.ok(ctxText.includes(`</${openMatch[1]}>`), 'Opening XML tag must remain balanced with closing tag');
  }
});

test('AGY trigger-hook.mjs emits 0 bytes when empty and compact index when enabled presets exist', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ms-scn-hook-'));
  try {
    const hookScript = join(rootDir, 'plugin', 'scripts', 'trigger-hook.mjs');
    const runHook = async (cfg, payload = { hookEventName: 'SessionStart' }) => {
      await writeFile(join(tmp, 'config.json'), JSON.stringify(cfg), 'utf8');
      const { stdout } = await execFileAsync(process.execPath, [hookScript], {
        env: { ...process.env, PLUGIN_DATA: tmp, MODEL_SCHEDULER_DEPTH: '0' },
        input: JSON.stringify(payload),
      }).catch(async () => {
        return { stdout: '' };
      });
      return stdout;
    };
    const execWithStdin = (cfg, payload = { hookEventName: 'SessionStart' }) =>
      new Promise((resolveRun, rejectRun) => {
        writeFile(join(tmp, 'config.json'), JSON.stringify(cfg), 'utf8')
          .then(() => {
            const child = execFile(
              process.execPath,
              [hookScript],
              { env: { ...process.env, PLUGIN_DATA: tmp, MODEL_SCHEDULER_DEPTH: '0' } },
              (err, stdout) => {
                if (err) rejectRun(err);
                else resolveRun(stdout);
              },
            );
            child.stdin.end(JSON.stringify(payload));
          })
          .catch(rejectRun);
      });

    const emptyOut = await execWithStdin({ triggerMode: 'keywords', triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true }], routing: { scenarioPresets: [] } });
    assert.equal(emptyOut.trim(), '{}');

    const activeOut = await execWithStdin({
      triggerMode: 'keywords',
      triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true }],
      routing: { scenarioPresets: [makeDebugPreset()] },
    });
    const parsed = JSON.parse(activeOut);
    const msg = parsed.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(msg, /\[Model Scheduler · Scenario Presets Index\]/u);
    assert.match(msg, /<scenario_presets_index_[a-f0-9]{8}>/u);
    assert.match(msg, /Apply ONLY after an active Model Scheduler trigger phrase/u);
    assert.doesNotMatch(msg, /Gather stack trace/u);
    void runHook;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('ModelRouter prioritizes preset preferred models without mutating config and downgrades single-slot mode', () => {
  const store = {
    hostSurface: 'app',
    config: {
      providers: {
        p1: { id: 'p1', name: 'P1', enabled: true, defaultModel: 'model-a' },
        p2: { id: 'p2', name: 'P2', enabled: true, defaultModel: 'model-b' },
      },
      routing: {
        planMode: 'serial',
        implementMode: 'serial',
        maxParallel: 2,
        planConcurrency: 2,
        implementConcurrency: 2,
        plan: [
          { id: 'slot-1', providerId: 'p1', model: 'model-a', label: 'P1', enabled: true, runner: 'auto' },
          { id: 'slot-2', providerId: 'p2', model: 'model-b', label: 'P2', enabled: true, runner: 'auto' },
        ],
        implement: [
          { id: 'impl-1', providerId: 'p1', model: 'model-a', label: 'P1', enabled: true, runner: 'auto' },
        ],
        scenarioPresets: [
          makeDebugPreset({
            routingOverride: {
              planMode: 'ensemble',
              implementMode: 'parallel',
              preferredPlanModels: [{ providerId: 'p2', model: 'model-b' }, { providerId: 'missing', model: 'model-x' }],
              preferredImplementModels: [],
            },
          }),
        ],
      },
      failover: {},
    },
    getAllSecretValues: () => [],
  };

  const router = new ModelRouter({ store, cliManager: {}, agyQuotaCache: {} });
  const built = router._buildCandidateQueue('plan', '', {
    withMeta: true,
    presetPreferredModels: [{ providerId: 'p2', model: 'model-b' }, { providerId: 'missing', model: 'model-x' }],
  });
  // Soft reorder puts p2 first WITHOUT mutating saved queue order
  assert.equal(built.queue[0].id, 'slot-2');
  assert.equal(built.queue[1].id, 'slot-1');
  assert.deepEqual(built.missingPresetModels, ['missing:model-x']);
  assert.equal(store.config.routing.plan[0].id, 'slot-1');

  // Calling normalizeScenarioPresets round-trips safely
  const roundTrip = normalizeScenarioPresets(store.config.routing.scenarioPresets);
  assert.equal(roundTrip[0].id, 'debug-fix');
});

test('buildScenarioPresetsAiTemplate and buildScenarioPresetCalibrateAiTemplate include live model lookup instructions', () => {
  const rc = {
    planMode: 'ensemble',
    implementMode: 'serial',
    planSlots: [{ providerId: 'agy', providerName: 'Antigravity', effectiveModel: 'gemini-4-neon-high', isHttpOnly: false }],
    implementSlots: [{ providerId: 'deepseek', providerName: 'DeepSeek', effectiveModel: 'deepseek-flash', isHttpOnly: false }],
  };
  const preset = makeDebugPreset();
  const compat = evaluateScenarioPresetCompatibility(preset, rc);

  for (const lang of ['zh', 'en']) {
    const createTpl = buildScenarioPresetsAiTemplate(lang, [preset], rc);
    assert.ok(createTpl.includes(SCENARIO_PRESETS_EXPORT_FORMAT));
    assert.ok(createTpl.includes('gemini-4-neon-high'));
    assert.ok(createTpl.includes('deepseek-flash'));
    assert.ok(createTpl.includes('debug-fix'));

    const calTpl = buildScenarioPresetCalibrateAiTemplate(lang, preset, rc, compat);
    assert.ok(calTpl.includes('debug-fix'));
    assert.ok(calTpl.includes('gemini-4-neon-high'));
  }
});

test('ModelSchedulerHostService exposes Layer 1 index, Layer 2 preset expansion, and forwards presetId in runStageTool', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'ms-scn-host-'));
  try {
    const startCalls = [];
    const debugPreset = makeDebugPreset({
      routingOverride: {
        planMode: 'inherit',
        implementMode: 'serial',
        preferredPlanModels: [{ providerId: 'missing', model: 'ghost' }],
        preferredImplementModels: [],
        mismatchPolicy: 'fallback_to_global',
      },
    });
    const fakeService = Object.create(ModelSchedulerHostService.prototype);
    fakeService.pluginVersion = '3.1.0';
    fakeService.hostProfile = 'dsh';
    fakeService.isNested = false;
    fakeService._planToolName = 'run_detail_plan';
    fakeService._implToolName = 'run_code_implement';
    fakeService._summaryToolName = 'get_routing_summary';
    fakeService._pollToolName = 'poll_scheduler_run';
    fakeService._includeStageHeader = true;
    fakeService._triggersModule = { getActiveTriggerPhrases: () => ['Model Scheduler'] };
    fakeService._shouldIncludeStage1Prompt = () => true;
    fakeService._getRoutingSummaryExtras = () => ({});
    fakeService._checkStageRunAllowed = () => null;
    fakeService.reloadAndSync = async () => {};
    fakeService.store = {
      config: {
        triggerMode: 'global',
        triggers: [],
        providers: {
          p1: { id: 'p1', name: 'P1', kind: 'payg', cli: 'auto', wireApi: 'chat', enabled: true, defaultModel: 'model-a' },
        },
        routing: {
          planMode: 'serial',
          implementMode: 'serial',
          planConcurrency: 2,
          implementConcurrency: 2,
          maxParallel: 2,
          plan: [{ id: 'pl-1', providerId: 'p1', model: 'model-a', label: 'P1', enabled: true, runner: 'auto' }],
          implement: [{ id: 'im-1', providerId: 'p1', model: 'model-a', label: 'P1', enabled: true, runner: 'auto' }],
          stagePrompts: {
            overall: { enabled: true, text: 'GLOBAL S1' },
            plan: { enabled: true, text: 'GLOBAL S2' },
            implement: { enabled: false, text: '' },
          },
          scenarioPresets: [debugPreset],
        },
      },
      getAllCooldowns: () => ({}),
    };
    fakeService.agyQuotaCache = { getCached: () => null };
    fakeService.router = {
      getActiveRunsSummary: () => [],
      startRun: (args) => {
        startCalls.push(args);
        return { ok: true, runId: 'run-test-1', mode: 'serial' };
      },
      waitForRun: async () => ({
        done: true,
        result: {
          ok: true,
          runId: 'run-test-1',
          stage: 'plan',
          mode: 'serial',
          status: 'succeeded',
          winnerLabel: 'P1',
          winnerModel: 'model-a',
          winnerProviderId: 'p1',
          durationMs: 100,
          output: 'Plan OK',
          preset: { id: 'debug-fix', name: 'Debug Fix', fallbackApplied: true, fallbackReasons: ['missing:ghost'] },
        },
      }),
    };

    const layer1 = await fakeService.getRoutingSummary();
    assert.match(layer1.text, /<scenario_presets_index_[a-f0-9]{8}>/u);
    assert.doesNotMatch(layer1.text, /Gather stack trace/u);
    assert.equal(layer1.data.scenarioPresets.enabled, 1);

    const layer2 = await fakeService.getRoutingSummary({ presetId: 'debug-fix' });
    assert.match(layer2.text, /\[Active Scenario Preset: Debug Fix \(debug-fix\)\]/u);
    assert.match(layer2.text, /<scenario_stage1_[a-f0-9]{8}>/u);
    assert.match(layer2.text, /Gather stack trace into contextSummary\./u);
    assert.equal(layer2.data.activeScenarioPreset.compatibility.status, 'warn');
    assert.deepEqual(layer2.data.activeScenarioPreset.compatibility.missingPlanModels, ['missing:ghost']);

    const stageRes = await fakeService.runStageTool({
      stage: 'plan',
      args: { task: 'Find crash', workspacePath: ws, presetId: 'debug-fix' },
    });
    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].presetId, 'debug-fix');
    assert.match(startCalls[0].prompt, /List root cause hypotheses/u);
    assert.doesNotMatch(startCalls[0].prompt, /GLOBAL S2/u);
    assert.match(stageRes.text, /preset=Debug Fix\(fallback\)/u);
    assert.equal(stageRes.meta.preset.id, 'debug-fix');
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('READMEs, GUIDE docs, and standalone TEMPLATES docs contain valid presets, anchors, Codex budget fit, and zero jargon or local paths', async () => {
  const { existsSync } = await import('node:fs');
  const guideFiles = ['docs/GUIDE.zh-CN.md', 'docs/GUIDE.md'];
  const templateFiles = ['docs/TEMPLATES.zh-CN.md', 'docs/TEMPLATES.md'];
  const docFiles = ['README.zh-CN.md', 'README.md', ...guideFiles, ...templateFiles];
  const forbiddenPatterns = [
    /\bPreToolUse\b/u,
    /\bSessionStart\b/u,
    /\brun_detail_plan\b/u,
    /\brun_code_implement\b/u,
    /\bpoll_scheduler_run\b/u,
    /\bget_routing_summary\b/u,
    /\bcall_mcp_tool\b/u,
    /\binheritMcp\b/u,
    /\bMODEL_SCHEDULER_/u,
    /\btargetFiles\b/u,
    /\bcontextSummary\b/u,
    /\bPOSIX 0600\b/u,
    /\bNTFS ACL\b/u,
    /\bstateEpoch\b/u,
    /\/Users\//u,
    /\/Volumes\//u,
    /宿主/u,
    /\bpackycode\b/iu,
    /\bpackyapi\b/iu,
    /\bapi\.fan\b/iu,
  ];

  // GitHub GFM heading slugger (handles ASCII, Unicode/CJK, punctuation removal, and duplicate suffixes)
  const extractHeadingSlugs = (markdown) => {
    const slugs = new Set();
    const counts = new Map();
    const lines = String(markdown).split(/\r?\n/u);
    let inFence = false;
    for (const line of lines) {
      if (/^```/u.test(line.trim())) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const m = /^#{1,6}\s+(.+?)\s*$/u.exec(line);
      if (!m) continue;
      const heading = m[1]
        .replace(/<[^>]+>/gu, '')
        .replace(/`([^`]+)`/gu, '$1')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .trim()
        .replace(/\s/gu, '-');
      if (!heading) continue;
      const n = counts.get(heading) || 0;
      counts.set(heading, n + 1);
      slugs.add(n === 0 ? heading : `${heading}-${n}`);
    }
    return slugs;
  };

  const docContents = new Map();
  const docSlugs = new Map();
  for (const rel of docFiles) {
    const content = await readFile(join(rootDir, rel), 'utf8');
    docContents.set(rel, content);
    docSlugs.set(rel, extractHeadingSlugs(content));
    for (const re of forbiddenPatterns) {
      assert.equal(re.test(content), false, `${rel} must not contain forbidden term matching ${re}`);
    }
  }

  for (const rel of [...guideFiles, ...templateFiles]) {
    const content = docContents.get(rel);
    assert.match(content, /^## /mu, `${rel} must use level-2 headings`);
    assert.match(content, /^### /mu, `${rel} must use level-3 headings`);
    assert.match(content, /^#### /mu, `${rel} must use level-4 headings`);
  }

  // Verify every internal #anchor and relative .md link resolves to an existing file and heading slug
  for (const rel of docFiles) {
    const content = docContents.get(rel);
    const mdLinks = [...content.matchAll(/\]\(([^)]+)\)/gu)].map((m) => m[1].trim());
    const htmlLinks = [...content.matchAll(/href="([^"]+)"/gu)].map((m) => m[1].trim());
    for (const rawTarget of [...mdLinks, ...htmlLinks]) {
      if (!rawTarget || /^(?:https?:|mailto:)/iu.test(rawTarget)) continue;
      const [pathPart, hashPart] = rawTarget.split('#');
      if (!pathPart) {
        if (hashPart) {
          assert.ok(docSlugs.get(rel).has(hashPart), `${rel}: broken internal anchor #${hashPart}`);
        }
        continue;
      }
      if (!/\.md$/iu.test(pathPart)) continue;
      const absTarget = resolve(dirname(join(rootDir, rel)), pathPart);
      assert.ok(existsSync(absTarget), `${rel}: broken relative link ${rawTarget}`);
      if (hashPart) {
        const targetRel = absTarget.slice(rootDir.length + 1).replace(/\\/gu, '/');
        const targetSlugs = docSlugs.has(targetRel)
          ? docSlugs.get(targetRel)
          : extractHeadingSlugs(await readFile(absTarget, 'utf8'));
        assert.ok(targetSlugs.has(hashPart), `${rel}: broken heading anchor ${rawTarget}`);
      }
    }
  }

  for (const rel of templateFiles) {
    const content = docContents.get(rel);
    const blocks = [...content.matchAll(/```json\r?\n([\s\S]*?)```/gu)].map((m) => m[1].trim());
    let starterPack = null;
    const singlePresets = [];
    let colabPresets = null;
    let validatedStage = 0;

    for (const raw of blocks) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        assert.fail(`${rel} contains invalid JSON block: ${err.message}`);
      }
      if (parsed?.format === 'model-scheduler-scenario-presets-v1') {
        const res = parseScenarioPresetsImportJson(raw, { mode: 'replace', existing: [] });
        validateScenarioPresetsList(res.presets);
        for (const p of res.presets) {
          assert.equal(
            p.compatibility.requiresPlanFileTools,
            false,
            `${rel}: preset "${p.id}" must keep requiresPlanFileTools=false for green out-of-the-box HTTP compatibility`,
          );
        }
        if (res.totalCount === 6) {
          assert.equal(starterPack, null, `${rel} must contain exactly one 6-preset starter pack`);
          starterPack = res.presets;
        } else if (res.totalCount === 1) {
          singlePresets.push(raw);
        } else {
          assert.fail(`${rel}: unexpected scenario preset block count ${res.totalCount}`);
        }
      } else if (parsed?.format === 'model-scheduler-stage-prompts-v1') {
        const res = parseStagePromptsImportJson(raw, { mode: 'replace' });
        assert.ok(res.updatedCount >= 1);
        validatedStage++;
      } else if (parsed?.format === 'model-scheduler-colab-presets-v1') {
        const tmp = await mkdtemp(join(tmpdir(), 'ms-tpl-colab-'));
        try {
          const store = new SchedulerStore(tmp);
          await store.init();
          const res = await store.importColabPresets(raw, { mode: 'replace' });
          assert.equal(res.addedCount, 4, `${rel} Colab preset pack should import 4 presets`);
          colabPresets = parsed.presets;
        } finally {
          await rm(tmp, { recursive: true, force: true });
        }
      }
    }

    assert.ok(starterPack && starterPack.length === 6, `${rel} must include the 6-preset Core Starter Pack`);
    assert.equal(singlePresets.length, 10, `${rel} must include all 10 standalone single-preset JSON blocks`);
    assert.equal(validatedStage, 1, `${rel} must include 1 valid stage prompts JSON`);
    assert.ok(colabPresets && colabPresets.length === 4, `${rel} must include 1 valid 4-tier Colab presets JSON`);

    // Verify merging all 10 standalone presets into the 6-preset starter pack yields 10 conflict-free presets
    let merged = [...starterPack];
    for (const rawSingle of singlePresets) {
      const mRes = parseScenarioPresetsImportJson(rawSingle, { mode: 'merge', existing: merged });
      merged = mRes.presets;
    }
    assert.equal(merged.length, 10, `${rel}: merging all 10 standalone presets must yield exactly 10 unique presets`);
    validateScenarioPresetsList(merged);

    // Verify all 6 starter presets fit inside Codex SessionStart budget (2850 chars) with zero truncation
    const hookCtx = buildSessionHookContext({
      triggerMode: 'global',
      triggers: [],
      routing: {
        scenarioPresets: starterPack,
        stagePrompts: {
          overall: { enabled: false, text: '' },
          plan: { enabled: false, text: '' },
          implement: { enabled: false, text: '' },
        },
      },
      colabMonitor: {
        enabled: true,
        presets: colabPresets,
      },
    });
    assert.ok(hookCtx.length <= 2850, `${rel}: Codex SessionStart hook context exceeded 2850 chars (${hookCtx.length})`);
    const idxMatch = /<scenario_presets_index_[a-f0-9]+>\n([\s\S]*?)\n<\/scenario_presets_index_[a-f0-9]+>/u.exec(hookCtx);
    assert.ok(idxMatch, `${rel}: expected scenario presets index XML block in Codex SessionStart hook context`);
    assert.equal(idxMatch[1].includes('\n...'), false, `${rel}: starter pack index must NOT truncate in Codex hook context`);
    for (const p of starterPack) {
      assert.ok(idxMatch[1].includes(`id="${p.id}"`), `${rel}: starter preset "${p.id}" missing from Codex hook index`);
    }
  }
});

test('R1-P1-4: calibrateScenarioPreset preserves authoredModels when active slots use CLI default models', () => {
  const preset = {
    id: 'debug-fix',
    name: 'Debug Fix',
    enabled: true,
    keywords: ['debug'],
    whenToUse: 'Debug issues',
    routingOverride: {
      planMode: 'inherit',
      implementMode: 'inherit',
      preferredPlanModels: [],
      preferredImplementModels: [],
      mismatchPolicy: 'fallback_to_global',
    },
    stagePrompts: {
      overall: { enabled: false, text: '' },
      plan: { enabled: false, text: '' },
      implement: { enabled: false, text: '' },
    },
    compatibility: { requiresPlanFileTools: false, authoredModels: ['gemini-2.5-pro'] },
  };
  const rc = {
    planMode: 'serial',
    implementMode: 'serial',
    planSlots: [{ providerId: 'agy', effectiveModel: '', isHttpOnly: false }],
    implementSlots: [{ providerId: 'codex', effectiveModel: '', isHttpOnly: false }],
  };
  const compatBefore = evaluateScenarioPresetCompatibility(preset, rc);
  assert.equal(compatBefore.status, 'ok');
  assert.equal(compatBefore.modelDrift, false);
  const res = calibrateScenarioPreset(preset, rc);
  assert.equal(res.changed, false);
  assert.deepEqual(res.preset.compatibility.authoredModels, ['gemini-2.5-pro']);
});

test('R1-P1-10 & R1-P1-11: routing.js re-renders after deleting edited preset and saving/toggling stage prompts', async () => {
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');
  assert.match(
    routingSrc,
    /if\s*\(ok\s*&&\s*uiState\.scenarioPresetEditingId\s*===\s*id\)\s*\{\s*uiState\.scenarioPresetEditingId\s*=\s*null;\s*uiState\.scenarioPresetDraft\s*=\s*null;\s*render\(\{\s*preserveView:\s*true\s*\}\);/u,
  );
  assert.match(
    routingSrc,
    /if\s*\(ok\)\s*\{\s*uiState\.stagePromptsDraft\s*=\s*null;\s*render\(\{\s*preserveView:\s*true\s*\}\);\s*if\s*\(nextEnabled\s*&&\s*wasEmpty\)/u,
  );
  assert.match(
    routingSrc,
    /byId\('btn-save-stage-prompts'\)\?\.addEventListener\('click'[\s\S]*?uiState\.stagePromptsDraft\s*=\s*null;\s*render\(\{\s*preserveView:\s*true\s*\}\);/u,
  );
});
