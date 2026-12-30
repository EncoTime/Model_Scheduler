export function createClisTab(ctx) {
  const {
    byId,
    domId,
    idAttrs,
    qs,
    qsa,
    callTool,
    deferOrRenderForTabs,
    ensureCliJobPolling,
    esc,
    escapeAttrSelectorValue,
    fetchColabQuota,
    formatCliJobStateI18n,
    isConfigLockedByActiveRun,
    panelRoot,
    platformProfile,
    render,
    renderInfoTip,
    renderRunningLockBanner,
    runMutation,
    showToast,
    syncColabTabVisibility,
    syncHeaderHealth,
    tr,
    translateServerMessage,
    uiState,
  } = ctx;

  // ================= TAB 4: CLI TOOLS =================

  function renderClisTab() {
    const CLI_DISPLAY_ORDER = (typeof platformProfile !== 'undefined' && Array.isArray(platformProfile?.cliDisplayOrder)) ? platformProfile.cliDisplayOrder : ['agy', 'colab', 'codex', 'claude', 'opencode', 'dsh', 'pi'];
    const clis = Object.values(uiState.data.clis || {}).filter((c) => c && typeof c === 'object').sort((a, b) => {
      const ia = CLI_DISPLAY_ORDER.indexOf(a.id);
      const ib = CLI_DISPLAY_ORDER.indexOf(b.id);
      return (ia === -1 ? CLI_DISPLAY_ORDER.length : ia) - (ib === -1 ? CLI_DISPLAY_ORDER.length : ib);
    });
    const showHomebrewToggle = Boolean(uiState.data.homebrewAvailable) || clis.some((c) => Boolean(c.homebrewAvailable));
    const preferHomebrew = uiState.data.config?.preferHomebrew !== false;
    const configLocked = isConfigLockedByActiveRun();

    const cards = clis
      .map((c) => {
        const job = c.installJob || { state: 'idle', action: 'install' };
        const isRunning = job.state === 'running';
        const isUninstalling = isRunning && job.action === 'uninstall';
        const isInstalling = isRunning && !isUninstalling;
        const isConfirmingUninstall = !configLocked && uiState.confirmUninstallCliId === c.id && c.installed && !isRunning;
        const isOptional = Boolean(c.optional);
        const badge = isUninstalling
          ? `<span class="badge badge-warn">${esc(tr('cliUninstalling'))}</span>`
          : isInstalling
            ? `<span class="badge badge-info">${esc(tr('cliInstalling'))}</span>`
            : !c.installed
              ? isOptional
                ? `<span class="badge badge-muted">${esc(tr('colabOptionalNotInstalled'))}</span>`
                : `<span class="badge badge-warn">${esc(tr('notInstalled'))}</span>`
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
                ? `<button type="button" class="btn btn-danger btn-sm" data-cli-uninstall-confirm="${esc(c.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('cliUninstallConfirm'))}</button>
                   <button type="button" class="btn btn-sm" data-cli-uninstall-cancel="${esc(c.id)}">${esc(tr('cancel'))}</button>`
                : `<button type="button" class="btn btn-danger btn-sm" data-cli-uninstall="${esc(c.id)}" ${isRunning || configLocked ? 'disabled' : ''}>${esc(tr('cliUninstall'))}</button>`
            : '';

        const colabEnabled = Boolean(uiState.data.config?.colabMonitor?.enabled);
        const optionalExtra =
          c.id === 'colab'
            ? `<div class="row-end">
                 <label class="brew-switch-wrap">
                   <span>${esc(tr('colabEnableMonitorLabel'))}</span>
                   <input ${idAttrs("toggle-colab-monitor")} type="checkbox" switch role="switch" ${colabEnabled ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                 </label>
               </div>`
            : '';

        return `
          <section class="card">
            <div class="card-header">
              <div class="card-title-row">
                <h2 class="card-title">${esc(c.name)}</h2>
                ${c.id === 'colab' ? renderInfoTip({ id: 'cli-colab-desc', title: c.name, text: tr('colabCliDesc') }) : ''}
              </div>
              ${badge}
            </div>

            ${optionalExtra}

            <div class="muted mono">
              ${esc(c.displayPath || tr('cliNotDetected'))}
              ${c.latestVersion ? ` · ${esc(tr('cliLatestVer', { ver: c.latestVersion }))}` : ''}
            </div>
            ${c.detectError ? `<div class="muted text-err">${esc(translateServerMessage(uiState.lang, c.detectError))}</div>` : ''}

            <div class="inline-form">
              ${
                c.canAutoInstall
                  ? `<button type="button" class="btn btn-primary btn-sm" data-cli-install="${esc(c.id)}" ${isRunning || configLocked ? 'disabled' : ''}>${esc(installBtnLabel)}</button>`
                  : ''
              }
              <button type="button" class="btn btn-sm" data-cli-detect="${esc(c.id)}" ${isRunning ? 'disabled' : ''}>${esc(tr('cliDetect'))}</button>
              ${uninstallControls}
            </div>

            <details data-details-id="cli-path-${esc(c.id)}">
              <summary>${esc(tr('cliCustomPath'))}</summary>
              <div class="inline-form mt-2">
                <div class="field">
                  <input type="text" class="cli-custom-path" data-cli-id="${esc(c.id)}" value="${esc((uiState.data?.config?.cliPaths && Object.hasOwn(uiState.data.config.cliPaths, c.id) ? uiState.data.config.cliPaths[c.id] : undefined) ?? c.customPath ?? '')}" placeholder="${esc(tr('cliCustomPathPlaceholder'))}"${configLocked ? ' disabled' : ''} />
                </div>
                <button type="button" class="btn btn-sm" data-cli-save-path="${esc(c.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('save'))}</button>
              </div>
            </details>

            ${
              job.log
                ? `<details data-details-id="cli-log-${esc(c.id)}" data-default-open="${isRunning || job.state === 'failed' ? '1' : '0'}" ${isRunning || job.state === 'failed' ? 'open' : ''}>
                    <summary>${esc(tr(logSummaryKey, { state: formatCliJobStateI18n(uiState.lang, job.state), code: job.errorCode ? ` · ${job.errorCode}` : '' }))}</summary>
                    <pre class="log-pre mt-2" data-log-pre-id="cli-log-${esc(c.id)}">${esc(job.log)}</pre>
                  </details>`
                : ''
            }
          </section>`;
      })
      .join('');

    return `
      ${renderRunningLockBanner()}
      <div class="card-header">
        <span class="muted">${esc(tr('cliHeaderSub'))}</span>
        <div class="slot-actions">
          ${
            showHomebrewToggle
              ? `<div class="label-with-tip">
                  <label class="brew-switch-wrap">
                    <span>${esc(tr('cliPreferHomebrewLabel'))}</span>
                    <input ${idAttrs("chk-prefer-homebrew")} type="checkbox" switch role="switch" ${preferHomebrew ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                  </label>
                  ${renderInfoTip({ id: 'cli-prefer-homebrew', title: tr('cliPreferHomebrewLabel'), text: tr('cliPreferHomebrewHint') })}
                </div>`
              : ''
          }
          <button type="button" class="btn btn-sm" ${idAttrs("btn-detect-all-clis")}>${esc(tr('detectAllClis'))}</button>
          <button type="button" class="btn btn-sm" ${idAttrs("btn-check-latest-clis")}>${esc(tr('checkCliUpdates'))}</button>
        </div>
      </div>
      ${cards}`;
  }


  function bindClisTabEvents() {
  // ---- TAB 4 EVENTS ----
  const mergeRunningCliJobs = (nextClis) => {
    if (!nextClis || !uiState.data) return false;
    let anyRunning = false;
    for (const [id, nextState] of Object.entries(nextClis)) {
      if (nextState?.installJob?.state === 'running') {
        anyRunning = true;
        if (uiState.data.clis && Object.hasOwn(uiState.data.clis, id) && uiState.data.clis[id]) {
          uiState.data.clis[id] = { ...uiState.data.clis[id], installJob: nextState.installJob };
        }
      }
    }
    if (anyRunning) ensureCliJobPolling();
    return anyRunning;
  };

  byId('toggle-colab-monitor')?.addEventListener('change', async (ev) => {
    const chk = ev.currentTarget;
    const nextVal = Boolean(chk.checked);
    let applied = false;
    const ok = await runMutation(
      chk,
      async (epoch) => {
        const res = await callTool('app_save_colab_monitor', { enabled: nextVal });
        if (epoch !== uiState.stateEpoch) return;
        if (res.config) uiState.data.config = res.config;
        if ('colabQuota' in res) uiState.data.colabQuota = res.colabQuota;
        applied = true;
        syncColabTabVisibility();
        showToast(tr('toastColabSettingsSaved'));
        deferOrRenderForTabs(['clis', 'quotas', 'routing', 'colab']);
        if (nextVal && uiState.data?.clis?.colab?.installed) {
          void fetchColabQuota({ forceRefresh: !uiState.data?.colabQuota?.ok, silent: true });
        }
      },
      { configLockedAction: true },
    );
    if ((!ok || !applied) && chk.isConnected) {
      chk.checked = Boolean(uiState.data?.config?.colabMonitor?.enabled);
    }
  });

  byId('chk-prefer-homebrew')?.addEventListener('change', async (ev) => {
    const chk = ev.currentTarget;
    const nextVal = Boolean(chk.checked);
    let applied = false;
    const ok = await runMutation(
      chk,
      async (epoch) => {
        const res = await callTool('app_cli_set_homebrew', { preferHomebrew: nextVal });
        if (epoch !== uiState.stateEpoch) return;
        if (res.config) uiState.data.config = res.config;
        if (res.clis) uiState.data.clis = res.clis;
        applied = true;
        showToast(tr('toastHomebrewPrefSaved'));
        deferOrRenderForTabs(['clis', 'quotas', 'routing', 'keys']);
      },
      { configLockedAction: true },
    );
    if ((!ok || !applied) && chk.isConnected) {
      chk.checked = uiState.data?.config?.preferHomebrew !== false;
    }
  });

  const runCliDetectAction = async (btn, args, toastKey) => {
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    const epoch = uiState.stateEpoch;
    const reqSeq = ++uiState.cliDetectReqSeq;
    const prevColabInstalled = Boolean(uiState.data?.clis?.colab?.installed);
    try {
      const res = await callTool('app_cli_detect', args);
      if (epoch === uiState.stateEpoch && reqSeq === uiState.cliDetectReqSeq && res?.clis) {
        uiState.data.clis = res.clis;
        showToast(tr(toastKey));
        syncHeaderHealth();
        deferOrRenderForTabs(['clis', 'quotas', 'routing', 'keys', 'colab']);
        if (
          uiState.data?.config?.colabMonitor?.enabled &&
          res.clis?.colab?.installed &&
          (!prevColabInstalled || !uiState.data?.colabQuota?.ok)
        ) {
          void fetchColabQuota({ forceRefresh: true, silent: true });
        }
      }
    } catch (e) {
      if (epoch === uiState.stateEpoch && reqSeq === uiState.cliDetectReqSeq) {
        showToast(e?.message || tr('actionFailed'));
      }
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  };

  byId('btn-detect-all-clis')?.addEventListener('click', (ev) => {
    void runCliDetectAction(ev.currentTarget, { checkLatest: false }, 'toastCliDetected');
  });

  byId('btn-check-latest-clis')?.addEventListener('click', (ev) => {
    void runCliDetectAction(ev.currentTarget, { checkLatest: true }, 'toastCheckDone');
  });

  panelRoot.querySelectorAll('[data-cli-detect]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void runCliDetectAction(btn, { cliId: btn.dataset.cliDetect, checkLatest: true }, 'toastCliDetected');
    });
  });

  panelRoot.querySelectorAll('[data-cli-install]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cliId = btn.dataset.cliInstall;
      await runMutation(
        btn,
        async (epoch) => {
          const res = await callTool('app_cli_install', { cliId });
          if (epoch !== uiState.stateEpoch) {
            mergeRunningCliJobs(res?.clis);
            return;
          }
          uiState.confirmUninstallCliId = null;
          if (res?.clis) uiState.data.clis = res.clis;
          if (res?.job?.state === 'failed') {
            showToast(res.job.log || tr('actionFailed'));
          } else {
            showToast(tr('toastCliInstallStarted'));
          }
          ensureCliJobPolling();
          syncHeaderHealth();
          deferOrRenderForTabs(['clis', 'quotas', 'routing', 'keys']);
        },
        { configLockedAction: true },
      );
    });
  });

  panelRoot.querySelectorAll('[data-cli-uninstall]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (isConfigLockedByActiveRun()) return;
      uiState.confirmUninstallCliId = btn.dataset.cliUninstall;
      render({ preserveView: true });
    });
  });

  panelRoot.querySelectorAll('[data-cli-uninstall-cancel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.confirmUninstallCliId = null;
      render({ preserveView: true });
    });
  });

  panelRoot.querySelectorAll('[data-cli-uninstall-confirm]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cliId = btn.dataset.cliUninstallConfirm;
      await runMutation(
        btn,
        async (epoch) => {
          const res = await callTool('app_cli_uninstall', { cliId });
          if (epoch !== uiState.stateEpoch) {
            mergeRunningCliJobs(res?.clis);
            return;
          }
          uiState.confirmUninstallCliId = null;
          if (res?.clis) uiState.data.clis = res.clis;
          if (res?.job?.state === 'failed') {
            showToast(res.job.log || tr('actionFailed'));
          } else {
            showToast(tr('toastCliUninstallStarted'));
          }
          ensureCliJobPolling();
          syncHeaderHealth();
          deferOrRenderForTabs(['clis', 'quotas', 'routing', 'keys']);
        },
        { configLockedAction: true },
      );
    });
  });

  panelRoot.querySelectorAll('[data-cli-save-path]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cliId = btn.dataset.cliSavePath;
      const input = panelRoot.querySelector(`.cli-custom-path[data-cli-id="${escapeAttrSelectorValue(cliId)}"]`);
      const ok = await runMutation(
        btn,
        async (epoch) => {
          const rawPath = String(input?.value || '').trim().replace(/^"(.*)"$/u, '$1').trim();
          const res = await callTool('app_cli_set_path', { cliId, path: rawPath });
          if (epoch !== uiState.stateEpoch) return;
          uiState.data.config = res.config;
          uiState.data.clis = res.clis;
          showToast(tr('toastCliPathSaved'));
          const pathDetails = btn.closest?.('details');
          if (pathDetails) pathDetails.open = false;
          deferOrRenderForTabs(['clis', 'quotas', 'routing', 'keys', 'colab']);
        },
        { configLockedAction: true },
      );
      if (ok && cliId === 'colab' && uiState.data?.config?.colabMonitor?.enabled && uiState.data?.clis?.colab?.installed) {
        void fetchColabQuota({ forceRefresh: true, silent: true });
      }
    });
  });
  }

  return { renderClisTab, bindClisTabEvents };
}
