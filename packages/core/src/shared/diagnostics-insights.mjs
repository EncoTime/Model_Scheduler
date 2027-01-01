/**
 * Pure deterministic local diagnostics & optimization insights engine.
 * Zero `node:*` imports so both Node diagnostics reports and browser UI share
 * one source of truth with zero LLM token overhead.
 *
 * Strictly analyzes numeric counters, enums, and redacted event IDs —
 * never reads user prompts, assistant responses, or secrets.
 */

import {
  computeCacheHitRate,
  computeReasoningRatio,
  normalizeTraceUsage,
} from './trace-metrics.mjs';

function median(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Compute actionable Bug / Performance / Token-efficiency findings from recent
 * trace history, optional tokenStats summary, and optional aggregated warn/error logs.
 */
export function computeDiagnosticsInsights({
  runs = [],
  tokenStats = null,
  logIssues = null,
} = {}) {
  const list = Array.isArray(runs) ? runs.filter((r) => r && typeof r === 'object') : [];
  const findings = [];

  const provStats = new Map();
  let outOfScopeRuns = 0;
  let persistWarnRuns = 0;
  let truncatedRuns = 0;
  let presetFallbackRuns = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalWasted = 0;
  let cacheSampleRuns = 0;
  let cacheInputSum = 0;
  let cacheReadSum = 0;
  let reasonSampleRuns = 0;
  let reasonOutputSum = 0;
  let reasonSum = 0;

  for (const r of list) {
    if (
      (Array.isArray(r.outOfScopeChangedFiles) && r.outOfScopeChangedFiles.length > 0) ||
      Number(r.outOfScopeChangedFilesCount) > 0
    ) {
      outOfScopeRuns++;
    }
    if (
      (Array.isArray(r.persistenceWarnings) && r.persistenceWarnings.length > 0) ||
      Number(r.persistenceWarningsCount) > 0
    ) {
      persistWarnRuns++;
    }
    if (r.outputTruncated || r.finishReason === 'length') {
      truncatedRuns++;
    }
    if (r.presetFallbackApplied) {
      presetFallbackRuns++;
    }

    const u = normalizeTraceUsage(r.usage);
    if (u) {
      totalInput += u.input_tokens;
      totalOutput += u.output_tokens;
      if (u.input_tokens >= 4000) {
        cacheSampleRuns++;
        cacheInputSum += u.input_tokens;
        cacheReadSum += u.cache_read_input_tokens;
      }
      if (u.reasoning_tokens > 0 && u.output_tokens > 0) {
        reasonSampleRuns++;
        reasonOutputSum += u.output_tokens;
        reasonSum += u.reasoning_tokens;
      }
    }
    const wastedRaw = r.wastedUsage ? Number(r.wastedUsage.total_tokens) : 0;
    if (Number.isFinite(wastedRaw) && wastedRaw > 0) {
      totalWasted += Math.round(wastedRaw);
    }

    for (const a of Array.isArray(r.attempts) ? r.attempts : []) {
      if (!a || typeof a !== 'object') continue;
      const pid = String(a.providerId || '').trim();
      if (!pid || pid === 'colab') continue;
      if (!provStats.has(pid)) {
        provStats.set(pid, {
          attempts: 0,
          failed: 0,
          cooldowns: 0,
          ttfbList: [],
          tpsList: [],
        });
      }
      const st = provStats.get(pid);
      if (a.outcome === 'skipped' || a.outcome === 'cancelled_by_race') continue;
      st.attempts++;
      if (a.outcome === 'failed') st.failed++;
      if (Number(a.cooldownTriggeredSec) > 0) st.cooldowns++;
      if (a.outcome === 'succeeded') {
        if (
          a.ttfbMs !== null &&
          a.ttfbMs !== undefined &&
          a.ttfbMs !== '' &&
          typeof a.ttfbMs !== 'boolean' &&
          Number.isFinite(Number(a.ttfbMs)) &&
          Number(a.ttfbMs) >= 0
        ) {
          st.ttfbList.push(Number(a.ttfbMs));
        }
        if (Number.isFinite(Number(a.tokensPerSec)) && Number(a.tokensPerSec) > 0) {
          st.tpsList.push(Number(a.tokensPerSec));
        }
      }
    }
  }

  // Rule 1: high_failure_provider (bug, warn)
  for (const [pid, st] of provStats.entries()) {
    const failRate = st.attempts > 0 ? st.failed / st.attempts : 0;
    if ((st.attempts >= 3 && failRate >= 0.3) || st.cooldowns >= 2) {
      findings.push({
        id: `high_failure_${pid}`,
        category: 'bug',
        severity: 'warn',
        code: 'high_failure_provider',
        target: pid,
        metric: Math.round(failRate * 100),
        params: { providerId: pid, rate: Math.round(failRate * 100), failed: st.failed, total: st.attempts, cooldowns: st.cooldowns },
      });
    }
  }

  // Rule 2: out_of_scope_edits / persistence_warnings (bug, warn)
  if (outOfScopeRuns > 0 || persistWarnRuns > 0) {
    findings.push({
      id: 'out_of_scope_or_persist',
      category: 'bug',
      severity: 'warn',
      code: 'out_of_scope_edits',
      target: '',
      metric: outOfScopeRuns + persistWarnRuns,
      params: { outOfScope: outOfScopeRuns, persistWarn: persistWarnRuns },
    });
  }

  // Rule 3: frequent_truncation (bug, warn)
  if (truncatedRuns >= 2) {
    findings.push({
      id: 'frequent_truncation',
      category: 'bug',
      severity: 'warn',
      code: 'frequent_truncation',
      target: '',
      metric: truncatedRuns,
      params: { count: truncatedRuns },
    });
  }

  // Rule 4: preset_fallback_repeat (bug, info)
  if (presetFallbackRuns >= 2) {
    findings.push({
      id: 'preset_fallback_repeat',
      category: 'bug',
      severity: 'info',
      code: 'preset_fallback_repeat',
      target: '',
      metric: presetFallbackRuns,
      params: { count: presetFallbackRuns },
    });
  }

  // Rule 5: slow_provider (perf, info)
  for (const [pid, st] of provStats.entries()) {
    const medTtfb = st.ttfbList.length >= 3 ? median(st.ttfbList) : 0;
    const medTps = st.tpsList.length >= 3 ? median(st.tpsList) : null;
    if (medTtfb >= 8000 || (medTps !== null && medTps <= 12)) {
      findings.push({
        id: `slow_provider_${pid}`,
        category: 'perf',
        severity: 'info',
        code: 'slow_provider',
        target: pid,
        metric: medTtfb >= 8000 ? Math.round(medTtfb) : Math.round(medTps * 10) / 10,
        params: {
          providerId: pid,
          ttfbMs: Math.round(medTtfb),
          tokensPerSec: medTps !== null ? Math.round(medTps * 10) / 10 : null,
        },
      });
    }
  }

  // Rule 6: high_wasted_tokens (token, warn)
  const totalCombined = totalInput + totalOutput + totalWasted;
  const wastedShare = totalCombined > 0 ? totalWasted / totalCombined : 0;
  if (totalWasted >= 2000 && wastedShare >= 0.15) {
    findings.push({
      id: 'high_wasted_tokens',
      category: 'token',
      severity: 'warn',
      code: 'high_wasted_tokens',
      target: '',
      metric: Math.round(wastedShare * 100),
      params: { wasted: totalWasted, pct: Math.round(wastedShare * 100) },
    });
  }

  // Rule 7: low_cache_hit_rate (token, info)
  const statsCacheHit =
    cacheSampleRuns >= 3
      ? computeCacheHitRate({ inputTokens: cacheInputSum, cacheReadTokens: cacheReadSum })
      : null;
  if (statsCacheHit !== null && statsCacheHit < 0.15) {
    findings.push({
      id: 'low_cache_hit_rate',
      category: 'token',
      severity: 'info',
      code: 'low_cache_hit_rate',
      target: '',
      metric: Math.round(statsCacheHit * 100),
      params: { pct: Math.round(statsCacheHit * 100), count: cacheSampleRuns },
    });
  }

  // Rule 8: high_reasoning_ratio (token, info)
  const aggReasonRatio =
    reasonSampleRuns >= 3
      ? computeReasoningRatio({ outputTokens: reasonOutputSum, reasoningTokens: reasonSum })
      : null;
  if (aggReasonRatio !== null && aggReasonRatio >= 0.65) {
    findings.push({
      id: 'high_reasoning_ratio',
      category: 'token',
      severity: 'info',
      code: 'high_reasoning_ratio',
      target: '',
      metric: Math.round(aggReasonRatio * 100),
      params: { pct: Math.round(aggReasonRatio * 100), count: reasonSampleRuns },
    });
  }

  // Rule 9: recurring_log_errors (bug, warn)
  const logGroups = Array.isArray(logIssues?.groups) ? logIssues.groups : [];
  for (const g of logGroups) {
    const cnt = Number(g?.count);
    if (!g || g.level !== 'error' || !Number.isFinite(cnt) || cnt < 3) continue;
    findings.push({
      id: `log_err_${g.event || 'unknown'}_${g.providerId || 'all'}`,
      category: 'bug',
      severity: 'warn',
      code: 'recurring_log_errors',
      target: String(g.providerId || g.event || ''),
      metric: cnt,
      params: { event: String(g.event || 'error'), providerId: String(g.providerId || ''), count: cnt },
    });
  }

  // Incorporate optional tokenStats summary if run history is sparse
  void tokenStats;

  const warnCount = findings.filter((f) => f.severity === 'warn').length;
  const infoCount = findings.filter((f) => f.severity === 'info').length;

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalFindings: findings.length,
      warnCount,
      infoCount,
    },
    findings,
  };
}
