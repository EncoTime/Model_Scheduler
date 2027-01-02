/**
 * Hermes Agent platform profile and UI extensions for the shared 9-tab console.
 *
 * Strictly complies with Hermes Plugin Catalog Rule 3: no in-app update checking
 * or self-updating code. Displays the official `hermes plugins update` command.
 */

import { createDirectRoutingUiMixin } from '#direct-gateway/ui-direct-routing.js';

export const FALLBACK_VERSION = '3.7.1';

export const HERMES_PLATFORM_PROFILE = Object.freeze({
  id: 'hermes',
  builtinProviderId: '',
  cliDisplayOrder: ['agy', 'colab', 'codex', 'claude', 'opencode', 'dsh', 'pi'],
  dismissedUpdateStorageKey: 'ms_hermes_dismissed_update_ver',
  fallbackVersion: FALLBACK_VERSION,
  renderShell: true,
  rootClasses: ['ms-root', 'ms-hermes-root'],
  langTarget: 'document',
});

function findAgySubscriptionProvider(providers) {
  return (
    Object.values(providers || {}).find(
      (p) => p && typeof p === 'object' && p.kind === 'subscription' && p.cli === 'agy',
    ) || null
  );
}

export function createHermesExtensions(api) {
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
    topUpdateBtn,
    FALLBACK_VERSION: fallbackVer,
  } = api;

  if (topUpdateBtn) topUpdateBtn.hidden = true;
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
      <div class="direct-gw-panel direct-gw-bar" ${idAttrs('hermes-direct-gw-bar')}>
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
        const ok = await copyTextToClipboard(res?.yamlSnippet || '');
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
    platformId: 'hermes',
    builtinCli: '',
    allowBuiltinInDirect: false,
    renderDirectBanner,
    bindDirectBannerEvents,
  });

  return {
    syncExtraStateFromPayload(res, state) {
      if (state?.data && res && typeof res === 'object' && 'directGateway' in res) {
        state.data.directGateway = res.directGateway;
      }
    },
    getCustomSlotStatusBadge: directUi.getCustomSlotStatusBadge,
    triggers: directUi.triggers,
    stats: directUi.stats,
    routing: {
      ...directUi.routing,
      isAgyQuotaVisible(data) {
        const agyProv = findAgySubscriptionProvider(data?.config?.providers);
        if (agyProv) return agyProv.enabled !== false;
        return Boolean(data?.clis?.agy?.installed);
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
        const uSt = uiState.data.updaterStatus || {};
        const updateCmd = uSt.updateCommand || 'hermes plugins update model-scheduler';
        const ver = uiState.data.pluginVersion || fallbackVer;
        return `
          <section class="card">
            <details data-details-id="updater-panel" data-default-open="0">
              <summary>${esc(tr('updaterSummary'))} <span class="badge badge-muted">v${esc(ver)}</span></summary>
              <div class="notice mt-3 ms-hermes-update-cmd">
                <span>${esc(tr('updaterManualHint'))}</span>
                <code class="mono cmd-code">${esc(updateCmd)}</code>
              </div>
            </details>
          </section>`;
      },

      bindUpdaterEvents() {
        // Updates are managed exclusively by `hermes plugins update model-scheduler`.
      },
    },

    syncTopUpdateButton(btn) {
      if (btn) btn.hidden = true;
    },

    async onTopUpdateClick({ openUpdaterEntry }) {
      if (typeof openUpdaterEntry === 'function') {
        openUpdaterEntry();
      }
      if (topUpdateBtn) topUpdateBtn.hidden = true;
    },
  };
}
