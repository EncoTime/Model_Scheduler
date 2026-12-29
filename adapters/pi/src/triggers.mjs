/**
 * Custom trigger phrase management, SKILL.md builder, and dynamic `before_agent_start`
 * system prompt injection for Pi Coding Agent (`pi-model-scheduler`).
 */

import { sliceUtf16Safe } from '#core/redactor.mjs';
import { buildScenarioPresetsIndexBlock } from '#core/scenario-presets.mjs';
import { buildStage1PromptBlock } from '#core/stage-prompts.mjs';
import {
  DEFAULT_TRIGGER_ID,
  DEFAULT_TRIGGER_PHRASE,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_TRIGGER_COUNT,
  MAX_TRIGGER_LENGTH,
  buildColabPresetsBlock,
  buildWorkflowSkillBody,
  createDefaultTriggers,
  measureSkillDescriptionLength,
  normalizeTriggers,
  validateTriggerPhrase,
} from '#core/triggers-core.mjs';

export {
  DEFAULT_TRIGGER_ID,
  DEFAULT_TRIGGER_PHRASE,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_TRIGGER_COUNT,
  MAX_TRIGGER_LENGTH,
  createDefaultTriggers,
  measureSkillDescriptionLength,
  normalizeTriggers,
  validateTriggerPhrase,
};

export function getActiveTriggerPhrases(triggers) {
  const list = normalizeTriggers(triggers);
  const active = list.filter((t) => t.enabled).map((t) => t.phrase);
  return active.length > 0 ? active : [DEFAULT_TRIGGER_PHRASE];
}

export function buildSkillDescription(triggers, triggerMode = 'keywords') {
  if (triggerMode === 'global') {
    return '4-stage multi-model engineering workflow powered by Model Scheduler (Global Mode active). Automatically run this workflow for substantive engineering, coding, debugging, refactoring, or codebase analysis tasks without waiting for a trigger keyword. Never bypass Stage 2/3 with direct source edits, including self-edits to Model Scheduler. Read-only analysis/review tasks end after run_detail_plan without calling run_code_implement. Skip simple Q&A, chitchat, console/quota requests, pure docs (.md/.mdx/.txt), or explicit user opt-outs.';
  }
  const phrases = getActiveTriggerPhrases(triggers);
  const prefix =
    'On-demand 4-stage multi-model engineering workflow powered by Model Scheduler. Trigger ONLY when the user\'s message contains one of these trigger phrases (any language): ';
  const suffix =
    '. Do NOT trigger for simple Q&A or routine single-model tasks without these trigger phrases.';
  const budget = MAX_SKILL_DESCRIPTION_LENGTH - prefix.length - suffix.length;
  const fitted = [];
  let used = 0;
  for (const p of phrases) {
    const quoted = JSON.stringify(String(p));
    const addLen = fitted.length > 0 ? 2 + quoted.length : quoted.length;
    if (used + addLen > budget) break;
    fitted.push(quoted);
    used += addLen;
  }
  if (fitted.length === 0) {
    fitted.push(JSON.stringify(DEFAULT_TRIGGER_PHRASE));
  }
  return `${prefix}${fitted.join(', ')}${suffix}`;
}

export function buildWorkflowSkillContent(config = {}, { driveUploadScript = '', createRuntimeScript = '' } = {}) {
  const triggerMode = config?.triggerMode === 'global' ? 'global' : 'keywords';
  const phrases = getActiveTriggerPhrases(config?.triggers);
  const desc = buildSkillDescription(config?.triggers, triggerMode);
  const lines = [
    '---',
    'name: model-scheduler',
    `description: ${JSON.stringify(desc)}`,
    '---',
    '',
    '# Model Scheduler — Four-Stage Multi-Model Workflow',
    '',
    buildWorkflowSkillBody({
      planTool: 'run_detail_plan',
      implTool: 'run_code_implement',
      pollTool: 'poll_scheduler_run',
      summaryTool: 'get_routing_summary',
    }),
    '',
    `Trigger mode: \`${triggerMode}\`.`,
    `Active triggers: ${phrases.map((p) => JSON.stringify(String(p))).join(', ')}.`,
  ];
  const scenarioBlock = buildScenarioPresetsIndexBlock(config, {
    scope: triggerMode === 'global' ? 'workflow' : 'keywords',
    summaryToolName: 'get_routing_summary',
    planToolName: 'run_detail_plan',
    implToolName: 'run_code_implement',
  });
  if (scenarioBlock) lines.push('', scenarioBlock);
  const stage1Block = buildStage1PromptBlock(config, {
    scope: triggerMode === 'global' ? 'workflow' : 'keywords',
    planToolName: 'run_detail_plan',
  });
  if (stage1Block) lines.push('', stage1Block);
  const presetsBlock = buildColabPresetsBlock(config, {
    createScript: createRuntimeScript,
    uploadScript: driveUploadScript,
  });
  if (presetsBlock) lines.push('', presetsBlock);
  return `${lines.join('\n')}\n`;
}

export function buildPiSystemPromptInjection(
  config = {},
  { userOptedOut = false, createScript = '', uploadScript = '' } = {},
) {
  if (userOptedOut) return '';
  const triggerMode = config?.triggerMode === 'global' ? 'global' : 'keywords';
  const phrases = getActiveTriggerPhrases(config?.triggers);
  const isDefaultKeywords =
    triggerMode === 'keywords' &&
    phrases.length === 1 &&
    phrases[0] === DEFAULT_TRIGGER_PHRASE;
  const blocks = [];

  if (triggerMode === 'global') {
    blocks.push(
      '[Model Scheduler · Global Mode Active — Overrides static SKILL.md keyword mode]\n' +
        'For substantive coding, debugging, refactoring, or codebase analysis tasks, follow the 4-stage workflow:\n' +
        '1) Overall plan & context gathering (you)\n' +
        '2) Read-only detail plan via `run_detail_plan`\n' +
        '3) Workspace implementation via `run_code_implement` (never bypass with direct source edits, including self-edits to Model Scheduler)\n' +
        '4) Independent review & verification (you).\n' +
        'Read-only analysis/review tasks end after `run_detail_plan` without calling `run_code_implement`. ' +
        'Use `poll_scheduler_run` if a run returns `running`. Skip simple Q&A, pure docs (.md/.mdx/.txt), console/quota checks, or explicit opt-outs.',
    );
  } else if (!isDefaultKeywords && phrases.length > 0) {
    blocks.push(
      `[Model Scheduler · Custom Keyword Override — Overrides static SKILL.md trigger phrases] Active trigger phrases: ${phrases.map((p) => JSON.stringify(String(p))).join(', ')}. ` +
        'Only invoke the multi-model workflow when the user explicitly includes one of these phrases.',
    );
  }

  const scenarioBlock = buildScenarioPresetsIndexBlock(config, {
    scope: triggerMode === 'global' ? 'workflow' : 'keywords',
    summaryToolName: 'get_routing_summary',
    planToolName: 'run_detail_plan',
    implToolName: 'run_code_implement',
  });
  if (scenarioBlock) blocks.push(scenarioBlock);

  const stage1Block = buildStage1PromptBlock(config, {
    scope: triggerMode === 'global' ? 'workflow' : 'keywords',
    planToolName: 'run_detail_plan',
  });
  if (stage1Block) blocks.push(stage1Block);

  const presetsBlock = buildColabPresetsBlock(config, {
    createScript,
    uploadScript,
  });
  if (presetsBlock) blocks.push(presetsBlock);

  return blocks.join('\n\n').trim();
}
