/**
 * Safe process execution helper for Windows & POSIX.
 * - Uses spawn without shell (except explicit .cmd fallback when no underlying .js/.exe exists)
 * - Always sets windowsHide: true
 * - Applies streaming Delta Secret Redactor to stdout/stderr
 * - Kills full process tree on abort/timeout (taskkill /T /F on Windows)
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { createDeltaRedactor } from '../redactor.mjs';

const execFileAsync = promisify(execFile);

const STRIPPED_THIRD_PARTY_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'DEEPSEEK_MODEL',
  'OPENCODE_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
]);

/**
 * Build a sanitized environment for third-party CLI subprocesses:
 * strips Antigravity/Codeium host internal tokens and unrelated cross-provider keys
 * before applying only the credentials intended for this specific runner.
 */
export function buildIsolatedRunnerEnv(overrides = {}, baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    const upper = k.toUpperCase();
    if (upper.startsWith('ANTIGRAVITY_') || upper.startsWith('CODEIUM_')) continue;
    if (STRIPPED_THIRD_PARTY_ENV_KEYS.has(upper)) continue;
    clean[k] = v;
  }
  return {
    ...clean,
    ...overrides,
  };
}

const STRIPPED_AGY_PARENT_ENV_KEYS = new Set([
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_SOURCE_METADATA',
]);

/**
 * Build a sanitized environment for official Antigravity CLI (`agy`) child runs:
 * strips parent conversation/session IPC tokens and unrelated third-party provider keys
 * while preserving system PATH/HOME/LANG and `agy`'s own CLI auth state.
 */
export function buildAgyIsolatedEnv(overrides = {}, baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    const upper = k.toUpperCase();
    if (STRIPPED_AGY_PARENT_ENV_KEYS.has(upper) || upper.startsWith('CODEIUM_')) continue;
    if (STRIPPED_THIRD_PARTY_ENV_KEYS.has(upper)) continue;
    clean[k] = v;
  }
  return {
    ...clean,
    ...overrides,
  };
}

export async function killProcessTree(pid) {
  if (!pid || !Number.isInteger(pid)) return;
  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      });
      return;
    } catch {
      // process may already have exited
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
    return;
  }

  // POSIX (macOS / Linux): kill the entire detached process group (-pid) first
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }
  await new Promise((r) => setTimeout(r, 350));
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // process group already exited
    }
  }
}

/**
 * Spawn an executable directly (or via node.exe for .js entrypoints) with timeout,
 * AbortSignal, stdin piping, and streaming secret redaction.
 */
export function runChildProcess({
  executable,
  args = [],
  cwd,
  env = process.env,
  stdinText = null,
  timeoutMs = 300_000,
  signal = null,
  secrets = [],
  onProgress = null,
  maxOutputBytes = 4 * 1024 * 1024,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const isJs = /\.(?:m?js|cjs)$/iu.test(executable);
    const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executable);

    let command = executable;
    let spawnArgs = args;
    let verbatim = false;
    const spawnEnv = { ...env };

    const quoteCmdArg = (arg) => {
      const s = String(arg ?? '');
      if (!s) return '""';
      return /[\s"&|<>^()]/u.test(s) ? `"${s.replace(/"/gu, '""')}"` : s;
    };

    if (isJs) {
      command = process.execPath;
      spawnArgs = [executable, ...args];
    } else if (isCmd) {
      // Properly quote .cmd paths containing spaces (e.g., "DeepSeek Harness") for cmd.exe /d /s /c
      command = process.env.ComSpec || 'cmd.exe';
      const inner = [quoteCmdArg(executable), ...args.map(quoteCmdArg)].join(' ');
      spawnArgs = ['/d', '/s', '/c', `"${inner}"`];
      verbatim = true;
    }

    const stdoutRedactor = createDeltaRedactor(secrets);
    const stderrRedactor = createDeltaRedactor(secrets);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    let child;
    try {
      child = spawn(command, spawnArgs, {
        cwd,
        env: spawnEnv,
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        ok: false,
        exitCode: null,
        code: err?.code || 'SPAWN_ERROR',
        stdout: '',
        stderr: '',
        error: err?.message || String(err),
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      stdout += stdoutRedactor.flush();
      stderr += stderrRedactor.flush();
      resolve({
        ...payload,
        stdout,
        stderr,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
      });
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessTree(child.pid);
          }, timeoutMs)
        : null;

    const onAbort = () => {
      aborted = true;
      killProcessTree(child.pid);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout.on('data', (buf) => {
      const safe = stdoutRedactor.write(buf.toString('utf8'));
      if (stdout.length < maxOutputBytes) {
        stdout += safe;
      }
      if (onProgress) onProgress('stdout', safe);
    });

    child.stderr.on('data', (buf) => {
      const safe = stderrRedactor.write(buf.toString('utf8'));
      if (stderr.length < maxOutputBytes) {
        stderr += safe;
      }
      if (onProgress) onProgress('stderr', safe);
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: null,
        code: err?.code || 'PROCESS_ERROR',
        error: err?.message || String(err),
      });
    });

    child.on('close', (exitCode) => {
      finish({
        ok: exitCode === 0 && !timedOut && !aborted,
        exitCode,
        code: timedOut ? 'ETIMEDOUT' : aborted ? 'ABORT_ERR' : null,
        error: timedOut ? 'Process timed out' : aborted ? 'Process aborted by user' : '',
      });
    });

    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.write(String(stdinText), 'utf8');
    }
    child.stdin.end();
  });
}
