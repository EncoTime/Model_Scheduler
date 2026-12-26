export function createTriggersTab(ctx) {
  const {
    callTool,
    esc,
    escapeAttrSelectorValue,
    panelRoot,
    renderAfterMutation,
    runMutation,
    showToast,
    tr,
    uiState,
  } = ctx;

  // ================= TAB: TRIGGERS =================

  function renderTriggersTab() {
    const list = (Array.isArray(uiState.data.config?.triggers) ? uiState.data.config.triggers : []).filter(
      (item) => item && typeof item === 'object',
    );
    const maxCount = 20;
    const triggerMode = uiState.data.config?.triggerMode === 'global' ? 'global' : 'keywords';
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
    const modeHint = tr(triggerMode === 'global' ? 'triggerModeGlobalHint' : 'triggerModeKeywordsHint');
    const inactiveNotice =
      triggerMode === 'global'
        ? `<div class="notice trigger-mode-keywords-notice">${esc(tr('triggerModeKeywordsInactive'))}</div>`
        : '';
    const keywordsInactiveClass = triggerMode === 'global' ? ' trigger-keywords-inactive' : '';
    const keywordsCardClass = `card${keywordsInactiveClass}`;

    const rows = list
      .filter((item) => item && typeof item === 'object')
      .map((item) => {
        const stBadge = item.enabled
          ? `<span class="badge badge-ok">${esc(tr('enabledBadge'))}</span>`
          : `<span class="badge badge-muted">${esc(tr('disabledBadge'))}</span>`;
        const defBadge = item.builtin ? `<span class="badge badge-info">${esc(tr('triggerDefaultBadge'))}</span>` : '';
        return `
          <div class="slot-row ${item.enabled ? '' : 'disabled'}">
            <div class="slot-main">
              <div class="slot-info">
                <div class="slot-title">
                  <span>${esc(item.phrase)}</span>
                  ${defBadge}
                  ${stBadge}
                </div>
              </div>
            </div>
            <div class="slot-actions">
              <button type="button" class="btn btn-sm" data-trigger-toggle="${esc(item.id)}" data-enabled="${item.enabled ? 'true' : 'false'}">${esc(item.enabled ? tr('disable') : tr('enable'))}</button>
              ${
                item.builtin
                  ? ''
                  : `<button type="button" class="btn btn-sm btn-danger" data-trigger-delete="${esc(item.id)}">${esc(tr('delete'))}</button>`
              }
            </div>
          </div>`;
      })
      .join('');

    return `
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">${esc(tr('triggerModeTitle'))}</h2>
          <span class="muted">${esc(tr('triggerNewChatNote'))}</span>
        </div>
        <div class="trigger-mode-switch" role="radiogroup" aria-label="${esc(tr('triggerModeTitle'))}">
          <button
            type="button"
            class="trigger-mode-option ${triggerMode === 'keywords' ? 'active' : ''}"
            role="radio"
            aria-checked="${triggerMode === 'keywords' ? 'true' : 'false'}"
            tabindex="${triggerMode === 'keywords' ? '0' : '-1'}"
            data-trigger-mode="keywords"
            ${uiState.triggerMutating ? 'disabled' : ''}
          >
            <span class="trigger-mode-option-title">${esc(tr('triggerModeKeywords'))}</span>
            <span class="trigger-mode-option-check" aria-hidden="true">${triggerMode === 'keywords' ? '✓' : ''}</span>
          </button>
          <button
            type="button"
            class="trigger-mode-option ${triggerMode === 'global' ? 'active' : ''}"
            role="radio"
            aria-checked="${triggerMode === 'global' ? 'true' : 'false'}"
            tabindex="${triggerMode === 'global' ? '0' : '-1'}"
            data-trigger-mode="global"
            ${uiState.triggerMutating ? 'disabled' : ''}
          >
            <span class="trigger-mode-option-title">${esc(tr('triggerModeGlobal'))}</span>
            <span class="trigger-mode-option-check" aria-hidden="true">${triggerMode === 'global' ? '✓' : ''}</span>
          </button>
        </div>
        <p class="trigger-mode-hint">${esc(modeHint)}</p>
        <div class="trigger-orchestrator-row">
          <div class="trigger-orchestrator-copy">
            <label class="trigger-orchestrator-title" for="toggle-yield-orchestrator">${esc(tr(yieldLabelKey))}</label>
            <p class="trigger-orchestrator-hint" id="hint-yield-orchestrator">${esc(tr(yieldHintKey))}</p>
          </div>
          <input
            id="toggle-yield-orchestrator"
            type="checkbox"
            switch
            role="switch"
            aria-describedby="hint-yield-orchestrator"
            data-orchestrator-mode="${esc(triggerMode)}"
            ${yieldForActiveMode ? 'checked' : ''}
            ${uiState.triggerMutating ? 'disabled' : ''}
          />
        </div>
      </section>

      ${inactiveNotice}

      <section class="${keywordsCardClass}">
        <div class="card-header">
          <h2 class="card-title">${esc(tr('triggerAddTitle'))}</h2>
          <span class="muted">${esc(tr('triggerNewChatNote'))}</span>
        </div>
        <div class="inline-form">
          <div class="field field-grow-1">
            <input type="text" id="new-trigger-phrase" maxlength="60" value="${esc(uiState.newTriggerDraft || '')}" placeholder="${esc(tr('triggerPlaceholder'))}" ${list.length >= maxCount || uiState.triggerMutating ? 'disabled' : ''} />
          </div>
          <button type="button" class="btn btn-primary" id="btn-add-trigger" ${list.length >= maxCount || uiState.triggerMutating ? 'disabled' : ''}>${esc(tr('add'))}</button>
        </div>
      </section>

      <section class="${keywordsCardClass}">
        <div class="card-header">
          <h2 class="card-title">${esc(tr('triggerListTitle', { count: list.length, max: maxCount }))}</h2>
        </div>
        <div class="row-list">${rows}</div>
      </section>`;
  }

  function bindTriggersTabEvents() {
  // ---- TRIGGERS TAB EVENTS ----
  const setTriggerModeControlsDisabled = (disabled) => {
    panelRoot.querySelectorAll('[data-trigger-mode]').forEach((b) => {
      if (b.isConnected) b.disabled = disabled;
    });
    const yieldChk = document.getElementById('toggle-yield-orchestrator');
    if (yieldChk && yieldChk.isConnected) yieldChk.disabled = disabled;
    const triggers = uiState.data?.config?.triggers || [];
    const maxCount = uiState.data?.maxTriggerCount || 20;
    const addDisabled = disabled || triggers.length >= maxCount;
    const newInput = document.getElementById('new-trigger-phrase');
    if (newInput && newInput.isConnected) newInput.disabled = addDisabled;
    const addBtn = document.getElementById('btn-add-trigger');
    if (addBtn && addBtn.isConnected) addBtn.disabled = addDisabled;
  };

  const triggerRadiogroup = panelRoot.querySelector('.trigger-mode-switch[role="radiogroup"]');
  triggerRadiogroup?.addEventListener('keydown', (ev) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(ev.key)) return;
    ev.preventDefault();
    const radios = [...triggerRadiogroup.querySelectorAll('[role="radio"]')];
    if (radios.length < 2) return;
    const curIdx = Math.max(0, radios.indexOf(document.activeElement));
    const delta = ev.key === 'ArrowLeft' || ev.key === 'ArrowUp' ? -1 : 1;
    const nextBtn = radios[(curIdx + delta + radios.length) % radios.length];
    if (!nextBtn || nextBtn.disabled) return;
    nextBtn.focus();
    nextBtn.click();
  });

  panelRoot.querySelectorAll('[data-trigger-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.triggerMode === 'global' ? 'global' : 'keywords';
      const currentMode = uiState.data?.config?.triggerMode === 'global' ? 'global' : 'keywords';
      if (mode === currentMode || uiState.triggerMutating) return;
      const startTab = uiState.tab;
      const hadFocus = document.activeElement === btn;
      uiState.triggerMutating = true;
      setTriggerModeControlsDisabled(true);
      try {
        await runMutation(null, async (epoch) => {
          const res = await callTool('app_manage_triggers', { action: 'set_mode', mode });
          if (epoch !== uiState.stateEpoch) return;
          uiState.data.config = res.config;
          const modeLabel = mode === 'global' ? tr('triggerModeGlobal') : tr('triggerModeKeywords');
          if (res.triggersSync?.synced === false) {
            showToast(tr('toastTriggerModeSyncWarning', { mode: modeLabel }));
          } else {
            showToast(tr('toastTriggerModeChanged', { mode: modeLabel }));
          }
          uiState.triggerMutating = false;
          renderAfterMutation(startTab);
          if (hadFocus && uiState.tab === 'triggers') {
            panelRoot.querySelector(`[data-trigger-mode="${escapeAttrSelectorValue(mode)}"]`)?.focus();
          }
        });
      } finally {
        uiState.triggerMutating = false;
        setTriggerModeControlsDisabled(false);
      }
    });
  });

  document.getElementById('toggle-yield-orchestrator')?.addEventListener('change', async (ev) => {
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
          document.getElementById('toggle-yield-orchestrator')?.focus();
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

  document.getElementById('new-trigger-phrase')?.addEventListener('input', (ev) => {
    uiState.newTriggerDraft = ev.target.value;
  });

  const submitNewTrigger = async () => {
    if (uiState.triggerMutating) return;
    const input = document.getElementById('new-trigger-phrase');
    const addBtn = document.getElementById('btn-add-trigger');
    if (addBtn?.disabled) return;
    const phrase = input?.value.trim() || '';
    if (!phrase) {
      showToast(tr('toastEnterTrigger'));
      return;
    }
    const startTab = uiState.tab;
    uiState.triggerMutating = true;
    setTriggerModeControlsDisabled(true);
    try {
      await runMutation(null, async (epoch) => {
        const res = await callTool('app_manage_triggers', { action: 'add', phrase });
        if (epoch !== uiState.stateEpoch) return;
        uiState.data.config = res.config;
        uiState.newTriggerDraft = '';
        showToast(tr('toastTriggerAdded'));
        uiState.triggerMutating = false;
        renderAfterMutation(startTab);
      });
    } finally {
      uiState.triggerMutating = false;
      setTriggerModeControlsDisabled(false);
    }
  };
  document.getElementById('btn-add-trigger')?.addEventListener('click', submitNewTrigger);
  document.getElementById('new-trigger-phrase')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submitNewTrigger();
    }
  });
  panelRoot.querySelectorAll('[data-trigger-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (uiState.triggerMutating) return;
      const startTab = uiState.tab;
      const id = btn.dataset.triggerToggle;
      const enabled = btn.dataset.enabled !== 'true';
      uiState.triggerMutating = true;
      setTriggerModeControlsDisabled(true);
      try {
        await runMutation(btn, async (epoch) => {
          const res = await callTool('app_manage_triggers', { action: 'toggle', id, enabled });
          if (epoch !== uiState.stateEpoch) return;
          uiState.data.config = res.config;
          uiState.triggerMutating = false;
          showToast(tr('toastTriggerToggled'));
          renderAfterMutation(startTab);
        });
      } finally {
        uiState.triggerMutating = false;
        setTriggerModeControlsDisabled(false);
      }
    });
  });
  panelRoot.querySelectorAll('[data-trigger-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (uiState.triggerMutating) return;
      const startTab = uiState.tab;
      const id = btn.dataset.triggerDelete;
      uiState.triggerMutating = true;
      setTriggerModeControlsDisabled(true);
      try {
        await runMutation(btn, async (epoch) => {
          const res = await callTool('app_manage_triggers', { action: 'delete', id });
          if (epoch !== uiState.stateEpoch) return;
          uiState.data.config = res.config;
          uiState.triggerMutating = false;
          showToast(tr('toastTriggerDeleted'));
          renderAfterMutation(startTab);
        });
      } finally {
        uiState.triggerMutating = false;
        setTriggerModeControlsDisabled(false);
      }
    });
  });
  }

  return { renderTriggersTab, bindTriggersTabEvents };
}
