/**
 * Pi Coding Agent extension entry for Model Scheduler (`pi-model-scheduler`).
 * Compliance boundaries:
 *   - Registers ONLY 5 non-admin business tools via `pi.registerTool(...)` (ZERO `app_*` exposure).
 *   - Never reads or modifies Pi's `~/.pi/agent/auth.json` or `~/.pi/agent/settings.json`.
 *   - All admin operations run exclusively through the authenticated loopback HTTP console (`ms_pi_session`).
 *   - Honors `MODEL_SCHEDULER_DEPTH >= 1` and `MODEL_SCHEDULER_DISABLE_HOOKS === '1'` to prevent recursion.
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openLoopbackUrlInBrowser } from '#core/loopback-console-server.mjs';
import { countEligibleStageModels } from '#core/store.mjs';
import {
  detectUserOptOut,
  isProseDocPath,
  isStrippedRunResultFailureText,
  isStrippedStage3SuccessText,
} from '#core/triggers-core.mjs';
import { buildDirectModelCatalog, DIRECT_PROVIDER_ID } from '#direct-gateway/direct-catalog.mjs';
import { DirectGatewayServer } from '#direct-gateway/loopback-gateway.mjs';
import { isDirectModelActive } from '#direct-gateway/routing-extension.mjs';
import { PiConsoleServer } from '#pi/host/console-server.mjs';
import { ModelSchedulerPiService, PLUGIN_VERSION } from '#pi/host/service.mjs';
import { buildPiSystemPromptInjection } from '#pi/triggers.mjs';

const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'write_file', 'edit_file']);

function resolveBundledColabScripts() {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, '..', 'scripts'),
    resolve(here, '..', '..', '..', '..', 'dist', 'pi', 'scripts'),
  ];
  for (const dir of candidates) {
    const createScript = join(dir, 'colab-create-runtime.mjs');
    const uploadScript = join(dir, 'colab-drive-upload.mjs');
    if (existsSync(createScript) || existsSync(uploadScript)) {
      return {
        createScript: existsSync(createScript) ? createScript : '',
        uploadScript: existsSync(uploadScript) ? uploadScript : '',
      };
    }
  }
  return { createScript: '', uploadScript: '' };
}

function extractEventText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
}

function extractTargetPath(input) {
  if (!input || typeof input !== 'object') return '';
  return String(input.path || input.file_path || input.filePath || input.Path || input.TargetFile || '').trim();
}

export function createPiExtension({
  service: injectedService = null,
  consoleServer: injectedConsole = null,
  env = process.env,
} = {}) {
  const isNestedOrDisabled = () =>
    Number(env?.MODEL_SCHEDULER_DEPTH || 0) >= 1 || env?.MODEL_SCHEDULER_DISABLE_HOOKS === '1';

  let service = injectedService;
  let consoleServer = injectedConsole;
  let directGateway = null;
  let providerRegistered = false;
  let offConfigChanged = null;
  let initPromise = null;
  let userOptedOut = false;
  let implementUnlocked = false;

  const ensureDirectGateway = (svc) => {
    if (!directGateway) {
      directGateway = new DirectGatewayServer({
        service: svc,
        nativeCli: 'pi',
        version: PLUGIN_VERSION,
      });
    }
    return directGateway;
  };

  let disposed = false;
  let directSyncPromise = null;
  let directSyncQueued = false;

  const syncPiDirectProvider = async (pi, svc) => {
    if (disposed || isNestedOrDisabled() || typeof pi?.registerProvider !== 'function') return;
    if (directSyncPromise) {
      directSyncQueued = true;
      await directSyncPromise;
      return;
    }
    const run = async () => {
      do {
        directSyncQueued = false;
        if (disposed) {
          if (directGateway) await directGateway.stop().catch(() => {});
          return;
        }
        if (isDirectModelActive(svc.store.config)) {
          const gw = ensureDirectGateway(svc);
          const info = await gw.start();
          if (disposed || !info) {
            if (directGateway) await directGateway.stop().catch(() => {});
            return;
          }
          const catalog = buildDirectModelCatalog(svc.store.config, { nativeCli: 'pi' });
          const piModels = catalog.map((m) => ({
            id: m.id,
            name: m.name,
            reasoning: true,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8_192,
          }));
          pi.registerProvider(DIRECT_PROVIDER_ID, {
            name: 'Model Scheduler',
            baseUrl: info.v1BaseUrl,
            apiKey: info.bearerToken,
            api: 'openai-completions',
            models: piModels,
          });
          providerRegistered = true;
        } else {
          if (providerRegistered) {
            pi.registerProvider(DIRECT_PROVIDER_ID, {
              name: 'Model Scheduler',
              baseUrl: 'http://127.0.0.1:0/v1',
              apiKey: '',
              api: 'openai-completions',
              models: [],
            });
            providerRegistered = false;
          }
          if (directGateway) {
            await directGateway.stop();
          }
        }
      } while (directSyncQueued && !disposed);
    };
    directSyncPromise = run().finally(() => {
      directSyncPromise = null;
    });
    await directSyncPromise;
  };

  const ensureReady = async () => {
    if (!service) {
      service = new ModelSchedulerPiService({ env });
    }
    if (!initPromise) {
      initPromise = Promise.resolve(service.init()).catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    await initPromise;
    return service;
  };

  const ensureConsoleServer = async () => {
    const svc = await ensureReady();
    if (!consoleServer) {
      consoleServer = new PiConsoleServer({ service: svc });
    }
    const started = await consoleServer.start();
    const url =
      typeof started === 'string'
        ? started
        : typeof started?.url === 'string'
          ? started.url
          : '';
    if (!url) {
      throw new Error('Failed to start Model Scheduler console server.');
    }
    return { url };
  };

  return function register(pi) {
    const toResult = (text, details = {}, isError = false) => ({
      content: [{ type: 'text', text: String(text ?? '') }],
      details,
      ...(isError ? { isError: true } : {}),
    });

    // 1. open_scheduler_console
    pi.registerTool({
      name: 'open_scheduler_console',
      label: 'Open Model Scheduler Console',
      description: 'Open the authenticated local visual console for Model Scheduler (9 tabs, 6 languages).',
      parameters: {
        type: 'object',
        properties: {
          openBrowser: { type: 'boolean', description: 'Open the one-time console URL in the default browser.' },
        },
        additionalProperties: false,
      },
      async execute(_toolCallId, params) {
        const info = await ensureConsoleServer();
        const opened = params?.openBrowser === true ? openLoopbackUrlInBrowser(info.url) : false;
        return toResult(
          `Model Scheduler console is ready. Open this one-time authenticated URL in your browser:\n${info.url}`,
          { ok: true, consoleUrl: info.url, opened },
        );
      },
    });

    // 2. get_routing_summary
    pi.registerTool({
      name: 'get_routing_summary',
      label: 'Get Model Scheduler Routing Summary',
      description:
        'Inspect active planning/implementation queues, quotas, scenario presets index, or expand one preset via optional presetId.',
      parameters: {
        type: 'object',
        properties: {
          presetId: { type: 'string', description: 'Optional scenario preset ID to expand.' },
        },
        additionalProperties: false,
      },
      async execute(_toolCallId, params) {
        const svc = await ensureReady();
        const res = await svc.getRoutingSummary(params && typeof params === 'object' ? params : {});
        return toResult(res.text, res.data || {});
      },
    });

    // 3. run_detail_plan
    pi.registerTool({
      name: 'run_detail_plan',
      label: 'Run Detail Plan (Read-Only)',
      description: 'Run Stage 2 read-only detail planning using the Model Scheduler planning queue.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Detailed task description to plan.' },
          contextSummary: { type: 'string', description: 'Relevant codebase facts and constraints.' },
          workspacePath: { type: 'string', description: 'Workspace directory path.' },
          preferredProvider: { type: 'string', description: 'Optional one-time provider override.' },
          presetId: { type: 'string', description: 'Optional active scenario preset ID.' },
          batchId: { type: 'string', description: 'Optional batch identifier linking parallel Stage 2 shards.' },
          scopedFiles: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional workspace-relative files scoped to this Stage 2 planning shard.',
          },
          sessionTitle: { type: 'string', description: 'Optional short session title for console run grouping.' },
          detach: { type: 'boolean', description: 'Return immediately with runId for polling.' },
        },
        required: ['task'],
        additionalProperties: false,
      },
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        const svc = await ensureReady();
        onUpdate?.({ content: [{ type: 'text', text: 'Starting read-only detail planning...' }] });
        const piSessionId = String(
          params?.sessionId ||
            params?.conversationId ||
            ctx?.sessionManager?.getSessionId?.() ||
            ctx?.sessionId ||
            '',
        ).trim();
        const res = await svc.runStageTool({
          stage: 'plan',
          args: {
            ...(params && typeof params === 'object' ? params : {}),
            ...(piSessionId ? { sessionId: piSessionId, conversationId: piSessionId } : {}),
            workspacePath: params?.workspacePath || ctx?.cwd || process.cwd(),
          },
          signal,
        });
        return toResult(res.text, res.meta || {}, Boolean(res.isError));
      },
    });

    // 4. run_code_implement
    pi.registerTool({
      name: 'run_code_implement',
      label: 'Run Code Implementation',
      description: 'Run Stage 3 workspace code implementation using the Model Scheduler implementation queue.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Implementation task description.' },
          spec: { type: 'string', description: 'Detailed specification from Stage 2.' },
          workspacePath: { type: 'string', description: 'Workspace directory path.' },
          targetFiles: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of target file paths (required for parallel mode).',
          },
          preferredProvider: { type: 'string', description: 'Optional one-time provider override.' },
          presetId: { type: 'string', description: 'Optional active scenario preset ID.' },
          sessionTitle: { type: 'string', description: 'Optional short session title for console run grouping.' },
          detach: { type: 'boolean', description: 'Return immediately with runId for polling.' },
        },
        required: ['task', 'spec'],
        additionalProperties: false,
      },
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        const svc = await ensureReady();
        onUpdate?.({ content: [{ type: 'text', text: 'Starting code implementation...' }] });
        const piSessionId = String(
          params?.sessionId ||
            params?.conversationId ||
            ctx?.sessionManager?.getSessionId?.() ||
            ctx?.sessionId ||
            '',
        ).trim();
        const res = await svc.runStageTool({
          stage: 'implement',
          args: {
            ...(params && typeof params === 'object' ? params : {}),
            ...(piSessionId ? { sessionId: piSessionId, conversationId: piSessionId } : {}),
            spec: params?.spec ?? params?.specification ?? '',
            workspacePath: params?.workspacePath || ctx?.cwd || process.cwd(),
          },
          signal,
        });
        return toResult(res.text, res.meta || {}, Boolean(res.isError));
      },
    });

    // 5. poll_scheduler_run
    pi.registerTool({
      name: 'poll_scheduler_run',
      label: 'Poll Model Scheduler Run',
      description: 'Poll one asynchronous Model Scheduler run (runId) or wait-for-any across parallel runs (runIds).',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: 'Run ID returned by run_detail_plan or run_code_implement.' },
          runIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional batch of runIds to wait-for-any across parallel shards.',
          },
          waitSec: { type: 'number', description: 'Seconds to wait before returning current state.' },
        },
        additionalProperties: false,
      },
      async execute(_toolCallId, params, signal) {
        const svc = await ensureReady();
        const res = await svc.pollSchedulerRun(params && typeof params === 'object' ? params : {}, signal);
        return toResult(res.text, res.meta || {}, Boolean(res.isError));
      },
    });

    const handleCommand = async (rawArgs, ctx) => {
      const argStr = String(rawArgs ?? '').trim();
      const lower = argStr.toLowerCase();

      if (!argStr && ctx?.ui?.select) {
        const choice = await ctx.ui.select('Model Scheduler', [
          'Open Visual Console',
          'Show Routing Summary',
          'Toggle Trigger Mode (keywords / global)',
        ]);
        if (!choice) return;
        if (choice.startsWith('Open')) return handleCommand('console', ctx);
        if (choice.startsWith('Show')) return handleCommand('status', ctx);
        if (choice.startsWith('Toggle')) {
          const svc = await ensureReady();
          const cur = svc.store.config?.triggerMode === 'global' ? 'global' : 'keywords';
          return handleCommand(`mode ${cur === 'global' ? 'keywords' : 'global'}`, ctx);
        }
        return;
      }

      if (lower === 'console' || lower === 'ui' || lower === 'open' || !argStr) {
        const info = await ensureConsoleServer();
        ctx?.ui?.notify?.(`Model Scheduler console: ${info.url}`, 'info');
        return;
      }

      if (lower === 'status' || lower === 'summary') {
        const svc = await ensureReady();
        const res = await svc.getRoutingSummary();
        ctx?.ui?.notify?.(res.text, 'info');
        return;
      }

      const modeMatch = /^mode\s+(keywords|global)$/iu.exec(argStr);
      if (modeMatch) {
        const mode = modeMatch[1].toLowerCase();
        const svc = await ensureReady();
        await svc.callAppEndpoint('app_manage_triggers', { action: 'set_mode', mode });
        ctx?.ui?.setStatus?.('model-scheduler', `MS: ${mode}`);
        ctx?.ui?.notify?.(`Model Scheduler trigger mode set to: ${mode}`, 'info');
        return;
      }

      ctx?.ui?.notify?.('Usage: /ms [console | status | mode keywords | mode global]', 'info');
    };

    if (typeof pi.registerCommand === 'function') {
      pi.registerCommand('ms', {
        description: 'Open Model Scheduler console, view routing summary, or switch trigger mode.',
        handler: handleCommand,
      });
      pi.registerCommand('model-scheduler', {
        description: 'Alias for /ms.',
        handler: handleCommand,
      });
    }

    if (typeof pi.on === 'function') {
      pi.on('session_start', async (_event, ctx) => {
        if (isNestedOrDisabled()) return;
        try {
          const svc = await ensureReady();
          const mode = svc.store.config?.triggerMode === 'global' ? 'global' : 'keywords';
          ctx?.ui?.setStatus?.('model-scheduler', `MS: ${mode}`);
        } catch {
          // non-fatal status update
        }
      });

      pi.on('before_agent_start', async (event) => {
        if (isNestedOrDisabled()) return undefined;
        implementUnlocked = false;
        const promptText = extractEventText(event?.prompt ?? event?.message);
        userOptedOut = Boolean(promptText && detectUserOptOut(promptText));
        if (userOptedOut) return undefined;

        const svc = await ensureReady();
        await svc.reloadAndSync();
        if (svc.store.config?.routing?.workflowEnabled === false) return undefined;
        const { createScript, uploadScript } = resolveBundledColabScripts();
        const injection = buildPiSystemPromptInjection(svc.store.config, {
          userOptedOut: false,
          createScript,
          uploadScript,
        });
        if (!injection) return undefined;
        const basePrompt = typeof event?.systemPrompt === 'string' ? event.systemPrompt : '';
        return {
          systemPrompt: basePrompt ? `${basePrompt}\n\n${injection}` : injection,
        };
      });

      pi.on('tool_call', async (event, ctx) => {
        if (isNestedOrDisabled() || userOptedOut || implementUnlocked) return undefined;
        const toolName = String(event?.toolName || event?.name || '').trim().toLowerCase();
        if (!WRITE_TOOL_NAMES.has(toolName)) return undefined;

        const svc = await ensureReady();
        await svc.reloadAndSync();
        if (svc.store.config?.routing?.workflowEnabled === false) return undefined;
        if (svc.store.config?.triggerMode !== 'global') return undefined;

        const eligibleImpl = countEligibleStageModels(
          svc.store.config?.routing?.implement,
          svc.store.config?.providers,
          { mode: 'parallel', preferCliOnly: true },
        );
        if (eligibleImpl <= 0) return undefined;

        const targetPath = extractTargetPath(event?.input || event?.params);
        if (isProseDocPath(targetPath, ctx?.cwd || process.cwd())) return undefined;

        return {
          block: true,
          reason:
            'Model Scheduler Global Mode is active: run `run_detail_plan` and `run_code_implement` before directly editing workspace source files (or add "don\'t use ms" / "不用 ms" to opt out).',
        };
      });

      pi.on('tool_result', async (event) => {
        if (isNestedOrDisabled()) return;
        const toolName = String(event?.toolName || event?.name || '').trim().toLowerCase();
        if (toolName !== 'run_code_implement' && toolName !== 'poll_scheduler_run') return;
        if (event?.isError === true) return;
        const details = event?.details && typeof event.details === 'object' ? event.details : null;
        if (details?.ok === false) return;
        const status = String(details?.status ?? '').trim().toLowerCase();
        if (status && status !== 'succeeded') return;
        const text = extractEventText(event?.content ?? event?.result?.content ?? event?.output);
        if (text && isStrippedRunResultFailureText(text)) return;
        const hasStage3Header = isStrippedStage3SuccessText(text, {
          isPoll: toolName === 'poll_scheduler_run',
        });
        const hasStructuredSuccess =
          status === 'succeeded' &&
          (toolName !== 'poll_scheduler_run' || String(details?.stage || '').trim().toLowerCase() === 'implement');
        if (!hasStructuredSuccess && !hasStage3Header) return;
        implementUnlocked = true;
      });

      pi.on('session_shutdown', async () => {
        disposed = true;
        try {
          if (offConfigChanged) {
            offConfigChanged();
            offConfigChanged = null;
          }
        } catch {
          // ignore
        }
        try {
          if (directSyncPromise) {
            await directSyncPromise.catch(() => {});
          }
        } catch {
          // ignore
        }
        try {
          if (directGateway && typeof directGateway.stop === 'function') {
            await directGateway.stop();
          }
        } catch {
          // ignore
        }
        try {
          if (consoleServer && typeof consoleServer.stop === 'function') {
            await consoleServer.stop();
          }
        } catch {
          // ignore
        }
        try {
          if (service && typeof service.shutdown === 'function') {
            await service.shutdown();
          }
        } catch {
          // ignore
        }
      });
    }

    if (!isNestedOrDisabled() && typeof pi?.registerProvider === 'function') {
      return ensureReady()
        .then(async (svc) => {
          if (disposed) return;
          await syncPiDirectProvider(pi, svc);
          if (!disposed && !offConfigChanged && typeof svc.onConfigChanged === 'function') {
            offConfigChanged = svc.onConfigChanged(() => {
              if (disposed) return;
              void syncPiDirectProvider(pi, svc).catch(() => {});
            });
          }
        })
        .catch(() => {});
    }
  };
}

export default function modelSchedulerExtension(pi) {
  return createPiExtension()(pi);
}
