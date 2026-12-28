export function createRunsTab(ctx) {
  const {
    byId,
    domId,
    idAttrs,
    qs,
    qsa,
    FALLBACK_VERSION,
    LOCKED_CONFIG_TABS,
    callTool,
    copyConversationId,
    copyTextToClipboard,
    deferOrRenderForTabs,
    ensureActiveRunPolling,
    ensureUpdatePolling,
    esc,
    filterStaleIncomingCooldowns,
    formatBytes,
    formatDuration,
    formatFailureKindI18n,
    formatLocalTimestamp,
    formatQueryTime,
    getActiveRunBranches,
    getActiveRunsList,
    getRefreshCooldownMs,
    getRunModeBadgeLabel,
    groupRunsIntoTasks,
    isConfigLockedByActiveRun,
    isEditingFormInput,
    openExternalUrl,
    panelRoot,
    patchRefreshButtons,
    providerDisplayName,
    refreshStateAfterUpdate,
    render,
    renderAfterMutation,
    renderRefreshButtonMarkup,
    runMutation,
    runnerDisplayName,
    selectCopyShortcutToast,
    showToast,
    startRefreshCooldown,
    syncHeaderHealth,
    topUpdateBtn,
    tr,
    translateServerMessage,
    translateUpdaterLog,
    uiState,
    writeDismissedUpdateVersion,
  } = ctx;

  // ================= TAB 6: RUNS & DIAGNOSTICS =================

  function toSafeDomId(key) {
    return String(key ?? '').replace(/[^A-Za-z0-9-]/gu, (ch) => `_x${ch.codePointAt(0).toString(16)}_`);
  }

  function formatPluginVersionPill(versions) {
    const list = [];
    for (const raw of Array.isArray(versions) ? versions : []) {
      if (typeof raw !== 'string') continue;
      const normalized = raw.trim().replace(/^v/iu, '').trim().slice(0, 32);
      if (normalized && !list.includes(normalized)) list.push(normalized);
    }
    if (list.length === 0) return '';
    let label = '';
    let title = '';
    if (list.length === 1) {
      label = `v${list[0]}`;
      title = label;
    } else if (list.length === 2) {
      label = `v${list[0]} → v${list[1]}`;
      title = label;
    } else {
      label = `v${list[0]} → … → v${list[list.length - 1]}`;
      title = list.map((v) => `v${v}`).join(' → ');
    }
    return `<span class="badge badge-muted mono" title="${esc(title)}">${esc(label)}</span>`;
  }

  function renderRunCard(r, { blockTitle = '' } = {}) {
    const normTaskTitle = String(r.taskTitle ?? '').trim().replace(/\s+/gu, ' ').toLowerCase();
    const normBlockTitle = String(blockTitle ?? '').trim().replace(/\s+/gu, ' ').toLowerCase();
    const showTaskTitle = normTaskTitle !== '' && normTaskTitle !== normBlockTitle;
    const runVer = typeof r?.pluginVersion === 'string' ? r.pluginVersion.trim().replace(/^v/iu, '').trim().slice(0, 32) : '';
    const stBadge =
      r.status === 'succeeded'
        ? `<span class="badge badge-ok">${esc(tr('runSucceeded'))}</span>`
        : r.status === 'aborted'
          ? `<span class="badge badge-warn">${esc(tr('runAborted'))}</span>`
          : `<span class="badge badge-err">${esc(tr('runFailed'))}</span>`;

    const chain = (Array.isArray(r.attempts) ? r.attempts : [])
      .filter((a) => a && typeof a === 'object')
      .map((a) => {
        const cls =
          a.outcome === 'succeeded'
            ? 'badge-ok'
            : a.outcome === 'skipped' || a.outcome === 'cancelled_by_race'
              ? 'badge-muted'
              : 'badge-warn';
        let detail;
        if (a.outcome === 'succeeded') {
          detail = `${tr('runSucceeded')} ${formatDuration(a.durationMs)}`;
        } else if (a.outcome === 'cancelled_by_race') {
          detail = formatFailureKindI18n(uiState.lang, 'cancelled_by_race');
        } else {
          const label = formatFailureKindI18n(uiState.lang, a.failureKind || a.outcome);
          detail = a.outcome !== 'skipped' && Number(a.durationMs) > 0 ? `${label} ${formatDuration(a.durationMs)}` : label;
        }
        return `<span class="badge ${cls}">${esc(providerDisplayName(a.providerId))} (${esc(detail)})</span>`;
      })
      .join('<span>→</span>');
    const modeBadgeLabel = r.mode && r.mode !== 'serial' ? getRunModeBadgeLabel(r.mode) : '';
    const modeBadgeHtml = modeBadgeLabel ? `<span class="badge badge-muted">${esc(modeBadgeLabel)}</span>` : '';

    const filesNote =
      Array.isArray(r.changedFiles) && r.changedFiles.length > 0
        ? `<div class="muted mono">${esc(tr('runChangedFiles', { count: r.changedFiles.length, files: r.changedFiles.join(', ') }))}</div>`
        : '';

    const usageParts = [];
    if (r.usage && typeof r.usage === 'object') {
      const inTok = r.usage.input_tokens ?? r.usage.prompt_tokens;
      const outTok = r.usage.output_tokens ?? r.usage.completion_tokens;
      const safeIn = typeof inTok === 'number' && Number.isFinite(inTok) && inTok >= 0 ? inTok : null;
      const safeOut = typeof outTok === 'number' && Number.isFinite(outTok) && outTok >= 0 ? outTok : null;
      if (safeIn !== null || safeOut !== null) {
        usageParts.push(tr('runTokensSummary', { input: safeIn ?? 0, output: safeOut ?? 0 }));
      }
    }
    const translateErr = (msg) => (typeof translateServerMessage === 'function' ? translateServerMessage(uiState.lang, msg) : msg);
    const attemptDetails = (Array.isArray(r.attempts) ? r.attempts : [])
      .filter((a) => a && typeof a === 'object')
      .map((a, idx) => {
        const outcomeLabel =
          a.outcome === 'succeeded'
            ? tr('runSucceeded')
            : typeof formatFailureKindI18n === 'function'
              ? formatFailureKindI18n(uiState.lang, a.failureKind || a.outcome)
              : a.failureKind || a.outcome;
        const parts = [
          `#${idx + 1} ${providerDisplayName(a.providerId)}`,
          a.model ? a.model : '',
          a.runner ? `[${typeof runnerDisplayName === 'function' ? runnerDisplayName(a.runner) : a.runner}]` : '',
          outcomeLabel,
          a.exitCode !== null && a.exitCode !== undefined ? `exit=${a.exitCode}` : '',
          a.durationMs ? formatDuration(a.durationMs) : '',
          a.error ? `— ${translateErr(a.error)}` : '',
        ].filter(Boolean);
        return `<div class="muted mono text-xs">${esc(parts.join(' '))}</div>`;
      })
      .join('');
    const detailBox =
      usageParts.length > 0 || attemptDetails
        ? `<details class="mt-2" data-details-id="run-${esc(r.id || r.startedAt || '')}"><summary class="run-details-summary">${esc(tr('runDetailsSummary'))}${usageParts.length ? ` · ${esc(usageParts.join(' '))}` : ''}</summary><div class="run-details-body">${attemptDetails}</div></details>`
        : '';

    return `
                <div class="slot-row">
                  <div class="slot-info w-full">
                    <div class="card-header">
                      <div class="slot-title">
                        <span class="badge badge-info">${esc(r.stage === 'plan' ? tr('stagePlan') : tr('stageImplement'))}</span>
                        ${modeBadgeHtml}
                        ${stBadge}
                        ${r.hostSurface && r.hostSurface !== 'app' ? `<span class="badge badge-muted">${esc(String(r.hostSurface).toUpperCase())}</span>` : ''}
                        ${runVer ? `<span class="badge badge-muted mono">v${esc(runVer)}</span>` : ''}
                        <span class="muted">${esc(formatLocalTimestamp(r.startedAt, r.completedAt))} · ${esc(tr('runTotalDur', { dur: formatDuration(r.durationMs) }))}</span>
                      </div>
                    </div>
                    ${showTaskTitle ? `<div class="muted runs-card-task" title="${esc(r.taskTitle)}">${esc(r.taskTitle)}</div>` : ''}
                    <div class="trace-chain mt-2">${chain || `<span class="muted">${esc(tr('runNoAttempts'))}</span>`}</div>
                    ${filesNote}
                    ${r.error ? `<div class="muted text-err mt-1">${esc(translateErr(r.error))}</div>` : ''}
                    ${detailBox}
                  </div>
                </div>`;
  }

  function runStatusBadgeClass(status) {
    if (status === 'succeeded') return 'badge-ok';
    if (status === 'aborted') return 'badge-warn';
    return 'badge-err';
  }

  function renderRunStatusBadge(status) {
    if (status === 'succeeded') return `<span class="badge badge-ok">${esc(tr('runSucceeded'))}</span>`;
    if (status === 'aborted') return `<span class="badge badge-warn">${esc(tr('runAborted'))}</span>`;
    return `<span class="badge badge-err">${esc(tr('runFailed'))}</span>`;
  }

  function resolveRunTaskTitle(group) {
    const sessionTitle = String(group?.sessionTitle ?? '').trim();
    if (sessionTitle) return sessionTitle;
    const taskTitle = String(group?.taskTitle ?? '').trim();
    if (taskTitle) return taskTitle;
    return group.sampleFile
      ? tr('runsTaskFallbackWithFile', { num: group.index, file: group.sampleFile })
      : tr('runsTaskFallbackTitle', { num: group.index });
  }

  function renderRunTaskTab(group, isSelected) {
    const safeKey = toSafeDomId(group.key);
    const title = resolveRunTaskTitle(group);
    const wsBadgeHtml = group.workspaceName
      ? `<span class="badge badge-muted runs-ws-badge" title="${esc(group.workspaceName)}">${esc(group.workspaceName)}</span>`
      : '';
    const stageBadges = [];
    if (group.planRuns.length > 0) {
      const count = group.planRuns.length;
      const cls = runStatusBadgeClass(String(group.latestPlanStatus || group.planRuns[0]?.status || '').toLowerCase());
      stageBadges.push(
        `<span class="badge ${cls} runs-stage-mini">${esc(tr('runsStagePlanShort'))}${count > 1 ? ` ×${count}` : ''}</span>`,
      );
    }
    if (group.implementRuns.length > 0) {
      const count = group.implementRuns.length;
      const cls = runStatusBadgeClass(String(group.latestImplementStatus || group.implementRuns[0]?.status || '').toLowerCase());
      stageBadges.push(
        `<span class="badge ${cls} runs-stage-mini">${esc(tr('runsStageImplShort'))}${count > 1 ? ` ×${count}` : ''}</span>`,
      );
    }
    const dotClass =
      group.status === 'succeeded' ? 'ok' : group.status === 'aborted' ? 'warn' : 'err';
    return `<button type="button" class="runs-task-tab" role="tab" id="${domId(`run-task-tab-${safeKey}`)}" aria-controls="${domId("runs-task-panel")}" aria-selected="${isSelected ? 'true' : 'false'}" tabindex="${isSelected ? '0' : '-1'}" data-task-key="${esc(group.key)}" data-conv-id="${esc(group.conversationId || '')}">
      <span class="runs-task-tab-main">
        <span class="runs-status-dot runs-status-${dotClass}" aria-hidden="true"></span>
        ${group.conversationId
          ? `<span class="runs-task-conv-id mono" title="${esc(tr('runsCopyConvIdHint'))}">${esc(group.conversationId)}</span>`
          : `<span class="runs-task-title" title="${esc(title)}">${esc(title)}</span>`}
      </span>
      <span class="runs-task-tab-meta">
        ${wsBadgeHtml}
        ${stageBadges.join('')}
        <span class="muted runs-task-time">${esc(formatQueryTime(group.latestAt || group.startedAt))}</span>
        <span class="muted runs-task-dur">${esc(formatDuration(group.totalDurationMs))}</span>
      </span>
    </button>`;
  }

  function renderRunTaskDetail(group) {
    const activeSafeKey = toSafeDomId(group.key);
    const title = resolveRunTaskTitle(group);
    const workspaceNames = group.workspaceNames?.length
      ? group.workspaceNames
      : group.workspaceName
        ? [group.workspaceName]
        : [];
    const wsBadges = workspaceNames
      .map((name) => `<span class="badge badge-muted runs-ws-badge" title="${esc(name)}">${esc(name)}</span>`)
      .join('');
    const versionPillHtml = formatPluginVersionPill(group.pluginVersions?.length ? group.pluginVersions : group.latestPluginVersion ? [group.latestPluginVersion] : []);
    const convCopyRow = group.conversationId
      ? `<div class="runs-conv-row"><span class="runs-conv-label muted">${esc(tr('runsConvIdLabel'))}</span><button type="button" class="runs-conv-copy-btn" data-copy-conv-id="${esc(group.conversationId)}" title="${esc(tr('runsCopyConvIdHint'))}" aria-label="${esc(tr('runsCopyConvIdHint'))}"><code class="runs-conv-copy-id">${esc(group.conversationId)}</code><span class="runs-conv-copy-hint" aria-hidden="true">${esc(tr('copy'))}</span></button></div>`
      : '';
    const surfaceBadges = (group.hostSurfaces || [])
      .filter((surface) => surface && surface !== 'app')
      .map((surface) => `<span class="badge badge-muted">${esc(String(surface).toUpperCase())}</span>`)
      .join('');
    const fullTime = formatLocalTimestamp(group.latestAt, group.startedAt);
    const combinedTokens = (Number(group.totalInputTokens) || 0) + (Number(group.totalOutputTokens) || 0);
    const tokenNote =
      combinedTokens > 0
        ? `<span class="muted">${esc(tr('runsCombinedTokens', { input: group.totalInputTokens, output: group.totalOutputTokens }))}</span>`
        : '';
    const tasks = Array.isArray(group.tasks) && group.tasks.length > 0 ? group.tasks : [group];
    const taskBlocks = tasks
      .map((task) => {
        const blockTitle = String(task.title ?? '').trim() || resolveRunTaskTitle(task);
        const blockTime = formatLocalTimestamp(task.latestAt, task.startedAt);
        const blockTokens = (Number(task.totalInputTokens) || 0) + (Number(task.totalOutputTokens) || 0);
        const blockTokenNote =
          blockTokens > 0
            ? `<span class="muted">${esc(tr('runsCombinedTokens', { input: task.totalInputTokens, output: task.totalOutputTokens }))}</span>`
            : '';
        const implementSection =
          task.implementRuns.length > 0
            ? `<div class="runs-stage-group">
            <h3 class="runs-stage-heading">${esc(tr('stageImplement'))}</h3>
            <div class="row-list">${task.implementRuns.map((r) => renderRunCard(r, { blockTitle })).join('')}</div>
          </div>`
            : '';
        const planSection =
          task.planRuns.length > 0
            ? `<div class="runs-stage-group">
            <h3 class="runs-stage-heading">${esc(tr('stagePlan'))}</h3>
            <div class="row-list">${task.planRuns.map((r) => renderRunCard(r, { blockTitle })).join('')}</div>
          </div>`
            : '';
        return `<section class="runs-task-block" data-subtask-key="${esc(task.key || '')}">
          <div class="runs-task-block-head">
            <div class="runs-task-block-title">${esc(blockTitle)}</div>
            <div class="runs-task-block-meta">
              ${renderRunStatusBadge(task.status)}
              ${blockTime ? `<span class="muted">${esc(blockTime)}</span>` : ''}
              <span class="muted">${esc(tr('runTotalDur', { dur: formatDuration(task.totalDurationMs) }))}</span>
              ${blockTokenNote}
            </div>
          </div>
          <div class="runs-task-block-body">
            ${implementSection}
            ${planSection}
          </div>
        </section>`;
      })
      .join('');
    return `<div class="runs-task-detail" ${idAttrs("runs-task-panel")} role="tabpanel" aria-labelledby="${domId(`run-task-tab-${activeSafeKey}`)}" tabindex="0" data-scroll-${idAttrs("runs-task-detail")}>
      <div class="runs-detail-head">
        <div class="runs-detail-title-row">
          ${group.conversationId ? `${convCopyRow}${wsBadges}${versionPillHtml}` : `<div class="runs-detail-title">${esc(title)}</div>${wsBadges}${versionPillHtml}`}
        </div>
        <div class="runs-detail-meta">
          ${renderRunStatusBadge(group.status)}
          ${surfaceBadges}
          ${fullTime ? `<span class="muted">${esc(fullTime)}</span>` : ''}
          <span class="muted">${esc(tr('runTotalDur', { dur: formatDuration(group.totalDurationMs) }))}</span>
          ${tokenNote}
        </div>
      </div>
      <div class="runs-task-blocks">
        ${taskBlocks}
      </div>
    </div>`;
  }

  function renderRunsTab() {
    const { runs } = uiState.data;
    const activeRuns = getActiveRunsList();

    let activeBanner = '';
    if (activeRuns.length > 0) {
      const headerRow =
        activeRuns.length > 1
          ? `<div class="active-runs-header">
               <strong>${esc(tr('activeRunsCount', { count: activeRuns.length }))}</strong>
               <button type="button" class="btn btn-danger btn-sm" data-cancel-run="">${esc(tr('abortAllRuns'))}</button>
             </div>`
          : '';
      const rowsHtml = activeRuns
        .map((ar) => {
          const modeLbl = ar.mode && ar.mode !== 'serial' ? getRunModeBadgeLabel(ar.mode) : '';
          const branches = getActiveRunBranches(ar);
          const channelHtml =
            branches.length > 0
              ? branches
                  .map((b) => `<code>${esc(providerDisplayName(b.providerId))}${b.model ? `:${esc(b.model)}` : ''}</code>`)
                  .join(' · ')
              : `<code>${esc(providerDisplayName(ar.providerId))}${ar.model ? `:${esc(ar.model)}` : ''}</code>`;
          return `
            <div class="notice warn">
              <span>
                <strong>${esc(tr('activeRunPrefix'))}</strong>${esc(ar.stage === 'plan' ? tr('stagePlan') : tr('stageImplement'))}
                ${modeLbl ? `<span class="badge badge-muted">${esc(modeLbl)}</span>` : ''} ·
                ${esc(tr('activeRunChannel'))} ${channelHtml} ·
                <span data-active-run-elapsed="${esc(ar.id)}">${esc(tr('activeRunElapsed', { dur: formatDuration(ar.elapsedMs) }))}</span>
              </span>
              <button type="button" class="btn btn-danger btn-sm" data-cancel-run="${esc(ar.id)}">${esc(tr('abortRun'))}</button>
            </div>`;
        })
        .join('');
      activeBanner = `<div class="active-runs-stack">${headerRow}${rowsHtml}</div>`;
    }

    const groups = groupRunsIntoTasks(runs || []);
    const activeGroup =
      groups.find((g) => String(g.key) === String(uiState.selectedRunTaskKey)) || groups[0] || null;
    uiState.selectedRunTaskKey = activeGroup ? activeGroup.key : null;

    const workbenchHtml =
      groups.length > 0 && activeGroup
        ? `<div class="runs-workbench">
            <div class="runs-list-shell">
              <div class="runs-task-list" role="tablist" aria-orientation="vertical" aria-label="${esc(tr('runsTaskListLabel'))}" data-scroll-${idAttrs("runs-task-list")}>
                ${groups.map((g) => renderRunTaskTab(g, g.key === activeGroup.key)).join('')}
              </div>
              <div class="vscroll-rail" data-vscroll-for="${domId("runs-task-list")}" aria-hidden="true"><div class="vscroll-thumb"></div></div>
            </div>
            <div class="runs-detail-shell">
              ${renderRunTaskDetail(activeGroup)}
              <div class="vscroll-rail" data-vscroll-for="${domId("runs-task-detail")}" aria-hidden="true"><div class="vscroll-thumb"></div></div>
            </div>
          </div>`
        : `<div class="row-list"><div class="muted">${esc(tr('noRuns'))}</div></div>`;

    return `
      ${activeBanner}

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">${esc(tr('runsTitle', { count: groups.length > 0 ? tr('runsTaskCount', { tasks: groups.length, runs: (runs || []).length }) : 0 }))}</h2>
          <div class="slot-actions">
            <button type="button" class="btn btn-sm" ${idAttrs("btn-gen-diag")}>${esc(tr('genDiagnostics'))}</button>
            <button type="button" class="btn btn-sm btn-danger" ${idAttrs("btn-clear-runs")}>${esc(tr('clear'))}</button>
          </div>
        </div>
        ${workbenchHtml}
      </section>

      ${
        uiState.diagnosticsText
          ? `<section class="card">
              <div class="card-header">
                <h2 class="card-title">${esc(tr('diagReportTitle'))}</h2>
                <button type="button" class="btn btn-sm btn-primary" ${idAttrs("btn-copy-diag")}>${esc(tr('copy'))}</button>
              </div>
              <textarea ${idAttrs("diag-box")} rows="10" readonly>${esc(uiState.diagnosticsText)}</textarea>
            </section>`
          : ''
      }

      ${(() => {
        const lCfg = uiState.data.config?.logging || { enabled: true, level: 'info', retentionHours: 72, dir: '' };
        const lMeta = uiState.data.loggingMeta || { defaultDir: '', effectiveDir: '', fileCount: 0, totalBytes: 0 };
        const lvlBadge = !lCfg.enabled
          ? `<span class="badge badge-muted">${esc(tr('disabledBadge'))}</span>`
          : `<span class="badge badge-info">${esc(String(lCfg.level || 'info').toUpperCase())} · ${esc(lCfg.retentionHours ?? 72)}h</span>`;
        const statsText = tr('loggingStats', {
          files: lMeta.fileCount ?? 0,
          size: formatBytes(lMeta.totalBytes ?? 0),
        });

        let viewerHtml = '';
        if (uiState.logsOpen) {
          const logEntries = Array.isArray(uiState.logEntries)
            ? uiState.logEntries.filter((e) => e && typeof e === 'object')
            : [];
          const logRows = uiState.logsLoading
            ? `<div class="muted">${esc(tr('loadingState'))}</div>`
            : !logEntries.length
              ? `<div class="muted">${esc(tr('loggingEmpty'))}</div>`
              : logEntries
                  .map((e) => {
                    const lvlCls = e.level === 'error' ? 'badge-err' : e.level === 'warn' ? 'badge-warn' : 'badge-ok';
                    const catLabel = e.category === 'model' ? tr('loggingCatModel') : tr('loggingCatPlugin');
                    let metaStr = '';
                    if (e.meta) {
                      try {
                        metaStr = JSON.stringify(e.meta);
                      } catch {
                        metaStr = '[unserializable]';
                      }
                    }
                    return `
                      <div class="log-entry">
                        <div class="log-entry-head">
                          <span class="muted">${esc(formatQueryTime(e.ts))}</span>
                          <span class="badge ${lvlCls}">${esc(String(e.level || 'info').toUpperCase())}</span>
                          <span class="badge badge-muted">${esc(catLabel)}</span>
                          <span class="muted">${esc(e.event || '')}</span>
                        </div>
                        <div class="log-entry-msg">${esc(e.msg || '')}</div>
                        ${metaStr ? `<div class="log-entry-meta">${esc(metaStr)}</div>` : ''}
                      </div>`;
                  })
                  .join('');

          viewerHtml = `
            <div class="inline-form mt-1">
              <select ${idAttrs("log-filter-cat")} class="select-auto">
                <option value="all" ${uiState.logFilterCategory === 'all' ? 'selected' : ''}>${esc(tr('loggingCatAll'))}</option>
                <option value="model" ${uiState.logFilterCategory === 'model' ? 'selected' : ''}>${esc(tr('loggingCatModel'))}</option>
                <option value="plugin" ${uiState.logFilterCategory === 'plugin' ? 'selected' : ''}>${esc(tr('loggingCatPlugin'))}</option>
              </select>
              <select ${idAttrs("log-filter-level")} class="select-auto-sm">
                <option value="all" ${uiState.logFilterLevel === 'all' ? 'selected' : ''}>${esc(tr('loggingLevelAll'))}</option>
                <option value="info" ${uiState.logFilterLevel === 'info' ? 'selected' : ''}>INFO</option>
                <option value="warn" ${uiState.logFilterLevel === 'warn' ? 'selected' : ''}>WARN</option>
                <option value="error" ${uiState.logFilterLevel === 'error' ? 'selected' : ''}>ERROR</option>
              </select>
              ${renderRefreshButtonMarkup({ id: 'btn-refresh-logs', key: 'logs' })}
            </div>
            <div class="log-viewer" data-scroll-${idAttrs("log-viewer")}>${logRows}</div>`;
        }

        return `
          <section class="card">
            <div class="card-header">
              <div class="row-inline">
                <h2 class="card-title">${esc(tr('loggingTitle'))}</h2>
                ${lvlBadge}
                <span class="muted">${esc(statsText)}</span>
              </div>
              <div class="slot-actions">
                <button type="button" class="btn btn-sm" ${idAttrs("btn-toggle-logs")}>${esc(uiState.logsOpen ? tr('loggingHide') : tr('loggingView'))}</button>
                <button type="button" class="btn btn-sm btn-danger" ${idAttrs("btn-clear-logs")}>${esc(tr('loggingClear'))}</button>
              </div>
            </div>

            <div class="form-grid">
              <div class="field">
                <label>${esc(tr('loggingEnabled'))}</label>
                <select ${idAttrs("log-enabled")}>
                  <option value="true" ${lCfg.enabled !== false ? 'selected' : ''}>${esc(tr('enable'))}</option>
                  <option value="false" ${lCfg.enabled === false ? 'selected' : ''}>${esc(tr('disable'))}</option>
                </select>
              </div>
              <div class="field">
                <label>${esc(tr('loggingLevel'))}</label>
                <select ${idAttrs("log-level")}>
                  <option value="info" ${lCfg.level === 'info' ? 'selected' : ''}>info</option>
                  <option value="warn" ${lCfg.level === 'warn' ? 'selected' : ''}>warn</option>
                  <option value="error" ${lCfg.level === 'error' ? 'selected' : ''}>error</option>
                </select>
              </div>
              <div class="field">
                <label>${esc(tr('loggingRetention'))}</label>
                <input type="number" ${idAttrs("log-retention")} min="1" max="720" value="${esc(lCfg.retentionHours ?? 72)}" />
              </div>
              <div class="field full">
                <label>${esc(tr('loggingDir'))}</label>
                <input type="text" ${idAttrs("log-dir")} value="${esc(lCfg.dir || '')}" placeholder="${esc(lMeta.defaultDir || '')}" />
              </div>
            </div>

            <div>
              <button type="button" class="btn btn-primary btn-sm" ${idAttrs("btn-save-logging")}>${esc(tr('save'))}</button>
            </div>
            ${viewerHtml}
          </section>`;
      })()}

      ${(() => {
        const uCfg = uiState.data.config?.updater || {};
        const uSt = uiState.data.updaterStatus || {};
        const job = uSt.job || { state: 'idle' };
        const install = uSt.install || {};
        const isUpdating = job.state === 'running';
        const isInstalledDone = job.state === 'succeeded' && Boolean(job.restartRequired);
        const isLiveReloaded = job.state === 'succeeded' && Boolean(job.liveReloaded) && !job.restartRequired;
        const installedTargetVer = String(job.targetVersion || '').trim();
        const latestVer = uSt.latestVersion || uSt.lastCheck?.latestVersion || '';
        const hasUpdate = Boolean(uSt.hasUpdate || uSt.state === 'update_available' || uSt.lastCheck?.hasUpdate);
        const hasNewerBeyondInstalled = Boolean(
          hasUpdate && latestVer && installedTargetVer && latestVer !== installedTargetVer,
        );
        const isUpToDate = uSt.state === 'up_to_date' || uSt.lastCheck?.status === 'up_to_date';
        const canAutoUpdate = Boolean(install.canAutoUpdate && install.profile);
        const calloutDismissed =
          uiState.dismissedUpdateCallout ||
          (installedTargetVer && uiState.dismissedUpdateVersion === installedTargetVer);
        const releaseUrl = uSt.releaseUrl || '';
        const npmCmd = uSt.upgradeCommands?.npm || '';
        const statusMsg = uSt.error || uSt.lastCheck?.message || '';
        const profileBadge = install.profile
          ? `<span class="badge badge-muted mono">${esc(tr('updaterProfileBadge', { profile: install.profile, kind: install.kind || 'unknown' }))}</span>`
          : '';
        const statusBadge = isUpdating
          ? `<span class="badge badge-info">${esc(tr('topUpdating'))}</span>`
          : isLiveReloaded
            ? `<span class="badge badge-ok">v${esc(installedTargetVer || latestVer)}</span>`
            : hasNewerBeyondInstalled
            ? `<span class="badge badge-info">${esc(tr('updaterAvailable', { ver: latestVer }))}</span>`
            : isInstalledDone
              ? `<span class="badge badge-ok">${esc(tr('updaterInstalledBadge', { ver: installedTargetVer || latestVer }))}</span>`
              : job.state === 'pending'
                ? `<span class="badge badge-warn">${esc(tr('updaterPendingBadge'))}</span>`
                : hasUpdate
                  ? `<span class="badge badge-info">${esc(tr('updaterAvailable', { ver: latestVer }))}</span>`
                  : isUpToDate
                    ? `<span class="badge badge-ok">${esc(tr('updaterUpToDate'))}</span>`
                    : uSt.state === 'failed' || job.state === 'failed' || job.state === 'blocked'
                      ? `<span class="badge badge-warn">${esc(tr('actionFailed'))}</span>`
                      : `<span class="badge badge-muted">v${esc(uiState.data.pluginVersion || FALLBACK_VERSION)}</span>`;

        const defaultOpen = Boolean(hasUpdate || isUpdating || (isInstalledDone && !calloutDismissed) || job.state === 'failed' || job.state === 'pending' || job.state === 'blocked' || uSt.state === 'failed');

        let jobNoticeHtml = '';
        if (isLiveReloaded) {
          jobNoticeHtml = `<div class="notice notice-ok notice-stack mt-2" role="status">
            <span><strong>${esc(tr('updaterLiveReloadedTitle', { ver: installedTargetVer || latestVer }))}</strong></span>
            <span>${esc(tr('updaterLiveReloadedHint'))}</span>
          </div>`;
        } else if (isInstalledDone && !calloutDismissed) {
          jobNoticeHtml = `<div class="notice notice-ok notice-stack mt-2" role="status">
            <span><strong>${esc(tr('updaterSucceededTitle', { ver: installedTargetVer || latestVer }))}</strong></span>
            <span>${esc(tr('updaterSucceededHint'))}</span>
            <div class="slot-actions">
              <button type="button" class="btn btn-sm btn-primary" ${idAttrs('btn-dismiss-update-callout')}>${esc(tr('updaterLater'))}</button>
              <button type="button" class="btn btn-sm btn-ghost" ${idAttrs('btn-hard-reload-ui')}>${esc(tr('updaterReloadNow'))}</button>
            </div>
          </div>`;
        } else if (job.state === 'pending') {
          const timeText = typeof job.availableAt === 'number' ? formatLocalTimestamp(job.availableAt) : '';
          jobNoticeHtml = `<div class="notice warn mt-2" role="status"><span>${esc(
            timeText
              ? tr('updaterPendingUntil', { ver: job.targetVersion || latestVer, time: timeText })
              : tr('updaterPendingGeneric', { ver: job.targetVersion || latestVer }),
          )}</span></div>`;
        } else if (job.state === 'blocked') {
          jobNoticeHtml = `<div class="notice ${job.code === 'syncing' ? '' : 'warn '}mt-2" role="${job.code === 'syncing' ? 'status' : 'alert'}"><span>${esc(
            job.code === 'syncing'
              ? tr('updaterBlockedSyncing', { ver: job.targetVersion || latestVer, registry: job.registry || 'registry' })
              : tr('updaterBlockedUnreachable', { registry: job.registry || 'source' }),
          )}</span></div>`;
        } else if (job.state === 'failed') {
          const errText =
            job.code === 'local_checkout'
              ? tr('updaterLocalCheckoutHint')
              : job.code === 'sha_mismatch'
                ? tr('updaterErrShaMismatch')
                : tr('updaterErrInstallFailed');
          jobNoticeHtml = `<div class="notice warn notice-err mt-2" role="alert"><span>${esc(errText)}</span></div>`;
        }

        const localCheckoutHint =
          install.kind === 'link'
            ? `<div class="muted mt-2">${esc(tr('updaterLocalCheckoutHint'))}</div>`
            : '';

        return `
          <section class="card">
            <details data-details-id="updater-panel" data-default-open="${defaultOpen ? '1' : '0'}" ${defaultOpen ? 'open' : ''}>
              <summary>${esc(tr('updaterSummary'))} ${statusBadge} ${profileBadge}</summary>
              <div class="inline-form mt-3">
                <div class="field field-grow-2">
                  <label>${esc(tr('updaterRepoLabel'))}</label>
                  <input type="text" ${idAttrs("updater-repo")} value="${esc(uCfg.repo || '')}" placeholder="${esc(uCfg.defaultRepo || 'EncoTime/Model_Scheduler_DSH')}" />
                </div>
                <button type="button" class="btn btn-sm" ${idAttrs("btn-save-updater")}>${esc(tr('save'))}</button>
                <button type="button" class="btn btn-sm" ${idAttrs("btn-check-update")} ${isUpdating || uiState.updateChecking ? 'disabled' : ''}>${esc(tr('topCheckUpdate'))}</button>
                ${canAutoUpdate && (!isInstalledDone || hasNewerBeyondInstalled) ? `<button type="button" class="btn btn-sm btn-primary" ${idAttrs("btn-apply-update")} ${isUpdating || !hasUpdate || isConfigLockedByActiveRun() ? 'disabled' : ''}>${esc(isUpdating ? tr('topUpdating') : tr('updaterApply'))}</button>` : ''}
                ${releaseUrl ? `<button type="button" class="btn btn-sm" ${idAttrs("btn-open-release")} data-open-release="${esc(releaseUrl)}">GitHub Release</button>` : ''}
                <button type="button" class="btn btn-sm btn-ghost" ${idAttrs("btn-reload-ui")}>${esc(tr('updaterReloadUi'))}</button>
              </div>
              ${jobNoticeHtml}
              ${localCheckoutHint}
              ${job.log ? `<pre class="log-pre mt-2" data-log-pre-id="updater-log">${esc(translateUpdaterLog(job.log))}</pre>` : ''}
              ${npmCmd && !canAutoUpdate ? `<div class="notice notice-stack mt-2">
                <span>${esc(tr('updaterManualFallbackHint'))}</span>
                <div class="cmd-row">
                  <code class="mono cmd-code">${esc(npmCmd)}</code>
                  <button type="button" class="btn btn-sm" data-copy-cli-cmd="${esc(npmCmd)}">${esc(tr('copyCommand'))}</button>
                </div>
              </div>` : ''}
              ${statusMsg ? `<div class="muted mt-2">${esc(translateServerMessage(uiState.lang, statusMsg))}</div>` : ''}
            </details>
          </section>`;
      })()}

      <footer class="tab-footer">
        <span>${esc(tr('contactDev'))}</span>
        <button type="button" class="tab-footer-link" ${idAttrs("btn-open-github")} title="${esc(tr('openGithubTitle'))}">CoffeeOwl@encotime.com</button>
      </footer>`;
  }


  function bindRunsTabEvents() {
  // ---- TAB 6 EVENTS ----
  panelRoot.querySelectorAll('[data-cancel-run]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled || uiState.cancellingRun) return;
      const runId = btn.dataset.cancelRun || '';
      const startTab = uiState.tab;
      uiState.cancellingRun = true;
      if (uiState.activeRunTimer) {
        clearInterval(uiState.activeRunTimer);
        uiState.activeRunTimer = null;
      }
      try {
        await runMutation(btn, async (epoch) => {
          const res = await callTool('app_cancel_run', runId ? { runId } : {});
          if (epoch !== uiState.stateEpoch) return;
          uiState.data.activeRun = res.activeRun ?? null;
          uiState.data.activeRuns = Array.isArray(res.activeRuns)
            ? res.activeRuns.filter(Boolean)
            : res.activeRun
              ? [res.activeRun]
              : [];
          if (res.cancelled === true) {
            showToast(tr('toastRunAborted'));
          } else {
            showToast(res.message || tr('actionFailed'));
          }
          renderAfterMutation(startTab, { preserveView: false });
        });
      } finally {
        uiState.cancellingRun = false;
        if (uiState.data) {
          const epoch = uiState.stateEpoch;
          const reqSeq = ++uiState.runsReqSeq;
          const startCooldownCompletionSeq = uiState.cooldownClearCompletionSeq;
          try {
            const fresh = await callTool('app_get_runs', {});
            if (uiState.data && epoch === uiState.stateEpoch && reqSeq === uiState.runsReqSeq) {
              const prevActiveLen = getActiveRunsList(uiState.data).length;
              uiState.data.activeRun = fresh.activeRun ?? null;
              uiState.data.activeRuns = Array.isArray(fresh.activeRuns)
                ? fresh.activeRuns.filter(Boolean)
                : fresh.activeRun
                  ? [fresh.activeRun]
                  : [];
              const nextActiveLen = uiState.data.activeRuns.length;
              if (fresh.runs) uiState.data.runs = fresh.runs;
              if (fresh.cooldowns) {
                uiState.data.cooldowns = filterStaleIncomingCooldowns(fresh.cooldowns, epoch, startCooldownCompletionSeq);
              }
              if (
                uiState.tab === 'runs' &&
                !uiState.dragging &&
                uiState.inFlightMutations === 0 &&
                !isEditingFormInput()
              ) {
                render({ preserveView: true });
              } else if (LOCKED_CONFIG_TABS.has(uiState.tab) && prevActiveLen !== nextActiveLen) {
                if (nextActiveLen > 0) uiState.editingSlot = null;
                if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
                else if (uiState.inFlightMutations > 0 || isEditingFormInput()) uiState.pendingRenderAfterEdit = true;
                else render({ preserveView: true });
                ensureActiveRunPolling();
              } else {
                if (uiState.tab === 'runs') {
                  if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
                  else uiState.pendingRenderAfterEdit = true;
                }
                syncHeaderHealth();
              }
            }
          } catch {
            // ignore transient refresh failure; polling resumes in finally
          } finally {
            ensureActiveRunPolling();
          }
        }
      }
    });
  });

  byId('btn-clear-runs')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    await runMutation(ev.currentTarget, async (epoch) => {
      const res = await callTool('app_clear_runs', {});
      if (epoch !== uiState.stateEpoch) return;
      uiState.data.runs = res.runs || [];
      uiState.selectedRunTaskKey = null;
      showToast(tr('toastRunsCleared'));
      renderAfterMutation(startTab, { preserveView: false });
    });
  });

  const runsTaskTabs = [...panelRoot.querySelectorAll('.runs-task-tab')];
  if (runsTaskTabs.length > 0) {
    const activateRunTask = (nextKey, { focus = true } = {}) => {
      if (!nextKey) return;
      const prevKey = uiState.selectedRunTaskKey;
      if (nextKey === prevKey) {
        if (focus) {
          const sameTab = [...panelRoot.querySelectorAll('.runs-task-tab')].find(
            (el) => el.dataset.taskKey === nextKey,
          );
          if (sameTab) {
            sameTab.focus();
            sameTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
        }
        return;
      }
      uiState.selectedRunTaskKey = nextKey;
      render({ preserveView: true });
      const detail = panelRoot.querySelector('[data-scroll-${idAttrs("runs-task-detail")}]');
      if (detail) {
        detail.scrollTop = 0;
        detail.dispatchEvent(new Event('scroll'));
      }
      if (focus) {
        const nextTab = [...panelRoot.querySelectorAll('.runs-task-tab')].find(
          (el) => el.dataset.taskKey === nextKey,
        );
        if (nextTab) {
          nextTab.focus();
          nextTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }
    };

    for (const tab of runsTaskTabs) {
      tab.addEventListener('click', () => {
        const taskKey = tab.dataset.taskKey || '';
        const convId = tab.dataset.convId || '';
        activateRunTask(taskKey, { focus: true });
        if (convId) void copyConversationId(convId);
      });
      tab.addEventListener('keydown', (ev) => {
        if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
        ev.preventDefault();
        const tabs = [...panelRoot.querySelectorAll('.runs-task-tab')];
        if (tabs.length === 0) return;
        const currentIndex = Math.max(
          0,
          tabs.findIndex((el) => el.dataset.taskKey === (uiState.selectedRunTaskKey || tab.dataset.taskKey)),
        );
        let nextIndex = currentIndex;
        if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') {
          nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
        } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') {
          nextIndex = (currentIndex + 1) % tabs.length;
        } else if (ev.key === 'Home') {
          nextIndex = 0;
        } else if (ev.key === 'End') {
          nextIndex = tabs.length - 1;
        }
        activateRunTask(tabs[nextIndex]?.dataset.taskKey || '', { focus: true });
      });
    }
  }

  panelRoot.querySelectorAll('[data-copy-conv-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void copyConversationId(btn.dataset.copyConvId || '');
    });
  });

  byId('btn-gen-diag')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    const epoch = uiState.stateEpoch;
    try {
      const res = await callTool('app_get_diagnostics', {});
      if (epoch !== uiState.stateEpoch) return;
      uiState.diagnosticsText = JSON.stringify(res.report || res.diagnostics, null, 2);
      deferOrRenderForTabs(['runs']);
    } catch (e) {
      if (epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  });

  byId('btn-copy-diag')?.addEventListener('click', async () => {
    const box = byId('diag-box');
    const copied = await copyTextToClipboard(uiState.diagnosticsText);
    if (copied) {
      showToast(tr('toastDiagCopied'));
      return;
    }
    if (box) {
      box.focus();
      box.select();
    }
    showToast(selectCopyShortcutToast());
  });

  const loadRecentLogs = async ({ manual = false } = {}) => {
    const seq = ++uiState.logsReqSeq;
    const epoch = uiState.stateEpoch;
    uiState.logsLoading = true;
    let ok = false;
    if (
      uiState.tab === 'runs' &&
      !uiState.dragging &&
      uiState.inFlightMutations === 0 &&
      !isEditingFormInput()
    ) {
      render({ preserveView: true });
    } else {
      const logRefreshBtn = byId('btn-refresh-logs');
      if (logRefreshBtn) logRefreshBtn.disabled = true;
      if (uiState.tab === 'runs') {
        if (uiState.dragging) uiState.pendingRenderAfterDrag = true;
        else uiState.pendingRenderAfterEdit = true;
      }
      patchRefreshButtons();
    }
    try {
      const res = await callTool('app_get_logs', {
        level: uiState.logFilterLevel,
        category: uiState.logFilterCategory,
        limit: 120,
      });
      if (epoch !== uiState.stateEpoch || seq !== uiState.logsReqSeq) return;
      uiState.logEntries = Array.isArray(res?.entries)
        ? res.entries.filter((e) => e && typeof e === 'object')
        : [];
      uiState.data.loggingMeta = res.loggingMeta || {
        defaultDir: res.defaultDir,
        effectiveDir: res.effectiveDir,
        enabled: res.enabled,
        level: res.level,
        retentionHours: res.retentionHours,
        fileCount: res.fileCount,
        totalBytes: res.totalBytes,
      };
      ok = true;
    } catch (e) {
      if (epoch === uiState.stateEpoch && seq === uiState.logsReqSeq) {
        showToast(e?.message || tr('actionFailed'));
      }
    } finally {
      if (seq === uiState.logsReqSeq) {
        uiState.logsLoading = false;
        if (ok) {
          if (manual) startRefreshCooldown('logs');
        }
        if (uiState.tab === 'runs') {
          if (uiState.dragging) {
            uiState.pendingRenderAfterDrag = true;
            patchRefreshButtons();
          } else if (uiState.inFlightMutations > 0 || isEditingFormInput()) {
            uiState.pendingRenderAfterEdit = true;
            patchRefreshButtons();
          } else {
            render({ preserveView: true });
          }
        } else {
          patchRefreshButtons();
        }
      }
    }
  };

  byId('btn-save-logging')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const enabled = byId('log-enabled')?.value === 'true';
    const level = byId('log-level')?.value || 'info';
    const rawRetStr = byId('log-retention')?.value;
    const rawHours = rawRetStr === null || rawRetStr === undefined || String(rawRetStr).trim() === '' ? 72 : Number(rawRetStr);
    const retentionHours = Number.isFinite(rawHours) ? Math.max(1, Math.min(720, Math.round(rawHours))) : 72;
    const dir = byId('log-dir')?.value.trim() || '';
    await runMutation(ev.currentTarget, async (epoch) => {
      const res = await callTool('app_save_logging', { enabled, level, retentionHours, dir });
      if (epoch !== uiState.stateEpoch) return;
      uiState.data.config = res.config;
      if (res.loggingMeta) uiState.data.loggingMeta = res.loggingMeta;
      showToast(tr('toastLoggingSaved'));
      if (uiState.logsOpen) {
        await loadRecentLogs();
      } else {
        renderAfterMutation(startTab, { preserveView: false });
      }
    });
  });

  byId('btn-toggle-logs')?.addEventListener('click', () => {
    uiState.logsOpen = !uiState.logsOpen;
    if (uiState.logsOpen) {
      loadRecentLogs();
    } else {
      render();
    }
  });

  byId('btn-refresh-logs')?.addEventListener('click', () => {
    if (uiState.logsLoading) return;
    if (getRefreshCooldownMs('logs') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    loadRecentLogs({ manual: true });
  });

  byId('log-filter-cat')?.addEventListener('change', (ev) => {
    uiState.logFilterCategory = ev.target.value;
    loadRecentLogs();
  });

  byId('log-filter-level')?.addEventListener('change', (ev) => {
    uiState.logFilterLevel = ev.target.value;
    loadRecentLogs();
  });

  byId('btn-clear-logs')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    await runMutation(ev.currentTarget, async (epoch) => {
      const res = await callTool('app_clear_logs', {});
      if (epoch !== uiState.stateEpoch) return;
      if (res.loggingMeta) uiState.data.loggingMeta = res.loggingMeta;
      uiState.logEntries = [];
      showToast(tr('toastLogsCleared'));
      if (uiState.logsOpen) {
        await loadRecentLogs();
      } else {
        renderAfterMutation(startTab, { preserveView: false });
      }
    });
  });

  byId('btn-save-updater')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    const repo = byId('updater-repo')?.value.trim() || '';
    await runMutation(ev.currentTarget, async (epoch) => {
      const res = await callTool('app_save_updater', { repo });
      if (epoch !== uiState.stateEpoch) return;
      uiState.data.config = res.config;
      uiState.data.updaterStatus = res.updaterStatus;
      showToast(tr('toastUpdaterSaved'));
      renderAfterMutation(startTab);
    });
  });

  byId('btn-check-update')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (btn.disabled || uiState.updateChecking) return;
    uiState.updateChecking = true;
    btn.disabled = true;
    if (topUpdateBtn) topUpdateBtn.disabled = true;
    const epoch = uiState.stateEpoch;
    try {
      const res = await callTool('app_check_update', {});
      if (epoch === uiState.stateEpoch) {
        uiState.data.updaterStatus = res.updaterStatus;
        const hasUpd = Boolean(res.updaterStatus?.hasUpdate || res.updaterStatus?.state === 'update_available');
        showToast(hasUpd ? tr('updaterAvailable', { ver: res.updaterStatus.latestVersion }) : (res.updaterStatus?.error || tr('updaterUpToDate')));
        if (uiState.dragging) {
          uiState.pendingRenderAfterDrag = true;
          syncHeaderHealth();
        } else if (uiState.inFlightMutations > 0 || uiState.editingSlot || isEditingFormInput()) {
          uiState.pendingRenderAfterEdit = true;
          syncHeaderHealth();
        } else {
          render({ preserveView: true });
        }
      }
    } catch (e) {
      if (epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
    } finally {
      uiState.updateChecking = false;
      const isRunning = false;
      if (btn.isConnected) btn.disabled = isRunning;
      const liveCheckBtn = byId('btn-check-update');
      if (liveCheckBtn && liveCheckBtn !== btn) liveCheckBtn.disabled = isRunning;
      if (topUpdateBtn) topUpdateBtn.disabled = false;
    }
  });

  const showApplyUpdateToast = (job) => {
    const last = job?.state === 'failed' ? String(job.log || '').trim().split(/\r?\n/u).pop() : '';
    showToast(job?.state === 'failed' ? translateUpdaterLog(last) || tr('actionFailed') : tr('toastUpdateStarted'));
  };

  byId('btn-apply-update')?.addEventListener('click', async (ev) => {
    const startTab = uiState.tab;
    uiState.dismissedUpdateCallout = false;
    uiState.dismissedUpdateVersion = '';
    writeDismissedUpdateVersion('');
    await runMutation(
      ev.currentTarget,
      async (epoch) => {
        const res = await callTool('app_apply_update', {});
        if (epoch !== uiState.stateEpoch) return;
        uiState.data.updaterStatus = res.updaterStatus;
        showApplyUpdateToast(res.updaterStatus?.job);
        ensureUpdatePolling();
        syncHeaderHealth();
        renderAfterMutation(startTab);
      },
      { configLockedAction: true },
    );
  });

  byId('btn-hard-reload-ui')?.addEventListener('click', () => {
    const ver = String(uiState.data?.updaterStatus?.job?.targetVersion || '').trim();
    uiState.dismissedUpdateCallout = true;
    if (ver) {
      uiState.dismissedUpdateVersion = ver;
      writeDismissedUpdateVersion(ver);
    }
    window.location.reload();
  });

  byId('btn-dismiss-update-callout')?.addEventListener('click', () => {
    const ver = String(uiState.data?.updaterStatus?.job?.targetVersion || '').trim();
    uiState.dismissedUpdateCallout = true;
    if (ver) {
      uiState.dismissedUpdateVersion = ver;
      writeDismissedUpdateVersion(ver);
    }
    render({ preserveView: true });
  });

  byId('btn-reload-ui')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const needsReopen = Boolean(uiState.data?.updaterStatus?.job?.restartRequired);
      const res = await refreshStateAfterUpdate();
      if (res?.stale) return;
      if (res && res.ok === false) {
        showToast(res.error || tr('actionFailed'));
      } else {
        showToast(needsReopen ? tr('toastUpdateReopenPanel') : tr('toastStateRefreshed'));
      }
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  });

  byId('btn-open-release')?.addEventListener('click', (ev) => {
    const url = ev.currentTarget.dataset.openRelease || '';
    if (url) return openExternalUrl(url);
  });
  panelRoot.querySelectorAll('[data-copy-cli-cmd]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cmd = btn.dataset.copyCliCmd || '';
      if (!cmd) return;
      const ok = await copyTextToClipboard(cmd);
      showToast(ok ? tr('toastCommandCopied') : selectCopyShortcutToast());
    });
  });
  byId('btn-open-github')?.addEventListener('click', () => {
    const repo = uiState.data?.updaterStatus?.repo || uiState.data?.config?.updater?.defaultRepo || 'EncoTime/Model_Scheduler_DSH';
    return openExternalUrl(`https://github.com/${repo}`);
  });
  }

  return { renderRunsTab, bindRunsTabEvents };
}
