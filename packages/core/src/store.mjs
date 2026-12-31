/**
 * Platform-agnostic atomic dual-file persistence engine for Model_Scheduler.
 * Platform adapters instantiate `createStoreModule(profile)` with their built-in provider,
 * backup format, data-dir resolver, and optional config/routing extensions.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { compareSemver, isHostAbsoluteCliPath, validateConfiguredCliPath } from './cli-manager.mjs';
import {
  normalizeColabFallbackPolicy,
  validateColabFallbackPolicy,
} from './colab-ops.mjs';
import {
  normalizeProviderQuotaOrder,
  normalizeQuotaCardOrder,
  validateProviderQuotaOrder,
  validateQuotaCardOrder,
} from './shared/quota-card-order.mjs';
import {
  DEFAULT_FALLBACK_LANGUAGE,
  HOST_LANGUAGE_PREF,
  SUPPORTED_LANGUAGES,
  VALID_LANGUAGE_PREF_SET,
  VALID_UI_LANGUAGE_PREFS,
  parseLocaleTag,
  resolveUiLanguageFromLocale,
} from './shared/locale.mjs';
import {
  DEFAULT_LOG_LEVEL,
  DEFAULT_LOG_RETENTION_HOURS,
  MAX_LOG_RETENTION_HOURS,
  MIN_LOG_RETENTION_HOURS,
  VALID_LOG_LEVELS,
  isHostAbsoluteDir,
  isValidLogDir,
  normalizeLoggingConfig,
} from './logger.mjs';
import {
  isPackyCodeProvider,
  isPackyConsoleUrl,
  isUnifiedPackyProvider,
  normalizePackyGroupList,
  PACKYCODE_CONSOLE_URL,
  resolvePackyGroupWireApi,
} from './packycode.mjs';
import { findProviderTemplate, resolveTemplateDefaultBaseUrl } from './provider-templates.mjs';
import { containsSecretFragment, expandSecretVariants, maskKey, safeShortMessage } from './redactor.mjs';
import {
  createDefaultStagePrompts,
  normalizeStagePrompts,
  validateStagePromptsPatch,
} from './stage-prompts.mjs';
import {
  normalizeScenarioPresets,
  validateScenarioPresetsList,
} from './scenario-presets.mjs';
import {
  createDefaultTriggers,
  DEFAULT_TRIGGER_ID,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_TRIGGER_COUNT,
  measureSkillDescriptionLength as coreMeasureSkillDescriptionLength,
  normalizeTriggers,
  validateTriggerPhrase,
} from './triggers-core.mjs';
import { parseGithubRepo } from './github-repo.mjs';
import {
  backfillTokenStatsFromRuns,
  buildWorkflowTokenEvent,
  clearTokenStatsRange,
  createEmptyTokenStats,
  mergeTokenStatsStores,
  normalizeTokenStatsStore,
  pruneTokenStats,
  queryTokenStats,
} from './token-stats.mjs';

export const KEY_OUTCOME_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_KEY_OUTCOME_EVENTS = 500;

/**
 * Pure helper computing rolling 24-hour key outcome counts without mutating `item`.
 */
export function computeKeyOutcomeCounts(item, now = Date.now()) {
  const minTs = now - KEY_OUTCOME_WINDOW_MS;
  const maxTs = now + 60_000;
  if (Array.isArray(item?.outcomeEvents)) {
    const recentEvents = [];
    let successCount = 0;
    let failCount = 0;
    for (const ev of item.outcomeEvents) {
      if (!ev || typeof ev !== 'object') continue;
      if (!Number.isFinite(ev.ts) || ev.ts < minTs || ev.ts > maxTs) continue;
      recentEvents.push({ ts: ev.ts, ok: Boolean(ev.ok) });
      if (ev.ok === true) successCount++;
      else failCount++;
    }
    return {
      successCount,
      failCount,
      recentEvents,
      prunedCount: item.outcomeEvents.length - recentEvents.length,
    };
  }
  const lastMs = item?.lastCheckedAt ? Date.parse(item.lastCheckedAt) : NaN;
  const rawOk = Math.max(0, Number(item?.successCount) || 0);
  const rawFail = Math.max(0, Number(item?.failCount) || 0);
  if (Number.isFinite(lastMs) && lastMs >= minTs && lastMs <= maxTs) {
    return {
      successCount: rawOk,
      failCount: rawFail,
      recentEvents: null,
      legacyExpired: false,
    };
  }
  return {
    successCount: 0,
    failCount: 0,
    recentEvents: null,
    legacyExpired: rawOk > 0 || rawFail > 0,
  };
}

export const CONFIG_SCHEMA_VERSION = 2;
// BACKUP_FORMAT is provided per-adapter via createStoreModule(profile).
export {
  DEFAULT_FALLBACK_LANGUAGE,
  HOST_LANGUAGE_PREF,
  SUPPORTED_LANGUAGES,
  VALID_UI_LANGUAGE_PREFS,
  parseLocaleTag,
  resolveUiLanguageFromLocale,
};
export const VALID_HOST_SURFACES = new Set(['app', 'cli', 'ide', 'desktop', 'web', 'headless', 'sdk']);

const VALID_LANGUAGES = VALID_LANGUAGE_PREF_SET;
const LEGACY_UI_LANGUAGE_SOURCES = new Set(['pending', 'auto_browser', 'auto', 'user']);
const MAX_RUN_HISTORY = 40;

function mergeRunRecords(diskRuns = [], memoryRuns = []) {
  const byId = new Map();
  let anonIdx = 0;
  for (const item of [...diskRuns, ...memoryRuns]) {
    if (!item || typeof item !== 'object') continue;
    const key = typeof item.id === 'string' && item.id ? item.id : `__anon_${anonIdx++}`;
    const prev = byId.get(key);
    if (!prev) {
      byId.set(key, item);
      continue;
    }
    const prevTs = Date.parse(prev.completedAt || prev.startedAt || '') || 0;
    const nextTs = Date.parse(item.completedAt || item.startedAt || '') || 0;
    if (nextTs >= prevTs) {
      byId.set(key, item);
    }
  }
  return [...byId.values()]
    .sort((a, b) => {
      const ta = Date.parse(a.startedAt || a.completedAt || '') || 0;
      const tb = Date.parse(b.startedAt || b.completedAt || '') || 0;
      return ta - tb;
    })
    .slice(-MAX_RUN_HISTORY);
}
const IN_PROCESS_LOCK_QUEUES = new Map();
const LOCK_HEARTBEAT_MIN_MS = 10;
const LOCK_HEARTBEAT_MAX_MS = 1000;

function parseLockOwnerPid(rawToken) {
  const match = /^(\d+):(\d+):(\S+)$/u.exec(String(rawToken ?? '').trim());
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function isLocalPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    // EPERM means the process exists but is owned by another user (or PID 1).
    return true;
  }
}

const VALID_WIRE_APIS = new Set(['chat', 'responses', 'anthropic', 'gemini']);
const VALID_CLIS = new Set(['agy', 'codex', 'claude', 'opencode', 'dsh', 'pi']);
const VALID_CLI_PATH_IDS = new Set(['agy', 'codex', 'claude', 'opencode', 'dsh', 'pi', 'colab']);
const VALID_COLAB_AUTH_MODES = new Set(['oauth2', 'adc']);
const MAX_COLAB_LOW_BALANCE_THRESHOLD = 100000;
const MAX_COLAB_IDLE_MINUTES = 1440;
const MAX_COLAB_PRESETS = 20;
export const DEFAULT_COLAB_DRIVE_FOLDER_NAME = 'Model_Scheduler_Colab_Outputs';
export const COLAB_PRESETS_EXPORT_FORMAT = 'model-scheduler-colab-presets-v1';
export const MAX_COLAB_FALLBACK_TIERS = 6;
export const VALID_COLAB_ACCELERATORS = new Set(['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1']);
export const COLAB_HIGH_MEM_SET = new Set(['CPU', 'T4', 'A100']);
export const VALID_COLAB_LIFECYCLES = new Set(['persistent', 'ephemeral']);
export const VALID_COLAB_OUTPUT_MODES = new Set(['drive_resumable', 'local_download', 'keep_remote']);
const COLAB_SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/u;
const COLAB_DRIVE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/u;
const COLAB_QUOTA_PROJECT_RE = /^[a-z][a-z0-9-]{4,29}$/u;
const COLAB_PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const VALID_PROVIDER_CLIS = new Set(['auto', 'agy', 'codex', 'claude', 'opencode', 'dsh', 'pi']);
const VALID_SLOT_RUNNERS = new Set(['auto', 'http', 'codex', 'claude', 'dsh', 'opencode', 'pi']);
export const VALID_SLOT_EFFORTS = Object.freeze(['', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
const VALID_SLOT_EFFORT_SET = new Set(VALID_SLOT_EFFORTS);
export const VALID_PLAN_MODES = Object.freeze(['serial', 'parallel', 'race', 'ensemble']);
export const VALID_IMPLEMENT_MODES = Object.freeze(['serial', 'parallel']);
export const MIN_MAX_PARALLEL = 2;
export const MAX_MAX_PARALLEL = 4;
const VALID_PLAN_MODE_SET = new Set(VALID_PLAN_MODES);
const VALID_IMPLEMENT_MODE_SET = new Set(VALID_IMPLEMENT_MODES);
const VALID_AGY_EXEC_MODES = new Set(['auto', 'accept-edits']);
const SEMVER_EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const MAX_KEYS_PER_PROVIDER = 200;
const MAX_COOLDOWN_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PROVIDER_MODEL_GROUPS = 50;
const VALID_KEY_GROUP_SOURCES = new Set(['', 'api', 'console', 'inferred', 'manual']);

function sanitizeModelId(raw) {
  return String(raw ?? '').replace(/[\r\n\u0000-\u001F\u007F]+/gu, '').trim();
}

function sanitizeGroupModelsMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [rawGroup, val] of Object.entries(raw)) {
    if (count >= MAX_PROVIDER_MODEL_GROUPS) break;
    const grp = String(rawGroup ?? '').trim().toLowerCase().slice(0, 40);
    if (!grp || isForbiddenKey(grp) || !val || typeof val !== 'object' || Array.isArray(val)) continue;
    const fetchedModels = Array.isArray(val.fetchedModels)
      ? [...new Set(val.fetchedModels.map(sanitizeModelId).filter(Boolean))]
      : [];
    const selectedModels = Array.isArray(val.selectedModels)
      ? [...new Set(val.selectedModels.map(sanitizeModelId).filter(Boolean))]
      : [];
    out[grp] = { fetchedModels, selectedModels };
    count++;
  }
  return out;
}

function sanitizeKeyTokenGroup(raw) {
  return String(raw ?? '').trim().toLowerCase().slice(0, 40);
}

function sanitizeKeyTokenGroups(raw, fallbackSingle = '') {
  const fromRaw = normalizePackyGroupList(raw);
  if (fromRaw.length > 0) return fromRaw;
  return normalizePackyGroupList(fallbackSingle);
}

function sanitizeKeyGroupSource(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return VALID_KEY_GROUP_SOURCES.has(s) ? s : '';
}

function sanitizeKeyAutoGroups(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((g) => String(g ?? '').trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, 12);
}

function sanitizeKeyExpiresAt(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function normalizePlanMode(raw, fallback = 'serial') {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_PLAN_MODE_SET.has(val) ? val : fallback;
}

export function normalizeImplementMode(raw, fallback = 'serial') {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_IMPLEMENT_MODE_SET.has(val) ? val : fallback;
}

function toFiniteNumericInput(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return NaN;
  if (typeof raw === 'string' && !raw.trim()) return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

export function normalizeMaxParallel(raw, fallback = 2) {
  const n = toFiniteNumericInput(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_MAX_PARALLEL, Math.max(MIN_MAX_PARALLEL, Math.round(n)));
}

export function normalizeColabDriveDirectUpload(
  raw,
  fallback = {
    enabled: false,
    quotaProject: '',
    folderId: '',
    folderName: DEFAULT_COLAB_DRIVE_FOLDER_NAME,
  },
) {
  const baseFolderName = String(fallback?.folderName || DEFAULT_COLAB_DRIVE_FOLDER_NAME)
    .replace(/[\0-\x1f\x7f]/gu, '')
    .trim()
    .slice(0, 100) || DEFAULT_COLAB_DRIVE_FOLDER_NAME;
  const base = {
    enabled: Boolean(fallback?.enabled),
    quotaProject:
      typeof fallback?.quotaProject === 'string' && COLAB_QUOTA_PROJECT_RE.test(fallback.quotaProject.trim())
        ? fallback.quotaProject.trim()
        : '',
    folderId:
      typeof fallback?.folderId === 'string' && COLAB_DRIVE_ID_RE.test(fallback.folderId.trim())
        ? fallback.folderId.trim()
        : '',
    folderName: baseFolderName,
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled;
  let quotaProject = base.quotaProject;
  if (raw.quotaProject !== undefined && typeof raw.quotaProject === 'string') {
    const qp = raw.quotaProject.trim();
    quotaProject = qp && COLAB_QUOTA_PROJECT_RE.test(qp) ? qp : '';
  }
  let folderId = base.folderId;
  if (raw.folderId !== undefined && typeof raw.folderId === 'string') {
    const fid = raw.folderId.trim();
    folderId = fid && COLAB_DRIVE_ID_RE.test(fid) ? fid : '';
  }
  let folderName = base.folderName;
  if (raw.folderName !== undefined && typeof raw.folderName === 'string') {
    const cleaned = raw.folderName.replace(/[\0-\x1f\x7f]/gu, '').trim().slice(0, 100);
    folderName = cleaned || DEFAULT_COLAB_DRIVE_FOLDER_NAME;
  }
  return { enabled, quotaProject, folderId, folderName };
}

function isSafeRelativeLocalOutputDir(rawDir) {
  const s = String(rawDir ?? '').trim();
  if (!s) return true;
  if (s.length > 240) return false;
  if (/[\0\r\n]/u.test(s)) return false;
  if (s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:/u.test(s)) return false;
  const segs = s.replace(/\\/gu, '/').split('/');
  return !segs.some((seg) => seg === '..');
}

export function normalizeColabFallbackChain(raw, primary = null) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  if (primary && typeof primary === 'object' && primary.accelerator) {
    const pAcc = String(primary.accelerator).trim().toUpperCase();
    const pHigh = COLAB_HIGH_MEM_SET.has(pAcc) ? Boolean(primary.highMem) : false;
    if (VALID_COLAB_ACCELERATORS.has(pAcc)) seen.add(`${pAcc}:${pHigh ? '1' : '0'}`);
  }
  const out = [];
  for (const item of raw) {
    if (out.length >= MAX_COLAB_FALLBACK_TIERS) break;
    let rawAcc = '';
    let rawHigh = false;
    if (typeof item === 'string') {
      rawAcc = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      rawAcc = item.accelerator;
      rawHigh = Boolean(item.highMem);
    } else {
      continue;
    }
    const acc = String(rawAcc ?? '').trim().toUpperCase();
    if (!VALID_COLAB_ACCELERATORS.has(acc)) continue;
    const highMem = COLAB_HIGH_MEM_SET.has(acc) ? rawHigh : false;
    const key = `${acc}:${highMem ? '1' : '0'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ accelerator: acc, highMem });
  }
  return out;
}

function validateColabPresetItem(p, { requireValidFields = true } = {}) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    throw new Error('Invalid Colab preset entry.');
  }
  if (requireValidFields) {
    if (typeof p.name !== 'string' || !p.name.trim() || p.name.trim().length > 80) {
      throw new Error('Colab preset name is required (max 80 chars).');
    }
  }
  if (containsSecretFragment(p.name) || containsSecretFragment(p.taskPrompt)) {
    throw new Error('Colab preset must not contain credentials or tokens.');
  }
  if (p.keywords !== undefined) {
    if (!Array.isArray(p.keywords)) throw new Error('Colab preset keywords must be an array.');
    if (p.keywords.some((kw) => typeof kw !== 'string' || containsSecretFragment(kw))) {
      throw new Error('Colab preset keywords must not contain credentials or tokens.');
    }
  }
  if (p.accelerator !== undefined && !VALID_COLAB_ACCELERATORS.has(String(p.accelerator).trim().toUpperCase())) {
    throw new Error(`Invalid Colab accelerator: ${String(p.accelerator)}`);
  }
  if (p.highMem !== undefined && typeof p.highMem !== 'boolean') {
    throw new Error('Invalid Colab highMem flag.');
  }
  if (p.lifecycle !== undefined && !VALID_COLAB_LIFECYCLES.has(String(p.lifecycle).trim().toLowerCase())) {
    throw new Error('Invalid Colab lifecycle.');
  }
  if (p.outputMode !== undefined && !VALID_COLAB_OUTPUT_MODES.has(String(p.outputMode).trim().toLowerCase())) {
    throw new Error('Invalid Colab outputMode.');
  }
  if (p.confirmBeforeStart !== undefined && typeof p.confirmBeforeStart !== 'boolean') {
    throw new Error('Invalid Colab confirmBeforeStart flag.');
  }
  if (p.autoFallback !== undefined && typeof p.autoFallback !== 'boolean') {
    throw new Error('Invalid Colab autoFallback flag.');
  }
  if (p.fallbackChain !== undefined) {
    if (!Array.isArray(p.fallbackChain) || p.fallbackChain.length > MAX_COLAB_FALLBACK_TIERS) {
      throw new Error(`Invalid Colab fallbackChain (max ${MAX_COLAB_FALLBACK_TIERS}).`);
    }
    for (const tier of p.fallbackChain) {
      if (typeof tier === 'string') {
        if (!VALID_COLAB_ACCELERATORS.has(tier.trim().toUpperCase())) {
          throw new Error(`Invalid fallback accelerator: ${tier}`);
        }
      } else if (tier && typeof tier === 'object' && !Array.isArray(tier)) {
        if (!VALID_COLAB_ACCELERATORS.has(String(tier.accelerator ?? '').trim().toUpperCase())) {
          throw new Error(`Invalid fallback accelerator: ${String(tier.accelerator)}`);
        }
        if (tier.highMem !== undefined && typeof tier.highMem !== 'boolean') {
          throw new Error('Invalid fallback highMem flag.');
        }
      } else {
        throw new Error('Invalid fallback tier entry.');
      }
    }
  }
  if (p.fallbackPolicy !== undefined) {
    validateColabFallbackPolicy(p.fallbackPolicy);
  }
  if (p.confirmSavePathBeforeRun !== undefined && typeof p.confirmSavePathBeforeRun !== 'boolean') {
    throw new Error('Invalid Colab confirmSavePathBeforeRun flag.');
  }
  if (p.autoSaveEveryRound !== undefined && typeof p.autoSaveEveryRound !== 'boolean') {
    throw new Error('Invalid Colab autoSaveEveryRound flag.');
  }
  if (p.localOutputDir !== undefined && (typeof p.localOutputDir !== 'string' || !isSafeRelativeLocalOutputDir(p.localOutputDir))) {
    throw new Error('Local output directory must be a safe relative path.');
  }
  if (p.sessionName && !COLAB_SESSION_NAME_RE.test(String(p.sessionName).trim())) {
    throw new Error('Invalid Colab preset session name.');
  }
  if (p.driveFolderId && !COLAB_DRIVE_ID_RE.test(String(p.driveFolderId).trim())) {
    throw new Error('Invalid Google Drive folder ID in preset.');
  }
}

function findDuplicateColabPresetId(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  for (const p of list) {
    const id = String(p?.id ?? '').trim();
    if (!id) continue;
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return null;
}

export function findColabPresetKeywordConflict(presets) {
  if (!Array.isArray(presets) || presets.length < 2) return null;
  const entries = presets.map((p) => {
    const rawKeywords = Array.isArray(p?.keywords)
      ? p.keywords
      : typeof p?.keywords === 'string'
        ? p.keywords.split(/[,，\n]/u)
        : [];
    const keywords = [];
    for (const kw of rawKeywords) {
      const cleaned = String(kw ?? '').replace(/[\0-\x1f\x7f]/gu, '').trim();
      if (!cleaned) continue;
      keywords.push({ raw: cleaned, lower: cleaned.toLowerCase() });
    }
    return {
      label: String(p?.name ?? '').trim() || String(p?.id ?? '').trim() || 'preset',
      keywords,
    };
  });

  // Pass 1: exact duplicate across different presets (case-insensitive)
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

  // Pass 2: cross-preset substring overlap (same-preset overlap is allowed)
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

function formatColabPresetConflictError(conflict) {
  if (conflict.type === 'exact') {
    return `Colab preset keyword conflict: "${conflict.keyword}" is used by both "${conflict.presetA}" and "${conflict.presetB}".`;
  }
  return `Colab preset keyword overlap: "${conflict.keywordA}" (${conflict.presetA}) conflicts with "${conflict.keywordB}" (${conflict.presetB}).`;
}

export function normalizeColabPresets(raw, fallback = []) {
  if (!Array.isArray(raw)) {
    return Array.isArray(fallback) ? structuredClone(fallback) : [];
  }
  const seenIds = new Set();
  const out = [];
  for (const item of raw) {
    if (out.length >= MAX_COLAB_PRESETS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawName = String(item.name ?? '').replace(/[\0-\x1f\x7f]/gu, '').trim().slice(0, 80);
    if (!rawName || containsSecretFragment(rawName)) continue;
    const rawId = String(item.id ?? '').trim();
    const baseId = COLAB_PRESET_ID_RE.test(rawId) ? rawId : `preset-${randomUUID().slice(0, 8)}`;
    let id = baseId;
    while (seenIds.has(id)) {
      id = `preset-${randomUUID().slice(0, 8)}`;
    }
    seenIds.add(id);

    const kwList = [];
    const rawKeywords = Array.isArray(item.keywords)
      ? item.keywords
      : typeof item.keywords === 'string'
        ? item.keywords.split(/[,，\n]/u)
        : [];
    const seenKw = new Set();
    for (const kw of rawKeywords) {
      const cleaned = String(kw ?? '').replace(/[\0-\x1f\x7f]/gu, '').trim().slice(0, 60);
      if (!cleaned || containsSecretFragment(cleaned)) continue;
      const lower = cleaned.toLowerCase();
      if (seenKw.has(lower)) continue;
      seenKw.add(lower);
      kwList.push(cleaned);
      if (kwList.length >= 12) break;
    }

    const rawAcc = String(item.accelerator ?? 'CPU').trim().toUpperCase();
    const accelerator = VALID_COLAB_ACCELERATORS.has(rawAcc) ? rawAcc : 'CPU';
    const highMem = COLAB_HIGH_MEM_SET.has(accelerator) ? Boolean(item.highMem) : false;
    const rawLife = String(item.lifecycle ?? 'persistent').trim().toLowerCase();
    const lifecycle = VALID_COLAB_LIFECYCLES.has(rawLife) ? rawLife : 'persistent';
    const rawSession = String(item.sessionName ?? '').trim();
    const sessionName = rawSession && COLAB_SESSION_NAME_RE.test(rawSession) ? rawSession : '';
    const rawOutput = String(item.outputMode ?? 'drive_resumable').trim().toLowerCase();
    const outputMode = VALID_COLAB_OUTPUT_MODES.has(rawOutput) ? rawOutput : 'drive_resumable';
    const rawFolderId = String(item.driveFolderId ?? '').trim();
    const driveFolderId = rawFolderId && COLAB_DRIVE_ID_RE.test(rawFolderId) ? rawFolderId : '';
    const rawLocalDir = String(item.localOutputDir ?? '').trim().replace(/\\/gu, '/');
    const localOutputDir = isSafeRelativeLocalOutputDir(rawLocalDir) ? rawLocalDir : '';
    const rawPrompt = String(item.taskPrompt ?? '').replace(/\0/gu, '').trim().slice(0, 1200);
    const taskPrompt = containsSecretFragment(rawPrompt) ? '' : rawPrompt;

    out.push({
      id,
      name: rawName,
      enabled: item.enabled !== false,
      keywords: kwList,
      accelerator,
      highMem,
      autoFallback: Boolean(item.autoFallback),
      fallbackChain: normalizeColabFallbackChain(item.fallbackChain, { accelerator, highMem }),
      fallbackPolicy: normalizeColabFallbackPolicy(item.fallbackPolicy),
      lifecycle,
      sessionName,
      confirmBeforeStart: item.confirmBeforeStart !== false,
      confirmSavePathBeforeRun: item.confirmSavePathBeforeRun !== false,
      autoSaveEveryRound:
        item.autoSaveEveryRound !== undefined
          ? Boolean(item.autoSaveEveryRound)
          : outputMode === 'drive_resumable',
      outputMode,
      driveFolderId,
      localOutputDir,
      taskPrompt,
    });
  }
  return out;
}

export function normalizeColabMonitor(raw, fallback = null) {
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const clampMinutes = (val, def) => {
    const n = toFiniteNumericInput(val);
    if (!Number.isFinite(n)) return def;
    return Math.min(MAX_COLAB_IDLE_MINUTES, Math.max(0, Math.round(n)));
  };
  const base = {
    enabled: Boolean(fb.enabled),
    authMode: fb.authMode === 'adc' ? 'adc' : 'oauth2',
    lowBalanceThreshold:
      typeof fb.lowBalanceThreshold === 'number' && Number.isFinite(fb.lowBalanceThreshold)
        ? Math.round(Math.min(MAX_COLAB_LOW_BALANCE_THRESHOLD, Math.max(0, fb.lowBalanceThreshold)) * 100) / 100
        : 0,
    idleWarnMinutes: clampMinutes(fb.idleWarnMinutes, 15),
    idleAutoStopMinutes: clampMinutes(fb.idleAutoStopMinutes, 0),
    driveDirectUpload: normalizeColabDriveDirectUpload(fb.driveDirectUpload),
    presets: normalizeColabPresets(fb.presets, []),
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled;
  const authMode = VALID_COLAB_AUTH_MODES.has(raw.authMode) ? raw.authMode : base.authMode;
  let lowBalanceThreshold = base.lowBalanceThreshold;
  if (raw.lowBalanceThreshold !== undefined) {
    const n = toFiniteNumericInput(raw.lowBalanceThreshold);
    if (Number.isFinite(n)) {
      lowBalanceThreshold = Math.round(Math.min(MAX_COLAB_LOW_BALANCE_THRESHOLD, Math.max(0, n)) * 100) / 100;
    }
  }
  const idleWarnMinutes =
    raw.idleWarnMinutes !== undefined ? clampMinutes(raw.idleWarnMinutes, base.idleWarnMinutes) : base.idleWarnMinutes;
  const idleAutoStopMinutes =
    raw.idleAutoStopMinutes !== undefined
      ? clampMinutes(raw.idleAutoStopMinutes, base.idleAutoStopMinutes)
      : base.idleAutoStopMinutes;
  const driveDirectUpload =
    raw.driveDirectUpload !== undefined
      ? normalizeColabDriveDirectUpload(raw.driveDirectUpload, base.driveDirectUpload)
      : base.driveDirectUpload;
  const presets = raw.presets !== undefined ? normalizeColabPresets(raw.presets, base.presets) : base.presets;
  return {
    enabled,
    authMode,
    lowBalanceThreshold,
    idleWarnMinutes,
    idleAutoStopMinutes,
    driveDirectUpload,
    presets,
  };
}

export function resolveSlotCooldownModelKey(slot, provider = null) {
  const baseKey =
    String(slot?.quotaGroup ?? '').trim() ||
    String(provider?.quotaGroupOverride ?? '').trim() ||
    String(slot?.model ?? '').trim() ||
    String(provider?.defaultModel ?? '').trim();
  const slotGrp = String(slot?.tokenGroup ?? '').trim().toLowerCase();
  if (slotGrp) return `${slotGrp}:${baseKey}`;
  return baseKey;
}

export function countEligibleStageModels(
  slots,
  providers,
  { mode = 'parallel', preferCliOnly = false } = {},
) {
  if (!Array.isArray(slots) || !providers || typeof providers !== 'object') return 0;
  const dedupePairs = mode === 'race' || mode === 'ensemble';
  const seenPairs = new Set();
  const perProvider = new Map();
  let total = 0;
  for (const slot of slots) {
    if (!slot || typeof slot !== 'object' || slot.enabled === false) continue;
    if (preferCliOnly && slot.runner === 'http') continue;
    const providerId = slot.providerId;
    if (
      typeof providerId !== 'string' ||
      isForbiddenKey(providerId) ||
      !Object.hasOwn(providers, providerId)
    ) {
      continue;
    }
    const provider = providers[providerId];
    if (!provider || typeof provider !== 'object' || provider.enabled === false) continue;
    const isUnifiedPacky = isUnifiedPackyProvider(provider);
    const tpl = String(provider.templateId || '').toLowerCase();
    const legacyGroup = tpl === 'packycode-codex' ? 'codex' : tpl === 'packycode-claude' ? 'cc' : tpl === 'packycode-gemini' ? 'gemini' : '';
    const effGroup = isPackyCodeProvider(provider)
      ? String(slot.tokenGroup || provider.tokenGroup || legacyGroup).trim().toLowerCase()
      : '';
    if (isUnifiedPacky && !effGroup) continue;
    const effectiveWireApi = isUnifiedPacky ? resolvePackyGroupWireApi(effGroup) : provider.wireApi;
    if (preferCliOnly && effectiveWireApi === 'gemini' && provider.kind !== 'subscription' && slot.runner !== 'pi') continue;
    if (provider.kind !== 'subscription' && (slot.runner === 'opencode' || slot.runner === 'agy')) continue;
    if (provider.kind === 'subscription') {
      const subCli =
        provider.cli === 'dsh'
          ? 'dsh'
          : provider.cli === 'opencode'
            ? 'opencode'
            : provider.cli === 'codex'
              ? 'codex'
              : provider.cli === 'pi'
                ? 'pi'
                : 'agy';
      if (slot.runner && slot.runner !== 'auto' && slot.runner !== subCli && !(subCli === 'opencode' && slot.runner === 'http')) {
        continue;
      }
    }
    const effectiveModel = String(slot.model ?? '').trim() || String(provider.defaultModel ?? '').trim();
    if ((slot.runner === 'http' || ((slot.runner === 'codex' || slot.runner === 'pi') && provider.kind !== 'subscription')) && effectiveModel === '') continue;
    if (effectiveWireApi === 'gemini' && provider.kind !== 'subscription' && slot.runner && slot.runner !== 'auto' && slot.runner !== 'http' && slot.runner !== 'pi') continue;
    if (isPackyCodeProvider(provider)) {
      const reqCli = effGroup === 'cc' ? 'claude' : effGroup === 'codex' || effGroup === 'codex-sale' ? 'codex' : '';
      if (reqCli && slot.runner && slot.runner !== 'auto' && slot.runner !== reqCli) continue;
    }
    const cap = provider.kind === 'subscription' ? 1 : 2;
    const used = perProvider.get(providerId) || 0;
    if (used >= cap) continue;
    if (dedupePairs) {
      const pairKey = effGroup
        ? `${providerId}::${effGroup}::${effectiveModel.toLowerCase()}`
        : `${providerId}::${effectiveModel.toLowerCase()}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
    }
    perProvider.set(providerId, used + 1);
    total++;
  }
  return total;
}

export const OFFICIAL_BASE_URLS = Object.freeze({
  agy: '',
  openai: 'https://api.openai.com/v1',
  opencode: 'https://opencode.ai/inference/go/openai/v1',
  deepseek: 'https://api.deepseek.com/v1',
  claude: 'https://api.anthropic.com',
});

export function getEffectiveBaseUrl(provider) {
  if (!provider) return '';
  const custom = String(provider.baseUrl ?? '').trim();
  if (custom) return custom;
  const official =
    typeof provider.id === 'string' &&
    !isForbiddenKey(provider.id) &&
    Object.hasOwn(OFFICIAL_BASE_URLS, provider.id)
      ? OFFICIAL_BASE_URLS[provider.id]
      : '';
  return provider.defaultBaseUrl || official || '';
}

function normalizeCustomBaseUrl(defaultBaseUrl, rawBaseUrl) {
  const trimmed = String(rawBaseUrl ?? '').trim();
  if (!trimmed) return '';
  const official = String(defaultBaseUrl ?? '').trim();
  if (official && trimmed.replace(/\/+$/u, '').toLowerCase() === official.replace(/\/+$/u, '').toLowerCase()) {
    return '';
  }
  return trimmed;
}

function normalizeWireApi(raw, fallback = 'chat') {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_WIRE_APIS.has(val) ? val : fallback;
}

function normalizeCli(raw, fallback = 'auto') {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_PROVIDER_CLIS.has(val) ? val : fallback;
}

function normalizeSlotRunner(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_SLOT_RUNNERS.has(val) ? val : 'auto';
}

function normalizeSlotEffort(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_SLOT_EFFORT_SET.has(val) ? val : '';
}

function slugifyId(name) {
  const slug = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 28);
  return slug || `custom-${randomUUID().slice(0, 6)}`;
}


function assertNotPackyConsoleUrl(rawUrl) {
  if (rawUrl && isPackyConsoleUrl(rawUrl)) {
    throw new Error(
      'https://www.packyapi.ai 是 PackyCode 控制台网页地址，不能作为 API Base URL。请使用 https://cf.api.fan（全球）或 https://slb-v1.api.fan（优化线路）。',
    );
  }
}


const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString']);
const RESERVED_PROVIDER_IDS = new Set(['subscriptions', '__subscriptions__']);

function isForbiddenKey(key) {
  return typeof key !== 'string' || FORBIDDEN_OBJECT_KEYS.has(key) || key in Object.prototype;
}

function ownValue(obj, key) {
  if (!obj || typeof obj !== 'object' || isForbiddenKey(key)) return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function ownProvider(providers, id) {
  return ownValue(providers, id) || null;
}

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'fd00:ec2::254',
  '::ffff:a9fe:a9fe',
  '::ffff:6464:64c8',
  '::ffff:169.254.169.254',
  '::ffff:100.100.100.200',
]);

const CONTROL_OR_WS_RE = /[\s\x00-\x1f\x7f-\x9f]|[^\x21-\x7e]/u;

function sanitizeBalanceUserId(raw) {
  const trimmed = String(raw ?? '').trim().slice(0, 40);
  if (!trimmed || CONTROL_OR_WS_RE.test(trimmed)) return '';
  return trimmed;
}

function parseIpv6Hextets(host) {
  let clean = String(host ?? '').trim().toLowerCase();
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx >= 0) clean = clean.slice(0, zoneIdx);
  if (!clean.includes(':')) return null;

  const ipv4Tail = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(clean);
  if (ipv4Tail) {
    const octs = [ipv4Tail[2], ipv4Tail[3], ipv4Tail[4], ipv4Tail[5]].map(Number);
    if (octs.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octs[0] << 8) | octs[1]).toString(16);
    const lo = ((octs[2] << 8) | octs[3]).toString(16);
    clean = `${ipv4Tail[1]}${hi}:${lo}`;
  }

  const dblIdx = clean.indexOf('::');
  if (dblIdx !== -1 && clean.indexOf('::', dblIdx + 2) !== -1) return null;

  const parseGroups = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/u.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (dblIdx === -1) {
    const groups = parseGroups(clean);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseGroups(clean.slice(0, dblIdx));
  const right = parseGroups(clean.slice(dblIdx + 2));
  if (!left || !right || left.length + right.length >= 8) return null;
  const zeros = new Array(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

export function parseSafeHttpUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return null;
  // Reject ASCII control characters before WHATWG URL parsing (which silently strips \r/\n/\t)
  if (/[\x00-\x1f\x7f]/u.test(trimmed)) return null;
  // Reject explicit non-http(s) schemes (e.g. file:, ftp:, javascript:)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed) && !/^https?:\/\//iu.test(trimmed)) {
    return null;
  }
  const withScheme = /^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Never allow embedded URL credentials (`user:pass@host`) in config.json
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    // Block cloud link-local metadata endpoint SSRF (strip trailing FQDN dots too)
    const normalizedHost = host.replace(/^\[|\]$/gu, '').replace(/\.+$/gu, '');
    if (BLOCKED_METADATA_HOSTS.has(normalizedHost) || BLOCKED_METADATA_HOSTS.has(host)) return null;
    // Block full RFC 3927 IPv4 link-local range (AWS IMDS, ECS 169.254.170.2, EKS 169.254.170.23, etc.)
    if (/^169\.254\.\d+\.\d+$/u.test(normalizedHost)) return null;
    if (normalizedHost.includes(':')) {
      const h = parseIpv6Hextets(normalizedHost);
      if (h) {
        // Block IPv6 link-local fe80::/10
        if ((h[0] & 0xffc0) === 0xfe80) return null;
        const isBlockedPair = (hi, lo) => hi === 0xa9fe || (hi === 0x6464 && lo === 0x64c8);
        const isInvertedBlockedPair = (hi, lo) => hi === 0x5601 || (hi === 0x9b9b && lo === 0x9b37);
        const isIpv4Compatible = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
        const isIpv4Mapped = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
        const isIpv4Translated = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0;
        const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b;
        const isIsatap = (h[4] & 0xfcff) === 0x0000 && h[5] === 0x5efe;
        if ((isIpv4Compatible || isIpv4Mapped || isIpv4Translated || isNat64 || isIsatap) && isBlockedPair(h[6], h[7])) {
          return null;
        }
        const isLocalNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001 && (h[4] & 0xff00) === 0;
        if (
          isLocalNat64 &&
          (isBlockedPair(h[3], ((h[4] & 0xff) << 8) | (h[5] >> 8)) ||
            isBlockedPair(((h[3] & 0xff) << 8) | (h[4] & 0xff), h[5]) ||
            isBlockedPair(((h[4] & 0xff) << 8) | (h[5] >> 8), ((h[5] & 0xff) << 8) | (h[6] >> 8)))
        ) {
          return null;
        }
        // Block 6to4 IPv6 (2002::/16) targeting 169.254.0.0/16 or 100.100.100.200
        if (h[0] === 0x2002 && isBlockedPair(h[1], h[2])) return null;
        // Block Teredo IPv6 (2001:0::/32) targeting bitwise-inverted metadata IPs (compressed or expanded)
        if (h[0] === 0x2001 && h[1] === 0x0000 && isInvertedBlockedPair(h[6], h[7])) return null;
      } else {
        // Fallback if IPv6 host failed strict parsing
        if (/^fe[89ab][0-9a-f]:/iu.test(normalizedHost)) return null;
        if (/(?:^|:)(?:ffff:(?:0:)?)?(?:a9fe:[0-9a-f]{1,4}|6464:64c8)$/iu.test(normalizedHost)) return null;
        if (/^::ffff:(?:169\.254\.\d+\.\d+|100\.100\.100\.200)$/iu.test(normalizedHost)) return null;
      }
    }
    return parsed;
  } catch {
    return null;
  }
}


async function writeJsonAtomic(filePath, data, mode = 0o600) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  try {
    await writeFile(tmpPath, payload, { encoding: 'utf8', mode });
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') break;
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
      }
    }
    throw lastErr;
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readJsonDetailed(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing', data: null };
    // Transient/permission FS read errors must NEVER be mistaken for JSON corruption
    // (doing so would wipe secrets.json after backing it up as corrupt).
    throw err;
  }
  try {
    return { status: 'ok', data: JSON.parse(raw) };
  } catch (err) {
    return { status: 'corrupt', data: null, error: err };
  }
}

export function createStoreModule(profile = {}) {
  const {
    builtinProvider,
    optionalSingleSubscriptionClis = ['opencode'],
    providerTemplates = undefined,
    backupFormat = 'model-scheduler-backup',
    defaultHostSurface = 'app',
    defaultPluginVersion = '0.0.0',
    defaultUpdaterRepo = 'EncoTime/Model_Scheduler',
    defaultUpdaterAssetName = '',
    resolveHostDataSurface,
    extraRoutingStages = [],
    routingExtension = null,
    configExtension = null,
    emitSessionId = false,
    builtinErrorMessages = {},
    measureSkillDescriptionLength = coreMeasureSkillDescriptionLength,
  } = profile;
  const measureSkillDescLen =
    typeof measureSkillDescriptionLength === 'function'
      ? measureSkillDescriptionLength
      : coreMeasureSkillDescriptionLength;

  const HAS_BUILTIN = Boolean(builtinProvider && typeof builtinProvider === 'object');
  if (HAS_BUILTIN && (!builtinProvider.id || !builtinProvider.cli || !builtinProvider.name)) {
    throw new Error('createStoreModule requires profile.builtinProvider { id, cli, name } or null');
  }
  const BUILTIN_ID = HAS_BUILTIN ? builtinProvider.id : '';
  const BUILTIN_NAME = HAS_BUILTIN ? builtinProvider.name : '';
  const BUILTIN_CLI = HAS_BUILTIN ? builtinProvider.cli : '';
  const BUILTIN_TEMPLATE_ID = HAS_BUILTIN ? (builtinProvider.templateId || BUILTIN_ID) : '';
  const BUILTIN_EXTRA_FIELDS = HAS_BUILTIN ? (builtinProvider.extraFields || {}) : {};
  const OPTIONAL_SUB_CLI_SET = new Set(optionalSingleSubscriptionClis);
  const ALL_SUB_CLI_SET = new Set([...(HAS_BUILTIN ? [BUILTIN_CLI] : []), ...optionalSingleSubscriptionClis]);
  const ROUTING_STAGES = ['plan', 'implement', ...extraRoutingStages];
  const BACKUP_FORMAT = backupFormat;
  const DEFAULT_SURFACE = defaultHostSurface;
  const DEFAULT_VERSION = defaultPluginVersion;
  const templateOpts = providerTemplates ? { templates: providerTemplates } : undefined;
  const lookupTemplate = (tplId) => findProviderTemplate(tplId, templateOpts);
  const ERR_BIND_BUILTIN = builtinErrorMessages.bindBuiltin || `Custom providers cannot bind the built-in ${BUILTIN_CLI} CLI.`;
  const ERR_BIND_SUB = builtinErrorMessages.bindSubscription || ((cli) => `Custom providers cannot bind the official ${cli} subscription CLI.`);
  const ERR_ADD_BUILTIN = builtinErrorMessages.addBuiltin || `${BUILTIN_NAME} is the single built-in provider and cannot be added more than once.`;
  const ERR_ADD_SUB_DUP = builtinErrorMessages.addSubDuplicate || ((name) => `${name} is a single official subscription channel and cannot be added more than once.`);
  const ERR_DELETE_BUILTIN = builtinErrorMessages.deleteBuiltin || `Built-in provider ${BUILTIN_NAME} cannot be deleted.`;
  const ERR_NO_KEYS_BUILTIN = builtinErrorMessages.noKeysBuiltin || ((providerId) => `Provider "${providerId}" uses official ${BUILTIN_NAME} CLI login and does not accept API keys.`);
  const ERR_NO_KEYS_SUB = builtinErrorMessages.noKeysSubscription || ((providerId, name) => `Provider "${providerId}" uses official ${name} CLI login and does not accept API keys.`);

function createBuiltinProvider() {
  return {
    id: BUILTIN_ID,
    name: BUILTIN_NAME,
    builtin: true,
    templateId: BUILTIN_TEMPLATE_ID,
    kind: 'subscription',
    cli: BUILTIN_CLI,
    enabled: true,
    defaultBaseUrl: '',
    baseUrl: '',
    wireApi: 'chat',
    tokenGroup: '',
    consoleUrl: '',
    balanceUserId: '',
    endpointFailover: false,
    disableGitInstructions: true,
    disable1mContext: false,
    defaultModel: '',
    quotaGroupOverride: '',
    timeoutSec: 300,
    planSandbox: 'read-only',
    implementSandbox: 'workspace-write',
    rotationMode: 'ordered',
    ...BUILTIN_EXTRA_FIELDS,
    fetchedModels: [],
    selectedModels: [],
    modelsFetchedAt: null,
  };
}

function createDefaultConfig({
  defaultLanguage = HOST_LANGUAGE_PREF,
} = {}) {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    uiLanguage: VALID_LANGUAGES.has(defaultLanguage) ? defaultLanguage : HOST_LANGUAGE_PREF,
    providers: HAS_BUILTIN
      ? {
          [BUILTIN_ID]: createBuiltinProvider(),
        }
      : {},
    routing: {
      planMode: 'serial',
      implementMode: 'serial',
      maxParallel: 2,
      planConcurrency: 2,
      implementConcurrency: 2,
      stagePrompts: createDefaultStagePrompts(),
      scenarioPresets: [],
      quotaCardOrder: [],
      providerQuotaOrder: [],
      plan: HAS_BUILTIN
        ? [
            {
              id: `plan-${BUILTIN_ID}-default`,
              providerId: BUILTIN_ID,
              model: '',
              label: BUILTIN_NAME,
              enabled: true,
              quotaGroup: '',
              runner: 'auto',
              effort: '',
            },
          ]
        : [],
      implement: HAS_BUILTIN
        ? [
            {
              id: `impl-${BUILTIN_ID}-default`,
              providerId: BUILTIN_ID,
              model: '',
              label: BUILTIN_NAME,
              enabled: true,
              quotaGroup: '',
              runner: 'auto',
              effort: '',
            },
          ]
        : [],
      ...(routingExtension?.defaults ? routingExtension.defaults() : {}),
    },
    failover: {
      agyReservePercent: 5,
      agyUsageCacheSec: 120,
      rateLimitCooldownSec: 60,
      networkCooldownSec: 30,
      quotaExhaustedCooldownSec: 1800,
      maxProviderSwitches: 5,
      maxKeyRetriesPerProvider: 3,
      maxReviewRounds: 2,
    },
    cliPaths: {
      agy: '',
      codex: '',
      claude: '',
      opencode: '',
      dsh: '',
      colab: '',
      pi: '',
    },
    colabMonitor: normalizeColabMonitor(),
    preferHomebrew: true,
    updater: {
      defaultRepo: defaultUpdaterRepo,
      repo: '',
      channel: 'stable',
      assetName: defaultUpdaterAssetName,
      checksumAssetName: 'SHA256SUMS.txt',
    },
    logging: {
      enabled: true,
      level: DEFAULT_LOG_LEVEL,
      retentionHours: DEFAULT_LOG_RETENTION_HOURS,
      dir: '',
    },
    triggerMode: 'keywords',
    ...(configExtension?.defaults ? configExtension.defaults() : {}),
    triggers: createDefaultTriggers(),
  };
}

function createDefaultSecrets() {
  return {
    schemaVersion: 1,
    keys: {},
    roundRobinCursor: {},
    balanceCredentials: {},
  };
}


function sanitizeProviderRecord(id, incoming) {
  const isBuiltin = HAS_BUILTIN && id === BUILTIN_ID;
  const rawTemplateId = String(incoming?.templateId ?? '').trim();
  const tpl = lookupTemplate(rawTemplateId || id);
  const rawCli = isBuiltin ? BUILTIN_CLI : normalizeCli(incoming?.cli, tpl?.cli || 'auto');
  const isAgySub = rawCli === 'agy' || tpl?.cli === 'agy';
  const isSubscription = isBuiltin || isAgySub || OPTIONAL_SUB_CLI_SET.has(rawCli) || tpl?.kind === 'subscription';
  const cli = isBuiltin
    ? BUILTIN_CLI
    : isAgySub
      ? 'agy'
      : isSubscription
        ? (OPTIONAL_SUB_CLI_SET.has(tpl?.cli) ? tpl.cli : OPTIONAL_SUB_CLI_SET.has(rawCli) ? rawCli : 'opencode')
        : 'auto';
  const isNoUrlSub = isSubscription && cli !== 'opencode';
  const fallbackWire = tpl?.wireApi || (rawCli === 'claude' ? 'anthropic' : 'chat');
  const wireApi = isNoUrlSub ? fallbackWire : normalizeWireApi(incoming?.wireApi, fallbackWire);
  const templateDefaultBaseUrl = resolveTemplateDefaultBaseUrl(tpl, wireApi);
  const rawDefaultBaseUrl = isNoUrlSub
    ? ''
    : String(
        incoming?.defaultBaseUrl ??
          (templateDefaultBaseUrl || (Object.hasOwn(OFFICIAL_BASE_URLS, id) ? OFFICIAL_BASE_URLS[id] : '')),
      ).trim();
  const defaultBaseUrl =
    (id === 'opencode' || tpl?.id === 'opencode') &&
    rawDefaultBaseUrl.replace(/\/+$/u, '').toLowerCase() === 'https://opencode.ai/zen/go/v1'
      ? OFFICIAL_BASE_URLS.opencode
      : rawDefaultBaseUrl;

  const isPacky = isPackyCodeProvider(
    { templateId: rawTemplateId || tpl?.id || id, baseUrl: incoming?.baseUrl, defaultBaseUrl },
  );
  const rawTokenGroup = String(incoming?.tokenGroup ?? tpl?.tokenGroup ?? '').trim().slice(0, 40);
  const rawConsoleUrl = String(incoming?.consoleUrl ?? tpl?.consoleUrl ?? (isPacky ? PACKYCODE_CONSOLE_URL : '')).trim();
  const rawBalanceUserId = sanitizeBalanceUserId(incoming?.balanceUserId);

  const clean = {
    id,
    name: isBuiltin
      ? BUILTIN_NAME
      : isAgySub && !incoming?.name
        ? (tpl?.name || 'agy')
        : String(incoming?.name ?? tpl?.name ?? id).trim().slice(0, 40) || id,
    builtin: isBuiltin,
    templateId: isBuiltin ? BUILTIN_TEMPLATE_ID : rawTemplateId || tpl?.id || 'custom',
    kind: isSubscription ? 'subscription' : 'payg',
    cli,
    enabled: incoming?.enabled !== false,
    defaultBaseUrl,
    baseUrl: isNoUrlSub ? '' : normalizeCustomBaseUrl(defaultBaseUrl, incoming?.baseUrl),
    wireApi,
    tokenGroup: isNoUrlSub ? '' : rawTokenGroup,
    ...(isPacky && !isNoUrlSub && !rawTokenGroup && incoming?.unifiedGroups === true ? { unifiedGroups: true } : {}),
    consoleUrl: isNoUrlSub ? '' : rawConsoleUrl,
    balanceUserId: isNoUrlSub ? '' : rawBalanceUserId,
    endpointFailover: isNoUrlSub
      ? false
      : typeof incoming?.endpointFailover === 'boolean'
        ? incoming.endpointFailover
        : Boolean(tpl?.endpointFailover || isPacky),
    disableGitInstructions:
      typeof incoming?.disableGitInstructions === 'boolean' ? incoming.disableGitInstructions : true,
    disable1mContext: Boolean(incoming?.disable1mContext),
    defaultModel: sanitizeModelId(incoming?.defaultModel),
    quotaGroupOverride: isAgySub ? String(incoming?.quotaGroupOverride ?? '').trim() : '',
    timeoutSec: Number.isFinite(toFiniteNumericInput(incoming?.timeoutSec))
      ? Math.min(1800, Math.max(30, Math.round(toFiniteNumericInput(incoming?.timeoutSec))))
      : 300,
    planSandbox: 'read-only',
    implementSandbox: incoming?.implementSandbox === 'read-only' ? 'read-only' : 'workspace-write',
    rotationMode: !isSubscription && incoming?.rotationMode === 'round_robin' ? 'round_robin' : 'ordered',
    fetchedModels: Array.isArray(incoming?.fetchedModels)
      ? [...new Set(incoming.fetchedModels.map(sanitizeModelId).filter(Boolean))]
      : [],
    selectedModels: Array.isArray(incoming?.selectedModels)
      ? [...new Set(incoming.selectedModels.map(sanitizeModelId).filter(Boolean))]
      : [],
    ...(incoming?.groupModels && typeof incoming.groupModels === 'object' && !Array.isArray(incoming.groupModels)
      ? { groupModels: sanitizeGroupModelsMap(incoming.groupModels) }
      : {}),
    modelsFetchedAt: incoming?.modelsFetchedAt || null,
  };
  if (isAgySub) {
    clean.agyAllowCreditOverages = Boolean(incoming?.agyAllowCreditOverages);
    clean.agyExecMode = incoming?.agyExecMode === 'accept-edits' ? 'accept-edits' : 'auto';
  }
  return clean;
}


function deepMergeConfig(base, incoming) {
  if (!incoming || typeof incoming !== 'object') return base;
  const out = structuredClone(base);

  if (incoming.providers && typeof incoming.providers === 'object') {
    const nextProviders = HAS_BUILTIN
      ? {
          [BUILTIN_ID]: sanitizeProviderRecord(BUILTIN_ID, incoming.providers[BUILTIN_ID] || out.providers[BUILTIN_ID]),
        }
      : {};
    for (const [id, raw] of Object.entries(incoming.providers)) {
      if (
        (HAS_BUILTIN && id === BUILTIN_ID) ||
        isForbiddenKey(id) ||
        !id.trim() ||
        RESERVED_PROVIDER_IDS.has(id.trim().toLowerCase()) ||
        !raw ||
        typeof raw !== 'object'
      ) {
        continue;
      }
      nextProviders[id] = sanitizeProviderRecord(id, raw);
    }
    out.providers = nextProviders;
  }

  if (incoming.routing && typeof incoming.routing === 'object') {
    if (routingExtension?.merge) {
      routingExtension.merge(out.routing, incoming.routing, out);
    }
    if (incoming.routing.planMode !== undefined) {
      out.routing.planMode = normalizePlanMode(incoming.routing.planMode, out.routing.planMode || 'serial');
    } else {
      out.routing.planMode = normalizePlanMode(out.routing.planMode, 'serial');
    }
    if (incoming.routing.implementMode !== undefined) {
      out.routing.implementMode = normalizeImplementMode(
        incoming.routing.implementMode,
        out.routing.implementMode || 'serial',
      );
    } else {
      out.routing.implementMode = normalizeImplementMode(out.routing.implementMode, 'serial');
    }
    const hasMaxParallel = incoming.routing.maxParallel !== undefined;
    const hasPlanConcurrency = incoming.routing.planConcurrency !== undefined;
    const hasImplementConcurrency = incoming.routing.implementConcurrency !== undefined;
    const fallbackMaxParallel = normalizeMaxParallel(out.routing.maxParallel, 2);
    out.routing.maxParallel = hasMaxParallel
      ? normalizeMaxParallel(incoming.routing.maxParallel, fallbackMaxParallel)
      : fallbackMaxParallel;
    if (hasMaxParallel && !hasPlanConcurrency && !hasImplementConcurrency) {
      out.routing.planConcurrency = out.routing.maxParallel;
      out.routing.implementConcurrency = out.routing.maxParallel;
    } else if (hasPlanConcurrency || hasImplementConcurrency) {
      out.routing.planConcurrency = hasPlanConcurrency
        ? normalizeMaxParallel(incoming.routing.planConcurrency, out.routing.maxParallel)
        : normalizeMaxParallel(out.routing.planConcurrency ?? out.routing.maxParallel, out.routing.maxParallel);
      out.routing.implementConcurrency = hasImplementConcurrency
        ? normalizeMaxParallel(incoming.routing.implementConcurrency, out.routing.maxParallel)
        : normalizeMaxParallel(
            out.routing.implementConcurrency ?? out.routing.maxParallel,
            out.routing.maxParallel,
          );
    } else {
      out.routing.planConcurrency = normalizeMaxParallel(
        out.routing.planConcurrency ?? out.routing.maxParallel,
        out.routing.maxParallel,
      );
      out.routing.implementConcurrency = normalizeMaxParallel(
        out.routing.implementConcurrency ?? out.routing.maxParallel,
        out.routing.maxParallel,
      );
    }
    for (const stage of ROUTING_STAGES) {
      if (Array.isArray(incoming.routing[stage])) {
        out.routing[stage] = incoming.routing[stage]
          .filter(
            (item) =>
              item &&
              typeof item === 'object' &&
              typeof item.providerId === 'string' &&
              !isForbiddenKey(item.providerId) &&
              Object.hasOwn(out.providers, item.providerId),
          )
          .map((item) => {
            const tokenGroup = sanitizeKeyTokenGroup(item.tokenGroup);
            return {
              id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `${stage}-${randomUUID().slice(0, 8)}`,
              providerId: item.providerId,
              model: sanitizeModelId(item.model),
              label: String(item.label ?? '').trim() || out.providers[item.providerId].name,
              enabled: item.enabled !== false,
              quotaGroup: String(item.quotaGroup ?? '').trim(),
              ...(tokenGroup ? { tokenGroup } : {}),
              runner: normalizeSlotRunner(item.runner),
              effort: out.providers[item.providerId]?.cli === 'agy' ? '' : normalizeSlotEffort(item.effort),
            };
          });
      }
    }
    if (incoming.routing.stagePrompts !== undefined) {
      out.routing.stagePrompts = normalizeStagePrompts(incoming.routing.stagePrompts, out.routing.stagePrompts);
    } else {
      out.routing.stagePrompts = normalizeStagePrompts(out.routing.stagePrompts);
    }
    if (incoming.routing.scenarioPresets !== undefined) {
      out.routing.scenarioPresets = normalizeScenarioPresets(incoming.routing.scenarioPresets, []);
    } else {
      out.routing.scenarioPresets = normalizeScenarioPresets(out.routing.scenarioPresets, []);
    }
    if (incoming.routing.quotaCardOrder !== undefined) {
      out.routing.quotaCardOrder = normalizeQuotaCardOrder(incoming.routing.quotaCardOrder);
    } else {
      out.routing.quotaCardOrder = normalizeQuotaCardOrder(out.routing.quotaCardOrder);
    }
    if (incoming.routing.providerQuotaOrder !== undefined) {
      out.routing.providerQuotaOrder = normalizeProviderQuotaOrder(incoming.routing.providerQuotaOrder);
    } else {
      out.routing.providerQuotaOrder = normalizeProviderQuotaOrder(out.routing.providerQuotaOrder);
    }
    if (routingExtension?.finalizeMerged) {
      routingExtension.finalizeMerged(out.routing, incoming.routing, out);
    }
  }

  if (incoming.failover && typeof incoming.failover === 'object') {
    const num = (v, fallback, min, max) => {
      const n = toFiniteNumericInput(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    };
    out.failover = {
      agyReservePercent: num(incoming.failover.agyReservePercent, out.failover.agyReservePercent, 0, 50),
      agyUsageCacheSec: num(incoming.failover.agyUsageCacheSec, out.failover.agyUsageCacheSec, 30, 3600),
      rateLimitCooldownSec: num(incoming.failover.rateLimitCooldownSec, out.failover.rateLimitCooldownSec, 5, 3600),
      networkCooldownSec: num(incoming.failover.networkCooldownSec, out.failover.networkCooldownSec, 5, 1800),
      quotaExhaustedCooldownSec: num(incoming.failover.quotaExhaustedCooldownSec, out.failover.quotaExhaustedCooldownSec, 60, 86400),
      maxProviderSwitches: num(incoming.failover.maxProviderSwitches, out.failover.maxProviderSwitches, 1, 10),
      maxKeyRetriesPerProvider: num(incoming.failover.maxKeyRetriesPerProvider, out.failover.maxKeyRetriesPerProvider, 1, 10),
      maxReviewRounds: num(incoming.failover.maxReviewRounds, out.failover.maxReviewRounds, 1, 5),
    };
  }

  if (incoming.cliPaths && typeof incoming.cliPaths === 'object') {
    for (const cli of Object.keys(out.cliPaths)) {
      if (typeof incoming.cliPaths[cli] === 'string') {
        const trimmed = incoming.cliPaths[cli].trim();
        // Reset invalid or foreign-OS absolute paths cleanly to '' so backups never break local detection
        out.cliPaths[cli] =
          trimmed && isHostAbsoluteCliPath(trimmed) && validateConfiguredCliPath(trimmed).ok ? trimmed : '';
      }
    }
  }

  if (typeof incoming.preferHomebrew === 'boolean') {
    out.preferHomebrew = incoming.preferHomebrew;
  }

  if (incoming.colabMonitor && typeof incoming.colabMonitor === 'object') {
    out.colabMonitor = normalizeColabMonitor(incoming.colabMonitor, out.colabMonitor);
  }

  if (incoming.updater && typeof incoming.updater === 'object') {
    const rawRepoInput = String(incoming.updater.repo ?? '').trim();
    const normalizedRepo = rawRepoInput ? parseGithubRepo(rawRepoInput) || '' : '';
    const defRepo = out.updater.defaultRepo;
    out.updater = {
      ...out.updater,
      repo: normalizedRepo.toLowerCase() === defRepo.toLowerCase() ? '' : normalizedRepo,
      channel: incoming.updater.channel === 'prerelease' ? 'prerelease' : 'stable',
    };
  }

  if (incoming.uiLanguage === HOST_LANGUAGE_PREF) {
    out.uiLanguage = HOST_LANGUAGE_PREF;
  } else if (
    incoming.uiLanguageSource === 'pending' ||
    incoming.uiLanguageSource === 'auto_browser' ||
    incoming.uiLanguageSource === 'auto'
  ) {
    // Migrate legacy v2.0.1 auto-follow configs to explicit 'host' mode.
    out.uiLanguage = HOST_LANGUAGE_PREF;
  } else if (typeof incoming.uiLanguage === 'string' && VALID_LANGUAGES.has(incoming.uiLanguage)) {
    out.uiLanguage = incoming.uiLanguage;
  }
  delete out.uiLanguageSource;
  delete out.lastClientLocale;

  if (incoming.logging && typeof incoming.logging === 'object') {
    const rawLogDir = typeof incoming.logging.dir === 'string' ? incoming.logging.dir.trim() : '';
    const sanitizedLogging = {
      ...incoming.logging,
      dir: rawLogDir && isHostAbsoluteDir(rawLogDir) ? rawLogDir : '',
    };
    out.logging = normalizeLoggingConfig(sanitizedLogging, out.logging);
  }

  if (incoming.triggerMode !== undefined) {
    out.triggerMode = incoming.triggerMode === 'global' || incoming.triggerMode === 'keywords' ? incoming.triggerMode : 'keywords';
  }

  if (configExtension?.merge) {
    configExtension.merge(out, incoming);
  }

  if (Array.isArray(incoming.triggers)) {
    out.triggers = normalizeTriggers(incoming.triggers);
  }

  out.schemaVersion = CONFIG_SCHEMA_VERSION;
  return out;
}



class SchedulerStore {
  constructor(dataDir, { hostSurface = DEFAULT_SURFACE } = {}) {
    this.dataDir = dataDir;
    this.hostSurface = VALID_HOST_SURFACES.has(hostSurface) ? hostSurface : DEFAULT_SURFACE;
    this.emitSessionId = Boolean(emitSessionId);
    this.configPath = join(dataDir, 'config.json');
    this.secretsPath = join(dataDir, 'secrets.json');
    this.runsPath = join(dataDir, 'runs.json');
    this.tokenStatsPath = join(dataDir, 'token-stats.json');
    this.syncMetaPath = join(dataDir, 'sync-meta.json');
    this.lockPath = join(dataDir, '.store.lock');
    this.config = createDefaultConfig();
    this.secrets = createDefaultSecrets();
    this.runs = [];
    this.tokenStats = createEmptyTokenStats();
    this.providerCooldowns = new Map();
    this._writeQueue = Promise.resolve();
    this._cachedSecretVariants = null;
    this._secretsBackupPath = '';
    this._configBackupPath = '';
    this._configFp = '';
    this._secretsFp = '';
    this._runsFp = '';
    this._tokenStatsFp = '';
    this._tokenStatsLoaded = false;
    this._syncMetaFp = '';
    this._diskRoundRobinCursor = {};
    this._heldLockInode = 0;
    this.syncMeta = {
      config: null,
      secrets: null,
      runs: null,
    };
  }

  async _statFingerprint(filePath) {
    try {
      const st = await stat(filePath);
      return st ? `${st.mtimeMs}:${st.size}:${st.ino}` : '';
    } catch (err) {
      if (err?.code === 'ENOENT') return 'missing';
      throw err;
    }
  }

  _parseRawSecrets(rawSecrets) {
    const keys = {};
    for (const [pid, arr] of Object.entries(rawSecrets?.keys || {})) {
      if (!isForbiddenKey(pid) && Array.isArray(arr)) {
        keys[pid] = arr
          .filter(
            (item) =>
              item &&
              typeof item === 'object' &&
              !Array.isArray(item) &&
              typeof item.id === 'string' &&
              item.id.trim() &&
              typeof item.secret === 'string' &&
              item.secret.trim(),
          )
          .map((item) => {
            const tokenGroups = sanitizeKeyTokenGroups(item.tokenGroups, item.tokenGroup);
            return {
              ...item,
              tokenGroup: tokenGroups[0] || '',
              tokenGroups,
              groupSource: sanitizeKeyGroupSource(item.groupSource),
              autoGroups: sanitizeKeyAutoGroups(item.autoGroups),
              tokenName: typeof item.tokenName === 'string' ? item.tokenName.trim().slice(0, 60) : '',
              expiresAt: sanitizeKeyExpiresAt(item.expiresAt),
            };
          });
      }
    }
    const balanceCredentials = {};
    for (const [pid, cred] of Object.entries(rawSecrets?.balanceCredentials || {})) {
      if (
        !isForbiddenKey(pid) &&
        cred &&
        typeof cred === 'object' &&
        typeof cred.systemAccessToken === 'string' &&
        cred.systemAccessToken.trim()
      ) {
        balanceCredentials[pid] = { systemAccessToken: cred.systemAccessToken.trim() };
      }
    }
    const rrCursor = {};
    for (const [pid, val] of Object.entries(rawSecrets?.roundRobinCursor || {})) {
      if (!isForbiddenKey(pid) && Number.isInteger(val) && val >= 0) rrCursor[pid] = val;
    }
    const meta =
      rawSecrets?._meta && typeof rawSecrets._meta === 'object'
        ? {
            updatedAt: String(rawSecrets._meta.updatedAt || ''),
            updatedBy: String(rawSecrets._meta.updatedBy || ''),
            pid: Number(rawSecrets._meta.pid) || 0,
          }
        : undefined;
    return {
      schemaVersion: 1,
      ...(meta ? { _meta: meta } : {}),
      keys,
      roundRobinCursor: rrCursor,
      balanceCredentials,
    };
  }

  async _recordSyncProvenance(targetKey, updatedAt = new Date().toISOString()) {
    const stamp = {
      updatedAt,
      updatedBy: this.hostSurface,
      pid: process.pid,
    };
    this.syncMeta[targetKey] = stamp;
    try {
      const diskFp = await this._statFingerprint(this.syncMetaPath);
      let base = this.syncMeta;
      if (diskFp && diskFp !== 'missing' && diskFp !== this._syncMetaFp) {
        const diskRes = await readJsonDetailed(this.syncMetaPath).catch(() => ({ status: 'missing', data: null }));
        if (diskRes.status === 'ok' && diskRes.data && typeof diskRes.data === 'object' && !Array.isArray(diskRes.data)) {
          base = diskRes.data;
        }
      }
      const nextMeta = {
        schemaVersion: 1,
        config: targetKey === 'config' ? stamp : base.config || this.syncMeta.config || null,
        secrets: targetKey === 'secrets' ? stamp : base.secrets || this.syncMeta.secrets || null,
        runs: targetKey === 'runs' ? stamp : base.runs || this.syncMeta.runs || null,
      };
      this.syncMeta = {
        config: nextMeta.config,
        secrets: nextMeta.secrets,
        runs: nextMeta.runs,
      };
      await writeJsonAtomic(this.syncMetaPath, nextMeta, 0o644);
      this._syncMetaFp = await this._statFingerprint(this.syncMetaPath);
    } catch {
      // Provenance sidecar is best-effort and must never fail primary writes.
    }
  }

  async init() {
    return this._enqueue(async () => {
      await mkdir(this.dataDir, { recursive: true });
      const [cfgRes, secRes, runsRes, metaRes] = await Promise.all([
        readJsonDetailed(this.configPath),
        readJsonDetailed(this.secretsPath),
        readJsonDetailed(this.runsPath),
        readJsonDetailed(this.syncMetaPath).catch(() => ({ status: 'missing', data: null })),
      ]);

      if (metaRes.status === 'ok' && metaRes.data && typeof metaRes.data === 'object') {
        this.syncMeta = {
          config: metaRes.data.config || null,
          secrets: metaRes.data.secrets || null,
          runs: metaRes.data.runs || null,
        };
      }

      if (cfgRes.status === 'corrupt') {
        // Preserve genuinely corrupt config.json before falling back to defaults.
        const backupPath = `${this.configPath}.corrupt.${Date.now()}.${randomUUID().slice(0, 6)}`;
        await copyFile(this.configPath, backupPath);
        this._configBackupPath = backupPath;
      }

      if (cfgRes.status === 'ok') {
        this.config = deepMergeConfig(createDefaultConfig(), cfgRes.data);
      } else {
        this.config = createDefaultConfig();
      }

      if (secRes.status === 'corrupt') {
        // Preserve unreadable/corrupt secrets.json as a timestamped backup before falling back
        const backupPath = `${this.secretsPath}.corrupt.${Date.now()}.${randomUUID().slice(0, 6)}`;
        // Do NOT swallow backup failures: if we cannot preserve the corrupt secrets file,
        // abort init instead of silently resetting user keys.
        await copyFile(this.secretsPath, backupPath);
        if (process.platform !== 'win32') {
          await chmod(backupPath, 0o600).catch(() => {});
        }
        this._secretsBackupPath = backupPath;
      } else if (secRes.status === 'ok' && secRes.data && typeof secRes.data === 'object') {
        this.secrets = this._parseRawSecrets(secRes.data);
      }
      this._clampSingleKeySubscriptionPoolsInPlace();
      this._cachedSecretVariants = null;

      this.runs = runsRes.status === 'ok' && Array.isArray(runsRes.data) ? runsRes.data.slice(-MAX_RUN_HISTORY) : [];

      const [cfgFp, secFp, runsFp, metaFp] = await Promise.all([
        this._statFingerprint(this.configPath),
        this._statFingerprint(this.secretsPath),
        this._statFingerprint(this.runsPath),
        this._statFingerprint(this.syncMetaPath),
      ]);
      this._configFp = cfgFp;
      this._secretsFp = secFp;
      this._runsFp = runsFp;
      this._syncMetaFp = metaFp;
      this._diskRoundRobinCursor = structuredClone(this.secrets.roundRobinCursor || {});

      if (cfgRes.status === 'missing' || cfgRes.status === 'corrupt') {
        await this._writeConfigUnlocked();
      }
      if (secRes.status === 'corrupt') {
        await this._writeSecretsUnlocked();
      } else if (secRes.status === 'ok' && this._pruneAllKeyOutcomesInPlace(Date.now())) {
        await this._writeSecretsUnlocked();
      }
    });
  }

  _pruneAllKeyOutcomesInPlace(now = Date.now()) {
    let dirty = false;
    const minTs = now - KEY_OUTCOME_WINDOW_MS;
    const maxTs = now + 60_000;
    for (const pool of Object.values(this.secrets.keys || {})) {
      if (!Array.isArray(pool)) continue;
      for (const item of pool) {
        if (!item || typeof item !== 'object') continue;
        if (Array.isArray(item.outcomeEvents)) {
          const kept = item.outcomeEvents.filter(
            (ev) => ev && typeof ev === 'object' && Number.isFinite(ev.ts) && ev.ts >= minTs && ev.ts <= maxTs,
          );
          const capped =
            kept.length > MAX_KEY_OUTCOME_EVENTS ? kept.slice(-MAX_KEY_OUTCOME_EVENTS) : kept;
          const okCount = capped.reduce((n, ev) => n + (ev.ok === true ? 1 : 0), 0);
          const failCount = capped.length - okCount;
          if (
            capped.length !== item.outcomeEvents.length ||
            item.successCount !== okCount ||
            item.failCount !== failCount
          ) {
            item.outcomeEvents = capped.map((ev) => ({ ts: ev.ts, ok: Boolean(ev.ok) }));
            item.successCount = okCount;
            item.failCount = failCount;
            dirty = true;
          }
        } else {
          const lastMs = item.lastCheckedAt ? Date.parse(item.lastCheckedAt) : NaN;
          if (!Number.isFinite(lastMs) || lastMs < minTs || lastMs > maxTs) {
            const hadCounts = (Number(item.successCount) || 0) > 0 || (Number(item.failCount) || 0) > 0;
            item.outcomeEvents = [];
            item.successCount = 0;
            item.failCount = 0;
            if (hadCounts) dirty = true;
          }
        }
      }
    }
    return dirty;
  }

  /**
   * Reloads `config.json`, `secrets.json`, or `runs.json` from disk whenever another
   * host surface/profile has modified the shared canonical files.
   */
  async reloadIfChanged() {
    return this._enqueue(async () => {
      await this._reloadConfigIfChangedUnlocked();
      await this._reloadSecretsIfChangedUnlocked();
      const runsFp = await this._statFingerprint(this.runsPath);
      if (runsFp === 'missing') {
        if (this._runsFp !== 'missing' || this.runs.length > 0) {
          this.runs = [];
        }
        this._runsFp = 'missing';
      } else if (runsFp && runsFp !== this._runsFp) {
        const runsRes = await readJsonDetailed(this.runsPath);
        if (runsRes.status === 'ok' && Array.isArray(runsRes.data)) {
          this.runs = runsRes.data.slice(-MAX_RUN_HISTORY);
          this._runsFp = runsFp;
        }
      }
      const metaFp = await this._statFingerprint(this.syncMetaPath).catch(() => '');
      if (metaFp && metaFp !== 'missing' && metaFp !== this._syncMetaFp) {
        const metaRes = await readJsonDetailed(this.syncMetaPath).catch(() => ({ status: 'missing', data: null }));
        if (metaRes.status === 'ok' && metaRes.data && typeof metaRes.data === 'object') {
          this.syncMeta = {
            config: metaRes.data.config || null,
            secrets: metaRes.data.secrets || null,
            runs: metaRes.data.runs || null,
          };
          this._syncMetaFp = metaFp;
        }
      }
    });
  }

  async _withCrossProcessLock(fn, options = {}) {
    const key = this.lockPath;
    const previous = IN_PROCESS_LOCK_QUEUES.get(key) || Promise.resolve();
    let releaseQueue;
    const currentTurn = new Promise((r) => {
      releaseQueue = r;
    });
    const tail = previous.then(
      () => currentTurn,
      () => currentTurn,
    );
    IN_PROCESS_LOCK_QUEUES.set(key, tail);

    await previous.catch(() => {});

    let token = '';
    let lockInode = 0;
    let acquired = false;
    let stopped = false;
    let heartbeatInFlight = null;
    let heartbeatTimer = null;

    try {
      token = await this._acquireCrossProcessLock(options);
      lockInode = this._heldLockInode;
      acquired = true;

      const staleMs = Number.isFinite(options.staleMs) ? Math.max(1, Number(options.staleMs)) : 10_000;
      const heartbeatMs = Math.max(
        LOCK_HEARTBEAT_MIN_MS,
        Math.min(LOCK_HEARTBEAT_MAX_MS, Math.floor(staleMs / 3)),
      );
      const renewHeartbeat = async () => {
        try {
          const [rawToken, st] = await Promise.all([
            readFile(this.lockPath, 'utf8'),
            stat(this.lockPath),
          ]);
          if (stopped || rawToken.trim() !== token || st.ino !== lockInode) return;
          const now = new Date();
          await utimes(this.lockPath, now, now);
        } catch {
          // Best-effort heartbeat; ownership checks before release still guard the lock.
        }
      };
      heartbeatTimer = setInterval(() => {
        if (stopped || heartbeatInFlight) return;
        heartbeatInFlight = renewHeartbeat().finally(() => {
          heartbeatInFlight = null;
        });
      }, heartbeatMs);
      heartbeatTimer.unref?.();

      return await fn();
    } finally {
      stopped = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (heartbeatInFlight) {
        await heartbeatInFlight.catch(() => {});
      }
      if (acquired) {
        try {
          const [cur, st] = await Promise.all([
            readFile(this.lockPath, 'utf8'),
            stat(this.lockPath),
          ]);
          if (cur.trim() === token && st.ino === lockInode) {
            await unlink(this.lockPath).catch(() => {});
          }
        } catch {
          // Lock already released or replaced by another owner.
        }
      }
      releaseQueue();
      if (IN_PROCESS_LOCK_QUEUES.get(key) === tail) {
        IN_PROCESS_LOCK_QUEUES.delete(key);
      }
    }
  }

  async _acquireCrossProcessLock({ timeoutMs = 5000, staleMs = 10_000 } = {}) {
    await mkdir(this.dataDir, { recursive: true });
    const deadline = Date.now() + timeoutMs;
    const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
    let acquired = false;
    let lockInode = 0;
    let lastTransientErr = null;
    while (Date.now() < deadline) {
      try {
        const lockHandle = await open(this.lockPath, 'wx', 0o600);
        lastTransientErr = null;
        let handleStat = null;
        let writeErr = null;
        try {
          await lockHandle.writeFile(`${token}\n`, 'utf8');
          handleStat = await lockHandle.stat();
        } catch (wErr) {
          writeErr = wErr;
        } finally {
          await lockHandle.close().catch(() => {});
        }
        if (writeErr) {
          await unlink(this.lockPath).catch(() => {});
          throw writeErr;
        }
        const pathSt = await stat(this.lockPath).catch(() => null);
        if (!pathSt || (handleStat && pathSt.ino !== handleStat.ino)) {
          continue;
        }
        acquired = true;
        lockInode = pathSt.ino;
        break;
      } catch (err) {
        if (
          process.platform === 'win32' &&
          (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY')
        ) {
          lastTransientErr = err;
          await new Promise((r) => setTimeout(r, 25));
          continue;
        }
        if (err?.code !== 'EEXIST') throw err;
        // Evict dead-owner locks immediately and stale locks by age, but only if the exact
        // same token/inode/mtime snapshot is still present right before unlink so two
        // contenders can never unlink a newly acquired lock.
        try {
          const [rawToken, st] = await Promise.all([
            readFile(this.lockPath, 'utf8'),
            stat(this.lockPath),
          ]);
          const tokenSnapshot = rawToken.trim();
          const ownerPid = parseLockOwnerPid(tokenSnapshot);
          const ownerDead = ownerPid !== null && !isLocalPidAlive(ownerPid);
          const staleByAge = Date.now() - st.mtimeMs > staleMs;
          if (ownerDead || staleByAge) {
            const [rawToken2, st2] = await Promise.all([
              readFile(this.lockPath, 'utf8'),
              stat(this.lockPath),
            ]);
            if (
              rawToken2.trim() === tokenSnapshot &&
              st2.ino === st.ino &&
              st2.mtimeMs === st.mtimeMs
            ) {
              await unlink(this.lockPath).catch(() => {});
              continue;
            }
          }
        } catch (inspectErr) {
          if (inspectErr?.code === 'ENOENT') continue;
        }
        await new Promise((r) => setTimeout(r, 8 + Math.floor(Math.random() * 8)));
      }
    }
    if (!acquired) {
      if (lastTransientErr) throw lastTransientErr;
      const err = new Error(`Timed out acquiring cross-process store lock after ${timeoutMs}ms`);
      err.code = 'ELOCKTIMEOUT';
      throw err;
    }
    this._heldLockInode = lockInode;
    return token;
  }

  _enqueue(fn) {
    const wrapped = () => this._withCrossProcessLock(fn);
    const run = this._writeQueue.then(wrapped, wrapped);
    // Keep the shared queue tail fulfilled so a rejected write never poisons later writes,
    // while still returning the real promise (with its rejection) to the caller.
    this._writeQueue = run.catch(() => {});
    return run;
  }

  async flushWrites() {
    try {
      await this._writeQueue;
    } catch {
      // Queue tail is already guarded; swallow for clean flush.
    }
  }

  async _reloadConfigIfChangedUnlocked() {
    const cfgFp = await this._statFingerprint(this.configPath);
    if (cfgFp && cfgFp !== 'missing' && cfgFp !== this._configFp) {
      const cfgRes = await readJsonDetailed(this.configPath);
      if (cfgRes.status === 'ok' && cfgRes.data) {
        this.config = deepMergeConfig(createDefaultConfig(), cfgRes.data);
        this._clampSingleKeySubscriptionPoolsInPlace();
        this._configFp = cfgFp;
      }
    }
  }

  async _reloadSecretsIfChangedUnlocked({ preserveCursorForProviderId = null } = {}) {
    const secFp = await this._statFingerprint(this.secretsPath);
    if (secFp === 'missing') {
      const hasInMemorySecrets =
        Object.keys(this.secrets.keys || {}).length > 0 ||
        Object.keys(this.secrets.roundRobinCursor || {}).length > 0 ||
        Object.keys(this.secrets.balanceCredentials || {}).length > 0;
      if (this._secretsFp !== 'missing' || hasInMemorySecrets) {
        this.secrets = createDefaultSecrets();
        this._cachedSecretVariants = null;
      }
      this._secretsFp = 'missing';
      this._diskRoundRobinCursor = {};
      return;
    }
    if (secFp && secFp !== 'missing' && secFp !== this._secretsFp) {
      const secRes = await readJsonDetailed(this.secretsPath);
      if (secRes.status === 'ok' && secRes.data && typeof secRes.data === 'object') {
        const parsed = this._parseRawSecrets(secRes.data);
        const diskCursors = { ...parsed.roundRobinCursor };
        const previousDiskCursors = this._diskRoundRobinCursor || {};
        for (const [pid, cur] of Object.entries(this.secrets.roundRobinCursor || {})) {
          if (!Number.isInteger(cur) || cur < 0) continue;
          // Do not resurrect cursors belonging to providers deleted on disk
          const basePid = pid.includes(':') ? pid.slice(0, pid.indexOf(':')) : pid;
          if (
            !Object.hasOwn(this.config.providers || {}, basePid) &&
            !Object.hasOwn(parsed.keys || {}, basePid)
          ) {
            continue;
          }
          const diskHasCursor = Object.hasOwn(diskCursors, pid);
          const diskCursorUnchanged =
            diskHasCursor &&
            Object.hasOwn(previousDiskCursors, pid) &&
            previousDiskCursors[pid] === diskCursors[pid];
          // Keep local in-memory cursor advancement only when disk has no cursor or its
          // cursor did not advance; a newer/changed disk cursor always remains authoritative.
          if (!diskHasCursor || diskCursorUnchanged) {
            parsed.roundRobinCursor[pid] = cur;
          }
        }
        this.secrets = parsed;
        this._clampSingleKeySubscriptionPoolsInPlace();
        this._cachedSecretVariants = null;
        this._secretsFp = secFp;
        this._diskRoundRobinCursor = diskCursors;
      }
    }
  }

  async _writeConfigUnlocked(nowIso = new Date().toISOString()) {
    await writeJsonAtomic(this.configPath, this.config, 0o644);
    this._configFp = await this._statFingerprint(this.configPath);
    await this._recordSyncProvenance('config', nowIso);
  }

  async _writeSecretsUnlocked(nowIso = new Date().toISOString()) {
    this._cachedSecretVariants = null;
    this.secrets._meta = {
      updatedAt: nowIso,
      updatedBy: this.hostSurface,
      pid: process.pid,
    };
    await writeJsonAtomic(this.secretsPath, this.secrets, 0o600);
    this._secretsFp = await this._statFingerprint(this.secretsPath);
    this._diskRoundRobinCursor = structuredClone(this.secrets.roundRobinCursor || {});
    await this._recordSyncProvenance('secrets', nowIso);
  }

  _mutateConfig(fn) {
    return this._enqueue(async () => {
      await this._reloadConfigIfChangedUnlocked();
      const previousConfig = this.config;
      const previousCooldowns = new Map(this.providerCooldowns);
      this.config = structuredClone(previousConfig);
      try {
        const result = await fn();
        await this._writeConfigUnlocked();
        return result;
      } catch (err) {
        this.config = previousConfig;
        this.providerCooldowns = previousCooldowns;
        throw err;
      }
    });
  }

  _mutateSecrets(fn, { syncConfig = true, writeOnlyIfDirty = false, preserveCursorForProviderId = null } = {}) {
    return this._enqueue(async () => {
      if (syncConfig) {
        await this._reloadConfigIfChangedUnlocked();
      }
      await this._reloadSecretsIfChangedUnlocked({ preserveCursorForProviderId });
      const previousSecrets = this.secrets;
      this.secrets = structuredClone(previousSecrets);
      try {
        const result = await fn();
        if (writeOnlyIfDirty) {
          if (result?.dirty) {
            await this._writeSecretsUnlocked();
          } else {
            this.secrets = previousSecrets;
          }
          return result?.value;
        }
        await this._writeSecretsUnlocked();
        return result;
      } catch (err) {
        this.secrets = previousSecrets;
        throw err;
      }
    });
  }

  _mutateConfigAndSecrets(fn) {
    return this._enqueue(async () => {
      await this._reloadConfigIfChangedUnlocked();
      await this._reloadSecretsIfChangedUnlocked();
      const previousConfig = this.config;
      const previousSecrets = this.secrets;
      const previousCooldowns = new Map(this.providerCooldowns);
      const previousConfigFp = this._configFp;
      const previousDiskCursor = structuredClone(this._diskRoundRobinCursor || {});
      const previousConfigSnapshot = structuredClone(previousConfig);
      this.config = structuredClone(previousConfig);
      this.secrets = structuredClone(previousSecrets);
      let configWriteAttempted = false;
      let result;
      try {
        result = await fn();
        const nowIso = new Date().toISOString();
        if (result?.configDirty) {
          configWriteAttempted = true;
          await this._writeConfigUnlocked(nowIso);
        }
        if (result?.secretsDirty) {
          await this._writeSecretsUnlocked(nowIso);
        }
      } catch (err) {
        this.config = previousConfig;
        this.secrets = previousSecrets;
        this.providerCooldowns = previousCooldowns;
        this._diskRoundRobinCursor = previousDiskCursor;
        if (configWriteAttempted) {
          try {
            await writeJsonAtomic(this.configPath, previousConfigSnapshot, 0o644);
            this._configFp = await this._statFingerprint(this.configPath);
          } catch {
            this._configFp = previousConfigFp;
            // Best-effort rollback of config.json; in-memory config is restored regardless.
          }
        }
        throw err;
      }
      if (!result?.configDirty) {
        this.config = previousConfig;
      }
      if (!result?.secretsDirty) {
        this.secrets = previousSecrets;
      }
      return result?.value;
    });
  }

  async saveConfig() {
    return this._enqueue(async () => {
      await this._writeConfigUnlocked();
    });
  }

  async saveSecrets() {
    this._cachedSecretVariants = null;
    return this._enqueue(async () => {
      await this._writeSecretsUnlocked();
    });
  }

  async saveRuns() {
    return this._enqueue(async () => {
      const nowIso = new Date().toISOString();
      const diskFp = await this._statFingerprint(this.runsPath);
      if (diskFp !== this._runsFp) {
        const diskRes = await readJsonDetailed(this.runsPath);
        if (diskRes.status === 'ok' && Array.isArray(diskRes.data)) {
          this.runs = diskRes.data.slice(-MAX_RUN_HISTORY);
          this._runsFp = diskFp;
        } else if (diskRes.status === 'missing') {
          this.runs = [];
          this._runsFp = 'missing';
        }
      }
      await writeJsonAtomic(this.runsPath, this.runs, 0o644);
      this._runsFp = await this._statFingerprint(this.runsPath);
      await this._recordSyncProvenance('runs', nowIso);
    });
  }

  getAllSecretValues() {
    const list = [];
    for (const pool of Object.values(this.secrets.keys)) {
      for (const item of pool || []) {
        if (item?.secret) list.push(item.secret);
      }
    }
    for (const cred of Object.values(this.secrets.balanceCredentials || {})) {
      if (cred?.systemAccessToken) list.push(cred.systemAccessToken);
    }
    return list;
  }

  getExpandedSecretVariants() {
    if (!this._cachedSecretVariants) {
      this._cachedSecretVariants = expandSecretVariants(this.getAllSecretValues());
    }
    return this._cachedSecretVariants;
  }

  getConfig() {
    return structuredClone(this.config);
  }

  exportSafeConfig(pluginVersion = DEFAULT_VERSION) {
    const exportedConfig = deepMergeConfig(createDefaultConfig(), this.config);
    delete exportedConfig.uiLanguage;
    return {
      format: BACKUP_FORMAT,
      schemaVersion: CONFIG_SCHEMA_VERSION,
      pluginVersion: String(pluginVersion || DEFAULT_VERSION),
      exportedAt: new Date().toISOString(),
      config: exportedConfig,
    };
  }

  _validateBackupPayload(raw, currentPluginVersion = DEFAULT_VERSION) {
    const paramErr = () => new Error('配置参数错误');
    const versionErr = () => new Error('低版本插件无法导入高版本插件配置');

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw paramErr();
    if (raw.format !== BACKUP_FORMAT) throw paramErr();
    if (raw.schemaVersion !== undefined) {
      if (typeof raw.schemaVersion !== 'number' || !Number.isInteger(raw.schemaVersion) || raw.schemaVersion < 1) {
        throw paramErr();
      }
      if (raw.schemaVersion > CONFIG_SCHEMA_VERSION) throw versionErr();
    }
    if (typeof raw.pluginVersion !== 'string' || !SEMVER_EXACT.test(raw.pluginVersion.trim())) {
      throw paramErr();
    }

    // Strict version guard: lower plugin version cannot import higher plugin version backup
    if (compareSemver(raw.pluginVersion.trim(), currentPluginVersion) > 0) {
      throw versionErr();
    }

    const cfg = raw.config;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw paramErr();
    if (typeof cfg.schemaVersion !== 'number' || !Number.isInteger(cfg.schemaVersion) || cfg.schemaVersion < 1) {
      throw paramErr();
    }
    if (cfg.schemaVersion > CONFIG_SCHEMA_VERSION) throw versionErr();

    // Reject accidental secret leakage inside backup payload
    const rawStr = JSON.stringify(cfg);
    if (containsSecretFragment(rawStr)) {
      throw paramErr();
    }

    // Validate providers
    if (!cfg.providers || typeof cfg.providers !== 'object' || Array.isArray(cfg.providers)) throw paramErr();
    if (
      HAS_BUILTIN &&
      (!Object.hasOwn(cfg.providers, BUILTIN_ID) || !cfg.providers[BUILTIN_ID] || typeof cfg.providers[BUILTIN_ID] !== 'object')
    ) {
      throw paramErr();
    }

    const seenNames = new Set();
    const subCliCounts = new Map();
    for (const [id, p] of Object.entries(cfg.providers)) {
      if (isForbiddenKey(id) || !id.trim() || RESERVED_PROVIDER_IDS.has(id.trim().toLowerCase())) throw paramErr();
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw paramErr();
      if ('secret' in p || 'apiKey' in p || 'keys' in p || 'systemAccessToken' in p) throw paramErr();
      if (typeof p.name !== 'string' || !p.name.trim() || p.name.trim().length > 40) throw paramErr();
      const effectiveName = HAS_BUILTIN && id === BUILTIN_ID ? BUILTIN_NAME : p.name.trim();
      const nameKey = effectiveName.toLowerCase();
      if (seenNames.has(nameKey)) throw paramErr();
      seenNames.add(nameKey);

      if (typeof p.cli !== 'string' || !VALID_PROVIDER_CLIS.has(p.cli)) throw paramErr();
      if (HAS_BUILTIN && id === BUILTIN_ID && p.cli !== BUILTIN_CLI) throw paramErr();
      if (HAS_BUILTIN && id !== BUILTIN_ID && p.cli === BUILTIN_CLI) throw paramErr();
      if (p.templateId !== undefined && typeof p.templateId !== 'string') throw paramErr();
      const effectiveTplId = (String(p.templateId ?? '').trim() || id).trim().toLowerCase();
      if (HAS_BUILTIN && id !== BUILTIN_ID && effectiveTplId === BUILTIN_TEMPLATE_ID) throw paramErr();
      const effectiveTpl =
        effectiveTplId && effectiveTplId !== 'custom' ? lookupTemplate(effectiveTplId) : null;
      if (effectiveTpl?.kind === 'subscription' && (p.kind !== 'subscription' || p.cli !== effectiveTpl.cli)) {
        throw paramErr();
      }
      for (const optSub of OPTIONAL_SUB_CLI_SET) {
        if (p.cli === optSub || effectiveTpl?.cli === optSub) {
          const nextCount = (subCliCounts.get(optSub) || 0) + 1;
          subCliCounts.set(optSub, nextCount);
          if (nextCount > 1) throw paramErr();
        }
      }

      const expectedKind = ALL_SUB_CLI_SET.has(p.cli) ? 'subscription' : 'payg';
      if (p.kind !== expectedKind) throw paramErr();

      if (ALL_SUB_CLI_SET.has(p.cli) && p.cli !== 'opencode') {
        if ((p.baseUrl !== undefined && p.baseUrl !== '') || (p.defaultBaseUrl !== undefined && p.defaultBaseUrl !== '') || (p.consoleUrl !== undefined && p.consoleUrl !== '')) {
          throw paramErr();
        }
      }

      if (typeof p.wireApi !== 'string' || !VALID_WIRE_APIS.has(p.wireApi)) throw paramErr();

      if (p.baseUrl !== undefined && p.baseUrl !== '') {
        if (typeof p.baseUrl !== 'string') throw paramErr();
        if (!parseSafeHttpUrl(p.baseUrl)) throw paramErr();
        if (isPackyConsoleUrl(p.baseUrl)) throw paramErr();
      }
      if (p.defaultBaseUrl !== undefined && p.defaultBaseUrl !== '') {
        if (typeof p.defaultBaseUrl !== 'string') throw paramErr();
        if (!parseSafeHttpUrl(p.defaultBaseUrl)) throw paramErr();
        if (isPackyConsoleUrl(p.defaultBaseUrl)) throw paramErr();
      }
      if (p.consoleUrl !== undefined && p.consoleUrl !== '') {
        if (typeof p.consoleUrl !== 'string') throw paramErr();
        if (!parseSafeHttpUrl(p.consoleUrl)) throw paramErr();
      }
      if (p.tokenGroup !== undefined && (typeof p.tokenGroup !== 'string' || p.tokenGroup.length > 40)) {
        throw paramErr();
      }
      if (p.unifiedGroups !== undefined && typeof p.unifiedGroups !== 'boolean') {
        throw paramErr();
      }
      if (
        p.balanceUserId !== undefined &&
        (typeof p.balanceUserId !== 'string' ||
          p.balanceUserId.length > 40 ||
          CONTROL_OR_WS_RE.test(p.balanceUserId.trim()))
      ) {
        throw paramErr();
      }
      if (p.enabled !== undefined && typeof p.enabled !== 'boolean') throw paramErr();
      if (p.endpointFailover !== undefined && typeof p.endpointFailover !== 'boolean') throw paramErr();
      if (p.disableGitInstructions !== undefined && typeof p.disableGitInstructions !== 'boolean') throw paramErr();
      if (p.disable1mContext !== undefined && typeof p.disable1mContext !== 'boolean') throw paramErr();

      if (p.timeoutSec !== undefined) {
        if (typeof p.timeoutSec !== 'number' || !Number.isFinite(p.timeoutSec) || p.timeoutSec < 30 || p.timeoutSec > 1800) {
          throw paramErr();
        }
      }
      if (p.planSandbox !== undefined && p.planSandbox !== 'read-only') throw paramErr();
      if (p.implementSandbox !== undefined && p.implementSandbox !== 'workspace-write' && p.implementSandbox !== 'read-only') {
        throw paramErr();
      }
      if (p.rotationMode !== undefined && p.rotationMode !== 'ordered' && p.rotationMode !== 'round_robin') {
        throw paramErr();
      }
      if (p.agyAllowCreditOverages !== undefined && typeof p.agyAllowCreditOverages !== 'boolean') {
        throw paramErr();
      }
      if (p.agyExecMode !== undefined && (typeof p.agyExecMode !== 'string' || !VALID_AGY_EXEC_MODES.has(p.agyExecMode))) {
        throw paramErr();
      }
      if (p.defaultModel !== undefined && typeof p.defaultModel !== 'string') throw paramErr();
      if (p.quotaGroupOverride !== undefined && typeof p.quotaGroupOverride !== 'string') throw paramErr();
      if (p.fetchedModels !== undefined && (!Array.isArray(p.fetchedModels) || p.fetchedModels.some((m) => typeof m !== 'string'))) {
        throw paramErr();
      }
      if (p.selectedModels !== undefined && (!Array.isArray(p.selectedModels) || p.selectedModels.some((m) => typeof m !== 'string'))) {
        throw paramErr();
      }
      if (p.groupModels !== undefined) {
        if (!p.groupModels || typeof p.groupModels !== 'object' || Array.isArray(p.groupModels)) {
          throw paramErr();
        }
        const entries = Object.entries(p.groupModels);
        if (entries.length > MAX_PROVIDER_MODEL_GROUPS) throw paramErr();
        for (const [gk, gv] of entries) {
          if (isForbiddenKey(gk) || !gk.trim() || gk.length > 40) throw paramErr();
          if (!gv || typeof gv !== 'object' || Array.isArray(gv)) throw paramErr();
          if ('secret' in gv || 'apiKey' in gv || 'keys' in gv || 'systemAccessToken' in gv) throw paramErr();
          if (gv.fetchedModels !== undefined && (!Array.isArray(gv.fetchedModels) || gv.fetchedModels.some((m) => typeof m !== 'string'))) {
            throw paramErr();
          }
          if (gv.selectedModels !== undefined && (!Array.isArray(gv.selectedModels) || gv.selectedModels.some((m) => typeof m !== 'string'))) {
            throw paramErr();
          }
        }
      }
    }

    // Validate routing
    if (!cfg.routing || typeof cfg.routing !== 'object' || Array.isArray(cfg.routing)) throw paramErr();
    if (
      cfg.routing.planMode !== undefined &&
      (typeof cfg.routing.planMode !== 'string' || !VALID_PLAN_MODE_SET.has(cfg.routing.planMode))
    ) {
      throw paramErr();
    }
    if (
      cfg.routing.implementMode !== undefined &&
      (typeof cfg.routing.implementMode !== 'string' || !VALID_IMPLEMENT_MODE_SET.has(cfg.routing.implementMode))
    ) {
      throw paramErr();
    }
    for (const field of ['maxParallel', 'planConcurrency', 'implementConcurrency']) {
      const v = cfg.routing[field];
      if (
        v !== undefined &&
        (typeof v !== 'number' ||
          !Number.isInteger(v) ||
          v < MIN_MAX_PARALLEL ||
          v > MAX_MAX_PARALLEL)
      ) {
        throw paramErr();
      }
    }
    if (cfg.routing.stagePrompts !== undefined) {
      validateStagePromptsPatch(cfg.routing.stagePrompts);
    }
    if (cfg.routing.scenarioPresets !== undefined) {
      validateScenarioPresetsList(cfg.routing.scenarioPresets);
    }
    if (cfg.routing.quotaCardOrder !== undefined) {
      validateQuotaCardOrder(cfg.routing.quotaCardOrder);
    }
    if (cfg.routing.providerQuotaOrder !== undefined) {
      const pqOrderErr = validateProviderQuotaOrder(cfg.routing.providerQuotaOrder);
      if (pqOrderErr) throw new Error(pqOrderErr);
    }
    for (const stage of ['plan', 'implement', ...extraRoutingStages]) {
      if (stage !== 'plan' && stage !== 'implement' && cfg.routing[stage] === undefined) {
        continue;
      }
      if (!Array.isArray(cfg.routing[stage])) throw paramErr();
      for (const slot of cfg.routing[stage]) {
        if (!slot || typeof slot !== 'object' || Array.isArray(slot)) throw paramErr();
        if (
          typeof slot.providerId !== 'string' ||
          isForbiddenKey(slot.providerId) ||
          !Object.hasOwn(cfg.providers, slot.providerId)
        ) {
          throw paramErr();
        }
        if (slot.model !== undefined && typeof slot.model !== 'string') throw paramErr();
        if (slot.quotaGroup !== undefined && typeof slot.quotaGroup !== 'string') throw paramErr();
        if (slot.tokenGroup !== undefined && (typeof slot.tokenGroup !== 'string' || slot.tokenGroup.length > 40)) {
          throw paramErr();
        }
        if (slot.enabled !== undefined && typeof slot.enabled !== 'boolean') throw paramErr();
        if (slot.label !== undefined && typeof slot.label !== 'string') throw paramErr();
        if (slot.runner !== undefined && (typeof slot.runner !== 'string' || !VALID_SLOT_RUNNERS.has(slot.runner))) {
          throw paramErr();
        }
        if (
          slot.effort !== undefined &&
          (typeof slot.effort !== 'string' || !VALID_SLOT_EFFORT_SET.has(slot.effort.trim().toLowerCase()))
        ) {
          throw paramErr();
        }
      }
    }

    // Validate failover bounds
    if (!cfg.failover || typeof cfg.failover !== 'object' || Array.isArray(cfg.failover)) throw paramErr();
    const bounds = {
      agyReservePercent: [0, 50],
      agyUsageCacheSec: [30, 3600],
      rateLimitCooldownSec: [5, 3600],
      networkCooldownSec: [5, 1800],
      quotaExhaustedCooldownSec: [60, 86400],
      maxProviderSwitches: [1, 10],
      maxKeyRetriesPerProvider: [1, 10],
      maxReviewRounds: [1, 5],
    };
    for (const [k, [min, max]] of Object.entries(bounds)) {
      if (cfg.failover[k] !== undefined) {
        const v = cfg.failover[k];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw paramErr();
      }
    }

    // Validate cliPaths if present (allow valid POSIX or Windows absolute paths for cross-OS backup portability;
    // foreign-OS paths are automatically reset to '' in deepMergeConfig)
    if (cfg.cliPaths !== undefined) {
      if (!cfg.cliPaths || typeof cfg.cliPaths !== 'object' || Array.isArray(cfg.cliPaths)) throw paramErr();
      for (const [cliId, pVal] of Object.entries(cfg.cliPaths)) {
        if (!VALID_CLI_PATH_IDS.has(cliId) || typeof pVal !== 'string') throw paramErr();
        if (pVal.trim() && !validateConfiguredCliPath(pVal, process.platform, { allowAnyOs: true }).ok) throw paramErr();
      }
    }

    // Validate colabMonitor if present
    if (cfg.colabMonitor !== undefined) {
      if (!cfg.colabMonitor || typeof cfg.colabMonitor !== 'object' || Array.isArray(cfg.colabMonitor)) {
        throw paramErr();
      }
      const cm = cfg.colabMonitor;
      if (cm.enabled !== undefined && typeof cm.enabled !== 'boolean') throw paramErr();
      if (cm.authMode !== undefined && !VALID_COLAB_AUTH_MODES.has(cm.authMode)) throw paramErr();
      if (cm.lowBalanceThreshold !== undefined) {
        if (
          typeof cm.lowBalanceThreshold !== 'number' ||
          !Number.isFinite(cm.lowBalanceThreshold) ||
          cm.lowBalanceThreshold < 0 ||
          cm.lowBalanceThreshold > MAX_COLAB_LOW_BALANCE_THRESHOLD
        ) {
          throw paramErr();
        }
      }
      if (cm.idleWarnMinutes !== undefined) {
        if (
          typeof cm.idleWarnMinutes !== 'number' ||
          !Number.isFinite(cm.idleWarnMinutes) ||
          cm.idleWarnMinutes < 0 ||
          cm.idleWarnMinutes > MAX_COLAB_IDLE_MINUTES
        ) {
          throw paramErr();
        }
      }
      if (cm.idleAutoStopMinutes !== undefined) {
        if (
          typeof cm.idleAutoStopMinutes !== 'number' ||
          !Number.isFinite(cm.idleAutoStopMinutes) ||
          cm.idleAutoStopMinutes < 0 ||
          cm.idleAutoStopMinutes > MAX_COLAB_IDLE_MINUTES
        ) {
          throw paramErr();
        }
      }
      if (cm.driveDirectUpload !== undefined) {
        if (!cm.driveDirectUpload || typeof cm.driveDirectUpload !== 'object' || Array.isArray(cm.driveDirectUpload)) {
          throw paramErr();
        }
        const du = cm.driveDirectUpload;
        if (du.enabled !== undefined && typeof du.enabled !== 'boolean') throw paramErr();
        if (du.quotaProject !== undefined) {
          if (typeof du.quotaProject !== 'string') throw paramErr();
          const qp = du.quotaProject.trim();
          if (qp && !COLAB_QUOTA_PROJECT_RE.test(qp)) throw paramErr();
        }
        if (du.folderId !== undefined) {
          if (typeof du.folderId !== 'string') throw paramErr();
          const fid = du.folderId.trim();
          if (fid && !COLAB_DRIVE_ID_RE.test(fid)) throw paramErr();
        }
        if (du.folderName !== undefined) {
          if (typeof du.folderName !== 'string' || /[\0-\x1f\x7f]/u.test(du.folderName) || du.folderName.trim().length > 100) {
            throw paramErr();
          }
        }
      }
      if (cm.presets !== undefined) {
        if (!Array.isArray(cm.presets) || cm.presets.length > MAX_COLAB_PRESETS) throw paramErr();
        for (const p of cm.presets) {
          try {
            validateColabPresetItem(p, { requireValidFields: true });
          } catch {
            throw paramErr();
          }
          if (p.enabled !== undefined && typeof p.enabled !== 'boolean') throw paramErr();
          if (p.sessionName !== undefined && typeof p.sessionName !== 'string') throw paramErr();
          if (p.driveFolderId !== undefined && typeof p.driveFolderId !== 'string') throw paramErr();
          if (p.taskPrompt !== undefined && (typeof p.taskPrompt !== 'string' || p.taskPrompt.length > 1200)) {
            throw paramErr();
          }
        }
        const dupId = findDuplicateColabPresetId(cm.presets);
        if (dupId) {
          throw new Error(`Duplicate preset ID in import JSON: "${dupId}".`);
        }
        const conflict = findColabPresetKeywordConflict(normalizeColabPresets(cm.presets, []));
        if (conflict) {
          throw new Error(formatColabPresetConflictError(conflict));
        }
      }
    }

    // Validate preferHomebrew if present
    if (cfg.preferHomebrew !== undefined && typeof cfg.preferHomebrew !== 'boolean') {
      throw paramErr();
    }

    // Validate updater if present
    if (cfg.updater !== undefined) {
      if (!cfg.updater || typeof cfg.updater !== 'object' || Array.isArray(cfg.updater)) throw paramErr();
      if (cfg.updater.repo !== undefined) {
        if (typeof cfg.updater.repo !== 'string') throw paramErr();
        if (cfg.updater.repo.trim() && !parseGithubRepo(cfg.updater.repo)) throw paramErr();
      }
      if (cfg.updater.channel !== undefined && cfg.updater.channel !== 'stable' && cfg.updater.channel !== 'prerelease') {
        throw paramErr();
      }
    }

    // Validate uiLanguage if present
    if (cfg.uiLanguage !== undefined && (typeof cfg.uiLanguage !== 'string' || !VALID_LANGUAGES.has(cfg.uiLanguage))) {
      throw paramErr();
    }
    if (
      cfg.uiLanguageSource !== undefined &&
      (typeof cfg.uiLanguageSource !== 'string' || !LEGACY_UI_LANGUAGE_SOURCES.has(cfg.uiLanguageSource))
    ) {
      throw paramErr();
    }
    if (cfg.lastClientLocale !== undefined) {
      if (typeof cfg.lastClientLocale !== 'string' || cfg.lastClientLocale.length > 64) {
        throw paramErr();
      }
      const trimmedLocale = cfg.lastClientLocale.trim();
      if (trimmedLocale && !parseLocaleTag(trimmedLocale)) {
        throw paramErr();
      }
    }

    // Validate logging if present
    if (cfg.logging !== undefined) {
      if (!cfg.logging || typeof cfg.logging !== 'object' || Array.isArray(cfg.logging)) throw paramErr();
      const lg = cfg.logging;
      if (lg.enabled !== undefined && typeof lg.enabled !== 'boolean') throw paramErr();
      if (lg.level !== undefined && (typeof lg.level !== 'string' || !VALID_LOG_LEVELS.has(lg.level))) throw paramErr();
      if (lg.retentionHours !== undefined) {
        if (
          typeof lg.retentionHours !== 'number' ||
          !Number.isInteger(lg.retentionHours) ||
          lg.retentionHours < MIN_LOG_RETENTION_HOURS ||
          lg.retentionHours > MAX_LOG_RETENTION_HOURS
        ) {
          throw paramErr();
        }
      }
      if (
        lg.dir !== undefined &&
        (typeof lg.dir !== 'string' || !isValidLogDir(lg.dir, { allowAnyOs: !isHostAbsoluteDir(lg.dir) }))
      ) {
        throw paramErr();
      }
    }

    // Validate triggerMode if present (legacy backups without it remain valid)
    if (cfg.triggerMode !== undefined && cfg.triggerMode !== 'keywords' && cfg.triggerMode !== 'global') {
      throw paramErr();
    }

    if (routingExtension?.validateBackup) {
      routingExtension.validateBackup(cfg, paramErr);
    }
    if (configExtension?.validateBackup) {
      configExtension.validateBackup(cfg, paramErr);
    }

    // Validate triggers if present
    if (cfg.triggers !== undefined) {
      if (!Array.isArray(cfg.triggers) || cfg.triggers.length > MAX_TRIGGER_COUNT) throw paramErr();
      const seenPhrases = new Set();
      let hasBuiltin = false;
      for (const item of cfg.triggers) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw paramErr();
        if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw paramErr();
        if (item.builtin !== undefined && typeof item.builtin !== 'boolean') throw paramErr();
        let validPhrase;
        try {
          validPhrase = validateTriggerPhrase(item.phrase);
        } catch {
          throw paramErr();
        }
        const key = validPhrase.toLowerCase();
        if (seenPhrases.has(key)) throw paramErr();
        seenPhrases.add(key);
        if (item.id === DEFAULT_TRIGGER_ID || item.builtin === true || key === 'model scheduler') {
          hasBuiltin = true;
        }
      }
      if (!hasBuiltin && cfg.triggers.length >= MAX_TRIGGER_COUNT) {
        throw paramErr();
      }
      if (measureSkillDescLen(cfg.triggers) > MAX_SKILL_DESCRIPTION_LENGTH) {
        throw paramErr();
      }
    }

    return cfg;
  }

  async addTrigger(rawPhrase) {
    const phrase = validateTriggerPhrase(rawPhrase);
    return this._mutateConfig(() => {
      const list = normalizeTriggers(this.config.triggers);
      if (list.length >= MAX_TRIGGER_COUNT) {
        throw new Error(`最多可配置 ${MAX_TRIGGER_COUNT} 个触发词`);
      }
      const lower = phrase.toLowerCase();
      if (list.some((t) => t.phrase.toLowerCase() === lower)) {
        throw new Error(`触发词「${phrase}」已存在`);
      }
      const entry = {
        id: `trg-${randomUUID().slice(0, 8)}`,
        phrase,
        enabled: true,
        builtin: false,
      };
      const nextList = [...list, entry];
      if (measureSkillDescLen(nextList) > MAX_SKILL_DESCRIPTION_LENGTH) {
        throw new Error(`触发词总长度超出官方技能描述上限（${MAX_SKILL_DESCRIPTION_LENGTH} 字符）`);
      }
      this.config.triggers = nextList;
      return structuredClone(this.config.triggers);
    });
  }

  async toggleTrigger(id, enabled) {
    return this._mutateConfig(() => {
      const list = normalizeTriggers(this.config.triggers);
      const item = list.find((t) => t.id === id);
      if (!item) throw new Error('触发词不存在');
      item.enabled = Boolean(enabled);
      if (item.enabled && measureSkillDescLen(list) > MAX_SKILL_DESCRIPTION_LENGTH) {
        throw new Error(`触发词总长度超出官方技能描述上限（${MAX_SKILL_DESCRIPTION_LENGTH} 字符）`);
      }
      this.config.triggers = list;
      return structuredClone(this.config.triggers);
    });
  }

  async deleteTrigger(id) {
    if (id === DEFAULT_TRIGGER_ID) {
      throw new Error('默认触发词「Model Scheduler」不可删除');
    }
    return this._mutateConfig(() => {
      const list = normalizeTriggers(this.config.triggers);
      const next = list.filter((t) => t.id !== id);
      if (next.length === list.length) throw new Error('触发词不存在');
      this.config.triggers = next;
      return structuredClone(this.config.triggers);
    });
  }

  async updateTriggerMode(mode) {
    if (mode !== 'keywords' && mode !== 'global') {
      throw new Error('触发模式参数错误');
    }
    return this._mutateConfig(() => {
      this.config.triggerMode = mode;
      return this.config.triggerMode;
    });
  }

  // Platform-specific trigger/yield config methods are attached by adapter profiles via configExtension.attachMethods.

  async updateLogging(patch = {}) {
    if (!patch || typeof patch !== 'object') throw new Error('配置参数错误');
    if (patch.dir !== undefined && !isValidLogDir(patch.dir)) {
      throw new Error('日志目录必须为空（默认路径）或合法的本机绝对路径');
    }
    if (patch.level !== undefined && !VALID_LOG_LEVELS.has(String(patch.level).toLowerCase())) {
      throw new Error('日志等级仅支持 info / warn / error');
    }
    return this._mutateConfig(() => {
      this.config.logging = normalizeLoggingConfig(patch, this.config.logging);
      return structuredClone(this.config.logging);
    });
  }

  async updatePreferHomebrew(preferHomebrew) {
    if (typeof preferHomebrew !== 'boolean') {
      throw new Error('配置参数错误');
    }
    return this._mutateConfig(() => {
      this.config.preferHomebrew = preferHomebrew;
      return this.config.preferHomebrew;
    });
  }

  async updateUiLanguage(language) {
    if (typeof language !== 'string' || !VALID_LANGUAGES.has(language)) {
      throw new Error('配置参数错误');
    }
    return this._mutateConfig(() => {
      this.config.uiLanguage = language;
      return this.getConfig();
    });
  }

  async importSafeConfig(raw, { currentPluginVersion = DEFAULT_VERSION } = {}) {
    const validatedConfig = this._validateBackupPayload(raw, currentPluginVersion);
    return this._mutateConfigAndSecrets(() => {
      const previousConfig = this.config;
      this.config = deepMergeConfig(createDefaultConfig(), validatedConfig);
      // Never import language configuration from backups; always keep local language preference.
      this.config.uiLanguage = previousConfig.uiLanguage;
      // Preserve local Colab configuration when importing legacy or empty-Colab full backups
      // so restoring an older snapshot never silently wipes saved presets or Drive settings.
      const prevColab = previousConfig.colabMonitor;
      const incomingColab = validatedConfig.colabMonitor;
      if (incomingColab === undefined && prevColab && typeof prevColab === 'object') {
        this.config.colabMonitor = normalizeColabMonitor(prevColab);
      } else if (incomingColab && typeof incomingColab === 'object' && prevColab && typeof prevColab === 'object') {
        const hasIncomingPresets = Array.isArray(incomingColab.presets) && incomingColab.presets.length > 0;
        const hasPrevPresets = Array.isArray(prevColab.presets) && prevColab.presets.length > 0;
        if (!hasIncomingPresets && hasPrevPresets) {
          this.config.colabMonitor.presets = structuredClone(prevColab.presets);
        }
        const prevDrive = prevColab.driveDirectUpload;
        const prevDriveConfigured = Boolean(
          prevDrive &&
            typeof prevDrive === 'object' &&
            (prevDrive.enabled ||
              String(prevDrive.quotaProject || '').trim() ||
              String(prevDrive.folderId || '').trim()),
        );
        const incomingDrive = incomingColab.driveDirectUpload;
        const incomingDriveEmpty =
          incomingDrive === undefined ||
          (incomingColab.enabled !== true &&
            incomingDrive &&
            typeof incomingDrive === 'object' &&
            !incomingDrive.enabled &&
            !String(incomingDrive.quotaProject || '').trim() &&
            !String(incomingDrive.folderId || '').trim());
        if (prevDriveConfigured && incomingDriveEmpty) {
          this.config.colabMonitor.driveDirectUpload = structuredClone(prevDrive);
        }
      }
      // Routing/provider definitions may have changed: drop stale provider cooldowns.
      this.providerCooldowns.clear();
      const secretsDirty = this._clampSingleKeySubscriptionPoolsInPlace();
      return { configDirty: true, secretsDirty, value: this.getConfig() };
    });
  }

  // ---- Dynamic Provider CRUD with Unique Name Validation ----

  validateProviderName(rawName, excludeId = '') {
    const trimmed = String(rawName ?? '').trim();
    if (!trimmed) throw new Error('渠道名称不能为空');
    if (trimmed.length > 40) throw new Error('渠道名称不能超过 40 个字符');
    const lower = trimmed.toLowerCase();
    for (const p of Object.values(this.config.providers)) {
      if (excludeId && p.id === excludeId) continue;
      if (String(p.name ?? '').trim().toLowerCase() === lower) {
        throw new Error(`渠道名称「${trimmed}」已存在，请使用其他名称`);
      }
    }
    return trimmed;
  }

  _applyProviderPatchUnlocked(providerId, patch, options = {}) {
    if (isForbiddenKey(providerId)) throw new Error(`Unknown provider: ${providerId}`);
    const current = ownProvider(this.config.providers, providerId);
    if (!current) throw new Error(`Unknown provider: ${providerId}`);
    const clean = { ...patch };
    delete clean.apiKey;
    delete clean.secret;
    delete clean.keys;
    delete clean.systemAccessToken;
    delete clean.id;
    delete clean.builtin;
    delete clean.defaultBaseUrl;
    delete clean.templateId;
    if ('fetchedModels' in clean && !Array.isArray(clean.fetchedModels)) {
      delete clean.fetchedModels;
    }
    if ('selectedModels' in clean && !Array.isArray(clean.selectedModels)) {
      delete clean.selectedModels;
    }
    if ('groupModels' in clean) {
      if (!clean.groupModels || typeof clean.groupModels !== 'object' || Array.isArray(clean.groupModels)) {
        delete clean.groupModels;
      } else {
        clean.groupModels = sanitizeGroupModelsMap(clean.groupModels);
      }
    }
    if ('rotationMode' in clean && clean.rotationMode !== 'ordered' && clean.rotationMode !== 'round_robin') {
      delete clean.rotationMode;
    }
    if ('agyAllowCreditOverages' in clean && typeof clean.agyAllowCreditOverages !== 'boolean') {
      throw new Error('配置参数错误');
    }
    if ('agyExecMode' in clean && (typeof clean.agyExecMode !== 'string' || !VALID_AGY_EXEC_MODES.has(clean.agyExecMode))) {
      throw new Error('配置参数错误');
    }

    if (current.builtin) {
      delete clean.name;
      delete clean.cli;
      delete clean.kind;
      delete clean.baseUrl;
    } else {
      if ('name' in clean) {
        clean.name = this.validateProviderName(clean.name, providerId);
      }
      if (current.kind === 'subscription' || ALL_SUB_CLI_SET.has(current.cli)) {
        delete clean.cli;
        delete clean.kind;
        if (current.cli !== 'opencode') {
          delete clean.baseUrl;
          delete clean.consoleUrl;
          delete clean.tokenGroup;
          delete clean.balanceUserId;
          delete clean.wireApi;
        }
      } else if ('cli' in clean) {
        const nextCli = normalizeCli(clean.cli, current.cli);
        if (HAS_BUILTIN && nextCli === BUILTIN_CLI) throw new Error(ERR_BIND_BUILTIN);
        if (OPTIONAL_SUB_CLI_SET.has(nextCli)) throw new Error(ERR_BIND_SUB(nextCli));
        clean.cli = nextCli;
        clean.kind = 'payg';
      }
      if ('baseUrl' in clean) {
        if (String(clean.baseUrl ?? '').trim() && !parseSafeHttpUrl(clean.baseUrl)) {
          throw new Error('Base URL 格式无效或指向禁止的地址');
        }
        assertNotPackyConsoleUrl(clean.baseUrl);
        clean.baseUrl = normalizeCustomBaseUrl(current.defaultBaseUrl, clean.baseUrl);
      }
      if ('consoleUrl' in clean && String(clean.consoleUrl ?? '').trim() && !parseSafeHttpUrl(clean.consoleUrl)) {
        throw new Error('控制台地址格式无效或指向禁止的地址');
      }
    }

    let nextDefaultBaseUrl = current.defaultBaseUrl;
    if ('wireApi' in clean) {
      clean.wireApi = normalizeWireApi(clean.wireApi, current.wireApi);
      if (!current.builtin && current.templateId && current.templateId !== 'custom') {
        const tpl = lookupTemplate(current.templateId);
        const wireMappedUrl = resolveTemplateDefaultBaseUrl(tpl, clean.wireApi);
        if (wireMappedUrl) {
          nextDefaultBaseUrl = wireMappedUrl;
        }
      }
    }

    if (!current.builtin && 'baseUrl' in clean) {
      clean.baseUrl = normalizeCustomBaseUrl(nextDefaultBaseUrl, clean.baseUrl);
    }

    if ('tokenGroup' in clean && String(clean.tokenGroup ?? '').trim()) {
      clean.unifiedGroups = false;
    }

    const updated = sanitizeProviderRecord(providerId, {
      ...current,
      ...clean,
      defaultBaseUrl: nextDefaultBaseUrl,
    });
    this.config.providers[providerId] = updated;
    if (!options?.preserveCooldowns) {
      this.clearProviderCooldown(providerId);
    }
    return structuredClone(updated);
  }

  async addProvider({
    templateId = 'custom',
    name,
    baseUrl = '',
    wireApi,
    cli,
    tokenGroup,
    consoleUrl,
    endpointFailover,
    timeoutSec = 300,
  } = {}) {
    if (String(baseUrl ?? '').trim() && !parseSafeHttpUrl(baseUrl)) {
      throw new Error('Base URL 格式无效或指向禁止的地址');
    }
    if (consoleUrl !== undefined && String(consoleUrl ?? '').trim() && !parseSafeHttpUrl(consoleUrl)) {
      throw new Error('控制台地址格式无效或指向禁止的地址');
    }
    assertNotPackyConsoleUrl(baseUrl);

    const tpl = templateId && templateId !== 'custom' ? lookupTemplate(templateId) : null;
    const effectiveCli = tpl?.kind === 'subscription' ? tpl.cli : normalizeCli(cli, tpl?.cli || 'auto');
    if (HAS_BUILTIN && effectiveCli === BUILTIN_CLI) {
      throw new Error(ERR_ADD_BUILTIN);
    }
    if (OPTIONAL_SUB_CLI_SET.has(effectiveCli) && tpl?.cli !== effectiveCli) {
      throw new Error(ERR_BIND_SUB(effectiveCli));
    }

    return this._mutateConfigAndSecrets(() => {
      if (
        OPTIONAL_SUB_CLI_SET.has(effectiveCli) &&
        Object.values(this.config.providers).some((p) => p?.cli === effectiveCli)
      ) {
        const subDisplayName = tpl?.name || (effectiveCli === 'opencode' ? 'OpenCode Go' : effectiveCli);
        throw new Error(ERR_ADD_SUB_DUP(subDisplayName));
      }
      const validName = this.validateProviderName(name || tpl?.name || '');
      const baseSlug = tpl?.id || slugifyId(validName);
      let id = baseSlug;
      let suffix = 2;
      while (
        Object.hasOwn(this.config.providers, id) ||
        Object.hasOwn(this.secrets.keys || {}, id) ||
        Object.hasOwn(this.secrets.balanceCredentials || {}, id) ||
        isForbiddenKey(id) ||
        RESERVED_PROVIDER_IDS.has(id)
      ) {
        id = `${baseSlug}-${suffix++}`;
      }

      const isNoUrlSub = tpl?.kind === 'subscription' && effectiveCli !== 'opencode';
      const defaultWire = tpl?.wireApi || (effectiveCli === 'claude' ? 'anthropic' : 'chat');
      const effectiveWire = isNoUrlSub ? defaultWire : normalizeWireApi(wireApi, defaultWire);
      const defaultBaseUrl = resolveTemplateDefaultBaseUrl(tpl, effectiveWire);
      const rawAddGroup = String(tokenGroup ?? tpl?.tokenGroup ?? '').trim();
      const provider = sanitizeProviderRecord(id, {
        name: validName,
        templateId: tpl?.id || 'custom',
        cli: effectiveCli,
        defaultBaseUrl,
        baseUrl,
        wireApi: effectiveWire,
        tokenGroup: rawAddGroup,
        ...(tpl?.unifiedGroups === true && !rawAddGroup ? { unifiedGroups: true } : {}),
        consoleUrl: consoleUrl ?? tpl?.consoleUrl ?? '',
        endpointFailover: endpointFailover ?? tpl?.endpointFailover,
        defaultModel: '',
        timeoutSec,
        enabled: true,
      });

      this.config.providers[id] = provider;
      let secretsDirty = false;
      if (provider.kind === 'payg' && !Array.isArray(this.secrets.keys[id])) {
        this.secrets.keys[id] = [];
        secretsDirty = true;
      }
      return {
        configDirty: true,
        secretsDirty,
        value: structuredClone(provider),
      };
    });
  }

  async updateProvider(providerId, patch, options = {}) {
    return this._mutateConfig(() => this._applyProviderPatchUnlocked(providerId, patch, options));
  }

  async deleteProvider(providerId) {
    if (isForbiddenKey(providerId)) throw new Error(`Unknown provider: ${providerId}`);
    return this._mutateConfigAndSecrets(() => {
      const current = ownProvider(this.config.providers, providerId);
      if (!current) throw new Error(`Unknown provider: ${providerId}`);
      if (current.builtin || (HAS_BUILTIN && providerId === BUILTIN_ID)) {
        throw new Error(ERR_DELETE_BUILTIN);
      }
      delete this.config.providers[providerId];
      for (const stage of ROUTING_STAGES) {
        this.config.routing[stage] = (this.config.routing[stage] || []).filter((s) => s.providerId !== providerId);
      }
      if (Array.isArray(this.config.routing.providerQuotaOrder)) {
        this.config.routing.providerQuotaOrder = this.config.routing.providerQuotaOrder.filter((id) => id !== providerId);
      }
      delete this.secrets.keys[providerId];
      delete this.secrets.roundRobinCursor[providerId];
      const cursorPrefix = `${providerId}:`;
      for (const ck of Object.keys(this.secrets.roundRobinCursor)) {
        if (ck.startsWith(cursorPrefix)) delete this.secrets.roundRobinCursor[ck];
      }
      if (this.secrets.balanceCredentials) {
        delete this.secrets.balanceCredentials[providerId];
      }
      this.clearProviderCooldown(providerId);
      return {
        configDirty: true,
        secretsDirty: true,
        value: this.getConfig(),
      };
    });
  }

  // ---- Balance Query Credentials (New-API / PackyCode System Access Token in secrets.json) ----

  getBalanceAuth(providerId) {
    const provider = ownProvider(this.config.providers, providerId);
    if (!provider) return null;
    const cred = ownValue(this.secrets.balanceCredentials || {}, providerId);
    const token = cred?.systemAccessToken || '';
    const userId = String(provider.balanceUserId ?? '').trim();
    const consoleUrl = String(provider.consoleUrl ?? '').trim();
    if (!token && !userId) return null;
    return { consoleUrl, systemAccessToken: token, userId };
  }

  getPublicBalanceAuth() {
    const out = {};
    for (const [pid, p] of Object.entries(this.config.providers)) {
      if (p.kind !== 'payg') continue;
      const token = this.secrets.balanceCredentials?.[pid]?.systemAccessToken || '';
      const userId = String(p.balanceUserId ?? '').trim();
      const consoleUrl = String(p.consoleUrl ?? '').trim();
      out[pid] = {
        configured: Boolean(token && userId),
        hasToken: Boolean(token),
        maskedToken: token ? maskKey(token) : '',
        userId,
        consoleUrl,
      };
    }
    return out;
  }

  async setBalanceCredentials(providerId, { systemAccessToken, userId, consoleUrl } = {}) {
    if (isForbiddenKey(providerId)) {
      throw new Error(`Provider "${providerId}" does not support console balance credentials.`);
    }
    let nextToken = null;
    if (typeof systemAccessToken === 'string') {
      const trimmed = systemAccessToken.trim();
      if (trimmed) {
        if (trimmed.length < 6) throw new Error('System Access Token is too short.');
        if (CONTROL_OR_WS_RE.test(trimmed)) {
          throw new Error('System Access Token contains invalid whitespace or control characters.');
        }
        nextToken = trimmed;
      }
    }
    const patch = {};
    if (typeof userId === 'string') {
      const trimmedUid = userId.trim();
      if (trimmedUid && CONTROL_OR_WS_RE.test(trimmedUid)) {
        throw new Error('User ID contains invalid whitespace or control characters.');
      }
      patch.balanceUserId = trimmedUid.slice(0, 40);
    }
    if (typeof consoleUrl === 'string') {
      const trimmedUrl = consoleUrl.trim();
      if (trimmedUrl) {
        const parsed = parseSafeHttpUrl(trimmedUrl);
        if (!parsed) throw new Error('控制台地址格式无效或指向禁止的地址');
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('控制台地址仅支持 http/https');
        }
        patch.consoleUrl = parsed.origin;
      } else {
        patch.consoleUrl = '';
      }
    }
    return this._mutateConfigAndSecrets(() => {
      const provider = ownProvider(this.config.providers, providerId);
      if (!provider || provider.kind !== 'payg') {
        throw new Error(`Provider "${providerId}" does not support console balance credentials.`);
      }
      const configDirty = Object.keys(patch).length > 0;
      if (configDirty) {
        this._applyProviderPatchUnlocked(providerId, patch, { preserveCooldowns: true });
      }
      let secretsDirty = false;
      if (nextToken) {
        if (!this.secrets.balanceCredentials) this.secrets.balanceCredentials = {};
        this.secrets.balanceCredentials[providerId] = { systemAccessToken: nextToken };
        secretsDirty = true;
      }
      return {
        configDirty,
        secretsDirty,
        value: this.getPublicBalanceAuth()[providerId],
      };
    });
  }

  async clearBalanceCredentials(providerId) {
    if (isForbiddenKey(providerId)) throw new Error(`Unknown provider: ${providerId}`);
    return this._mutateConfigAndSecrets(() => {
      const provider = ownProvider(this.config.providers, providerId);
      if (!provider) throw new Error(`Unknown provider: ${providerId}`);
      let secretsDirty = false;
      if (this.secrets.balanceCredentials && Object.hasOwn(this.secrets.balanceCredentials, providerId)) {
        delete this.secrets.balanceCredentials[providerId];
        secretsDirty = true;
      }
      let configDirty = false;
      if (provider.balanceUserId) {
        this._applyProviderPatchUnlocked(providerId, { balanceUserId: '' }, { preserveCooldowns: true });
        configDirty = true;
      }
      return {
        configDirty,
        secretsDirty,
        value: this.getPublicBalanceAuth()[providerId] || { configured: false, hasToken: false, maskedToken: '', userId: '', consoleUrl: '' },
      };
    });
  }

  async updateRouting(routingPatch, failoverPatch) {
    if (routingPatch !== undefined && routingPatch !== null) {
      if (typeof routingPatch !== 'object' || Array.isArray(routingPatch)) {
        throw new Error('配置参数错误');
      }
      if (
        'planMode' in routingPatch &&
        routingPatch.planMode !== undefined &&
        (typeof routingPatch.planMode !== 'string' || !VALID_PLAN_MODE_SET.has(routingPatch.planMode))
      ) {
        throw new Error('配置参数错误');
      }
      if (
        'implementMode' in routingPatch &&
        routingPatch.implementMode !== undefined &&
        (typeof routingPatch.implementMode !== 'string' ||
          !VALID_IMPLEMENT_MODE_SET.has(routingPatch.implementMode))
      ) {
        throw new Error('配置参数错误');
      }
      for (const field of ['maxParallel', 'planConcurrency', 'implementConcurrency']) {
        if (
          field in routingPatch &&
          routingPatch[field] !== undefined &&
          (typeof routingPatch[field] !== 'number' ||
            !Number.isInteger(routingPatch[field]) ||
            routingPatch[field] < MIN_MAX_PARALLEL ||
            routingPatch[field] > MAX_MAX_PARALLEL)
        ) {
          throw new Error('配置参数错误');
        }
      }
      if ('stagePrompts' in routingPatch && routingPatch.stagePrompts !== undefined) {
        validateStagePromptsPatch(routingPatch.stagePrompts);
      }
      if ('scenarioPresets' in routingPatch && routingPatch.scenarioPresets !== undefined) {
        validateScenarioPresetsList(routingPatch.scenarioPresets);
      }
      if ('quotaCardOrder' in routingPatch && routingPatch.quotaCardOrder !== undefined) {
        validateQuotaCardOrder(routingPatch.quotaCardOrder);
      }
      if (Object.hasOwn(routingPatch, 'providerQuotaOrder') && routingPatch.providerQuotaOrder !== undefined) {
        const pqOrderErr = validateProviderQuotaOrder(routingPatch.providerQuotaOrder);
        if (pqOrderErr) throw new Error(pqOrderErr);
      }
      if (routingExtension?.validatePatch) {
        routingExtension.validatePatch(routingPatch);
      }
    }
    return this._mutateConfig(() => {
      const nextRoutingPatch =
        routingExtension?.preparePatch
          ? routingExtension.preparePatch(routingPatch)
          : routingPatch;
      this.config = deepMergeConfig(this.config, {
        routing: nextRoutingPatch ?? this.config.routing,
        failover: failoverPatch ?? this.config.failover,
      });
      if (routingExtension?.afterMerge) {
        routingExtension.afterMerge(this.config.routing);
      }
      return {
        routing: structuredClone(this.config.routing),
        failover: structuredClone(this.config.failover),
      };
    });
  }

  async setCliPath(cliId, absolutePath) {
    if (isForbiddenKey(cliId) || !Object.hasOwn(this.config.cliPaths, cliId)) {
      throw new Error(`Unknown CLI: ${cliId}`);
    }
    const trimmed = String(absolutePath ?? '').trim();
    if (trimmed) {
      const check = validateConfiguredCliPath(trimmed);
      if (!check.ok) throw new Error(check.error || 'CLI path is invalid.');
    }
    return this._mutateConfig(() => {
      this.config.cliPaths[cliId] = trimmed;
      return structuredClone(this.config.cliPaths);
    });
  }

  async updateColabMonitor(patch = {}) {
    return this._mutateConfig(() => {
      const cur = normalizeColabMonitor(this.config.colabMonitor);
      if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
        if (patch.authMode !== undefined && !VALID_COLAB_AUTH_MODES.has(patch.authMode)) {
          throw new Error('Invalid Colab auth mode.');
        }
        if (patch.lowBalanceThreshold !== undefined) {
          const n = toFiniteNumericInput(patch.lowBalanceThreshold);
          if (!Number.isFinite(n) || n < 0 || n > MAX_COLAB_LOW_BALANCE_THRESHOLD) {
            throw new Error('Invalid Colab low balance threshold.');
          }
        }
        if (patch.idleWarnMinutes !== undefined) {
          const n = toFiniteNumericInput(patch.idleWarnMinutes);
          if (!Number.isFinite(n) || n < 0 || n > MAX_COLAB_IDLE_MINUTES) {
            throw new Error('Invalid Colab idle warning threshold.');
          }
        }
        if (patch.idleAutoStopMinutes !== undefined) {
          const n = toFiniteNumericInput(patch.idleAutoStopMinutes);
          if (!Number.isFinite(n) || n < 0 || n > MAX_COLAB_IDLE_MINUTES) {
            throw new Error('Invalid Colab idle auto-stop threshold.');
          }
        }
        if (patch.driveDirectUpload !== undefined) {
          if (!patch.driveDirectUpload || typeof patch.driveDirectUpload !== 'object' || Array.isArray(patch.driveDirectUpload)) {
            throw new Error('Invalid Drive direct upload settings.');
          }
          const du = patch.driveDirectUpload;
          if (du.quotaProject !== undefined && typeof du.quotaProject === 'string') {
            const qp = du.quotaProject.trim();
            if (qp && !COLAB_QUOTA_PROJECT_RE.test(qp)) {
              throw new Error('Invalid Google Cloud quota project ID.');
            }
          }
          if (du.folderId !== undefined && typeof du.folderId === 'string') {
            const fid = du.folderId.trim();
            if (fid && !COLAB_DRIVE_ID_RE.test(fid)) {
              throw new Error('Invalid Google Drive folder ID.');
            }
          }
        }
        if (patch.presets !== undefined) {
          if (!Array.isArray(patch.presets) || patch.presets.length > MAX_COLAB_PRESETS) {
            throw new Error(`Too many Colab presets (max ${MAX_COLAB_PRESETS}).`);
          }
          for (const p of patch.presets) {
            validateColabPresetItem(p, { requireValidFields: false });
          }
          const dupId = findDuplicateColabPresetId(patch.presets);
          if (dupId) {
            throw new Error(`Duplicate preset ID in import JSON: "${dupId}".`);
          }
        }
      }
      const nextCfg = normalizeColabMonitor(patch, cur);
      if (patch && typeof patch === 'object' && patch.presets !== undefined) {
        const conflict = findColabPresetKeywordConflict(nextCfg.presets);
        if (conflict) {
          throw new Error(formatColabPresetConflictError(conflict));
        }
      }
      this.config.colabMonitor = nextCfg;
      return structuredClone(this.config.colabMonitor);
    });
  }

  exportColabPresets(pluginVersion, { presetId = '' } = {}) {
    const all = normalizeColabPresets(this.config.colabMonitor?.presets, []);
    const targetId = String(presetId ?? '').trim();
    const selected = targetId ? all.filter((p) => p.id === targetId) : all;
    if (targetId && selected.length === 0) {
      throw new Error('Colab preset not found.');
    }
    return {
      format: COLAB_PRESETS_EXPORT_FORMAT,
      exportedAt: new Date().toISOString(),
      pluginVersion: String(pluginVersion || ''),
      presets: structuredClone(selected),
    };
  }

  async importColabPresets(rawInput, { mode = 'merge' } = {}) {
    let parsed = rawInput;
    if (typeof rawInput === 'string') {
      const trimmed = rawInput.trim();
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // Allow pasting full AI replies containing fenced ```json blocks (matches stage-prompts import).
        const fenceRe = /```(?:json|JSON)?[ \t]*\r?\n([\s\S]*?)```/gu;
        let lastValid = null;
        let lastFormatMatch = null;
        for (const match of trimmed.matchAll(fenceRe)) {
          const body = String(match[1] ?? '').trim();
          if (!body) continue;
          try {
            const candidate = JSON.parse(body);
            if (Array.isArray(candidate) || (candidate && typeof candidate === 'object')) {
              lastValid = candidate;
              if (candidate?.format === COLAB_PRESETS_EXPORT_FORMAT) {
                lastFormatMatch = candidate;
              }
            }
          } catch {
            // keep scanning other fenced blocks
          }
        }
        if (lastFormatMatch) parsed = lastFormatMatch;
        else if (lastValid) parsed = lastValid;
        else throw new Error('Invalid Colab preset JSON.');
      }
    }
    let incomingList;
    if (Array.isArray(parsed)) {
      incomingList = parsed;
    } else if (parsed && typeof parsed === 'object') {
      if ('format' in parsed || 'presets' in parsed) {
        if (parsed.format !== COLAB_PRESETS_EXPORT_FORMAT || !Array.isArray(parsed.presets)) {
          throw new Error('Invalid Colab preset JSON format.');
        }
        incomingList = parsed.presets;
      } else if (typeof parsed.name === 'string') {
        incomingList = [parsed];
      } else {
        throw new Error('Invalid Colab preset JSON format.');
      }
    } else {
      throw new Error('Invalid Colab preset JSON format.');
    }

    if (incomingList.length > MAX_COLAB_PRESETS) {
      throw new Error(`Too many Colab presets (max ${MAX_COLAB_PRESETS}).`);
    }
    for (const p of incomingList) {
      validateColabPresetItem(p, { requireValidFields: true });
    }
    const dupId = findDuplicateColabPresetId(incomingList);
    if (dupId) {
      throw new Error(`Duplicate preset ID in import JSON: "${dupId}".`);
    }
    const normalizedIncoming = normalizeColabPresets(incomingList, []);
    if (normalizedIncoming.length !== incomingList.length) {
      throw new Error('One or more Colab presets are invalid.');
    }
    const importMode = mode === 'replace' ? 'replace' : 'merge';

    return this._mutateConfig(() => {
      const cur = normalizeColabMonitor(this.config.colabMonitor);
      let nextPresets;
      let addedCount = 0;
      let updatedCount = 0;
      if (importMode === 'replace') {
        nextPresets = normalizedIncoming;
        addedCount = nextPresets.length;
      } else {
        nextPresets = cur.presets.map((p) => structuredClone(p));
        const indexById = new Map(nextPresets.map((p, i) => [p.id, i]));
        for (const p of normalizedIncoming) {
          if (indexById.has(p.id)) {
            nextPresets[indexById.get(p.id)] = structuredClone(p);
            updatedCount++;
          } else {
            nextPresets.push(structuredClone(p));
            indexById.set(p.id, nextPresets.length - 1);
            addedCount++;
          }
        }
        if (nextPresets.length > MAX_COLAB_PRESETS) {
          throw new Error(`Merged presets exceed maximum limit (${MAX_COLAB_PRESETS}).`);
        }
      }
      const conflict = findColabPresetKeywordConflict(nextPresets);
      if (conflict) {
        throw new Error(formatColabPresetConflictError(conflict));
      }
      this.config.colabMonitor = { ...cur, presets: nextPresets };
      return {
        presets: structuredClone(nextPresets),
        addedCount,
        updatedCount,
        totalCount: nextPresets.length,
      };
    });
  }

  async updateUpdater(patch = {}) {
    return this._mutateConfig(() => {
      const rawRepo = String(patch?.repo ?? this.config.updater.repo ?? '').trim();
      const normalizedRepo = rawRepo ? parseGithubRepo(rawRepo) : '';
      if (rawRepo && !normalizedRepo) {
        throw new Error('GitHub 仓库格式无效，请填写 owner/repo');
      }
      const defRepo = this.config.updater.defaultRepo;
      const channel =
        patch?.channel === undefined
          ? this.config.updater.channel === 'prerelease'
            ? 'prerelease'
            : 'stable'
          : patch.channel === 'prerelease'
            ? 'prerelease'
            : 'stable';
      this.config.updater = {
        ...this.config.updater,
        repo: normalizedRepo.toLowerCase() === defRepo.toLowerCase() ? '' : normalizedRepo,
        channel,
      };
      return structuredClone(this.config.updater);
    });
  }

  // ---- Pay-as-you-go & Single-Key OpenCode Go Key Management (never exposed to LLM) ----

  _requireKeyPool(providerId) {
    const provider = ownProvider(this.config.providers, providerId);
    if (!provider) {
      throw new Error(`Unknown provider: ${providerId}`);
    }
    if (HAS_BUILTIN && provider.cli === BUILTIN_CLI && provider.cli !== 'opencode') {
      throw new Error(ERR_NO_KEYS_BUILTIN(providerId));
    }
    if (provider.kind !== 'payg' && provider.cli !== 'opencode') {
      throw new Error(ERR_NO_KEYS_SUB(providerId, provider.name));
    }
    if (!Object.hasOwn(this.secrets.keys, providerId) || !Array.isArray(this.secrets.keys[providerId])) {
      this.secrets.keys[providerId] = [];
    }
    return { pool: this.secrets.keys[providerId], provider };
  }

  _requirePaygPool(providerId) {
    return this._requireKeyPool(providerId).pool;
  }

  getPublicKeys(providerId, now = Date.now()) {
    const mapPool = (pool = []) =>
      pool
        .filter((item) => item && typeof item === 'object')
        .map((item, index) => {
        const untilRaw = item.cooldownUntil ? Date.parse(item.cooldownUntil) : NaN;
        const hasCooldown = Boolean(item.cooldownUntil) && Number.isFinite(untilRaw);
        const cooldownMs = hasCooldown ? Math.max(0, untilRaw - now) : 0;
        const hasActiveCooldown = hasCooldown && untilRaw > now;
        const cooldownExpired = hasCooldown && untilRaw <= now;
        let effectiveStatus = item.status;
        let effectiveLastError = item.lastError ?? '';
        if (hasActiveCooldown) {
          // An active cooldown always wins for health/eligibility even if the stored
          // status field still says healthy/unknown (selection excludes on cooldownUntil).
          if (effectiveStatus !== 'invalid' && effectiveStatus !== 'exhausted') {
            effectiveStatus = 'cooldown';
          }
        } else if (
          (item.status === 'cooldown' && (!hasCooldown || cooldownExpired)) ||
          (item.status === 'exhausted' && cooldownExpired)
        ) {
          // Pure read-time recovery matching selectCandidateKeys() eligibility without mutating secrets in-place.
          effectiveStatus = 'healthy';
          effectiveLastError = '';
        }
        const outcomeCounts = computeKeyOutcomeCounts(item, now);
        return {
          id: item.id,
          index: index + 1,
          label: item.label,
          masked: maskKey(item.secret),
          enabled: item.enabled !== false,
          status: effectiveStatus || 'unknown',
          cooldownUntil: effectiveStatus === 'healthy' ? null : cooldownMs > 0 ? item.cooldownUntil : null,
          cooldownRemainingSec: Math.ceil(cooldownMs / 1000),
          lastLatencyMs: item.lastLatencyMs ?? null,
          lastCheckedAt: item.lastCheckedAt ?? null,
          lastError: effectiveLastError,
          successCount: outcomeCounts.successCount,
          failCount: outcomeCounts.failCount,
          tokenGroup: sanitizeKeyTokenGroups(item.tokenGroups, item.tokenGroup)[0] || '',
          tokenGroups: sanitizeKeyTokenGroups(item.tokenGroups, item.tokenGroup),
          groupSource: sanitizeKeyGroupSource(item.groupSource),
          autoGroups: sanitizeKeyAutoGroups(item.autoGroups),
          tokenName: typeof item.tokenName === 'string' ? item.tokenName.trim().slice(0, 60) : '',
          expiresAt: sanitizeKeyExpiresAt(item.expiresAt),
          createdAt: item.createdAt,
        };
      });

    if (providerId) {
      if (isForbiddenKey(providerId)) return [];
      return mapPool(Object.hasOwn(this.secrets.keys, providerId) ? this.secrets.keys[providerId] || [] : []);
    }
    const all = {};
    for (const p of Object.values(this.config.providers)) {
      if (p.kind === 'payg' || p.cli === 'opencode') {
        all[p.id] = mapPool(Object.hasOwn(this.secrets.keys, p.id) ? this.secrets.keys[p.id] || [] : []);
      }
    }
    return all;
  }

  async addKey(providerId, { label, secret, tokenGroup = '', tokenGroups = null, groupSource = '' }) {
    const trimmed = String(secret ?? '').trim();
    if (trimmed.length < 8) throw new Error('API Key is too short.');
    if (CONTROL_OR_WS_RE.test(trimmed)) {
      throw new Error('API Key must not contain whitespace or control characters.');
    }
    const normGroups = sanitizeKeyTokenGroups(
      tokenGroups !== null && tokenGroups !== undefined ? tokenGroups : tokenGroup,
    );
    const normGroup = normGroups[0] || '';
    const normSource = normGroups.length > 0 ? sanitizeKeyGroupSource(groupSource) || 'manual' : '';
    return this._mutateSecrets(
      () => {
        const { pool, provider } = this._requireKeyPool(providerId);
        if (provider.cli === 'opencode' && pool.length >= 1) {
          throw new Error('OpenCode Go 为单账号订阅通道，最多仅支持配置 1 把个人 API Key（更换请先删除旧 Key）');
        }
        if (pool.length >= MAX_KEYS_PER_PROVIDER) {
          throw new Error(`Each provider supports at most ${MAX_KEYS_PER_PROVIDER} API keys.`);
        }
        const duplicate = pool.find((k) => k.secret === trimmed);
        if (duplicate) throw new Error(`This API Key already exists (${duplicate.label}).`);

        const pName = ownProvider(this.config.providers, providerId)?.name || providerId;
        const entry = {
          id: `key-${randomUUID().slice(0, 8)}`,
          label: String(label ?? '').trim().slice(0, 60) || `${pName} Key #${pool.length + 1}`,
          secret: trimmed,
          enabled: true,
          status: 'unknown',
          cooldownUntil: null,
          lastLatencyMs: null,
          lastCheckedAt: null,
          lastError: '',
          outcomeEvents: [],
          successCount: 0,
          failCount: 0,
          tokenGroup: normGroup,
          tokenGroups: normGroups,
          groupSource: normSource,
          autoGroups: [],
          tokenName: '',
          expiresAt: null,
          createdAt: new Date().toISOString(),
        };
        pool.push(entry);
        return { added: this.getPublicKeys(providerId).at(-1), wasFirst: pool.length === 1 };
      },
      { syncConfig: true },
    );
  }

  async bulkImportKeys(providerId, rawText, { tokenGroup = '', tokenGroups = null, groupSource = '' } = {}) {
    const normGroups = sanitizeKeyTokenGroups(
      tokenGroups !== null && tokenGroups !== undefined ? tokenGroups : tokenGroup,
    );
    const normGroup = normGroups[0] || '';
    const normSource = normGroups.length > 0 ? sanitizeKeyGroupSource(groupSource) || 'manual' : '';
    return this._mutateSecrets(
      () => {
        const { pool, provider } = this._requireKeyPool(providerId);
        if (provider.cli === 'opencode') {
          throw new Error('OpenCode Go 为单账号订阅通道，不支持批量导入多把 Key');
        }
        const wasEmpty = pool.length === 0;
        const pName = ownProvider(this.config.providers, providerId)?.name || providerId;
        const lines = String(rawText ?? '')
          .split(/\r?\n/u)
          .map((l) => l.trim())
          .filter(Boolean);
        let addedCount = 0;
        let skippedCount = 0;
        const addedKeyIds = [];
        const existingSecrets = new Set(pool.map((k) => k.secret));
        for (const line of lines) {
          if (line.startsWith('#') || line.startsWith('//')) {
            skippedCount++;
            continue;
          }
          let label = '';
          let secret = line;
          const sepIdx = line.search(/[|,]/u);
          if (sepIdx >= 0) {
            label = line.slice(0, sepIdx).trim().slice(0, 60);
            secret = line.slice(sepIdx + 1).trim();
          }
          if (
            pool.length >= MAX_KEYS_PER_PROVIDER ||
            secret.length < 8 ||
            CONTROL_OR_WS_RE.test(secret) ||
            existingSecrets.has(secret)
          ) {
            skippedCount++;
            continue;
          }
          const newId = `key-${randomUUID().slice(0, 8)}`;
          pool.push({
            id: newId,
            label: label || `${pName} Key #${pool.length + 1}`,
            secret,
            enabled: true,
            status: 'unknown',
            cooldownUntil: null,
            lastLatencyMs: null,
            lastCheckedAt: null,
            lastError: '',
            outcomeEvents: [],
            successCount: 0,
            failCount: 0,
            tokenGroup: normGroup,
            tokenGroups: [...normGroups],
            groupSource: normSource,
            autoGroups: [],
            tokenName: '',
            expiresAt: null,
            createdAt: new Date().toISOString(),
          });
          existingSecrets.add(secret);
          addedKeyIds.push(newId);
          addedCount++;
        }
        return {
          dirty: addedCount > 0,
          value: { addedCount, skippedCount, wasFirst: wasEmpty && addedCount > 0, addedKeyIds },
        };
      },
      { syncConfig: true, writeOnlyIfDirty: true },
    );
  }

  _applyKeyMetaPatchInPlace(item, patch) {
    let dirty = false;
    if (typeof patch.label === 'string' && patch.label.trim()) {
      const nextLabel = patch.label.trim().slice(0, 60);
      if (item.label !== nextLabel) {
        item.label = nextLabel;
        dirty = true;
      }
    }
    if (typeof patch.enabled === 'boolean' && item.enabled !== patch.enabled) {
      item.enabled = patch.enabled;
      dirty = true;
    }
    if ('tokenGroups' in patch || 'tokenGroup' in patch) {
      const nextGroups = 'tokenGroups' in patch
        ? sanitizeKeyTokenGroups(patch.tokenGroups)
        : sanitizeKeyTokenGroups(patch.tokenGroup);
      const nextGroup = nextGroups[0] || '';
      if (JSON.stringify(sanitizeKeyTokenGroups(item.tokenGroups, item.tokenGroup)) !== JSON.stringify(nextGroups)) {
        item.tokenGroups = nextGroups;
        dirty = true;
      }
      if (item.tokenGroup !== nextGroup) {
        item.tokenGroup = nextGroup;
        dirty = true;
      }
      const nextSource = nextGroups.length > 0
        ? sanitizeKeyGroupSource(patch.groupSource) || 'manual'
        : '';
      if (item.groupSource !== nextSource) {
        item.groupSource = nextSource;
        dirty = true;
      }
      if (!('autoGroups' in patch) && !nextGroups.includes('auto') && Array.isArray(item.autoGroups) && item.autoGroups.length > 0) {
        item.autoGroups = [];
        dirty = true;
      }
    } else if ('groupSource' in patch) {
      const curGroups = sanitizeKeyTokenGroups(item.tokenGroups, item.tokenGroup);
      const nextSource = curGroups.length > 0 ? sanitizeKeyGroupSource(patch.groupSource) : '';
      if (item.groupSource !== nextSource) {
        item.groupSource = nextSource;
        dirty = true;
      }
    }
    if (patch.confirmGroup && (sanitizeKeyTokenGroups(item.tokenGroups, item.tokenGroup).length > 0 || item.tokenGroup)) {
      if (item.groupSource !== 'manual' && item.groupSource !== 'console' && item.groupSource !== 'api') {
        item.groupSource = 'manual';
        dirty = true;
      }
    }
    if ('autoGroups' in patch) {
      const nextAuto = sanitizeKeyAutoGroups(patch.autoGroups);
      if (JSON.stringify(item.autoGroups || []) !== JSON.stringify(nextAuto)) {
        item.autoGroups = nextAuto;
        dirty = true;
      }
    }
    if ('tokenName' in patch) {
      const nextName = typeof patch.tokenName === 'string' ? patch.tokenName.trim().slice(0, 60) : '';
      if ((item.tokenName || '') !== nextName) {
        item.tokenName = nextName;
        dirty = true;
      }
    }
    if ('expiresAt' in patch) {
      const nextExp = sanitizeKeyExpiresAt(patch.expiresAt);
      if ((item.expiresAt || null) !== nextExp) {
        item.expiresAt = nextExp;
        dirty = true;
      }
    }
    if (patch.resetState) {
      item.status = 'unknown';
      item.cooldownUntil = null;
      item.lastError = '';
      item.outcomeEvents = [];
      item.successCount = 0;
      item.failCount = 0;
      dirty = true;
    }
    return dirty;
  }

  async updateKeyMeta(providerId, keyId, patch) {
    if (!patch || typeof patch !== 'object') throw new Error('配置参数错误');
    return this._mutateSecrets(
      () => {
        const pool = this._requirePaygPool(providerId);
        const item = pool.find((k) => k.id === keyId);
        if (!item) throw new Error('Key not found.');
        this._applyKeyMetaPatchInPlace(item, patch);
        return this.getPublicKeys(providerId);
      },
      { syncConfig: true },
    );
  }

  async batchUpdateKeyMeta(providerId, updates = []) {
    if (!Array.isArray(updates) || updates.length === 0) return this.getPublicKeys(providerId);
    return this._mutateSecrets(
      () => {
        const pool = this._requirePaygPool(providerId);
        let anyDirty = false;
        for (const u of updates) {
          if (!u || !u.keyId || !u.patch || typeof u.patch !== 'object') continue;
          const item = pool.find((k) => k.id === u.keyId);
          if (!item) continue;
          if (this._applyKeyMetaPatchInPlace(item, u.patch)) anyDirty = true;
        }
        return { dirty: anyDirty, value: this.getPublicKeys(providerId) };
      },
      { syncConfig: true, writeOnlyIfDirty: true },
    );
  }

  async moveKey(providerId, keyId, direction) {
    if (direction !== 'up' && direction !== 'down') {
      throw new Error('direction must be up or down');
    }
    return this._mutateSecrets(
      () => {
        const pool = this._requirePaygPool(providerId);
        const idx = pool.findIndex((k) => k.id === keyId);
        if (idx === -1) throw new Error('Key not found.');
        const target = direction === 'up' ? idx - 1 : idx + 1;
        if (target < 0 || target >= pool.length) {
          return { dirty: false, value: this.getPublicKeys(providerId) };
        }
        [pool[idx], pool[target]] = [pool[target], pool[idx]];
        return { dirty: true, value: this.getPublicKeys(providerId) };
      },
      { syncConfig: true, writeOnlyIfDirty: true },
    );
  }

  async reorderKeys(providerId, orderedKeyIds = []) {
    return this._mutateSecrets(
      () => {
        const pool = this._requirePaygPool(providerId);
        if (!Array.isArray(orderedKeyIds) || orderedKeyIds.length === 0) {
          return { dirty: false, value: this.getPublicKeys(providerId) };
        }
        const byId = new Map(pool.map((k) => [k.id, k]));
        const next = [];
        const seen = new Set();
        for (const id of orderedKeyIds) {
          if (byId.has(id) && !seen.has(id)) {
            next.push(byId.get(id));
            seen.add(id);
          }
        }
        // Preserve any keys not explicitly listed (defensive)
        for (const k of pool) {
          if (!seen.has(k.id)) next.push(k);
        }
        this.secrets.keys[providerId] = next;
        return { dirty: true, value: this.getPublicKeys(providerId) };
      },
      { syncConfig: true, writeOnlyIfDirty: true },
    );
  }

  async deleteKey(providerId, keyId) {
    return this._mutateSecrets(
      () => {
        const pool = this._requirePaygPool(providerId);
        const next = pool.filter((k) => k.id !== keyId);
        if (next.length === pool.length) throw new Error('Key not found.');
        this.secrets.keys[providerId] = next;
        return this.getPublicKeys(providerId);
      },
      { syncConfig: true },
    );
  }

  getSecretKeyById(providerId, keyId) {
    const pool =
      !isForbiddenKey(providerId) && Object.hasOwn(this.secrets.keys, providerId)
        ? this.secrets.keys[providerId] || []
        : [];
    return pool.find((k) => k.id === keyId) || null;
  }

  _clampSingleKeySubscriptionPoolsInPlace() {
    let changed = false;
    for (const [pid, prov] of Object.entries(this.config?.providers || {})) {
      if (prov?.cli === 'opencode' && Object.hasOwn(this.secrets?.keys || {}, pid)) {
        const pool = this.secrets.keys[pid];
        if (Array.isArray(pool) && pool.length > 1) {
          this.secrets.keys[pid] = pool.slice(0, 1);
          changed = true;
        }
      }
    }
    if (changed) this._cachedSecretVariants = null;
    return changed;
  }

  selectCandidateKeys(providerId, nowOrOpts = Date.now(), maybeOpts = undefined) {
    let now;
    let advanceCursor;
    let tokenGroup = '';
    if (nowOrOpts && typeof nowOrOpts === 'object') {
      now = Number.isFinite(nowOrOpts.now) ? nowOrOpts.now : Date.now();
      advanceCursor = nowOrOpts.advanceCursor === undefined ? false : Boolean(nowOrOpts.advanceCursor);
      tokenGroup = String(nowOrOpts.tokenGroup ?? '').trim().toLowerCase();
    } else {
      now = Number.isFinite(nowOrOpts) ? nowOrOpts : Date.now();
      const opts = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {};
      advanceCursor = opts.advanceCursor === undefined ? true : Boolean(opts.advanceCursor);
      tokenGroup = String(opts.tokenGroup ?? '').trim().toLowerCase();
    }
    const provider = ownProvider(this.config.providers, providerId);
    const isPacky = isPackyCodeProvider(provider);
    const isUnifiedPacky = isUnifiedPackyProvider(provider);
    if (isUnifiedPacky && !tokenGroup) {
      // Safety lock: ungrouped slots on unified PackyCode must never dispatch arbitrary keys.
      return [];
    }
    const rawPool =
      !isForbiddenKey(providerId) && Object.hasOwn(this.secrets.keys, providerId)
        ? this.secrets.keys[providerId] || []
        : [];
    // OpenCode Go is strictly a single-account personal subscription: never pool/rotate >1 key.
    const pool = provider?.cli === 'opencode' ? rawPool.slice(0, 1) : rawPool;
    const mode = provider?.rotationMode || 'ordered';
    const effTargetGroup = tokenGroup || String(provider?.tokenGroup ?? '').trim().toLowerCase();
    const available = pool.filter((item) => {
      if (!item || typeof item !== 'object') return false;
      if (item.enabled === false) return false;
      if (item.status === 'invalid') return false;
      const untilMs = item.cooldownUntil ? Date.parse(item.cooldownUntil) : NaN;
      if (Number.isFinite(untilMs) && untilMs > now) return false;
      if (item.status === 'exhausted' && !(Number.isFinite(untilMs) && untilMs <= now)) return false;
      if (isPacky) {
        // Strict safety lock across ALL PackyCode providers: unconfirmed inferred keys must never dispatch.
        if (item.groupSource === 'inferred') return false;
        const keyGroups = sanitizeKeyTokenGroups(item.tokenGroups, item.tokenGroup);
        if (isUnifiedPacky) {
          if (!keyGroups.includes(tokenGroup)) return false;
        } else if (effTargetGroup && keyGroups.length > 0 && !keyGroups.includes(effTargetGroup)) {
          return false;
        }
      }
      return true;
    });
    if (available.length <= 1 || mode !== 'round_robin') return available;
    const cursorKey = isUnifiedPacky ? `${providerId}:${tokenGroup}` : providerId;
    const rawCursor =
      this.secrets.roundRobinCursor && Object.hasOwn(this.secrets.roundRobinCursor, cursorKey)
        ? Number(this.secrets.roundRobinCursor[cursorKey])
        : 0;
    const cursor = (Number.isFinite(rawCursor) && rawCursor >= 0 ? Math.floor(rawCursor) : 0) % available.length;
    if (advanceCursor) {
      this.secrets.roundRobinCursor[cursorKey] = (cursor + 1) % available.length;
    }
    return [...available.slice(cursor), ...available.slice(0, cursor)];
  }

  async recordKeyOutcome(providerId, keyId, { ok, latencyMs, failure, now = Date.now() }) {
    this._cachedSecretVariants = null;
    return this._enqueue(async () => {
      // Perform disk sync + key outcome merge + atomic write entirely inside the cross-process lock
      // to eliminate TOCTOU races with concurrent key edits from another surface.
      await this._reloadConfigIfChangedUnlocked();
      await this._reloadSecretsIfChangedUnlocked({ preserveCursorForProviderId: providerId });

      const previousSecrets = structuredClone(this.secrets);
      const pool =
        !isForbiddenKey(providerId) && Object.hasOwn(this.secrets.keys, providerId)
          ? this.secrets.keys[providerId] || []
          : [];
      const item = pool.find((k) => k.id === keyId);
      if (!item) return;
      const nowMs = Number.isFinite(now) ? now : Date.now();
      const nowIso = new Date(nowMs).toISOString();

      try {
        if (!Array.isArray(item.outcomeEvents)) {
          const lastMs = item.lastCheckedAt ? Date.parse(item.lastCheckedAt) : NaN;
          const seeded = [];
          if (Number.isFinite(lastMs) && nowMs - lastMs <= KEY_OUTCOME_WINDOW_MS && lastMs <= nowMs + 60_000) {
            const oldOk = Math.min(250, Math.max(0, Number(item.successCount) || 0));
            const oldFail = Math.min(250, Math.max(0, Number(item.failCount) || 0));
            for (let i = 0; i < oldOk; i++) seeded.push({ ts: lastMs, ok: true });
            for (let i = 0; i < oldFail; i++) seeded.push({ ts: lastMs, ok: false });
          }
          item.outcomeEvents = seeded;
        }

        item.lastCheckedAt = nowIso;
        item.lastCheckedBy = this.hostSurface;
        if (Number.isFinite(latencyMs)) item.lastLatencyMs = Math.round(latencyMs);

        if (ok) {
          item.status = 'healthy';
          item.cooldownUntil = null;
          item.lastError = '';
          item.outcomeEvents.push({ ts: nowMs, ok: true });
        } else {
          if (failure?.penalizeKey === true) {
            item.outcomeEvents.push({ ts: nowMs, ok: false });
          }
          item.lastError = safeShortMessage(failure?.summary || 'Request failed', this.getAllSecretValues(), 140);
          if (failure?.penalizeKey === true) {
            if (failure.keyStatus) item.status = failure.keyStatus;
            const parsedReset = failure.resetAt ? Date.parse(String(failure.resetAt)) : NaN;
            if (Number.isFinite(parsedReset) && parsedReset > nowMs) {
              item.cooldownUntil = new Date(Math.min(parsedReset, nowMs + MAX_COOLDOWN_HORIZON_MS)).toISOString();
            } else if (Number.isFinite(Number(failure.cooldownMs)) && Number(failure.cooldownMs) > 0) {
              item.cooldownUntil = new Date(
                nowMs + Math.min(Number(failure.cooldownMs), MAX_COOLDOWN_HORIZON_MS),
              ).toISOString();
            } else {
              item.cooldownUntil = null;
            }
          }
        }

        this._pruneAllKeyOutcomesInPlace(nowMs);
        await this._writeSecretsUnlocked(nowIso);
      } catch (err) {
        this.secrets = previousSecrets;
        this._cachedSecretVariants = null;
        throw err;
      }
    });
  }

  // ---- Provider-level transient cooldowns ----

  setProviderCooldown(slotOrProviderKey, { status = 'cooldown', resetAt = null, cooldownMs = 0, reason = '' } = {}) {
    const now = Date.now();
    const parsedReset = resetAt ? Date.parse(String(resetAt)) : NaN;
    const finiteCooldownMs = Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) > 0 ? Number(cooldownMs) : 0;
    const defaultFallbackMs = Math.max(5, Number(this.config?.failover?.rateLimitCooldownSec) || 60) * 1000;
    const rawUntilMs =
      Number.isFinite(parsedReset) && parsedReset > now
        ? parsedReset
        : now + (finiteCooldownMs > 0 ? finiteCooldownMs : defaultFallbackMs);
    const untilMs = Math.min(rawUntilMs, now + MAX_COOLDOWN_HORIZON_MS);
    const until = new Date(untilMs).toISOString();
    this.providerCooldowns.set(slotOrProviderKey, {
      status,
      until,
      reason: safeShortMessage(reason, this.getAllSecretValues(), 140),
    });
  }

  getProviderCooldown(slotOrProviderKey, now = Date.now()) {
    const entry = this.providerCooldowns.get(slotOrProviderKey);
    if (!entry) return null;
    const untilMs = entry.until ? Date.parse(entry.until) : NaN;
    if (!Number.isFinite(untilMs) || untilMs <= now) {
      this.providerCooldowns.delete(slotOrProviderKey);
      return null;
    }
    return entry;
  }

  clearProviderCooldown(providerId, modelKey) {
    if (typeof providerId !== 'string' || !providerId) return;
    if (modelKey !== undefined && modelKey !== null) {
      this.providerCooldowns.delete(`${providerId}:${modelKey}`);
      return;
    }
    this.providerCooldowns.delete(providerId);
    const prefix = `${providerId}:`;
    for (const key of [...this.providerCooldowns.keys()]) {
      if (key.startsWith(prefix)) {
        this.providerCooldowns.delete(key);
      }
    }
  }

  getAllCooldowns(now = Date.now()) {
    const result = {};
    for (const [k, v] of this.providerCooldowns.entries()) {
      const untilMs = v.until ? Date.parse(v.until) : NaN;
      if (!Number.isFinite(untilMs) || untilMs <= now) {
        this.providerCooldowns.delete(k);
        continue;
      }
      result[k] = {
        ...v,
        remainingSec: Math.max(0, Math.ceil((untilMs - now) / 1000)),
      };
    }
    return result;
  }

  // ---- Run History ----

  async appendRun(runRecord) {
    const nowIso = new Date().toISOString();
    const resolvedSurface = runRecord?.hostProfile || runRecord?.hostSurface || this.hostSurface;
    const resolvedSessionId = runRecord?.sessionId || runRecord?.conversationId || '';
    const stamped = {
      ...runRecord,
      completedAt: runRecord?.completedAt || nowIso,
      ...(this.emitSessionId ? { hostProfile: resolvedSurface } : {}),
      hostSurface: resolvedSurface,
      ...(this.emitSessionId && resolvedSessionId
        ? { sessionId: resolvedSessionId, conversationId: resolvedSessionId }
        : {}),
    };
    return this._enqueue(async () => {
      // Read-merge-write with authoritative disk `runs.json` so concurrent App and CLI runs
      // never clobber/clear-resurrect each other. Never merge stale in-memory `this.runs`.
      let diskRes;
      try {
        diskRes = await readJsonDetailed(this.runsPath);
      } catch (err) {
        // Genuine filesystem read error: propagate instead of silently overwriting runs.json
        throw err;
      }
      if (diskRes?.status === 'fs_error') {
        throw diskRes.error || new Error('Failed to read runs.json');
      }
      const diskRuns = diskRes?.status === 'ok' && Array.isArray(diskRes.data) ? diskRes.data : [];
      const nextRuns = mergeRunRecords(diskRuns, [stamped]);
      await writeJsonAtomic(this.runsPath, nextRuns, 0o644);
      this.runs = nextRuns;
      this._runsFp = await this._statFingerprint(this.runsPath);
      await this._recordSyncProvenance('runs', nowIso);
      try {
        const statsEvent = buildWorkflowTokenEvent(stamped);
        if (statsEvent) {
          await this._appendTokenStatsEventUnlocked(statsEvent);
        }
      } catch {
        // Token stats persistence must never fail or abort run history writes.
      }
    });
  }

  async _loadTokenStatsUnlocked({ backfill = true } = {}) {
    const fp = await this._statFingerprint(this.tokenStatsPath);
    if (fp === 'missing') {
      const fresh = createEmptyTokenStats();
      if (backfill && !this.tokenStats?.backfilledRuns) {
        let diskRuns = Array.isArray(this.runs) ? this.runs : [];
        try {
          const runsRes = await readJsonDetailed(this.runsPath);
          if (runsRes?.status === 'ok' && Array.isArray(runsRes.data)) {
            diskRuns = runsRes.data;
          }
        } catch {
          // fallback to in-memory runs
        }
        const added = backfillTokenStatsFromRuns(fresh, diskRuns, Date.now());
        if (added > 0) {
          await writeJsonAtomic(this.tokenStatsPath, fresh, 0o644);
          this._tokenStatsFp = await this._statFingerprint(this.tokenStatsPath);
        } else {
          this._tokenStatsFp = 'missing';
        }
      } else {
        fresh.backfilledRuns = Boolean(this.tokenStats?.backfilledRuns);
        this._tokenStatsFp = 'missing';
      }
      this.tokenStats = fresh;
      this._tokenStatsLoaded = true;
      return this.tokenStats;
    }

    if (!this._tokenStatsLoaded || fp !== this._tokenStatsFp) {
      const diskRes = await readJsonDetailed(this.tokenStatsPath);
      if (diskRes?.status === 'fs_error') {
        throw diskRes.error || new Error('Failed to read token-stats.json');
      }
      this.tokenStats =
        diskRes?.status === 'ok' && diskRes.data
          ? normalizeTokenStatsStore(diskRes.data)
          : createEmptyTokenStats();
      pruneTokenStats(this.tokenStats, Date.now());
      this._tokenStatsFp = fp;
      this._tokenStatsLoaded = true;
    }
    return this.tokenStats;
  }

  async _appendTokenStatsEventUnlocked(rawEvent) {
    if (!rawEvent || typeof rawEvent !== 'object') return { added: false };
    const nowMs = Date.now();
    const base = await this._loadTokenStatsUnlocked({ backfill: true });
    const { store: nextStats, added } = mergeTokenStatsStores(base, [rawEvent], nowMs);
    if (added > 0 || this._tokenStatsFp === 'missing') {
      await writeJsonAtomic(this.tokenStatsPath, nextStats, 0o644);
      this._tokenStatsFp = await this._statFingerprint(this.tokenStatsPath);
    }
    this.tokenStats = nextStats;
    this._tokenStatsLoaded = true;
    return { added: added > 0 };
  }

  async recordTokenUsageEvent(rawEvent) {
    return this._enqueue(async () => this._appendTokenStatsEventUnlocked(rawEvent));
  }

  async getTokenStats(params = {}) {
    return this._enqueue(async () => {
      const stats = await this._loadTokenStatsUnlocked({ backfill: true });
      return queryTokenStats(stats, {
        range: params?.range,
        source: params?.source,
        stage: params?.stage,
        query: params?.query,
        sessionId: params?.sessionId,
        sortBy: params?.sortBy,
        limit: params?.limit,
        nowMs: Number.isFinite(Number(params?.nowMs)) ? Number(params.nowMs) : Date.now(),
      });
    });
  }

  async clearTokenStats(params = {}) {
    return this._enqueue(async () => {
      const dryRun = Boolean(params?.dryRun);
      const stats = await this._loadTokenStatsUnlocked({ backfill: false });
      const working = dryRun ? stats : structuredClone(stats);
      const nowMs = Number.isFinite(Number(params?.nowMs)) ? Number(params.nowMs) : Date.now();
      const res = clearTokenStatsRange(working, params, nowMs, { dryRun });
      if (!res.ok) {
        throw new Error(res.error || 'Invalid cleanup range.');
      }
      if (!dryRun) {
        await writeJsonAtomic(this.tokenStatsPath, working, 0o644);
        this.tokenStats = working;
        this._tokenStatsFp = await this._statFingerprint(this.tokenStatsPath);
        this._tokenStatsLoaded = true;
      }
      return res;
    });
  }

  async clearRuns() {
    return this._enqueue(async () => {
      const nowIso = new Date().toISOString();
      await writeJsonAtomic(this.runsPath, [], 0o644);
      this.runs = [];
      this._runsFp = await this._statFingerprint(this.runsPath);
      await this._recordSyncProvenance('runs', nowIso);
    });
  }

  getRuns() {
    return structuredClone(this.runs).reverse();
  }
}

  if (configExtension?.attachMethods) {
    configExtension.attachMethods(SchedulerStore.prototype);
  }
  if (routingExtension?.attachMethods) {
    routingExtension.attachMethods(SchedulerStore.prototype);
  }

  return {
    BACKUP_FORMAT,
    CONFIG_SCHEMA_VERSION,
    KEY_OUTCOME_WINDOW_MS,
    MAX_KEY_OUTCOME_EVENTS,
    VALID_HOST_SURFACES,
    resolveHostDataSurface,
    createDefaultConfig,
    deepMergeConfig,
    SchedulerStore,
    computeKeyOutcomeCounts,
    countEligibleStageModels,
    resolveSlotCooldownModelKey,
    normalizePlanMode,
    normalizeImplementMode,
    normalizeMaxParallel,
    normalizeColabDriveDirectUpload,
    normalizeColabFallbackChain,
    findColabPresetKeywordConflict,
    normalizeColabPresets,
    normalizeColabMonitor,
    getEffectiveBaseUrl,
    parseSafeHttpUrl,
    OFFICIAL_BASE_URLS,
    DEFAULT_COLAB_DRIVE_FOLDER_NAME,
    COLAB_PRESETS_EXPORT_FORMAT,
    MAX_COLAB_FALLBACK_TIERS,
    VALID_COLAB_ACCELERATORS,
    COLAB_HIGH_MEM_SET,
    VALID_COLAB_LIFECYCLES,
    VALID_COLAB_OUTPUT_MODES,
    VALID_SLOT_EFFORTS,
    VALID_PLAN_MODES,
    VALID_IMPLEMENT_MODES,
    MIN_MAX_PARALLEL,
    MAX_MAX_PARALLEL,
    DEFAULT_FALLBACK_LANGUAGE,
    HOST_LANGUAGE_PREF,
    SUPPORTED_LANGUAGES,
    VALID_UI_LANGUAGE_PREFS,
    parseLocaleTag,
    resolveUiLanguageFromLocale,
  };
}
