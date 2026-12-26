export function createBackupTab(ctx) {
  const {
    FALLBACK_VERSION,
    app,
    callTool,
    copyTextToClipboard,
    deferOrRenderForTabs,
    esc,
    filterStaleIncomingCooldowns,
    isConfigLockedByActiveRun,
    render,
    renderAfterMutation,
    renderRunningLockBanner,
    runMutation,
    selectCopyShortcutToast,
    showToast,
    syncColabTabVisibility,
    syncLangFromConfig,
    tr,
    translateServerMessage,
    triggerBackgroundQuotaSync,
    uiState,
  } = ctx;

  // ================= TAB 5: CONFIG BACKUP =================

  function renderBackupTab() {
    const version = uiState.data.pluginVersion || FALLBACK_VERSION;
    const configLocked = isConfigLockedByActiveRun();
    const fb = uiState.importFeedback;
    const fbText = fb
      ? Array.isArray(fb.rawWarnings) && fb.rawWarnings.length > 0 && fb.key
        ? tr(fb.key, {
            count: fb.rawWarnings.length,
            details: fb.rawWarnings.map((w) => translateServerMessage(uiState.lang, w)).join('; '),
          })
        : fb.key
          ? tr(fb.key, fb.vars)
          : translateServerMessage(uiState.lang, fb.message)
      : '';
    const feedbackHtml = fb
      ? `<div class="notice ${fb.ok ? 'notice-ok' : 'warn notice-err'}"><span>${esc(fbText)}</span></div>`
      : '';

    return `
      ${renderRunningLockBanner()}
      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${esc(tr('backupExportTitle'))}</h2>
            <p class="card-sub">${esc(tr('backupExportSub', { version }))}</p>
          </div>
          <div class="slot-actions">
            <button type="button" class="btn btn-primary btn-sm" id="btn-export-cfg">${esc(tr('backupGenerate'))}</button>
            <button type="button" class="btn btn-sm" id="btn-copy-export" ${uiState.exportText ? '' : 'disabled'}>${esc(tr('copy'))}</button>
            <button type="button" class="btn btn-sm" id="btn-download-export" ${uiState.exportText ? '' : 'disabled'}>${esc(tr('backupDownload'))}</button>
          </div>
        </div>
        ${
          uiState.exportText
            ? `<textarea id="export-json-box" rows="9" readonly>${esc(uiState.exportText)}</textarea>`
            : `<div class="muted">${esc(tr('backupExportEmpty'))}</div>`
        }
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${esc(tr('backupImportTitle'))}</h2>
            <p class="card-sub">${esc(tr('backupImportSub'))}</p>
          </div>
          <div class="slot-actions">
            <span class="file-pick-wrap">
              <input type="file" id="import-file-input" accept=".json,application/json" class="sr-only"${configLocked ? ' disabled' : ''} />
              <label class="btn btn-sm" for="import-file-input"${configLocked ? ' aria-disabled="true"' : ''}>${esc(tr('backupPickFile'))}</label>
            </span>
            <button type="button" class="btn btn-primary btn-sm" id="btn-import-cfg"${configLocked ? ' disabled' : ''}>${esc(tr('backupVerifyImport'))}</button>
          </div>
        </div>
        ${feedbackHtml}
        <textarea id="import-json-box" rows="9" placeholder="${esc(tr('backupImportPlaceholder'))}"${configLocked ? ' disabled' : ''}>${esc(uiState.importText)}</textarea>
      </section>`;
  }


  function bindBackupTabEvents() {
  // ---- BACKUP TAB EVENTS ----
  document.getElementById('btn-export-cfg')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    const epoch = uiState.stateEpoch;
    try {
      const res = await callTool('app_export_config', {});
      if (epoch !== uiState.stateEpoch) return;
      uiState.exportText = JSON.stringify(res.backup, null, 2);
      showToast(tr('toastBackupGenerated', { version: res.backup?.pluginVersion || uiState.data.pluginVersion }));
      deferOrRenderForTabs(['backup']);
    } catch (e) {
      if (epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  });

  document.getElementById('btn-copy-export')?.addEventListener('click', async () => {
    const box = document.getElementById('export-json-box');
    const copied = await copyTextToClipboard(uiState.exportText);
    if (copied) {
      showToast(tr('toastCopied'));
      return;
    }
    if (box) {
      box.focus();
      box.select();
    }
    showToast(selectCopyShortcutToast());
  });

  document.getElementById('btn-download-export')?.addEventListener('click', async () => {
    if (!uiState.exportText) return;
    const version = uiState.data?.pluginVersion || FALLBACK_VERSION;
    const fileName = `model-scheduler-backup-v${version}.json`;
    try {
      if (app.getHostCapabilities()?.downloadFile && typeof app.downloadFile === 'function') {
        const dlRes = await app.downloadFile({
          contents: [
            {
              type: 'resource',
              resource: {
                uri: `file:///${fileName}`,
                mimeType: 'application/json',
                text: uiState.exportText,
              },
            },
          ],
        });
        if (!dlRes?.isError) {
          showToast(tr('toastDownloadStarted'));
          return;
        }
      }
    } catch {
      // Fall back to Blob anchor download below
    }
    try {
      const blob = new Blob([uiState.exportText], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(tr('toastDownloadStarted'));
    } catch {
      const box = document.getElementById('export-json-box');
      if (box) {
        box.focus();
        box.select();
      }
      showToast(selectCopyShortcutToast());
    }
  });

  document.getElementById('import-json-box')?.addEventListener('input', (ev) => {
    uiState.importText = ev.target.value;
    uiState.importFeedback = null;
  });

  document.getElementById('import-file-input')?.addEventListener('change', async (ev) => {
    const inputEl = ev.target;
    if (isConfigLockedByActiveRun()) {
      inputEl.value = '';
      return;
    }
    const file = inputEl.files?.[0];
    if (!file) return;
    try {
      uiState.importText = await file.text();
      uiState.importFeedback = null;
      const box = document.getElementById('import-json-box');
      if (box) box.value = uiState.importText;
      showToast(tr('toastFileLoaded', { name: file.name }));
      render({ preserveView: true });
    } catch {
      uiState.importFeedback = { ok: false, key: 'errParamInvalid', message: '配置参数错误' };
      showToast(tr('errParamInvalid'));
      render({ preserveView: true });
    } finally {
      inputEl.value = '';
    }
  });

  document.getElementById('btn-import-cfg')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const btn = ev.currentTarget;
    const box = document.getElementById('import-json-box');
    const text = (box?.value ?? uiState.importText ?? '').trim();
    uiState.importText = text;
    if (!text) {
      uiState.importFeedback = { ok: false, key: 'errParamInvalid', message: '配置参数错误' };
      showToast(tr('errParamInvalid'));
      render();
      return;
    }
    await runMutation(
      btn,
      async (epoch) => {
        const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
        try {
          const res = await callTool('app_import_config', { jsonText: text });
          if (epoch !== uiState.stateEpoch) return;
          uiState.data.config = res.config;
          syncLangFromConfig(res.config);
          syncColabTabVisibility();
          if (res.keys) {
            uiState.keysReqSeq += 1;
            uiState.data.keys = res.keys;
          }
          if (res.balanceAuth) uiState.data.balanceAuth = res.balanceAuth;
          if (res.cooldowns) {
            uiState.data.cooldowns = filterStaleIncomingCooldowns(res.cooldowns, epoch, startCooldownCompletionSeq);
          }
          if (res.clis) uiState.data.clis = res.clis;
          if ('agyQuota' in res) uiState.data.agyQuota = res.agyQuota;
          if ('opencodeQuota' in res) uiState.data.opencodeQuota = res.opencodeQuota;
          if ('colabQuota' in res) uiState.data.colabQuota = res.colabQuota;
          if (res.providerQuotas) uiState.data.providerQuotas = res.providerQuotas;
          if (res.updaterStatus) uiState.data.updaterStatus = res.updaterStatus;
          if (res.loggingMeta) uiState.data.loggingMeta = res.loggingMeta;
          uiState.selectedModelsDraft = {};
          uiState.exportText = '';
          uiState.diagnosticsText = '';
          uiState.logEntries = [];
          uiState.logsReqSeq += 1;
          uiState.logsLoading = false;
          uiState.providerPickerMode = null;
          uiState.providerDraft = null;
          uiState.modelSearch = '';
          uiState.confirmUninstallCliId = null;
          uiState.editingSlot = null;
          uiState.newTriggerDraft = '';
          const warnings = Array.isArray(res?.warnings) ? res.warnings.filter(Boolean) : [];
          if (warnings.length > 0) {
            const translatedWarnings = warnings.map((w) => translateServerMessage(uiState.lang, w));
            const vars = { count: warnings.length, details: translatedWarnings.join('; ') };
            const msg = tr('toastImportOkWithWarnings', vars);
            uiState.importFeedback = {
              ok: true,
              key: 'toastImportOkWithWarnings',
              vars,
              rawWarnings: warnings,
              message: msg,
            };
            showToast(msg);
          } else {
            uiState.importFeedback = { ok: true, key: 'backupImportOk', message: tr('backupImportOk') };
            showToast(tr('toastImportOk'));
          }
          renderAfterMutation(startTab, { preserveView: false });
          void triggerBackgroundQuotaSync();
        } catch (e) {
          if (epoch !== uiState.stateEpoch) return;
          const msg = e?.message || '配置参数错误';
          uiState.importFeedback = { ok: false, message: msg };
          renderAfterMutation(startTab, { preserveView: false });
          throw e;
        }
      },
      { configLockedAction: true },
    );
  });
  }

  return { renderBackupTab, bindBackupTabEvents };
}
