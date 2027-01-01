/**
 * Pure HTTP direct runner (zero CLI dependency).
 * Supports all 4 standard wire APIs:
 *   - chat:      POST <base>/chat/completions             (OpenAI-compatible)
 *   - responses: POST <base>/responses                    (OpenAI Responses API)
 *   - anthropic: POST <base>/v1/messages                  (Anthropic Messages API)
 *   - gemini:    POST <base>/v1beta/models/<model>:generateContent (Native Gemini REST API)
 *
 * Ideal for read-only Detail Planning against any relay / gateway / direct provider
 * without requiring any local CLI installation.
 */

import { createHash, randomBytes } from 'node:crypto';

import { normalizeBaseUrl } from '../catalog.mjs';
import { isPackyConsoleUrl } from '../packycode.mjs';
import { extractNetworkErrorCode, formatNetworkError } from '../net-retry.mjs';
import { redactSecrets, safeShortMessage } from '../redactor.mjs';
import { sanitizeRequestId } from '../shared/trace-metrics.mjs';
import {
  extractDeepErrorCode,
  extractDeepErrorMessage,
  extractDeepErrorStatus,
  extractDeepErrorType,
  extractErrorArrayText,
  firstMeaningfulText,
  hasMeaningfulErrorValue,
  meaningfulErrorType,
  safeJsonStringify,
} from './base.mjs';

function buildSystemPrompt(stage) {
  if (stage === 'plan') {
    return [
      'You are a senior software architect in read-only HTTP mode with NO local file or shell tools.',
      'Base your specification strictly on the provided context; never invent unseen file contents or line numbers (flag missing details as [UNVERIFIED]).',
    ].join(' ');
  }
  return 'You are a senior software engineer in HTTP-only mode with NO workspace tools. Output concise, exact code changes and verification steps strictly from the given specification.';
}

const NON_TEXT_CHAT_PART_TYPES = new Set([
  'thinking',
  'reasoning',
  'reasoning_text',
  'summary_text',
  'thought',
  'refusal',
]);

function extractChatText(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        if (part.thought === true) return '';
        const pType = String(part.type || '').toLowerCase();
        if (NON_TEXT_CHAT_PART_TYPES.has(pType)) return '';
        return typeof part.text === 'string' ? part.text : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractChatRefusal(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return '';
  if (typeof msg.refusal === 'string' && msg.refusal.trim()) return msg.refusal.trim();
  if (Array.isArray(msg.content)) {
    const parts = [];
    for (const part of msg.content) {
      if (part && typeof part === 'object' && String(part.type || '').toLowerCase() === 'refusal') {
        const txt = typeof part.refusal === 'string' ? part.refusal : typeof part.text === 'string' ? part.text : '';
        if (txt.trim()) parts.push(txt.trim());
      }
    }
    return parts.join('\n');
  }
  return '';
}

const MAX_HTTP_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MiB response ceiling to protect MCP process memory

function getNormalizedPathname(normalizedUrl) {
  try {
    return new URL(normalizedUrl).pathname.replace(/\/+$/u, '');
  } catch {
    return String(normalizedUrl ?? '').replace(/[?#].*$/u, '').replace(/\/+$/u, '');
  }
}

function appendEndpointPath(normalizedUrl, suffix) {
  const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
  try {
    const parsed = new URL(normalizedUrl);
    const basePath = parsed.pathname.replace(/\/+$/u, '');
    parsed.pathname = `${basePath}${cleanSuffix}`;
    return parsed.toString();
  } catch {
    const base = String(normalizedUrl ?? '').replace(/\/+$/u, '');
    return `${base}${cleanSuffix}`;
  }
}

function stripOpenAiV1Path(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.pathname = parsed.pathname.replace(/\/+$/u, '').replace(/\/v1(?:\/openai)?$/iu, '') || '/';
    return parsed.toString().replace(/\/+$/u, '');
  } catch {
    return String(rawUrl ?? '').replace(/\/+$/u, '').replace(/\/v1(?:\/openai)?$/iu, '');
  }
}

// OpenCode Zen & Go only expose native Gemini generateContent under /inference[/go]/google; when the
// OpenAI-compatible endpoint (/inference[/go]/openai[/v1]) rejects a Gemini model with HTTP 400, rewrite
// the base so buildGeminiRequest appends /v1beta/models/<model>:generateContent to the supported path.
export function resolveGeminiFallbackBaseUrl(baseUrl) {
  const raw = String(baseUrl ?? '').trim();
  const withScheme = raw && !/^https?:\/\//iu.test(raw) ? `https://${raw}` : raw;
  let parsed = null;
  try {
    parsed = new URL(withScheme);
  } catch {
    return stripOpenAiV1Path(raw);
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
  if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) {
    if (/^\/inference\/go\/openai(?:\/v1)?\/?$/iu.test(parsed.pathname)) {
      parsed.pathname = '/inference/go/google';
      return parsed.toString().replace(/\/+$/u, '');
    }
    if (/^\/inference\/openai(?:\/v1)?\/?$/iu.test(parsed.pathname)) {
      parsed.pathname = '/inference/google';
      return parsed.toString().replace(/\/+$/u, '');
    }
  }
  return stripOpenAiV1Path(withScheme);
}

const OPENCODE_SESSION_ID_RE = /^[\x21-\x7e]{1,128}$/u;
const OPENCODE_EXEMPT_PATH_RE = /\/(?:usage|models|embeddings|decisions|systemone)(?:\/|$)/iu;

export function isOpencodeInferenceUrl(rawUrl) {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
    if (host !== 'opencode.ai' && !host.endsWith('.opencode.ai')) return false;
    if (!/^\/(?:inference|zen)(?:\/|$)/iu.test(parsed.pathname)) return false;
    if (OPENCODE_EXEMPT_PATH_RE.test(parsed.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

export function isOpencodeProvider(provider) {
  if (!provider || typeof provider !== 'object') return false;
  const cli = String(provider.cli ?? '').trim().toLowerCase();
  const id = String(provider.id ?? '').trim().toLowerCase();
  const tpl = String(provider.templateId ?? '').trim().toLowerCase();
  return cli === 'opencode' || id === 'opencode' || tpl === 'opencode' || tpl === 'opencode-zen';
}

function isLoopbackUrl(rawUrl) {
  try {
    const host = new URL(String(rawUrl ?? '')).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function sanitizeOpencodeSessionId(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return '';
  return OPENCODE_SESSION_ID_RE.test(trimmed) ? trimmed : '';
}

function extractSessionFingerprintText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim()) parts.push(item.trim());
    } else if (item && typeof item === 'object') {
      if (typeof item.text === 'string' && item.text.trim()) parts.push(item.text.trim());
      else if (item.type === 'image' || item.type === 'image_url') parts.push('[image]');
      else if (item.type === 'file' && item.attachment?.name) parts.push(`[file:${item.attachment.name}]`);
      else if (item.type === 'tool-call' && item.name) parts.push(`[tool:${item.name}]`);
    }
  }
  return parts.join('\n').trim();
}

function readHeaderCaseInsensitive(headers, targetLower) {
  if (!headers || typeof headers !== 'object') return '';
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === targetLower) {
      if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : '';
      return typeof v === 'string' ? v : '';
    }
  }
  return '';
}

/**
 * Derive a stable, per-conversation `x-opencode-session` value compliant with OpenCode Go:
 * 1. Explicit caller/host session ID (when valid printable ASCII <= 128 chars).
 * 2. Native session fields on `options` (`sessionId`, `conversationId`, `threadId`, `chatId`,
 *    `promptCacheKey`, `cacheKey`, `metadata.*`, or `headers['x-opencode-session'|'x-session-id'|'session_id']`).
 * 3. Deterministic conversation fingerprint derived from the first `user` message in `options.messages`
 *    (stays constant across multi-turn tool-call loops & follow-ups even when dynamic system timestamps change;
 *    distinct across different conversations).
 * 4. Single-shot `prompt` fingerprint, or random `ses_<hex>` if all inputs are empty.
 */
export function deriveOpencodeSessionId({ explicitSessionId = '', options = null, prompt = '' } = {}) {
  const direct = sanitizeOpencodeSessionId(explicitSessionId);
  if (direct) return direct;

  if (options && typeof options === 'object') {
    const meta = options.metadata && typeof options.metadata === 'object' ? options.metadata : null;
    const optHeaders = options.headers && typeof options.headers === 'object' ? options.headers : null;
    const candidates = [
      options.sessionId,
      options.conversationId,
      options.threadId,
      options.chatId,
      options.promptCacheKey,
      options.cacheKey,
      meta?.sessionId,
      meta?.session_id,
      meta?.conversationId,
      meta?.conversation_id,
      readHeaderCaseInsensitive(optHeaders, 'x-opencode-session'),
      readHeaderCaseInsensitive(optHeaders, 'x-session-id'),
      readHeaderCaseInsensitive(optHeaders, 'session_id'),
    ];
    for (const cand of candidates) {
      const clean = sanitizeOpencodeSessionId(cand);
      if (clean) return clean;
    }

    const messages = Array.isArray(options.messages) ? options.messages : [];
    let anchor = '';
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      if (String(msg.role || '').toLowerCase() === 'user') {
        const text = extractSessionFingerprintText(msg.content);
        if (text) {
          anchor = `u:${text}`;
          break;
        }
      }
    }
    if (!anchor) {
      for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        const text = extractSessionFingerprintText(msg.content);
        if (text) {
          anchor = `m:${String(msg.role || '')}:${text}`;
          break;
        }
      }
    }
    if (!anchor && typeof options.system === 'string' && options.system.trim()) {
      anchor = `s:${options.system.trim()}`;
    }
    if (anchor) {
      const digest = createHash('sha256').update(anchor, 'utf8').digest('hex').slice(0, 24);
      return `ses_${digest}`;
    }
  }

  if (typeof prompt === 'string' && prompt.trim()) {
    const digest = createHash('sha256').update(`p:${prompt.trim()}`, 'utf8').digest('hex').slice(0, 24);
    return `ses_${digest}`;
  }

  return `ses_${randomBytes(12).toString('hex')}`;
}

/**
 * Return `{ 'x-opencode-session': '<id>' }` when targeting OpenCode Go/Zen inference endpoints
 * (or a loopback test endpoint bound to an OpenCode provider); returns `{}` for all other hosts.
 */
export function buildOpencodeSessionHeaders({
  url = '',
  provider = null,
  sessionId = '',
  options = null,
  prompt = '',
  existingHeaders = null,
} = {}) {
  const isTarget = isOpencodeInferenceUrl(url) || (isLoopbackUrl(url) && isOpencodeProvider(provider));
  if (!isTarget) return {};
  const existing = sanitizeOpencodeSessionId(readHeaderCaseInsensitive(existingHeaders, 'x-opencode-session'));
  if (existing) return {};
  return {
    'x-opencode-session': deriveOpencodeSessionId({ explicitSessionId: sessionId, options, prompt }),
  };
}

const CANCEL_READER_TIMEOUT_MS = 1000;

function createTooLargeErr(maxBytes) {
  const err = new Error(`Gateway response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB safety limit.`);
  err.code = 'HTTP_200_TERMINAL';
  return err;
}

async function cancelReaderBounded(reader, maxWaitMs = CANCEL_READER_TIMEOUT_MS) {
  if (!reader || typeof reader.cancel !== 'function') return;
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve(reader.cancel()).catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    // Best-effort bounded cancel
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readBoundedResponseText(response, maxBytes = MAX_HTTP_RESPONSE_BYTES, signal = null) {
  const createAbortErr = () => {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    return err;
  };
  if (signal?.aborted) {
    await cancelReaderBounded(response?.body, CANCEL_READER_TIMEOUT_MS);
    throw createAbortErr();
  }
  const contentLengthHeader = response?.headers?.get?.('content-length');
  if (contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== '') {
    const declaredLength = Number.parseInt(String(contentLengthHeader).trim(), 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await cancelReaderBounded(response?.body, CANCEL_READER_TIMEOUT_MS);
      throw createTooLargeErr(maxBytes);
    }
  }
  let onAbort = null;
  const abortPromise = signal
    ? new Promise((_, reject) => {
        onAbort = () => reject(createAbortErr());
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  const raceAbort = (promise) => (abortPromise ? Promise.race([promise, abortPromise]) : promise);

  try {
    if (response?.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await raceAbort(reader.read());
          if (done) break;
          if (!value) continue;
          const buf = Buffer.isBuffer(value)
            ? value
            : value instanceof Uint8Array
              ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
              : Buffer.from(value);
          total += buf.byteLength;
          if (total > maxBytes) {
            await cancelReaderBounded(reader, CANCEL_READER_TIMEOUT_MS);
            throw createTooLargeErr(maxBytes);
          }
          chunks.push(buf);
        }
        return Buffer.concat(chunks, total).toString('utf8');
      } catch (err) {
        await cancelReaderBounded(reader, CANCEL_READER_TIMEOUT_MS);
        throw err;
      } finally {
        try {
          reader.releaseLock?.();
        } catch {
          // ignore
        }
      }
    }
    const text = await raceAbort(response.text());
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw createTooLargeErr(maxBytes);
    }
    return text;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function extractResponsesText(data) {
  if (typeof data?.output_text === 'string' && data.output_text) {
    return data.output_text;
  }
  if (Array.isArray(data?.output)) {
    const parts = [];
    for (const item of data.output) {
      if (String(item?.type || '').toLowerCase() === 'reasoning') continue;
      if (typeof item?.text === 'string') parts.push(item.text);
      if (Array.isArray(item?.content)) {
        for (const c of item.content) {
          const cType = String(c?.type || '').toLowerCase();
          if (cType === 'reasoning' || cType === 'reasoning_text' || cType === 'summary_text' || cType === 'refusal') {
            continue;
          }
          if (typeof c?.text === 'string') parts.push(c.text);
        }
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractResponsesRefusal(data) {
  if (!Array.isArray(data?.output)) return '';
  const parts = [];
  for (const item of data.output) {
    if (!Array.isArray(item?.content)) continue;
    for (const c of item.content) {
      if (c && typeof c === 'object' && String(c.type || '').toLowerCase() === 'refusal') {
        const txt = typeof c.refusal === 'string' ? c.refusal : typeof c.text === 'string' ? c.text : '';
        if (txt.trim()) parts.push(txt.trim());
      }
    }
  }
  return parts.join('\n');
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

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part) => part?.thought !== true)
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .filter((text) => text.length > 0)
    .join('\n');
}

function extractUsage(data, wireApi) {
  if (wireApi === 'gemini') {
    const um = data?.usageMetadata;
    if (!um || typeof um !== 'object') return null;
    return {
      input_tokens: um.promptTokenCount ?? 0,
      output_tokens: um.candidatesTokenCount ?? 0,
      ...(um.thoughtsTokenCount != null && Number.isFinite(Number(um.thoughtsTokenCount))
        ? { thinking_tokens: Number(um.thoughtsTokenCount) }
        : {}),
      ...(um.cachedContentTokenCount != null && Number.isFinite(Number(um.cachedContentTokenCount))
        ? { cache_read_tokens: Number(um.cachedContentTokenCount) }
        : {}),
    };
  }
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

function extractHostname(urlStr) {
  try {
    return new URL(urlStr).hostname.toLowerCase().replace(/\.$/u, '');
  } catch {
    return '';
  }
}

/**
 * Apply provider/wireApi-aware thinking & reasoning_effort payload fields.
 * Returns `{ appliedThinkingParams: boolean }` so the caller knows whether a 400/422
 * thinking-parameter rejection can be retried once with those fields stripped.
 */
export function applyThinkingParams(body, { wireApi, normalizedBaseUrl, model, effort }) {
  const normEffort = String(effort ?? '').trim().toLowerCase();
  if (!normEffort) return { appliedThinkingParams: false };

  const host = extractHostname(normalizedBaseUrl);
  const modelLower = String(model ?? '').trim().toLowerCase();

  if (wireApi === 'gemini') {
    const geminiModel = modelLower.replace(/^models\//iu, '');
    let thinkingConfig;
    if (/^gemini-2\.5(?:-|$)/iu.test(geminiModel)) {
      const budgets = { none: 0, low: 2048, medium: 8192, high: 24576, xhigh: 24576, max: 24576 };
      if (!Object.hasOwn(budgets, normEffort)) {
        return { appliedThinkingParams: false };
      }
      thinkingConfig = { thinkingBudget: budgets[normEffort] };
    } else if (/^gemini-4(?:\.|-|$)/iu.test(geminiModel)) {
      if (normEffort === 'none') return { appliedThinkingParams: false };
      thinkingConfig = {
        thinkingLevel: normEffort === 'low' ? 'LOW' : normEffort === 'medium' ? 'MEDIUM' : 'HIGH',
      };
    } else if (normEffort === 'none') {
      thinkingConfig = { thinkingBudget: 0 };
    } else {
      thinkingConfig = {
        thinkingLevel: normEffort === 'low' ? 'LOW' : normEffort === 'medium' ? 'MEDIUM' : 'HIGH',
      };
    }
    body.generationConfig = { ...(body.generationConfig || {}), thinkingConfig };
    return { appliedThinkingParams: true };
  }

  if (wireApi === 'anthropic') {
    if (normEffort === 'none') {
      body.thinking = { type: 'disabled' };
    } else {
      // Official Anthropic Messages API requires `thinking: { type: "adaptive" }`
      // alongside `output_config.effort` (especially `xhigh`/`max`, which 400 when thinking is disabled).
      body.thinking = { type: 'adaptive' };
      body.output_config = { effort: normEffort };
      if (normEffort === 'high' || normEffort === 'xhigh' || normEffort === 'max') {
        body.max_tokens = Math.max(Number(body.max_tokens) || 0, 32768);
      }
    }
    return { appliedThinkingParams: true };
  }

  if (wireApi === 'responses') {
    let eff = normEffort;
    // Legacy OpenAI o1/o3/o4 models only accept low/medium/high
    if (/^(?:o1|o3|o4)(?:-|$)/iu.test(modelLower)) {
      if (eff === 'max' || eff === 'xhigh') eff = 'high';
      else if (eff === 'none') eff = 'low';
    } else if (eff === 'max' && host === 'api.openai.com') {
      // Official OpenAI Responses API caps reasoning.effort at `xhigh` (not `max`)
      eff = 'xhigh';
    }
    body.reasoning = { effort: eff };
    return { appliedThinkingParams: true };
  }

  // wireApi === 'chat'
  // 1. Xiaomi MiMo official API & Token Plan clusters use `thinking: { type: "enabled" | "disabled" }`
  if (/(?:^|\.)xiaomimimo\.com$/iu.test(host) || (host !== 'openrouter.ai' && /^mimo-/iu.test(modelLower))) {
    body.thinking = { type: normEffort === 'none' ? 'disabled' : 'enabled' };
    return { appliedThinkingParams: true };
  }

  // 2. OpenRouter natively supports the full enum (`none`..`max`)
  if (host === 'openrouter.ai') {
    body.reasoning_effort = normEffort;
    return { appliedThinkingParams: true };
  }

  // 3. MiniMax official endpoints (CN / Global / US) support `low..max` and `reasoning_split: true`
  if (/(?:^|\.)minimax(?:i\.com|\.io)$/iu.test(host) || /^minimax-/iu.test(modelLower)) {
    if (normEffort === 'none') {
      body.reasoning_effort = 'low';
    } else {
      body.reasoning_effort = normEffort;
    }
    body.reasoning_split = true;
    return { appliedThinkingParams: true };
  }

  // 4. DeepSeek official / DeepSeek models: `none` / `low` / `high` / `max`
  if (host === 'api.deepseek.com' || /deepseek/iu.test(modelLower)) {
    if (normEffort === 'none') {
      body.reasoning_effort = 'none';
    } else if (normEffort === 'medium') {
      body.reasoning_effort = 'low';
    } else if (normEffort === 'xhigh') {
      body.reasoning_effort = 'high';
    } else {
      body.reasoning_effort = normEffort;
    }
    return { appliedThinkingParams: true };
  }

  // 5a. Zhipu / Z.AI GLM: `thinking: { type: "enabled" }` + reasoning_effort (omit `none`)
  if (
    host === 'open.bigmodel.cn' ||
    host === 'api.z.ai' ||
    (host !== 'openrouter.ai' && /^glm-/iu.test(modelLower))
  ) {
    if (normEffort === 'none') return { appliedThinkingParams: false };
    body.thinking = { type: 'enabled' };
    body.reasoning_effort = normEffort === 'medium' ? 'low' : normEffort === 'xhigh' ? 'high' : normEffort;
    return { appliedThinkingParams: true };
  }

  // 5b. Moonshot / Kimi: `low` / `high` / `max` (flagship models enforce thinking so omit `none`)
  if (
    /^api\.moonshot\.(?:cn|ai)$/iu.test(host) ||
    /^api\.kimi\.(?:com|ai)$/iu.test(host) ||
    (host !== 'openrouter.ai' && /^kimi-/iu.test(modelLower))
  ) {
    if (normEffort === 'none') return { appliedThinkingParams: false };
    body.reasoning_effort = normEffort === 'medium' ? 'low' : normEffort === 'xhigh' ? 'high' : normEffort;
    return { appliedThinkingParams: true };
  }

  // 6a. Qwen / DashScope (API + Coding Plan CN/Global): `enable_thinking` + `reasoning_effort` (`max` -> `xhigh`)
  if (
    /(?:^|\.)dashscope(?:-intl)?\.aliyuncs\.com$/iu.test(host) ||
    (host !== 'openrouter.ai' && /^qwen/iu.test(modelLower))
  ) {
    if (normEffort === 'none') {
      body.enable_thinking = false;
      return { appliedThinkingParams: true };
    }
    body.enable_thinking = true;
    body.reasoning_effort = normEffort === 'max' ? 'xhigh' : normEffort;
    return { appliedThinkingParams: true };
  }

  // 6b. Gemini OpenAI-compat: `low` / `medium` / `high` / `xhigh` (`max` -> `xhigh`)
  if (host === 'generativelanguage.googleapis.com') {
    body.reasoning_effort = normEffort === 'max' ? 'xhigh' : normEffort;
    return { appliedThinkingParams: true };
  }

  // 7. Legacy OpenAI o1/o3/o4 models on Chat Completions
  if (/^(?:o1|o3|o4)(?:-|$)/iu.test(modelLower)) {
    if (normEffort === 'max' || normEffort === 'xhigh') body.reasoning_effort = 'high';
    else if (normEffort === 'none') body.reasoning_effort = 'low';
    else body.reasoning_effort = normEffort;
    return { appliedThinkingParams: true };
  }

  // 7b. OpenAI official API on Chat Completions (`max` -> `xhigh`)
  if (host === 'api.openai.com') {
    body.reasoning_effort = normEffort === 'max' ? 'xhigh' : normEffort;
    return { appliedThinkingParams: true };
  }

  // 8. Generic OpenAI-compatible Chat Completions (pass through; 400/422 compatibility guard retries cleanly if rejected)
  body.reasoning_effort = normEffort;
  return { appliedThinkingParams: true };
}

export function stripThinkingParams(body, { originalMaxTokens } = {}) {
  const clone = { ...body };
  delete clone.reasoning_effort;
  delete clone.reasoning;
  delete clone.reasoning_split;
  delete clone.thinking;
  delete clone.output_config;
  delete clone.enable_thinking;
  if (originalMaxTokens !== undefined) {
    clone.max_tokens = originalMaxTokens;
  } else {
    delete clone.max_tokens;
  }
  if (clone.generationConfig && typeof clone.generationConfig === 'object') {
    clone.generationConfig = { ...clone.generationConfig };
    delete clone.generationConfig.thinkingConfig;
    if (Object.keys(clone.generationConfig).length === 0) {
      delete clone.generationConfig;
    }
  }
  return clone;
}

export function isThinkingParamRejection(status, rawText, { raisedMaxTokens = false } = {}) {
  if (status !== 400 && status !== 422) return false;
  const text = String(rawText ?? '');
  if (!text) return false;
  return (
    /\b(?:reasoning_effort|reasoning_split|output_config(?:\.effort)?|thinkingConfig|thinking_config|thinkingLevel|thinking_level|thinkingBudget|thinking_budget|thinking|reasoning|enable_thinking|effort)\b[\s\S]{0,120}(?:unsupported|invalid|unknown|not\s+(?:supported|allowed|valid|permitted)|unrecognized|extra|forbidden|disabled|cannot\s+be\s+disabled|input\s+should\s+be|must\s+be\s+one\s+of|supported\s+values?|valid\s+values?|literal_error|extra_forbidden)/iu.test(
      text,
    ) ||
    /(?:does\s+not|doesn['’]t)\s+support[\s\S]{0,60}\b(?:(?:adaptive|extended)\s+thinking|thinking(?:Config|_config|Level|_level|Budget|_budget)?|reasoning(?:_effort|_split)?|output_config|effort|enable_thinking)\b/iu.test(
      text,
    ) ||
    /(?:unsupported|invalid|unknown|unrecognized|extra)\s+(?:(?:request\s+)?argument|parameter|field|value|effort|option|name)[\s\S]{0,160}\b(?:reasoning_effort|reasoning_split|output_config|thinkingConfig|thinking_config|thinkingLevel|thinking_level|thinkingBudget|thinking_budget|thinking|reasoning|effort|enable_thinking)\b/iu.test(
      text,
    ) ||
    /(?:cannot\s+disable|not\s+enabled)[\s\S]{0,40}\b(?:thinking|reasoning)\b/iu.test(text) ||
    /temperature[^.\n]{0,40}only be set to 1 when thinking/iu.test(text) ||
    /\b(?:thinking|reasoning)\b[\s\S]{0,40}(?:is\s+not\s+enabled|cannot\s+be\s+disabled)/iu.test(text) ||
    /not\s+(?:a\s+)?valid\s+(?:thinking|reasoning|effort|parameter|field|value|option)[\s\S]{0,80}\b(?:reasoning_effort|reasoning_split|output_config|thinkingConfig|thinking_config|thinkingLevel|thinking_level|thinkingBudget|thinking_budget|thinking|reasoning|effort|enable_thinking)\b/iu.test(
      text,
    ) ||
    /not\s+(?:a\s+)?valid\s+(?:thinking|reasoning)(?:\s+(?:level|effort|budget|mode|param(?:eter)?|field|value|option))?\b/iu.test(
      text,
    ) ||
    /(?:literal_error|extra_forbidden)[\s\S]{0,120}\b(?:reasoning_effort|reasoning_split|output_config|thinkingConfig|thinking_config|thinkingLevel|thinking_level|thinkingBudget|thinking_budget|thinking|reasoning|effort|enable_thinking)\b/iu.test(
      text,
    ) ||
    /(?:thinking\s*)?budget\s+0\s+is\s+invalid|only\s+works\s+in\s+thinking\s+mode|expected\s+`?thinking`?\s+or\s+`?redacted_thinking`?/iu.test(text) ||
    (raisedMaxTokens &&
      /\bmax_tokens\b[\s\S]{0,120}(?:exceed|greater|maximum|too\s+large|limit|invalid|must\s+be\s*(?:<=|less|at\s+most))/iu.test(
        text,
      )) ||
    /["']?code["']?\s*[:=]\s*["']?3051\b/iu.test(text)
  );
}

export function buildGeminiRequest({ baseUrl, model, apiKey, sysPrompt, prompt, effort }) {
  const modelId = String(model ?? '').trim().replace(/^models\//iu, '').trim();
  const encoded = encodeURIComponent(modelId);
  const norm = normalizeBaseUrl(baseUrl, 'gemini');
  if (!norm) {
    throw new Error('Base URL is invalid or blocked.');
  }
  if (!modelId) {
    throw new Error('Model ID is empty.');
  }
  const normPath = getNormalizedPathname(norm);
  const endpoint = appendEndpointPath(
    norm,
    /\/v\d+(?:alpha|beta)?$/iu.test(normPath)
      ? `/models/${encoded}:generateContent`
      : `/v1beta/models/${encoded}:generateContent`,
  );
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-goog-api-key': apiKey,
  };
  const body = {
    systemInstruction: { parts: [{ text: sysPrompt }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
  };
  const { appliedThinkingParams } = applyThinkingParams(body, {
    wireApi: 'gemini',
    normalizedBaseUrl: norm,
    model: modelId,
    effort,
  });
  return { endpoint, headers, body, appliedThinkingParams, normalizedBaseUrl: norm };
}

export function isChatProtocolUnsupportedForGemini(status, rawText, model) {
  if (status !== 400) return false;
  if (!/gemini/iu.test(String(model ?? ''))) return false;
  const text = String(rawText ?? '');
  if (!text) return false;
  return (
    /protocol_not_supported/iu.test(text) ||
    /(?:does\s+not\s+support|unsupported|不支持)[\s\S]{0,60}chat[\s_-]*completions?/iu.test(text) ||
    /chat[\s_-]*completions?[\s\S]{0,40}(?:not\s+supported|unsupported|不支持)/iu.test(text)
  );
}

export async function runHttpTask({
  prompt,
  model,
  baseUrl,
  wireApi = 'chat',
  apiKey,
  stage = 'plan',
  effort = '',
  sessionId = '',
  timeoutSec = 300,
  signal,
  secrets = [],
  fetchImpl = fetch,
}) {
  const started = Date.now();
  const cleanBaseUrl = String(baseUrl ?? '').trim();
  const cleanApiKey = String(apiKey ?? '').trim();
  const cleanModel = String(model ?? '').trim();
  const safeTimeoutSec = Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0 ? Number(timeoutSec) : 300;
  const safeSecrets = Array.isArray(secrets) ? secrets : [];
  const redactList = [...safeSecrets, ...(cleanApiKey ? [cleanApiKey] : [])];

  if (!cleanBaseUrl) {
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
  if (!cleanApiKey) {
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
  if (!cleanModel) {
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

  if (isPackyConsoleUrl(cleanBaseUrl)) {
    return {
      ok: false,
      output: '',
      error: 'PackyCode console URL cannot be used as an API Base URL.',
      status: 400,
      durationMs: 0,
      stdout: '',
      stderr: 'PackyCode console URL cannot be used as an API Base URL.',
    };
  }
  let effectiveWireApi = wireApi;
  const normalized = normalizeBaseUrl(cleanBaseUrl, wireApi);
  if (!normalized) {
    return {
      ok: false,
      output: '',
      error: 'Base URL is invalid or blocked.',
      status: 400,
      durationMs: 0,
      stdout: '',
      stderr: 'Base URL is invalid or blocked.',
    };
  }
  if (wireApi === 'gemini' && !cleanModel.replace(/^models\//iu, '').trim()) {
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
  const sysPrompt = buildSystemPrompt(stage);

  let endpoint;
  let headers;
  let body;
  let appliedThinkingParams = false;

  if (wireApi === 'gemini') {
    const geminiReq = buildGeminiRequest({
      baseUrl: cleanBaseUrl,
      model: cleanModel,
      apiKey: cleanApiKey,
      sysPrompt,
      prompt,
      effort,
    });
    endpoint = geminiReq.endpoint;
    headers = geminiReq.headers;
    body = geminiReq.body;
    appliedThinkingParams = geminiReq.appliedThinkingParams;
  } else if (wireApi === 'anthropic') {
    const normPath = getNormalizedPathname(normalized);
    endpoint = appendEndpointPath(normalized, /\/v1$/iu.test(normPath) ? '/messages' : '/v1/messages');
    headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-api-key': cleanApiKey,
      'anthropic-version': '2023-06-01',
    };
    body = {
      model: cleanModel,
      max_tokens: 16384,
      system: sysPrompt,
      messages: [{ role: 'user', content: prompt }],
    };
  } else if (wireApi === 'responses') {
    endpoint = appendEndpointPath(normalized, '/responses');
    headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${cleanApiKey}`,
    };
    body = {
      model: cleanModel,
      instructions: sysPrompt,
      input: prompt,
    };
  } else {
    endpoint = appendEndpointPath(normalized, '/chat/completions');
    headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${cleanApiKey}`,
    };
    body = {
      model: cleanModel,
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: prompt },
      ],
    };
  }

  const applyOpencodeHeaders = (targetUrl, hdrs) => {
    const ocHeaders = buildOpencodeSessionHeaders({
      url: targetUrl,
      sessionId,
      prompt,
      existingHeaders: hdrs,
    });
    if (Object.keys(ocHeaders).length === 0) return hdrs;
    const hasUa = Boolean(readHeaderCaseInsensitive(hdrs, 'user-agent'));
    return {
      ...(hasUa ? {} : { 'User-Agent': 'model-scheduler/1.0' }),
      ...hdrs,
      ...ocHeaders,
    };
  };
  headers = applyOpencodeHeaders(endpoint, headers);

  let originalMaxTokens = Object.hasOwn(body, 'max_tokens') ? body.max_tokens : undefined;
  if (wireApi !== 'gemini') {
    const thinking = applyThinkingParams(body, {
      wireApi,
      normalizedBaseUrl: normalized,
      model: cleanModel,
      effort,
    });
    appliedThinkingParams = thinking.appliedThinkingParams;
  }

  const effectiveTimeoutSec = Math.max(10, safeTimeoutSec);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutSec * 1000);
  timer.unref?.();

  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return {
        ok: false,
        output: '',
        error: 'Task aborted by user.',
        code: 'ABORT_ERR',
        aborted: true,
        timedOut: false,
        timeoutReason: '',
        durationMs: Date.now() - started,
        stdout: '',
        stderr: '',
      };
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

function normalizeHttpFinishReason(raw, wireApi) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'length' || s === 'max_tokens' || s === 'max_output_tokens') return 'length';
  if (s === 'stop' || s === 'end_turn' || s === 'completed' || s === 'stop_sequence') return 'stop';
  if (s === 'tool_calls' || s === 'tool_use' || s === 'function_call') return 'tool_calls';
  if (s === 'content_filter' || s === 'refusal' || s === 'safety' || s === 'recitation' || s === 'blocklist' || s === 'prohibited_content' || s === 'spii') {
    return 'content_filter';
  }
  return wireApi ? s.slice(0, 32) : '';
}

function extractHttpRequestId(headers) {
  if (!headers || typeof headers.get !== 'function') return '';
  const raw =
    headers.get('x-request-id') ||
    headers.get('openai-request-id') ||
    headers.get('anthropic-request-id') ||
    headers.get('request-id') ||
    '';
  return sanitizeRequestId(raw);
}

function extractHttpFinishReason(parsed, wireApi) {
  if (!parsed || typeof parsed !== 'object') return '';
  if (wireApi === 'gemini') {
    return normalizeHttpFinishReason(parsed?.candidates?.[0]?.finishReason || parsed?.promptFeedback?.blockReason, wireApi);
  }
  if (wireApi === 'anthropic') {
    return normalizeHttpFinishReason(parsed?.stop_reason, wireApi);
  }
  if (wireApi === 'responses') {
    return normalizeHttpFinishReason(parsed?.incomplete_details?.reason || parsed?.status, wireApi);
  }
  return normalizeHttpFinishReason(parsed?.choices?.[0]?.finish_reason, wireApi);
}

  try {
    let response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    });
    let headersAt = Date.now();
    let rawText = await readBoundedResponseText(response, MAX_HTTP_RESPONSE_BYTES, controller.signal);

    // Gateways that reject OpenAI Chat Completions for Gemini models (HTTP 400 protocol_not_supported)
    // transparently retry once against the native Gemini REST generateContent endpoint.
    if (
      !response.ok &&
      effectiveWireApi === 'chat' &&
      isChatProtocolUnsupportedForGemini(response.status, rawText, cleanModel)
    ) {
      const fallbackBase = resolveGeminiFallbackBaseUrl(normalized);
      if (normalizeBaseUrl(fallbackBase, 'gemini')) {
        const geminiReq = buildGeminiRequest({
          baseUrl: fallbackBase,
          model: cleanModel,
          apiKey: cleanApiKey,
          sysPrompt,
          prompt,
          effort,
        });
        endpoint = geminiReq.endpoint;
        headers = applyOpencodeHeaders(endpoint, geminiReq.headers);
        body = geminiReq.body;
        originalMaxTokens = Object.hasOwn(body, 'max_tokens') ? body.max_tokens : undefined;
        appliedThinkingParams = geminiReq.appliedThinkingParams;
        effectiveWireApi = 'gemini';
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
          redirect: 'error',
        });
        headersAt = Date.now();
        rawText = await readBoundedResponseText(response, MAX_HTTP_RESPONSE_BYTES, controller.signal);
      }
    }

    // If a strict model/provider (e.g. non-reasoning xAI/Mistral/OpenAI or mandatory-thinking model
    // rejecting `none`) returns HTTP 400/422 specifically for thinking/effort params, retry once cleanly without them.
    const raisedMaxTokens = originalMaxTokens !== undefined && Number(body.max_tokens) > Number(originalMaxTokens);
    if (
      !response.ok &&
      appliedThinkingParams &&
      isThinkingParamRejection(response.status, rawText, { raisedMaxTokens })
    ) {
      const fallbackBody = stripThinkingParams(body, { originalMaxTokens });
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(fallbackBody),
        signal: controller.signal,
        redirect: 'error',
      });
      headersAt = Date.now();
      rawText = await readBoundedResponseText(response, MAX_HTTP_RESPONSE_BYTES, controller.signal);
    }

    const durationMs = Date.now() - started;
    const ttfbMs = Math.max(0, headersAt - started);
    const requestId = extractHttpRequestId(response.headers);
    const protocolFallback = effectiveWireApi !== wireApi;
    const baseMeta = {
      ttfbMs,
      wireApi: effectiveWireApi,
      ...(protocolFallback ? { protocolFallback: true } : {}),
      ...(requestId ? { requestId } : {}),
    };

    if (!response.ok) {
      const msg = safeShortMessage(`HTTP ${response.status}: ${rawText}`, redactList, 200);
      const diagStderr = safeShortMessage(`HTTP ${response.status}: ${rawText}`, redactList, 2048);
      return {
        ok: false,
        output: '',
        error: msg,
        status: response.status,
        headers: response.headers,
        durationMs,
        exitCode: response.status,
        stdout: '',
        stderr: diagStderr,
        ...baseMeta,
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
        ...baseMeta,
      };
    }

    const parsedUsage = extractUsage(parsed, effectiveWireApi);
    const parsedFinishReason = extractHttpFinishReason(parsed, effectiveWireApi);
    const failMeta = (explicitFinish = '') => ({
      ...baseMeta,
      ...(parsedUsage ? { usage: parsedUsage } : {}),
      ...(explicitFinish || parsedFinishReason ? { finishReason: explicitFinish || parsedFinishReason } : {}),
    });

    if (effectiveWireApi === 'responses') {
      const respStatus = String(parsed?.status || '').toLowerCase();
      if (
        respStatus === 'incomplete' ||
        respStatus === 'failed' ||
        respStatus === 'cancelled' ||
        respStatus === 'canceled' ||
        respStatus === 'in_progress'
      ) {
        const incReason =
          typeof parsed?.incomplete_details?.reason === 'string'
            ? parsed.incomplete_details.reason.trim()
            : '';
        const rawRespErr = parsed?.error;
        const errCode = extractDeepErrorCode(rawRespErr) || extractDeepErrorType(rawRespErr);
        const errText =
          extractDeepErrorMessage(rawRespErr, 0, new Set(), { descriptiveOnly: true }) ||
          extractErrorArrayText(rawRespErr, 0, new Set(), { descriptiveOnly: true }) ||
          extractErrorArrayText(parsed?.errors, 0, new Set(), { descriptiveOnly: true }) ||
          extractDeepErrorMessage(parsed?.data, 0, new Set(), { descriptiveOnly: true }) ||
          firstMeaningfulText(parsed?.message, parsed?.msg, parsed?.detail) ||
          extractDeepErrorMessage(rawRespErr) ||
          extractErrorArrayText(rawRespErr) ||
          extractErrorArrayText(parsed?.errors) ||
          extractDeepErrorMessage(parsed?.data) ||
          (typeof rawRespErr === 'number' && Number.isFinite(rawRespErr) && rawRespErr !== 0 ? String(rawRespErr) : '');
        const rawJsonFallback =
          hasMeaningfulErrorValue(rawRespErr) && typeof rawRespErr === 'object'
            ? safeJsonStringify(rawRespErr).trim()
            : '';
        const reason =
          incReason ||
          (errCode && errText && !errText.toLowerCase().includes(errCode.toLowerCase())
            ? `[${errCode}] ${errText}`
            : errText || errCode || rawJsonFallback);
        const rawMsg = reason
          ? `Responses API returned status "${respStatus}": ${reason}`
          : `Responses API returned status "${respStatus}".`;
        const msg = redactSecrets(rawMsg, redactList);
        const hasRespErrDetails =
          hasMeaningfulErrorValue(parsed?.error) ||
          hasMeaningfulErrorValue(parsed?.errors) ||
          Boolean(extractDeepErrorMessage(parsed?.data)) ||
          Boolean(firstMeaningfulText(parsed?.message, parsed?.msg, parsed?.detail));
        const isTerminalOutputState = respStatus !== 'failed' || !hasRespErrDetails;
        const respErrHttp = extractDeepErrorStatus(parsed);
        return {
          ok: false,
          output: '',
          error: msg,
          ...(isTerminalOutputState ? { code: 'HTTP_200_TERMINAL' } : {}),
          status: respErrHttp !== null && respErrHttp >= 400 ? respErrHttp : response.status,
          durationMs,
          stdout: '',
          stderr: msg,
          ...failMeta(incReason === 'max_output_tokens' ? 'length' : incReason === 'content_filter' ? 'content_filter' : ''),
        };
      }
    }

    // Detect HTTP 200 JSON error envelopes returned by some relays/proxies so they classify cleanly
    // (preserving billing/auth/quota/rate-limit keywords instead of falling through to empty output).
    const hasCompletionPayload = Boolean(
      parsed &&
        typeof parsed === 'object' &&
        ((Array.isArray(parsed.choices) && parsed.choices.length > 0) ||
          (Array.isArray(parsed.content) && parsed.content.length > 0) ||
          (Array.isArray(parsed.candidates) && parsed.candidates.length > 0) ||
          (typeof parsed.output_text === 'string' && parsed.output_text.trim()) ||
          (Array.isArray(parsed.output) && parsed.output.length > 0)),
    );
    const hasExplicitErrorField = Boolean(
      parsed &&
        typeof parsed === 'object' &&
        (hasMeaningfulErrorValue(parsed.error) ||
          (!hasCompletionPayload &&
            parsed.error != null &&
            parsed.error !== false &&
            parsed.error !== 0 &&
            Boolean(firstMeaningfulText(parsed.message, parsed.msg, parsed.detail)))),
    );
    const hasExplicitErrorsArray = Boolean(
      parsed &&
        typeof parsed === 'object' &&
        Array.isArray(parsed.errors) &&
        hasMeaningfulErrorValue(parsed.errors),
    );
    const envStatus = String(parsed?.status || '').trim().toLowerCase();
    const envHttpStatus = extractDeepErrorStatus(parsed);
    const hasFailedEnvHttp = envHttpStatus !== null && envHttpStatus >= 400;
    const isErrorStatusEnvelope = Boolean(
      parsed &&
        typeof parsed === 'object' &&
        (hasFailedEnvHttp ||
          envStatus === 'error' ||
          envStatus === 'failed' ||
          parsed.status === false ||
          parsed.code === false ||
          parsed.ok === false ||
          parsed.success === false),
    );
    if (hasExplicitErrorField || hasExplicitErrorsArray || isErrorStatusEnvelope) {
      const rawErr = hasExplicitErrorField ? parsed.error : null;
      const fallbackTopMsg =
        extractErrorArrayText(parsed.errors, 0, new Set(), { descriptiveOnly: true }) ||
        firstMeaningfulText(parsed.message, parsed.msg, parsed.detail) ||
        extractErrorArrayText(parsed.errors);
      let errMsg = '';
      if (typeof rawErr === 'string') {
        errMsg = rawErr.trim();
      } else if (typeof rawErr === 'number' && Number.isFinite(rawErr) && rawErr !== 0) {
        errMsg = fallbackTopMsg || String(rawErr);
      } else if (Array.isArray(rawErr)) {
        errMsg =
          extractErrorArrayText(rawErr, 0, new Set(), { descriptiveOnly: true }) ||
          extractErrorArrayText(parsed.errors, 0, new Set(), { descriptiveOnly: true }) ||
          firstMeaningfulText(parsed.message, parsed.msg, parsed.detail) ||
          extractErrorArrayText(rawErr) ||
          extractErrorArrayText(parsed.errors);
      } else if (rawErr && typeof rawErr === 'object') {
        const errCode = extractDeepErrorCode(rawErr);
        const errType = extractDeepErrorType(rawErr);
        const errText = extractDeepErrorMessage(rawErr, 0, new Set(), { descriptiveOnly: true });
        const effectiveText = errText || fallbackTopMsg || extractDeepErrorMessage(rawErr);
        if (errCode && effectiveText && !effectiveText.toLowerCase().includes(errCode.toLowerCase())) {
          errMsg = `[${errCode}] ${effectiveText}`;
        } else if (errType && errText && !errText.toLowerCase().includes(errType.toLowerCase())) {
          errMsg = `[${errType}] ${effectiveText}`;
        } else {
          errMsg = effectiveText || errCode || errType;
          if (!errMsg && !fallbackTopMsg && hasMeaningfulErrorValue(rawErr)) {
            errMsg = JSON.stringify(rawErr);
          }
        }
      } else if (rawErr != null && rawErr !== true) {
        errMsg = String(rawErr).trim();
      }
      if (!errMsg) {
        errMsg =
          fallbackTopMsg ||
          (rawErr === true
            ? 'true'
            : hasFailedEnvHttp
              ? `HTTP ${envHttpStatus}`
              : safeJsonStringify(hasMeaningfulErrorValue(rawErr) ? rawErr : parsed) || 'Unknown error');
      }
      const msg = safeShortMessage(`Gateway error: ${errMsg || 'Unknown error'}`, redactList, 200);
      const diagStderr = safeShortMessage(`Gateway error: ${errMsg || 'Unknown error'}`, redactList, 2048);
      return {
        ok: false,
        output: '',
        error: msg,
        status: hasFailedEnvHttp ? envHttpStatus : response.status,
        durationMs,
        stdout: '',
        stderr: diagStderr,
        ...failMeta(),
      };
    }

    if (effectiveWireApi === 'chat') {
      const chatFinish = parsed?.choices?.[0]?.finish_reason;
      if (chatFinish === 'length') {
        const msg = redactSecrets('Chat Completions output truncated (finish_reason: "length").', redactList);
        return {
          ok: false,
          output: '',
          error: msg,
          code: 'HTTP_200_TERMINAL',
          status: response.status,
          durationMs,
          stdout: '',
          stderr: msg,
          ...failMeta('length'),
        };
      }
      if (chatFinish === 'content_filter') {
        const msg = redactSecrets(
          'Chat Completions output blocked by content filter (finish_reason: "content_filter").',
          redactList,
        );
        return {
          ok: false,
          output: '',
          error: msg,
          code: 'HTTP_200_TERMINAL',
          status: response.status,
          durationMs,
          stdout: '',
          stderr: msg,
          ...failMeta('content_filter'),
        };
      }
    }

    if (effectiveWireApi === 'anthropic') {
      if (parsed?.stop_reason === 'max_tokens') {
        const msg = redactSecrets('Anthropic Messages output truncated (stop_reason: "max_tokens").', redactList);
        return {
          ok: false,
          output: '',
          error: msg,
          code: 'HTTP_200_TERMINAL',
          status: response.status,
          durationMs,
          stdout: '',
          stderr: msg,
          ...failMeta('length'),
        };
      }
      if (parsed?.stop_reason === 'refusal') {
        const msg = redactSecrets('Anthropic Messages request refused (stop_reason: "refusal").', redactList);
        return {
          ok: false,
          output: '',
          error: msg,
          code: 'HTTP_200_TERMINAL',
          status: response.status,
          durationMs,
          stdout: '',
          stderr: msg,
          ...failMeta('content_filter'),
        };
      }
    }

    if (effectiveWireApi === 'gemini') {
      const blockReason = String(parsed?.promptFeedback?.blockReason ?? '').trim();
      if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
        const msg = redactSecrets(`Gemini request blocked (blockReason: "${blockReason}").`, redactList);
        return {
          ok: false,
          output: '',
          error: msg,
          code: 'HTTP_200_TERMINAL',
          status: response.status,
          durationMs,
          stdout: '',
          stderr: msg,
          ...failMeta('content_filter'),
        };
      }
      const gemFinish = String(parsed?.candidates?.[0]?.finishReason ?? '').trim();
      if (gemFinish === 'MAX_TOKENS') {
        const msg = redactSecrets('Gemini output truncated (finishReason: "MAX_TOKENS").', redactList);
        return {
          ok: false,
          output: '',
          error: msg,
          code: 'HTTP_200_TERMINAL',
          status: response.status,
          durationMs,
          stdout: '',
          stderr: msg,
          ...failMeta('length'),
        };
      }
      if (
        gemFinish === 'SAFETY' ||
        gemFinish === 'RECITATION' ||
        gemFinish === 'BLOCKLIST' ||
        gemFinish === 'PROHIBITED_CONTENT' ||
        gemFinish === 'SPII'
      ) {
        const msg = redactSecrets(`Gemini output blocked (finishReason: "${gemFinish}").`, redactList);
        return {
          ok: false,
          output: '',
          error: msg,
          code: 'HTTP_200_TERMINAL',
          status: response.status,
          durationMs,
          stdout: '',
          stderr: msg,
          ...failMeta('content_filter'),
        };
      }
    }

    const rawOutput =
      effectiveWireApi === 'gemini'
        ? extractGeminiText(parsed)
        : effectiveWireApi === 'anthropic'
          ? extractAnthropicText(parsed)
          : effectiveWireApi === 'responses'
            ? extractResponsesText(parsed)
            : extractChatText(parsed);

    if (!rawOutput.trim()) {
      const refusal =
        effectiveWireApi === 'chat'
          ? extractChatRefusal(parsed)
          : effectiveWireApi === 'responses'
            ? extractResponsesRefusal(parsed)
            : '';
      if (refusal) {
        const label = effectiveWireApi === 'chat' ? 'Chat Completions' : 'Responses API';
        const msg = safeShortMessage(`${label} model refused request: ${refusal}`, redactList, 200);
        return {
          ok: false,
          output: '',
          error: msg,
          code: 'HTTP_200_TERMINAL',
          status: response.status,
          durationMs,
          stdout: '',
          stderr: msg,
          ...failMeta('content_filter'),
        };
      }
      return {
        ok: false,
        output: '',
        error: 'Model returned empty response.',
        code: 'HTTP_200_TERMINAL',
        status: response.status,
        durationMs,
        stdout: '',
        stderr: 'Empty model response.',
        ...failMeta(),
      };
    }

    const output = redactSecrets(rawOutput, redactList);
    return {
      ok: true,
      output,
      error: '',
      status: response.status,
      usage: parsedUsage,
      durationMs,
      exitCode: 0,
      stdout: output,
      stderr: '',
      ...baseMeta,
      ...(parsedFinishReason ? { finishReason: parsedFinishReason } : {}),
    };
  } catch (err) {
    const durationMs = Date.now() - started;
    const aborted = Boolean(signal?.aborted);
    let errCode = extractNetworkErrorCode(err);
    if (/^\d+$/u.test(errCode)) errCode = '';
    if (timedOut && !aborted && errCode === 'ABORT_ERR') errCode = '';
    errCode = errCode || (timedOut ? 'ETIMEDOUT' : aborted ? 'ABORT_ERR' : '');
    let rawMsg;
    if (timedOut) {
      rawMsg = `HTTP request timed out after ${effectiveTimeoutSec}s${errCode ? ` (${errCode})` : ''}`;
    } else if (aborted) {
      rawMsg = 'Task aborted by user.';
    } else {
      rawMsg = formatNetworkError(err, 'Network error');
      if (errCode && !rawMsg.includes(errCode)) rawMsg = `${rawMsg} (${errCode})`;
    }
    const msg = safeShortMessage(rawMsg, redactList, 200);
    return {
      ok: false,
      output: '',
      error: msg,
      code: errCode,
      timedOut,
      timeoutReason: timedOut ? 'wall' : '',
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
