/**
 * Incremental systemPrompt sections for Model Scheduler (DeepSeek Harness adapter).
 * Explicitly sets `interpolate: false` per DSH official specification.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildStage1PromptBlock } from '#core/stage-prompts.mjs';
import { buildScenarioPresetsIndexBlock } from '#core/scenario-presets.mjs';
import { buildColabPresetsBlock } from '#core/triggers-core.mjs';
import { buildWorkflowPromptText } from '#dsh/triggers.mjs';

function resolveDriveUploadScriptPath() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return join(here, 'scripts', 'colab-drive-upload.mjs');
  } catch {
    return '';
  }
}

function resolveCreateRuntimeScriptPath() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return join(here, 'scripts', 'colab-create-runtime.mjs');
  } catch {
    return '';
  }
}

export function buildColabPresetsPromptText(
  config = {},
  {
    driveUploadScript = resolveDriveUploadScriptPath(),
    createRuntimeScript = resolveCreateRuntimeScriptPath(),
  } = {},
) {
  return buildColabPresetsBlock(config, {
    createScript: createRuntimeScript,
    uploadScript: driveUploadScript,
  });
}

export function registerSchedulerPromptSections(ctx, service) {
  ctx.inject(['systemPrompt'], (spCtx) => {
    const workflowWhen = ({ agent } = {}) =>
      service.store.config?.routing?.workflowEnabled !== false && !service.shouldYieldToAgentTeam?.(agent);

    spCtx.systemPrompt.section(
      {
        name: 'model-scheduler:workflow',
        order: 320,
        interpolate: false,
        text: (secCtx) =>
          secCtx?.agent && service.shouldYieldToAgentTeam?.(secCtx.agent)
            ? ''
            : buildWorkflowPromptText(service.store.config),
        replacement: 'The Model Scheduler workflow policy has changed.',
        retirement: 'The Model Scheduler workflow policy no longer applies.',
      },
      { when: workflowWhen },
    );

    spCtx.systemPrompt.section(
      {
        name: 'model-scheduler:scenario-presets',
        order: 321,
        interpolate: false,
        text: (secCtx) =>
          service.store.config?.routing?.workflowEnabled === false ||
          (secCtx?.agent && service.shouldYieldToAgentTeam?.(secCtx.agent))
            ? ''
            : buildScenarioPresetsIndexBlock(service.store.config, {
                scope: service.store.config?.triggerMode === 'global' ? 'workflow' : 'keywords',
                summaryToolName: 'get_routing_summary',
                planToolName: 'run_detail_plan',
                implToolName: 'run_code_implement',
              }),
        replacement: 'The Model Scheduler scenario presets index has changed.',
        retirement: 'No Model Scheduler scenario presets are currently active.',
      },
      { when: workflowWhen },
    );

    spCtx.systemPrompt.section(
      {
        name: 'model-scheduler:stage1-prompt',
        order: 322,
        interpolate: false,
        text: (secCtx) =>
          service.store.config?.routing?.workflowEnabled === false ||
          (secCtx?.agent && service.shouldYieldToAgentTeam?.(secCtx.agent))
            ? ''
            : buildStage1PromptBlock(service.store.config, {
                scope: service.store.config?.triggerMode === 'global' ? 'workflow' : 'keywords',
                planToolName: 'run_detail_plan',
              }),
        replacement: 'The Model Scheduler Stage 1 main agent requirements have changed.',
        retirement: 'The Model Scheduler Stage 1 main agent requirements no longer apply.',
      },
      { when: workflowWhen },
    );

    spCtx.systemPrompt.section({
      name: 'model-scheduler:colab-presets',
      order: 325,
      interpolate: false,
      text: () => buildColabPresetsPromptText(service.store.config),
      replacement: 'The configured Colab Quick Presets have changed.',
      retirement: 'The Colab Quick Presets are no longer active.',
    });
  });
}
