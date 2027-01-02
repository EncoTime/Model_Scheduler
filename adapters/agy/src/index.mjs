/**
 * Model_Scheduler MCP Server Entry Point.
 * Exposes:
 *   - Model-visible orchestration tools: open_scheduler_console, get_routing_summary, run_detail_plan, run_code_implement, poll_scheduler_run
 *   - App-only management tools (visibility: ["app"]): hidden from the LLM so keys & admin actions stay strictly local to UI
 *   - ui://model-scheduler/app.html resource (MIME text/html;profile=mcp-app)
 */

import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { AgyQuotaCache, evaluateAgyQuotaGate } from '#core/agy-quota.mjs';
import { resolveSafeHomedir } from '#core/runners/base.mjs';
import { buildColabTraceRecord, buildPolicyTraceRecord } from '#core/shared/trace-metrics.mjs';
import { DEFAULT_BALANCE_TTL_SEC, ProviderBalanceCache, queryPackyTokenUsage } from '#core/balance.mjs';
import { fetchHttpModels, verifyAuthenticatedKeyEndpoint } from '#core/catalog.mjs';
import { CLI_SPECS, CliManager, validateConfiguredCliPath } from '#core/cli-manager.mjs';
import { buildDiagnosticsReport } from '#agy/diagnostics.mjs';
import { classifyFailure } from '#core/failures.mjs';
import {
  ColabQuotaCache,
  DEFAULT_COLAB_QUOTA_TTL_SEC,
  fetchColabUsageFromCli,
} from '#core/colab-quota.mjs';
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
} from '#core/colab-ops.mjs';
import {
  AdcDriveStatusCache,
  getAdcDriveStatus,
  uploadColabFileDirectToDrive,
} from '#core/colab-drive.mjs';
import { PluginLogger } from '#core/logger.mjs';
import {
  DEFAULT_OPENCODE_QUOTA_TTL_SEC,
  fetchOpencodeGoUsage,
  OpencodeModelEffortsCache,
  OpencodeQuotaCache,
} from '#core/opencode-quota.mjs';
import {
  buildUnifiedPackyGroupModelsUpdate,
  syncAfterKeysAdded,
  syncPackyConsoleGroups,
} from '#core/key-sync.mjs';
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
} from '#core/packycode.mjs';
import { PROVIDER_TEMPLATES, WIRE_API_OPTIONS } from '#core/provider-templates.mjs';
import { safeShortMessage } from '#core/redactor.mjs';
import { ModelRouter } from '#core/router.mjs';
import {
  buildStage1PromptBlock,
  buildStage2DetailPlanPrompt,
  buildStage3ImplementPrompt,
  getActiveStagePrompt,
  summarizeStagePrompts,
} from '#core/stage-prompts.mjs';
import {
  buildScenarioPresetsIndexBlock,
  buildScenarioStage1PromptBlock,
  evaluateScenarioPresetCompatibility,
  findScenarioPresetById,
  resolveStagePromptForRun,
  summarizeScenarioPresets,
} from '#core/scenario-presets.mjs';
import { isSameEntryPath, killAllActiveChildren } from '#core/runners/base.mjs';
import { fetchAgyModelsFromCli, fetchAgyUsageFromCli, sweepStaleAgyTmp } from '#core/runners/agy-runner.mjs';
import { fetchPiModelsFromCli } from '#core/runners/pi-runner.mjs';
import { sweepStaleClaudeTmp } from '#core/runners/claude-runner.mjs';
import { sweepStaleCodexTmp } from '#core/runners/codex-runner.mjs';
import { sweepStaleDshTmp } from '#core/runners/dsh-runner.mjs';
import { fetchOpencodeModelsFromCli } from '#core/runners/opencode-runner.mjs';
import { sweepStalePiTmp } from '#core/runners/pi-runner.mjs';
import {
  getEffectiveBaseUrl,
  resolveHostDataSurface,
  resolveOrchestratorYieldForMode,
  SchedulerStore,
} from '#agy/store.mjs';
import { getActiveTriggerPhrases, hasCustomTriggers, syncSkillTriggers } from '#agy/triggers.mjs';
import { parseGithubRepo, PluginUpdater } from '#agy/updater.mjs';

export const PLUGIN_VERSION = '3.7.1';
export const APP_URI = 'ui://model-scheduler/app.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';
const CONFIG_LOCKED_WHILE_RUNNING_MSG =
  '当前有任务运行中，暂不可修改相关配置，请等待任务完成或先中止任务';

const APP_ONLY_META = { ui: { visibility: ['app'] } };
const CONSOLE_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Model Scheduler', hideFloatingComposer: true },
      { type: 'global', title: 'Model Scheduler' },
    ],
  },
};

function parseCliArgs(argv) {
  const args = { dataDir: '', uiHtml: '' };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--data_dir=')) args.dataDir = token.slice('--data_dir='.length);
    else if (token === '--data_dir' && argv[i + 1]) args.dataDir = argv[++i];
    else if (token.startsWith('--ui_html=')) args.uiHtml = token.slice('--ui_html='.length);
    else if (token === '--ui_html' && argv[i + 1]) args.uiHtml = argv[++i];
  }
  return args;
}

function defaultDataDir() {
  const home = resolveSafeHomedir();
  return (
    process.env.MODEL_SCHEDULER_DATA_DIR ||
    (home ? join(home, '.gemini', 'antigravity', 'plugin_data', 'model-scheduler') : join(tmpdir(), 'model-scheduler'))
  );
}

function resolveUiHtmlPath(explicitPath) {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  if (process.env.MODEL_SCHEDULER_UI_HTML && existsSync(process.env.MODEL_SCHEDULER_UI_HTML)) {
    return process.env.MODEL_SCHEDULER_UI_HTML;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', 'ui', 'app.html'),
    resolve(here, '..', '..', 'dist', 'plugin', 'ui', 'app.html'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0];
}

function okResult(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function errResult(message, extra = {}) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { ok: false, error: message, ...extra },
  };
}

function resolvePluginRoot() {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..');
}

const skillSyncChains = new Map();

function enqueueSkillSyncTask(skillPath, task) {
  const prev = skillSyncChains.get(skillPath) || Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  skillSyncChains.set(skillPath, tail);
  tail.then(() => {
    if (skillSyncChains.get(skillPath) === tail) skillSyncChains.delete(skillPath);
  });
  return run;
}

export { isSameEntryPath };

export function resolveEffectiveConversationId(explicitId, extra) {
  const candidates = [
    explicitId,
    extra?._meta?.conversationId,
    extra?._meta?.rootConversationId,
    extra?._meta?.sessionId,
    extra?.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

async function validateWorkspaceDir(workspacePath, secrets = []) {
  const trimmed = String(workspacePath ?? '').trim();
  if (!trimmed || /[\r\n\0]/u.test(trimmed)) {
    return { ok: false, error: 'workspacePath must be an existing absolute directory path.' };
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
    return { ok: false, error: 'workspacePath must not be a UNC or network share path.' };
  }
  const isAbsHost =
    process.platform === 'win32'
      ? /^[a-zA-Z]:[\\/]/u.test(trimmed)
      : trimmed.startsWith('/') && !trimmed.startsWith('//');
  if (!isAbsHost || !isAbsolute(trimmed)) {
    return { ok: false, error: 'workspacePath must be an existing absolute directory path.' };
  }
  try {
    const st = await stat(trimmed);
    if (!st.isDirectory()) {
      return { ok: false, error: `workspacePath is not a directory: ${safeShortMessage(trimmed, secrets, 120)}` };
    }
    return { ok: true, path: trimmed };
  } catch {
    return { ok: false, error: `workspacePath does not exist: ${safeShortMessage(trimmed, secrets, 120)}` };
  }
}

export async function createSchedulerServer({
  dataDir,
  uiHtmlPath,
  pluginRoot,
  hostSurface: explicitSurface,
  listPluginsImpl = null,
} = {}) {
  const surfaceInfo = resolveHostDataSurface(dataDir || '');
  const effectiveDataDir = surfaceInfo.canonicalDataDir || defaultDataDir();
  const hostSurface = explicitSurface || surfaceInfo.hostSurface || 'app';
  const isNestedDepth = Number(process.env.MODEL_SCHEDULER_DEPTH || 0) >= 1;
  const isNestedCliSession =
    isNestedDepth && (hostSurface === 'cli' || process.env.MODEL_SCHEDULER_NO_SKILL_SYNC === '1');

  const store = new SchedulerStore(effectiveDataDir, { hostSurface });
  const providerBalanceCache = new ProviderBalanceCache({
    cacheFilePath: join(effectiveDataDir, 'quota-cache.json'),
    hostSurface,
    lockFn: (fn) => store._withCrossProcessLock(fn),
  });
  await Promise.all([store.init(), providerBalanceCache.init()]);

  const cliManager = new CliManager(store);
  const logger = new PluginLogger({
    defaultDir: join(effectiveDataDir, 'logs'),
    config: store.config.logging,
    getSecrets: () => store.getAllSecretValues(),
    getSecretVariants: () => store.getExpandedSecretVariants(),
    hostSurface,
  });
  logger.info('plugin', 'server.start', `Model Scheduler v${PLUGIN_VERSION} MCP server initialized`, {
    surface: hostSurface,
    nestedDepth: Number(process.env.MODEL_SCHEDULER_DEPTH || 0),
    level: logger.config.level,
    retentionHours: logger.config.retentionHours,
    customDirConfigured: Boolean(logger.config.dir),
  });
  // Defer non-critical log pruning & stale temp cleanup so MCP handshake stays instant.
  // Skip redundant background sweeps & subprocess spawns in nested `agy -p` (`MODEL_SCHEDULER_DEPTH >= 1`) sessions.
  void logger.init().catch(() => {});
  if (!isNestedCliSession) {
    void sweepStaleAgyTmp(effectiveDataDir).catch(() => {});
    void sweepStaleClaudeTmp(effectiveDataDir).catch(() => {});
    void sweepStaleCodexTmp(effectiveDataDir).catch(() => {});
    void sweepStaleDshTmp(effectiveDataDir).catch(() => {});
    void sweepStalePiTmp(effectiveDataDir).catch(() => {});
  }

  const agyQuotaCache = new AgyQuotaCache(() => fetchAgyUsageFromCli(cliManager), {
    initialSnapshot: providerBalanceCache.getAgyQuotaSnapshot(),
    onUpdate: (snap) => providerBalanceCache.setAgyQuotaSnapshot(snap),
  });
  const pickUsableKeySecret = (providerId) => {
    const healthy = store.selectCandidateKeys(providerId, Date.now(), { advanceCursor: false })[0]?.secret;
    if (healthy) return healthy;
    const pool = Object.hasOwn(store.secrets.keys, providerId) ? store.secrets.keys[providerId] || [] : [];
    return pool.find((k) => k && k.enabled !== false && k.status !== 'invalid' && k.secret)?.secret || '';
  };

  const resolveOpencodeApiKey = () => {
    const ocProviders = Object.values(store.config.providers).filter((p) => p && p.cli === 'opencode' && p.enabled);
    for (const p of ocProviders) {
      const k = pickUsableKeySecret(p.id);
      if (k) return k;
    }
    return '';
  };
  const opencodeQuotaCache = new OpencodeQuotaCache(
    () => fetchOpencodeGoUsage({ apiKey: resolveOpencodeApiKey() }),
    {
      initialSnapshot: providerBalanceCache.getOpencodeQuotaSnapshot(),
      onUpdate: (snap) => providerBalanceCache.setOpencodeQuotaSnapshot(snap),
    },
  );
  const colabQuotaCache = new ColabQuotaCache(
    () =>
      fetchColabUsageFromCli(cliManager, {
        authMode: store.config.colabMonitor?.authMode === 'adc' ? 'adc' : 'oauth2',
        secrets: store.getAllSecretValues(),
      }),
    {
      initialSnapshot: providerBalanceCache.getColabQuotaSnapshot(),
      onUpdate: (snap) => providerBalanceCache.setColabQuotaSnapshot(snap),
    },
  );
  let activeColabExecController = null;
  let activeColabCreateController = null;
  let activeColabCreateProgress = null;
  const cancelActiveColabCreate = () => {
    if (!activeColabCreateController) return false;
    try {
      activeColabCreateController.abort();
      return true;
    } catch {
      return false;
    }
  };
  const cancelActiveColabExec = () => {
    if (!activeColabExecController) return false;
    try {
      activeColabExecController.abort();
      return true;
    } catch {
      return false;
    }
  };
  const getColabAuthMode = () => (store.config.colabMonitor?.authMode === 'adc' ? 'adc' : 'oauth2');
  const colabIdleTracker = new ColabIdleTracker();
  const adcDriveStatusCache = new AdcDriveStatusCache(getAdcDriveStatus);
  const colabOverviewCache = new ColabOverviewCache({
    listSessions: () => listColabSessions(cliManager, { authMode: getColabAuthMode(), secrets: store.getAllSecretValues() }),
    getWhoami: () => getColabWhoami(cliManager, { authMode: getColabAuthMode(), secrets: store.getAllSecretValues() }),
    getSessionCreatedAt: (session) =>
      getColabSessionCreatedAt(cliManager, { session, authMode: getColabAuthMode(), secrets: store.getAllSecretValues() }),
    initialSnapshot: providerBalanceCache.getExtraQuotaSnapshot('colabOverview'),
    onUpdate: (snap) => providerBalanceCache.setExtraQuotaSnapshot('colabOverview', snap),
  });
  const opencodeEffortsCache = new OpencodeModelEffortsCache();
  const effectivePluginRoot = pluginRoot || resolvePluginRoot();
  const router = new ModelRouter({ store, cliManager, agyQuotaCache, opencodeEffortsCache, logger, pluginVersion: PLUGIN_VERSION });
  const policyTraceCooldowns = new Map();
  const guardConfigWritable = (endpoint = '') => {
    const activeRuns = router.getActiveRunsSummary();
    if (activeRuns.length > 0) {
      const key = String(endpoint || 'config');
      const now = Date.now();
      const lastTs = policyTraceCooldowns.get(key) || 0;
      if (now - lastTs > 10_000 && typeof store?.appendRun === 'function') {
        policyTraceCooldowns.set(key, now);
        const nowIso = new Date(now).toISOString();
        void Promise.resolve(
          store.appendRun(
            {
              id: `policy-${randomBytes(4).toString('hex')}`,
              stage: 'policy',
              mode: 'serial',
              status: 'aborted',
              startedAt: nowIso,
              completedAt: nowIso,
              hostSurface: 'app',
              pluginVersion: PLUGIN_VERSION,
              policyReason: 'config_locked',
              durationMs: 0,
              attempts: [],
              error: endpoint ? `Blocked ${endpoint} while run active.` : 'Blocked config mutation while run active.',
            },
            { skipTokenStats: true },
          ),
        ).catch(() => {});
      }
      return errResult(CONFIG_LOCKED_WHILE_RUNNING_MSG, {
        code: 'CONFIG_LOCKED_WHILE_RUNNING',
        activeRunCount: activeRuns.length,
        activeRuns,
      });
    }
    return null;
  };
  const normalizedListPluginsImpl =
    typeof listPluginsImpl === 'function'
      ? async () => {
          const result = await listPluginsImpl();
          if (Array.isArray(result)) return result;
          if (result && typeof result === 'object' && Array.isArray(result.plugins)) return result.plugins;
          return result;
        }
      : listPluginsImpl;
  const updater = new PluginUpdater({
    currentVersion: PLUGIN_VERSION,
    pluginRoot: effectivePluginRoot,
    store,
    cliManager,
    listPluginsImpl: normalizedListPluginsImpl,
  });

  const resolveSkillSyncPath = () =>
    resolve(effectivePluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md');
  const runSerializedSkillSync = async ({ ensureChannel = false } = {}) => {
    if (process.env.MODEL_SCHEDULER_NO_SKILL_SYNC === '1') {
      return {
        synced: false,
        skippedManaged: false,
        activePhrases: getActiveTriggerPhrases(store.config.triggers),
      };
    }
    if (ensureChannel && !updater._channelResolved) {
      let syncTimer = null;
      try {
        await Promise.race([
          updater.resolveInstallChannel().catch(() => {}),
          new Promise((r) => {
            syncTimer = setTimeout(r, 1500);
            syncTimer.unref?.();
          }),
        ]);
      } finally {
        if (syncTimer) clearTimeout(syncTimer);
      }
    }
    // Re-read the latest persisted config inside the serialized section so rapid toggles
    // cannot commit stale SKILL.md frontmatter from an earlier queued snapshot.
    const latestConfig = store.config;
    const latestTriggers = latestConfig.triggers;
    const latestTriggerMode = latestConfig.triggerMode;
    const yieldToOrchestrator = resolveOrchestratorYieldForMode(latestConfig, latestTriggerMode);
    if (updater.installChannel?.managed) {
      return {
        synced: false,
        skippedManaged: true,
        activePhrases: getActiveTriggerPhrases(latestTriggers),
      };
    }
    if (ensureChannel && !updater._channelResolved) {
      return {
        synced: false,
        skippedUnresolved: true,
        activePhrases: getActiveTriggerPhrases(latestTriggers),
      };
    }
    return syncSkillTriggers(effectivePluginRoot, latestTriggers, {
      triggerMode: latestTriggerMode,
      yieldToOrchestrator,
    });
  };
  const syncSkillTriggersIfAllowed = async (
    _triggers,
    _triggerMode,
    { ensureChannel = false } = {},
  ) => {
    const skillPath = resolveSkillSyncPath();
    return enqueueSkillSyncTask(skillPath, () => runSerializedSkillSync({ ensureChannel }));
  };

  // Sync persisted custom trigger phrases into SKILL.md on startup (survives plugin upgrades).
  // Passive startup sync is skipped for nested CLI runs, Marketplace-managed read-only plugin roots,
  // and instances with only default triggers so CLI/managed installs never clobber or mutate PLUGIN_ROOT.
  const activeYield = resolveOrchestratorYieldForMode(store.config, store.config.triggerMode);
  if (
    process.env.MODEL_SCHEDULER_NO_SKILL_SYNC !== '1' &&
    Number(process.env.MODEL_SCHEDULER_DEPTH || 0) < 1 &&
    hasCustomTriggers(store.config.triggers, store.config.triggerMode, {
      yieldToOrchestrator: activeYield,
    })
  ) {
    await syncSkillTriggersIfAllowed(store.config.triggers, store.config.triggerMode, {
      ensureChannel: true,
      yieldToOrchestrator: activeYield,
    }).catch((err) => {
      logger.warn('plugin', 'triggers.sync.failed', `Initial SKILL.md trigger sync failed: ${err?.message || err}`);
    });
  }

  // Non-blocking initial local CLI detection, OpenCode model effort capability warmup, & Marketplace install-channel detection
  // (skipped in nested `agy -p` child runs to eliminate redundant subprocess spawns / network work per task)
  const initialCliDetectPromise = !isNestedCliSession
    ? cliManager.detectAll({ forceRefresh: false, checkLatest: false }).catch((err) => {
        logger.warn('plugin', 'cli.detect.startup_failed', `Initial CLI detection failed: ${err?.message || err}`);
      })
    : null;
  if (!isNestedCliSession) {
    void updater.resolveInstallChannel().catch(() => {});
    if (Object.values(store.config.providers).some((p) => p && p.cli === 'opencode' && p.enabled)) {
      void opencodeEffortsCache.refresh({ forceRefresh: false }).catch(() => {});
    }
  }

  const syncLoggerFromStore = () => {
    const next = store.config?.logging;
    if (!next || typeof next !== 'object') return;
    const cur = logger.config;
    if (
      cur.enabled !== (next.enabled !== false) ||
      cur.level !== next.level ||
      cur.retentionHours !== next.retentionHours ||
      String(cur.dir || '') !== String(next.dir || '')
    ) {
      logger.configure(next);
      cachedLogIssues = { version: -1, dir: '', atMs: 0, data: null };
    }
  };
  const reloadAndSync = async () => {
    await store.reloadIfChanged();
    syncLoggerFromStore();
  };
  const LOGGING_META_TTL_MS = 3_000;
  let cachedLoggingMeta = { version: -1, atMs: 0, stats: null };
  const getLoggingMetaCached = async () => {
    const now = Date.now();
    const version = typeof logger.getStatsVersion === 'function' ? logger.getStatsVersion() : -1;
    if (
      version >= 0 &&
      cachedLoggingMeta.version === version &&
      cachedLoggingMeta.stats &&
      now - cachedLoggingMeta.atMs < LOGGING_META_TTL_MS
    ) {
      return cachedLoggingMeta.stats;
    }
    const stats = await logger.getStats();
    const afterVersion = typeof logger.getStatsVersion === 'function' ? logger.getStatsVersion() : -1;
    if (afterVersion === version) {
      cachedLoggingMeta = { version: afterVersion, atMs: Date.now(), stats };
    }
    return stats;
  };
  const LOG_ISSUES_TTL_MS = 10_000;
  let cachedLogIssues = { version: -1, dir: '', atMs: 0, data: null };
  const getLogIssuesCached = async ({ force = false } = {}) => {
    const now = Date.now();
    const version = typeof logger.getStatsVersion === 'function' ? logger.getStatsVersion() : -1;
    const dir = String(logger.getEffectiveDir?.() || logger.config?.dir || '');
    if (
      !force &&
      cachedLogIssues.data &&
      cachedLogIssues.version === version &&
      cachedLogIssues.dir === dir &&
      now - cachedLogIssues.atMs < LOG_ISSUES_TTL_MS
    ) {
      return cachedLogIssues.data;
    }
    const data =
      typeof logger.summarizeRecentIssues === 'function'
        ? await logger
            .summarizeRecentIssues({ limit: 300, maxGroups: 15, secrets: store.getAllSecretValues() })
            .catch(() => null)
        : null;
    const afterVersion = typeof logger.getStatsVersion === 'function' ? logger.getStatsVersion() : -1;
    if (afterVersion === version) {
      cachedLogIssues = { version: afterVersion, dir, atMs: Date.now(), data };
    }
    return data;
  };
  const safeRecordKeyOutcome = (providerId, keyId, outcome) =>
    store.recordKeyOutcome(providerId, keyId, outcome).catch((err) => {
      logger.warn(
        'plugin',
        'key.test.outcome_persist_failed',
        `Failed to persist key outcome: ${safeShortMessage(err?.message || String(err), store.getAllSecretValues())}`,
        { providerId, keyId },
      );
    });

  const getOwnProvider = (providerId) =>
    typeof providerId === 'string' && Object.hasOwn(store.config.providers, providerId)
      ? store.config.providers[providerId]
      : null;

  const buildFullState = async ({ includeStatic = true, includeLoggingMeta = true } = {}) => {
    // Wait briefly for in-flight channel detection and initial CLI detection (already started on boot)
    // so Marketplace UI hiding and cold-start CLI readiness are accurate without blocking slow hosts.
    const waits = [];
    if (!updater._channelResolved) {
      waits.push(
        Promise.race([
          updater.resolveInstallChannel().catch(() => {}),
          new Promise((r) => {
            const t = setTimeout(r, 800);
            t.unref?.();
          }),
        ]),
      );
    }
    if (
      initialCliDetectPromise &&
      Object.values(cliManager.getCachedStates()).some((c) => c && c.checkedAt === null)
    ) {
      waits.push(
        Promise.race([
          initialCliDetectPromise,
          new Promise((r) => {
            const t = setTimeout(r, 1500);
            t.unref?.();
          }),
        ]),
      );
    }
    if (waits.length > 0) await Promise.all(waits);
    return {
      hostSurface,
      pluginVersion: PLUGIN_VERSION,
      config: store.getConfig(),
      ...(includeStatic
        ? {
            providerTemplates: PROVIDER_TEMPLATES,
            wireApiOptions: WIRE_API_OPTIONS,
            packyMeta: {
              endpoints: PACKYCODE_ENDPOINTS,
              consoleUrl: PACKYCODE_CONSOLE_URL,
              docsUrl: PACKYCODE_DOCS_URL,
              pricingUrl: PACKYCODE_PRICING_PAGE_URL,
              monitorUrl: PACKYCODE_MONITOR_URL,
            },
          }
        : {}),
      keys: store.getPublicKeys(),
      balanceAuth: store.getPublicBalanceAuth(),
      cooldowns: store.getAllCooldowns(),
      clis: cliManager.getCachedStates(),
      agyQuota: agyQuotaCache.getCached(),
      opencodeQuota: opencodeQuotaCache.getCached(),
      colabQuota: colabQuotaCache.getCached(),
      colabOverview: colabOverviewCache.getDisplaySnapshot({ colabQuota: colabQuotaCache.getCached() }),
      providerQuotas: providerBalanceCache.getAll(),
      updaterStatus: updater.getState(),
      ...(includeLoggingMeta === false
        ? {}
        : {
            loggingMeta: await getLoggingMetaCached(),
            logIssues: await getLogIssuesCached(),
          }),
      activeRun: router.getActiveRunSummary(),
      activeRuns: router.getActiveRunsSummary(),
      runs: store.getRuns(),
    };
  };

  const fetchModelsForProvider = async (providerId, explicitKeySecret = '') => {
    const provider = Object.hasOwn(store.config.providers, providerId) ? store.config.providers[providerId] : null;
    if (!provider) return { ok: false, models: [], error: `Unknown provider: ${providerId}` };

    const effBaseUrl = getEffectiveBaseUrl(provider);
    const packyCompliance = getPackyGroupCompliance(provider, effBaseUrl);

    let res;
    if (provider.cli === 'agy') {
      res = await fetchAgyModelsFromCli(cliManager);
    } else if (provider.cli === 'pi' && provider.kind === 'subscription') {
      res = await fetchPiModelsFromCli(cliManager);
    } else if (provider.cli === 'opencode') {
      const keySecret = explicitKeySecret || pickUsableKeySecret(providerId);
      if (keySecret && effBaseUrl) {
        res = await fetchHttpModels({
          baseUrl: effBaseUrl,
          apiKey: keySecret,
          wireApi: provider.wireApi,
          providerId,
        });
      }
      if (!res || !res.ok) {
        res = await fetchOpencodeModelsFromCli(cliManager, keySecret);
      }
    } else if (packyCompliance.isPacky) {
      // PackyCode: prefer official public `/api/pricing` catalog (works reliably even when `/v1/models` fails on Codex/CC
      // and avoids sending forbidden third-party HTTP probes with `cc`/`codex`/`codex-sale` restricted or ungrouped keys).
      const isUnifiedPacky = isUnifiedPackyProvider(provider, effBaseUrl);
      const pricingRes = await fetchPackyPricingCatalog();
      if (pricingRes.ok && pricingRes.payload) {
        const summary = extractPackyCatalogSummary(pricingRes.payload, {
          tokenGroup: isUnifiedPacky ? '' : packyCompliance.group || provider.tokenGroup,
          wireApi: isUnifiedPacky ? '' : provider.wireApi,
        });
        if (isUnifiedPacky) {
          const keyEntries = Object.hasOwn(store.secrets.keys, providerId)
            ? store.secrets.keys[providerId] || []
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
            error: summary.models.length > 0 ? '' : `No compatible models found for group "${packyCompliance.group || 'all'}".`,
          };
        }
      }
      if ((!res || !res.ok) && !packyCompliance.skipHttpProbe && !isUnifiedPacky) {
        const pool = Object.hasOwn(store.secrets.keys, providerId)
          ? store.secrets.keys[providerId] || []
          : [];
        const keySecret = explicitKeySecret || pickUsableKeySecret(providerId);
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
      const keySecret = explicitKeySecret || pickUsableKeySecret(providerId);
      res = await fetchHttpModels({
        baseUrl: effBaseUrl,
        apiKey: keySecret,
        wireApi: provider.wireApi,
        providerId,
      });
    }

    if (res.ok) {
      if (router.getActiveRunsSummary().length === 0) {
        const latestProvider = getOwnProvider(providerId);
        const existingSelected = Array.isArray(latestProvider?.selectedModels)
          ? latestProvider.selectedModels
          : Array.isArray(provider.selectedModels)
            ? provider.selectedModels
            : [];
        const nextSelected = res.selectedModelsUnion
          ? res.selectedModelsUnion
          : existingSelected.length > 0
            ? existingSelected
            : res.models.slice(0, 8);
        try {
          await store.updateProvider(
            providerId,
            {
              fetchedModels: res.models,
              selectedModels: nextSelected,
              ...(res.groupModels ? { groupModels: res.groupModels } : {}),
              modelsFetchedAt: new Date().toISOString(),
            },
            { preserveCooldowns: true },
          );
        } catch (updateErr) {
          res = { ...res, configWriteSkipped: true };
          logger.warn(
            'plugin',
            'models.fetch.persist_failed',
            `Skipped saving fetched models for ${provider.name}: ${updateErr?.message || String(updateErr)}`,
            { providerId },
          );
        }
      } else {
        res = { ...res, configWriteSkipped: true };
      }
      logger.info('plugin', 'models.fetch', `Fetched ${res.models.length} models for ${provider.name}`, {
        providerId,
        count: res.models.length,
        ...(res.configWriteSkipped ? { configWriteSkipped: true } : {}),
      });
    } else {
      logger.warn('plugin', 'models.fetch.failed', `Failed to fetch models for ${provider.name}: ${res.error || 'unknown'}`, {
        providerId,
      });
    }
    return res;
  };

  const server = new McpServer({
    name: 'Model_Scheduler',
    version: PLUGIN_VERSION,
  });

  // ---- UI Resource (mtime+size-cached in memory so repeated opens cost zero disk reads) ----
  const UI_RESOURCE_META = {
    ui: {
      prefersBorder: false,
      permissions: {
        clipboardWrite: {},
      },
      csp: {
        connectDomains: [],
        resourceDomains: [],
        frameDomains: [],
        baseUriDomains: [],
      },
    },
  };
  const resolvedUiHtmlPath = resolveUiHtmlPath(uiHtmlPath);
  let cachedUiHtml = { path: '', mtimeMs: 0, size: 0, html: '' };
  server.registerResource(
    'model-scheduler-app',
    APP_URI,
    {
      title: 'Model Scheduler Console',
      description: '9-tab multilingual Antigravity MCP App console for priority model scheduling, providers, API keys, official CLIs, optional Colab workbench, custom triggers, config backup, logging, and diagnostics.',
      mimeType: MCP_APP_MIME,
      _meta: UI_RESOURCE_META,
    },
    async () => {
      const htmlPath = resolvedUiHtmlPath;
      let html = '<!doctype html><html><body><p>Model Scheduler UI bundle missing. Run npm run build.</p></body></html>';
      try {
        const st = await stat(htmlPath);
        if (
          cachedUiHtml.path === htmlPath &&
          cachedUiHtml.mtimeMs === st.mtimeMs &&
          cachedUiHtml.size === st.size &&
          cachedUiHtml.html
        ) {
          html = cachedUiHtml.html;
        } else {
          html = await readFile(htmlPath, 'utf8');
          cachedUiHtml = { path: htmlPath, mtimeMs: st.mtimeMs, size: st.size, html };
        }
      } catch {
        // fallback message above
      }
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: MCP_APP_MIME,
            text: html,
            _meta: UI_RESOURCE_META,
          },
        ],
      };
    },
  );

  // ---- Model-visible Tools ----

  const DEFAULT_SYNC_WAIT_MS = 140_000; // Safely below Antigravity's 180s MCP tool call deadline
  const PARALLEL_DETACH_WAIT_MS = 1_500;

  function makeProgressCallback(extra) {
    const progressToken = extra?._meta?.progressToken;
    const validToken =
      (typeof progressToken === 'string' && progressToken.length > 0) ||
      (typeof progressToken === 'number' && Number.isFinite(progressToken));
    if (!validToken || typeof extra?.sendNotification !== 'function') return null;
    return ({ progress, message }) => {
      if (extra?.signal?.aborted) return;
      Promise.resolve()
        .then(() =>
          extra.sendNotification({
            method: 'notifications/progress',
            params: { progressToken, progress, message },
          }),
        )
        .catch(() => {});
    };
  }

  const MAX_COMPACT_GIT_FILES = 50;
  function compactRunMeta(result) {
    if (!result || typeof result !== 'object') return result;
    const { output: _omittedDuplicateOutput, git, ...meta } = result;
    if (Array.isArray(result.persistenceWarnings) && result.persistenceWarnings.length > 0) {
      meta.persistenceWarnings = result.persistenceWarnings;
    }
    if (!git || typeof git !== 'object') return meta;
    const newly = Array.isArray(git.newlyChangedFiles) ? git.newlyChangedFiles : [];
    const pre = Array.isArray(git.preExistingFiles) ? git.preExistingFiles : [];
    const outOfScope = Array.isArray(git.outOfScopeChangedFiles) ? git.outOfScopeChangedFiles : [];
    return {
      ...meta,
      git: {
        isGitRepo: Boolean(git.isGitRepo),
        newlyChangedFiles: newly.slice(0, MAX_COMPACT_GIT_FILES),
        newlyChangedFileCount: newly.length,
        ...(newly.length > MAX_COMPACT_GIT_FILES ? { newlyChangedFilesTruncated: true } : {}),
        preExistingFileCount: pre.length,
        ...(outOfScope.length > 0
          ? {
              outOfScopeChangedFiles: outOfScope.slice(0, MAX_COMPACT_GIT_FILES),
              outOfScopeChangedFileCount: outOfScope.length,
              outOfScopeChangedFilesTruncated: outOfScope.length > MAX_COMPACT_GIT_FILES,
            }
          : {}),
      },
    };
  }

  const MAX_MCP_RESULT_BYTES = 512 * 1024;
  const MCP_TRUNCATION_MARKER =
    '\n\n[Output truncated to fit 512 KiB MCP tool result budget; inspect workspace files or enable file logging for full details.]';

  function sliceUtf8Safe(text, maxBytes) {
    const str = String(text ?? '');
    if (maxBytes <= 0 || !str) return '';
    if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
    let lo = 0;
    let hi = str.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (Buffer.byteLength(str.slice(0, mid), 'utf8') <= maxBytes) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    let cut = lo;
    if (cut > 0) {
      const code = str.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    return str.slice(0, cut);
  }

  function formatCappedOutput(header, body, meta) {
    const safeHeader = String(header ?? '');
    const safeBody = String(body ?? '');
    const full = safeHeader + safeBody;
    if (Buffer.byteLength(full, 'utf8') <= MAX_MCP_RESULT_BYTES) {
      return { text: full, meta };
    }
    const headerBytes = Buffer.byteLength(safeHeader, 'utf8');
    const markerBytes = Buffer.byteLength(MCP_TRUNCATION_MARKER, 'utf8');
    const bodyBudget = Math.max(0, MAX_MCP_RESULT_BYTES - headerBytes - markerBytes);
    const truncatedBody = sliceUtf8Safe(safeBody, bodyBudget);
    const nextMeta = meta && typeof meta === 'object' ? { ...meta, outputTruncated: true } : meta;
    return { text: `${safeHeader}${truncatedBody}${MCP_TRUNCATION_MARKER}`, meta: nextMeta };
  }

  function formatCompletedRunResponse(stage, result) {
    const trace = (result.attempts || [])
      .map((a) => `${a.providerId}(${a.model}): ${a.outcome}${a.failureKind ? `[${a.failureKind}]` : ''}`)
      .join(' -> ');
    const stageLabel = stage === 'plan' ? 'Stage 2 Detail Planning' : 'Stage 3 Implementation';
    const meta = compactRunMeta(result);
    if (result.finishReason) meta.finishReason = String(result.finishReason);
    if (result.outputTruncated || result.finishReason === 'length') meta.outputTruncated = true;
    if (result.fallbackFromMode) meta.fallbackFromMode = String(result.fallbackFromMode);
    if (Array.isArray(result.git?.ambiguousSiblingChangedFiles) && result.git.ambiguousSiblingChangedFiles.length > 0) {
      meta.ambiguousSiblingChangedFiles = result.git.ambiguousSiblingChangedFiles.slice(0, 50);
    }
    if (result.git?.truncated) meta.gitTruncated = true;
    if (Array.isArray(result.persistenceWarnings) && result.persistenceWarnings.length > 0) {
      meta.persistenceWarnings = result.persistenceWarnings.slice(0, 10);
    }

    if (!result.ok) {
      const partialFiles =
        stage === 'implement' && Array.isArray(result.git?.newlyChangedFiles)
          ? result.git.newlyChangedFiles
          : [];
      const partialLine =
        partialFiles.length > 0
          ? `\nPartial edits: ${partialFiles.slice(0, 10).join(', ')}${partialFiles.length > 10 ? ` ... (+${partialFiles.length - 10} more)` : ''}`
          : '';
      return errResult(`${stageLabel} failed (${result.status}): ${result.error}${partialLine}\nTrace: ${trace}`, meta);
    }

    const presetReasons =
      result.preset?.fallbackApplied && Array.isArray(result.preset.fallbackReasons) && result.preset.fallbackReasons.length > 0
        ? ` [${result.preset.fallbackReasons.join('; ')}]`
        : '';
    const presetTag = result.preset
      ? ` | preset=${result.preset.name || result.preset.id}${result.preset.fallbackApplied ? '(fallback)' : ''}${presetReasons}`
      : '';
    const truncatedTag = result.outputTruncated || result.finishReason === 'length' ? ' | [TRUNCATED]' : '';

    if (stage === 'implement') {
      const changedCount = result.git?.newlyChangedFiles?.length || 0;
      const outOfScopeList = Array.isArray(result.git?.outOfScopeChangedFiles)
        ? result.git.outOfScopeChangedFiles
        : [];
      const outOfScopeCount = outOfScopeList.length;
      const outOfScopeTag =
        outOfScopeCount > 0
          ? ` | outOfScope=${outOfScopeCount} (${outOfScopeList.slice(0, 10).join(', ')}${outOfScopeCount > 10 ? ', ...' : ''})`
          : '';
      const ambigList = Array.isArray(result.git?.ambiguousSiblingChangedFiles)
        ? result.git.ambiguousSiblingChangedFiles
        : [];
      const ambigTag =
        ambigList.length > 0
          ? ` | ambiguousSibling=${ambigList.length} (${ambigList.slice(0, 10).join(', ')}${ambigList.length > 10 ? ', ...' : ''})`
          : '';
      const gitTruncTag = result.git?.truncated ? ' | gitTruncated=true' : '';
      const header = `[Stage 3 Succeeded via ${result.winnerLabel} (${result.winnerProviderId}:${result.winnerModel}) in ${(result.durationMs / 1000).toFixed(1)}s | changed=${changedCount}${outOfScopeTag}${ambigTag}${gitTruncTag}${truncatedTag}${presetTag}]\n\n`;
      const capped = formatCappedOutput(header, result.output ?? '', meta);
      return okResult(capped.text, capped.meta);
    }

    if (result.mode === 'race') {
      const raceTitle = result.fallbackFromMode === 'race' ? 'Stage 2 Race Serial Fallback' : 'Stage 2 Race Winner';
      const header = `[${raceTitle}: ${result.winnerLabel} (${result.winnerProviderId}:${result.winnerModel}) in ${(result.durationMs / 1000).toFixed(1)}s${truncatedTag}${presetTag}]\n\n`;
      const capped = formatCappedOutput(header, result.output ?? '', meta);
      return okResult(capped.text, capped.meta);
    }

    if (result.mode === 'ensemble') {
      const candidates = Array.isArray(result.candidates) ? result.candidates : [];
      if (candidates.length >= 2) {
        const names = candidates.map((c) => `${c.id}=${c.providerId}:${c.model}${c.truncated ? '[TRUNCATED]' : ''}`).join(', ');
        const candidateNames = candidates.map((c) => `Candidate ${c.id}`);
        const compareList =
          candidateNames.length === 2
            ? `${candidateNames[0]} and ${candidateNames[1]}`
            : `${candidateNames.slice(0, -1).join(', ')}, and ${candidateNames[candidateNames.length - 1]}`;
        const header = `[Stage 2 Ensemble (Best-of-${candidates.length}) Succeeded: ${names} in ${(result.durationMs / 1000).toFixed(1)}s${truncatedTag}${presetTag}]\nCompare ${compareList} critically, verify any discrepancies against the workspace, and synthesize the strongest exact specification before proceeding (or before Stage 3 for implementation tasks).\n\n`;
        const capped = formatCappedOutput(header, result.output ?? '', meta);
        return okResult(capped.text, capped.meta);
      }
      const totalAttempted =
        Number.isInteger(result.attemptedCount) && result.attemptedCount > 0 ? result.attemptedCount : 2;
      const header = `[Stage 2 Ensemble (1/${totalAttempted} Succeeded) via ${result.winnerLabel} (${result.winnerProviderId}:${result.winnerModel}) in ${(result.durationMs / 1000).toFixed(1)}s${truncatedTag}${presetTag}]\n\n`;
      const capped = formatCappedOutput(header, result.output ?? '', meta);
      return okResult(capped.text, capped.meta);
    }

    const header = `[Stage 2 Succeeded via ${result.winnerLabel} (${result.winnerProviderId}:${result.winnerModel}) in ${(result.durationMs / 1000).toFixed(1)}s${truncatedTag}${presetTag}]\n\n`;
    const capped = formatCappedOutput(header, result.output ?? '', meta);
    return okResult(capped.text, capped.meta);
  }

  function formatRunningRunResponse(runId, summary) {
    const elapsedSec = summary ? Math.round((summary.elapsedMs || 0) / 1000) : 0;
    const cur = summary ? `${summary.providerId}/${summary.model || 'default'}` : 'active provider';
    const mode = summary?.mode || 'serial';
    const branches = Array.isArray(summary?.branches) ? summary.branches : [];
    const stageLabel = summary?.stage === 'implement' ? 'Stage 3 Implementation' : 'Stage 2 Detail Planning';
    const modeSummary =
      branches.length > 0
        ? `mode=${mode} | branches=${branches.length} (${branches.map((b) => `${b.providerId}/${b.model || 'default'}`).join(', ')})`
        : `mode=${mode}`;
    const pollHint =
      mode === 'parallel'
        ? `Call poll_scheduler_run({ runId: "${runId}", waitSec: 45 }) (or poll_scheduler_run({ runIds: [...], waitSec: 60 })) to continue waiting.`
        : `Call poll_scheduler_run({ runId: "${runId}" }) to continue waiting.`;
    return okResult(
      `[${stageLabel} running | runId=${runId} | ${modeSummary} | current=${cur} | elapsed=${elapsedSec}s]\n${pollHint}`,
      {
        ok: true,
        status: 'running',
        runId,
        stage: summary?.stage || 'plan',
        mode,
        providerId: summary?.providerId || null,
        model: summary?.model || null,
        elapsedMs: summary?.elapsedMs || 0,
        ...(summary?.preset ? { preset: summary.preset } : {}),
        ...(branches.length > 0 ? { branches: summary.branches } : {}),
      },
    );
  }

  server.registerTool(
    'open_scheduler_console',
    {
      title: 'Model Scheduler',
      description:
        'Open the Model Scheduler visual console (routing, providers, keys, CLIs, optional Colab workbench, triggers, backup, runs, diagnostics, language).',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: CONSOLE_META,
    },
    async () => {
      // Return a tiny confirmation payload to the LLM; the UI iframe fetches full state via app_get_state (0 LLM tokens).
      return okResult(`Model Scheduler console opened (v${PLUGIN_VERSION}).`, {
        ok: true,
        opened: true,
        pluginVersion: PLUGIN_VERSION,
      });
    },
  );

  server.registerTool(
    'get_routing_summary',
    {
      title: 'Get Routing Summary',
      description:
        'Inspect active Model Scheduler routing queues, configured provider IDs, scenario presets, and cached Antigravity quotas (redacted; never returns keys).',
      inputSchema: {
        presetId: z
          .string()
          .optional()
          .describe('Optional scenario preset ID from the scenario presets index to load Stage 1 requirements and model compatibility diagnostics on demand.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ presetId } = {}) => {
      await reloadAndSync();
      const requestedPresetId = String(presetId ?? '').trim();
      const cfg = store.getConfig();
      const isSlotActive = (s) => Boolean(s?.enabled && cfg.providers?.[s.providerId]?.enabled);
      const planEnabled = cfg.routing.plan.filter(isSlotActive);
      const implEnabled = cfg.routing.implement.filter(isSlotActive);
      const planMode = cfg.routing.planMode || 'serial';
      const implementMode = cfg.routing.implementMode || 'serial';
      const maxParallel = cfg.routing.maxParallel ?? 2;
      const planConcurrency = cfg.routing.planConcurrency ?? maxParallel;
      const implementConcurrency = cfg.routing.implementConcurrency ?? maxParallel;
      const activeRuns = router.getActiveRunsSummary();
      const isPlanHttpOnly = (s) => {
        const prov = cfg.providers?.[s.providerId];
        const effRunner = s.runner || 'auto';
        return Boolean(
          effRunner === 'http' ||
            (prov && prov.kind !== 'subscription' && prov.wireApi === 'gemini' && effRunner === 'auto') ||
            (prov &&
              isUnifiedPackyProvider(prov) &&
              /^gemini(?:$|-)/iu.test(String(s.tokenGroup || '')) &&
              effRunner === 'auto'),
        );
      };
      const planNames = planEnabled
        .map((s, i) => `${i + 1}. ${s.label} [${s.providerId}:${s.model}]${isPlanHttpOnly(s) ? ' [http-only]' : ''}`)
        .join('\n');
      const implNames = implEnabled.map((s, i) => `${i + 1}. ${s.label} [${s.providerId}:${s.model}]`).join('\n');
      const enabledProviders = Object.values(cfg.providers || {}).filter(
        (p) => p && typeof p === 'object' && p.enabled !== false,
      );
      const agySnap = agyQuotaCache.getCached();
      const triggerMode = cfg.triggerMode || 'keywords';
      const yieldKw = cfg.orchestratorYield?.keywords !== false;
      const yieldGlobal = cfg.orchestratorYield?.global !== false;
      const providerLines = enabledProviders.map((p) => `- ${p.id}: ${p.name}`).join('\n');
      const quotaLines =
        agySnap && Array.isArray(agySnap.groups) && agySnap.groups.length > 0
          ? agySnap.groups
              .map(
                (g) =>
                  `- ${g.group}: ${g.minRemainingPercent != null ? `${g.minRemainingPercent}%` : 'n/a'}${g.earliestResetAt ? ` (resets ${g.earliestResetAt})` : ''}`,
              )
              .join('\n')
          : '(not cached yet)';
      const activeLine =
        activeRuns.length > 0
          ? `\n[Active Runs: ${activeRuns.length}]\n${activeRuns.map((r) => `- ${r.id} (${r.stage}/${r.mode || 'serial'}): ${r.providerId}:${r.model || 'default'}`).join('\n')}`
          : '';
      const scope = triggerMode === 'global' ? 'workflow' : 'keywords';
      const scenarioPresetsMeta = summarizeScenarioPresets(cfg);
      let stage1Block = '';
      let scenarioBlock = '';
      let activeScenarioPreset = null;
      if (requestedPresetId) {
        const matchedPreset = findScenarioPresetById(cfg, requestedPresetId, { includeDisabled: false });
        if (matchedPreset) {
          const compat = evaluateScenarioPresetCompatibility(matchedPreset, {
            planMode,
            implementMode,
            planSlots: planEnabled.map((s) => {
              const prov = cfg.providers?.[s.providerId];
              return {
                providerId: s.providerId,
                kind: prov?.kind || '',
                model: s.model,
                effectiveModel: s.model || prov?.defaultModel || '',
                tokenGroup: s.tokenGroup || prov?.tokenGroup || '',
                isHttpOnly: isPlanHttpOnly(s),
              };
            }),
            implementSlots: implEnabled.map((s) => {
              const prov = cfg.providers?.[s.providerId];
              return {
                providerId: s.providerId,
                kind: prov?.kind || '',
                model: s.model,
                effectiveModel: s.model || prov?.defaultModel || '',
                tokenGroup: s.tokenGroup || prov?.tokenGroup || '',
                isHttpOnly: isPlanHttpOnly(s),
              };
            }),
          });
          activeScenarioPreset = {
            id: matchedPreset.id,
            name: matchedPreset.name,
            matchMode: matchedPreset.matchMode,
            routingOverride: matchedPreset.routingOverride,
            compatibility: compat,
          };
          stage1Block = buildScenarioStage1PromptBlock(matchedPreset, {
            scope,
            planToolName: 'run_detail_plan',
            includeOrchestratorYield: true,
          });
          const ro = matchedPreset.routingOverride || {};
          const effPlanModeText = ro.planMode && ro.planMode !== 'inherit' ? ro.planMode : `${planMode} (inherit)`;
          const effImplModeText = ro.implementMode && ro.implementMode !== 'inherit' ? ro.implementMode : `${implementMode} (inherit)`;
          const prefPlanText =
            Array.isArray(ro.preferredPlanModels) && ro.preferredPlanModels.length > 0
              ? `, preferredPlan=[${ro.preferredPlanModels.map((m) => `${m.providerId || ''}:${m.model || ''}`).join(', ')}]`
              : '';
          const prefImplText =
            Array.isArray(ro.preferredImplementModels) && ro.preferredImplementModels.length > 0
              ? `, preferredImplement=[${ro.preferredImplementModels.map((m) => `${m.providerId || ''}:${m.model || ''}`).join(', ')}]`
              : '';
          scenarioBlock = [
            `[Active Scenario Preset: ${matchedPreset.name} (${matchedPreset.id})]`,
            `Effective Routing: planMode=${effPlanModeText}, implementMode=${effImplModeText}${prefPlanText}${prefImplText}`,
            compat.reasons.length > 0
              ? `Compatibility (${compat.status}): ${compat.reasons.join(' | ')}`
              : 'Compatibility (ok): ready.',
          ].join('\n');
        } else {
          activeScenarioPreset = { id: requestedPresetId, notFound: true };
          void store
            .appendRun(
              buildPolicyTraceRecord({
                reason: 'preset_not_found',
                stage: 'summary',
                status: 'aborted',
                presetId: requestedPresetId,
                detail: 'Scenario preset not found or disabled; using default routing.',
                pluginVersion: PLUGIN_VERSION,
                hostSurface: store.hostSurface || 'app',
              }),
              { skipTokenStats: true },
            )
            .catch(() => {});
          scenarioBlock = `[Scenario Preset "${requestedPresetId}" not found or disabled; using default routing and stage prompts.]`;
          stage1Block = buildStage1PromptBlock(cfg, {
            scope,
            planToolName: 'run_detail_plan',
            includeOrchestratorYield: true,
          });
        }
      } else {
        stage1Block = buildStage1PromptBlock(cfg, {
          scope,
          planToolName: 'run_detail_plan',
          includeOrchestratorYield: true,
        });
        scenarioBlock = buildScenarioPresetsIndexBlock(cfg, {
          scope,
          summaryToolName: 'get_routing_summary',
          planToolName: 'run_detail_plan',
          implToolName: 'run_code_implement',
          includeOrchestratorYield: true,
        });
      }
      const stagePromptsMeta = summarizeStagePrompts(cfg);
      const text = [
        `Model Scheduler v${PLUGIN_VERSION}`,
        `\n[Routing Modes] planMode=${planMode}, implementMode=${implementMode}, maxParallel=${maxParallel}, planConcurrency=${planConcurrency}, implementConcurrency=${implementConcurrency}`,
        `\n[Triggers] mode=${triggerMode}, orchestratorYield=keywords:${yieldKw}/global:${yieldGlobal}`,
        `\n[Stage 2 · Detail Planning Queue] (planMode=${planMode}${planMode !== 'serial' ? `, planConcurrency=${planConcurrency}` : ''})\n${planNames || '(empty)'}`,
        `\n[Stage 3 · Code Implementation Queue] (implementMode=${implementMode}${implementMode === 'parallel' ? `, implementConcurrency=${implementConcurrency}` : ''})\n${implNames || '(empty)'}`,
        `\n[Configured Providers]\n${providerLines || '(none)'}`,
        `\n[Antigravity Quota]\n${quotaLines}`,
        activeLine,
        scenarioBlock ? `\n${scenarioBlock}` : '',
        stage1Block ? `\n${stage1Block}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      return okResult(text, {
        triggerMode,
        orchestratorYield: cfg.orchestratorYield,
        planMode,
        implementMode,
        maxParallel,
        planConcurrency,
        implementConcurrency,
        stagePrompts: stagePromptsMeta,
        scenarioPresets: scenarioPresetsMeta,
        ...(activeScenarioPreset ? { activeScenarioPreset } : {}),
        ...(stage1Block
          ? {
              stage1Prompt:
                requestedPresetId && activeScenarioPreset && !activeScenarioPreset.notFound
                  ? resolveStagePromptForRun(cfg, 'overall', requestedPresetId).text
                  : getActiveStagePrompt(cfg, 'overall'),
            }
          : {}),
        providers: enabledProviders.map((p) => ({ id: p.id, name: p.name })),
        plan: planEnabled.map((s) => ({ providerId: s.providerId, model: s.model, runner: s.runner || 'auto' })),
        implement: implEnabled.map((s) => ({ providerId: s.providerId, model: s.model, runner: s.runner || 'auto' })),
        agyQuota: agySnap
          ? {
              ok: Boolean(agySnap.ok),
              fetchedAt: agySnap.fetchedAt || null,
              groups: (agySnap.groups || []).map((g) => ({
                group: g.group,
                minRemainingPercent: g.minRemainingPercent,
                earliestResetAt: g.earliestResetAt,
              })),
            }
          : null,
        activeRun: activeRuns[0] || null,
        activeRuns,
      });
    },
  );

  server.registerTool(
    'run_detail_plan',
    {
      title: 'Run Detail Plan (Stage 2)',
      description:
        'Run Stage 2 (read-only detailed specification) via the planning queue with failover. Returns result, or status="running" + runId to resume via poll_scheduler_run.',
      inputSchema: {
        task: z.string().min(1).describe('Concise Stage 1 plan with exact target file paths and acceptance criteria.'),
        workspacePath: z.string().min(1).describe('Absolute path to the target workspace directory.'),
        contextSummary: z.string().optional().describe('Optional architecture constraints or key code snippets.'),
        preferredProvider: z
          .string()
          .optional()
          .describe(
            'Optional one-shot provider override matching a configured providerId or name from get_routing_summary (never alters saved priority).',
          ),
        conversationId: z
          .string()
          .optional()
          .describe(
            'Optional current Antigravity conversation ID (from <user_information>) used to group all calls from the same conversation in the trace console.',
          ),
        sessionTitle: z
          .string()
          .optional()
          .describe(
            'Optional short human-readable topic/title for the current conversation (1 line, <= 72 chars) displayed in the trace console.',
          ),
        detach: z
          .boolean()
          .optional()
          .describe(
            'Optional: when true, return status="running" + runId after a short wait instead of waiting synchronously; poll via poll_scheduler_run.',
          ),
        presetId: z
          .string()
          .optional()
          .describe('Optional matched scenario preset ID to apply its Stage 2 prompt and soft routing preferences.'),
        batchId: z
          .string()
          .optional()
          .describe('Optional logical batch identifier linking parallel Stage 2 shards.'),
        scopedFiles: z
          .array(z.string())
          .optional()
          .describe('Optional workspace-relative files scoped to this Stage 2 planning shard.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ task, workspacePath, contextSummary, preferredProvider, conversationId, sessionTitle, detach, presetId, batchId, scopedFiles }, extra) => {
      await reloadAndSync();
      const trimmedTask = String(task ?? '').trim();
      if (!trimmedTask) {
        return errResult('Stage 2 Detail Planning failed (client_error): task must be non-empty.', {
          ok: false,
          status: 'client_error',
          error: 'task must be non-empty.',
        });
      }
      const ws = await validateWorkspaceDir(workspacePath, store.getAllSecretValues());
      if (!ws.ok) {
        return errResult(`Stage 2 Detail Planning failed (client_error): ${ws.error}`, {
          ok: false,
          status: 'client_error',
          error: ws.error,
        });
      }
      if (extra?.signal?.aborted) {
        return errResult('Stage 2 Detail Planning aborted before start.', {
          ok: false,
          status: 'aborted',
          error: 'Request aborted before run started.',
        });
      }
      const nonce = randomBytes(4).toString('hex');
      const trimmedContext = String(contextSummary ?? '').trim();
      const cleanPresetId = String(presetId ?? '').trim();
      const resolvedPrompt = resolveStagePromptForRun(store.config, 'plan', cleanPresetId);
      const presetImplOverride = resolvedPrompt.preset?.routingOverride?.implementMode;
      const effImplModeForPlan =
        !preferredProvider && presetImplOverride && presetImplOverride !== 'inherit'
          ? presetImplOverride
          : store.config?.routing?.implementMode || 'serial';
      const effImplConcForPlan =
        Number(store.config?.routing?.implementConcurrency || store.config?.routing?.maxParallel || 1) || 1;
      const rawScopedFiles = Array.isArray(scopedFiles) ? scopedFiles : [];
      const cleanBatchId = typeof batchId === 'string' ? batchId.trim() : '';
      const prompt = buildStage2DetailPlanPrompt({
        task: trimmedTask,
        contextSummary: trimmedContext,
        customPrompt: resolvedPrompt.text,
        nonce,
        implementMode: effImplModeForPlan,
        implementConcurrency: effImplConcForPlan,
        scopedFiles: rawScopedFiles,
      });

      const started = router.startRun({
        stage: 'plan',
        prompt,
        workspacePath: ws.path,
        preferredProvider: preferredProvider || '',
        ...(cleanBatchId ? { batchId: cleanBatchId } : {}),
        ...(rawScopedFiles.length > 0 ? { scopedFiles: rawScopedFiles } : {}),
        taskTitle: trimmedTask,
        conversationId: resolveEffectiveConversationId(conversationId, extra),
        sessionTitle: sessionTitle || '',
        presetId: cleanPresetId,
        stagePromptChars: resolvedPrompt.text ? resolvedPrompt.text.length : 0,
        contextSummaryChars: trimmedContext.length,
      });
      if (!started.ok) {
        return errResult(`Stage 2 Detail Planning failed (${started.status}): ${started.error}`, compactRunMeta(started));
      }

      const waitMs =
        detach === true || started.mode === 'parallel'
          ? PARALLEL_DETACH_WAIT_MS
          : DEFAULT_SYNC_WAIT_MS;
      const waited = await router.waitForRun(started.runId, {
        waitMs,
        signal: extra?.signal || null,
        onProgress: makeProgressCallback(extra),
      });
      if (!waited.done) {
        return formatRunningRunResponse(started.runId, waited.summary);
      }
      return formatCompletedRunResponse('plan', waited.result);
    },
  );

  server.registerTool(
    'run_code_implement',
    {
      title: 'Run Code Implementation (Stage 3)',
      description:
        'Run Stage 3 (workspace implementation) via the implementation queue with Git baseline handoff. Returns result, or status="running" + runId to resume via poll_scheduler_run.',
      inputSchema: {
        task: z.string().min(1).describe('Concise implementation goal.'),
        spec: z.string().min(1).describe('Exact Stage 2 file-level specification.'),
        workspacePath: z.string().min(1).describe('Absolute path to the target workspace directory.'),
        preferredProvider: z
          .string()
          .optional()
          .describe(
            'Optional one-shot provider override matching a configured providerId or name from get_routing_summary (never alters saved priority).',
          ),
        conversationId: z
          .string()
          .optional()
          .describe(
            'Optional current Antigravity conversation ID (from <user_information>) used to group all calls from the same conversation in the trace console.',
          ),
        sessionTitle: z
          .string()
          .optional()
          .describe(
            'Optional short human-readable topic/title for the current conversation (1 line, <= 72 chars) displayed in the trace console.',
          ),
        targetFiles: z
          .array(z.string())
          .optional()
          .describe(
            'Optional workspace-contained target file or directory paths this run will edit (escaping paths outside workspacePath are rejected). Boundary prompt injection and outOfScopeChangedFiles tracking apply in implementMode="parallel", where every concurrent run in the same workspace must pass non-empty, strictly disjoint paths (no "." or overlapping parent/child prefixes).',
          ),
        detach: z
          .boolean()
          .optional()
          .describe(
            'Optional: when true, return status="running" + runId after a short wait instead of waiting synchronously; poll via poll_scheduler_run.',
          ),
        presetId: z
          .string()
          .optional()
          .describe('Optional matched scenario preset ID to apply its Stage 3 prompt and soft routing preferences.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ task, spec, workspacePath, preferredProvider, conversationId, sessionTitle, targetFiles, detach, presetId }, extra) => {
      await reloadAndSync();
      const trimmedTask = String(task ?? '').trim();
      const trimmedSpec = String(spec ?? '').trim();
      if (!trimmedTask || !trimmedSpec) {
        return errResult('Stage 3 Implementation failed (client_error): task and spec must be non-empty.', {
          ok: false,
          status: 'client_error',
          error: 'task and spec must be non-empty.',
        });
      }
      const ws = await validateWorkspaceDir(workspacePath, store.getAllSecretValues());
      if (!ws.ok) {
        return errResult(`Stage 3 Implementation failed (client_error): ${ws.error}`, {
          ok: false,
          status: 'client_error',
          error: ws.error,
        });
      }
      if (extra?.signal?.aborted) {
        return errResult('Stage 3 Implementation aborted before start.', {
          ok: false,
          status: 'aborted',
          error: 'Request aborted before run started.',
        });
      }
      const nonce = randomBytes(4).toString('hex');
      const cleanPresetId = String(presetId ?? '').trim();
      const resolvedPrompt = resolveStagePromptForRun(store.config, 'implement', cleanPresetId);
      const presetImplOverride = resolvedPrompt.preset?.routingOverride?.implementMode;
      const effectiveImplMode =
        !preferredProvider && presetImplOverride && presetImplOverride !== 'inherit'
          ? presetImplOverride
          : store.config?.routing?.implementMode || 'serial';
      const prompt = buildStage3ImplementPrompt({
        task: trimmedTask,
        spec: trimmedSpec,
        customPrompt: resolvedPrompt.text,
        targetFiles:
          effectiveImplMode === 'parallel' && Array.isArray(targetFiles)
            ? targetFiles
            : [],
        nonce,
      });

      const started = router.startRun({
        stage: 'implement',
        prompt,
        workspacePath: ws.path,
        preferredProvider: preferredProvider || '',
        taskTitle: trimmedTask,
        conversationId: resolveEffectiveConversationId(conversationId, extra),
        sessionTitle: sessionTitle || '',
        targetFiles: targetFiles || [],
        presetId: cleanPresetId,
        stagePromptChars: resolvedPrompt.text ? resolvedPrompt.text.length : 0,
      });
      if (!started.ok) {
        return errResult(`Stage 3 Implementation failed (${started.status}): ${started.error}`, compactRunMeta(started));
      }

      const waitMs =
        detach === true || started.mode === 'parallel'
          ? PARALLEL_DETACH_WAIT_MS
          : DEFAULT_SYNC_WAIT_MS;
      const waited = await router.waitForRun(started.runId, {
        waitMs,
        signal: extra?.signal || null,
        onProgress: makeProgressCallback(extra),
      });
      if (!waited.done) {
        return formatRunningRunResponse(started.runId, waited.summary);
      }
      return formatCompletedRunResponse('implement', waited.result);
    },
  );

  server.registerTool(
    'poll_scheduler_run',
    {
      title: 'Poll Running Scheduler Task',
      description: 'Wait for one active Stage 2/3 run (runId) or wait-for-any across parallel runs (runIds).',
      inputSchema: {
        runId: z.string().min(1).optional().describe('The runId returned by run_detail_plan or run_code_implement.'),
        runIds: z.array(z.string().min(1)).min(1).max(8).optional().describe('Optional batch of runIds to wait-for-any across parallel shards (returns as soon as any shard finishes).'),
        waitSec: z.number().min(5).max(140).optional().describe('Max seconds to wait in this poll (5–140, default 140).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ runId, runIds, waitSec }, extra) => {
      const cleanIds = Array.isArray(runIds)
        ? [...new Set(runIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
        : [];
      const cleanRunId = String(runId ?? '').trim();
      const waitMs = Math.min(DEFAULT_SYNC_WAIT_MS, Math.max(5_000, Math.round((waitSec ?? 140) * 1000)));
      if (cleanIds.length > 0) {
        const waitedAny = await router.waitForAnyRun(cleanIds, {
          waitMs,
          signal: extra?.signal || null,
          onProgress: makeProgressCallback(extra),
        });
        const sections = [];
        const completedMetas = [];
        for (const item of waitedAny.completed || []) {
          const resp = formatCompletedRunResponse(item.result?.stage || 'plan', item.result);
          const txt = resp?.content?.[0]?.text || '';
          sections.push(txt);
          completedMetas.push(resp?.structuredContent || { runId: item.runId, ok: Boolean(item.result?.ok) });
        }
        const pendingRunIds = waitedAny.pendingRunIds || [];
        const missingRunIds = waitedAny.missingRunIds || [];
        if (pendingRunIds.length > 0) {
          sections.push(
            `[Pending Runs (${pendingRunIds.length}): ${pendingRunIds.join(', ')}]\nCall poll_scheduler_run({ runIds: ${JSON.stringify(pendingRunIds)}, waitSec: ${Math.min(60, Math.round(waitMs / 1000))} }) to continue waiting.`,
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
        const batchMeta = {
          ok: !hasPending && allOk,
          status: hasPending ? 'running' : allOk ? 'succeeded' : 'failed',
          stage: primaryStage,
          completed: completedMetas,
          pendingRunIds,
          missingRunIds,
        };
        const batchHeader = `[Model Scheduler Batch Poll | status=${batchMeta.status} | stage=${batchMeta.stage} | ok=${batchMeta.ok} | completed=${completedMetas.length} | pending=${pendingRunIds.length} | missing=${missingRunIds.length}]`;
        const batchText = `${batchHeader}\n\n${sections.join('\n\n---\n\n')}`;
        if (!hasPending && !allOk) {
          return errResult(batchText, batchMeta);
        }
        return okResult(batchText, batchMeta);
      }
      if (!cleanRunId) {
        return errResult('Provide either runId or non-empty runIds.', {
          ok: false,
          status: 'client_error',
          error: 'Provide either runId or non-empty runIds.',
        });
      }
      const waited = await router.waitForRun(cleanRunId, {
        waitMs,
        signal: extra?.signal || null,
        onProgress: makeProgressCallback(extra),
      });
      if (waited.notFound) {
        return errResult(`Run "${cleanRunId}" was not found (it may have expired or the MCP server restarted).`, {
          runId: cleanRunId,
          status: 'not_found',
        });
      }
      if (!waited.done) {
        return formatRunningRunResponse(cleanRunId, waited.summary);
      }
      return formatCompletedRunResponse(waited.result.stage, waited.result);
    },
  );

  // ---- App-Only Tools (visibility: ["app"], strictly hidden from LLM) ----
  // Per Antigravity MCP Apps specification, ONLY the Antigravity App mounts `ui://` iframes and
  // enforces `_meta.ui.visibility: ["app"]`. Both Antigravity CLI (`agy`) and Antigravity IDE
  // (as well as other non-UI MCP clients) treat all registered tools as plain LLM-callable tools.
  // Therefore:
  //   1. Register `app_*` tools ONLY on the `app` host surface (omitted on `cli` and `ide`, unless
  //      explicitly forced via MODEL_SCHEDULER_FORCE_APP_TOOLS=1 for testing).
  //   2. Wrap `app_*` callbacks with a runtime guard rejecting known CLI/IDE/non-UI clients that
  //      do not advertise the MCP Apps UI capability extension (`io.modelcontextprotocol/ui`).
  const exposeAppTools = hostSurface === 'app' || process.env.MODEL_SCHEDULER_FORCE_APP_TOOLS === '1';
  const origRegisterTool = server.registerTool.bind(server);
  const isKnownNonUiClient = () => {
    const clientCaps = server.server?.getClientCapabilities?.();
    if (clientCaps?.extensions?.['io.modelcontextprotocol/ui']) return false;
    const clientName = String(server.server?.getClientVersion?.()?.name || '').trim().toLowerCase();
    if (!clientName) return false;
    const normalized = clientName.replace(/[\s_]+/gu, '-');
    return (
      /^(?:antigravity-cli|antigravity-ide|antigravity-headless|agy|agy-cli|agy-ide|claude-code|codex|codex-cli|opencode|deepseek-harness|dsh|gemini-cli|aider|roo-code|kilo-code|vscode|vs-code|visual-studio-code|cursor|windsurf|zed|cline|continue|jetbrains|intellij|neovim|nvim|emacs|helix|sublime|trae|kiro)$/u.test(
        normalized,
      ) || /(?:^|-)(?:cli|ide|headless)(?:$|-|\()/u.test(normalized)
    );
  };
  server.registerTool = (name, config, cb) => {
    if (typeof name === 'string' && name.startsWith('app_')) {
      if (!exposeAppTools) return undefined;
      return origRegisterTool(name, config, async (...cbArgs) => {
        if (isKnownNonUiClient()) {
          return errResult(`Tool "${name}" is restricted to the Antigravity App UI console.`);
        }
        return cb(...cbArgs);
      });
    }
    return origRegisterTool(name, config, cb);
  };

  const CLI_ID_ENUM = z.enum(['agy', 'codex', 'claude', 'opencode', 'dsh', 'colab', 'pi']);

  server.registerTool(
    'app_get_state',
    {
      title: 'App Get State',
      description: 'Aggregate state fetch for the Model Scheduler UI console.',
      inputSchema: {
        refreshClis: z.boolean().optional(),
        includeStatic: z.boolean().optional(),
        includeLoggingMeta: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ refreshClis, includeStatic = true, includeLoggingMeta = true } = {}) => {
      try {
        await reloadAndSync();
        if (refreshClis) {
          await cliManager.detectAll({ forceRefresh: true, checkLatest: false });
        }
        return okResult(
          'OK',
          await buildFullState({
            includeStatic: includeStatic !== false,
            includeLoggingMeta: includeLoggingMeta !== false,
          }),
        );
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_get_runs',
    {
      title: 'App Get Runs',
      description: 'Lightweight polling fetch for active run status, recent run history, and active provider cooldowns.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        await reloadAndSync();
        return okResult('OK', {
          activeRun: router.getActiveRunSummary(),
          activeRuns: router.getActiveRunsSummary(),
          runs: store.getRuns(),
          cooldowns: store.getAllCooldowns(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_clear_provider_cooldown',
    {
      title: 'Clear Provider Cooldown',
      description: 'Manually clear active cooldown entries for a provider (or all providers when providerId is omitted).',
      inputSchema: {
        providerId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ providerId } = {}) => {
      try {
        await reloadAndSync();
        if (providerId !== undefined) {
          const cleanPid = String(providerId).trim();
          if (!cleanPid) return errResult('providerId cannot be empty');
          const provider = getOwnProvider(cleanPid);
          if (!provider) return errResult(`Unknown provider: ${cleanPid}`);
          store.clearProviderCooldown(cleanPid);
        } else {
          store.providerCooldowns.clear();
        }
        return okResult('Cooldown cleared', {
          ok: true,
          cooldowns: store.getAllCooldowns(),
        });
      } catch (err) {
        return errResult(err?.message || 'Failed to clear cooldown');
      }
    },
  );

  server.registerTool(
    'app_refresh_agy_quota',
    {
      title: 'Refresh Antigravity Quota',
      description: 'Fetch or refresh official `agy usage --json` quotas.',
      inputSchema: {
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ forceRefresh = true } = {}) => {
      try {
      await reloadAndSync();
      const ttlSec = store.config.failover?.agyUsageCacheSec || 120;
      const reservePercent = store.config.failover?.agyReservePercent ?? 5;
      const prevFetchedAt = agyQuotaCache.getCached()?.fetchedAt || '';
      const agyQuota = await agyQuotaCache.getQuota({ ttlSec, forceRefresh: forceRefresh !== false });
      const fetchedFresh = Boolean(agyQuota?.fetchedAt && agyQuota.fetchedAt !== prevFetchedAt);
      const agySnapTs = Number(agyQuota?.fetchedAtMs) || (agyQuota?.fetchedAt ? Date.parse(agyQuota.fetchedAt) : NaN);
      const agySnapAgeMs = Number.isFinite(agySnapTs) ? Date.now() - agySnapTs : Number.POSITIVE_INFINITY;
      const shouldClearCooldowns =
        forceRefresh !== false &&
        !agyQuota?.lastError &&
        (fetchedFresh || (agySnapAgeMs >= 0 && agySnapAgeMs < ttlSec * 1000));
      const shouldLog = forceRefresh !== false || fetchedFresh;
      if (agyQuota?.ok) {
        const isUnrestrictedAdc =
          agyQuota.authMode === 'adc' && (!Array.isArray(agyQuota.groups) || agyQuota.groups.length === 0);
        if (shouldClearCooldowns && (agyQuota.authMode === 'gemini_api_key' || isUnrestrictedAdc)) {
          for (const p of Object.values(store.config.providers || {})) {
            if (!p || p.cli !== 'agy') continue;
            store.clearProviderCooldown(p.id);
          }
        } else if (shouldClearCooldowns && Array.isArray(agyQuota.groups) && agyQuota.groups.length > 0) {
          const anyGroupAboveReserve = agyQuota.groups.some(
            (g) => typeof g?.minRemainingPercent === 'number' && g.minRemainingPercent > reservePercent,
          );
          for (const p of Object.values(store.config.providers || {})) {
            if (!p || p.cli !== 'agy') continue;
            const prefix = `${p.id}:`;
            const allowCreditOverages = Boolean(p.agyAllowCreditOverages);
            for (const key of [...store.providerCooldowns.keys()]) {
              if (key === p.id || key === prefix) {
                if (anyGroupAboveReserve || allowCreditOverages || agyQuota.cliCreditsEnabled || agyQuota.overageEnabled) {
                  store.providerCooldowns.delete(key);
                }
                continue;
              }
              if (!key.startsWith(prefix)) continue;
              const suffix = key.slice(prefix.length);
              const isExplicitGroup = agyQuota.groups.some(
                (g) => String(g?.group ?? '').toLowerCase() === suffix.toLowerCase(),
              );
              const gate = evaluateAgyQuotaGate(
                agyQuota,
                isExplicitGroup ? '' : suffix,
                reservePercent,
                isExplicitGroup ? suffix : p.quotaGroupOverride || '',
                { allowCreditOverages },
              );
              if (gate.allowed && gate.checked && (gate.remainingPercent !== null || gate.usingCreditOverage)) {
                store.providerCooldowns.delete(key);
              }
            }
          }
        }
        if (shouldLog) {
          if (!fetchedFresh && agyQuota.lastError) {
            logger.warn('plugin', 'quota.agy.failed', `Antigravity quota refresh failed (using cached snapshot): ${agyQuota.lastError}`);
          } else {
            logger.info('plugin', 'quota.agy.refresh', 'Antigravity quota updated', {
              forceRefresh: forceRefresh !== false,
              groups: agyQuota.groups?.length || 0,
            });
          }
        }
      } else if (shouldLog) {
        logger.warn('plugin', 'quota.agy.failed', `Antigravity quota read failed: ${agyQuota?.error || 'unknown'}`);
      }
      const refreshError =
        !fetchedFresh && agyQuota?.lastError
          ? agyQuota.lastError
          : !agyQuota?.ok
            ? agyQuota?.error || ''
            : '';
      return okResult('Quota refreshed', {
        agyQuota,
        cooldowns: store.getAllCooldowns(),
        fetchedFresh,
        refreshError,
      });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_refresh_opencode_quota',
    {
      title: 'Refresh OpenCode Go Quota',
      description: 'Fetch or refresh official OpenCode Go rolling/weekly/monthly usage limits (`GET /inference/go/v1/usage`) with persistent TTL cache.',
      inputSchema: {
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ forceRefresh = true } = {}) => {
      try {
      await reloadAndSync();
      const ttlSec = Math.max(DEFAULT_OPENCODE_QUOTA_TTL_SEC, store.config.failover?.agyUsageCacheSec || DEFAULT_OPENCODE_QUOTA_TTL_SEC);
      const prevFetchedAt = opencodeQuotaCache.getCached()?.fetchedAt || '';
      const opencodeQuota = await opencodeQuotaCache.getQuota({ ttlSec, forceRefresh: forceRefresh !== false });
      const fetchedFresh = Boolean(opencodeQuota?.fetchedAt && opencodeQuota.fetchedAt !== prevFetchedAt);
      const shouldLog = forceRefresh !== false || fetchedFresh;
      const opencodeSnapTs =
        Number(opencodeQuota?.fetchedAtMs) || (opencodeQuota?.fetchedAt ? Date.parse(opencodeQuota.fetchedAt) : NaN);
      const opencodeSnapAgeMs = Number.isFinite(opencodeSnapTs) ? Date.now() - opencodeSnapTs : Number.POSITIVE_INFINITY;
      const shouldClearOpencodeCooldowns =
        forceRefresh !== false &&
        !opencodeQuota?.lastError &&
        (fetchedFresh || (opencodeSnapAgeMs >= 0 && opencodeSnapAgeMs < ttlSec * 1000));
      if (opencodeQuota?.ok) {
        if (shouldClearOpencodeCooldowns) {
          const windows = Array.isArray(opencodeQuota.windows) ? opencodeQuota.windows : [];
          const anyExhausted = windows.some(
            (w) =>
              w?.status === 'rate-limited' ||
              (typeof w?.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) && w.remainingPercent <= 0),
          );
          const hasHealthyWindow = windows.some(
            (w) => typeof w?.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) && w.remainingPercent > 0,
          );
          if (!anyExhausted && (windows.length === 0 || hasHealthyWindow)) {
            for (const p of Object.values(store.config.providers || {})) {
              if (p && p.cli === 'opencode') store.clearProviderCooldown(p.id);
            }
          }
        }
        if (shouldLog) {
          if (!fetchedFresh && opencodeQuota.lastError) {
            logger.warn(
              'plugin',
              'quota.opencode.failed',
              `OpenCode Go quota refresh failed (using cached snapshot): ${opencodeQuota.lastError}`,
            );
          } else {
            logger.info('plugin', 'quota.opencode.refresh', 'OpenCode Go quota updated', {
              forceRefresh: forceRefresh !== false,
              windows: opencodeQuota.windows?.length || 0,
            });
          }
        }
      } else if (opencodeQuota?.errorCode && opencodeQuota.errorCode !== 'no_key' && shouldLog) {
        logger.warn('plugin', 'quota.opencode.failed', `OpenCode Go quota read failed: ${opencodeQuota.error || opencodeQuota.errorCode}`);
      }
      // Refresh OpenCode Go model `#variant` capability map opportunistically in the background
      void opencodeEffortsCache.refresh({ forceRefresh: false }).catch(() => {});
      const refreshError =
        !fetchedFresh && opencodeQuota?.lastError
          ? opencodeQuota.lastError
          : !opencodeQuota?.ok
            ? opencodeQuota?.error || ''
            : '';
      return okResult('OpenCode Go quota refreshed', {
        opencodeQuota,
        cooldowns: store.getAllCooldowns(),
        fetchedFresh,
        refreshError,
      });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_refresh_colab_quota',
    {
      title: 'Refresh Google Colab Quota',
      description: 'Fetch or refresh Google Colab compute-unit balance and usage rate via official `colab usage`.',
      inputSchema: {
        forceRefresh: z.boolean().optional(),
        background: z.boolean().optional(),
        bypassBurstGuard: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ forceRefresh = true, background = false, bypassBurstGuard = false } = {}) => {
      try {
        await reloadAndSync();
        if (forceRefresh !== false && !cliManager.getCachedStates().colab?.installed) {
          await cliManager.detectOne('colab', { forceRefresh: true, checkLatest: false });
        }
        const ttlSec = Math.max(
          DEFAULT_COLAB_QUOTA_TTL_SEC,
          store.config.failover?.agyUsageCacheSec || DEFAULT_COLAB_QUOTA_TTL_SEC,
        );
        const prevSnapshot = colabQuotaCache.getCached();
        const prevFetchedAt = prevSnapshot?.fetchedAt || '';
        const prevErrorCode = prevSnapshot?.ok ? '' : String(prevSnapshot?.errorCode || '');
        const colabQuota = await colabQuotaCache.getQuota({
          ttlSec,
          forceRefresh: forceRefresh !== false,
          bypassBurstGuard: Boolean(bypassBurstGuard),
        });
        const fetchedFresh = Boolean(colabQuota?.fetchedAt && colabQuota.fetchedAt !== prevFetchedAt);
        const shouldLog = forceRefresh !== false || fetchedFresh;
        if (colabQuota?.ok) {
          const metricsChanged =
            !prevSnapshot?.ok ||
            colabQuota.balance !== prevSnapshot.balance ||
            colabQuota.assignmentsCount !== prevSnapshot.assignmentsCount;
          if (shouldLog) {
            if (!fetchedFresh && colabQuota.lastError) {
              logger.warn(
                'plugin',
                'quota.colab.failed',
                `Google Colab quota refresh failed (using cached snapshot): ${colabQuota.lastError}`,
              );
            } else if (!background || metricsChanged) {
              logger.info('plugin', 'quota.colab.refresh', 'Google Colab quota updated', {
                forceRefresh: forceRefresh !== false,
                assignmentsCount: colabQuota.assignmentsCount ?? 0,
              });
            }
          }
        } else if (
          colabQuota?.errorCode &&
          colabQuota.errorCode !== 'cli_missing' &&
          shouldLog &&
          !(background === true && colabQuota.errorCode === prevErrorCode)
        ) {
          logger.warn(
            'plugin',
            'quota.colab.failed',
            `Google Colab quota read failed: ${colabQuota.error || colabQuota.errorCode}`,
          );
        }
        const refreshError =
          !fetchedFresh && colabQuota?.lastError
            ? colabQuota.lastError
            : !colabQuota?.ok
              ? colabQuota?.error || ''
              : '';
        return okResult('Google Colab quota refreshed', {
          colabQuota,
          colabCli: cliManager.getCachedStates().colab,
          fetchedFresh,
          refreshError,
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_save_colab_monitor',
    {
      title: 'Save Google Colab Monitor Settings',
      description: 'Enable or configure Google Colab compute-unit balance monitoring, presets, idle watchdog, and Drive direct upload settings.',
      inputSchema: {
        enabled: z.boolean().optional(),
        authMode: z.enum(['oauth2', 'adc']).optional(),
        lowBalanceThreshold: z.number().finite().min(0).max(100000).optional(),
        idleWarnMinutes: z.number().finite().min(0).max(1440).optional(),
        idleAutoStopMinutes: z.number().finite().min(0).max(1440).optional(),
        driveDirectUpload: z
          .object({
            enabled: z.boolean().optional(),
            quotaProject: z.string().optional(),
            folderId: z.string().optional(),
            folderName: z.string().optional(),
          })
          .optional(),
        presets: z.array(z.record(z.any())).max(20).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      enabled,
      authMode,
      lowBalanceThreshold,
      idleWarnMinutes,
      idleAutoStopMinutes,
      driveDirectUpload,
      presets,
    } = {}) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        await reloadAndSync();
        const lockedAfterReload = guardConfigWritable();
        if (lockedAfterReload) return lockedAfterReload;
        const prevAuthMode = store.config.colabMonitor?.authMode === 'adc' ? 'adc' : 'oauth2';
        const patch = {};
        if (enabled !== undefined) patch.enabled = enabled;
        if (authMode !== undefined) patch.authMode = authMode;
        if (lowBalanceThreshold !== undefined) patch.lowBalanceThreshold = lowBalanceThreshold;
        if (idleWarnMinutes !== undefined) patch.idleWarnMinutes = idleWarnMinutes;
        if (idleAutoStopMinutes !== undefined) patch.idleAutoStopMinutes = idleAutoStopMinutes;
        if (driveDirectUpload !== undefined) patch.driveDirectUpload = driveDirectUpload;
        if (presets !== undefined) patch.presets = presets;
        const colabMonitor = await store.updateColabMonitor(patch);
        if (colabMonitor.authMode !== prevAuthMode) {
          colabQuotaCache.clear();
          colabIdleTracker.clearAll();
          colabOverviewCache.clearAll();
          providerBalanceCache.setColabQuotaSnapshot(null);
          await providerBalanceCache.flush().catch(() => {});
        }
        logger.info('plugin', 'config.colab_monitor', 'Updated Google Colab monitor settings', {
          enabled: colabMonitor.enabled,
          authMode: colabMonitor.authMode,
          presetCount: Array.isArray(colabMonitor.presets) ? colabMonitor.presets.length : 0,
          driveDirectUploadEnabled: Boolean(colabMonitor.driveDirectUpload?.enabled),
        });
        return okResult('Google Colab monitor settings saved', {
          ok: true,
          config: store.getConfig(),
          colabQuota: colabQuotaCache.getCached(),
      colabOverview: colabOverviewCache.getDisplaySnapshot({ colabQuota: colabQuotaCache.getCached() }),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_overview',
    {
      title: 'Google Colab Overview',
      description: 'Fetch Colab quota, active sessions, and current signed-in identity via official `colab` CLI.',
      inputSchema: {
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ forceRefresh = false } = {}) => {
      try {
        await reloadAndSync();
        const authMode = getColabAuthMode();
        const secrets = store.getAllSecretValues();
        const ttlSec = Math.max(
          DEFAULT_COLAB_QUOTA_TTL_SEC,
          store.config.failover?.agyUsageCacheSec || DEFAULT_COLAB_QUOTA_TTL_SEC,
        );
        const prevFetchedAt = colabQuotaCache.getCached()?.fetchedAt || '';
        let [colabQuota, overviewRes] = await Promise.all([
          colabQuotaCache.getQuota({ ttlSec, forceRefresh: Boolean(forceRefresh) }),
          colabOverviewCache.getOverview({
            forceRefresh: Boolean(forceRefresh),
            colabQuota: colabQuotaCache.getCached(),
          }),
        ]);
        const authFailureDetected =
          overviewRes.sessionsErrorCode === 'not_logged_in' ||
          overviewRes.sessionsErrorCode === 'auth_failed' ||
          overviewRes.whoami?.errorCode === 'not_logged_in' ||
          overviewRes.whoami?.errorCode === 'auth_failed';
        if (!forceRefresh && colabQuota?.ok && authFailureDetected) {
          colabQuota = await colabQuotaCache.getQuota({
            ttlSec,
            forceRefresh: true,
            bypassBurstGuard: true,
          });
        }
        const fetchedFresh = Boolean(colabQuota?.fetchedAt && colabQuota.fetchedAt !== prevFetchedAt);
        let finalSessions = overviewRes.sessionsOk
          ? colabOverviewCache.recomputeWithQuota(overviewRes.sessions, colabQuota)
          : [];
        const autoStoppedSessions = [];
        if (overviewRes.sessionsOk) {
          const obs = colabIdleTracker.observe(finalSessions, {
            idleWarnMinutes: store.config.colabMonitor?.idleWarnMinutes ?? 15,
            idleAutoStopMinutes: store.config.colabMonitor?.idleAutoStopMinutes ?? 0,
          });
          finalSessions = obs.sessions;
          if (obs.autoStopTargets.length > 0) {
            for (const targetInfo of obs.autoStopTargets) {
              const stopRes = await stopColabRuntime(cliManager, {
                target: targetInfo.target,
                authMode,
                secrets,
              });
              if (stopRes.ok) {
                colabIdleTracker.clearEndpoint(targetInfo.endpoint || targetInfo.target);
                autoStoppedSessions.push(targetInfo.name && targetInfo.name !== '?' ? targetInfo.name : targetInfo.endpoint);
                logger.info('plugin', 'colab.idle_auto_stop', 'Auto-stopped idle Google Colab runtime', {
                  target: targetInfo.target,
                  idleMinutes: targetInfo.idleMinutes,
                });
              }
            }
            if (autoStoppedSessions.length > 0) {
              colabOverviewCache.invalidateSessions();
              const [refreshedQuota, refreshedOverview] = await Promise.all([
                colabQuotaCache.getQuota({ ttlSec, forceRefresh: true, bypassBurstGuard: true }),
                colabOverviewCache.getOverview({ forceRefresh: true, bypassBurstGuard: true, colabQuota }),
              ]);
              colabQuota = refreshedQuota;
              if (refreshedOverview.sessionsOk) {
                finalSessions = colabIdleTracker.observe(
                  colabOverviewCache.recomputeWithQuota(refreshedOverview.sessions, colabQuota),
                  {
                    idleWarnMinutes: store.config.colabMonitor?.idleWarnMinutes ?? 15,
                    idleAutoStopMinutes: store.config.colabMonitor?.idleAutoStopMinutes ?? 0,
                  },
                ).sessions;
              }
              overviewRes = refreshedOverview;
            }
          }
        }
        const refreshError =
          !fetchedFresh && colabQuota?.lastError
            ? colabQuota.lastError
            : !colabQuota?.ok
              ? colabQuota?.error || ''
              : '';
        return okResult('Colab overview refreshed', {
          colabQuota,
          sessions: finalSessions,
          sessionsOk: overviewRes.sessionsOk,
          sessionsError: overviewRes.sessionsError || '',
          sessionsErrorCode: overviewRes.sessionsErrorCode || '',
          whoami: overviewRes.whoami,
          autoStoppedSessions,
          fetchedFresh,
          refreshError,
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_create_runtime',
    {
      title: 'Create Google Colab Runtime',
      description: 'Create a new Google Colab runtime session via official `colab new` (with optional opt-in capacity fallback).',
      inputSchema: {
        session: z.string().optional(),
        accelerator: z.enum(['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1']).optional(),
        highMem: z.boolean().optional(),
        autoFallback: z.boolean().optional(),
        fallbackChain: z
          .array(
            z.object({
              accelerator: z.enum(['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1']),
              highMem: z.boolean().optional(),
            }),
          )
          .max(6)
          .optional(),
        fallbackPolicy: z
          .object({
            mode: z.enum(['attempts', 'duration', 'any', 'all']).optional(),
            maxAttempts: z.number().int().min(1).max(5).optional(),
            maxDurationSec: z.number().int().min(15).max(300).optional(),
            retryIntervalSec: z.number().int().min(15).max(60).optional(),
          })
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ session = '', accelerator = 'CPU', highMem = false, autoFallback = false, fallbackChain = [], fallbackPolicy = null } = {}) => {
      if (activeColabCreateController) {
        return errResult('Another Colab runtime creation is currently running.', { errorCode: 'busy' });
      }
      const controller = new AbortController();
      activeColabCreateController = controller;
      activeColabCreateProgress = { phase: 'attempting', accelerator, highMem: Boolean(highMem), attempt: 1, totalRequests: 0 };
      const colabCreateStartedMs = Date.now();
      const colabCreateStartedIso = new Date(colabCreateStartedMs).toISOString();
      try {
        await reloadAndSync();
        const authMode = getColabAuthMode();
        const secrets = store.getAllSecretValues();
        const res = await createColabRuntime(cliManager, {
          session,
          accelerator,
          highMem,
          autoFallback,
          fallbackChain,
          fallbackPolicy,
          authMode,
          signal: controller.signal,
          onProgress: (evt) => {
            activeColabCreateProgress = evt;
          },
          secrets,
        });
        const colabReqAcc = accelerator || 'CPU';
        const colabEffAcc = res?.selectedAccelerator || colabReqAcc;
        void store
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
              error: res?.ok ? '' : safeShortMessage(res?.error || '', secrets, 160),
              pluginVersion: PLUGIN_VERSION,
              hostSurface: store.hostSurface || 'app',
            }),
            { skipTokenStats: true },
          )
          .catch(() => {});
        if (!res.ok) {
          return errResult(res.error || 'Failed to create Colab runtime.', {
            errorCode: res.errorCode,
            cappedByCompliance: Boolean(res.cappedByCompliance),
            totalRequests: res.totalRequests ?? 0,
            attempts: res.attempts,
          });
        }
        colabOverviewCache.invalidateSessions();
        const colabTtlSec = Math.max(
          DEFAULT_COLAB_QUOTA_TTL_SEC,
          store.config.failover?.agyUsageCacheSec || DEFAULT_COLAB_QUOTA_TTL_SEC,
        );
        const [colabQuota, overviewRes] = await Promise.all([
          colabQuotaCache.getQuota({ ttlSec: colabTtlSec, forceRefresh: true, bypassBurstGuard: true }),
          colabOverviewCache.getOverview({ forceRefresh: true, bypassBurstGuard: true, colabQuota: colabQuotaCache.getCached() }),
        ]);
        const sessions = overviewRes.sessionsOk
          ? colabOverviewCache.recomputeWithQuota(overviewRes.sessions, colabQuota)
          : [];
        return okResult(res.message || 'Runtime created.', {
          ok: true,
          message: res.message,
          selectedAccelerator: res.selectedAccelerator,
          selectedHighMem: res.selectedHighMem,
          fellBack: res.fellBack,
          attempts: res.attempts,
          totalRequests: res.totalRequests ?? 0,
          sessions,
          sessionsOk: overviewRes.sessionsOk,
          colabQuota,
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      } finally {
        if (activeColabCreateController === controller) {
          activeColabCreateController = null;
          activeColabCreateProgress = null;
        }
      }
    },
  );

  server.registerTool(
    'app_colab_cancel_create',
    {
      title: 'Cancel Google Colab Runtime Creation',
      description: 'Abort the currently running Colab runtime creation and fallback retry loop.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const cancelled = cancelActiveColabCreate();
      return okResult(cancelled ? 'Runtime creation cancelled' : 'No active runtime creation', { ok: true, cancelled });
    },
  );

  server.registerTool(
    'app_colab_create_status',
    {
      title: 'Google Colab Runtime Creation Status',
      description: 'Return live in-memory progress for an active Colab runtime creation (zero CLI calls).',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () =>
      okResult('ok', {
        ok: true,
        running: Boolean(activeColabCreateController),
        progress: activeColabCreateProgress ? { ...activeColabCreateProgress } : null,
      }),
  );

  server.registerTool(
    'app_colab_stop_runtime',
    {
      title: 'Stop Google Colab Runtime',
      description: 'Stop one or all active Google Colab runtimes via official `colab stop`.',
      inputSchema: {
        target: z.string().optional(),
        all: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ target = '', all = false } = {}) => {
      try {
        await reloadAndSync();
        const authMode = getColabAuthMode();
        const secrets = store.getAllSecretValues();
        const res = await stopColabRuntime(cliManager, { target, all: Boolean(all), authMode, secrets });
        if (!res.ok) return errResult(res.error || 'Failed to stop Colab runtime.', { errorCode: res.errorCode });
        colabOverviewCache.invalidateSessions();
        const colabTtlSec = Math.max(
          DEFAULT_COLAB_QUOTA_TTL_SEC,
          store.config.failover?.agyUsageCacheSec || DEFAULT_COLAB_QUOTA_TTL_SEC,
        );
        const [colabQuota, overviewRes] = await Promise.all([
          colabQuotaCache.getQuota({ ttlSec: colabTtlSec, forceRefresh: true, bypassBurstGuard: true }),
          colabOverviewCache.getOverview({ forceRefresh: true, bypassBurstGuard: true, colabQuota: colabQuotaCache.getCached() }),
        ]);
        const sessions = overviewRes.sessionsOk
          ? colabOverviewCache.recomputeWithQuota(overviewRes.sessions, colabQuota)
          : [];
        return okResult(res.message || 'Runtime stopped.', {
          ok: true,
          message: res.message,
          sessions,
          sessionsOk: overviewRes.sessionsOk,
          colabQuota,
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_restart_kernel',
    {
      title: 'Restart Google Colab Kernel',
      description: 'Restart a named Google Colab session kernel via official `colab restart-kernel`.',
      inputSchema: {
        session: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ session }) => {
      try {
        await reloadAndSync();
        const res = await restartColabKernel(cliManager, {
          session,
          authMode: getColabAuthMode(),
          secrets: store.getAllSecretValues(),
        });
        if (!res.ok) return errResult(res.error || 'Failed to restart Colab kernel.', { errorCode: res.errorCode });
        return okResult(res.message || 'Kernel restarted.', { ok: true, message: res.message });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_runtime_url',
    {
      title: 'Get Google Colab Browser URL',
      description: 'Resolve the official browser URL for a Colab runtime session or endpoint.',
      inputSchema: {
        session: z.string().optional(),
        endpoint: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ session = '', endpoint = '' } = {}) => {
      try {
        await reloadAndSync();
        const res = await getColabRuntimeUrl(cliManager, {
          session,
          endpoint,
          authMode: getColabAuthMode(),
          secrets: store.getAllSecretValues(),
        });
        if (!res.ok) return errResult(res.error || 'Failed to resolve Colab URL.', { errorCode: res.errorCode });
        return okResult(res.url, { ok: true, url: res.url });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_logout',
    {
      title: 'Sign Out Google Colab CLI',
      description: 'Sign out of official Google Colab CLI via `colab logout` and clear cached Colab quota.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        await reloadAndSync();
        const res = await logoutColab(cliManager, {
          authMode: getColabAuthMode(),
          secrets: store.getAllSecretValues(),
        });
        if (!res.ok) return errResult(res.error || 'Failed to sign out.', { errorCode: res.errorCode });
        const colabQuota = colabQuotaCache.setLoggedOut({ authMode: getColabAuthMode() });
        colabIdleTracker.clearAll();
        colabOverviewCache.clearAll();
        await providerBalanceCache.flush().catch(() => {});
        return okResult(res.message || 'Signed out.', {
          ok: true,
          message: res.message,
          colabQuota,
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_exec',
    {
      title: 'Execute Python on Google Colab',
      description: 'Run a Python snippet on a named Colab runtime via official `colab exec -s`.',
      inputSchema: {
        session: z.string(),
        code: z.string(),
        timeoutSec: z.number().finite().min(10).max(300).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ session, code, timeoutSec = 120 }) => {
      if (activeColabExecController) {
        return errResult('Another Colab execution is currently running.', { errorCode: 'busy' });
      }
      const controller = new AbortController();
      activeColabExecController = controller;
      const colabExecStartedMs = Date.now();
      const colabExecStartedIso = new Date(colabExecStartedMs).toISOString();
      try {
        await reloadAndSync();
        const res = await execColabCode(cliManager, {
          session,
          code,
          timeoutSec,
          authMode: getColabAuthMode(),
          signal: controller.signal,
          secrets: store.getAllSecretValues(),
        });
        void store
          .appendRun(
            buildColabTraceRecord({
              action: 'exec',
              status: res?.ok ? 'succeeded' : controller.signal.aborted ? 'aborted' : 'failed',
              startedAt: colabExecStartedIso,
              durationMs: Math.max(0, Date.now() - colabExecStartedMs),
              error: res?.ok ? '' : safeShortMessage(res?.error || '', store.getAllSecretValues(), 160),
              pluginVersion: PLUGIN_VERSION,
              hostSurface: 'app',
            }),
            { skipTokenStats: true },
          )
          .catch(() => {});
        return okResult(res.ok ? 'Execution complete' : res.error || 'Execution failed', res);
      } catch (err) {
        void store
          .appendRun(
            buildColabTraceRecord({
              action: 'exec',
              status: controller.signal.aborted ? 'aborted' : 'failed',
              startedAt: colabExecStartedIso,
              durationMs: Math.max(0, Date.now() - colabExecStartedMs),
              error: safeShortMessage(err?.message || String(err), store.getAllSecretValues(), 160),
              pluginVersion: PLUGIN_VERSION,
              hostSurface: 'app',
            }),
            { skipTokenStats: true },
          )
          .catch(() => {});
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      } finally {
        if (activeColabExecController === controller) {
          activeColabExecController = null;
        }
      }
    },
  );

  server.registerTool(
    'app_colab_exec_cancel',
    {
      title: 'Cancel Google Colab Execution',
      description: 'Abort the currently running Colab code execution subprocess.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const cancelled = cancelActiveColabExec();
      return okResult(cancelled ? 'Execution cancelled' : 'No active execution', { ok: true, cancelled });
    },
  );

  server.registerTool(
    'app_colab_ls',
    {
      title: 'List Google Colab Remote Files',
      description: 'List files in a remote Colab directory via official `colab ls`.',
      inputSchema: {
        session: z.string(),
        path: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ session, path = '/content' }) => {
      try {
        await reloadAndSync();
        const res = await listColabFiles(cliManager, {
          session,
          path,
          authMode: getColabAuthMode(),
          secrets: store.getAllSecretValues(),
        });
        if (!res.ok) return errResult(res.error || 'Failed to list files.', { errorCode: res.errorCode });
        return okResult('OK', res);
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_rm',
    {
      title: 'Delete Google Colab Remote File',
      description: 'Delete a remote file inside a named Colab runtime via official `colab rm`.',
      inputSchema: {
        session: z.string(),
        path: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ session, path }) => {
      try {
        await reloadAndSync();
        const res = await deleteColabFile(cliManager, {
          session,
          path,
          authMode: getColabAuthMode(),
          secrets: store.getAllSecretValues(),
        });
        if (!res.ok) return errResult(res.error || 'Failed to delete file.', { errorCode: res.errorCode });
        return okResult(res.message || 'Deleted', { ok: true, message: res.message });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_inspect_before_stop',
    {
      title: 'Inspect Colab Runtime Before Stop',
      description: 'Read-only scan of /content and Hugging Face cache for large weights and recent outputs before stopping a runtime.',
      inputSchema: {
        session: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ session }) => {
      try {
        await reloadAndSync();
        const res = await inspectColabRuntimeBeforeStop(cliManager, {
          session,
          authMode: getColabAuthMode(),
          secrets: store.getAllSecretValues(),
        });
        return okResult(res.ok ? 'Inspection complete' : res.error || 'Inspection failed', res);
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_drive_status',
    {
      title: 'Check Google Drive Direct Upload Status',
      description: 'Check local gcloud ADC availability and minimal drive.file scope (never exposes access tokens).',
      inputSchema: {
        quotaProject: z.string().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ quotaProject, forceRefresh } = {}) => {
      try {
        await reloadAndSync();
        const resolvedProject =
          quotaProject !== undefined ? quotaProject : store.config.colabMonitor?.driveDirectUpload?.quotaProject || '';
        const status = await adcDriveStatusCache.getStatus({
          quotaProject: resolvedProject,
          forceRefresh: Boolean(forceRefresh),
        });
        return okResult(status.ok ? 'Google Drive direct upload ready' : status.error || 'Drive not ready', status);
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_colab_upload_to_drive',
    {
      title: 'Direct Upload Colab File to Google Drive',
      description: 'Initiate a Google Drive v3 resumable upload URI locally and upload directly from the Colab VM (0 local bandwidth).',
      inputSchema: {
        session: z.string(),
        remotePath: z.string(),
        filename: z.string().optional(),
        folderId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ session, remotePath, filename, folderId }) => {
      try {
        await reloadAndSync();
        const du = store.config.colabMonitor?.driveDirectUpload || {};
        const uploadStartedMs = Date.now();
        const uploadStartedIso = new Date(uploadStartedMs).toISOString();
        const res = await uploadColabFileDirectToDrive(cliManager, {
          session,
          remotePath,
          filename: filename || '',
          folderId: folderId || du.folderId || '',
          folderName: du.folderName || undefined,
          quotaProject: du.quotaProject || '',
          authMode: getColabAuthMode(),
          secrets: store.getAllSecretValues(),
        });
        void store
          .appendRun(
            buildColabTraceRecord({
              action: 'upload_to_drive',
              status: res?.ok ? 'succeeded' : 'failed',
              startedAt: uploadStartedIso,
              durationMs: Math.max(0, Date.now() - uploadStartedMs),
              error: res?.ok ? '' : safeShortMessage(res?.error || '', store.getAllSecretValues(), 160),
              pluginVersion: PLUGIN_VERSION,
              hostSurface: 'app',
            }),
            { skipTokenStats: true },
          )
          .catch(() => {});
        if (!res.ok) {
          return errResult(res.error || 'Direct Drive upload failed.', { errorCode: res.errorCode });
        }
        if (
          res.createdFolder &&
          res.folderId &&
          !du.folderId &&
          router.getActiveRunsSummary().length === 0
        ) {
          await store.updateColabMonitor({
            driveDirectUpload: { ...du, folderId: res.folderId },
          }).catch(() => {});
        }
        return okResult(`Uploaded ${res.name || remotePath} to Google Drive`, {
          ok: true,
          fileId: res.fileId,
          name: res.name,
          size: res.size,
          webViewLink: res.webViewLink,
          folderId: res.folderId,
          config: store.getConfig(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_export_colab_presets',
    {
      title: 'Export Google Colab Presets JSON',
      description: 'Export all or one Google Colab quick preset as standalone shareable JSON.',
      inputSchema: {
        presetId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ presetId = '' } = {}) => {
      try {
        await reloadAndSync();
        const payload = store.exportColabPresets(PLUGIN_VERSION, { presetId });
        return okResult('Colab presets exported', {
          ok: true,
          jsonText: JSON.stringify(payload, null, 2),
          presetCount: payload.presets.length,
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_import_colab_presets',
    {
      title: 'Import Google Colab Presets JSON',
      description: 'Import Google Colab quick presets from standalone JSON in merge or replace mode.',
      inputSchema: {
        jsonText: z.string(),
        mode: z.enum(['merge', 'replace']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ jsonText, mode = 'merge' }) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        await reloadAndSync();
        const lockedAfterReload = guardConfigWritable();
        if (lockedAfterReload) return lockedAfterReload;
        const res = await store.importColabPresets(jsonText, { mode });
        logger.info('plugin', 'config.colab_presets_import', 'Imported Google Colab presets', {
          mode,
          addedCount: res.addedCount,
          updatedCount: res.updatedCount,
          totalCount: res.totalCount,
        });
        return okResult('Colab presets imported', {
          ok: true,
          addedCount: res.addedCount,
          updatedCount: res.updatedCount,
          totalCount: res.totalCount,
          config: store.getConfig(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_refresh_provider_quotas',
    {
      title: 'Refresh Pay-As-You-Go Provider Quotas',
      description: 'Query remaining balance / quota with persistent TTL cache for PackyCode, DeepSeek, OpenRouter, Moonshot, and compatible API gateways.',
      inputSchema: {
        providerId: z.string().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ providerId, forceRefresh = true } = {}) => {
      try {
      await reloadAndSync();
      const ttlSec = Math.max(DEFAULT_BALANCE_TTL_SEC, store.config.failover?.agyUsageCacheSec || DEFAULT_BALANCE_TTL_SEC);
      const targets = providerId
        ? [getOwnProvider(providerId)].filter((p) => p && p.kind === 'payg')
        : Object.values(store.config.providers).filter((p) => p && p.kind === 'payg' && p.enabled);

      const { results, stats } = await providerBalanceCache.refreshProvidersBatch(
        targets.map((provider) => ({
          provider,
          baseUrl: getEffectiveBaseUrl(provider),
          keyEntries: store.secrets.keys[provider.id] || [],
          balanceAuth: store.getBalanceAuth(provider.id),
        })),
        {
          forceRefresh: forceRefresh !== false,
          ttlSec,
        },
      );
      if (forceRefresh !== false && results.length > 0) {
        logger.info('plugin', 'quota.provider.refresh', `Refreshed balance for ${results.length} provider(s)`, {
          uniqueRequests: stats.uniqueRequests,
          deduped: stats.deduped,
          providers: results.map((r) => ({ id: r.providerId, ok: r.ok, code: r.errorCode || 'ok' })),
        });
      }
      const refreshedProviderIds = results
        .filter((r) => r && r.ok && !r.rateLimited && !r.lastError)
        .map((r) => r.providerId);
      const failedProviderIds = results
        .filter((r) => r && (!r.ok || r.rateLimited || r.lastError))
        .map((r) => r.providerId);
      const firstErr = results.find((r) => r && (r.lastError || (!r.ok && r.error)));

      let packyGroupSynced = false;
      let latestPackyCatalog = null;
      if (forceRefresh !== false && router.getActiveRunsSummary().length === 0) {
        for (const provider of targets) {
          if (router.getActiveRunsSummary().length !== 0) break;
          if (!isPackyCodeProvider(provider, getEffectiveBaseUrl(provider))) continue;
          const balanceAuth = store.getBalanceAuth(provider.id);
          if (!balanceAuth?.systemAccessToken || !balanceAuth?.userId) continue;
          const pool = store.secrets.keys[provider.id] || [];
          const hasPendingGroup = pool.some(
            (k) => k && (!k.tokenGroup || k.groupSource === '' || k.groupSource === 'inferred'),
          );
          if (!providerId && !hasPendingGroup) continue;
          const syncRes = await syncPackyConsoleGroups({
            store,
            providerId: provider.id,
            providerBalanceCache,
            fetchModelsForProvider,
            logger,
            refreshConsoleSourced: Boolean(providerId),
            canWrite: () => router.getActiveRunsSummary().length === 0,
          }).catch(() => null);
          if (syncRes?.ok && syncRes.matchedCount > 0) packyGroupSynced = true;
          if (syncRes?.packyCatalog) latestPackyCatalog = syncRes.packyCatalog;
        }
      }

      return okResult('Provider quotas refreshed', {
        ok: true,
        providerQuotas: providerBalanceCache.getAll(),
        refreshedProviderIds,
        failedProviderIds,
        refreshError: firstErr?.lastError || firstErr?.error || '',
        ...(packyGroupSynced ? { keys: store.getPublicKeys(), config: store.getConfig() } : {}),
        ...(latestPackyCatalog ? { packyCatalog: latestPackyCatalog } : {}),
      });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_save_routing',
    {
      title: 'Save Routing & Failover',
      description: 'Persist Stage 2/3 priority queues and failover parameters.',
      inputSchema: {
        routing: z.any().optional(),
        failover: z.any().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ routing, failover }) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        const saved = await store.updateRouting(routing, failover);
        return okResult('Routing saved', { ...saved, config: store.getConfig() });
      } catch (err) {
        return errResult(err?.message || '配置参数错误');
      }
    },
  );

  server.registerTool(
    'app_export_config',
    {
      title: 'Export Safe Config Backup',
      description: 'Export full non-sensitive plugin config backup with pluginVersion metadata (guaranteed zero secrets).',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        await reloadAndSync();
        const backup = store.exportSafeConfig(PLUGIN_VERSION);
        return okResult(JSON.stringify(backup, null, 2), { backup });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_import_config',
    {
      title: 'Import Safe Config Backup',
      description: 'Validate version and parameters, then import full plugin config backup without touching secrets.json.',
      inputSchema: {
        jsonText: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async ({ jsonText }) => {
      await reloadAndSync();
      const locked = guardConfigWritable();
      if (locked) return locked;
      let parsed;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        return errResult('配置参数错误');
      }
      const prevCliPaths = { ...(store.config.cliPaths || {}) };
      const prevPreferHomebrew = store.config.preferHomebrew !== false;
      let config;
      try {
        config = await store.importSafeConfig(parsed, { currentPluginVersion: PLUGIN_VERSION });
      } catch (err) {
        const msg = err?.message || '配置参数错误';
        logger.warn('plugin', 'config.import.rejected', `Config backup import rejected: ${msg}`);
        if (msg === '低版本插件无法导入高版本插件配置') {
          return errResult(msg);
        }
        const storageCodes = new Set([
          'ELOCKTIMEOUT',
          'EACCES',
          'EPERM',
          'ENOSPC',
          'EROFS',
          'EIO',
          'EBUSY',
          'EMFILE',
        ]);
        if (err?.code && storageCodes.has(err.code)) {
          return errResult(safeShortMessage(msg, store.getAllSecretValues(), 180));
        }
        return errResult('配置参数错误');
      }

      const warnings = [];
      providerBalanceCache.clear();
      opencodeQuotaCache.clear();
      colabQuotaCache.clear();
      colabIdleTracker.clearAll();
      colabOverviewCache.clearAll();
      agyQuotaCache.clear?.();
      const nextPreferHomebrew = config.preferHomebrew !== false;
      for (const cliId of Object.keys(CLI_SPECS || {})) {
        const prevPath = prevCliPaths[cliId] || '';
        const cachedPath = cliManager.cache.get(cliId)?.state?.customPath || '';
        const nextPath = config.cliPaths?.[cliId] || '';
        if (prevPath !== nextPath || cachedPath !== nextPath || prevPreferHomebrew !== nextPreferHomebrew) {
          cliManager.invalidate(cliId);
        }
      }
      await providerBalanceCache.flush().catch(() => {});
      try {
        logger.configure(config.logging);
      } catch (err) {
        warnings.push(`Logger reconfiguration failed: ${err?.message || String(err)}`);
      }
      if (config.logging?.enabled !== false) {
        try {
          await logger.rotateAndPrune();
        } catch (err) {
          const detail = err?.message || String(err);
          warnings.push(`Post-import log rotation failed: ${detail}`);
          logger.warn('plugin', 'config.import.log_maintenance_failed', `Post-import log rotation failed: ${detail}`);
        }
      }
      updater.lastCheck = null;
      try {
        const syncRes = await syncSkillTriggersIfAllowed(config.triggers, config.triggerMode, {
          ensureChannel: true,
        });
        if (syncRes?.error) {
          warnings.push(`Trigger synchronization failed: ${syncRes.error}`);
        }
      } catch (err) {
        const detail = err?.message || String(err);
        warnings.push(`Trigger synchronization failed: ${detail}`);
        logger.warn('plugin', 'config.import.trigger_sync_failed', `Post-import trigger sync failed: ${detail}`);
      }
      logger.info('plugin', 'config.import', 'Imported configuration backup', {
        warningCount: warnings.length,
      });
      return okResult('配置导入成功', {
        ok: true,
        config,
        keys: store.getPublicKeys(),
        balanceAuth: store.getPublicBalanceAuth(),
        cooldowns: store.getAllCooldowns(),
        clis: cliManager.getCachedStates(),
        agyQuota: agyQuotaCache.getCached(),
        opencodeQuota: opencodeQuotaCache.getCached(),
        colabQuota: colabQuotaCache.getCached(),
      colabOverview: colabOverviewCache.getDisplaySnapshot({ colabQuota: colabQuotaCache.getCached() }),
        providerQuotas: providerBalanceCache.getAll(),
        updaterStatus: updater.getState(),
        loggingMeta: await getLoggingMetaCached(),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    },
  );

  server.registerTool(
    'app_set_language',
    {
      title: 'Set UI Language',
      description: 'Persist Model Scheduler console display language (host, zh, en, ko, ja, ru, la).',
      inputSchema: {
        language: z.enum(['host', 'zh', 'en', 'ko', 'ja', 'ru', 'la']),
      },
      _meta: APP_ONLY_META,
    },
    async ({ language }) => {
      try {
        const config = await store.updateUiLanguage(language);
        return okResult('OK', { ok: true, config });
      } catch (err) {
        return errResult(err?.message || '配置参数错误');
      }
    },
  );

  server.registerTool(
    'app_add_provider',
    {
      title: 'Add Provider',
      description: 'Add a new provider from a built-in template or custom configuration with unique name validation.',
      inputSchema: {
        templateId: z.string().optional(),
        name: z.string(),
        baseUrl: z.string().optional(),
        wireApi: z.enum(['chat', 'responses', 'anthropic', 'gemini']).optional(),
        cli: z.enum(['auto', 'codex', 'claude', 'opencode', 'dsh']).optional(),
        tokenGroup: z.string().optional(),
        consoleUrl: z.string().optional(),
        endpointFailover: z.boolean().optional(),
        timeoutSec: z.number().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        const provider = await store.addProvider(args);
        return okResult('Provider added', {
          ok: true,
          provider,
          config: store.getConfig(),
          keys: store.getPublicKeys(),
          balanceAuth: store.getPublicBalanceAuth(),
        });
      } catch (err) {
        return errResult(err?.message || String(err));
      }
    },
  );

  server.registerTool(
    'app_save_balance_auth',
    {
      title: 'Save Console Balance Credentials',
      description: 'Securely store or clear PackyCode / New-API console balance credentials (System Access Token in secrets.json + User ID + Console URL).',
      inputSchema: {
        providerId: z.string(),
        action: z.enum(['save', 'clear']).optional(),
        systemAccessToken: z.string().optional(),
        userId: z.string().optional(),
        consoleUrl: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ providerId, action = 'save', systemAccessToken, userId, consoleUrl }) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        await reloadAndSync();
        const lockedAfterReload = guardConfigWritable();
        if (lockedAfterReload) return lockedAfterReload;
        const provider = getOwnProvider(providerId);
        if (!provider) return errResult(`Unknown provider: ${providerId}`);
        if (action === 'clear') {
          await store.clearBalanceCredentials(providerId);
        } else {
          await store.setBalanceCredentials(providerId, { systemAccessToken, userId, consoleUrl });
        }
        providerBalanceCache.deleteProvider(providerId);
        const updatedProvider = getOwnProvider(providerId);
        const balanceAuth = store.getBalanceAuth(providerId);
        let quotaResult = null;
        let consoleGroupSync = null;
        if (action !== 'clear' && balanceAuth?.systemAccessToken && balanceAuth?.userId) {
          quotaResult = await providerBalanceCache
            .refreshProvider({
              provider: updatedProvider,
              baseUrl: getEffectiveBaseUrl(updatedProvider),
              keyEntries: store.secrets.keys[providerId] || [],
              balanceAuth,
              forceRefresh: true,
            })
            .catch(() => null);
          if (isPackyCodeProvider(updatedProvider, getEffectiveBaseUrl(updatedProvider))) {
            consoleGroupSync = await syncPackyConsoleGroups({
              store,
              providerId,
              providerBalanceCache,
              fetchModelsForProvider,
              logger,
              refreshConsoleSourced: true,
              canWrite: () => router.getActiveRunsSummary().length === 0,
            }).catch(() => null);
          }
        }
        return okResult(action === 'clear' ? 'Balance credentials cleared' : 'Balance credentials saved', {
          ok: true,
          config: store.getConfig(),
          keys: store.getPublicKeys(),
          balanceAuth: store.getPublicBalanceAuth(),
          providerQuotas: providerBalanceCache.getAll(),
          quotaResult,
          consoleGroupSync,
          ...(consoleGroupSync?.packyCatalog ? { packyCatalog: consoleGroupSync.packyCatalog } : {}),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_get_packy_catalog',
    {
      title: 'Fetch PackyCode Official Pricing & Group Catalog',
      description: 'Fetch live PackyCode groups, multipliers, supported protocols, and model lists from public /api/pricing.',
      inputSchema: {
        forceRefresh: z.boolean().optional(),
        tokenGroup: z.string().optional(),
        wireApi: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ forceRefresh = false, tokenGroup = '', wireApi = '' } = {}) => {
      try {
        const pricingRes = await fetchPackyPricingCatalog({ forceRefresh });
        if (!pricingRes.ok || !pricingRes.payload) {
          return errResult(pricingRes.error || 'Failed to fetch PackyCode pricing catalog.');
        }
        const summary = extractPackyCatalogSummary(pricingRes.payload, { tokenGroup, wireApi });
        return okResult(`Loaded ${summary.groups.length} PackyCode groups`, {
          ok: true,
          cached: pricingRes.cached,
          catalog: summary,
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_delete_provider',
    {
      title: 'Delete Provider',
      description: 'Remove a non-builtin provider along with its routing slots and key pool.',
      inputSchema: {
        providerId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ providerId }) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        await reloadAndSync();
        const lockedAfterReload = guardConfigWritable();
        if (lockedAfterReload) return lockedAfterReload;
        const deletedProv = getOwnProvider(providerId);
        const config = await store.deleteProvider(providerId);
        providerBalanceCache.deleteProvider(providerId);
        if (deletedProv?.cli === 'opencode') {
          opencodeQuotaCache.clear();
        }
        return okResult('Provider deleted', {
          ok: true,
          config,
          keys: store.getPublicKeys(),
          balanceAuth: store.getPublicBalanceAuth(),
          cooldowns: store.getAllCooldowns(),
          opencodeQuota: opencodeQuotaCache.getCached(),
          providerQuotas: providerBalanceCache.getAll(),
        });
      } catch (err) {
        return errResult(err?.message || String(err));
      }
    },
  );

  server.registerTool(
    'app_save_provider',
    {
      title: 'Save Provider Settings',
      description: 'Update non-sensitive provider configuration (name, Base URL, wire API, model, selected models, timeout, sandbox).',
      inputSchema: {
        providerId: z.string(),
        patch: z.record(z.any()),
        agyAllowCreditOverages: z.boolean().optional(),
        agyExecMode: z.enum(['auto', 'accept-edits']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ providerId, patch, agyAllowCreditOverages, agyExecMode }) => {
      await reloadAndSync();
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        const effectivePatch = {
          ...patch,
          ...(agyAllowCreditOverages !== undefined ? { agyAllowCreditOverages } : {}),
          ...(agyExecMode !== undefined ? { agyExecMode } : {}),
        };
        if (
          'agyAllowCreditOverages' in effectivePatch &&
          effectivePatch.agyAllowCreditOverages !== undefined &&
          typeof effectivePatch.agyAllowCreditOverages !== 'boolean'
        ) {
          return errResult('配置参数错误');
        }
        if (
          'agyExecMode' in effectivePatch &&
          effectivePatch.agyExecMode !== undefined &&
          (typeof effectivePatch.agyExecMode !== 'string' ||
            (effectivePatch.agyExecMode !== 'auto' && effectivePatch.agyExecMode !== 'accept-edits'))
        ) {
          return errResult('配置参数错误');
        }
        const provider = await store.updateProvider(providerId, effectivePatch);
        if (
          'baseUrl' in effectivePatch ||
          'wireApi' in effectivePatch ||
          'enabled' in effectivePatch ||
          'consoleUrl' in effectivePatch ||
          'balanceUserId' in effectivePatch ||
          'tokenGroup' in effectivePatch
        ) {
          providerBalanceCache.deleteProvider(providerId);
        }
        if (provider?.cli === 'opencode' && provider.enabled === false) {
          opencodeQuotaCache.clear();
        }
        return okResult('Provider saved', {
          ok: true,
          provider,
          config: store.getConfig(),
          keys: store.getPublicKeys(),
          balanceAuth: store.getPublicBalanceAuth(),
          cooldowns: store.getAllCooldowns(),
          opencodeQuota: opencodeQuotaCache.getCached(),
          providerQuotas: providerBalanceCache.getAll(),
        });
      } catch (err) {
        return errResult(err?.message || String(err));
      }
    },
  );

  server.registerTool(
    'app_fetch_models',
    {
      title: 'Fetch Provider Models',
      description: 'Fetch available model IDs from provider gateway (/models) or official CLI (agy models / opencode models).',
      inputSchema: {
        providerId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ providerId }) => {
      try {
        await reloadAndSync();
        const res = await fetchModelsForProvider(providerId);
        return okResult(res.ok ? `Fetched ${res.models.length} models` : res.error, {
          ...res,
          config: store.getConfig(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_manage_keys',
    {
      title: 'Manage Pay-As-You-Go Keys',
      description: 'Add, bulk import, reorder, toggle, rename, reset, or delete pay-as-you-go API keys.',
      inputSchema: {
        providerId: z.string(),
        action: z.enum(['add', 'bulk_import', 'update', 'set_group', 'move', 'reorder', 'delete', 'set_rotation']),
        label: z.string().optional(),
        secret: z.string().optional(),
        rawText: z.string().optional(),
        keyId: z.string().optional(),
        orderedKeyIds: z.array(z.string()).optional(),
        enabled: z.boolean().optional(),
        resetState: z.boolean().optional(),
        tokenGroup: z.string().optional(),
        tokenGroups: z.array(z.string().max(40)).max(12).optional(),
        confirmGroup: z.boolean().optional(),
        direction: z.enum(['up', 'down']).optional(),
        rotationMode: z.enum(['ordered', 'round_robin']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        let autoSync = null;
        let bulkStats = null;
        let packyCatalog = null;
        if (args.action === 'add') {
          const hasManualGroups =
            (Array.isArray(args.tokenGroups) && args.tokenGroups.length > 0) || Boolean(args.tokenGroup);
          const { added } = await store.addKey(args.providerId, {
            label: args.label,
            secret: args.secret,
            tokenGroup: args.tokenGroup,
            tokenGroups: args.tokenGroups,
            groupSource: hasManualGroups ? 'manual' : '',
          });
          autoSync = await syncAfterKeysAdded({
            store,
            providerId: args.providerId,
            addedKeyIds: added?.id ? [added.id] : [],
            providerBalanceCache,
            opencodeQuotaCache,
            opencodeEffortsCache,
            fetchModelsForProvider,
            logger,
            canWrite: () => router.getActiveRunsSummary().length === 0,
          }).catch(() => null);
          if (autoSync?.packyCatalog) packyCatalog = autoSync.packyCatalog;
        } else if (args.action === 'bulk_import') {
          const hasManualGroups =
            (Array.isArray(args.tokenGroups) && args.tokenGroups.length > 0) || Boolean(args.tokenGroup);
          const { addedCount, skippedCount, addedKeyIds } = await store.bulkImportKeys(args.providerId, args.rawText, {
            tokenGroup: args.tokenGroup,
            tokenGroups: args.tokenGroups,
            groupSource: hasManualGroups ? 'manual' : '',
          });
          bulkStats = { addedCount, skippedCount };
          if (addedKeyIds?.length > 0) {
            autoSync = await syncAfterKeysAdded({
              store,
              providerId: args.providerId,
              addedKeyIds,
              providerBalanceCache,
              opencodeQuotaCache,
              opencodeEffortsCache,
              fetchModelsForProvider,
              logger,
              canWrite: () => router.getActiveRunsSummary().length === 0,
            }).catch(() => null);
            if (autoSync?.packyCatalog) packyCatalog = autoSync.packyCatalog;
          }
        } else if (args.action === 'set_group') {
          await store.updateKeyMeta(args.providerId, args.keyId, {
            ...(args.tokenGroups !== undefined
              ? { tokenGroups: args.tokenGroups, groupSource: 'manual' }
              : args.tokenGroup !== undefined
                ? { tokenGroup: args.tokenGroup, groupSource: 'manual' }
                : {}),
            ...(args.confirmGroup ? { confirmGroup: true } : {}),
          });
          const p = getOwnProvider(args.providerId);
          if (p && isPackyCodeProvider(p, getEffectiveBaseUrl(p))) {
            const catRes = await fetchModelsForProvider(args.providerId).catch(() => null);
            if (catRes?.packyCatalog) packyCatalog = catRes.packyCatalog;
          }
        } else if (args.action === 'update') {
          await store.updateKeyMeta(args.providerId, args.keyId, {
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
            const p = getOwnProvider(args.providerId);
            if (p && isPackyCodeProvider(p, getEffectiveBaseUrl(p))) {
              const catRes = await fetchModelsForProvider(args.providerId).catch(() => null);
              if (catRes?.packyCatalog) packyCatalog = catRes.packyCatalog;
            }
          }
        } else if (args.action === 'move') {
          if (args.direction !== 'up' && args.direction !== 'down') {
            return errResult('direction must be up or down');
          }
          await store.moveKey(args.providerId, args.keyId, args.direction);
        } else if (args.action === 'reorder') {
          await store.reorderKeys(args.providerId, args.orderedKeyIds);
        } else if (args.action === 'delete') {
          await store.deleteKey(args.providerId, args.keyId);
        } else if (args.action === 'set_rotation') {
          if (args.rotationMode !== 'ordered' && args.rotationMode !== 'round_robin') {
            return errResult('rotationMode must be ordered or round_robin');
          }
          await reloadAndSync();
          const lockedAfterReload = guardConfigWritable();
          if (lockedAfterReload) return lockedAfterReload;
          const targetProv = getOwnProvider(args.providerId);
          if (!targetProv) return errResult(`Unknown provider: ${args.providerId}`);
          if (targetProv.kind !== 'payg') {
            return errResult('Only pay-as-you-go providers support key rotation mode.');
          }
          await store.updateProvider(
            args.providerId,
            { rotationMode: args.rotationMode },
            { preserveCooldowns: true },
          );
        }

        if (args.action === 'delete' || args.action === 'update') {
          providerBalanceCache.deleteProvider(args.providerId);
          if (getOwnProvider(args.providerId)?.cli === 'opencode') {
            opencodeQuotaCache.clear();
          }
        }

        return okResult('Keys updated', {
          ok: true,
          ...(bulkStats ? { addedCount: bulkStats.addedCount, skippedCount: bulkStats.skippedCount } : {}),
          ...(autoSync ? { autoSync: { ...autoSync, packyCatalog: undefined } } : {}),
          ...(packyCatalog ? { packyCatalog } : {}),
          keys: store.getPublicKeys(),
          config: store.getConfig(),
          opencodeQuota: opencodeQuotaCache.getCached(),
          providerQuotas: providerBalanceCache.getAll(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_test_key',
    {
      title: 'Test Single API Key',
      description: 'Manually test a single pay-as-you-go API key against its configured gateway (/models) and optionally sync models.',
      inputSchema: {
        providerId: z.string(),
        keyId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ providerId, keyId }) => {
      try {
      await reloadAndSync();
      const provider = getOwnProvider(providerId);
      const keyEntry = store.getSecretKeyById(providerId, keyId);
      if (!provider || !keyEntry) return errResult('Provider or key not found.');

      const effBaseUrl = getEffectiveBaseUrl(provider);
      const isUnifiedPacky = isUnifiedPackyProvider(provider, effBaseUrl);
      const keyGroups = getKeyEffectivePackyGroups(keyEntry);
      const packyCompliance = getPackyGroupCompliance(provider, effBaseUrl, {
        tokenGroupOverride: keyGroups[0] || '',
        autoGroups: keyEntry.autoGroups || null,
        keyTokenGroups: keyGroups,
      });

      const canWriteNow = () => router.getActiveRunsSummary().length === 0;
      let writeSkipped = false;

      // P0 compliance guard: never send bare HTTP /v1/models probes with restricted or unified PackyCode keys.
      // Instead, validate the key via PackyCode's console usage endpoint (`/api/usage/token/`), check official CLI readiness,
      // and sync the public `/api/pricing` model catalog.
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
          ? await cliManager.resolveExecutable(packyCompliance.requiredCli)
          : null;
        const cliReady = packyCompliance.requiredCli ? Boolean(cliInfo) : true;

        if (tokenRes.ok) {
          const directGroups =
            Array.isArray(tokenRes.directGroups) && tokenRes.directGroups.length > 0
              ? tokenRes.directGroups
              : tokenRes.directGroup
                ? [tokenRes.directGroup]
                : [];
          if (tokenRes.tokenName || tokenRes.expiresAt || (directGroups.length > 0 && keyEntry.groupSource !== 'manual')) {
            if (canWriteNow()) {
              await store.updateKeyMeta(providerId, keyId, {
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
            directGroups.length === 0 &&
            keyEntry.groupSource !== 'manual'
          ) {
            const bAuth = store.getBalanceAuth(providerId);
            if (bAuth?.systemAccessToken && bAuth?.userId) {
              if (canWriteNow()) {
                const sRes = await syncPackyConsoleGroups({
                  store,
                  providerId,
                  providerBalanceCache,
                  fetchModelsForProvider,
                  logger,
                  canWrite: canWriteNow,
                }).catch(() => null);
                if (sRes?.configWriteSkipped) writeSkipped = true;
              } else {
                writeSkipped = true;
              }
            }
          }
          const catRes = await fetchModelsForProvider(providerId);
          const modelCount = catRes.models?.length || 0;
          if (canWriteNow()) {
            await safeRecordKeyOutcome(providerId, keyId, { ok: true, latencyMs });
          } else {
            writeSkipped = true;
          }
          const extraConfigFlag = catRes.configWriteSkipped || writeSkipped || !canWriteNow() ? { configWriteSkipped: true } : {};
          await providerBalanceCache
            .refreshProvider({
              provider,
              baseUrl: effBaseUrl,
              keyEntries: store.secrets.keys[providerId] || [],
              balanceAuth: store.getBalanceAuth(providerId),
              forceRefresh: true,
            })
            .catch(() => {});
          const note = !packyCompliance.requiredCli
            ? `Key valid (${latencyMs}ms; console verified, ${modelCount} models synced).`
            : cliReady
              ? `Key valid (${latencyMs}ms; ${packyCompliance.group} group: console verified, official "${packyCompliance.requiredCli}" CLI ready, ${modelCount} models synced).`
              : `Key valid (${latencyMs}ms; ${packyCompliance.group} group: console verified, but required official "${packyCompliance.requiredCli}" CLI is not installed yet).`;
          return okResult(note, {
            ok: true,
            skippedHttpProbe: true,
            requiredCli: packyCompliance.requiredCli,
            cliReady,
            latencyMs,
            modelCount,
            ...extraConfigFlag,
            warning: cliReady ? '' : note,
            error: '',
            keys: store.getPublicKeys(),
            config: store.getConfig(),
            providerQuotas: providerBalanceCache.getAll(),
          });
        }

        if (tokenRes.errorCode === 'unsupported') {
          const catRes = await fetchModelsForProvider(providerId);
          const modelCount = catRes.models?.length || 0;
          if (cliReady) {
            if (canWriteNow()) {
              await safeRecordKeyOutcome(providerId, keyId, { ok: true, latencyMs });
            } else {
              writeSkipped = true;
            }
          }
          const extraConfigFlag = catRes.configWriteSkipped || writeSkipped || !canWriteNow() ? { configWriteSkipped: true } : {};
          const note = cliReady
            ? `Compliant check passed (${packyCompliance.group} group: console usage endpoint unavailable; official "${packyCompliance.requiredCli}" CLI ready, ${modelCount} models synced).`
            : `Direct HTTP probe skipped for PackyCode "${packyCompliance.group}" safety, and required official "${packyCompliance.requiredCli}" CLI is not installed.`;
          return okResult(note, {
            ok: cliReady,
            skippedHttpProbe: true,
            requiredCli: packyCompliance.requiredCli,
            cliReady,
            latencyMs,
            modelCount,
            ...extraConfigFlag,
            error: cliReady ? '' : note,
            keys: store.getPublicKeys(),
            config: store.getConfig(),
            providerQuotas: providerBalanceCache.getAll(),
          });
        }

        const failure = classifyFailure(
          {
            status: tokenRes.status,
            message: tokenRes.error,
            secrets: store.getAllSecretValues(),
          },
          store.config.failover,
        );
        if (canWriteNow()) {
          await safeRecordKeyOutcome(providerId, keyId, {
            ok: false,
            latencyMs,
            failure,
          });
        } else {
          writeSkipped = true;
        }
        return okResult(tokenRes.error || 'PackyCode key verification failed', {
          ok: false,
          skippedHttpProbe: true,
          requiredCli: packyCompliance.requiredCli,
          cliReady,
          latencyMs,
          modelCount: provider.fetchedModels?.length || 0,
          ...(writeSkipped || !canWriteNow() ? { configWriteSkipped: true } : {}),
          error: tokenRes.error || 'PackyCode key verification failed',
          keys: store.getPublicKeys(),
          config: store.getConfig(),
          providerQuotas: providerBalanceCache.getAll(),
        });
      }

      // For providers whose `/models` endpoint is public (HTTP 200 without auth), verify the key
      // against the official authenticated endpoint first so invalid keys are never falsely marked healthy.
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
            secrets: store.getAllSecretValues(),
          },
          store.config.failover,
        );
        if (canWriteNow()) {
          await safeRecordKeyOutcome(providerId, keyId, {
            ok: false,
            latencyMs: authCheck.latencyMs,
            failure,
          });
        } else {
          writeSkipped = true;
        }
        return okResult(authCheck.error, {
          ok: false,
          latencyMs: authCheck.latencyMs,
          modelCount: 0,
          ...(writeSkipped || !canWriteNow() ? { configWriteSkipped: true } : {}),
          error: authCheck.error,
          keys: store.getPublicKeys(),
          config: store.getConfig(),
          opencodeQuota: opencodeQuotaCache.getCached(),
          providerQuotas: providerBalanceCache.getAll(),
        });
      }

      let res = await fetchHttpModels({
        baseUrl: effBaseUrl,
        apiKey: keyEntry.secret,
        wireApi: provider.wireApi,
        providerId,
      });
      if (!res.ok && authCheck.checked && authCheck.ok && provider.cli === 'opencode') {
        const cliCat = await fetchOpencodeModelsFromCli(cliManager, keyEntry.secret).catch(() => null);
        res = {
          ok: true,
          models: cliCat?.ok ? cliCat.models : [],
          latencyMs: authCheck.latencyMs || res.latencyMs,
          status: authCheck.status,
          error: '',
        };
      }
      const effectiveLatencyMs = authCheck.checked && authCheck.ok ? authCheck.latencyMs || res.latencyMs : res.latencyMs;

      if (res.ok) {
        if (canWriteNow()) {
          await safeRecordKeyOutcome(providerId, keyId, { ok: true, latencyMs: effectiveLatencyMs });
        } else {
          writeSkipped = true;
        }
        let configWriteSkipped = writeSkipped || !canWriteNow();
        if (!provider.fetchedModels?.length && res.models.length > 0) {
          if (canWriteNow()) {
            const latestProvider = getOwnProvider(providerId);
            const existingSelected = Array.isArray(latestProvider?.selectedModels)
              ? latestProvider.selectedModels
              : Array.isArray(provider.selectedModels)
                ? provider.selectedModels
                : [];
            try {
              await store.updateProvider(
                providerId,
                {
                  fetchedModels: res.models,
                  selectedModels: existingSelected.length > 0 ? existingSelected : res.models.slice(0, 8),
                  modelsFetchedAt: new Date().toISOString(),
                },
                { preserveCooldowns: true },
              );
            } catch (updateErr) {
              configWriteSkipped = true;
              logger.warn('plugin', 'key.test.models_persist_failed', `Skipped saving models during key test: ${updateErr?.message || String(updateErr)}`, { providerId });
            }
          } else {
            configWriteSkipped = true;
          }
        }
        if (provider.kind === 'payg') {
          await providerBalanceCache
            .refreshProvider({
              provider,
              baseUrl: effBaseUrl,
              keyEntries: store.secrets.keys[providerId] || [],
              balanceAuth: store.getBalanceAuth(providerId),
              forceRefresh: true,
            })
            .catch(() => {});
        } else if (provider.cli === 'opencode') {
          await opencodeQuotaCache.getQuota({ forceRefresh: true }).catch(() => {});
        }
        return okResult(`Key healthy (${effectiveLatencyMs}ms, ${res.models.length} models)`, {
          ok: true,
          latencyMs: effectiveLatencyMs,
          modelCount: res.models.length,
          ...(configWriteSkipped ? { configWriteSkipped: true } : {}),
          error: '',
          keys: store.getPublicKeys(),
          config: store.getConfig(),
          opencodeQuota: opencodeQuotaCache.getCached(),
          providerQuotas: providerBalanceCache.getAll(),
        });
      } else {
        const failure = classifyFailure(
          {
            status: res.status,
            headers: res.headers,
            message: res.error,
            timedOut: res.timedOut,
            secrets: store.getAllSecretValues(),
          },
          store.config.failover,
        );
        if (canWriteNow()) {
          await safeRecordKeyOutcome(providerId, keyId, {
            ok: false,
            latencyMs: effectiveLatencyMs,
            failure,
          });
        } else {
          writeSkipped = true;
        }
      }

      return okResult(res.error, {
        ok: false,
        latencyMs: effectiveLatencyMs,
        modelCount: res.models.length,
        ...(writeSkipped || !canWriteNow() ? { configWriteSkipped: true } : {}),
        error: res.error,
        keys: store.getPublicKeys(),
        config: store.getConfig(),
        opencodeQuota: opencodeQuotaCache.getCached(),
        providerQuotas: providerBalanceCache.getAll(),
      });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_cli_detect',
    {
      title: 'Detect Official CLIs',
      description: 'Detect local installation status, versions, and optionally latest npm versions for all 5 official CLIs.',
      inputSchema: {
        cliId: CLI_ID_ENUM.optional(),
        checkLatest: z.boolean().optional(),
        includeHidden: z.boolean().optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId, checkLatest, includeHidden, forceRefresh } = {}) => {
      try {
        await reloadAndSync();
        if (cliId) {
          await cliManager.detectOne(cliId, { forceRefresh: true, checkLatest: Boolean(checkLatest) });
        } else {
          const effIncludeHidden = includeHidden !== false;
          const effForceRefresh = forceRefresh !== undefined ? Boolean(forceRefresh) : effIncludeHidden;
          await cliManager.detectAll({
            forceRefresh: effForceRefresh,
            checkLatest: Boolean(checkLatest),
            includeHidden: Boolean(includeHidden || effForceRefresh || checkLatest),
          });
        }
        return okResult('CLI detection complete', { clis: cliManager.getCachedStates() });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || 'CLI detection failed', store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_cli_set_path',
    {
      title: 'Set Custom CLI Path',
      description: 'Validate and save a custom absolute executable path for an official CLI.',
      inputSchema: {
        cliId: CLI_ID_ENUM,
        path: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId, path }) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        const check = validateConfiguredCliPath(path);
        if (!check.ok) return errResult(check.error);
        await store.setCliPath(cliId, check.path);
        if (cliId === 'colab') {
          colabQuotaCache.clear();
          colabIdleTracker.clearAll();
          colabOverviewCache.clearAll();
          providerBalanceCache.setColabQuotaSnapshot(null);
          await providerBalanceCache.flush().catch(() => {});
        }
        await cliManager.detectOne(cliId, { forceRefresh: true, checkLatest: false });
        return okResult('CLI path saved', {
          ok: true,
          config: store.getConfig(),
          clis: cliManager.getCachedStates(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || 'Failed to save CLI path', store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_cli_set_homebrew',
    {
      title: 'Set macOS Homebrew Preference',
      description: 'Persist whether fresh CLI installations on macOS should be managed by Homebrew when available.',
      inputSchema: {
        preferHomebrew: z.boolean(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ preferHomebrew }) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        await store.updatePreferHomebrew(preferHomebrew);
        const clis = await cliManager.detectAll({ forceRefresh: true, checkLatest: false });
        return okResult('Homebrew preference saved', {
          ok: true,
          config: store.getConfig(),
          clis,
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || 'Failed to save Homebrew preference', store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_cli_install',
    {
      title: 'Install or Upgrade Official CLI',
      description: 'Start an isolated background job to install or upgrade an official CLI.',
      inputSchema: {
        cliId: CLI_ID_ENUM,
        preferHomebrew: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId, preferHomebrew }) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        if (typeof cliId !== 'string' || !Object.hasOwn(CLI_SPECS, cliId)) {
          return errResult(`Unknown CLI: ${String(cliId)}`);
        }
        await reloadAndSync();
        const lockedAfterReload = guardConfigWritable();
        if (lockedAfterReload) return lockedAfterReload;
        if (typeof preferHomebrew === 'boolean') {
          await store.updatePreferHomebrew(preferHomebrew);
        }
        const job = cliManager.startInstallJob(cliId, {
          preferHomebrew:
            typeof preferHomebrew === 'boolean' ? preferHomebrew : store.config.preferHomebrew !== false,
        });
        return okResult(`Install job started for ${cliId}`, {
          ok: true,
          job,
          config: store.getConfig(),
          clis: cliManager.getCachedStates(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_cli_uninstall',
    {
      title: 'Uninstall Official CLI',
      description: 'Start an isolated background job to uninstall an official CLI without removing user config or login state.',
      inputSchema: {
        cliId: CLI_ID_ENUM,
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId }) => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        if (typeof cliId !== 'string' || !Object.hasOwn(CLI_SPECS, cliId)) {
          return errResult(`Unknown CLI: ${String(cliId)}`);
        }
        await reloadAndSync();
        const lockedAfterReload = guardConfigWritable();
        if (lockedAfterReload) return lockedAfterReload;
        const job = cliManager.startUninstallJob(cliId);
        return okResult(`Uninstall job started for ${cliId}`, {
          ok: true,
          job,
          clis: cliManager.getCachedStates(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_cli_job_status',
    {
      title: 'Get CLI Install Job Status',
      description: 'Poll background installation status and redacted log for official CLIs.',
      inputSchema: {
        cliId: CLI_ID_ENUM.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId } = {}) => {
      try {
        return okResult('OK', {
          job: cliId ? cliManager.getJob(cliId) : null,
          clis: cliManager.getCachedStates(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_cancel_run',
    {
      title: 'Cancel Active Run',
      description: 'Abort a specific executing Stage 2/3 subtask by runId (or all active runs when omitted) and clean up its process tree.',
      inputSchema: {
        runId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ runId } = {}) => {
      try {
        if (runId !== undefined && runId !== null && !String(runId).trim()) {
          return errResult('runId must be a non-empty string; omit runId to cancel all active runs.', {
            cancelled: false,
            runId: String(runId),
            cancelledRunIds: [],
            activeRun: router.getActiveRunSummary(),
            activeRuns: router.getActiveRunsSummary(),
          });
        }
        const res = router.cancelActiveRun(runId);
        return okResult(res.message, {
          ...res,
          activeRun: router.getActiveRunSummary(),
          activeRuns: router.getActiveRunsSummary(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_clear_runs',
    {
      title: 'Clear Run History',
      description: 'Clear recent execution history entries.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        await store.clearRuns();
        router.clearCompletedRuns();
        return okResult('Run history cleared', { ok: true, runs: [] });
      } catch (err) {
        return errResult(err?.message || 'Failed to clear runs');
      }
    },
  );

  server.registerTool(
    'app_get_token_stats',
    {
      title: 'Get Token Usage Statistics',
      description: 'Query aggregated token usage statistics by time range and session.',
      inputSchema: {
        range: z.enum(['5m', '15m', '1h', '6h', '12h', '1d', '1M', '1Y']).optional(),
        stage: z.enum(['all', 'plan', 'implement']).optional(),
        query: z.string().max(120).optional(),
        sessionId: z.string().max(128).optional(),
        sortBy: z.enum(['tokens', 'recent']).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ range, stage, query, sessionId, sortBy, limit } = {}) => {
      try {
        await reloadAndSync();
        const safeStage = stage === 'plan' || stage === 'implement' ? stage : 'all';
        const stats = await store.getTokenStats({
          range,
          source: 'workflow',
          stage: safeStage,
          query,
          sessionId,
          sortBy,
          limit,
        });
        return okResult('Token stats loaded', stats);
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_clear_token_stats',
    {
      title: 'Clear Token Usage Statistics',
      description: 'Clear or preview clearing token usage statistics within a chosen time range.',
      inputSchema: {
        mode: z.enum(['all', 'last', 'older_than', 'custom']).optional(),
        preset: z.enum(['5m', '15m', '1h', '6h', '12h', '1d', '7d', '1M', '30d', '90d']).optional(),
        fromTs: z.number().min(0).optional(),
        toTs: z.number().min(0).optional(),
        dryRun: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ mode, preset, fromTs, toTs, dryRun } = {}) => {
      try {
        await reloadAndSync();
        const res = await store.clearTokenStats({
          mode,
          preset,
          fromTs,
          toTs,
          dryRun: Boolean(dryRun),
        });
        return okResult(dryRun ? 'Token stats cleanup previewed' : 'Token stats cleared', res);
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_get_diagnostics',
    {
      title: 'Generate Redacted Diagnostics',
      description: 'Generate a numbers-and-identifiers-only diagnostic report safe for troubleshooting.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        await reloadAndSync();
        const secrets = store.getAllSecretValues();
        const rawStats = await store
          .getTokenStats({ range: '1d', source: 'workflow' })
          .catch(() => null);
        const tokenStatsSummary = rawStats
          ? {
              range: rawStats.range || '1d',
              totals: rawStats.summary || null,
              stageBreakdown: rawStats.stageBreakdown || null,
              topProviders: (Array.isArray(rawStats.providers) ? rawStats.providers : []).slice(0, 6),
            }
          : null;
        const logIssues = await logger?.summarizeRecentIssues?.({ secrets }).catch(() => null);
        const report = buildDiagnosticsReport({
          pluginVersion: PLUGIN_VERSION,
          config: store.getConfig(),
          publicKeys: store.getPublicKeys(),
          cliStates: cliManager.getCachedStates(),
          agyQuota: agyQuotaCache.getCached(),
          opencodeQuota: opencodeQuotaCache.getCached(),
          colabQuota: colabQuotaCache.getCached(),
      colabOverview: colabOverviewCache.getDisplaySnapshot({ colabQuota: colabQuotaCache.getCached() }),
          providerQuotas: providerBalanceCache.getAll(),
          runs: store.getRuns(),
          tokenStatsSummary,
          logIssues,
          secrets,
        });
        return okResult(JSON.stringify(report, null, 2), { report });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  // ---- Custom Trigger Phrase Tools (App-Only) ----

  server.registerTool(
    'app_manage_triggers',
    {
      title: 'Manage Trigger Phrases',
      description: 'Add, toggle, or delete multilingual skill trigger phrases and sync SKILL.md frontmatter.',
      inputSchema: {
        action: z.enum(['add', 'toggle', 'delete', 'set_mode', 'set_orchestrator_yield']),
        phrase: z.string().optional(),
        id: z.string().optional(),
        enabled: z.boolean().optional(),
        mode: z.enum(['keywords', 'global']).optional(),
        yieldToOrchestrator: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ action, phrase, id, enabled, mode, yieldToOrchestrator }) => {
      try {
        await reloadAndSync();
        const syncTriggersSafely = async () => {
          try {
            return await syncSkillTriggersIfAllowed(store.config.triggers, store.config.triggerMode, {
              ensureChannel: true,
              yieldToOrchestrator: resolveOrchestratorYieldForMode(
                store.config,
                store.config.triggerMode,
              ),
            });
          } catch (err) {
            logger.warn(
              'plugin',
              'triggers.sync.failed',
              `SKILL.md trigger sync failed: ${err?.message || err}`,
            );
            return {
              synced: false,
              activePhrases: getActiveTriggerPhrases(store.config.triggers),
            };
          }
        };

        if (action === 'set_mode') {
          if (!mode) throw new Error('触发模式参数错误');
          const prevMode = store.config.triggerMode;
          await store.updateTriggerMode(mode);
          const syncRes = await syncTriggersSafely();
          logger.info(
            'plugin',
            'triggers.mode_changed',
            `Trigger mode changed (${prevMode} -> ${store.config.triggerMode})`,
            { prevMode, mode: store.config.triggerMode, synced: syncRes.synced },
          );
          return okResult('Trigger mode updated', {
            ok: true,
            config: store.getConfig(),
            triggersSync: {
              synced: syncRes.synced,
              ...(syncRes.skippedUnresolved ? { skippedUnresolved: true } : {}),
              ...(syncRes.skippedManaged ? { skippedManaged: true } : {}),
              activePhrases: syncRes.activePhrases,
              activeCount: syncRes.activePhrases.length,
            },
          });
        }

        if (action === 'set_orchestrator_yield') {
          if (typeof yieldToOrchestrator !== 'boolean') throw new Error('配置参数错误');
          const targetMode = mode ?? (store.config.triggerMode === 'global' ? 'global' : 'keywords');
          await store.setOrchestratorYield(targetMode, yieldToOrchestrator);
          const syncRes = await syncTriggersSafely();
          logger.info(
            'plugin',
            'triggers.orchestrator_yield_changed',
            `Orchestrator yield for ${targetMode} set to ${yieldToOrchestrator}`,
            { mode: targetMode, yieldToOrchestrator, synced: syncRes.synced },
          );
          return okResult('Orchestrator yield updated', {
            ok: true,
            config: store.getConfig(),
            triggersSync: {
              synced: syncRes.synced,
              ...(syncRes.skippedUnresolved ? { skippedUnresolved: true } : {}),
              ...(syncRes.skippedManaged ? { skippedManaged: true } : {}),
              activePhrases: syncRes.activePhrases,
              activeCount: syncRes.activePhrases.length,
            },
          });
        }

        if (action === 'add') {
          await store.addTrigger(phrase);
        } else if (action === 'toggle') {
          if (typeof enabled !== 'boolean') {
            return errResult('enabled must be a boolean');
          }
          await store.toggleTrigger(id, enabled);
        } else if (action === 'delete') {
          await store.deleteTrigger(id);
        }
        const syncRes = await syncTriggersSafely();
        logger.info('plugin', 'triggers.updated', `Trigger phrases updated (${action})`, {
          action,
          activeCount: syncRes.activePhrases.length,
          synced: syncRes.synced,
        });
        return okResult('Triggers updated', {
          ok: true,
          config: store.getConfig(),
          triggersSync: {
            synced: syncRes.synced,
            ...(syncRes.skippedUnresolved ? { skippedUnresolved: true } : {}),
            ...(syncRes.skippedManaged ? { skippedManaged: true } : {}),
            activePhrases: syncRes.activePhrases,
            activeCount: syncRes.activePhrases.length,
          },
        });
      } catch (err) {
        return errResult(err?.message || '配置参数错误');
      }
    },
  );

  // ---- Structured Logging Tools (App-Only) ----

  server.registerTool(
    'app_save_logging',
    {
      title: 'Save Logging Settings',
      description: 'Update plugin/model logging toggle, level (info/warn/error), rotation retention hours, and log directory.',
      inputSchema: {
        enabled: z.boolean().optional(),
        level: z.enum(['info', 'warn', 'error']).optional(),
        retentionHours: z.number().int().min(1).max(720).optional(),
        dir: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args = {}) => {
      try {
        const saved = await store.updateLogging(args);
        logger.configure(saved);
        cachedLogIssues = { version: -1, dir: '', atMs: 0, data: null };
        const pruned = saved.enabled ? await logger.rotateAndPrune() : 0;
        logger.info('plugin', 'logging.updated', `Logging config updated (level=${saved.level}, retention=${saved.retentionHours}h)`, {
          enabled: saved.enabled,
          level: saved.level,
          retentionHours: saved.retentionHours,
          prunedFiles: pruned,
        });
        return okResult('Logging settings saved', {
          ok: true,
          config: store.getConfig(),
          loggingMeta: await getLoggingMetaCached(),
          logIssues: await getLogIssuesCached({ force: true }),
        });
      } catch (err) {
        return errResult(err?.message || '配置参数错误');
      }
    },
  );

  server.registerTool(
    'app_get_logs',
    {
      title: 'Read Recent Logs',
      description: 'Read recent redacted model call & plugin debug log entries filtered by level and category.',
      inputSchema: {
        level: z.enum(['all', 'info', 'warn', 'error']).optional(),
        category: z.enum(['all', 'model', 'plugin']).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ level = 'all', category = 'all', limit = 120 } = {}) => {
      try {
        await reloadAndSync();
        const result = await logger.readRecent({ level, category, limit });
        return okResult('OK', {
          ...result,
          logIssues: await getLogIssuesCached(),
        });
      } catch (err) {
        return errResult(err?.message || 'Failed to read logs');
      }
    },
  );

  server.registerTool(
    'app_clear_logs',
    {
      title: 'Clear Log Files',
      description: 'Delete rotated and active managed .jsonl log files in the configured log directory.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        await reloadAndSync();
        const res = await logger.clearLogs();
        logger.info('plugin', 'logging.cleared', `Cleared ${res.deletedCount} log file(s)`);
        return okResult('Logs cleared', {
          ok: true,
          deletedCount: res.deletedCount,
          loggingMeta: await getLoggingMetaCached(),
          logIssues: await getLogIssuesCached({ force: true }),
        });
      } catch (err) {
        return errResult(err?.message || 'Failed to clear logs');
      }
    },
  );

  // ---- Reserved GitHub Hot-Update Tools (App-Only) ----

  server.registerTool(
    'app_save_updater',
    {
      title: 'Save Updater Settings',
      description: 'Save GitHub repository override for plugin hot-update checks.',
      inputSchema: {
        repo: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ repo }) => {
      try {
        await reloadAndSync();
        const prevRepo = store.config.updater?.repo || '';
        const channel = await updater.resolveInstallChannel();
        if (channel.managed && channel.mode !== 'readonly') {
          return okResult('Marketplace managed', {
            ok: true,
            config: store.getConfig(),
            updaterStatus: updater.getState(),
          });
        }
        if (repo !== undefined) {
          const trimmed = String(repo ?? '').trim();
          if (trimmed && !parseGithubRepo(trimmed)) {
            return errResult('GitHub 仓库格式无效，请填写 owner/repo');
          }
          await store.updateUpdater({ repo: trimmed ? parseGithubRepo(trimmed) : '' });
        } else {
          await store.updateUpdater({});
        }
        if ((store.config.updater?.repo || '') !== prevRepo) {
          updater.lastCheck = null;
        }
        return okResult('Updater config saved', {
          ok: true,
          config: store.getConfig(),
          updaterStatus: updater.getState(),
        });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || 'Failed to save updater settings', store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_check_update',
    {
      title: 'Check GitHub Release Update',
      description: 'Check GitHub Releases for a newer Model Scheduler plugin version.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        await reloadAndSync();
        const updaterStatus = await updater.check();
        return okResult(updaterStatus.lastCheck?.message || 'Checked', { updaterStatus });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || 'Failed to check updates', store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_apply_update',
    {
      title: 'Apply GitHub Hot Update',
      description: 'Download, SHA-256 verify, and apply the latest GitHub Release bundle in the background.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const locked = guardConfigWritable();
      if (locked) return locked;
      try {
        await reloadAndSync();
        const lockedAfterReload = guardConfigWritable();
        if (lockedAfterReload) return lockedAfterReload;
        const updaterStatus = updater.startUpdate();
        return okResult('Update job started', { ok: true, updaterStatus });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  server.registerTool(
    'app_update_status',
    {
      title: 'Get Hot Update Status',
      description: 'Poll background hot-update progress and log.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        return okResult('OK', { updaterStatus: updater.getState() });
      } catch (err) {
        return errResult(safeShortMessage(err?.message || String(err), store.getAllSecretValues()));
      }
    },
  );

  return {
    server,
    store,
    hostSurface,
    exposeAppTools,
    cliManager,
    agyQuotaCache,
    opencodeQuotaCache,
    colabQuotaCache,
    opencodeEffortsCache,
    providerBalanceCache,
    router,
    updater,
    logger,
    cancelActiveColabExec,
    cancelActiveColabCreate,
  };
}

async function main() {
  const cliArgs = parseCliArgs(process.argv.slice(2));
  const { server, store, router, updater, logger, providerBalanceCache, cancelActiveColabExec, cancelActiveColabCreate } =
    await createSchedulerServer({
      dataDir: cliArgs.dataDir || undefined,
      uiHtmlPath: cliArgs.uiHtml || undefined,
    });
  let shutdownPromise = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      try {
        cancelActiveColabExec();
        cancelActiveColabCreate();
        router.cancelActiveRun();
        if (typeof router.waitForAllActiveRuns === 'function') {
          await router.waitForAllActiveRuns(2_000);
        }
        await killAllActiveChildren().catch(() => {});
        if (typeof router.waitForAllActiveRuns === 'function') {
          await router.waitForAllActiveRuns(500);
        }
        if (typeof updater?.waitForIdle === 'function') {
          await updater.waitForIdle(2_500);
        }
        await Promise.allSettled([
          store.flushWrites(),
          logger.flush(),
          providerBalanceCache.flush(),
        ]);
      } catch {
        // best-effort cleanup
      }
    })();
    return shutdownPromise;
  };
  const triggerShutdownExit = () => {
    void shutdown().finally(() => process.exit(0));
  };
  process.once('SIGINT', triggerShutdownExit);
  process.once('SIGTERM', triggerShutdownExit);
  process.stdin.once('end', triggerShutdownExit);
  process.stdin.once('close', triggerShutdownExit);

  const transport = new StdioServerTransport();
  transport.onclose = triggerShutdownExit;
  await server.connect(transport);
}

const isDirectEntry = isSameEntryPath(import.meta.url, process.argv[1]);

if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`Model_Scheduler MCP server fatal error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
