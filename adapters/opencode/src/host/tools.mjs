/**
 * Model-facing business tools registered on OpenCode v2 `ctx.tool.transform`.
 * Strictly ZERO `app_*` admin tools are ever exposed to the LLM catalog.
 */

export const MODEL_SCHEDULER_TOOL_NAMES = Object.freeze([
  'open_scheduler_console',
  'get_routing_summary',
  'run_detail_plan',
  'run_code_implement',
  'poll_scheduler_run',
]);

export function createOpencodeTools(service, { ensureConsoleUrl = null } = {}) {
  return [
    {
      name: 'open_scheduler_console',
      description:
        'Start (if needed) and return the authenticated local URL for the Model Scheduler 9-tab visual console.',
      input: {
        type: 'object',
        properties: {
          openBrowser: {
            type: 'boolean',
            description: 'Whether to open the local console URL in the default browser.',
          },
        },
        additionalProperties: false,
      },
      options: { namespace: 'model_scheduler', codemode: true },
      execute: async (input = {}) => {
        const info = ensureConsoleUrl
          ? await ensureConsoleUrl({ openBrowser: Boolean(input.openBrowser) })
          : { url: '', opened: false };
        const text = info.url
          ? `Model Scheduler console is ready at: ${info.url}${info.opened ? ' (opened in browser)' : ''}`
          : 'Model Scheduler console server is starting. Run /ms in OpenCode to view the link.';
        return { content: text };
      },
    },
    {
      name: 'get_routing_summary',
      description:
        'Show sanitized Model Scheduler priority queues, enabled providers, trigger mode, active runs, and cached quota summary.',
      input: {
        type: 'object',
        properties: {
          presetId: { type: 'string', description: 'Optional scenario preset ID to load Stage 1 requirements and compatibility notes on demand.' },
        },
        additionalProperties: false,
      },
      options: { namespace: 'model_scheduler', codemode: true },
      execute: async (input = {}) => {
        const res = await service.getRoutingSummary({ presetId: input?.presetId });
        return { content: String(res?.text || '') };
      },
    },
    {
      name: 'run_detail_plan',
      description:
        'Stage 2 read-only detail planning across the configured Model Scheduler priority queue. Supports serial, parallel, race, and ensemble modes. Long tasks return status="running" with a runId for model_scheduler_poll_scheduler_run.',
      input: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Concrete planning task description.' },
          workspacePath: { type: 'string', description: 'Absolute path to the target local workspace.' },
          contextSummary: { type: 'string', description: 'Optional concise findings from Stage 1 research.' },
          preferredProvider: { type: 'string', description: 'Optional one-shot provider id or display name override.' },
          sessionTitle: { type: 'string', description: 'Optional short human-readable topic title (<= 72 chars) for the trace console.' },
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
      options: { namespace: 'model_scheduler', codemode: true },
      execute: async (input = {}, context = {}) => {
        await context.progress?.({ status: 'planning' });
        const res = await service.runStageTool({
          stage: 'plan',
          args: { ...input, sessionId: context.sessionID || '' },
          signal: context.signal,
        });
        return {
          content: String(res?.text || ''),
          isError: Boolean(res?.isError),
          meta: res?.meta,
          structuredContent: res?.meta,
        };
      },
    },
    {
      name: 'run_code_implement',
      description:
        'Stage 3 workspace code implementation across the configured Model Scheduler priority queue. For parallel implementation on the same workspace, pass non-empty disjoint targetFiles.',
      input: {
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
          sessionTitle: { type: 'string', description: 'Optional short human-readable topic title (<= 72 chars) for the trace console.' },
          detach: { type: 'boolean', description: 'If true, return quickly with a runId for async polling.' },
          presetId: { type: 'string', description: 'Optional matched scenario preset ID.' },
        },
        required: ['task', 'spec', 'workspacePath'],
        additionalProperties: false,
      },
      options: { namespace: 'model_scheduler', codemode: true },
      execute: async (input = {}, context = {}) => {
        await context.progress?.({ status: 'implementing' });
        const res = await service.runStageTool({
          stage: 'implement',
          args: { ...input, sessionId: context.sessionID || '' },
          signal: context.signal,
        });
        return {
          content: String(res?.text || ''),
          isError: Boolean(res?.isError),
          meta: res?.meta,
          structuredContent: res?.meta,
        };
      },
    },
    {
      name: 'poll_scheduler_run',
      description:
        'Continue waiting for one active/completed Model Scheduler run (runId) or wait-for-any across parallel runs (runIds).',
      input: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: 'Run identifier returned by model_scheduler_run_detail_plan or model_scheduler_run_code_implement.' },
          runIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional batch of runIds to wait-for-any across parallel shards.',
          },
          waitSec: { type: 'number', description: 'Seconds to wait (1-140, default 140).' },
        },
        additionalProperties: false,
      },
      options: { namespace: 'model_scheduler', codemode: true },
      execute: async (input = {}, context = {}) => {
        await context.progress?.({ status: 'polling' });
        const res = await service.pollSchedulerRun(input, context.signal);
        return {
          content: String(res?.text || ''),
          isError: Boolean(res?.isError),
          meta: res?.meta,
          structuredContent: res?.meta,
        };
      },
    },
  ];
}

export async function registerOpencodeTools(ctx, service, opts = {}) {
  const tools = createOpencodeTools(service, opts);
  const registration = await ctx.tool.transform((editor) => {
    editor.namespace({
      name: 'model_scheduler',
      description: 'Multi-model orchestration workflow and routing console tools.',
    });
    for (const def of tools) {
      editor.add(def);
    }
  });
  return registration;
}
