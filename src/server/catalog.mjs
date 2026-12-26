/**
 * Model catalog discovery across HTTP OpenAI/Anthropic-compatible gateways
 * and official CLI model listings (`agy models`, `opencode models`).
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
import { parseSafeHttpUrl } from './store.mjs';

function normalizeHostname(parsed) {
  return String(parsed?.hostname || '').toLowerCase().replace(/\.$/u, '');
}

export function normalizeBaseUrl(rawUrl, wireApiOrProvider = 'chat') {
  const trimmed = String(rawUrl ?? '').trim().replace(/\/+$/u, '');
  if (!trimmed) return '';
  const parsed = parseSafeHttpUrl(trimmed);
  if (!parsed) return '';
  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  if (wireApiOrProvider === 'anthropic' || wireApiOrProvider === 'claude') {
    parsed.pathname = cleanPath || '/';
    return cleanPath || parsed.search || parsed.hash ? parsed.toString() : parsed.origin;
  }
  if (wireApiOrProvider === 'gemini') {
    let nextPath = cleanPath.replace(/(\/v\d+(?:alpha|beta)?)\/openai$/iu, '$1');
    if (normalizeHostname(parsed) !== 'generativelanguage.googleapis.com') {
      nextPath = nextPath.replace(/\/v1$/iu, '');
    }
    parsed.pathname = nextPath || '/';
    return nextPath || parsed.search || parsed.hash ? parsed.toString() : parsed.origin;
  }
  if (!/\/(?:v\d+(?:alpha|beta)?|openai|compatible-mode\/v\d+|v\d+\/tokenplan\/[^/]+)$/iu.test(cleanPath)) {
    parsed.pathname = `${cleanPath}/v1`;
  } else {
    parsed.pathname = cleanPath || '/';
  }
  return parsed.toString();
}

const MAX_MODEL_PAGES = 10;

function buildModelsEndpoint(normalized, { isGemini, isAnthropic }) {
  const parsed = new URL(normalized);
  const host = normalizeHostname(parsed);
  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  if (isGemini) {
    // OpenCode Zen Gemini endpoint does not expose /v1beta/models (404); official catalog is at /inference/v1/models.
    if (host === 'opencode.ai' && /^\/inference\/google(?:\/|$)/iu.test(cleanPath)) {
      parsed.pathname = '/inference/v1/models';
      return parsed.toString();
    }
    parsed.pathname = /\/v\d+(?:alpha|beta)?$/iu.test(cleanPath)
      ? `${cleanPath}/models`
      : `${cleanPath}/v1beta/models`;
    if (host === 'generativelanguage.googleapis.com' && !parsed.searchParams.has('pageSize')) {
      parsed.searchParams.set('pageSize', '100');
    }
    return parsed.toString();
  }
  if (isAnthropic) {
    parsed.pathname = /\/v1$/iu.test(cleanPath) ? `${cleanPath}/models` : `${cleanPath}/v1/models`;
    if (host === 'api.anthropic.com' && !parsed.searchParams.has('limit')) {
      parsed.searchParams.set('limit', '100');
    }
    return parsed.toString();
  }
  parsed.pathname = `${cleanPath}/models`;
  return parsed.toString();
}

export async function fetchHttpModels({
  baseUrl,
  apiKey,
  wireApi = 'chat',
  providerId = 'openai',
  timeoutMs = 15_000,
  fetchImpl = fetch,
}) {
  const isGemini = wireApi === 'gemini';
  const isAnthropic = !isGemini && (wireApi === 'anthropic' || (!wireApi && providerId === 'claude'));
  const rawBase = String(baseUrl ?? '').trim();
  if (!rawBase) {
    return { ok: false, models: [], latencyMs: 0, status: null, error: 'Base URL is empty.' };
  }
  const normalized = normalizeBaseUrl(rawBase, isGemini ? 'gemini' : isAnthropic ? 'anthropic' : wireApi);
  if (!normalized) {
    return { ok: false, models: [], latencyMs: 0, status: null, error: 'Base URL is invalid.' };
  }
  const token = String(apiKey ?? '').trim();
  if (!token) {
    return { ok: false, models: [], latencyMs: 0, status: null, error: 'No API Key configured for this provider.' };
  }

  let endpoint;
  let endpointHost = '';
  try {
    endpoint = buildModelsEndpoint(normalized, { isGemini, isAnthropic });
    const parsedEndpoint = parseSafeHttpUrl(endpoint);
    if (!parsedEndpoint) {
      return { ok: false, models: [], latencyMs: 0, status: null, error: 'Base URL is invalid.' };
    }
    endpointHost = normalizeHostname(parsedEndpoint);
  } catch {
    return { ok: false, models: [], latencyMs: 0, status: null, error: 'Base URL is invalid.' };
  }
  const isOpencodeHost = endpointHost === 'opencode.ai';
  const headers = isGemini
    ? {
        'x-goog-api-key': token,
        Accept: 'application/json',
      }
    : isAnthropic
      ? {
          'x-api-key': token,
          'anthropic-version': '2023-06-01',
          Accept: 'application/json',
        }
      : {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        };

  const started = Date.now();
  try {
    const modelIds = new Set();
    const seenCursors = new Set();
    let currentUrl = endpoint;
    let lastStatus = null;

    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      let response;
      let data;
      try {
        ({ response, data } = await fetchWithRetry(currentUrl, {
          fetchImpl,
          method: 'GET',
          headers,
          redirect: 'error',
          timeoutMs,
          maxRetries: 2,
          shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
          readBody: 'text',
        }));
      } catch (pageErr) {
        if (page > 0 && modelIds.size > 0) {
          break;
        }
        throw pageErr;
      }
      lastStatus = response.status;
      const text = typeof data === 'string' ? data : '';
      if (!response.ok) {
        if (page === 0) {
          return {
            ok: false,
            models: [],
            latencyMs: Date.now() - started,
            status: response.status,
            headers: response.headers,
            error: safeShortMessage(`HTTP ${response.status}: ${text}`, [token], 160),
          };
        }
        break;
      }

      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        if (page === 0) {
          return {
            ok: false,
            models: [],
            latencyMs: Date.now() - started,
            status: response.status,
            error: 'Gateway returned non-JSON response for /models.',
          };
        }
        break;
      }

      const hasNonEmptyModelArray =
        (Array.isArray(parsed?.data) && parsed.data.length > 0) ||
        (Array.isArray(parsed?.models) && parsed.models.length > 0) ||
        (Array.isArray(parsed) && parsed.length > 0);
      const hasTypedErrorObject = Boolean(
        !hasNonEmptyModelArray &&
          parsed?.error &&
          typeof parsed.error === 'object' &&
          !Array.isArray(parsed.error) &&
          meaningfulErrorType(parsed.error.type),
      );
      const envHttpStatus = (() => {
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const direct = extractObjectHttpStatus(parsed);
        if (direct !== null && direct >= 400) return direct;
        const errS = extractDeepErrorStatus(parsed.error);
        if (errS !== null && errS >= 400) return errS;
        const errsS = extractDeepErrorStatus(parsed.errors);
        if (errsS !== null && errsS >= 400) return errsS;
        const dataS = !hasNonEmptyModelArray ? extractDeepErrorStatus(parsed.data) : null;
        if (dataS !== null && dataS >= 400) return dataS;
        return direct ?? errS ?? errsS ?? dataS;
      })();
      const hasFailedEnvHttp = envHttpStatus !== null && envHttpStatus >= 400;
      const isStatusError =
        parsed?.ok === false ||
        parsed?.status === false ||
        parsed?.success === false ||
        parsed?.code === false ||
        hasFailedEnvHttp ||
        /^(?:error|failed)$/iu.test(String(parsed?.status || '').trim());
      const hasMeaningfulError =
        hasMeaningfulErrorValue(parsed?.error) ||
        hasMeaningfulErrorValue(parsed?.errors) ||
        hasTypedErrorObject ||
        isStatusError;
      const explicitError =
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        (parsed.success === false ||
          isStatusError ||
          (typeof parsed.error === 'string' && parsed.error.trim().length > 0) ||
          (hasMeaningfulError && !hasNonEmptyModelArray));
      if (explicitError) {
        if (page === 0) {
          const errDetail =
            extractDeepErrorMessage(parsed.error, 0, new Set(), { descriptiveOnly: true }) ||
            firstNonEmptyString(parsed.message, parsed.msg, parsed.detail) ||
            extractErrorArrayText(parsed.errors, 0, new Set(), { descriptiveOnly: true }) ||
            extractDeepErrorMessage(parsed.error) ||
            firstMeaningfulText(parsed.message, parsed.msg, parsed.detail) ||
            extractErrorArrayText(parsed.error) ||
            extractErrorArrayText(parsed.errors) ||
            extractDeepErrorCode(parsed.error) ||
            extractDeepErrorType(parsed.error) ||
            (hasFailedEnvHttp ? `HTTP ${envHttpStatus}` : '') ||
            safeJsonStringify(hasMeaningfulErrorValue(parsed.error) ? parsed.error : parsed);
          return {
            ok: false,
            models: [],
            latencyMs: Date.now() - started,
            status: hasFailedEnvHttp ? envHttpStatus : response.status,
            error: safeShortMessage(`Gateway error: ${errDetail}`, [token], 160),
          };
        }
        break;
      }

      let rawItems;
      if (isGemini) {
        rawItems = Array.isArray(parsed?.models)
          ? parsed.models
          : Array.isArray(parsed?.data)
            ? parsed.data
            : Array.isArray(parsed)
              ? parsed
              : [];
        rawItems = rawItems.filter(
          (item) =>
            !(
              item &&
              typeof item === 'object' &&
              Array.isArray(item.supportedGenerationMethods) &&
              !item.supportedGenerationMethods.includes('generateContent')
            ),
        );
      } else {
        rawItems = Array.isArray(parsed?.data)
          ? parsed.data
          : Array.isArray(parsed?.models)
            ? parsed.models
            : Array.isArray(parsed)
              ? parsed
              : [];
      }

      if (isOpencodeHost) {
        rawItems = rawItems.filter(
          (item) =>
            !(
              item &&
              typeof item === 'object' &&
              typeof item.type === 'string' &&
              item.type.trim() !== '' &&
              item.type.trim().toLowerCase() !== 'chat'
            ),
        );
      }

      for (const item of rawItems) {
        const raw = typeof item === 'string' ? item : isGemini ? item?.name || item?.id || '' : item?.id || item?.name || '';
        const idText = String(raw).trim();
        const finalId = isGemini ? idText.replace(/^models\//iu, '') : idText;
        if (finalId) modelIds.add(finalId);
      }

      let cursorParam = '';
      let nextCursor = '';
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (typeof parsed.nextPageToken === 'string' && parsed.nextPageToken.trim()) {
          cursorParam = 'pageToken';
          nextCursor = parsed.nextPageToken.trim();
        } else if (
          parsed.has_more !== false &&
          typeof parsed.after_id === 'string' &&
          parsed.after_id.trim()
        ) {
          cursorParam = 'after_id';
          nextCursor = parsed.after_id.trim();
        } else if (parsed.has_more === true && typeof parsed.last_id === 'string' && parsed.last_id.trim()) {
          cursorParam = 'after_id';
          nextCursor = parsed.last_id.trim();
        }
      }
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      const nextUrl = new URL(endpoint);
      nextUrl.searchParams.set(cursorParam, nextCursor);
      currentUrl = nextUrl.toString();
    }

    const models = [...modelIds].sort((a, b) => a.localeCompare(b));
    return {
      ok: true,
      models,
      latencyMs: Date.now() - started,
      status: lastStatus,
      error: '',
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const isAbort = Boolean(err?.timedOut) || err?.name === 'AbortError';
    return {
      ok: false,
      models: [],
      latencyMs,
      status: null,
      timedOut: isAbort,
      error: safeShortMessage(isAbort ? 'Request timed out' : formatNetworkError(err), [token], 160),
    };
  }
}

/**
 * Verify an API key against an authenticated endpoint for providers whose `/models`
 * catalog is public (returns HTTP 200 even without a valid key).
 * Strictly matches official public hostnames only — never intercepts loopback/custom URLs.
 */
export async function verifyAuthenticatedKeyEndpoint({
  baseUrl = '',
  apiKey = '',
  provider = null,
  timeoutMs = 12_000,
  fetchImpl = fetch,
} = {}) {
  const token = String(apiKey ?? '').trim();
  if (!token) {
    return { checked: false };
  }
  const normalized = normalizeBaseUrl(baseUrl, provider?.wireApi || 'chat');
  if (!normalized) {
    return { checked: false };
  }
  const parsed = parseSafeHttpUrl(normalized);
  if (!parsed) {
    return { checked: false };
  }

  const host = normalizeHostname(parsed);
  const pathname = parsed.pathname || '';
  let probeUrl = '';
  let customError = null;

  if (
    host === 'opencode.ai' &&
    (/^\/inference\/go(?:\/|$)/iu.test(pathname) ||
      provider?.kind === 'subscription' ||
      provider?.templateId === 'opencode')
  ) {
    probeUrl = 'https://opencode.ai/inference/go/v1/usage';
    customError = (status) => {
      if (status === 401) return 'HTTP 401: Invalid OpenCode API key.';
      if (status === 403) return 'HTTP 403: Active OpenCode Go subscription required for this key.';
      return '';
    };
  } else if (host === 'opencode.ai') {
    probeUrl = 'https://opencode.ai/console/api/v2/me';
    customError = (status) => {
      if (status === 401) return 'HTTP 401: Invalid OpenCode Console API key.';
      return '';
    };
  } else if (host === 'openrouter.ai') {
    probeUrl = 'https://openrouter.ai/api/v1/auth/key';
  } else if (host === 'router.huggingface.co' || host === 'api-inference.huggingface.co') {
    probeUrl = 'https://huggingface.co/api/whoami-v2';
  } else {
    return { checked: false };
  }

  const started = Date.now();
  try {
    const { response, data } = await fetchWithRetry(probeUrl, {
      fetchImpl,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      timeoutMs,
      maxRetries: 1,
      shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
      readBody: 'text',
    });
    const latencyMs = Math.max(1, Date.now() - started);
    if (response.ok) {
      if (typeof data === 'string' && data.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(data);
          const envHttpStatus = extractDeepErrorStatus(parsed);
          const hasFailedEnvHttp = envHttpStatus !== null && envHttpStatus >= 400;
          if (
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            (parsed.ok === false ||
              parsed.success === false ||
              parsed.status === false ||
              parsed.code === false ||
              hasFailedEnvHttp ||
              /^(?:error|failed)$/iu.test(String(parsed.status || '').trim()) ||
              hasMeaningfulErrorValue(parsed.error) ||
              hasMeaningfulErrorValue(parsed.errors))
          ) {
            const errDetail =
              extractDeepErrorMessage(parsed.error, 0, new Set(), { descriptiveOnly: true }) ||
              firstNonEmptyString(parsed.message, parsed.msg, parsed.detail) ||
              extractErrorArrayText(parsed.errors, 0, new Set(), { descriptiveOnly: true }) ||
              extractDeepErrorMessage(parsed.error) ||
              firstMeaningfulText(parsed.message, parsed.msg, parsed.detail) ||
              extractErrorArrayText(parsed.error) ||
              extractErrorArrayText(parsed.errors) ||
              extractDeepErrorCode(parsed.error) ||
              extractDeepErrorType(parsed.error) ||
              (hasFailedEnvHttp ? `HTTP ${envHttpStatus}` : '') ||
              safeJsonStringify(hasMeaningfulErrorValue(parsed.error) ? parsed.error : parsed);
            return {
              checked: true,
              ok: false,
              status: hasFailedEnvHttp ? envHttpStatus : response.status,
              headers: response.headers,
              latencyMs,
              probeUrl,
              error: safeShortMessage(`Gateway error: ${errDetail}`, [token], 160),
            };
          }
        } catch {
          // non-JSON 2xx body treated as ok
        }
      }
      return { checked: true, ok: true, status: response.status, latencyMs, probeUrl, error: '' };
    }
    const text = typeof data === 'string' ? data : '';
    const friendly = customError ? customError(response.status) : '';
    return {
      checked: true,
      ok: false,
      status: response.status,
      headers: response.headers,
      latencyMs,
      probeUrl,
      error: friendly || safeShortMessage(`HTTP ${response.status}: ${text}`, [token], 160),
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - started);
    const isAbort = Boolean(err?.timedOut) || err?.name === 'AbortError';
    return {
      checked: true,
      ok: false,
      status: null,
      latencyMs,
      probeUrl,
      timedOut: isAbort,
      error: safeShortMessage(isAbort ? 'Request timed out' : formatNetworkError(err), [token], 160),
    };
  }
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/gu;

export function parseAgyModelsOutput(rawText) {
  const text = String(rawText ?? '').replace(ANSI_ESCAPE_RE, '').trim();
  if (!text) return [];
  const extractIdsFromParsed = (parsed) => {
    if (!parsed || typeof parsed !== 'object') return [];
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.models)
        ? parsed.models
        : Array.isArray(parsed.data)
          ? parsed.data
          : [];
    const ids = items
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') return String(item.slug ?? item.id ?? item.name ?? '');
        return '';
      })
      .map((s) => s.trim())
      .filter(Boolean);
    return [...new Set(ids)];
  };
  try {
    return extractIdsFromParsed(JSON.parse(text));
  } catch {
    // Handle log-prefixed JSON lines (e.g. "[INFO] ...\n{\"models\":[...]}")
    const lines = text.split(/\r?\n/u).reverse();
    for (const line of lines) {
      const t = line.trim();
      if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try {
          const parsed = JSON.parse(t);
          if (
            parsed &&
            typeof parsed === 'object' &&
            (Array.isArray(parsed) || Array.isArray(parsed.models) || Array.isArray(parsed.data))
          ) {
            const extracted = extractIdsFromParsed(parsed);
            if (extracted.length > 0) return extracted;
          }
        } catch {
          // continue
        }
      }
    }
  }

  const found = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.replace(/^[\s•*-]+/u, '').trim();
    if (
      !trimmed ||
      /^(?:available models|model\b|fetching\b|loading\b|no models\b|found 0 models\b|using\b|not available|failed\b|error\b|error_code\b|not logged in\b|unauthorized\b|forbidden\b|sign in\b|invalid api key\b|invalid credentials\b|invalid token\b|invalid request\b|invalid argument\b|api key expired\b|account (?:suspended|disabled|banned|error)\b|token limit\b|login (?:required|expired|failed)\b|no credentials\b|no active session\b|no valid session\b|connection (?:refused|timeout|reset|failed|closed|error|timed out)\b|socket hang up\b|proxy error\b|subscription required\b|billing (?:not enabled|error)\b|insufficient quota\b|balance insufficient\b|credit exhausted\b|quota (?:limit|reset)\b|deadline exceeded\b|request (?:timeout|timed out|entity too large)\b|not authenticated\b|access token expired\b|service (?:overloaded|error|unavailable|is unavailable)\b|bad gateway\b|gateway (?:timeout|error)\b|internal (?:server )?error\b|server (?:error|unavailable)\b|upstream (?:error|unavailable|timeout)\b|unknown (?:error|command)\b|unexpected error\b|something went wrong\b|temporary failure\b|try again later\b|payment required\b|too many requests\b|not (?:found|implemented)\b|endpoint not found\b|method not allowed\b|conflict\b|retry (?:limit|after)\b|ssl (?:certificate|error)\b|tls (?:error|handshake)\b|rpc error\b|grpc error\b|api error\b|client error\b|http error\b|auth error\b|token error\b|session (?:invalidated|expired|error)\b|rate exceeded\b|limit exceeded\b|network (?:timeout|unreachable)\b|timeout (?:exceeded|waiting)\b|operation timed out\b|context (?:deadline|canceled|cancelled)\b|status \d{3}\b|code \d{3}\b|exit status\b|command failed\b|no such host\b|certificate\b|handshake\b|broken pipe\b|i\/o timeout\b|missing\b|required\b|backoff\b|throttled\b|overloaded\b|maintenance\b|deprecated\b|unsupported\b|dns resolution\b|run agy login\b|n\/a$|(?:econnrefused|enotfound|etimedout|econnreset|ehostunreach)\b|(?:permission_denied|resource_exhausted|deadline_exceeded|unauthenticated|unavailable)\b|googleapis?:|panic:|exception:|fatal error:|eof$|access denied\b|permission denied\b|quota exceeded\b|rate limit\b|rate-limit\b|timed out\b|auth failed\b|could not\b|usage:|http\/[\d.]+\s+\d{3}\b|\d{3}\s*:\s*[a-z]|\d{3}\s+(?:bad request|invalid request|not found|too many requests|rate limit|gateway timeout|request timeout|unauthorized|authentication failed|access denied|forbidden|payment required|unprocessable|internal (?:server )?error|server error|bad gateway|service unavailable|overloaded)\b|http\s+\d{3}\b|(?:token|session)\s+expired\b|unauthenticated\b|(?:cannot|unable to)\b|network error\b|request failed\b|unknown flag\b|fatal:|please\b|authentication\b|warning:|info:|\[(?:info|warn|error|debug)\]|---+|=+)/iu.test(
        trimmed,
      )
    ) {
      continue;
    }
    // Strip trailing description columns separated by 2+ spaces or tab
    const token = trimmed.split(/\t|\s{2,}/u)[0].trim();
    if (token && token.length <= 80 && !token.endsWith('.') && /^[A-Za-z0-9._:/ ()-]{2,80}$/u.test(token)) {
      found.push(token);
    }
  }
  return [...new Set(found)];
}

export function parseOpencodeModelsOutput(rawText) {
  const text = String(rawText ?? '').replace(ANSI_ESCAPE_RE, '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return [];
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.models)
        ? parsed.models
        : Array.isArray(parsed.data)
          ? parsed.data
          : [];
    const ids = items
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') return String(item.id ?? item.name ?? '');
        return '';
      })
      .map((s) => s.trim())
      .filter(Boolean);
    return [...new Set(ids)];
  } catch {
    // Plain text lines like "opencode-go/deepseek-v4.1-flash"
  }

  const found = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      /^(?:provider\/model\b|providers?\b(?:\s|$|:)|models?\b(?:\s|$|:)|fetching\b|loading\b|warning:|error:|info:|\[(?:info|warn|error|debug)\]|---+|=+)/iu.test(
        trimmed,
      )
    ) {
      continue;
    }
    const token = trimmed.split(/\s+/u)[0];
    if (
      /^(?:n\/a|i\/o|read\/write|and\/or|http\/[\d.]+|\d{4}\/\d{2}\/\d{2}|(?:auth|quota|rate[-_]?limit|server|connection|network|error|timeout|failed|status|unknown)\/.*|.*\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs):\d+)$/iu.test(
        token,
      )
    ) {
      continue;
    }
    if (
      token &&
      token.includes('/') &&
      !token.startsWith('/') &&
      !token.includes('://') &&
      /^[A-Za-z0-9._:/#-]{3,120}$/u.test(token)
    ) {
      found.push(token);
    }
  }
  return [...new Set(found)];
}
