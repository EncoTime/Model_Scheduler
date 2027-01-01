/**
 * Pure validation, normalization, URL-safety, and atomic JSON helpers extracted from store.mjs.
 * Zero circular imports with store.mjs.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { normalizeColabFallbackPolicy, validateColabFallbackPolicy } from './colab-ops.mjs';
import { VALID_LANGUAGE_PREF_SET } from './shared/locale.mjs';
import {
  isPackyCodeProvider,
  isPackyConsoleUrl,
  isUnifiedPackyProvider,
  normalizePackyGroupList,
  PACKYCODE_CONSOLE_URL,
  resolvePackyGroupWireApi,
} from './packycode.mjs';
import { containsSecretFragment } from './redactor.mjs';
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
export const VALID_HOST_SURFACES = new Set(['app', 'cli', 'ide', 'desktop', 'web', 'headless', 'sdk']);

export const VALID_LANGUAGES = VALID_LANGUAGE_PREF_SET;
export const LEGACY_UI_LANGUAGE_SOURCES = new Set(['pending', 'auto_browser', 'auto', 'user']);
export const MAX_RUN_HISTORY = 300;

export function mergeRunRecords(diskRuns = [], memoryRuns = []) {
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
export const IN_PROCESS_LOCK_QUEUES = new Map();
export const LOCK_HEARTBEAT_MIN_MS = 10;
export const LOCK_HEARTBEAT_MAX_MS = 1000;

export function parseLockOwnerPid(rawToken) {
  const match = /^(\d+):(\d+):(\S+)$/u.exec(String(rawToken ?? '').trim());
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export function isLocalPidAlive(pid) {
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

export const VALID_WIRE_APIS = new Set(['chat', 'responses', 'anthropic', 'gemini']);
export const VALID_CLIS = new Set(['agy', 'codex', 'claude', 'opencode', 'dsh', 'pi']);
export const VALID_CLI_PATH_IDS = new Set(['agy', 'codex', 'claude', 'opencode', 'dsh', 'pi', 'colab']);
export const VALID_COLAB_AUTH_MODES = new Set(['oauth2', 'adc']);
export const MAX_COLAB_LOW_BALANCE_THRESHOLD = 100000;
export const MAX_COLAB_IDLE_MINUTES = 1440;
export const MAX_COLAB_PRESETS = 20;
export const DEFAULT_COLAB_DRIVE_FOLDER_NAME = 'Model_Scheduler_Colab_Outputs';
export const COLAB_PRESETS_EXPORT_FORMAT = 'model-scheduler-colab-presets-v1';
export const MAX_COLAB_FALLBACK_TIERS = 6;
export const VALID_COLAB_ACCELERATORS = new Set(['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1']);
export const COLAB_HIGH_MEM_SET = new Set(['CPU', 'T4', 'A100']);
export const VALID_COLAB_LIFECYCLES = new Set(['persistent', 'ephemeral']);
export const VALID_COLAB_OUTPUT_MODES = new Set(['drive_resumable', 'local_download', 'keep_remote']);
export const COLAB_SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/u;
export const COLAB_DRIVE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/u;
export const COLAB_QUOTA_PROJECT_RE = /^[a-z][a-z0-9-]{4,29}$/u;
export const COLAB_PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const VALID_PROVIDER_CLIS = new Set(['auto', 'agy', 'codex', 'claude', 'opencode', 'dsh', 'pi']);
export const VALID_SLOT_RUNNERS = new Set(['auto', 'http', 'codex', 'claude', 'dsh', 'opencode', 'pi']);
export const VALID_SLOT_EFFORTS = Object.freeze(['', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
export const VALID_SLOT_EFFORT_SET = new Set(VALID_SLOT_EFFORTS);
export const VALID_PLAN_MODES = Object.freeze(['serial', 'parallel', 'race', 'ensemble']);
export const VALID_IMPLEMENT_MODES = Object.freeze(['serial', 'parallel']);
export const MIN_MAX_PARALLEL = 2;
export const MAX_MAX_PARALLEL = 4;
export const VALID_PLAN_MODE_SET = new Set(VALID_PLAN_MODES);
export const VALID_IMPLEMENT_MODE_SET = new Set(VALID_IMPLEMENT_MODES);
export const VALID_AGY_EXEC_MODES = new Set(['auto', 'accept-edits']);
export const SEMVER_EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
export const MAX_KEYS_PER_PROVIDER = 200;
export const MAX_COOLDOWN_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PROVIDER_MODEL_GROUPS = 50;
export const VALID_KEY_GROUP_SOURCES = new Set(['', 'api', 'console', 'inferred', 'manual']);

export function sanitizeModelId(raw) {
  return String(raw ?? '').replace(/[\r\n\u0000-\u001F\u007F]+/gu, '').trim();
}

export function sanitizeGroupModelsMap(raw) {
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

export function sanitizeKeyTokenGroup(raw) {
  return String(raw ?? '').trim().toLowerCase().slice(0, 40);
}

export function sanitizeKeyTokenGroups(raw, fallbackSingle = '') {
  const fromRaw = normalizePackyGroupList(raw);
  if (fromRaw.length > 0) return fromRaw;
  return normalizePackyGroupList(fallbackSingle);
}

export function sanitizeKeyGroupSource(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return VALID_KEY_GROUP_SOURCES.has(s) ? s : '';
}

export function sanitizeKeyAutoGroups(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((g) => String(g ?? '').trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, 12);
}

export function sanitizeKeyExpiresAt(raw) {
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

export function toFiniteNumericInput(raw) {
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

export function isSafeRelativeLocalOutputDir(rawDir) {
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

export function validateColabPresetItem(p, { requireValidFields = true } = {}) {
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

export function findDuplicateColabPresetId(list) {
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

export function formatColabPresetConflictError(conflict) {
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

export function normalizeCustomBaseUrl(defaultBaseUrl, rawBaseUrl) {
  const trimmed = String(rawBaseUrl ?? '').trim();
  if (!trimmed) return '';
  const official = String(defaultBaseUrl ?? '').trim();
  if (official && trimmed.replace(/\/+$/u, '').toLowerCase() === official.replace(/\/+$/u, '').toLowerCase()) {
    return '';
  }
  return trimmed;
}

export function normalizeWireApi(raw, fallback = 'chat') {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_WIRE_APIS.has(val) ? val : fallback;
}

export function normalizeCli(raw, fallback = 'auto') {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_PROVIDER_CLIS.has(val) ? val : fallback;
}

export function normalizeSlotRunner(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_SLOT_RUNNERS.has(val) ? val : 'auto';
}

export function normalizeSlotEffort(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_SLOT_EFFORT_SET.has(val) ? val : '';
}

export function slugifyId(name) {
  const slug = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 28);
  return slug || `custom-${randomUUID().slice(0, 6)}`;
}


export function assertNotPackyConsoleUrl(rawUrl) {
  if (rawUrl && isPackyConsoleUrl(rawUrl)) {
    throw new Error(
      'https://www.packyapi.ai 是 PackyCode 控制台网页地址，不能作为 API Base URL。请使用 https://cf.api.fan（全球）或 https://slb-v1.api.fan（优化线路）。',
    );
  }
}


export const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString']);
export const RESERVED_PROVIDER_IDS = new Set(['subscriptions', '__subscriptions__']);

export function isForbiddenKey(key) {
  return typeof key !== 'string' || FORBIDDEN_OBJECT_KEYS.has(key) || key in Object.prototype;
}

export function ownValue(obj, key) {
  if (!obj || typeof obj !== 'object' || isForbiddenKey(key)) return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function ownProvider(providers, id) {
  return ownValue(providers, id) || null;
}

export const BLOCKED_METADATA_HOSTS = new Set([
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

export const CONTROL_OR_WS_RE = /[\s\x00-\x1f\x7f-\x9f]|[^\x21-\x7e]/u;

export function sanitizeBalanceUserId(raw) {
  const trimmed = String(raw ?? '').trim().slice(0, 40);
  if (!trimmed || CONTROL_OR_WS_RE.test(trimmed)) return '';
  return trimmed;
}

export function parseIpv6Hextets(host) {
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


export async function writeJsonAtomic(filePath, data, mode = 0o600) {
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

export async function readJsonDetailed(filePath) {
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

