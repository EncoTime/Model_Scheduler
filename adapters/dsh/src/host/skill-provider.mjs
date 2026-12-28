/**
 * Dynamic Skill registration using DSH `ctx.skills.register(SkillRegistration)`.
 * Re-registers cleanly whenever trigger mode, phrases, or Plan Mode yield change.
 */

import { buildSkillDescription, buildWorkflowSkillContent } from '#dsh/triggers.mjs';

export const WORKFLOW_SKILL_NAME = 'tri-model-workflow';

export function registerSchedulerSkill(ctx, service) {
  ctx.inject(['skills'], (skillCtx) => {
    let disposeCurrent = null;

    const mount = () => {
      if (disposeCurrent) {
        try {
          disposeCurrent();
        } catch {
          // ignore
        }
        disposeCurrent = null;
      }
      const config = service.store.config;
      if (config?.routing?.workflowEnabled === false) return;
      const mode = config.triggerMode === 'global' ? 'global' : 'keywords';
      const description = buildSkillDescription(config.triggers, mode);
      const content = buildWorkflowSkillContent(config);
      disposeCurrent = skillCtx.skills.register({
        name: WORKFLOW_SKILL_NAME,
        description,
        whenToUse:
          mode === 'global'
            ? 'Use for substantive engineering, coding, refactoring, debugging, and multi-file analysis tasks.'
            : 'Use when the user message contains an enabled Model Scheduler trigger phrase.',
        source: 'bundled',
        content,
        invocation: { modelInvocable: true, userInvocable: true },
      });
    };

    mount();
    const offChanged = service.onTriggersChanged(mount);
    skillCtx.effect(() => () => {
      offChanged();
      if (disposeCurrent) {
        try {
          disposeCurrent();
        } catch {
          // ignore
        }
        disposeCurrent = null;
      }
    }, 'model-scheduler: dynamic workflow skill');
  });
}
