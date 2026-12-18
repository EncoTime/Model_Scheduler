import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

import { evaluateDeepSeekPeakPricing } from '../server/deepseek-pricing.mjs';
import {
  SUPPORTED_LANGUAGES,
  VALID_LANGUAGE_SET,
  formatCliJobStateI18n,
  formatFailureKindI18n,
  formatQuotaWindowI18n,
  formatResetCountdownI18n,
  getHtmlLang,
  getLocalizedLanguageName,
  t,
  translateServerMessage,
} from './i18n.js';

const app = new App({ name: 'Model_Scheduler', version: '1.0.0' }, {});

function readCachedLang() {
  try {
    const saved = window.localStorage?.getItem('model_scheduler_lang');
    if (saved && VALID_LANGUAGE_SET.has(saved)) return saved;
  } catch {
    // ignore storage access errors in sandboxed iframes
  }
  return 'zh';
}

function writeCachedLang(lang) {
  try {
    window.localStorage?.setItem('model_scheduler_lang', lang);
  } catch {
    // ignore
  }
}

const uiState = {
  lang: readCachedLang(),
  tab: 'routing',
  selectedProvider: 'agy',
  selectedKeyPool: 'subscriptions',
  providerPickerMode: null, // null | 'list' | 'form'
  providerPickerSearch: '',
  providerDraft: null, // { templateId, name, defaultBaseUrl, baseUrl, wireApi, cli }
  modelSearch: '',
  diagnosticsText: '',
  logsOpen: false,
  logsLoading: false,
  logEntries: [],
  logFilterLevel: 'all',
  logFilterCategory: 'all',
  exportText: '',
  importText: '',
  importFeedback: null, // { ok: boolean, message: string }
  quotaLoading: false,
  opencodeQuotaLoading: false,
  livePricingLoading: false,
  providerQuotaLoading: false,
  packyCatalog: null, // cached result of app_get_packy_catalog
  packyCatalogLoading: false,
  editingSlot: null, // { stage, index } | null
  confirmUninstallCliId: null, // string | null
  busy: false,
  data: null,
  cliPollTimer: null,
  cliPollInFlight: false,
  updatePollTimer: null,
  updatePollInFlight: false,
};

const tr = (key, vars) => t(uiState.lang, key, vars);

const panelRoot = document.getElementById('panel-root');
const toastEl = document.getElementById('toast');
const versionEl = document.getElementById('plugin-version');
const healthDotEl = document.getElementById('global-health-dot');
const topUpdateBtn = document.getElementById('btn-top-update');
const topRefreshBtn = document.getElementById('btn-refresh-all');

let toastTimer = null;
function showToast(msg) {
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
    .replace(/"/gu, '&quot;');
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatQuotaGroupName(name) {
  return String(name ?? '').trim().replace(/\bmodels\b/giu, 'Models');
}

function syncLangFromConfig(config) {
  const cfgLang = config?.uiLanguage;
  if (cfgLang && VALID_LANGUAGE_SET.has(cfgLang)) {
    uiState.lang = cfgLang;
    writeCachedLang(cfgLang);
  }
}

function syncStaticChrome() {
  document.documentElement.lang = getHtmlLang(uiState.lang);
  if (healthDotEl) healthDotEl.title = tr('healthTitle');
  if (topRefreshBtn) topRefreshBtn.textContent = tr('topRefresh');

  const tabLabels = {
    routing: tr('tabRouting'),
    providers: tr('tabProviders'),
    keys: tr('tabKeys'),
    clis: tr('tabClis'),
    triggers: tr('tabTriggers'),
    backup: tr('tabBackup'),
    runs: tr('tabRuns'),
    language: tr('tabLanguage'),
  };
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const label = tabLabels[btn.dataset.tab];
    if (label) btn.textContent = label;
  });
}

function formatMoney(amount, currency = 'USD') {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '';
  const sym = currency === 'CNY' ? '¥' : currency === 'EUR' ? '€' : '$';
  return `${sym}${amount.toFixed(2)}`;
}

async function fetchProviderQuotas({ providerId = '', forceRefresh = false, silent = true } = {}) {
  if (uiState.providerQuotaLoading) return;
  const hasPayg = Object.values(uiState.data?.config?.providers || {}).some((p) => p.kind === 'payg' && p.enabled);
  if (!hasPayg && !providerId) return;
  uiState.providerQuotaLoading = true;
  render();
  try {
    const args = providerId ? { providerId, forceRefresh } : { forceRefresh };
    const res = await callTool('app_refresh_provider_quotas', args);
    if (uiState.data && res.providerQuotas) {
      uiState.data.providerQuotas = res.providerQuotas;
    }
    if (!silent) showToast(tr('toastBalanceRefreshed'));
  } catch (e) {
    if (!silent) showToast(e.message);
  } finally {
    uiState.providerQuotaLoading = false;
    render();
  }
}

async function fetchAgyQuota({ forceRefresh = false, silent = true } = {}) {
  if (!uiState.data?.clis?.agy?.installed || uiState.quotaLoading) return;
  uiState.quotaLoading = true;
  render();
  try {
    const res = await callTool('app_refresh_agy_quota', { forceRefresh });
    if (uiState.data) {
      uiState.data.agyQuota = res.agyQuota;
    }
    if (!silent) {
      showToast(res.agyQuota?.ok ? tr('toastQuotaRefreshed') : tr('toastQuotaChecked'));
    }
  } catch (e) {
    if (!silent) showToast(e.message);
  } finally {
    uiState.quotaLoading = false;
    render();
  }
}

async function fetchOpencodeQuota({ forceRefresh = false, silent = true } = {}) {
  if (uiState.opencodeQuotaLoading) return;
  const hasOpencode = Object.values(uiState.data?.config?.providers || {}).some(
    (p) => p && p.cli === 'opencode' && p.enabled,
  );
  if (!hasOpencode) return;
  uiState.opencodeQuotaLoading = true;
  render();
  try {
    const res = await callTool('app_refresh_opencode_quota', { forceRefresh });
    if (uiState.data) {
      uiState.data.opencodeQuota = res.opencodeQuota;
    }
    if (!silent) {
      showToast(res.opencodeQuota?.ok ? tr('toastQuotaRefreshed') : tr('toastQuotaChecked'));
    }
  } catch (e) {
    if (!silent) showToast(e.message);
  } finally {
    uiState.opencodeQuotaLoading = false;
    render();
  }
}

async function fetchLivePricing({ forceRefresh = false } = {}) {
  if (uiState.livePricingLoading) return;
  const providers = Object.values(uiState.data?.config?.providers || {}).filter((p) => p && p.enabled);
  const needsPricing = providers.some(
    (p) =>
      isPackyProviderUi(p) ||
      p.cli === 'opencode' ||
      p.templateId === 'opencode' ||
      p.templateId === 'deepseek' ||
      /api\.deepseek\.com/iu.test(String(p.baseUrl || p.defaultBaseUrl || '')),
  );
  if (!needsPricing) return;
  uiState.livePricingLoading = true;
  try {
    const res = await callTool('app_refresh_live_pricing', { forceRefresh });
    if (uiState.data && res.livePricing) {
      uiState.data.livePricing = res.livePricing;
      // Avoid interrupting inline slot editing or text input focus
      if (!uiState.editingSlot && (uiState.tab === 'routing' || uiState.tab === 'providers')) {
        render();
      }
    }
  } catch {
    // Offline fallback stays silent; local rules remain active
  } finally {
    uiState.livePricingLoading = false;
  }
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText = res?.structuredContent?.error || res?.content?.[0]?.text || tr('actionFailed');
    throw new Error(errText);
  }
  return res?.structuredContent ?? {};
}

function syncHeaderHealth() {
  syncStaticChrome();
  if (!uiState.data) return;
  versionEl.textContent = `v${uiState.data.pluginVersion || '1.0.0'}`;
  const clis = Object.values(uiState.data.clis || {});
  const anyInstalled = clis.some((c) => c.installed);
  const hasCooldown = Object.keys(uiState.data.cooldowns || {}).length > 0;
  healthDotEl.className = `brand-dot ${anyInstalled && !hasCooldown ? 'ok' : 'warn'}`;

  if (topUpdateBtn) {
    const mpManaged = Boolean(uiState.data.updaterStatus?.installChannel?.managed);
    topUpdateBtn.hidden = mpManaged;
    if (!mpManaged) {
      const chk = uiState.data.updaterStatus?.lastCheck;
      const job = uiState.data.updaterStatus?.job;
      if (job?.state === 'running') {
        topUpdateBtn.textContent = tr('topUpdating');
        topUpdateBtn.className = 'btn btn-primary btn-sm';
      } else if (chk?.hasUpdate && chk.latestVersion) {
        topUpdateBtn.textContent = tr('topUpdateTo', { version: chk.latestVersion });
        topUpdateBtn.className = 'btn btn-primary btn-sm';
      } else {
        topUpdateBtn.textContent = tr('topCheckUpdate');
        topUpdateBtn.className = 'btn btn-ghost btn-sm';
      }
    }
  }
}

function isEditingFormInput() {
  const el = document.activeElement;
  if (!el || !panelRoot.contains(el)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function ensureUpdatePolling() {
  const running = uiState.data?.updaterStatus?.job?.state === 'running';
  if (running && !uiState.updatePollTimer) {
    uiState.updatePollTimer = setInterval(async () => {
      if (uiState.updatePollInFlight) return;
      uiState.updatePollInFlight = true;
      try {
        const res = await callTool('app_update_status', {});
        if (res.updaterStatus && uiState.data) {
          uiState.data.updaterStatus = res.updaterStatus;
          if (uiState.tab === 'runs' && !isEditingFormInput()) {
            render();
          } else {
            syncHeaderHealth();
          }
          const st = res.updaterStatus.job?.state;
          if (st !== 'running') {
            clearInterval(uiState.updatePollTimer);
            uiState.updatePollTimer = null;
            if (st === 'succeeded') {
              showToast(tr('toastUpdateDoneReloading'));
              setTimeout(() => window.location.reload(), 1200);
            }
          }
        }
      } catch {
        clearInterval(uiState.updatePollTimer);
        uiState.updatePollTimer = null;
      } finally {
        uiState.updatePollInFlight = false;
      }
    }, 1500);
  } else if (!running && uiState.updatePollTimer) {
    clearInterval(uiState.updatePollTimer);
    uiState.updatePollTimer = null;
  }
}

function ensureCliJobPolling() {
  const clis = Object.values(uiState.data?.clis || {});
  const running = clis.some((c) => c.installJob?.state === 'running');
  if (running && !uiState.cliPollTimer) {
    uiState.cliPollTimer = setInterval(async () => {
      if (uiState.cliPollInFlight) return;
      uiState.cliPollInFlight = true;
      try {
        const res = await callTool('app_cli_job_status', {});
        if (res.clis && uiState.data) {
          uiState.data.clis = res.clis;
          if (uiState.tab === 'clis' && !isEditingFormInput()) {
            render();
          } else {
            syncHeaderHealth();
          }
          const stillRunning = Object.values(res.clis).some((c) => c.installJob?.state === 'running');
          if (!stillRunning) {
            clearInterval(uiState.cliPollTimer);
            uiState.cliPollTimer = null;
          }
        }
      } catch {
        clearInterval(uiState.cliPollTimer);
        uiState.cliPollTimer = null;
      } finally {
        uiState.cliPollInFlight = false;
      }
    }, 1800);
  } else if (!running && uiState.cliPollTimer) {
    clearInterval(uiState.cliPollTimer);
    uiState.cliPollTimer = null;
  }
}

function setTab(tabName) {
  uiState.tab = tabName;
  uiState.editingSlot = null;
  uiState.confirmUninstallCliId = null;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  render();
}

const CLI_DISPLAY_NAMES = {
  agy: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  dsh: 'DeepSeek Harness',
  opencode: 'OpenCode',
};

function cliDisplayName(cliId) {
  return CLI_DISPLAY_NAMES[cliId] || cliId || '';
}

function providerDisplayName(providerId) {
  return uiState.data?.config?.providers?.[providerId]?.name || cliDisplayName(providerId);
}

function runnerDisplayName(runnerId) {
  if (!runnerId || runnerId === 'auto') return tr('runnerAuto');
  if (runnerId === 'http') return tr('runnerHttp');
  return cliDisplayName(runnerId);
}

function getPreferredCliCandidatesUi(provider, model = '') {
  if (!provider) return ['codex'];
  if (provider.kind === 'subscription') {
    return [provider.cli === 'opencode' ? 'opencode' : 'agy'];
  }
  if (provider.wireApi === 'anthropic') return ['claude'];
  const modelLower = String(model || provider.defaultModel || '').toLowerCase();
  const provHint = `${provider.templateId || ''} ${provider.name || ''}`.toLowerCase();
  if (modelLower.includes('deepseek') || provHint.includes('deepseek')) return ['dsh', 'codex'];
  return ['codex'];
}

function getSlotStatusBadge(slot, stage = 'plan') {
  const data = uiState.data;
  const provider = data.config.providers[slot.providerId];
  if (!slot.enabled || !provider?.enabled) return `<span class="badge badge-muted">${esc(tr('disabledBadge'))}</span>`;

  const cdKey = `${slot.providerId}:${slot.quotaGroup || slot.model}`;
  const cd = data.cooldowns?.[cdKey];
  if (cd) {
    const txt = cd.status === 'exhausted'
      ? tr('cooldownQuota', { sec: cd.remainingSec })
      : tr('cooldownNormal', { sec: cd.remainingSec });
    return `<span class="badge badge-warn">${esc(txt)}</span>`;
  }

  // Subscription provider: Antigravity always uses agy CLI;
  // OpenCode Go uses opencode CLI, or direct HTTP in plan stage if personal API key is configured.
  if (provider.kind === 'subscription') {
    const cliId = provider.cli === 'opencode' ? 'opencode' : 'agy';
    const ocKeys = cliId === 'opencode' ? data.keys?.[slot.providerId] || [] : [];
    const ocHasKey = ocKeys.some((k) => k.enabled && k.status !== 'invalid' && k.status !== 'exhausted' && !k.cooldownUntil);
    if (!data.clis?.[cliId]?.installed) {
      if (cliId === 'opencode' && stage === 'plan' && ocHasKey) {
        if (!(slot.model || provider.defaultModel)) {
          return `<span class="badge badge-warn">${esc(tr('noModelSelected'))}</span>`;
        }
        return `<span class="badge badge-ok">${esc(tr('readyHttpDirect'))}</span>`;
      }
      return `<span class="badge badge-warn">${esc(tr('missingCli', { cli: cliDisplayName(cliId) }))}</span>`;
    }
    if (cliId === 'opencode' && !(slot.model || provider.defaultModel)) {
      return `<span class="badge badge-warn">${esc(tr('noModelSelected'))}</span>`;
    }
    return `<span class="badge badge-ok">${esc(tr('ready'))}</span>`;
  }

  // Pay-as-you-go / relay provider: check key ring & model selection
  const keys = data.keys?.[slot.providerId] || [];
  const usable = keys.filter((k) => k.enabled && k.status !== 'invalid' && k.status !== 'exhausted' && !k.cooldownUntil);
  if (keys.length === 0) return `<span class="badge badge-warn">${esc(tr('noKeyConfigured'))}</span>`;
  if (usable.length === 0) return `<span class="badge badge-err">${esc(tr('noUsableKey'))}</span>`;
  if (!(slot.model || provider.defaultModel)) {
    return `<span class="badge badge-warn">${esc(tr('noModelSelected'))}</span>`;
  }

  const requested = slot.runner || 'auto';
  if (requested === 'http') {
    if (stage === 'implement') return `<span class="badge badge-warn">${esc(tr('httpPlanOnly'))}</span>`;
    return `<span class="badge badge-ok">${esc(tr('readyHttpDirect'))}</span>`;
  }

  if (requested !== 'auto') {
    if (!data.clis?.[requested]?.installed) {
      return `<span class="badge badge-warn">${esc(tr('missingCli', { cli: cliDisplayName(requested) }))}</span>`;
    }
    return `<span class="badge badge-ok">${esc(tr('readyWithKeys', { usable: usable.length, total: keys.length }))}</span>`;
  }

  // Auto mode: check compatible CLIs; planning seamlessly falls back to Direct HTTP API
  const candidates = getPreferredCliCandidatesUi(provider, slot.model);
  const installedCli = candidates.find((cid) => data.clis?.[cid]?.installed);
  if (installedCli) {
    return `<span class="badge badge-ok">${esc(tr('readyWithKeys', { usable: usable.length, total: keys.length }))}</span>`;
  }
  if (stage === 'plan') {
    return `<span class="badge badge-ok">${esc(tr('readyHttpDirect'))}</span>`;
  }
  return `<span class="badge badge-warn">${esc(tr('missingCli', { cli: cliDisplayName(candidates[0]) }))}</span>`;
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

function getModelOptionsForProvider(providerId) {
  const p = uiState.data?.config?.providers?.[providerId];
  if (!p) return { pinned: [], others: [], all: [] };
  const selected = Array.isArray(p.selectedModels) ? p.selectedModels.filter(Boolean) : [];
  const fetched = Array.isArray(p.fetchedModels) ? p.fetchedModels.filter(Boolean) : [];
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

function renderModelCombo({ inputId = '', inputClass = '', providerId = '', value = '', placeholder = '' }) {
  return `
    <div class="model-combo" data-model-combo data-provider-id="${esc(providerId)}">
      <input type="text"${inputId ? ` id="${esc(inputId)}"` : ''}${inputClass ? ` class="${esc(inputClass)}"` : ''} value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" />
      <button type="button" class="model-combo-toggle" tabindex="-1" aria-label="Models">▾</button>
      <div class="model-combo-menu" hidden></div>
    </div>`;
}

// ================= TAB 1: ROUTING & QUOTA =================

const GRIP_ICON_SVG = `<svg width="14" height="16" viewBox="0 0 14 16" fill="currentColor" aria-hidden="true">
  <circle cx="4.5" cy="3.5" r="1.35"/><circle cx="9.5" cy="3.5" r="1.35"/>
  <circle cx="4.5" cy="8" r="1.35"/><circle cx="9.5" cy="8" r="1.35"/>
  <circle cx="4.5" cy="12.5" r="1.35"/><circle cx="9.5" cy="12.5" r="1.35"/>
</svg>`;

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
  const tpl = String(p.templateId || '').toLowerCase();
  if (tpl === 'packycode' || tpl.startsWith('packycode-')) return true;
  const raw = String(p.baseUrl || p.defaultBaseUrl || '').trim();
  return /(?:cf|slb-v1)\.api\.fan|packyapi\.ai|packycode\.com/iu.test(raw);
}

function getPackyGroupUi(p) {
  const g = String(p?.tokenGroup || '').trim().toLowerCase();
  if (g) return g;
  const tpl = String(p?.templateId || '').toLowerCase();
  if (tpl === 'packycode-codex') return 'codex';
  if (tpl === 'packycode-claude') return 'cc';
  return '';
}

function isPackyRestrictedGroupUi(p) {
  if (!isPackyProviderUi(p)) return false;
  const g = getPackyGroupUi(p);
  return g === 'cc' || g === 'codex' || g === 'codex-sale';
}

function getPackyRequiredCliUi(p) {
  const g = getPackyGroupUi(p);
  if (g === 'cc') return 'claude';
  if (g === 'codex' || g === 'codex-sale') return 'codex';
  return '';
}

function isPackyConsoleUrlUi(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const host = new URL(/^https?:\/\//iu.test(s) ? s : `https://${s}`).hostname.toLowerCase();
    return host === 'www.packyapi.ai' || host === 'packyapi.ai' || host === 'docs.packyapi.ai';
  } catch {
    return false;
  }
}

function formatMinutesCountdown(totalMin) {
  if (!Number.isFinite(totalMin) || totalMin <= 0) return tr('dsCountdownMin', { m: 1 });
  const h = Math.floor(totalMin / 60);
  const m = Math.round(totalMin % 60);
  if (h > 0) return tr('dsCountdownHoursMin', { h, m });
  return tr('dsCountdownMin', { m: Math.max(1, m) });
}

function formatPricingSourceLabel(source) {
  if (source === 'packy-api-live') return tr('dsSourcePackyLive');
  if (source === 'packy-api-rules') return tr('dsSourcePackyRules');
  if (source === 'opencode-api-rules') return tr('dsSourceOpencodeApi');
  if (source === 'deepseek-official-rules') return tr('dsSourceOfficialRules');
  return tr('dsSourceFallback');
}

function renderDeepSeekPricingBadge(provider, model = '') {
  const info = evaluateDeepSeekPeakPricing({
    provider,
    model,
    livePricing: uiState.data?.livePricing || null,
  });
  if (!info.applicable) return '';
  const countdown = formatMinutesCountdown(info.nextChangeInMin);
  const sourceSuffix = ` [${formatPricingSourceLabel(info.source)}]`;
  let tooltip = '';
  if (info.isPeak) {
    if (info.channelType === 'deepseek-official') tooltip = tr('dsPeakTooltipOfficial', { countdown });
    else if (info.channelType === 'opencode-go') tooltip = tr('dsPeakTooltipOpencode', { countdown });
    else tooltip = tr('dsPeakTooltipPacky', { countdown });
    const factorStr = Number.isInteger(info.factor) ? String(info.factor) : String(Math.round(info.factor * 10) / 10);
    return `<span class="badge badge-warn" title="${esc(tooltip + sourceSuffix)}">${esc(tr('dsPeakBadgeFactor', { factor: factorStr }))}</span>`;
  }
  if (info.channelType === 'deepseek-official') {
    tooltip = info.isChinaHoliday
      ? tr('dsOffPeakHolidayTooltip', { countdown })
      : tr('dsOffPeakTooltipOfficial', { countdown });
  } else if (info.channelType === 'opencode-go') {
    tooltip = tr('dsOffPeakTooltipOpencode', { countdown });
  } else {
    tooltip = tr('dsOffPeakTooltipPacky', { countdown });
  }
  return `<span class="badge badge-ok" title="${esc(tooltip + sourceSuffix)}">${esc(tr('dsOffPeakBadge'))}</span>`;
}

function renderRoutingTab() {
  const { config, agyQuota, clis } = uiState.data;
  const agyInstalled = clis?.agy?.installed;

  let quotaBody = '';
  if (!agyInstalled) {
    quotaBody = `
      <div class="notice warn">
        <span>${esc(tr('agyCliMissing'))}</span>
        <button type="button" class="btn btn-sm" data-goto-tab="clis">${esc(tr('gotoInstall'))}</button>
      </div>`;
  } else if (uiState.quotaLoading && !agyQuota) {
    quotaBody = `<div class="muted">${esc(tr('loadingQuota'))}</div>`;
  } else if (!agyQuota) {
    quotaBody = `<div class="muted">${esc(tr('clickRefreshQuota'))}</div>`;
  } else if (!agyQuota.ok) {
    quotaBody = `<div class="notice warn"><span>${esc(tr('quotaReadFailed', { error: agyQuota.error || tr('loginAgyFirst') }))}</span></div>`;
  } else if (!agyQuota.groups?.length) {
    quotaBody = `<div class="muted">${esc(agyQuota.error || tr('noQuotaData'))}</div>`;
  } else {
    quotaBody = `<div class="quota-grid">${agyQuota.groups
      .map((g) => {
        const pct = g.minRemainingPercent ?? 0;
        const badgeCls = pct <= config.failover.agyReservePercent ? 'badge-err' : pct <= 25 ? 'badge-warn' : 'badge-ok';
        const winRows = (g.windows || [])
          .map((w) => {
            const wPct = w.remainingPercent ?? 0;
            const wBarCls = wPct <= config.failover.agyReservePercent ? 'low' : wPct <= 25 ? 'warn' : '';
            const resetStr = formatResetCountdownI18n(uiState.lang, w.resetAt);
            const resetPart = resetStr
              ? `<span class="quota-win-reset"> · ${esc(resetStr)}</span>`
              : wPct >= 100
                ? `<span class="quota-win-reset"> · ${esc(tr('quotaFull'))}</span>`
                : '';
            return `
              <div class="quota-win-row">
                <div class="quota-win-head">
                  <span class="quota-win-label">${esc(formatQuotaWindowI18n(uiState.lang, w.window))}</span>
                  <span class="quota-win-val">${wPct}%${resetPart}</span>
                </div>
                <div class="progress-track"><div class="progress-fill ${wBarCls}" style="width:${wPct}%"></div></div>
              </div>`;
          })
          .join('');
        return `
          <div class="quota-box">
            <div class="card-header">
              <strong>${esc(formatQuotaGroupName(g.group))}</strong>
              <span class="badge ${badgeCls}">${pct}%</span>
            </div>
            <div class="quota-windows">${winRows}</div>
          </div>`;
      })
      .join('')}</div>`;
  }

  const renderStageQueue = (stage, title) => {
    const slots = config.routing[stage] || [];
    const dragHint = tr('dragHint');
    const rows =
      slots.length === 0
        ? `<div class="muted">${esc(tr('queueEmpty'))}</div>`
        : slots
            .map((slot, idx) => {
              const provName = providerDisplayName(slot.providerId);
              const provObj = config.providers[slot.providerId];
              const isSub = provObj?.kind === 'subscription';
              const displayTitle = formatSlotDisplayTitle(slot, provName);
              const showProvBadge = provName && provName.toLowerCase() !== displayTitle.toLowerCase();
              const isEditing = uiState.editingSlot?.stage === stage && uiState.editingSlot?.index === idx;
              if (isEditing) {
                const curRunner = slot.runner || 'auto';
                return `
          <div class="slot-row" data-slot-stage="${stage}" data-slot-index="${idx}" style="flex-direction:column;align-items:stretch;gap:10px">
            <div class="inline-form">
              <div class="field">
                <label>${esc(tr('slotDisplayName'))}</label>
                <input type="text" class="edit-slot-label" value="${esc(displayTitle)}" placeholder="${esc(tr('slotDisplayPlaceholder'))}" />
              </div>
              <div class="field">
                <label>${esc(tr('slotModelId'))}</label>
                ${renderModelCombo({ inputClass: 'edit-slot-model', providerId: slot.providerId, value: slot.model || '', placeholder: tr('slotModelPlaceholder') })}
              </div>
              <div class="field">
                <label>${esc(tr('slotRunner'))}</label>
                <select class="edit-slot-runner" ${isSub ? 'disabled' : ''}>
                  <option value="auto" ${curRunner === 'auto' ? 'selected' : ''}>${esc(tr('runnerAuto'))}</option>
                  ${stage === 'plan' ? `<option value="http" ${curRunner === 'http' ? 'selected' : ''}>${esc(tr('runnerHttp'))}</option>` : ''}
                  <option value="codex" ${curRunner === 'codex' ? 'selected' : ''}>Codex</option>
                  <option value="claude" ${curRunner === 'claude' ? 'selected' : ''}>Claude</option>
                  <option value="dsh" ${curRunner === 'dsh' ? 'selected' : ''}>DeepSeek Harness</option>
                  <option value="opencode" ${curRunner === 'opencode' ? 'selected' : ''}>OpenCode</option>
                </select>
              </div>
              <div class="slot-actions">
                <button type="button" class="btn btn-primary btn-sm" data-save-slot-edit="${stage}:${idx}">${esc(tr('save'))}</button>
                <button type="button" class="btn btn-ghost btn-sm" data-cancel-slot-edit="1">${esc(tr('cancel'))}</button>
              </div>
            </div>
          </div>`;
              }
              const dsPricingBadge = renderDeepSeekPricingBadge(config.providers[slot.providerId], slot.model);
              const extraMeta = [slot.quotaGroup, slot.runner && slot.runner !== 'auto' ? runnerDisplayName(slot.runner) : '']
                .filter(Boolean)
                .map(esc)
                .join(' · ');
              return `
          <div class="slot-row ${slot.enabled ? '' : 'disabled'}" data-slot-stage="${stage}" data-slot-index="${idx}">
            <div class="slot-main">
              <button type="button" class="drag-handle" data-drag-stage="${stage}" data-drag-index="${idx}" title="${esc(dragHint)}" aria-label="${esc(dragHint)}">${GRIP_ICON_SVG}</button>
              <span class="rank-num">#${idx + 1}</span>
              <div class="slot-info">
                <div class="slot-title">
                  <span>${esc(displayTitle)}</span>
                  ${showProvBadge ? `<span class="badge badge-info">${esc(provName)}</span>` : ''}
                  ${getSlotStatusBadge(slot, stage)}
                </div>
                <div class="slot-meta">${slot.model ? `<span>${esc(slot.model)}</span>` : ''}${dsPricingBadge}${extraMeta ? `<span>${slot.model || dsPricingBadge ? '· ' : ''}${extraMeta}</span>` : ''}</div>
              </div>
            </div>
            <div class="slot-actions">
              <button type="button" class="btn btn-sm" data-move-slot="${stage}:${idx}:up" ${idx === 0 ? 'disabled' : ''}>↑</button>
              <button type="button" class="btn btn-sm" data-move-slot="${stage}:${idx}:down" ${idx === slots.length - 1 ? 'disabled' : ''}>↓</button>
              <button type="button" class="btn btn-sm" data-edit-slot="${stage}:${idx}">${esc(tr('edit'))}</button>
              <button type="button" class="btn btn-sm" data-toggle-slot="${stage}:${idx}">${esc(slot.enabled ? tr('disable') : tr('enable'))}</button>
              <button type="button" class="btn btn-sm btn-danger" data-del-slot="${stage}:${idx}">${esc(tr('remove'))}</button>
            </div>
          </div>`;
            })
            .join('');

    const providerOpts = Object.values(config.providers)
      .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
      .join('');

    return `
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">${esc(title)}</h2>
        </div>
        <div class="row-list" data-stage-list="${stage}">${rows}</div>
        <details>
          <summary>${esc(tr('addSlot'))}</summary>
          <div class="inline-form" style="margin-top:10px" data-add-slot-form="${stage}">
            <div class="field">
              <label>${esc(tr('slotProvider'))}</label>
              <select class="add-slot-provider" data-stage="${stage}">${providerOpts}</select>
            </div>
            <div class="field">
              <label>${esc(tr('slotModelId'))}</label>
              ${renderModelCombo({ inputClass: 'add-slot-model', providerId: Object.values(config.providers)[0]?.id || '', value: '', placeholder: tr('slotModelPlaceholder') })}
            </div>
            <div class="field">
              <label>${esc(tr('slotDisplayName'))}</label>
              <input type="text" class="add-slot-label" placeholder="${esc(tr('slotDisplayPlaceholder'))}" />
            </div>
            <div class="field">
              <label>${esc(tr('slotRunner'))}</label>
              <select class="add-slot-runner" data-stage="${stage}">
                <option value="auto" selected>${esc(tr('runnerAuto'))}</option>
                ${stage === 'plan' ? `<option value="http">${esc(tr('runnerHttp'))}</option>` : ''}
                <option value="codex">Codex</option>
                <option value="claude">Claude</option>
                <option value="dsh">DeepSeek Harness</option>
                <option value="opencode">OpenCode</option>
              </select>
            </div>
            <button type="button" class="btn btn-primary" data-add-slot-btn="${stage}">${esc(tr('slotJoin'))}</button>
          </div>
        </details>
      </section>`;
  };

  const f = config.failover;
  const quotaTime = formatQueryTime(agyQuota?.fetchedAt);

  const paygProviders = Object.values(config.providers).filter((p) => p.kind === 'payg' && p.enabled);
  const providerQuotas = uiState.data.providerQuotas || {};
  let providerQuotaCard = '';
  if (paygProviders.length > 0) {
    const pqBoxes = paygProviders
      .map((p) => {
        const q = providerQuotas[p.id];
        const keyList = uiState.data.keys?.[p.id] || [];
        if (keyList.length === 0) {
          return `
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(p.name)}</strong>
                <span class="badge badge-warn">${esc(tr('noKeyConfigured'))}</span>
              </div>
              <div class="muted"><button type="button" class="tab-footer-link" data-goto-tab="keys">${esc(tr('gotoKeys'))}</button></div>
            </div>`;
        }
        if (!q) {
          return `
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(p.name)}</strong>
                <span class="badge badge-muted">${esc(uiState.providerQuotaLoading ? tr('queryingBalance') : tr('keyUnknown'))}</span>
              </div>
              <div class="muted">${esc(tr('balanceNotQueried'))}</div>
            </div>`;
        }
        if (!q.ok || !q.summary) {
          const reason =
            q.errorCode === 'needs_system_token'
              ? tr('balanceNeedsSystemToken')
              : q.errorCode === 'unsupported'
                ? tr('balanceUnsupported')
                : q.errorCode === 'auth_failed'
                  ? tr('balanceAuthFailed')
                  : q.error || tr('balanceQueryFailed');
          const badgeCls = q.errorCode === 'unsupported' ? 'badge-muted' : 'badge-warn';
          return `
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(p.name)}</strong>
                <span class="badge ${badgeCls}">${esc(reason)}</span>
              </div>
              <div class="muted mono">
                ${
                  q.errorCode === 'needs_system_token'
                    ? `<button type="button" class="tab-footer-link" data-goto-provider="${esc(p.id)}">${esc(tr('packyBalanceAuthTitle'))}</button>`
                    : esc(p.baseUrl || p.defaultBaseUrl || '')
                }
              </div>
            </div>`;
        }
        const s = q.summary;
        const badgeText = s.unlimited
          ? tr('balanceUnlimited')
          : s.remaining !== null
            ? formatMoney(s.remaining, s.currency)
            : s.used !== null
              ? tr('balanceUsedOnly', { used: formatMoney(s.used, s.currency) })
              : tr('ready');
        const pct = s.remainingPercent;
        const barCls = pct !== null ? (pct <= config.failover.agyReservePercent ? 'low' : pct <= 25 ? 'warn' : '') : '';
        const badgeCls = pct !== null && pct <= config.failover.agyReservePercent ? 'badge-err' : pct !== null && pct <= 25 ? 'badge-warn' : 'badge-ok';
        const subText =
          s.used !== null && s.total !== null
            ? tr('balanceUsedOfTotal', { used: formatMoney(s.used, s.currency), total: formatMoney(s.total, s.currency) })
            : s.used !== null
              ? tr('balanceUsedOnly', { used: formatMoney(s.used, s.currency) })
              : s.remaining !== null
                ? tr('balanceRemaining', { val: formatMoney(s.remaining, s.currency) })
                : '';
        return `
          <div class="quota-box">
            <div class="card-header">
              <strong>${esc(p.name)}</strong>
              <span class="badge ${badgeCls}">${esc(badgeText)}</span>
            </div>
            ${pct !== null ? `<div class="progress-track"><div class="progress-fill ${barCls}" style="width:${pct}%"></div></div>` : ''}
            <div class="muted">${esc(subText)}</div>
          </div>`;
      })
      .join('');

    const latestPqMs = paygProviders.reduce((acc, p) => {
      const rec = providerQuotas[p.id];
      if (!rec || rec.errorCode === 'no_key' || !rec.checkedAt) return acc;
      const tMs = Date.parse(rec.checkedAt);
      return Number.isFinite(tMs) && tMs > acc ? tMs : acc;
    }, 0);
    const pqTime = latestPqMs > 0 ? formatQueryTime(latestPqMs) : '';

    providerQuotaCard = `
      <section class="card">
        <div class="card-header">
          <div style="display:flex;align-items:baseline;gap:8px">
            <h2 class="card-title">${esc(tr('providerQuotasTitle'))}</h2>
            ${pqTime ? `<span class="muted">${esc(pqTime)}</span>` : ''}
          </div>
          <button type="button" class="btn btn-sm" id="btn-refresh-provider-quotas" ${uiState.providerQuotaLoading ? 'disabled' : ''}>${esc(uiState.providerQuotaLoading ? tr('queryingBalance') : tr('queryBalance'))}</button>
        </div>
        <div class="quota-grid">${pqBoxes}</div>
      </section>`;
  }

  const opencodeProviders = Object.values(config.providers).filter((p) => p && p.cli === 'opencode' && p.enabled);
  const opencodeQuota = uiState.data.opencodeQuota || null;
  let opencodeQuotaCard = '';
  if (opencodeProviders.length > 0) {
    const ocProv = opencodeProviders[0];
    const ocKeys = uiState.data.keys?.[ocProv.id] || [];
    const ocTime = formatQueryTime(opencodeQuota?.fetchedAt);
    let ocBody = '';
    if (ocKeys.length === 0) {
      ocBody = `
        <div class="notice">
          <span>${esc(tr('opencodeQuotaNeedKey'))}</span>
          <button type="button" class="btn btn-sm" data-goto-tab="keys">${esc(tr('gotoKeys'))}</button>
        </div>`;
    } else if (uiState.opencodeQuotaLoading && !opencodeQuota) {
      ocBody = `<div class="muted">${esc(tr('loadingQuota'))}</div>`;
    } else if (!opencodeQuota) {
      ocBody = `<div class="muted">${esc(tr('clickRefreshQuota'))}</div>`;
    } else if (!opencodeQuota.ok) {
      const errMsg =
        opencodeQuota.errorCode === 'no_subscription'
          ? tr('opencodeQuotaNoSub')
          : opencodeQuota.errorCode === 'auth_failed'
            ? tr('balanceAuthFailed')
            : opencodeQuota.error || tr('balanceQueryFailed');
      ocBody = `<div class="notice warn"><span>${esc(errMsg)}</span></div>`;
    } else {
      const winLabel = (id) =>
        id === 'rolling' ? tr('opencodeWinRolling') : id === 'weekly' ? tr('opencodeWinWeekly') : tr('opencodeWinMonthly');
      const winBoxes = (opencodeQuota.windows || [])
        .map((w) => {
          const pct = w.remainingPercent ?? 0;
          const barCls = pct <= config.failover.agyReservePercent ? 'low' : pct <= 25 ? 'warn' : '';
          const badgeCls = pct <= config.failover.agyReservePercent ? 'badge-err' : pct <= 25 ? 'badge-warn' : 'badge-ok';
          const resetStr = formatResetCountdownI18n(uiState.lang, w.resetsAt);
          const statusPart =
            w.status === 'rate-limited'
              ? tr('opencodeRateLimited')
              : resetStr || (pct >= 100 ? tr('quotaFull') : '');
          return `
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(winLabel(w.id))}</strong>
                <span class="badge ${badgeCls}">${pct}%</span>
              </div>
              <div class="progress-track"><div class="progress-fill ${barCls}" style="width:${pct}%"></div></div>
              <div class="muted">${esc(statusPart)}</div>
            </div>`;
        })
        .join('');
      ocBody = `<div class="quota-grid">${winBoxes}</div>`;
    }

    opencodeQuotaCard = `
      <section class="card">
        <div class="card-header">
          <div style="display:flex;align-items:baseline;gap:8px">
            <h2 class="card-title">${esc(tr('opencodeQuotaTitle'))}</h2>
            ${ocTime ? `<span class="muted">${esc(ocTime)}</span>` : ''}
          </div>
          <button type="button" class="btn btn-sm" id="btn-refresh-opencode-quota" ${ocKeys.length === 0 || uiState.opencodeQuotaLoading ? 'disabled' : ''}>${esc(uiState.opencodeQuotaLoading ? tr('refreshingQuota') : tr('refreshQuota'))}</button>
        </div>
        ${ocBody}
      </section>`;
  }

  return `
    <section class="card">
      <div class="card-header">
        <div style="display:flex;align-items:baseline;gap:8px">
          <h2 class="card-title">${esc(tr('agyQuotaTitle'))}</h2>
          ${quotaTime ? `<span class="muted">${esc(quotaTime)}</span>` : ''}
        </div>
        <button type="button" class="btn btn-sm" id="btn-refresh-quota" ${uiState.quotaLoading ? 'disabled' : ''}>${esc(uiState.quotaLoading ? tr('refreshingQuota') : tr('refreshQuota'))}</button>
      </div>
      ${quotaBody}
    </section>

    ${opencodeQuotaCard}

    ${providerQuotaCard}

    <div class="grid-2">
      ${renderStageQueue('plan', tr('stagePlan'))}
      ${renderStageQueue('implement', tr('stageImplement'))}
    </div>

    <section class="card">
      <details>
        <summary>${esc(tr('failoverSummary'))}</summary>
        <div class="form-grid" style="margin-top:12px">
          <div class="field">
            <label>${esc(tr('foReserve'))}</label>
            <input type="number" id="fo-reserve" min="0" max="50" value="${f.agyReservePercent}" />
          </div>
          <div class="field">
            <label>${esc(tr('foCache'))}</label>
            <input type="number" id="fo-cache" min="30" max="3600" value="${f.agyUsageCacheSec}" />
          </div>
          <div class="field">
            <label>${esc(tr('fo429'))}</label>
            <input type="number" id="fo-429" min="5" max="3600" value="${f.rateLimitCooldownSec}" />
          </div>
          <div class="field">
            <label>${esc(tr('fo5xx'))}</label>
            <input type="number" id="fo-5xx" min="5" max="1800" value="${f.networkCooldownSec}" />
          </div>
          <div class="field">
            <label>${esc(tr('foSwitches'))}</label>
            <input type="number" id="fo-switches" min="1" max="10" value="${f.maxProviderSwitches}" />
          </div>
          <div class="field">
            <label>${esc(tr('foKeyRetries'))}</label>
            <input type="number" id="fo-key-retries" min="1" max="10" value="${f.maxKeyRetriesPerProvider}" />
          </div>
        </div>
        <div class="inline-form" style="margin-top:12px">
          <button type="button" class="btn btn-primary" id="btn-save-failover">${esc(tr('save'))}</button>
        </div>
      </details>
    </section>`;
}

// ================= TAB 2: PROVIDERS & MODELS =================

function isDuplicateProviderName(rawName, excludeId = '') {
  const target = String(rawName ?? '').trim().toLowerCase();
  if (!target) return false;
  return Object.values(uiState.data?.config?.providers || {}).some(
    (p) => (!excludeId || p.id !== excludeId) && String(p.name ?? '').trim().toLowerCase() === target,
  );
}

function renderWireOptions(selected) {
  const opts = uiState.data?.wireApiOptions || [
    { id: 'chat', label: 'Chat Completions' },
    { id: 'responses', label: 'Responses API' },
    { id: 'anthropic', label: 'Anthropic Messages' },
  ];
  return opts
    .map((o) => `<option value="${esc(o.id)}" ${selected === o.id ? 'selected' : ''}>${esc(o.label)}</option>`)
    .join('');
}

function renderProviderPickerList() {
  const templates = uiState.data?.providerTemplates || [];
  const existingNames = new Set(
    Object.values(uiState.data?.config?.providers || {}).map((p) => String(p.name ?? '').trim().toLowerCase()),
  );
  const q = uiState.providerPickerSearch.trim().toLowerCase();
  const filtered = q ? templates.filter((tItem) => tItem.name.toLowerCase().includes(q) || tItem.id.includes(q)) : templates;

  const grouped = new Map();
  for (const tItem of filtered) {
    const g = tItem.group || tItem.name[0]?.toUpperCase() || '#';
    if (!grouped.has(g)) grouped.set(g, []);
    grouped.get(g).push(tItem);
  }

  let listHtml = '';
  for (const [letter, items] of grouped.entries()) {
    listHtml += `<div class="picker-group-label">${esc(letter)}</div>`;
    for (const tItem of items) {
      const added = existingNames.has(tItem.name.toLowerCase());
      listHtml += `
        <button type="button" class="picker-item" data-pick-template="${esc(tItem.id)}">
          <span class="picker-item-left">
            <span class="picker-avatar">${esc(tItem.name.slice(0, 1).toUpperCase())}</span>
            <span>${esc(tItem.name)}</span>
            ${added ? `<span class="badge badge-muted">${esc(tr('pickerAdded'))}</span>` : ''}
          </span>
          <span class="picker-chevron">›</span>
        </button>`;
    }
  }

  return `
    <section class="card">
      <div class="card-header">
        <div class="slot-actions">
          <button type="button" class="btn btn-sm btn-ghost" id="btn-picker-back">${esc(tr('back'))}</button>
          <h2 class="card-title">${esc(tr('pickerTitle'))}</h2>
        </div>
      </div>

      <button type="button" class="picker-item custom-top" id="btn-pick-custom">
        <span class="picker-item-left">
          <span class="picker-avatar">+</span>
          <span>${esc(tr('customProvider'))}</span>
        </span>
        <span class="picker-chevron">›</span>
      </button>

      <input type="text" id="picker-search-input" value="${esc(uiState.providerPickerSearch)}" placeholder="${esc(tr('pickerSearchPlaceholder'))}" />

      <div class="picker-list">
        ${listHtml || `<div class="muted">${esc(tr('pickerNoMatch'))}</div>`}
      </div>
    </section>`;
}

function renderProviderAddForm() {
  const d = uiState.providerDraft || {
    templateId: 'custom',
    name: '',
    defaultBaseUrl: '',
    baseUrl: '',
    wireApi: 'chat',
    tokenGroup: '',
    cli: 'codex',
  };
  const dup = isDuplicateProviderName(d.name);
  const nameErr = !d.name.trim() ? '' : dup ? tr('duplicateNameErr', { name: d.name.trim() }) : '';
  const isPackyDraft = isPackyProviderUi(d);
  const urlErr = isPackyConsoleUrlUi(d.baseUrl) ? tr('packyConsoleUrlErr') : '';

  return `
    <section class="card">
      <div class="card-header">
        <div class="slot-actions">
          <button type="button" class="btn btn-sm btn-ghost" id="btn-form-back">${esc(tr('backToProviderList'))}</button>
          <h2 class="card-title">${esc(d.templateId === 'custom' ? tr('customProvider') : tr('addNamedProvider', { name: d.name || d.templateId }))}</h2>
        </div>
      </div>

      <div class="form-grid">
        <div class="field">
          <label>${esc(tr('providerName'))}</label>
          <input type="text" id="add-prov-name" value="${esc(d.name)}" placeholder="${esc(tr('providerNamePlaceholder'))}" />
          <div class="field-error" id="add-prov-name-err">${esc(nameErr)}</div>
        </div>

        <div class="field">
          <label>${esc(tr('wireApiLabel'))}</label>
          <select id="add-prov-wire">${renderWireOptions(d.wireApi)}</select>
        </div>

        <div class="field full">
          <label>${esc(tr('baseUrlLabel'))}</label>
          <input type="text" id="add-prov-baseurl" value="${esc(d.baseUrl || '')}" placeholder="${esc(d.defaultBaseUrl || 'https://api.example.com/v1')}" />
          <div class="field-error" id="add-prov-url-err">${esc(urlErr)}</div>
          ${
            isPackyDraft
              ? `<div class="inline-form" style="margin-top:6px">
                  <span class="muted">${esc(tr('packyEndpointQuickLabel'))}</span>
                  <button type="button" class="btn btn-sm" data-set-add-endpoint="https://cf.api.fan">${esc(tr('packyEndpointGlobal'))}</button>
                  <button type="button" class="btn btn-sm" data-set-add-endpoint="https://slb-v1.api.fan">${esc(tr('packyEndpointSlb'))}</button>
                </div>`
              : ''
          }
        </div>

        ${
          isPackyDraft
            ? `<div class="field">
                <label>${esc(tr('packyTokenGroupLabel'))}</label>
                <input type="text" id="add-prov-token-group" value="${esc(d.tokenGroup || '')}" placeholder="${esc(tr('packyTokenGroupPlaceholder'))}" />
              </div>`
            : ''
        }

        <div class="field">
          <label>${esc(tr('timeoutLabel'))}</label>
          <input type="number" id="add-prov-timeout" min="30" max="1800" value="${d.timeoutSec || 300}" />
        </div>
      </div>

      <div class="inline-form">
        <button type="button" class="btn btn-primary" id="btn-confirm-add-provider" ${dup || urlErr ? 'disabled' : ''}>${esc(tr('confirmAddProvider'))}</button>
        <button type="button" class="btn btn-ghost" id="btn-cancel-add-provider">${esc(tr('cancel'))}</button>
      </div>
    </section>`;
}

function renderProvidersTab() {
  const { config } = uiState.data;
  const providers = Object.values(config.providers);
  const current = config.providers[uiState.selectedProvider] || providers[0];
  uiState.selectedProvider = current.id;

  const pills =
    providers
      .map(
        (p) =>
          `<button type="button" class="pill-btn ${!uiState.providerPickerMode && p.id === current.id ? 'active' : ''}" data-select-provider="${esc(p.id)}">${esc(p.name)}</button>`,
      )
      .join('') +
    `<button type="button" class="pill-btn pill-add ${uiState.providerPickerMode ? 'active' : ''}" id="btn-open-add-provider" title="${esc(tr('addProviderTitle'))}">+</button>`;

  if (uiState.providerPickerMode === 'list') {
    return `<div class="pills">${pills}</div>${renderProviderPickerList()}`;
  }
  if (uiState.providerPickerMode === 'form') {
    return `<div class="pills">${pills}</div>${renderProviderAddForm()}`;
  }

  const fetched = Array.isArray(current.fetchedModels) ? current.fetchedModels : [];
  const selectedSet = new Set(Array.isArray(current.selectedModels) ? current.selectedModels : []);
  const q = uiState.modelSearch.trim().toLowerCase();
  const filteredModels = q ? fetched.filter((m) => m.toLowerCase().includes(q)) : fetched;

  const modelCheckboxes =
    fetched.length === 0
      ? `<div class="muted">${esc(tr('modelsEmptyHint'))}</div>`
      : `<div class="model-picker-list">${filteredModels
          .slice(0, 120)
          .map(
            (m) => `
          <label class="model-check">
            <input type="checkbox" class="chk-model" value="${esc(m)}" ${selectedSet.has(m) ? 'checked' : ''} />
            <span>${esc(m)}</span>
          </label>`,
          )
          .join('')}</div>`;

  const isPacky = isPackyProviderUi(current);
  const isPackyRestricted = isPackyRestrictedGroupUi(current);
  const packyGroup = getPackyGroupUi(current);
  const packyReqCli = getPackyRequiredCliUi(current);
  const provDsPricingBadge = renderDeepSeekPricingBadge(current, current.defaultModel || '');
  const packyGroups = uiState.packyCatalog?.groups || [];
  const balAuth = uiState.data.balanceAuth?.[current.id] || { configured: false, hasToken: false, maskedToken: '', userId: current.balanceUserId || '', consoleUrl: current.consoleUrl || '' };
  const packyMeta = uiState.data.packyMeta || {
    docsUrl: 'https://docs.packyapi.ai/',
    pricingUrl: 'https://www.packyapi.ai/pricing',
    monitorUrl: 'https://check.linux.do/group/Packy',
    consoleUrl: 'https://www.packyapi.ai',
  };
  const showClaudeFlags = !current.builtin && (current.wireApi === 'anthropic' || isPacky);

  const packyGroupOptionsHtml =
    packyGroups.length > 0
      ? `<select id="prov-token-group-select">
          <option value="">${esc(tr('packyTokenGroupPlaceholder'))}</option>
          ${packyGroups
            .map((g) => {
              const ratioTag = g.ratio !== null ? `x${g.ratio}` : '';
              const modeTag = g.thirdParty ? tr('packyGroupThirdPartyOk') : tr('packyGroupCliOnly');
              const label = `${g.id}${ratioTag ? ` (${ratioTag} · ${modeTag})` : ` (${modeTag})`}`;
              return `<option value="${esc(g.id)}" ${packyGroup === g.id.toLowerCase() ? 'selected' : ''}>${esc(label)}</option>`;
            })
            .join('')}
        </select>`
      : `<input type="text" id="prov-token-group" value="${esc(current.tokenGroup || '')}" placeholder="${esc(tr('packyTokenGroupPlaceholder'))}" />`;

  return `
    <div class="pills">${pills}</div>

    <section class="card">
      <div class="card-header">
        <div class="slot-title">
          <h2 class="card-title">${esc(current.name)}</h2>
          <span class="badge ${current.kind === 'subscription' ? 'badge-info' : 'badge-ok'}">
            ${esc(current.kind === 'subscription' ? tr('badgeSubCli') : tr('badgePaygCli'))}
          </span>
          ${isPackyRestricted ? `<span class="badge badge-warn">${esc(tr('packyStrictCliBadge'))}</span>` : ''}
          ${provDsPricingBadge}
        </div>
        ${
          isPacky
            ? `<div class="slot-actions">
                <button type="button" class="btn btn-sm btn-ghost" data-open-ext="${esc(packyMeta.docsUrl)}">${esc(tr('packyLinksDocs'))}</button>
                <button type="button" class="btn btn-sm btn-ghost" data-open-ext="${esc(packyMeta.pricingUrl)}">${esc(tr('packyLinksPricing'))}</button>
                <button type="button" class="btn btn-sm btn-ghost" data-open-ext="${esc(packyMeta.monitorUrl)}">${esc(tr('packyLinksMonitor'))}</button>
              </div>`
            : ''
        }
      </div>

      ${
        isPackyRestricted
          ? `<div class="notice"><span>${esc(tr('packyStrictCliNotice', { group: packyGroup, cli: packyReqCli }))}</span></div>`
          : ''
      }

      <div class="form-grid">
        ${
          !current.builtin
            ? `<div class="field">
                <label>${esc(tr('providerName'))}</label>
                <input type="text" id="prov-name" value="${esc(current.name)}" />
                <div class="field-error" id="prov-name-err"></div>
              </div>`
            : ''
        }

        <div class="field">
          <label>${esc(tr('statusLabel'))}</label>
          <select id="prov-enabled">
            <option value="true" ${current.enabled ? 'selected' : ''}>${esc(tr('enable'))}</option>
            <option value="false" ${!current.enabled ? 'selected' : ''}>${esc(tr('disable'))}</option>
          </select>
        </div>

        ${
          !current.builtin
            ? `<div class="field full">
                <label>${esc(tr('baseUrlLabel'))}</label>
                <input type="text" id="prov-baseurl" value="${esc(current.baseUrl || '')}" placeholder="${esc(current.defaultBaseUrl || 'https://api.example.com/v1')}" />
                <div class="field-error" id="prov-url-err"></div>
                ${
                  isPacky
                    ? `<div class="inline-form" style="margin-top:6px">
                        <span class="muted">${esc(tr('packyEndpointQuickLabel'))}</span>
                        <button type="button" class="btn btn-sm" data-set-prov-endpoint="https://cf.api.fan">${esc(tr('packyEndpointGlobal'))}</button>
                        <button type="button" class="btn btn-sm" data-set-prov-endpoint="https://slb-v1.api.fan">${esc(tr('packyEndpointSlb'))}</button>
                      </div>`
                    : ''
                }
              </div>
              <div class="field">
                <label>${esc(tr('wireApiLabel'))}</label>
                <select id="prov-wire">${renderWireOptions(current.wireApi)}</select>
              </div>`
            : ''
        }

        ${
          isPacky
            ? `<div class="field">
                <label>${esc(tr('packyTokenGroupLabel'))}</label>
                <div class="inline-form">
                  ${packyGroupOptionsHtml}
                  <button type="button" class="btn btn-sm" id="btn-load-packy-groups" ${uiState.packyCatalogLoading ? 'disabled' : ''}>
                    ${esc(uiState.packyCatalogLoading ? tr('packySyncingGroups') : tr('packySyncGroupsBtn'))}
                  </button>
                </div>
              </div>`
            : ''
        }

        <div class="field">
          <label>${esc(tr('defaultModelLabel'))}</label>
          ${renderModelCombo({ inputId: 'prov-model', providerId: current.id, value: current.defaultModel || '', placeholder: tr('defaultModelPlaceholder') })}
        </div>

        ${
          current.builtin
            ? `<div class="field">
                <label>${esc(tr('quotaGroupOverride'))}</label>
                <input type="text" id="prov-quota-group" value="${esc(current.quotaGroupOverride || '')}" placeholder="${esc(tr('quotaGroupPlaceholder'))}" />
              </div>`
            : ''
        }

        <div class="field">
          <label>${esc(tr('timeoutLabel'))}</label>
          <input type="number" id="prov-timeout" min="30" max="1800" value="${current.timeoutSec || 300}" />
        </div>

        <div class="field">
          <label>${esc(tr('planSandbox'))}</label>
          <select id="prov-plan-sandbox">
            <option value="read-only" ${current.planSandbox === 'read-only' ? 'selected' : ''}>read-only</option>
          </select>
        </div>

        <div class="field">
          <label>${esc(tr('implSandbox'))}</label>
          <select id="prov-impl-sandbox">
            <option value="workspace-write" ${current.implementSandbox === 'workspace-write' ? 'selected' : ''}>workspace-write</option>
            <option value="read-only" ${current.implementSandbox === 'read-only' ? 'selected' : ''}>read-only</option>
          </select>
        </div>

        ${
          isPacky
            ? `<div class="field full">
                <label class="model-check">
                  <input type="checkbox" id="prov-endpoint-failover" ${current.endpointFailover !== false ? 'checked' : ''} />
                  <span>${esc(tr('packyEndpointFailoverLabel'))}</span>
                </label>
              </div>`
            : ''
        }

        ${
          showClaudeFlags
            ? `<div class="field full">
                <label class="model-check">
                  <input type="checkbox" id="prov-disable-git" ${current.disableGitInstructions !== false ? 'checked' : ''} />
                  <span>${esc(tr('packyDisableGitLabel'))}</span>
                </label>
                <label class="model-check" style="margin-top:6px">
                  <input type="checkbox" id="prov-disable-1m" ${current.disable1mContext ? 'checked' : ''} />
                  <span>${esc(tr('packyDisable1mLabel'))}</span>
                </label>
              </div>`
            : ''
        }
      </div>

      <div class="card-header">
        <div class="inline-form">
          <button type="button" class="btn btn-primary" id="btn-save-provider">${esc(tr('save'))}</button>
          <button type="button" class="btn btn-ghost" data-goto-tab="keys">${esc(tr('gotoKeys'))}</button>
        </div>
        ${
          !current.builtin
            ? `<button type="button" class="btn btn-danger btn-sm" id="btn-delete-provider">${esc(tr('deleteProvider'))}</button>`
            : ''
        }
      </div>
    </section>

    ${
      isPacky
        ? `<section class="card">
            <div class="card-header">
              <div class="slot-title">
                <h2 class="card-title">${esc(tr('packyBalanceAuthTitle'))}</h2>
                <span class="badge ${balAuth.configured ? 'badge-ok' : 'badge-muted'}">
                  ${esc(balAuth.configured ? `${tr('packyBalanceAuthConfigured')} (${balAuth.maskedToken})` : tr('packyBalanceAuthNotSet'))}
                </span>
              </div>
            </div>
            <p class="card-sub">${esc(tr('packyBalanceAuthHint'))}</p>
            <div class="form-grid">
              <div class="field">
                <label>${esc(tr('packyConsoleUrlLabel'))}</label>
                <input type="text" id="prov-console-url" value="${esc(balAuth.consoleUrl || packyMeta.consoleUrl)}" placeholder="https://www.packyapi.ai" />
              </div>
              <div class="field">
                <label>${esc(tr('packyUserIdLabel'))}</label>
                <input type="text" id="prov-balance-uid" value="${esc(balAuth.userId || '')}" placeholder="12345" />
              </div>
              <div class="field full">
                <label>${esc(tr('packySystemTokenLabel'))}</label>
                <input type="password" id="prov-system-token" value="" placeholder="${esc(balAuth.hasToken ? balAuth.maskedToken : tr('packySystemTokenPlaceholder'))}" autocomplete="off" />
              </div>
            </div>
            <div class="inline-form">
              <button type="button" class="btn btn-primary btn-sm" id="btn-save-balance-auth">${esc(tr('packySaveBalanceAuth'))}</button>
              ${
                balAuth.configured || balAuth.hasToken || balAuth.userId
                  ? `<button type="button" class="btn btn-danger btn-sm" id="btn-clear-balance-auth">${esc(tr('packyClearBalanceAuth'))}</button>`
                  : ''
              }
            </div>
          </section>`
        : ''
    }

    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${esc(tr('modelsListTitle'))}</h2>
          <p class="card-sub">
            ${esc(tr('modelsStats', { cached: fetched.length, selected: selectedSet.size }))}
            ${current.modelsFetchedAt ? ` · ${new Date(current.modelsFetchedAt).toLocaleTimeString()}` : ''}
          </p>
        </div>
        <button type="button" class="btn btn-sm" id="btn-fetch-models">${esc(tr('fetchModels'))}</button>
      </div>

      ${
        fetched.length > 0
          ? `<input type="text" id="model-search-input" value="${esc(uiState.modelSearch)}" placeholder="${esc(tr('filterModelsPlaceholder'))}" />`
          : ''
      }
      ${modelCheckboxes}
      ${
        fetched.length > 0
          ? `<div><button type="button" class="btn btn-sm btn-primary" id="btn-save-selected-models">${esc(tr('saveSelectedModels'))}</button></div>`
          : ''
      }
    </section>`;
}

// ================= TAB 3: KEYS MANAGEMENT =================

function renderKeysTab() {
  const { config, keys, clis } = uiState.data;
  const allProviders = Object.values(config.providers);
  const keyCapableProviders = allProviders.filter((p) => p.kind === 'payg' || p.cli === 'opencode');
  const oauthSubProviders = allProviders.filter((p) => p.cli === 'agy');

  const pools = [
    ...keyCapableProviders.map((p) => ({ id: p.id, label: p.name })),
    { id: 'subscriptions', label: tr('subChannelsTab') },
  ];

  if (!pools.some((p) => p.id === uiState.selectedKeyPool)) {
    uiState.selectedKeyPool = keyCapableProviders[0]?.id || 'subscriptions';
  }

  const pills = pools
    .map(
      (p) =>
        `<button type="button" class="pill-btn ${p.id === uiState.selectedKeyPool ? 'active' : ''}" data-select-key-pool="${esc(p.id)}">${esc(p.label)}</button>`,
    )
    .join('');

  if (uiState.selectedKeyPool === 'subscriptions') {
    const subRows = oauthSubProviders
      .map((p) => {
        const installed = Boolean(clis?.[p.cli]?.installed);
        return `
          <div class="slot-row">
            <div class="slot-main">
              <div class="slot-info">
                <div class="slot-title">
                  <span>${esc(p.name)}</span>
                  <span class="badge ${installed ? 'badge-ok' : 'badge-warn'}">${esc(installed ? tr('readyInstalled') : tr('notInstalled'))}</span>
                </div>
              </div>
            </div>
            <button type="button" class="btn btn-sm" data-goto-tab="clis">${esc(tr('gotoClis'))}</button>
          </div>`;
      })
      .join('');

    return `
      <div class="pills">${pills}</div>
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">${esc(tr('subChannelsTab'))}</h2>
          <span class="badge badge-ok">${esc(tr('subSingleAccount'))}</span>
        </div>
        <div class="row-list">${subRows}</div>
        ${
          keyCapableProviders.length === 0
            ? `<div class="notice">
                <span>${esc(tr('noOtherProviders'))}</span>
                <button type="button" class="btn btn-sm" id="btn-keys-add-provider">${esc(tr('gotoAddProvider'))}</button>
              </div>`
            : ''
        }
      </section>`;
  }

  const pid = uiState.selectedKeyPool;
  const provider = config.providers[pid];
  const isSingleKeySub = provider?.cli === 'opencode';
  const list = keys?.[pid] || [];
  const poolQuota = uiState.data.providerQuotas?.[pid];
  const keyBalances = poolQuota?.keys || {};
  const poolBalTime = !isSingleKeySub && poolQuota?.errorCode !== 'no_key' ? formatQueryTime(poolQuota?.checkedAt) : '';

  const keyRows =
    list.length === 0
      ? `<div class="muted">${esc(tr('noApiKeys'))}</div>`
      : list
          .map((k, idx) => {
            const stBadge =
              k.status === 'healthy'
                ? `<span class="badge badge-ok">${esc(tr('keyHealthy'))}</span>`
                : k.status === 'cooldown'
                  ? `<span class="badge badge-warn">${esc(tr('keyCooldown', { sec: k.cooldownRemainingSec }))}</span>`
                  : k.status === 'exhausted'
                    ? `<span class="badge badge-err">${esc(tr('keyExhausted'))}</span>`
                    : k.status === 'invalid'
                      ? `<span class="badge badge-err">${esc(tr('keyInvalid'))}</span>`
                      : `<span class="badge badge-muted">${esc(tr('keyUnknown'))}</span>`;
            const kb = keyBalances[k.id];
            const balBadge = kb?.ok
              ? `<span class="badge badge-info">${esc(
                  kb.unlimited
                    ? tr('balanceUnlimited')
                    : kb.remaining !== null
                      ? formatMoney(kb.remaining, kb.currency)
                      : kb.used !== null
                        ? tr('balanceUsedOnly', { used: formatMoney(kb.used, kb.currency) })
                        : '',
                )}</span>`
              : '';

            const dragHint = tr('dragHint');
            return `
              <div class="slot-row ${k.enabled ? '' : 'disabled'}" data-key-row-id="${esc(k.id)}">
                <div class="slot-main">
                  ${
                    isSingleKeySub
                      ? ''
                      : `<button type="button" class="drag-handle key-drag-handle" data-key-drag-index="${idx}" title="${esc(dragHint)}" aria-label="${esc(dragHint)}">${GRIP_ICON_SVG}</button>`
                  }
                  <span class="rank-num">#${idx + 1}</span>
                  <div class="slot-info">
                    <div class="slot-title">
                      <span>${esc(k.label)}</span>
                      <span class="mono muted">${esc(k.masked)}</span>
                      ${stBadge}
                      ${balBadge}
                    </div>
                    <div class="slot-meta">
                      ${esc(tr('keyStats', { ok: k.successCount, fail: k.failCount }))}${k.lastLatencyMs ? ` · ${k.lastLatencyMs}ms` : ''}
                      ${k.lastError ? ` · ${esc(k.lastError)}` : ''}
                    </div>
                  </div>
                </div>
                <div class="slot-actions">
                  ${
                    isSingleKeySub
                      ? ''
                      : `<button type="button" class="btn btn-sm" data-key-action="move_up" data-key-id="${esc(k.id)}" ${idx === 0 ? 'disabled' : ''}>↑</button>
                         <button type="button" class="btn btn-sm" data-key-action="move_down" data-key-id="${esc(k.id)}" ${idx === list.length - 1 ? 'disabled' : ''}>↓</button>`
                  }
                  <button type="button" class="btn btn-sm" data-key-action="test" data-key-id="${esc(k.id)}">${esc(tr('testKey'))}</button>
                  <button type="button" class="btn btn-sm" data-key-action="toggle" data-key-id="${esc(k.id)}" data-enabled="${k.enabled}">${esc(k.enabled ? tr('disable') : tr('enable'))}</button>
                  <button type="button" class="btn btn-sm" data-key-action="reset" data-key-id="${esc(k.id)}">${esc(tr('resetKey'))}</button>
                  <button type="button" class="btn btn-sm btn-danger" data-key-action="delete" data-key-id="${esc(k.id)}">${esc(tr('delete'))}</button>
                </div>
              </div>`;
          })
          .join('');

  return `
    <div class="pills">${pills}</div>

    <section class="card">
      <div class="card-header">
        <div>
          <div class="slot-title">
            <h2 class="card-title">${esc(tr('addKeyTitle', { name: provider.name }))}</h2>
            ${isSingleKeySub ? `<span class="badge badge-info">${esc(tr('singleKeyBadge'))}</span>` : ''}
          </div>
          <p class="card-sub"><code class="${provider.baseUrl ? 'url-custom' : 'url-default'}">${esc(provider.baseUrl || provider.defaultBaseUrl || '')}</code></p>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-goto-provider="${esc(pid)}">${esc(tr('editEndpoint'))}</button>
      </div>

      ${
        isSingleKeySub && list.length >= 1
          ? ''
          : `<div class="inline-form">
              <div class="field">
                <label>${esc(tr('keyRemark'))}</label>
                <input type="text" id="new-key-label" placeholder="${esc(tr('keyRemarkPlaceholder'))}" />
              </div>
              <div class="field" style="flex:2">
                <label>${esc(tr('apiKeyLabel'))}</label>
                <input type="password" id="new-key-secret" placeholder="sk-..." autocomplete="off" />
              </div>
              <button type="button" class="btn btn-primary" id="btn-add-key">${esc(tr('add'))}</button>
            </div>`
      }

      ${
        isSingleKeySub
          ? ''
          : `<details>
              <summary>${esc(tr('bulkImport'))}</summary>
              <div class="field" style="margin-top:8px">
                <textarea id="bulk-keys-text" rows="4" placeholder="${esc(tr('bulkImportPlaceholder'))}"></textarea>
              </div>
              <div style="margin-top:8px">
                <button type="button" class="btn btn-sm btn-primary" id="btn-bulk-import">${esc(tr('importBtn'))}</button>
              </div>
            </details>`
      }
    </section>

    <section class="card">
      <div class="card-header">
        <div style="display:flex;align-items:baseline;gap:8px">
          <h2 class="card-title">${esc(tr('keyListTitle', { count: list.length }))}</h2>
          ${poolBalTime ? `<span class="muted">${esc(poolBalTime)}</span>` : ''}
        </div>
        <div class="slot-actions">
          ${
            isSingleKeySub
              ? ''
              : `<button type="button" class="btn btn-sm" id="btn-check-pool-balance" ${list.length === 0 || uiState.providerQuotaLoading ? 'disabled' : ''}>${esc(uiState.providerQuotaLoading ? tr('queryingBalance') : tr('queryBalance'))}</button>
                 <div class="pills">
                   <button type="button" class="pill-btn ${provider.rotationMode === 'ordered' ? 'active' : ''}" data-set-rotation="ordered">${esc(tr('rotationOrdered'))}</button>
                   <button type="button" class="pill-btn ${provider.rotationMode === 'round_robin' ? 'active' : ''}" data-set-rotation="round_robin">${esc(tr('rotationRoundRobin'))}</button>
                 </div>`
          }
        </div>
      </div>
      ${
        isPackyRestrictedGroupUi(provider)
          ? `<div class="notice"><span>${esc(tr('packyRestrictedKeyNote'))}</span></div>`
          : ''
      }
      <div class="row-list" id="key-drag-list">${keyRows}</div>
    </section>`;
}

// ================= TAB 4: CLI TOOLS =================

function renderClisTab() {
  const clis = Object.values(uiState.data.clis || {});

  const cards = clis
    .map((c) => {
      const job = c.installJob || { state: 'idle', action: 'install' };
      const isRunning = job.state === 'running';
      const isUninstalling = isRunning && job.action === 'uninstall';
      const isInstalling = isRunning && !isUninstalling;
      const isConfirmingUninstall = uiState.confirmUninstallCliId === c.id && c.installed && !isRunning;
      const badge = isUninstalling
        ? `<span class="badge badge-warn">${esc(tr('cliUninstalling'))}</span>`
        : isInstalling
          ? `<span class="badge badge-info">${esc(tr('cliInstalling'))}</span>`
          : !c.installed
            ? `<span class="badge badge-warn">${esc(tr('notInstalled'))}</span>`
            : c.updateAvailable
              ? `<span class="badge badge-info">${esc(tr('cliUpgradable', { cur: c.version, latest: c.latestVersion }))}</span>`
              : `<span class="badge badge-ok">${esc(tr('readyInstalled'))}${c.version ? ` v${esc(c.version)}` : ''}</span>`;

      const installBtnLabel = isInstalling
        ? tr('cliInstallRunning')
        : !c.installed
          ? tr('cliInstallOneClick')
          : c.updateAvailable
            ? tr('cliUpgradeOneClick')
            : tr('cliReinstall');

      const logSummaryKey = job.action === 'uninstall' ? 'cliUninstallLog' : 'cliInstallLog';

      const uninstallControls =
        c.installed && c.canAutoUninstall
          ? isUninstalling
            ? `<button type="button" class="btn btn-danger btn-sm" disabled>${esc(tr('cliUninstallRunning'))}</button>`
            : isConfirmingUninstall
              ? `<button type="button" class="btn btn-danger btn-sm" data-cli-uninstall-confirm="${esc(c.id)}">${esc(tr('cliUninstallConfirm'))}</button>
                 <button type="button" class="btn btn-sm" data-cli-uninstall-cancel="${esc(c.id)}">${esc(tr('cancel'))}</button>`
              : `<button type="button" class="btn btn-danger btn-sm" data-cli-uninstall="${esc(c.id)}" ${isRunning ? 'disabled' : ''}>${esc(tr('cliUninstall'))}</button>`
          : '';

      return `
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">${esc(c.name)}</h2>
            ${badge}
          </div>

          <div class="muted mono">
            ${esc(c.displayPath || tr('cliNotDetected'))}
            ${c.latestVersion ? ` · ${esc(tr('cliLatestVer', { ver: c.latestVersion }))}` : ''}
          </div>
          ${c.detectError ? `<div class="muted" style="color:var(--err-fg)">${esc(c.detectError)}</div>` : ''}

          <div class="inline-form">
            ${
              c.canAutoInstall
                ? `<button type="button" class="btn btn-primary btn-sm" data-cli-install="${esc(c.id)}" ${isRunning ? 'disabled' : ''}>${esc(installBtnLabel)}</button>`
                : ''
            }
            <button type="button" class="btn btn-sm" data-cli-detect="${esc(c.id)}" ${isRunning ? 'disabled' : ''}>${esc(tr('cliDetect'))}</button>
            ${uninstallControls}
          </div>

          <details>
            <summary>${esc(tr('cliCustomPath'))}</summary>
            <div class="inline-form" style="margin-top:8px">
              <div class="field">
                <input type="text" class="cli-custom-path" data-cli-id="${esc(c.id)}" value="${esc(c.customPath || '')}" placeholder="${esc(tr('cliCustomPathPlaceholder'))}" />
              </div>
              <button type="button" class="btn btn-sm" data-cli-save-path="${esc(c.id)}">${esc(tr('save'))}</button>
            </div>
          </details>

          ${
            job.log
              ? `<details ${isRunning || job.state === 'failed' ? 'open' : ''}>
                  <summary>${esc(tr(logSummaryKey, { state: formatCliJobStateI18n(uiState.lang, job.state), code: job.errorCode ? ` · ${job.errorCode}` : '' }))}</summary>
                  <pre class="log-pre" style="margin-top:8px">${esc(job.log)}</pre>
                </details>`
              : ''
          }
        </section>`;
    })
    .join('');

  return `
    <div class="card-header">
      <span class="muted">${esc(tr('cliHeaderSub'))}</span>
      <div class="slot-actions">
        <button type="button" class="btn btn-sm" id="btn-detect-all-clis">${esc(tr('detectAllClis'))}</button>
        <button type="button" class="btn btn-sm" id="btn-check-latest-clis">${esc(tr('checkCliUpdates'))}</button>
      </div>
    </div>
    ${cards}`;
}

// ================= TAB 5: CONFIG BACKUP =================

function renderBackupTab() {
  const version = uiState.data.pluginVersion || '1.0.0';
  const fb = uiState.importFeedback;
  const feedbackHtml = fb
    ? `<div class="notice ${fb.ok ? '' : 'warn'}" style="${fb.ok ? 'background:var(--ok-bg);color:var(--ok-fg)' : 'background:var(--err-bg);color:var(--err-fg)'}"><span>${esc(translateServerMessage(uiState.lang, fb.message))}</span></div>`
    : '';

  return `
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${esc(tr('backupExportTitle'))}</h2>
          <p class="card-sub">${esc(tr('backupExportSub', { version }))}</p>
        </div>
        <div class="slot-actions">
          <button type="button" class="btn btn-primary btn-sm" id="btn-export-cfg">${esc(tr('backupGenerate'))}</button>
          <button type="button" class="btn btn-sm" id="btn-copy-export" ${uiState.exportText ? '' : 'disabled'}>${esc(tr('copy'))}</button>
          <button type="button" class="btn btn-sm" id="btn-download-export" ${uiState.exportText ? '' : 'disabled'}>${esc(tr('backupDownload'))}</button>
        </div>
      </div>
      ${
        uiState.exportText
          ? `<textarea id="export-json-box" rows="9" readonly>${esc(uiState.exportText)}</textarea>`
          : `<div class="muted">${esc(tr('backupExportEmpty'))}</div>`
      }
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${esc(tr('backupImportTitle'))}</h2>
          <p class="card-sub">${esc(tr('backupImportSub'))}</p>
        </div>
        <div class="slot-actions">
          <label class="btn btn-sm" for="import-file-input">${esc(tr('backupPickFile'))}</label>
          <input type="file" id="import-file-input" accept=".json,application/json" style="display:none" />
          <button type="button" class="btn btn-primary btn-sm" id="btn-import-cfg">${esc(tr('backupVerifyImport'))}</button>
        </div>
      </div>
      ${feedbackHtml}
      <textarea id="import-json-box" rows="9" placeholder="${esc(tr('backupImportPlaceholder'))}">${esc(uiState.importText)}</textarea>
    </section>`;
}

// ================= TAB 6: RUNS & DIAGNOSTICS =================

function renderRunsTab() {
  const { activeRun, runs } = uiState.data;

  const activeBanner = activeRun
    ? `
      <div class="notice warn">
        <span>
          <strong>${esc(tr('activeRunPrefix'))}</strong>${esc(activeRun.stage === 'plan' ? tr('stagePlan') : tr('stageImplement'))} ·
          ${esc(tr('activeRunChannel'))} <code>${esc(providerDisplayName(activeRun.providerId))}${activeRun.model ? `:${esc(activeRun.model)}` : ''}</code> ·
          ${esc(tr('activeRunElapsed', { dur: formatDuration(activeRun.elapsedMs) }))}
        </span>
        <button type="button" class="btn btn-danger btn-sm" id="btn-cancel-run">${esc(tr('abortRun'))}</button>
      </div>`
    : '';

  const runRows =
    !runs?.length
      ? `<div class="muted">${esc(tr('noRuns'))}</div>`
      : runs
          .map((r) => {
            const stBadge =
              r.status === 'succeeded'
                ? `<span class="badge badge-ok">${esc(tr('runSucceeded'))}</span>`
                : r.status === 'aborted'
                  ? `<span class="badge badge-warn">${esc(tr('runAborted'))}</span>`
                  : `<span class="badge badge-err">${esc(tr('runFailed'))}</span>`;

            const chain = (r.attempts || [])
              .map((a) => {
                const cls = a.outcome === 'succeeded' ? 'badge-ok' : a.outcome === 'skipped' ? 'badge-muted' : 'badge-warn';
                const detail =
                  a.outcome === 'succeeded'
                    ? `${tr('runSucceeded')} ${formatDuration(a.durationMs)}`
                    : formatFailureKindI18n(uiState.lang, a.failureKind || a.outcome);
                return `<span class="badge ${cls}">${esc(providerDisplayName(a.providerId))} (${esc(detail)})</span>`;
              })
              .join('<span>→</span>');

            const filesNote =
              r.changedFiles?.length > 0
                ? `<div class="muted mono">${esc(tr('runChangedFiles', { count: r.changedFiles.length, files: r.changedFiles.join(', ') }))}</div>`
                : '';

            return `
              <div class="slot-row">
                <div class="slot-info" style="width:100%">
                  <div class="card-header">
                    <div class="slot-title">
                      <span class="badge badge-info">${esc(r.stage === 'plan' ? tr('stagePlan') : tr('stageImplement'))}</span>
                      ${stBadge}
                      <span class="muted">${new Date(r.startedAt).toLocaleString()} · ${esc(tr('runTotalDur', { dur: formatDuration(r.durationMs) }))}</span>
                    </div>
                  </div>
                  <div class="trace-chain" style="margin-top:6px">${chain || `<span class="muted">${esc(tr('runNoAttempts'))}</span>`}</div>
                  ${filesNote}
                  ${r.error ? `<div class="muted" style="color:var(--err-fg);margin-top:4px">${esc(r.error)}</div>` : ''}
                </div>
              </div>`;
          })
          .join('');

  return `
    ${activeBanner}

    <section class="card">
      <div class="card-header">
        <h2 class="card-title">${esc(tr('runsTitle', { count: (runs || []).length }))}</h2>
        <div class="slot-actions">
          <button type="button" class="btn btn-sm" id="btn-gen-diag">${esc(tr('genDiagnostics'))}</button>
          <button type="button" class="btn btn-sm btn-danger" id="btn-clear-runs">${esc(tr('clear'))}</button>
        </div>
      </div>
      <div class="row-list">${runRows}</div>
    </section>

    ${
      uiState.diagnosticsText
        ? `<section class="card">
            <div class="card-header">
              <h2 class="card-title">${esc(tr('diagReportTitle'))}</h2>
              <button type="button" class="btn btn-sm btn-primary" id="btn-copy-diag">${esc(tr('copy'))}</button>
            </div>
            <textarea id="diag-box" rows="10" readonly>${esc(uiState.diagnosticsText)}</textarea>
          </section>`
        : ''
    }

    ${(() => {
      const lCfg = uiState.data.config?.logging || { enabled: true, level: 'info', retentionHours: 72, dir: '' };
      const lMeta = uiState.data.loggingMeta || { defaultDir: '', effectiveDir: '', fileCount: 0, totalBytes: 0 };
      const lvlBadge = !lCfg.enabled
        ? `<span class="badge badge-muted">${esc(tr('disabledBadge'))}</span>`
        : `<span class="badge badge-info">${esc(String(lCfg.level || 'info').toUpperCase())} · ${esc(lCfg.retentionHours ?? 72)}h</span>`;
      const statsText = tr('loggingStats', {
        files: lMeta.fileCount ?? 0,
        size: formatBytes(lMeta.totalBytes ?? 0),
      });

      let viewerHtml = '';
      if (uiState.logsOpen) {
        const logRows = uiState.logsLoading
          ? `<div class="muted">${esc(tr('loadingState'))}</div>`
          : !uiState.logEntries.length
            ? `<div class="muted">${esc(tr('loggingEmpty'))}</div>`
            : uiState.logEntries
                .map((e) => {
                  const lvlCls = e.level === 'error' ? 'badge-err' : e.level === 'warn' ? 'badge-warn' : 'badge-ok';
                  const catLabel = e.category === 'model' ? tr('loggingCatModel') : tr('loggingCatPlugin');
                  const metaStr = e.meta ? JSON.stringify(e.meta) : '';
                  return `
                    <div class="log-entry">
                      <div class="log-entry-head">
                        <span class="muted">${esc(formatQueryTime(e.ts))}</span>
                        <span class="badge ${lvlCls}">${esc(String(e.level || 'info').toUpperCase())}</span>
                        <span class="badge badge-muted">${esc(catLabel)}</span>
                        <span class="muted">${esc(e.event || '')}</span>
                      </div>
                      <div class="log-entry-msg">${esc(e.msg || '')}</div>
                      ${metaStr ? `<div class="log-entry-meta">${esc(metaStr)}</div>` : ''}
                    </div>`;
                })
                .join('');

        viewerHtml = `
          <div class="inline-form" style="margin-top:4px">
            <select id="log-filter-cat" style="width:auto;min-width:120px">
              <option value="all" ${uiState.logFilterCategory === 'all' ? 'selected' : ''}>${esc(tr('loggingCatAll'))}</option>
              <option value="model" ${uiState.logFilterCategory === 'model' ? 'selected' : ''}>${esc(tr('loggingCatModel'))}</option>
              <option value="plugin" ${uiState.logFilterCategory === 'plugin' ? 'selected' : ''}>${esc(tr('loggingCatPlugin'))}</option>
            </select>
            <select id="log-filter-level" style="width:auto;min-width:110px">
              <option value="all" ${uiState.logFilterLevel === 'all' ? 'selected' : ''}>${esc(tr('loggingLevelAll'))}</option>
              <option value="info" ${uiState.logFilterLevel === 'info' ? 'selected' : ''}>INFO</option>
              <option value="warn" ${uiState.logFilterLevel === 'warn' ? 'selected' : ''}>WARN</option>
              <option value="error" ${uiState.logFilterLevel === 'error' ? 'selected' : ''}>ERROR</option>
            </select>
            <button type="button" class="btn btn-sm" id="btn-refresh-logs">${esc(tr('topRefresh'))}</button>
          </div>
          <div class="log-viewer">${logRows}</div>`;
      }

      return `
        <section class="card">
          <div class="card-header">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <h2 class="card-title">${esc(tr('loggingTitle'))}</h2>
              ${lvlBadge}
              <span class="muted">${esc(statsText)}</span>
            </div>
            <div class="slot-actions">
              <button type="button" class="btn btn-sm" id="btn-toggle-logs">${esc(uiState.logsOpen ? tr('loggingHide') : tr('loggingView'))}</button>
              <button type="button" class="btn btn-sm btn-danger" id="btn-clear-logs">${esc(tr('loggingClear'))}</button>
            </div>
          </div>

          <div class="form-grid">
            <div class="field">
              <label>${esc(tr('loggingEnabled'))}</label>
              <select id="log-enabled">
                <option value="true" ${lCfg.enabled !== false ? 'selected' : ''}>${esc(tr('enable'))}</option>
                <option value="false" ${lCfg.enabled === false ? 'selected' : ''}>${esc(tr('disable'))}</option>
              </select>
            </div>
            <div class="field">
              <label>${esc(tr('loggingLevel'))}</label>
              <select id="log-level">
                <option value="info" ${lCfg.level === 'info' ? 'selected' : ''}>info</option>
                <option value="warn" ${lCfg.level === 'warn' ? 'selected' : ''}>warn</option>
                <option value="error" ${lCfg.level === 'error' ? 'selected' : ''}>error</option>
              </select>
            </div>
            <div class="field">
              <label>${esc(tr('loggingRetention'))}</label>
              <input type="number" id="log-retention" min="1" max="720" value="${esc(lCfg.retentionHours ?? 72)}" />
            </div>
            <div class="field full">
              <label>${esc(tr('loggingDir'))}</label>
              <input type="text" id="log-dir" value="${esc(lCfg.dir || '')}" placeholder="${esc(lMeta.defaultDir || '')}" />
            </div>
          </div>

          <div>
            <button type="button" class="btn btn-primary btn-sm" id="btn-save-logging">${esc(tr('save'))}</button>
          </div>
          ${viewerHtml}
        </section>`;
    })()}

    ${(() => {
      const uCfg = uiState.data.config?.updater || {};
      const uSt = uiState.data.updaterStatus || {};
      // Completely hide GitHub hot-update UI when installed via official Antigravity Marketplace
      if (uSt.installChannel?.managed) return '';
      const chk = uSt.lastCheck;
      const job = uSt.job || { state: 'idle' };
      const isUpdating = job.state === 'running';
      const statusBadge = isUpdating
        ? `<span class="badge badge-info">${esc(tr('topUpdating'))}</span>`
        : chk?.hasUpdate
          ? `<span class="badge badge-info">${esc(tr('updaterAvailable', { ver: chk.latestVersion }))}</span>`
          : chk?.status === 'up_to_date'
            ? `<span class="badge badge-ok">${esc(tr('updaterUpToDate'))}</span>`
            : chk?.status === 'not_published'
              ? `<span class="badge badge-muted">${esc(tr('updaterReserved'))}</span>`
              : `<span class="badge badge-muted">v${esc(uiState.data.pluginVersion || '1.0.0')}</span>`;

      return `
        <section class="card">
          <details ${chk?.hasUpdate || isUpdating || job.state === 'failed' ? 'open' : ''}>
            <summary>${esc(tr('updaterSummary'))} ${statusBadge}</summary>
            <div class="inline-form" style="margin-top:10px">
              <div class="field" style="flex:2">
                <label>${esc(tr('updaterRepoLabel'))}</label>
                <input type="text" id="updater-repo" value="${esc(uCfg.repo || '')}" placeholder="${esc(uCfg.defaultRepo || 'EncoTime/Model_Scheduler')}" />
              </div>
              <button type="button" class="btn btn-sm" id="btn-save-updater">${esc(tr('save'))}</button>
              <button type="button" class="btn btn-sm" id="btn-check-update" ${isUpdating ? 'disabled' : ''}>${esc(tr('topCheckUpdate'))}</button>
              <button type="button" class="btn btn-sm btn-primary" id="btn-apply-update" ${isUpdating || !chk?.hasUpdate ? 'disabled' : ''}>${esc(tr('updaterApply'))}</button>
              <button type="button" class="btn btn-sm btn-ghost" id="btn-reload-ui">${esc(tr('updaterReloadUi'))}</button>
            </div>
            ${chk?.message ? `<div class="muted" style="margin-top:8px">${esc(translateServerMessage(uiState.lang, chk.message))}</div>` : ''}
            ${job.log ? `<pre class="log-pre" style="margin-top:8px">${esc(job.log)}</pre>` : ''}
          </details>
        </section>`;
    })()}

    <footer class="tab-footer">
      <span>${esc(tr('contactDev'))}</span>
      <button type="button" class="tab-footer-link" id="btn-open-github" title="${esc(tr('openGithubTitle'))}">CoffeeOwl@encotime.com</button>
    </footer>`;
}

// ================= TAB 7: LANGUAGE =================

function renderLanguageTab() {
  const optionsHtml = SUPPORTED_LANGUAGES.map((item) => {
    const active = uiState.lang === item.id;
    const localizedTitle = getLocalizedLanguageName(uiState.lang, item.id);
    return `
      <button type="button" class="lang-option ${active ? 'active' : ''}" data-select-lang="${esc(item.id)}" aria-pressed="${active}">
        <div>
          <div class="lang-option-title">${esc(localizedTitle)}</div>
          <div class="lang-option-sub">${esc(item.nativeName)}</div>
        </div>
        ${active ? `<span class="badge badge-info">${esc(tr('langCurrentBadge'))}</span>` : ''}
      </button>`;
  }).join('');

  return `
    <section class="card">
      <div class="card-header">
        <h2 class="card-title">${esc(tr('langCardTitle'))}</h2>
      </div>
      <div class="lang-list">${optionsHtml}</div>
    </section>`;
}

// ================= TAB: TRIGGERS =================

function renderTriggersTab() {
  const list = Array.isArray(uiState.data.config?.triggers) ? uiState.data.config.triggers : [];
  const maxCount = 20;

  const rows = list
    .map((item) => {
      const stBadge = item.enabled
        ? `<span class="badge badge-ok">${esc(tr('enable'))}</span>`
        : `<span class="badge badge-muted">${esc(tr('disabledBadge'))}</span>`;
      const defBadge = item.builtin ? `<span class="badge badge-info">${esc(tr('triggerDefaultBadge'))}</span>` : '';
      return `
        <div class="slot-row ${item.enabled ? '' : 'disabled'}">
          <div class="slot-main">
            <div class="slot-info">
              <div class="slot-title">
                <span>${esc(item.phrase)}</span>
                ${defBadge}
                ${stBadge}
              </div>
            </div>
          </div>
          <div class="slot-actions">
            <button type="button" class="btn btn-sm" data-trigger-toggle="${esc(item.id)}" data-enabled="${item.enabled}">${esc(item.enabled ? tr('disable') : tr('enable'))}</button>
            ${
              item.builtin
                ? ''
                : `<button type="button" class="btn btn-sm btn-danger" data-trigger-delete="${esc(item.id)}">${esc(tr('delete'))}</button>`
            }
          </div>
        </div>`;
    })
    .join('');

  return `
    <section class="card">
      <div class="card-header">
        <h2 class="card-title">${esc(tr('triggerAddTitle'))}</h2>
        <span class="muted">${esc(tr('triggerNewChatNote'))}</span>
      </div>
      <div class="inline-form">
        <div class="field" style="flex:1">
          <input type="text" id="new-trigger-phrase" maxlength="60" placeholder="${esc(tr('triggerPlaceholder'))}" />
        </div>
        <button type="button" class="btn btn-primary" id="btn-add-trigger" ${list.length >= maxCount ? 'disabled' : ''}>${esc(tr('add'))}</button>
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <h2 class="card-title">${esc(tr('triggerListTitle', { count: list.length, max: maxCount }))}</h2>
      </div>
      <div class="row-list">${rows}</div>
    </section>`;
}

// ================= RENDER & EVENT BINDING =================

function render() {
  syncStaticChrome();
  if (!uiState.data) {
    panelRoot.innerHTML = `<div class="loading-box">${esc(tr('loadingState'))}</div>`;
    return;
  }
  syncHeaderHealth();
  ensureCliJobPolling();
  ensureUpdatePolling();

  if (uiState.tab === 'routing') panelRoot.innerHTML = renderRoutingTab();
  else if (uiState.tab === 'providers') panelRoot.innerHTML = renderProvidersTab();
  else if (uiState.tab === 'keys') panelRoot.innerHTML = renderKeysTab();
  else if (uiState.tab === 'clis') panelRoot.innerHTML = renderClisTab();
  else if (uiState.tab === 'triggers') panelRoot.innerHTML = renderTriggersTab();
  else if (uiState.tab === 'backup') panelRoot.innerHTML = renderBackupTab();
  else if (uiState.tab === 'runs') panelRoot.innerHTML = renderRunsTab();
  else if (uiState.tab === 'language') panelRoot.innerHTML = renderLanguageTab();

  bindPanelEvents();
}

function populateAddSlotDatalist(stage, providerId) {
  const form = document.querySelector(`[data-add-slot-form="${stage}"]`);
  const combo = form?.querySelector('[data-model-combo]');
  const modelInput = form?.querySelector('.add-slot-model');
  const runnerSel = form?.querySelector('.add-slot-runner');
  const prov = uiState.data?.config?.providers?.[providerId];
  if (combo) {
    combo.dataset.providerId = providerId || '';
    const menu = combo.querySelector('.model-combo-menu');
    if (menu) menu.hidden = true;
  }
  if (modelInput) {
    const { all } = getModelOptionsForProvider(providerId);
    modelInput.value = prov?.defaultModel || all[0] || '';
  }
  if (runnerSel) {
    const isSub = prov?.kind === 'subscription';
    runnerSel.disabled = isSub;
    if (isSub) runnerSel.value = 'auto';
  }
}

function bindModelCombos() {
  const combos = [...panelRoot.querySelectorAll('[data-model-combo]')];
  const closeAll = (except = null) => {
    combos.forEach((c) => {
      if (c === except) return;
      const m = c.querySelector('.model-combo-menu');
      if (m) m.hidden = true;
    });
  };

  combos.forEach((combo) => {
    const input = combo.querySelector('input[type="text"]');
    const toggleBtn = combo.querySelector('.model-combo-toggle');
    const menu = combo.querySelector('.model-combo-menu');
    if (!input || !toggleBtn || !menu) return;

    let activeIndex = -1;

    const renderOptions = (filterQuery = '') => {
      const pid = combo.dataset.providerId || '';
      const { pinned, others, selectedSet } = getModelOptionsForProvider(pid);
      const q = String(filterQuery || '').trim().toLowerCase();
      const filterList = (arr) => (q ? arr.filter((m) => m.toLowerCase().includes(q)) : arr);
      const fPinned = filterList(pinned);
      const fOthers = filterList(others);

      if (fPinned.length === 0 && fOthers.length === 0) {
        menu.hidden = true;
        return;
      }

      const curVal = input.value.trim();
      const renderItem = (m) => {
        const isSelected = m === curVal;
        const isStarred = selectedSet?.has(m);
        return `<button type="button" class="model-combo-opt ${isSelected ? 'is-selected' : ''}" data-combo-val="${esc(m)}">
          <span>${esc(m)}</span>
          ${isStarred ? '<span class="model-combo-dot" aria-hidden="true"></span>' : ''}
        </button>`;
      };

      let html = fPinned.map(renderItem).join('');
      if (fPinned.length > 0 && fOthers.length > 0) {
        html += '<div class="model-combo-sep"></div>';
      }
      html += fOthers.map(renderItem).join('');
      menu.innerHTML = html;
      activeIndex = -1;

      const rect = combo.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const shouldFlipUp = spaceBelow < 220 && rect.top > 240;
      menu.classList.toggle('open-up', shouldFlipUp);
      menu.hidden = false;

      // Scroll currently selected item into view cleanly
      const selectedEl = menu.querySelector('.model-combo-opt.is-selected');
      if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' });
    };

    const pickOption = (val) => {
      input.value = val;
      menu.hidden = true;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    let pointerInMenu = false;
    menu.addEventListener('pointerdown', (ev) => {
      pointerInMenu = true;
      const opt = ev.target.closest('[data-combo-val]');
      if (!opt) return;
      ev.preventDefault();
      pickOption(opt.dataset.comboVal);
    });
    menu.addEventListener('pointerup', () => {
      setTimeout(() => {
        pointerInMenu = false;
      }, 0);
    });

    input.addEventListener('focus', () => {
      closeAll(combo);
      // Always show full unfiltered model list on focus so pre-filled values never hide other models
      renderOptions('');
    });

    input.addEventListener('click', () => {
      if (menu.hidden) {
        closeAll(combo);
        renderOptions('');
      }
    });

    input.addEventListener('input', () => {
      renderOptions(input.value);
    });

    input.addEventListener('blur', () => {
      setTimeout(() => {
        if (pointerInMenu) return;
        if (!combo.contains(document.activeElement)) {
          menu.hidden = true;
        }
      }, 140);
    });

    input.addEventListener('keydown', (ev) => {
      const items = [...menu.querySelectorAll('.model-combo-opt')];
      if (ev.key === 'Escape') {
        menu.hidden = true;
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
        items[activeIndex].scrollIntoView({ block: 'nearest' });
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (menu.hidden || items.length === 0) return;
        activeIndex = activeIndex <= 0 ? items.length - 1 : activeIndex - 1;
        items.forEach((el, i) => el.classList.toggle('is-highlighted', i === activeIndex));
        items[activeIndex].scrollIntoView({ block: 'nearest' });
      } else if (ev.key === 'Enter' && !menu.hidden && activeIndex >= 0 && items[activeIndex]) {
        ev.preventDefault();
        pickOption(items[activeIndex].dataset.comboVal);
      }
    });

    toggleBtn.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      if (!menu.hidden) {
        menu.hidden = true;
      } else {
        closeAll(combo);
        input.focus();
        renderOptions('');
      }
    });
  });
}

function bindPanelEvents() {
  bindModelCombos();
  // Cross-tab shortcut links
  panelRoot.querySelectorAll('[data-goto-tab]').forEach((el) => {
    el.addEventListener('click', () => setTab(el.dataset.gotoTab));
  });
  panelRoot.querySelectorAll('[data-goto-provider]').forEach((el) => {
    el.addEventListener('click', () => {
      uiState.selectedProvider = el.dataset.gotoProvider;
      setTab('providers');
    });
  });

  // ---- TAB 7: LANGUAGE EVENTS ----
  panelRoot.querySelectorAll('[data-select-lang]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextLang = btn.dataset.selectLang;
      if (!nextLang || !VALID_LANGUAGE_SET.has(nextLang)) return;
      if (uiState.lang === nextLang) return;
      uiState.lang = nextLang;
      writeCachedLang(nextLang);
      render();
      try {
        const res = await callTool('app_set_language', { language: nextLang });
        if (res.config && uiState.data) uiState.data.config = res.config;
        showToast(tr('langSwitchedToast'));
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  // ---- TAB 1 EVENTS ----
  const refreshQuotaBtn = document.getElementById('btn-refresh-quota');
  if (refreshQuotaBtn) {
    refreshQuotaBtn.addEventListener('click', () => {
      fetchAgyQuota({ forceRefresh: true, silent: false });
    });
  }
  document.getElementById('btn-refresh-opencode-quota')?.addEventListener('click', () => {
    fetchOpencodeQuota({ forceRefresh: true, silent: false });
  });
  document.getElementById('btn-refresh-provider-quotas')?.addEventListener('click', () => {
    fetchProviderQuotas({ forceRefresh: true, silent: false });
  });
  document.getElementById('btn-check-pool-balance')?.addEventListener('click', () => {
    fetchProviderQuotas({ providerId: uiState.selectedKeyPool, forceRefresh: true, silent: false });
  });

  for (const stage of ['plan', 'implement']) {
    const sel = panelRoot.querySelector(`.add-slot-provider[data-stage="${stage}"]`);
    if (sel) {
      populateAddSlotDatalist(stage, sel.value);
      sel.addEventListener('change', () => populateAddSlotDatalist(stage, sel.value));
    }
  }

  // Pointer-based 6-dot drag handle reorder
  panelRoot.querySelectorAll('.drag-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      const stage = handle.dataset.dragStage;
      const fromIdx = Number(handle.dataset.dragIndex);
      const listEl = panelRoot.querySelector(`[data-stage-list="${stage}"]`);
      if (!listEl) return;
      const rowEls = [...listEl.querySelectorAll(`[data-slot-stage="${stage}"]`)];
      if (rowEls.length <= 1) return;

      ev.preventDefault();
      handle.setPointerCapture(ev.pointerId);
      const sourceRow = rowEls[fromIdx];
      sourceRow?.classList.add('is-dragging');

      let insertIdx = fromIdx;

      const clearMarkers = () => {
        rowEls.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      };

      const onMove = (moveEv) => {
        clearMarkers();
        const y = moveEv.clientY;
        let computed = rowEls.length - 1;
        for (let i = 0; i < rowEls.length; i++) {
          const rect = rowEls[i].getBoundingClientRect();
          const mid = rect.top + rect.height / 2;
          if (y < mid) {
            computed = i;
            if (i !== fromIdx) rowEls[i].classList.add('drop-before');
            insertIdx = i > fromIdx ? i - 1 : i;
            return;
          }
        }
        if (computed !== fromIdx) rowEls[computed].classList.add('drop-after');
        insertIdx = computed;
      };

      const cleanup = () => {
        clearMarkers();
        sourceRow?.classList.remove('is-dragging');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onCancel);
        if (handle.hasPointerCapture(ev.pointerId)) {
          handle.releasePointerCapture(ev.pointerId);
        }
      };

      const onCancel = () => cleanup();

      const onUp = async () => {
        cleanup();
        if (insertIdx === fromIdx || insertIdx < 0 || insertIdx >= rowEls.length) return;
        const routing = structuredClone(uiState.data.config.routing);
        const list = routing[stage];
        const [moved] = list.splice(fromIdx, 1);
        list.splice(insertIdx, 0, moved);
        try {
          const res = await callTool('app_save_routing', { routing });
          uiState.data.config = res.config;
          uiState.editingSlot = null;
          showToast(tr('toastPrioritySaved'));
          render();
        } catch (e) {
          showToast(e.message);
        }
      };

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onCancel);
    });
  });

  panelRoot.querySelectorAll('[data-move-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [stage, idxStr, dir] = btn.dataset.moveSlot.split(':');
      const idx = Number(idxStr);
      const routing = structuredClone(uiState.data.config.routing);
      const list = routing[stage];
      const target = dir === 'up' ? idx - 1 : idx + 1;
      if (target < 0 || target >= list.length) return;
      [list[idx], list[target]] = [list[target], list[idx]];
      try {
        const res = await callTool('app_save_routing', { routing });
        uiState.data.config = res.config;
        uiState.editingSlot = null;
        showToast(tr('toastPrioritySaved'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  panelRoot.querySelectorAll('[data-edit-slot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [stage, idxStr] = btn.dataset.editSlot.split(':');
      uiState.editingSlot = { stage, index: Number(idxStr) };
      render();
    });
  });

  panelRoot.querySelectorAll('[data-cancel-slot-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.editingSlot = null;
      render();
    });
  });

  panelRoot.querySelectorAll('[data-save-slot-edit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [stage, idxStr] = btn.dataset.saveSlotEdit.split(':');
      const idx = Number(idxStr);
      const row = btn.closest('.slot-row');
      const routing = structuredClone(uiState.data.config.routing);
      const slot = routing[stage]?.[idx];
      if (!slot || !row) return;
      const prov = uiState.data.config.providers[slot.providerId];
      const nextModel = row.querySelector('.edit-slot-model')?.value.trim() ?? '';
      const nextLabel = row.querySelector('.edit-slot-label')?.value.trim() ?? '';
      const nextRunner =
        prov?.kind === 'subscription' ? 'auto' : row.querySelector('.edit-slot-runner')?.value || 'auto';
      slot.model = nextModel;
      slot.label = nextLabel || prov?.name || slot.providerId;
      slot.runner = nextRunner;
      try {
        const res = await callTool('app_save_routing', { routing });
        uiState.data.config = res.config;
        uiState.editingSlot = null;
        showToast(tr('toastSlotSaved'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  panelRoot.querySelectorAll('[data-toggle-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [stage, idxStr] = btn.dataset.toggleSlot.split(':');
      const routing = structuredClone(uiState.data.config.routing);
      routing[stage][Number(idxStr)].enabled = !routing[stage][Number(idxStr)].enabled;
      try {
        const res = await callTool('app_save_routing', { routing });
        uiState.data.config = res.config;
        uiState.editingSlot = null;
        showToast(tr('toastSlotToggled'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  panelRoot.querySelectorAll('[data-del-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [stage, idxStr] = btn.dataset.delSlot.split(':');
      const routing = structuredClone(uiState.data.config.routing);
      routing[stage].splice(Number(idxStr), 1);
      try {
        const res = await callTool('app_save_routing', { routing });
        uiState.data.config = res.config;
        uiState.editingSlot = null;
        showToast(tr('toastSlotRemoved'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  panelRoot.querySelectorAll('[data-add-slot-btn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const stage = btn.dataset.addSlotBtn;
      const form = panelRoot.querySelector(`[data-add-slot-form="${stage}"]`);
      const providerId = form.querySelector('.add-slot-provider').value;
      const model = form.querySelector('.add-slot-model').value.trim();
      const label = form.querySelector('.add-slot-label').value.trim();
      const runnerSel = form.querySelector('.add-slot-runner');
      const provider = uiState.data.config.providers[providerId];
      const runner = provider?.kind === 'subscription' ? 'auto' : runnerSel?.value || 'auto';
      const routing = structuredClone(uiState.data.config.routing);
      const effModel = model || provider.defaultModel;
      routing[stage].push({
        id: `${stage}-${Date.now().toString(36)}`,
        providerId,
        model: effModel,
        label: label || provider.name,
        enabled: true,
        quotaGroup: '',
        runner,
      });
      try {
        const res = await callTool('app_save_routing', { routing });
        uiState.data.config = res.config;
        uiState.editingSlot = null;
        showToast(tr('toastSlotAdded'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  document.getElementById('btn-save-failover')?.addEventListener('click', async () => {
    const failover = {
      agyReservePercent: Number(document.getElementById('fo-reserve').value),
      agyUsageCacheSec: Number(document.getElementById('fo-cache').value),
      rateLimitCooldownSec: Number(document.getElementById('fo-429').value),
      networkCooldownSec: Number(document.getElementById('fo-5xx').value),
      maxProviderSwitches: Number(document.getElementById('fo-switches').value),
      maxKeyRetriesPerProvider: Number(document.getElementById('fo-key-retries').value),
    };
    try {
      const res = await callTool('app_save_routing', { failover });
      uiState.data.config = res.config;
      showToast(tr('toastFailoverSaved'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  // ---- BACKUP TAB EVENTS ----
  document.getElementById('btn-export-cfg')?.addEventListener('click', async () => {
    try {
      const res = await callTool('app_export_config', {});
      uiState.exportText = JSON.stringify(res.backup, null, 2);
      showToast(tr('toastBackupGenerated', { version: res.backup?.pluginVersion || uiState.data.pluginVersion }));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-copy-export')?.addEventListener('click', async () => {
    const box = document.getElementById('export-json-box');
    try {
      await navigator.clipboard.writeText(uiState.exportText);
      showToast(tr('toastCopied'));
    } catch {
      if (box) {
        box.focus();
        box.select();
      }
      showToast(tr('toastSelectCopy'));
    }
  });

  document.getElementById('btn-download-export')?.addEventListener('click', () => {
    if (!uiState.exportText) return;
    const version = uiState.data?.pluginVersion || '1.0.0';
    const blob = new Blob([uiState.exportText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `model-scheduler-backup-v${version}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(tr('toastDownloadStarted'));
  });

  document.getElementById('import-json-box')?.addEventListener('input', (ev) => {
    uiState.importText = ev.target.value;
    uiState.importFeedback = null;
  });

  document.getElementById('import-file-input')?.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    try {
      uiState.importText = await file.text();
      uiState.importFeedback = null;
      showToast(tr('toastFileLoaded', { name: file.name }));
      render();
    } catch {
      uiState.importFeedback = { ok: false, message: '配置参数错误' };
      showToast('配置参数错误');
      render();
    }
  });

  document.getElementById('btn-import-cfg')?.addEventListener('click', async () => {
    const box = document.getElementById('import-json-box');
    const text = (box?.value ?? uiState.importText ?? '').trim();
    uiState.importText = text;
    if (!text) {
      uiState.importFeedback = { ok: false, message: '配置参数错误' };
      showToast('配置参数错误');
      render();
      return;
    }
    try {
      const res = await callTool('app_import_config', { jsonText: text });
      uiState.data.config = res.config;
      syncLangFromConfig(res.config);
      if (res.keys) uiState.data.keys = res.keys;
      if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
      if (res.updaterStatus) uiState.data.updaterStatus = res.updaterStatus;
      uiState.importFeedback = { ok: true, message: tr('backupImportOk') };
      showToast(tr('toastImportOk'));
      render();
    } catch (e) {
      const msg = e?.message || '配置参数错误';
      uiState.importFeedback = { ok: false, message: msg };
      showToast(msg);
      render();
    }
  });

  // ---- TAB 2 EVENTS ----
  panelRoot.querySelectorAll('[data-select-provider]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.providerPickerMode = null;
      uiState.selectedProvider = btn.dataset.selectProvider;
      uiState.modelSearch = '';
      render();
    });
  });

  document.getElementById('btn-open-add-provider')?.addEventListener('click', () => {
    uiState.providerPickerMode = 'list';
    uiState.providerPickerSearch = '';
    render();
  });

  document.getElementById('btn-picker-back')?.addEventListener('click', () => {
    uiState.providerPickerMode = null;
    render();
  });

  document.getElementById('btn-form-back')?.addEventListener('click', () => {
    uiState.providerPickerMode = 'list';
    render();
  });

  document.getElementById('btn-cancel-add-provider')?.addEventListener('click', () => {
    uiState.providerPickerMode = null;
    render();
  });

  document.getElementById('picker-search-input')?.addEventListener('input', (ev) => {
    uiState.providerPickerSearch = ev.target.value;
    render();
    const input = document.getElementById('picker-search-input');
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  });

  document.getElementById('btn-pick-custom')?.addEventListener('click', () => {
    uiState.providerDraft = {
      templateId: 'custom',
      name: '',
      defaultBaseUrl: '',
      baseUrl: '',
      wireApi: 'chat',
      timeoutSec: 300,
    };
    uiState.providerPickerMode = 'form';
    render();
  });

  panelRoot.querySelectorAll('[data-pick-template]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tpl = (uiState.data.providerTemplates || []).find((x) => x.id === btn.dataset.pickTemplate);
      if (!tpl) return;
      uiState.providerDraft = {
        templateId: tpl.id,
        name: tpl.name,
        defaultBaseUrl: tpl.defaultBaseUrl,
        baseUrl: '',
        wireApi: tpl.wireApi || 'chat',
        tokenGroup: tpl.tokenGroup || '',
        timeoutSec: 300,
      };
      uiState.providerPickerMode = 'form';
      render();
    });
  });

  panelRoot.querySelectorAll('[data-open-ext]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const url = btn.dataset.openExt;
      if (!url) return;
      try {
        await app.openLink({ url });
      } catch {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    });
  });

  panelRoot.querySelectorAll('[data-set-add-endpoint]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.setAddEndpoint || '';
      const input = document.getElementById('add-prov-baseurl');
      if (input) input.value = url;
      if (uiState.providerDraft) uiState.providerDraft.baseUrl = url;
      const errEl = document.getElementById('add-prov-url-err');
      if (errEl) errEl.textContent = '';
      const confirmBtn = document.getElementById('btn-confirm-add-provider');
      if (confirmBtn && !isDuplicateProviderName(document.getElementById('add-prov-name')?.value || '')) {
        confirmBtn.disabled = false;
      }
    });
  });

  document.getElementById('add-prov-baseurl')?.addEventListener('input', (ev) => {
    const val = ev.target.value.trim();
    if (uiState.providerDraft) uiState.providerDraft.baseUrl = val;
    const urlBad = isPackyConsoleUrlUi(val);
    const errEl = document.getElementById('add-prov-url-err');
    const confirmBtn = document.getElementById('btn-confirm-add-provider');
    if (errEl) errEl.textContent = urlBad ? tr('packyConsoleUrlErr') : '';
    if (confirmBtn) {
      confirmBtn.disabled = urlBad || isDuplicateProviderName(document.getElementById('add-prov-name')?.value || '');
    }
  });

  panelRoot.querySelectorAll('[data-set-prov-endpoint]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.setProvEndpoint || '';
      const input = document.getElementById('prov-baseurl');
      if (input) input.value = url;
      const errEl = document.getElementById('prov-url-err');
      if (errEl) errEl.textContent = '';
    });
  });

  document.getElementById('prov-baseurl')?.addEventListener('input', (ev) => {
    const urlBad = isPackyConsoleUrlUi(ev.target.value.trim());
    const errEl = document.getElementById('prov-url-err');
    if (errEl) errEl.textContent = urlBad ? tr('packyConsoleUrlErr') : '';
  });

  document.getElementById('btn-load-packy-groups')?.addEventListener('click', async () => {
    uiState.packyCatalogLoading = true;
    render();
    try {
      const res = await callTool('app_get_packy_catalog', { forceRefresh: true });
      if (res.ok && res.catalog) {
        uiState.packyCatalog = res.catalog;
        showToast(tr('toastPackyGroupsLoaded', { count: res.catalog.groups?.length || 0 }));
      } else {
        showToast(res.error || tr('actionFailed'));
      }
    } catch (e) {
      showToast(e.message);
    } finally {
      uiState.packyCatalogLoading = false;
      render();
    }
  });

  document.getElementById('prov-token-group-select')?.addEventListener('change', (ev) => {
    const chosen = ev.target.value;
    const g = (uiState.packyCatalog?.groups || []).find((x) => x.id === chosen);
    const wireEl = document.getElementById('prov-wire');
    if (g?.recommendedWireApi && wireEl) {
      wireEl.value = g.recommendedWireApi;
    }
  });

  document.getElementById('btn-save-balance-auth')?.addEventListener('click', async () => {
    const pid = uiState.selectedProvider;
    const consoleUrl = document.getElementById('prov-console-url')?.value.trim() || '';
    const userId = document.getElementById('prov-balance-uid')?.value.trim() || '';
    const systemAccessToken = document.getElementById('prov-system-token')?.value.trim() || '';
    try {
      const res = await callTool('app_save_balance_auth', {
        providerId: pid,
        action: 'save',
        consoleUrl,
        userId,
        ...(systemAccessToken ? { systemAccessToken } : {}),
      });
      if (res.config) uiState.data.config = res.config;
      if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
      if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
      showToast(tr('toastBalanceAuthSaved'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-clear-balance-auth')?.addEventListener('click', async () => {
    const pid = uiState.selectedProvider;
    try {
      const res = await callTool('app_save_balance_auth', { providerId: pid, action: 'clear' });
      if (res.config) uiState.data.config = res.config;
      if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
      if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
      showToast(tr('toastBalanceAuthCleared'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('add-prov-name')?.addEventListener('input', (ev) => {
    const val = ev.target.value;
    if (uiState.providerDraft) uiState.providerDraft.name = val;
    const dup = isDuplicateProviderName(val);
    const errEl = document.getElementById('add-prov-name-err');
    const confirmBtn = document.getElementById('btn-confirm-add-provider');
    if (errEl) errEl.textContent = dup ? tr('duplicateNameErr', { name: val.trim() }) : '';
    if (confirmBtn) confirmBtn.disabled = dup;
  });

  document.getElementById('btn-confirm-add-provider')?.addEventListener('click', async () => {
    const name = document.getElementById('add-prov-name')?.value.trim() || '';
    if (!name) return showToast(tr('toastEnterProviderName'));
    if (isDuplicateProviderName(name)) return showToast(tr('duplicateNameErr', { name }));
    const baseUrl = document.getElementById('add-prov-baseurl')?.value.trim() || '';
    if (isPackyConsoleUrlUi(baseUrl)) return showToast(tr('packyConsoleUrlErr'));
    const tokenGroupEl = document.getElementById('add-prov-token-group');
    const payload = {
      templateId: uiState.providerDraft?.templateId || 'custom',
      name,
      baseUrl,
      wireApi: document.getElementById('add-prov-wire')?.value || 'chat',
      ...(tokenGroupEl ? { tokenGroup: tokenGroupEl.value.trim() } : {}),
      timeoutSec: Number(document.getElementById('add-prov-timeout')?.value) || 300,
    };
    try {
      const res = await callTool('app_add_provider', payload);
      uiState.data.config = res.config;
      uiState.data.keys = res.keys;
      if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
      uiState.selectedProvider = res.provider.id;
      uiState.providerPickerMode = null;
      uiState.providerDraft = null;
      showToast(tr('toastProviderAdded', { name: res.provider.name }));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('prov-name')?.addEventListener('input', (ev) => {
    const val = ev.target.value;
    const dup = isDuplicateProviderName(val, uiState.selectedProvider);
    const errEl = document.getElementById('prov-name-err');
    const saveBtn = document.getElementById('btn-save-provider');
    if (errEl) errEl.textContent = dup ? tr('duplicateNameErr', { name: val.trim() }) : '';
    if (saveBtn) saveBtn.disabled = dup;
  });

  document.getElementById('btn-save-provider')?.addEventListener('click', async () => {
    const pid = uiState.selectedProvider;
    const patch = {
      enabled: document.getElementById('prov-enabled').value === 'true',
      defaultModel: document.getElementById('prov-model').value.trim(),
      timeoutSec: Number(document.getElementById('prov-timeout').value) || 300,
      planSandbox: document.getElementById('prov-plan-sandbox').value,
      implementSandbox: document.getElementById('prov-impl-sandbox').value,
    };
    const nameEl = document.getElementById('prov-name');
    if (nameEl) {
      const nm = nameEl.value.trim();
      if (!nm) return showToast(tr('toastEnterProviderName'));
      if (isDuplicateProviderName(nm, pid)) return showToast(tr('duplicateNameErr', { name: nm }));
      patch.name = nm;
    }
    const cliEl = document.getElementById('prov-cli');
    if (cliEl) patch.cli = cliEl.value;
    const baseEl = document.getElementById('prov-baseurl');
    if (baseEl) {
      const nextUrl = baseEl.value.trim();
      if (isPackyConsoleUrlUi(nextUrl)) return showToast(tr('packyConsoleUrlErr'));
      patch.baseUrl = nextUrl;
    }
    const wireEl = document.getElementById('prov-wire');
    if (wireEl && !wireEl.disabled) patch.wireApi = wireEl.value;
    const tgSelect = document.getElementById('prov-token-group-select');
    const tgInput = document.getElementById('prov-token-group');
    if (tgSelect) patch.tokenGroup = tgSelect.value.trim();
    else if (tgInput) patch.tokenGroup = tgInput.value.trim();
    const epFailoverEl = document.getElementById('prov-endpoint-failover');
    if (epFailoverEl) patch.endpointFailover = epFailoverEl.checked;
    const disableGitEl = document.getElementById('prov-disable-git');
    if (disableGitEl) patch.disableGitInstructions = disableGitEl.checked;
    const disable1mEl = document.getElementById('prov-disable-1m');
    if (disable1mEl) patch.disable1mContext = disable1mEl.checked;
    const qgEl = document.getElementById('prov-quota-group');
    if (qgEl) patch.quotaGroupOverride = qgEl.value.trim();

    try {
      const res = await callTool('app_save_provider', { providerId: pid, patch });
      uiState.data.config = res.config;
      if (res.keys) uiState.data.keys = res.keys;
      if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
      if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
      showToast(tr('toastProviderSaved'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-delete-provider')?.addEventListener('click', async () => {
    const pid = uiState.selectedProvider;
    try {
      const res = await callTool('app_delete_provider', { providerId: pid });
      uiState.data.config = res.config;
      uiState.data.keys = res.keys;
      if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
      uiState.selectedProvider = 'agy';
      showToast(tr('toastProviderDeleted'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-keys-add-provider')?.addEventListener('click', () => {
    uiState.providerPickerMode = 'list';
    uiState.providerPickerSearch = '';
    setTab('providers');
  });

  document.getElementById('btn-fetch-models')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const res = await callTool('app_fetch_models', { providerId: uiState.selectedProvider });
      if (res.config) uiState.data.config = res.config;
      showToast(res.ok ? tr('toastModelsFetched', { count: res.models.length }) : res.error || tr('actionFailed'));
      render();
    } catch (e) {
      showToast(e.message);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('model-search-input')?.addEventListener('input', (ev) => {
    uiState.modelSearch = ev.target.value;
    render();
    const input = document.getElementById('model-search-input');
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  });

  document.getElementById('btn-save-selected-models')?.addEventListener('click', async () => {
    const pid = uiState.selectedProvider;
    const current = uiState.data.config.providers[pid];
    const selectedSet = new Set(current.selectedModels || []);
    panelRoot.querySelectorAll('.chk-model').forEach((chk) => {
      if (chk.checked) selectedSet.add(chk.value);
      else selectedSet.delete(chk.value);
    });
    try {
      const res = await callTool('app_save_provider', {
        providerId: pid,
        patch: { selectedModels: [...selectedSet] },
      });
      uiState.data.config = res.config;
      showToast(tr('toastModelsSaved'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  // ---- TAB 3 EVENTS ----
  panelRoot.querySelectorAll('[data-select-key-pool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.selectedKeyPool = btn.dataset.selectKeyPool;
      render();
    });
  });

  document.getElementById('btn-add-key')?.addEventListener('click', async () => {
    const label = document.getElementById('new-key-label').value.trim();
    const secret = document.getElementById('new-key-secret').value.trim();
    if (!secret) return showToast(tr('toastEnterKey'));
    try {
      const res = await callTool('app_manage_keys', {
        providerId: uiState.selectedKeyPool,
        action: 'add',
        label,
        secret,
      });
      uiState.data.keys = res.keys;
      uiState.data.config = res.config;
      if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
      showToast(tr('toastKeyAdded'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-bulk-import')?.addEventListener('click', async () => {
    const rawText = document.getElementById('bulk-keys-text').value;
    if (!rawText.trim()) return showToast(tr('toastBulkEmpty'));
    try {
      const res = await callTool('app_manage_keys', {
        providerId: uiState.selectedKeyPool,
        action: 'bulk_import',
        rawText,
      });
      uiState.data.keys = res.keys;
      uiState.data.config = res.config;
      if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
      const added = res.addedCount ?? res.keys?.[uiState.selectedKeyPool]?.length ?? 0;
      showToast(tr('toastBulkAdded', { count: added }));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  panelRoot.querySelectorAll('[data-set-rotation]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await callTool('app_manage_keys', {
          providerId: uiState.selectedKeyPool,
          action: 'set_rotation',
          rotationMode: btn.dataset.setRotation,
        });
        uiState.data.config = res.config;
        showToast(tr('toastRotationUpdated'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  // Pointer-based 6-dot drag handle reorder for API Keys list
  panelRoot.querySelectorAll('.key-drag-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      const fromIdx = Number(handle.dataset.keyDragIndex);
      const listEl = document.getElementById('key-drag-list');
      if (!listEl) return;
      const rowEls = [...listEl.querySelectorAll('[data-key-row-id]')];
      if (rowEls.length <= 1) return;

      ev.preventDefault();
      handle.setPointerCapture(ev.pointerId);
      const sourceRow = rowEls[fromIdx];
      sourceRow?.classList.add('is-dragging');

      let insertIdx = fromIdx;

      const clearMarkers = () => {
        rowEls.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      };

      const onMove = (moveEv) => {
        clearMarkers();
        const y = moveEv.clientY;
        let computed = rowEls.length - 1;
        for (let i = 0; i < rowEls.length; i++) {
          const rect = rowEls[i].getBoundingClientRect();
          const mid = rect.top + rect.height / 2;
          if (y < mid) {
            computed = i;
            if (i !== fromIdx) rowEls[i].classList.add('drop-before');
            insertIdx = i > fromIdx ? i - 1 : i;
            return;
          }
        }
        if (computed !== fromIdx) rowEls[computed].classList.add('drop-after');
        insertIdx = computed;
      };

      const cleanup = () => {
        clearMarkers();
        sourceRow?.classList.remove('is-dragging');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onCancel);
        if (handle.hasPointerCapture(ev.pointerId)) {
          handle.releasePointerCapture(ev.pointerId);
        }
      };

      const onCancel = () => cleanup();

      const onUp = async () => {
        cleanup();
        if (insertIdx === fromIdx || insertIdx < 0 || insertIdx >= rowEls.length) return;
        const orderedKeyIds = rowEls.map((r) => r.dataset.keyRowId);
        const [movedId] = orderedKeyIds.splice(fromIdx, 1);
        orderedKeyIds.splice(insertIdx, 0, movedId);
        try {
          const res = await callTool('app_manage_keys', {
            providerId: uiState.selectedKeyPool,
            action: 'reorder',
            orderedKeyIds,
          });
          uiState.data.keys = res.keys;
          showToast(tr('toastPrioritySaved'));
          render();
        } catch (e) {
          showToast(e.message);
        }
      };

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onCancel);
    });
  });

  panelRoot.querySelectorAll('[data-key-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.keyAction;
      const keyId = btn.dataset.keyId;
      const providerId = uiState.selectedKeyPool;
      btn.disabled = true;
      try {
        if (action === 'test') {
          const res = await callTool('app_test_key', { providerId, keyId });
          uiState.data.keys = res.keys;
          uiState.data.config = res.config;
          if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
          showToast(
            res.ok
              ? tr('toastKeyTestOk', { ms: res.latencyMs })
              : tr('toastKeyTestFail', { err: res.error || tr('actionFailed') }),
          );
        } else if (action === 'move_up' || action === 'move_down') {
          const res = await callTool('app_manage_keys', {
            providerId,
            action: 'move',
            keyId,
            direction: action === 'move_up' ? 'up' : 'down',
          });
          uiState.data.keys = res.keys;
        } else if (action === 'toggle') {
          const res = await callTool('app_manage_keys', {
            providerId,
            action: 'update',
            keyId,
            enabled: btn.dataset.enabled !== 'true',
          });
          uiState.data.keys = res.keys;
          if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
          showToast(tr('toastKeyUpdated'));
        } else if (action === 'reset') {
          const res = await callTool('app_manage_keys', {
            providerId,
            action: 'update',
            keyId,
            resetState: true,
          });
          uiState.data.keys = res.keys;
          if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
          showToast(tr('toastKeyReset'));
        } else if (action === 'delete') {
          const res = await callTool('app_manage_keys', { providerId, action: 'delete', keyId });
          uiState.data.keys = res.keys;
          if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
          showToast(tr('toastKeyDeleted'));
        }
        render();
      } catch (e) {
        showToast(e.message);
      } finally {
        btn.disabled = false;
      }
    });
  });

  // ---- TAB 4 EVENTS ----
  document.getElementById('btn-detect-all-clis')?.addEventListener('click', async (ev) => {
    ev.currentTarget.disabled = true;
    try {
      const res = await callTool('app_cli_detect', { checkLatest: false });
      uiState.data.clis = res.clis;
      showToast(tr('toastCliDetected'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-check-latest-clis')?.addEventListener('click', async (ev) => {
    ev.currentTarget.disabled = true;
    try {
      const res = await callTool('app_cli_detect', { checkLatest: true });
      uiState.data.clis = res.clis;
      showToast(tr('toastCheckDone'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  panelRoot.querySelectorAll('[data-cli-detect]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await callTool('app_cli_detect', { cliId: btn.dataset.cliDetect, checkLatest: true });
        uiState.data.clis = res.clis;
        showToast(tr('toastCliDetected'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  panelRoot.querySelectorAll('[data-cli-install]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cliId = btn.dataset.cliInstall;
      uiState.confirmUninstallCliId = null;
      btn.disabled = true;
      try {
        const res = await callTool('app_cli_install', { cliId });
        uiState.data.clis = res.clis;
        showToast(tr('toastCliInstallStarted'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  panelRoot.querySelectorAll('[data-cli-uninstall]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.confirmUninstallCliId = btn.dataset.cliUninstall;
      render();
    });
  });

  panelRoot.querySelectorAll('[data-cli-uninstall-cancel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.confirmUninstallCliId = null;
      render();
    });
  });

  panelRoot.querySelectorAll('[data-cli-uninstall-confirm]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cliId = btn.dataset.cliUninstallConfirm;
      uiState.confirmUninstallCliId = null;
      btn.disabled = true;
      try {
        const res = await callTool('app_cli_uninstall', { cliId });
        uiState.data.clis = res.clis;
        showToast(tr('toastCliUninstallStarted'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  panelRoot.querySelectorAll('[data-cli-save-path]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cliId = btn.dataset.cliSavePath;
      const input = panelRoot.querySelector(`.cli-custom-path[data-cli-id="${cliId}"]`);
      try {
        const res = await callTool('app_cli_set_path', { cliId, path: input?.value || '' });
        uiState.data.config = res.config;
        uiState.data.clis = res.clis;
        showToast(tr('toastCliPathSaved'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  // ---- TRIGGERS TAB EVENTS ----
  const submitNewTrigger = async () => {
    const input = document.getElementById('new-trigger-phrase');
    const phrase = input?.value.trim() || '';
    if (!phrase) {
      showToast(tr('toastEnterTrigger'));
      return;
    }
    try {
      const res = await callTool('app_manage_triggers', { action: 'add', phrase });
      uiState.data.config = res.config;
      showToast(tr('toastTriggerAdded'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  };
  document.getElementById('btn-add-trigger')?.addEventListener('click', submitNewTrigger);
  document.getElementById('new-trigger-phrase')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submitNewTrigger();
    }
  });
  panelRoot.querySelectorAll('[data-trigger-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.triggerToggle;
      const enabled = btn.dataset.enabled !== 'true';
      try {
        const res = await callTool('app_manage_triggers', { action: 'toggle', id, enabled });
        uiState.data.config = res.config;
        showToast(tr('toastTriggerToggled'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });
  panelRoot.querySelectorAll('[data-trigger-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.triggerDelete;
      try {
        const res = await callTool('app_manage_triggers', { action: 'delete', id });
        uiState.data.config = res.config;
        showToast(tr('toastTriggerDeleted'));
        render();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  // ---- TAB 6 EVENTS ----
  document.getElementById('btn-cancel-run')?.addEventListener('click', async () => {
    try {
      const res = await callTool('app_cancel_run', {});
      uiState.data.activeRun = res.activeRun;
      showToast(tr('toastRunAborted'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-clear-runs')?.addEventListener('click', async () => {
    try {
      const res = await callTool('app_clear_runs', {});
      uiState.data.runs = res.runs || [];
      showToast(tr('toastRunsCleared'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-gen-diag')?.addEventListener('click', async () => {
    try {
      const res = await callTool('app_get_diagnostics', {});
      uiState.diagnosticsText = JSON.stringify(res.report, null, 2);
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-copy-diag')?.addEventListener('click', async () => {
    const box = document.getElementById('diag-box');
    try {
      await navigator.clipboard.writeText(uiState.diagnosticsText);
      showToast(tr('toastDiagCopied'));
    } catch {
      if (box) {
        box.focus();
        box.select();
      }
      showToast(tr('toastSelectCopy'));
    }
  });

  const loadRecentLogs = async () => {
    uiState.logsLoading = true;
    render();
    try {
      const res = await callTool('app_get_logs', {
        level: uiState.logFilterLevel,
        category: uiState.logFilterCategory,
        limit: 120,
      });
      uiState.logEntries = res.entries || [];
      uiState.data.loggingMeta = {
        defaultDir: res.defaultDir,
        effectiveDir: res.effectiveDir,
        enabled: res.enabled,
        level: res.level,
        retentionHours: res.retentionHours,
        fileCount: res.fileCount,
        totalBytes: res.totalBytes,
      };
    } catch (e) {
      showToast(e.message);
    } finally {
      uiState.logsLoading = false;
      render();
    }
  };

  document.getElementById('btn-save-logging')?.addEventListener('click', async () => {
    const enabled = document.getElementById('log-enabled')?.value === 'true';
    const level = document.getElementById('log-level')?.value || 'info';
    const retentionHours = Number(document.getElementById('log-retention')?.value || 72);
    const dir = document.getElementById('log-dir')?.value.trim() || '';
    try {
      const res = await callTool('app_save_logging', { enabled, level, retentionHours, dir });
      uiState.data.config = res.config;
      if (res.loggingMeta) uiState.data.loggingMeta = res.loggingMeta;
      showToast(tr('toastLoggingSaved'));
      render();
      if (uiState.logsOpen) loadRecentLogs();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-toggle-logs')?.addEventListener('click', () => {
    uiState.logsOpen = !uiState.logsOpen;
    if (uiState.logsOpen) {
      loadRecentLogs();
    } else {
      render();
    }
  });

  document.getElementById('btn-refresh-logs')?.addEventListener('click', () => {
    loadRecentLogs();
  });

  document.getElementById('log-filter-cat')?.addEventListener('change', (ev) => {
    uiState.logFilterCategory = ev.target.value;
    loadRecentLogs();
  });

  document.getElementById('log-filter-level')?.addEventListener('change', (ev) => {
    uiState.logFilterLevel = ev.target.value;
    loadRecentLogs();
  });

  document.getElementById('btn-clear-logs')?.addEventListener('click', async () => {
    try {
      const res = await callTool('app_clear_logs', {});
      if (res.loggingMeta) uiState.data.loggingMeta = res.loggingMeta;
      uiState.logEntries = [];
      showToast(tr('toastLogsCleared'));
      render();
      if (uiState.logsOpen) loadRecentLogs();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-save-updater')?.addEventListener('click', async () => {
    const repo = document.getElementById('updater-repo')?.value.trim() || '';
    try {
      const res = await callTool('app_save_updater', { repo });
      uiState.data.config = res.config;
      uiState.data.updaterStatus = res.updaterStatus;
      showToast(tr('toastUpdaterSaved'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-check-update')?.addEventListener('click', async (ev) => {
    ev.currentTarget.disabled = true;
    try {
      const res = await callTool('app_check_update', {});
      uiState.data.updaterStatus = res.updaterStatus;
      showToast(res.updaterStatus?.lastCheck?.message || tr('toastCheckDone'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-apply-update')?.addEventListener('click', async (ev) => {
    ev.currentTarget.disabled = true;
    try {
      const res = await callTool('app_apply_update', {});
      uiState.data.updaterStatus = res.updaterStatus;
      showToast(tr('toastUpdateStarted'));
      render();
    } catch (e) {
      showToast(e.message);
    }
  });

  document.getElementById('btn-reload-ui')?.addEventListener('click', () => {
    window.location.reload();
  });

  document.getElementById('btn-open-github')?.addEventListener('click', async () => {
    const repo = uiState.data?.updaterStatus?.effectiveRepo || 'EncoTime/Model_Scheduler';
    const url = `https://github.com/${repo}`;
    try {
      await app.openLink({ url });
    } catch {
      try {
        await navigator.clipboard.writeText(url);
        showToast(tr('toastRepoCopied', { url }));
      } catch {
        showToast(url);
      }
    }
  });
}

// ---- Top-level tab & host lifecycle ----
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => setTab(btn.dataset.tab));
});

topUpdateBtn?.addEventListener('click', async () => {
  topUpdateBtn.disabled = true;
  try {
    const res = await callTool('app_check_update', {});
    if (uiState.data) uiState.data.updaterStatus = res.updaterStatus;
    const msg = res.updaterStatus?.lastCheck?.message || tr('toastCheckDone');
    showToast(msg);
    if (res.updaterStatus?.lastCheck?.hasUpdate) {
      setTab('runs');
    } else {
      render();
    }
  } catch (e) {
    showToast(e.message);
  } finally {
    topUpdateBtn.disabled = false;
  }
});

function triggerBackgroundQuotaSync() {
  if (uiState.data?.clis?.agy?.installed) {
    fetchAgyQuota({ forceRefresh: false, silent: true });
  }
  const hasOpencodeWithKey = Object.values(uiState.data?.config?.providers || {}).some(
    (p) => p && p.cli === 'opencode' && p.enabled && (uiState.data?.keys?.[p.id]?.length || 0) > 0,
  );
  if (hasOpencodeWithKey) {
    fetchOpencodeQuota({ forceRefresh: false, silent: true });
  }
  const hasPaygWithKey = Object.values(uiState.data?.config?.providers || {}).some(
    (p) => p.kind === 'payg' && p.enabled && (uiState.data?.keys?.[p.id]?.length || 0) > 0,
  );
  if (hasPaygWithKey) {
    fetchProviderQuotas({ forceRefresh: false, silent: true });
  }
  fetchLivePricing({ forceRefresh: false });
}

topRefreshBtn?.addEventListener('click', async () => {
  try {
    const hasStatic = Boolean(uiState.data?.providerTemplates?.length && uiState.data?.wireApiOptions?.length);
    const fresh = await callTool('app_get_state', { refreshClis: false, includeStatic: !hasStatic });
    uiState.data = hasStatic
      ? {
          ...fresh,
          providerTemplates: uiState.data.providerTemplates,
          wireApiOptions: uiState.data.wireApiOptions,
          packyMeta: uiState.data.packyMeta,
        }
      : fresh;
    syncLangFromConfig(uiState.data?.config);
    showToast(tr('toastStateRefreshed'));
    render();
    triggerBackgroundQuotaSync();
  } catch (e) {
    showToast(e.message);
  }
});

app.ontoolresult = (result) => {
  if (result?.structuredContent?.config) {
    uiState.data = result.structuredContent;
    syncLangFromConfig(uiState.data?.config);
    render();
    triggerBackgroundQuotaSync();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  syncStaticChrome();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  if (!uiState.data) {
    try {
      uiState.data = await callTool('app_get_state', { refreshClis: false });
      syncLangFromConfig(uiState.data?.config);
      render();
      triggerBackgroundQuotaSync();
    } catch (err) {
      panelRoot.innerHTML = `<div class="loading-box">${esc(tr('initFailed', { error: err?.message || String(err) }))}</div>`;
    }
  }
}

document.addEventListener('pointerdown', (ev) => {
  if (ev.target.closest?.('[data-model-combo]')) return;
  document.querySelectorAll('.model-combo-menu:not([hidden])').forEach((m) => {
    m.hidden = true;
  });
});

boot();
