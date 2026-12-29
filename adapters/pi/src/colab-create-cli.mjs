#!/usr/bin/env node
/**
 * Pi Coding Agent wrapper for compliant Google Colab runtime creation with bounded fallback retries.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { runColabCreateCli } from '#core/colab-create-cli.mjs';

const piAgentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');

runColabCreateCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_PI_DATA_DIR,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    join(piAgentDir, 'plugin_data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'create_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
