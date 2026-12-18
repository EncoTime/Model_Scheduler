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

import { safeShortMessage } from './redactor.mjs';

export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
export const DEFAULT_OPENCODE_QUOTA_TTL_SEC = 180;
export const MANUAL_OPENCODE_BURST_GUARD_SEC = 10;

function normalizeWindow(raw, id) {
  if (!raw || typeof raw !== 'object') return null;
  const usedRaw = Number(raw.percent);
  if (!Number.isFinite(usedRaw)) return null;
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(OPENCODE_GO_USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
      redirect: 'error',
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON
    }
    if (res.status === 401) {
      return {
        ok: false,
        status: 401,
        windows: [],
        errorCode: 'auth_failed',
        error: safeShortMessage(json?.error?.message || 'HTTP 401: Invalid OpenCode Go API key', [token], 140),
        fetchedAt: new Date().toISOString(),
      };
    }
    if (res.status === 403) {
      return {
        ok: false,
        status: 403,
        windows: [],
        errorCode: 'no_subscription',
        error: safeShortMessage(json?.error?.message || 'HTTP 403: Active OpenCode Go subscription required', [token], 140),
        fetchedAt: new Date().toISOString(),
      };
    }
    if (!res.ok || !json) {
      return {
        ok: false,
        status: res.status,
        windows: [],
        errorCode: 'query_failed',
        error: safeShortMessage(json?.error?.message || `HTTP ${res.status}`, [token], 140),
        fetchedAt: new Date().toISOString(),
      };
    }
    const parsed = parseOpencodeUsageJson(json);
    return {
      ...parsed,
      status: res.status,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: null,
      windows: [],
      errorCode: 'network_error',
      error: safeShortMessage(isAbort ? 'OpenCode Go usage request timed out' : err?.message || String(err), [token], 140),
      fetchedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
}

export class OpencodeQuotaCache {
  constructor(fetcher, { initialSnapshot = null, onUpdate = null } = {}) {
    this.fetcher = fetcher;
    this.onUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this.cached = initialSnapshot && typeof initialSnapshot === 'object' ? initialSnapshot : null;
    this.cachedAt = this.cached?.fetchedAt ? Date.parse(this.cached.fetchedAt) || 0 : 0;
    this.inFlight = null;
  }

  getCached() {
    return this.cached;
  }

  clear() {
    this.cached = null;
    this.cachedAt = 0;
    this.onUpdate?.(null);
  }

  async getQuota({ ttlSec = DEFAULT_OPENCODE_QUOTA_TTL_SEC, forceRefresh = false, now = Date.now() } = {}) {
    if (this.cached) {
      const ageMs = now - this.cachedAt;
      if (forceRefresh && ageMs >= 0 && ageMs < MANUAL_OPENCODE_BURST_GUARD_SEC * 1000 && this.cached.ok) {
        return this.cached;
      }
      if (!forceRefresh && ageMs >= 0 && ageMs < ttlSec * 1000 && this.cached.errorCode !== 'no_key') {
        return this.cached;
      }
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const res = await this.fetcher();
        if (res && typeof res === 'object') {
          this.cached = {
            ...res,
            fetchedAt: res.fetchedAt || new Date().toISOString(),
          };
          this.cachedAt = Date.now();
          this.onUpdate?.(this.cached);
        }
        return this.cached;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }
}
