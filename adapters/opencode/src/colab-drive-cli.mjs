#!/usr/bin/env node
/**
 * OpenCode wrapper for Scheme A Colab VM -> Google Drive resumable direct uploads.
 */

import { join } from 'node:path';

import { runColabDriveCli } from '#core/colab-drive-cli.mjs';
import { getEnvCaseInsensitive, resolveSafeHomedir } from '#core/runners/base.mjs';

const home = resolveSafeHomedir();
const xdgDataHome =
  String(getEnvCaseInsensitive(process.env, 'XDG_DATA_HOME') || '').trim() ||
  (home ? join(home, '.local', 'share') : join('.local', 'share'));

runColabDriveCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_OPENCODE_DATA_DIR,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    join(xdgDataHome, 'opencode', 'plugin_data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'upload_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
