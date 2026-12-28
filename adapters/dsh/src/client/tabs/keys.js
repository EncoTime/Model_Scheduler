export function createKeysTab(ctx) {
  const {
    byId,
    domId,
    idAttrs,
    qs,
    qsa,
    GRIP_ICON_SVG,
    bumpStateEpoch,
    callTool,
    clearActivePointerDragCleanup,
    cliDisplayName,
    esc,
    flushDeferredDragUpdates,
    flushDeferredEditUpdates,
    formatMoney,
    formatQueryTime,
    isConfigLockedByActiveRun,
    isConfigLockedError,
    isEditingFormInput,
    isPackyRestrictedGroupUi,
    panelRoot,
    render,
    renderRefreshButtonMarkup,
    renderRunningLockBanner,
    runMutation,
    setActivePointerDragCleanup,
    showToast,
    syncActiveRunsAfterLockError,
    tr,
    translateServerMessage,
    uiState,
  } = ctx;

  // ================= TAB 3: KEYS MANAGEMENT =================

  function renderKeysTab() {
    const { config, keys, clis } = uiState.data;
    const configLocked = isConfigLockedByActiveRun();
    const lockBanner = renderRunningLockBanner();
    const allProviders = Object.values(config.providers || {}).filter((p) => p && typeof p === 'object');
    const keyCapableProviders = allProviders.filter((p) => p.kind === 'payg' || p.cli === 'opencode');
    const subProviders = [
      ...(config.providers?.dsh?.id === 'dsh' ? [config.providers.dsh] : []),
      ...(config.providers?.agy?.id === 'agy' ? [config.providers.agy] : []),
    ];

    const subLabel = subProviders.length > 1 ? tr('subChannelsMultiTab') : tr('subChannelsTab');
    const pools = [
      ...keyCapableProviders.map((p) => ({ id: p.id, label: p.name })),
      { id: '__subscriptions__', label: subLabel },
    ];

    if (!pools.some((p) => p.id === uiState.selectedKeyPool)) {
      uiState.selectedKeyPool = keyCapableProviders[0]?.id || '__subscriptions__';
    }

    const pills = pools
      .map(
        (p) =>
          `<button type="button" class="pill-btn ${p.id === uiState.selectedKeyPool ? 'active' : ''}" data-select-key-pool="${esc(p.id)}">${esc(p.label)}</button>`,
      )
      .join('');

    if (uiState.selectedKeyPool === '__subscriptions__') {
      const dshQuota = uiState.data.dshQuota || null;
      const subRows = subProviders
        .map((p) => {
          const isDsh = p.cli === 'dsh';
          const installed = isDsh ? (clis?.dsh?.installed !== false) : Boolean(clis?.[p.cli]?.installed);
          let extraBadges = '';
          let metaText = '';
          if (isDsh && dshQuota) {
            if (dshQuota.ok) {
              const primaryWallet = Array.isArray(dshQuota.wallets) ? dshQuota.wallets[0] : null;
              if (primaryWallet && typeof primaryWallet.total === 'number' && Number.isFinite(primaryWallet.total)) {
                extraBadges += `<span class="badge badge-info">${esc(formatMoney(primaryWallet.total, primaryWallet.currency || 'CNY'))}</span>`;
              }
              metaText =
                dshQuota.authMode === 'api_key'
                  ? tr('dshApiKeyAccountNote')
                  : [dshQuota.profile?.name, dshQuota.profile?.contact].filter(Boolean).join(' · ');
            } else if (dshQuota.errorCode === 'not_signed_in') {
              extraBadges += `<span class="badge badge-warn">${esc(tr('dshNotSignedInBadge'))}</span>`;
            }
          }
          return `
            <div class="slot-row">
              <div class="slot-main">
                <div class="slot-info">
                  <div class="slot-title">
                    <span>${esc(p.name)}</span>
                    <span class="badge ${installed ? 'badge-ok' : 'badge-warn'}">${esc(installed ? tr('readyInstalled') : tr('notInstalled'))}</span>
                    ${extraBadges}
                  </div>
                  ${metaText ? `<div class="slot-meta">${esc(metaText)}</div>` : ''}
                </div>
              </div>
              <button type="button" class="btn btn-sm" data-goto-tab="clis">${esc(tr('gotoClis'))}</button>
            </div>`;
        })
        .join('');

      return `
        ${lockBanner}
        <div class="pills">${pills}</div>
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">${esc(subLabel)}</h2>
            <span class="badge badge-ok">${esc(tr('subSingleAccount'))}</span>
          </div>
          <div class="row-list">${subRows}</div>
          ${
            keyCapableProviders.length === 0
              ? `<div class="notice">
                  <span>${esc(tr('noOtherProviders'))}</span>
                  <button type="button" class="btn btn-sm" ${idAttrs("btn-keys-add-provider")}${configLocked ? ' disabled' : ''}>${esc(tr('gotoAddProvider'))}</button>
                </div>`
              : ''
          }
        </section>`;
    }

    const pid = uiState.selectedKeyPool;
    const provider =
      config.providers && Object.hasOwn(config.providers, pid) ? config.providers[pid] : null;
    const isSingleKeySub = provider?.cli === 'opencode';
    const list = (keys && Object.hasOwn(keys, pid) && Array.isArray(keys[pid]) ? keys[pid] : []).filter((k) => k && typeof k === 'object');
    const poolQuota =
      uiState.data.providerQuotas && Object.hasOwn(uiState.data.providerQuotas, pid)
        ? uiState.data.providerQuotas[pid]
        : null;
    const keyBalances = poolQuota?.keys || {};
    const poolBalTime = !isSingleKeySub && poolQuota?.errorCode !== 'no_key' ? formatQueryTime(poolQuota?.checkedAt) : '';

    const keyRows =
      list.length === 0
        ? `<div class="muted">${esc(tr('noApiKeys'))}</div>`
        : list
            .filter((k) => k && typeof k === 'object')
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
              const kb = Object.hasOwn(keyBalances, k.id) ? keyBalances[k.id] : null;
              const balText = kb?.ok
                ? kb.unlimited
                  ? tr('balanceUnlimited')
                  : typeof kb.remaining === 'number' && Number.isFinite(kb.remaining)
                    ? formatMoney(kb.remaining, kb.currency)
                    : typeof kb.used === 'number' && Number.isFinite(kb.used)
                      ? tr('balanceUsedOnly', { used: formatMoney(kb.used, kb.currency) })
                      : ''
                : '';
              const balBadge = balText ? `<span class="badge badge-info">${esc(balText)}</span>` : '';

              const dragHint = tr('dragHint');
              return `
                <div class="slot-row ${k.enabled ? '' : 'disabled'}" data-key-row-id="${esc(k.id)}">
                  <div class="slot-main">
                    ${
                      isSingleKeySub
                        ? ''
                        : `<button type="button" class="drag-handle key-drag-handle" data-key-drag-index="${idx}" title="${esc(dragHint)}" aria-label="${esc(dragHint)}"${configLocked ? ' disabled' : ''}>${GRIP_ICON_SVG}</button>`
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
                        ${esc(tr('keyStats', { ok: k.successCount, fail: k.failCount }))}${k.lastLatencyMs ? ` · ${esc(k.lastLatencyMs)}ms` : ''}
                        ${k.lastError ? ` · ${esc(translateServerMessage(uiState.lang, k.lastError))}` : ''}
                      </div>
                    </div>
                  </div>
                  <div class="slot-actions">
                    ${
                      isSingleKeySub
                        ? ''
                        : `<button type="button" class="btn btn-sm" data-key-action="move_up" data-key-id="${esc(k.id)}" ${idx === 0 || configLocked ? 'disabled' : ''}>↑</button>
                           <button type="button" class="btn btn-sm" data-key-action="move_down" data-key-id="${esc(k.id)}" ${idx === list.length - 1 || configLocked ? 'disabled' : ''}>↓</button>`
                    }
                    <button type="button" class="btn btn-sm" data-key-action="test" data-key-id="${esc(k.id)}"${uiState.keyTesting ? ' disabled' : ''}>${esc(tr('testKey'))}</button>
                    <button type="button" class="btn btn-sm" data-key-action="toggle" data-key-id="${esc(k.id)}" data-enabled="${k.enabled ? 'true' : 'false'}"${configLocked ? ' disabled' : ''}>${esc(k.enabled ? tr('disable') : tr('enable'))}</button>
                    <button type="button" class="btn btn-sm" data-key-action="reset" data-key-id="${esc(k.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('resetKey'))}</button>
                    <button type="button" class="btn btn-sm btn-danger" data-key-action="delete" data-key-id="${esc(k.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('delete'))}</button>
                  </div>
                </div>`;
            })
            .join('');

    return `
      ${lockBanner}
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
                  <input type="text" ${idAttrs("new-key-label")} placeholder="${esc(tr('keyRemarkPlaceholder'))}"${configLocked ? ' disabled' : ''} />
                </div>
                <div class="field field-grow-2">
                  <label>${esc(tr('apiKeyLabel'))}</label>
                  <input type="password" ${idAttrs("new-key-secret")} placeholder="sk-..." autocomplete="off"${configLocked ? ' disabled' : ''} />
                </div>
                <button type="button" class="btn btn-primary" ${idAttrs("btn-add-key")}${configLocked ? ' disabled' : ''}>${esc(tr('add'))}</button>
              </div>`
        }

        ${
          isSingleKeySub
            ? ''
            : `<details data-details-id="bulk-import-${esc(pid)}">
                <summary>${esc(tr('bulkImport'))}</summary>
                <div class="field mt-2">
                  <textarea ${idAttrs("bulk-keys-text")} rows="4" placeholder="${esc(tr('bulkImportPlaceholder'))}"${configLocked ? ' disabled' : ''}></textarea>
                </div>
                <div class="mt-2">
                  <button type="button" class="btn btn-sm btn-primary" ${idAttrs("btn-bulk-import")}${configLocked ? ' disabled' : ''}>${esc(tr('importBtn'))}</button>
                </div>
              </details>`
        }
      </section>

      <section class="card">
        <div class="card-header">
          <div class="card-title-row">
            <h2 class="card-title">${esc(tr('keyListTitle', { count: list.length }))}</h2>
            ${poolBalTime ? `<span class="muted">${esc(poolBalTime)}</span>` : ''}
          </div>
          <div class="slot-actions">
            ${
              isSingleKeySub
                ? ''
                : `${renderRefreshButtonMarkup({ id: 'btn-check-pool-balance', key: 'providers', unavailable: list.length === 0 })}
                   <div class="pills">
                     <button type="button" class="pill-btn ${provider.rotationMode === 'ordered' ? 'active' : ''}" data-set-rotation="ordered"${configLocked ? ' disabled' : ''}>${esc(tr('rotationOrdered'))}</button>
                     <button type="button" class="pill-btn ${provider.rotationMode === 'round_robin' ? 'active' : ''}" data-set-rotation="round_robin"${configLocked ? ' disabled' : ''}>${esc(tr('rotationRoundRobin'))}</button>
                   </div>`
            }
          </div>
        </div>
        ${
          isPackyRestrictedGroupUi(provider)
            ? `<div class="notice"><span>${esc(tr('packyRestrictedKeyNote'))}</span></div>`
            : ''
        }
        <div class="row-list" ${idAttrs("key-drag-list")}>${keyRows}</div>
      </section>`;
  }


  function bindKeysTabEvents() {
  // ---- TAB 3 EVENTS ----
  panelRoot.querySelectorAll('[data-select-key-pool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.selectedKeyPool = btn.dataset.selectKeyPool;
      render();
    });
  });

  const finishKeyPoolRender = (startTab, startPool) => {
    const userNavigatedAndBusy =
      (uiState.tab !== startTab || uiState.selectedKeyPool !== startPool) &&
      (isEditingFormInput() || uiState.editingSlot || uiState.dragging);
    if (userNavigatedAndBusy) {
      if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
      else uiState.pendingRenderAfterEdit = true;
      return false;
    }
    render({ preserveView: true });
    return true;
  };

  byId('btn-add-key')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const startPool = uiState.selectedKeyPool;
    const label = (byId('new-key-label')?.value ?? '').trim();
    const secret = (byId('new-key-secret')?.value ?? '').trim();
    if (!secret) return showToast(tr('toastEnterKey'));
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const keysSeq = ++uiState.keysReqSeq;
        const res = await callTool('app_manage_keys', {
          providerId: startPool,
          action: 'add',
          label,
          secret,
        });
        if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
        uiState.data.keys = res.keys;
        uiState.data.config = res.config;
        if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
        if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
        showToast(tr('toastKeyAdded'));
        finishKeyPoolRender(startTab, startPool);
      },
      { configLockedAction: true },
    );
  });

  byId('btn-bulk-import')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const startPool = uiState.selectedKeyPool;
    const rawText = byId('bulk-keys-text')?.value ?? '';
    if (!rawText.trim()) return showToast(tr('toastBulkEmpty'));
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const keysSeq = ++uiState.keysReqSeq;
        const res = await callTool('app_manage_keys', {
          providerId: startPool,
          action: 'bulk_import',
          rawText,
        });
        if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
        uiState.data.keys = res.keys;
        uiState.data.config = res.config;
        if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
        if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
        const added = typeof res.addedCount === 'number' ? res.addedCount : 0;
        showToast(tr('toastBulkAdded', { count: added }));
        finishKeyPoolRender(startTab, startPool);
      },
      { configLockedAction: true },
    );
  });

  panelRoot.querySelectorAll('[data-set-rotation]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const startTab = uiState.tab;
      const startPool = uiState.selectedKeyPool;
      await runMutation(
        btn,
        async (epoch) => {
          const res = await callTool('app_manage_keys', {
            providerId: startPool,
            action: 'set_rotation',
            rotationMode: btn.dataset.setRotation,
          });
          if (epoch !== uiState.stateEpoch) return;
          uiState.data.config = res.config;
          showToast(tr('toastRotationUpdated'));
          finishKeyPoolRender(startTab, startPool);
        },
        { configLockedAction: true },
      );
    });
  });

  // Pointer-based 6-dot drag handle reorder for API Keys list
  panelRoot.querySelectorAll('.key-drag-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || uiState.dragging || uiState.keyReordering || isConfigLockedByActiveRun()) return;
      const rawIdx = String(handle.dataset.keyDragIndex ?? '');
      if (!/^\d+$/u.test(rawIdx)) return;
      const fromIdx = Number(rawIdx);
      const listEl = byId('key-drag-list');
      if (!listEl) return;
      const rowEls = [...listEl.querySelectorAll('[data-key-row-id]')];
      if (rowEls.length <= 1 || !Number.isInteger(fromIdx) || fromIdx < 0 || fromIdx >= rowEls.length) return;

      ev.preventDefault();
      let captured = false;
      try {
        handle.setPointerCapture(ev.pointerId);
        captured = typeof handle.hasPointerCapture === 'function' ? handle.hasPointerCapture(ev.pointerId) : true;
      } catch {
        captured = false;
      }
      const moveTarget = captured ? handle : window;
      uiState.dragging = true;
      const sourceRow = rowEls[fromIdx];
      sourceRow?.classList.add('is-dragging');
      const rowMids = rowEls.map((r) => {
        const rect = r.getBoundingClientRect();
        return rect.top + rect.height / 2;
      });

      let insertIdx = fromIdx;
      let cleaned = false;

      const clearMarkers = () => {
        rowEls.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      };

      const onMove = (moveEv) => {
        if (cleaned || moveEv.pointerId !== ev.pointerId) return;
        clearMarkers();
        const y = moveEv.clientY;
        let computed = rowEls.length - 1;
        for (let i = 0; i < rowMids.length; i++) {
          if (y < rowMids[i]) {
            computed = i;
            if (i !== fromIdx && i !== fromIdx + 1) rowEls[i].classList.add('drop-before');
            insertIdx = i > fromIdx ? i - 1 : i;
            return;
          }
        }
        if (computed !== fromIdx) rowEls[computed].classList.add('drop-after');
        insertIdx = computed;
      };

      const abortDrag = () => {
        if (cleaned) return;
        cleaned = true;
        uiState.dragging = false;
        clearMarkers();
        sourceRow?.classList.remove('is-dragging');
        moveTarget.removeEventListener('pointermove', onMove);
        moveTarget.removeEventListener('pointerup', onUp);
        moveTarget.removeEventListener('pointercancel', onCancel);
        if (captured) handle.removeEventListener('lostpointercapture', onCancel);
        try {
          if (captured && handle.hasPointerCapture?.(ev.pointerId)) {
            handle.releasePointerCapture(ev.pointerId);
          }
        } catch {
          // ignore release errors
        }
        clearActivePointerDragCleanup(abortDrag);
      };

      const cleanup = () => {
        if (cleaned) return;
        abortDrag();
        flushDeferredDragUpdates();
      };

      const onCancel = (cancelEv) => {
        if (cleaned || (cancelEv?.pointerId !== undefined && cancelEv.pointerId !== ev.pointerId)) return;
        cleanup();
      };

      const onUp = async (upEv) => {
        if (cleaned || (upEv?.pointerId !== undefined && upEv.pointerId !== ev.pointerId)) return;
        const didMove = insertIdx !== fromIdx && insertIdx >= 0 && insertIdx < rowEls.length;
        if (didMove) {
          uiState.pendingToolResult = null;
          uiState.pendingRenderAfterDrag = false;
        }
        cleanup();
        if (!didMove || uiState.keyReordering) return;
        const startTab = uiState.tab;
        const startPool = uiState.selectedKeyPool;
        const orderedKeyIds = rowEls.map((r) => r.dataset.keyRowId);
        if (fromIdx >= orderedKeyIds.length || insertIdx >= orderedKeyIds.length) return;
        const [movedId] = orderedKeyIds.splice(fromIdx, 1);
        orderedKeyIds.splice(insertIdx, 0, movedId);
        uiState.keyReordering = true;
        uiState.inFlightMutations++;
        const epoch = bumpStateEpoch();
        const keysSeq = ++uiState.keysReqSeq;
        try {
          const res = await callTool('app_manage_keys', {
            providerId: startPool,
            action: 'reorder',
            orderedKeyIds,
          });
          if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
          uiState.pendingToolResult = null;
          uiState.data.keys = res.keys;
          showToast(tr('toastPrioritySaved'));
          finishKeyPoolRender(startTab, startPool);
        } catch (e) {
          if (epoch === uiState.stateEpoch && keysSeq === uiState.keysReqSeq) {
            showToast(e?.message || tr('actionFailed'));
            if (isConfigLockedError(e)) await syncActiveRunsAfterLockError(e);
          }
        } finally {
          uiState.inFlightMutations = Math.max(0, uiState.inFlightMutations - 1);
          uiState.keyReordering = false;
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
      };

      setActivePointerDragCleanup(abortDrag);
      moveTarget.addEventListener('pointermove', onMove);
      moveTarget.addEventListener('pointerup', onUp);
      moveTarget.addEventListener('pointercancel', onCancel);
      if (captured) handle.addEventListener('lostpointercapture', onCancel);
    });

    handle.addEventListener('keydown', async (ev) => {
      if (uiState.keyReordering || isConfigLockedByActiveRun() || (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown')) return;
      const listEl = byId('key-drag-list');
      if (!listEl) return;
      const rowEls = [...listEl.querySelectorAll('[data-key-row-id]')];
      const rawIdx = String(handle.dataset.keyDragIndex ?? '');
      if (!/^\d+$/u.test(rawIdx)) return;
      const idx = Number(rawIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= rowEls.length) return;
      const target = ev.key === 'ArrowUp' ? idx - 1 : idx + 1;
      if (target < 0 || target >= rowEls.length) return;
      ev.preventDefault();
      const startTab = uiState.tab;
      const startPool = uiState.selectedKeyPool;
      const orderedKeyIds = rowEls.map((r) => r.dataset.keyRowId);
      [orderedKeyIds[idx], orderedKeyIds[target]] = [orderedKeyIds[target], orderedKeyIds[idx]];
      uiState.keyReordering = true;
      uiState.inFlightMutations++;
      const epoch = bumpStateEpoch();
      const keysSeq = ++uiState.keysReqSeq;
      try {
        const res = await callTool('app_manage_keys', {
          providerId: startPool,
          action: 'reorder',
          orderedKeyIds,
        });
        if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
        uiState.pendingToolResult = null;
        uiState.data.keys = res.keys;
        showToast(tr('toastPrioritySaved'));
        const rendered = finishKeyPoolRender(startTab, startPool);
        if (rendered && uiState.tab === 'keys' && uiState.selectedKeyPool === startPool) {
          panelRoot.querySelector(`.key-drag-handle[data-key-drag-index="${target}"]`)?.focus();
        }
      } catch (e) {
        if (epoch === uiState.stateEpoch && keysSeq === uiState.keysReqSeq) {
          showToast(e?.message || tr('actionFailed'));
          if (isConfigLockedError(e)) await syncActiveRunsAfterLockError(e);
        }
      } finally {
        uiState.inFlightMutations = Math.max(0, uiState.inFlightMutations - 1);
        uiState.keyReordering = false;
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
    });
  });

  panelRoot.querySelectorAll('[data-key-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (uiState.keyReordering) return;
      const action = btn.dataset.keyAction;
      if (action === 'test' && uiState.keyTesting) return;
      const keyId = btn.dataset.keyId;
      const startTab = uiState.tab;
      const providerId = uiState.selectedKeyPool;
      if (action === 'test') {
        uiState.keyTesting = true;
        panelRoot.querySelectorAll('[data-key-action="test"]').forEach((b) => {
          if (b !== btn) b.disabled = true;
        });
      }
      try {
        await runMutation(
          btn,
          async (epoch) => {
            if (action === 'test') {
              const keysSeq = ++uiState.keysReqSeq;
              const prevText = typeof btn.textContent === 'string' ? btn.textContent : null;
              if (prevText !== null) btn.textContent = tr('testingKey');
              let res;
              try {
                res = await callTool('app_test_key', { providerId, keyId });
              } finally {
                if (prevText !== null && btn.isConnected !== false) btn.textContent = prevText;
              }
              if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
              uiState.data.keys = res.keys;
              if (res.config && !res.configWriteSkipped) uiState.data.config = res.config;
              if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
              if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
              if (res.ok) {
                if (res.skippedHttpProbe && res.cliReady === false && res.requiredCli) {
                  showToast(tr('toastKeyTestOkCliMissing', { ms: res.latencyMs || 0, cli: cliDisplayName(res.requiredCli) }));
                } else {
                  showToast(tr('toastKeyTestOk', { ms: res.latencyMs || 0 }));
                }
              } else {
                showToast(tr('toastKeyTestFail', { err: translateServerMessage(uiState.lang, res.error || tr('actionFailed')) }));
              }
            } else if (action === 'move_up' || action === 'move_down') {
              const keysSeq = ++uiState.keysReqSeq;
              const res = await callTool('app_manage_keys', {
                providerId,
                action: 'move',
                keyId,
                direction: action === 'move_up' ? 'up' : 'down',
              });
              if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
              uiState.data.keys = res.keys;
            } else if (action === 'toggle') {
              const keysSeq = ++uiState.keysReqSeq;
              const res = await callTool('app_manage_keys', {
                providerId,
                action: 'update',
                keyId,
                enabled: btn.dataset.enabled !== 'true',
              });
              if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
              uiState.data.keys = res.keys;
              if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
              if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
              showToast(tr('toastKeyUpdated'));
            } else if (action === 'reset') {
              const keysSeq = ++uiState.keysReqSeq;
              const res = await callTool('app_manage_keys', {
                providerId,
                action: 'update',
                keyId,
                resetState: true,
              });
              if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
              uiState.data.keys = res.keys;
              if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
              if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
              showToast(tr('toastKeyReset'));
            } else if (action === 'delete') {
              const keysSeq = ++uiState.keysReqSeq;
              const res = await callTool('app_manage_keys', { providerId, action: 'delete', keyId });
              if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
              uiState.data.keys = res.keys;
              if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
              if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
              showToast(tr('toastKeyDeleted'));
            }
            finishKeyPoolRender(startTab, providerId);
          },
          { configLockedAction: action !== 'test' },
        );
      } finally {
        if (action === 'test') {
          uiState.keyTesting = false;
          panelRoot.querySelectorAll('[data-key-action="test"]').forEach((b) => {
            if (b.isConnected) b.disabled = false;
          });
        }
      }
    });
  });
  }

  return { renderKeysTab, bindKeysTabEvents };
}
