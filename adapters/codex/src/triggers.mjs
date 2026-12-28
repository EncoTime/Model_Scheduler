/**
 * Custom trigger phrase management and SKILL.md builders for OpenAI Codex.
 * - Default built-in trigger: "Model Scheduler"
 * - Syncs `skills/tri-model-workflow/SKILL.md` atomically when plugin root is writable;
 *   skips silently when installed in a read-only cache (SessionStart hook supplies live context).
 */

import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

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
    return '4-stage multi-model engineering workflow powered by Model Scheduler (Global Mode active). Automatically run this workflow for substantive engineering, coding, debugging, refactoring, or codebase analysis tasks without waiting for a trigger keyword. Never bypass Stage 2/3 (run_detail_plan / run_code_implement) with direct source edits. Skip simple Q&A, chitchat, console/quota requests, pure docs (.md/.mdx/.txt), or explicit user opt-outs.';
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
  const desc = buildSkillDescription(config?.triggers, triggerMode);
  const lines = [
    '---',
    'name: tri-model-workflow',
    `description: ${JSON.stringify(desc)}`,
    '---',
    '',
    '# Model Scheduler — Four-Stage Multi-Model Workflow',
    '',
    'Invoke explicitly with `$tri-model-workflow` or via the enabled trigger phrases.',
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
    if (config?.colabMonitor?.driveDirectUpload?.enabled === true && driveUploadScript) {
      lines.push(
        '',
        `Direct Drive upload helper: \`node ${JSON.stringify(driveUploadScript)} --session <name> --remote-path <path>\``,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function buildSessionHookContext(config = {}, { driveUploadScript = '' } = {}) {
  const triggerMode = config?.triggerMode === 'global' ? 'global' : 'keywords';
  const presets = getEnabledColabPresets(config);
  const lines = [];
  if (triggerMode === 'global') {
    lines.push(
      '[Model Scheduler: Global Mode Active]',
      'For substantive coding, refactoring, debugging, or codebase analysis tasks, delegate Stage 2 to `run_detail_plan` and Stage 3 to `run_code_implement` before final verification. Skip simple Q&A, pure prose docs (.md/.mdx/.txt), console requests, or explicit user opt-outs.',
    );
  } else if (hasCustomTriggers(config?.triggers, triggerMode)) {
    const phrases = getActiveTriggerPhrases(config?.triggers);
    lines.push(
      '[Model Scheduler: Active Triggers]',
      `Trigger phrases: ${phrases.map((p) => JSON.stringify(p)).join(', ')}.`,
    );
  }
  if (presets.length > 0) {
    lines.push('[Colab Quick Presets]');
    for (const p of presets.slice(0, 8)) {
      const kws = Array.isArray(p.keywords) ? p.keywords.slice(0, 4).join(', ') : '';
      lines.push(`- ${p.name} (${p.accelerator || 'CPU'}): ${kws || p.id}`);
    }
    if (config?.colabMonitor?.driveDirectUpload?.enabled === true && driveUploadScript) {
      lines.push(`Drive upload: node ${JSON.stringify(driveUploadScript)} --session <name> --remote-path <path>`);
    }
  }
  const text = lines.join('\n').trim();
  return text.length > 1400 ? `${text.slice(0, 1397)}...` : text;
}

async function renameWithWindowsRetry(src, dest, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

const skillSyncChains = new Map();

export async function syncSkillTriggersIfWritable(pluginRoot, config = {}) {
  if (!pluginRoot) return { synced: false, reason: 'no_plugin_root' };
  const skillPath = join(pluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md');
  const prev = skillSyncChains.get(skillPath) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const dirPath = dirname(skillPath);
    const content = buildWorkflowSkillContent(config, {
      driveUploadScript: join(pluginRoot, 'scripts', 'colab-drive-upload.mjs'),
    });
    const tmpPath = `${skillPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      await mkdir(dirPath, { recursive: true });
      await writeFile(tmpPath, content, 'utf8');
      await renameWithWindowsRetry(tmpPath, skillPath);
      return { synced: true, path: skillPath };
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      if (err?.code === 'EACCES' || err?.code === 'EROFS' || err?.code === 'EPERM') {
        return { synced: false, reason: 'readonly' };
      }
      return { synced: false, reason: 'write_failed' };
    }
  });
  const tail = run.catch(() => {});
  skillSyncChains.set(skillPath, tail);
  tail.then(() => {
    if (skillSyncChains.get(skillPath) === tail) skillSyncChains.delete(skillPath);
  });
  return run;
}
