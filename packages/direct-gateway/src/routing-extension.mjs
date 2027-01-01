/**
 * Shared decoupled routing extension for non-AGY platforms supporting
 * independent Detail Planning & Implementation (`workflowEnabled`) and
 * Direct Main-Chat Model Integration (`directModelEnabled`) switches.
 *
 * Strictly kept outside `packages/core/`, `packages/ui/`, and `adapters/agy/`
 * to preserve Redline A1 (zero main-chat takeover in Antigravity).
 */

import { buildChatTokenEvent, normalizeTokenUsage } from '#core/token-stats.mjs';
import { computeTokensPerSec, computeWastedUsage, normalizeTraceUsage, sanitizeRequestId } from '#core/shared/trace-metrics.mjs';

const MAX_CHAT_TRACE_ATTEMPTS = 20;

function sanitizeChatTraceText(raw, maxLen = 160) {
  const s = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function sanitizeChatSessionId(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, '').trim().slice(0, 128);
}

function toIsoStringOrNow(raw, fallbackMs = Date.now()) {
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  } else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

/**
 * Compute strictly numeric request structure counts from normalized wire options.
 * Never retains message text, system prompts, or tool schemas.
 */
export function estimateWirePromptStats(wireOptions) {
  if (!wireOptions || typeof wireOptions !== 'object') {
    return { messageCount: 0, toolCount: 0, promptChars: 0 };
  }
  const messages = Array.isArray(wireOptions.messages) ? wireOptions.messages : [];
  const tools = Array.isArray(wireOptions.tools) ? wireOptions.tools : [];
  let promptChars = 0;
  if (typeof wireOptions.system === 'string') promptChars += wireOptions.system.length;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (typeof m.content === 'string') {
      promptChars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part === 'string') promptChars += part.length;
        else if (part && typeof part.text === 'string') promptChars += part.text.length;
      }
    }
  }
  return {
    messageCount: messages.length,
    toolCount: tools.length,
    promptChars,
  };
}

/**
 * Build a sanitized main-chat execution trace record (`stage: 'chat'`).
 * Stores ONLY operational metadata — never raw user prompts or assistant text.
 */
export function buildChatRunRecord({
  id = '',
  startedAt = null,
  completedAt = null,
  durationMs = 0,
  sessionId = '',
  status = 'succeeded',
  attempts = [],
  winnerProviderId = '',
  winnerModel = '',
  usage = null,
  wastedUsage = null,
  ttfbMs = null,
  tokensPerSec = null,
  finishReason = '',
  messageCount = null,
  toolCount = null,
  promptChars = null,
  outputChars = null,
  outputTruncated = false,
  error = '',
  pluginVersion = '',
  hostSurface = '',
} = {}) {
  const nowMs = Date.now();
  const safeCompletedAt = toIsoStringOrNow(completedAt, nowMs);
  const completedMs = Date.parse(safeCompletedAt) || nowMs;
  const safeDur = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0 ? Math.round(Number(durationMs)) : 0;
  const safeStartedAt = toIsoStringOrNow(startedAt, Math.max(0, completedMs - safeDur));
  const safeStatus = status === 'failed' || status === 'aborted' ? status : 'succeeded';
  const safeSessionId = sanitizeChatSessionId(sessionId);
  const safeId = sanitizeChatTraceText(id, 96).replace(/\s+/gu, '_') || `chat_${completedMs}_${makeShortId()}`;

  const safeAttempts = (Array.isArray(attempts) ? attempts : [])
    .filter((a) => a && typeof a === 'object')
    .slice(0, MAX_CHAT_TRACE_ATTEMPTS)
    .map((a) => {
      const aDur = Number.isFinite(Number(a.durationMs)) && Number(a.durationMs) >= 0 ? Math.round(Number(a.durationMs)) : 0;
      const aTtfb = a.ttfbMs !== null && a.ttfbMs !== undefined && Number.isFinite(Number(a.ttfbMs)) && Number(a.ttfbMs) >= 0
        ? Math.round(Number(a.ttfbMs))
        : null;
      const aUsage = normalizeTraceUsage(a.usage);
      const aTps =
        a.tokensPerSec !== null && a.tokensPerSec !== undefined && Number.isFinite(Number(a.tokensPerSec)) && Number(a.tokensPerSec) > 0
          ? Number(a.tokensPerSec)
          : computeTokensPerSec({ outputTokens: aUsage?.output_tokens, durationMs: aDur, ttfbMs: aTtfb });
      const aReqId = sanitizeRequestId(a.requestId);
      const aKeySlot = Number.isInteger(Number(a.keySlot)) && Number(a.keySlot) > 0 ? Number(a.keySlot) : null;
      const aCooldownSec = Number.isFinite(Number(a.cooldownTriggeredSec)) && Number(a.cooldownTriggeredSec) > 0
        ? Math.round(Number(a.cooldownTriggeredSec))
        : null;
      const aHttp = Number.isInteger(Number(a.httpStatus)) && Number(a.httpStatus) >= 100 ? Number(a.httpStatus) : null;
      return {
        providerId: sanitizeChatTraceText(a.providerId, 64),
        model: sanitizeChatTraceText(a.model, 120),
        runner: sanitizeChatTraceText(a.runner, 32),
        outcome: sanitizeChatTraceText(a.outcome, 32) || 'failed',
        ...(a.failureKind ? { failureKind: sanitizeChatTraceText(a.failureKind, 48) } : {}),
        durationMs: aDur,
        ...(aTtfb !== null ? { ttfbMs: aTtfb } : {}),
        ...(aTps !== null ? { tokensPerSec: aTps } : {}),
        ...(a.wireApi ? { wireApi: sanitizeChatTraceText(a.wireApi, 24) } : {}),
        ...(a.protocolFallback ? { protocolFallback: true } : {}),
        ...(a.effort ? { effort: sanitizeChatTraceText(a.effort, 24) } : {}),
        ...(a.finishReason ? { finishReason: sanitizeChatTraceText(a.finishReason, 32) } : {}),
        ...(aHttp !== null ? { httpStatus: aHttp } : {}),
        ...(aReqId ? { requestId: aReqId } : {}),
        ...(aKeySlot !== null ? { keySlot: aKeySlot } : {}),
        ...(aCooldownSec !== null ? { cooldownTriggeredSec: aCooldownSec } : {}),
        ...(aUsage ? { usage: aUsage } : {}),
        ...(a.error ? { error: sanitizeChatTraceText(a.error, 160) } : {}),
      };
    });

  const normUsage = normalizeTokenUsage(usage);
  const safeUsage = normUsage.hasUsage
    ? {
        input_tokens: normUsage.inputTokens,
        output_tokens: normUsage.outputTokens,
        ...(normUsage.cacheReadTokens > 0 ? { cache_read_input_tokens: normUsage.cacheReadTokens } : {}),
        ...(normUsage.cacheWriteTokens > 0 ? { cache_creation_input_tokens: normUsage.cacheWriteTokens } : {}),
        ...(normUsage.reasoningTokens > 0 ? { reasoning_tokens: normUsage.reasoningTokens } : {}),
      }
    : null;

  const computedWasted = wastedUsage || computeWastedUsage(safeAttempts);
  const winnerAttempt = safeAttempts.find((a) => a.outcome === 'succeeded') || null;
  const safeTtfbMs =
    ttfbMs !== null && ttfbMs !== undefined && Number.isFinite(Number(ttfbMs)) && Number(ttfbMs) >= 0
      ? Math.round(Number(ttfbMs))
      : winnerAttempt?.ttfbMs ?? null;
  const safeTps =
    tokensPerSec !== null && tokensPerSec !== undefined && Number.isFinite(Number(tokensPerSec)) && Number(tokensPerSec) > 0
      ? Number(tokensPerSec)
      : winnerAttempt?.tokensPerSec ??
        computeTokensPerSec({ outputTokens: normUsage.outputTokens, durationMs: safeDur, ttfbMs: safeTtfbMs });
  const safeFinish = sanitizeChatTraceText(finishReason || winnerAttempt?.finishReason || '', 32);
  const safeMsgCount = Number.isInteger(Number(messageCount)) && Number(messageCount) >= 0 ? Number(messageCount) : null;
  const safeToolCount = Number.isInteger(Number(toolCount)) && Number(toolCount) >= 0 ? Number(toolCount) : null;
  const safePromptChars = Number.isFinite(Number(promptChars)) && Number(promptChars) > 0 ? Math.round(Number(promptChars)) : null;
  const safeOutputChars = Number.isFinite(Number(outputChars)) && Number(outputChars) > 0 ? Math.round(Number(outputChars)) : null;
  const safeTruncated = Boolean(outputTruncated || safeFinish === 'length');

  const safeError = sanitizeChatTraceText(error, 240);
  const safeVersion = sanitizeChatTraceText(pluginVersion, 32);
  const safeSurface = sanitizeChatTraceText(hostSurface, 32);

  return {
    id: safeId,
    stage: 'chat',
    mode: 'serial',
    status: safeStatus,
    startedAt: safeStartedAt,
    completedAt: safeCompletedAt,
    durationMs: safeDur,
    ...(safeTtfbMs !== null ? { ttfbMs: safeTtfbMs } : {}),
    ...(safeTps !== null ? { tokensPerSec: safeTps } : {}),
    ...(safeFinish ? { finishReason: safeFinish } : {}),
    ...(safeMsgCount !== null ? { messageCount: safeMsgCount } : {}),
    ...(safeToolCount !== null ? { toolCount: safeToolCount } : {}),
    ...(safePromptChars !== null ? { promptChars: safePromptChars } : {}),
    ...(safeOutputChars !== null ? { outputChars: safeOutputChars } : {}),
    ...(safeTruncated ? { outputTruncated: true } : {}),
    attempts: safeAttempts,
    winnerProviderId: sanitizeChatTraceText(winnerProviderId, 64) || null,
    winnerModel: sanitizeChatTraceText(winnerModel, 120) || null,
    usage: safeUsage,
    ...(computedWasted ? { wastedUsage: computedWasted } : {}),
    changedFiles: [],
    ...(safeSessionId ? { sessionId: safeSessionId, conversationId: safeSessionId } : {}),
    ...(safeError ? { error: safeError } : {}),
    ...(safeVersion ? { pluginVersion: safeVersion } : {}),
    ...(safeSurface ? { hostSurface: safeSurface } : {}),
  };
}

function makeShortId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID().slice(0, 8);
    }
  } catch {
    // fallback below
  }
  return Math.random().toString(36).slice(2, 10);
}

/**
 * Determine whether direct main-chat model integration is enabled.
 * Falls back cleanly to legacy `workflowEnabled === false` for older configs
 * that have not yet persisted `directModelEnabled`.
 */
export function isDirectModelActive(config) {
  if (typeof config?.routing?.directModelEnabled === 'boolean') {
    return config.routing.directModelEnabled;
  }
  return config?.routing?.workflowEnabled === false;
}

/**
 * Build a `#core/store.mjs` `routingExtension` supporting orthogonal
 * `workflowEnabled`, `directModelEnabled`, and `routing.direct` failover queue.
 */
export function createDirectRoutingExtension({ defaultDirectSlot = null } = {}) {
  const cloneDefaultSlot = () =>
    defaultDirectSlot && typeof defaultDirectSlot === 'object' ? [{ ...defaultDirectSlot }] : [];

  return {
    defaults: () => ({
      workflowEnabled: true,
      directModelEnabled: false,
      direct: cloneDefaultSlot(),
    }),
    merge: (outRouting, incomingRouting) => {
      if (typeof incomingRouting.workflowEnabled === 'boolean') {
        outRouting.workflowEnabled = incomingRouting.workflowEnabled;
      } else if (typeof outRouting.workflowEnabled !== 'boolean') {
        outRouting.workflowEnabled = true;
      }

      if (typeof incomingRouting.directModelEnabled === 'boolean') {
        outRouting.directModelEnabled = incomingRouting.directModelEnabled;
      } else if (
        !incomingRouting._isPatch &&
        incomingRouting.workflowEnabled === false &&
        !('directModelEnabled' in incomingRouting)
      ) {
        // Legacy migration: configs saved before dual-switch decoupling used
        // `workflowEnabled: false` to enable direct main-chat model failover.
        outRouting.directModelEnabled = true;
      } else if (typeof outRouting.directModelEnabled !== 'boolean') {
        outRouting.directModelEnabled = false;
      }
    },
    finalizeMerged: (outRouting, incomingRouting) => {
      // Migrate older configs lacking `routing.direct` by cloning `routing.plan` priorities.
      if (!Array.isArray(incomingRouting.direct)) {
        if (
          Array.isArray(outRouting.plan) &&
          outRouting.plan.length > 0 &&
          !incomingRouting._preserveDirect
        ) {
          outRouting.direct = outRouting.plan.map((item) => ({
            ...item,
            id:
              item.id && item.id.startsWith('direct-')
                ? item.id
                : `direct-${item.id || makeShortId()}`,
          }));
        } else if (!Array.isArray(outRouting.direct)) {
          outRouting.direct = cloneDefaultSlot();
        }
      }
    },
    validatePatch: (routingPatch) => {
      if (
        'workflowEnabled' in routingPatch &&
        routingPatch.workflowEnabled !== undefined &&
        typeof routingPatch.workflowEnabled !== 'boolean'
      ) {
        throw new Error('配置参数错误');
      }
      if (
        'directModelEnabled' in routingPatch &&
        routingPatch.directModelEnabled !== undefined &&
        typeof routingPatch.directModelEnabled !== 'boolean'
      ) {
        throw new Error('配置参数错误');
      }
      if (
        'direct' in routingPatch &&
        routingPatch.direct !== undefined &&
        !Array.isArray(routingPatch.direct)
      ) {
        throw new Error('配置参数错误');
      }
    },
    preparePatch: (routingPatch) =>
      routingPatch && typeof routingPatch === 'object' && !Array.isArray(routingPatch)
        ? { ...routingPatch, _preserveDirect: !('direct' in routingPatch), _isPatch: true }
        : routingPatch,
    afterMerge: (routing) => {
      if (routing && typeof routing === 'object') {
        delete routing._preserveDirect;
        delete routing._isPatch;
      }
    },
    validateBackup: (cfg, paramErr) => {
      if (
        cfg.routing?.workflowEnabled !== undefined &&
        typeof cfg.routing.workflowEnabled !== 'boolean'
      ) {
        throw paramErr();
      }
      if (
        cfg.routing?.directModelEnabled !== undefined &&
        typeof cfg.routing.directModelEnabled !== 'boolean'
      ) {
        throw paramErr();
      }
    },
    attachMethods: (proto) => {
      if (!proto || typeof proto !== 'object') return;
      if (typeof proto.recordChatTokenUsage !== 'function') {
        proto.recordChatTokenUsage = async function recordChatTokenUsage(params) {
          const ev = buildChatTokenEvent(params);
          if (!ev) return { added: false };
          return this.recordTokenUsageEvent(ev);
        };
      }
      if (typeof proto.recordChatRun !== 'function') {
        proto.recordChatRun = async function recordChatRun(params) {
          const rec = buildChatRunRecord({
            ...params,
            pluginVersion: params?.pluginVersion || this.defaultPluginVersion || '',
          });
          await this.appendRun(rec, { skipTokenStats: true });
          return rec;
        };
      }
    },
  };
}
