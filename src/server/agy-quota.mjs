/**
 * Antigravity official CLI (`agy usage --json`) quota parser, short TTL cache,
 * dynamic quota group matching, and pre-flight reserve threshold gate.
 */

function fractionToPercent(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 0 && value <= 1) return Math.round(value * 100);
    return Math.max(0, Math.min(100, Math.round(value)));
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return fractionToPercent(n);
  }
  return null;
}

function toPercent(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 0 && value < 1) return Math.round(value * 100);
    return Math.max(0, Math.min(100, Math.round(value)));
  }
  if (typeof value === 'string') {
    const m = /(\d+(?:\.\d+)?)\s*%/u.exec(value);
    if (m) return Math.max(0, Math.min(100, Math.round(Number(m[1]))));
    const n = Number(value);
    if (Number.isFinite(n)) return toPercent(n);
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
    return new Date(ms).toISOString();
  }
  const parsed = Date.parse(String(raw));
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  return null;
}

/**
 * Parse `agy usage --json` output across potential schema variations.
 * Returns normalized array of quota entries:
 *   { group, window, remainingPercent, resetAt, rawRemaining }
 */
export function parseAgyUsageJson(rawOutput) {
  const text = String(rawOutput ?? '').trim();
  if (!text) return [];
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // Attempt to extract the last JSON object/array line in case stderr/logs leaked
    const lines = text.split(/\r?\n/u).reverse();
    for (const line of lines) {
      const t = line.trim();
      if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try {
          data = JSON.parse(t);
          break;
        } catch {
          // continue
        }
      }
    }
  }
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
      remainingPercent = toPercent(
        row.remaining_percent ??
          row.remainingPercent ??
          row.remaining_percentage ??
          row.left_percent ??
          row.percent_remaining ??
          row.remaining,
      );
    }
    if (remainingPercent === null && Number.isFinite(Number(row.used_percent ?? row.usedPercent))) {
      remainingPercent = Math.max(0, Math.min(100, 100 - Math.round(Number(row.used_percent ?? row.usedPercent))));
    }
    if (
      remainingPercent === null &&
      Number.isFinite(Number(row.remaining)) &&
      Number.isFinite(Number(row.total ?? row.capacity)) &&
      Number(row.total ?? row.capacity) > 0
    ) {
      remainingPercent = Math.max(
        0,
        Math.min(100, Math.round((Number(row.remaining) / Number(row.total ?? row.capacity)) * 100)),
      );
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

export function matchQuotaGroup(groups = [], modelName = '', overrideGroup = '') {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  if (overrideGroup && overrideGroup.trim()) {
    const target = overrideGroup.trim().toLowerCase();
    const exact = groups.find((g) => g.group.toLowerCase() === target);
    if (exact) return exact;
    const partial = groups.find((g) => g.group.toLowerCase().includes(target));
    if (partial) return partial;
  }

  const m = String(modelName ?? '').toLowerCase();
  if (/claude|opus|sonnet|gpt|openai|astra|codex/u.test(m)) {
    const hit = groups.find((g) => /claude|gpt|partner|third/iu.test(g.group));
    if (hit) return hit;
  }
  if (/gemini|neon|carbon|hydrogen|argon|flash|pro/u.test(m)) {
    // Prefer exact tier match if split (Pro vs Flash)
    if (/hydrogen|flash/u.test(m)) {
      const flash = groups.find((g) => /flash|hydrogen/iu.test(g.group));
      if (flash) return flash;
    }
    if (/neon|carbon|pro/u.test(m)) {
      const pro = groups.find((g) => /pro|neon|carbon/iu.test(g.group));
      if (pro) return pro;
    }
    const anyGemini = groups.find((g) => /gemini/iu.test(g.group));
    if (anyGemini) return anyGemini;
  }
  return groups[0] || null;
}

export function evaluateAgyQuotaGate(snapshot, modelName, reservePercent = 5, overrideGroup = '') {
  if (!snapshot || !snapshot.ok || !Array.isArray(snapshot.groups) || snapshot.groups.length === 0) {
    return {
      allowed: true,
      checked: false,
      reason: snapshot?.error || 'Quota snapshot unavailable; proceeding with runtime fallback.',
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
      reason: 'No matching numeric quota bucket found.',
      group: matched?.group || null,
      remainingPercent: null,
      resetAt: matched?.earliestResetAt || null,
    };
  }
  if (matched.minRemainingPercent <= reservePercent) {
    return {
      allowed: false,
      checked: true,
      reason: `Antigravity quota "${matched.group}" remaining ${matched.minRemainingPercent}% <= reserve threshold ${reservePercent}%`,
      group: matched.group,
      remainingPercent: matched.minRemainingPercent,
      resetAt: matched.earliestResetAt,
    };
  }
  return {
    allowed: true,
    checked: true,
    reason: `Antigravity quota "${matched.group}" remaining ${matched.minRemainingPercent}%`,
    group: matched.group,
    remainingPercent: matched.minRemainingPercent,
    resetAt: matched.earliestResetAt,
  };
}

export class AgyQuotaCache {
  constructor(fetcher, { initialSnapshot = null, onUpdate = null } = {}) {
    this.fetcher = fetcher;
    this.snapshot = initialSnapshot || null;
    this.onUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this.inFlight = null;
  }

  getCached() {
    return this.snapshot;
  }

  async getQuota({ ttlSec = 120, forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this.snapshot && now - this.snapshot.fetchedAtMs < ttlSec * 1000) {
      return this.snapshot;
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const res = await this.fetcher();
        this.snapshot = {
          ok: Boolean(res.ok),
          groups: res.groups || [],
          fetchedAt: new Date().toISOString(),
          fetchedAtMs: Date.now(),
          error: res.error || '',
        };
        if (this.onUpdate) this.onUpdate(this.snapshot);
        return this.snapshot;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }
}
