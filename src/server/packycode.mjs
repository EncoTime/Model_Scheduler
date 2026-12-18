/**
 * PackyCode (PackyAPI) official channel adapter & compliance helpers.
 *
 * Based on PackyCode official documentation (https://docs.packyapi.ai/):
 *   - Official API endpoints: https://cf.api.fan (Global), https://slb-v1.api.fan (SLB Optimized)
 *   - Official Console URL:   https://www.packyapi.ai (NEVER valid as an API Base URL)
 *   - Public Pricing Catalog: GET https://www.packyapi.ai/api/pricing (models, groups, ratios, protocols, peak pricing)
 *   - Balance Query:          GET https://www.packyapi.ai/api/user/self with System Access Token + `New-Api-User` header
 *   - Group Compliance:       `cc`, `codex`, and `codex-sale` strictly forbid third-party / direct HTTP clients
 *                             to avoid account suspension under PackyAPI environment inspection.
 */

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
  'cc-sale': { thirdParty: true, requiredCli: '', wireApi: 'anthropic', ratio: 0.8 },
  'cc-expensive': { thirdParty: true, requiredCli: '', wireApi: 'anthropic', ratio: 2.8 },
  'claude-officially': { thirdParty: true, requiredCli: '', wireApi: 'anthropic', ratio: 7 },
  'aws-q': { thirdParty: true, requiredCli: '', wireApi: 'anthropic', ratio: 0.5 },
  codex: { thirdParty: false, requiredCli: 'codex', wireApi: 'responses', ratio: 0.5 },
  'codex-sale': { thirdParty: false, requiredCli: 'codex', wireApi: 'responses', ratio: 0.5 },
  'azure-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 5 },
  'deepseek-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1, peakPricing: true },
  'deepseek-sale': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.5, peakPricing: true },
  gemini: { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.8 },
  'gemini-slb': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
  'gemini-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
  'glm-sale': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
  'zai-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
  'grok-sale': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.3 },
  'grok-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 2.5 },
  'kimi-sale': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.5 },
  'kimi-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.95 },
  'mimo-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.8 },
  'minimax-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.5 },
  bailian: { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 0.8 },
  'muse-officially': { thirdParty: true, requiredCli: '', wireApi: 'chat', ratio: 1 },
});

const DEFAULT_PEAK_RULES = Object.freeze([
  {
    enabled: true,
    timezone: 'Asia/Shanghai',
    windows: ['09:00-12:00', '14:00-18:00'],
    weekdays: [1, 2, 3, 4, 5],
    models: ['deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4-flash-vision-exp', 'deepseek-flash'],
    factor: 2,
  },
]);

const PRICING_CACHE_TTL_MS = 10 * 60 * 1000;
let cachedPricing = { fetchedAt: 0, payload: null };

function parseHost(rawUrl) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '';
  try {
    const normalized = /^https?:\/\//iu.test(s) ? s : `https://${s}`;
    return new URL(normalized).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function isPackyCodeProvider(provider, baseUrlOverride = '') {
  if (!provider && !baseUrlOverride) return false;
  const tpl = String(provider?.templateId ?? '').toLowerCase();
  if (tpl === 'packycode' || tpl.startsWith('packycode-')) return true;
  const host = parseHost(baseUrlOverride || provider?.baseUrl || provider?.defaultBaseUrl || '');
  if (/^(?:cf|slb-v1)\.api\.fan$/iu.test(host)) return true;
  if (/(?:^|\.)packyapi\.ai$/iu.test(host) || /(?:^|\.)packycode\.com$/iu.test(host)) return true;
  return false;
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
    const host = parsed.hostname.toLowerCase();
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
    (tpl === 'packycode-codex' ? 'codex' : tpl === 'packycode-claude' ? 'cc' : '');

  const restrictedMeta = PACKYCODE_RESTRICTED_GROUPS[inferredGroup] || null;
  const groupMeta = PACKYCODE_GROUP_DEFAULTS[inferredGroup] || null;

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
  }
  return [...set];
}

export function clearPackyPricingCache() {
  cachedPricing = { fetchedAt: 0, payload: null };
}

/**
 * Fetch and cache PackyCode's official public pricing & group catalog (`/api/pricing`).
 * Requires zero authentication and works cleanly even when `/v1/models` fails on Codex/CC groups.
 */
export async function fetchPackyPricingCatalog({
  fetchImpl = fetch,
  timeoutMs = 12_000,
  forceRefresh = false,
  now = Date.now(),
} = {}) {
  if (!forceRefresh && cachedPricing.payload && now - cachedPricing.fetchedAt < PRICING_CACHE_TTL_MS) {
    return { ok: true, cached: true, payload: cachedPricing.payload, error: '' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetchImpl(PACKYCODE_PRICING_API_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    const latencyMs = Date.now() - started;
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        cached: false,
        latencyMs,
        status: res.status,
        payload: null,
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
        error: 'PackyCode pricing API returned non-JSON payload.',
      };
    }
    if (!json || !Array.isArray(json.data)) {
      return {
        ok: false,
        cached: false,
        latencyMs,
        status: res.status,
        payload: null,
        error: 'Unexpected PackyCode pricing schema.',
      };
    }
    cachedPricing = { fetchedAt: now, payload: json };
    return { ok: true, cached: false, latencyMs, status: res.status, payload: json, error: '' };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      cached: false,
      latencyMs: Date.now() - started,
      status: null,
      payload: null,
      error: isAbort ? 'PackyCode pricing API request timed out.' : err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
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
  const inactive = new Set(Array.isArray(payload?.inactive_groups) ? payload.inactive_groups : []);

  const endpointsFor = (groupName, item) => {
    const ov = overrides?.[groupName]?.[item.model_name];
    if (Array.isArray(ov) && ov.length > 0) return ov;
    return Array.isArray(item.supported_endpoint_types) ? item.supported_endpoint_types : [];
  };

  // Build group summaries (excluding purely non-text/incompatible groups like image/video/systemone-only)
  const groups = [];
  for (const [name, desc] of Object.entries(usable)) {
    if (inactive.has(name)) continue;
    const groupItems = items.filter((item) => Array.isArray(item.enable_groups) && item.enable_groups.includes(name));
    const epSet = new Set();
    const modelIds = [];
    for (const item of groupItems) {
      const eps = endpointsFor(name, item);
      const wires = mapPackyEndpointsToWireApis(eps);
      if (wires.length === 0) continue; // skip image/video/systemone-only models
      for (const w of wires) epSet.add(w);
      if (item.model_name) modelIds.push(item.model_name);
    }
    if (modelIds.length === 0) continue;
    const uniqueModels = [...new Set(modelIds)].sort((a, b) => a.localeCompare(b));
    const supportedWireApis = [...epSet];
    const restricted = Boolean(PACKYCODE_RESTRICTED_GROUPS[name]);
    const defaultMeta = PACKYCODE_GROUP_DEFAULTS[name];
    const recommendedWireApi =
      PACKYCODE_RESTRICTED_GROUPS[name]?.recommendedWireApi ||
      defaultMeta?.wireApi ||
      (supportedWireApis.includes('anthropic')
        ? 'anthropic'
        : supportedWireApis.includes('responses')
          ? 'responses'
          : 'chat');

    groups.push({
      id: name,
      description: String(desc ?? '').trim(),
      ratio: typeof ratios[name] === 'number' ? ratios[name] : defaultMeta?.ratio ?? null,
      thirdParty: !restricted,
      requiredCli: PACKYCODE_RESTRICTED_GROUPS[name]?.requiredCli || '',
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
  if (matchedGroup) {
    models = matchedGroup.models;
  } else {
    const modelSet = new Set();
    for (const item of items) {
      if (!item?.model_name) continue;
      const wires = mapPackyEndpointsToWireApis(item.supported_endpoint_types || []);
      if (wires.length === 0) continue;
      if (wireApi && !wires.includes(wireApi)) continue;
      modelSet.add(item.model_name);
    }
    models = [...modelSet].sort((a, b) => a.localeCompare(b));
  }

  return {
    groups,
    selectedGroup: matchedGroup,
    models,
    peakPricing: payload?.peak_pricing || { enabled: true, rules: DEFAULT_PEAK_RULES },
    catalogVersion: payload?.catalog_version || null,
  };
}

/**
 * Evaluate whether a PackyCode model/group is currently inside a 2x peak-pricing window.
 * Pure JS Intl timeZone conversion — works identically across macOS, Windows, and Linux.
 */
export function evaluatePackyPeakPricing({
  model = '',
  tokenGroup = '',
  peakPricing = null,
  now = Date.now(),
} = {}) {
  const modelLower = String(model ?? '').trim().toLowerCase();
  const groupLower = String(tokenGroup ?? '').trim().toLowerCase();
  const isDeepSeekTarget =
    groupLower === 'deepseek-officially' ||
    groupLower === 'deepseek-sale' ||
    modelLower.includes('deepseek');

  const cfg = peakPricing && typeof peakPricing === 'object' ? peakPricing : { enabled: true, rules: DEFAULT_PEAK_RULES };
  if (cfg.enabled === false) {
    return { active: false, applicable: isDeepSeekTarget, factor: 1, timezone: 'Asia/Shanghai', windows: [] };
  }

  const rules = Array.isArray(cfg.rules) && cfg.rules.length > 0 ? cfg.rules : DEFAULT_PEAK_RULES;
  const date = new Date(now);
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

  for (const rule of rules) {
    if (rule?.enabled === false) continue;
    const ruleModels = Array.isArray(rule.models) ? rule.models.map((m) => String(m).toLowerCase()) : [];
    const matchesModel =
      (modelLower && ruleModels.includes(modelLower)) ||
      (isDeepSeekTarget && (!modelLower || modelLower.includes('deepseek')));
    if (!matchesModel) continue;

    const tz = rule.timezone || 'Asia/Shanghai';
    let weekday = 0;
    let currentMin = -1;
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(date);
      const wdStr = parts.find((p) => p.type === 'weekday')?.value || '';
      const h = Number(parts.find((p) => p.type === 'hour')?.value);
      const m = Number(parts.find((p) => p.type === 'minute')?.value);
      weekday = weekdayMap[wdStr] || 0;
      currentMin = (h === 24 ? 0 : h) * 60 + m;
    } catch {
      continue;
    }

    const weekdays = Array.isArray(rule.weekdays) ? rule.weekdays : [1, 2, 3, 4, 5];
    const windows = Array.isArray(rule.windows) ? rule.windows : ['09:00-12:00', '14:00-18:00'];
    const factor = Number(rule.factor) > 1 ? Number(rule.factor) : 2;

    if (!weekdays.includes(weekday)) {
      return { active: false, applicable: true, factor, timezone: tz, windows };
    }

    for (const win of windows) {
      const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(String(win).trim());
      if (!match) continue;
      const startMin = Number(match[1]) * 60 + Number(match[2]);
      const endMin = Number(match[3]) * 60 + Number(match[4]);
      if (currentMin >= startMin && currentMin < endMin) {
        return { active: true, applicable: true, factor, timezone: tz, windows, activeWindow: win };
      }
    }
    return { active: false, applicable: true, factor, timezone: tz, windows };
  }

  return { active: false, applicable: isDeepSeekTarget, factor: 1, timezone: 'Asia/Shanghai', windows: [] };
}

/**
 * PackyCode official OpenCode provider options (`advanced/OpenCode.md`):
 * ensures prompt cache keys remain sticky across turns on PackyCode gateways.
 */
export function buildPackyOpencodeProviderOptions() {
  return { setCacheKey: true };
}
