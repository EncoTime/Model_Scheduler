#!/usr/bin/env node
/**
 * Antigravity wrapper for Scheme A Colab VM -> Google Drive resumable direct uploads.
 */

import { join } from 'node:path';

import { resolveHostDataSurface } from '#agy/store-profile.mjs';
import { runColabDriveCli } from '#core/colab-drive-cli.mjs';
import { resolveSafeHomedir } from '#core/runners/base.mjs';

const home = resolveSafeHomedir();
const canonicalSurface = resolveHostDataSurface(process.env.PLUGIN_DATA || '').canonicalDataDir;

runColabDriveCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_DATA_DIR,
    canonicalSurface,
    process.env.PLUGIN_DATA,
    ...(home ? [join(home, '.gemini', 'antigravity', 'plugin_data', 'model-scheduler')] : []),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'upload_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
