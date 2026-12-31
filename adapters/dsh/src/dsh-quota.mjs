/**
 * DeepSeek Harness logged-in account & balance reader via official Cordis Host services:
 *   1. Primary: `ctx.get('deepseekAccount')` (`getState()`, `getProfile(client)`, `getBalance(client)`)
 *   2. Fallback: `ctx.get('deepseekAuth')` (`authorize({ accepts: ['api-key'], billing: 'api-key', destination: { path: '/user/balance' } })`)
 *
 * Security invariants:
 *   - Never reads private host files or bypasses host access controls.
 *   - Never stores, logs, or returns raw tokens, cookies, or API keys.
 *   - Persistent auth/signed-out failures never preserve stale positive balances.
 */

import { fetchWithRetry, formatNetworkError, isRetryableHttpStatus } from '#core/net-retry.mjs';
import { safeShortMessage } from '#core/redactor.mjs';

export const DEFAULT_DSH_QUOTA_TTL_SEC = 120;
export const DEFAULT_PLUGIN_VERSION = '3.5.3';
export const DSH_QUOTA_ERROR_RETRY_TTL_SEC = 30;
export const MANUAL_DSH_BURST_GUARD_SEC = 10;
export const DSH_QUOTA_TIMEOUT_MS = 12_000;

const PERSISTENT_AUTH_ERROR_CODES = new Set(['not_signed_in', 'auth_failed', 'service_unavailable']);
const PLATFORM_DEFAULT_USAGE_URL = 'https://platform.deepseek.com/usage';
const PLATFORM_DEFAULT_TOPUP_URL = 'https://platform.deepseek.com/top_up';

function round2(n) {
  if (!Number.isFinite(n)) return null;
  const scaled = n * 100;
  if (!Number.isFinite(scaled)) return null;
  return Math.round(scaled) / 100;
}

/**
 * Parse Platform decimal wallet strings (including scientific notation like `"0E-16"` or `"1e+3"`).
 */
export function parseDecimalWalletAmount(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return round2(raw);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? round2(n) : null;
}

function sanitizeSafeLink(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    if (u.username || u.password) return '';
    return u.toString();
  } catch {
    return '';
  }
}

function sanitizeLinks(rawLinks) {
  if (!rawLinks || typeof rawLinks !== 'object') return {};
  const usageUrl = sanitizeSafeLink(rawLinks.usageUrl);
  const topUpUrl = sanitizeSafeLink(rawLinks.topUpUrl);
  const out = {};
  if (usageUrl) out.usageUrl = usageUrl;
  if (topUpUrl) out.topUpUrl = topUpUrl;
  return out;
}

function sortWallets(wallets) {
  return [...wallets].sort((a, b) => {
    const aNonZero = (a.total || 0) > 0 ? 1 : 0;
    const bNonZero = (b.total || 0) > 0 ? 1 : 0;
    if (aNonZero !== bNonZero) return bNonZero - aNonZero;
    if (a.currency === 'CNY' && b.currency !== 'CNY') return -1;
    if (b.currency === 'CNY' && a.currency !== 'CNY') return 1;
    return String(a.currency).localeCompare(String(b.currency));
  });
}

/**
 * Aggregate Platform `normal_wallets` and `bonus_wallets` by uppercase currency.
 */
export function mergeAccountWallets(normalWallets = [], bonusWallets = []) {
  const byCurrency = new Map();
  const addItems = (list, field) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const currency = String(item.currency || '').trim().toUpperCase();
      if (!currency) continue;
      const amount = parseDecimalWalletAmount(item.balance);
      if (amount === null) continue;
      let acc = byCurrency.get(currency);
      if (!acc) {
        acc = { currency, toppedUp: 0, granted: 0 };
        byCurrency.set(currency, acc);
      }
      acc[field] = round2(acc[field] + amount) ?? acc[field];
    }
  };
  addItems(normalWallets, 'toppedUp');
  addItems(bonusWallets, 'granted');

  const merged = [];
  for (const acc of byCurrency.values()) {
    const toppedUp = round2(acc.toppedUp) ?? 0;
    const granted = round2(acc.granted) ?? 0;
    const total = round2(toppedUp + granted) ?? 0;
    merged.push({ currency: acc.currency, total, toppedUp, granted });
  }
  return sortWallets(merged);
}

function normalizeBalanceInfosWallets(balanceInfos = []) {
  if (!Array.isArray(balanceInfos)) return [];
  const byCurrency = new Map();
  for (const info of balanceInfos) {
    if (!info || typeof info !== 'object') continue;
    const currency = String(info.currency || '').trim().toUpperCase();
    if (!currency) continue;
    const total = parseDecimalWalletAmount(info.total_balance);
    if (total === null) continue;
    const toppedUp = parseDecimalWalletAmount(info.topped_up_balance);
    const granted = parseDecimalWalletAmount(info.granted_balance);
    const safeGranted = granted !== null ? granted : 0;
    const safeToppedUp = toppedUp !== null ? toppedUp : (round2(Math.max(0, total - safeGranted)) ?? total);
    byCurrency.set(currency, {
      currency,
      total,
      toppedUp: safeToppedUp,
      granted: safeGranted,
    });
  }
  return sortWallets([...byCurrency.values()]);
}

function buildClientMeta({ uiLanguage = 'zh', pluginVersion = DEFAULT_PLUGIN_VERSION } = {}) {
  return {
    version: String(pluginVersion || DEFAULT_PLUGIN_VERSION),
    locale: uiLanguage === 'zh' ? 'zh-CN' : 'en-US',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  };
}

function extractSecretValues(headers) {
  if (!headers || typeof headers !== 'object') return [];
  const secrets = [];
  for (const val of Object.values(headers)) {
    if (typeof val !== 'string' || !val.trim()) continue;
    const trimmed = val.trim();
    secrets.push(trimmed);
    const bearerMatch = /^Bearer\s+(.+)$/iu.exec(trimmed);
    if (bearerMatch?.[1]) secrets.push(bearerMatch[1].trim());
  }
  return secrets;
}

/**
 * Query the currently logged-in DeepSeek Harness account & wallet balance using only
 * official Cordis Host services (`deepseekAccount`, with `deepseekAuth` API-key fallback).
 */
export async function fetchDshAccountQuota({
  deepseekAccount = null,
  deepseekAuth = null,
  uiLanguage = 'zh',
  pluginVersion = DEFAULT_PLUGIN_VERSION,
  fetchImpl = fetch,
  timeoutMs = DSH_QUOTA_TIMEOUT_MS,
} = {}) {
  const fetchedAtMs = Date.now();
  const fetchedAt = new Date(fetchedAtMs).toISOString();
  const clientMeta = buildClientMeta({ uiLanguage, pluginVersion });
  let links = {};

  // Path A: Official DeepSeek Harness browser sign-in account service
  if (deepseekAccount && typeof deepseekAccount.getState === 'function') {
    let view = null;
    try {
      view = await deepseekAccount.getState();
    } catch {
      view = null;
    }
    links = sanitizeLinks(view?.links);
    if (view?.status === 'credential-stored') {
      const [profileRes, balanceRes] = await Promise.all([
        typeof deepseekAccount.getProfile === 'function'
          ? Promise.resolve(deepseekAccount.getProfile(clientMeta)).catch(() => null)
          : Promise.resolve(null),
        typeof deepseekAccount.getBalance === 'function'
          ? Promise.resolve(deepseekAccount.getBalance(clientMeta)).catch(() => null)
          : Promise.resolve(null),
      ]);
      const profile =
        profileRes?.status === 'ready' && profileRes.value && typeof profileRes.value === 'object'
          ? {
              name: typeof profileRes.value.name === 'string' && profileRes.value.name.trim() ? profileRes.value.name.trim() : null,
              contact: typeof profileRes.value.contact === 'string' && profileRes.value.contact.trim() ? profileRes.value.contact.trim() : null,
            }
          : null;

      if (balanceRes?.status === 'ready') {
        const wallets = mergeAccountWallets(balanceRes.value, balanceRes.bonusWallets);
        return {
          ok: true,
          signedIn: true,
          authMode: 'account',
          profile,
          wallets,
          available: wallets.some((w) => w.total > 0),
          links,
          errorCode: '',
          error: '',
          fetchedAt,
          fetchedAtMs,
        };
      }

      if (balanceRes?.status === 'failed') {
        return {
          ok: false,
          signedIn: true,
          authMode: 'account',
          profile,
          wallets: [],
          available: null,
          links,
          errorCode: 'balance_query_failed',
          error: 'Failed to read DeepSeek Harness account balance.',
          fetchedAt,
          fetchedAtMs,
        };
      }
      // If balanceRes is null (signed out or credential replaced mid-flight), fall through to Path B.
    }
  }

  // Path B: Official DeepSeek Harness API-key auth service fallback
  if (deepseekAuth && typeof deepseekAuth.authorize === 'function') {
    let auth = null;
    try {
      auth = await deepseekAuth.authorize({
        consumer: 'dsh-model-scheduler',
        accepts: ['api-key'],
        billing: 'api-key',
        destination: { path: '/user/balance' },
      });
    } catch (err) {
      if (err?.code === 'INVALID_CREDENTIAL' || err?.name === 'DeepSeekAuthError') {
        return {
          ok: false,
          signedIn: false,
          authMode: 'api_key',
          profile: null,
          wallets: [],
          available: null,
          links: Object.keys(links).length > 0 ? links : { usageUrl: PLATFORM_DEFAULT_USAGE_URL, topUpUrl: PLATFORM_DEFAULT_TOPUP_URL },
          errorCode: 'auth_failed',
          error: safeShortMessage(err?.message || 'Invalid DeepSeek API credential.', [], 140),
          fetchedAt,
          fetchedAtMs,
        };
      }
      auth = null;
    }

    if (auth?.endpoint && auth?.headers && typeof auth.headers === 'object') {
      const secrets = extractSecretValues(auth.headers);
      try {
        const { response: res, data } = await fetchWithRetry(auth.endpoint, {
          fetchImpl,
          method: 'GET',
          headers: { Accept: 'application/json', ...auth.headers },
          redirect: 'error',
          timeoutMs,
          maxRetries: 1,
          readBody: 'text',
          shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
        });
        const text = typeof data === 'string' ? data : '';
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // non-JSON response
        }

        const apiLinks =
          Object.keys(links).length > 0
            ? links
            : { usageUrl: PLATFORM_DEFAULT_USAGE_URL, topUpUrl: PLATFORM_DEFAULT_TOPUP_URL };

        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            signedIn: false,
            authMode: 'api_key',
            profile: null,
            wallets: [],
            available: null,
            links: apiLinks,
            errorCode: 'auth_failed',
            error: `HTTP ${res.status}`,
            fetchedAt,
            fetchedAtMs,
          };
        }
        if (res.status === 429) {
          return {
            ok: false,
            signedIn: true,
            authMode: 'api_key',
            profile: null,
            wallets: [],
            available: null,
            links: apiLinks,
            errorCode: 'rate_limited',
            error: 'HTTP 429: Rate limited',
            fetchedAt,
            fetchedAtMs,
          };
        }
        if (!res.ok || !json || typeof json !== 'object') {
          return {
            ok: false,
            signedIn: true,
            authMode: 'api_key',
            profile: null,
            wallets: [],
            available: null,
            links: apiLinks,
            errorCode: 'query_failed',
            error: safeShortMessage(res.ok ? 'Invalid balance response from DeepSeek API.' : `HTTP ${res.status}`, secrets, 140),
            fetchedAt,
            fetchedAtMs,
          };
        }
        const wallets = normalizeBalanceInfosWallets(json.balance_infos);
        if (wallets.length === 0) {
          return {
            ok: false,
            signedIn: true,
            authMode: 'api_key',
            profile: null,
            wallets: [],
            available: null,
            links: apiLinks,
            errorCode: 'query_failed',
            error: 'No balance_infos returned.',
            fetchedAt,
            fetchedAtMs,
          };
        }
        return {
          ok: true,
          signedIn: true,
          authMode: 'api_key',
          profile: null,
          wallets,
          available: json.is_available !== false,
          links: apiLinks,
          errorCode: '',
          error: '',
          fetchedAt,
          fetchedAtMs,
        };
      } catch (err) {
        return {
          ok: false,
          signedIn: true,
          authMode: 'api_key',
          profile: null,
          wallets: [],
          available: null,
          links:
            Object.keys(links).length > 0
              ? links
              : { usageUrl: PLATFORM_DEFAULT_USAGE_URL, topUpUrl: PLATFORM_DEFAULT_TOPUP_URL },
          errorCode: 'network_error',
          error: safeShortMessage(formatNetworkError(err) || 'Network error', secrets, 140),
          fetchedAt,
          fetchedAtMs,
        };
      }
    }
  }

  // Path C: Signed out or service unavailable
  const hasService = Boolean(
    (deepseekAccount && typeof deepseekAccount.getState === 'function') ||
      (deepseekAuth && typeof deepseekAuth.authorize === 'function'),
  );
  if (hasService) {
    return {
      ok: false,
      signedIn: false,
      authMode: 'none',
      profile: null,
      wallets: [],
      available: null,
      links,
      errorCode: 'not_signed_in',
      error: 'Not signed in to DeepSeek Harness account.',
      fetchedAt,
      fetchedAtMs,
    };
  }
  return {
    ok: false,
    signedIn: false,
    authMode: 'unavailable',
    profile: null,
    wallets: [],
    available: null,
    links: {},
    errorCode: 'service_unavailable',
    error: 'DeepSeek Harness account service is unavailable in this profile.',
    fetchedAt,
    fetchedAtMs,
  };
}

export class DshQuotaCache {
  constructor(fetcher, { initialSnapshot = null, onUpdate = null } = {}) {
    this.fetcher = fetcher;
    this.snapshot = initialSnapshot || null;
    this.onUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this.inFlight = null;
    this._generation = 0;
  }

  getCached() {
    return this.snapshot;
  }

  clear() {
    this._generation++;
    this.snapshot = null;
    this.inFlight = null;
  }

  _notifyUpdate(snapshot) {
    if (!this.onUpdate) return;
    try {
      Promise.resolve(this.onUpdate(snapshot)).catch(() => {});
    } catch {
      // Never let a persistence listener break quota caching
    }
  }

  async getQuota({ ttlSec = DEFAULT_DSH_QUOTA_TTL_SEC, forceRefresh = false } = {}) {
    const now = Date.now();
    if (this.snapshot) {
      const fetchedAtMs =
        Number(this.snapshot.fetchedAtMs) ||
        (this.snapshot.fetchedAt ? Date.parse(this.snapshot.fetchedAt) : 0) ||
        0;
      const ageMs = now - fetchedAtMs;
      const nextRetryAtMs = Number(this.snapshot.nextRetryAtMs) || 0;
      const inErrorBackoff = nextRetryAtMs > 0 && now < nextRetryAtMs;
      if (forceRefresh && this.snapshot.ok && ageMs >= 0 && ageMs < MANUAL_DSH_BURST_GUARD_SEC * 1000) {
        return this.snapshot;
      }
      const effectiveTtlMs = (this.snapshot.ok ? ttlSec : Math.min(ttlSec, DSH_QUOTA_ERROR_RETRY_TTL_SEC)) * 1000;
      if (!forceRefresh && (inErrorBackoff || (nextRetryAtMs === 0 && ageMs >= 0 && ageMs < effectiveTtlMs))) {
        return this.snapshot;
      }
    }
    return this._startRefresh(ttlSec);
  }

  _startRefresh(ttlSec) {
    if (this.inFlight) return this.inFlight;
    const gen = this._generation;
    const promise = (async () => {
      try {
        const res = await this.fetcher();
        if (gen !== this._generation) return this.snapshot;
        const ok = Boolean(res?.ok);
        const fetchedAtMs = Date.now();
        const errorCode = String(res?.errorCode || '');
        if (ok) {
          this.snapshot = {
            ok: true,
            signedIn: true,
            authMode: res.authMode === 'api_key' ? 'api_key' : 'account',
            profile: res.profile || null,
            wallets: Array.isArray(res.wallets) ? res.wallets : [],
            available: typeof res.available === 'boolean' ? res.available : null,
            links: sanitizeLinks(res.links),
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            fetchedAtMs,
            nextRetryAtMs: 0,
            errorCode: '',
            error: '',
            lastError: '',
          };
          this._notifyUpdate(this.snapshot);
        } else if (this.snapshot?.ok && !PERSISTENT_AUTH_ERROR_CODES.has(errorCode)) {
          const backoffMs = Math.min(ttlSec, DSH_QUOTA_ERROR_RETRY_TTL_SEC) * 1000;
          this.snapshot = {
            ...this.snapshot,
            lastError: res?.error || 'Failed to read DeepSeek Harness account balance.',
            nextRetryAtMs: fetchedAtMs + backoffMs,
          };
          this._notifyUpdate(this.snapshot);
        } else {
          const backoffMs = Math.min(ttlSec, DSH_QUOTA_ERROR_RETRY_TTL_SEC) * 1000;
          this.snapshot = {
            ok: false,
            signedIn: Boolean(res?.signedIn),
            authMode: res?.authMode || 'none',
            profile: res?.profile || null,
            wallets: [],
            available: null,
            links: sanitizeLinks(res?.links),
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            fetchedAtMs,
            nextRetryAtMs: fetchedAtMs + backoffMs,
            errorCode: errorCode || 'query_failed',
            error: res?.error || 'Failed to read DeepSeek Harness account balance.',
            lastError: '',
          };
          this._notifyUpdate(this.snapshot);
        }
        return this.snapshot;
      } catch (err) {
        if (gen !== this._generation) return this.snapshot;
        const now = Date.now();
        const backoffMs = Math.min(ttlSec, DSH_QUOTA_ERROR_RETRY_TTL_SEC) * 1000;
        const msg = err?.message || String(err);
        if (this.snapshot?.ok) {
          this.snapshot = {
            ...this.snapshot,
            lastError: msg,
            nextRetryAtMs: now + backoffMs,
          };
        } else {
          this.snapshot = {
            ok: false,
            signedIn: false,
            authMode: 'none',
            profile: null,
            wallets: [],
            available: null,
            links: {},
            fetchedAt: new Date(now).toISOString(),
            fetchedAtMs: now,
            nextRetryAtMs: now + backoffMs,
            errorCode: 'query_failed',
            error: msg,
            lastError: '',
          };
        }
        this._notifyUpdate(this.snapshot);
        return this.snapshot;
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
