/**
 * OpenAI Codex platform profile and UI extensions for the shared 9-tab console.
 */

import { createDirectRoutingUiMixin } from '#direct-gateway/ui-direct-routing.js';

export const FALLBACK_VERSION = '3.7.1';

export const CODEX_PLATFORM_PROFILE = Object.freeze({
  id: 'codex',
  builtinProviderId: 'codex',
  cliDisplayOrder: ['codex', 'agy', 'colab', 'claude', 'opencode', 'dsh', 'pi'],
  dismissedUpdateStorageKey: 'ms_codex_dismissed_update_ver',
  fallbackVersion: FALLBACK_VERSION,
  renderShell: true,
  rootClasses: ['ms-root', 'ms-cx-root'],
  langTarget: 'document',
});

export function createCodexExtensions(api) {
  const {
    byId,
    idAttrs,
    uiState,
    tr,
    esc,
    callTool,
    runMutation,
    isConfigLockedByActiveRun,
    showToast,
    render,
    renderAfterMutation,
    deferOrRenderForTabs,
    canSafeBackgroundRender,
    patchRefreshButtons,
    startRefreshCooldown,
    getRefreshCooldownMs,
    renderRefreshButtonMarkup,
    formatQueryTime,
    formatQuotaWindowI18n,
    formatResetCountdownI18n,
    isEditingFormInput,
    syncHeaderHealth,
    translateServerMessage,
    topUpdateBtn,
    FALLBACK_VERSION: fallbackVer,
  } = api;

  uiState.codexQuotaLoading = false;
  uiState.codexQuotaReqSeq = 0;
  uiState.directGwBusy = false;

  async function copyTextToClipboard(text) {
    const val = String(text || '');
    if (!val) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(val);
        return true;
      }
    } catch {
      // fall through to textarea fallback
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = val;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function renderDirectBanner() {
    const gw = uiState.data?.directGateway || {};
    const running = Boolean(gw.running);
    const synced = Boolean(gw.synced);
    const hasBackup = Boolean(gw.hasBackup);
    const busyAttr = uiState.directGwBusy ? ' disabled' : '';
    const lockedAttr = uiState.directGwBusy || isConfigLockedByActiveRun?.() ? ' disabled' : '';
    const v1BaseUrl = gw.v1BaseUrl || gw.currentBaseUrl || '';
    return `
      <div class="direct-gw-panel direct-gw-bar" ${idAttrs('codex-direct-gw-bar')}>
        <div class="direct-gw-head">
          <div class="card-title-row">
            <strong>${esc(tr('directGwTitle'))}</strong>
            <span class="badge ${running ? 'badge-ok' : 'badge-muted'}">${esc(tr(running ? 'directGwRunning' : 'directGwStopped'))}</span>
            <span class="badge ${synced ? 'badge-info' : 'badge-muted'}">${esc(tr(synced ? 'directGwSynced' : 'directGwNotSynced'))}</span>
          </div>
          ${v1BaseUrl ? `<code class="mono cmd-code" data-copy-toast-key="toastCopied" title="${esc(tr('directGwCopyUrlBtn'))}">${esc(v1BaseUrl)}</code>` : ''}
        </div>
        <div class="muted direct-gw-hint">${esc(tr('directGwHint'))}</div>
        <div class="direct-gw-actions">
          <button type="button" class="btn btn-primary btn-sm" ${idAttrs('btn-direct-gw-sync')}${lockedAttr}>${esc(tr('directGwSyncBtn'))}</button>
          ${synced || hasBackup ? `<button type="button" class="btn btn-sm" ${idAttrs('btn-direct-gw-restore')}${lockedAttr}>${esc(tr('directGwRestoreBtn'))}</button>` : ''}
          ${v1BaseUrl ? `<button type="button" class="btn btn-sm" ${idAttrs('btn-direct-gw-copy-url')}${busyAttr}>${esc(tr('directGwCopyUrlBtn'))}</button>` : ''}
          <button type="button" class="btn btn-sm" ${idAttrs('btn-direct-gw-copy-snippet')}${busyAttr}>${esc(tr('directGwCopySnippetBtn'))}</button>
        </div>
      </div>`;
  }

  function syncDirectBannerButtons() {
    const busy = Boolean(uiState.directGwBusy);
    const locked = busy || Boolean(isConfigLockedByActiveRun?.());
    const syncBtn = byId('btn-direct-gw-sync');
    const restoreBtn = byId('btn-direct-gw-restore');
    const copyUrlBtn = byId('btn-direct-gw-copy-url');
    const copySnippetBtn = byId('btn-direct-gw-copy-snippet');
    if (syncBtn) syncBtn.disabled = locked;
    if (restoreBtn) restoreBtn.disabled = locked;
    if (copyUrlBtn) copyUrlBtn.disabled = busy;
    if (copySnippetBtn) copySnippetBtn.disabled = busy;
  }

  function bindDirectBannerEvents() {
    byId('btn-direct-gw-sync')?.addEventListener('click', async (ev) => {
      if (uiState.directGwBusy || isConfigLockedByActiveRun?.()) return;
      await runMutation(
        ev.currentTarget,
        async (epoch) => {
          const mySeq = (uiState.directGwReqSeq = (uiState.directGwReqSeq || 0) + 1);
          uiState.directGwBusy = true;
          syncDirectBannerButtons();
          try {
            const res = await callTool('app_direct_gateway_sync', {});
            if (epoch !== uiState.stateEpoch) return;
            if (uiState.data && res?.directGateway) uiState.data.directGateway = res.directGateway;
            if (mySeq === uiState.directGwReqSeq) uiState.directGwBusy = false;
            showToast(tr('toastDirectGwSynced'));
            render({ preserveView: true });
          } finally {
            if (mySeq === uiState.directGwReqSeq) {
              uiState.directGwBusy = false;
              syncDirectBannerButtons();
            }
          }
        },
        { configLockedAction: true },
      );
    });

    byId('btn-direct-gw-restore')?.addEventListener('click', async (ev) => {
      if (uiState.directGwBusy || isConfigLockedByActiveRun?.()) return;
      await runMutation(
        ev.currentTarget,
        async (epoch) => {
          const mySeq = (uiState.directGwReqSeq = (uiState.directGwReqSeq || 0) + 1);
          uiState.directGwBusy = true;
          syncDirectBannerButtons();
          try {
            const res = await callTool('app_direct_gateway_restore', {});
            if (epoch !== uiState.stateEpoch) return;
            if (uiState.data && res?.directGateway) uiState.data.directGateway = res.directGateway;
            if (mySeq === uiState.directGwReqSeq) uiState.directGwBusy = false;
            showToast(tr('toastDirectGwRestored'));
            render({ preserveView: true });
          } finally {
            if (mySeq === uiState.directGwReqSeq) {
              uiState.directGwBusy = false;
              syncDirectBannerButtons();
            }
          }
        },
        { configLockedAction: true },
      );
    });

    byId('btn-direct-gw-copy-url')?.addEventListener('click', async () => {
      const url = uiState.data?.directGateway?.v1BaseUrl || uiState.data?.directGateway?.currentBaseUrl || '';
      const ok = await copyTextToClipboard(url);
      showToast(tr(ok ? 'toastDirectGwUrlCopied' : 'actionFailed'));
    });

    byId('btn-direct-gw-copy-snippet')?.addEventListener('click', async () => {
      if (uiState.directGwBusy) return;
      const mySeq = (uiState.directGwReqSeq = (uiState.directGwReqSeq || 0) + 1);
      uiState.directGwBusy = true;
      syncDirectBannerButtons();
      const epoch = uiState.stateEpoch;
      try {
        const res = await callTool('app_direct_gateway_snippet', {});
        if (epoch !== uiState.stateEpoch) return;
        if (uiState.data && res?.directGateway) uiState.data.directGateway = res.directGateway;
        const ok = await copyTextToClipboard(res?.tomlSnippet || '');
        showToast(tr(ok ? 'toastDirectGwSnippetCopied' : 'actionFailed'));
      } catch (e) {
        if (epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
      } finally {
        if (mySeq === uiState.directGwReqSeq) {
          uiState.directGwBusy = false;
          syncDirectBannerButtons();
        }
        if (epoch === uiState.stateEpoch) render({ preserveView: true });
      }
    });
  }

  const directUi = createDirectRoutingUiMixin(api, {
    platformId: 'codex',
    builtinCli: 'codex',
    allowBuiltinInDirect: false,
    renderDirectBanner,
    bindDirectBannerEvents,
  });

  const clampPct = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(100, Math.round(n)));
  };

  const formatPlanBadge = (planType) => {
    const raw = String(planType || '').trim();
    if (!raw || raw.toLowerCase() === 'unknown') return '';
    return raw
      .split(/[_-]+/u)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
      .join(' ');
  };

  async function fetchCodexQuota({
    forceRefresh = false,
    silent = true,
    suppressRender = false,
    startCooldownOnFinish = !silent,
    onDone = null,
  } = {}) {
    if (uiState.codexQuotaLoading && !forceRefresh) return false;
    const relevantTabs = ['quotas'];
    const mySeq = (uiState.codexQuotaReqSeq = (uiState.codexQuotaReqSeq || 0) + 1);
    uiState.codexQuotaLoading = true;
    if (suppressRender) patchRefreshButtons();
    else if (canSafeBackgroundRender(relevantTabs)) render({ preserveView: true });
    else patchRefreshButtons();
    const epoch = uiState.stateEpoch;
    let updated = false;
    let stale = false;
    let clearedLoading = false;
    try {
      const res = await callTool('app_refresh_codex_quota', { forceRefresh });
      if (epoch !== uiState.stateEpoch || mySeq !== uiState.codexQuotaReqSeq) {
        stale = true;
        return false;
      }
      if (uiState.data) {
        uiState.data.codexQuota = res.codexQuota;
        const failedCachedRefresh = forceRefresh && res.fetchedFresh === false && Boolean(res.refreshError);
        updated = Boolean(res.codexQuota?.ok) && !failedCachedRefresh;
      }
      if (!silent) {
        if (forceRefresh && !updated && res.refreshError) {
          showToast(translateServerMessage(uiState.lang, res.refreshError));
        } else {
          showToast(updated ? tr('toastCodexQuotaRefreshed') : tr('toastQuotaChecked'));
        }
      }
    } catch (e) {
      if (epoch !== uiState.stateEpoch || mySeq !== uiState.codexQuotaReqSeq) {
        stale = true;
        return false;
      }
      if (!silent) showToast(e?.message || tr('actionFailed'));
    } finally {
      if (mySeq === uiState.codexQuotaReqSeq) {
        uiState.codexQuotaLoading = false;
        clearedLoading = true;
      }
      if (!stale && updated && forceRefresh && startCooldownOnFinish) startRefreshCooldown('codex');
      if (!suppressRender && (!stale || (clearedLoading && relevantTabs.includes(uiState.tab)))) {
        deferOrRenderForTabs(relevantTabs);
      } else {
        patchRefreshButtons();
      }
      if (!stale && typeof onDone === 'function') onDone('codex', updated);
    }
    return updated;
  }

  return {
    extraRefreshCooldownKeys: ['codex'],
    extraRefreshButtons: {
      'btn-refresh-codex-quota': {
        key: 'codex',
        idleKey: 'refreshQuota',
        loadingKey: 'refreshing',
      },
    },
    isExtraRefreshLoading(key, state) {
      return key === 'codex' && state.codexQuotaLoading === true;
    },
    collectExtraQuotaTasks({ forceRefresh, taskOpts, getRefreshCooldownMs: getCd }) {
      const codexInstalled = uiState.data?.clis?.codex?.installed !== false;
      if (codexInstalled && (!forceRefresh || getCd('codex') <= 0)) {
        return { tasks: [fetchCodexQuota(taskOpts)], keys: ['codex'] };
      }
      return { tasks: [], keys: [] };
    },
    snapshotExtraQuota(state) {
      return state.data?.codexQuota;
    },
    hasExtraQuotaChanged(prev, state) {
      return state.data?.codexQuota !== prev;
    },
    shouldSyncExtraQuotaAfterCliDetect(prevClis, nextClis) {
      return !prevClis?.codex?.installed && Boolean(nextClis?.codex?.installed);
    },
    syncExtraStateFromPayload(res, state) {
      if (state?.data && res && typeof res === 'object') {
        if ('codexQuota' in res) state.data.codexQuota = res.codexQuota;
        if ('directGateway' in res) state.data.directGateway = res.directGateway;
      }
    },
    getCustomSlotStatusBadge: directUi.getCustomSlotStatusBadge,
    triggers: directUi.triggers,
    stats: directUi.stats,

    routing: {
      ...directUi.routing,
      isAgyQuotaVisible(data) {
        const agyProv = Object.values(data?.config?.providers || {}).find(
          (p) => p && typeof p === 'object' && p.kind === 'subscription' && p.cli === 'agy',
        );
        if (agyProv) return agyProv.enabled !== false;
        return Boolean(data?.clis?.agy?.installed);
      },

      renderTopCards() {
        const codexQuota = uiState.data?.codexQuota || null;
        if (
          !codexQuota ||
          codexQuota.errorCode === 'not_signed_in' ||
          codexQuota.errorCode === 'cli_missing' ||
          codexQuota.errorCode === 'unsupported'
        ) {
          return '';
        }
        const reservePct = uiState.data?.config?.failover?.agyReservePercent ?? 5;
        const cxTime = formatQueryTime(codexQuota?.fetchedAt);
        const planLabel = formatPlanBadge(codexQuota?.planType);
        const statusBadge =
          codexQuota.ok && codexQuota.authMode === 'api_key'
            ? `<span class="badge badge-info">${esc(tr('codexApiKeyModeBadge'))}</span>`
            : planLabel
              ? `<span class="badge badge-ok">${esc(planLabel)}</span>`
              : '';

        let cxBody = '';
        if (!codexQuota.ok) {
          if (!codexQuota.signedIn) return '';
          cxBody = `<div class="notice warn"><span>${esc(translateServerMessage(uiState.lang, codexQuota.error) || tr('balanceQueryFailed'))}</span></div>`;
        } else if (codexQuota.authMode !== 'chatgpt') {
          cxBody = `<div class="notice"><span class="badge badge-info">${esc(tr('codexApiKeyModeBadge'))}</span><span>${esc(tr('codexApiKeyModeNote'))}</span></div>`;
        } else {
          const buckets = Array.isArray(codexQuota.buckets) ? codexQuota.buckets.filter((b) => b && typeof b === 'object') : [];
          const bucketBoxes = buckets.map((b) => {
            const windows = Array.isArray(b.windows) ? b.windows.filter((w) => w && typeof w === 'object') : [];
            const minPct = windows.length > 0 ? Math.min(...windows.map((w) => clampPct(w.remainingPercent))) : null;
            const badgeCls =
              minPct === null ? 'badge-muted' : minPct <= reservePct ? 'badge-err' : minPct <= 25 ? 'badge-warn' : 'badge-ok';
            const winRows = windows
              .map((w) => {
                const wPct = clampPct(w.remainingPercent);
                const wBarCls = wPct <= reservePct ? 'low' : wPct <= 25 ? 'warn' : '';
                const resetStr = formatResetCountdownI18n ? formatResetCountdownI18n(uiState.lang, w.resetsAt) : '';
                const resetPart = resetStr
                  ? `<span class="quota-win-reset"> · ${esc(resetStr)}</span>`
                  : wPct >= 100
                    ? `<span class="quota-win-reset"> · ${esc(tr('quotaFull'))}</span>`
                    : '';
                const winLabel = formatQuotaWindowI18n ? formatQuotaWindowI18n(uiState.lang, w.window) : w.window;
                return `
                  <div class="quota-win-row">
                    <div class="quota-win-head">
                      <span class="quota-win-label">${esc(winLabel)}</span>
                      <span class="quota-win-val">${wPct}%${resetPart}</span>
                    </div>
                    <div class="progress-track"><div class="progress-fill ${wBarCls}" style="width:${wPct}%"></div></div>
                  </div>`;
              })
              .join('');
            return `
              <div class="quota-box">
                <div class="card-header">
                  <strong>${esc(b.limitName || 'Codex')}</strong>
                  ${minPct !== null ? `<span class="badge ${badgeCls}">${minPct}%</span>` : ''}
                </div>
                ${winRows ? `<div class="quota-windows">${winRows}</div>` : ''}
              </div>`;
          });

          const credits = codexQuota.credits;
          if (credits && (credits.unlimited || credits.balance !== null || credits.hasCredits)) {
            const creditBadge = credits.unlimited
              ? tr('codexCreditsUnlimited')
              : credits.balance !== null
                ? String(credits.balance)
                : tr('ready');
            bucketBoxes.push(`
              <div class="quota-box">
                <div class="card-header">
                  <strong>${esc(tr('codexCreditsLabel'))}</strong>
                  <span class="badge badge-info">${esc(creditBadge)}</span>
                </div>
              </div>`);
          }

          cxBody =
            bucketBoxes.length > 0
              ? `<div class="quota-grid">${bucketBoxes.join('')}</div>`
              : `<div class="muted">${esc(tr('noQuotaData'))}</div>`;
        }

        return `
          <section class="card" ${idAttrs('codex-quota-card')}>
            <div class="card-header">
              <div class="card-title-row">
                <h2 class="card-title">${esc(tr('codexQuotaTitle'))}</h2>
                ${statusBadge}
                ${cxTime ? `<span class="muted">${esc(cxTime)}</span>` : ''}
              </div>
              ${renderRefreshButtonMarkup({ id: 'btn-refresh-codex-quota', key: 'codex' })}
            </div>
            ${cxBody}
          </section>`;
      },

      bindEvents(extCtx, helpers) {
        directUi.routing.bindEvents(extCtx, helpers);
        byId('btn-refresh-codex-quota')?.addEventListener('click', () => {
          if (uiState.codexQuotaLoading) return;
          if (getRefreshCooldownMs('codex') > 0) {
            showToast(tr('toastRefreshCooldown'));
            return;
          }
          fetchCodexQuota({ forceRefresh: true, silent: false });
        });
      },
    },

    keys: {
      getSubscriptionProviders(config) {
        return Object.values(config?.providers || {}).filter(
          (p) => p && typeof p === 'object' && p.kind === 'subscription' && p.cli !== 'opencode',
        );
      },
      getSubscriptionsTabLabel(subProviders) {
        return subProviders.length > 1 ? tr('subChannelsMultiTab') : tr('subChannelsTab');
      },
    },

    runs: {
      getRepoSlug(data) {
        return data?.updaterStatus?.effectiveRepo || 'EncoTime/Model_Scheduler';
      },

      renderUpdaterSection() {
        const uCfg = uiState.data.config?.updater || {};
        const uSt = uiState.data.updaterStatus || {};
        const chk = uSt.lastCheck;
        const isWinBrowser = /win/iu.test(
          navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '',
        );
        const fallbackUpdateCmd = isWinBrowser
          ? 'codex plugin marketplace upgrade model-scheduler-marketplace; codex plugin add model-scheduler@model-scheduler-marketplace'
          : 'codex plugin marketplace upgrade model-scheduler-marketplace && codex plugin add model-scheduler@model-scheduler-marketplace';
        const updateCmd = uSt.updateCommand || fallbackUpdateCmd;
        const statusBadge = chk?.hasUpdate
          ? `<span class="badge badge-info">${esc(tr('updaterAvailable', { ver: chk.latestVersion }))}</span>`
          : chk?.status === 'up_to_date'
            ? `<span class="badge badge-ok">${esc(tr('updaterUpToDate'))}</span>`
            : chk?.status === 'not_published'
              ? `<span class="badge badge-muted">${esc(tr('updaterReserved'))}</span>`
              : `<span class="badge badge-muted">v${esc(uiState.data.pluginVersion || fallbackVer)}</span>`;

        const autoOpen = Boolean(chk?.hasUpdate);
        return `
          <section class="card">
            <details data-details-id="updater-panel" data-default-open="${autoOpen ? '1' : '0'}" ${autoOpen ? 'open' : ''}>
              <summary>${esc(tr('updaterSummary'))} ${statusBadge}</summary>
              <div class="inline-form mt-3">
                <div class="field field-grow-2">
                  <label>${esc(tr('updaterRepoLabel'))}</label>
                  <input type="text" ${idAttrs('updater-repo')} value="${esc(uCfg.repo || '')}" placeholder="${esc(uCfg.defaultRepo || 'EncoTime/Model_Scheduler')}" />
                </div>
                <button type="button" class="btn btn-sm" ${idAttrs('btn-save-updater')}>${esc(tr('save'))}</button>
                <button type="button" class="btn btn-sm" ${idAttrs('btn-check-update')} ${uiState.updateChecking ? 'disabled' : ''}>${esc(tr('topCheckUpdate'))}</button>
              </div>
              ${chk?.message ? `<div class="muted mt-2">${esc(translateServerMessage(uiState.lang, chk.message))}</div>` : ''}
              ${
                chk?.hasUpdate
                  ? `<div class="notice mt-2 ms-cx-update-cmd">
                       <span>${esc(tr('updaterManualHint'))}</span>
                       <code class="mono cmd-code">${esc(updateCmd)}</code>
                     </div>`
                  : ''
              }
            </details>
          </section>`;
      },

      bindUpdaterEvents() {
        byId('btn-save-updater')?.addEventListener('click', async (ev) => {
          const startTab = uiState.tab;
          const repo = byId('updater-repo')?.value.trim() || '';
          await runMutation(ev.currentTarget, async (epoch) => {
            const res = await callTool('app_save_updater', { repo });
            if (epoch !== uiState.stateEpoch) return;
            uiState.data.config = res.config;
            uiState.data.updaterStatus = res.updaterStatus;
            showToast(tr('toastUpdaterSaved'));
            renderAfterMutation(startTab);
          });
        });

        byId('btn-check-update')?.addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          if (btn.disabled || uiState.updateChecking) return;
          uiState.updateChecking = true;
          btn.disabled = true;
          if (topUpdateBtn) topUpdateBtn.disabled = true;
          const epoch = uiState.stateEpoch;
          try {
            const res = await callTool('app_check_update', {});
            if (epoch === uiState.stateEpoch) {
              uiState.data.updaterStatus = res.updaterStatus;
              showToast(translateServerMessage(uiState.lang, res.updaterStatus?.lastCheck?.message || tr('toastCheckDone')));
              if (uiState.dragging || uiState.editingSlot || uiState.inFlightMutations > 0 || isEditingFormInput()) {
                if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
                else uiState.pendingRenderAfterEdit = true;
                syncHeaderHealth();
              } else {
                render({ preserveView: true });
              }
            }
          } catch (e) {
            if (epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
          } finally {
            uiState.updateChecking = false;
            if (btn.isConnected) btn.disabled = false;
            const liveCheckBtn = byId('btn-check-update');
            if (liveCheckBtn && liveCheckBtn !== btn) liveCheckBtn.disabled = false;
            if (topUpdateBtn) topUpdateBtn.disabled = false;
          }
        });
      },
    },

    syncTopUpdateButton(btn, state, tFn) {
      btn.hidden = false;
      const chk = state.data.updaterStatus?.lastCheck;
      if (chk?.hasUpdate && chk.latestVersion) {
        btn.textContent = tFn('topUpdateTo');
        btn.title = `v${chk.latestVersion}`;
        btn.className = 'btn btn-primary btn-sm';
      } else {
        btn.textContent = tFn('topCheckUpdate');
        btn.title = '';
        btn.className = 'btn btn-ghost btn-sm';
      }
    },

    async onTopUpdateClick({ topUpdateBtn: btn, openUpdaterEntry }) {
      const uSt = uiState.data?.updaterStatus;
      if (uSt?.lastCheck?.hasUpdate) {
        openUpdaterEntry();
        return;
      }
      if (uiState.updateChecking) return;
      uiState.updateChecking = true;
      btn.disabled = true;
      const checkBtn = byId('btn-check-update');
      if (checkBtn) checkBtn.disabled = true;
      const epoch = uiState.stateEpoch;
      try {
        const res = await callTool('app_check_update', {});
        if (epoch !== uiState.stateEpoch) return;
        if (uiState.data) uiState.data.updaterStatus = res.updaterStatus;
        showToast(translateServerMessage(uiState.lang, res.updaterStatus?.lastCheck?.message || tr('toastCheckDone')));
        if (uiState.dragging || uiState.editingSlot || uiState.inFlightMutations > 0 || isEditingFormInput()) {
          if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
          else uiState.pendingRenderAfterEdit = true;
          syncHeaderHealth();
        } else if (res.updaterStatus?.lastCheck?.hasUpdate) {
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
        btn.disabled = false;
        const liveCheckBtn = byId('btn-check-update');
        if (liveCheckBtn) liveCheckBtn.disabled = false;
      }
    },
  };
}
