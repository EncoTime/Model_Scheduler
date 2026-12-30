/**
 * Custom trigger phrase management and SKILL.md builders for OpenAI Codex.
 * - Default built-in trigger: "Model Scheduler"
 * - Syncs `skills/tri-model-workflow/SKILL.md` atomically when plugin root is writable;
 *   skips silently when installed in a read-only cache (SessionStart hook supplies live context).
 */

import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { sliceUtf16Safe } from '#core/redactor.mjs';
import { normalizePathForCompare } from '#core/runners/base.mjs';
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

export function buildWorkflowSkillContent(config = {}, { driveUploadScript = '', createRuntimeScript = '' } = {}) {
  const workflowEnabled = config?.routing?.workflowEnabled !== false;
  if (!workflowEnabled) {
    const pausedDesc = 'Model Scheduler multi-stage workflow is currently paused. Enable "Detail Planning & Implementation" in the console to resume.';
    return [
      '---',
      'name: tri-model-workflow',
      `description: ${JSON.stringify(pausedDesc)}`,
      '---',
      '',
      '# Model Scheduler — Workflow Paused',
      '',
      'The multi-stage planning & implementation workflow is currently disabled in Model Scheduler settings.',
      'Proceed normally without calling `run_detail_plan` or `run_code_implement`.',
      '',
    ].join('\n');
  }
  const triggerMode = config?.triggerMode === 'global' ? 'global' : 'keywords';
  const phrases = getActiveTriggerPhrases(config?.triggers);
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
    buildWorkflowSkillBody({
      planTool: 'run_detail_plan',
      implTool: 'run_code_implement',
      pollTool: 'poll_scheduler_run',
      summaryTool: 'get_routing_summary',
    }),
    '',
    `Trigger mode: \`${triggerMode}\`.`,
    `Active triggers: ${phrases.length > 0 ? phrases.map((p) => `\`${p}\``).join(', ') : '(none)'}.`,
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
  lines.push('');
  return lines.join('\n');
}

function fitXmlTaggedBlockToBudget(block, tagPrefix, budget) {
  if (!block || budget <= 0) return '';
  if (block.length <= budget) return block;
  const openRe = new RegExp(`^[\\s\\S]*?<(${tagPrefix}_[a-f0-9]+)>\\n`, 'u');
  const closeRe = new RegExp(`\\n<\\/(${tagPrefix}_[a-f0-9]+)>([\\s\\S]*)$`, 'u');
  const openMatch = block.match(openRe);
  const closeMatch = block.match(closeRe);
  if (!openMatch || !closeMatch || openMatch[1] !== closeMatch[1]) {
    return '';
  }
  const suffix = `\n...</${closeMatch[1]}>${closeMatch[2] || ''}`;
  const avail = budget - suffix.length;
  if (avail < openMatch[0].length + 1) return '';
  const bodyEnd = closeMatch.index ?? block.length;
  const sliceEnd = Math.min(avail, bodyEnd);
  if (sliceEnd < openMatch[0].length + 1) return '';
  return `${sliceUtf16Safe(block.slice(0, sliceEnd), avail)}${suffix}`;
}

function fitStage1BlockToBudget(stage1Block, budget) {
  return fitXmlTaggedBlockToBudget(stage1Block, 'stage1_req', budget);
}

export function buildSessionHookContext(config = {}, { driveUploadScript = '', createRuntimeScript = '' } = {}) {
  const MAX_LEN = 2850;
  const triggerMode = config?.triggerMode === 'global' ? 'global' : 'keywords';
  const sections = [];
  if (triggerMode === 'global') {
    sections.push(
      [
        '[Model Scheduler: Global Mode Active]',
        'For substantive coding, refactoring, debugging, or codebase analysis tasks, delegate Stage 2 to `run_detail_plan` and Stage 3 to `run_code_implement` before final verification. Never bypass Stage 2/3 with direct source edits (including self-edits). Read-only analysis/review tasks stop after `run_detail_plan` without calling `run_code_implement`. Skip simple Q&A, pure prose docs (.md/.mdx/.txt), console requests, or explicit user opt-outs.',
      ].join('\n'),
    );
  } else if (hasCustomTriggers(config?.triggers, triggerMode)) {
    const phrases = getActiveTriggerPhrases(config?.triggers);
    sections.push(
      [
        '[Model Scheduler: Active Triggers]',
        `Trigger phrases: ${phrases.map((p) => JSON.stringify(p)).join(', ')}.`,
      ].join('\n'),
    );
  }
  const presetsBlock = buildColabPresetsBlock(config, {
    createScript: createRuntimeScript,
    uploadScript: driveUploadScript,
    compact: true,
  });
  const scenarioBlock = buildScenarioPresetsIndexBlock(config, {
    scope: triggerMode === 'global' ? 'workflow' : 'keywords',
    summaryToolName: 'get_routing_summary',
    planToolName: 'run_detail_plan',
    implToolName: 'run_code_implement',
    compact: true,
  });
  const stage1Block = buildStage1PromptBlock(config, {
    scope: triggerMode === 'global' ? 'workflow' : 'keywords',
    planToolName: 'run_detail_plan',
  });

  const head = sections.join('\n').trim();
  const parts = [];
  if (head) parts.push(head);

  if (scenarioBlock) {
    const used = parts.join('\n').length + (parts.length > 0 ? 1 : 0);
    const reserveOther = (presetsBlock ? 700 : 0) + (stage1Block ? 500 : 0);
    const scenarioBudget = Math.max(0, MAX_LEN - used - reserveOther);
    const fittedScenario = fitXmlTaggedBlockToBudget(scenarioBlock, 'scenario_presets_index', scenarioBudget);
    if (fittedScenario) parts.push(fittedScenario);
  }

  if (presetsBlock) {
    const used = parts.join('\n').length + (parts.length > 0 ? 1 : 0);
    const reserveForStage1 = stage1Block ? Math.min(stage1Block.length + 1, 900) : 0;
    const presetBudget = Math.max(0, MAX_LEN - used - reserveForStage1);
    if (presetsBlock.length <= presetBudget) {
      parts.push(presetsBlock);
    } else if (presetBudget > 160) {
      // Keep header + opening tag + closing tag + compliance rules intact when compacting presets.
      // Never raw-slice past </colab_presets_...> or drop safety/billing rules.
      const openMatch = presetsBlock.match(/^[\s\S]*?<(colab_presets_[a-f0-9]+)>\n/u);
      const closeIdx = openMatch ? presetsBlock.lastIndexOf(`\n</${openMatch[1]}>`) : -1;
      const headerEnd = openMatch ? openMatch[0].length : -1;
      const tail = closeIdx !== -1 ? presetsBlock.slice(closeIdx) : '';
      const headAvail = presetBudget - tail.length - 3;
      if (openMatch && closeIdx > headerEnd && headAvail >= headerEnd + 20) {
        parts.push(`${sliceUtf16Safe(presetsBlock.slice(0, closeIdx), headAvail)}...${tail}`);
      }
    }
  }

  if (stage1Block) {
    const used = parts.join('\n').length + (parts.length > 0 ? 1 : 0);
    const fitted = fitStage1BlockToBudget(stage1Block, MAX_LEN - used);
    if (fitted) parts.push(fitted);
  }

  const text = parts.join('\n').trim();
  return text.length > MAX_LEN ? `${sliceUtf16Safe(text, MAX_LEN - 3)}...` : text;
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
  const chainKey = normalizePathForCompare(skillPath);
  const prev = skillSyncChains.get(chainKey) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const dirPath = dirname(skillPath);
    const content = buildWorkflowSkillContent(config, {
      driveUploadScript: join(pluginRoot, 'scripts', 'colab-drive-upload.mjs'),
      createRuntimeScript: join(pluginRoot, 'scripts', 'colab-create-runtime.mjs'),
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
  skillSyncChains.set(chainKey, tail);
  tail.then(() => {
    if (skillSyncChains.get(chainKey) === tail) skillSyncChains.delete(chainKey);
  });
  return run;
}
