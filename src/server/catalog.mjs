/**
 * Model catalog discovery across HTTP OpenAI/Anthropic-compatible gateways
 * and official CLI model listings (`agy models`, `opencode models`).
 */

import { safeShortMessage } from './redactor.mjs';

export function normalizeBaseUrl(rawUrl, wireApiOrProvider = 'chat') {
  let url = String(rawUrl ?? '').trim().replace(/\/+$/u, '');
  if (!url) return '';
  if (!/^https?:\/\//iu.test(url)) {
    url = `https://${url}`;
  }
  if (wireApiOrProvider === 'anthropic' || wireApiOrProvider === 'claude') {
    return url;
  }
  if (!/\/(?:v\d+(?:alpha|beta)?|openai|compatible-mode\/v\d+)$/iu.test(url)) {
    return `${url}/v1`;
  }
  return url;
}

export async function fetchHttpModels({
  baseUrl,
  apiKey,
  wireApi = 'chat',
  providerId = 'openai',
  timeoutMs = 15_000,
  fetchImpl = fetch,
}) {
  const isAnthropic = wireApi === 'anthropic' || providerId === 'claude';
  const normalized = normalizeBaseUrl(baseUrl, isAnthropic ? 'anthropic' : wireApi);
  if (!normalized) {
    return { ok: false, models: [], latencyMs: 0, status: null, error: 'Base URL is empty.' };
  }
  if (!apiKey) {
    return { ok: false, models: [], latencyMs: 0, status: null, error: 'No API Key configured for this provider.' };
  }

  const endpoint = isAnthropic
    ? /\/v1$/iu.test(normalized)
      ? `${normalized}/models`
      : `${normalized}/v1/models`
    : `${normalized}/models`;
  const headers = isAnthropic
    ? {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        Accept: 'application/json',
      }
    : {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal,
      redirect: 'error',
    });
    const latencyMs = Date.now() - started;
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        models: [],
        latencyMs,
        status: response.status,
        headers: response.headers,
        error: safeShortMessage(`HTTP ${response.status}: ${text}`, [apiKey], 160),
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        models: [],
        latencyMs,
        status: response.status,
        error: 'Gateway returned non-JSON response for /models.',
      };
    }

    const rawItems = Array.isArray(parsed?.data)
      ? parsed.data
      : Array.isArray(parsed?.models)
        ? parsed.models
        : Array.isArray(parsed)
          ? parsed
          : [];

    const models = [...new Set(
      rawItems
        .map((item) => (typeof item === 'string' ? item : item?.id || item?.name || ''))
        .map((s) => String(s).trim())
        .filter(Boolean),
    )].sort((a, b) => a.localeCompare(b));

    return {
      ok: true,
      models,
      latencyMs,
      status: response.status,
      error: '',
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      models: [],
      latencyMs,
      status: null,
      timedOut: isAbort,
      error: safeShortMessage(isAbort ? 'Request timed out' : err?.message || String(err), [apiKey], 160),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function parseAgyModelsOutput(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.models) ? parsed.models : [];
    const ids = items
      .map((item) => (typeof item === 'string' ? item : item?.slug || item?.id || item?.name || ''))
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length > 0) return [...new Set(ids)];
  } catch {
    // Plain text output from `agy models`
  }

  const found = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.replace(/^[\s•*-]+/u, '').trim();
    if (!trimmed || /^available models|^model\b|^---/iu.test(trimmed)) continue;
    // Strip trailing description columns separated by 2+ spaces or tab
    const token = trimmed.split(/\t|\s{2,}/u)[0].trim();
    if (token && token.length <= 80) found.push(token);
  }
  return [...new Set(found)];
}

export function parseOpencodeModelsOutput(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.models) ? parsed.models : [];
    const ids = items
      .map((item) => (typeof item === 'string' ? item : item?.id || item?.name || ''))
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length > 0) return [...new Set(ids)];
  } catch {
    // Plain text lines like "opencode-go/deepseek-v4.1-flash"
  }

  const found = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || /^provider|^model|^---/iu.test(trimmed)) continue;
    const token = trimmed.split(/\s+/u)[0];
    if (token && /^[A-Za-z0-9._:/-]{2,100}$/u.test(token)) {
      found.push(token);
    }
  }
  return [...new Set(found)];
}
