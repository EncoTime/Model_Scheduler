/**
 * Incremental systemPrompt sections for Model Scheduler (DeepSeek Harness adapter).
 * Explicitly sets `interpolate: false` per DSH official specification.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildWorkflowPromptText } from '#dsh/triggers.mjs';

function resolveDriveUploadScriptPath() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return join(here, 'scripts', 'colab-drive-upload.mjs');
  } catch {
    return '';
  }
}

export function buildColabPresetsPromptText(config = {}, { driveUploadScript = resolveDriveUploadScriptPath() } = {}) {
  const monitor = config?.colabMonitor;
  if (monitor?.enabled !== true || !Array.isArray(monitor.presets) || monitor.presets.length === 0) {
    return '';
  }
  const lines = ['[Colab Quick Presets]'];
  for (const preset of monitor.presets) {
    if (!preset || preset.enabled === false) continue;
    const keywords = Array.isArray(preset.keywords)
      ? preset.keywords.map((k) => String(k || '').trim()).filter(Boolean)
      : [];
    if (keywords.length === 0) continue;
    const fallbacks =
      preset.autoFallback === true && Array.isArray(preset.fallbackChain) && preset.fallbackChain.length > 0
        ? preset.fallbackChain.map((t) => `${t.accelerator}${t.highMem ? ' --high-mem' : ''}`).join(' -> ')
        : 'off';
    lines.push(
      `- ${preset.name || preset.id}: keywords=[${keywords.join(', ')}] | hardware=${preset.accelerator || 'CPU'}${preset.highMem ? ' --high-mem' : ''} | fallback=${fallbacks} | output=${preset.outputMode || 'keep_remote'}`,
    );
  }
  if (lines.length <= 1) return '';
  if (monitor.driveDirectUpload?.enabled === true && driveUploadScript) {
    lines.push(
      `Direct Drive upload helper: node ${JSON.stringify(driveUploadScript)} --session <name> --remote-path <path>`,
    );
  }
  return lines.join('\n');
}

export function registerSchedulerPromptSections(ctx, service) {
  ctx.inject(['systemPrompt'], (spCtx) => {
    spCtx.systemPrompt.section({
      name: 'model-scheduler:workflow',
      order: 320,
      interpolate: false,
      text: () => buildWorkflowPromptText(service.store.config),
      replacement: 'The Model Scheduler workflow policy has changed.',
      retirement: 'The Model Scheduler workflow policy no longer applies.',
    });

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
