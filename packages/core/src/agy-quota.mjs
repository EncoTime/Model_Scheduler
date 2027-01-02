/**
 * Antigravity official CLI (`agy usage --json`) quota parser, short TTL cache,
 * dynamic quota group matching, and pre-flight reserve threshold gate.
 */

function fractionToPercent(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 0 && value <= 1) return Math.round(value * 100);
    if (value > 1) return 100;
    return 0;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return fractionToPercent(n);
  }
  return null;
}

function toPercent(value, { allowFraction = false } = {}) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Only treat strictly (0, 1) as fractional percentages so integer `1` is 1% (not 100%)
    if (allowFraction && value > 0 && value < 1) return Math.round(value * 100);
    return Math.max(0, Math.min(100, Math.round(value)));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const m = /(-?\d+(?:\.\d+)?)\s*%/u.exec(trimmed);
    if (m) return Math.max(0, Math.min(100, Math.round(Number(m[1]))));
    const n = Number(trimmed);
    if (Number.isFinite(n)) return toPercent(n, { allowFraction });
  }
  return null;
}

function toFiniteNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function windowSortRank(windowName) {
  const w = String(windowName ?? '').toLowerCase();
  if (w === '5h' || /five\s*hour|5\s*h/u.test(w)) return 0;
  if (w === 'daily' || /day|24h/u.test(w)) return 1;
  if (w === 'weekly' || /week|7d/u.test(w)) return 2;
  return 3;
}

export function normalizeQuotaGroupName(rawName) {
  const trimmed = String(rawName ?? 'Unknown').trim().replace(/\s+/gu, ' ');
  if (!trimmed) return 'Unknown';
  return trimmed.replace(/\bmodels\b/giu, 'Models');
}

function normalizeResetIso(raw) {
  if (!raw) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const parsed = Date.parse(String(raw));
  if (Number.isFinite(parsed)) {
    const d = new Date(parsed);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  return null;
}

export function extractAgyUsagePayload(rawOutput) {
  const text = String(rawOutput ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Attempt to extract the last JSON object/array line in case stderr/logs leaked
    const lines = text.split(/\r?\n/u).reverse();
    for (const line of lines) {
      const t = line.trim();
      if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try {
          return JSON.parse(t);
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

function normalizeAgyUsageGroups(data) {
  if (!data) return [];

  const rootGroups = Array.isArray(data?.command?.data?.groups)
    ? data.command.data.groups
    : Array.isArray(data?.data?.groups)
      ? data.data.groups
      : null;

  const rows = [];
  if (rootGroups) {
    for (const grp of rootGroups) {
      if (!grp || typeof grp !== 'object') continue;
      const groupName = String(grp.name ?? grp.group ?? grp.label ?? 'Unknown').trim();
      if (Array.isArray(grp.buckets) && grp.buckets.length > 0) {
        for (const b of grp.buckets) {
          if (!b || typeof b !== 'object') continue;
          rows.push({
            ...b,
            group: groupName,
            window: b.window ?? b.limit ?? b.period ?? b.bucket ?? b.name ?? 'quota',
          });
        }
      } else {
        rows.push(grp);
      }
    }
  } else {
    const flatSource = Array.isArray(data)
      ? data
      : Array.isArray(data.quotas)
        ? data.quotas
        : Array.isArray(data.limits)
          ? data.limits
          : Array.isArray(data.groups)
            ? data.groups
            : Array.isArray(data.models)
              ? data.models
              : [];

    for (const item of flatSource) {
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.buckets) && item.buckets.length > 0) {
        const groupName = String(item.name ?? item.group ?? item.label ?? 'Unknown').trim();
        for (const b of item.buckets) {
          if (!b || typeof b !== 'object') continue;
          rows.push({
            ...b,
            group: groupName,
            window: b.window ?? b.limit ?? b.period ?? b.bucket ?? b.name ?? 'quota',
          });
        }
      } else {
        rows.push(item);
      }
    }
  }

  // Fallback: parse TSV lines inside `data.response` if structured groups were absent
  if (rows.length === 0 && typeof data?.response === 'string' && data.response.includes('\t')) {
    for (const line of data.response.split(/\r?\n/u)) {
      const parts = line.split('\t').map((s) => s.trim());
      if (parts.length >= 3 && parts[0]) {
        // Skip header rows whose percentage column is non-numeric (e.g. "Remaining" / "Limit")
        if (toPercent(parts[2], { allowFraction: false }) === null) continue;
        const winRaw = parts[1] || 'quota';
        const winNorm = /five\s*hour|5\s*h/iu.test(winRaw)
          ? '5h'
          : /week/iu.test(winRaw)
            ? 'weekly'
            : winRaw;
        rows.push({
          group: parts[0],
          window: winNorm,
          remaining_percent: parts[2],
          reset_time: parts[3] || null,
        });
      }
    }
  }

  const grouped = new Map();

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const groupName = normalizeQuotaGroupName(
      row.group ?? row.model_group ?? row.modelGroup ?? row.name ?? row.label ?? row.model ?? 'Unknown',
    );
    const windowName = String(row.window ?? row.limit ?? row.period ?? row.bucket ?? 'quota').trim();

    let remainingPercent =
      row.remaining_fraction !== undefined || row.remainingFraction !== undefined
        ? fractionToPercent(row.remaining_fraction ?? row.remainingFraction)
        : null;

    if (remainingPercent === null) {
      const explicitPercent =
        row.remaining_percent ??
        row.remainingPercent ??
        row.remaining_percentage ??
        row.left_percent ??
        row.percent_remaining;
      if (explicitPercent !== undefined && explicitPercent !== null) {
        remainingPercent = toPercent(explicitPercent, { allowFraction: false });
      } else if (row.remaining !== undefined && row.remaining !== null && row.total == null && row.capacity == null) {
        remainingPercent = toPercent(row.remaining, { allowFraction: true });
      }
    }
    const usedPct = toPercent(row.used_percent ?? row.usedPercent, { allowFraction: false });
    if (remainingPercent === null && usedPct !== null) {
      remainingPercent = Math.max(0, Math.min(100, 100 - Math.round(usedPct)));
    }
    const remNum = toFiniteNumber(row.remaining);
    const totalNum = toFiniteNumber(row.total ?? row.capacity);
    if (remainingPercent === null && remNum !== null && totalNum !== null && totalNum > 0) {
      remainingPercent = Math.max(0, Math.min(100, Math.round((remNum / totalNum) * 100)));
    }

    const resetAt = normalizeResetIso(
      row.reset_at ?? row.resetAt ?? row.resets_at ?? row.resetsAt ?? row.reset_time ?? row.resetTime,
    );

    if (!grouped.has(groupName)) {
      grouped.set(groupName, {
        group: groupName,
        windows: [],
        minRemainingPercent: null,
        earliestResetAt: null,
      });
    }
    const bucket = grouped.get(groupName);
    bucket.windows.push({
      window: windowName,
      remainingPercent,
      resetAt,
    });
    if (remainingPercent !== null) {
      bucket.minRemainingPercent =
        bucket.minRemainingPercent === null ? remainingPercent : Math.min(bucket.minRemainingPercent, remainingPercent);
    }
    if (resetAt && (!bucket.earliestResetAt || Date.parse(resetAt) < Date.parse(bucket.earliestResetAt))) {
      bucket.earliestResetAt = resetAt;
    }
  }

  for (const bucket of grouped.values()) {
    bucket.windows.sort((a, b) => windowSortRank(a.window) - windowSortRank(b.window));
  }

  return [...grouped.values()];
}

function normalizeAgyAuthMode(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (
    raw === 'gemini_api_key' ||
    raw === 'gemini-api-key' ||
    raw === 'gemini api key' ||
    raw === 'api_key' ||
    raw === 'api-key' ||
    raw === 'api key' ||
    raw === 'apikey' ||
    raw === 'gemini' ||
    /^gemini[\s_-]*api[\s_-]*key$/u.test(raw) ||
    /^api[\s_-]*key(?:[\s_-]*mode)?$/u.test(raw)
  ) {
    return 'gemini_api_key';
  }
  if (
    raw === 'adc' ||
    /^(?:vertex(?:[\s_-]*ai)?|google[\s_-]*adc|application[\s_-]*default[\s_-]*credentials)$/u.test(raw)
  ) {
    return 'adc';
  }
  if (
    raw === 'account' ||
    /^(?:oauth|login|user|google[\s_-]*account|antigravity[\s_-]*account|account[\s_-]*mode)$/u.test(raw)
  ) {
    return 'account';
  }
  return null;
}

function toBooleanFlag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value !== 0 : false;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return false;
    return !/^(?:0|false|no|off|null|undefined)$/u.test(trimmed);
  }
  return Boolean(value);
}

function normalizeAgyCredits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const remaining = toFiniteNumber(
    raw.remaining ?? raw.remaining_credits ?? raw.remainingCredits ?? raw.balance ?? raw.left,
  );
  const total = toFiniteNumber(
    raw.total ?? raw.total_credits ?? raw.totalCredits ?? raw.limit ?? raw.capacity,
  );
  const used = toFiniteNumber(
    raw.used ?? raw.used_credits ?? raw.usedCredits ?? raw.consumed,
  );
  const enabledRaw = raw.enabled ?? raw.active ?? raw.isEnabled ?? raw.is_enabled;
  return {
    remaining,
    total,
    used,
    enabled: enabledRaw === undefined || enabledRaw === null ? false : toBooleanFlag(enabledRaw),
  };
}

/**
 * Parse `agy usage --json` output across potential schema variations.
 * Returns normalized array of quota entries:
 *   { group, window, remainingPercent, resetAt, rawRemaining }
 */
export function parseAgyUsageJson(rawOutput) {
  return normalizeAgyUsageGroups(extractAgyUsagePayload(rawOutput));
}

export function parseAgyUsageDetails(rawOutput) {
  const data = extractAgyUsagePayload(rawOutput);
  const groups = normalizeAgyUsageGroups(data);
  const sources = [data, data?.command?.data, data?.data, data?.billing, data?.account].filter(
    (source) => source && typeof source === 'object' && !Array.isArray(source),
  );

  let authMode = null;
  let overageEnabled = false;
  let credits = null;

  for (const source of sources) {
    if (!authMode) {
      const candidates = [
        source.authMode,
        source.auth_mode,
        source.authenticationMode,
        source.authentication_mode,
        source.auth?.mode,
        source.auth?.authMode,
        source.auth?.auth_mode,
        source.authType,
        source.auth_type,
      ];
      for (const candidate of candidates) {
        const normalized = normalizeAgyAuthMode(candidate);
        if (normalized) {
          authMode = normalized;
          break;
        }
      }
    }

    const overageCandidates = [
      source.overageEnabled,
      source.overage_enabled,
      source.useG1Credits,
      source.use_g1_credits,
      source.creditOverageEnabled,
      source.credit_overage_enabled,
      source.paygEnabled,
      source.payg_enabled,
      source.credits?.enabled,
      source.credits?.isEnabled,
      source.overage?.enabled,
    ];
    for (const candidate of overageCandidates) {
      if (candidate !== undefined && candidate !== null && toBooleanFlag(candidate)) {
        overageEnabled = true;
      }
    }

    if (!credits) {
      const rawCredits = source.credits ?? source.credit;
      if (rawCredits && typeof rawCredits === 'object' && !Array.isArray(rawCredits)) {
        credits = normalizeAgyCredits(rawCredits);
        if (credits?.enabled) overageEnabled = true;
      }
    }
  }

  if (!credits) {
    for (const source of sources) {
      const directCredits = {};
      let hasDirect = false;
      const directFields = {
        remaining: [source.creditsRemaining, source.credits_remaining],
        total: [source.creditsTotal, source.credits_total],
        used: [source.creditsUsed, source.credits_used],
        enabled: [source.creditsEnabled, source.credits_enabled],
      };
      for (const [field, values] of Object.entries(directFields)) {
        const value = values.find((v) => v !== undefined && v !== null);
        if (value !== undefined) {
          directCredits[field] = value;
          hasDirect = true;
        }
      }
      if (hasDirect) {
        credits = normalizeAgyCredits(directCredits);
        if (credits?.enabled) overageEnabled = true;
        break;
      }
    }
  }

  return { groups, authMode, overageEnabled, credits };
}

export function matchQuotaGroup(groups = [], modelName = '', overrideGroup = '') {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  if (overrideGroup && overrideGroup.trim()) {
    const target = overrideGroup.trim().toLowerCase();
    const exact = groups.find((g) => g.group.toLowerCase() === target);
    if (exact) return exact;
    const partial = groups.find((g) => g.group.toLowerCase().includes(target));
    if (partial) return partial;
  }

  const m = String(modelName ?? '').trim().toLowerCase();
  if (!m) return null;
  if (/claude|opus|sonnet|haiku/u.test(m)) {
    const specific = groups.find((g) => /claude/iu.test(g.group) && !/gpt/iu.test(g.group));
    if (specific) return specific;
    const hit = groups.find((g) => /claude|gpt|partner|third/iu.test(g.group));
    return hit || null;
  }
  if (/(?:^|[-_\s/])(?:gpt|openai|astra|codex|o1|o3|o4)(?:$|[-_\s/.\d])/u.test(m) || /gpt|openai|astra|codex/u.test(m)) {
    const specific = groups.find((g) => /gpt|openai|codex/iu.test(g.group) && !/claude/iu.test(g.group));
    if (specific) return specific;
    const hit = groups.find((g) => /claude|gpt|partner|third/iu.test(g.group));
    return hit || null;
  }
  const isNonGeminiFamily = /(?:claude|opus|sonnet|haiku|gpt|openai|astra|codex|deepseek|qwen|qwq|qvq|glm|chatglm|zhipu|cogview|kimi|moonshot|minimax|grok|mistral|mixtral|codestral|pixtral|ministral|devstral|magistral|llama|codellama|mimo|hy\d|step-?\d|stepfun|doubao|seed|ernie|wenxin|hunyuan|yi-|baichuan|internlm|abab|cohere|command-r|command-a|nova-|titan-|sonar|solar|phi-|phi\d|nemotron|longcat|gemma|jamba|aya-|aya\d|granite|olmo|falcon|vicuna|wizardlm|starcoder|phind|dbrx|reka|inflection|pi-|palm|snowflake|arctic|jais|bge|mxbai|nomic|sambanova|cerebras|hermes|dolphin|openhermes|zephyr|nous|airoboros|spark|skylark|sensechat|minicpm|telechat|skywork|xverse|aquila|bluelm|moss|yuan|megatron|mercury|exaone|nvidia|xai|smollm)|(?:^|[-_\s/])(?:o1|o3|o4|yi)(?:$|[-_\s/.\d])/u.test(m);
  const isGeminiFamily =
    /gemini/u.test(m) ||
    (!isNonGeminiFamily &&
      (/neon|carbon|helium|hydrogen|argon|orchestrator/u.test(m) ||
        /(?:^|[-_\s/.])(?:flash|pro)(?:$|[-_\s/.])/u.test(m)));
  if (isGeminiFamily) {
    // Prefer exact tier match if split (Pro vs Flash)
    if (/hydrogen|(?:^|[-_\s/.])flash(?:$|[-_\s/.])/u.test(m)) {
      const flash = groups.find((g) => /flash|hydrogen/iu.test(g.group));
      if (flash) return flash;
    }
    if (/neon|carbon|helium|argon|(?:^|[-_\s/.])pro(?:$|[-_\s/.])/u.test(m)) {
      const pro = groups.find((g) => /pro|neon|carbon|helium|argon/iu.test(g.group));
      if (pro) return pro;
    }
    const anyGemini = groups.find((g) => /gemini/iu.test(g.group));
    return anyGemini || null;
  }
  if (isNonGeminiFamily) return null;
  return groups[0] || null;
}

export function evaluateAgyQuotaGate(snapshot, modelName, reservePercent = 5, overrideGroup = '', options = {}) {
  if (snapshot?.ok && snapshot.authMode === 'gemini_api_key') {
    return {
      allowed: true,
      checked: true,
      usingCreditOverage: false,
      reason: 'Antigravity CLI is in Gemini API key mode (no account quota gate).',
      group: null,
      remainingPercent: null,
      resetAt: null,
    };
  }
  if (
    snapshot?.ok &&
    snapshot.authMode === 'adc' &&
    (!Array.isArray(snapshot.groups) || snapshot.groups.length === 0)
  ) {
    return {
      allowed: true,
      checked: true,
      usingCreditOverage: false,
      reason: 'Antigravity CLI is in ADC mode with no account quota buckets.',
      group: null,
      remainingPercent: null,
      resetAt: null,
    };
  }
  if (!snapshot || !snapshot.ok || !Array.isArray(snapshot.groups) || snapshot.groups.length === 0) {
    return {
      allowed: true,
      checked: false,
      usingCreditOverage: false,
      reason: snapshot?.error || 'Quota snapshot unavailable; proceeding with runtime fallback.',
      group: null,
      remainingPercent: null,
      resetAt: null,
    };
  }
  const snapFetchedAtMs =
    Number(snapshot.fetchedAtMs) || (snapshot.fetchedAt ? Date.parse(snapshot.fetchedAt) : 0) || 0;
  if (
    snapshot.lastError &&
    snapFetchedAtMs > 0 &&
    Date.now() - snapFetchedAtMs >= DEFAULT_AGY_STALE_MAX_AGE_SEC * 1000
  ) {
    return {
      allowed: true,
      checked: false,
      usingCreditOverage: false,
      reason: `Quota snapshot expired while refreshing (${snapshot.lastError}); proceeding with runtime fallback.`,
      group: null,
      remainingPercent: null,
      resetAt: null,
    };
  }
  const matched = matchQuotaGroup(snapshot.groups, modelName, overrideGroup);
  if (!matched || matched.minRemainingPercent === null) {
    return {
      allowed: true,
      checked: true,
      usingCreditOverage: false,
      reason: 'No matching numeric quota bucket found.',
      group: matched?.group || null,
      remainingPercent: null,
      resetAt: matched?.earliestResetAt || null,
    };
  }
  if (matched.minRemainingPercent <= reservePercent) {
    if (
      toBooleanFlag(options?.allowCreditOverages) ||
      toBooleanFlag(snapshot.cliCreditsEnabled) ||
      toBooleanFlag(snapshot.overageEnabled)
    ) {
      return {
        allowed: true,
        checked: true,
        usingCreditOverage: true,
        reason: `Antigravity quota "${matched.group}" remaining ${matched.minRemainingPercent}% <= reserve ${reservePercent}%; allowing via AI credit overage.`,
        group: matched.group,
        remainingPercent: matched.minRemainingPercent,
        resetAt: matched.earliestResetAt,
      };
    }
    return {
      allowed: false,
      checked: true,
      usingCreditOverage: false,
      reason: `Antigravity quota "${matched.group}" remaining ${matched.minRemainingPercent}% <= reserve threshold ${reservePercent}%`,
      group: matched.group,
      remainingPercent: matched.minRemainingPercent,
      resetAt: matched.earliestResetAt,
    };
  }
  return {
    allowed: true,
    checked: true,
    usingCreditOverage: false,
    reason: `Antigravity quota "${matched.group}" remaining ${matched.minRemainingPercent}%`,
    group: matched.group,
    remainingPercent: matched.minRemainingPercent,
    resetAt: matched.earliestResetAt,
  };
}

export const MANUAL_AGY_BURST_GUARD_SEC = 10;
export const DEFAULT_AGY_STALE_MAX_AGE_SEC = 900;
export const DEFAULT_AGY_STALE_MIN_REMAINING_PERCENT = 20;
const AGY_ERROR_RETRY_TTL_SEC = 15;

const PERSISTENT_AGY_AUTH_ERROR_CODES = new Set(['not_signed_in', 'cli_missing']);

export class AgyQuotaCache {
  constructor(fetcher, { initialSnapshot = null, onUpdate = null } = {}) {
    this.fetcher = fetcher;
    this.snapshot = initialSnapshot || null;
    this.onUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this.inFlight = null;
    this._generation = 0;
  }

  getCached() {
    return this.snapshot;
  }

  clear() {
    this._generation++;
    this.snapshot = null;
    this.inFlight = null;
  }

  async getQuota({
    ttlSec = 120,
    forceRefresh = false,
    allowStaleWhileRevalidate = false,
    staleMaxAgeSec = DEFAULT_AGY_STALE_MAX_AGE_SEC,
    staleMinRemainingPercent = DEFAULT_AGY_STALE_MIN_REMAINING_PERCENT,
  } = {}) {
    const now = Date.now();
    if (this.snapshot) {
      const fetchedAtMs =
        Number(this.snapshot.fetchedAtMs) ||
        (this.snapshot.fetchedAt ? Date.parse(this.snapshot.fetchedAt) : 0) ||
        0;
      const ageMs = now - fetchedAtMs;
      const nextRetryAtMs = Number(this.snapshot.nextRetryAtMs) || 0;
      const inErrorBackoff = nextRetryAtMs > 0 && now < nextRetryAtMs;
      if (forceRefresh && this.snapshot.ok && ageMs >= 0 && ageMs < MANUAL_AGY_BURST_GUARD_SEC * 1000) {
        return this.snapshot;
      }
      const effectiveTtlMs = (this.snapshot.ok ? ttlSec : Math.min(ttlSec, AGY_ERROR_RETRY_TTL_SEC)) * 1000;
      if (!forceRefresh && (inErrorBackoff || (nextRetryAtMs === 0 && ageMs >= 0 && ageMs < effectiveTtlMs))) {
        return this.snapshot;
      }
      if (
        !forceRefresh &&
        allowStaleWhileRevalidate &&
        this.snapshot.ok &&
        nextRetryAtMs === 0 &&
        !this.snapshot.lastError &&
        ageMs >= effectiveTtlMs &&
        ageMs < staleMaxAgeSec * 1000 &&
        (this.snapshot.authMode === 'gemini_api_key' ||
          this.snapshot.authMode === 'adc' ||
          (Array.isArray(this.snapshot.groups) &&
            this.snapshot.groups.length > 0 &&
            this.snapshot.groups.every(
              (g) =>
                typeof g?.minRemainingPercent === 'number' &&
                g.minRemainingPercent >= staleMinRemainingPercent,
            )))
      ) {
        void this._startRefresh(ttlSec).catch(() => {});
        return this.snapshot;
      }
    }
    return this._startRefresh(ttlSec);
  }

  _notifyUpdate(snapshot) {
    if (!this.onUpdate) return;
    try {
      Promise.resolve(this.onUpdate(snapshot)).catch(() => {});
    } catch {
      // Never let a listener failure break quota caching
    }
  }

  _startRefresh(ttlSec) {
    if (this.inFlight) return this.inFlight;
    const gen = this._generation;
    const promise = (async () => {
      try {
        const res = await this.fetcher();
        if (gen !== this._generation) return this.snapshot;
        const ok = Boolean(res?.ok);
        const fetchedAtMs = Date.now();
        if (ok) {
          this.snapshot = {
            ok: true,
            groups: res.groups || [],
            authMode: res.authMode ?? null,
            cliCreditsEnabled: toBooleanFlag(res.cliCreditsEnabled),
            overageEnabled: toBooleanFlag(res.overageEnabled),
            credits: res.credits ?? null,
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            fetchedAtMs,
            nextRetryAtMs: 0,
            staleExpired: false,
            errorCode: '',
            error: res.error || '',
          };
          this._notifyUpdate(this.snapshot);
        } else if (
          this.snapshot?.ok &&
          !PERSISTENT_AGY_AUTH_ERROR_CODES.has(String(res?.errorCode || '')) &&
          ((Array.isArray(this.snapshot.groups) && this.snapshot.groups.length > 0) ||
            this.snapshot.authMode === 'gemini_api_key' ||
            this.snapshot.authMode === 'adc') &&
          (() => {
            const snapTs =
              Number(this.snapshot.fetchedAtMs) ||
              (this.snapshot.fetchedAt ? Date.parse(this.snapshot.fetchedAt) : 0) ||
              0;
            const snapAgeMs = snapTs > 0 ? fetchedAtMs - snapTs : 0;
            return !this.snapshot.lastError || snapAgeMs < DEFAULT_AGY_STALE_MAX_AGE_SEC * 1000;
          })()
        ) {
          // Preserve last-known-good groups/authMode/overageEnabled and true acquisition fetchedAtMs on transient CLI failure;
          // track retry eligibility separately so staleMaxAgeSec is never bypassed.
          const snapTs =
            Number(this.snapshot.fetchedAtMs) ||
            (this.snapshot.fetchedAt ? Date.parse(this.snapshot.fetchedAt) : 0) ||
            0;
          const snapAgeMs = snapTs > 0 ? fetchedAtMs - snapTs : 0;
          const retryDelayMs = Math.min(ttlSec, AGY_ERROR_RETRY_TTL_SEC) * 1000;
          this.snapshot = {
            ...this.snapshot,
            authMode: this.snapshot.authMode ?? res?.authMode ?? null,
            cliCreditsEnabled: Boolean(this.snapshot.cliCreditsEnabled || toBooleanFlag(res?.cliCreditsEnabled)),
            overageEnabled: Boolean(this.snapshot.overageEnabled || toBooleanFlag(res?.overageEnabled)),
            credits: res?.credits ?? this.snapshot.credits ?? null,
            staleExpired: snapAgeMs >= DEFAULT_AGY_STALE_MAX_AGE_SEC * 1000,
            errorCode: res?.errorCode || '',
            lastError: res?.error || 'agy usage failed',
            nextRetryAtMs: fetchedAtMs + retryDelayMs,
          };
        } else {
          this.snapshot = {
            ok: false,
            groups: [],
            authMode: res?.authMode ?? null,
            cliCreditsEnabled: toBooleanFlag(res?.cliCreditsEnabled),
            overageEnabled: toBooleanFlag(res?.overageEnabled),
            credits: res?.credits ?? null,
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            fetchedAtMs,
            nextRetryAtMs: 0,
            errorCode: res?.errorCode || '',
            error: res?.error || '',
          };
          this._notifyUpdate(this.snapshot);
        }
        return this.snapshot;
      } finally {
        if (this.inFlight === promise) this.inFlight = null;
      }
    })();
    this.inFlight = promise;
    return promise;
  }
}
