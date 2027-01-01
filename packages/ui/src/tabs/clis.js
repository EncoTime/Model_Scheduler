import { applyVisibleCliOrder, normalizeCliIdList, resolveCliDisplayOrder } from '#core/shared/quota-card-order.mjs';
import { computeVerticalDropIndex } from '#core/shared/drag-reorder.mjs';

export function createClisTab(ctx) {
  const {
    GRIP_ICON_SVG,
    byId,
    clearActivePointerDragCleanup,
    createDragGhost,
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
    flushDeferredDragUpdates,
    formatCliJobStateI18n,
    isConfigLockedByActiveRun,
    panelRoot,
    platformProfile,
    render,
    renderInfoTip,
    renderRunningLockBanner,
    runMutation,
    setActivePointerDragCleanup,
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
    const cliById = new Map(
      Object.values(uiState.data.clis || {}).filter((c) => c && typeof c === 'object' && typeof c.id === 'string').map((c) => [c.id, c]),
    );
    const routingCfg = uiState.data.config?.routing || {};
    const orderedIds = resolveCliDisplayOrder(routingCfg.cliOrder, CLI_DISPLAY_ORDER, [...cliById.keys()]);
    const clis = orderedIds.map((id) => cliById.get(id)).filter(Boolean);
    const hiddenIdSet = new Set((Array.isArray(routingCfg.hiddenClis) ? routingCfg.hiddenClis : []).filter((id) => cliById.has(id)));
    const visibleClis = clis.filter((c) => !hiddenIdSet.has(c.id));
    const hiddenClis = clis.filter((c) => hiddenIdSet.has(c.id));
    const showHomebrewToggle = Boolean(uiState.data.homebrewAvailable) || clis.some((c) => Boolean(c.homebrewAvailable));
    const preferHomebrew = uiState.data.config?.preferHomebrew !== false;
    const configLocked = isConfigLockedByActiveRun();
    const cliDragHint = tr('dragHint');
    const canReorderClis = visibleClis.length > 1;

    const renderCliStatusBadge = (c) => {
      const job = c.installJob || { state: 'idle', action: 'install' };
      const isRunning = job.state === 'running';
      if (isRunning && job.action === 'uninstall') return `<span class="badge badge-warn">${esc(tr('cliUninstalling'))}</span>`;
      if (isRunning) return `<span class="badge badge-info">${esc(tr('cliInstalling'))}</span>`;
      if (!c.installed) {
        return c.optional
          ? `<span class="badge badge-muted">${esc(tr('colabOptionalNotInstalled'))}</span>`
          : `<span class="badge badge-warn">${esc(tr('notInstalled'))}</span>`;
      }
      return c.updateAvailable
        ? `<span class="badge badge-info">${esc(tr('cliUpgradable', { cur: c.version, latest: c.latestVersion }))}</span>`
        : `<span class="badge badge-ok">${esc(tr('readyInstalled'))}${c.version ? ` v${esc(c.version)}` : ''}</span>`;
    };

    const cards = visibleClis
      .map((c, cardIdx) => {
        const job = c.installJob || { state: 'idle', action: 'install' };
        const isRunning = job.state === 'running';
        const isUninstalling = isRunning && job.action === 'uninstall';
        const isInstalling = isRunning && !isUninstalling;
        const isConfirmingUninstall = !configLocked && uiState.confirmUninstallCliId === c.id && c.installed && !isRunning;
        const badge = renderCliStatusBadge(c);
        const logDefaultOpen = isRunning || job.state === 'failed';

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
          <section class="card cli-card" data-cli-card-id="${esc(c.id)}" data-cli-card-idx="${cardIdx}">
            <div class="card-header">
              <div class="card-title-row">
                ${
                  canReorderClis
                    ? `<button type="button" class="drag-handle cli-drag-handle" data-cli-drag-idx="${cardIdx}" data-cli-drag-id="${esc(c.id)}" title="${esc(cliDragHint)}" aria-label="${esc(`${c.name} · ${cliDragHint}`)}"${configLocked ? ' disabled' : ''}>${GRIP_ICON_SVG}</button>`
                    : ''
                }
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
              <button type="button" class="btn btn-ghost btn-sm" data-cli-hide="${esc(c.id)}" title="${esc(tr('cliHide'))}"${configLocked ? ' disabled' : ''}>${esc(tr('cliHide'))}</button>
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
                ? `<details data-details-id="cli-log-${esc(c.id)}" data-default-open="${logDefaultOpen ? '1' : '0'}" data-collapse-on-settle="1" ${logDefaultOpen ? 'open' : ''}>
                    <summary>${esc(tr(logSummaryKey, { state: formatCliJobStateI18n(uiState.lang, job.state), code: job.errorCode ? ` · ${job.errorCode}` : '' }))}</summary>
                    <pre class="log-pre mt-2" data-log-pre-id="cli-log-${esc(c.id)}">${esc(job.log)}</pre>
                  </details>`
                : ''
            }
          </section>`;
      })
      .join('');

    let hiddenTrayHtml = '';
    if (hiddenClis.length > 0) {
      const trayPopId = domId('tip-cli-hidden-tray');
      const trayTitle = tr('cliHiddenTrayTitle');
      const trayRows = hiddenClis
        .map(
          (c) => `<li class="cli-hidden-row">
              <span class="cli-hidden-name" title="${esc(c.name)}">${esc(c.name)}</span>
              ${renderCliStatusBadge(c)}
              <button type="button" class="btn btn-sm" data-cli-unhide="${esc(c.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('cliUnhide'))}</button>
            </li>`,
        )
        .join('');
      hiddenTrayHtml = `<span class="info-tip cli-hidden-tray">
          <button
            type="button"
            class="btn btn-sm cli-hidden-tray-btn"
            popovertarget="${esc(trayPopId)}"
            data-info-tip-trigger="${esc(trayPopId)}"
            aria-expanded="false"
            aria-controls="${esc(trayPopId)}"
          >${esc(tr('cliHiddenTrayBtn', { count: hiddenClis.length }))}</button>
          <div id="${esc(trayPopId)}" class="info-tip-popover cli-hidden-popover" popover="auto" role="dialog" aria-label="${esc(trayTitle)}" data-info-tip-popover="${esc(trayPopId)}">
            <div class="info-tip-popover-head">
              <strong class="info-tip-popover-title">${esc(trayTitle)}</strong>
              <button type="button" class="info-tip-close" popovertarget="${esc(trayPopId)}" popovertargetaction="hide" data-info-tip-close="${esc(trayPopId)}" aria-label="${esc(tr('infoTipClose'))}">×</button>
            </div>
            <ul class="cli-hidden-list" role="list">${trayRows}</ul>
            ${
              hiddenClis.length > 1
                ? `<div class="cli-hidden-footer"><button type="button" class="btn btn-sm" data-cli-unhide-all="1"${configLocked ? ' disabled' : ''}>${esc(tr('cliShowAll'))}</button></div>`
                : ''
            }
          </div>
        </span>`;
    }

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
          ${hiddenTrayHtml}
        </div>
      </div>
      ${cards || `<section class="card"><div class="muted">${esc(tr('cliAllHiddenHint'))}</div></section>`}`;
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
    void runCliDetectAction(ev.currentTarget, { checkLatest: false, includeHidden: true, forceRefresh: true }, 'toastCliDetected');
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

  // ---- CLI card order & hidden CLI tray (persisted as routing.cliOrder / routing.hiddenClis) ----
  const readFullCliOrder = () => {
    const defaults = Array.isArray(platformProfile?.cliDisplayOrder)
      ? platformProfile.cliDisplayOrder
      : ['agy', 'colab', 'codex', 'claude', 'opencode', 'dsh', 'pi'];
    return resolveCliDisplayOrder(
      uiState.data?.config?.routing?.cliOrder,
      defaults,
      Object.keys(uiState.data?.clis || {}),
    );
  };
  const readVisibleCliIds = () =>
    [...panelRoot.querySelectorAll('[data-cli-card-id]')]
      .map((el) => String(el.dataset.cliCardId || '').trim())
      .filter(Boolean);

  const saveCliDisplayPrefs = async (btn, routingPatch, toastText, afterSave) => {
    if (isConfigLockedByActiveRun()) return false;
    const startTab = uiState.tab;
    let applied = false;
    const ok = await runMutation(
      btn,
      async (epoch) => {
        const res = await callTool('app_save_routing', { routing: routingPatch });
        if (epoch !== uiState.stateEpoch) return;
        if (res?.config) uiState.data.config = res.config;
        applied = true;
        showToast(toastText);
        if (uiState.tab === startTab) render({ preserveView: true });
        else deferOrRenderForTabs(['clis']);
        afterSave?.();
      },
      { configLockedAction: true },
    );
    return ok && applied;
  };

  const saveVisibleCliOrder = (nextVisibleIds, afterSave) =>
    saveCliDisplayPrefs(
      null,
      { cliOrder: applyVisibleCliOrder(readFullCliOrder(), nextVisibleIds) },
      tr('toastCliOrderSaved'),
      afterSave,
    );

  const focusCliHandle = (cliId) => {
    panelRoot
      .querySelector(`[data-cli-drag-id="${escapeAttrSelectorValue(cliId)}"]`)
      ?.focus({ preventScroll: false });
  };

  panelRoot.querySelectorAll('[data-cli-drag-idx]').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || uiState.dragging || isConfigLockedByActiveRun() || handle.disabled) return;
      const rowEls = [...panelRoot.querySelectorAll('[data-cli-card-idx]')];
      const fromIdx = Number(handle.dataset.cliDragIdx);
      if (rowEls.length <= 1 || !Number.isInteger(fromIdx) || fromIdx < 0 || fromIdx >= rowEls.length) return;
      ev.preventDefault();
      let captured = false;
      try {
        handle.setPointerCapture(ev.pointerId);
        captured = Boolean(handle.hasPointerCapture?.(ev.pointerId));
      } catch {
        // fall back to window listeners
      }
      const moveTarget = captured ? handle : window;
      uiState.dragging = true;
      const sourceRow = rowEls[fromIdx];
      sourceRow?.classList.add('is-dragging');
      const rowRects = rowEls.map((r) => r.getBoundingClientRect());
      const ghost = createDragGhost(sourceRow, ev);
      let insertIdx = fromIdx;
      const clearMarkers = () => rowEls.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      const onMove = (moveEv) => {
        if (moveEv.pointerId !== ev.pointerId) return;
        clearMarkers();
        const ghostRect = ghost.update(moveEv.clientX, moveEv.clientY);
        const res = computeVerticalDropIndex(rowRects, fromIdx, ghostRect.top, ghostRect.height);
        insertIdx = res.insertIdx;
        if (res.indicatorIdx >= 0 && rowEls[res.indicatorIdx]) {
          rowEls[res.indicatorIdx].classList.add(res.indicatorSide === 'after' ? 'drop-after' : 'drop-before');
        }
      };
      let cleaned = false;
      const cleanup = ({ flush = true } = {}) => {
        if (cleaned) return;
        cleaned = true;
        clearActivePointerDragCleanup(abortDrag);
        uiState.dragging = false;
        clearMarkers();
        ghost.destroy();
        sourceRow?.classList.remove('is-dragging');
        moveTarget.removeEventListener('pointermove', onMove);
        moveTarget.removeEventListener('pointerup', onUp);
        moveTarget.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onEscape);
        if (captured) handle.removeEventListener('lostpointercapture', onCancel);
        try {
          if (captured && handle.hasPointerCapture?.(ev.pointerId)) handle.releasePointerCapture(ev.pointerId);
        } catch {
          // ignore
        }
        if (flush) flushDeferredDragUpdates();
      };
      const abortDrag = () => cleanup({ flush: false });
      setActivePointerDragCleanup(abortDrag);
      const onCancel = (cancelEv) => {
        if (cancelEv?.pointerId !== undefined && cancelEv.pointerId !== ev.pointerId) return;
        cleanup();
      };
      const onEscape = (keyEv) => {
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault();
          cleanup();
        }
      };
      const onUp = async (upEv) => {
        if (upEv?.pointerId !== undefined && upEv.pointerId !== ev.pointerId) return;
        const visibleIds = readVisibleCliIds();
        const didMove = insertIdx !== fromIdx && insertIdx >= 0 && insertIdx < visibleIds.length;
        if (didMove) {
          uiState.pendingToolResult = null;
          uiState.pendingRenderAfterDrag = false;
        }
        cleanup({ flush: !didMove });
        if (!didMove) return;
        const nextVisibleIds = [...visibleIds];
        const [moved] = nextVisibleIds.splice(fromIdx, 1);
        nextVisibleIds.splice(insertIdx, 0, moved);
        await saveVisibleCliOrder(nextVisibleIds);
      };
      moveTarget.addEventListener('pointermove', onMove);
      moveTarget.addEventListener('pointerup', onUp);
      moveTarget.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onEscape);
      if (captured) handle.addEventListener('lostpointercapture', onCancel);
    });

    handle.addEventListener('keydown', async (ev) => {
      if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
      if (isConfigLockedByActiveRun() || uiState.dragging || handle.disabled) return;
      const visibleIds = readVisibleCliIds();
      const idx = Number(handle.dataset.cliDragIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= visibleIds.length) return;
      const target = ev.key === 'ArrowUp' ? idx - 1 : idx + 1;
      if (target < 0 || target >= visibleIds.length) return;
      ev.preventDefault();
      const movedId = visibleIds[idx];
      const nextVisibleIds = [...visibleIds];
      [nextVisibleIds[idx], nextVisibleIds[target]] = [nextVisibleIds[target], nextVisibleIds[idx]];
      await saveVisibleCliOrder(nextVisibleIds, () => queueMicrotask(() => focusCliHandle(movedId)));
    });
  });

  const currentHiddenClis = () => normalizeCliIdList(uiState.data?.config?.routing?.hiddenClis);
  const cliName = (cliId) => uiState.data?.clis?.[cliId]?.name || cliId;

  panelRoot.querySelectorAll('[data-cli-hide]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cliId = btn.dataset.cliHide;
      if (!cliId) return;
      const nextHidden = normalizeCliIdList([...currentHiddenClis(), cliId]);
      if (uiState.confirmUninstallCliId === cliId) uiState.confirmUninstallCliId = null;
      void saveCliDisplayPrefs(btn, { hiddenClis: nextHidden }, tr('toastCliHidden', { name: cliName(cliId) }));
    });
  });

  panelRoot.querySelectorAll('[data-cli-unhide]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cliId = btn.dataset.cliUnhide;
      if (!cliId) return;
      const nextHidden = currentHiddenClis().filter((id) => id !== cliId);
      void saveCliDisplayPrefs(btn, { hiddenClis: nextHidden }, tr('toastCliShown', { name: cliName(cliId) }), () =>
        queueMicrotask(() => {
          panelRoot.querySelector(`[data-cli-card-id="${escapeAttrSelectorValue(cliId)}"]`)?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        }),
      );
    });
  });

  panelRoot.querySelector('[data-cli-unhide-all]')?.addEventListener('click', (ev) => {
    void saveCliDisplayPrefs(ev.currentTarget, { hiddenClis: [] }, tr('toastCliShownAll'));
  });
  }

  return { renderClisTab, bindClisTabEvents };
}
