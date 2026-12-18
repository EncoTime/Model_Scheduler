/**
 * Cross-channel DeepSeek Peak / Off-Peak pricing evaluator (API-First + Server Clock Calibration + Offline Fallback).
 *
 * Pure standard JS (zero Node built-ins) so both MCP server and browser UI share one single source of truth.
 *
 * Verified live API capabilities across the 3 channels:
 *   1. PackyCode (`GET https://www.packyapi.ai/api/pricing`, zero auth):
 *        - Returns live server-computed `peak_active: { "<model>": <factor> }` AND `peak_pricing.rules`.
 *        - Authoritative when fresh (<= 10 min); automatically adapts to factor/window/holiday changes.
 *   2. OpenCode Go (`GET https://opencode.ai/inference/go/v1/models`, zero auth):
 *        - Returns live `cost.multipliers` per model (`when.utc_days`, `when.any[].all[].utc_hours`, `factor`).
 *        - Evaluated dynamically against server-calibrated UTC clock (HTTP `Date` header offset).
 *   3. DeepSeek Official (`api.deepseek.com`):
 *        - Exposes no public pricing/peak status REST endpoint.
 *        - Evaluated via official Beijing Time schedule (Mon–Fri 09:00–12:00, 14:00–18:00) + Chinese statutory holiday exemption,
 *          calibrated with server HTTP `Date` clock offset when available.
 */

import { isPackyCodeProvider, PACKYCODE_PRICING_API_URL } from './packycode.mjs';

export const OPENCODE_GO_MODELS_API_URL = 'https://opencode.ai/inference/go/v1/models';
export const DEEPSEEK_PEAK_WINDOWS = Object.freeze(['09:00-12:00', '14:00-18:00']);
export const DEEPSEEK_PEAK_TIMEZONE = 'Asia/Shanghai';

export const PACKY_LIVE_PRICING_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const PACKY_LIVE_ACTIVE_MAX_AGE_MS = 10 * 60 * 1000; // trust peak_active for up to 10 min
export const OPENCODE_LIVE_PRICING_TTL_MS = 30 * 60 * 1000; // 30 minutes

const UTC_DAY_TO_NUM = Object.freeze({
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
  sun: 7,
});

/**
 * Known Chinese statutory public holidays (YYYY-MM-DD in Asia/Shanghai) for 2026–2027.
 * Used as an advisory exemption ONLY for DeepSeek Official API (`api.deepseek.com`).
 */
export const CHINA_STATUTORY_HOLIDAYS = new Set([
  // 2026 statutory holidays (State Council schedule)
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
  // 2027 major fixed-date holidays (lunar dates updated yearly)
  '2027-01-01', '2027-05-01', '2027-10-01', '2027-10-02', '2027-10-03',
]);

function parseHost(rawUrl) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '';
  try {
    return new URL(/^https?:\/\//iu.test(s) ? s : `https://${s}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function normalizeBareModelId(model = '') {
  const trimmed = String(model ?? '').trim().toLowerCase();
  if (!trimmed) return '';
  const slashIdx = trimmed.lastIndexOf('/');
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function parseClockOffsetMs(headers, localNowMs = Date.now()) {
  const rawDate =
    typeof headers?.get === 'function'
      ? headers.get('date')
      : headers?.date || headers?.Date || '';
  if (!rawDate) return 0;
  const parsed = Date.parse(String(rawDate));
  if (!Number.isFinite(parsed)) return 0;
  const diff = parsed - localNowMs;
  // Ignore tiny sub-2s jitter; cap sanity at +/- 24h
  if (Math.abs(diff) < 2000 || Math.abs(diff) > 24 * 3600 * 1000) return 0;
  return Math.round(diff);
}

/**
 * Determine which DeepSeek peak-pricing channel rule applies to a (provider, model) pair.
 * Returns null if peak/off-peak pricing does not apply.
 */
export function detectDeepSeekPricingChannel(provider, model = '') {
  if (!provider) return null;
  const tpl = String(provider.templateId ?? '').toLowerCase();
  const baseUrl = String(provider.baseUrl || provider.defaultBaseUrl || '').trim();
  const host = parseHost(baseUrl);
  const modelLower = String(model || provider.defaultModel || '').trim().toLowerCase();
  const groupLower = String(provider.tokenGroup ?? '').trim().toLowerCase();

  // Free DeepSeek tiers (e.g. OpenCode `deepseek-v4.1-flash-free`) have zero cost -> no peak pricing
  if (modelLower && /(?:^|[-/:])free$/iu.test(modelLower)) {
    return null;
  }

  // 1. DeepSeek Official API
  if (host === 'api.deepseek.com' || (tpl === 'deepseek' && !isPackyCodeProvider(provider, baseUrl))) {
    return {
      channelType: 'deepseek-official',
      holidayExempt: true,
      factor: 2,
      timezone: DEEPSEEK_PEAK_TIMEZONE,
      windows: [...DEEPSEEK_PEAK_WINDOWS],
    };
  }

  // 2. PackyCode DeepSeek groups or models
  if (isPackyCodeProvider(provider, baseUrl)) {
    const isDs =
      groupLower === 'deepseek-officially' ||
      groupLower === 'deepseek-sale' ||
      modelLower.includes('deepseek');
    if (isDs) {
      return {
        channelType: 'packycode',
        holidayExempt: false,
        factor: 2,
        timezone: DEEPSEEK_PEAK_TIMEZONE,
        windows: [...DEEPSEEK_PEAK_WINDOWS],
      };
    }
    return null;
  }

  // 3. OpenCode Go paid DeepSeek models (verified from live /inference/go/v1/models cost.multipliers)
  if (provider.cli === 'opencode' || tpl === 'opencode' || host === 'opencode.ai') {
    if (modelLower.includes('deepseek')) {
      return {
        channelType: 'opencode-go',
        holidayExempt: false,
        factor: 2,
        timezone: 'UTC',
        windows: ['01:00-04:00', '06:00-10:00'],
      };
    }
    return null;
  }

  return null;
}

function getZonedDateParts(nowMs, timeZone = DEEPSEEK_PEAK_TIMEZONE) {
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const wd = weekdayMap[get('weekday')] || 0;
  const rawHour = Number(get('hour'));
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(get('minute'));
  return {
    ymd: `${year}-${month}-${day}`,
    weekday: wd,
    minutesOfDay: hour * 60 + minute,
  };
}

function parseHhMm(str) {
  const m = /^(\d{1,2}):(\d{2})$/u.exec(String(str ?? '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function parseWindows(windows = DEEPSEEK_PEAK_WINDOWS) {
  const parsed = [];
  for (const w of windows) {
    const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(String(w).trim());
    if (!m) continue;
    parsed.push({
      label: String(w).trim(),
      start: Number(m[1]) * 60 + Number(m[2]),
      end: Number(m[3]) * 60 + Number(m[4]),
    });
  }
  return parsed.sort((a, b) => a.start - b.start);
}

/**
 * Extract structured UTC time-window rules from OpenCode's live `cost.multipliers` array.
 * Example entry from `https://opencode.ai/inference/go/v1/models`:
 *   {
 *     when: {
 *       utc_days: { in: ["mon","tue","wed","thu","fri"] },
 *       any: [
 *         { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
 *         { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] }
 *       ]
 *     },
 *     factor: 2
 *   }
 */
export function parseOpencodeTimeMultipliers(multipliers = []) {
  const rules = [];
  for (const entry of Array.isArray(multipliers) ? multipliers : []) {
    const when = entry?.when;
    const rawFactor = typeof entry?.factor === 'number' ? entry.factor : Number(entry?.factor?.text);
    if (!when || !Number.isFinite(rawFactor) || rawFactor <= 1) continue;

    // Extract weekdays
    const dayTokens = Array.isArray(when.utc_days?.in) ? when.utc_days.in : [];
    const weekdays = dayTokens
      .map((d) => UTC_DAY_TO_NUM[String(d).toLowerCase()])
      .filter((n) => Number.isInteger(n));
    const effectiveWeekdays = weekdays.length > 0 ? weekdays : [1, 2, 3, 4, 5, 6, 7];

    // Extract UTC hour ranges from `when.any` or `when.all`
    const clauses = Array.isArray(when.any)
      ? when.any
      : Array.isArray(when.all)
        ? [{ all: when.all }]
        : when.utc_hours
          ? [{ all: [{ utc_hours: when.utc_hours }] }]
          : [];

    const windows = [];
    for (const clause of clauses) {
      const checks = Array.isArray(clause?.all) ? clause.all : clause?.utc_hours ? [clause] : [];
      let gte = null;
      let lt = null;
      for (const chk of checks) {
        if (chk?.utc_hours?.gte) gte = chk.utc_hours.gte;
        if (chk?.utc_hours?.lt) lt = chk.utc_hours.lt;
      }
      const start = parseHhMm(gte);
      const end = parseHhMm(lt);
      if (start !== null && end !== null && end > start) {
        windows.push({ label: `${gte}-${lt}`, start, end });
      }
    }

    if (windows.length > 0) {
      rules.push({
        timezone: 'UTC',
        weekdays: effectiveWeekdays,
        windows: windows.sort((a, b) => a.start - b.start),
        factor: rawFactor,
      });
    }
  }
  return rules;
}

function evaluateScheduleWindow({ nowMs, tz, weekdays, parsedWindows, holidayExempt = false }) {
  const current = getZonedDateParts(nowMs, tz);
  const isChinaHoliday = holidayExempt && CHINA_STATUTORY_HOLIDAYS.has(current.ymd);
  const isPeakDay = weekdays.includes(current.weekday) && !isChinaHoliday;

  let activeWindow = null;
  if (isPeakDay) {
    for (const w of parsedWindows) {
      if (current.minutesOfDay >= w.start && current.minutesOfDay < w.end) {
        activeWindow = w;
        break;
      }
    }
  }

  const isPeak = Boolean(activeWindow);
  let nextChangeInMin = null;
  let nextChangeType = '';

  if (isPeak && activeWindow) {
    nextChangeInMin = Math.max(1, activeWindow.end - current.minutesOfDay);
    nextChangeType = 'to_off_peak';
  } else if (parsedWindows.length > 0) {
    nextChangeType = 'to_peak';
    if (isPeakDay) {
      const later = parsedWindows.find((w) => w.start > current.minutesOfDay);
      if (later) {
        nextChangeInMin = later.start - current.minutesOfDay;
      }
    }
    if (nextChangeInMin === null) {
      const firstWindowStart = parsedWindows[0].start;
      for (let d = 1; d <= 14; d++) {
        const probe = getZonedDateParts(nowMs + d * 24 * 60 * 60 * 1000, tz);
        const probeHoliday = holidayExempt && CHINA_STATUTORY_HOLIDAYS.has(probe.ymd);
        if (weekdays.includes(probe.weekday) && !probeHoliday) {
          nextChangeInMin = d * 1440 - current.minutesOfDay + firstWindowStart;
          break;
        }
      }
    }
  }

  return {
    isPeak,
    isChinaHoliday,
    activeWindow: activeWindow?.label || null,
    nextChangeInMin,
    nextChangeType,
  };
}

/**
 * Evaluate current Peak / Off-Peak pricing state and countdown.
 *
 * Priority order:
 *   - PackyCode:   1) Live `livePricing.packycode.peakActive` (if fresh <= 10 min) + `peakPricing` rules
 *                  2) `peakPricing` / `livePricing.packycode.peakPricing` rules
 *                  3) Built-in fallback schedule
 *   - OpenCode Go: 1) Live `livePricing.opencode.models[model].multipliers` + server clock offset
 *                  2) Built-in UTC weekday fallback schedule
 *   - DeepSeek:    Official schedule + CN statutory holiday exemption + server clock offset (if available)
 */
export function evaluateDeepSeekPeakPricing({
  provider = null,
  model = '',
  peakPricing = null,
  livePricing = null,
  now = Date.now(),
} = {}) {
  const channel = detectDeepSeekPricingChannel(provider, model);
  if (!channel) {
    return {
      applicable: false,
      isPeak: false,
      factor: 1,
      peakFactor: 1,
      source: '',
      channelType: '',
      holidayExempt: false,
      isChinaHoliday: false,
      activeWindow: null,
      nextChangeInMin: null,
      nextChangeType: '',
      timezone: DEEPSEEK_PEAK_TIMEZONE,
      windows: [],
    };
  }

  const bareModel = normalizeBareModelId(model || provider?.defaultModel || '');

  // ---- 1. PackyCode: API-First (`peak_active` + `peak_pricing`) ----
  if (channel.channelType === 'packycode') {
    const livePacky = livePricing?.packycode?.ok ? livePricing.packycode : null;
    const effectiveClockOffset = Number(livePacky?.clockOffsetMs ?? livePricing?.clockOffsetMs ?? 0) || 0;
    const calibratedNow = now + effectiveClockOffset;
    const effectivePeakCfg = peakPricing || livePacky?.peakPricing || null;

    let tz = DEEPSEEK_PEAK_TIMEZONE;
    let windows = [...DEEPSEEK_PEAK_WINDOWS];
    let ruleFactor = channel.factor;
    let weekdays = [1, 2, 3, 4, 5];
    let ruleEnabled = true;

    if (effectivePeakCfg && typeof effectivePeakCfg === 'object') {
      if (effectivePeakCfg.enabled === false) {
        ruleEnabled = false;
      } else {
        const rules = Array.isArray(effectivePeakCfg.rules) ? effectivePeakCfg.rules : [];
        const matchedRule =
          rules.find((r) => {
            if (!r || r.enabled === false) return false;
            if (!bareModel) return true;
            const list = Array.isArray(r.models) ? r.models.map((m) => String(m).toLowerCase()) : [];
            return list.length === 0 || list.includes(bareModel);
          }) || rules.find((r) => r && r.enabled !== false);
        if (matchedRule) {
          if (matchedRule.timezone) tz = matchedRule.timezone;
          if (Array.isArray(matchedRule.windows) && matchedRule.windows.length > 0) windows = matchedRule.windows;
          if (Number(matchedRule.factor) > 1) ruleFactor = Number(matchedRule.factor);
          if (Array.isArray(matchedRule.weekdays) && matchedRule.weekdays.length > 0) weekdays = matchedRule.weekdays;
        }
      }
    }

    const parsedWindows = parseWindows(windows);
    const sched = ruleEnabled
      ? evaluateScheduleWindow({ nowMs: calibratedNow, tz, weekdays, parsedWindows, holidayExempt: false })
      : { isPeak: false, isChinaHoliday: false, activeWindow: null, nextChangeInMin: null, nextChangeType: '' };

    // Trust live server `peak_active` when fresh (<= 10 min)
    const packyFetchedMs = livePacky?.fetchedAt ? Date.parse(livePacky.fetchedAt) : 0;
    const packyFresh = Boolean(livePacky && Number.isFinite(packyFetchedMs) && now - packyFetchedMs <= PACKY_LIVE_ACTIVE_MAX_AGE_MS);

    if (packyFresh && livePacky.peakActive && typeof livePacky.peakActive === 'object') {
      const activeMap = livePacky.peakActive;
      let liveFactor = null;
      if (bareModel && bareModel in activeMap) {
        liveFactor = Number(activeMap[bareModel]);
      } else if (!bareModel) {
        const dsFactors = Object.entries(activeMap)
          .filter(([k]) => k.toLowerCase().includes('deepseek'))
          .map(([, v]) => Number(v))
          .filter((v) => Number.isFinite(v) && v > 1);
        if (dsFactors.length > 0) liveFactor = Math.max(...dsFactors);
      } else {
        // Model specified and NOT present in live `peak_active`: check if model is in peak_pricing.rules;
        // if live `peak_active` is empty ({}), server explicitly says off-peak right now!
        liveFactor = 1;
      }

      const isPeakLive = Number.isFinite(liveFactor) && liveFactor > 1;
      return {
        applicable: true,
        isPeak: isPeakLive,
        factor: isPeakLive ? liveFactor : 1,
        peakFactor: isPeakLive ? liveFactor : ruleFactor,
        source: 'packy-api-live',
        channelType: 'packycode',
        holidayExempt: false,
        isChinaHoliday: false,
        activeWindow: isPeakLive ? sched.activeWindow : null,
        nextChangeInMin: sched.nextChangeInMin,
        nextChangeType: isPeakLive ? 'to_off_peak' : 'to_peak',
        timezone: tz,
        windows: parsedWindows.map((w) => w.label),
      };
    }

    return {
      applicable: true,
      isPeak: sched.isPeak,
      factor: sched.isPeak ? ruleFactor : 1,
      peakFactor: ruleFactor,
      source: livePacky ? 'packy-api-rules' : 'local-fallback',
      channelType: 'packycode',
      holidayExempt: false,
      isChinaHoliday: false,
      activeWindow: sched.activeWindow,
      nextChangeInMin: sched.nextChangeInMin,
      nextChangeType: sched.nextChangeType,
      timezone: tz,
      windows: parsedWindows.map((w) => w.label),
    };
  }

  // ---- 2. OpenCode Go: API-First (`cost.multipliers` from `/inference/go/v1/models`) ----
  if (channel.channelType === 'opencode-go') {
    const liveOc = livePricing?.opencode?.ok ? livePricing.opencode : null;
    const effectiveClockOffset = Number(liveOc?.clockOffsetMs ?? livePricing?.clockOffsetMs ?? 0) || 0;
    const calibratedNow = now + effectiveClockOffset;

    if (liveOc?.models && typeof liveOc.models === 'object') {
      const modelMeta = bareModel ? liveOc.models[bareModel] : null;
      if (modelMeta) {
        const parsedRules = parseOpencodeTimeMultipliers(modelMeta.multipliers);
        if (parsedRules.length === 0) {
          // Model exists in live OpenCode Go catalog with ZERO time multipliers (no peak pricing!)
          return {
            applicable: false,
            isPeak: false,
            factor: 1,
            peakFactor: 1,
            source: 'opencode-api-rules',
            channelType: 'opencode-go',
            holidayExempt: false,
            isChinaHoliday: false,
            activeWindow: null,
            nextChangeInMin: null,
            nextChangeType: '',
            timezone: 'UTC',
            windows: [],
          };
        }
        const primaryRule = parsedRules[0];
        const sched = evaluateScheduleWindow({
          nowMs: calibratedNow,
          tz: primaryRule.timezone,
          weekdays: primaryRule.weekdays,
          parsedWindows: primaryRule.windows,
          holidayExempt: false,
        });
        return {
          applicable: true,
          isPeak: sched.isPeak,
          factor: sched.isPeak ? primaryRule.factor : 1,
          peakFactor: primaryRule.factor,
          source: 'opencode-api-rules',
          channelType: 'opencode-go',
          holidayExempt: false,
          isChinaHoliday: false,
          activeWindow: sched.activeWindow,
          nextChangeInMin: sched.nextChangeInMin,
          nextChangeType: sched.nextChangeType,
          timezone: primaryRule.timezone,
          windows: primaryRule.windows.map((w) => w.label),
        };
      }
    }

    // Fallback UTC weekday rule matching OpenCode Go live schema
    const fallbackWindows = parseWindows(['01:00-04:00', '06:00-10:00']);
    const sched = evaluateScheduleWindow({
      nowMs: calibratedNow,
      tz: 'UTC',
      weekdays: [1, 2, 3, 4, 5],
      parsedWindows: fallbackWindows,
      holidayExempt: false,
    });
    return {
      applicable: true,
      isPeak: sched.isPeak,
      factor: sched.isPeak ? 2 : 1,
      peakFactor: 2,
      source: 'local-fallback',
      channelType: 'opencode-go',
      holidayExempt: false,
      isChinaHoliday: false,
      activeWindow: sched.activeWindow,
      nextChangeInMin: sched.nextChangeInMin,
      nextChangeType: sched.nextChangeType,
      timezone: 'UTC',
      windows: fallbackWindows.map((w) => w.label),
    };
  }

  // ---- 3. DeepSeek Official: Official schedule + CN statutory holiday exemption + server clock offset ----
  const effectiveClockOffset = Number(livePricing?.clockOffsetMs ?? 0) || 0;
  const calibratedNow = now + effectiveClockOffset;
  const dsWindows = parseWindows(DEEPSEEK_PEAK_WINDOWS);
  const sched = evaluateScheduleWindow({
    nowMs: calibratedNow,
    tz: DEEPSEEK_PEAK_TIMEZONE,
    weekdays: [1, 2, 3, 4, 5],
    parsedWindows: dsWindows,
    holidayExempt: true,
  });

  return {
    applicable: true,
    isPeak: sched.isPeak,
    factor: sched.isPeak ? 2 : 1,
    peakFactor: 2,
    source: 'deepseek-official-rules',
    channelType: 'deepseek-official',
    holidayExempt: true,
    isChinaHoliday: sched.isChinaHoliday,
    activeWindow: sched.activeWindow,
    nextChangeInMin: sched.nextChangeInMin,
    nextChangeType: sched.nextChangeType,
    timezone: DEEPSEEK_PEAK_TIMEZONE,
    windows: dsWindows.map((w) => w.label),
  };
}

/**
 * Fetch live PackyCode `peak_active` + `peak_pricing` from public `/api/pricing`.
 */
export async function fetchPackyLivePricing({ fetchImpl = fetch, timeoutMs = 10_000, now = Date.now() } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(PACKYCODE_PRICING_API_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    const clockOffsetMs = parseClockOffsetMs(res.headers, now);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, clockOffsetMs };
    const json = await res.json();
    const rawActive = json?.peak_active && typeof json.peak_active === 'object' ? json.peak_active : {};
    const peakActive = {};
    for (const [k, v] of Object.entries(rawActive)) {
      const num = Number(v);
      if (k && Number.isFinite(num) && num > 0) {
        peakActive[String(k).toLowerCase()] = num;
      }
    }
    return {
      ok: true,
      fetchedAt: new Date(now).toISOString(),
      clockOffsetMs,
      peakActive,
      peakPricing: json?.peak_pricing && typeof json.peak_pricing === 'object' ? json.peak_pricing : null,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), clockOffsetMs: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch live OpenCode Go model `cost.multipliers` from public `/inference/go/v1/models`.
 * Only retains compact multiplier metadata for DeepSeek (and any time-multiplied) models to keep state tiny.
 */
export async function fetchOpencodeLivePricing({ fetchImpl = fetch, timeoutMs = 10_000, now = Date.now() } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(OPENCODE_GO_MODELS_API_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    const clockOffsetMs = parseClockOffsetMs(res.headers, now);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, clockOffsetMs };
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    const models = {};
    for (const item of list) {
      const id = String(item?.id ?? '').trim().toLowerCase();
      if (!id) continue;
      const mults = Array.isArray(item?.cost?.multipliers) ? item.cost.multipliers : [];
      if (id.includes('deepseek') || mults.length > 0) {
        models[id] = {
          multipliers: mults,
        };
      }
    }
    return {
      ok: true,
      fetchedAt: new Date(now).toISOString(),
      clockOffsetMs,
      models,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), clockOffsetMs: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lightweight in-memory TTL cache for live PackyCode + OpenCode pricing metadata and clock calibration.
 */
export class LivePricingCache {
  constructor({ fetchImpl = fetch } = {}) {
    this.fetchImpl = fetchImpl;
    this.packycode = null;
    this.packyFetchedAt = 0;
    this.opencode = null;
    this.opencodeFetchedAt = 0;
    this.inFlightPacky = null;
    this.inFlightOpencode = null;
  }

  ingestPackyPayload(payload, { now = Date.now(), clockOffsetMs = 0 } = {}) {
    if (!payload || typeof payload !== 'object') return;
    const rawActive = payload.peak_active && typeof payload.peak_active === 'object' ? payload.peak_active : {};
    const peakActive = {};
    for (const [k, v] of Object.entries(rawActive)) {
      const num = Number(v);
      if (k && Number.isFinite(num) && num > 0) {
        peakActive[String(k).toLowerCase()] = num;
      }
    }
    this.packycode = {
      ok: true,
      fetchedAt: new Date(now).toISOString(),
      clockOffsetMs,
      peakActive,
      peakPricing: payload.peak_pricing && typeof payload.peak_pricing === 'object' ? payload.peak_pricing : null,
    };
    this.packyFetchedAt = now;
  }

  getSnapshot() {
    const clockOffsetMs =
      this.packycode?.clockOffsetMs ||
      this.opencode?.clockOffsetMs ||
      0;
    if (!this.packycode && !this.opencode) return null;
    return {
      clockOffsetMs,
      packycode: this.packycode,
      opencode: this.opencode,
    };
  }

  async refresh({
    includePacky = true,
    includeOpencode = true,
    forceRefresh = false,
    now = Date.now(),
  } = {}) {
    const tasks = [];

    if (includePacky) {
      const stale = !this.packycode || forceRefresh || now - this.packyFetchedAt >= PACKY_LIVE_PRICING_TTL_MS;
      if (stale) {
        if (!this.inFlightPacky) {
          this.inFlightPacky = fetchPackyLivePricing({ fetchImpl: this.fetchImpl, now })
            .then((res) => {
              if (res.ok) {
                this.packycode = res;
                this.packyFetchedAt = Date.now();
              }
              return res;
            })
            .finally(() => {
              this.inFlightPacky = null;
            });
        }
        tasks.push(this.inFlightPacky);
      }
    }

    if (includeOpencode) {
      const stale = !this.opencode || forceRefresh || now - this.opencodeFetchedAt >= OPENCODE_LIVE_PRICING_TTL_MS;
      if (stale) {
        if (!this.inFlightOpencode) {
          this.inFlightOpencode = fetchOpencodeLivePricing({ fetchImpl: this.fetchImpl, now })
            .then((res) => {
              if (res.ok) {
                this.opencode = res;
                this.opencodeFetchedAt = Date.now();
              }
              return res;
            })
            .finally(() => {
              this.inFlightOpencode = null;
            });
        }
        tasks.push(this.inFlightOpencode);
      }
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
    return this.getSnapshot();
  }
}
