/**
 * Official DeepSeek Harness CLI (`dsh --profile headless`) adapter.
 * Uses an isolated ephemeral DSH_HOME and temporary `--patch` overlay so user's global
 * `~/.dsh` is never polluted and `model`, `baseURL`, and `reasoningEffort` actually take effect
 * (since `dsh` ignores `DEEPSEEK_MODEL` env var and applies defaults unless patched).
 */

import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeBaseUrl } from '../catalog.mjs';
import { redactSecrets } from '../redactor.mjs';
import {
  buildIsolatedRunnerEnv,
  extractErrorArrayText,
  extractObjectHttpStatus,
  firstMeaningfulText,
  firstNonEmptyString,
  extractDeepErrorCode,
  extractDeepErrorMessage,
  extractDeepErrorStatus,
  extractDeepErrorType,
  hasMeaningfulErrorValue,
  meaningfulErrorType,
  nextRecursionDepth,
  resolveChildTimeoutBudget,
  resolveSafeHomedir,
  runChildProcess,
} from './base.mjs';

/**
 * Map unified slot.effort (`none`/`low`/`medium`/`high`/`xhigh`/`max`) to
 * DeepSeek Harness `llm-deepseek` schema (`reasoningEffort`: off|low|high|max,
 * `thinking`: enabled|disabled). Ties break conservatively toward the lower tier.
 */
export function mapEffortToDsh(effort = '') {
  const norm = String(effort ?? '').trim().toLowerCase();
  if (!norm) return null;
  if (norm === 'none') return { reasoningEffort: 'off', thinking: 'disabled' };
  if (norm === 'low' || norm === 'medium') return { reasoningEffort: 'low', thinking: 'enabled' };
  if (norm === 'high' || norm === 'xhigh') return { reasoningEffort: 'high', thinking: 'enabled' };
  if (norm === 'max') return { reasoningEffort: 'max', thinking: 'enabled' };
  return null;
}

export async function sweepStaleDshTmp(dataDir, maxAgeMs = 24 * 60 * 60 * 1000) {
  const baseDataDir = dataDir || process.env.MODEL_SCHEDULER_DATA_DIR || '';
  if (!baseDataDir) return;
  const dshScratchBase = join(baseDataDir, '.dsh-tmp');
  try {
    const entries = await readdir(dshScratchBase);
    const now = Date.now();
    await Promise.all(
      entries
        .filter((name) => name.startsWith('run-'))
        .map(async (name) => {
          const full = join(dshScratchBase, name);
          try {
            const st = await stat(full);
            if (now - st.mtimeMs > maxAgeMs) {
              await rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
            }
          } catch {
            // ignore
          }
        }),
    );
  } catch {
    // scratch dir does not exist yet
  }
}

function yamlQuote(value) {
  return JSON.stringify(String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, ''));
}

export function buildDshPatchYaml({ model = '', baseUrl = '', effort = '', useHostLogin = false } = {}) {
  const trimmedModel = String(model ?? '').trim();
  const rawBaseUrl = String(baseUrl ?? '').trim();
  const cleanBaseUrl = rawBaseUrl.replace(/\/+$/u, '').replace(/\/v1$/iu, '');
  const mappedEffort = mapEffortToDsh(effort);

  const lines = [
    '- id: session-title-llm',
    '  disabled: true',
  ];

  if (useHostLogin) {
    lines.push(
      '- id: credentials',
      '  disabled: false',
      '- id: deepseek-account',
      '  disabled: false',
    );
  }

  if (useHostLogin || trimmedModel || mappedEffort) {
    lines.push(
      '- id: agent-default-model',
      '  config:',
      `    provider: ${useHostLogin ? 'deepseek-account' : 'deepseek-official'}`,
      `    model: ${yamlQuote(trimmedModel || 'deepseek-flash')}`,
    );
    if (mappedEffort) {
      lines.push(`    reasoningEffort: ${yamlQuote(mappedEffort.reasoningEffort)}`);
    }
  }

  let isOfficialDeepseekHost = true;
  if (rawBaseUrl) {
    try {
      const urlCandidate = /^https?:\/\//iu.test(rawBaseUrl) ? rawBaseUrl : `https://${rawBaseUrl}`;
      const u = new URL(urlCandidate);
      isOfficialDeepseekHost =
        u.protocol === 'https:' &&
        u.username === '' &&
        u.password === '' &&
        u.hostname.toLowerCase().replace(/\.$/u, '') === 'api.deepseek.com' &&
        (u.port === '' || u.port === '443') &&
        /^(?:\/+v1)?\/*$/iu.test(u.pathname) &&
        u.search === '' &&
        u.hash === '';
    } catch {
      isOfficialDeepseekHost = false;
    }
  }
  const isDeepseekModel = !trimmedModel || /^deepseek/iu.test(trimmedModel);
  const needsSafeMaxTokens = !useHostLogin && (!isDeepseekModel || !isOfficialDeepseekHost);

  if (cleanBaseUrl || mappedEffort || needsSafeMaxTokens) {
    lines.push(
      `- id: ${useHostLogin ? 'llm-deepseek-account' : 'llm-deepseek'}`,
      '  config:',
    );
    if (cleanBaseUrl) {
      lines.push(`    baseURL: ${yamlQuote(cleanBaseUrl)}`);
    }
    if (needsSafeMaxTokens) {
      lines.push('    maxTokens: 65536');
    }
    if (mappedEffort) {
      lines.push(`    thinking: ${yamlQuote(mappedEffort.thinking)}`);
      lines.push(`    reasoningEffort: ${yamlQuote(mappedEffort.reasoningEffort)}`);
    }
  }

  return lines.join('\n') + '\n';
}

export async function runDshTask({
  executable,
  prompt,
  model,
  baseUrl,
  apiKey,
  workspacePath,
  dataDir = '',
  stage,
  sandbox,
  effort = '',
  timeoutSec = 420,
  signal,
  secrets = [],
}) {
  const rawBaseUrl = String(baseUrl ?? '').trim();
  const useHostLogin = !String(apiKey ?? '').trim() && !rawBaseUrl;
  const normalizedUrl = rawBaseUrl ? normalizeBaseUrl(rawBaseUrl, 'deepseek') : useHostLogin ? '' : 'https://api.deepseek.com/v1';
  if (rawBaseUrl && !normalizedUrl) {
    return {
      ok: false,
      output: '',
      error: 'Base URL is invalid or blocked.',
      status: 400,
      exitCode: 400,
      code: null,
      stderr: '400 Base URL is invalid or blocked.',
      stdout: '',
      timedOut: false,
      timeoutReason: '',
      aborted: false,
      durationMs: 0,
    };
  }
  const dshBaseUrl = normalizedUrl ? normalizedUrl.replace(/\/v1$/iu, '') : '';
  const trimmedModel = String(model ?? '').trim();

  const baseDataDir = dataDir || process.env.MODEL_SCHEDULER_DSH_DATA_DIR || process.env.MODEL_SCHEDULER_DATA_DIR || '';
  let tempHome;
  if (baseDataDir) {
    const dshScratchBase = join(baseDataDir, '.dsh-tmp');
    await mkdir(dshScratchBase, { recursive: true, mode: 0o700 });
    tempHome = await mkdtemp(join(dshScratchBase, 'run-'));
  } else {
    tempHome = await mkdtemp(join(tmpdir(), 'ms-dsh-run-'));
  }

  try {
    const patchFile = join(tempHome, 'override.yml');
    const patchYaml = buildDshPatchYaml({
      model: trimmedModel,
      baseUrl: normalizedUrl,
      effort,
      useHostLogin,
    });
    await writeFile(patchFile, patchYaml, { encoding: 'utf8', mode: 0o600 });

    const safeHome = resolveSafeHomedir();
    const effectiveDshHome = useHostLogin
      ? String(process.env.DSH_HOME || '').trim() || (safeHome ? join(safeHome, '.dsh') : '')
      : tempHome;
    const envOverrides = {
      ...(effectiveDshHome ? { DSH_HOME: effectiveDshHome } : {}),
      MODEL_SCHEDULER_DEPTH: nextRecursionDepth(),
      MODEL_SCHEDULER_DISABLE_HOOKS: '1',
    };
    if (!useHostLogin) {
      envOverrides.DEEPSEEK_API_KEY = apiKey;
      envOverrides.DEEPSEEK_BASE_URL = dshBaseUrl;
    }
    const env = buildIsolatedRunnerEnv(envOverrides);
    if (trimmedModel) {
      env.DEEPSEEK_MODEL = trimmedModel;
    }

    const permissionMode = sandbox || (stage === 'plan' ? 'read-only' : 'workspace-write');
    const args = [
      '--profile',
      'headless',
      '--patch',
      patchFile,
      '--json',
      '--permission-mode',
      permissionMode,
      '--approval-policy',
      'never',
      '-',
    ];

    const allSecrets = [...(Array.isArray(secrets) ? secrets : []), apiKey].filter(Boolean);
    const { timeoutMs, idleTimeoutMs } = resolveChildTimeoutBudget({ timeoutSec, stage, streaming: true });
    const res = await runChildProcess({
      executable,
      args,
      cwd: workspacePath || process.cwd(),
      env,
      stdinText: prompt,
      timeoutMs,
      idleTimeoutMs,
      signal,
      secrets: allSecrets,
    });

    const parsed = parseDshOutput(res.stdout);
    const rawOutput = parsed.sawJson ? parsed.text : parsed.text || res.stdout.trim();
    const output = rawOutput ? redactSecrets(rawOutput, allSecrets) : '';
    const ok = res.ok && !parsed.error && (stage === 'implement' || Boolean(output));
    const rawError =
      (res.timedOut || res.aborted ? res.error || parsed.error : parsed.error || res.error) ||
      (!ok
        ? res.stderr.trim() ||
          (stage === 'plan' && !output ? 'DeepSeek Harness CLI returned an empty planning response.' : res.stdout.trim().slice(-600))
        : '');
    return {
      ok,
      output,
      error: rawError ? redactSecrets(rawError, allSecrets) : '',
      usage: parsed.usage,
      ...(parsed.status ? { status: parsed.status } : {}),
      exitCode: res.exitCode,
      code: res.code || parsed.errorCode || null,
      stderr: res.stderr,
      stdout: res.stdout,
      timedOut: res.timedOut,
      timeoutReason: res.timeoutReason || '',
      aborted: res.aborted,
      durationMs: res.durationMs,
      ...(typeof res.spawnMs === 'number' ? { spawnMs: res.spawnMs } : {}),
      ...(typeof res.ttfbMs === 'number' ? { ttfbMs: res.ttfbMs } : {}),
    };
  } finally {
    await rm(tempHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}

export function parseDshOutput(stdout) {
  const finalTexts = [];
  const fallbackTexts = [];
  let usage = null;
  let error = '';
  let status = null;
  let errorCode = '';
  let sawJson = false;
  const pickCombinedHttpStatus = (evObj) => {
    const direct = extractObjectHttpStatus(evObj);
    if (direct !== null && direct >= 400) return direct;
    const nestedErr = extractDeepErrorStatus(evObj?.error);
    if (nestedErr !== null && nestedErr >= 400) return nestedErr;
    const nestedData = extractDeepErrorStatus(evObj?.data);
    if (nestedData !== null && nestedData >= 400) return nestedData;
    const evTypeL = String(evObj?.type || '').toLowerCase();
    const partTypeL = String(evObj?.part?.type || '').toLowerCase();
    const isTool =
      evTypeL.includes('tool') ||
      partTypeL.includes('tool') ||
      evTypeL === 'command_output' ||
      evTypeL === 'stdout' ||
      evTypeL === 'stderr' ||
      Boolean(evObj?.toolName || evObj?.tool_call_id);
    const partData = !isTool ? extractDeepErrorStatus(evObj?.part?.data) : null;
    if (partData !== null && partData >= 400) return partData;
    return null;
  };
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      sawJson = true;
      const evType = String(ev.type || '').toLowerCase();
      const partType = String(ev.part?.type || '').toLowerCase();
      const isToolEvent =
        evType.includes('tool') ||
        partType.includes('tool') ||
        evType === 'command_output' ||
        evType === 'stdout' ||
        evType === 'stderr' ||
        Boolean(ev.toolName || ev.tool_call_id);
      const isErrorEvent =
        evType === 'error' ||
        (!isToolEvent && (hasMeaningfulErrorValue(ev.error) || hasMeaningfulErrorValue(ev.errors)));
      const isReasoningNoise =
        evType === 'reasoning' ||
        evType === 'thinking' ||
        evType === 'thought' ||
        evType.includes('reasoning') ||
        evType.includes('thinking') ||
        partType === 'reasoning' ||
        partType === 'thinking' ||
        partType === 'thought' ||
        partType.includes('reasoning') ||
        partType.includes('thinking');
      const isToolNoise = isErrorEvent || isReasoningNoise || isToolEvent;
      const evStatusLower = String(ev.status || '').trim().toLowerCase();
      const evHttpStatus = extractObjectHttpStatus(ev);
      const evDataHttp = !isToolEvent ? extractDeepErrorStatus(ev.data) : null;
      const partDataHttp = !isToolEvent ? extractDeepErrorStatus(ev.part?.data) : null;
      const evFailed =
        ev.is_error === true ||
        ev.isError === true ||
        (evHttpStatus !== null && evHttpStatus >= 400) ||
        (evDataHttp !== null && evDataHttp >= 400) ||
        (partDataHttp !== null && partDataHttp >= 400) ||
        evStatusLower === 'error' ||
        evStatusLower === 'failed' ||
        evStatusLower === 'incomplete' ||
        evStatusLower === 'cancelled' ||
        evStatusLower === 'canceled';

      const extractDshText = (v) => {
        if (typeof v === 'string') return v.trim();
        if (typeof v === 'number' && Number.isFinite(v) && v !== 0) return String(v);
        if (Array.isArray(v)) {
          return v
            .filter((b) => b?.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text.trim())
            .filter(Boolean)
            .join(' ');
        }
        if (v && typeof v === 'object') {
          if (Array.isArray(v.content)) {
            const joined = v.content
              .filter((b) => b?.type === 'text' && typeof b.text === 'string')
              .map((b) => b.text.trim())
              .filter(Boolean)
              .join(' ');
            if (joined) return joined;
          }
          if (typeof v.message === 'string' && v.message.trim()) return v.message.trim();
          if (typeof v.text === 'string' && v.text.trim()) return v.text.trim();
          if (typeof v.content === 'string' && v.content.trim()) return v.content.trim();
        }
        return '';
      };
      const firstDshTrimmed = (...vals) => {
        for (const v of vals) {
          const t = extractDshText(v);
          if (t) return t;
        }
        return '';
      };

      if (!isReasoningNoise && !isErrorEvent) {
        const finalMsgText =
          evType === 'final' || evType === 'result'
            ? typeof ev.message === 'string'
              ? ev.message
              : ev.message && typeof ev.message === 'object'
                ? extractDshText(ev.message)
                : ''
            : '';
        const asstMsgText =
          evType === 'assistant' && ev.message && typeof ev.message === 'object'
            ? extractDshText(ev.message)
            : '';
        if ((evType === 'final' || evType === 'result') && finalMsgText.trim()) {
          finalTexts.push(finalMsgText);
          if (evFailed) {
            error =
              firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
              extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
              firstDshTrimmed(ev.message, ev.content, ev.result, ev.text) ||
              extractDeepErrorMessage(ev.data) ||
              extractDeepErrorMessage(ev.part?.data) ||
              `dsh returned failed ${evType} event`;
            status = pickCombinedHttpStatus(ev);
            errorCode =
              firstMeaningfulText(ev.code) ||
              extractDeepErrorCode(ev.error) ||
              extractDeepErrorCode(ev.data) ||
              extractDeepErrorCode(ev.part?.data);
          } else {
            error = '';
            status = null;
            errorCode = '';
          }
        } else if ((evType === 'final' || evType === 'result') && typeof ev.result === 'string' && ev.result.trim()) {
          finalTexts.push(ev.result);
          if (evFailed) {
            error =
              firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
              extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
              firstDshTrimmed(ev.result, ev.message, ev.content, ev.text) ||
              extractDeepErrorMessage(ev.data) ||
              extractDeepErrorMessage(ev.part?.data) ||
              `dsh returned failed ${evType} event`;
            status = pickCombinedHttpStatus(ev);
            errorCode =
              firstMeaningfulText(ev.code) ||
              extractDeepErrorCode(ev.error) ||
              extractDeepErrorCode(ev.data) ||
              extractDeepErrorCode(ev.part?.data);
          } else {
            error = '';
            status = null;
            errorCode = '';
          }
        } else if ((evType === 'final' || evType === 'result' || evType === 'assistant') && typeof ev.text === 'string' && ev.text.trim()) {
          finalTexts.push(ev.text);
          if (evFailed) {
            error =
              firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
              extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
              firstDshTrimmed(ev.text, ev.message, ev.content, ev.result) ||
              extractDeepErrorMessage(ev.data) ||
              extractDeepErrorMessage(ev.part?.data) ||
              `dsh returned failed ${evType} event`;
            status = pickCombinedHttpStatus(ev);
            errorCode =
              firstMeaningfulText(ev.code) ||
              extractDeepErrorCode(ev.error) ||
              extractDeepErrorCode(ev.data) ||
              extractDeepErrorCode(ev.part?.data);
          } else if (evType === 'final' || evType === 'result') {
            error = '';
            status = null;
            errorCode = '';
          }
        } else if ((evType === 'final' || evType === 'result') && ev.content !== undefined && ev.content !== null && extractDshText(ev.content).trim()) {
          const contentText = extractDshText(ev.content);
          finalTexts.push(contentText);
          if (evFailed) {
            error =
              firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
              extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
              (typeof ev.content === 'string' || (ev.content && typeof ev.content === 'object') ? contentText.trim() : '') ||
              firstDshTrimmed(ev.content, ev.message, ev.msg, ev.detail, ev.result, ev.text) ||
              extractDeepErrorMessage(ev.data) ||
              extractDeepErrorMessage(ev.part?.data) ||
              extractErrorArrayText(ev.errors) ||
              `dsh returned failed ${evType} event`;
            status = pickCombinedHttpStatus(ev);
            errorCode =
              firstMeaningfulText(ev.code) ||
              extractDeepErrorCode(ev.error) ||
              extractDeepErrorCode(ev.data) ||
              extractDeepErrorCode(ev.part?.data);
          } else {
            error = '';
            status = null;
            errorCode = '';
          }
        } else if (evType === 'assistant' && asstMsgText) {
          finalTexts.push(asstMsgText);
          if (evFailed) {
            error =
              firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
              extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
              (typeof ev.content === 'string' || (ev.content && typeof ev.content === 'object') ? extractDshText(ev.content).trim() : '') ||
              firstDshTrimmed(ev.message, ev.msg, ev.detail, ev.content, ev.result, ev.text) ||
              extractDeepErrorMessage(ev.data) ||
              extractDeepErrorMessage(ev.part?.data) ||
              extractErrorArrayText(ev.errors) ||
              `dsh returned failed ${evType} event`;
            status = pickCombinedHttpStatus(ev);
            errorCode =
              firstMeaningfulText(ev.code) ||
              extractDeepErrorCode(ev.error) ||
              extractDeepErrorCode(ev.data) ||
              extractDeepErrorCode(ev.part?.data);
          }
        } else if (evType === 'assistant' && ev.content !== undefined && ev.content !== null && extractDshText(ev.content).trim()) {
          const asstContentText = extractDshText(ev.content);
          finalTexts.push(asstContentText);
          if (evFailed) {
            error =
              firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
              extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true }) ||
              extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
              (typeof ev.content === 'string' || (ev.content && typeof ev.content === 'object') ? asstContentText.trim() : '') ||
              firstDshTrimmed(ev.content, ev.message, ev.msg, ev.detail, ev.result, ev.text) ||
              extractDeepErrorMessage(ev.data) ||
              extractDeepErrorMessage(ev.part?.data) ||
              extractErrorArrayText(ev.errors) ||
              `dsh returned failed ${evType} event`;
            status = pickCombinedHttpStatus(ev);
            errorCode =
              firstMeaningfulText(ev.code) ||
              extractDeepErrorCode(ev.error) ||
              extractDeepErrorCode(ev.data) ||
              extractDeepErrorCode(ev.part?.data);
          }
        } else if (evFailed && !isToolNoise) {
          error =
            firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
            extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
            extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true }) ||
            extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
            firstDshTrimmed(ev.message, ev.msg, ev.detail, ev.content, ev.result, ev.text) ||
            extractDeepErrorMessage(ev.data) ||
            extractDeepErrorMessage(ev.part?.data) ||
            extractErrorArrayText(ev.errors) ||
            `dsh returned failed ${evType || 'output'} event`;
          status = pickCombinedHttpStatus(ev);
          errorCode =
            firstMeaningfulText(ev.code) ||
            extractDeepErrorCode(ev.error) ||
            extractDeepErrorCode(ev.data) ||
            extractDeepErrorCode(ev.part?.data);
        } else if (!isToolNoise) {
          if (typeof ev.text === 'string') fallbackTexts.push(ev.text);
          else if (typeof ev.content === 'string') fallbackTexts.push(ev.content);
          else if (typeof ev.result === 'string') fallbackTexts.push(ev.result);
        }
      }

      if (ev.usage && typeof ev.usage === 'object') usage = ev.usage;
      if (isErrorEvent) {
        const parsedStatus = pickCombinedHttpStatus(ev);
        const rawCode =
          firstMeaningfulText(ev.code) ||
          extractDeepErrorCode(ev.error) ||
          extractDeepErrorCode(ev.data) ||
          (!isToolEvent ? extractDeepErrorCode(ev.part?.data) : '');
        status = parsedStatus;
        errorCode = rawCode;
        const hasUsefulEvError = ev.error !== true && hasMeaningfulErrorValue(ev.error);
        const evMsgStr = firstNonEmptyString(ev.message, ev.msg, ev.detail, ev.text);
        const evDataDesc =
          extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
          (!isToolEvent ? extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true }) : '');
        const evErrorsDesc = extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true });
        const rawErr = hasUsefulEvError
          ? ev.error
          : evMsgStr ||
            evDataDesc ||
            evErrorsDesc ||
            firstDshTrimmed(ev.message, ev.msg, ev.detail, ev.text) ||
            extractDeepErrorMessage(ev.data) ||
            (!isToolEvent ? extractDeepErrorMessage(ev.part?.data) : '') ||
            extractErrorArrayText(ev.errors);
        let msg = '';
        if (typeof rawErr === 'string' && rawErr.trim()) {
          msg = rawErr.trim();
        } else if (typeof rawErr === 'number' && Number.isFinite(rawErr) && rawErr !== 0) {
          msg =
            evMsgStr ||
            evDataDesc ||
            evErrorsDesc ||
            firstDshTrimmed(ev.message, ev.msg, ev.detail, ev.text) ||
            extractDeepErrorMessage(ev.data) ||
            extractErrorArrayText(ev.errors) ||
            String(rawErr);
        } else if (Array.isArray(rawErr)) {
          msg =
            extractErrorArrayText(rawErr, 0, new Set(), { descriptiveOnly: true }) ||
            evMsgStr ||
            evDataDesc ||
            evErrorsDesc ||
            firstDshTrimmed(ev.message, ev.msg, ev.detail, ev.text) ||
            extractDeepErrorMessage(ev.data) ||
            extractErrorArrayText(rawErr) ||
            extractErrorArrayText(ev.errors) ||
            'dsh returned an error';
        } else if (rawErr && typeof rawErr === 'object') {
          msg =
            extractDeepErrorMessage(rawErr, 0, new Set(), { descriptiveOnly: true }) ||
            evMsgStr ||
            extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
            (!isToolEvent ? extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true }) : '') ||
            evErrorsDesc ||
            extractDeepErrorMessage(rawErr) ||
            firstDshTrimmed(ev.message, ev.msg, ev.detail, ev.text) ||
            extractDeepErrorMessage(ev.data) ||
            (!isToolEvent ? extractDeepErrorMessage(ev.part?.data) : '') ||
            extractDeepErrorCode(rawErr) ||
            extractDeepErrorType(rawErr) ||
            extractErrorArrayText(ev.errors) ||
            (hasMeaningfulErrorValue(rawErr) ? JSON.stringify(rawErr) : '') ||
            'dsh returned an error';
        } else if (!hasUsefulEvError && hasMeaningfulErrorValue(ev.errors)) {
          msg = extractErrorArrayText(ev.errors) || 'dsh returned an error';
        } else {
          msg = 'dsh returned an error';
        }
        const prefixes = [];
        if (parsedStatus && !new RegExp(`\\b${parsedStatus}\\b`, 'u').test(msg)) {
          prefixes.push(`HTTP ${parsedStatus}`);
        }
        if (rawCode && !msg.includes(rawCode)) {
          prefixes.push(rawCode);
        }
        error = prefixes.length > 0 ? `${prefixes.join(' ')}: ${msg}` : msg;
      }
    } catch {
      // ignore non-json lines
    }
  }
  const chosen = finalTexts.length > 0 ? finalTexts : fallbackTexts;
  return { text: chosen.join('\n').trim(), usage, error, status, errorCode, sawJson };
}
