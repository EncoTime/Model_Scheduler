#!/usr/bin/env node
/**
 * DeepSeek Harness wrapper for Scheme A Colab VM -> Google Drive resumable direct uploads.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { runColabDriveCli } from '#core/colab-drive-cli.mjs';

const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');

runColabDriveCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_DSH_DATA_DIR,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    join(dshHome, 'plugin_data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'upload_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
