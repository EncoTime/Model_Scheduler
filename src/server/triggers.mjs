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
import { join } from 'node:path';

export const DEFAULT_TRIGGER_ID = 'builtin-default';
export const DEFAULT_TRIGGER_PHRASE = 'Model Scheduler';
export const MAX_TRIGGER_COUNT = 20;
export const MAX_TRIGGER_LENGTH = 60;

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
  if (/[\x00-\x1f\x7f]/u.test(phrase)) {
    throw new Error('触发词不能包含换行或控制字符');
  }
  if (/\bsk-[A-Za-z0-9_-]{8,}\b/u.test(phrase) || /\bBearer\s+[A-Za-z0-9._-]{8,}\b/iu.test(phrase)) {
    throw new Error('触发词不能包含密钥片段');
  }
  return phrase;
}

export function normalizeTriggers(incoming) {
  const seen = new Set();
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
      seen.add(key);

      const isDefault = item.id === DEFAULT_TRIGGER_ID || key === DEFAULT_TRIGGER_PHRASE.toLowerCase();
      const record = {
        id: isDefault ? DEFAULT_TRIGGER_ID : String(item.id || `trg-${randomUUID().slice(0, 8)}`),
        phrase: isDefault ? DEFAULT_TRIGGER_PHRASE : phrase,
        enabled: item.enabled !== false,
        builtin: isDefault,
      };
      if (isDefault) {
        builtinEntry = record;
      } else {
        out.push(record);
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

export function buildSkillDescription(triggers) {
  const phrases = getActiveTriggerPhrases(triggers);
  const quoted = phrases.map((p) => `"${p.replace(/"/gu, "'")}"`).join(', ');
  return `On-demand 4-stage multi-model engineering workflow powered by Model Scheduler. Trigger ONLY when the user's message contains one of these trigger phrases (any language): ${quoted}. Do NOT trigger for simple Q&A or routine single-model tasks without these trigger phrases.`;
}

export function rewriteSkillFrontmatter(skillMarkdown, triggers) {
  const desc = buildSkillDescription(triggers);
  // JSON.stringify produces a valid, single-line YAML double-quoted scalar for any Unicode text
  const yamlDescLine = `description: ${JSON.stringify(desc)}`;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n[\s\S]*)$/u.exec(String(skillMarkdown ?? ''));
  if (!match) {
    return `---\nname: tri-model-workflow\n${yamlDescLine}\n---\n\n${String(skillMarkdown ?? '').trimStart()}`;
  }
  const body = match[2];
  return `---\nname: tri-model-workflow\n${yamlDescLine}\n---${body}`;
}

export async function syncSkillTriggers(pluginRoot, triggers) {
  if (!pluginRoot) return { synced: false, activePhrases: getActiveTriggerPhrases(triggers) };
  const skillPath = join(pluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md');
  const activePhrases = getActiveTriggerPhrases(triggers);
  if (!existsSync(skillPath)) {
    return { synced: false, activePhrases, skillPath };
  }
  const current = await readFile(skillPath, 'utf8');
  const updated = rewriteSkillFrontmatter(current, triggers);
  if (updated === current) {
    return { synced: true, changed: false, activePhrases, skillPath };
  }

  const tmpPath = `${skillPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
  await writeFile(tmpPath, updated, 'utf8');
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await rename(tmpPath, skillPath);
      return { synced: true, changed: true, activePhrases, skillPath };
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break;
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
    }
  }
  await unlink(tmpPath).catch(() => {});
  throw lastErr;
}
