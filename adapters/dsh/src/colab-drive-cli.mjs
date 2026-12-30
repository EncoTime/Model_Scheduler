#!/usr/bin/env node
/**
 * DeepSeek Harness wrapper for Scheme A Colab VM -> Google Drive resumable direct uploads.
 */

import { join } from 'node:path';

import { runColabDriveCli } from '#core/colab-drive-cli.mjs';
import { resolveSafeHomedir } from '#core/runners/base.mjs';

const home = resolveSafeHomedir();
const dshHome = String(process.env.DSH_HOME || '').trim() || (home ? join(home, '.dsh') : '.dsh');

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
