/**
 * Shared typed RPC contract for OpenCode v2 (`./rpc` export).
 * Uses plain JSON Schema so zero extra validation dependencies are required.
 */

export const MODEL_SCHEDULER_RPC_ID = 'model-scheduler';

export const MODEL_SCHEDULER_RPC_RAW = {
  id: MODEL_SCHEDULER_RPC_ID,
  methods: {
    console_info: {
      input: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          url: { type: 'string' },
          port: { type: 'number' },
          version: { type: 'string' },
          triggerMode: { type: 'string' },
          activeRunsCount: { type: 'number' },
          dataDir: { type: 'string' },
        },
        required: ['ok', 'url', 'port', 'version', 'triggerMode', 'activeRunsCount', 'dataDir'],
        additionalProperties: false,
      },
    },
    console_open: {
      input: {
        type: 'object',
        properties: {
          openBrowser: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          url: { type: 'string' },
          opened: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['ok', 'url', 'opened', 'message'],
        additionalProperties: false,
      },
    },
    routing_summary: {
      input: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
          summary: { type: 'object', additionalProperties: true },
        },
        required: ['ok', 'text'],
        additionalProperties: true,
      },
    },
    set_trigger_mode: {
      input: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['keywords', 'global'] },
        },
        required: ['mode'],
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          triggerMode: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok', 'triggerMode'],
        additionalProperties: false,
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: 'object',
        properties: {
          kind: { type: 'string' },
          version: { type: 'string' },
        },
        required: ['kind'],
        additionalProperties: false,
      },
    },
  },
};

export async function resolveRpcContract() {
  try {
    const mod = await import('@opencode/plugin/rpc');
    if (mod?.Rpc && typeof mod.Rpc.define === 'function') {
      return mod.Rpc.define(MODEL_SCHEDULER_RPC_RAW);
    }
  } catch {
    // Offline unit tests run without @opencode/plugin installed.
  }
  return MODEL_SCHEDULER_RPC_RAW;
}

export default MODEL_SCHEDULER_RPC_RAW;
