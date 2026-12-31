/**
 * Antigravity (AGY) platform-specific UI extensions for the shared Model Scheduler console:
 *   - Triggers tab: Orchestrator auto-yield switch row per trigger mode
 *   - Runs tab: GitHub hot-update panel (hidden when managed by official Marketplace)
 *   - Topbar: Marketplace-aware update button behavior
 */

export function createAgyExtensions(api) {
  const {
    byId,
    domId,
    idAttrs,
    uiState,
    tr,
    esc,
    callTool,
    runMutation,
    showToast,
    render,
    renderAfterMutation,
    renderInfoTip,
    isConfigLockedByActiveRun,
    isEditingFormInput,
    translateServerMessage,
    translateUpdaterLog,
    syncHeaderHealth,
    ensureUpdatePolling,
    refreshStateAfterUpdate,
    showApplyUpdateToast,
    writeDismissedUpdateVersion,
    topUpdateBtn,
    FALLBACK_VERSION,
  } = api;

  return {
    triggers: {
      renderModeCardExtra(_extCtx, triggerMode) {
        const orchYieldCfg = uiState.data.config?.orchestratorYield;
        const yieldForActiveMode =
          typeof orchYieldCfg?.[triggerMode] === 'boolean'
            ? orchYieldCfg[triggerMode]
            : uiState.data.config?.yieldToOrchestrator !== false;
        const yieldLabelKey =
          triggerMode === 'global'
            ? 'triggerYieldOrchestratorGlobalLabel'
            : 'triggerYieldOrchestratorKeywordsLabel';
        const yieldHintKey =
          triggerMode === 'global'
            ? yieldForActiveMode
              ? 'triggerYieldOrchGlobalOn'
              : 'triggerYieldOrchGlobalOff'
            : yieldForActiveMode
              ? 'triggerYieldOrchKeywordsOn'
              : 'triggerYieldOrchKeywordsOff';

        return `<div class="trigger-orchestrator-row">
          <div class="label-with-tip">
            <label class="trigger-orchestrator-title" for="${domId('toggle-yield-orchestrator')}">${esc(tr(yieldLabelKey))}</label>
            ${renderInfoTip({ id: 'yield-orchestrator', title: tr(yieldLabelKey), text: tr(yieldHintKey), bodyId: 'hint-yield-orchestrator' })}
          </div>
          <input
            ${idAttrs('toggle-yield-orchestrator')}
            type="checkbox"
            switch
            role="switch"
            aria-describedby="${domId('hint-yield-orchestrator')}"
            data-orchestrator-mode="${esc(triggerMode)}"
            ${yieldForActiveMode ? 'checked' : ''}
            ${uiState.triggerMutating ? 'disabled' : ''}
          />
        </div>`;
      },

      setControlsDisabled(_extCtx, disabled) {
        const yieldChk = byId('toggle-yield-orchestrator');
        if (yieldChk && yieldChk.isConnected) yieldChk.disabled = disabled;
      },

      bindEvents(_extCtx, { setTriggerModeControlsDisabled }) {
        byId('toggle-yield-orchestrator')?.addEventListener('change', async (ev) => {
          const chk = ev.currentTarget;
          const nextVal = Boolean(chk.checked);
          if (uiState.triggerMutating) {
            chk.checked = !nextVal;
            return;
          }
          const startTab = uiState.tab;
          const hadFocus = document.activeElement === chk;
          const mode = chk.dataset.orchestratorMode === 'global' ? 'global' : 'keywords';
          let applied = false;
          uiState.triggerMutating = true;
          setTriggerModeControlsDisabled(true);
          try {
            const ok = await runMutation(null, async (epoch) => {
              const res = await callTool('app_manage_triggers', {
                action: 'set_orchestrator_yield',
                mode,
                yieldToOrchestrator: nextVal,
              });
              if (epoch !== uiState.stateEpoch) return;
              if (res.config) uiState.data.config = res.config;
              applied = true;
              showToast(tr('toastOrchestratorYieldSaved'));
              uiState.triggerMutating = false;
              renderAfterMutation(startTab);
              if (hadFocus && uiState.tab === 'triggers') {
                byId('toggle-yield-orchestrator')?.focus();
              }
            });
            if ((!ok || !applied) && chk.isConnected) {
              chk.checked = !nextVal;
            }
          } finally {
            uiState.triggerMutating = false;
            setTriggerModeControlsDisabled(false);
          }
        });
      },
    },

    stats: {
      renderComplianceNotice() {
        return renderInfoTip({
          id: 'stats-agy-compliance',
          title: tr('tabStats'),
          text: tr('statsAgyComplianceTip'),
        });
      },
    },

    runs: {
      getRepoSlug(data) {
        return data?.updaterStatus?.effectiveRepo || 'EncoTime/Model_Scheduler';
      },

      renderUpdaterSection() {
        const uCfg = uiState.data.config?.updater || {};
        const uSt = uiState.data.updaterStatus || {};
        // Completely hide GitHub hot-update UI when installed via official Antigravity Marketplace
        if (uSt.installChannel?.managed && uSt.installChannel?.mode !== 'readonly') return '';
        const chk = uSt.lastCheck;
        const job = uSt.job || { state: 'idle' };
        const isUpdating = job.state === 'running';
        const installedTargetVer = String(job.targetVersion || chk?.latestVersion || '');
        const isInstalledDone = job.state === 'succeeded' && Boolean(job.restartRequired);
        const hasNewerBeyondInstalled = Boolean(
          isInstalledDone && chk?.hasUpdate && installedTargetVer && chk?.latestVersion && chk.latestVersion !== installedTargetVer,
        );
        const showUpdateCallout =
          isInstalledDone &&
          !uiState.dismissedUpdateCallout &&
          !(installedTargetVer && uiState.dismissedUpdateVersion === installedTargetVer);
        const hideApplyBtn = isInstalledDone && !hasNewerBeyondInstalled;
        const statusBadge = isUpdating
          ? `<span class="badge badge-info">${esc(tr('topUpdating'))}</span>`
          : isInstalledDone && !hasNewerBeyondInstalled
            ? `<span class="badge badge-ok">${esc(tr('updaterInstalledBadge', { ver: installedTargetVer }))}</span>`
            : chk?.hasUpdate
              ? `<span class="badge badge-info">${esc(tr('updaterAvailable', { ver: chk.latestVersion }))}</span>`
              : chk?.status === 'up_to_date'
                ? `<span class="badge badge-ok">${esc(tr('updaterUpToDate'))}</span>`
                : chk?.status === 'not_published'
                  ? `<span class="badge badge-muted">${esc(tr('updaterReserved'))}</span>`
                  : `<span class="badge badge-muted">v${esc(uiState.data.pluginVersion || FALLBACK_VERSION)}</span>`;

        const calloutHtml = showUpdateCallout
          ? `<div class="notice notice-ok notice-stack mt-2" ${idAttrs('update-reload-callout')}>
               <span><strong>${esc(tr('updaterSucceededTitle', { ver: installedTargetVer }))}</strong></span>
               <span>${esc(tr('updaterSucceededHint'))}</span>
               <div class="slot-actions">
                 <button type="button" class="btn btn-sm btn-primary" ${idAttrs('btn-dismiss-update-callout')}>${esc(tr('updaterLater'))}</button>
                 <button type="button" class="btn btn-sm btn-ghost" ${idAttrs('btn-refresh-after-update')}>${esc(tr('updaterReloadNow'))}</button>
               </div>
             </div>`
          : '';

        const autoOpen = chk?.hasUpdate || isUpdating || job.state === 'failed' || showUpdateCallout;
        return `
          <section class="card">
            <details data-details-id="updater-panel" data-default-open="${autoOpen ? '1' : '0'}" ${autoOpen ? 'open' : ''}>
              <summary>${esc(tr('updaterSummary'))} ${statusBadge}</summary>
              ${calloutHtml}
              <div class="inline-form mt-3">
                <div class="field field-grow-2">
                  <label>${esc(tr('updaterRepoLabel'))}</label>
                  <input type="text" ${idAttrs('updater-repo')} value="${esc(uCfg.repo || '')}" placeholder="${esc(uCfg.defaultRepo || 'EncoTime/Model_Scheduler')}" />
                </div>
                <button type="button" class="btn btn-sm" ${idAttrs('btn-save-updater')}>${esc(tr('save'))}</button>
                <button type="button" class="btn btn-sm" ${idAttrs('btn-check-update')} ${isUpdating || uiState.updateChecking ? 'disabled' : ''}>${esc(tr('topCheckUpdate'))}</button>
                <button type="button" class="btn btn-sm btn-primary" ${idAttrs('btn-apply-update')} ${hideApplyBtn ? 'hidden ' : ''}${isUpdating || hideApplyBtn || !chk?.hasUpdate || isConfigLockedByActiveRun() ? 'disabled' : ''}>${esc(tr('updaterApply'))}</button>
                <button type="button" class="btn btn-sm btn-ghost" ${idAttrs('btn-reload-ui')}>${esc(tr('updaterReloadUi'))}</button>
              </div>
              ${chk?.message ? `<div class="muted mt-2">${esc(translateServerMessage(uiState.lang, chk.message))}</div>` : ''}
              ${job.log ? `<pre class="log-pre mt-2" data-log-pre-id="updater-log">${esc(translateUpdaterLog(job.log))}</pre>` : ''}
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
              showToast(res.updaterStatus?.lastCheck?.message || tr('toastCheckDone'));
              if (uiState.dragging) {
                uiState.pendingRenderAfterDrag = true;
                syncHeaderHealth();
              } else if (uiState.inFlightMutations > 0 || uiState.editingSlot || isEditingFormInput()) {
                uiState.pendingRenderAfterEdit = true;
                syncHeaderHealth();
              } else {
                render({ preserveView: true });
              }
            }
          } catch (e) {
            if (epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
          } finally {
            uiState.updateChecking = false;
            const isRunning = uiState.data?.updaterStatus?.job?.state === 'running';
            if (btn.isConnected) btn.disabled = isRunning;
            const liveCheckBtn = byId('btn-check-update');
            if (liveCheckBtn && liveCheckBtn !== btn) liveCheckBtn.disabled = isRunning;
            if (topUpdateBtn) topUpdateBtn.disabled = false;
          }
        });

        byId('btn-apply-update')?.addEventListener('click', async (ev) => {
          uiState.dismissedUpdateCallout = false;
          uiState.dismissedUpdateVersion = '';
          writeDismissedUpdateVersion?.('');
          const startTab = uiState.tab;
          await runMutation(
            ev.currentTarget,
            async (epoch) => {
              const res = await callTool('app_apply_update', {});
              if (epoch !== uiState.stateEpoch) return;
              uiState.data.updaterStatus = res.updaterStatus;
              showApplyUpdateToast(res.updaterStatus?.job);
              ensureUpdatePolling();
              syncHeaderHealth();
              renderAfterMutation(startTab);
            },
            { configLockedAction: true },
          );
        });

        byId('btn-dismiss-update-callout')?.addEventListener('click', () => {
          const uSt = uiState.data?.updaterStatus || {};
          const targetVer = String(uSt.job?.targetVersion || uSt.lastCheck?.latestVersion || '');
          uiState.dismissedUpdateCallout = true;
          uiState.dismissedUpdateVersion = targetVer;
          writeDismissedUpdateVersion?.(targetVer);
          render({ preserveView: true });
        });

        byId('btn-refresh-after-update')?.addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          const uSt = uiState.data?.updaterStatus || {};
          const targetVer = String(uSt.job?.targetVersion || uSt.lastCheck?.latestVersion || '');
          uiState.dismissedUpdateCallout = true;
          uiState.dismissedUpdateVersion = targetVer;
          writeDismissedUpdateVersion?.(targetVer);
          try {
            const res = await refreshStateAfterUpdate();
            if (res?.stale) return;
            if (res && res.ok === false) {
              showToast(res.error || tr('actionFailed'));
            } else {
              showToast(tr('toastUpdateReopenPanel'));
            }
          } finally {
            if (btn.isConnected) btn.disabled = false;
          }
        });

        byId('btn-reload-ui')?.addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          try {
            const needsReopen = Boolean(uiState.data?.updaterStatus?.job?.restartRequired);
            const res = await refreshStateAfterUpdate();
            if (res?.stale) return;
            if (res && res.ok === false) {
              showToast(res.error || tr('actionFailed'));
            } else {
              showToast(needsReopen ? tr('toastUpdateReopenPanel') : tr('toastStateRefreshed'));
            }
          } finally {
            if (btn.isConnected) btn.disabled = false;
          }
        });
      },
    },

    syncTopUpdateButton(btn, state, tFn) {
      const mpManaged = Boolean(
        state.data.updaterStatus?.installChannel?.managed &&
          state.data.updaterStatus?.installChannel?.mode !== 'readonly',
      );
      btn.hidden = mpManaged;
      if (mpManaged) return;
      const chk = state.data.updaterStatus?.lastCheck;
      const job = state.data.updaterStatus?.job;
      if (job?.state === 'running') {
        btn.textContent = tFn('topUpdating');
        btn.title = '';
        btn.className = 'btn btn-primary btn-sm';
      } else if (chk?.hasUpdate && chk.latestVersion) {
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
      if (uSt?.job?.state === 'running' || uSt?.lastCheck?.hasUpdate) {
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
        const msg = res.updaterStatus?.lastCheck?.message || tr('toastCheckDone');
        showToast(msg);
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
        if (liveCheckBtn) {
          liveCheckBtn.disabled = uiState.data?.updaterStatus?.job?.state === 'running';
        }
      }
    },

    async onUpdaterPollDone(updaterStatus, { refreshStateAfterUpdate: refreshFn, showToast: toastFn, tr: tFn }) {
      if (updaterStatus?.job?.state === 'succeeded') {
        const refreshRes = await refreshFn();
        if (refreshRes?.stale) return;
        if (refreshRes && refreshRes.ok === false) {
          toastFn(refreshRes.error || tFn('actionFailed'));
        } else {
          toastFn(tFn('toastUpdateReopenPanel'));
        }
      }
    },
  };
}
