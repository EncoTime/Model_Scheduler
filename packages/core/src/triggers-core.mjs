/**
 * Platform-agnostic trigger phrase validation, normalization, and description sizing helpers.
 */

import { randomUUID } from 'node:crypto';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { containsSecretFragment } from './redactor.mjs';

export const DEFAULT_TRIGGER_ID = 'builtin-default';
export const DEFAULT_TRIGGER_PHRASE = 'Model Scheduler';
export const MAX_TRIGGER_COUNT = 20;
export const MAX_TRIGGER_LENGTH = 60;
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;

export function createDefaultTriggers() {
  return [
    {
      id: DEFAULT_TRIGGER_ID,
      phrase: DEFAULT_TRIGGER_PHRASE,
      enabled: true,
      builtin: true,
    },
  ];
}

export function validateTriggerPhrase(raw) {
  if (typeof raw !== 'string') {
    throw new Error('触发词不能为空');
  }
  const phrase = raw.trim();
  if (!phrase) {
    throw new Error('触发词不能为空');
  }
  if (phrase.length > MAX_TRIGGER_LENGTH) {
    throw new Error(`触发词长度不能超过 ${MAX_TRIGGER_LENGTH} 个字符`);
  }
  if (
    /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(phrase) ||
    (typeof phrase.isWellFormed === 'function' && !phrase.isWellFormed())
  ) {
    throw new Error('触发词不能包含换行或控制字符');
  }
  if (containsSecretFragment(phrase)) {
    throw new Error('触发词不能包含密钥片段');
  }
  return phrase;
}

export function normalizeTriggers(incoming) {
  const seen = new Set();
  const seenIds = new Set([DEFAULT_TRIGGER_ID]);
  const out = [];

  let builtinEntry = null;
  if (Array.isArray(incoming)) {
    for (const item of incoming) {
      if (!item || typeof item !== 'object') continue;
      let phrase;
      try {
        phrase = validateTriggerPhrase(item.phrase);
      } catch {
        continue;
      }
      const key = phrase.toLowerCase();
      if (seen.has(key)) continue;

      const isDefault =
        item.id === DEFAULT_TRIGGER_ID || key === DEFAULT_TRIGGER_PHRASE.toLowerCase();
      if (isDefault) {
        if (builtinEntry) continue;
        seen.add(DEFAULT_TRIGGER_PHRASE.toLowerCase());
        seen.add(key);
        builtinEntry = {
          id: DEFAULT_TRIGGER_ID,
          phrase: DEFAULT_TRIGGER_PHRASE,
          enabled: item.enabled !== false,
          builtin: true,
        };
      } else {
        seen.add(key);
        let id = String(item.id || '').trim();
        if (!id || seenIds.has(id)) {
          id = `trg-${randomUUID().slice(0, 8)}`;
        }
        seenIds.add(id);
        out.push({
          id,
          phrase,
          enabled: item.enabled !== false,
          builtin: false,
        });
      }
    }
  }

  if (!builtinEntry) {
    builtinEntry = createDefaultTriggers()[0];
  }
  return [builtinEntry, ...out].slice(0, MAX_TRIGGER_COUNT);
}

export function getActiveTriggerPhrases(triggers) {
  const list = normalizeTriggers(triggers);
  const active = list.filter((t) => t.enabled).map((t) => t.phrase);
  return active.length > 0 ? active : [DEFAULT_TRIGGER_PHRASE];
}

export function formatSkillDescriptionFromPhrases(phrases) {
  const quoted = phrases.map((p) => JSON.stringify(String(p))).join(', ');
  return `On-demand 4-stage multi-model engineering workflow powered by Model Scheduler. Trigger ONLY when the user's message contains one of these trigger phrases (any language): ${quoted}. Do NOT trigger for simple Q&A or routine single-model tasks without these trigger phrases.`;
}

export function measureSkillDescriptionLength(triggers) {
  return formatSkillDescriptionFromPhrases(getActiveTriggerPhrases(triggers)).length;
}

const OPT_OUT_ZH_RE = /(?:不用|不要用|别用|无需使用|禁用|跳过)\s*(?:model\s*scheduler|多模型调度|\bms\b)/iu;
const OPT_OUT_EN_RE = /\b(?:don'?t|do\s+not|skip|without|disable|bypass)\s+(?:use\s+|using\s+)?(?:model\s*scheduler|ms)\b/iu;

/**
 * Strip fenced code blocks, inline code, and quoted string literals before checking
 * for explicit user opt-out phrases so meta-discussion / bug reports do not false-positive.
 */
function stripQuotedAndCodeSegments(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/~~~[\s\S]*?~~~/gu, ' ')
    .replace(/`[^`]*`/gu, ' ')
    .replace(/"(?:\\.|[^"\\])*"/gu, ' ')
    .replace(/(?<![A-Za-z0-9])'(?:\\.|[^'\\])*'(?![A-Za-z0-9])/gu, ' ')
    .replace(/“[^”]*”/gu, ' ')
    .replace(/‘[^’]*’/gu, ' ')
    .replace(/「[^」]*」/gu, ' ');
}

export function detectUserOptOut(text) {
  const cleaned = stripQuotedAndCodeSegments(text);
  if (!cleaned.trim()) return false;
  return OPT_OUT_ZH_RE.test(cleaned) || OPT_OUT_EN_RE.test(cleaned);
}

/**
 * Canonical accessor for enabled Google Colab quick presets.
 * Presets are only active when `config.colabMonitor.enabled === true`.
 */
export function getEnabledColabPresets(config = {}) {
  const monitor = config?.colabMonitor;
  if (monitor?.enabled !== true || !Array.isArray(monitor.presets)) {
    return [];
  }
  return monitor.presets.filter((p) => p && typeof p === 'object' && p.enabled !== false);
}

const PROSE_DOC_EXT_RE = /\.(?:md|mdx|txt)$/iu;

export function stripWinExtendedPrefix(p) {
  const s = String(p ?? '');
  if (/^\\\\\?\\UNC\\/iu.test(s)) return `//${s.slice(8)}`;
  if (/^\/\/\?\/UNC\//iu.test(s)) return `//${s.slice(8)}`;
  if (/^\\\\\?\\/u.test(s) || /^\/\/\?\//u.test(s)) return s.slice(4);
  return s;
}

function resolveRealPathBestEffort(rawPath, cwd = process.cwd()) {
  const cleaned = stripWinExtendedPrefix(String(rawPath || '').trim());
  let current = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
  const visited = new Set();
  for (let hops = 0; hops < 16; hops++) {
    const key = process.platform === 'win32' ? current.toLowerCase() : current;
    if (visited.has(key)) return null; // symlink cycle -> fail closed
    visited.add(key);
    let st;
    try {
      st = lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        // Walk up to deepest existing ancestor to catch symlinked parent directories
        let anc = dirname(current);
        const tail = [];
        let leaf = current;
        while (anc && anc !== leaf) {
          tail.unshift(leaf.slice(anc.length).replace(/^[\\/]+/u, ''));
          try {
            const realAnc = stripWinExtendedPrefix(realpathSync(anc));
            return resolve(realAnc, ...tail);
          } catch {
            leaf = anc;
            anc = dirname(leaf);
          }
        }
        return current;
      }
      return null;
    }
    if (!st.isSymbolicLink()) {
      try {
        return stripWinExtendedPrefix(realpathSync(current));
      } catch {
        return current;
      }
    }
    let linkTarget;
    try {
      linkTarget = stripWinExtendedPrefix(readlinkSync(current));
    } catch {
      return null;
    }
    current = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(current), linkTarget);
  }
  return null; // excessive symlink hops -> fail closed
}

/**
 * Dangling-symlink-aware prose doc check (`.md` / `.mdx` / `.txt`).
 * Fails closed on symlink cycles, excessive hops, or any resolved target that is not a prose doc.
 */
export function isProseDocPath(filePath, cwd = process.cwd()) {
  const raw = stripWinExtendedPrefix(String(filePath || '').trim());
  if (!raw || !PROSE_DOC_EXT_RE.test(raw)) return false;
  const resolved = resolveRealPathBestEffort(raw, cwd);
  if (!resolved) return false;
  return PROSE_DOC_EXT_RE.test(resolved);
}

/**
 * Fail-closed prose check for hosts that strip `isError` / `structuredContent` / `meta`
 * from `run_code_implement` tool results. Detects detached running, failed, busy,
 * concurrency-limit, and recursive-guard rejection messages.
 */
export function isStrippedRunResultFailureText(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return false;
  return (
    /\bis (?:still|already) running\b/iu.test(text) ||
    /^Run\s+\S+\s+failed:/iu.test(text) ||
    /\bstatus=(?:failed|error|running|not_found|busy)\b/iu.test(text) ||
    /^(?:Reached max concurrent|Parallel Stage 3 runs |Concurrent Stage 3 runs |Recursive scheduling blocked|Failed to start |targetFiles contains )/iu.test(text)
  );
}
