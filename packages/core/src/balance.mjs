/**
 * Multi-provider balance & quota query engine for pay-as-you-go API channels.
 *
 * Supported protocols (all read-only):
 *   1. DeepSeek Official:    GET <origin>/user/balance
 *   2. OpenRouter:           GET <base>/auth/key  (fallback <base>/credits)
 *   3. Moonshot / Kimi:      GET <origin>/v1/users/me/balance
 *   4. Kimi Coding:          GET <origin>/coding/v1/usages (weekly & 5h window limits)
 *   5. MiniMax Token Plan:   GET <origin>/v1/token_plan/remains (fallback /v1/api/openplatform/coding_plan/remains)
 *   6. PackyCode / New-API / One-API compatible gateways:
 *        - Console System Token + `New-Api-User`: GET <consoleOrigin>/api/user/self
 *        - PackyCode direct per-key usage:        GET <consoleOrigin>/api/usage/token/
 *        - Gateway billing fallback:              GET <origin>/v1/dashboard/billing/subscription + /usage
 *        - Legacy fallback:                       GET <origin>/api/user/self (divides raw quota units by 500,000 USD)
 *
 * For providers without a public key-scoped balance API (e.g. OpenAI / Anthropic / Gemini),
 * returns `{ ok: false, supported: false, errorCode: 'unsupported' }` gracefully.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { normalizeBaseUrl } from './catalog.mjs';
import { fetchWithRetry, formatNetworkError, isRetryableHttpStatus } from './net-retry.mjs';
import {
  firstNonEmptyPackyGroups,
  getKeyEffectivePackyGroups,
  getPackyGroupCompliance,
  isPackyCodeProvider,
  normalizePackyGroupList,
  PACKYCODE_CONSOLE_URL,
} from './packycode.mjs';
import { safeShortMessage } from './redactor.mjs';
import {
  extractDeepErrorCode,
  extractDeepErrorMessage,
  extractDeepErrorStatus,
  extractDeepErrorType,
  extractErrorArrayText,
  firstMeaningfulText,
  firstNonEmptyString,
  hasMeaningfulErrorValue,
  meaningfulErrorType,
  safeJsonStringify,
} from './runners/base.mjs';
import { parseSafeHttpUrl } from './store.mjs';

export const DEFAULT_BALANCE_TTL_SEC = 300; // 5 minutes anti-risk-control cache
export const UNSUPPORTED_CACHE_TTL_SEC = 24 * 3600; // 24 hours for unsupported endpoints
export const MANUAL_BURST_GUARD_SEC = 10; // Prevent accidental rapid double-click spam
export const BALANCE_HOST_CONCURRENCY = 2; // Max concurrent balance requests per target host
export const BALANCE_HOST_BATCH_DELAY_MS = 250; // Pause between same-host batches
export const SHARED_CREDENTIAL_CACHE_TTL_MS = MANUAL_BURST_GUARD_SEC * 1000;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const AUTH_FAILURE_MSG_RE =
  /\b(?:auth(?:entication|orization)?[\s_-]*(?:failed|error|required|invalid|denied)|auth(?:entication)?[\s_-]+credentials[\s_-]+were[\s_-]+not[\s_-]+provided|missing[\s_-]+(?:api[\s_-]*key|authorization[\s_-]+header)|incorrect[\s_-]+api[\s_-]*key|bad[\s_-]+credentials?|expired[\s_-]+(?:api[\s_-]*)?(?:key|token|credentials?)|unauthorized|forbidden|access[\s_-]+denied|permission[\s_-]+denied|invalid[\s_-]+(?:authentication|(?:(?:api|access|auth|bearer|session)[\s_-]*)?(?:key|token|credentials?|user))|no[\s_-]+auth[\s_-]+credentials|authentication[\s_-]+token[\s_-]+is[\s_-]+not|(?:api[\s_-]*)?(?:key|token|session)[\s_-]*(?:(?:has|is)[\s_-]*)?(?:invalid|not[\s_-]+valid|expired|revoked|disabled|not[\s_-]+found|missing)|not[\s_-]+authenticated|unauthenticated|login[\s_-]+(?:required|expired))\b/iu;

function classifyBalanceHttp200ErrorCode(json, errText) {
  const envCode = extractDeepErrorStatus(json);
  if (envCode === 401 || envCode === 403 || AUTH_FAILURE_MSG_RE.test(errText)) return 'auth_failed';
  if (envCode === 429) return 'rate_limited';
  return 'query_failed';
}

function resolveBalanceHttp200Status(json, fallbackStatus = 200) {
  const envCode = extractDeepErrorStatus(json);
  return envCode !== null && envCode >= 400 ? envCode : fallbackStatus;
}

function extractBalanceHttp200Error(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return '';
  const statusStr = String(json.status ?? '').trim().toLowerCase();
  const envHttpStatus = extractDeepErrorStatus(json);
  const hasFailedEnvHttp = envHttpStatus !== null && envHttpStatus >= 400;
  const isErr =
    json.ok === false ||
    json.success === false ||
    json.code === false ||
    json.status === false ||
    hasFailedEnvHttp ||
    statusStr === 'error' ||
    statusStr === 'failed' ||
    hasMeaningfulErrorValue(json.error) ||
    hasMeaningfulErrorValue(json.errors);
  if (!isErr) return '';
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
    (hasFailedEnvHttp ? `HTTP ${envHttpStatus}` : '') ||
    (typeof json.error === 'number' && Number.isFinite(json.error) && json.error !== 0 ? String(json.error) : '') ||
    safeJsonStringify(hasMeaningfulErrorValue(json.error) ? json.error : json) ||
    'Balance query returned an error.'
  );
}

function toFiniteNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function isNonNegativeFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function toNonNegativeFinite(value) {
  const n = toFiniteNumber(value);
  return n !== null && n >= 0 ? n : null;
}

function parseFiniteMs(rec) {
  const n = Number(rec?.checkedAtMs);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = rec?.checkedAt ? Date.parse(rec.checkedAt) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function stripUrlQueryAndHash(urlStr) {
  if (!urlStr) return '';
  try {
    const u = new URL(urlStr);
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/+$/u, '');
  } catch {
    return urlStr.replace(/[?#].*$/u, '').replace(/\/+$/u, '');
  }
}

function hashCredential(raw) {
  return createHash('sha256').update(String(raw ?? '')).digest('hex').slice(0, 16);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function writeCacheAtomic(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await rename(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') break;
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
    }
  }
  await unlink(tmp).catch(() => {});
  throw lastErr;
}

function round2(n) {
  if (!Number.isFinite(n)) return null;
  const scaled = n * 100;
  if (!Number.isFinite(scaled)) return null;
  return Math.round(scaled) / 100;
}

function stripSingleTrailingDot(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h.endsWith('..') ? h : h.replace(/\.$/u, '');
}

function getOrigin(baseUrl) {
  const parsed = parseSafeHttpUrl(baseUrl);
  if (!parsed) return '';
  const hostNoDot = stripSingleTrailingDot(parsed.hostname);
  const portPart = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol}//${hostNoDot}${portPart}`;
}

function formatDateYmd(date) {
  return date.toISOString().slice(0, 10);
}

async function fetchJsonSafe(url, headers, { timeoutMs = 12_000, fetchImpl = fetch } = {}) {
  try {
    const { response: res, data } = await fetchWithRetry(url, {
      fetchImpl,
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      redirect: 'error',
      timeoutMs,
      maxRetries: 1,
      readBody: 'text',
      // Never amplify HTTP 429 during read-only balance checks
      shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
    });
    const text = typeof data === 'string' ? data : '';
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON response (e.g. HTML 404 page)
    }
    let retryAfterMs = 0;
    if (res.status === 429) {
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
    }
    return { ok: res.ok, status: res.status, json, text, networkError: false, ...(retryAfterMs > 0 ? { retryAfterMs } : {}) };
  } catch (err) {
    return { ok: false, status: null, json: null, text: '', networkError: true, error: formatNetworkError(err) };
  }
}

async function queryDeepSeekBalance(origin, apiKey, opts) {
  const res = await fetchJsonSafe(`${origin}/user/balance`, { Authorization: `Bearer ${apiKey}` }, opts);
  if (res.networkError) {
    return { ok: false, supported: true, status: null, errorCode: 'network_error', error: res.error || 'Network error' };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, supported: true, status: res.status, errorCode: 'auth_failed', error: res.error || `HTTP ${res.status}` };
  }
  if (res.status === 429) {
    return {
      ok: false,
      supported: true,
      status: 429,
      ...(res.retryAfterMs > 0 ? { retryAfterMs: res.retryAfterMs } : {}),
      errorCode: 'rate_limited',
      error: res.error || 'HTTP 429: Rate limited',
    };
  }
  if (!res.ok || !res.json) {
    return { ok: false, supported: res.status !== 404, status: res.status, error: res.error || `HTTP ${res.status}` };
  }
  const dsErr = extractBalanceHttp200Error(res.json);
  if (dsErr) {
    return {
      ok: false,
      supported: true,
      status: resolveBalanceHttp200Status(res.json, res.status),
      errorCode: classifyBalanceHttp200ErrorCode(res.json, dsErr),
      error: safeShortMessage(dsErr, [apiKey], 140),
    };
  }
  const infos = Array.isArray(res.json.balance_infos) ? res.json.balance_infos : [];
  const primary =
    infos.find((b) => b && typeof b === 'object' && b.currency === 'CNY') ||
    infos.find((b) => b && typeof b === 'object');
  if (!primary) {
    return { ok: false, supported: false, errorCode: 'unsupported', error: 'No balance_infos returned' };
  }
  const rawBal = toFiniteNumber(primary.total_balance);
  if (rawBal === null) {
    return { ok: false, supported: true, errorCode: 'query_failed', error: 'Missing or invalid total_balance value' };
  }
  const remaining = round2(rawBal);
  if (remaining === null) {
    return { ok: false, supported: true, errorCode: 'query_failed', error: 'Balance numeric value overflow.' };
  }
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
  const base = stripUrlQueryAndHash(normalizeBaseUrl(baseUrl, 'chat'));
  if (!base) {
    return { ok: false, supported: false, errorCode: 'no_url', error: 'Base URL is invalid or empty.' };
  }
  const res = await fetchJsonSafe(`${base}/auth/key`, { Authorization: `Bearer ${apiKey}` }, opts);
  const orKeyErr = res.ok ? extractBalanceHttp200Error(res.json) : '';
  if (orKeyErr) {
    return {
      ok: false,
      supported: true,
      status: resolveBalanceHttp200Status(res.json, res.status),
      errorCode: classifyBalanceHttp200ErrorCode(res.json, orKeyErr),
      error: safeShortMessage(orKeyErr, [apiKey], 140),
    };
  }
  const orKeyData = res.ok && res.json?.data && typeof res.json.data === 'object' && !Array.isArray(res.json.data)
    ? res.json.data
    : null;
  const hasOrKeyFields = Boolean(
    orKeyData &&
      ('limit' in orKeyData ||
        'limit_remaining' in orKeyData ||
        'usage' in orKeyData ||
        'label' in orKeyData ||
        'is_free_tier' in orKeyData ||
        'rate_limit' in orKeyData),
  );
  if (hasOrKeyFields) {
    const d = orKeyData;
    const rawLimit = d.limit;
    const limitNum = rawLimit === null || rawLimit === undefined ? null : toNonNegativeFinite(rawLimit);
    const hasInvalidLimit = rawLimit !== null && rawLimit !== undefined && limitNum === null;
    const rawUsed = d.usage;
    const usedNum = rawUsed === null || rawUsed === undefined ? null : toNonNegativeFinite(rawUsed);
    const hasInvalidUsed = rawUsed !== null && rawUsed !== undefined && usedNum === null;
    const rawRem = d.limit_remaining;
    const remNum = rawRem === null || rawRem === undefined ? null : toNonNegativeFinite(rawRem);
    const hasInvalidRem = rawRem !== null && rawRem !== undefined && remNum === null;
    if (hasInvalidLimit || hasInvalidUsed || hasInvalidRem) {
      return {
        ok: false,
        supported: true,
        status: res.status,
        errorCode: 'query_failed',
        error: 'Invalid negative or non-finite balance data from OpenRouter.',
      };
    }
    const limit = limitNum !== null ? round2(limitNum) : null;
    const used = usedNum !== null ? round2(usedNum) : 0;
    const remaining =
      remNum !== null
        ? round2(remNum)
        : limit !== null
          ? round2(Math.max(0, limit - used))
          : null;
    if ((limitNum !== null && limit === null) || (usedNum !== null && used === null) || (remNum !== null && remaining === null)) {
      return {
        ok: false,
        supported: true,
        status: res.status,
        errorCode: 'query_failed',
        error: 'Balance numeric value overflow.',
      };
    }
    const pct = limit !== null && limit > 0 && remaining !== null ? Math.max(0, Math.min(100, Math.round((remaining / limit) * 100))) : null;
    if (limit === null) {
      // Per-key cap is unset; try account-wide `/credits` (works for personal/admin keys, 403 for scoped keys).
      const cr = await fetchJsonSafe(`${base}/credits`, { Authorization: `Bearer ${apiKey}` }, opts);
      if (!cr.ok && cr.status === 429) {
        return {
          ok: false,
          supported: true,
          status: 429,
          ...(cr.retryAfterMs > 0 ? { retryAfterMs: cr.retryAfterMs } : {}),
          errorCode: 'rate_limited',
          error: cr.error || 'HTTP 429: Rate limited',
        };
      }
      const cr200Err = cr.ok ? extractBalanceHttp200Error(cr.json) : '';
      if (cr200Err) {
        return {
          ok: false,
          supported: true,
          status: resolveBalanceHttp200Status(cr.json, cr.status),
          errorCode: classifyBalanceHttp200ErrorCode(cr.json, cr200Err),
          error: safeShortMessage(cr200Err, [apiKey], 140),
        };
      }
      if (cr.ok && cr.json?.data && typeof cr.json.data === 'object') {
        const rawCrTotal = cr.json.data.total_credits;
        const rawCrUsed = cr.json.data.total_usage;
        const rawCrTotalNum = toFiniteNumber(rawCrTotal);
        const rawCrUsedNum = toFiniteNumber(rawCrUsed);
        if (
          (rawCrTotalNum !== null && rawCrTotalNum < 0) ||
          (rawCrUsedNum !== null && rawCrUsedNum < 0)
        ) {
          return {
            ok: false,
            supported: true,
            status: cr.status,
            errorCode: 'query_failed',
            error: 'Invalid negative credits data from OpenRouter.',
          };
        }
        const totalNum = toNonNegativeFinite(rawCrTotal);
        const crUsedNum = toNonNegativeFinite(rawCrUsed);
        if (totalNum !== null && !(rawCrUsed !== undefined && rawCrUsed !== null && crUsedNum === null)) {
          const total = round2(totalNum);
          const crUsed = crUsedNum !== null ? round2(crUsedNum) : 0;
          const crRem = total !== null && crUsed !== null ? round2(Math.max(0, total - crUsed)) : null;
          if (total === null || crUsed === null || crRem === null) {
            return {
              ok: false,
              supported: true,
              status: cr.status,
              errorCode: 'query_failed',
              error: 'Balance numeric value overflow.',
            };
          }
          const crPct = total > 0 ? Math.max(0, Math.min(100, Math.round((crRem / total) * 100))) : null;
          return {
            ok: true,
            supported: true,
            source: 'openrouter',
            currency: 'USD',
            remaining: crRem,
            used: crUsed,
            total,
            remainingPercent: crPct,
            unlimited: false,
            accountScoped: true,
          };
        }
      }
    }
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
  if (res.networkError) {
    return { ok: false, supported: true, status: null, errorCode: 'network_error', error: res.error || 'Network error' };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, supported: true, status: res.status, errorCode: 'auth_failed', error: res.error || `HTTP ${res.status}` };
  }
  if (res.status === 429) {
    return {
      ok: false,
      supported: true,
      status: 429,
      ...(res.retryAfterMs > 0 ? { retryAfterMs: res.retryAfterMs } : {}),
      errorCode: 'rate_limited',
      error: res.error || 'HTTP 429: Rate limited',
    };
  }
  const cr = await fetchJsonSafe(`${base}/credits`, { Authorization: `Bearer ${apiKey}` }, opts);
  if (cr.networkError) {
    return { ok: false, supported: true, status: null, errorCode: 'network_error', error: cr.error || 'Network error' };
  }
  if (cr.status === 401 || cr.status === 403) {
    return { ok: false, supported: true, status: cr.status, errorCode: 'auth_failed', error: cr.error || `HTTP ${cr.status}` };
  }
  if (cr.status === 429) {
    return {
      ok: false,
      supported: true,
      status: 429,
      ...(cr.retryAfterMs > 0 ? { retryAfterMs: cr.retryAfterMs } : {}),
      errorCode: 'rate_limited',
      error: cr.error || 'HTTP 429: Rate limited',
    };
  }
  const orAuthErr = res.ok ? extractBalanceHttp200Error(res.json) : '';
  const orCrErr = cr.ok ? extractBalanceHttp200Error(cr.json) : '';
  if (orAuthErr || orCrErr) {
    const msg = orAuthErr || orCrErr;
    return {
      ok: false,
      supported: true,
      status: orAuthErr ? resolveBalanceHttp200Status(res.json, res.status) : resolveBalanceHttp200Status(cr.json, cr.status),
      errorCode: classifyBalanceHttp200ErrorCode(orAuthErr ? res.json : cr.json, msg),
      error: safeShortMessage(msg, [apiKey], 140),
    };
  }
  if (cr.ok && cr.json?.data && typeof cr.json.data === 'object') {
    const rawCrTotalNum = toFiniteNumber(cr.json.data.total_credits);
    const rawCrUsedNum = toFiniteNumber(cr.json.data.total_usage);
    if (
      (rawCrTotalNum !== null && rawCrTotalNum < 0) ||
      (rawCrUsedNum !== null && rawCrUsedNum < 0)
    ) {
      return {
        ok: false,
        supported: true,
        status: cr.status,
        errorCode: 'query_failed',
        error: 'Invalid negative credits data from OpenRouter.',
      };
    }
    const totalNum = toNonNegativeFinite(cr.json.data.total_credits);
    const usedNum = toNonNegativeFinite(cr.json.data.total_usage);
    if (totalNum !== null && !(cr.json.data.total_usage !== undefined && cr.json.data.total_usage !== null && usedNum === null)) {
      const total = round2(totalNum);
      const used = usedNum !== null ? round2(usedNum) : 0;
      const remaining = total !== null && used !== null ? round2(Math.max(0, total - used)) : null;
      if (total === null || used === null || remaining === null) {
        return {
          ok: false,
          supported: true,
          status: cr.status,
          errorCode: 'query_failed',
          error: 'Balance numeric value overflow.',
        };
      }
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
        accountScoped: true,
      };
    }
  }
  if (cr.status && cr.status >= 500) {
    return {
      ok: false,
      supported: true,
      status: cr.status,
      errorCode: 'server_error',
      error: cr.error || `HTTP ${cr.status}`,
    };
  }
  if (res.status === 404 && cr.ok) {
    return {
      ok: false,
      supported: true,
      status: cr.status,
      errorCode: 'query_failed',
      error: 'Unexpected OpenRouter credits response format.',
    };
  }
  if (res.status === 404 && cr.status && cr.status !== 404 && cr.status !== 405) {
    return {
      ok: false,
      supported: true,
      status: cr.status,
      errorCode: 'query_failed',
      error: cr.error || `HTTP ${cr.status}`,
    };
  }
  return { ok: false, supported: res.status !== 404, status: res.status, error: res.error || `HTTP ${res.status}` };
}

async function queryMoonshotBalance(baseUrl, apiKey, opts) {
  const origin = getOrigin(baseUrl);
  if (!origin) {
    return { ok: false, supported: false, errorCode: 'no_url', error: 'Base URL is empty.' };
  }
  const res = await fetchJsonSafe(`${origin}/v1/users/me/balance`, { Authorization: `Bearer ${apiKey}` }, opts);
  if (res.networkError) {
    return { ok: false, supported: true, status: null, errorCode: 'network_error', error: res.error || 'Network error' };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, supported: true, status: res.status, errorCode: 'auth_failed', error: res.error || `HTTP ${res.status}` };
  }
  if (res.status === 429) {
    return {
      ok: false,
      supported: true,
      status: 429,
      ...(res.retryAfterMs > 0 ? { retryAfterMs: res.retryAfterMs } : {}),
      errorCode: 'rate_limited',
      error: res.error || 'HTTP 429: Rate limited',
    };
  }
  const msTopErr = res.ok ? extractBalanceHttp200Error(res.json) : '';
  if (msTopErr) {
    return {
      ok: false,
      supported: true,
      status: resolveBalanceHttp200Status(res.json, res.status),
      errorCode: classifyBalanceHttp200ErrorCode(res.json, msTopErr),
      error: safeShortMessage(msTopErr, [apiKey], 140),
    };
  }
  if (!res.ok || !res.json?.data || typeof res.json.data !== 'object') {
    return { ok: false, supported: res.status !== 404, status: res.status, error: res.error || `HTTP ${res.status}` };
  }
  const d = res.json.data;
  const balNum = toFiniteNumber(d.available_balance);
  if (balNum === null) {
    return { ok: false, supported: true, errorCode: 'query_failed', error: 'Missing or invalid available_balance' };
  }
  const remaining = round2(balNum);
  if (remaining === null) {
    return { ok: false, supported: true, errorCode: 'query_failed', error: 'Balance numeric value overflow.' };
  }
  // Classify currency by parsed URL hostname only (`.ai` TLD -> USD, `.cn` -> CNY) so a custom
  // path like `/foo.ai/v1` can never misclassify a moonshot.cn account as USD.
  let currency = 'CNY';
  try {
    currency = /\.ai$/iu.test(normalizeHostname(origin)) ? 'USD' : 'CNY';
  } catch {
    // Unparseable origin keeps the CNY default.
  }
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

/**
 * Official Kimi Code (Kimi for Coding) membership quota query:
 *   GET https://api.kimi.com/coding/v1/usages (or https://api.kimi.ai/coding/v1/usages)
 * Returns normalized percentage quotas (`usage.limit/used/remaining` and rolling `limits[]`).
 */
async function queryKimiCodingUsage(baseUrl, apiKey, opts) {
  const origin = getOrigin(baseUrl);
  if (!origin) {
    return { ok: false, supported: false, errorCode: 'no_url', error: 'Base URL is empty.' };
  }
  const res = await fetchJsonSafe(`${origin}/coding/v1/usages`, { Authorization: `Bearer ${apiKey}` }, opts);
  if (res.networkError) {
    return { ok: false, supported: true, status: null, errorCode: 'network_error', error: res.error || 'Network error' };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, supported: true, status: res.status, errorCode: 'auth_failed', error: `HTTP ${res.status}` };
  }
  if (res.status === 429) {
    return {
      ok: false,
      supported: true,
      status: 429,
      ...(res.retryAfterMs > 0 ? { retryAfterMs: res.retryAfterMs } : {}),
      errorCode: 'rate_limited',
      error: res.error || 'HTTP 429: Rate limited',
    };
  }
  const kimiErr = res.ok ? extractBalanceHttp200Error(res.json) : '';
  if (kimiErr) {
    return {
      ok: false,
      supported: true,
      status: resolveBalanceHttp200Status(res.json, res.status),
      errorCode: classifyBalanceHttp200ErrorCode(res.json, kimiErr),
      error: safeShortMessage(kimiErr, [apiKey], 140),
    };
  }
  const u = res.ok && res.json?.usage && typeof res.json.usage === 'object' ? res.json.usage : null;
  if (!u) {
    return { ok: false, supported: res.status !== 404, status: res.status, error: res.error || `HTTP ${res.status}` };
  }
  const limitNum = toFiniteNumber(u.limit);
  const usedNum = toFiniteNumber(u.used);
  const remNum = toFiniteNumber(u.remaining);
  if (remNum === null && (limitNum === null || usedNum === null)) {
    return {
      ok: false,
      supported: true,
      status: res.status,
      errorCode: 'query_failed',
      error: 'Missing or invalid usage fields',
    };
  }
  if ((usedNum !== null && usedNum < 0) || (remNum !== null && remNum < 0)) {
    return {
      ok: false,
      supported: true,
      status: res.status,
      errorCode: 'query_failed',
      error: 'Invalid negative usage value from Kimi Coding.',
    };
  }
  if (limitNum !== null && limitNum < 0) {
    return {
      ok: false,
      supported: true,
      status: res.status,
      errorCode: 'query_failed',
      error: 'Invalid negative limit value from Kimi Coding.',
    };
  }
  if (limitNum !== null && limitNum === 0) {
    return {
      ok: true,
      supported: true,
      source: 'kimi-coding',
      currency: '%',
      remaining: 0,
      used: 100,
      total: 100,
      remainingPercent: 0,
      unlimited: false,
    };
  }
  const total = limitNum !== null ? round2(limitNum) : 100;
  const remainingRaw =
    remNum !== null
      ? Math.max(0, remNum)
      : Math.max(0, (limitNum ?? 100) - usedNum);
  const denom = limitNum !== null ? limitNum : 100;
  const pct = Math.max(0, Math.min(100, Math.round((remainingRaw / denom) * 100)));
  const normalizedRem = pct;
  const normalizedUsed = round2(Math.max(0, 100 - normalizedRem));
  return {
    ok: true,
    supported: true,
    source: 'kimi-coding',
    currency: '%',
    remaining: normalizedRem,
    used: normalizedUsed,
    total: 100,
    remainingPercent: pct,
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
  let transientStatus = null;
  const subPaths = ['/v1/dashboard/billing/subscription', '/dashboard/billing/subscription'];
  for (const subPath of subPaths) {
    const subRes = await fetchJsonSafe(`${origin}${subPath}`, auth, opts);
    const subErr = subRes.ok ? extractBalanceHttp200Error(subRes.json) : '';
    if (subErr) {
      return {
        ok: false,
        supported: true,
        status: resolveBalanceHttp200Status(subRes.json, subRes.status),
        errorCode: classifyBalanceHttp200ErrorCode(subRes.json, subErr),
        error: safeShortMessage(subErr, [apiKey], 140),
      };
    }
    const hardLimitUsd = toNonNegativeFinite(subRes.json?.hard_limit_usd);
    if (subRes.ok && subRes.json && hardLimitUsd !== null) {
      const total = round2(hardLimitUsd);
      if (total === null) {
        return {
          ok: false,
          supported: true,
          status: subRes.status,
          errorCode: 'query_failed',
          error: 'Balance numeric value overflow.',
        };
      }
      const usagePath = subPath.replace('/subscription', '/usage');
      const usageRes = await fetchJsonSafe(`${origin}${usagePath}?${rangeQs}`, auth, opts);
      if (usageRes.status === 429) {
        return {
          ok: false,
          supported: true,
          status: 429,
          ...(usageRes.retryAfterMs > 0 ? { retryAfterMs: usageRes.retryAfterMs } : {}),
          errorCode: 'rate_limited',
          error: usageRes.error || 'HTTP 429: Rate limited',
        };
      }
      const usageErr = usageRes.ok ? extractBalanceHttp200Error(usageRes.json) : '';
      if (usageErr) {
        return {
          ok: false,
          supported: true,
          status: resolveBalanceHttp200Status(usageRes.json, usageRes.status),
          errorCode: classifyBalanceHttp200ErrorCode(usageRes.json, usageErr),
          error: safeShortMessage(usageErr, [apiKey], 140),
        };
      }
      let used = null;
      if (usageRes.ok && usageRes.json && usageRes.json.total_usage !== undefined && usageRes.json.total_usage !== null) {
        const usageTotalRaw = toNonNegativeFinite(usageRes.json.total_usage);
        if (usageTotalRaw === null) {
          return {
            ok: false,
            supported: true,
            status: usageRes.status,
            errorCode: 'query_failed',
            error: 'Invalid negative or non-finite usage data from billing endpoint.',
          };
        }
        // OpenAI / One-API / New-API returns total_usage in cents
        used = round2(usageTotalRaw / 100);
        if (used === null) {
          return {
            ok: false,
            supported: true,
            status: usageRes.status,
            errorCode: 'query_failed',
            error: 'Balance numeric value overflow.',
          };
        }
      }
      const unlimited = total >= 100_000_000;
      const remaining = unlimited ? null : used !== null ? round2(Math.max(0, total - used)) : null;
      if (!unlimited && used !== null && remaining === null) {
        return {
          ok: false,
          supported: true,
          status: subRes.status,
          errorCode: 'query_failed',
          error: 'Balance numeric value overflow.',
        };
      }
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
    if (subRes.networkError) {
      return {
        ok: false,
        supported: true,
        status: null,
        errorCode: 'network_error',
        error: subRes.error || 'Network error',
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
    if (subRes.status === 429) {
      return {
        ok: false,
        supported: true,
        status: 429,
        ...(subRes.retryAfterMs > 0 ? { retryAfterMs: subRes.retryAfterMs } : {}),
        errorCode: 'rate_limited',
        error: subRes.error || 'HTTP 429: Rate limited',
      };
    }
    if (subRes.status >= 500 && subRes.status <= 599) {
      transientStatus = subRes.status;
    }
  }

  // 2. New-API / PackyAPI self endpoint (works if user supplies compatible token)
  const selfRes = await fetchJsonSafe(`${origin}/api/user/self`, auth, opts);
  if (selfRes.networkError) {
    return {
      ok: false,
      supported: true,
      status: null,
      errorCode: 'network_error',
      error: selfRes.error || 'Network error',
    };
  }
  if (selfRes.status === 429) {
    return {
      ok: false,
      supported: true,
      status: 429,
      ...(selfRes.retryAfterMs > 0 ? { retryAfterMs: selfRes.retryAfterMs } : {}),
      errorCode: 'rate_limited',
      error: selfRes.error || 'HTTP 429: Rate limited',
    };
  }
  if (selfRes.status >= 500 && selfRes.status <= 599) {
    transientStatus = selfRes.status;
  }
  const self200Err = selfRes.ok ? extractBalanceHttp200Error(selfRes.json) : '';
  if (self200Err || (selfRes.ok && (selfRes.json?.success === false || selfRes.json?.code === false))) {
    const errText = self200Err || String(selfRes.json.message || selfRes.json.msg || 'Balance query failed');
    return {
      ok: false,
      supported: true,
      status: resolveBalanceHttp200Status(selfRes.json, selfRes.status),
      errorCode: classifyBalanceHttp200ErrorCode(selfRes.json, errText),
      error: safeShortMessage(errText, [apiKey], 140),
    };
  }
  const selfQuotaRaw = toNonNegativeFinite(selfRes.json?.data?.quota);
  if (selfRes.ok && selfRes.json?.data && selfRes.json.data.quota !== undefined && selfRes.json.data.quota !== null) {
    if (selfQuotaRaw === null) {
      return {
        ok: false,
        supported: true,
        status: selfRes.status,
        errorCode: 'query_failed',
        error: 'Invalid negative or non-finite quota data from gateway.',
      };
    }
    const rawUsedQuota = selfRes.json.data.used_quota;
    const selfUsedRaw = rawUsedQuota !== undefined && rawUsedQuota !== null ? toNonNegativeFinite(rawUsedQuota) : null;
    if (rawUsedQuota !== undefined && rawUsedQuota !== null && selfUsedRaw === null) {
      return {
        ok: false,
        supported: true,
        status: selfRes.status,
        errorCode: 'query_failed',
        error: 'Invalid negative or non-finite used_quota data from gateway.',
      };
    }
    const advertisedUnit = Number(selfRes.json.data.quota_per_unit);
    const quotaPerUnit = Number.isFinite(advertisedUnit) && advertisedUnit > 0 ? advertisedUnit : 500_000;
    const estimated = !(Number.isFinite(advertisedUnit) && advertisedUnit > 0);
    const remainingRaw = selfQuotaRaw / quotaPerUnit;
    const usedRaw = selfUsedRaw !== null ? selfUsedRaw / quotaPerUnit : null;
    const remaining = round2(remainingRaw);
    const used = usedRaw !== null ? round2(usedRaw) : null;
    const total = used !== null && remaining !== null ? round2(remaining + used) : null;
    if (remaining === null || (usedRaw !== null && used === null) || (used !== null && total === null)) {
      return {
        ok: false,
        supported: true,
        status: selfRes.status,
        errorCode: 'query_failed',
        error: 'Balance numeric value overflow.',
      };
    }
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

  if (transientStatus !== null) {
    return {
      ok: false,
      supported: true,
      status: transientStatus,
      errorCode: 'query_failed',
      error: `HTTP ${transientStatus}`,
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
  const token = String(apiKey ?? '').trim();
  if (!token) {
    return { ok: false, supported: false, errorCode: 'no_key', error: 'API Key is empty.' };
  }
  const origin = getOrigin(consoleUrl || PACKYCODE_CONSOLE_URL);
  if (!origin) {
    return { ok: false, supported: false, errorCode: 'no_url', error: 'Console URL is invalid or empty.' };
  }
  const res = await fetchJsonSafe(
    `${origin}/api/usage/token/`,
    { Authorization: `Bearer ${token}` },
    { timeoutMs, fetchImpl },
  );
  if (res.networkError) {
    return {
      ok: false,
      supported: true,
      status: null,
      errorCode: 'network_error',
      error: safeShortMessage(res.error || 'Network error', [token], 140),
    };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      supported: true,
      status: res.status,
      errorCode: 'auth_failed',
      error: safeShortMessage(`HTTP ${res.status}`, [token], 140),
    };
  }
  if (res.status === 429) {
    return {
      ok: false,
      supported: true,
      status: 429,
      ...(res.retryAfterMs > 0 ? { retryAfterMs: res.retryAfterMs } : {}),
      errorCode: 'rate_limited',
      error: safeShortMessage(res.error || 'HTTP 429: Rate limited', [token], 140),
    };
  }
  const packyEnvErr = res.ok ? extractBalanceHttp200Error(res.json) : '';
  if (packyEnvErr) {
    return {
      ok: false,
      supported: true,
      status: resolveBalanceHttp200Status(res.json, res.status),
      errorCode: classifyBalanceHttp200ErrorCode(res.json, packyEnvErr),
      error: safeShortMessage(packyEnvErr, [token], 140),
    };
  }
  const data = res.ok && res.json && typeof res.json === 'object' ? (res.json.data && typeof res.json.data === 'object' ? res.json.data : res.json) : null;
  const recognized =
    data &&
    ['total_available', 'total_used', 'total_granted', 'quota_limit', 'unlimited_quota'].some((k) => data[k] !== undefined);
  if (recognized) {
    const QUOTA_PER_USD = 500_000;
    const SENTINEL_UNLIMITED_QUOTA = 100_000_000 * QUOTA_PER_USD;
    const toFiniteNum = (v) => {
      if (v === null || v === undefined || typeof v === 'boolean') return null;
      if (typeof v === 'string' && v.trim() === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const explicitUnlimited = data.unlimited_quota === true;
    const hasInvalidField = explicitUnlimited
      ? (data.total_used !== undefined && data.total_used !== null && toNonNegativeFinite(data.total_used) === null) ||
        ['total_available', 'total_granted', 'quota_limit'].some(
          (k) => data[k] !== undefined && data[k] !== null && toFiniteNum(data[k]) === null,
        )
      : ['total_available', 'total_used', 'total_granted', 'quota_limit'].some(
          (k) => data[k] !== undefined && data[k] !== null && toNonNegativeFinite(data[k]) === null,
        );
    if (hasInvalidField) {
      return {
        ok: false,
        supported: true,
        status: res.status,
        errorCode: 'query_failed',
        error: 'Invalid negative or non-finite balance data from PackyCode.',
      };
    }
    const availRaw = toNonNegativeFinite(data.total_available);
    const usedRaw = toNonNegativeFinite(data.total_used);
    const grantedRaw = toNonNegativeFinite(data.total_granted) ?? toNonNegativeFinite(data.quota_limit);
    const isSentinel = (v) => v === null || v >= SENTINEL_UNLIMITED_QUOTA;
    const unlimited =
      explicitUnlimited ||
      (availRaw !== null && availRaw >= SENTINEL_UNLIMITED_QUOTA) ||
      (grantedRaw !== null && grantedRaw >= SENTINEL_UNLIMITED_QUOTA);
    if (!unlimited && availRaw === null && usedRaw === null && grantedRaw === null) {
      return {
        ok: false,
        supported: true,
        status: res.status,
        errorCode: 'query_failed',
        error: 'PackyCode balance response contained no quota values.',
      };
    }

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

    const tokenName = typeof data.name === 'string' ? data.name.trim().slice(0, 60) : '';
    let expiresAt = null;
    if (data.expires_at !== undefined && data.expires_at !== null) {
      const rawExp = Number(data.expires_at);
      if (Number.isFinite(rawExp) && rawExp > 0) {
        const expMs = rawExp > 1e12 ? rawExp : rawExp * 1000;
        const d = new Date(expMs);
        if (Number.isFinite(d.getTime())) expiresAt = d.toISOString();
      }
    }
    const modelLimitsEnabled = Boolean(data.model_limits_enabled);
    let modelLimits = [];
    if (Array.isArray(data.model_limits)) {
      modelLimits = [...new Set(data.model_limits.map((v) => String(v ?? '').trim()).filter(Boolean))];
    } else if (typeof data.model_limits === 'string' && data.model_limits.trim()) {
      modelLimits = [...new Set(data.model_limits.split(',').map((v) => v.trim()).filter(Boolean))];
    } else if (data.model_limits && typeof data.model_limits === 'object') {
      modelLimits = [
        ...new Set(
          Object.entries(data.model_limits)
            .filter(([, v]) => Boolean(v))
            .map(([k]) => k.trim())
            .filter(Boolean),
        ),
      ];
    }
    const directGroups = firstNonEmptyPackyGroups(data.groups, data.group_list, data.group, data.token_group);
    const directAutoGroups = normalizePackyGroupList(data.auto_groups);
    const directGroup = directGroups[0] || '';

    let userQuota = null;
    if (data.user_quota && typeof data.user_quota === 'object' && !Array.isArray(data.user_quota)) {
      const uAvailRaw = toNonNegativeFinite(data.user_quota.total_available);
      const uUsedRaw = toNonNegativeFinite(data.user_quota.total_used);
      if (uAvailRaw !== null || uUsedRaw !== null) {
        const uRem =
          uAvailRaw !== null && !isSentinel(uAvailRaw)
            ? round2(Math.max(0, uAvailRaw) / QUOTA_PER_USD)
            : null;
        const uUsed =
          uUsedRaw !== null && !isSentinel(uUsedRaw)
            ? round2(Math.max(0, uUsedRaw) / QUOTA_PER_USD)
            : null;
        userQuota = {
          currency: 'USD',
          remaining: uRem,
          used: uUsed,
          unlimited: Boolean(uAvailRaw !== null && isSentinel(uAvailRaw)),
        };
      }
    }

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
      tokenName,
      expiresAt,
      modelLimitsEnabled,
      modelLimits,
      directGroup,
      directGroups,
      directAutoGroups,
      userQuota,
    };
  }
  return {
    ok: false,
    supported: res.status !== 404,
    status: res.status,
    errorCode: res.status === 404 ? 'unsupported' : 'query_failed',
    error: safeShortMessage(res.error || `HTTP ${res.status ?? 'error'}`, [token], 140),
  };
}

/**
 * Official PackyCode / New-API account balance query:
 *   GET <consoleOrigin>/api/user/self
 *   Headers: Authorization: Bearer <systemAccessToken>, New-Api-User: <userId>
 */
export async function queryNewApiSystemBalance({
  consoleUrl = '',
  systemAccessToken = '',
  userId = '',
  timeoutMs = 12_000,
  fetchImpl = fetch,
}) {
  const origin = getOrigin(consoleUrl);
  const token = String(systemAccessToken ?? '').trim();
  const uid = String(userId ?? '').trim();
  if (!origin) {
    return {
      ok: false,
      supported: true,
      errorCode: 'no_url',
      error: 'Console URL is required for console balance queries.',
      checkedAt: new Date().toISOString(),
    };
  }
  if (!token || !uid) {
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
  if (res.networkError) {
    return {
      ok: false,
      supported: true,
      status: null,
      errorCode: 'network_error',
      error: safeShortMessage(res.error || 'Network error', [token], 140),
      checkedAt: new Date().toISOString(),
    };
  }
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
  if (res.status === 429) {
    return {
      ok: false,
      supported: true,
      status: 429,
      ...(res.retryAfterMs > 0 ? { retryAfterMs: res.retryAfterMs } : {}),
      errorCode: 'rate_limited',
      error: safeShortMessage(res.error || 'HTTP 429: Rate limited', [token], 140),
      checkedAt: new Date().toISOString(),
    };
  }
  const sysEnvErr = res.ok ? extractBalanceHttp200Error(res.json) : '';
  if (sysEnvErr) {
    return {
      ok: false,
      supported: true,
      status: resolveBalanceHttp200Status(res.json, res.status),
      errorCode: classifyBalanceHttp200ErrorCode(res.json, sysEnvErr),
      error: safeShortMessage(sysEnvErr, [token], 140),
      checkedAt: new Date().toISOString(),
    };
  }
  const sysQuotaRaw = toNonNegativeFinite(res.json?.data?.quota);
  if (res.ok && res.json?.data && res.json.data.quota !== undefined && res.json.data.quota !== null) {
    if (sysQuotaRaw === null) {
      return {
        ok: false,
        supported: true,
        status: res.status,
        errorCode: 'query_failed',
        error: 'Invalid negative or non-finite quota data from console balance endpoint.',
        checkedAt: new Date().toISOString(),
      };
    }
    const rawUsedQuota = res.json.data.used_quota;
    const sysUsedRaw = rawUsedQuota !== undefined && rawUsedQuota !== null ? toNonNegativeFinite(rawUsedQuota) : null;
    if (rawUsedQuota !== undefined && rawUsedQuota !== null && sysUsedRaw === null) {
      return {
        ok: false,
        supported: true,
        status: res.status,
        errorCode: 'query_failed',
        error: 'Invalid negative or non-finite used_quota data from console balance endpoint.',
        checkedAt: new Date().toISOString(),
      };
    }
    const advertisedUnit = Number(res.json.data.quota_per_unit);
    const quotaPerUnit = Number.isFinite(advertisedUnit) && advertisedUnit > 0 ? advertisedUnit : 500_000;
    const estimated = !(Number.isFinite(advertisedUnit) && advertisedUnit > 0);
    const remainingRaw = sysQuotaRaw / quotaPerUnit;
    const usedRaw = sysUsedRaw !== null ? sysUsedRaw / quotaPerUnit : null;
    const remaining = round2(remainingRaw);
    const used = usedRaw !== null ? round2(usedRaw) : null;
    const total = used !== null && remaining !== null ? round2(remaining + used) : null;
    if (remaining === null || (usedRaw !== null && used === null) || (used !== null && total === null)) {
      return {
        ok: false,
        supported: true,
        status: res.status,
        errorCode: 'query_failed',
        error: 'Balance numeric value overflow.',
        checkedAt: new Date().toISOString(),
      };
    }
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
 * Official MiniMax Token Plan / M Plan quota query:
 *   GET <origin>/v1/token_plan/remains (fallback <origin>/v1/api/openplatform/coding_plan/remains)
 * Supports `api.minimaxi.com` (CN) and `api.minimax.io` (Global).
 */
async function queryMiniMaxTokenPlanRemains(origin, apiKey, opts) {
  const paths = ['/v1/token_plan/remains', '/v1/api/openplatform/coding_plan/remains'];
  let lastRes = null;
  let businessError = null;
  for (const p of paths) {
    const res = await fetchJsonSafe(`${origin}${p}`, { Authorization: `Bearer ${apiKey}` }, opts);
    lastRes = res;
    if (res.networkError) {
      return { ok: false, supported: true, status: null, errorCode: 'network_error', error: res.error || 'Network error' };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, supported: true, status: res.status, errorCode: 'auth_failed', error: `HTTP ${res.status}` };
    }
    const baseCode = res.json?.base_resp?.status_code;
    const mm200Err = res.ok ? extractBalanceHttp200Error(res.json) : '';
    if (mm200Err) {
      return {
        ok: false,
        supported: true,
        status: resolveBalanceHttp200Status(res.json, res.status),
        errorCode: classifyBalanceHttp200ErrorCode(res.json, mm200Err),
        error: safeShortMessage(mm200Err, [apiKey], 140),
      };
    }
    const list = Array.isArray(res.json?.model_remains) ? res.json.model_remains : null;
    if (res.ok && list && list.length > 0 && (baseCode === undefined || baseCode === 0)) {
      const entry = list.find((m) => String(m?.model_name || '').toLowerCase() === 'general') || list[0];
      const intervalStatus = Number(entry?.current_interval_status);
      if (intervalStatus === 3) {
        return {
          ok: true,
          supported: true,
          source: 'minimax-token-plan',
          currency: '%',
          remaining: null,
          used: null,
          total: null,
          remainingPercent: null,
          unlimited: true,
        };
      }
      const parsePct = (raw) => {
        if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
        if (typeof raw === 'string') {
          const m = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*%?$/u.exec(raw.trim());
          if (m) return Number(m[1]);
        }
        return null;
      };
      const usedPct = parsePct(entry?.current_interval_used_percent);
      if (usedPct !== null) {
        const roundedUsed = round2(usedPct);
        if (roundedUsed === null) {
          return {
            ok: false,
            supported: true,
            status: res.status,
            errorCode: 'query_failed',
            error: 'Balance numeric value overflow.',
          };
        }
        const clampedUsed = Math.max(0, Math.min(100, roundedUsed));
        const rem = round2(Math.max(0, 100 - clampedUsed));
        return {
          ok: true,
          supported: true,
          source: 'minimax-token-plan',
          currency: '%',
          remaining: intervalStatus === 2 ? 0 : rem,
          used: intervalStatus === 2 ? 100 : clampedUsed,
          total: 100,
          remainingPercent: intervalStatus === 2 ? 0 : Math.round(rem),
          unlimited: false,
        };
      }
      const totalCount = toFiniteNumber(entry?.current_interval_total_count);
      const availCount = toFiniteNumber(entry?.current_interval_usage_count);
      if (totalCount !== null && totalCount > 0 && availCount !== null) {
        if (availCount < 0) {
          return {
            ok: false,
            supported: true,
            status: res.status,
            errorCode: 'query_failed',
            error: 'Invalid negative usage count from MiniMax.',
          };
        }
        const remPct = Math.max(0, Math.min(100, Math.round((Math.max(0, availCount) / totalCount) * 100)));
        return {
          ok: true,
          supported: true,
          source: 'minimax-token-plan',
          currency: '%',
          remaining: intervalStatus === 2 ? 0 : remPct,
          used: intervalStatus === 2 ? 100 : 100 - remPct,
          total: 100,
          remainingPercent: intervalStatus === 2 ? 0 : remPct,
          unlimited: false,
        };
      }
    }
    if (res.ok && baseCode !== undefined && baseCode !== 0) {
      businessError = {
        status: res.status,
        code: baseCode,
        message: String(res.json?.base_resp?.status_msg || '').trim(),
      };
      continue;
    }
    if (res.status === 429) {
      return {
        ok: false,
        supported: true,
        status: 429,
        ...(res.retryAfterMs > 0 ? { retryAfterMs: res.retryAfterMs } : {}),
        errorCode: 'rate_limited',
        error: res.error || 'HTTP 429: Rate limited',
      };
    }
    if (res.status !== 404) break;
  }
  if (businessError) {
    const isAuth =
      Number(businessError.code) === 1004 ||
      AUTH_FAILURE_MSG_RE.test(businessError.message) ||
      /invalid\s+(?:secret|api[\s_-]*key|token|group)/iu.test(businessError.message);
    return {
      ok: false,
      supported: true,
      status: businessError.status,
      errorCode: isAuth ? 'auth_failed' : 'query_failed',
      error: businessError.message || `MiniMax error code ${businessError.code}`,
    };
  }
  if (lastRes?.status >= 500 && lastRes.status <= 599) {
    return {
      ok: false,
      supported: true,
      status: lastRes.status,
      errorCode: 'query_failed',
      error: lastRes.error || `HTTP ${lastRes.status}`,
    };
  }
  return {
    ok: false,
    supported: false,
    status: lastRes?.status ?? null,
    errorCode: 'unsupported',
    error: 'MiniMax Token Plan quota endpoint is unavailable for this key; check MiniMax dashboard.',
  };
}

function classifyBalanceHost(host, { templateId = '', apiKey = '' } = {}) {
  const isMiniMaxHost = /(?:^|\.)minimax(?:i\.com|\.io)$/iu.test(host);
  const isMiniMaxTokenPlan =
    templateId === 'minimax-token-plan' ||
    templateId === 'minimax-token-plan-global' ||
    (isMiniMaxHost && String(apiKey).startsWith('sk-cp-'));
  const isOfficialNoBalanceHost =
    host === 'api.openai.com' ||
    host === 'api.anthropic.com' ||
    host === 'generativelanguage.googleapis.com' ||
    host === 'open.bigmodel.cn' ||
    host === 'api.z.ai' ||
    /(?:^|\.)dashscope(?:-intl)?\.aliyuncs\.com$/u.test(host) ||
    /(?:^|\.)xiaomimimo\.com$/u.test(host) ||
    host === 'qianfan.baidubce.com' ||
    host === 'api.mistral.ai' ||
    host === 'api.x.ai' ||
    host === 'integrate.api.nvidia.com' ||
    host === 'router.huggingface.co' ||
    host === 'opencode.ai' ||
    isMiniMaxHost;
  return { isMiniMaxHost, isMiniMaxTokenPlan, isOfficialNoBalanceHost };
}

/**
 * Compute canonical logical host & secret-free deduplication key for a balance request.
 */
function normalizeHostname(urlStr) {
  return stripSingleTrailingDot(new URL(urlStr).hostname);
}

export function resolveBalanceRequestTarget({
  provider = null,
  baseUrl = '',
  balanceAuth = null,
  apiKey = '',
} = {}) {
  const hasSystemAuth = Boolean(
    balanceAuth?.systemAccessToken && String(balanceAuth?.userId ?? '').trim(),
  );
  const isPackyInitial = isPackyCodeProvider(provider, baseUrl);
  if (hasSystemAuth) {
    const resolvedConsoleUrl =
      balanceAuth.consoleUrl ||
      provider?.consoleUrl ||
      (isPackyInitial ? PACKYCODE_CONSOLE_URL : getOrigin(baseUrl));
    const consoleOrigin = getOrigin(resolvedConsoleUrl);
    if (!consoleOrigin) return { host: '', dedupKey: '', isUnsupported: true };
    const host = normalizeHostname(consoleOrigin);
    const uid = String(balanceAuth.userId).trim();
    return {
      host,
      dedupKey: `system|${consoleOrigin}/api/user/self|${uid}|${hashCredential(balanceAuth.systemAccessToken)}`,
      isUnsupported: false,
      mode: 'system',
    };
  }

  const origin = getOrigin(baseUrl);
  if (!origin) return { host: '', dedupKey: '', isUnsupported: true };
  const host = normalizeHostname(origin);
  const templateId = provider?.templateId || '';
  const packyCompliance = getPackyGroupCompliance(
    {
      id: provider?.id || '',
      templateId,
      tokenGroup: provider?.tokenGroup || '',
      unifiedGroups: Boolean(provider?.unifiedGroups),
    },
    baseUrl,
  );
  const { isMiniMaxHost, isMiniMaxTokenPlan, isOfficialNoBalanceHost } = classifyBalanceHost(host, {
    templateId,
    apiKey,
  });
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  const keyHash = hashCredential(apiKey);

  if (host === 'api.deepseek.com' || (isLoopback && templateId === 'deepseek')) {
    return { host, dedupKey: `deepseek|${origin}/user/balance|${keyHash}`, isUnsupported: false, mode: 'api_key' };
  }
  if (host === 'openrouter.ai' || (isLoopback && templateId === 'openrouter')) {
    let norm = stripUrlQueryAndHash(normalizeBaseUrl(baseUrl, 'chat'));
    try {
      const u = new URL(norm);
      const cleanHost = stripSingleTrailingDot(u.hostname);
      if (cleanHost !== u.hostname) {
        u.hostname = cleanHost;
        norm = stripUrlQueryAndHash(u.toString());
      }
    } catch {
      // keep norm
    }
    return { host, dedupKey: `openrouter|${norm}/auth/key|${keyHash}`, isUnsupported: false, mode: 'api_key' };
  }
  if (/^api\.kimi\.(?:com|ai)$/u.test(host) || (isLoopback && (templateId === 'kimi-coding' || templateId === 'kimi-coding-global'))) {
    return { host, dedupKey: `kimi|${origin}/coding/v1/usages|${keyHash}`, isUnsupported: false, mode: 'api_key' };
  }
  if (/^api\.moonshot\.(?:cn|ai)$/u.test(host) || (isLoopback && (templateId === 'moonshot' || templateId === 'moonshot-cn'))) {
    return { host, dedupKey: `moonshot|${origin}/v1/users/me/balance|${keyHash}`, isUnsupported: false, mode: 'api_key' };
  }
  if (isMiniMaxTokenPlan && isMiniMaxHost) {
    return { host, dedupKey: `minimax|${origin}/v1/token_plan/remains|${keyHash}`, isUnsupported: false, mode: 'api_key' };
  }
  if (isOfficialNoBalanceHost) {
    return { host, dedupKey: '', isUnsupported: true, mode: 'api_key' };
  }
  if (packyCompliance.isPacky) {
    const consoleOrigin = getOrigin(balanceAuth?.consoleUrl || provider?.consoleUrl || PACKYCODE_CONSOLE_URL);
    if (!consoleOrigin) return { host: '', dedupKey: '', isUnsupported: true, mode: 'api_key' };
    const consoleHost = normalizeHostname(consoleOrigin);
    return {
      host: consoleHost,
      dedupKey: `packy|${consoleOrigin}/api/usage/token/|${keyHash}`,
      isUnsupported: false,
      mode: 'api_key',
    };
  }
  return { host, dedupKey: `relay|${origin}|${keyHash}`, isUnsupported: false, mode: 'api_key' };
}

/**
 * Query balance/quota for a single pay-as-you-go API key.
 */
export async function queryKeyBalance({
  providerId = '',
  templateId = '',
  tokenGroup = '',
  groupSource = '',
  unifiedGroups = false,
  autoGroups = null,
  keyTokenGroups = null,
  baseUrl = '',
  consoleUrl = '',
  apiKey = '',
  timeoutMs = 12_000,
  fetchImpl = fetch,
  forceSkipHttpProbe = false,
}) {
  if (!apiKey) {
    return { ok: false, supported: false, errorCode: 'no_key', error: 'No API Key configured.' };
  }
  const origin = getOrigin(baseUrl);
  if (!origin) {
    return { ok: false, supported: false, errorCode: 'no_url', error: 'Base URL is empty.' };
  }

  const opts = { timeoutMs, fetchImpl };
  const packyCompliance = getPackyGroupCompliance(
    { id: providerId, templateId, tokenGroup, unifiedGroups: Boolean(unifiedGroups) },
    baseUrl,
    { autoGroups, keyTokenGroups },
  );
  const isPacky = packyCompliance.isPacky;

  const host = normalizeHostname(origin);
  const { isMiniMaxHost, isMiniMaxTokenPlan, isOfficialNoBalanceHost } = classifyBalanceHost(host, {
    templateId,
    apiKey,
  });

  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  let result;
  if (host === 'api.deepseek.com' || (isLoopback && templateId === 'deepseek')) {
    result = await queryDeepSeekBalance(origin, apiKey, opts);
  } else if (host === 'openrouter.ai' || (isLoopback && templateId === 'openrouter')) {
    result = await queryOpenRouterBalance(baseUrl, apiKey, opts);
  } else if (
    /^api\.kimi\.(?:com|ai)$/u.test(host) ||
    (isLoopback && (templateId === 'kimi-coding' || templateId === 'kimi-coding-global'))
  ) {
    result = await queryKimiCodingUsage(baseUrl, apiKey, opts);
  } else if (
    /^api\.moonshot\.(?:cn|ai)$/u.test(host) ||
    (isLoopback && (templateId === 'moonshot' || templateId === 'moonshot-cn'))
  ) {
    result = await queryMoonshotBalance(baseUrl, apiKey, opts);
  } else if (isMiniMaxTokenPlan && isMiniMaxHost) {
    result = await queryMiniMaxTokenPlanRemains(origin, apiKey, opts);
  } else if (isOfficialNoBalanceHost) {
    // Official direct provider endpoints without a public API-key balance REST endpoint
    result = {
      ok: false,
      supported: false,
      errorCode: 'unsupported',
      error: 'Official API keys do not expose balance queries; check provider dashboard.',
    };
  } else if (isPacky) {
    // PackyCode supports per-key balance directly with API Key via console `/api/usage/token/`.
    // For third-party-allowed groups only, fall back to gateway `/v1/dashboard/billing/...`;
    // restricted groups (`cc`/`codex`/`codex-sale`) MUST NEVER issue bare HTTP probes on the API gateway.
    result = await queryPackyTokenUsage({
      consoleUrl: consoleUrl || PACKYCODE_CONSOLE_URL,
      apiKey,
      timeoutMs,
      fetchImpl,
    });
    const skipHttpProbe = Boolean(forceSkipHttpProbe || packyCompliance.skipHttpProbe || groupSource === 'inferred');
    if (!result.ok && result.errorCode !== 'auth_failed' && result.errorCode !== 'rate_limited' && result.status !== 429 && !skipHttpProbe) {
      const relayRes = await queryRelayBillingBalance(origin, apiKey, opts);
      if (
        relayRes.ok ||
        relayRes.errorCode === 'auth_failed' ||
        relayRes.errorCode === 'rate_limited' ||
        relayRes.status === 429
      ) {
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
  constructor({ cacheFilePath = '', writeImpl = writeCacheAtomic, hostSurface = 'app', lockFn = null } = {}) {
    this.cacheFilePath = cacheFilePath;
    this.hostSurface = typeof hostSurface === 'string' && hostSurface ? hostSurface : 'app';
    this._lockFn = typeof lockFn === 'function' ? lockFn : null;
    this.byProvider = new Map(); // providerId -> { providerId, name, checkedAt, checkedAtMs, keys, summary, ... }
    this.agyQuota = null;
    this.opencodeQuota = null;
    this.colabQuota = null;
    this.inFlight = new Map(); // providerId -> Promise
    this._credInFlight = new Map(); // dedupKey -> Promise
    this._credRecent = new Map(); // dedupKey -> { result, fetchedAtMs }
    this._credEpoch = new Map(); // dedupKey -> number
    this._writeImpl = writeImpl || writeCacheAtomic;
    this._dirtyGen = 0;
    this._writtenGen = 0;
    this._persistRunner = null;
    this._epoch = 0;
    this._clearedAtMs = 0;
    this._agyClearedAtMs = 0;
    this._opencodeClearedAtMs = 0;
    this._colabClearedAtMs = 0;
    this._extraSnapshots = new Map(); // slotKey -> snapshot object
    this._extraClearedAtMs = new Map(); // slotKey -> cutoff timestamp ms
    this._providerEpoch = new Map();
    this._deletedProviders = new Map();
  }

  _getProviderEpoch(providerId) {
    return (this._providerEpoch.get(providerId) || 0) + this._epoch * 1_000_000;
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
        if (raw.colabQuota && typeof raw.colabQuota === 'object') {
          this.colabQuota = raw.colabQuota;
        }
        for (const [k, val] of Object.entries(raw)) {
          if (FORBIDDEN_KEYS.has(k)) continue;
          if (
            k === 'schemaVersion' ||
            k === '_meta' ||
            k === 'agyQuota' ||
            k === 'opencodeQuota' ||
            k === 'colabQuota' ||
            k === 'providerQuotas'
          ) {
            continue;
          }
          if (val && typeof val === 'object' && !Array.isArray(val)) {
            this._extraSnapshots.set(k, val);
          }
        }
        if (raw.providerQuotas && typeof raw.providerQuotas === 'object') {
          for (const [pid, rec] of Object.entries(raw.providerQuotas)) {
            if (FORBIDDEN_KEYS.has(pid)) continue;
            if (rec && typeof rec === 'object') {
              this.byProvider.set(pid, { ...rec, checkedAtMs: parseFiniteMs(rec) });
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
    const prevTs = Date.parse(this.agyQuota?.fetchedAt || '') || 0;
    this.agyQuota = snapshot || null;
    this._agyClearedAtMs = snapshot ? 0 : Math.max(Date.now(), prevTs);
    this._schedulePersist();
  }

  getOpencodeQuotaSnapshot() {
    return this.opencodeQuota;
  }

  setOpencodeQuotaSnapshot(snapshot) {
    const prevTs = Date.parse(this.opencodeQuota?.fetchedAt || '') || 0;
    this.opencodeQuota = snapshot || null;
    this._opencodeClearedAtMs = snapshot ? 0 : Math.max(Date.now(), prevTs);
    this._schedulePersist();
  }

  getColabQuotaSnapshot() {
    return this.colabQuota;
  }

  setColabQuotaSnapshot(snapshot) {
    const prevTs = Date.parse(this.colabQuota?.fetchedAt || '') || 0;
    this.colabQuota = snapshot || null;
    this._colabClearedAtMs = snapshot ? 0 : Math.max(Date.now(), prevTs);
    this._schedulePersist();
  }

  getExtraQuotaSnapshot(key) {
    if (!key || FORBIDDEN_KEYS.has(key)) return null;
    return this._extraSnapshots.get(key) || null;
  }

  setExtraQuotaSnapshot(key, snapshot) {
    if (!key || FORBIDDEN_KEYS.has(key)) return;
    const prev = this._extraSnapshots.get(key) || null;
    const prevTs = Date.parse(prev?.fetchedAt || '') || 0;
    if (snapshot && typeof snapshot === 'object') {
      this._extraSnapshots.set(key, snapshot);
      this._extraClearedAtMs.set(key, 0);
    } else {
      this._extraSnapshots.delete(key);
      this._extraClearedAtMs.set(key, Math.max(Date.now(), prevTs));
    }
    this._schedulePersist();
  }

  _schedulePersist() {
    if (!this.cacheFilePath) return;
    this._dirtyGen++;
    if (this._persistRunner) return;
    this._persistRunner = (async () => {
      try {
        while (this._writtenGen < this._dirtyGen) {
          await new Promise((r) => queueMicrotask(r));
          const targetGen = this._dirtyGen;
          const persistOnce = async () => {
            // Read disk BEFORE snapshotting in-memory state so concurrent mutations arriving
            // while readFile awaits are never clobbered by a stale pre-read snapshot.
            let disk = null;
            if (this._writeImpl === writeCacheAtomic && existsSync(this.cacheFilePath)) {
              try {
                const parsedDisk = JSON.parse(await readFile(this.cacheFilePath, 'utf8'));
                if (parsedDisk && typeof parsedDisk === 'object') {
                  disk = parsedDisk;
                }
              } catch {
                // ignore unreadable disk cache during cross-surface merge
              }
            }

            let mergedAgy = this.agyQuota;
            let mergedOpencode = this.opencodeQuota;
            let mergedColab = this.colabQuota;
            const mergedExtras = new Map(this._extraSnapshots);
            const mergedProviders = this.getAll();

            if (disk) {
              const diskAgyTs = Date.parse(disk.agyQuota?.fetchedAt || '') || 0;
              const memAgyTs = Date.parse(mergedAgy?.fetchedAt || '') || 0;
              const agyClearCutoff = Math.max(this._clearedAtMs, this._agyClearedAtMs);
              if (disk.agyQuota && diskAgyTs > memAgyTs && diskAgyTs > agyClearCutoff) {
                mergedAgy = disk.agyQuota;
                this.agyQuota = mergedAgy;
              }

              const diskOcTs = Date.parse(disk.opencodeQuota?.fetchedAt || '') || 0;
              const memOcTs = Date.parse(mergedOpencode?.fetchedAt || '') || 0;
              const ocClearCutoff = Math.max(this._clearedAtMs, this._opencodeClearedAtMs);
              if (disk.opencodeQuota && diskOcTs > memOcTs && diskOcTs > ocClearCutoff) {
                mergedOpencode = disk.opencodeQuota;
                this.opencodeQuota = mergedOpencode;
              }

              const diskColabTs = Date.parse(disk.colabQuota?.fetchedAt || '') || 0;
              const memColabTs = Date.parse(mergedColab?.fetchedAt || '') || 0;
              const colabClearCutoff = Math.max(this._clearedAtMs, this._colabClearedAtMs);
              if (disk.colabQuota && diskColabTs > memColabTs && diskColabTs > colabClearCutoff) {
                mergedColab = disk.colabQuota;
                this.colabQuota = mergedColab;
              }

              for (const [k, diskVal] of Object.entries(disk)) {
                if (FORBIDDEN_KEYS.has(k)) continue;
                if (
                  k === 'schemaVersion' ||
                  k === '_meta' ||
                  k === 'agyQuota' ||
                  k === 'opencodeQuota' ||
                  k === 'colabQuota' ||
                  k === 'providerQuotas'
                ) {
                  continue;
                }
                if (!diskVal || typeof diskVal !== 'object' || Array.isArray(diskVal)) continue;
                const diskTs = Date.parse(diskVal?.fetchedAt || '') || 0;
                const memVal = mergedExtras.get(k) || null;
                const memTs = Date.parse(memVal?.fetchedAt || '') || 0;
                const clearCutoff = Math.max(this._clearedAtMs, this._extraClearedAtMs.get(k) || 0);
                if (diskTs > memTs && diskTs > clearCutoff) {
                  mergedExtras.set(k, diskVal);
                  this._extraSnapshots.set(k, diskVal);
                }
              }

              if (disk.providerQuotas && typeof disk.providerQuotas === 'object') {
                for (const [pid, rec] of Object.entries(disk.providerQuotas)) {
                  if (FORBIDDEN_KEYS.has(pid)) continue;
                  if (!rec || typeof rec !== 'object') continue;
                  const diskMs = parseFiniteMs(rec);
                  const deletedAtMs = this._deletedProviders.get(pid);
                  if (deletedAtMs !== undefined && diskMs <= deletedAtMs) continue;
                  if (this._clearedAtMs > 0 && diskMs <= this._clearedAtMs) continue;
                  const memRec = Object.hasOwn(mergedProviders, pid) ? mergedProviders[pid] : null;
                  const memMs = memRec ? parseFiniteMs(memRec) : -1;
                  if (!memRec || diskMs > memMs) {
                    mergedProviders[pid] = { ...rec, checkedAtMs: diskMs };
                    this.byProvider.set(pid, mergedProviders[pid]);
                  }
                }
              }
            }

            const payload = {
              schemaVersion: 1,
              _meta: {
                updatedAt: new Date().toISOString(),
                updatedBy: this.hostSurface,
              },
              agyQuota: mergedAgy,
              opencodeQuota: mergedOpencode,
              colabQuota: mergedColab,
              providerQuotas: mergedProviders,
            };
            for (const [k, val] of mergedExtras.entries()) {
              if (!FORBIDDEN_KEYS.has(k) && val && typeof val === 'object') {
                payload[k] = val;
              }
            }
            await this._writeImpl(this.cacheFilePath, payload);
            this._writtenGen = targetGen;
          };
          await (this._lockFn ? this._lockFn(persistOnce) : persistOnce());
        }
      } catch {
        // Best-effort persistence: leave runner clear so a later mutation can retry.
      } finally {
        this._persistRunner = null;
      }
    })();
  }

  async flush() {
    while (this._persistRunner) {
      const runner = this._persistRunner;
      try {
        await runner;
      } catch {
        // Runner handles its own errors; guard against any unexpected rejection.
      }
    }
  }

  getAll() {
    const out = {};
    for (const [pid, val] of this.byProvider.entries()) {
      if (FORBIDDEN_KEYS.has(pid)) continue;
      out[pid] = val;
    }
    return out;
  }

  deleteProvider(providerId) {
    if (!providerId || FORBIDDEN_KEYS.has(providerId)) return;
    const prev = this.byProvider.get(providerId);
    const prevMs = prev ? parseFiniteMs(prev) : 0;
    this._deletedProviders.set(providerId, Math.max(Date.now(), prevMs));
    this._providerEpoch.set(providerId, (this._providerEpoch.get(providerId) || 0) + 1);
    this.inFlight.delete(providerId);
    const removed = this.byProvider.delete(providerId);
    if (removed || this.cacheFilePath) {
      this._schedulePersist();
    }
  }

  clear() {
    this._epoch++;
    let maxTs = Math.max(
      Date.now(),
      this._clearedAtMs,
      this._agyClearedAtMs,
      this._opencodeClearedAtMs,
      this._colabClearedAtMs,
      Date.parse(this.agyQuota?.fetchedAt || '') || 0,
      Date.parse(this.opencodeQuota?.fetchedAt || '') || 0,
      Date.parse(this.colabQuota?.fetchedAt || '') || 0,
    );
    for (const ts of this._extraClearedAtMs.values()) {
      if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
    }
    for (const snap of this._extraSnapshots.values()) {
      const ts = Date.parse(snap?.fetchedAt || '') || 0;
      if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
    }
    for (const rec of this.byProvider.values()) {
      maxTs = Math.max(maxTs, parseFiniteMs(rec));
    }
    for (const ts of this._deletedProviders.values()) {
      if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
    }
    this._clearedAtMs = maxTs;
    this._agyClearedAtMs = maxTs;
    this._opencodeClearedAtMs = maxTs;
    this._colabClearedAtMs = maxTs;
    for (const k of new Set([...this._extraSnapshots.keys(), ...this._extraClearedAtMs.keys()])) {
      this._extraClearedAtMs.set(k, maxTs);
    }
    this._extraSnapshots.clear();
    this.agyQuota = null;
    this.opencodeQuota = null;
    this.colabQuota = null;
    this._deletedProviders.clear();
    this._providerEpoch.clear();
    this.inFlight.clear();
    this._credInFlight.clear();
    this._credRecent.clear();
    this._credEpoch.clear();
    this.byProvider.clear();
    this._schedulePersist();
  }

  _pruneCredRecent(now = Date.now()) {
    for (const [k, entry] of this._credRecent.entries()) {
      const age = entry ? now - entry.fetchedAtMs : NaN;
      if (!entry || !Number.isFinite(age) || age >= SHARED_CREDENTIAL_CACHE_TTL_MS) {
        this._credRecent.delete(k);
      }
    }
  }

  _getRecentCredResult(dedupKey, { now = Date.now() } = {}) {
    if (!dedupKey) return null;
    this._pruneCredRecent(now);
    const entry = this._credRecent.get(dedupKey);
    if (!entry || !entry.result?.ok) return null;
    const age = now - entry.fetchedAtMs;
    if (Number.isFinite(age) && age >= 0 && age < SHARED_CREDENTIAL_CACHE_TTL_MS) {
      return entry.result;
    }
    return null;
  }

  async _runSharedCredentialRequest({ dedupKey, executeFn, allowRecent = true, now = Date.now() }) {
    if (allowRecent) {
      const cached = this._getRecentCredResult(dedupKey, { now });
      if (cached) return cached;
      const inFlight = dedupKey ? this._credInFlight.get(dedupKey) : null;
      if (inFlight) return inFlight;
    } else if (dedupKey && this._credInFlight.has(dedupKey)) {
      this._credEpoch.set(dedupKey, (this._credEpoch.get(dedupKey) || 0) + 1);
      this._credInFlight.delete(dedupKey);
    }

    const startEpoch = this._epoch;
    const startCredEpoch = dedupKey ? this._credEpoch.get(dedupKey) || 0 : 0;
    const promise = (async () => {
      try {
        const res = await executeFn();
        if (
          dedupKey &&
          res?.ok &&
          this._epoch === startEpoch &&
          (this._credEpoch.get(dedupKey) || 0) === startCredEpoch
        ) {
          this._credRecent.set(dedupKey, { result: res, fetchedAtMs: Date.now() });
        }
        return res;
      } finally {
        if (dedupKey && this._credInFlight.get(dedupKey) === promise) {
          this._credInFlight.delete(dedupKey);
        }
      }
    })();
    if (dedupKey) {
      this._credInFlight.set(dedupKey, promise);
    }
    return promise;
  }

  _summarizeKeyBalances(settled) {
    const keysMap = {};
    let okCount = 0;
    let nonAccountOkCount = 0;
    let accountScopedResult = null;
    let supported = false;
    let currency = '';
    let mixedCurrency = false;
    let remainingSum = 0;
    let hasRemaining = false;
    let usedSum = 0;
    let hasUsed = false;
    let totalSum = 0;
    let hasTotal = false;
    let anyUnlimited = false;
    let firstError = '';
    let firstErrorCode = '';
    let percentValues = [];
    let latestUserQuota = null;
    let allRateLimited = settled.length > 0;

    for (const { keyId, label, bal } of settled) {
      if (!FORBIDDEN_KEYS.has(keyId)) {
        keysMap[keyId] = { ...bal, label };
      }
      if (bal.supported) supported = true;
      if (bal.ok) {
        okCount++;
        allRateLimited = false;
        if (!latestUserQuota && bal.source === 'packy-token' && bal.userQuota && typeof bal.userQuota === 'object') {
          latestUserQuota = bal.userQuota;
        }
        if (bal.accountScoped) {
          if (!accountScopedResult) accountScopedResult = bal;
          continue;
        }
        nonAccountOkCount++;
        const keyCurrency = bal.currency || 'USD';
        if (!currency) currency = keyCurrency;
        else if (keyCurrency !== currency) mixedCurrency = true;
        if (bal.unlimited) anyUnlimited = true;
        if (!mixedCurrency) {
          if (keyCurrency === '%') {
            const pctVal = Number.isFinite(bal.remainingPercent)
              ? bal.remainingPercent
              : Number.isFinite(bal.remaining)
                ? bal.remaining
                : null;
            if (pctVal !== null) {
              percentValues.push(Math.max(0, Math.min(100, pctVal)));
            }
          } else {
            if (Number.isFinite(bal.remaining)) {
              remainingSum += bal.remaining;
              hasRemaining = true;
            }
            if (Number.isFinite(bal.used)) {
              usedSum += bal.used;
              hasUsed = true;
            }
            if (Number.isFinite(bal.total)) {
              totalSum += bal.total;
              hasTotal = true;
            }
          }
        }
      } else {
        if (bal.status !== 429 && bal.errorCode !== 'rate_limited') {
          allRateLimited = false;
        }
        if (!firstError) {
          firstError = bal.error || '';
          firstErrorCode = bal.errorCode || '';
        }
      }
    }

    let summary = null;
    if (nonAccountOkCount > 0) {
      if (!currency) currency = 'USD';
      if (!mixedCurrency && currency === '%') {
        const avgPct =
          !anyUnlimited && percentValues.length > 0
            ? round2(percentValues.reduce((acc, v) => acc + v, 0) / percentValues.length)
            : null;
        summary = {
          currency: '%',
          remaining: avgPct,
          used: avgPct !== null ? round2(Math.max(0, 100 - avgPct)) : null,
          total: anyUnlimited ? null : 100,
          remainingPercent: avgPct !== null ? Math.round(avgPct) : null,
          unlimited: anyUnlimited,
          queriedKeys: okCount,
        };
      } else {
        const total = !mixedCurrency && hasTotal ? round2(totalSum) : null;
        const remaining = !mixedCurrency && hasRemaining ? round2(remainingSum) : null;
        const used = !mixedCurrency && hasUsed ? round2(usedSum) : null;
        const remainingPercent =
          !anyUnlimited && total && total > 0 && remaining !== null
            ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100)))
            : null;
        summary = {
          currency,
          remaining,
          used,
          total,
          remainingPercent,
          unlimited: anyUnlimited,
          queriedKeys: okCount,
        };
      }
    } else if (accountScopedResult) {
      summary = {
        currency: accountScopedResult.currency || 'USD',
        remaining: accountScopedResult.remaining,
        used: accountScopedResult.used,
        total: accountScopedResult.total,
        remainingPercent: accountScopedResult.remainingPercent,
        unlimited: Boolean(accountScopedResult.unlimited),
        queriedKeys: okCount,
        accountScoped: true,
      };
    }

    if (summary && latestUserQuota) {
      summary.userQuota = latestUserQuota;
    }

    return { keysMap, summary, okCount, supported, firstError, firstErrorCode, allRateLimited };
  }

  _buildProviderRecord({ provider, authMode, existing, settled, now = Date.now() }) {
    const { keysMap, summary, okCount, supported, firstError, firstErrorCode, allRateLimited } =
      this._summarizeKeyBalances(settled);

    // Preserve previous good balance snapshot on pure HTTP 429 rate limiting (only within matching authMode)
    const existingMode = existing
      ? existing.authMode || (existing.source === 'new-api-system' ? 'system' : 'api_key')
      : '';
    if (okCount === 0 && allRateLimited) {
      const maxRetryAfterMs = settled.reduce(
        (acc, item) => Math.max(acc, Number(item?.bal?.retryAfterMs) || 0),
        0,
      );
      const backoffMs = Math.max(60_000, maxRetryAfterMs);
      if (existing?.ok && existing.summary && existingMode === authMode) {
        return {
          ...existing,
          providerId: provider.id,
          name: provider.name,
          rateLimited: true,
          rateLimitedAtMs: now,
          nextRetryAtMs: now + backoffMs,
          lastError: firstError || 'HTTP 429: Rate limited',
        };
      }
      const checkedAtMs = now;
      return {
        providerId: provider.id,
        name: provider.name,
        checkedAt: new Date(checkedAtMs).toISOString(),
        checkedAtMs,
        ok: false,
        supported,
        authMode,
        rateLimited: true,
        rateLimitedAtMs: checkedAtMs,
        nextRetryAtMs: checkedAtMs + backoffMs,
        errorCode: 'rate_limited',
        error: firstError || 'HTTP 429: Rate limited',
        keys: keysMap,
        summary: null,
      };
    }

    const checkedAtMs = now;
    return {
      providerId: provider.id,
      name: provider.name,
      checkedAt: new Date(checkedAtMs).toISOString(),
      checkedAtMs,
      ok: okCount > 0,
      supported,
      authMode,
      errorCode: okCount > 0 ? '' : firstErrorCode || (supported ? 'query_failed' : 'unsupported'),
      error: okCount > 0 ? '' : firstError,
      keys: keysMap,
      summary,
    };
  }

  async _executeHostGroups(uniqueRequests, { hostConcurrency, batchDelayMs, sleepImpl, allowRecent, now }) {
    const byHost = new Map();
    for (const req of uniqueRequests.values()) {
      const hostKey = req.host || '__default__';
      if (!byHost.has(hostKey)) byHost.set(hostKey, []);
      byHost.get(hostKey).push(req);
    }

    const resultsByKey = new Map();
    const effConcurrency = Math.max(1, Math.floor(Number(hostConcurrency) || BALANCE_HOST_CONCURRENCY));
    const effDelayMs = Math.max(0, Number(batchDelayMs ?? BALANCE_HOST_BATCH_DELAY_MS));
    const sleep = typeof sleepImpl === 'function' ? sleepImpl : defaultSleep;

    await Promise.all(
      [...byHost.values()].map(async (hostReqs) => {
        let hostRateLimited = false;
        let lastRateLimitError = 'HTTP 429: Rate limited (remaining batch skipped to protect account)';
        for (let i = 0; i < hostReqs.length; i += effConcurrency) {
          const batch = hostReqs.slice(i, i + effConcurrency);
          if (hostRateLimited) {
            for (const req of batch) {
              resultsByKey.set(req.dedupKey, {
                ok: false,
                supported: true,
                status: 429,
                errorCode: 'rate_limited',
                error: lastRateLimitError,
                checkedAt: new Date().toISOString(),
              });
            }
            continue;
          }
          if (i > 0 && effDelayMs > 0) {
            await sleep(effDelayMs);
          }
          const batchResults = await Promise.all(
            batch.map(async (req) => {
              let bal;
              try {
                bal = await this._runSharedCredentialRequest({
                  dedupKey: req.dedupKey,
                  executeFn: req.executeFn,
                  allowRecent,
                  now,
                });
              } catch (err) {
                bal = {
                  ok: false,
                  supported: true,
                  errorCode: 'query_failed',
                  error: safeShortMessage(err?.message || String(err), req.secrets || [], 140),
                  checkedAt: new Date().toISOString(),
                };
              }
              return { req, bal };
            }),
          );
          for (const { req, bal } of batchResults) {
            resultsByKey.set(req.dedupKey, bal);
            if (bal?.status === 429 || bal?.errorCode === 'rate_limited') {
              hostRateLimited = true;
              lastRateLimitError = bal.error || lastRateLimitError;
            }
          }
        }
      }),
    );

    return resultsByKey;
  }

  /**
   * Batch-refresh multiple providers in one coordinated pass:
   *   1. Deduplicate identical (endpoint, credential) queries across providers
   *   2. Group unique requests by target host (different hosts run in parallel)
   *   3. Pace each host at `hostConcurrency` (default 2) with `batchDelayMs` (default 250ms) between batches
   *   4. Short-circuit remaining batches on a host immediately upon HTTP 429
   */
  async refreshProvidersBatch(
    items = [],
    {
      forceRefresh = false,
      ttlSec = DEFAULT_BALANCE_TTL_SEC,
      fetchImpl = fetch,
      now = Date.now(),
      hostConcurrency = BALANCE_HOST_CONCURRENCY,
      batchDelayMs = BALANCE_HOST_BATCH_DELAY_MS,
      sleepImpl = defaultSleep,
    } = {},
  ) {
    if (!Array.isArray(items) || items.length === 0) {
      return { results: [], stats: { providers: 0, plannedKeys: 0, uniqueRequests: 0, deduped: 0 } };
    }

    const recordMatchesAuthMode = (rec, authMode) => {
      if (!rec) return false;
      const recMode = rec.authMode || (rec.source === 'new-api-system' ? 'system' : 'api_key');
      return recMode === authMode;
    };

    const finalResults = new Array(items.length);
    const pendingPlans = [];
    const joinedInFlight = [];
    const batchInFlightById = new Map();
    const uniqueRequests = new Map();
    let plannedKeys = 0;

    for (let i = 0; i < items.length; i++) {
      const { provider, baseUrl, keyEntries = [], balanceAuth = null } = items[i];
      if (!provider?.id || FORBIDDEN_KEYS.has(provider.id)) {
        finalResults[i] = {
          providerId: '',
          name: '',
          checkedAt: new Date(now).toISOString(),
          checkedAtMs: now,
          ok: false,
          supported: false,
          authMode: 'api_key',
          errorCode: 'invalid_provider',
          error: 'Invalid provider ID.',
          keys: {},
          summary: null,
        };
        continue;
      }
      const hasSystemAuth = Boolean(
        balanceAuth?.systemAccessToken && String(balanceAuth?.userId ?? '').trim(),
      );
      const authMode = hasSystemAuth ? 'system' : 'api_key';
      const existing = this.byProvider.get(provider.id);

      const bumpEpochIfAuthSwitched = () => {
        const existingInFlight = this.inFlight.get(provider.id);
        const currentEpoch = this._getProviderEpoch(provider.id);
        const forceSupersede = forceRefresh && !batchInFlightById.has(provider.id) && Boolean(existingInFlight);
        if (
          forceSupersede ||
          (existingInFlight && (existingInFlight.authMode !== authMode || existingInFlight.epoch !== currentEpoch))
        ) {
          this._providerEpoch.set(provider.id, (this._providerEpoch.get(provider.id) || 0) + 1);
          this.inFlight.delete(provider.id);
        } else if (existing && !recordMatchesAuthMode(existing, authMode)) {
          this._providerEpoch.set(provider.id, (this._providerEpoch.get(provider.id) || 0) + 1);
          this.inFlight.delete(provider.id);
        }
      };

      if (hasSystemAuth) {
        if (
          existing &&
          recordMatchesAuthMode(existing, authMode) &&
          existing.errorCode !== 'no_key' &&
          existing.errorCode !== 'needs_system_token' &&
          this._isCacheFresh(existing, { forceRefresh, ttlSec, now })
        ) {
          finalResults[i] = existing;
          continue;
        }
        bumpEpochIfAuthSwitched();
        const startEpoch = this._getProviderEpoch(provider.id);
        const sameBatchFlight = batchInFlightById.get(provider.id);
        const existingInFlight = sameBatchFlight || (!forceRefresh ? this.inFlight.get(provider.id) : null);
        if (existingInFlight && existingInFlight.authMode === authMode && existingInFlight.epoch === startEpoch) {
          joinedInFlight.push({ index: i, provider, authMode, promise: existingInFlight.promise });
          continue;
        }
        const target = resolveBalanceRequestTarget({ provider, baseUrl, balanceAuth });
        plannedKeys++;
        if (!target.isUnsupported && target.dedupKey && !uniqueRequests.has(target.dedupKey)) {
          const isPacky = isPackyCodeProvider(provider, baseUrl);
          const resolvedConsoleUrl =
            balanceAuth.consoleUrl ||
            provider.consoleUrl ||
            (isPacky ? PACKYCODE_CONSOLE_URL : getOrigin(baseUrl));
          uniqueRequests.set(target.dedupKey, {
            dedupKey: target.dedupKey,
            host: target.host,
            secrets: [balanceAuth.systemAccessToken],
            executeFn: () =>
              queryNewApiSystemBalance({
                consoleUrl: resolvedConsoleUrl,
                systemAccessToken: balanceAuth.systemAccessToken,
                userId: balanceAuth.userId,
                fetchImpl,
              }),
          });
        }
        let resolvePlan;
        const planPromise = new Promise((r) => {
          resolvePlan = r;
        });
        const inFlightEntry = { promise: planPromise, authMode, epoch: startEpoch, isBatch: true };
        this.inFlight.set(provider.id, inFlightEntry);
        batchInFlightById.set(provider.id, inFlightEntry);
        pendingPlans.push({
          index: i,
          provider,
          authMode,
          existing,
          startEpoch,
          inFlightEntry,
          resolvePlan,
          type: 'system',
          target,
        });
        continue;
      }

      const activeKeys = (keyEntries || []).filter((k) => k.enabled !== false && k.secret);
      if (activeKeys.length === 0) {
        this._providerEpoch.set(provider.id, (this._providerEpoch.get(provider.id) || 0) + 1);
        this.inFlight.delete(provider.id);
        const empty = {
          providerId: provider.id,
          name: provider.name,
          checkedAt: new Date(now).toISOString(),
          checkedAtMs: now,
          ok: false,
          supported: true,
          authMode,
          errorCode: 'no_key',
          keys: {},
          summary: null,
        };
        this.byProvider.set(provider.id, empty);
        this._schedulePersist();
        finalResults[i] = empty;
        continue;
      }

      if (
        existing &&
        recordMatchesAuthMode(existing, authMode) &&
        existing.errorCode !== 'no_key' &&
        existing.errorCode !== 'needs_system_token' &&
        this._isCacheFresh(existing, { forceRefresh, ttlSec, now })
      ) {
        finalResults[i] = existing;
        continue;
      }

      bumpEpochIfAuthSwitched();
      const startEpoch = this._getProviderEpoch(provider.id);
      const sameBatchKeyFlight = batchInFlightById.get(provider.id);
      const existingKeyFlight = sameBatchKeyFlight || (!forceRefresh ? this.inFlight.get(provider.id) : null);
      if (existingKeyFlight && existingKeyFlight.authMode === authMode && existingKeyFlight.epoch === startEpoch) {
        joinedInFlight.push({ index: i, provider, authMode, promise: existingKeyFlight.promise });
        continue;
      }
      const keyPlans = [];
      for (const k of activeKeys) {
        const effKeyGroups = k.groupSource === 'inferred' ? [] : getKeyEffectivePackyGroups(k);
        const effKeyGroup = k.groupSource === 'inferred' ? '' : (effKeyGroups[0] || provider.tokenGroup || '');
        const target = resolveBalanceRequestTarget({
          provider: { ...provider, tokenGroup: effKeyGroup },
          baseUrl,
          balanceAuth,
          apiKey: k.secret,
        });
        plannedKeys++;
        if (!target.isUnsupported && target.dedupKey) {
          const compliance = getPackyGroupCompliance(
            {
              id: provider.id,
              templateId: provider.templateId,
              tokenGroup: effKeyGroup,
              unifiedGroups: Boolean(provider.unifiedGroups),
            },
            baseUrl,
            { autoGroups: k.autoGroups || null, keyTokenGroups: effKeyGroups },
          );
          const mustSkip = Boolean(compliance.skipHttpProbe || k.groupSource === 'inferred');
          const existingReq = uniqueRequests.get(target.dedupKey);
          if (existingReq) {
            if (mustSkip) {
              existingReq.forceSkipHttpProbe = true;
            }
          } else {
            const reqEntry = {
              dedupKey: target.dedupKey,
              host: target.host,
              secrets: [k.secret],
              forceSkipHttpProbe: mustSkip,
              executeFn: null,
            };
            reqEntry.executeFn = () =>
              queryKeyBalance({
                providerId: provider.id,
                templateId: provider.templateId,
                tokenGroup: effKeyGroup,
                groupSource: k.groupSource || '',
                unifiedGroups: Boolean(provider.unifiedGroups),
                autoGroups: k.autoGroups || null,
                keyTokenGroups: effKeyGroups,
                baseUrl,
                consoleUrl: balanceAuth?.consoleUrl || provider.consoleUrl || '',
                apiKey: k.secret,
                fetchImpl,
                forceSkipHttpProbe: reqEntry.forceSkipHttpProbe,
              });
            uniqueRequests.set(target.dedupKey, reqEntry);
          }
        }
        keyPlans.push({ keyId: k.id, label: k.label, target, apiKey: k.secret });
      }
      let resolvePlan;
      const planPromise = new Promise((r) => {
        resolvePlan = r;
      });
      const inFlightEntry = { promise: planPromise, authMode, epoch: startEpoch, isBatch: true };
      this.inFlight.set(provider.id, inFlightEntry);
      batchInFlightById.set(provider.id, inFlightEntry);
      pendingPlans.push({
        index: i,
        provider,
        authMode,
        existing,
        startEpoch,
        inFlightEntry,
        resolvePlan,
        type: 'api_key',
        keyPlans,
      });
    }

    let resultsByKey = new Map();
    try {
      resultsByKey = await this._executeHostGroups(uniqueRequests, {
        hostConcurrency,
        batchDelayMs,
        sleepImpl,
        allowRecent: !forceRefresh,
        now,
      });
    } finally {
      const completedAtMs = Date.now();
      for (const plan of pendingPlans) {
        let record;
        if (plan.type === 'system') {
          const bal = plan.target.isUnsupported
            ? {
                ok: false,
                supported: false,
                errorCode: 'unsupported',
                error: 'Console balance endpoint is unavailable.',
                checkedAt: new Date(completedAtMs).toISOString(),
              }
            : resultsByKey.get(plan.target.dedupKey) || {
                ok: false,
                supported: true,
                errorCode: 'query_failed',
                error: 'No response',
                checkedAt: new Date(completedAtMs).toISOString(),
              };
          const isRateLimited = !bal.ok && (bal.status === 429 || bal.errorCode === 'rate_limited');
          if (
            isRateLimited &&
            plan.existing?.ok &&
            plan.existing.summary &&
            recordMatchesAuthMode(plan.existing, plan.authMode)
          ) {
            record = {
              ...plan.existing,
              providerId: plan.provider.id,
              name: plan.provider.name,
              rateLimited: true,
              nextRetryAtMs: completedAtMs + Math.max(60_000, Number(bal?.retryAfterMs) || 0),
              lastError: bal.error || 'HTTP 429: Rate limited',
            };
          } else {
            record = {
              providerId: plan.provider.id,
              name: plan.provider.name,
              checkedAt: new Date(completedAtMs).toISOString(),
              checkedAtMs: completedAtMs,
              ok: Boolean(bal.ok),
              supported: true,
              source: bal.source || 'new-api-system',
              authMode: plan.authMode,
              ...(isRateLimited ? { rateLimited: true, nextRetryAtMs: completedAtMs + Math.max(60_000, Number(bal?.retryAfterMs) || 0) } : {}),
              errorCode: bal.ok ? '' : isRateLimited ? 'rate_limited' : bal.errorCode || 'query_failed',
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
          }
        } else {
          const settled = plan.keyPlans.map(({ keyId, label, target }) => ({
            keyId,
            label,
            bal: target.isUnsupported
              ? {
                  ok: false,
                  supported: false,
                  errorCode: 'unsupported',
                  error: 'Official API keys do not expose balance queries; check provider dashboard.',
                  checkedAt: new Date(completedAtMs).toISOString(),
                }
              : resultsByKey.get(target.dedupKey) || {
                  ok: false,
                  supported: true,
                  errorCode: 'query_failed',
                  error: 'No response',
                  checkedAt: new Date(completedAtMs).toISOString(),
                },
          }));
          record = this._buildProviderRecord({
            provider: plan.provider,
            authMode: plan.authMode,
            existing: plan.existing,
            settled,
            now: completedAtMs,
          });
        }

        if (this._getProviderEpoch(plan.provider.id) === plan.startEpoch) {
          this._deletedProviders.delete(plan.provider.id);
          this.byProvider.set(plan.provider.id, record);
          this._schedulePersist();
        }
        if (this.inFlight.get(plan.provider.id) === plan.inFlightEntry) {
          this.inFlight.delete(plan.provider.id);
        }
        plan.resolvePlan(record);
        finalResults[plan.index] = record;
      }
    }

    if (joinedInFlight.length > 0) {
      const settledJoined = await Promise.allSettled(joinedInFlight.map((j) => j.promise));
      for (let j = 0; j < joinedInFlight.length; j++) {
        const entry = joinedInFlight[j];
        const outcome = settledJoined[j];
        if (outcome.status === 'fulfilled') {
          finalResults[entry.index] = outcome.value;
        } else {
          finalResults[entry.index] = this.byProvider.get(entry.provider.id) || {
            providerId: entry.provider.id,
            name: entry.provider.name,
            checkedAt: new Date(Date.now()).toISOString(),
            checkedAtMs: Date.now(),
            ok: false,
            supported: true,
            authMode: entry.authMode,
            errorCode: 'query_failed',
            error: String(outcome.reason?.message || outcome.reason || 'Query failed'),
            keys: {},
            summary: null,
          };
        }
      }
    }

    return {
      results: finalResults,
      stats: {
        providers: items.length,
        plannedKeys,
        uniqueRequests: uniqueRequests.size,
        deduped: Math.max(0, plannedKeys - uniqueRequests.size),
      },
    };
  }

  _isCacheFresh(existing, { forceRefresh = false, ttlSec = DEFAULT_BALANCE_TTL_SEC, now = Date.now() } = {}) {
    if (!existing) return false;
    const checkedMs = parseFiniteMs(existing);
    const ageMs = now - checkedMs;
    if (!Number.isFinite(ageMs) || ageMs < 0) return false;

    if (forceRefresh) {
      // Honor active 429 rate-limit backoff even on manual refreshes to prevent anti-ban/429 amplification
      if (existing.rateLimited && Number.isFinite(existing.nextRetryAtMs) && now < existing.nextRetryAtMs) {
        return true;
      }
      // Gentle burst guard applies only to successful cached snapshots so users can immediately retry failed queries
      return Boolean(existing.ok) && ageMs < MANUAL_BURST_GUARD_SEC * 1000;
    }
    if (Number.isFinite(existing.nextRetryAtMs) && now < existing.nextRetryAtMs) {
      return true;
    }
    const effectiveTtlSec =
      existing.errorCode === 'unsupported'
        ? Math.max(ttlSec, UNSUPPORTED_CACHE_TTL_SEC)
        : !existing.ok
          ? Math.min(ttlSec, 20)
          : ttlSec;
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
    if (!provider?.id || FORBIDDEN_KEYS.has(provider.id)) {
      return {
        providerId: '',
        name: '',
        checkedAt: new Date(now).toISOString(),
        checkedAtMs: now,
        ok: false,
        supported: false,
        authMode: 'api_key',
        errorCode: 'invalid_provider',
        error: 'Invalid provider ID.',
        keys: {},
        summary: null,
      };
    }
    const hasSystemAuth = Boolean(
      balanceAuth?.systemAccessToken && String(balanceAuth?.userId ?? '').trim(),
    );
    const authMode = hasSystemAuth ? 'system' : 'api_key';
    const recordMatchesAuthMode = (rec) => {
      if (!rec) return false;
      const recMode = rec.authMode || (rec.source === 'new-api-system' ? 'system' : 'api_key');
      return recMode === authMode;
    };

    const existingInFlight = this.inFlight.get(provider.id);
    const currentEpoch = this._getProviderEpoch(provider.id);
    if (existingInFlight && (existingInFlight.authMode !== authMode || existingInFlight.epoch !== currentEpoch)) {
      this._providerEpoch.set(provider.id, (this._providerEpoch.get(provider.id) || 0) + 1);
      this.inFlight.delete(provider.id);
    }

    // PackyCode / New-API console balance mode: uses System Access Token + New-Api-User against console origin
    // (does not require probing API keys on cf.api.fan / slb-v1.api.fan, which PackyCode docs explicitly forbid/do not support).
    if (hasSystemAuth) {
      const existing = this.byProvider.get(provider.id);
      if (
        existing &&
        recordMatchesAuthMode(existing) &&
        existing.errorCode !== 'no_key' &&
        existing.errorCode !== 'needs_system_token' &&
        this._isCacheFresh(existing, { forceRefresh, ttlSec, now })
      ) {
        return existing;
      }
      if (forceRefresh && this.inFlight.has(provider.id)) {
        this._providerEpoch.set(provider.id, (this._providerEpoch.get(provider.id) || 0) + 1);
        this.inFlight.delete(provider.id);
      }
      const activeEntry = this.inFlight.get(provider.id);
      const startEpoch = this._getProviderEpoch(provider.id);
      if (activeEntry && activeEntry.authMode === authMode && activeEntry.epoch === startEpoch) {
        return activeEntry.promise;
      }
      const promise = (async () => {
        const target = resolveBalanceRequestTarget({ provider, baseUrl, balanceAuth });
        const isPacky = isPackyCodeProvider(provider, baseUrl);
        const resolvedConsoleUrl =
          balanceAuth.consoleUrl ||
          provider.consoleUrl ||
          (isPacky ? PACKYCODE_CONSOLE_URL : getOrigin(baseUrl));
        const bal = target.isUnsupported
          ? {
              ok: false,
              supported: false,
              errorCode: 'unsupported',
              error: 'Console balance endpoint is unavailable.',
              checkedAt: new Date().toISOString(),
            }
          : await this._runSharedCredentialRequest({
              dedupKey: target.dedupKey,
              allowRecent: !forceRefresh,
              now,
              executeFn: () =>
                queryNewApiSystemBalance({
                  consoleUrl: resolvedConsoleUrl,
                  systemAccessToken: balanceAuth.systemAccessToken,
                  userId: balanceAuth.userId,
                  fetchImpl,
                }),
            });
        const checkedAtMs = Date.now();
        // Mirror refreshProvidersBatch(): a pure HTTP 429 must not clobber the last-known-good
        // snapshot — preserve its summary/keys/checkedAt and only flag rate-limit metadata.
        const isRateLimited = !bal.ok && (bal.status === 429 || bal.errorCode === 'rate_limited');
        if (
          isRateLimited &&
          existing?.ok &&
          recordMatchesAuthMode(existing)
        ) {
          const backoffMs = Math.max(60_000, Number(bal.retryAfterMs) || 0);
          const preserved = {
            ...existing,
            providerId: provider.id,
            name: provider.name,
            ok: true,
            rateLimited: true,
            rateLimitedAtMs: checkedAtMs,
            staleDueToRateLimit: true,
            nextRetryAtMs: checkedAtMs + backoffMs,
            lastError: bal.error || 'HTTP 429: Rate limited',
          };
          if (this._getProviderEpoch(provider.id) === startEpoch) {
            this._deletedProviders.delete(provider.id);
            this.byProvider.set(provider.id, preserved);
            this._schedulePersist();
          }
          return preserved;
        }
        const record = {
          providerId: provider.id,
          name: provider.name,
          checkedAt: new Date(checkedAtMs).toISOString(),
          checkedAtMs,
          ok: Boolean(bal.ok),
          supported: true,
          source: bal.source || 'new-api-system',
          authMode,
          ...(isRateLimited ? { rateLimited: true, nextRetryAtMs: checkedAtMs + Math.max(60_000, Number(bal?.retryAfterMs) || 0) } : {}),
          errorCode: bal.ok ? '' : isRateLimited ? 'rate_limited' : bal.errorCode || 'query_failed',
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
        if (this._getProviderEpoch(provider.id) === startEpoch) {
          this._deletedProviders.delete(provider.id);
          this.byProvider.set(provider.id, record);
          this._schedulePersist();
        }
        return record;
      })();
      const entry = { promise, authMode, epoch: startEpoch };
      this.inFlight.set(provider.id, entry);
      try {
        return await promise;
      } finally {
        if (this.inFlight.get(provider.id) === entry) {
          this.inFlight.delete(provider.id);
        }
      }
    }

    const activeKeys = (keyEntries || []).filter((k) => k.enabled !== false && k.secret);
    if (activeKeys.length === 0) {
      this._providerEpoch.set(provider.id, (this._providerEpoch.get(provider.id) || 0) + 1);
      this.inFlight.delete(provider.id);
      const empty = {
        providerId: provider.id,
        name: provider.name,
        checkedAt: new Date(now).toISOString(),
        checkedAtMs: now,
        ok: false,
        supported: true,
        authMode,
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
      recordMatchesAuthMode(existing) &&
      existing.errorCode !== 'no_key' &&
      existing.errorCode !== 'needs_system_token' &&
      this._isCacheFresh(existing, { forceRefresh, ttlSec, now })
    ) {
      return existing;
    }

    if (forceRefresh && this.inFlight.has(provider.id)) {
      this._providerEpoch.set(provider.id, (this._providerEpoch.get(provider.id) || 0) + 1);
      this.inFlight.delete(provider.id);
    }
    const activeEntry = this.inFlight.get(provider.id);
    const startEpoch = this._getProviderEpoch(provider.id);
    if (activeEntry && activeEntry.authMode === authMode && activeEntry.epoch === startEpoch) {
      return activeEntry.promise;
    }

    const promise = (async () => {
      // Query enabled keys through deduplicated, per-host paced batches (concurrency 2, 250ms delay, 429 breaker)
      const uniqueRequests = new Map();
      const keyPlans = [];
      for (const k of activeKeys) {
        const effKeyGroups = k.groupSource === 'inferred' ? [] : getKeyEffectivePackyGroups(k);
        const effKeyGroup = k.groupSource === 'inferred' ? '' : (effKeyGroups[0] || provider.tokenGroup || '');
        const target = resolveBalanceRequestTarget({
          provider: { ...provider, tokenGroup: effKeyGroup },
          baseUrl,
          balanceAuth,
          apiKey: k.secret,
        });
        if (!target.isUnsupported && target.dedupKey) {
          const compliance = getPackyGroupCompliance(
            {
              id: provider.id,
              templateId: provider.templateId,
              tokenGroup: effKeyGroup,
              unifiedGroups: Boolean(provider.unifiedGroups),
            },
            baseUrl,
            { autoGroups: k.autoGroups || null, keyTokenGroups: effKeyGroups },
          );
          const mustSkip = Boolean(compliance.skipHttpProbe || k.groupSource === 'inferred');
          const existingReq = uniqueRequests.get(target.dedupKey);
          if (existingReq) {
            if (mustSkip) {
              existingReq.forceSkipHttpProbe = true;
            }
          } else {
            const reqEntry = {
              dedupKey: target.dedupKey,
              host: target.host,
              secrets: [k.secret],
              forceSkipHttpProbe: mustSkip,
              executeFn: null,
            };
            reqEntry.executeFn = () =>
              queryKeyBalance({
                providerId: provider.id,
                templateId: provider.templateId,
                tokenGroup: effKeyGroup,
                groupSource: k.groupSource || '',
                unifiedGroups: Boolean(provider.unifiedGroups),
                autoGroups: k.autoGroups || null,
                keyTokenGroups: effKeyGroups,
                baseUrl,
                consoleUrl: balanceAuth?.consoleUrl || provider.consoleUrl || '',
                apiKey: k.secret,
                fetchImpl,
                forceSkipHttpProbe: reqEntry.forceSkipHttpProbe,
              });
            uniqueRequests.set(target.dedupKey, reqEntry);
          }
        }
        keyPlans.push({ keyId: k.id, label: k.label, target });
      }
      const resultsByKey = await this._executeHostGroups(uniqueRequests, {
        hostConcurrency: BALANCE_HOST_CONCURRENCY,
        batchDelayMs: BALANCE_HOST_BATCH_DELAY_MS,
        sleepImpl: defaultSleep,
        allowRecent: !forceRefresh,
        now,
      });
      const completedAtMs = Date.now();
      const settled = keyPlans.map(({ keyId, label, target }) => ({
        keyId,
        label,
        bal: target.isUnsupported
          ? {
              ok: false,
              supported: false,
              errorCode: 'unsupported',
              error: 'Official API keys do not expose balance queries; check provider dashboard.',
              checkedAt: new Date(completedAtMs).toISOString(),
            }
          : resultsByKey.get(target.dedupKey) || {
              ok: false,
              supported: true,
              errorCode: 'query_failed',
              error: 'No response',
              checkedAt: new Date(completedAtMs).toISOString(),
            },
      }));
      const record = this._buildProviderRecord({
        provider,
        authMode,
        existing,
        settled,
        now: completedAtMs,
      });
        if (this._getProviderEpoch(provider.id) === startEpoch) {
          this._deletedProviders.delete(provider.id);
          this.byProvider.set(provider.id, record);
          this._schedulePersist();
        }
        return record;
      })();

    const entry = { promise, authMode, epoch: startEpoch };
    this.inFlight.set(provider.id, entry);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(provider.id) === entry) {
        this.inFlight.delete(provider.id);
      }
    }
  }

  /**
   * Incrementally refresh balances/usage for a specific subset of newly added keys (`targetKeyIds`),
   * preserving cached results for untouched keys and capping requests at `maxKeys` (default 10)
   * with per-host pacing (concurrency <= 2, 250ms spacing, HTTP 429 breaker).
   */
  async refreshKeysIncremental({
    provider,
    baseUrl,
    keyEntries = [],
    targetKeyIds = [],
    balanceAuth = null,
    maxKeys = 10,
    fetchImpl = fetch,
    now = Date.now(),
    hostConcurrency = BALANCE_HOST_CONCURRENCY,
    batchDelayMs = BALANCE_HOST_BATCH_DELAY_MS,
    sleepImpl = defaultSleep,
  } = {}) {
    if (!provider?.id || FORBIDDEN_KEYS.has(provider.id)) {
      return { record: null, queriedResults: {}, skippedCount: 0, rateLimited: false };
    }
    const targetSet = new Set(Array.isArray(targetKeyIds) ? targetKeyIds.filter(Boolean) : []);
    const matchedKeys = (keyEntries || []).filter(
      (k) => k && k.id && targetSet.has(k.id) && k.enabled !== false && k.secret,
    );
    const cap = Math.max(1, Math.floor(Number(maxKeys) || 10));
    const batchKeys = matchedKeys.slice(0, cap);
    const skippedCount = Math.max(0, matchedKeys.length - batchKeys.length);

    const hasSystemAuth = Boolean(
      balanceAuth?.systemAccessToken && String(balanceAuth?.userId ?? '').trim(),
    );
    const authMode = hasSystemAuth ? 'system' : 'api_key';
    const isPacky = isPackyCodeProvider(provider, baseUrl);
    const existing = this.byProvider.get(provider.id) || null;
    const startEpoch = this._getProviderEpoch(provider.id);

    const uniqueRequests = new Map();
    let sysTarget = null;
    if (hasSystemAuth) {
      sysTarget = resolveBalanceRequestTarget({ provider, baseUrl, balanceAuth });
      if (!sysTarget.isUnsupported && sysTarget.dedupKey && !uniqueRequests.has(sysTarget.dedupKey)) {
        const resolvedConsoleUrl =
          balanceAuth.consoleUrl ||
          provider.consoleUrl ||
          (isPacky ? PACKYCODE_CONSOLE_URL : getOrigin(baseUrl));
        uniqueRequests.set(sysTarget.dedupKey, {
          dedupKey: sysTarget.dedupKey,
          host: sysTarget.host,
          secrets: [balanceAuth.systemAccessToken],
          executeFn: () =>
            queryNewApiSystemBalance({
              consoleUrl: resolvedConsoleUrl,
              systemAccessToken: balanceAuth.systemAccessToken,
              userId: balanceAuth.userId,
              fetchImpl,
            }),
        });
      }
    }

    const keyPlans = [];
    for (const k of batchKeys) {
      if (hasSystemAuth && !isPacky) {
        continue;
      }
      const effKeyGroups = getKeyEffectivePackyGroups(k);
      const effGroup = effKeyGroups[0] || provider.tokenGroup || '';
      const target = hasSystemAuth && isPacky
        ? (() => {
            const consoleOrigin = getOrigin(balanceAuth?.consoleUrl || provider.consoleUrl || PACKYCODE_CONSOLE_URL);
            if (!consoleOrigin) return { host: '', dedupKey: '', isUnsupported: true };
            return {
              host: normalizeHostname(consoleOrigin),
              dedupKey: `packy-inc|${consoleOrigin}/api/usage/token/|${hashCredential(k.secret)}`,
              isUnsupported: false,
            };
          })()
        : resolveBalanceRequestTarget({
            provider: { ...provider, tokenGroup: effGroup },
            baseUrl,
            balanceAuth: null,
            apiKey: k.secret,
          });
      if (!target.isUnsupported && target.dedupKey && !uniqueRequests.has(target.dedupKey)) {
        const safeGroups = k.groupSource === 'inferred' ? [] : effKeyGroups;
        const safeGroup = k.groupSource === 'inferred' ? '' : effGroup;
        const compliance = getPackyGroupCompliance(
          {
            id: provider.id,
            templateId: provider.templateId,
            tokenGroup: safeGroup,
            unifiedGroups: Boolean(provider.unifiedGroups),
          },
          baseUrl,
          { autoGroups: k.autoGroups || null, keyTokenGroups: safeGroups },
        );
        const mustSkip = Boolean(compliance.skipHttpProbe || k.groupSource === 'inferred');
        uniqueRequests.set(target.dedupKey, {
          dedupKey: target.dedupKey,
          host: target.host,
          secrets: [k.secret],
          executeFn: () =>
            hasSystemAuth && isPacky
              ? queryPackyTokenUsage({
                  consoleUrl: balanceAuth?.consoleUrl || provider.consoleUrl || PACKYCODE_CONSOLE_URL,
                  apiKey: k.secret,
                  fetchImpl,
                }).then((r) => ({
                  ...r,
                  checkedAt: new Date().toISOString(),
                  error: r.error ? safeShortMessage(r.error, [k.secret], 140) : '',
                }))
              : queryKeyBalance({
                  providerId: provider.id,
                  templateId: provider.templateId,
                  tokenGroup: safeGroup,
                  groupSource: k.groupSource || '',
                  unifiedGroups: Boolean(provider.unifiedGroups),
                  autoGroups: k.autoGroups || null,
                  keyTokenGroups: safeGroups,
                  baseUrl,
                  consoleUrl: balanceAuth?.consoleUrl || provider.consoleUrl || '',
                  apiKey: k.secret,
                  fetchImpl,
                  forceSkipHttpProbe: mustSkip,
                }),
        });
      }
      keyPlans.push({ keyId: k.id, label: k.label, target });
    }

    const resultsByKey = await this._executeHostGroups(uniqueRequests, {
      hostConcurrency,
      batchDelayMs,
      sleepImpl,
      allowRecent: false,
      now,
    });
    const completedAtMs = Date.now();
    const queriedResults = {};
    let rateLimited = false;

    for (const { keyId, label, target } of keyPlans) {
      const bal = target.isUnsupported
        ? {
            ok: false,
            supported: false,
            errorCode: 'unsupported',
            error: 'Official API keys do not expose balance queries; check provider dashboard.',
            checkedAt: new Date(completedAtMs).toISOString(),
          }
        : resultsByKey.get(target.dedupKey) || {
            ok: false,
            supported: true,
            errorCode: 'query_failed',
            error: 'No response',
            checkedAt: new Date(completedAtMs).toISOString(),
          };
      if (!bal.ok && (bal.status === 429 || bal.errorCode === 'rate_limited')) {
        rateLimited = true;
      }
      queriedResults[keyId] = { ...bal, label };
    }

    let record;
    if (hasSystemAuth) {
      const sysBal =
        !sysTarget || sysTarget.isUnsupported
          ? {
              ok: false,
              supported: false,
              errorCode: 'unsupported',
              error: 'Console balance endpoint is unavailable.',
              checkedAt: new Date(completedAtMs).toISOString(),
            }
          : resultsByKey.get(sysTarget.dedupKey) || {
              ok: false,
              supported: true,
              errorCode: 'query_failed',
              error: 'No response',
              checkedAt: new Date(completedAtMs).toISOString(),
            };
      if (!sysBal.ok && (sysBal.status === 429 || sysBal.errorCode === 'rate_limited')) {
        rateLimited = true;
      }
      const existingKeys = existing?.keys && typeof existing.keys === 'object' ? { ...existing.keys } : {};
      for (const [kId, val] of Object.entries(queriedResults)) {
        if (!FORBIDDEN_KEYS.has(kId)) existingKeys[kId] = val;
      }
      existingKeys.account = { ...sysBal, label: 'Account' };
      const sysIsRateLimited = !sysBal.ok && (sysBal.status === 429 || sysBal.errorCode === 'rate_limited');
      if (sysIsRateLimited && existing?.ok && existing.summary) {
        record = {
          ...existing,
          providerId: provider.id,
          name: provider.name,
          keys: existingKeys,
          rateLimited: true,
          nextRetryAtMs: completedAtMs + Math.max(60_000, Number(sysBal?.retryAfterMs) || 0),
          lastError: sysBal.error || 'HTTP 429: Rate limited',
        };
      } else {
        record = {
          providerId: provider.id,
          name: provider.name,
          checkedAt: new Date(completedAtMs).toISOString(),
          checkedAtMs: completedAtMs,
          ok: Boolean(sysBal.ok),
          supported: true,
          source: sysBal.source || 'new-api-system',
          authMode,
          ...(sysIsRateLimited ? { rateLimited: true, nextRetryAtMs: completedAtMs + Math.max(60_000, Number(sysBal?.retryAfterMs) || 0) } : {}),
          errorCode: sysBal.ok ? '' : sysIsRateLimited ? 'rate_limited' : sysBal.errorCode || 'query_failed',
          error: sysBal.ok ? '' : sysBal.error || '',
          keys: existingKeys,
          summary: sysBal.ok
            ? {
                currency: sysBal.currency || 'USD',
                remaining: sysBal.remaining,
                used: sysBal.used,
                total: sysBal.total,
                remainingPercent: sysBal.remainingPercent,
                unlimited: Boolean(sysBal.unlimited),
                queriedKeys: 1,
                accountScoped: true,
              }
            : null,
        };
      }
    } else {
      const mergedSettled = [];
      const activeIds = new Set((keyEntries || []).filter((k) => k && k.id).map((k) => k.id));
      if (existing?.keys && typeof existing.keys === 'object' && (existing.authMode || 'api_key') === 'api_key') {
        for (const [kId, prevBal] of Object.entries(existing.keys)) {
          if (kId === 'account' || FORBIDDEN_KEYS.has(kId) || !activeIds.has(kId)) continue;
          if (Object.hasOwn(queriedResults, kId)) continue;
          mergedSettled.push({ keyId: kId, label: prevBal?.label || kId, bal: prevBal });
        }
      }
      for (const [kId, bal] of Object.entries(queriedResults)) {
        mergedSettled.push({ keyId: kId, label: bal?.label || kId, bal });
      }
      record = this._buildProviderRecord({
        provider,
        authMode,
        existing,
        settled: mergedSettled,
        now: completedAtMs,
      });
    }

    if (this._getProviderEpoch(provider.id) === startEpoch) {
      this._deletedProviders.delete(provider.id);
      this.byProvider.set(provider.id, record);
      this._schedulePersist();
    }

    return { record, queriedResults, skippedCount, rateLimited };
  }
}
