/**
 * Custom trigger phrase management and in-memory Skill builder for OpenCode v2.
 * - Default built-in trigger: "Model Scheduler"
 * - Pure in-memory generation for `ctx.skill.transform()` (zero physical SKILL.md writes).
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildStage1PromptBlock } from '#core/stage-prompts.mjs';
import { buildScenarioPresetsIndexBlock } from '#core/scenario-presets.mjs';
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

export function hasCustomTriggers(triggers, triggerMode = 'keywords') {
  if (triggerMode === 'global') return true;
  const list = normalizeTriggers(triggers);
  if (list.length > 1) return true;
  if (!list[0]?.enabled) return true;
  return list[0]?.phrase !== DEFAULT_TRIGGER_PHRASE;
}

function formatSkillDescriptionFromPhrases(phrases) {
  const quoted = phrases.map((p) => JSON.stringify(String(p))).join(', ');
  return `On-demand 4-stage multi-model engineering workflow powered by Model Scheduler. Trigger ONLY when the user's message contains one of these trigger phrases (any language): ${quoted}. Do NOT trigger for simple Q&A or routine single-model tasks without these trigger phrases.`;
}

export function buildSkillDescription(triggers, triggerMode = 'keywords') {
  if (triggerMode === 'global') {
    return '4-stage multi-model engineering workflow powered by Model Scheduler (Global Mode active). Automatically run this workflow for substantive engineering, coding, debugging, refactoring, or codebase analysis tasks without waiting for a trigger keyword. Never bypass Stage 2/3 (model_scheduler_run_detail_plan / model_scheduler_run_code_implement) with direct source edits, including self-edits to Model Scheduler. Read-only analysis/review tasks end after model_scheduler_run_detail_plan without calling model_scheduler_run_code_implement. Skip simple Q&A, chitchat, console/quota requests, pure docs (.md/.mdx/.txt), or explicit user opt-outs.';
  }
  const phrases = getActiveTriggerPhrases(triggers);
  const fitted = [];
  for (const p of phrases) {
    const candidate = [...fitted, p];
    if (
      formatSkillDescriptionFromPhrases(candidate).length <= MAX_SKILL_DESCRIPTION_LENGTH ||
      fitted.length === 0
    ) {
      fitted.push(p);
    } else {
      break;
    }
  }
  return formatSkillDescriptionFromPhrases(fitted);
}

export function buildWorkflowSkillContent(config = {}, { driveUploadScript = '', createRuntimeScript = '' } = {}) {
  const triggerMode = config?.triggerMode === 'global' ? 'global' : 'keywords';
  const phrases = getActiveTriggerPhrases(config?.triggers);
  const resolvedDriveScript =
    driveUploadScript ||
    (() => {
      try {
        return join(dirname(fileURLToPath(import.meta.url)), 'colab-drive-upload.mjs');
      } catch {
        return '';
      }
    })();
  const resolvedCreateScript =
    createRuntimeScript ||
    (() => {
      try {
        return join(dirname(fileURLToPath(import.meta.url)), 'colab-create-runtime.mjs');
      } catch {
        return '';
      }
    })();
  const lines = [
    '# Model Scheduler — Four-Stage Multi-Model Workflow',
    '',
    buildWorkflowSkillBody({
      planTool: 'model_scheduler_run_detail_plan',
      implTool: 'model_scheduler_run_code_implement',
      pollTool: 'model_scheduler_poll_scheduler_run',
      summaryTool: 'model_scheduler_get_routing_summary',
    }),
    '',
    `Trigger mode: \`${triggerMode}\`.`,
    `Active triggers: ${phrases.length > 0 ? phrases.map((p) => `\`${p}\``).join(', ') : '(none)'}.`,
  ];
  const scenarioBlock = buildScenarioPresetsIndexBlock(config, {
    scope: triggerMode === 'global' ? 'workflow' : 'keywords',
    summaryToolName: 'model_scheduler_get_routing_summary',
    planToolName: 'model_scheduler_run_detail_plan',
    implToolName: 'model_scheduler_run_code_implement',
  });
  if (scenarioBlock) lines.push('', scenarioBlock);
  const stage1Block = buildStage1PromptBlock(config, {
    scope: triggerMode === 'global' ? 'workflow' : 'keywords',
    planToolName: 'model_scheduler_run_detail_plan',
  });
  if (stage1Block) lines.push('', stage1Block);
  const presetsBlock = buildColabPresetsBlock(config, {
    createScript: resolvedCreateScript,
    uploadScript: resolvedDriveScript,
  });
  if (presetsBlock) lines.push('', presetsBlock);
  return lines.join('\n');
}
