/**
 * Google Colab compute-unit quota reader and cache via the unmodified official
 * `google-colab-cli` (`colab usage`).
 *
 * Security & compliance:
 * - Never reads, stores, or refreshes Google OAuth tokens or client secrets.
 * - Always closes stdin immediately (EOF) so an unauthenticated `colab usage`
 *   fails fast instead of blocking on interactive authorization prompts.
 * - Strips third-party LLM credentials and Antigravity tokens from child env.
 */

import { tmpdir } from 'node:os';

import { redactSecrets, safeShortMessage } from './redactor.mjs';
import { buildIsolatedRunnerEnv, runChildProcess } from './runners/base.mjs';

export const DEFAULT_COLAB_QUOTA_TTL_SEC = 120;
export const COLAB_ERROR_RETRY_TTL_SEC = 30;
export const MANUAL_COLAB_BURST_GUARD_SEC = 10;
export const COLAB_CLI_TIMEOUT_MS = 15_000;

const BALANCE_RE = /^\s*Current\s+balance:\s*(-?\d+(?:\.\d+)?)\s+compute\s+units\b/imu;
const RATE_RE = /^\s*Usage\s+rate:\s*(-?\d+(?:\.\d+)?)\s*\/\s*hr\b/imu;
const ASSIGNMENTS_RE = /^\s*Active\s+assignments:\s*(\d+)\b/imu;

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/gu;

const PERSISTENT_AUTH_ERROR_CODES = new Set(['cli_missing', 'not_logged_in', 'auth_failed']);

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_ESCAPE_RE, '');
}

/**
 * Parse official `colab usage` output (stdout / stderr) into a normalized
 * quota snapshot or a structured error classification.
 */
export function parseColabUsageOutput(stdout = '', stderr = '', { secrets = [] } = {}) {
  const cleanOut = stripAnsi(stdout);
  const cleanErr = stripAnsi(stderr);

  const balMatch = BALANCE_RE.exec(cleanOut);
  const rateMatch = RATE_RE.exec(cleanOut);
  const countMatch = ASSIGNMENTS_RE.exec(cleanOut);

  if (balMatch && rateMatch && countMatch) {
    const rawBalance = Number(balMatch[1]);
    const rawRate = Number(rateMatch[1]);
    const rawCount = Number(countMatch[1]);
    if (Number.isFinite(rawBalance) && Number.isFinite(rawRate) && Number.isInteger(rawCount) && rawCount >= 0) {
      const balance = round2(rawBalance);
      const rateHourly = round2(Math.max(0, rawRate));
      const assignmentsCount = rawCount;
      let estimatedHoursRemaining = null;
      if (rateHourly > 0) {
        estimatedHoursRemaining = balance > 0 ? round1(balance / rateHourly) : 0;
      }
      return {
        ok: true,
        balance,
        rateHourly,
        assignmentsCount,
        estimatedHoursRemaining,
        errorCode: '',
        error: '',
      };
    }
  }

  const combined = `${cleanOut}\n${cleanErr}`.trim();
  const safeSecrets = Array.isArray(secrets) ? secrets : [];

  if (
    /Enter the authorization code|To authorize colab-cli|EOFError|EOF when reading a line|No valid default credentials found|gcloud auth application-default login/iu.test(
      combined,
    )
  ) {
    return {
      ok: false,
      errorCode: 'not_logged_in',
      error: 'Google Colab CLI is not signed in. Please run `colab usage` in a terminal to authorize.',
    };
  }

  if (/invalid_grant|\b401\b|\b403\b|Unauthenticated|Unauthorized|Token has been expired or revoked/iu.test(combined)) {
    return {
      ok: false,
      errorCode: 'auth_failed',
      error: 'Google Colab authorization expired or failed. Please sign in again.',
    };
  }

  if (/keyring.*locked|NoKeyringError|No recommended backend was available|SecretService|KeyringLocked|DBusException|keyring\.errors|Could not read the OAuth token from the OS keyring/iu.test(combined)) {
    return {
      ok: false,
      errorCode: 'keyring_error',
      error: 'Unable to access OS keyring for Google Colab credentials.',
    };
  }

  const snippet = combined
    ? safeShortMessage(redactSecrets(combined, safeSecrets), safeSecrets, 200)
    : 'Failed to parse Google Colab usage output.';
  return {
    ok: false,
    errorCode: 'query_failed',
    error: snippet,
  };
}

/**
 * Run unmodified `colab usage` (or `colab --auth adc usage`) with stdin closed
 * immediately so unauthenticated invocations exit cleanly with EOF.
 */
export async function fetchColabUsageFromCli(
  cliManager,
  { authMode = 'oauth2', timeoutMs = COLAB_CLI_TIMEOUT_MS, secrets = [] } = {},
) {
  const mode = authMode === 'adc' ? 'adc' : 'oauth2';
  const fetchedAtMs = Date.now();
  const fetchedAt = new Date(fetchedAtMs).toISOString();
  const safeSecrets = Array.isArray(secrets) ? secrets : [];

  const located = cliManager ? await cliManager.resolveExecutable('colab') : null;
  if (!located?.executable) {
    return {
      ok: false,
      balance: null,
      rateHourly: null,
      assignmentsCount: null,
      estimatedHoursRemaining: null,
      authMode: mode,
      errorCode: 'cli_missing',
      error: 'Google Colab CLI (colab) is not installed.',
      fetchedAt,
      fetchedAtMs,
    };
  }

  // Global `--auth` option must precede the `usage` subcommand in google-colab-cli.
  const args = mode === 'adc' ? ['--auth', 'adc', 'usage'] : ['usage'];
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
    stdinText: '',
    timeoutMs,
    secrets: safeSecrets,
  });

  const parsed = parseColabUsageOutput(res.stdout, res.stderr, { secrets: safeSecrets });
  if (parsed.ok) {
    return {
      ok: true,
      balance: parsed.balance,
      rateHourly: parsed.rateHourly,
      assignmentsCount: parsed.assignmentsCount,
      estimatedHoursRemaining: parsed.estimatedHoursRemaining,
      authMode: mode,
      errorCode: '',
      error: '',
      fetchedAt,
      fetchedAtMs,
    };
  }

  let errorCode = parsed.errorCode;
  let error = parsed.error;
  if (errorCode === 'query_failed' && res.timedOut) {
    error = 'Timed out waiting for Google Colab CLI.';
  } else if (errorCode === 'query_failed' && res.error && !res.stdout && !res.stderr) {
    error = safeShortMessage(redactSecrets(res.error, safeSecrets), safeSecrets, 200);
  }

  return {
    ok: false,
    balance: null,
    rateHourly: null,
    assignmentsCount: null,
    estimatedHoursRemaining: null,
    authMode: mode,
    errorCode,
    error,
    fetchedAt,
    fetchedAtMs,
  };
}

export class ColabQuotaCache {
  constructor(fetcher, { initialSnapshot = null, onUpdate = null } = {}) {
    this.fetcher = fetcher;
    this.snapshot = initialSnapshot || null;
    this.onUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this.inFlight = null;
    this._generation = 0;
  }

  getCached() {
    return this.snapshot;
  }

  clear() {
    this._generation++;
    this.snapshot = null;
    this.inFlight = null;
  }

  setLoggedOut({ authMode = 'oauth2' } = {}) {
    this._generation++;
    this.inFlight = null;
    const fetchedAtMs = Date.now();
    this.snapshot = {
      ok: false,
      balance: null,
      rateHourly: null,
      assignmentsCount: null,
      estimatedHoursRemaining: null,
      authMode: authMode === 'adc' ? 'adc' : 'oauth2',
      fetchedAt: new Date(fetchedAtMs).toISOString(),
      fetchedAtMs,
      nextRetryAtMs: 0,
      errorCode: 'not_logged_in',
      error: 'Google Colab CLI is not signed in. Please run `colab usage` in a terminal to authorize.',
    };
    this._notifyUpdate(this.snapshot);
    return this.snapshot;
  }

  _notifyUpdate(snapshot) {
    if (!this.onUpdate) return;
    try {
      Promise.resolve(this.onUpdate(snapshot)).catch(() => {});
    } catch {
      // Never let a listener failure break quota caching
    }
  }

  async getQuota({ ttlSec = DEFAULT_COLAB_QUOTA_TTL_SEC, forceRefresh = false, bypassBurstGuard = false, now = Date.now() } = {}) {
    if (this.snapshot) {
      const fetchedAtMs =
        Number(this.snapshot.fetchedAtMs) ||
        (this.snapshot.fetchedAt ? Date.parse(this.snapshot.fetchedAt) : 0) ||
        0;
      const ageMs = now - fetchedAtMs;
      const nextRetryAtMs = Number(this.snapshot.nextRetryAtMs) || 0;
      const inErrorBackoff = nextRetryAtMs > 0 && now < nextRetryAtMs;
      if (
        forceRefresh &&
        !bypassBurstGuard &&
        this.snapshot.ok &&
        ageMs >= 0 &&
        ageMs < MANUAL_COLAB_BURST_GUARD_SEC * 1000
      ) {
        return this.snapshot;
      }
      if (
        forceRefresh &&
        !bypassBurstGuard &&
        !this.snapshot.ok &&
        this.snapshot.errorCode === 'auth_failed' &&
        inErrorBackoff
      ) {
        return this.snapshot;
      }
      const effectiveTtlMs = (this.snapshot.ok ? ttlSec : Math.min(ttlSec, COLAB_ERROR_RETRY_TTL_SEC)) * 1000;
      if (!forceRefresh && (inErrorBackoff || (nextRetryAtMs === 0 && ageMs >= 0 && ageMs < effectiveTtlMs))) {
        return this.snapshot;
      }
    }
    return this._startRefresh(ttlSec, now);
  }

  _startRefresh(ttlSec, nowOverride = undefined) {
    if (this.inFlight) {
      return this.inFlight;
    }
    const gen = this._generation;
    const promise = (async () => {
      try {
        const res = await this.fetcher();
        if (gen !== this._generation) return this.snapshot;
        const ok = Boolean(res?.ok);
        const fetchedAtMs = Number.isFinite(nowOverride) ? nowOverride : Date.now();
        const errorCode = String(res?.errorCode || '');
        if (ok) {
          this.snapshot = {
            ok: true,
            balance: res.balance,
            rateHourly: res.rateHourly,
            assignmentsCount: res.assignmentsCount,
            estimatedHoursRemaining: res.estimatedHoursRemaining ?? null,
            authMode: res.authMode === 'adc' ? 'adc' : 'oauth2',
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            fetchedAtMs,
            nextRetryAtMs: 0,
            errorCode: '',
            error: '',
            lastError: '',
          };
          this._notifyUpdate(this.snapshot);
        } else if (this.snapshot?.ok && !PERSISTENT_AUTH_ERROR_CODES.has(errorCode)) {
          // Transient failure: keep last-known-good metrics with short retry backoff
          const backoffMs = Math.min(ttlSec, COLAB_ERROR_RETRY_TTL_SEC) * 1000;
          this.snapshot = {
            ...this.snapshot,
            lastError: res?.error || 'Google Colab usage refresh failed.',
            nextRetryAtMs: fetchedAtMs + backoffMs,
          };
          this._notifyUpdate(this.snapshot);
        } else {
          const backoffMs = Math.min(ttlSec, COLAB_ERROR_RETRY_TTL_SEC) * 1000;
          this.snapshot = {
            ok: false,
            balance: null,
            rateHourly: null,
            assignmentsCount: null,
            estimatedHoursRemaining: null,
            authMode: res?.authMode === 'adc' ? 'adc' : 'oauth2',
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            fetchedAtMs,
            nextRetryAtMs: fetchedAtMs + backoffMs,
            errorCode: errorCode || 'query_failed',
            error: res?.error || 'Google Colab usage query failed.',
          };
          this._notifyUpdate(this.snapshot);
        }
        return this.snapshot;
      } catch (err) {
        if (gen !== this._generation) return this.snapshot;
        const now = Date.now();
        const backoffMs = Math.min(ttlSec, COLAB_ERROR_RETRY_TTL_SEC) * 1000;
        const msg = err?.message || String(err);
        if (this.snapshot?.ok) {
          this.snapshot = {
            ...this.snapshot,
            lastError: msg,
            nextRetryAtMs: now + backoffMs,
          };
        } else {
          this.snapshot = {
            ok: false,
            balance: null,
            rateHourly: null,
            assignmentsCount: null,
            estimatedHoursRemaining: null,
            authMode: 'oauth2',
            fetchedAt: new Date(now).toISOString(),
            fetchedAtMs: now,
            nextRetryAtMs: now + backoffMs,
            errorCode: 'query_failed',
            error: msg,
          };
        }
        this._notifyUpdate(this.snapshot);
        return this.snapshot;
      } finally {
        if (this.inFlight === promise) {
          this.inFlight = null;
        }
      }
    })();
    this.inFlight = promise;
    return promise;
  }
}
