/**
 * Model_Scheduler MCP Server Entry Point.
 * Exposes:
 *   - Model-visible orchestration tools: open_scheduler_console, get_routing_summary, run_detail_plan, run_code_implement, poll_scheduler_run
 *   - App-only management tools (visibility: ["app"]): hidden from the LLM so keys & admin actions stay strictly local to UI
 *   - ui://model-scheduler/app.html resource (MIME text/html;profile=mcp-app)
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { AgyQuotaCache } from './agy-quota.mjs';
import { DEFAULT_BALANCE_TTL_SEC, ProviderBalanceCache } from './balance.mjs';
import { fetchHttpModels } from './catalog.mjs';
import { CliManager, validateConfiguredCliPath } from './cli-manager.mjs';
import { buildDiagnosticsReport } from './diagnostics.mjs';
import { LivePricingCache } from './deepseek-pricing.mjs';
import { classifyFailure } from './failures.mjs';
import { PluginLogger } from './logger.mjs';
import {
  DEFAULT_OPENCODE_QUOTA_TTL_SEC,
  fetchOpencodeGoUsage,
  OpencodeQuotaCache,
} from './opencode-quota.mjs';
import {
  evaluatePackyPeakPricing,
  extractPackyCatalogSummary,
  fetchPackyPricingCatalog,
  getPackyGroupCompliance,
  isPackyCodeProvider,
  PACKYCODE_CONSOLE_URL,
  PACKYCODE_DOCS_URL,
  PACKYCODE_ENDPOINTS,
  PACKYCODE_MONITOR_URL,
  PACKYCODE_PRICING_PAGE_URL,
} from './packycode.mjs';
import { PROVIDER_TEMPLATES, WIRE_API_OPTIONS } from './provider-templates.mjs';
import { safeShortMessage } from './redactor.mjs';
import { ModelRouter } from './router.mjs';
import { fetchAgyModelsFromCli, fetchAgyUsageFromCli } from './runners/agy-runner.mjs';
import { fetchOpencodeModelsFromCli } from './runners/opencode-runner.mjs';
import { getEffectiveBaseUrl, SchedulerStore } from './store.mjs';
import { syncSkillTriggers } from './triggers.mjs';
import { parseGithubRepo, PluginUpdater } from './updater.mjs';

export const PLUGIN_VERSION = '1.0.0';
export const APP_URI = 'ui://model-scheduler/app.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';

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
  return process.env.MODEL_SCHEDULER_DATA_DIR || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'model-scheduler');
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

export async function createSchedulerServer({ dataDir, uiHtmlPath, pluginRoot } = {}) {
  const effectiveDataDir = dataDir || defaultDataDir();
  const store = new SchedulerStore(effectiveDataDir);
  await store.init();

  const cliManager = new CliManager(store);
  const logger = new PluginLogger({
    defaultDir: join(effectiveDataDir, 'logs'),
    config: store.config.logging,
    getSecrets: () => store.getAllSecretValues(),
  });
  await logger.init();
  logger.info('plugin', 'server.start', `Model Scheduler v${PLUGIN_VERSION} MCP server initialized`, {
    level: logger.config.level,
    retentionHours: logger.config.retentionHours,
    customDirConfigured: Boolean(logger.config.dir),
  });

  const providerBalanceCache = new ProviderBalanceCache({
    cacheFilePath: join(effectiveDataDir, 'quota-cache.json'),
  });
  await providerBalanceCache.init();
  const agyQuotaCache = new AgyQuotaCache(() => fetchAgyUsageFromCli(cliManager), {
    initialSnapshot: providerBalanceCache.getAgyQuotaSnapshot(),
    onUpdate: (snap) => providerBalanceCache.setAgyQuotaSnapshot(snap),
  });
  const resolveOpencodeApiKey = () => {
    const ocProviders = Object.values(store.config.providers).filter((p) => p && p.cli === 'opencode' && p.enabled);
    for (const p of ocProviders) {
      const k = store.selectCandidateKeys(p.id)[0]?.secret || store.secrets.keys[p.id]?.[0]?.secret || '';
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
  const livePricingCache = new LivePricingCache();
  const effectivePluginRoot = pluginRoot || resolvePluginRoot();
  const router = new ModelRouter({ store, cliManager, agyQuotaCache, logger });
  const updater = new PluginUpdater({
    currentVersion: PLUGIN_VERSION,
    pluginRoot: effectivePluginRoot,
    store,
    cliManager,
  });

  // Sync persisted custom trigger phrases into SKILL.md on startup (survives plugin upgrades)
  await syncSkillTriggers(effectivePluginRoot, store.config.triggers).catch((err) => {
    logger.warn('plugin', 'triggers.sync.failed', `Initial SKILL.md trigger sync failed: ${err?.message || err}`);
  });

  // Non-blocking initial local CLI detection (zero network calls; never blocks MCP handshake)
  void cliManager.detectAll({ forceRefresh: false, checkLatest: false }).catch(() => {});

  const buildFullState = async ({ includeStatic = true } = {}) => {
    await updater.resolveInstallChannel();
    return {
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
      livePricing: livePricingCache.getSnapshot(),
      providerQuotas: providerBalanceCache.getAll(),
      updaterStatus: updater.getState(),
      loggingMeta: await logger.getStats(),
      activeRun: router.getActiveRunSummary(),
      runs: store.getRuns(),
    };
  };

  const fetchModelsForProvider = async (providerId, explicitKeySecret = '') => {
    const provider = store.config.providers[providerId];
    if (!provider) return { ok: false, models: [], error: `Unknown provider: ${providerId}` };

    const effBaseUrl = getEffectiveBaseUrl(provider);
    const packyCompliance = getPackyGroupCompliance(provider, effBaseUrl);

    let res;
    if (provider.cli === 'agy') {
      res = await fetchAgyModelsFromCli(cliManager);
    } else if (provider.cli === 'opencode') {
      const keySecret = explicitKeySecret || store.selectCandidateKeys(providerId)[0]?.secret || store.secrets.keys[providerId]?.[0]?.secret || '';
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
      // and avoids sending forbidden third-party HTTP probes with `cc`/`codex`/`codex-sale` restricted keys).
      const pricingRes = await fetchPackyPricingCatalog();
      if (pricingRes.ok && pricingRes.payload) {
        livePricingCache.ingestPackyPayload(pricingRes.payload);
        const summary = extractPackyCatalogSummary(pricingRes.payload, {
          tokenGroup: packyCompliance.group || provider.tokenGroup,
          wireApi: provider.wireApi,
        });
        res = {
          ok: summary.models.length > 0,
          models: summary.models,
          latencyMs: pricingRes.latencyMs || 0,
          source: 'packy-pricing',
          packyCatalog: summary,
          error: summary.models.length > 0 ? '' : `No compatible models found for group "${packyCompliance.group || 'all'}".`,
        };
      }
      if ((!res || !res.ok) && !packyCompliance.skipHttpProbe) {
        const keySecret = explicitKeySecret || store.selectCandidateKeys(providerId)[0]?.secret || store.secrets.keys[providerId]?.[0]?.secret || '';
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
          error: pricingRes.error || 'Failed to fetch PackyCode official pricing catalog.',
        };
      }
    } else {
      const keySecret = explicitKeySecret || store.selectCandidateKeys(providerId)[0]?.secret || store.secrets.keys[providerId]?.[0]?.secret || '';
      res = await fetchHttpModels({
        baseUrl: effBaseUrl,
        apiKey: keySecret,
        wireApi: provider.wireApi,
        providerId,
      });
    }

    if (res.ok) {
      const existingSelected = Array.isArray(provider.selectedModels) ? provider.selectedModels : [];
      const nextSelected = existingSelected.length > 0 ? existingSelected : res.models.slice(0, 8);
      await store.updateProvider(providerId, {
        fetchedModels: res.models,
        selectedModels: nextSelected,
        modelsFetchedAt: new Date().toISOString(),
      });
      logger.info('plugin', 'models.fetch', `Fetched ${res.models.length} models for ${provider.name}`, {
        providerId,
        count: res.models.length,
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

  // ---- UI Resource ----
  server.registerResource(
    'model-scheduler-app',
    APP_URI,
    {
      title: 'Model_Scheduler Console',
      description: '8-tab multilingual Antigravity MCP App console for priority model scheduling, providers, API keys, official CLIs, custom triggers, config backup, logging, and diagnostics.',
      mimeType: MCP_APP_MIME,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const htmlPath = resolveUiHtmlPath(uiHtmlPath);
      const html = existsSync(htmlPath)
        ? await readFile(htmlPath, 'utf8')
        : '<!doctype html><html><body><p>Model_Scheduler UI bundle missing. Run npm run build.</p></body></html>';
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: MCP_APP_MIME,
            text: html,
          },
        ],
      };
    },
  );

  // ---- Model-visible Tools ----

  const DEFAULT_SYNC_WAIT_MS = 140_000; // Safely below Antigravity's 180s MCP tool call deadline

  function makeProgressCallback(extra) {
    const progressToken = extra?._meta?.progressToken;
    if (progressToken === undefined || typeof extra?.sendNotification !== 'function') return null;
    return ({ progress, message }) => {
      extra
        .sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress, message },
        })
        .catch(() => {});
    };
  }

  function compactRunMeta(result) {
    if (!result || typeof result !== 'object') return result;
    const { output: _omittedDuplicateOutput, ...meta } = result;
    return meta;
  }

  function formatCompletedRunResponse(stage, result) {
    const trace = (result.attempts || [])
      .map((a) => `${a.providerId}(${a.model}): ${a.outcome}${a.failureKind ? `[${a.failureKind}]` : ''}`)
      .join(' -> ');
    const stageLabel = stage === 'plan' ? 'Stage 2 Detail Planning' : 'Stage 3 Implementation';
    const meta = compactRunMeta(result);

    if (!result.ok) {
      return errResult(`${stageLabel} failed (${result.status}): ${result.error}\nTrace: ${trace}`, meta);
    }

    if (stage === 'implement') {
      const changedCount = result.git?.newlyChangedFiles?.length || 0;
      const header = `[Stage 3 Succeeded via ${result.winnerLabel} (${result.winnerProviderId}:${result.winnerModel}) in ${(result.durationMs / 1000).toFixed(1)}s | changed=${changedCount}]\n\n`;
      return okResult(header + result.output, meta);
    }

    const header = `[Stage 2 Succeeded via ${result.winnerLabel} (${result.winnerProviderId}:${result.winnerModel}) in ${(result.durationMs / 1000).toFixed(1)}s]\n\n`;
    return okResult(header + result.output, meta);
  }

  function formatRunningRunResponse(runId, summary) {
    const elapsedSec = summary ? Math.round((summary.elapsedMs || 0) / 1000) : 0;
    const cur = summary ? `${summary.providerId}/${summary.model || 'default'}` : 'active provider';
    const stageLabel = summary?.stage === 'implement' ? 'Stage 3 Implementation' : 'Stage 2 Detail Planning';
    return okResult(
      `[${stageLabel} is still running in background | runId=${runId} | current=${cur} | elapsed=${elapsedSec}s]\nCall poll_scheduler_run({ runId: "${runId}" }) to continue waiting for completion without aborting the task.`,
      {
        ok: true,
        status: 'running',
        runId,
        stage: summary?.stage || 'plan',
        providerId: summary?.providerId || null,
        model: summary?.model || null,
        elapsedMs: summary?.elapsedMs || 0,
      },
    );
  }

  server.registerTool(
    'open_scheduler_console',
    {
      title: 'Model Scheduler',
      description: 'Open the Model Scheduler 8-tab visual console to configure routing priorities, providers, API keys, official CLIs, trigger phrases, config backup, language, and run diagnostics.',
      inputSchema: {},
      _meta: CONSOLE_META,
    },
    async () => {
      // Return a tiny confirmation payload to the LLM; the UI iframe fetches full state via app_get_state (0 LLM tokens).
      return okResult(
        'Model Scheduler 控制台已打开。你可以在 8 个独立页签中管理路由与额度、渠道与模型、密钥管理、CLI 环境、触发词、配置备份、追踪诊断以及界面语言。',
        { ok: true, opened: true, pluginVersion: PLUGIN_VERSION },
      );
    },
  );

  server.registerTool(
    'get_routing_summary',
    {
      title: 'Get Routing Summary',
      description: 'Inspect the current Model_Scheduler priority queues and cached Antigravity quota summary (strictly redacted; never returns API keys).',
      inputSchema: {},
    },
    async () => {
      const cfg = store.getConfig();
      const planEnabled = cfg.routing.plan.filter((s) => s.enabled);
      const implEnabled = cfg.routing.implement.filter((s) => s.enabled);
      const planNames = planEnabled.map((s, i) => `${i + 1}. ${s.label} [${s.providerId}:${s.model}]`).join('\n');
      const implNames = implEnabled.map((s, i) => `${i + 1}. ${s.label} [${s.providerId}:${s.model}]`).join('\n');
      const text = [
        `Model_Scheduler v${PLUGIN_VERSION}`,
        `\n[Stage 2 · Detail Planning Queue]\n${planNames || '(empty)'}`,
        `\n[Stage 3 · Code Implementation Queue]\n${implNames || '(empty)'}`,
      ].join('\n');
      const agySnap = agyQuotaCache.getCached();
      return okResult(text, {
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
        activeRun: router.getActiveRunSummary(),
      });
    },
  );

  server.registerTool(
    'run_detail_plan',
    {
      title: 'Run Detail Plan (Stage 2)',
      description:
        'Execute Stage 2 (Detailed Planning) in read-only mode using the configured priority queue with automatic failover. Returns immediately on completion, or returns status="running" with runId before the host timeout so you can resume via poll_scheduler_run.',
      inputSchema: {
        task: z.string().min(1).describe('High-level plan and requirements produced in Stage 1.'),
        workspacePath: z.string().min(1).describe('Absolute path to the target project workspace directory.'),
        contextSummary: z.string().optional().describe('Optional extra architecture context or constraints.'),
        preferredProvider: z
          .string()
          .optional()
          .describe('Optional one-shot provider override (e.g., "openai", "agy", "claude") without altering saved priority.'),
      },
    },
    async ({ task, workspacePath, contextSummary, preferredProvider }, extra) => {
      const prompt = [
        '# Stage 2: Detailed Implementation Specification (READ-ONLY)',
        'Do NOT modify files. Inspect only the scoped files listed below and return a concise, concrete file-level edit & verification plan (no whole-file dumps).',
        '',
        '## Plan & Scope',
        task,
        contextSummary ? `\n## Context\n${contextSummary}` : '',
      ].join('\n');

      const started = router.startRun({
        stage: 'plan',
        prompt,
        workspacePath,
        preferredProvider: preferredProvider || '',
      });
      if (!started.ok) {
        return errResult(`Stage 2 Detail Planning failed (${started.status}): ${started.error}`, compactRunMeta(started));
      }

      const waited = await router.waitForRun(started.runId, {
        waitMs: DEFAULT_SYNC_WAIT_MS,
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
        'Execute Stage 3 (Code Implementation) inside the target workspace using the configured priority queue with Git baseline handoff. Returns immediately on completion, or returns status="running" with runId before the host timeout so you can resume via poll_scheduler_run.',
      inputSchema: {
        task: z.string().min(1).describe('Concise goal of this implementation task.'),
        spec: z.string().min(1).describe('Detailed file-level specification from Stage 2.'),
        workspacePath: z.string().min(1).describe('Absolute path to the target project workspace directory.'),
        preferredProvider: z
          .string()
          .optional()
          .describe('Optional one-shot provider override (e.g., "opencode", "deepseek", "agy") without altering saved priority.'),
      },
    },
    async ({ task, spec, workspacePath, preferredProvider }, extra) => {
      const prompt = [
        '# Stage 3: Code Implementation',
        'Implement the following specification accurately inside the current workspace. Keep changes clean, focused, and run relevant verification tests where appropriate.',
        '',
        '## Task Goal',
        task,
        '',
        '## Detailed Specification',
        spec,
      ].join('\n');

      const started = router.startRun({
        stage: 'implement',
        prompt,
        workspacePath,
        preferredProvider: preferredProvider || '',
      });
      if (!started.ok) {
        return errResult(`Stage 3 Implementation failed (${started.status}): ${started.error}`, compactRunMeta(started));
      }

      const waited = await router.waitForRun(started.runId, {
        waitMs: DEFAULT_SYNC_WAIT_MS,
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
      description:
        'Continue waiting for an in-progress Stage 2/3 run that returned status="running" with a runId. Safely spans long tasks beyond the 3-minute MCP call limit without losing progress or tokens.',
      inputSchema: {
        runId: z.string().min(1).describe('The runId returned by run_detail_plan or run_code_implement.'),
        waitSec: z.number().min(5).max(140).optional().describe('Max seconds to wait in this poll (default 140).'),
      },
    },
    async ({ runId, waitSec }, extra) => {
      const waitMs = Math.min(DEFAULT_SYNC_WAIT_MS, Math.max(5_000, Math.round((waitSec ?? 140) * 1000)));
      const waited = await router.waitForRun(runId, {
        waitMs,
        signal: extra?.signal || null,
        onProgress: makeProgressCallback(extra),
      });
      if (waited.notFound) {
        return errResult(`Run "${runId}" was not found (it may have expired or the MCP server restarted).`, {
          runId,
          status: 'not_found',
        });
      }
      if (!waited.done) {
        return formatRunningRunResponse(runId, waited.summary);
      }
      return formatCompletedRunResponse(waited.result.stage, waited.result);
    },
  );

  // ---- App-Only Tools (visibility: ["app"], strictly hidden from LLM) ----

  server.registerTool(
    'app_get_state',
    {
      title: 'App Get State',
      description: 'Aggregate state fetch for the Model_Scheduler UI console.',
      inputSchema: {
        refreshClis: z.boolean().optional(),
        includeStatic: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ refreshClis, includeStatic = true } = {}) => {
      if (refreshClis) {
        await cliManager.detectAll({ forceRefresh: true, checkLatest: false });
      }
      return okResult('OK', await buildFullState({ includeStatic: includeStatic !== false }));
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
      const ttlSec = store.config.failover?.agyUsageCacheSec || 120;
      const agyQuota = await agyQuotaCache.getQuota({ ttlSec, forceRefresh: forceRefresh !== false });
      if (agyQuota?.ok) {
        logger.info('plugin', 'quota.agy.refresh', 'Antigravity quota updated', {
          forceRefresh: forceRefresh !== false,
          groups: agyQuota.groups?.length || 0,
        });
      } else {
        logger.warn('plugin', 'quota.agy.failed', `Antigravity quota read failed: ${agyQuota?.error || 'unknown'}`);
      }
      return okResult('Quota refreshed', { agyQuota });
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
      const ttlSec = Math.max(DEFAULT_OPENCODE_QUOTA_TTL_SEC, store.config.failover?.agyUsageCacheSec || DEFAULT_OPENCODE_QUOTA_TTL_SEC);
      const opencodeQuota = await opencodeQuotaCache.getQuota({ ttlSec, forceRefresh: forceRefresh !== false });
      if (opencodeQuota?.ok) {
        logger.info('plugin', 'quota.opencode.refresh', 'OpenCode Go quota updated', {
          forceRefresh: forceRefresh !== false,
          windows: opencodeQuota.windows?.length || 0,
        });
      } else if (opencodeQuota?.errorCode && opencodeQuota.errorCode !== 'no_key') {
        logger.warn('plugin', 'quota.opencode.failed', `OpenCode Go quota read failed: ${opencodeQuota.error || opencodeQuota.errorCode}`);
      }
      return okResult('OpenCode Go quota refreshed', { opencodeQuota });
    },
  );

  server.registerTool(
    'app_refresh_live_pricing',
    {
      title: 'Refresh Live Peak/Off-Peak Pricing Metadata',
      description: 'Fetch public PackyCode (/api/pricing peak_active) and OpenCode Go (/inference/go/v1/models cost.multipliers) pricing metadata with TTL caching and HTTP Date clock calibration.',
      inputSchema: {
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ forceRefresh = false } = {}) => {
      const providers = Object.values(store.config.providers).filter((p) => p && p.enabled);
      const hasPackyOrDeepSeek = providers.some(
        (p) =>
          isPackyCodeProvider(p, getEffectiveBaseUrl(p)) ||
          p.templateId === 'deepseek' ||
          /api\.deepseek\.com/iu.test(getEffectiveBaseUrl(p)),
      );
      const hasOpencode = providers.some((p) => p.cli === 'opencode' || p.templateId === 'opencode');
      const livePricing = await livePricingCache.refresh({
        includePacky: hasPackyOrDeepSeek,
        includeOpencode: hasOpencode,
        forceRefresh: Boolean(forceRefresh),
      });
      return okResult('Live pricing synced', { ok: true, livePricing });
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
      const ttlSec = Math.max(DEFAULT_BALANCE_TTL_SEC, store.config.failover?.agyUsageCacheSec || DEFAULT_BALANCE_TTL_SEC);
      const targets = providerId
        ? [store.config.providers[providerId]].filter((p) => p && p.kind === 'payg')
        : Object.values(store.config.providers).filter((p) => p && p.kind === 'payg' && p.enabled);

      const results = await Promise.all(
        targets.map((provider) =>
          providerBalanceCache.refreshProvider({
            provider,
            baseUrl: getEffectiveBaseUrl(provider),
            keyEntries: store.secrets.keys[provider.id] || [],
            balanceAuth: store.getBalanceAuth(provider.id),
            forceRefresh: forceRefresh !== false,
            ttlSec,
          }),
        ),
      );
      if (forceRefresh !== false && results.length > 0) {
        logger.info('plugin', 'quota.provider.refresh', `Refreshed balance for ${results.length} provider(s)`, {
          providers: results.map((r) => ({ id: r.providerId, ok: r.ok, code: r.errorCode || 'ok' })),
        });
      }
      return okResult('Provider quotas refreshed', {
        ok: true,
        providerQuotas: providerBalanceCache.getAll(),
      });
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
      const saved = await store.updateRouting(routing, failover);
      return okResult('Routing saved', { ...saved, config: store.getConfig() });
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
      const backup = store.exportSafeConfig(PLUGIN_VERSION);
      return okResult(JSON.stringify(backup, null, 2), { backup });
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
      let parsed;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        return errResult('配置参数错误');
      }
      try {
        const config = await store.importSafeConfig(parsed, { currentPluginVersion: PLUGIN_VERSION });
        providerBalanceCache.clear();
        opencodeQuotaCache.clear();
        logger.configure(config.logging);
        await logger.rotateAndPrune();
        await syncSkillTriggers(effectivePluginRoot, config.triggers).catch(() => {});
        logger.info('plugin', 'config.import', 'Imported configuration backup');
        return okResult('配置导入成功', {
          ok: true,
          config,
          keys: store.getPublicKeys(),
          providerQuotas: providerBalanceCache.getAll(),
          updaterStatus: updater.getState(),
          loggingMeta: await logger.getStats(),
        });
      } catch (err) {
        const msg = err?.message || '配置参数错误';
        logger.warn('plugin', 'config.import.rejected', `Config backup import rejected: ${msg}`);
        return errResult(
          msg === '低版本插件无法导入高版本插件配置' ? msg : '配置参数错误',
        );
      }
    },
  );

  server.registerTool(
    'app_set_language',
    {
      title: 'Set UI Language',
      description: 'Persist Model_Scheduler console display language (zh, en, ko, ja, ru, la).',
      inputSchema: {
        language: z.enum(['zh', 'en', 'ko', 'ja', 'ru', 'la']),
      },
      _meta: APP_ONLY_META,
    },
    async ({ language }) => {
      const config = await store.updateUiLanguage(language);
      return okResult('OK', { ok: true, config });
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
        wireApi: z.enum(['chat', 'responses', 'anthropic']).optional(),
        cli: z.enum(['auto', 'codex', 'claude', 'opencode', 'dsh']).optional(),
        tokenGroup: z.string().optional(),
        consoleUrl: z.string().optional(),
        endpointFailover: z.boolean().optional(),
        timeoutSec: z.number().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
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
      try {
        const provider = store.config.providers[providerId];
        if (!provider) return errResult(`Unknown provider: ${providerId}`);
        if (action === 'clear') {
          await store.clearBalanceCredentials(providerId);
        } else {
          await store.setBalanceCredentials(providerId, { systemAccessToken, userId, consoleUrl });
        }
        providerBalanceCache.deleteProvider(providerId);
        const updatedProvider = store.config.providers[providerId];
        const balanceAuth = store.getBalanceAuth(providerId);
        let quotaResult = null;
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
        }
        return okResult(action === 'clear' ? 'Balance credentials cleared' : 'Balance credentials saved', {
          ok: true,
          config: store.getConfig(),
          balanceAuth: store.getPublicBalanceAuth(),
          providerQuotas: providerBalanceCache.getAll(),
          quotaResult,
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
      description: 'Fetch live PackyCode groups, multipliers, supported protocols, model lists, and DeepSeek 2x peak-pricing schedule from public /api/pricing.',
      inputSchema: {
        forceRefresh: z.boolean().optional(),
        tokenGroup: z.string().optional(),
        wireApi: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ forceRefresh = false, tokenGroup = '', wireApi = '' } = {}) => {
      const pricingRes = await fetchPackyPricingCatalog({ forceRefresh });
      if (!pricingRes.ok || !pricingRes.payload) {
        return errResult(pricingRes.error || 'Failed to fetch PackyCode pricing catalog.');
      }
      livePricingCache.ingestPackyPayload(pricingRes.payload);
      const summary = extractPackyCatalogSummary(pricingRes.payload, { tokenGroup, wireApi });
      const deepseekPeak = evaluatePackyPeakPricing({
        tokenGroup: 'deepseek-officially',
        model: 'deepseek-v4-pro',
        peakPricing: summary.peakPricing,
      });
      return okResult(`Loaded ${summary.groups.length} PackyCode groups`, {
        ok: true,
        cached: pricingRes.cached,
        catalog: summary,
        deepseekPeak,
      });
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
      try {
        const config = await store.deleteProvider(providerId);
        providerBalanceCache.deleteProvider(providerId);
        return okResult('Provider deleted', {
          ok: true,
          config,
          keys: store.getPublicKeys(),
          balanceAuth: store.getPublicBalanceAuth(),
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
      },
      _meta: APP_ONLY_META,
    },
    async ({ providerId, patch }) => {
      try {
        const provider = await store.updateProvider(providerId, patch);
        if ('baseUrl' in patch || 'enabled' in patch || 'consoleUrl' in patch || 'balanceUserId' in patch) {
          providerBalanceCache.deleteProvider(providerId);
        }
        return okResult('Provider saved', {
          ok: true,
          provider,
          config: store.getConfig(),
          keys: store.getPublicKeys(),
          balanceAuth: store.getPublicBalanceAuth(),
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
      const res = await fetchModelsForProvider(providerId);
      return okResult(res.ok ? `Fetched ${res.models.length} models` : res.error, {
        ...res,
        config: store.getConfig(),
      });
    },
  );

  server.registerTool(
    'app_manage_keys',
    {
      title: 'Manage Pay-As-You-Go Keys',
      description: 'Add, bulk import, reorder, toggle, rename, reset, or delete pay-as-you-go API keys.',
      inputSchema: {
        providerId: z.string(),
        action: z.enum(['add', 'bulk_import', 'update', 'move', 'reorder', 'delete', 'set_rotation']),
        label: z.string().optional(),
        secret: z.string().optional(),
        rawText: z.string().optional(),
        keyId: z.string().optional(),
        orderedKeyIds: z.array(z.string()).optional(),
        enabled: z.boolean().optional(),
        resetState: z.boolean().optional(),
        direction: z.enum(['up', 'down']).optional(),
        rotationMode: z.enum(['ordered', 'round_robin']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        let autoFetchedModels = null;
        if (args.action === 'add') {
          const { wasFirst } = await store.addKey(args.providerId, { label: args.label, secret: args.secret });
          const p = store.config.providers[args.providerId];
          if (wasFirst && getEffectiveBaseUrl(p) && (!p.fetchedModels || p.fetchedModels.length === 0)) {
            autoFetchedModels = await fetchModelsForProvider(args.providerId);
          }
        } else if (args.action === 'bulk_import') {
          const { wasFirst } = await store.bulkImportKeys(args.providerId, args.rawText);
          const p = store.config.providers[args.providerId];
          if (wasFirst && getEffectiveBaseUrl(p) && (!p.fetchedModels || p.fetchedModels.length === 0)) {
            autoFetchedModels = await fetchModelsForProvider(args.providerId);
          }
        } else if (args.action === 'update') {
          await store.updateKeyMeta(args.providerId, args.keyId, {
            label: args.label,
            enabled: args.enabled,
            resetState: args.resetState,
          });
        } else if (args.action === 'move') {
          await store.moveKey(args.providerId, args.keyId, args.direction);
        } else if (args.action === 'reorder') {
          await store.reorderKeys(args.providerId, args.orderedKeyIds);
        } else if (args.action === 'delete') {
          await store.deleteKey(args.providerId, args.keyId);
        } else if (args.action === 'set_rotation') {
          await store.updateProvider(args.providerId, { rotationMode: args.rotationMode });
        }

        if (args.action === 'add' || args.action === 'bulk_import' || args.action === 'delete' || args.action === 'update') {
          providerBalanceCache.deleteProvider(args.providerId);
          if (store.config.providers[args.providerId]?.cli === 'opencode') {
            opencodeQuotaCache.clear();
          }
        }

        return okResult('Keys updated', {
          ok: true,
          keys: store.getPublicKeys(),
          config: store.getConfig(),
          providerQuotas: providerBalanceCache.getAll(),
          autoFetchedModels: autoFetchedModels
            ? { ok: autoFetchedModels.ok, count: autoFetchedModels.models?.length || 0, error: autoFetchedModels.error || '' }
            : null,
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
      const provider = store.config.providers[providerId];
      const keyEntry = store.getSecretKeyById(providerId, keyId);
      if (!provider || !keyEntry) return errResult('Provider or key not found.');

      const effBaseUrl = getEffectiveBaseUrl(provider);
      const packyCompliance = getPackyGroupCompliance(provider, effBaseUrl);

      // P0 compliance guard: never send bare HTTP /v1/models probes with restricted PackyCode `cc`/`codex`/`codex-sale` keys
      if (packyCompliance.skipHttpProbe) {
        const cliInfo = await cliManager.resolveExecutable(packyCompliance.requiredCli);
        const catRes = await fetchModelsForProvider(providerId);
        const cliReady = Boolean(cliInfo);
        const note = cliReady
          ? `Compliant check passed (${packyCompliance.group} group: direct HTTP probe skipped for account safety; official "${packyCompliance.requiredCli}" CLI ready, ${catRes.models?.length || 0} models synced).`
          : `Direct HTTP probe skipped for PackyCode "${packyCompliance.group}" safety, but required official "${packyCompliance.requiredCli}" CLI is not installed.`;
        return okResult(note, {
          ok: cliReady,
          skippedHttpProbe: true,
          requiredCli: packyCompliance.requiredCli,
          latencyMs: catRes.latencyMs || 0,
          modelCount: catRes.models?.length || 0,
          error: cliReady ? '' : note,
          keys: store.getPublicKeys(),
          config: store.getConfig(),
          providerQuotas: providerBalanceCache.getAll(),
        });
      }

      const res = await fetchHttpModels({
        baseUrl: effBaseUrl,
        apiKey: keyEntry.secret,
        wireApi: provider.wireApi,
        providerId,
      });

      if (res.ok) {
        await store.recordKeyOutcome(providerId, keyId, { ok: true, latencyMs: res.latencyMs });
        if (!provider.fetchedModels?.length && res.models.length > 0) {
          const existingSelected = Array.isArray(provider.selectedModels) ? provider.selectedModels : [];
          await store.updateProvider(providerId, {
            fetchedModels: res.models,
            selectedModels: existingSelected.length > 0 ? existingSelected : res.models.slice(0, 8),
            modelsFetchedAt: new Date().toISOString(),
          });
        }
        await providerBalanceCache
          .refreshProvider({
            provider,
            baseUrl: effBaseUrl,
            keyEntries: store.secrets.keys[providerId] || [],
            balanceAuth: store.getBalanceAuth(providerId),
            forceRefresh: true,
          })
          .catch(() => {});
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
        await store.recordKeyOutcome(providerId, keyId, {
          ok: false,
          latencyMs: res.latencyMs,
          failure,
        });
      }

      return okResult(res.ok ? `Key healthy (${res.latencyMs}ms, ${res.models.length} models)` : res.error, {
        ok: res.ok,
        latencyMs: res.latencyMs,
        modelCount: res.models.length,
        error: res.error,
        keys: store.getPublicKeys(),
        config: store.getConfig(),
        providerQuotas: providerBalanceCache.getAll(),
      });
    },
  );

  server.registerTool(
    'app_cli_detect',
    {
      title: 'Detect Official CLIs',
      description: 'Detect local installation status, versions, and optionally latest npm versions for all 5 official CLIs.',
      inputSchema: {
        cliId: z.string().optional(),
        checkLatest: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId, checkLatest } = {}) => {
      if (cliId) {
        await cliManager.detectOne(cliId, { forceRefresh: true, checkLatest: Boolean(checkLatest) });
      } else {
        await cliManager.detectAll({ forceRefresh: true, checkLatest: Boolean(checkLatest) });
      }
      return okResult('CLI detection complete', { clis: cliManager.getCachedStates() });
    },
  );

  server.registerTool(
    'app_cli_set_path',
    {
      title: 'Set Custom CLI Path',
      description: 'Validate and save a custom absolute executable path for an official CLI.',
      inputSchema: {
        cliId: z.string(),
        path: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId, path }) => {
      const check = validateConfiguredCliPath(path);
      if (!check.ok) return errResult(check.error);
      await store.setCliPath(cliId, check.path);
      await cliManager.detectOne(cliId, { forceRefresh: true, checkLatest: false });
      return okResult('CLI path saved', {
        ok: true,
        config: store.getConfig(),
        clis: cliManager.getCachedStates(),
      });
    },
  );

  server.registerTool(
    'app_cli_install',
    {
      title: 'Install or Upgrade Official CLI',
      description: 'Start an isolated background job to install or upgrade an official CLI.',
      inputSchema: {
        cliId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId }) => {
      try {
        const job = cliManager.startInstallJob(cliId);
        return okResult(`Install job started for ${cliId}`, {
          ok: true,
          job,
          clis: cliManager.getCachedStates(),
        });
      } catch (err) {
        return errResult(err?.message || String(err));
      }
    },
  );

  server.registerTool(
    'app_cli_uninstall',
    {
      title: 'Uninstall Official CLI',
      description: 'Start an isolated background job to uninstall an official CLI without removing user config or login state.',
      inputSchema: {
        cliId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId }) => {
      try {
        const job = cliManager.startUninstallJob(cliId);
        return okResult(`Uninstall job started for ${cliId}`, {
          ok: true,
          job,
          clis: cliManager.getCachedStates(),
        });
      } catch (err) {
        return errResult(err?.message || String(err));
      }
    },
  );

  server.registerTool(
    'app_cli_job_status',
    {
      title: 'Get CLI Install Job Status',
      description: 'Poll background installation status and redacted log for official CLIs.',
      inputSchema: {
        cliId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ cliId } = {}) => {
      return okResult('OK', {
        job: cliId ? cliManager.getJob(cliId) : null,
        clis: cliManager.getCachedStates(),
      });
    },
  );

  server.registerTool(
    'app_cancel_run',
    {
      title: 'Cancel Active Run',
      description: 'Abort the currently executing Stage 2/3 CLI subtask and clean up its process tree.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const res = router.cancelActiveRun();
      return okResult(res.message, { ...res, activeRun: router.getActiveRunSummary() });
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
      await store.clearRuns();
      return okResult('Run history cleared', { ok: true, runs: [] });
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
      const report = buildDiagnosticsReport({
        pluginVersion: PLUGIN_VERSION,
        config: store.getConfig(),
        publicKeys: store.getPublicKeys(),
        cliStates: cliManager.getCachedStates(),
        agyQuota: agyQuotaCache.getCached(),
        providerQuotas: providerBalanceCache.getAll(),
        runs: store.getRuns(),
        secrets: store.getAllSecretValues(),
      });
      return okResult(JSON.stringify(report, null, 2), { report });
    },
  );

  // ---- Custom Trigger Phrase Tools (App-Only) ----

  server.registerTool(
    'app_manage_triggers',
    {
      title: 'Manage Trigger Phrases',
      description: 'Add, toggle, or delete multilingual skill trigger phrases and sync SKILL.md frontmatter.',
      inputSchema: {
        action: z.enum(['add', 'toggle', 'delete']),
        phrase: z.string().optional(),
        id: z.string().optional(),
        enabled: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ action, phrase, id, enabled }) => {
      try {
        if (action === 'add') {
          await store.addTrigger(phrase);
        } else if (action === 'toggle') {
          await store.toggleTrigger(id, enabled);
        } else if (action === 'delete') {
          await store.deleteTrigger(id);
        }
        const syncRes = await syncSkillTriggers(effectivePluginRoot, store.config.triggers);
        logger.info('plugin', 'triggers.updated', `Trigger phrases updated (${action})`, {
          action,
          activeCount: syncRes.activePhrases.length,
          synced: syncRes.synced,
        });
        return okResult('Triggers updated', {
          ok: true,
          config: store.getConfig(),
          triggersSync: { synced: syncRes.synced, activeCount: syncRes.activePhrases.length },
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
          loggingMeta: await logger.getStats(),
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
      const result = await logger.readRecent({ level, category, limit });
      return okResult('OK', result);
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
      const res = await logger.clearLogs();
      logger.info('plugin', 'logging.cleared', `Cleared ${res.deletedCount} log file(s)`);
      return okResult('Logs cleared', {
        ok: true,
        deletedCount: res.deletedCount,
        loggingMeta: await logger.getStats(),
      });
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
      const channel = await updater.resolveInstallChannel();
      if (channel.managed) {
        return okResult('Marketplace managed', {
          ok: true,
          config: store.getConfig(),
          updaterStatus: updater.getState(),
        });
      }
      const trimmed = String(repo ?? '').trim();
      if (trimmed && !parseGithubRepo(trimmed)) {
        return errResult('GitHub 仓库格式无效，请填写 owner/repo');
      }
      await store.updateUpdater({ repo: trimmed ? parseGithubRepo(trimmed) : '' });
      return okResult('Updater config saved', {
        ok: true,
        config: store.getConfig(),
        updaterStatus: updater.getState(),
      });
    },
  );

  server.registerTool(
    'app_check_update',
    {
      title: 'Check GitHub Release Update',
      description: 'Check GitHub Releases for a newer Model_Scheduler plugin version.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const updaterStatus = await updater.check();
      return okResult(updaterStatus.lastCheck?.message || 'Checked', { updaterStatus });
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
      const updaterStatus = updater.startUpdate();
      return okResult('Update job started', { ok: true, updaterStatus });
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
      return okResult('OK', { updaterStatus: updater.getState() });
    },
  );

  return { server, store, cliManager, agyQuotaCache, router, updater, logger };
}

async function main() {
  const cliArgs = parseCliArgs(process.argv.slice(2));
  const { server } = await createSchedulerServer({
    dataDir: cliArgs.dataDir || undefined,
    uiHtmlPath: cliArgs.uiHtml || undefined,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectEntry =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`Model_Scheduler MCP server fatal error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
