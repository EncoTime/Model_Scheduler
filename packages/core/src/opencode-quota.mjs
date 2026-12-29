/**
 * Official OpenCode Go subscription usage monitor & TTL cache.
 *
 * Uses the documented OpenCode Go usage endpoint:
 *   GET https://opencode.ai/inference/go/v1/usage
 *   Authorization: Bearer <OPENCODE_API_KEY>
 *
 * Response schema (from https://opencode.ai/docs/go/#usage):
 *   {
 *     "usage": {
 *       "rolling": { "status": "ok"|"rate-limited", "percent": 0..100, "resetsAt": ISO8601 },
 *       "weekly":  { "status": "ok"|"rate-limited", "percent": 0..100, "resetsAt": ISO8601 },
 *       "monthly": { "status": "ok"|"rate-limited", "percent": 0..100, "resetsAt": ISO8601 }
 *     }
 *   }
 *
 * Note: `percent` returned by OpenCode Go is USED percentage (0–100).
 * We expose both `usedPercent` and `remainingPercent` (`100 - usedPercent`) for UI consistency
 * with Antigravity quota progress bars.
 */

import { fetchWithRetry, formatNetworkError, isRetryableHttpStatus } from './net-retry.mjs';
import { safeShortMessage } from './redactor.mjs';
import {
  extractDeepErrorCode,
  extractDeepErrorMessage,
  extractDeepErrorStatus,
  extractDeepErrorType,
  extractErrorArrayText,
  extractObjectHttpStatus,
  firstMeaningfulText,
  firstNonEmptyString,
  hasMeaningfulErrorValue,
  meaningfulErrorType,
  safeJsonStringify,
} from './runners/base.mjs';

export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
export const OPENCODE_GO_MODELS_URL = 'https://opencode.ai/inference/go/v1/models';
export const DEFAULT_OPENCODE_QUOTA_TTL_SEC = 180;
export const DEFAULT_OPENCODE_EFFORTS_TTL_MS = 30 * 60 * 1000;
export const MANUAL_OPENCODE_BURST_GUARD_SEC = 10;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function extractJsonErrorDetail(json, { includeEnvelopeFallback = false } = {}) {
  if (!json || typeof json !== 'object') return '';
  return (
    extractDeepErrorMessage(json.error, 0, new Set(), { descriptiveOnly: true }) ||
    firstNonEmptyString(json.message, json.msg, json.detail) ||
    extractErrorArrayText(json.errors, 0, new Set(), { descriptiveOnly: true }) ||
    extractDeepErrorMessage(json.error) ||
    firstMeaningfulText(json.message, json.msg, json.detail) ||
    extractErrorArrayText(json.error) ||
    extractErrorArrayText(json.errors) ||
    extractDeepErrorCode(json.error) ||
    extractDeepErrorType(json.error) ||
    (typeof json.error === 'number' && Number.isFinite(json.error) && json.error !== 0 ? String(json.error) : '') ||
    (hasMeaningfulErrorValue(json.error) && typeof json.error === 'object' ? safeJsonStringify(json.error) : '') ||
    (includeEnvelopeFallback ? safeJsonStringify(json) : '') ||
    ''
  );
}

function normalizeWindow(raw, id) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawPct = raw.percent;
  if (
    rawPct === null ||
    rawPct === undefined ||
    (typeof rawPct !== 'number' && typeof rawPct !== 'string') ||
    (typeof rawPct === 'string' && !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(rawPct.trim()))
  ) {
    return null;
  }
  const usedRaw = Number(rawPct);
  if (!Number.isFinite(usedRaw) || usedRaw < 0) return null;
  const usedPercent = Math.max(0, Math.min(100, Math.round(usedRaw)));
  const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
  const resetsAt = typeof raw.resetsAt === 'string' && raw.resetsAt.trim() ? raw.resetsAt.trim() : null;
  const status = String(raw.status || (remainingPercent <= 0 ? 'rate-limited' : 'ok')).toLowerCase();
  return {
    id,
    status,
    usedPercent,
    remainingPercent,
    resetsAt,
  };
}

export function parseOpencodeUsageJson(payload) {
  const u = payload?.usage && typeof payload.usage === 'object' ? payload.usage : payload;
  if (!u || typeof u !== 'object') {
    return { ok: false, windows: [], errorCode: 'parse_failed', error: 'Unexpected OpenCode Go usage schema.' };
  }
  const windows = [
    normalizeWindow(u.rolling, 'rolling'),
    normalizeWindow(u.weekly, 'weekly'),
    normalizeWindow(u.monthly, 'monthly'),
  ].filter(Boolean);

  if (windows.length === 0) {
    return { ok: false, windows: [], errorCode: 'parse_failed', error: 'No usage windows returned by OpenCode Go.' };
  }

  return {
    ok: true,
    windows,
    rolling: windows.find((w) => w.id === 'rolling') || null,
    weekly: windows.find((w) => w.id === 'weekly') || null,
    monthly: windows.find((w) => w.id === 'monthly') || null,
    errorCode: '',
    error: '',
  };
}

export async function fetchOpencodeGoUsage({
  apiKey = '',
  timeoutMs = 12_000,
  fetchImpl = fetch,
} = {}) {
  const token = String(apiKey ?? '').trim();
  if (!token) {
    return {
      ok: false,
      windows: [],
      errorCode: 'no_key',
      error: 'OpenCode Go personal API key is required to query usage limits.',
      fetchedAt: new Date().toISOString(),
    };
  }

  try {
    const { response: res, data } = await fetchWithRetry(OPENCODE_GO_USAGE_URL, {
      fetchImpl,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      timeoutMs,
      maxRetries: 2,
      shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
      readBody: 'text',
    });
    const text = typeof data === 'string' ? data : '';
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON
    }
    const errDetail = extractJsonErrorDetail(json);
    if (res.status === 401) {
      return {
        ok: false,
        status: 401,
        windows: [],
        errorCode: 'auth_failed',
        error: safeShortMessage(errDetail || 'HTTP 401: Invalid OpenCode Go API key', [token], 140),
        fetchedAt: new Date().toISOString(),
      };
    }
    if (res.status === 403) {
      return {
        ok: false,
        status: 403,
        windows: [],
        errorCode: 'no_subscription',
        error: safeShortMessage(errDetail || 'HTTP 403: Active OpenCode Go subscription required', [token], 140),
        fetchedAt: new Date().toISOString(),
      };
    }
    if (res.status === 429) {
      let retryAfterMs = 0;
      const rawRa = res.headers?.get?.('retry-after');
      if (rawRa) {
        const secs = Number(String(rawRa).trim());
        if (Number.isFinite(secs) && secs > 0) {
          retryAfterMs = Math.min(3600_000, Math.round(secs * 1000));
        } else {
          const parsedDate = Date.parse(String(rawRa).trim());
          if (Number.isFinite(parsedDate)) {
            retryAfterMs = Math.min(3600_000, Math.max(0, parsedDate - Date.now()));
          }
        }
      }
      return {
        ok: false,
        status: 429,
        windows: [],
        errorCode: 'rate_limited',
        ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
        error: safeShortMessage(errDetail || 'HTTP 429: Rate limited', [token], 140),
        fetchedAt: new Date().toISOString(),
      };
    }
    if (!res.ok || !json) {
      return {
        ok: false,
        status: res.status,
        windows: [],
        errorCode: 'query_failed',
        error: safeShortMessage(errDetail || `HTTP ${res.status}`, [token], 140),
        fetchedAt: new Date().toISOString(),
      };
    }
    const usageEnvHttp = extractDeepErrorStatus(json);
    const usageHasFailedHttp = usageEnvHttp !== null && usageEnvHttp >= 400;
    if (
      json &&
      typeof json === 'object' &&
      !Array.isArray(json) &&
      (usageHasFailedHttp ||
        json.ok === false ||
        json.success === false ||
        json.status === false ||
        json.code === false ||
        /^(?:error|failed)$/iu.test(String(json.status || '').trim()) ||
        hasMeaningfulErrorValue(json.error) ||
        hasMeaningfulErrorValue(json.errors))
    ) {
      const errMsg =
        extractJsonErrorDetail(json, { includeEnvelopeFallback: true }) ||
        (usageHasFailedHttp ? `HTTP ${usageEnvHttp}` : 'OpenCode Go usage query failed.');
      const mappedCode =
        usageEnvHttp === 401
          ? 'auth_failed'
          : usageEnvHttp === 403
            ? 'no_subscription'
            : usageEnvHttp === 429
              ? 'rate_limited'
              : 'query_failed';
      return {
        ok: false,
        status: usageHasFailedHttp ? usageEnvHttp : res.status,
        windows: [],
        errorCode: mappedCode,
        error: safeShortMessage(errMsg, [token], 140),
        fetchedAt: new Date().toISOString(),
      };
    }
    const parsed = parseOpencodeUsageJson(json);
    if (
      !parsed.ok &&
      (!Array.isArray(parsed.windows) || parsed.windows.length === 0) &&
      errDetail
    ) {
      return {
        ...parsed,
        error: safeShortMessage(errDetail, [token], 140),
        status: res.status,
        fetchedAt: new Date().toISOString(),
      };
    }
    return {
      ...parsed,
      status: res.status,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    const isAbort = Boolean(err?.timedOut) || err?.name === 'AbortError';
    return {
      ok: false,
      status: null,
      windows: [],
      errorCode: 'network_error',
      error: safeShortMessage(
        isAbort ? 'OpenCode Go usage request timed out' : formatNetworkError(err),
        [token],
        140,
      ),
      fetchedAt: new Date().toISOString(),
    };
  }
}

export class OpencodeQuotaCache {
  constructor(fetcher, { initialSnapshot = null, onUpdate = null } = {}) {
    this.fetcher = fetcher;
    this.onUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this.cached = initialSnapshot && typeof initialSnapshot === 'object' ? initialSnapshot : null;
    this.cachedAt = this.cached?.fetchedAt ? Date.parse(this.cached.fetchedAt) || 0 : 0;
    this.lastAttemptAtMs = this.cachedAt;
    this.lastErrorCode = '';
    this.nextRetryAtMs = 0;
    this.inFlight = null;
    this._generation = 0;
  }

  getCached() {
    return this.cached;
  }

  _notifyUpdate(val) {
    if (!this.onUpdate) return;
    try {
      Promise.resolve(this.onUpdate(val)).catch(() => {});
    } catch {
      // Never let a listener failure break quota caching
    }
  }

  clear() {
    this._generation++;
    this.cached = null;
    this.cachedAt = 0;
    this.lastAttemptAtMs = 0;
    this.lastErrorCode = '';
    this.nextRetryAtMs = 0;
    this.inFlight = null;
    this._notifyUpdate(null);
  }

  async getQuota(options = {}) {
    const { ttlSec = DEFAULT_OPENCODE_QUOTA_TTL_SEC, forceRefresh = false } = options;
    const hasExplicitNow = options.now !== undefined;
    const now = hasExplicitNow ? options.now : Date.now();
    if (this.cached) {
      const ageMs = now - this.cachedAt;
      const attemptAgeMs = this.lastAttemptAtMs > 0 ? now - this.lastAttemptAtMs : ageMs;
      const inErrorBackoff = this.nextRetryAtMs > 0 && now < this.nextRetryAtMs;
      const isRateLimitedBackoff =
        inErrorBackoff && (this.lastErrorCode === 'rate_limited' || this.cached.errorCode === 'rate_limited');
      if (forceRefresh && isRateLimitedBackoff) {
        return this.cached;
      }
      if (
        forceRefresh &&
        attemptAgeMs >= 0 &&
        attemptAgeMs < MANUAL_OPENCODE_BURST_GUARD_SEC * 1000 &&
        (this.cached.ok || this.cached.errorCode === 'rate_limited' || inErrorBackoff)
      ) {
        return this.cached;
      }
      const effectiveTtlMs = (this.cached.ok ? ttlSec : Math.min(ttlSec, 20)) * 1000;
      if (
        !forceRefresh &&
        this.cached.errorCode !== 'no_key' &&
        (inErrorBackoff || (this.nextRetryAtMs === 0 && ageMs >= 0 && ageMs < effectiveTtlMs))
      ) {
        return this.cached;
      }
    }
    if (this.inFlight) return this.inFlight;
    const gen = this._generation;
    const promise = (async () => {
      try {
        const res = await this.fetcher();
        if (gen !== this._generation) return this.cached;
        const doneAt = hasExplicitNow ? now : Date.now();
        this.lastAttemptAtMs = doneAt;
        if (res && typeof res === 'object') {
          const isRateLimited = !res.ok && (res.status === 429 || res.errorCode === 'rate_limited');
          const backoffMs = isRateLimited
            ? Math.max(60_000, Number(res.retryAfterMs) || 0)
            : Math.min(ttlSec, 20) * 1000;
          if (res.ok || res.errorCode === 'no_key' || res.errorCode === 'auth_failed' || res.errorCode === 'no_subscription' || !this.cached?.ok) {
            this.cached = {
              ...res,
              fetchedAt: res.fetchedAt || new Date(doneAt).toISOString(),
            };
            this.cachedAt = doneAt;
            if (res.ok || res.errorCode === 'no_key') {
              this.nextRetryAtMs = 0;
              this.lastErrorCode = '';
            } else {
              this.nextRetryAtMs = doneAt + backoffMs;
              this.lastErrorCode = String(res.errorCode || '');
            }
            this._notifyUpdate(this.cached);
          } else {
            // Transient network/429/5xx error: preserve last-known-good windows & true cachedAt timestamp
            this.cached = {
              ...this.cached,
              lastError: res.error || '',
            };
            this.nextRetryAtMs = doneAt + backoffMs;
            this.lastErrorCode = String(res.errorCode || '');
          }
        }
        return this.cached;
      } finally {
        if (this.inFlight === promise) {
          this.inFlight = null;
        }
      }
    })();
    this.inFlight = promise;
    return promise;
  }
}

/**
 * Fetch live OpenCode Go model reasoning-effort capabilities (`capabilities.reasoning.effort`)
 * from public `GET https://opencode.ai/inference/go/v1/models` so `opencode-runner` snaps
 * `#<variant>` accurately without triggering `provider.no-route`.
 */
export async function fetchOpencodeModelEfforts({
  fetchImpl = fetch,
  timeoutMs = 12_000,
} = {}) {
  try {
    const { response: res, data } = await fetchWithRetry(OPENCODE_GO_MODELS_URL, {
      fetchImpl,
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      timeoutMs,
      maxRetries: 2,
      shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
      readBody: 'text',
    });
    if (!res.ok) {
      return { ok: false, modelEfforts: null, error: `HTTP ${res.status}` };
    }
    let json = null;
    try {
      json = JSON.parse(typeof data === 'string' ? data : '');
    } catch {
      return { ok: false, modelEfforts: null, error: 'Non-JSON OpenCode models payload' };
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return { ok: false, modelEfforts: null, error: 'Invalid OpenCode models payload shape' };
    }
    const modelsEnvHttp = (() => {
      const direct = extractObjectHttpStatus(json);
      if (direct !== null && direct >= 400) return direct;
      const errS = extractDeepErrorStatus(json.error);
      if (errS !== null && errS >= 400) return errS;
      const errsS = extractDeepErrorStatus(json.errors);
      if (errsS !== null && errsS >= 400) return errsS;
      const hasList = Array.isArray(json.data) || Array.isArray(json.models);
      const dataS = !hasList ? extractDeepErrorStatus(json.data) : null;
      if (dataS !== null && dataS >= 400) return dataS;
      return direct ?? errS ?? errsS ?? dataS;
    })();
    const modelsHasFailedHttp = modelsEnvHttp !== null && modelsEnvHttp >= 400;
    if (
      modelsHasFailedHttp ||
      json.ok === false ||
      json.success === false ||
      json.status === false ||
      json.code === false ||
      /^(?:error|failed)$/iu.test(String(json.status || '').trim()) ||
      hasMeaningfulErrorValue(json.error) ||
      hasMeaningfulErrorValue(json.errors)
    ) {
      const errMsg =
        extractJsonErrorDetail(json, { includeEnvelopeFallback: true }) ||
        (modelsHasFailedHttp ? `HTTP ${modelsEnvHttp}` : 'OpenCode models endpoint returned an error envelope');
      return { ok: false, modelEfforts: null, error: errMsg };
    }
    const items = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : null;
    if (!items) {
      return { ok: false, modelEfforts: null, error: 'OpenCode models payload missing data/models list' };
    }
    const modelEfforts = {};
    for (const item of items) {
      const rawId = String(item?.id || '').trim().toLowerCase();
      if (!rawId) continue;
      const bare = rawId.includes('/') ? rawId.slice(rawId.lastIndexOf('/') + 1) : rawId;
      if (!bare || FORBIDDEN_KEYS.has(bare)) continue;
      const effArr = item?.capabilities?.reasoning?.effort;
      if (Array.isArray(effArr) && effArr.length > 0) {
        const cleaned = effArr.map((e) => String(e).trim().toLowerCase()).filter(Boolean);
        if (cleaned.length > 0) {
          modelEfforts[bare] = cleaned;
        } else if (item?.capabilities && typeof item.capabilities === 'object') {
          modelEfforts[bare] = null;
        }
      } else if (item?.capabilities && typeof item.capabilities === 'object') {
        modelEfforts[bare] = null;
      }
    }
    return {
      ok: true,
      modelEfforts,
      fetchedAt: new Date().toISOString(),
      error: '',
    };
  } catch (err) {
    return { ok: false, modelEfforts: null, error: formatNetworkError(err) };
  }
}

export class OpencodeModelEffortsCache {
  constructor({ fetchImpl = fetch, ttlMs = DEFAULT_OPENCODE_EFFORTS_TTL_MS } = {}) {
    this.fetchImpl = fetchImpl;
    this.ttlMs = ttlMs;
    this.modelEfforts = null;
    this.fetchedAtMs = 0;
    this.inFlight = null;
  }

  getModelEfforts() {
    return this.modelEfforts;
  }

  async refresh(options = {}) {
    const { forceRefresh = false } = options;
    const hasExplicitNow = options.now !== undefined;
    const now = hasExplicitNow ? options.now : Date.now();
    const ageMs = now - this.fetchedAtMs;
    if (!forceRefresh && this.modelEfforts && ageMs >= 0 && ageMs < this.ttlMs) {
      return this.modelEfforts;
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const res = await fetchOpencodeModelEfforts({ fetchImpl: this.fetchImpl });
        if (res.ok && res.modelEfforts) {
          this.modelEfforts = res.modelEfforts;
          this.fetchedAtMs = hasExplicitNow ? now : Date.now();
        }
        return this.modelEfforts;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }
}
