/**
 * Shared stateful host service backing Model Scheduler adapters.
 * Consolidates config store lifecycle, quota caches, Colab operations, CLI management,
 * model discovery, key testing, backups, diagnostics, and authenticated admin RPC dispatch.
 *
 * Platform-specific behavior (release checkers, extra quotas, workflow gating, live LLM
 * discovery, and skill sync hooks) is supplied by thin adapter subclasses.
 */

import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { AgyQuotaCache, evaluateAgyQuotaGate } from './agy-quota.mjs';
import { DEFAULT_BALANCE_TTL_SEC, ProviderBalanceCache, queryPackyTokenUsage } from './balance.mjs';
import { fetchHttpModels, verifyAuthenticatedKeyEndpoint } from './catalog.mjs';
import { CLI_SPECS, CliManager, locateBrewBinary, validateConfiguredCliPath } from './cli-manager.mjs';
import { AdcDriveStatusCache, getAdcDriveStatus, uploadColabFileDirectToDrive } from './colab-drive.mjs';
import { buildColabTraceRecord, buildPolicyTraceRecord } from './shared/trace-metrics.mjs';
import {
  ColabIdleTracker,
  ColabOverviewCache,
  createColabRuntime,
  deleteColabFile,
  execColabCode,
  getColabRuntimeUrl,
  getColabSessionCreatedAt,
  getColabWhoami,
  inspectColabRuntimeBeforeStop,
  listColabFiles,
  listColabSessions,
  logoutColab,
  restartColabKernel,
  stopColabRuntime,
} from './colab-ops.mjs';
import {
  ColabQuotaCache,
  DEFAULT_COLAB_QUOTA_TTL_SEC,
  fetchColabUsageFromCli,
} from './colab-quota.mjs';
import { buildDiagnosticsReport } from './diagnostics.mjs';
import { classifyFailure } from './failures.mjs';
import { PluginLogger } from './logger.mjs';
import {
  DEFAULT_OPENCODE_QUOTA_TTL_SEC,
  fetchOpencodeGoUsage,
  OpencodeModelEffortsCache,
  OpencodeQuotaCache,
} from './opencode-quota.mjs';
import {
  buildUnifiedPackyGroupModelsUpdate,
  syncAfterKeysAdded,
  syncPackyConsoleGroups,
} from './key-sync.mjs';
import {
  extractPackyCatalogSummary,
  fetchPackyPricingCatalog,
  getKeyEffectivePackyGroups,
  getPackyGroupCompliance,
  isPackyCodeProvider,
  isUnifiedPackyProvider,
  PACKYCODE_CONSOLE_URL,
  PACKYCODE_DOCS_URL,
  PACKYCODE_ENDPOINTS,
  PACKYCODE_MONITOR_URL,
  PACKYCODE_PRICING_PAGE_URL,
} from './packycode.mjs';
import { findProviderTemplate, WIRE_API_OPTIONS } from './provider-templates.mjs';
import { safeShortMessage, sliceUtf16Safe } from './redactor.mjs';
import { ModelRouter } from './router.mjs';
import {
  buildStage1PromptBlock,
  buildStage2DetailPlanPrompt,
  buildStage3ImplementPrompt,
  getActiveStagePrompt,
  summarizeStagePrompts,
} from './stage-prompts.mjs';
import {
  buildScenarioPresetsIndexBlock,
  buildScenarioStage1PromptBlock,
  evaluateScenarioPresetCompatibility,
  findScenarioPresetById,
  resolveStagePromptForRun,
  summarizeScenarioPresets,
} from './scenario-presets.mjs';
import { fetchAgyModelsFromCli, fetchAgyUsageFromCli, sweepStaleAgyTmp } from './runners/agy-runner.mjs';
import { killAllActiveChildren } from './runners/base.mjs';
import { sweepStaleClaudeTmp } from './runners/claude-runner.mjs';
import { fetchCodexModelsFromCli, sweepStaleCodexTmp } from './runners/codex-runner.mjs';
import { sweepStaleDshTmp } from './runners/dsh-runner.mjs';
import { fetchOpencodeModelsFromCli } from './runners/opencode-runner.mjs';
import { fetchPiModelsFromCli, sweepStalePiTmp } from './runners/pi-runner.mjs';

export const MAX_TOOL_OUTPUT_BYTES = 512 * 1024;
export const CONFIG_LOCKED_WHILE_RUNNING_MSG =
  '当前有任务运行中，暂不可修改相关配置，请等待任务完成或先中止任务';

export const BASE_CONFIG_WRITE_LOCKED_ENDPOINTS = Object.freeze([
  'app_save_routing',
  'app_add_provider',
  'app_save_provider',
  'app_delete_provider',
  'app_save_balance_auth',
  'app_manage_keys',
  'app_import_config',
  'app_cli_set_path',
  'app_cli_set_homebrew',
  'app_cli_install',
  'app_cli_uninstall',
  'app_save_colab_monitor',
  'app_import_colab_presets',
]);

export function truncateUtf8Safe(text, maxBytes = MAX_TOOL_OUTPUT_BYTES) {
  const s = String(text ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return { text: s, truncated: false };
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = sliceUtf16Safe(s, mid);
    if (Buffer.byteLength(slice, 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return { text: sliceUtf16Safe(s, lo), truncated: true };
}

export function isValidWorkspacePath(raw, platform = process.platform) {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/u.test(trimmed)) return false;
  if (/^\\\\|^\/\//u.test(trimmed)) return false;
  return platform === 'win32'
    ? /^[a-zA-Z]:[\\/]/u.test(trimmed)
    : trimmed.startsWith('/');
}

function isHomebrewAvailableOnHost() {
  return process.platform === 'darwin' && Boolean(locateBrewBinary(process.env));
}

export function formatCompletedRunResult(res, { includeHeader = false } = {}) {
  const rawOutput = String(res?.output ?? '');
  const ok = Boolean(res?.ok);
  const mode = String(res?.mode || 'serial');
  const stage = String(res?.stage || '');
  const newlyChanged = Array.isArray(res?.git?.newlyChangedFiles)
    ? res.git.newlyChangedFiles
    : Array.isArray(res?.changedFiles)
      ? res.changedFiles
      : [];
  const outOfScope = Array.isArray(res?.git?.outOfScopeChangedFiles)
    ? res.git.outOfScopeChangedFiles
    : Array.isArray(res?.outOfScopeChangedFiles)
      ? res.outOfScopeChangedFiles
      : [];
  const ambiguousSibling = Array.isArray(res?.git?.ambiguousSiblingChangedFiles)
    ? res.git.ambiguousSiblingChangedFiles
    : [];
  const gitTruncated = Boolean(res?.git?.truncated);
  const preExistingFileCount = Array.isArray(res?.git?.preExistingFiles)
    ? res.git.preExistingFiles.length
    : 0;
  const persistenceWarnings = Array.isArray(res?.persistenceWarnings)
    ? res.persistenceWarnings
    : [];
  const modelTruncated = Boolean(res?.outputTruncated || res?.finishReason === 'length');
  const fallbackFromMode = String(res?.fallbackFromMode || '');
  const candidates = Array.isArray(res?.candidates)
    ? res.candidates.map((c, idx) => ({
        id: String(c?.id || String.fromCharCode(65 + idx)),
        label: String(c?.label || ''),
        providerId: String(c?.providerId || ''),
        model: String(c?.model || ''),
        runnerId: String(c?.runnerId || c?.runner || ''),
        durationMs: Number(c?.durationMs || 0),
        truncated: Boolean(c?.truncated),
      }))
    : [];
  const attemptTrace = Array.isArray(res?.attempts)
    ? res.attempts
        .map((a) => `${a.providerId}/${a.model || 'default'} (${a.runnerId || a.runner || 'auto'}): ${a.failureKind || a.outcome}`)
        .join(' -> ')
    : '';

  const errText = String(res?.error || '');
  const presetInfo = res?.preset && typeof res.preset === 'object' ? res.preset : null;
  const presetTag = presetInfo
    ? `preset=${presetInfo.name || presetInfo.id}${presetInfo.fallbackApplied ? '(fallback)' : ''}`
    : '';
  const headerLines = [];
  if (includeHeader || !ok) {
    const header = [
      `[Model Scheduler ${stage === 'plan' ? 'Stage 2 Detail Plan' : 'Stage 3 Implementation'}]`,
      `status=${String(res?.status || (ok ? 'succeeded' : 'failed'))} runId=${String(res?.runId || '')} mode=${mode} durationMs=${Number(res?.durationMs || 0)}`,
      presetTag,
      res?.winnerLabel ? `winner=${res.winnerLabel}${res.winnerModel ? ` (${res.winnerModel})` : ''}` : '',
      newlyChanged.length > 0 ? `changedFiles=${newlyChanged.length}` : '',
      outOfScope.length > 0
        ? `outOfScope=${outOfScope.length} (${outOfScope.slice(0, 10).join(', ')}${outOfScope.length > 10 ? ', ...' : ''})`
        : '',
      ambiguousSibling.length > 0
        ? `ambiguousSibling=${ambiguousSibling.length} (${ambiguousSibling.slice(0, 10).join(', ')}${ambiguousSibling.length > 10 ? ', ...' : ''})`
        : '',
      gitTruncated ? 'gitTruncated=true' : '',
      modelTruncated ? '[TRUNCATED]' : '',
    ]
      .filter(Boolean)
      .join(' | ');
    headerLines.push(header);
  } else if (presetInfo && presetInfo.fallbackApplied) {
    headerLines.push(
      `[Scenario Preset "${presetInfo.name || presetInfo.id}" fallback: ${(presetInfo.fallbackReasons || []).join('; ') || 'fell back to global queue'}]`,
    );
  }
  if (ok && stage === 'plan' && mode === 'ensemble' && candidates.length >= 2) {
    const cNames = candidates.map((c) => `Candidate ${c.id}`);
    const comparePhrase =
      cNames.length === 2
        ? `${cNames[0]} and ${cNames[1]}`
        : `${cNames.slice(0, -1).join(', ')}, and ${cNames[cNames.length - 1]}`;
    headerLines.push(
      `[Stage 2 Ensemble (Best-of-${candidates.length}) Succeeded: ${candidates.map((c) => `${c.id}=${c.providerId}/${c.model}${c.truncated ? '[TRUNCATED]' : ''}`).join(', ')}] Compare ${comparePhrase} critically, verify any discrepancies against the workspace, and synthesize the strongest exact specification before proceeding to Stage 3.`,
    );
  } else if (ok && stage === 'plan' && mode === 'race' && res?.winnerLabel) {
    const raceTitle = fallbackFromMode === 'race' ? 'Stage 2 Race Serial Fallback' : 'Stage 2 Race Winner';
    headerLines.push(`[${raceTitle}: ${res.winnerLabel}${res.winnerModel ? ` (${res.winnerModel})` : ''}]`);
  }
  if (!ok) {
    headerLines.push(errText || 'Task failed.');
    if (stage === 'implement' && newlyChanged.length > 0) {
      headerLines.push(
        `Partial edits: ${newlyChanged.slice(0, 10).join(', ')}${newlyChanged.length > 10 ? ` ... (+${newlyChanged.length - 10} more)` : ''}`,
      );
    }
    if (attemptTrace) headerLines.push(`Trace: ${attemptTrace}`);
  }
  const prefix = headerLines.length > 0 ? `${headerLines.join('\n')}\n\n` : '';
  const reserveBytes = Buffer.byteLength(prefix, 'utf8') + 128;
  const maxBodyBytes = Math.max(4096, 512 * 1024 - reserveBytes);
  const { text: safeOutput, truncated } = truncateUtf8Safe(rawOutput, maxBodyBytes);
  const truncSuffix = truncated ? '\n\n[Output truncated to fit 512 KiB tool response limit.]' : '';

  const meta = {
    ok,
    status: String(res?.status || (ok ? 'succeeded' : 'failed')),
    runId: String(res?.runId || ''),
    stage,
    mode,
    winnerLabel: String(res?.winnerLabel || ''),
    winnerModel: String(res?.winnerModel || ''),
    winnerProviderId: String(res?.winnerProviderId || ''),
    durationMs: Number(res?.durationMs || 0),
    attemptedCount: Number(res?.attemptedCount || (Array.isArray(res?.attempts) ? res.attempts.length : 0)),
    changedFiles: newlyChanged.slice(0, 50),
    outOfScopeChangedFiles: outOfScope.slice(0, 50),
    outOfScopeCount: outOfScope.length,
    ...(ambiguousSibling.length > 0 ? { ambiguousSiblingChangedFiles: ambiguousSibling.slice(0, 50) } : {}),
    ...(gitTruncated ? { gitTruncated: true } : {}),
    ...(preExistingFileCount > 0 ? { preExistingFileCount } : {}),
    ...(persistenceWarnings.length > 0 ? { persistenceWarnings: persistenceWarnings.slice(0, 10) } : {}),
    ...(candidates.length > 0 ? { candidates } : {}),
    ...(presetInfo ? { preset: presetInfo } : {}),
    ...(res?.finishReason ? { finishReason: String(res.finishReason) } : {}),
    ...(fallbackFromMode ? { fallbackFromMode } : {}),
    outputTruncated: Boolean(truncated || modelTruncated),
    error: errText,
    usage: res?.usage || null,
  };

  if (includeHeader || !ok || headerLines.length > 0) {
    const finalHeader = truncated && includeHeader ? prefix.replace('\n\n', ' | outputTruncated=true\n\n') : prefix;
    return {
      text: `${finalHeader}${safeOutput}${truncSuffix}`.trimEnd(),
      meta,
      output: safeOutput,
    };
  }
  if (safeOutput) return { text: `${safeOutput}${truncSuffix}`, meta };
  const summary = ok
    ? `Run ${meta.runId} succeeded (${meta.winnerLabel || meta.stage}).`
    : `Run ${meta.runId} failed: ${errText || 'unknown error'}`;
  return { text: summary, meta };
}

export class ModelSchedulerHostService {
  constructor({
    dataDir = '',
    hostProfile = 'cli',
    env = process.env,
    logger: hostLogger = null,
    fetchImpl = fetch,
    storeModule,
    triggersModule,
    providerTemplates = [],
    pluginVersion = '0.0.0',
    pollToolName = 'poll_scheduler_run',
    planToolName = 'run_detail_plan',
    implToolName = 'run_code_implement',
    summaryToolName = 'get_routing_summary',
    includeStageHeader = false,
    initLogLabel = 'Model Scheduler initialized',
    writeLockedEndpoints = BASE_CONFIG_WRITE_LOCKED_ENDPOINTS,
  } = {}) {
    if (!storeModule?.resolveHostDataSurface || !storeModule?.SchedulerStore) {
      throw new Error('ModelSchedulerHostService requires storeModule');
    }
    if (!triggersModule?.getActiveTriggerPhrases) {
      throw new Error('ModelSchedulerHostService requires triggersModule');
    }
    this._storeModule = storeModule;
    this._triggersModule = triggersModule;
    this._providerTemplates = providerTemplates;
    this._pollToolName = pollToolName;
    this._planToolName = planToolName;
    this._implToolName = implToolName;
    this._summaryToolName = summaryToolName;
    this._includeStageHeader = Boolean(includeStageHeader);
    this._initLogLabel = initLogLabel;
    this._writeLockedEndpoints = new Set(writeLockedEndpoints);

    const resolved = storeModule.resolveHostDataSurface(dataDir, { env, hostProfile });
    this.dataDir = resolved.canonicalDataDir;
    this.hostProfile = resolved.hostSurface;
    this.pluginVersion = pluginVersion;
    this.env = env;
    this.hostLogger = hostLogger;
    this.fetchImpl = fetchImpl;
    this.isNested = Number(env?.MODEL_SCHEDULER_DEPTH || 0) >= 1;
    this.store = new storeModule.SchedulerStore(this.dataDir, { hostSurface: this.hostProfile });
    this.logger = null;
    this.cliManager = null;
    this.agyQuotaCache = null;
    this.opencodeQuotaCache = null;
    this.colabQuotaCache = null;
    this.colabOverviewCache = null;
    this.colabIdleTracker = new ColabIdleTracker();
    this.adcDriveStatusCache = new AdcDriveStatusCache(getAdcDriveStatus);
    this.opencodeEffortsCache = new OpencodeModelEffortsCache({ fetchImpl });
    this.providerBalanceCache = null;
    this.releaseChecker = null;
    this.router = null;
    this._packyCatalog = null;
    this._packyCatalogAtMs = 0;
    this._colabExecController = null;
    this._colabCreateController = null;
    this._colabCreateProgress = null;
    this._startupDetectPromise = null;
    this._triggerListeners = new Set();
    this._configListeners = new Set();
    this._initialized = false;
    this._initPromise = null;
    this._shuttingDown = false;
    this._shutdownPromise = null;
  }

  // ---- Subclass Extension Hooks ----

  _createReleaseChecker() {
    return null;
  }

  _initAdapterCaches() {}

  _onImportConfigReset() {}

  _getExtraStateFields() {
    return {};
  }

  _getRoutingSummaryExtras() {
    return { extraData: {}, modeLine: '', extraLines: [] };
  }

  _checkStageRunAllowed() {
    return null;
  }

  _getUpdaterStatus() {
    return this.releaseChecker?.getStatus?.(this.store.config?.updater?.repo || '') || null;
  }

  async _checkUpdate(repoOverride = '') {
    const channel = this.store.config?.updater?.channel === 'prerelease' ? 'prerelease' : 'stable';
    return this.releaseChecker?.check?.(repoOverride || this.store.config?.updater?.repo || '', { channel }) || null;
  }

  _onAfterSaveRouting() {}

  _onTriggersChangedExtra() {}

  async _handleAdapterEndpoint() {
    return undefined;
  }

  async _fetchAdapterCliModels() {
    return null;
  }

  // ---- Event Listeners ----

  onTriggersChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    this._triggerListeners.add(listener);
    return () => this._triggerListeners.delete(listener);
  }

  onConfigChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    this._configListeners.add(listener);
    return () => this._configListeners.delete(listener);
  }

  _emitTriggersChanged() {
    this._onTriggersChangedExtra();
    for (const fn of this._triggerListeners) {
      try {
        fn(this.store.getConfig());
      } catch {
        // isolate listener failures
      }
    }
  }

  _emitConfigChanged() {
    for (const fn of this._configListeners) {
      try {
        fn(this.store.getConfig());
      } catch {
        // isolate listener failures
      }
    }
  }

  // ---- Internal Helpers ----

  _getEffectiveBaseUrl(provider) {
    return this._storeModule.getEffectiveBaseUrl(provider);
  }

  _getOwnProvider(providerId) {
    return typeof providerId === 'string' && Object.hasOwn(this.store.config.providers, providerId)
      ? this.store.config.providers[providerId]
      : null;
  }

  _getColabAuthMode() {
    return this.store.config.colabMonitor?.authMode === 'adc' ? 'adc' : 'oauth2';
  }

  _pickUsableKeySecret(providerId) {
    const healthy = this.store.selectCandidateKeys(providerId, Date.now(), { advanceCursor: false })[0]?.secret;
    if (healthy) return healthy;
    const pool = Object.hasOwn(this.store.secrets.keys, providerId) ? this.store.secrets.keys[providerId] || [] : [];
    return pool.find((k) => k && k.enabled !== false && k.status !== 'invalid' && k.secret)?.secret || '';
  }

  _resolveOpencodeApiKey() {
    const ocProviders = Object.values(this.store.config.providers).filter((p) => p && p.cli === 'opencode' && p.enabled);
    for (const p of ocProviders) {
      const k = this._pickUsableKeySecret(p.id);
      if (k) return k;
    }
    return '';
  }

  _syncLoggerFromStore() {
    if (!this.logger) return;
    const next = this.store.config?.logging;
    if (!next || typeof next !== 'object') return;
    const cur = this.logger.config;
    if (
      cur.enabled !== (next.enabled !== false) ||
      cur.level !== next.level ||
      cur.retentionHours !== next.retentionHours ||
      String(cur.dir || '') !== String(next.dir || '')
    ) {
      this.logger.configure(next);
      this._logIssuesCache = null;
    }
  }

  async _safeRecordKeyOutcome(providerId, keyId, outcome) {
    try {
      await this.store.recordKeyOutcome(providerId, keyId, outcome);
    } catch (err) {
      this.logger?.warn(
        'plugin',
        'key.test.outcome_persist_failed',
        `Failed to persist key outcome: ${safeShortMessage(err?.message || String(err), this.store.getAllSecretValues())}`,
        { providerId, keyId },
      );
    }
  }

  async _fetchModelsForProvider(providerId, explicitKeySecret = '') {
    const provider = this._getOwnProvider(providerId);
    if (!provider) return { ok: false, models: [], error: `Unknown provider: ${providerId}` };

    const effBaseUrl = this._getEffectiveBaseUrl(provider);
    const packyCompliance = getPackyGroupCompliance(provider, effBaseUrl);

    let res = await this._fetchAdapterCliModels(provider, { explicitKeySecret, effBaseUrl });
    if (!res) {
      if (provider.cli === 'codex' && provider.kind === 'subscription') {
        res = await fetchCodexModelsFromCli(this.cliManager);
      } else if (provider.cli === 'agy') {
        res = await fetchAgyModelsFromCli(this.cliManager);
      } else if (provider.cli === 'opencode') {
        const keySecret = explicitKeySecret || this._pickUsableKeySecret(providerId);
        if (keySecret && effBaseUrl) {
          res = await fetchHttpModels({
            baseUrl: effBaseUrl,
            apiKey: keySecret,
            wireApi: provider.wireApi,
            providerId,
          });
        }
        if (!res || !res.ok) {
          res = await fetchOpencodeModelsFromCli(this.cliManager, keySecret);
        }
      } else if (provider.cli === 'pi' && provider.kind === 'subscription') {
        res = await fetchPiModelsFromCli(this.cliManager);
      } else if (provider.cli === 'dsh' && provider.kind === 'subscription') {
        res = {
          ok: true,
          models: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'],
          latencyMs: 0,
          source: 'builtin',
          error: '',
        };
      } else if (packyCompliance.isPacky) {
        const isUnifiedPacky = isUnifiedPackyProvider(provider, effBaseUrl);
        const pricingRes = await fetchPackyPricingCatalog();
        if (pricingRes.ok && pricingRes.payload) {
          const summary = extractPackyCatalogSummary(pricingRes.payload, {
            tokenGroup: isUnifiedPacky ? '' : packyCompliance.group || provider.tokenGroup,
            wireApi: isUnifiedPacky ? '' : provider.wireApi,
          });
          this._packyCatalog = summary;
          this._packyCatalogAtMs = Date.now();
          if (isUnifiedPacky) {
            const keyEntries = Object.hasOwn(this.store.secrets.keys, providerId)
              ? this.store.secrets.keys[providerId] || []
              : [];
            const gmUpdate = buildUnifiedPackyGroupModelsUpdate({ provider, keyEntries, summary });
            res = {
              ok: gmUpdate.fetchedModels.length > 0 || summary.models.length > 0,
              models: gmUpdate.fetchedModels,
              groupModels: gmUpdate.groupModels,
              selectedModelsUnion: gmUpdate.selectedModels,
              latencyMs: pricingRes.latencyMs || 0,
              source: 'packy-pricing',
              packyCatalog: summary,
              error:
                gmUpdate.fetchedModels.length > 0 || summary.models.length > 0
                  ? ''
                  : 'No compatible models found in PackyCode pricing catalog.',
            };
          } else {
            res = {
              ok: summary.models.length > 0,
              models: summary.models,
              latencyMs: pricingRes.latencyMs || 0,
              source: 'packy-pricing',
              packyCatalog: summary,
              error:
                summary.models.length > 0
                  ? ''
                  : `No compatible models found for group "${packyCompliance.group || 'all'}".`,
            };
          }
        }
        if ((!res || !res.ok) && !packyCompliance.skipHttpProbe && !isUnifiedPacky) {
          const pool = Object.hasOwn(this.store.secrets.keys, providerId)
            ? this.store.secrets.keys[providerId] || []
            : [];
          const keySecret = explicitKeySecret || this._pickUsableKeySecret(providerId);
          const candidateEntry = pool.find((k) => k && k.secret === keySecret) || null;
          const candidateGroups = candidateEntry ? getKeyEffectivePackyGroups(candidateEntry) : [];
          const keyCompliance = candidateEntry
            ? getPackyGroupCompliance(provider, effBaseUrl, {
                tokenGroupOverride: candidateGroups[0] || packyCompliance.group,
                autoGroups: candidateEntry.autoGroups || null,
                keyTokenGroups: candidateGroups,
              })
            : packyCompliance;
          const canHttpProbe =
            Boolean(keySecret) &&
            !keyCompliance.skipHttpProbe &&
            candidateEntry?.groupSource !== 'inferred' &&
            Boolean(provider.tokenGroup || candidateGroups.length > 0);
          if (canHttpProbe) {
            res = await fetchHttpModels({
              baseUrl: effBaseUrl,
              apiKey: keySecret,
              wireApi: provider.wireApi,
              providerId,
            });
          } else if (!res) {
            res = {
              ok: false,
              models: [],
              latencyMs: 0,
              error: pricingRes.error || 'Skipped PackyCode gateway HTTP probe for account safety.',
            };
          }
        } else if (!res) {
          res = {
            ok: false,
            models: [],
            latencyMs: 0,
            error: pricingRes.error || 'Failed to fetch PackyCode official pricing catalog.',
          };
        }
      } else {
        const keySecret = explicitKeySecret || this._pickUsableKeySecret(providerId);
        res = await fetchHttpModels({
          baseUrl: effBaseUrl,
          apiKey: keySecret,
          wireApi: provider.wireApi,
          providerId,
        });
      }
    }

    if (res.ok) {
      const uniqueModels = [
        ...new Set(
          (res.models || [])
            .map((m) => String(m ?? '').replace(/[\r\n\u0000-\u001F\u007F]+/gu, '').trim())
            .filter(Boolean),
        ),
      ];
      res = { ...res, models: uniqueModels };
      if (this.router.getActiveRunsSummary().length === 0) {
        const latestProvider = this._getOwnProvider(providerId);
        const existingSelected = Array.isArray(latestProvider?.selectedModels)
          ? latestProvider.selectedModels
          : Array.isArray(provider.selectedModels)
            ? provider.selectedModels
            : [];
        const nextSelected = res.selectedModelsUnion
          ? res.selectedModelsUnion
          : existingSelected.length > 0
            ? existingSelected
            : uniqueModels.slice(0, 8);
        try {
          await this.store.updateProvider(
            providerId,
            {
              fetchedModels: uniqueModels,
              selectedModels: nextSelected,
              ...(res.groupModels ? { groupModels: res.groupModels } : {}),
              modelsFetchedAt: new Date().toISOString(),
            },
            { preserveCooldowns: true },
          );
        } catch (updateErr) {
          res = { ...res, configWriteSkipped: true };
          this.logger?.warn(
            'plugin',
            'models.fetch.persist_failed',
            `Skipped saving fetched models for ${provider.name}: ${updateErr?.message || String(updateErr)}`,
            { providerId },
          );
        }
      } else {
        res = { ...res, configWriteSkipped: true };
      }
    }

    return res;
  }

  // ---- Lifecycle ----

  async init() {
    if (this._initialized) return;
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._runInit().catch((err) => {
      this._initPromise = null;
      throw err;
    });
    return this._initPromise;
  }

  async _runInit() {
    if (this._initialized) return;

    this.providerBalanceCache = new ProviderBalanceCache({
      cacheFilePath: join(this.dataDir, 'quota-cache.json'),
      hostSurface: this.hostProfile,
      lockFn: (fn) => this.store._withCrossProcessLock(fn),
    });
    await Promise.all([this.store.init(), this.providerBalanceCache.init()]);

    this.cliManager = new CliManager(this.store);

    this.logger = new PluginLogger({
      defaultDir: join(this.dataDir, 'logs'),
      config: this.store.config.logging,
      getSecrets: () => this.store.getAllSecretValues(),
      getSecretVariants: () => this.store.getExpandedSecretVariants(),
      hostSurface: this.hostProfile,
      includeProfile: true,
    });
    void this.logger.init().catch(() => {});

    this.agyQuotaCache = new AgyQuotaCache(() => fetchAgyUsageFromCli(this.cliManager), {
      initialSnapshot: this.providerBalanceCache.getAgyQuotaSnapshot(),
      onUpdate: (snap) => this.providerBalanceCache.setAgyQuotaSnapshot(snap),
    });

    this.opencodeQuotaCache = new OpencodeQuotaCache(
      () => fetchOpencodeGoUsage({ apiKey: this._resolveOpencodeApiKey(), fetchImpl: this.fetchImpl }),
      {
        initialSnapshot: this.providerBalanceCache.getOpencodeQuotaSnapshot(),
        onUpdate: (snap) => this.providerBalanceCache.setOpencodeQuotaSnapshot(snap),
      },
    );

    this.colabQuotaCache = new ColabQuotaCache(
      () =>
        fetchColabUsageFromCli(this.cliManager, {
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        }),
      {
        initialSnapshot: this.providerBalanceCache.getColabQuotaSnapshot(),
        onUpdate: (snap) => this.providerBalanceCache.setColabQuotaSnapshot(snap),
      },
    );

    this.colabOverviewCache = new ColabOverviewCache({
      listSessions: () =>
        listColabSessions(this.cliManager, {
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        }),
      getWhoami: () =>
        getColabWhoami(this.cliManager, {
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        }),
      getSessionCreatedAt: (session) =>
        getColabSessionCreatedAt(this.cliManager, {
          session,
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        }),
      initialSnapshot: this.providerBalanceCache.getExtraQuotaSnapshot('colabOverview'),
      onUpdate: (snap) => this.providerBalanceCache.setExtraQuotaSnapshot('colabOverview', snap),
    });

    const adapterChecker = this._createReleaseChecker();
    if (adapterChecker) {
      this.releaseChecker = adapterChecker;
    }

    this._initAdapterCaches();

    this.router = new ModelRouter({
      store: this.store,
      cliManager: this.cliManager,
      agyQuotaCache: this.agyQuotaCache,
      opencodeEffortsCache: this.opencodeEffortsCache,
      logger: this.logger,
      pollToolName: this._pollToolName,
      pluginVersion: this.pluginVersion,
    });

    if (!this.isNested) {
      void sweepStaleAgyTmp(this.dataDir).catch(() => {});
      void sweepStaleClaudeTmp(this.dataDir).catch(() => {});
      void sweepStaleCodexTmp(this.dataDir).catch(() => {});
      void sweepStaleDshTmp(this.dataDir).catch(() => {});
      void sweepStalePiTmp(this.dataDir).catch(() => {});
      this._startupDetectPromise = this.cliManager
        .detectAll({ forceRefresh: false, checkLatest: false })
        .catch(() => null);
    }

    this._initialized = true;
    this.logger.info(
      'plugin',
      'service.initialized',
      `${this._initLogLabel} (profile=${this.hostProfile})`,
      { version: this.pluginVersion, nested: this.isNested },
    );
  }

  async reloadAndSync() {
    if (!this._initialized) await this.init();
    await this.store.reloadIfChanged();
    this._syncLoggerFromStore();
  }

  _guardConfigWritable(endpoint = '') {
    const activeRuns = this.router?.getActiveRunsSummary?.() || [];
    if (activeRuns.length > 0) {
      const key = String(endpoint || 'config');
      const now = Date.now();
      if (!this._policyTraceAt) this._policyTraceAt = new Map();
      const lastTs = this._policyTraceAt.get(key) || 0;
      if (now - lastTs > 10_000 && typeof this.store?.appendRun === 'function') {
        this._policyTraceAt.set(key, now);
        const nowIso = new Date(now).toISOString();
        const hostSurface = this.store?.hostSurface || 'app';
        void Promise.resolve(
          this.store.appendRun(
            {
              id: `policy-${randomBytes(4).toString('hex')}`,
              stage: 'policy',
              mode: 'serial',
              status: 'aborted',
              startedAt: nowIso,
              completedAt: nowIso,
              ...(this.store?.emitSessionId ? { hostProfile: hostSurface } : {}),
              hostSurface,
              ...(this.pluginVersion ? { pluginVersion: this.pluginVersion } : {}),
              policyReason: 'config_locked',
              durationMs: 0,
              attempts: [],
              error: endpoint ? `Blocked ${endpoint} while run active.` : 'Blocked config mutation while run active.',
            },
            { skipTokenStats: true },
          ),
        ).catch(() => {});
      }
      const err = new Error(CONFIG_LOCKED_WHILE_RUNNING_MSG);
      err.code = 'CONFIG_LOCKED_WHILE_RUNNING';
      err.activeRuns = activeRuns;
      throw err;
    }
  }

  // ---- Model-Facing Business Tools ----

  _shouldIncludeStage1Prompt(_config) {
    return true;
  }

  _resetReleaseCheckerCache() {
    if (this.releaseChecker) {
      if (typeof this.releaseChecker.clearCache === 'function') {
        this.releaseChecker.clearCache();
      } else {
        this.releaseChecker.lastCheck = null;
        this.releaseChecker.lastStatus = null;
      }
    }
  }

  async getRoutingSummary(options = {}) {
    await this.reloadAndSync();
    const requestedPresetId = String(options?.presetId ?? '').trim();
    const config = this.store.config;
    const providers = Object.values(config.providers)
      .filter((p) => p && p.enabled !== false)
      .map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        cli: p.cli,
        wireApi: p.wireApi,
        defaultModel: p.defaultModel || '',
      }));
    const mapSlots = (stage) =>
      (config.routing?.[stage] || []).map((s, idx) => {
        const prov = config.providers?.[s.providerId] || null;
        const isProvEnabled = prov ? prov.enabled !== false : false;
        const effRunner = s.runner || 'auto';
        const httpOnly =
          effRunner === 'http' ||
          (prov && prov.kind !== 'subscription' && prov.wireApi === 'gemini' && effRunner !== 'pi' && effRunner === 'auto') ||
          (prov && isUnifiedPackyProvider(prov) && /^gemini(?:$|-)/iu.test(String(s.tokenGroup || '')) && effRunner === 'auto');
        return {
          order: idx + 1,
          providerId: s.providerId,
          label: s.label,
          model: s.model || prov?.defaultModel || '',
          enabled: s.enabled !== false && isProvEnabled,
          runner: effRunner,
          effort: s.effort || '',
          ...(httpOnly ? { httpOnly: true } : {}),
        };
      });

    const agySnap = this.agyQuotaCache?.getCached?.() || null;
    const activeRuns = this.router?.getActiveRunsSummary?.() || [];
    const extras = this._getRoutingSummaryExtras(config, mapSlots) || {};
    const activePlanSlotsCompat = mapSlots('plan')
      .filter((s) => s.enabled)
      .map((s) => {
        const prov = config.providers?.[s.providerId];
        return {
          providerId: s.providerId,
          kind: prov?.kind || '',
          model: s.model,
          effectiveModel: s.model,
          tokenGroup: config.routing?.plan?.[s.order - 1]?.tokenGroup || prov?.tokenGroup || '',
          isHttpOnly: Boolean(s.httpOnly),
        };
      });
    const activeImplSlotsCompat = mapSlots('implement')
      .filter((s) => s.enabled)
      .map((s) => {
        const prov = config.providers?.[s.providerId];
        return {
          providerId: s.providerId,
          kind: prov?.kind || '',
          model: s.model,
          effectiveModel: s.model,
          tokenGroup: config.routing?.implement?.[s.order - 1]?.tokenGroup || prov?.tokenGroup || '',
          isHttpOnly: Boolean(s.httpOnly),
        };
      });
    const summary = {
      ok: true,
      pluginVersion: this.pluginVersion,
      hostProfile: this.hostProfile,
      planMode: config.routing.planMode,
      implementMode: config.routing.implementMode,
      planConcurrency: config.routing.planConcurrency,
      implementConcurrency: config.routing.implementConcurrency,
      maxParallel: config.routing.maxParallel,
      triggerMode: config.triggerMode || 'keywords',
      activeTriggers: this._triggersModule.getActiveTriggerPhrases(config.triggers),
      providers,
      plan: mapSlots('plan'),
      implement: mapSlots('implement'),
      activeRuns,
      cooldowns: this.store.getAllCooldowns(),
      ...(extras.extraData || {}),
      agyQuota: agySnap
        ? {
            ok: Boolean(agySnap.ok),
            authMode: agySnap.authMode || '',
            groups: (agySnap.groups || []).map((g) => ({
              group: g.group,
              minRemainingPercent: g.minRemainingPercent,
              earliestResetAt: g.earliestResetAt,
            })),
          }
        : null,
    };

    const defaultPlanLine = `Plan queue (${summary.planMode}, cap=${summary.planConcurrency}): ${summary.plan.map((s) => `${s.order}.${s.label}${s.model ? `(${s.model})` : ''}${s.httpOnly ? '[http-only]' : ''}${s.enabled ? '' : '[off]'}`).join(' -> ') || '(empty)'}`;
    const defaultImplLine = `Implement queue (${summary.implementMode}, cap=${summary.implementConcurrency}): ${summary.implement.map((s) => `${s.order}.${s.label}${s.model ? `(${s.model})` : ''}${s.enabled ? '' : '[off]'}`).join(' -> ') || '(empty)'}`;
    const defaultTriggersLine = `[Triggers]: mode=${summary.triggerMode} active=${summary.activeTriggers.join(', ')}`;

    const scope = config.triggerMode === 'global' ? 'workflow' : 'keywords';
    const planToolName = this._planToolName || 'run_detail_plan';
    const implToolName = this._implToolName || 'run_code_implement';
    const summaryToolName = this._summaryToolName || 'get_routing_summary';
    const scenarioPresetsMeta = summarizeScenarioPresets(config);
    let activeScenarioPreset = null;
    let scenarioBlock = '';
    let stage1Block = '';
    if (requestedPresetId) {
      const matchedPreset = findScenarioPresetById(config, requestedPresetId, { includeDisabled: false });
      if (matchedPreset) {
        const compat = evaluateScenarioPresetCompatibility(matchedPreset, {
          planMode: config.routing.planMode,
          implementMode: config.routing.implementMode,
          planSlots: activePlanSlotsCompat,
          implementSlots: activeImplSlotsCompat,
        });
        activeScenarioPreset = {
          id: matchedPreset.id,
          name: matchedPreset.name,
          matchMode: matchedPreset.matchMode,
          routingOverride: matchedPreset.routingOverride,
          compatibility: compat,
        };
        if (this._shouldIncludeStage1Prompt(config)) {
          stage1Block = buildScenarioStage1PromptBlock(matchedPreset, {
            scope,
            planToolName,
          });
        }
        const ro = matchedPreset.routingOverride || {};
        const effPlanModeText = ro.planMode && ro.planMode !== 'inherit' ? ro.planMode : `${config.routing.planMode} (inherit)`;
        const effImplModeText = ro.implementMode && ro.implementMode !== 'inherit' ? ro.implementMode : `${config.routing.implementMode} (inherit)`;
        const prefPlanText =
          Array.isArray(ro.preferredPlanModels) && ro.preferredPlanModels.length > 0
            ? `, preferredPlan=[${ro.preferredPlanModels.map((m) => `${m.providerId || ''}:${m.model || ''}`).join(', ')}]`
            : '';
        const prefImplText =
          Array.isArray(ro.preferredImplementModels) && ro.preferredImplementModels.length > 0
            ? `, preferredImplement=[${ro.preferredImplementModels.map((m) => `${m.providerId || ''}:${m.model || ''}`).join(', ')}]`
            : '';
        const compatLines = [
          `[Active Scenario Preset: ${matchedPreset.name} (${matchedPreset.id})]`,
          `Effective Routing: planMode=${effPlanModeText}, implementMode=${effImplModeText}${prefPlanText}${prefImplText}`,
          compat.reasons.length > 0
            ? `Compatibility (${compat.status}): ${compat.reasons.join(' | ')}`
            : `Compatibility (ok): ready.`,
        ];
        scenarioBlock = compatLines.join('\n');
      } else {
        activeScenarioPreset = {
          id: requestedPresetId,
          notFound: true,
        };
        void this.store
          .appendRun(
            buildPolicyTraceRecord({
              reason: 'preset_not_found',
              stage: 'summary',
              status: 'aborted',
              presetId: requestedPresetId,
              detail: 'Scenario preset not found or disabled; using default routing.',
              pluginVersion: this.pluginVersion,
              hostSurface: this.hostProfile,
            }),
            { skipTokenStats: true },
          )
          .catch(() => {});
        scenarioBlock = `[Scenario Preset "${requestedPresetId}" not found or disabled; using default routing and stage prompts.]`;
        if (this._shouldIncludeStage1Prompt(config)) {
          stage1Block = buildStage1PromptBlock(config, {
            scope,
            planToolName,
          });
        }
      }
    } else {
      if (this._shouldIncludeStage1Prompt(config)) {
        stage1Block = buildStage1PromptBlock(config, {
          scope,
          planToolName,
        });
      }
      scenarioBlock = buildScenarioPresetsIndexBlock(config, {
        scope,
        summaryToolName,
        planToolName,
        implToolName,
      });
    }
    const stagePromptsMeta = summarizeStagePrompts(config);
    const agyQuotaGroupsText =
      summary.agyQuota?.ok && Array.isArray(summary.agyQuota.groups) && summary.agyQuota.groups.length > 0
        ? ` (${summary.agyQuota.groups.map((g) => `${g.group}:${g.minRemainingPercent ?? '?'}%`).join(', ')})`
        : '';
    const lines = [
      `[Model Scheduler Routing Summary v${this.pluginVersion}]`,
      extras.modeLine || '',
      extras.planLine !== undefined ? extras.planLine : defaultPlanLine,
      extras.implementLine !== undefined ? extras.implementLine : defaultImplLine,
      `[Configured Providers]: ${providers.map((p) => `${p.name} (${p.id}, ${p.kind}, ${p.wireApi})`).join(', ')}`,
      extras.triggersLine !== undefined ? extras.triggersLine : defaultTriggersLine,
      ...(Array.isArray(extras.extraLines) ? extras.extraLines : []),
      summary.agyQuota ? `[Antigravity Quota]: ${summary.agyQuota.authMode || (summary.agyQuota.ok ? 'ok' : 'unavailable')}${agyQuotaGroupsText}` : '',
      activeRuns.length > 0 ? `[Active Runs]: ${activeRuns.map((r) => `${r.id}(${r.stage})`).join(', ')}` : '',
      scenarioBlock ? `\n${scenarioBlock}` : '',
      stage1Block ? `\n${stage1Block}` : '',
    ].filter(Boolean);

    summary.stagePrompts = stagePromptsMeta;
    summary.scenarioPresets = scenarioPresetsMeta;
    if (activeScenarioPreset) summary.activeScenarioPreset = activeScenarioPreset;
    if (stage1Block) {
      summary.stage1Prompt = requestedPresetId && activeScenarioPreset && !activeScenarioPreset.notFound
        ? resolveStagePromptForRun(config, 'overall', requestedPresetId).text
        : getActiveStagePrompt(config, 'overall');
    }
    return { text: lines.join('\n'), data: summary };
  }

  async runStageTool({ stage, args = {}, signal }) {
    if (this.isNested) {
      void this.store
        .appendRun(
          buildPolicyTraceRecord({
            reason: 'nested_depth_guard',
            stage,
            status: 'aborted',
            detail: 'Recursive invocation blocked (MODEL_SCHEDULER_DEPTH >= 1).',
            pluginVersion: this.pluginVersion,
            hostSurface: this.hostProfile,
          }),
          { skipTokenStats: true },
        )
        .catch(() => {});
      throw new Error('Recursive Model Scheduler invocation blocked (MODEL_SCHEDULER_DEPTH >= 1).');
    }
    if (signal?.aborted) {
      throw new Error('Task aborted before start.');
    }
    await this.reloadAndSync();

    const blocked = this._checkStageRunAllowed(stage);
    if (blocked) return blocked;

    const task = String(args.task ?? '').trim();
    if (!task) throw new Error('`task` must be a non-empty string.');
    const workspacePath = typeof args.workspacePath === 'string' ? args.workspacePath.trim() : '';
    if (!isValidWorkspacePath(workspacePath)) {
      throw new Error('`workspacePath` must be a valid local absolute path.');
    }
    try {
      const wsStat = await stat(workspacePath);
      if (!wsStat.isDirectory()) {
        throw new Error('`workspacePath` must point to an existing directory.');
      }
    } catch (err) {
      if (err?.message?.includes('existing directory')) throw err;
      throw new Error('`workspacePath` does not exist or is not accessible.');
    }
    if (stage === 'implement' && !String(args.spec ?? '').trim()) {
      throw new Error('`spec` must be a non-empty string for implementation.');
    }

    const nonce = randomBytes(4).toString('hex');
    const contextSummary = String(args.contextSummary ?? '').trim();
    const presetId = String(args.presetId ?? '').trim();
    const resolvedPrompt = resolveStagePromptForRun(this.store.config, stage, presetId);
    const rawTargetFiles = Array.isArray(args.targetFiles) ? args.targetFiles : [];
    const rawScopedFiles = Array.isArray(args.scopedFiles) ? args.scopedFiles : [];
    const cleanBatchId = typeof args.batchId === 'string' ? args.batchId.trim() : '';
    const preferredProvider = String(args.preferredProvider ?? '').trim();
    const presetImplOverride = resolvedPrompt.preset?.routingOverride?.implementMode;
    const effectiveImplMode =
      !preferredProvider && presetImplOverride && presetImplOverride !== 'inherit'
        ? presetImplOverride
        : this.store.config?.routing?.implementMode || 'serial';
    const effImplConcurrency =
      Number(this.store.config?.routing?.implementConcurrency || this.store.config?.routing?.maxParallel || 1) || 1;
    const prompt =
      stage === 'plan'
        ? buildStage2DetailPlanPrompt({
            task,
            contextSummary,
            customPrompt: resolvedPrompt.text,
            nonce,
            implementMode: effectiveImplMode,
            implementConcurrency: effImplConcurrency,
            scopedFiles: rawScopedFiles,
          })
        : buildStage3ImplementPrompt({
            task,
            spec: String(args.spec).trim(),
            customPrompt: resolvedPrompt.text,
            targetFiles:
              effectiveImplMode === 'parallel' ? rawTargetFiles : [],
            nonce,
          });

    const sessionId = String(args.sessionId || args.conversationId || '').trim();
    const startRes = this.router.startRun({
      stage,
      prompt,
      workspacePath,
      preferredProvider,
      targetFiles: Array.isArray(args.targetFiles) ? args.targetFiles : [],
      ...(stage === 'plan' && cleanBatchId ? { batchId: cleanBatchId } : {}),
      ...(stage === 'plan' && rawScopedFiles.length > 0 ? { scopedFiles: rawScopedFiles } : {}),
      taskTitle: task,
      sessionTitle: String(args.sessionTitle ?? '').trim(),
      conversationId: sessionId,
      presetId,
      stagePromptChars: resolvedPrompt.text ? resolvedPrompt.text.length : 0,
      contextSummaryChars: stage === 'plan' ? contextSummary.length : 0,
    });

    if (!startRes.ok) {
      const activeRunIds = Array.isArray(startRes.activeRunIds) ? startRes.activeRunIds : [];
      const busyHint =
        startRes.status === 'busy' && activeRunIds.length > 0
          ? ` Active runs: ${activeRunIds.join(', ')}.`
          : '';
      return {
        isError: true,
        text: `${startRes.error || `Failed to start ${stage} run.`}${busyHint}`,
        meta: {
          ok: false,
          status: startRes.status || 'failed',
          ...(startRes.runId ? { runId: startRes.runId } : {}),
          ...(activeRunIds.length > 0 ? { activeRunIds } : {}),
          error: startRes.error || '',
        },
      };
    }

    const mode = startRes.mode || (stage === 'plan' ? this.store.config.routing.planMode : this.store.config.routing.implementMode);
    const shouldDetach = Boolean(args.detach) || mode === 'parallel';
    const waitMs = shouldDetach ? 1500 : 140_000;

    const waited = await this.router.waitForRun(startRes.runId, { waitMs, signal });
    if (!waited.done) {
      const pollHint =
        shouldDetach
          ? `Call \`${this._pollToolName}({ runId: "${startRes.runId}", waitSec: 45 })\` (or \`runIds: [...]\`) to cycle fairly across parallel runs.`
          : `Call \`${this._pollToolName}({ runId: "${startRes.runId}" })\` to continue waiting.`;
      return {
        isError: false,
        text: `Run \`${startRes.runId}\` is still running (stage=${stage}, mode=${mode}). ${pollHint}`,
        meta: {
          ok: true,
          status: 'running',
          runId: startRes.runId,
          stage,
          mode,
          providerId: waited.summary?.providerId || null,
          model: waited.summary?.model || null,
          ...(Array.isArray(waited.summary?.branches) ? { branches: waited.summary.branches } : {}),
          ...(waited.summary?.preset ? { preset: waited.summary.preset } : {}),
          elapsedMs: waited.summary?.elapsedMs || 0,
          detached: shouldDetach,
          timedOutSyncWait: !shouldDetach,
        },
      };
    }

    const formatted = formatCompletedRunResult(waited.result, { includeHeader: this._includeStageHeader });
    return {
      isError: !waited.result?.ok,
      text: formatted.text,
      meta: formatted.meta,
    };
  }

  async pollSchedulerRun({ runId, runIds, waitSec = 140, onProgress = null }, signal) {
    const parsedWaitSec = Number(waitSec);
    const effectiveWaitSec =
      waitSec === undefined || waitSec === null || !Number.isFinite(parsedWaitSec)
        ? 140
        : Math.min(140, Math.max(1, parsedWaitSec));
    const waitMs = Math.round(effectiveWaitSec * 1000);
    const cleanIds = Array.isArray(runIds)
      ? [...new Set(runIds.map((item) => String(item ?? '').trim()).filter(Boolean))]
      : [];
    if (cleanIds.length > 0) {
      const waitedAny = await this.router.waitForAnyRun(cleanIds, { waitMs, signal, onProgress });
      const sections = [];
      const completedMetas = [];
      for (const item of waitedAny.completed || []) {
        const formatted = formatCompletedRunResult(item.result, { includeHeader: this._includeStageHeader });
        sections.push(formatted.text);
        completedMetas.push(formatted.meta);
      }
      const pendingRunIds = waitedAny.pendingRunIds || [];
      const missingRunIds = waitedAny.missingRunIds || [];
      if (pendingRunIds.length > 0) {
        sections.push(
          `[Pending Runs (${pendingRunIds.length}): ${pendingRunIds.join(', ')}] Call \`${this._pollToolName}({ runIds: ${JSON.stringify(pendingRunIds)}, waitSec: ${Math.min(60, Math.round(waitMs / 1000))} })\` to continue waiting.`,
        );
      }
      if (missingRunIds.length > 0) {
        sections.push(`[Not Found Runs: ${missingRunIds.join(', ')}]`);
      }
      const allOk = completedMetas.every((m) => m?.ok !== false) && missingRunIds.length === 0;
      const hasPending = pendingRunIds.length > 0;
      const primaryStage =
        (!hasPending && allOk && completedMetas.find((m) => m?.stage === 'implement' && m?.ok)?.stage) ||
        completedMetas[0]?.stage ||
        'plan';
      const status = hasPending ? 'running' : allOk ? 'succeeded' : 'failed';
      const batchOk = !hasPending && allOk;
      const batchHeader = `[Model Scheduler Batch Poll] | status=${status} stage=${primaryStage} ok=${batchOk} completed=${completedMetas.length} pending=${pendingRunIds.length} missing=${missingRunIds.length}`;
      return {
        isError: !hasPending && !allOk,
        text: `${batchHeader}\n\n${sections.join('\n\n---\n\n')}`,
        meta: {
          ok: batchOk,
          status,
          stage: primaryStage,
          completed: completedMetas,
          pendingRunIds,
          missingRunIds,
        },
      };
    }

    const id = String(runId ?? '').trim();
    if (!id) throw new Error('`runId` or non-empty `runIds` must be provided.');
    const waited = await this.router.waitForRun(id, { waitMs, signal, onProgress });
    if (waited.notFound) {
      return {
        isError: true,
        text: `Run \`${id}\` was not found (it may have expired or been cleared).`,
        meta: { ok: false, status: 'not_found', runId: id },
      };
    }
    if (!waited.done) {
      return {
        isError: false,
        text: `Run \`${id}\` is still running (elapsed=${Math.round((waited.summary?.elapsedMs || 0) / 1000)}s). Call \`${this._pollToolName}\` again to continue waiting.`,
        meta: { ok: true, status: 'running', runId: id, elapsedMs: waited.summary?.elapsedMs || 0 },
      };
    }
    const formatted = formatCompletedRunResult(waited.result, { includeHeader: this._includeStageHeader });
    return {
      isError: !waited.result?.ok,
      text: formatted.text,
      meta: formatted.meta,
    };
  }

  // ---- UI-Only Authenticated Admin RPC Dispatch ----

  async _getLogIssuesCached({ force = false } = {}) {
    const now = Date.now();
    const version = typeof this.logger?.getStatsVersion === 'function' ? this.logger.getStatsVersion() : -1;
    const dir = String(this.logger?.getEffectiveDir?.() || this.logger?.config?.dir || '');
    if (
      !force &&
      this._logIssuesCache &&
      this._logIssuesCache.version === version &&
      this._logIssuesCache.dir === dir &&
      now - this._logIssuesCache.atMs < 10_000
    ) {
      return this._logIssuesCache.data;
    }
    const data =
      typeof this.logger?.summarizeRecentIssues === 'function'
        ? await this.logger
            .summarizeRecentIssues({ limit: 300, maxGroups: 15, secrets: this.store.getAllSecretValues() })
            .catch(() => null)
        : null;
    const afterVersion = typeof this.logger?.getStatsVersion === 'function' ? this.logger.getStatsVersion() : -1;
    if (afterVersion === version) {
      this._logIssuesCache = { version: afterVersion, dir, atMs: Date.now(), data };
    }
    return data;
  }

  async buildStatePayload({ refreshClis = false, includeStatic = true, includeLoggingMeta = true } = {}) {
    await this.reloadAndSync();
    if (refreshClis) {
      await this.cliManager.detectAll({ forceRefresh: true, checkLatest: false }).catch(() => {});
    } else if (this._startupDetectPromise) {
      await Promise.race([
        this._startupDetectPromise,
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    }
    const activeRuns = this.router.getActiveRunsSummary();
    return {
      ok: true,
      pluginVersion: this.pluginVersion,
      hostProfile: this.hostProfile,
      config: this.store.getConfig(),
      keys: this.store.getPublicKeys(),
      balanceAuth: this.store.getPublicBalanceAuth(),
      clis: this.cliManager.getCachedStates(),
      homebrewAvailable: isHomebrewAvailableOnHost(),
      ...this._getExtraStateFields({ includeStatic }),
      agyQuota: this.agyQuotaCache.getCached(),
      opencodeQuota: this.opencodeQuotaCache.getCached(),
      colabQuota: this.colabQuotaCache.getCached(),
      colabOverview: this.colabOverviewCache.getDisplaySnapshot({ colabQuota: this.colabQuotaCache.getCached() }),
      providerQuotas: this.providerBalanceCache.getAll(),
      cooldowns: this.store.getAllCooldowns(),
      activeRun: activeRuns[0] || null,
      activeRuns,
      runs: this.store.getRuns(),
      updaterStatus: this._getUpdaterStatus(),
      packyCatalog: this._packyCatalog,
      maxTriggerCount: this._triggersModule.MAX_TRIGGER_COUNT,
      ...(includeLoggingMeta
        ? {
            loggingMeta: await this.logger.getStats().catch(() => null),
            logIssues: await this._getLogIssuesCached(),
          }
        : {}),
      ...(includeStatic
        ? {
            templates: this._providerTemplates,
            wireApis: WIRE_API_OPTIONS,
            packyEndpoints: PACKYCODE_ENDPOINTS,
            packyLinks: {
              console: PACKYCODE_CONSOLE_URL,
              docs: PACKYCODE_DOCS_URL,
              monitor: PACKYCODE_MONITOR_URL,
              pricing: PACKYCODE_PRICING_PAGE_URL,
            },
            providerTemplates: this._providerTemplates,
            wireApiOptions: WIRE_API_OPTIONS,
            packyMeta: {
              consoleUrl: PACKYCODE_CONSOLE_URL,
              docsUrl: PACKYCODE_DOCS_URL,
              monitorUrl: PACKYCODE_MONITOR_URL,
              pricingUrl: PACKYCODE_PRICING_PAGE_URL,
            },
          }
        : {}),
    };
  }

  async callAppEndpoint(endpoint, payload = {}, signal) {
    return this.dispatchRpc(endpoint, payload, signal);
  }

  async dispatchRpc(endpoint, payload = {}, signal) {
    if (!this._initialized) await this.init();
    const args = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};

    if (this._writeLockedEndpoints.has(endpoint)) {
      await this.reloadAndSync();
      this._guardConfigWritable(endpoint);
    }

    const adapterResult = await this._handleAdapterEndpoint(endpoint, args, signal);
    if (adapterResult !== undefined) {
      return adapterResult;
    }

    switch (endpoint) {
      case 'app_get_state':
        return this.buildStatePayload({
          refreshClis: Boolean(args.refreshClis),
          includeStatic: args.includeStatic !== false,
          includeLoggingMeta: args.includeLoggingMeta !== false,
        });

      case 'app_get_runs': {
        await this.reloadAndSync();
        const activeRuns = this.router.getActiveRunsSummary();
        return {
          ok: true,
          activeRun: activeRuns[0] || null,
          activeRuns,
          runs: this.store.getRuns(),
          cooldowns: this.store.getAllCooldowns(),
        };
      }

      case 'app_clear_provider_cooldown': {
        await this.reloadAndSync();
        if (args.providerId !== undefined) {
          const cleanPid = String(args.providerId).trim();
          if (!cleanPid) throw new Error('providerId must be non-empty when provided.');
          if (!this._getOwnProvider(cleanPid)) throw new Error(`Unknown provider: ${cleanPid}`);
          this.store.clearProviderCooldown(cleanPid, args.modelKey);
        } else {
          this.store.providerCooldowns.clear();
        }
        this._emitConfigChanged();
        return { ok: true, cooldowns: this.store.getAllCooldowns() };
      }

      case 'app_refresh_agy_quota': {
        await this.reloadAndSync();
        const ttlSec = this.store.config.failover?.agyUsageCacheSec || 120;
        const reservePercent = this.store.config.failover?.agyReservePercent ?? 5;
        const prevFetchedAt = this.agyQuotaCache.getCached()?.fetchedAt || '';
        const snap = await this.agyQuotaCache.getQuota({
          ttlSec,
          forceRefresh: args.forceRefresh !== false,
          allowStaleWhileRevalidate: args.forceRefresh === false,
        });
        const fetchedFresh = Boolean(snap?.fetchedAt && snap.fetchedAt !== prevFetchedAt);
        const snapTs = Number(snap?.fetchedAtMs) || (snap?.fetchedAt ? Date.parse(snap.fetchedAt) : NaN);
        const snapAgeMs = Number.isFinite(snapTs) ? Date.now() - snapTs : Number.POSITIVE_INFINITY;
        const shouldClearCooldowns =
          args.forceRefresh !== false &&
          !snap?.lastError &&
          (fetchedFresh || (snapAgeMs >= 0 && snapAgeMs < ttlSec * 1000));
        if (snap?.ok && shouldClearCooldowns) {
          const isUnrestrictedAdc =
            snap.authMode === 'adc' && (!Array.isArray(snap.groups) || snap.groups.length === 0);
          if (snap.authMode === 'gemini_api_key' || isUnrestrictedAdc) {
            for (const p of Object.values(this.store.config.providers || {})) {
              if (p?.cli === 'agy') this.store.clearProviderCooldown(p.id);
            }
          } else if (Array.isArray(snap.groups) && snap.groups.length > 0) {
            const anyGroupAboveReserve = snap.groups.some(
              (g) => typeof g?.minRemainingPercent === 'number' && g.minRemainingPercent > reservePercent,
            );
            for (const p of Object.values(this.store.config.providers || {})) {
              if (!p || p.cli !== 'agy') continue;
              const prefix = `${p.id}:`;
              const allowCreditOverages = Boolean(p.agyAllowCreditOverages);
              for (const key of [...this.store.providerCooldowns.keys()]) {
                if (key === p.id || key === prefix) {
                  if (anyGroupAboveReserve || allowCreditOverages || snap.cliCreditsEnabled || snap.overageEnabled) {
                    this.store.providerCooldowns.delete(key);
                  }
                  continue;
                }
                if (!key.startsWith(prefix)) continue;
                const suffix = key.slice(prefix.length);
                const isExplicitGroup = snap.groups.some(
                  (g) => String(g?.group ?? '').toLowerCase() === suffix.toLowerCase(),
                );
                const gate = evaluateAgyQuotaGate(
                  snap,
                  isExplicitGroup ? '' : suffix,
                  reservePercent,
                  isExplicitGroup ? suffix : p.quotaGroupOverride || '',
                  { allowCreditOverages },
                );
                if (gate.allowed && gate.checked && (gate.remainingPercent !== null || gate.usingCreditOverage)) {
                  this.store.providerCooldowns.delete(key);
                }
              }
            }
          }
        }
        const refreshError =
          !fetchedFresh && snap?.lastError ? snap.lastError : !snap?.ok ? snap?.error || '' : '';
        return {
          ok: true,
          agyQuota: snap,
          fetchedFresh,
          refreshError,
          cooldowns: this.store.getAllCooldowns(),
        };
      }

      case 'app_refresh_opencode_quota': {
        await this.reloadAndSync();
        const ttlSec = Math.max(
          DEFAULT_OPENCODE_QUOTA_TTL_SEC,
          this.store.config.failover?.agyUsageCacheSec || DEFAULT_OPENCODE_QUOTA_TTL_SEC,
        );
        const prevFetchedAt = this.opencodeQuotaCache.getCached()?.fetchedAt || '';
        const snap = await this.opencodeQuotaCache.getQuota({
          ttlSec,
          forceRefresh: args.forceRefresh !== false,
        });
        const fetchedFresh = Boolean(snap?.fetchedAt && snap.fetchedAt !== prevFetchedAt);
        const snapTs = Number(snap?.fetchedAtMs) || (snap?.fetchedAt ? Date.parse(snap.fetchedAt) : NaN);
        const snapAgeMs = Number.isFinite(snapTs) ? Date.now() - snapTs : Number.POSITIVE_INFINITY;
        const shouldClearCooldowns =
          args.forceRefresh !== false &&
          !snap?.lastError &&
          (fetchedFresh || (snapAgeMs >= 0 && snapAgeMs < ttlSec * 1000));
        if (snap?.ok && shouldClearCooldowns) {
          const windows = Array.isArray(snap.windows) ? snap.windows : [];
          const anyExhausted = windows.some(
            (w) =>
              w?.status === 'rate-limited' ||
              (typeof w?.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) && w.remainingPercent <= 0),
          );
          const hasHealthyWindow = windows.some(
            (w) => typeof w?.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) && w.remainingPercent > 0,
          );
          if (!anyExhausted && (windows.length === 0 || hasHealthyWindow)) {
            for (const p of Object.values(this.store.config.providers || {})) {
              if (p && p.cli === 'opencode') this.store.clearProviderCooldown(p.id);
            }
          }
        }
        if (args.forceRefresh !== false) {
          void this.opencodeEffortsCache.refresh({ forceRefresh: false }).catch(() => {});
        }
        const refreshError =
          !fetchedFresh && snap?.lastError ? snap.lastError : !snap?.ok ? snap?.error || '' : '';
        return {
          ok: true,
          opencodeQuota: snap,
          fetchedFresh,
          refreshError,
          cooldowns: this.store.getAllCooldowns(),
        };
      }

      case 'app_refresh_colab_quota': {
        await this.reloadAndSync();
        if (args.forceRefresh !== false && !this.cliManager.getCachedStates().colab?.installed) {
          await this.cliManager.detectOne('colab', { forceRefresh: true, checkLatest: false }).catch(() => null);
        }
        const ttlSec = Math.max(
          DEFAULT_COLAB_QUOTA_TTL_SEC,
          this.store.config.failover?.agyUsageCacheSec || DEFAULT_COLAB_QUOTA_TTL_SEC,
        );
        const prevFetchedAt = this.colabQuotaCache.getCached()?.fetchedAt || '';
        const snap = await this.colabQuotaCache.getQuota({
          ttlSec,
          forceRefresh: args.forceRefresh !== false,
          bypassBurstGuard: Boolean(args.bypassBurstGuard),
        });
        const fetchedFresh = Boolean(snap?.fetchedAt && snap.fetchedAt !== prevFetchedAt);
        const refreshError =
          !fetchedFresh && snap?.lastError ? snap.lastError : !snap?.ok ? snap?.error || '' : '';
        return {
          ok: true,
          colabQuota: snap,
          colabCli: this.cliManager.getCachedStates().colab,
          fetchedFresh,
          refreshError,
        };
      }

      case 'app_save_colab_monitor': {
        const prevAuth = this._getColabAuthMode();
        const patch = args.patch && typeof args.patch === 'object' ? args.patch : args;
        const next = await this.store.updateColabMonitor(patch);
        if (next.authMode !== prevAuth) {
          this.colabQuotaCache.clear();
          this.colabIdleTracker.clearAll();
          this.colabOverviewCache.clearAll();
          this.providerBalanceCache.setColabQuotaSnapshot(null);
          await this.providerBalanceCache.flush().catch(() => {});
        }
        this._emitTriggersChanged();
        return {
          ok: true,
          config: this.store.getConfig(),
          colabMonitor: next,
          colabQuota: this.colabQuotaCache.getCached(),
          colabOverview: this.colabOverviewCache.getDisplaySnapshot({ colabQuota: this.colabQuotaCache.getCached() }),
        };
      }

      case 'app_colab_overview': {
        await this.reloadAndSync();
        const authMode = this._getColabAuthMode();
        const secrets = this.store.getAllSecretValues();
        const ttlSec = Math.max(
          DEFAULT_COLAB_QUOTA_TTL_SEC,
          this.store.config.failover?.agyUsageCacheSec || DEFAULT_COLAB_QUOTA_TTL_SEC,
        );
        const prevFetchedAt = this.colabQuotaCache.getCached()?.fetchedAt || '';
        let [colabQuota, overviewRes] = await Promise.all([
          this.colabQuotaCache.getQuota({ ttlSec, forceRefresh: Boolean(args.forceRefresh) }),
          this.colabOverviewCache.getOverview({
            forceRefresh: Boolean(args.forceRefresh),
            colabQuota: this.colabQuotaCache.getCached(),
          }),
        ]);
        const authFailure =
          overviewRes.sessionsErrorCode === 'not_logged_in' ||
          overviewRes.sessionsErrorCode === 'auth_failed' ||
          overviewRes.whoami?.errorCode === 'not_logged_in' ||
          overviewRes.whoami?.errorCode === 'auth_failed';
        if (!args.forceRefresh && colabQuota?.ok && authFailure) {
          colabQuota = await this.colabQuotaCache.getQuota({
            ttlSec,
            forceRefresh: true,
            bypassBurstGuard: true,
          });
        }
        let finalSessions = overviewRes.sessionsOk
          ? this.colabOverviewCache.recomputeWithQuota(overviewRes.sessions, colabQuota)
          : [];
        const autoStoppedSessions = [];
        if (overviewRes.sessionsOk) {
          const obs = this.colabIdleTracker.observe(finalSessions, {
            idleWarnMinutes: this.store.config.colabMonitor?.idleWarnMinutes ?? 15,
            idleAutoStopMinutes: this.store.config.colabMonitor?.idleAutoStopMinutes ?? 0,
          });
          finalSessions = obs.sessions;
          if (obs.autoStopTargets.length > 0) {
            for (const targetInfo of obs.autoStopTargets) {
              const stopRes = await stopColabRuntime(this.cliManager, {
                target: targetInfo.target,
                authMode,
                secrets,
              });
              if (stopRes.ok) {
                this.colabIdleTracker.clearEndpoint(targetInfo.endpoint || targetInfo.target);
                autoStoppedSessions.push(
                  targetInfo.name && targetInfo.name !== '?' ? targetInfo.name : targetInfo.endpoint,
                );
              }
            }
            if (autoStoppedSessions.length > 0) {
              this.colabOverviewCache.invalidateSessions();
              const [refreshedQuota, refreshedOverview] = await Promise.all([
                this.colabQuotaCache.getQuota({ ttlSec, forceRefresh: true, bypassBurstGuard: true }),
                this.colabOverviewCache.getOverview({ forceRefresh: true, bypassBurstGuard: true, colabQuota }),
              ]);
              colabQuota = refreshedQuota;
              if (refreshedOverview.sessionsOk) {
                finalSessions = this.colabIdleTracker.observe(
                  this.colabOverviewCache.recomputeWithQuota(refreshedOverview.sessions, colabQuota),
                  {
                    idleWarnMinutes: this.store.config.colabMonitor?.idleWarnMinutes ?? 15,
                    idleAutoStopMinutes: this.store.config.colabMonitor?.idleAutoStopMinutes ?? 0,
                  },
                ).sessions;
              }
              overviewRes = refreshedOverview;
            }
          }
        }
        const fetchedFresh = Boolean(colabQuota?.fetchedAt && colabQuota.fetchedAt !== prevFetchedAt);
        const refreshError =
          !fetchedFresh && colabQuota?.lastError
            ? colabQuota.lastError
            : !colabQuota?.ok
              ? colabQuota?.error || ''
              : '';
        return {
          ok: Boolean(overviewRes.sessionsOk),
          colabQuota,
          sessions: finalSessions,
          sessionsOk: overviewRes.sessionsOk,
          sessionsError: overviewRes.sessionsError || '',
          sessionsErrorCode: overviewRes.sessionsErrorCode || '',
          whoami: overviewRes.whoami,
          autoStoppedSessions,
          fetchedFresh,
          refreshError,
          error: overviewRes.sessionsError || '',
          errorCode: overviewRes.sessionsErrorCode || '',
        };
      }

      case 'app_colab_create_runtime': {
        if (this._colabCreateController) {
          return {
            ok: false,
            errorCode: 'busy',
            error: 'Another Colab runtime creation is currently running.',
            attempts: [],
          };
        }
        const controller = new AbortController();
        this._colabCreateController = controller;
        this._colabCreateProgress = {
          phase: 'attempting',
          accelerator: args.accelerator || 'CPU',
          highMem: Boolean(args.highMem),
          attempt: 1,
          totalRequests: 0,
        };
        const onAbort = () => controller.abort();
        signal?.addEventListener?.('abort', onAbort, { once: true });
        const colabCreateStartedMs = Date.now();
        const colabCreateStartedIso = new Date(colabCreateStartedMs).toISOString();
        let res;
        try {
          await this.reloadAndSync();
          res = await createColabRuntime(this.cliManager, {
            session: args.session || '',
            accelerator: args.accelerator || 'CPU',
            highMem: Boolean(args.highMem),
            autoFallback: Boolean(args.autoFallback),
            fallbackChain: Array.isArray(args.fallbackChain) ? args.fallbackChain : [],
            fallbackPolicy: args.fallbackPolicy || null,
            authMode: this._getColabAuthMode(),
            signal: controller.signal,
            onProgress: (evt) => {
              this._colabCreateProgress = evt;
            },
            secrets: this.store.getAllSecretValues(),
          });
        } finally {
          signal?.removeEventListener?.('abort', onAbort);
          if (this._colabCreateController === controller) {
            this._colabCreateController = null;
            this._colabCreateProgress = null;
          }
        }
        const colabReqAcc = args.accelerator || 'CPU';
        const colabEffAcc = res?.selectedAccelerator || colabReqAcc;
        void this.store
          .appendRun(
            buildColabTraceRecord({
              action: 'create_runtime',
              status: res?.ok ? 'succeeded' : controller.signal.aborted ? 'aborted' : 'failed',
              startedAt: colabCreateStartedIso,
              durationMs: Math.max(0, Date.now() - colabCreateStartedMs),
              requestedAccelerator: colabReqAcc,
              effectiveAccelerator: colabEffAcc,
              stepDownApplied: Boolean(
                res?.fellBack ||
                  (res?.selectedAccelerator &&
                    colabReqAcc &&
                    String(res.selectedAccelerator).toUpperCase() !== String(colabReqAcc).toUpperCase()),
              ),
              error: res?.ok ? '' : safeShortMessage(res?.error || '', this.store.getAllSecretValues(), 160),
              pluginVersion: this.pluginVersion,
              hostSurface: this.hostProfile,
            }),
            { skipTokenStats: true },
          )
          .catch(() => {});
        if (!res.ok) return res;
        this.colabOverviewCache.invalidateSessions();
        const ttlSec = Math.max(
          DEFAULT_COLAB_QUOTA_TTL_SEC,
          this.store.config.failover?.agyUsageCacheSec || DEFAULT_COLAB_QUOTA_TTL_SEC,
        );
        const [colabQuota, overviewRes] = await Promise.all([
          this.colabQuotaCache.getQuota({ ttlSec, forceRefresh: true, bypassBurstGuard: true }),
          this.colabOverviewCache.getOverview({
            forceRefresh: true,
            bypassBurstGuard: true,
            colabQuota: this.colabQuotaCache.getCached(),
          }),
        ]);
        const sessions = overviewRes.sessionsOk
          ? this.colabOverviewCache.recomputeWithQuota(overviewRes.sessions, colabQuota)
          : [];
        return { ...res, sessions, sessionsOk: overviewRes.sessionsOk, colabQuota };
      }

      case 'app_colab_cancel_create': {
        if (this._colabCreateController) {
          this._colabCreateController.abort();
          return { ok: true, cancelled: true, cancelling: true };
        }
        return { ok: true, cancelled: false, cancelling: false };
      }

      case 'app_colab_create_status': {
        return {
          ok: true,
          running: Boolean(this._colabCreateController),
          cancelling: Boolean(this._colabCreateController?.signal?.aborted),
          progress: this._colabCreateProgress ? { ...this._colabCreateProgress } : null,
        };
      }

      case 'app_colab_stop_runtime': {
        await this.reloadAndSync();
        const res = await stopColabRuntime(this.cliManager, {
          target: args.target || '',
          all: Boolean(args.all),
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        });
        if (!res.ok) return res;
        this.colabOverviewCache.invalidateSessions();
        const ttlSec = Math.max(
          DEFAULT_COLAB_QUOTA_TTL_SEC,
          this.store.config.failover?.agyUsageCacheSec || DEFAULT_COLAB_QUOTA_TTL_SEC,
        );
        const [colabQuota, overviewRes] = await Promise.all([
          this.colabQuotaCache.getQuota({ ttlSec, forceRefresh: true, bypassBurstGuard: true }),
          this.colabOverviewCache.getOverview({
            forceRefresh: true,
            bypassBurstGuard: true,
            colabQuota: this.colabQuotaCache.getCached(),
          }),
        ]);
        const sessions = overviewRes.sessionsOk
          ? this.colabOverviewCache.recomputeWithQuota(overviewRes.sessions, colabQuota)
          : [];
        return { ...res, sessions, sessionsOk: overviewRes.sessionsOk, colabQuota };
      }

      case 'app_colab_restart_kernel': {
        await this.reloadAndSync();
        return restartColabKernel(this.cliManager, {
          session: args.session,
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        });
      }

      case 'app_colab_runtime_url': {
        await this.reloadAndSync();
        return getColabRuntimeUrl(this.cliManager, {
          session: args.session || '',
          endpoint: args.endpoint || '',
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        });
      }

      case 'app_colab_logout': {
        await this.reloadAndSync();
        const authMode = this._getColabAuthMode();
        const res = await logoutColab(this.cliManager, {
          authMode,
          secrets: this.store.getAllSecretValues(),
        });
        if (!res.ok) return res;
        const colabQuota = this.colabQuotaCache.setLoggedOut({ authMode });
        this.colabIdleTracker.clearAll();
        this.colabOverviewCache.clearAll();
        this.providerBalanceCache.setColabQuotaSnapshot(colabQuota);
        await this.providerBalanceCache.flush().catch(() => {});
        return { ...res, colabQuota };
      }

      case 'app_colab_exec': {
        if (this._colabExecController) {
          throw new Error('Another Colab execution is already running.');
        }
        const controller = new AbortController();
        this._colabExecController = controller;
        const onAbort = () => controller.abort();
        signal?.addEventListener?.('abort', onAbort, { once: true });
        const colabExecStartedMs = Date.now();
        const colabExecStartedIso = new Date(colabExecStartedMs).toISOString();
        try {
          await this.reloadAndSync();
          const execRes = await execColabCode(this.cliManager, {
            session: args.session,
            code: args.code,
            timeoutSec: args.timeoutSec ?? 120,
            authMode: this._getColabAuthMode(),
            signal: controller.signal,
            secrets: this.store.getAllSecretValues(),
          });
          void this.store
            .appendRun(
              buildColabTraceRecord({
                action: 'exec',
                status: execRes?.ok ? 'succeeded' : controller.signal.aborted ? 'aborted' : 'failed',
                startedAt: colabExecStartedIso,
                durationMs: Math.max(0, Date.now() - colabExecStartedMs),
                error: execRes?.ok ? '' : safeShortMessage(execRes?.error || '', this.store.getAllSecretValues(), 160),
                pluginVersion: this.pluginVersion,
                hostSurface: this.hostProfile,
              }),
              { skipTokenStats: true },
            )
            .catch(() => {});
          return execRes;
        } catch (err) {
          void this.store
            .appendRun(
              buildColabTraceRecord({
                action: 'exec',
                status: controller.signal.aborted ? 'aborted' : 'failed',
                startedAt: colabExecStartedIso,
                durationMs: Math.max(0, Date.now() - colabExecStartedMs),
                error: safeShortMessage(err?.message || String(err), this.store.getAllSecretValues(), 160),
                pluginVersion: this.pluginVersion,
                hostSurface: this.hostProfile,
              }),
              { skipTokenStats: true },
            )
            .catch(() => {});
          throw err;
        } finally {
          signal?.removeEventListener?.('abort', onAbort);
          if (this._colabExecController === controller) this._colabExecController = null;
        }
      }

      case 'app_colab_exec_cancel': {
        if (this._colabExecController) {
          this._colabExecController.abort();
          return { ok: true, cancelled: true, cancelling: true };
        }
        return { ok: true, cancelled: false, cancelling: false };
      }

      case 'app_colab_ls': {
        await this.reloadAndSync();
        return listColabFiles(this.cliManager, {
          session: args.session,
          path: args.path || '/content',
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        });
      }

      case 'app_colab_rm': {
        await this.reloadAndSync();
        return deleteColabFile(this.cliManager, {
          session: args.session,
          path: args.path,
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        });
      }

      case 'app_colab_inspect_before_stop': {
        await this.reloadAndSync();
        return inspectColabRuntimeBeforeStop(this.cliManager, {
          session: args.session,
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        });
      }

      case 'app_colab_drive_status': {
        await this.reloadAndSync();
        const du = this.store.config.colabMonitor?.driveDirectUpload || {};
        return this.adcDriveStatusCache.getStatus({
          quotaProject: args.quotaProject !== undefined ? args.quotaProject : du.quotaProject || '',
          forceRefresh: Boolean(args.forceRefresh),
        });
      }

      case 'app_colab_upload_to_drive': {
        await this.reloadAndSync();
        const du = this.store.config.colabMonitor?.driveDirectUpload || {};
        const uploadStartedMs = Date.now();
        const uploadStartedIso = new Date(uploadStartedMs).toISOString();
        const res = await uploadColabFileDirectToDrive(this.cliManager, {
          session: args.session,
          remotePath: args.remotePath,
          filename: args.filename || '',
          folderId: args.folderId || du.folderId || '',
          folderName: args.folderName || du.folderName || undefined,
          quotaProject: du.quotaProject || '',
          authMode: this._getColabAuthMode(),
          secrets: this.store.getAllSecretValues(),
        });
        void this.store
          .appendRun(
            buildColabTraceRecord({
              action: 'upload_to_drive',
              status: res?.ok ? 'succeeded' : 'failed',
              startedAt: uploadStartedIso,
              durationMs: Math.max(0, Date.now() - uploadStartedMs),
              error: res?.ok ? '' : safeShortMessage(res?.error || '', this.store.getAllSecretValues(), 160),
              pluginVersion: this.pluginVersion,
              hostSurface: this.hostProfile,
            }),
            { skipTokenStats: true },
          )
          .catch(() => {});
        if (
          res.ok &&
          res.createdFolder &&
          res.folderId &&
          !du.folderId &&
          this.router.getActiveRunsSummary().length === 0
        ) {
          await this.store
            .updateColabMonitor({
              driveDirectUpload: { ...du, folderId: res.folderId },
            })
            .catch(() => {});
        }
        return { ...res, config: this.store.getConfig() };
      }

      case 'app_export_colab_presets': {
        await this.reloadAndSync();
        const exported = this.store.exportColabPresets(this.pluginVersion, {
          presetId: args.presetId || '',
        });
        return {
          ok: true,
          payload: exported,
          jsonText: JSON.stringify(exported, null, 2),
          presetCount: exported.presets.length,
        };
      }

      case 'app_import_colab_presets': {
        const res = await this.store.importColabPresets(args.jsonText ?? args.payload, {
          mode: args.mode || 'merge',
        });
        this._emitTriggersChanged();
        return { ok: true, ...res, config: this.store.getConfig() };
      }

      case 'app_refresh_provider_quotas': {
        await this.reloadAndSync();
        const ttlSec = Math.max(
          DEFAULT_BALANCE_TTL_SEC,
          this.store.config.failover?.agyUsageCacheSec || DEFAULT_BALANCE_TTL_SEC,
        );
        const requestedIds = Array.isArray(args.providerIds) && args.providerIds.length > 0
          ? args.providerIds
          : args.providerId
            ? [args.providerId]
            : null;
        const targets = requestedIds
          ? requestedIds.map((id) => this._getOwnProvider(id)).filter((p) => p && p.kind === 'payg')
          : Object.values(this.store.config.providers).filter((p) => p && p.kind === 'payg' && p.enabled);
        const { results } = await this.providerBalanceCache.refreshProvidersBatch(
          targets.map((provider) => ({
            provider,
            baseUrl: this._getEffectiveBaseUrl(provider),
            keyEntries: this.store.secrets.keys[provider.id] || [],
            balanceAuth: this.store.getBalanceAuth(provider.id),
          })),
          {
            ttlSec,
            forceRefresh: args.forceRefresh !== false,
          },
        );
        const refreshedProviderIds = results
          .filter((r) => r && r.ok && !r.rateLimited && !r.lastError)
          .map((r) => r.providerId);
        const failedProviderIds = results
          .filter((r) => r && (!r.ok || r.rateLimited || r.lastError))
          .map((r) => r.providerId);
        const firstErr = results.find((r) => r && (r.lastError || (!r.ok && r.error)));

        let packyGroupSynced = false;
        let latestPackyCatalog = null;
        if (args.forceRefresh !== false && (this.router?.getActiveRunsSummary?.().length || 0) === 0) {
          for (const provider of targets) {
            if ((this.router?.getActiveRunsSummary?.().length || 0) !== 0) break;
            if (!isPackyCodeProvider(provider, this._getEffectiveBaseUrl(provider))) continue;
            const balanceAuth = this.store.getBalanceAuth(provider.id);
            if (!balanceAuth?.systemAccessToken || !balanceAuth?.userId) continue;
            const pool = this.store.secrets.keys[provider.id] || [];
            const hasPendingGroup = pool.some(
              (k) => k && (!k.tokenGroup || k.groupSource === '' || k.groupSource === 'inferred'),
            );
            if (!args.providerId && !hasPendingGroup) continue;
            const syncRes = await syncPackyConsoleGroups({
              store: this.store,
              providerId: provider.id,
              providerBalanceCache: this.providerBalanceCache,
              fetchModelsForProvider: (pid, sec) => this._fetchModelsForProvider(pid, sec),
              logger: this.logger,
              refreshConsoleSourced: Boolean(args.providerId),
              canWrite: () => (this.router?.getActiveRunsSummary?.().length || 0) === 0,
            }).catch(() => null);
            if (syncRes?.ok && syncRes.matchedCount > 0) packyGroupSynced = true;
            if (syncRes?.packyCatalog) latestPackyCatalog = syncRes.packyCatalog;
          }
        }

        return {
          ok: true,
          providerQuotas: this.providerBalanceCache.getAll(),
          refreshedProviderIds,
          failedProviderIds,
          refreshError: firstErr?.lastError || firstErr?.error || '',
          ...(packyGroupSynced ? { keys: this.store.getPublicKeys(), config: this.store.getConfig() } : {}),
          ...(latestPackyCatalog ? { packyCatalog: latestPackyCatalog } : {}),
        };
      }

      case 'app_save_routing': {
        const prevConfig = this.store.config;
        const prevSnapshot = prevConfig?.routing ? { ...prevConfig.routing } : {};
        const prevStage1 = getActiveStagePrompt({ routing: prevSnapshot }, 'overall');
        const prevScenarioJson = JSON.stringify(prevSnapshot.scenarioPresets || []);
        const routingPatch = args.routing && typeof args.routing === 'object' ? args.routing : args;
        const updated = await this.store.updateRouting(routingPatch, args.failover);
        await this._onAfterSaveRouting({ routing: prevSnapshot }, this.store.config);
        const nextStage1 = getActiveStagePrompt(this.store.config, 'overall');
        const nextScenarioJson = JSON.stringify(this.store.config?.routing?.scenarioPresets || []);
        if (nextStage1 !== prevStage1 || nextScenarioJson !== prevScenarioJson) {
          this._emitTriggersChanged();
        }
        this._emitConfigChanged();
        const extraFields = typeof this._getSaveRoutingExtras === 'function' ? this._getSaveRoutingExtras() : {};
        return {
          ok: true,
          ...updated,
          ...(extraFields && typeof extraFields === 'object' ? extraFields : {}),
          config: this.store.getConfig(),
          cooldowns: this.store.getAllCooldowns(),
        };
      }

      case 'app_add_provider': {
        const tpl =
          args.templateId && args.templateId !== 'custom'
            ? findProviderTemplate(args.templateId, { templates: this._providerTemplates })
            : null;
        const resolvedName = String(args.name ?? tpl?.name ?? '').trim();
        const added = await this.store.addProvider({ ...args, name: resolvedName });
        this._emitConfigChanged();
        return {
          ok: true,
          provider: added,
          config: this.store.getConfig(),
          keys: this.store.getPublicKeys(),
          balanceAuth: this.store.getPublicBalanceAuth(),
          cooldowns: this.store.getAllCooldowns(),
        };
      }

      case 'app_save_provider': {
        const providerId = String(args.providerId || '');
        const patch = args.patch && typeof args.patch === 'object' ? args.patch : args;
        const saved = await this.store.updateProvider(providerId, patch);
        if (
          'baseUrl' in patch ||
          'wireApi' in patch ||
          'enabled' in patch ||
          'consoleUrl' in patch ||
          'balanceUserId' in patch ||
          'tokenGroup' in patch
        ) {
          this.providerBalanceCache.deleteProvider(providerId);
        }
        if (saved?.cli === 'opencode' && saved.enabled === false) {
          this.opencodeQuotaCache.clear();
        }
        this._emitConfigChanged();
        return {
          ok: true,
          provider: saved,
          config: this.store.getConfig(),
          keys: this.store.getPublicKeys(),
          balanceAuth: this.store.getPublicBalanceAuth(),
          cooldowns: this.store.getAllCooldowns(),
          opencodeQuota: this.opencodeQuotaCache.getCached(),
          providerQuotas: this.providerBalanceCache.getAll(),
        };
      }

      case 'app_delete_provider': {
        const id = String(args.providerId || '');
        const deletedProv = this._getOwnProvider(id);
        await this.store.deleteProvider(id);
        this.providerBalanceCache.deleteProvider(id);
        if (deletedProv?.cli === 'opencode') {
          this.opencodeQuotaCache.clear();
        }
        this._emitConfigChanged();
        return {
          ok: true,
          config: this.store.getConfig(),
          keys: this.store.getPublicKeys(),
          balanceAuth: this.store.getPublicBalanceAuth(),
          cooldowns: this.store.getAllCooldowns(),
          opencodeQuota: this.opencodeQuotaCache.getCached(),
          providerQuotas: this.providerBalanceCache.getAll(),
        };
      }

      case 'app_save_balance_auth': {
        const id = String(args.providerId || '');
        const provider = this._getOwnProvider(id);
        if (!provider) throw new Error(`Unknown provider: ${id}`);
        const shouldClear = args.action === 'clear' || Boolean(args.clearToken);
        if (shouldClear) {
          await this.store.clearBalanceCredentials(id);
        } else {
          await this.store.setBalanceCredentials(id, {
            systemAccessToken: args.systemAccessToken,
            userId: args.userId ?? args.balanceUserId,
            consoleUrl: args.consoleUrl,
          });
        }
        this.providerBalanceCache.deleteProvider(id);
        const updatedProvider = this._getOwnProvider(id);
        const balanceAuth = this.store.getBalanceAuth(id);
        let quotaResult = null;
        let consoleGroupSync = null;
        if (!shouldClear && balanceAuth?.systemAccessToken && balanceAuth?.userId) {
          quotaResult = await this.providerBalanceCache
            .refreshProvider({
              provider: updatedProvider,
              baseUrl: this._getEffectiveBaseUrl(updatedProvider),
              keyEntries: this.store.secrets.keys[id] || [],
              balanceAuth,
              forceRefresh: true,
            })
            .catch(() => null);
          if (isPackyCodeProvider(updatedProvider, this._getEffectiveBaseUrl(updatedProvider))) {
            consoleGroupSync = await syncPackyConsoleGroups({
              store: this.store,
              providerId: id,
              providerBalanceCache: this.providerBalanceCache,
              fetchModelsForProvider: (pid, sec) => this._fetchModelsForProvider(pid, sec),
              logger: this.logger,
              refreshConsoleSourced: true,
              canWrite: () => (this.router?.getActiveRunsSummary?.().length || 0) === 0,
            }).catch(() => null);
          }
        }
        return {
          ok: true,
          config: this.store.getConfig(),
          keys: this.store.getPublicKeys(),
          balanceAuth: this.store.getPublicBalanceAuth(),
          providerQuotas: this.providerBalanceCache.getAll(),
          quotaResult,
          consoleGroupSync,
          ...(consoleGroupSync?.packyCatalog ? { packyCatalog: consoleGroupSync.packyCatalog } : {}),
        };
      }

      case 'app_get_packy_catalog': {
        const pricingRes = await fetchPackyPricingCatalog({ forceRefresh: Boolean(args.forceRefresh) });
        if (!pricingRes.ok || !pricingRes.payload) {
          throw new Error(pricingRes.error || 'Failed to fetch PackyCode pricing catalog.');
        }
        const summary = extractPackyCatalogSummary(pricingRes.payload, {
          tokenGroup: args.tokenGroup || '',
          wireApi: args.wireApi || '',
        });
        this._packyCatalog = summary;
        this._packyCatalogAtMs = Date.now();
        return { ok: true, cached: pricingRes.cached, catalog: summary };
      }

      case 'app_fetch_models': {
        await this.reloadAndSync();
        const providerId = String(args.providerId || '');
        const res = await this._fetchModelsForProvider(providerId);
        if (!res.ok) {
          return {
            ok: false,
            providerId,
            models: [],
            error: res.error || 'Failed to fetch models.',
            config: this.store.getConfig(),
          };
        }
        this._emitConfigChanged();
        return {
          ok: true,
          providerId,
          models: res.models,
          ...(res.packyCatalog ? { packyCatalog: res.packyCatalog } : {}),
          configWriteSkipped: Boolean(res.configWriteSkipped),
          config: this.store.getConfig(),
        };
      }

      case 'app_manage_keys': {
        const providerId = String(args.providerId || '');
        const action = String(args.action || '');
        let bulkStats = null;
        let autoSync = null;
        let packyCatalog = null;
        if (action === 'add') {
          const hasManualGroups =
            (Array.isArray(args.tokenGroups) && args.tokenGroups.length > 0) || Boolean(args.tokenGroup);
          const { added } = await this.store.addKey(providerId, {
            label: args.label,
            secret: args.secret,
            tokenGroup: args.tokenGroup,
            tokenGroups: args.tokenGroups,
            groupSource: hasManualGroups ? 'manual' : '',
          });
          autoSync = await syncAfterKeysAdded({
            store: this.store,
            providerId,
            addedKeyIds: added?.id ? [added.id] : [],
            providerBalanceCache: this.providerBalanceCache,
            opencodeQuotaCache: this.opencodeQuotaCache,
            opencodeEffortsCache: this.opencodeEffortsCache,
            fetchModelsForProvider: (pid, sec) => this._fetchModelsForProvider(pid, sec),
            logger: this.logger,
            canWrite: () => (this.router?.getActiveRunsSummary?.().length || 0) === 0,
          }).catch(() => null);
          if (autoSync?.packyCatalog) packyCatalog = autoSync.packyCatalog;
        } else if (action === 'bulk_import') {
          const hasManualGroups =
            (Array.isArray(args.tokenGroups) && args.tokenGroups.length > 0) || Boolean(args.tokenGroup);
          const imported = await this.store.bulkImportKeys(providerId, args.rawText ?? args.text ?? '', {
            tokenGroup: args.tokenGroup,
            tokenGroups: args.tokenGroups,
            groupSource: hasManualGroups ? 'manual' : '',
          });
          bulkStats = { addedCount: imported.addedCount, skippedCount: imported.skippedCount };
          if (imported.addedKeyIds?.length > 0) {
            autoSync = await syncAfterKeysAdded({
              store: this.store,
              providerId,
              addedKeyIds: imported.addedKeyIds,
              providerBalanceCache: this.providerBalanceCache,
              opencodeQuotaCache: this.opencodeQuotaCache,
              opencodeEffortsCache: this.opencodeEffortsCache,
              fetchModelsForProvider: (pid, sec) => this._fetchModelsForProvider(pid, sec),
              logger: this.logger,
              canWrite: () => (this.router?.getActiveRunsSummary?.().length || 0) === 0,
            }).catch(() => null);
            if (autoSync?.packyCatalog) packyCatalog = autoSync.packyCatalog;
          }
        } else if (action === 'set_group') {
          await this.store.updateKeyMeta(providerId, args.keyId, {
            ...(args.tokenGroups !== undefined
              ? { tokenGroups: args.tokenGroups, groupSource: 'manual' }
              : args.tokenGroup !== undefined
                ? { tokenGroup: args.tokenGroup, groupSource: 'manual' }
                : {}),
            ...(args.confirmGroup ? { confirmGroup: true } : {}),
          });
          const p = this._getOwnProvider(providerId);
          if (p && isPackyCodeProvider(p, this._getEffectiveBaseUrl(p))) {
            const catRes = await this._fetchModelsForProvider(providerId).catch(() => null);
            if (catRes?.packyCatalog) packyCatalog = catRes.packyCatalog;
          }
        } else if (action === 'update') {
          await this.store.updateKeyMeta(providerId, args.keyId, {
            label: args.label,
            enabled: args.enabled,
            resetState: args.resetState,
            ...(args.tokenGroups !== undefined
              ? { tokenGroups: args.tokenGroups, groupSource: 'manual' }
              : args.tokenGroup !== undefined
                ? { tokenGroup: args.tokenGroup, groupSource: 'manual' }
                : {}),
            ...(args.confirmGroup ? { confirmGroup: true } : {}),
          });
          if (args.tokenGroups !== undefined || args.tokenGroup !== undefined || args.confirmGroup) {
            const p = this._getOwnProvider(providerId);
            if (p && isPackyCodeProvider(p, this._getEffectiveBaseUrl(p))) {
              const catRes = await this._fetchModelsForProvider(providerId).catch(() => null);
              if (catRes?.packyCatalog) packyCatalog = catRes.packyCatalog;
            }
          }
        } else if (action === 'rename') {
          await this.store.updateKeyMeta(providerId, args.keyId, { label: args.label });
        } else if (action === 'toggle') {
          await this.store.updateKeyMeta(providerId, args.keyId, { enabled: Boolean(args.enabled) });
        } else if (action === 'reset') {
          await this.store.updateKeyMeta(providerId, args.keyId, { resetState: true });
        } else if (action === 'delete') {
          await this.store.deleteKey(providerId, args.keyId);
        } else if (action === 'move') {
          if (args.direction !== 'up' && args.direction !== 'down') {
            throw new Error('direction must be up or down.');
          }
          await this.store.moveKey(providerId, args.keyId, args.direction);
        } else if (action === 'reorder') {
          await this.store.reorderKeys(providerId, args.orderedKeyIds ?? args.orderedIds ?? args.keyIds ?? []);
        } else if (action === 'set_rotation') {
          const mode = args.rotationMode;
          if (mode !== 'ordered' && mode !== 'round_robin') {
            throw new Error('rotationMode must be ordered or round_robin.');
          }
          const targetProv = this._getOwnProvider(providerId);
          if (!targetProv) throw new Error(`Unknown provider: ${providerId}`);
          if (targetProv.kind !== 'payg') {
            throw new Error('Only pay-as-you-go providers support key rotation mode.');
          }
          await this.store.updateProvider(providerId, { rotationMode: mode }, { preserveCooldowns: true });
        } else {
          throw new Error(`Unknown key action: ${action}`);
        }
        if (['delete', 'update', 'toggle', 'reset', 'set_group'].includes(action)) {
          this.providerBalanceCache.deleteProvider(providerId);
          if (this._getOwnProvider(providerId)?.cli === 'opencode') {
            this.opencodeQuotaCache.clear();
          }
        } else if (
          (action === 'add' || action === 'bulk_import') &&
          this.providerBalanceCache.getAll()?.[providerId]?.errorCode === 'no_key' &&
          !autoSync?.balanceOk
        ) {
          this.providerBalanceCache.deleteProvider(providerId);
        }
        this._emitConfigChanged();
        return {
          ok: true,
          providerId,
          ...(bulkStats || {}),
          ...(autoSync ? { autoSync: { ...autoSync, packyCatalog: undefined } } : {}),
          ...(packyCatalog ? { packyCatalog } : {}),
          keys: this.store.getPublicKeys(),
          config: this.store.getConfig(),
          opencodeQuota: this.opencodeQuotaCache.getCached(),
          providerQuotas: this.providerBalanceCache.getAll(),
        };
      }

      case 'app_test_key': {
        await this.reloadAndSync();
        const providerId = String(args.providerId || '');
        const keyId = String(args.keyId || '');
        const provider = this._getOwnProvider(providerId);
        const keyEntry = this.store.getSecretKeyById(providerId, keyId);
        if (!provider || !keyEntry) throw new Error('Provider or key not found.');

        const effBaseUrl = this._getEffectiveBaseUrl(provider);
        const isUnifiedPacky = isUnifiedPackyProvider(provider, effBaseUrl);
        const keyGroups = getKeyEffectivePackyGroups(keyEntry);
        const packyCompliance = getPackyGroupCompliance(provider, effBaseUrl, {
          tokenGroupOverride: keyGroups[0] || '',
          autoGroups: keyEntry.autoGroups || null,
          keyTokenGroups: keyGroups,
        });

        const canWriteNow = () => (this.router?.getActiveRunsSummary?.().length || 0) === 0;
        let writeSkipped = false;
        if (
          isUnifiedPacky ||
          packyCompliance.skipHttpProbe ||
          (packyCompliance.isPacky &&
            (keyEntry.groupSource === 'inferred' || (!provider.tokenGroup && keyGroups.length === 0)))
        ) {
          const started = Date.now();
          const tokenRes = await queryPackyTokenUsage({
            consoleUrl: provider.consoleUrl || PACKYCODE_CONSOLE_URL,
            apiKey: keyEntry.secret,
          });
          const latencyMs = Math.max(1, Date.now() - started);
          const cliInfo = packyCompliance.requiredCli
            ? await this.cliManager.resolveExecutable(packyCompliance.requiredCli)
            : null;
          const cliReady = packyCompliance.requiredCli ? Boolean(cliInfo) : true;

          if (tokenRes.ok || tokenRes.errorCode === 'unsupported') {
            const directGroups =
              Array.isArray(tokenRes.directGroups) && tokenRes.directGroups.length > 0
                ? tokenRes.directGroups
                : tokenRes.directGroup
                  ? [tokenRes.directGroup]
                  : [];
            if (
              tokenRes.ok &&
              (tokenRes.tokenName || tokenRes.expiresAt || (directGroups.length > 0 && keyEntry.groupSource !== 'manual'))
            ) {
              if (canWriteNow()) {
                await this.store.updateKeyMeta(providerId, keyId, {
                  ...(tokenRes.tokenName ? { tokenName: tokenRes.tokenName } : {}),
                  ...(tokenRes.expiresAt ? { expiresAt: tokenRes.expiresAt } : {}),
                  ...(directGroups.length > 0 && keyEntry.groupSource !== 'manual'
                    ? { tokenGroup: directGroups[0], tokenGroups: directGroups, groupSource: 'api' }
                    : {}),
                  ...(Array.isArray(tokenRes.directAutoGroups) && tokenRes.directAutoGroups.length > 0 && keyEntry.groupSource !== 'manual'
                    ? { autoGroups: tokenRes.directAutoGroups }
                    : {}),
                }).catch(() => {});
              } else {
                writeSkipped = true;
              }
            }
            if (
              tokenRes.ok &&
              directGroups.length === 0 &&
              keyEntry.groupSource !== 'manual'
            ) {
              const bAuth = this.store.getBalanceAuth(providerId);
              if (bAuth?.systemAccessToken && bAuth?.userId) {
                if (canWriteNow()) {
                  const sRes = await syncPackyConsoleGroups({
                    store: this.store,
                    providerId,
                    providerBalanceCache: this.providerBalanceCache,
                    fetchModelsForProvider: (pid, sec) => this._fetchModelsForProvider(pid, sec),
                    logger: this.logger,
                    canWrite: canWriteNow,
                  }).catch(() => null);
                  if (sRes?.configWriteSkipped) writeSkipped = true;
                } else {
                  writeSkipped = true;
                }
              }
            }
            const catRes = await this._fetchModelsForProvider(providerId);
            if (tokenRes.ok || cliReady) {
              if (canWriteNow()) {
                await this._safeRecordKeyOutcome(providerId, keyId, { ok: true, latencyMs });
              } else {
                writeSkipped = true;
              }
              if (tokenRes.ok) {
                await this.providerBalanceCache
                  .refreshProvider({
                    provider,
                    baseUrl: effBaseUrl,
                    keyEntries: this.store.secrets.keys[providerId] || [],
                    balanceAuth: this.store.getBalanceAuth(providerId),
                    forceRefresh: true,
                  })
                  .catch(() => {});
              }
              const warning =
                !cliReady && packyCompliance.requiredCli
                  ? `Required CLI "${packyCompliance.requiredCli}" is not installed or logged in.`
                  : tokenRes.errorCode === 'unsupported'
                    ? 'Console token usage endpoint is unsupported; verified via pricing catalog.'
                    : '';
              return {
                ok: true,
                skippedHttpProbe: true,
                requiredCli: packyCompliance.requiredCli,
                cliReady,
                ...(warning ? { warning } : {}),
                latencyMs,
                modelCount: catRes.models?.length || 0,
                ...(catRes.packyCatalog ? { packyCatalog: catRes.packyCatalog } : {}),
                configWriteSkipped: Boolean(catRes.configWriteSkipped || writeSkipped || !canWriteNow()),
                error: '',
                keys: this.store.getPublicKeys(),
                config: this.store.getConfig(),
                providerQuotas: this.providerBalanceCache.getAll(),
              };
            }
          }

          const failure = classifyFailure(
            {
              status: tokenRes.status,
              message: tokenRes.error,
              secrets: this.store.getAllSecretValues(),
            },
            this.store.config.failover,
          );
          if (canWriteNow()) {
            await this._safeRecordKeyOutcome(providerId, keyId, { ok: false, latencyMs, failure });
          } else {
            writeSkipped = true;
          }
          return {
            ok: false,
            skippedHttpProbe: true,
            requiredCli: packyCompliance.requiredCli,
            cliReady,
            latencyMs,
            configWriteSkipped: Boolean(writeSkipped || !canWriteNow()),
            error: safeShortMessage(tokenRes.error || 'PackyCode key verification failed', [keyEntry.secret], 180),
            keys: this.store.getPublicKeys(),
            config: this.store.getConfig(),
            providerQuotas: this.providerBalanceCache.getAll(),
          };
        }

        const authCheck = await verifyAuthenticatedKeyEndpoint({
          baseUrl: effBaseUrl,
          apiKey: keyEntry.secret,
          provider,
        });
        if (authCheck.checked && !authCheck.ok) {
          const failure = classifyFailure(
            {
              status: authCheck.status,
              headers: authCheck.headers,
              message: authCheck.error,
              timedOut: authCheck.timedOut,
              secrets: this.store.getAllSecretValues(),
            },
            this.store.config.failover,
          );
          if (canWriteNow()) {
            await this._safeRecordKeyOutcome(providerId, keyId, {
              ok: false,
              latencyMs: authCheck.latencyMs,
              failure,
            });
          } else {
            writeSkipped = true;
          }
          return {
            ok: false,
            latencyMs: authCheck.latencyMs,
            modelCount: 0,
            configWriteSkipped: Boolean(writeSkipped || !canWriteNow()),
            error: safeShortMessage(authCheck.error, [keyEntry.secret], 180),
            keys: this.store.getPublicKeys(),
            config: this.store.getConfig(),
            opencodeQuota: this.opencodeQuotaCache.getCached(),
            providerQuotas: this.providerBalanceCache.getAll(),
          };
        }

        let res = await fetchHttpModels({
          baseUrl: effBaseUrl,
          apiKey: keyEntry.secret,
          wireApi: provider.wireApi,
          providerId,
        });
        if (!res.ok && authCheck.checked && authCheck.ok && provider.cli === 'opencode') {
          const cliCat = await fetchOpencodeModelsFromCli(this.cliManager, keyEntry.secret).catch(() => null);
          res = {
            ok: true,
            models: cliCat?.ok ? cliCat.models : [],
            latencyMs: authCheck.latencyMs || res.latencyMs,
            status: authCheck.status,
            error: '',
          };
        }
        const latencyMs = authCheck.checked && authCheck.ok ? authCheck.latencyMs || res.latencyMs : res.latencyMs;
        if (res.ok) {
          if (canWriteNow()) {
            await this._safeRecordKeyOutcome(providerId, keyId, { ok: true, latencyMs });
          } else {
            writeSkipped = true;
          }
          const needsModelPersist =
            Array.isArray(res.models) &&
            res.models.length > 0 &&
            (!Array.isArray(provider.fetchedModels) || provider.fetchedModels.length === 0);
          if (needsModelPersist) {
            if (canWriteNow()) {
              await this.store
                .updateProvider(
                  providerId,
                  {
                    fetchedModels: res.models,
                    ...(Array.isArray(provider.selectedModels) && provider.selectedModels.length > 0
                      ? {}
                      : { selectedModels: res.models.slice(0, 8) }),
                  },
                  { preserveCooldowns: true },
                )
                .catch(() => {});
            } else {
              writeSkipped = true;
            }
          }
          if (provider.kind === 'payg') {
            await this.providerBalanceCache
              .refreshProvider({
                provider,
                baseUrl: effBaseUrl,
                keyEntries: this.store.secrets.keys[providerId] || [],
                balanceAuth: this.store.getBalanceAuth(providerId),
                forceRefresh: true,
              })
              .catch(() => {});
          } else if (provider.cli === 'opencode') {
            await this.opencodeQuotaCache.getQuota({ forceRefresh: true }).catch(() => {});
          }
          return {
            ok: true,
            latencyMs,
            modelCount: res.models?.length || 0,
            configWriteSkipped: Boolean(writeSkipped || !canWriteNow()),
            error: '',
            keys: this.store.getPublicKeys(),
            config: this.store.getConfig(),
            opencodeQuota: this.opencodeQuotaCache.getCached(),
            providerQuotas: this.providerBalanceCache.getAll(),
          };
        }

        const failure = classifyFailure(
          {
            status: res.status,
            headers: res.headers,
            message: res.error,
            timedOut: res.timedOut,
            secrets: this.store.getAllSecretValues(),
          },
          this.store.config.failover,
        );
        if (canWriteNow()) {
          await this._safeRecordKeyOutcome(providerId, keyId, { ok: false, latencyMs, failure });
        } else {
          writeSkipped = true;
        }
        return {
          ok: false,
          latencyMs,
          modelCount: res.models?.length || 0,
          configWriteSkipped: Boolean(writeSkipped || !canWriteNow()),
          error: safeShortMessage(res.error || 'Key verification failed', [keyEntry.secret], 180),
          keys: this.store.getPublicKeys(),
          config: this.store.getConfig(),
          opencodeQuota: this.opencodeQuotaCache.getCached(),
          providerQuotas: this.providerBalanceCache.getAll(),
        };
      }

      case 'app_cli_detect': {
        await this.reloadAndSync();
        const checkLatest = Boolean(args.checkLatest);
        if (args.cliId && Object.hasOwn(CLI_SPECS, args.cliId)) {
          const one = await this.cliManager.detectOne(args.cliId, { forceRefresh: true, checkLatest });
          return {
            ok: true,
            cli: one,
            clis: this.cliManager.getCachedStates(),
            homebrewAvailable: isHomebrewAvailableOnHost(),
          };
        }
        const includeHidden = args.includeHidden !== false;
        const forceRefresh = args.forceRefresh !== undefined ? Boolean(args.forceRefresh) : includeHidden;
        const clis = await this.cliManager.detectAll({
          forceRefresh,
          checkLatest,
          includeHidden: Boolean(args.includeHidden || forceRefresh || checkLatest),
        });
        return { ok: true, clis, homebrewAvailable: isHomebrewAvailableOnHost() };
      }

      case 'app_cli_set_path': {
        const cliId = String(args.cliId || '');
        if (!Object.hasOwn(CLI_SPECS, cliId)) throw new Error(`Unknown CLI: ${cliId}`);
        const rawPath = String(args.path ?? '').trim();
        const check = validateConfiguredCliPath(rawPath);
        if (!check.ok) throw new Error(check.error || 'Invalid CLI path.');
        await this.store.setCliPath(cliId, check.path);
        if (cliId === 'colab') {
          this.colabQuotaCache.clear();
          this.colabIdleTracker.clearAll();
          this.colabOverviewCache.clearAll();
          this.providerBalanceCache.setColabQuotaSnapshot(null);
          await this.providerBalanceCache.flush().catch(() => {});
        }
        const det = await this.cliManager
          .detectOne(cliId, { forceRefresh: true, checkLatest: false })
          .catch(() => null);
        return { ok: true, cli: det, clis: this.cliManager.getCachedStates(), config: this.store.getConfig() };
      }

      case 'app_cli_set_homebrew': {
        await this.store.updatePreferHomebrew(Boolean(args.preferHomebrew));
        const clis = await this.cliManager
          .detectAll({ forceRefresh: true, checkLatest: false })
          .catch(() => this.cliManager.getCachedStates());
        return { ok: true, config: this.store.getConfig(), clis };
      }

      case 'app_cli_install': {
        const cliId = String(args.cliId || '');
        if (!Object.hasOwn(CLI_SPECS, cliId)) throw new Error(`Unknown CLI: ${cliId}`);
        const job = this.cliManager.startInstallJob(cliId, {
          preferHomebrew:
            typeof args.preferHomebrew === 'boolean'
              ? args.preferHomebrew
              : this.store.config.preferHomebrew !== false,
        });
        return { ok: true, job, clis: this.cliManager.getCachedStates(), config: this.store.getConfig() };
      }

      case 'app_cli_uninstall': {
        const cliId = String(args.cliId || '');
        if (!Object.hasOwn(CLI_SPECS, cliId)) throw new Error(`Unknown CLI: ${cliId}`);
        const job = this.cliManager.startUninstallJob(cliId);
        return { ok: true, job, clis: this.cliManager.getCachedStates() };
      }

      case 'app_cli_job_status': {
        const cliId = args.cliId ? String(args.cliId) : '';
        const jobs = Object.fromEntries(
          Object.keys(CLI_SPECS)
            .map((id) => [id, this.cliManager.getJob(id)])
            .filter(([, j]) => Boolean(j)),
        );
        return {
          ok: true,
          job: cliId ? this.cliManager.getJob(cliId) : null,
          jobs,
          clis: this.cliManager.getCachedStates(),
        };
      }

      case 'app_manage_triggers': {
        await this.reloadAndSync();
        const action = String(args.action || '');
        if (action === 'add') {
          await this.store.addTrigger(args.phrase);
        } else if (action === 'toggle') {
          if (typeof args.enabled !== 'boolean') throw new Error('enabled must be boolean.');
          await this.store.toggleTrigger(args.id, args.enabled);
        } else if (action === 'delete') {
          await this.store.deleteTrigger(args.id);
        } else if (action === 'set_mode') {
          await this.store.updateTriggerMode(args.mode ?? args.triggerMode);
        } else {
          throw new Error(`Unknown trigger action: ${action}`);
        }
        this._emitTriggersChanged();
        this._emitConfigChanged();
        return { ok: true, config: this.store.getConfig() };
      }

      case 'app_export_config': {
        await this.reloadAndSync();
        return { ok: true, backup: this.store.exportSafeConfig(this.pluginVersion) };
      }

      case 'app_import_config': {
        let rawInput;
        if (args.backup !== undefined) {
          rawInput = args.backup;
        } else if (typeof args.jsonText === 'string') {
          try {
            rawInput = JSON.parse(args.jsonText);
          } catch {
            throw new Error('配置参数错误');
          }
        } else {
          rawInput = args.raw ?? args;
        }
        const prevRepo = String(this.store.config.updater?.repo || '');
        const prevCliPaths = { ...(this.store.config.cliPaths || {}) };
        const prevPreferHomebrew = this.store.config.preferHomebrew !== false;
        const config = await this.store.importSafeConfig(rawInput, {
          currentPluginVersion: this.pluginVersion,
        });
        this.providerBalanceCache.clear();
        this.opencodeQuotaCache.clear();
        this.colabQuotaCache.clear();
        this.colabIdleTracker.clearAll();
        this.colabOverviewCache.clearAll();
        this.agyQuotaCache.clear();
        this._logIssuesCache = null;
        if (String(config.updater?.repo || '') !== prevRepo) {
          this._resetReleaseCheckerCache();
        }
        await this._onImportConfigReset();
        const nextPreferHomebrew = config.preferHomebrew !== false;
        for (const cliId of Object.keys(CLI_SPECS)) {
          const prevPath = prevCliPaths[cliId] || '';
          const nextPath = config.cliPaths?.[cliId] || '';
          const cachedPath = this.cliManager.cache?.get?.(cliId)?.state?.customPath || '';
          if (prevPath !== nextPath || cachedPath !== nextPath || prevPreferHomebrew !== nextPreferHomebrew) {
            this.cliManager.invalidate(cliId);
          }
        }
        await this.providerBalanceCache.flush().catch(() => {});
        this.logger.configure(config.logging);
        if (config.logging?.enabled !== false) {
          await this.logger.rotateAndPrune().catch(() => {});
        }
        this._emitTriggersChanged();
        this._emitConfigChanged();
        return {
          ok: true,
          config,
          keys: this.store.getPublicKeys(),
          balanceAuth: this.store.getPublicBalanceAuth(),
          cooldowns: this.store.getAllCooldowns(),
          clis: this.cliManager.getCachedStates(),
          ...this._getExtraStateFields({ includeStatic: false }),
          agyQuota: this.agyQuotaCache.getCached(),
          opencodeQuota: this.opencodeQuotaCache.getCached(),
          colabQuota: this.colabQuotaCache.getCached(),
          colabOverview: this.colabOverviewCache.getDisplaySnapshot({ colabQuota: this.colabQuotaCache.getCached() }),
          providerQuotas: this.providerBalanceCache.getAll(),
          updaterStatus: this._getUpdaterStatus(),
          loggingMeta: await this.logger.getStats().catch(() => null),
        };
      }

      case 'app_cancel_run': {
        if (args.runId !== undefined && args.runId !== null) {
          const rid = String(args.runId).trim();
          if (!rid) throw new Error('runId must not be empty when specified.');
          const res = this.router.cancelActiveRun(rid);
          return {
            ok: true,
            ...res,
            activeRun: this.router.getActiveRunSummary(),
            activeRuns: this.router.getActiveRunsSummary(),
          };
        }
        const res = this.router.cancelActiveRun();
        return {
          ok: true,
          ...res,
          activeRun: this.router.getActiveRunSummary(),
          activeRuns: this.router.getActiveRunsSummary(),
        };
      }

      case 'app_clear_runs': {
        await this.store.clearRuns();
        this.router.clearCompletedRuns();
        return { ok: true, runs: [] };
      }

      case 'app_get_token_stats': {
        await this.reloadAndSync();
        return this.store.getTokenStats({
          range: args.range,
          source: args.source,
          stage: args.stage,
          query: args.query,
          sessionId: args.sessionId,
          sortBy: args.sortBy,
          limit: args.limit,
        });
      }

      case 'app_clear_token_stats': {
        await this.reloadAndSync();
        return this.store.clearTokenStats({
          mode: args.mode,
          preset: args.preset,
          fromTs: args.fromTs,
          toTs: args.toTs,
          dryRun: Boolean(args.dryRun),
        });
      }

      case 'app_get_diagnostics': {
        await this.reloadAndSync();
        const secrets = this.store.getAllSecretValues();
        const rawStats = await this.store
          .getTokenStats({ range: '1d', source: this.hostProfile === 'agy' ? 'workflow' : 'all' })
          .catch(() => null);
        const tokenStatsSummary = rawStats
          ? {
              range: rawStats.range || '1d',
              totals: rawStats.summary || null,
              stageBreakdown: rawStats.stageBreakdown || null,
              topProviders: (Array.isArray(rawStats.providers) ? rawStats.providers : []).slice(0, 6),
            }
          : null;
        const logIssues = await this.logger?.summarizeRecentIssues?.({ secrets }).catch(() => null);
        const report = buildDiagnosticsReport({
          pluginVersion: this.pluginVersion,
          config: this.store.getConfig(),
          publicKeys: this.store.getPublicKeys(),
          cliStates: this.cliManager.getCachedStates(),
          agyQuota: this.agyQuotaCache.getCached(),
          opencodeQuota: this.opencodeQuotaCache.getCached(),
          colabQuota: this.colabQuotaCache.getCached(),
          colabOverview: this.colabOverviewCache.getDisplaySnapshot({ colabQuota: this.colabQuotaCache.getCached() }),
          providerQuotas: this.providerBalanceCache.getAll(),
          runs: this.store.getRuns(),
          tokenStatsSummary,
          logIssues,
          secrets,
        });
        report.hostProfile = this.hostProfile;
        return { ok: true, diagnostics: report, report };
      }

      case 'app_save_updater': {
        await this.reloadAndSync();
        const prevRepo = String(this.store.config.updater?.repo || '');
        const updater = await this.store.updateUpdater({
          repo: args.repo,
          channel: args.channel,
        });
        if (String(updater?.repo || '') !== prevRepo) {
          this._resetReleaseCheckerCache();
        }
        return {
          ok: true,
          updater,
          config: this.store.getConfig(),
          updaterStatus: this._getUpdaterStatus(),
        };
      }

      case 'app_save_logging': {
        const loggingPatch = args.logging && typeof args.logging === 'object' ? args.logging : args;
        const logging = await this.store.updateLogging(loggingPatch);
        this.logger.configure(logging);
        this._logIssuesCache = null;
        if (logging.enabled !== false) {
          await this.logger.rotateAndPrune().catch(() => {});
        }
        return {
          ok: true,
          logging,
          loggingMeta: await this.logger.getStats().catch(() => null),
          logIssues: await this._getLogIssuesCached({ force: true }),
          config: this.store.getConfig(),
        };
      }

      case 'app_get_logs': {
        await this.reloadAndSync();
        const result = await this.logger.readRecent({
          level: args.level || 'all',
          category: args.category || 'all',
          limit: Math.min(500, Math.max(1, Number(args.limit) || 200)),
        });
        return {
          ok: true,
          ...result,
          loggingMeta: await this.logger.getStats().catch(() => null),
          logIssues: await this._getLogIssuesCached(),
        };
      }

      case 'app_clear_logs': {
        const res = await this.logger.clearLogs();
        return {
          ok: true,
          deletedCount: res.deletedCount,
          entries: [],
          loggingMeta: await this.logger.getStats().catch(() => null),
          logIssues: await this._getLogIssuesCached({ force: true }),
        };
      }

      case 'app_check_update': {
        const status = await this._checkUpdate(args.repo || '');
        return { ok: true, updaterStatus: status };
      }

      case 'app_update_status':
        return { ok: true, updaterStatus: this._getUpdaterStatus() };

      case 'app_set_language': {
        const config = await this.store.updateUiLanguage(args.language);
        return { ok: true, config };
      }

      default:
        throw new Error(`Unknown RPC endpoint: ${endpoint}`);
    }
  }

  async shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._shuttingDown = true;
    this._shutdownPromise = (async () => {
      try {
        this._colabExecController?.abort();
        this._colabCreateController?.abort();
        this.router?.cancelActiveRun?.();
        await this.router?.waitForAllActiveRuns?.(1500).catch(() => {});
        await killAllActiveChildren().catch(() => {});
        await Promise.allSettled([
          this.store?.flushWrites?.(),
          this.logger?.flush?.(),
          this.providerBalanceCache?.flush?.(),
        ]);
      } finally {
        this._triggerListeners.clear();
        this._configListeners.clear();
      }
    })();
    return this._shutdownPromise;
  }
}
