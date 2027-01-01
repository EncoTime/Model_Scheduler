/**
 * Zero-dependency streaming HTTP wire engine translating all 4 standard LLM APIs
 * directly into canonical DeepSeek Harness `StreamChunk` events:
 *   - chat:      POST <base>/chat/completions (OpenAI-compatible SSE)
 *   - responses: POST <base>/responses        (OpenAI Responses API SSE)
 *   - anthropic: POST <base>/v1/messages      (Anthropic Messages API SSE)
 *   - gemini:    POST <base>/v1beta/models/<model>:streamGenerateContent?alt=sse
 *
 * Every outbound request includes DSH `attributionHeaders()` (`user-agent`).
 */

import { normalizeBaseUrl } from '#core/catalog.mjs';
import { safeShortMessage } from '#core/redactor.mjs';
import { sanitizeRequestId } from '#core/shared/trace-metrics.mjs';
import {
  applyThinkingParams,
  buildOpencodeSessionHeaders,
  isThinkingParamRejection,
  resolveGeminiFallbackBaseUrl,
  stripThinkingParams,
} from '#core/runners/http-runner.mjs';
import { parseSafeHttpUrl } from '#core/store.mjs';

const RFC_PRODUCT_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\/[!#$%&'*+.^_`|~0-9A-Za-z-]+)?$/u;
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;
const MAX_ERROR_BODY_BYTES = 128 * 1024;
const STREAM_IDLE_TIMEOUT_MS = 120_000;
const MAX_STREAM_WALL_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * Build DSH attribution headers matching `@deepseek-ai/dsh-llm/attribution`.
 * Preserves `DSH_USER_AGENT_SUFFIX` when valid.
 */
export function getDefaultGatewayHeaders({ version = '3.7.0' } = {}) {
  return { 'user-agent': `model-scheduler-gateway/${String(version || '3.7.0').trim()}` };
}

export function getDshAttributionHeaders({ version = '0.4.0-rc.1', env = process.env } = {}) {
  const base = `deepseek-harness/${String(version || '0.4.0-rc.1').trim()} (+https://github.com/deepseek-ai/deepseek-harness)`;
  const rawSuffix = typeof env?.DSH_USER_AGENT_SUFFIX === 'string' ? env.DSH_USER_AGENT_SUFFIX.trim() : '';
  const ua = rawSuffix && RFC_PRODUCT_TOKEN.test(rawSuffix) ? `${base} ${rawSuffix}` : base;
  return { 'user-agent': ua };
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

function stripTrailingV1(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.pathname = parsed.pathname.replace(/\/+$/u, '').replace(/\/v1$/iu, '') || '/';
    return parsed.toString().replace(/\/+$/u, '');
  } catch {
    return String(rawUrl ?? '').replace(/\/+$/u, '').replace(/\/v1$/iu, '');
  }
}

function extractBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (Array.isArray(content)) return content.filter((b) => b && typeof b === 'object');
  return [];
}

function extractPlainText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'image') parts.push('[image omitted]');
    else if (b.type === 'file' && b.attachment?.name) parts.push(`[file: ${b.attachment.name}]`);
  }
  return parts.join('\n');
}

function safeParseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return {};
  }
}

function parseRetryAfterMs(headerValue) {
  const raw = String(headerValue ?? '').trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return delta;
  }
  return undefined;
}

function extractUpstreamErrorMessage(rawText, status) {
  const trimmed = String(rawText ?? '').trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      const msg =
        parsed?.error?.message ||
        parsed?.message ||
        (typeof parsed?.error === 'string' ? parsed.error : '') ||
        parsed?.detail ||
        '';
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    } catch {
      // fall through to raw snippet
    }
    return trimmed.slice(0, 400);
  }
  return `HTTP ${status || 'error'}`;
}

export function createWireStreamError(message, { status, code = 'PROVIDER_ERROR', providerRetryAfterMs, afterOutput = false, secrets = [] } = {}) {
  const safeMsg = safeShortMessage(String(message || 'Provider request failed'), secrets, 400) || 'Provider request failed';
  const err = new Error(safeMsg);
  err.name = 'WireStreamError';
  err.code = code;
  if (Number.isInteger(status) && status >= 100 && status <= 599) err.status = status;
  if (Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs > 0) {
    err.providerRetryAfterMs = Math.round(providerRetryAfterMs);
  }
  err.afterOutput = Boolean(afterOutput);
  return err;
}

/**
 * Parse SSE `data:` payloads from a Web `ReadableStream<Uint8Array>`.
 * Handles `\r\n`, multi-line `data:` fields, comments, and `[DONE]`.
 */
export async function* parseSseLines(stream, signal, { onActivity = null } = {}) {
  if (!stream || typeof stream.getReader !== 'function') return;
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines = [];
  let streamDone = false;

  const throwAbort = () => {
    const reason = signal?.reason;
    if (reason instanceof Error) throw reason;
    const err = new Error(typeof reason === 'string' && reason ? reason : 'Stream aborted');
    err.name = 'AbortError';
    throw err;
  };

  const flushEvent = () => {
    if (dataLines.length === 0) return null;
    const payload = dataLines.join('\n');
    dataLines = [];
    return payload;
  };

  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      throwAbort();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) throwAbort();
      const { done, value } = await reader.read();
      if (signal?.aborted) throwAbort();
      if (done) {
        streamDone = true;
        break;
      }
      if (value && value.byteLength > 0) {
        onActivity?.();
      }
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl).replace(/\r$/u, '');
        buffer = buffer.slice(nl + 1);
        if (line === '') {
          const ev = flushEvent();
          if (ev !== null) {
            if (ev.trim() === '[DONE]') return;
            yield ev;
          }
        } else if (line.startsWith(':')) {
          // SSE comment / keepalive
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /u, ''));
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/u)) {
        if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).replace(/^ /u, ''));
      }
    }
    const tail = flushEvent();
    if (tail !== null && tail.trim() !== '[DONE]') yield tail;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (!streamDone) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel failures
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

// ---- Request Builders ----

function projectChatMessages(options, { preserveReasoningOnToolCalls = false, host = '' } = {}) {
  const out = [];
  if (typeof options.system === 'string' && options.system.trim()) {
    out.push({ role: 'system', content: options.system });
  }
  const rawMessages = Array.isArray(options.messages) ? options.messages : [];
  let lastUserIdx = -1;
  for (let i = rawMessages.length - 1; i >= 0; i -= 1) {
    if (rawMessages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  for (let i = 0; i < rawMessages.length; i += 1) {
    const msg = rawMessages[i];
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role;
    if (role === 'system' || role === 'developer') {
      const text = extractPlainText(msg.content);
      if (text) out.push({ role: 'system', content: text });
    } else if (role === 'user') {
      const text = extractPlainText(msg.content);
      out.push({ role: 'user', content: text });
    } else if (role === 'assistant') {
      const blocks = extractBlocks(msg.content);
      const textParts = [];
      const reasoningParts = [];
      const toolCalls = [];
      for (const b of blocks) {
        if (b.type === 'text' && typeof b.text === 'string') textParts.push(b.text);
        else if (b.type === 'reasoning' && typeof b.text === 'string' && b.text) reasoningParts.push(b.text);
        else if (b.type === 'tool-call' && b.id && b.name) {
          toolCalls.push({
            id: String(b.id),
            type: 'function',
            function: {
              name: String(b.name),
              arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments || {}),
            },
          });
        }
      }
      const entry = { role: 'assistant', content: textParts.length > 0 ? textParts.join('') : null };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      if (preserveReasoningOnToolCalls && i > lastUserIdx && toolCalls.length > 0 && (reasoningParts.length > 0 || host === 'api.deepseek.com')) {
        entry.reasoning_content = reasoningParts.join('');
      }
      out.push(entry);
    } else if (role === 'tool') {
      const text = extractPlainText(msg.content);
      out.push({
        role: 'tool',
        tool_call_id: String(msg.toolCallId || ''),
        content: text,
      });
    }
  }
  return out;
}

export function buildChatStreamRequest({
  baseUrl,
  apiKey,
  model,
  options = {},
  effort = '',
  attributionHeaders = getDshAttributionHeaders(),
  provider = null,
  sessionId = '',
}) {
  const normalized = normalizeBaseUrl(baseUrl, 'chat');
  if (!normalized || !parseSafeHttpUrl(normalized)) {
    throw createWireStreamError('Base URL is invalid or blocked.', { code: 'INVALID_REQUEST' });
  }
  const url = appendEndpointPath(normalized, '/chat/completions');
  if (!parseSafeHttpUrl(url)) {
    throw createWireStreamError('Base URL is invalid or blocked.', { code: 'INVALID_REQUEST' });
  }
  let host = '';
  try {
    host = new URL(normalized).hostname.toLowerCase();
  } catch {
    host = '';
  }
  const normEffort = String(effort ?? '').trim().toLowerCase();
  const preserveReasoningOnToolCalls =
    host === 'api.deepseek.com' ||
    /deepseek|reasoner|kimi|moonshot|glm|minimax/iu.test(String(model || '')) ||
    Boolean(normEffort && normEffort !== 'none');
  const body = {
    model,
    messages: projectChatMessages(options, { preserveReasoningOnToolCalls, host }),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.parameters || { type: 'object', properties: {} },
      },
    }));
  }
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature;
  }
  if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
    body.max_tokens = Math.round(options.maxTokens);
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop;
  const originalMaxTokens = body.max_tokens;
  let appliedThinkingParams = false;
  if (effort) {
    ({ appliedThinkingParams } = applyThinkingParams(body, { wireApi: 'chat', normalizedBaseUrl: normalized, model, effort }));
  }
  const raisedMaxTokens = Boolean(
    appliedThinkingParams &&
      typeof body.max_tokens === 'number' &&
      (originalMaxTokens === undefined || body.max_tokens > originalMaxTokens),
  );
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...attributionHeaders,
    ...buildOpencodeSessionHeaders({ url, provider, sessionId, options, existingHeaders: attributionHeaders }),
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  return { url, headers, body, appliedThinkingParams, originalMaxTokens, raisedMaxTokens };
}

function projectResponsesInput(options) {
  const instructionsParts = [];
  if (typeof options.system === 'string' && options.system.trim()) {
    instructionsParts.push(options.system.trim());
  }
  const input = [];
  for (const msg of options.messages || []) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = extractPlainText(msg.content);
      if (text) instructionsParts.push(text);
    } else if (msg.role === 'user') {
      input.push({ role: 'user', content: extractPlainText(msg.content) });
    } else if (msg.role === 'assistant') {
      const blocks = extractBlocks(msg.content);
      const textParts = [];
      for (const b of blocks) {
        if (b.type === 'text' && typeof b.text === 'string' && b.text) textParts.push(b.text);
        else if (b.type === 'tool-call' && b.id && b.name) {
          if (textParts.length > 0) {
            input.push({ role: 'assistant', content: textParts.splice(0).join('') });
          }
          input.push({
            type: 'function_call',
            call_id: String(b.id),
            name: String(b.name),
            arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments || {}),
          });
        }
      }
      if (textParts.length > 0) {
        input.push({ role: 'assistant', content: textParts.join('') });
      }
    } else if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: String(msg.toolCallId || ''),
        output: extractPlainText(msg.content),
      });
    }
  }
  return { instructions: instructionsParts.join('\n\n'), input };
}

export function buildResponsesStreamRequest({
  baseUrl,
  apiKey,
  model,
  options = {},
  effort = '',
  attributionHeaders = getDshAttributionHeaders(),
  provider = null,
  sessionId = '',
}) {
  const normalized = normalizeBaseUrl(baseUrl, 'responses');
  if (!normalized || !parseSafeHttpUrl(normalized)) {
    throw createWireStreamError('Base URL is invalid or blocked.', { code: 'INVALID_REQUEST' });
  }
  const url = appendEndpointPath(normalized, '/responses');
  if (!parseSafeHttpUrl(url)) {
    throw createWireStreamError('Base URL is invalid or blocked.', { code: 'INVALID_REQUEST' });
  }
  const { instructions, input } = projectResponsesInput(options);
  const body = {
    model,
    input,
    stream: true,
  };
  if (instructions) body.instructions = instructions;
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {} },
    }));
  }
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature;
  }
  if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
    body.max_output_tokens = Math.round(options.maxTokens);
  }
  const originalMaxTokens = body.max_tokens;
  let appliedThinkingParams = false;
  if (effort) {
    ({ appliedThinkingParams } = applyThinkingParams(body, { wireApi: 'responses', normalizedBaseUrl: normalized, model, effort }));
  }
  const raisedMaxTokens = Boolean(
    appliedThinkingParams &&
      typeof body.max_tokens === 'number' &&
      (originalMaxTokens === undefined || body.max_tokens > originalMaxTokens),
  );
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...attributionHeaders,
    ...buildOpencodeSessionHeaders({ url, provider, sessionId, options, existingHeaders: attributionHeaders }),
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  return { url, headers, body, appliedThinkingParams, originalMaxTokens, raisedMaxTokens };
}

const MAX_ANTHROPIC_THINKING_LRU = 256;
const anthropicThinkingByToolCallId = new Map();

function rememberAnthropicThinking(toolCallIds, thinkingBlocks) {
  if (!Array.isArray(toolCallIds) || !Array.isArray(thinkingBlocks) || thinkingBlocks.length === 0) return;
  for (const id of toolCallIds) {
    if (!id) continue;
    anthropicThinkingByToolCallId.delete(id);
    anthropicThinkingByToolCallId.set(id, thinkingBlocks);
  }
  while (anthropicThinkingByToolCallId.size > MAX_ANTHROPIC_THINKING_LRU) {
    const oldest = anthropicThinkingByToolCallId.keys().next().value;
    anthropicThinkingByToolCallId.delete(oldest);
  }
}

function projectAnthropicMessages(options) {
  const systemParts = [];
  if (typeof options.system === 'string' && options.system.trim()) {
    systemParts.push(options.system.trim());
  }
  const rawMessages = Array.isArray(options.messages) ? options.messages : [];
  let lastUserIdx = -1;
  for (let i = rawMessages.length - 1; i >= 0; i -= 1) {
    if (rawMessages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  let missingSignatureOnTurnToolUse = false;
  const messages = [];
  const pushMessage = (role, blocks) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  };
  for (let i = 0; i < rawMessages.length; i += 1) {
    const msg = rawMessages[i];
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = extractPlainText(msg.content);
      if (text) systemParts.push(text);
    } else if (msg.role === 'user') {
      const text = extractPlainText(msg.content);
      if (text) pushMessage('user', [{ type: 'text', text }]);
    } else if (msg.role === 'assistant') {
      const blocks = [];
      const toolIds = [];
      let cachedThinking = null;
      for (const b of extractBlocks(msg.content)) {
        if (b.type === 'text' && typeof b.text === 'string' && b.text) {
          blocks.push({ type: 'text', text: b.text });
        } else if (b.type === 'tool-call' && b.id && b.name) {
          const id = String(b.id);
          toolIds.push(id);
          if (!cachedThinking && anthropicThinkingByToolCallId.has(id)) {
            cachedThinking = anthropicThinkingByToolCallId.get(id);
          }
          blocks.push({
            type: 'tool_use',
            id,
            name: String(b.name),
            input: safeParseJsonObject(b.arguments),
          });
        }
      }
      if (toolIds.length > 0 && i > lastUserIdx) {
        if (cachedThinking && cachedThinking.length > 0) {
          blocks.unshift(...cachedThinking);
        } else {
          missingSignatureOnTurnToolUse = true;
        }
      }
      pushMessage('assistant', blocks);
    } else if (msg.role === 'tool') {
      pushMessage('user', [
        {
          type: 'tool_result',
          tool_use_id: String(msg.toolCallId || ''),
          content: extractPlainText(msg.content),
          ...(msg.isError ? { is_error: true } : {}),
        },
      ]);
    }
  }
  return { system: systemParts.join('\n\n'), messages, missingSignatureOnTurnToolUse };
}

export function buildAnthropicStreamRequest({
  baseUrl,
  apiKey,
  model,
  options = {},
  effort = '',
  attributionHeaders = getDshAttributionHeaders(),
  provider = null,
  sessionId = '',
}) {
  const rawNormalized = normalizeBaseUrl(baseUrl, 'anthropic');
  if (!rawNormalized || !parseSafeHttpUrl(rawNormalized)) {
    throw createWireStreamError('Base URL is invalid or blocked.', { code: 'INVALID_REQUEST' });
  }
  const cleanRoot = stripTrailingV1(rawNormalized);
  const url = appendEndpointPath(cleanRoot, '/v1/messages');
  if (!parseSafeHttpUrl(url)) {
    throw createWireStreamError('Base URL is invalid or blocked.', { code: 'INVALID_REQUEST' });
  }
  const { system, messages, missingSignatureOnTurnToolUse } = projectAnthropicMessages(options);
  const body = {
    model,
    messages,
    max_tokens:
      typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0
        ? Math.round(options.maxTokens)
        : DEFAULT_ANTHROPIC_MAX_TOKENS,
    stream: true,
  };
  if (system) body.system = system;
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((t) => ({
      name: t.name,
      description: t.description || '',
      input_schema: t.parameters || { type: 'object', properties: {} },
    }));
  }
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature;
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop_sequences = options.stop;
  const originalMaxTokens = body.max_tokens;
  let appliedThinkingParams = false;
  if (effort && !(missingSignatureOnTurnToolUse && String(effort).trim().toLowerCase() !== 'none')) {
    ({ appliedThinkingParams } = applyThinkingParams(body, { wireApi: 'anthropic', normalizedBaseUrl: cleanRoot, model, effort }));
  }
  if (body.thinking && body.thinking.type !== 'disabled' && body.temperature !== undefined && body.temperature !== 1) {
    delete body.temperature;
  }
  const raisedMaxTokens = Boolean(
    appliedThinkingParams &&
      typeof body.max_tokens === 'number' &&
      (originalMaxTokens === undefined || body.max_tokens > originalMaxTokens),
  );
  let anthropicHost = '';
  try {
    anthropicHost = new URL(cleanRoot).hostname.toLowerCase();
  } catch {
    anthropicHost = '';
  }
  const authHeaders = !apiKey
    ? {}
    : anthropicHost === 'api.anthropic.com'
      ? { 'x-api-key': apiKey }
      : { 'x-api-key': apiKey, authorization: `Bearer ${apiKey}` };
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'anthropic-version': DEFAULT_ANTHROPIC_VERSION,
    ...attributionHeaders,
    ...buildOpencodeSessionHeaders({ url, provider, sessionId, options, existingHeaders: attributionHeaders }),
    ...authHeaders,
  };
  return { url, headers, body, appliedThinkingParams, originalMaxTokens, raisedMaxTokens };
}

const MAX_GEMINI_THOUGHT_SIG_LRU = 256;
const geminiThoughtSignatureByToolCallId = new Map();

function rememberGeminiThoughtSignature(id, sig) {
  if (!id || !sig) return;
  geminiThoughtSignatureByToolCallId.delete(id);
  geminiThoughtSignatureByToolCallId.set(id, sig);
  while (geminiThoughtSignatureByToolCallId.size > MAX_GEMINI_THOUGHT_SIG_LRU) {
    const oldest = geminiThoughtSignatureByToolCallId.keys().next().value;
    geminiThoughtSignatureByToolCallId.delete(oldest);
  }
}

function getGeminiThoughtSignature(id) {
  if (!id) return '';
  const sig = geminiThoughtSignatureByToolCallId.get(id) || '';
  if (sig) {
    geminiThoughtSignatureByToolCallId.delete(id);
    geminiThoughtSignatureByToolCallId.set(id, sig);
  }
  return sig;
}

function projectGeminiContents(options) {
  const systemParts = [];
  if (typeof options.system === 'string' && options.system.trim()) {
    systemParts.push(options.system.trim());
  }
  const toolNameByCallId = new Map();
  const contents = [];
  const pushContent = (role, parts) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  };
  for (const msg of options.messages || []) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = extractPlainText(msg.content);
      if (text) systemParts.push(text);
    } else if (msg.role === 'user') {
      const text = extractPlainText(msg.content);
      if (text) pushContent('user', [{ text }]);
    } else if (msg.role === 'assistant') {
      const parts = [];
      for (const b of extractBlocks(msg.content)) {
        if (b.type === 'text' && typeof b.text === 'string' && b.text) {
          parts.push({ text: b.text });
        } else if (b.type === 'tool-call' && b.name) {
          const callId = b.id ? String(b.id) : '';
          if (callId) toolNameByCallId.set(callId, String(b.name));
          const thoughtSignature = callId ? getGeminiThoughtSignature(callId) : '';
          parts.push({
            functionCall: {
              name: String(b.name),
              args: safeParseJsonObject(b.arguments),
            },
            ...(thoughtSignature ? { thoughtSignature } : {}),
          });
        }
      }
      pushContent('model', parts);
    } else if (msg.role === 'tool') {
      const fnName = toolNameByCallId.get(String(msg.toolCallId || '')) || 'tool_result';
      pushContent('user', [
        {
          functionResponse: {
            name: fnName,
            response: { result: extractPlainText(msg.content), isError: Boolean(msg.isError) },
          },
        },
      ]);
    }
  }
  return { systemText: systemParts.join('\n\n'), contents };
}

export function buildGeminiStreamRequest({
  baseUrl,
  apiKey,
  model,
  options = {},
  effort = '',
  attributionHeaders = getDshAttributionHeaders(),
  provider = null,
  sessionId = '',
}) {
  const rawNormalized = normalizeBaseUrl(baseUrl, 'gemini');
  if (!rawNormalized || !parseSafeHttpUrl(rawNormalized)) {
    throw createWireStreamError('Base URL is invalid or blocked.', { code: 'INVALID_REQUEST' });
  }
  const normalized = resolveGeminiFallbackBaseUrl(rawNormalized);
  const cleanModel = String(model || '').replace(/^models\//iu, '');
  let hasVersionPrefix = false;
  try {
    hasVersionPrefix = /\/v\d+(?:alpha|beta)?$/iu.test(new URL(normalized).pathname.replace(/\/+$/u, ''));
  } catch {
    throw createWireStreamError('Base URL is invalid or blocked.', { code: 'INVALID_REQUEST' });
  }
  const geminiSuffix = hasVersionPrefix
    ? `/models/${encodeURIComponent(cleanModel)}:streamGenerateContent`
    : `/v1beta/models/${encodeURIComponent(cleanModel)}:streamGenerateContent`;
  const baseEndpoint = appendEndpointPath(normalized, geminiSuffix);
  if (!parseSafeHttpUrl(baseEndpoint)) {
    throw createWireStreamError('Base URL is invalid or blocked.', { code: 'INVALID_REQUEST' });
  }
  const parsedUrl = new URL(baseEndpoint);
  parsedUrl.searchParams.set('alt', 'sse');
  const { systemText, contents } = projectGeminiContents(options);
  const body = { contents };
  if (systemText) {
    body.systemInstruction = { parts: [{ text: systemText }] };
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: options.tools.map((t) => ({
          name: t.name,
          description: t.description || '',
          parameters: t.parameters || { type: 'object', properties: {} },
        })),
      },
    ];
  }
  const genCfg = {};
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    genCfg.temperature = options.temperature;
  }
  if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
    genCfg.maxOutputTokens = Math.round(options.maxTokens);
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) genCfg.stopSequences = options.stop;
  if (Object.keys(genCfg).length > 0) body.generationConfig = genCfg;
  const originalMaxTokens = body.max_tokens;
  let appliedThinkingParams = false;
  if (effort) {
    ({ appliedThinkingParams } = applyThinkingParams(body, { wireApi: 'gemini', normalizedBaseUrl: normalized, model: cleanModel, effort }));
  }
  const raisedMaxTokens = Boolean(
    appliedThinkingParams &&
      typeof body.max_tokens === 'number' &&
      (originalMaxTokens === undefined || body.max_tokens > originalMaxTokens),
  );
  const url = parsedUrl.toString();
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...attributionHeaders,
    ...buildOpencodeSessionHeaders({ url, provider, sessionId, options, existingHeaders: attributionHeaders }),
    ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
  };
  return { url, headers, body, appliedThinkingParams, originalMaxTokens, raisedMaxTokens };
}

// ---- Wire-to-StreamChunk Translators ----

async function* translateChatSse(sseStream, { secrets = [], maxTokens } = {}) {
  let nextIdx = 0;
  let textIdx = -1;
  let textBuf = '';
  let reasoningIdx = -1;
  let reasoningBuf = '';
  const toolSlots = new Map(); // wire index -> { idx, id, name, args }
  let usage = null;
  let finishKind = 'stop';
  let sawAnyOutput = false;

  const closeText = function* () {
    if (textIdx >= 0) {
      yield { type: 'block-end', index: textIdx, block: { type: 'text', text: textBuf } };
      textIdx = -1;
      textBuf = '';
    }
  };
  const closeReasoning = function* () {
    if (reasoningIdx >= 0) {
      yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } };
      reasoningIdx = -1;
      reasoningBuf = '';
    }
  };

  for await (const raw of sseStream) {
    let chunk;
    try {
      chunk = JSON.parse(raw);
    } catch {
      continue;
    }
    if (chunk?.error) {
      const msg = chunk.error?.message || (typeof chunk.error === 'string' ? chunk.error : 'Upstream stream error');
      throw createWireStreamError(msg, { code: 'PROVIDER_ERROR', afterOutput: sawAnyOutput, secrets });
    }
    if (chunk?.usage && typeof chunk.usage === 'object') {
      const u = chunk.usage;
      const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0) || 0;
      const promptTotal = Number(u.prompt_tokens ?? 0) || 0;
      const completionTotal = Number(u.completion_tokens ?? 0) || 0;
      const reasoning = Number(u.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
      usage = {
        inputTokens: Math.max(0, promptTotal - cached),
        outputTokens: completionTotal,
        ...(Number.isFinite(Number(u.total_tokens)) ? { totalTokens: Number(u.total_tokens) } : {}),
        ...(cached > 0 ? { cacheReadTokens: cached } : {}),
        ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
      };
    }
    const choice = chunk?.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta || {};

    const reasoningDelta =
      typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string'
          ? delta.reasoning
          : '';
    if (reasoningDelta) {
      sawAnyOutput = true;
      yield* closeText();
      if (reasoningIdx < 0) {
        reasoningIdx = nextIdx++;
        yield { type: 'block-start', index: reasoningIdx, blockType: 'reasoning' };
      }
      reasoningBuf += reasoningDelta;
      yield { type: 'reasoning-delta', index: reasoningIdx, text: reasoningDelta };
    }

    if (typeof delta.content === 'string' && delta.content) {
      sawAnyOutput = true;
      yield* closeReasoning();
      if (textIdx < 0) {
        textIdx = nextIdx++;
        yield { type: 'block-start', index: textIdx, blockType: 'text' };
      }
      textBuf += delta.content;
      yield { type: 'text-delta', index: textIdx, text: delta.content };
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        sawAnyOutput = true;
        yield* closeReasoning();
        yield* closeText();
        let wireIdx;
        if (Number.isInteger(tc.index)) {
          wireIdx = tc.index;
        } else if (tc.id) {
          const existingEntry = [...toolSlots.entries()].find(([, s]) => s.id === String(tc.id));
          wireIdx = existingEntry ? existingEntry[0] : toolSlots.size;
        } else {
          wireIdx = Math.max(0, toolSlots.size - 1);
        }
        let slot = toolSlots.get(wireIdx);
        let prevName = '';
        if (!slot) {
          slot = {
            idx: nextIdx++,
            id: String(tc.id || `call_${wireIdx}_${Date.now().toString(36)}`),
            name: String(tc.function?.name || ''),
            args: '',
          };
          toolSlots.set(wireIdx, slot);
          yield { type: 'block-start', index: slot.idx, blockType: 'tool-call' };
        } else {
          prevName = slot.name;
          if (tc.id) slot.id = String(tc.id);
          const incomingName = typeof tc.function?.name === 'string' ? tc.function.name : '';
          if (incomingName) {
            if (!slot.name) {
              slot.name = incomingName;
            } else if (incomingName !== slot.name) {
              slot.name = incomingName.startsWith(slot.name) ? incomingName : slot.name + incomingName;
            }
          }
        }
        const argDelta = typeof tc.function?.arguments === 'string' ? tc.function.arguments : '';
        if (argDelta) slot.args += argDelta;
        yield {
          type: 'tool-call-delta',
          index: slot.idx,
          id: slot.id,
          ...(slot.name && slot.name !== prevName ? { name: slot.name } : {}),
          argumentsDelta: argDelta,
        };
      }
    }

    if (choice.finish_reason === 'tool_calls') finishKind = 'tool-calls';
    else if (choice.finish_reason === 'length') finishKind = 'max-tokens';
    else if (choice.finish_reason === 'stop') finishKind = toolSlots.size > 0 ? 'tool-calls' : 'stop';
  }

  yield* closeReasoning();
  yield* closeText();
  for (const slot of toolSlots.values()) {
    yield {
      type: 'block-end',
      index: slot.idx,
      block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.args || '{}' },
    };
  }
  if (usage) yield { type: 'usage', usage };
  const reason =
    finishKind === 'max-tokens' && Number.isFinite(maxTokens)
      ? { kind: 'max-tokens', maxTokens }
      : { kind: finishKind };
  yield { type: 'finish', reason };
}

async function* translateResponsesSse(sseStream, { secrets = [], maxTokens } = {}) {
  let nextIdx = 0;
  let textIdx = -1;
  let textBuf = '';
  let reasoningIdx = -1;
  let reasoningBuf = '';
  const callsByItemId = new Map();
  let usage = null;
  let finishKind = 'stop';
  let sawAnyOutput = false;

  const closeText = function* () {
    if (textIdx >= 0) {
      yield { type: 'block-end', index: textIdx, block: { type: 'text', text: textBuf } };
      textIdx = -1;
      textBuf = '';
    }
  };
  const closeReasoning = function* () {
    if (reasoningIdx >= 0) {
      yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } };
      reasoningIdx = -1;
      reasoningBuf = '';
    }
  };

  for await (const raw of sseStream) {
    let ev;
    try {
      ev = JSON.parse(raw);
    } catch {
      continue;
    }
    const type = String(ev?.type || '');
    if (type === 'error' || type === 'response.failed') {
      const msg = ev?.error?.message || ev?.response?.error?.message || 'Upstream Responses stream error';
      throw createWireStreamError(msg, { code: 'PROVIDER_ERROR', afterOutput: sawAnyOutput, secrets });
    }
    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      if (!delta) continue;
      sawAnyOutput = true;
      yield* closeText();
      if (reasoningIdx < 0) {
        reasoningIdx = nextIdx++;
        yield { type: 'block-start', index: reasoningIdx, blockType: 'reasoning' };
      }
      reasoningBuf += delta;
      yield { type: 'reasoning-delta', index: reasoningIdx, text: delta };
    } else if (type === 'response.output_text.delta') {
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      if (!delta) continue;
      sawAnyOutput = true;
      yield* closeReasoning();
      if (textIdx < 0) {
        textIdx = nextIdx++;
        yield { type: 'block-start', index: textIdx, blockType: 'text' };
      }
      textBuf += delta;
      yield { type: 'text-delta', index: textIdx, text: delta };
    } else if (type === 'response.output_item.added' && ev.item?.type === 'function_call') {
      sawAnyOutput = true;
      yield* closeReasoning();
      yield* closeText();
      const itemId = String(ev.item.id || ev.item.call_id || `fc_${nextIdx}`);
      const slot = {
        idx: nextIdx++,
        id: String(ev.item.call_id || itemId),
        name: String(ev.item.name || ''),
        args: '',
      };
      callsByItemId.set(itemId, slot);
      yield { type: 'block-start', index: slot.idx, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: slot.idx, id: slot.id, name: slot.name, argumentsDelta: '' };
    } else if (type === 'response.function_call_arguments.delta') {
      const itemId = String(ev.item_id || '');
      const slot = callsByItemId.get(itemId);
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      if (slot && delta) {
        sawAnyOutput = true;
        slot.args += delta;
        yield { type: 'tool-call-delta', index: slot.idx, id: slot.id, argumentsDelta: delta };
      }
    } else if (type === 'response.function_call_arguments.done') {
      const itemId = String(ev.item_id || '');
      const slot = callsByItemId.get(itemId);
      if (slot && !slot.args && typeof ev.arguments === 'string' && ev.arguments.length > 0) {
        sawAnyOutput = true;
        slot.args = ev.arguments;
        yield { type: 'tool-call-delta', index: slot.idx, id: slot.id, argumentsDelta: ev.arguments };
      }
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      const resp = ev.response || {};
      const u = resp.usage;
      if (u && typeof u === 'object') {
        const cached = Number(u.input_tokens_details?.cached_tokens ?? 0) || 0;
        const reasoning = Number(u.output_tokens_details?.reasoning_tokens ?? 0) || 0;
        usage = {
          inputTokens: Math.max(0, (Number(u.input_tokens ?? 0) || 0) - cached),
          outputTokens: Number(u.output_tokens ?? 0) || 0,
          ...(Number.isFinite(Number(u.total_tokens)) ? { totalTokens: Number(u.total_tokens) } : {}),
          ...(cached > 0 ? { cacheReadTokens: cached } : {}),
          ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
        };
      }
      if (type === 'response.incomplete' || resp.incomplete_details?.reason === 'max_output_tokens') {
        finishKind = 'max-tokens';
      } else if (callsByItemId.size > 0) {
        finishKind = 'tool-calls';
      }
    }
  }

  yield* closeReasoning();
  yield* closeText();
  for (const slot of callsByItemId.values()) {
    yield {
      type: 'block-end',
      index: slot.idx,
      block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.args || '{}' },
    };
  }
  if (usage) yield { type: 'usage', usage };
  const reason =
    finishKind === 'max-tokens' && Number.isFinite(maxTokens)
      ? { kind: 'max-tokens', maxTokens }
      : { kind: finishKind };
  yield { type: 'finish', reason };
}

async function* translateAnthropicSse(sseStream, { secrets = [], maxTokens } = {}) {
  const blocks = new Map(); // anthropic index -> { idx, type, id, name, text, args }
  const seenToolCallIds = [];
  const capturedThinkingBlocks = [];
  let nextIdx = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let hasUsage = false;
  let finishKind = 'stop';
  let sawAnyOutput = false;

  for await (const raw of sseStream) {
    let ev;
    try {
      ev = JSON.parse(raw);
    } catch {
      continue;
    }
    const type = String(ev?.type || '');
    if (type === 'error') {
      const msg = ev?.error?.message || 'Upstream Anthropic stream error';
      throw createWireStreamError(msg, { code: 'PROVIDER_ERROR', afterOutput: sawAnyOutput, secrets });
    }
    if (type === 'message_start') {
      const u = ev.message?.usage;
      if (u && typeof u === 'object') {
        hasUsage = true;
        inputTokens = Number(u.input_tokens ?? 0) || 0;
        outputTokens = Number(u.output_tokens ?? 0) || 0;
        cacheReadTokens = Number(u.cache_read_input_tokens ?? 0) || 0;
        cacheWriteTokens = Number(u.cache_creation_input_tokens ?? 0) || 0;
      }
    } else if (type === 'content_block_start') {
      const cb = ev.content_block || {};
      const aIdx = Number.isInteger(ev.index) ? ev.index : blocks.size;
      if (cb.type === 'redacted_thinking') {
        // Never emit redacted_thinking as visible assistant text; preserve opaque payload for tool-use replay.
        blocks.set(aIdx, { idx: -1, type: 'redacted_thinking', data: String(cb.data || '') });
      } else {
        const idx = nextIdx++;
        sawAnyOutput = true;
        if (cb.type === 'thinking') {
          blocks.set(aIdx, { idx, type: 'reasoning', text: '', signature: String(cb.signature || '') });
          yield { type: 'block-start', index: idx, blockType: 'reasoning' };
        } else if (cb.type === 'tool_use') {
          const id = String(cb.id || `toolu_${idx}`);
          const name = String(cb.name || '');
          blocks.set(aIdx, { idx, type: 'tool-call', id, name, args: '' });
          yield { type: 'block-start', index: idx, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: idx, id, name, argumentsDelta: '' };
        } else {
          blocks.set(aIdx, { idx, type: 'text', text: '' });
          yield { type: 'block-start', index: idx, blockType: 'text' };
        }
      }
    } else if (type === 'content_block_delta') {
      const aIdx = Number.isInteger(ev.index) ? ev.index : 0;
      const slot = blocks.get(aIdx);
      const d = ev.delta || {};
      if (!slot) continue;
      if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
        slot.text += d.text;
        yield { type: 'text-delta', index: slot.idx, text: d.text };
      } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
        slot.text += d.thinking;
        yield { type: 'reasoning-delta', index: slot.idx, text: d.thinking };
      } else if (d.type === 'signature_delta' && typeof d.signature === 'string' && d.signature && slot.type === 'reasoning') {
        slot.signature = (slot.signature || '') + d.signature;
      } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string' && d.partial_json) {
        slot.args += d.partial_json;
        yield { type: 'tool-call-delta', index: slot.idx, id: slot.id, argumentsDelta: d.partial_json };
      }
    } else if (type === 'content_block_stop') {
      const aIdx = Number.isInteger(ev.index) ? ev.index : 0;
      const slot = blocks.get(aIdx);
      if (!slot) continue;
      blocks.delete(aIdx);
      if (slot.type === 'tool-call') {
        seenToolCallIds.push(slot.id);
        yield {
          type: 'block-end',
          index: slot.idx,
          block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.args || '{}' },
        };
      } else if (slot.type === 'reasoning') {
        if (slot.signature) {
          capturedThinkingBlocks.push({ type: 'thinking', thinking: slot.text, signature: slot.signature });
        }
        yield { type: 'block-end', index: slot.idx, block: { type: 'reasoning', text: slot.text } };
      } else if (slot.type === 'redacted_thinking') {
        if (slot.data) {
          capturedThinkingBlocks.push({ type: 'redacted_thinking', data: slot.data });
        }
      } else {
        yield { type: 'block-end', index: slot.idx, block: { type: 'text', text: slot.text } };
      }
    } else if (type === 'message_delta') {
      const u = ev.usage;
      if (u && typeof u === 'object') {
        hasUsage = true;
        if (typeof u.output_tokens === 'number') outputTokens = u.output_tokens;
      }
      const stopReason = ev.delta?.stop_reason;
      if (stopReason === 'tool_use') finishKind = 'tool-calls';
      else if (stopReason === 'max_tokens') finishKind = 'max-tokens';
      else if (stopReason === 'end_turn') finishKind = 'stop';
    }
  }

  rememberAnthropicThinking(seenToolCallIds, capturedThinkingBlocks);
  for (const slot of blocks.values()) {
    if (slot.type === 'tool-call') {
      yield {
        type: 'block-end',
        index: slot.idx,
        block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.args || '{}' },
      };
    } else if (slot.type === 'reasoning') {
      yield { type: 'block-end', index: slot.idx, block: { type: 'reasoning', text: slot.text } };
    } else if (slot.type === 'redacted_thinking') {
      // Do not emit opaque redacted_thinking payload as assistant text.
    } else {
      yield { type: 'block-end', index: slot.idx, block: { type: 'text', text: slot.text } };
    }
  }
  if (hasUsage) {
    yield {
      type: 'usage',
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      },
    };
  }
  const reason =
    finishKind === 'max-tokens' && Number.isFinite(maxTokens)
      ? { kind: 'max-tokens', maxTokens }
      : { kind: finishKind };
  yield { type: 'finish', reason };
}

async function* translateGeminiSse(sseStream, { secrets = [], maxTokens } = {}) {
  let nextIdx = 0;
  let textIdx = -1;
  let textBuf = '';
  let reasoningIdx = -1;
  let reasoningBuf = '';
  let usage = null;
  let finishKind = 'stop';
  let sawToolCall = false;
  let sawAnyOutput = false;

  const closeText = function* () {
    if (textIdx >= 0) {
      yield { type: 'block-end', index: textIdx, block: { type: 'text', text: textBuf } };
      textIdx = -1;
      textBuf = '';
    }
  };
  const closeReasoning = function* () {
    if (reasoningIdx >= 0) {
      yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } };
      reasoningIdx = -1;
      reasoningBuf = '';
    }
  };

  for await (const raw of sseStream) {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      continue;
    }
    if (payload?.error) {
      const msg = payload.error?.message || 'Upstream Gemini stream error';
      throw createWireStreamError(msg, { code: 'PROVIDER_ERROR', afterOutput: sawAnyOutput, secrets });
    }
    if (payload?.usageMetadata && typeof payload.usageMetadata === 'object') {
      const um = payload.usageMetadata;
      const cached = Number(um.cachedContentTokenCount ?? 0) || 0;
      const reasoning = Number(um.thoughtsTokenCount ?? 0) || 0;
      usage = {
        inputTokens: Math.max(0, (Number(um.promptTokenCount ?? 0) || 0) - cached),
        outputTokens: Number(um.candidatesTokenCount ?? 0) || 0,
        ...(Number.isFinite(Number(um.totalTokenCount)) ? { totalTokens: Number(um.totalTokenCount) } : {}),
        ...(cached > 0 ? { cacheReadTokens: cached } : {}),
        ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
      };
    }
    const candidate = payload?.candidates?.[0];
    if (!candidate) continue;
    const parts = candidate.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.thought === true && typeof part.text === 'string' && part.text) {
          sawAnyOutput = true;
          yield* closeText();
          if (reasoningIdx < 0) {
            reasoningIdx = nextIdx++;
            yield { type: 'block-start', index: reasoningIdx, blockType: 'reasoning' };
          }
          reasoningBuf += part.text;
          yield { type: 'reasoning-delta', index: reasoningIdx, text: part.text };
        } else if (typeof part.text === 'string' && part.text) {
          sawAnyOutput = true;
          yield* closeReasoning();
          if (textIdx < 0) {
            textIdx = nextIdx++;
            yield { type: 'block-start', index: textIdx, blockType: 'text' };
          }
          textBuf += part.text;
          yield { type: 'text-delta', index: textIdx, text: part.text };
        } else if (part.functionCall && typeof part.functionCall.name === 'string') {
          sawAnyOutput = true;
          sawToolCall = true;
          yield* closeReasoning();
          yield* closeText();
          const idx = nextIdx++;
          const id = String(part.functionCall.id || `gcall_${idx}_${Date.now().toString(36)}`);
          const sig =
            typeof part.thoughtSignature === 'string'
              ? part.thoughtSignature
              : typeof part.thought_signature === 'string'
                ? part.thought_signature
                : '';
          if (sig) rememberGeminiThoughtSignature(id, sig);
          const name = String(part.functionCall.name);
          const args = JSON.stringify(part.functionCall.args || {});
          yield { type: 'block-start', index: idx, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: idx, id, name, argumentsDelta: args };
          yield { type: 'block-end', index: idx, block: { type: 'tool-call', id, name, arguments: args } };
        }
      }
    }
    if (candidate.finishReason === 'MAX_TOKENS') finishKind = 'max-tokens';
    else if (sawToolCall) finishKind = 'tool-calls';
  }

  yield* closeReasoning();
  yield* closeText();
  if (usage) yield { type: 'usage', usage };
  const reason =
    finishKind === 'max-tokens' && Number.isFinite(maxTokens)
      ? { kind: 'max-tokens', maxTokens }
      : { kind: finishKind };
  yield { type: 'finish', reason };
}

async function readBoundedText(response, maxBytes = MAX_ERROR_BODY_BYTES, signal = undefined) {
  try {
    if (!response?.body || typeof response.body.getReader !== 'function') {
      const raw = await response.text();
      return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const chunks = [];
    let total = 0;
    const onAbort = () => {
      reader.cancel().catch(() => {});
    };
    if (signal) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        return '';
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      while (total < maxBytes) {
        if (signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done || !value) break;
        const remaining = maxBytes - total;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(decoder.decode(slice, { stream: true }));
        total += slice.byteLength;
        if (value.byteLength >= remaining) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
      chunks.push(decoder.decode());
      return chunks.join('');
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      try {
        reader.releaseLock();
      } catch {
        // ignore release failures
      }
    }
  } catch {
    return '';
  }
}

/**
 * Stream a single HTTP provider attempt and yield canonical DSH `StreamChunk` objects.
 * Throws `WireStreamError` on non-2xx HTTP status or transport failure.
 */
export async function* streamWireProvider({
  provider,
  baseUrl,
  apiKey,
  model,
  options = {},
  effort = '',
  sessionId = '',
  signal,
  fetchImpl = fetch,
  attributionHeaders = getDshAttributionHeaders(),
  onResponseMeta = null,
  secrets = [],
  idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
  maxWallTimeoutMs = MAX_STREAM_WALL_TIMEOUT_MS,
}) {
  const effectiveSecrets = apiKey ? [...(Array.isArray(secrets) ? secrets : []), apiKey] : (Array.isArray(secrets) ? secrets : []);
  const wireApi = String(provider?.wireApi || 'chat').trim().toLowerCase();
  const builderArgs = { baseUrl, apiKey, model, options, effort, attributionHeaders, provider, sessionId };
  let req;
  if (wireApi === 'responses') req = buildResponsesStreamRequest(builderArgs);
  else if (wireApi === 'anthropic') req = buildAnthropicStreamRequest(builderArgs);
  else if (wireApi === 'gemini') req = buildGeminiStreamRequest(builderArgs);
  else req = buildChatStreamRequest(builderArgs);

  const timeoutController = new AbortController();
  let idleTimer = null;
  let wallTimer = null;
  const clearTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = null;
    }
  };
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => timeoutController.abort(new Error('Stream idle timeout')), idleTimeoutMs);
      idleTimer.unref?.();
    }
  };
  if (maxWallTimeoutMs > 0) {
    wallTimer = setTimeout(() => timeoutController.abort(new Error('Stream max duration exceeded')), maxWallTimeoutMs);
    wallTimer.unref?.();
  }
  const combinedSignal =
    signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeoutController.signal])
      : signal || timeoutController.signal;

  const postRequest = async (bodyPayload) => {
    resetIdle();
    try {
      return await fetchImpl(req.url, {
        method: 'POST',
        headers: req.headers,
        body: JSON.stringify(bodyPayload),
        redirect: 'error',
        signal: combinedSignal,
      });
    } catch (err) {
      clearTimers();
      const isAborted = Boolean(signal?.aborted);
      throw createWireStreamError(err?.message || 'Network request failed', {
        code: isAborted ? 'ABORTED' : timeoutController.signal.aborted ? 'TIMEOUT' : 'NETWORK_ERROR',
        afterOutput: false,
        secrets: effectiveSecrets,
      });
    }
  };

  let res = await postRequest(req.body);
  let bodyText = '';

  const emitResponseMeta = (response) => {
    const cb =
      typeof onResponseMeta === 'function'
        ? onResponseMeta
        : typeof options?.onResponseMeta === 'function'
          ? options.onResponseMeta
          : null;
    if (!cb || !response) return;
    try {
      const rawReqId =
        response.headers?.get?.('x-request-id') ||
        response.headers?.get?.('openai-request-id') ||
        response.headers?.get?.('anthropic-request-id') ||
        response.headers?.get?.('request-id') ||
        '';
      cb({
        httpStatus: Number(response.status) || 0,
        requestId: sanitizeRequestId(rawReqId),
        wireApi,
      });
    } catch {
      // telemetry callback must never interrupt streaming
    }
  };
  emitResponseMeta(res);

  if (!res.ok) {
    try {
      bodyText = await readBoundedText(res, MAX_ERROR_BODY_BYTES, combinedSignal);
    } catch (readErr) {
      clearTimers();
      throw readErr;
    }
    if (
      req.appliedThinkingParams &&
      isThinkingParamRejection(res.status, bodyText, { raisedMaxTokens: req.raisedMaxTokens })
    ) {
      const strippedBody = stripThinkingParams(req.body, { originalMaxTokens: req.originalMaxTokens });
      res = await postRequest(strippedBody);
      emitResponseMeta(res);
      if (!res.ok) {
        try {
          bodyText = await readBoundedText(res, MAX_ERROR_BODY_BYTES, combinedSignal);
        } finally {
          clearTimers();
        }
      }
    } else {
      clearTimers();
    }
  }

  if (!res.ok) {
    clearTimers();
    const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
    const msg = extractUpstreamErrorMessage(bodyText, res.status);
    const code =
      res.status === 401 || res.status === 403
        ? 'AUTH'
        : res.status === 429
          ? 'RATE_LIMIT'
          : res.status >= 500
            ? 'PROVIDER_ERROR'
            : 'INVALID_REQUEST';
    throw createWireStreamError(msg, {
      status: res.status,
      code,
      providerRetryAfterMs: retryAfterMs,
      afterOutput: false,
      secrets: effectiveSecrets,
    });
  }

  const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    let errBody = '';
    try {
      errBody = await readBoundedText(res, MAX_ERROR_BODY_BYTES, combinedSignal);
    } finally {
      clearTimers();
    }
    const msg = extractUpstreamErrorMessage(errBody, res.status || 200);
    throw createWireStreamError(msg || 'Upstream returned JSON instead of an SSE stream.', {
      status: res.status || 200,
      code: 'UPSTREAM_JSON_ERROR',
      afterOutput: false,
      secrets: effectiveSecrets,
    });
  }

  let sawSseEvent = false;
  const sse = (async function* () {
    for await (const line of parseSseLines(res.body, combinedSignal, { onActivity: resetIdle })) {
      sawSseEvent = true;
      resetIdle();
      yield line;
    }
  })();

  const translatorOpts = { secrets: effectiveSecrets, maxTokens: options.maxTokens };
  let yieldedAny = false;
  try {
    let gen;
    if (wireApi === 'responses') gen = translateResponsesSse(sse, translatorOpts);
    else if (wireApi === 'anthropic') gen = translateAnthropicSse(sse, translatorOpts);
    else if (wireApi === 'gemini') gen = translateGeminiSse(sse, translatorOpts);
    else gen = translateChatSse(sse, translatorOpts);

    for await (const chunk of gen) {
      if (combinedSignal.aborted) {
        throw createWireStreamError(
          signal?.aborted ? 'Stream aborted' : 'Stream idle timeout',
          {
            code: signal?.aborted ? 'ABORTED' : 'TIMEOUT',
            afterOutput: yieldedAny,
            secrets: effectiveSecrets,
          },
        );
      }
      resetIdle();
      if (chunk.type === 'block-start' || chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
        yieldedAny = true;
      }
      if (chunk.type === 'finish' && !sawSseEvent && !yieldedAny) {
        throw createWireStreamError('Upstream returned an empty stream.', {
          status: res.status || 200,
          code: 'EMPTY_STREAM',
          afterOutput: false,
          secrets: effectiveSecrets,
        });
      }
      yield chunk;
    }
    if (combinedSignal.aborted) {
      throw createWireStreamError(
        signal?.aborted ? 'Stream aborted' : 'Stream idle timeout',
        {
          code: signal?.aborted ? 'ABORTED' : 'TIMEOUT',
          afterOutput: yieldedAny,
          secrets: effectiveSecrets,
        },
      );
    }
  } catch (err) {
    if (err?.name === 'WireStreamError') throw err;
    throw createWireStreamError(err?.message || 'Stream interrupted', {
      code: signal?.aborted ? 'ABORTED' : timeoutController.signal.aborted ? 'TIMEOUT' : 'STREAM_ERROR',
      afterOutput: yieldedAny,
      secrets: effectiveSecrets,
    });
  } finally {
    clearTimers();
  }
}
