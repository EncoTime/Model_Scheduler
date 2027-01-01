/**
 * Token Usage Statistics Tab ("统计") for Model Scheduler Console.
 *
 * - Pure inline SVG stacked bar chart + semantic CSS variables (zero external deps, strict CSP).
 * - 8 time windows: 5m, 15m, 1h, 6h, 12h, 1d, 1M, 1Y.
 * - Session-level (`conversationId`) and per-task drill-down reusing the master-detail layout.
 * - User-initiated range-based data cleanup with live dry-run preview.
 * - Platform-isolated extensions:
 *     - AGY: renders compliance notice explaining native host chat exclusion.
 *     - Non-AGY: enables source scope filter (All / Workflow / Chat).
 */

const RANGE_OPTIONS = Object.freeze([
  { id: '5m', labelKey: 'statsRange5m' },
  { id: '15m', labelKey: 'statsRange15m' },
  { id: '1h', labelKey: 'statsRange1h' },
  { id: '6h', labelKey: 'statsRange6h' },
  { id: '12h', labelKey: 'statsRange12h' },
  { id: '1d', labelKey: 'statsRange1d' },
  { id: '1M', labelKey: 'statsRange1M' },
  { id: '1Y', labelKey: 'statsRange1Y' },
]);

const CLEAR_LAST_PRESETS = Object.freeze([
  { id: '5m', labelKey: 'statsRange5m' },
  { id: '15m', labelKey: 'statsRange15m' },
  { id: '1h', labelKey: 'statsRange1h' },
  { id: '6h', labelKey: 'statsRange6h' },
  { id: '12h', labelKey: 'statsRange12h' },
  { id: '1d', labelKey: 'statsRange1d' },
  { id: '7d', labelKey: 'statsPreset7d' },
  { id: '1M', labelKey: 'statsRange1M' },
]);

const CLEAR_OLDER_PRESETS = Object.freeze([
  { id: '1d', labelKey: 'statsRange1d' },
  { id: '7d', labelKey: 'statsPreset7d' },
  { id: '1M', labelKey: 'statsRange1M' },
  { id: '90d', labelKey: 'statsPreset90d' },
]);

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toDatetimeLocalValue(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatCompactTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/u, '')}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/u, '')}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/u, '')}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2).replace(/\.?0+$/u, '')}K`;
  return String(Math.round(n));
}

export function formatExactTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0';
  try {
    return Math.round(n).toLocaleString();
  } catch {
    return String(Math.round(n));
  }
}

function formatAxisLabel(ts, range) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  if (range === '1Y') {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  }
  if (range === '1M') {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatBucketRangeLabel(startTs, endTs, range) {
  const s = new Date(startTs);
  const e = new Date(Math.max(startTs, endTs - 1));
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return '';
  if (range === '1Y' || range === '1M') {
    const sStr = `${s.getFullYear()}-${pad2(s.getMonth() + 1)}-${pad2(s.getDate())}`;
    const eStr = `${e.getFullYear()}-${pad2(e.getMonth() + 1)}-${pad2(e.getDate())}`;
    return sStr === eStr ? sStr : `${sStr} ~ ${eStr}`;
  }
  const dayPrefix = `${pad2(s.getMonth() + 1)}-${pad2(s.getDate())}`;
  return `${dayPrefix} ${pad2(s.getHours())}:${pad2(s.getMinutes())} ~ ${pad2(e.getHours())}:${pad2(e.getMinutes())}`;
}

function formatShortTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatFullDateTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function createStatsTab(ctx) {
  const {
    byId,
    domId,
    idAttrs,
    qs,
    qsa,
    callTool,
    copyConversationId,
    esc,
    extensions,
    formatDuration,
    panelRoot,
    providerDisplayName,
    render,
    invalidateRenderCache,
    setTab,
    showToast,
    tr,
    uiState,
  } = ctx;

  let searchTimer = null;

  function ensureStatsState() {
    if (!uiState.statsRange) uiState.statsRange = '1d';
    if (!uiState.statsStage) uiState.statsStage = 'all';
    if (!uiState.statsSource) uiState.statsSource = 'all';
    if (!uiState.statsSortBy) uiState.statsSortBy = 'tokens';
    if (typeof uiState.statsSearch !== 'string') uiState.statsSearch = '';
    if (typeof uiState.statsSelectedSessionKey !== 'string') uiState.statsSelectedSessionKey = '';
    if (typeof uiState.statsLoading !== 'boolean') uiState.statsLoading = false;
    if (typeof uiState.statsReqSeq !== 'number') uiState.statsReqSeq = 0;
    if (typeof uiState.statsClearOpen !== 'boolean') uiState.statsClearOpen = false;
    if (!uiState.statsClearMode) uiState.statsClearMode = 'last';
    if (!uiState.statsClearPreset) uiState.statsClearPreset = '1h';
    if (typeof uiState.statsClearBusy !== 'boolean') uiState.statsClearBusy = false;
    if (typeof uiState.statsClearFrom !== 'string' || !uiState.statsClearFrom) {
      uiState.statsClearFrom = toDatetimeLocalValue(Date.now() - 24 * 60 * 60 * 1000);
    }
    if (typeof uiState.statsClearTo !== 'string' || !uiState.statsClearTo) {
      uiState.statsClearTo = toDatetimeLocalValue(Date.now());
    }
  }

  function supportsSourceFilter() {
    return Boolean(extensions?.stats?.supportsSourceFilter);
  }

  function getScopeDescriptor(stats) {
    if (typeof extensions?.stats?.getAvailableScopes === 'function') {
      const desc = extensions.stats.getAvailableScopes(uiState.data?.config, stats);
      if (desc && Array.isArray(desc.scopes)) return desc;
    }
    return {
      scopes: supportsSourceFilter() ? ['all', 'plan', 'implement', 'chat'] : ['all', 'plan', 'implement'],
      bothDisabled: false,
    };
  }

  function resolveEffectiveStage(stats) {
    ensureStatsState();
    const { scopes } = getScopeDescriptor(stats);
    const allowed = supportsSourceFilter() ? scopes : scopes.filter((s) => s !== 'chat');
    if (allowed.length === 0) return 'all';
    if (allowed.includes(uiState.statsStage)) return uiState.statsStage;
    return allowed[0];
  }

  function stageLabel(stageKey) {
    if (stageKey === 'plan') return tr('stagePlan');
    if (stageKey === 'implement') return tr('stageImplement');
    if (stageKey === 'chat') return tr('statsStageChat');
    return tr('statsSourceAll');
  }

  function buildClearPayload({ dryRun = false } = {}) {
    ensureStatsState();
    const mode = uiState.statsClearMode;
    if (mode === 'all') {
      return { mode: 'all', dryRun };
    }
    if (mode === 'last' || mode === 'older_than') {
      return { mode, preset: uiState.statsClearPreset, dryRun };
    }
    const fromMs = uiState.statsClearFrom ? Date.parse(uiState.statsClearFrom) : NaN;
    const toMs = uiState.statsClearTo ? Date.parse(uiState.statsClearTo) : NaN;
    return {
      mode: 'custom',
      fromTs: Number.isFinite(fromMs) ? fromMs : -1,
      toTs: Number.isFinite(toMs) ? toMs : -1,
      dryRun,
    };
  }

  async function refreshClearPreview() {
    ensureStatsState();
    if (!uiState.statsClearOpen) return;
    const payload = buildClearPayload({ dryRun: true });
    if (
      payload.mode === 'custom' &&
      (!Number.isFinite(payload.fromTs) ||
        !Number.isFinite(payload.toTs) ||
        payload.fromTs < 0 ||
        payload.toTs < 0 ||
        payload.fromTs > payload.toTs)
    ) {
      uiState.statsClearPreview = { ok: false, error: tr('statsClearInvalidRange') };
      if (uiState.tab === 'stats') patchClearPanelDom();
      return;
    }
    const seq = (uiState.statsPreviewSeq = (uiState.statsPreviewSeq || 0) + 1);
    try {
      const res = await callTool('app_clear_token_stats', payload);
      if (seq !== uiState.statsPreviewSeq) return;
      uiState.statsClearPreview = res && typeof res === 'object' ? res : null;
    } catch (err) {
      if (seq !== uiState.statsPreviewSeq) return;
      uiState.statsClearPreview = { ok: false, error: err?.message || tr('actionFailed') };
    }
    if (uiState.tab === 'stats') patchClearPanelDom();
  }

  async function fetchTokenStats({ silent = true, showSuccessToast = false } = {}) {
    ensureStatsState();
    const mySeq = (uiState.statsReqSeq = (uiState.statsReqSeq || 0) + 1);
    const epoch = uiState.stateEpoch;
    uiState.statsLoading = true;
    if (uiState.tab === 'stats') {
      if (!uiState.statsData) render({ preserveView: true });
      else patchStatsToolbarState();
    }
    try {
      const effectiveStage = resolveEffectiveStage(uiState.statsData);
      uiState.statsStage = effectiveStage;
      const params = {
        range: uiState.statsRange,
        stage: effectiveStage,
        query: uiState.statsSearch,
        sessionId: uiState.statsSelectedSessionKey,
        sortBy: uiState.statsSortBy,
      };
      if (supportsSourceFilter()) {
        params.source = 'all';
      }
      const res = await callTool('app_get_token_stats', params);
      if (epoch !== uiState.stateEpoch || mySeq !== uiState.statsReqSeq) return false;
      if (res && typeof res === 'object') {
        uiState.statsData = res;
        uiState.statsError = '';
        if (res.selectedSession?.sessionKey) {
          uiState.statsSelectedSessionKey = res.selectedSession.sessionKey;
        } else if (!Array.isArray(res.sessions) || res.sessions.length === 0) {
          uiState.statsSelectedSessionKey = '';
        }
        if (showSuccessToast) showToast(tr('statsToastRefreshed'));
        return true;
      }
      return false;
    } catch (err) {
      if (epoch !== uiState.stateEpoch || mySeq !== uiState.statsReqSeq) return false;
      uiState.statsError = err?.message || tr('actionFailed');
      if (!silent) showToast(uiState.statsError);
      return false;
    } finally {
      if (mySeq === uiState.statsReqSeq) {
        uiState.statsLoading = false;
        if (uiState.tab === 'stats') {
          patchStatsDom();
        }
      }
    }
  }

  function renderStackedBarChart(stats) {
    const bins = Array.isArray(stats?.chart?.bins) ? stats.chart.bins : [];
    const yAxis = stats?.chart?.yAxis || { max: 4, ticks: [0, 1, 2, 3, 4] };
    const range = stats?.range || uiState.statsRange || '1d';
    const maxY = Math.max(1, Number(yAxis.max) || 1);
    const ticks = Array.isArray(yAxis.ticks) && yAxis.ticks.length >= 2 ? yAxis.ticks : [0, maxY];

    const W = 620;
    const H = 200;
    const padL = 48;
    const padR = 12;
    const padT = 14;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const n = Math.max(1, bins.length);
    const slotW = plotW / n;
    const barW = Math.max(6, Math.min(28, slotW * 0.64));

    const gridLines = ticks
      .map((val) => {
        const ratio = Math.max(0, Math.min(1, val / maxY));
        const y = padT + plotH * (1 - ratio);
        return `<g class="stats-grid-row">
          <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="stats-grid-line" />
          <text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="stats-axis-text">${esc(formatCompactTokens(val))}</text>
        </g>`;
      })
      .join('');

    const labelStep = n <= 6 ? 1 : n <= 15 ? 3 : n <= 24 ? 4 : 5;
    const xLabels = bins
      .map((bin, idx) => {
        const show = idx === 0 || idx === n - 1 || idx % labelStep === 0;
        if (!show) return '';
        if (idx !== n - 1 && n - 1 - idx < Math.max(1, Math.floor(labelStep / 2))) return '';
        const cx = padL + slotW * idx + slotW / 2;
        const anchor = idx === 0 ? 'start' : idx === n - 1 ? 'end' : 'middle';
        const tx = idx === 0 ? padL : idx === n - 1 ? W - padR : cx;
        return `<text x="${tx.toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" class="stats-axis-text">${esc(formatAxisLabel(bin.startTs, range))}</text>`;
      })
      .join('');

    const bars = bins
      .map((bin, idx) => {
        const inTok = Number(bin.inputTokens) || 0;
        const outTok = Number(bin.outputTokens) || 0;
        const totTok = inTok + outTok;
        const totalH = totTok > 0 ? Math.max(2, (totTok / maxY) * plotH) : 0;
        const inH = totTok > 0 ? (inTok / totTok) * totalH : 0;
        const outH = Math.max(0, totalH - inH);
        const x = padL + slotW * idx + (slotW - barW) / 2;
        const hitX = padL + slotW * idx;
        const yIn = padT + plotH - inH;
        const yOut = padT + plotH - inH - outH;
        const periodLabel = formatBucketRangeLabel(bin.startTs, bin.endTs, range);
        const ariaLabel = `${periodLabel}: ${tr('statsInputLabel')} ${formatExactTokens(inTok)}, ${tr('statsOutputLabel')} ${formatExactTokens(outTok)}`;
        return `<g class="stats-bar-group" tabindex="0" role="graphics-symbol" aria-label="${esc(ariaLabel)}"
          data-bin-idx="${idx}"
          data-period="${esc(periodLabel)}"
          data-in="${inTok}"
          data-out="${outTok}"
          data-tot="${totTok}"
          data-cr="${Number(bin.cacheReadTokens) || 0}"
          data-rt="${Number(bin.reasoningTokens) || 0}"
          data-cnt="${Number(bin.count) || 0}">
          <rect x="${hitX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="stats-bar-hit" />
          ${inH > 0 ? `<rect x="${x.toFixed(1)}" y="${yIn.toFixed(1)}" width="${barW.toFixed(1)}" height="${inH.toFixed(1)}" rx="2" class="stats-bar-input" />` : ''}
          ${outH > 0 ? `<rect x="${x.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${outH.toFixed(1)}" rx="2" class="stats-bar-output" />` : ''}
        </g>`;
      })
      .join('');

    return `<div class="stats-chart-wrap" ${idAttrs('stats-chart-wrap')}>
      <svg class="stats-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(tr('statsTrendTitle'))}">
        <title>${esc(tr('statsTrendTitle'))}</title>
        ${gridLines}
        ${bars}
        ${xLabels}
      </svg>
      <div class="stats-chart-tooltip" ${idAttrs('stats-chart-tooltip')} role="tooltip" hidden></div>
    </div>`;
  }

  function renderClearPanel() {
    if (!uiState.statsClearOpen) return '';
    const mode = uiState.statsClearMode;
    const preview = uiState.statsClearPreview;
    const presets = mode === 'older_than' ? CLEAR_OLDER_PRESETS : CLEAR_LAST_PRESETS;
    const activePreset = presets.some((p) => p.id === uiState.statsClearPreset)
      ? uiState.statsClearPreset
      : presets[0].id;

    let controlsHtml = '';
    if (mode === 'last' || mode === 'older_than') {
      controlsHtml = `<div class="stats-clear-presets" role="group" aria-label="${esc(tr('statsClearRangeLabel'))}">
        ${presets
          .map(
            (p) => `<button type="button" class="pill-btn ${p.id === activePreset ? 'active' : ''}" aria-pressed="${p.id === activePreset ? 'true' : 'false'}" data-stats-clear-preset="${esc(p.id)}">${esc(tr(p.labelKey))}</button>`,
          )
          .join('')}
      </div>`;
    } else if (mode === 'custom') {
      controlsHtml = `<div class="stats-clear-custom-grid">
        <div class="field">
          <label for="${domId('stats-clear-from')}">${esc(tr('statsClearFromLabel'))}</label>
          <input type="datetime-local" ${idAttrs('stats-clear-from')} value="${esc(uiState.statsClearFrom || '')}" />
        </div>
        <div class="field">
          <label for="${domId('stats-clear-to')}">${esc(tr('statsClearToLabel'))}</label>
          <input type="datetime-local" ${idAttrs('stats-clear-to')} value="${esc(uiState.statsClearTo || '')}" />
        </div>
      </div>`;
    } else {
      controlsHtml = `<div class="muted">${esc(tr('statsClearAllWarning'))}</div>`;
    }

    let previewHtml = '';
    if (preview) {
      if (preview.ok === false) {
        previewHtml = `<div class="text-err text-xs">${esc(preview.error || tr('statsClearInvalidRange'))}</div>`;
      } else {
        previewHtml = `<div class="muted text-xs">${esc(
          tr('statsClearPreviewSummary', {
            deleted: Number(preview.deletedEvents) || 0,
            remaining: Number(preview.remainingEvents) || 0,
          }),
        )}</div>`;
      }
    }

    const canSubmit = !uiState.statsClearBusy && !(preview && preview.ok === false);

    return `<section class="card stats-clear-card" ${idAttrs('stats-clear-panel')} aria-label="${esc(tr('statsClearTitle'))}">
      <div class="card-header">
        <h3 class="card-title">${esc(tr('statsClearTitle'))}</h3>
        <button type="button" class="btn btn-ghost btn-sm" ${idAttrs('btn-stats-clear-close')}>${esc(tr('cancel'))}</button>
      </div>
      <div class="stats-clear-modes" role="group" aria-label="${esc(tr('statsClearModeLabel'))}">
        <button type="button" class="pill-btn ${mode === 'last' ? 'active' : ''}" aria-pressed="${mode === 'last' ? 'true' : 'false'}" data-stats-clear-mode="last">${esc(tr('statsClearModeLast'))}</button>
        <button type="button" class="pill-btn ${mode === 'older_than' ? 'active' : ''}" aria-pressed="${mode === 'older_than' ? 'true' : 'false'}" data-stats-clear-mode="older_than">${esc(tr('statsClearModeOlder'))}</button>
        <button type="button" class="pill-btn ${mode === 'custom' ? 'active' : ''}" aria-pressed="${mode === 'custom' ? 'true' : 'false'}" data-stats-clear-mode="custom">${esc(tr('statsClearModeCustom'))}</button>
        <button type="button" class="pill-btn ${mode === 'all' ? 'active' : ''}" aria-pressed="${mode === 'all' ? 'true' : 'false'}" data-stats-clear-mode="all">${esc(tr('statsClearModeAll'))}</button>
      </div>
      ${controlsHtml}
      <div class="stats-clear-footer">
        ${previewHtml || `<span class="muted text-xs">${esc(tr('statsClearHint'))}</span>`}
        <button type="button" class="btn btn-danger btn-sm" ${idAttrs('btn-stats-clear-confirm')} ${canSubmit ? '' : 'disabled'}>
          ${esc(uiState.statsClearBusy ? tr('statsClearing') : tr('statsClearConfirmBtn'))}
        </button>
      </div>
    </section>`;
  }

  function renderStackedBarSvg(inPct, outPct, trackClass = 'stats-mini-bar') {
    const clampedIn = Math.max(0, Math.min(100, Number(inPct) || 0));
    const clampedOut = Math.max(0, Math.min(100 - clampedIn, Number(outPct) || 0));
    return `<span class="${trackClass}" aria-hidden="true">
      <svg class="stats-ratio-svg" viewBox="0 0 100 6" preserveAspectRatio="none">
        ${clampedIn > 0 ? `<rect class="stats-bar-in" x="0" y="0" width="${clampedIn.toFixed(2)}" height="6" />` : ''}
        ${clampedOut > 0 ? `<rect class="stats-bar-out" x="${clampedIn.toFixed(2)}" y="0" width="${clampedOut.toFixed(2)}" height="6" />` : ''}
      </svg>
    </span>`;
  }

  function renderProviderBreakdown(providers, totalTokens, activeStage = 'all') {
    if (!Array.isArray(providers) || providers.length === 0) {
      return `<div class="muted stats-empty-inline">${esc(tr('statsNoModelData'))}</div>`;
    }
    const denom = Math.max(1, Number(totalTokens) || providers.reduce((s, p) => s + (Number(p.totalTokens) || 0), 0));
    const stageKeys = supportsSourceFilter() ? ['plan', 'implement', 'chat'] : ['plan', 'implement'];
    return `<ul class="stats-provider-list" role="list">
      ${providers
        .map((item) => {
          const pName = item.providerId && item.providerId !== 'unknown'
            ? providerDisplayName(item.providerId)
            : tr('statsUnknownProvider');
          const label = item.model ? `${pName} · ${item.model}` : pName;
          const tot = Number(item.totalTokens) || 0;
          const inTok = Number(item.inputTokens) || 0;
          const outTok = Number(item.outputTokens) || 0;
          const pct = Math.min(100, Math.round((tot / denom) * 1000) / 10);
          const inPctOfRow = tot > 0 ? Math.round((inTok / tot) * 100) : 0;
          const rowWidthPct = Math.max(tot > 0 ? 2 : 0, pct);
          const inBarPct = (rowWidthPct * inPctOfRow) / 100;
          const outBarPct = Math.max(0, rowWidthPct - inBarPct);
          let stageSubHtml = '';
          if (activeStage === 'all' && item.byStage && typeof item.byStage === 'object') {
            const parts = stageKeys
              .map((sk) => {
                const st = item.byStage[sk];
                const stTot = Number(st?.totalTokens) || 0;
                const stCnt = Number(st?.count) || 0;
                if (stTot <= 0 && stCnt <= 0) return '';
                return `${stageLabel(sk)} ${formatCompactTokens(stTot)}`;
              })
              .filter(Boolean);
            if (parts.length > 0) {
              stageSubHtml = `<div class="stats-provider-stages muted mono">${esc(parts.join(' · '))}</div>`;
            }
          }
          return `<li class="stats-provider-item">
            <div class="stats-provider-head">
              <span class="stats-provider-name" title="${esc(label)}">${esc(label)}</span>
              <span class="stats-provider-val mono" title="${esc(`${tr('statsInputLabel')}: ${formatExactTokens(inTok)} · ${tr('statsOutputLabel')}: ${formatExactTokens(outTok)}`)}">${esc(formatCompactTokens(tot))} <span class="muted">(${pct}%)</span></span>
            </div>
            ${renderStackedBarSvg(inBarPct, outBarPct, 'stats-ratio-track')}
            ${stageSubHtml}
          </li>`;
        })
        .join('')}
    </ul>`;
  }

  function renderSessionTab(s, isSelected) {
    const label = s.conversationId
      ? s.conversationId
      : s.sourceHint === 'chat'
        ? tr('statsUnassignedChatSession')
        : s.title || tr('statsUnassignedSession');
    const tot = Number(s.totalTokens) || 0;
    const inTok = Number(s.inputTokens) || 0;
    const inPct = tot > 0 ? Math.round((inTok / tot) * 100) : 0;
    return `<button type="button" class="runs-task-tab stats-session-tab" role="tab"
      aria-selected="${isSelected ? 'true' : 'false'}"
      tabindex="${isSelected ? '0' : '-1'}"
      data-stats-session-key="${esc(s.sessionKey)}">
      <span class="stats-session-top">
        <span class="${s.conversationId ? 'runs-task-conv-id mono' : 'runs-task-title'}" title="${esc(label)}">${esc(label)}</span>
        <span class="stats-session-total mono" title="${esc(formatExactTokens(tot))}">${esc(formatCompactTokens(tot))}</span>
      </span>
      <span class="stats-session-sub">
        <span class="muted">${esc(tr('statsSessionTaskCount', { count: s.taskCount }))}</span>
        <span class="muted">${esc(formatShortTime(s.latestTs))}</span>
      </span>
      ${renderStackedBarSvg(inPct, tot > 0 ? 100 - inPct : 0, 'stats-mini-bar')}
    </button>`;
  }

  function renderSessionDetail(session) {
    if (!session) {
      return `<div class="runs-task-detail stats-session-detail" role="tabpanel">
        <div class="muted stats-empty-inline">${esc(tr('statsSelectSessionHint'))}</div>
      </div>`;
    }
    const tot = Number(session.totalTokens) || 0;
    const inTok = Number(session.inputTokens) || 0;
    const outTok = Number(session.outputTokens) || 0;
    const inPct = tot > 0 ? Math.round((inTok / tot) * 1000) / 10 : 0;
    const outPct = tot > 0 ? Math.round((outTok / tot) * 1000) / 10 : 0;

    const headTitle = session.conversationId
      ? `<div class="runs-conv-row">
          <span class="runs-conv-label muted">${esc(tr('runsConvIdLabel'))}</span>
          <button type="button" class="runs-conv-copy-btn" data-copy-conv-id="${esc(session.conversationId)}" title="${esc(tr('runsCopyConvIdHint'))}" aria-label="${esc(tr('runsCopyConvIdHint'))}">
            <code class="runs-conv-copy-id">${esc(session.conversationId)}</code>
            <span class="runs-conv-copy-hint" aria-hidden="true">${esc(tr('copy'))}</span>
          </button>
        </div>`
      : `<div class="runs-detail-title">${esc(
          session.sourceHint === 'chat'
            ? tr('statsUnassignedChatSession')
            : session.title || tr('statsUnassignedSession'),
        )}</div>`;

    const tasks = Array.isArray(session.tasks) ? session.tasks : [];
    const rows = tasks
      .map((t) => {
        const stageBadge =
          t.src === 'chat'
            ? `<span class="badge badge-muted">${esc(tr('statsStageChat'))}</span>`
            : t.stage === 'plan'
              ? `<span class="badge badge-info">${esc(tr('stagePlan'))}</span>`
              : `<span class="badge badge-ok">${esc(tr('stageImplement'))}</span>`;
        const statusDot =
          t.status === 'succeeded' ? 'ok' : t.status === 'aborted' ? 'warn' : 'err';
        const pName = t.providerId ? providerDisplayName(t.providerId) : '';
        const modelText = [pName, t.model].filter(Boolean).join(' · ');
        const titleText = t.title || (t.src === 'chat' ? tr('statsStageChat') : tr('statsUntitledTask'));
        const extraBits = [];
        if (t.attempts > 1) extraBits.push(tr('statsAttemptsShort', { count: t.attempts }));
        if (t.durationMs > 0) extraBits.push(formatDuration(t.durationMs));
        if (t.cacheReadTokens > 0) extraBits.push(`${tr('statsCacheShort')} ${formatCompactTokens(t.cacheReadTokens)}`);
        if (t.reasoningTokens > 0) extraBits.push(`${tr('statsReasoningShort')} ${formatCompactTokens(t.reasoningTokens)}`);
        const hasTokens = t.hasUsage && (t.inputTokens > 0 || t.outputTokens > 0 || t.cacheReadTokens > 0);
        const splitsHtml =
          Array.isArray(t.splits) && t.splits.length > 1
            ? `<div class="stats-task-splits muted mono">${t.splits
                .map((sp) => {
                  const spProv = sp.providerId && sp.providerId !== 'unknown' ? providerDisplayName(sp.providerId) : tr('statsUnknownProvider');
                  const spLabel = [spProv, sp.model].filter(Boolean).join(' · ');
                  return `<span class="stats-split-chip" title="${esc(`${spLabel}: ${tr('statsInputLabel')} ${formatExactTokens(sp.inputTokens)} / ${tr('statsOutputLabel')} ${formatExactTokens(sp.outputTokens)}`)}">${esc(spLabel)} ${esc(formatCompactTokens(sp.totalTokens))}</span>`;
                })
                .join('')}</div>`
            : '';
        return `<tr>
          <td data-label="${esc(tr('statsColTask'))}">
            <div class="stats-task-cell">
              <div class="stats-task-line">
                <span class="runs-status-dot runs-status-${statusDot}" aria-hidden="true"></span>
                ${stageBadge}
                <span class="stats-task-title" title="${esc(titleText)}">${esc(titleText)}</span>
              </div>
              <div class="stats-task-meta muted mono">
                ${modelText ? `<span title="${esc(modelText)}">${esc(modelText)}</span>` : ''}
                ${extraBits.length ? `<span>· ${esc(extraBits.join(' · '))}</span>` : ''}
              </div>
              ${splitsHtml}
            </div>
          </td>
          <td class="mono stats-num" data-label="${esc(tr('statsInputLabel'))}" title="${esc(formatExactTokens(t.inputTokens))}">${hasTokens ? esc(formatCompactTokens(t.inputTokens)) : '—'}</td>
          <td class="mono stats-num" data-label="${esc(tr('statsOutputLabel'))}" title="${esc(formatExactTokens(t.outputTokens))}">${hasTokens ? esc(formatCompactTokens(t.outputTokens)) : '—'}</td>
          <td class="mono stats-num stats-num-strong" data-label="${esc(tr('statsTotalLabel'))}" title="${esc(formatExactTokens(t.totalTokens))}">${hasTokens ? esc(formatCompactTokens(t.totalTokens)) : '—'}</td>
          <td class="mono muted stats-time-cell" data-label="${esc(tr('statsColTime'))}" title="${esc(formatFullDateTime(t.ts))}">${esc(formatShortTime(t.ts))}</td>
        </tr>`;
      })
      .join('');

    return `<div class="runs-task-detail stats-session-detail" ${idAttrs('stats-session-panel')} role="tabpanel" tabindex="0" data-scroll-id="stats-session-detail">
      <div class="runs-detail-head">
        <div class="runs-detail-title-row">${headTitle}</div>
        <div class="runs-detail-meta">
          <span class="badge badge-muted">${esc(tr('statsSessionTaskCount', { count: session.taskCount }))}</span>
          <span class="mono" title="${esc(formatExactTokens(tot))}"><strong>${esc(formatCompactTokens(tot))}</strong></span>
          <span class="muted mono">${esc(tr('statsInputLabel'))} ${esc(formatCompactTokens(inTok))} (${inPct}%)</span>
          <span class="muted mono">${esc(tr('statsOutputLabel'))} ${esc(formatCompactTokens(outTok))} (${outPct}%)</span>
          ${session.cacheReadTokens > 0 ? `<span class="muted mono">${esc(tr('statsCacheShort'))} ${esc(formatCompactTokens(session.cacheReadTokens))}</span>` : ''}
        </div>
      </div>
      <div class="stats-table-wrap" tabindex="0" role="region" aria-label="${esc(tr('statsTaskTableCaption'))}">
        <table class="stats-task-table">
          <caption class="sr-only">${esc(tr('statsTaskTableCaption'))}</caption>
          <thead>
            <tr>
              <th scope="col">${esc(tr('statsColTask'))}</th>
              <th scope="col" class="stats-num">${esc(tr('statsInputLabel'))}</th>
              <th scope="col" class="stats-num">${esc(tr('statsOutputLabel'))}</th>
              <th scope="col" class="stats-num">${esc(tr('statsTotalLabel'))}</th>
              <th scope="col" class="stats-time-cell">${esc(tr('statsColTime'))}</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
    </div>`;
  }

  function renderStatsTab() {
    ensureStatsState();
    const stats = uiState.statsData;
    const summary = stats?.summary || {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 0,
      inputShare: 0,
      outputShare: 0,
      eventCount: 0,
      sessionCount: 0,
      missingUsageCount: 0,
      deltaPercent: null,
    };

    const complianceNotice =
      typeof extensions?.stats?.renderComplianceNotice === 'function'
        ? extensions.stats.renderComplianceNotice()
        : '';

    const activeStage = resolveEffectiveStage(stats);
    const sourceFilterHtml = renderStatsSourceFilter(stats, activeStage);
    const stageSummaryKeys = supportsSourceFilter() ? ['plan', 'implement', 'chat'] : ['plan', 'implement'];
    const stageBreakdownStripHtml = renderStatsStageStrip(stats, stageSummaryKeys);
    const routingDisabledNoticeHtml = renderStatsEmptyNotice(stats, summary);

    const rangeButtonsHtml = RANGE_OPTIONS.map((opt) => {
      const active = uiState.statsRange === opt.id;
      return `<button type="button" class="pill-btn ${active ? 'active' : ''}" aria-pressed="${active ? 'true' : 'false'}" data-stats-range="${esc(opt.id)}">${esc(tr(opt.labelKey))}</button>`;
    }).join('');

    const bodyContent = renderStatsBody(stats, summary, activeStage);

    return `
      <section class="card stats-toolbar-card">
        <div class="stats-toolbar-row">
          <div class="stats-range-group" role="group" aria-label="${esc(tr('statsTimeRangeLabel'))}">
            ${rangeButtonsHtml}
          </div>
          <div class="stats-toolbar-actions">
            <span data-stats-source-host>${sourceFilterHtml}</span>
            ${complianceNotice}
            <button type="button" class="btn btn-sm" ${idAttrs('btn-stats-refresh')} ${uiState.statsLoading ? 'disabled' : ''}>${esc(uiState.statsLoading ? tr('refreshing') : tr('topRefresh'))}</button>
            <button type="button" class="btn btn-sm ${uiState.statsClearOpen ? 'btn-danger' : ''}" ${idAttrs('btn-stats-clear-toggle')} aria-expanded="${uiState.statsClearOpen ? 'true' : 'false'}" aria-controls="${domId('stats-clear-panel')}">${esc(tr('statsClearBtn'))}</button>
          </div>
        </div>
        <div data-stats-stage-strip>${stageBreakdownStripHtml}</div>
        <div data-stats-empty-notice-host>${routingDisabledNoticeHtml}</div>
      </section>
      <div data-stats-clear-host>${renderClearPanel()}</div>
      <div data-stats-body>${bodyContent}</div>
    `;
  }

  function renderStatsSourceFilter(stats, activeStage) {
    const scopeDesc = getScopeDescriptor(stats);
    const allowedScopes = supportsSourceFilter()
      ? scopeDesc.scopes
      : scopeDesc.scopes.filter((s) => s !== 'chat');
    if (allowedScopes.length <= 1) return '';
    return `<div class="stats-source-group" role="group" aria-label="${esc(tr('statsSourceFilterLabel'))}">
      ${allowedScopes
        .map((sk) => {
          const active = activeStage === sk;
          return `<button type="button" class="pill-btn ${active ? 'active' : ''}" aria-pressed="${active ? 'true' : 'false'}" data-stats-stage="${esc(sk)}">${esc(stageLabel(sk))}</button>`;
        })
        .join('')}
    </div>`;
  }

  function renderStatsEmptyNotice(stats, summary) {
    return typeof extensions?.stats?.renderEmptyStateNotice === 'function'
      ? extensions.stats.renderEmptyStateNotice(uiState.data?.config, stats, summary)
      : '';
  }

  function renderStatsStageStrip(stats, stageSummaryKeys) {
    const stageBreakdown = stats?.stageBreakdown || null;
    const stageSummaryItems = stageBreakdown
      ? stageSummaryKeys
          .map((sk) => {
            const sb = stageBreakdown[sk];
            const tot = Number(sb?.totalTokens) || 0;
            const cnt = Number(sb?.count) || 0;
            if (tot <= 0 && cnt <= 0) return null;
            return { key: sk, totalTokens: tot, count: cnt };
          })
          .filter(Boolean)
      : [];
    const stageSummaryGrandTotal = stageSummaryItems.reduce((s, it) => s + it.totalTokens, 0);
    return stageSummaryItems.length > 0
      ? `<div class="stats-stage-strip">
          ${stageSummaryItems
            .map((it) => {
              const pct =
                stageSummaryGrandTotal > 0
                  ? Math.round((it.totalTokens / stageSummaryGrandTotal) * 1000) / 10
                  : 0;
              const badgeCls =
                it.key === 'plan'
                  ? 'badge-info'
                  : it.key === 'implement'
                    ? 'badge-ok'
                    : 'badge-muted';
              return `<span class="stats-stage-chip">
                <span class="badge ${badgeCls}">${esc(stageLabel(it.key))}</span>
                <span class="mono">${esc(formatCompactTokens(it.totalTokens))}</span>
                <span class="muted mono">(${pct}% · ${it.count})</span>
              </span>`;
            })
            .join('')}
        </div>`
      : '';
  }

  function renderStatsBody(stats, summary, activeStage) {
    const deltaHtml =
      typeof summary.deltaPercent === 'number' && Number.isFinite(summary.deltaPercent)
        ? `<span class="badge ${summary.deltaPercent > 0 ? 'badge-warn' : summary.deltaPercent < 0 ? 'badge-ok' : 'badge-muted'} mono">${summary.deltaPercent > 0 ? '+' : ''}${summary.deltaPercent}%</span>`
        : '';

    const totalInPct = summary.totalTokens > 0 ? summary.inputShare : 0;
    const totalOutPct = summary.totalTokens > 0 ? summary.outputShare : 0;

    const sessions = Array.isArray(stats?.sessions) ? stats.sessions : [];
    const selectedSession = stats?.selectedSession || null;
    const activeKey = selectedSession?.sessionKey || uiState.statsSelectedSessionKey || '';

    return !stats && uiState.statsLoading
      ? `<section class="card"><div class="loading-box">${esc(tr('statsLoading'))}</div></section>`
      : uiState.statsError && !stats
        ? `<section class="card"><div class="notice warn"><span>${esc(uiState.statsError)}</span></div></section>`
        : `
          <div class="stats-kpi-grid">
            <section class="card stats-kpi-card">
              <div class="stats-kpi-head">
                <span class="muted">${esc(tr('statsTotalTokens'))}</span>
                ${deltaHtml}
              </div>
              <div class="stats-kpi-val mono" title="${esc(formatExactTokens(summary.totalTokens))}">${esc(formatCompactTokens(summary.totalTokens))}</div>
              ${renderStackedBarSvg(totalInPct, totalOutPct, 'stats-mini-bar')}
            </section>

            <section class="card stats-kpi-card">
              <div class="stats-kpi-head">
                <span class="muted"><span class="stats-legend-dot stats-dot-in" aria-hidden="true"></span>${esc(tr('statsInputTokens'))}</span>
                <span class="muted mono">${totalInPct}%</span>
              </div>
              <div class="stats-kpi-val mono" title="${esc(formatExactTokens(summary.inputTokens))}">${esc(formatCompactTokens(summary.inputTokens))}</div>
              <div class="muted text-xs mono">${
                summary.cacheReadTokens > 0
                  ? esc(tr('statsCacheSub', { count: formatCompactTokens(summary.cacheReadTokens) }))
                  : esc(formatExactTokens(summary.inputTokens))
              }</div>
            </section>

            <section class="card stats-kpi-card">
              <div class="stats-kpi-head">
                <span class="muted"><span class="stats-legend-dot stats-dot-out" aria-hidden="true"></span>${esc(tr('statsOutputTokens'))}</span>
                <span class="muted mono">${totalOutPct}%</span>
              </div>
              <div class="stats-kpi-val mono" title="${esc(formatExactTokens(summary.outputTokens))}">${esc(formatCompactTokens(summary.outputTokens))}</div>
              <div class="muted text-xs mono">${
                summary.reasoningTokens > 0
                  ? esc(tr('statsReasoningSub', { count: formatCompactTokens(summary.reasoningTokens) }))
                  : esc(formatExactTokens(summary.outputTokens))
              }</div>
            </section>

            <section class="card stats-kpi-card">
              <div class="stats-kpi-head">
                <span class="muted">${esc(tr('statsSessionsAndTasks'))}</span>
              </div>
              <div class="stats-kpi-val mono">${esc(String(summary.sessionCount))} <span class="stats-kpi-unit muted">${esc(tr('statsSessionsUnit'))}</span></div>
              <div class="muted text-xs">${esc(tr('statsTasksCountSub', { count: summary.eventCount }))}${
                summary.missingUsageCount > 0
                  ? ` · ${esc(tr('statsMissingUsageNote', { count: summary.missingUsageCount }))}`
                  : ''
              }</div>
            </section>
          </div>

          <div class="stats-mid-grid">
            <section class="card stats-chart-card">
              <div class="card-header">
                <h2 class="card-title">${esc(tr('statsTrendTitle'))}</h2>
                <div class="stats-legend">
                  <span class="stats-legend-item"><span class="stats-legend-dot stats-dot-in" aria-hidden="true"></span>${esc(tr('statsInputLabel'))}</span>
                  <span class="stats-legend-item"><span class="stats-legend-dot stats-dot-out" aria-hidden="true"></span>${esc(tr('statsOutputLabel'))}</span>
                </div>
              </div>
              ${renderStackedBarChart(stats)}
            </section>

            <section class="card stats-models-card">
              <div class="card-header">
                <h2 class="card-title">${esc(tr('statsModelBreakdownTitle'))}</h2>
              </div>
              ${renderProviderBreakdown(stats?.providers || [], summary.totalTokens, activeStage)}
            </section>
          </div>

          <section class="card stats-sessions-card">
            <div class="card-header">
              <h2 class="card-title">${esc(tr('statsSessionsTitle'))}${
                stats?.totalSessionsInRange > 0 ? ` <span class="badge badge-muted mono">${stats.totalSessionsInRange}</span>` : ''
              }</h2>
              <div class="stats-session-tools">
                <label class="sr-only" for="${domId('stats-session-search')}">${esc(tr('statsSearchPlaceholder'))}</label>
                <input type="search" class="stats-search-input" ${idAttrs('stats-session-search')} value="${esc(uiState.statsSearch)}" placeholder="${esc(tr('statsSearchPlaceholder'))}" />
                <div class="stats-sort-group" role="group" aria-label="${esc(tr('statsSortLabel'))}">
                  <button type="button" class="pill-btn ${uiState.statsSortBy === 'tokens' ? 'active' : ''}" aria-pressed="${uiState.statsSortBy === 'tokens' ? 'true' : 'false'}" data-stats-sort="tokens">${esc(tr('statsSortTokens'))}</button>
                  <button type="button" class="pill-btn ${uiState.statsSortBy === 'recent' ? 'active' : ''}" aria-pressed="${uiState.statsSortBy === 'recent' ? 'true' : 'false'}" data-stats-sort="recent">${esc(tr('statsSortRecent'))}</button>
                </div>
              </div>
            </div>
            ${
              sessions.length === 0
                ? `<div class="muted stats-empty-box">${esc(
                    uiState.statsSearch ? tr('statsNoMatchingSessions') : tr('statsEmptyRange'),
                  )}</div>`
                : `<div class="runs-workbench stats-sessions-split">
                    <div class="runs-list-shell">
                      <div class="runs-task-list stats-session-list" role="tablist" aria-label="${esc(tr('statsSessionsTitle'))}" data-scroll-id="stats-session-list">
                        ${sessions.map((s) => renderSessionTab(s, s.sessionKey === activeKey)).join('')}
                      </div>
                    </div>
                    <div class="runs-detail-shell">
                      ${renderSessionDetail(selectedSession)}
                    </div>
                  </div>`
            }
          </section>
        `;
  }

  function patchStatsToolbarState() {
    qsa('[data-stats-range]').forEach((btn) => {
      const active = btn.dataset.statsRange === uiState.statsRange;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const activeStage = resolveEffectiveStage(uiState.statsData);
    qsa('[data-stats-stage]').forEach((btn) => {
      const active = btn.dataset.statsStage === activeStage;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const refreshBtn = byId('btn-stats-refresh');
    if (refreshBtn) {
      refreshBtn.disabled = Boolean(uiState.statsLoading);
      refreshBtn.textContent = uiState.statsLoading ? tr('refreshing') : tr('topRefresh');
    }
    const clearToggle = byId('btn-stats-clear-toggle');
    if (clearToggle) {
      clearToggle.classList.toggle('btn-danger', Boolean(uiState.statsClearOpen));
      clearToggle.setAttribute('aria-expanded', uiState.statsClearOpen ? 'true' : 'false');
    }
    invalidateRenderCache?.();
  }

  function bindStatsStageButtons(scopeRoot) {
    if (!scopeRoot) return;
    scopeRoot.querySelectorAll('[data-stats-stage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.statsStage;
        if (!next || next === uiState.statsStage) return;
        uiState.statsStage = next;
        patchStatsToolbarState();
        void fetchTokenStats({ silent: true });
      });
    });
  }

  function bindStatsEmptyNoticeLinks(scopeRoot) {
    if (!scopeRoot || typeof setTab !== 'function') return;
    scopeRoot.querySelectorAll('[data-goto-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextTab = btn.dataset.gotoTab;
        if (nextTab) setTab(nextTab);
      });
    });
  }

  function patchClearPanelDom() {
    const host = panelRoot.querySelector('[data-stats-clear-host]');
    if (!host) {
      render({ preserveView: true });
      return;
    }
    host.innerHTML = renderClearPanel();
    invalidateRenderCache?.();
    patchStatsToolbarState();
    bindClearPanelEvents();
  }

  function patchStatsDom() {
    const bodyEl = panelRoot.querySelector('[data-stats-body]');
    if (!bodyEl) {
      render({ preserveView: true });
      return;
    }
    ensureStatsState();
    const stats = uiState.statsData;
    const summary = stats?.summary || {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 0,
      inputShare: 0,
      outputShare: 0,
      eventCount: 0,
      sessionCount: 0,
      missingUsageCount: 0,
      deltaPercent: null,
    };
    const activeStage = resolveEffectiveStage(stats);
    const stageSummaryKeys = supportsSourceFilter() ? ['plan', 'implement', 'chat'] : ['plan', 'implement'];

    const prevSearch = byId('stats-session-search');
    const wasSearchFocused = Boolean(prevSearch && document.activeElement === prevSearch);
    const selStart = wasSearchFocused ? prevSearch.selectionStart : null;
    const selEnd = wasSearchFocused ? prevSearch.selectionEnd : null;
    const prevSessionList = panelRoot.querySelector('[data-scroll-id="stats-session-list"]');
    const prevSessionScrollTop = prevSessionList ? prevSessionList.scrollTop : 0;

    const sourceHost = panelRoot.querySelector('[data-stats-source-host]');
    if (sourceHost) {
      sourceHost.innerHTML = renderStatsSourceFilter(stats, activeStage);
      bindStatsStageButtons(sourceHost);
    }
    const noticeHost = panelRoot.querySelector('[data-stats-empty-notice-host]');
    if (noticeHost) {
      noticeHost.innerHTML = renderStatsEmptyNotice(stats, summary);
      bindStatsEmptyNoticeLinks(noticeHost);
    }
    patchStatsToolbarState();
    const stripEl = panelRoot.querySelector('[data-stats-stage-strip]');
    if (stripEl) stripEl.innerHTML = renderStatsStageStrip(stats, stageSummaryKeys);
    bodyEl.innerHTML = renderStatsBody(stats, summary, activeStage);
    invalidateRenderCache?.();
    bindStatsBodyEvents();

    const nextSessionList = panelRoot.querySelector('[data-scroll-id="stats-session-list"]');
    if (nextSessionList && prevSessionScrollTop > 0) {
      nextSessionList.scrollTop = prevSessionScrollTop;
    }

    if (wasSearchFocused) {
      const nextSearch = byId('stats-session-search');
      if (nextSearch) {
        nextSearch.focus();
        try {
          if (selStart !== null && selEnd !== null) nextSearch.setSelectionRange(selStart, selEnd);
        } catch {
          // ignore unsupported selection range on search input
        }
      }
    }
  }

  function bindChartTooltipEvents() {
    const wrap = byId('stats-chart-wrap');
    const tip = byId('stats-chart-tooltip');
    if (!wrap || !tip) return;

    const showForGroup = (group) => {
      const period = group.dataset.period || '';
      const inTok = Number(group.dataset.in) || 0;
      const outTok = Number(group.dataset.out) || 0;
      const totTok = Number(group.dataset.tot) || 0;
      const crTok = Number(group.dataset.cr) || 0;
      const rtTok = Number(group.dataset.rt) || 0;
      const cnt = Number(group.dataset.cnt) || 0;

      tip.innerHTML = `<div class="stats-tip-title">${esc(period)}</div>
        <div class="stats-tip-row"><span>${esc(tr('statsTotalLabel'))}</span><strong class="mono">${esc(formatExactTokens(totTok))}</strong></div>
        <div class="stats-tip-row"><span><span class="stats-legend-dot stats-dot-in"></span>${esc(tr('statsInputLabel'))}</span><span class="mono">${esc(formatExactTokens(inTok))}</span></div>
        <div class="stats-tip-row"><span><span class="stats-legend-dot stats-dot-out"></span>${esc(tr('statsOutputLabel'))}</span><span class="mono">${esc(formatExactTokens(outTok))}</span></div>
        ${crTok > 0 ? `<div class="stats-tip-row muted"><span>${esc(tr('statsCacheShort'))}</span><span class="mono">${esc(formatExactTokens(crTok))}</span></div>` : ''}
        ${rtTok > 0 ? `<div class="stats-tip-row muted"><span>${esc(tr('statsReasoningShort'))}</span><span class="mono">${esc(formatExactTokens(rtTok))}</span></div>` : ''}
        <div class="stats-tip-row muted"><span>${esc(tr('statsCallsLabel'))}</span><span class="mono">${cnt}</span></div>`;

      tip.hidden = false;
      const wrapRect = wrap.getBoundingClientRect();
      const gRect = group.getBoundingClientRect();
      const tipW = tip.offsetWidth || 180;
      const rawLeft = gRect.left - wrapRect.left + gRect.width / 2 - tipW / 2;
      const clampedLeft = Math.max(6, Math.min(Math.max(6, wrapRect.width - tipW - 6), rawLeft));
      tip.style.left = `${clampedLeft}px`;
      tip.style.top = '8px';
    };

    const hideTip = () => {
      tip.hidden = true;
    };

    wrap.querySelectorAll('.stats-bar-group').forEach((g) => {
      g.addEventListener('pointerenter', () => showForGroup(g));
      g.addEventListener('focus', () => showForGroup(g));
      g.addEventListener('blur', hideTip);
      g.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') hideTip();
      });
    });
    wrap.addEventListener('pointerleave', hideTip);
  }

  function bindClearPanelEvents() {
    byId('btn-stats-clear-close')?.addEventListener('click', () => {
      uiState.statsClearOpen = false;
      patchClearPanelDom();
    });

    qsa('[data-stats-clear-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.statsClearMode;
        if (!nextMode || nextMode === uiState.statsClearMode) return;
        uiState.statsClearMode = nextMode;
        if (nextMode === 'older_than' && !CLEAR_OLDER_PRESETS.some((p) => p.id === uiState.statsClearPreset)) {
          uiState.statsClearPreset = '1M';
        } else if (nextMode === 'last' && !CLEAR_LAST_PRESETS.some((p) => p.id === uiState.statsClearPreset)) {
          uiState.statsClearPreset = '1h';
        }
        patchClearPanelDom();
        void refreshClearPreview();
      });
    });

    qsa('[data-stats-clear-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextPreset = btn.dataset.statsClearPreset;
        if (!nextPreset) return;
        uiState.statsClearPreset = nextPreset;
        patchClearPanelDom();
        void refreshClearPreview();
      });
    });

    byId('stats-clear-from')?.addEventListener('change', (ev) => {
      uiState.statsClearFrom = ev.currentTarget.value || '';
      void refreshClearPreview();
    });

    byId('stats-clear-to')?.addEventListener('change', (ev) => {
      uiState.statsClearTo = ev.currentTarget.value || '';
      void refreshClearPreview();
    });

    byId('btn-stats-clear-confirm')?.addEventListener('click', async () => {
      if (uiState.statsClearBusy) return;
      const payload = buildClearPayload({ dryRun: false });
      if (
        payload.mode === 'custom' &&
        (!Number.isFinite(payload.fromTs) ||
          !Number.isFinite(payload.toTs) ||
          payload.fromTs < 0 ||
          payload.toTs < 0 ||
          payload.fromTs > payload.toTs)
      ) {
        showToast(tr('statsClearInvalidRange'));
        return;
      }
      uiState.statsClearBusy = true;
      patchClearPanelDom();
      try {
        const res = await callTool('app_clear_token_stats', payload);
        uiState.statsClearOpen = false;
        uiState.statsClearPreview = null;
        showToast(tr('statsClearDoneToast', { count: Number(res?.deletedEvents) || 0 }));
        await fetchTokenStats({ silent: true });
      } catch (err) {
        showToast(err?.message || tr('actionFailed'));
      } finally {
        uiState.statsClearBusy = false;
        if (uiState.tab === 'stats') patchClearPanelDom();
      }
    });
  }

  function bindStatsBodyEvents() {
    qsa('[data-stats-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.statsSort;
        if (!next || next === uiState.statsSortBy) return;
        uiState.statsSortBy = next;
        qsa('[data-stats-sort]').forEach((el) => {
          const active = el.dataset.statsSort === next;
          el.classList.toggle('active', active);
          el.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        void fetchTokenStats({ silent: true });
      });
    });

    const searchInput = byId('stats-session-search');
    if (searchInput) {
      searchInput.addEventListener('input', (ev) => {
        uiState.statsSearch = ev.currentTarget.value || '';
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          searchTimer = null;
          void fetchTokenStats({ silent: true });
        }, 180);
      });
      searchInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          if (searchTimer) {
            clearTimeout(searchTimer);
            searchTimer = null;
          }
          void fetchTokenStats({ silent: true });
        }
      });
    }

    qsa('[data-stats-session-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.statsSessionKey || '';
        if (!key || key === uiState.statsSelectedSessionKey) return;
        uiState.statsSelectedSessionKey = key;
        qsa('[data-stats-session-key]').forEach((el) => {
          const selected = el.dataset.statsSessionKey === key;
          el.setAttribute('aria-selected', selected ? 'true' : 'false');
          el.setAttribute('tabindex', selected ? '0' : '-1');
        });
        void fetchTokenStats({ silent: true });
      });
    });

    panelRoot.querySelectorAll('[data-stats-body] [data-copy-conv-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.dataset.copyConvId || '';
        if (cid && typeof copyConversationId === 'function') {
          void copyConversationId(cid);
        }
      });
    });

    bindChartTooltipEvents();
  }

  function bindStatsTabEvents() {
    if (uiState.tab !== 'stats') return;
    ensureStatsState();

    qsa('[data-stats-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.statsRange;
        if (!next || next === uiState.statsRange) return;
        uiState.statsRange = next;
        patchStatsToolbarState();
        void fetchTokenStats({ silent: true });
      });
    });

    qsa('[data-stats-stage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.statsStage;
        if (!next || next === uiState.statsStage) return;
        uiState.statsStage = next;
        patchStatsToolbarState();
        void fetchTokenStats({ silent: true });
      });
    });

    byId('btn-stats-refresh')?.addEventListener('click', () => {
      void fetchTokenStats({ silent: false, showSuccessToast: true });
    });

    byId('btn-stats-clear-toggle')?.addEventListener('click', () => {
      uiState.statsClearOpen = !uiState.statsClearOpen;
      if (uiState.statsClearOpen) {
        uiState.statsClearTo = toDatetimeLocalValue(Date.now());
        uiState.statsClearPreview = null;
        patchClearPanelDom();
        void refreshClearPreview();
      } else {
        patchClearPanelDom();
      }
    });

    bindClearPanelEvents();
    bindStatsBodyEvents();
  }

  return {
    renderStatsTab,
    bindStatsTabEvents,
    fetchTokenStats,
  };
}
