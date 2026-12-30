/**
 * Dynamic in-memory Skill registration using OpenCode v2 `ctx.skill.transform`.
 * Re-applies cleanly whenever trigger mode, phrases, or Colab presets change.
 */

import { buildSkillDescription, buildWorkflowSkillContent } from '#opencode/triggers.mjs';

export const WORKFLOW_SKILL_ID = 'tri-model-workflow';

export async function registerOpencodeSkill(ctx, service) {
  const registration = await ctx.skill.transform((editor) => {
    const config = service.store.config;
    editor.remove(WORKFLOW_SKILL_ID);
    if (config?.routing?.workflowEnabled === false) return;
    const mode = config.triggerMode === 'global' ? 'global' : 'keywords';
    editor.add({
      id: WORKFLOW_SKILL_ID,
      name: WORKFLOW_SKILL_ID,
      description: buildSkillDescription(config.triggers, mode),
      path: `.opencode/skills/${WORKFLOW_SKILL_ID}/SKILL.md`,
      content: buildWorkflowSkillContent(config),
      autoinvoke: mode === 'global',
    });
  });

  const offChanged = service.onTriggersChanged(() => {
    Promise.resolve(ctx.skill.reload?.()).catch(() => {});
  });

  return async () => {
    offChanged();
    await registration?.dispose?.();
  };
}
