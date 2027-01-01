/**
 * Safe process execution helper for Windows & POSIX.
 * - Uses spawn without shell (except explicit .cmd fallback when no underlying .js/.exe exists)
 * - Always sets windowsHide: true
 * - Applies streaming Delta Secret Redactor to stdout/stderr
 * - Kills full process tree on abort/timeout (taskkill /T /F on Windows)
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createDeltaRedactor, redactSecrets } from '../redactor.mjs';

const execFileAsync = promisify(execFile);

export const STRIPPED_THIRD_PARTY_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'OPENAI_API_TYPE',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_ENDPOINT',
  'AZURE_CLIENT_ID',
  'AZURE_CLIENT_SECRET',
  'AZURE_TENANT_ID',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'SILICONFLOW_API_KEY',
  'VOLCENGINE_API_KEY',
  'CEREBRAS_API_KEY',
  'PERPLEXITY_API_KEY',
  'AI21_API_KEY',
  'CODEX_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_BETAS',
  'AWS_BEARER_TOKEN_BEDROCK',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_API_KEY_HELPER',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_DISABLE_1M_CONTEXT',
  'CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_ATTRIBUTION_HEADER',
  'ANTHROPIC_PROFILE',
  'OPENAI_ORGANIZATION',
  'OPENAI_ADMIN_KEY',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'DEEPSEEK_MODEL',
  'DSH_HOME',
  'OPENCODE_API_KEY',
  'OPENCODE_SERVER_PASSWORD',
  'OPENCODE_SERVER_USERNAME',
  'VERTEX_API_KEY',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
  'CODEX_HOME',
  'CODEX_SQLITE_HOME',
  'OPENROUTER_API_KEY',
  'OPENROUTER_BASE_URL',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'DASHSCOPE_API_KEY',
  'DASHSCOPE_BASE_URL',
  'MOONSHOT_API_KEY',
  'MOONSHOT_BASE_URL',
  'ZHIPU_API_KEY',
  'ZHIPU_BASE_URL',
  'MINIMAX_API_KEY',
  'MINIMAX_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'AGY_ADC_AUTH',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_API_KEY',
  'HF_TOKEN',
  'HUGGINGFACEHUB_API_TOKEN',
  'NVIDIA_API_KEY',
  'COHERE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GROQ_API_KEY',
  'KIMI_API_KEY',
  'KIMI_BASE_URL',
  'ZAI_API_KEY',
  'MODEL_SCHEDULER_PI_API_KEY',
  'PI_CODING_AGENT_DIR',
]);

export function stripWinExtendedPrefix(p) {
  const s = String(p ?? '');
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/iu.test(s)) {
    return `\\\\${s.slice(8)}`;
  }
  if (/^(?:\\\\\?\\|\/\/\?\/)/u.test(s)) {
    return s.slice(4);
  }
  return s;
}

export function realpathNativeSync(p) {
  const raw = typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
  return stripWinExtendedPrefix(raw);
}

export function normalizePathForCompare(p, platform = process.platform) {
  const raw = String(p ?? '').trim();
  if (!raw) return '';
  const stripped = stripWinExtendedPrefix(raw);
  let resolved = platform === 'win32' ? win32.resolve(stripped) : resolve(stripped);
  resolved = stripWinExtendedPrefix(resolved).replace(/\\/gu, '/');
  if (platform === 'win32') {
    resolved = resolved.replace(/\/+$/u, '');
    if (/^[a-zA-Z]:$/u.test(resolved)) resolved += '/';
  } else {
    resolved = resolved.replace(/\/+$/u, '') || '/';
  }
  if (platform === 'darwin') {
    resolved = resolved.normalize('NFC');
  }
  if (platform === 'win32' || platform === 'darwin') {
    resolved = resolved.toLowerCase();
  }
  return resolved;
}

export function getEnvCaseInsensitive(env, key, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.hasOwn(env, key) && env[key] !== undefined) return env[key];
  if (platform !== 'win32') return undefined;
  const upper = String(key).toUpperCase();
  const matchKey = Object.keys(env).find((k) => k.toUpperCase() === upper && env[k] !== undefined);
  return matchKey ? env[matchKey] : undefined;
}

/**
 * Safely check whether a module URL matches the Node process entry script path
 * across POSIX/Windows (drive-letter casing, `%20`/spaces, 8.3 short paths, and symlinks).
 */
export function isSameEntryPath(moduleUrl, argv1, platform = process.platform) {
  if (!argv1) return false;
  const normalize = (p) => {
    if (platform === 'win32') {
      const cleaned = stripWinExtendedPrefix(String(p).replace(/^\/([a-zA-Z]:)/u, '$1'));
      const abs = win32.resolve(cleaned);
      let real = abs;
      if (process.platform === 'win32') {
        try {
          real = realpathNativeSync(abs);
        } catch {
          // keep resolved path
        }
      }
      return stripWinExtendedPrefix(real).replace(/\//gu, '\\').toLowerCase();
    }
    const abs = resolve(p);
    let real = abs;
    try {
      real = realpathNativeSync(abs);
    } catch {
      // keep resolved path
    }
    return real;
  };
  return normalize(fileURLToPath(moduleUrl)) === normalize(argv1);
}

/**
 * Safely compute the next `MODEL_SCHEDULER_DEPTH` value, treating malformed or negative values as 0.
 */
export function nextRecursionDepth(env = process.env) {
  const raw = Number(env?.MODEL_SCHEDULER_DEPTH ?? 0);
  const current = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  return String(current + 1);
}

const AGY_PRESERVED_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'AGY_ADC_AUTH',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
]);

function mergeEnvCaseAware(clean, overrides, platform = process.platform) {
  const out = { ...clean };
  if (platform !== 'win32') {
    for (const [k, v] of Object.entries(overrides || {})) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(overrides || {})) {
    const upper = k.toUpperCase();
    for (const existing of Object.keys(out)) {
      if (existing.toUpperCase() === upper) {
        delete out[existing];
      }
    }
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function resolveSafeHomedir() {
  try {
    const h = String(homedir() || '').trim();
    if (h) return h;
  } catch {
    // fall through to userInfo()
  }
  try {
    return String(userInfo()?.homedir || '').trim();
  } catch {
    return '';
  }
}

function getEnvKeyCaseAware(envObj, key, platform) {
  if (platform !== 'win32') {
    return Object.hasOwn(envObj, key) ? key : null;
  }
  const upper = key.toUpperCase();
  const matches = Object.keys(envObj).filter((k) => k.toUpperCase() === upper);
  if (matches.length === 0) return null;
  const nonEmpty = matches.find((k) => String(envObj[k] ?? '').trim().length > 0);
  return nonEmpty || matches[0];
}

function setEnvKeyCaseAware(envObj, key, value, platform) {
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    for (const k of Object.keys(envObj)) {
      if (k.toUpperCase() === upper) {
        delete envObj[k];
      }
    }
  }
  envObj[key] = value;
}

function dedupeEmptyCaseCollidingKeys(envObj, key, platform) {
  if (platform !== 'win32') return;
  const upper = key.toUpperCase();
  const matches = Object.keys(envObj).filter((k) => k.toUpperCase() === upper);
  if (matches.length <= 1) return;
  const nonEmpty = matches.find((k) => String(envObj[k] ?? '').trim().length > 0);
  if (!nonEmpty) return;
  for (const k of matches) {
    if (k !== nonEmpty && String(envObj[k] ?? '').trim().length === 0) {
      delete envObj[k];
    }
  }
}

function hasNonEmptyEnv(envObj, key, platform) {
  const existingKey = getEnvKeyCaseAware(envObj, key, platform);
  if (!existingKey) return false;
  return String(envObj[existingKey] ?? '').trim().length > 0;
}

/**
 * Backfill missing essential OS user-profile environment variables without
 * overwriting any existing non-empty values. Fixes stripped MCP host environments
 * (e.g. Windows stdio MCP runners that omit APPDATA/LOCALAPPDATA/HOME/SYSTEMROOT).
 */
export function ensureEssentialPlatformEnv(
  envObj = {},
  { platform = process.platform, home = '' } = {},
) {
  const out = { ...(envObj && typeof envObj === 'object' ? envObj : {}) };

  if (platform !== 'win32') {
    const resolvedHome = String(home || '').trim() || resolveSafeHomedir();
    if (resolvedHome && !hasNonEmptyEnv(out, 'HOME', platform)) {
      out.HOME = resolvedHome;
    }
    return out;
  }

  dedupeEmptyCaseCollidingKeys(out, 'USERPROFILE', platform);
  const userProfileKey = getEnvKeyCaseAware(out, 'USERPROFILE', platform);
  const existingUserProfile = userProfileKey ? String(out[userProfileKey] ?? '').trim() : '';
  const resolvedHome = existingUserProfile || String(home || '').trim() || resolveSafeHomedir();

  if (resolvedHome) {
    if (!hasNonEmptyEnv(out, 'USERPROFILE', platform)) {
      setEnvKeyCaseAware(out, 'USERPROFILE', resolvedHome, platform);
    }
    dedupeEmptyCaseCollidingKeys(out, 'HOME', platform);
    if (!hasNonEmptyEnv(out, 'HOME', platform)) {
      setEnvKeyCaseAware(out, 'HOME', resolvedHome, platform);
    }
    dedupeEmptyCaseCollidingKeys(out, 'APPDATA', platform);
    if (!hasNonEmptyEnv(out, 'APPDATA', platform)) {
      setEnvKeyCaseAware(out, 'APPDATA', win32.join(resolvedHome, 'AppData', 'Roaming'), platform);
    }
    dedupeEmptyCaseCollidingKeys(out, 'LOCALAPPDATA', platform);
    if (!hasNonEmptyEnv(out, 'LOCALAPPDATA', platform)) {
      setEnvKeyCaseAware(out, 'LOCALAPPDATA', win32.join(resolvedHome, 'AppData', 'Local'), platform);
    }
    const driveMatch = /^([A-Za-z]:)(\\.*)$/u.exec(resolvedHome);
    if (driveMatch) {
      dedupeEmptyCaseCollidingKeys(out, 'HOMEDRIVE', platform);
      if (!hasNonEmptyEnv(out, 'HOMEDRIVE', platform)) {
        setEnvKeyCaseAware(out, 'HOMEDRIVE', driveMatch[1], platform);
      }
      dedupeEmptyCaseCollidingKeys(out, 'HOMEPATH', platform);
      if (!hasNonEmptyEnv(out, 'HOMEPATH', platform)) {
        setEnvKeyCaseAware(out, 'HOMEPATH', driveMatch[2], platform);
      }
    }
  }

  dedupeEmptyCaseCollidingKeys(out, 'SYSTEMROOT', platform);
  const sysRootKey = getEnvKeyCaseAware(out, 'SYSTEMROOT', platform);
  let effectiveSystemRoot = sysRootKey ? String(out[sysRootKey] ?? '').trim() : '';
  if (!effectiveSystemRoot) {
    effectiveSystemRoot = 'C:\\Windows';
    setEnvKeyCaseAware(out, 'SYSTEMROOT', effectiveSystemRoot, platform);
  }
  dedupeEmptyCaseCollidingKeys(out, 'COMSPEC', platform);
  if (!hasNonEmptyEnv(out, 'COMSPEC', platform)) {
    setEnvKeyCaseAware(out, 'COMSPEC', win32.join(effectiveSystemRoot, 'System32', 'cmd.exe'), platform);
  }
  return out;
}

/**
 * Build a sanitized environment for third-party CLI subprocesses:
 * strips Antigravity/Codeium host internal tokens and unrelated cross-provider keys
 * before applying only the credentials intended for this specific runner.
 */
export function buildIsolatedRunnerEnv(overrides = {}, baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    const upper = k.toUpperCase();
    if (upper.startsWith('ANTIGRAVITY_') || upper.startsWith('CODEIUM_')) continue;
    if (STRIPPED_THIRD_PARTY_ENV_KEYS.has(upper)) continue;
    clean[k] = v;
  }
  return mergeEnvCaseAware(ensureEssentialPlatformEnv(clean), overrides);
}

const STRIPPED_AGY_PARENT_ENV_KEYS = new Set([
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_SOURCE_METADATA',
]);

const STRIPPED_AGY_PARENT_ENV_PREFIXES = [
  'ANTIGRAVITY_SESSION_',
  'ANTIGRAVITY_IPC_',
  'ANTIGRAVITY_RPC_',
  'ANTIGRAVITY_TOKEN',
  'ANTIGRAVITY_AUTH',
  'ANTIGRAVITY_AGENT_',
  'ANTIGRAVITY_PARENT_',
];

const GEMINI_API_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
]);

/**
 * Build a sanitized environment for official Antigravity CLI (`agy`) child runs:
 * strips parent conversation/session IPC tokens and unrelated third-party provider keys
 * while preserving system PATH/HOME/LANG and `agy`'s own CLI auth state.
 */
export function buildAgyIsolatedEnv(overrides = {}, baseEnv = process.env, { preserveGeminiApiKey = true } = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    const upper = k.toUpperCase();
    if (
      STRIPPED_AGY_PARENT_ENV_KEYS.has(upper) ||
      STRIPPED_AGY_PARENT_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
      upper.startsWith('CODEIUM_')
    ) {
      continue;
    }
    if (!preserveGeminiApiKey && GEMINI_API_ENV_KEYS.has(upper)) {
      continue;
    }
    if (STRIPPED_THIRD_PARTY_ENV_KEYS.has(upper) && !AGY_PRESERVED_ENV_KEYS.has(upper)) continue;
    clean[k] = v;
  }
  return mergeEnvCaseAware(ensureEssentialPlatformEnv(clean), {
    MODEL_SCHEDULER_NO_SKILL_SYNC: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    ...overrides,
  });
}

/**
 * Safely quote a single argument for Windows `cmd.exe /d /s /v:off /c` invocation.
 * - Replaces CR/LF with spaces so multiline values can never inject a second shell command.
 * - Uses balanced quotes around cmd.exe metacharacters and doubled `""` (even quote parity
 *   across Pass 1 and Pass 2 `%*`) for embedded quotes so
 *   `&`, `|`, `<`, `>`, `^`, `(`, `)` can never escape cmd.exe quoting while preserving
 *   exact Win32 CommandLineToArgvW decoding (including trailing backslashes).
 * - Neutralizes `%` env-var expansion via `"^%"` outside quotes.
 */
export function quoteCmdArg(arg) {
  const raw = String(arg ?? '').replace(/[\r\n]+/gu, ' ');
  if (!raw) return '""';
  // Fast path: safe bare token with no spaces or cmd/argv metacharacters
  // Note: exclude '=' because cmd.exe batch files treat unquoted '=' as an argument delimiter.
  if (/^[A-Za-z0-9._:/\\-]+$/u.test(raw)) {
    return raw;
  }
  // Escape backslashes before quotes & trailing backslashes per CommandLineToArgvW.
  // Emit embedded quotes as doubled `""` (even quote count) so cmd.exe quote parity NEVER
  // flips in EITHER Pass 1 (`cmd.exe /c`) OR Pass 2 (`.cmd`/`.bat` `%*` re-parsing),
  // preventing BatBadBut second-parse injection while preserving exact Win32 argv decoding.
  // Emit `%` outside cmd quotes as `"^%"` to inhibit `%VAR%` expansion.
  let out = '"';
  let bsCount = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\') {
      bsCount++;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(bsCount * 2) + '""';
      bsCount = 0;
      continue;
    }
    if (ch === '%') {
      if (bsCount > 0) {
        // The `"^%"` escape opens with a `"` that closes the active cmd quote;
        // CommandLineToArgvW requires doubling backslashes immediately preceding `"`.
        out += '\\'.repeat(bsCount * 2);
        bsCount = 0;
      }
      out += '"^%"';
      continue;
    }
    if (bsCount > 0) {
      out += '\\'.repeat(bsCount);
      bsCount = 0;
    }
    out += ch;
  }
  if (bsCount > 0) {
    out += '\\'.repeat(bsCount * 2);
  }
  out += '"';
  return out;
}

function resolveWindowsTaskkill() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const full = join(sysRoot, 'System32', 'taskkill.exe');
  return existsSync(full) ? full : 'taskkill';
}

function isBenignErrorTypeName(type) {
  const t = String(type ?? '').trim().toLowerCase();
  return t === '' || t === 'none' || t === 'ok' || t === 'null';
}

export function meaningfulErrorType(type) {
  const s = typeof type === 'string' ? type.trim() : '';
  return s && !isBenignErrorTypeName(s) ? s : '';
}

export function safeJsonStringify(v) {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

export function isTypedEmptyBlankMessageError(v, depth = 0) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (!Object.hasOwn(v, 'message') || typeof v.message !== 'string' || v.message.trim() !== '') {
    return false;
  }
  for (const [k, val] of Object.entries(v)) {
    if (k === 'type' || k === 'message') continue;
    if (hasMeaningfulErrorValue(val, depth + 1)) return false;
  }
  return true;
}

export function isBenignTypedEmptyError(v, depth = 0) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (isTypedEmptyBlankMessageError(v, depth)) {
    return !Object.hasOwn(v, 'type') || isBenignErrorTypeName(v.type);
  }
  if (!Object.hasOwn(v, 'type') || !isBenignErrorTypeName(v.type)) return false;
  for (const [k, val] of Object.entries(v)) {
    if (k === 'type') continue;
    if (hasMeaningfulErrorValue(val, depth + 1)) return false;
  }
  return true;
}

export function hasMeaningfulErrorValue(v, depth = 0) {
  if (v == null || v === false || v === 0) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (typeof v === 'number') return Number.isFinite(v) && v !== 0;
  if (typeof v === 'boolean') return v;
  if (Array.isArray(v)) {
    return depth < 12 && v.some((item) => hasMeaningfulErrorValue(item, depth + 1));
  }
  if (typeof v === 'object') {
    if (depth >= 12) return false;
    if (isBenignTypedEmptyError(v, depth)) return false;
    return Object.values(v).some((item) => hasMeaningfulErrorValue(item, depth + 1));
  }
  return true;
}

export function firstMeaningfulText(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v) && v !== 0) return String(v);
  }
  return '';
}

export function parseHttpStatusCode(v) {
  if (typeof v === 'number') {
    return Number.isInteger(v) && v >= 100 && v <= 599 ? v : null;
  }
  if (typeof v === 'string') {
    const t = v.trim();
    if (!/^\d{3}$/u.test(t)) return null;
    const n = Number(t);
    return n >= 100 && n <= 599 ? n : null;
  }
  return null;
}

export function firstNonEmptyString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

export function extractDeepErrorMessage(val, depth = 0, seen = new Set(), opts = {}) {
  if (depth >= 12 || val == null) return '';
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val)) return extractErrorArrayText(val, depth, seen, opts);
  if (typeof val !== 'object') return '';
  if (seen.has(val)) return '';
  seen.add(val);
  try {
    const descriptive =
      firstNonEmptyString(val.message, val.msg, val.detail) ||
      extractDeepErrorMessage(val.error, depth + 1, seen, { descriptiveOnly: true }) ||
      extractDeepErrorMessage(val.data, depth + 1, seen, { descriptiveOnly: true }) ||
      extractErrorArrayText(val.errors, depth + 1, seen, { descriptiveOnly: true });
    if (descriptive || opts?.descriptiveOnly) return descriptive;
    return (
      extractDeepErrorMessage(val.error, depth + 1, seen, opts) ||
      extractDeepErrorMessage(val.data, depth + 1, seen, opts) ||
      extractErrorArrayText(val.errors, depth + 1, seen, opts) ||
      firstMeaningfulText(val.message, val.msg, val.detail)
    );
  } finally {
    seen.delete(val);
  }
}

export function extractDeepErrorType(val, depth = 0, seen = new Set()) {
  if (depth >= 12 || !val || typeof val !== 'object' || Array.isArray(val)) return '';
  if (seen.has(val)) return '';
  seen.add(val);
  try {
    return (
      meaningfulErrorType(val.type) ||
      extractDeepErrorType(val.error, depth + 1, seen) ||
      extractDeepErrorType(val.data, depth + 1, seen)
    );
  } finally {
    seen.delete(val);
  }
}

export function extractObjectHttpStatus(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rawCode = parseHttpStatusCode(obj.code);
  const httpCode = rawCode !== null && rawCode >= 400 && rawCode <= 599 ? rawCode : null;
  const codes = [
    parseHttpStatusCode(obj.status),
    parseHttpStatusCode(obj.statusCode),
    parseHttpStatusCode(obj.status_code),
    httpCode,
  ].filter((c) => c !== null);
  if (codes.length === 0) return null;
  const errCode = codes.find((c) => c >= 400);
  return errCode ?? codes[0];
}

export function hasFailedHttpStatus(obj) {
  const code = extractObjectHttpStatus(obj);
  return code !== null && code >= 400;
}

export function extractDeepErrorStatus(val, depth = 0, seen = new Set()) {
  if (depth >= 12 || !val || typeof val !== 'object') return null;
  if (seen.has(val)) return null;
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      let fallback = null;
      for (const item of val) {
        const s = extractDeepErrorStatus(item, depth + 1, seen);
        if (s !== null) {
          if (s >= 400) return s;
          if (fallback === null) fallback = s;
        }
      }
      return fallback;
    }
    const direct = extractObjectHttpStatus(val);
    if (direct !== null && direct >= 400) return direct;
    const baseRespRaw = val.base_resp && typeof val.base_resp === 'object' ? extractObjectHttpStatus(val.base_resp) : null;
    const baseRespHttp = baseRespRaw !== null && baseRespRaw >= 400 && baseRespRaw <= 599 ? baseRespRaw : null;
    if (baseRespHttp !== null) return baseRespHttp;
    const nestedErr = extractDeepErrorStatus(val.error, depth + 1, seen);
    if (nestedErr !== null && nestedErr >= 400) return nestedErr;
    const nestedErrors = extractDeepErrorStatus(val.errors, depth + 1, seen);
    if (nestedErrors !== null && nestedErrors >= 400) return nestedErrors;
    const nestedData = extractDeepErrorStatus(val.data, depth + 1, seen);
    if (nestedData !== null && nestedData >= 400) return nestedData;
    return direct ?? nestedErr ?? nestedErrors ?? nestedData;
  } finally {
    seen.delete(val);
  }
}

export function extractDeepErrorCode(val, depth = 0, seen = new Set()) {
  if (depth >= 12 || !val || typeof val !== 'object' || Array.isArray(val)) return '';
  if (seen.has(val)) return '';
  seen.add(val);
  try {
    return (
      firstMeaningfulText(val.code) ||
      extractDeepErrorCode(val.error, depth + 1, seen) ||
      extractDeepErrorCode(val.data, depth + 1, seen)
    );
  } finally {
    seen.delete(val);
  }
}

export function extractErrorArrayText(arr, depth = 0, seen = new Set(), opts = {}) {
  if (!Array.isArray(arr) || depth >= 12 || seen.has(arr)) return '';
  const descriptiveOnly = Boolean(opts?.descriptiveOnly);
  seen.add(arr);
  try {
    return arr
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item === true) return descriptiveOnly ? '' : 'true';
        if (typeof item === 'number' && Number.isFinite(item) && item !== 0) {
          return descriptiveOnly ? '' : String(item);
        }
        if (Array.isArray(item)) return extractErrorArrayText(item, depth + 1, seen, opts);
        if (item && typeof item === 'object') {
          const deep = extractDeepErrorMessage(item, depth + 1, seen, { descriptiveOnly });
          if (deep) return deep;
          if (descriptiveOnly) return '';
          if (typeof item.error === 'number' && Number.isFinite(item.error) && item.error !== 0) {
            return String(item.error);
          }
          return (
            extractDeepErrorCode(item, depth + 1, seen) ||
            extractDeepErrorType(item, depth + 1, seen) ||
            (hasMeaningfulErrorValue(item, depth + 1) ? safeJsonStringify(item).trim() : '')
          );
        }
        return '';
      })
      .filter(Boolean)
      .join('; ');
  } finally {
    seen.delete(arr);
  }
}

export async function killProcessTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      await execFileAsync(resolveWindowsTaskkill(), ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      });
      return;
    } catch {
      // process may already have exited
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
    return;
  }

  // POSIX (macOS / Linux): kill the entire detached process group (-pid) first
  let usedGroup = true;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    usedGroup = false;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }
  // Poll briefly instead of sleeping unconditionally for 350ms
  const target = usedGroup ? -pid : pid;
  for (let i = 0; i < 7; i++) {
    await new Promise((r) => {
      setTimeout(r, 50);
    });
    try {
      process.kill(target, 0);
    } catch {
      return; // process / group already exited cleanly
    }
  }
  try {
    process.kill(target, 'SIGKILL');
  } catch {
    // process group already exited
  }
}

function resolveWindowsPowerShell() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const full = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell.exe';
}

const activeChildPids = new Set();

export async function killAllActiveChildren() {
  const pids = [...activeChildPids];
  if (pids.length === 0) return;
  await Promise.allSettled(pids.map((pid) => killProcessTree(pid)));
}

/**
 * Compute activity-aware dual timeout budgets for CLI subprocesses.
 * - Non-streaming CLIs keep a single wall-clock timeout (`idleTimeoutMs: 0`).
 * - Streaming CLIs use `timeoutSec` as the idle (no-output) timeout and extend
 *   the hard runtime cap up to 2x (plan) or 3x (implement), bounded by `maxCapSec`
 *   (or `baseSec` if the user explicitly configured a higher timeout than `maxCapSec`).
 */
export function resolveChildTimeoutBudget({ timeoutSec = 300, stage = 'plan', streaming = false, maxCapSec = 1800 } = {}) {
  const baseSec = Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0 ? Number(timeoutSec) : 300;
  const capSec = Number.isFinite(Number(maxCapSec)) && Number(maxCapSec) > 0 ? Number(maxCapSec) : 1800;
  if (!streaming) {
    return {
      timeoutMs: Math.round(baseSec * 1000),
      idleTimeoutMs: 0,
    };
  }
  const multiplier = stage === 'implement' ? 3 : 2;
  const hardSec = Math.min(Math.max(baseSec, capSec), baseSec * multiplier);
  return {
    timeoutMs: Math.round(hardSec * 1000),
    idleTimeoutMs: Math.round(baseSec * 1000),
  };
}

function sliceUtf8Prefix(text, budget) {
  if (budget <= 0 || !text) return { prefix: '', rest: text || '', prefixBytes: 0 };
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= budget) return { prefix: text, rest: '', prefixBytes: buf.length };
  let end = budget;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return {
    prefix: buf.subarray(0, end).toString('utf8'),
    rest: buf.subarray(end).toString('utf8'),
    prefixBytes: end,
  };
}

/**
 * Bounded head + complete-line tail text buffer so terminal NDJSON events
 * (result, turn.failed, quota errors, usage) survive >maxBytes streams without
 * unbounded memory growth.
 */
function createHeadTailBuffer(maxBytes) {
  const safeMax = Math.max(0, Math.floor(Number(maxBytes) || 0));
  const tailBudget = Math.min(256 * 1024, Math.floor(safeMax / 2));
  const headBudget = Math.max(0, safeMax - tailBudget);
  const sepByte = 1; // '\n' joining retained head and tail
  const truncationMarker = `\n... [truncated: line exceeded ${safeMax} bytes]`;
  const truncationMarkerBytes = Buffer.byteLength(truncationMarker, 'utf8');

  let truncated = false;
  let head = '';
  let headBytes = 0;

  let tailLines = [];
  let tailLinesBytes = 0;
  let lastTerminalEntry = null;
  let partial = '';
  let partialBytes = 0;
  let partialTruncated = false;
  let endedWithNewline = false;

  const TERMINAL_NDJSON_TYPES = new Set([
    'result',
    'error',
    'agent_end',
    'message_end',
    'turn.completed',
    'turn.failed',
    'response.completed',
    'response.failed',
    'final',
  ]);

  const isTerminalNdjsonLine = (lineText) => {
    if (!lineText) return false;
    const t = lineText.trim();
    if (/(?:^|\s)AGY_ERROR:\s*\{/u.test(t)) return true;
    if (!t.startsWith('{') || !t.endsWith('}')) return false;
    try {
      const ev = JSON.parse(t);
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return false;
      const kind = String(ev.type ?? ev.event ?? '').toLowerCase();
      if (TERMINAL_NDJSON_TYPES.has(kind)) return true;
      const isFailedStatusVal = (s) => {
        const httpCode = parseHttpStatusCode(s);
        if (httpCode !== null && httpCode >= 400) return true;
        const norm = String(s || '').trim().toLowerCase();
        return (
          norm === 'failed' ||
          norm === 'error' ||
          norm === 'cancelled' ||
          norm === 'canceled' ||
          norm === 'incomplete' ||
          norm === 'timeout' ||
          norm === 'deadline_exceeded'
        );
      };
      const isToolEv = kind.includes('tool') || String(ev.part?.type || '').toLowerCase().includes('tool');
      if (
        isFailedStatusVal(ev.status) ||
        isFailedStatusVal(ev.statusCode) ||
        isFailedStatusVal(ev.status_code) ||
        isFailedStatusVal(ev.item?.status) ||
        isFailedStatusVal(ev.item?.statusCode) ||
        isFailedStatusVal(ev.item?.status_code) ||
        isFailedStatusVal(ev.response?.status) ||
        isFailedStatusVal(ev.response?.statusCode) ||
        isFailedStatusVal(ev.response?.status_code) ||
        (!isToolEv &&
          (isFailedStatusVal(ev.part?.status) ||
            isFailedStatusVal(ev.part?.statusCode) ||
            isFailedStatusVal(ev.part?.status_code) ||
            (extractDeepErrorStatus(ev.data) ?? 0) >= 400 ||
            (extractDeepErrorStatus(ev.part?.data) ?? 0) >= 400))
      ) {
        return true;
      }
      if (kind === 'system' && String(ev.subtype || '').trim().toLowerCase().startsWith('error')) {
        return true;
      }
      if (String(ev.item?.type || '').toLowerCase() === 'error') {
        return true;
      }
      return (
        ev.is_error === true ||
        ev.isError === true ||
        hasMeaningfulErrorValue(ev.error) ||
        hasMeaningfulErrorValue(ev.errors) ||
        hasMeaningfulErrorValue(ev.item?.error) ||
        hasMeaningfulErrorValue(ev.item?.errors) ||
        hasMeaningfulErrorValue(ev.response?.error) ||
        hasMeaningfulErrorValue(ev.response?.errors) ||
        (!kind.includes('tool') &&
          !String(ev.part?.type || '').toLowerCase().includes('tool') &&
          (hasMeaningfulErrorValue(ev.part?.error) || hasMeaningfulErrorValue(ev.part?.errors)))
      );
    } catch {
      return false;
    }
  };

  const capLineToSafeMax = (lineText) => {
    if (safeMax <= 0) return '';
    if (Buffer.byteLength(lineText, 'utf8') <= safeMax) return lineText;
    if (safeMax < truncationMarkerBytes) {
      return sliceUtf8Prefix(truncationMarker, safeMax).prefix;
    }
    const keepBudget = Math.max(0, safeMax - truncationMarkerBytes);
    const { prefix } = sliceUtf8Prefix(lineText, keepBudget);
    return prefix + truncationMarker;
  };

  const trimHeadTo = (budget) => {
    if (headBytes <= budget) return;
    if (budget <= 0) {
      head = '';
      headBytes = 0;
      return;
    }
    const { prefix, prefixBytes } = sliceUtf8Prefix(head, budget);
    head = prefix;
    headBytes = prefixBytes;
  };

  const currentTailBudget = () => Math.max(0, safeMax - (headBytes > 0 ? headBytes + sepByte : 0));

  const evictOldestTailLines = (limit) => {
    let drop = 0;
    while (drop < tailLines.length && tailLinesBytes + partialBytes > limit) {
      if (tailLines.length - drop === 1 && partialBytes === 0 && tailLines[drop].bytes <= safeMax) {
        break;
      }
      tailLinesBytes -= tailLines[drop].bytes + 1;
      drop++;
    }
    if (drop > 0) tailLines.splice(0, drop);
  };

  const completeLine = (lineText) => {
    const lineBytes = Buffer.byteLength(lineText, 'utf8');
    const maxTail = currentTailBudget();
    if (lineBytes + 1 > maxTail && lineBytes <= safeMax) {
      tailLines = [];
      tailLinesBytes = 0;
      const allowedHead = Math.max(0, safeMax - (lineBytes + 1) - sepByte);
      trimHeadTo(allowedHead);
    }
    const entry = { text: lineText, bytes: lineBytes };
    if (isTerminalNdjsonLine(lineText)) {
      lastTerminalEntry = entry;
    }
    tailLines.push(entry);
    tailLinesBytes += lineBytes + 1;
    const effLimit = Math.max(tailBudget, Math.min(currentTailBudget(), lineBytes + 1));
    evictOldestTailLines(effLimit);
    if (tailLines.length > 1 && tailLinesBytes > currentTailBudget()) {
      evictOldestTailLines(currentTailBudget());
    }
  };

  const pushToTail = (text) => {
    if (!text) return;
    let start = 0;
    while (start < text.length) {
      const nlIdx = text.indexOf('\n', start);
      if (nlIdx === -1) {
        const piece = text.slice(start);
        endedWithNewline = false;
        if (partialTruncated) return;
        const pieceBytes = Buffer.byteLength(piece, 'utf8');
        if (partialBytes + pieceBytes <= safeMax) {
          partial += piece;
          partialBytes += pieceBytes;
          const avail = currentTailBudget();
          if (tailLinesBytes + partialBytes > avail) {
            evictOldestTailLines(avail);
            if (partialBytes > avail) {
              const allowedHead = Math.max(0, safeMax - partialBytes - sepByte);
              trimHeadTo(allowedHead);
            }
          }
        } else {
          const keepBudget = Math.max(0, safeMax - truncationMarkerBytes);
          tailLines = [];
          tailLinesBytes = 0;
          head = '';
          headBytes = 0;
          if (partialBytes < keepBudget) {
            const { prefix, prefixBytes } = sliceUtf8Prefix(piece, keepBudget - partialBytes);
            partial += prefix;
            partialBytes += prefixBytes;
          } else if (partialBytes > keepBudget) {
            const { prefix, prefixBytes } = sliceUtf8Prefix(partial, keepBudget);
            partial = prefix;
            partialBytes = prefixBytes;
          }
          partialTruncated = true;
        }
        return;
      }
      const piece = text.slice(start, nlIdx);
      endedWithNewline = true;
      const completed = partialTruncated
        ? capLineToSafeMax(partial + truncationMarker)
        : capLineToSafeMax(partial + piece);
      partial = '';
      partialBytes = 0;
      partialTruncated = false;
      completeLine(completed);
      start = nlIdx + 1;
    }
  };

  return {
    append(chunkText) {
      if (!chunkText || safeMax <= 0) return;
      if (!truncated) {
        const chunkBytes = Buffer.byteLength(chunkText, 'utf8');
        if (headBytes + chunkBytes <= safeMax) {
          head += chunkText;
          headBytes += chunkBytes;
          return;
        }
        truncated = true;
        // Seed lastTerminalEntry from complete lines buffered in head before trimming/wiping it.
        const headCompleteLines = head.endsWith('\n') ? head.split('\n') : head.split('\n').slice(0, -1);
        for (const hLine of headCompleteLines) {
          if (hLine && isTerminalNdjsonLine(hLine)) {
            lastTerminalEntry = { text: hLine, bytes: Buffer.byteLength(hLine, 'utf8') };
          }
        }
        const headBuf = Buffer.from(head, 'utf8');
        const searchLen = Math.min(headBuf.length, headBudget);
        let lastNl = -1;
        for (let i = searchLen - 1; i >= 0; i--) {
          if (headBuf[i] === 0x0a) {
            lastNl = i;
            break;
          }
        }
        let remainder = '';
        if (lastNl >= 0) {
          head = headBuf.subarray(0, lastNl).toString('utf8');
          headBytes = lastNl;
          remainder = headBuf.subarray(lastNl + 1).toString('utf8');
        } else {
          // Move the entire partial first line into tail so it joins seamlessly with chunkText (no phantom \n).
          remainder = head;
          head = '';
          headBytes = 0;
        }
        if (remainder) pushToTail(remainder);
        pushToTail(chunkText);
        return;
      }
      pushToTail(chunkText);
    },
    isTruncated() {
      return truncated;
    },
    toString() {
      if (!truncated) return head;
      const parts = [];
      const preserveTerminal = Boolean(
        lastTerminalEntry &&
          !tailLines.includes(lastTerminalEntry) &&
          !head.includes(lastTerminalEntry.text),
      );
      if (preserveTerminal) {
        const termBudget = lastTerminalEntry.bytes;
        const availAfterTerm = Math.max(0, safeMax - termBudget);
        let partialText = '';
        let partialOutBytes = 0;
        if (availAfterTerm > sepByte) {
          const partialCap = availAfterTerm - sepByte;
          if (partialTruncated) {
            const rawPartial = partial + truncationMarker;
            partialText =
              Buffer.byteLength(rawPartial, 'utf8') > partialCap
                ? sliceUtf8Prefix(rawPartial, partialCap).prefix
                : capLineToSafeMax(rawPartial);
            partialOutBytes = Buffer.byteLength(partialText, 'utf8');
          } else if (partial) {
            partialText =
              Buffer.byteLength(partial, 'utf8') > partialCap
                ? sliceUtf8Prefix(partial, partialCap).prefix
                : partial;
            partialOutBytes = Buffer.byteLength(partialText, 'utf8');
          }
        }
        const keptTail = [];
        let usedBytes = termBudget + (partialText ? sepByte + partialOutBytes : 0);
        for (let i = tailLines.length - 1; i >= 0; i--) {
          const line = tailLines[i];
          const add = sepByte + line.bytes;
          if (usedBytes + add <= safeMax) {
            keptTail.push(line.text);
            usedBytes += add;
          } else {
            break;
          }
        }
        keptTail.reverse();
        parts.push(lastTerminalEntry.text, ...keptTail);
        let tailText = parts.join('\n');
        if (partialText) {
          tailText = `${tailText}\n${partialText}`;
        } else if (endedWithNewline && keptTail.length > 0 && usedBytes + 1 <= safeMax) {
          tailText += '\n';
        }
        const tailOutBytes = Buffer.byteLength(tailText, 'utf8');
        let outHead = head;
        if (outHead && headBytes + sepByte + tailOutBytes > safeMax) {
          const availHead = Math.max(0, safeMax - tailOutBytes - sepByte);
          outHead = availHead > 0 ? sliceUtf8Prefix(outHead, availHead).prefix : '';
        }
        if (outHead && tailText) return `${outHead}\n${tailText}`;
        return outHead || tailText;
      }
      for (let i = 0; i < tailLines.length; i++) parts.push(tailLines[i].text);
      let tailText = parts.join('\n');
      if (partialTruncated) {
        const cappedPartial = capLineToSafeMax(partial + truncationMarker);
        tailText = tailText ? `${tailText}\n${cappedPartial}` : cappedPartial;
      } else if (partial) {
        tailText = tailText ? `${tailText}\n${partial}` : partial;
      } else if (endedWithNewline && tailLines.length > 0 && !(tailLines.length === 1 && tailLines[0].bytes >= safeMax)) {
        tailText += '\n';
      }
      if (head && tailText) return `${head}\n${tailText}`;
      return head || tailText;
    },
  };
}

/**
 * Resolve cross-platform spawn command, arguments, verbatim flag, and env for an executable
 * (`.js`/`.mjs`/`.cjs`, Windows `.cmd`/`.bat` and `.ps1`, and POSIX PATH augmentation).
 */
export function resolveChildSpawnSpec(executable, args = [], env = process.env, { platform = process.platform } = {}) {
  const trimmedExec = String(executable ?? '').replace(/[.\s]+$/u, '');
  const isJs = /\.(?:m?js|cjs)$/iu.test(trimmedExec);
  const isCmd = platform === 'win32' && /\.(?:cmd|bat)$/iu.test(trimmedExec);
  const isPs1 = platform === 'win32' && /\.ps1$/iu.test(trimmedExec);

  let command = executable;
  let spawnArgs = args;
  let verbatim = false;
  const spawnEnv = { ...(env && typeof env === 'object' ? env : {}) };

  if (isJs) {
    command = process.execPath;
    spawnArgs = [executable, ...args];
  } else if (isCmd) {
    // Safely quote .cmd/.bat executable and arguments for cmd.exe /d /s /v:off /c
    // (`/v:off` disables DelayedExpansion so `!VAR!` tokens cannot expand even if enabled in registry).
    const comSpecKey = getEnvKeyCaseAware(spawnEnv, 'COMSPEC', platform);
    command = (comSpecKey ? String(spawnEnv[comSpecKey] ?? '').trim() : '') || process.env.ComSpec || 'cmd.exe';
    const inner = [quoteCmdArg(executable), ...args.map(quoteCmdArg)].join(' ');
    spawnArgs = ['/d', '/s', '/v:off', '/c', `"${inner}"`];
    verbatim = true;
    const pathKey = getEnvKeyCaseAware(spawnEnv, 'PATH', platform) || 'Path';
    const pathParts = String(spawnEnv[pathKey] || '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    const hasDir = (dir) => {
      const norm = dir.replace(/^"|"$/gu, '').replace(/[\\/]+$/u, '').toLowerCase();
      return pathParts.some((p) => p.replace(/^"|"$/gu, '').replace(/[\\/]+$/u, '').toLowerCase() === norm);
    };
    const execDir = typeof executable === 'string' && /[\\/]/u.test(executable) ? win32.dirname(executable) : '';
    if (execDir && !hasDir(execDir)) pathParts.unshift(execDir);
    const nodeDir = dirname(process.execPath);
    if (nodeDir && !hasDir(nodeDir)) pathParts.push(nodeDir);
    setEnvKeyCaseAware(spawnEnv, pathKey, pathParts.join(';'), platform);
  } else if (isPs1) {
    command = resolveWindowsPowerShell();
    spawnArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', executable, ...args];
    const pathKey = getEnvKeyCaseAware(spawnEnv, 'PATH', platform) || 'Path';
    const pathParts = String(spawnEnv[pathKey] || '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    const hasDir = (dir) => {
      const norm = dir.replace(/^"|"$/gu, '').replace(/[\\/]+$/u, '').toLowerCase();
      return pathParts.some((p) => p.replace(/^"|"$/gu, '').replace(/[\\/]+$/u, '').toLowerCase() === norm);
    };
    const execDir = typeof executable === 'string' && /[\\/]/u.test(executable) ? win32.dirname(executable) : '';
    if (execDir && !hasDir(execDir)) pathParts.unshift(execDir);
    const nodeDir = dirname(process.execPath);
    if (nodeDir && !hasDir(nodeDir)) pathParts.push(nodeDir);
    setEnvKeyCaseAware(spawnEnv, pathKey, pathParts.join(';'), platform);
  } else if (platform !== 'win32' && typeof executable === 'string' && isAbsolute(executable)) {
    // Ensure GUI-launched POSIX hosts whose PATH omits Homebrew/nvm/fnm can execute `#!/usr/bin/env node` CLIs.
    const pathParts = String(spawnEnv.PATH || '').split(':').filter(Boolean);
    const execDir = dirname(executable);
    if (execDir && !pathParts.includes(execDir)) {
      pathParts.unshift(execDir);
    }
    const nodeDir = dirname(process.execPath);
    if (nodeDir && !pathParts.includes(nodeDir)) {
      pathParts.push(nodeDir);
    }
    spawnEnv.PATH = pathParts.join(':');
  }

  return { command, args: spawnArgs, verbatim, env: spawnEnv };
}

/**
 * Spawn an executable directly (or via node.exe for .js entrypoints) with timeout,
 * AbortSignal, stdin piping, and streaming secret redaction.
 */
export function runChildProcess({
  executable,
  args = [],
  cwd,
  env = process.env,
  stdinText = null,
  timeoutMs = 300_000,
  idleTimeoutMs = 0,
  signal = null,
  secrets = [],
  onProgress = null,
  maxOutputBytes = 4 * 1024 * 1024,
  stdoutBufferMode = 'head-tail',
  redactStdout = true,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    if (signal?.aborted) {
      resolve({
        ok: false,
        exitCode: null,
        code: 'ABORT_ERR',
        stdout: '',
        stdoutTruncated: false,
        stderr: '',
        error: 'Process aborted by user',
        timedOut: false,
        timeoutReason: '',
        aborted: true,
        durationMs: 0,
      });
      return;
    }

    const { command, args: spawnArgs, verbatim, env: spawnEnv } = resolveChildSpawnSpec(executable, args, env);

    const stdoutRedactor = redactStdout ? createDeltaRedactor(secrets) : null;
    const stderrRedactor = createDeltaRedactor(secrets);
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const createHeadOnlyBuffer = (capBytes) => {
      const safeCap = Math.max(0, Math.floor(capBytes));
      let text = '';
      let bytes = 0;
      let isTrunc = false;
      return {
        append(chunkText) {
          if (!chunkText) return;
          if (isTrunc || bytes >= safeCap) {
            isTrunc = true;
            return;
          }
          const chunkBytes = Buffer.byteLength(chunkText, 'utf8');
          if (bytes + chunkBytes <= safeCap) {
            text += chunkText;
            bytes += chunkBytes;
            return;
          }
          const remaining = Math.max(0, safeCap - bytes);
          const sliced = sliceUtf8Prefix(chunkText, remaining).prefix;
          text += sliced;
          bytes = Buffer.byteLength(text, 'utf8');
          isTrunc = true;
        },
        isTruncated() {
          return isTrunc;
        },
        toString() {
          return text;
        },
      };
    };
    const stdoutBuffer =
      stdoutBufferMode === 'head'
        ? createHeadOnlyBuffer(maxOutputBytes)
        : createHeadTailBuffer(maxOutputBytes);
    const stderrBuffer = createHeadTailBuffer(maxOutputBytes);
    let timedOut = false;
    let timeoutReason = '';
    let hardTimer = null;
    let idleTimer = null;
    let aborted = false;
    let settled = false;
    let childExited = false;
    let closeFallbackTimer = null;
    let killPromise = null;
    let killDone = false;
    let terminateStartedAt = 0;
    const TERMINATION_WAIT_CAP_MS = process.platform === 'win32' ? 5500 : 2500;

    const useIdleTimer = idleTimeoutMs > 0 && (timeoutMs <= 0 || idleTimeoutMs < timeoutMs);

    const formatTimeoutError = () => {
      if (timeoutReason === 'idle') {
        return `Process timed out (no output for ${Math.max(1, Math.round(idleTimeoutMs / 1000))}s)`;
      }
      if (timeoutReason === 'hard_cap') {
        return `Process timed out (exceeded max runtime ${Math.max(1, Math.round(timeoutMs / 1000))}s while active)`;
      }
      if (timeoutReason === 'wall') {
        return `Process timed out (after ${Math.max(1, Math.round(timeoutMs / 1000))}s)`;
      }
      return 'Process timed out';
    };

    const clearRunTimers = () => {
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    let child;
    let spawnedAt = 0;
    let firstOutputAt = 0;
    try {
      child = spawn(command, spawnArgs, {
        cwd,
        env: spawnEnv,
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      spawnedAt = Date.now();
    } catch (err) {
      resolve({
        ok: false,
        exitCode: null,
        code: err?.code || 'SPAWN_ERROR',
        stdout: '',
        stdoutTruncated: false,
        stderr: '',
        error: redactSecrets(err?.message || String(err), secrets),
        timedOut: false,
        timeoutReason: '',
        aborted: false,
        spawnMs: Math.max(0, Date.now() - startedAt),
        ttfbMs: null,
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    const childPid = child.pid;
    if (childPid) activeChildPids.add(childPid);

    const destroyChildStreams = () => {
      try {
        child.stdout?.removeAllListeners('data');
        child.stderr?.removeAllListeners('data');
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // ignore stream teardown errors
      }
    };

    const emitProgress = (stream, chunk) => {
      if (!onProgress || !chunk) return;
      try {
        onProgress(stream, chunk);
      } catch {
        // Never allow a progress callback error to leak as an unhandled exception or stall settlement.
      }
    };

    const finish = (payload, { fromFallback = false } = {}) => {
      if (settled) return;
      settled = true;
      if (childPid && childExited && (!killPromise || killDone)) activeChildPids.delete(childPid);
      clearRunTimers();
      if (closeFallbackTimer) clearTimeout(closeFallbackTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (fromFallback) {
        destroyChildStreams();
      }
      const flushOpts = { boundary: Boolean(fromFallback) };
      const outTailDecoded = stdoutDecoder.end();
      const outTail = stdoutRedactor
        ? stdoutRedactor.write(outTailDecoded) + stdoutRedactor.flush(flushOpts)
        : outTailDecoded;
      const errTail = stderrRedactor.write(stderrDecoder.end()) + stderrRedactor.flush(flushOpts);
      if (outTail) {
        stdoutBuffer.append(outTail);
        emitProgress('stdout', outTail);
      }
      if (errTail) {
        stderrBuffer.append(errTail);
        emitProgress('stderr', errTail);
      }
      resolve({
        ...payload,
        error: payload.error ? redactSecrets(payload.error, secrets) : '',
        stdout: stdoutBuffer.toString(),
        stdoutTruncated: stdoutBuffer.isTruncated(),
        stderr: stderrBuffer.toString(),
        timedOut,
        timeoutReason,
        aborted,
        spawnMs: spawnedAt > 0 ? Math.max(0, spawnedAt - startedAt) : null,
        ttfbMs: firstOutputAt > 0 ? Math.max(0, firstOutputAt - startedAt) : null,
        durationMs: Date.now() - startedAt,
      });
    };

    const finishAfterTermination = (payload, opts) => {
      if (settled) return;
      if (!(timedOut || aborted) || !killPromise || killDone) {
        finish(payload, opts);
        return;
      }
      const elapsed = terminateStartedAt > 0 ? Date.now() - terminateStartedAt : 0;
      const remainingWait = Math.max(0, TERMINATION_WAIT_CAP_MS - elapsed);
      if (remainingWait === 0) {
        finish(payload, opts);
        return;
      }
      let finishedWait = false;
      const safetyTimer = setTimeout(() => {
        if (finishedWait) return;
        finishedWait = true;
        finish(payload, opts);
      }, remainingWait);
      killPromise.finally(() => {
        clearTimeout(safetyTimer);
        if (finishedWait) return;
        finishedWait = true;
        finish(payload, opts);
      });
    };

    const armCloseFallback = (exitCode = null, delayMs = TERMINATION_WAIT_CAP_MS) => {
      if (settled) return;
      if (closeFallbackTimer) {
        clearTimeout(closeFallbackTimer);
        closeFallbackTimer = null;
      }
      closeFallbackTimer = setTimeout(() => {
        if (timedOut || aborted) {
          finishAfterTermination(
            {
              ok: false,
              exitCode,
              code: timedOut ? 'ETIMEDOUT' : 'ABORT_ERR',
              error: timedOut ? formatTimeoutError() : 'Process aborted by user',
            },
            { fromFallback: true },
          );
        } else {
          finish(
            {
              ok: exitCode === 0,
              exitCode,
              code: null,
              error: '',
            },
            { fromFallback: true },
          );
        }
      }, delayMs);
      closeFallbackTimer.unref?.();
    };

    const terminateChild = () => {
      clearRunTimers();
      if (!killPromise) {
        terminateStartedAt = Date.now();
        killPromise = killProcessTree(child.pid)
          .catch(() => {})
          .finally(() => {
            killDone = true;
            if (childPid) activeChildPids.delete(childPid);
          });
      }
      armCloseFallback(null, TERMINATION_WAIT_CAP_MS);
    };

    const armIdleTimer = () => {
      if (!useIdleTimer || childExited || settled || timedOut || aborted) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled || timedOut || aborted) return;
        timedOut = true;
        timeoutReason = 'idle';
        terminateChild();
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    hardTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled || timedOut || aborted) return;
            timedOut = true;
            timeoutReason = useIdleTimer ? 'hard_cap' : 'wall';
            terminateChild();
          }, timeoutMs)
        : null;
    hardTimer?.unref?.();

    armIdleTimer();

    const onAbort = () => {
      if (childExited || settled || timedOut || aborted) return;
      aborted = true;
      terminateChild();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout.on('data', (buf) => {
      if (settled) return;
      if (buf && buf.length > 0) {
        if (!firstOutputAt) firstOutputAt = Date.now();
        armIdleTimer();
      }
      const decoded = stdoutDecoder.write(buf);
      const safe = stdoutRedactor ? stdoutRedactor.write(decoded) : decoded;
      if (!safe) return;
      stdoutBuffer.append(safe);
      emitProgress('stdout', safe);
    });

    child.stderr.on('data', (buf) => {
      if (settled) return;
      if (buf && buf.length > 0) {
        if (!firstOutputAt) firstOutputAt = Date.now();
        armIdleTimer();
      }
      const safe = stderrRedactor.write(stderrDecoder.write(buf));
      if (!safe) return;
      stderrBuffer.append(safe);
      emitProgress('stderr', safe);
    });

    child.on('error', (err) => {
      childExited = true;
      finishAfterTermination({
        ok: false,
        exitCode: null,
        code: err?.code || 'PROCESS_ERROR',
        error: err?.message || String(err),
      });
    });

    // If a child exits (normally or after kill) while a detached grandchild keeps stdio pipes open,
    // wait briefly for buffered output to flush and then settle cleanly instead of hanging until timeout.
    child.on('exit', (exitCode) => {
      childExited = true;
      if (childPid && (!killPromise || killDone)) activeChildPids.delete(childPid);
      if (!settled) {
        clearRunTimers();
        armCloseFallback(exitCode, 1500);
      }
    });

    child.on('close', (exitCode) => {
      childExited = true;
      if (childPid && (!killPromise || killDone)) activeChildPids.delete(childPid);
      finishAfterTermination({
        ok: exitCode === 0 && !timedOut && !aborted,
        exitCode,
        code: timedOut ? 'ETIMEDOUT' : aborted ? 'ABORT_ERR' : null,
        error: timedOut ? formatTimeoutError() : aborted ? 'Process aborted by user' : '',
      });
    });

    // Guard against unhandled EPIPE / ERR_STREAM_DESTROYED when child exits before draining stdin
    if (child.stdin) {
      child.stdin.on('error', () => {});
      if (stdinText !== null && stdinText !== undefined) {
        try {
          child.stdin.write(String(stdinText), 'utf8');
        } catch {
          // ignore broken pipe on fast-exiting child
        }
      }
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    }
  });
}
