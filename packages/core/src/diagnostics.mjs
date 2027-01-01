/**
 * Numbers-and-identifiers-only diagnostic report generator.
 * Never includes source code, user prompts, workspace file paths, key labels, or secrets.
 */

import { isNodeInShellPath } from './cli-manager.mjs';
import { redactLocalPaths, redactSecrets, safeShortMessage } from './redactor.mjs';
import { summarizeStagePrompts } from './stage-prompts.mjs';
import { summarizeScenarioPresets } from './scenario-presets.mjs';
import { normalizeTraceUsage, sanitizeRequestId } from './shared/trace-metrics.mjs';
import { computeDiagnosticsInsights } from './shared/diagnostics-insights.mjs';

export const DIAGNOSTICS_FORMAT = 'model-scheduler-diagnostics/1';

export { redactLocalPaths };

export function buildDiagnosticsReport({
  pluginVersion = '3.7.0',
  config,
  publicKeys,
  cliStates,
  agyQuota,
  opencodeQuota,
  colabQuota,
  providerQuotas,
  runs,
  tokenStatsSummary = null,
  logIssues = null,
  secrets = [],
  env = process.env,
  extraTriggerFields = null,
} = {}) {
  const safeSecrets = Array.isArray(secrets) ? secrets : [];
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

  const nowMs = Date.now();
  const isHealthyKey = (k) => {
    if (!k || typeof k !== 'object' || k.enabled === false) return false;
    if (k.status === 'invalid') return false;
    if (k.cooldownUntil !== undefined && k.cooldownUntil !== null && k.cooldownUntil !== '') {
      const untilMs = typeof k.cooldownUntil === 'number' ? k.cooldownUntil : Date.parse(String(k.cooldownUntil));
      if (!Number.isFinite(untilMs) || untilMs > nowMs) return false;
      return true;
    }
    if (k.status === 'exhausted' || k.status === 'cooldown') return false;
    return true;
  };

  const providerSummary = {};
  for (const [id, p] of Object.entries(config?.providers || {})) {
    if (!p || typeof p !== 'object') continue;
    const rawKeys = publicKeys && Object.hasOwn(publicKeys, id) ? publicKeys[id] : [];
    const keys = Array.isArray(rawKeys) ? rawKeys : [];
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
      healthyKeyCount: keys.filter(isHealthyKey).length,
      ...(p.kind === 'subscription' && p.cli === 'agy'
        ? {
            agyAllowCreditOverages: Boolean(p.agyAllowCreditOverages),
            agyExecMode: p.agyExecMode === 'accept-edits' ? 'accept-edits' : 'auto',
          }
        : {}),
    };
  }

  const quotaSummary = agyQuota
    ? {
        ok: Boolean(agyQuota.ok),
        fetchedAt: agyQuota.fetchedAt || null,
        authMode: agyQuota.authMode || 'account',
        cliCreditsEnabled: Boolean(agyQuota.cliCreditsEnabled),
        overageEnabled: Boolean(agyQuota.overageEnabled),
        groups: (Array.isArray(agyQuota.groups) ? agyQuota.groups : [])
          .filter((g) => g && typeof g === 'object')
          .map((g) => ({
            group: g.group,
            minRemainingPercent: g.minRemainingPercent,
            earliestResetAt: g.earliestResetAt,
          })),
      }
    : null;

  const recentRuns = (Array.isArray(runs) ? runs : [])
    .filter((r) => r && typeof r === 'object')
    .slice(0, 40)
    .map((r) => {
      const rUsage = normalizeTraceUsage(r.usage);
      return {
        id: r.id,
        stage: r.stage,
        mode: r.mode || 'serial',
        pluginVersion: r.pluginVersion || null,
        status: r.status,
        startedAt: r.startedAt,
        durationMs: r.durationMs,
        ...(r.ttfbMs !== null && r.ttfbMs !== undefined && r.ttfbMs !== '' && typeof r.ttfbMs !== 'boolean' && Number.isFinite(Number(r.ttfbMs)) && Number(r.ttfbMs) >= 0 ? { ttfbMs: Math.round(Number(r.ttfbMs)) } : {}),
        ...(Number.isFinite(Number(r.tokensPerSec)) && Number(r.tokensPerSec) > 0 ? { tokensPerSec: Number(r.tokensPerSec) } : {}),
        ...(r.finishReason ? { finishReason: String(r.finishReason) } : {}),
        ...(r.presetId ? { presetId: String(r.presetId) } : {}),
        ...(r.presetFallbackApplied ? { presetFallbackApplied: true } : {}),
        ...(Number.isFinite(Number(r.promptChars)) && Number(r.promptChars) > 0 ? { promptChars: Math.round(Number(r.promptChars)) } : {}),
        ...(Number.isFinite(Number(r.outputChars)) && Number(r.outputChars) > 0 ? { outputChars: Math.round(Number(r.outputChars)) } : {}),
        ...(r.outputTruncated ? { outputTruncated: true } : {}),
        ...(r.messageCount !== null && r.messageCount !== undefined && r.messageCount !== '' && typeof r.messageCount !== 'boolean' && Number.isInteger(Number(r.messageCount)) && Number(r.messageCount) >= 0 ? { messageCount: Number(r.messageCount) } : {}),
        ...(r.toolCount !== null && r.toolCount !== undefined && r.toolCount !== '' && typeof r.toolCount !== 'boolean' && Number.isInteger(Number(r.toolCount)) && Number(r.toolCount) >= 0 ? { toolCount: Number(r.toolCount) } : {}),
        ...(rUsage ? { usage: rUsage } : {}),
        ...(r.wastedUsage && typeof r.wastedUsage === 'object' ? { wastedUsage: r.wastedUsage } : {}),
        ...(r.colabMeta && typeof r.colabMeta === 'object' ? { colabMeta: r.colabMeta } : {}),
        ...(r.policyReason ? { policyReason: String(r.policyReason) } : {}),
        winnerProviderId: r.winnerProviderId || null,
        winnerModel: r.winnerModel || null,
        changedFileCount: Array.isArray(r.changedFiles) ? r.changedFiles.length : 0,
        outOfScopeChangedFilesCount: Array.isArray(r.outOfScopeChangedFiles) ? r.outOfScopeChangedFiles.length : 0,
        persistenceWarningsCount: Array.isArray(r.persistenceWarnings) ? r.persistenceWarnings.length : 0,
        attempts: (Array.isArray(r.attempts) ? r.attempts : [])
          .filter((a) => a && typeof a === 'object')
          .map((a) => ({
            providerId: a.providerId,
            model: a.model,
            ...(a.runner ? { runner: a.runner } : {}),
            ...(a.wireApi ? { wireApi: a.wireApi } : {}),
            ...(a.effort ? { effort: a.effort } : {}),
            ...(Number.isInteger(Number(a.httpStatus)) && Number(a.httpStatus) >= 100 ? { httpStatus: Number(a.httpStatus) } : {}),
            ...(a.finishReason ? { finishReason: String(a.finishReason) } : {}),
            ...(a.ttfbMs !== null && a.ttfbMs !== undefined && a.ttfbMs !== '' && typeof a.ttfbMs !== 'boolean' && Number.isFinite(Number(a.ttfbMs)) && Number(a.ttfbMs) >= 0 ? { ttfbMs: Math.round(Number(a.ttfbMs)) } : {}),
            ...(Number.isFinite(Number(a.tokensPerSec)) && Number(a.tokensPerSec) > 0 ? { tokensPerSec: Number(a.tokensPerSec) } : {}),
            ...(Number.isInteger(Number(a.keySlot)) && Number(a.keySlot) > 0 ? { keySlot: Number(a.keySlot) } : {}),
            ...(Number.isFinite(Number(a.cooldownTriggeredSec)) && Number(a.cooldownTriggeredSec) > 0 ? { cooldownTriggeredSec: Math.round(Number(a.cooldownTriggeredSec)) } : {}),
            ...(a.requestId ? { requestId: sanitizeRequestId(String(a.requestId)) } : {}),
            outcome: a.outcome,
            failureKind: a.failureKind || null,
            durationMs: a.durationMs ?? 0,
            exitCode: a.exitCode ?? null,
            error: a.error ? safeShortMessage(redactLocalPaths(redactSecrets(a.error, safeSecrets)), safeSecrets, 100) : null,
          })),
      };
    });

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

  const opencodeQuotaSummary = opencodeQuota
    ? (() => {
        const wins = Array.isArray(opencodeQuota.windows)
          ? opencodeQuota.windows
              .filter((w) => w && typeof w === 'object')
              .map((w) => ({
                id: w.id || w.window || null,
                remainingPercent: w.remainingPercent ?? null,
                resetAt: w.resetsAt || w.resetAt || null,
              }))
          : [];
        const finitePcts = wins.map((w) => w.remainingPercent).filter((n) => typeof n === 'number' && Number.isFinite(n));
        const computedMin = finitePcts.length > 0 ? Math.min(...finitePcts) : null;
        return {
          ok: Boolean(opencodeQuota.ok),
          fetchedAt: opencodeQuota.fetchedAt || null,
          errorCode: opencodeQuota.errorCode || null,
          minRemainingPercent:
            typeof opencodeQuota.minRemainingPercent === 'number' && Number.isFinite(opencodeQuota.minRemainingPercent)
              ? opencodeQuota.minRemainingPercent
              : computedMin,
          windows: wins,
        };
      })()
    : null;

  const colabMonitorSummary = {
    enabled: Boolean(config?.colabMonitor?.enabled),
    authMode: config?.colabMonitor?.authMode === 'adc' ? 'adc' : 'oauth2',
    ok: Boolean(colabQuota?.ok),
    fetchedAt: colabQuota?.fetchedAt || null,
    errorCode: colabQuota?.errorCode || '',
  };

  const sanitizedLogIssues =
    logIssues && typeof logIssues === 'object'
      ? {
          ...logIssues,
          groups: Array.isArray(logIssues.groups)
            ? logIssues.groups.map((g) => {
                if (!g || typeof g !== 'object') return g;
                const clean = (v, maxLen) =>
                  redactLocalPaths(redactSecrets(String(v ?? ''), safeSecrets)).slice(0, maxLen);
                return {
                  ...g,
                  category: clean(g.category || 'plugin', 32),
                  event: clean(g.event || 'unknown', 80),
                  ...(g.providerId ? { providerId: clean(g.providerId, 64) } : {}),
                  ...(typeof g.sampleMsg === 'string' ? { sampleMsg: clean(g.sampleMsg, 140) } : {}),
                };
              })
            : [],
        }
      : null;

  return {
    format: DIAGNOSTICS_FORMAT,
    generatedAt: new Date().toISOString(),
    pluginVersion,
    uiLanguage: config?.uiLanguage || 'host',
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      nodeInPath: isNodeInShellPath(env),
    },
    failover: config?.failover || {},
    logging: {
      enabled: config?.logging?.enabled !== false,
      level: config?.logging?.level || 'info',
      retentionHours: config?.logging?.retentionHours ?? 72,
      customDirConfigured: Boolean(config?.logging?.dir),
    },
    triggers: {
      mode: config?.triggerMode === 'global' ? 'global' : 'keywords',
      ...(extraTriggerFields && typeof extraTriggerFields === 'object' && !Array.isArray(extraTriggerFields)
        ? extraTriggerFields
        : {}),
      total: Array.isArray(config?.triggers) ? config.triggers.filter((t) => t && typeof t === 'object').length : 1,
      enabled: Array.isArray(config?.triggers)
        ? config.triggers.filter((t) => t && typeof t === 'object' && t.enabled !== false).length
        : 1,
    },
    routingCounts: {
      plan: Array.isArray(config?.routing?.plan) ? config.routing.plan.length : 0,
      implement: Array.isArray(config?.routing?.implement) ? config.routing.implement.length : 0,
    },
    routingModes: {
      planMode: config?.routing?.planMode || 'serial',
      implementMode: config?.routing?.implementMode || 'serial',
      planConcurrency: config?.routing?.planConcurrency ?? config?.routing?.maxParallel ?? 2,
      implementConcurrency: config?.routing?.implementConcurrency ?? config?.routing?.maxParallel ?? 2,
      maxParallel: config?.routing?.maxParallel ?? 2,
    },
    stagePrompts: summarizeStagePrompts(config),
    scenarioPresets: summarizeScenarioPresets(config),
    routingRunners: {
      plan: (Array.isArray(config?.routing?.plan) ? config.routing.plan : [])
        .filter((s) => s && typeof s === 'object')
        .map((s) => s.runner || 'auto'),
      implement: (Array.isArray(config?.routing?.implement) ? config.routing.implement : [])
        .filter((s) => s && typeof s === 'object')
        .map((s) => s.runner || 'auto'),
    },
    clis: cliSummary,
    providers: providerSummary,
    agyQuota: quotaSummary,
    opencodeQuota: opencodeQuotaSummary,
    colabMonitor: colabMonitorSummary,
    providerQuotas: providerQuotaSummary,
    ...(tokenStatsSummary && typeof tokenStatsSummary === 'object' ? { tokenStats: tokenStatsSummary } : {}),
    ...(sanitizedLogIssues ? { logIssues: sanitizedLogIssues } : {}),
    insights: computeDiagnosticsInsights({ runs, tokenStats: tokenStatsSummary, logIssues: sanitizedLogIssues, config }),
    recentRuns,
  };
}
