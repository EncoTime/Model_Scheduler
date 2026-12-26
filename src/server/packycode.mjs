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

function isPackyHostname(host) {
  if (!host) return false;
  if (/^(?:cf|slb-v1)\.api\.fan$/iu.test(host)) return true;
  if (/(?:^|\.)packyapi\.ai$/iu.test(host) || /(?:^|\.)packycode\.com$/iu.test(host)) return true;
  return false;
}

export function isPackyCodeProvider(provider, baseUrlOverride = '') {
  if (!provider && !baseUrlOverride) return false;
  const explicitUrl = String(baseUrlOverride || provider?.baseUrl || '').trim();
  if (explicitUrl) {
    const explicitHost = parseHost(explicitUrl);
    if (explicitHost) return isPackyHostname(explicitHost);
  }
  const tpl = String(provider?.templateId ?? '').toLowerCase();
  if (tpl === 'packycode' || tpl.startsWith('packycode-')) return true;
  const fallbackHost = parseHost(provider?.defaultBaseUrl || '');
  return isPackyHostname(fallbackHost);
}

/**
 * Returns true if the URL points to the PackyCode web console (`www.packyapi.ai` / `packyapi.ai`),
 * which PackyCode explicitly forbids using as an API Base URL.
 */
export function isPackyConsoleUrl(rawUrl) {
  const host = parseHost(rawUrl);
  return host === 'www.packyapi.ai' || host === 'packyapi.ai' || host === 'docs.packyapi.ai';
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

/**
 * Evaluate group compliance rules for a PackyCode provider.
 * Restricted groups (`cc`, `codex`, `codex-sale`) MUST strictly use their official CLI directly
 * and MUST NOT fall back to direct HTTP calls or bare `/v1/models` HTTP probes.
 */
export function getPackyGroupCompliance(provider, baseUrlOverride = '') {
  if (!isPackyCodeProvider(provider, baseUrlOverride)) {
    return {
      isPacky: false,
      group: '',
      restricted: false,
      requiredCli: '',
      recommendedWireApi: '',
      skipHttpProbe: false,
    };
  }
  const rawGroup = String(provider?.tokenGroup ?? '').trim().toLowerCase();
  const tpl = String(provider?.templateId ?? '').toLowerCase();
  const inferredGroup =
    rawGroup ||
    (tpl === 'packycode-codex'
      ? 'codex'
      : tpl === 'packycode-claude'
        ? 'cc'
        : tpl === 'packycode-gemini'
          ? 'gemini'
          : '');

  const restrictedMeta = Object.hasOwn(PACKYCODE_RESTRICTED_GROUPS, inferredGroup)
    ? PACKYCODE_RESTRICTED_GROUPS[inferredGroup]
    : null;
  const groupMeta = Object.hasOwn(PACKYCODE_GROUP_DEFAULTS, inferredGroup)
    ? PACKYCODE_GROUP_DEFAULTS[inferredGroup]
    : null;

  return {
    isPacky: true,
    group: inferredGroup,
    restricted: Boolean(restrictedMeta),
    requiredCli: restrictedMeta?.requiredCli || '',
    recommendedWireApi: restrictedMeta?.recommendedWireApi || groupMeta?.wireApi || '',
    skipHttpProbe: Boolean(restrictedMeta),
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

let pricingCacheGen = 0;
let inFlightPricing = null;

export function clearPackyPricingCache() {
  pricingCacheGen++;
  cachedPricing = { fetchedAt: 0, payload: null, clockOffsetMs: 0 };
  inFlightPricing = null;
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
  if (!forceRefresh && cachedPricing.payload && ageMs >= 0 && ageMs < PRICING_CACHE_TTL_MS) {
    return {
      ok: true,
      cached: true,
      payload: cachedPricing.payload,
      fetchedAt: cachedPricing.fetchedAt,
      clockOffsetMs: cachedPricing.clockOffsetMs || 0,
      error: '',
    };
  }
  if (!forceRefresh && inFlightPricing && fetchImpl === fetch) {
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
    const restrictedMeta = Object.hasOwn(PACKYCODE_RESTRICTED_GROUPS, lowerName)
      ? PACKYCODE_RESTRICTED_GROUPS[lowerName]
      : null;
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
