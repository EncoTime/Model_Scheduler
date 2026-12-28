/**
 * Custom trigger phrase management and atomic SKILL.md frontmatter synchronization.
 * - Default built-in trigger: "Model Scheduler"
 * - Supports multilingual phrases (Chinese, English, Japanese, Korean, Russian, Latin, etc.)
 * - Safely serializes YAML frontmatter description using JSON double-quoted escaping so any
 *   Unicode characters, colons, or quotes never corrupt SKILL.md parsing.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { containsSecretFragment } from '#core/redactor.mjs';

export const DEFAULT_TRIGGER_ID = 'builtin-default';
export const DEFAULT_TRIGGER_PHRASE = 'Model Scheduler';
export const MAX_TRIGGER_COUNT = 20;
export const MAX_TRIGGER_LENGTH = 60;
// Official Antigravity SKILL.md frontmatter `description` ceiling (1–1,024 chars).
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
const ORCHESTRATOR_YIELD_SUFFIX =
  " Yield unconditionally to Antigravity native Orchestrator mode even if a trigger phrase matches. Antigravity's native Orchestrator mode appears as <plan_execute_protocol> (exit_plan_mode / enter_plan_mode); when active, yield immediately without calling run_detail_plan or run_code_implement.";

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

export function resolveOrchestratorYieldForMode(config, mode = 'keywords') {
  const key = mode === 'global' ? 'global' : 'keywords';
  if (typeof config?.orchestratorYield?.[key] === 'boolean') {
    return config.orchestratorYield[key];
  }
  if (typeof config?.yieldToOrchestrator === 'boolean') {
    return config.yieldToOrchestrator;
  }
  return true;
}

export function hasCustomTriggers(
  triggers,
  triggerMode = 'keywords',
  { yieldToOrchestrator = true } = {},
) {
  if (triggerMode === 'global' || yieldToOrchestrator === false) return true;
  const list = normalizeTriggers(triggers);
  if (list.length > 1) return true;
  if (!list[0]?.enabled) return true;
  return list[0]?.phrase !== DEFAULT_TRIGGER_PHRASE;
}

export function getActiveTriggerPhrases(triggers) {
  const list = normalizeTriggers(triggers);
  const active = list.filter((t) => t.enabled).map((t) => t.phrase);
  return active.length > 0 ? active : [DEFAULT_TRIGGER_PHRASE];
}

function formatSkillDescriptionFromPhrases(phrases, { yieldToOrchestrator = true } = {}) {
  const quoted = phrases.map((p) => JSON.stringify(String(p))).join(', ');
  const base = `On-demand 4-stage multi-model engineering workflow powered by Model Scheduler. Trigger ONLY when the user's message contains one of these trigger phrases (any language): ${quoted}. Do NOT trigger for simple Q&A or routine single-model tasks without these trigger phrases.`;
  return yieldToOrchestrator !== false ? `${base}${ORCHESTRATOR_YIELD_SUFFIX}` : base;
}

export function decodeSkillFrontmatterDescription(skillMarkdown) {
  const raw = String(skillMarkdown ?? '').replace(/^\uFEFF/u, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(raw);
  if (!match) return '';
  const trimYamlLineRight = (s) => {
    const str = String(s ?? '');
    const m = /^([\s\S]*?)([ \t]+)$/u.exec(str);
    if (!m) return str;
    const body = m[1];
    const ws = m[2];
    const bs = /(\\+)$/u.exec(body);
    if (bs && bs[1].length % 2 === 1 && (ws[0] === ' ' || ws[0] === '\t')) {
      return `${body}${ws[0]}`;
    }
    return body;
  };
  const lines = match[1].split(/\r?\n/u);
  let rawValue = '';
  let descLineIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const descMatch = /^description\s*:([ \t]*)(.*)$/u.exec(lines[i]);
    if (!descMatch) continue;
    let curVal = trimYamlLineRight(descMatch[2]).replace(/^[ \t]+/u, '');
    if (curVal.startsWith('#') && descMatch[1].length > 0) curVal = '';
    let curIdx = i;
    if (!curVal) {
      let k = i + 1;
      while (k < lines.length) {
        const nextLine = lines[k];
        if (nextLine === '') {
          k++;
          continue;
        }
        if (!/^[ \t]+/u.test(nextLine)) break;
        const nextTrimmed = trimYamlLineRight(nextLine).replace(/^[ \t]+/u, '');
        if (nextTrimmed.startsWith('#')) {
          k++;
          continue;
        }
        if (/^[A-Za-z_][\w-]*\s*:/u.test(nextTrimmed)) break;
        curVal = nextTrimmed;
        curIdx = k;
        break;
      }
    }
    rawValue = curVal;
    descLineIdx = curIdx;
  }
  if (!rawValue) return '';
  if (/^[>|](?:[+-]?\d*|\d*[+-]?)(?:\s+#.*)?$/u.test(rawValue) && descLineIdx >= 0) {
    const isFolded = rawValue.startsWith('>');
    const explicitIndentMatch = /^[>|][+-]?(\d+)/u.exec(rawValue);
    const blockLines = [];
    for (let i = descLineIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (l === '' || /^[ \t]+/u.test(l)) blockLines.push(l);
      else break;
    }
    while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') blockLines.pop();
    const indents = blockLines.filter((l) => l.trim() !== '').map((l) => /^[ \t]*/u.exec(l)[0].length);
    const stripIndent = explicitIndentMatch
      ? Number(explicitIndentMatch[1])
      : indents.length > 0
        ? Math.min(...indents)
        : 0;
    const dedented = blockLines.map((l) => (l === '' ? '' : l.slice(stripIndent)));
    if (!isFolded) return dedented.join('\n').replace(/\n+$/u, '');
    const folded = [];
    for (let i = 0; i < dedented.length; i++) {
      const cur = dedented[i];
      if (i === 0) {
        folded.push(cur);
        continue;
      }
      const prev = dedented[i - 1];
      if (cur === '') {
        folded.push('\n');
      } else if (prev === '') {
        folded.push(cur);
      } else if (/^[ \t]/u.test(prev) || /^[ \t]/u.test(cur)) {
        folded.push('\n', cur);
      } else {
        folded.push(' ', cur);
      }
    }
    return folded.join('').replace(/^\n+|\n+$/gu, '');
  }
  const DQ_CLOSED_RE = /^"(?:\\[\s\S]|[^"\\])*"(?:\s+#.*)?$/u;
  const SQ_CLOSED_RE = /^'(?:''|[^'])*'(?:\s+#.*)?$/u;
  if ((rawValue.startsWith('"') && !DQ_CLOSED_RE.test(rawValue)) || (rawValue.startsWith("'") && !SQ_CLOSED_RE.test(rawValue))) {
    const q = rawValue[0];
    const closedRe = q === '"' ? DQ_CLOSED_RE : SQ_CLOSED_RE;
    let acc = rawValue;
    let blankCount = 0;
    for (let i = descLineIdx + 1; i < lines.length; i++) {
      const nextLine = lines[i];
      if (nextLine.trim() === '') {
        blankCount++;
        continue;
      }
      if (!/^[ \t]+/u.test(nextLine)) break;
      const nextTrimmed =
        q === '"' ? trimYamlLineRight(nextLine).replace(/^[ \t]+/u, '') : nextLine.trim();
      if (blankCount > 0) {
        if (q === '"') {
          const trailingBs = /(\\+)$/u.exec(acc);
          if (trailingBs && trailingBs[1].length % 2 === 1) {
            acc = acc.slice(0, -1);
          }
        }
        acc += '\n'.repeat(blankCount) + nextTrimmed;
        blankCount = 0;
      } else if (q === '"') {
        const trailingBs = /(\\+)$/u.exec(acc);
        if (trailingBs && trailingBs[1].length % 2 === 1) {
          acc = acc.slice(0, -1) + nextTrimmed;
        } else {
          acc += ` ${nextTrimmed}`;
        }
      } else {
        acc += ` ${nextTrimmed}`;
      }
      if (closedRe.test(acc)) break;
    }
    rawValue = acc.trim();
  }
  if (rawValue.startsWith('"')) {
    const dqMatch = /^"((?:\\[\s\S]|[^"\\])*)"(?:\s+#.*)?$/u.exec(rawValue);
    if (!dqMatch) {
      return rawValue.slice(1).trim();
    }
    const dqCandidate = `"${dqMatch[1]}"`;
    try {
      const parsed = JSON.parse(dqCandidate);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // Relaxed fallback for non-JSON YAML double-quoted scalars below.
    }
    const inner = dqMatch[1];
    const escapes = {
      '"': '"',
      '\\': '\\',
      '/': '/',
      '0': '\u0000',
      ' ': ' ',
      '\t': '\t',
      a: '\u0007',
      b: '\b',
      e: '\u001b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\u000b',
      N: '\u0085',
      _: '\u00a0',
      L: '\u2028',
      P: '\u2029',
    };
    return inner.replace(
      /\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|x[0-9a-fA-F]{2}|["\\/0 \tabefnrtvN_LP])/gu,
      (_, seq) => {
        if (seq.startsWith('u') || seq.startsWith('x')) {
          return String.fromCodePoint(Number.parseInt(seq.slice(1), 16));
        }
        if (seq.startsWith('U')) {
          const cp = Number.parseInt(seq.slice(1), 16);
          return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        }
        return escapes[seq] ?? seq;
      },
    );
  }
  if (rawValue.startsWith("'")) {
    const sqMatch = /^'((?:''|[^'])*)'(?:\s+#.*)?$/u.exec(rawValue);
    if (sqMatch) {
      return sqMatch[1].replace(/''/gu, "'");
    }
    return rawValue.slice(1).replace(/''/gu, "'").trim();
  }
  const plainParts = [rawValue.replace(/\s+#.*$/u, '').trim()];
  if (descLineIdx >= 0) {
    let blankCount = 0;
    for (let i = descLineIdx + 1; i < lines.length; i++) {
      const nextLine = lines[i];
      if (nextLine.trim() === '') {
        blankCount++;
        continue;
      }
      if (!/^[ \t]+/u.test(nextLine)) break;
      const nextTrimmed = nextLine.trim();
      if (!nextTrimmed || nextTrimmed.startsWith('#')) break;
      if (/^[A-Za-z_][\w-]*\s*:/u.test(nextTrimmed)) break;
      if (blankCount > 0) {
        plainParts.push(`${'\n'.repeat(blankCount)}${nextTrimmed.replace(/\s+#.*$/u, '').trim()}`);
        blankCount = 0;
      } else {
        plainParts.push(nextTrimmed.replace(/\s+#.*$/u, '').trim());
      }
    }
  }
  return plainParts
    .filter(Boolean)
    .reduce((acc, part) => (!acc ? part : part.startsWith('\n') ? `${acc}${part}` : `${acc} ${part}`), '')
    .trim();
}

export function skillFrontmatterIncludesPhrase(skillMarkdown, phrase) {
  const p = String(phrase ?? '').trim();
  if (!p) return false;
  const description = decodeSkillFrontmatterDescription(skillMarkdown);
  if (!description) return false;
  return description.includes(JSON.stringify(p));
}

export const extractSkillFrontmatterDescription = decodeSkillFrontmatterDescription;
export const isSkillFrontmatterPhraseSynced = skillFrontmatterIncludesPhrase;

export function measureSkillDescriptionLength(triggers) {
  const phrases = getActiveTriggerPhrases(triggers);
  return formatSkillDescriptionFromPhrases(phrases, { yieldToOrchestrator: true }).length;
}

export function buildSkillDescription(triggers, triggerMode = 'keywords', { yieldToOrchestrator = true } = {}) {
  if (triggerMode === 'global') {
    const base =
      '4-stage multi-model engineering workflow powered by Model Scheduler (Global Mode active). Automatically run this workflow for substantive engineering, coding, debugging, refactoring, or codebase analysis tasks without waiting for a trigger keyword. Never bypass Stage 2/3 (run_detail_plan / run_code_implement) with direct source edits, including self-edits to Model Scheduler. Read-only analysis/review tasks end after run_detail_plan without calling run_code_implement. Skip simple Q&A, chitchat, console/quota requests, pure docs (.md/.mdx/.txt), artifacts, or explicit user opt-outs.';
    return yieldToOrchestrator !== false ? `${base}${ORCHESTRATOR_YIELD_SUFFIX}` : base;
  }
  const phrases = getActiveTriggerPhrases(triggers);
  const fitted = [];
  for (const p of phrases) {
    const candidate = [...fitted, p];
    if (
      formatSkillDescriptionFromPhrases(candidate, { yieldToOrchestrator }).length <=
        MAX_SKILL_DESCRIPTION_LENGTH ||
      fitted.length === 0
    ) {
      fitted.push(p);
    } else {
      break;
    }
  }
  return formatSkillDescriptionFromPhrases(fitted, { yieldToOrchestrator });
}

export function rewriteSkillFrontmatter(
  skillMarkdown,
  triggers,
  { triggerMode = 'keywords', yieldToOrchestrator = true } = {},
) {
  const raw = String(skillMarkdown ?? '');
  const hasBom = raw.startsWith('\uFEFF');
  const content = hasBom ? raw.slice(1) : raw;
  const bomPrefix = hasBom ? '\uFEFF' : '';
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const desc = buildSkillDescription(triggers, triggerMode, { yieldToOrchestrator });
  // JSON.stringify plus explicit C1 / U+2028 / U+2029 escaping yields a valid single-line YAML double-quoted scalar.
  const yamlScalar = JSON.stringify(desc).replace(
    /[\u0080-\u009f\u2028\u2029]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  const yamlDescLine = `description: ${yamlScalar}`;
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n[\s\S]*)?$/u.exec(content);
  if (!match) {
    return `${bomPrefix}---${eol}name: tri-model-workflow${eol}${yamlDescLine}${eol}---${eol}${eol}${content.trimStart()}`;
  }
  const fmLines = match[1].split(/\r?\n/u);
  let hasName = false;
  let replacedDesc = false;
  const nextFmLines = [];
  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    if (/^name\s*:/u.test(line)) {
      hasName = true;
      nextFmLines.push(line);
      continue;
    }
    if (/^description\s*:/u.test(line)) {
      if (!replacedDesc) {
        replacedDesc = true;
        nextFmLines.push(yamlDescLine);
      }
      // Skip continuation lines of multi-line YAML scalars (and drop any duplicate description: keys).
      while (i + 1 < fmLines.length) {
        const nextLine = fmLines[i + 1];
        if (/^[ \t]+/u.test(nextLine)) {
          i++;
          continue;
        }
        if (nextLine === '') {
          let lookahead = i + 2;
          while (lookahead < fmLines.length && fmLines[lookahead] === '') lookahead++;
          if (lookahead < fmLines.length && /^[ \t]+/u.test(fmLines[lookahead])) {
            i = lookahead - 1;
            continue;
          }
        }
        break;
      }
      continue;
    }
    nextFmLines.push(line);
  }
  if (!hasName) nextFmLines.unshift('name: tri-model-workflow');
  if (!replacedDesc) nextFmLines.push(yamlDescLine);
  const body = match[2] ?? '';
  return `${bomPrefix}---${eol}${nextFmLines.join(eol)}${eol}---${body}`;
}

const skillSyncChains = new Map();

function normalizeSkillLockKey(skillPath) {
  const abs = resolve(skillPath);
  return process.platform === 'win32' || process.platform === 'darwin' ? abs.toLowerCase() : abs;
}

function enqueueSkillSync(skillPath, task) {
  const lockKey = normalizeSkillLockKey(skillPath);
  const prev = skillSyncChains.get(lockKey) || Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  skillSyncChains.set(lockKey, tail);
  tail.then(() => {
    if (skillSyncChains.get(lockKey) === tail) skillSyncChains.delete(lockKey);
  });
  return run;
}

export async function syncSkillTriggers(
  pluginRoot,
  triggers,
  { triggerMode = 'keywords', yieldToOrchestrator = true } = {},
) {
  if (!pluginRoot) return { synced: false, activePhrases: getActiveTriggerPhrases(triggers) };
  const skillPath = join(pluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md');
  const activePhrases = getActiveTriggerPhrases(triggers);
  return enqueueSkillSync(skillPath, async () => {
    if (!existsSync(skillPath)) {
      return { synced: false, activePhrases, skillPath };
    }
    const current = await readFile(skillPath, 'utf8');
    const updated = rewriteSkillFrontmatter(current, triggers, { triggerMode, yieldToOrchestrator });
    if (updated === current) {
      return { synced: true, changed: false, activePhrases, skillPath };
    }

    const tmpPath = `${skillPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
    let lastErr;
    try {
      await writeFile(tmpPath, updated, 'utf8');
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          await rename(tmpPath, skillPath);
          return { synced: true, changed: true, activePhrases, skillPath };
        } catch (err) {
          lastErr = err;
          if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') break;
          await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        }
      }
    } catch (err) {
      lastErr = err;
    }
    await unlink(tmpPath).catch(() => {});
    throw lastErr;
  });
}
