export function createColabTab(ctx) {
  const {
    byId,
    domId,
    idAttrs,
    qs,
    qsa,
    COLAB_AUTH_WAIT_ERROR_CODES,
    armColabAuthWatch,
    armColabDriveAuthWatch,
    ensureColabDriveAuthPolling,
    ensureColabTelemetryTick,
    computeLiveColabSessionTelemetry,
    callTool,
    clearColabSignedInState,
    copyTextToClipboard,
    deferOrRenderForTabs,
    esc,
    fetchColabDriveStatus,
    fetchColabFiles,
    fetchColabOverview,
    fetchColabQuota,
    formatQueryTime,
    getRefreshCooldownMs,
    hostBridge,
    isColabAwaitingAuth,
    isConfigLockedByActiveRun,
    openExternalUrl,
    panelRoot,
    render,
    renderInfoTip,
    renderRefreshButtonMarkup,
    renderRunningLockBanner,
    runMutation,
    selectCopyShortcutToast,
    showToast,
    tr,
    translateServerMessage,
    uiState,
  } = ctx;

  // ================= TAB 4.5 (CONDITIONAL): GOOGLE COLAB =================

  const COLAB_HIGH_MEM_SET = new Set(['CPU', 'T4', 'A100']);
  const COLAB_HIGH_TIER_ACC_SET = new Set(['A100', 'H100', 'V5E1', 'V6E1']);
  const COLAB_LARGE_MODEL_HINT_RE = /\b(h3|minimax|comfyui|safetensors|gguf|ckpt|huggingface|diffusers|video)\b|视频生成|大模型/iu;
  const COLAB_DRIVE_LOGIN_CMD_UI =
    'gcloud auth application-default login --scopes="openid,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/drive.file"';

  function formatRunnableColabCmd(subCmd, colabCli) {
    const cleanSub = String(subCmd || '').trim();
    const rawPath = String(colabCli?.displayPath || colabCli?.executable || '').trim();
    const inPath = colabCli?.inPath !== false;
    if (!rawPath || inPath) return `colab ${cleanSub}`;
    const isWin = /^(?:[a-zA-Z]:[\\/]|\\\\)/u.test(rawPath);
    if (isWin) {
      return `& '${rawPath.replace(/'/gu, "''")}' ${cleanSub}`;
    }
    if (/^[A-Za-z0-9_./-]+$/u.test(rawPath)) {
      return `${rawPath} ${cleanSub}`;
    }
    const escapedPosix = rawPath.replace(/'/gu, "'\\''");
    return `'${escapedPosix}' ${cleanSub}`;
  }
  const COLAB_ACC_OPTIONS = [
    { value: 'CPU', label: 'CPU' },
    { value: 'T4', label: 'T4 GPU' },
    { value: 'L4', label: 'L4 GPU' },
    { value: 'G4', label: 'G4 GPU' },
    { value: 'A100', label: 'A100 GPU' },
    { value: 'H100', label: 'H100 GPU' },
    { value: 'V5E1', label: 'TPU v5e-1' },
    { value: 'V6E1', label: 'TPU v6e-1' },
  ];

  const DEFAULT_COLAB_FALLBACK_POLICY = Object.freeze({
    mode: 'attempts',
    maxAttempts: 1,
    maxDurationSec: 60,
    retryIntervalSec: 15,
  });

  function normalizeUiFallbackPolicy(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const mode = ['attempts', 'duration', 'any', 'all'].includes(src.mode) ? src.mode : 'attempts';
    const clamp = (v, min, max, fb) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fb;
    };
    return {
      mode,
      maxAttempts: clamp(src.maxAttempts, 1, 5, 1),
      maxDurationSec: clamp(src.maxDurationSec, 15, 300, 60),
      retryIntervalSec: clamp(src.retryIntervalSec, 15, 60, 15),
    };
  }

  function formatFallbackBadgeLabel(preset) {
    const p = normalizeUiFallbackPolicy(preset?.fallbackPolicy);
    if (p.mode === 'attempts' && p.maxAttempts === 1) return tr('colabAutoFallbackLabel');
    if (p.mode === 'attempts') return tr('colabFallbackBadgeSummaryAttempts', { n: p.maxAttempts });
    if (p.mode === 'duration') return tr('colabFallbackBadgeSummaryDuration', { s: p.maxDurationSec });
    if (p.mode === 'any') return tr('colabFallbackBadgeSummaryAny', { n: p.maxAttempts, s: p.maxDurationSec });
    return tr('colabFallbackBadgeSummaryAll', { n: p.maxAttempts, s: p.maxDurationSec });
  }

  function formatColabCreateProgress(evt) {
    if (!evt || typeof evt !== 'object') return tr('colabCreatingBtn');
    const label = `${evt.accelerator || ''}${evt.highMem ? ' High-RAM' : ''}`.trim() || 'CPU';
    if (evt.phase === 'waiting_retry') {
      return tr('colabCreateProgressWaiting', {
        hw: label,
        attempt: evt.attempt || 1,
        max: evt.maxAttempts || 1,
        sec: evt.nextDelaySec || 15,
      });
    }
    if (evt.phase === 'stepping_down') {
      const nextLabel = `${evt.nextAccelerator || ''}${evt.nextHighMem ? ' High-RAM' : ''}`.trim();
      return tr('colabCreateProgressStepping', { from: label, to: nextLabel || label, sec: evt.nextDelaySec || 3 });
    }
    return tr('colabCreateProgressTrying', {
      hw: label,
      attempt: evt.attempt || 1,
      max: evt.maxAttempts || 1,
    });
  }

  function createBlankColabPresetDraft() {
    return {
      id: '',
      name: '',
      enabled: true,
      keywordsText: '',
      accelerator: 'T4',
      highMem: false,
      autoFallback: false,
      fallbackChain: [],
      fallbackPolicy: { ...DEFAULT_COLAB_FALLBACK_POLICY },
      lifecycle: 'persistent',
      sessionName: '',
      confirmBeforeStart: true,
      confirmSavePathBeforeRun: true,
      autoSaveEveryRound: true,
      outputMode: 'drive_resumable',
      driveFolderId: '',
      localOutputDir: '',
      taskPrompt: '',
    };
  }

  function buildColabPresetAiTemplate(lang, existingPresets = []) {
    const list = Array.isArray(existingPresets) ? existingPresets : [];
    const existingLines = list.map((p) => {
      const id = String(p?.id || '').trim() || '(auto)';
      const name = String(p?.name || '').trim() || id;
      const kws = Array.isArray(p?.keywords) ? p.keywords.filter(Boolean) : [];
      return `- id="${id}" | name="${name}" | keywords=${JSON.stringify(kws)}`;
    });
    const exampleJson = JSON.stringify(
      {
        format: 'model-scheduler-colab-presets-v1',
        presets: [
          {
            id: 'my-task-preset',
            name: 'Example GPU Task',
            enabled: true,
            keywords: ['use my-task', 'run my-task'],
            accelerator: 'A100',
            highMem: false,
            autoFallback: false,
            fallbackChain: [
              { accelerator: 'L4', highMem: false },
              { accelerator: 'T4', highMem: false },
            ],
            fallbackPolicy: { mode: 'any', maxAttempts: 3, maxDurationSec: 90, retryIntervalSec: 15 },
            lifecycle: 'persistent',
            sessionName: 'my-task-session',
            confirmBeforeStart: true,
            confirmSavePathBeforeRun: true,
            autoSaveEveryRound: true,
            outputMode: 'drive_resumable',
            driveFolderId: '',
            localOutputDir: 'outputs/my-task',
            taskPrompt: 'Describe the model, runtime steps, and output directory inside /content/outputs/.',
          },
        ],
      },
      null,
      2,
    );
    if (lang === 'zh') {
      return [
        '请根据我的需求，生成可直接导入 Model Scheduler「Colab → 快捷配置组 → 导入 JSON」的配置 JSON。',
        '',
        '【我的需求】',
        '（在这里填写你要跑的模型/任务、偏好显卡、触发词、输出目录等）',
        '',
        '【当前已有配置组（新增时请避开以下 id 与关键词，除非明确要求更新同一 id）】',
        ...(existingLines.length > 0 ? existingLines : ['（暂无）']),
        '',
        '【严格约束（导入时会自动校验）】',
        '1. 只输出一个合法的 ```json 代码块，顶层固定为 {"format": "model-scheduler-colab-presets-v1", "presets": [...]}，最多 20 组。',
        '2. ID 唯一：每组 id 仅允许字母/数字/_/-，最长 64 字符（^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$），不得在 JSON 内重复，也不得与已有配置组冲突（仅更新已有配置组时才复用其 id）。name <= 80 字符。',
        '3. 触发关键词严禁跨组重复或相互包含（最多 12 个，每个 <= 60 字符；导入校验不区分大小写）：',
        '   - 同一关键词不能出现在两个不同配置组；',
        '   - 不同配置组的关键词也不能互为子串（例如 A 组有 "minimax h3"，B 组就不能有 "h3" 或 "minimax"）；',
        '   - 避免过短的裸关键词，优先使用有动作前缀的短语（如 "用xxx"、"跑xxx"、"use xxx"）；',
        '   - 同一配置组内部的关键词允许相互包含。',
        '4. 硬件与字段合法值：',
        '   - accelerator：CPU | T4 | L4 | G4 | A100 | H100 | V5E1 | V6E1',
        '   - highMem：布尔值，仅 CPU / T4 / A100 支持 true，其余显卡必须为 false',
        '   - autoFallback：布尔值，默认建议 false（仅在用户明确要求“抢不到自动退级”时设为 true）',
        '   - fallbackChain：可选数组（最多 6 项），每项为 {"accelerator": "...", "highMem": false}',
        '   - fallbackPolicy：可选对象，控制同档算力不足重试与退级策略（均为整数，合规硬锁：基础间隔 ≥15s，单档最多 5 次/300s，全链最多 12 次/600s）：{"mode": "attempts|duration|any|all", "maxAttempts": 1..5, "maxDurationSec": 15..300, "retryIntervalSec": 15..60}',
        '   - lifecycle：persistent（复用持久会话，适合大模型）| ephemeral（跑完自动销毁）',
        '   - sessionName：可选，^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$',
        '   - outputMode：drive_resumable（云端直传 Drive，0 本地流量）| local_download | keep_remote',
        '   - localOutputDir：可选，仅允许安全相对路径（如 outputs/demo，<= 240 字符），禁止绝对路径或 ..',
        '   - driveFolderId：可选，^[A-Za-z0-9_-]{8,128}$（留空则自动使用默认输出文件夹）',
        '   - confirmBeforeStart / confirmSavePathBeforeRun / autoSaveEveryRound：布尔值',
        '   - taskPrompt：可选，最多 1200 字符',
        '5. 安全红线：严禁包含任何 API Key、Token、密码或本机绝对路径/用户名。',
        '',
        '【通用示例 JSON】',
        '```json',
        exampleJson,
        '```',
      ].join('\n');
    }
    const existingBlockEn =
      existingLines.length > 0 ? existingLines.join('\n') : '(none yet)';
    return [
      'Generate a JSON config that I can paste into Model Scheduler -> Colab -> Quick Presets -> Import JSON.',
      '',
      '[My Request]',
      '(Describe your model/task, preferred GPU, trigger keywords, and output folder here.)',
      '',
      '[Existing Presets (avoid colliding with these IDs and keywords unless updating the exact same ID)]',
      existingBlockEn,
      '',
      '[Strict Validation Rules]',
      '1. Output ONLY a single valid ```json code block with {"format": "model-scheduler-colab-presets-v1", "presets": [...]} (max 20 presets).',
      '2. Unique IDs: each id must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ and must not repeat inside the JSON. name <= 80 chars.',
      '3. Non-overlapping keywords across different presets (max 12 per preset, <= 60 chars each; case-insensitive):',
      '   - No exact duplicate keyword across two different presets;',
      '   - No substring overlap across two different presets (e.g., if Preset A has "video gen", Preset B must NOT have "video");',
      '   - Avoid very short bare keywords; prefer action phrases (e.g., "use task-a", "run task-b");',
      '   - Overlap inside the SAME preset is allowed.',
      '4. Valid field values:',
      '   - accelerator: CPU | T4 | L4 | G4 | A100 | H100 | V5E1 | V6E1',
      '   - highMem: boolean (true only allowed for CPU, T4, A100; false otherwise)',
      '   - autoFallback: boolean (default false unless auto-fallback on capacity exhaustion is requested)',
      '   - fallbackChain: optional array (max 6) of {"accelerator": "...", "highMem": false}',
      '   - fallbackPolicy: optional retry policy (integer fields; compliance bounds: base interval >=15s, max 5/tier & 300s/tier, max 12/600s total across chain): {"mode": "attempts|duration|any|all", "maxAttempts": 1..5, "maxDurationSec": 15..300, "retryIntervalSec": 15..60}',
      '   - lifecycle: persistent | ephemeral',
      '   - sessionName: optional, ^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$',
      '   - outputMode: drive_resumable | local_download | keep_remote',
      '   - localOutputDir: optional safe relative path (e.g. outputs/demo, <= 240 chars); no absolute paths or ".."',
      '   - driveFolderId: optional, ^[A-Za-z0-9_-]{8,128}$ (leave empty to auto-create default folder)',
      '   - confirmBeforeStart / confirmSavePathBeforeRun / autoSaveEveryRound: boolean',
      '   - taskPrompt: optional, max 1200 chars',
      '5. Security: do NOT include any API keys, tokens, credentials, or local absolute paths.',
      '',
      '[Generic Example JSON]',
      '```json',
      exampleJson,
      '```',
    ].join('\n');
  }

  function renderColabFallbackChainEditor({ prefix, chain, policy, disabled }) {
    const list = Array.isArray(chain) ? chain : [];
    const pol = normalizeUiFallbackPolicy(policy);
    const showAttempts = pol.mode === 'attempts' || pol.mode === 'any' || pol.mode === 'all';
    const showDuration = pol.mode === 'duration' || pol.mode === 'any' || pol.mode === 'all';
    const showInterval = pol.mode !== 'attempts' || pol.maxAttempts > 1;
    const rowsHtml =
      list.length === 0
        ? `<div class="muted">${esc(tr('colabFallbackEmpty'))}</div>`
        : list
            .map((tier, idx) => {
              const acc = String(tier?.accelerator || 'A100').toUpperCase();
              const canHigh = COLAB_HIGH_MEM_SET.has(acc);
              return `
                <div class="row-inline-tight">
                  <span class="badge badge-muted">#${idx + 1}</span>
                  <select class="select-auto" data-colab-fb-acc="${esc(prefix)}" data-colab-fb-idx="${idx}"${disabled ? ' disabled' : ''}>
                    ${COLAB_ACC_OPTIONS.map((opt) => `<option value="${opt.value}" ${acc === opt.value ? 'selected' : ''}>${esc(opt.label)}</option>`).join('')}
                  </select>
                  <label class="brew-switch-wrap">
                    <span>High-RAM</span>
                    <input type="checkbox" data-colab-fb-hm="${esc(prefix)}" data-colab-fb-idx="${idx}" ${tier?.highMem && canHigh ? 'checked' : ''}${disabled || !canHigh ? ' disabled' : ''} />
                  </label>
                  <button type="button" class="btn btn-sm" data-colab-fb-up="${esc(prefix)}" data-colab-fb-idx="${idx}"${disabled || idx === 0 ? ' disabled' : ''}>↑</button>
                  <button type="button" class="btn btn-sm" data-colab-fb-down="${esc(prefix)}" data-colab-fb-idx="${idx}"${disabled || idx === list.length - 1 ? ' disabled' : ''}>↓</button>
                  <button type="button" class="btn btn-danger btn-sm" data-colab-fb-rm="${esc(prefix)}" data-colab-fb-idx="${idx}"${disabled ? ' disabled' : ''}>${esc(tr('remove'))}</button>
                </div>`;
            })
            .join('');
    return `
      <div class="quota-box mt-2 stack-sm">
        <div class="form-grid-4">
          <div class="field">
            <label>${esc(tr('colabFallbackPolicyModeLabel'))}</label>
            <select data-colab-fp-mode="${esc(prefix)}"${disabled ? ' disabled' : ''}>
              <option value="attempts" ${pol.mode === 'attempts' ? 'selected' : ''}>${esc(tr('colabFallbackModeAttempts'))}</option>
              <option value="duration" ${pol.mode === 'duration' ? 'selected' : ''}>${esc(tr('colabFallbackModeDuration'))}</option>
              <option value="any" ${pol.mode === 'any' ? 'selected' : ''}>${esc(tr('colabFallbackModeAny'))}</option>
              <option value="all" ${pol.mode === 'all' ? 'selected' : ''}>${esc(tr('colabFallbackModeAll'))}</option>
            </select>
          </div>
          ${
            showAttempts
              ? `<div class="field">
                  <label>${esc(tr('colabFallbackMaxAttemptsLabel'))}</label>
                  <input type="number" min="1" max="5" step="1" data-colab-fp-attempts="${esc(prefix)}" value="${esc(pol.maxAttempts)}"${disabled ? ' disabled' : ''} />
                </div>`
              : ''
          }
          ${
            showDuration
              ? `<div class="field">
                  <label>${esc(tr('colabFallbackMaxDurationLabel'))}</label>
                  <input type="number" min="15" max="300" step="5" data-colab-fp-duration="${esc(prefix)}" value="${esc(pol.maxDurationSec)}"${disabled ? ' disabled' : ''} />
                </div>`
              : ''
          }
          ${
            showInterval
              ? `<div class="field">
                  <label>${esc(tr('colabFallbackRetryIntervalLabel'))}</label>
                  <input type="number" min="15" max="60" step="5" data-colab-fp-interval="${esc(prefix)}" value="${esc(pol.retryIntervalSec)}"${disabled ? ' disabled' : ''} />
                </div>`
              : ''
          }
        </div>
        <div class="card-header">
          <div class="label-with-tip">
            <span class="muted">${esc(tr('colabFallbackChainLabel'))}</span>
            ${renderInfoTip({ id: `colab-fb-compliance-${prefix}`, title: tr('colabAutoFallbackLabel'), text: tr('colabFallbackComplianceNotice') })}
          </div>
          <button type="button" class="btn btn-sm" data-colab-fb-add="${esc(prefix)}"${disabled || list.length >= 6 ? ' disabled' : ''}>+ ${esc(tr('colabFallbackAddTierBtn'))}</button>
        </div>
        ${rowsHtml}
      </div>`;
  }

  function parsePresetKeywordsInput(raw) {
    return String(raw || '')
      .split(/[,，\n]/u)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);
  }

  function hasShortColabKeyword(raw) {
    return parsePresetKeywordsInput(raw).some((kw) => kw.length <= 2);
  }

  function isColabLargeWeightRiskyDraft(draft) {
    if (!draft || draft.lifecycle !== 'ephemeral') return false;
    const acc = String(draft.accelerator || 'CPU').toUpperCase();
    if (COLAB_HIGH_TIER_ACC_SET.has(acc)) return true;
    const text = `${draft.name || ''} ${draft.keywordsText || ''} ${draft.taskPrompt || ''}`;
    return COLAB_LARGE_MODEL_HINT_RE.test(text);
  }

  function renderColabTab() {
    const { config, clis } = uiState.data;
    const configLocked = isConfigLockedByActiveRun();
    const colabInstalled = Boolean(clis?.colab?.installed);
    const colabMonitorCfg = config.colabMonitor || { enabled: false, authMode: 'oauth2', lowBalanceThreshold: 0 };
    const authMode = colabMonitorCfg.authMode === 'adc' ? 'adc' : 'oauth2';
    const lowBalThreshold = Number(colabMonitorCfg.lowBalanceThreshold) || 0;
    const colabQuota = uiState.data.colabQuota || null;
    const colabSignedIn = Boolean(colabInstalled && colabQuota?.ok);
    const colabTime = formatQueryTime(colabQuota?.fetchedAt);
    const isLowBal = Boolean(
      colabQuota?.ok &&
        typeof colabQuota.balance === 'number' &&
        lowBalThreshold > 0 &&
        colabQuota.balance <= lowBalThreshold,
    );
    const loginCmd =
      authMode === 'adc'
        ? 'gcloud auth application-default login --scopes="openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory"'
        : formatRunnableColabCmd('usage', clis?.colab);

    // ---- Card 1: Overview & Account ----
    let overviewBody = '';
    if (!colabInstalled) {
      overviewBody = `
        <div class="notice">
          <span>${esc(tr('colabCliMissing'))}</span>
          <button type="button" class="btn btn-sm" data-goto-tab="clis">${esc(tr('gotoInstall'))}</button>
        </div>`;
    } else if (uiState.colabOverviewLoading && !colabQuota) {
      overviewBody = `<div class="muted">${esc(tr('loadingQuota'))}</div>`;
    } else if (!colabQuota) {
      overviewBody = `<div class="muted">${esc(tr('clickRefreshQuota'))}</div>`;
    } else if (!colabQuota.ok) {
      if (colabQuota.errorCode === 'not_logged_in') {
        overviewBody = `
          <div class="notice warn notice-stack">
            <span>${esc(tr('colabNotLoggedIn'))}</span>
            <div class="cmd-row">
              <code class="mono cmd-code" data-colab-login-cmd="1">${esc(loginCmd)}</code>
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
        overviewBody = `<div class="notice warn"><span>${esc(errMsg)}</span></div>`;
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
      overviewBody = `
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

    const whoami = uiState.colabWhoami;
    const accountStrip =
      colabInstalled && whoami?.ok && (whoami.email || whoami.provider)
        ? `<div class="account-bar">
             <div class="muted">${esc(tr('colabAccountLabel'))}: <strong class="mono">${esc(whoami.email || whoami.provider)}</strong></div>
             <div class="slot-actions">
               ${
                 uiState.confirmLogoutColab
                   ? `<button type="button" class="btn btn-danger btn-sm" ${idAttrs("btn-colab-logout-confirm")} ${uiState.colabActionBusy ? 'disabled' : ''}>${esc(tr('colabLogoutConfirm'))}</button>
                      <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-logout-cancel")}>${esc(tr('cancel'))}</button>`
                   : `<button type="button" class="btn btn-sm" ${idAttrs("btn-colab-logout")} ${uiState.colabActionBusy ? 'disabled' : ''}>${esc(tr('colabLogout'))}</button>`
               }
               <button type="button" class="tab-footer-link" ${idAttrs("btn-open-colab-billing")}>${esc(tr('colabOpenBilling'))}</button>
             </div>
           </div>`
        : `<div class="account-bar account-bar-end">
             <button type="button" class="tab-footer-link" ${idAttrs("btn-open-colab-billing")}>${esc(tr('colabOpenBilling'))}</button>
           </div>`;

    // ---- Card 2: Active Runtimes ----
    const sessions = Array.isArray(uiState.colabSessions) ? uiState.colabSessions : [];
    const namedSessions = sessions.filter((s) => s && !s.isOrphan && s.name);
    const busy = Boolean(uiState.colabActionBusy || uiState.colabCreating);

    const showingAuthNotice = Boolean(
      colabInstalled && colabQuota && !colabQuota.ok && COLAB_AUTH_WAIT_ERROR_CODES.has(colabQuota.errorCode),
    );
    const sessionErrMsg =
      uiState.colabSessionsErrorCode === 'not_logged_in'
        ? tr('colabNotLoggedIn')
        : uiState.colabSessionsErrorCode === 'auth_failed'
          ? tr('colabAuthFailed')
          : uiState.colabSessionsErrorCode === 'keyring_error'
            ? tr('colabKeyringError')
            : translateServerMessage(uiState.lang, uiState.colabSessionsError);
    const sessionRows =
      !colabInstalled
        ? `<div class="muted">${esc(tr('colabCliMissing'))}</div>`
        : showingAuthNotice
          ? `<div class="muted">${esc(tr('colabSessionsEmpty'))}</div>`
          : uiState.colabSessionsError && !uiState.colabSessionsOk
            ? `<div class="notice warn"><span>${esc(sessionErrMsg)}</span></div>`
            : sessions.length === 0
            ? `<div class="muted">${esc(tr('colabSessionsEmpty'))}</div>`
            : `<div class="slot-list">${sessions
                .map((s) => {
                  const stopTarget = s.isOrphan ? s.endpoint : s.name;
                  const isConfirmStop = uiState.confirmStopColabTarget === stopTarget;
                  const inspectInfo = uiState.colabStopInspectByTarget?.[stopTarget] || null;
                  const isInspecting = uiState.colabStopInspectingTarget === stopTarget;
                  const inspectWarnHtml =
                    isConfirmStop && !s.isOrphan
                      ? isInspecting
                        ? `<div class="muted mt-1">${esc(tr('colabStopInspecting'))}</div>`
                        : inspectInfo?.ok && (inspectInfo.hasLargeWeights || (inspectInfo.recentOutputs?.length || 0) > 0)
                          ? `<div class="notice warn notice-stack-tight mt-2">
                               ${inspectInfo.hasLargeWeights ? `<span>${esc(tr('colabStopLargeWeightWarn', { gb: (inspectInfo.localModelBytes / (1024 * 1024 * 1024)).toFixed(1) }))}</span>` : ''}
                               ${(inspectInfo.recentOutputs?.length || 0) > 0 ? `<span>${esc(tr('colabStopRecentOutputsWarn', { count: inspectInfo.recentOutputs.length }))}</span>` : ''}
                             </div>`
                          : ''
                      : '';
                  const titleHtml = s.isOrphan
                    ? `<span class="badge badge-warn">${esc(tr('colabOrphanBadge'))}</span>`
                    : `<strong>${esc(s.name)}</strong>`;
                  const metricKey = String(s.endpoint || s.name || '').trim();
                  const telemetry = computeLiveColabSessionTelemetry(s, colabQuota, sessions.length);
                  const uptimeLabel =
                    telemetry.startedAtSource === 'observed'
                      ? tr('colabSessionObservedUptimeLabel')
                      : tr('colabSessionUptimeLabel');
                  return `
                    <div class="slot-row colab-session-row">
                      <div class="slot-main">
                        <div class="slot-info">
                          <div class="slot-title">
                            ${titleHtml}
                            <span class="badge badge-info">${esc(s.hardware)}</span>
                            <span class="badge badge-muted">${esc(s.shape)}</span>
                            ${s.status ? `<span class="badge badge-muted">${esc(s.status)}</span>` : ''}
                            ${s.idleWarned ? `<span class="badge badge-warn">${esc(tr('colabIdleBadge', { min: s.idleMinutes || 0 }))}</span>` : ''}
                          </div>
                          <div class="slot-meta mono"><span>${esc(s.endpoint)}</span></div>
                          ${inspectWarnHtml}
                        </div>
                      </div>
                      <div class="colab-session-metrics">
                        <div class="colab-session-metric">
                          <span class="colab-session-metric-label">${esc(uptimeLabel)}</span>
                          <span class="colab-session-metric-val" data-colab-uptime="${esc(metricKey)}"${telemetry.uptimeTip ? ` title="${esc(telemetry.uptimeTip)}"` : ''}>${esc(telemetry.uptimeText)}</span>
                        </div>
                        <div class="colab-session-metric">
                          <span class="colab-session-metric-label">${esc(tr('colabSessionConsumedLabel'))}</span>
                          <span class="colab-session-metric-val ${esc(telemetry.usedCls)}" data-colab-used-cu="${esc(metricKey)}"${telemetry.usedTip ? ` title="${esc(telemetry.usedTip)}"` : ''}>${esc(telemetry.usedText)}</span>
                        </div>
                      </div>
                      <div class="slot-actions">
                        <button type="button" class="btn btn-sm" data-colab-url="${esc(s.isOrphan ? '' : s.name)}" data-colab-endpoint="${esc(s.endpoint)}" ${busy ? 'disabled' : ''}>${esc(tr('colabOpenBrowser'))}</button>
                        ${
                          s.isOrphan
                            ? ''
                            : `<button type="button" class="btn btn-sm" data-copy-cli-cmd="${esc(formatRunnableColabCmd(`ssh -s ${s.name}`, clis?.colab))}" data-copy-toast-key="toastColabSshCopied">${esc(tr('colabCopySsh'))}</button>
                               <button type="button" class="btn btn-sm" data-colab-restart="${esc(s.name)}" ${busy ? 'disabled' : ''}>${esc(tr('colabRestartKernel'))}</button>`
                        }
                        ${
                          isConfirmStop
                            ? `<button type="button" class="btn btn-danger btn-sm" data-colab-stop-confirm="${esc(stopTarget)}" ${busy ? 'disabled' : ''}>${esc(tr('colabStopConfirm'))}</button>
                               <button type="button" class="btn btn-sm" data-colab-stop-cancel="1">${esc(tr('cancel'))}</button>`
                            : `<button type="button" class="btn btn-danger btn-sm" data-colab-stop="${esc(stopTarget)}" ${busy ? 'disabled' : ''}>${esc(tr('colabStop'))}</button>`
                        }
                      </div>
                    </div>`;
                })
                .join('')}</div>`;

    // ---- Card 3: Create Runtime ----
    const draft = uiState.colabCreateDraft || { session: '', accelerator: 'CPU', highMem: false };
    const supportsHighMem = COLAB_HIGH_MEM_SET.has(String(draft.accelerator || 'CPU').toUpperCase());
    const createDisabled = !colabSignedIn || busy;
    const accOptionsHtml = COLAB_ACC_OPTIONS.map(
      (opt) => `<option value="${opt.value}" ${draft.accelerator === opt.value ? 'selected' : ''}>${esc(opt.label)}</option>`,
    ).join('');

    // ---- Card 4: Remote Code Execution ----
    const execSessionVal = namedSessions.some((s) => s.name === uiState.colabExecSession)
      ? uiState.colabExecSession
      : namedSessions[0]?.name || '';
    const execRes = uiState.colabExecResult;
    const execOutHtml = execRes
      ? `<div class="mt-2">
           <div class="muted mb-1">${esc(
             execRes.aborted
               ? tr('colabExecAborted')
               : tr('colabExecOutputLabel', {
                   code: execRes.exitCode ?? '-',
                   sec: ((execRes.durationMs || 0) / 1000).toFixed(1),
                 }),
           )}</div>
           <pre class="log-pre" data-log-pre-id="colab-exec-out">${esc(
             [execRes.stdout, execRes.stderr ? `[stderr]\n${execRes.stderr}` : '', !execRes.stdout && !execRes.stderr && execRes.error ? execRes.error : '']
               .filter(Boolean)
               .join('\n') || '(empty)',
           )}</pre>
         </div>`
      : '';

    // ---- Card 5: Remote Files Browser ----
    const filesSessionVal = namedSessions.some((s) => s.name === uiState.colabFilesSession)
      ? uiState.colabFilesSession
      : namedSessions[0]?.name || '';
    const driveCfg = colabMonitorCfg.driveDirectUpload || {
      enabled: false,
      quotaProject: '',
      folderId: '',
      folderName: 'Model_Scheduler_Colab_Outputs',
    };
    const filesEntries = Array.isArray(uiState.colabFilesEntries) ? uiState.colabFilesEntries : [];
    const filesBody =
      namedSessions.length === 0
        ? `<div class="muted">${esc(tr('colabNeedNamedSession'))}</div>`
        : uiState.colabFilesError
          ? `<div class="notice warn"><span>${esc(translateServerMessage(uiState.lang, uiState.colabFilesError))}</span></div>`
          : uiState.colabFilesLoading
            ? `<div class="muted">${esc(tr('loadingQuota'))}</div>`
            : filesEntries.length === 0
              ? `<div class="muted">${esc(tr('colabFilesEmpty'))}</div>`
              : `<div class="slot-list">${filesEntries
                  .map((entry) => {
                    const isConfirmDel = uiState.confirmDeleteColabPath === entry.path;
                    const isUploadingThis = uiState.colabDriveUploadingPath === entry.path;
                    return `
                      <div class="slot-row">
                        <div class="slot-main">
                          <div class="slot-info">
                            <div class="slot-title mono">
                              ${
                                entry.isDir
                                  ? `<button type="button" class="tab-footer-link" data-colab-open-dir="${esc(entry.path)}">📁 ${esc(entry.name)}/</button>`
                                  : `<span>${esc(entry.name)}</span>`
                              }
                            </div>
                          </div>
                        </div>
                        <div class="slot-actions">
                          ${
                            !entry.isDir && driveCfg.enabled
                              ? `<button type="button" class="btn btn-primary btn-sm" data-colab-upload-drive="${esc(entry.path)}" ${busy || uiState.colabDriveUploadingPath ? 'disabled' : ''}>${esc(isUploadingThis ? tr('colabDriveUploadingBtn') : tr('colabDriveUploadBtn'))}</button>`
                              : ''
                          }
                          <button type="button" class="btn btn-sm" data-colab-copy-path="${esc(entry.path)}">${esc(tr('colabCopyPath'))}</button>
                          ${
                            isConfirmDel
                              ? `<button type="button" class="btn btn-danger btn-sm" data-colab-rm-confirm="${esc(entry.path)}" ${busy ? 'disabled' : ''}>${esc(tr('colabDeleteConfirm'))}</button>
                                 <button type="button" class="btn btn-sm" data-colab-rm-cancel="1">${esc(tr('cancel'))}</button>`
                              : `<button type="button" class="btn btn-danger btn-sm" data-colab-rm="${esc(entry.path)}" ${busy ? 'disabled' : ''}>${esc(tr('remove'))}</button>`
                          }
                        </div>
                      </div>`;
                  })
                  .join('')}</div>`;

    // ---- Card 6: Quick Presets ----
    const presets = Array.isArray(colabMonitorCfg.presets) ? colabMonitorCfg.presets : [];
    const pDraft = uiState.colabPresetDraft;
    const presetSupportsHighMem = pDraft
      ? COLAB_HIGH_MEM_SET.has(String(pDraft.accelerator || 'CPU').toUpperCase())
      : false;
    const presetListHtml =
      presets.length === 0
        ? `<div class="muted">${esc(tr('colabPresetsEmpty'))}</div>`
        : `<div class="slot-list">${presets
            .map((p) => {
              const kwText = Array.isArray(p.keywords) ? p.keywords.join(', ') : '';
              const outBadge =
                p.outputMode === 'drive_resumable'
                  ? tr('colabPresetOutputDrive')
                  : p.outputMode === 'local_download'
                    ? tr('colabPresetOutputLocal')
                    : tr('colabPresetOutputKeep');
              return `
                <div class="slot-row${uiState.colabPresetEditingId === p.id ? ' is-editing' : ''}">
                  <div class="slot-main">
                    <div class="slot-info">
                      <div class="slot-title">
                        <strong>${esc(p.name)}</strong>
                        <span class="badge badge-info">${esc(p.accelerator)}${p.highMem ? ' High-RAM' : ''}</span>
                        ${p.autoFallback && Array.isArray(p.fallbackChain) && p.fallbackChain.length > 0 ? `<span class="badge badge-warn">${esc(formatFallbackBadgeLabel(p))}</span>` : ''}
                        <span class="badge badge-muted">${esc(p.lifecycle === 'ephemeral' ? tr('colabPresetLifecycleEphemeral') : tr('colabPresetLifecyclePersistent'))}</span>
                        ${p.sessionName ? `<span class="badge badge-muted mono">${esc(p.sessionName)}</span>` : ''}
                      </div>
                      <div class="slot-meta"><span>${esc(kwText || '-')} · ${esc(outBadge)}</span></div>
                    </div>
                  </div>
                  <div class="slot-actions">
                    <label class="brew-switch-wrap">
                      <input type="checkbox" switch role="switch" data-colab-preset-toggle="${esc(p.id)}" ${p.enabled !== false ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
                    </label>
                    <button type="button" class="btn btn-sm" data-colab-preset-export="${esc(p.id)}">${esc(tr('colabPresetExportOneBtn'))}</button>
                    <button type="button" class="btn btn-sm" data-colab-preset-edit="${esc(p.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('colabPresetEditBtn'))}</button>
                    <button type="button" class="btn btn-danger btn-sm" data-colab-preset-del="${esc(p.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('remove'))}</button>
                  </div>
                </div>`;
            })
            .join('')}</div>`;
    const activeSubTab =
      uiState.colabSubTab === 'presets' || uiState.colabSubTab === 'files'
        ? uiState.colabSubTab
        : 'runtime';
    const idleWarnMinutes = Number(colabMonitorCfg.idleWarnMinutes ?? 15);
    const idleAutoStopMinutes = Number(colabMonitorCfg.idleAutoStopMinutes ?? 0);
    const driveStatus = uiState.colabDriveStatus;
    const idleWarnSession = sessions.find((s) => s && s.idleWarned) || null;
    const filesPillBadge = driveStatus?.ok
      ? tr('colabDriveReadyBadge')
      : filesEntries.length > 0
        ? String(filesEntries.length)
        : '';
    const presetEditorTitle =
      uiState.colabPresetEditingId && uiState.colabPresetEditingId !== '__new__'
        ? tr('colabPresetEditorTitleEdit', { name: pDraft?.name || uiState.colabPresetEditingId })
        : tr('colabPresetEditorTitleNew');
    const presetEditorHtml = pDraft
      ? `<div class="preset-editor">
           <div class="editor-header">
             <h3 class="editor-title">${esc(presetEditorTitle)}</h3>
             <span class="badge badge-info">${esc(pDraft.accelerator || 'CPU')}${pDraft.highMem && presetSupportsHighMem ? ' High-RAM' : ''} · ${esc(pDraft.lifecycle === 'ephemeral' ? tr('colabPresetLifecycleEphemeral') : tr('colabPresetLifecyclePersistent'))}</span>
           </div>
           <div class="form-grid-2">
             <div class="field">
               <label for="${domId("colab-preset-name")}">${esc(tr('colabPresetNameLabel'))}</label>
               <input type="text" ${idAttrs("colab-preset-name")} value="${esc(pDraft.name)}" placeholder="${esc(tr('colabPresetNamePlaceholder'))}" maxlength="80"${configLocked ? ' disabled' : ''} />
             </div>
             <div class="field">
               <label for="${domId("colab-preset-keywords")}">${esc(tr('colabPresetKeywordsLabel'))}</label>
               <input type="text" ${idAttrs("colab-preset-keywords")} value="${esc(pDraft.keywordsText)}" placeholder="${esc(tr('colabPresetKeywordsPlaceholder'))}"${configLocked ? ' disabled' : ''} />
             </div>
           </div>
           ${hasShortColabKeyword(pDraft.keywordsText) ? `<div class="notice warn"><span>${esc(tr('colabPresetShortKwWarn'))}</span></div>` : ''}
           <div class="form-grid-3">
             <div class="field">
               <label for="${domId("colab-preset-acc")}">${esc(tr('colabAcceleratorLabel'))}</label>
               <select ${idAttrs("colab-preset-acc")}${configLocked ? ' disabled' : ''}>${COLAB_ACC_OPTIONS.map((opt) => `<option value="${opt.value}" ${pDraft.accelerator === opt.value ? 'selected' : ''}>${esc(opt.label)}</option>`).join('')}</select>
             </div>
             <div class="field">
               <label for="${domId("colab-preset-lifecycle")}">${esc(tr('colabPresetLifecycleLabel'))}</label>
               <select ${idAttrs("colab-preset-lifecycle")}${configLocked ? ' disabled' : ''}>
                 <option value="persistent" ${pDraft.lifecycle !== 'ephemeral' ? 'selected' : ''}>${esc(tr('colabPresetLifecyclePersistent'))}</option>
                 <option value="ephemeral" ${pDraft.lifecycle === 'ephemeral' ? 'selected' : ''}>${esc(tr('colabPresetLifecycleEphemeral'))}</option>
               </select>
             </div>
             <div class="field">
               <label for="${domId("colab-preset-session")}">${esc(tr('colabSessionNameLabel'))}</label>
               <input type="text" ${idAttrs("colab-preset-session")} value="${esc(pDraft.sessionName)}" placeholder="${esc(tr('colabSessionNamePlaceholder'))}" maxlength="40"${configLocked ? ' disabled' : ''} />
             </div>
           </div>
           ${
             isColabLargeWeightRiskyDraft(pDraft)
               ? `<div class="notice warn">
                    <span>${esc(tr('colabPresetLargeWeightWarn'))}</span>
                    <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-preset-switch-persistent")}>${esc(tr('colabPresetSwitchPersistentBtn'))}</button>
                  </div>`
               : ''
           }
           <div class="form-grid-3">
             <div class="field">
               <label for="${domId("colab-preset-output-mode")}">${esc(tr('colabPresetOutputModeLabel'))}</label>
               <select ${idAttrs("colab-preset-output-mode")}${configLocked ? ' disabled' : ''}>
                 <option value="drive_resumable" ${pDraft.outputMode === 'drive_resumable' ? 'selected' : ''}>${esc(tr('colabPresetOutputDrive'))}</option>
                 <option value="local_download" ${pDraft.outputMode === 'local_download' ? 'selected' : ''}>${esc(tr('colabPresetOutputLocal'))}</option>
                 <option value="keep_remote" ${pDraft.outputMode === 'keep_remote' ? 'selected' : ''}>${esc(tr('colabPresetOutputKeep'))}</option>
               </select>
             </div>
             <div class="field">
               <label for="${domId("colab-preset-local-dir")}">${esc(tr('colabPresetLocalDirLabel'))}</label>
               <input type="text" ${idAttrs("colab-preset-local-dir")} value="${esc(pDraft.localOutputDir)}" placeholder="${esc(tr('colabPresetLocalDirPlaceholder'))}"${configLocked ? ' disabled' : ''} />
             </div>
             <div class="field">
               <label for="${domId("colab-preset-drive-folder-id")}">${esc(tr('colabPresetDriveFolderIdLabel'))}</label>
               <input type="text" ${idAttrs("colab-preset-drive-folder-id")} value="${esc(pDraft.driveFolderId)}" placeholder="${esc(tr('colabPresetDriveFolderIdPlaceholder'))}"${configLocked ? ' disabled' : ''} />
             </div>
           </div>
           <div class="toggle-section">
             <label class="brew-switch-wrap">
               <span>${esc(tr('colabHighMemLabel'))}</span>
               <input type="checkbox" ${idAttrs("colab-preset-high-mem")} ${pDraft.highMem && presetSupportsHighMem ? 'checked' : ''}${configLocked || !presetSupportsHighMem ? ' disabled' : ''} />
             </label>
             <label class="brew-switch-wrap">
               <span>${esc(tr('colabPresetConfirmStartLabel'))}</span>
               <input type="checkbox" ${idAttrs("colab-preset-confirm-start")} ${pDraft.confirmBeforeStart !== false ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
             </label>
             <label class="brew-switch-wrap">
               <span>${esc(tr('colabAutoFallbackLabel'))}</span>
               <input type="checkbox" ${idAttrs("colab-preset-auto-fallback")} switch role="switch" ${pDraft.autoFallback ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
             </label>
             <label class="brew-switch-wrap">
               <span>${esc(tr('colabPresetConfirmSavePathLabel'))}</span>
               <input type="checkbox" ${idAttrs("colab-preset-confirm-save-path")} ${pDraft.confirmSavePathBeforeRun !== false ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
             </label>
             <label class="brew-switch-wrap">
               <span>${esc(tr('colabPresetAutoSaveRoundLabel'))}</span>
               <input type="checkbox" ${idAttrs("colab-preset-auto-save-round")} ${pDraft.autoSaveEveryRound !== false ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
             </label>
           </div>
           ${pDraft.autoFallback ? renderColabFallbackChainEditor({ prefix: 'preset', chain: pDraft.fallbackChain, policy: pDraft.fallbackPolicy, disabled: configLocked }) : ''}
           <div class="field">
             <label for="${domId("colab-preset-task-prompt")}">${esc(tr('colabPresetTaskPromptLabel'))}</label>
             <textarea ${idAttrs("colab-preset-task-prompt")} rows="2" placeholder="${esc(tr('colabPresetTaskPromptPlaceholder'))}"${configLocked ? ' disabled' : ''}>${esc(pDraft.taskPrompt)}</textarea>
           </div>
           <div class="editor-footer">
             <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-preset-cancel")}>${esc(tr('cancel'))}</button>
             <button type="button" class="btn btn-primary btn-sm" ${idAttrs("btn-colab-preset-save")}${configLocked ? ' disabled' : ''}>${esc(tr('save'))}</button>
           </div>
         </div>`
      : '';

    return `
      ${renderRunningLockBanner()}
      <section class="card">
        <div class="card-header">
          <div class="card-title-row">
            <h2 class="card-title">${esc(tr('colabQuotaTitle'))}</h2>
            ${isLowBal ? `<span class="badge badge-warn">${esc(tr('colabLowBalanceBadge'))}</span>` : ''}
            ${colabTime ? `<span class="muted">${esc(colabTime)}</span>` : ''}
          </div>
          ${renderRefreshButtonMarkup({ id: 'btn-refresh-colab-tab', key: 'colab', unavailable: !colabInstalled })}
        </div>
        ${overviewBody}
        ${accountStrip}
      </section>

      <div class="subtab-bar">
        <div class="subtab-pills" role="tablist" aria-label="${esc(tr('colabQuotaTitle'))}">
          <button type="button" ${idAttrs('colab-subtab-runtime')} class="subtab-pill${activeSubTab === 'runtime' ? ' active' : ''}" role="tab" aria-controls="${domId('colab-subpanel-runtime')}" aria-selected="${activeSubTab === 'runtime' ? 'true' : 'false'}" tabindex="${activeSubTab === 'runtime' ? '0' : '-1'}" data-colab-subtab="runtime">
            <span>${esc(tr('colabSubtabRuntime'))}</span>
            <span class="pill-count">${esc(String(sessions.length))}</span>
          </button>
          <button type="button" ${idAttrs('colab-subtab-presets')} class="subtab-pill${activeSubTab === 'presets' ? ' active' : ''}" role="tab" aria-controls="${domId('colab-subpanel-presets')}" aria-selected="${activeSubTab === 'presets' ? 'true' : 'false'}" tabindex="${activeSubTab === 'presets' ? '0' : '-1'}" data-colab-subtab="presets">
            <span>${esc(tr('colabSubtabPresets'))}</span>
            <span class="pill-count">${esc(String(presets.length))}</span>
          </button>
          <button type="button" ${idAttrs('colab-subtab-files')} class="subtab-pill${activeSubTab === 'files' ? ' active' : ''}" role="tab" aria-controls="${domId('colab-subpanel-files')}" aria-selected="${activeSubTab === 'files' ? 'true' : 'false'}" tabindex="${activeSubTab === 'files' ? '0' : '-1'}" data-colab-subtab="files">
            <span>${esc(tr('colabSubtabFiles'))}</span>
            ${filesPillBadge ? `<span class="pill-count">${esc(filesPillBadge)}</span>` : ''}
          </button>
        </div>
        <div class="subtab-meta">
          ${idleWarnSession ? `<span class="badge badge-warn">${esc(tr('colabIdleBadge', { min: idleWarnSession.idleMinutes || 0 }))} · ${esc(idleWarnSession.name || idleWarnSession.endpoint)}</span>` : ''}
        </div>
      </div>

      <div class="subtab-panel" role="tabpanel" ${idAttrs('colab-subpanel-runtime')} aria-labelledby="${domId('colab-subtab-runtime')}" data-colab-subpanel="runtime"${activeSubTab !== 'runtime' ? ' hidden' : ''}>
        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('colabSessionsTitle'))}</h2>
              <span class="badge badge-muted">${esc(String(sessions.length))}</span>
            </div>
            ${
              sessions.length > 1
                ? uiState.confirmStopAllColab
                  ? `<div class="slot-actions">
                       <button type="button" class="btn btn-danger btn-sm" ${idAttrs("btn-colab-stop-all-confirm")} ${busy ? 'disabled' : ''}>${esc(tr('colabStopAllConfirm'))}</button>
                       <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-stop-all-cancel")}>${esc(tr('cancel'))}</button>
                     </div>`
                  : `<button type="button" class="btn btn-danger btn-sm" ${idAttrs("btn-colab-stop-all")} ${busy ? 'disabled' : ''}>${esc(tr('colabStopAll'))}</button>`
                : ''
            }
          </div>
          ${sessionRows}
        </section>

        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('colabCreateTitle'))}</h2>
              ${renderInfoTip({ id: 'colab-create', title: tr('colabCreateTitle'), text: tr('colabCreateHint') })}
            </div>
          </div>
          <div class="form-grid-2">
            <div class="field">
              <label for="${domId("colab-new-session")}">${esc(tr('colabSessionNameLabel'))}</label>
              <input type="text" ${idAttrs("colab-new-session")} value="${esc(draft.session)}" placeholder="${esc(tr('colabSessionNamePlaceholder'))}" maxlength="40"${createDisabled ? ' disabled' : ''} />
            </div>
            <div class="field">
              <label for="${domId("colab-new-acc")}">${esc(tr('colabAcceleratorLabel'))}</label>
              <select ${idAttrs("colab-new-acc")}${createDisabled ? ' disabled' : ''}>${accOptionsHtml}</select>
            </div>
          </div>
          <div class="toggle-section toggle-section-plain">
            <label class="brew-switch-wrap">
              <span>${esc(tr('colabHighMemLabel'))}</span>
              <input type="checkbox" ${idAttrs("colab-new-high-mem")} ${draft.highMem && supportsHighMem ? 'checked' : ''}${createDisabled || !supportsHighMem ? ' disabled' : ''} />
            </label>
            <label class="brew-switch-wrap">
              <span>${esc(tr('colabAutoFallbackLabel'))}</span>
              <input type="checkbox" ${idAttrs("colab-new-auto-fallback")} switch role="switch" ${draft.autoFallback ? 'checked' : ''}${createDisabled ? ' disabled' : ''} />
            </label>
          </div>
          ${draft.autoFallback ? renderColabFallbackChainEditor({ prefix: 'create', chain: draft.fallbackChain, policy: draft.fallbackPolicy, disabled: createDisabled }) : ''}
          <div class="editor-footer editor-footer-plain">
            ${uiState.colabCreating ? `<span class="colab-create-progress muted" data-colab-create-progress>${esc(formatColabCreateProgress(uiState.colabCreateProgress))}</span><button type="button" class="btn btn-danger btn-sm" ${idAttrs("btn-colab-create-cancel")}>${esc(tr('colabCreateCancelBtn'))}</button>` : ''}
            <button type="button" class="btn btn-primary btn-sm" ${idAttrs("btn-colab-create")}${createDisabled ? ' disabled' : ''}>${esc(uiState.colabCreating ? tr('colabCreatingBtn') : tr('colabCreateBtn'))}</button>
          </div>
        </section>

        <section class="card">
          <div class="card-header">
            <h2 class="card-title">${esc(tr('colabExecTitle'))}</h2>
          </div>
          ${
            namedSessions.length === 0
              ? `<div class="muted">${esc(tr('colabNeedNamedSession'))}</div>`
              : `<div class="form-grid-2">
                   <div class="field">
                     <label for="${domId("colab-exec-session")}">${esc(tr('colabSelectSessionLabel'))}</label>
                     <select ${idAttrs("colab-exec-session")}${uiState.colabExecRunning ? ' disabled' : ''}>${namedSessions
                       .map((s) => `<option value="${esc(s.name)}" ${execSessionVal === s.name ? 'selected' : ''}>${esc(s.name)} (${esc(s.hardware)})</option>`)
                       .join('')}</select>
                   </div>
                   <div class="field">
                     <label for="${domId("colab-exec-timeout")}">${esc(tr('colabExecTimeoutLabel'))}</label>
                     <select ${idAttrs("colab-exec-timeout")}${uiState.colabExecRunning ? ' disabled' : ''}>${[30, 60, 120, 300]
                       .map((sec) => `<option value="${sec}" ${Number(uiState.colabExecTimeoutSec) === sec ? 'selected' : ''}>${sec}s</option>`)
                       .join('')}</select>
                   </div>
                 </div>
                 <textarea ${idAttrs("colab-exec-code")} class="mono" rows="5" placeholder="${esc(tr('colabExecCodePlaceholder'))}"${uiState.colabExecRunning ? ' disabled' : ''}>${esc(uiState.colabExecCode)}</textarea>
                 <div class="editor-footer editor-footer-plain">
                   ${
                     uiState.colabExecRunning
                       ? `<button type="button" class="btn btn-primary btn-sm" disabled>${esc(tr('colabExecRunning'))}</button>
                          <button type="button" class="btn btn-danger btn-sm" ${idAttrs("btn-colab-exec-cancel")}>${esc(tr('colabExecCancel'))}</button>`
                       : `<button type="button" class="btn btn-primary btn-sm" ${idAttrs("btn-colab-exec-run")}>${esc(tr('colabExecRun'))}</button>`
                   }
                 </div>
                 ${execOutHtml}`
          }
        </section>
      </div>

      <div class="subtab-panel" role="tabpanel" ${idAttrs('colab-subpanel-presets')} aria-labelledby="${domId('colab-subtab-presets')}" data-colab-subpanel="presets"${activeSubTab !== 'presets' ? ' hidden' : ''}>
        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('colabPresetsTitle'))}</h2>
              <span class="badge badge-muted">${esc(String(presets.length))}</span>
              ${renderInfoTip({ id: 'colab-presets', title: tr('colabPresetsTitle'), text: tr('colabPresetsHint') })}
            </div>
            <div class="slot-actions">
              <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-preset-copy-ai-template")}>${esc(tr('colabPresetCopyAiTemplateBtn'))}</button>
              <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-preset-export-all")}>${esc(tr('colabPresetExportAllBtn'))}</button>
              <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-preset-import-toggle")}${configLocked ? ' disabled' : ''}>${esc(tr('colabPresetImportBtn'))}</button>
              <button type="button" class="btn btn-primary btn-sm" ${idAttrs("btn-colab-preset-add")}${configLocked ? ' disabled' : ''}>${esc(tr('colabPresetAddBtn'))}</button>
            </div>
          </div>
          ${presetListHtml}
          ${presetEditorHtml}
          ${
            uiState.colabPresetExportText
              ? `<div class="quota-box stack-sm">
                   <div class="card-header">
                     <strong>${esc(tr('colabPresetExportTitle'))}</strong>
                     <div class="slot-actions">
                       <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-preset-export-copy")}>${esc(tr('copy'))}</button>
                       <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-preset-export-download")}>${esc(tr('colabPresetDownloadJsonBtn'))}</button>
                       <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-preset-export-close")}>${esc(tr('cancel'))}</button>
                     </div>
                   </div>
                   <textarea ${idAttrs("colab-preset-export-box")} class="mono" rows="8" readonly>${esc(uiState.colabPresetExportText)}</textarea>
                 </div>`
              : ''
          }
          ${
            uiState.colabPresetImportOpen
              ? `<div class="quota-box stack-sm">
                   <div class="card-header">
                     <strong>${esc(tr('colabPresetImportTitle'))}</strong>
                     <div class="slot-actions">
                       <label class="btn btn-sm btn-file-label">
                         ${esc(tr('colabPresetImportFileBtn'))}
                         <input type="file" ${idAttrs("colab-preset-import-file")} accept=".json,application/json" class="file-input-hidden"${configLocked ? ' disabled' : ''} />
                       </label>
                       <select class="select-auto" ${idAttrs("colab-preset-import-mode")}${configLocked ? ' disabled' : ''}>
                         <option value="merge" ${uiState.colabPresetImportMode !== 'replace' ? 'selected' : ''}>${esc(tr('colabPresetImportModeMerge'))}</option>
                         <option value="replace" ${uiState.colabPresetImportMode === 'replace' ? 'selected' : ''}>${esc(tr('colabPresetImportModeReplace'))}</option>
                       </select>
                     </div>
                   </div>
                   <textarea ${idAttrs("colab-preset-import-box")} class="mono" rows="7" placeholder="${esc(tr('colabPresetImportPlaceholder'))}"${configLocked ? ' disabled' : ''}>${esc(uiState.colabPresetImportText)}</textarea>
                   <div class="editor-footer">
                     <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-preset-import-cancel")}>${esc(tr('cancel'))}</button>
                     <button type="button" class="btn btn-primary btn-sm" ${idAttrs("btn-colab-preset-import-confirm")}${configLocked ? ' disabled' : ''}>${esc(tr('colabPresetImportConfirmBtn'))}</button>
                   </div>
                 </div>`
              : ''
          }
        </section>
      </div>

      <div class="subtab-panel" role="tabpanel" ${idAttrs('colab-subpanel-files')} aria-labelledby="${domId('colab-subtab-files')}" data-colab-subpanel="files"${activeSubTab !== 'files' ? ' hidden' : ''}>
        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('colabFilesTitle'))}</h2>
              ${namedSessions.length > 0 ? `<span class="badge badge-muted mono">${esc(uiState.colabFilesPath || '/content')}</span>` : ''}
            </div>
            ${
              namedSessions.length > 0
                ? `<div class="slot-actions">
                     <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-files-up")}>${esc(tr('colabFilesParent'))}</button>
                     <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-files-refresh")}>${esc(tr('topRefresh'))}</button>
                   </div>`
                : ''
            }
          </div>
          ${
            namedSessions.length > 0
              ? `<div class="form-grid-2">
                   <div class="field">
                     <label for="${domId("colab-files-session")}">${esc(tr('colabSelectSessionLabel'))}</label>
                     <select ${idAttrs("colab-files-session")}>${namedSessions
                       .map((s) => `<option value="${esc(s.name)}" ${filesSessionVal === s.name ? 'selected' : ''}>${esc(s.name)}</option>`)
                       .join('')}</select>
                   </div>
                   <div class="field">
                     <label for="${domId("colab-files-path")}">${esc(tr('colabFilesPathPlaceholder'))}</label>
                     <input type="text" ${idAttrs("colab-files-path")} class="mono" value="${esc(uiState.colabFilesPath)}" placeholder="${esc(tr('colabFilesPathPlaceholder'))}" />
                   </div>
                 </div>`
              : ''
          }
          ${filesBody}
        </section>

        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('colabSettingsCardTitle'))}</h2>
              ${driveStatus?.ok ? `<span class="badge badge-ok">${esc(tr('colabDriveReadyBadge'))}</span>` : ''}
            </div>
          </div>
          <div class="form-grid-4">
            <div class="field">
              <label for="${domId("colab-auth-mode")}">${esc(tr('colabAuthModeLabel'))}</label>
              <select ${idAttrs("colab-auth-mode")}${configLocked ? ' disabled' : ''}>
                <option value="oauth2" ${authMode === 'oauth2' ? 'selected' : ''}>${esc(tr('colabAuthOauth2'))}</option>
                <option value="adc" ${authMode === 'adc' ? 'selected' : ''}>${esc(tr('colabAuthAdc'))}</option>
              </select>
            </div>
            <div class="field">
              <label for="${domId("colab-low-balance")}">${esc(tr('colabLowBalThresholdLabel'))}</label>
              <input type="number" ${idAttrs("colab-low-balance")} min="0" max="100000" step="1" value="${esc(lowBalThreshold)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <label for="${domId("colab-idle-warn")}">${esc(tr('colabIdleWarnLabel'))}</label>
              <input type="number" ${idAttrs("colab-idle-warn")} min="0" max="1440" step="1" value="${esc(idleWarnMinutes)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <label for="${domId("colab-idle-autostop")}">${esc(tr('colabIdleAutoStopLabel'))}</label>
              <input type="number" ${idAttrs("colab-idle-autostop")} min="0" max="1440" step="1" value="${esc(idleAutoStopMinutes)}"${configLocked ? ' disabled' : ''} />
            </div>
          </div>
          <div class="quota-box stack-sm">
            <div class="card-header">
              <div class="label-with-tip">
                <strong>${esc(tr('colabDriveSectionTitle'))}</strong>
                ${renderInfoTip({ id: 'colab-drive-separate', title: tr('colabDriveSectionTitle'), text: tr('colabDriveSeparateAccountHint') })}
              </div>
              <div class="slot-actions">
                ${driveStatus?.ok ? `<span class="badge badge-ok">${esc(tr('colabDriveReadyBadge'))}</span>` : ''}
                <button type="button" class="btn btn-sm" ${idAttrs("btn-colab-drive-check")} ${uiState.colabDriveChecking ? 'disabled' : ''}>${esc(tr('colabDriveCheckAuthBtn'))}</button>
              </div>
            </div>
            ${
              driveStatus?.ok && (driveStatus.email || driveStatus.quotaProject)
                ? `<div class="account-bar">
                     <div class="muted">${driveStatus.email ? `${esc(tr('colabDriveAccountLabel'))}: <strong class="mono">${esc(driveStatus.email)}</strong>` : ''}</div>
                     ${driveStatus.quotaProject ? `<span class="badge badge-muted mono">${esc(tr('colabDriveQuotaProjectDetected', { project: driveStatus.quotaProject }))}</span>` : ''}
                   </div>`
                : ''
            }
            <div class="toggle-section toggle-section-plain">
              <label class="brew-switch-wrap">
                <span>${esc(tr('colabDriveEnableLabel'))}</span>
                <input type="checkbox" ${idAttrs("colab-drive-enabled")} switch role="switch" ${driveCfg.enabled ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
              </label>
            </div>
            <div class="form-grid-3">
              <div class="field">
                <label for="${domId("colab-drive-quota-project")}">${esc(tr('colabDriveQuotaProjectLabel'))}</label>
                <input type="text" ${idAttrs("colab-drive-quota-project")} value="${esc(driveCfg.quotaProject || '')}" placeholder="${esc(tr('colabDriveQuotaProjectPlaceholder'))}"${configLocked ? ' disabled' : ''} />
              </div>
              <div class="field">
                <label for="${domId("colab-drive-folder-name")}">${esc(tr('colabDriveFolderNameLabel'))}</label>
                <input type="text" ${idAttrs("colab-drive-folder-name")} value="${esc(driveCfg.folderName || 'Model_Scheduler_Colab_Outputs')}"${configLocked ? ' disabled' : ''} />
              </div>
              <div class="field">
                <label for="${domId("colab-drive-folder-id")}">${esc(tr('colabPresetDriveFolderIdLabel'))}</label>
                <input type="text" ${idAttrs("colab-drive-folder-id")} value="${esc(driveCfg.folderId || '')}" placeholder="${esc(tr('colabPresetDriveFolderIdPlaceholder'))}"${configLocked ? ' disabled' : ''} />
              </div>
            </div>
            ${
              !driveStatus?.ok
                ? `<div class="notice warn notice-stack">
                     <span>${esc(tr('colabDriveNotReadyHint'))}</span>
                     <div class="cmd-row">
                       <code class="mono cmd-code" data-colab-drive-login-cmd="1">${esc(COLAB_DRIVE_LOGIN_CMD_UI)}</code>
                       <button type="button" class="btn btn-sm" data-copy-cli-cmd="${esc(COLAB_DRIVE_LOGIN_CMD_UI)}" data-colab-drive-login-cmd="1">${esc(tr('copyCommand'))}</button>
                     </div>
                   </div>`
                : ''
            }
          </div>
          <div class="editor-footer editor-footer-plain">
            <button type="button" class="btn btn-primary btn-sm" ${idAttrs("btn-save-colab-settings")}${configLocked ? ' disabled' : ''}>${esc(tr('save'))}</button>
          </div>
        </section>
      </div>`;
  }


  function bindColabTabEvents() {
  const colabSubTabBtns = Array.from(panelRoot.querySelectorAll('[data-colab-subtab]'));
  const activateColabSubTab = (nextKey, { focusBtn = false } = {}) => {
    if (nextKey !== 'runtime' && nextKey !== 'presets' && nextKey !== 'files') return;
    uiState.colabSubTab = nextKey;
    colabSubTabBtns.forEach((b) => {
      const isActive = b.dataset.colabSubtab === nextKey;
      b.classList.toggle('active', isActive);
      b.setAttribute('aria-selected', isActive ? 'true' : 'false');
      b.setAttribute('tabindex', isActive ? '0' : '-1');
      if (isActive && focusBtn) b.focus();
    });
    panelRoot.querySelectorAll('[data-colab-subpanel]').forEach((panel) => {
      panel.hidden = panel.dataset.colabSubpanel !== nextKey;
    });
    if (nextKey === 'files' && uiState.data?.config?.colabMonitor?.enabled) {
      if (!uiState.colabDriveStatus?.ok) {
        armColabDriveAuthWatch();
      } else {
        ensureColabDriveAuthPolling();
      }
      if (!uiState.colabDriveStatus?.ok || Date.now() - (uiState.colabDriveLastCheckedAtMs || 0) > 30_000) {
        void fetchColabDriveStatus({ silent: true });
      }
    } else {
      ensureColabDriveAuthPolling();
    }
    ensureColabTelemetryTick();
  };
  colabSubTabBtns.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      activateColabSubTab(btn.dataset.colabSubtab || 'runtime');
    });
    btn.addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight' && ev.key !== 'Home' && ev.key !== 'End') return;
      ev.preventDefault();
      let nextIdx = idx;
      if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % colabSubTabBtns.length;
      else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + colabSubTabBtns.length) % colabSubTabBtns.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = colabSubTabBtns.length - 1;
      const target = colabSubTabBtns[nextIdx]?.dataset?.colabSubtab || 'runtime';
      activateColabSubTab(target, { focusBtn: true });
    });
  });
  byId('btn-save-colab-settings')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const modeSel = byId('colab-auth-mode');
    const threshInput = byId('colab-low-balance');
    const idleWarnInput = byId('colab-idle-warn');
    const idleAutoStopInput = byId('colab-idle-autostop');
    const driveEnabledChk = byId('colab-drive-enabled');
    const driveProjInput = byId('colab-drive-quota-project');
    const driveFolderNameInput = byId('colab-drive-folder-name');
    const driveFolderIdInput = byId('colab-drive-folder-id');
    const prevAuthMode = uiState.data?.config?.colabMonitor?.authMode === 'adc' ? 'adc' : 'oauth2';
    const authMode = modeSel?.value === 'adc' ? 'adc' : 'oauth2';
    const rawNum = Number(threshInput?.value ?? 0);
    const lowBalanceThreshold = Number.isFinite(rawNum) ? Math.max(0, Math.min(100000, Math.round(rawNum * 100) / 100)) : 0;
    const clampMin = (v, def) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.min(1440, Math.round(n))) : def;
    };
    const idleWarnMinutes = clampMin(idleWarnInput?.value ?? 15, 15);
    const idleAutoStopMinutes = clampMin(idleAutoStopInput?.value ?? 0, 0);
    const driveDirectUpload = {
      enabled: Boolean(driveEnabledChk?.checked),
      quotaProject: String(driveProjInput?.value || '').trim(),
      folderName: String(driveFolderNameInput?.value || '').trim() || 'Model_Scheduler_Colab_Outputs',
      folderId: String(driveFolderIdInput?.value || '').trim(),
    };
    await runMutation(
      btn,
      async (epoch) => {
        const res = await callTool('app_save_colab_monitor', {
          authMode,
          lowBalanceThreshold,
          idleWarnMinutes,
          idleAutoStopMinutes,
          driveDirectUpload,
        });
        if (epoch !== uiState.stateEpoch) return;
        if (res.config) uiState.data.config = res.config;
        if ('colabQuota' in res) uiState.data.colabQuota = res.colabQuota;
        showToast(tr('toastColabSettingsSaved'));
        deferOrRenderForTabs(['quotas', 'clis', 'colab']);
        void fetchColabDriveStatus({ silent: true, quotaProject: driveDirectUpload.quotaProject });
        if (
          uiState.data?.config?.colabMonitor?.enabled &&
          uiState.data?.clis?.colab?.installed &&
          (authMode !== prevAuthMode || !uiState.data?.colabQuota?.ok)
        ) {
          if (uiState.tab === 'colab') {
            void fetchColabOverview({ forceRefresh: true, silent: true });
          } else {
            void fetchColabQuota({ forceRefresh: true, silent: true });
          }
        }
      },
      { configLockedAction: true },
    );
  });
  byId('btn-colab-drive-check')?.addEventListener('click', async () => {
    if (uiState.colabDriveChecking) return;
    const projVal = String(byId('colab-drive-quota-project')?.value || '').trim();
    const res = await fetchColabDriveStatus({ silent: false, quotaProject: projVal });
    if (!res?.ok) {
      armColabDriveAuthWatch();
    }
  });
  byId('btn-colab-preset-add')?.addEventListener('click', () => {
    uiState.colabPresetEditingId = '__new__';
    uiState.colabPresetDraft = createBlankColabPresetDraft();
    render({ preserveView: true });
  });
  byId('btn-colab-preset-copy-ai-template')?.addEventListener('click', async () => {
    const existing = Array.isArray(uiState.data?.config?.colabMonitor?.presets)
      ? uiState.data.config.colabMonitor.presets
      : [];
    const tpl = buildColabPresetAiTemplate(uiState.lang, existing);
    const ok = await copyTextToClipboard(tpl);
    showToast(ok ? tr('toastColabAiTemplateCopied') : selectCopyShortcutToast());
  });
  byId('btn-colab-preset-cancel')?.addEventListener('click', () => {
    uiState.colabPresetEditingId = null;
    uiState.colabPresetDraft = null;
    render({ preserveView: true });
  });
  byId('colab-preset-name')?.addEventListener('input', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.name = ev.currentTarget.value;
  });
  byId('colab-preset-keywords')?.addEventListener('input', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.keywordsText = ev.currentTarget.value;
  });
  byId('colab-preset-acc')?.addEventListener('change', (ev) => {
    if (!uiState.colabPresetDraft) return;
    uiState.colabPresetDraft.accelerator = ev.currentTarget.value;
    if (!COLAB_HIGH_MEM_SET.has(String(ev.currentTarget.value || '').toUpperCase())) {
      uiState.colabPresetDraft.highMem = false;
    }
    render({ preserveView: true });
  });
  byId('colab-preset-high-mem')?.addEventListener('change', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.highMem = Boolean(ev.currentTarget.checked);
  });
  byId('colab-preset-lifecycle')?.addEventListener('change', (ev) => {
    if (!uiState.colabPresetDraft) return;
    uiState.colabPresetDraft.lifecycle = ev.currentTarget.value === 'ephemeral' ? 'ephemeral' : 'persistent';
    render({ preserveView: true });
  });
  byId('colab-preset-session')?.addEventListener('input', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.sessionName = ev.currentTarget.value;
  });
  byId('colab-preset-output-mode')?.addEventListener('change', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.outputMode = ev.currentTarget.value;
  });
  byId('colab-preset-local-dir')?.addEventListener('input', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.localOutputDir = ev.currentTarget.value;
  });
  byId('colab-preset-drive-folder-id')?.addEventListener('input', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.driveFolderId = ev.currentTarget.value;
  });
  byId('colab-preset-confirm-start')?.addEventListener('change', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.confirmBeforeStart = Boolean(ev.currentTarget.checked);
  });
  byId('colab-preset-auto-fallback')?.addEventListener('change', (ev) => {
    if (!uiState.colabPresetDraft) return;
    uiState.colabPresetDraft.autoFallback = Boolean(ev.currentTarget.checked);
    render({ preserveView: true });
  });
  byId('colab-preset-confirm-save-path')?.addEventListener('change', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.confirmSavePathBeforeRun = Boolean(ev.currentTarget.checked);
  });
  byId('colab-preset-auto-save-round')?.addEventListener('change', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.autoSaveEveryRound = Boolean(ev.currentTarget.checked);
  });
  const getFbDraft = (prefix) => (prefix === 'create' ? uiState.colabCreateDraft : uiState.colabPresetDraft);
  const ensureFbPolicy = (target) => {
    if (!target.fallbackPolicy || typeof target.fallbackPolicy !== 'object') {
      target.fallbackPolicy = { ...DEFAULT_COLAB_FALLBACK_POLICY };
    }
    return target.fallbackPolicy;
  };
  panelRoot.querySelectorAll('[data-colab-fp-mode]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const target = getFbDraft(sel.dataset.colabFpMode);
      if (!target) return;
      const pol = ensureFbPolicy(target);
      pol.mode = ['attempts', 'duration', 'any', 'all'].includes(sel.value) ? sel.value : 'attempts';
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-fp-attempts]').forEach((inp) => {
    inp.addEventListener('change', () => {
      const target = getFbDraft(inp.dataset.colabFpAttempts);
      if (!target) return;
      const pol = ensureFbPolicy(target);
      const prevMax = pol.maxAttempts;
      pol.maxAttempts = normalizeUiFallbackPolicy({ maxAttempts: inp.value }).maxAttempts;
      inp.value = String(pol.maxAttempts);
      if ((prevMax === 1) !== (pol.maxAttempts === 1)) {
        render({ preserveView: true });
      }
    });
  });
  panelRoot.querySelectorAll('[data-colab-fp-duration]').forEach((inp) => {
    inp.addEventListener('change', () => {
      const target = getFbDraft(inp.dataset.colabFpDuration);
      if (!target) return;
      const pol = ensureFbPolicy(target);
      pol.maxDurationSec = normalizeUiFallbackPolicy({ maxDurationSec: inp.value }).maxDurationSec;
      inp.value = String(pol.maxDurationSec);
    });
  });
  panelRoot.querySelectorAll('[data-colab-fp-interval]').forEach((inp) => {
    inp.addEventListener('change', () => {
      const target = getFbDraft(inp.dataset.colabFpInterval);
      if (!target) return;
      const pol = ensureFbPolicy(target);
      pol.retryIntervalSec = normalizeUiFallbackPolicy({ retryIntervalSec: inp.value }).retryIntervalSec;
      inp.value = String(pol.retryIntervalSec);
    });
  });
  panelRoot.querySelectorAll('[data-colab-fb-add]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = getFbDraft(btn.dataset.colabFbAdd);
      if (!target) return;
      if (!Array.isArray(target.fallbackChain)) target.fallbackChain = [];
      if (target.fallbackChain.length >= 6) return;
      target.fallbackChain.push({ accelerator: 'A100', highMem: true });
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-fb-acc]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const target = getFbDraft(sel.dataset.colabFbAcc);
      const idx = Number(sel.dataset.colabFbIdx);
      if (!target || !Array.isArray(target.fallbackChain) || !target.fallbackChain[idx]) return;
      const nextAcc = sel.value;
      target.fallbackChain[idx].accelerator = nextAcc;
      if (!COLAB_HIGH_MEM_SET.has(String(nextAcc).toUpperCase())) {
        target.fallbackChain[idx].highMem = false;
      }
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-fb-hm]').forEach((chk) => {
    chk.addEventListener('change', () => {
      const target = getFbDraft(chk.dataset.colabFbHm);
      const idx = Number(chk.dataset.colabFbIdx);
      if (!target || !Array.isArray(target.fallbackChain) || !target.fallbackChain[idx]) return;
      target.fallbackChain[idx].highMem = Boolean(chk.checked);
    });
  });
  panelRoot.querySelectorAll('[data-colab-fb-up]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = getFbDraft(btn.dataset.colabFbUp);
      const idx = Number(btn.dataset.colabFbIdx);
      if (!target || !Array.isArray(target.fallbackChain) || idx <= 0) return;
      const arr = target.fallbackChain;
      [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-fb-down]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = getFbDraft(btn.dataset.colabFbDown);
      const idx = Number(btn.dataset.colabFbIdx);
      if (!target || !Array.isArray(target.fallbackChain) || idx < 0 || idx >= target.fallbackChain.length - 1) return;
      const arr = target.fallbackChain;
      [arr[idx], arr[idx + 1]] = [arr[idx + 1], arr[idx]];
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-fb-rm]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = getFbDraft(btn.dataset.colabFbRm);
      const idx = Number(btn.dataset.colabFbIdx);
      if (!target || !Array.isArray(target.fallbackChain)) return;
      target.fallbackChain.splice(idx, 1);
      render({ preserveView: true });
    });
  });
  byId('btn-colab-preset-export-all')?.addEventListener('click', async () => {
    try {
      const res = await callTool('app_export_colab_presets', {});
      uiState.colabPresetExportText = res.jsonText || '';
      uiState.colabPresetImportOpen = false;
      showToast(tr('toastColabPresetsExported'));
      render({ preserveView: true });
    } catch (e) {
      showToast(translateServerMessage(uiState.lang, e?.message) || tr('actionFailed'));
    }
  });
  panelRoot.querySelectorAll('[data-colab-preset-export]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const presetId = btn.dataset.colabPresetExport || '';
      try {
        const res = await callTool('app_export_colab_presets', { presetId });
        uiState.colabPresetExportText = res.jsonText || '';
        uiState.colabPresetImportOpen = false;
        showToast(tr('toastColabPresetsExported'));
        render({ preserveView: true });
      } catch (e) {
        showToast(translateServerMessage(uiState.lang, e?.message) || tr('actionFailed'));
      }
    });
  });
  byId('btn-colab-preset-export-copy')?.addEventListener('click', async () => {
    if (!uiState.colabPresetExportText) return;
    const ok = await copyTextToClipboard(uiState.colabPresetExportText);
    showToast(ok ? tr('toastCopied') : selectCopyShortcutToast());
  });
  function reconcileColabActiveSessions(nextSessions) {
    uiState.colabSessions = Array.isArray(nextSessions) ? nextSessions : [];
    const named = uiState.colabSessions.filter((s) => s && !s.isOrphan && s.name);
    if (named.length > 0) {
      if (!named.some((s) => s.name === uiState.colabExecSession)) {
        uiState.colabExecSession = named[0].name;
      }
      if (!named.some((s) => s.name === uiState.colabFilesSession)) {
        uiState.colabFilesSession = named[0].name;
        uiState.colabFilesEntries = [];
        uiState.confirmDeleteColabPath = null;
      }
    } else {
      uiState.colabExecSession = '';
      uiState.colabFilesSession = '';
      uiState.colabFilesEntries = [];
      uiState.confirmDeleteColabPath = null;
    }
  }

  byId('btn-colab-preset-export-download')?.addEventListener('click', async () => {
    if (!uiState.colabPresetExportText) return;
    try {
      const hostRes = await hostBridge?.downloadFile?.({
        fileName: 'colab-presets.json',
        mimeType: 'application/json;charset=utf-8',
        text: uiState.colabPresetExportText,
      });
      if (hostRes) return;
    } catch {
      // fall through to browser anchor download
    }
    try {
      const blob = new Blob([uiState.colabPresetExportText], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'colab-presets.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      const box = byId('colab-preset-export-box');
      if (box) {
        box.focus?.();
        box.select?.();
      }
      showToast(selectCopyShortcutToast());
    }
  });
  byId('btn-colab-preset-export-close')?.addEventListener('click', () => {
    uiState.colabPresetExportText = '';
    render({ preserveView: true });
  });
  byId('btn-colab-preset-import-toggle')?.addEventListener('click', () => {
    uiState.colabPresetImportOpen = !uiState.colabPresetImportOpen;
    if (uiState.colabPresetImportOpen) uiState.colabPresetExportText = '';
    render({ preserveView: true });
  });
  byId('btn-colab-preset-import-cancel')?.addEventListener('click', () => {
    uiState.colabPresetImportOpen = false;
    render({ preserveView: true });
  });
  byId('colab-preset-import-mode')?.addEventListener('change', (ev) => {
    uiState.colabPresetImportMode = ev.currentTarget.value === 'replace' ? 'replace' : 'merge';
  });
  byId('colab-preset-import-box')?.addEventListener('input', (ev) => {
    uiState.colabPresetImportText = ev.currentTarget.value;
  });
  byId('colab-preset-import-file')?.addEventListener('change', async (ev) => {
    const inputEl = ev.currentTarget;
    if (isConfigLockedByActiveRun()) {
      if (inputEl) inputEl.value = '';
      return;
    }
    const file = inputEl?.files?.[0];
    if (!file) return;
    try {
      uiState.colabPresetImportText = await file.text();
      render({ preserveView: true });
    } catch {
      showToast(tr('actionFailed'));
    } finally {
      if (inputEl) inputEl.value = '';
    }
  });
  byId('btn-colab-preset-import-confirm')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const jsonText = String(byId('colab-preset-import-box')?.value ?? uiState.colabPresetImportText ?? '').trim();
    if (!jsonText) return;
    const mode = byId('colab-preset-import-mode')?.value === 'replace' ? 'replace' : 'merge';
    await runMutation(
      btn,
      async (epoch) => {
        const res = await callTool('app_import_colab_presets', { jsonText, mode });
        if (epoch !== uiState.stateEpoch) return;
        if (res.config) uiState.data.config = res.config;
        uiState.colabPresetImportOpen = false;
        uiState.colabPresetImportText = '';
        showToast(tr('toastColabPresetsImported', { added: res.addedCount ?? 0, updated: res.updatedCount ?? 0 }));
        deferOrRenderForTabs(['colab']);
      },
      { configLockedAction: true },
    );
  });
  byId('colab-preset-task-prompt')?.addEventListener('input', (ev) => {
    if (uiState.colabPresetDraft) uiState.colabPresetDraft.taskPrompt = ev.currentTarget.value;
  });
  byId('btn-colab-preset-switch-persistent')?.addEventListener('click', () => {
    if (!uiState.colabPresetDraft) return;
    uiState.colabPresetDraft.lifecycle = 'persistent';
    render({ preserveView: true });
  });
  byId('btn-colab-preset-save')?.addEventListener('click', async (ev) => {
    if (!uiState.colabPresetDraft) return;
    const btn = ev.currentTarget;
    const d = uiState.colabPresetDraft;
    const name = String(d.name || '').trim();
    if (!name) return;
    const existing = Array.isArray(uiState.data?.config?.colabMonitor?.presets)
      ? [...uiState.data.config.colabMonitor.presets]
      : [];
    const entry = {
      ...(d.id ? { id: d.id } : {}),
      name,
      enabled: d.enabled !== false,
      keywords: parsePresetKeywordsInput(d.keywordsText),
      accelerator: d.accelerator || 'CPU',
      highMem: Boolean(d.highMem),
      autoFallback: Boolean(d.autoFallback),
      fallbackChain: Array.isArray(d.fallbackChain) ? d.fallbackChain : [],
      fallbackPolicy: normalizeUiFallbackPolicy(d.fallbackPolicy),
      lifecycle: d.lifecycle === 'ephemeral' ? 'ephemeral' : 'persistent',
      sessionName: String(d.sessionName || '').trim(),
      confirmBeforeStart: d.confirmBeforeStart !== false,
      confirmSavePathBeforeRun: d.confirmSavePathBeforeRun !== false,
      autoSaveEveryRound: d.autoSaveEveryRound !== false,
      outputMode: d.outputMode || 'drive_resumable',
      driveFolderId: String(d.driveFolderId || '').trim(),
      localOutputDir: String(d.localOutputDir || '').trim(),
      taskPrompt: String(d.taskPrompt || '').trim(),
    };
    const nextPresets =
      uiState.colabPresetEditingId && uiState.colabPresetEditingId !== '__new__'
        ? existing.map((p) => (p.id === uiState.colabPresetEditingId ? entry : p))
        : [...existing, entry];
    await runMutation(
      btn,
      async (epoch) => {
        const res = await callTool('app_save_colab_monitor', { presets: nextPresets });
        if (epoch !== uiState.stateEpoch) return;
        if (res.config) uiState.data.config = res.config;
        uiState.colabPresetEditingId = null;
        uiState.colabPresetDraft = null;
        showToast(tr('toastColabPresetSaved'));
        deferOrRenderForTabs(['colab']);
      },
      { configLockedAction: true },
    );
  });
  panelRoot.querySelectorAll('[data-colab-preset-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.colabPresetEdit || '';
      const found = (uiState.data?.config?.colabMonitor?.presets || []).find((p) => p.id === id);
      if (!found) return;
      uiState.colabPresetEditingId = found.id;
      uiState.colabPresetDraft = {
        ...found,
        fallbackChain: Array.isArray(found.fallbackChain)
          ? found.fallbackChain.map((tier) => (tier && typeof tier === 'object' ? { ...tier } : tier))
          : [],
        fallbackPolicy: normalizeUiFallbackPolicy(found.fallbackPolicy),
        keywordsText: Array.isArray(found.keywords) ? found.keywords.join(', ') : '',
      };
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-preset-toggle]').forEach((chk) => {
    chk.addEventListener('change', async () => {
      const id = chk.dataset.colabPresetToggle || '';
      const enabled = Boolean(chk.checked);
      const existing = Array.isArray(uiState.data?.config?.colabMonitor?.presets)
        ? uiState.data.config.colabMonitor.presets
        : [];
      const nextPresets = existing.map((p) => (p.id === id ? { ...p, enabled } : p));
      let applied = false;
      const ok = await runMutation(
        chk,
        async (epoch) => {
          const res = await callTool('app_save_colab_monitor', { presets: nextPresets });
          if (epoch !== uiState.stateEpoch) return;
          if (res?.ok === false) throw new Error(res.error || tr('actionFailed'));
          applied = true;
          if (res.config) uiState.data.config = res.config;
          showToast(tr('toastColabPresetSaved'));
          deferOrRenderForTabs(['colab']);
        },
        { configLockedAction: true },
      );
      if ((!ok || !applied) && chk.isConnected) {
        chk.checked = !enabled;
      }
    });
  });
  panelRoot.querySelectorAll('[data-colab-preset-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.colabPresetDel || '';
      const existing = Array.isArray(uiState.data?.config?.colabMonitor?.presets)
        ? uiState.data.config.colabMonitor.presets
        : [];
      const nextPresets = existing.filter((p) => p.id !== id);
      await runMutation(
        btn,
        async (epoch) => {
          const res = await callTool('app_save_colab_monitor', { presets: nextPresets });
          if (epoch !== uiState.stateEpoch) return;
          if (res.config) uiState.data.config = res.config;
          if (uiState.colabPresetEditingId === id) {
            uiState.colabPresetEditingId = null;
            uiState.colabPresetDraft = null;
          }
          showToast(tr('toastColabPresetDeleted'));
          deferOrRenderForTabs(['colab']);
        },
        { configLockedAction: true },
      );
    });
  });
  panelRoot.querySelectorAll('[data-colab-upload-drive]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const remotePath = btn.dataset.colabUploadDrive || '';
      if (!remotePath || uiState.colabDriveUploadingPath || !uiState.colabFilesSession) return;
      uiState.colabDriveUploadingPath = remotePath;
      render({ preserveView: true });
      try {
        const res = await callTool('app_colab_upload_to_drive', {
          session: uiState.colabFilesSession,
          remotePath,
        });
        if (res?.ok === false) throw new Error(res.error || tr('actionFailed'));
        if (res.config) uiState.data.config = res.config;
        showToast(tr('toastColabDriveUploaded', { name: res.name || remotePath }));
      } catch (e) {
        showToast(translateServerMessage(uiState.lang, e?.message) || tr('actionFailed'));
      } finally {
        uiState.colabDriveUploadingPath = null;
        if (uiState.tab === 'colab') render({ preserveView: true });
      }
    });
  });
  byId('btn-refresh-colab-tab')?.addEventListener('click', () => {
    if (uiState.colabOverviewLoading || uiState.colabQuotaLoading) return;
    if (getRefreshCooldownMs('colab') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    void fetchColabOverview({ forceRefresh: true, silent: false });
    void fetchColabDriveStatus({ silent: true });
  });
  byId('btn-colab-logout')?.addEventListener('click', () => {
    uiState.confirmLogoutColab = true;
    render({ preserveView: true });
  });
  byId('btn-colab-logout-cancel')?.addEventListener('click', () => {
    uiState.confirmLogoutColab = false;
    render({ preserveView: true });
  });
  byId('btn-colab-logout-confirm')?.addEventListener('click', async () => {
    uiState.confirmLogoutColab = false;
    uiState.colabActionBusy = 'logout';
    render({ preserveView: true });
    try {
      const res = await callTool('app_colab_logout', {});
      if (res?.ok === false) throw new Error(res.error || tr('actionFailed'));
      uiState.data.colabQuota = res?.colabQuota ?? null;
      clearColabSignedInState({
        error: res?.colabQuota?.error || '',
        errorCode: res?.colabQuota?.errorCode || '',
      });
      showToast(tr('toastColabLoggedOut'));
      if (isColabAwaitingAuth()) {
        armColabAuthWatch();
      }
    } catch (e) {
      showToast(e?.message || tr('actionFailed'));
    } finally {
      uiState.colabActionBusy = null;
      deferOrRenderForTabs(['colab', 'quotas']);
    }
  });
  byId('colab-new-session')?.addEventListener('input', (ev) => {
    uiState.colabCreateDraft.session = ev.currentTarget.value;
  });
  byId('colab-new-acc')?.addEventListener('change', (ev) => {
    uiState.colabCreateDraft.accelerator = ev.currentTarget.value;
    if (!COLAB_HIGH_MEM_SET.has(String(ev.currentTarget.value || '').toUpperCase())) {
      uiState.colabCreateDraft.highMem = false;
    }
    render({ preserveView: true });
  });
  byId('colab-new-high-mem')?.addEventListener('change', (ev) => {
    uiState.colabCreateDraft.highMem = Boolean(ev.currentTarget.checked);
  });
  byId('colab-new-auto-fallback')?.addEventListener('change', (ev) => {
    uiState.colabCreateDraft.autoFallback = Boolean(ev.currentTarget.checked);
    render({ preserveView: true });
  });
  byId('btn-colab-create-cancel')?.addEventListener('click', async () => {
    try {
      await callTool('app_colab_cancel_create', {});
      showToast(tr('toastColabCreateCancelled'));
    } catch (e) {
      showToast(e?.message || tr('actionFailed'));
    }
  });
  byId('btn-colab-create')?.addEventListener('click', async () => {
    if (!uiState.data?.colabQuota?.ok || uiState.colabCreating || uiState.colabActionBusy) return;
    const { session, accelerator, highMem, autoFallback, fallbackChain, fallbackPolicy } = uiState.colabCreateDraft;
    const safePolicy = normalizeUiFallbackPolicy(fallbackPolicy);
    uiState.colabCreating = true;
    uiState.colabCreateProgress = {
      phase: 'attempting',
      accelerator,
      highMem: Boolean(highMem),
      attempt: 1,
      maxAttempts: safePolicy.mode === 'duration' ? 5 : safePolicy.maxAttempts,
    };
    if (uiState.colabCreatePollTimer) {
      clearInterval(uiState.colabCreatePollTimer);
      uiState.colabCreatePollTimer = null;
    }
    uiState.colabCreatePollTimer = setInterval(() => {
      if (!uiState.colabCreating || !panelRoot?.isConnected) return;
      void callTool('app_colab_create_status', {})
        .then((st) => {
          if (!uiState.colabCreating || !panelRoot?.isConnected || !st?.progress) return;
          uiState.colabCreateProgress = st.progress;
          const progEl = panelRoot.querySelector('[data-colab-create-progress]');
          if (progEl) progEl.textContent = formatColabCreateProgress(st.progress);
        })
        .catch(() => {});
    }, 1500);
    render({ preserveView: true });
    try {
      const res = await callTool('app_colab_create_runtime', {
        session,
        accelerator,
        highMem,
        autoFallback: Boolean(autoFallback),
        fallbackChain: autoFallback && Array.isArray(fallbackChain) ? fallbackChain : [],
        fallbackPolicy: autoFallback ? safePolicy : undefined,
      });
      if (res?.ok === false) throw new Error(res.error || tr('actionFailed'));
      if (Array.isArray(res.sessions)) reconcileColabActiveSessions(res.sessions);
      if ('colabQuota' in res) uiState.data.colabQuota = res.colabQuota;
      uiState.colabSessionsOk = Boolean(res.sessionsOk ?? true);
      uiState.colabCreateDraft.session = '';
      if (res.fellBack && res.selectedAccelerator) {
        const toLabel = `${res.selectedAccelerator}${res.selectedHighMem ? ' High-RAM' : ''}`;
        showToast(tr('toastColabRuntimeFallback', { from: accelerator, to: toLabel }));
      } else {
        showToast(tr('toastColabRuntimeCreated'));
      }
    } catch (e) {
      showToast(translateServerMessage(uiState.lang, e?.message) || tr('actionFailed'));
    } finally {
      if (uiState.colabCreatePollTimer) {
        clearInterval(uiState.colabCreatePollTimer);
        uiState.colabCreatePollTimer = null;
      }
      uiState.colabCreating = false;
      uiState.colabCreateProgress = null;
      if (uiState.tab === 'colab') render({ preserveView: true });
    }
  });
  byId('btn-colab-stop-all')?.addEventListener('click', () => {
    uiState.confirmStopAllColab = true;
    render({ preserveView: true });
  });
  byId('btn-colab-stop-all-cancel')?.addEventListener('click', () => {
    uiState.confirmStopAllColab = false;
    render({ preserveView: true });
  });
  byId('btn-colab-stop-all-confirm')?.addEventListener('click', async () => {
    uiState.confirmStopAllColab = false;
    uiState.colabActionBusy = 'stop-all';
    render({ preserveView: true });
    try {
      const res = await callTool('app_colab_stop_runtime', { all: true });
      if (res?.ok === false) throw new Error(res.error || tr('actionFailed'));
      if (Array.isArray(res.sessions)) reconcileColabActiveSessions(res.sessions);
      if ('colabQuota' in res) uiState.data.colabQuota = res.colabQuota;
      showToast(tr('toastColabRuntimeStopped'));
    } catch (e) {
      showToast(e?.message || tr('actionFailed'));
    } finally {
      uiState.colabActionBusy = null;
      if (uiState.tab === 'colab') render({ preserveView: true });
    }
  });
  panelRoot.querySelectorAll('[data-colab-stop]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.colabStop || null;
      uiState.confirmStopColabTarget = target;
      const sess = (uiState.colabSessions || []).find((s) => (s.isOrphan ? s.endpoint : s.name) === target);
      if (sess && !sess.isOrphan && sess.name) {
        uiState.colabStopInspectingTarget = target;
        render({ preserveView: true });
        const epoch = uiState.stateEpoch;
        void callTool('app_colab_inspect_before_stop', { session: sess.name })
          .then((res) => {
            if (epoch !== uiState.stateEpoch) return;
            uiState.colabStopInspectByTarget[target] = res;
          })
          .catch(() => {})
          .finally(() => {
            if (uiState.colabStopInspectingTarget === target) {
              uiState.colabStopInspectingTarget = null;
            }
            if (uiState.tab === 'colab') render({ preserveView: true });
          });
        return;
      }
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-stop-cancel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.confirmStopColabTarget = null;
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-stop-confirm]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = btn.dataset.colabStopConfirm || '';
      uiState.confirmStopColabTarget = null;
      if (!target) return;
      uiState.colabActionBusy = `stop:${target}`;
      render({ preserveView: true });
      try {
        const res = await callTool('app_colab_stop_runtime', { target });
        if (res?.ok === false) throw new Error(res.error || tr('actionFailed'));
        if (Array.isArray(res.sessions)) reconcileColabActiveSessions(res.sessions);
        if ('colabQuota' in res) uiState.data.colabQuota = res.colabQuota;
        showToast(tr('toastColabRuntimeStopped'));
      } catch (e) {
        showToast(e?.message || tr('actionFailed'));
      } finally {
        uiState.colabActionBusy = null;
        if (uiState.tab === 'colab') render({ preserveView: true });
      }
    });
  });
  panelRoot.querySelectorAll('[data-colab-restart]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const session = btn.dataset.colabRestart || '';
      if (!session || uiState.colabActionBusy) return;
      uiState.colabActionBusy = `restart:${session}`;
      render({ preserveView: true });
      try {
        const res = await callTool('app_colab_restart_kernel', { session });
        if (res?.ok === false) throw new Error(res.error || tr('actionFailed'));
        showToast(tr('toastColabKernelRestarted'));
      } catch (e) {
        showToast(e?.message || tr('actionFailed'));
      } finally {
        uiState.colabActionBusy = null;
        if (uiState.tab === 'colab') render({ preserveView: true });
      }
    });
  });
  panelRoot.querySelectorAll('[data-colab-url]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const session = btn.dataset.colabUrl || '';
      const endpoint = btn.dataset.colabEndpoint || '';
      try {
        const res = await callTool('app_colab_runtime_url', { session, endpoint });
        if (res?.ok === false || !res?.url) throw new Error(res?.error || tr('actionFailed'));
        void openExternalUrl(res.url);
      } catch (e) {
        showToast(e?.message || tr('actionFailed'));
      }
    });
  });
  byId('colab-exec-session')?.addEventListener('change', (ev) => {
    uiState.colabExecSession = ev.currentTarget.value;
  });
  byId('colab-exec-timeout')?.addEventListener('change', (ev) => {
    uiState.colabExecTimeoutSec = Number(ev.currentTarget.value) || 120;
  });
  byId('colab-exec-code')?.addEventListener('input', (ev) => {
    uiState.colabExecCode = ev.currentTarget.value;
  });
  byId('btn-colab-exec-run')?.addEventListener('click', async () => {
    const session = byId('colab-exec-session')?.value || uiState.colabExecSession;
    const code = byId('colab-exec-code')?.value ?? uiState.colabExecCode;
    const timeoutSec = Number(byId('colab-exec-timeout')?.value) || uiState.colabExecTimeoutSec || 120;
    uiState.colabExecSession = session;
    uiState.colabExecCode = code;
    uiState.colabExecTimeoutSec = timeoutSec;
    if (!session || !code.trim()) return;
    uiState.colabExecRunning = true;
    uiState.colabExecResult = null;
    render({ preserveView: true });
    try {
      const res = await callTool('app_colab_exec', { session, code, timeoutSec });
      uiState.colabExecResult = res;
    } catch (e) {
      uiState.colabExecResult = { ok: false, stdout: '', stderr: '', error: e?.message || tr('actionFailed'), exitCode: null, durationMs: 0 };
    } finally {
      uiState.colabExecRunning = false;
      if (uiState.tab === 'colab') render({ preserveView: true });
    }
  });
  byId('btn-colab-exec-cancel')?.addEventListener('click', async () => {
    try {
      await callTool('app_colab_exec_cancel', {});
    } catch {
      // ignore cancel failures
    }
  });
  byId('colab-files-session')?.addEventListener('change', (ev) => {
    uiState.colabFilesSession = ev.currentTarget.value;
    void fetchColabFiles(uiState.colabFilesSession, uiState.colabFilesPath, { silent: false });
  });
  byId('btn-colab-files-refresh')?.addEventListener('click', () => {
    const pathVal = byId('colab-files-path')?.value || uiState.colabFilesPath || '/content';
    const sessVal = byId('colab-files-session')?.value || uiState.colabFilesSession;
    void fetchColabFiles(sessVal, pathVal, { silent: false });
  });
  byId('btn-colab-files-up')?.addEventListener('click', () => {
    const cur = String(byId('colab-files-path')?.value || uiState.colabFilesPath || '/content')
      .trim()
      .replace(/\\/gu, '/')
      .replace(/\/+$/u, '');
    const parent = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) || '/' : '/';
    const sessVal = byId('colab-files-session')?.value || uiState.colabFilesSession;
    void fetchColabFiles(sessVal, parent, { silent: false });
  });
  panelRoot.querySelectorAll('[data-colab-open-dir]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextPath = btn.dataset.colabOpenDir || '/content';
      void fetchColabFiles(uiState.colabFilesSession, nextPath, { silent: false });
    });
  });
  panelRoot.querySelectorAll('[data-colab-copy-path]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = btn.dataset.colabCopyPath || '';
      if (!p) return;
      const ok = await copyTextToClipboard(p);
      showToast(ok ? tr('toastColabPathCopied') : selectCopyShortcutToast());
    });
  });
  panelRoot.querySelectorAll('[data-colab-rm]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.confirmDeleteColabPath = btn.dataset.colabRm || null;
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-rm-cancel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.confirmDeleteColabPath = null;
      render({ preserveView: true });
    });
  });
  panelRoot.querySelectorAll('[data-colab-rm-confirm]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const path = btn.dataset.colabRmConfirm || '';
      uiState.confirmDeleteColabPath = null;
      if (!path) return;
      uiState.colabActionBusy = `rm:${path}`;
      render({ preserveView: true });
      try {
        const res = await callTool('app_colab_rm', { session: uiState.colabFilesSession, path });
        if (res?.ok === false) throw new Error(res.error || tr('actionFailed'));
        showToast(tr('toastColabFileDeleted'));
        void fetchColabFiles(uiState.colabFilesSession, uiState.colabFilesPath, { silent: true });
      } catch (e) {
        showToast(e?.message || tr('actionFailed'));
      } finally {
        uiState.colabActionBusy = null;
        if (uiState.tab === 'colab') render({ preserveView: true });
      }
    });
  });
  byId('btn-open-colab-billing')?.addEventListener('click', () => {
    void openExternalUrl('https://colab.research.google.com/signup');
  });
  }

  return { renderColabTab, bindColabTabEvents };
}
