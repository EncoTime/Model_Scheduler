/**
 * Platform-agnostic trigger phrase validation, normalization, and description sizing helpers.
 */

import { randomUUID } from 'node:crypto';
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
