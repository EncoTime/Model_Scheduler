/**
 * Native DeepSeek Harness `LlmAdapter` for Model Scheduler (DeepSeek Harness adapter).
 * Active whenever Direct Main-Chat Model Integration (`config.routing.directModelEnabled`,
 * or legacy `config.routing.workflowEnabled === false`) is enabled:
 *   - Surfaces `auto` ("Auto Failover") and all configured third-party models in DSH's composer dropdown.
 *   - Rotates healthy API keys per provider and automatically fails over across models/providers
 *     on 429 / 401 / 403 / 5xx / quota exhaustion / network errors before any output chunk is emitted.
 *   - Delegates `dsh` slots cleanly to DSH's built-in DeepSeek route (`deepseek-account` / `deepseek-api-key`).
 */

import { classifyFailure, FAILURE_KINDS } from '#core/failures.mjs';
import { estimateWirePromptStats, isDirectModelActive } from '#direct-gateway/routing-extension.mjs';
import { getDshAttributionHeaders, streamWireProvider } from '#dsh/llm-stream.mjs';
import {
  getAlternatePackyEndpoint,
  getKeyEffectivePackyGroups,
  getPackyGroupCompliance,
  isUnifiedPackyProvider,
  resolvePackyGroupWireApi,
} from '#core/packycode.mjs';
import { safeShortMessage } from '#core/redactor.mjs';
import { normalizeTokenUsage } from '#core/token-stats.mjs';
import { getEffectiveBaseUrl, resolveSlotCooldownModelKey } from '#dsh/store.mjs';

export const DIRECT_PROVIDER_ID = 'model-scheduler';
export const AUTO_FAILOVER_MODEL_ID = 'auto';
const NATIVE_DSH_ROUTES = ['deepseek-account', 'deepseek-api-key', 'deepseek-official'];

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;
const DEFAULT_SUBSCRIPTION_WAIT_TIMEOUT_MS = 45_000;

export const DIRECT_REASONING_EFFORTS = Object.freeze([
  Object.freeze({ id: 'off', name: 'Off' }),
  Object.freeze({ id: 'low', name: 'Low' }),
  Object.freeze({ id: 'medium', name: 'Medium' }),
  Object.freeze({ id: 'high', name: 'High' }),
  Object.freeze({ id: 'xhigh', name: 'XHigh' }),
  Object.freeze({ id: 'max', name: 'Max' }),
]);

const VALID_WIRE_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Normalize a DSH reasoning effort id (`off`..`max`) or slot effort (`none`..`max`)
 * for HTTP `applyThinkingParams()`.
 */
export function normalizeWireEffort(rawEffort) {
  const norm = String(rawEffort ?? '').trim().toLowerCase();
  if (!norm) return '';
  if (norm === 'off') return 'none';
  return VALID_WIRE_EFFORTS.has(norm) ? norm : '';
}

/**
 * Map a reasoning effort id to DeepSeek Harness native route vocabulary (`off` / `low` / `high` / `max`),
 * filtering against `supportedIds` when available so native calls never throw `UNSUPPORTED_REASONING_EFFORT`.
 */
export function mapEffortForNativeDsh(rawEffort, supportedIds = null) {
  const norm = String(rawEffort ?? '').trim().toLowerCase();
  if (!norm) return '';
  let mapped = '';
  if (norm === 'none' || norm === 'off') mapped = 'off';
  else if (norm === 'low') mapped = 'low';
  else if (norm === 'medium' || norm === 'high') mapped = 'high';
  else if (norm === 'xhigh' || norm === 'max') mapped = 'max';
  else return '';

  if (Array.isArray(supportedIds) && supportedIds.length > 0) {
    const allowed = new Set(supportedIds.map((id) => String(id).trim().toLowerCase()));
    if (allowed.has(mapped)) return mapped;
    // Graceful downgrade fallback within supported native levels (e.g. `max` -> `high` -> `low` -> `off`).
    const fallbackOrder = mapped === 'max'
      ? ['max', 'high', 'low', 'off']
      : mapped === 'high'
        ? ['high', 'max', 'low', 'off']
        : mapped === 'low'
          ? ['low', 'off']
          : ['off'];
    for (const candidate of fallbackOrder) {
      if (allowed.has(candidate)) return candidate;
    }
    return '';
  }
  return mapped;
}

const NO_RETRY_POLICY = Object.freeze({
  mode: 'normal',
  maxRetries: 0,
  retryableCodes: Object.freeze(['RATE_LIMIT']),
  initialDelayMs: 500,
  maxDelayMs: 1_000,
  jitterRatio: 0,
});

function ownProvider(providers, providerId) {
  if (!providers || typeof providers !== 'object' || typeof providerId !== 'string' || !providerId) return null;
  return Object.hasOwn(providers, providerId) ? providers[providerId] : null;
}

function extractUsageFromStreamChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return null;
  if (chunk.usage && typeof chunk.usage === 'object') return chunk.usage;
  if (
    chunk.type === 'usage' &&
    (chunk.inputTokens !== undefined ||
      chunk.outputTokens !== undefined ||
      chunk.input_tokens !== undefined ||
      chunk.output_tokens !== undefined ||
      chunk.prompt_tokens !== undefined ||
      chunk.completion_tokens !== undefined ||
      chunk.totalTokens !== undefined ||
      chunk.total_tokens !== undefined)
  ) {
    return chunk;
  }
  return null;
}

function splitModelRouteId(rawModelId) {
  const s = String(rawModelId ?? '').trim();
  if (!s || s === AUTO_FAILOVER_MODEL_ID) return null;
  const slash = s.indexOf('/');
  if (slash <= 0 || slash >= s.length - 1) return null;
  const head = s.slice(0, slash);
  const model = s.slice(slash + 1);
  const sep = head.indexOf('::');
  if (sep > 0 && sep < head.length - 2) {
    return {
      providerId: head.slice(0, sep),
      tokenGroup: head.slice(sep + 2).trim().toLowerCase(),
      model,
    };
  }
  return {
    providerId: head,
    tokenGroup: '',
    model,
  };
}

function isDirectCapableProvider(provider) {
  if (!provider || typeof provider !== 'object' || provider.enabled === false) return false;
  if (provider.cli === 'agy') return false;
  if (provider.cli === 'dsh') return true;
  if (provider.kind === 'payg' || provider.cli === 'opencode') return true;
  return false;
}

/**
 * Build the advertised DSH model catalog for `'model-scheduler'`.
 */
export function buildDirectModelCatalog(config = {}) {
  const providers = config?.providers && typeof config.providers === 'object' ? config.providers : {};
  const directSlots = Array.isArray(config?.routing?.direct) ? config.routing.direct : [];
  const enabledSlots = directSlots.filter((s) => s && typeof s === 'object' && s.enabled !== false && isDirectCapableProvider(ownProvider(providers, s.providerId)));

  const models = [];
  const seenIds = new Set();
  const queueRank = new Map();

  // 1. Virtual "Auto Failover" entry walking the failover queue top-to-bottom.
  const visibleSlots = enabledSlots.filter((s) => {
    const prov = ownProvider(providers, s.providerId);
    if (!prov) return false;
    const isUnifiedPacky = isUnifiedPackyProvider(prov);
    const effGroup = String(s.tokenGroup || prov.tokenGroup || '').trim().toLowerCase();
    if (isUnifiedPacky && !effGroup) return false;
    if (getPackyGroupCompliance(prov, getEffectiveBaseUrl(prov), { tokenGroupOverride: effGroup }).restricted) {
      return false;
    }
    return true;
  });
  if (visibleSlots.length > 0) {
    const chainDesc = visibleSlots
      .map((s, idx) => {
        const prov = ownProvider(providers, s.providerId);
        const name = s.label || prov?.name || s.providerId;
        const m = s.model || prov?.defaultModel || '';
        return `#${idx + 1} ${name}${m ? ` (${m})` : ''}`;
      })
      .join(' → ');
    models.push({
      provider: DIRECT_PROVIDER_ID,
      id: AUTO_FAILOVER_MODEL_ID,
      name: 'Auto Failover',
      description: `Model Scheduler failover queue: ${chainDesc}`,
      inputModalities: ['text'],
      badge: {
        text: { en: 'Auto Failover', zh: '自动故障转移' },
        tone: 'info',
      },
    });
    seenIds.add(AUTO_FAILOVER_MODEL_ID);
  }

  // 2. Explicit models from the direct failover queue (preserving priority rank badges).
  visibleSlots.forEach((slot, idx) => {
    const prov = ownProvider(providers, slot.providerId);
    const modelName = String(slot.model || prov?.defaultModel || '').trim();
    // Skip empty-model built-in dsh entries in individual list (DSH already lists its own native models).
    if (!modelName) return;
    const isUnifiedPacky = isUnifiedPackyProvider(prov);
    const effGroup = String(slot.tokenGroup || prov?.tokenGroup || '').trim().toLowerCase();
    if (isUnifiedPacky && !effGroup) return;
    if (getPackyGroupCompliance(prov, getEffectiveBaseUrl(prov), { tokenGroupOverride: effGroup }).restricted) return;
    const id = isUnifiedPacky ? `${slot.providerId}::${effGroup}/${modelName}` : `${slot.providerId}/${modelName}`;
    if (!queueRank.has(id)) queueRank.set(id, idx + 1);
    if (seenIds.has(id)) return;
    seenIds.add(id);
    const customLabel = slot.label && slot.label.toLowerCase() !== String(prov?.name || '').toLowerCase()
      ? slot.label
      : prov?.name || slot.providerId;
    const effWire = isUnifiedPacky ? resolvePackyGroupWireApi(effGroup) : prov?.wireApi || 'chat';
    models.push({
      provider: DIRECT_PROVIDER_ID,
      id,
      name: isUnifiedPacky ? `${modelName} · ${customLabel} (${effGroup})` : `${modelName} · ${customLabel}`,
      description: `${prov?.name || slot.providerId}${effGroup ? ` · ${effGroup}` : ''} (${effWire}) — queue #${idx + 1}`,
      inputModalities: ['text'],
      badge: {
        text: `#${idx + 1}`,
        tone: 'neutral',
      },
    });
  });

  // 3. Additional enabled models from third-party PAYG / OpenCode providers.
  for (const prov of Object.values(providers)) {
    if (!prov || typeof prov !== 'object' || prov.enabled === false) continue;
    if (prov.cli === 'dsh' || prov.cli === 'agy') continue;
    if (prov.kind === 'subscription' && prov.cli !== 'opencode') continue;
    if (isUnifiedPackyProvider(prov)) {
      if (prov.groupModels && typeof prov.groupModels === 'object') {
        for (const [grpId, gm] of Object.entries(prov.groupModels)) {
          const effGroup = String(grpId || '').trim().toLowerCase();
          if (!effGroup) continue;
          if (getPackyGroupCompliance(prov, getEffectiveBaseUrl(prov), { tokenGroupOverride: effGroup }).restricted) continue;
          const selected = Array.isArray(gm?.selectedModels) ? gm.selectedModels : [];
          const effWire = resolvePackyGroupWireApi(effGroup);
          for (const rawModel of selected) {
            const modelName = String(rawModel || '').trim();
            if (!modelName) continue;
            const id = `${prov.id}::${effGroup}/${modelName}`;
            if (seenIds.has(id)) continue;
            seenIds.add(id);
            models.push({
              provider: DIRECT_PROVIDER_ID,
              id,
              name: `${modelName} · ${prov.name || prov.id} (${effGroup})`,
              description: `${prov.name || prov.id} · ${effGroup} (${effWire})`,
              inputModalities: ['text'],
            });
          }
        }
      }
      continue;
    }
    if (getPackyGroupCompliance(prov, getEffectiveBaseUrl(prov)).restricted) continue;
    const selected = Array.isArray(prov.selectedModels) && prov.selectedModels.length > 0
      ? prov.selectedModels
      : prov.defaultModel
        ? [prov.defaultModel]
        : [];
    for (const rawModel of selected) {
      const modelName = String(rawModel || '').trim();
      if (!modelName) continue;
      const id = `${prov.id}/${modelName}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      models.push({
        provider: DIRECT_PROVIDER_ID,
        id,
        name: `${modelName} · ${prov.name || prov.id}`,
        description: `${prov.name || prov.id} (${prov.wireApi || 'chat'})`,
        inputModalities: ['text'],
      });
    }
  }

  return models;
}

/**
 * Resolve the ordered failover candidate list for an incoming composer model selection.
 */
export function resolveDirectFailoverChain(modelId, config = {}) {
  const providers = config?.providers && typeof config.providers === 'object' ? config.providers : {};
  const directSlots = Array.isArray(config?.routing?.direct) ? config.routing.direct : [];
  const chain = [];
  const seen = new Set();

  const pushCandidate = (providerId, model, label, effort = '', quotaGroup = '', tokenGroup = '') => {
    const prov = ownProvider(providers, providerId);
    if (!isDirectCapableProvider(prov)) return;
    const resolvedModel = String(model || prov.defaultModel || '').trim();
    const normGroup = String(tokenGroup || '').trim().toLowerCase();
    const dedupeKey = `${providerId}::${normGroup}::${resolvedModel.toLowerCase()}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    chain.push({
      providerId,
      model: resolvedModel,
      label: String(label || prov.name || providerId),
      effort: String(effort || ''),
      quotaGroup: String(quotaGroup || ''),
      tokenGroup: normGroup,
    });
  };

  const explicit = splitModelRouteId(modelId);
  if (explicit) {
    const prov = ownProvider(providers, explicit.providerId);
    const normExplicitGroup = String(explicit.tokenGroup || '').trim().toLowerCase();
    const normExplicitModel = String(explicit.model || prov?.defaultModel || '').trim().toLowerCase();
    const matchedSlot = directSlots.find((s) => {
      if (!s || typeof s !== 'object' || s.enabled === false) return false;
      if (s.providerId !== explicit.providerId) return false;
      const slotGroup = String(s.tokenGroup || '').trim().toLowerCase();
      const slotModel = String(s.model || prov?.defaultModel || '').trim().toLowerCase();
      return slotGroup === normExplicitGroup && slotModel === normExplicitModel;
    });
    pushCandidate(
      explicit.providerId,
      explicit.model,
      matchedSlot?.label || prov?.name || explicit.providerId,
      matchedSlot?.effort || '',
      matchedSlot?.quotaGroup || '',
      explicit.tokenGroup || '',
    );
  }

  for (const slot of directSlots) {
    if (!slot || typeof slot !== 'object' || slot.enabled === false) continue;
    pushCandidate(slot.providerId, slot.model, slot.label, slot.effort, slot.quotaGroup, slot.tokenGroup || '');
  }

  return chain;
}

function findNativeDshRoute(llm) {
  if (!llm || typeof llm.listProviders !== 'function') return '';
  let list = [];
  try {
    list = llm.listProviders() || [];
  } catch {
    return '';
  }
  const available = new Set(list.map((p) => String(p?.id || '')).filter((id) => id && id !== DIRECT_PROVIDER_ID));
  for (const candidate of NATIVE_DSH_ROUTES) {
    if (available.has(candidate)) return candidate;
  }
  return '';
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

function toFailureObject(message, code = 'PROVIDER_ERROR', { status, providerRetryAfterMs, secrets = [] } = {}) {
  const safe = safeShortMessage(String(message || 'All configured models failed.'), secrets, 400) || 'All configured models failed.';
  return {
    message: safe,
    code,
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
    ...(Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs > 0
      ? { providerRetryAfterMs: Math.round(providerRetryAfterMs) }
      : {}),
  };
}

/**
 * Create the DSH `LlmAdapter` implementation backed by `ModelSchedulerService`.
 */
export function createModelSchedulerLlmAdapter(
  service,
  getLlm = () => null,
  {
    fetchImpl = fetch,
    attributionHeadersFn = getDshAttributionHeaders,
    subscriptionWaitTimeoutMs = DEFAULT_SUBSCRIPTION_WAIT_TIMEOUT_MS,
  } = {},
) {
  const subscriptionInFlight = new Map();
  const subscriptionWaiters = new Map();

  const acquireSubscriptionSlot = (providerId, { waitMs = 0, signal = null } = {}) => {
    if ((subscriptionInFlight.get(providerId) || 0) < 1) {
      subscriptionInFlight.set(providerId, 1);
      return Promise.resolve({ acquired: true, reason: 'immediate' });
    }
    if (signal?.aborted) {
      return Promise.resolve({ acquired: false, reason: 'aborted' });
    }
    const maxWait = Number.isFinite(waitMs) ? Math.max(0, Math.floor(waitMs)) : 0;
    if (maxWait <= 0) {
      return Promise.resolve({ acquired: false, reason: 'busy' });
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let queue = subscriptionWaiters.get(providerId);
      if (!queue) {
        queue = [];
        subscriptionWaiters.set(providerId, queue);
      }

      const removeFromQueue = () => {
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        if (queue.length === 0 && subscriptionWaiters.get(providerId) === queue) {
          subscriptionWaiters.delete(providerId);
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        timer = null;
        removeFromQueue();
        resolve({ acquired: false, reason: 'aborted' });
      };

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const waiter = {
        grant() {
          if (settled) return false;
          settled = true;
          cleanup();
          resolve({ acquired: true, reason: 'queued' });
          return true;
        },
      };

      queue.push(waiter);
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        removeFromQueue();
        resolve({ acquired: false, reason: 'timeout' });
      }, maxWait);
      if (typeof timer?.unref === 'function') timer.unref();
    });
  };

  const releaseSubscriptionSlot = (providerId) => {
    const queue = subscriptionWaiters.get(providerId);
    while (queue && queue.length > 0) {
      const nextWaiter = queue.shift();
      if (queue.length === 0 && subscriptionWaiters.get(providerId) === queue) {
        subscriptionWaiters.delete(providerId);
      }
      if (nextWaiter && nextWaiter.grant()) {
        // Atomic handoff: slot stays occupied at 1 for the woken FIFO waiter.
        subscriptionInFlight.set(providerId, 1);
        return;
      }
    }
    subscriptionInFlight.delete(providerId);
  };
  const resolveModelInfo = (provider, model) => {
    const catalog = buildDirectModelCatalog(service.store.config);
    const match = catalog.find((m) => m.id === model);
    const reasoning = { efforts: DIRECT_REASONING_EFFORTS };
    if (match) {
      return {
        provider,
        id: model,
        name: match.name,
        ...(match.description ? { description: match.description } : {}),
        inputModalities: ['text'],
        context: { contextWindow: DEFAULT_CONTEXT_WINDOW },
        defaultMaxTokens: DEFAULT_MAX_TOKENS,
        reasoning,
      };
    }
    const parsed = splitModelRouteId(model);
    const prov = parsed ? ownProvider(service.store.config.providers, parsed.providerId) : null;
    return {
      provider,
      id: model,
      name: model === AUTO_FAILOVER_MODEL_ID ? 'Auto Failover' : parsed ? `${parsed.model} · ${prov?.name || parsed.providerId}` : model,
      inputModalities: ['text'],
      context: { contextWindow: DEFAULT_CONTEXT_WINDOW },
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
      reasoning,
    };
  };

  async function* executeStream(options) {
    await service.reloadAndSync();
    const config = service.store.config;
    const secrets = service.store.getAllSecretValues();
    const signal = options?.signal;
    const failover = config.failover || {};
    const maxProviderSwitches = Math.max(1, Number(failover.maxProviderSwitches) || 5);
    const maxKeyRetries = Math.max(1, Number(failover.maxKeyRetriesPerProvider) || 3);

    const runStartedAt = Date.now();
    const runStartedIso = new Date(runStartedAt).toISOString();
    const reqSessionId = options?.sessionId || options?.conversationId || options?.metadata?.sessionId || '';
    const traceAttempts = [];
    const usageTotals = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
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
      usageTotals.reasoning_tokens += norm.reasoningTokens;
    };
    const emitChatTrace = ({
      status,
      winnerProviderId = '',
      winnerModel = '',
      error = '',
      ttfbMs = null,
      finishReason = '',
      messageCount = null,
      toolCount = null,
      promptChars = null,
      outputChars = null,
    }) => {
      if (traceRecorded) return;
      traceRecorded = true;
      if (typeof service.store?.recordChatRun !== 'function') return;
      const usagePayload = usageTotals.hasUsage
        ? {
            input_tokens: usageTotals.input_tokens,
            output_tokens: usageTotals.output_tokens,
            ...(usageTotals.cache_read_input_tokens > 0
              ? { cache_read_input_tokens: usageTotals.cache_read_input_tokens }
              : {}),
            ...(usageTotals.reasoning_tokens > 0
              ? { reasoning_tokens: usageTotals.reasoning_tokens }
              : {}),
          }
        : null;
      void service.store
        .recordChatRun({
          startedAt: runStartedIso,
          completedAt: new Date().toISOString(),
          durationMs: Math.max(1, Date.now() - runStartedAt),
          sessionId: reqSessionId,
          status,
          attempts: traceAttempts,
          winnerProviderId,
          winnerModel,
          usage: usagePayload,
          ...(ttfbMs !== null ? { ttfbMs } : {}),
          ...(finishReason ? { finishReason } : {}),
          ...(messageCount !== null ? { messageCount } : {}),
          ...(toolCount !== null ? { toolCount } : {}),
          ...(promptChars !== null && promptChars > 0 ? { promptChars } : {}),
          ...(outputChars !== null && outputChars > 0 ? { outputChars } : {}),
          error: error ? safeShortMessage(error, secrets, 240) : '',
          pluginVersion: service.pluginVersion || service.store?.defaultPluginVersion || '',
        })
        .catch(() => {});
    };

    try {
    const rawChain = resolveDirectFailoverChain(options?.model, config);
    if (rawChain.length === 0) {
      emitChatTrace({
        status: 'failed',
        error: 'No enabled models are configured in Model Scheduler direct failover queue.',
      });
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: toFailureObject('No enabled models are configured in Model Scheduler direct failover queue.', 'NO_MODELS', { secrets }),
        },
      };
      return;
    }

    const now = Date.now();
    const ready = [];
    const cooling = [];
    const skippedReasons = [];
    for (const candidate of rawChain) {
      const prov = ownProvider(config.providers, candidate.providerId);
      if (!prov || prov.enabled === false) continue;
      if (prov.cli !== 'dsh') {
        const preBaseUrl = getEffectiveBaseUrl(prov);
        if (preBaseUrl) {
          const isUnifiedPacky = isUnifiedPackyProvider(prov, preBaseUrl);
          const effectiveGroup = String(candidate.tokenGroup || prov.tokenGroup || '').trim().toLowerCase();
          if (isUnifiedPacky && !effectiveGroup) {
            const msg = `${candidate.label}: PackyCode token group is required for direct streaming`;
            skippedReasons.push(msg);
            traceAttempts.push({
              providerId: prov.id,
              model: candidate.model || '',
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
            const msg = `${candidate.label}: PackyCode group "${packyCompliance.group}" forbids direct HTTP streaming`;
            skippedReasons.push(msg);
            traceAttempts.push({
              providerId: prov.id,
              model: candidate.model || '',
              runner: 'http',
              outcome: 'skipped',
              durationMs: 0,
              error: safeShortMessage(msg, secrets, 160),
            });
            continue;
          }
        }
      }
      const modelKey = resolveSlotCooldownModelKey(candidate, prov);
      const cdKey = modelKey ? `${candidate.providerId}:${modelKey}` : candidate.providerId;
      const cd = service.store.getProviderCooldown(cdKey, now) || service.store.getProviderCooldown(candidate.providerId, now);
      if (cd) {
        cooling.push({
          candidate,
          cdKey,
          cdStatus: cd.status || 'cooldown',
          untilMs: Date.parse(cd.until || '') || Number.MAX_SAFE_INTEGER,
        });
      } else {
        ready.push({ candidate, cdKey });
      }
    }
    cooling.sort((a, b) => a.untilMs - b.untilMs);
    const nonExhaustedCooling =
      ready.length > 0 ? cooling.filter((entry) => entry.cdStatus !== 'exhausted') : cooling;
    const ordered = [...ready, ...nonExhaustedCooling].slice(0, maxProviderSwitches);

    const attemptErrors = [];
    let lastCode = ordered.length === 0 && skippedReasons.length > 0 ? 'INVALID_REQUEST' : 'PROVIDER_ERROR';
    let lastStatus;
    let lastRetryAfterMs;

    const isCandidateCurrentlyBusy = (cand) => {
      const p = ownProvider(config.providers, cand.providerId);
      if (!p || p.enabled === false) return true;
      return p.kind === 'subscription' && p.cli !== 'dsh' && (subscriptionInFlight.get(p.id) || 0) >= 1;
    };

    const hasNonBusyCandidateAfter = (items, startIdx) => {
      for (let j = startIdx + 1; j < items.length; j++) {
        if (!isCandidateCurrentlyBusy(items[j].candidate)) return true;
      }
      return false;
    };

    const deferredBusySubs = [];
    const passes = [
      { items: ordered, allowSpillover: true },
      { items: deferredBusySubs, allowSpillover: false },
    ];

    for (const pass of passes) {
    for (let idx = 0; idx < pass.items.length; idx++) {
      const { candidate, cdKey } = pass.items[idx];
      if (signal?.aborted) {
        emitChatTrace({ status: 'aborted' });
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: toFailureObject('Request aborted.', 'ABORTED', { secrets }),
          },
        };
        return;
      }

      const prov = ownProvider(config.providers, candidate.providerId);
      if (!prov || prov.enabled === false) continue;

      const effectiveEffort = options?.reasoningEffort || candidate.effort || '';

      // Built-in DeepSeek Harness delegation
      if (prov.cli === 'dsh') {
        const llm = getLlm?.() || null;
        const nativeRoute = findNativeDshRoute(llm);
        if (!nativeRoute || typeof llm?.stream !== 'function') {
          const msg = `${candidate.label}: DeepSeek Harness native route unavailable`;
          attemptErrors.push(msg);
          traceAttempts.push({
            providerId: prov.id,
            model: candidate.model || 'deepseek-flash',
            runner: 'dsh',
            outcome: 'skipped',
            durationMs: 0,
            error: safeShortMessage(msg, secrets, 160),
          });
          continue;
        }
        const nativeModel = candidate.model || 'deepseek-flash';
        let supportedEfforts = null;
        if (effectiveEffort && typeof llm.resolveModelInfo === 'function') {
          try {
            const nativeInfo = await llm.resolveModelInfo(nativeRoute, nativeModel, signal);
            if (Array.isArray(nativeInfo?.reasoning?.efforts)) {
              supportedEfforts = nativeInfo.reasoning.efforts.map((e) => e?.id).filter(Boolean);
            }
          } catch {
            // proceed with default mapping if lookup fails
          }
        }
        const mappedEffort = mapEffortForNativeDsh(effectiveEffort, supportedEfforts);
        const { reasoningEffort: _ignoredEffort, ...restOptions } = options || {};
        const nativeOptions = {
          ...restOptions,
          provider: nativeRoute,
          model: nativeModel,
          ...(mappedEffort ? { reasoningEffort: mappedEffort } : {}),
        };
        let yieldedAny = false;
        let preOutputError = null;
        let preOutputFailureKind = 'provider_error';
        let lastNativeUsage = null;
        const nativeStartedAt = Date.now();
        try {
          for await (const chunk of llm.stream(nativeOptions)) {
            const nativeChunkUsage = extractUsageFromStreamChunk(chunk);
            if (nativeChunkUsage) {
              lastNativeUsage = nativeChunkUsage;
            }
            if (chunk?.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') && !yieldedAny) {
              if (chunk.reason.kind === 'aborted' || signal?.aborted) {
                addUsage(lastNativeUsage);
                traceAttempts.push({
                  providerId: prov.id,
                  model: nativeModel,
                  runner: 'dsh',
                  outcome: 'aborted',
                  durationMs: Math.max(1, Date.now() - nativeStartedAt),
                });
                emitChatTrace({ status: 'aborted' });
                yield chunk;
                return;
              }
              preOutputError = chunk.reason.failure?.message || 'Native DeepSeek route failed';
              lastCode = chunk.reason.failure?.code || 'PROVIDER_ERROR';
              lastStatus = chunk.reason.failure?.status;
              const retryMs = Number(chunk.reason.failure?.providerRetryAfterMs);
              const nativeFail = classifyFailure(
                {
                  status: lastStatus,
                  message: preOutputError,
                  ...(Number.isFinite(retryMs) && retryMs > 0
                    ? { headers: { 'retry-after': String(Math.ceil(retryMs / 1000)) } }
                    : {}),
                  secrets,
                },
                config.failover,
              );
              preOutputFailureKind = nativeFail.kind || 'provider_error';
              if (
                nativeFail.cooldownMs > 0 ||
                nativeFail.kind === FAILURE_KINDS.RATE_LIMITED ||
                nativeFail.kind === FAILURE_KINDS.QUOTA_EXHAUSTED
              ) {
                service.store.setProviderCooldown(cdKey, {
                  status: nativeFail.kind === FAILURE_KINDS.QUOTA_EXHAUSTED ? 'exhausted' : 'cooldown',
                  resetAt: nativeFail.resetAt,
                  cooldownMs: nativeFail.cooldownMs || 60_000,
                  reason: nativeFail.summary || safeShortMessage(preOutputError, secrets, 140),
                });
              }
              break;
            }
            if (isOutputChunk(chunk)) {
              if (!yieldedAny) service.store.clearProviderCooldown?.(cdKey);
              yieldedAny = true;
            }
            yield chunk;
          }
          if (!preOutputError) {
            const nativeDur = Math.max(1, Date.now() - nativeStartedAt);
            addUsage(lastNativeUsage);
            traceAttempts.push({
              providerId: prov.id,
              model: nativeModel,
              runner: 'dsh',
              outcome: 'succeeded',
              durationMs: nativeDur,
            });
            emitChatTrace({ status: 'succeeded', winnerProviderId: prov.id, winnerModel: nativeModel });
            if (lastNativeUsage && typeof service.store?.recordChatTokenUsage === 'function') {
              void service.store
                .recordChatTokenUsage({
                  ts: Date.now(),
                  sessionId: reqSessionId,
                  providerId: prov.id,
                  model: nativeModel,
                  durationMs: nativeDur,
                  usage: lastNativeUsage,
                  status: 'succeeded',
                })
                .catch(() => {});
            }
            return;
          }
        } catch (err) {
          const nativeDur = Math.max(1, Date.now() - nativeStartedAt);
          addUsage(lastNativeUsage);
          if (lastNativeUsage && typeof service.store?.recordChatTokenUsage === 'function') {
            void service.store
              .recordChatTokenUsage({
                ts: Date.now(),
                sessionId: reqSessionId,
                providerId: prov.id,
                model: nativeModel,
                durationMs: nativeDur,
                usage: lastNativeUsage,
                status: signal?.aborted ? 'aborted' : 'failed',
              })
              .catch(() => {});
          }
          if (yieldedAny || signal?.aborted) {
            const isAborted = Boolean(signal?.aborted);
            const redactedErr = isAborted ? '' : safeShortMessage(err?.message || 'Native stream failed', secrets, 160);
            traceAttempts.push({
              providerId: prov.id,
              model: nativeModel,
              runner: 'dsh',
              outcome: isAborted ? 'aborted' : 'failed',
              durationMs: nativeDur,
              ...(redactedErr ? { error: redactedErr } : {}),
            });
            emitChatTrace({ status: isAborted ? 'aborted' : 'failed', error: redactedErr });
            yield {
              type: 'finish',
              reason: {
                kind: isAborted ? 'aborted' : 'error',
                failure: toFailureObject(err?.message || 'Native stream failed', isAborted ? 'ABORTED' : 'STREAM_ERROR', { secrets }),
              },
            };
            return;
          }
          preOutputError = err?.message || 'Native DeepSeek route threw';
        }
        if (preOutputError) {
          const redactedErr = safeShortMessage(preOutputError, secrets, 160);
          traceAttempts.push({
            providerId: prov.id,
            model: nativeModel,
            runner: 'dsh',
            outcome: 'failed',
            failureKind: preOutputFailureKind,
            durationMs: Math.max(1, Date.now() - nativeStartedAt),
            error: redactedErr,
          });
          attemptErrors.push(`${candidate.label}: ${safeShortMessage(preOutputError, secrets, 140)}`);
          continue;
        }
      }

      // HTTP third-party provider path with key rotation & dual-endpoint failover
      const baseUrl = getEffectiveBaseUrl(prov);
      if (!baseUrl) {
        const msg = `${candidate.label}: missing Base URL`;
        attemptErrors.push(msg);
        traceAttempts.push({
          providerId: prov.id,
          model: candidate.model || '',
          runner: 'http',
          outcome: 'skipped',
          durationMs: 0,
          error: safeShortMessage(msg, secrets, 160),
        });
        continue;
      }
      const isUnifiedPacky = isUnifiedPackyProvider(prov, baseUrl);
      const effectiveGroup = String(candidate.tokenGroup || prov.tokenGroup || '').trim().toLowerCase();
      if (isUnifiedPacky && !effectiveGroup) {
        const msg = `${candidate.label}: PackyCode token group is required for direct streaming`;
        attemptErrors.push(msg);
        traceAttempts.push({
          providerId: prov.id,
          model: candidate.model || '',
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
        const msg = `${candidate.label}: PackyCode group "${packyCompliance.group}" forbids direct HTTP streaming`;
        attemptErrors.push(msg);
        traceAttempts.push({
          providerId: prov.id,
          model: candidate.model || '',
          runner: 'http',
          outcome: 'skipped',
          durationMs: 0,
          error: safeShortMessage(msg, secrets, 160),
        });
        continue;
      }
      if (!candidate.model) {
        const msg = `${candidate.label}: missing model ID`;
        attemptErrors.push(msg);
        traceAttempts.push({
          providerId: prov.id,
          model: '',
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
      let acquiredSubSlot = false;
      if (isSubProvider) {
        if ((subscriptionInFlight.get(prov.id) || 0) >= 1) {
          if (pass.allowSpillover && hasNonBusyCandidateAfter(pass.items, idx)) {
            // Spill over concurrent team requests to remaining PAYG / built-in slots without cooldown
            deferredBusySubs.push({ candidate, cdKey });
            continue;
          }
          const acq = await acquireSubscriptionSlot(prov.id, {
            waitMs: subscriptionWaitTimeoutMs,
            signal,
          });
          if (!acq.acquired) {
            if (acq.reason === 'aborted' || signal?.aborted) {
              emitChatTrace({ status: 'aborted' });
              yield {
                type: 'finish',
                reason: {
                  kind: 'aborted',
                  failure: toFailureObject('Request aborted.', 'ABORTED', { secrets }),
                },
              };
              return;
            }
            const msg = `${candidate.label}: subscription channel busy (max concurrency 1)`;
            attemptErrors.push(msg);
            traceAttempts.push({
              providerId: prov.id,
              model: candidate.model || '',
              runner: 'http',
              outcome: 'skipped',
              durationMs: 0,
              error: safeShortMessage(msg, secrets, 160),
            });
            continue;
          }
          acquiredSubSlot = true;
        } else {
          subscriptionInFlight.set(prov.id, 1);
          acquiredSubSlot = true;
        }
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
      const keyCandidates = service.store
        .selectCandidateKeys(prov.id, Date.now(), { advanceCursor: true, tokenGroup: effectiveGroup })
        .filter((k) => {
          if (!packyCompliance.isPacky) return true;
          if (k.groupSource === 'inferred') return false;
          const keyGroups = getKeyEffectivePackyGroups(k);
          const kc = getPackyGroupCompliance(prov, baseUrl, {
            tokenGroupOverride: effectiveGroup || keyGroups[0] || '',
            autoGroups: k.autoGroups || null,
            keyTokenGroups: keyGroups,
            targetModel: candidate.model,
          });
          return kc.allowDirectHttp;
        })
        .slice(0, maxKeyRetries);
      if (keyCandidates.length === 0) {
        const msg = `${candidate.label}: no healthy API keys`;
        attemptErrors.push(msg);
        traceAttempts.push({
          providerId: prov.id,
          model: candidate.model || '',
          runner: 'http',
          outcome: 'skipped',
          durationMs: 0,
          error: safeShortMessage(msg, secrets, 160),
        });
        continue;
      }
      for (let keyIdx = 0; keyIdx < keyCandidates.length; keyIdx++) {
        const keyEntry = keyCandidates[keyIdx];
        if (signal?.aborted) {
          emitChatTrace({ status: 'aborted' });
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: toFailureObject('Request aborted.', 'ABORTED', { secrets }),
            },
          };
          return;
        }

        let keyFailed = null;
        for (const ep of endpoints) {
          const started = Date.now();
          let firstChunkAt = 0;
          let responseMeta = { httpStatus: 0, requestId: '', wireApi: effectiveProv.wireApi || 'chat' };
          let lastFinishKind = '';
          let outputChars = 0;
          let yieldedAny = false;
          let lastWireUsage = null;
          try {
            const gen = streamWireProvider({
              provider: effectiveProv,
              baseUrl: ep,
              apiKey: keyEntry.secret,
              model: candidate.model,
              options,
              effort: normalizeWireEffort(effectiveEffort),
              signal,
              fetchImpl,
              attributionHeaders: attributionHeadersFn(),
              onResponseMeta: (meta) => {
                if (meta) responseMeta = meta;
              },
              secrets,
            });
            for await (const chunk of gen) {
              const wireChunkUsage = extractUsageFromStreamChunk(chunk);
              if (wireChunkUsage) {
                lastWireUsage = wireChunkUsage;
              }
              if (isOutputChunk(chunk)) {
                if (!firstChunkAt) firstChunkAt = Date.now();
                yieldedAny = true;
              }
              if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && typeof chunk.text === 'string') {
                outputChars += chunk.text.length;
              } else if (chunk.type === 'finish' && chunk.reason?.kind) {
                lastFinishKind = String(chunk.reason.kind);
              }
              yield chunk;
            }
            const latencyMs = Math.max(1, Date.now() - started);
            const ttfbMs = firstChunkAt > 0 ? Math.max(0, firstChunkAt - started) : null;
            const normFinish = lastFinishKind === 'max-tokens' ? 'length' : lastFinishKind === 'tool-calls' ? 'tool_calls' : lastFinishKind === 'stop' ? 'stop' : '';
            await service.store.recordKeyOutcome(prov.id, keyEntry.id, { ok: true, latencyMs }).catch(() => {});
            service.store.clearProviderCooldown(prov.id, resolveSlotCooldownModelKey(candidate, prov));
            addUsage(lastWireUsage);
            traceAttempts.push({
              providerId: prov.id,
              model: candidate.model,
              runner: 'http',
              keySlot: keyIdx + 1,
              wireApi: responseMeta.wireApi || effectiveProv.wireApi || 'chat',
              ...(effectiveEffort ? { effort: String(effectiveEffort).toLowerCase() } : {}),
              httpStatus: responseMeta.httpStatus || 200,
              ...(responseMeta.requestId ? { requestId: responseMeta.requestId } : {}),
              ...(ttfbMs !== null ? { ttfbMs } : {}),
              ...(normFinish ? { finishReason: normFinish } : {}),
              ...(lastWireUsage ? { usage: lastWireUsage } : {}),
              outcome: 'succeeded',
              durationMs: latencyMs,
            });
            const pStats = estimateWirePromptStats(options);
            emitChatTrace({
              status: 'succeeded',
              winnerProviderId: prov.id,
              winnerModel: candidate.model,
              ttfbMs,
              finishReason: normFinish,
              messageCount: pStats.messageCount,
              toolCount: pStats.toolCount,
              promptChars: pStats.promptChars,
              outputChars,
            });
            if (lastWireUsage && typeof service.store?.recordChatTokenUsage === 'function') {
              void service.store
                .recordChatTokenUsage({
                  ts: Date.now(),
                  sessionId: reqSessionId,
                  providerId: prov.id,
                  model: candidate.model,
                  durationMs: latencyMs,
                  usage: lastWireUsage,
                  status: 'succeeded',
                })
                .catch(() => {});
            }
            providerSucceeded = true;
            return;
          } catch (err) {
            const latencyMs = Math.max(1, Date.now() - started);
            addUsage(lastWireUsage);
            if (lastWireUsage && typeof service.store?.recordChatTokenUsage === 'function') {
              void service.store
                .recordChatTokenUsage({
                  ts: Date.now(),
                  sessionId: reqSessionId,
                  providerId: prov.id,
                  model: candidate.model,
                  durationMs: latencyMs,
                  usage: lastWireUsage,
                  status: signal?.aborted || err?.code === 'ABORTED' ? 'aborted' : 'failed',
                })
                .catch(() => {});
            }
            const attemptWireApi = responseMeta?.wireApi || effectiveProv.wireApi || '';
            const attemptEffort = effectiveEffort ? String(effectiveEffort).toLowerCase() : '';
            const attemptRequestId = responseMeta?.requestId || '';
            const attemptHttpStatus =
              Number.isInteger(err?.status) && err.status >= 100
                ? err.status
                : Number.isInteger(responseMeta?.httpStatus) && responseMeta.httpStatus >= 100
                  ? responseMeta.httpStatus
                  : undefined;
            if (yieldedAny || err?.afterOutput) {
              const kind = signal?.aborted ? 'aborted' : 'error';
              const isAborted = kind === 'aborted';
              const redactedErr = isAborted ? '' : safeShortMessage(err?.message || 'Stream interrupted', secrets, 160);
              const errTtfbMs = firstChunkAt > 0 ? Math.max(0, firstChunkAt - started) : null;
              const pStats = estimateWirePromptStats(options);
              const termFailure = isAborted
                ? null
                : classifyFailure(
                    {
                      status: attemptHttpStatus ?? null,
                      message: err?.message || String(err),
                      timedOut: err?.code === 'TIMEOUT',
                      secrets,
                    },
                    failover,
                  );
              traceAttempts.push({
                providerId: prov.id,
                model: candidate.model,
                runner: 'http',
                keySlot: keyIdx + 1,
                ...(attemptWireApi ? { wireApi: attemptWireApi } : {}),
                ...(attemptEffort ? { effort: attemptEffort } : {}),
                ...(attemptHttpStatus !== undefined ? { httpStatus: attemptHttpStatus } : {}),
                ...(attemptRequestId ? { requestId: attemptRequestId } : {}),
                ...(errTtfbMs !== null ? { ttfbMs: errTtfbMs } : {}),
                ...(termFailure?.kind ? { failureKind: termFailure.kind } : {}),
                outcome: isAborted ? 'aborted' : 'failed',
                durationMs: latencyMs,
                ...(redactedErr ? { error: redactedErr } : {}),
              });
              emitChatTrace({
                status: isAborted ? 'aborted' : 'failed',
                ttfbMs: errTtfbMs,
                messageCount: pStats.messageCount,
                toolCount: pStats.toolCount,
                promptChars: pStats.promptChars,
                outputChars,
                error: redactedErr,
              });
              yield {
                type: 'finish',
                reason: {
                  kind,
                  failure: toFailureObject(err?.message || 'Stream interrupted', err?.code || (kind === 'aborted' ? 'ABORTED' : 'STREAM_ERROR'), {
                    status: err?.status,
                    secrets,
                  }),
                },
              };
              return;
            }
            if (signal?.aborted || err?.code === 'ABORTED') {
              traceAttempts.push({
                providerId: prov.id,
                model: candidate.model,
                runner: 'http',
                keySlot: keyIdx + 1,
                ...(attemptWireApi ? { wireApi: attemptWireApi } : {}),
                ...(attemptEffort ? { effort: attemptEffort } : {}),
                ...(attemptHttpStatus !== undefined ? { httpStatus: attemptHttpStatus } : {}),
                ...(attemptRequestId ? { requestId: attemptRequestId } : {}),
                outcome: 'aborted',
                durationMs: latencyMs,
              });
              emitChatTrace({ status: 'aborted' });
              yield {
                type: 'finish',
                reason: {
                  kind: 'aborted',
                  failure: toFailureObject('Request aborted.', 'ABORTED', { secrets }),
                },
              };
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
            lastCode = err?.code || 'PROVIDER_ERROR';
            lastStatus = err?.status;
            lastRetryAfterMs = err?.providerRetryAfterMs;
            keyFailed = {
              err,
              failure,
              latencyMs,
              wireApi: attemptWireApi,
              effort: attemptEffort,
              requestId: attemptRequestId,
              httpStatus: attemptHttpStatus,
            };

            // Retry alternate PackyCode endpoint only on transient network/5xx errors
            const canTryAlt =
              ep !== endpoints[endpoints.length - 1] &&
              (failure.kind === FAILURE_KINDS.TRANSIENT_NETWORK || (err?.status >= 500 && err?.status <= 599));
            if (canTryAlt) {
              traceAttempts.push({
                providerId: prov.id,
                model: candidate.model,
                runner: 'http',
                keySlot: keyIdx + 1,
                ...(attemptWireApi ? { wireApi: attemptWireApi } : {}),
                ...(attemptEffort ? { effort: attemptEffort } : {}),
                ...(attemptHttpStatus !== undefined ? { httpStatus: attemptHttpStatus } : {}),
                ...(attemptRequestId ? { requestId: attemptRequestId } : {}),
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
          await service.store
            .recordKeyOutcome(prov.id, keyEntry.id, {
              ok: false,
              latencyMs: keyFailed.latencyMs,
              failure: keyFailed.failure,
            })
            .catch(() => {});
          traceAttempts.push({
            providerId: prov.id,
            model: candidate.model,
            runner: 'http',
            keySlot: keyIdx + 1,
            ...(keyFailed.wireApi ? { wireApi: keyFailed.wireApi } : {}),
            ...(keyFailed.effort ? { effort: keyFailed.effort } : {}),
            ...(keyFailed.httpStatus !== undefined ? { httpStatus: keyFailed.httpStatus } : {}),
            ...(keyFailed.requestId ? { requestId: keyFailed.requestId } : {}),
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
            `${candidate.label}/${candidate.model}: ${safeShortMessage(keyFailed.err?.message || 'failed', secrets, 120)}`,
          );
          if (keyFailed.failure.providerOutage) {
            service.store.setProviderCooldown(cdKey, {
              status: keyFailed.failure.kind === FAILURE_KINDS.QUOTA_EXHAUSTED ? 'exhausted' : 'cooldown',
              resetAt: keyFailed.failure.resetAt,
              cooldownMs: keyFailed.failure.cooldownMs,
              reason: keyFailed.failure.summary,
            });
            break;
          }
          if (keyFailed.failure.kind === FAILURE_KINDS.RATE_LIMITED || keyFailed.failure.kind === FAILURE_KINDS.QUOTA_EXHAUSTED) {
            rateOrQuotaFailures++;
            lastRateOrQuotaFailure = keyFailed.failure;
          } else if (keyFailed.failure.kind === FAILURE_KINDS.CLIENT_ERROR) {
            // Bad request payload won't succeed by rotating keys on the same model/provider
            break;
          }
        }
      }
      if (!providerSucceeded && lastRateOrQuotaFailure && rateOrQuotaFailures >= keyCandidates.length) {
        service.store.setProviderCooldown(cdKey, {
          status: lastRateOrQuotaFailure.kind === FAILURE_KINDS.QUOTA_EXHAUSTED ? 'exhausted' : 'cooldown',
          resetAt: lastRateOrQuotaFailure.resetAt,
          cooldownMs: lastRateOrQuotaFailure.cooldownMs,
          reason: lastRateOrQuotaFailure.summary,
        });
      }
      } finally {
        if (acquiredSubSlot) {
          releaseSubscriptionSlot(prov.id);
        }
      }

      if (providerSucceeded) return;
    }
    }

    const allErrors = [...attemptErrors, ...skippedReasons];
    const summary = allErrors.length > 0
      ? `All Model Scheduler failover candidates failed: ${allErrors.join(' | ')}`
      : 'All Model Scheduler failover candidates failed.';
    emitChatTrace({ status: 'failed', error: summary });
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: toFailureObject(summary, lastCode, {
          status: lastStatus,
          providerRetryAfterMs: lastRetryAfterMs,
          secrets,
        }),
      },
    };
    } finally {
      if (!traceRecorded && signal?.aborted) {
        emitChatTrace({ status: 'aborted' });
      }
    }
  }

  return {
    providerInfo(provider) {
      return { id: provider, name: 'Model Scheduler' };
    },
    providerRetryPolicy(_provider) {
      return NO_RETRY_POLICY;
    },
    async listModels(_provider) {
      await service.reloadAndSync();
      return buildDirectModelCatalog(service.store.config);
    },
    async resolveModel(provider, model) {
      await service.reloadAndSync();
      return resolveModelInfo(provider, model);
    },
    async prepareCall(provider, model) {
      await service.reloadAndSync();
      return {
        model: resolveModelInfo(provider, model),
        stream: (options) => executeStream(options),
      };
    },
    imageRequestPricing() {
      return undefined;
    },
    stream(options) {
      return executeStream(options);
    },
  };
}

/**
 * Dynamically register/withdraw the `'model-scheduler'` adapter on `ctx.llm`
 * according to `config.routing.workflowEnabled`.
 */
export function registerSchedulerLlmAdapter(ctx, service, adapterOpts = {}) {
  ctx.inject(['llm'], (llmCtx) => {
    const adapter = createModelSchedulerLlmAdapter(
      service,
      () => llmCtx.llm || ctx?.get?.('llm') || null,
      adapterOpts,
    );
    let handle = null;
    let active = false;

    const initialWantActive = isDirectModelActive(service.store.config);
    try {
      // Register eagerly during fiber activation so Cordis binds the effect synchronously
      // and later toggles only swap routes via `handle.replace(...)`.
      handle = llmCtx.llm.registerAdapter([DIRECT_PROVIDER_ID], adapter);
      active = true;
      if (!initialWantActive) {
        if (typeof handle.replace === 'function') {
          handle.replace([]);
          active = false;
        } else {
          handle();
          handle = null;
          active = false;
        }
      } else {
        service.logger?.info?.('plugin', 'llm.adapter.active', `Registered LLM adapter route "${DIRECT_PROVIDER_ID}"`);
      }
    } catch (err) {
      const msg = err?.message || String(err);
      service.logger?.error?.('plugin', 'llm.adapter.error', `Failed to register LLM adapter: ${msg}`);
      ctx?.logger?.warn?.(`dsh-model-scheduler: failed to register LLM adapter: ${msg}`);
    }

    const sync = () => {
      const wantActive = isDirectModelActive(service.store.config);
      try {
        if (wantActive) {
          if (!handle) {
            handle = llmCtx.llm.registerAdapter([DIRECT_PROVIDER_ID], adapter);
            active = true;
          } else if (typeof handle.replace === 'function') {
            // Always call `replace([DIRECT_PROVIDER_ID])` so LlmRuntime atomically emits
            // `llm/adapters-updated` on its root context and refreshes DSH's model picker live.
            handle.replace([DIRECT_PROVIDER_ID]);
            active = true;
          }
          try {
            llmCtx.emit?.('llm/models-updated', DIRECT_PROVIDER_ID);
          } catch {
            // ignore observer failures
          }
          service.logger?.info?.('plugin', 'llm.adapter.active', `Synced LLM adapter route "${DIRECT_PROVIDER_ID}"`);
        } else if (handle && active) {
          if (typeof handle.replace === 'function') {
            handle.replace([]);
          } else {
            handle();
            handle = null;
          }
          active = false;
          service.logger?.info?.('plugin', 'llm.adapter.inactive', `Withdrew LLM adapter route "${DIRECT_PROVIDER_ID}"`);
        }
      } catch (err) {
        const msg = err?.message || String(err);
        service.logger?.error?.('plugin', 'llm.adapter.error', `Failed to sync LLM adapter: ${msg}`);
        ctx?.logger?.warn?.(`dsh-model-scheduler: failed to sync LLM adapter: ${msg}`);
      }
    };

    const offChanged = service.onConfigChanged(sync);

    llmCtx.effect(() => () => {
      offChanged();
      if (handle) {
        try {
          handle();
        } catch {
          // ignore disposer error
        }
        handle = null;
        active = false;
      }
    }, 'model-scheduler: direct gateway LLM adapter');
  });
}
