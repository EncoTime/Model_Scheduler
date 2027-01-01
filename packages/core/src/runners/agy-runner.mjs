/**
 * Official Antigravity CLI (`agy`) adapter:
 * - Uses unmodified official `agy` binary in headless mode (`agy -p`)
 * - Injects MODEL_SCHEDULER_DEPTH to hard-prevent recursive scheduling loops
 * - Provides `agy usage --json` and `agy models` queries
 */

import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { extractAgyUsagePayload, parseAgyUsageDetails } from '../agy-quota.mjs';
import { parseAgyModelsOutput } from '../catalog.mjs';
import { redactSecrets, safeShortMessage } from '../redactor.mjs';
import {
  buildAgyIsolatedEnv,
  extractDeepErrorCode,
  extractDeepErrorMessage,
  extractDeepErrorStatus,
  extractDeepErrorType,
  extractErrorArrayText,
  extractObjectHttpStatus,
  firstMeaningfulText,
  firstNonEmptyString,
  hasFailedHttpStatus,
  hasMeaningfulErrorValue,
  nextRecursionDepth,
  resolveChildTimeoutBudget,
  resolveSafeHomedir,
  runChildProcess,
} from './base.mjs';

function parseBooleanSetting(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value !== 0 : false;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return false;
    return !/^(?:0|false|no|off|null|undefined)$/u.test(trimmed);
  }
  return Boolean(value);
}

export function readAgyCliSettings(homeDir = '', env = process.env) {
  let parsed = {};
  try {
    const resolvedHome = String(homeDir || '').trim() || resolveSafeHomedir();
    if (resolvedHome) {
      const settingsPath = join(resolvedHome, '.gemini', 'antigravity-cli', 'settings.json');
      const raw = readFileSync(settingsPath, 'utf8');
      const json = JSON.parse(raw);
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        parsed = json;
      }
    }
  } catch {
    parsed = {};
  }

  const modelProvider = String(parsed.modelProvider ?? parsed.model_provider ?? parsed.provider ?? '').trim();
  const useG1Credits = parseBooleanSetting(
    parsed.useG1Credits ??
      parsed.use_g1_credits ??
      parsed.g1Credits ??
      parsed.enableG1Credits ??
      parsed.credits?.enabled ??
      false,
  );
  const hasGeminiApiKeyEnv = Boolean(String(env?.GEMINI_API_KEY ?? '').trim());
  const hasAdcAuth = Boolean(
    String(env?.AGY_ADC_AUTH ?? '').trim() &&
      !/^(?:0|false|no|off)$/iu.test(String(env.AGY_ADC_AUTH).trim()),
  );

  let authMode = 'account';
  if (/^(?:gemini(?:[-_]?api(?:[-_]?key)?)?|api[-_]?key)$/iu.test(modelProvider)) {
    authMode = 'gemini_api_key';
  } else if (
    /^(?:adc|vertex(?:[-_]?ai)?|google[-_]?adc)$/iu.test(modelProvider) ||
    hasAdcAuth
  ) {
    authMode = 'adc';
  }

  return { modelProvider, useG1Credits, hasGeminiApiKeyEnv, hasAdcAuth, authMode };
}

export async function sweepStaleAgyTmp(dataDir, maxAgeMs = 24 * 60 * 60 * 1000) {
  const baseDataDir = dataDir || process.env.MODEL_SCHEDULER_DATA_DIR || '';
  if (!baseDataDir) return;
  const agyScratchBase = join(baseDataDir, '.agy-tmp');
  try {
    const entries = await readdir(agyScratchBase);
    const now = Date.now();
    await Promise.all(
      entries
        .filter((name) => name.startsWith('prompt-'))
        .map(async (name) => {
          const full = join(agyScratchBase, name);
          try {
            const st = await stat(full);
            if (now - st.mtimeMs > maxAgeMs) {
              await rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
            }
          } catch {
            // ignore concurrent removal
          }
        }),
    );
  } catch {
    // scratch base does not exist yet
  }
}

const AGY_NOT_SIGNED_IN_RE =
  /please\s+sign\s+in|not\s+(?:signed|logged)\s+in|launch\s+the\s+cli\s+without\s+arguments\s+to\s+sign\s+in|sign\s+in\s+to\s+view\s+account\s+usage/iu;

export function isAgyNotSignedInMessage(text) {
  return AGY_NOT_SIGNED_IN_RE.test(String(text ?? ''));
}

export async function fetchAgyUsageFromCli(cliManager) {
  const cliSettings = readAgyCliSettings();
  const cliCreditsEnabled = Boolean(cliSettings.useG1Credits);
  const cli = await cliManager.resolveExecutable('agy');
  if (!cli) {
    return {
      ok: false,
      groups: [],
      authMode: cliSettings.authMode,
      cliCreditsEnabled,
      overageEnabled: false,
      credits: null,
      errorCode: 'cli_missing',
      error: 'Antigravity CLI (agy) is not installed.',
    };
  }
  if (cliSettings.authMode === 'gemini_api_key') {
    return {
      ok: true,
      groups: [],
      authMode: 'gemini_api_key',
      cliCreditsEnabled,
      overageEnabled: false,
      credits: null,
      errorCode: '',
      error: '',
    };
  }
  const agySecrets = process.env.GEMINI_API_KEY ? [process.env.GEMINI_API_KEY] : [];
  const res = await runChildProcess({
    executable: cli.executable,
    args: ['usage', '--json'],
    cwd: tmpdir(),
    env: buildAgyIsolatedEnv({}, process.env, { preserveGeminiApiKey: false }),
    timeoutMs: 25_000,
    secrets: agySecrets,
  });
  const details = parseAgyUsageDetails(res.stdout);
  const diagText = `${res.stdout}\n${res.stderr}\n${res.error}`;
  const affirmativeGeminiApiKeyModeRe =
    /(?:using|in|active|enabled|configured(?:\s+for|\s+with)?|authenticated\s+with|mode\s*[:=]\s*)\s*[^\n]{0,30}(?:gemini\s+api\s+key|api[\s_-]*key\s+mode)|(?:gemini\s+api\s+key|api[\s_-]*key\s+mode)\s*(?:is\s+)?(?:active|enabled|in\s+use)/iu;
  const negatedGeminiApiKeyModeRe =
    /(?:gemini\s+api\s+key|api[\s_-]*key\s+mode)\s*(?:is\s+)?(?:disabled|inactive|not\s+(?:active|enabled|in\s+use|configured|set))|(?:not|no)\s+using\s+(?:gemini\s+api\s+key|api[\s_-]*key\s+mode)/iu;
  if (
    details.authMode === 'gemini_api_key' ||
    (!details.authMode &&
      affirmativeGeminiApiKeyModeRe.test(diagText) &&
      !negatedGeminiApiKeyModeRe.test(diagText))
  ) {
    return {
      ok: true,
      groups: [],
      authMode: 'gemini_api_key',
      cliCreditsEnabled,
      overageEnabled: false,
      credits: null,
      errorCode: '',
      error: '',
    };
  }
  if (!res.ok) {
    const errText = safeShortMessage(res.stderr || res.stdout || res.error || 'agy usage failed', agySecrets, 200);
    return {
      ok: false,
      groups: [],
      authMode: cliSettings.authMode,
      cliCreditsEnabled,
      overageEnabled: false,
      credits: null,
      errorCode: isAgyNotSignedInMessage(diagText) ? 'not_signed_in' : 'query_failed',
      error: errText,
    };
  }
  const resolvedAuthMode = details.authMode || cliSettings.authMode;
  const usagePayload = extractAgyUsagePayload(res.stdout);
  const statusStr = String(usagePayload?.status ?? '').trim().toLowerCase();
  const hasPayloadError = Boolean(
    usagePayload &&
      typeof usagePayload === 'object' &&
      !Array.isArray(usagePayload) &&
      (statusStr === 'error' ||
        statusStr === 'failed' ||
        usagePayload.is_error === true ||
        hasMeaningfulErrorValue(usagePayload.error) ||
        hasMeaningfulErrorValue(usagePayload.errors) ||
        (extractDeepErrorStatus(usagePayload) ?? 0) >= 400 ||
        (extractDeepErrorStatus(usagePayload.data) ?? 0) >= 400),
  );
  const exitZeroNotSignedIn =
    details.groups.length === 0 &&
    resolvedAuthMode !== 'gemini_api_key' &&
    resolvedAuthMode !== 'adc' &&
    isAgyNotSignedInMessage(diagText);
  if (hasPayloadError || exitZeroNotSignedIn) {
    const rawErr =
      (usagePayload ? extractDeepErrorMessage(usagePayload) : '') ||
      (hasMeaningfulErrorValue(usagePayload?.errors) ? extractErrorArrayText(usagePayload.errors) : '') ||
      res.stderr ||
      res.stdout ||
      'agy usage failed';
    const errText = safeShortMessage(rawErr, agySecrets, 200);
    return {
      ok: false,
      groups: [],
      authMode: resolvedAuthMode,
      cliCreditsEnabled,
      overageEnabled: false,
      credits: null,
      errorCode: isAgyNotSignedInMessage(`${rawErr}\n${diagText}`) ? 'not_signed_in' : 'query_failed',
      error: errText,
    };
  }
  return {
    ok: true,
    groups: details.groups,
    authMode: resolvedAuthMode,
    cliCreditsEnabled,
    overageEnabled: Boolean(details.overageEnabled),
    credits: details.credits ?? null,
    errorCode: '',
    error:
      details.groups.length === 0 && resolvedAuthMode === 'account'
        ? 'agy usage returned no quota rows (may be using Gemini API key mode).'
        : '',
  };
}

export async function fetchAgyModelsFromCli(cliManager) {
  const cli = await cliManager.resolveExecutable('agy');
  if (!cli) {
    return { ok: false, models: [], error: 'Antigravity CLI (agy) is not installed.' };
  }
  const cliSettings = readAgyCliSettings();
  const agySecrets = process.env.GEMINI_API_KEY ? [process.env.GEMINI_API_KEY] : [];
  const res = await runChildProcess({
    executable: cli.executable,
    args: ['models'],
    cwd: tmpdir(),
    env: buildAgyIsolatedEnv({}, process.env, { preserveGeminiApiKey: cliSettings.authMode === 'gemini_api_key' }),
    timeoutMs: 20_000,
    secrets: agySecrets,
  });
  if (!res.ok) {
    return {
      ok: false,
      models: [],
      error: safeShortMessage(res.stderr || res.stdout || res.error || 'agy models failed', agySecrets, 200),
    };
  }
  return {
    ok: true,
    models: parseAgyModelsOutput(res.stdout),
    error: '',
  };
}

function isAgyJsonEnvelope(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      (typeof obj.response === 'string' ||
        typeof obj.status === 'string' ||
        extractObjectHttpStatus(obj) !== null ||
        typeof obj.error === 'string' ||
        obj.error === true ||
        (typeof obj.error === 'number' && Number.isFinite(obj.error) && obj.error !== 0) ||
        Array.isArray(obj.errors) ||
        (obj.error && typeof obj.error === 'object') ||
        (extractDeepErrorStatus(obj.data) ?? 0) >= 400 ||
        (obj.usage && typeof obj.usage === 'object')),
  );
}

/**
 * Parse the last valid structured `AGY_ERROR: {...}` line emitted on stderr by `agy 1.6.3+`.
 */
export function parseAgyErrorStderr(stderr) {
  const raw = String(stderr ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, '');
  if (!raw.includes('AGY_ERROR:')) return null;
  let last = null;
  for (const line of raw.split(/[\r\n]+/u)) {
    let searchFrom = 0;
    let markerIdx;
    while ((markerIdx = line.indexOf('AGY_ERROR:', searchFrom)) !== -1) {
      const afterMarker = line.slice(markerIdx + 'AGY_ERROR:'.length);
      const braceStart = afterMarker.indexOf('{');
      if (braceStart === -1) break;
      let depth = 0;
      let inStr = false;
      let escaped = false;
      let braceEnd = -1;
      for (let i = braceStart; i < afterMarker.length; i++) {
        const ch = afterMarker[i];
        if (inStr) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            braceEnd = i;
            break;
          }
        }
      }
      if (braceEnd === -1) {
        searchFrom = markerIdx + 'AGY_ERROR:'.length;
        continue;
      }
      let obj;
      try {
        obj = JSON.parse(afterMarker.slice(braceStart, braceEnd + 1));
      } catch {
        searchFrom = markerIdx + 'AGY_ERROR:'.length;
        continue;
      }
      searchFrom = markerIdx + 'AGY_ERROR:'.length + braceEnd + 1;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const rawStatus =
        typeof obj.status === 'string'
          ? obj.status.trim()
          : typeof obj.status === 'number' && Number.isFinite(obj.status)
            ? String(obj.status)
            : '';
      const shortError =
        (typeof obj.short_error === 'string' ? obj.short_error.trim() : '') ||
        (typeof obj.message === 'string' ? obj.message.trim() : '') ||
        (typeof obj.detail === 'string' ? obj.detail.trim() : '');
      const retryable = typeof obj.retryable === 'boolean' ? obj.retryable : null;
      const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
      if (!shortError && !rawStatus && retryable === null && !reason) continue;
      last = {
        shortError,
        status: rawStatus,
        retryable,
        reason,
      };
    }
  }
  return last;
}

/**
 * Parse Antigravity CLI (`agy`) output from either `stream-json` NDJSON or legacy single-object JSON,
 * optionally enriched with `AGY_ERROR` metadata parsed from stderr.
 */
export function parseAgyOutput(stdout, stderr = '') {
  const raw = String(stdout ?? '');
  const trimmed = raw.trim();
  const agyError = parseAgyErrorStderr(stderr);
  let lastResult = null;
  let lastLegacy = null;
  let lastEventError = '';
  let sawOuterTimeout = false;
  let lastStepUsage = null;
  let sawStructuredEvent = false;
  const deltaChunks = [];

  const extractAgyEventError = (ev) => {
    if (!ev || typeof ev !== 'object') return '';
    const hasMeaningfulError = ev.error !== true && hasMeaningfulErrorValue(ev.error);
    const rawErr = hasMeaningfulError ? ev.error : ev.message ?? ev.msg ?? ev.detail;
    if (typeof rawErr === 'string' && rawErr.trim()) return rawErr.trim();
    if (typeof rawErr === 'number' && Number.isFinite(rawErr) && rawErr !== 0) {
      return (
        firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
        extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
        firstMeaningfulText(ev.message, ev.msg, ev.detail) ||
        extractErrorArrayText(ev.errors) ||
        String(rawErr)
      );
    }
    if (Array.isArray(rawErr)) {
      return (
        extractErrorArrayText(rawErr, 0, new Set(), { descriptiveOnly: true }) ||
        firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
        extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
        firstMeaningfulText(ev.message, ev.msg, ev.detail) ||
        extractErrorArrayText(rawErr) ||
        extractErrorArrayText(ev.errors) ||
        'Antigravity CLI error event'
      );
    }
    if (rawErr && typeof rawErr === 'object') {
      return (
        extractDeepErrorMessage(rawErr, 0, new Set(), { descriptiveOnly: true }) ||
        firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
        extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
        extractDeepErrorMessage(rawErr) ||
        firstMeaningfulText(ev.message, ev.msg, ev.detail) ||
        extractDeepErrorCode(rawErr) ||
        extractDeepErrorType(rawErr) ||
        extractErrorArrayText(ev.errors) ||
        agyError?.shortError ||
        (hasMeaningfulErrorValue(rawErr) ? JSON.stringify(rawErr) : '') ||
        'Antigravity CLI error event'
      );
    }
    const dHttp = extractObjectHttpStatus(ev);
    const evHttp = (dHttp !== null && dHttp >= 400 ? dHttp : null) ?? extractDeepErrorStatus(ev.data);
    return (
      firstMeaningfulText(ev.message, ev.msg, ev.detail) ||
      extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
      extractDeepErrorMessage(ev.data) ||
      extractErrorArrayText(ev.errors) ||
      agyError?.shortError ||
      (evHttp !== null && evHttp >= 400
        ? `Antigravity CLI returned HTTP ${evHttp}.`
        : 'Antigravity CLI returned an error event.')
    );
  };

  if (trimmed) {
    let parsedWhole = false;
    if (trimmed.startsWith('{')) {
      try {
        const whole = JSON.parse(trimmed);
        if (whole && typeof whole === 'object' && !Array.isArray(whole)) {
          if (whole.event === 'error') {
            lastEventError = extractAgyEventError(whole);
            sawStructuredEvent = true;
            parsedWhole = true;
          } else if (whole.event === 'result' && whole.result && typeof whole.result === 'object' && !Array.isArray(whole.result)) {
            lastResult = whole.result;
            const outerStatusUpper = String(whole.status || '').trim().toUpperCase();
            const isOuterTimeout = outerStatusUpper === 'TIMEOUT' || outerStatusUpper === 'DEADLINE_EXCEEDED';
            if (isOuterTimeout) sawOuterTimeout = true;
            if (
              hasMeaningfulErrorValue(whole.error) ||
              hasMeaningfulErrorValue(whole.errors) ||
              hasFailedHttpStatus(whole) ||
              (extractDeepErrorStatus(whole.data) ?? 0) >= 400 ||
              whole.is_error === true ||
              whole.isError === true ||
              isOuterTimeout ||
              outerStatusUpper === 'ERROR' ||
              outerStatusUpper === 'FAILED' ||
              outerStatusUpper === 'CANCELLED' ||
              outerStatusUpper === 'CANCELED'
            ) {
              lastEventError =
                isOuterTimeout && !hasMeaningfulErrorValue(whole.error) && !hasMeaningfulErrorValue(whole.errors) && !firstMeaningfulText(whole.message, whole.msg, whole.detail)
                  ? 'Antigravity CLI timed out.'
                  : extractAgyEventError(whole);
            }
            sawStructuredEvent = true;
            parsedWhole = true;
          } else if (isAgyJsonEnvelope(whole)) {
            lastLegacy = whole;
            sawStructuredEvent = true;
            parsedWhole = true;
          } else if (typeof whole.event === 'string' && whole.event.trim() && whole.event !== 'step_update') {
            sawStructuredEvent = true;
            parsedWhole = true;
          }
        }
      } catch {
        // Fall through to NDJSON line scan
      }
    }

    if (!parsedWhole) {
      for (const line of trimmed.split(/\r?\n/u)) {
        const t = line.trim();
        if (!t.startsWith('{') || !t.endsWith('}')) continue;
        let ev;
        try {
          ev = JSON.parse(t);
        } catch {
          continue;
        }
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
        if (ev.event === 'error') {
          lastEventError = extractAgyEventError(ev);
          sawStructuredEvent = true;
          continue;
        }
        if (ev.event === 'result' && ev.result && typeof ev.result === 'object' && !Array.isArray(ev.result)) {
          lastResult = ev.result;
          const outerStatusUpper = String(ev.status || '').trim().toUpperCase();
          const isOuterTimeout = outerStatusUpper === 'TIMEOUT' || outerStatusUpper === 'DEADLINE_EXCEEDED';
          if (isOuterTimeout) sawOuterTimeout = true;
          const outerHasError =
            hasMeaningfulErrorValue(ev.error) ||
            hasMeaningfulErrorValue(ev.errors) ||
            hasFailedHttpStatus(ev) ||
            (extractDeepErrorStatus(ev.data) ?? 0) >= 400 ||
            ev.is_error === true ||
            ev.isError === true ||
            isOuterTimeout ||
            outerStatusUpper === 'ERROR' ||
            outerStatusUpper === 'FAILED' ||
            outerStatusUpper === 'CANCELLED' ||
            outerStatusUpper === 'CANCELED';
          const resultStatusUpper = String(ev.result.status || '').trim().toUpperCase();
          const resultHasError =
            hasMeaningfulErrorValue(ev.result.error) ||
            hasMeaningfulErrorValue(ev.result.errors) ||
            ev.result.is_error === true ||
            ev.result.isError === true ||
            resultStatusUpper === 'TIMEOUT' ||
            resultStatusUpper === 'DEADLINE_EXCEEDED';
          const hasResultText =
            typeof ev.result.response === 'string' && ev.result.response.trim().length > 0;
          const resultFailedHttp = hasFailedHttpStatus(ev.result) || (extractDeepErrorStatus(ev.result.data) ?? 0) >= 400;
          if (outerHasError) {
            lastEventError =
              isOuterTimeout && !hasMeaningfulErrorValue(ev.error) && !hasMeaningfulErrorValue(ev.errors) && !firstMeaningfulText(ev.message, ev.msg, ev.detail)
                ? 'Antigravity CLI timed out.'
                : extractAgyEventError(ev);
          } else if (
            !resultHasError &&
            !resultFailedHttp &&
            hasResultText &&
            (resultStatusUpper === 'SUCCESS' || resultStatusUpper === '200' || !resultStatusUpper)
          ) {
            lastEventError = '';
          }
          sawStructuredEvent = true;
          continue;
        }
        if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
          sawStructuredEvent = true;
          if (typeof ev.step_update.text_delta === 'string') {
            deltaChunks.push(ev.step_update.text_delta);
          }
          if (ev.step_update.usage && typeof ev.step_update.usage === 'object') {
            lastStepUsage = ev.step_update.usage;
          }
          continue;
        }
        if (isAgyJsonEnvelope(ev)) {
          lastLegacy = ev;
          sawStructuredEvent = true;
        } else if (typeof ev.event === 'string' && ev.event.trim()) {
          sawStructuredEvent = true;
        }
      }
    }
  }

  const parsed = lastResult || lastLegacy;
  const responseText = typeof parsed?.response === 'string' ? parsed.response : '';
  const deltaText = deltaChunks.join('');
  const sawStructured = Boolean(sawStructuredEvent || parsed || deltaChunks.length > 0 || lastStepUsage);
  const output = responseText ? responseText : deltaText ? deltaText : sawStructured ? '' : raw;
  const usage = parsed?.usage || lastStepUsage || null;
  const parsedStatus = String(parsed?.status || '').trim().toUpperCase();
  const parsedIsErrorFlag = parsed?.is_error === true || parsed?.isError === true;
  const parsedDescriptiveResultError =
    parsed?.error === true || parsedIsErrorFlag
      ? firstNonEmptyString(parsed.message, parsed.msg, parsed.detail) ||
        extractErrorArrayText(parsed.errors, 0, new Set(), { descriptiveOnly: true })
      : hasMeaningfulErrorValue(parsed?.error)
        ? typeof parsed.error === 'number'
          ? firstNonEmptyString(parsed.message, parsed.msg, parsed.detail) ||
            extractErrorArrayText(parsed.errors, 0, new Set(), { descriptiveOnly: true })
          : extractDeepErrorMessage(parsed.error, 0, new Set(), { descriptiveOnly: true }) ||
            firstNonEmptyString(parsed.message, parsed.msg, parsed.detail) ||
            extractErrorArrayText(parsed.errors, 0, new Set(), { descriptiveOnly: true })
        : hasMeaningfulErrorValue(parsed?.errors)
          ? extractErrorArrayText(parsed.errors, 0, new Set(), { descriptiveOnly: true }) ||
            firstNonEmptyString(parsed.message, parsed.msg, parsed.detail)
          : parsed &&
              typeof parsed.error === 'string' &&
              !responseText.trim() &&
              parsedStatus !== 'SUCCESS'
            ? firstNonEmptyString(parsed.message, parsed.msg, parsed.detail)
            : parsedStatus === 'ERROR' || parsedStatus === 'FAILED' || parsedStatus === 'CANCELLED' || parsedStatus === 'CANCELED'
              ? firstNonEmptyString(parsed.message, parsed.msg, parsed.detail)
              : '';
  const parsedHttpStatus = (() => {
    const d = extractObjectHttpStatus(parsed);
    if (d !== null && d >= 400) return d;
    const dd = extractDeepErrorStatus(parsed?.data);
    if (dd !== null && dd >= 400) return dd;
    return d ?? dd;
  })();
  const parsedHasFailedHttp = parsedHttpStatus !== null && parsedHttpStatus >= 400;
  const isErrorEnvelope =
    parsed?.error === true ||
    parsedIsErrorFlag ||
    parsedHasFailedHttp ||
    hasMeaningfulErrorValue(parsed?.error) ||
    hasMeaningfulErrorValue(parsed?.errors) ||
    (parsed && typeof parsed.error === 'string' && !responseText.trim() && parsedStatus !== 'SUCCESS') ||
    parsedStatus === 'ERROR' ||
    parsedStatus === 'FAILED' ||
    parsedStatus === 'CANCELLED' ||
    parsedStatus === 'CANCELED';
  const parsedFallbackResultError =
    (hasMeaningfulErrorValue(parsed?.error) && parsed?.error !== true && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
      ? extractDeepErrorMessage(parsed.error)
      : '') ||
    (parsedHasFailedHttp ? extractDeepErrorMessage(parsed?.data, 0, new Set(), { descriptiveOnly: true }) || extractDeepErrorMessage(parsed?.data) : '') ||
    (isErrorEnvelope ? firstMeaningfulText(parsed?.message, parsed?.msg, parsed?.detail) : '') ||
    (hasMeaningfulErrorValue(parsed?.error) && parsed?.error !== true
      ? typeof parsed.error === 'number' && Number.isFinite(parsed.error) && parsed.error !== 0
        ? String(parsed.error)
        : Array.isArray(parsed.error)
          ? extractErrorArrayText(parsed.error)
          : typeof parsed.error === 'object'
            ? extractDeepErrorCode(parsed.error) || extractDeepErrorType(parsed.error) || agyError?.shortError || JSON.stringify(parsed.error)
            : ''
      : '') ||
    (hasMeaningfulErrorValue(parsed?.errors) ? extractErrorArrayText(parsed.errors) : '') ||
    (parsedStatus === 'ERROR' || parsedStatus === 'FAILED' || parsedStatus === 'CANCELLED' || parsedStatus === 'CANCELED'
      ? extractDeepErrorType(parsed?.error)
      : '');
  const parsedGenericResultError =
    parsed?.error === true || parsedIsErrorFlag || parsedStatus === 'ERROR' || parsedStatus === 'FAILED' || parsedHasFailedHttp
      ? parsedHasFailedHttp
        ? `Antigravity CLI returned HTTP ${parsedHttpStatus}.`
        : 'Antigravity CLI returned an error result.'
      : parsedStatus === 'CANCELLED' || parsedStatus === 'CANCELED'
        ? 'Antigravity CLI cancelled the request.'
        : '';
  const parsedError =
    parsedDescriptiveResultError ||
    lastEventError ||
    parsedFallbackResultError ||
    (parsedGenericResultError ? agyError?.shortError || parsedGenericResultError : '');
  const finishedReason = String(parsed?.finished_reason || '').trim().toLowerCase();
  const agyErrorReason = String(agyError?.reason || '').trim().toLowerCase();
  const agyErrorStatus = String(agyError?.status || '').trim().toUpperCase();
  const isHardPrintTimeout =
    sawOuterTimeout ||
    finishedReason === 'print_timeout' ||
    finishedReason === 'timeout' ||
    finishedReason === 'deadline_exceeded' ||
    parsedStatus === 'TIMEOUT' ||
    parsedStatus === 'DEADLINE_EXCEEDED' ||
    agyErrorReason === 'print_timeout' ||
    ((agyErrorStatus === 'DEADLINE_EXCEEDED' || /timeout/iu.test(agyErrorReason)) &&
      agyError?.retryable === false);
  const hasNonEmptyOutput = Boolean(responseText.trim() || deltaText.trim());
  const isCleanSuccess =
    Boolean(parsed) &&
    hasNonEmptyOutput &&
    !parsedHasFailedHttp &&
    (parsedStatus === 'SUCCESS' || parsedStatus === '200' || !parsedStatus) &&
    !parsedError &&
    !isHardPrintTimeout;
  const effectiveAgyError = isCleanSuccess ? null : agyError;
  const isUpstreamRequestTimeout =
    !isHardPrintTimeout &&
    !isCleanSuccess &&
    (agyErrorStatus === 'DEADLINE_EXCEEDED' || /timeout/iu.test(agyErrorReason)) &&
    agyError?.retryable === true;
  const agyReportedTimeout = Boolean(isHardPrintTimeout || isUpstreamRequestTimeout);
  const agyTimeoutReason = isHardPrintTimeout ? 'hard_cap' : '';

  return {
    parsed,
    output,
    usage,
    parsedError,
    agyReportedTimeout,
    agyTimeoutReason,
    agyError: effectiveAgyError,
  };
}

export async function runAgyTask({
  executable,
  prompt,
  model,
  workspacePath,
  dataDir = '',
  stage,
  timeoutSec = 300,
  signal,
  secrets = [],
  agyExecMode = 'auto',
}) {
  const cliSettings = readAgyCliSettings();
  const env = buildAgyIsolatedEnv(
    {
      MODEL_SCHEDULER_DEPTH: nextRecursionDepth(),
    },
    process.env,
    { preserveGeminiApiKey: cliSettings.authMode === 'gemini_api_key' },
  );
  const trimmedModel = String(model ?? '').trim();
  const execMode = agyExecMode === 'accept-edits' ? 'accept-edits' : 'auto';
  const allSecrets = [...(Array.isArray(secrets) ? secrets : []), process.env.GEMINI_API_KEY].filter(Boolean);

  const guardPrefix =
    stage === 'plan'
      ? '[AGY GUARD] Do not create artifacts, call model-scheduler MCP tools, use web search/fetch, or run shell/terminal commands; use read-only built-in file/search tools only.\n\n'
      : '[AGY GUARD] Do not create artifacts or call model-scheduler MCP tools.\n\n';

  const fullPrompt = guardPrefix + prompt;
  let tempPromptDir = null;
  let cliPromptArg = fullPrompt;
  const budget = resolveChildTimeoutBudget({ timeoutSec, stage, streaming: true });
  const hardSec = Math.max(30, Math.round(budget.timeoutMs / 1000));
  let effectiveHardSec = hardSec;

  try {
    // Windows CreateProcess has a ~32 KB command-line limit, and .cmd wrappers cannot accept multiline argv safely.
    // Always write temporary prompt files outside `workspacePath` (inside `${PLUGIN_DATA}/.agy-tmp` or `os.tmpdir()`)
    // and grant access via `--add-dir` so the user's Git working tree is never polluted.
    const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat|ps1)$/iu.test(String(executable || ''));
    const maxInlinePromptChars = process.platform === 'win32' ? 16_000 : 24_000;
    if (fullPrompt.length > maxInlinePromptChars || (isWinCmd && /[\r\n]/u.test(fullPrompt))) {
      const baseDataDir = dataDir || process.env.MODEL_SCHEDULER_DATA_DIR || '';
      if (baseDataDir) {
        try {
          const agyScratchBase = join(baseDataDir, '.agy-tmp');
          await mkdir(agyScratchBase, { recursive: true, mode: 0o700 });
          tempPromptDir = await mkdtemp(join(agyScratchBase, 'prompt-'));
        } catch {
          tempPromptDir = null;
        }
      }
      if (!tempPromptDir) {
        tempPromptDir = await mkdtemp(join(tmpdir(), 'ms-agy-prompt-'));
      }
      const promptFile = join(tempPromptDir, 'task.md');
      await writeFile(promptFile, fullPrompt, { encoding: 'utf8', mode: 0o600 });
      cliPromptArg = `Read and follow the complete task specification in this file verbatim: ${promptFile}`;
    }

    const buildStage3Args = ({ mode, useSandbox, useNoServer = true }) => {
      const stage3Args = [];
      if (useNoServer) {
        stage3Args.push('--no-server');
      }
      stage3Args.push('--mode', mode);
      if (useSandbox) {
        stage3Args.push('--sandbox');
      }
      stage3Args.push(
        '--disable-slash-commands',
        '--output-format',
        'stream-json',
        '--print-timeout',
        `${Math.max(15, effectiveHardSec)}s`,
      );
      if (tempPromptDir) {
        stage3Args.push('--add-dir', tempPromptDir);
      }
      if (trimmedModel) {
        stage3Args.push('--model', trimmedModel);
      }
      // Note: `--effort` is intentionally omitted for `agy` because all official `agy models` IDs
      // already encode their valid tier suffix (`-low`/`-medium`/`-high`/`-xhigh`), while `Orchestrator`
      // models disallow `--effort` per official Antigravity documentation.
      stage3Args.push('-p', cliPromptArg);
      return stage3Args;
    };

    const sandboxErrRe =
      /sandbox.*(?:unsupported|unavailable|failed|error|not available|incompatible|denied|cannot)|--sandbox.*(?:unknown|invalid|unsupported)|seatbelt|bubblewrap|\bbwrap\b|landlock|unprivileged user namespaces/iu;
    const noServerUnsupportedRe =
      /(?:flags?\s+provided\s+but\s+not\s+defined|unknown\s+(?:long\s+)?flag|unrecognized\s+(?:option|flag))[^\n]*no-server/iu;

    const extractCombinedErr = (outcome) => {
      const outcomeParsed = parseAgyOutput(outcome.stdout, outcome.stderr);
      if (outcome.ok && !outcomeParsed.parsedError) return null;
      return `${outcome.error}\n${outcome.stderr}\n${outcomeParsed.parsedError || ''}`;
    };

    let res;
    if (stage === 'plan') {
      const buildStage2Args = ({ useSandbox, useNoServer = true }) => {
        // NOTE: `--disable-slash-commands` is intentionally omitted in Stage 2: `--mode plan`
        // relies on slash/plan handling; guarded by regression tests — do not re-add it here.
        const planArgs = [];
        if (useNoServer) {
          planArgs.push('--no-server');
        }
        planArgs.push('--mode', 'plan');
        if (useSandbox) {
          planArgs.push('--sandbox');
        }
        planArgs.push('--output-format', 'stream-json', '--print-timeout', `${Math.max(15, effectiveHardSec)}s`);
        if (tempPromptDir) {
          planArgs.push('--add-dir', tempPromptDir);
        }
        if (trimmedModel) {
          planArgs.push('--model', trimmedModel);
        }
        planArgs.push('-p', cliPromptArg);
        return planArgs;
      };
      const runStage2Attempt = (
        opts,
        { timeoutMs = budget.timeoutMs + 15_000, idleTimeoutMs = budget.idleTimeoutMs } = {},
      ) =>
        runChildProcess({
          executable,
          args: buildStage2Args(opts),
          cwd: workspacePath || process.cwd(),
          env,
          timeoutMs,
          idleTimeoutMs,
          signal,
          secrets: allSecrets,
        });

      let outcome = await runStage2Attempt({ useSandbox: true, useNoServer: true });
      let totalDurationMs = outcome.durationMs;
      let activeNoServer = true;
      res = outcome;

      if (!outcome.timedOut && !outcome.aborted && !signal?.aborted) {
        let combinedErr = extractCombinedErr(outcome);
        if (combinedErr !== null && noServerUnsupportedRe.test(combinedErr)) {
          const remHardMs = budget.timeoutMs - totalDurationMs;
          if (remHardMs >= 15_000) {
            activeNoServer = false;
            effectiveHardSec = Math.max(15, Math.floor(remHardMs / 1000));
            outcome = await runStage2Attempt(
              { useSandbox: true, useNoServer: false },
              { timeoutMs: effectiveHardSec * 1000 + 15_000, idleTimeoutMs: Math.min(budget.idleTimeoutMs, remHardMs) },
            );
            totalDurationMs += outcome.durationMs;
            res = { ...outcome, durationMs: totalDurationMs };
            combinedErr = !outcome.timedOut && !outcome.aborted && !signal?.aborted ? extractCombinedErr(outcome) : null;
          } else {
            combinedErr = null;
          }
        }
        if (combinedErr !== null && sandboxErrRe.test(combinedErr)) {
          const remHardMs = budget.timeoutMs - totalDurationMs;
          if (remHardMs >= 15_000) {
            effectiveHardSec = Math.max(15, Math.floor(remHardMs / 1000));
            outcome = await runStage2Attempt(
              { useSandbox: false, useNoServer: activeNoServer },
              { timeoutMs: effectiveHardSec * 1000 + 15_000, idleTimeoutMs: Math.min(budget.idleTimeoutMs, remHardMs) },
            );
            totalDurationMs += outcome.durationMs;
            res = { ...outcome, durationMs: totalDurationMs };
          }
        }
      }
    } else {
      const runStage3Attempt = (
        mode,
        useSandbox,
        useNoServer = true,
        { timeoutMs = budget.timeoutMs + 15_000, idleTimeoutMs = budget.idleTimeoutMs } = {},
      ) =>
        runChildProcess({
          executable,
          args: buildStage3Args({ mode, useSandbox, useNoServer }),
          cwd: workspacePath || process.cwd(),
          env,
          timeoutMs,
          idleTimeoutMs,
          signal,
          secrets: allSecrets,
        });

      const isPermErrMatch = (text) =>
        /required the ["']?[^"'\n]+["']? permission.*auto-denied|headless mode cannot prompt|permission.*denied.*headless|auto mode.*(?:unavailable|not available)/iu.test(
          text,
        );

      if (execMode === 'accept-edits') {
        let outcome = await runStage3Attempt('accept-edits', false, true);
        let totalDurationMs = outcome.durationMs;
        res = outcome;
        if (!outcome.timedOut && !outcome.aborted && !signal?.aborted) {
          const combinedErr = extractCombinedErr(outcome);
          if (combinedErr !== null && noServerUnsupportedRe.test(combinedErr)) {
            const remHardMs = budget.timeoutMs - totalDurationMs;
            if (remHardMs >= 15_000) {
              effectiveHardSec = Math.max(15, Math.floor(remHardMs / 1000));
              outcome = await runStage3Attempt('accept-edits', false, false, {
                timeoutMs: effectiveHardSec * 1000 + 15_000,
                idleTimeoutMs: Math.min(budget.idleTimeoutMs, remHardMs),
              });
              totalDurationMs += outcome.durationMs;
              res = { ...outcome, durationMs: totalDurationMs };
            }
          }
        }
      } else {
        let outcome = await runStage3Attempt('auto', true, true);
        let totalDurationMs = outcome.durationMs;
        let activeNoServer = true;
        res = outcome;

        if (!outcome.timedOut && !outcome.aborted && !signal?.aborted) {
          let combinedErr = extractCombinedErr(outcome);
          if (combinedErr !== null && noServerUnsupportedRe.test(combinedErr)) {
            const remHardMs = budget.timeoutMs - totalDurationMs;
            if (remHardMs >= 15_000) {
              activeNoServer = false;
              effectiveHardSec = Math.max(15, Math.floor(remHardMs / 1000));
              outcome = await runStage3Attempt('auto', true, false, {
                timeoutMs: effectiveHardSec * 1000 + 15_000,
                idleTimeoutMs: Math.min(budget.idleTimeoutMs, remHardMs),
              });
              totalDurationMs += outcome.durationMs;
              res = { ...outcome, durationMs: totalDurationMs };
              combinedErr = !outcome.timedOut && !outcome.aborted && !signal?.aborted ? extractCombinedErr(outcome) : null;
            } else {
              combinedErr = null;
            }
          }
          if (combinedErr !== null) {
            const isSandboxErr = sandboxErrRe.test(combinedErr);
            const isPermErr = isPermErrMatch(combinedErr);
            if (isSandboxErr || isPermErr) {
              const remHardMs = budget.timeoutMs - totalDurationMs;
              if (remHardMs >= 15_000) {
                effectiveHardSec = Math.max(15, Math.floor(remHardMs / 1000));
                outcome = await runStage3Attempt('accept-edits', !isSandboxErr, activeNoServer, {
                  timeoutMs: effectiveHardSec * 1000 + 15_000,
                  idleTimeoutMs: Math.min(budget.idleTimeoutMs, remHardMs),
                });
                totalDurationMs += outcome.durationMs;
                res = { ...outcome, durationMs: totalDurationMs };
              }
            }
          }
        }
      }
    }

    const parsedInfo = parseAgyOutput(res.stdout, res.stderr);
    const parsed = parsedInfo.parsed;
    const agyReportedTimeout = parsedInfo.agyReportedTimeout;
    const rawOutput = parsedInfo.output;
    const output = redactSecrets(String(rawOutput ?? '').trim(), allSecrets);
    const parsedError = parsedInfo.parsedError;
    const parsedStatusUpper = String(parsed?.status || '').trim().toUpperCase();
    const isOkStatus = !parsed || !parsedStatusUpper || parsedStatusUpper === 'SUCCESS' || parsedStatusUpper === '200';
    const ok =
      res.ok &&
      !parsedError &&
      !agyReportedTimeout &&
      !parsedInfo.agyError &&
      isOkStatus &&
      (stage === 'implement' || Boolean(output));
    const activeAgyError =
      ok || !parsedInfo.agyError
        ? null
        : {
            ...parsedInfo.agyError,
            shortError: parsedInfo.agyError.shortError
              ? redactSecrets(parsedInfo.agyError.shortError, allSecrets)
              : '',
          };
    const rawError =
      (res.aborted
        ? res.error || parsedError
        : res.timedOut
          ? res.error || parsedError
          : parsedError || res.error) ||
      activeAgyError?.shortError ||
      (!ok
        ? res.stderr.trim() ||
          (agyReportedTimeout
            ? `Antigravity CLI timed out (${parsed?.finished_reason || activeAgyError?.reason || 'timeout'})`
            : parsed?.status && parsedStatusUpper !== 'SUCCESS'
              ? String(parsed.message || parsed.detail || '').trim() || `Antigravity CLI exited with status ${parsed.status}`
              : stage === 'plan' && !output
                ? 'Antigravity CLI returned an empty planning response.'
                : res.stdout.trim().slice(-600) || `Antigravity CLI exited with code ${res.exitCode ?? 'unknown'}`)
        : '');
    return {
      ok,
      output,
      error: rawError ? redactSecrets(rawError, allSecrets) : '',
      usage: parsedInfo.usage,
      exitCode: res.exitCode,
      code: res.code || null,
      stderr: res.stderr,
      stdout: res.stdout,
      timedOut: Boolean(res.timedOut || agyReportedTimeout),
      timeoutReason: res.timeoutReason || (agyReportedTimeout ? parsedInfo.agyTimeoutReason : ''),
      nonRetryable: Boolean(activeAgyError && activeAgyError.retryable === false),
      agyErrorReason: activeAgyError?.reason || '',
      agyErrorStatus: activeAgyError?.status || '',
      aborted: res.aborted,
      durationMs: res.durationMs,
      ...(typeof res.spawnMs === 'number' ? { spawnMs: res.spawnMs } : {}),
      ...(typeof res.ttfbMs === 'number' ? { ttfbMs: res.ttfbMs } : {}),
    };
  } finally {
    if (tempPromptDir) {
      await rm(tempPromptDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
  }
}
