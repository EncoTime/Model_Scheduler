/**
 * Numbers-and-identifiers-only diagnostic report generator.
 * Never includes source code, user prompts, workspace file paths, key labels, or secrets.
 */

import { safeShortMessage } from './redactor.mjs';

export const DIAGNOSTICS_FORMAT = 'model-scheduler-diagnostics/1';

export function buildDiagnosticsReport({
  pluginVersion = '1.0.0',
  config,
  publicKeys,
  cliStates,
  agyQuota,
  providerQuotas,
  runs,
  secrets = [],
}) {
  const cliSummary = {};
  for (const [id, st] of Object.entries(cliStates || {})) {
    cliSummary[id] = {
      installed: Boolean(st?.installed),
      version: st?.version || null,
      latestVersion: st?.latestVersion || null,
      source: st?.source || null,
      installState: st?.installJob?.state || 'idle',
    };
  }

  const providerSummary = {};
  for (const [id, p] of Object.entries(config?.providers || {})) {
    const keys = publicKeys?.[id] || [];
    providerSummary[id] = {
      kind: p.kind,
      cli: p.cli,
      enabled: Boolean(p.enabled),
      wireApi: p.wireApi,
      defaultModel: p.defaultModel,
      hasCustomBaseUrl: Boolean(p.baseUrl),
      fetchedModelCount: Array.isArray(p.fetchedModels) ? p.fetchedModels.length : 0,
      selectedModelCount: Array.isArray(p.selectedModels) ? p.selectedModels.length : 0,
      keyCount: keys.length,
      healthyKeyCount: keys.filter((k) => k.enabled && k.status !== 'invalid' && k.status !== 'exhausted' && !k.cooldownUntil).length,
    };
  }

  const quotaSummary = agyQuota
    ? {
        ok: Boolean(agyQuota.ok),
        fetchedAt: agyQuota.fetchedAt || null,
        groups: (agyQuota.groups || []).map((g) => ({
          group: g.group,
          minRemainingPercent: g.minRemainingPercent,
          earliestResetAt: g.earliestResetAt,
        })),
      }
    : null;

  const recentRuns = (runs || []).slice(0, 15).map((r) => ({
    id: r.id,
    stage: r.stage,
    status: r.status,
    startedAt: r.startedAt,
    durationMs: r.durationMs,
    winnerProviderId: r.winnerProviderId || null,
    winnerModel: r.winnerModel || null,
    changedFileCount: Array.isArray(r.changedFiles) ? r.changedFiles.length : 0,
    attempts: (r.attempts || []).map((a) => ({
      providerId: a.providerId,
      model: a.model,
      outcome: a.outcome,
      failureKind: a.failureKind || null,
      durationMs: a.durationMs ?? 0,
      exitCode: a.exitCode ?? null,
      error: a.error ? safeShortMessage(a.error, secrets, 100) : null,
    })),
  }));

  const providerQuotaSummary = {};
  for (const [id, q] of Object.entries(providerQuotas || {})) {
    providerQuotaSummary[id] = {
      ok: Boolean(q?.ok),
      supported: Boolean(q?.supported),
      errorCode: q?.errorCode || null,
      currency: q?.summary?.currency || null,
      remainingPercent: q?.summary?.remainingPercent ?? null,
      queriedKeys: q?.summary?.queriedKeys ?? 0,
    };
  }

  return {
    format: DIAGNOSTICS_FORMAT,
    generatedAt: new Date().toISOString(),
    pluginVersion,
    uiLanguage: config?.uiLanguage || 'zh',
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    failover: config?.failover || {},
    logging: {
      enabled: config?.logging?.enabled !== false,
      level: config?.logging?.level || 'info',
      retentionHours: config?.logging?.retentionHours ?? 72,
      customDirConfigured: Boolean(config?.logging?.dir),
    },
    triggers: {
      total: Array.isArray(config?.triggers) ? config.triggers.length : 1,
      enabled: Array.isArray(config?.triggers) ? config.triggers.filter((t) => t.enabled !== false).length : 1,
    },
    routingCounts: {
      plan: config?.routing?.plan?.length || 0,
      implement: config?.routing?.implement?.length || 0,
    },
    routingRunners: {
      plan: (config?.routing?.plan || []).map((s) => s.runner || 'auto'),
      implement: (config?.routing?.implement || []).map((s) => s.runner || 'auto'),
    },
    clis: cliSummary,
    providers: providerSummary,
    agyQuota: quotaSummary,
    providerQuotas: providerQuotaSummary,
    recentRuns,
  };
}
