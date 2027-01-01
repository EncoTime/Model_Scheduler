/**
 * Pure formatting, escaping, telemetry, and DOM-comparison helpers extracted from controller.js.
 * Declared with plain `function` declarations so static source-extraction tests continue to work.
 * Zero circular imports with controller.js.
 */

function esc(str) {
  return String(str ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function clampPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function resolveCopyBaseUrlTarget(input) {
  return (input?.value || '').trim() || (input?.dataset?.defaultUrl || '').trim();
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '0s';
  if (n < 999.5) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(1)}s`;
}

function formatBytes(bytes) {
  const raw = Number(bytes);
  const n = Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatLocalTimestampWithLocale(ts, fallbackTs = '', locale = '') {
  const candidates = [ts, fallbackTs];
  for (const val of candidates) {
    if (!val) continue;
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString(locale || undefined);
    }
  }
  return '';
}

function formatQuotaGroupName(name) {
  return String(name ?? '').trim().replace(/\bmodels\b/giu, 'Models');
}

function formatMoney(amount, currency = 'USD') {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '';
  if (currency === '%') return `${Math.round(amount)}%`;
  const abs = Math.abs(amount).toFixed(2);
  const sign = amount < 0 && Number(abs) !== 0 ? '-' : '';
  if (currency === 'CNY') return `${sign}¥${abs}`;
  if (currency === 'EUR') return `${sign}€${abs}`;
  if (!currency || currency === 'USD') return `${sign}$${abs}`;
  return `${sign}${abs} ${currency}`;
}

function formatColabDurationUi(uptimeSec) {
  const totalSec = Math.max(0, Math.floor(Number(uptimeSec) || 0));
  if (totalSec < 60) return '<1m';
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function computeLiveColabSessionTelemetryCore(
  session,
  colabQuota,
  activeCount,
  nowMs = Date.now(),
  { tr = (k) => k, formatLocalTimestamp = (ts) => String(ts || '') } = {},
) {
  const startedAtMsRaw = Number(session?.startedAtMs);
  const hasStart = Number.isFinite(startedAtMsRaw) && startedAtMsRaw > 0;
  const startedAtMs = hasStart ? Math.min(startedAtMsRaw, nowMs) : null;
  const startedAtSource = session?.startedAtSource === 'cli_log' ? 'cli_log' : 'observed';
  const uptimeSec =
    startedAtMs !== null
      ? Math.max(0, Math.floor((nowMs - startedAtMs) / 1000))
      : Math.max(0, Math.floor(Number(session?.uptimeSec) || 0));
  const uptimeText = startedAtMs !== null || session?.uptimeSec !== undefined ? formatColabDurationUi(uptimeSec) : '--';
  const startedTimeStr = startedAtMs !== null ? formatLocalTimestamp(new Date(startedAtMs).toISOString()) : '';
  const uptimeTip = startedTimeStr
    ? tr(startedAtSource === 'cli_log' ? 'colabSessionStartedAtTip' : 'colabSessionObservedTip', { time: startedTimeStr })
    : '';

  const liveRate =
    colabQuota?.ok && typeof colabQuota.rateHourly === 'number' && Number.isFinite(colabQuota.rateHourly)
      ? Math.max(0, colabQuota.rateHourly)
      : null;

  let usedText = '--';
  let usedCls = 'is-muted';
  let usedTip = '';
  let consumedCuMode = session?.consumedCuMode || 'unavailable';

  if (liveRate === 0) {
    consumedCuMode = 'exact_zero';
    usedText = '0.00 CU';
    usedCls = 'is-zero';
    usedTip = tr('colabSessionConsumedEstTip', { rate: '0.00' });
  } else if (activeCount === 1 && liveRate !== null && liveRate > 0) {
    consumedCuMode = startedAtSource === 'cli_log' ? 'estimated' : 'observed';
    const cu = Math.round(((uptimeSec / 3600) * liveRate) * 100) / 100;
    usedText = `≈ ${cu.toFixed(2)} CU`;
    usedCls = 'is-est';
    usedTip = tr('colabSessionConsumedEstTip', { rate: liveRate.toFixed(2) });
  } else if (activeCount > 1 && liveRate !== null && liveRate > 0) {
    consumedCuMode = 'multi_instance_shared';
    usedText = tr('colabSessionSharedBilling');
    usedCls = 'is-muted';
    usedTip = tr('colabSessionConsumedSharedTip', { rate: liveRate.toFixed(2) });
  } else if (session?.consumedCuMode === 'exact_zero') {
    usedText = '0.00 CU';
    usedCls = 'is-zero';
  } else if (
    (session?.consumedCuMode === 'estimated' || session?.consumedCuMode === 'observed') &&
    typeof session?.consumedCu === 'number' &&
    Number.isFinite(session.consumedCu)
  ) {
    usedText = `≈ ${session.consumedCu.toFixed(2)} CU`;
    usedCls = 'is-est';
  } else if (session?.consumedCuMode === 'multi_instance_shared') {
    usedText = tr('colabSessionSharedBilling');
    usedCls = 'is-muted';
  }

  return {
    startedAtMs,
    startedAtSource,
    uptimeSec,
    uptimeText,
    uptimeTip,
    usedText,
    usedCls,
    usedTip,
    consumedCuMode,
  };
}

function patchLogPreText(preEl, nextText) {
  if (!preEl) return false;
  const wasNearBottom = preEl.scrollHeight - preEl.scrollTop - preEl.clientHeight <= 16;
  if (preEl.textContent !== nextText) {
    preEl.textContent = nextText;
  }
  if (wasNearBottom) {
    preEl.scrollTop = preEl.scrollHeight;
  }
  return true;
}

function hasSameObjectKeys(a, b) {
  const keysA = Object.keys(a || {}).sort();
  const keysB = Object.keys(b || {}).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    if (keysA[i] !== keysB[i]) return false;
  }
  return true;
}

function hasCliStructureMatch(prevClis, nextClis) {
  if (!hasSameObjectKeys(prevClis, nextClis)) return false;
  for (const [id, next] of Object.entries(nextClis || {})) {
    const prev = prevClis?.[id];
    if (!prev || !next) return false;
    if (
      prev.installed !== next.installed ||
      prev.version !== next.version ||
      prev.latestVersion !== next.latestVersion ||
      prev.updateAvailable !== next.updateAvailable ||
      prev.displayPath !== next.displayPath ||
      prev.detectError !== next.detectError ||
      prev.canAutoInstall !== next.canAutoInstall ||
      prev.canAutoUninstall !== next.canAutoUninstall ||
      prev.homebrewAvailable !== next.homebrewAvailable ||
      Boolean(prev.installJob?.log) !== Boolean(next.installJob?.log) ||
      prev.installJob?.state !== next.installJob?.state ||
      prev.installJob?.action !== next.installJob?.action ||
      prev.installJob?.errorCode !== next.installJob?.errorCode
    ) {
      return false;
    }
  }
  return true;
}

function formatQueryTime(val) {
  if (!val) return '';
  const d = typeof val === 'number' ? new Date(val) : new Date(val);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return timeStr;
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd} ${timeStr}`;
}

function escapeAttrSelectorValue(val) {
  return String(val ?? '')
    .replace(/\\/gu, '\\\\')
    .replace(/"/gu, '\\"')
    .replace(/\r/gu, '\\d ')
    .replace(/\n/gu, '\\a ')
    .replace(/\f/gu, '\\c ');
}

function normalizeStatePayloadWithBridge(hostBridge, raw) {
  return typeof hostBridge?.normalizeStatePayload === 'function' ? hostBridge.normalizeStatePayload(raw) : raw;
}

export {
  esc,
  clampPct,
  resolveCopyBaseUrlTarget,
  formatDuration,
  formatBytes,
  formatLocalTimestampWithLocale,
  formatQuotaGroupName,
  formatMoney,
  formatColabDurationUi,
  computeLiveColabSessionTelemetryCore,
  patchLogPreText,
  hasSameObjectKeys,
  hasCliStructureMatch,
  formatQueryTime,
  escapeAttrSelectorValue,
  normalizeStatePayloadWithBridge,
};
