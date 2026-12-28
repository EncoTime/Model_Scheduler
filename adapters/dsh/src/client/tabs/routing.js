export function createRoutingTab(ctx) {
  const {
    byId,
    domId,
    idAttrs,
    qs,
    qsa,
    GRIP_ICON_SVG,
    applyIncomingToolResult,
    bumpStateEpoch,
    callTool,
    clampPct,
    clampRoutingConcurrencies,
    clearActivePointerDragCleanup,
    countEligibleStageModelsUi,
    deferOrRenderForTabs,
    effortBadgeLabel,
    effortDisplayName,
    esc,
    fetchDshQuota,
    fetchAgyQuota,
    fetchColabQuota,
    fetchOpencodeQuota,
    fetchProviderQuotas,
    filterStaleIncomingCooldowns,
    flushDeferredDragUpdates,
    flushDeferredEditUpdates,
    formatMoney,
    formatQueryTime,
    formatQuotaGroupName,
    formatQuotaWindowI18n,
    formatResetCountdownI18n,
    formatSlotDisplayTitle,
    getRefreshCooldownMs,
    getSlotStatusBadge,
    isConfigLockedByActiveRun,
    isConfigLockedError,
    isEditingFormInput,
    isRunnerOptionDisabledUi,
    normalizeUiConcurrency,
    openExternalUrl,
    panelRoot,
    populateAddSlotDatalist,
    providerDisplayName,
    render,
    renderAfterMutation,
    renderEffortOptions,
    renderModelCombo,
    renderRefreshButtonMarkup,
    renderRunningLockBanner,
    runnerDisplayName,
    setActivePointerDragCleanup,
    showToast,
    syncActiveRunsAfterLockError,
    syncHeaderHealth,
    tr,
    translateServerMessage,
    uiState,
  } = ctx;

  function renderRoutingTab() {
    const { config, agyQuota, clis } = uiState.data;
    const configLocked = isConfigLockedByActiveRun();
    const agyInstalled = clis?.agy?.installed;
    const agyProvider = config.providers?.agy || {};
    const creditOverageActive = Boolean(
      agyProvider.agyAllowCreditOverages || agyQuota?.cliCreditsEnabled || agyQuota?.overageEnabled,
    );

    const reservePct = config.failover?.agyReservePercent ?? 5;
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
    } else if (
      agyQuota.authMode === 'gemini_api_key' ||
      (agyQuota.authMode === 'adc' && (!Array.isArray(agyQuota.groups) || agyQuota.groups.length === 0))
    ) {
      quotaBody = `<div class="notice"><span class="badge badge-info">${esc(tr('agyAuthGeminiApiKeyBadge'))}</span><span>${esc(tr('agyAuthGeminiApiKeyNote'))}</span></div>`;
    } else if (!agyQuota.ok) {
      quotaBody = `<div class="notice warn"><span>${esc(tr('quotaReadFailed', { error: translateServerMessage(uiState.lang, agyQuota.error) || tr('loginAgyFirst') }))}</span></div>`;
    } else if (!Array.isArray(agyQuota.groups) || agyQuota.groups.length === 0) {
      quotaBody = `<div class="muted">${esc(translateServerMessage(uiState.lang, agyQuota.error) || tr('noQuotaData'))}</div>`;
    } else {
      quotaBody = `<div class="quota-grid">${agyQuota.groups
        .filter((g) => g && typeof g === 'object')
        .map((g) => {
          const pct = g.minRemainingPercent ?? 0;
          const pctSafe = clampPct(pct);
          const badgeCls = pctSafe <= reservePct ? 'badge-err' : pctSafe <= 25 ? 'badge-warn' : 'badge-ok';
          const winRows = (Array.isArray(g.windows) ? g.windows : [])
            .filter((w) => w && typeof w === 'object')
            .map((w) => {
              const wPct = clampPct(w.remainingPercent);
              const wBarCls = wPct <= reservePct ? 'low' : wPct <= 25 ? 'warn' : '';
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
                <span class="badge ${badgeCls}">${pctSafe}%</span>
              </div>
              <div class="quota-windows">${winRows}</div>
            </div>`;
        })
        .join('')}</div>`;
    }

    const renderStageQueue = (stage, title) => {
      const routing = config.routing && typeof config.routing === 'object' ? config.routing : {};
      const slots = Array.isArray(routing[stage]) ? routing[stage] : [];
      const isDirectStage = stage === 'direct';
      const curMode = isDirectStage
        ? 'serial'
        : stage === 'plan'
          ? routing.planMode || 'serial'
          : routing.implementMode || 'serial';
      const modeOptions =
        isDirectStage
          ? ''
          : stage === 'plan'
            ? `<option value="serial" ${curMode === 'serial' ? 'selected' : ''}>${esc(tr('routingModeSerial'))}</option>
             <option value="parallel" ${curMode === 'parallel' ? 'selected' : ''}>${esc(tr('routingModeParallel'))}</option>
             <option value="race" ${curMode === 'race' ? 'selected' : ''}>${esc(tr('routingModeRace'))}</option>
             <option value="ensemble" ${curMode === 'ensemble' ? 'selected' : ''}>${esc(tr('routingModeEnsemble'))}</option>`
            : `<option value="serial" ${curMode === 'serial' ? 'selected' : ''}>${esc(tr('routingModeSerial'))}</option>
             <option value="parallel" ${curMode === 'parallel' ? 'selected' : ''}>${esc(tr('routingModeParallel'))}</option>`;
      const showConcurrencySelect =
        !isDirectStage &&
        ((stage === 'plan' && ['parallel', 'race', 'ensemble'].includes(curMode)) ||
          (stage === 'implement' && curMode === 'parallel'));
      const maxSelectable = isDirectStage ? 0 : Math.min(4, countEligibleStageModelsUi(stage, curMode));
      const savedConcurrency =
        stage === 'plan'
          ? routing.planConcurrency ?? routing.maxParallel ?? 2
          : routing.implementConcurrency ?? routing.maxParallel ?? 2;
      let concurrencyHtml = '';
      if (showConcurrencySelect && maxSelectable >= 2) {
        const selectedVal = Math.min(normalizeUiConcurrency(savedConcurrency, 2), maxSelectable);
        const optionKey = curMode === 'parallel' ? 'routingMaxParallelOption' : 'routingModelCountOption';
        const options = [];
        for (let n = 2; n <= maxSelectable; n++) {
          options.push(
            `<option value="${n}" ${selectedVal === n ? 'selected' : ''}>${esc(tr(optionKey, { n }))}</option>`,
          );
        }
        concurrencyHtml = `<select data-stage-concurrency="${stage}" aria-label="${esc(tr('routingConcurrencySelectLabel'))}"${uiState.routingSaving || configLocked ? ' disabled' : ''}>${options.join('')}</select>`;
      }
      const dragHint = tr('dragHint');
      const rows =
        slots.length === 0
          ? `<div class="muted">${esc(tr('queueEmpty'))}</div>`
          : slots
              .map((slot, idx) => {
                if (!slot || typeof slot !== 'object') return '';
                const provName = providerDisplayName(slot.providerId);
                const provObj =
                  config.providers && Object.hasOwn(config.providers, slot.providerId)
                    ? config.providers[slot.providerId]
                    : null;
                const isSub = provObj?.kind === 'subscription';
                const isAgy = provObj?.cli === 'agy';
                const displayTitle = formatSlotDisplayTitle(slot, provName);
                const showProvBadge = provName && provName.toLowerCase() !== displayTitle.toLowerCase();
                const isEditing = !configLocked && Boolean(slot.id) && uiState.editingSlot?.stage === stage && uiState.editingSlot?.slotId === slot.id;
                if (isEditing) {
                  const rawRunner = slot.runner || 'auto';
                  const curRunner = isRunnerOptionDisabledUi(provObj, rawRunner) ? 'auto' : rawRunner;
                  const curEffort = isAgy ? '' : slot.effort || '';
                  return `
            <div class="slot-row slot-row-stack" data-slot-stage="${stage}" data-slot-index="${idx}">
              <div class="inline-form">
                <div class="field">
                  <label>${esc(tr('slotDisplayName'))}</label>
                  <input type="text" class="edit-slot-label" value="${esc(displayTitle)}" placeholder="${esc(tr('slotDisplayPlaceholder'))}" />
                </div>
                <div class="field field-model">
                  <label>${esc(tr('slotModelId'))}</label>
                  ${renderModelCombo({ inputClass: 'edit-slot-model', providerId: slot.providerId, value: slot.model || '', placeholder: tr('slotModelPlaceholder') })}
                </div>
                ${
                  isDirectStage
                    ? ''
                    : `<div class="field field-compact">
                  <label>${esc(tr('slotRunner'))}</label>
                  <select class="edit-slot-runner" ${isSub && provObj?.cli !== 'opencode' && provObj?.cli !== 'dsh' ? 'disabled' : ''}>
                    <option value="auto" ${curRunner === 'auto' ? 'selected' : ''}>${esc(tr('runnerAuto'))}</option>
                    ${stage === 'plan' ? `<option value="http" ${curRunner === 'http' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'http') ? 'disabled' : ''}>${esc(tr('runnerHttp'))}</option>` : ''}
                    <option value="codex" ${curRunner === 'codex' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'codex') ? 'disabled' : ''}>Codex</option>
                    <option value="claude" ${curRunner === 'claude' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'claude') ? 'disabled' : ''}>Claude</option>
                    <option value="dsh" ${curRunner === 'dsh' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'dsh') ? 'disabled' : ''}>DeepSeek Harness</option>
                    <option value="opencode" ${curRunner === 'opencode' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'opencode') ? 'disabled' : ''}>OpenCode</option>
                  </select>
                </div>`
                }
                ${
                  isAgy
                    ? ''
                    : `<div class="field field-compact">
                  <label>${esc(tr('slotEffort'))}</label>
                  <select class="edit-slot-effort">
                    ${renderEffortOptions(curEffort)}
                  </select>
                </div>`
                }
                <div class="slot-actions">
                  <button type="button" class="btn btn-primary btn-sm" data-save-slot-edit="${stage}:${esc(slot.id)}">${esc(tr('save'))}</button>
                  <button type="button" class="btn btn-ghost btn-sm" data-cancel-slot-edit="1">${esc(tr('cancel'))}</button>
                </div>
              </div>
            </div>`;
                }
                const effortBadge =
                  !isAgy && slot.effort
                    ? `<span class="badge badge-muted" title="${esc(tr('effortMetaLabel', { level: effortDisplayName(slot.effort) }))}">${esc(effortBadgeLabel(slot.effort))}</span>`
                    : '';
                const extraMetaParts = [
                  slot.quotaGroup,
                  !isDirectStage && slot.runner && slot.runner !== 'auto' ? runnerDisplayName(slot.runner) : '',
                ].filter(Boolean);
                const metaTitle = extraMetaParts.length > 0 ? [slot.model, ...extraMetaParts].filter(Boolean).join(' · ') : '';
                const metaTitleAttr = metaTitle ? ` title="${esc(metaTitle)}"` : '';
                const slotStatus = getSlotStatusBadge(slot, stage);
                const rankState = slotStatus && typeof slotStatus === 'object' ? slotStatus.state : '';
                const rankTitle = slotStatus && typeof slotStatus === 'object' ? slotStatus.title : '';
                const statusHtml = slotStatus && typeof slotStatus === 'object' ? slotStatus.html : String(slotStatus || '');
                const rankCls = rankState === 'ok' ? ' rank-ok' : rankState === 'err' ? ' rank-err' : '';
                const rankAttr = rankTitle ? ` title="${esc(rankTitle)}" aria-label="${esc(rankTitle)}"` : '';
                return `
            <div class="slot-row ${slot.enabled ? '' : 'disabled'}" data-slot-stage="${stage}" data-slot-index="${idx}">
              <div class="slot-main">
                <button type="button" class="drag-handle" data-drag-stage="${stage}" data-drag-index="${idx}" title="${esc(dragHint)}" aria-label="${esc(dragHint)}"${configLocked ? ' disabled' : ''}>${GRIP_ICON_SVG}</button>
                <span class="rank-num${rankCls}"${rankAttr}>#${idx + 1}</span>
                <div class="slot-info">
                  <div class="slot-title">
                    <span>${esc(displayTitle)}</span>
                    ${showProvBadge ? `<span class="badge badge-info">${esc(provName)}</span>` : ''}
                    ${statusHtml}
                  </div>
                  <div class="slot-meta"${metaTitleAttr}>${slot.model ? `<span>${esc(slot.model)}</span>` : ''}${effortBadge}</div>
                </div>
              </div>
              <div class="slot-actions">
                <button type="button" class="btn btn-sm" data-edit-slot="${stage}:${esc(slot.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('edit'))}</button>
                <button type="button" class="btn btn-sm" data-toggle-slot="${stage}:${idx}"${configLocked ? ' disabled' : ''}>${esc(slot.enabled ? tr('disable') : tr('enable'))}</button>
                <button type="button" class="btn btn-sm btn-danger" data-del-slot="${stage}:${idx}"${configLocked ? ' disabled' : ''}>${esc(tr('remove'))}</button>
              </div>
            </div>`;
              })
              .join('');

      const providerOpts = Object.values(config.providers || {})
        .filter((p) => p && typeof p === 'object' && (!isDirectStage || p.cli !== 'agy'))
        .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
        .join('');
      const defaultAddProviderId =
        Object.values(config.providers || {}).find((p) => p && typeof p === 'object' && (!isDirectStage || p.cli !== 'agy'))?.id || '';

      return `
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">${esc(title)}</h2>
            <div class="stage-mode-controls">
              ${
                isDirectStage
                  ? `<span class="badge badge-info">${esc(tr('workflowBadgeOff'))}</span>`
                  : `<select data-stage-mode="${stage}" aria-label="${esc(tr('routingModeSelectLabel'))}"${uiState.routingSaving || configLocked ? ' disabled' : ''}>${modeOptions}</select>
                     ${concurrencyHtml}`
              }
            </div>
          </div>
          <p class="stage-mode-hint">${esc(
            isDirectStage
              ? tr('directQueueHint')
              : stage === 'plan'
                ? curMode === 'parallel'
                  ? tr('routingModeHintPlanParallel')
                  : curMode === 'race'
                    ? tr('routingModeHintPlanRace')
                    : curMode === 'ensemble'
                      ? tr('routingModeHintPlanEnsemble')
                      : tr('routingModeHintPlanSerial')
                : curMode === 'parallel'
                  ? tr('routingModeHintImplParallel')
                  : tr('routingModeHintImplSerial')
          )}</p>
          <div class="row-list" data-stage-list="${stage}">${rows}</div>
          <details data-details-id="add-slot-${stage}">
            <summary>${esc(tr('addSlot'))}</summary>
            <div class="inline-form mt-3" data-add-slot-form="${stage}">
              <div class="field">
                <label>${esc(tr('slotProvider'))}</label>
                <select class="add-slot-provider" data-stage="${stage}"${configLocked ? ' disabled' : ''}>${providerOpts}</select>
              </div>
              <div class="field field-model">
                <label>${esc(tr('slotModelId'))}</label>
                ${renderModelCombo({ inputClass: 'add-slot-model', providerId: defaultAddProviderId, value: '', placeholder: tr('slotModelPlaceholder'), disabled: configLocked })}
              </div>
              <div class="field">
                <label>${esc(tr('slotDisplayName'))}</label>
                <input type="text" class="add-slot-label" placeholder="${esc(tr('slotDisplayPlaceholder'))}"${configLocked ? ' disabled' : ''} />
              </div>
              ${
                isDirectStage
                  ? ''
                  : `<div class="field field-compact">
                <label>${esc(tr('slotRunner'))}</label>
                <select class="add-slot-runner" data-stage="${stage}"${configLocked ? ' disabled' : ''}>
                  <option value="auto" selected>${esc(tr('runnerAuto'))}</option>
                  ${stage === 'plan' ? `<option value="http">${esc(tr('runnerHttp'))}</option>` : ''}
                  <option value="codex">Codex</option>
                  <option value="claude">Claude</option>
                  <option value="dsh">DeepSeek Harness</option>
                  <option value="opencode">OpenCode</option>
                </select>
              </div>`
              }
              <div class="field field-compact add-slot-effort-field" data-stage="${stage}">
                <label>${esc(tr('slotEffort'))}</label>
                <select class="add-slot-effort" data-stage="${stage}"${configLocked ? ' disabled' : ''}>
                  ${renderEffortOptions('')}
                </select>
              </div>
              <button type="button" class="btn btn-primary" data-add-slot-btn="${stage}"${configLocked ? ' disabled' : ''}>${esc(tr('slotJoin'))}</button>
            </div>
          </details>
        </section>`;
    };

    const f = config.failover || {};
    const quotaTime = formatQueryTime(agyQuota?.fetchedAt);

    const paygProviders = Object.values(config.providers || {}).filter((p) => p && p.kind === 'payg' && p.enabled);
    const providerQuotas = uiState.data.providerQuotas || {};
    let providerQuotaCard = '';
    if (paygProviders.length > 0) {
      const pqBoxes = paygProviders
        .map((p) => {
          const q = Object.hasOwn(providerQuotas, p.id) ? providerQuotas[p.id] : null;
          const keyList =
            uiState.data.keys && Object.hasOwn(uiState.data.keys, p.id) && Array.isArray(uiState.data.keys[p.id])
              ? uiState.data.keys[p.id].filter((k) => k && typeof k === 'object')
              : [];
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
                    : translateServerMessage(uiState.lang, q.error) || tr('balanceQueryFailed');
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
          const hasNum = (v) => typeof v === 'number' && Number.isFinite(v);
          const badgeText = s.unlimited
            ? tr('balanceUnlimited')
            : hasNum(s.remaining)
              ? formatMoney(s.remaining, s.currency)
              : hasNum(s.used)
                ? tr('balanceUsedOnly', { used: formatMoney(s.used, s.currency) })
                : tr('ready');
          const pct = hasNum(s.remainingPercent) ? clampPct(s.remainingPercent) : null;
          const barCls = pct !== null ? (pct <= reservePct ? 'low' : pct <= 25 ? 'warn' : '') : '';
          const badgeCls = pct !== null && pct <= reservePct ? 'badge-err' : pct !== null && pct <= 25 ? 'badge-warn' : 'badge-ok';
          const subText =
            hasNum(s.used) && hasNum(s.total)
              ? tr('balanceUsedOfTotal', { used: formatMoney(s.used, s.currency), total: formatMoney(s.total, s.currency) })
              : hasNum(s.used)
                ? tr('balanceUsedOnly', { used: formatMoney(s.used, s.currency) })
                : hasNum(s.remaining)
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
        const rec = Object.hasOwn(providerQuotas, p.id) ? providerQuotas[p.id] : null;
        if (!rec || rec.errorCode === 'no_key' || !rec.checkedAt) return acc;
        const tMs = Date.parse(rec.checkedAt);
        return Number.isFinite(tMs) && tMs > acc ? tMs : acc;
      }, 0);
      const pqTime = latestPqMs > 0 ? formatQueryTime(latestPqMs) : '';

      providerQuotaCard = `
        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('providerQuotasTitle'))}</h2>
              ${pqTime ? `<span class="muted">${esc(pqTime)}</span>` : ''}
            </div>
            ${renderRefreshButtonMarkup({ id: 'btn-refresh-provider-quotas', key: 'providers' })}
          </div>
          <div class="quota-grid">${pqBoxes}</div>
        </section>`;
    }

    const opencodeProviders = Object.values(config.providers || {}).filter((p) => p && p.cli === 'opencode' && p.enabled);
    const opencodeQuota = uiState.data.opencodeQuota || null;
    let opencodeQuotaCard = '';
    if (opencodeProviders.length > 0) {
      const ocKeys = opencodeProviders.flatMap((p) =>
        uiState.data.keys && Object.hasOwn(uiState.data.keys, p.id) && Array.isArray(uiState.data.keys[p.id])
          ? uiState.data.keys[p.id].filter((k) => k && typeof k === 'object')
          : [],
      );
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
              : translateServerMessage(uiState.lang, opencodeQuota.error) || tr('balanceQueryFailed');
        ocBody = `<div class="notice warn"><span>${esc(errMsg)}</span></div>`;
      } else {
        const winLabel = (id) =>
          id === 'rolling' ? tr('opencodeWinRolling') : id === 'weekly' ? tr('opencodeWinWeekly') : tr('opencodeWinMonthly');
        const winBoxes = (Array.isArray(opencodeQuota.windows) ? opencodeQuota.windows : [])
          .filter((w) => w && typeof w === 'object')
          .map((w) => {
            const pct = clampPct(w.remainingPercent);
            const barCls = pct <= reservePct ? 'low' : pct <= 25 ? 'warn' : '';
            const badgeCls = pct <= reservePct ? 'badge-err' : pct <= 25 ? 'badge-warn' : 'badge-ok';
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
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('opencodeQuotaTitle'))}</h2>
              ${ocTime ? `<span class="muted">${esc(ocTime)}</span>` : ''}
            </div>
            ${renderRefreshButtonMarkup({ id: 'btn-refresh-opencode-quota', key: 'opencode', unavailable: ocKeys.length === 0 })}
          </div>
          ${ocBody}
        </section>`;
    }

    const colabMonitorCfg = config.colabMonitor || { enabled: false, authMode: 'oauth2', lowBalanceThreshold: 0 };
    const colabQuota = uiState.data.colabQuota || null;
    let colabQuotaCard = '';
    if (colabMonitorCfg.enabled) {
      const colabInstalled = Boolean(clis?.colab?.installed);
      const colabTime = formatQueryTime(colabQuota?.fetchedAt);
      const authMode = colabMonitorCfg.authMode === 'adc' ? 'adc' : 'oauth2';
      const lowBalThreshold = Number(colabMonitorCfg.lowBalanceThreshold) || 0;
      const isLowBal = Boolean(
        colabQuota?.ok &&
          typeof colabQuota.balance === 'number' &&
          lowBalThreshold > 0 &&
          colabQuota.balance <= lowBalThreshold,
      );
      const loginCmd =
        authMode === 'adc'
          ? 'gcloud auth application-default login --scopes="openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory"'
          : (() => {
              const rawPath = String(clis?.colab?.displayPath || clis?.colab?.executable || '').trim();
              if (!rawPath || clis?.colab?.inPath !== false) return 'colab usage';
              if (/^[a-zA-Z]:[\\/]/u.test(rawPath)) return `& "${rawPath.replace(/"/gu, '`"')}" usage`;
              return /^[A-Za-z0-9_./-]+$/u.test(rawPath) ? `${rawPath} usage` : `'${rawPath.replace(/'/gu, "'\\''")}' usage`;
            })();
      let colabBody = '';
      if (!colabInstalled) {
        colabBody = `
          <div class="notice">
            <span>${esc(tr('colabCliMissing'))}</span>
            <button type="button" class="btn btn-sm" data-goto-tab="clis">${esc(tr('gotoInstall'))}</button>
          </div>`;
      } else if (uiState.colabQuotaLoading && !colabQuota) {
        colabBody = `<div class="muted">${esc(tr('loadingQuota'))}</div>`;
      } else if (!colabQuota) {
        colabBody = `<div class="muted">${esc(tr('clickRefreshQuota'))}</div>`;
      } else if (!colabQuota.ok) {
        if (colabQuota.errorCode === 'not_logged_in') {
          colabBody = `
            <div class="notice warn notice-stack">
              <span>${esc(tr('colabNotLoggedIn'))}</span>
              <div class="cmd-row">
                <code class="mono cmd-code">${esc(loginCmd)}</code>
                <button type="button" class="btn btn-sm" data-copy-cli-cmd="${esc(loginCmd)}" data-colab-login-cmd="1">${esc(tr('copyCommand'))}</button>
              </div>
            </div>`;
        } else {
          const errMsg =
            colabQuota.errorCode === 'auth_failed'
              ? tr('colabAuthFailed')
              : colabQuota.errorCode === 'keyring_error'
                ? tr('colabKeyringError')
                : translateServerMessage(uiState.lang, colabQuota.error) || tr('balanceQueryFailed');
          colabBody = `<div class="notice warn"><span>${esc(errMsg)}</span></div>`;
        }
      } else {
        const bal = typeof colabQuota.balance === 'number' && Number.isFinite(colabQuota.balance) ? colabQuota.balance : 0;
        const rate = typeof colabQuota.rateHourly === 'number' && Number.isFinite(colabQuota.rateHourly) ? colabQuota.rateHourly : 0;
        const count =
          typeof colabQuota.assignmentsCount === 'number' && Number.isInteger(colabQuota.assignmentsCount)
            ? colabQuota.assignmentsCount
            : 0;
        const estHrs =
          typeof colabQuota.estimatedHoursRemaining === 'number' && Number.isFinite(colabQuota.estimatedHoursRemaining)
            ? colabQuota.estimatedHoursRemaining
            : null;
        const balBadgeCls = bal <= 0 ? 'badge-err' : isLowBal ? 'badge-warn' : 'badge-ok';
        const activeBadgeCls = count > 0 ? 'badge-info' : 'badge-muted';
        const rateSub = estHrs !== null ? tr('colabEstHours', { hours: estHrs.toFixed(1) }) : tr('colabNoConsumption');
        colabBody = `
          <div class="quota-grid">
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(tr('colabMetricBalance'))}</strong>
                <span class="badge ${balBadgeCls}">${esc(bal.toFixed(2))} CU</span>
              </div>
            </div>
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(tr('colabMetricRate'))}</strong>
                <span class="badge badge-muted">${esc(rate.toFixed(2))} CU/hr</span>
              </div>
              <div class="muted">${esc(rateSub)}</div>
            </div>
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(tr('colabMetricActive'))}</strong>
                <span class="badge ${activeBadgeCls}">${esc(String(count))}</span>
              </div>
            </div>
          </div>`;
      }

      colabQuotaCard = `
        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('colabQuotaTitle'))}</h2>
              ${isLowBal ? `<span class="badge badge-warn">${esc(tr('colabLowBalanceBadge'))}</span>` : ''}
              ${colabTime ? `<span class="muted">${esc(colabTime)}</span>` : ''}
            </div>
            <div class="slot-actions">
              <button type="button" class="btn btn-sm" data-goto-tab="colab">${esc(tr('colabManageRuntimes'))}</button>
              ${renderRefreshButtonMarkup({ id: 'btn-refresh-colab-quota', key: 'colab', unavailable: !colabInstalled })}
            </div>
          </div>
          ${colabBody}
        </section>`;
    }

    const dshQuota = uiState.data.dshQuota || null;
    const dshTime = formatQueryTime(dshQuota?.fetchedAt);
    const dshLinks = dshQuota?.links && typeof dshQuota.links === 'object' ? dshQuota.links : {};
    const dshUsageUrl =
      typeof dshLinks.usageUrl === 'string' && /^https?:\/\//iu.test(dshLinks.usageUrl) ? dshLinks.usageUrl : '';
    const dshTopUpUrl =
      typeof dshLinks.topUpUrl === 'string' && /^https?:\/\//iu.test(dshLinks.topUpUrl) ? dshLinks.topUpUrl : '';

    let dshStatusBadge = '';
    if (dshQuota?.ok) {
      dshStatusBadge =
        dshQuota.authMode === 'api_key'
          ? `<span class="badge badge-info">${esc(tr('dshApiKeyModeBadge'))}</span>`
          : `<span class="badge badge-ok">${esc(tr('dshSignedInBadge'))}</span>`;
    } else if (dshQuota?.errorCode === 'not_signed_in') {
      dshStatusBadge = `<span class="badge badge-warn">${esc(tr('dshNotSignedInBadge'))}</span>`;
    }

    let dshBody = '';
    if (uiState.dshQuotaLoading && !dshQuota) {
      dshBody = `<div class="muted">${esc(tr('loadingQuota'))}</div>`;
    } else if (!dshQuota) {
      dshBody = `<div class="muted">${esc(tr('clickRefreshQuota'))}</div>`;
    } else if (dshQuota.errorCode === 'not_signed_in') {
      dshBody = `<div class="notice warn"><span>${esc(tr('dshNotSignedIn'))}</span></div>`;
    } else if (dshQuota.errorCode === 'service_unavailable') {
      dshBody = `<div class="muted">${esc(tr('dshServiceUnavailable'))}</div>`;
    } else if (!dshQuota.ok) {
      dshBody = `<div class="notice warn"><span>${esc(translateServerMessage(uiState.lang, dshQuota.error) || tr('balanceQueryFailed'))}</span></div>`;
    } else {
      const accountName = dshQuota.profile?.name || '';
      const accountContact = dshQuota.profile?.contact || '';
      const isApiKeyMode = dshQuota.authMode === 'api_key';
      const accountPrimary = isApiKeyMode
        ? tr('dshApiKeyModeBadge')
        : accountName || accountContact || tr('dshSignedInBadge');
      const accountSub = isApiKeyMode
        ? tr('dshApiKeyAccountNote')
        : accountName && accountContact
          ? accountContact
          : '';
      const accountBox = `
        <div class="quota-box">
          <div class="card-header">
            <strong>${esc(tr('dshAccountLabel'))}</strong>
            <span class="badge ${isApiKeyMode ? 'badge-info' : 'badge-ok'}">${esc(accountPrimary)}</span>
          </div>
          ${accountSub ? `<div class="muted">${esc(accountSub)}</div>` : ''}
        </div>`;

      const wallets = Array.isArray(dshQuota.wallets) ? dshQuota.wallets.filter((w) => w && typeof w === 'object') : [];
      const walletBoxes =
        wallets.length === 0
          ? `<div class="quota-box">
              <div class="card-header">
                <strong>${esc(tr('dshBalanceWalletTitle', { currency: 'CNY' }))}</strong>
                <span class="badge badge-muted">${esc(tr('dshBalanceEmpty'))}</span>
              </div>
            </div>`
          : wallets
              .map((w) => {
                const total = typeof w.total === 'number' && Number.isFinite(w.total) ? w.total : 0;
                const toppedUp = typeof w.toppedUp === 'number' && Number.isFinite(w.toppedUp) ? w.toppedUp : 0;
                const granted = typeof w.granted === 'number' && Number.isFinite(w.granted) ? w.granted : 0;
                const currency = String(w.currency || 'CNY').toUpperCase();
                const badgeCls =
                  total <= 0
                    ? 'badge-err'
                    : (currency === 'CNY' && total < 10) || (currency === 'USD' && total < 2)
                      ? 'badge-warn'
                      : 'badge-ok';
                const breakdown =
                  granted > 0
                    ? tr('dshBalanceBreakdown', {
                        toppedUp: formatMoney(toppedUp, currency),
                        granted: formatMoney(granted, currency),
                      })
                    : tr('dshBalanceToppedUpOnly', {
                        toppedUp: formatMoney(toppedUp, currency),
                      });
                return `
                  <div class="quota-box">
                    <div class="card-header">
                      <strong>${esc(tr('dshBalanceWalletTitle', { currency }))}</strong>
                      <span class="badge ${badgeCls}">${esc(formatMoney(total, currency))}</span>
                    </div>
                    <div class="muted">${esc(breakdown)}</div>
                  </div>`;
              })
              .join('');

      dshBody = `<div class="quota-grid">${accountBox}${walletBoxes}</div>`;
    }

    const dshQuotaCard = `
      <section class="card" ${idAttrs('dsh-quota-card')}>
        <div class="card-header">
          <div class="card-title-row">
            <h2 class="card-title">${esc(tr('dshQuotaTitle'))}</h2>
            ${dshStatusBadge}
            ${dshTime ? `<span class="muted">${esc(dshTime)}</span>` : ''}
          </div>
          <div class="slot-actions">
            ${dshQuota?.ok && dshUsageUrl ? `<button type="button" class="btn btn-sm btn-ghost" data-open-ext="${esc(dshUsageUrl)}">${esc(tr('dshUsageBtn'))}</button>` : ''}
            ${dshQuota?.ok && dshTopUpUrl ? `<button type="button" class="btn btn-sm btn-ghost" data-open-ext="${esc(dshTopUpUrl)}">${esc(tr('dshTopUpBtn'))}</button>` : ''}
            ${renderRefreshButtonMarkup({ id: 'btn-refresh-dsh-quota', key: 'dsh' })}
          </div>
        </div>
        ${dshBody}
      </section>`;

    const showAgyQuotaCard = Boolean(agyInstalled || config.providers?.agy?.enabled);
    const agyQuotaCard = showAgyQuotaCard ? `
      <section class="card">
        <div class="card-header">
          <div class="card-title-row">
            <h2 class="card-title">${esc(tr('agyQuotaTitle'))}</h2>
            ${creditOverageActive ? `<span class="badge badge-info">${esc(tr('agyCreditOverageActiveBadge'))}</span>` : ''}
            ${quotaTime ? `<span class="muted">${esc(quotaTime)}</span>` : ''}
          </div>
          ${renderRefreshButtonMarkup({ id: 'btn-refresh-quota', key: 'agy', unavailable: !agyInstalled })}
        </div>
        ${quotaBody}
      </section>` : '';

    const workflowEnabled = config.routing?.workflowEnabled !== false;
    const workflowToggleCard = `
      <section class="card workflow-mode-card" ${idAttrs('workflow-mode-card')}>
        <div class="card-header">
          <div class="card-title-row">
            <h2 class="card-title">${esc(tr('workflowToggleTitle'))}</h2>
            <span class="badge ${workflowEnabled ? 'badge-ok' : 'badge-info'}">${esc(workflowEnabled ? tr('workflowBadgeOn') : tr('workflowBadgeOff'))}</span>
          </div>
          <label class="brew-switch-wrap">
            <input ${idAttrs('toggle-workflow-enabled')} type="checkbox" switch role="switch" ${workflowEnabled ? 'checked' : ''}${uiState.routingSaving || configLocked ? ' disabled' : ''} />
          </label>
        </div>
        <p class="stage-mode-hint">${esc(workflowEnabled ? tr('workflowToggleDescOn') : tr('workflowToggleDescOff'))}</p>
      </section>`;

    const queuesSection = workflowEnabled
      ? `<div class="grid-2">
          ${renderStageQueue('plan', tr('stagePlan'))}
          ${renderStageQueue('implement', tr('stageImplement'))}
        </div>`
      : renderStageQueue('direct', tr('stageDirect'));

    return `
      ${renderRunningLockBanner()}
      ${dshQuotaCard}

      ${agyQuotaCard}

      ${opencodeQuotaCard}

      ${providerQuotaCard}

      ${colabQuotaCard}

      ${workflowToggleCard}

      ${queuesSection}

      <section class="card">
        <details data-details-${idAttrs("failover-params")}>
          <summary>${esc(tr('failoverSummary'))}</summary>
          <div class="form-grid mt-3">
            ${showAgyQuotaCard ? `<div class="field">
              <label>${esc(tr('foReserve'))}</label>
              <input type="number" ${idAttrs("fo-reserve")} min="0" max="50" value="${esc(f.agyReservePercent)}"${configLocked ? ' disabled' : ''} />
            </div>` : ''}
            <div class="field">
              <label>${esc(tr('foCache'))}</label>
              <input type="number" ${idAttrs("fo-cache")} min="30" max="3600" value="${esc(f.agyUsageCacheSec)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <label>${esc(tr('fo429'))}</label>
              <input type="number" ${idAttrs("fo-429")} min="5" max="3600" value="${esc(f.rateLimitCooldownSec)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <label>${esc(tr('fo5xx'))}</label>
              <input type="number" ${idAttrs("fo-5xx")} min="5" max="1800" value="${esc(f.networkCooldownSec)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <label>${esc(tr('foSwitches'))}</label>
              <input type="number" ${idAttrs("fo-switches")} min="1" max="10" value="${esc(f.maxProviderSwitches)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <label>${esc(tr('foKeyRetries'))}</label>
              <input type="number" ${idAttrs("fo-key-retries")} min="1" max="10" value="${esc(f.maxKeyRetriesPerProvider)}"${configLocked ? ' disabled' : ''} />
            </div>
          </div>
          <div class="inline-form mt-3">
            <button type="button" class="btn btn-primary" ${idAttrs("btn-save-failover")}${configLocked ? ' disabled' : ''}>${esc(tr('save'))}</button>
          </div>
        </details>
      </section>`;
  }


  function bindRoutingTabEvents() {
  // ---- TAB 1 EVENTS ----
  byId('btn-refresh-dsh-quota')?.addEventListener('click', () => {
    if (uiState.dshQuotaLoading) return;
    if (getRefreshCooldownMs('dsh') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    fetchDshQuota({ forceRefresh: true, silent: false });
  });
  panelRoot.querySelectorAll('[data-open-ext]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.openExt;
      if (url && typeof openExternalUrl === 'function') openExternalUrl(url);
    });
  });
  const refreshQuotaBtn = byId('btn-refresh-quota');
  if (refreshQuotaBtn) {
    refreshQuotaBtn.addEventListener('click', () => {
      if (uiState.quotaLoading) return;
      if (getRefreshCooldownMs('agy') > 0) {
        showToast(tr('toastRefreshCooldown'));
        return;
      }
      fetchAgyQuota({ forceRefresh: true, silent: false });
    });
  }
  byId('btn-refresh-opencode-quota')?.addEventListener('click', () => {
    if (uiState.opencodeQuotaLoading) return;
    if (getRefreshCooldownMs('opencode') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    fetchOpencodeQuota({ forceRefresh: true, silent: false });
  });
  byId('btn-refresh-colab-quota')?.addEventListener('click', () => {
    if (uiState.colabQuotaLoading) return;
    if (getRefreshCooldownMs('colab') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    fetchColabQuota({ forceRefresh: true, silent: false });
  });
  byId('btn-refresh-provider-quotas')?.addEventListener('click', () => {
    if (uiState.providerQuotaLoading) return;
    if (getRefreshCooldownMs('providers') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    fetchProviderQuotas({ forceRefresh: true, silent: false });
  });
  byId('btn-check-pool-balance')?.addEventListener('click', () => {
    if (uiState.providerQuotaLoading) return;
    if (getRefreshCooldownMs('providers') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    fetchProviderQuotas({ providerId: uiState.selectedKeyPool, forceRefresh: true, silent: false });
  });

  for (const stage of ['plan', 'implement', 'direct']) {
    const sel = panelRoot.querySelector(`.add-slot-provider[data-stage="${stage}"]`);
    if (sel) {
      populateAddSlotDatalist(stage, sel.value);
      sel.addEventListener('change', () => populateAddSlotDatalist(stage, sel.value));
    }
  }

  byId('toggle-workflow-enabled')?.addEventListener('change', async (ev) => {
    const toggleEl = ev.currentTarget;
    const nextEnabled = Boolean(toggleEl.checked);
    const ok = await saveRoutingLocked(
      { routing: { workflowEnabled: nextEnabled } },
      nextEnabled ? 'toastWorkflowEnabled' : 'toastWorkflowDisabled',
      toggleEl,
    );
    if (!ok && toggleEl.isConnected) {
      toggleEl.checked = !nextEnabled;
    }
  });

  const saveRoutingLocked = async (payload, toastKey = 'toastPrioritySaved', triggerBtn = null) => {
    if (uiState.routingSaving) return false;
    const startTab = uiState.tab;
    uiState.routingSaving = true;
    const epoch = bumpStateEpoch();
    uiState.pendingToolResult = null;
    uiState.pendingRenderAfterEdit = false;
    uiState.inFlightMutations++;
    if (triggerBtn) triggerBtn.disabled = true;
    const lockedSelects = [...panelRoot.querySelectorAll('[data-stage-mode], [data-stage-concurrency]')];
    lockedSelects.forEach((s) => {
      s.disabled = true;
    });
    try {
      const args = payload && (payload.routing || payload.failover) ? payload : { routing: payload };
      const res = await callTool('app_save_routing', args);
      if (epoch !== uiState.stateEpoch) return false;
      uiState.pendingToolResult = null;
      uiState.data.config = res.config;
      if (args.routing) uiState.editingSlot = null;
      uiState.routingSaving = false;
      showToast(tr(toastKey));
      renderAfterMutation(startTab, { preserveView: false });
      return true;
    } catch (e) {
      if (epoch !== uiState.stateEpoch) return false;
      showToast(e?.message || tr('actionFailed'));
      if (isConfigLockedError(e)) await syncActiveRunsAfterLockError(e);
      return false;
    } finally {
      uiState.inFlightMutations = Math.max(0, uiState.inFlightMutations - 1);
      uiState.routingSaving = false;
      const lockedByRun = isConfigLockedByActiveRun();
      if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = lockedByRun;
      panelRoot.querySelectorAll('[data-stage-mode], [data-stage-concurrency]').forEach((s) => {
        s.disabled = lockedByRun;
      });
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

  panelRoot.querySelectorAll('[data-stage-mode]').forEach((sel) => {
    sel.addEventListener('change', async (ev) => {
      const stage = sel.dataset.stageMode;
      const currentRouting =
        uiState.data.config.routing && typeof uiState.data.config.routing === 'object'
          ? uiState.data.config.routing
          : {};
      const savedMode =
        stage === 'plan' ? currentRouting.planMode || 'serial' : currentRouting.implementMode || 'serial';
      const nextMode = sel.value;
      const patch = {};
      if (stage === 'plan') {
        patch.planMode = nextMode;
        const maxSelectable = Math.max(2, Math.min(4, countEligibleStageModelsUi('plan', nextMode, currentRouting)));
        const curConc = normalizeUiConcurrency(currentRouting.planConcurrency ?? currentRouting.maxParallel, 2);
        patch.planConcurrency = Math.min(maxSelectable, Math.max(2, curConc));
      } else if (stage === 'implement') {
        patch.implementMode = nextMode;
        const maxSelectable = Math.max(2, Math.min(4, countEligibleStageModelsUi('implement', nextMode, currentRouting)));
        const curConc = normalizeUiConcurrency(currentRouting.implementConcurrency ?? currentRouting.maxParallel, 2);
        patch.implementConcurrency = Math.min(maxSelectable, Math.max(2, curConc));
      }
      const ok = await saveRoutingLocked({ routing: patch }, 'toastRoutingModeSaved', ev.currentTarget);
      if (!ok && sel.isConnected) sel.value = savedMode;
    });
  });

  panelRoot.querySelectorAll('[data-stage-concurrency]').forEach((sel) => {
    sel.addEventListener('change', async (ev) => {
      const stage = sel.dataset.stageConcurrency;
      const currentRouting =
        uiState.data.config.routing && typeof uiState.data.config.routing === 'object'
          ? uiState.data.config.routing
          : {};
      const mode = stage === 'plan' ? currentRouting.planMode || 'serial' : currentRouting.implementMode || 'serial';
      const maxSelectable = Math.max(2, Math.min(4, countEligibleStageModelsUi(stage, mode, currentRouting)));
      const savedConcurrency = Math.min(
        maxSelectable,
        normalizeUiConcurrency(
          stage === 'plan'
            ? currentRouting.planConcurrency ?? currentRouting.maxParallel ?? 2
            : currentRouting.implementConcurrency ?? currentRouting.maxParallel ?? 2,
          2,
        ),
      );
      const requested = Math.round(Number(sel.value) || 2);
      const nextConcurrency = Math.min(maxSelectable, Math.max(2, requested));
      const patch =
        stage === 'plan'
          ? { planConcurrency: nextConcurrency }
          : stage === 'implement'
            ? { implementConcurrency: nextConcurrency }
            : {};
      const ok = await saveRoutingLocked({ routing: patch }, 'toastRoutingModeSaved', ev.currentTarget);
      if (!ok && sel.isConnected) sel.value = String(savedConcurrency);
    });
  });

  panelRoot.querySelectorAll('[data-clear-cooldown]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const providerId = btn.dataset.clearCooldown;
      if (!providerId) return;
      btn.disabled = true;
      uiState.cooldownClearReqSeq++;
      const seq = (uiState.cooldownClearReqSeqByProvider[providerId] =
        (uiState.cooldownClearReqSeqByProvider[providerId] || 0) + 1);
      const epoch = uiState.stateEpoch;
      const startCompletionSeq = uiState.cooldownClearCompletionSeq;
      try {
        const res = await callTool('app_clear_provider_cooldown', { providerId });
        if (seq !== uiState.cooldownClearReqSeqByProvider[providerId] || epoch !== uiState.stateEpoch) return;
        const myCompletionSeq = ++uiState.cooldownClearCompletionSeq;
        uiState.cooldownClearCompletedByProvider[providerId] = {
          epoch,
          completionSeq: myCompletionSeq,
        };
        if (res.cooldowns && uiState.data) {
          uiState.data.cooldowns = filterStaleIncomingCooldowns(
            res.cooldowns,
            epoch,
            startCompletionSeq,
            providerId,
          );
        }
        showToast(tr('toastCooldownCleared'));
        syncHeaderHealth();
        deferOrRenderForTabs(['routing']);
      } catch (e) {
        if (seq === uiState.cooldownClearReqSeqByProvider[providerId] && epoch === uiState.stateEpoch) {
          showToast(e?.message || tr('actionFailed'));
        }
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });

  // Pointer-based 6-dot drag handle reorder (cached geometry prevents per-frame layout thrashing)
  panelRoot.querySelectorAll('.drag-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || uiState.dragging || uiState.routingSaving || isConfigLockedByActiveRun()) return;
      const stage = handle.dataset.dragStage;
      const rawIdx = String(handle.dataset.dragIndex ?? '');
      if (!/^\d+$/u.test(rawIdx)) return;
      const fromIdx = Number(rawIdx);
      const listEl = panelRoot.querySelector(`[data-stage-list="${stage}"]`);
      if (!listEl) return;
      const rowEls = [...listEl.querySelectorAll(`[data-slot-stage="${stage}"]`)];
      if (rowEls.length <= 1 || !Number.isInteger(fromIdx) || fromIdx < 0 || fromIdx >= rowEls.length) return;

      ev.preventDefault();
      let captured = false;
      try {
        handle.setPointerCapture(ev.pointerId);
        captured = Boolean(handle.hasPointerCapture?.(ev.pointerId));
      } catch {
        // fall back to window listeners when pointer capture is unavailable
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

      const clearMarkers = () => {
        rowEls.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      };

      const onMove = (moveEv) => {
        if (moveEv.pointerId !== ev.pointerId) return;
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

      let cleaned = false;
      const cleanup = ({ flush = true } = {}) => {
        if (cleaned) return;
        cleaned = true;
        clearActivePointerDragCleanup(abortDrag);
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
        if (flush) flushDeferredDragUpdates();
      };
      const abortDrag = () => cleanup({ flush: false });
      setActivePointerDragCleanup(abortDrag);

      const onCancel = (cancelEv) => {
        if (cancelEv?.pointerId !== undefined && cancelEv.pointerId !== ev.pointerId) return;
        cleanup();
      };

      const onUp = async (upEv) => {
        if (upEv?.pointerId !== undefined && upEv.pointerId !== ev.pointerId) return;
        const didMove = insertIdx !== fromIdx && insertIdx >= 0 && insertIdx < rowEls.length;
        if (didMove) {
          // Discard stale deferred snapshot before persisting user's new order
          uiState.pendingToolResult = null;
          uiState.pendingRenderAfterDrag = false;
        }
        cleanup();
        if (!didMove) return;
        const routing = structuredClone(uiState.data.config.routing);
        const list = routing?.[stage];
        if (!routing || !Array.isArray(list) || fromIdx >= list.length || insertIdx >= list.length) return;
        const [moved] = list.splice(fromIdx, 1);
        list.splice(insertIdx, 0, moved);
        await saveRoutingLocked({ routing }, 'toastPrioritySaved');
      };

      moveTarget.addEventListener('pointermove', onMove);
      moveTarget.addEventListener('pointerup', onUp);
      moveTarget.addEventListener('pointercancel', onCancel);
      if (captured) handle.addEventListener('lostpointercapture', onCancel);
    });

    handle.addEventListener('keydown', async (ev) => {
      if (uiState.routingSaving || isConfigLockedByActiveRun() || (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown')) return;
      const stage = handle.dataset.dragStage;
      const rawIdx = String(handle.dataset.dragIndex ?? '');
      if (!/^\d+$/u.test(rawIdx)) return;
      const idx = Number(rawIdx);
      const routing = structuredClone(uiState.data.config.routing);
      const list = routing?.[stage];
      if (!routing || typeof routing !== 'object' || !Array.isArray(list)) return;
      if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return;
      const target = ev.key === 'ArrowUp' ? idx - 1 : idx + 1;
      if (target < 0 || target >= list.length) return;
      ev.preventDefault();
      [list[idx], list[target]] = [list[target], list[idx]];
      const ok = await saveRoutingLocked({ routing }, 'toastPrioritySaved');
      if (ok) {
        panelRoot.querySelector(`.drag-handle[data-drag-stage="${stage}"][data-drag-index="${target}"]`)?.focus();
      }
    });
  });

  panelRoot.querySelectorAll('[data-edit-slot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (isConfigLockedByActiveRun()) return;
      const colonIdx = btn.dataset.editSlot.indexOf(':');
      if (colonIdx < 0) return;
      const stage = btn.dataset.editSlot.slice(0, colonIdx);
      const slotId = btn.dataset.editSlot.slice(colonIdx + 1);
      uiState.editingSlot = { stage, slotId };
      render();
    });
  });

  panelRoot.querySelectorAll('[data-cancel-slot-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.editingSlot = null;
      if (uiState.pendingToolResult && uiState.inFlightMutations === 0) {
        const deferred = uiState.pendingToolResult;
        uiState.pendingToolResult = null;
        uiState.pendingRenderAfterEdit = false;
        applyIncomingToolResult(deferred);
        return;
      }
      render();
    });
  });

  panelRoot.querySelectorAll('[data-save-slot-edit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const colonIdx = btn.dataset.saveSlotEdit.indexOf(':');
      if (colonIdx < 0) return;
      const stage = btn.dataset.saveSlotEdit.slice(0, colonIdx);
      const slotId = btn.dataset.saveSlotEdit.slice(colonIdx + 1);
      const row = btn.closest('.slot-row');
      const routing = structuredClone(uiState.data.config.routing);
      if (!routing || typeof routing !== 'object' || !Array.isArray(routing[stage])) {
        uiState.editingSlot = null;
        showToast(tr('actionFailed'));
        render();
        return;
      }
      routing[stage] = routing[stage].filter((s) => s && typeof s === 'object');
      const slot = routing[stage]?.find((s) => s.id === slotId);
      if (!slot || !row) {
        uiState.editingSlot = null;
        showToast(tr('actionFailed'));
        render();
        return;
      }
      const prov =
        uiState.data.config?.providers && Object.hasOwn(uiState.data.config.providers, slot.providerId)
          ? uiState.data.config.providers[slot.providerId]
          : null;
      const nextModel = row.querySelector('.edit-slot-model')?.value.trim() ?? '';
      const nextLabel = row.querySelector('.edit-slot-label')?.value.trim() ?? '';
      const rawNextRunner =
        stage === 'direct' ||
        (prov?.kind === 'subscription' && prov?.cli !== 'opencode' && prov?.cli !== 'dsh')
          ? 'auto'
          : row.querySelector('.edit-slot-runner')?.value || 'auto';
      const nextRunner =
        isRunnerOptionDisabledUi(prov, rawNextRunner) || (stage !== 'plan' && rawNextRunner === 'http')
          ? 'auto'
          : rawNextRunner;
      const nextEffort = prov?.cli === 'agy' ? '' : row.querySelector('.edit-slot-effort')?.value.trim() ?? '';
      slot.model = nextModel;
      slot.label = nextLabel || prov?.name || slot.providerId;
      slot.runner = nextRunner;
      slot.effort = nextEffort;
      clampRoutingConcurrencies(routing);
      await saveRoutingLocked({ routing }, 'toastSlotSaved', btn);
    });
  });

  panelRoot.querySelectorAll('[data-toggle-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const parts = btn.dataset.toggleSlot.split(':');
      if (parts.length !== 2) return;
      const [stage, idxStr] = parts;
      if (!/^\d+$/u.test(idxStr || '')) return;
      const idx = Number(idxStr);
      const routing = structuredClone(uiState.data.config.routing);
      if (
        !routing ||
        typeof routing !== 'object' ||
        !Number.isInteger(idx) ||
        idx < 0 ||
        !Array.isArray(routing[stage]) ||
        !routing[stage][idx] ||
        typeof routing[stage][idx] !== 'object' ||
        Array.isArray(routing[stage][idx])
      ) {
        return;
      }
      routing[stage][idx].enabled = !routing[stage][idx].enabled;
      clampRoutingConcurrencies(routing);
      await saveRoutingLocked({ routing }, 'toastSlotToggled', btn);
    });
  });

  panelRoot.querySelectorAll('[data-del-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const parts = btn.dataset.delSlot.split(':');
      if (parts.length !== 2) return;
      const [stage, idxStr] = parts;
      if (!/^\d+$/u.test(idxStr || '')) return;
      const idx = Number(idxStr);
      const routing = structuredClone(uiState.data.config.routing);
      if (
        !routing ||
        typeof routing !== 'object' ||
        !Number.isInteger(idx) ||
        idx < 0 ||
        !Array.isArray(routing[stage]) ||
        idx >= routing[stage].length
      ) {
        return;
      }
      routing[stage].splice(idx, 1);
      clampRoutingConcurrencies(routing);
      await saveRoutingLocked({ routing }, 'toastSlotRemoved', btn);
    });
  });

  panelRoot.querySelectorAll('[data-add-slot-btn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const stage = btn.dataset.addSlotBtn;
      const form = panelRoot.querySelector(`[data-add-slot-form="${stage}"]`);
      if (!form) return;
      const providerId = form.querySelector('.add-slot-provider')?.value || '';
      if (!providerId) return;
      const model = (form.querySelector('.add-slot-model')?.value || '').trim();
      const label = (form.querySelector('.add-slot-label')?.value || '').trim();
      const runnerSel = form.querySelector('.add-slot-runner');
      const effortSel = form.querySelector('.add-slot-effort');
      const provider =
        uiState.data.config?.providers && Object.hasOwn(uiState.data.config.providers, providerId)
          ? uiState.data.config.providers[providerId]
          : null;
      if (!provider || typeof provider !== 'object') return;
      const rawRunner =
        stage === 'direct' ||
        (provider?.kind === 'subscription' && provider?.cli !== 'opencode' && provider?.cli !== 'dsh')
          ? 'auto'
          : runnerSel?.value || 'auto';
      const runner =
        isRunnerOptionDisabledUi(provider, rawRunner) || (stage !== 'plan' && rawRunner === 'http')
          ? 'auto'
          : rawRunner;
      const effort = provider?.cli === 'agy' ? '' : effortSel?.value.trim() || '';
      const routing =
        uiState.data.config.routing && typeof uiState.data.config.routing === 'object'
          ? structuredClone(uiState.data.config.routing)
          : {};
      if (!Array.isArray(routing[stage])) routing[stage] = [];
      const effModel = model || provider.defaultModel;
      routing[stage].push({
        id: `${stage}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        providerId,
        model: effModel,
        label: label || provider.name,
        enabled: true,
        quotaGroup: '',
        runner,
        effort,
      });
      clampRoutingConcurrencies(routing);
      await saveRoutingLocked({ routing }, 'toastSlotAdded', btn);
    });
  });

  byId('btn-save-failover')?.addEventListener('click', async (ev) => {
    const parseIntClamped = (id, min, max, fallback) => {
      const raw = byId(id)?.value;
      if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
      const n = Number(raw);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(min, Math.min(max, Math.round(n)));
    };
    const cur = uiState.data?.config?.failover || {};
    const failover = {
      agyReservePercent: parseIntClamped('fo-reserve', 0, 50, cur.agyReservePercent ?? 5),
      agyUsageCacheSec: parseIntClamped('fo-cache', 30, 3600, cur.agyUsageCacheSec ?? 120),
      rateLimitCooldownSec: parseIntClamped('fo-429', 5, 3600, cur.rateLimitCooldownSec ?? 60),
      networkCooldownSec: parseIntClamped('fo-5xx', 5, 1800, cur.networkCooldownSec ?? 30),
      maxProviderSwitches: parseIntClamped('fo-switches', 1, 10, cur.maxProviderSwitches ?? 5),
      maxKeyRetriesPerProvider: parseIntClamped('fo-key-retries', 1, 10, cur.maxKeyRetriesPerProvider ?? 3),
    };
    await saveRoutingLocked({ failover }, 'toastFailoverSaved', ev.currentTarget);
  });
  }

  return { renderRoutingTab, bindRoutingTabEvents };
}
