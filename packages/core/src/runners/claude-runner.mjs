/**
 * Official Claude Code CLI (`claude -p`) adapter for pay-as-you-go API keys.
 */

import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeBaseUrl } from '../catalog.mjs';
import { isPackyCodeProvider } from '../packycode.mjs';
import { redactSecrets } from '../redactor.mjs';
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
  resolveSafeHomedir,
  runChildProcess,
} from './base.mjs';

/**
 * Parse Claude Code CLI (`claude -p`) output from either `stream-json` NDJSON or legacy single-object JSON.
 */
export function parseClaudeOutput(stdout) {
  const raw = String(stdout ?? '');
  const trimmedOut = raw.trim();
  let lastResult = null;
  let fallbackObj = null;
  let lastAssistantUsage = null;
  let assistantError = null;
  let sawTextAfterError = false;
  let sawJsonEvent = false;
  const assistantTexts = [];

  const isFailedStatusStr = (s) => {
    const norm = String(s || '').trim().toLowerCase();
    return (
      norm === 'failed' ||
      norm === 'error' ||
      norm === 'cancelled' ||
      norm === 'canceled' ||
      norm === 'incomplete'
    );
  };
  const isResultErrObj = (res) => {
    const errVal = res?.error;
    const resHttp = extractObjectHttpStatus(res);
    const resDataHttp = extractDeepErrorStatus(res?.data);
    const hasFailedHttp = (resHttp !== null && resHttp >= 400) || (resDataHttp !== null && resDataHttp >= 400);
    const isBenignResultErr =
      res?.type === 'result' && res?.is_error === false && res?.isError !== true && isTypedEmptyBlankMessageError(errVal);
    return Boolean(
      res?.is_error ||
        res?.isError === true ||
        hasFailedHttp ||
        isFailedStatusStr(res?.status) ||
        res?.type === 'error' ||
        (res?.type === 'result' && typeof res?.subtype === 'string' && res.subtype.trim().toLowerCase().startsWith('error')) ||
        (!isBenignResultErr && hasMeaningfulErrorValue(errVal)) ||
        hasMeaningfulErrorValue(res?.errors),
    );
  };

  const extractClaudeEventError = (ev, fallbackMsg) => {
    const hasUsefulEvErr = ev.error !== true && hasMeaningfulErrorValue(ev.error);
    const evOuterStr = firstNonEmptyString(ev.message, ev.msg, ev.detail);
    const evOuterMsg = firstMeaningfulText(ev.message, ev.msg, ev.detail);
    const evErrorsDesc = extractErrorArrayText(ev.errors, 0, new Set(), { descriptiveOnly: true });
    const evErrorsText = extractErrorArrayText(ev.errors);
    const errObjHasMsg =
      hasUsefulEvErr &&
      ev.error &&
      typeof ev.error === 'object' &&
      !Array.isArray(ev.error) &&
      Boolean(extractDeepErrorMessage(ev.error, 0, new Set(), { descriptiveOnly: true }));
    const hasSelfDescErr =
      (typeof ev.error === 'string' && Boolean(ev.error.trim())) ||
      (Array.isArray(ev.error) &&
        Boolean(extractErrorArrayText(ev.error, 0, new Set(), { descriptiveOnly: true }))) ||
      errObjHasMsg;
    if ((ev.error === true || isTypedEmptyBlankMessageError(ev.error)) && (evOuterMsg || evErrorsDesc || evErrorsText)) {
      return evOuterStr || evErrorsDesc || evOuterMsg || evErrorsText;
    }
    if (hasUsefulEvErr && !hasSelfDescErr && (evErrorsDesc || evOuterMsg)) {
      return evOuterStr || evErrorsDesc || evOuterMsg;
    }
    if (hasUsefulEvErr) return ev.error;
    const evDataDesc = extractDeepErrorMessage(ev.data, 0, new Set(), { descriptiveOnly: true });
    return evOuterStr || evDataDesc || evErrorsDesc || evOuterMsg || evErrorsText || extractDeepErrorMessage(ev.data) || meaningfulErrorType(ev.error?.type) || fallbackMsg;
  };

  const collectAssistant = (ev) => {
    const content = ev?.message?.content;
    let joined = '';
    if (Array.isArray(content)) {
      joined = content
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('');
      if (joined) assistantTexts.push(joined);
    }
    if (hasMeaningfulErrorValue(ev?.error) || hasMeaningfulErrorValue(ev?.errors)) {
      assistantError = extractClaudeEventError(ev, 'Claude CLI returned an error assistant event.');
      sawTextAfterError = false;
    } else if (ev?.is_error === true || ev?.isError === true) {
      assistantError =
        firstNonEmptyString(ev.message, ev.msg, ev.detail) ||
        joined.trim() ||
        firstMeaningfulText(ev.message, ev.msg, ev.detail) ||
        'Claude CLI returned an error assistant event.';
      sawTextAfterError = false;
    } else if (joined.trim().length > 0) {
      sawTextAfterError = true;
    }
    if (ev?.message?.usage && typeof ev.message.usage === 'object') {
      lastAssistantUsage = ev.message.usage;
    }
  };

  if (trimmedOut) {
    let parsedWhole = false;
    if (trimmedOut.startsWith('{')) {
      try {
        const whole = JSON.parse(trimmedOut);
        if (whole && typeof whole === 'object' && !Array.isArray(whole)) {
          if (whole.type === 'result') {
            lastResult = whole;
            sawJsonEvent = true;
            parsedWhole = true;
          } else if (whole.type === 'error') {
            const evHttp = extractObjectHttpStatus(whole);
            const evDataHttp = extractDeepErrorStatus(whole.data);
            const effHttp = (evHttp !== null && evHttp >= 400 ? evHttp : null) ?? (evDataHttp !== null && evDataHttp >= 400 ? evDataHttp : null);
            assistantError = extractClaudeEventError(
              whole,
              effHttp !== null
                ? `Claude CLI reported HTTP ${effHttp}.`
                : 'Claude CLI returned an error event.',
            );
            sawTextAfterError = false;
            sawJsonEvent = true;
            parsedWhole = true;
          } else if (whole.type === 'assistant') {
            const evHttp = extractObjectHttpStatus(whole);
            const evDataHttp = extractDeepErrorStatus(whole.data);
            const effHttp = (evHttp !== null && evHttp >= 400 ? evHttp : null) ?? (evDataHttp !== null && evDataHttp >= 400 ? evDataHttp : null);
            if (effHttp !== null || isFailedStatusStr(whole.status)) {
              assistantError = extractClaudeEventError(
                whole,
                effHttp !== null
                  ? `Claude CLI reported HTTP ${effHttp}.`
                  : 'Claude CLI returned a failed assistant event.',
              );
              sawTextAfterError = false;
            } else {
              collectAssistant(whole);
            }
            sawJsonEvent = true;
            parsedWhole = true;
          } else if (
            whole.type === 'system' &&
            (String(whole.subtype || '').trim().toLowerCase().startsWith('error') ||
              whole.is_error === true ||
              whole.isError === true ||
              (extractObjectHttpStatus(whole) !== null && extractObjectHttpStatus(whole) >= 400) ||
              (extractDeepErrorStatus(whole.data) !== null && extractDeepErrorStatus(whole.data) >= 400) ||
              isFailedStatusStr(whole.status) ||
              hasMeaningfulErrorValue(whole.error) ||
              hasMeaningfulErrorValue(whole.errors))
          ) {
            const evHttp = extractObjectHttpStatus(whole);
            const evDataHttp = extractDeepErrorStatus(whole.data);
            const effHttp = (evHttp !== null && evHttp >= 400 ? evHttp : null) ?? (evDataHttp !== null && evDataHttp >= 400 ? evDataHttp : null);
            assistantError = extractClaudeEventError(
              whole,
              effHttp !== null
                ? `Claude CLI reported HTTP ${effHttp}.`
                : 'Claude CLI returned a system error event.',
            );
            sawTextAfterError = false;
            sawJsonEvent = true;
            parsedWhole = true;
          } else if (
            typeof whole.result === 'string' ||
            typeof whole.is_error === 'boolean' ||
            typeof whole.isError === 'boolean' ||
            (whole.usage && typeof whole.usage === 'object') ||
            whole.error !== undefined ||
            Array.isArray(whole.errors) ||
            extractObjectHttpStatus(whole) !== null ||
            isFailedStatusStr(whole.status)
          ) {
            fallbackObj = whole;
            sawJsonEvent = true;
            parsedWhole = true;
          }
        }
      } catch {
        // Fall through to NDJSON line scan
      }
    }

    if (!parsedWhole) {
      for (const line of trimmedOut.split(/\r?\n/u)) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        let ev;
        try {
          ev = JSON.parse(t);
        } catch {
          continue;
        }
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
        sawJsonEvent = true;
        if (ev.type === 'result') {
          lastResult = ev;
          const hasResultText =
            (typeof ev.result === 'string' && ev.result.trim().length > 0) || sawTextAfterError;
          if (!isResultErrObj(ev) && hasResultText) {
            assistantError = null;
            sawTextAfterError = false;
          }
        } else if (ev.type === 'error') {
          const evHttp = extractObjectHttpStatus(ev);
          const evDataHttp = extractDeepErrorStatus(ev.data);
          const effHttp = (evHttp !== null && evHttp >= 400 ? evHttp : null) ?? (evDataHttp !== null && evDataHttp >= 400 ? evDataHttp : null);
          assistantError = extractClaudeEventError(
            ev,
            effHttp !== null
              ? `Claude CLI reported HTTP ${effHttp}.`
              : 'Claude CLI returned an error event.',
          );
          sawTextAfterError = false;
        } else if (ev.type === 'assistant') {
          const evHttp = extractObjectHttpStatus(ev);
          const evDataHttp = extractDeepErrorStatus(ev.data);
          const effHttp = (evHttp !== null && evHttp >= 400 ? evHttp : null) ?? (evDataHttp !== null && evDataHttp >= 400 ? evDataHttp : null);
          if (effHttp !== null || isFailedStatusStr(ev.status)) {
            assistantError = extractClaudeEventError(
              ev,
              effHttp !== null
                ? `Claude CLI reported HTTP ${effHttp}.`
                : 'Claude CLI returned a failed assistant event.',
            );
            sawTextAfterError = false;
          } else {
            collectAssistant(ev);
          }
        } else if (ev.type === 'system') {
          const evHttp = extractObjectHttpStatus(ev);
          const evDataHttp = extractDeepErrorStatus(ev.data);
          const effHttp = (evHttp !== null && evHttp >= 400 ? evHttp : null) ?? (evDataHttp !== null && evDataHttp >= 400 ? evDataHttp : null);
          if (
            String(ev.subtype || '').trim().toLowerCase().startsWith('error') ||
            ev.is_error === true ||
            ev.isError === true ||
            effHttp !== null ||
            isFailedStatusStr(ev.status) ||
            hasMeaningfulErrorValue(ev.error) ||
            hasMeaningfulErrorValue(ev.errors)
          ) {
            assistantError = extractClaudeEventError(
              ev,
              effHttp !== null
                ? `Claude CLI reported HTTP ${effHttp}.`
                : 'Claude CLI returned a system error event.',
            );
            sawTextAfterError = false;
          }
        } else if (ev.type !== 'user') {
          fallbackObj = ev;
        }
      }
    }
  }

  const parsed = lastResult || fallbackObj;
  const isResultError = Boolean(isResultErrObj(parsed));
  const isError = Boolean(isResultError || assistantError);
  const resultStr = typeof parsed?.result === 'string' ? parsed.result : '';
  const assistantJoined = assistantTexts.join('\n');
  const output = resultStr
    ? resultStr
    : !isError && assistantJoined
      ? assistantJoined
      : sawJsonEvent
        ? ''
        : trimmedOut;

  let usage = parsed?.usage || null;
  if (!usage && parsed) {
    const hasIn = parsed.total_input_tokens !== undefined && Number.isFinite(Number(parsed.total_input_tokens));
    const hasOut = parsed.total_output_tokens !== undefined && Number.isFinite(Number(parsed.total_output_tokens));
    if (hasIn || hasOut) {
      usage = {
        input_tokens: hasIn ? Number(parsed.total_input_tokens) : 0,
        output_tokens: hasOut ? Number(parsed.total_output_tokens) : 0,
      };
    }
  }
  if (!usage && lastAssistantUsage) {
    usage = lastAssistantUsage;
  }

  return { parsed, isError, isResultError, assistantError, output, usage };
}

function resolveClaudeScratchBaseDataDir(dataDir) {
  if (dataDir) return dataDir;
  if (process.env.MODEL_SCHEDULER_DATA_DIR) return process.env.MODEL_SCHEDULER_DATA_DIR;
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  const safeHome = resolveSafeHomedir();
  if (safeHome) return join(safeHome, '.gemini', 'antigravity', 'plugin_data', 'model-scheduler');
  return join(tmpdir(), 'model-scheduler');
}

export async function sweepStaleClaudeTmp(dataDir, maxAgeMs = 24 * 60 * 60 * 1000) {
  const baseDataDir = resolveClaudeScratchBaseDataDir(dataDir);
  const claudeScratchBase = join(baseDataDir, '.claude-tmp');
  try {
    const entries = await readdir(claudeScratchBase);
    const now = Date.now();
    await Promise.all(
      entries
        .filter((name) => name.startsWith('run-'))
        .map(async (name) => {
          const full = join(claudeScratchBase, name);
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

export async function runClaudeTask({
  executable,
  prompt,
  model,
  baseUrl,
  apiKey,
  workspacePath,
  dataDir = '',
  stage,
  effort = '',
  disableGitInstructions = true,
  disable1mContext = false,
  timeoutSec = 300,
  signal,
  secrets = [],
}) {
  // Claude Code CLI always appends `/v1/messages` to ANTHROPIC_BASE_URL, so strip a trailing `/v1`
  // to avoid `/v1/v1/messages` 404s on relays or official endpoints.
  const rawBaseUrl = String(baseUrl ?? '').trim();
  const cleanApiKey = String(apiKey ?? '').trim();
  if (rawBaseUrl && !cleanApiKey) {
    return {
      ok: false,
      output: '',
      error: 'API Key is missing.',
      status: 401,
      exitCode: 401,
      code: null,
      stderr: '401 API Key is missing.',
      stdout: '',
      timedOut: false,
      timeoutReason: '',
      aborted: false,
      durationMs: 0,
    };
  }
  const rawNormalized = rawBaseUrl ? normalizeBaseUrl(rawBaseUrl, 'claude') : '';
  if (rawBaseUrl && !rawNormalized) {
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
  const normalizedUrl = rawNormalized.replace(/\/v1$/iu, '');
  let isOfficialAnthropic = false;
  if (normalizedUrl) {
    try {
      const u = new URL(normalizedUrl);
      isOfficialAnthropic =
        u.protocol === 'https:' &&
        u.hostname.toLowerCase().replace(/\.$/u, '') === 'api.anthropic.com' &&
        (u.port === '' || u.port === '443') &&
        (u.pathname === '' || u.pathname === '/') &&
        u.search === '' &&
        u.hash === '';
    } catch {
      isOfficialAnthropic = false;
    }
  }
  const isCustomRelay = Boolean(normalizedUrl && !isOfficialAnthropic);
  const isPackyRelay = Boolean(isCustomRelay && cleanApiKey && isPackyCodeProvider({ baseUrl: normalizedUrl }, normalizedUrl));

  const envOverrides = {
    MODEL_SCHEDULER_DEPTH: nextRecursionDepth(),
    // Prevent background updater, telemetry, and nonessential network traffic in headless runs
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_BUG_COMMAND: '1',
    DISABLE_ERROR_REPORTING: '1',
  };

  if (isCustomRelay) {
    envOverrides.ANTHROPIC_BASE_URL = normalizedUrl;
    // Prevent experimental beta headers from causing 400/422 on third-party relays (e.g. PackyCode)
    envOverrides.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
    // Stabilize prompt cache keys across file edits on pay-as-you-go relays (official PackyCode guidance)
    if (disableGitInstructions !== false) {
      envOverrides.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '1';
    }
  } else if (disableGitInstructions === true) {
    envOverrides.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '1';
  }

  if (disable1mContext === true) {
    envOverrides.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';
  }

  // When routing non-Claude models (e.g., DeepSeek / GLM / Kimi / MiniMax on PackyCode) through Claude Code,
  // pin default Haiku/Sonnet/Opus subagent models to the selected model so internal auxiliary calls don't fail.
  const trimmedModel = String(model ?? '').trim();
  if (isCustomRelay && trimmedModel && !/claude|opus|sonnet|haiku/iu.test(trimmedModel)) {
    envOverrides.ANTHROPIC_DEFAULT_HAIKU_MODEL = trimmedModel;
    envOverrides.ANTHROPIC_DEFAULT_SONNET_MODEL = trimmedModel;
    envOverrides.ANTHROPIC_DEFAULT_OPUS_MODEL = trimmedModel;
    envOverrides.CLAUDE_CODE_SUBAGENT_MODEL = trimmedModel;
  }

  const buildArgs = ({ useBare }) => {
    const cliArgs = [
      '-p',
      ...(useBare ? ['--bare'] : ['--setting-sources', '']),
      '--no-session-persistence',
      '--strict-mcp-config',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'dontAsk',
    ];
    if (trimmedModel) {
      cliArgs.push('--model', trimmedModel);
    }
    const normEffort = String(effort ?? '').trim().toLowerCase();
    if (normEffort && normEffort !== 'none') {
      // Claude Code CLI `--effort` supports low/medium/high/xhigh/max (omit `none` to avoid CLI rejection)
      cliArgs.push('--effort', normEffort);
    }
    if (stage === 'plan') {
      cliArgs.push('--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep');
    } else {
      cliArgs.push('--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash');
    }
    return cliArgs;
  };

  let tempClaudeDir = null;
  const allSecrets = [...(Array.isArray(secrets) ? secrets : []), cleanApiKey].filter(Boolean);
  const { timeoutMs, idleTimeoutMs } = resolveChildTimeoutBudget({ timeoutSec, stage, streaming: true });
  let res;
  try {
    let useBare = !isPackyRelay;
    if (isPackyRelay) {
      // PackyCode `cc` group inspects authentic Claude Code attribution headers and system prompt
      // and expects `ANTHROPIC_AUTH_TOKEN` (Authorization: Bearer). Avoid `--bare` (which forces
      // CLAUDE_CODE_SIMPLE=1 and strips attribution), while isolating user config/keychain via an
      // ephemeral `0700` `CLAUDE_CONFIG_DIR` + `--setting-sources ""`.
      const baseDataDir = resolveClaudeScratchBaseDataDir(dataDir);
      const claudeScratchBase = join(baseDataDir, '.claude-tmp');
      await mkdir(claudeScratchBase, { recursive: true, mode: 0o700 });
      tempClaudeDir = await mkdtemp(join(claudeScratchBase, 'run-'));
      envOverrides.CLAUDE_CONFIG_DIR = tempClaudeDir;
      envOverrides.ANTHROPIC_AUTH_TOKEN = cleanApiKey;
    } else {
      // `--bare` mode strictly authenticates via ANTHROPIC_API_KEY (never reads keychain/OAuth)
      envOverrides.ANTHROPIC_API_KEY = cleanApiKey || apiKey;
    }

    let env = buildIsolatedRunnerEnv(envOverrides);
    res = await runChildProcess({
      executable,
      args: buildArgs({ useBare }),
      cwd: workspacePath || process.cwd(),
      env,
      stdinText: prompt,
      timeoutMs,
      idleTimeoutMs,
      signal,
      secrets: allSecrets,
    });

    // Backward-compatibility fallback if an older Claude CLI rejects `--setting-sources`
    if (
      isPackyRelay &&
      !res.ok &&
      !res.timedOut &&
      !res.aborted &&
      /(?:unknown|unrecognized)\s+(?:option|flag)[^\n]*setting-sources/iu.test(`${res.stderr || ''}\n${res.error || ''}`)
    ) {
      useBare = true;
      delete envOverrides.ANTHROPIC_AUTH_TOKEN;
      envOverrides.ANTHROPIC_API_KEY = cleanApiKey;
      env = buildIsolatedRunnerEnv(envOverrides);
      const prevDur = res.durationMs || 0;
      res = await runChildProcess({
        executable,
        args: buildArgs({ useBare }),
        cwd: workspacePath || process.cwd(),
        env,
        stdinText: prompt,
        timeoutMs,
        idleTimeoutMs,
        signal,
        secrets: allSecrets,
      });
      res = { ...res, durationMs: prevDur + (res.durationMs || 0) };
    }
  } finally {
    if (tempClaudeDir) {
      await rm(tempClaudeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
  }

  const trimmedOut = res.stdout.trim();
  const { parsed, isError, isResultError, assistantError, output: rawOutput, usage } = parseClaudeOutput(res.stdout);
  const output = redactSecrets(String(rawOutput ?? '').trim(), allSecrets);
  const ok = res.ok && !isError && (stage === 'implement' || Boolean(output));
  const parsedErrorsDesc = extractErrorArrayText(parsed?.errors, 0, new Set(), { descriptiveOnly: true });
  const parsedErrorsText = extractErrorArrayText(parsed?.errors);
  const formattedAssistantError =
    typeof assistantError === 'string'
      ? assistantError.trim()
      : typeof assistantError === 'number' && Number.isFinite(assistantError) && assistantError !== 0
        ? String(assistantError)
        : Array.isArray(assistantError)
          ? extractErrorArrayText(assistantError)
          : assistantError && typeof assistantError === 'object'
            ? extractDeepErrorMessage(assistantError) ||
              extractDeepErrorCode(assistantError) ||
              extractDeepErrorType(assistantError) ||
              (hasMeaningfulErrorValue(assistantError) ? JSON.stringify(assistantError).trim() : '')
            : assistantError
              ? String(assistantError).trim()
              : '';
  const isMeaningfulParsedErr = hasMeaningfulErrorValue(parsed?.error);
  const parsedErrText =
    (isMeaningfulParsedErr && typeof parsed.error !== 'number' && parsed.error !== true
      ? extractDeepErrorMessage(parsed.error, 0, new Set(), { descriptiveOnly: true })
      : '') ||
    ((isMeaningfulParsedErr || isResultError) ? firstNonEmptyString(parsed?.message, parsed?.msg, parsed?.detail) : '') ||
    parsedErrorsDesc ||
    extractDeepErrorMessage(parsed?.data, 0, new Set(), { descriptiveOnly: true }) ||
    (isResultError && typeof parsed?.result === 'string' && parsed.result.trim()) ||
    formattedAssistantError ||
    (isMeaningfulParsedErr && typeof parsed.error !== 'number' && parsed.error !== true
      ? extractDeepErrorMessage(parsed.error)
      : '') ||
    ((isMeaningfulParsedErr || isResultError) ? firstMeaningfulText(parsed?.message, parsed?.msg, parsed?.detail) : '') ||
    extractDeepErrorMessage(parsed?.data) ||
    (isMeaningfulParsedErr
      ? typeof parsed.error === 'number' && Number.isFinite(parsed.error) && parsed.error !== 0
        ? String(parsed.error)
        : Array.isArray(parsed.error)
          ? extractErrorArrayText(parsed.error)
          : typeof parsed.error === 'object'
            ? extractDeepErrorCode(parsed.error) ||
              extractDeepErrorType(parsed.error) ||
              JSON.stringify(parsed.error).trim()
            : parsed.error !== true
              ? String(parsed.error).trim()
              : ''
      : '') ||
    parsedErrorsText;
  const parsedHttpErr = (() => {
    const d = extractObjectHttpStatus(parsed);
    if (d !== null && d >= 400) return d;
    const dd = extractDeepErrorStatus(parsed?.data);
    if (dd !== null && dd >= 400) return dd;
    return d ?? dd;
  })();
  const rawError =
    res.timedOut || res.aborted
      ? res.error || parsedErrText || res.stderr.trim()
      : isError
        ? parsedErrText ||
          res.stderr.trim() ||
          (parsedHttpErr !== null && parsedHttpErr >= 400
            ? `Claude CLI reported HTTP ${parsedHttpErr}.`
            : 'Claude CLI reported an error.')
        : res.error ||
          (!ok
            ? res.stderr.trim() ||
              (stage === 'plan' && !output ? 'Claude CLI returned an empty planning response.' : trimmedOut.slice(-600))
            : '');
  return {
    ok,
    output,
    error: rawError ? redactSecrets(rawError, allSecrets) : '',
    usage,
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
}
