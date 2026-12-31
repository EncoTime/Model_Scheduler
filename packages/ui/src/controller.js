/**
 * Unified 9-Tab Model Scheduler Console Controller.
 * Platform-agnostic: host transport, theming, locale lifecycle, and platform-specific
 * tab extensions are injected via { hostBridge, platformProfile, i18n, extensions, scoped }.
 */

import { createDomScope } from '#ui/dom-scope.js';
import { groupRunsIntoTasks } from '#ui/run-groups.js';
import {
  REFRESH_COOLDOWN_MS,
  REFRESH_COOLDOWN_TICK_MS,
  computeRefreshButtonView,
  getCooldownRemainingMs,
  renderCooldownRingSvgFromState,
  renderRefreshIconSvg,
} from '#ui/refresh-cooldown.js';
import { createRoutingTab } from './tabs/routing.js';
import { createProvidersTab } from './tabs/providers.js';
import { createKeysTab } from './tabs/keys.js';
import { createClisTab } from './tabs/clis.js';
import { createColabTab } from './tabs/colab.js';
import { createBackupTab } from './tabs/backup.js';
import { createRunsTab } from './tabs/runs.js';
import { createLanguageTab } from './tabs/language.js';
import { createTriggersTab } from './tabs/triggers.js';
import { createStatsTab } from './tabs/stats.js';

export function mountConsole(rootEl, options = {}) {
  if (!rootEl) {
    return { dispose() {} };
  }
  const {
    hostBridge = {},
    platformProfile = {},
    i18n = {},
    extensions: extensionsOption = {},
    scoped = true,
  } = options;
  const {
    DEFAULT_FALLBACK_LANGUAGE,
    HOST_LANGUAGE_PREF,
    SUPPORTED_LANGUAGES,
    VALID_LANGUAGE_SET,
    formatCliJobStateI18n,
    formatFailureKindI18n,
    formatQuotaWindowI18n,
    formatResetCountdownI18n,
    getHtmlLang,
    getLocalizedLanguageName,
    pickFirstValidLocale,
    resolveUiLanguageFromLocale,
    t,
    translateServerMessage,
  } = i18n;
  const FALLBACK_VERSION = String(platformProfile.fallbackVersion || '0.0.0');
  const builtinProviderId = String(platformProfile.builtinProviderId ?? 'agy');
  const dismissedUpdateStorageKey = String(platformProfile.dismissedUpdateStorageKey || 'ms_dismissed_update_ver');
  let extensions = typeof extensionsOption === 'object' && extensionsOption ? extensionsOption : {};
  const { domId, idAttrs, byId, qs, qsa } = createDomScope(rootEl, { scoped });

  let disposed = false;
  const globalCleanupFns = [];
  const addWindowListener = (type, fn, opts) => {
    window.addEventListener(type, fn, opts);
    globalCleanupFns.push(() => window.removeEventListener(type, fn, opts));
  };
  const addDocListener = (type, fn, opts) => {
    document.addEventListener(type, fn, opts);
    globalCleanupFns.push(() => document.removeEventListener(type, fn, opts));
  };

  if (Array.isArray(platformProfile.rootClasses) && platformProfile.rootClasses.length > 0) {
    rootEl.classList.add(...platformProfile.rootClasses);
  }
  const hasNativeSwitch = typeof HTMLInputElement !== "undefined" && "switch" in HTMLInputElement.prototype;
  const switchRoot = rootEl.closest?.('.ms-root') || rootEl;
  switchRoot.dataset.nativeSwitch = String(hasNativeSwitch);
  if (platformProfile.langTarget === 'document' && typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.nativeSwitch = String(hasNativeSwitch);
  }
  if (platformProfile.renderShell) {
    rootEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <span class="brand-dot" ${idAttrs("global-health-dot")} title="Status"></span>
          <h1 class="brand-title">Model Scheduler</h1>
          <span class="version-pill" ${idAttrs("plugin-version")}>v${esc(FALLBACK_VERSION)}</span>
        </div>
        <div class="topbar-actions">
          <button type="button" class="btn btn-ghost btn-sm" ${idAttrs("btn-top-update")}>Check Updates</button>
          <button type="button" class="btn btn-ghost btn-sm btn-refresh" ${idAttrs("btn-refresh-all")} data-refresh-key="all">Refresh</button>
        </div>
      </header>

      <nav class="tabbar" role="tablist" aria-label="Model Scheduler Navigation">
        <button type="button" class="tab-btn active" role="tab" ${idAttrs("tab-quotas")} aria-controls="${domId("panel-root")}" aria-selected="true" tabindex="0" data-tab="quotas">额度</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-routing")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="routing">路由</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-providers")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="providers">渠道与模型</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-keys")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="keys">密钥管理</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-clis")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="clis">CLI 环境</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-colab")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="colab" hidden>Colab</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-triggers")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="triggers">触发词</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-stats")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="stats">统计</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-backup")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="backup">配置备份</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-runs")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="runs">追踪与诊断</button>
        <button type="button" class="tab-btn" role="tab" ${idAttrs("tab-language")} aria-controls="${domId("panel-root")}" aria-selected="false" tabindex="-1" data-tab="language">语言/Language</button>
      </nav>

      <main class="workspace" ${idAttrs("panel-root")} role="tabpanel" aria-labelledby="${domId("tab-quotas")}">
        <div class="loading-box">正在连接 Model Scheduler 服务...</div>
      </main>

      <div ${idAttrs("toast")} class="toast" role="status" aria-live="polite"></div>
    </div>`;
  }


function resolveHostLang(rawLocale = '') {
  const candidate = pickFirstValidLocale(
    rawLocale,
    typeof hostBridge.getHostLocale === 'function' ? hostBridge.getHostLocale() : '',
    uiState?.latestHostLocale,
    typeof navigator !== 'undefined' ? navigator.language : '',
    typeof navigator !== 'undefined' ? navigator.languages : null,
  );
  return resolveUiLanguageFromLocale(candidate, DEFAULT_FALLBACK_LANGUAGE);
}

function readCachedLang() {
  try {
    const saved = window.localStorage?.getItem('model_scheduler_lang');
    if (saved === HOST_LANGUAGE_PREF || (saved && VALID_LANGUAGE_SET.has(saved))) return saved;
  } catch {
    // ignore storage access errors in sandboxed iframes
  }
  return HOST_LANGUAGE_PREF;
}

function writeCachedLang(lang) {
  try {
    window.localStorage?.setItem('model_scheduler_lang', lang);
  } catch {
    // ignore
  }
}

function readDismissedUpdateVersion() {
  try {
    return String(window.sessionStorage?.getItem(dismissedUpdateStorageKey) || '').trim();
  } catch {
    return '';
  }
}

function writeDismissedUpdateVersion(ver) {
  try {
    const clean = String(ver || '').trim();
    if (clean) window.sessionStorage?.setItem(dismissedUpdateStorageKey, clean);
    else window.sessionStorage?.removeItem(dismissedUpdateStorageKey);
  } catch {
    // ignore
  }
}

const initialLangPref = hostBridge.initialLang && (hostBridge.initialLang === HOST_LANGUAGE_PREF || VALID_LANGUAGE_SET.has(hostBridge.initialLang))
  ? hostBridge.initialLang
  : readCachedLang();

const uiState = {
  langPref: initialLangPref,
  lang: initialLangPref === HOST_LANGUAGE_PREF ? resolveUiLanguageFromLocale(
    pickFirstValidLocale(
      typeof hostBridge.getHostLocale === 'function' ? hostBridge.getHostLocale() : '',
      typeof navigator !== 'undefined' ? navigator.language : '',
      typeof navigator !== 'undefined' ? navigator.languages : null,
    ),
    DEFAULT_FALLBACK_LANGUAGE,
  ) : initialLangPref,
  tab: hostBridge.initialTab || 'quotas',
  selectedProvider: builtinProviderId,
  selectedKeyPool: null,
  providerPickerMode: null, // null | 'list' | 'form'
  providerPickerSearch: '',
  providerQuotaFilter: 'all',
  providerQuotaSearch: '',
  providerDraft: null, // { templateId, name, defaultBaseUrl, baseUrl, wireApi }
  modelSearch: '',
  diagnosticsText: '',
  selectedRunTaskKey: null,
  logsOpen: false,
  logsLoading: false,
  logsReqSeq: 0,
  logEntries: [],
  logFilterLevel: 'all',
  logFilterCategory: 'all',
  exportText: '',
  importText: '',
  importFeedback: null, // { ok: boolean, message: string }
  quotaLoading: false,
  opencodeQuotaLoading: false,
  colabQuotaLoading: false,
  colabOverviewLoading: false,
  colabAuthPollTimer: null,
  colabAuthPollInFlight: false,
  colabPollMode: null,
  colabAuthWatchUntilMs: 0,
  colabAuthWatchExpired: false,
  colabLastAutoCheckAtMs: 0,
  colabSessions: Array.isArray(hostBridge.initialColabOverview?.sessions) ? hostBridge.initialColabOverview.sessions : [],
  colabSessionsOk: Boolean(hostBridge.initialColabOverview?.ok),
  colabSessionsError: '',
  colabSessionsErrorCode: '',
  colabWhoami: hostBridge.initialColabOverview?.whoami || null,
  colabTelemetryTimer: null,
  colabCreating: false,
  colabCreateProgress: null,
  colabCreatePollTimer: null,
  colabActionBusy: null,
  confirmStopColabTarget: null,
  confirmStopAllColab: false,
  confirmLogoutColab: false,
  colabCreateDraft: {
    session: '',
    accelerator: 'CPU',
    highMem: false,
    autoFallback: false,
    fallbackChain: [],
    fallbackPolicy: { mode: 'attempts', maxAttempts: 1, maxDurationSec: 60, retryIntervalSec: 15 },
  },
  colabExecSession: '',
  colabExecCode: '',
  colabExecTimeoutSec: 120,
  colabExecRunning: false,
  colabExecResult: null,
  colabFilesSession: '',
  colabFilesPath: '/content',
  colabFilesEntries: [],
  colabFilesLoading: false,
  colabFilesError: '',
  confirmDeleteColabPath: null,
  colabSubTab: hostBridge.initialColabSubTab || 'runtime',
  colabPresetEditingId: hostBridge.initialEditPresetId || null,
  colabPresetDraft: null,
  stagePromptsDraft: null,
  stagePromptsExportText: '',
  stagePromptsImportOpen: false,
  stagePromptsImportMode: 'merge',
  stagePromptsImportText: '',
  scenarioPresetEditingId: null,
  scenarioPresetDraft: null,
  scenarioPresetExportText: '',
  scenarioPresetImportOpen: false,
  scenarioPresetImportMode: 'merge',
  scenarioPresetImportText: '',
  colabPresetExportText: '',
  colabPresetImportOpen: false,
  colabPresetImportText: '',
  colabPresetImportMode: 'merge',
  colabStopInspectByTarget: {},
  colabStopInspectingTarget: null,
  colabDriveStatus: null,
  colabDriveChecking: false,
  colabDriveReqSeq: 0,
  colabDriveLastCheckedAtMs: 0,
  colabDriveLastFocusCheckAtMs: 0,
  colabDriveAuthWatchTimer: null,
  colabDriveAuthWatchUntilMs: 0,
  colabDriveAuthWatchExpired: false,
  colabDrivePollMode: null,
  colabDriveUploadingPath: null,
  providerQuotaLoading: false,
  packyCatalog: null, // cached result of app_get_packy_catalog
  packyCatalogLoading: false,
  packyCatalogReqSeq: 0,
  packyCatalogLoadSeq: 0,
  cooldownClearReqSeq: 0,
  cooldownClearReqSeqByProvider: Object.create(null),
  cooldownClearCompletionSeq: 0,
  cooldownClearCompletedByProvider: Object.create(null),
  fetchModelsReqSeq: 0,
  editingSlot: null, // { stage, slotId } | null
  confirmUninstallCliId: null, // string | null
  dragging: false,
  inFlightMutations: 0,
  keyReordering: false,
  keyTesting: false,
  routingSaving: false,
  langSwitching: false,
  latestHostLocale: '',
  triggerMutating: false,
  newTriggerDraft: '',
  updateChecking: false,
  dismissedUpdateCallout: false,
  dismissedUpdateVersion: readDismissedUpdateVersion(),
  cancellingRun: false,
  selectedModelsDraft: {},
  pendingRenderAfterDrag: false,
  connected: false,
  allRefreshing: false,
  refreshCooldowns: { all: 0, agy: 0, opencode: 0, colab: 0, providers: 0, logs: 0 },
  refreshCooldownTimer: null,
  stateEpoch: 0,
  runsReqSeq: 0,
  keysReqSeq: 0,
  cliDetectReqSeq: 0,
  providerQuotaReqSeq: 0,
  agyQuotaReqSeq: 0,
  opencodeQuotaReqSeq: 0,
  colabQuotaReqSeq: 0,
  colabOverviewReqSeq: 0,
  colabFilesReqSeq: 0,
  lastChromeLang: '',
  pendingRenderAfterEdit: false,
  pendingToolResult: null,
  data: null,
  cliPollTimer: null,
  cliPollInFlight: false,
  cliPollErrors: 0,
  updatePollTimer: null,
  updatePollInFlight: false,
  updatePollErrors: 0,
  activeRunTimer: null,
  activeRunInFlight: false,
  activeRunErrors: 0,
};

const tr = (key, vars) => t(uiState.lang, key, vars);

const REFRESH_BTN_CONFIG = {
  'btn-refresh-all': {
    key: 'all',
    idleKey: 'topRefresh',
    loadingKey: 'refreshing',
  },
  'btn-refresh-quota': {
    key: 'agy',
    idleKey: 'refreshQuota',
    loadingKey: 'refreshingQuota',
  },
  'btn-refresh-opencode-quota': {
    key: 'opencode',
    idleKey: 'refreshQuota',
    loadingKey: 'refreshingQuota',
  },
  'btn-refresh-colab-quota': {
    key: 'colab',
    idleKey: 'refreshQuota',
    loadingKey: 'refreshingQuota',
  },
  'btn-refresh-colab-tab': {
    key: 'colab',
    idleKey: 'topRefresh',
    loadingKey: 'refreshing',
  },
  'btn-refresh-provider-quotas': {
    key: 'providers',
    idleKey: 'queryBalance',
    loadingKey: 'queryingBalance',
  },
  'btn-check-pool-balance': {
    key: 'providers',
    idleKey: 'queryBalance',
    loadingKey: 'queryingBalance',
  },
  'btn-refresh-logs': {
    key: 'logs',
    idleKey: 'topRefresh',
    loadingKey: 'refreshing',
  },
};

function getRefreshCooldownMs(key, now = Date.now()) {
  const untilMs = uiState.refreshCooldowns?.[key] || 0;
  return getCooldownRemainingMs(untilMs, now);
}

function hasActiveRefreshCooldown(now = Date.now()) {
  return Object.keys(uiState.refreshCooldowns || {}).some((key) => getRefreshCooldownMs(key, now) > 0);
}

function stopRefreshCooldownTicker() {
  if (uiState.refreshCooldownTimer) clearInterval(uiState.refreshCooldownTimer);
  uiState.refreshCooldownTimer = null;
}

function ensureRefreshCooldownTicker() {
  if (disposed || uiState.refreshCooldownTimer) return;
  if (document.hidden || !hasActiveRefreshCooldown()) {
    patchRefreshButtons();
    return;
  }
  uiState.refreshCooldownTimer = setInterval(() => {
    if (document.hidden || !hasActiveRefreshCooldown()) {
      stopRefreshCooldownTicker();
      patchRefreshButtons();
      return;
    }
    patchRefreshButtons();
  }, REFRESH_COOLDOWN_TICK_MS);
}

function startRefreshCooldown(keys, durationMs = REFRESH_COOLDOWN_MS) {
  if (disposed) return;
  const list = Array.isArray(keys) ? keys : [keys];
  const now = Date.now();
  const untilMs = now + Math.max(0, Number(durationMs) || 0);
  for (const key of list) {
    if (!key) continue;
    const prevUntil = Number(uiState.refreshCooldowns[key] || 0);
    uiState.refreshCooldowns[key] = Math.max(prevUntil, untilMs);
  }
  patchRefreshButtons(now);
  ensureRefreshCooldownTicker();
}

function isRefreshLoadingForKey(key) {
  if (key === 'all') return uiState.allRefreshing === true;
  if (extensions?.isExtraRefreshLoading?.(key, uiState)) return true;
  if (key === 'agy') return uiState.quotaLoading === true;
  if (key === 'opencode') return uiState.opencodeQuotaLoading === true;
  if (key === 'colab') return uiState.colabQuotaLoading === true || uiState.colabOverviewLoading === true;
  if (key === 'providers') return uiState.providerQuotaLoading === true;
  if (key === 'logs') return uiState.logsLoading === true;
  return false;
}

function getRefreshButtonView({ id, key, unavailable = false, now = Date.now(), includeIconHtml = true }) {
  const cfg = (typeof extensions !== 'undefined' && extensions?.extraRefreshButtons?.[id]) || REFRESH_BTN_CONFIG[id] || {};
  const resolvedKey = key || cfg.key || '';
  const idleLabel = cfg.idleKey ? tr(cfg.idleKey) : tr('topRefresh');
  const loadingLabel = cfg.loadingKey ? tr(cfg.loadingKey) : tr('refreshing');
  return computeRefreshButtonView({
    loading: isRefreshLoadingForKey(resolvedKey),
    unavailable: Boolean(unavailable),
    remainingMs: getRefreshCooldownMs(resolvedKey, now),
    idleLabel,
    loadingLabel,
    includeIconHtml,
  });
}

function renderRefreshViewIcon(view) {
  if (view.kind === 'loading') return renderRefreshIconSvg({ spinning: true });
  if (view.kind === 'cooling') {
    return renderCooldownRingSvgFromState({
      circumference: view.circumference,
      dashOffset: view.dashOffset,
      seconds: view.seconds,
    });
  }
  return renderRefreshIconSvg({ spinning: false });
}

function renderRefreshButtonMarkup({ id, key, className = '', unavailable = false }) {
  const cfg = (typeof extensions !== 'undefined' && extensions?.extraRefreshButtons?.[id]) || REFRESH_BTN_CONFIG[id] || {};
  const resolvedKey = key || cfg.key || '';
  const view = getRefreshButtonView({ id, key: resolvedKey, unavailable });
  const classes = ['btn', 'btn-sm', 'btn-refresh', className, view.cooling ? 'is-cooling' : '']
    .filter(Boolean)
    .join(' ');
  const attrs = [
    'type="button"',
    `class="${classes}"`,
    `${idAttrs(id)}`,
    `data-refresh-key="${resolvedKey}"`,
    `data-refresh-state="${view.kind}"`,
    unavailable ? 'data-refresh-unavailable="1"' : '',
    view.disabled ? 'disabled' : '',
    view.ariaDisabled ? 'aria-disabled="true"' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `<button ${attrs}>${view.iconHtml}<span class="refresh-label">${esc(view.label)}</span></button>`;
}

function patchRefreshButtons(now = Date.now()) {
  if (disposed) return;
  qsa('[data-refresh-key]').forEach((btn) => {
    const id = btn.dataset.id || btn.id || '';
    const cfg = (typeof extensions !== 'undefined' && extensions?.extraRefreshButtons?.[id]) || REFRESH_BTN_CONFIG[id] || {};
    const key = btn.dataset.refreshKey || cfg.key || '';
    if (!key) return;
    const unavailable = btn.dataset.refreshUnavailable === '1';
    const view = getRefreshButtonView({ id, key, unavailable, now, includeIconHtml: false });
    btn.disabled = view.disabled;
    btn.classList.toggle('is-cooling', view.cooling);
    if (view.ariaDisabled) btn.setAttribute('aria-disabled', 'true');
    else btn.removeAttribute('aria-disabled');
    const sig = `${view.kind}|${view.disabled ? '1' : '0'}|${view.cooling ? '1' : '0'}|${view.ariaDisabled ? '1' : '0'}|${view.label}|${view.kind === 'cooling' ? `${view.dashOffset}:${view.seconds}` : ''}`;
    if (view.kind === 'cooling' && btn.dataset.refreshState === 'cooling') {
      const fg = btn.querySelector('.cooldown-ring-fg');
      const num = btn.querySelector('.cooldown-ring-num');
      const labelEl = btn.querySelector('.refresh-label');
      if (fg && num) {
        fg.setAttribute('stroke-dashoffset', String(view.dashOffset));
        num.textContent = String(view.seconds);
        if (labelEl && labelEl.textContent !== view.label) labelEl.textContent = view.label;
        btn.dataset.refreshSig = sig;
        return;
      }
    }
    if (btn.dataset.refreshSig !== sig || btn.dataset.refreshState !== view.kind) {
      btn.dataset.refreshState = view.kind;
      btn.dataset.refreshSig = sig;
      btn.innerHTML = `${renderRefreshViewIcon(view)}<span class="refresh-label">${esc(view.label)}</span>`;
    }
  });
}

const panelRoot = byId('panel-root');
const toastEl = byId('toast');
const versionEl = byId('plugin-version');
const healthDotEl = byId('global-health-dot');
const topUpdateBtn = byId('btn-top-update');
const topRefreshBtn = byId('btn-refresh-all');

let toastTimer = null;
function showToast(msg) {
  if (disposed) return;
  toastEl.textContent = translateServerMessage(uiState.lang, msg);
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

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

function selectCopyShortcutToast() {
  const raw = tr('toastSelectCopy');
  const isMac = /mac|iphone|ipad/iu.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '');
  return isMac ? raw.replace(/Ctrl\+C/gu, '⌘C') : raw;
}

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position: fixed; left: -9999px; opacity: 0;';
  const prevActive = document.activeElement;
  document.body.appendChild(ta);
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
  } catch {
    return false;
  } finally {
    ta.remove();
    if (prevActive && typeof prevActive.focus === 'function') {
      try {
        prevActive.focus({ preventScroll: true });
      } catch {
        // Ignore focus restore failures
      }
    }
  }
}

function resolveCopyBaseUrlTarget(input) {
  return (input?.value || '').trim() || (input?.dataset?.defaultUrl || '').trim();
}

async function copyConversationId(convId) {
  const id = String(convId ?? '').trim();
  if (!id) return;
  const ok = await copyTextToClipboard(id);
  if (ok) showToast(tr('toastConvIdCopied'));
  else showToast(tr('actionFailed'));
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

function formatLocalTimestamp(ts, fallbackTs = '') {
  const candidates = [ts, fallbackTs];
  for (const val of candidates) {
    if (!val) continue;
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString(getHtmlLang(uiState.lang));
    }
  }
  return '';
}

function formatQuotaGroupName(name) {
  return String(name ?? '').trim().replace(/\bmodels\b/giu, 'Models');
}

function syncLangFromConfig(config) {
  const cfgLang = config?.uiLanguage;
  if (cfgLang === HOST_LANGUAGE_PREF) {
    uiState.langPref = HOST_LANGUAGE_PREF;
    uiState.lang = resolveHostLang();
    writeCachedLang(HOST_LANGUAGE_PREF);
  } else if (cfgLang && VALID_LANGUAGE_SET.has(cfgLang)) {
    uiState.langPref = cfgLang;
    uiState.lang = cfgLang;
    writeCachedLang(cfgLang);
  }
}

function syncStaticChrome({ force = false } = {}) {
  if (!force && uiState.lastChromeLang === uiState.lang) {
    if (!uiState.data) {
      const loadBox = panelRoot?.querySelector('.loading-box');
      if (loadBox && !loadBox.querySelector('button')) loadBox.textContent = tr('loadingState');
    }
    return;
  }
  uiState.lastChromeLang = uiState.lang;
  if (platformProfile.langTarget === 'document' && typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = getHtmlLang(uiState.lang);
  } else {
    rootEl.lang = getHtmlLang(uiState.lang);
  }
  if (healthDotEl) healthDotEl.title = tr('healthTitle');
  patchRefreshButtons();
  const tabbarEl = qs('.tabbar');
  if (tabbarEl) tabbarEl.setAttribute('aria-label', tr('tabNavLabel'));

  const tabLabels = {
    quotas: tr('tabQuotas'),
    routing: tr('tabRouting'),
    providers: tr('tabProviders'),
    keys: tr('tabKeys'),
    clis: tr('tabClis'),
    colab: tr('tabColab'),
    triggers: tr('tabTriggers'),
    stats: tr('tabStats'),
    backup: tr('tabBackup'),
    runs: tr('tabRuns'),
    language: tr('tabLanguage'),
  };
  qsa('.tab-btn').forEach((btn) => {
    const label = tabLabels[btn.dataset.tab];
    if (label) btn.textContent = label;
  });
  syncColabTabVisibility();
  if (!uiState.data) {
    const loadBox = panelRoot?.querySelector('.loading-box');
    if (loadBox && !loadBox.querySelector('button')) loadBox.textContent = tr('loadingState');
  }
}

function canSafeBackgroundRender(relevantTabs) {
  if (uiState.dragging || uiState.editingSlot || uiState.inFlightMutations > 0 || isEditingFormInput()) return false;
  return relevantTabs.includes(uiState.tab);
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

function deferOrRenderForTabs(relevantTabs) {
  if (canSafeBackgroundRender(relevantTabs)) {
    render({ preserveView: true });
    return;
  }
  if (relevantTabs.includes(uiState.tab)) {
    if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
    else if (uiState.editingSlot || uiState.inFlightMutations > 0 || isEditingFormInput()) {
      uiState.pendingRenderAfterEdit = true;
    }
  }
  patchRefreshButtons();
}

function renderAfterMutation(startTab, { preserveView = true } = {}) {
  const userNavigatedAndBusy =
    uiState.tab !== startTab &&
    (isEditingFormInput() || uiState.editingSlot || uiState.dragging);
  if (userNavigatedAndBusy) {
    if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
    else uiState.pendingRenderAfterEdit = true;
    return false;
  }
  render({ preserveView: uiState.tab !== startTab ? true : preserveView });
  return true;
}

async function fetchProviderQuotas({
  providerId = '',
  forceRefresh = false,
  silent = true,
  suppressRender = false,
  startCooldownOnFinish = !silent,
  onDone = null,
} = {}) {
  if (uiState.providerQuotaLoading && !forceRefresh) return false;
  const hasPayg = Object.values(uiState.data?.config?.providers || {}).some((p) => p && p.kind === 'payg' && p.enabled);
  if (!hasPayg && !providerId) return false;
  const relevantTabs = ['quotas', 'keys'];
  const mySeq = (uiState.providerQuotaReqSeq = (uiState.providerQuotaReqSeq || 0) + 1);
  uiState.providerQuotaLoading = true;
  if (suppressRender) patchRefreshButtons();
  else if (canSafeBackgroundRender(relevantTabs)) render({ preserveView: true });
  else patchRefreshButtons();
  const epoch = uiState.stateEpoch;
  let updated = false;
  let stale = false;
  let clearedLoading = false;
  try {
    const args = providerId ? { providerId, forceRefresh } : { forceRefresh };
    const res = await callTool('app_refresh_provider_quotas', args);
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.providerQuotaReqSeq) {
      stale = true;
      return false;
    }
    if (uiState.data && res.keys) uiState.data.keys = res.keys;
    if (uiState.data && res.config) uiState.data.config = res.config;
    if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
    if (uiState.data && res.providerQuotas) {
      uiState.data.providerQuotas = res.providerQuotas;
      const targetIds = providerId
        ? [providerId]
        : Object.values(uiState.data?.config?.providers || {})
            .filter(
              (p) =>
                p &&
                p.kind === 'payg' &&
                p.enabled &&
                uiState.data?.keys &&
                Object.hasOwn(uiState.data.keys, p.id) &&
                Array.isArray(uiState.data.keys[p.id]) &&
                uiState.data.keys[p.id].some((k) => k && typeof k === 'object'),
            )
            .map((p) => p.id);
      const checkedIds = targetIds.length > 0 ? targetIds : Object.keys(res.providerQuotas);
      if (forceRefresh && Array.isArray(res.refreshedProviderIds)) {
        const refreshedSet = new Set(res.refreshedProviderIds);
        updated = checkedIds.some((id) => refreshedSet.has(id));
      } else {
        updated = checkedIds.some((id) => Object.hasOwn(res.providerQuotas, id) && Boolean(res.providerQuotas[id]?.ok));
      }
    }
    if (!silent) {
      if (forceRefresh && !updated && res.refreshError) {
        const mappedMsg =
          typeof translateServerMessage === 'function'
            ? translateServerMessage(uiState.lang, res.refreshError)
            : res.refreshError;
        showToast(mappedMsg);
      } else {
        showToast(updated ? tr('toastBalanceRefreshed') : tr('toastQuotaChecked'));
      }
    }
  } catch (e) {
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.providerQuotaReqSeq) {
      stale = true;
      return false;
    }
    if (!silent) showToast(e?.message || tr('actionFailed'));
  } finally {
    if (mySeq === uiState.providerQuotaReqSeq) {
      uiState.providerQuotaLoading = false;
      clearedLoading = true;
    }
    if (!stale && updated && forceRefresh && startCooldownOnFinish) startRefreshCooldown('providers');
    if (!suppressRender && (!stale || (clearedLoading && relevantTabs.includes(uiState.tab)))) {
      deferOrRenderForTabs(relevantTabs);
    } else {
      patchRefreshButtons();
    }
    if (!stale && typeof onDone === 'function') onDone('providers', updated);
  }
  return updated;
}

async function fetchAgyQuota({
  forceRefresh = false,
  silent = true,
  suppressRender = false,
  startCooldownOnFinish = !silent,
  onDone = null,
} = {}) {
  if (!uiState.data?.clis?.agy?.installed || (uiState.quotaLoading && !forceRefresh)) return false;
  const relevantTabs = ['quotas', 'routing'];
  const mySeq = (uiState.agyQuotaReqSeq = (uiState.agyQuotaReqSeq || 0) + 1);
  uiState.quotaLoading = true;
  if (suppressRender) patchRefreshButtons();
  else if (canSafeBackgroundRender(relevantTabs)) render({ preserveView: true });
  else patchRefreshButtons();
  const epoch = uiState.stateEpoch;
  const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
  let updated = false;
  let stale = false;
  let clearedLoading = false;
  try {
    const res = await callTool('app_refresh_agy_quota', { forceRefresh });
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.agyQuotaReqSeq) {
      stale = true;
      return false;
    }
    if (uiState.data) {
      uiState.data.agyQuota = res.agyQuota;
      if (res.cooldowns) {
        uiState.data.cooldowns = filterStaleIncomingCooldowns(res.cooldowns, epoch, startCooldownCompletionSeq);
      }
      const failedCachedRefresh = forceRefresh && res.fetchedFresh === false && Boolean(res.refreshError);
      updated = Boolean(res.agyQuota?.ok) && !failedCachedRefresh;
    }
    if (!silent) {
      if (forceRefresh && !updated && res.refreshError) {
        showToast(res.refreshError);
      } else {
        showToast(updated ? tr('toastQuotaRefreshed') : tr('toastQuotaChecked'));
      }
    }
  } catch (e) {
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.agyQuotaReqSeq) {
      stale = true;
      return false;
    }
    if (!silent) showToast(e?.message || tr('actionFailed'));
  } finally {
    if (mySeq === uiState.agyQuotaReqSeq) {
      uiState.quotaLoading = false;
      clearedLoading = true;
    }
    if (!stale && updated && forceRefresh && startCooldownOnFinish) startRefreshCooldown('agy');
    if (!suppressRender && (!stale || (clearedLoading && relevantTabs.includes(uiState.tab)))) {
      deferOrRenderForTabs(relevantTabs);
    } else {
      patchRefreshButtons();
    }
    if (!stale && typeof onDone === 'function') onDone('agy', updated);
  }
  return updated;
}

async function fetchOpencodeQuota({
  forceRefresh = false,
  silent = true,
  suppressRender = false,
  startCooldownOnFinish = !silent,
  onDone = null,
} = {}) {
  if (uiState.opencodeQuotaLoading && !forceRefresh) return false;
  const hasOpencode = Object.values(uiState.data?.config?.providers || {}).some(
    (p) => p && p.cli === 'opencode' && p.enabled,
  );
  if (!hasOpencode) return false;
  const relevantTabs = ['quotas', 'routing'];
  const mySeq = (uiState.opencodeQuotaReqSeq = (uiState.opencodeQuotaReqSeq || 0) + 1);
  uiState.opencodeQuotaLoading = true;
  if (suppressRender) patchRefreshButtons();
  else if (canSafeBackgroundRender(relevantTabs)) render({ preserveView: true });
  else patchRefreshButtons();
  const epoch = uiState.stateEpoch;
  const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
  let updated = false;
  let stale = false;
  let clearedLoading = false;
  try {
    const res = await callTool('app_refresh_opencode_quota', { forceRefresh });
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.opencodeQuotaReqSeq) {
      stale = true;
      return false;
    }
    if (uiState.data) {
      uiState.data.opencodeQuota = res.opencodeQuota;
      if (res.cooldowns) {
        uiState.data.cooldowns = filterStaleIncomingCooldowns(res.cooldowns, epoch, startCooldownCompletionSeq);
      }
      const failedCachedRefresh = forceRefresh && res.fetchedFresh === false && Boolean(res.refreshError);
      updated = Boolean(res.opencodeQuota?.ok) && !failedCachedRefresh;
    }
    if (!silent) {
      if (forceRefresh && !updated && res.refreshError) {
        showToast(res.refreshError);
      } else {
        showToast(updated ? tr('toastOpencodeQuotaRefreshed') : tr('toastQuotaChecked'));
      }
    }
  } catch (e) {
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.opencodeQuotaReqSeq) {
      stale = true;
      return false;
    }
    if (!silent) showToast(e?.message || tr('actionFailed'));
  } finally {
    if (mySeq === uiState.opencodeQuotaReqSeq) {
      uiState.opencodeQuotaLoading = false;
      clearedLoading = true;
    }
    if (!stale && updated && forceRefresh && startCooldownOnFinish) startRefreshCooldown('opencode');
    if (!suppressRender && (!stale || (clearedLoading && relevantTabs.includes(uiState.tab)))) {
      deferOrRenderForTabs(relevantTabs);
    } else {
      patchRefreshButtons();
    }
    if (!stale && typeof onDone === 'function') onDone('opencode', updated);
  }
  return updated;
}

async function fetchColabQuota({
  forceRefresh = false,
  silent = true,
  suppressRender = false,
  startCooldownOnFinish = !silent,
  onDone = null,
} = {}) {
  if (uiState.colabQuotaLoading && !forceRefresh) return false;
  const colabEnabled = Boolean(uiState.data?.config?.colabMonitor?.enabled);
  const colabInstalled = Boolean(uiState.data?.clis?.colab?.installed);
  if (!colabEnabled || !colabInstalled) return false;
  const relevantTabs = ['quotas'];
  const mySeq = (uiState.colabQuotaReqSeq = (uiState.colabQuotaReqSeq || 0) + 1);
  uiState.colabQuotaLoading = true;
  if (suppressRender) patchRefreshButtons();
  else if (canSafeBackgroundRender(relevantTabs)) render({ preserveView: true });
  else patchRefreshButtons();
  const epoch = uiState.stateEpoch;
  let updated = false;
  let stale = false;
  let clearedLoading = false;
  try {
    const res = await callTool('app_refresh_colab_quota', { forceRefresh });
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.colabQuotaReqSeq) {
      stale = true;
      return false;
    }
    if (uiState.data) {
      if (res.colabCli && uiState.data.clis) {
        uiState.data.clis.colab = res.colabCli;
      }
      uiState.data.colabQuota = res.colabQuota;
      const failedCachedRefresh = forceRefresh && res.fetchedFresh === false && Boolean(res.refreshError);
      updated = Boolean(res.colabQuota?.ok) && !failedCachedRefresh;
      if (Array.isArray(res.autoStoppedSessions) && res.autoStoppedSessions.length > 0) {
        showToast(tr('toastColabIdleAutoStopped', { names: res.autoStoppedSessions.join(', ') }));
      }
      if (res.colabQuota?.ok) {
        uiState.colabAuthWatchUntilMs = 0;
        uiState.colabAuthWatchExpired = false;
        stopColabAuthPolling();
      } else if (!silent && !updated && COLAB_AUTH_WAIT_ERROR_CODES.has(res.colabQuota?.errorCode)) {
        armColabAuthWatch();
      }
    }
    if (!silent) {
      if (forceRefresh && !updated && res.refreshError) {
        const errCode = res.colabQuota?.errorCode;
        const msg =
          errCode === 'not_logged_in'
            ? tr('colabNotLoggedIn')
            : errCode === 'auth_failed'
              ? tr('colabAuthFailed')
              : errCode === 'keyring_error'
                ? tr('colabKeyringError')
                : translateServerMessage(uiState.lang, res.refreshError) || tr('balanceQueryFailed');
        showToast(msg);
      } else {
        showToast(updated ? tr('toastColabQuotaRefreshed') : tr('toastQuotaChecked'));
      }
    }
  } catch (e) {
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.colabQuotaReqSeq) {
      stale = true;
      return false;
    }
    if (!silent) showToast(e?.message || tr('actionFailed'));
  } finally {
    if (mySeq === uiState.colabQuotaReqSeq) {
      uiState.colabQuotaLoading = false;
      clearedLoading = true;
    }
    if (!stale && updated && forceRefresh && startCooldownOnFinish) startRefreshCooldown('colab');
    if (!suppressRender && (!stale || (clearedLoading && relevantTabs.includes(uiState.tab)))) {
      deferOrRenderForTabs(relevantTabs);
    } else {
      patchRefreshButtons();
    }
    if (!stale && typeof onDone === 'function') onDone('colab', updated);
  }
  return updated;
}

const COLAB_AUTH_WAIT_ERROR_CODES = new Set(['not_logged_in', 'auth_failed', 'keyring_error']);
const COLAB_FAST_AUTH_POLL_CODES = new Set(['not_logged_in', 'keyring_error']);
const COLAB_AUTH_POLL_INTERVAL_MS = 3000;
const COLAB_LIVE_SYNC_INTERVAL_MS = 120_000;
const COLAB_AUTH_WATCH_WINDOW_MS = 3 * 60 * 1000;
const COLAB_FOCUS_REFRESH_MIN_GAP_MS = 10_000;
const COLAB_TELEMETRY_TICK_MS = 15_000;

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

function computeLiveColabSessionTelemetry(session, colabQuota, activeCount, nowMs = Date.now()) {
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

function stopColabTelemetryTick() {
  if (uiState.colabTelemetryTimer) {
    clearInterval(uiState.colabTelemetryTimer);
    uiState.colabTelemetryTimer = null;
  }
}

function patchColabSessionTelemetryDom() {
  if (!panelRoot || uiState.tab !== 'colab' || uiState.colabSubTab !== 'runtime') return;
  const sessions = Array.isArray(uiState.colabSessions) ? uiState.colabSessions : [];
  if (sessions.length === 0) return;
  const activeCount = sessions.length;
  const colabQuota = uiState.data?.colabQuota || null;
  const nowMs = Date.now();
  const byKey = new Map();
  for (const s of sessions) {
    const key = String(s?.endpoint || s?.name || '').trim();
    if (key) byKey.set(key, s);
  }
  panelRoot.querySelectorAll('[data-colab-uptime]').forEach((el) => {
    const s = byKey.get(el.dataset.colabUptime);
    if (!s) return;
    const t = computeLiveColabSessionTelemetry(s, colabQuota, activeCount, nowMs);
    el.textContent = t.uptimeText;
    if (t.uptimeTip) el.title = t.uptimeTip;
  });
  panelRoot.querySelectorAll('[data-colab-used-cu]').forEach((el) => {
    const s = byKey.get(el.dataset.colabUsedCu);
    if (!s) return;
    const t = computeLiveColabSessionTelemetry(s, colabQuota, activeCount, nowMs);
    el.textContent = t.usedText;
    el.classList.remove('is-est', 'is-zero', 'is-muted');
    el.classList.add(t.usedCls);
    if (t.usedTip) el.title = t.usedTip;
    else el.removeAttribute('title');
  });
}

function ensureColabTelemetryTick() {
  if (disposed) {
    stopColabTelemetryTick();
    return;
  }
  const canTick = Boolean(
    !document.hidden &&
      uiState.data &&
      uiState.tab === 'colab' &&
      uiState.colabSubTab === 'runtime' &&
      Array.isArray(uiState.colabSessions) &&
      uiState.colabSessions.length > 0,
  );
  if (!canTick) {
    stopColabTelemetryTick();
    return;
  }
  if (!uiState.colabTelemetryTimer) {
    uiState.colabTelemetryTimer = setInterval(() => {
      if (
        document.hidden ||
        !uiState.data ||
        uiState.tab !== 'colab' ||
        uiState.colabSubTab !== 'runtime' ||
        !Array.isArray(uiState.colabSessions) ||
        uiState.colabSessions.length === 0
      ) {
        stopColabTelemetryTick();
        return;
      }
      patchColabSessionTelemetryDom();
    }, COLAB_TELEMETRY_TICK_MS);
  }
}

function hydrateColabOverviewFromState(fresh) {
  const cached = fresh?.colabOverview;
  if (!cached || typeof cached !== 'object') return;
  if (Array.isArray(cached.sessions) && (cached.sessions.length > 0 || cached.ok) && !uiState.colabSessionsOk && uiState.colabSessions.length === 0) {
    uiState.colabSessions = cached.sessions;
    uiState.colabSessionsOk = Boolean(cached.ok);
    const named = uiState.colabSessions.filter((s) => s && !s.isOrphan && s.name);
    if (named.length > 0) {
      if (!named.some((s) => s.name === uiState.colabExecSession)) uiState.colabExecSession = named[0].name;
      if (!named.some((s) => s.name === uiState.colabFilesSession)) uiState.colabFilesSession = named[0].name;
    }
  }
  if (cached.whoami && !uiState.colabWhoami) {
    uiState.colabWhoami = cached.whoami;
  }
}

function isColabAwaitingAuth(data = uiState.data) {
  if (!data?.config?.colabMonitor?.enabled || !data?.clis?.colab?.installed) return false;
  const q = data.colabQuota;
  if (q && !q.ok && COLAB_AUTH_WAIT_ERROR_CODES.has(q.errorCode)) return true;
  if (uiState.tab === 'colab' && !uiState.colabSessionsOk && COLAB_AUTH_WAIT_ERROR_CODES.has(uiState.colabSessionsErrorCode)) {
    return true;
  }
  return false;
}

function isColabFastAuthPolling(data = uiState.data) {
  if (!data?.config?.colabMonitor?.enabled || !data?.clis?.colab?.installed) return false;
  const q = data.colabQuota;
  if (q && !q.ok && COLAB_FAST_AUTH_POLL_CODES.has(q.errorCode)) return true;
  if (uiState.tab === 'colab' && !uiState.colabSessionsOk && COLAB_FAST_AUTH_POLL_CODES.has(uiState.colabSessionsErrorCode)) {
    return true;
  }
  return false;
}

function stopColabAuthPolling() {
  if (uiState.colabAuthPollTimer) {
    clearInterval(uiState.colabAuthPollTimer);
    uiState.colabAuthPollTimer = null;
  }
  uiState.colabPollMode = null;
}

function armColabAuthWatch(durationMs = COLAB_AUTH_WATCH_WINDOW_MS) {
  uiState.colabAuthWatchExpired = false;
  uiState.colabAuthWatchUntilMs = Math.max(uiState.colabAuthWatchUntilMs || 0, Date.now() + durationMs);
  ensureColabAuthPolling();
}

function clearColabSignedInState({ error = '', errorCode = '' } = {}) {
  uiState.colabWhoami = null;
  uiState.colabSessions = [];
  uiState.colabSessionsOk = false;
  uiState.colabSessionsError = error;
  uiState.colabSessionsErrorCode = errorCode;
  stopColabTelemetryTick();
  uiState.colabExecSession = '';
  uiState.colabExecResult = null;
  uiState.colabFilesSession = '';
  uiState.colabFilesEntries = [];
  uiState.colabFilesError = '';
  uiState.confirmStopColabTarget = null;
  uiState.confirmStopAllColab = false;
  uiState.confirmDeleteColabPath = null;
  uiState.colabStopInspectByTarget = {};
  uiState.colabStopInspectingTarget = null;
}

async function probeColabStatus({ forceRefresh = false, bypassBurstGuard = false } = {}) {
  if (
    document.hidden ||
    !uiState.data ||
    uiState.colabAuthPollInFlight ||
    uiState.colabQuotaLoading ||
    uiState.colabOverviewLoading
  ) {
    return false;
  }
  if (!uiState.data?.config?.colabMonitor?.enabled || !uiState.data?.clis?.colab?.installed) return false;
  uiState.colabAuthPollInFlight = true;
  const epoch = uiState.stateEpoch;
  const prevQuota = uiState.data?.colabQuota || null;
  const prevOk = Boolean(prevQuota?.ok);
  const prevErrorCode = prevOk ? '' : String(prevQuota?.errorCode || '');
  try {
    const res = await callTool('app_refresh_colab_quota', {
      forceRefresh: Boolean(forceRefresh || bypassBurstGuard),
      background: true,
      bypassBurstGuard: Boolean(bypassBurstGuard),
    });
    if (!uiState.data || epoch !== uiState.stateEpoch || uiState.colabQuotaLoading || uiState.colabOverviewLoading) {
      return false;
    }
    if (res?.colabCli && uiState.data.clis) {
      uiState.data.clis.colab = res.colabCli;
    }
    const nextQuota = res?.colabQuota || null;
    if (!nextQuota) return false;

    if (!prevOk && nextQuota.ok) {
      uiState.data.colabQuota = nextQuota;
      uiState.colabAuthWatchUntilMs = 0;
      uiState.colabAuthWatchExpired = false;
      ensureColabAuthPolling();
      showToast(tr('toastColabQuotaRefreshed'));
      if (uiState.tab === 'colab') {
        void fetchColabOverview({ forceRefresh: false, silent: true });
      } else {
        deferOrRenderForTabs(['quotas', 'colab']);
      }
      return true;
    }

    if (prevOk && !nextQuota.ok) {
      uiState.data.colabQuota = nextQuota;
      clearColabSignedInState({
        error: nextQuota.error || '',
        errorCode: nextQuota.errorCode || '',
      });
      deferOrRenderForTabs(['quotas', 'colab']);
      if (COLAB_AUTH_WAIT_ERROR_CODES.has(nextQuota.errorCode)) {
        armColabAuthWatch();
      } else {
        stopColabAuthPolling();
      }
      return true;
    }

    if (prevOk && nextQuota.ok) {
      const changed =
        nextQuota.balance !== prevQuota?.balance ||
        nextQuota.rateHourly !== prevQuota?.rateHourly ||
        nextQuota.assignmentsCount !== prevQuota?.assignmentsCount ||
        nextQuota.estimatedHoursRemaining !== prevQuota?.estimatedHoursRemaining;
      uiState.data.colabQuota = nextQuota;
      if (changed) {
        if (uiState.tab === 'colab' && nextQuota.assignmentsCount !== prevQuota?.assignmentsCount) {
          void fetchColabOverview({ forceRefresh: false, silent: true });
        } else {
          deferOrRenderForTabs(['quotas', 'colab']);
        }
      }
      return false;
    }

    const nextErrCode = String(nextQuota.errorCode || '');
    if (nextErrCode !== prevErrorCode) {
      uiState.data.colabQuota = nextQuota;
      deferOrRenderForTabs(['quotas', 'colab']);
    }
    if (!COLAB_AUTH_WAIT_ERROR_CODES.has(nextErrCode)) {
      stopColabAuthPolling();
    }
    return false;
  } catch {
    return false;
  } finally {
    uiState.colabAuthPollInFlight = false;
  }
}

async function probeColabAuthReady() {
  return probeColabStatus({ forceRefresh: true, bypassBurstGuard: false });
}

function ensureColabAuthPolling() {
  if (disposed) {
    stopColabAuthPolling();
    return;
  }
  const canPoll = Boolean(
    !document.hidden &&
      uiState.data &&
      ['quotas', 'colab'].includes(uiState.tab) &&
      uiState.data?.config?.colabMonitor?.enabled &&
      uiState.data?.clis?.colab?.installed,
  );
  if (!canPoll) {
    stopColabAuthPolling();
    return;
  }
  const desiredMode = isColabFastAuthPolling()
    ? 'auth'
    : uiState.tab === 'colab' && uiState.data?.colabQuota?.ok
      ? 'live'
      : null;
  if (!desiredMode) {
    stopColabAuthPolling();
    return;
  }
  if (desiredMode === 'auth') {
    if (uiState.colabAuthWatchUntilMs <= 0 && !uiState.colabAuthWatchExpired) {
      uiState.colabAuthWatchUntilMs = Date.now() + COLAB_AUTH_WATCH_WINDOW_MS;
    }
    if (Date.now() >= uiState.colabAuthWatchUntilMs) {
      uiState.colabAuthWatchExpired = true;
      stopColabAuthPolling();
      return;
    }
  } else {
    uiState.colabAuthWatchUntilMs = 0;
    uiState.colabAuthWatchExpired = false;
  }
  if (uiState.colabAuthPollTimer && uiState.colabPollMode !== desiredMode) {
    stopColabAuthPolling();
  }
  if (!uiState.colabAuthPollTimer) {
    const intervalMs =
      desiredMode === 'auth' ? COLAB_AUTH_POLL_INTERVAL_MS : COLAB_LIVE_SYNC_INTERVAL_MS;
    uiState.colabPollMode = desiredMode;
    uiState.colabAuthPollTimer = setInterval(() => {
      if (
        document.hidden ||
        !uiState.data ||
        !['quotas', 'colab'].includes(uiState.tab) ||
        !uiState.data?.config?.colabMonitor?.enabled ||
        !uiState.data?.clis?.colab?.installed
      ) {
        stopColabAuthPolling();
        return;
      }
      if (uiState.colabPollMode === 'auth') {
        if (!isColabFastAuthPolling()) {
          ensureColabAuthPolling();
          return;
        }
        if (Date.now() >= uiState.colabAuthWatchUntilMs) {
          uiState.colabAuthWatchExpired = true;
          stopColabAuthPolling();
          return;
        }
        void probeColabStatus({ forceRefresh: true, bypassBurstGuard: false });
        return;
      } else if (uiState.colabPollMode === 'live' && (uiState.tab !== 'colab' || !uiState.data?.colabQuota?.ok)) {
        ensureColabAuthPolling();
        return;
      }
      void probeColabStatus({ forceRefresh: false, bypassBurstGuard: false });
    }, intervalMs);
  }
}

function stopColabDriveAuthPolling({ resetWindow = false } = {}) {
  if (uiState.colabDriveAuthWatchTimer) {
    clearInterval(uiState.colabDriveAuthWatchTimer);
    uiState.colabDriveAuthWatchTimer = null;
  }
  uiState.colabDrivePollMode = null;
  if (resetWindow) {
    uiState.colabDriveAuthWatchUntilMs = 0;
  }
}

function ensureColabDriveAuthPolling() {
  if (disposed) {
    stopColabDriveAuthPolling({ resetWindow: false });
    return;
  }
  const enabled = Boolean(uiState.data?.config?.colabMonitor?.enabled);
  if (!enabled || !uiState.data || uiState.tab !== 'colab') {
    stopColabDriveAuthPolling({ resetWindow: true });
    return;
  }
  if (document.hidden) {
    stopColabDriveAuthPolling({ resetWindow: false });
    return;
  }
  const onFilesSubTab = uiState.colabSubTab === 'files';
  const hasActiveWatchWindow = uiState.colabDriveAuthWatchUntilMs > Date.now();
  if (!onFilesSubTab && !hasActiveWatchWindow) {
    stopColabDriveAuthPolling({ resetWindow: false });
    return;
  }
  const desiredMode = uiState.colabDriveStatus?.ok ? null : 'auth';
  if (!desiredMode) {
    stopColabDriveAuthPolling({ resetWindow: false });
    return;
  }
  if (desiredMode === 'auth') {
    if (uiState.colabDriveAuthWatchUntilMs <= 0 && !uiState.colabDriveAuthWatchExpired) {
      uiState.colabDriveAuthWatchUntilMs = Date.now() + COLAB_AUTH_WATCH_WINDOW_MS;
    }
    if (Date.now() >= uiState.colabDriveAuthWatchUntilMs) {
      uiState.colabDriveAuthWatchExpired = true;
      stopColabDriveAuthPolling({ resetWindow: false });
      return;
    }
  } else {
    uiState.colabDriveAuthWatchUntilMs = 0;
    uiState.colabDriveAuthWatchExpired = false;
  }
  if (uiState.colabDriveAuthWatchTimer && uiState.colabDrivePollMode !== desiredMode) {
    stopColabDriveAuthPolling({ resetWindow: false });
  }
  if (!uiState.colabDriveAuthWatchTimer) {
    const intervalMs = Math.max(COLAB_AUTH_POLL_INTERVAL_MS, 5000);
    uiState.colabDrivePollMode = desiredMode;
    uiState.colabDriveAuthWatchTimer = setInterval(() => {
      if (
        document.hidden ||
        !uiState.data ||
        uiState.tab !== 'colab' ||
        !uiState.data?.config?.colabMonitor?.enabled
      ) {
        stopColabDriveAuthPolling({ resetWindow: !document.hidden });
        return;
      }
      if (uiState.colabDrivePollMode === 'auth') {
        if (uiState.colabDriveStatus?.ok || Date.now() >= uiState.colabDriveAuthWatchUntilMs) {
          if (!uiState.colabDriveStatus?.ok) uiState.colabDriveAuthWatchExpired = true;
          ensureColabDriveAuthPolling();
          return;
        }
      }
      void fetchColabDriveStatus({ silent: true, forceRefresh: true });
    }, intervalMs);
  }
}

async function fetchColabDriveStatus({ silent = true, forceRefresh = false, quotaProject } = {}) {
  if (uiState.colabDriveChecking && silent) return false;
  const epoch = uiState.stateEpoch;
  const mySeq = (uiState.colabDriveReqSeq = (uiState.colabDriveReqSeq || 0) + 1);
  const inputVal =
    quotaProject !== undefined
      ? String(quotaProject || '').trim()
      : String(
          byId('colab-drive-quota-project')?.value ??
            uiState.data?.config?.colabMonitor?.driveDirectUpload?.quotaProject ??
            '',
        ).trim();
  uiState.colabDriveChecking = true;
  let statusChanged = false;
  if (!silent && uiState.tab === 'colab') render({ preserveView: true });
  try {
    const payload = {
      ...(inputVal ? { quotaProject: inputVal } : {}),
      ...(!silent || forceRefresh ? { forceRefresh: true } : {}),
    };
    const res = await callTool('app_colab_drive_status', payload);
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.colabDriveReqSeq) return false;
    const prev = uiState.colabDriveStatus;
    statusChanged =
      !prev ||
      prev.ok !== res?.ok ||
      prev.email !== res?.email ||
      prev.quotaProject !== res?.quotaProject ||
      prev.errorCode !== res?.errorCode;
    uiState.colabDriveStatus = res;
    uiState.colabDriveLastCheckedAtMs = Date.now();
    if (res?.ok) {
      uiState.colabDriveAuthWatchUntilMs = 0;
      uiState.colabDriveAuthWatchExpired = false;
    }
    ensureColabDriveAuthPolling();
    if (!silent) {
      showToast(res?.ok ? tr('toastColabDriveReady') : tr('toastColabDriveNotReady'));
    }
    return { ok: Boolean(res?.ok), changed: statusChanged };
  } catch (e) {
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.colabDriveReqSeq) return false;
    const prev = uiState.colabDriveStatus;
    const next = { ok: false, error: e?.message || '', errorCode: 'query_failed' };
    statusChanged = !prev || prev.ok !== false || prev.error !== next.error;
    uiState.colabDriveStatus = next;
    uiState.colabDriveLastCheckedAtMs = Date.now();
    ensureColabDriveAuthPolling();
    if (!silent) showToast(tr('toastColabDriveNotReady'));
    return { ok: false, changed: statusChanged };
  } finally {
    if (mySeq === uiState.colabDriveReqSeq) {
      uiState.colabDriveChecking = false;
      if (uiState.tab === 'colab') {
        if (!silent) {
          render({ preserveView: true });
        } else if (statusChanged) {
          deferOrRenderForTabs(['colab']);
        }
      }
    }
  }
}

function armColabDriveAuthWatch(durationMs = COLAB_AUTH_WATCH_WINDOW_MS) {
  if (!uiState.data?.config?.colabMonitor?.enabled) return;
  uiState.colabDriveAuthWatchExpired = false;
  uiState.colabDriveAuthWatchUntilMs = Date.now() + durationMs;
  ensureColabDriveAuthPolling();
}

function handleColabReturnFocus() {
  if (document.hidden || !uiState.data || !uiState.data?.config?.colabMonitor?.enabled) return;
  const now = Date.now();
  if (
    uiState.tab === 'colab' &&
    uiState.colabSubTab === 'files' &&
    now - (uiState.colabDriveLastFocusCheckAtMs || 0) >= COLAB_FOCUS_REFRESH_MIN_GAP_MS
  ) {
    uiState.colabDriveLastFocusCheckAtMs = now;
    const driveWatching = !uiState.colabDriveStatus?.ok && uiState.colabDriveAuthWatchUntilMs > now;
    if (!uiState.colabDriveStatus?.ok) {
      ensureColabDriveAuthPolling();
    }
    void fetchColabDriveStatus({ silent: true, forceRefresh: driveWatching });
  }
  const activeAuthWatch = isColabFastAuthPolling() && uiState.colabAuthWatchUntilMs > now;
  if (!['quotas', 'colab'].includes(uiState.tab) && !activeAuthWatch) return;
  if (now - (uiState.colabLastAutoCheckAtMs || 0) < COLAB_FOCUS_REFRESH_MIN_GAP_MS) return;
  if (!uiState.data?.clis?.colab?.installed) {
    uiState.colabLastAutoCheckAtMs = now;
    const epoch = uiState.stateEpoch;
    void callTool('app_cli_detect', { cliId: 'colab', checkLatest: false })
      .then((det) => {
        if (epoch !== uiState.stateEpoch || !uiState.data || !det?.clis?.colab?.installed) return;
        uiState.data.clis = det.clis;
        deferOrRenderForTabs(['clis', 'quotas', 'colab']);
        if (uiState.tab === 'colab') {
          void fetchColabOverview({ forceRefresh: false, silent: true });
        } else {
          void fetchColabQuota({ forceRefresh: false, silent: true });
        }
      })
      .catch(() => {});
    return;
  }
  if (activeAuthWatch) {
    uiState.colabLastAutoCheckAtMs = now;
    void probeColabStatus({ forceRefresh: true, bypassBurstGuard: true });
  } else if (uiState.data?.colabQuota?.ok || !uiState.data?.colabQuota) {
    uiState.colabLastAutoCheckAtMs = now;
    void probeColabStatus({ forceRefresh: false, bypassBurstGuard: false });
  } else if (uiState.tab === 'colab' && uiState.data?.colabQuota?.errorCode === 'not_logged_in') {
    uiState.colabLastAutoCheckAtMs = now;
    void probeColabStatus({ forceRefresh: true, bypassBurstGuard: false });
  }
}

// Host RPC concurrency budget.
// Keep in-flight requests conservatively <= 3 and prioritize interactive actions over background sync/polling.
const MAX_CONCURRENT_TOOL_CALLS = 3;
const BACKGROUND_TOOL_NAMES = new Set([
  'app_get_runs',
  'app_cli_job_status',
  'app_update_status',
  'app_refresh_agy_quota',
  'app_refresh_opencode_quota',
  'app_refresh_colab_quota',
  'app_colab_overview',
  'app_refresh_provider_quotas',
]);
const READONLY_QUERY_TOOL_NAMES = new Set([
  'app_get_state',
  'app_get_logs',
  'app_get_packy_catalog',
  'app_colab_ls',
  'app_colab_drive_status',
  'app_cli_detect',
  'app_check_update',
  'app_colab_create_status',
  'app_colab_exec_status',
]);
let activeToolCalls = 0;
const priorityToolQueue = [];
const backgroundToolQueue = [];

function drainToolCallQueue() {
  while (activeToolCalls < MAX_CONCURRENT_TOOL_CALLS) {
    const next = priorityToolQueue.shift() || backgroundToolQueue.shift();
    if (!next) break;
    activeToolCalls++;
    next.run().finally(() => {
      activeToolCalls--;
      drainToolCallQueue();
    });
  }
}

async function callTool(name, args = {}) {
  const isBackground = BACKGROUND_TOOL_NAMES.has(name) && (Boolean(args?.background) || !args?.forceRefresh);
  return new Promise((resolve, reject) => {
    const entry = {
      run: async () => {
        try {
          if (typeof hostBridge.callTool !== 'function') {
            throw new Error(tr('actionFailed'));
          }
          const res = await hostBridge.callTool(name, args);
          if (
            !BACKGROUND_TOOL_NAMES.has(name) &&
            !READONLY_QUERY_TOOL_NAMES.has(name) &&
            !res?.error &&
            res?.ok !== false
          ) {
            uiState.dirtyFormTab = null;
          }
          resolve(res ?? {});
        } catch (err) {
          reject(err);
        }
      },
    };
    if (isBackground) backgroundToolQueue.push(entry);
    else priorityToolQueue.push(entry);
    drainToolCallQueue();
  });
}

function normalizeStatePayload(raw) {
  return typeof hostBridge.normalizeStatePayload === 'function' ? hostBridge.normalizeStatePayload(raw) : raw;
}

function bumpStateEpoch() {
  uiState.runsReqSeq++;
  uiState.keysReqSeq++;
  uiState.logsReqSeq++;
  uiState.logsLoading = false;
  uiState.cliDetectReqSeq++;
  uiState.pendingToolResult = null;
  if (uiState.tab === 'runs' && typeof patchRefreshButtons === 'function') {
    patchRefreshButtons();
  }
  return ++uiState.stateEpoch;
}

async function runMutation(btn, fn, { configLockedAction = false } = {}) {
  if (btn && btn.disabled) return false;
  const epoch = bumpStateEpoch();
  uiState.pendingToolResult = null;
  uiState.pendingRenderAfterEdit = false;
  uiState.inFlightMutations++;
  if (btn) btn.disabled = true;
  try {
    await fn(epoch);
    if (epoch === uiState.stateEpoch) uiState.pendingToolResult = null;
    return true;
  } catch (e) {
    if (epoch !== uiState.stateEpoch) return false;
    showToast(e?.message || tr('actionFailed'));
    if (isConfigLockedError(e)) {
      await syncActiveRunsAfterLockError(e);
    }
    return false;
  } finally {
    uiState.inFlightMutations = Math.max(0, uiState.inFlightMutations - 1);
    const stayDisabled = configLockedAction && isConfigLockedByActiveRun();
    if (btn && btn.isConnected && !stayDisabled) {
      btn.disabled = false;
    }
    if (
      uiState.inFlightMutations === 0 &&
      (uiState.pendingRenderAfterEdit || uiState.pendingToolResult) &&
      !uiState.dragging &&
      !uiState.editingSlot &&
      !isEditingFormInput()
    ) {
      flushDeferredEditUpdates();
    }
  }
}

function translateUpdaterLog(rawLog) {
  const text = String(rawLog ?? '');
  if (!text) return text;
  const translateLines = (seg) =>
    seg
      .split(/(\r\n|[\r\n\u2028\u2029])/u)
      .map((part) => {
        if (/^(?:\r\n|[\r\n\u2028\u2029])$/u.test(part)) return part;
        const trimmed = part.trim();
        if (!trimmed) return part;
        return translateServerMessage(uiState.lang, trimmed);
      })
      .join('');
  const envMarker = '更新失败且回滚失败（已保留备份目录：';
  if (text.includes(envMarker)) {
    const startRe =
      /(^|\r\n|[\r\n\u2028\u2029])([^\S\r\n\u2028\u2029]*)((?:更新失败：|热更新异常：|Logger reconfiguration failed:\s*|Post-import log rotation failed:\s*|Trigger synchronization failed:\s*)?更新失败且回滚失败（已保留备份目录：)/gu;
    const sepRe = /\|\s*回滚错误：/gu;
    const sepOffsets = [];
    let sm;
    while ((sm = sepRe.exec(text)) !== null) {
      sepOffsets.push(sm.index);
    }
    const countRange = (hay, needle, from, to) => {
      let count = 0;
      let pos = from;
      while ((pos = hay.indexOf(needle, pos)) !== -1 && pos < to) {
        count++;
        pos += needle.length;
      }
      return count;
    };
    const accepted = [];
    let openCnt = 0;
    let sepCnt = 0;
    let sepCursor = 0;
    let lastOpenScanPos = 0;
    let m;
    while ((m = startRe.exec(text)) !== null) {
      const lineStart = m.index + m[1].length;
      const envStart = lineStart + m[2].length;
      if (accepted.length > 0) {
        if (lineStart > lastOpenScanPos) {
          openCnt += countRange(text, envMarker, lastOpenScanPos, lineStart);
          lastOpenScanPos = lineStart;
        }
        while (sepCursor < sepOffsets.length && sepOffsets[sepCursor] < lineStart) {
          sepCnt++;
          sepCursor++;
        }
        const remainingSeps = sepOffsets.length - sepCursor;
        const prevSliceEnd = text.slice(Math.max(accepted[accepted.length - 1].envStart, lineStart - 64), lineStart);
        const isNested =
          (openCnt > sepCnt && remainingSeps >= openCnt - sepCnt + 1) ||
          (/\|\s*回滚错误：\s*$/u.test(prevSliceEnd) && remainingSeps >= 1);
        if (isNested) {
          continue;
        }
      }
      accepted.push({ lineStart, envStart });
      openCnt = 0;
      sepCnt = 0;
      lastOpenScanPos = envStart;
      while (sepCursor < sepOffsets.length && sepOffsets[sepCursor] < envStart) {
        sepCursor++;
      }
    }
    if (accepted.length > 0) {
      let out = accepted[0].lineStart > 0 ? translateLines(text.slice(0, accepted[0].lineStart)) : '';
      for (let i = 0; i < accepted.length; i++) {
        const end = i + 1 < accepted.length ? accepted[i + 1].lineStart : text.length;
        const chunk = text.slice(accepted[i].lineStart, end);
        // Strip trailing full blank lines (including horizontal-ws-only blank lines) in O(N)
        let nlStart = chunk.length;
        while (nlStart > 0) {
          let p = nlStart;
          while (p > 0) {
            const ch = chunk[p - 1];
            if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
              p--;
            } else {
              break;
            }
          }
          if (p === nlStart) break;
          nlStart = p;
          let wsStart = nlStart;
          while (wsStart > 0) {
            const ch = chunk[wsStart - 1];
            if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') break;
            if (/\s/u.test(ch)) wsStart--;
            else break;
          }
          if (wsStart === 0 || chunk[wsStart - 1] === '\n' || chunk[wsStart - 1] === '\r' || chunk[wsStart - 1] === '\u2028' || chunk[wsStart - 1] === '\u2029') {
            nlStart = wsStart;
          } else {
            break;
          }
        }
        const body = chunk.slice(0, nlStart);
        const trailNl = chunk.slice(nlStart);
        out += translateServerMessage(uiState.lang, body) + trailNl;
      }
      return out;
    }
  }
  return translateLines(text);
}

function syncHeaderHealth({ withChrome = false } = {}) {
  if (withChrome) syncStaticChrome();
  if (!uiState.data) return;
  versionEl.textContent = `v${uiState.data.pluginVersion || FALLBACK_VERSION}`;
  const clis = Object.values(uiState.data.clis || {});
  const coreClis = clis.filter((c) => !c?.optional);
  const anyInstalled = coreClis.some((c) => c?.installed);
  const hasCooldown = Object.keys(uiState.data.cooldowns || {}).length > 0;
  healthDotEl.className = `brand-dot ${anyInstalled && !hasCooldown ? 'ok' : 'warn'}`;

  if (topUpdateBtn) {
    if (typeof extensions?.syncTopUpdateButton === 'function') {
      extensions.syncTopUpdateButton(topUpdateBtn, uiState, tr);
    } else {
      const chk = uiState.data.updaterStatus?.lastCheck;
      const job = uiState.data.updaterStatus?.job;
      if (job?.state === 'running') {
        topUpdateBtn.textContent = tr('topUpdating');
        topUpdateBtn.title = '';
        topUpdateBtn.className = 'btn btn-primary btn-sm';
      } else if (chk?.hasUpdate && chk.latestVersion) {
        topUpdateBtn.textContent = tr('topUpdateTo');
        topUpdateBtn.title = `v${chk.latestVersion}`;
        topUpdateBtn.className = 'btn btn-primary btn-sm';
      } else {
        topUpdateBtn.textContent = tr('topCheckUpdate');
        topUpdateBtn.title = '';
        topUpdateBtn.className = 'btn btn-ghost btn-sm';
      }
    }
  }
}

function isEditingFormInput() {
  const el = document.activeElement;
  if (!el || !panelRoot.contains(el)) return false;
  const tag = el.tagName;
  if (tag === 'INPUT') {
    const type = String(el.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file'].includes(type);
  }
  if (tag === 'SELECT') {
    const elId = el.dataset?.id || el.id;
    return elId !== 'log-filter-cat' && elId !== 'log-filter-level';
  }
  return tag === 'TEXTAREA';
}

async function refreshStateAfterUpdate() {
  const epoch = bumpStateEpoch();
  try {
    const fresh = await callTool('app_get_state', { refreshClis: false, includeStatic: true });
    if (epoch !== uiState.stateEpoch) return { ok: false, stale: true };
    uiState.selectedModelsDraft = {};
    uiState.data = normalizeStatePayload(fresh);
    hydrateColabOverviewFromState(uiState.data);
    syncLangFromConfig(uiState.data?.config);
    if (uiState.dragging) {
      uiState.pendingRenderAfterDrag = true;
      syncHeaderHealth({ withChrome: true });
    } else if (uiState.inFlightMutations > 0 || uiState.editingSlot || isEditingFormInput()) {
      uiState.pendingRenderAfterEdit = true;
      syncHeaderHealth({ withChrome: true });
    } else {
      render({ preserveView: true });
    }
    return { ok: true };
  } catch (e) {
    if (epoch !== uiState.stateEpoch) return { ok: false, stale: true };
    return { ok: false, error: e?.message || tr('actionFailed') };
  }
}

async function openExternalUrl(url) {
  if (!url || !/^https:\/\//iu.test(url)) return;
  if (typeof hostBridge.openExternalUrl === 'function') {
    try {
      const opened = await hostBridge.openExternalUrl(url);
      if (opened) return;
    } catch {
      // Fall through to clipboard fallback
    }
  }
  const copied = await copyTextToClipboard(url);
  showToast(copied ? tr('toastRepoCopied', { url }) : url);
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

function ensureUpdatePolling() {
  if (disposed) return;
  const running = uiState.data?.updaterStatus?.job?.state === 'running';
  if (running && !document.hidden && !uiState.updatePollTimer) {
    uiState.updatePollErrors = 0;
    uiState.updatePollTimer = setInterval(async () => {
      if (uiState.updatePollInFlight || document.hidden) return;
      uiState.updatePollInFlight = true;
      const epoch = uiState.stateEpoch;
      try {
        const res = await callTool('app_update_status', {});
        if (!uiState.data || epoch !== uiState.stateEpoch) return;
        uiState.updatePollErrors = 0;
        if (res.updaterStatus && uiState.data) {
          const prevStatus = uiState.data.updaterStatus;
          const nextStatus = res.updaterStatus;
          const prevJob = prevStatus?.job;
          const nextJob = nextStatus?.job;
          uiState.data.updaterStatus = nextStatus;
          const canPatchLog =
            uiState.tab === 'runs' &&
            prevJob?.state === 'running' &&
            nextJob?.state === 'running' &&
            prevStatus?.lastCheck?.status === nextStatus?.lastCheck?.status &&
            prevStatus?.installChannel?.managed === nextStatus?.installChannel?.managed &&
            prevStatus?.installChannel?.mode === nextStatus?.installChannel?.mode;
          const updaterPre = canPatchLog
            ? panelRoot.querySelector('.log-pre[data-log-pre-id="updater-log"]')
            : null;
          if (updaterPre) {
            patchLogPreText(updaterPre, translateUpdaterLog(nextJob?.log || ''));
            syncHeaderHealth();
          } else if (
            uiState.tab === 'runs' &&
            !uiState.dragging &&
            uiState.inFlightMutations === 0 &&
            !isEditingFormInput()
          ) {
            render({ preserveView: true });
          } else {
            if (uiState.tab === 'runs') {
              if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
              else uiState.pendingRenderAfterEdit = true;
            }
            syncHeaderHealth();
          }
          const st = res.updaterStatus.job?.state;
          if (st !== 'running') {
            clearInterval(uiState.updatePollTimer);
            uiState.updatePollTimer = null;
            if (typeof extensions?.onUpdaterPollDone === 'function') {
              await extensions.onUpdaterPollDone(res.updaterStatus, { refreshStateAfterUpdate, showToast, tr });
            } else if (st === 'succeeded') {
              const refreshRes = await refreshStateAfterUpdate();
              if (refreshRes?.stale) return;
              if (refreshRes && refreshRes.ok === false) {
                showToast(refreshRes.error || tr('actionFailed'));
              } else {
                showToast(tr('toastUpdateReopenPanel'));
              }
            }
          }
        }
      } catch (err) {
        if (!uiState.data || epoch !== uiState.stateEpoch) return;
        uiState.updatePollErrors++;
        const handled = typeof extensions?.onUpdaterPollError === 'function'
          ? await extensions.onUpdaterPollError(err, uiState.updatePollErrors, { callTool, uiState, refreshStateAfterUpdate, showToast, tr, clearTimer: () => { clearInterval(uiState.updatePollTimer); uiState.updatePollTimer = null; } })
          : false;
        if (!handled && uiState.updatePollErrors >= (extensions?.updatePollMaxErrors || 3)) {
          clearInterval(uiState.updatePollTimer);
          uiState.updatePollTimer = null;
          showToast(err?.message || tr('actionFailed'));
        }
      } finally {
        uiState.updatePollInFlight = false;
      }
    }, 1500);
  } else if ((!running || document.hidden) && uiState.updatePollTimer) {
    clearInterval(uiState.updatePollTimer);
    uiState.updatePollTimer = null;
  }
}

function ensureCliJobPolling() {
  if (disposed) return;
  const clis = Object.values(uiState.data?.clis || {});
  const running = clis.some((c) => c?.installJob?.state === 'running');
  if (running && !document.hidden && !uiState.cliPollTimer) {
    uiState.cliPollErrors = 0;
    uiState.cliPollTimer = setInterval(async () => {
      if (uiState.cliPollInFlight || document.hidden) return;
      uiState.cliPollInFlight = true;
      const epoch = uiState.stateEpoch;
      try {
        const res = await callTool('app_cli_job_status', {});
        if (!uiState.data || epoch !== uiState.stateEpoch) return;
        uiState.cliPollErrors = 0;
        if (res.clis && uiState.data) {
          const prevClis = uiState.data.clis;
          const nextClis = res.clis;
          uiState.data.clis = nextClis;
          let patchedLogs = false;
          if (uiState.tab === 'clis' && hasCliStructureMatch(prevClis, nextClis)) {
            const logTargets = [];
            let allLogsPresent = true;
            for (const c of Object.values(nextClis)) {
              const logText = c?.installJob?.log || '';
              if (!logText) continue;
              const pre = panelRoot.querySelector(`.log-pre[data-log-pre-id="cli-log-${escapeAttrSelectorValue(c.id)}"]`);
              if (!pre) {
                allLogsPresent = false;
                break;
              }
              logTargets.push([pre, logText]);
            }
            if (allLogsPresent) {
              for (const [pre, logText] of logTargets) {
                patchLogPreText(pre, logText);
              }
              syncHeaderHealth();
              patchedLogs = true;
            }
          }
          const installedChanged = Object.keys({ ...(prevClis || {}), ...(nextClis || {}) }).some(
            (id) => Boolean(prevClis?.[id]?.installed) !== Boolean(nextClis?.[id]?.installed),
          );
          if (!patchedLogs) {
            const needsRender =
              uiState.tab === 'clis' ||
              (installedChanged && (uiState.tab === 'keys' || uiState.tab === 'quotas' || uiState.tab === 'routing' || uiState.tab === 'colab'));
            if (needsRender && !uiState.dragging && !uiState.editingSlot && uiState.inFlightMutations === 0 && !isEditingFormInput()) {
              render({ preserveView: true });
            } else {
              if (needsRender) {
                if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
                else uiState.pendingRenderAfterEdit = true;
              }
              syncHeaderHealth();
            }
          }
          if (
            !prevClis?.colab?.installed &&
            Boolean(nextClis?.colab?.installed) &&
            uiState.data?.config?.colabMonitor?.enabled
          ) {
            if (uiState.tab === 'colab') {
              void fetchColabOverview({ forceRefresh: true, silent: true });
            } else {
              void fetchColabQuota({ forceRefresh: true, silent: true });
            }
          }
          const stillRunning = Object.values(res.clis).some((c) => c?.installJob?.state === 'running');
          if (!stillRunning) {
            clearInterval(uiState.cliPollTimer);
            uiState.cliPollTimer = null;
          }
        }
      } catch (err) {
        if (!uiState.data || epoch !== uiState.stateEpoch) return;
        uiState.cliPollErrors++;
        if (uiState.cliPollErrors >= 3) {
          clearInterval(uiState.cliPollTimer);
          uiState.cliPollTimer = null;
          showToast(err?.message || tr('actionFailed'));
        }
      } finally {
        uiState.cliPollInFlight = false;
      }
    }, 1800);
  } else if ((!running || document.hidden) && uiState.cliPollTimer) {
    clearInterval(uiState.cliPollTimer);
    uiState.cliPollTimer = null;
  }
}

const LOCKED_CONFIG_TABS = new Set(['quotas', 'routing', 'providers', 'keys', 'clis', 'colab', 'backup']);

function getActiveRunsList(data = uiState.data) {
  if (!data) return [];
  if (Array.isArray(data.activeRuns)) return data.activeRuns.filter(Boolean);
  return data.activeRun ? [data.activeRun] : [];
}

function isConfigLockedByActiveRun(data = uiState.data) {
  return getActiveRunsList(data).length > 0;
}

function renderRunningLockBanner() {
  const count = getActiveRunsList().length;
  if (count <= 0) return '';
  return `<div class="running-lock-banner" role="status"><span>${esc(tr('runningLockBanner', { count }))}</span><button type="button" class="btn btn-sm" data-goto-tab="runs">${esc(tr('goToActiveRuns'))}</button></div>`;
}

function isConfigLockedError(err) {
  if (!err) return false;
  if (err.code === 'CONFIG_LOCKED_WHILE_RUNNING') return true;
  const raw = String(err.message ?? err);
  return (
    raw.includes('当前有任务运行中，暂不可修改相关配置') ||
    raw.includes(tr('errConfigLockedWhileRunning'))
  );
}

function flushDeferredDragUpdates() {
  if (uiState.pendingToolResult) {
    if (uiState.inFlightMutations > 0 || isEditingFormInput() || uiState.editingSlot) {
      uiState.pendingRenderAfterEdit = true;
      return;
    }
    const deferred = uiState.pendingToolResult;
    uiState.pendingToolResult = null;
    uiState.pendingRenderAfterDrag = false;
    applyIncomingToolResult(deferred);
    return;
  }
  if (uiState.pendingRenderAfterDrag) {
    uiState.pendingRenderAfterDrag = false;
    if (uiState.data && uiState.inFlightMutations === 0 && !isEditingFormInput() && !uiState.editingSlot) {
      render({ preserveView: true });
    } else if (uiState.data) {
      uiState.pendingRenderAfterEdit = true;
    }
  }
}

function filterStaleIncomingCooldowns(
  incomingCooldowns,
  reqEpoch,
  startCompletionSeq,
  explicitClearedProviderId = '',
) {
  const nextCooldowns = {};
  if (incomingCooldowns && typeof incomingCooldowns === 'object') {
    for (const key of Object.keys(incomingCooldowns)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      nextCooldowns[key] = incomingCooldowns[key];
    }
  }
  const clearedMap = uiState.cooldownClearCompletedByProvider || {};
  for (const key of Object.keys(nextCooldowns)) {
    if (
      explicitClearedProviderId &&
      (key === explicitClearedProviderId || key.startsWith(`${explicitClearedProviderId}:`))
    ) {
      delete nextCooldowns[key];
      continue;
    }
    for (const [clearedPid, entry] of Object.entries(clearedMap)) {
      if (
        entry &&
        entry.epoch === reqEpoch &&
        entry.completionSeq > startCompletionSeq &&
        (key === clearedPid || key.startsWith(`${clearedPid}:`))
      ) {
        delete nextCooldowns[key];
        break;
      }
    }
  }
  return nextCooldowns;
}

async function syncActiveRunsAfterLockError(err = null) {
  if (!uiState.data) return;
  if (Array.isArray(err?.activeRuns) && err.activeRuns.length > 0) {
    uiState.pendingToolResult = null;
    uiState.data.activeRuns = err.activeRuns.filter(Boolean);
    uiState.data.activeRun = uiState.data.activeRuns[0] ?? null;
    uiState.editingSlot = null;
    syncHeaderHealth();
    if (uiState.dragging) {
      uiState.pendingRenderAfterDrag = true;
    } else if (isEditingFormInput()) {
      uiState.pendingRenderAfterEdit = true;
    } else {
      render({ preserveView: true });
    }
    ensureActiveRunPolling();
  }
  const epoch = uiState.stateEpoch;
  const reqSeq = ++uiState.runsReqSeq;
  const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
  try {
    const fresh = await callTool('app_get_runs', {});
    if (!uiState.data || epoch !== uiState.stateEpoch || reqSeq !== uiState.runsReqSeq) return;
    uiState.pendingToolResult = null;
    uiState.data.activeRun = fresh.activeRun ?? null;
    uiState.data.activeRuns = Array.isArray(fresh.activeRuns)
      ? fresh.activeRuns.filter(Boolean)
      : fresh.activeRun
        ? [fresh.activeRun]
        : [];
    if (uiState.data.activeRuns.length > 0) {
      uiState.editingSlot = null;
    }
    if (fresh.runs) uiState.data.runs = fresh.runs;
    if (fresh.cooldowns) {
      uiState.data.cooldowns = filterStaleIncomingCooldowns(fresh.cooldowns, epoch, startCooldownCompletionSeq);
    }
    syncHeaderHealth();
    if (uiState.dragging) {
      uiState.pendingRenderAfterDrag = true;
    } else if (isEditingFormInput()) {
      uiState.pendingRenderAfterEdit = true;
    } else {
      render({ preserveView: true });
    }
    ensureActiveRunPolling();
  } catch {
    ensureActiveRunPolling();
  }
}

function getActiveRunBranches(ar) {
  return Array.isArray(ar?.branches)
    ? ar.branches.filter((b) => b && typeof b === 'object')
    : [];
}

function sameActiveRunBranches(a, b) {
  const prevBranches = getActiveRunBranches(a);
  const nextBranches = getActiveRunBranches(b);
  return (
    prevBranches.length === nextBranches.length &&
    prevBranches.every((pb, j) => {
      const nb = nextBranches[j];
      return (
        String(pb.providerId ?? '') === String(nb.providerId ?? '') &&
        String(pb.model ?? '') === String(nb.model ?? '')
      );
    })
  );
}

function getRunModeBadgeLabel(mode) {
  if (mode === 'parallel') return tr('runModeBadgeParallel');
  if (mode === 'race') return tr('runModeBadgeRace');
  if (mode === 'ensemble') return tr('runModeBadgeEnsemble');
  return '';
}

function ensureActiveRunPolling() {
  if (disposed) return;
  const activeList = getActiveRunsList();
  const shouldPollTab = uiState.tab === 'runs' || LOCKED_CONFIG_TABS.has(uiState.tab);
  const active = activeList.length > 0 && shouldPollTab && !document.hidden && !uiState.cancellingRun;
  if (active && !uiState.activeRunTimer) {
    uiState.activeRunErrors = 0;
    uiState.activeRunTimer = setInterval(async () => {
      const stillPollTab = uiState.tab === 'runs' || LOCKED_CONFIG_TABS.has(uiState.tab);
      if (uiState.activeRunInFlight || uiState.cancellingRun || !stillPollTab || document.hidden) return;
      uiState.activeRunInFlight = true;
      const epoch = uiState.stateEpoch;
      const reqSeq = ++uiState.runsReqSeq;
      const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
      try {
        const fresh = await callTool('app_get_runs', {});
        if (!uiState.data || epoch !== uiState.stateEpoch || reqSeq !== uiState.runsReqSeq) return;
        uiState.activeRunErrors = 0;
        {
          const prevList = getActiveRunsList(uiState.data);
          const nextList = Array.isArray(fresh.activeRuns)
            ? fresh.activeRuns.filter(Boolean)
            : fresh.activeRun
              ? [fresh.activeRun]
              : [];
          const prevRuns = uiState.data.runs || [];
          const nextRuns = fresh.runs ?? prevRuns;
          const prevCooldowns = uiState.data.cooldowns || {};
          const nextCooldowns = fresh.cooldowns
            ? filterStaleIncomingCooldowns(fresh.cooldowns, epoch, startCooldownCompletionSeq)
            : prevCooldowns;
          uiState.data.activeRun = fresh.activeRun ?? nextList[0] ?? null;
          uiState.data.activeRuns = nextList;
          if (fresh.runs) uiState.data.runs = fresh.runs;
          if (fresh.cooldowns) uiState.data.cooldowns = nextCooldowns;
          syncHeaderHealth();
          if (uiState.tab === 'runs') {
            const sameActiveRuns =
              prevList.length === nextList.length &&
              prevList.length > 0 &&
              prevList.every((p, i) => {
                const n = nextList[i];
                return (
                  n &&
                  p.id === n.id &&
                  p.stage === n.stage &&
                  p.providerId === n.providerId &&
                  p.model === n.model &&
                  p.mode === n.mode &&
                  sameActiveRunBranches(p, n)
                );
              });
            const sameRunsList =
              prevRuns.length === nextRuns.length && prevRuns[0]?.id === nextRuns[0]?.id;
            let patchedAll = false;
            if (
              sameActiveRuns &&
              sameRunsList &&
              hasSameObjectKeys(prevCooldowns, nextCooldowns)
            ) {
              patchedAll = nextList.every((item) => {
                const el = panelRoot.querySelector(`[data-active-run-elapsed="${escapeAttrSelectorValue(item.id)}"]`);
                if (!el) return false;
                el.textContent = tr('activeRunElapsed', { dur: formatDuration(item.elapsedMs) });
                return true;
              });
            }
            if (!patchedAll) {
              if (uiState.dragging) {
                uiState.pendingRenderAfterDrag = true;
              } else if (uiState.inFlightMutations === 0 && !isEditingFormInput()) {
                render({ preserveView: true });
              } else {
                uiState.pendingRenderAfterEdit = true;
              }
            }
          } else if (LOCKED_CONFIG_TABS.has(uiState.tab) && prevList.length !== nextList.length) {
            if (nextList.length > 0) uiState.editingSlot = null;
            if (uiState.dragging) {
              uiState.pendingRenderAfterDrag = true;
            } else if (uiState.inFlightMutations > 0 || isEditingFormInput()) {
              uiState.pendingRenderAfterEdit = true;
            } else {
              render({ preserveView: true });
            }
          }
        }
        const stillActive = Array.isArray(fresh.activeRuns) ? fresh.activeRuns.length > 0 : Boolean(fresh.activeRun);
        if (!stillActive) {
          clearInterval(uiState.activeRunTimer);
          uiState.activeRunTimer = null;
        }
      } catch (err) {
        if (!uiState.data || epoch !== uiState.stateEpoch || reqSeq !== uiState.runsReqSeq) return;
        uiState.activeRunErrors++;
        if (uiState.activeRunErrors >= 5) {
          clearInterval(uiState.activeRunTimer);
          uiState.activeRunTimer = null;
          showToast(err?.message || tr('actionFailed'));
        }
      } finally {
        uiState.activeRunInFlight = false;
      }
    }, 2500);
  } else if (!active && uiState.activeRunTimer) {
    clearInterval(uiState.activeRunTimer);
    uiState.activeRunTimer = null;
  }
}

function syncColabTabVisibility() {
  const colabTabBtn = byId('tab-colab');
  const enabled = Boolean(uiState.data?.config?.colabMonitor?.enabled);
  if (colabTabBtn) colabTabBtn.hidden = !enabled;
  if (!uiState.data) return;
  if (!enabled && uiState.tab === 'colab') {
    uiState.tab = 'clis';
    qsa('.tab-btn').forEach((btn) => {
      const active = btn.dataset.tab === 'clis';
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
    });
    if (panelRoot && typeof panelRoot.setAttribute === 'function') {
      panelRoot.setAttribute('aria-labelledby', domId('tab-clis'));
    }
  }
}

async function fetchColabOverview({
  forceRefresh = false,
  silent = true,
  suppressRender = false,
  startCooldownOnFinish = !silent,
} = {}) {
  const colabEnabled = Boolean(uiState.data?.config?.colabMonitor?.enabled);
  const colabInstalled = Boolean(uiState.data?.clis?.colab?.installed);
  if (!colabEnabled || !colabInstalled) return false;
  if (uiState.colabOverviewLoading && !forceRefresh) return false;
  const relevantTabs = ['colab', 'quotas'];
  const mySeq = (uiState.colabOverviewReqSeq = (uiState.colabOverviewReqSeq || 0) + 1);
  uiState.colabOverviewLoading = true;
  if (suppressRender) patchRefreshButtons();
  else if (canSafeBackgroundRender(relevantTabs)) render({ preserveView: true });
  else patchRefreshButtons();
  const epoch = uiState.stateEpoch;
  let updated = false;
  let stale = false;
  try {
    const res = await callTool('app_colab_overview', { forceRefresh });
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.colabOverviewReqSeq) {
      stale = true;
      return false;
    }
    if (uiState.data) {
      if (res.colabCli && uiState.data.clis) {
        uiState.data.clis.colab = res.colabCli;
      }
      if ('colabQuota' in res) uiState.data.colabQuota = res.colabQuota;
      uiState.colabSessions = Array.isArray(res.sessions) ? res.sessions : [];
      uiState.colabSessionsOk = Boolean(res.sessionsOk);
      uiState.colabSessionsError = res.sessionsError || '';
      uiState.colabSessionsErrorCode = res.sessionsErrorCode || '';
      uiState.colabWhoami = res.whoami || null;
      const named = uiState.colabSessions.filter((s) => s && !s.isOrphan && s.name);
      if (named.length > 0) {
        if (!named.some((s) => s.name === uiState.colabExecSession)) {
          uiState.colabExecSession = named[0].name;
        }
        if (!named.some((s) => s.name === uiState.colabFilesSession)) {
          uiState.colabFilesSession = named[0].name;
        }
      } else {
        uiState.colabExecSession = '';
        uiState.colabFilesSession = '';
        uiState.colabFilesEntries = [];
      }
      const failedCachedRefresh = forceRefresh && res.fetchedFresh === false && Boolean(res.refreshError);
      updated = Boolean(res.colabQuota?.ok) && !failedCachedRefresh;
      if (Array.isArray(res.autoStoppedSessions) && res.autoStoppedSessions.length > 0) {
        showToast(tr('toastColabIdleAutoStopped', { names: res.autoStoppedSessions.join(', ') }));
      }
      if (res.colabQuota?.ok) {
        uiState.colabAuthWatchUntilMs = 0;
        uiState.colabAuthWatchExpired = false;
        stopColabAuthPolling();
      } else if (!silent && !updated && COLAB_AUTH_WAIT_ERROR_CODES.has(res.colabQuota?.errorCode)) {
        armColabAuthWatch();
      }
    }
    if (!silent) {
      showToast(updated ? tr('toastColabQuotaRefreshed') : tr('toastQuotaChecked'));
    }
  } catch (e) {
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.colabOverviewReqSeq) {
      stale = true;
      return false;
    }
    if (!silent) showToast(e?.message || tr('actionFailed'));
  } finally {
    if (mySeq === uiState.colabOverviewReqSeq) {
      uiState.colabOverviewLoading = false;
    }
    if (!stale && updated && forceRefresh && startCooldownOnFinish) startRefreshCooldown('colab');
    if (!suppressRender && (!stale || relevantTabs.includes(uiState.tab))) {
      deferOrRenderForTabs(relevantTabs);
    } else {
      patchRefreshButtons();
    }
  }
  return updated;
}

async function fetchColabFiles(session, path = '/content', { silent = false } = {}) {
  const targetSession = String(session || uiState.colabFilesSession || '').trim();
  if (!targetSession) return false;
  const targetPath = String(path || '/content').trim() || '/content';
  const mySeq = ++uiState.colabFilesReqSeq;
  uiState.colabFilesLoading = true;
  uiState.colabFilesError = '';
  uiState.colabFilesSession = targetSession;
  uiState.colabFilesPath = targetPath;
  if (uiState.tab === 'colab') render({ preserveView: true });
  const epoch = uiState.stateEpoch;
  try {
    const res = await callTool('app_colab_ls', { session: targetSession, path: targetPath });
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.colabFilesReqSeq) return false;
    if (res?.ok === false) throw new Error(res.error || tr('actionFailed'));
    uiState.colabFilesPath = res.path || targetPath;
    uiState.colabFilesEntries = Array.isArray(res.entries) ? res.entries : [];
    return true;
  } catch (e) {
    if (epoch !== uiState.stateEpoch || mySeq !== uiState.colabFilesReqSeq) return false;
    uiState.colabFilesError = e?.message || tr('actionFailed');
    if (!silent) showToast(uiState.colabFilesError);
    return false;
  } finally {
    if (mySeq === uiState.colabFilesReqSeq) {
      uiState.colabFilesLoading = false;
      if (uiState.tab === 'colab') render({ preserveView: true });
    }
  }
}

function setTab(tabName, { focusTab = false } = {}) {
  if (tabName === 'colab' && !uiState.data?.config?.colabMonitor?.enabled) {
    tabName = 'clis';
  }
  uiState.tab = tabName;
  uiState.editingSlot = null;
  uiState.confirmUninstallCliId = null;
  uiState.pendingRenderAfterEdit = false;
  uiState.dirtyFormTab = null;
  let activeBtn = null;
  qsa('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
    if (active) activeBtn = btn;
  });
  if (panelRoot && typeof panelRoot.setAttribute === 'function') {
    panelRoot.setAttribute('aria-labelledby', domId(`tab-${tabName}`));
  }
  if (focusTab && activeBtn) {
    activeBtn.focus();
    activeBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  if (uiState.pendingToolResult && !uiState.dragging && uiState.inFlightMutations === 0) {
    const deferred = uiState.pendingToolResult;
    uiState.pendingToolResult = null;
    applyIncomingToolResult(deferred);
  } else {
    render();
  }
  if (tabName === 'stats') {
    void statsTab.fetchTokenStats({ silent: true });
  }
  if (tabName === 'colab' && uiState.data?.config?.colabMonitor?.enabled) {
    if (!uiState.colabDriveStatus?.ok && uiState.colabSubTab === 'files') {
      armColabDriveAuthWatch();
    } else {
      ensureColabDriveAuthPolling();
    }
    void fetchColabDriveStatus({ silent: true });
    if (uiState.data?.clis?.colab?.installed) {
      const needsFresh = isColabAwaitingAuth() || !uiState.data?.colabQuota?.ok;
      void fetchColabOverview({ forceRefresh: needsFresh, silent: true });
      if (isColabAwaitingAuth()) {
        armColabAuthWatch();
      }
    }
  } else {
    ensureColabDriveAuthPolling();
  }
  if (tabName === 'quotas' && uiState.data?.config?.colabMonitor?.enabled && uiState.data?.clis?.colab?.installed) {
    if (isColabFastAuthPolling()) {
      armColabAuthWatch();
      void probeColabStatus({ forceRefresh: false, bypassBurstGuard: false });
    } else if (uiState.data?.colabQuota?.ok) {
      void probeColabStatus({ forceRefresh: false, bypassBurstGuard: false });
    }
  }
  if (tabName === 'runs' && uiState.data) {
    let retried = false;
    const fetchRunsForTab = () => {
      const epoch = uiState.stateEpoch;
      const reqSeq = ++uiState.runsReqSeq;
      const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
      callTool('app_get_runs', {})
        .then((fresh) => {
          if (!uiState.data || epoch !== uiState.stateEpoch || reqSeq !== uiState.runsReqSeq) {
            if (
              !retried &&
              epoch !== uiState.stateEpoch &&
              uiState.tab === 'runs' &&
              uiState.data &&
              !uiState.activeRunTimer &&
              !uiState.cancellingRun
            ) {
              retried = true;
              fetchRunsForTab();
            }
            return;
          }
          const prevActiveLen = getActiveRunsList(uiState.data).length;
          uiState.data.activeRun = fresh.activeRun ?? null;
          uiState.data.activeRuns = Array.isArray(fresh.activeRuns)
            ? fresh.activeRuns.filter(Boolean)
            : fresh.activeRun
              ? [fresh.activeRun]
              : [];
          const nextActiveLen = uiState.data.activeRuns.length;
          if (fresh.runs) uiState.data.runs = fresh.runs;
          if (fresh.cooldowns) {
            uiState.data.cooldowns = filterStaleIncomingCooldowns(fresh.cooldowns, epoch, startCooldownCompletionSeq);
          }
          if (uiState.tab === 'runs' && uiState.dragging) {
            uiState.pendingRenderAfterDrag = true;
            syncHeaderHealth();
            ensureActiveRunPolling();
          } else if (uiState.tab === 'runs' && uiState.inFlightMutations === 0 && !isEditingFormInput()) {
            render({ preserveView: true });
          } else if (uiState.tab === 'runs') {
            uiState.pendingRenderAfterEdit = true;
            syncHeaderHealth();
            ensureActiveRunPolling();
          } else if (LOCKED_CONFIG_TABS.has(uiState.tab) && prevActiveLen !== nextActiveLen) {
            if (nextActiveLen > 0) uiState.editingSlot = null;
            if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
            else if (uiState.inFlightMutations > 0 || isEditingFormInput()) uiState.pendingRenderAfterEdit = true;
            else render({ preserveView: true });
            ensureActiveRunPolling();
          } else {
            syncHeaderHealth();
            ensureActiveRunPolling();
          }
        })
        .catch(() => {});
    };
    fetchRunsForTab();
  } else if (LOCKED_CONFIG_TABS.has(tabName) && uiState.data) {
    ensureActiveRunPolling();
  }
}

const CLI_DISPLAY_NAMES = {
  agy: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  dsh: 'DeepSeek Harness',
  opencode: 'OpenCode',
  pi: 'Pi',
  colab: 'Google Colab',
};

function cliDisplayName(cliId) {
  return (cliId && Object.hasOwn(CLI_DISPLAY_NAMES, cliId) ? CLI_DISPLAY_NAMES[cliId] : '') || cliId || '';
}

function providerDisplayName(providerId) {
  const providers = uiState.data?.config?.providers;
  const prov = providers && Object.hasOwn(providers, providerId) ? providers[providerId] : null;
  return prov?.name || cliDisplayName(providerId);
}

function runnerDisplayName(runnerId) {
  if (!runnerId || runnerId === 'auto') return tr('runnerAuto');
  if (runnerId === 'http') return tr('runnerHttp');
  return cliDisplayName(runnerId);
}

const EFFORT_LABEL_KEYS = {
  '': 'effortDefault',
  none: 'effortNone',
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  xhigh: 'effortXhigh',
  max: 'effortMax',
};

const EFFORT_BADGE_LABELS = {
  none: 'None',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

function effortDisplayName(effort) {
  const norm = String(effort ?? '').trim().toLowerCase();
  const key = Object.hasOwn(EFFORT_LABEL_KEYS, norm) ? EFFORT_LABEL_KEYS[norm] : undefined;
  return key ? tr(key) : norm;
}

function effortBadgeLabel(effort) {
  const norm = String(effort ?? '').trim().toLowerCase();
  return Object.hasOwn(EFFORT_BADGE_LABELS, norm) ? EFFORT_BADGE_LABELS[norm] : norm;
}

function renderEffortOptions(selected = '') {
  const norm = String(selected ?? '').trim().toLowerCase();
  return ['', 'none', 'low', 'medium', 'high', 'xhigh', 'max']
    .map((val) => `<option value="${esc(val)}" ${norm === val ? 'selected' : ''}>${esc(effortDisplayName(val))}</option>`)
    .join('');
}

function getValidPackyGroups(catalog) {
  return Array.isArray(catalog?.groups)
    ? catalog.groups
        .filter((g) => g && typeof g === 'object' && typeof g.id === 'string' && g.id.trim())
        .map((g) => ({ ...g, id: g.id.trim() }))
    : [];
}

function resolveSubscriptionCliUi(provider) {
  if (provider?.cli === 'opencode') return 'opencode';
  if (provider?.cli === 'dsh') return 'dsh';
  if (provider?.cli === 'codex') return 'codex';
  if (provider?.cli === 'pi') return 'pi';
  return 'agy';
}

function getPreferredCliCandidatesUi(provider, model = '') {
  if (!provider) return ['codex'];
  if (provider.kind === 'subscription') {
    return [resolveSubscriptionCliUi(provider)];
  }
  if (provider.wireApi === 'anthropic') return ['claude', 'pi'];
  if (provider.wireApi === 'gemini') return [];
  const modelLower = String(model || provider.defaultModel || '').toLowerCase();
  const provHint = `${provider.templateId || ''} ${provider.name || ''}`.toLowerCase();
  if (modelLower.includes('deepseek') || provHint.includes('deepseek')) return ['dsh', 'codex', 'pi'];
  return ['codex', 'pi'];
}

function isKeyUsableUi(k, now = Date.now()) {
  if (!k || !k.enabled || k.status === 'invalid' || k.status === 'exhausted') return false;
  if (!k.cooldownUntil) return true;
  const untilMs = typeof k.cooldownUntil === 'number' ? k.cooldownUntil : Date.parse(k.cooldownUntil);
  if (!Number.isFinite(untilMs)) return false;
  return untilMs <= now;
}

function getSlotStatusBadge(slot, stage = 'plan') {
  const data = uiState.data;
  const provider =
    data.config?.providers && Object.hasOwn(data.config.providers, slot.providerId)
      ? data.config.providers[slot.providerId]
      : null;
  if (!slot.enabled || !provider?.enabled) {
    const label = tr('disabledBadge');
    return { state: 'err', title: label, html: `<span class="badge badge-muted">${esc(label)}</span>` };
  }

  const slotGroup = String(slot.tokenGroup || '').trim().toLowerCase();
  const baseCdModelKey = slot.quotaGroup || provider.quotaGroupOverride || slot.model || provider.defaultModel || '';
  const cdModelKey = slotGroup ? `${slotGroup}:${baseCdModelKey}` : baseCdModelKey;
  const cdKey = `${slot.providerId}:${cdModelKey}`;
  const legacyCdKey = `${slot.providerId}:${baseCdModelKey}`;
  const cd =
    data.cooldowns && typeof data.cooldowns === 'object'
      ? (Object.hasOwn(data.cooldowns, cdKey) ? data.cooldowns[cdKey] : null) ||
        (Object.hasOwn(data.cooldowns, legacyCdKey) ? data.cooldowns[legacyCdKey] : null) ||
        (Object.hasOwn(data.cooldowns, slot.providerId) ? data.cooldowns[slot.providerId] : null)
      : null;
  if (cd) {
    const txt = cd.status === 'exhausted'
      ? tr('cooldownQuota', { sec: cd.remainingSec })
      : tr('cooldownNormal', { sec: cd.remainingSec });
    return {
      state: 'err',
      title: txt,
      html: `<span class="badge badge-warn">${esc(txt)}</span><button type="button" class="btn btn-ghost cooldown-clear-btn" data-clear-cooldown="${esc(slot.providerId)}" title="${esc(tr('btnClearCooldown'))}">${esc(tr('btnClearCooldown'))}</button>`,
    };
  }

  if (typeof extensions !== 'undefined' && typeof extensions?.getCustomSlotStatusBadge === 'function') {
    const custom = extensions.getCustomSlotStatusBadge(slot, stage, provider, data, {
      cliDisplayName,
      isKeyUsableUi,
      isPackyProviderUi,
      isUnifiedPackyProviderUi,
      getPackyGroupUi,
      isPackyGroupRestrictedUi,
      getPackyGroupRequiredCliUi,
      packyCatalog: uiState.packyCatalog || null,
      tr,
      esc,
    });
    if (custom) return custom;
  }

  // Subscription provider: Antigravity always uses agy CLI;
  // OpenCode Go uses opencode CLI, or direct HTTP in plan stage if personal API key is configured.
  if (provider.kind === 'subscription') {
    const cliId = resolveSubscriptionCliUi(provider);
    const requested = slot.runner || 'auto';
    if (requested !== 'auto' && requested !== cliId && !(cliId === 'opencode' && stage === 'plan' && requested === 'http')) {
      const label = `${cliDisplayName(cliId)} · ${tr('badgeSubCli')}`;
      return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
    }
    const ocKeys =
      cliId === 'opencode' && data.keys && Object.hasOwn(data.keys, slot.providerId) && Array.isArray(data.keys[slot.providerId])
        ? data.keys[slot.providerId].filter((k) => k && typeof k === 'object')
        : [];
    const ocHasKey = ocKeys.some((k) => isKeyUsableUi(k));
    if (cliId === 'opencode' && stage === 'plan' && requested === 'http' && !ocHasKey) {
      const label = ocKeys.length === 0 ? tr('noKeyConfigured') : tr('noUsableKey');
      return { state: 'err', title: label, html: `<span class="badge ${ocKeys.length === 0 ? 'badge-warn' : 'badge-err'}">${esc(label)}</span>` };
    }
    if (!data.clis?.[cliId]?.installed) {
      if (cliId === 'opencode' && stage === 'plan' && ocHasKey) {
        if (!(slot.model || provider.defaultModel)) {
          const label = tr('noModelSelected');
          return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
        }
        return { state: 'ok', title: tr('ready'), html: '' };
      }
      const label = tr('missingCli', { cli: cliDisplayName(cliId) });
      return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
    }
    if (cliId === 'opencode' && ocKeys.length > 0 && !ocHasKey) {
      const label = tr('noUsableKey');
      return { state: 'err', title: label, html: `<span class="badge badge-err">${esc(label)}</span>` };
    }
    if (cliId === 'opencode' && !(slot.model || provider.defaultModel)) {
      const label = tr('noModelSelected');
      return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
    }
    return { state: 'ok', title: tr('ready'), html: '' };
  }

  // Pay-as-you-go / relay provider: check key ring & model selection
  const isPacky = isPackyProviderUi(provider);
  const isUnifiedPacky = isUnifiedPackyProviderUi(provider);
  const effGroup = isPacky ? (slotGroup || getPackyGroupUi(provider)) : '';
  if (isUnifiedPacky && !effGroup) {
    const label = tr('packyGroupSelectPlaceholder');
    return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
  }
  const rawKeys =
    data.keys && Object.hasOwn(data.keys, slot.providerId) && Array.isArray(data.keys[slot.providerId])
      ? data.keys[slot.providerId].filter((k) => k && typeof k === 'object')
      : [];
  const readKeyGroupsInline = (k) => {
    const raw =
      Array.isArray(k?.tokenGroups) && k.tokenGroups.length > 0
        ? k.tokenGroups
        : k?.tokenGroup
          ? [k.tokenGroup]
          : [];
    const out = [];
    for (const entry of raw) {
      const g = String(entry ?? '').trim().toLowerCase();
      if (g && !out.includes(g)) out.push(g);
    }
    if (out.length > 1 && out.includes('auto')) return out.filter((g) => g !== 'auto');
    return out;
  };
  const keys = isPacky
    ? rawKeys.filter((k) => {
        if (k.groupSource === 'inferred') return false;
        const kGroups = readKeyGroupsInline(k);
        if (isUnifiedPacky) return kGroups.includes(effGroup);
        if (effGroup && kGroups.length > 0 && !kGroups.includes(effGroup)) return false;
        return true;
      })
    : rawKeys;
  const usable = keys.filter((k) => isKeyUsableUi(k));
  if (keys.length === 0) {
    const label = tr('noKeyConfigured');
    return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
  }
  if (usable.length === 0) {
    const label = tr('noUsableKey');
    return { state: 'err', title: label, html: `<span class="badge badge-err">${esc(label)}</span>` };
  }
  if (!(slot.model || provider.defaultModel)) {
    const label = tr('noModelSelected');
    return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
  }

  const readyKeyTip = tr('readyWithKeys', { usable: usable.length, total: keys.length });
  const effWire = isUnifiedPacky && effGroup ? getPackyGroupRecommendedWireUi(effGroup) : provider.wireApi;
  const effectiveProvider = effWire !== provider.wireApi ? { ...provider, wireApi: effWire } : provider;

  // PackyCode restricted groups (cc / codex / codex-sale) forbid HTTP fallback on backend;
  // align UI badge strictly with required official CLI readiness in both Stage 2 and Stage 3.
  const requested = slot.runner || 'auto';
  if (Boolean(isPacky && effGroup && isPackyGroupRestrictedUi(effGroup))) {
    const requiredCli = getPackyGroupRequiredCliUi(effGroup);
    if (requiredCli) {
      if (requested !== 'auto' && requested !== requiredCli) {
        const label = tr('packyStrictCliBadge');
        const tip = tr('packyStrictCliNotice', {
          group: effGroup,
          cli: cliDisplayName(requiredCli),
        });
        return { state: 'err', title: tip, html: `<span class="badge badge-warn">${esc(label)}</span>` };
      }
      if (!data.clis?.[requiredCli]?.installed) {
        const label = tr('missingCli', { cli: cliDisplayName(requiredCli) });
        return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
      }
      return { state: 'ok', title: readyKeyTip, html: '' };
    }
  }

  const getPackyKeyCompatInfo = (k) => {
    const kGroups = readKeyGroupsInline(k);
    const kGrp = effGroup || kGroups[0] || '';
    if (!kGrp) return { blocked: false, restrictedGroup: '', reqCli: '', unresolvedAuto: false, overlap: false };
    if (isPackyGroupRestrictedUi(kGrp)) {
      return {
        blocked: true,
        restrictedGroup: kGrp,
        reqCli: getPackyGroupRequiredCliUi(kGrp) || '',
        unresolvedAuto: false,
        overlap: false,
      };
    }
    if (kGrp === 'auto') {
      const kAuto = Array.isArray(k.autoGroups)
        ? k.autoGroups.map((g) => String(g || '').trim().toLowerCase()).filter(Boolean)
        : [];
      if (kAuto.length === 0) {
        return { blocked: false, restrictedGroup: '', reqCli: '', unresolvedAuto: true, overlap: false };
      }
      const restrictedAg = kAuto.find((ag) => isPackyGroupRestrictedUi(ag));
      if (restrictedAg) {
        return {
          blocked: true,
          restrictedGroup: restrictedAg,
          reqCli: getPackyGroupRequiredCliUi(restrictedAg) || '',
          unresolvedAuto: false,
          overlap: false,
        };
      }
    }
    const otherRestricted = [...new Set([...kGroups, ...(Array.isArray(k.autoGroups) ? k.autoGroups.map((g) => String(g || '').trim().toLowerCase()) : [])])]
      .filter((g) => g && g !== kGrp && isPackyGroupRestrictedUi(g));
    if (otherRestricted.length > 0) {
      const catGroups = Array.isArray(uiState?.packyCatalog?.groups) ? uiState.packyCatalog.groups : [];
      const catMap = new Map(catGroups.filter((g) => g?.id).map((g) => [String(g.id).trim().toLowerCase(), g]));
      const mLower = String(slot.model || provider.defaultModel || '').trim().toLowerCase();
      const disjointNonRestrictedRe = /^(?:deepseek|glm|zai|minimax|qwen|kimi|moonshot|grok|gemini|hunyuan|mimo|baichuan|yi-|llama|mistral|command-)/iu;
      for (const rg of otherRestricted) {
        const gMeta = catMap.get(rg);
        const rgModels = Array.isArray(gMeta?.models) && gMeta.models.length > 0
          ? new Set(gMeta.models.map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))
          : null;
        const reqCli = getPackyGroupRequiredCliUi(rg) || '';
        const overlaps = rgModels
          ? !mLower || rgModels.has(mLower)
          : !mLower ||
            (reqCli === 'claude' && /claude|anthropic|sonnet|opus|haiku/iu.test(mLower)) ||
            (reqCli === 'codex' && /^(?:gpt-|o[134](?:-|$)|codex|chatgpt)/iu.test(mLower)) ||
            !disjointNonRestrictedRe.test(mLower);
        if (overlaps) {
          return {
            blocked: true,
            restrictedGroup: rg,
            reqCli,
            unresolvedAuto: false,
            overlap: true,
          };
        }
      }
    }
    return { blocked: false, restrictedGroup: '', reqCli: '', unresolvedAuto: false, overlap: false };
  };
  const checkPackyKeyRunnerCompat = (resolvedRunner) => {
    if (!isPacky) return null;
    let firstErr = null;
    for (const k of usable) {
      const info = getPackyKeyCompatInfo(k);
      if (info.unresolvedAuto) {
        if (resolvedRunner !== 'claude' && resolvedRunner !== 'codex') {
          const label = tr('packyStrictCliBadge');
          firstErr = firstErr || { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
          continue;
        }
        return null;
      }
      if (info.blocked) {
        if (!info.reqCli || resolvedRunner !== info.reqCli) {
          const label = tr('packyStrictCliBadge');
          const tip = info.reqCli
            ? tr(info.overlap ? 'packyOverlapCliNotice' : 'packyStrictCliNotice', { group: info.restrictedGroup, cli: cliDisplayName(info.reqCli) })
            : label;
          firstErr = firstErr || { state: 'err', title: tip, html: `<span class="badge badge-warn">${esc(label)}</span>` };
          continue;
        }
        if (!data.clis?.[info.reqCli]?.installed) {
          const label = tr('missingCli', { cli: cliDisplayName(info.reqCli) });
          firstErr = firstErr || { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
          continue;
        }
        return null;
      }
      return null;
    }
    return firstErr;
  };

  if (effWire === 'gemini' && requested !== 'pi') {
    if (stage === 'implement' || (requested !== 'auto' && requested !== 'http')) {
      const label = tr('geminiPlanOnly');
      return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
    }
    const compatErr = checkPackyKeyRunnerCompat('http');
    if (compatErr) return compatErr;
    return { state: 'ok', title: readyKeyTip, html: '' };
  }

  if (requested === 'http') {
    if (stage === 'implement') {
      const label = tr('httpPlanOnly');
      return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
    }
    const compatErr = checkPackyKeyRunnerCompat('http');
    if (compatErr) return compatErr;
    return { state: 'ok', title: readyKeyTip, html: '' };
  }

  if (requested !== 'auto') {
    if (provider.kind !== 'subscription' && (requested === 'opencode' || requested === 'agy')) {
      // Mirror router.mjs resolveRuntimeRunner: subscription CLIs only serve their
      // respective subscription providers and never forward custom PAYG endpoints.
      const label = `${cliDisplayName(requested)} · ${tr('badgeSubCli')}`;
      return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
    }
    if (!data.clis?.[requested]?.installed) {
      const label = tr('missingCli', { cli: cliDisplayName(requested) });
      return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
    }
    const compatErr = checkPackyKeyRunnerCompat(requested);
    if (compatErr) return compatErr;
    return { state: 'ok', title: readyKeyTip, html: '' };
  }

  // Auto mode: mirror router.mjs resolveRuntimeRunner exact selection order
  const candidates = getPreferredCliCandidatesUi(effectiveProvider, slot.model);
  const effModelLower = String(slot.model || provider.defaultModel || '').toLowerCase();
  const isResponsesCompatibleModel = /^(?:gpt-|o[134](?:-|$)|codex)/iu.test(effModelLower);
  if (
    stage === 'implement' &&
    effWire === 'chat' &&
    candidates.includes('codex') &&
    effModelLower &&
    !isResponsesCompatibleModel
  ) {
    const resolvedAutoCli = ['dsh', 'pi', 'codex'].find((cid) => data.clis?.[cid]?.installed);
    if (resolvedAutoCli) {
      const compatErr = checkPackyKeyRunnerCompat(resolvedAutoCli);
      if (compatErr) return compatErr;
      return { state: 'ok', title: readyKeyTip, html: '' };
    }
    const label = tr('missingCli', { cli: cliDisplayName(candidates[0]) });
    return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
  }
  const installedCli = candidates.find(
    (cid) =>
      !(
        stage === 'plan' &&
        effWire === 'chat' &&
        cid === 'codex' &&
        effModelLower &&
        !isResponsesCompatibleModel
      ) && data.clis?.[cid]?.installed,
  );
  if (installedCli) {
    const compatErr = checkPackyKeyRunnerCompat(installedCli);
    if (compatErr) return compatErr;
    return { state: 'ok', title: readyKeyTip, html: '' };
  }
  if (stage === 'plan') {
    const compatErr = checkPackyKeyRunnerCompat('http');
    if (compatErr) return compatErr;
    return { state: 'ok', title: readyKeyTip, html: '' };
  }
  const label = tr('missingCli', { cli: cliDisplayName(candidates[0]) });
  return { state: 'err', title: label, html: `<span class="badge badge-warn">${esc(label)}</span>` };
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

function getModelOptionsForProvider(providerId, tokenGroup = '') {
  const providers = uiState.data?.config?.providers;
  const p = providers && Object.hasOwn(providers, providerId) ? providers[providerId] : null;
  if (!p) return { pinned: [], others: [], all: [], selectedSet: new Set() };
  const normGroup = String(tokenGroup || '').trim().toLowerCase();
  if (isUnifiedPackyProviderUi(p) && normGroup) {
    const gm = p.groupModels && typeof p.groupModels === 'object' ? p.groupModels[normGroup] : null;
    const catGroup = getValidPackyGroups(uiState.packyCatalog).find(
      (g) => g.id.toLowerCase() === normGroup,
    );
    const fetched = Array.isArray(gm?.fetchedModels) && gm.fetchedModels.length > 0
      ? gm.fetchedModels.filter((m) => typeof m === 'string' && m)
      : Array.isArray(catGroup?.models)
        ? catGroup.models.filter((m) => typeof m === 'string' && m)
        : [];
    const selected = Array.isArray(gm?.selectedModels)
      ? gm.selectedModels.filter((m) => typeof m === 'string' && m)
      : [];
    const pinned = [...new Set(selected)];
    const pinnedSet = new Set(pinned);
    const others = [...new Set(fetched.filter((m) => !pinnedSet.has(m)))];
    return {
      pinned,
      others,
      all: [...pinned, ...others],
      selectedSet: new Set(selected),
    };
  }
  const selected = Array.isArray(p.selectedModels) ? p.selectedModels.filter((m) => typeof m === 'string' && m) : [];
  const fetched = Array.isArray(p.fetchedModels) ? p.fetchedModels.filter((m) => typeof m === 'string' && m) : [];
  const pinned = [...new Set([...selected, p.defaultModel].filter(Boolean))];
  const pinnedSet = new Set(pinned);
  const others = [...new Set(fetched.filter((m) => !pinnedSet.has(m)))];
  return {
    pinned,
    others,
    all: [...pinned, ...others],
    selectedSet: new Set(selected),
  };
}

function renderModelCombo({ inputId = '', inputClass = '', providerId = '', tokenGroup = '', value = '', placeholder = '', disabled = false }) {
  const disabledAttr = disabled ? ' disabled' : '';
  renderModelCombo._seq = (renderModelCombo._seq || 0) + 1;
  const menuId = domId(inputId ? `${inputId}-listbox` : `model-combo-listbox-${renderModelCombo._seq}`);
  return `
    <div class="model-combo" data-model-combo data-provider-id="${esc(providerId)}" data-token-group="${esc(tokenGroup)}">
      <input type="text"${inputId ? ` ${idAttrs(inputId)}` : ''}${inputClass ? ` class="${esc(inputClass)}"` : ''} value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="${esc(menuId)}"${disabledAttr} />
      <button type="button" class="model-combo-toggle" tabindex="-1" aria-label="${esc(tr('modelsListTitle'))}"${disabledAttr}>▾</button>
      <div class="model-combo-menu" id="${esc(menuId)}" role="listbox" hidden></div>
    </div>`;
}

// ================= TAB 1: ROUTING & QUOTA =================

const GRIP_ICON_SVG = `<svg width="14" height="16" viewBox="0 0 14 16" fill="currentColor" aria-hidden="true">
  <circle cx="4.5" cy="3.5" r="1.35"/><circle cx="9.5" cy="3.5" r="1.35"/>
  <circle cx="4.5" cy="8" r="1.35"/><circle cx="9.5" cy="8" r="1.35"/>
  <circle cx="4.5" cy="12.5" r="1.35"/><circle cx="9.5" cy="12.5" r="1.35"/>
</svg>`;

const INFO_TIP_ICON_SVG = `<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M6 2.2v4.3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="6" cy="9.2" r="0.95" fill="currentColor"/></svg>`;
const INFO_TIP_QUESTION_ICON_SVG = `<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M4.2 4.3a1.9 1.9 0 0 1 3.65.65c0 1.15-1.35 1.35-1.75 2.05-.07.12-.1.28-.1.45" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="6" cy="9.55" r="0.9" fill="currentColor"/></svg>`;

function formatInfoTipBodyHtml(cleanText) {
  const lines = String(cleanText ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const parts = [];
  let bullets = [];
  const flushBullets = () => {
    if (!bullets.length) return;
    parts.push(`<ul class="info-tip-list">${bullets.join('')}</ul>`);
    bullets = [];
  };
  for (const line of lines) {
    const bulletMatch = /^•\s+(.+)$/u.exec(line);
    if (bulletMatch) {
      const item = bulletMatch[1];
      const leadMatch = /^([^:：\n]{1,28})([:：]\s*)(.+)$/u.exec(item);
      const isUrlScheme = leadMatch && leadMatch[2] === ':' && leadMatch[3].startsWith('//');
      if (leadMatch && !isUrlScheme) {
        bullets.push(
          `<li><strong class="info-tip-lead">${esc(leadMatch[1])}${esc(leadMatch[2])}</strong>${esc(leadMatch[3])}</li>`,
        );
      } else {
        bullets.push(`<li>${esc(item)}</li>`);
      }
      continue;
    }
    flushBullets();
    parts.push(`<p class="info-tip-line">${esc(line)}</p>`);
  }
  flushBullets();
  return parts.join('');
}

function renderInfoTip({ id, text, title = '', bodyId = '', label = '', icon = 'info' } = {}) {
  const cleanText = String(text ?? '').trim();
  if (!cleanText) return '';
  const safeId = String(id || 'info').replace(/[^A-Za-z0-9_-]/gu, '-');
  const popId = domId(`tip-${safeId}`);
  const cleanTitle = String(title ?? '').trim();
  const displayTitle = cleanTitle || tr('infoTipLabel');
  const btnLabel = String(label || (cleanTitle ? `${tr('infoTipLabel')}: ${cleanTitle}` : tr('infoTipLabel')));
  const iconSvg = icon === 'question' ? INFO_TIP_QUESTION_ICON_SVG : INFO_TIP_ICON_SVG;
  return `<span class="info-tip">
    <button
      type="button"
      class="info-tip-btn"
      popovertarget="${esc(popId)}"
      data-info-tip-trigger="${esc(popId)}"
      aria-label="${esc(btnLabel)}"
      aria-expanded="false"
      aria-controls="${esc(popId)}"
    >${iconSvg}</button>
    <div
      id="${esc(popId)}"
      class="info-tip-popover"
      popover="auto"
      role="note"
      data-info-tip-popover="${esc(popId)}"
    >
      <div class="info-tip-popover-head">
        <strong class="info-tip-popover-title">${esc(displayTitle)}</strong>
        <button
          type="button"
          class="info-tip-close"
          popovertarget="${esc(popId)}"
          popovertargetaction="hide"
          data-info-tip-close="${esc(popId)}"
          aria-label="${esc(tr('infoTipClose'))}"
        >×</button>
      </div>
      <div class="info-tip-popover-body"${bodyId ? ` ${idAttrs(bodyId)}` : ''}>${formatInfoTipBodyHtml(cleanText)}</div>
    </div>
  </span>`;
}

function formatSlotDisplayTitle(slot, provName) {
  const raw = String(slot?.label || '').trim();
  if (!raw) return provName || slot?.providerId || '';
  const model = String(slot?.model || '').trim();
  if (model) {
    const suffix = ` (${model})`;
    if (raw.toLowerCase().endsWith(suffix.toLowerCase()) && raw.length > suffix.length) {
      return raw.slice(0, -suffix.length).trim();
    }
  }
  return raw;
}

function isPackyProviderUi(p) {
  if (!p) return false;
  const explicitBase = String(p.baseUrl || '').trim();
  const parseUiHost = (raw) => {
    if (!raw) return '';
    try {
      let host = new URL(/^https?:\/\//iu.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase();
      let hEnd = host.length;
      while (hEnd > 0 && host[hEnd - 1] === '.') hEnd--;
      return host.slice(0, hEnd);
    } catch {
      return '';
    }
  };
  const matchPackyHost = (host) =>
    Boolean(host) &&
    (/^(?:[a-z0-9-]+\.)?api\.fan$/iu.test(host) ||
      /(?:^|\.)(?:packyapi\.(?:ai|com)|packycode\.com)$/iu.test(host));
  const tpl = String(p.templateId || '').toLowerCase();
  const isPackyTpl = tpl === 'packycode' || tpl.startsWith('packycode-');
  if (explicitBase) {
    const explicitHost = parseUiHost(explicitBase);
    if (explicitHost) {
      if (matchPackyHost(explicitHost)) return true;
      const isLoopback =
        explicitHost === '127.0.0.1' ||
        explicitHost === 'localhost' ||
        explicitHost === '::1' ||
        explicitHost === '[::1]';
      return Boolean(isLoopback && isPackyTpl);
    }
  }
  const defaultHost = parseUiHost(String(p.defaultBaseUrl || '').trim());
  if (defaultHost) return matchPackyHost(defaultHost);
  return isPackyTpl;
}

const LEGACY_PACKY_FIXED_TEMPLATE_IDS_UI = new Set([
  'packycode-codex',
  'packycode-claude',
  'packycode-gemini',
]);

function isUnifiedPackyProviderUi(p) {
  if (!isPackyProviderUi(p)) return false;
  if (p?.unifiedGroups !== true) return false;
  if (String(p?.tokenGroup || '').trim()) return false;
  const tpl = String(p?.templateId || '').trim().toLowerCase();
  if (LEGACY_PACKY_FIXED_TEMPLATE_IDS_UI.has(tpl)) return false;
  return true;
}

function getPackyGroupUi(p) {
  const g = String(p?.tokenGroup || '').trim().toLowerCase();
  if (g) return g;
  const tpl = String(p?.templateId || '').toLowerCase();
  if (tpl === 'packycode-codex') return 'codex';
  if (tpl === 'packycode-claude') return 'cc';
  if (tpl === 'packycode-gemini') return 'gemini';
  return '';
}

function isPackyGroupRestrictedUi(groupId) {
  const g = String(groupId || '').trim().toLowerCase();
  return g === 'cc' || g === 'codex' || g === 'codex-sale';
}

function getPackyGroupRequiredCliUi(groupId) {
  const g = String(groupId || '').trim().toLowerCase();
  if (g === 'cc') return 'claude';
  if (g === 'codex' || g === 'codex-sale') return 'codex';
  return '';
}

function getPackyGroupRecommendedWireUi(groupId, catalog = null) {
  const g = String(groupId || '').trim().toLowerCase();
  if (!g) return 'chat';
  if (g === 'codex' || g === 'codex-sale' || /^codex-/u.test(g)) return 'responses';
  if (g === 'cc' || /^cc-/u.test(g) || /^claude-/u.test(g) || g === 'aws-q') return 'anthropic';
  if (g === 'gemini' || /^gemini-/u.test(g)) return 'gemini';
  const cat = getValidPackyGroups(catalog || uiState.packyCatalog).find(
    (x) => x.id.toLowerCase() === g,
  );
  return cat?.recommendedWireApi || 'chat';
}

function getConfiguredPackyGroupsUi(providerId) {
  const keys =
    uiState.data?.keys && Object.hasOwn(uiState.data.keys, providerId) && Array.isArray(uiState.data.keys[providerId])
      ? uiState.data.keys[providerId]
      : [];
  const groups = new Set();
  for (const k of keys) {
    if (!k || k.enabled === false || k.groupSource === 'inferred') continue;
    const raw =
      Array.isArray(k.tokenGroups) && k.tokenGroups.length > 0
        ? k.tokenGroups
        : k.tokenGroup
          ? [k.tokenGroup]
          : [];
    for (const entry of raw) {
      const g = String(entry || '').trim().toLowerCase();
      if (g) groups.add(g);
    }
  }
  const prov =
    uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, providerId)
      ? uiState.data.config.providers[providerId]
      : null;
  if (prov?.groupModels && typeof prov.groupModels === 'object') {
    for (const gk of Object.keys(prov.groupModels)) {
      const g = String(gk || '').trim().toLowerCase();
      if (g) groups.add(g);
    }
  }
  return [...groups].sort((a, b) => a.localeCompare(b));
}

function isPackyRestrictedGroupUi(p) {
  if (!isPackyProviderUi(p)) return false;
  return isPackyGroupRestrictedUi(getPackyGroupUi(p));
}

function getPackyRequiredCliUi(p) {
  return getPackyGroupRequiredCliUi(getPackyGroupUi(p));
}

function ensurePackyCatalogLoaded() {
  if (uiState.packyCatalog || uiState.packyCatalogLoading) return;
  const providers = Object.values(uiState.data?.config?.providers || {});
  if (!providers.some((p) => isPackyProviderUi(p))) return;
  const loadSeq = ++uiState.packyCatalogLoadSeq;
  const reqSeq = ++uiState.packyCatalogReqSeq;
  const epoch = uiState.stateEpoch;
  uiState.packyCatalogLoading = true;
  callTool('app_get_packy_catalog', { forceRefresh: false })
    .then((res) => {
      if (reqSeq === uiState.packyCatalogReqSeq && epoch === uiState.stateEpoch && res?.catalog) {
        uiState.packyCatalog = res.catalog;
        if (['keys', 'providers', 'quotas', 'routing'].includes(uiState.tab) && !isEditingFormInput() && !uiState.dragging && !uiState.editingSlot) {
          render({ preserveView: true });
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      if (loadSeq === uiState.packyCatalogLoadSeq) {
        uiState.packyCatalogLoading = false;
      }
    });
}

function providerUsesClaudeFlagsUi(provider, wireApiOverride = '') {
  if (!provider || provider.builtin || provider.kind === 'subscription') return false;
  const wire = String(wireApiOverride || provider.wireApi || 'chat').trim().toLowerCase();
  return wire === 'anthropic';
}

function providerUsesSandboxUi(provider, wireApiOverride = '') {
  if (!provider || provider.builtin || provider.kind === 'subscription' || provider.cli === 'opencode') return false;
  const wire = String(wireApiOverride || provider.wireApi || 'chat').trim().toLowerCase();
  return wire === 'chat' || wire === 'responses';
}

function isRunnerOptionDisabledUi(provider, optValue, tokenGroupOverride = '') {
  if (!provider) return false;
  if (optValue === 'auto') return false;
  const isSub = provider.kind === 'subscription';
  if (optValue === 'opencode') return !(isSub && provider.cli === 'opencode');
  if (optValue === 'dsh' && isSub && provider.cli === 'dsh') return false;
  if (optValue === 'codex' && isSub && provider.cli === 'codex') return false;
  if (optValue === 'pi' && isSub && provider.cli === 'pi') return false;
  if (optValue === 'http' && isSub && provider.cli === 'opencode') return false;
  if (isSub) return true;
  const effGroup =
    typeof isPackyProviderUi === 'function' && isPackyProviderUi(provider)
      ? String(tokenGroupOverride || getPackyGroupUi(provider) || '').trim().toLowerCase()
      : '';
  const isRestricted =
    typeof isPackyGroupRestrictedUi === 'function'
      ? Boolean(effGroup && isPackyGroupRestrictedUi(effGroup))
      : effGroup === 'cc' || effGroup === 'codex' || effGroup === 'codex-sale';
  if (isRestricted) {
    const reqCli =
      typeof getPackyGroupRequiredCliUi === 'function'
        ? getPackyGroupRequiredCliUi(effGroup)
        : effGroup === 'cc'
          ? 'claude'
          : 'codex';
    return reqCli ? optValue !== reqCli : false;
  }
  if (effGroup === 'auto') return false;
  if (optValue === 'pi') return false;
  const isUnified = typeof isUnifiedPackyProviderUi === 'function' && isUnifiedPackyProviderUi(provider);
  const wire = isUnified && effGroup && typeof getPackyGroupRecommendedWireUi === 'function'
    ? getPackyGroupRecommendedWireUi(effGroup)
    : String(provider.wireApi || 'chat').trim().toLowerCase();
  if (wire === 'gemini') return optValue !== 'http';
  if (wire === 'anthropic') return optValue === 'codex' || optValue === 'dsh';
  if (wire === 'chat' || wire === 'responses') return optValue === 'claude';
  return false;
}

function isPackyConsoleUrlUi(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    let host = new URL(/^https?:\/\//iu.test(s) ? s : `https://${s}`).hostname.toLowerCase();
    let hEnd = host.length;
    while (hEnd > 0 && host[hEnd - 1] === '.') hEnd--;
    host = host.slice(0, hEnd);
    return host === 'www.packyapi.ai' || host === 'packyapi.ai' || host === 'docs.packyapi.ai';
  } catch {
    return false;
  }
}

const FORBIDDEN_UI_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString']);

function normalizeUiConcurrency(raw, fallback = 2) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(4, Math.max(2, Math.round(n)));
}

function countEligibleStageModelsUi(stage, mode, routingOverride = null) {
  const cfg = uiState.data?.config;
  if (!cfg) return 0;
  const routing =
    routingOverride && typeof routingOverride === 'object'
      ? routingOverride
      : cfg.routing && typeof cfg.routing === 'object'
        ? cfg.routing
        : null;
  if (!routing) return 0;
  const slots = routing[stage];
  const providers = cfg.providers;
  if (!Array.isArray(slots) || !providers || typeof providers !== 'object') return 0;
  const dedupePairs = mode === 'race' || mode === 'ensemble';
  const seenPairs = new Set();
  const perProvider = new Map();
  let total = 0;
  for (const slot of slots) {
    if (!slot || typeof slot !== 'object' || slot.enabled === false) continue;
    const providerId = slot.providerId;
    if (
      typeof providerId !== 'string' ||
      FORBIDDEN_UI_OBJECT_KEYS.has(providerId) ||
      !Object.hasOwn(providers, providerId)
    ) {
      continue;
    }
    const provider = providers[providerId];
    if (!provider || typeof provider !== 'object' || provider.enabled === false) continue;
    if (provider.kind !== 'subscription' && (slot.runner === 'opencode' || slot.runner === 'agy')) continue;
    if (provider.kind === 'subscription') {
      const subCli = resolveSubscriptionCliUi(provider);
      if (
        slot.runner &&
        slot.runner !== 'auto' &&
        slot.runner !== subCli &&
        !(subCli === 'opencode' && stage === 'plan' && slot.runner === 'http')
      ) {
        continue;
      }
    }
    const effectiveModel = String(slot.model ?? '').trim() || String(provider.defaultModel ?? '').trim();
    const isUnifiedPacky = typeof isUnifiedPackyProviderUi === 'function' && isUnifiedPackyProviderUi(provider);
    const isPacky = typeof isPackyProviderUi === 'function' && isPackyProviderUi(provider);
    const effGroup = isPacky
      ? String(slot.tokenGroup || (typeof getPackyGroupUi === 'function' ? getPackyGroupUi(provider) : '') || '').trim().toLowerCase()
      : '';
    if (isUnifiedPacky && !effGroup) continue;
    const effectiveWire =
      isUnifiedPacky && typeof getPackyGroupRecommendedWireUi === 'function'
        ? getPackyGroupRecommendedWireUi(effGroup)
        : provider.wireApi;
    if ((slot.runner === 'http' || ((slot.runner === 'codex' || slot.runner === 'pi') && provider.kind !== 'subscription')) && effectiveModel === '') continue;
    if (effectiveWire === 'gemini' && provider.kind !== 'subscription' && slot.runner && slot.runner !== 'auto' && slot.runner !== 'http' && slot.runner !== 'pi') continue;
    const isRestricted =
      typeof isPackyGroupRestrictedUi === 'function'
        ? Boolean(effGroup && isPackyGroupRestrictedUi(effGroup))
        : effGroup === 'cc' || effGroup === 'codex' || effGroup === 'codex-sale';
    if (isRestricted) {
      const reqCli =
        typeof getPackyGroupRequiredCliUi === 'function'
          ? getPackyGroupRequiredCliUi(effGroup)
          : effGroup === 'cc'
            ? 'claude'
            : 'codex';
      if (reqCli && slot.runner && slot.runner !== 'auto' && slot.runner !== reqCli) continue;
    }
    if (stage === 'implement' && (slot.runner === 'http' || (effectiveWire === 'gemini' && provider.kind !== 'subscription' && slot.runner !== 'pi'))) continue;
    const cap = provider.kind === 'subscription' ? 1 : 2;
    const used = perProvider.get(providerId) || 0;
    if (used >= cap) continue;
    if (dedupePairs) {
      const pairKey = effGroup
        ? `${providerId}::${effGroup}::${effectiveModel.toLowerCase()}`
        : `${providerId}::${effectiveModel.toLowerCase()}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
    }
    perProvider.set(providerId, used + 1);
    total++;
  }
  return total;
}

function clampRoutingConcurrencies(routing) {
  if (!routing || typeof routing !== 'object') return routing;
  routing.maxParallel = normalizeUiConcurrency(routing.maxParallel, 2);
  const planMode = routing.planMode || 'serial';
  const implementMode = routing.implementMode || 'serial';
  const planMax = Math.max(2, Math.min(4, countEligibleStageModelsUi('plan', planMode, routing)));
  const implementMax = Math.max(2, Math.min(4, countEligibleStageModelsUi('implement', implementMode, routing)));
  routing.planConcurrency = Math.min(
    planMax,
    Math.max(2, normalizeUiConcurrency(routing.planConcurrency, routing.maxParallel)),
  );
  routing.implementConcurrency = Math.min(
    implementMax,
    Math.max(2, normalizeUiConcurrency(routing.implementConcurrency, routing.maxParallel)),
  );
  return routing;
}


function setActivePointerDragCleanup(fn) {
  activePointerDragCleanup = fn;
}

function clearActivePointerDragCleanup(fn) {
  if (activePointerDragCleanup === fn) activePointerDragCleanup = null;
}

const showApplyUpdateToast = (job) => {
  const last = job?.state === 'failed' ? String(job.log || '').trim().split(/\r?\n/u).pop() : '';
  showToast(job?.state === 'failed' ? translateUpdaterLog(last) || tr('actionFailed') : tr('toastUpdateStarted'));
};

if (typeof extensionsOption === 'function') {
  extensions = extensionsOption({
    byId, domId, idAttrs, qs, qsa, panelRoot, topUpdateBtn, FALLBACK_VERSION,
    uiState, tr, esc, callTool, runMutation, showToast, render, renderAfterMutation,
    deferOrRenderForTabs, canSafeBackgroundRender, patchRefreshButtons, startRefreshCooldown,
    getRefreshCooldownMs, renderRefreshButtonMarkup, renderInfoTip, formatQueryTime, formatMoney,
    formatLocalTimestamp, formatQuotaWindowI18n, formatResetCountdownI18n,
    isConfigLockedByActiveRun, isEditingFormInput, openExternalUrl,
    copyTextToClipboard, selectCopyShortcutToast, translateServerMessage, translateUpdaterLog,
    syncHeaderHealth, ensureUpdatePolling, refreshStateAfterUpdate, showApplyUpdateToast,
    writeDismissedUpdateVersion, bumpStateEpoch, filterStaleIncomingCooldowns,
    getConfiguredPackyGroupsUi, isPackyGroupRestrictedUi, isPackyRestrictedGroupUi,
    isUnifiedPackyProviderUi,
  }) || {};
}
if (Array.isArray(extensions?.extraRefreshCooldownKeys)) {
  for (const k of extensions.extraRefreshCooldownKeys) {
    if (k && !Object.hasOwn(uiState.refreshCooldowns, k)) uiState.refreshCooldowns[k] = 0;
  }
}

const tabCtx = {
  byId,
  domId,
  idAttrs,
  qs,
  qsa,
  HOST_LANGUAGE_PREF,
  extensions,
  hostBridge,
  platformProfile,
  showApplyUpdateToast,
  COLAB_AUTH_WAIT_ERROR_CODES,
  FALLBACK_VERSION,
  GRIP_ICON_SVG,
  LOCKED_CONFIG_TABS,
  SUPPORTED_LANGUAGES,
  VALID_LANGUAGE_SET,
  applyIncomingToolResult,
  armColabAuthWatch,
  armColabDriveAuthWatch,
  ensureColabDriveAuthPolling,
  stopColabDriveAuthPolling,
  ensureColabTelemetryTick,
  computeLiveColabSessionTelemetry,
  fetchColabDriveStatus,
  bumpStateEpoch,
  callTool,
  clampPct,
  clampRoutingConcurrencies,
  clearActivePointerDragCleanup,
  clearColabSignedInState,
  cliDisplayName,
  copyConversationId,
  copyTextToClipboard,
  countEligibleStageModelsUi,
  deferOrRenderForTabs,
  effortBadgeLabel,
  effortDisplayName,
  ensureActiveRunPolling,
  ensureCliJobPolling,
  ensureUpdatePolling,
  esc,
  escapeAttrSelectorValue,
  fetchAgyQuota,
  fetchColabFiles,
  fetchColabOverview,
  fetchColabQuota,
  fetchOpencodeQuota,
  fetchProviderQuotas,
  filterStaleIncomingCooldowns,
  flushDeferredDragUpdates,
  flushDeferredEditUpdates,
  formatBytes,
  formatCliJobStateI18n,
  formatDuration,
  formatFailureKindI18n,
  formatLocalTimestamp,
  formatMoney,
  formatQueryTime,
  formatQuotaGroupName,
  formatQuotaWindowI18n,
  formatResetCountdownI18n,
  formatSlotDisplayTitle,
  getActiveRunBranches,
  getActiveRunsList,
  getLocalizedLanguageName,
  getConfiguredPackyGroupsUi,
  getPackyGroupRecommendedWireUi,
  getPackyGroupRequiredCliUi,
  getPackyGroupUi,
  getPackyRequiredCliUi,
  getRefreshCooldownMs,
  getRunModeBadgeLabel,
  getSlotStatusBadge,
  getValidPackyGroups,
  groupRunsIntoTasks,
  isColabAwaitingAuth,
  isConfigLockedByActiveRun,
  isConfigLockedError,
  isEditingFormInput,
  isPackyConsoleUrlUi,
  isPackyGroupRestrictedUi,
  isPackyProviderUi,
  isPackyRestrictedGroupUi,
  isRunnerOptionDisabledUi,
  isUnifiedPackyProviderUi,
  ensurePackyCatalogLoaded,
  normalizeUiConcurrency,
  openExternalUrl,
  panelRoot,
  patchRefreshButtons,
  populateAddSlotDatalist,
  providerDisplayName,
  providerUsesClaudeFlagsUi,
  providerUsesSandboxUi,
  refreshStateAfterUpdate,
  render,
  renderAfterMutation,
  renderEffortOptions,
  renderModelCombo,
  renderRefreshButtonMarkup,
  renderInfoTip,
  renderRunningLockBanner,
  resolveCopyBaseUrlTarget,
  resolveHostLang,
  runMutation,
  runnerDisplayName,
  selectCopyShortcutToast,
  setActivePointerDragCleanup,
  setProviderQuotaLayoutCleanup,
  setTab,
  showToast,
  startRefreshCooldown,
  syncActiveRunsAfterLockError,
  syncColabTabVisibility,
  syncHeaderHealth,
  syncLangFromConfig,
  syncStaticChrome,
  topUpdateBtn,
  tr,
  translateServerMessage,
  translateUpdaterLog,
  triggerBackgroundQuotaSync,
  uiState,
  writeCachedLang,
  writeDismissedUpdateVersion,
};

const routingTab = createRoutingTab(tabCtx);
const providersTab = createProvidersTab(tabCtx);
const keysTab = createKeysTab(tabCtx);
const clisTab = createClisTab(tabCtx);
const colabTab = createColabTab(tabCtx);
const backupTab = createBackupTab(tabCtx);
const runsTab = createRunsTab(tabCtx);
const languageTab = createLanguageTab(tabCtx);
const triggersTab = createTriggersTab(tabCtx);
const statsTab = createStatsTab(tabCtx);

let cachedOverlayScrollbars = null;
let vscrollCleanup = null;

function usesOverlayScrollbars() {
  if (cachedOverlayScrollbars !== null) return cachedOverlayScrollbars;
  if (!document.body) return false;
  const probe = document.createElement('div');
  probe.style.position = 'absolute';
  probe.style.top = '-9999px';
  probe.style.left = '-9999px';
  probe.style.width = '100px';
  probe.style.height = '100px';
  probe.style.overflowY = 'scroll';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  document.body.appendChild(probe);
  const probeWidth = probe.offsetWidth;
  const gutterWidth = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  if (probeWidth > 0) {
    cachedOverlayScrollbars = gutterWidth === 0;
    return cachedOverlayScrollbars;
  }
  return false;
}

function cleanupCustomVScrollbars() {
  if (!vscrollCleanup) return;
  const cleanup = vscrollCleanup;
  vscrollCleanup = null;
  cleanup();
}

function bindCustomVScrollbars(root) {
  cleanupCustomVScrollbars();
  const rails = [...root.querySelectorAll('.vscroll-rail[data-vscroll-for]')];
  if (rails.length === 0) return;
  const isOverlay = usesOverlayScrollbars();
  const controller = new AbortController();
  const { signal } = controller;
  const observers = [];
  const rafIds = new Set();
  let activeDragCount = 0;

  vscrollCleanup = () => {
    controller.abort();
    for (const id of rafIds) cancelAnimationFrame(id);
    rafIds.clear();
    for (const observer of observers) observer.disconnect();
    observers.length = 0;
    if (activeDragCount > 0) {
      activeDragCount = 0;
      uiState.dragging = false;
    }
  };

  const flushDeferredToolResult = () => flushDeferredDragUpdates();

  for (const rail of rails) {
    const targetId = rail.dataset.vscrollFor;
    const scroller = rail.parentElement?.querySelector(`[data-scroll-id="${targetId}"]`);
    const thumb = rail.querySelector('.vscroll-thumb');
    if (!scroller || !thumb) continue;

    if (!isOverlay) {
      rail.hidden = true;
      scroller.classList.remove('runs-overlay-scroll');
      scroller.classList.add('runs-classic-scroll');
      continue;
    }
    rail.hidden = false;
    scroller.classList.remove('runs-classic-scroll');
    scroller.classList.add('runs-overlay-scroll');

    const getTrackMetrics = () => {
      const style = getComputedStyle(rail);
      const padTop = parseFloat(style.paddingTop) || 0;
      const padBottom = parseFloat(style.paddingBottom) || 0;
      const borderTop = parseFloat(style.borderTopWidth) || 0;
      const borderBottom = parseFloat(style.borderBottomWidth) || 0;
      const rect = rail.getBoundingClientRect();
      return {
        top: rect.top + borderTop + padTop,
        height: Math.max(0, rect.height - borderTop - borderBottom - padTop - padBottom),
      };
    };

    const sync = () => {
      const { height: trackH } = getTrackMetrics();
      if (trackH <= 0) return;
      const clientH = scroller.clientHeight;
      const scrollH = scroller.scrollHeight;
      if (scrollH <= clientH + 1) {
        rail.dataset.scrollable = 'false';
        thumb.style.height = `${trackH}px`;
        thumb.style.transform = 'translateY(0px)';
        return;
      }
      rail.dataset.scrollable = 'true';
      const thumbH = Math.max(28, Math.min(trackH, Math.round((clientH / scrollH) * trackH)));
      const maxScroll = scrollH - clientH;
      const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / maxScroll)) : 0;
      const top = Math.round(ratio * Math.max(0, trackH - thumbH));
      thumb.style.height = `${thumbH}px`;
      thumb.style.transform = `translateY(${top}px)`;
    };

    let syncRaf = null;
    const scheduleSync = () => {
      if (syncRaf !== null) return;
      syncRaf = requestAnimationFrame(() => {
        if (syncRaf !== null) rafIds.delete(syncRaf);
        syncRaf = null;
        sync();
      });
      rafIds.add(syncRaf);
    };

    scroller.addEventListener('scroll', scheduleSync, { passive: true, signal });
    scroller.addEventListener('toggle', scheduleSync, { capture: true, signal });
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(scheduleSync);
      observer.observe(scroller);
      observer.observe(rail);
      observers.push(observer);
    }

    let dragState = null;
    const finishDrag = (ev) => {
      if (!dragState) return;
      if (ev && ev.pointerId !== undefined && ev.pointerId !== dragState.pointerId) return;
      const state = dragState;
      dragState = null;
      state.moveTarget.removeEventListener('pointermove', state.onMove);
      state.moveTarget.removeEventListener('pointerup', finishDrag);
      state.moveTarget.removeEventListener('pointercancel', finishDrag);
      rail.removeEventListener('lostpointercapture', finishDrag);
      rail.classList.remove('is-dragging');
      try {
        if (state.captured && rail.hasPointerCapture?.(state.pointerId)) {
          rail.releasePointerCapture(state.pointerId);
        }
      } catch {
        // ignore pointer capture release errors
      }
      if (activeDragCount > 0) {
        activeDragCount--;
      }
      uiState.dragging = activeDragCount > 0;
      if (activeDragCount === 0) flushDeferredToolResult();
    };

    rail.addEventListener(
      'pointerdown',
      (ev) => {
        if (ev.button !== 0 || dragState) return;
        if (rail.dataset.scrollable === 'false') return;
        const metrics = getTrackMetrics();
        const trackH = metrics.height;
        if (trackH <= 0) return;
        const maxScroll = scroller.scrollHeight - scroller.clientHeight;
        if (maxScroll <= 0) return;
        const thumbH = Math.max(28, Math.min(trackH, thumb.offsetHeight || 28));
        const maxTop = Math.max(0, trackH - thumbH);
        if (maxTop <= 0) return;

        ev.preventDefault();
        let captured = false;
        try {
          rail.setPointerCapture(ev.pointerId);
          captured = Boolean(rail.hasPointerCapture?.(ev.pointerId));
        } catch {
          // fall back to window listeners when pointer capture is unavailable
        }
        activeDragCount++;
        uiState.dragging = true;
        rail.classList.add('is-dragging');
        const startY = ev.clientY;
        let startTop = Math.min(1, Math.max(0, scroller.scrollTop / maxScroll)) * maxTop;
        if (ev.target !== thumb) {
          startTop = Math.max(0, Math.min(maxTop, ev.clientY - metrics.top - thumbH / 2));
          scroller.scrollTop = (startTop / maxTop) * maxScroll;
          sync();
        }
        const onMove = (moveEv) => {
          if (moveEv.pointerId !== ev.pointerId) return;
          const current = getTrackMetrics();
          if (current.height <= 0) return;
          const currentMaxScroll = scroller.scrollHeight - scroller.clientHeight;
          const currentThumbH = Math.max(28, Math.min(current.height, thumb.offsetHeight || 28));
          const currentMaxTop = Math.max(0, current.height - currentThumbH);
          if (currentMaxScroll <= 0 || currentMaxTop <= 0) return;
          const nextTop = Math.max(0, Math.min(currentMaxTop, startTop + (moveEv.clientY - startY)));
          scroller.scrollTop = (nextTop / currentMaxTop) * currentMaxScroll;
          sync();
        };
        const moveTarget = captured ? rail : window;
        dragState = { pointerId: ev.pointerId, onMove, moveTarget, captured };
        moveTarget.addEventListener('pointermove', onMove, { signal });
        moveTarget.addEventListener('pointerup', finishDrag, { signal });
        moveTarget.addEventListener('pointercancel', finishDrag, { signal });
        if (captured) {
          rail.addEventListener('lostpointercapture', finishDrag, { signal });
        }
      },
      { signal },
    );

    sync();
  }
}

function escapeAttrSelectorValue(val) {
  return String(val ?? '')
    .replace(/\\/gu, '\\\\')
    .replace(/"/gu, '\\"')
    .replace(/\r/gu, '\\d ')
    .replace(/\n/gu, '\\a ')
    .replace(/\f/gu, '\\c ');
}

function captureFocusSelector(root) {
  const el = document.activeElement;
  if (!el || !root || !root.contains(el)) return null;
  if (el.id) return `[id="${escapeAttrSelectorValue(el.id)}"]`;
  if (el.dataset?.taskKey) return `[data-task-key="${escapeAttrSelectorValue(el.dataset.taskKey)}"]`;
  if (el.dataset?.scrollId) return `[data-scroll-id="${escapeAttrSelectorValue(el.dataset.scrollId)}"]`;
  if (el.dataset?.copyConvId) return `[data-copy-conv-id="${escapeAttrSelectorValue(el.dataset.copyConvId)}"]`;
  if (el.dataset?.cancelRun !== undefined) return `[data-cancel-run="${escapeAttrSelectorValue(el.dataset.cancelRun)}"]`;
  if (el.dataset?.selectProvider) return `[data-select-provider="${escapeAttrSelectorValue(el.dataset.selectProvider)}"]`;
  if (el.dataset?.selectKeyPool) return `[data-select-key-pool="${escapeAttrSelectorValue(el.dataset.selectKeyPool)}"]`;
  if (el.dataset?.editSlot) return `[data-edit-slot="${escapeAttrSelectorValue(el.dataset.editSlot)}"]`;
  if (el.dataset?.saveSlotEdit) return `[data-save-slot-edit="${escapeAttrSelectorValue(el.dataset.saveSlotEdit)}"]`;
  if (el.dataset?.dragStage && el.dataset?.dragIndex !== undefined) {
    return `.drag-handle[data-drag-stage="${escapeAttrSelectorValue(el.dataset.dragStage)}"][data-drag-index="${escapeAttrSelectorValue(el.dataset.dragIndex)}"]`;
  }
  if (el.dataset?.triggerMode) return `[data-trigger-mode="${escapeAttrSelectorValue(el.dataset.triggerMode)}"]`;
  if (el.dataset?.keyDragIndex !== undefined) {
    return `.key-drag-handle[data-key-drag-index="${escapeAttrSelectorValue(el.dataset.keyDragIndex)}"]`;
  }
  if (el.dataset?.providerQuotaDragId) {
    return `[data-provider-quota-drag-id="${escapeAttrSelectorValue(el.dataset.providerQuotaDragId)}"]`;
  }
  if (el.dataset?.pqSearch) {
    return `[data-pq-search="${escapeAttrSelectorValue(el.dataset.pqSearch)}"]`;
  }
  if (el.dataset?.pqFilter) {
    return `[data-pq-filter="${escapeAttrSelectorValue(el.dataset.pqFilter)}"]`;
  }
  if (el.dataset?.stageMode) return `[data-stage-mode="${escapeAttrSelectorValue(el.dataset.stageMode)}"]`;
  if (el.dataset?.stageConcurrency) return `[data-stage-concurrency="${escapeAttrSelectorValue(el.dataset.stageConcurrency)}"]`;
  if (el.dataset?.refreshKey) return `[data-refresh-key="${escapeAttrSelectorValue(el.dataset.refreshKey)}"]`;
  if (el.dataset?.selectLang) return `[data-select-lang="${escapeAttrSelectorValue(el.dataset.selectLang)}"]`;
  return null;
}

let runsOrientationCleanup = null;

function cleanupRunsTaskListOrientation() {
  if (!runsOrientationCleanup) return;
  const cleanup = runsOrientationCleanup;
  runsOrientationCleanup = null;
  cleanup();
}

function syncRunsTaskListOrientation() {
  cleanupRunsTaskListOrientation();
  const listEl = panelRoot?.querySelector('.runs-task-list');
  if (!listEl) return;
  const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 680px)') : null;
  const apply = (isHorizontal) => {
    listEl.setAttribute('aria-orientation', isHorizontal ? 'horizontal' : 'vertical');
  };
  if (!mq) {
    apply(typeof window.innerWidth === 'number' && window.innerWidth <= 680);
    return;
  }
  apply(Boolean(mq.matches));
  const onChange = (ev) => apply(Boolean(ev.matches));
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', onChange);
    runsOrientationCleanup = () => mq.removeEventListener('change', onChange);
  } else if (typeof mq.addListener === 'function') {
    mq.addListener(onChange);
    runsOrientationCleanup = () => mq.removeListener(onChange);
  }
}

let activePointerDragCleanup = null;

function cleanupActivePointerDrag() {
  if (!activePointerDragCleanup) return;
  const fn = activePointerDragCleanup;
  activePointerDragCleanup = null;
  try {
    fn();
  } catch {
    uiState.dragging = false;
  }
}

let providerQuotaLayoutCleanup = null;

function setProviderQuotaLayoutCleanup(fn) {
  cleanupProviderQuotaLayoutObserver();
  providerQuotaLayoutCleanup = typeof fn === 'function' ? fn : null;
}

function cleanupProviderQuotaLayoutObserver() {
  if (!providerQuotaLayoutCleanup) return;
  const fn = providerQuotaLayoutCleanup;
  providerQuotaLayoutCleanup = null;
  try {
    fn();
  } catch {
    // ignore
  }
}

function render({ preserveView = false } = {}) {
  if (disposed) return;
  syncStaticChrome();
  patchRefreshButtons();
  if (!uiState.data) {
    cleanupActivePointerDrag();
    cleanupProviderQuotaLayoutObserver();
    cleanupRunsTaskListOrientation();
    cleanupCustomVScrollbars();
    if (!byId('btn-retry-connect')) {
      panelRoot.innerHTML = `<div class="loading-box">${esc(tr('loadingState'))}</div>`;
    }
    return;
  }
  uiState.pendingRenderAfterEdit = false;
  if (isConfigLockedByActiveRun()) {
    uiState.editingSlot = null;
  }
  syncHeaderHealth();
  syncColabTabVisibility();
  ensureCliJobPolling();
  ensureUpdatePolling();
  ensureActiveRunPolling();
  ensureColabAuthPolling();

  let prevPanelScroll = 0;
  let prevWinScroll = 0;
  let openDetailsState = null;
  let openDetailsIndices = null;
  let logPreScrollMap = null;
  let scrollPositions = null;
  let prevFocusSelector = null;
  if (preserveView) {
    prevFocusSelector = captureFocusSelector(panelRoot);
    prevPanelScroll = panelRoot.scrollTop;
    prevWinScroll = window.scrollY;
    scrollPositions = new Map();
    panelRoot.querySelectorAll('[data-scroll-id]').forEach((el) => {
      const id = el.dataset.scrollId;
      if (!id) return;
      scrollPositions.set(id, { scrollTop: el.scrollTop, scrollLeft: el.scrollLeft });
    });
    openDetailsState = new Map();
    openDetailsIndices = [];
    const detailsEls = [...panelRoot.querySelectorAll('details')];
    detailsEls.forEach((el, i) => {
      if (el.dataset?.transientDisclosure === '1' || el.classList?.contains?.('packy-group-picker')) {
        return;
      }
      if (el.dataset.detailsId) {
        openDetailsState.set(el.dataset.detailsId, {
          open: Boolean(el.open),
          defaultOpen: el.dataset.defaultOpen ?? null,
        });
      } else if (el.open) {
        openDetailsIndices.push(i);
      }
    });
    logPreScrollMap = new Map();
    panelRoot.querySelectorAll('.log-pre[data-log-pre-id]').forEach((pre) => {
      const atBottom = pre.scrollHeight - pre.clientHeight - pre.scrollTop <= 16;
      logPreScrollMap.set(pre.dataset.logPreId, { scrollTop: pre.scrollTop, atBottom });
    });
  }

  cleanupActivePointerDrag();
  cleanupProviderQuotaLayoutObserver();
  cleanupRunsTaskListOrientation();
  cleanupCustomVScrollbars();
  if (uiState.tab === 'quotas') panelRoot.innerHTML = routingTab.renderQuotasTab();
  else if (uiState.tab === 'routing') panelRoot.innerHTML = routingTab.renderRoutingTab();
  else if (uiState.tab === 'providers') panelRoot.innerHTML = providersTab.renderProvidersTab();
  else if (uiState.tab === 'keys') panelRoot.innerHTML = keysTab.renderKeysTab();
  else if (uiState.tab === 'clis') panelRoot.innerHTML = clisTab.renderClisTab();
  else if (uiState.tab === 'colab') panelRoot.innerHTML = colabTab.renderColabTab();
  else if (uiState.tab === 'triggers') panelRoot.innerHTML = triggersTab.renderTriggersTab();
  else if (uiState.tab === 'stats') panelRoot.innerHTML = statsTab.renderStatsTab();
  else if (uiState.tab === 'backup') panelRoot.innerHTML = backupTab.renderBackupTab();
  else if (uiState.tab === 'runs') panelRoot.innerHTML = runsTab.renderRunsTab();
  else if (uiState.tab === 'language') panelRoot.innerHTML = languageTab.renderLanguageTab();

  if (preserveView) {
    const nextDetails = panelRoot.querySelectorAll('details');
    if (openDetailsState && openDetailsState.size > 0) {
      nextDetails.forEach((el) => {
        if (el.dataset.detailsId && openDetailsState.has(el.dataset.detailsId)) {
          const saved = openDetailsState.get(el.dataset.detailsId);
          if (saved && typeof saved === 'object') {
            if (saved.defaultOpen === '0' && el.dataset.defaultOpen === '1') {
              el.open = true;
            } else {
              el.open = Boolean(saved.open);
            }
          } else {
            el.open = Boolean(saved);
          }
        }
      });
    }
    if (openDetailsIndices && openDetailsIndices.length > 0) {
      for (const idx of openDetailsIndices) {
        const el = nextDetails[idx];
        if (
          el &&
          !el.dataset?.detailsId &&
          el.dataset?.transientDisclosure !== '1' &&
          !el.classList?.contains?.('packy-group-picker')
        ) {
          el.open = true;
        }
      }
    }
    if (logPreScrollMap && logPreScrollMap.size > 0) {
      panelRoot.querySelectorAll('.log-pre[data-log-pre-id]').forEach((pre) => {
        const saved = logPreScrollMap.get(pre.dataset.logPreId);
        if (!saved) return;
        pre.scrollTop = saved.atBottom ? pre.scrollHeight : saved.scrollTop;
      });
    }
    if (scrollPositions && scrollPositions.size > 0) {
      panelRoot.querySelectorAll('[data-scroll-id]').forEach((el) => {
        const saved = scrollPositions.get(el.dataset.scrollId);
        if (!saved) return;
        el.scrollTop = saved.scrollTop;
        el.scrollLeft = saved.scrollLeft;
      });
    }
    panelRoot.scrollTop = prevPanelScroll;
    if (prevWinScroll > 0) window.scrollTo(0, prevWinScroll);
  }

  bindPanelEvents();
  bindCustomVScrollbars(panelRoot);
  syncRunsTaskListOrientation();
  if (preserveView && prevFocusSelector) {
    const focusTarget = panelRoot.querySelector(prevFocusSelector);
    if (focusTarget && typeof focusTarget.focus === 'function') {
      try {
        focusTarget.focus({ preventScroll: true });
      } catch {
        // ignore focus restore failures
      }
    }
  }
  patchRefreshButtons();
  ensureColabTelemetryTick();
}

function populateAddSlotDatalist(stage, providerId, tokenGroupOverride = undefined) {
  const form = qs(`[data-add-slot-form="${stage}"]`);
  const combo = form?.querySelector('[data-model-combo]');
  const modelInput = form?.querySelector('.add-slot-model');
  const runnerSel = form?.querySelector('.add-slot-runner');
  const effortField = form?.querySelector('.add-slot-effort-field');
  const effortSel = form?.querySelector('.add-slot-effort');
  const packyGroupField = form?.querySelector('.add-slot-packy-group-field');
  const packyGroupSel = form?.querySelector('.add-slot-packy-group');
  const prov =
    uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, providerId)
      ? uiState.data.config.providers[providerId]
      : null;
  const isUnifiedPacky = isUnifiedPackyProviderUi(prov);
  let resolvedGroup = '';
  if (packyGroupField) {
    packyGroupField.hidden = !isUnifiedPacky;
  }
  if (isUnifiedPacky && packyGroupSel) {
    const rawGroups = getConfiguredPackyGroupsUi(providerId);
    const groups = extensions?.routing?.filterSlotPackyGroups
      ? extensions.routing.filterSlotPackyGroups(stage, rawGroups, prov)
      : rawGroups;
    const prevSelected =
      tokenGroupOverride !== undefined
        ? String(tokenGroupOverride || '').trim().toLowerCase()
        : String(packyGroupSel.value || '').trim().toLowerCase();
    resolvedGroup = groups.includes(prevSelected) ? prevSelected : groups[0] || '';
    packyGroupSel.innerHTML =
      groups.length === 0
        ? `<option value="">${esc(tr('packyNoConfirmedGroupsHint'))}</option>`
        : groups
            .map(
              (g) =>
                `<option value="${esc(g)}" ${g === resolvedGroup ? 'selected' : ''}>${esc(g)}</option>`,
            )
            .join('');
    packyGroupSel.disabled = groups.length === 0 || isConfigLockedByActiveRun();
  }
  if (combo) {
    combo.dataset.providerId = providerId || '';
    combo.dataset.tokenGroup = resolvedGroup;
    const menu = combo.querySelector('.model-combo-menu');
    if (menu) menu.hidden = true;
  }
  if (modelInput) {
    const { all } = getModelOptionsForProvider(providerId, resolvedGroup);
    modelInput.value = isUnifiedPacky ? all[0] || '' : prov?.defaultModel || all[0] || '';
  }
  if (runnerSel) {
    const isSub = prov?.kind === 'subscription';
    const isOpencodeSub = isSub && prov?.cli === 'opencode';
    runnerSel.disabled = (isSub && !isOpencodeSub) || isConfigLockedByActiveRun();
    if (isSub && !isOpencodeSub) {
      runnerSel.value = 'auto';
    }
    for (const opt of runnerSel.options) {
      opt.disabled = isRunnerOptionDisabledUi(prov, opt.value, resolvedGroup);
    }
    if (isRunnerOptionDisabledUi(prov, runnerSel.value, resolvedGroup)) {
      runnerSel.value = 'auto';
    }
  }
  if (effortField) {
    const isAgy = prov?.cli === 'agy';
    effortField.hidden = isAgy;
    if (isAgy && effortSel) effortSel.value = '';
  }
}

function bindModelCombos() {
  const combos = [...panelRoot.querySelectorAll('[data-model-combo]')];
  const closeAll = (except = null) => {
    combos.forEach((c) => {
      if (c === except) return;
      const m = c.querySelector('.model-combo-menu');
      if (m) m.hidden = true;
      const inp = c.querySelector('input[type="text"]');
      if (inp) {
        inp.setAttribute('aria-expanded', 'false');
        inp.removeAttribute?.('aria-activedescendant');
      }
    });
  };

  combos.forEach((combo) => {
    const input = combo.querySelector('input[type="text"]');
    const toggleBtn = combo.querySelector('.model-combo-toggle');
    const menu = combo.querySelector('.model-combo-menu');
    if (!input || !toggleBtn || !menu) return;

    const setMenuOpen = (open) => {
      menu.hidden = !open;
      input.setAttribute('aria-expanded', String(Boolean(open)));
      if (!open) input.removeAttribute?.('aria-activedescendant');
    };

    let activeIndex = -1;
    let suppressFocusRender = false;
    const optIdPrefix = menu.id ? `${menu.id}-opt-` : `combo-opt-${Math.random().toString(36).slice(2, 8)}-`;

    const renderOptions = (filterQuery = '') => {
      const pid = combo.dataset.providerId || '';
      const tGroup = combo.dataset.tokenGroup || '';
      const { pinned, others, selectedSet } = getModelOptionsForProvider(pid, tGroup);
      const q = String(filterQuery || '').trim().toLowerCase();
      const filterList = (arr) =>
        q ? arr.filter((m) => typeof m === 'string' && m.toLowerCase().includes(q)) : arr.filter((m) => typeof m === 'string');
      const fPinned = filterList(pinned);
      const fOthers = filterList(others);

      if (fPinned.length === 0 && fOthers.length === 0) {
        setMenuOpen(false);
        return;
      }

      const curVal = input.value.trim();
      const renderItem = (m, itemIdx) => {
        const isSelected = m === curVal;
        const isStarred = selectedSet?.has(m);
        return `<button type="button" id="${esc(optIdPrefix + itemIdx)}" role="option" tabindex="-1" aria-selected="${isSelected ? 'true' : 'false'}" class="model-combo-opt ${isSelected ? 'is-selected' : ''}" data-combo-val="${esc(m)}" title="${esc(m)}">
          <span class="model-combo-label">${esc(m)}</span>
          ${isStarred ? '<span class="model-combo-dot" aria-hidden="true"></span>' : ''}
        </button>`;
      };

      const MAX_COMBO_ITEMS = 100;
      const totalCount = fPinned.length + fOthers.length;
      const shownPinned = fPinned.slice(0, MAX_COMBO_ITEMS);
      const remainingCap = Math.max(0, MAX_COMBO_ITEMS - shownPinned.length);
      const shownOthers = fOthers.slice(0, remainingCap);
      const shownCount = shownPinned.length + shownOthers.length;

      let html = shownPinned.map((m, i) => renderItem(m, i)).join('');
      if (shownPinned.length > 0 && shownOthers.length > 0) {
        html += '<div class="model-combo-sep"></div>';
      }
      html += shownOthers.map((m, i) => renderItem(m, shownPinned.length + i)).join('');
      if (totalCount > shownCount) {
        html += `<div class="model-combo-hint">${esc(tr('modelsTruncatedHint', { shown: shownCount, total: totalCount }))}</div>`;
      }
      menu.innerHTML = html;
      activeIndex = -1;
      input.removeAttribute?.('aria-activedescendant');

      const rect = combo.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const shouldFlipUp = spaceBelow < 220 && rect.top > spaceBelow;
      menu.classList.toggle('open-up', shouldFlipUp);
      menu.classList.remove('align-right');
      menu.style.maxWidth = '';
      setMenuOpen(true);

      const menuRect = menu.getBoundingClientRect();
      if (menuRect.right > window.innerWidth - 12) {
        const availRight = Math.max(rect.width, window.innerWidth - rect.left - 12);
        const availLeft = Math.max(rect.width, rect.right - 12);
        if (rect.right >= menuRect.width + 12 || availLeft > availRight) {
          menu.classList.add('align-right');
          if (menuRect.width > availLeft) {
            menu.style.maxWidth = `${Math.floor(availLeft)}px`;
          }
        } else {
          menu.style.maxWidth = `${Math.floor(availRight)}px`;
        }
      }

      // Scroll currently selected item into view cleanly
      const selectedEl = menu.querySelector('.model-combo-opt.is-selected');
      if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' });
    };

    let pointerInMenu = false;
    const clearPointerFlag = (restoreFocus = true) => {
      pointerInMenu = false;
      window.removeEventListener('pointerup', clearPointerFlag);
      window.removeEventListener('pointercancel', clearPointerFlag);
      if (restoreFocus !== false && !menu.hidden && !combo.contains(document.activeElement) && input.isConnected && !input.disabled) {
        suppressFocusRender = true;
        try {
          input.focus({ preventScroll: true });
        } finally {
          suppressFocusRender = false;
        }
      }
    };

    const pickOption = (val) => {
      clearPointerFlag(false);
      input.value = val;
      setMenuOpen(false);
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    menu.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      pointerInMenu = true;
      window.addEventListener('pointerup', clearPointerFlag, { once: true });
      window.addEventListener('pointercancel', clearPointerFlag, { once: true });
      const opt = ev.target.closest?.('[data-combo-val]');
      if (!opt) return;
      ev.preventDefault();
    });

    menu.addEventListener('click', (ev) => {
      const opt = ev.target.closest?.('[data-combo-val]');
      if (!opt) return;
      ev.preventDefault();
      pickOption(opt.dataset.comboVal);
    });

    input.addEventListener('focus', () => {
      if (input.disabled || suppressFocusRender) return;
      closeAll(combo);
      // Always show full unfiltered model list on focus so pre-filled values never hide other models
      renderOptions('');
    });

    input.addEventListener('click', () => {
      if (input.disabled) return;
      if (menu.hidden) {
        closeAll(combo);
        renderOptions('');
      }
    });

    input.addEventListener('input', () => {
      if (input.disabled) return;
      renderOptions(input.value);
    });

    input.addEventListener('blur', () => {
      setTimeout(() => {
        if (pointerInMenu) return;
        if (!combo.contains(document.activeElement)) {
          setMenuOpen(false);
        }
      }, 140);
    });

    combo.addEventListener?.('focusout', () => {
      setTimeout(() => {
        if (pointerInMenu) return;
        if (!combo.contains(document.activeElement)) {
          setMenuOpen(false);
        }
      }, 0);
    });

    input.addEventListener('keydown', (ev) => {
      const items = [...menu.querySelectorAll('.model-combo-opt')];
      if (ev.key === 'Escape') {
        setMenuOpen(false);
        return;
      }
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        if (menu.hidden) {
          renderOptions('');
          return;
        }
        if (items.length === 0) return;
        activeIndex = (activeIndex + 1) % items.length;
        items.forEach((el, i) => el.classList.toggle('is-highlighted', i === activeIndex));
        if (items[activeIndex].id) input.setAttribute('aria-activedescendant', items[activeIndex].id);
        items[activeIndex].scrollIntoView({ block: 'nearest' });
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (menu.hidden || items.length === 0) return;
        activeIndex = activeIndex <= 0 ? items.length - 1 : activeIndex - 1;
        items.forEach((el, i) => el.classList.toggle('is-highlighted', i === activeIndex));
        if (items[activeIndex].id) input.setAttribute('aria-activedescendant', items[activeIndex].id);
        items[activeIndex].scrollIntoView({ block: 'nearest' });
      } else if (ev.key === 'Enter' && !menu.hidden && activeIndex >= 0 && items[activeIndex]) {
        ev.preventDefault();
        pickOption(items[activeIndex].dataset.comboVal);
      }
    });

    toggleBtn.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      if (toggleBtn.disabled || input.disabled) return;
      if (!menu.hidden) {
        setMenuOpen(false);
      } else {
        closeAll(combo);
        input.focus();
        renderOptions('');
      }
    });
  });
}


const supportsNativePopoverApi = () =>
  typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');

const supportsCssAnchorArea = () =>
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('position-area', 'block-end') &&
  CSS.supports('position-try-fallbacks', 'flip-block');

function positionInfoTipPopover(popover, trigger) {
  if (!popover || !trigger) return;
  popover.dataset.anchorMode = 'js';
  const trigRect = trigger.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const margin = 12;
  const gap = 6;
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  let top = trigRect.bottom + gap;
  if (top + popRect.height > vh - margin && trigRect.top - gap - popRect.height >= margin) {
    top = trigRect.top - gap - popRect.height;
  }
  top = Math.max(margin, Math.min(top, vh - popRect.height - margin));
  let left = trigRect.left;
  if (left + popRect.width > vw - margin) {
    left = trigRect.right - popRect.width;
  }
  left = Math.max(margin, Math.min(left, vw - popRect.width - margin));
  popover.style.top = `${Math.round(top)}px`;
  popover.style.left = `${Math.round(left)}px`;
}

function closeAllFallbackInfoTips(exceptPopover = null) {
  panelRoot?.querySelectorAll?.('.info-tip-popover.is-open').forEach((pop) => {
    if (pop === exceptPopover) return;
    pop.classList.remove('is-open');
    pop.style.top = '';
    pop.style.left = '';
    delete pop.dataset.anchorMode;
    const popId = pop.dataset.infoTipPopover || '';
    if (popId) {
      const trig = panelRoot.querySelector(`[data-info-tip-trigger="${escapeAttrSelectorValue(popId)}"]`);
      trig?.setAttribute('aria-expanded', 'false');
    }
  });
}

if (!supportsNativePopoverApi()) {
  addDocListener('pointerdown', (ev) => {
    if (disposed) return;
    if (ev.target?.closest?.('.info-tip, .packy-group-more-wrap')) return;
    closeAllFallbackInfoTips();
  });
  addDocListener('keydown', (ev) => {
    if (disposed || ev.key !== 'Escape') return;
    const openPop = panelRoot?.querySelector?.('.info-tip-popover.is-open');
    if (!openPop) return;
    const popId = openPop.dataset.infoTipPopover || '';
    closeAllFallbackInfoTips();
    if (popId) {
      const trig = panelRoot.querySelector(`[data-info-tip-trigger="${escapeAttrSelectorValue(popId)}"]`);
      trig?.focus?.({ preventScroll: true });
    }
  });
}

function bindInfoTips() {
  const nativePopover = supportsNativePopoverApi();
  const anchorArea = supportsCssAnchorArea();
  panelRoot.querySelectorAll('[data-info-tip-popover]').forEach((popover) => {
    const popId = popover.dataset.infoTipPopover || '';
    if (!popId) return;
    const safePopId = escapeAttrSelectorValue(popId);
    const trigger = panelRoot.querySelector(`[data-info-tip-trigger="${safePopId}"]`);
    const closeBtn = popover.querySelector(`[data-info-tip-close="${safePopId}"]`);

    trigger?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (nativePopover) return;
      const wasOpen = popover.classList.contains('is-open');
      closeAllFallbackInfoTips(popover);
      if (wasOpen) {
        popover.classList.remove('is-open');
        popover.style.top = '';
        popover.style.left = '';
        delete popover.dataset.anchorMode;
        trigger.setAttribute('aria-expanded', 'false');
      } else {
        popover.classList.add('is-open');
        trigger.setAttribute('aria-expanded', 'true');
        positionInfoTipPopover(popover, trigger);
      }
    });

    if (nativePopover) {
      popover.addEventListener('beforetoggle', (ev) => {
        if (ev.newState === 'open' && anchorArea) {
          popover.dataset.anchorMode = 'css';
        }
      });
      popover.addEventListener('toggle', (ev) => {
        const isOpen = ev.newState === 'open';
        trigger?.setAttribute('aria-expanded', String(isOpen));
        if (isOpen && trigger) {
          if (anchorArea) {
            popover.dataset.anchorMode = 'css';
            const trigRect = trigger.getBoundingClientRect();
            const popRect = popover.getBoundingClientRect();
            const vDist = Math.min(
              Math.abs(popRect.top - trigRect.bottom),
              Math.abs(trigRect.top - popRect.bottom),
            );
            if (!Number.isFinite(vDist) || vDist > 48) {
              positionInfoTipPopover(popover, trigger);
            }
          } else {
            positionInfoTipPopover(popover, trigger);
          }
        } else {
          popover.style.top = '';
          popover.style.left = '';
          delete popover.dataset.anchorMode;
        }
      });
    }

    closeBtn?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!nativePopover) {
        popover.classList.remove('is-open');
        popover.style.top = '';
        popover.style.left = '';
        delete popover.dataset.anchorMode;
        trigger?.setAttribute('aria-expanded', 'false');
      }
      queueMicrotask(() => {
        if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      });
    });
  });
}

function bindPanelEvents() {
  bindModelCombos();
  bindInfoTips();
  // Cross-tab shortcut links
  panelRoot.querySelectorAll('[data-goto-tab]').forEach((el) => {
    el.addEventListener('click', () => {
      if (el.dataset.gotoTab === 'keys' && el.dataset.gotoKeyPool) {
        uiState.selectedKeyPool = el.dataset.gotoKeyPool;
      }
      setTab(el.dataset.gotoTab);
    });
  });
  panelRoot.querySelectorAll('[data-goto-provider]').forEach((el) => {
    el.addEventListener('click', () => {
      uiState.selectedProvider = el.dataset.gotoProvider;
      uiState.providerPickerMode = null;
      uiState.modelSearch = '';
      setTab('providers');
    });
  });

  panelRoot.querySelectorAll('[data-open-ext]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.openExt;
      if (url && typeof openExternalUrl === 'function') void openExternalUrl(url);
    });
  });

  panelRoot.querySelectorAll('[data-copy-cli-cmd]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cmd = btn.dataset.copyCliCmd || '';
      if (!cmd) return;
      if (btn.dataset.colabLoginCmd === '1') {
        armColabAuthWatch();
      }
      if (btn.dataset.colabDriveLoginCmd === '1') {
        armColabDriveAuthWatch();
      }
      const toastKey = btn.dataset.copyToastKey === 'toastColabSshCopied' ? 'toastColabSshCopied' : 'toastCommandCopied';
      const ok = await copyTextToClipboard(cmd);
      showToast(ok ? tr(toastKey) : selectCopyShortcutToast());
    });
  });

  const copyCmdHint = tr('clickToCopyCommand');
  panelRoot.querySelectorAll('.cmd-code').forEach((codeEl) => {
    const rawCmd = (codeEl.dataset.copyCmd || codeEl.textContent || '').trim();
    if (!rawCmd) return;
    if (!codeEl.hasAttribute('tabindex')) codeEl.setAttribute('tabindex', '0');
    if (!codeEl.hasAttribute('role')) codeEl.setAttribute('role', 'button');
    if (!codeEl.hasAttribute('title')) codeEl.setAttribute('title', copyCmdHint);
    if (!codeEl.hasAttribute('aria-label')) {
      codeEl.setAttribute('aria-label', `${codeEl.getAttribute('title') || copyCmdHint}: ${rawCmd}`);
    }

    const triggerCopy = async () => {
      const cmd = (codeEl.dataset.copyCmd || codeEl.textContent || '').trim();
      if (!cmd) return;
      if (codeEl.dataset.colabLoginCmd === '1') {
        armColabAuthWatch();
      }
      if (codeEl.dataset.colabDriveLoginCmd === '1') {
        armColabDriveAuthWatch();
      }
      const toastKey =
        codeEl.dataset.copyToastKey === 'toastCopied'
          ? 'toastCopied'
          : codeEl.dataset.copyToastKey === 'toastColabSshCopied'
            ? 'toastColabSshCopied'
            : 'toastCommandCopied';
      const ok = await copyTextToClipboard(cmd);
      if (ok) {
        codeEl.classList.add('is-copied');
        if (codeEl._msCopyTimer) clearTimeout(codeEl._msCopyTimer);
        codeEl._msCopyTimer = setTimeout(() => {
          codeEl.classList.remove('is-copied');
          codeEl._msCopyTimer = null;
        }, 1400);
      }
      showToast(ok ? tr(toastKey) : selectCopyShortcutToast());
    };

    codeEl.addEventListener('click', () => {
      const sel =
        typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
      const selectedText = sel && !sel.isCollapsed ? String(sel.toString() || '').trim() : '';
      if (selectedText && sel.anchorNode && codeEl.contains(sel.anchorNode)) {
        return;
      }
      void triggerCopy();
    });

    codeEl.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      ev.preventDefault();
      void triggerCopy();
    });
  });

  languageTab.bindLanguageTabEvents();
  routingTab.bindQuotasTabEvents();
  routingTab.bindRoutingTabEvents();
  colabTab.bindColabTabEvents();
  backupTab.bindBackupTabEvents();
  providersTab.bindProvidersTabEvents();
  keysTab.bindKeysTabEvents();
  clisTab.bindClisTabEvents();
  triggersTab.bindTriggersTabEvents();
  statsTab.bindStatsTabEvents();
  runsTab.bindRunsTabEvents();
}

// ---- Top-level tab & host lifecycle ----
const tabButtons = [...qsa('.tab-btn')];
tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => setTab(btn.dataset.tab));
});

qs('.tabbar')?.addEventListener('keydown', (ev) => {
  const tag = ev.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const visibleTabs = tabButtons.filter((b) => !b.hidden);
  if (visibleTabs.length === 0) return;
  const curIdx = visibleTabs.findIndex((b) => b.dataset.tab === uiState.tab);
  let nextIdx = -1;
  if (ev.key === 'ArrowRight') nextIdx = (curIdx + 1 + visibleTabs.length) % visibleTabs.length;
  else if (ev.key === 'ArrowLeft') nextIdx = (curIdx - 1 + visibleTabs.length) % visibleTabs.length;
  else if (ev.key === 'Home') nextIdx = 0;
  else if (ev.key === 'End') nextIdx = visibleTabs.length - 1;
  if (nextIdx >= 0 && visibleTabs[nextIdx]?.dataset.tab) {
    ev.preventDefault();
    setTab(visibleTabs[nextIdx].dataset.tab, { focusTab: true });
  }
});

function openUpdaterEntry() {
  setTab('runs');
  const detailsEl = panelRoot.querySelector('details[data-details-id="updater-panel"]');
  if (detailsEl) {
    detailsEl.open = true;
    if (typeof detailsEl.scrollIntoView === 'function') {
      detailsEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }
}

topUpdateBtn?.addEventListener('click', async () => {
  if (typeof extensions?.onTopUpdateClick === 'function') {
    return extensions.onTopUpdateClick({ topUpdateBtn, openUpdaterEntry });
  }
  const uSt = uiState.data?.updaterStatus;
  if (uSt?.job?.state === 'running' || uSt?.hasUpdate || uSt?.state === 'update_available' || uSt?.lastCheck?.hasUpdate) {
    openUpdaterEntry();
    return;
  }
  if (uiState.updateChecking) return;
  uiState.updateChecking = true;
  topUpdateBtn.disabled = true;
  const checkBtn = byId('btn-check-update');
  if (checkBtn) checkBtn.disabled = true;
  const epoch = uiState.stateEpoch;
  try {
    const res = await callTool('app_check_update', {});
    if (epoch !== uiState.stateEpoch) return;
    if (uiState.data) uiState.data.updaterStatus = res.updaterStatus;
    const hasUpd = Boolean(res.updaterStatus?.hasUpdate || res.updaterStatus?.state === 'update_available' || res.updaterStatus?.lastCheck?.hasUpdate);
    const msg = res.updaterStatus?.lastCheck?.message || (hasUpd ? tr('updaterAvailable', { ver: res.updaterStatus.latestVersion }) : (res.updaterStatus?.error || tr('toastCheckDone')));
    showToast(msg);
    if (uiState.dragging || uiState.editingSlot || uiState.inFlightMutations > 0 || isEditingFormInput()) {
      if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
      else uiState.pendingRenderAfterEdit = true;
      syncHeaderHealth();
    } else if (hasUpd) {
      openUpdaterEntry();
    } else if (uiState.tab === 'runs') {
      render({ preserveView: true });
    } else {
      syncHeaderHealth();
    }
  } catch (e) {
    if (epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
  } finally {
    uiState.updateChecking = false;
    topUpdateBtn.disabled = false;
    const liveCheckBtn = byId('btn-check-update');
    if (liveCheckBtn) {
      liveCheckBtn.disabled = uiState.data?.updaterStatus?.job?.state === 'running';
    }
  }
});

function collectEligibleQuotaTasks({ forceRefresh = false, onTaskDone = null } = {}) {
  const tasks = [];
  const keys = [];
  const taskOpts = {
    forceRefresh,
    silent: true,
    suppressRender: true,
    startCooldownOnFinish: forceRefresh,
    onDone: onTaskDone,
  };
  if (typeof extensions !== 'undefined' && typeof extensions?.collectExtraQuotaTasks === 'function') {
    const extra = extensions.collectExtraQuotaTasks({ forceRefresh, taskOpts, uiState, getRefreshCooldownMs });
    if (Array.isArray(extra?.tasks)) tasks.push(...extra.tasks);
    if (Array.isArray(extra?.keys)) keys.push(...extra.keys);
  }
  const agyVisible = extensions?.routing?.isAgyQuotaVisible
    ? extensions.routing.isAgyQuotaVisible(uiState.data)
    : true;
  if (agyVisible && uiState.data?.clis?.agy?.installed && (!forceRefresh || getRefreshCooldownMs('agy') <= 0)) {
    tasks.push(fetchAgyQuota(taskOpts));
    keys.push('agy');
  }
  const hasOpencodeWithKey = Object.values(uiState.data?.config?.providers || {}).some(
    (p) =>
      p &&
      p.cli === 'opencode' &&
      p.enabled &&
      uiState.data?.keys &&
      Object.hasOwn(uiState.data.keys, p.id) &&
      Array.isArray(uiState.data.keys[p.id]) &&
      uiState.data.keys[p.id].some((k) => k && typeof k === 'object'),
  );
  if (hasOpencodeWithKey && (!forceRefresh || getRefreshCooldownMs('opencode') <= 0)) {
    tasks.push(fetchOpencodeQuota(taskOpts));
    keys.push('opencode');
  }
  const hasPaygWithKey = Object.values(uiState.data?.config?.providers || {}).some(
    (p) =>
      p &&
      p.kind === 'payg' &&
      p.enabled &&
      uiState.data?.keys &&
      Object.hasOwn(uiState.data.keys, p.id) &&
      Array.isArray(uiState.data.keys[p.id]) &&
      uiState.data.keys[p.id].some((k) => k && typeof k === 'object'),
  );
  if (hasPaygWithKey && (!forceRefresh || getRefreshCooldownMs('providers') <= 0)) {
    tasks.push(fetchProviderQuotas(taskOpts));
    keys.push('providers');
  }
  if (
    uiState.data?.config?.colabMonitor?.enabled &&
    uiState.data?.clis?.colab?.installed &&
    (!forceRefresh || getRefreshCooldownMs('colab') <= 0)
  ) {
    tasks.push(fetchColabQuota(taskOpts));
    keys.push('colab');
  }
  return { tasks, keys };
}

async function triggerBackgroundQuotaSync() {
  const { tasks } = collectEligibleQuotaTasks({ forceRefresh: false });
  if (tasks.length === 0) return;

  const prevExtra = extensions?.snapshotExtraQuota ? extensions.snapshotExtraQuota(uiState) : null;
  const prevAgy = uiState.data?.agyQuota;
  const prevOc = uiState.data?.opencodeQuota;
  const prevColab = uiState.data?.colabQuota;
  const prevPq = uiState.data?.providerQuotas;
  const settled = await Promise.allSettled(tasks);
  const anyUpdated = settled.some((r) => r.status === 'fulfilled' && r.value === true);
  const snapshotChanged =
    Boolean(extensions?.hasExtraQuotaChanged?.(prevExtra, uiState)) ||
    uiState.data?.agyQuota !== prevAgy ||
    uiState.data?.opencodeQuota !== prevOc ||
    uiState.data?.colabQuota !== prevColab ||
    uiState.data?.providerQuotas !== prevPq;
  if (anyUpdated || snapshotChanged) {
    deferOrRenderForTabs(['quotas', 'routing', 'keys']);
  } else if (['quotas', 'routing', 'keys'].includes(uiState.tab)) {
    patchRefreshButtons();
  }
}

topRefreshBtn?.addEventListener('click', async () => {
  if (uiState.allRefreshing) return;
  if (getRefreshCooldownMs('all') > 0) {
    showToast(tr('toastRefreshCooldown'));
    return;
  }
  uiState.allRefreshing = true;
  patchRefreshButtons();
  const epoch = bumpStateEpoch();
  let tasks = [];
  let keys = [];
  try {
    const hasStatic = Boolean(uiState.data?.providerTemplates?.length && uiState.data?.wireApiOptions?.length);
    const freshRaw = await callTool('app_get_state', { refreshClis: false, includeStatic: !hasStatic });
    const fresh = normalizeStatePayload(freshRaw);
    if (epoch !== uiState.stateEpoch) return;
    uiState.selectedModelsDraft = {};
    uiState.data = hasStatic
      ? {
          ...fresh,
          providerTemplates: uiState.data.providerTemplates,
          wireApiOptions: uiState.data.wireApiOptions,
          packyMeta: uiState.data.packyMeta,
        }
      : fresh;
    syncLangFromConfig(uiState.data?.config);
    if (uiState.tab === 'stats') {
      void statsTab.fetchTokenStats({ silent: true });
    }
    // Sync UI immediately after app_get_state so DOM never desyncs during slow quota refreshes
    if (!uiState.dragging && !uiState.editingSlot && uiState.inFlightMutations === 0 && !isEditingFormInput()) {
      render({ preserveView: true });
    } else {
      if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
      else uiState.pendingRenderAfterEdit = true;
      syncHeaderHealth({ withChrome: true });
      ensureCliJobPolling();
      ensureUpdatePolling();
      ensureActiveRunPolling();
    }

    const collected = collectEligibleQuotaTasks({
      forceRefresh: true,
      onTaskDone: () => {
        if (epoch !== uiState.stateEpoch) return;
        deferOrRenderForTabs(['quotas', 'routing', 'keys']);
        syncHeaderHealth();
      },
    });
    tasks = collected.tasks;
    keys = collected.keys;
    let succeededKeys = [];
    if (tasks.length > 0) {
      const settled = await Promise.allSettled(tasks);
      if (epoch !== uiState.stateEpoch) return;
      succeededKeys = keys.filter((_, i) => settled[i]?.status === 'fulfilled' && settled[i].value === true);
    }

    deferOrRenderForTabs(['quotas', 'routing', 'keys']);
    syncHeaderHealth({ withChrome: true });
    ensureCliJobPolling();
    ensureUpdatePolling();
    ensureActiveRunPolling();
    if (tasks.length > 0 && succeededKeys.length === keys.length) {
      showToast(tr('toastAllRefreshed'));
    } else {
      showToast(tr('toastStateRefreshed'));
    }
    // Individual succeeded cards already started their own countdown immediately on completion.
    startRefreshCooldown(['all']);
  } catch (e) {
    if (epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
  } finally {
    uiState.allRefreshing = false;
    patchRefreshButtons();
  }
});


function applyIncomingToolResult(result) {
  if (!result?.structuredContent?.config) return;
  const prev = uiState.data || {};
  const next = normalizeStatePayload(result.structuredContent);
  bumpStateEpoch();
  uiState.selectedModelsDraft = {};
  uiState.data = {
    ...next,
    providerTemplates: next.providerTemplates || prev.providerTemplates,
    wireApiOptions: next.wireApiOptions || prev.wireApiOptions,
    packyMeta: next.packyMeta || prev.packyMeta,
  };
  syncLangFromConfig(uiState.data?.config);
  syncColabTabVisibility();
  render();
  triggerBackgroundQuotaSync();
}

const cleanupTimers = () => {
  if (uiState.cliPollTimer) clearInterval(uiState.cliPollTimer);
  if (uiState.updatePollTimer) clearInterval(uiState.updatePollTimer);
  if (uiState.activeRunTimer) clearInterval(uiState.activeRunTimer);
  if (uiState.colabCreatePollTimer) clearInterval(uiState.colabCreatePollTimer);
  stopColabAuthPolling();
  stopColabDriveAuthPolling();
  stopColabTelemetryTick();
  stopRefreshCooldownTicker();
  clearTimeout(toastTimer);
  uiState.cliPollTimer = null;
  uiState.updatePollTimer = null;
  uiState.activeRunTimer = null;
  uiState.colabCreatePollTimer = null;
};

const cleanupPageResources = () => {
  cleanupTimers();
  cleanupActivePointerDrag();
  cleanupProviderQuotaLayoutObserver();
  cleanupRunsTaskListOrientation();
  cleanupCustomVScrollbars();
};

addWindowListener("focus", handleColabReturnFocus);
addDocListener("visibilitychange", () => {
  if (disposed) return;
  if (document.hidden) {
    stopRefreshCooldownTicker();
    cleanupTimers();
  } else {
    patchRefreshButtons();
    ensureRefreshCooldownTicker();
    if (uiState.data) {
      ensureCliJobPolling();
      ensureUpdatePolling();
      ensureActiveRunPolling();
      ensureColabAuthPolling();
      ensureColabDriveAuthPolling();
      ensureColabTelemetryTick();
      handleColabReturnFocus();
      applyLiveHostLocaleIfFollowing();
    }
  }
});

let lastPanelActionPointerDownAt = 0;
panelRoot?.addEventListener(
  "pointerdown",
  (ev) => {
    if (ev.target?.closest?.('button, label, a, summary, [role="button"], input[type="submit"]')) {
      lastPanelActionPointerDownAt = Date.now();
    }
  },
  { capture: true },
);

// Reposition or hide any open JS-anchored info-tip popover when scrolling or resizing
const syncOpenJsInfoTips = () => {
  if (disposed || !panelRoot) return;
  const openJs = panelRoot.querySelectorAll('.info-tip-popover[data-anchor-mode="js"]');
  if (!openJs || openJs.length === 0) return;
  openJs.forEach((pop) => {
    const isShowing = pop.classList.contains('is-open') || pop.matches?.(':popover-open');
    if (!isShowing) return;
    const popId = pop.dataset?.infoTipPopover;
    const trig = popId
      ? panelRoot.querySelector(`[data-info-tip-trigger="${escapeAttrSelectorValue(popId)}"]`)
      : pop.closest?.('.info-tip, .packy-group-more-wrap')?.querySelector?.('.info-tip-btn, .packy-group-more-btn');
    if (!trig || !trig.isConnected) return;
    const r = trig.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) {
      if (typeof pop.hidePopover === 'function') {
        try { pop.hidePopover(); } catch {}
      }
      pop.classList.remove('is-open');
      delete pop.dataset.anchorMode;
      trig.setAttribute('aria-expanded', 'false');
      return;
    }
    positionInfoTipPopover(pop, trig);
  });
};
panelRoot?.addEventListener("scroll", syncOpenJsInfoTips, { capture: true, passive: true });
addWindowListener("resize", syncOpenJsInfoTips);

// Track unsaved text edits inside active tab forms so clicking a sibling checkbox or blurring
// does not immediately flush a deferred background render and wipe unsaved input values.
panelRoot?.addEventListener("input", (ev) => {
  const el = ev.target;
  if (!el) return;
  if (el.matches?.('input[type="text"], input[type="password"], input[type="url"], input[type="number"], textarea')) {
    uiState.dirtyFormTab = uiState.tab;
  }
});

function flushDeferredEditUpdates() {
  if (uiState.inFlightMutations > 0 || isEditingFormInput() || uiState.dragging || uiState.editingSlot) return;
  if (uiState.dirtyFormTab && uiState.dirtyFormTab === uiState.tab) return;
  if (uiState.pendingToolResult) {
    const deferred = uiState.pendingToolResult;
    uiState.pendingToolResult = null;
    uiState.pendingRenderAfterEdit = false;
    applyIncomingToolResult(deferred);
    return;
  }
  if (!uiState.pendingRenderAfterEdit) return;
  uiState.pendingRenderAfterEdit = false;
  if (uiState.data) render({ preserveView: true });
}

panelRoot?.addEventListener("focusout", () => {
  if (!uiState.pendingRenderAfterEdit && !uiState.pendingToolResult) return;
  const elapsed = Date.now() - lastPanelActionPointerDownAt;
  const delay = elapsed >= 0 && elapsed < 350 ? Math.max(0, 350 - elapsed) : 0;
  setTimeout(() => {
    if (!disposed) flushDeferredEditUpdates();
  }, delay);
});

addDocListener("pointerdown", (ev) => {
  if (disposed) return;
  const hitEl =
    typeof Element !== "undefined" && ev.target instanceof Element
      ? ev.target
      : ev.target?.closest
        ? ev.target
        : ev.target?.parentElement;
  if (!hitEl?.closest?.("[data-model-combo]")) {
    qsa(".model-combo-menu:not([hidden])").forEach((m) => {
      m.hidden = true;
      const inp = m.closest?.("[data-model-combo]")?.querySelector('input[type="text"]');
      if (inp) {
        inp.setAttribute("aria-expanded", "false");
        inp.removeAttribute?.("aria-activedescendant");
      }
    });
  }
  const activePackyPicker = hitEl?.closest?.(".packy-group-picker");
  qsa(".packy-group-picker[open]").forEach((picker) => {
    if (picker === activePackyPicker) return;
    picker.open = false;
  });
});

async function boot() {
  syncStaticChrome({ force: true });
  if (uiState.tab && uiState.tab !== "quotas") {
    qsa(".tab-btn").forEach((btn) => {
      const active = btn.dataset.tab === uiState.tab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
      btn.tabIndex = active ? 0 : -1;
    });
    panelRoot?.setAttribute("aria-labelledby", domId(`tab-${uiState.tab}`));
  }
  try {
    if (!uiState.connected && typeof hostBridge.connect === 'function') {
      const initialHostLocale = await hostBridge.connect();
      if (disposed) return;
      uiState.connected = true;
      const validLoc = pickFirstValidLocale(initialHostLocale);
      if (validLoc) uiState.latestHostLocale = validLoc;
      applyLiveHostLocaleIfFollowing(validLoc);
    }
    if (!uiState.data) {
      const epoch = bumpStateEpoch();
      const fresh = await callTool("app_get_state", { refreshClis: false });
      if (disposed || epoch !== uiState.stateEpoch) return;
      uiState.data = normalizeStatePayload(fresh);
      hydrateColabOverviewFromState(uiState.data);
      if (hostBridge.initialLang && VALID_LANGUAGE_SET.has(hostBridge.initialLang)) {
        uiState.lang = hostBridge.initialLang;
      } else {
        syncLangFromConfig(uiState.data?.config);
      }
      if (hostBridge.initialEditPresetId) {
        const presets = Array.isArray(uiState.data?.config?.colabMonitor?.presets)
          ? uiState.data.config.colabMonitor.presets
          : [];
        const found = presets.find((p) => p && p.id === hostBridge.initialEditPresetId);
        if (found) {
          uiState.colabPresetEditingId = found.id;
          uiState.colabPresetDraft = {
            ...found,
            fallbackChain: Array.isArray(found.fallbackChain)
              ? found.fallbackChain.map((tier) => (tier && typeof tier === "object" ? { ...tier } : tier))
              : [],
            keywordsText: Array.isArray(found.keywords) ? found.keywords.join(", ") : "",
          };
        }
      }
      render();
      if (uiState.tab === "stats") {
        void statsTab.fetchTokenStats();
      }
      if (!hostBridge.initialColabOverview) {
        triggerBackgroundQuotaSync();
      }
      const uncached = Object.values(uiState.data?.clis || {}).some((c) => c && c.checkedAt === null);
      if (uncached && !hostBridge.initialColabOverview) {
        const detectEpoch = uiState.stateEpoch;
        const detectSeq = ++uiState.cliDetectReqSeq;
        const prevClis = { ...(uiState.data?.clis || {}) };
        const prevAgyInstalled = Boolean(prevClis.agy?.installed);
        const prevColabInstalled = Boolean(prevClis.colab?.installed);
        void callTool("app_cli_detect", { checkLatest: false })
          .then((det) => {
            if (
              disposed ||
              !uiState.data ||
              detectEpoch !== uiState.stateEpoch ||
              detectSeq !== uiState.cliDetectReqSeq ||
              !det?.clis
            ) {
              return;
            }
            uiState.data.clis = det.clis;
            deferOrRenderForTabs(["quotas", "routing", "providers", "keys", "clis", "colab"]);
            const agyVisible = extensions?.routing?.isAgyQuotaVisible
              ? extensions.routing.isAgyQuotaVisible(uiState.data)
              : true;
            if (
              (agyVisible && !prevAgyInstalled && Boolean(det.clis?.agy?.installed)) ||
              (!prevColabInstalled &&
                Boolean(det.clis?.colab?.installed) &&
                Boolean(uiState.data?.config?.colabMonitor?.enabled)) ||
              Boolean(extensions?.shouldSyncExtraQuotaAfterCliDetect?.(prevClis, det.clis, uiState.data))
            ) {
              triggerBackgroundQuotaSync();
            }
          })
          .catch(() => {});
      }
    }
  } catch (err) {
    if (disposed) return;
    panelRoot.innerHTML = `<div class="loading-box">
      <div>${esc(tr("initFailed", { error: err?.message || String(err) }))}</div>
      <div class="loading-box-actions">
        <button type="button" class="btn btn-primary btn-sm" ${idAttrs("btn-retry-connect")}>${esc(tr("btnRetryConnect"))}</button>
      </div>
    </div>`;
    byId("btn-retry-connect")?.addEventListener("click", () => {
      panelRoot.innerHTML = `<div class="loading-box">${esc(tr("loadingState"))}</div>`;
      void boot();
    });
  }
}

let unsubReconnect = null;
if (typeof hostBridge.onReconnect === "function") {
  unsubReconnect = hostBridge.onReconnect(() => {
    if (disposed) return;
    void refreshStateAfterUpdate();
  });
}

function applyLiveHostLocaleIfFollowing(rawLocale = '') {
  if (disposed || uiState.langPref !== HOST_LANGUAGE_PREF) return;
  const nextLang = resolveHostLang(rawLocale);
  if (nextLang === uiState.lang) return;
  uiState.lang = nextLang;
  if (uiState.data && !uiState.dragging && !uiState.editingSlot && uiState.inFlightMutations === 0 && !isEditingFormInput()) {
    render({ preserveView: true });
  } else {
    syncStaticChrome();
    if (uiState.data) {
      syncHeaderHealth();
      if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
      else uiState.pendingRenderAfterEdit = true;
    }
  }
}

addWindowListener("languagechange", () => {
  applyLiveHostLocaleIfFollowing();
});
if (!scoped) {
  addWindowListener("pagehide", cleanupPageResources);
  addWindowListener("beforeunload", cleanupPageResources);
}

let unsubHostLocale = null;
if (typeof hostBridge.onHostLocaleChange === "function") {
  unsubHostLocale = hostBridge.onHostLocaleChange((nextRawLocale) => {
    const valid = pickFirstValidLocale(nextRawLocale);
    if (valid) uiState.latestHostLocale = valid;
    applyLiveHostLocaleIfFollowing(valid || nextRawLocale);
  });
}

let unsubToolResult = null;
if (typeof hostBridge.onToolResult === "function") {
  unsubToolResult = hostBridge.onToolResult((result) => {
    if (disposed) return;
    if (result?.structuredContent?.config) {
      if (uiState.dragging || uiState.editingSlot || uiState.inFlightMutations > 0 || isEditingFormInput()) {
        uiState.pendingToolResult = result;
        if (!uiState.dragging) uiState.pendingRenderAfterEdit = true;
        return;
      }
      applyIncomingToolResult(result);
    }
  });
}

void boot();

return {
  dispose() {
    if (disposed) return;
    disposed = true;
    bumpStateEpoch();
    cleanupPageResources();
    for (const fn of globalCleanupFns) {
      try { fn(); } catch { /* ignore */ }
    }
    globalCleanupFns.length = 0;
    if (typeof unsubReconnect === "function") {
      try { unsubReconnect(); } catch { /* ignore */ }
    }
    if (typeof unsubHostLocale === "function") {
      try { unsubHostLocale(); } catch { /* ignore */ }
    }
    if (typeof unsubToolResult === "function") {
      try { unsubToolResult(); } catch { /* ignore */ }
    }
  },
};
}
