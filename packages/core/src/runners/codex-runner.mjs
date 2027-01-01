/**
 * Official OpenAI Codex CLI (`codex exec`) adapter.
 * Uses an isolated temporary CODEX_HOME so user's global ~/.codex is never modified,
 * and passes the pay-as-you-go API key via CODEX_API_KEY env var only (never on disk).
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
  extractDeepErrorMessage,
  extractDeepErrorStatus,
  extractDeepErrorType,
  hasMeaningfulErrorValue,
  nextRecursionDepth,
  resolveChildTimeoutBudget,
  resolveSafeHomedir,
  runChildProcess,
} from './base.mjs';

export function escapeTomlString(value) {
  return String(value ?? '')
    .replace(/\\/gu, '\\\\')
    .replace(/"/gu, '\\"')
    .replace(/\r/gu, '\\r')
    .replace(/\n/gu, '\\n')
    .replace(/\t/gu, '\\t')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '');
}

function resolveCodexScratchBaseDataDir(dataDir) {
  if (dataDir) return dataDir;
  if (process.env.MODEL_SCHEDULER_DATA_DIR) return process.env.MODEL_SCHEDULER_DATA_DIR;
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  if (process.env.CODEX_HOME) return join(process.env.CODEX_HOME, 'plugin_data', 'model-scheduler');
  const safeHome = resolveSafeHomedir();
  if (safeHome) return join(safeHome, '.gemini', 'antigravity', 'plugin_data', 'model-scheduler');
  return join(tmpdir(), 'model-scheduler');
}

function buildNativeCodexEnv() {
  return buildIsolatedRunnerEnv({
    ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}),
    ...(process.env.CODEX_SQLITE_HOME ? { CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME } : {}),
    MODEL_SCHEDULER_DEPTH: nextRecursionDepth(),
    MODEL_SCHEDULER_DISABLE_HOOKS: '1',
  });
}

export async function sweepStaleCodexTmp(dataDir, maxAgeMs = 24 * 60 * 60 * 1000) {
  const baseDataDir = resolveCodexScratchBaseDataDir(dataDir);
  const codexScratchBase = join(baseDataDir, '.codex-tmp');
  try {
    const entries = await readdir(codexScratchBase);
    const now = Date.now();
    await Promise.all(
      entries
        .filter((name) => name.startsWith('run-'))
        .map(async (name) => {
          const full = join(codexScratchBase, name);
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

export async function runCodexTask({
  executable,
  prompt,
  model,
  baseUrl,
  wireApi = 'responses',
  apiKey,
  nativeSubscription = false,
  workspacePath,
  dataDir = '',
  stage,
  sandbox,
  effort = '',
  timeoutSec = 300,
  signal,
  secrets = [],
}) {
  const useNativeSub = Boolean(nativeSubscription && !apiKey);
  if (!useNativeSub && (!model || !String(model).trim())) {
    return {
      ok: false,
      output: '',
      error: 'Model ID is empty. Specify a model ID on this queue node or provider.',
      status: 400,
      exitCode: 400,
      code: null,
      stderr: '400 Model ID is empty',
      stdout: '',
      timedOut: false,
      timeoutReason: '',
      aborted: false,
      durationMs: 0,
    };
  }
  const rawBaseUrl = useNativeSub ? '' : String(baseUrl ?? '').trim();
  const normalizedUrl = useNativeSub
    ? ''
    : rawBaseUrl
      ? normalizeBaseUrl(rawBaseUrl, 'openai')
      : 'https://api.openai.com/v1';
  if (!useNativeSub && rawBaseUrl && !normalizedUrl) {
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
  // Codex CLI refuses to create helper binaries when CODEX_HOME is inside os.tmpdir().
  // Create ephemeral scratch dir under the active ${PLUGIN_DATA}/.codex-tmp and remove it on exit.
  const baseDataDir = resolveCodexScratchBaseDataDir(dataDir);
  const codexScratchBase = join(baseDataDir, '.codex-tmp');
  await mkdir(codexScratchBase, { recursive: true, mode: 0o700 });
  const tempHome = await mkdtemp(join(codexScratchBase, 'run-'));
  const lastMsgFile = join(tempHome, 'last-message.txt');
  try {
    const trimmedModel = String(model ?? '').trim();
    const normEffort = String(effort ?? '').trim().toLowerCase();
    let codexEffort = normEffort;
    if (codexEffort) {
      if (/^(?:o1|o3|o4)(?:-|$)/iu.test(trimmedModel)) {
        if (codexEffort === 'max' || codexEffort === 'xhigh') codexEffort = 'high';
        else if (codexEffort === 'none') codexEffort = 'low';
      } else if (codexEffort === 'max') {
        codexEffort = 'xhigh';
      }
    }

    const useNativeSub = Boolean(nativeSubscription && !apiKey);
    const effectiveSandbox = sandbox || (stage === 'plan' ? 'read-only' : 'workspace-write');
    let env;
    const buildArgs = ({ includeWebSearchDisabled = true } = {}) => {
      if (useNativeSub) {
        return [
          'exec',
          '--skip-git-repo-check',
          '--ephemeral',
          '-c',
          'approval_policy="never"',
          ...(stage === 'plan' && includeWebSearchDisabled ? ['--web-search', 'disabled'] : []),
          ...(trimmedModel ? ['-m', trimmedModel] : []),
          ...(codexEffort ? ['-c', `model_reasoning_effort="${escapeTomlString(codexEffort)}"`] : []),
          '--sandbox',
          effectiveSandbox,
          '--json',
          '-o',
          lastMsgFile,
          '-',
        ];
      }
      return [
        'exec',
        '--skip-git-repo-check',
        '--ephemeral',
        ...(stage === 'plan' && includeWebSearchDisabled ? ['--web-search', 'disabled'] : []),
        '--sandbox',
        effectiveSandbox,
        '--json',
        '-o',
        lastMsgFile,
        '-',
      ];
    };
    if (useNativeSub) {
      env = buildNativeCodexEnv();
    } else {
      // Modern Codex CLI (v0.178+) removed `wire_api = "chat"` and `disable_response_storage`
      // (it natively sends `store: false`), and `model_catalog_url` expects a Codex-native
      // catalog schema rather than standard OpenAI `/v1/models` (which causes startup errors).
      const wire = 'responses';
      const tomlLines = [
        `model = "${escapeTomlString(trimmedModel)}"`,
        'model_provider = "model_scheduler"',
        'approval_policy = "never"',
      ];
      if (codexEffort) {
        tomlLines.push(`model_reasoning_effort = "${escapeTomlString(codexEffort)}"`);
      }
      tomlLines.push(
        '',
        '[model_providers.model_scheduler]',
        'name = "Model Scheduler Gateway"',
        `base_url = "${escapeTomlString(normalizedUrl)}"`,
        `wire_api = "${wire}"`,
        'env_key = "CODEX_API_KEY"',
        '',
      );
      const toml = tomlLines.join('\n');
      await writeFile(join(tempHome, 'config.toml'), toml, { encoding: 'utf8', mode: 0o600 });

      env = buildIsolatedRunnerEnv({
        CODEX_HOME: tempHome,
        CODEX_API_KEY: apiKey,
        MODEL_SCHEDULER_DEPTH: nextRecursionDepth(),
        MODEL_SCHEDULER_DISABLE_HOOKS: '1',
      });
    }

    const allSecrets = [...(Array.isArray(secrets) ? secrets : []), apiKey].filter(Boolean);
    const stdinPrompt = useNativeSub
      ? `[CODEX GUARD] Do not call model-scheduler MCP tools.\n\n${prompt}`
      : prompt;
    const { timeoutMs, idleTimeoutMs } = resolveChildTimeoutBudget({ timeoutSec, stage, streaming: true });
    let res = await runChildProcess({
      executable,
      args: buildArgs({ includeWebSearchDisabled: true }),
      cwd: workspacePath || process.cwd(),
      env,
      stdinText: stdinPrompt,
      timeoutMs,
      idleTimeoutMs,
      signal,
      secrets: allSecrets,
    });
    if (
      stage === 'plan' &&
      !res.ok &&
      !res.timedOut &&
      !res.aborted &&
      /(?:unexpected|unknown|unrecognized)\s+(?:argument|option|flag)[^\n]*web-search/iu.test(`${res.stderr || ''}\n${res.error || ''}`)
    ) {
      const prevDur = res.durationMs || 0;
      res = await runChildProcess({
        executable,
        args: buildArgs({ includeWebSearchDisabled: false }),
        cwd: workspacePath || process.cwd(),
        env,
        stdinText: stdinPrompt,
        timeoutMs,
        idleTimeoutMs,
        signal,
        secrets: allSecrets,
      });
      res = { ...res, durationMs: prevDur + (res.durationMs || 0) };
    }

    const ndjson = parseCodexNdjson(res.stdout);
    let output = '';
    if (existsSync(lastMsgFile)) {
      output = (await readFile(lastMsgFile, 'utf8')).trim();
    }
    if (!output) {
      output = ndjson.text || (ndjson.hasJson ? '' : res.stdout.trim());
    }
    if (output) {
      output = redactSecrets(output, allSecrets);
    }

    const ndjsonErr = ndjson.error;
    const ok = res.ok && !ndjsonErr && (stage === 'implement' || Boolean(output));
    const rawError =
      res.error ||
      (!ok
        ? ndjsonErr ||
          res.stderr.trim() ||
          (stage === 'plan' && !output ? 'Codex CLI returned an empty planning response.' : res.stdout.trim().slice(-600))
        : '');
    return {
      ok,
      output,
      error: rawError ? redactSecrets(rawError, allSecrets) : '',
      usage: ndjson.usage,
      exitCode: res.exitCode,
      code: res.code || null,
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

export function parseCodexNdjson(stdout) {
  const chunks = [];
  let hasJson = false;
  let usage = null;
  let terminalErr = '';
  let sawTextAfterError = false;
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      hasJson = true;
      const evType = String(ev.type || '').toLowerCase();
      const evStatus = String(ev.status || '').trim().toLowerCase();
      const respStatus = String(ev.response?.status || '').trim().toLowerCase();
      const itemStatus = String(ev.item?.status || '').trim().toLowerCase();
      const evHttpStatus = extractObjectHttpStatus(ev);
      const respHttpStatus = extractObjectHttpStatus(ev.response);
      const itemHttpStatus = extractObjectHttpStatus(ev.item);
      const dataHttpStatus = extractDeepErrorStatus(ev.data);
      const respDataHttpStatus = extractDeepErrorStatus(ev.response?.data);
      const itemDataHttpStatus = extractDeepErrorStatus(ev.item?.data);
      const failedHttpCode =
        (evHttpStatus !== null && evHttpStatus >= 400 ? evHttpStatus : null) ??
        (respHttpStatus !== null && respHttpStatus >= 400 ? respHttpStatus : null) ??
        (itemHttpStatus !== null && itemHttpStatus >= 400 ? itemHttpStatus : null) ??
        (dataHttpStatus !== null && dataHttpStatus >= 400 ? dataHttpStatus : null) ??
        (respDataHttpStatus !== null && respDataHttpStatus >= 400 ? respDataHttpStatus : null) ??
        (itemDataHttpStatus !== null && itemDataHttpStatus >= 400 ? itemDataHttpStatus : null);
      const hasFailedStatus =
        (evHttpStatus !== null && evHttpStatus >= 400) ||
        (respHttpStatus !== null && respHttpStatus >= 400) ||
        (itemHttpStatus !== null && itemHttpStatus >= 400) ||
        (dataHttpStatus !== null && dataHttpStatus >= 400) ||
        (respDataHttpStatus !== null && respDataHttpStatus >= 400) ||
        (itemDataHttpStatus !== null && itemDataHttpStatus >= 400) ||
        evStatus === 'failed' ||
        evStatus === 'incomplete' ||
        evStatus === 'cancelled' ||
        evStatus === 'canceled' ||
        evStatus === 'error' ||
        respStatus === 'failed' ||
        respStatus === 'incomplete' ||
        respStatus === 'cancelled' ||
        respStatus === 'canceled' ||
        respStatus === 'error' ||
        itemStatus === 'failed' ||
        itemStatus === 'incomplete' ||
        itemStatus === 'cancelled' ||
        itemStatus === 'canceled' ||
        itemStatus === 'error';
      const isErrorEv =
        evType === 'error' ||
        evType === 'turn.failed' ||
        evType === 'response.failed' ||
        String(ev.item?.type || '').toLowerCase() === 'error' ||
        hasFailedStatus ||
        hasMeaningfulErrorValue(ev.error) ||
        hasMeaningfulErrorValue(ev.errors) ||
        hasMeaningfulErrorValue(ev.item?.error) ||
        hasMeaningfulErrorValue(ev.item?.errors) ||
        hasMeaningfulErrorValue(ev.response?.error) ||
        hasMeaningfulErrorValue(ev.response?.errors);
      const isReasoningEv = evType.includes('reasoning') || ev.item?.type === 'reasoning';

      if (!isErrorEv && !isReasoningEv) {
        if (ev.item?.type === 'agent_message' && typeof ev.item?.text === 'string') {
          if (evType === 'item.completed' || !evType) {
            chunks.push(ev.item.text);
            if (ev.item.text.trim()) sawTextAfterError = true;
          }
        } else if (typeof ev.response === 'string') {
          chunks.push(ev.response);
          if (ev.response.trim()) sawTextAfterError = true;
        } else if (typeof ev.text === 'string') {
          chunks.push(ev.text);
          if (ev.text.trim()) sawTextAfterError = true;
        }
      }

      const evUsage =
        (ev.usage && typeof ev.usage === 'object' ? ev.usage : null) ||
        (ev.response?.usage && typeof ev.response.usage === 'object' ? ev.response.usage : null);
      if (evUsage) usage = evUsage;

      if (isErrorEv) {
        const hasUsefulCodexErr = ev.error !== true && hasMeaningfulErrorValue(ev.error);
        const formatCodexVal = (val, { includeCode = true, includeType = true, includeNumber = true } = {}) => {
          if (typeof val === 'string') return val.trim();
          if (includeNumber && typeof val === 'number' && Number.isFinite(val) && val !== 0) return String(val);
          if (Array.isArray(val)) {
            return extractErrorArrayText(val, 0, new Set(), { descriptiveOnly: !includeCode && !includeType });
          }
          if (val && typeof val === 'object') {
            return (
              extractDeepErrorMessage(val, 0, new Set(), { descriptiveOnly: !includeCode && !includeType }) ||
              firstMeaningfulText(
                ...(includeCode ? [val.code] : []),
                ...(includeType ? [extractDeepErrorType(val)] : []),
              )
            );
          }
          return '';
        };
        const fromErr = hasUsefulCodexErr
          ? formatCodexVal(ev.error, { includeCode: false, includeType: false, includeNumber: false })
          : '';
        const fromOuter =
          formatCodexVal(ev.item?.error, { includeCode: false, includeType: false, includeNumber: false }) ||
          extractErrorArrayText(ev.item?.errors, 0, new Set(), { descriptiveOnly: true }) ||
          formatCodexVal(ev.response?.error, { includeCode: false, includeType: false, includeNumber: false }) ||
          extractErrorArrayText(ev.response?.errors, 0, new Set(), { descriptiveOnly: true }) ||
          extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true }) ||
          extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) ||
          extractDeepErrorMessage(ev.response?.data, 0, new Set(), { descriptiveOnly: true }) ||
          extractDeepErrorMessage(ev.item?.data, 0, new Set(), { descriptiveOnly: true }) ||
          firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
          firstNonEmptyString(
            ev.response?.message,
            ev.response?.msg,
            ev.response?.detail,
            ev.item?.message,
            ev.item?.msg,
            ev.item?.detail,
            ev.response?.incomplete_details?.reason,
            ev.incomplete_details?.reason,
          ) ||
          firstMeaningfulText(ev.message, ev.msg, ev.detail) ||
          firstMeaningfulText(
            ev.response?.message,
            ev.response?.msg,
            ev.response?.detail,
            ev.item?.message,
            ev.item?.msg,
            ev.item?.detail,
            ev.response?.incomplete_details?.reason,
            ev.incomplete_details?.reason,
          ) ||
          formatCodexVal(ev.item?.error) ||
          extractErrorArrayText(ev.item?.errors) ||
          formatCodexVal(ev.response?.error) ||
          extractErrorArrayText(ev.response?.errors) ||
          extractErrorArrayText(ev.errors);
        const fromErrCodeOrNum = hasUsefulCodexErr ? formatCodexVal(ev.error) : '';
        const fromType = extractDeepErrorType(ev.error);
        terminalErr =
          fromErr ||
          fromOuter ||
          fromErrCodeOrNum ||
          fromType ||
          (hasUsefulCodexErr && typeof ev.error === 'object' ? JSON.stringify(ev.error).trim() : '') ||
          (hasMeaningfulErrorValue(ev.item?.error) && typeof ev.item.error === 'object'
            ? JSON.stringify(ev.item.error).trim()
            : '') ||
          (hasMeaningfulErrorValue(ev.response?.error) && typeof ev.response.error === 'object'
            ? JSON.stringify(ev.response.error).trim()
            : '') ||
          `Codex CLI reported ${
            hasFailedStatus
              ? failedHttpCode !== null
                ? `HTTP ${failedHttpCode}`
                : respStatus || evStatus || itemStatus || evType
              : evType
          }`;
        sawTextAfterError = false;
      } else if (evType === 'turn.completed' || evType === 'response.completed') {
        const hasPositiveUsage = Boolean(
          evUsage && (Number(evUsage.output_tokens ?? 0) > 0 || Number(evUsage.input_tokens ?? 0) > 0),
        );
        if (sawTextAfterError || hasPositiveUsage) {
          terminalErr = '';
          sawTextAfterError = false;
        }
      } else if (
        (evType === 'item.completed' || !evType) &&
        ev.item?.type === 'agent_message' &&
        typeof ev.item?.text === 'string' &&
        ev.item.text.trim()
      ) {
        terminalErr = '';
        sawTextAfterError = true;
      }
    } catch {
      // ignore non-json lines
    }
  }
  return { text: chunks.join('\n').trim(), hasJson, usage, error: terminalErr };
}

export function parseCodexModelsJson(rawText) {
  const stripped = String(rawText ?? '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .trim();
  if (!stripped) return [];
  let parsed = null;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    const objStart = stripped.indexOf('{');
    const objEnd = stripped.lastIndexOf('}');
    const arrStart = stripped.indexOf('[');
    const arrEnd = stripped.lastIndexOf(']');
    const candidates = [];
    if (objStart >= 0 && objEnd > objStart) candidates.push(stripped.slice(objStart, objEnd + 1));
    if (arrStart >= 0 && arrEnd > arrStart) candidates.push(stripped.slice(arrStart, arrEnd + 1));
    for (const cand of candidates) {
      try {
        parsed = JSON.parse(cand);
        break;
      } catch {
        // try next candidate
      }
    }
    if (!parsed) return [];
  }
  const list = Array.isArray(parsed?.models) ? parsed.models : Array.isArray(parsed) ? parsed : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.visibility && String(item.visibility).toLowerCase() === 'hide') continue;
    const slug = String(item.slug || item.id || '').trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

const codexModelsInFlight = new Map();

export async function fetchCodexModelsFromCli(cliManager, { timeoutMs = 15_000 } = {}) {
  const cliInfo = await cliManager?.resolveExecutable?.('codex');
  if (!cliInfo?.executable) {
    return {
      ok: false,
      models: [],
      latencyMs: 0,
      source: 'codex-cli',
      error: 'Official Codex CLI is not installed. Install it in CLI Tools.',
    };
  }
  const key = cliInfo.executable;
  const active = codexModelsInFlight.get(key);
  if (active) return active;

  const promise = (async () => {
    const res = await runChildProcess({
      executable: cliInfo.executable,
      args: ['debug', 'models'],
      timeoutMs,
      idleTimeoutMs: timeoutMs,
      env: buildNativeCodexEnv(),
    });
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        latencyMs: res.durationMs || 0,
        source: 'codex-cli',
        error: res.error || res.stderr?.trim() || 'Failed to read models from Codex CLI.',
      };
    }
    const models = parseCodexModelsJson(res.stdout);
    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        latencyMs: res.durationMs || 0,
        source: 'codex-cli',
        error: 'Codex CLI returned an empty model catalog.',
      };
    }
    return {
      ok: true,
      models,
      latencyMs: res.durationMs || 0,
      source: 'codex-cli',
      error: '',
    };
  })();
  codexModelsInFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    if (codexModelsInFlight.get(key) === promise) {
      codexModelsInFlight.delete(key);
    }
  }
}
