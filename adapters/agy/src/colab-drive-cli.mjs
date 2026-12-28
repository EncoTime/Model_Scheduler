#!/usr/bin/env node
/**
 * Antigravity wrapper for Scheme A Colab VM -> Google Drive resumable direct uploads.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { runColabDriveCli } from '#core/colab-drive-cli.mjs';

runColabDriveCli({
  defaultDataDirs: [
    process.env.PLUGIN_DATA,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'upload_failed', error: err?.message || String(err) })}\n`,
  );
  process.exit(1);
});
