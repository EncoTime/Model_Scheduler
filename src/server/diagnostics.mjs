/**
 * Numbers-and-identifiers-only diagnostic report generator.
 * Never includes source code, user prompts, workspace file paths, key labels, or secrets.
 */

import { isNodeInShellPath } from './cli-manager.mjs';
import { redactSecrets, safeShortMessage } from './redactor.mjs';
import { resolveOrchestratorYieldForMode } from './store.mjs';

export const DIAGNOSTICS_FORMAT = 'model-scheduler-diagnostics/1';

function stripTrailingPathPunct(seg) {
  let out = seg;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last === ')' && (out.match(/\(/gu) || []).length >= (out.match(/\)/gu) || []).length) {
      break;
    }
    if (/[.,;:!?)\]]/u.test(last)) {
      out = out.slice(0, -1);
    } else {
      break;
    }
  }
  return out;
}

const PATH_STOP_WORD_LOOKAHEAD =
  '(?!(?:ENOENT|EACCES|EPERM|EBUSY|EISDIR|ENOTDIR|ECONNRESET|ETIMEDOUT|EINVAL|calling|using|from|into|with|while|when|failed|error|not|does|is|was|permission|denied)\\b)';
const URL_TOKEN_PREFIX = '\u0000MSURL';

function redactLocalPaths(text) {
  const replaceWithTail = (match) => {
    const clean = stripTrailingPathPunct(match);
    const tail = match.slice(clean.length);
    return `<local-path>${tail}`;
  };
  const savedUrls = [];
  let out = String(text ?? '')
    .replace(/file:\/\/(?:localhost)?\/(?:[A-Za-z]:[\\/]|[^\s"'<>|])+(?: [^\s"'<>|:]+)*/giu, replaceWithTail)
    .replace(/(?:https?|wss?|ftp|socks5h?):\/\/[^\s"'<>|]+/giu, (url) => {
      const idx = savedUrls.length;
      savedUrls.push(url);
      return `${URL_TOKEN_PREFIX}${idx}\u0000`;
    });

  out = out
    .replace(/\\\\[^\s"'<>|/\\]+\\[^\s"'<>|]+/gu, replaceWithTail)
    .replace(
      new RegExp(
        `(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\/(?!\\/))(?:[^\\\\/\\s"'<>|\\u0000]+(?: ${PATH_STOP_WORD_LOOKAHEAD}[^\\\\/\\s"'<>|:\\u0000]+)*[\\\\/])*[^\\\\/\\s"'<>|\\u0000]+(?: ${PATH_STOP_WORD_LOOKAHEAD}[^\\\\/\\s"'<>|:\\u0000]+)*`,
        'giu',
      ),
      replaceWithTail,
    )
    .replace(
      new RegExp(
        `(?<![A-Za-z0-9._~-])~\\/(?:[^\\s"'<>|\\u0000]+(?: ${PATH_STOP_WORD_LOOKAHEAD}[^\\s"'<>|:\\u0000]+)*)`,
        'giu',
      ),
      replaceWithTail,
    )
    .replace(
      new RegExp(
        `(?<![A-Za-z0-9._~:/-])\\/(?:Users|home|Volumes|private|var|tmp|opt|etc|mnt|srv|root|Library|Applications)\\/(?:[^\\s"'<>|\\u0000]+(?: ${PATH_STOP_WORD_LOOKAHEAD}[^\\s"'<>|:\\u0000]+)*)`,
        'giu',
      ),
      replaceWithTail,
    );

  if (savedUrls.length > 0) {
    out = out.replace(/\u0000MSURL(\d+)\u0000/gu, (_, i) => savedUrls[Number(i)] ?? '');
  }
  return out;
}

export function buildDiagnosticsReport({
  pluginVersion = '2.0.2',
  config,
  publicKeys,
  cliStates,
  agyQuota,
  opencodeQuota,
  colabQuota,
  providerQuotas,
  runs,
  secrets = [],
  env = process.env,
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
      ...(id === 'agy'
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
    .slice(0, 15)
    .map((r) => ({
      id: r.id,
      stage: r.stage,
      mode: r.mode || 'serial',
      pluginVersion: r.pluginVersion || null,
      status: r.status,
      startedAt: r.startedAt,
      durationMs: r.durationMs,
      winnerProviderId: r.winnerProviderId || null,
      winnerModel: r.winnerModel || null,
      changedFileCount: Array.isArray(r.changedFiles) ? r.changedFiles.length : 0,
      attempts: (Array.isArray(r.attempts) ? r.attempts : [])
        .filter((a) => a && typeof a === 'object')
        .map((a) => ({
          providerId: a.providerId,
          model: a.model,
          outcome: a.outcome,
          failureKind: a.failureKind || null,
          durationMs: a.durationMs ?? 0,
          exitCode: a.exitCode ?? null,
          error: a.error ? safeShortMessage(redactLocalPaths(redactSecrets(a.error, safeSecrets)), safeSecrets, 100) : null,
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
        const colabMonitorSummary = {
    enabled: Boolean(config?.colabMonitor?.enabled),
    authMode: config?.colabMonitor?.authMode === 'adc' ? 'adc' : 'oauth2',
    ok: Boolean(colabQuota?.ok),
    fetchedAt: colabQuota?.fetchedAt || null,
    errorCode: colabQuota?.errorCode || '',
  };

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
      orchestratorYield: {
        keywords: resolveOrchestratorYieldForMode(config, 'keywords'),
        global: resolveOrchestratorYieldForMode(config, 'global'),
      },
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
    recentRuns,
  };
}
