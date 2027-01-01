/**
 * Loopback-only OpenAI-compatible HTTP gateway (`127.0.0.1`) for non-AGY hosts
 * (OpenCode v2, Pi Coding Agent, OpenAI Codex, and Hermes Agent).
 *
 * Supports `GET /v1/models`, `POST /v1/chat/completions`, and `POST /v1/responses`
 * (OpenAI Responses API SSE & JSON translation across all 4 upstream wire protocols).
 *
 * Security & compliance invariants:
 *   - Binds strictly to `127.0.0.1` (never `0.0.0.0` or LAN interfaces).
 *   - Validates `Host` header against `127.0.0.1:<port>` / `localhost:<port>`.
 *   - Enforces random 32-byte Bearer token using `timingSafeEqual`.
 *   - Never writes upstream API keys to disk or logs.
 *   - Excludes `agy` and PackyCode strict-CLI restricted groups.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';

import { classifyFailure, FAILURE_KINDS } from '#core/failures.mjs';
import {
  getAlternatePackyEndpoint,
  getKeyEffectivePackyGroups,
  getPackyGroupCompliance,
  isUnifiedPackyProvider,
  resolvePackyGroupWireApi,
} from '#core/packycode.mjs';
import { safeShortMessage } from '#core/redactor.mjs';
import { sanitizeOpencodeSessionId } from '#core/runners/http-runner.mjs';
import {
  getEffectiveBaseUrl as defaultGetEffectiveBaseUrl,
  resolveSlotCooldownModelKey,
} from '#core/store.mjs';
import { normalizeTokenUsage } from '#core/token-stats.mjs';

import {
  buildDirectModelCatalog,
  normalizeWireEffort,
  resolveDirectCandidates,
} from './direct-catalog.mjs';
import { estimateWirePromptStats, isDirectModelActive } from './routing-extension.mjs';
import { getDefaultGatewayHeaders, streamWireProvider } from './wire-stream.mjs';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const GATEWAY_TOKEN_FILENAME = 'direct-gateway-token';

/**
 * Load or create a persistent local-only loopback gateway Bearer token inside `dataDir`.
 * Stores ONLY the local loopback token (`0o600`) — never any upstream API keys.
 */
export async function loadOrCreateGatewayToken(dataDir) {
  const dir = String(dataDir || '').trim();
  if (!dir) return randomBytes(32).toString('hex');
  const tokenPath = join(dir, GATEWAY_TOKEN_FILENAME);
  if (existsSync(tokenPath)) {
    try {
      const existing = (await readFile(tokenPath, 'utf8')).trim();
      if (existing.length >= 32 && /^[A-Za-z0-9._-]+$/u.test(existing)) {
        return existing;
      }
    } catch {
      // regenerate below
    }
  }
  const token = randomBytes(32).toString('hex');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${tokenPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tmpPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(tmpPath, tokenPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') throw err;
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    await rm(tmpPath, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    throw err;
  }
  return token;
}

function isAllowedHostHeader(hostHeader, port) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw || !port) return false;
  return raw === `127.0.0.1:${port}` || raw === `localhost:${port}` || raw === `[::1]:${port}`;
}

function bearerMatches(authHeader, expectedToken) {
  if (!expectedToken) return false;
  const m = /^Bearer\s+(.+)$/iu.exec(String(authHeader || '').trim());
  if (!m) return false;
  const providedBuf = Buffer.from(m[1].trim(), 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function extractIncomingSessionId(req, body = {}) {
  const hdrs = req?.headers && typeof req.headers === 'object' ? req.headers : {};
  const readHdr = (name) => {
    const v = hdrs[name];
    if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : '';
    return typeof v === 'string' ? v : '';
  };
  const meta = body?.metadata && typeof body.metadata === 'object' ? body.metadata : null;
  const conv = body?.conversation;
  const convId = typeof conv === 'string' ? conv : conv && typeof conv === 'object' ? conv.id : '';
  const candidates = [
    readHdr('x-opencode-session'),
    readHdr('x-session-id'),
    readHdr('session_id'),
    readHdr('x-conversation-id'),
    readHdr('x-claude-code-session-id'),
    readHdr('x-codex-session-id'),
    readHdr('x-bf-session-id'),
    readHdr('x-litellm-session-id'),
    body?.prompt_cache_key,
    body?.session_id,
    body?.sessionId,
    convId,
    meta?.session_id,
    meta?.sessionId,
    meta?.conversation_id,
    meta?.conversationId,
  ];
  for (const cand of candidates) {
    const clean = sanitizeOpencodeSessionId(cand);
    if (clean) return clean;
  }
  return '';
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const fail = (status, message) => {
      if (done) return;
      done = true;
      const err = new Error(message);
      err.status = status;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        fail(413, 'Request body exceeds size limit.');
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', (err) => fail(400, err?.message || 'Invalid request stream.'));
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        const err = new Error('Invalid JSON request body.');
        err.status = 400;
        reject(err);
      }
    });
  });
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p && typeof p === 'object')
    .map((p) => {
      if (p.type === 'text' && typeof p.text === 'string') return p.text;
      if (p.type === 'image_url') return '[image omitted]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function translateOpenAiBodyToWireOptions(body = {}) {
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const systemParts = [];
  const messages = [];

  for (const m of rawMessages) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || '').trim().toLowerCase();
    if (role === 'system' || role === 'developer') {
      const txt = extractTextContent(m.content);
      if (txt) systemParts.push(txt);
    } else if (role === 'user') {
      messages.push({ role: 'user', content: extractTextContent(m.content) });
    } else if (role === 'assistant') {
      const blocks = [];
      if (typeof m.reasoning_content === 'string' && m.reasoning_content) {
        blocks.push({ type: 'reasoning', text: m.reasoning_content });
      }
      const txt = extractTextContent(m.content);
      if (txt) blocks.push({ type: 'text', text: txt });
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const fn = tc.function && typeof tc.function === 'object' ? tc.function : {};
          if (!tc.id || !fn.name) continue;
          blocks.push({
            type: 'tool-call',
            id: String(tc.id),
            name: String(fn.name),
            arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}),
          });
        }
      }
      messages.push({ role: 'assistant', content: blocks });
    } else if (role === 'tool') {
      messages.push({
        role: 'tool',
        toolCallId: String(m.tool_call_id || m.toolCallId || ''),
        content: extractTextContent(m.content),
        isError: false,
      });
    }
  }

  const tools = [];
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) {
      if (!t || typeof t !== 'object') continue;
      const fn = t.type === 'function' && t.function && typeof t.function === 'object' ? t.function : t;
      if (!fn?.name) continue;
      tools.push({
        name: String(fn.name),
        description: String(fn.description || ''),
        parameters:
          fn.parameters && typeof fn.parameters === 'object'
            ? fn.parameters
            : { type: 'object', properties: {} },
      });
    }
  }

  const maxTokensRaw = body.max_completion_tokens ?? body.max_tokens;
  const maxTokens =
    typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw) && maxTokensRaw > 0
      ? Math.round(maxTokensRaw)
      : undefined;
  const temperature =
    typeof body.temperature === 'number' && Number.isFinite(body.temperature)
      ? body.temperature
      : undefined;
  const stop = Array.isArray(body.stop)
    ? body.stop.filter((s) => typeof s === 'string')
    : typeof body.stop === 'string'
      ? [body.stop]
      : undefined;

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(stop && stop.length > 0 ? { stop } : {}),
  };
}

function extractResponsesContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p && typeof p === 'object')
    .map((p) => {
      if ((p.type === 'input_text' || p.type === 'output_text' || p.type === 'text' || p.type === 'summary_text') && typeof p.text === 'string') {
        return p.text;
      }
      if (p.type === 'input_image' || p.type === 'image_url') return '[image omitted]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function appendAssistantBlock(messages, block) {
  const prev = messages[messages.length - 1];
  if (prev && prev.role === 'assistant' && Array.isArray(prev.content)) {
    prev.content.push(block);
  } else {
    messages.push({ role: 'assistant', content: [block] });
  }
}

export function translateResponsesBodyToWireOptions(body = {}) {
  const systemParts = [];
  const messages = [];

  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    systemParts.push(body.instructions.trim());
  }

  const input = body.input;
  if (typeof input === 'string') {
    if (input) messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const type = String(item.type || '').trim().toLowerCase();
      if (type === 'message' || (!type && item.role)) {
        const role = String(item.role || 'user').trim().toLowerCase();
        const txt = extractResponsesContentText(item.content);
        if (role === 'system' || role === 'developer') {
          if (txt) systemParts.push(txt);
        } else if (role === 'assistant') {
          if (txt) appendAssistantBlock(messages, { type: 'text', text: txt });
        } else {
          messages.push({ role: 'user', content: txt });
        }
      } else if (type === 'function_call') {
        const callId = String(item.call_id || item.id || '').trim();
        const name = String(item.name || '').trim();
        if (!callId || !name) continue;
        appendAssistantBlock(messages, {
          type: 'tool-call',
          id: callId,
          name,
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
        });
      } else if (type === 'function_call_output') {
        messages.push({
          role: 'tool',
          toolCallId: String(item.call_id || ''),
          content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
          isError: false,
        });
      } else if (type === 'reasoning') {
        const summaryText = extractResponsesContentText(item.summary || item.content);
        if (summaryText) {
          appendAssistantBlock(messages, { type: 'reasoning', text: summaryText });
        }
      }
    }
  }

  const tools = [];
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) {
      if (!t || typeof t !== 'object') continue;
      const fn = t.type === 'function' && t.function && typeof t.function === 'object' ? t.function : t;
      if (!fn?.name) continue;
      tools.push({
        name: String(fn.name),
        description: String(fn.description || ''),
        parameters:
          fn.parameters && typeof fn.parameters === 'object'
            ? fn.parameters
            : { type: 'object', properties: {} },
      });
    }
  }

  const maxTokensRaw = body.max_output_tokens ?? body.max_tokens;
  const maxTokens =
    typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw) && maxTokensRaw > 0
      ? Math.round(maxTokensRaw)
      : undefined;
  const temperature =
    typeof body.temperature === 'number' && Number.isFinite(body.temperature)
      ? body.temperature
      : undefined;

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
  };
}

function mapUsageToOpenAi(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0);
  const completionTokens = Number(usage.outputTokens) || 0;
  const totalTokens = Number.isFinite(Number(usage.totalTokens))
    ? Number(usage.totalTokens)
    : promptTokens + completionTokens;
  const out = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };
  if (Number(usage.cacheReadTokens) > 0) {
    out.prompt_tokens_details = { cached_tokens: Number(usage.cacheReadTokens) };
  }
  if (Number(usage.reasoningTokens) > 0) {
    out.completion_tokens_details = { reasoning_tokens: Number(usage.reasoningTokens) };
  }
  return out;
}

function mapUsageToResponses(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0);
  const outputTokens = Number(usage.outputTokens) || 0;
  const totalTokens = Number.isFinite(Number(usage.totalTokens))
    ? Number(usage.totalTokens)
    : inputTokens + outputTokens;
  const out = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
  };
  if (Number(usage.cacheReadTokens) > 0) {
    out.input_tokens_details = { cached_tokens: Number(usage.cacheReadTokens) };
  }
  if (Number(usage.reasoningTokens) > 0) {
    out.output_tokens_details = { reasoning_tokens: Number(usage.reasoningTokens) };
  }
  return out;
}

function mapFinishReason(reasonKind, sawToolCalls) {
  if (reasonKind === 'tool-calls' || sawToolCalls) return 'tool_calls';
  if (reasonKind === 'max-tokens') return 'length';
  return 'stop';
}

function isOutputChunk(chunk) {
  return Boolean(
    chunk &&
      (chunk.type === 'block-start' ||
        chunk.type === 'text-delta' ||
        chunk.type === 'reasoning-delta' ||
        chunk.type === 'tool-call-delta'),
  );
}

export class DirectGatewayServer {
  constructor({
    service,
    nativeCli = '',
    version = '3.7.0',
    fetchImpl = fetch,
    logger = null,
    host = '127.0.0.1',
    port = 0,
    bearerToken = '',
    getEffectiveBaseUrl = defaultGetEffectiveBaseUrl,
  } = {}) {
    this.service = service;
    this.nativeCli = nativeCli;
    this.version = String(version || '3.7.0');
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.host = host === '127.0.0.1' ? host : '127.0.0.1';
    this.requestedPort = Number.isInteger(port) && port >= 0 ? port : 0;
    this.configuredBearerToken =
      typeof bearerToken === 'string' && bearerToken.trim().length >= 32 ? bearerToken.trim() : '';
    this.getEffectiveBaseUrl = getEffectiveBaseUrl;
    this.server = null;
    this._pendingServer = null;
    this._pendingStartResolve = null;
    this._stopGeneration = 0;
    this.port = 0;
    this.baseUrl = '';
    this.bearerToken = '';
    this._startPromise = null;
    this._activeControllers = new Set();
    this._subscriptionInFlight = new Map();
  }

  getInfo() {
    if (!this.server || !this.port || !this.bearerToken) return null;
    return {
      baseUrl: this.baseUrl,
      v1BaseUrl: `${this.baseUrl}/v1`,
      port: this.port,
      bearerToken: this.bearerToken,
    };
  }

  async start() {
    if (this.server && this.port && this.bearerToken) return this.getInfo();
    if (this._startPromise) return this._startPromise;

    const gen = this._stopGeneration;
    this._startPromise = new Promise((resolve, reject) => {
      const token = this.configuredBearerToken || randomBytes(32).toString('hex');
      const server = http.createServer((req, res) => {
        void this._handleRequest(req, res).catch((err) => {
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            const secrets = this.service?.store?.getAllSecretValues?.() || [];
            sendJson(res, Number(err?.status) || 500, {
              error: {
                message: safeShortMessage(err?.message || 'Gateway error', secrets, 240),
                type: 'server_error',
                code: 'internal_error',
              },
            });
          } else if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
        });
      });
      this._pendingServer = server;
      const finishStart = (val) => {
        if (this._pendingStartResolve === finishStart) this._pendingStartResolve = null;
        if (this._pendingServer === server) this._pendingServer = null;
        this._startPromise = null;
        resolve(val);
      };
      this._pendingStartResolve = finishStart;

      const listenOnce = (portToTry, allowFallback) => {
        if (gen !== this._stopGeneration) {
          try { server.close(); } catch { /* ignore */ }
          finishStart(null);
          return;
        }
        const onError = (err) => {
          if (gen !== this._stopGeneration) {
            finishStart(null);
            return;
          }
          if (allowFallback && (err?.code === 'EADDRINUSE' || err?.code === 'EACCES')) {
            listenOnce(0, false);
            return;
          }
          if (this._pendingStartResolve === finishStart) this._pendingStartResolve = null;
          if (this._pendingServer === server) this._pendingServer = null;
          this._startPromise = null;
          reject(err);
        };
        server.once('error', onError);
        server.listen(portToTry, this.host, () => {
          server.removeListener('error', onError);
          server.unref?.();
          if (gen !== this._stopGeneration) {
            server.close(() => finishStart(null));
            if (typeof server.closeAllConnections === 'function') {
              server.closeAllConnections();
            }
            return;
          }
          const addr = server.address();
          this.server = server;
          this.port = typeof addr === 'object' && addr ? addr.port : 0;
          this.baseUrl = `http://127.0.0.1:${this.port}`;
          this.bearerToken = token;
          finishStart(this.getInfo());
        });
      };

      listenOnce(this.requestedPort, this.requestedPort > 0);
    });

    return this._startPromise;
  }

  async stop() {
    this._stopGeneration++;
    for (const ac of [...this._activeControllers]) {
      try {
        ac.abort();
      } catch {
        // ignore abort errors
      }
    }
    this._activeControllers.clear();

    const server = this.server;
    const pendingServer = this._pendingServer;
    const resolvePendingStart = this._pendingStartResolve;
    this.server = null;
    this._pendingServer = null;
    this._pendingStartResolve = null;
    this.port = 0;
    this.baseUrl = '';
    this.bearerToken = '';
    this._startPromise = null;

    const closeOne = (srv) =>
      new Promise((resolve) => {
        if (!srv) {
          resolve();
          return;
        }
        try {
          srv.close(() => resolve());
          if (typeof srv.closeAllConnections === 'function') {
            srv.closeAllConnections();
          }
        } catch {
          resolve();
        }
      });

    await Promise.all([
      closeOne(server),
      pendingServer && pendingServer !== server ? closeOne(pendingServer) : Promise.resolve(),
    ]);
    resolvePendingStart?.(null);
  }

  async _handleRequest(req, res) {
    if (!isAllowedHostHeader(req.headers?.host, this.port)) {
      sendJson(res, 403, { error: { message: 'Forbidden Host header.', type: 'invalid_request_error', code: 'forbidden_host' } });
      return;
    }
    if (!bearerMatches(req.headers?.authorization, this.bearerToken)) {
      sendJson(res, 401, { error: { message: 'Unauthorized.', type: 'authentication_error', code: 'unauthorized' } });
      return;
    }

    const url = new URL(req.url || '/', this.baseUrl || 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/u, '') || '/';

    if (req.method === 'GET' && path === '/v1/models') {
      await this.service.reloadAndSync();
      if (!isDirectModelActive(this.service.store.config)) {
        sendJson(res, 503, {
          error: {
            message: 'Direct model routing is disabled.',
            type: 'server_error',
            code: 'direct_disabled',
          },
        });
        return;
      }
      const catalog = buildDirectModelCatalog(this.service.store.config, {
        nativeCli: this.nativeCli,
        getEffectiveBaseUrl: this.getEffectiveBaseUrl,
      });
      const created = Math.floor(Date.now() / 1000);
      sendJson(res, 200, {
        object: 'list',
        data: catalog.map((m) => ({
          id: m.id,
          object: 'model',
          created,
          owned_by: 'model-scheduler',
          name: m.name,
          ...(m.description ? { description: m.description } : {}),
        })),
      });
      return;
    }

    if (req.method === 'POST' && path === '/v1/chat/completions') {
      const body = await readJsonBody(req);
      await this._handleChatCompletions(req, res, body);
      return;
    }

    if (req.method === 'POST' && path === '/v1/responses') {
      const body = await readJsonBody(req);
      await this._handleResponses(req, res, body);
      return;
    }

    sendJson(res, 404, { error: { message: 'Not found.', type: 'invalid_request_error', code: 'not_found' } });
  }

  async _runWithFailover({ req, res, requestedModel, wireOptions, requestEffort, requestId = '', sessionId = '', onAttempt }) {
    await this.service.reloadAndSync();
    const config = this.service.store.config;
    if (!isDirectModelActive(config)) {
      sendJson(res, 503, {
        error: {
          message: 'Direct model routing is disabled.',
          type: 'server_error',
          code: 'direct_disabled',
        },
      });
      return;
    }
    const secrets = this.service.store.getAllSecretValues();
    const failover = config.failover || {};
    const maxProviderSwitches = Math.max(1, Number(failover.maxProviderSwitches) || 5);
    const maxKeyRetries = Math.max(1, Number(failover.maxKeyRetriesPerProvider) || 3);

    const runStartedAt = Date.now();
    const runStartedIso = new Date(runStartedAt).toISOString();
    const promptStats = estimateWirePromptStats(wireOptions);
    const traceAttempts = [];
    const usageTotals = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 0,
      hasUsage: false,
    };
    let traceRecorded = false;
    const addUsage = (raw) => {
      if (!raw) return;
      const norm = normalizeTokenUsage(raw);
      if (!norm.hasUsage) return;
      usageTotals.hasUsage = true;
      usageTotals.input_tokens += norm.inputTokens;
      usageTotals.output_tokens += norm.outputTokens;
      usageTotals.cache_read_input_tokens += norm.cacheReadTokens;
      usageTotals.cache_creation_input_tokens += norm.cacheWriteTokens || 0;
      usageTotals.reasoning_tokens += norm.reasoningTokens;
    };
    const emitChatTrace = ({
      status,
      winnerProviderId = '',
      winnerModel = '',
      error = '',
      ttfbMs = null,
      finishReason = '',
      outputChars = null,
    }) => {
      if (traceRecorded) return;
      traceRecorded = true;
      if (typeof this.service?.store?.recordChatRun !== 'function') return;
      const usagePayload = usageTotals.hasUsage
        ? {
            input_tokens: usageTotals.input_tokens,
            output_tokens: usageTotals.output_tokens,
            ...(usageTotals.cache_read_input_tokens > 0
              ? { cache_read_input_tokens: usageTotals.cache_read_input_tokens }
              : {}),
            ...(usageTotals.cache_creation_input_tokens > 0
              ? { cache_creation_input_tokens: usageTotals.cache_creation_input_tokens }
              : {}),
            ...(usageTotals.reasoning_tokens > 0
              ? { reasoning_tokens: usageTotals.reasoning_tokens }
              : {}),
          }
        : null;
      void this.service.store
        .recordChatRun({
          id: requestId ? `chat_${requestId}` : '',
          startedAt: runStartedIso,
          completedAt: new Date().toISOString(),
          durationMs: Math.max(1, Date.now() - runStartedAt),
          sessionId,
          status,
          attempts: traceAttempts,
          winnerProviderId,
          winnerModel,
          usage: usagePayload,
          ...(ttfbMs !== null ? { ttfbMs } : {}),
          ...(finishReason ? { finishReason } : {}),
          messageCount: promptStats.messageCount,
          toolCount: promptStats.toolCount,
          ...(promptStats.promptChars > 0 ? { promptChars: promptStats.promptChars } : {}),
          ...(outputChars !== null && outputChars > 0 ? { outputChars } : {}),
          error: error ? safeShortMessage(error, secrets, 240) : '',
          pluginVersion: this.version,
        })
        .catch(() => {});
    };

    const rawChain = resolveDirectCandidates(config, requestedModel, { nativeCli: this.nativeCli });
    if (rawChain.length === 0) {
      emitChatTrace({
        status: 'failed',
        error: 'No enabled models are configured in Model Scheduler direct failover queue.',
      });
      sendJson(res, 503, {
        error: {
          message: 'No enabled models are configured in Model Scheduler direct failover queue.',
          type: 'server_error',
          code: 'no_models',
        },
      });
      return;
    }

    const ac = new AbortController();
    this._activeControllers.add(ac);
    const onDisconnect = () => {
      if (!res.writableEnded) ac.abort();
    };
    req.once('aborted', onDisconnect);
    res.once('close', onDisconnect);

    try {
      const now = Date.now();
      const ready = [];
      const cooling = [];
      const skippedReasons = [];
      for (const cand of rawChain) {
        if (cand.isNativeDsh) continue; // HTTP gateway only serves HTTP-capable providers
        const prov = cand.provider;
        const preBaseUrl = this.getEffectiveBaseUrl(prov);
        if (preBaseUrl) {
          const isUnifiedPacky = isUnifiedPackyProvider(prov, preBaseUrl);
          const effectiveGroup = String(cand.tokenGroup || prov.tokenGroup || '').trim().toLowerCase();
          if (isUnifiedPacky && !effectiveGroup) {
            const msg = `${cand.label}: PackyCode token group is required`;
            skippedReasons.push(msg);
            traceAttempts.push({
              providerId: cand.providerId || prov.id || '',
              model: cand.model || requestedModel,
              runner: 'http',
              outcome: 'skipped',
              durationMs: 0,
              error: safeShortMessage(msg, secrets, 160),
            });
            continue;
          }
          const packyCompliance = getPackyGroupCompliance(prov, preBaseUrl, {
            tokenGroupOverride: effectiveGroup,
          });
          if (packyCompliance.restricted) {
            const msg = `${cand.label}: PackyCode group "${packyCompliance.group}" forbids direct HTTP streaming`;
            skippedReasons.push(msg);
            traceAttempts.push({
              providerId: cand.providerId || prov.id || '',
              model: cand.model || requestedModel,
              runner: 'http',
              outcome: 'skipped',
              durationMs: 0,
              error: safeShortMessage(msg, secrets, 160),
            });
            continue;
          }
        }
        const modelKey = resolveSlotCooldownModelKey(cand, cand.provider);
        const cdKey = modelKey ? `${cand.providerId}:${modelKey}` : cand.providerId;
        const cd = this.service.store.getProviderCooldown(cdKey, now) || this.service.store.getProviderCooldown(cand.providerId, now);
        if (cd) {
          cooling.push({
            cand,
            cdKey,
            cdStatus: cd.status || 'cooldown',
            untilMs: Date.parse(cd.until || '') || Number.MAX_SAFE_INTEGER,
          });
        } else {
          ready.push({ cand, cdKey });
        }
      }
      cooling.sort((a, b) => a.untilMs - b.untilMs);
      const nonExhaustedCooling =
        ready.length > 0 ? cooling.filter((entry) => entry.cdStatus !== 'exhausted') : cooling;
      const ordered = [...ready, ...nonExhaustedCooling].slice(0, maxProviderSwitches);

      if (ordered.length === 0) {
        if (skippedReasons.length > 0) {
          const msg = `All Model Scheduler failover candidates failed: ${skippedReasons.join(' | ')}`;
          emitChatTrace({ status: 'failed', error: msg });
          sendJson(res, 400, {
            error: {
              message: safeShortMessage(msg, secrets, 360),
              type: 'invalid_request_error',
              code: 'invalid_request',
            },
          });
          return;
        }
        emitChatTrace({
          status: 'failed',
          error: 'No HTTP-capable models are available in Model Scheduler direct failover queue.',
        });
        sendJson(res, 503, {
          error: {
            message: 'No HTTP-capable models are available in Model Scheduler direct failover queue.',
            type: 'server_error',
            code: 'no_models',
          },
        });
        return;
      }

      const attemptErrors = [];
      let lastStatus = 502;
      let lastCode = 'provider_error';

      for (const { cand, cdKey } of ordered) {
        if (ac.signal.aborted) break;
        const prov = cand.provider;
        const baseUrl = this.getEffectiveBaseUrl(prov);
        if (!baseUrl) {
          const msg = `${cand.label}: missing Base URL`;
          attemptErrors.push(msg);
          traceAttempts.push({
            providerId: cand.providerId || prov.id || '',
            model: cand.model || requestedModel,
            runner: 'http',
            outcome: 'skipped',
            durationMs: 0,
            error: safeShortMessage(msg, secrets, 160),
          });
          continue;
        }
        const isUnifiedPacky = isUnifiedPackyProvider(prov, baseUrl);
        const effectiveGroup = String(cand.tokenGroup || prov.tokenGroup || '').trim().toLowerCase();
        if (isUnifiedPacky && !effectiveGroup) {
          const msg = `${cand.label}: PackyCode token group is required`;
          attemptErrors.push(msg);
          traceAttempts.push({
            providerId: cand.providerId || prov.id || '',
            model: cand.model || requestedModel,
            runner: 'http',
            outcome: 'skipped',
            durationMs: 0,
            error: safeShortMessage(msg, secrets, 160),
          });
          continue;
        }
        const packyCompliance = getPackyGroupCompliance(prov, baseUrl, {
          tokenGroupOverride: effectiveGroup,
        });
        if (packyCompliance.restricted) {
          const msg = `${cand.label}: PackyCode group "${packyCompliance.group}" forbids direct HTTP streaming`;
          attemptErrors.push(msg);
          traceAttempts.push({
            providerId: cand.providerId || prov.id || '',
            model: cand.model || requestedModel,
            runner: 'http',
            outcome: 'skipped',
            durationMs: 0,
            error: safeShortMessage(msg, secrets, 160),
          });
          continue;
        }
        if (!cand.model) {
          const msg = `${cand.label}: missing model ID`;
          attemptErrors.push(msg);
          traceAttempts.push({
            providerId: cand.providerId || prov.id || '',
            model: requestedModel,
            runner: 'http',
            outcome: 'skipped',
            durationMs: 0,
            error: safeShortMessage(msg, secrets, 160),
          });
          continue;
        }

        const effectiveWireApi =
          isUnifiedPacky && effectiveGroup ? resolvePackyGroupWireApi(effectiveGroup) : prov.wireApi;
        const effectiveProv = effectiveWireApi !== prov.wireApi ? { ...prov, wireApi: effectiveWireApi } : prov;
        const isSubProvider = prov.kind === 'subscription';
        if (isSubProvider && (this._subscriptionInFlight.get(prov.id) || 0) >= 1) {
          const msg = `${cand.label}: subscription channel busy`;
          attemptErrors.push(msg);
          traceAttempts.push({
            providerId: cand.providerId || prov.id || '',
            model: cand.model || requestedModel,
            runner: 'http',
            outcome: 'skipped',
            durationMs: 0,
            error: safeShortMessage(msg, secrets, 160),
          });
          continue;
        }

        const keyCandidates = this.service.store
          .selectCandidateKeys(prov.id, Date.now(), { advanceCursor: true, tokenGroup: effectiveGroup })
          .filter((k) => {
            if (!packyCompliance.isPacky) return true;
            if (k.groupSource === 'inferred') return false;
            const keyGroups = getKeyEffectivePackyGroups(k);
            const kc = getPackyGroupCompliance(prov, baseUrl, {
              tokenGroupOverride: effectiveGroup || keyGroups[0] || '',
              autoGroups: k.autoGroups || null,
              keyTokenGroups: keyGroups,
              targetModel: cand.model,
            });
            return kc.allowDirectHttp;
          })
          .slice(0, maxKeyRetries);
        if (keyCandidates.length === 0) {
          const msg = `${cand.label}: no healthy API keys`;
          attemptErrors.push(msg);
          traceAttempts.push({
            providerId: cand.providerId || prov.id || '',
            model: cand.model || requestedModel,
            runner: 'http',
            outcome: 'skipped',
            durationMs: 0,
            error: safeShortMessage(msg, secrets, 160),
          });
          continue;
        }

        if (isSubProvider) {
          this._subscriptionInFlight.set(prov.id, (this._subscriptionInFlight.get(prov.id) || 0) + 1);
        }

        const endpoints = [baseUrl];
        if (prov.endpointFailover) {
          const alt = getAlternatePackyEndpoint(baseUrl);
          if (alt) endpoints.push(alt);
        }

        let providerSucceeded = false;
        let rateOrQuotaFailures = 0;
        let lastRateOrQuotaFailure = null;
        try {
          for (let keyIdx = 0; keyIdx < keyCandidates.length; keyIdx++) {
            const keyEntry = keyCandidates[keyIdx];
            if (ac.signal.aborted) break;
            let keyFailed = null;
            for (const ep of endpoints) {
              const started = Date.now();
              try {
                const outcome = await onAttempt({
                  cand,
                  prov,
                  effectiveProv,
                  ep,
                  keyEntry,
                  keySlot: keyIdx + 1,
                  started,
                  ac,
                  secrets,
                  wireOptions,
                  requestEffort,
                });
                if (outcome?.succeeded) {
                  const latencyMs = Math.max(1, Date.now() - started);
                  await this.service.store.recordKeyOutcome(prov.id, keyEntry.id, { ok: true, latencyMs }).catch(() => {});
                  this.service.store.clearProviderCooldown(prov.id, resolveSlotCooldownModelKey(cand, prov));
                  addUsage(outcome.usage);
                  traceAttempts.push({
                    providerId: cand.providerId || prov.id || '',
                    model: cand.model || requestedModel,
                    runner: 'http',
                    keySlot: keyIdx + 1,
                    ...(outcome.wireApi ? { wireApi: outcome.wireApi } : {}),
                    ...(requestEffort || cand.effort ? { effort: String(requestEffort || cand.effort).toLowerCase() } : {}),
                    ...(outcome.httpStatus ? { httpStatus: outcome.httpStatus } : {}),
                    ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
                    ...(outcome.ttfbMs !== undefined && outcome.ttfbMs !== null ? { ttfbMs: outcome.ttfbMs } : {}),
                    ...(outcome.finishReason ? { finishReason: outcome.finishReason } : {}),
                    ...(outcome.usage ? { usage: outcome.usage } : {}),
                    outcome: 'succeeded',
                    durationMs: latencyMs,
                  });
                  emitChatTrace({
                    status: 'succeeded',
                    winnerProviderId: cand.providerId || prov.id || '',
                    winnerModel: cand.model || requestedModel,
                    ttfbMs: outcome.ttfbMs ?? null,
                    finishReason: outcome.finishReason || '',
                    outputChars: outcome.outputChars ?? null,
                  });
                  providerSucceeded = true;
                  return;
                }
                if (outcome?.terminal) {
                  const latencyMs = Math.max(1, Date.now() - started);
                  addUsage(outcome.usage);
                  const termFailure = outcome.err
                    ? classifyFailure({ status: outcome.httpStatus ?? outcome.err?.status ?? null, message: outcome.error || '', timedOut: outcome.err?.code === 'TIMEOUT', secrets }, failover)
                    : null;
                  const slotEffort = String(requestEffort || cand.effort || '').toLowerCase();
                  const termWireApi = outcome.wireApi || effectiveProv.wireApi || '';
                  const termHttpStatus = Number.isInteger(outcome.httpStatus) && outcome.httpStatus >= 100 ? outcome.httpStatus : undefined;
                  traceAttempts.push({
                    providerId: cand.providerId || prov.id || '',
                    model: cand.model || requestedModel,
                    runner: 'http',
                    keySlot: keyIdx + 1,
                    ...(termWireApi ? { wireApi: termWireApi } : {}),
                    ...(slotEffort && slotEffort !== 'default' ? { effort: slotEffort } : {}),
                    ...(termHttpStatus !== undefined ? { httpStatus: termHttpStatus } : {}),
                    ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
                    ...(outcome.ttfbMs !== undefined && outcome.ttfbMs !== null ? { ttfbMs: outcome.ttfbMs } : {}),
                    ...(termFailure?.kind ? { failureKind: termFailure.kind } : {}),
                    outcome: outcome.aborted ? 'aborted' : 'failed',
                    durationMs: latencyMs,
                    ...(outcome.error ? { error: safeShortMessage(outcome.error, secrets, 160) } : {}),
                  });
                  emitChatTrace({
                    status: outcome.aborted ? 'aborted' : 'failed',
                    ttfbMs: outcome.ttfbMs ?? null,
                    outputChars: outcome.outputChars ?? null,
                    error: outcome.error || '',
                  });
                  return;
                }
              } catch (err) {
                const latencyMs = Math.max(1, Date.now() - started);
                if (err?._attemptUsage) addUsage(err._attemptUsage);
                if (ac.signal.aborted || err?.code === 'ABORTED') {
                  traceAttempts.push({
                    providerId: cand.providerId || prov.id || '',
                    model: cand.model || requestedModel,
                    runner: 'http',
                    outcome: 'aborted',
                    durationMs: latencyMs,
                  });
                  emitChatTrace({ status: 'aborted' });
                  return;
                }

                const retryAfterHeaders =
                  Number.isFinite(err?.providerRetryAfterMs) && err.providerRetryAfterMs > 0
                    ? { 'retry-after': String(Math.max(1, Math.ceil(err.providerRetryAfterMs / 1000))) }
                    : undefined;
                const failure = classifyFailure(
                  {
                    status: err?.status ?? null,
                    headers: retryAfterHeaders,
                    message: err?.message || String(err),
                    timedOut: err?.code === 'TIMEOUT',
                    secrets,
                  },
                  failover,
                );
                if (Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599) {
                  lastStatus = err.status;
                }
                lastCode = String(err?.code || 'provider_error').toLowerCase();
                keyFailed = { err, failure, latencyMs };

                const canTryAlt =
                  ep !== endpoints[endpoints.length - 1] &&
                  (failure.kind === FAILURE_KINDS.TRANSIENT_NETWORK || (err?.status >= 500 && err?.status <= 599));
                if (canTryAlt) {
                  const meta = err?._responseMeta && typeof err._responseMeta === 'object' ? err._responseMeta : {};
                  const altWireApi = meta.wireApi || effectiveProv.wireApi || '';
                  const altEffort = String(requestEffort || cand.effort || '').toLowerCase();
                  const altHttpStatus =
                    Number.isInteger(err?.status) && err.status >= 100
                      ? err.status
                      : Number.isInteger(meta.httpStatus) && meta.httpStatus >= 100
                        ? meta.httpStatus
                        : undefined;
                  traceAttempts.push({
                    providerId: cand.providerId || prov.id || '',
                    model: cand.model || requestedModel,
                    runner: 'http',
                    keySlot: keyIdx + 1,
                    ...(altWireApi ? { wireApi: altWireApi } : {}),
                    ...(altEffort && altEffort !== 'default' ? { effort: altEffort } : {}),
                    ...(altHttpStatus !== undefined ? { httpStatus: altHttpStatus } : {}),
                    ...(meta.requestId ? { requestId: meta.requestId } : {}),
                    ...(Number.isFinite(failure?.cooldownMs) &&
                    failure.cooldownMs > 0 &&
                    (failure.providerOutage ||
                      failure.kind === FAILURE_KINDS.RATE_LIMITED ||
                      failure.kind === FAILURE_KINDS.QUOTA_EXHAUSTED)
                      ? { cooldownTriggeredSec: Math.max(1, Math.round(failure.cooldownMs / 1000)) }
                      : {}),
                    outcome: 'failed',
                    failureKind: failure.kind || 'provider_error',
                    durationMs: latencyMs,
                    error: safeShortMessage(err?.message || 'failed', secrets, 160),
                  });
                  continue;
                }
                break;
              }
            }

            if (keyFailed) {
              await this.service.store
                .recordKeyOutcome(prov.id, keyEntry.id, {
                  ok: false,
                  latencyMs: keyFailed.latencyMs,
                  failure: keyFailed.failure,
                })
                .catch(() => {});
              const kfMeta =
                keyFailed.err?._responseMeta && typeof keyFailed.err._responseMeta === 'object'
                  ? keyFailed.err._responseMeta
                  : {};
              const kfWireApi = kfMeta.wireApi || effectiveProv.wireApi || '';
              const kfEffort = String(requestEffort || cand.effort || '').toLowerCase();
              const kfHttpStatus =
                Number.isInteger(keyFailed.err?.status) && keyFailed.err.status >= 100
                  ? keyFailed.err.status
                  : Number.isInteger(kfMeta.httpStatus) && kfMeta.httpStatus >= 100
                    ? kfMeta.httpStatus
                    : undefined;
              traceAttempts.push({
                providerId: cand.providerId || prov.id || '',
                model: cand.model || requestedModel,
                runner: 'http',
                keySlot: keyIdx + 1,
                ...(kfWireApi ? { wireApi: kfWireApi } : {}),
                ...(kfEffort && kfEffort !== 'default' ? { effort: kfEffort } : {}),
                ...(kfHttpStatus !== undefined ? { httpStatus: kfHttpStatus } : {}),
                ...(kfMeta.requestId ? { requestId: kfMeta.requestId } : {}),
                ...(Number.isFinite(keyFailed.failure?.cooldownMs) &&
                keyFailed.failure.cooldownMs > 0 &&
                (keyFailed.failure.providerOutage ||
                  keyFailed.failure.kind === FAILURE_KINDS.RATE_LIMITED ||
                  keyFailed.failure.kind === FAILURE_KINDS.QUOTA_EXHAUSTED)
                  ? { cooldownTriggeredSec: Math.max(1, Math.round(keyFailed.failure.cooldownMs / 1000)) }
                  : {}),
                outcome: 'failed',
                failureKind: keyFailed.failure?.kind || 'provider_error',
                durationMs: keyFailed.latencyMs,
                error: safeShortMessage(keyFailed.err?.message || 'failed', secrets, 160),
              });
              attemptErrors.push(
                `${cand.label}/${cand.model}: ${safeShortMessage(keyFailed.err?.message || 'failed', secrets, 120)}`,
              );
              if (keyFailed.failure.providerOutage) {
                this.service.store.setProviderCooldown(cdKey, {
                  status: keyFailed.failure.kind === FAILURE_KINDS.QUOTA_EXHAUSTED ? 'exhausted' : 'cooldown',
                  resetAt: keyFailed.failure.resetAt,
                  cooldownMs: keyFailed.failure.cooldownMs,
                  reason: keyFailed.failure.summary,
                });
                break;
              }
              if (
                keyFailed.failure.kind === FAILURE_KINDS.RATE_LIMITED ||
                keyFailed.failure.kind === FAILURE_KINDS.QUOTA_EXHAUSTED
              ) {
                rateOrQuotaFailures++;
                lastRateOrQuotaFailure = keyFailed.failure;
              } else if (keyFailed.failure.kind === FAILURE_KINDS.CLIENT_ERROR) {
                break;
              }
            }
          }

          if (!providerSucceeded && lastRateOrQuotaFailure && rateOrQuotaFailures >= keyCandidates.length) {
            this.service.store.setProviderCooldown(cdKey, {
              status: lastRateOrQuotaFailure.kind === FAILURE_KINDS.QUOTA_EXHAUSTED ? 'exhausted' : 'cooldown',
              resetAt: lastRateOrQuotaFailure.resetAt,
              cooldownMs: lastRateOrQuotaFailure.cooldownMs,
              reason: lastRateOrQuotaFailure.summary,
            });
          }
        } finally {
          if (isSubProvider) {
            const cur = this._subscriptionInFlight.get(prov.id) || 0;
            if (cur <= 1) this._subscriptionInFlight.delete(prov.id);
            else this._subscriptionInFlight.set(prov.id, cur - 1);
          }
        }
        if (providerSucceeded) return;
      }

      if (ac.signal.aborted) {
        emitChatTrace({ status: 'aborted' });
        return;
      }
      const allErrors = [...attemptErrors, ...skippedReasons];
      const summary =
        allErrors.length > 0
          ? `All Model Scheduler failover candidates failed: ${allErrors.join(' | ')}`
          : 'All Model Scheduler failover candidates failed.';
      emitChatTrace({ status: 'failed', error: summary });
      sendJson(res, lastStatus >= 400 && lastStatus <= 599 ? lastStatus : 502, {
        error: {
          message: safeShortMessage(summary, secrets, 360),
          type: 'server_error',
          code: lastCode,
        },
      });
    } finally {
      if (!traceRecorded && ac.signal.aborted) {
        emitChatTrace({ status: 'aborted' });
      }
      req.removeListener('aborted', onDisconnect);
      res.removeListener('close', onDisconnect);
      this._activeControllers.delete(ac);
    }
  }

  async _handleChatCompletions(req, res, body = {}) {
    const requestedModel = String(body.model || 'auto').trim();
    const streamMode = body.stream === true;
    const includeUsage = Boolean(body.stream_options?.include_usage);
    const wireOptions = translateOpenAiBodyToWireOptions(body);
    const requestEffort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : '';
    const requestSessionId = extractIncomingSessionId(req, body);
    const completionId = `chatcmpl-${randomBytes(12).toString('hex')}`;
    const created = Math.floor(Date.now() / 1000);
    const headersSentObj = { value: false };

    const ensureSseHeaders = () => {
      if (headersSentObj.value || res.headersSent) return;
      headersSentObj.value = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
    };

    const writeSse = (obj) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    };

    await this._runWithFailover({
      req,
      res,
      requestedModel,
      wireOptions,
      requestEffort,
      requestId: completionId,
      sessionId: requestSessionId,
      onAttempt: async ({ cand, effectiveProv, ep, keyEntry, ac, secrets }) => {
        let yieldedAny = false;
        let textBuf = '';
        let reasoningBuf = '';
        let outputChars = 0;
        const toolCallsByBlock = new Map();
        const toolCallEmittedName = new Map();
        const toolCallHasArgs = new Set();
        const toolCallOrder = [];
        let lastUsage = null;
        let lastRawUsage = null;
        let finishKind = 'stop';
        const attemptStartedAt = Date.now();
        let firstChunkAt = 0;
        let responseMeta = { httpStatus: 0, requestId: '', wireApi: effectiveProv.wireApi || 'chat' };
        let attemptStatus = 'failed';

        try {
          const gen = streamWireProvider({
            provider: effectiveProv,
            baseUrl: ep,
            apiKey: keyEntry.secret,
            model: cand.model,
            options: wireOptions,
            effort: normalizeWireEffort(requestEffort || cand.effort),
            sessionId: requestSessionId,
            signal: ac.signal,
            fetchImpl: this.fetchImpl,
            attributionHeaders: getDefaultGatewayHeaders({ version: this.version }),
            onResponseMeta: (meta) => {
              if (meta) responseMeta = meta;
            },
            secrets,
          });

          for await (const chunk of gen) {
            if (!firstChunkAt && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta')) {
              firstChunkAt = Date.now();
            }
            if (streamMode) {
              if (chunk.type === 'text-delta' && chunk.text) {
                outputChars += chunk.text.length;
                if (!yieldedAny) {
                  ensureSseHeaders();
                  writeSse({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: requestedModel,
                    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
                  });
                }
                yieldedAny = true;
                writeSse({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: requestedModel,
                  choices: [{ index: 0, delta: { content: chunk.text }, finish_reason: null }],
                });
              } else if (chunk.type === 'reasoning-delta' && chunk.text) {
                outputChars += chunk.text.length;
                if (!yieldedAny) {
                  ensureSseHeaders();
                  writeSse({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: requestedModel,
                    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
                  });
                }
                yieldedAny = true;
                writeSse({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: requestedModel,
                  choices: [{ index: 0, delta: { reasoning_content: chunk.text }, finish_reason: null }],
                });
              } else if (chunk.type === 'tool-call-delta') {
                if (!yieldedAny) {
                  ensureSseHeaders();
                  writeSse({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: requestedModel,
                    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
                  });
                }
                yieldedAny = true;
                let tcIdx = toolCallsByBlock.get(chunk.index);
                const isFirst = tcIdx === undefined;
                if (isFirst) {
                  tcIdx = toolCallOrder.length;
                  toolCallsByBlock.set(chunk.index, tcIdx);
                  toolCallOrder.push(chunk.index);
                }
                const prevSentName = toolCallEmittedName.get(chunk.index) || '';
                const nextFullName = typeof chunk.name === 'string' ? chunk.name : '';
                let nameDelta = '';
                if (nextFullName && nextFullName !== prevSentName) {
                  if (nextFullName.startsWith(prevSentName)) {
                    nameDelta = nextFullName.slice(prevSentName.length);
                    toolCallEmittedName.set(chunk.index, nextFullName);
                  } else if (!prevSentName) {
                    nameDelta = nextFullName;
                    toolCallEmittedName.set(chunk.index, nextFullName);
                  }
                }
                const rawArgDelta = String(chunk.argumentsDelta || '');
                if (rawArgDelta.length > 0) {
                  toolCallHasArgs.add(chunk.index);
                  outputChars += rawArgDelta.length;
                }
                writeSse({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: requestedModel,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: tcIdx,
                            ...(isFirst ? { id: String(chunk.id || `call_${tcIdx}`), type: 'function' } : {}),
                            function: {
                              ...(isFirst ? { name: nameDelta } : nameDelta ? { name: nameDelta } : {}),
                              arguments: rawArgDelta,
                            },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                });
              } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
                const rawArgs = typeof chunk.block.arguments === 'string' ? chunk.block.arguments : '';
                if (!toolCallsByBlock.has(chunk.index)) {
                  const emitArgs = rawArgs || '{}';
                  if (!yieldedAny) {
                    ensureSseHeaders();
                    writeSse({
                      id: completionId,
                      object: 'chat.completion.chunk',
                      created,
                      model: requestedModel,
                      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
                    });
                  }
                  yieldedAny = true;
                  const tcIdx = toolCallOrder.length;
                  toolCallsByBlock.set(chunk.index, tcIdx);
                  toolCallOrder.push(chunk.index);
                  toolCallHasArgs.add(chunk.index);
                  outputChars += emitArgs.length;
                  writeSse({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: requestedModel,
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: tcIdx,
                              id: String(chunk.block.id || `call_${tcIdx}`),
                              type: 'function',
                              function: {
                                name: String(chunk.block.name || ''),
                                arguments: emitArgs,
                              },
                            },
                          ],
                        },
                        finish_reason: null,
                      },
                    ],
                  });
                } else if (!toolCallHasArgs.has(chunk.index)) {
                  const emitArgs = rawArgs || '{}';
                  const tcIdx = toolCallsByBlock.get(chunk.index);
                  toolCallHasArgs.add(chunk.index);
                  outputChars += emitArgs.length;
                  writeSse({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: requestedModel,
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: tcIdx,
                              function: {
                                arguments: emitArgs,
                              },
                            },
                          ],
                        },
                        finish_reason: null,
                      },
                    ],
                  });
                }
              } else if (chunk.type === 'usage') {
                lastRawUsage = chunk.usage;
                lastUsage = mapUsageToOpenAi(chunk.usage);
              } else if (chunk.type === 'finish') {
                finishKind = chunk.reason?.kind || 'stop';
              }
            } else {
              if (isOutputChunk(chunk)) yieldedAny = true;
              if (chunk.type === 'text-delta' && chunk.text) {
                textBuf += chunk.text;
                outputChars += chunk.text.length;
              } else if (chunk.type === 'reasoning-delta' && chunk.text) {
                reasoningBuf += chunk.text;
                outputChars += chunk.text.length;
              } else if (chunk.type === 'tool-call-delta') {
                let slot = toolCallsByBlock.get(chunk.index);
                if (!slot) {
                  slot = {
                    id: String(chunk.id || `call_${toolCallOrder.length}`),
                    name: String(chunk.name || ''),
                    args: '',
                  };
                  toolCallsByBlock.set(chunk.index, slot);
                  toolCallOrder.push(chunk.index);
                } else {
                  if (chunk.id) slot.id = String(chunk.id);
                  if (chunk.name) slot.name = String(chunk.name);
                }
                if (chunk.argumentsDelta) slot.args += chunk.argumentsDelta;
              } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
                let slot = toolCallsByBlock.get(chunk.index);
                if (!slot) {
                  slot = {
                    id: String(chunk.block.id || `call_${toolCallOrder.length}`),
                    name: String(chunk.block.name || ''),
                    args: String(chunk.block.arguments || '{}'),
                  };
                  toolCallsByBlock.set(chunk.index, slot);
                  toolCallOrder.push(chunk.index);
                } else {
                  slot.id = String(chunk.block.id || slot.id);
                  slot.name = String(chunk.block.name || slot.name);
                  slot.args = String(chunk.block.arguments || slot.args || '{}');
                }
              } else if (chunk.type === 'usage') {
                lastRawUsage = chunk.usage;
                lastUsage = mapUsageToOpenAi(chunk.usage);
              } else if (chunk.type === 'finish') {
                finishKind = chunk.reason?.kind || 'stop';
              }
            }
          }

          const finishReason = mapFinishReason(finishKind, toolCallOrder.length > 0);
          if (streamMode) {
            ensureSseHeaders();
            writeSse({
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: requestedModel,
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            });
            if (includeUsage && lastUsage) {
              writeSse({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: requestedModel,
                choices: [],
                usage: lastUsage,
              });
            }
            if (!res.writableEnded && !res.destroyed) {
              res.write('data: [DONE]\n\n');
              res.end();
            }
          } else {
            const message = {
              role: 'assistant',
              content: toolCallOrder.length > 0 && !textBuf ? null : textBuf,
              ...(reasoningBuf ? { reasoning_content: reasoningBuf } : {}),
              ...(toolCallOrder.length > 0
                ? {
                    tool_calls: toolCallOrder.map((idx) => {
                      const s = toolCallsByBlock.get(idx);
                      return {
                        id: s.id,
                        type: 'function',
                        function: { name: s.name, arguments: s.args || '{}' },
                      };
                    }),
                  }
                : {}),
            };
            sendJson(res, 200, {
              id: completionId,
              object: 'chat.completion',
              created,
              model: requestedModel,
              choices: [{ index: 0, message, finish_reason: finishReason }],
              ...(lastUsage ? { usage: lastUsage } : {}),
            });
          }
          attemptStatus = 'succeeded';
          return {
            succeeded: true,
            usage: lastRawUsage,
            ttfbMs: firstChunkAt > 0 ? Math.max(0, firstChunkAt - attemptStartedAt) : null,
            finishReason: finishReason || '',
            httpStatus: responseMeta.httpStatus || 200,
            requestId: responseMeta.requestId || '',
            wireApi: responseMeta.wireApi || effectiveProv.wireApi || 'chat',
            outputChars,
          };
        } catch (err) {
          if (headersSentObj.value || res.headersSent) {
            const redactedStreamErr = safeShortMessage(err?.message || 'Stream interrupted', secrets, 240);
            if (streamMode && !res.writableEnded && !res.destroyed) {
              ensureSseHeaders();
              writeSse({
                error: {
                  message: redactedStreamErr,
                  type: 'server_error',
                  code: err?.code || 'stream_error',
                },
              });
              res.write('data: [DONE]\n\n');
              res.end();
            } else if (!res.headersSent) {
              sendJson(res, 502, {
                error: {
                  message: redactedStreamErr,
                  type: 'server_error',
                  code: err?.code || 'stream_error',
                },
              });
            }
            const termTtfbMs = firstChunkAt ? Math.max(1, firstChunkAt - attemptStartedAt) : null;
            return {
              terminal: true,
              usage: lastRawUsage,
              aborted: Boolean(ac.signal.aborted || err?.code === 'ABORTED'),
              error: safeShortMessage(err?.message || 'Stream interrupted', secrets, 140),
              httpStatus: responseMeta.httpStatus || (Number.isInteger(err?.status) ? err.status : null),
              requestId: responseMeta.requestId || '',
              wireApi: responseMeta.wireApi || effectiveProv.wireApi || '',
              ttfbMs: termTtfbMs,
              outputChars,
              err,
            };
          }
          if (err && typeof err === 'object') {
            if (lastRawUsage) err._attemptUsage = lastRawUsage;
            err._responseMeta = responseMeta;
            err._ttfbMs = firstChunkAt ? Math.max(1, firstChunkAt - attemptStartedAt) : null;
            err._outputChars = outputChars;
          }
          throw err;
        } finally {
          if (lastRawUsage && typeof this.service?.store?.recordChatTokenUsage === 'function') {
            void this.service.store
              .recordChatTokenUsage({
                id: `${completionId}_${cand.providerId || effectiveProv?.id || 'gw'}`,
                ts: Date.now(),
                sessionId: requestSessionId,
                providerId: cand.providerId || effectiveProv?.id || '',
                model: cand.model || requestedModel,
                durationMs: Math.max(1, Date.now() - attemptStartedAt),
                usage: lastRawUsage,
                status: attemptStatus,
              })
              .catch(() => {});
          }
        }
      },
    });
  }

  async _handleResponses(req, res, body = {}) {
    const requestedModel = String(body.model || 'auto').trim();
    const streamMode = body.stream === true;
    const wireOptions = translateResponsesBodyToWireOptions(body);
    const requestEffort = typeof body.reasoning?.effort === 'string' ? body.reasoning.effort : '';
    const requestSessionId = extractIncomingSessionId(req, body);
    const responseId = `resp_${randomBytes(12).toString('hex')}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const headersSentObj = { value: false };

    const makeResponseObj = (status, output = [], usage = null) => ({
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status,
      model: requestedModel,
      output,
      ...(usage ? { usage } : {}),
    });

    const ensureSseHeaders = () => {
      if (headersSentObj.value || res.headersSent) return;
      headersSentObj.value = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
    };

    const writeEvent = (eventName, payload = {}) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify({ type: eventName, ...payload })}\n\n`);
    };

    await this._runWithFailover({
      req,
      res,
      requestedModel,
      wireOptions,
      requestEffort,
      requestId: responseId,
      sessionId: requestSessionId,
      onAttempt: async ({ cand, effectiveProv, ep, keyEntry, ac, secrets }) => {
        let yieldedAny = false;
        let startedStream = false;
        let lastUsage = null;
        let lastRawUsage = null;
        let nextOutputIndex = 0;
        const attemptStartedAt = Date.now();
        let firstChunkAt = 0;
        let finishKind = 'stop';
        let responseMeta = { httpStatus: 0, requestId: '', wireApi: effectiveProv.wireApi || 'responses' };
        let attemptStatus = 'failed';

        let reasoningItem = null;
        let messageItem = null;
        const toolCallItems = new Map();
        const completedOutput = [];

        const ensureStreamStarted = () => {
          if (!streamMode || startedStream) return;
          startedStream = true;
          ensureSseHeaders();
          writeEvent('response.created', { response: makeResponseObj('in_progress', []) });
          writeEvent('response.in_progress', { response: makeResponseObj('in_progress', []) });
        };

        const openReasoningItem = () => {
          if (reasoningItem) return reasoningItem;
          reasoningItem = {
            id: `rs_${randomBytes(10).toString('hex')}`,
            outputIndex: nextOutputIndex++,
            text: '',
          };
          if (streamMode) {
            ensureStreamStarted();
            writeEvent('response.output_item.added', {
              output_index: reasoningItem.outputIndex,
              item: {
                id: reasoningItem.id,
                type: 'reasoning',
                status: 'in_progress',
                summary: [],
              },
            });
          }
          return reasoningItem;
        };

        const openMessageItem = () => {
          if (messageItem) return messageItem;
          messageItem = {
            id: `msg_${randomBytes(10).toString('hex')}`,
            outputIndex: nextOutputIndex++,
            text: '',
          };
          if (streamMode) {
            ensureStreamStarted();
            writeEvent('response.output_item.added', {
              output_index: messageItem.outputIndex,
              item: {
                id: messageItem.id,
                type: 'message',
                role: 'assistant',
                status: 'in_progress',
                content: [],
              },
            });
            writeEvent('response.content_part.added', {
              item_id: messageItem.id,
              output_index: messageItem.outputIndex,
              content_index: 0,
              part: { type: 'output_text', text: '', annotations: [] },
            });
          }
          return messageItem;
        };

        const openToolCallItem = (blockIdx, { id = '', name = '' } = {}) => {
          let slot = toolCallItems.get(blockIdx);
          if (!slot) {
            slot = {
              itemId: `fc_${randomBytes(10).toString('hex')}`,
              callId: String(id || `call_${blockIdx}`),
              name: String(name || ''),
              args: '',
              outputIndex: nextOutputIndex++,
              announced: false,
            };
            toolCallItems.set(blockIdx, slot);
          } else {
            if (id) slot.callId = String(id);
            if (name) slot.name = String(name);
          }
          if (streamMode && !slot.announced) {
            slot.announced = true;
            ensureStreamStarted();
            writeEvent('response.output_item.added', {
              output_index: slot.outputIndex,
              item: {
                id: slot.itemId,
                type: 'function_call',
                call_id: slot.callId,
                name: slot.name,
                arguments: '',
                status: 'in_progress',
              },
            });
          }
          return slot;
        };

        try {
          const gen = streamWireProvider({
            provider: effectiveProv,
            baseUrl: ep,
            apiKey: keyEntry.secret,
            model: cand.model,
            options: wireOptions,
            effort: normalizeWireEffort(requestEffort || cand.effort),
            sessionId: requestSessionId,
            signal: ac.signal,
            fetchImpl: this.fetchImpl,
            attributionHeaders: getDefaultGatewayHeaders({ version: this.version }),
            onResponseMeta: (meta) => {
              if (meta) responseMeta = meta;
            },
            secrets,
          });

          for await (const chunk of gen) {
            if (
              !firstChunkAt &&
              (chunk.type === 'text-delta' ||
                chunk.type === 'reasoning-delta' ||
                chunk.type === 'tool-call-delta' ||
                chunk.type === 'block-end')
            ) {
              firstChunkAt = Date.now();
            }
            if (chunk.type === 'reasoning-delta' && chunk.text) {
              yieldedAny = true;
              const rs = openReasoningItem();
              rs.text += chunk.text;
              if (streamMode) {
                writeEvent('response.reasoning_summary_text.delta', {
                  item_id: rs.id,
                  output_index: rs.outputIndex,
                  summary_index: 0,
                  delta: chunk.text,
                });
              }
            } else if (chunk.type === 'text-delta' && chunk.text) {
              yieldedAny = true;
              const msg = openMessageItem();
              msg.text += chunk.text;
              if (streamMode) {
                writeEvent('response.output_text.delta', {
                  item_id: msg.id,
                  output_index: msg.outputIndex,
                  content_index: 0,
                  delta: chunk.text,
                });
              }
            } else if (chunk.type === 'tool-call-delta') {
              yieldedAny = true;
              const slot = openToolCallItem(chunk.index, { id: chunk.id, name: chunk.name });
              const delta = String(chunk.argumentsDelta || '');
              if (delta) {
                slot.args += delta;
                if (streamMode) {
                  writeEvent('response.function_call_arguments.delta', {
                    item_id: slot.itemId,
                    output_index: slot.outputIndex,
                    delta,
                  });
                }
              }
            } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
              yieldedAny = true;
              const slot = openToolCallItem(chunk.index, {
                id: chunk.block.id,
                name: chunk.block.name,
              });
              if (typeof chunk.block.arguments === 'string' && chunk.block.arguments) {
                slot.args = chunk.block.arguments;
              }
            } else if (chunk.type === 'usage') {
              lastRawUsage = chunk.usage;
              lastUsage = mapUsageToResponses(chunk.usage);
            } else if (chunk.type === 'finish') {
              finishKind = chunk.reason?.kind || 'stop';
            }
          }

          if (reasoningItem) {
            const doneItem = {
              id: reasoningItem.id,
              type: 'reasoning',
              status: 'completed',
              summary: [{ type: 'summary_text', text: reasoningItem.text }],
            };
            completedOutput.push({ index: reasoningItem.outputIndex, item: doneItem });
            if (streamMode) {
              writeEvent('response.reasoning_summary_text.done', {
                item_id: reasoningItem.id,
                output_index: reasoningItem.outputIndex,
                summary_index: 0,
                text: reasoningItem.text,
              });
              writeEvent('response.output_item.done', {
                output_index: reasoningItem.outputIndex,
                item: doneItem,
              });
            }
          }

          if (messageItem) {
            const doneItem = {
              id: messageItem.id,
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: messageItem.text, annotations: [] }],
            };
            completedOutput.push({ index: messageItem.outputIndex, item: doneItem });
            if (streamMode) {
              writeEvent('response.output_text.done', {
                item_id: messageItem.id,
                output_index: messageItem.outputIndex,
                content_index: 0,
                text: messageItem.text,
              });
              writeEvent('response.content_part.done', {
                item_id: messageItem.id,
                output_index: messageItem.outputIndex,
                content_index: 0,
                part: { type: 'output_text', text: messageItem.text, annotations: [] },
              });
              writeEvent('response.output_item.done', {
                output_index: messageItem.outputIndex,
                item: doneItem,
              });
            }
          }

          for (const slot of toolCallItems.values()) {
            const finalArgs = slot.args || '{}';
            const doneItem = {
              id: slot.itemId,
              type: 'function_call',
              call_id: slot.callId,
              name: slot.name,
              arguments: finalArgs,
              status: 'completed',
            };
            completedOutput.push({ index: slot.outputIndex, item: doneItem });
            if (streamMode) {
              writeEvent('response.function_call_arguments.done', {
                item_id: slot.itemId,
                output_index: slot.outputIndex,
                arguments: finalArgs,
              });
              writeEvent('response.output_item.done', {
                output_index: slot.outputIndex,
                item: doneItem,
              });
            }
          }

          completedOutput.sort((a, b) => a.index - b.index);
          const outputItems = completedOutput.map((e) => e.item);

          if (streamMode) {
            ensureStreamStarted();
            writeEvent('response.completed', {
              response: makeResponseObj('completed', outputItems, lastUsage),
            });
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
          } else {
            sendJson(res, 200, {
              ...makeResponseObj('completed', outputItems, lastUsage),
              output_text: messageItem?.text || '',
            });
          }
          const finishReason = mapFinishReason(finishKind, toolCallItems.size > 0);
          attemptStatus = 'succeeded';
          return {
            succeeded: true,
            usage: lastRawUsage,
            ttfbMs: firstChunkAt > 0 ? Math.max(0, firstChunkAt - attemptStartedAt) : null,
            finishReason: finishReason || '',
            httpStatus: responseMeta.httpStatus || 200,
            requestId: responseMeta.requestId || '',
            wireApi: responseMeta.wireApi || effectiveProv.wireApi || 'responses',
            outputChars: (messageItem?.text?.length || 0) + (reasoningItem?.text?.length || 0),
          };
        } catch (err) {
          const respOutputChars =
            (messageItem?.text?.length || 0) + (reasoningItem?.text?.length || 0);
          if (headersSentObj.value || res.headersSent) {
            const redactedStreamErr = safeShortMessage(err?.message || 'Stream interrupted', secrets, 240);
            if (streamMode && !res.writableEnded && !res.destroyed) {
              ensureSseHeaders();
              writeEvent('error', {
                error: {
                  message: redactedStreamErr,
                  type: 'server_error',
                  code: err?.code || 'stream_error',
                },
              });
              res.end();
            } else if (!res.headersSent) {
              sendJson(res, 502, {
                error: {
                  message: redactedStreamErr,
                  type: 'server_error',
                  code: err?.code || 'stream_error',
                },
              });
            }
            const termTtfbMs = firstChunkAt ? Math.max(1, firstChunkAt - attemptStartedAt) : null;
            return {
              terminal: true,
              usage: lastRawUsage,
              aborted: Boolean(ac.signal.aborted || err?.code === 'ABORTED'),
              error: safeShortMessage(err?.message || 'Stream interrupted', secrets, 140),
              httpStatus: responseMeta.httpStatus || (Number.isInteger(err?.status) ? err.status : null),
              requestId: responseMeta.requestId || '',
              wireApi: responseMeta.wireApi || effectiveProv.wireApi || '',
              ttfbMs: termTtfbMs,
              outputChars: respOutputChars,
              err,
            };
          }
          if (err && typeof err === 'object') {
            if (lastRawUsage) err._attemptUsage = lastRawUsage;
            err._responseMeta = responseMeta;
            err._ttfbMs = firstChunkAt ? Math.max(1, firstChunkAt - attemptStartedAt) : null;
            err._outputChars = respOutputChars;
          }
          throw err;
        } finally {
          if (lastRawUsage && typeof this.service?.store?.recordChatTokenUsage === 'function') {
            void this.service.store
              .recordChatTokenUsage({
                id: `${responseId}_${cand.providerId || effectiveProv?.id || 'gw'}`,
                ts: Date.now(),
                sessionId: requestSessionId,
                providerId: cand.providerId || effectiveProv?.id || '',
                model: cand.model || requestedModel,
                durationMs: Math.max(1, Date.now() - attemptStartedAt),
                usage: lastRawUsage,
                status: attemptStatus,
              })
              .catch(() => {});
          }
        }
      },
    });
  }
}
