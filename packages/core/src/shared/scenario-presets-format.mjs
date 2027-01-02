/**
 * Browser-safe Scenario Presets schema, validator, export/import parser, and compatibility evaluator.
 * Strictly zero `node:*` imports so both Node core engines and browser console bundles share
 * one source of truth across Google Antigravity, DeepSeek Harness, OpenCode, and OpenAI Codex.
 */

import {
  MAX_STAGE_PROMPT_CHARS,
  STAGE_PROMPT_KEYS,
  createDefaultStagePrompts,
  normalizeStagePrompts,
  sanitizeStagePromptText,
} from './stage-prompts-format.mjs';

export const SCENARIO_PRESETS_EXPORT_FORMAT = 'model-scheduler-scenario-presets-v1';
export const MAX_SCENARIO_PRESETS = 12;
export const MAX_SCENARIO_NAME_CHARS = 60;
export const MAX_SCENARIO_WHEN_CHARS = 160;
export const MAX_SCENARIO_KEYWORDS = 12;
export const MAX_SCENARIO_KEYWORD_CHARS = 60;
export const MAX_SCENARIO_PREFERRED_MODELS = 4;
export const MAX_SCENARIO_AUTHORED_MODELS = 16;
export const SCENARIO_PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export const VALID_SCENARIO_MATCH_MODES = Object.freeze(['keyword_or_intent', 'keyword_only']);
export const VALID_SCENARIO_PLAN_MODES = Object.freeze(['inherit', 'serial', 'parallel', 'race', 'ensemble']);
export const VALID_SCENARIO_IMPL_MODES = Object.freeze(['inherit', 'serial', 'parallel']);
export const VALID_MISMATCH_POLICIES = Object.freeze(['fallback_to_global']);

const MATCH_MODE_SET = new Set(VALID_SCENARIO_MATCH_MODES);
const PLAN_MODE_SET = new Set(VALID_SCENARIO_PLAN_MODES);
const IMPL_MODE_SET = new Set(VALID_SCENARIO_IMPL_MODES);
const MISMATCH_POLICY_SET = new Set(VALID_MISMATCH_POLICIES);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/gu;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function hasLoneSurrogate(str) {
  return typeof str.isWellFormed === 'function' && !str.isWellFormed();
}

function sanitizeSingleLinePermissive(raw, maxChars) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(CTRL_RE, ' ').replace(/\s+/gu, ' ');
  if (typeof s.toWellFormed === 'function' && !s.isWellFormed()) {
    s = s.toWellFormed();
  }
  s = s.trim();
  if (s.length > maxChars) {
    s = s.slice(0, maxChars);
    if (typeof s.isWellFormed === 'function' && !s.isWellFormed()) {
      s = s.slice(0, -1);
    }
    s = s.trim();
  }
  return s;
}

function sanitizeSingleLineStrict(raw, maxChars) {
  if (typeof raw !== 'string') {
    throw new Error('配置参数错误');
  }
  if (hasLoneSurrogate(raw) || CTRL_RE.test(raw)) {
    CTRL_RE.lastIndex = 0;
    throw new Error('配置参数错误');
  }
  CTRL_RE.lastIndex = 0;
  const trimmed = raw.replace(/\s+/gu, ' ').trim();
  if (trimmed.length > maxChars) {
    throw new Error('配置参数错误');
  }
  return trimmed;
}

function makeBrowserSafeId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return `scn-${globalThis.crypto.randomUUID().slice(0, 8)}`;
    }
  } catch {
    // fallback below
  }
  return `scn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function normalizePreferredModelEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const providerId = sanitizeSingleLinePermissive(String(raw.providerId ?? ''), 64);
  const model = sanitizeSingleLinePermissive(String(raw.model ?? ''), 120);
  const tokenGroup = sanitizeSingleLinePermissive(String(raw.tokenGroup ?? ''), 40).toLowerCase();
  if (!providerId && !model) return null;
  if (FORBIDDEN_KEYS.has(providerId)) return null;
  const out = { providerId, model };
  if (tokenGroup) out.tokenGroup = tokenGroup;
  return out;
}

export function normalizePreferredModelsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const norm = normalizePreferredModelEntry(item);
    if (!norm) continue;
    const key = `${norm.providerId.toLowerCase()}|${norm.model.toLowerCase()}|${(norm.tokenGroup || '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
    if (out.length >= MAX_SCENARIO_PREFERRED_MODELS) break;
  }
  return out;
}

export function normalizeRoutingOverride(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const planMode = PLAN_MODE_SET.has(src.planMode) ? src.planMode : 'inherit';
  const implementMode = IMPL_MODE_SET.has(src.implementMode) ? src.implementMode : 'inherit';
  const mismatchPolicy = MISMATCH_POLICY_SET.has(src.mismatchPolicy)
    ? src.mismatchPolicy
    : 'fallback_to_global';
  return {
    planMode,
    implementMode,
    preferredPlanModels: normalizePreferredModelsList(src.preferredPlanModels),
    preferredImplementModels: normalizePreferredModelsList(src.preferredImplementModels),
    mismatchPolicy,
  };
}

export function normalizeCompatibility(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const authoredModels = [];
  const seen = new Set();
  if (Array.isArray(src.authoredModels)) {
    for (const item of src.authoredModels) {
      const m = sanitizeSingleLinePermissive(String(item ?? ''), 120);
      if (!m) continue;
      const lower = m.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      authoredModels.push(m);
      if (authoredModels.length >= MAX_SCENARIO_AUTHORED_MODELS) break;
    }
  }
  return {
    requiresPlanFileTools: Boolean(src.requiresPlanFileTools),
    authoredModels,
  };
}

export function createEmptyScenarioPreset(overrides = {}) {
  const base = {
    id: overrides.id && SCENARIO_PRESET_ID_RE.test(String(overrides.id)) ? String(overrides.id) : makeBrowserSafeId(),
    name: '',
    enabled: true,
    matchMode: 'keyword_or_intent',
    keywords: [],
    whenToUse: '',
    routingOverride: normalizeRoutingOverride(),
    stagePrompts: createDefaultStagePrompts(),
    compatibility: {
      requiresPlanFileTools: false,
      authoredModels: [],
    },
  };
  return normalizeScenarioPreset({ ...base, ...overrides }, { fallbackId: base.id }) || base;
}

export function normalizeScenarioPreset(raw, { fallbackId = '' } = {}) {
  if (!isPlainObject(raw)) return null;
  const name = sanitizeSingleLinePermissive(raw.name, MAX_SCENARIO_NAME_CHARS);
  if (!name) return null;
  const rawId = String(raw.id ?? '').trim();
  const id = SCENARIO_PRESET_ID_RE.test(rawId)
    ? rawId
    : SCENARIO_PRESET_ID_RE.test(fallbackId)
      ? fallbackId
      : makeBrowserSafeId();
  const matchMode = MATCH_MODE_SET.has(raw.matchMode) ? raw.matchMode : 'keyword_or_intent';

  const rawKeywords = Array.isArray(raw.keywords)
    ? raw.keywords
    : typeof raw.keywords === 'string'
      ? raw.keywords.split(/[,，\n]/u)
      : [];
  const keywords = [];
  const seenKw = new Set();
  for (const kw of rawKeywords) {
    const cleaned = sanitizeSingleLinePermissive(String(kw ?? ''), MAX_SCENARIO_KEYWORD_CHARS);
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (seenKw.has(lower)) continue;
    seenKw.add(lower);
    keywords.push(cleaned);
    if (keywords.length >= MAX_SCENARIO_KEYWORDS) break;
  }

  return {
    id,
    name,
    enabled: raw.enabled !== false,
    matchMode,
    keywords,
    whenToUse: sanitizeSingleLinePermissive(raw.whenToUse, MAX_SCENARIO_WHEN_CHARS),
    routingOverride: normalizeRoutingOverride(raw.routingOverride),
    stagePrompts: normalizeStagePrompts(raw.stagePrompts),
    compatibility: normalizeCompatibility(raw.compatibility),
  };
}

export function normalizeScenarioPresets(rawList, fallback = []) {
  if (!Array.isArray(rawList)) {
    return Array.isArray(fallback) ? normalizeScenarioPresets(fallback, []) : [];
  }
  const seenIds = new Set();
  const out = [];
  for (const item of rawList) {
    if (out.length >= MAX_SCENARIO_PRESETS) break;
    const norm = normalizeScenarioPreset(item);
    if (!norm) continue;
    let id = norm.id;
    while (seenIds.has(id)) {
      id = makeBrowserSafeId();
    }
    seenIds.add(id);
    norm.id = id;
    out.push(norm);
  }
  return out;
}

export function findScenarioPresetKeywordConflict(presets, { enabledOnly = false } = {}) {
  if (!Array.isArray(presets) || presets.length < 2) return null;
  const list = enabledOnly ? presets.filter((p) => p && p.enabled !== false) : presets;
  if (list.length < 2) return null;

  const entries = list.map((p) => {
    const rawKeywords = Array.isArray(p?.keywords)
      ? p.keywords
      : typeof p?.keywords === 'string'
        ? p.keywords.split(/[,，\n]/u)
        : [];
    const keywords = [];
    for (const kw of rawKeywords) {
      const cleaned = sanitizeSingleLinePermissive(String(kw ?? ''), MAX_SCENARIO_KEYWORD_CHARS);
      if (!cleaned) continue;
      keywords.push({ raw: cleaned, lower: cleaned.toLowerCase() });
    }
    return {
      label: sanitizeSingleLinePermissive(String(p?.name ?? ''), MAX_SCENARIO_NAME_CHARS) || String(p?.id ?? 'preset'),
      keywords,
    };
  });

  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      for (const kwA of entries[i].keywords) {
        for (const kwB of entries[j].keywords) {
          if (kwA.lower === kwB.lower) {
            return {
              type: 'exact',
              keyword: kwA.raw,
              presetA: entries[i].label,
              presetB: entries[j].label,
            };
          }
        }
      }
    }
  }

  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      for (const kwA of entries[i].keywords) {
        for (const kwB of entries[j].keywords) {
          if (kwA.lower.includes(kwB.lower) || kwB.lower.includes(kwA.lower)) {
            return {
              type: 'overlap',
              keywordA: kwA.raw,
              keywordB: kwB.raw,
              presetA: entries[i].label,
              presetB: entries[j].label,
            };
          }
        }
      }
    }
  }

  return null;
}

export function formatScenarioKeywordConflictError(conflict) {
  if (!conflict) return 'Invalid scenario presets configuration.';
  if (conflict.type === 'exact') {
    return `Scenario preset keyword conflict: "${conflict.keyword}" is used by both "${conflict.presetA}" and "${conflict.presetB}".`;
  }
  return `Scenario preset keyword overlap: "${conflict.keywordA}" (${conflict.presetA}) conflicts with "${conflict.keywordB}" (${conflict.presetB}).`;
}

export function hasScenarioRoutingOverride(preset) {
  const ro = preset?.routingOverride;
  if (!isPlainObject(ro)) return false;
  if (ro.planMode && ro.planMode !== 'inherit') return true;
  if (ro.implementMode && ro.implementMode !== 'inherit') return true;
  if (Array.isArray(ro.preferredPlanModels) && ro.preferredPlanModels.length > 0) return true;
  if (Array.isArray(ro.preferredImplementModels) && ro.preferredImplementModels.length > 0) return true;
  return false;
}

export function exportScenarioPresetsPayload(presets, { presetId = '' } = {}) {
  const all = normalizeScenarioPresets(presets, []);
  const targetId = String(presetId ?? '').trim();
  const selected = targetId ? all.filter((p) => p.id === targetId) : all;
  if (targetId && selected.length === 0) {
    throw new Error('Scenario preset not found.');
  }
  return {
    format: SCENARIO_PRESETS_EXPORT_FORMAT,
    exportedAt: new Date().toISOString(),
    presets: selected,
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
    // Allow pasting full AI replies containing fenced ```json blocks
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
        if (parsed.format === SCENARIO_PRESETS_EXPORT_FORMAT) {
          lastFormatMatch = parsed;
        }
      }
    } catch {
      // continue scanning
    }
  }
  if (lastFormatMatch) return lastFormatMatch;
  if (lastValid) return lastValid;
  throw new Error('配置参数错误');
}

function validateStrictObjectKeys(obj) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error('配置参数错误');
    }
  }
}

export function validateStrictScenarioPresetInput(raw, { requireId = false } = {}) {
  if (!isPlainObject(raw)) {
    throw new Error('配置参数错误');
  }
  validateStrictObjectKeys(raw);

  const rawId = raw.id !== undefined ? String(raw.id).trim() : '';
  if (requireId && !rawId) {
    throw new Error('配置参数错误');
  }
  if (rawId && !SCENARIO_PRESET_ID_RE.test(rawId)) {
    throw new Error('配置参数错误');
  }

  const name = sanitizeSingleLineStrict(raw.name, MAX_SCENARIO_NAME_CHARS);
  if (!name) {
    throw new Error('Scenario preset requires a name and at least one keyword or intent description.');
  }

  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new Error('配置参数错误');
  }

  const matchMode = raw.matchMode === undefined ? 'keyword_or_intent' : raw.matchMode;
  if (typeof matchMode !== 'string' || !MATCH_MODE_SET.has(matchMode)) {
    throw new Error('配置参数错误');
  }

  const rawKeywords =
    raw.keywords === undefined
      ? []
      : Array.isArray(raw.keywords)
        ? raw.keywords
        : typeof raw.keywords === 'string'
          ? raw.keywords.split(/[,，\n]/u)
          : null;
  if (rawKeywords === null) {
    throw new Error('配置参数错误');
  }
  const keywords = [];
  const seenKw = new Set();
  for (const item of rawKeywords) {
    const cleaned = sanitizeSingleLineStrict(item, MAX_SCENARIO_KEYWORD_CHARS);
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (seenKw.has(lower)) continue;
    seenKw.add(lower);
    keywords.push(cleaned);
    if (keywords.length > MAX_SCENARIO_KEYWORDS) {
      throw new Error('配置参数错误');
    }
  }

  const whenToUse =
    raw.whenToUse === undefined
      ? ''
      : sanitizeSingleLineStrict(raw.whenToUse, MAX_SCENARIO_WHEN_CHARS);

  if (keywords.length === 0 && !(matchMode === 'keyword_or_intent' && whenToUse.length > 0)) {
    throw new Error('Scenario preset requires a name and at least one keyword or intent description.');
  }

  let routingOverride = normalizeRoutingOverride();
  if (raw.routingOverride !== undefined) {
    if (!isPlainObject(raw.routingOverride)) {
      throw new Error('配置参数错误');
    }
    validateStrictObjectKeys(raw.routingOverride);
    const ro = raw.routingOverride;
    if (ro.planMode !== undefined && (typeof ro.planMode !== 'string' || !PLAN_MODE_SET.has(ro.planMode))) {
      throw new Error('配置参数错误');
    }
    if (ro.implementMode !== undefined && (typeof ro.implementMode !== 'string' || !IMPL_MODE_SET.has(ro.implementMode))) {
      throw new Error('配置参数错误');
    }
    if (
      ro.mismatchPolicy !== undefined &&
      (typeof ro.mismatchPolicy !== 'string' || !MISMATCH_POLICY_SET.has(ro.mismatchPolicy))
    ) {
      throw new Error('配置参数错误');
    }
    const validatePrefArray = (arr) => {
      if (arr === undefined) return [];
      if (!Array.isArray(arr)) throw new Error('配置参数错误');
      if (arr.length > MAX_SCENARIO_PREFERRED_MODELS) {
        throw new Error('配置参数错误');
      }
      const out = [];
      for (const entry of arr) {
        if (!isPlainObject(entry)) throw new Error('配置参数错误');
        validateStrictObjectKeys(entry);
        const providerId =
          entry.providerId === undefined ? '' : sanitizeSingleLineStrict(entry.providerId, 64);
        if (FORBIDDEN_KEYS.has(providerId)) throw new Error('配置参数错误');
        const model = entry.model === undefined ? '' : sanitizeSingleLineStrict(entry.model, 120);
        const tokenGroup =
          entry.tokenGroup === undefined ? '' : sanitizeSingleLineStrict(entry.tokenGroup, 40).toLowerCase();
        if (!providerId && !model) throw new Error('配置参数错误');
        out.push(tokenGroup ? { providerId, model, tokenGroup } : { providerId, model });
      }
      return normalizePreferredModelsList(out);
    };
    routingOverride = {
      planMode: ro.planMode || 'inherit',
      implementMode: ro.implementMode || 'inherit',
      preferredPlanModels: validatePrefArray(ro.preferredPlanModels),
      preferredImplementModels: validatePrefArray(ro.preferredImplementModels),
      mismatchPolicy: ro.mismatchPolicy || 'fallback_to_global',
    };
  }

  const stagePrompts = createDefaultStagePrompts();
  if (raw.stagePrompts !== undefined) {
    if (!isPlainObject(raw.stagePrompts)) {
      throw new Error('配置参数错误');
    }
    validateStrictObjectKeys(raw.stagePrompts);
    for (const [k, entry] of Object.entries(raw.stagePrompts)) {
      if (!STAGE_PROMPT_KEYS.includes(k) || !isPlainObject(entry)) {
        throw new Error('配置参数错误');
      }
      validateStrictObjectKeys(entry);
      if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
        throw new Error('配置参数错误');
      }
      if (entry.text !== undefined) {
        if (typeof entry.text !== 'string') throw new Error('配置参数错误');
        const cleaned = sanitizeStagePromptText(entry.text);
        if (cleaned.length > MAX_STAGE_PROMPT_CHARS) {
          throw new Error(`单个阶段提示词长度不能超过 ${MAX_STAGE_PROMPT_CHARS} 个字符`);
        }
        stagePrompts[k] = {
          enabled: entry.enabled === true,
          text: cleaned,
        };
      } else if (entry.enabled !== undefined) {
        stagePrompts[k] = {
          enabled: entry.enabled,
          text: '',
        };
      }
    }
  }

  let compatibility = { requiresPlanFileTools: false, authoredModels: [] };
  if (raw.compatibility !== undefined) {
    if (!isPlainObject(raw.compatibility)) {
      throw new Error('配置参数错误');
    }
    validateStrictObjectKeys(raw.compatibility);
    if (
      raw.compatibility.requiresPlanFileTools !== undefined &&
      typeof raw.compatibility.requiresPlanFileTools !== 'boolean'
    ) {
      throw new Error('配置参数错误');
    }
    if (raw.compatibility.authoredModels !== undefined && !Array.isArray(raw.compatibility.authoredModels)) {
      throw new Error('配置参数错误');
    }
    const cleanModels = [];
    const seenModels = new Set();
    for (const item of raw.compatibility.authoredModels || []) {
      const m = sanitizeSingleLineStrict(item, 120);
      if (!m) continue;
      const lower = m.toLowerCase();
      if (seenModels.has(lower)) continue;
      seenModels.add(lower);
      cleanModels.push(m);
      if (cleanModels.length > MAX_SCENARIO_AUTHORED_MODELS) {
        throw new Error('配置参数错误');
      }
    }
    compatibility = {
      requiresPlanFileTools: Boolean(raw.compatibility.requiresPlanFileTools),
      authoredModels: cleanModels,
    };
  }

  return {
    id: rawId || makeBrowserSafeId(),
    name,
    enabled,
    matchMode,
    keywords,
    whenToUse,
    routingOverride,
    stagePrompts,
    compatibility,
  };
}

export function parseScenarioPresetsImportJson(rawText, { mode = 'merge', existing = [] } = {}) {
  const parsed = extractCandidateJsonObject(rawText);
  if (!isPlainObject(parsed) || parsed.format !== SCENARIO_PRESETS_EXPORT_FORMAT) {
    throw new Error('配置参数错误');
  }
  if (!Array.isArray(parsed.presets) || parsed.presets.length === 0) {
    throw new Error('配置参数错误');
  }
  if (parsed.presets.length > MAX_SCENARIO_PRESETS) {
    throw new Error(`At most ${MAX_SCENARIO_PRESETS} scenario presets are supported.`);
  }

  const incomingIds = new Set();
  const validatedIncoming = [];
  for (const item of parsed.presets) {
    const valid = validateStrictScenarioPresetInput(item, { requireId: false });
    if (incomingIds.has(valid.id)) {
      throw new Error(`Duplicate scenario preset ID: ${valid.id}.`);
    }
    incomingIds.add(valid.id);
    validatedIncoming.push(valid);
  }

  const baseList = mode === 'replace' ? [] : normalizeScenarioPresets(existing, []);
  const byId = new Map(baseList.map((p, idx) => [p.id, idx]));
  const nextList = baseList.map((p) => ({
    ...p,
    keywords: [...p.keywords],
    routingOverride: normalizeRoutingOverride(p.routingOverride),
    stagePrompts: normalizeStagePrompts(p.stagePrompts),
    compatibility: normalizeCompatibility(p.compatibility),
  }));

  let addedCount = 0;
  let updatedCount = 0;
  for (const preset of validatedIncoming) {
    if (byId.has(preset.id)) {
      nextList[byId.get(preset.id)] = preset;
      updatedCount++;
    } else {
      if (nextList.length >= MAX_SCENARIO_PRESETS) {
        throw new Error(`At most ${MAX_SCENARIO_PRESETS} scenario presets are supported.`);
      }
      byId.set(preset.id, nextList.length);
      nextList.push(preset);
      addedCount++;
    }
  }

  const conflict = findScenarioPresetKeywordConflict(nextList);
  if (conflict) {
    throw new Error(formatScenarioKeywordConflictError(conflict));
  }

  return {
    presets: nextList,
    addedCount,
    updatedCount,
    totalCount: nextList.length,
  };
}

export function doesSlotMatchPreferredModel(slot, pref) {
  if (!slot || !pref) return false;
  const prefPid = String(pref.providerId ?? '').trim();
  const prefModel = String(pref.model ?? '').trim().toLowerCase();
  const prefGroup = String(pref.tokenGroup ?? '').trim().toLowerCase();
  if (!prefPid && !prefModel) return false;
  if (prefPid && String(slot.providerId ?? '').trim() !== prefPid) return false;
  if (prefGroup && String(slot.tokenGroup ?? '').trim().toLowerCase() !== prefGroup) return false;
  if (prefModel) {
    const slotModel = String(slot.effectiveModel ?? slot.model ?? '').trim().toLowerCase();
    if (slotModel !== prefModel) return false;
  }
  return true;
}

export function formatPreferredModelLabel(pref) {
  if (!pref) return '';
  const pid = String(pref.providerId ?? '').trim();
  const model = String(pref.model ?? '').trim();
  const group = String(pref.tokenGroup ?? '').trim();
  const groupSuffix = group ? ` [${group}]` : '';
  if (pid && model) return `${pid}:${model}${groupSuffix}`;
  return `${model || pid}${groupSuffix}`;
}

function countEligibleConcurrentSlots(slots, { stage = 'plan' } = {}) {
  const list = Array.isArray(slots) ? slots : [];
  const seenPairs = new Set();
  const seenSubProviders = new Set();
  let count = 0;
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    if (stage === 'implement' && s.isHttpOnly) continue;
    const pid = String(s.providerId ?? '').trim();
    const model = String(s.effectiveModel ?? s.model ?? '').trim().toLowerCase();
    const group = String(s.tokenGroup ?? '').trim().toLowerCase();
    const isSubCap1 =
      s.kind === 'subscription' ||
      s.providerKind === 'subscription' ||
      s.concurrencyCap === 1;
    if (isSubCap1 && pid) {
      if (seenSubProviders.has(pid)) continue;
      seenSubProviders.add(pid);
      count++;
      continue;
    }
    const pairKey = `${pid}|${model}|${group}`;
    if (pid && model && seenPairs.has(pairKey)) continue;
    if (pid && model) seenPairs.add(pairKey);
    count++;
  }
  return count;
}

const MULTI_MODEL_INTENT_RE = /(?:多模型|竞优|交叉去重|交叉验证|multi[- ]model|ensemble|cross[- ]verify|cross[- ]dedup)/iu;

export function evaluateScenarioPresetCompatibility(preset, routingContext = null) {
  const norm = normalizeScenarioPreset(preset);
  const rc = isPlainObject(routingContext) ? routingContext : {};
  const planSlots = Array.isArray(rc.planSlots) ? rc.planSlots : [];
  const implSlots = Array.isArray(rc.implementSlots) ? rc.implementSlots : [];
  const globalPlanMode = PLAN_MODE_SET.has(rc.planMode) && rc.planMode !== 'inherit' ? rc.planMode : 'serial';
  const globalImplMode = IMPL_MODE_SET.has(rc.implementMode) && rc.implementMode !== 'inherit' ? rc.implementMode : 'serial';
  const hasRoutingOverride = norm ? hasScenarioRoutingOverride(norm) : false;

  const currentModels = [];
  const seenModels = new Set();
  for (const s of [...planSlots, ...implSlots]) {
    const m = String(s?.effectiveModel ?? s?.model ?? '').trim();
    if (!m) continue;
    const lower = m.toLowerCase();
    if (seenModels.has(lower)) continue;
    seenModels.add(lower);
    currentModels.push(m);
  }

  const missingPlanModels = [];
  const missingImplementModels = [];
  const modeDowngrades = [];
  const reasons = [];

  const reqPlanMode = norm ? norm.routingOverride.planMode : 'inherit';
  const reqImplMode = norm ? norm.routingOverride.implementMode : 'inherit';
  const effectivePlanMode = reqPlanMode !== 'inherit' ? reqPlanMode : globalPlanMode;
  const effectiveImplMode = reqImplMode !== 'inherit' ? reqImplMode : globalImplMode;

  const eligiblePlanCount = countEligibleConcurrentSlots(planSlots, { stage: 'plan' });
  const eligibleImplCount = countEligibleConcurrentSlots(implSlots, { stage: 'implement' });

  if (norm) {
    for (const pref of norm.routingOverride.preferredPlanModels) {
      if (!planSlots.some((s) => doesSlotMatchPreferredModel(s, pref))) {
        const label = formatPreferredModelLabel(pref);
        missingPlanModels.push(label);
        reasons.push(`Stage 2 preferred model "${label}" is not active in queue (will auto-fallback).`);
      }
    }
    for (const pref of norm.routingOverride.preferredImplementModels) {
      if (!implSlots.some((s) => doesSlotMatchPreferredModel(s, pref))) {
        const label = formatPreferredModelLabel(pref);
        missingImplementModels.push(label);
        reasons.push(`Stage 3 preferred model "${label}" is not active in queue (will auto-fallback).`);
      }
    }

    if (effectivePlanMode !== 'serial' && eligiblePlanCount < 2) {
      modeDowngrades.push({ stage: 'plan', requested: effectivePlanMode, effective: 'serial' });
      reasons.push(`Stage 2 mode "${effectivePlanMode}" needs >=2 eligible active slots; will fall back to serial.`);
    }
    if (effectiveImplMode === 'parallel' && eligibleImplCount < 2) {
      modeDowngrades.push({ stage: 'implement', requested: effectiveImplMode, effective: 'serial' });
      reasons.push('Stage 3 mode "parallel" needs >=2 eligible non-HTTP active slots; will fall back to serial.');
    }
  }

  const httpOnlyPlanWarning = Boolean(
    norm?.compatibility?.requiresPlanFileTools && planSlots.some((s) => Boolean(s?.isHttpOnly)),
  );
  if (httpOnlyPlanWarning) {
    reasons.push('Preset assumes Stage 2 can read local files, but an active Stage 2 slot is HTTP-only.');
  }

  let raceContractInfo = false;
  if (norm && effectivePlanMode === 'race') {
    const promptBlob = [
      norm.whenToUse || '',
      norm.stagePrompts?.overall?.text || '',
      norm.stagePrompts?.plan?.text || '',
    ].join('\n');
    if (MULTI_MODEL_INTENT_RE.test(promptBlob)) {
      raceContractInfo = true;
      reasons.push('Preset expects multi-model synthesis/cross-dedup, but effective Stage 2 mode is "race" (single winner only).');
    }
  }

  const authoredModels = norm?.compatibility?.authoredModels || [];
  let modelDrift = false;
  if (authoredModels.length > 0 && currentModels.length > 0) {
    const authoredSet = new Set(authoredModels.map((m) => m.toLowerCase()));
    const currentSet = new Set(currentModels.map((m) => m.toLowerCase()));
    if (authoredSet.size !== currentSet.size || [...authoredSet].some((m) => !currentSet.has(m))) {
      modelDrift = true;
      reasons.push(`Active models differ from authored models (${authoredModels.join(', ')}).`);
    }
  }

  const httpWarnIsSeverityWarn = httpOnlyPlanWarning && effectivePlanMode !== 'serial';
  const hasWarn =
    missingPlanModels.length > 0 ||
    missingImplementModels.length > 0 ||
    modeDowngrades.length > 0 ||
    httpWarnIsSeverityWarn;
  const hasInfo = httpOnlyPlanWarning || modelDrift || raceContractInfo;

  return {
    status: hasWarn ? 'warn' : hasInfo ? 'info' : 'ok',
    hasRoutingOverride,
    effectivePlanMode,
    effectiveImplMode,
    missingPlanModels,
    missingImplementModels,
    modeDowngrades,
    httpOnlyPlanWarning,
    raceContractInfo,
    modelDrift,
    authoredModels,
    currentModels,
    reasons,
  };
}

function calibratePreferredModelsList(prefs, activeSlots) {
  const list = Array.isArray(prefs) ? prefs : [];
  const slots = Array.isArray(activeSlots) ? activeSlots : [];
  const next = [];
  for (const pref of list) {
    if (slots.some((s) => doesSlotMatchPreferredModel(s, pref))) {
      next.push(pref);
      continue;
    }
    const prefPid = String(pref?.providerId ?? '').trim();
    const prefModel = String(pref?.model ?? '').trim().toLowerCase();
    const prefGroup = String(pref?.tokenGroup ?? '').trim().toLowerCase();

    let match = null;
    if (prefModel) {
      const modelMatches = slots.filter(
        (s) => String(s?.effectiveModel ?? s?.model ?? '').trim().toLowerCase() === prefModel,
      );
      if (modelMatches.length > 0) {
        match =
          modelMatches.find(
            (s) =>
              prefPid &&
              String(s?.providerId ?? '').trim() === prefPid &&
              (!prefGroup || String(s?.tokenGroup ?? '').trim().toLowerCase() === prefGroup),
          ) ||
          modelMatches.find((s) => prefPid && String(s?.providerId ?? '').trim() === prefPid) ||
          modelMatches[0];
      }
    }
    if (!match && prefPid) {
      const provMatches = slots.filter(
        (s) =>
          String(s?.providerId ?? '').trim() === prefPid &&
          (!prefGroup || String(s?.tokenGroup ?? '').trim().toLowerCase() === prefGroup),
      );
      if (provMatches.length === 1) {
        match = provMatches[0];
      }
    }
    if (match) {
      const mapped = {
        providerId: String(match.providerId ?? '').trim(),
        model: String(match.effectiveModel ?? match.model ?? '').trim(),
      };
      const matchGroup = String(match.tokenGroup ?? '').trim().toLowerCase();
      if (matchGroup) mapped.tokenGroup = matchGroup;
      next.push(mapped);
    }
  }
  return normalizePreferredModelsList(next);
}

export function calibrateScenarioPreset(preset, routingContext = null) {
  const norm = normalizeScenarioPreset(preset);
  if (!norm) {
    return {
      preset: null,
      changed: false,
      changes: [],
      compatBefore: null,
      compatAfter: null,
    };
  }
  const compatBefore = evaluateScenarioPresetCompatibility(norm, routingContext);
  const rc = isPlainObject(routingContext) ? routingContext : {};
  const planSlots = Array.isArray(rc.planSlots) ? rc.planSlots : [];
  const implSlots = Array.isArray(rc.implementSlots) ? rc.implementSlots : [];

  const eligiblePlanCount = countEligibleConcurrentSlots(planSlots, { stage: 'plan' });
  const eligibleImplCount = countEligibleConcurrentSlots(implSlots, { stage: 'implement' });
  const nextRoutingOverride = {
    planMode:
      norm.routingOverride.planMode !== 'inherit' &&
      norm.routingOverride.planMode !== 'serial' &&
      eligiblePlanCount < 2
        ? 'serial'
        : norm.routingOverride.planMode,
    implementMode:
      norm.routingOverride.implementMode === 'parallel' && eligibleImplCount < 2
        ? 'serial'
        : norm.routingOverride.implementMode,
    preferredPlanModels: calibratePreferredModelsList(norm.routingOverride.preferredPlanModels, planSlots),
    preferredImplementModels: calibratePreferredModelsList(norm.routingOverride.preferredImplementModels, implSlots),
    mismatchPolicy: norm.routingOverride.mismatchPolicy,
  };

  const nextAuthoredModels =
    norm.compatibility.authoredModels.length > 0
      ? !compatBefore.modelDrift &&
        norm.compatibility.authoredModels.length <= MAX_SCENARIO_AUTHORED_MODELS
        ? [...norm.compatibility.authoredModels]
        : compatBefore.currentModels.length > 0 &&
            compatBefore.currentModels.length <= MAX_SCENARIO_AUTHORED_MODELS
          ? [...compatBefore.currentModels]
          : []
      : [];

  // Preserve requiresPlanFileTools truthfully instead of silently clearing it to hide warnings.
  const nextCompatibility = {
    requiresPlanFileTools: Boolean(norm.compatibility.requiresPlanFileTools),
    authoredModels: nextAuthoredModels,
  };

  const calibrated = normalizeScenarioPreset(
    {
      ...norm,
      routingOverride: nextRoutingOverride,
      compatibility: nextCompatibility,
    },
    { fallbackId: norm.id },
  );
  const compatAfter = evaluateScenarioPresetCompatibility(calibrated, routingContext);

  const changes = [];
  if (
    JSON.stringify(norm.routingOverride.preferredPlanModels) !==
    JSON.stringify(calibrated.routingOverride.preferredPlanModels)
  ) {
    changes.push('preferredPlanModels');
  }
  if (
    JSON.stringify(norm.routingOverride.preferredImplementModels) !==
    JSON.stringify(calibrated.routingOverride.preferredImplementModels)
  ) {
    changes.push('preferredImplementModels');
  }
  if (norm.routingOverride.planMode !== calibrated.routingOverride.planMode) {
    changes.push('planMode');
  }
  if (norm.routingOverride.implementMode !== calibrated.routingOverride.implementMode) {
    changes.push('implementMode');
  }
  if (norm.compatibility.requiresPlanFileTools !== calibrated.compatibility.requiresPlanFileTools) {
    changes.push('requiresPlanFileTools');
  }
  if (
    JSON.stringify(norm.compatibility.authoredModels) !==
    JSON.stringify(calibrated.compatibility.authoredModels)
  ) {
    changes.push('authoredModels');
  }

  return {
    preset: calibrated,
    changed: changes.length > 0,
    changes,
    compatBefore,
    compatAfter,
  };
}

export function calibrateScenarioPresetsList(presets, routingContext = null) {
  const list = normalizeScenarioPresets(presets, []);
  const nextList = [];
  const calibratedIds = [];
  for (const preset of list) {
    const res = calibrateScenarioPreset(preset, routingContext);
    if (res.preset && res.changed) {
      nextList.push(res.preset);
      calibratedIds.push(res.preset.id);
    } else {
      nextList.push(preset);
    }
  }
  return {
    presets: nextList,
    calibratedIds,
    calibratedCount: calibratedIds.length,
    changed: calibratedIds.length > 0,
  };
}
