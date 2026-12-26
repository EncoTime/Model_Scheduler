export function createLanguageTab(ctx) {
  const {
    SUPPORTED_LANGUAGES,
    VALID_LANGUAGE_SET,
    bumpStateEpoch,
    callTool,
    esc,
    escapeAttrSelectorValue,
    flushDeferredEditUpdates,
    getLocalizedLanguageName,
    isEditingFormInput,
    panelRoot,
    render,
    showToast,
    syncHeaderHealth,
    syncStaticChrome,
    tr,
    uiState,
    writeCachedLang,
  } = ctx;

  // ================= TAB 7: LANGUAGE =================

  function renderLanguageTab() {
    const optionsHtml = SUPPORTED_LANGUAGES.map((item) => {
      const active = uiState.lang === item.id;
      const localizedTitle = getLocalizedLanguageName(uiState.lang, item.id);
      return `
        <button type="button" class="lang-option ${active ? 'active' : ''}" data-select-lang="${esc(item.id)}" aria-pressed="${active}"${uiState.langSwitching ? ' disabled' : ''}>
          <div>
            <div class="lang-option-title">${esc(localizedTitle)}</div>
            <div class="lang-option-sub">${esc(item.nativeName)}</div>
          </div>
          ${active ? `<span class="badge badge-info">${esc(tr('langCurrentBadge'))}</span>` : ''}
        </button>`;
    }).join('');

    return `
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">${esc(tr('langCardTitle'))}</h2>
        </div>
        <div class="lang-list">${optionsHtml}</div>
      </section>`;
  }


  function bindLanguageTabEvents() {
  // ---- TAB 7: LANGUAGE EVENTS ----
  panelRoot.querySelectorAll('[data-select-lang]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextLang = btn.dataset.selectLang;
      if (!nextLang || !VALID_LANGUAGE_SET.has(nextLang)) return;
      if (uiState.lang === nextLang || uiState.langSwitching) return;
      const prevLang = uiState.lang;
      let rolledBack = false;
      uiState.langSwitching = true;
      uiState.inFlightMutations++;
      const epoch = bumpStateEpoch();
      uiState.lang = nextLang;
      writeCachedLang(nextLang);
      render({ preserveView: true });
      try {
        const res = await callTool('app_set_language', { language: nextLang });
        if (epoch === uiState.stateEpoch) {
          uiState.pendingToolResult = null;
          if (res.config && uiState.data) uiState.data.config = res.config;
          showToast(tr('langSwitchedToast'));
        }
      } catch (e) {
        if (epoch === uiState.stateEpoch) {
          uiState.lang = prevLang;
          writeCachedLang(prevLang);
          rolledBack = true;
          showToast(e?.message || tr('actionFailed'));
        }
      } finally {
        uiState.inFlightMutations = Math.max(0, uiState.inFlightMutations - 1);
        uiState.langSwitching = false;
        if (uiState.tab === 'language' || rolledBack) {
          if (!uiState.dragging && !uiState.editingSlot && !isEditingFormInput()) {
            render({ preserveView: true });
            if (uiState.tab === 'language' && (document.activeElement === document.body || !panelRoot.contains(document.activeElement))) {
              const targetLang = rolledBack ? prevLang : nextLang;
              panelRoot.querySelector(`[data-select-lang="${escapeAttrSelectorValue(targetLang)}"]`)?.focus({ preventScroll: true });
            }
          } else {
            syncStaticChrome();
            syncHeaderHealth();
            if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
            else uiState.pendingRenderAfterEdit = true;
          }
        }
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
  }

  return { renderLanguageTab, bindLanguageTabEvents };
}
