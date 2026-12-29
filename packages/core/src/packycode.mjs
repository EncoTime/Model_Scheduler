/**
 * PackyCode (PackyAPI) official channel adapter & compliance helpers.
 *
 * Based on PackyCode official documentation (https://docs.packyapi.ai/):
 *   - Official API endpoints: https://cf.api.fan (Global), https://slb-v1.api.fan (SLB Optimized)
 *   - Official Console URL:   https://www.packyapi.ai (NEVER valid as an API Base URL)
 *   - Public Pricing Catalog: GET https://www.packyapi.ai/api/pricing (models, groups, ratios, protocols)
 *   - Balance Query:          GET https://www.packyapi.ai/api/user/self with System Access Token + `New-Api-User` header
 *   - Group Compliance:       `cc`, `codex`, and `codex-sale` strictly forbid third-party / direct HTTP clients
 *                             to avoid account suspension under PackyAPI environment inspection.
 */

import { fetchWithRetry, formatNetworkError, isRetryableHttpStatus } from './net-retry.mjs';
import { safeShortMessage } from './redactor.mjs';
import {
  extractDeepErrorCode,
  extractDeepErrorMessage,
  extractDeepErrorStatus,
  extractDeepErrorType,
  extractErrorArrayText,
  extractObjectHttpStatus,
  firstMeaningfulText,
  firstNonEmptyString,
  hasMeaningfulErrorValue,
  meaningfulErrorType,
  safeJsonStringify,
} from './runners/base.mjs';

export const PACKYCODE_CONSOLE_URL = 'https://www.packyapi.ai';
export const PACKYCODE_PRICING_API_URL = 'https://www.packyapi.ai/api/pricing';
export const PACKYCODE_PRICING_PAGE_URL = 'https://www.packyapi.ai/pricing';
export const PACKYCODE_DOCS_URL = 'https://docs.packyapi.ai/';
export const PACKYCODE_MONITOR_URL = 'https://check.linux.do/group/Packy';

export const PACKYCODE_ENDPOINTS = Object.freeze([
  { id: 'cf', label: 'Global (cf.api.fan)', url: 'https://cf.api.fan' },
  { id: 'slb', label: 'SLB Optimized (slb-v1.api.fan)', url: 'https://slb-v1.api.fan' },
]);

/**
 * Official PackyCode groups where `thirdParty === false` (must strictly use official CLI directly).
 */
export const PACKYCODE_RESTRICTED_GROUPS = Object.freeze({
  cc: { requiredCli: 'claude', recommendedWireApi: 'anthropic', defaultRatio: 2.5 },
  codex: { requiredCli: 'codex', recommendedWireApi: 'responses', defaultRatio: 0.5 },
  'codex-sale': { requiredCli: 'codex', recommendedWireApi: 'responses', defaultRatio: 0.5 },
});

/**
 * Known third-party-friendly groups and their default wire API recommendations.
 */
export const PACKYCODE_GROUP_DEFAULTS = Object.freeze({
  cc: { thirdParty: false, requiredCli: 'claude', wireApi: 'anthropic', ratio: 2.5 },
  'cc-d': { thirdParty: true, requiredCli: '', wireApi: 'anthropic', ratio: 0.8 },
  'cc-sale': { thirdParty: true, requiredCli: '', wireApi: 'anthropic', ratio: 0.8 },
  'cc-expensive': { thirdParty: true, requiredCli: '', wireApi: 'anthropic', ratio: 2.8 },
  'claude-officially': { thirdParty: true, requiredCli: '', wireApi: 'anthropic', ratio: 7 },
  'aws-q': { thirdParty: true, requiredCli: '', wireApi: 'anthropic', ratio: 0.5 },
  codex: { thirdParty: false, requiredCli: 'codex', wireApi: 'responses', ratio: 0.5 },
  'codex-sale': { thirdParty: false, requiredCli: 'codex', wireApi: 'responses', ratio: 0.5 },
  'azure-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 5 },
  'deepseek-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
  'deepseek-sale': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
  gemini: { thirdParty: true, requiredCli: '', wireApi: 'gemini', ratio: 0.8 },
  'gemini-slb': { thirdParty: true, requiredCli: '', wireApi: 'gemini', ratio: 1 },
  'gemini-officially': { thirdParty: true, requiredCli: '', wireApi: 'gemini', ratio: 1 },
  'glm-sale': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
  'zai-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
  'grok-sale': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.3 },
  'grok-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 2.5 },
  'hunyuan-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.5 },
  'kimi-sale': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.5 },
  'kimi-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.95 },
  'mimo-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.8 },
  'minimax-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.5 },
  qwen: { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.8 },
  bailian: { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.8 },
  'typesafe-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
  'muse-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
});

const PRICING_CACHE_TTL_MS = 10 * 60 * 1000;
let cachedPricing = { fetchedAt: 0, payload: null };

function parseHost(rawUrl) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '';
  try {
    const normalized = /^https?:\/\//iu.test(s) ? s : `https://${s}`;
    return new URL(normalized).hostname.toLowerCase().replace(/\.$/u, '');
  } catch {
    return '';
  }
}

let pricingCacheGen = 0;
let inFlightPricing = null;
const PRICING_FORCE_BURST_GUARD_MS = 5_000;
const CONSOLE_TOKENS_CACHE_TTL_MS = 15_000;
const CONSOLE_TOKENS_PAGE_DELAY_MS = 150;
const consoleTokensCache = new Map();
const consoleTokensInFlight = new Map();
const dynamicRestrictedGroups = new Map();

function sleepBrief(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function isPackyHostname(host) {
  if (!host) return false;
  if (/^(?:[a-z0-9-]+\.)?api\.fan$/iu.test(host)) return true;
  if (/(?:^|\.)packyapi\.(?:ai|com)$/iu.test(host) || /(?:^|\.)packycode\.com$/iu.test(host)) return true;
  return false;
}

const LEGACY_PACKY_FIXED_TEMPLATE_IDS = new Set([
  'packycode-codex',
  'packycode-claude',
  'packycode-gemini',
]);

export function isPackyCodeProvider(provider, baseUrlOverride = '') {
  if (!provider && !baseUrlOverride) return false;
  const tpl = String(provider?.templateId ?? '').toLowerCase();
  const isPackyTpl = tpl === 'packycode' || tpl.startsWith('packycode-');
  const explicitUrl = String(baseUrlOverride || provider?.baseUrl || '').trim();
  if (explicitUrl) {
    const explicitHost = parseHost(explicitUrl);
    if (explicitHost) {
      if (isPackyHostname(explicitHost)) return true;
      const isLoopback =
        explicitHost === '127.0.0.1' ||
        explicitHost === 'localhost' ||
        explicitHost === '::1' ||
        explicitHost === '[::1]';
      return Boolean(isLoopback && isPackyTpl);
    }
  }
  const fallbackHost = parseHost(provider?.defaultBaseUrl || '');
  if (fallbackHost) return isPackyHostname(fallbackHost);
  return isPackyTpl;
}

/**
 * Returns true when a PackyCode provider operates in explicit unified multi-group mode
 * (`unifiedGroups: true`), where keys hold individual `tokenGroup` tags rather than
 * binding one group per provider.
 */
export function isUnifiedPackyProvider(provider, baseUrlOverride = '') {
  if (!isPackyCodeProvider(provider, baseUrlOverride)) return false;
  if (provider?.unifiedGroups !== true) return false;
  if (String(provider?.tokenGroup ?? '').trim()) return false;
  const tpl = String(provider?.templateId ?? '').trim().toLowerCase();
  if (LEGACY_PACKY_FIXED_TEMPLATE_IDS.has(tpl)) return false;
  return true;
}

/**
 * Resolve the recommended wire protocol (`chat` | `responses` | `anthropic` | `gemini`)
 * for a given PackyCode token group.
 */
export function resolvePackyGroupWireApi(groupId, pricingSummary = null) {
  const norm = String(groupId ?? '').trim().toLowerCase();
  if (!norm) return 'chat';
  if (Object.hasOwn(PACKYCODE_RESTRICTED_GROUPS, norm)) {
    return PACKYCODE_RESTRICTED_GROUPS[norm].recommendedWireApi;
  }
  if (Object.hasOwn(PACKYCODE_GROUP_DEFAULTS, norm)) {
    return PACKYCODE_GROUP_DEFAULTS[norm].wireApi;
  }
  if (pricingSummary && Array.isArray(pricingSummary.groups)) {
    const found = pricingSummary.groups.find((g) => String(g?.id ?? '').trim().toLowerCase() === norm);
    if (found?.recommendedWireApi) return found.recommendedWireApi;
  }
  if (/^(?:cc|claude)(?:$|-)|^aws-q$/u.test(norm)) return 'anthropic';
  if (/^codex(?:$|-)/u.test(norm)) return 'responses';
  if (/^gemini(?:$|-)/u.test(norm)) return 'gemini';
  return 'chat';
}

/**
 * Returns true if the URL points to the PackyCode web console (`www.packyapi.ai` / `packyapi.ai`),
 * which PackyCode explicitly forbids using as an API Base URL.
 */
export function isPackyConsoleUrl(rawUrl) {
  const host = parseHost(rawUrl);
  return /^(?:(?:www|docs)\.)?(?:packyapi\.(?:ai|com)|packycode\.com)$/iu.test(host);
}

/**
 * Given a PackyCode API Base URL, returns the alternate official endpoint for network failover:
 *   https://cf.api.fan[/v1] <-> https://slb-v1.api.fan[/v1]
 * Returns empty string if the URL is not one of the two official PackyCode endpoints.
 */
export function getAlternatePackyEndpoint(rawUrl) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '';
  try {
    const normalized = /^https?:\/\//iu.test(s) ? s : `https://${s}`;
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
    if (host === 'cf.api.fan') {
      parsed.hostname = 'slb-v1.api.fan';
      return parsed.toString().replace(/\/+$/u, '');
    }
    if (host === 'slb-v1.api.fan') {
      parsed.hostname = 'cf.api.fan';
      return parsed.toString().replace(/\/+$/u, '');
    }
    return '';
  } catch {
    return '';
  }
}

export function normalizePackyGroupList(raw) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        items = Array.isArray(parsed) ? parsed : trimmed.split(',');
      } catch {
        items = trimmed.split(',');
      }
    } else {
      items = trimmed.split(',');
    }
  } else {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const entry of items) {
    const parts = typeof entry === 'string' ? entry.split(',') : [String(entry ?? '')];
    for (const part of parts) {
      const g = part.trim().toLowerCase().slice(0, 40);
      if (!g || seen.has(g)) continue;
      seen.add(g);
      out.push(g);
      if (out.length >= 12) break;
    }
    if (out.length >= 12) break;
  }
  if (out.length > 1 && out.includes('auto')) {
    return out.filter((g) => g !== 'auto');
  }
  return out;
}

export function firstNonEmptyPackyGroups(...candidates) {
  for (const cand of candidates) {
    const list = normalizePackyGroupList(cand);
    if (list.length > 0) return list;
  }
  return [];
}

export function getKeyEffectivePackyGroups(keyEntry) {
  if (!keyEntry || typeof keyEntry !== 'object') return [];
  const list = Array.isArray(keyEntry.tokenGroups) && keyEntry.tokenGroups.length > 0
    ? keyEntry.tokenGroups
    : keyEntry.tokenGroup;
  return normalizePackyGroupList(list);
}

const DISJOINT_NON_RESTRICTED_MODEL_RE =
  /^(?:deepseek|glm|zai|minimax|qwen|kimi|moonshot|grok|gemini|hunyuan|mimo|baichuan|yi-|llama|mistral|command-)/iu;

export function findPackyModelRestrictedOverlap({
  keyGroups = [],
  targetGroup = '',
  targetModel = '',
  pricingSummary = null,
} = {}) {
  const normTarget = String(targetGroup ?? '').trim().toLowerCase();
  const normKeyGroups = normalizePackyGroupList(keyGroups);
  if (normKeyGroups.length === 0) return { restrictedGroup: '', requiredCli: '' };

  const otherRestricted = [];
  for (const g of normKeyGroups) {
    if (g === normTarget) continue;
    const meta = Object.hasOwn(PACKYCODE_RESTRICTED_GROUPS, g)
      ? PACKYCODE_RESTRICTED_GROUPS[g]
      : dynamicRestrictedGroups.get(g) || null;
    if (meta) otherRestricted.push({ group: g, requiredCli: meta.requiredCli || '' });
  }
  if (otherRestricted.length === 0) return { restrictedGroup: '', requiredCli: '' };

  const effectiveSummary =
    pricingSummary && Array.isArray(pricingSummary.groups)
      ? pricingSummary
      : cachedPricing?.payload
        ? extractPackyCatalogSummary(cachedPricing.payload)
        : null;
  const groupsById = new Map();
  if (effectiveSummary && Array.isArray(effectiveSummary.groups)) {
    for (const g of effectiveSummary.groups) {
      if (g?.id) groupsById.set(String(g.id).trim().toLowerCase(), g);
    }
  }

  const mLower = String(targetModel ?? '').trim().toLowerCase();
  for (const rg of otherRestricted) {
    const gMeta = groupsById.get(rg.group);
    const rgModels = Array.isArray(gMeta?.models) && gMeta.models.length > 0
      ? new Set(gMeta.models.map((m) => String(m ?? '').trim().toLowerCase()).filter(Boolean))
      : null;
    if (rgModels) {
      if (!mLower || rgModels.has(mLower)) {
        return { restrictedGroup: rg.group, requiredCli: rg.requiredCli };
      }
      continue;
    }
    if (!mLower) return { restrictedGroup: rg.group, requiredCli: rg.requiredCli };
    if (rg.requiredCli === 'claude' && /claude|anthropic|sonnet|opus|haiku/iu.test(mLower)) {
      return { restrictedGroup: rg.group, requiredCli: rg.requiredCli };
    }
    if (rg.requiredCli === 'codex' && /^(?:gpt-|o[134](?:-|$)|codex|chatgpt)/iu.test(mLower)) {
      return { restrictedGroup: rg.group, requiredCli: rg.requiredCli };
    }
    if (!DISJOINT_NON_RESTRICTED_MODEL_RE.test(mLower)) {
      return { restrictedGroup: rg.group, requiredCli: rg.requiredCli };
    }
  }
  return { restrictedGroup: '', requiredCli: '' };
}

/**
 * Evaluate group compliance rules for a PackyCode provider (or a specific key/slot token group).
 * Restricted groups (`cc`, `codex`, `codex-sale`) MUST strictly use their official CLI directly
 * and MUST NOT fall back to direct HTTP calls or bare `/v1/models` HTTP probes.
 * Unified PackyCode entries with an unknown/unconfirmed group also set `skipHttpProbe: true`
 * so bare HTTP probes never leak a restricted key to the API gateway.
 */
export function getPackyGroupCompliance(
  provider,
  baseUrlOverride = '',
  {
    tokenGroupOverride = '',
    autoGroups = null,
    keyTokenGroups = null,
    targetModel = '',
    pricingSummary = null,
  } = {},
) {
  if (!isPackyCodeProvider(provider, baseUrlOverride)) {
    return {
      isPacky: false,
      group: '',
      restricted: false,
      requiredCli: '',
      recommendedWireApi: '',
      skipHttpProbe: false,
      allowDirectHttp: true,
      overlapRestrictedGroup: '',
    };
  }
  const overrideGroup = String(tokenGroupOverride ?? '').trim().toLowerCase();
  const rawGroup = String(provider?.tokenGroup ?? '').trim().toLowerCase();
  const tpl = String(provider?.templateId ?? '').toLowerCase();
  const legacyTplGroup =
    tpl === 'packycode-codex'
      ? 'codex'
      : tpl === 'packycode-claude'
        ? 'cc'
        : tpl === 'packycode-gemini'
          ? 'gemini'
          : '';
  const inferredGroup = overrideGroup || rawGroup || legacyTplGroup;

  const allKeyGroups = normalizePackyGroupList([
    ...(Array.isArray(keyTokenGroups) ? keyTokenGroups : []),
    ...(Array.isArray(autoGroups) ? autoGroups : []),
  ]);

  let restrictedMeta = Object.hasOwn(PACKYCODE_RESTRICTED_GROUPS, inferredGroup)
    ? PACKYCODE_RESTRICTED_GROUPS[inferredGroup]
    : dynamicRestrictedGroups.get(inferredGroup) || null;
  let overlapRestrictedGroup = '';
  if (!restrictedMeta && inferredGroup === 'auto' && Array.isArray(autoGroups)) {
    for (const ag of autoGroups) {
      const agNorm = String(ag ?? '').trim().toLowerCase();
      if (Object.hasOwn(PACKYCODE_RESTRICTED_GROUPS, agNorm)) {
        restrictedMeta = PACKYCODE_RESTRICTED_GROUPS[agNorm];
        break;
      }
      if (dynamicRestrictedGroups.has(agNorm)) {
        restrictedMeta = dynamicRestrictedGroups.get(agNorm);
        break;
      }
    }
  }
  if (!restrictedMeta && inferredGroup && inferredGroup !== 'auto' && allKeyGroups.length > 0) {
    const overlap = findPackyModelRestrictedOverlap({
      keyGroups: allKeyGroups,
      targetGroup: inferredGroup,
      targetModel,
      pricingSummary,
    });
    if (overlap.restrictedGroup) {
      restrictedMeta = {
        requiredCli: overlap.requiredCli,
        recommendedWireApi: resolvePackyGroupWireApi(overlap.restrictedGroup, pricingSummary),
      };
      overlapRestrictedGroup = overlap.restrictedGroup;
    }
  }
  const groupMeta = Object.hasOwn(PACKYCODE_GROUP_DEFAULTS, inferredGroup)
    ? PACKYCODE_GROUP_DEFAULTS[inferredGroup]
    : null;

  const hasResolvedAutoGroups =
    inferredGroup !== 'auto' || (Array.isArray(autoGroups) && autoGroups.length > 0);
  const anyKeyGroupRestricted = allKeyGroups.some(
    (g) => Object.hasOwn(PACKYCODE_RESTRICTED_GROUPS, g) || dynamicRestrictedGroups.has(g),
  );

  return {
    isPacky: true,
    group: inferredGroup,
    restricted: Boolean(restrictedMeta),
    requiredCli: restrictedMeta?.requiredCli || '',
    recommendedWireApi: restrictedMeta?.recommendedWireApi || groupMeta?.wireApi || '',
    skipHttpProbe: Boolean(restrictedMeta || anyKeyGroupRestricted || !inferredGroup || !hasResolvedAutoGroups),
    allowDirectHttp: Boolean(!restrictedMeta && inferredGroup && hasResolvedAutoGroups),
    overlapRestrictedGroup,
  };
}

/**
 * Map PackyCode `supported_endpoint_types` to Model_Scheduler `wireApi` identifiers.
 */
export function mapPackyEndpointsToWireApis(endpoints = []) {
  const set = new Set();
  for (const ep of endpoints || []) {
    const lower = String(ep ?? '').trim().toLowerCase();
    if (lower === 'anthropic') set.add('anthropic');
    else if (lower === 'openai-response' || lower === 'responses') set.add('responses');
    else if (lower === 'openai') set.add('chat');
    else if (lower === 'gemini') set.add('gemini');
  }
  return [...set];
}

export function clearPackyPricingCache() {
  pricingCacheGen++;
  cachedPricing = { fetchedAt: 0, payload: null, clockOffsetMs: 0 };
  inFlightPricing = null;
  dynamicRestrictedGroups.clear();
}

export function clearPackyConsoleTokensCache() {
  consoleTokensCache.clear();
  consoleTokensInFlight.clear();
}

/**
 * Fetch and cache PackyCode's official public pricing & group catalog (`/api/pricing`).
 * Requires zero authentication and works cleanly even when `/v1/models` fails on Codex/CC groups.
 */
export async function fetchPackyPricingCatalog({
  fetchImpl = fetch,
  timeoutMs = 12_000,
  forceRefresh = false,
  now,
} = {}) {
  const hasExplicitNow = now !== undefined;
  const reqNow = hasExplicitNow ? now : Date.now();
  const ageMs = reqNow - cachedPricing.fetchedAt;
  if (
    cachedPricing.payload &&
    ageMs >= 0 &&
    ((!forceRefresh && ageMs < PRICING_CACHE_TTL_MS) ||
      (forceRefresh && !hasExplicitNow && ageMs < PRICING_FORCE_BURST_GUARD_MS))
  ) {
    return {
      ok: true,
      cached: true,
      payload: cachedPricing.payload,
      fetchedAt: cachedPricing.fetchedAt,
      clockOffsetMs: cachedPricing.clockOffsetMs || 0,
      error: '',
    };
  }
  if (inFlightPricing && fetchImpl === fetch) {
    return inFlightPricing;
  }

  if (forceRefresh) {
    pricingCacheGen++;
  }
  const startGen = pricingCacheGen;
  const run = (async () => {
    const started = Date.now();
    try {
      const { response: res, data } = await fetchWithRetry(PACKYCODE_PRICING_API_URL, {
        fetchImpl,
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        timeoutMs,
        maxRetries: 2,
        shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
        readBody: 'text',
      });
      const completedAt = Date.now();
      const latencyMs = completedAt - started;
      const recordedAt = hasExplicitNow ? reqNow : completedAt;
      const dateHeader = res.headers?.get?.('date');
      const serverMs = dateHeader ? Date.parse(dateHeader) : NaN;
      const rawOffset = Number.isFinite(serverMs) ? serverMs - completedAt : 0;
      // Ignore tiny <2s network jitter or implausible >24h header drift.
      const clockOffsetMs = Math.abs(rawOffset) >= 2_000 && Math.abs(rawOffset) <= 24 * 60 * 60 * 1000 ? rawOffset : 0;
      const text = typeof data === 'string' ? data : '';
      if (!res.ok) {
        return {
          ok: false,
          cached: false,
          latencyMs,
          status: res.status,
          payload: null,
          clockOffsetMs,
          error: `PackyCode pricing API returned HTTP ${res.status}`,
        };
      }
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        return {
          ok: false,
          cached: false,
          latencyMs,
          status: res.status,
          payload: null,
          clockOffsetMs,
          error: 'PackyCode pricing API returned non-JSON payload.',
        };
      }
      const statusStr = String(json?.status ?? '').trim().toLowerCase();
      const envHttp = (() => {
        if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
        const direct = extractObjectHttpStatus(json);
        if (direct !== null && direct >= 400) return direct;
        const errS = extractDeepErrorStatus(json.error);
        if (errS !== null && errS >= 400) return errS;
        const errsS = extractDeepErrorStatus(json.errors);
        if (errsS !== null && errsS >= 400) return errsS;
        const dataS = !Array.isArray(json.data) ? extractDeepErrorStatus(json.data) : null;
        if (dataS !== null && dataS >= 400) return dataS;
        return direct ?? errS ?? errsS ?? dataS;
      })();
      const hasFailedHttp = envHttp !== null && envHttp >= 400;
      if (
        json &&
        typeof json === 'object' &&
        !Array.isArray(json) &&
        (hasFailedHttp ||
          json.ok === false ||
          json.success === false ||
          json.status === false ||
          json.code === false ||
          statusStr === 'error' ||
          statusStr === 'failed' ||
          hasMeaningfulErrorValue(json.error) ||
          hasMeaningfulErrorValue(json.errors))
      ) {
        const errMsg =
          extractDeepErrorMessage(json.error, 0, new Set(), { descriptiveOnly: true }) ||
          firstNonEmptyString(json.message, json.msg, json.detail) ||
          (hasFailedHttp ? `PackyCode pricing API returned HTTP ${envHttp}` : '') ||
          extractErrorArrayText(json.errors, 0, new Set(), { descriptiveOnly: true }) ||
          extractDeepErrorMessage(json.error) ||
          firstMeaningfulText(json.message, json.msg, json.detail) ||
          extractErrorArrayText(json.error) ||
          extractErrorArrayText(json.errors) ||
          extractDeepErrorCode(json.error) ||
          extractDeepErrorType(json.error) ||
          (typeof json.error === 'number' && Number.isFinite(json.error) && json.error !== 0 ? String(json.error) : '') ||
          safeJsonStringify(hasMeaningfulErrorValue(json.error) ? json.error : json) ||
          'PackyCode pricing API returned an error envelope.';
        return {
          ok: false,
          cached: false,
          latencyMs,
          status: hasFailedHttp ? envHttp : res.status,
          payload: null,
          clockOffsetMs,
          error: errMsg,
        };
      }
      if (!json || !Array.isArray(json.data)) {
        return {
          ok: false,
          cached: false,
          latencyMs,
          status: res.status,
          payload: null,
          clockOffsetMs,
          error: 'Unexpected PackyCode pricing schema.',
        };
      }
      if (startGen === pricingCacheGen) {
        cachedPricing = { fetchedAt: recordedAt, payload: json, clockOffsetMs };
      }
      return { ok: true, cached: false, fetchedAt: recordedAt, latencyMs, status: res.status, payload: json, clockOffsetMs, error: '' };
    } catch (err) {
      const isAbort = Boolean(err?.timedOut) || err?.name === 'AbortError';
      return {
        ok: false,
        cached: false,
        latencyMs: Date.now() - started,
        status: null,
        payload: null,
        clockOffsetMs: 0,
        error: isAbort ? 'PackyCode pricing API request timed out.' : formatNetworkError(err),
      };
    }
  })();

  if (fetchImpl === fetch) {
    inFlightPricing = run;
    try {
      return await run;
    } finally {
      if (inFlightPricing === run) {
        inFlightPricing = null;
      }
    }
  }
  return run;
}

/**
 * Extract structured group metadata and model list from a PackyCode `/api/pricing` payload.
 */
export function extractPackyCatalogSummary(payload, { tokenGroup = '', wireApi = '' } = {}) {
  const items = Array.isArray(payload?.data) ? payload.data : [];
  const usable = payload?.usable_group && typeof payload.usable_group === 'object' ? payload.usable_group : {};
  const ratios = payload?.group_ratio && typeof payload.group_ratio === 'object' ? payload.group_ratio : {};
  const overrides =
    payload?.model_group_endpoints && typeof payload.model_group_endpoints === 'object'
      ? payload.model_group_endpoints
      : {};
  const inactive = new Set(
    Array.isArray(payload?.inactive_groups)
      ? payload.inactive_groups.map((g) => String(g ?? '').trim().toLowerCase()).filter(Boolean)
      : [],
  );

  const endpointsFor = (groupName, item) => {
    const groupOv = Object.hasOwn(overrides, groupName) ? overrides[groupName] : null;
    const ov = groupOv && typeof groupOv === 'object' && Object.hasOwn(groupOv, item.model_name)
      ? groupOv[item.model_name]
      : null;
    if (Array.isArray(ov) && ov.length > 0) return ov;
    return Array.isArray(item.supported_endpoint_types) ? item.supported_endpoint_types : [];
  };

  // Pre-index items by lowercase group name in O(M) instead of filtering O(G * M)
  const itemsByGroup = new Map();
  for (const item of items) {
    if (!Array.isArray(item?.enable_groups)) continue;
    for (const grpName of item.enable_groups) {
      const key = String(grpName ?? '').trim().toLowerCase();
      if (!key) continue;
      let arr = itemsByGroup.get(key);
      if (!arr) {
        arr = [];
        itemsByGroup.set(key, arr);
      }
      arr.push(item);
    }
  }

  // Build group summaries (excluding purely non-text/incompatible groups like image/video/systemone-only)
  const groups = [];
  for (const [name, desc] of Object.entries(usable)) {
    const lowerKey = String(name).trim().toLowerCase();
    if (inactive.has(lowerKey)) continue;
    const groupItems = itemsByGroup.get(lowerKey) || [];
    const epSet = new Set();
    const modelIds = [];
    for (const item of groupItems) {
      const eps = endpointsFor(name, item);
      const wires = mapPackyEndpointsToWireApis(eps);
      if (wires.length === 0) continue; // skip image/video/systemone-only models
      for (const w of wires) epSet.add(w);
      if (typeof item?.model_name === 'string' && item.model_name.trim()) {
        modelIds.push(item.model_name.trim());
      }
    }
    if (modelIds.length === 0) continue;
    const uniqueModels = [...new Set(modelIds)].sort((a, b) => a.localeCompare(b));
    const supportedWireApis = [...epSet];
    const lowerName = name.toLowerCase();
    let restrictedMeta = Object.hasOwn(PACKYCODE_RESTRICTED_GROUPS, lowerName)
      ? PACKYCODE_RESTRICTED_GROUPS[lowerName]
      : null;
    if (!restrictedMeta) {
      const explicitThirdPartyFalse =
        payload?.group_third_party &&
        typeof payload.group_third_party === 'object' &&
        Object.hasOwn(payload.group_third_party, name) &&
        payload.group_third_party[name] === false;
      const inRestrictedList =
        Array.isArray(payload?.restricted_groups) &&
        payload.restricted_groups.some((g) => String(g ?? '').trim().toLowerCase() === lowerName);
      const descText = String(desc ?? '').trim();
      const descForbidsThirdParty =
        /(?:禁止|不支持|严禁)\s*第三方|仅限\s*(?:官方\s*)?(?:Claude\s*Code|Codex)\s*(?:CLI|客户端)|official\s+cli\s+only|forbid[s]?\s+third[- ]party/iu.test(
          descText,
        );
      if (explicitThirdPartyFalse || inRestrictedList || descForbidsThirdParty) {
        const reqCli = /codex/iu.test(lowerName) || /codex/iu.test(descText) ? 'codex' : 'claude';
        restrictedMeta = {
          requiredCli: reqCli,
          recommendedWireApi: reqCli === 'codex' ? 'responses' : 'anthropic',
          defaultRatio: null,
        };
        dynamicRestrictedGroups.set(lowerName, restrictedMeta);
      }
    }
    const restricted = Boolean(restrictedMeta);
    const defaultMeta = Object.hasOwn(PACKYCODE_GROUP_DEFAULTS, lowerName)
      ? PACKYCODE_GROUP_DEFAULTS[lowerName]
      : null;
    const recommendedWireApi =
      restrictedMeta?.recommendedWireApi ||
      defaultMeta?.wireApi ||
      (supportedWireApis.includes('anthropic')
        ? 'anthropic'
        : supportedWireApis.includes('responses')
          ? 'responses'
          : supportedWireApis.includes('gemini')
            ? 'gemini'
            : 'chat');

    const ratioVal =
      Object.hasOwn(ratios, name) && typeof ratios[name] === 'number' && Number.isFinite(ratios[name])
        ? ratios[name]
        : defaultMeta?.ratio ?? null;
    groups.push({
      id: name,
      description: String(desc ?? '').trim(),
      ratio: ratioVal,
      thirdParty: !restricted,
      requiredCli: restrictedMeta?.requiredCli || '',
      supportedWireApis,
      recommendedWireApi,
      modelCount: uniqueModels.length,
      models: uniqueModels,
    });
  }

  groups.sort((a, b) => a.id.localeCompare(b.id));

  // Filter models for the requested tokenGroup (or wireApi fallback)
  const normGroup = String(tokenGroup ?? '').trim().toLowerCase();
  const matchedGroup = normGroup ? groups.find((g) => g.id.toLowerCase() === normGroup) || null : null;

  let models = [];
  if (normGroup) {
    models = matchedGroup ? matchedGroup.models : [];
  } else {
    const modelSet = new Set();
    const activeGroupNamesLower = new Set(groups.map((g) => g.id.toLowerCase()));
    const hasUsableMap = Object.keys(usable).length > 0;
    for (const item of items) {
      if (typeof item?.model_name !== 'string' || !item.model_name.trim()) continue;
      if (Array.isArray(item.enable_groups) && item.enable_groups.length > 0) {
        const lowerGroups = item.enable_groups
          .map((g) => String(g ?? '').trim().toLowerCase())
          .filter(Boolean);
        const allInactive = lowerGroups.length > 0 && lowerGroups.every((g) => inactive.has(g));
        if (allInactive) continue;
        if (hasUsableMap && !lowerGroups.some((g) => activeGroupNamesLower.has(g))) continue;
      }
      const wires = mapPackyEndpointsToWireApis(item.supported_endpoint_types || []);
      if (wires.length === 0) continue;
      if (wireApi && !wires.includes(wireApi)) continue;
      modelSet.add(item.model_name.trim());
    }
    models = [...modelSet].sort((a, b) => a.localeCompare(b));
  }

  return {
    groups,
    selectedGroup: matchedGroup,
    models,
    catalogVersion: payload?.catalog_version || null,
  };
}

/**
 * PackyCode official OpenCode provider options (`advanced/OpenCode.md`):
 * ensures prompt cache keys remain sticky across turns on PackyCode gateways.
 */
export function buildPackyOpencodeProviderOptions() {
  return { setCacheKey: true };
}

function normalizeConsoleOrigin(rawUrl) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '';
  try {
    const normalized = /^https?:\/\//iu.test(s) ? s : `https://${s}`;
    const u = new URL(normalized);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

function normalizeModelLimitsList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((v) => String(v ?? '').trim()).filter(Boolean))];
  }
  if (typeof raw === 'string') {
    return [...new Set(raw.split(',').map((v) => v.trim()).filter(Boolean))];
  }
  if (typeof raw === 'object') {
    return [...new Set(Object.entries(raw).filter(([, v]) => Boolean(v)).map(([k]) => k.trim()).filter(Boolean))];
  }
  return [];
}

function normalizeTokenListItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const maskedKey = String(raw.key ?? '').trim();
  const keyPrefix = String(raw.key_prefix ?? '').trim();
  const keyHint = String(raw.key_hint ?? '').trim();
  const groupMode = String(raw.group_mode ?? '').trim().toLowerCase();
  const rawGroups = firstNonEmptyPackyGroups(raw.groups, raw.group_list, raw.group, raw.token_group);
  const autoGroups = normalizePackyGroupList(raw.auto_groups);
  const resolvedGroups =
    rawGroups.length === 1 && rawGroups[0] === 'auto' && autoGroups.length > 0
      ? autoGroups
      : rawGroups;
  const group = resolvedGroups[0] || rawGroups[0] || '';
  const name = String(raw.name ?? '').trim().slice(0, 60);
  const status = Number.isFinite(Number(raw.status)) ? Number(raw.status) : 1;
  const remainQuota = Number.isFinite(Number(raw.remain_quota)) ? Number(raw.remain_quota) : 0;
  const usedQuota = Number.isFinite(Number(raw.used_quota)) ? Number(raw.used_quota) : 0;
  const unlimitedQuota = Boolean(raw.unlimited_quota);
  const expiredTime = Number.isFinite(Number(raw.expired_time)) ? Number(raw.expired_time) : -1;
  const modelLimitsEnabled = Boolean(raw.model_limits_enabled);
  const modelLimits = normalizeModelLimitsList(raw.model_limits);
  return {
    id: raw.id ?? null,
    name,
    maskedKey,
    keyPrefix,
    keyHint,
    groupMode,
    group,
    groups: resolvedGroups,
    autoGroups,
    status,
    remainQuota,
    usedQuota,
    unlimitedQuota,
    expiredTime,
    modelLimitsEnabled,
    modelLimits,
  };
}

/**
 * Fetch token metadata (including exact `group` and `auto_groups`) from the official PackyCode / New-API
 * console endpoint: `GET <consoleOrigin>/api/token/?p=<page>&size=100`
 * Uses System Access Token + `New-Api-User` header (same credentials as console balance queries).
 * Paginates up to 3 pages (300 tokens).
 */
export async function fetchPackyConsoleTokens({
  consoleUrl = PACKYCODE_CONSOLE_URL,
  systemAccessToken = '',
  userId = '',
  timeoutMs = 12_000,
  fetchImpl = fetch,
  forceRefresh = false,
} = {}) {
  const origin = normalizeConsoleOrigin(consoleUrl || PACKYCODE_CONSOLE_URL);
  const token = String(systemAccessToken ?? '').trim();
  const uid = String(userId ?? '').trim();
  if (!origin) {
    return { ok: false, tokens: [], errorCode: 'no_url', error: 'Console URL is empty or invalid.' };
  }
  if (!token || !uid) {
    return { ok: false, tokens: [], errorCode: 'needs_system_token', error: 'System Access Token and User ID are required.' };
  }

  const useCache = fetchImpl === fetch;
  const cacheKey = useCache ? `${origin}|${uid}|${token.slice(0, 8)}:${token.length}:${token.slice(-6)}` : '';
  if (useCache) {
    const cached = consoleTokensCache.get(cacheKey);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAtMs < CONSOLE_TOKENS_CACHE_TTL_MS) {
      return cached.result;
    }
    const inflight = consoleTokensInFlight.get(cacheKey);
    if (inflight) return inflight;
  }

  const runFetch = async () => {
    const pageSize = 100;
    const maxPages = 3;
    const collected = [];
    const seenKeys = new Set();
    let page = 0;

    for (let reqIdx = 0; reqIdx < maxPages; reqIdx++) {
      if (reqIdx > 0) await sleepBrief(CONSOLE_TOKENS_PAGE_DELAY_MS);
      const url = `${origin}/api/token/?p=${page}&size=${pageSize}`;
    let res;
    let data;
    try {
      ({ response: res, data } = await fetchWithRetry(url, {
        fetchImpl,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'New-Api-User': uid,
          Accept: 'application/json',
        },
        redirect: 'error',
        timeoutMs,
        maxRetries: 1,
        shouldRetryResponse: (r) => r.status !== 429 && isRetryableHttpStatus(r.status),
        readBody: 'text',
      }));
    } catch (err) {
      const isAbort = Boolean(err?.timedOut) || err?.name === 'AbortError';
      return {
        ok: false,
        tokens: [],
        status: null,
        errorCode: 'network_error',
        error: safeShortMessage(isAbort ? 'Request timed out' : formatNetworkError(err), [token], 140),
      };
    }

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        tokens: [],
        status: res.status,
        errorCode: 'auth_failed',
        error: safeShortMessage(`HTTP ${res.status}: Invalid System Access Token or User ID`, [token], 140),
      };
    }
    if (res.status === 429) {
      return {
        ok: false,
        tokens: [],
        status: 429,
        errorCode: 'rate_limited',
        error: safeShortMessage('HTTP 429: Rate limited', [token], 140),
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        tokens: [],
        status: res.status,
        errorCode: res.status === 404 ? 'unsupported' : 'query_failed',
        error: safeShortMessage(`HTTP ${res.status}`, [token], 140),
      };
    }

    let json = null;
    try {
      json = JSON.parse(typeof data === 'string' ? data : '');
    } catch {
      return {
        ok: false,
        tokens: [],
        status: res.status,
        errorCode: 'query_failed',
        error: 'Console token list returned non-JSON response.',
      };
    }

    const envHttp = json && typeof json === 'object' && !Array.isArray(json)
      ? extractDeepErrorStatus(json.error) ?? extractObjectHttpStatus(json)
      : null;
    const hasFailedEnvHttp = envHttp !== null && envHttp >= 400;
    if (
      json &&
      typeof json === 'object' &&
      !Array.isArray(json) &&
      (hasFailedEnvHttp ||
        json.success === false ||
        json.ok === false ||
        json.code === false ||
        hasMeaningfulErrorValue(json.error) ||
        hasMeaningfulErrorValue(json.errors))
    ) {
      const errMsg =
        extractDeepErrorMessage(json.error, 0, new Set(), { descriptiveOnly: true }) ||
        firstNonEmptyString(json.message, json.msg, json.detail) ||
        extractErrorArrayText(json.errors, 0, new Set(), { descriptiveOnly: true }) ||
        extractDeepErrorMessage(json.error) ||
        firstMeaningfulText(json.message, json.msg, json.detail) ||
        (hasFailedEnvHttp ? `HTTP ${envHttp}` : 'Console token query failed.');
      return {
        ok: false,
        tokens: [],
        status: hasFailedEnvHttp ? envHttp : res.status,
        errorCode: envHttp === 401 || envHttp === 403 ? 'auth_failed' : envHttp === 429 ? 'rate_limited' : 'query_failed',
        error: safeShortMessage(errMsg, [token], 140),
      };
    }

    let rawItems = [];
    let totalCount = null;
    let reportedPage = null;
    if (Array.isArray(json?.data?.items)) {
      rawItems = json.data.items;
      if (Number.isFinite(Number(json.data.total))) totalCount = Number(json.data.total);
      if (Number.isFinite(Number(json.data.page))) reportedPage = Number(json.data.page);
    } else if (Array.isArray(json?.data)) {
      rawItems = json.data;
    } else if (Array.isArray(json?.items)) {
      rawItems = json.items;
      if (Number.isFinite(Number(json.total))) totalCount = Number(json.total);
      if (Number.isFinite(Number(json.page))) reportedPage = Number(json.page);
    } else if (json?.data === null || json?.data === undefined) {
      rawItems = [];
    } else {
      return {
        ok: false,
        tokens: [],
        status: res.status,
        errorCode: 'query_failed',
        error: 'Unexpected console token list schema.',
      };
    }

    let addedOnPage = 0;
    for (const item of rawItems) {
      const norm = normalizeTokenListItem(item);
      if (!norm) continue;
      const dedupId =
        norm.id !== null && norm.id !== undefined && String(norm.id).trim() !== ''
          ? `id:${norm.id}`
          : `key:${norm.maskedKey || ''}|${norm.keyHint || ''}|${norm.name || ''}|${norm.group || ''}`;
      if (seenKeys.has(dedupId)) continue;
      seenKeys.add(dedupId);
      collected.push(norm);
      addedOnPage++;
    }

      if (page === 0 && rawItems.length === 0 && totalCount === null && reqIdx === 0) {
        page = 1;
        continue;
      }
      if (rawItems.length < pageSize || addedOnPage === 0) break;
      if (totalCount !== null && collected.length >= totalCount) break;
      if (page === 0 && reportedPage === 1) {
        page = 2;
      } else {
        page += 1;
      }
    }

    const result = { ok: true, tokens: collected, errorCode: '', error: '' };
    if (useCache) {
      consoleTokensCache.set(cacheKey, { fetchedAtMs: Date.now(), result });
    }
    return result;
  };

  if (!useCache) {
    return runFetch();
  }
  const promise = runFetch().finally(() => {
    if (consoleTokensInFlight.get(cacheKey) === promise) {
      consoleTokensInFlight.delete(cacheKey);
    }
  });
  consoleTokensInFlight.set(cacheKey, promise);
  return promise;
}

function stripSkPrefix(val) {
  return String(val ?? '').trim().replace(/^sk-/iu, '');
}

/**
 * Matches a raw PackyCode / New-API API key against a masked key string returned by `/api/token/`.
 * Upstream New-API strips `sk-` before masking (`key[:4] + "**********" + key[-4:]`, or for <=8 chars
 * `key[:2] + "****" + key[-2:]`), so both stripped and unstripped forms are checked.
 */
export function matchesMaskedPackyKey(rawApiKey, maskedKey, { keyPrefix = '', keyHint = '' } = {}) {
  const raw = String(rawApiKey ?? '').trim();
  if (!raw) return false;
  const masked = String(maskedKey ?? '').trim();
  const rawNoSk = stripSkPrefix(raw);

  const checkPattern = (candidate, pattern) => {
    const m = /^([A-Za-z0-9_-]+)(?:\*{2,}|\.{2,})([A-Za-z0-9_-]+)$/u.exec(pattern);
    if (!m) return false;
    const [, prefix, suffix] = m;
    if (candidate.length < prefix.length + suffix.length) return false;
    return candidate.startsWith(prefix) && candidate.endsWith(suffix);
  };

  if (masked) {
    if (raw === masked) return true;
    const maskedNoSk = stripSkPrefix(masked);
    if (rawNoSk && maskedNoSk && rawNoSk === maskedNoSk) return true;
    if (checkPattern(rawNoSk, maskedNoSk)) return true;
    if (checkPattern(raw, masked)) return true;
  }

  const hint = String(keyHint ?? '').trim();
  if (hint) {
    const normPrefix = String(keyPrefix ?? '').trim();
    const schemeMatch = /^([A-Za-z0-9]+)-/u.exec(raw);
    if (normPrefix && schemeMatch && schemeMatch[1].toLowerCase() !== normPrefix.toLowerCase()) {
      return false;
    }
    const rawBody =
      normPrefix && raw.toLowerCase().startsWith(`${normPrefix.toLowerCase()}-`)
        ? raw.slice(normPrefix.length + 1)
        : rawNoSk;
    if (raw === keyHint || raw === hint || rawBody === hint) return true;
    if (checkPattern(rawBody, hint) || checkPattern(raw, hint)) return true;
    if (
      hint.length >= 4 &&
      hint.length % 2 === 0 &&
      /^[A-Za-z0-9_-]+$/u.test(hint)
    ) {
      const half = hint.length / 2;
      if (rawBody.length >= hint.length && rawBody.startsWith(hint.slice(0, half)) && rawBody.endsWith(hint.slice(-half))) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Match a raw API key against the list returned by `fetchPackyConsoleTokens()`.
 * Applies deterministic tie-breaking using `tokenUsage` metadata if multiple keys share prefix/suffix.
 */
export function matchPackyKeyInConsoleTokens(apiKey, consoleTokens = [], tokenUsage = null) {
  if (!apiKey || !Array.isArray(consoleTokens) || consoleTokens.length === 0) {
    return { matched: false, ambiguous: false, token: null, group: '', groups: [], autoGroups: [], tokenName: '' };
  }
  const matches = consoleTokens.filter(
    (item) =>
      item &&
      matchesMaskedPackyKey(apiKey, item.maskedKey, {
        keyPrefix: item.keyPrefix,
        keyHint: item.keyHint,
      }),
  );
  if (matches.length === 0) {
    return { matched: false, ambiguous: false, token: null, group: '', groups: [], autoGroups: [], tokenName: '' };
  }
  if (matches.length === 1) {
    const tok = matches[0];
    const groups = Array.isArray(tok.groups) && tok.groups.length > 0 ? tok.groups : tok.group ? [tok.group] : [];
    return {
      matched: true,
      ambiguous: false,
      token: tok,
      group: groups[0] || tok.group || '',
      groups,
      autoGroups: tok.autoGroups || [],
      tokenName: tok.name || '',
    };
  }

  let pool = matches;
  if (tokenUsage?.tokenName) {
    const byName = pool.filter((t) => t.name === tokenUsage.tokenName);
    if (byName.length > 0) pool = byName;
  }
  if (pool.length > 1) {
    const activeOnly = pool.filter((t) => t.status === 1);
    if (activeOnly.length > 0) pool = activeOnly;
  }
  if (pool.length > 1 && typeof tokenUsage?.unlimited === 'boolean') {
    const byUnlim = pool.filter((t) => Boolean(t.unlimitedQuota) === tokenUsage.unlimited);
    if (byUnlim.length > 0) pool = byUnlim;
  }
  if (pool.length > 1 && typeof tokenUsage?.used === 'number' && Number.isFinite(tokenUsage.used)) {
    const usedQuotaUnits = Math.round(tokenUsage.used * 500_000);
    const ranked = pool
      .map((t) => ({ t, diff: Math.abs((Number(t.usedQuota) || 0) - usedQuotaUnits) }))
      .sort((a, b) => a.diff - b.diff);
    if (ranked[0].diff < ranked[1].diff) {
      pool = [ranked[0].t];
    }
  }
  if (pool.length === 1) {
    const tok = pool[0];
    const groups = Array.isArray(tok.groups) && tok.groups.length > 0 ? tok.groups : tok.group ? [tok.group] : [];
    return {
      matched: true,
      ambiguous: false,
      token: tok,
      group: groups[0] || tok.group || '',
      groups,
      autoGroups: tok.autoGroups || [],
      tokenName: tok.name || '',
    };
  }
  return { matched: false, ambiguous: true, token: null, group: '', groups: [], autoGroups: [], tokenName: '' };
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Tier-3 best-effort group hint inference using token name and `model_limits`.
 * Always tagged as `source: 'inferred'` — never treated as confirmed until the user confirms.
 */
export function inferPackyKeyGroupFromHints({
  tokenName = '',
  modelLimits = [],
  modelLimitsEnabled = false,
  pricingPayload = null,
} = {}) {
  const usableGroupsMap =
    pricingPayload?.usable_group && typeof pricingPayload.usable_group === 'object'
      ? pricingPayload.usable_group
      : {};
  const inactive = new Set(
    Array.isArray(pricingPayload?.inactive_groups)
      ? pricingPayload.inactive_groups.map((g) => String(g ?? '').trim().toLowerCase()).filter(Boolean)
      : [],
  );

  // 1. Model whitelist intersection against active pricing catalog
  const limits = Array.isArray(modelLimits) ? modelLimits.map((m) => String(m ?? '').trim().toLowerCase()).filter(Boolean) : [];
  if (modelLimitsEnabled && limits.length > 0 && Array.isArray(pricingPayload?.data)) {
    const limitSet = new Set(limits);
    const groupsContaining = new Map();
    for (const item of pricingPayload.data) {
      const mName = String(item?.model_name ?? '').trim().toLowerCase();
      if (!mName || !limitSet.has(mName) || !Array.isArray(item.enable_groups)) continue;
      for (const g of item.enable_groups) {
        const gLower = String(g ?? '').trim().toLowerCase();
        if (!gLower || inactive.has(gLower)) continue;
        if (!groupsContaining.has(gLower)) groupsContaining.set(gLower, new Set());
        groupsContaining.get(gLower).add(mName);
      }
    }
    const exactCovering = [...groupsContaining.entries()]
      .filter(([, covered]) => limits.every((m) => covered.has(m)))
      .map(([g]) => g);
    if (exactCovering.length === 1) {
      return { group: exactCovering[0], source: 'inferred', reason: 'model_limits' };
    }
  }

  // 2. Token name matching against known group IDs (longest-first so `codex-sale` beats `codex`, `cc-sale` beats `cc`)
  const nameRaw = String(tokenName ?? '').trim().toLowerCase();
  if (!nameRaw) return { group: '', source: '', reason: '' };

  const groupIds = [
    ...new Set([
      ...Object.keys(PACKYCODE_GROUP_DEFAULTS),
      ...Object.keys(usableGroupsMap).map((k) => k.trim().toLowerCase()).filter((k) => k && !inactive.has(k)),
    ]),
  ].sort((a, b) => b.length - a.length);

  for (const gid of groupIds) {
    const re = new RegExp(`(?:^|[^a-z0-9-])${escapeRegExp(gid)}(?:$|[^a-z0-9-])`, 'iu');
    if (re.test(nameRaw)) {
      return { group: gid, source: 'inferred', reason: 'name' };
    }
  }
  if (/(?:^|[^a-z0-9-])claude[\s_-]*code(?:$|[^a-z0-9-])/iu.test(nameRaw)) {
    return { group: 'cc', source: 'inferred', reason: 'name' };
  }
  return { group: '', source: '', reason: '' };
}
