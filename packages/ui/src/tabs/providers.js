export function createProvidersTab(ctx) {
  const {
    byId,
    domId,
    idAttrs,
    qs,
    qsa,
    callTool,
    cliDisplayName,
    copyTextToClipboard,
    deferOrRenderForTabs,
    ensurePackyCatalogLoaded,
    esc,
    filterStaleIncomingCooldowns,
    formatQueryTime,
    getConfiguredPackyGroupsUi,
    getPackyGroupUi,
    getPackyRequiredCliUi,
    getValidPackyGroups,
    isConfigLockedByActiveRun,
    isEditingFormInput,
    isPackyConsoleUrlUi,
    isPackyProviderUi,
    isPackyRestrictedGroupUi,
    isUnifiedPackyProviderUi,
    invalidateRenderCache,
    openExternalUrl,
    panelRoot,
    platformProfile,
    providerUsesClaudeFlagsUi,
    providerUsesSandboxUi,
    render,
    renderAfterMutation,
    renderInfoTip,
    renderModelCombo,
    renderRunningLockBanner,
    resolveCopyBaseUrlTarget,
    runMutation,
    setTab,
    showToast,
    tr,
    uiState,
  } = ctx;

  // ================= TAB 2: PROVIDERS & MODELS =================

  function isDuplicateProviderName(rawName, excludeId = '') {
    const target = String(rawName ?? '').trim().toLowerCase();
    if (!target) return false;
    return Object.values(uiState.data?.config?.providers || {}).some(
      (p) => p && (!excludeId || p.id !== excludeId) && String(p.name ?? '').trim().toLowerCase() === target,
    );
  }

  function renderWireOptions(selected) {
    const opts = uiState.data?.wireApiOptions || [
      { id: 'chat', label: 'Chat Completions' },
      { id: 'responses', label: 'Responses API' },
      { id: 'anthropic', label: 'Anthropic Messages' },
      { id: 'gemini', label: 'Gemini Native' },
    ];
    return opts
      .filter((o) => o && typeof o === 'object')
      .map((o) => `<option value="${esc(o.id)}" ${selected === o.id ? 'selected' : ''}>${esc(o.label)}</option>`)
      .join('');
  }

  function renderProviderPickerItemsHtml() {
    const templates = (Array.isArray(uiState.data?.providerTemplates) ? uiState.data.providerTemplates : []).filter(
      (tItem) =>
        tItem &&
        typeof tItem === 'object' &&
        typeof tItem.id === 'string' &&
        tItem.id.trim() &&
        typeof tItem.name === 'string' &&
        tItem.name,
    );
    const existingNames = new Set(
      Object.values(uiState.data?.config?.providers || {})
        .filter((p) => p && typeof p === 'object')
        .map((p) => String(p.name ?? '').trim().toLowerCase()),
    );
    const q = uiState.providerPickerSearch.trim().toLowerCase();
    const filtered = q
      ? templates.filter(
          (tItem) =>
            tItem.name.toLowerCase().includes(q) ||
            String(tItem.id || '').toLowerCase().includes(q) ||
            String(tItem.defaultBaseUrl || '').toLowerCase().includes(q) ||
            (Array.isArray(tItem.keywords) && tItem.keywords.some((kw) => String(kw).toLowerCase().includes(q))),
        )
      : templates;

    const grouped = new Map();
    for (const tItem of filtered) {
      const g = tItem.group || tItem.name[0]?.toUpperCase() || '#';
      if (!grouped.has(g)) grouped.set(g, []);
      grouped.get(g).push(tItem);
    }

    const configLocked = isConfigLockedByActiveRun();
    let listHtml = '';
    for (const [letter, items] of grouped.entries()) {
      listHtml += `<div class="picker-group-label">${esc(letter)}</div>`;
      for (const tItem of items) {
        const added = existingNames.has(tItem.name.toLowerCase());
        listHtml += `
          <button type="button" class="picker-item" data-pick-template="${esc(tItem.id)}"${configLocked ? ' disabled' : ''}>
            <span class="picker-item-left">
              <span class="picker-avatar">${esc(tItem.name.slice(0, 1).toUpperCase())}</span>
              <span>${esc(tItem.name)}</span>
              ${added ? `<span class="badge badge-muted">${esc(tr('pickerAdded'))}</span>` : ''}
            </span>
            <span class="picker-chevron">›</span>
          </button>`;
      }
    }
    return listHtml || `<div class="muted">${esc(tr('pickerNoMatch'))}</div>`;
  }

  function renderProviderPickerList() {
    const configLocked = isConfigLockedByActiveRun();
    const hasProviders = Object.values(uiState.data?.config?.providers || {}).some((p) => p && typeof p === 'object');
    return `
      <section class="card">
        <div class="card-header">
          <div class="slot-actions">
            ${hasProviders ? `<button type="button" class="btn btn-sm btn-ghost" ${idAttrs("btn-picker-back")}>${esc(tr('back'))}</button>` : ''}
            <h2 class="card-title">${esc(tr('pickerTitle'))}</h2>
          </div>
        </div>

        <button type="button" class="picker-item custom-top" ${idAttrs("btn-pick-custom")}${configLocked ? ' disabled' : ''}>
          <span class="picker-item-left">
            <span class="picker-avatar">+</span>
            <span>${esc(tr('customProvider'))}</span>
          </span>
          <span class="picker-chevron">›</span>
        </button>

        <input type="text" ${idAttrs("picker-search-input")} value="${esc(uiState.providerPickerSearch)}" placeholder="${esc(tr('pickerSearchPlaceholder'))}" />

        <div class="picker-list" ${idAttrs("picker-list-container")}>
          ${renderProviderPickerItemsHtml()}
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
    };
    const configLocked = isConfigLockedByActiveRun();
    const dup = isDuplicateProviderName(d.name);
    const nameErr = !d.name.trim() ? '' : dup ? tr('duplicateNameErr', { name: d.name.trim() }) : '';
    const isPackyDraft = isPackyProviderUi(d);
    const urlErr = isPackyConsoleUrlUi(d.baseUrl) ? tr('packyConsoleUrlErr') : '';

    return `
      <section class="card">
        <div class="card-header">
          <div class="slot-actions">
            <button type="button" class="btn btn-sm btn-ghost" ${idAttrs("btn-form-back")}>${esc(tr('backToProviderList'))}</button>
            <div class="card-title-row">
              <h2 class="card-title">${esc(d.templateId === 'custom' ? tr('customProvider') : tr('addNamedProvider', { name: d.name || d.templateId }))}</h2>
              ${isPackyDraft ? renderInfoTip({ id: 'add-packy-unified', title: d.name || 'PackyCode', text: tr('packyUnifiedAddTip') }) : ''}
            </div>
          </div>
        </div>

        <div class="form-grid">
          <div class="field">
            <label>${esc(tr('providerName'))}</label>
            <input type="text" ${idAttrs("add-prov-name")} value="${esc(d.name)}" placeholder="${esc(tr('providerNamePlaceholder'))}"${configLocked ? ' disabled' : ''} />
            <div class="field-error" ${idAttrs("add-prov-name-err")}>${esc(nameErr)}</div>
          </div>

          ${
            !isPackyDraft && !(d.kind === 'subscription' && d.cli !== 'opencode')
              ? `<div class="field">
                  <label>${esc(tr('wireApiLabel'))}</label>
                  <select ${idAttrs("add-prov-wire")}${configLocked ? ' disabled' : ''}>${renderWireOptions(d.wireApi)}</select>
                </div>`
              : ''
          }

          ${
            !(d.kind === 'subscription' && d.cli !== 'opencode')
              ? `<div class="field full">
            <div class="field-label-row">
              <label for="${domId("add-prov-baseurl")}">${esc(tr('baseUrlLabel'))}</label>
              <button type="button" class="field-copy-btn" data-copy-baseurl="add-prov-baseurl">${esc(tr('copyBaseUrl'))}</button>
            </div>
            <input type="text" ${idAttrs("add-prov-baseurl")} value="${esc(d.baseUrl || '')}" data-default-url="${esc(d.defaultBaseUrl || '')}" placeholder="${esc(d.defaultBaseUrl || 'https://api.example.com/v1')}"${configLocked ? ' disabled' : ''} />
            <div class="field-error" ${idAttrs("add-prov-url-err")}>${esc(urlErr)}</div>
            ${
              isPackyDraft
                ? `<div class="inline-form mt-2">
                    <span class="muted">${esc(tr('packyEndpointQuickLabel'))}</span>
                    <button type="button" class="btn btn-sm" data-set-add-endpoint="https://cf.api.fan"${configLocked ? ' disabled' : ''}>${esc(tr('packyEndpointGlobal'))}</button>
                    <button type="button" class="btn btn-sm" data-set-add-endpoint="https://slb-v1.api.fan"${configLocked ? ' disabled' : ''}>${esc(tr('packyEndpointSlb'))}</button>
                  </div>`
                : ''
            }
          </div>`
              : ''
          }

          <div class="field">
            <div class="label-with-tip">
              <label for="${domId("add-prov-timeout")}">${esc(tr('timeoutLabel'))}</label>
              ${renderInfoTip({ id: 'add-prov-timeout', title: tr('timeoutLabel'), text: tr('timeoutHint') })}
            </div>
            <input type="number" ${idAttrs("add-prov-timeout")} min="30" max="1800" value="${esc(d.timeoutSec || 300)}"${configLocked ? ' disabled' : ''} />
          </div>
        </div>

        <div class="inline-form">
          <button type="button" class="btn btn-primary" ${idAttrs("btn-confirm-add-provider")} ${dup || urlErr || configLocked ? 'disabled' : ''}>${esc(tr('confirmAddProvider'))}</button>
          <button type="button" class="btn btn-ghost" ${idAttrs("btn-cancel-add-provider")}>${esc(tr('cancel'))}</button>
        </div>
      </section>`;
  }

  function renderModelCheckboxesHtml(filteredModels, selectedSet, { disabled = false } = {}) {
    const MAX_SHOWN = 120;
    const shown = filteredModels.slice(0, MAX_SHOWN);
    const truncNote =
      filteredModels.length > MAX_SHOWN
        ? `<div class="muted models-truncated-hint">${esc(tr('modelsTruncatedHint', { shown: MAX_SHOWN, total: filteredModels.length }))}</div>`
        : '';
    return `<div class="model-picker-list">${shown
      .map((m) => {
        const checked = selectedSet.has(m);
        return `
            <label class="model-check${checked ? ' is-selected' : ''}" title="${esc(m)}">
              <input type="checkbox" class="chk-model" value="${esc(m)}" ${checked ? 'checked' : ''}${disabled ? ' disabled' : ''} />
              <span>${esc(m)}</span>
            </label>`;
      })
      .join('')}</div>${truncNote}`;
  }

  function renderModelPickerFooterHtml({ allModels = [], filteredModels = [], selectedSet = new Set(), hasFilter = false, disabled = false }) {
    const targetModels = hasFilter ? filteredModels : allModels;
    let selectedInTarget = 0;
    for (const m of targetModels) {
      if (selectedSet.has(m)) selectedInTarget++;
    }
    const selectAllDisabled = disabled || targetModels.length === 0 || selectedInTarget === targetModels.length;
    const clearDisabled = disabled || (hasFilter ? selectedInTarget === 0 : selectedSet.size === 0);
    return `<div class="model-picker-footer">
      <button type="button" class="btn btn-sm btn-primary" ${idAttrs("btn-save-selected-models")}${disabled ? ' disabled' : ''}>${esc(tr('saveSelectedModels'))}</button>
      <div class="model-picker-bulk-actions">
        <button type="button" class="btn btn-sm" ${idAttrs("btn-select-all-models")}${selectAllDisabled ? ' disabled' : ''}>${esc(tr(hasFilter ? 'selectFilteredModels' : 'selectAllModels'))}</button>
        <button type="button" class="btn btn-sm" ${idAttrs("btn-clear-selected-models")}${clearDisabled ? ' disabled' : ''}>${esc(tr(hasFilter ? 'clearFilteredModels' : 'clearSelectedModels'))}</button>
      </div>
    </div>`;
  }

  function renderProvidersTab() {
    const { config } = uiState.data;
    const configLocked = isConfigLockedByActiveRun();
    const lockBanner = renderRunningLockBanner();
    const providers = Object.values(config.providers || {}).filter((p) => p && typeof p === 'object');
    const current =
      (config.providers && Object.hasOwn(config.providers, uiState.selectedProvider)
        ? config.providers[uiState.selectedProvider]
        : null) || providers[0];
    if (current) {
      uiState.selectedProvider = current.id;
    }

    const pills =
      providers
        .map(
          (p) =>
            `<button type="button" class="pill-btn ${!uiState.providerPickerMode && p.id === current?.id ? 'active' : ''}" data-select-provider="${esc(p.id)}">${esc(p.name)}</button>`,
        )
        .join('') +
      `<button type="button" class="pill-btn pill-add ${uiState.providerPickerMode ? 'active' : ''}" ${idAttrs("btn-open-add-provider")} title="${esc(tr('addProviderTitle'))}"${configLocked ? ' disabled' : ''}>+</button>`;

    if (uiState.providerPickerMode === 'list') {
      return `${lockBanner}<div class="pills">${pills}</div>${renderProviderPickerList()}`;
    }
    if (uiState.providerPickerMode === 'form') {
      return `${lockBanner}<div class="pills">${pills}</div>${renderProviderAddForm()}`;
    }
    if (!current) {
      return `${lockBanner}<div class="pills">${pills}</div>${renderProviderPickerList()}`;
    }

    const fetched = Array.isArray(current.fetchedModels)
      ? current.fetchedModels.filter((m) => typeof m === 'string' && m)
      : [];
    const selectedSource =
      Object.hasOwn(uiState.selectedModelsDraft, current.id) &&
      Array.isArray(uiState.selectedModelsDraft[current.id])
        ? uiState.selectedModelsDraft[current.id].filter((m) => typeof m === 'string' && m)
        : Array.isArray(current.selectedModels)
          ? current.selectedModels.filter((m) => typeof m === 'string' && m)
          : [];
    const selectedSet = new Set(selectedSource);
    const q = uiState.modelSearch.trim().toLowerCase();
    const filteredModels = q ? fetched.filter((m) => m.toLowerCase().includes(q)) : fetched;

    const modelCheckboxes =
      fetched.length === 0
        ? `<div class="muted">${esc(tr('modelsEmptyHint'))}</div>`
        : `<div ${idAttrs("model-picker-container")}>${renderModelCheckboxesHtml(filteredModels, selectedSet, { disabled: configLocked })}</div>`;

    const isPacky = isPackyProviderUi(current);
    const isUnifiedPacky = isUnifiedPackyProviderUi(current);
    if (isPacky) ensurePackyCatalogLoaded();
    const isPackyRestricted = isPackyRestrictedGroupUi(current);
    const packyGroup = getPackyGroupUi(current);
    const packyReqCli = getPackyRequiredCliUi(current);
    const packyGroups = getValidPackyGroups(uiState.packyCatalog);
    const configuredPackyGroups = isUnifiedPacky ? getConfiguredPackyGroupsUi(current.id) : [];
    const activeModelsFilter = isUnifiedPacky
      ? String(uiState.packyModelsGroupFilter || '__configured__')
      : '';
    const displayFetched = (() => {
      if (!isUnifiedPacky || activeModelsFilter === '__configured__') return fetched;
      if (activeModelsFilter === '__all__') {
        const union = new Set();
        for (const g of packyGroups) {
          for (const m of g.models || []) union.add(m);
        }
        return [...union].sort((a, b) => a.localeCompare(b));
      }
      const gm = current.groupModels?.[activeModelsFilter]?.fetchedModels;
      if (Array.isArray(gm) && gm.length > 0) return gm;
      const catG = packyGroups.find((g) => g.id.toLowerCase() === activeModelsFilter);
      return Array.isArray(catG?.models) ? catG.models : [];
    })();
    const displayFilteredModels = q
      ? displayFetched.filter((m) => m.toLowerCase().includes(q))
      : displayFetched;
    const displaySelectedSet = (() => {
      if (isUnifiedPacky && activeModelsFilter && !activeModelsFilter.startsWith('__')) {
        const gmSel = current.groupModels?.[activeModelsFilter]?.selectedModels;
        return new Set(
          Object.hasOwn(uiState.selectedModelsDraft, `${current.id}:${activeModelsFilter}`)
            ? uiState.selectedModelsDraft[`${current.id}:${activeModelsFilter}`]
            : Array.isArray(gmSel)
              ? gmSel
              : [],
        );
      }
      return selectedSet;
    })();
    const displayCheckboxes =
      displayFetched.length === 0
        ? `<div class="muted">${esc(tr('modelsEmptyHint'))}</div>`
        : `<div ${idAttrs("model-picker-container")}>${renderModelCheckboxesHtml(displayFilteredModels, displaySelectedSet, { disabled: configLocked })}</div>`;
    const packyModelFilterHtml = isUnifiedPacky
      ? `<div class="packy-group-filter-pills">
          <button type="button" class="pill-btn ${activeModelsFilter === '__configured__' ? 'active' : ''}" data-packy-model-filter="__configured__">${esc(tr('packyModelsFilterAllConfigured'))}</button>
          ${configuredPackyGroups
            .map((gId) => {
              const cnt =
                current.groupModels?.[gId]?.fetchedModels?.length ||
                packyGroups.find((g) => g.id.toLowerCase() === gId)?.modelCount ||
                0;
              return `<button type="button" class="pill-btn ${activeModelsFilter === gId ? 'active' : ''}" data-packy-model-filter="${esc(gId)}">${esc(gId)}${cnt > 0 ? ` (${cnt})` : ''}</button>`;
            })
            .join('')}
          <button type="button" class="pill-btn ${activeModelsFilter === '__all__' ? 'active' : ''}" data-packy-model-filter="__all__">${esc(tr('packyModelsFilterAllCatalog'))}</button>
        </div>`
      : '';
    const balAuth =
      (uiState.data.balanceAuth && Object.hasOwn(uiState.data.balanceAuth, current.id)
        ? uiState.data.balanceAuth[current.id]
        : null) || { configured: false, hasToken: false, maskedToken: '', userId: current.balanceUserId || '', consoleUrl: current.consoleUrl || '' };
    const packyMeta = uiState.data.packyMeta || {
      docsUrl: 'https://docs.packyapi.ai/',
      pricingUrl: 'https://www.packyapi.ai/pricing',
      monitorUrl: 'https://check.linux.do/group/Packy',
      consoleUrl: 'https://www.packyapi.ai',
    };
    const showClaudeFlags = providerUsesClaudeFlagsUi(current);
    const showSandboxFields = providerUsesSandboxUi(current);
    const isPaygCustom = !current.builtin && current.kind !== 'subscription';

    const hasCustomPackyGroup =
      Boolean(current.tokenGroup) &&
      !packyGroups.some((g) => g.id.toLowerCase() === String(current.tokenGroup).trim().toLowerCase());
    const packyGroupOptionsHtml =
      packyGroups.length > 0
        ? `<select ${idAttrs("prov-token-group-select")}${configLocked ? ' disabled' : ''}>
            <option value="">${esc(tr('packyTokenGroupPlaceholder'))}</option>
            ${hasCustomPackyGroup ? `<option value="${esc(current.tokenGroup)}" selected>${esc(current.tokenGroup)}</option>` : ''}
            ${packyGroups
              .map((g) => {
                const ratioTag = typeof g.ratio === 'number' && Number.isFinite(g.ratio) ? `x${g.ratio}` : '';
                const modeTag = g.thirdParty ? tr('packyGroupThirdPartyOk') : tr('packyGroupCliOnly');
                const label = `${g.id}${ratioTag ? ` (${ratioTag} · ${modeTag})` : ` (${modeTag})`}`;
                return `<option value="${esc(g.id)}" ${packyGroup === g.id.toLowerCase() ? 'selected' : ''}>${esc(label)}</option>`;
              })
              .join('')}
          </select>`
        : `<input type="text" ${idAttrs("prov-token-group")} value="${esc(current.tokenGroup || '')}" placeholder="${esc(tr('packyTokenGroupPlaceholder'))}"${configLocked ? ' disabled' : ''} />`;

    return `
      ${lockBanner}
      <div class="pills">${pills}</div>

      <section class="card">
        <div class="card-header">
          <div class="slot-title">
            <h2 class="card-title">${esc(current.name)}</h2>
            <span class="badge ${current.kind === 'subscription' ? 'badge-info' : 'badge-ok'}">
              ${esc(current.kind === 'subscription' ? tr('badgeSubCli') : tr('badgePaygCli'))}
            </span>
            ${current.cli === 'agy' ? renderInfoTip({ id: `prov-agy-info-${current.id}`, title: current.name, text: tr('agyChannelInfoHint') }) : ''}
            ${
              isPackyRestricted
                ? `<span class="badge badge-warn">${esc(tr('packyStrictCliBadge'))}</span>
                   ${renderInfoTip({ id: `prov-packy-strict-${current.id}`, title: tr('packyStrictCliBadge'), text: tr('packyStrictCliNotice', { group: packyGroup, cli: cliDisplayName(packyReqCli) }) })}`
                : ''
            }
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

        <div class="form-grid">
          ${
            !current.builtin
              ? `<div class="field">
                  <label>${esc(tr('providerName'))}</label>
                  <input type="text" ${idAttrs("prov-name")} value="${esc(current.name)}"${configLocked ? ' disabled' : ''} />
                  <div class="field-error" ${idAttrs("prov-name-err")}></div>
                </div>`
              : ''
          }

          <div class="field">
            <label>${esc(tr('statusLabel'))}</label>
            <select ${idAttrs("prov-enabled")}${configLocked ? ' disabled' : ''}>
              <option value="true" ${current.enabled ? 'selected' : ''}>${esc(tr('enable'))}</option>
              <option value="false" ${!current.enabled ? 'selected' : ''}>${esc(tr('disable'))}</option>
            </select>
          </div>

          ${
            !current.builtin && !(current.kind === 'subscription' && current.cli !== 'opencode')
              ? `<div class="field full">
                  <div class="field-label-row">
                    <label for="${domId("prov-baseurl")}">${esc(tr('baseUrlLabel'))}</label>
                    <button type="button" class="field-copy-btn" data-copy-baseurl="prov-baseurl">${esc(tr('copyBaseUrl'))}</button>
                  </div>
                  <input type="text" ${idAttrs("prov-baseurl")} value="${esc(current.baseUrl || '')}" data-default-url="${esc(current.defaultBaseUrl || '')}" placeholder="${esc(current.defaultBaseUrl || 'https://api.example.com/v1')}"${configLocked ? ' disabled' : ''} />
                  <div class="field-error" ${idAttrs("prov-url-err")}></div>
                  ${
                    isPacky
                      ? `<div class="inline-form mt-2">
                          <span class="muted">${esc(tr('packyEndpointQuickLabel'))}</span>
                          <button type="button" class="btn btn-sm" data-set-prov-endpoint="https://cf.api.fan"${configLocked ? ' disabled' : ''}>${esc(tr('packyEndpointGlobal'))}</button>
                          <button type="button" class="btn btn-sm" data-set-prov-endpoint="https://slb-v1.api.fan"${configLocked ? ' disabled' : ''}>${esc(tr('packyEndpointSlb'))}</button>
                        </div>`
                      : ''
                  }
                </div>
                ${
                  !isUnifiedPacky
                    ? `<div class="field">
                        <label>${esc(tr('wireApiLabel'))}</label>
                        <select ${idAttrs("prov-wire")}${configLocked ? ' disabled' : ''}>${renderWireOptions(current.wireApi)}</select>
                      </div>`
                    : ''
                }`
              : ''
          }

          ${
            isPacky && !isUnifiedPacky
              ? `<div class="field">
                  <label>${esc(tr('packyTokenGroupLabel'))}</label>
                  <div class="inline-form">
                    <span ${idAttrs("prov-token-group-slot")} class="packy-group-slot">${packyGroupOptionsHtml}</span>
                    <button type="button" class="btn btn-sm" ${idAttrs("btn-load-packy-groups")} ${uiState.packyCatalogLoading ? 'disabled' : ''}>
                      ${esc(uiState.packyCatalogLoading ? tr('packySyncingGroups') : tr('packySyncGroupsBtn'))}
                    </button>
                  </div>
                </div>`
              : ''
          }

          <div class="field">
            <label>${esc(tr('defaultModelLabel'))}</label>
            ${renderModelCombo({ inputId: 'prov-model', providerId: current.id, value: current.defaultModel || '', placeholder: tr('defaultModelPlaceholder'), disabled: configLocked })}
          </div>

          ${
            current.cli === 'agy'
              ? `<div class="field">
                  <div class="label-with-tip">
                    <label for="${domId("prov-quota-group")}">${esc(tr('quotaGroupOverride'))}</label>
                    ${renderInfoTip({ id: 'prov-quota-group', title: tr('quotaGroupOverride'), text: tr('quotaGroupHint') })}
                  </div>
                  <input type="text" ${idAttrs("prov-quota-group")} value="${esc(current.quotaGroupOverride || '')}" placeholder="${esc(tr('quotaGroupPlaceholder'))}"${configLocked ? ' disabled' : ''} />
                </div>
                <div class="field">
                  <div class="label-with-tip">
                    <label for="${domId("prov-agy-exec-mode")}">${esc(tr('agyExecModeLabel'))}</label>
                    ${renderInfoTip({ id: 'prov-agy-exec-mode', title: tr('agyExecModeLabel'), text: tr('agyExecModeHint') })}
                  </div>
                  <select ${idAttrs("prov-agy-exec-mode")}${configLocked ? ' disabled' : ''}>
                    <option value="auto" ${current.agyExecMode !== 'accept-edits' ? 'selected' : ''}>${esc(tr('agyExecModeAuto'))}</option>
                    <option value="accept-edits" ${current.agyExecMode === 'accept-edits' ? 'selected' : ''}>${esc(tr('agyExecModeAcceptEdits'))}</option>
                  </select>
                </div>
                <div class="field full">
                  <div class="label-with-tip">
                    <label class="model-check">
                      <input type="checkbox" ${idAttrs("prov-agy-credit-overages")} ${current.agyAllowCreditOverages ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                      <span>${esc(tr('agyAllowCreditOveragesLabel'))}</span>
                    </label>
                    ${renderInfoTip({ id: 'prov-agy-credit-overages', title: tr('agyAllowCreditOveragesLabel'), text: tr('agyAllowCreditOveragesHint') })}
                  </div>
                </div>`
              : ''
          }

          <div class="field">
            <div class="label-with-tip">
              <label for="${domId("prov-timeout")}">${esc(tr('timeoutLabel'))}</label>
              ${renderInfoTip({ id: 'prov-timeout', title: tr('timeoutLabel'), text: tr('timeoutHint') })}
            </div>
            <input type="number" ${idAttrs("prov-timeout")} min="30" max="1800" value="${esc(current.timeoutSec || 300)}"${configLocked ? ' disabled' : ''} />
          </div>

          ${
            isPaygCustom
              ? `<div class="field" ${idAttrs("prov-plan-sandbox-field")}${showSandboxFields ? '' : ' hidden'}>
                  <label>${esc(tr('planSandbox'))}</label>
                  <select ${idAttrs("prov-plan-sandbox")}${configLocked ? ' disabled' : ''}>
                    <option value="read-only" ${current.planSandbox === 'read-only' ? 'selected' : ''}>read-only</option>
                  </select>
                </div>

                <div class="field" ${idAttrs("prov-impl-sandbox-field")}${showSandboxFields ? '' : ' hidden'}>
                  <label>${esc(tr('implSandbox'))}</label>
                  <select ${idAttrs("prov-impl-sandbox")}${configLocked ? ' disabled' : ''}>
                    <option value="workspace-write" ${current.implementSandbox === 'workspace-write' ? 'selected' : ''}>workspace-write</option>
                    <option value="read-only" ${current.implementSandbox === 'read-only' ? 'selected' : ''}>read-only</option>
                  </select>
                </div>`
              : ''
          }

          ${
            isPacky
              ? `<div class="field full">
                  <label class="model-check">
                    <input type="checkbox" ${idAttrs("prov-endpoint-failover")} ${current.endpointFailover !== false ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                    <span>${esc(tr('packyEndpointFailoverLabel'))}</span>
                  </label>
                </div>`
              : ''
          }

          ${
            isPaygCustom
              ? `<div class="field full" ${idAttrs("prov-claude-flags-wrap")}${showClaudeFlags ? '' : ' hidden'}>
                  <label class="model-check">
                    <input type="checkbox" ${idAttrs("prov-disable-git")} ${current.disableGitInstructions !== false ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                    <span>${esc(tr('packyDisableGitLabel'))}</span>
                  </label>
                  <label class="model-check mt-2">
                    <input type="checkbox" ${idAttrs("prov-disable-1m")} ${current.disable1mContext ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                    <span>${esc(tr('packyDisable1mLabel'))}</span>
                  </label>
                </div>`
              : ''
          }
        </div>

        <div class="card-header">
          <div class="inline-form">
            <button type="button" class="btn btn-primary" ${idAttrs("btn-save-provider")}${configLocked ? ' disabled' : ''}>${esc(tr('save'))}</button>
            <button type="button" class="btn btn-ghost" data-goto-tab="keys" data-goto-key-pool="${esc(current.kind === 'payg' || current.cli === 'opencode' ? current.id : '__subscriptions__')}">${esc(tr('gotoKeys'))}</button>
          </div>
          ${
            !current.builtin
              ? `<button type="button" class="btn btn-danger btn-sm" ${idAttrs("btn-delete-provider")}${configLocked ? ' disabled' : ''}>${esc(tr('deleteProvider'))}</button>`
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
                  ${renderInfoTip({ id: 'prov-packy-bal-auth', title: tr('packyBalanceAuthTitle'), text: tr('packyBalanceAuthHint') })}
                </div>
              </div>
              <div class="form-grid">
                <div class="field">
                  <label>${esc(tr('packyConsoleUrlLabel'))}</label>
                  <input type="text" ${idAttrs("prov-console-url")} value="${esc(balAuth.consoleUrl || packyMeta.consoleUrl)}" placeholder="https://www.packyapi.ai"${configLocked ? ' disabled' : ''} />
                </div>
                <div class="field">
                  <label>${esc(tr('packyUserIdLabel'))}</label>
                  <input type="text" ${idAttrs("prov-balance-uid")} value="${esc(balAuth.userId || '')}" placeholder="12345"${configLocked ? ' disabled' : ''} />
                </div>
                <div class="field full">
                  <label>${esc(tr('packySystemTokenLabel'))}</label>
                  <input type="password" ${idAttrs("prov-system-token")} value="" placeholder="${esc(balAuth.hasToken ? balAuth.maskedToken : tr('packySystemTokenPlaceholder'))}" autocomplete="off"${configLocked ? ' disabled' : ''} />
                </div>
              </div>
              <div class="inline-form">
                <button type="button" class="btn btn-primary btn-sm" ${idAttrs("btn-save-balance-auth")}${configLocked ? ' disabled' : ''}>${esc(tr('packySaveBalanceAuth'))}</button>
                ${
                  balAuth.configured || balAuth.hasToken || balAuth.userId
                    ? `<button type="button" class="btn btn-danger btn-sm" ${idAttrs("btn-clear-balance-auth")}${configLocked ? ' disabled' : ''}>${esc(tr('packyClearBalanceAuth'))}</button>`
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
            <p class="card-sub" ${idAttrs("model-catalog-stats")}>
              ${esc(tr('modelsStats', { cached: isUnifiedPacky ? displayFetched.length : fetched.length, selected: isUnifiedPacky ? displaySelectedSet.size : selectedSet.size }))}
              ${formatQueryTime(current.modelsFetchedAt) ? ` · ${esc(formatQueryTime(current.modelsFetchedAt))}` : ''}
            </p>
          </div>
          <button type="button" class="btn btn-sm" ${idAttrs("btn-fetch-models")}>${esc(tr('fetchModels'))}</button>
        </div>

        <div ${idAttrs("model-catalog-body")}>
          ${packyModelFilterHtml}
          ${
            displayFetched.length > 0
              ? `<input type="text" ${idAttrs("model-search-input")} value="${esc(uiState.modelSearch)}" placeholder="${esc(tr('filterModelsPlaceholder'))}" />`
              : ''
          }
          ${isUnifiedPacky ? displayCheckboxes : modelCheckboxes}
          ${
            (isUnifiedPacky ? displayFetched.length : fetched.length) > 0
              ? renderModelPickerFooterHtml({
                  allModels: isUnifiedPacky ? displayFetched : fetched,
                  filteredModels: isUnifiedPacky ? displayFilteredModels : filteredModels,
                  selectedSet: isUnifiedPacky ? displaySelectedSet : selectedSet,
                  hasFilter: Boolean(q),
                  disabled: configLocked,
                })
              : ''
          }
        </div>
      </section>`;
  }


  function bindProvidersTabEvents() {
  // ---- TAB 2 EVENTS ----
  panelRoot.querySelectorAll('[data-select-provider]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.providerPickerMode = null;
      uiState.selectedProvider = btn.dataset.selectProvider;
      uiState.modelSearch = '';
      render();
    });
  });

  byId('btn-open-add-provider')?.addEventListener('click', () => {
    uiState.providerPickerMode = 'list';
    uiState.providerPickerSearch = '';
    render();
  });

  byId('btn-picker-back')?.addEventListener('click', () => {
    uiState.providerPickerMode = null;
    render();
  });

  byId('btn-form-back')?.addEventListener('click', () => {
    uiState.providerPickerMode = 'list';
    render();
  });

  byId('btn-cancel-add-provider')?.addEventListener('click', () => {
    uiState.providerPickerMode = null;
    render();
  });

  byId('picker-search-input')?.addEventListener('input', (ev) => {
    uiState.providerPickerSearch = ev.target.value;
    const container = byId('picker-list-container');
    if (!container) return;
    container.innerHTML = renderProviderPickerItemsHtml();
    invalidateRenderCache?.();
    container.querySelectorAll('[data-pick-template]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tpl = (Array.isArray(uiState.data.providerTemplates) ? uiState.data.providerTemplates : []).find((x) => x && x.id === btn.dataset.pickTemplate);
        if (!tpl) return;
        uiState.providerDraft = {
          templateId: tpl.id,
          name: tpl.name,
          kind: tpl.kind || 'payg',
          cli: tpl.cli || 'auto',
          defaultBaseUrl: tpl.defaultBaseUrl,
          baseUrl: '',
          wireApi: tpl.wireApi || 'chat',
          tokenGroup: tpl.tokenGroup || '',
          unifiedGroups: Boolean(tpl.unifiedGroups),
          timeoutSec: 300,
        };
        uiState.providerPickerMode = 'form';
        render();
      });
    });
  });

  byId('btn-pick-custom')?.addEventListener('click', () => {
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
      const tpl = (Array.isArray(uiState.data.providerTemplates) ? uiState.data.providerTemplates : []).find((x) => x && x.id === btn.dataset.pickTemplate);
      if (!tpl) return;
      uiState.providerDraft = {
        templateId: tpl.id,
        name: tpl.name,
        kind: tpl.kind || 'payg',
        cli: tpl.cli || 'auto',
        defaultBaseUrl: tpl.defaultBaseUrl,
        baseUrl: '',
        wireApi: tpl.wireApi || 'chat',
        tokenGroup: tpl.tokenGroup || '',
        unifiedGroups: Boolean(tpl.unifiedGroups),
        timeoutSec: 300,
      };
      uiState.providerPickerMode = 'form';
      render();
    });
  });

  panelRoot.querySelectorAll('[data-copy-baseurl]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const input = byId(btn.dataset.copyBaseurl || '');
      const target = resolveCopyBaseUrlTarget(input);
      if (!target) {
        showToast(tr('toastBaseUrlEmpty'));
        return;
      }
      const ok = await copyTextToClipboard(target);
      showToast(ok ? tr('toastBaseUrlCopied') : tr('actionFailed'));
    });
  });

  panelRoot.querySelectorAll('[data-set-add-endpoint]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.setAddEndpoint || '';
      const input = byId('add-prov-baseurl');
      if (input) input.value = url;
      if (uiState.providerDraft) uiState.providerDraft.baseUrl = url;
      const errEl = byId('add-prov-url-err');
      if (errEl) errEl.textContent = '';
      const confirmBtn = byId('btn-confirm-add-provider');
      if (confirmBtn && !isConfigLockedByActiveRun() && !isDuplicateProviderName(byId('add-prov-name')?.value || '')) {
        confirmBtn.disabled = false;
      }
    });
  });

  byId('add-prov-wire')?.addEventListener('change', (ev) => {
    const newWire = ev.target.value;
    if (!uiState.providerDraft) return;
    uiState.providerDraft.wireApi = newWire;
    const tpl = (Array.isArray(uiState.data?.providerTemplates) ? uiState.data.providerTemplates : []).find((x) => x && x.id === uiState.providerDraft.templateId);
    const mappedUrl =
      (tpl?.wireBaseUrls && Object.hasOwn(tpl.wireBaseUrls, newWire) ? tpl.wireBaseUrls[newWire] : '') ||
      tpl?.defaultBaseUrl ||
      '';
    if (mappedUrl) {
      uiState.providerDraft.defaultBaseUrl = mappedUrl;
      const input = byId('add-prov-baseurl');
      if (input) {
        input.placeholder = mappedUrl;
        input.dataset.defaultUrl = mappedUrl;
      }
    }
  });

  byId('add-prov-token-group')?.addEventListener('input', (ev) => {
    if (uiState.providerDraft) uiState.providerDraft.tokenGroup = ev.target.value;
  });

  const parseClampedTimeoutSec = (raw, fallback = 300) => {
    if (raw === '' || raw === null || raw === undefined || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(1800, Math.max(30, Math.round(n))) : fallback;
  };

  byId('add-prov-timeout')?.addEventListener('input', (ev) => {
    if (uiState.providerDraft) uiState.providerDraft.timeoutSec = parseClampedTimeoutSec(ev.target.value, 300);
  });

  byId('add-prov-baseurl')?.addEventListener('input', (ev) => {
    const val = ev.target.value.trim();
    if (uiState.providerDraft) uiState.providerDraft.baseUrl = val;
    const urlBad = isPackyConsoleUrlUi(val);
    const errEl = byId('add-prov-url-err');
    const confirmBtn = byId('btn-confirm-add-provider');
    if (errEl) errEl.textContent = urlBad ? tr('packyConsoleUrlErr') : '';
    if (confirmBtn) {
      confirmBtn.disabled = urlBad || isConfigLockedByActiveRun() || isDuplicateProviderName(byId('add-prov-name')?.value || '');
    }
  });

  const syncEditProviderSaveBtn = () => {
    const nameEl = byId('prov-name');
    const urlEl = byId('prov-baseurl');
    const nameErrEl = byId('prov-name-err');
    const urlErrEl = byId('prov-url-err');
    const saveBtn = byId('btn-save-provider');
    const nameVal = nameEl?.value || '';
    const urlVal = urlEl?.value.trim() || '';
    const dup = nameEl ? isDuplicateProviderName(nameVal, uiState.selectedProvider) : false;
    const urlBad = urlEl ? isPackyConsoleUrlUi(urlVal) : false;
    if (nameErrEl) nameErrEl.textContent = dup ? tr('duplicateNameErr', { name: nameVal.trim() }) : '';
    if (urlErrEl) urlErrEl.textContent = urlBad ? tr('packyConsoleUrlErr') : '';
    if (saveBtn) saveBtn.disabled = dup || urlBad || isConfigLockedByActiveRun();
  };

  panelRoot.querySelectorAll('[data-set-prov-endpoint]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.setProvEndpoint || '';
      const input = byId('prov-baseurl');
      if (input) input.value = url;
      syncEditProviderSaveBtn();
    });
  });

  byId('prov-wire')?.addEventListener('change', (ev) => {
    const newWire = ev.target.value;
    const providers = uiState.data?.config?.providers;
    const prov = providers && Object.hasOwn(providers, uiState.selectedProvider) ? providers[uiState.selectedProvider] : null;
    if (!prov || prov.builtin) return;
    const claudeWrap = byId('prov-claude-flags-wrap');
    if (claudeWrap) claudeWrap.hidden = !providerUsesClaudeFlagsUi(prov, newWire);
    const planSbField = byId('prov-plan-sandbox-field');
    if (planSbField) planSbField.hidden = !providerUsesSandboxUi(prov, newWire);
    const implSbField = byId('prov-impl-sandbox-field');
    if (implSbField) implSbField.hidden = !providerUsesSandboxUi(prov, newWire);
    if (!prov.templateId) return;
    const tpl = (Array.isArray(uiState.data?.providerTemplates) ? uiState.data.providerTemplates : []).find((x) => x && x.id === prov.templateId);
    const mappedUrl =
      (tpl?.wireBaseUrls && Object.hasOwn(tpl.wireBaseUrls, newWire) ? tpl.wireBaseUrls[newWire] : '') ||
      tpl?.defaultBaseUrl ||
      '';
    const input = byId('prov-baseurl');
    if (input && mappedUrl) {
      input.placeholder = mappedUrl;
      input.dataset.defaultUrl = mappedUrl;
    }
  });

  byId('prov-baseurl')?.addEventListener('input', syncEditProviderSaveBtn);

  byId('btn-load-packy-groups')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const pid = uiState.selectedProvider;
    const seq = ++uiState.packyCatalogReqSeq;
    const loadSeq = ++uiState.packyCatalogLoadSeq;
    uiState.packyCatalogLoading = true;
    const prevLabel = btn?.textContent || '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = tr('packySyncingGroups');
    }
    const epoch = uiState.stateEpoch;
    try {
      const res = await callTool('app_get_packy_catalog', { forceRefresh: true });
      if (seq === uiState.packyCatalogReqSeq && epoch === uiState.stateEpoch) {
        if (res.ok && res.catalog) {
          uiState.packyCatalog = res.catalog;
          showToast(tr('toastPackyGroupsLoaded', { count: getValidPackyGroups(res.catalog).length }));
          const livePid = uiState.selectedProvider;
          const liveProv =
            uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, livePid)
              ? uiState.data.config.providers[livePid]
              : null;
          if (uiState.tab === 'providers' && liveProv && isPackyProviderUi(liveProv)) {
            patchPackyGroupControlInPlace(livePid);
          }
        } else {
          showToast(res.error || tr('actionFailed'));
        }
      }
    } catch (e) {
      if (seq === uiState.packyCatalogReqSeq && epoch === uiState.stateEpoch) {
        showToast(e?.message || tr('actionFailed'));
      }
    } finally {
      if (loadSeq === uiState.packyCatalogLoadSeq) {
        uiState.packyCatalogLoading = false;
        const liveBtn = byId('btn-load-packy-groups');
        if (liveBtn && liveBtn.isConnected) {
          liveBtn.disabled = false;
          liveBtn.textContent = tr('packySyncGroupsBtn');
        }
        if (btn && btn.isConnected && btn !== liveBtn) {
          btn.disabled = false;
          btn.textContent = prevLabel;
        }
      }
    }
  });

  const bindPackyGroupSelectChange = () => {
    byId('prov-token-group-select')?.addEventListener('change', (ev) => {
      const chosen = ev.target.value;
      const g = getValidPackyGroups(uiState.packyCatalog).find((x) => x.id === chosen);
      const wireEl = byId('prov-wire');
      if (g?.recommendedWireApi && wireEl) {
        wireEl.value = g.recommendedWireApi;
        wireEl.dispatchEvent(new Event('change'));
      }
    });
  };
  bindPackyGroupSelectChange();
  byId('prov-token-group')?.addEventListener('input', (ev) => {
    if (ev.currentTarget?.dataset) ev.currentTarget.dataset.userEdited = '1';
  });

  const patchPackyGroupControlInPlace = (pid) => {
    const slotEl = byId('prov-token-group-slot');
    const current =
      uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
        ? uiState.data.config.providers[pid]
        : null;
    if (!slotEl || !current) return;
    const selectEl = byId('prov-token-group-select');
    const inputEl = byId('prov-token-group');
    const prevVal = selectEl
      ? String(selectEl.value ?? '').trim()
      : inputEl?.dataset?.userEdited === '1'
        ? String(inputEl.value ?? '').trim()
        : String(inputEl?.value || current.tokenGroup || getPackyGroupUi(current) || '').trim();
    const prevLower = String(prevVal).trim().toLowerCase();
    const groups = getValidPackyGroups(uiState.packyCatalog);
    const locked = isConfigLockedByActiveRun();
    if (groups.length > 0) {
      const hasCustom =
        Boolean(prevVal) && !groups.some((g) => g.id.toLowerCase() === prevLower);
      slotEl.innerHTML = `<select ${idAttrs("prov-token-group-select")}${locked ? ' disabled' : ''}>
        <option value="">${esc(tr('packyTokenGroupPlaceholder'))}</option>
        ${hasCustom ? `<option value="${esc(prevVal)}" selected>${esc(prevVal)}</option>` : ''}
        ${groups
          .map((g) => {
            const ratioTag = typeof g.ratio === 'number' && Number.isFinite(g.ratio) ? `x${g.ratio}` : '';
            const modeTag = g.thirdParty ? tr('packyGroupThirdPartyOk') : tr('packyGroupCliOnly');
            const label = `${g.id}${ratioTag ? ` (${ratioTag} · ${modeTag})` : ` (${modeTag})`}`;
            return `<option value="${esc(g.id)}" ${prevLower === g.id.toLowerCase() ? 'selected' : ''}>${esc(label)}</option>`;
          })
          .join('')}
      </select>`;
      invalidateRenderCache?.();
      bindPackyGroupSelectChange();
    }
  };

  byId('btn-save-balance-auth')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const pid = uiState.selectedProvider;
    const consoleUrl = byId('prov-console-url')?.value.trim() || '';
    const userId = byId('prov-balance-uid')?.value.trim() || '';
    const systemAccessToken = byId('prov-system-token')?.value.trim() || '';
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const res = await callTool('app_save_balance_auth', {
          providerId: pid,
          action: 'save',
          consoleUrl,
          userId,
          ...(systemAccessToken ? { systemAccessToken } : {}),
        });
        if (epoch !== uiState.stateEpoch) return;
        if (res.config) uiState.data.config = res.config;
        if (res.keys) uiState.data.keys = res.keys;
        if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
        if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
        if (res.packyCatalog) uiState.packyCatalog = res.packyCatalog;
        const matched = res.consoleGroupSync?.matchedCount || 0;
        showToast(matched > 0 ? tr('toastPackyConsoleSynced', { count: matched }) : tr('toastBalanceAuthSaved'));
        renderAfterMutation(startTab, { preserveView: false });
      },
      { configLockedAction: true },
    );
  });

  byId('btn-clear-balance-auth')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const pid = uiState.selectedProvider;
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const res = await callTool('app_save_balance_auth', { providerId: pid, action: 'clear' });
        if (epoch !== uiState.stateEpoch) return;
        if (res.config) uiState.data.config = res.config;
        if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
        if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
        showToast(tr('toastBalanceAuthCleared'));
        renderAfterMutation(startTab, { preserveView: false });
      },
      { configLockedAction: true },
    );
  });

  byId('add-prov-name')?.addEventListener('input', (ev) => {
    const val = ev.target.value;
    if (uiState.providerDraft) uiState.providerDraft.name = val;
    const dup = isDuplicateProviderName(val);
    const urlBad = isPackyConsoleUrlUi(byId('add-prov-baseurl')?.value.trim() || '');
    const errEl = byId('add-prov-name-err');
    const confirmBtn = byId('btn-confirm-add-provider');
    if (errEl) errEl.textContent = dup ? tr('duplicateNameErr', { name: val.trim() }) : '';
    if (confirmBtn) confirmBtn.disabled = dup || urlBad || isConfigLockedByActiveRun();
  });

  byId('btn-confirm-add-provider')?.addEventListener('click', async (ev) => {
    const name = byId('add-prov-name')?.value.trim() || '';
    if (!name) return showToast(tr('toastEnterProviderName'));
    if (isDuplicateProviderName(name)) return showToast(tr('duplicateNameErr', { name }));
    const baseUrl = byId('add-prov-baseurl')?.value.trim() || '';
    if (isPackyConsoleUrlUi(baseUrl)) return showToast(tr('packyConsoleUrlErr'));
    const wireEl = byId('add-prov-wire');
    const tokenGroupEl = byId('add-prov-token-group');
    const payload = {
      templateId: uiState.providerDraft?.templateId || 'custom',
      name,
      baseUrl,
      ...(wireEl ? { wireApi: wireEl.value || 'chat' } : {}),
      ...(tokenGroupEl ? { tokenGroup: tokenGroupEl.value.trim() } : {}),
      timeoutSec: parseClampedTimeoutSec(byId('add-prov-timeout')?.value, 300),
    };
    const startTab = uiState.tab;
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const res = await callTool('app_add_provider', payload);
        if (epoch !== uiState.stateEpoch) return;
        uiState.data.config = res.config;
        uiState.keysReqSeq += 1;
        uiState.data.keys = res.keys;
        if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
        const userNavigatedAndEditing =
          (uiState.tab !== startTab || uiState.providerPickerMode !== 'form') &&
          (isEditingFormInput() || uiState.editingSlot || uiState.dragging);
        showToast(tr('toastProviderAdded', { name: res.provider.name }));
        if (!userNavigatedAndEditing) {
          uiState.selectedProvider = res.provider.id;
          uiState.providerPickerMode = null;
          uiState.providerDraft = null;
          render();
        } else if (uiState.dragging) {
          uiState.pendingRenderAfterDrag = true;
        } else {
          uiState.pendingRenderAfterEdit = true;
        }
      },
      { configLockedAction: true },
    );
  });

  byId('prov-name')?.addEventListener('input', syncEditProviderSaveBtn);

  byId('btn-save-provider')?.addEventListener('click', async (ev) => {
    const pid = uiState.selectedProvider;
    const enabledEl = byId('prov-enabled');
    const modelEl = byId('prov-model');
    const timeoutEl = byId('prov-timeout');
    if (!enabledEl || !modelEl || !timeoutEl) return;
    const patch = {
      enabled: enabledEl.value === 'true',
      defaultModel: modelEl.value.trim(),
      timeoutSec: parseClampedTimeoutSec(timeoutEl.value, 300),
    };
    const planSbField = byId('prov-plan-sandbox-field');
    const planSbEl = byId('prov-plan-sandbox');
    if (planSbEl && !planSbField?.hidden) patch.planSandbox = planSbEl.value;
    const implSbField = byId('prov-impl-sandbox-field');
    const implSbEl = byId('prov-impl-sandbox');
    if (implSbEl && !implSbField?.hidden) patch.implementSandbox = implSbEl.value;
    const nameEl = byId('prov-name');
    if (nameEl) {
      const nm = nameEl.value.trim();
      if (!nm) return showToast(tr('toastEnterProviderName'));
      if (isDuplicateProviderName(nm, pid)) return showToast(tr('duplicateNameErr', { name: nm }));
      patch.name = nm;
    }
    const baseEl = byId('prov-baseurl');
    if (baseEl) {
      const nextUrl = baseEl.value.trim();
      if (isPackyConsoleUrlUi(nextUrl)) return showToast(tr('packyConsoleUrlErr'));
      patch.baseUrl = nextUrl;
    }
    const wireEl = byId('prov-wire');
    if (wireEl && !wireEl.disabled) patch.wireApi = wireEl.value;
    const tgSelect = byId('prov-token-group-select');
    const tgInput = byId('prov-token-group');
    if (tgSelect) patch.tokenGroup = tgSelect.value.trim();
    else if (tgInput) patch.tokenGroup = tgInput.value.trim();
    const epFailoverEl = byId('prov-endpoint-failover');
    if (epFailoverEl) patch.endpointFailover = epFailoverEl.checked;
    const claudeWrap = byId('prov-claude-flags-wrap');
    if (claudeWrap && !claudeWrap.hidden) {
      const disableGitEl = byId('prov-disable-git');
      if (disableGitEl) patch.disableGitInstructions = disableGitEl.checked;
      const disable1mEl = byId('prov-disable-1m');
      if (disable1mEl) patch.disable1mContext = disable1mEl.checked;
    }
    const qgEl = byId('prov-quota-group');
    if (qgEl) patch.quotaGroupOverride = qgEl.value.trim();
    const agyCreditEl = byId('prov-agy-credit-overages');
    if (agyCreditEl) patch.agyAllowCreditOverages = agyCreditEl.checked;
    const agyExecEl = byId('prov-agy-exec-mode');
    if (agyExecEl) patch.agyExecMode = agyExecEl.value === 'accept-edits' ? 'accept-edits' : 'auto';

    const startTab = uiState.tab;
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
        const res = await callTool('app_save_provider', { providerId: pid, patch });
        if (epoch !== uiState.stateEpoch) return;
        uiState.data.config = res.config;
        if (res.keys) uiState.data.keys = res.keys;
        if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
        if (res.cooldowns) {
          uiState.data.cooldowns = filterStaleIncomingCooldowns(res.cooldowns, epoch, startCooldownCompletionSeq);
        }
        if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
        if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
        showToast(tr('toastProviderSaved'));
        const userNavigatedAndEditing =
          (uiState.tab !== startTab || uiState.selectedProvider !== pid) &&
          (isEditingFormInput() || uiState.editingSlot || uiState.dragging);
        if (!userNavigatedAndEditing) {
          render();
        } else if (uiState.dragging) {
          uiState.pendingRenderAfterDrag = true;
        } else {
          uiState.pendingRenderAfterEdit = true;
        }
      },
      { configLockedAction: true },
    );
  });

  byId('btn-delete-provider')?.addEventListener('click', async (ev) => {
    const pid = uiState.selectedProvider;
    const startTab = uiState.tab;
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
        const res = await callTool('app_delete_provider', { providerId: pid });
        if (epoch !== uiState.stateEpoch) return;
        uiState.data.config = res.config;
        uiState.keysReqSeq += 1;
        uiState.data.keys = res.keys;
        if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
        if (res.cooldowns) {
          uiState.data.cooldowns = filterStaleIncomingCooldowns(res.cooldowns, epoch, startCooldownCompletionSeq);
        }
        if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
        if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
        delete uiState.selectedModelsDraft[pid];
        const defaultProviderId =
          typeof platformProfile !== 'undefined' && platformProfile?.builtinProviderId !== undefined
            ? String(platformProfile.builtinProviderId)
            : 'agy';
        if (
          uiState.selectedProvider === pid ||
          !(res.config?.providers && Object.hasOwn(res.config.providers, uiState.selectedProvider))
        ) {
          uiState.selectedProvider = defaultProviderId;
        }
        showToast(tr('toastProviderDeleted'));
        const userNavigatedAndEditing =
          (uiState.tab !== startTab || uiState.selectedProvider !== defaultProviderId) &&
          (isEditingFormInput() || uiState.editingSlot || uiState.dragging);
        if (!userNavigatedAndEditing) {
          render();
        } else if (uiState.dragging) {
          uiState.pendingRenderAfterDrag = true;
        } else {
          uiState.pendingRenderAfterEdit = true;
        }
      },
      { configLockedAction: true },
    );
  });

  byId('btn-keys-add-provider')?.addEventListener('click', () => {
    uiState.providerPickerMode = 'list';
    uiState.providerPickerSearch = '';
    setTab('providers');
  });

  panelRoot.querySelectorAll('[data-packy-model-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.packyModelsGroupFilter = btn.dataset.packyModelFilter || '__configured__';
      uiState.modelSearch = '';
      render({ preserveView: true });
    });
  });

  const resolveActiveModelCatalogScope = (pid) => {
    const current =
      uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
        ? uiState.data.config.providers[pid]
        : null;
    if (!current) return null;
    const isUni = isUnifiedPackyProviderUi(current);
    const filterMode = isUni ? String(uiState.packyModelsGroupFilter || '__configured__') : '';
    const activeGroup = filterMode && !filterMode.startsWith('__') ? filterMode.toLowerCase() : '';
    const draftKey = activeGroup ? `${pid}:${activeGroup}` : pid;
    let allModels = Array.isArray(current.fetchedModels)
      ? current.fetchedModels.filter((m) => typeof m === 'string' && m)
      : [];
    if (isUni && filterMode && filterMode !== '__configured__') {
      if (filterMode === '__all__') {
        const union = new Set();
        for (const g of getValidPackyGroups(uiState.packyCatalog)) {
          for (const m of g.models || []) union.add(m);
        }
        allModels = [...union].sort((a, b) => a.localeCompare(b));
      } else {
        const gm = current.groupModels?.[activeGroup]?.fetchedModels;
        allModels = Array.isArray(gm) && gm.length > 0
          ? gm
          : getValidPackyGroups(uiState.packyCatalog).find((g) => g.id.toLowerCase() === activeGroup)?.models || [];
      }
    }
    const q = uiState.modelSearch.trim().toLowerCase();
    const filteredModels = q ? allModels.filter((m) => m.toLowerCase().includes(q)) : allModels;
    return { current, activeGroup, draftKey, allModels, filteredModels, hasFilter: Boolean(q) };
  };

  const syncModelDraftFromContainer = (pid, container) => {
    if (!pid) return null;
    const scope = resolveActiveModelCatalogScope(pid);
    if (!scope) return null;
    const { current, activeGroup, draftKey } = scope;
    const base =
      Object.hasOwn(uiState.selectedModelsDraft, draftKey) && Array.isArray(uiState.selectedModelsDraft[draftKey])
        ? uiState.selectedModelsDraft[draftKey].filter((m) => typeof m === 'string' && m)
        : activeGroup
          ? Array.isArray(current?.groupModels?.[activeGroup]?.selectedModels)
            ? current.groupModels[activeGroup].selectedModels.filter((m) => typeof m === 'string' && m)
            : []
          : Array.isArray(current?.selectedModels)
            ? current.selectedModels.filter((m) => typeof m === 'string' && m)
            : [];
    const selectedSet = new Set(base);
    if (container) {
      container.querySelectorAll('.chk-model').forEach((chk) => {
        if (chk.checked) selectedSet.add(chk.value);
        else selectedSet.delete(chk.value);
      });
    }
    uiState.selectedModelsDraft[draftKey] = [...selectedSet];
    return selectedSet;
  };

  const updateModelPickerStatsAndButtons = (pid, selectedSet) => {
    const scope = resolveActiveModelCatalogScope(pid);
    if (!scope || !selectedSet) return;
    const { current, allModels, filteredModels, hasFilter } = scope;
    const targetModels = hasFilter ? filteredModels : allModels;
    let selectedInTarget = 0;
    for (const m of targetModels) {
      if (selectedSet.has(m)) selectedInTarget++;
    }
    const locked = isConfigLockedByActiveRun();
    const statsEl = byId('model-catalog-stats');
    if (statsEl) {
      const ts = formatQueryTime(current.modelsFetchedAt);
      statsEl.textContent = `${tr('modelsStats', { cached: allModels.length, selected: selectedSet.size })}${ts ? ` · ${ts}` : ''}`;
    }
    const selectAllBtn = byId('btn-select-all-models');
    if (selectAllBtn) {
      selectAllBtn.textContent = tr(hasFilter ? 'selectFilteredModels' : 'selectAllModels');
      selectAllBtn.disabled = locked || targetModels.length === 0 || selectedInTarget === targetModels.length;
    }
    const clearBtn = byId('btn-clear-selected-models');
    if (clearBtn) {
      clearBtn.textContent = tr(hasFilter ? 'clearFilteredModels' : 'clearSelectedModels');
      clearBtn.disabled = locked || (hasFilter ? selectedInTarget === 0 : selectedSet.size === 0);
    }
    invalidateRenderCache?.();
  };

  const syncRenderedCheckboxes = (container, selectedSet) => {
    if (!container || !selectedSet) return;
    container.querySelectorAll('.chk-model').forEach((chk) => {
      const checked = selectedSet.has(chk.value);
      chk.checked = checked;
      chk.closest('.model-check')?.classList.toggle('is-selected', checked);
    });
  };

  const bindModelCatalogControls = () => {
    byId('model-picker-container')?.addEventListener('change', (ev) => {
      if (!ev.target?.classList?.contains('chk-model')) return;
      ev.target.closest('.model-check')?.classList.toggle('is-selected', Boolean(ev.target.checked));
      const selectedSet = syncModelDraftFromContainer(uiState.selectedProvider, ev.currentTarget);
      updateModelPickerStatsAndButtons(uiState.selectedProvider, selectedSet);
    });

    byId('model-search-input')?.addEventListener('input', (ev) => {
      uiState.modelSearch = ev.target.value;
      const container = byId('model-picker-container');
      const pid = uiState.selectedProvider;
      const scope = resolveActiveModelCatalogScope(pid);
      if (!container || !scope) return;
      const selectedSet = syncModelDraftFromContainer(pid, container);
      container.innerHTML = renderModelCheckboxesHtml(scope.filteredModels, selectedSet, { disabled: isConfigLockedByActiveRun() });
      invalidateRenderCache?.();
      updateModelPickerStatsAndButtons(pid, selectedSet);
    });

    byId('btn-select-all-models')?.addEventListener('click', () => {
      if (isConfigLockedByActiveRun()) return;
      const pid = uiState.selectedProvider;
      const container = byId('model-picker-container');
      const scope = resolveActiveModelCatalogScope(pid);
      if (!scope) return;
      const selectedSet = syncModelDraftFromContainer(pid, container);
      if (!selectedSet) return;
      const targetModels = scope.hasFilter ? scope.filteredModels : scope.allModels;
      for (const m of targetModels) selectedSet.add(m);
      uiState.selectedModelsDraft[scope.draftKey] = [...selectedSet];
      syncRenderedCheckboxes(container, selectedSet);
      updateModelPickerStatsAndButtons(pid, selectedSet);
    });

    byId('btn-clear-selected-models')?.addEventListener('click', () => {
      if (isConfigLockedByActiveRun()) return;
      const pid = uiState.selectedProvider;
      const container = byId('model-picker-container');
      const scope = resolveActiveModelCatalogScope(pid);
      if (!scope) return;
      const selectedSet = syncModelDraftFromContainer(pid, container);
      if (!selectedSet) return;
      if (scope.hasFilter) {
        for (const m of scope.filteredModels) selectedSet.delete(m);
      } else {
        selectedSet.clear();
      }
      uiState.selectedModelsDraft[scope.draftKey] = [...selectedSet];
      syncRenderedCheckboxes(container, selectedSet);
      updateModelPickerStatsAndButtons(pid, selectedSet);
    });

    byId('btn-save-selected-models')?.addEventListener('click', async (ev) => {
      const startTab = uiState.tab;
      const pid = uiState.selectedProvider;
      const current =
        uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
          ? uiState.data.config.providers[pid]
          : null;
      const activeGroup =
        isUnifiedPackyProviderUi(current) &&
        uiState.packyModelsGroupFilter &&
        !String(uiState.packyModelsGroupFilter).startsWith('__')
          ? String(uiState.packyModelsGroupFilter).toLowerCase()
          : '';
      const container = byId('model-picker-container');
      const selectedSet =
        syncModelDraftFromContainer(pid, container) ||
        new Set(
          activeGroup
            ? current?.groupModels?.[activeGroup]?.selectedModels || []
            : current?.selectedModels || [],
        );
      let patch;
      if (activeGroup) {
        const nextGm = structuredClone(current?.groupModels || {});
        const catG = getValidPackyGroups(uiState.packyCatalog).find((g) => g.id.toLowerCase() === activeGroup);
        nextGm[activeGroup] = {
          fetchedModels: Array.isArray(nextGm[activeGroup]?.fetchedModels) && nextGm[activeGroup].fetchedModels.length > 0
            ? nextGm[activeGroup].fetchedModels
            : catG?.models || [],
          selectedModels: [...selectedSet],
        };
        const selUnion = new Set();
        for (const gm of Object.values(nextGm)) {
          for (const m of gm?.selectedModels || []) selUnion.add(m);
        }
        patch = {
          groupModels: nextGm,
          selectedModels: [...selUnion].sort((a, b) => a.localeCompare(b)),
        };
      } else {
        patch = { selectedModels: [...selectedSet] };
      }
      await runMutation(
        ev.currentTarget,
        async (epoch) => {
          const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
          const res = await callTool('app_save_provider', {
            providerId: pid,
            patch,
          });
          if (epoch !== uiState.stateEpoch) return;
          uiState.data.config = res.config;
          if (res.cooldowns) {
            uiState.data.cooldowns = filterStaleIncomingCooldowns(res.cooldowns, epoch, startCooldownCompletionSeq);
          }
          delete uiState.selectedModelsDraft[activeGroup ? `${pid}:${activeGroup}` : pid];
          showToast(tr('toastModelsSaved'));
          renderAfterMutation(startTab, { preserveView: false });
        },
        { configLockedAction: true },
      );
    });
  };
  bindModelCatalogControls();

  const patchModelCatalogInPlace = (pid) => {
    const current =
      uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
        ? uiState.data.config.providers[pid]
        : null;
    const statsEl = byId('model-catalog-stats');
    const bodyEl = byId('model-catalog-body');
    if (!current || !bodyEl) return;
    const fetched = Array.isArray(current.fetchedModels)
      ? current.fetchedModels.filter((m) => typeof m === 'string' && m)
      : [];
    const selectedArr =
      Object.hasOwn(uiState.selectedModelsDraft, pid) && Array.isArray(uiState.selectedModelsDraft[pid])
        ? uiState.selectedModelsDraft[pid].filter((m) => typeof m === 'string' && m)
        : Array.isArray(current.selectedModels)
          ? current.selectedModels.filter((m) => typeof m === 'string' && m)
          : [];
    const selectedSet = new Set(selectedArr);
    const q = uiState.modelSearch.trim().toLowerCase();
    const filteredModels = q ? fetched.filter((m) => m.toLowerCase().includes(q)) : fetched;
    const locked = isConfigLockedByActiveRun();
    if (statsEl) {
      const ts = formatQueryTime(current.modelsFetchedAt);
      statsEl.innerHTML = `${esc(tr('modelsStats', { cached: fetched.length, selected: selectedSet.size }))}${ts ? ` · ${esc(ts)}` : ''}`;
    }
    const modelCheckboxes =
      fetched.length === 0
        ? `<div class="muted">${esc(tr('modelsEmptyHint'))}</div>`
        : `<div ${idAttrs("model-picker-container")}>${renderModelCheckboxesHtml(filteredModels, selectedSet, { disabled: locked })}</div>`;
    bodyEl.innerHTML = `
      ${
        fetched.length > 0
          ? `<input type="text" ${idAttrs("model-search-input")} value="${esc(uiState.modelSearch)}" placeholder="${esc(tr('filterModelsPlaceholder'))}" />`
          : ''
      }
      ${modelCheckboxes}
      ${
        fetched.length > 0
          ? renderModelPickerFooterHtml({
              allModels: fetched,
              filteredModels,
              selectedSet,
              hasFilter: Boolean(q),
              disabled: locked,
            })
          : ''
      }`;
    invalidateRenderCache?.();
    bindModelCatalogControls();
  };

  byId('btn-fetch-models')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const pid = uiState.selectedProvider;
    const isPackyPid =
      uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
        ? isPackyProviderUi(uiState.data.config.providers[pid])
        : false;
    const packySeq = isPackyPid ? ++uiState.packyCatalogReqSeq : uiState.packyCatalogReqSeq;
    const seq = ++uiState.fetchModelsReqSeq;
    const epoch = uiState.stateEpoch;
    btn.disabled = true;
    try {
      const res = await callTool('app_fetch_models', { providerId: pid });
      if (seq !== uiState.fetchModelsReqSeq) return;
      if (epoch !== uiState.stateEpoch) return;
      const validModels = Array.isArray(res.models) ? res.models.filter((m) => typeof m === 'string' && m) : [];
      if (
        res.ok &&
        res.config &&
        !res.configWriteSkipped &&
        uiState.inFlightMutations === 0 &&
        epoch === uiState.stateEpoch
      ) {
        uiState.data.config = res.config;
      } else if (
        res.ok &&
        Array.isArray(res.models) &&
        uiState.data?.config?.providers &&
        Object.hasOwn(uiState.data.config.providers, pid) &&
        uiState.data.config.providers[pid]
      ) {
        uiState.data.config.providers[pid].fetchedModels = validModels;
      }
      const canApplyPackyCatalog = Boolean(res.packyCatalog) && packySeq === uiState.packyCatalogReqSeq;
      if (canApplyPackyCatalog) uiState.packyCatalog = res.packyCatalog;
      if (uiState.inFlightMutations === 0 && epoch === uiState.stateEpoch) {
        if (res.ok && !res.configWriteSkipped) delete uiState.selectedModelsDraft[pid];
      }
      showToast(
        res.ok
          ? tr('toastModelsFetched', { count: validModels.length })
          : res.error || tr('actionFailed'),
      );
      if (res.ok && uiState.tab === 'providers' && uiState.selectedProvider === pid) {
        if (isPackyPid) {
          render({ preserveView: true });
        } else {
          patchModelCatalogInPlace(pid);
        }
        if (canApplyPackyCatalog) patchPackyGroupControlInPlace(pid);
      } else if (res.ok && (uiState.tab === 'quotas' || uiState.tab === 'routing')) {
        deferOrRenderForTabs(['quotas', 'routing']);
      }
    } catch (e) {
      if (seq === uiState.fetchModelsReqSeq && epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  });
  }

  return { renderProvidersTab, bindProvidersTabEvents };
}
