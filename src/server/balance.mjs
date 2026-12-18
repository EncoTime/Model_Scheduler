/**
 * Multi-provider balance & quota query engine for pay-as-you-go API channels.
 *
 * Supported protocols (all read-only, strictly using configured API Key):
 *   1. DeepSeek Official:    GET <origin>/user/balance
 *   2. OpenRouter:           GET <base>/auth/key  (fallback <base>/credits)
 *   3. Moonshot / Kimi:      GET <base>/users/me/balance
 *   4. PackyCode / New-API / One-API compatible gateways:
 *        - GET <origin>/v1/dashboard/billing/subscription + /usage (or /dashboard/billing/...)
 *        - Fallback: GET <origin>/api/user/self (divides raw quota units by 500,000 USD)
 *
 * For providers without a public key-scoped balance API (e.g. OpenAI / Anthropic / Gemini),
 * returns `{ ok: false, supported: false, errorCode: 'unsupported' }` gracefully.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { normalizeBaseUrl } from './catalog.mjs';
import { isPackyCodeProvider, PACKYCODE_CONSOLE_URL } from './packycode.mjs';
import { safeShortMessage } from './redactor.mjs';

export const DEFAULT_BALANCE_TTL_SEC = 300; // 5 minutes anti-risk-control cache
export const UNSUPPORTED_CACHE_TTL_SEC = 24 * 3600; // 24 hours for unsupported endpoints
export const MANUAL_BURST_GUARD_SEC = 10; // Prevent accidental rapid double-click spam

async function writeCacheAtomic(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });
  try {
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function getOrigin(baseUrl) {
  try {
    const normalized = /^https?:\/\//iu.test(baseUrl) ? baseUrl : `https://${baseUrl}`;
    return new URL(normalized).origin;
  } catch {
    return '';
  }
}

function formatDateYmd(date) {
  return date.toISOString().slice(0, 10);
}

async function fetchJsonSafe(url, headers, { timeoutMs = 12_000, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: controller.signal,
      redirect: 'error',
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON response (e.g. HTML 404 page)
    }
    return { ok: res.ok, status: res.status, json, text };
  } catch (err) {
    return { ok: false, status: null, json: null, text: '', error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function queryDeepSeekBalance(origin, apiKey, opts) {
  const res = await fetchJsonSafe(`${origin}/user/balance`, { Authorization: `Bearer ${apiKey}` }, opts);
  if (!res.ok || !res.json) {
    return { ok: false, supported: res.status !== 404, status: res.status, error: res.error || `HTTP ${res.status}` };
  }
  const infos = Array.isArray(res.json.balance_infos) ? res.json.balance_infos : [];
  const primary = infos.find((b) => b.currency === 'CNY') || infos[0];
  if (!primary) {
    return { ok: false, supported: false, errorCode: 'unsupported', error: 'No balance_infos returned' };
  }
  const remaining = round2(Number(primary.total_balance));
  const currency = primary.currency || 'CNY';
  return {
    ok: true,
    supported: true,
    source: 'deepseek',
    currency,
    remaining,
    used: null,
    total: null,
    remainingPercent: null,
    unlimited: false,
    available: res.json.is_available !== false,
  };
}

async function queryOpenRouterBalance(baseUrl, apiKey, opts) {
  const base = normalizeBaseUrl(baseUrl, 'chat');
  const res = await fetchJsonSafe(`${base}/auth/key`, { Authorization: `Bearer ${apiKey}` }, opts);
  if (res.ok && res.json?.data) {
    const d = res.json.data;
    const limit = d.limit === null || d.limit === undefined ? null : round2(Number(d.limit));
    const used = round2(Number(d.usage ?? 0));
    const remaining =
      d.limit_remaining !== null && d.limit_remaining !== undefined
        ? round2(Number(d.limit_remaining))
        : limit !== null
          ? round2(Math.max(0, limit - (used ?? 0)))
          : null;
    const pct = limit && limit > 0 && remaining !== null ? Math.max(0, Math.min(100, Math.round((remaining / limit) * 100))) : null;
    return {
      ok: true,
      supported: true,
      source: 'openrouter',
      currency: 'USD',
      remaining,
      used,
      total: limit,
      remainingPercent: pct,
      unlimited: limit === null,
    };
  }
  const cr = await fetchJsonSafe(`${base}/credits`, { Authorization: `Bearer ${apiKey}` }, opts);
  if (cr.ok && cr.json?.data) {
    const total = round2(Number(cr.json.data.total_credits ?? 0));
    const used = round2(Number(cr.json.data.total_usage ?? 0));
    const remaining = round2(Math.max(0, total - used));
    const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100))) : null;
    return {
      ok: true,
      supported: true,
      source: 'openrouter',
      currency: 'USD',
      remaining,
      used,
      total,
      remainingPercent: pct,
      unlimited: false,
    };
  }
  return { ok: false, supported: res.status !== 404, status: res.status, error: res.error || `HTTP ${res.status}` };
}

async function queryMoonshotBalance(baseUrl, apiKey, opts) {
  const base = normalizeBaseUrl(baseUrl, 'chat');
  const res = await fetchJsonSafe(`${base}/users/me/balance`, { Authorization: `Bearer ${apiKey}` }, opts);
  if (!res.ok || !res.json?.data) {
    return { ok: false, supported: res.status !== 404, status: res.status, error: res.error || `HTTP ${res.status}` };
  }
  const d = res.json.data;
  const remaining = round2(Number(d.available_balance ?? 0));
  const currency = /\.ai\b/iu.test(baseUrl) ? 'USD' : 'CNY';
  return {
    ok: true,
    supported: true,
    source: 'moonshot',
    currency,
    remaining,
    used: null,
    total: null,
    remainingPercent: null,
    unlimited: false,
  };
}

async function queryRelayBillingBalance(origin, apiKey, opts) {
  const auth = { Authorization: `Bearer ${apiKey}` };
  const now = new Date();
  const start = new Date(now.getTime() - 90 * 24 * 3600 * 1000);
  const end = new Date(now.getTime() + 24 * 3600 * 1000);
  const rangeQs = `start_date=${formatDateYmd(start)}&end_date=${formatDateYmd(end)}`;

  // 1. Standard One-API / New-API OpenAI-compatible billing routes
  const subPaths = ['/v1/dashboard/billing/subscription', '/dashboard/billing/subscription'];
  for (const subPath of subPaths) {
    const subRes = await fetchJsonSafe(`${origin}${subPath}`, auth, opts);
    if (subRes.ok && subRes.json && typeof subRes.json.hard_limit_usd === 'number') {
      const total = round2(subRes.json.hard_limit_usd);
      const usagePath = subPath.replace('/subscription', '/usage');
      const usageRes = await fetchJsonSafe(`${origin}${usagePath}?${rangeQs}`, auth, opts);
      let used = null;
      if (usageRes.ok && usageRes.json && typeof usageRes.json.total_usage === 'number') {
        // OpenAI / One-API / New-API returns total_usage in cents
        used = round2(usageRes.json.total_usage / 100);
      }
      const unlimited = total >= 100_000_000;
      const remaining = unlimited ? null : used !== null ? round2(Math.max(0, total - used)) : total;
      const pct = !unlimited && total > 0 && remaining !== null ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100))) : null;
      return {
        ok: true,
        supported: true,
        source: 'billing',
        currency: 'USD',
        remaining,
        used,
        total: unlimited ? null : total,
        remainingPercent: pct,
        unlimited,
      };
    }
    if (subRes.status === 401 || subRes.status === 403) {
      return {
        ok: false,
        supported: true,
        status: subRes.status,
        errorCode: 'auth_failed',
        error: `HTTP ${subRes.status}`,
      };
    }
  }

  // 2. New-API / PackyAPI self endpoint (works if user supplies compatible token)
  const selfRes = await fetchJsonSafe(`${origin}/api/user/self`, auth, opts);
  if (selfRes.ok && selfRes.json?.data && typeof selfRes.json.data.quota === 'number') {
    const advertisedUnit = Number(selfRes.json.data.quota_per_unit);
    const quotaPerUnit = Number.isFinite(advertisedUnit) && advertisedUnit > 0 ? advertisedUnit : 500_000;
    const estimated = !(Number.isFinite(advertisedUnit) && advertisedUnit > 0);
    const remaining = round2(selfRes.json.data.quota / quotaPerUnit);
    const used =
      typeof selfRes.json.data.used_quota === 'number'
        ? round2(selfRes.json.data.used_quota / quotaPerUnit)
        : null;
    const total = used !== null ? round2(remaining + used) : null;
    const pct = total && total > 0 ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100))) : null;
    return {
      ok: true,
      supported: true,
      source: 'new-api',
      currency: 'USD',
      remaining,
      used,
      total,
      remainingPercent: pct,
      unlimited: false,
      quotaPerUnit,
      estimated,
    };
  }

  return {
    ok: false,
    supported: false,
    errorCode: 'unsupported',
    error: 'Provider does not expose a public API-key balance endpoint.',
  };
}

/**
 * PackyCode / New-API per-key token usage endpoint (works directly with API Key, no System Access Token required):
 *   GET <consoleOrigin>/api/usage/token/
 *   Header: Authorization: Bearer <apiKey>
 */
export async function queryPackyTokenUsage({
  consoleUrl = PACKYCODE_CONSOLE_URL,
  apiKey = '',
  timeoutMs = 12_000,
  fetchImpl = fetch,
}) {
  const origin = getOrigin(consoleUrl || PACKYCODE_CONSOLE_URL);
  if (!origin || !apiKey) {
    return { ok: false, supported: false, errorCode: 'no_key', error: 'API Key is empty.' };
  }
  const res = await fetchJsonSafe(
    `${origin}/api/usage/token/`,
    { Authorization: `Bearer ${apiKey}` },
    { timeoutMs, fetchImpl },
  );
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      supported: true,
      status: res.status,
      errorCode: 'auth_failed',
      error: `HTTP ${res.status}`,
    };
  }
  const data = res.ok && res.json && typeof res.json === 'object' ? (res.json.data && typeof res.json.data === 'object' ? res.json.data : res.json) : null;
  const recognized =
    data &&
    ['total_available', 'total_used', 'total_granted', 'quota_limit', 'unlimited_quota'].some((k) => data[k] !== undefined);
  if (recognized) {
    const QUOTA_PER_USD = 500_000;
    const SENTINEL_UNLIMITED_QUOTA = 100_000_000 * QUOTA_PER_USD;
    const toNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
    const unlimited = data.unlimited_quota === true;
    const availRaw = toNum(data.total_available);
    const usedRaw = toNum(data.total_used);
    const grantedRaw = toNum(data.total_granted) ?? toNum(data.quota_limit);
    const isSentinel = (v) => v === null || v >= SENTINEL_UNLIMITED_QUOTA;

    const used = usedRaw !== null && !isSentinel(usedRaw) ? round2(usedRaw / QUOTA_PER_USD) : null;
    const remaining = unlimited || isSentinel(availRaw) ? null : round2(Math.max(0, availRaw) / QUOTA_PER_USD);
    const total =
      unlimited || isSentinel(grantedRaw)
        ? remaining !== null && used !== null
          ? round2(remaining + used)
          : null
        : round2(grantedRaw / QUOTA_PER_USD);
    const pct =
      !unlimited && total && total > 0 && remaining !== null
        ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100)))
        : null;

    return {
      ok: true,
      supported: true,
      source: 'packy-token',
      currency: 'USD',
      remaining,
      used,
      total,
      remainingPercent: pct,
      unlimited,
      quotaPerUnit: QUOTA_PER_USD,
    };
  }
  return {
    ok: false,
    supported: res.status !== 404,
    status: res.status,
    errorCode: res.status === 404 ? 'unsupported' : 'query_failed',
    error: res.error || `HTTP ${res.status ?? 'error'}`,
  };
}

/**
 * Official PackyCode / New-API account balance query:
 *   GET <consoleOrigin>/api/user/self
 *   Headers: Authorization: Bearer <systemAccessToken>, New-Api-User: <userId>
 */
export async function queryNewApiSystemBalance({
  consoleUrl = PACKYCODE_CONSOLE_URL,
  systemAccessToken = '',
  userId = '',
  timeoutMs = 12_000,
  fetchImpl = fetch,
}) {
  const origin = getOrigin(consoleUrl || PACKYCODE_CONSOLE_URL);
  const token = String(systemAccessToken ?? '').trim();
  const uid = String(userId ?? '').trim();
  if (!origin || !token || !uid) {
    return {
      ok: false,
      supported: true,
      errorCode: 'needs_system_token',
      error: 'System Access Token and User ID are required for console balance queries.',
      checkedAt: new Date().toISOString(),
    };
  }
  const res = await fetchJsonSafe(
    `${origin}/api/user/self`,
    {
      Authorization: `Bearer ${token}`,
      'New-Api-User': uid,
    },
    { timeoutMs, fetchImpl },
  );
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      supported: true,
      status: res.status,
      errorCode: 'auth_failed',
      error: safeShortMessage(`HTTP ${res.status}: Invalid System Access Token or User ID`, [token], 140),
      checkedAt: new Date().toISOString(),
    };
  }
  if (res.ok && res.json?.data && typeof res.json.data.quota === 'number') {
    const advertisedUnit = Number(res.json.data.quota_per_unit);
    const quotaPerUnit = Number.isFinite(advertisedUnit) && advertisedUnit > 0 ? advertisedUnit : 500_000;
    const estimated = !(Number.isFinite(advertisedUnit) && advertisedUnit > 0);
    const remaining = round2(res.json.data.quota / quotaPerUnit);
    const used =
      typeof res.json.data.used_quota === 'number'
        ? round2(res.json.data.used_quota / quotaPerUnit)
        : null;
    const total = used !== null ? round2(remaining + used) : null;
    const pct = total && total > 0 ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100))) : null;
    return {
      ok: true,
      supported: true,
      source: 'new-api-system',
      currency: 'USD',
      remaining,
      used,
      total,
      remainingPercent: pct,
      unlimited: false,
      quotaPerUnit,
      estimated,
      checkedAt: new Date().toISOString(),
      error: '',
    };
  }
  return {
    ok: false,
    supported: true,
    status: res.status,
    errorCode: 'query_failed',
    error: safeShortMessage(res.error || `HTTP ${res.status ?? 'error'} from /api/user/self`, [token], 140),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Query balance/quota for a single pay-as-you-go API key.
 */
export async function queryKeyBalance({
  providerId = '',
  templateId = '',
  baseUrl = '',
  consoleUrl = '',
  apiKey = '',
  timeoutMs = 12_000,
  fetchImpl = fetch,
}) {
  if (!apiKey) {
    return { ok: false, supported: false, errorCode: 'no_key', error: 'No API Key configured.' };
  }
  const origin = getOrigin(baseUrl);
  if (!origin) {
    return { ok: false, supported: false, errorCode: 'no_url', error: 'Base URL is empty.' };
  }

  const opts = { timeoutMs, fetchImpl };
  const isPacky = isPackyCodeProvider({ id: providerId, templateId }, baseUrl);

  let result;
  if (/api\.deepseek\.com/u.test(origin) || (templateId === 'deepseek' && !/fan|packy|openrouter/u.test(origin))) {
    result = await queryDeepSeekBalance(origin, apiKey, opts);
  } else if (/openrouter\.ai/u.test(origin) || templateId === 'openrouter') {
    result = await queryOpenRouterBalance(baseUrl, apiKey, opts);
  } else if (/api\.moonshot\.(?:cn|ai)/u.test(origin) || templateId === 'moonshot' || templateId === 'kimi-coding') {
    result = await queryMoonshotBalance(baseUrl, apiKey, opts);
  } else if (/api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com/u.test(origin)) {
    // Official OpenAI / Anthropic / Google Gemini API keys cannot query account billing via public REST
    result = {
      ok: false,
      supported: false,
      errorCode: 'unsupported',
      error: 'Official API keys do not expose balance queries; check provider dashboard.',
    };
  } else if (isPacky) {
    // PackyCode supports per-key balance directly with API Key via console `/api/usage/token/`,
    // with automatic fallback to gateway `/v1/dashboard/billing/subscription` + `/usage`.
    result = await queryPackyTokenUsage({
      consoleUrl: consoleUrl || PACKYCODE_CONSOLE_URL,
      apiKey,
      timeoutMs,
      fetchImpl,
    });
    if (!result.ok && result.errorCode !== 'auth_failed') {
      const relayRes = await queryRelayBillingBalance(origin, apiKey, opts);
      if (relayRes.ok || relayRes.errorCode === 'auth_failed') {
        result = relayRes;
      }
    }
  } else {
    // New-API, One-API, and custom relays
    result = await queryRelayBillingBalance(origin, apiKey, opts);
  }

  return {
    ...result,
    checkedAt: new Date().toISOString(),
    error: result.error ? safeShortMessage(result.error, [apiKey], 140) : '',
  };
}

/**
 * Persistent TTL cache of queried provider/key balances (and optional agyQuota snapshot).
 * Stored in `${PLUGIN_DATA}/quota-cache.json` (zero secrets, never exported in config backups).
 */
export class ProviderBalanceCache {
  constructor({ cacheFilePath = '' } = {}) {
    this.cacheFilePath = cacheFilePath;
    this.byProvider = new Map(); // providerId -> { providerId, name, checkedAt, checkedAtMs, keys, summary, ... }
    this.agyQuota = null;
    this.opencodeQuota = null;
    this.inFlight = new Map(); // providerId -> Promise
    this._saveQueue = Promise.resolve();
  }

  async init() {
    if (!this.cacheFilePath || !existsSync(this.cacheFilePath)) return;
    try {
      const raw = JSON.parse(await readFile(this.cacheFilePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (raw.agyQuota && typeof raw.agyQuota === 'object') {
          this.agyQuota = raw.agyQuota;
        }
        if (raw.opencodeQuota && typeof raw.opencodeQuota === 'object') {
          this.opencodeQuota = raw.opencodeQuota;
        }
        if (raw.providerQuotas && typeof raw.providerQuotas === 'object') {
          for (const [pid, rec] of Object.entries(raw.providerQuotas)) {
            if (rec && typeof rec === 'object') {
              const ms = Number(rec.checkedAtMs) || (rec.checkedAt ? Date.parse(rec.checkedAt) : 0);
              this.byProvider.set(pid, { ...rec, checkedAtMs: Number.isFinite(ms) ? ms : 0 });
            }
          }
        }
      }
    } catch {
      // ignore corrupted cache file; will rebuild naturally
    }
  }

  getAgyQuotaSnapshot() {
    return this.agyQuota;
  }

  setAgyQuotaSnapshot(snapshot) {
    this.agyQuota = snapshot || null;
    this._schedulePersist();
  }

  getOpencodeQuotaSnapshot() {
    return this.opencodeQuota;
  }

  setOpencodeQuotaSnapshot(snapshot) {
    this.opencodeQuota = snapshot || null;
    this._schedulePersist();
  }

  _schedulePersist() {
    if (!this.cacheFilePath) return;
    const payload = {
      schemaVersion: 1,
      agyQuota: this.agyQuota,
      opencodeQuota: this.opencodeQuota,
      providerQuotas: this.getAll(),
    };
    this._saveQueue = this._saveQueue
      .then(() => writeCacheAtomic(this.cacheFilePath, payload))
      .catch(() => {});
  }

  async flush() {
    await this._saveQueue;
  }

  getAll() {
    const out = {};
    for (const [pid, val] of this.byProvider.entries()) {
      out[pid] = val;
    }
    return out;
  }

  deleteProvider(providerId) {
    if (this.byProvider.delete(providerId)) {
      this._schedulePersist();
    }
  }

  clear() {
    this.byProvider.clear();
    this._schedulePersist();
  }

  _isCacheFresh(existing, { forceRefresh = false, ttlSec = DEFAULT_BALANCE_TTL_SEC, now = Date.now() } = {}) {
    if (!existing) return false;
    const ageMs = now - (existing.checkedAtMs || (existing.checkedAt ? Date.parse(existing.checkedAt) : 0));
    if (!Number.isFinite(ageMs) || ageMs < 0) return false;

    if (forceRefresh) {
      // Gentle burst guard prevents accidental rapid double-clicking from triggering provider rate limits
      return ageMs < MANUAL_BURST_GUARD_SEC * 1000;
    }
    const effectiveTtlSec =
      existing.errorCode === 'unsupported' ? Math.max(ttlSec, UNSUPPORTED_CACHE_TTL_SEC) : ttlSec;
    return ageMs < effectiveTtlSec * 1000;
  }

  async refreshProvider({
    provider,
    baseUrl,
    keyEntries = [],
    balanceAuth = null,
    forceRefresh = false,
    ttlSec = DEFAULT_BALANCE_TTL_SEC,
    fetchImpl = fetch,
    now = Date.now(),
  }) {
    const isPacky = isPackyCodeProvider(provider, baseUrl);
    const hasSystemAuth = Boolean(
      balanceAuth?.systemAccessToken && String(balanceAuth?.userId ?? '').trim(),
    );

    // PackyCode / New-API console balance mode: uses System Access Token + New-Api-User against console origin
    // (does not require probing API keys on cf.api.fan / slb-v1.api.fan, which PackyCode docs explicitly forbid/do not support).
    if (hasSystemAuth) {
      const existing = this.byProvider.get(provider.id);
      if (
        existing &&
        existing.source === 'new-api-system' &&
        existing.errorCode !== 'no_key' &&
        existing.errorCode !== 'needs_system_token' &&
        this._isCacheFresh(existing, { forceRefresh, ttlSec, now })
      ) {
        return existing;
      }
      if (this.inFlight.has(provider.id)) {
        return this.inFlight.get(provider.id);
      }
      const promise = (async () => {
        const bal = await queryNewApiSystemBalance({
          consoleUrl: balanceAuth.consoleUrl || provider.consoleUrl || PACKYCODE_CONSOLE_URL,
          systemAccessToken: balanceAuth.systemAccessToken,
          userId: balanceAuth.userId,
          fetchImpl,
        });
        const checkedAtMs = Date.now();
        const record = {
          providerId: provider.id,
          name: provider.name,
          checkedAt: new Date(checkedAtMs).toISOString(),
          checkedAtMs,
          ok: Boolean(bal.ok),
          supported: true,
          source: bal.source || 'new-api-system',
          errorCode: bal.ok ? '' : bal.errorCode || 'query_failed',
          error: bal.ok ? '' : bal.error || '',
          keys: { account: { ...bal, label: 'Account' } },
          summary: bal.ok
            ? {
                currency: bal.currency || 'USD',
                remaining: bal.remaining,
                used: bal.used,
                total: bal.total,
                remainingPercent: bal.remainingPercent,
                unlimited: Boolean(bal.unlimited),
                queriedKeys: 1,
                accountScoped: true,
              }
            : null,
        };
        this.byProvider.set(provider.id, record);
        this._schedulePersist();
        return record;
      })();
      this.inFlight.set(provider.id, promise);
      try {
        return await promise;
      } finally {
        this.inFlight.delete(provider.id);
      }
    }

    const activeKeys = (keyEntries || []).filter((k) => k.enabled !== false && k.secret);
    if (activeKeys.length === 0) {
      const empty = {
        providerId: provider.id,
        name: provider.name,
        checkedAt: new Date(now).toISOString(),
        checkedAtMs: now,
        ok: false,
        supported: true,
        errorCode: 'no_key',
        keys: {},
        summary: null,
      };
      this.byProvider.set(provider.id, empty);
      this._schedulePersist();
      return empty;
    }

    const existing = this.byProvider.get(provider.id);
    if (
      existing &&
      existing.errorCode !== 'no_key' &&
      existing.errorCode !== 'needs_system_token' &&
      this._isCacheFresh(existing, { forceRefresh, ttlSec, now })
    ) {
      return existing;
    }

    if (this.inFlight.has(provider.id)) {
      return this.inFlight.get(provider.id);
    }

    const promise = (async () => {
      // Query up to 6 keys concurrently (bounded)
      const keysMap = {};
      const limited = activeKeys.slice(0, 6);
      const settled = await Promise.all(
        limited.map(async (k) => {
          const bal = await queryKeyBalance({
            providerId: provider.id,
            templateId: provider.templateId,
            baseUrl,
            consoleUrl: balanceAuth?.consoleUrl || provider.consoleUrl || '',
            apiKey: k.secret,
            fetchImpl,
          });
          return { keyId: k.id, label: k.label, bal };
        }),
      );

      let okCount = 0;
      let supported = false;
      let currency = 'USD';
      let remainingSum = 0;
      let hasRemaining = false;
      let usedSum = 0;
      let hasUsed = false;
      let totalSum = 0;
      let hasTotal = false;
      let anyUnlimited = false;
      let firstError = '';
      let firstErrorCode = '';

      for (const { keyId, label, bal } of settled) {
        keysMap[keyId] = { ...bal, label };
        if (bal.supported) supported = true;
        if (bal.ok) {
          okCount++;
          currency = bal.currency || currency;
          if (bal.unlimited) anyUnlimited = true;
          if (typeof bal.remaining === 'number') {
            remainingSum += bal.remaining;
            hasRemaining = true;
          }
          if (typeof bal.used === 'number') {
            usedSum += bal.used;
            hasUsed = true;
          }
          if (typeof bal.total === 'number') {
            totalSum += bal.total;
            hasTotal = true;
          }
        } else if (!firstError) {
          firstError = bal.error || '';
          firstErrorCode = bal.errorCode || '';
        }
      }

      const total = hasTotal ? round2(totalSum) : null;
      const remaining = hasRemaining ? round2(remainingSum) : null;
      const used = hasUsed ? round2(usedSum) : null;
      const remainingPercent =
        !anyUnlimited && total && total > 0 && remaining !== null
          ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100)))
          : null;

      const checkedAtMs = Date.now();
      const record = {
        providerId: provider.id,
        name: provider.name,
        checkedAt: new Date(checkedAtMs).toISOString(),
        checkedAtMs,
        ok: okCount > 0,
        supported,
        errorCode: okCount > 0 ? '' : firstErrorCode || (supported ? 'query_failed' : 'unsupported'),
        error: okCount > 0 ? '' : firstError,
        keys: keysMap,
        summary:
          okCount > 0
            ? {
                currency,
                remaining,
                used,
                total,
                remainingPercent,
                unlimited: anyUnlimited,
                queriedKeys: okCount,
              }
            : null,
      };
      this.byProvider.set(provider.id, record);
      this._schedulePersist();
      return record;
    })();

    this.inFlight.set(provider.id, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(provider.id);
    }
  }
}
