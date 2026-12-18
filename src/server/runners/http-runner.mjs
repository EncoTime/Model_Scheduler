/**
 * Pure HTTP direct runner (zero CLI dependency).
 * Supports all 3 standard wire APIs:
 *   - chat:      POST <base>/chat/completions  (OpenAI-compatible)
 *   - responses: POST <base>/responses         (OpenAI Responses API)
 *   - anthropic: POST <base>/v1/messages       (Anthropic Messages API)
 *
 * Ideal for read-only Detail Planning against any relay / gateway / direct provider
 * without requiring any local CLI installation.
 */

import { normalizeBaseUrl } from '../catalog.mjs';
import { safeShortMessage } from '../redactor.mjs';

function buildSystemPrompt(stage) {
  if (stage === 'plan') {
    return 'You are a senior software architect performing read-only detailed planning. Produce a concrete, file-level implementation specification with clear edits, edge cases, and verification steps. Do not assume you can execute shell commands.';
  }
  return 'You are a senior software engineer. Provide precise, complete implementation guidance and code changes.';
}

function extractChatText(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractResponsesText(data) {
  if (typeof data?.output_text === 'string' && data.output_text) {
    return data.output_text;
  }
  if (Array.isArray(data?.output)) {
    const parts = [];
    for (const item of data.output) {
      if (typeof item?.text === 'string') parts.push(item.text);
      if (Array.isArray(item?.content)) {
        for (const c of item.content) {
          if (typeof c?.text === 'string') parts.push(c.text);
        }
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractAnthropicText(data) {
  if (Array.isArray(data?.content)) {
    return data.content
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n');
  }
  return '';
}

function extractUsage(data, wireApi) {
  const u = data?.usage;
  if (!u || typeof u !== 'object') return null;
  if (wireApi === 'anthropic') {
    return {
      input_tokens: u.input_tokens ?? 0,
      output_tokens: u.output_tokens ?? 0,
    };
  }
  return {
    input_tokens: u.input_tokens ?? u.prompt_tokens ?? 0,
    output_tokens: u.output_tokens ?? u.completion_tokens ?? 0,
  };
}

export async function runHttpTask({
  prompt,
  model,
  baseUrl,
  wireApi = 'chat',
  apiKey,
  stage = 'plan',
  timeoutSec = 300,
  signal,
  secrets = [],
  fetchImpl = fetch,
}) {
  const started = Date.now();
  const redactList = [...secrets, ...(apiKey ? [apiKey] : [])];

  if (!baseUrl) {
    return {
      ok: false,
      output: '',
      error: 'Base URL is empty.',
      status: 400,
      durationMs: 0,
      stdout: '',
      stderr: 'Base URL is empty.',
    };
  }
  if (!apiKey) {
    return {
      ok: false,
      output: '',
      error: 'API Key is missing.',
      status: 401,
      durationMs: 0,
      stdout: '',
      stderr: 'API Key is missing.',
    };
  }
  if (!model) {
    return {
      ok: false,
      output: '',
      error: 'Model ID is empty. Specify a model on this node or provider.',
      status: 400,
      durationMs: 0,
      stdout: '',
      stderr: 'Model ID is empty.',
    };
  }

  const normalized = normalizeBaseUrl(baseUrl, wireApi);
  const sysPrompt = buildSystemPrompt(stage);

  let endpoint;
  let headers;
  let body;

  if (wireApi === 'anthropic') {
    endpoint = /\/v1$/iu.test(normalized) ? `${normalized}/messages` : `${normalized}/v1/messages`;
    headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
    body = {
      model,
      max_tokens: 8192,
      system: sysPrompt,
      messages: [{ role: 'user', content: prompt }],
    };
  } else if (wireApi === 'responses') {
    endpoint = `${normalized}/responses`;
    headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    body = {
      model,
      instructions: sysPrompt,
      input: prompt,
    };
  } else {
    endpoint = `${normalized}/chat/completions`;
    headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    body = {
      model,
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: prompt },
      ],
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(10, timeoutSec) * 1000);

  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return {
        ok: false,
        output: '',
        error: 'Task aborted by user.',
        aborted: true,
        timedOut: false,
        durationMs: Date.now() - started,
        stdout: '',
        stderr: '',
      };
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    });
    const durationMs = Date.now() - started;
    const rawText = await response.text();

    if (!response.ok) {
      const msg = safeShortMessage(`HTTP ${response.status}: ${rawText}`, redactList, 200);
      return {
        ok: false,
        output: '',
        error: msg,
        status: response.status,
        headers: response.headers,
        durationMs,
        exitCode: response.status,
        stdout: '',
        stderr: msg,
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const msg = 'Gateway returned non-JSON response.';
      return {
        ok: false,
        output: '',
        error: msg,
        status: response.status,
        durationMs,
        stdout: '',
        stderr: msg,
      };
    }

    const output =
      wireApi === 'anthropic'
        ? extractAnthropicText(parsed)
        : wireApi === 'responses'
          ? extractResponsesText(parsed)
          : extractChatText(parsed);

    if (!output.trim()) {
      return {
        ok: false,
        output: '',
        error: 'Model returned empty response.',
        status: response.status,
        durationMs,
        stdout: '',
        stderr: 'Empty model response.',
      };
    }

    return {
      ok: true,
      output,
      error: '',
      status: response.status,
      usage: extractUsage(parsed, wireApi),
      durationMs,
      exitCode: 0,
      stdout: output,
      stderr: '',
    };
  } catch (err) {
    const durationMs = Date.now() - started;
    const aborted = Boolean(signal?.aborted);
    const msg = timedOut
      ? `HTTP request timed out after ${timeoutSec}s`
      : aborted
        ? 'Task aborted by user.'
        : safeShortMessage(err?.message || String(err), redactList, 200);
    return {
      ok: false,
      output: '',
      error: msg,
      timedOut,
      aborted,
      durationMs,
      stdout: '',
      stderr: msg,
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}
