/**
 * Shared default ordering, normalization, validation, and visible-subset reordering
 * helpers for Routing & Quotas cards across all 6 Model Scheduler platforms.
 */

export const VALID_QUOTA_CARD_IDS = Object.freeze([
  'host',
  'agy',
  'opencode',
  'providers',
  'colab',
]);

export const VALID_QUOTA_CARD_ID_SET = new Set(VALID_QUOTA_CARD_IDS);

export function getDefaultQuotaCardOrder(isAgyHost = false) {
  return isAgyHost
    ? ['agy', 'opencode', 'providers', 'colab', 'host']
    : ['host', 'opencode', 'providers', 'agy', 'colab'];
}

export function normalizeQuotaCardOrder(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!VALID_QUOTA_CARD_ID_SET.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= VALID_QUOTA_CARD_IDS.length) break;
  }
  return out;
}

export function validateQuotaCardOrder(raw) {
  if (!Array.isArray(raw) || raw.length > VALID_QUOTA_CARD_IDS.length) {
    throw new Error('配置参数错误');
  }
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_QUOTA_CARD_ID_SET.has(item) || seen.has(item)) {
      throw new Error('配置参数错误');
    }
    seen.add(item);
  }
  return [...raw];
}

export function resolveQuotaCardOrder(savedOrder, isAgyHost = false) {
  const defaults = getDefaultQuotaCardOrder(isAgyHost);
  const normalized = normalizeQuotaCardOrder(savedOrder);
  if (normalized.length === 0) return defaults;
  const out = [...normalized];
  const seen = new Set(out);
  for (const id of defaults) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Write a reordered visible card ID sequence back into the full card order,
 * preserving the slot positions of any currently hidden cards.
 */
export function applyVisibleQuotaCardOrder(currentFullOrder, nextVisibleIds, isAgyHost = false) {
  const full = resolveQuotaCardOrder(currentFullOrder, isAgyHost);
  const nextVisible = normalizeQuotaCardOrder(nextVisibleIds);
  if (nextVisible.length <= 1) return full;
  const visibleSet = new Set(nextVisible);
  const slotIndices = [];
  for (let i = 0; i < full.length; i++) {
    if (visibleSet.has(full[i])) slotIndices.push(i);
  }
  if (slotIndices.length !== nextVisible.length) return full;
  const result = [...full];
  for (let i = 0; i < slotIndices.length; i++) {
    result[slotIndices[i]] = nextVisible[i];
  }
  return result;
}

export const MAX_PROVIDER_QUOTA_ORDER = 200;

const FORBIDDEN_PROVIDER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function normalizeProviderQuotaOrder(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || FORBIDDEN_PROVIDER_KEYS.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_PROVIDER_QUOTA_ORDER) break;
  }
  return out;
}

export function validateProviderQuotaOrder(raw) {
  if (!Array.isArray(raw)) {
    return 'providerQuotaOrder must be an array';
  }
  if (raw.length > MAX_PROVIDER_QUOTA_ORDER) {
    return `providerQuotaOrder exceeds maximum length (${MAX_PROVIDER_QUOTA_ORDER})`;
  }
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') {
      return 'providerQuotaOrder entries must be non-empty strings';
    }
    const id = item.trim();
    if (!id) {
      return 'providerQuotaOrder entries must be non-empty strings';
    }
    if (FORBIDDEN_PROVIDER_KEYS.has(id)) {
      return `providerQuotaOrder contains forbidden key: ${id}`;
    }
    if (seen.has(id)) {
      return `providerQuotaOrder contains duplicate id: ${id}`;
    }
    seen.add(id);
  }
  return null;
}

export function resolveProviderQuotaOrder(savedOrder, providers) {
  const list = Array.isArray(providers) ? providers.filter((p) => p && typeof p.id === 'string') : [];
  if (list.length <= 1) return [...list];
  const normalized = normalizeProviderQuotaOrder(savedOrder);
  if (normalized.length === 0) return [...list];
  const byId = new Map();
  for (const p of list) {
    if (!byId.has(p.id)) byId.set(p.id, p);
  }
  const out = [];
  const seen = new Set();
  for (const id of normalized) {
    if (byId.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(byId.get(id));
    }
  }
  for (const p of list) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      out.push(p);
    }
  }
  return out;
}

/**
 * Write a reordered visible provider ID sequence back into the saved providerQuotaOrder,
 * preserving the relative slot positions of any temporarily hidden/disabled providers.
 */
export function applyVisibleProviderQuotaOrder(currentOrder, nextVisibleIds, allProviderIds = []) {
  const visible = normalizeProviderQuotaOrder(nextVisibleIds);
  const visibleSet = new Set(visible);
  let baseline = normalizeProviderQuotaOrder(currentOrder);
  if (Array.isArray(allProviderIds) && allProviderIds.length > 0) {
    const knownSet = new Set([...normalizeProviderQuotaOrder(allProviderIds), ...visible]);
    baseline = baseline.filter((id) => knownSet.has(id));
  }
  const result = [...baseline];
  const slotIndices = [];
  for (let i = 0; i < result.length; i++) {
    if (visibleSet.has(result[i])) slotIndices.push(i);
  }
  if (slotIndices.length === visible.length) {
    for (let i = 0; i < slotIndices.length; i++) {
      result[slotIndices[i]] = visible[i];
    }
    return result.slice(0, MAX_PROVIDER_QUOTA_ORDER);
  }
  // If some visible IDs were not yet recorded in baseline, keep non-visible entries in place
  // and place newly seen visible IDs after existing matching slots.
  const placed = new Set();
  let visCursor = 0;
  const merged = [];
  for (let i = 0; i < result.length; i++) {
    const id = result[i];
    if (visibleSet.has(id)) {
      if (visCursor < visible.length) {
        const nextId = visible[visCursor++];
        if (!placed.has(nextId)) {
          placed.add(nextId);
          merged.push(nextId);
        }
      }
    } else if (!placed.has(id)) {
      placed.add(id);
      merged.push(id);
    }
  }
  while (visCursor < visible.length) {
    const nextId = visible[visCursor++];
    if (!placed.has(nextId)) {
      placed.add(nextId);
      merged.push(nextId);
    }
  }
  return merged.slice(0, MAX_PROVIDER_QUOTA_ORDER);
}

// ---------------------------------------------------------------------------
// CLI Tools tab: user-defined card order & hidden CLI list
// (persisted as routing.cliOrder / routing.hiddenClis, display-only prefs)
// ---------------------------------------------------------------------------

export const MAX_CLI_DISPLAY_IDS = 32;
const CLI_DISPLAY_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/u;

export function normalizeCliIdList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!CLI_DISPLAY_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_CLI_DISPLAY_IDS) break;
  }
  return out;
}

export function validateCliIdList(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_CLI_DISPLAY_IDS) {
    throw new Error('配置参数错误');
  }
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || !CLI_DISPLAY_ID_RE.test(item) || seen.has(item)) {
      throw new Error('配置参数错误');
    }
    seen.add(item);
  }
  return [...raw];
}

/**
 * Resolve the effective CLI card order.
 * Saved IDs come first (only those currently present); any present CLI not yet
 * recorded follows in the platform default order, then in original order.
 */
export function resolveCliDisplayOrder(savedOrder, defaultOrder, presentIds) {
  const present = normalizeCliIdList(presentIds);
  if (present.length <= 1) return present;
  const presentSet = new Set(present);
  const out = [];
  const seen = new Set();
  for (const id of normalizeCliIdList(savedOrder)) {
    if (presentSet.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  const defaults = normalizeCliIdList(defaultOrder);
  const rank = (id) => {
    const i = defaults.indexOf(id);
    return i === -1 ? defaults.length + present.indexOf(id) : i;
  };
  const rest = present.filter((id) => !seen.has(id)).sort((a, b) => rank(a) - rank(b));
  return [...out, ...rest];
}

/**
 * Apply a reordered visible subset back onto the full ordered CLI list,
 * keeping hidden CLIs anchored in their original slots.
 */
export function applyVisibleCliOrder(fullOrder, nextVisibleIds) {
  const full = normalizeCliIdList(fullOrder);
  const visible = normalizeCliIdList(nextVisibleIds);
  const visibleSet = new Set(visible);
  let cursor = 0;
  const out = full.map((id) => (visibleSet.has(id) && cursor < visible.length ? visible[cursor++] : id));
  for (; cursor < visible.length; cursor++) {
    if (!out.includes(visible[cursor])) out.push(visible[cursor]);
  }
  return normalizeCliIdList(out);
}
