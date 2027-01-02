/**
 * OpenAI Codex stdio MCP Server entrypoint (`codex-model-scheduler` -> `server/index.mjs`).
 * Exposes ONLY 5 model-facing workflow tools (ZERO `app_*` admin tools).
 * Launches the authenticated loopback 11-tab visual console lazily on `open_scheduler_console`.
 */

import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { openLoopbackUrlInBrowser } from '#core/loopback-console-server.mjs';
import { isSameEntryPath } from '#core/runners/base.mjs';

import { CodexConsoleServer } from './console-server.mjs';
import { ModelSchedulerCodexService, PLUGIN_VERSION } from './service.mjs';

const SERVER_INSTRUCTIONS = [
  'Model Scheduler orchestrates multi-model planning and implementation queues with automatic failover, quota tracking, and optional Google Colab presets.',
  'Workflow: (1) inspect the repo yourself, (2) call run_detail_plan for read-only detail planning (read-only analysis/review tasks end here without calling run_code_implement), (3) call run_code_implement for workspace edits (keep targetFiles disjoint when parallel), (4) independently review git diff and tests.',
  'Never bypass Stage 2/3 with direct source-file edits in global mode. For long tasks returning status="running", call poll_scheduler_run until done. Call open_scheduler_console to launch the 11-tab visual console.',
].join(' ');

const NESTED_SERVER_INSTRUCTIONS =
  'Nested Model Scheduler worker (MODEL_SCHEDULER_DEPTH >= 1): do NOT call model-scheduler tools; execute your assigned task directly.';

export async function startCodexMcpServer() {
  const here = dirname(fileURLToPath(import.meta.url));
  const pluginRoot = process.env.PLUGIN_ROOT || process.env.CLAUDE_PLUGIN_ROOT || resolve(here, '..');
  const mcpSessionFallbackId = `codex-${randomBytes(6).toString('hex')}`;
  const resolveCodexSessionId = (args, extra) => {
    const candidates = [
      args?.conversationId,
      args?.sessionId,
      extra?._meta?.conversationId,
      extra?._meta?.rootConversationId,
      extra?._meta?.sessionId,
      extra?.sessionId,
      mcpSessionFallbackId,
    ];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) return c.trim();
    }
    return mcpSessionFallbackId;
  };
  const service = new ModelSchedulerCodexService({ pluginRoot });
  await service.init();

  const consoleServer = new CodexConsoleServer({
    service,
    uiDir: resolve(pluginRoot, 'ui'),
    logger: {
      error: (msg) => service.logger?.error?.('plugin', 'console.error', msg),
    },
  });

  const server = new McpServer(
    {
      name: 'model-scheduler',
      version: PLUGIN_VERSION,
    },
    {
      instructions: service.isNested ? NESTED_SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS,
    },
  );

  server.registerTool(
    'open_scheduler_console',
    {
      description:
        'Start (if needed) and return the authenticated local URL for the Model Scheduler 11-tab visual console.',
      inputSchema: {
        openBrowser: z
          .boolean()
          .optional()
          .describe('Whether to open the local console URL in the default browser.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ openBrowser = false } = {}) => {
      const url = await consoleServer.start();
      const opened = openBrowser ? openLoopbackUrlInBrowser(url) : false;
      const text = `Model Scheduler console is ready at: ${url}${opened ? ' (opened in browser)' : ''}`;
      return {
        content: [{ type: 'text', text }],
        structuredContent: { ok: true, url, opened },
      };
    },
  );

  server.registerTool(
    'get_routing_summary',
    {
      description:
        'Show sanitized Model Scheduler priority queues, enabled providers, scenario presets, trigger mode, active runs, and cached quota summary.',
      inputSchema: {
        presetId: z.string().optional().describe('Optional scenario preset ID to load Stage 1 requirements and compatibility notes on demand.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ presetId } = {}) => {
      const res = await service.getRoutingSummary({ presetId });
      return {
        content: [{ type: 'text', text: res.text }],
        structuredContent: res.data,
      };
    },
  );

  server.registerTool(
    'run_detail_plan',
    {
      description:
        'Stage 2 read-only detail planning across the configured Model Scheduler priority queue. Supports serial, parallel, race, and ensemble modes. Long tasks return status="running" with a runId for poll_scheduler_run.',
      inputSchema: {
        task: z.string().min(1).describe('Concrete planning task description.'),
        workspacePath: z.string().min(1).describe('Absolute path to the target local workspace.'),
        contextSummary: z.string().optional().describe('Optional concise findings from Stage 1 research.'),
        preferredProvider: z.string().optional().describe('Optional one-shot provider id or display name override.'),
        conversationId: z.string().optional().describe('Optional host session/conversation identifier.'),
        sessionTitle: z.string().optional().describe('Optional short title for run history.'),
        detach: z.boolean().optional().describe('If true, return quickly with a runId for async polling.'),
        presetId: z.string().optional().describe('Optional matched scenario preset ID.'),
        batchId: z.string().optional().describe('Optional batch identifier linking parallel Stage 2 shards.'),
        scopedFiles: z.array(z.string()).optional().describe('Optional workspace-relative files scoped to this Stage 2 planning shard.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      const sessionId = resolveCodexSessionId(args, extra);
      const res = await service.runStageTool({
        stage: 'plan',
        args: { ...args, sessionId, conversationId: sessionId },
        signal: extra?.signal,
      });
      return {
        isError: Boolean(res.isError),
        content: [{ type: 'text', text: res.text }],
        structuredContent: res.meta,
      };
    },
  );

  server.registerTool(
    'run_code_implement',
    {
      description:
        'Stage 3 workspace code implementation across the configured Model Scheduler priority queue. For parallel implementation on the same workspace, pass non-empty disjoint targetFiles.',
      inputSchema: {
        task: z.string().min(1).describe('Implementation task summary.'),
        spec: z.string().min(1).describe('Complete file-by-file Stage 2 specification to implement.'),
        workspacePath: z.string().min(1).describe('Absolute path to the target local workspace.'),
        targetFiles: z
          .array(z.string())
          .optional()
          .describe('Workspace-relative target file boundaries (required and disjoint for parallel mode).'),
        preferredProvider: z.string().optional().describe('Optional one-shot provider id or display name override.'),
        conversationId: z.string().optional().describe('Optional host session/conversation identifier.'),
        sessionTitle: z.string().optional().describe('Optional short title for run history.'),
        detach: z.boolean().optional().describe('If true, return quickly with a runId for async polling.'),
        presetId: z.string().optional().describe('Optional matched scenario preset ID.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      const sessionId = resolveCodexSessionId(args, extra);
      const res = await service.runStageTool({
        stage: 'implement',
        args: { ...args, sessionId, conversationId: sessionId },
        signal: extra?.signal,
      });
      return {
        isError: Boolean(res.isError),
        content: [{ type: 'text', text: res.text }],
        structuredContent: res.meta,
      };
    },
  );

  server.registerTool(
    'poll_scheduler_run',
    {
      description:
        'Continue waiting for one active/completed Model Scheduler run (runId) or wait-for-any across parallel runs (runIds).',
      inputSchema: {
        runId: z.string().min(1).optional().describe('Run identifier returned by run_detail_plan or run_code_implement.'),
        runIds: z.array(z.string().min(1)).min(1).max(8).optional().describe('Optional batch of runIds to wait-for-any across parallel shards.'),
        waitSec: z.number().min(1).max(140).optional().describe('Seconds to wait (1-140, default 140).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      const res = await service.pollSchedulerRun(args, extra?.signal);
      return {
        isError: Boolean(res.isError),
        content: [{ type: 'text', text: res.text }],
        structuredContent: res.meta,
      };
    },
  );

  const transport = new StdioServerTransport();
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await consoleServer.stop().catch(() => {});
    await service.shutdown().catch(() => {});
    try {
      await server.close();
    } catch {
      // ignore close errors
    }
    process.exit(0);
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  transport.onclose = () => {
    void shutdown();
  };

  await server.connect(transport);
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  startCodexMcpServer().catch((err) => {
    process.stderr.write(`model-scheduler codex mcp server error: ${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
