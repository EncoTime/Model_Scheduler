#!/usr/bin/env node
/**
 * OpenAI Codex wrapper for Scheme A Colab VM -> Google Drive resumable direct uploads.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { runColabDriveCli } from '#core/colab-drive-cli.mjs';

const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');

runColabDriveCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_CODEX_DATA_DIR,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    process.env.PLUGIN_DATA,
    process.env.CLAUDE_PLUGIN_DATA,
    join(codexHome, 'plugin_data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'upload_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
