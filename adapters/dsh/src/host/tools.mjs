/**
 * Model-facing business tools registered on DSH `ctx.tools`.
 * Strictly obeys DSH `assertToolDefinition` & `assertSupportedJsonSchema` contracts.
 * ZERO `app_*` management tools are ever registered here.
 */

import { buildPolicyTraceRecord } from '#core/shared/trace-metrics.mjs';

const RUN_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    status: { type: 'string' },
    runId: { type: 'string' },
    stage: { type: 'string' },
    mode: { type: 'string' },
    winnerLabel: { type: 'string' },
    winnerModel: { type: 'string' },
    durationMs: { type: 'number' },
    outputTruncated: { type: 'boolean' },
    text: { type: 'string' },
  },
  required: ['ok', 'status', 'text'],
  additionalProperties: true,
};

function renderTextOutput(_args, value) {
  return [{ type: 'text', text: String(value?.text ?? '') }];
}

function projectRunPresentation(_args, value) {
  return {
    ok: Boolean(value?.ok),
    status: String(value?.status || ''),
    runId: String(value?.runId || ''),
    stage: String(value?.stage || ''),
    mode: String(value?.mode || 'serial'),
    winnerLabel: String(value?.winnerLabel || ''),
    winnerModel: String(value?.winnerModel || ''),
    durationMs: Number(value?.durationMs || 0),
    changedFilesCount: Array.isArray(value?.changedFiles) ? value.changedFiles.length : 0,
    outOfScopeCount: Number(value?.outOfScopeCount || 0),
  };
}

export function createModelSchedulerTools(service) {
  return [
    {
      name: 'open_scheduler_console',
      description: 'Open the Model Scheduler visual console in DeepSeek Harness (left sidebar full page or right sidebar companion tab).',
      parameters: {
        type: 'object',
        properties: {
          surface: {
            type: 'string',
            enum: ['panel', 'sidebar-right'],
            description: 'Target console surface: "panel" for the full page or "sidebar-right" for the session companion pane.',
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            opened: { type: 'boolean' },
            surface: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['opened', 'surface', 'message'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: value.message }],
      },
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const surface = args.surface === 'panel' ? 'panel' : 'sidebar-right';
        return {
          opened: true,
          surface,
          message:
            surface === 'panel'
              ? 'Open the "Model Scheduler" entry from the left sidebar to manage routing, providers, API keys, and CLI tools.'
              : 'Open the "Model Scheduler" tab from the session right sidebar guide to inspect routing and live runs.',
        };
      },
    },
    {
      name: 'get_routing_summary',
      description: 'Show sanitized Model Scheduler priority queues, enabled providers, trigger mode, active runs, and cached quota summary.',
      parameters: {
        type: 'object',
        properties: {
          presetId: { type: 'string', description: 'Optional scenario preset ID to load Stage 1 requirements and compatibility notes on demand.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            text: { type: 'string' },
            summary: { type: 'object' },
          },
          required: ['ok', 'text'],
          additionalProperties: true,
        },
        render: renderTextOutput,
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        const res = await service.getRoutingSummary({ presetId: args?.presetId });
        return { ok: true, text: res.text, summary: res.data };
      },
    },
    {
      name: 'run_detail_plan',
      description: 'Stage 2 read-only detail planning across the configured Model Scheduler priority queue. Supports serial, parallel, race, and ensemble modes. Long tasks return status="running" with a runId for poll_scheduler_run.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Concrete planning task description.' },
          workspacePath: { type: 'string', description: 'Absolute path to the target local workspace.' },
          contextSummary: { type: 'string', description: 'Optional concise findings from Stage 1 research.' },
          preferredProvider: { type: 'string', description: 'Optional one-shot provider id or display name override.' },
          sessionId: { type: 'string', description: 'Optional host session identifier.' },
          sessionTitle: { type: 'string', description: 'Optional short session title.' },
          detach: { type: 'boolean', description: 'If true, return quickly with a runId for async polling.' },
          presetId: { type: 'string', description: 'Optional matched scenario preset ID.' },
          batchId: { type: 'string', description: 'Optional batch identifier linking parallel Stage 2 shards.' },
          scopedFiles: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional workspace-relative files scoped to this Stage 2 planning shard.',
          },
        },
        required: ['task', 'workspacePath'],
        additionalProperties: false,
      },
      output: {
        schema: RUN_OUTPUT_SCHEMA,
        render: renderTextOutput,
        presentationMeta: projectRunPresentation,
      },
      timeoutMs: 180_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        if (service.shouldYieldToAgentTeam?.(exec?.agent)) {
          const yieldSessionId = args?.sessionId || exec?.agent?.session?.id || '';
          void service.store
            ?.appendRun?.(
              buildPolicyTraceRecord({
                reason: 'agent_teams_backoff',
                stage: 'plan',
                status: 'aborted',
                sessionId: yieldSessionId,
                detail: 'Workflow yielded to DeepSeek Harness Agent Teams.',
                pluginVersion: service.pluginVersion || '',
                hostSurface: service.hostProfile || 'dsh',
              }),
              { skipTokenStats: true },
            )
            ?.catch?.(() => {});
          return {
            ok: false,
            status: 'yielded',
            stage: 'plan',
            text: 'Model Scheduler workflow automatically yielded because DeepSeek Harness Agent Teams is enabled for this session. Proceed natively with Agent Teams (turn off Agent Teams in the composer to use the Model Scheduler workflow).',
          };
        }
        const sessionId = args?.sessionId || exec?.agent?.session?.id || '';
        const res = await service.runStageTool({
          stage: 'plan',
          args: { ...args, sessionId },
          signal: exec?.signal,
        });
        return { ...res.meta, text: res.text };
      },
    },
    {
      name: 'run_code_implement',
      description: 'Stage 3 workspace code implementation across the configured Model Scheduler priority queue. For parallel implementation on the same workspace, pass non-empty disjoint targetFiles.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Implementation task summary.' },
          spec: { type: 'string', description: 'Complete file-by-file Stage 2 specification to implement.' },
          workspacePath: { type: 'string', description: 'Absolute path to the target local workspace.' },
          targetFiles: {
            type: 'array',
            items: { type: 'string' },
            description: 'Workspace-relative target file boundaries (required and disjoint for parallel mode).',
          },
          preferredProvider: { type: 'string', description: 'Optional one-shot provider id or display name override.' },
          sessionId: { type: 'string', description: 'Optional host session identifier.' },
          sessionTitle: { type: 'string', description: 'Optional short session title.' },
          detach: { type: 'boolean', description: 'If true, return quickly with a runId for async polling.' },
          presetId: { type: 'string', description: 'Optional matched scenario preset ID.' },
        },
        required: ['task', 'spec', 'workspacePath'],
        additionalProperties: false,
      },
      output: {
        schema: RUN_OUTPUT_SCHEMA,
        render: renderTextOutput,
        presentationMeta: projectRunPresentation,
      },
      timeoutMs: 180_000,
      isConcurrencySafe: (args) => Array.isArray(args?.targetFiles) && args.targetFiles.length > 0,
      async execute(args, exec) {
        if (service.shouldYieldToAgentTeam?.(exec?.agent)) {
          const yieldSessionId = args?.sessionId || exec?.agent?.session?.id || '';
          void service.store
            ?.appendRun?.(
              buildPolicyTraceRecord({
                reason: 'agent_teams_backoff',
                stage: 'implement',
                status: 'aborted',
                sessionId: yieldSessionId,
                detail: 'Workflow yielded to DeepSeek Harness Agent Teams.',
                pluginVersion: service.pluginVersion || '',
                hostSurface: service.hostProfile || 'dsh',
              }),
              { skipTokenStats: true },
            )
            ?.catch?.(() => {});
          return {
            ok: false,
            status: 'yielded',
            stage: 'implement',
            text: 'Model Scheduler workflow automatically yielded because DeepSeek Harness Agent Teams is enabled for this session. Proceed natively with Agent Teams (turn off Agent Teams in the composer to use the Model Scheduler workflow).',
          };
        }
        const sessionId = args?.sessionId || exec?.agent?.session?.id || '';
        const res = await service.runStageTool({
          stage: 'implement',
          args: { ...args, sessionId },
          signal: exec?.signal,
        });
        return { ...res.meta, text: res.text };
      },
    },
    {
      name: 'poll_scheduler_run',
      description: 'Continue waiting for one active/completed Model Scheduler run (runId) or wait-for-any across parallel runs (runIds).',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: 'Run identifier returned by run_detail_plan or run_code_implement.' },
          runIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional batch of runIds to wait-for-any across parallel shards.',
          },
          waitSec: { type: 'number', description: 'Seconds to wait (1-140, default 140).' },
        },
        additionalProperties: false,
      },
      output: {
        schema: RUN_OUTPUT_SCHEMA,
        render: renderTextOutput,
        presentationMeta: projectRunPresentation,
      },
      timeoutMs: 180_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const res = await service.pollSchedulerRun(args, exec?.signal);
        return { ...res.meta, text: res.text };
      },
    },
  ];
}

const WORKFLOW_TOOL_NAMES = new Set(['run_detail_plan', 'run_code_implement', 'poll_scheduler_run']);

export function registerSchedulerTools(ctx, service) {
  ctx.inject(['tools'], (toolCtx) => {
    const tools = createModelSchedulerTools(service);
    const permanent = tools.filter((def) => !WORKFLOW_TOOL_NAMES.has(def.name));
    const workflow = tools.filter((def) => WORKFLOW_TOOL_NAMES.has(def.name));

    for (const def of permanent) {
      toolCtx.tools.register(def);
    }

    let workflowDisposers = [];
    const unmountWorkflow = () => {
      for (const dispose of workflowDisposers.splice(0)) {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          // ignore disposer error
        }
      }
    };

    const workflowWhen = ({ agent } = {}) => !service.shouldYieldToAgentTeam?.(agent);

    const syncWorkflowTools = () => {
      const enabled = service.store.config?.routing?.workflowEnabled !== false;
      if (enabled && workflowDisposers.length === 0) {
        for (const def of workflow) {
          const d = toolCtx.tools.register(def, { when: workflowWhen });
          workflowDisposers.push(typeof d === 'function' ? d : () => {});
        }
      } else if (!enabled && workflowDisposers.length > 0) {
        unmountWorkflow();
      }
    };

    syncWorkflowTools();
    const offChanged = typeof service.onConfigChanged === 'function' ? service.onConfigChanged(syncWorkflowTools) : () => {};

    toolCtx.effect?.(() => () => {
      offChanged();
      unmountWorkflow();
    }, 'model-scheduler: dynamic workflow tools');
  });
}
