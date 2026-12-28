/**
 * Antigravity (AGY) diagnostics wrapper delegating to `#core/diagnostics.mjs`
 * while injecting AGY-only `orchestratorYield` metadata into `triggers`.
 */

import {
  buildDiagnosticsReport as buildCoreDiagnosticsReport,
  DIAGNOSTICS_FORMAT,
} from '#core/diagnostics.mjs';
import { resolveOrchestratorYieldForMode } from '#agy/triggers.mjs';

export { DIAGNOSTICS_FORMAT };

export function buildDiagnosticsReport(opts = {}) {
  const cfg = opts?.config;
  return buildCoreDiagnosticsReport({
    ...opts,
    extraTriggerFields: {
      orchestratorYield: {
        keywords: resolveOrchestratorYieldForMode(cfg, 'keywords'),
        global: resolveOrchestratorYieldForMode(cfg, 'global'),
      },
      ...(opts?.extraTriggerFields && typeof opts.extraTriggerFields === 'object'
        ? opts.extraTriggerFields
        : {}),
    },
  });
}
