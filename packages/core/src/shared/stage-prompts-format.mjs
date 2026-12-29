/**
 * Browser-safe Stage Custom Prompts schema, export/import parser, and AI audit template builder.
 * Strictly zero `node:*` imports so both Node core engines and browser console bundles share
 * one source of truth across Google Antigravity, DeepSeek Harness, OpenCode, and OpenAI Codex.
 */

export const STAGE_PROMPTS_EXPORT_FORMAT = 'model-scheduler-stage-prompts-v1';
export const STAGE_PROMPT_KEYS = Object.freeze(['overall', 'plan', 'implement']);
export const MAX_STAGE_PROMPT_CHARS = 1500;

const STAGE_PROMPT_KEY_SET = new Set(STAGE_PROMPT_KEYS);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function hasLoneSurrogate(str) {
  return typeof str.isWellFormed === 'function' && !str.isWellFormed();
}

export function createDefaultStagePrompts() {
  return {
    overall: { enabled: false, text: '' },
    plan: { enabled: false, text: '' },
    implement: { enabled: false, text: '' },
  };
}

export function sanitizeStagePromptText(raw) {
  if (typeof raw !== 'string') return '';
  if (hasLoneSurrogate(raw)) {
    throw new Error('提示词包含非法字符');
  }
  return raw
    .replace(/\r\n?/gu, '\n')
    .replace(FORBIDDEN_CTRL_RE, '')
    .trim();
}

export function sanitizeStagePromptTextPermissive(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/\r\n?/gu, '\n').replace(FORBIDDEN_CTRL_RE, '');
  if (typeof s.toWellFormed === 'function' && !s.isWellFormed()) {
    s = s.toWellFormed();
  }
  s = s.trim();
  if (s.length > MAX_STAGE_PROMPT_CHARS) {
    s = s.slice(0, MAX_STAGE_PROMPT_CHARS);
    if (typeof s.isWellFormed === 'function' && !s.isWellFormed()) {
      s = s.slice(0, -1);
    }
    s = s.trim();
  }
  return s;
}

export function normalizeStagePrompts(incoming, fallback = createDefaultStagePrompts()) {
  const base = createDefaultStagePrompts();
  for (const key of STAGE_PROMPT_KEYS) {
    const fb = isPlainObject(fallback?.[key]) ? fallback[key] : null;
    const inc = isPlainObject(incoming?.[key]) ? incoming[key] : null;
    const enabled = inc && typeof inc.enabled === 'boolean'
      ? inc.enabled
      : fb && typeof fb.enabled === 'boolean'
        ? fb.enabled
        : false;
    const rawText = inc && typeof inc.text === 'string'
      ? inc.text
      : fb && typeof fb.text === 'string'
        ? fb.text
        : '';
    base[key] = {
      enabled,
      text: sanitizeStagePromptTextPermissive(rawText),
    };
  }
  return base;
}

export function exportStagePromptsPayload(stagePrompts) {
  return {
    format: STAGE_PROMPTS_EXPORT_FORMAT,
    exportedAt: new Date().toISOString(),
    stagePrompts: normalizeStagePrompts(stagePrompts),
  };
}

function extractCandidateJsonObject(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    throw new Error('配置参数错误');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Allow pasting a full AI reply containing markdown fenced JSON blocks
  }
  const fenceRe = /```(?:json|JSON)?[ \t]*\r?\n([\s\S]*?)```/gu;
  let lastValid = null;
  let lastFormatMatch = null;
  for (const match of trimmed.matchAll(fenceRe)) {
    const body = String(match[1] ?? '').trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body);
      if (isPlainObject(parsed)) {
        lastValid = parsed;
        if (parsed.format === STAGE_PROMPTS_EXPORT_FORMAT) {
          lastFormatMatch = parsed;
        }
      }
    } catch {
      // keep scanning other fenced blocks
    }
  }
  if (lastFormatMatch) return lastFormatMatch;
  if (lastValid) return lastValid;
  throw new Error('配置参数错误');
}

export function parseStagePromptsImportJson(
  rawText,
  { mode = 'merge', existing = createDefaultStagePrompts() } = {},
) {
  const parsed = extractCandidateJsonObject(rawText);
  if (!isPlainObject(parsed) || parsed.format !== STAGE_PROMPTS_EXPORT_FORMAT) {
    throw new Error('配置参数错误');
  }
  if (!isPlainObject(parsed.stagePrompts)) {
    throw new Error('配置参数错误');
  }

  const incomingEntries = Object.entries(parsed.stagePrompts);
  if (incomingEntries.length === 0) {
    throw new Error('配置参数错误');
  }

  const cleanUpdates = {};
  const updatedStages = [];
  for (const [key, entry] of incomingEntries) {
    if (FORBIDDEN_KEYS.has(key) || !STAGE_PROMPT_KEY_SET.has(key)) {
      throw new Error('配置参数错误');
    }
    if (!isPlainObject(entry)) {
      throw new Error('配置参数错误');
    }
    for (const field of Object.keys(entry)) {
      if (FORBIDDEN_KEYS.has(field)) {
        throw new Error('配置参数错误');
      }
    }
    const hasEnabled = Object.hasOwn(entry, 'enabled') && entry.enabled !== undefined;
    const hasText = Object.hasOwn(entry, 'text') && entry.text !== undefined;
    if (!hasEnabled && !hasText) {
      throw new Error('配置参数错误');
    }
    const nextEntry = {};
    if (hasEnabled) {
      if (typeof entry.enabled !== 'boolean') {
        throw new Error('配置参数错误');
      }
      nextEntry.enabled = entry.enabled;
    }
    if (hasText) {
      if (typeof entry.text !== 'string') {
        throw new Error('配置参数错误');
      }
      const cleaned = sanitizeStagePromptText(entry.text);
      if (cleaned.length > MAX_STAGE_PROMPT_CHARS) {
        throw new Error(`单个阶段提示词长度不能超过 ${MAX_STAGE_PROMPT_CHARS} 个字符`);
      }
      nextEntry.text = cleaned;
    }
    cleanUpdates[key] = nextEntry;
    updatedStages.push(key);
  }

  const base = mode === 'replace' ? createDefaultStagePrompts() : normalizeStagePrompts(existing);
  for (const key of updatedStages) {
    const upd = cleanUpdates[key];
    base[key] = {
      enabled: Object.hasOwn(upd, 'enabled') ? upd.enabled : base[key].enabled,
      text: Object.hasOwn(upd, 'text') ? upd.text : base[key].text,
    };
  }
  const enabledCount = STAGE_PROMPT_KEYS.filter((k) => base[k].enabled).length;
  return {
    stagePrompts: base,
    updatedStages,
    updatedCount: updatedStages.length,
    enabledCount,
  };
}
