/**
 * Browser-safe telemetry & trace metric helpers shared across Node core,
 * gateway adapters, diagnostics, and console UI bundles.
 *
 * Strictly zero `node:*` imports and zero side effects.
 */

const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/gu;
const SECRET_FRAGMENT_RE = /(?:sk-(?:proj-|ant-|or-|live-|test-)?[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=%-]{8,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[A-Za-z0-9._-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|oc_sk_[A-Za-z0-9._-]{10,}|xai-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{16,})/giu;

function toNonNegInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/**
 * Normalize token usage objects from OpenAI Chat/Responses, Anthropic, Gemini,
 * and CLI runners into the canonical 5-field trace usage shape.
 */
export function normalizeTraceUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hasAny =
    raw.input_tokens !== undefined ||
    raw.prompt_tokens !== undefined ||
    raw.inputTokens !== undefined ||
    raw.output_tokens !== undefined ||
    raw.completion_tokens !== undefined ||
    raw.outputTokens !== undefined ||
    raw.cache_read_input_tokens !== undefined ||
    raw.cache_read_tokens !== undefined ||
    raw.cached_input_tokens !== undefined ||
    raw.cached_tokens !== undefined ||
    raw.cacheReadTokens !== undefined ||
    raw.prompt_tokens_details?.cached_tokens !== undefined ||
    raw.input_tokens_details?.cached_tokens !== undefined ||
    raw.cache_creation_input_tokens !== undefined ||
    raw.cache_write_input_tokens !== undefined ||
    raw.cacheWriteTokens !== undefined ||
    raw.prompt_tokens_details?.cache_creation_tokens !== undefined ||
    raw.reasoning_tokens !== undefined ||
    raw.reasoning_output_tokens !== undefined ||
    raw.thinking_tokens !== undefined ||
    raw.reasoningTokens !== undefined ||
    raw.completion_tokens_details?.reasoning_tokens !== undefined ||
    raw.output_tokens_details?.reasoning_tokens !== undefined;
  if (!hasAny) return null;

  const input = toNonNegInt(raw.input_tokens ?? raw.prompt_tokens ?? raw.inputTokens);
  const output = toNonNegInt(raw.output_tokens ?? raw.completion_tokens ?? raw.outputTokens);
  const cacheRead = toNonNegInt(
    raw.cache_read_input_tokens ??
      raw.cache_read_tokens ??
      raw.cached_input_tokens ??
      raw.cached_tokens ??
      raw.cacheReadTokens ??
      raw.prompt_tokens_details?.cached_tokens ??
      raw.input_tokens_details?.cached_tokens,
  );
  const cacheWrite = toNonNegInt(
    raw.cache_creation_input_tokens ??
      raw.cache_write_input_tokens ??
      raw.cacheWriteTokens ??
      raw.prompt_tokens_details?.cache_creation_tokens,
  );
  const reasoning = toNonNegInt(
    raw.reasoning_tokens ??
      raw.reasoning_output_tokens ??
      raw.thinking_tokens ??
      raw.reasoningTokens ??
      raw.completion_tokens_details?.reasoning_tokens ??
      raw.output_tokens_details?.reasoning_tokens,
  );

  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    reasoning_tokens: reasoning,
  };
}

/**
 * Compute output generation throughput in tokens/sec (1 decimal place).
 * Subtracts TTFB when available and strictly positive so steady-state decode
 * speed isn't distorted by queue/thinking wait time.
 */
export function computeTokensPerSec({ outputTokens = 0, durationMs = 0, ttfbMs = null } = {}) {
  const out = Number(outputTokens);
  const dur = Number(durationMs);
  if (!Number.isFinite(out) || out <= 0 || !Number.isFinite(dur) || dur <= 0) return null;
  let genMs = dur;
  const ttfb = Number(ttfbMs);
  if (ttfbMs !== null && ttfbMs !== undefined && Number.isFinite(ttfb) && ttfb > 0 && ttfb < dur) {
    genMs = dur - ttfb;
  }
  if (genMs <= 0) return null;
  const tps = (out * 1000) / genMs;
  if (!Number.isFinite(tps) || tps <= 0) return null;
  return Math.round(tps * 10) / 10;
}

/**
 * Compute prompt cache hit ratio in [0, 1]. Returns null when inputTokens <= 0.
 */
export function computeCacheHitRate({ inputTokens = 0, cacheReadTokens = 0 } = {}) {
  const input = Number(inputTokens);
  const read = Number(cacheReadTokens);
  if (!Number.isFinite(input) || input <= 0 || !Number.isFinite(read) || read <= 0) {
    return Number.isFinite(input) && input > 0 ? 0 : null;
  }
  const ratio = Math.min(1, Math.max(0, read / input));
  return Math.round(ratio * 10000) / 10000;
}

/**
 * Compute reasoning/thinking token share of output tokens in [0, 1].
 */
export function computeReasoningRatio({ outputTokens = 0, reasoningTokens = 0 } = {}) {
  const output = Number(outputTokens);
  const reasoning = Number(reasoningTokens);
  if (!Number.isFinite(output) || output <= 0 || !Number.isFinite(reasoning) || reasoning <= 0) {
    return Number.isFinite(output) && output > 0 ? 0 : null;
  }
  const ratio = Math.min(1, Math.max(0, reasoning / output));
  return Math.round(ratio * 10000) / 10000;
}

/**
 * Aggregate token usage spent on non-winning attempts (retries, failovers,
 * timeouts, aborts, and race/ensemble losers).
 */
export function computeWastedUsage(attempts, winnerAttemptIndex = -1) {
  if (!Array.isArray(attempts) || attempts.length === 0) return null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let wastedAttempts = 0;

  for (let i = 0; i < attempts.length; i++) {
    const a = attempts[i];
    if (!a || typeof a !== 'object') continue;
    const isWinner =
      (winnerAttemptIndex >= 0 && i === winnerAttemptIndex) ||
      (winnerAttemptIndex < 0 && a.outcome === 'succeeded');
    if (isWinner) continue;
    const u = normalizeTraceUsage(a.usage);
    if (!u) continue;
    const total = u.input_tokens + u.output_tokens;
    if (total <= 0 && u.cache_read_input_tokens <= 0 && u.reasoning_tokens <= 0) continue;
    inputTokens += u.input_tokens;
    outputTokens += u.output_tokens;
    cacheReadTokens += u.cache_read_input_tokens;
    cacheWriteTokens += u.cache_creation_input_tokens;
    reasoningTokens += u.reasoning_tokens;
    wastedAttempts++;
  }

  const totalTokens = inputTokens + outputTokens;
  if (wastedAttempts === 0 || (totalTokens <= 0 && cacheReadTokens <= 0 && reasoningTokens <= 0)) {
    return null;
  }
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    cache_read_input_tokens: cacheReadTokens,
    cache_creation_input_tokens: cacheWriteTokens,
    reasoning_tokens: reasoningTokens,
    wastedAttempts,
  };
}

/**
 * Sanitize upstream request IDs (e.g. `x-request-id`, `openai-request-id`)
 * by stripping control chars and secret fragments, capped at 96 characters.
 */
export function sanitizeRequestId(raw) {
  if (typeof raw !== 'string') return '';
  const spacedCtrl = raw.replace(CTRL_RE, ' ').trim();
  if (!spacedCtrl) return '';
  if (SECRET_FRAGMENT_RE.test(spacedCtrl)) {
    SECRET_FRAGMENT_RE.lastIndex = 0;
    return '[redacted]';
  }
  SECRET_FRAGMENT_RE.lastIndex = 0;
  const s = raw.replace(CTRL_RE, '').replace(/\s+/gu, '').trim();
  if (!s) return '';
  if (SECRET_FRAGMENT_RE.test(s)) {
    SECRET_FRAGMENT_RE.lastIndex = 0;
    return '[redacted]';
  }
  SECRET_FRAGMENT_RE.lastIndex = 0;
  return s.length > 96 ? s.slice(0, 96) : s;
}

function sanitizeTraceEnum(raw, maxLen = 48) {
  return String(raw ?? '')
    .replace(CTRL_RE, ' ')
    .replace(/\s+/gu, '_')
    .trim()
    .slice(0, maxLen);
}

function sanitizeTraceShort(raw, maxLen = 160) {
  const s = String(raw ?? '').replace(CTRL_RE, ' ').replace(/\s+/gu, ' ').trim();
  if (!s) return '';
  if (SECRET_FRAGMENT_RE.test(s)) {
    SECRET_FRAGMENT_RE.lastIndex = 0;
    return '[redacted]';
  }
  SECRET_FRAGMENT_RE.lastIndex = 0;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

/**
 * Build a metadata-only Google Colab scheduling trace record (`stage: 'colab'`).
 * Never stores user Python code, stdout, Drive file contents, or secrets.
 */
export function buildColabTraceRecord({
  action = 'colab_op',
  status = 'succeeded',
  startedAt = null,
  completedAt = null,
  durationMs = 0,
  requestedAccelerator = '',
  effectiveAccelerator = '',
  stepDownApplied = false,
  error = '',
  pluginVersion = '',
  hostSurface = '',
} = {}) {
  const nowMs = Date.now();
  const safeCompletedAt = completedAt || new Date(nowMs).toISOString();
  const safeDur = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0 ? Math.round(Number(durationMs)) : 0;
  const safeStartedAt = startedAt || new Date(Math.max(0, nowMs - safeDur)).toISOString();
  const safeStatus = status === 'failed' || status === 'aborted' ? status : 'succeeded';
  const safeAction = sanitizeTraceEnum(action, 40) || 'colab_op';
  const reqAcc = sanitizeTraceEnum(requestedAccelerator, 24);
  const effAcc = sanitizeTraceEnum(effectiveAccelerator || requestedAccelerator, 24);
  const safeErr = sanitizeTraceShort(error, 160);
  const safeVer = sanitizeTraceShort(pluginVersion, 32);
  const safeSurface = sanitizeTraceShort(hostSurface, 32);
  const id = `colab_${safeAction}_${nowMs}_${Math.random().toString(36).slice(2, 8)}`;

  return {
    id,
    stage: 'colab',
    mode: safeAction,
    status: safeStatus,
    startedAt: safeStartedAt,
    completedAt: safeCompletedAt,
    durationMs: safeDur,
    taskTitle: `Colab: ${safeAction}`,
    colabMeta: {
      action: safeAction,
      ...(reqAcc ? { requestedAccelerator: reqAcc } : {}),
      ...(effAcc ? { effectiveAccelerator: effAcc } : {}),
      stepDownApplied: Boolean(stepDownApplied),
    },
    attempts: [
      {
        providerId: 'colab',
        model: effAcc || reqAcc || 'colab',
        runner: 'colab',
        outcome: safeStatus,
        durationMs: safeDur,
        ...(safeErr ? { error: safeErr } : {}),
      },
    ],
    changedFiles: [],
    ...(safeErr ? { error: safeErr } : {}),
    ...(safeVer ? { pluginVersion: safeVer } : {}),
    ...(safeSurface ? { hostSurface: safeSurface } : {}),
  };
}

/**
 * Build a metadata-only policy / backoff / pre-flight skip trace record (`stage: 'policy'`).
 * Never stores user prompts, assistant text, or secrets.
 */
export function buildPolicyTraceRecord({
  reason = 'policy_event',
  stage = '',
  status = 'aborted',
  sessionId = '',
  presetId = '',
  presetName = '',
  detail = '',
  pluginVersion = '',
  hostSurface = '',
} = {}) {
  const nowMs = Date.now();
  const iso = new Date(nowMs).toISOString();
  const safeReason = sanitizeTraceEnum(reason, 48) || 'policy_event';
  const safeStatus = status === 'succeeded' || status === 'failed' ? status : 'aborted';
  const safeSessionId = String(sessionId ?? '').replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, '').trim().slice(0, 128);
  const safePresetId = sanitizeTraceEnum(presetId, 64);
  const safePresetName = sanitizeTraceShort(presetName, 60);
  const safeDetail = sanitizeTraceShort(detail, 160);
  const safeStage = sanitizeTraceEnum(stage, 24);
  const safeVer = sanitizeTraceShort(pluginVersion, 32);
  const safeSurface = sanitizeTraceShort(hostSurface, 32);
  const id = `policy_${safeReason}_${nowMs}_${Math.random().toString(36).slice(2, 8)}`;

  return {
    id,
    stage: 'policy',
    mode: safeReason,
    status: safeStatus,
    startedAt: iso,
    completedAt: iso,
    durationMs: 0,
    policyReason: safeReason,
    taskTitle: safeStage ? `${safeReason} (${safeStage})` : safeReason,
    attempts: [],
    changedFiles: [],
    ...(safePresetId ? { presetId: safePresetId } : {}),
    ...(safePresetName ? { presetName: safePresetName } : {}),
    ...(safeSessionId ? { sessionId: safeSessionId, conversationId: safeSessionId } : {}),
    ...(safeDetail ? { error: safeDetail } : {}),
    ...(safeVer ? { pluginVersion: safeVer } : {}),
    ...(safeSurface ? { hostSurface: safeSurface } : {}),
  };
}
