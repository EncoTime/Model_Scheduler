/**
 * High-performance Token Usage Statistics Engine for Model Scheduler.
 *
 * Mathematical & algorithmic foundations:
 *  1. Multi-Resolution Hierarchical Time-Bucket Rollups (RRD-style, O(1) bounded space):
 *     - L1 (`m1`):  1-minute buckets,  120 slots (2h)  -> exact 5m / 15m / 1h + prior-window delta
 *     - L2 (`m15`): 15-minute buckets, 192 slots (48h) -> exact 6h / 12h / 1d + prior-window delta
 *     - L3 (`h1`):  1-hour buckets,    744 slots (31d) -> exact 1M (30d)
 *     - L4 (`d1`):  1-day buckets,     366 slots (1Y)  -> exact 1Y (365d)
 *     Each bucket tracks workflow & chat sources independently so source filtering is O(1).
 *  2. Typed-Array Prefix Sums (Float64Array):
 *     - O(1) sliding window totals, O(1) prior-window trend delta, and O(B) chart bin projection.
 *  3. Monotonically timestamp-ordered compact event ledger + Binary Search (lowerBound/upperBound):
 *     - O(log N + K) time-window session & task drill-down and O(log N + D) exact range deletion.
 *  4. Paul Heckbert's "Nice Numbers for Graph Labels" axis scaling for clean SVG chart ticks.
 *
 * Zero Node built-ins / zero external dependencies so pure helpers can be imported by core, UI, and tests.
 */

export const TOKEN_STATS_SCHEMA_VERSION = 1;
export const MAX_STATS_EVENTS = 10_000;
export const STATS_EVENT_RETENTION_MS = 366 * 24 * 60 * 60 * 1000;
export const DEFAULT_SESSION_PAGE_LIMIT = 100;
export const MAX_SESSION_PAGE_LIMIT = 500;
export const MAX_PROVIDER_BREAKDOWN = 8;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const BUCKET_TIERS = Object.freeze({
  m1:  { id: 'm1',  stepMs: MINUTE_MS,      maxSlots: 120 },
  m15: { id: 'm15', stepMs: 15 * MINUTE_MS, maxSlots: 192 },
  h1:  { id: 'h1',  stepMs: HOUR_MS,        maxSlots: 744 },
  d1:  { id: 'd1',  stepMs: DAY_MS,         maxSlots: 366 },
});

export const BUCKET_TIER_IDS = Object.freeze(['m1', 'm15', 'h1', 'd1']);

export const STATS_RANGE_ORDER = Object.freeze(['5m', '15m', '1h', '6h', '12h', '1d', '1M', '1Y']);

export const STATS_TIME_RANGES = Object.freeze({
  '5m':  { id: '5m',  tier: 'm1',  slots: 5,   bins: 5,  windowMs: 5 * MINUTE_MS },
  '15m': { id: '15m', tier: 'm1',  slots: 15,  bins: 15, windowMs: 15 * MINUTE_MS },
  '1h':  { id: '1h',  tier: 'm1',  slots: 60,  bins: 12, windowMs: 60 * MINUTE_MS },
  '6h':  { id: '6h',  tier: 'm15', slots: 24,  bins: 24, windowMs: 6 * HOUR_MS },
  '12h': { id: '12h', tier: 'm15', slots: 48,  bins: 24, windowMs: 12 * HOUR_MS },
  '1d':  { id: '1d',  tier: 'm15', slots: 96,  bins: 24, windowMs: 24 * HOUR_MS },
  '1M':  { id: '1M',  tier: 'h1',  slots: 720, bins: 30, windowMs: 30 * DAY_MS },
  '1Y':  { id: '1Y',  tier: 'd1',  slots: 365, bins: 12, windowMs: 365 * DAY_MS },
});

export const CLEAR_PRESET_DURATIONS_MS = Object.freeze({
  '5m':  5 * MINUTE_MS,
  '15m': 15 * MINUTE_MS,
  '1h':  HOUR_MS,
  '6h':  6 * HOUR_MS,
  '12h': 12 * HOUR_MS,
  '1d':  DAY_MS,
  '7d':  7 * DAY_MS,
  '1M':  30 * DAY_MS,
  '90d': 90 * DAY_MS,
});

export const VALID_STATS_SOURCES = new Set(['all', 'workflow', 'chat']);
export const VALID_STATS_STAGES = new Set(['all', 'plan', 'implement', 'chat']);

function toSafeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

function clampString(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f]+/gu, ' ').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function cleanId(value, maxLen = 128) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, '').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function normalizeStatsSource(raw) {
  const s = String(raw || 'all').trim().toLowerCase();
  return VALID_STATS_SOURCES.has(s) ? s : 'all';
}

export function normalizeStatsStage(raw) {
  const s = String(raw || 'all').trim().toLowerCase();
  return VALID_STATS_STAGES.has(s) ? s : 'all';
}

export function normalizeStatsRange(raw) {
  const r = String(raw || '1d').trim();
  return Object.hasOwn(STATS_TIME_RANGES, r) ? r : '1d';
}

/**
 * Normalize usage payloads from all 7 runners & 4 wire APIs into canonical non-negative integers.
 */
export function normalizeTokenUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      hasUsage: false,
    };
  }
  const hasInput =
    raw.input_tokens !== undefined ||
    raw.prompt_tokens !== undefined ||
    raw.inputTokens !== undefined ||
    raw.input !== undefined;
  const hasOutput =
    raw.output_tokens !== undefined ||
    raw.completion_tokens !== undefined ||
    raw.outputTokens !== undefined ||
    raw.output !== undefined;

  const inputTokens = toSafeInt(
    raw.input_tokens ?? raw.prompt_tokens ?? raw.inputTokens ?? raw.input ?? 0,
  );
  const outputTokens = toSafeInt(
    raw.output_tokens ?? raw.completion_tokens ?? raw.outputTokens ?? raw.output ?? 0,
  );
  const cacheReadTokens = toSafeInt(
    raw.cache_read_input_tokens ??
      raw.cache_read_tokens ??
      raw.cached_input_tokens ??
      raw.cached_tokens ??
      raw.cacheReadTokens ??
      raw.cacheRead ??
      raw.prompt_tokens_details?.cached_tokens ??
      raw.input_tokens_details?.cached_tokens ??
      0,
  );
  const cacheWriteTokens = toSafeInt(
    raw.cache_creation_input_tokens ??
      raw.cache_write_input_tokens ??
      raw.cacheWriteTokens ??
      raw.cacheWrite ??
      0,
  );
  const reasoningTokens = toSafeInt(
    raw.reasoning_output_tokens ??
      raw.reasoning_tokens ??
      raw.thinking_tokens ??
      raw.reasoningTokens ??
      raw.completion_tokens_details?.reasoning_tokens ??
      raw.output_tokens_details?.reasoning_tokens ??
      0,
  );
  const hasUsage =
    Boolean(hasInput || hasOutput) ||
    inputTokens > 0 ||
    outputTokens > 0 ||
    cacheReadTokens > 0 ||
    reasoningTokens > 0;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    hasUsage,
  };
}

/**
 * Aggregate TRUE total token consumption for a workflow run record by summing all
 * executed attempts that produced usage (including failed, retried, race-cancelled,
 * parallel, and ensemble branches). Falls back to `runRecord.usage` when attempts
 * do not carry individual usage objects.
 */
export function extractRunTokenUsage(runRecord) {
  if (!runRecord || typeof runRecord !== 'object') {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      hasUsage: false,
      splits: null,
      primaryProviderId: '',
      primaryModel: '',
      attemptCount: 0,
    };
  }

  const attempts = Array.isArray(runRecord.attempts)
    ? runRecord.attempts.filter((a) => a && typeof a === 'object')
    : [];

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let attemptUsageHits = 0;
  const splitMap = new Map();

  for (const att of attempts) {
    if (!att.usage || typeof att.usage !== 'object') continue;
    const u = normalizeTokenUsage(att.usage);
    if (!u.hasUsage) continue;
    attemptUsageHits++;
    inputTokens += u.inputTokens;
    outputTokens += u.outputTokens;
    cacheReadTokens += u.cacheReadTokens;
    cacheWriteTokens += u.cacheWriteTokens;
    reasoningTokens += u.reasoningTokens;

    const pid = cleanId(att.providerId || runRecord.winnerProviderId || '', 64);
    const model = clampString(att.model || runRecord.winnerModel || '', 120);
    const key = `${pid}\u0000${model}`;
    const prev = splitMap.get(key);
    if (prev) {
      prev.in += u.inputTokens;
      prev.out += u.outputTokens;
      prev.cr += u.cacheReadTokens;
      prev.rt += u.reasoningTokens;
    } else {
      splitMap.set(key, {
        pid,
        model,
        in: u.inputTokens,
        out: u.outputTokens,
        cr: u.cacheReadTokens,
        rt: u.reasoningTokens,
      });
    }
  }

  let hasUsage = attemptUsageHits > 0;
  if (!hasUsage && runRecord.usage && typeof runRecord.usage === 'object') {
    const fallback = normalizeTokenUsage(runRecord.usage);
    inputTokens = fallback.inputTokens;
    outputTokens = fallback.outputTokens;
    cacheReadTokens = fallback.cacheReadTokens;
    cacheWriteTokens = fallback.cacheWriteTokens;
    reasoningTokens = fallback.reasoningTokens;
    hasUsage = fallback.hasUsage;
  }

  const lastExecutedAttempt = [...attempts]
    .reverse()
    .find((a) => a.outcome !== 'skipped' && (a.providerId || a.model));
  const primaryProviderId = cleanId(
    runRecord.winnerProviderId || lastExecutedAttempt?.providerId || attempts[0]?.providerId || '',
    64,
  );
  const primaryModel = clampString(
    runRecord.winnerModel || lastExecutedAttempt?.model || attempts[0]?.model || '',
    120,
  );

  const splits = splitMap.size > 1 ? [...splitMap.values()] : null;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    hasUsage,
    splits,
    primaryProviderId,
    primaryModel,
    attemptCount: attempts.filter((a) => a.outcome !== 'skipped').length || attempts.length || 1,
  };
}

/**
 * Bucket tuple layout (11 non-negative integers):
 *  [0]  epochMs (aligned start of bucket)
 *  [1]  workflow inputTokens
 *  [2]  workflow outputTokens
 *  [3]  workflow cacheReadTokens
 *  [4]  workflow reasoningTokens
 *  [5]  workflow eventCount
 *  [6]  chat inputTokens
 *  [7]  chat outputTokens
 *  [8]  chat cacheReadTokens
 *  [9]  chat reasoningTokens
 *  [10] chat eventCount
 */
function createZeroBucket(epochMs) {
  return [epochMs, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
}

function isBucketZero(b) {
  return (
    b[1] <= 0 &&
    b[2] <= 0 &&
    b[3] <= 0 &&
    b[4] <= 0 &&
    b[5] <= 0 &&
    b[6] <= 0 &&
    b[7] <= 0 &&
    b[8] <= 0 &&
    b[9] <= 0 &&
    b[10] <= 0
  );
}

function normalizeBucketTuple(raw) {
  if (!Array.isArray(raw) || raw.length < 11) return null;
  const epoch = Number(raw[0]);
  if (!Number.isFinite(epoch) || epoch < 0) return null;
  const b = [
    Math.floor(epoch),
    toSafeInt(raw[1]),
    toSafeInt(raw[2]),
    toSafeInt(raw[3]),
    toSafeInt(raw[4]),
    toSafeInt(raw[5]),
    toSafeInt(raw[6]),
    toSafeInt(raw[7]),
    toSafeInt(raw[8]),
    toSafeInt(raw[9]),
    toSafeInt(raw[10]),
  ];
  return isBucketZero(b) ? null : b;
}

export function createEmptyTokenStats() {
  return {
    schemaVersion: TOKEN_STATS_SCHEMA_VERSION,
    backfilledRuns: false,
    updatedAt: null,
    buckets: {
      m1: [],
      m15: [],
      h1: [],
      d1: [],
    },
    events: [],
  };
}

function normalizeEventRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ts = Number(raw.ts);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const src = raw.src === 'chat' ? 'chat' : 'workflow';
  const ev = {
    id: cleanId(raw.id || '', 96) || `ev_${Math.floor(ts)}`,
    ts: Math.floor(ts),
    cid: cleanId(raw.cid || '', 128),
    title: clampString(raw.title || '', 80),
    src,
    stage: src === 'chat' ? 'chat' : raw.stage === 'plan' ? 'plan' : 'implement',
    mode: clampString(raw.mode || (src === 'chat' ? 'chat' : 'serial'), 24),
    pid: cleanId(raw.pid || '', 64),
    model: clampString(raw.model || '', 120),
    st: raw.st === 'failed' || raw.st === 'aborted' ? raw.st : 'succeeded',
    dur: toSafeInt(raw.dur),
    in: toSafeInt(raw.in),
    out: toSafeInt(raw.out),
    cr: toSafeInt(raw.cr),
    rt: toSafeInt(raw.rt),
    att: Math.max(1, toSafeInt(raw.att) || 1),
    hu: raw.hu !== false,
  };
  if (Array.isArray(raw.splits) && raw.splits.length > 1) {
    const cleanSplits = raw.splits
      .filter((s) => s && typeof s === 'object')
      .slice(0, 12)
      .map((s) => ({
        pid: cleanId(s.pid || '', 64),
        model: clampString(s.model || '', 120),
        in: toSafeInt(s.in),
        out: toSafeInt(s.out),
        cr: toSafeInt(s.cr),
        rt: toSafeInt(s.rt),
      }))
      .filter((s) => s.in > 0 || s.out > 0 || s.cr > 0 || s.rt > 0);
    if (cleanSplits.length > 1) ev.splits = cleanSplits;
  }
  return ev;
}

/**
 * Sanitize and normalize a deserialized token-stats store document.
 */
export function normalizeTokenStatsStore(raw) {
  const base = createEmptyTokenStats();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  base.backfilledRuns = Boolean(raw.backfilledRuns);
  base.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;

  if (raw.buckets && typeof raw.buckets === 'object') {
    for (const tierId of BUCKET_TIER_IDS) {
      const list = Array.isArray(raw.buckets[tierId]) ? raw.buckets[tierId] : [];
      const byEpoch = new Map();
      for (const item of list) {
        const b = normalizeBucketTuple(item);
        if (!b) continue;
        const prev = byEpoch.get(b[0]);
        if (prev) {
          for (let i = 1; i < 11; i++) prev[i] += b[i];
        } else {
          byEpoch.set(b[0], b);
        }
      }
      base.buckets[tierId] = [...byEpoch.values()].sort((a, b) => a[0] - b[0]);
    }
  }

  if (Array.isArray(raw.events)) {
    const seen = new Set();
    const cleaned = [];
    for (const item of raw.events) {
      const ev = normalizeEventRecord(item);
      if (!ev) continue;
      if (seen.has(ev.id)) continue;
      seen.add(ev.id);
      cleaned.push(ev);
    }
    cleaned.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    base.events = cleaned.length > MAX_STATS_EVENTS ? cleaned.slice(-MAX_STATS_EVENTS) : cleaned;
  }

  return base;
}

/**
 * Binary search: first index in sorted array where keyFn(arr[idx]) >= target.
 * Time complexity: O(log N).
 */
export function lowerBound(arr, target, keyFn) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keyFn(arr[mid]) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Binary search: first index in sorted array where keyFn(arr[idx]) > target.
 * Time complexity: O(log N).
 */
export function upperBound(arr, target, keyFn) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keyFn(arr[mid]) <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function addEventToTierBuckets(tierList, stepMs, ev, sign = 1) {
  const epoch = Math.floor(ev.ts / stepMs) * stepMs;
  const idx = lowerBound(tierList, epoch, (b) => b[0]);
  const offset = ev.src === 'chat' ? 6 : 1;

  if (idx < tierList.length && tierList[idx][0] === epoch) {
    const b = tierList[idx];
    b[offset] = Math.max(0, b[offset] + sign * ev.in);
    b[offset + 1] = Math.max(0, b[offset + 1] + sign * ev.out);
    b[offset + 2] = Math.max(0, b[offset + 2] + sign * ev.cr);
    b[offset + 3] = Math.max(0, b[offset + 3] + sign * ev.rt);
    b[offset + 4] = Math.max(0, b[offset + 4] + sign * 1);
    if (sign < 0 && isBucketZero(b)) {
      tierList.splice(idx, 1);
    }
    return;
  }

  if (sign < 0) return;

  const b = createZeroBucket(epoch);
  b[offset] = ev.in;
  b[offset + 1] = ev.out;
  b[offset + 2] = ev.cr;
  b[offset + 3] = ev.rt;
  b[offset + 4] = 1;
  tierList.splice(idx, 0, b);
}

/**
 * Lazy eviction of expired buckets and events beyond retention horizon.
 */
export function pruneTokenStats(store, nowMs = Date.now()) {
  const safeNow = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  for (const tierId of BUCKET_TIER_IDS) {
    const cfg = BUCKET_TIERS[tierId];
    const list = store.buckets[tierId];
    if (!Array.isArray(list) || list.length === 0) continue;
    const minEpoch = (Math.floor(safeNow / cfg.stepMs) - cfg.maxSlots + 1) * cfg.stepMs;
    const cutIdx = lowerBound(list, minEpoch, (b) => b[0]);
    if (cutIdx > 0) {
      list.splice(0, cutIdx);
    }
  }

  const minEventTs = safeNow - STATS_EVENT_RETENTION_MS;
  const evCutIdx = lowerBound(store.events, minEventTs, (e) => e.ts);
  if (evCutIdx > 0) {
    store.events.splice(0, evCutIdx);
  }
  if (store.events.length > MAX_STATS_EVENTS) {
    store.events.splice(0, store.events.length - MAX_STATS_EVENTS);
  }
  return store;
}

/**
 * Incrementally record a single normalized usage event into all 4 rollup tiers
 * and the sorted event ledger. Idempotent on `ev.id`.
 */
export function appendTokenUsageEvent(store, rawEvent, nowMs = Date.now()) {
  const ev = normalizeEventRecord(rawEvent);
  if (!ev) return { added: false, event: null };

  // Fast idempotency check near the tail first, then full scan only if needed.
  for (let i = store.events.length - 1; i >= 0; i--) {
    if (store.events[i].id === ev.id) {
      return { added: false, event: null };
    }
  }

  // Insert maintaining ascending `ts` order (O(1) amortized for real-time appends).
  if (store.events.length === 0 || store.events[store.events.length - 1].ts <= ev.ts) {
    store.events.push(ev);
  } else {
    const insertIdx = upperBound(store.events, ev.ts, (e) => e.ts);
    store.events.splice(insertIdx, 0, ev);
  }

  // Online O(1) incremental rollup into all 4 hierarchical tiers.
  for (const tierId of BUCKET_TIER_IDS) {
    const cfg = BUCKET_TIERS[tierId];
    addEventToTierBuckets(store.buckets[tierId], cfg.stepMs, ev, 1);
  }

  pruneTokenStats(store, Math.max(nowMs, ev.ts));
  store.updatedAt = new Date(Math.max(nowMs, ev.ts)).toISOString();
  return { added: true, event: ev };
}

/**
 * In-place update of an existing workflow token event's token totals & splits
 * (used when late-loser race/ensemble attempts backfill usage) WITHOUT
 * incrementing event/run/session counts or creating duplicate task entries.
 */
export function upsertTokenUsageEvent(store, rawEvent, nowMs = Date.now(), { monotonic = false } = {}) {
  const ev = normalizeEventRecord(rawEvent);
  if (!ev) return { added: false, updated: false, event: null };

  let existingIdx = -1;
  for (let i = store.events.length - 1; i >= 0; i--) {
    if (store.events[i].id === ev.id) {
      existingIdx = i;
      break;
    }
  }
  if (existingIdx < 0) {
    const res = appendTokenUsageEvent(store, ev, nowMs);
    return { added: res.added, updated: false, event: res.event };
  }

  const prev = store.events[existingIdx];
  if (monotonic && (ev.in < prev.in || ev.out < prev.out || ev.cr < prev.cr || ev.rt < prev.rt)) {
    return { added: false, updated: false, event: prev };
  }
  const dIn = ev.in - prev.in;
  const dOut = ev.out - prev.out;
  const dCr = ev.cr - prev.cr;
  const dRt = ev.rt - prev.rt;
  const splitsChanged = JSON.stringify(prev.splits || null) !== JSON.stringify(ev.splits || null);
  if (dIn === 0 && dOut === 0 && dCr === 0 && dRt === 0 && prev.hu === ev.hu && !splitsChanged) {
    return { added: false, updated: false, event: prev };
  }

  const nextEv = {
    ...prev,
    in: ev.in,
    out: ev.out,
    cr: ev.cr,
    rt: ev.rt,
    att: Math.max(prev.att || 1, ev.att || 1),
    hu: ev.hu,
    dur: Math.max(prev.dur || 0, ev.dur || 0),
    ...(ev.splits ? { splits: ev.splits } : {}),
  };
  store.events[existingIdx] = nextEv;

  const offset = prev.src === 'chat' ? 6 : 1;
  for (const tierId of BUCKET_TIER_IDS) {
    const cfg = BUCKET_TIERS[tierId];
    const list = store.buckets[tierId];
    if (!Array.isArray(list) || list.length === 0) continue;
    const epoch = Math.floor(prev.ts / cfg.stepMs) * cfg.stepMs;
    const idx = lowerBound(list, epoch, (b) => b[0]);
    if (idx < list.length && list[idx][0] === epoch) {
      const b = list[idx];
      b[offset] = Math.max(0, b[offset] + dIn);
      b[offset + 1] = Math.max(0, b[offset + 1] + dOut);
      b[offset + 2] = Math.max(0, b[offset + 2] + dCr);
      b[offset + 3] = Math.max(0, b[offset + 3] + dRt);
      // Do NOT touch b[offset + 4] (event count).
    }
  }

  store.updatedAt = new Date(Math.max(nowMs, prev.ts)).toISOString();
  return { added: false, updated: true, event: nextEv };
}

/**
 * Convert a workflow `runRecord` (from router.mjs / runs.json) into a stats event.
 */
export function buildWorkflowTokenEvent(runRecord) {
  if (!runRecord || typeof runRecord !== 'object') return null;
  const stage = String(runRecord.stage || '').trim().toLowerCase();
  if (stage !== 'plan' && stage !== 'implement') return null;
  const completedMs = Date.parse(runRecord.completedAt || runRecord.startedAt || '');
  const ts = Number.isFinite(completedMs) && completedMs > 0 ? completedMs : Date.now();
  const usage = extractRunTokenUsage(runRecord);
  const id = cleanId(runRecord.id || '', 96) || `run_${Math.floor(ts)}`;
  const cid = cleanId(runRecord.sessionId || runRecord.conversationId || '', 128);
  const title = clampString(runRecord.taskTitle || runRecord.sessionTitle || '', 80);
  return {
    id,
    ts: Math.floor(ts),
    cid,
    title,
    src: 'workflow',
    stage: runRecord.stage === 'plan' ? 'plan' : 'implement',
    mode: clampString(runRecord.mode || 'serial', 24),
    pid: usage.primaryProviderId,
    model: usage.primaryModel,
    st: runRecord.status === 'failed' || runRecord.status === 'aborted' ? runRecord.status : 'succeeded',
    dur: toSafeInt(runRecord.durationMs),
    in: usage.inputTokens,
    out: usage.outputTokens,
    cr: usage.cacheReadTokens,
    rt: usage.reasoningTokens,
    att: usage.attemptCount,
    hu: usage.hasUsage,
    ...(usage.splits ? { splits: usage.splits } : {}),
  };
}

/**
 * Convert a main-chat call usage sample into a stats event.
 */
export function buildChatTokenEvent({
  id = '',
  ts = Date.now(),
  sessionId = '',
  providerId = '',
  model = '',
  durationMs = 0,
  usage = null,
  status = 'succeeded',
  title = '',
} = {}) {
  const norm = normalizeTokenUsage(usage);
  const safeTs = Number.isFinite(Number(ts)) && Number(ts) > 0 ? Math.floor(Number(ts)) : Date.now();
  return {
    id: cleanId(id, 96) || `chat_${safeTs}_${Math.floor(Math.random() * 1e6).toString(36)}`,
    ts: safeTs,
    cid: cleanId(sessionId, 128),
    title: clampString(title, 80),
    src: 'chat',
    stage: 'chat',
    mode: 'chat',
    pid: cleanId(providerId, 64),
    model: clampString(model, 120),
    st: status === 'failed' || status === 'aborted' ? status : 'succeeded',
    dur: toSafeInt(durationMs),
    in: norm.inputTokens,
    out: norm.outputTokens,
    cr: norm.cacheReadTokens,
    rt: norm.reasoningTokens,
    att: 1,
    hu: norm.hasUsage,
  };
}

/**
 * Idempotent one-time backfill from existing `runs.json` entries into an empty token-stats store.
 */
export function backfillTokenStatsFromRuns(store, runs = [], nowMs = Date.now()) {
  let addedCount = 0;
  if (Array.isArray(runs)) {
    const ordered = [...runs]
      .filter((r) => r && typeof r === 'object')
      .sort((a, b) => {
        const ta = Date.parse(a.completedAt || a.startedAt || '') || 0;
        const tb = Date.parse(b.completedAt || b.startedAt || '') || 0;
        return ta - tb;
      });
    for (const run of ordered) {
      const ev = buildWorkflowTokenEvent(run);
      if (!ev) continue;
      const res = appendTokenUsageEvent(store, ev, nowMs);
      if (res.added) addedCount++;
    }
  }
  store.backfilledRuns = true;
  return addedCount;
}

/**
 * Merge two token-stats documents (used during atomic read-merge-write under `.store.lock`).
 */
export function mergeTokenStatsStores(diskStore, incomingEvents = [], nowMs = Date.now(), { upsert = false } = {}) {
  const base = normalizeTokenStatsStore(diskStore);
  let added = 0;
  let updated = 0;
  for (const ev of incomingEvents) {
    if (upsert) {
      const res = upsertTokenUsageEvent(base, ev, nowMs, { monotonic: true });
      if (res.added) added++;
      if (res.updated) updated++;
    } else {
      const res = appendTokenUsageEvent(base, ev, nowMs);
      if (res.added) added++;
    }
  }
  pruneTokenStats(base, nowMs);
  return { store: base, added, ...(upsert ? { updated } : {}) };
}

/**
 * Resolve deletion time bounds `[fromTs, toTs]` from user cleanup options.
 */
export function resolveClearRangeBounds(params = {}, nowMs = Date.now()) {
  const safeNow = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  const mode = String(params?.mode || 'all').trim().toLowerCase();

  if (mode === 'all') {
    return { ok: true, mode: 'all', fromTs: 0, toTs: Number.MAX_SAFE_INTEGER };
  }

  if (mode === 'last') {
    const preset = String(params?.preset || '1h').trim();
    const dur = CLEAR_PRESET_DURATIONS_MS[preset];
    if (!dur) {
      return { ok: false, error: `Invalid cleanup preset: ${preset}` };
    }
    return { ok: true, mode: 'last', preset, fromTs: Math.max(0, safeNow - dur), toTs: safeNow };
  }

  if (mode === 'older_than') {
    const preset = String(params?.preset || '30d').trim();
    const normalizedPreset = preset === '30d' ? '1M' : preset;
    const dur = CLEAR_PRESET_DURATIONS_MS[normalizedPreset];
    if (!dur) {
      return { ok: false, error: `Invalid cleanup preset: ${preset}` };
    }
    return { ok: true, mode: 'older_than', preset: normalizedPreset, fromTs: 0, toTs: Math.max(0, safeNow - dur) };
  }

  if (mode === 'custom') {
    const fromTs = Number(params?.fromTs);
    const toTs = Number(params?.toTs);
    if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || fromTs < 0 || toTs < 0) {
      return { ok: false, error: 'Custom cleanup range requires valid start and end timestamps.' };
    }
    if (fromTs > toTs) {
      return { ok: false, error: 'Start time must be earlier than or equal to end time.' };
    }
    return { ok: true, mode: 'custom', fromTs: Math.floor(fromTs), toTs: Math.floor(toTs) };
  }

  return { ok: false, error: `Unsupported cleanup mode: ${mode}` };
}

/**
 * Preview or execute exact range-based deletion while preserving 4-tier bucket invariants.
 *  - Buckets fully contained in `[fromTs, toTs]` are removed completely (including pre-eviction rollups).
 *  - Buckets partially straddling `[fromTs, toTs]` have the exact deleted events subtracted.
 *  - Complexity: O(log N + D + B_tier).
 */
export function clearTokenStatsRange(store, params = {}, nowMs = Date.now(), { dryRun = false } = {}) {
  const bounds = resolveClearRangeBounds(params, nowMs);
  if (!bounds.ok) return bounds;

  if (bounds.mode === 'all') {
    const deletedEvents = store.events.length;
    const deletedBuckets = BUCKET_TIER_IDS.reduce((s, id) => s + (store.buckets[id]?.length || 0), 0);
    if (!dryRun) {
      store.events = [];
      for (const id of BUCKET_TIER_IDS) store.buckets[id] = [];
      store.backfilledRuns = true;
      store.updatedAt = new Date(nowMs).toISOString();
    }
    return {
      ok: true,
      mode: 'all',
      fromTs: bounds.fromTs,
      toTs: bounds.toTs,
      deletedEvents,
      deletedBuckets,
      remainingEvents: dryRun ? deletedEvents : 0,
    };
  }

  const { fromTs, toTs } = bounds;
  const startIdx = lowerBound(store.events, fromTs, (e) => e.ts);
  const endIdx = upperBound(store.events, toTs, (e) => e.ts);
  const removedEvents = store.events.slice(startIdx, endIdx);

  let deletedBuckets = 0;
  for (const tierId of BUCKET_TIER_IDS) {
    const { stepMs } = BUCKET_TIERS[tierId];
    const list = store.buckets[tierId] || [];
    for (const b of list) {
      const bStart = b[0];
      const bEnd = bStart + stepMs - 1;
      if (bStart >= fromTs && bEnd <= toTs) deletedBuckets++;
    }
  }

  if (dryRun) {
    return {
      ok: true,
      mode: bounds.mode,
      ...(bounds.preset ? { preset: bounds.preset } : {}),
      fromTs,
      toTs,
      deletedEvents: removedEvents.length,
      deletedBuckets,
      remainingEvents: store.events.length - removedEvents.length,
    };
  }

  // 1. Remove matching events in one slice splice.
  if (endIdx > startIdx) {
    store.events.splice(startIdx, endIdx - startIdx);
  }

  // 2. Reconcile all 4 bucket tiers accurately.
  for (const tierId of BUCKET_TIER_IDS) {
    const { stepMs } = BUCKET_TIERS[tierId];
    const list = store.buckets[tierId];
    // Remove buckets completely contained within [fromTs, toTs]
    const kept = [];
    for (const b of list) {
      const bStart = b[0];
      const bEnd = bStart + stepMs - 1;
      if (bStart >= fromTs && bEnd <= toTs) continue;
      kept.push(b);
    }
    store.buckets[tierId] = kept;

    // Subtract removed events from any remaining boundary-straddling buckets
    for (const ev of removedEvents) {
      const bStart = Math.floor(ev.ts / stepMs) * stepMs;
      const bEnd = bStart + stepMs - 1;
      if (bStart >= fromTs && bEnd <= toTs) continue;
      addEventToTierBuckets(store.buckets[tierId], stepMs, ev, -1);
    }
  }

  store.backfilledRuns = true;
  store.updatedAt = new Date(nowMs).toISOString();
  return {
    ok: true,
    mode: bounds.mode,
    ...(bounds.preset ? { preset: bounds.preset } : {}),
    fromTs,
    toTs,
    deletedEvents: removedEvents.length,
    deletedBuckets,
    remainingEvents: store.events.length,
  };
}

/**
 * Paul Heckbert's "Nice Numbers for Graph Labels" algorithm (Graphics Gems, 1990).
 * Produces visually clean, evenly spaced Y-axis ticks for SVG charts.
 */
export function computeNiceAxis(maxValue, targetTickCount = 4) {
  const safeMax = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 0;
  const ticksWanted = Math.max(2, Math.min(8, Math.round(targetTickCount) || 4));
  if (safeMax === 0) {
    return { max: 4, step: 1, ticks: [0, 1, 2, 3, 4] };
  }

  const niceNum = (range, round) => {
    const exp = Math.floor(Math.log10(range));
    const frac = range / 10 ** exp;
    let niceFrac;
    if (round) {
      if (frac < 1.5) niceFrac = 1;
      else if (frac < 3) niceFrac = 2;
      else if (frac < 7) niceFrac = 5;
      else niceFrac = 10;
    } else {
      if (frac <= 1) niceFrac = 1;
      else if (frac <= 2) niceFrac = 2;
      else if (frac <= 5) niceFrac = 5;
      else niceFrac = 10;
    }
    return niceFrac * 10 ** exp;
  };

  const niceRange = niceNum(safeMax, false);
  const step = niceNum(niceRange / (ticksWanted - 1), true);
  const graphMax = Math.ceil(safeMax / step) * step;
  const ticks = [];
  const count = Math.min(12, Math.round(graphMax / step));
  for (let i = 0; i <= count; i++) {
    ticks.push(Math.round(i * step));
  }
  return { max: ticks[ticks.length - 1] || graphMax, step, ticks };
}

function readBucketBySource(b, source) {
  if (source === 'workflow') {
    return { in: b[1], out: b[2], cr: b[3], rt: b[4], cnt: b[5] };
  }
  if (source === 'chat') {
    return { in: b[6], out: b[7], cr: b[8], rt: b[9], cnt: b[10] };
  }
  return {
    in: b[1] + b[6],
    out: b[2] + b[7],
    cr: b[3] + b[8],
    rt: b[4] + b[9],
    cnt: b[5] + b[10],
  };
}

/**
 * Build typed-array Prefix Sums over a dense time-aligned grid covering
 * `[gridStartEpoch, gridStartEpoch + totalSlots * stepMs)`.
 * Enables O(1) window totals, O(1) previous-window deltas, and O(B) chart bin projection.
 */
function buildTierPrefixSums(tierBuckets, stepMs, gridStartEpoch, totalSlots, source) {
  const pIn = new Float64Array(totalSlots + 1);
  const pOut = new Float64Array(totalSlots + 1);
  const pCr = new Float64Array(totalSlots + 1);
  const pRt = new Float64Array(totalSlots + 1);
  const pCnt = new Float64Array(totalSlots + 1);

  if (Array.isArray(tierBuckets) && tierBuckets.length > 0) {
    const startIdx = lowerBound(tierBuckets, gridStartEpoch, (b) => b[0]);
    const gridEndEpoch = gridStartEpoch + totalSlots * stepMs;
    for (let i = startIdx; i < tierBuckets.length; i++) {
      const b = tierBuckets[i];
      if (b[0] >= gridEndEpoch) break;
      const slot = Math.floor((b[0] - gridStartEpoch) / stepMs);
      if (slot < 0 || slot >= totalSlots) continue;
      const v = readBucketBySource(b, source);
      pIn[slot + 1] += v.in;
      pOut[slot + 1] += v.out;
      pCr[slot + 1] += v.cr;
      pRt[slot + 1] += v.rt;
      pCnt[slot + 1] += v.cnt;
    }
  }

  for (let i = 1; i <= totalSlots; i++) {
    pIn[i] += pIn[i - 1];
    pOut[i] += pOut[i - 1];
    pCr[i] += pCr[i - 1];
    pRt[i] += pRt[i - 1];
    pCnt[i] += pCnt[i - 1];
  }

  return {
    sum(l, r) {
      const a = Math.max(0, Math.min(totalSlots, l));
      const b = Math.max(a, Math.min(totalSlots, r));
      return {
        inputTokens: pIn[b] - pIn[a],
        outputTokens: pOut[b] - pOut[a],
        cacheReadTokens: pCr[b] - pCr[a],
        reasoningTokens: pRt[b] - pRt[a],
        count: pCnt[b] - pCnt[a],
      };
    },
  };
}

/**
 * Build typed-array Prefix Sums directly from sorted compact events for fine-grained
 * stage filters (`plan` / `implement`) in O(log N + K + S) time.
 */
function buildEventStagePrefixSums(events, stepMs, gridStartEpoch, gridSlots, stageFilter) {
  const n = Math.max(0, gridSlots);
  const pIn = new Float64Array(n + 1);
  const pOut = new Float64Array(n + 1);
  const pCr = new Float64Array(n + 1);
  const pRt = new Float64Array(n + 1);
  const pCnt = new Float64Array(n + 1);

  if (n > 0 && Array.isArray(events) && events.length > 0) {
    const gridEndExclusive = gridStartEpoch + n * stepMs;
    const startIdx = lowerBound(events, gridStartEpoch, (e) => e.ts);
    const endIdx = upperBound(events, gridEndExclusive - 1, (e) => e.ts);
    for (let i = startIdx; i < endIdx; i++) {
      const ev = events[i];
      if (!ev || ev.src === 'chat') continue;
      const evStage = ev.stage === 'plan' ? 'plan' : 'implement';
      if (evStage !== stageFilter) continue;
      const slot = Math.floor((ev.ts - gridStartEpoch) / stepMs);
      if (slot < 0 || slot >= n) continue;
      pIn[slot + 1] += ev.in;
      pOut[slot + 1] += ev.out;
      pCr[slot + 1] += ev.cr;
      pRt[slot + 1] += ev.rt;
      pCnt[slot + 1] += 1;
    }
    for (let i = 1; i <= n; i++) {
      pIn[i] += pIn[i - 1];
      pOut[i] += pOut[i - 1];
      pCr[i] += pCr[i - 1];
      pRt[i] += pRt[i - 1];
      pCnt[i] += pCnt[i - 1];
    }
  }

  return {
    sum(lo, hi) {
      const a = Math.max(0, Math.min(n, lo));
      const b = Math.max(a, Math.min(n, hi));
      return {
        inputTokens: Math.round(pIn[b] - pIn[a]),
        outputTokens: Math.round(pOut[b] - pOut[a]),
        cacheReadTokens: Math.round(pCr[b] - pCr[a]),
        reasoningTokens: Math.round(pRt[b] - pRt[a]),
        count: Math.round(pCnt[b] - pCnt[a]),
      };
    },
  };
}

function resolveEventStageKey(ev) {
  if (!ev || ev.src === 'chat') return 'chat';
  return ev.stage === 'plan' ? 'plan' : 'implement';
}

function createEmptyStageEntry() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
    count: 0,
  };
}

/**
 * High-performance stats query across any of the 8 time windows (`5m`..`1Y`),
 * source filter (`all` | `workflow` | `chat`), stage filter (`all` | `plan` | `implement` | `chat`),
 * session search, sorting, and drill-down.
 */
export function queryTokenStats(
  rawStore,
  {
    range = '1d',
    source = 'all',
    stage = 'all',
    query = '',
    sessionId = '',
    sortBy = 'tokens', // 'tokens' | 'recent'
    limit = DEFAULT_SESSION_PAGE_LIMIT,
    nowMs = Date.now(),
  } = {},
) {
  const store = normalizeTokenStatsStore(rawStore);
  const safeNow = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  const safeRange = normalizeStatsRange(range);
  const safeSource = normalizeStatsSource(source);
  const rawStage = normalizeStatsStage(stage);
  // Defense-in-depth: workflow-locked callers (e.g. AGY) can never select 'chat' stage,
  // and chat-locked callers cannot select 'plan' or 'implement'.
  let effectiveStage = rawStage;
  if (safeSource === 'workflow' && effectiveStage === 'chat') {
    effectiveStage = 'all';
  } else if (safeSource === 'chat' && (effectiveStage === 'plan' || effectiveStage === 'implement')) {
    effectiveStage = 'chat';
  }

  const rangeCfg = STATS_TIME_RANGES[safeRange];
  const tierCfg = BUCKET_TIERS[rangeCfg.tier];
  const stepMs = tierCfg.stepMs;

  // Align window to inclusive current bucket so live activity always appears in the rightmost bar.
  const currentBucketEpoch = Math.floor(safeNow / stepMs) * stepMs;
  const curStartSlotEpoch = currentBucketEpoch - (rangeCfg.slots - 1) * stepMs;
  const windowEndExclusive = currentBucketEpoch + stepMs;

  // Determine how many prior slots are available in this tier for trend comparison.
  const canComparePrev = tierCfg.maxSlots >= rangeCfg.slots * 2;
  const gridSlots = canComparePrev ? rangeCfg.slots * 2 : rangeCfg.slots;
  const gridStartEpoch = canComparePrev
    ? curStartSlotEpoch - rangeCfg.slots * stepMs
    : curStartSlotEpoch;
  const curOffset = canComparePrev ? rangeCfg.slots : 0;

  // 1. O(S) prefix-sum build (buckets for all/workflow/chat; exact event prefix sums for plan/implement).
  const prefix =
    effectiveStage === 'plan' || effectiveStage === 'implement'
      ? buildEventStagePrefixSums(store.events, stepMs, gridStartEpoch, gridSlots, effectiveStage)
      : buildTierPrefixSums(
          store.buckets[rangeCfg.tier],
          stepMs,
          gridStartEpoch,
          gridSlots,
          effectiveStage === 'chat' ? 'chat' : safeSource,
        );

  const curSum = prefix.sum(curOffset, curOffset + rangeCfg.slots);
  const prevSum = canComparePrev ? prefix.sum(0, rangeCfg.slots) : null;

  const curTotal = curSum.inputTokens + curSum.outputTokens;
  const prevTotal = prevSum ? prevSum.inputTokens + prevSum.outputTokens : null;
  let deltaPercent = null;
  if (prevTotal !== null && prevTotal > 0) {
    deltaPercent = Math.round(((curTotal - prevTotal) / prevTotal) * 1000) / 10;
  } else if (prevTotal === 0 && curTotal > 0) {
    deltaPercent = null; // No prior baseline to divide by
  }

  // Project exact contiguous bins summing identically to curSum!
  const series = [];
  let maxBarTotal = 0;
  for (let j = 0; j < rangeCfg.bins; j++) {
    const slotStart = curOffset + Math.round((j * rangeCfg.slots) / rangeCfg.bins);
    const slotEnd = curOffset + Math.round(((j + 1) * rangeCfg.slots) / rangeCfg.bins);
    const binSum = prefix.sum(slotStart, slotEnd);
    const total = binSum.inputTokens + binSum.outputTokens;
    if (total > maxBarTotal) maxBarTotal = total;
    series.push({
      startTs: gridStartEpoch + slotStart * stepMs,
      endTs: gridStartEpoch + slotEnd * stepMs,
      inputTokens: binSum.inputTokens,
      outputTokens: binSum.outputTokens,
      totalTokens: total,
      cacheReadTokens: binSum.cacheReadTokens,
      reasoningTokens: binSum.reasoningTokens,
      count: binSum.count,
    });
  }
  const yAxis = computeNiceAxis(maxBarTotal, 4);

  // 2. O(log N + K) binary search over sorted compact events for stage breakdown,
  //    per-stage provider/model attribution, session grouping, and task details.
  const evStartIdx = lowerBound(store.events, curStartSlotEpoch, (e) => e.ts);
  const evEndIdx = upperBound(store.events, windowEndExclusive - 1, (e) => e.ts);

  const stageBreakdown = {
    plan: createEmptyStageEntry(),
    implement: createEmptyStageEntry(),
    chat: createEmptyStageEntry(),
  };

  const sessionMap = new Map();
  const providerMap = new Map();
  let windowEventsCount = 0;
  let missingUsageCount = 0;
  let eventWorkflowCount = 0;
  let eventChatCount = 0;

  const addProviderAttribution = (pid, model, stageKey, inTok, outTok, crTok, rtTok) => {
    const cleanPid = pid || 'unknown';
    const cleanModel = model || '';
    const key = `${cleanPid}\u0000${cleanModel}`;
    let entry = providerMap.get(key);
    if (!entry) {
      entry = {
        providerId: cleanPid,
        model: cleanModel,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        reasoningTokens: 0,
        count: 0,
        byStage: {
          plan: { inputTokens: 0, outputTokens: 0, totalTokens: 0, count: 0 },
          implement: { inputTokens: 0, outputTokens: 0, totalTokens: 0, count: 0 },
          chat: { inputTokens: 0, outputTokens: 0, totalTokens: 0, count: 0 },
        },
      };
      providerMap.set(key, entry);
    }
    entry.inputTokens += inTok;
    entry.outputTokens += outTok;
    entry.totalTokens += inTok + outTok;
    entry.cacheReadTokens += crTok;
    entry.reasoningTokens += rtTok;
    entry.count += 1;
    const stEntry = entry.byStage[stageKey];
    if (stEntry) {
      stEntry.inputTokens += inTok;
      stEntry.outputTokens += outTok;
      stEntry.totalTokens += inTok + outTok;
      stEntry.count += 1;
    }
  };

  for (let i = evStartIdx; i < evEndIdx; i++) {
    const ev = store.events[i];
    if (safeSource !== 'all' && ev.src !== safeSource) continue;
    const evStageKey = resolveEventStageKey(ev);

    const sb = stageBreakdown[evStageKey];
    if (sb) {
      sb.inputTokens += ev.in;
      sb.outputTokens += ev.out;
      sb.totalTokens += ev.in + ev.out;
      sb.cacheReadTokens += ev.cr;
      sb.reasoningTokens += ev.rt;
      sb.count += 1;
    }
    if (ev.src === 'chat') eventChatCount++;
    else eventWorkflowCount++;

    if (effectiveStage !== 'all' && evStageKey !== effectiveStage) continue;

    windowEventsCount++;
    if (ev.hu === false || (ev.in === 0 && ev.out === 0 && ev.cr === 0)) {
      missingUsageCount++;
    }

    if (Array.isArray(ev.splits) && ev.splits.length > 1) {
      for (const sp of ev.splits) {
        addProviderAttribution(sp.pid, sp.model, evStageKey, sp.in, sp.out, sp.cr || 0, sp.rt || 0);
      }
    } else {
      addProviderAttribution(ev.pid, ev.model, evStageKey, ev.in, ev.out, ev.cr, ev.rt);
    }

    const sessionKey = ev.cid ? `cid:${ev.cid}` : ev.src === 'chat' ? 'unassigned:chat' : `unassigned:${ev.id}`;
    let sGroup = sessionMap.get(sessionKey);
    if (!sGroup) {
      sGroup = {
        sessionKey,
        conversationId: ev.cid || '',
        isUnassigned: !ev.cid,
        sourceHint: ev.src,
        title: ev.title || '',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        reasoningTokens: 0,
        taskCount: 0,
        workflowCount: 0,
        chatCount: 0,
        firstTs: ev.ts,
        latestTs: ev.ts,
        tasks: [],
      };
      sessionMap.set(sessionKey, sGroup);
    }
    if (!sGroup.title && ev.title) sGroup.title = ev.title;
    sGroup.inputTokens += ev.in;
    sGroup.outputTokens += ev.out;
    sGroup.totalTokens += ev.in + ev.out;
    sGroup.cacheReadTokens += ev.cr;
    sGroup.reasoningTokens += ev.rt;
    sGroup.taskCount += 1;
    if (ev.src === 'chat') sGroup.chatCount += 1;
    else sGroup.workflowCount += 1;
    if (ev.ts < sGroup.firstTs) sGroup.firstTs = ev.ts;
    if (ev.ts > sGroup.latestTs) sGroup.latestTs = ev.ts;
    sGroup.tasks.push(ev);
  }

  // Filter sessions by optional search query (matches conversationId, task title, provider, model)
  const normQuery = String(query || '').trim().toLowerCase();
  const allSessions = [...sessionMap.values()];
  const filteredSessions = normQuery
    ? allSessions.filter((s) => {
        if (s.conversationId.toLowerCase().includes(normQuery)) return true;
        if (s.title.toLowerCase().includes(normQuery)) return true;
        return s.tasks.some(
          (t) =>
            (t.title && t.title.toLowerCase().includes(normQuery)) ||
            (t.pid && t.pid.toLowerCase().includes(normQuery)) ||
            (t.model && t.model.toLowerCase().includes(normQuery)) ||
            (Array.isArray(t.splits) &&
              t.splits.some(
                (sp) =>
                  (sp.pid && sp.pid.toLowerCase().includes(normQuery)) ||
                  (sp.model && sp.model.toLowerCase().includes(normQuery)),
              )),
        );
      })
    : allSessions;

  const safeSort = sortBy === 'recent' ? 'recent' : 'tokens';
  filteredSessions.sort((a, b) => {
    if (safeSort === 'recent') {
      if (b.latestTs !== a.latestTs) return b.latestTs - a.latestTs;
      return b.totalTokens - a.totalTokens;
    }
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return b.latestTs - a.latestTs;
  });

  const safeLimit = Math.max(1, Math.min(MAX_SESSION_PAGE_LIMIT, Math.round(Number(limit) || DEFAULT_SESSION_PAGE_LIMIT)));
  const sessionList = filteredSessions.slice(0, safeLimit).map(({ tasks: _t, ...summary }) => summary);

  // Resolve selected session detail (exact match or default to first visible session)
  let selectedGroup = null;
  const requestedKey = String(sessionId || '').trim();
  if (requestedKey) {
    selectedGroup =
      sessionMap.get(requestedKey) ||
      sessionMap.get(`cid:${requestedKey}`) ||
      filteredSessions.find((s) => s.conversationId === requestedKey || s.sessionKey === requestedKey) ||
      null;
  }
  if (!selectedGroup && filteredSessions.length > 0) {
    selectedGroup = filteredSessions[0];
  }

  const selectedSession = selectedGroup
    ? {
        sessionKey: selectedGroup.sessionKey,
        conversationId: selectedGroup.conversationId,
        isUnassigned: selectedGroup.isUnassigned,
        sourceHint: selectedGroup.sourceHint,
        title: selectedGroup.title,
        inputTokens: selectedGroup.inputTokens,
        outputTokens: selectedGroup.outputTokens,
        totalTokens: selectedGroup.totalTokens,
        cacheReadTokens: selectedGroup.cacheReadTokens,
        reasoningTokens: selectedGroup.reasoningTokens,
        taskCount: selectedGroup.taskCount,
        workflowCount: selectedGroup.workflowCount,
        chatCount: selectedGroup.chatCount,
        firstTs: selectedGroup.firstTs,
        latestTs: selectedGroup.latestTs,
        tasks: [...selectedGroup.tasks]
          .sort((a, b) => b.ts - a.ts)
          .map((t) => ({
            id: t.id,
            ts: t.ts,
            title: t.title,
            src: t.src,
            stage: t.stage,
            mode: t.mode,
            providerId: t.pid,
            model: t.model,
            status: t.st,
            durationMs: t.dur,
            inputTokens: t.in,
            outputTokens: t.out,
            totalTokens: t.in + t.out,
            cacheReadTokens: t.cr,
            reasoningTokens: t.rt,
            attempts: t.att,
            hasUsage: t.hu !== false,
            splits:
              Array.isArray(t.splits) && t.splits.length > 1
                ? t.splits.map((sp) => ({
                    providerId: sp.pid || 'unknown',
                    model: sp.model || '',
                    inputTokens: sp.in || 0,
                    outputTokens: sp.out || 0,
                    totalTokens: (sp.in || 0) + (sp.out || 0),
                    cacheReadTokens: sp.cr || 0,
                    reasoningTokens: sp.rt || 0,
                  }))
                : null,
          })),
      }
    : null;

  const providerBreakdown = [...providerMap.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens || b.count - a.count)
    .slice(0, MAX_PROVIDER_BREAKDOWN);

  const storageOldestTs = store.events.length > 0 ? store.events[0].ts : null;
  const storageNewestTs = store.events.length > 0 ? store.events[store.events.length - 1].ts : null;

  return {
    ok: true,
    range: safeRange,
    source: safeSource,
    stage: effectiveStage,
    sortBy: safeSort,
    generatedAt: safeNow,
    windowStartTs: curStartSlotEpoch,
    windowEndTs: windowEndExclusive,
    summary: {
      inputTokens: curSum.inputTokens,
      outputTokens: curSum.outputTokens,
      totalTokens: curTotal,
      cacheReadTokens: curSum.cacheReadTokens,
      reasoningTokens: curSum.reasoningTokens,
      inputShare: curTotal > 0 ? Math.round((curSum.inputTokens / curTotal) * 1000) / 10 : 0,
      outputShare: curTotal > 0 ? Math.round((curSum.outputTokens / curTotal) * 1000) / 10 : 0,
      eventCount: curSum.count,
      sessionCount: allSessions.length,
      filteredSessionCount: filteredSessions.length,
      workflowCount: eventWorkflowCount,
      chatCount: eventChatCount,
      missingUsageCount,
      prevTotalTokens: prevTotal,
      deltaPercent,
    },
    stageBreakdown,
    chart: {
      bins: series,
      yAxis,
      maxTotal: maxBarTotal,
      stepMs,
      windowMs: rangeCfg.windowMs,
    },
    providers: providerBreakdown,
    sessions: sessionList,
    totalSessionsInRange: filteredSessions.length,
    selectedSession,
    storage: {
      retainedEvents: store.events.length,
      maxEvents: MAX_STATS_EVENTS,
      oldestEventTs: storageOldestTs,
      newestEventTs: storageNewestTs,
      windowEventCount: windowEventsCount,
      updatedAt: store.updatedAt,
    },
  };
}
