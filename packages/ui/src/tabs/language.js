export function createLanguageTab(ctx) {
  const {
    byId,
    domId,
    idAttrs,
    qs,
    qsa,
    HOST_LANGUAGE_PREF,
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
    resolveHostLang,
    showToast,
    syncHeaderHealth,
    syncStaticChrome,
    tr,
    uiState,
    writeCachedLang,
  } = ctx;

  // ================= TAB 7: LANGUAGE =================

  function renderLanguageTab() {
    const langPref = uiState.langPref || uiState.lang;
    const isFollowHost = langPref === HOST_LANGUAGE_PREF;
    const hostResolvedId = typeof resolveHostLang === 'function' ? resolveHostLang() : uiState.lang;
    const hostResolvedName = getLocalizedLanguageName(uiState.lang, hostResolvedId);
    const followHostHtml = `
        <button type="button" class="lang-option ${isFollowHost ? 'active' : ''}" data-select-lang="${esc(HOST_LANGUAGE_PREF)}" aria-pressed="${isFollowHost}"${uiState.langSwitching ? ' disabled' : ''}>
          <div>
            <div class="lang-option-title">${esc(tr('langFollowHostTitle'))}</div>
            <div class="lang-option-sub">${esc(tr('langFollowHostSub', { lang: hostResolvedName }))}</div>
          </div>
          ${isFollowHost ? `<span class="badge badge-info">${esc(tr('langCurrentBadge'))}</span>` : ''}
        </button>`;
    const optionsHtml = SUPPORTED_LANGUAGES.map((item) => {
      const active = !isFollowHost && uiState.lang === item.id;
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
        <div class="lang-list">${followHostHtml}${optionsHtml}</div>
      </section>`;
  }


  function bindLanguageTabEvents() {
  // ---- TAB 7: LANGUAGE EVENTS ----
  panelRoot.querySelectorAll('[data-select-lang]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextPref = btn.dataset.selectLang;
      if (!nextPref || (nextPref !== HOST_LANGUAGE_PREF && !VALID_LANGUAGE_SET.has(nextPref))) return;
      const curPref = uiState.langPref || uiState.lang;
      if (curPref === nextPref || uiState.langSwitching) return;
      const prevPref = curPref;
      const prevLang = uiState.lang;
      const nextLang = nextPref === HOST_LANGUAGE_PREF
        ? (typeof resolveHostLang === 'function' ? resolveHostLang() : prevLang)
        : nextPref;
      let rolledBack = false;
      uiState.langSwitching = true;
      uiState.inFlightMutations++;
      const epoch = bumpStateEpoch();
      uiState.langPref = nextPref;
      uiState.lang = nextLang;
      writeCachedLang(nextPref);
      render({ preserveView: true });
      try {
        const res = await callTool('app_set_language', { language: nextPref });
        if (epoch === uiState.stateEpoch) {
          uiState.pendingToolResult = null;
          if (res.config && uiState.data) uiState.data.config = res.config;
          showToast(tr('langSwitchedToast'));
        }
      } catch (e) {
        if (epoch === uiState.stateEpoch) {
          uiState.langPref = prevPref;
          uiState.lang = prevLang;
          writeCachedLang(prevPref);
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
              const targetPref = rolledBack ? prevPref : nextPref;
              panelRoot.querySelector(`[data-select-lang="${escapeAttrSelectorValue(targetPref)}"]`)?.focus({ preventScroll: true });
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
