/**
 * Zero-dependency network resilience helpers:
 *   - Structured network error-code extraction & formatting
 *   - Retryable HTTP status / network error classification
 *   - Cancellable sleep & jittered exponential backoff
 *   - fetchWithRetry with per-attempt timeouts, safe body draining, and bounded stalls
 */

const RETRYABLE_HTTP_STATUSES = new Set([
  408,
  429,
  500,
  502,
  503,
  504,
  520,
  521,
  522,
  523,
  524,
  525,
  526,
  527,
  529,
]);

const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNABORTED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const RETRYABLE_NETWORK_MESSAGE_PATTERNS = [
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNABORTED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'fetch failed',
  'socket hang up',
  'TLS connection',
];

export function extractNetworkErrorCode(err) {
  return String(err?.cause?.code || err?.code || '').trim();
}

export function formatNetworkError(err, fallback = 'Network error') {
  const rawMessage = typeof err?.message === 'string' && err.message.trim() ? err.message.trim() : '';
  const msg = rawMessage || (typeof err === 'string' && err.trim() ? err.trim() : fallback);
  const code = extractNetworkErrorCode(err);
  if (!code || msg.includes(code)) return msg;
  return `${msg} (${code})`;
}

export function isRetryableHttpStatus(status) {
  const numeric = Number(status);
  if (!Number.isFinite(numeric)) return false;
  if (RETRYABLE_HTTP_STATUSES.has(numeric)) return true;
  return numeric >= 500 && numeric <= 599;
}

export function isRetryableNetworkError(err, parentSignal = null) {
  if (!err) return false;
  if (err?.name === 'AbortError') {
    // Parent-initiated cancellation is never retryable.
    if (parentSignal === true || parentSignal?.aborted) return false;
    return false;
  }
  const code = extractNetworkErrorCode(err);
  if (code && RETRYABLE_NETWORK_CODES.has(code)) return true;
  const text = [
    err?.message,
    err?.cause?.message,
    code,
    typeof err === 'string' ? err : '',
  ]
    .filter(Boolean)
    .join(' ');
  const lower = text.toLowerCase();
  return RETRYABLE_NETWORK_MESSAGE_PATTERNS.some((pattern) => lower.includes(pattern.toLowerCase()));
}

export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const delay = Number.isFinite(Number(ms)) ? Math.max(0, Number(ms)) : 0;
    let finished = false;
    let timer = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    };
    const onAbort = () => finish();
    timer = setTimeout(finish, delay);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function computeJitteredDelayMs({ attempt = 0, baseMs = 350, maxMs = 4000, retryAfterMs = null } = {}) {
  if (retryAfterMs !== null && retryAfterMs !== undefined && Number.isFinite(Number(retryAfterMs))) {
    return Math.max(0, Number(retryAfterMs));
  }
  const safeAttempt = Math.max(0, Number.isFinite(Number(attempt)) ? Number(attempt) : 0);
  const safeBase = Math.max(0, Number.isFinite(Number(baseMs)) ? Number(baseMs) : 350);
  const safeMax = Math.max(0, Number.isFinite(Number(maxMs)) ? Number(maxMs) : 4000);
  const exponential = Math.min(safeMax, safeBase * (2 ** safeAttempt));
  const jitterFactor = 0.5 + Math.random() * 0.5;
  return Math.min(safeMax, Math.max(0, Math.round(exponential * jitterFactor)));
}

function parseRetryAfterHeader(headers) {
  if (!headers) return null;
  let raw;
  try {
    raw =
      typeof headers.get === 'function'
        ? headers.get('retry-after')
        : headers['retry-after'] ?? headers['Retry-After'];
  } catch {
    raw = undefined;
  }
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 3600_000);
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.min(Math.max(0, dateMs - Date.now()), 3600_000);
  return null;
}

const CANCEL_BODY_TIMEOUT_MS = 1000;

async function cancelResponseBody(response, signal = null, maxWaitMs = CANCEL_BODY_TIMEOUT_MS) {
  let cancelledInTime = true;
  try {
    const cancelPromise = response?.body?.cancel?.();
    if (!cancelPromise || typeof cancelPromise.then !== 'function') return true;
    const safeWait = Math.max(
      1,
      Math.min(CANCEL_BODY_TIMEOUT_MS, Number.isFinite(maxWaitMs) ? maxWaitMs : CANCEL_BODY_TIMEOUT_MS),
    );
    const cancelController = new AbortController();
    const cancelTimer = setTimeout(() => {
      cancelledInTime = false;
      cancelController.abort();
    }, safeWait);
    const onAbort = () => cancelController.abort();
    if (signal) {
      if (signal.aborted) cancelController.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      await raceWithSignal(Promise.resolve(cancelPromise).catch(() => {}), cancelController.signal).catch(() => {});
    } finally {
      clearTimeout(cancelTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  } catch {
    // Best-effort body drain/cancel
  }
  return cancelledInTime;
}

export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

function createResponseTooLargeError(limitBytes) {
  const err = new Error(`Response body exceeded limit (${limitBytes} bytes)`);
  err.code = 'ERESPONSE_TOO_LARGE';
  return err;
}

const SENSITIVE_AUTH_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-goog-api-key',
  'new-api-user',
]);

function hasSensitiveAuthHeader(headers) {
  if (!headers) return false;
  try {
    if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
      let found = false;
      headers.forEach((_, key) => {
        if (SENSITIVE_AUTH_HEADER_NAMES.has(String(key).toLowerCase())) found = true;
      });
      return found;
    }
    if (Array.isArray(headers)) {
      return headers.some((pair) => Array.isArray(pair) && SENSITIVE_AUTH_HEADER_NAMES.has(String(pair[0]).toLowerCase()));
    }
    if (typeof headers[Symbol.iterator] === 'function') {
      for (const pair of headers) {
        if (Array.isArray(pair) && pair.length >= 1 && SENSITIVE_AUTH_HEADER_NAMES.has(String(pair[0]).toLowerCase())) {
          return true;
        }
      }
      return false;
    }
    if (typeof headers === 'object') {
      return Object.keys(headers).some((key) => SENSITIVE_AUTH_HEADER_NAMES.has(key.toLowerCase()));
    }
  } catch {
    return false;
  }
  return false;
}

async function cancelReaderBounded(reader, signal = null, maxWaitMs = CANCEL_BODY_TIMEOUT_MS) {
  if (!reader || typeof reader.cancel !== 'function') return true;
  let cancelledInTime = true;
  try {
    const cancelPromise = reader.cancel();
    if (!cancelPromise || typeof cancelPromise.then !== 'function') return true;
    const safeWait = Math.max(
      1,
      Math.min(CANCEL_BODY_TIMEOUT_MS, Number.isFinite(maxWaitMs) ? maxWaitMs : CANCEL_BODY_TIMEOUT_MS),
    );
    const cancelController = new AbortController();
    const cancelTimer = setTimeout(() => {
      cancelledInTime = false;
      cancelController.abort();
    }, safeWait);
    const onAbort = () => cancelController.abort();
    if (signal) {
      if (signal.aborted) cancelController.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      await raceWithSignal(Promise.resolve(cancelPromise).catch(() => {}), cancelController.signal).catch(() => {});
    } finally {
      clearTimeout(cancelTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  } catch {
    // Best-effort reader cancel
  }
  return cancelledInTime;
}

async function readResponseBody(response, readBody, { maxBodyBytes = DEFAULT_MAX_BODY_BYTES, signal = null } = {}) {
  const limit = Number.isFinite(Number(maxBodyBytes)) && Number(maxBodyBytes) > 0 ? Math.floor(Number(maxBodyBytes)) : 0;
  if (limit > 0) {
    const contentLengthHeader = response?.headers?.get?.('content-length');
    if (contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== '') {
      const declaredLength = Number.parseInt(String(contentLengthHeader).trim(), 10);
      if (Number.isFinite(declaredLength) && declaredLength > limit) {
        await cancelResponseBody(response, signal);
        throw createResponseTooLargeError(limit);
      }
    }
    if (response?.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      const onStreamAbort = () => {
        void cancelReaderBounded(reader, null, CANCEL_BODY_TIMEOUT_MS);
      };
      if (signal) {
        if (signal.aborted) onStreamAbort();
        else signal.addEventListener('abort', onStreamAbort, { once: true });
      }
      try {
        while (true) {
          if (signal?.aborted) {
            throw createAbortError();
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const bufChunk = Buffer.isBuffer(value)
            ? value
            : value instanceof Uint8Array
              ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
              : Buffer.from(value);
          totalBytes += bufChunk.byteLength;
          if (totalBytes > limit) {
            await cancelReaderBounded(reader, signal, CANCEL_BODY_TIMEOUT_MS);
            throw createResponseTooLargeError(limit);
          }
          chunks.push(bufChunk);
        }
      } finally {
        if (signal) signal.removeEventListener('abort', onStreamAbort);
        try {
          reader.releaseLock();
        } catch {
          // ignore release errors
        }
      }
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
      if (readBody === 'arrayBuffer') {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      }
      if (readBody === 'text') {
        return buf.toString('utf8');
      }
      if (readBody === 'json') {
        return JSON.parse(buf.toString('utf8'));
      }
      return null;
    }
  }

  if (readBody === 'json') {
    if (limit > 0 && typeof response?.text === 'function') {
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > limit) {
        throw createResponseTooLargeError(limit);
      }
      return JSON.parse(text);
    }
    if (typeof response?.json === 'function') {
      const parsed = await response.json();
      if (limit > 0) {
        const serialized = JSON.stringify(parsed);
        if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') > limit) {
          throw createResponseTooLargeError(limit);
        }
      }
      return parsed;
    }
    if (typeof response?.text === 'function') {
      const text = await response.text();
      if (limit > 0 && Buffer.byteLength(text, 'utf8') > limit) {
        throw createResponseTooLargeError(limit);
      }
      return JSON.parse(text);
    }
    return null;
  }
  if (readBody === 'arrayBuffer') {
    if (typeof response?.arrayBuffer === 'function') {
      const ab = await response.arrayBuffer();
      if (limit > 0 && ab.byteLength > limit) {
        throw createResponseTooLargeError(limit);
      }
      return ab;
    }
    if (typeof response?.text === 'function') {
      const text = await response.text();
      const buf = Buffer.from(text);
      if (limit > 0 && buf.byteLength > limit) {
        throw createResponseTooLargeError(limit);
      }
      return buf;
    }
    return null;
  }
  if (readBody === 'text') {
    if (typeof response?.text === 'function') {
      const text = await response.text();
      if (limit > 0 && Buffer.byteLength(text, 'utf8') > limit) {
        throw createResponseTooLargeError(limit);
      }
      return text;
    }
    if (typeof response?.json === 'function') {
      const text = JSON.stringify(await response.json());
      if (limit > 0 && Buffer.byteLength(text, 'utf8') > limit) {
        throw createResponseTooLargeError(limit);
      }
      return text;
    }
    return '';
  }
  return null;
}

function createAbortError() {
  const err = new Error('This operation was aborted');
  err.name = 'AbortError';
  return err;
}

function raceWithSignal(promise, signal, onLateResolve = null) {
  if (!signal) return promise;
  if (signal.aborted) {
    if (typeof onLateResolve === 'function') {
      promise.then(
        (value) => {
          try {
            onLateResolve(value);
          } catch {
            // ignore late cleanup errors
          }
        },
        () => {},
      );
    } else {
      promise.catch(() => {});
    }
    return Promise.reject(createAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          if (typeof onLateResolve === 'function') {
            try {
              onLateResolve(value);
            } catch {
              // ignore late cleanup errors
            }
          }
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function enrichNetworkError(err, { timedOut = false, attempts = 0 } = {}) {
  const message =
    typeof err?.message === 'string' && err.message
      ? err.message
      : typeof err === 'string' && err
        ? err
        : String(err ?? 'Network error');
  const isDomException = typeof DOMException !== 'undefined' && err instanceof DOMException;
  let out = err instanceof Error && !isDomException ? err : null;
  if (!out) {
    out = new Error(message);
    if (err && typeof err === 'object') {
      if (typeof err.name === 'string' && err.name) out.name = err.name;
      if (err.cause !== undefined) out.cause = err.cause;
    }
  }
  let code = '';
  try {
    code = extractNetworkErrorCode(err);
  } catch {
    code = '';
  }
  if (/^\d+$/u.test(code)) code = '';
  const finalize = (target) => {
    if (timedOut) target.code = 'ETIMEDOUT';
    else if (code) target.code = code;
    else if (!('code' in target)) target.code = '';
    target.timedOut = Boolean(timedOut);
    target.attempts = attempts;
    return target;
  };
  try {
    return finalize(out);
  } catch {
    // Some exotic error objects may be non-extensible; fall back to a plain Error.
    const fallback = new Error(message);
    if (err && typeof err === 'object') {
      if (typeof err.name === 'string' && err.name) fallback.name = err.name;
      fallback.cause = err;
    }
    return finalize(fallback);
  }
}

export async function fetchWithRetry(
  url,
  {
    fetchImpl = fetch,
    method = 'GET',
    headers,
    body,
    redirect,
    signal,
    timeoutMs = 12_000,
    maxRetries = 2,
    baseDelayMs = 300,
    maxDelayMs = 3000,
    readBody = 'none',
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    shouldRetryResponse,
    shouldRetryError,
  } = {},
) {
  const bodyLimit =
    Number.isFinite(Number(maxBodyBytes)) && Number(maxBodyBytes) > 0
      ? Math.floor(Number(maxBodyBytes))
      : 0;
  const retries = Math.max(0, Math.floor(Number.isFinite(Number(maxRetries)) ? Number(maxRetries) : 2));
  const attemptTimeoutMs = Math.max(
    1,
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 12_000,
  );
  const totalBudgetMs = Math.max(attemptTimeoutMs * 1.8, attemptTimeoutMs + 2000);
  const normalizedHeaders =
    headers !== undefined &&
    headers !== null &&
    !Array.isArray(headers) &&
    !(typeof headers.forEach === 'function' && typeof headers.get === 'function') &&
    typeof headers[Symbol.iterator] === 'function'
      ? Array.from(headers)
      : headers;
  const shouldBlockRedirect = redirect === undefined && hasSensitiveAuthHeader(normalizedHeaders);
  const cloneHeadersForAttempt = () => {
    if (normalizedHeaders === undefined) return undefined;
    if (Array.isArray(normalizedHeaders)) {
      return normalizedHeaders.map((entry) => (Array.isArray(entry) ? [...entry] : entry));
    }
    if (
      normalizedHeaders &&
      typeof normalizedHeaders === 'object' &&
      typeof normalizedHeaders.forEach === 'function' &&
      typeof normalizedHeaders.get === 'function'
    ) {
      return new Headers(normalizedHeaders);
    }
    if (normalizedHeaders && typeof normalizedHeaders === 'object') {
      return { ...normalizedHeaders };
    }
    return normalizedHeaders;
  };

  const startedAt = Date.now();
  let attempts = 0;
  let lastRawError = null;
  let lastTimedOut = false;
  let lastRetryableResponse = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) {
      throw enrichNetworkError(createAbortError(), { timedOut: false, attempts });
    }
    const elapsedBeforeAttempt = Date.now() - startedAt;
    const remainingBudget = totalBudgetMs - elapsedBeforeAttempt;
    if (attempt > 0 && remainingBudget <= 0) {
      if (lastRawError) {
        throw enrichNetworkError(lastRawError, { timedOut: lastTimedOut, attempts });
      }
      if (lastRetryableResponse) {
        return { response: lastRetryableResponse, data: null, timedOut: false, attempts };
      }
      throw enrichNetworkError(new Error('Request retry budget exhausted'), { timedOut: true, attempts });
    }

    attempts = attempt + 1;
    const controller = new AbortController();
    let timedOut = false;
    let bodyReadStarted = false;
    let timer = null;
    let cleanedUp = false;

    const onParentAbort = () => controller.abort(signal?.reason);
    const cleanupAttempt = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onParentAbort);
    };

    if (signal) {
      if (signal.aborted) onParentAbort();
      else signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const effectiveTimeoutMs = Math.max(
      1,
      Math.min(attemptTimeoutMs, remainingBudget > 0 ? remainingBudget : attemptTimeoutMs),
    );
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeoutMs);

    try {
      const init = {
        method,
        signal: controller.signal,
      };
      const attemptHeaders = cloneHeadersForAttempt();
      if (attemptHeaders !== undefined) init.headers = attemptHeaders;
      if (body !== undefined) init.body = body;
      if (redirect !== undefined) init.redirect = redirect;
      else if (shouldBlockRedirect) init.redirect = 'error';

      const response = await raceWithSignal(
        Promise.resolve(fetchImpl(url, init)),
        controller.signal,
        (lateResp) => {
          try {
            lateResp?.body?.cancel?.().catch?.(() => {});
          } catch {
            // ignore late body cancel errors
          }
        },
      );
      lastRawError = null;
      lastTimedOut = false;

      const retryableResponse =
        typeof shouldRetryResponse === 'function'
          ? Boolean(shouldRetryResponse(response))
          : isRetryableHttpStatus(response?.status);
      const parentAborted = Boolean(signal?.aborted);

      if (retryableResponse && attempt < retries && !parentAborted) {
        const retryAfterMs = parseRetryAfterHeader(response?.headers);
        const delayMs = computeJitteredDelayMs({
          attempt,
          baseMs: baseDelayMs,
          maxMs: maxDelayMs,
          retryAfterMs,
        });
        const budgetLeftMs = totalBudgetMs - (Date.now() - startedAt);
        if (budgetLeftMs > delayMs + 150) {
          lastRetryableResponse = response;
          const cancelCapMs = Math.min(CANCEL_BODY_TIMEOUT_MS, budgetLeftMs - delayMs);
          const cancelledInTime = await cancelResponseBody(response, signal, cancelCapMs);
          cleanupAttempt();
          const postCancelBudgetMs = totalBudgetMs - (Date.now() - startedAt);
          if (signal?.aborted) {
            throw enrichNetworkError(createAbortError(), { timedOut: false, attempts });
          }
          if ((!cancelledInTime && cancelCapMs < CANCEL_BODY_TIMEOUT_MS) || postCancelBudgetMs <= delayMs + 50) {
            return { response, data: null, timedOut: false, attempts };
          }
          await abortableSleep(delayMs, signal);
          continue;
        }
      }

      let data = null;
      const isManualRedirect = redirect === 'manual' && response?.status >= 300 && response?.status < 400;
      if (readBody && readBody !== 'none' && !isManualRedirect) {
        bodyReadStarted = true;
        data = await raceWithSignal(
          Promise.resolve(readResponseBody(response, readBody, { maxBodyBytes: bodyLimit, signal: controller.signal })),
          controller.signal,
        );
      }

      cleanupAttempt();
      return { response, data, timedOut: false, attempts };
    } catch (err) {
      cleanupAttempt();
      const parentAborted = Boolean(signal?.aborted);
      if (parentAborted) {
        throw enrichNetworkError(err, { timedOut: false, attempts });
      }
      if (err?.code === 'ERESPONSE_TOO_LARGE') {
        throw enrichNetworkError(err, { timedOut: false, attempts });
      }
      if (timedOut && bodyReadStarted) {
        // Headers already arrived and the body stalled: fail fast at 1x timeout,
        // never burn the remaining retry budget on a hanging body stream.
        throw enrichNetworkError(err, { timedOut: true, attempts });
      }

      lastRawError = err;
      lastTimedOut = timedOut;
      lastRetryableResponse = null;

      const retryableError =
        typeof shouldRetryError === 'function'
          ? Boolean(shouldRetryError(err, { attempt, timedOut: Boolean(timedOut), attempts }))
          : Boolean(timedOut) || isRetryableNetworkError(err, signal);

      const delayMs = computeJitteredDelayMs({
        attempt,
        baseMs: baseDelayMs,
        maxMs: maxDelayMs,
      });
      const budgetLeftMs = totalBudgetMs - (Date.now() - startedAt);
      const canRetry = attempt < retries && retryableError && budgetLeftMs > delayMs;
      if (!canRetry) {
        throw enrichNetworkError(err, { timedOut: Boolean(timedOut), attempts });
      }
      await abortableSleep(delayMs, signal);
    } finally {
      cleanupAttempt();
    }
  }

  if (lastRawError) {
    throw enrichNetworkError(lastRawError, { timedOut: lastTimedOut, attempts });
  }
  throw enrichNetworkError(new Error('Network request failed'), { timedOut: false, attempts });
}
