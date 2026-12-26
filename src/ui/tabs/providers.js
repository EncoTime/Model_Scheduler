export function createProvidersTab(ctx) {
  const {
    callTool,
    cliDisplayName,
    copyTextToClipboard,
    deferOrRenderForTabs,
    esc,
    filterStaleIncomingCooldowns,
    formatQueryTime,
    getPackyGroupUi,
    getPackyRequiredCliUi,
    getValidPackyGroups,
    isConfigLockedByActiveRun,
    isEditingFormInput,
    isPackyConsoleUrlUi,
    isPackyProviderUi,
    isPackyRestrictedGroupUi,
    openExternalUrl,
    panelRoot,
    providerUsesClaudeFlagsUi,
    providerUsesSandboxUi,
    render,
    renderAfterMutation,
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
    return `
      <section class="card">
        <div class="card-header">
          <div class="slot-actions">
            <button type="button" class="btn btn-sm btn-ghost" id="btn-picker-back">${esc(tr('back'))}</button>
            <h2 class="card-title">${esc(tr('pickerTitle'))}</h2>
          </div>
        </div>

        <button type="button" class="picker-item custom-top" id="btn-pick-custom"${configLocked ? ' disabled' : ''}>
          <span class="picker-item-left">
            <span class="picker-avatar">+</span>
            <span>${esc(tr('customProvider'))}</span>
          </span>
          <span class="picker-chevron">›</span>
        </button>

        <input type="text" id="picker-search-input" value="${esc(uiState.providerPickerSearch)}" placeholder="${esc(tr('pickerSearchPlaceholder'))}" />

        <div class="picker-list" id="picker-list-container">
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
            <button type="button" class="btn btn-sm btn-ghost" id="btn-form-back">${esc(tr('backToProviderList'))}</button>
            <h2 class="card-title">${esc(d.templateId === 'custom' ? tr('customProvider') : tr('addNamedProvider', { name: d.name || d.templateId }))}</h2>
          </div>
        </div>

        <div class="form-grid">
          <div class="field">
            <label>${esc(tr('providerName'))}</label>
            <input type="text" id="add-prov-name" value="${esc(d.name)}" placeholder="${esc(tr('providerNamePlaceholder'))}"${configLocked ? ' disabled' : ''} />
            <div class="field-error" id="add-prov-name-err">${esc(nameErr)}</div>
          </div>

          <div class="field">
            <label>${esc(tr('wireApiLabel'))}</label>
            <select id="add-prov-wire"${configLocked ? ' disabled' : ''}>${renderWireOptions(d.wireApi)}</select>
          </div>

          <div class="field full">
            <div class="field-label-row">
              <label for="add-prov-baseurl">${esc(tr('baseUrlLabel'))}</label>
              <button type="button" class="field-copy-btn" data-copy-baseurl="add-prov-baseurl">${esc(tr('copyBaseUrl'))}</button>
            </div>
            <input type="text" id="add-prov-baseurl" value="${esc(d.baseUrl || '')}" data-default-url="${esc(d.defaultBaseUrl || '')}" placeholder="${esc(d.defaultBaseUrl || 'https://api.example.com/v1')}"${configLocked ? ' disabled' : ''} />
            <div class="field-error" id="add-prov-url-err">${esc(urlErr)}</div>
            ${
              isPackyDraft
                ? `<div class="inline-form mt-2">
                    <span class="muted">${esc(tr('packyEndpointQuickLabel'))}</span>
                    <button type="button" class="btn btn-sm" data-set-add-endpoint="https://cf.api.fan"${configLocked ? ' disabled' : ''}>${esc(tr('packyEndpointGlobal'))}</button>
                    <button type="button" class="btn btn-sm" data-set-add-endpoint="https://slb-v1.api.fan"${configLocked ? ' disabled' : ''}>${esc(tr('packyEndpointSlb'))}</button>
                  </div>`
                : ''
            }
          </div>

          ${
            isPackyDraft
              ? `<div class="field">
                  <label>${esc(tr('packyTokenGroupLabel'))}</label>
                  <input type="text" id="add-prov-token-group" value="${esc(d.tokenGroup || '')}" placeholder="${esc(tr('packyTokenGroupPlaceholder'))}"${configLocked ? ' disabled' : ''} />
                </div>`
              : ''
          }

          <div class="field">
            <label>${esc(tr('timeoutLabel'))}</label>
            <input type="number" id="add-prov-timeout" min="30" max="1800" value="${esc(d.timeoutSec || 300)}"${configLocked ? ' disabled' : ''} />
            <div class="muted mt-1">${esc(tr('timeoutHint'))}</div>
          </div>
        </div>

        <div class="inline-form">
          <button type="button" class="btn btn-primary" id="btn-confirm-add-provider" ${dup || urlErr || configLocked ? 'disabled' : ''}>${esc(tr('confirmAddProvider'))}</button>
          <button type="button" class="btn btn-ghost" id="btn-cancel-add-provider">${esc(tr('cancel'))}</button>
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
      .map(
        (m) => `
            <label class="model-check">
              <input type="checkbox" class="chk-model" value="${esc(m)}" ${selectedSet.has(m) ? 'checked' : ''}${disabled ? ' disabled' : ''} />
              <span>${esc(m)}</span>
            </label>`,
      )
      .join('')}</div>${truncNote}`;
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
    if (!current) {
      return `${lockBanner}<div class="notice"><span>${esc(tr('noOtherProviders'))}</span></div>`;
    }
    uiState.selectedProvider = current.id;

    const pills =
      providers
        .map(
          (p) =>
            `<button type="button" class="pill-btn ${!uiState.providerPickerMode && p.id === current.id ? 'active' : ''}" data-select-provider="${esc(p.id)}">${esc(p.name)}</button>`,
        )
        .join('') +
      `<button type="button" class="pill-btn pill-add ${uiState.providerPickerMode ? 'active' : ''}" id="btn-open-add-provider" title="${esc(tr('addProviderTitle'))}"${configLocked ? ' disabled' : ''}>+</button>`;

    if (uiState.providerPickerMode === 'list') {
      return `${lockBanner}<div class="pills">${pills}</div>${renderProviderPickerList()}`;
    }
    if (uiState.providerPickerMode === 'form') {
      return `${lockBanner}<div class="pills">${pills}</div>${renderProviderAddForm()}`;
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
        : `<div id="model-picker-container">${renderModelCheckboxesHtml(filteredModels, selectedSet, { disabled: configLocked })}</div>`;

    const isPacky = isPackyProviderUi(current);
    const isPackyRestricted = isPackyRestrictedGroupUi(current);
    const packyGroup = getPackyGroupUi(current);
    const packyReqCli = getPackyRequiredCliUi(current);
    const packyGroups = getValidPackyGroups(uiState.packyCatalog);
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
        ? `<select id="prov-token-group-select"${configLocked ? ' disabled' : ''}>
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
        : `<input type="text" id="prov-token-group" value="${esc(current.tokenGroup || '')}" placeholder="${esc(tr('packyTokenGroupPlaceholder'))}"${configLocked ? ' disabled' : ''} />`;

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
            ${isPackyRestricted ? `<span class="badge badge-warn">${esc(tr('packyStrictCliBadge'))}</span>` : ''}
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

        ${
          isPackyRestricted
            ? `<div class="notice"><span>${esc(tr('packyStrictCliNotice', { group: packyGroup, cli: cliDisplayName(packyReqCli) }))}</span></div>`
            : ''
        }

        <div class="form-grid">
          ${
            !current.builtin
              ? `<div class="field">
                  <label>${esc(tr('providerName'))}</label>
                  <input type="text" id="prov-name" value="${esc(current.name)}"${configLocked ? ' disabled' : ''} />
                  <div class="field-error" id="prov-name-err"></div>
                </div>`
              : ''
          }

          <div class="field">
            <label>${esc(tr('statusLabel'))}</label>
            <select id="prov-enabled"${configLocked ? ' disabled' : ''}>
              <option value="true" ${current.enabled ? 'selected' : ''}>${esc(tr('enable'))}</option>
              <option value="false" ${!current.enabled ? 'selected' : ''}>${esc(tr('disable'))}</option>
            </select>
          </div>

          ${
            !current.builtin
              ? `<div class="field full">
                  <div class="field-label-row">
                    <label for="prov-baseurl">${esc(tr('baseUrlLabel'))}</label>
                    <button type="button" class="field-copy-btn" data-copy-baseurl="prov-baseurl">${esc(tr('copyBaseUrl'))}</button>
                  </div>
                  <input type="text" id="prov-baseurl" value="${esc(current.baseUrl || '')}" data-default-url="${esc(current.defaultBaseUrl || '')}" placeholder="${esc(current.defaultBaseUrl || 'https://api.example.com/v1')}"${configLocked ? ' disabled' : ''} />
                  <div class="field-error" id="prov-url-err"></div>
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
                <div class="field">
                  <label>${esc(tr('wireApiLabel'))}</label>
                  <select id="prov-wire"${configLocked ? ' disabled' : ''}>${renderWireOptions(current.wireApi)}</select>
                </div>`
              : ''
          }

          ${
            isPacky
              ? `<div class="field">
                  <label>${esc(tr('packyTokenGroupLabel'))}</label>
                  <div class="inline-form">
                    <span id="prov-token-group-slot" class="packy-group-slot">${packyGroupOptionsHtml}</span>
                    <button type="button" class="btn btn-sm" id="btn-load-packy-groups" ${uiState.packyCatalogLoading ? 'disabled' : ''}>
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
            current.builtin
              ? `<div class="field">
                  <label>${esc(tr('quotaGroupOverride'))}</label>
                  <input type="text" id="prov-quota-group" value="${esc(current.quotaGroupOverride || '')}" placeholder="${esc(tr('quotaGroupPlaceholder'))}"${configLocked ? ' disabled' : ''} />
                </div>
                <div class="field">
                  <label>${esc(tr('agyExecModeLabel'))}</label>
                  <select id="prov-agy-exec-mode"${configLocked ? ' disabled' : ''}>
                    <option value="auto" ${current.agyExecMode !== 'accept-edits' ? 'selected' : ''}>${esc(tr('agyExecModeAuto'))}</option>
                    <option value="accept-edits" ${current.agyExecMode === 'accept-edits' ? 'selected' : ''}>${esc(tr('agyExecModeAcceptEdits'))}</option>
                  </select>
                  <div class="muted mt-1">${esc(tr('agyExecModeHint'))}</div>
                </div>
                <div class="field full">
                  <label class="model-check">
                    <input type="checkbox" id="prov-agy-credit-overages" ${current.agyAllowCreditOverages ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                    <span>${esc(tr('agyAllowCreditOveragesLabel'))}</span>
                  </label>
                  <div class="muted mt-1">${esc(tr('agyAllowCreditOveragesHint'))}</div>
                </div>`
              : ''
          }

          <div class="field">
            <label>${esc(tr('timeoutLabel'))}</label>
            <input type="number" id="prov-timeout" min="30" max="1800" value="${esc(current.timeoutSec || 300)}"${configLocked ? ' disabled' : ''} />
            <div class="muted mt-1">${esc(tr('timeoutHint'))}</div>
          </div>

          ${
            isPaygCustom
              ? `<div class="field" id="prov-plan-sandbox-field"${showSandboxFields ? '' : ' hidden'}>
                  <label>${esc(tr('planSandbox'))}</label>
                  <select id="prov-plan-sandbox"${configLocked ? ' disabled' : ''}>
                    <option value="read-only" ${current.planSandbox === 'read-only' ? 'selected' : ''}>read-only</option>
                  </select>
                </div>

                <div class="field" id="prov-impl-sandbox-field"${showSandboxFields ? '' : ' hidden'}>
                  <label>${esc(tr('implSandbox'))}</label>
                  <select id="prov-impl-sandbox"${configLocked ? ' disabled' : ''}>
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
                    <input type="checkbox" id="prov-endpoint-failover" ${current.endpointFailover !== false ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                    <span>${esc(tr('packyEndpointFailoverLabel'))}</span>
                  </label>
                </div>`
              : ''
          }

          ${
            isPaygCustom
              ? `<div class="field full" id="prov-claude-flags-wrap"${showClaudeFlags ? '' : ' hidden'}>
                  <label class="model-check">
                    <input type="checkbox" id="prov-disable-git" ${current.disableGitInstructions !== false ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                    <span>${esc(tr('packyDisableGitLabel'))}</span>
                  </label>
                  <label class="model-check mt-2">
                    <input type="checkbox" id="prov-disable-1m" ${current.disable1mContext ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                    <span>${esc(tr('packyDisable1mLabel'))}</span>
                  </label>
                </div>`
              : ''
          }
        </div>

        <div class="card-header">
          <div class="inline-form">
            <button type="button" class="btn btn-primary" id="btn-save-provider"${configLocked ? ' disabled' : ''}>${esc(tr('save'))}</button>
            <button type="button" class="btn btn-ghost" data-goto-tab="keys">${esc(tr('gotoKeys'))}</button>
          </div>
          ${
            !current.builtin
              ? `<button type="button" class="btn btn-danger btn-sm" id="btn-delete-provider"${configLocked ? ' disabled' : ''}>${esc(tr('deleteProvider'))}</button>`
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
                </div>
              </div>
              <p class="card-sub">${esc(tr('packyBalanceAuthHint'))}</p>
              <div class="form-grid">
                <div class="field">
                  <label>${esc(tr('packyConsoleUrlLabel'))}</label>
                  <input type="text" id="prov-console-url" value="${esc(balAuth.consoleUrl || packyMeta.consoleUrl)}" placeholder="https://www.packyapi.ai"${configLocked ? ' disabled' : ''} />
                </div>
                <div class="field">
                  <label>${esc(tr('packyUserIdLabel'))}</label>
                  <input type="text" id="prov-balance-uid" value="${esc(balAuth.userId || '')}" placeholder="12345"${configLocked ? ' disabled' : ''} />
                </div>
                <div class="field full">
                  <label>${esc(tr('packySystemTokenLabel'))}</label>
                  <input type="password" id="prov-system-token" value="" placeholder="${esc(balAuth.hasToken ? balAuth.maskedToken : tr('packySystemTokenPlaceholder'))}" autocomplete="off"${configLocked ? ' disabled' : ''} />
                </div>
              </div>
              <div class="inline-form">
                <button type="button" class="btn btn-primary btn-sm" id="btn-save-balance-auth"${configLocked ? ' disabled' : ''}>${esc(tr('packySaveBalanceAuth'))}</button>
                ${
                  balAuth.configured || balAuth.hasToken || balAuth.userId
                    ? `<button type="button" class="btn btn-danger btn-sm" id="btn-clear-balance-auth"${configLocked ? ' disabled' : ''}>${esc(tr('packyClearBalanceAuth'))}</button>`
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
            <p class="card-sub" id="model-catalog-stats">
              ${esc(tr('modelsStats', { cached: fetched.length, selected: selectedSet.size }))}
              ${formatQueryTime(current.modelsFetchedAt) ? ` · ${esc(formatQueryTime(current.modelsFetchedAt))}` : ''}
            </p>
          </div>
          <button type="button" class="btn btn-sm" id="btn-fetch-models">${esc(tr('fetchModels'))}</button>
        </div>

        <div id="model-catalog-body">
          ${
            fetched.length > 0
              ? `<input type="text" id="model-search-input" value="${esc(uiState.modelSearch)}" placeholder="${esc(tr('filterModelsPlaceholder'))}" />`
              : ''
          }
          ${modelCheckboxes}
          ${
            fetched.length > 0
              ? `<div><button type="button" class="btn btn-sm btn-primary" id="btn-save-selected-models"${configLocked ? ' disabled' : ''}>${esc(tr('saveSelectedModels'))}</button></div>`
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

  document.getElementById('btn-open-add-provider')?.addEventListener('click', () => {
    uiState.providerPickerMode = 'list';
    uiState.providerPickerSearch = '';
    render();
  });

  document.getElementById('btn-picker-back')?.addEventListener('click', () => {
    uiState.providerPickerMode = null;
    render();
  });

  document.getElementById('btn-form-back')?.addEventListener('click', () => {
    uiState.providerPickerMode = 'list';
    render();
  });

  document.getElementById('btn-cancel-add-provider')?.addEventListener('click', () => {
    uiState.providerPickerMode = null;
    render();
  });

  document.getElementById('picker-search-input')?.addEventListener('input', (ev) => {
    uiState.providerPickerSearch = ev.target.value;
    const container = document.getElementById('picker-list-container');
    if (!container) return;
    container.innerHTML = renderProviderPickerItemsHtml();
    container.querySelectorAll('[data-pick-template]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tpl = (Array.isArray(uiState.data.providerTemplates) ? uiState.data.providerTemplates : []).find((x) => x && x.id === btn.dataset.pickTemplate);
        if (!tpl) return;
        uiState.providerDraft = {
          templateId: tpl.id,
          name: tpl.name,
          defaultBaseUrl: tpl.defaultBaseUrl,
          baseUrl: '',
          wireApi: tpl.wireApi || 'chat',
          tokenGroup: tpl.tokenGroup || '',
          timeoutSec: 300,
        };
        uiState.providerPickerMode = 'form';
        render();
      });
    });
  });

  document.getElementById('btn-pick-custom')?.addEventListener('click', () => {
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
        defaultBaseUrl: tpl.defaultBaseUrl,
        baseUrl: '',
        wireApi: tpl.wireApi || 'chat',
        tokenGroup: tpl.tokenGroup || '',
        timeoutSec: 300,
      };
      uiState.providerPickerMode = 'form';
      render();
    });
  });

  panelRoot.querySelectorAll('[data-open-ext]').forEach((btn) => {
    btn.addEventListener('click', () => openExternalUrl(btn.dataset.openExt));
  });

  panelRoot.querySelectorAll('[data-copy-baseurl]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const input = document.getElementById(btn.dataset.copyBaseurl || '');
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
      const input = document.getElementById('add-prov-baseurl');
      if (input) input.value = url;
      if (uiState.providerDraft) uiState.providerDraft.baseUrl = url;
      const errEl = document.getElementById('add-prov-url-err');
      if (errEl) errEl.textContent = '';
      const confirmBtn = document.getElementById('btn-confirm-add-provider');
      if (confirmBtn && !isConfigLockedByActiveRun() && !isDuplicateProviderName(document.getElementById('add-prov-name')?.value || '')) {
        confirmBtn.disabled = false;
      }
    });
  });

  document.getElementById('add-prov-wire')?.addEventListener('change', (ev) => {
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
      const input = document.getElementById('add-prov-baseurl');
      if (input) {
        input.placeholder = mappedUrl;
        input.dataset.defaultUrl = mappedUrl;
      }
    }
  });

  document.getElementById('add-prov-token-group')?.addEventListener('input', (ev) => {
    if (uiState.providerDraft) uiState.providerDraft.tokenGroup = ev.target.value;
  });

  const parseClampedTimeoutSec = (raw, fallback = 300) => {
    if (raw === '' || raw === null || raw === undefined || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(1800, Math.max(30, Math.round(n))) : fallback;
  };

  document.getElementById('add-prov-timeout')?.addEventListener('input', (ev) => {
    if (uiState.providerDraft) uiState.providerDraft.timeoutSec = parseClampedTimeoutSec(ev.target.value, 300);
  });

  document.getElementById('add-prov-baseurl')?.addEventListener('input', (ev) => {
    const val = ev.target.value.trim();
    if (uiState.providerDraft) uiState.providerDraft.baseUrl = val;
    const urlBad = isPackyConsoleUrlUi(val);
    const errEl = document.getElementById('add-prov-url-err');
    const confirmBtn = document.getElementById('btn-confirm-add-provider');
    if (errEl) errEl.textContent = urlBad ? tr('packyConsoleUrlErr') : '';
    if (confirmBtn) {
      confirmBtn.disabled = urlBad || isConfigLockedByActiveRun() || isDuplicateProviderName(document.getElementById('add-prov-name')?.value || '');
    }
  });

  const syncEditProviderSaveBtn = () => {
    const nameEl = document.getElementById('prov-name');
    const urlEl = document.getElementById('prov-baseurl');
    const nameErrEl = document.getElementById('prov-name-err');
    const urlErrEl = document.getElementById('prov-url-err');
    const saveBtn = document.getElementById('btn-save-provider');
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
      const input = document.getElementById('prov-baseurl');
      if (input) input.value = url;
      syncEditProviderSaveBtn();
    });
  });

  document.getElementById('prov-wire')?.addEventListener('change', (ev) => {
    const newWire = ev.target.value;
    const providers = uiState.data?.config?.providers;
    const prov = providers && Object.hasOwn(providers, uiState.selectedProvider) ? providers[uiState.selectedProvider] : null;
    if (!prov || prov.builtin) return;
    const claudeWrap = document.getElementById('prov-claude-flags-wrap');
    if (claudeWrap) claudeWrap.hidden = !providerUsesClaudeFlagsUi(prov, newWire);
    const planSbField = document.getElementById('prov-plan-sandbox-field');
    if (planSbField) planSbField.hidden = !providerUsesSandboxUi(prov, newWire);
    const implSbField = document.getElementById('prov-impl-sandbox-field');
    if (implSbField) implSbField.hidden = !providerUsesSandboxUi(prov, newWire);
    if (!prov.templateId) return;
    const tpl = (Array.isArray(uiState.data?.providerTemplates) ? uiState.data.providerTemplates : []).find((x) => x && x.id === prov.templateId);
    const mappedUrl =
      (tpl?.wireBaseUrls && Object.hasOwn(tpl.wireBaseUrls, newWire) ? tpl.wireBaseUrls[newWire] : '') ||
      tpl?.defaultBaseUrl ||
      '';
    const input = document.getElementById('prov-baseurl');
    if (input && mappedUrl) {
      input.placeholder = mappedUrl;
      input.dataset.defaultUrl = mappedUrl;
    }
  });

  document.getElementById('prov-baseurl')?.addEventListener('input', syncEditProviderSaveBtn);

  document.getElementById('btn-load-packy-groups')?.addEventListener('click', async (ev) => {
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
        const liveBtn = document.getElementById('btn-load-packy-groups');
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
    document.getElementById('prov-token-group-select')?.addEventListener('change', (ev) => {
      const chosen = ev.target.value;
      const g = getValidPackyGroups(uiState.packyCatalog).find((x) => x.id === chosen);
      const wireEl = document.getElementById('prov-wire');
      if (g?.recommendedWireApi && wireEl) {
        wireEl.value = g.recommendedWireApi;
        wireEl.dispatchEvent(new Event('change'));
      }
    });
  };
  bindPackyGroupSelectChange();
  document.getElementById('prov-token-group')?.addEventListener('input', (ev) => {
    if (ev.currentTarget?.dataset) ev.currentTarget.dataset.userEdited = '1';
  });

  const patchPackyGroupControlInPlace = (pid) => {
    const slotEl = document.getElementById('prov-token-group-slot');
    const current =
      uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
        ? uiState.data.config.providers[pid]
        : null;
    if (!slotEl || !current) return;
    const selectEl = document.getElementById('prov-token-group-select');
    const inputEl = document.getElementById('prov-token-group');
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
      slotEl.innerHTML = `<select id="prov-token-group-select"${locked ? ' disabled' : ''}>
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
      bindPackyGroupSelectChange();
    }
  };

  document.getElementById('btn-save-balance-auth')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const pid = uiState.selectedProvider;
    const consoleUrl = document.getElementById('prov-console-url')?.value.trim() || '';
    const userId = document.getElementById('prov-balance-uid')?.value.trim() || '';
    const systemAccessToken = document.getElementById('prov-system-token')?.value.trim() || '';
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
        if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
        if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
        showToast(tr('toastBalanceAuthSaved'));
        renderAfterMutation(startTab, { preserveView: false });
      },
      { configLockedAction: true },
    );
  });

  document.getElementById('btn-clear-balance-auth')?.addEventListener('click', async (ev) => {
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

  document.getElementById('add-prov-name')?.addEventListener('input', (ev) => {
    const val = ev.target.value;
    if (uiState.providerDraft) uiState.providerDraft.name = val;
    const dup = isDuplicateProviderName(val);
    const urlBad = isPackyConsoleUrlUi(document.getElementById('add-prov-baseurl')?.value.trim() || '');
    const errEl = document.getElementById('add-prov-name-err');
    const confirmBtn = document.getElementById('btn-confirm-add-provider');
    if (errEl) errEl.textContent = dup ? tr('duplicateNameErr', { name: val.trim() }) : '';
    if (confirmBtn) confirmBtn.disabled = dup || urlBad || isConfigLockedByActiveRun();
  });

  document.getElementById('btn-confirm-add-provider')?.addEventListener('click', async (ev) => {
    const name = document.getElementById('add-prov-name')?.value.trim() || '';
    if (!name) return showToast(tr('toastEnterProviderName'));
    if (isDuplicateProviderName(name)) return showToast(tr('duplicateNameErr', { name }));
    const baseUrl = document.getElementById('add-prov-baseurl')?.value.trim() || '';
    if (isPackyConsoleUrlUi(baseUrl)) return showToast(tr('packyConsoleUrlErr'));
    const tokenGroupEl = document.getElementById('add-prov-token-group');
    const payload = {
      templateId: uiState.providerDraft?.templateId || 'custom',
      name,
      baseUrl,
      wireApi: document.getElementById('add-prov-wire')?.value || 'chat',
      ...(tokenGroupEl ? { tokenGroup: tokenGroupEl.value.trim() } : {}),
      timeoutSec: parseClampedTimeoutSec(document.getElementById('add-prov-timeout')?.value, 300),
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

  document.getElementById('prov-name')?.addEventListener('input', syncEditProviderSaveBtn);

  document.getElementById('btn-save-provider')?.addEventListener('click', async (ev) => {
    const pid = uiState.selectedProvider;
    const enabledEl = document.getElementById('prov-enabled');
    const modelEl = document.getElementById('prov-model');
    const timeoutEl = document.getElementById('prov-timeout');
    if (!enabledEl || !modelEl || !timeoutEl) return;
    const patch = {
      enabled: enabledEl.value === 'true',
      defaultModel: modelEl.value.trim(),
      timeoutSec: parseClampedTimeoutSec(timeoutEl.value, 300),
    };
    const planSbField = document.getElementById('prov-plan-sandbox-field');
    const planSbEl = document.getElementById('prov-plan-sandbox');
    if (planSbEl && !planSbField?.hidden) patch.planSandbox = planSbEl.value;
    const implSbField = document.getElementById('prov-impl-sandbox-field');
    const implSbEl = document.getElementById('prov-impl-sandbox');
    if (implSbEl && !implSbField?.hidden) patch.implementSandbox = implSbEl.value;
    const nameEl = document.getElementById('prov-name');
    if (nameEl) {
      const nm = nameEl.value.trim();
      if (!nm) return showToast(tr('toastEnterProviderName'));
      if (isDuplicateProviderName(nm, pid)) return showToast(tr('duplicateNameErr', { name: nm }));
      patch.name = nm;
    }
    const baseEl = document.getElementById('prov-baseurl');
    if (baseEl) {
      const nextUrl = baseEl.value.trim();
      if (isPackyConsoleUrlUi(nextUrl)) return showToast(tr('packyConsoleUrlErr'));
      patch.baseUrl = nextUrl;
    }
    const wireEl = document.getElementById('prov-wire');
    if (wireEl && !wireEl.disabled) patch.wireApi = wireEl.value;
    const tgSelect = document.getElementById('prov-token-group-select');
    const tgInput = document.getElementById('prov-token-group');
    if (tgSelect) patch.tokenGroup = tgSelect.value.trim();
    else if (tgInput) patch.tokenGroup = tgInput.value.trim();
    const epFailoverEl = document.getElementById('prov-endpoint-failover');
    if (epFailoverEl) patch.endpointFailover = epFailoverEl.checked;
    const claudeWrap = document.getElementById('prov-claude-flags-wrap');
    if (claudeWrap && !claudeWrap.hidden) {
      const disableGitEl = document.getElementById('prov-disable-git');
      if (disableGitEl) patch.disableGitInstructions = disableGitEl.checked;
      const disable1mEl = document.getElementById('prov-disable-1m');
      if (disable1mEl) patch.disable1mContext = disable1mEl.checked;
    }
    const qgEl = document.getElementById('prov-quota-group');
    if (qgEl) patch.quotaGroupOverride = qgEl.value.trim();
    const agyCreditEl = document.getElementById('prov-agy-credit-overages');
    if (agyCreditEl) patch.agyAllowCreditOverages = agyCreditEl.checked;
    const agyExecEl = document.getElementById('prov-agy-exec-mode');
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

  document.getElementById('btn-delete-provider')?.addEventListener('click', async (ev) => {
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
        if (
          uiState.selectedProvider === pid ||
          !(res.config?.providers && Object.hasOwn(res.config.providers, uiState.selectedProvider))
        ) {
          uiState.selectedProvider = 'agy';
        }
        showToast(tr('toastProviderDeleted'));
        const userNavigatedAndEditing =
          (uiState.tab !== startTab || uiState.selectedProvider !== 'agy') &&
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

  document.getElementById('btn-keys-add-provider')?.addEventListener('click', () => {
    uiState.providerPickerMode = 'list';
    uiState.providerPickerSearch = '';
    setTab('providers');
  });

  const syncModelDraftFromContainer = (pid, container) => {
    if (!pid || !container) return null;
    const current =
      uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
        ? uiState.data.config.providers[pid]
        : null;
    const base =
      Object.hasOwn(uiState.selectedModelsDraft, pid) && Array.isArray(uiState.selectedModelsDraft[pid])
        ? uiState.selectedModelsDraft[pid].filter((m) => typeof m === 'string' && m)
        : Array.isArray(current?.selectedModels)
          ? current.selectedModels.filter((m) => typeof m === 'string' && m)
          : [];
    const selectedSet = new Set(base);
    container.querySelectorAll('.chk-model').forEach((chk) => {
      if (chk.checked) selectedSet.add(chk.value);
      else selectedSet.delete(chk.value);
    });
    uiState.selectedModelsDraft[pid] = [...selectedSet];
    return selectedSet;
  };

  const bindModelCatalogControls = () => {
    document.getElementById('model-picker-container')?.addEventListener('change', (ev) => {
      if (!ev.target?.classList?.contains('chk-model')) return;
      syncModelDraftFromContainer(uiState.selectedProvider, ev.currentTarget);
    });

    document.getElementById('model-search-input')?.addEventListener('input', (ev) => {
      uiState.modelSearch = ev.target.value;
      const container = document.getElementById('model-picker-container');
      const pid = uiState.selectedProvider;
      const current =
        uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
          ? uiState.data.config.providers[pid]
          : null;
      if (!container || !current) return;
      const selectedSet = syncModelDraftFromContainer(pid, container);
      const fetched = Array.isArray(current.fetchedModels)
        ? current.fetchedModels.filter((m) => typeof m === 'string' && m)
        : [];
      const q = uiState.modelSearch.trim().toLowerCase();
      const filteredModels = q ? fetched.filter((m) => m.toLowerCase().includes(q)) : fetched;
      container.innerHTML = renderModelCheckboxesHtml(filteredModels, selectedSet, { disabled: isConfigLockedByActiveRun() });
    });

    document.getElementById('btn-save-selected-models')?.addEventListener('click', async (ev) => {
      const startTab = uiState.tab;
      const pid = uiState.selectedProvider;
      const container = document.getElementById('model-picker-container');
      const selectedSet =
        syncModelDraftFromContainer(pid, container) ||
        new Set(
          uiState.data?.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
            ? uiState.data.config.providers[pid]?.selectedModels || []
            : [],
        );
      await runMutation(
        ev.currentTarget,
        async (epoch) => {
          const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
          const res = await callTool('app_save_provider', {
            providerId: pid,
            patch: { selectedModels: [...selectedSet] },
          });
          if (epoch !== uiState.stateEpoch) return;
          uiState.data.config = res.config;
          if (res.cooldowns) {
            uiState.data.cooldowns = filterStaleIncomingCooldowns(res.cooldowns, epoch, startCooldownCompletionSeq);
          }
          delete uiState.selectedModelsDraft[pid];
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
    const statsEl = document.getElementById('model-catalog-stats');
    const bodyEl = document.getElementById('model-catalog-body');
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
        : `<div id="model-picker-container">${renderModelCheckboxesHtml(filteredModels, selectedSet, { disabled: locked })}</div>`;
    bodyEl.innerHTML = `
      ${
        fetched.length > 0
          ? `<input type="text" id="model-search-input" value="${esc(uiState.modelSearch)}" placeholder="${esc(tr('filterModelsPlaceholder'))}" />`
          : ''
      }
      ${modelCheckboxes}
      ${
        fetched.length > 0
          ? `<div><button type="button" class="btn btn-sm btn-primary" id="btn-save-selected-models"${locked ? ' disabled' : ''}>${esc(tr('saveSelectedModels'))}</button></div>`
          : ''
      }`;
    bindModelCatalogControls();
  };

  document.getElementById('btn-fetch-models')?.addEventListener('click', async (ev) => {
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
        patchModelCatalogInPlace(pid);
        if (canApplyPackyCatalog) patchPackyGroupControlInPlace(pid);
      } else if (res.ok && uiState.tab === 'routing') {
        deferOrRenderForTabs(['routing']);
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
