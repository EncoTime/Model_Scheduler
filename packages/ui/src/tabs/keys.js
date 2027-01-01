import { computeVerticalDropIndex } from '#core/shared/drag-reorder.mjs';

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
    createDragGhost,
    ensurePackyCatalogLoaded,
    esc,
    escapeAttrSelectorValue,
    extensions,
    flushDeferredDragUpdates,
    flushDeferredEditUpdates,
    formatMoney,
    formatQueryTime,
    getPackyGroupRequiredCliUi,
    getValidPackyGroups,
    isConfigLockedByActiveRun,
    isConfigLockedError,
    isEditingFormInput,
    isPackyGroupRestrictedUi,
    isPackyProviderUi,
    isPackyRestrictedGroupUi,
    isUnifiedPackyProviderUi,
    panelRoot,
    render,
    renderInfoTip,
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
    const keysExt = typeof extensions !== 'undefined' ? extensions?.keys : null;
    const subProviders = keysExt?.getSubscriptionProviders
      ? keysExt.getSubscriptionProviders(config)
      : allProviders.filter((p) => p.kind === 'subscription' && p.cli !== 'opencode');

    const subLabel = keysExt?.getSubscriptionsTabLabel
      ? keysExt.getSubscriptionsTabLabel(subProviders)
      : tr('subChannelsTab');
    const pools = [
      ...keyCapableProviders.map((p) => ({ id: p.id, label: p.name })),
      ...(subProviders.length > 0 || keyCapableProviders.length === 0
        ? [{ id: '__subscriptions__', label: subLabel }]
        : []),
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
      const subRows = subProviders
        .map((p) => {
          const rowMeta = keysExt?.getSubscriptionRowMeta ? keysExt.getSubscriptionRowMeta(p, uiState.data) : null;
          const installed = typeof rowMeta?.installed === 'boolean' ? rowMeta.installed : Boolean(clis?.[p.cli]?.installed);
          const extraBadges = rowMeta?.extraBadges || '';
          const metaText = rowMeta?.metaText || '';
          return `
            <div class="slot-row">
              <div class="slot-main">
                <div class="slot-info">
                  <div class="slot-title">
                    <span>${esc(p.name)}</span>
                    <span class="badge ${installed ? 'badge-ok' : 'badge-warn'}">${esc(installed ? tr('readyInstalled') : tr('notInstalled'))}</span>
                    ${p.cli === 'agy' ? renderInfoTip({ id: `keys-agy-info-${p.id}`, title: p.name, text: tr('agyChannelInfoHint') }) : ''}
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
    const isPacky = isPackyProviderUi(provider);
    const isUnifiedPacky = isUnifiedPackyProviderUi(provider);
    if (isPacky) ensurePackyCatalogLoaded();
    const list = (keys && Object.hasOwn(keys, pid) && Array.isArray(keys[pid]) ? keys[pid] : []).filter((k) => k && typeof k === 'object');
    const poolQuota =
      uiState.data.providerQuotas && Object.hasOwn(uiState.data.providerQuotas, pid)
        ? uiState.data.providerQuotas[pid]
        : null;
    const keyBalances = poolQuota?.keys || {};
    const poolBalTime = !isSingleKeySub && poolQuota?.errorCode !== 'no_key' ? formatQueryTime(poolQuota?.checkedAt) : '';
    const packyGroups = isPacky ? getValidPackyGroups(uiState.packyCatalog) : [];
    const packyGroupMap = new Map(packyGroups.map((g) => [g.id.toLowerCase(), g]));
    const balAuth =
      (uiState.data.balanceAuth && Object.hasOwn(uiState.data.balanceAuth, pid)
        ? uiState.data.balanceAuth[pid]
        : null) || {
        configured: false,
        hasToken: false,
        maskedToken: '',
        userId: provider?.balanceUserId || '',
        consoleUrl: provider?.consoleUrl || 'https://www.packyapi.ai',
      };
    const accountBalVal =
      poolQuota?.ok && poolQuota?.summary?.accountScoped && typeof poolQuota.summary.remaining === 'number'
        ? poolQuota.summary.remaining
        : poolQuota?.summary?.userQuota && typeof poolQuota.summary.userQuota.remaining === 'number'
          ? poolQuota.summary.userQuota.remaining
          : null;

    const renderExpiryBadge = (expiresAt) => {
      if (!expiresAt) return '';
      const expMs = Date.parse(expiresAt);
      if (!Number.isFinite(expMs)) return '';
      const days = Math.ceil((expMs - Date.now()) / (24 * 3600 * 1000));
      if (days <= 0) return `<span class="badge badge-err">${esc(tr('packyKeyExpiredBadge'))}</span>`;
      if (days <= 7) return `<span class="badge badge-warn">${esc(tr('packyKeyExpiresSoonBadge', { days }))}</span>`;
      return '';
    };

    const getKeyGroupsUi = (k) => {
      const raw =
        Array.isArray(k?.tokenGroups) && k.tokenGroups.length > 0
          ? k.tokenGroups
          : k?.tokenGroup
            ? [k.tokenGroup]
            : [];
      const seen = new Set();
      const out = [];
      for (const entry of raw) {
        const g = String(entry ?? '').trim().toLowerCase();
        if (!g || seen.has(g)) continue;
        seen.add(g);
        out.push(g);
      }
      if (out.length > 1 && out.includes('auto')) return out.filter((g) => g !== 'auto');
      return out;
    };

    const formatPickerSummaryLabel = (groups, isAddPicker = false) => {
      if (groups.length === 0) {
        return isAddPicker ? tr('packyKeyGroupAuto') : tr('packyGroupSelectPlaceholder');
      }
      if (groups.length === 1) {
        const gMeta = packyGroupMap.get(groups[0]);
        const ratioTag = typeof gMeta?.ratio === 'number' && Number.isFinite(gMeta.ratio) ? ` · x${gMeta.ratio}` : '';
        return `${groups[0]}${ratioTag}`;
      }
      if (groups.length === 2) return `${groups[0]}, ${groups[1]}`;
      return tr('packySelectedGroupsCount', { count: groups.length });
    };

    const hasMixedRestrictedGroups = (groups) => {
      let hasRes = false;
      let hasReg = false;
      for (const g of groups) {
        if (isPackyGroupRestrictedUi(g)) hasRes = true;
        else if (g !== 'auto') hasReg = true;
      }
      return hasRes && hasReg;
    };

    const renderMultiGroupPicker = ({ idAttrStr = '', keyId = '', selectedGroups = [], isAddPicker = false, disabled = false }) => {
      const selSet = new Set(selectedGroups);
      const customExtras = selectedGroups.filter((g) => !packyGroupMap.has(g));
      const allOpts = [
        ...customExtras.map((g) => ({ id: g, ratio: null })),
        ...packyGroups.map((g) => ({ id: g.id, ratio: g.ratio })),
      ];
      const summaryLabel = formatPickerSummaryLabel(selectedGroups, isAddPicker);
      const fullTitle = selectedGroups.length > 0 ? selectedGroups.join(', ') : summaryLabel;
      const mixed = hasMixedRestrictedGroups(selectedGroups);
      const dataAttrs = isAddPicker
        ? 'data-packy-add-picker="1"'
        : `data-key-group-picker="${esc(keyId)}"`;
      return `<details class="packy-group-picker${isAddPicker ? ' is-add-picker' : ''}" data-transient-disclosure="1" ${idAttrStr} ${dataAttrs}>
        <summary class="packy-group-picker-btn" title="${esc(fullTitle)}"${disabled ? ' aria-disabled="true"' : ''}>
          <span class="packy-group-picker-btn-label" data-picker-summary-label>${esc(summaryLabel)}</span>
          <span class="muted" aria-hidden="true">▾</span>
        </summary>
        <div class="packy-group-picker-menu">
          <input type="text" class="packy-group-picker-search" data-picker-search placeholder="${esc(tr('packyGroupPickerSearchPlaceholder'))}" autocomplete="off"${disabled ? ' disabled' : ''} />
          <div class="packy-group-picker-list">
            ${allOpts
              .map((opt) => {
                const lower = String(opt.id).toLowerCase();
                const ratioTag = typeof opt.ratio === 'number' && Number.isFinite(opt.ratio) ? ` · x${opt.ratio}` : '';
                const reqCli = isPackyGroupRestrictedUi(lower) ? getPackyGroupRequiredCliUi(lower) : '';
                const cliTag = reqCli ? ` <span class="badge badge-warn">${esc(cliDisplayName(reqCli))}</span>` : '';
                return `<label class="packy-group-picker-item" data-picker-item="${esc(lower)}">
                  <input type="checkbox" value="${esc(opt.id)}" ${selSet.has(lower) ? 'checked' : ''}${disabled ? ' disabled' : ''} />
                  <span class="packy-group-picker-item-text" title="${esc(opt.id + ratioTag)}">${esc(opt.id + ratioTag)}</span>
                  ${cliTag}
                </label>`;
              })
              .join('')}
          </div>
          <div class="packy-group-picker-warn" data-picker-mixed-warn${mixed ? '' : ' hidden'}>${esc(tr('packyMultiGroupMixedHint'))}</div>
          <div class="packy-group-picker-footer">
            <button type="button" class="btn btn-sm btn-ghost" data-picker-clear${disabled ? ' disabled' : ''}>${esc(tr('packyGroupPickerClearAuto'))}</button>
            ${
              isAddPicker
                ? `<button type="button" class="btn btn-sm btn-primary" data-picker-done>${esc(tr('packyGroupPickerDone'))}</button>`
                : `<button type="button" class="btn btn-sm btn-primary" data-picker-save="${esc(keyId)}"${disabled ? ' disabled' : ''}>${esc(tr('packyGroupPickerSave'))}</button>`
            }
          </div>
        </div>
      </details>`;
    };

    const renderKeyGroupSelect = (k) => {
      return renderMultiGroupPicker({
        keyId: k.id,
        selectedGroups: getKeyGroupsUi(k),
        isAddPicker: false,
        disabled: configLocked,
      });
    };

    const renderKeyRow = (k, idx, groupTotal, { showDrag = false, isPending = false } = {}) => {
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
      const kGroups = isUnifiedPacky ? getKeyGroupsUi(k) : [];
      const srcBadge =
        isUnifiedPacky && kGroups.length > 0
          ? k.groupSource === 'console'
            ? `<span class="badge badge-ok">${esc(tr('packyGroupSourceConsole'))}</span>`
            : k.groupSource === 'api'
              ? `<span class="badge badge-ok">${esc(tr('packyGroupSourceApi'))}</span>`
              : k.groupSource === 'inferred'
                ? `<span class="badge badge-warn">${esc(tr('packyGroupSourceInferred', { group: kGroups.join(', ') }))}</span>`
                : ''
          : '';
      const multiGroupChipsHtml =
        isUnifiedPacky && kGroups.length >= 2 && k.groupSource !== 'inferred'
          ? `<div class="packy-key-group-chips">${kGroups
              .map((gId) => {
                const gMeta = packyGroupMap.get(gId);
                const rTag = typeof gMeta?.ratio === 'number' && Number.isFinite(gMeta.ratio) ? ` · x${gMeta.ratio}` : '';
                const isRes = isPackyGroupRestrictedUi(gId);
                return `<span class="badge ${isRes ? 'badge-warn' : 'badge-muted'}">${esc(gId + rTag)}</span>`;
              })
              .join('')}</div>`
          : '';
      const expBadge = isPacky ? renderExpiryBadge(k.expiresAt) : '';

      const dragHint = tr('dragHint');
      return `
        <div class="slot-row ${k.enabled ? '' : 'disabled'}" data-key-row-id="${esc(k.id)}">
          <div class="slot-main">
            ${
              showDrag
                ? `<button type="button" class="drag-handle key-drag-handle" data-key-drag-index="${idx}" title="${esc(dragHint)}" aria-label="${esc(dragHint)}"${configLocked ? ' disabled' : ''}>${GRIP_ICON_SVG}</button>`
                : ''
            }
            <span class="rank-num">#${idx + 1}</span>
            <div class="slot-info">
              <div class="slot-title">
                <span>${esc(k.label)}</span>
                <span class="mono muted">${esc(k.masked)}</span>
                ${stBadge}
                ${balBadge}
                ${srcBadge}
                ${expBadge}
              </div>
              <div class="slot-meta">
                ${esc(tr('keyStats', { ok: k.successCount, fail: k.failCount }))}${k.lastLatencyMs ? ` · ${esc(k.lastLatencyMs)}ms` : ''}
                ${k.lastError ? ` · ${esc(translateServerMessage(uiState.lang, k.lastError))}` : ''}
              </div>
              ${multiGroupChipsHtml}
            </div>
          </div>
          <div class="slot-actions">
            ${isUnifiedPacky ? renderKeyGroupSelect(k) : ''}
            ${
              isPending && k.tokenGroup && k.groupSource === 'inferred'
                ? `<button type="button" class="btn btn-sm btn-primary" data-key-action="confirm_group" data-key-id="${esc(k.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('packyConfirmGroupBtn'))}</button>`
                : ''
            }
            ${
              isSingleKeySub || isUnifiedPacky
                ? ''
                : `<button type="button" class="btn btn-sm" data-key-action="move_up" data-key-id="${esc(k.id)}" ${idx === 0 || configLocked ? 'disabled' : ''}>↑</button>
                   <button type="button" class="btn btn-sm" data-key-action="move_down" data-key-id="${esc(k.id)}" ${idx === groupTotal - 1 || configLocked ? 'disabled' : ''}>↓</button>`
            }
            <button type="button" class="btn btn-sm" data-key-action="test" data-key-id="${esc(k.id)}"${uiState.keyTesting ? ' disabled' : ''}>${esc(tr('testKey'))}</button>
            <button type="button" class="btn btn-sm" data-key-action="toggle" data-key-id="${esc(k.id)}" data-enabled="${k.enabled ? 'true' : 'false'}"${configLocked ? ' disabled' : ''}>${esc(k.enabled ? tr('disable') : tr('enable'))}</button>
            <button type="button" class="btn btn-sm" data-key-action="reset" data-key-id="${esc(k.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('resetKey'))}</button>
            <button type="button" class="btn btn-sm btn-danger" data-key-action="delete" data-key-id="${esc(k.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('delete'))}</button>
          </div>
        </div>`;
    };

    let keyListHtml = '';
    if (list.length === 0) {
      keyListHtml = `<div class="muted">${esc(tr('noApiKeys'))}</div>`;
    } else if (isUnifiedPacky) {
      const grouped = new Map();
      const multiGroupKeys = [];
      const pending = [];
      for (const k of list) {
        const kGroups = getKeyGroupsUi(k);
        if (kGroups.length === 0 || k.groupSource === 'inferred') {
          pending.push(k);
        } else if (kGroups.length >= 2) {
          multiGroupKeys.push(k);
        } else {
          const g = kGroups[0];
          if (!grouped.has(g)) grouped.set(g, []);
          grouped.get(g).push(k);
        }
      }
      const sections = [];
      if (multiGroupKeys.length > 0) {
        sections.push(`
          <div class="packy-group-section">
            <div class="packy-group-head">
              <div class="packy-group-head-left">
                <span class="packy-group-title">${esc(tr('packyMultiGroupSectionTitle'))}</span>
                <span class="badge badge-info">${esc(String(multiGroupKeys.length))}</span>
                ${renderInfoTip({ id: `keys-packy-multi-${pid}`, title: tr('packyMultiGroupSectionTitle'), text: tr('packyMultiGroupSectionHint') })}
              </div>
              <span class="packy-group-meta">${esc(tr('packyGroupKeyCount', { count: multiGroupKeys.length }))}</span>
            </div>
            <div class="row-list">${multiGroupKeys.map((k, idx) => renderKeyRow(k, idx, multiGroupKeys.length)).join('')}</div>
          </div>`);
      }
      for (const gId of [...grouped.keys()].sort((a, b) => a.localeCompare(b))) {
        const gKeys = grouped.get(gId);
        const gMeta = packyGroupMap.get(gId);
        const restricted = isPackyGroupRestrictedUi(gId);
        const reqCli = getPackyGroupRequiredCliUi(gId);
        const modeBadge = restricted
          ? `<span class="badge badge-warn">${esc(tr('packyGroupCliRequiredBadge', { cli: cliDisplayName(reqCli) }))}</span>`
          : `<span class="badge badge-ok">${esc(tr('packyGroupDirectAllowedBadge'))}</span>`;
        const ratioBadge =
          typeof gMeta?.ratio === 'number' && Number.isFinite(gMeta.ratio)
            ? `<span class="badge badge-muted">x${esc(gMeta.ratio)}</span>`
            : '';
        const modelCount =
          provider?.groupModels?.[gId]?.fetchedModels?.length || gMeta?.modelCount || 0;
        sections.push(`
          <div class="packy-group-section">
            <div class="packy-group-head">
              <div class="packy-group-head-left">
                <span class="packy-group-title">${esc(gId)}</span>
                ${modeBadge}
                ${ratioBadge}
              </div>
              <span class="packy-group-meta">${esc(tr('packyGroupKeyCount', { count: gKeys.length }))}${modelCount > 0 ? ` · ${esc(tr('packyGroupModelCount', { count: modelCount }))}` : ''}</span>
            </div>
            <div class="row-list">${gKeys.map((k, idx) => renderKeyRow(k, idx, gKeys.length)).join('')}</div>
          </div>`);
      }
      if (pending.length > 0) {
        sections.push(`
          <div class="packy-group-section is-pending">
            <div class="packy-group-head">
              <div class="packy-group-head-left">
                <span class="packy-group-title">${esc(tr('packyPendingGroupTitle'))}</span>
                <span class="badge badge-warn">${esc(String(pending.length))}</span>
                ${renderInfoTip({ id: `keys-packy-pending-${pid}`, title: tr('packyPendingGroupTitle'), text: tr('packyPendingGroupHint') })}
              </div>
              <div class="slot-actions">
                ${
                  !balAuth.configured
                    ? `<button type="button" class="btn btn-sm" ${idAttrs('btn-open-packy-console-bind')}>${esc(tr('packyGoBindConsoleBtn'))}</button>`
                    : ''
                }
              </div>
            </div>
            <div class="row-list">${pending.map((k, idx) => renderKeyRow(k, idx, pending.length, { isPending: true })).join('')}</div>
          </div>`);
      }
      keyListHtml = sections.join('');
    } else {
      keyListHtml = `<div class="row-list" ${idAttrs('key-drag-list')}>${list
        .map((k, idx) => renderKeyRow(k, idx, list.length, { showDrag: !isSingleKeySub }))
        .join('')}</div>`;
    }

    const addGroupSelectHtml = isUnifiedPacky
      ? `<div class="field field-packy-group">
          <label>${esc(tr('packyKeyGroupLabel'))}</label>
          ${renderMultiGroupPicker({ idAttrStr: idAttrs('new-key-packy-group'), selectedGroups: [], isAddPicker: true, disabled: configLocked })}
        </div>`
      : '';

    const consoleBindHtml = isUnifiedPacky
      ? `<details class="packy-console-bind-box" data-details-id="packy-console-bind-${esc(pid)}" ${idAttrs('packy-console-bind-details')}>
          <summary>${esc(tr('packyConsoleBindSummary', { status: balAuth.configured ? tr('packyConsoleBindBound') : tr('packyConsoleBindUnbound') }))}</summary>
          <div class="form-grid mt-2">
            <div class="field">
              <label>${esc(tr('packyUserIdLabel'))}</label>
              <input type="text" ${idAttrs('keys-packy-uid')} value="${esc(balAuth.userId || '')}" placeholder="12345"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <label>${esc(tr('packySystemTokenLabel'))}</label>
              <input type="password" ${idAttrs('keys-packy-sys-token')} value="" placeholder="${esc(balAuth.hasToken ? balAuth.maskedToken : tr('packySystemTokenPlaceholder'))}" autocomplete="off"${configLocked ? ' disabled' : ''} />
            </div>
          </div>
          <div class="inline-form mt-2">
            <button type="button" class="btn btn-sm btn-primary" ${idAttrs('btn-keys-save-packy-console')}${configLocked ? ' disabled' : ''}>${esc(tr('packyConsoleBindSaveBtn'))}</button>
            ${
              balAuth.configured || balAuth.hasToken || balAuth.userId
                ? `<button type="button" class="btn btn-sm btn-danger" ${idAttrs('btn-keys-clear-packy-console')}${configLocked ? ' disabled' : ''}>${esc(tr('packyClearBalanceAuth'))}</button>`
                : ''
            }
            ${renderInfoTip({ id: `keys-packy-console-${pid}`, title: tr('packyBalanceAuthTitle'), text: tr('packyConsoleBindDesc') })}
          </div>
        </details>`
      : '';

    return `
      ${lockBanner}
      <div class="pills">${pills}</div>

      <section class="card">
        <div class="card-header">
          <div>
            <div class="slot-title">
              <h2 class="card-title">${esc(tr('addKeyTitle', { name: provider.name }))}</h2>
              ${isSingleKeySub ? `<span class="badge badge-info">${esc(tr('singleKeyBadge'))}</span>` : ''}
              ${isUnifiedPacky ? renderInfoTip({ id: `keys-packy-add-${pid}`, title: tr('addKeyTitle', { name: provider.name }), text: tr('packyUnifiedAddTip') }) : ''}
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
                  <input type="text" ${idAttrs("new-key-label")} placeholder="${esc(isUnifiedPacky ? tr('packyKeyRemarkAutoPlaceholder') : tr('keyRemarkPlaceholder'))}"${configLocked ? ' disabled' : ''} />
                </div>
                ${addGroupSelectHtml}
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
        ${consoleBindHtml}
      </section>

      <section class="card">
        <div class="card-header">
          <div class="card-title-row">
            <h2 class="card-title">${esc(isUnifiedPacky ? tr('packyGroupListTitle', { count: list.length }) : tr('keyListTitle', { count: list.length }))}</h2>
            ${isUnifiedPacky || isPackyRestrictedGroupUi(provider) ? renderInfoTip({ id: `keys-packy-restricted-${pid}`, title: tr('packyStrictCliBadge'), text: tr('packyRestrictedKeyNote') }) : ''}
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
          isUnifiedPacky && accountBalVal !== null
            ? `<div class="packy-account-strip">
                <strong>${esc(tr('packyAccountBalanceTag', { val: formatMoney(accountBalVal, 'USD') }))}</strong>
              </div>`
            : ''
        }
        ${keyListHtml}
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

  const formatAutoSyncToast = (autoSync, { bulk = false, addedCount = 0 } = {}) => {
    if (!autoSync) return bulk ? tr('toastBulkAdded', { count: addedCount }) : tr('toastKeyAdded');
    const parts = [];
    if (autoSync.rateLimited) parts.push(tr('toastKeyAddedRateLimited'));
    if (autoSync.opencodeQuotaOk) parts.push(tr('toastKeyAddedOpencode'));
    else if (autoSync.balanceOk) {
      if (autoSync.balanceUnlimited) parts.push(tr('balanceUnlimited'));
      else if (typeof autoSync.balanceRemaining === 'number' && Number.isFinite(autoSync.balanceRemaining)) {
        parts.push(tr('toastKeyAddedBalance', { val: formatMoney(autoSync.balanceRemaining, autoSync.balanceCurrency || 'USD') }));
      }
    } else if (autoSync.balanceUnsupported && !bulk) {
      parts.push(tr('toastKeyAddedNoBalance'));
    }
    if (autoSync.modelsOk && autoSync.modelCount > 0) {
      parts.push(tr('toastKeyAddedModels', { count: autoSync.modelCount }));
    }
    if (autoSync.packyGrouping) {
      const pending = (autoSync.packyGrouping.inferred || 0) + (autoSync.packyGrouping.ungrouped || 0);
      parts.push(tr('toastPackyGroupedSummary', { exact: autoSync.packyGrouping.matchedExact || 0, pending }));
    }
    if (!bulk && autoSync.invalidKeys > 0) parts.push(tr('toastKeyAddedInvalid'));
    if (bulk) {
      const base = tr('toastBulkSynced', { added: addedCount, queried: autoSync.queriedKeys || 0 });
      if (autoSync.skippedKeys > 0) parts.push(tr('toastBulkSyncCapped', { skipped: autoSync.skippedKeys }));
      return parts.length > 0 ? `${base} · ${parts.join(' · ')}` : base;
    }
    return parts.length > 0 ? tr('toastKeyAddedSynced', { detail: parts.join(' · ') }) : tr('toastKeyAdded');
  };

  byId('btn-open-packy-console-bind')?.addEventListener('click', () => {
    const det = byId('packy-console-bind-details');
    if (det) {
      det.open = true;
      byId('keys-packy-uid')?.focus();
    }
  });

  byId('btn-keys-save-packy-console')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const pid = uiState.selectedKeyPool;
    const userId = byId('keys-packy-uid')?.value.trim() || '';
    const systemAccessToken = byId('keys-packy-sys-token')?.value.trim() || '';
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const res = await callTool('app_save_balance_auth', {
          providerId: pid,
          action: 'save',
          consoleUrl: 'https://www.packyapi.ai',
          userId,
          ...(systemAccessToken ? { systemAccessToken } : {}),
        });
        if (epoch !== uiState.stateEpoch) return;
        if (res.config) uiState.data.config = res.config;
        if (res.keys) uiState.data.keys = res.keys;
        if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
        if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
        if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
        if (res.consoleGroupSync && res.consoleGroupSync.ok === false && res.consoleGroupSync.error) {
          showToast(translateServerMessage(uiState.lang, res.consoleGroupSync.error));
        } else {
          const matched = res.consoleGroupSync?.matchedTotal || res.consoleGroupSync?.matchedCount || 0;
          showToast(matched > 0 ? tr('toastPackyConsoleSynced', { count: matched }) : tr('toastBalanceAuthSaved'));
        }
        if (res.consoleGroupSync?.ok !== false) {
          const bindDetails = byId('packy-console-bind-details');
          if (bindDetails) bindDetails.open = false;
        }
        finishKeyPoolRender(startTab, pid);
      },
      { configLockedAction: true },
    );
  });

  byId('btn-keys-clear-packy-console')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const pid = uiState.selectedKeyPool;
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const res = await callTool('app_save_balance_auth', { providerId: pid, action: 'clear' });
        if (epoch !== uiState.stateEpoch) return;
        if (res.config) uiState.data.config = res.config;
        if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
        if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
        showToast(tr('toastBalanceAuthCleared'));
        const bindDetails = byId('packy-console-bind-details');
        if (bindDetails) bindDetails.open = false;
        finishKeyPoolRender(startTab, pid);
      },
      { configLockedAction: true },
    );
  });

  const readPickerCheckedGroups = (pickerEl) => {
    if (!pickerEl) return [];
    const seen = new Set();
    const out = [];
    pickerEl.querySelectorAll('input[type="checkbox"]:checked').forEach((cb) => {
      const v = String(cb.value || '').trim().toLowerCase();
      if (!v || seen.has(v)) return;
      seen.add(v);
      out.push(v);
    });
    if (out.length > 1 && out.includes('auto')) return out.filter((g) => g !== 'auto');
    return out;
  };

  const syncPickerUiState = (pickerEl) => {
    if (!pickerEl) return;
    const isAdd = pickerEl.dataset.packyAddPicker === '1';
    const checked = readPickerCheckedGroups(pickerEl);
    const labelEl = pickerEl.querySelector('[data-picker-summary-label]');
    const summaryEl = pickerEl.querySelector('summary');
    const txt =
      checked.length === 0
        ? isAdd
          ? tr('packyKeyGroupAuto')
          : tr('packyGroupSelectPlaceholder')
        : checked.length === 1
          ? checked[0]
          : checked.length === 2
            ? `${checked[0]}, ${checked[1]}`
            : tr('packySelectedGroupsCount', { count: checked.length });
    if (labelEl) labelEl.textContent = txt;
    if (summaryEl) summaryEl.title = checked.length > 0 ? checked.join(', ') : txt;
    const warnEl = pickerEl.querySelector('[data-picker-mixed-warn]');
    if (warnEl) {
      let hasRes = false;
      let hasReg = false;
      for (const g of checked) {
        if (isPackyGroupRestrictedUi(g)) hasRes = true;
        else if (g !== 'auto') hasReg = true;
      }
      warnEl.hidden = !(hasRes && hasReg);
    }
  };

  panelRoot.querySelectorAll('.packy-group-picker').forEach((picker) => {
    picker.querySelector('summary')?.addEventListener('click', (ev) => {
      if (ev.currentTarget?.getAttribute('aria-disabled') === 'true') {
        ev.preventDefault();
      }
    });
    picker.addEventListener('toggle', () => {
      const menu = picker.querySelector('.packy-group-picker-menu');
      if (!picker.open) {
        menu?.classList.remove('open-up', 'align-left');
        return;
      }
      if (picker.querySelector('summary')?.getAttribute('aria-disabled') === 'true') {
        picker.open = false;
        return;
      }
      panelRoot.querySelectorAll('.packy-group-picker[open]').forEach((other) => {
        if (other !== picker) other.open = false;
      });
      if (menu && typeof picker.getBoundingClientRect === 'function') {
        menu.classList.remove('open-up', 'align-left');
        const rect = picker.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();
        const vh = typeof window !== 'undefined' ? window.innerHeight || 0 : 0;
        const spaceBelow = vh > 0 ? vh - rect.bottom : 9999;
        const menuHeight = Math.max(menuRect.height || 0, 220);
        if (vh > 0 && spaceBelow < menuHeight + 12 && rect.top > spaceBelow) {
          menu.classList.add('open-up');
        }
        if (!picker.classList.contains('is-add-picker') && menuRect.left < 8) {
          menu.classList.add('align-left');
        }
      }
    });
    picker.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && picker.open) {
        ev.preventDefault();
        picker.open = false;
        picker.querySelector('summary')?.focus();
      }
    });
    picker.querySelector('[data-picker-search]')?.addEventListener('input', (ev) => {
      const q = String(ev.target.value || '').trim().toLowerCase();
      picker.querySelectorAll('[data-picker-item]').forEach((item) => {
        const g = item.dataset.pickerItem || '';
        item.hidden = Boolean(q && !g.includes(q));
      });
    });
    picker.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', () => syncPickerUiState(picker));
    });
    picker.querySelector('[data-picker-clear]')?.addEventListener('click', () => {
      picker.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.checked = false;
      });
      syncPickerUiState(picker);
    });
    picker.querySelector('[data-picker-done]')?.addEventListener('click', () => {
      picker.open = false;
      picker.querySelector('summary')?.focus();
    });
    const saveBtn = picker.querySelector('[data-picker-save]');
    if (saveBtn) {
      saveBtn.addEventListener('click', async () => {
        const startTab = uiState.tab;
        const pid = uiState.selectedKeyPool;
        const keyId = saveBtn.dataset.pickerSave;
        const tokenGroups = readPickerCheckedGroups(picker);
        const hadFocus = document.activeElement === saveBtn;
        await runMutation(
          saveBtn,
          async (epoch) => {
            const keysSeq = ++uiState.keysReqSeq;
            const res = await callTool('app_manage_keys', {
              providerId: pid,
              action: 'set_group',
              keyId,
              tokenGroups,
            });
            if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
            uiState.data.keys = res.keys;
            if (res.config) uiState.data.config = res.config;
            if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
            if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
            if (tokenGroups.length > 0) showToast(tr('toastPackyGroupUpdated', { group: tokenGroups.join(', ') }));
            picker.open = false;
            const rendered = finishKeyPoolRender(startTab, pid);
            if (rendered && hadFocus && uiState.tab === 'keys' && uiState.selectedKeyPool === pid) {
              panelRoot
                .querySelector(`[data-key-group-picker="${escapeAttrSelectorValue(keyId)}"] > summary`)
                ?.focus?.({ preventScroll: true });
            }
          },
          { configLockedAction: true },
        );
      });
    }
  });

  byId('btn-add-key')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const startPool = uiState.selectedKeyPool;
    const label = (byId('new-key-label')?.value ?? '').trim();
    const secret = (byId('new-key-secret')?.value ?? '').trim();
    const tokenGroups = readPickerCheckedGroups(byId('new-key-packy-group'));
    if (!secret) return showToast(tr('toastEnterKey'));
    const btn = ev.currentTarget;
    const prevBtnText = btn.textContent;
    btn.textContent = tr('addingAndSyncing');
    try {
      await runMutation(
        btn,
        async (epoch) => {
          const keysSeq = ++uiState.keysReqSeq;
          const res = await callTool('app_manage_keys', {
            providerId: startPool,
            action: 'add',
            label,
            secret,
            ...(tokenGroups.length > 0 ? { tokenGroups } : {}),
          });
          if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
          uiState.data.keys = res.keys;
          uiState.data.config = res.config;
          if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
          if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
          if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
          showToast(formatAutoSyncToast(res.autoSync, { bulk: false }));
          const addPicker = byId('new-key-packy-group');
          if (addPicker) addPicker.open = false;
          finishKeyPoolRender(startTab, startPool);
        },
        { configLockedAction: true },
      );
    } finally {
      if (btn.isConnected) btn.textContent = prevBtnText;
    }
  });

  byId('btn-bulk-import')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const startPool = uiState.selectedKeyPool;
    const rawText = byId('bulk-keys-text')?.value ?? '';
    const tokenGroups = readPickerCheckedGroups(byId('new-key-packy-group'));
    if (!rawText.trim()) return showToast(tr('toastBulkEmpty'));
    const btn = ev.currentTarget;
    const prevBtnText = btn.textContent;
    btn.textContent = tr('importingAndSyncing');
    try {
      await runMutation(
        btn,
        async (epoch) => {
          const keysSeq = ++uiState.keysReqSeq;
          const res = await callTool('app_manage_keys', {
            providerId: startPool,
            action: 'bulk_import',
            rawText,
            ...(tokenGroups.length > 0 ? { tokenGroups } : {}),
          });
          if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
          uiState.data.keys = res.keys;
          uiState.data.config = res.config;
          if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
          if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
          if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
          const added = typeof res.addedCount === 'number' ? res.addedCount : 0;
          showToast(formatAutoSyncToast(res.autoSync, { bulk: true, addedCount: added }));
          const addPicker = byId('new-key-packy-group');
          if (addPicker) addPicker.open = false;
          const bulkDetails = btn.closest?.('details');
          if (bulkDetails) bulkDetails.open = false;
          finishKeyPoolRender(startTab, startPool);
        },
        { configLockedAction: true },
      );
    } finally {
      if (btn.isConnected) btn.textContent = prevBtnText;
    }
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
      const rowRects = rowEls.map((r) => r.getBoundingClientRect());
      const ghost = createDragGhost(sourceRow, ev);

      let insertIdx = fromIdx;
      let cleaned = false;

      const clearMarkers = () => {
        rowEls.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      };

      const onMove = (moveEv) => {
        if (cleaned || moveEv.pointerId !== ev.pointerId) return;
        clearMarkers();
        const ghostRect = ghost.update(moveEv.clientX, moveEv.clientY);
        const res = computeVerticalDropIndex(rowRects, fromIdx, ghostRect.top, ghostRect.height);
        insertIdx = res.insertIdx;
        if (res.indicatorIdx >= 0 && rowEls[res.indicatorIdx]) {
          rowEls[res.indicatorIdx].classList.add(res.indicatorSide === 'after' ? 'drop-after' : 'drop-before');
        }
      };

      const onEscape = (keyEv) => {
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault();
          cleanup();
        }
      };

      const abortDrag = () => {
        if (cleaned) return;
        cleaned = true;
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
      window.addEventListener('keydown', onEscape);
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
              if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
              if (res.ok) {
                if (res.skippedHttpProbe && res.cliReady === false && res.requiredCli) {
                  showToast(tr('toastKeyTestOkCliMissing', { ms: res.latencyMs || 0, cli: cliDisplayName(res.requiredCli) }));
                } else {
                  showToast(tr('toastKeyTestOk', { ms: res.latencyMs || 0 }));
                }
              } else {
                showToast(tr('toastKeyTestFail', { err: translateServerMessage(uiState.lang, res.error || tr('actionFailed')) }));
              }
            } else if (action === 'confirm_group') {
              const keysSeq = ++uiState.keysReqSeq;
              const rowEl = btn.closest('[data-key-row-id]');
              const pickerEl = rowEl?.querySelector('[data-key-group-picker]');
              const selectedGroups = pickerEl
                ? [...pickerEl.querySelectorAll('input[type="checkbox"]:checked')]
                    .map((cb) => cb.value.trim())
                    .filter(Boolean)
                : [];
              const res = await callTool('app_manage_keys', {
                providerId,
                action: 'set_group',
                keyId,
                ...(selectedGroups.length > 0
                  ? { tokenGroups: selectedGroups, tokenGroup: selectedGroups[0] }
                  : {}),
                confirmGroup: true,
              });
              if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
              uiState.data.keys = res.keys;
              if (res.config) uiState.data.config = res.config;
              if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
              if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
              const confirmedList = (res.keys?.[providerId] || []).find((k) => k?.id === keyId);
              const groupLabel =
                selectedGroups.length > 0
                  ? selectedGroups.join(', ')
                  : Array.isArray(confirmedList?.tokenGroups) && confirmedList.tokenGroups.length > 0
                    ? confirmedList.tokenGroups.join(', ')
                    : String(confirmedList?.tokenGroup || '');
              showToast(tr('toastPackyGroupConfirmed', { group: groupLabel }));
              if (pickerEl) pickerEl.open = false;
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
              if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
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
              if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
              showToast(tr('toastKeyReset'));
            } else if (action === 'delete') {
              const keysSeq = ++uiState.keysReqSeq;
              const res = await callTool('app_manage_keys', { providerId, action: 'delete', keyId });
              if (epoch !== uiState.stateEpoch || keysSeq !== uiState.keysReqSeq) return;
              uiState.data.keys = res.keys;
              if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
              if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
              if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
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
