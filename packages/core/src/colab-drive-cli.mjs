/**
 * Shared standalone CLI engine allowing an authorized local agent session to trigger
 * Scheme A zero-local-bandwidth Colab VM -> Google Drive resumable direct uploads
 * without exposing any Google OAuth tokens to the Colab VM or the LLM.
 *
 * Platform adapters provide tiny entry wrappers passing `defaultDataDirs`.
 */

import { existsSync, readFileSync } from 'node:fs';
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

function loadConfig(dataDirOverride, defaultDataDirs = []) {
  const candidates = [dataDirOverride, ...(Array.isArray(defaultDataDirs) ? defaultDataDirs : [])]
    .map((dir) => String(dir || '').trim())
    .filter(Boolean);
  for (const dir of candidates) {
    const cfgPath = join(dir, 'config.json');
    if (!existsSync(cfgPath)) continue;
    try {
      return JSON.parse(readFileSync(cfgPath, 'utf8'));
    } catch {
      // ignore invalid config and continue fallback
    }
  }
  return {};
}

export async function runColabDriveCli({
  argv = process.argv.slice(2),
  defaultDataDirs = [],
} = {}) {
  const args = parseArgs(argv);
  if (argv.includes('--help') || argv.includes('-h') || args.help === 'true') {
    process.stdout.write(
      'Usage: colab-drive-upload.mjs --session <name> --remote-path <path> [--data-dir <dir>] [--name <filename>] [--folder-id <id>] [--folder-name <name>] [--quota-project <id>] [--auth-mode <oauth2|adc>] [--timeout-sec <sec>]\n',
    );
    return;
  }
  const session = String(args.session || '').trim();
  const remotePath = String(args['remote-path'] || '').trim();
  if (!session || !remotePath) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, errorCode: 'invalid_input', error: 'Usage: colab-drive-upload.mjs --session <name> --remote-path <path> [--name <filename>] [--folder-id <id>] [--folder-name <name>] [--quota-project <id>] [--auth-mode <oauth2|adc>] [--timeout-sec <sec>]' })}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const cfg = loadConfig(args['data-dir'], defaultDataDirs);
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

  const abortController = new AbortController();
  let handlingSignal = false;
  const { killAllActiveChildren } = await import('./runners/base.mjs');
  const onSignal = (sig) => {
    if (handlingSignal) return;
    handlingSignal = true;
    abortController.abort(new Error(`Received ${sig}`));
    Promise.resolve(killAllActiveChildren()).finally(() => {
      process.stdout.write(
        `${JSON.stringify({ ok: false, errorCode: 'aborted', error: `Drive upload cancelled (${sig}).` })}\n`,
      );
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const res = await uploadColabFileDirectToDrive(cliManager, {
      session,
      remotePath,
      filename: String(args.name || '').trim(),
      folderId,
      folderName,
      quotaProject,
      authMode,
      timeoutSec,
      signal: abortController.signal,
    });

    process.stdout.write(`${JSON.stringify(res)}\n`);
    process.exitCode = res.ok ? 0 : 1;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}
