/**
 * Shared direct main-chat model catalog & failover chain resolver for non-AGY platforms.
 * Strictly excludes `agy` (Redline A1) and PackyCode strict-CLI restricted token groups.
 */

import {
  getPackyGroupCompliance,
  isUnifiedPackyProvider,
  resolvePackyGroupWireApi,
} from '#core/packycode.mjs';
import { getEffectiveBaseUrl as defaultGetEffectiveBaseUrl } from '#core/store.mjs';

export const DIRECT_PROVIDER_ID = 'model-scheduler';
export const AUTO_FAILOVER_MODEL_ID = 'auto';

const VALID_WIRE_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

export function normalizeWireEffort(rawEffort) {
  const norm = String(rawEffort ?? '').trim().toLowerCase();
  if (!norm) return '';
  if (norm === 'off') return 'none';
  return VALID_WIRE_EFFORTS.has(norm) ? norm : '';
}

function ownProvider(providers, providerId) {
  if (!providers || typeof providers !== 'object' || typeof providerId !== 'string' || !providerId) return null;
  return Object.hasOwn(providers, providerId) ? providers[providerId] : null;
}

export function splitModelRouteId(rawModelId) {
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

export function isDirectCapableProvider(provider, { nativeCli = '' } = {}) {
  if (!provider || typeof provider !== 'object' || provider.enabled === false) return false;
  if (provider.cli === 'agy') return false;
  if (nativeCli && provider.cli === nativeCli && nativeCli === 'dsh') return true;
  if (provider.kind === 'payg' || provider.cli === 'opencode') return true;
  return false;
}

/**
 * Build the advertised direct main-chat model catalog for `'model-scheduler'`.
 */
export function buildDirectModelCatalog(
  config = {},
  { nativeCli = '', getEffectiveBaseUrl = defaultGetEffectiveBaseUrl } = {},
) {
  const providers = config?.providers && typeof config.providers === 'object' ? config.providers : {};
  const directSlots = Array.isArray(config?.routing?.direct) ? config.routing.direct : [];
  const enabledSlots = directSlots.filter(
    (s) =>
      s &&
      typeof s === 'object' &&
      s.enabled !== false &&
      isDirectCapableProvider(ownProvider(providers, s.providerId), { nativeCli }),
  );

  const models = [];
  const seenIds = new Set();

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

  visibleSlots.forEach((slot, idx) => {
    const prov = ownProvider(providers, slot.providerId);
    const modelName = String(slot.model || prov?.defaultModel || '').trim();
    if (!modelName) return;
    const isUnifiedPacky = isUnifiedPackyProvider(prov);
    const effGroup = String(slot.tokenGroup || prov?.tokenGroup || '').trim().toLowerCase();
    if (isUnifiedPacky && !effGroup) return;
    if (getPackyGroupCompliance(prov, getEffectiveBaseUrl(prov), { tokenGroupOverride: effGroup }).restricted) return;
    const id = isUnifiedPacky ? `${slot.providerId}::${effGroup}/${modelName}` : `${slot.providerId}/${modelName}`;
    if (seenIds.has(id)) return;
    seenIds.add(id);
    const customLabel =
      slot.label && slot.label.toLowerCase() !== String(prov?.name || '').toLowerCase()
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

  for (const prov of Object.values(providers)) {
    if (!prov || typeof prov !== 'object' || prov.enabled === false) continue;
    if (prov.cli === 'agy') continue;
    if (nativeCli && prov.cli === nativeCli && nativeCli === 'dsh') continue;
    if (prov.kind === 'subscription' && prov.cli !== 'opencode') continue;
    if (isUnifiedPackyProvider(prov)) {
      if (prov.groupModels && typeof prov.groupModels === 'object') {
        for (const [grpId, gm] of Object.entries(prov.groupModels)) {
          const effGroup = String(grpId || '').trim().toLowerCase();
          if (!effGroup) continue;
          if (getPackyGroupCompliance(prov, getEffectiveBaseUrl(prov), { tokenGroupOverride: effGroup }).restricted) {
            continue;
          }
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
    const selected =
      Array.isArray(prov.selectedModels) && prov.selectedModels.length > 0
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
 * Resolve ordered failover candidates for a requested model ID (`'auto'` or explicit route).
 */
export function resolveDirectCandidates(config = {}, requestedModelId = '', { nativeCli = '' } = {}) {
  const providers = config?.providers && typeof config.providers === 'object' ? config.providers : {};
  const directSlots = Array.isArray(config?.routing?.direct) ? config.routing.direct : [];
  const chain = [];
  const seen = new Set();

  const pushCandidate = (providerId, model, label, effort = '', quotaGroup = '', tokenGroup = '') => {
    const prov = ownProvider(providers, providerId);
    if (!isDirectCapableProvider(prov, { nativeCli })) return;
    const resolvedModel = String(model || prov.defaultModel || '').trim();
    const normGroup = String(tokenGroup || '').trim().toLowerCase();
    const dedupeKey = `${providerId}::${normGroup}::${resolvedModel.toLowerCase()}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    chain.push({
      providerId,
      provider: prov,
      model: resolvedModel,
      label: String(label || prov.name || providerId),
      effort: String(effort || ''),
      quotaGroup: String(quotaGroup || ''),
      tokenGroup: normGroup,
      isNativeDsh: Boolean(nativeCli === 'dsh' && prov.cli === 'dsh'),
    });
  };

  const explicit = splitModelRouteId(requestedModelId);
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
