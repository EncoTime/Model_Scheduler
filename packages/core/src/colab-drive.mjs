/**
 * Official Google Drive API v3 Resumable Upload helper for zero-local-bandwidth
 * Colab VM -> Google Drive direct transfers.
 *
 * Security & official policy compliance:
 * - Uses unmodified official `gcloud auth application-default print-access-token`
 *   with minimal `drive.file` scope (never touches consumer OAuth client secrets
 *   or browser cookies, never stores Google tokens on disk).
 * - Sends `tokeninfo` verification via POST body (never query string).
 * - Local Node process initiates the resumable upload session URI with Bearer
 *   auth + optional `X-Goog-User-Project`, strictly validates the returned
 *   `Location` URI, immediately drops the access token, and runs a 256 KiB-aligned
 *   chunked PUT uploader inside the Colab VM with NO `Authorization` header.
 */

import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import {
  execColabCode,
  validateColabRemotePath,
  validateColabSessionName,
} from './colab-ops.mjs';
import { redactSecrets, safeShortMessage } from './redactor.mjs';
import { buildIsolatedRunnerEnv, resolveSafeHomedir, runChildProcess } from './runners/base.mjs';
import { DEFAULT_COLAB_DRIVE_FOLDER_NAME } from './store.mjs';

export const COLAB_DRIVE_LOGIN_CMD =
  'gcloud auth application-default login --scopes="openid,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/drive.file"';
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_FULL_SCOPE = 'https://www.googleapis.com/auth/drive';
export const DRIVE_RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024; // exact multiple of 256 KiB
export const DEFAULT_ADC_DRIVE_STATUS_TTL_SEC = 300;
export const ADC_DRIVE_ERROR_RETRY_TTL_SEC = 30;
export const MANUAL_ADC_DRIVE_BURST_GUARD_SEC = 10;
const ADC_AUTH_WAIT_CACHE_TTL_MS = 15_000;
const ADC_AUTH_WAIT_MIN_FORCE_GAP_MS = 3_000;
const FALLBACK_QUOTA_PROJECT_TTL_MS = 300_000;
const CHUNK_ALIGN_BYTES = 256 * 1024;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/u;
const QUOTA_PROJECT_RE = /^[a-z][a-z0-9-]{4,29}$/u;

let cachedFallbackQuotaProject = { value: '', fetchedAtMs: 0 };

export function clearAdcFallbackProjectCache() {
  cachedFallbackQuotaProject = { value: '', fetchedAtMs: 0 };
}

const MIME_BY_EXT = Object.freeze({
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.ipynb': 'application/vnd.google.colaboratory',
});

export function inferMimeTypeFromPath(filePath) {
  const clean = String(filePath || '').trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  if (dot >= 0) {
    const ext = clean.slice(dot);
    if (Object.hasOwn(MIME_BY_EXT, ext)) return MIME_BY_EXT[ext];
  }
  return 'application/octet-stream';
}

export function validateDriveResumableSessionUrl(rawUrl) {
  const str = String(rawUrl ?? '').trim();
  if (!str) {
    return { ok: false, url: '', error: 'Missing Drive resumable upload session URI.' };
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    return { ok: false, url: '', error: 'Invalid Drive resumable upload session URI.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, url: '', error: 'Drive upload session URI must use HTTPS.' };
  }
  if (parsed.hostname.toLowerCase() !== 'www.googleapis.com') {
    return { ok: false, url: '', error: 'Drive upload session URI host is not www.googleapis.com.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, url: '', error: 'Drive upload session URI must not contain userinfo.' };
  }
  if (parsed.pathname !== '/upload/drive/v3/files') {
    return { ok: false, url: '', error: 'Drive upload session URI path is invalid.' };
  }
  if (parsed.searchParams.get('uploadType') !== 'resumable') {
    return { ok: false, url: '', error: 'Drive upload session URI missing uploadType=resumable.' };
  }
  if (!parsed.searchParams.get('upload_id')) {
    return { ok: false, url: '', error: 'Drive upload session URI missing upload_id.' };
  }
  return { ok: true, url: parsed.toString(), error: '' };
}

function escapeDriveQueryLiteral(value) {
  return String(value ?? '').replace(/\\/gu, '\\\\').replace(/'/gu, "\\'");
}

function buildDriveHeaders(accessToken, quotaProject = '', extra = {}) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    ...extra,
  };
  const qp = String(quotaProject ?? '').trim();
  if (qp && QUOTA_PROJECT_RE.test(qp)) {
    headers['X-Goog-User-Project'] = qp;
  }
  return headers;
}

function getEnvValueCaseInsensitive(env, targetKey) {
  if (!env || typeof env !== 'object') return '';
  if (Object.hasOwn(env, targetKey) && env[targetKey]) return String(env[targetKey]);
  const upper = targetKey.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v) return String(v);
  }
  return '';
}

export async function resolveGcloudExecutable({ env = process.env, platform = process.platform } = {}) {
  const isWin = platform === 'win32';
  const binNames = isWin ? ['gcloud.cmd', 'gcloud.exe'] : ['gcloud'];
  const pathRaw = isWin ? getEnvValueCaseInsensitive(env, 'PATH') : String(env.PATH || '');
  const sep = isWin ? ';' : ':';
  const isExecutableFile = (candidate) => {
    try {
      if (!candidate || !statSync(candidate).isFile()) return false;
      if (!isWin) accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  for (const dir of pathRaw.split(sep)) {
    const trimmed = dir.trim().replace(/^"(.*)"$/u, '$1').trim();
    if (!trimmed) continue;
    for (const name of binNames) {
      const candidate = join(trimmed, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  const home = resolveSafeHomedir();
  const scoopDir = isWin ? getEnvValueCaseInsensitive(env, 'SCOOP') : env.SCOOP || env.scoop || '';
  const localAppData = isWin
    ? getEnvValueCaseInsensitive(env, 'LOCALAPPDATA') || (home ? join(home, 'AppData', 'Local') : '')
    : '';
  const programFiles = isWin ? getEnvValueCaseInsensitive(env, 'ProgramFiles') || 'C:\\Program Files' : '';
  const programFilesX86 = isWin
    ? getEnvValueCaseInsensitive(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)'
    : '';
  const fallbacks = isWin
    ? [
        ...(localAppData ? [join(localAppData, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd')] : []),
        ...(programFiles ? [join(programFiles, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd')] : []),
        ...(programFilesX86 ? [join(programFilesX86, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd')] : []),
        ...(scoopDir ? [join(scoopDir, 'shims', 'gcloud.cmd'), join(scoopDir, 'shims', 'gcloud.exe')] : []),
        ...(home
          ? [
              join(home, 'scoop', 'shims', 'gcloud.cmd'),
              join(home, 'scoop', 'shims', 'gcloud.exe'),
              join(home, 'google-cloud-sdk', 'bin', 'gcloud.cmd'),
            ]
          : []),
      ]
    : [
        '/opt/homebrew/bin/gcloud',
        '/usr/local/bin/gcloud',
        '/usr/bin/gcloud',
        '/snap/bin/gcloud',
        '/usr/lib/google-cloud-sdk/bin/gcloud',
        '/opt/google-cloud-sdk/bin/gcloud',
        ...(home
          ? [
              join(home, '.local', 'share', 'google-cloud-sdk', 'bin', 'gcloud'),
              join(home, 'google-cloud-sdk', 'bin', 'gcloud'),
            ]
          : []),
      ];
  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function buildGcloudEnv(baseEnv = process.env) {
  const overrides = {
    CLOUDSDK_CORE_DISABLE_PROMPTS: '1',
    NO_COLOR: '1',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  };
  if (baseEnv?.GOOGLE_APPLICATION_CREDENTIALS) {
    overrides.GOOGLE_APPLICATION_CREDENTIALS = baseEnv.GOOGLE_APPLICATION_CREDENTIALS;
  }
  if (baseEnv?.GOOGLE_CLOUD_QUOTA_PROJECT) {
    overrides.GOOGLE_CLOUD_QUOTA_PROJECT = baseEnv.GOOGLE_CLOUD_QUOTA_PROJECT;
  }
  return buildIsolatedRunnerEnv(overrides, baseEnv);
}

function combineTimeoutSignal(timeoutMs, signal = null) {
  const timeoutSig = AbortSignal.timeout?.(timeoutMs);
  if (!signal) return timeoutSig;
  if (typeof AbortSignal?.any === 'function' && timeoutSig) {
    return AbortSignal.any([timeoutSig, signal]);
  }
  return signal;
}

async function defaultRunGcloud(
  args,
  { timeoutMs = 15_000, secrets = [], signal = null, redactStdout = true } = {},
) {
  if (signal?.aborted) {
    return { ok: false, stdout: '', stderr: 'Cancelled', errorCode: 'aborted' };
  }
  const executable = await resolveGcloudExecutable();
  if (!executable) {
    return { ok: false, stdout: '', stderr: 'gcloud CLI not found', errorCode: 'gcloud_missing' };
  }
  const env = buildGcloudEnv(process.env);
  const res = await runChildProcess({
    executable,
    args,
    cwd: tmpdir(),
    env,
    stdinText: '',
    timeoutMs,
    signal,
    secrets,
    redactStdout,
  });
  return {
    ok: Boolean(res.ok && !res.timedOut && !res.aborted),
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    errorCode: res.aborted ? 'aborted' : res.timedOut ? 'timeout' : res.ok ? '' : 'gcloud_error',
  };
}

async function fetchAdcTokenAndProject({ quotaProject = '', gcloudRunner = null, signal = null } = {}) {
  if (signal?.aborted) {
    return {
      ok: false,
      gcloudInstalled: true,
      accessToken: '',
      quotaProject: '',
      errorCode: 'aborted',
      error: 'Upload cancelled.',
    };
  }
  const runGcloud = typeof gcloudRunner === 'function' ? gcloudRunner : defaultRunGcloud;
  const tokRes = await runGcloud(['auth', 'application-default', 'print-access-token'], {
    timeoutMs: 15_000,
    signal,
    redactStdout: false,
  });
  if (!tokRes.ok) {
    if (tokRes.errorCode === 'aborted' || signal?.aborted) {
      return {
        ok: false,
        gcloudInstalled: true,
        accessToken: '',
        quotaProject: '',
        errorCode: 'aborted',
        error: 'Upload cancelled.',
      };
    }
    if (tokRes.errorCode === 'gcloud_missing') {
      return {
        ok: false,
        gcloudInstalled: false,
        accessToken: '',
        quotaProject: '',
        errorCode: 'gcloud_missing',
        error: 'Google Cloud CLI (gcloud) is not installed.',
      };
    }
    return {
      ok: false,
      gcloudInstalled: true,
      accessToken: '',
      quotaProject: '',
      errorCode: 'not_logged_in',
      error: 'Google Cloud ADC is not signed in. Please run `gcloud auth application-default login` with drive.file scope.',
    };
  }
  const accessToken = String(tokRes.stdout || '').trim().split(/\r?\n/u)[0]?.trim() || '';
  if (!accessToken || /\s/u.test(accessToken)) {
    return {
      ok: false,
      gcloudInstalled: true,
      accessToken: '',
      quotaProject: '',
      errorCode: 'not_logged_in',
      error: 'Could not obtain a valid ADC access token.',
    };
  }

  let resolvedProject = String(quotaProject ?? '').trim();
  if (!resolvedProject || !QUOTA_PROJECT_RE.test(resolvedProject)) {
    const useCache = gcloudRunner === null;
    const nowMs = Date.now();
    if (useCache && nowMs - cachedFallbackQuotaProject.fetchedAtMs < FALLBACK_QUOTA_PROJECT_TTL_MS && cachedFallbackQuotaProject.fetchedAtMs > 0) {
      resolvedProject = cachedFallbackQuotaProject.value;
    } else {
      resolvedProject = '';
      for (const key of ['billing/quota_project', 'core/project']) {
        if (signal?.aborted) {
          return {
            ok: false,
            gcloudInstalled: true,
            accessToken: '',
            quotaProject: '',
            errorCode: 'aborted',
            error: 'Upload cancelled.',
          };
        }
        const pRes = await runGcloud(['config', 'get-value', key], { timeoutMs: 6_000, signal });
        if (pRes.errorCode === 'aborted' || signal?.aborted) {
          return {
            ok: false,
            gcloudInstalled: true,
            accessToken: '',
            quotaProject: '',
            errorCode: 'aborted',
            error: 'Upload cancelled.',
          };
        }
        if (!pRes.ok) continue;
        const val = String(pRes.stdout || '').trim().split(/\r?\n/u)[0]?.trim() || '';
        if (val && val !== '(unset)' && QUOTA_PROJECT_RE.test(val)) {
          resolvedProject = val;
          break;
        }
      }
      if (useCache && resolvedProject) {
        cachedFallbackQuotaProject = { value: resolvedProject, fetchedAtMs: nowMs };
      } else if (useCache) {
        cachedFallbackQuotaProject = { value: '', fetchedAtMs: 0 };
      }
    }
  }

  return {
    ok: true,
    gcloudInstalled: true,
    accessToken,
    quotaProject: resolvedProject,
    errorCode: '',
    error: '',
  };
}

export async function getAdcDriveStatus({ quotaProject = '', fetchImpl = fetch, gcloudRunner = null } = {}) {
  let accessToken = '';
  try {
    const auth = await fetchAdcTokenAndProject({ quotaProject, gcloudRunner });
    if (!auth.ok) {
      return {
        ok: false,
        gcloudInstalled: Boolean(auth.gcloudInstalled),
        authenticated: false,
        hasDriveFileScope: false,
        quotaProject: '',
        email: '',
        errorCode: auth.errorCode,
        error: auth.error,
      };
    }
    accessToken = auth.accessToken;
    const body = new URLSearchParams({ access_token: accessToken }).toString();
    const timeoutSignal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined;
    const res = await fetchImpl('https://oauth2.googleapis.com/tokeninfo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      redirect: 'error',
      ...(timeoutSignal ? { signal: timeoutSignal } : {}),
    });
    if (!res.ok) {
      return {
        ok: false,
        gcloudInstalled: true,
        authenticated: false,
        hasDriveFileScope: false,
        quotaProject: auth.quotaProject,
        email: '',
        errorCode: 'auth_failed',
        error: `Google token verification failed (HTTP ${res.status}).`,
      };
    }
    const info = await res.json();
    const scopes = String(info?.scope || '')
      .split(/\s+/u)
      .filter(Boolean);
    const hasDriveFileScope = scopes.includes(DRIVE_FILE_SCOPE) || scopes.includes(DRIVE_FULL_SCOPE);
    const email = typeof info?.email === 'string' && info.email.includes('@') ? info.email : '';
    const rawExpiresIn =
      info?.expires_in === null || info?.expires_in === undefined || info?.expires_in === ''
        ? NaN
        : Number(info.expires_in);
    const expiresInSec =
      Number.isFinite(rawExpiresIn) && rawExpiresIn >= 0 ? Math.floor(rawExpiresIn) : null;
    return {
      ok: hasDriveFileScope,
      gcloudInstalled: true,
      authenticated: true,
      hasDriveFileScope,
      quotaProject: auth.quotaProject,
      email,
      expiresInSec,
      errorCode: hasDriveFileScope ? '' : 'missing_scope',
      error: hasDriveFileScope ? '' : 'ADC credentials are missing the drive.file scope.',
    };
  } catch (err) {
    const msg = safeShortMessage(redactSecrets(err?.message || String(err), accessToken ? [accessToken] : []), [], 200);
    return {
      ok: false,
      gcloudInstalled: true,
      authenticated: false,
      hasDriveFileScope: false,
      quotaProject: String(quotaProject || '').trim(),
      email: '',
      errorCode: 'query_failed',
      error: msg,
    };
  } finally {
    accessToken = '';
  }
}

export class AdcDriveStatusCache {
  constructor(fetcher = getAdcDriveStatus) {
    this._fetcher = typeof fetcher === 'function' ? fetcher : getAdcDriveStatus;
    this._entries = new Map();
    this._inFlight = new Map();
    this._generation = 0;
  }

  clear() {
    this._generation++;
    this._entries.clear();
    this._inFlight.clear();
    clearAdcFallbackProjectCache();
  }

  getCached(quotaProject = '') {
    const key = String(quotaProject ?? '').trim();
    return this._entries.get(key)?.status || null;
  }

  async getStatus({ quotaProject = '', forceRefresh = false, now = Date.now() } = {}) {
    if (forceRefresh) {
      clearAdcFallbackProjectCache();
    }
    const key = String(quotaProject ?? '').trim();
    const entry = this._entries.get(key);
    if (entry) {
      const ageMs = now - entry.fetchedAtMs;
      if (ageMs >= 0) {
        if (entry.status.ok) {
          const rawExp = entry.status.expiresInSec;
          const expSec =
            rawExp === null || rawExp === undefined || rawExp === '' ? NaN : Number(rawExp);
          const positiveTtlMs =
            Number.isFinite(expSec) && expSec >= 0
              ? Math.min(DEFAULT_ADC_DRIVE_STATUS_TTL_SEC * 1000, Math.max(0, (expSec - 60) * 1000))
              : DEFAULT_ADC_DRIVE_STATUS_TTL_SEC * 1000;
          if (!forceRefresh && ageMs < positiveTtlMs) {
            return entry.status;
          }
          if (
            forceRefresh &&
            ageMs < Math.min(MANUAL_ADC_DRIVE_BURST_GUARD_SEC * 1000, positiveTtlMs)
          ) {
            return entry.status;
          }
        } else {
          const code = String(entry.status.errorCode || '');
          const isAuthWait = code === 'not_logged_in' || code === 'missing_scope' || code === 'gcloud_missing';
          const negTtlMs = isAuthWait ? ADC_AUTH_WAIT_CACHE_TTL_MS : ADC_DRIVE_ERROR_RETRY_TTL_SEC * 1000;
          const forceGapMs = isAuthWait ? ADC_AUTH_WAIT_MIN_FORCE_GAP_MS : MANUAL_ADC_DRIVE_BURST_GUARD_SEC * 1000;
          if (!forceRefresh && ageMs < negTtlMs) {
            return entry.status;
          }
          if (forceRefresh && ageMs < forceGapMs) {
            return entry.status;
          }
        }
      }
    }

    const active = this._inFlight.get(key);
    if (active) return active;

    const gen = this._generation;
    const promise = (async () => {
      try {
        const status = await this._fetcher({ quotaProject: key });
        if (gen === this._generation && status && typeof status === 'object') {
          this._entries.set(key, { status, fetchedAtMs: now });
        }
        return status;
      } finally {
        if (this._inFlight.get(key) === promise) {
          this._inFlight.delete(key);
        }
      }
    })();
    this._inFlight.set(key, promise);
    return promise;
  }
}

export async function ensureDriveOutputFolder({
  accessToken,
  quotaProject = '',
  folderId = '',
  folderName = DEFAULT_COLAB_DRIVE_FOLDER_NAME,
  fetchImpl = fetch,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    return { ok: false, folderId: '', folderName: '', created: false, errorCode: 'aborted', error: 'Upload cancelled.' };
  }
  const token = String(accessToken ?? '').trim();
  if (!token) {
    return { ok: false, folderId: '', folderName: '', created: false, errorCode: 'not_logged_in', error: 'Missing ADC access token.' };
  }
  const cleanFolderId = String(folderId ?? '').trim();
  if (cleanFolderId && DRIVE_ID_RE.test(cleanFolderId)) {
    return {
      ok: true,
      folderId: cleanFolderId,
      folderName: String(folderName || DEFAULT_COLAB_DRIVE_FOLDER_NAME).trim() || DEFAULT_COLAB_DRIVE_FOLDER_NAME,
      created: false,
      errorCode: '',
      error: '',
    };
  }
  const safeFolderName =
    String(folderName || DEFAULT_COLAB_DRIVE_FOLDER_NAME)
      .replace(/[\0-\x1f\x7f]/gu, '')
      .trim()
      .slice(0, 100) || DEFAULT_COLAB_DRIVE_FOLDER_NAME;

  try {
    const q = `name = '${escapeDriveQueryLiteral(safeFolderName)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const listUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`;
    const listRes = await fetchImpl(listUrl, {
      method: 'GET',
      headers: buildDriveHeaders(token, quotaProject),
      redirect: 'error',
      signal: combineTimeoutSignal(15_000, signal),
    });
    if (!listRes.ok) {
      const errText = await listRes.text().catch(() => '');
      return {
        ok: false,
        folderId: '',
        folderName: safeFolderName,
        created: false,
        errorCode: listRes.status === 401 || listRes.status === 403 ? 'auth_failed' : 'drive_api_error',
        error: safeShortMessage(redactSecrets(errText || `HTTP ${listRes.status}`, [token]), [token], 220),
      };
    }
    const listData = await listRes.json().catch(() => ({}));
    const existing = Array.isArray(listData?.files) ? listData.files.find((f) => f?.id && DRIVE_ID_RE.test(String(f.id))) : null;
    if (existing) {
      return {
        ok: true,
        folderId: String(existing.id),
        folderName: String(existing.name || safeFolderName),
        created: false,
        errorCode: '',
        error: '',
      };
    }

    const createRes = await fetchImpl('https://www.googleapis.com/drive/v3/files?fields=id,name', {
      method: 'POST',
      headers: buildDriveHeaders(token, quotaProject, {
        'Content-Type': 'application/json; charset=UTF-8',
      }),
      body: JSON.stringify({
        name: safeFolderName,
        mimeType: 'application/vnd.google-apps.folder',
      }),
      redirect: 'error',
      signal: combineTimeoutSignal(15_000, signal),
    });
    if (!createRes.ok) {
      const errText = await createRes.text().catch(() => '');
      return {
        ok: false,
        folderId: '',
        folderName: safeFolderName,
        created: false,
        errorCode: createRes.status === 401 || createRes.status === 403 ? 'auth_failed' : 'drive_api_error',
        error: safeShortMessage(redactSecrets(errText || `HTTP ${createRes.status}`, [token]), [token], 220),
      };
    }
    const createdData = await createRes.json().catch(() => ({}));
    const createdId = String(createdData?.id || '').trim();
    if (!createdId || !DRIVE_ID_RE.test(createdId)) {
      return {
        ok: false,
        folderId: '',
        folderName: safeFolderName,
        created: false,
        errorCode: 'drive_api_error',
        error: 'Drive API did not return a valid folder ID.',
      };
    }
    return {
      ok: true,
      folderId: createdId,
      folderName: String(createdData?.name || safeFolderName),
      created: true,
      errorCode: '',
      error: '',
    };
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, folderId: '', folderName: safeFolderName, created: false, errorCode: 'aborted', error: 'Upload cancelled.' };
    }
    return {
      ok: false,
      folderId: '',
      folderName: safeFolderName,
      created: false,
      errorCode: 'drive_api_error',
      error: safeShortMessage(redactSecrets(err?.message || String(err), [token]), [token], 220),
    };
  }
}

export async function initiateDriveResumableUpload({
  accessToken,
  quotaProject = '',
  filename,
  mimeType = 'application/octet-stream',
  fileSizeBytes,
  folderId = '',
  fetchImpl = fetch,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    return { ok: false, uploadUrl: '', errorCode: 'aborted', error: 'Upload cancelled.' };
  }
  const token = String(accessToken ?? '').trim();
  const safeName = String(filename ?? '').replace(/[\0-\x1f\x7f]/gu, '').trim().slice(0, 200);
  const size = Number(fileSizeBytes);
  if (!token) return { ok: false, uploadUrl: '', errorCode: 'not_logged_in', error: 'Missing ADC access token.' };
  if (!safeName) return { ok: false, uploadUrl: '', errorCode: 'invalid_input', error: 'Filename is required.' };
  if (!Number.isInteger(size) || size <= 0) {
    return { ok: false, uploadUrl: '', errorCode: 'invalid_input', error: 'File size must be a positive integer.' };
  }

  const metadata = {
    name: safeName,
    ...(folderId && DRIVE_ID_RE.test(String(folderId).trim()) ? { parents: [String(folderId).trim()] } : {}),
  };
  const body = JSON.stringify(metadata);
  const headers = buildDriveHeaders(token, quotaProject, {
    'Content-Type': 'application/json; charset=UTF-8',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    'X-Upload-Content-Type': String(mimeType || 'application/octet-stream'),
    'X-Upload-Content-Length': String(size),
  });

  try {
    const res = await fetchImpl(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,webViewLink',
      {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: combineTimeoutSignal(15_000, signal),
      },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        ok: false,
        uploadUrl: '',
        errorCode: res.status === 401 || res.status === 403 ? 'auth_failed' : 'drive_api_error',
        error: safeShortMessage(redactSecrets(errText || `HTTP ${res.status}`, [token]), [token], 220),
      };
    }
    const location = res.headers.get('location') || res.headers.get('Location') || '';
    const check = validateDriveResumableSessionUrl(location);
    if (!check.ok) {
      return { ok: false, uploadUrl: '', errorCode: 'invalid_session_url', error: check.error };
    }
    return { ok: true, uploadUrl: check.url, errorCode: '', error: '' };
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, uploadUrl: '', errorCode: 'aborted', error: 'Upload cancelled.' };
    }
    return {
      ok: false,
      uploadUrl: '',
      errorCode: 'drive_api_error',
      error: safeShortMessage(redactSecrets(err?.message || String(err), [token]), [token], 220),
    };
  }
}

export function buildColabVmResumableUploadPython({
  remotePath,
  uploadUrl,
  chunkBytes = DRIVE_RESUMABLE_CHUNK_BYTES,
} = {}) {
  const aligned = Math.max(CHUNK_ALIGN_BYTES, Math.floor(Number(chunkBytes || DRIVE_RESUMABLE_CHUNK_BYTES) / CHUNK_ALIGN_BYTES) * CHUNK_ALIGN_BYTES);
  const payload = Buffer.from(
    JSON.stringify({
      remotePath: String(remotePath || ''),
      uploadUrl: String(uploadUrl || ''),
      chunkBytes: aligned,
    }),
    'utf8',
  ).toString('base64');

  return [
    'import base64, json, os, re, time, urllib.error, urllib.request',
    `cfg = json.loads(base64.b64decode("${payload}").decode("utf-8"))`,
    'path = cfg["remotePath"]',
    'url = cfg["uploadUrl"]',
    'chunk_size = int(cfg["chunkBytes"])',
    'total = os.path.getsize(path)',
    'class _NoRedirect(urllib.request.HTTPRedirectHandler):',
    '    def redirect_request(self, req, fp, code, msg, headers, newurl):',
    '        return None',
    '_opener = urllib.request.build_opener(_NoRedirect())',
    'def _query_offset():',
    '    for _q_attempt in range(4):',
    '        req = urllib.request.Request(url, data=b"", method="PUT")',
    '        req.add_header("Content-Length", "0")',
    '        req.add_header("Content-Range", f"bytes */{total}")',
    '        try:',
    '            with _opener.open(req, timeout=30) as resp:',
    '                body = resp.read().decode("utf-8", "replace")',
    '                return ("done", body)',
    '        except urllib.error.HTTPError as e:',
    '            if e.code == 308:',
    '                rng = e.headers.get("Range") or e.headers.get("range") or ""',
    '                m = re.search(r"bytes=\\d+-(\\d+)", rng)',
    '                return ("resume", int(m.group(1)) + 1 if m else 0)',
    '            if e.code in (429, 500, 502, 503, 504) and _q_attempt < 3:',
    '                time.sleep(min(8, 2 ** _q_attempt))',
    '                continue',
    '            raise',
    '        except (urllib.error.URLError, TimeoutError):',
    '            if _q_attempt < 3:',
    '                time.sleep(min(8, 2 ** _q_attempt))',
    '                continue',
    '            raise',
    'offset = 0',
    'attempts = 0',
    'result_body = ""',
    'with open(path, "rb") as f:',
    '    while offset < total:',
    '        f.seek(offset)',
    '        data = f.read(chunk_size)',
    '        if not data:',
    '            break',
    '        end = offset + len(data) - 1',
    '        attempts += 1',
    '        req = urllib.request.Request(url, data=data, method="PUT")',
    '        req.add_header("Content-Length", str(len(data)))',
    '        req.add_header("Content-Range", f"bytes {offset}-{end}/{total}")',
    '        try:',
    '            with _opener.open(req, timeout=180) as resp:',
    '                if resp.status in (200, 201):',
    '                    result_body = resp.read().decode("utf-8", "replace")',
    '                    offset = total',
    '                    attempts = 0',
    '                    break',
    '                offset = end + 1',
    '                attempts = 0',
    '        except urllib.error.HTTPError as e:',
    '            if e.code == 308:',
    '                rng = e.headers.get("Range") or e.headers.get("range") or ""',
    '                m = re.search(r"bytes=\\d+-(\\d+)", rng)',
    '                next_offset = int(m.group(1)) + 1 if m else 0',
    '                if next_offset > offset:',
    '                    offset = next_offset',
    '                    attempts = 0',
    '                elif attempts < 4:',
    '                    time.sleep(min(8, 2 ** (attempts - 1)))',
    '                    st, val = _query_offset()',
    '                    if st == "done":',
    '                        result_body = val',
    '                        offset = total',
    '                        break',
    '                    if val > offset:',
    '                        offset = val',
    '                        attempts = 0',
    '                    else:',
    '                        offset = val',
    '                else:',
    '                    raise',
    '                continue',
    '            if e.code in (429, 500, 502, 503, 504) and attempts < 4:',
    '                time.sleep(min(8, 2 ** (attempts - 1)))',
    '                st, val = _query_offset()',
    '                if st == "done":',
    '                    result_body = val',
    '                    offset = total',
    '                    break',
    '                if val > offset:',
    '                    attempts = 0',
    '                offset = val',
    '                continue',
    '            raise',
    '        except Exception:',
    '            if attempts < 4:',
    '                time.sleep(min(8, 2 ** (attempts - 1)))',
    '                st, val = _query_offset()',
    '                if st == "done":',
    '                    result_body = val',
    '                    offset = total',
    '                    break',
    '                if val > offset:',
    '                    attempts = 0',
    '                offset = val',
    '                continue',
    '            raise',
    'parsed = {}',
    'if result_body.strip():',
    '    try:',
    '        parsed = json.loads(result_body)',
    '    except Exception:',
    '        parsed = {}',
    'print("MS_DRIVE_UPLOAD_RESULT:" + json.dumps({"ok": bool(parsed.get("id")), "fileId": parsed.get("id", ""), "name": parsed.get("name", os.path.basename(path)), "size": int(parsed.get("size") or total), "webViewLink": parsed.get("webViewLink", "")}))',
    '',
  ].join('\n');
}

function parseMarkerJson(stdout, marker) {
  const lines = String(stdout || '').split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith(marker)) {
      try {
        return JSON.parse(line.slice(marker.length));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function uploadColabFileDirectToDrive(
  cliManager,
  {
    session,
    remotePath,
    filename = '',
    folderId = '',
    folderName = DEFAULT_COLAB_DRIVE_FOLDER_NAME,
    quotaProject = '',
    authMode = 'oauth2',
    timeoutSec = 300,
    secrets = [],
    fetchImpl = fetch,
    gcloudRunner = null,
    signal = undefined,
  } = {},
) {
  const sCheck = validateColabSessionName(session);
  if (!sCheck.ok) return { ok: false, errorCode: 'invalid_input', error: sCheck.error };
  const pCheck = validateColabRemotePath(remotePath, { forDelete: false });
  if (!pCheck.ok) return { ok: false, errorCode: 'invalid_input', error: pCheck.error };

  const safeSecrets = Array.isArray(secrets) ? [...secrets] : [];
  const statPayload = Buffer.from(JSON.stringify({ remotePath: pCheck.value }), 'utf8').toString('base64');
  const statCode = [
    'import base64, json, os',
    `cfg = json.loads(base64.b64decode("${statPayload}").decode("utf-8"))`,
    'p = cfg["remotePath"]',
    'exists = os.path.isfile(p)',
    'size = os.path.getsize(p) if exists else 0',
    'print("MS_DRIVE_STAT:" + json.dumps({"exists": exists, "size": size, "name": os.path.basename(p)}))',
  ].join('\n');

  const statRes = await execColabCode(cliManager, {
    session: sCheck.value,
    code: statCode,
    timeoutSec: 20,
    authMode,
    secrets: safeSecrets,
    signal,
  });
  if (!statRes.ok) {
    return { ok: false, errorCode: statRes.errorCode || 'query_failed', error: statRes.error || 'Failed to inspect remote file.' };
  }
  const statData = parseMarkerJson(statRes.stdout, 'MS_DRIVE_STAT:');
  if (!statData?.exists) {
    return { ok: false, errorCode: 'not_found', error: `Remote file not found: ${pCheck.value}` };
  }
  const fileSizeBytes = Number(statData.size);
  if (!Number.isInteger(fileSizeBytes) || fileSizeBytes <= 0) {
    return { ok: false, errorCode: 'invalid_input', error: 'Remote file is empty and cannot be uploaded.' };
  }

  let accessToken = '';
  let uploadUrl = '';
  let resolvedFolderId = '';
  let createdFolder = false;
  try {
    if (signal?.aborted) {
      return { ok: false, errorCode: 'aborted', error: 'Upload cancelled.' };
    }
    const auth = await fetchAdcTokenAndProject({ quotaProject, gcloudRunner, signal });
    if (!auth.ok) {
      return { ok: false, errorCode: auth.errorCode, error: auth.error };
    }
    accessToken = auth.accessToken;
    safeSecrets.push(accessToken);

    if (signal?.aborted) {
      return { ok: false, errorCode: 'aborted', error: 'Upload cancelled.' };
    }
    const folderRes = await ensureDriveOutputFolder({
      accessToken,
      quotaProject: auth.quotaProject,
      folderId,
      folderName,
      fetchImpl,
      signal,
    });
    if (!folderRes.ok) {
      return { ok: false, errorCode: folderRes.errorCode, error: folderRes.error };
    }
    resolvedFolderId = folderRes.folderId;
    createdFolder = Boolean(folderRes.created);

    if (signal?.aborted) {
      return { ok: false, errorCode: 'aborted', error: 'Upload cancelled.' };
    }
    const finalFilename = String(filename || statData.name || basename(pCheck.value)).trim();
    const mimeType = inferMimeTypeFromPath(finalFilename || pCheck.value);
    const initRes = await initiateDriveResumableUpload({
      accessToken,
      quotaProject: auth.quotaProject,
      filename: finalFilename,
      mimeType,
      fileSizeBytes,
      folderId: resolvedFolderId,
      fetchImpl,
      signal,
    });
    if (!initRes.ok) {
      return { ok: false, errorCode: initRes.errorCode, error: initRes.error };
    }
    uploadUrl = initRes.uploadUrl;
    if (uploadUrl) safeSecrets.push(uploadUrl);
  } finally {
    // Drop short-lived access token immediately before invoking the Colab VM
    accessToken = '';
  }

  if (signal?.aborted) {
    return { ok: false, errorCode: 'aborted', error: 'Upload cancelled.' };
  }
  const pyCode = buildColabVmResumableUploadPython({
    remotePath: pCheck.value,
    uploadUrl,
    chunkBytes: DRIVE_RESUMABLE_CHUNK_BYTES,
  });
  const execRes = await execColabCode(cliManager, {
    session: sCheck.value,
    code: pyCode,
    timeoutSec: Math.max(30, Math.min(300, Number(timeoutSec) || 300)),
    authMode,
    secrets: safeSecrets,
    signal,
  });
  if (!execRes.ok) {
    return {
      ok: false,
      errorCode: execRes.errorCode || 'upload_failed',
      error: safeShortMessage(redactSecrets(execRes.error || execRes.stderr || 'Direct Drive upload failed.', safeSecrets), safeSecrets, 260),
    };
  }
  const parsed = parseMarkerJson(execRes.stdout, 'MS_DRIVE_UPLOAD_RESULT:');
  if (!parsed?.ok) {
    return {
      ok: false,
      errorCode: 'upload_failed',
      error: 'Direct Drive upload did not return a valid file ID.',
    };
  }
  return {
    ok: true,
    fileId: String(parsed.fileId || ''),
    name: String(parsed.name || ''),
    size: Number(parsed.size || fileSizeBytes),
    webViewLink: String(parsed.webViewLink || ''),
    folderId: resolvedFolderId,
    createdFolder,
    errorCode: '',
    error: '',
  };
}
