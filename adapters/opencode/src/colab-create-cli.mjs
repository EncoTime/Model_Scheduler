#!/usr/bin/env node
/**
 * OpenCode wrapper for compliant Google Colab runtime creation with bounded fallback retries.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { runColabCreateCli } from '#core/colab-create-cli.mjs';

const xdgDataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');

runColabCreateCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_OPENCODE_DATA_DIR,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    join(xdgDataHome, 'opencode', 'plugin_data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'create_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
