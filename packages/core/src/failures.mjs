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
  TIMEOUT: 'timeout',
  ABORTED: 'aborted',
  UNKNOWN: 'unknown',
});

export function parseRetryAfterMs(headers, text = '', now = Date.now()) {
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  let raw;
  if (typeof headers?.get === 'function') {
    raw = headers.get('retry-after');
  } else if (headers && typeof headers === 'object') {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === 'retry-after');
    raw = key ? headers[key] : undefined;
  }
  if (Array.isArray(raw)) {
    raw = raw.find((v) => v !== undefined && v !== null && String(v).trim() !== '');
  }
  if (raw !== undefined && raw !== null) {
    let s = String(raw).trim();
    if (s.includes(',') && !/[a-zA-Z]/u.test(s)) {
      s = s.split(',').map((p) => p.trim()).find(Boolean) || '';
    }
    if (s !== '') {
      if (/^[+-]?\d+(?:\.\d+)?$/u.test(s)) {
        const secs = Number(s);
        if (Number.isFinite(secs) && secs >= 0) return Math.min(Math.round(secs * 1000), 3600_000);
        return null;
      }
      if (/[a-zA-Z]/u.test(s) || /^\d{4}-\d{2}-\d{2}/u.test(s)) {
        const dateMs = Date.parse(s);
        if (Number.isFinite(dateMs)) {
          return dateMs > safeNow ? Math.min(dateMs - safeNow, 3600_000) : 0;
        }
      }
    }
  }
  const isoTextMatch = /retry[\s_-]*after[:\s]+(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/iu.exec(
    text,
  );
  if (isoTextMatch) {
    const dateMs = Date.parse(isoTextMatch[1]);
    if (Number.isFinite(dateMs)) {
      return dateMs > safeNow ? Math.min(dateMs - safeNow, 3600_000) : 0;
    }
  }
  const unitMatch =
    /retry[\s_-]*after[:\s]+(\d+(?:\.\d+)?)(?!\d|\.\d)(?:\s*(ms|s)(?![a-zA-Z])|(?!\s*[a-zA-Z]|[-/:]))/iu.exec(text) ||
    /try again in\s+(\d+(?:\.\d+)?)(?!\d|\.\d)\s*(ms|s)(?![a-zA-Z])/iu.exec(text);
  if (unitMatch) {
    const value = Number(unitMatch[1]);
    const unit = (unitMatch[2] || 's').toLowerCase();
    if (Number.isFinite(value) && value >= 0) {
      const ms = unit === 'ms' ? value : value * 1000;
      return Math.min(Math.round(ms), 3600_000);
    }
  }
  return null;
}

const MAX_RESET_HORIZON_MS = 30 * 24 * 60 * 60 * 1000; // Cap implausible upstream reset timestamps at 30 days
const MAX_COOLDOWN_SEC = 30 * 24 * 60 * 60;

const ISO_TIMESTAMP_GLOBAL_RE = /\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/gu;
const RESET_CONTEXT_BOUNDARY_RE =
  /(?:^|[^A-Za-z0-9]|_)(?:reset|resets|retry|available|renew|until|after)(?:$|[^A-Za-z0-9]|_)/iu;
const RESET_CONTEXT_CAMEL_RE =
  /(?:(?<=[a-z])(?:Reset|Resets|Retry|Available|Renew)|\b(?:reset|resets|retry|available|renew))(?=[A-Z])/u;

function hasResetContext(prefix) {
  return RESET_CONTEXT_BOUNDARY_RE.test(prefix) || RESET_CONTEXT_CAMEL_RE.test(prefix);
}

export function parseResetTimeIso(text = '', now = Date.now(), { requireResetContext = false } = {}) {
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const src = String(text ?? '');
  let firstFuture = null;
  for (const match of src.matchAll(ISO_TIMESTAMP_GLOBAL_RE)) {
    const parsed = Date.parse(match[1]);
    if (!Number.isFinite(parsed) || parsed <= safeNow) continue;
    const iso = new Date(Math.min(parsed, safeNow + MAX_RESET_HORIZON_MS)).toISOString();
    const idx = match.index ?? 0;
    const prefix = src.slice(Math.max(0, idx - 32), idx);
    if (hasResetContext(prefix)) {
      return iso;
    }
    if (!firstFuture) {
      firstFuture = iso;
    }
  }
  return requireResetContext ? null : firstFuture;
}

function clampCooldownSec(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_COOLDOWN_SEC) : fallback;
}

export function classifyFailure(input = {}, options = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const safeOptions = options && typeof options === 'object' ? options : {};
  const {
    status = null,
    stderr = '',
    stdout = '',
    message = '',
    code = '',
    cause = null,
    headers = null,
    timedOut = false,
    timeoutReason = '',
    nonRetryable = false,
    agyErrorReason = '',
    agyErrorStatus = '',
    aborted = false,
    secrets = [],
  } = safeInput;

  const {
    rateLimitCooldownSec = 60,
    networkCooldownSec = 30,
    quotaExhaustedCooldownSec = 1800,
    now: rawNow = Date.now(),
  } = safeOptions;

  const safeNow = Number.isFinite(Number(rawNow)) ? Number(rawNow) : Date.now();
  const safeRateLimitSec = clampCooldownSec(rateLimitCooldownSec, 60);
  const safeNetworkSec = clampCooldownSec(networkCooldownSec, 30);
  const safeQuotaSec = clampCooldownSec(quotaExhaustedCooldownSec, 1800);
  const causeCode = String(code || cause?.code || '').trim();

  // Never run bare HTTP status/not-found regexes across arbitrary model/test stdout;
  // prefer structured error channels (message, stderr, code) and fall back to tail of stdout only if empty.
  const primaryErr = `${message}\n${stderr}\n${code}\n${causeCode}`.trim();
  const stdoutTail = String(stdout ?? '').slice(-600);
  const scanText = primaryErr || stdoutTail;
  const summarySource =
    [message, stderr, stdoutTail, causeCode].map((v) => String(v ?? '').trim()).find(Boolean) ||
    `HTTP ${status ?? 'error'}`;
  const summary = safeShortMessage(summarySource, secrets);

  if (aborted) {
    return {
      kind: FAILURE_KINDS.ABORTED,
      retryable: false,
      globalFatal: true,
      providerOutage: false,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary: summary || 'Task aborted',
    };
  }

  // Dedicated process timeout classification (idle / hard_cap / wall from runChildProcess):
  // Skip this slot immediately without provider-wide cooldown or key penalty.
  if (timedOut && (timeoutReason === 'idle' || timeoutReason === 'hard_cap' || timeoutReason === 'wall')) {
    return {
      kind: FAILURE_KINDS.TIMEOUT,
      retryable: true,
      skipSlotOnly: true,
      providerOutage: false,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      slotCooldownMs: Math.min(safeNetworkSec * 1000, 60_000),
      resetAt: null,
      summary: summary || 'Process timed out',
    };
  }

  if (causeCode === 'ENOENT') {
    return {
      kind: FAILURE_KINDS.CLI_MISSING,
      retryable: true,
      skipSlotOnly: true,
      providerOutage: false,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary: summary || 'CLI executable not found',
    };
  }

  // PackyCode / Codex upstream account-pool transient 403 (`usage_not_included`):
  // Official PackyCode FAQ documents this as a single upstream pool account glitch, NOT an invalid user API key.
  // Retry the same key briefly without marking the key `invalid`.
  if (/usage_not_included|usage not included in your plan/iu.test(scanText)) {
    const cooldownMs = Math.min(safeNetworkSec * 1000, 15_000);
    return {
      kind: FAILURE_KINDS.TRANSIENT_NETWORK,
      retryable: true,
      sameKeyRetry: true,
      providerOutage: false,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs,
      resetAt: new Date(safeNow + cooldownMs).toISOString(),
      summary,
    };
  }

  const billingQuotaRe =
    /insufficient_quota|quota[_\s-]*exceeded|out of quota|out of credits?|credits? (?:are )?(?:exhausted|exceeded|too low)|credit balance is too low|no credits|billing_hard_limit|usage limit|weekly limit|5-hour|five-hour|余额不足|额度不足|额度已用尽/iu;

  const tlsCertRe =
    /x509:\s*certificate|tls\s+certificate|certificate\s+(?:verify|verification|check)\s+failed|certificate\s+has\s+expired|unable\s+to\s+verify\s+(?:the\s+)?(?:first|leaf)\s+certificate|self[- ]signed\s+certificate|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|ERR_TLS_CERT_ALTNAME_INVALID|tls_cert(?:ificate)?_error|certificate_error/iu;
  const isTlsCertReason = /^(?:tls_error|tls_certificate_error|certificate_error)$/iu.test(String(agyErrorReason || ''));

  const makeQuotaExhausted = () => {
    const resetIso = parseResetTimeIso(scanText, safeNow);
    const cooldownMs = resetIso
      ? Math.max(10_000, Date.parse(resetIso) - safeNow)
      : safeQuotaSec * 1000;
    const resetAt =
      resetIso && Date.parse(resetIso) - safeNow >= 10_000
        ? resetIso
        : new Date(safeNow + cooldownMs).toISOString();
    return {
      kind: FAILURE_KINDS.QUOTA_EXHAUSTED,
      retryable: true,
      providerOutage: false,
      penalizeKey: true,
      keyStatus: 'exhausted',
      cooldownMs,
      resetAt,
      summary,
    };
  };

  const makeTransientNetwork = () => {
    const retryMs = parseRetryAfterMs(headers, scanText, safeNow);
    const cooldownMs = retryMs !== null && retryMs > 0 ? retryMs : safeNetworkSec * 1000;
    const skipJitterRetry = Boolean(nonRetryable || tlsCertRe.test(scanText) || isTlsCertReason);
    return {
      kind: FAILURE_KINDS.TRANSIENT_NETWORK,
      retryable: true,
      skipJitterRetry,
      providerOutage: true,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs,
      resetAt: new Date(safeNow + cooldownMs).toISOString(),
      summary: timedOut ? `Timed out: ${summary}` : summary,
    };
  };

  const isModelUnavailableReason = /^(?:model_unavailable|model_not_available|unsupported_model|invalid_model)$/iu.test(
    String(agyErrorReason || ''),
  );
  const modelUnavailableClientErrRe =
    /invalid_request_error|context_length_exceeded|maximum context length|model_not_found|model_unavailable|invalid model selection|unsupported parameter|\bmodel\b[^\n]{0,80}does not exist|the model\b.*does not exist|\bmodels?(?:\/[^\s:]+)?\b[^\n]{0,80}\bnot\s+found\b|\bmodel\b[^\n]{0,80}\b(?:not\s+available|unavailable|not\s+enabled|not\s+permitted|not\s+allowed)\s+(?:for\s+your\s+(?:account|license|plan|tier|organization|project)|on\s+your\s+(?:account|license|plan|tier)|in\s+your\s+region)\b|\bunavailable\s+for\s+your\s+(?:account|license|plan|tier|organization|project)\b|\brequires\s+a\s+paid\s+billing\s+account\b|\borganization\s+policy\s+(?:blocks|disallows|prohibits|prevents)[^\n]{0,60}\bmodel\b|\bmodel\b[^\n]{0,80}\bblocked\s+by\s+(?:your\s+)?(?:google\s+cloud\s+)?organization\s+policy\b|\bHTTP[\s_]+(?:400|404|422)\b|\bINVALID_REQUEST\b/iu;

  const isContextLimitErr = /context_length_exceeded|maximum context length/iu.test(scanText);
  const isPermanentModelErr =
    !isContextLimitErr &&
    (isModelUnavailableReason ||
      /model_not_found|model_unavailable|invalid model selection|\bmodel\b[^\n]{0,80}does not exist|the model\b.*does not exist|\bmodels?(?:\/[^\s:]+)?\b[^\n]{0,80}\bnot\s+found\b|\bmodel\b[^\n]{0,80}\b(?:not\s+available|unavailable|not\s+enabled|not\s+permitted|not\s+allowed)\s+(?:for\s+your\s+(?:account|license|plan|tier|organization|project)|on\s+your\s+(?:account|license|plan|tier)|in\s+your\s+region)\b/iu.test(
        scanText,
      ));

  const makeClientError = ({ permanentModel = false } = {}) => {
    const slotCooldownMs = permanentModel ? Math.min(Math.max(safeQuotaSec, 60) * 1000, 600_000) : 0;
    return {
      kind: FAILURE_KINDS.CLIENT_ERROR,
      retryable: false,
      globalFatal: false,
      skipSlotOnly: true,
      providerOutage: false,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      ...(slotCooldownMs > 0 ? { slotCooldownMs } : {}),
      resetAt: null,
      summary,
    };
  };

  const makeRateLimited = () => {
    const parsedRetryMs = parseRetryAfterMs(headers, scanText, safeNow);
    let retryMs = parsedRetryMs !== null && parsedRetryMs > 0 ? parsedRetryMs : 0;
    let resetAt = null;
    if (retryMs <= 0) {
      const resetIso = parseResetTimeIso(scanText, safeNow, { requireResetContext: true });
      if (resetIso) {
        const delta = Date.parse(resetIso) - safeNow;
        if (Number.isFinite(delta) && delta >= 10_000) {
          retryMs = Math.min(delta, 30 * 86400 * 1000);
          resetAt = resetIso;
        }
      }
    }
    if (retryMs <= 0) {
      retryMs = safeRateLimitSec * 1000;
    }
    return {
      kind: FAILURE_KINDS.RATE_LIMITED,
      retryable: true,
      providerOutage: false,
      penalizeKey: true,
      keyStatus: 'cooldown',
      cooldownMs: retryMs,
      resetAt: resetAt || new Date(safeNow + retryMs).toISOString(),
      summary,
    };
  };

  // Explicit numeric HTTP status (or explicit textual "HTTP 4xx/5xx" when status is absent)
  // takes precedence over generic textual regexes.
  const textualStatusMatch =
    status == null ? /\bHTTP[\s_]+(400|401|402|403|404|408|422|429|5\d\d)\b/iu.exec(scanText) : null;
  const effectiveStatus =
    typeof status === 'number' && Number.isFinite(status)
      ? status
      : textualStatusMatch
        ? Number(textualStatusMatch[1])
        : null;

  // Billing / credit-exhausted on HTTP 402 or Anthropic-style HTTP 400 invalid_request_error
  if (effectiveStatus === 402 || (effectiveStatus === 400 && billingQuotaRe.test(scanText))) {
    return makeQuotaExhausted();
  }

  if (typeof effectiveStatus === 'number' && Number.isFinite(effectiveStatus)) {
    if (effectiveStatus === 403) {
      if (billingQuotaRe.test(scanText)) {
        return makeQuotaExhausted();
      }
      if (isModelUnavailableReason || modelUnavailableClientErrRe.test(scanText)) {
        return makeClientError({ permanentModel: isPermanentModelErr });
      }
    }
    if (effectiveStatus === 401 || effectiveStatus === 403) {
      return {
        kind: FAILURE_KINDS.AUTH_INVALID,
        retryable: true,
        providerOutage: false,
        penalizeKey: true,
        keyStatus: 'invalid',
        cooldownMs: 0,
        resetAt: null,
        summary,
      };
    }
    if (effectiveStatus === 400 || effectiveStatus === 404 || effectiveStatus === 422) {
      return makeClientError({ permanentModel: effectiveStatus === 404 || isPermanentModelErr });
    }
    if (effectiveStatus === 429) {
      const hardBilling429Re = /insufficient_quota|quota[_\s-]*exceeded|billing_hard_limit(?:_reached)?/iu;
      const parsedShortRetry = parseRetryAfterMs(headers, scanText, safeNow);
      const hasShortRetryAfter = parsedShortRetry !== null && parsedShortRetry > 0 && parsedShortRetry <= 300_000;
      if (hardBilling429Re.test(scanText) || (!hasShortRetryAfter && billingQuotaRe.test(scanText))) {
        return makeQuotaExhausted();
      }
      return makeRateLimited();
    }
    if (effectiveStatus === 408 || (effectiveStatus >= 500 && effectiveStatus <= 599)) {
      return makeTransientNetwork();
    }
  }

  if (causeCode === 'HTTP_200_TERMINAL') {
    return {
      kind: FAILURE_KINDS.CLIENT_ERROR,
      retryable: false,
      globalFatal: false,
      skipSlotOnly: true,
      providerOutage: false,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary: summary || 'Model returned an incomplete, blocked, or empty response',
    };
  }

  // Structured gRPC status emitted by `agy 1.6.3+` AGY_ERROR metadata when HTTP status is absent.
  const normAgyStatus = String(agyErrorStatus || '').trim().toUpperCase();
  if (normAgyStatus && effectiveStatus == null) {
    if (normAgyStatus === 'RESOURCE_EXHAUSTED') {
      return billingQuotaRe.test(scanText) ? makeQuotaExhausted() : makeRateLimited();
    }
    if (normAgyStatus === 'UNAUTHENTICATED') {
      return {
        kind: FAILURE_KINDS.AUTH_INVALID,
        retryable: true,
        providerOutage: false,
        penalizeKey: true,
        keyStatus: 'invalid',
        cooldownMs: 0,
        resetAt: null,
        summary,
      };
    }
    if (normAgyStatus === 'INVALID_ARGUMENT') {
      return makeClientError();
    }
    if (normAgyStatus === 'UNAVAILABLE' || normAgyStatus === 'DEADLINE_EXCEEDED') {
      return makeTransientNetwork();
    }
  }

  // Textual fallbacks when HTTP status is absent or unrecognized.
  // When caller explicitly passed `aborted: false` or `timedOut: true`,
  // ignore bare `AbortError` from CLI internal network/SDK errors so failover continues cleanly.
  const explicitNotAborted = safeInput.aborted === false || Boolean(timedOut);
  const textAbortRe = explicitNotAborted
    ? /cancelled by user|user aborted|Process aborted by user|Task aborted by user/iu
    : /AbortError|cancelled by user|user aborted|Process aborted by user|Task aborted by user/iu;
  if (textAbortRe.test(scanText)) {
    return {
      kind: FAILURE_KINDS.ABORTED,
      retryable: false,
      globalFatal: true,
      providerOutage: false,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary: summary || 'Task aborted',
    };
  }

  // Headless CLI permission auto-deny (e.g. agy headless command permission denied)
  // Skip this provider slot and allow failover to the next provider without false network cooldown.
  if (/required the ["']?[^"'\n]+["']? permission.*auto-denied|headless mode cannot prompt|cancelled a request for input this run cannot answer/iu.test(scanText)) {
    return {
      kind: FAILURE_KINDS.PERMISSION_DENIED,
      retryable: true,
      skipSlotOnly: true,
      providerOutage: false,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary: summary || 'Headless CLI permission auto-denied',
    };
  }

  if (
    effectiveStatus == null &&
    /(?:command not found|not installed|cli_missing|is not recognized as an internal or external command|spawn .* ENOENT)/iu.test(scanText) &&
    !/\bmodel\b[^\n]{0,40}(?:not found|not installed|does not exist|unavailable)/iu.test(scanText)
  ) {
    return {
      kind: FAILURE_KINDS.CLI_MISSING,
      retryable: true,
      skipSlotOnly: true,
      providerOutage: false,
      penalizeKey: false,
      keyStatus: null,
      cooldownMs: 0,
      resetAt: null,
      summary: summary || 'CLI executable not found',
    };
  }

  if (billingQuotaRe.test(scanText)) {
    const hardBillingRe =
      /insufficient_quota|quota[_\s-]*exceeded|billing_hard_limit(?:_reached)?|credit balance is too low|out of credits|insufficient balance/iu;
    const parsedShortRetry = parseRetryAfterMs(headers, scanText, safeNow);
    const hasShortRetryAfter = parsedShortRetry !== null && parsedShortRetry > 0 && parsedShortRetry <= 300_000;
    if (hasShortRetryAfter && !hardBillingRe.test(scanText)) {
      return makeRateLimited();
    }
    return makeQuotaExhausted();
  }

  if (isModelUnavailableReason || modelUnavailableClientErrRe.test(scanText)) {
    return makeClientError({ permanentModel: isPermanentModelErr });
  }

  if (
    /invalid_api_key|invalid api key|incorrect api key|authentication required|authentication_error|not logged in|please login/iu.test(scanText)
  ) {
    return {
      kind: FAILURE_KINDS.AUTH_INVALID,
      retryable: true,
      providerOutage: false,
      penalizeKey: true,
      keyStatus: 'invalid',
      cooldownMs: 0,
      resetAt: null,
      summary,
    };
  }

  if (/rate[_\s-]*limit|too many requests|HTTP\s*429\b/iu.test(scanText)) {
    return makeRateLimited();
  }

  if (
    timedOut ||
    tlsCertRe.test(scanText) ||
    isTlsCertReason ||
    /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|EPIPE|EAI_NODATA|UND_ERR|ERR_TLS_|socket hang up|fetch failed|overloaded|bad gateway|service unavailable|gateway timeout|request timed out|deadline[\s_-]*exceeded|before secure TLS connection was established|network socket disconnected|Gateway returned non-JSON response|HTTP\s*(?:408|5\d\d)\b/iu.test(scanText)
  ) {
    return makeTransientNetwork();
  }

  if (/unauthorized|forbidden|\bHTTP\s*(?:401|403)\b/iu.test(scanText)) {
    return {
      kind: FAILURE_KINDS.AUTH_INVALID,
      retryable: true,
      providerOutage: false,
      penalizeKey: true,
      keyStatus: 'invalid',
      cooldownMs: 0,
      resetAt: null,
      summary,
    };
  }

  return {
    kind: FAILURE_KINDS.UNKNOWN,
    retryable: true,
    skipSlotOnly: true,
    providerOutage: false,
    penalizeKey: false,
    keyStatus: null,
    cooldownMs: safeNetworkSec * 1000,
    slotCooldownMs: Math.min(safeNetworkSec * 1000, 60_000),
    resetAt: new Date(safeNow + safeNetworkSec * 1000).toISOString(),
    summary: summary || 'Unknown execution error',
  };
}
