/**
 * Operational wrappers around the unmodified official `google-colab-cli`.
 *
 * Security & compliance:
 * - Zero Google OAuth tokens or client secrets are read, stored, or refreshed here.
 * - Global `--auth adc` ALWAYS precedes the subcommand per `google-colab-cli`.
 * - Every command closes stdin immediately (EOF) after optional code input so
 *   unauthenticated runs fail fast instead of hanging on interactive prompts.
 * - Strict input validation blocks leading-dash flag injection, path traversal,
 *   and accidental deletion of `/content`.
 */

import { tmpdir } from 'node:os';

import { redactSecrets, safeShortMessage } from './redactor.mjs';
import { buildIsolatedRunnerEnv, runChildProcess } from './runners/base.mjs';

export const COLAB_GPU_ACCELERATORS = new Set(['T4', 'L4', 'G4', 'A100', 'H100']);
export const COLAB_TPU_ACCELERATORS = new Set(['V5E1', 'V6E1']);
export const COLAB_HIGH_MEM_ACCELERATORS = new Set(['CPU', 'T4', 'A100']);
export const COLAB_MAX_CODE_CHARS = 64 * 1024;

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/gu;
const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/u;
const STOP_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const SESSION_LINE_RE =
  /^\[([^\]]+)\]\s+(\S+)\s*\|\s*Hardware:\s*([^|]+?)\s*\|\s*Shape:\s*([^|]+?)\s*\|\s*Variant:\s*([^|]+?)(?:\s*\|\s*Status:\s*(.+?))?\s*$/u;

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_ESCAPE_RE, '');
}

function classifyColabError(stdout, stderr, res, secrets = []) {
  const cleanOut = stripAnsi(stdout);
  const cleanErr = stripAnsi(stderr);
  const combined = `${cleanOut}\n${cleanErr}`.trim();
  const safeSecrets = Array.isArray(secrets) ? secrets : [];

  if (res?.aborted) {
    return { errorCode: 'aborted', error: 'Execution cancelled.' };
  }
  if (res?.timedOut) {
    return { errorCode: 'timeout', error: 'Timed out waiting for Google Colab CLI.' };
  }
  if (
    /Enter the authorization code|To authorize colab-cli|EOFError|EOF when reading a line|No valid default credentials found|gcloud auth application-default login/iu.test(
      combined,
    )
  ) {
    return {
      errorCode: 'not_logged_in',
      error: 'Google Colab CLI is not signed in. Please run `colab usage` in a terminal to authorize.',
    };
  }
  if (/invalid_grant|\b401\b|\b403\b|Unauthenticated|Unauthorized|Token has been expired or revoked/iu.test(combined)) {
    return {
      errorCode: 'auth_failed',
      error: 'Google Colab authorization expired or failed. Please sign in again.',
    };
  }
  if (/keyring.*locked|NoKeyringError|No recommended backend was available|SecretService|KeyringLocked|DBusException|keyring\.errors|Could not read the OAuth token from the OS keyring/iu.test(combined)) {
    return {
      errorCode: 'keyring_error',
      error: 'Unable to access OS keyring for Google Colab credentials.',
    };
  }
  const snippet = combined
    ? safeShortMessage(redactSecrets(combined, safeSecrets), safeSecrets, 260)
    : res?.error
      ? safeShortMessage(redactSecrets(res.error, safeSecrets), safeSecrets, 260)
      : 'Google Colab CLI command failed.';
  return { errorCode: 'query_failed', error: snippet };
}

export function validateColabSessionName(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: false, value: '', error: 'Session name is required.' };
  if (!SESSION_NAME_RE.test(s)) {
    return {
      ok: false,
      value: '',
      error: 'Session name must start with a letter or digit and contain only letters, digits, "_", ".", or "-" (max 40 chars).',
    };
  }
  return { ok: true, value: s, error: '' };
}

export function validateColabStopTarget(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: false, value: '', error: 'Session name or endpoint is required.' };
  if (!STOP_TARGET_RE.test(s)) {
    return { ok: false, value: '', error: 'Invalid session name or endpoint.' };
  }
  return { ok: true, value: s, error: '' };
}

export function validateColabRemotePath(rawPath, { forDelete = false } = {}) {
  const raw = rawPath === undefined || rawPath === null ? '' : String(rawPath);
  const s = raw.trim();
  if (s.length > 512) return { ok: false, value: '', error: 'Remote path is too long (max 512 chars).' };
  if (/[\0\r\n]/u.test(s)) return { ok: false, value: '', error: 'Remote path contains invalid control characters.' };
  if (s.startsWith('-')) return { ok: false, value: '', error: 'Remote path must not start with "-".' };
  const normalized = s.replace(/\\/gu, '/');
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    return { ok: false, value: '', error: 'Remote path must not contain "..".' };
  }
  if (forDelete) {
    const stripped = normalized.replace(/\/+$/u, '');
    if (!stripped || stripped === '/' || stripped === 'content' || stripped === '/content') {
      return { ok: false, value: '', error: 'Refusing to delete root or /content directory.' };
    }
  }
  return { ok: true, value: s || '/content', error: '' };
}

export function parseColabSessionsOutput(stdout = '', stderr = '') {
  const cleanOut = stripAnsi(stdout);
  const cleanErr = stripAnsi(stderr);
  const sessions = [];
  const lines = cleanOut.split(/\r?\n/u);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = SESSION_LINE_RE.exec(line);
    if (!m) continue;
    const name = m[1].trim();
    const endpoint = m[2].trim();
    sessions.push({
      name,
      endpoint,
      hardware: m[3].trim(),
      shape: m[4].trim(),
      variant: m[5].trim(),
      status: m[6] ? m[6].trim() : '',
      isOrphan: name === '?',
    });
  }
  const combined = `${cleanOut}\n${cleanErr}`;
  const isEmpty = /No active sessions found on server|No active sessions\./iu.test(combined);
  return {
    sessions,
    matchedEmpty: isEmpty && sessions.length === 0,
  };
}

export function parseColabWhoamiOutput(stdout = '') {
  const cleanOut = stripAnsi(stdout);
  const emailMatch = /^\s*Email:\s*(\S+)\s*$/imu.exec(cleanOut);
  const providerMatch = /^\s*(?:Auth\s+)?Provider:\s*(.+?)\s*$/imu.exec(cleanOut);
  const rawEmail = emailMatch ? emailMatch[1].trim() : '';
  const email = rawEmail && !/^<|\(missing\)|^none$/iu.test(rawEmail) && rawEmail.includes('@') ? rawEmail : '';
  const provider = providerMatch ? providerMatch[1].trim() : '';
  if (!email && !provider) return { ok: false, email: '', provider: '' };
  return { ok: true, email, provider };
}

function joinRemotePath(basePath, name) {
  const cleanBase = String(basePath || '/content').trim().replace(/\/+$/u, '') || '/content';
  const cleanName = String(name || '').replace(/\/+$/u, '').replace(/^\/+/u, '');
  if (!cleanName) return cleanBase;
  return `${cleanBase}/${cleanName}`;
}

export function parseColabLsOutput(stdout = '', currentPath = '/content') {
  const cleanOut = stripAnsi(stdout);
  const entries = [];
  for (const rawLine of cleanOut.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('[colab]')) continue;
    const isDir = line.endsWith('/');
    const name = isDir ? line.slice(0, -1) : line;
    if (!name) continue;
    entries.push({
      name,
      isDir,
      path: joinRemotePath(currentPath, name),
    });
  }
  return entries;
}

export async function runColabCliCommand(
  cliManager,
  {
    subArgs = [],
    authMode = 'oauth2',
    stdinText = '',
    timeoutMs = 20_000,
    maxOutputBytes = 256 * 1024,
    signal = null,
    secrets = [],
  } = {},
) {
  const mode = authMode === 'adc' ? 'adc' : 'oauth2';
  const safeSecrets = Array.isArray(secrets) ? secrets : [];
  const located = cliManager ? await cliManager.resolveExecutable('colab') : null;
  if (!located?.executable) {
    return {
      ok: false,
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      aborted: false,
      durationMs: 0,
      authMode: mode,
      errorCode: 'cli_missing',
      error: 'Google Colab CLI (colab) is not installed.',
    };
  }

  // Global `--auth` option must precede the subcommand in google-colab-cli.
  const args = mode === 'adc' ? ['--auth', 'adc', ...subArgs] : [...subArgs];
  const env = buildIsolatedRunnerEnv({
    NO_COLOR: '1',
    TERM: 'dumb',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  });

  const res = await runChildProcess({
    executable: located.executable,
    args,
    cwd: tmpdir(),
    env,
    stdinText,
    timeoutMs,
    maxOutputBytes,
    signal,
    secrets: safeSecrets,
  });

  if (res.ok && !res.timedOut && !res.aborted) {
    return {
      ok: true,
      stdout: stripAnsi(res.stdout || ''),
      stderr: stripAnsi(res.stderr || ''),
      exitCode: res.exitCode ?? 0,
      timedOut: false,
      aborted: false,
      durationMs: res.durationMs || 0,
      authMode: mode,
      errorCode: '',
      error: '',
    };
  }

  const cls = classifyColabError(res.stdout, res.stderr, res, safeSecrets);
  return {
    ok: false,
    stdout: stripAnsi(res.stdout || ''),
    stderr: stripAnsi(res.stderr || ''),
    exitCode: res.exitCode ?? null,
    timedOut: Boolean(res.timedOut),
    aborted: Boolean(res.aborted),
    durationMs: res.durationMs || 0,
    authMode: mode,
    errorCode: cls.errorCode,
    error: cls.error,
  };
}

export async function listColabSessions(cliManager, { authMode = 'oauth2', timeoutMs = 20_000, secrets = [] } = {}) {
  const res = await runColabCliCommand(cliManager, {
    subArgs: ['sessions'],
    authMode,
    timeoutMs,
    secrets,
  });
  if (!res.ok) {
    return { ok: false, sessions: [], errorCode: res.errorCode, error: res.error };
  }
  const parsed = parseColabSessionsOutput(res.stdout, res.stderr);
  return { ok: true, sessions: parsed.sessions, errorCode: '', error: '' };
}

export async function getColabWhoami(cliManager, { authMode = 'oauth2', timeoutMs = 15_000, secrets = [] } = {}) {
  const res = await runColabCliCommand(cliManager, {
    subArgs: ['whoami'],
    authMode,
    timeoutMs,
    secrets,
  });
  if (!res.ok) {
    return { ok: false, email: '', provider: '', errorCode: res.errorCode, error: res.error };
  }
  const parsed = parseColabWhoamiOutput(res.stdout);
  if (!parsed.ok) {
    return { ok: false, email: '', provider: '', errorCode: 'query_failed', error: 'Could not read account info.' };
  }
  return { ok: true, email: parsed.email, provider: parsed.provider, errorCode: '', error: '' };
}

const NON_FALLBACK_ERROR_CODES = new Set([
  'cli_missing',
  'not_logged_in',
  'auth_failed',
  'keyring_error',
  'invalid_input',
  'timeout',
  'aborted',
]);

export function isColabCapacityUnavailableError(res) {
  if (!res || res.ok || res.aborted || res.timedOut) return false;
  if (NON_FALLBACK_ERROR_CODES.has(String(res.errorCode || ''))) return false;
  const combined = `${stripAnsi(res.error || '')}\n${stripAnsi(res.stdout || '')}\n${stripAnsi(res.stderr || '')}`;
  return /Allocation refused|precondition failed|temporary usage or capacity|Backend rejected accelerator|no quota or entitlement for this accelerator|capacity for this runtime may be temporarily unavailable|try another accelerator|RESOURCE_EXHAUSTED|no available\s+(?:gpu|tpu|accelerator|backend)/iu.test(
    combined,
  );
}

function buildCreateTierList(primaryAcc, primaryHighMem, autoFallback, fallbackChain) {
  const isValid = (a) => a === 'CPU' || COLAB_GPU_ACCELERATORS.has(a) || COLAB_TPU_ACCELERATORS.has(a);
  const tiers = [{ accelerator: primaryAcc, highMem: Boolean(primaryHighMem && COLAB_HIGH_MEM_ACCELERATORS.has(primaryAcc)) }];
  const seen = new Set([`${tiers[0].accelerator}:${tiers[0].highMem ? '1' : '0'}`]);
  if (autoFallback && Array.isArray(fallbackChain)) {
    for (const item of fallbackChain) {
      if (tiers.length >= 7) break; // primary + up to 6 fallback tiers
      const rawAcc = typeof item === 'string' ? item : item?.accelerator;
      const rawHigh = typeof item === 'string' ? false : Boolean(item?.highMem);
      const acc = String(rawAcc || '').trim().toUpperCase();
      if (!isValid(acc)) continue;
      const highMem = Boolean(rawHigh && COLAB_HIGH_MEM_ACCELERATORS.has(acc));
      const key = `${acc}:${highMem ? '1' : '0'}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tiers.push({ accelerator: acc, highMem });
    }
  }
  return tiers;
}

export async function createColabRuntime(
  cliManager,
  {
    session = '',
    accelerator = 'CPU',
    highMem = false,
    autoFallback = false,
    fallbackChain = [],
    authMode = 'oauth2',
    timeoutMs = 90_000,
    secrets = [],
  } = {},
) {
  const acc = String(accelerator || 'CPU').trim().toUpperCase();
  if (acc !== 'CPU' && !COLAB_GPU_ACCELERATORS.has(acc) && !COLAB_TPU_ACCELERATORS.has(acc)) {
    return {
      ok: false,
      message: '',
      selectedAccelerator: '',
      selectedHighMem: false,
      fellBack: false,
      attempts: [],
      errorCode: 'invalid_input',
      error: `Unsupported accelerator: ${acc}`,
    };
  }
  const trimmedSession = String(session || '').trim();
  let safeSession = '';
  if (trimmedSession) {
    const check = validateColabSessionName(trimmedSession);
    if (!check.ok) {
      return {
        ok: false,
        message: '',
        selectedAccelerator: '',
        selectedHighMem: false,
        fellBack: false,
        attempts: [],
        errorCode: 'invalid_input',
        error: check.error,
      };
    }
    safeSession = check.value;
  }

  const tiers = buildCreateTierList(acc, highMem, Boolean(autoFallback), fallbackChain);
  const attempts = [];
  for (let i = 0; i < tiers.length; i++) {
    const tier = tiers[i];
    const subArgs = ['new'];
    if (safeSession) subArgs.push('-s', safeSession);
    if (COLAB_GPU_ACCELERATORS.has(tier.accelerator)) {
      subArgs.push('--gpu', tier.accelerator);
    } else if (COLAB_TPU_ACCELERATORS.has(tier.accelerator)) {
      subArgs.push('--tpu', tier.accelerator);
    }
    if (tier.highMem) {
      subArgs.push('--high-mem');
    }
    const res = await runColabCliCommand(cliManager, {
      subArgs,
      authMode,
      timeoutMs,
      secrets,
    });
    attempts.push({
      accelerator: tier.accelerator,
      highMem: tier.highMem,
      ok: res.ok,
      errorCode: res.errorCode,
      error: res.error,
    });
    if (res.ok) {
      return {
        ok: true,
        message: res.stdout.trim() || 'Runtime created.',
        selectedAccelerator: tier.accelerator,
        selectedHighMem: tier.highMem,
        fellBack: i > 0,
        attempts,
        errorCode: '',
        error: '',
      };
    }
    const canFallback = Boolean(autoFallback) && i + 1 < tiers.length && isColabCapacityUnavailableError(res);
    if (!canFallback) {
      return {
        ok: false,
        message: '',
        selectedAccelerator: '',
        selectedHighMem: false,
        fellBack: false,
        attempts,
        errorCode: res.errorCode,
        error: res.error,
      };
    }
  }
  const last = attempts[attempts.length - 1];
  return {
    ok: false,
    message: '',
    selectedAccelerator: '',
    selectedHighMem: false,
    fellBack: false,
    attempts,
    errorCode: last?.errorCode || 'query_failed',
    error: last?.error || 'Failed to create Colab runtime.',
  };
}

export async function stopColabRuntime(
  cliManager,
  { target = '', all = false, authMode = 'oauth2', timeoutMs = 30_000, secrets = [] } = {},
) {
  let subArgs;
  if (all) {
    subArgs = ['stop', '--all'];
  } else {
    const check = validateColabStopTarget(target);
    if (!check.ok) return { ok: false, errorCode: 'invalid_input', error: check.error };
    subArgs = ['stop', '-s', check.value];
  }
  const res = await runColabCliCommand(cliManager, {
    subArgs,
    authMode,
    timeoutMs,
    secrets,
  });
  return {
    ok: res.ok,
    message: res.ok ? res.stdout.trim() || 'Runtime stopped.' : '',
    errorCode: res.errorCode,
    error: res.error,
  };
}

export async function restartColabKernel(
  cliManager,
  { session = '', authMode = 'oauth2', timeoutMs = 30_000, secrets = [] } = {},
) {
  const check = validateColabSessionName(session);
  if (!check.ok) return { ok: false, errorCode: 'invalid_input', error: check.error };
  const res = await runColabCliCommand(cliManager, {
    subArgs: ['restart-kernel', '-s', check.value],
    authMode,
    timeoutMs,
    secrets,
  });
  return {
    ok: res.ok,
    message: res.ok ? res.stdout.trim() || 'Kernel restarted.' : '',
    errorCode: res.errorCode,
    error: res.error,
  };
}

export function buildColabConnectUrlFromEndpoint(endpoint) {
  const clean = String(endpoint || '').trim();
  if (!clean || !STOP_TARGET_RE.test(clean)) return '';
  const backendPath = `/tun/m/${clean}`;
  const dbu = encodeURIComponent(backendPath);
  return `https://colab.research.google.com/notebooks/empty.ipynb?dbu=${dbu}#datalabBackendUrl=https://colab.research.google.com${backendPath}`;
}

export async function getColabRuntimeUrl(
  cliManager,
  { session = '', endpoint = '', authMode = 'oauth2', timeoutMs = 15_000, secrets = [] } = {},
) {
  const cleanSession = String(session || '').trim();
  if (cleanSession && cleanSession !== '?') {
    const check = validateColabSessionName(cleanSession);
    if (!check.ok) return { ok: false, url: '', errorCode: 'invalid_input', error: check.error };
    const res = await runColabCliCommand(cliManager, {
      subArgs: ['url', '-s', check.value],
      authMode,
      timeoutMs,
      secrets,
    });
    if (!res.ok) return { ok: false, url: '', errorCode: res.errorCode, error: res.error };
    const urlLine = res.stdout
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find((l) => l.startsWith('https://colab.research.google.com/'));
    if (!urlLine) {
      return { ok: false, url: '', errorCode: 'query_failed', error: 'Invalid Colab URL returned by CLI.' };
    }
    return { ok: true, url: urlLine, errorCode: '', error: '' };
  }

  const built = buildColabConnectUrlFromEndpoint(endpoint);
  if (!built) return { ok: false, url: '', errorCode: 'invalid_input', error: 'Session name or endpoint is required.' };
  return { ok: true, url: built, errorCode: '', error: '' };
}

export async function logoutColab(cliManager, { authMode = 'oauth2', timeoutMs = 15_000, secrets = [] } = {}) {
  const res = await runColabCliCommand(cliManager, {
    subArgs: ['logout'],
    authMode,
    timeoutMs,
    secrets,
  });
  return {
    ok: res.ok,
    message: res.ok ? res.stdout.trim() || 'Signed out.' : '',
    errorCode: res.errorCode,
    error: res.error,
  };
}

export async function execColabCode(
  cliManager,
  { session = '', code = '', timeoutSec = 120, authMode = 'oauth2', signal = null, secrets = [] } = {},
) {
  const check = validateColabSessionName(session);
  if (!check.ok) {
    return {
      ok: false,
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      aborted: false,
      durationMs: 0,
      errorCode: 'invalid_input',
      error: check.error,
    };
  }
  const source = String(code ?? '');
  if (!source.trim()) {
    return {
      ok: false,
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      aborted: false,
      durationMs: 0,
      errorCode: 'invalid_input',
      error: 'Code must not be empty.',
    };
  }
  if (source.length > COLAB_MAX_CODE_CHARS) {
    return {
      ok: false,
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      aborted: false,
      durationMs: 0,
      errorCode: 'invalid_input',
      error: `Code exceeds ${COLAB_MAX_CODE_CHARS} characters limit.`,
    };
  }
  const clampedSec = Math.max(10, Math.min(300, Math.round(Number(timeoutSec) || 120)));
  const res = await runColabCliCommand(cliManager, {
    subArgs: ['exec', '-s', check.value],
    authMode,
    stdinText: source.endsWith('\n') ? source : `${source}\n`,
    timeoutMs: clampedSec * 1000,
    maxOutputBytes: 256 * 1024,
    signal,
    secrets,
  });
  return {
    ok: res.ok,
    stdout: res.stdout,
    stderr: res.stderr,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    aborted: res.aborted,
    durationMs: res.durationMs,
    errorCode: res.errorCode,
    error: res.error,
  };
}

export async function listColabFiles(
  cliManager,
  { session = '', path = '/content', authMode = 'oauth2', timeoutMs = 20_000, secrets = [] } = {},
) {
  const sCheck = validateColabSessionName(session);
  if (!sCheck.ok) return { ok: false, path: '/content', entries: [], errorCode: 'invalid_input', error: sCheck.error };
  const pCheck = validateColabRemotePath(path, { forDelete: false });
  if (!pCheck.ok) return { ok: false, path: '/content', entries: [], errorCode: 'invalid_input', error: pCheck.error };
  const res = await runColabCliCommand(cliManager, {
    subArgs: ['ls', '-s', sCheck.value, pCheck.value],
    authMode,
    timeoutMs,
    secrets,
  });
  if (!res.ok) {
    return { ok: false, path: pCheck.value, entries: [], errorCode: res.errorCode, error: res.error };
  }
  return {
    ok: true,
    path: pCheck.value,
    entries: parseColabLsOutput(res.stdout, pCheck.value),
    errorCode: '',
    error: '',
  };
}

export async function deleteColabFile(
  cliManager,
  { session = '', path = '', authMode = 'oauth2', timeoutMs = 20_000, secrets = [] } = {},
) {
  const sCheck = validateColabSessionName(session);
  if (!sCheck.ok) return { ok: false, errorCode: 'invalid_input', error: sCheck.error };
  const pCheck = validateColabRemotePath(path, { forDelete: true });
  if (!pCheck.ok) return { ok: false, errorCode: 'invalid_input', error: pCheck.error };
  const res = await runColabCliCommand(cliManager, {
    subArgs: ['rm', '-s', sCheck.value, pCheck.value],
    authMode,
    timeoutMs,
    secrets,
  });
  return {
    ok: res.ok,
    message: res.ok ? res.stdout.trim() || `Deleted ${pCheck.value}` : '',
    errorCode: res.errorCode,
    error: res.error,
  };
}

export const LARGE_WEIGHT_SINGLE_FILE_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const LARGE_WEIGHT_TOTAL_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB

export async function inspectColabRuntimeBeforeStop(
  cliManager,
  { session = '', authMode = 'oauth2', timeoutMs = 15_000, secrets = [] } = {},
) {
  const sCheck = validateColabSessionName(session);
  if (!sCheck.ok) {
    return {
      ok: false,
      session: String(session || '').trim(),
      hasLargeWeights: false,
      localModelBytes: 0,
      largeWeightCount: 0,
      largeWeightSample: [],
      recentOutputs: [],
      totalContentBytes: 0,
      errorCode: 'invalid_input',
      error: sCheck.error,
    };
  }
  const pyCode = [
    'import json, os, time',
    'WEIGHT_EXTS = {".safetensors", ".gguf", ".ckpt", ".pt", ".pth", ".bin", ".onnx", ".engine"}',
    'MEDIA_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".wav", ".mp3", ".flac", ".png", ".jpg", ".jpeg", ".webp"}',
    'SINGLE_THRESH = 1024 * 1024 * 1024',
    'TOTAL_THRESH = 5 * 1024 * 1024 * 1024',
    'MAX_ENTRIES = 4000',
    'SKIP_DIRS = {"/content/drive", "/content/sample_data"}',
    'now = time.time()',
    'visited = 0',
    'total_content_bytes = 0',
    'local_model_bytes = 0',
    'large_count = 0',
    'large_sample = []',
    'recent_outputs = []',
    'roots = ["/content", os.path.expanduser("~/.cache/huggingface")]',
    'for root in roots:',
    '    if not os.path.isdir(root) or visited >= MAX_ENTRIES:',
    '        continue',
    '    is_content = root == "/content"',
    '    for dirpath, dirnames, filenames in os.walk(root):',
    '        if visited >= MAX_ENTRIES:',
    '            break',
    '        if is_content:',
    '            dirnames[:] = [d for d in dirnames if os.path.join(dirpath, d) not in SKIP_DIRS]',
    '        for fn in filenames:',
    '            if visited >= MAX_ENTRIES:',
    '                break',
    '            visited += 1',
    '            fp = os.path.join(dirpath, fn)',
    '            try:',
    '                st = os.lstat(fp)',
    '            except OSError:',
    '                continue',
    '            if not os.path.isfile(fp) or os.path.islink(fp):',
    '                continue',
    '            sz = int(st.st_size)',
    '            if is_content:',
    '                total_content_bytes += sz',
    '            ext = os.path.splitext(fn)[1].lower()',
    '            if ext in WEIGHT_EXTS:',
    '                local_model_bytes += sz',
    '                if sz >= SINGLE_THRESH:',
    '                    large_count += 1',
    '                    if len(large_sample) < 5:',
    '                        large_sample.append({"path": fp, "size": sz})',
    '            elif is_content and ext in MEDIA_EXTS and sz > 0 and (now - st.st_mtime) <= 21600:',
    '                if len(recent_outputs) < 10:',
    '                    recent_outputs.append({"path": fp, "size": sz})',
    'has_large = large_count > 0 or local_model_bytes >= TOTAL_THRESH',
    'print("MS_COLAB_INSPECT:" + json.dumps({"hasLargeWeights": has_large, "localModelBytes": local_model_bytes, "largeWeightCount": large_count, "largeWeightSample": large_sample, "recentOutputs": recent_outputs, "totalContentBytes": total_content_bytes}))',
  ].join('\n');

  const res = await execColabCode(cliManager, {
    session: sCheck.value,
    code: pyCode,
    timeoutSec: Math.max(10, Math.min(30, Math.ceil(timeoutMs / 1000))),
    authMode,
    secrets,
  });
  if (!res.ok) {
    return {
      ok: false,
      session: sCheck.value,
      hasLargeWeights: false,
      localModelBytes: 0,
      largeWeightCount: 0,
      largeWeightSample: [],
      recentOutputs: [],
      totalContentBytes: 0,
      errorCode: res.errorCode || 'query_failed',
      error: res.error || 'Failed to inspect runtime before stop.',
    };
  }
  const lines = String(res.stdout || '').split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('MS_COLAB_INSPECT:')) continue;
    try {
      const parsed = JSON.parse(line.slice('MS_COLAB_INSPECT:'.length));
      const localModelBytes = Math.max(0, Number(parsed.localModelBytes) || 0);
      const largeWeightCount = Math.max(0, Math.round(Number(parsed.largeWeightCount) || 0));
      return {
        ok: true,
        session: sCheck.value,
        hasLargeWeights: Boolean(
          parsed.hasLargeWeights || largeWeightCount > 0 || localModelBytes >= LARGE_WEIGHT_TOTAL_BYTES,
        ),
        localModelBytes,
        largeWeightCount,
        largeWeightSample: Array.isArray(parsed.largeWeightSample) ? parsed.largeWeightSample.slice(0, 5) : [],
        recentOutputs: Array.isArray(parsed.recentOutputs) ? parsed.recentOutputs.slice(0, 10) : [],
        totalContentBytes: Math.max(0, Number(parsed.totalContentBytes) || 0),
        errorCode: '',
        error: '',
      };
    } catch {
      break;
    }
  }
  return {
    ok: false,
    session: sCheck.value,
    hasLargeWeights: false,
    localModelBytes: 0,
    largeWeightCount: 0,
    largeWeightSample: [],
    recentOutputs: [],
    totalContentBytes: 0,
    errorCode: 'parse_failed',
    error: 'Could not parse runtime inspection output.',
  };
}

export class ColabIdleTracker {
  constructor() {
    this._state = new Map(); // endpoint -> { idleSinceMs, consecutiveIdleChecks }
  }

  observe(sessions = [], { now = Date.now(), idleWarnMinutes = 15, idleAutoStopMinutes = 0 } = {}) {
    const list = Array.isArray(sessions) ? sessions : [];
    const activeEndpoints = new Set();
    const warnMin = Math.max(0, Number(idleWarnMinutes) || 0);
    const stopMin = Math.max(0, Number(idleAutoStopMinutes) || 0);
    const autoStopTargets = [];

    const enriched = list.map((s) => {
      if (!s || typeof s !== 'object') return s;
      const key = String(s.endpoint || s.name || '').trim();
      if (!key) return { ...s, idleMinutes: 0, idleWarned: false };
      activeEndpoints.add(key);

      const isIdle = /^IDLE\b/iu.test(String(s.status || '').trim());
      if (!isIdle) {
        this._state.delete(key);
        return { ...s, idleMinutes: 0, idleWarned: false };
      }

      const prev = this._state.get(key);
      const entry = prev
        ? { idleSinceMs: prev.idleSinceMs, consecutiveIdleChecks: prev.consecutiveIdleChecks + 1 }
        : { idleSinceMs: now, consecutiveIdleChecks: 1 };
      this._state.set(key, entry);

      const idleMinutes = Math.max(0, Math.floor((now - entry.idleSinceMs) / 60_000));
      const idleWarned = warnMin > 0 && idleMinutes >= warnMin;
      if (stopMin > 0 && idleMinutes >= stopMin && entry.consecutiveIdleChecks >= 2) {
        autoStopTargets.push({
          endpoint: s.endpoint || '',
          name: s.name || '',
          target: s.isOrphan ? s.endpoint : s.name || s.endpoint,
          idleMinutes,
        });
      }
      return { ...s, idleMinutes, idleWarned };
    });

    for (const key of [...this._state.keys()]) {
      if (!activeEndpoints.has(key)) this._state.delete(key);
    }

    return { sessions: enriched, autoStopTargets };
  }

  clearEndpoint(endpoint) {
    const key = String(endpoint || '').trim();
    if (key) this._state.delete(key);
  }

  clearAll() {
    this._state.clear();
  }
}

export const COLAB_SESSIONS_TTL_SEC = 30;
export const COLAB_WHOAMI_TTL_SEC = 300;
export const COLAB_OVERVIEW_BURST_GUARD_SEC = 10;
export const COLAB_LOG_NEG_CACHE_SEC = 60;
export const COLAB_SESSION_META_MAX_AGE_MS = 48 * 3600 * 1000;

const SESSION_CREATED_EVENT_RE = /\[(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\]\s+EVENT:\s*session_created\b/giu;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const MAX_PARALLEL_LOG_LOOKUPS = 5;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function getSessionMetaKey(session) {
  return String(session?.endpoint || session?.name || '').trim();
}

export function parseColabSessionCreatedOutput(stdout = '', { now = Date.now() } = {}) {
  const cleanOut = stripAnsi(stdout);
  let lastTs = null;
  SESSION_CREATED_EVENT_RE.lastIndex = 0;
  for (const m of cleanOut.matchAll(SESSION_CREATED_EVENT_RE)) {
    const ts = Date.parse(`${m[1]}T${m[2]}Z`);
    if (Number.isFinite(ts)) lastTs = ts;
  }
  if (lastTs === null) return { ok: false, startedAtMs: null };
  if (lastTs > now + MAX_CLOCK_SKEW_MS || now - lastTs > COLAB_SESSION_META_MAX_AGE_MS) {
    return { ok: false, startedAtMs: null };
  }
  return { ok: true, startedAtMs: lastTs };
}

export async function getColabSessionCreatedAt(
  cliManager,
  { session = '', authMode = 'oauth2', timeoutMs = 8_000, secrets = [] } = {},
) {
  const check = validateColabSessionName(session);
  if (!check.ok) return { ok: false, startedAtMs: null };
  const res = await runColabCliCommand(cliManager, {
    subArgs: ['log', '-s', check.value, '-t', 'session_created', '-n', '1'],
    authMode,
    timeoutMs,
    secrets,
  });
  if (!res.ok) return { ok: false, startedAtMs: null };
  return parseColabSessionCreatedOutput(res.stdout);
}

export function enrichColabSessionsWithTelemetry(
  sessions = [],
  { colabQuota = null, sessionMeta = {}, now = Date.now() } = {},
) {
  const list = Array.isArray(sessions) ? sessions : [];
  const activeCount = list.length;
  const liveRate =
    colabQuota?.ok && typeof colabQuota.rateHourly === 'number' && Number.isFinite(colabQuota.rateHourly)
      ? Math.max(0, colabQuota.rateHourly)
      : null;

  return list.map((s) => {
    if (!s || typeof s !== 'object') return s;
    const key = getSessionMetaKey(s);
    const meta = key && sessionMeta && Object.hasOwn(sessionMeta, key) ? sessionMeta[key] : null;
    const rawStart = Number(meta?.startedAtMs);
    const startedAtMs = Number.isFinite(rawStart) && rawStart > 0 ? Math.min(rawStart, now) : now;
    const startedAtSource = meta?.startedAtSource === 'cli_log' ? 'cli_log' : 'observed';
    const uptimeSec = Math.max(0, Math.floor((now - startedAtMs) / 1000));

    let rateHourly = null;
    let sharedRateHourly = liveRate;
    let consumedCu = null;
    let consumedCuMode = 'unavailable';

    if (liveRate === 0) {
      rateHourly = 0;
      sharedRateHourly = 0;
      consumedCu = 0;
      consumedCuMode = 'exact_zero';
    } else if (activeCount === 1 && liveRate !== null && liveRate > 0) {
      const elapsedHours = Math.max(0, (now - startedAtMs) / 3_600_000);
      rateHourly = liveRate;
      sharedRateHourly = liveRate;
      consumedCu = round2(elapsedHours * liveRate);
      consumedCuMode = startedAtSource === 'cli_log' ? 'estimated' : 'observed';
    } else if (activeCount > 1 && liveRate !== null && liveRate > 0) {
      rateHourly = null;
      sharedRateHourly = liveRate;
      consumedCu = null;
      consumedCuMode = 'multi_instance_shared';
    }

    return {
      ...s,
      startedAtMs,
      startedAtSource,
      uptimeSec,
      rateHourly,
      sharedRateHourly,
      consumedCu,
      consumedCuMode,
    };
  });
}

export class ColabOverviewCache {
  constructor({
    listSessions,
    getWhoami,
    getSessionCreatedAt,
    initialSnapshot = null,
    onUpdate = null,
  } = {}) {
    this._listSessions = listSessions;
    this._getWhoami = getWhoami;
    this._getSessionCreatedAt = getSessionCreatedAt;
    this._onUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this._sessions = [];
    this._sessionsOk = false;
    this._sessionsError = '';
    this._sessionsErrorCode = '';
    this._sessionsFetchedAtMs = 0;
    this._whoami = null;
    this._whoamiFetchedAtMs = 0;
    this._sessionMeta = new Map();
    this._generation = 0;
    this._inFlight = null;

    if (initialSnapshot && typeof initialSnapshot === 'object') {
      const now = Date.now();
      const fetchedMs =
        Number(initialSnapshot.sessionsFetchedAtMs) ||
        (initialSnapshot.fetchedAt ? Date.parse(initialSnapshot.fetchedAt) : 0) ||
        0;
      if (Array.isArray(initialSnapshot.sessions)) {
        this._sessions = initialSnapshot.sessions.filter((s) => s && typeof s === 'object');
      }
      this._sessionsOk = Boolean(initialSnapshot.sessionsOk);
      this._sessionsFetchedAtMs = fetchedMs > 0 ? fetchedMs : 0;
      if (initialSnapshot.whoami && typeof initialSnapshot.whoami === 'object') {
        this._whoami = initialSnapshot.whoami;
        const wMs = Number(initialSnapshot.whoamiFetchedAtMs) || fetchedMs || 0;
        this._whoamiFetchedAtMs = wMs > 0 ? wMs : 0;
      }
      if (initialSnapshot.sessionMeta && typeof initialSnapshot.sessionMeta === 'object') {
        for (const [k, v] of Object.entries(initialSnapshot.sessionMeta)) {
          if (!k || !v || typeof v !== 'object') continue;
          const startedAtMs = Number(v.startedAtMs);
          if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) continue;
          if (now - startedAtMs > COLAB_SESSION_META_MAX_AGE_MS) continue;
          this._sessionMeta.set(k, {
            startedAtMs,
            startedAtSource: v.startedAtSource === 'cli_log' ? 'cli_log' : 'observed',
            lastLogAttemptMs: Math.max(0, Number(v.lastLogAttemptMs) || 0),
          });
        }
      }
    }
  }

  _metaObject() {
    const out = {};
    for (const [k, v] of this._sessionMeta.entries()) {
      out[k] = {
        startedAtMs: v.startedAtMs,
        startedAtSource: v.startedAtSource,
        lastLogAttemptMs: v.lastLogAttemptMs,
      };
    }
    return out;
  }

  _notifyPersist(now = Date.now()) {
    if (!this._onUpdate) return;
    try {
      const payload = {
        fetchedAt: new Date(this._sessionsFetchedAtMs || now).toISOString(),
        sessionsFetchedAtMs: this._sessionsFetchedAtMs,
        sessions: this._sessions,
        sessionsOk: this._sessionsOk,
        whoami: this._whoami,
        whoamiFetchedAtMs: this._whoamiFetchedAtMs,
        sessionMeta: this._metaObject(),
      };
      Promise.resolve(this._onUpdate(payload)).catch(() => {});
    } catch {
      // Never let a persistence error break overview refreshes
    }
  }

  _notifyClear() {
    if (!this._onUpdate) return;
    try {
      Promise.resolve(this._onUpdate(null)).catch(() => {});
    } catch {
      // ignore
    }
  }

  getDisplaySnapshot({ colabQuota = null, now = Date.now() } = {}) {
    return {
      ok: this._sessionsOk,
      fetchedAt: this._sessionsFetchedAtMs > 0 ? new Date(this._sessionsFetchedAtMs).toISOString() : '',
      sessions: enrichColabSessionsWithTelemetry(this._sessions, {
        colabQuota,
        sessionMeta: this._metaObject(),
        now,
      }),
      whoami: this._whoami,
    };
  }

  recomputeWithQuota(sessions, colabQuota, now = Date.now()) {
    const list = Array.isArray(sessions) ? sessions : this._sessions;
    const enriched = enrichColabSessionsWithTelemetry(list, {
      colabQuota,
      sessionMeta: this._metaObject(),
      now,
    });
    this._sessions = enriched;
    this._notifyPersist(now);
    return enriched;
  }

  invalidateSessions() {
    this._generation++;
    this._inFlight = null;
    this._sessionsFetchedAtMs = 0;
  }

  clearAll() {
    this._generation++;
    this._inFlight = null;
    this._sessions = [];
    this._sessionsOk = false;
    this._sessionsError = '';
    this._sessionsErrorCode = '';
    this._sessionsFetchedAtMs = 0;
    this._whoami = null;
    this._whoamiFetchedAtMs = 0;
    this._sessionMeta.clear();
    this._notifyClear();
  }

  async getOverview({ forceRefresh = false, bypassBurstGuard = false, colabQuota = null, now = Date.now() } = {}) {
    const sessionsAgeMs = this._sessionsFetchedAtMs > 0 ? now - this._sessionsFetchedAtMs : Infinity;
    const whoamiAgeMs = this._whoamiFetchedAtMs > 0 ? now - this._whoamiFetchedAtMs : Infinity;
    const sessionsValid = this._sessionsOk && this._sessionsFetchedAtMs > 0;
    const reuseSessions =
      sessionsValid &&
      ((!forceRefresh && sessionsAgeMs >= 0 && sessionsAgeMs < COLAB_SESSIONS_TTL_SEC * 1000) ||
        (forceRefresh && !bypassBurstGuard && sessionsAgeMs >= 0 && sessionsAgeMs < COLAB_OVERVIEW_BURST_GUARD_SEC * 1000));
    const reuseWhoami =
      Boolean(this._whoami?.ok) &&
      whoamiAgeMs >= 0 &&
      whoamiAgeMs < COLAB_WHOAMI_TTL_SEC * 1000 &&
      !(forceRefresh && bypassBurstGuard);

    if (reuseSessions && reuseWhoami) {
      const enriched = enrichColabSessionsWithTelemetry(this._sessions, {
        colabQuota,
        sessionMeta: this._metaObject(),
        now,
      });
      this._sessions = enriched;
      return {
        sessions: enriched,
        sessionsOk: true,
        sessionsError: '',
        sessionsErrorCode: '',
        whoami: this._whoami,
        sessionsFromCache: true,
        whoamiFromCache: true,
      };
    }

    if (forceRefresh && bypassBurstGuard) {
      this._generation++;
      this._inFlight = null;
    } else if (this._inFlight) {
      return this._inFlight;
    }

    const gen = this._generation;
    const promise = (async () => {
      try {
        const [sessionsRes, whoamiRes] = await Promise.all([
          reuseSessions
            ? Promise.resolve({ ok: true, sessions: this._sessions, error: '', errorCode: '' })
            : Promise.resolve().then(() => this._listSessions()),
          reuseWhoami
            ? Promise.resolve(this._whoami)
            : Promise.resolve().then(() => this._getWhoami()),
        ]);

        if (gen !== this._generation) {
          return {
            sessions: [],
            sessionsOk: false,
            sessionsError: '',
            sessionsErrorCode: '',
            whoami: null,
            sessionsFromCache: false,
            whoamiFromCache: false,
          };
        }

        const isAuthFailure = (code) => code === 'not_logged_in' || code === 'auth_failed';
        if (isAuthFailure(sessionsRes?.errorCode) || isAuthFailure(whoamiRes?.errorCode)) {
          this._sessions = [];
          this._sessionsOk = false;
          this._sessionsError = sessionsRes?.error || whoamiRes?.error || '';
          this._sessionsErrorCode = sessionsRes?.errorCode || whoamiRes?.errorCode || '';
          this._sessionsFetchedAtMs = 0;
          this._whoami = null;
          this._whoamiFetchedAtMs = 0;
          this._sessionMeta.clear();
          this._notifyClear();
          return {
            sessions: [],
            sessionsOk: false,
            sessionsError: this._sessionsError,
            sessionsErrorCode: this._sessionsErrorCode,
            whoami: whoamiRes?.errorCode ? whoamiRes : null,
            sessionsFromCache: false,
            whoamiFromCache: false,
          };
        }

        if (!reuseWhoami && whoamiRes) {
          this._whoami = whoamiRes;
          if (whoamiRes.ok) this._whoamiFetchedAtMs = now;
        }

        if (!reuseSessions) {
          if (sessionsRes?.ok) {
            this._sessionsOk = true;
            this._sessionsError = '';
            this._sessionsErrorCode = '';
            this._sessionsFetchedAtMs = now;
            const list = Array.isArray(sessionsRes.sessions) ? sessionsRes.sessions : [];
            const activeKeys = new Set();
            const pendingLookups = [];

            for (const s of list) {
              if (!s || typeof s !== 'object') continue;
              const key = getSessionMetaKey(s);
              if (!key) continue;
              activeKeys.add(key);
              const existing = this._sessionMeta.get(key) || null;
              if (s.isOrphan || !s.name) {
                if (!existing) {
                  this._sessionMeta.set(key, {
                    startedAtMs: now,
                    startedAtSource: 'observed',
                    lastLogAttemptMs: 0,
                  });
                }
                continue;
              }
              if (existing?.startedAtSource === 'cli_log') continue;
              if (!existing) {
                this._sessionMeta.set(key, {
                  startedAtMs: now,
                  startedAtSource: 'observed',
                  lastLogAttemptMs: 0,
                });
              }
              const lastTry = existing?.lastLogAttemptMs || 0;
              if (this._getSessionCreatedAt && now - lastTry >= COLAB_LOG_NEG_CACHE_SEC * 1000) {
                pendingLookups.push({ key, name: s.name });
              }
            }

            // Prune dead endpoints only after an authoritative fresh session list.
            for (const key of [...this._sessionMeta.keys()]) {
              if (!activeKeys.has(key)) this._sessionMeta.delete(key);
            }

            if (pendingLookups.length > 0) {
              const batch = pendingLookups.slice(0, MAX_PARALLEL_LOG_LOOKUPS);
              const results = await Promise.allSettled(
                batch.map((item) => Promise.resolve().then(() => this._getSessionCreatedAt(item.name))),
              );
              if (gen !== this._generation) {
                return {
                  sessions: [],
                  sessionsOk: false,
                  sessionsError: '',
                  sessionsErrorCode: '',
                  whoami: null,
                  sessionsFromCache: false,
                  whoamiFromCache: false,
                };
              }
              for (let i = 0; i < batch.length; i++) {
                const { key } = batch[i];
                const cur = this._sessionMeta.get(key) || {
                  startedAtMs: now,
                  startedAtSource: 'observed',
                  lastLogAttemptMs: 0,
                };
                const r = results[i];
                if (r.status === 'fulfilled' && r.value?.ok && Number.isFinite(r.value.startedAtMs)) {
                  this._sessionMeta.set(key, {
                    startedAtMs: r.value.startedAtMs,
                    startedAtSource: 'cli_log',
                    lastLogAttemptMs: now,
                  });
                } else {
                  this._sessionMeta.set(key, {
                    ...cur,
                    lastLogAttemptMs: now,
                  });
                }
              }
            }

            this._sessions = enrichColabSessionsWithTelemetry(list, {
              colabQuota,
              sessionMeta: this._metaObject(),
              now,
            });
            this._notifyPersist(now);
          } else {
            this._sessionsError = sessionsRes?.error || '';
            this._sessionsErrorCode = sessionsRes?.errorCode || '';
            if (!this._sessionsOk) {
              this._sessions = [];
            } else {
              this._sessions = enrichColabSessionsWithTelemetry(this._sessions, {
                colabQuota,
                sessionMeta: this._metaObject(),
                now,
              });
            }
          }
        } else {
          this._sessions = enrichColabSessionsWithTelemetry(this._sessions, {
            colabQuota,
            sessionMeta: this._metaObject(),
            now,
          });
          if (!reuseWhoami && this._whoami?.ok) {
            this._notifyPersist(now);
          }
        }

        return {
          sessions: this._sessions,
          sessionsOk: reuseSessions ? true : Boolean(sessionsRes?.ok),
          sessionsError: reuseSessions ? '' : sessionsRes?.error || '',
          sessionsErrorCode: reuseSessions ? '' : sessionsRes?.errorCode || '',
          whoami: this._whoami,
          sessionsFromCache: reuseSessions,
          whoamiFromCache: reuseWhoami,
        };
      } finally {
        if (this._inFlight === promise) {
          this._inFlight = null;
        }
      }
    })();

    this._inFlight = promise;
    return promise;
  }
}
