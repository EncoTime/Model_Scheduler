#!/usr/bin/env node
/**
 * DeepSeek Harness wrapper for compliant Google Colab runtime creation with bounded fallback retries.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { runColabCreateCli } from '#core/colab-create-cli.mjs';

const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');

runColabCreateCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_DSH_DATA_DIR,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    join(dshHome, 'plugin_data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'create_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
