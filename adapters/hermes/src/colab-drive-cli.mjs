#!/usr/bin/env node
/**
 * Hermes Agent wrapper for Scheme A Colab VM -> Google Drive resumable direct uploads.
 */

import { join } from 'node:path';

import { runColabDriveCli } from '#core/colab-drive-cli.mjs';
import { resolveSafeHomedir } from '#core/runners/base.mjs';

const home = resolveSafeHomedir();
const hermesHome = String(process.env.HERMES_HOME || '').trim() || (home ? join(home, '.hermes') : '.hermes');

runColabDriveCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_HERMES_DATA_DIR,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    process.env.PLUGIN_DATA,
    join(hermesHome, 'plugin-data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'upload_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
