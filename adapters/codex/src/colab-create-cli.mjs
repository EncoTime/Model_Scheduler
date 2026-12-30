#!/usr/bin/env node
/**
 * OpenAI Codex wrapper for compliant Google Colab runtime creation with bounded fallback retries.
 */

import { join } from 'node:path';

import { runColabCreateCli } from '#core/colab-create-cli.mjs';
import { resolveSafeHomedir } from '#core/runners/base.mjs';

const home = resolveSafeHomedir();
const codexHome = String(process.env.CODEX_HOME || '').trim() || (home ? join(home, '.codex') : '.codex');

runColabCreateCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_CODEX_DATA_DIR,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    process.env.PLUGIN_DATA,
    process.env.CLAUDE_PLUGIN_DATA,
    join(codexHome, 'plugin_data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'create_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
