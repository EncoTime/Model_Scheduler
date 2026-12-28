/**
 * Custom trigger phrase management and in-memory Skill / systemPrompt builders for DeepSeek Harness.
 * - Default built-in trigger: "Model Scheduler"
 * - Supports multilingual phrases (Chinese, English, Japanese, Korean, Russian, Latin, etc.)
 * - Pure in-memory generation for `ctx.skills.register()` and `ctx.systemPrompt.section()`.
 */

import { randomUUID } from 'node:crypto';
import { containsSecretFragment } from '#core/redactor.mjs';

export const DEFAULT_TRIGGER_ID = 'builtin-default';
export const DEFAULT_TRIGGER_PHRASE = 'Model Scheduler';
export const MAX_TRIGGER_COUNT = 20;
export const MAX_TRIGGER_LENGTH = 60;
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;

export function createDefaultTriggers() {
  return [
    {
      id: DEFAULT_TRIGGER_ID,
      phrase: DEFAULT_TRIGGER_PHRASE,
      enabled: true,
      builtin: true,
    },
  ];
}

export function validateTriggerPhrase(raw) {
  if (typeof raw !== 'string') {
    throw new Error('触发词不能为空');
  }
  const phrase = raw.trim();
  if (!phrase) {
    throw new Error('触发词不能为空');
  }
  if (phrase.length > MAX_TRIGGER_LENGTH) {
    throw new Error(`触发词长度不能超过 ${MAX_TRIGGER_LENGTH} 个字符`);
  }
  if (
    /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(phrase) ||
    (typeof phrase.isWellFormed === 'function' && !phrase.isWellFormed())
  ) {
    throw new Error('触发词不能包含换行或控制字符');
  }
  if (containsSecretFragment(phrase)) {
    throw new Error('触发词不能包含密钥片段');
  }
  return phrase;
}

export function normalizeTriggers(incoming) {
  const seen = new Set();
  const seenIds = new Set([DEFAULT_TRIGGER_ID]);
  const out = [];

  let builtinEntry = null;
  if (Array.isArray(incoming)) {
    for (const item of incoming) {
      if (!item || typeof item !== 'object') continue;
      let phrase;
      try {
        phrase = validateTriggerPhrase(item.phrase);
      } catch {
        continue;
      }
      const key = phrase.toLowerCase();
      if (seen.has(key)) continue;

      const isDefault =
        item.id === DEFAULT_TRIGGER_ID || key === DEFAULT_TRIGGER_PHRASE.toLowerCase();
      if (isDefault) {
        if (builtinEntry) continue;
        seen.add(DEFAULT_TRIGGER_PHRASE.toLowerCase());
        seen.add(key);
        builtinEntry = {
          id: DEFAULT_TRIGGER_ID,
          phrase: DEFAULT_TRIGGER_PHRASE,
          enabled: item.enabled !== false,
          builtin: true,
        };
      } else {
        seen.add(key);
        let id = String(item.id || '').trim();
        if (!id || seenIds.has(id)) {
          id = `trg-${randomUUID().slice(0, 8)}`;
        }
        seenIds.add(id);
        out.push({
          id,
          phrase,
          enabled: item.enabled !== false,
          builtin: false,
        });
      }
    }
  }

  if (!builtinEntry) {
    builtinEntry = createDefaultTriggers()[0];
  }
  return [builtinEntry, ...out].slice(0, MAX_TRIGGER_COUNT);
}

/**
 * Build pure in-memory Skill content for DSH `ctx.skills.register()`.
 */
export function buildWorkflowSkillContent(config = {}) {
  const triggerMode = config?.triggerMode === 'global' ? 'global' : 'keywords';
  const phrases = getActiveTriggerPhrases(config?.triggers);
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
  return lines.join('\n');
}

/**
 * Build concise incremental prompt section text for DSH `ctx.systemPrompt.section()`.
 * Returns `''` when in default keyword mode with no active overrides so KV Cache stays clean.
 */
export function buildWorkflowPromptText(config = {}) {
  if (config?.routing?.workflowEnabled === false) return '';
  const triggerMode = config?.triggerMode === 'global' ? 'global' : 'keywords';
  const phrases = getActiveTriggerPhrases(config?.triggers);
  if (triggerMode === 'global') {
    return [
      '[Model Scheduler: Global Mode Active]',
      'For substantive coding, refactoring, debugging, or multi-file analysis tasks, orchestrate via `run_detail_plan` (Stage 2 read-only) and `run_code_implement` (Stage 3 write) before completing Stage 4 review. Simple Q&A, pure prose docs (`.md`/`.mdx`/`.txt`), or explicit user opt-outs stay on the native model.',
    ].join('\n');
  }
  const hasCustom = phrases.some((p) => p.toLowerCase() !== 'model scheduler');
  if (!hasCustom) return '';
  return [
    '[Model Scheduler: Keyword Triggers]',
    `Enabled triggers: ${phrases.length > 0 ? phrases.map((p) => `"${p}"`).join(', ') : '(none enabled)'}.`,
  ].join('\n');
}

export function hasCustomTriggers(triggers, triggerMode = 'keywords') {
  if (triggerMode === 'global') return true;
  const list = normalizeTriggers(triggers);
  if (list.length > 1) return true;
  if (!list[0]?.enabled) return true;
  return list[0]?.phrase !== DEFAULT_TRIGGER_PHRASE;
}

export function getActiveTriggerPhrases(triggers) {
  const list = normalizeTriggers(triggers);
  const active = list.filter((t) => t.enabled).map((t) => t.phrase);
  return active.length > 0 ? active : [DEFAULT_TRIGGER_PHRASE];
}

function formatSkillDescriptionFromPhrases(phrases) {
  const quoted = phrases.map((p) => JSON.stringify(String(p))).join(', ');
  return `On-demand 4-stage multi-model engineering workflow powered by Model Scheduler. Trigger ONLY when the user's message contains one of these trigger phrases (any language): ${quoted}. Do NOT trigger for simple Q&A or routine single-model tasks without these trigger phrases.`;
}

export function measureSkillDescriptionLength(triggers) {
  return formatSkillDescriptionFromPhrases(getActiveTriggerPhrases(triggers)).length;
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
