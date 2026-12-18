/**
 * Failure classification & cooldown computation.
 * Prevents misclassifying client errors (400 / bad model) as key or provider outages.
 */

import { safeShortMessage } from './redactor.mjs';

export const FAILURE_KINDS = Object.freeze({
  AUTH_INVALID: 'auth_invalid',
  QUOTA_EXHAUSTED: 'quota_exhausted',
  RATE_LIMITED: 'rate_limited',
  TRANSIENT_NETWORK: 'transient_network',
  CLIENT_ERROR: 'client_error',
  PERMISSION_DENIED: 'permission_denied',
  CLI_MISSING: 'cli_missing',
  ABORTED: 'aborted',
  UNKNOWN: 'unknown',
});

export function parseRetryAfterMs(headers, text = '') {
  const raw =
    headers?.['retry-after'] ??
    headers?.['Retry-After'] ??
    (typeof headers?.get === 'function' ? headers.get('retry-after') : undefined);
  if (raw) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 3600_000);
    const dateMs = Date.parse(String(raw));
    if (Number.isFinite(dateMs) && dateMs > Date.now()) {
      return Math.min(dateMs - Date.now(), 3600_000);
    }
  }
  const secMatch = /retry[\s_-]*after[:\s]+(\d+)\s*s?/iu.exec(text) || /try again in\s+(\d+)\s*s/iu.exec(text);
  if (secMatch) {
    const secs = Number(secMatch[1]);
    if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 3600_000);
  }
  return null;
}

export function parseResetTimeIso(text = '') {
  const isoMatch = /\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/u.exec(text);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed) && parsed > Date.now()) {
      return new Date(parsed).toISOString();
    }
  }
  return null;
}

export function classifyFailure(input = {}, options = {}) {
  const {
    status = null,
    stderr = '',
    stdout = '',
    message = '',
    code = '',
    headers = null,
    timedOut = false,
    aborted = false,
    secrets = [],
  } = input;

  const {
    rateLimitCooldownSec = 60,
    networkCooldownSec = 30,
    quotaExhaustedCooldownSec = 1800,
    now = Date.now(),
  } = options;

  // Never run bare HTTP status/not-found regexes across arbitrary model/test stdout;
  // prefer structured error channels (message, stderr, code) and fall back to tail of stdout only if empty.
  const primaryErr = `${message}\n${stderr}\n${code}`.trim();
  const stdoutTail = String(stdout ?? '').slice(-600);
  const scanText = primaryErr || stdoutTail;
  const summary = safeShortMessage(message || stderr || stdoutTail || code || `HTTP ${status ?? 'error'}`, secrets);

  if (aborted || /AbortError|cancelled by user|user aborted|Process aborted by user/iu.test(scanText)) {
    return {
      kind: FAILURE_KINDS.ABORTED,
      retryable: false,
      globalFatal: true,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary: summary || 'Task aborted',
    };
  }

  // Headless CLI permission auto-deny (e.g. agy headless command permission denied)
  // Skip this provider slot and allow failover to the next provider without false network cooldown.
  if (/required the ["']?[^"'\n]+["']? permission.*auto-denied|headless mode cannot prompt/iu.test(scanText)) {
    return {
      kind: FAILURE_KINDS.PERMISSION_DENIED,
      retryable: true,
      skipSlotOnly: true,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary: summary || 'Headless CLI permission auto-denied',
    };
  }

  if (
    code === 'ENOENT' ||
    (status == null &&
      /(?:command not found|not installed|cli_missing|is not recognized as an internal or external command|spawn .* ENOENT)/iu.test(scanText) &&
      !/model/iu.test(scanText))
  ) {
    return {
      kind: FAILURE_KINDS.CLI_MISSING,
      retryable: true,
      skipSlotOnly: true,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary: summary || 'CLI executable not found',
    };
  }

  // 400 / client request errors: never burn through keys on the same provider;
  // only context_length_exceeded is globally fatal — model_not_found / 404 skips to next provider slot.
  if (
    status === 400 ||
    status === 404 ||
    status === 422 ||
    /invalid_request_error|context_length_exceeded|maximum context length|model_not_found|does not exist|invalid model selection|unsupported parameter/iu.test(scanText)
  ) {
    const globalFatal = /context_length_exceeded|maximum context length/iu.test(scanText);
    return {
      kind: FAILURE_KINDS.CLIENT_ERROR,
      retryable: false,
      globalFatal,
      skipSlotOnly: !globalFatal,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary,
    };
  }

  // 402 / quota exhausted / rolling subscription limit
  if (
    status === 402 ||
    /insufficient_quota|quota[_\s-]*exceeded|out of quota|usage limit|weekly limit|5-hour|five-hour|billing_hard_limit|credit balance is too low|余额不足|额度不足|额度已用尽/iu.test(scanText)
  ) {
    const resetIso = parseResetTimeIso(scanText);
    const cooldownMs = resetIso
      ? Math.max(10_000, Date.parse(resetIso) - now)
      : quotaExhaustedCooldownSec * 1000;
    return {
      kind: FAILURE_KINDS.QUOTA_EXHAUSTED,
      retryable: true,
      penalizeKey: true,
      keyStatus: 'exhausted',
      cooldownMs,
      resetAt: resetIso || new Date(now + cooldownMs).toISOString(),
      summary,
    };
  }

  // PackyCode / Codex upstream account-pool transient 403 (`usage_not_included`):
  // Official PackyCode FAQ documents this as a single upstream pool account glitch, NOT an invalid user API key.
  // Retry the same key briefly without marking the key `invalid`.
  if (/usage_not_included|usage not included in your plan/iu.test(scanText)) {
    const cooldownMs = Math.min(networkCooldownSec * 1000, 15_000);
    return {
      kind: FAILURE_KINDS.TRANSIENT_NETWORK,
      retryable: true,
      sameKeyRetry: true,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs,
      resetAt: new Date(now + cooldownMs).toISOString(),
      summary,
    };
  }

  // 401 / 403 / authentication failure
  if (
    status === 401 ||
    status === 403 ||
    /invalid_api_key|incorrect api key|authentication required|authentication_error|unauthorized|forbidden|not logged in|please login/iu.test(scanText)
  ) {
    return {
      kind: FAILURE_KINDS.AUTH_INVALID,
      retryable: true,
      penalizeKey: true,
      keyStatus: 'invalid',
      cooldownMs: 0,
      resetAt: null,
      summary,
    };
  }

  // 429 / rate limited
  if (status === 429 || /rate[_\s-]*limit|too many requests|HTTP\s*429\b/iu.test(scanText)) {
    const retryMs = parseRetryAfterMs(headers, scanText) ?? rateLimitCooldownSec * 1000;
    return {
      kind: FAILURE_KINDS.RATE_LIMITED,
      retryable: true,
      penalizeKey: true,
      keyStatus: 'cooldown',
      cooldownMs: retryMs,
      resetAt: new Date(now + retryMs).toISOString(),
      summary,
    };
  }

  // 5xx / network / timeout
  if (
    timedOut ||
    (typeof status === 'number' && status >= 500 && status <= 599) ||
    /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR|socket hang up|fetch failed|overloaded|bad gateway|service unavailable|gateway timeout|HTTP\s*50[0234]\b/iu.test(scanText)
  ) {
    const cooldownMs = networkCooldownSec * 1000;
    return {
      kind: FAILURE_KINDS.TRANSIENT_NETWORK,
      retryable: true,
      penalizeKey: true,
      keyStatus: 'cooldown',
      cooldownMs,
      resetAt: new Date(now + cooldownMs).toISOString(),
      summary: timedOut ? `Timed out: ${summary}` : summary,
    };
  }

  return {
    kind: FAILURE_KINDS.UNKNOWN,
    retryable: true,
    penalizeKey: false,
    keyStatus: null,
    cooldownMs: networkCooldownSec * 1000,
    resetAt: new Date(now + networkCooldownSec * 1000).toISOString(),
    summary: summary || 'Unknown execution error',
  };
}
