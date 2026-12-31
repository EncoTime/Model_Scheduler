/**
 * Official OpenAI Codex CLI (`codex app-server`) quota reader and short-TTL cache.
 *
 * Strictly complies with OpenAI Codex adapter boundaries:
 *   - Uses only the unmodified official `codex app-server` stdio JSON-RPC protocol
 *     (`initialize` -> `initialized` -> `account/read` + `account/rateLimits/read`).
 *   - Never reads private Codex credential files on disk.
 *   - Never exposes tokens or raw account emails in errors or logs.
 */

import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';

import { safeShortMessage } from '#core/redactor.mjs';
import {
  buildIsolatedRunnerEnv,
  getEnvCaseInsensitive,
  killProcessTree,
  nextRecursionDepth,
  resolveChildSpawnSpec,
} from '#core/runners/base.mjs';

export const DEFAULT_PLUGIN_VERSION = '3.5.3';
export const DEFAULT_CODEX_QUOTA_TTL_SEC = 120;
export const MANUAL_CODEX_BURST_GUARD_SEC = 10;
export const CODEX_ERROR_RETRY_TTL_SEC = 15;
export const CODEX_QUOTA_TIMEOUT_MS = 12_000;

const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const PERSISTENT_AUTH_ERROR_CODES = new Set(['not_signed_in', 'cli_missing', 'unsupported']);
const AUTH_REQUIRED_RE = /authentication\s+required|not\s+(?:signed|logged)\s+in|sign\s+in\s+required|unauthorized/iu;
const UNSUPPORTED_APP_SERVER_RE = /unknown\s+(?:sub)?command|unrecognized\s+(?:sub)?command|invalid\s+value.*app-server|method\s+not\s+found/iu;

function normalizeResetIso(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof raw === 'string') {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return normalizeResetIso(num);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

function mapWindowLabel(windowDurationMins, fallbackIndex) {
  const mins = typeof windowDurationMins === 'number' && Number.isFinite(windowDurationMins) ? windowDurationMins : null;
  if (mins !== null && mins > 0) {
    if (mins >= 270 && mins <= 330) return '5h';
    if (mins >= 1320 && mins <= 1560) return 'daily';
    if (mins >= 9000 && mins <= 11520) return 'weekly';
    if (mins >= 120 && mins % 60 === 0) return `${Math.round(mins / 60)}h`;
    return `${Math.round(mins)}m`;
  }
  return fallbackIndex === 0 ? '5h' : 'weekly';
}

function normalizeCredits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hasCredits = Boolean(raw.hasCredits);
  const unlimited = Boolean(raw.unlimited);
  const balance =
    typeof raw.balance === 'string' && raw.balance.trim()
      ? raw.balance.trim()
      : typeof raw.balance === 'number' && Number.isFinite(raw.balance)
        ? String(raw.balance)
        : null;
  if (!hasCredits && !unlimited && balance === null) return null;
  return { hasCredits, unlimited, balance };
}

function normalizeRateLimitSnapshot(snap, fallbackId = 'codex') {
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return null;
  const limitId = String(snap.limitId || fallbackId || 'codex').trim();
  const limitNameRaw = typeof snap.limitName === 'string' ? snap.limitName.trim() : '';
  const limitName = limitNameRaw || (limitId === 'codex' || !limitId ? 'Codex' : limitId);
  const planType = typeof snap.planType === 'string' ? snap.planType.trim() : '';

  const windows = [];
  const rawWindows = [snap.primary, snap.secondary];
  for (let i = 0; i < rawWindows.length; i++) {
    const w = rawWindows[i];
    if (!w || typeof w !== 'object' || Array.isArray(w)) continue;
    const usedNum = Number(w.usedPercent);
    if (!Number.isFinite(usedNum)) continue;
    const usedClamped = Math.max(0, Math.min(100, usedNum));
    const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - usedClamped)));
    windows.push({
      window: mapWindowLabel(w.windowDurationMins, i),
      remainingPercent,
      usedPercent: Math.round(usedClamped),
      resetsAt: normalizeResetIso(w.resetsAt),
      windowDurationMins:
        typeof w.windowDurationMins === 'number' && Number.isFinite(w.windowDurationMins)
          ? w.windowDurationMins
          : null,
    });
  }

  const credits = normalizeCredits(snap.credits);
  if (windows.length === 0 && !credits) return null;

  return {
    limitId,
    limitName,
    planType,
    windows,
    credits,
  };
}

function formatPlanType(planType) {
  const raw = String(planType || '').trim();
  if (!raw || raw.toLowerCase() === 'unknown') return '';
  return raw;
}

/**
 * Normalize `account/read` and `account/rateLimits/read` responses from `codex app-server`.
 */
export function parseCodexRateLimitsPayload({
  accountResp = null,
  rateLimitsResp = null,
  accountError = null,
  rateLimitsError = null,
  fetchedAtMs = Date.now(),
} = {}) {
  const fetchedAt = new Date(fetchedAtMs).toISOString();
  const account = accountResp && typeof accountResp === 'object' ? accountResp.account ?? null : null;
  const rlErrCode = Number(rateLimitsError?.code);
  const rlErrMsg = String(rateLimitsError?.message || '').trim();
  const accErrCode = Number(accountError?.code);
  const accErrMsg = String(accountError?.message || '').trim();

  if (accErrCode === -32601 && rlErrCode === -32601) {
    return {
      ok: false,
      signedIn: false,
      authMode: 'none',
      planType: '',
      buckets: [],
      credits: null,
      ordinaryUsageAllowed: null,
      errorCode: 'unsupported',
      error: 'Codex CLI does not support account usage queries.',
      fetchedAt,
      fetchedAtMs,
    };
  }

  const hasAuthRequiredErr = AUTH_REQUIRED_RE.test(rlErrMsg) || AUTH_REQUIRED_RE.test(accErrMsg);
  const hasRateLimitsData = Boolean(
    rateLimitsResp &&
      typeof rateLimitsResp === 'object' &&
      (rateLimitsResp.rateLimits ||
        (rateLimitsResp.rateLimitsByLimitId &&
          typeof rateLimitsResp.rateLimitsByLimitId === 'object' &&
          Object.keys(rateLimitsResp.rateLimitsByLimitId).length > 0)),
  );

  // Explicitly signed out (no account and no rate-limit payload)
  if (account === null && !hasRateLimitsData) {
    if (accountError && !hasAuthRequiredErr) {
      return {
        ok: false,
        signedIn: false,
        authMode: 'none',
        planType: '',
        buckets: [],
        credits: null,
        ordinaryUsageAllowed: null,
        errorCode: accErrCode === -32601 ? 'unsupported' : 'query_failed',
        error: safeShortMessage(accErrMsg || 'Failed to read OpenAI Codex usage.', [], 180),
        fetchedAt,
        fetchedAtMs,
      };
    }
    if (rateLimitsError && !hasAuthRequiredErr) {
      return {
        ok: false,
        signedIn: false,
        authMode: 'none',
        planType: '',
        buckets: [],
        credits: null,
        ordinaryUsageAllowed: null,
        errorCode: rlErrCode === -32601 || UNSUPPORTED_APP_SERVER_RE.test(rlErrMsg) ? 'unsupported' : 'query_failed',
        error: safeShortMessage(rlErrMsg || 'Failed to read OpenAI Codex usage.', [], 180),
        fetchedAt,
        fetchedAtMs,
      };
    }
    return {
      ok: false,
      signedIn: false,
      authMode: 'none',
      planType: '',
      buckets: [],
      credits: null,
      ordinaryUsageAllowed: null,
      errorCode: 'not_signed_in',
      error: 'Not signed in to OpenAI Codex.',
      fetchedAt,
      fetchedAtMs,
    };
  }

  // API key / Bedrock / GCP account modes have no ChatGPT rolling quota buckets
  if (account && (account.type === 'apiKey' || account.type === 'amazonBedrock' || account.type === 'gcp')) {
    return {
      ok: true,
      signedIn: true,
      authMode: account.type === 'apiKey' ? 'api_key' : account.type,
      planType: '',
      buckets: [],
      credits: null,
      ordinaryUsageAllowed: null,
      errorCode: '',
      error: '',
      fetchedAt,
      fetchedAtMs,
    };
  }

  // ChatGPT account mode (or rate-limit payload returned directly)
  if (!hasRateLimitsData && (rateLimitsError || account?.type === 'chatgpt')) {
    if (hasAuthRequiredErr) {
      return {
        ok: false,
        signedIn: false,
        authMode: 'none',
        planType: '',
        buckets: [],
        credits: null,
        ordinaryUsageAllowed: null,
        errorCode: 'not_signed_in',
        error: 'Not signed in to OpenAI Codex.',
        fetchedAt,
        fetchedAtMs,
      };
    }
    return {
      ok: false,
      signedIn: true,
      authMode: 'chatgpt',
      planType: formatPlanType(account?.planType),
      buckets: [],
      credits: null,
      ordinaryUsageAllowed: null,
      errorCode: rlErrCode === -32601 || UNSUPPORTED_APP_SERVER_RE.test(rlErrMsg) ? 'unsupported' : 'query_failed',
      error: safeShortMessage(rlErrMsg || 'Failed to read OpenAI Codex usage.', [], 180),
      fetchedAt,
      fetchedAtMs,
    };
  }

  const buckets = [];
  const byId = rateLimitsResp?.rateLimitsByLimitId;
  if (byId && typeof byId === 'object' && !Array.isArray(byId) && Object.keys(byId).length > 0) {
    for (const [id, snap] of Object.entries(byId)) {
      const normalized = normalizeRateLimitSnapshot(snap, id);
      if (normalized) buckets.push(normalized);
    }
  } else if (rateLimitsResp?.rateLimits) {
    const normalized = normalizeRateLimitSnapshot(rateLimitsResp.rateLimits, 'codex');
    if (normalized) buckets.push(normalized);
  }

  const resolvedPlanType =
    formatPlanType(account?.planType) ||
    formatPlanType(buckets.find((b) => b.planType)?.planType) ||
    formatPlanType(rateLimitsResp?.rateLimits?.planType);

  const topCredits = buckets.find((b) => b.credits)?.credits || null;
  const ordinaryUsageAllowed =
    typeof rateLimitsResp?.ordinaryUsageAllowed === 'boolean'
      ? rateLimitsResp.ordinaryUsageAllowed
      : null;

  return {
    ok: true,
    signedIn: true,
    authMode: 'chatgpt',
    planType: resolvedPlanType,
    buckets,
    credits: topCredits,
    ordinaryUsageAllowed,
    errorCode: '',
    error: '',
    fetchedAt,
    fetchedAtMs,
  };
}

/**
 * Query OpenAI Codex account & rate limits via the official `codex app-server` stdio JSON-RPC interface.
 */
export async function fetchCodexAccountQuota({
  cliManager,
  env = process.env,
  pluginVersion = DEFAULT_PLUGIN_VERSION,
  timeoutMs = CODEX_QUOTA_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  const startedAtMs = Date.now();
  const cli = await cliManager?.resolveExecutable?.('codex');
  if (!cli) {
    return {
      ok: false,
      signedIn: false,
      authMode: 'none',
      planType: '',
      buckets: [],
      credits: null,
      ordinaryUsageAllowed: null,
      errorCode: 'cli_missing',
      error: 'Codex CLI is not installed.',
      fetchedAt: new Date(startedAtMs).toISOString(),
      fetchedAtMs: startedAtMs,
    };
  }

  const envCodexHome = getEnvCaseInsensitive(env, 'CODEX_HOME');
  const envCodexSqliteHome = getEnvCaseInsensitive(env, 'CODEX_SQLITE_HOME');
  const codexEnv = buildIsolatedRunnerEnv(
    {
      ...(envCodexHome ? { CODEX_HOME: envCodexHome } : {}),
      ...(envCodexSqliteHome ? { CODEX_SQLITE_HOME: envCodexSqliteHome } : {}),
      MODEL_SCHEDULER_DEPTH: nextRecursionDepth(env),
      MODEL_SCHEDULER_DISABLE_HOOKS: '1',
    },
    env,
  );
  const spec = resolveChildSpawnSpec(cli.executable, ['app-server'], codexEnv);

  return new Promise((resolve) => {
    let child = null;
    let settled = false;
    let exited = false;
    let timer = null;
    let stdoutBuf = '';
    let stdoutBytes = 0;
    let stderrBuf = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let sentFollowUps = false;
    let initError = null;
    let accountResp = null;
    let accountError = null;
    let gotAccount = false;
    let rateLimitsResp = null;
    let rateLimitsError = null;
    let gotRateLimits = false;

    const finalize = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        if (child?.stdin && !child.stdin.destroyed) child.stdin.end();
      } catch {
        // ignore stdin close errors
      }
      if (child?.pid && !exited) {
        void killProcessTree(child.pid).catch(() => {});
      }
      resolve(result);
    };

    const makeFail = (errorCode, error) => {
      const nowMs = Date.now();
      return {
        ok: false,
        signedIn: false,
        authMode: 'none',
        planType: '',
        buckets: [],
        credits: null,
        ordinaryUsageAllowed: null,
        errorCode,
        error: safeShortMessage(error, [], 180),
        fetchedAt: new Date(nowMs).toISOString(),
        fetchedAtMs: nowMs,
      };
    };

    const sendJson = (obj) => {
      if (settled || exited || !child?.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      } catch {
        // ignore write race when child closes
      }
    };

    const handleLine = (rawLine) => {
      const line = String(rawLine || '').trim();
      if (!line) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (
        !msg ||
        typeof msg !== 'object' ||
        !Object.hasOwn(msg, 'id') ||
        typeof msg.method === 'string' ||
        (!Object.hasOwn(msg, 'result') && !Object.hasOwn(msg, 'error'))
      ) {
        return; // ignore server notifications and server-initiated requests
      }
      const id = msg.id;
      if (id === 1) {
        if (msg.error) {
          initError = msg.error;
          const errMsg = String(msg.error?.message || 'Codex app-server initialize failed.');
          finalize(makeFail(UNSUPPORTED_APP_SERVER_RE.test(errMsg) ? 'unsupported' : 'query_failed', errMsg));
          return;
        }
        if (!sentFollowUps) {
          sentFollowUps = true;
          sendJson({ jsonrpc: '2.0', method: 'initialized' });
          sendJson({ jsonrpc: '2.0', id: 2, method: 'account/read', params: { refreshToken: false } });
          sendJson({ jsonrpc: '2.0', id: 3, method: 'account/rateLimits/read', params: null });
        }
        return;
      }
      if (id === 2) {
        gotAccount = true;
        if (msg.error) accountError = msg.error;
        else accountResp = msg.result ?? null;
        const acc = accountResp && typeof accountResp === 'object' ? accountResp.account ?? null : null;
        if (
          !accountError &&
          (acc === null || acc.type === 'apiKey' || acc.type === 'amazonBedrock' || acc.type === 'gcp')
        ) {
          finalize(
            parseCodexRateLimitsPayload({
              accountResp,
              rateLimitsResp,
              accountError,
              rateLimitsError,
              fetchedAtMs: Date.now(),
            }),
          );
          return;
        }
      } else if (id === 3) {
        gotRateLimits = true;
        if (msg.error) rateLimitsError = msg.error;
        else rateLimitsResp = msg.result ?? null;
      }
      if (gotAccount && gotRateLimits) {
        finalize(
          parseCodexRateLimitsPayload({
            accountResp,
            rateLimitsResp,
            accountError,
            rateLimitsError,
            fetchedAtMs: Date.now(),
          }),
        );
      }
    };

    try {
      child = spawnImpl(spec.command, spec.args, {
        cwd: tmpdir(),
        env: spec.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        windowsVerbatimArguments: spec.verbatim,
      });
    } catch (err) {
      finalize(makeFail('query_failed', err?.message || 'Failed to launch Codex app-server.'));
      return;
    }

    timer = setTimeout(() => {
      if (gotAccount || gotRateLimits) {
        finalize(
          parseCodexRateLimitsPayload({
            accountResp,
            rateLimitsResp,
            accountError:
              !gotAccount && !accountError && !rateLimitsError
                ? { code: -32000, message: 'Codex usage query timed out.' }
                : accountError,
            rateLimitsError:
              gotAccount && !gotRateLimits && !rateLimitsError
                ? { code: -32000, message: 'Codex usage query timed out.' }
                : rateLimitsError,
            fetchedAtMs: Date.now(),
          }),
        );
        return;
      }
      finalize(makeFail('query_failed', 'Codex usage query timed out.'));
    }, Math.max(500, Number(timeoutMs) || CODEX_QUOTA_TIMEOUT_MS));
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        finalize(makeFail('query_failed', 'Codex app-server response exceeded size limit.'));
        return;
      }
      stdoutBuf += stdoutDecoder.write(chunk);
      let nlIdx;
      while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx);
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        handleLine(line);
        if (settled) return;
      }
    });

    child.stderr?.on('data', (chunk) => {
      if (stderrBuf.length < MAX_STDERR_BYTES) {
        stderrBuf += stderrDecoder.write(chunk).slice(0, MAX_STDERR_BYTES - stderrBuf.length);
      }
    });

    child.stdin?.on('error', () => {
      // Ignore EPIPE if codex exits before accepting stdin frames
    });

    child.once('error', (err) => {
      exited = true;
      finalize(makeFail('query_failed', err?.message || 'Failed to run Codex app-server.'));
    });

    child.once('close', (code) => {
      exited = true;
      if (settled) return;
      stdoutBuf += stdoutDecoder.end();
      if (stderrBuf.length < MAX_STDERR_BYTES) {
        stderrBuf += stderrDecoder.end().slice(0, MAX_STDERR_BYTES - stderrBuf.length);
      }
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (settled) return;
      if (gotAccount || gotRateLimits) {
        const exitMsg = stderrBuf.trim() || `Codex app-server exited with code ${code ?? 'null'}.`;
        finalize(
          parseCodexRateLimitsPayload({
            accountResp,
            rateLimitsResp,
            accountError:
              !gotAccount && !accountError && !rateLimitsError
                ? { code: -32000, message: exitMsg }
                : accountError,
            rateLimitsError:
              gotAccount && !gotRateLimits && !rateLimitsError
                ? { code: -32000, message: exitMsg }
                : rateLimitsError,
            fetchedAtMs: Date.now(),
          }),
        );
        return;
      }
      if (!sentFollowUps && code !== 0) {
        if (UNSUPPORTED_APP_SERVER_RE.test(stderrBuf)) {
          finalize(makeFail('unsupported', 'Codex CLI does not support app-server usage queries.'));
          return;
        }
      }
      const errText =
        String(initError?.message || '').trim() ||
        stderrBuf.trim() ||
        `Codex app-server exited with code ${code ?? 'null'}.`;
      finalize(makeFail(AUTH_REQUIRED_RE.test(errText) ? 'not_signed_in' : 'query_failed', errText));
    });

    sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'model-scheduler',
          version: String(pluginVersion || DEFAULT_PLUGIN_VERSION),
        },
      },
    });
  });
}

export class CodexQuotaCache {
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

  _notifyUpdate(snapshot) {
    if (!this.onUpdate) return;
    try {
      Promise.resolve(this.onUpdate(snapshot)).catch(() => {});
    } catch {
      // Never let a persistence listener break quota caching
    }
  }

  async getQuota({ ttlSec = DEFAULT_CODEX_QUOTA_TTL_SEC, forceRefresh = false } = {}) {
    const now = Date.now();
    if (this.snapshot) {
      const fetchedAtMs =
        Number(this.snapshot.fetchedAtMs) ||
        (this.snapshot.fetchedAt ? Date.parse(this.snapshot.fetchedAt) : 0) ||
        0;
      const ageMs = now - fetchedAtMs;
      const nextRetryAtMs = Number(this.snapshot.nextRetryAtMs) || 0;
      const inErrorBackoff = nextRetryAtMs > 0 && now < nextRetryAtMs;
      if (forceRefresh && this.snapshot.ok && ageMs >= 0 && ageMs < MANUAL_CODEX_BURST_GUARD_SEC * 1000) {
        return this.snapshot;
      }
      const effectiveTtlMs = (this.snapshot.ok ? ttlSec : Math.min(ttlSec, CODEX_ERROR_RETRY_TTL_SEC)) * 1000;
      if (!forceRefresh && (inErrorBackoff || (nextRetryAtMs === 0 && ageMs >= 0 && ageMs < effectiveTtlMs))) {
        return this.snapshot;
      }
    }
    return this._startRefresh(ttlSec);
  }

  _startRefresh(ttlSec) {
    if (this.inFlight) return this.inFlight;
    const gen = this._generation;
    const promise = (async () => {
      try {
        const res = await this.fetcher();
        if (gen !== this._generation) return this.snapshot;
        const ok = Boolean(res?.ok);
        const fetchedAtMs = Date.now();
        const errorCode = String(res?.errorCode || '');
        if (ok) {
          this.snapshot = {
            ok: true,
            signedIn: true,
            authMode: String(res.authMode || 'chatgpt'),
            planType: String(res.planType || ''),
            buckets: Array.isArray(res.buckets) ? res.buckets : [],
            credits: res.credits ?? null,
            ordinaryUsageAllowed:
              typeof res.ordinaryUsageAllowed === 'boolean' ? res.ordinaryUsageAllowed : null,
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            fetchedAtMs,
            nextRetryAtMs: 0,
            errorCode: '',
            error: '',
            lastError: '',
          };
          this._notifyUpdate(this.snapshot);
        } else if (this.snapshot?.ok && !PERSISTENT_AUTH_ERROR_CODES.has(errorCode)) {
          const backoffMs = Math.min(ttlSec, CODEX_ERROR_RETRY_TTL_SEC) * 1000;
          this.snapshot = {
            ...this.snapshot,
            lastError: res?.error || 'Failed to read OpenAI Codex usage.',
            nextRetryAtMs: fetchedAtMs + backoffMs,
          };
          this._notifyUpdate(this.snapshot);
        } else {
          const backoffMs = Math.min(ttlSec, CODEX_ERROR_RETRY_TTL_SEC) * 1000;
          this.snapshot = {
            ok: false,
            signedIn: Boolean(res?.signedIn),
            authMode: res?.authMode || 'none',
            planType: String(res?.planType || ''),
            buckets: [],
            credits: null,
            ordinaryUsageAllowed: null,
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            fetchedAtMs,
            nextRetryAtMs: fetchedAtMs + backoffMs,
            errorCode: errorCode || 'query_failed',
            error: res?.error || 'Failed to read OpenAI Codex usage.',
            lastError: '',
          };
          this._notifyUpdate(this.snapshot);
        }
        return this.snapshot;
      } catch (err) {
        if (gen !== this._generation) return this.snapshot;
        const now = Date.now();
        const backoffMs = Math.min(ttlSec, CODEX_ERROR_RETRY_TTL_SEC) * 1000;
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
            signedIn: false,
            authMode: 'none',
            planType: '',
            buckets: [],
            credits: null,
            ordinaryUsageAllowed: null,
            fetchedAt: new Date(now).toISOString(),
            fetchedAtMs: now,
            nextRetryAtMs: now + backoffMs,
            errorCode: 'query_failed',
            error: msg,
            lastError: '',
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
