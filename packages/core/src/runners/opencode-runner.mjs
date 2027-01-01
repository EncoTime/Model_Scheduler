/**
 * Official OpenCode CLI (`opencode run`) adapter.
 * Compliantly reuses the user's single authenticated OpenCode Go CLI session.
 */

import { tmpdir } from 'node:os';

import { parseOpencodeModelsOutput } from '../catalog.mjs';
import { buildPackyOpencodeProviderOptions } from '../packycode.mjs';
import { redactSecrets, safeShortMessage } from '../redactor.mjs';
import {
  buildIsolatedRunnerEnv,
  extractDeepErrorCode,
  extractDeepErrorMessage,
  extractDeepErrorStatus,
  extractDeepErrorType,
  extractErrorArrayText,
  extractObjectHttpStatus,
  firstMeaningfulText,
  firstNonEmptyString,
  hasMeaningfulErrorValue,
  isTypedEmptyBlankMessageError,
  meaningfulErrorType,
  nextRecursionDepth,
  resolveChildTimeoutBudget,
  runChildProcess,
  safeJsonStringify,
} from './base.mjs';

export { buildPackyOpencodeProviderOptions };

export async function fetchOpencodeModelsFromCli(cliManager, apiKey = '') {
  const cli = await cliManager.resolveExecutable('opencode');
  if (!cli) {
    return { ok: false, models: [], error: 'OpenCode CLI (opencode) is not installed.' };
  }
  const cleanApiKey = String(apiKey ?? '').trim();
  const env = buildIsolatedRunnerEnv({
    ...OPENCODE_ISOLATION_ENV,
    ...(cleanApiKey ? { OPENCODE_API_KEY: cleanApiKey } : {}),
  });
  const res = await runChildProcess({
    executable: cli.executable,
    args: cleanApiKey ? ['models', '--standalone'] : ['models'],
    cwd: tmpdir(),
    env,
    timeoutMs: 20_000,
    secrets: cleanApiKey ? [cleanApiKey] : [],
  });
  if (!res.ok) {
    return {
      ok: false,
      models: [],
      error: safeShortMessage(res.stderr || res.stdout || res.error || 'opencode models failed', cleanApiKey ? [cleanApiKey] : [], 200),
    };
  }
  return {
    ok: true,
    models: parseOpencodeModelsOutput(res.stdout),
    error: '',
  };
}

const OPENCODE_PLAN_HEADLESS_GUARD =
  '[HEADLESS GUARD] Non-interactive read-only planning run: never edit files, run shell/bash commands, spawn subagents, call model_scheduler tools, use Web Search, webfetch, or any interactive tool; use read-only local workspace tools only.\n\n';
const OPENCODE_IMPLEMENT_HEADLESS_GUARD =
  '[HEADLESS GUARD] Non-interactive headless implementation run: never spawn subagents, call model_scheduler tools, use Web Search, webfetch, or any interactive tool; use local workspace tools only.\n\n';

const OPENCODE_ISOLATION_ENV = Object.freeze({
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_FILEWATCHER_DISABLE: '1',
  OPENCODE_DISABLE_FILEWATCHER: '1',
  OPENCODE_DISABLE_CLAUDE_CODE: '1',
  OPENCODE_CONFIG_PROJECT_DISABLE: '1',
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
});

export const OPENCODE_MAX_RETRY_WAIT_MS = 30_000;
export const OPENCODE_MAX_INTERNAL_RETRIES = 3;
const OPENCODE_MAX_PROGRESS_LINE_CHARS = 256 * 1024;
const OPENCODE_RETRY_FALLBACK_MIN_MS = 15_000;

/**
 * Build inline `OPENCODE_CONFIG_CONTENT` JSON for headless OpenCode Go runs:
 * - Denies interactive / silent-subagent / web tools so stdout cannot stall silently
 * - Caps OpenCode's internal `headerTimeout` (default 600s for deepseek/gemini) and
 *   `chunkTimeout` (default 900s) well below Model Scheduler's idle timeout budget.
 */
export function buildOpencodeHeadlessConfig({ idleTimeoutMs = 300_000, stage = '' } = {}) {
  const safeIdleMs =
    Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0
      ? Number(idleTimeoutMs)
      : 300_000;
  const headerTimeout = Math.max(15_000, Math.min(120_000, Math.floor(safeIdleMs * 0.45)));
  const chunkTimeout = Math.max(15_000, Math.min(90_000, Math.floor(safeIdleMs * 0.35)));
  return {
    permission: {
      question: 'deny',
      websearch: 'deny',
      webfetch: 'deny',
      subagent: 'deny',
      ...(stage === 'plan' ? { edit: 'deny', bash: 'deny' } : {}),
    },
    provider: {
      'opencode-go': {
        options: {
          headerTimeout,
          chunkTimeout,
        },
      },
      // OpenCode Zen models invoked through the `opencode` CLI provider need the same
      // bounded timeouts; otherwise its defaults (600s/900s) exceed our idle budget.
      opencode: {
        options: {
          headerTimeout,
          chunkTimeout,
        },
      },
    },
  };
}

/**
 * Known OpenCode Go model supported reasoning effort variants (verified from live
 * `https://opencode.ai/inference/go/v1/models`). Live cached metadata overrides this fallback.
 * `null` means the model exposes no `#variant` options (passing any `#variant` causes `provider.no-route`).
 */
const FALLBACK_OPENCODE_MODEL_EFFORTS = Object.freeze({
  'deepseek-v4.1-flash': ['low', 'high', 'max'],
  'deepseek-v4.1-flash-fast': ['low', 'high', 'max'],
  'deepseek-v4-pro': ['high', 'max'],
  'glm-5.3': ['low', 'high', 'max'],
  'glm-5.3-flash': ['low', 'high', 'max'],
  'glm-5.3-fast': ['low', 'high', 'max'],
  'glm-5.4': ['low', 'high', 'max'],
  'grok-4.7': ['low', 'medium', 'high', 'xhigh'],
  'gpt-5.6-luna': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6-luna': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  'claude-haiku-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k3': ['max'],
  'kimi-k3.1-pro': ['low', 'high', 'max'],
  'kimi-k3.1-pro-fast': ['low', 'high', 'max'],
  'kimi-k3.2-flash': ['low', 'high', 'max'],
  'mimo-v2.6-flash': null,
  'mimo-v2.6-pro': null,
  'minimax-m3': null,
  'minimax-m3.1-flash': ['low', 'medium', 'high', 'xhigh', 'max'],
  'minimax-m4': ['low', 'medium', 'high', 'xhigh', 'max'],
  'qwen3.8-max': ['low', 'medium', 'xhigh'],
  'qwen3.8-flash': ['low', 'medium', 'xhigh'],
  'qwen3.7-plus': null,
  'qwen4-max': ['low', 'high', 'xhigh'],
  'gemini-4-argon': ['low', 'medium', 'high'],
  hy4: ['none', 'high'],
  'hy4-flash': ['none', 'high'],
  'longcat-2.5': null,
  'iceman-contributor-free': null,
  'step-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'beam-contributor': ['low', 'medium', 'high', 'xhigh', 'max'],
  'subq-savant-1.4-free': ['low', 'high', 'max'],
  'muse-ember-1.1': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
});

const EFFORT_SCALE = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Resolve a safe OpenCode `--model provider/model[#variant]` argument.
 * OpenCode CLI hard-errors (`provider.no-route: Variant unavailable`) if an unsupported
 * `#variant` is passed, so we snap to the nearest supported variant (breaking ties
 * conservatively toward the lower tier) or omit `#variant` when unsupported.
 */
export function resolveOpencodeModelArg(model, effort = '', supportedEffortsMap = null) {
  const trimmedModel = String(model ?? '').trim();
  if (!trimmedModel) return '';
  const baseModel = trimmedModel.includes('/') ? trimmedModel : `opencode-go/${trimmedModel}`;
  const normEffort = String(effort ?? '').trim().toLowerCase();
  if (!normEffort || baseModel.includes('#')) return baseModel;

  const slashIdx = baseModel.lastIndexOf('/');
  const bareId = (slashIdx >= 0 ? baseModel.slice(slashIdx + 1) : baseModel).toLowerCase();

  let hasKnownSpec = false;
  let supported = null;
  if (supportedEffortsMap && typeof supportedEffortsMap === 'object' && Object.hasOwn(supportedEffortsMap, bareId)) {
    hasKnownSpec = true;
    supported = supportedEffortsMap[bareId];
  } else if (Object.hasOwn(FALLBACK_OPENCODE_MODEL_EFFORTS, bareId)) {
    hasKnownSpec = true;
    supported = FALLBACK_OPENCODE_MODEL_EFFORTS[bareId];
  }

  if (!hasKnownSpec) {
    return `${baseModel}#${normEffort}`;
  }
  if (!Array.isArray(supported) || supported.length === 0) {
    return baseModel;
  }

  const normalizedList = supported.map((v) => String(v ?? '').trim().toLowerCase()).filter(Boolean);
  if (normalizedList.includes(normEffort)) {
    return `${baseModel}#${normEffort}`;
  }
  // Never snap `none` to an active reasoning tier; omit `#variant` if `none` isn't supported
  if (normEffort === 'none') {
    return baseModel;
  }

  const targetRank = EFFORT_SCALE.indexOf(normEffort);
  if (targetRank < 0) return baseModel;

  const activeCandidates = normalizedList
    .filter((v) => v !== 'none')
    .map((v) => ({ name: v, rank: EFFORT_SCALE.indexOf(v) }))
    .filter((c) => c.rank >= 0);

  if (activeCandidates.length === 0) return baseModel;

  activeCandidates.sort((a, b) => {
    const distDiff = Math.abs(a.rank - targetRank) - Math.abs(b.rank - targetRank);
    if (distDiff !== 0) return distDiff;
    return a.rank - b.rank; // tie-break conservatively toward lower tier
  });
  return `${baseModel}#${activeCandidates[0].name}`;
}

function parseRetryTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw.trim());
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function summarizeOpencodeEvent(ev, evType, partType) {
  if (evType === 'step_start' || evType === 'step-start' || partType === 'step-start' || partType === 'step_start') {
    return 'step_start';
  }
  if (evType === 'step_finish' || evType === 'step-finish' || partType === 'step-finish' || partType === 'step_finish') {
    const reason = String(ev.part?.reason ?? ev.reason ?? ev.finish ?? '').trim();
    return reason ? `step_finish(${reason})` : 'step_finish';
  }
  if (evType === 'tool_use' || evType.includes('tool') || partType.includes('tool')) {
    const toolName = String(ev.part?.tool ?? ev.tool ?? ev.part?.name ?? ev.name ?? '').trim();
    return toolName ? `tool_use:${toolName}` : 'tool_use';
  }
  if (evType === 'reasoning' || partType === 'reasoning') return 'reasoning';
  if (evType === 'text' || partType === 'text') return 'text';
  if (evType === 'retry') {
    const attempt = Number(ev.attempt ?? 0);
    return Number.isFinite(attempt) && attempt > 0 ? `retry #${attempt}` : 'retry';
  }
  if (evType === 'background_wait') return 'background_wait';
  if (evType === 'error') return 'error';
  return evType || partType || '';
}

function extractRetryInfo(ev) {
  const attempt = Number(ev?.attempt ?? 0);
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const nextRetryAtMs = parseRetryTimestampMs(ev?.nextRetryAt);
  const waitMs = nextRetryAtMs > 0 ? Math.max(0, nextRetryAtMs - Date.now()) : 0;
  const errObj = ev?.error;
  let retryAfterMs = 0;
  for (const cand of [
    errObj?.retryAfterMs,
    errObj?.data?.retryAfterMs,
    errObj?.error?.retryAfterMs,
    errObj?.error?.data?.retryAfterMs,
    ev?.data?.retryAfterMs,
    ev?.retryAfterMs,
  ]) {
    const n = Number(cand);
    if (Number.isFinite(n) && n > 0) {
      retryAfterMs = n;
      break;
    }
  }
  const effectiveWaitMs = Math.max(waitMs, retryAfterMs);
  const evStatusDirect = extractObjectHttpStatus(ev);
  const evDataStatus = extractDeepErrorStatus(ev?.data);
  const errObjStatus = extractDeepErrorStatus(errObj);
  const rawRetryStatus =
    (evStatusDirect !== null && evStatusDirect >= 400 ? evStatusDirect : null) ??
    (evDataStatus !== null && evDataStatus >= 400 ? evDataStatus : null) ??
    (errObjStatus !== null && errObjStatus >= 400 ? errObjStatus : null);
  const status = rawRetryStatus;
  let message = '';
  if (typeof errObj === 'string' && errObj.trim()) {
    message = errObj.trim();
  } else if (typeof errObj === 'number' && Number.isFinite(errObj) && errObj !== 0) {
    message =
      firstNonEmptyString(ev?.message, ev?.msg, ev?.detail) ||
      extractErrorArrayText(ev?.errors, 0, new Set(), { descriptiveOnly: true }) ||
      firstMeaningfulText(ev?.message, ev?.msg, ev?.detail) ||
      extractErrorArrayText(ev?.errors) ||
      String(errObj);
  } else if (Array.isArray(errObj)) {
    message =
      extractErrorArrayText(errObj, 0, new Set(), { descriptiveOnly: true }) ||
      firstNonEmptyString(ev?.message, ev?.msg, ev?.detail) ||
      extractErrorArrayText(ev?.errors, 0, new Set(), { descriptiveOnly: true }) ||
      firstMeaningfulText(ev?.message, ev?.msg, ev?.detail) ||
      extractErrorArrayText(errObj) ||
      extractErrorArrayText(ev?.errors);
  } else if (errObj && typeof errObj === 'object') {
    message =
      extractDeepErrorMessage(errObj, 0, new Set(), { descriptiveOnly: true }) ||
      firstNonEmptyString(ev?.message, ev?.msg, ev?.detail) ||
      extractErrorArrayText(ev?.errors, 0, new Set(), { descriptiveOnly: true }) ||
      extractDeepErrorMessage(errObj) ||
      firstMeaningfulText(ev?.message, ev?.msg, ev?.detail) ||
      extractDeepErrorCode(errObj) ||
      extractDeepErrorType(errObj) ||
      extractErrorArrayText(ev?.errors) ||
      (hasMeaningfulErrorValue(errObj) ? safeJsonStringify(errObj) : '');
  }
  if (!message) {
    message =
      extractDeepErrorMessage(ev?.data, 0, new Set(), { descriptiveOnly: true }) ||
      extractDeepErrorMessage(ev?.data) ||
      firstMeaningfulText(ev?.message, ev?.msg, ev?.detail) ||
      '';
  }
  if (!message) {
    message =
      firstNonEmptyString(ev?.message, ev?.msg, ev?.detail) ||
      extractErrorArrayText(ev?.errors, 0, new Set(), { descriptiveOnly: true }) ||
      firstMeaningfulText(ev?.message, ev?.msg, ev?.detail) ||
      extractErrorArrayText(ev?.errors);
  }
  return {
    attempt: safeAttempt,
    waitMs: effectiveWaitMs,
    status,
    message: message || 'Upstream retry limit reached',
  };
}

function buildOpencodeArgs({ stage, model, effort, opencodeModelEfforts, includeThinking, includeVariant = true }) {
  // Always pass --standalone in headless runs so injected OPENCODE_API_KEY and isolated env
  // never collide with a background OpenCode server session.
  // Use `--agent plan` in Stage 2 for native read-only enforcement and `--auto` in Stage 3.
  const args = ['run', '--format', 'json', '--archived', '--standalone'];
  if (includeThinking) {
    args.push('--thinking');
  }
  if (stage === 'plan') {
    args.push('--agent', 'plan');
  } else if (stage === 'implement') {
    args.push('--auto');
  }
  if (model) {
    const normalizedModel = resolveOpencodeModelArg(
      model,
      includeVariant ? effort : '',
      opencodeModelEfforts,
    );
    if (normalizedModel) {
      args.push('--model', normalizedModel);
    }
  }
  return args;
}

export async function runOpencodeTask({
  executable,
  prompt,
  model,
  apiKey = '',
  workspacePath,
  stage,
  effort = '',
  opencodeModelEfforts = null,
  timeoutSec = 420,
  signal,
  secrets = [],
}) {
  const cleanApiKey = String(apiKey ?? '').trim();
  const safeSecrets = Array.isArray(secrets) ? secrets : [];
  const allSecrets = cleanApiKey ? [...safeSecrets, cleanApiKey] : safeSecrets;

  const stagePrefix =
    stage === 'plan' && !prompt.includes('READ-ONLY')
      ? '[READ-ONLY] Do not edit or create files. Return a concise file-level specification.\n\n'
      : '';
  const headlessPrefix = prompt.includes('[HEADLESS GUARD]')
    ? ''
    : stage === 'plan'
      ? OPENCODE_PLAN_HEADLESS_GUARD
      : OPENCODE_IMPLEMENT_HEADLESS_GUARD;
  const prefixedPrompt = stagePrefix + headlessPrefix + prompt;

  const budget = resolveChildTimeoutBudget({ timeoutSec, stage, streaming: true });
  const deadlineAt = budget.timeoutMs > 0 ? Date.now() + budget.timeoutMs : 0;
  const headlessConfigJson = JSON.stringify(buildOpencodeHeadlessConfig({ idleTimeoutMs: budget.idleTimeoutMs, stage }));

  const executeAttempt = async ({ includeThinking, includeConfigOverlay, includeVariant, remTimeoutMs, remIdleMs }) => {
    const env = buildIsolatedRunnerEnv({
      ...OPENCODE_ISOLATION_ENV,
      MODEL_SCHEDULER_DEPTH: nextRecursionDepth(),
      ...(includeConfigOverlay ? { OPENCODE_CONFIG_CONTENT: headlessConfigJson } : {}),
      ...(cleanApiKey ? { OPENCODE_API_KEY: cleanApiKey } : {}),
    });
    const args = buildOpencodeArgs({
      stage,
      model,
      effort,
      opencodeModelEfforts,
      includeThinking,
      includeVariant,
    });

    const attemptController = new AbortController();
    let onParentAbort = null;
    if (signal) {
      if (signal.aborted) {
        attemptController.abort();
      } else {
        onParentAbort = () => attemptController.abort();
        signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    let pendingLine = '';
    let droppingLongLine = false;
    let stepCount = 0;
    let lastEventSummary = '';
    let retryFastFail = null;

    const handleProgressLine = (line) => {
      const t = line.trim();
      if (!t.startsWith('{') || t.length > OPENCODE_MAX_PROGRESS_LINE_CHARS) return;
      let ev;
      try {
        ev = JSON.parse(t);
      } catch {
        return;
      }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;
      const evType = String(ev.type || '').toLowerCase();
      const partType = String(ev.part?.type || '').toLowerCase();
      if (evType === 'step_start' || evType === 'step-start' || partType === 'step-start' || partType === 'step_start') {
        stepCount++;
      }
      const summary = summarizeOpencodeEvent(ev, evType, partType);
      if (summary) lastEventSummary = summary;

      if (evType === 'retry' && !retryFastFail && !signal?.aborted) {
        const info = extractRetryInfo(ev);
        if (info.waitMs > OPENCODE_MAX_RETRY_WAIT_MS || info.attempt >= OPENCODE_MAX_INTERNAL_RETRIES) {
          retryFastFail = info;
          attemptController.abort();
        }
      }
    };

    const onProgress = (stream, chunk) => {
      if (stream !== 'stdout' || !chunk) return;
      let text = String(chunk);
      if (droppingLongLine) {
        const nl = text.indexOf('\n');
        if (nl < 0) return;
        droppingLongLine = false;
        text = text.slice(nl + 1);
      }
      const combined = pendingLine + text;
      const lines = combined.split(/\r?\n/u);
      pendingLine = lines.pop() ?? '';
      if (pendingLine.length > OPENCODE_MAX_PROGRESS_LINE_CHARS) {
        pendingLine = '';
        droppingLongLine = true;
      }
      for (const line of lines) {
        handleProgressLine(line);
      }
    };

    try {
      const res = await runChildProcess({
        executable,
        args,
        cwd: workspacePath || process.cwd(),
        env,
        stdinText: prefixedPrompt,
        timeoutMs: remTimeoutMs,
        idleTimeoutMs: remIdleMs,
        signal: attemptController.signal,
        secrets: allSecrets,
        onProgress,
      });
      if (!droppingLongLine && pendingLine) {
        handleProgressLine(pendingLine);
      }
      const parsed = extractOpencodeOutput(res.stdout);
      return { res, parsed, retryFastFail, stepCount, lastEventSummary };
    } finally {
      if (signal && onParentAbort) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
  };

  let includeThinking = true;
  let includeConfigOverlay = true;
  let includeVariant = true;
  let attemptResult = await executeAttempt({
    includeThinking,
    includeConfigOverlay,
    includeVariant,
    remTimeoutMs: budget.timeoutMs,
    remIdleMs: budget.idleTimeoutMs,
  });

  let fallbackRetries = 0;
  while (
    fallbackRetries < 3 &&
    (!attemptResult.res.ok || Boolean(attemptResult.parsed.error)) &&
    !attemptResult.res.timedOut &&
    !attemptResult.res.aborted &&
    !attemptResult.retryFastFail &&
    !attemptResult.parsed.text &&
    !signal?.aborted
  ) {
    const diag = `${attemptResult.res.stderr || ''}\n${attemptResult.res.stdout || ''}\n${attemptResult.res.error || ''}`;
    const unknownThinkingFlag =
      includeThinking && /(?:unrecognized|unknown)\s+(?:flag|option)[^\n]*--thinking/iu.test(diag);
    const rejectedConfigOverlay =
      includeConfigOverlay &&
      /OPENCODE_CONFIG_CONTENT|rejected canonical configuration|rejected malformed JSON|invalid config/iu.test(diag);
    const variantWasAppended =
      Boolean(model) &&
      resolveOpencodeModelArg(model, effort, opencodeModelEfforts) !==
        resolveOpencodeModelArg(model, '', opencodeModelEfforts);
    const rejectedVariant =
      includeVariant &&
      variantWasAppended &&
      /provider\.no-route|Variant unavailable/iu.test(diag);

    const remHardMs = deadlineAt > 0 ? deadlineAt - Date.now() : budget.timeoutMs;
    const canRetry = budget.timeoutMs <= 0 || remHardMs >= OPENCODE_RETRY_FALLBACK_MIN_MS;
    if (!canRetry || (!unknownThinkingFlag && !rejectedConfigOverlay && !rejectedVariant)) {
      break;
    }

    if (unknownThinkingFlag) includeThinking = false;
    if (rejectedConfigOverlay) includeConfigOverlay = false;
    if (rejectedVariant) includeVariant = false;
    fallbackRetries++;

    const nextTimeoutMs = deadlineAt > 0 ? Math.max(OPENCODE_RETRY_FALLBACK_MIN_MS, remHardMs) : budget.timeoutMs;
    const nextIdleMs =
      budget.idleTimeoutMs > 0
        ? nextTimeoutMs > 0
          ? Math.min(budget.idleTimeoutMs, nextTimeoutMs)
          : budget.idleTimeoutMs
        : 0;

    const prevDurationMs = attemptResult.res.durationMs || 0;
    attemptResult = await executeAttempt({
      includeThinking,
      includeConfigOverlay,
      includeVariant,
      remTimeoutMs: nextTimeoutMs,
      remIdleMs: nextIdleMs,
    });
    attemptResult.res = {
      ...attemptResult.res,
      durationMs: prevDurationMs + (attemptResult.res.durationMs || 0),
    };
  }

  const { res, parsed, retryFastFail, stepCount, lastEventSummary } = attemptResult;
  const rawOutput = parsed.sawJson ? parsed.text : parsed.text || res.stdout.trim();
  const output = rawOutput ? redactSecrets(rawOutput, allSecrets) : '';

  if (retryFastFail && !signal?.aborted && !res.ok) {
    const waitSec = retryFastFail.waitMs > 0 ? Math.ceil(retryFastFail.waitMs / 1000) : 0;
    const detailParts = [`attempt ${retryFastFail.attempt}`];
    if (waitSec > 0) detailParts.push(`retry-after ${waitSec}s`);
    const fastFailError = `OpenCode retry aborted (${detailParts.join(', ')}): ${retryFastFail.message}`;
    return {
      ok: false,
      output,
      error: redactSecrets(fastFailError, allSecrets),
      usage: parsed.usage,
      exitCode: res.exitCode,
      code: null,
      status: retryFastFail.status,
      headers: waitSec > 0 ? { 'retry-after': String(waitSec) } : undefined,
      stderr: res.stderr,
      stdout: res.stdout,
      timedOut: false,
      timeoutReason: '',
      aborted: false,
      durationMs: res.durationMs,
    };
  }

  const ok = res.ok && !parsed.error && (stage === 'implement' || Boolean(output));
  let rawError =
    (res.timedOut || res.aborted ? res.error || parsed.error : parsed.error || res.error) ||
    (!ok
      ? res.stderr.trim() ||
        (stage === 'plan' && !output ? 'OpenCode CLI returned an empty planning response.' : res.stdout.trim().slice(-600))
      : '');
  if (res.timedOut) {
    const baseErr = res.error || 'Process timed out';
    if (parsed.error && !baseErr.includes(parsed.error)) {
      rawError = `${baseErr}; last OpenCode error: ${parsed.error}`;
    } else if (lastEventSummary) {
      const stepSuffix = stepCount > 0 ? ` (${stepCount} step${stepCount === 1 ? '' : 's'})` : '';
      rawError = `${baseErr}; last event: ${lastEventSummary}${stepSuffix}`;
    } else if (!parsed.sawJson) {
      rawError = `${baseErr}; no JSON events emitted before timeout`;
    }
  }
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
}

function addTokenTotals(acc, tok) {
  const input = Number(tok.input ?? tok.input_tokens ?? 0);
  const output = Number(tok.output ?? tok.output_tokens ?? 0);
  const reasoning = Number(tok.reasoning ?? tok.reasoning_output_tokens ?? 0);
  const cacheRead = Number(tok.cache?.read ?? tok.cached_input_tokens ?? tok.cache_read_input_tokens ?? 0);
  const cacheWrite = Number(tok.cache?.write ?? tok.cache_write_input_tokens ?? tok.cache_creation_input_tokens ?? 0);
  if (Number.isFinite(input)) acc.input_tokens += input;
  if (Number.isFinite(output)) acc.output_tokens += output;
  if (Number.isFinite(reasoning) && reasoning > 0) acc.reasoning_output_tokens += reasoning;
  if (Number.isFinite(cacheRead) && cacheRead > 0) acc.cached_input_tokens += cacheRead;
  if (Number.isFinite(cacheWrite) && cacheWrite > 0) acc.cache_write_input_tokens += cacheWrite;
}

export function extractOpencodeOutput(stdout) {
  const parts = [];
  let sawJson = false;
  let explicitUsage = null;
  let error = '';
  let errorStatus = null;
  let errorCode = '';
  let errorFromRetry = false;
  let stepTokenEvents = 0;
  const pickOcStatus = (evObj, activeErrObj, fallbackErrObj) => {
    const evDirect = extractObjectHttpStatus(evObj);
    if (evDirect !== null && evDirect >= 400) return evDirect;
    const isTool =
      String(evObj?.type || '').toLowerCase().includes('tool') ||
      String(evObj?.part?.type || '').toLowerCase().includes('tool');
    const partDirect = !isTool ? extractObjectHttpStatus(evObj?.part) : null;
    if (partDirect !== null && partDirect >= 400) return partDirect;
    const evDataStatus = !isTool ? extractDeepErrorStatus(evObj?.data) : null;
    if (evDataStatus !== null && evDataStatus >= 400) return evDataStatus;
    const partDataStatus = !isTool ? extractDeepErrorStatus(evObj?.part?.data) : null;
    if (partDataStatus !== null && partDataStatus >= 400) return partDataStatus;
    const aStatus = extractDeepErrorStatus(activeErrObj);
    if (aStatus !== null && aStatus >= 400) return aStatus;
    const fStatus = extractDeepErrorStatus(fallbackErrObj);
    if (fStatus !== null && fStatus >= 400) return fStatus;
    return evDirect ?? partDirect ?? evDataStatus ?? partDataStatus ?? aStatus ?? fStatus;
  };
  const stepTotals = {
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    reasoning_output_tokens: 0,
  };
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      sawJson = true;
      const evType = String(ev.type || '').toLowerCase();
      const partType = String(ev.part?.type || '').toLowerCase();

      const evStatusLower = String(ev.status || '').trim().toLowerCase();
      const evHttpStatus = extractObjectHttpStatus(ev);
      const isToolEv = evType.includes('tool') || partType.includes('tool');
      const partStatusLower = !isToolEv ? String(ev.part?.status || '').trim().toLowerCase() : '';
      const partHttpStatus = !isToolEv ? extractObjectHttpStatus(ev.part) : null;
      const evDataHttp = !isToolEv ? extractDeepErrorStatus(ev.data) : null;
      const partDataHttp = !isToolEv ? extractDeepErrorStatus(ev.part?.data) : null;
      const isErrorEvent =
        evType === 'error' ||
        ev.is_error === true ||
        ev.isError === true ||
        (evHttpStatus !== null && evHttpStatus >= 400) ||
        (partHttpStatus !== null && partHttpStatus >= 400) ||
        (evDataHttp !== null && evDataHttp >= 400) ||
        (partDataHttp !== null && partDataHttp >= 400) ||
        evStatusLower === 'failed' ||
        evStatusLower === 'error' ||
        evStatusLower === 'incomplete' ||
        evStatusLower === 'cancelled' ||
        evStatusLower === 'canceled' ||
        partStatusLower === 'failed' ||
        partStatusLower === 'error' ||
        partStatusLower === 'incomplete' ||
        partStatusLower === 'cancelled' ||
        partStatusLower === 'canceled' ||
        hasMeaningfulErrorValue(ev.error) ||
        hasMeaningfulErrorValue(ev.errors) ||
        (!isToolEv && (hasMeaningfulErrorValue(ev.part?.error) || hasMeaningfulErrorValue(ev.part?.errors)));
      if (isErrorEvent) {
        const hasMeaningfulError = ev.error !== true && hasMeaningfulErrorValue(ev.error);
        const partErr = !isToolEv && hasMeaningfulErrorValue(ev.part?.error) ? ev.part.error : null;
        const partErrorsDesc = !isToolEv
          ? extractErrorArrayText(ev.part?.errors, 0, new Set(), { descriptiveOnly: true })
          : '';
        const partErrorsText = !isToolEv ? extractErrorArrayText(ev.part?.errors) : '';
        const partMsg = !isToolEv
          ? firstMeaningfulText(ev.part?.message, ev.part?.detail) || extractDeepErrorMessage(ev.part?.data)
          : '';
        const partMsgStr = !isToolEv
          ? firstNonEmptyString(ev.part?.message, ev.part?.detail) ||
            extractDeepErrorMessage(ev.part?.data, 0, new Set(), { descriptiveOnly: true })
          : '';
        const evErrDesc = hasMeaningfulError
          ? extractDeepErrorMessage(ev.error, 0, new Set(), { descriptiveOnly: true })
          : '';
        const evOuterDesc =
          firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
          (!isToolEv ? extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true }) : '') ||
          extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true });
        const evOuterNum =
          firstMeaningfulText(ev.message, ev.msg, ev.detail) ||
          (!isToolEv ? extractDeepErrorMessage(ev.data) : '');
        const partErrDesc = partErr
          ? extractDeepErrorMessage(partErr, 0, new Set(), { descriptiveOnly: true })
          : '';
        const usePartFallback = Boolean(
          partErr &&
            ((!hasMeaningfulError && !evOuterDesc) ||
              isTypedEmptyBlankMessageError(ev.error) ||
              (!evErrDesc && !evOuterDesc && Boolean(partErrDesc))),
        );
        const activeErr = usePartFallback ? partErr : ev.error;
        const fallbackErr = usePartFallback
          ? hasMeaningfulError
            ? ev.error
            : null
          : hasMeaningfulError
            ? null
            : partErr;
        const parsedStatus = pickOcStatus(ev, activeErr, fallbackErr);
        const failedStatus = parsedStatus !== null && parsedStatus >= 400 ? parsedStatus : null;
        const rawCode =
          firstMeaningfulText(ev.code) ||
          extractDeepErrorCode(activeErr) ||
          extractDeepErrorCode(fallbackErr) ||
          (!isToolEv ? extractDeepErrorCode(ev.data) : '') ||
          (!isToolEv ? extractDeepErrorCode(ev.part?.data) : '');
        errorStatus = failedStatus;
        errorCode = rawCode;
        const rawErr = usePartFallback
          ? partErr
          : hasMeaningfulError
            ? ev.error
            : evOuterDesc || partErr || partErrorsDesc || partMsgStr || extractErrorArrayText(ev.errors) || partErrorsText || partMsg;
        let msg = '';
        if (typeof rawErr === 'string' && rawErr.trim()) {
          msg = rawErr.trim();
        } else if (typeof rawErr === 'number' && Number.isFinite(rawErr) && rawErr !== 0) {
          msg =
            evOuterDesc ||
            partMsgStr ||
            partErrorsDesc ||
            partMsg ||
            extractErrorArrayText(ev.errors) ||
            partErrorsText ||
            String(rawErr);
        } else if (Array.isArray(rawErr)) {
          msg =
            extractErrorArrayText(rawErr, 0, new Set(), { descriptiveOnly: true }) ||
            evOuterDesc ||
            partMsgStr ||
            partErrorsDesc ||
            partMsg ||
            extractErrorArrayText(rawErr) ||
            extractErrorArrayText(ev.errors) ||
            partErrorsText ||
            'OpenCode error';
        } else if (rawErr && typeof rawErr === 'object') {
          msg =
            extractDeepErrorMessage(rawErr, 0, new Set(), { descriptiveOnly: true }) ||
            evOuterDesc ||
            partMsgStr ||
            partErrorsDesc ||
            extractDeepErrorMessage(rawErr) ||
            evOuterNum ||
            partMsg ||
            extractDeepErrorCode(rawErr) ||
            extractDeepErrorType(rawErr) ||
            extractErrorArrayText(ev.errors) ||
            partErrorsText ||
            (hasMeaningfulErrorValue(rawErr) ? safeJsonStringify(rawErr).trim() : '') ||
            'OpenCode error';
        } else if (!hasMeaningfulError && hasMeaningfulErrorValue(ev.errors)) {
          msg = extractErrorArrayText(ev.errors) || partErrorsText || 'OpenCode error';
        } else {
          msg =
            evOuterDesc ||
            partMsgStr ||
            partErrorsDesc ||
            evOuterNum ||
            partMsg ||
            extractErrorArrayText(ev.errors) ||
            partErrorsText ||
            'OpenCode returned an error event.';
        }
        const prefixes = [];
        if (failedStatus && !new RegExp(`\\b${failedStatus}\\b`, 'u').test(msg)) {
          prefixes.push(`HTTP ${failedStatus}`);
        }
        if (rawCode && !msg.includes(rawCode)) {
          prefixes.push(rawCode);
        }
        error = prefixes.length > 0 ? `${prefixes.join(' ')}: ${msg}` : msg;
        errorFromRetry = evType === 'retry';
      }

      const isNonAssistantNoise =
        isErrorEvent ||
        evType === 'retry' ||
        evType === 'background_wait' ||
        evType === 'reasoning' ||
        evType === 'step-start' ||
        evType === 'step_start' ||
        evType === 'step-finish' ||
        evType === 'step_finish' ||
        evType.includes('tool') ||
        partType === 'reasoning' ||
        partType.includes('tool') ||
        partType === 'step-start' ||
        partType === 'step_start' ||
        partType === 'step-finish' ||
        partType === 'step_finish';

      if (!isNonAssistantNoise) {
        let addedText = '';
        if (typeof ev.text === 'string') addedText = ev.text;
        else if (typeof ev.content === 'string') addedText = ev.content;
        else if (typeof ev.part?.text === 'string') addedText = ev.part.text;
        else if (typeof ev.response === 'string') addedText = ev.response;
        if (addedText) {
          parts.push(addedText);
          if (addedText.trim()) {
            error = '';
            errorStatus = null;
            errorCode = '';
            errorFromRetry = false;
          }
        }
      } else if (!isErrorEvent) {
        const finishReason = String(ev.part?.reason ?? ev.reason ?? ev.finish ?? '').toLowerCase();
        const isNormalStepFinish =
          (evType === 'step-finish' || evType === 'step_finish' || partType === 'step-finish' || partType === 'step_finish') &&
          ['stop', 'end_turn', 'end-turn', 'completed', 'finish'].includes(finishReason);
        const isRecoveredToolActivity =
          errorFromRetry && (evType.includes('tool') || partType.includes('tool'));
        if ((isNormalStepFinish && errorFromRetry) || isRecoveredToolActivity) {
          error = '';
          errorStatus = null;
          errorCode = '';
          errorFromRetry = false;
        }
      }

      if (ev.usage && typeof ev.usage === 'object') {
        explicitUsage = ev.usage;
      } else if (ev.part?.tokens && typeof ev.part.tokens === 'object') {
        stepTokenEvents++;
        addTokenTotals(stepTotals, ev.part.tokens);
      } else if (ev.tokens && typeof ev.tokens === 'object') {
        stepTokenEvents++;
        addTokenTotals(stepTotals, ev.tokens);
      }
    } catch {
      // ignore
    }
  }
  let usage = explicitUsage;
  if (!usage && stepTokenEvents > 0) {
    usage = {
      input_tokens: stepTotals.input_tokens,
      output_tokens: stepTotals.output_tokens,
      ...(stepTotals.cached_input_tokens > 0 ? { cached_input_tokens: stepTotals.cached_input_tokens } : {}),
      ...(stepTotals.cache_write_input_tokens > 0 ? { cache_write_input_tokens: stepTotals.cache_write_input_tokens } : {}),
      ...(stepTotals.reasoning_output_tokens > 0 ? { reasoning_output_tokens: stepTotals.reasoning_output_tokens } : {}),
    };
  }
  return { text: parts.join('\n').trim(), usage, error, status: errorStatus, errorCode, sawJson };
}
