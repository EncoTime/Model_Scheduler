#!/usr/bin/env node
/**
 * Hermes Agent wrapper for compliant Google Colab runtime creation with bounded fallback retries.
 */

import { join } from 'node:path';

import { runColabCreateCli } from '#core/colab-create-cli.mjs';
import { resolveSafeHomedir } from '#core/runners/base.mjs';

const home = resolveSafeHomedir();
const hermesHome = String(process.env.HERMES_HOME || '').trim() || (home ? join(home, '.hermes') : '.hermes');

runColabCreateCli({
  defaultDataDirs: [
    process.env.MODEL_SCHEDULER_HERMES_DATA_DIR,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    process.env.PLUGIN_DATA,
    join(hermesHome, 'plugin-data', 'model-scheduler'),
  ],
}).catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'create_failed', error: err?.message || String(err) })}\n`,
  );
  process.exitCode = 1;
});
