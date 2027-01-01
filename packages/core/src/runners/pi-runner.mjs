/**
 * Official Pi Coding Agent CLI (`pi --mode json -p`) adapter.
 * - Native subscription mode preserves the user's `PI_CODING_AGENT_DIR` / `~/.pi/agent` login state
 *   (never reads or modifies `auth.json` or `settings.json`).
 * - PAYG mode creates an isolated `0o700` temp `PI_CODING_AGENT_DIR` with `models.json` referencing
 *   `$MODEL_SCHEDULER_PI_API_KEY` (zero plaintext API keys written to disk) and removes it in `finally`.
 */

import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeBaseUrl } from '../catalog.mjs';
import { redactSecrets } from '../redactor.mjs';
import {
  buildIsolatedRunnerEnv,
  ensureEssentialPlatformEnv,
  extractDeepErrorCode,
  extractDeepErrorMessage,
  extractDeepErrorStatus,
  extractObjectHttpStatus,
  nextRecursionDepth,
  resolveChildTimeoutBudget,
  runChildProcess,
} from './base.mjs';

const WIRE_TO_PI_API = Object.freeze({
  chat: 'openai-completions',
  responses: 'openai-responses',
  anthropic: 'anthropic-messages',
  gemini: 'google-generative-ai',
});

const VALID_PI_THINKING = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function mapEffortToPi(effort = '') {
  const norm = String(effort ?? '').trim().toLowerCase();
  if (!norm) return '';
  if (norm === 'none') return 'off';
  return VALID_PI_THINKING.has(norm) ? norm : '';
}

export function buildPiNativeEnv(envOverrides = {}, { platform = process.platform, baseEnv = process.env } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (/^(?:ANTIGRAVITY|CODEIUM)_/iu.test(k)) continue;
    if (k.toUpperCase() === 'MODEL_SCHEDULER_PI_API_KEY') continue;
    out[k] = v;
  }
  const merged = ensureEssentialPlatformEnv(out, { platform });
  if (platform === 'win32') {
    for (const [overrideKey, overrideVal] of Object.entries(envOverrides || {})) {
      const upper = overrideKey.toUpperCase();
      for (const existingKey of Object.keys(merged)) {
        if (existingKey !== overrideKey && existingKey.toUpperCase() === upper) {
          delete merged[existingKey];
        }
      }
      if (overrideVal === undefined) delete merged[overrideKey];
      else merged[overrideKey] = overrideVal;
    }
    return merged;
  }
  return { ...merged, ...envOverrides };
}

export function buildPiModelsConfig({
  wireApi = 'chat',
  baseUrl = '',
  model = '',
  apiKeyEnvName = 'MODEL_SCHEDULER_PI_API_KEY',
  reasoning = false,
} = {}) {
  const api = WIRE_TO_PI_API[String(wireApi || 'chat').trim().toLowerCase()] || 'openai-completions';
  let cleanUrl = String(baseUrl ?? '').trim().replace(/\/+$/u, '');
  if (api === 'google-generative-ai' && cleanUrl) {
    try {
      const parsed = new URL(cleanUrl);
      const pathname = parsed.pathname.replace(/\/+$/u, '');
      if (!/\/v\d+(?:alpha|beta)?$/iu.test(pathname)) {
        parsed.pathname = `${pathname}/v1beta`;
        cleanUrl = parsed.toString().replace(/\/+$/u, '');
      }
    } catch {
      if (!/\/v\d+(?:alpha|beta)?$/iu.test(cleanUrl)) {
        cleanUrl = `${cleanUrl}/v1beta`;
      }
    }
  }
  const cleanModel = String(model ?? '').trim();
  const envRef = `$${String(apiKeyEnvName || 'MODEL_SCHEDULER_PI_API_KEY').replace(/^\$/u, '')}`;
  const modelEntry = cleanModel
    ? { id: cleanModel, name: cleanModel, ...(reasoning ? { reasoning: true } : {}) }
    : null;
  return {
    providers: {
      'ms-custom': {
        baseUrl: cleanUrl,
        api,
        apiKey: envRef,
        models: modelEntry ? [modelEntry] : [],
      },
    },
  };
}

const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
const PI_TABLE_META_TOKEN_RE = /^(?:\d+(?:\.\d+)?[KMB]?|yes|no|true|false|-)$/iu;

export function parsePiModelsTable(stdout) {
  const seen = new Set();
  const models = [];
  let sawHeader = false;
  let headerCols = 0;

  for (const rawLine of String(stdout ?? '').split(/\r?\n/u)) {
    const line = rawLine.replace(ANSI_CSI_RE, '').trim();
    if (!line || /^[-─=|\s]+$/u.test(line)) continue;
    const cols = line.split(/\s+/u);
    if (cols.length < 2) continue;
    const provider = cols[0].trim();
    const model = cols[1].trim();
    if (provider.toLowerCase() === 'provider' && model.toLowerCase() === 'model') {
      sawHeader = true;
      headerCols = cols.length;
      continue;
    }
    if (
      !provider ||
      !model ||
      provider.toLowerCase().startsWith('error') ||
      provider.toLowerCase().startsWith('warning') ||
      !/^[a-z0-9][a-z0-9._-]*$/iu.test(provider) ||
      !/^[A-Za-z0-9._:/+-]+$/u.test(model)
    ) {
      continue;
    }
    const trailing = cols.slice(2, 6);
    const hasMetaToken = trailing.some((tok) => PI_TABLE_META_TOKEN_RE.test(tok));
    const looksLikeTableRow = sawHeader
      ? (headerCols <= 2 && cols.length === 2) || (cols.length >= 3 && (hasMetaToken || cols.length <= headerCols))
      : cols.length >= 4 && hasMetaToken;
    if (!looksLikeTableRow) continue;
    if (sawHeader && !hasMetaToken && cols.length > 6) continue;
    const id = model.includes('/') ? model : `${provider}/${model}`;
    if (!seen.has(id)) {
      seen.add(id);
      models.push(id);
    }
  }
  return models;
}

export async function fetchPiModelsFromCli(cliManager, { timeoutMs = 20_000 } = {}) {
  const cliInfo = await cliManager?.resolveExecutable?.('pi');
  if (!cliInfo?.executable) {
    return {
      ok: false,
      models: [],
      latencyMs: 0,
      source: 'pi-cli',
      error: 'Official CLI "pi" is not installed. Install it in CLI Tools.',
    };
  }
  const res = await runChildProcess({
    executable: cliInfo.executable,
    args: ['--list-models'],
    env: buildPiNativeEnv({
      MODEL_SCHEDULER_DEPTH: nextRecursionDepth(),
      MODEL_SCHEDULER_NO_SKILL_SYNC: '1',
      MODEL_SCHEDULER_DISABLE_HOOKS: '1',
    }),
    timeoutMs,
  });
  if (!res.ok) {
    return {
      ok: false,
      models: [],
      latencyMs: res.durationMs || 0,
      source: 'pi-cli',
      error: res.error || res.stderr.trim() || 'Failed to list models from Pi CLI.',
    };
  }
  const models = parsePiModelsTable(res.stdout);
  return {
    ok: models.length > 0,
    models,
    latencyMs: res.durationMs || 0,
    source: 'pi-cli',
    error: models.length > 0 ? '' : 'Pi CLI returned no available models. Sign in or configure a provider in Pi first.',
  };
}

export async function sweepStalePiTmp(dataDir, maxAgeMs = 2 * 60 * 60 * 1000) {
  const baseDataDir = dataDir || process.env.MODEL_SCHEDULER_DATA_DIR || '';
  if (!baseDataDir) return;
  const scratchBase = join(baseDataDir, '.pi-tmp');
  try {
    const entries = await readdir(scratchBase);
    const now = Date.now();
    await Promise.all(
      entries
        .filter((name) => name.startsWith('run-'))
        .map(async (name) => {
          const full = join(scratchBase, name);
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

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

function normalizePiUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = Number(raw.input ?? raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens ?? 0);
  const output = Number(raw.output ?? raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens ?? 0);
  const cached = Number(raw.cacheRead ?? raw.cachedTokens ?? raw.cached_tokens ?? 0);
  const totalRaw = Number(raw.totalTokens ?? raw.total_tokens ?? 0);
  const hasAny =
    Number.isFinite(input) && input > 0 ||
    Number.isFinite(output) && output > 0 ||
    Number.isFinite(cached) && cached > 0 ||
    Number.isFinite(totalRaw) && totalRaw > 0;
  if (!hasAny) return null;
  const inTokens = Number.isFinite(input) && input > 0 ? input : 0;
  const outTokens = Number.isFinite(output) && output > 0 ? output : 0;
  const cachedTokens = Number.isFinite(cached) && cached > 0 ? cached : 0;
  const totalTokens = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : inTokens + outTokens;
  return {
    input_tokens: inTokens,
    output_tokens: outTokens,
    cached_tokens: cachedTokens,
    total_tokens: totalTokens,
  };
}

export function extractPiOutput(stdout) {
  let agentEndText = '';
  let lastMessageEndText = '';
  let deltaText = '';
  let usage = null;
  let error = '';
  let status = null;
  let errorCode = '';
  let stopReason = '';
  let sawJson = false;
  let sawTopLevelError = false;

  const inspectAssistantMessage = (msg, { allowClearError = true } = {}) => {
    if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') return '';
    const textPart = extractTextFromContent(msg.content);
    const u = normalizePiUsage(msg.usage);
    if (u) usage = u;
    if (typeof msg.stopReason === 'string' && msg.stopReason) {
      stopReason = msg.stopReason;
    }
    if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
      const msgErr =
        (typeof msg.errorMessage === 'string' && msg.errorMessage.trim()) ||
        extractDeepErrorMessage(msg.error) ||
        `Pi CLI stopped with reason: ${msg.stopReason}`;
      error = msgErr;
      const st = extractDeepErrorStatus(msg.error) ?? extractObjectHttpStatus(msg);
      if (st !== null && st >= 400) status = st;
      const cd = extractDeepErrorCode(msg.error);
      if (cd) errorCode = cd;
    } else if (allowClearError && msg.stopReason === 'stop') {
      error = '';
      status = null;
      errorCode = '';
      sawTopLevelError = false;
    }
    return textPart;
  };

  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    sawJson = true;

    if (ev.type === 'error') {
      sawTopLevelError = true;
      const msg =
        (typeof ev.message === 'string' && ev.message.trim()) ||
        (typeof ev.error === 'string' && ev.error.trim()) ||
        extractDeepErrorMessage(ev.error) ||
        'Pi CLI returned an error event.';
      error = msg;
      const st = extractObjectHttpStatus(ev) ?? extractDeepErrorStatus(ev.error);
      if (st !== null && st >= 400) status = st;
      const cd = extractDeepErrorCode(ev.error) || (typeof ev.code === 'string' ? ev.code : '');
      if (cd) errorCode = cd;
      continue;
    }

    if (ev.type === 'message_update') {
      const inner = ev.assistantMessageEvent;
      if (inner && inner.type === 'text_delta' && typeof inner.delta === 'string') {
        deltaText += inner.delta;
      }
      continue;
    }

    if (ev.type === 'message_end' && ev.message) {
      const t = inspectAssistantMessage(ev.message, { allowClearError: true });
      if (t) lastMessageEndText = t;
      continue;
    }

    if (ev.type === 'agent_end' && Array.isArray(ev.messages)) {
      for (let i = ev.messages.length - 1; i >= 0; i--) {
        const msg = ev.messages[i];
        if (msg && msg.role === 'assistant') {
          const t = inspectAssistantMessage(msg, { allowClearError: !sawTopLevelError });
          if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
            agentEndText = t;
            break;
          }
          if (t) {
            agentEndText = t;
            break;
          }
          break;
        }
      }
      continue;
    }
  }

  const isFailed = stopReason === 'error' || stopReason === 'aborted' || Boolean(error);
  const text = (isFailed ? agentEndText : agentEndText || lastMessageEndText || deltaText || '').trim();
  return {
    text,
    usage,
    error,
    status,
    errorCode,
    stopReason,
    sawJson,
  };
}

export async function runPiTask({
  executable,
  prompt,
  model = '',
  baseUrl = '',
  wireApi = 'chat',
  apiKey = '',
  workspacePath = '',
  dataDir = '',
  stage = 'plan',
  effort = '',
  timeoutSec = 420,
  signal,
  secrets = [],
}) {
  const cleanApiKey = String(apiKey ?? '').trim();
  const rawBaseUrl = String(baseUrl ?? '').trim();
  const useNativeConfig = !cleanApiKey && !rawBaseUrl;
  const trimmedModel = String(model ?? '').trim();

  if (!useNativeConfig && !trimmedModel) {
    return {
      ok: false,
      output: '',
      error: 'Pi CLI PAYG mode requires a model ID.',
      status: 400,
      exitCode: 400,
      code: null,
      stderr: '400 Pi CLI PAYG mode requires a model ID.',
      stdout: '',
      timedOut: false,
      timeoutReason: '',
      aborted: false,
      durationMs: 0,
    };
  }

  let normalizedUrl = '';
  if (!useNativeConfig) {
    normalizedUrl = normalizeBaseUrl(rawBaseUrl, wireApi);
    if (!normalizedUrl) {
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
  }

  let tempAgentDir = '';
  try {
    const envOverrides = {
      MODEL_SCHEDULER_DEPTH: nextRecursionDepth(),
      MODEL_SCHEDULER_NO_SKILL_SYNC: '1',
      MODEL_SCHEDULER_DISABLE_HOOKS: '1',
    };

    const thinking = mapEffortToPi(effort);
    if (!useNativeConfig) {
      const baseDataDir = dataDir || process.env.MODEL_SCHEDULER_DATA_DIR || '';
      if (baseDataDir) {
        const scratchBase = join(baseDataDir, '.pi-tmp');
        await mkdir(scratchBase, { recursive: true, mode: 0o700 });
        tempAgentDir = await mkdtemp(join(scratchBase, 'run-'));
      } else {
        tempAgentDir = await mkdtemp(join(tmpdir(), 'ms-pi-run-'));
      }
      const modelsCfg = buildPiModelsConfig({
        wireApi,
        baseUrl: normalizedUrl,
        model: trimmedModel,
        apiKeyEnvName: 'MODEL_SCHEDULER_PI_API_KEY',
        reasoning: Boolean(thinking && thinking !== 'off'),
      });
      await writeFile(join(tempAgentDir, 'models.json'), JSON.stringify(modelsCfg, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await writeFile(join(tempAgentDir, 'settings.json'), '{}\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      envOverrides.PI_CODING_AGENT_DIR = tempAgentDir;
      envOverrides.MODEL_SCHEDULER_PI_API_KEY = cleanApiKey;
    }

    const env = useNativeConfig
      ? buildPiNativeEnv(envOverrides)
      : buildIsolatedRunnerEnv(envOverrides);

    const args = ['--mode', 'json', '--no-session', '--no-extensions'];
    if (stage === 'plan') {
      args.push('--tools', 'read,grep,find,ls');
    }
    if (thinking) {
      args.push('--thinking', thinking);
    }
    if (!useNativeConfig) {
      args.push('--model', `ms-custom/${trimmedModel}`);
    } else if (trimmedModel) {
      args.push('--model', trimmedModel);
    }
    args.push('-p');

    const allSecrets = [...(Array.isArray(secrets) ? secrets : []), cleanApiKey].filter(Boolean);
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

    const parsed = extractPiOutput(res.stdout);
    const rawOutput = parsed.sawJson ? parsed.text : parsed.text || res.stdout.trim();
    const output = rawOutput ? redactSecrets(rawOutput, allSecrets) : '';
    const ok = res.ok && !parsed.error && (stage === 'implement' || Boolean(output));
    const rawError =
      (res.timedOut || res.aborted ? res.error || parsed.error : parsed.error || res.error) ||
      (!ok
        ? res.stderr.trim() ||
          (stage === 'plan' && !output
            ? 'Pi CLI returned an empty planning response.'
            : res.stdout.trim().slice(-600))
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
    if (tempAgentDir) {
      await rm(tempAgentDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
  }
}
