/**
 * Shared standalone CLI engine for compliant Google Colab runtime creation with
 * bounded fallback retry policies (exponential backoff + jitter, >=15s floor,
 * max 5 attempts/tier, max 12 total requests, immediate stop on timeout/auth/abuse).
 *
 * Platform adapters provide thin entry wrappers passing `defaultDataDirs`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CliManager } from './cli-manager.mjs';
import {
  createColabRuntime,
  listColabSessions,
  normalizeColabFallbackPolicy,
} from './colab-ops.mjs';
import { killAllActiveChildren } from './runners/base.mjs';
import { normalizeColabMonitor } from './store.mjs';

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

function parseChainArg(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return trimmed
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((token) => {
      const m = /^([A-Za-z0-9]+)(?::(hm|high-mem|highmem))?$/iu.exec(token);
      if (!m) return null;
      return { accelerator: m[1].toUpperCase(), highMem: Boolean(m[2]) };
    })
    .filter(Boolean);
}

export async function runColabCreateCli({
  argv = process.argv.slice(2),
  defaultDataDirs = [],
  _createRuntimeFn = createColabRuntime,
  _listSessionsFn = listColabSessions,
} = {}) {
  const args = parseArgs(argv);
  if (argv.includes('--help') || argv.includes('-h') || args.help === 'true') {
    process.stdout.write(
      'Usage: colab-create-runtime.mjs [--preset <id>] [--data-dir <dir>] [--session <name>] [--accelerator <CPU|T4|L4|A100|H100|V5E1|V6E1>] [--high-mem] [--auto-fallback] [--fallback-chain <spec>] [--auth-mode <oauth2|adc>]\n',
    );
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

  const presetId = String(args.preset || '').trim();
  let preset = null;
  if (presetId) {
    preset = (Array.isArray(cm.presets) ? cm.presets : []).find((p) => p && p.id === presetId) || null;
    if (!preset) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, errorCode: 'invalid_input', error: `Colab preset not found: ${presetId}` })}\n`,
      );
      process.exitCode = 1;
      return;
    }
  }

  const session = String(args.session ?? preset?.sessionName ?? '').trim();
  const accelerator = String(args.accelerator ?? preset?.accelerator ?? 'CPU').trim().toUpperCase();
  const highMem = args['high-mem'] !== undefined
    ? args['high-mem'] === 'true' || args['high-mem'] === '1'
    : Boolean(preset?.highMem);
  const autoFallback = args['auto-fallback'] !== undefined
    ? args['auto-fallback'] === 'true' || args['auto-fallback'] === '1'
    : Boolean(preset?.autoFallback);
  const fallbackChain = args['fallback-chain'] !== undefined
    ? parseChainArg(args['fallback-chain'])
    : Array.isArray(preset?.fallbackChain)
      ? preset.fallbackChain
      : [];
  const basePolicy = normalizeColabFallbackPolicy(preset?.fallbackPolicy);
  const fallbackPolicy = normalizeColabFallbackPolicy({
    mode: args['fallback-mode'] ?? basePolicy.mode,
    maxAttempts: args['max-attempts'] !== undefined ? Number(args['max-attempts']) : basePolicy.maxAttempts,
    maxDurationSec: args['max-duration-sec'] !== undefined ? Number(args['max-duration-sec']) : basePolicy.maxDurationSec,
    retryIntervalSec: args['retry-interval-sec'] !== undefined ? Number(args['retry-interval-sec']) : basePolicy.retryIntervalSec,
  });

  const reuseExisting =
    args['reuse-existing'] !== undefined
      ? args['reuse-existing'] !== 'false' && args['reuse-existing'] !== '0'
      : Boolean(preset && preset.lifecycle !== 'ephemeral' && session);

  const abortController = new AbortController();
  let handlingSignal = false;
  const onSignal = (sig) => {
    if (handlingSignal) return;
    handlingSignal = true;
    abortController.abort(new Error(`Received ${sig}`));
    Promise.resolve(killAllActiveChildren()).finally(() => {
      process.stdout.write(
        `${JSON.stringify({ ok: false, errorCode: 'aborted', error: `Runtime creation cancelled (${sig}).` })}\n`,
      );
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    if (reuseExisting && session) {
      const listed = await _listSessionsFn(cliManager, { authMode, signal: abortController.signal });
      if (listed?.ok && Array.isArray(listed.sessions)) {
        const match = listed.sessions.find((s) => s && !s.isOrphan && s.name === session);
        if (match) {
          process.stdout.write(
            `${JSON.stringify({
              ok: true,
              reusedExisting: true,
              session: match.name,
              selectedAccelerator: match.hardware || '',
              fellBack: false,
              totalRequests: 0,
              attempts: [],
              message: `Reusing active Colab session: ${match.name}`,
            })}\n`,
          );
          process.exitCode = 0;
          return;
        }
      }
    }

    const res = await _createRuntimeFn(cliManager, {
      session,
      accelerator,
      highMem,
      autoFallback,
      fallbackChain,
      fallbackPolicy,
      authMode,
      signal: abortController.signal,
    });

    process.stdout.write(`${JSON.stringify(res)}\n`);
    process.exitCode = res.ok ? 0 : 1;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}
