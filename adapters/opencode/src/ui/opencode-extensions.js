/**
 * OpenCode v2 platform profile and UI extensions for the shared 9-tab console.
 */

import { createDirectRoutingUiMixin } from '#direct-gateway/ui-direct-routing.js';

export const FALLBACK_VERSION = '3.7.1';

export const OPENCODE_PLATFORM_PROFILE = Object.freeze({
  id: 'opencode',
  builtinProviderId: 'opencode',
  cliDisplayOrder: ['opencode', 'agy', 'colab', 'codex', 'claude', 'dsh', 'pi'],
  dismissedUpdateStorageKey: 'ms_opencode_dismissed_update_ver',
  fallbackVersion: FALLBACK_VERSION,
  renderShell: true,
  rootClasses: ['ms-root', 'ms-oc-root'],
  langTarget: 'document',
});

export function createOpencodeExtensions(api) {
  const {
    byId,
    idAttrs,
    uiState,
    tr,
    esc,
    callTool,
    runMutation,
    showToast,
    render,
    renderAfterMutation,
    isEditingFormInput,
    syncHeaderHealth,
    translateServerMessage,
    topUpdateBtn,
    FALLBACK_VERSION: fallbackVer,
  } = api;

  const directUi = createDirectRoutingUiMixin(api, {
    platformId: 'opencode',
    builtinCli: 'opencode',
    allowBuiltinInDirect: true,
  });

  return {
    getCustomSlotStatusBadge: directUi.getCustomSlotStatusBadge,
    routing: {
      ...directUi.routing,
      isAgyQuotaVisible(data) {
        const agyProv = Object.values(data?.config?.providers || {}).find(
          (p) => p && typeof p === 'object' && p.kind === 'subscription' && p.cli === 'agy',
        );
        if (agyProv) return agyProv.enabled !== false;
        return Boolean(data?.clis?.agy?.installed);
      },
    },
    triggers: directUi.triggers,
    stats: directUi.stats,

    keys: {
      getSubscriptionProviders(config) {
        return Object.values(config?.providers || {}).filter(
          (p) => p && typeof p === 'object' && p.kind === 'subscription' && p.cli !== 'opencode',
        );
      },
      getSubscriptionsTabLabel(subProviders) {
        return subProviders.length === 1
          ? subProviders[0].name
          : subProviders.length > 1
            ? tr('subChannelsMultiTab')
            : tr('subChannelsTab');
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
        const updateCmd = uSt.updateCommand || 'opencode plugin update opencode-model-scheduler';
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
                  ? `<div class="notice mt-2 ms-oc-update-cmd">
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
