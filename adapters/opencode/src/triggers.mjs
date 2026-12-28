/**
 * Custom trigger phrase management and in-memory Skill builder for OpenCode v2.
 * - Default built-in trigger: "Model Scheduler"
 * - Pure in-memory generation for `ctx.skill.transform()` (zero physical SKILL.md writes).
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_TRIGGER_ID,
  DEFAULT_TRIGGER_PHRASE,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_TRIGGER_COUNT,
  MAX_TRIGGER_LENGTH,
  createDefaultTriggers,
  getEnabledColabPresets,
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
    return '4-stage multi-model engineering workflow powered by Model Scheduler (Global Mode active). Automatically run this workflow for substantive engineering, coding, debugging, refactoring, or codebase analysis tasks without waiting for a trigger keyword. Never bypass Stage 2/3 (run_detail_plan / run_code_implement) with direct source edits, including self-edits to Model Scheduler. Read-only analysis/review tasks end after run_detail_plan without calling run_code_implement. Skip simple Q&A, chitchat, console/quota requests, pure docs (.md/.mdx/.txt), artifacts, or explicit user opt-outs.';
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

export function buildWorkflowSkillContent(config = {}, { driveUploadScript = '' } = {}) {
  const triggerMode = config?.triggerMode === 'global' ? 'global' : 'keywords';
  const phrases = getActiveTriggerPhrases(config?.triggers);
  const presets = getEnabledColabPresets(config);
  const resolvedDriveScript =
    driveUploadScript ||
    (() => {
      try {
        return join(dirname(fileURLToPath(import.meta.url)), 'colab-drive-upload.mjs');
      } catch {
        return '';
      }
    })();
  const lines = [
    '# Model Scheduler — Four-Stage Multi-Model Workflow',
    '',
    '1. **Stage 1 (Overall Plan)**: Understand the task, inspect the codebase, define scope and acceptance criteria.',
    '2. **Stage 2 (Detail Plan)**: Call `run_detail_plan` (read-only). Supports `serial`, `parallel`, `race`, and `ensemble` modes.',
    '3. **Stage 3 (Implementation)**: Call `run_code_implement` (workspace-write). Keep `targetFiles` disjoint when running in parallel.',
    '4. **Stage 4 (Independent Review)**: Inspect `git diff`, re-run build/tests independently, and verify all requirements.',
    '',
    'For long tasks returning `status: "running"` with a `runId`, call `poll_scheduler_run` until finished.',
    `Trigger mode: \`${triggerMode}\`.`,
    `Active triggers: ${phrases.length > 0 ? phrases.map((p) => `\`${p}\``).join(', ') : '(none)'}.`,
  ];
  if (presets.length > 0) {
    lines.push('', '## Active Google Colab Quick Presets');
    for (const preset of presets) {
      const kws = Array.isArray(preset.keywords) ? preset.keywords.join(', ') : '';
      lines.push(`- **${preset.name}** (${preset.accelerator || 'CPU'}): ${kws || preset.id}`);
    }
    if (config?.colabMonitor?.driveDirectUpload?.enabled === true && resolvedDriveScript) {
      lines.push(
        '',
        `Direct Drive upload helper: \`node ${JSON.stringify(resolvedDriveScript)} --session <name> --remote-path <path>\``,
      );
    }
  }
  return lines.join('\n');
}
