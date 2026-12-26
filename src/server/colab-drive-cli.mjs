#!/usr/bin/env node
/**
 * Standalone CLI wrapper allowing an authorized local agent session to trigger
 * Scheme A zero-local-bandwidth Colab VM -> Google Drive resumable direct uploads
 * without exposing any Google OAuth tokens to the Colab VM or the LLM.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CliManager } from './cli-manager.mjs';
import { uploadColabFileDirectToDrive } from './colab-drive.mjs';
import { DEFAULT_COLAB_DRIVE_FOLDER_NAME, normalizeColabMonitor } from './store.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      out[arg.slice(2)] = argv[++i];
    } else {
      out[arg.slice(2)] = 'true';
    }
  }
  return out;
}

function loadConfig(dataDirOverride) {
  const candidates = [
    dataDirOverride,
    process.env.PLUGIN_DATA,
    process.env.MODEL_SCHEDULER_DATA_DIR,
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'model-scheduler'),
  ].filter(Boolean);
  for (const dir of candidates) {
    const cfgPath = join(String(dir), 'config.json');
    if (!existsSync(cfgPath)) continue;
    try {
      return JSON.parse(readFileSync(cfgPath, 'utf8'));
    } catch {
      // ignore invalid config and continue fallback
    }
  }
  return {};
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const session = String(args.session || '').trim();
  const remotePath = String(args['remote-path'] || '').trim();
  if (!session || !remotePath) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, errorCode: 'invalid_input', error: 'Usage: colab-drive-upload.mjs --session <name> --remote-path <path> [--name <filename>] [--folder-id <id>] [--folder-name <name>] [--quota-project <id>] [--auth-mode <oauth2|adc>] [--timeout-sec <sec>]' })}\n`,
    );
    process.exit(1);
  }

  const cfg = loadConfig(args['data-dir']);
  const cm = normalizeColabMonitor(cfg.colabMonitor);
  const store = {
    config: {
      cliPaths: cfg.cliPaths && typeof cfg.cliPaths === 'object' ? cfg.cliPaths : {},
      preferHomebrew: cfg.preferHomebrew !== false,
    },
  };
  const cliManager = new CliManager(store);
  const authMode = args['auth-mode'] === 'adc' || args['auth-mode'] === 'oauth2' ? args['auth-mode'] : cm.authMode;
  const folderId = String(args['folder-id'] || cm.driveDirectUpload?.folderId || '').trim();
  const folderName = String(args['folder-name'] || cm.driveDirectUpload?.folderName || DEFAULT_COLAB_DRIVE_FOLDER_NAME).trim();
  const quotaProject = String(args['quota-project'] || cm.driveDirectUpload?.quotaProject || '').trim();
  const timeoutSec = Number(args['timeout-sec']) || 300;

  const res = await uploadColabFileDirectToDrive(cliManager, {
    session,
    remotePath,
    filename: String(args.name || '').trim(),
    folderId,
    folderName,
    quotaProject,
    authMode,
    timeoutSec,
  });

  process.stdout.write(`${JSON.stringify(res)}\n`);
  process.exit(res.ok ? 0 : 1);
}

main().catch((err) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, errorCode: 'upload_failed', error: err?.message || String(err) })}\n`,
  );
  process.exit(1);
});
