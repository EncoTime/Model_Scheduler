/**
 * Core priority-based routing & failover orchestrator for Model_Scheduler.
 * Features:
 *   - Hard recursion depth guard (MODEL_SCHEDULER_DEPTH >= 1)
 *   - Per-stage ordered provider queue with one-shot preferredProvider override
 *   - Antigravity `agy usage --json` pre-flight reserve threshold gate
 *   - Precise failure classification & cooldown / key failover
 *   - Phase 3 read-only Git baseline & cross-provider handoff context injection
 *   - Active run tracking & clean cancellation (kills full Windows process tree)
 */

import { randomUUID } from 'node:crypto';
import { lstatSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from 'node:path';
import { realpathNativeSync, stripWinExtendedPrefix } from './runners/base.mjs';

import { evaluateAgyQuotaGate } from './agy-quota.mjs';
import { classifyFailure, FAILURE_KINDS } from './failures.mjs';
import {
  buildHandoffPromptSection,
  captureGitBaseline,
  computeGitChangesSinceBaseline,
} from './git-handoff.mjs';
import { abortableSleep, computeJitteredDelayMs } from './net-retry.mjs';
import {
  getAlternatePackyEndpoint,
  getKeyEffectivePackyGroups,
  getPackyGroupCompliance,
  isPackyCodeProvider,
  isUnifiedPackyProvider,
  resolvePackyGroupWireApi,
} from './packycode.mjs';
import { maskKey, redactSecrets, safeShortMessage, sliceUtf16Safe } from './redactor.mjs';
import {
  doesSlotMatchPreferredModel,
  findScenarioPresetById,
  formatPreferredModelLabel,
} from './scenario-presets.mjs';
import {
  countEligibleStageModels,
  getEffectiveBaseUrl,
  normalizeImplementMode,
  normalizeMaxParallel,
  normalizePlanMode,
  resolveSlotCooldownModelKey,
} from './store.mjs';
import { runAgyTask } from './runners/agy-runner.mjs';
import { runClaudeTask } from './runners/claude-runner.mjs';
import { runCodexTask } from './runners/codex-runner.mjs';
import { runDshTask } from './runners/dsh-runner.mjs';
import { runHttpTask } from './runners/http-runner.mjs';
import { runOpencodeTask } from './runners/opencode-runner.mjs';
import { runPiTask } from './runners/pi-runner.mjs';

const COMPLETED_RUN_TTL_MS = 30 * 60 * 1000;
const MAX_COMPLETED_RUNS = 10;
const MAX_RECENT_PARALLEL_SCOPES = 32;
const RACE_TEARDOWN_GRACE_MS = 250;
export const DEFAULT_ENSEMBLE_QUORUM_GRACE_MS = 90_000;
const ENSEMBLE_MAX_CANDIDATE_CHARS = 12_000;

function resolveRealPathBestEffort(rawPath, baseDir = '') {
  let cleaned = stripWinExtendedPrefix(String(rawPath ?? '').trim());
  if (!cleaned) return null;

  const cleanedBase = baseDir ? stripWinExtendedPrefix(String(baseDir).trim()) : '';
  const absBase = cleanedBase
    ? isAbsolute(cleanedBase)
      ? cleanedBase
      : resolve(stripWinExtendedPrefix(process.cwd()), cleanedBase)
    : stripWinExtendedPrefix(process.cwd());

  if (process.platform === 'win32') {
    if (/^[\\/](?![\\/])/u.test(cleaned)) {
      const baseRoot = parse(absBase).root;
      if (/^[A-Za-z]:[\\/]/u.test(baseRoot)) {
        cleaned = `${baseRoot.slice(0, 2)}${cleaned}`;
      }
    } else if (/^[A-Za-z]:(?![\\/])/u.test(cleaned)) {
      const targetDrive = cleaned[0].toLowerCase();
      const baseDrive = /^[A-Za-z]:/u.test(absBase) ? absBase[0].toLowerCase() : '';
      if (!baseDrive || targetDrive !== baseDrive) return null;
      cleaned = join(absBase, cleaned.slice(2));
    }
  }

  let cur;
  let queue;
  if (isAbsolute(cleaned)) {
    const parsed = parse(cleaned);
    cur = parsed.root || sep;
    queue = cleaned.slice(cur.length).split(/[\\/]+/u).filter(Boolean);
  } else {
    const parsedBase = parse(absBase);
    cur = parsedBase.root || sep;
    queue = [
      ...absBase.slice(cur.length).split(/[\\/]+/u).filter(Boolean),
      ...cleaned.split(/[\\/]+/u).filter(Boolean),
    ];
  }

  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, seg);
    let st;
    try {
      st = lstatSync(next);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        cur = next;
        continue;
      }
      return null;
    }
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > 40) return null;
      let linkTarget;
      try {
        linkTarget = stripWinExtendedPrefix(readlinkSync(next));
      } catch {
        return null;
      }
      if (process.platform === 'win32' && /^[\\/](?![\\/])/u.test(linkTarget)) {
        const curRoot = parse(cur).root;
        if (/^[A-Za-z]:[\\/]/u.test(curRoot)) {
          linkTarget = `${curRoot.slice(0, 2)}${linkTarget}`;
        }
      }
      if (isAbsolute(linkTarget)) {
        const parsedLink = parse(linkTarget);
        cur = parsedLink.root || sep;
        queue = [...linkTarget.slice(cur.length).split(/[\\/]+/u).filter(Boolean), ...queue];
      } else {
        queue = [...linkTarget.split(/[\\/]+/u).filter(Boolean), ...queue];
      }
      continue;
    }
    cur = next;
  }

  try {
    return realpathNativeSync(cur);
  } catch (err) {
    if (err?.code === 'ENOENT') return cur;
    return null;
  }
}

export function normalizeWorkspaceKey(workspacePath) {
  const raw = String(workspacePath ?? '').trim();
  if (!raw) return '';
  let resolved = (resolveRealPathBestEffort(raw) || stripWinExtendedPrefix(resolve(raw)))
    .replace(/\\/gu, '/')
    .replace(/\/+$/u, '');
  if (!resolved) resolved = '/';
  if (process.platform === 'darwin') {
    resolved = resolved.normalize('NFC');
  }
  if (process.platform === 'win32' || process.platform === 'darwin') {
    resolved = resolved.toLowerCase();
  }
  return resolved;
}

export function normalizeTargetFiles(targetFiles, workspacePath = '', { preserveCase = false } = {}) {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) return [];
  const wsRaw = String(workspacePath ?? '').trim();
  const wsAbs = wsRaw ? resolveRealPathBestEffort(wsRaw) || stripWinExtendedPrefix(resolve(wsRaw)) : '';
  const seen = new Set();
  const out = [];
  for (const item of targetFiles) {
    let raw = String(item ?? '').trim();
    if (!raw) continue;
    let rel;
    if (wsAbs) {
      const abs = resolveRealPathBestEffort(raw, wsAbs);
      if (!abs) {
        rel = raw.replace(/\\/gu, '/');
      } else {
        rel = relative(wsAbs, abs).replace(/\\/gu, '/');
      }
    } else {
      rel = raw.replace(/\\/gu, '/');
    }
    rel = normalize(rel).replace(/\\/gu, '/');
    rel = rel.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
    if (process.platform === 'darwin') {
      rel = rel.normalize('NFC');
    }
    if (!rel || rel === '.') rel = '.';
    const key = preserveCase || (process.platform !== 'win32' && process.platform !== 'darwin') ? rel : rel.toLowerCase();
    const val = preserveCase ? rel : key;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(val);
    }
  }
  return out;
}

export function findEscapingTargetFiles(targetFiles, workspacePath = '') {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) return [];
  const rawWs = String(workspacePath ?? '').trim();
  const escaping = [];
  if (!rawWs) {
    for (const item of targetFiles) {
      const raw = String(item ?? '').trim();
      if (!raw) continue;
      const slashRaw = raw.replace(/\\/gu, '/');
      if (
        slashRaw === '..' ||
        slashRaw.startsWith('../') ||
        slashRaw.split('/').includes('..') ||
        slashRaw.startsWith('/') ||
        /^[A-Za-z]:/u.test(slashRaw)
      ) {
        escaping.push(raw);
      }
    }
    return escaping;
  }
  const wsAbs = resolveRealPathBestEffort(rawWs) || stripWinExtendedPrefix(resolve(rawWs));
  for (const item of targetFiles) {
    const raw = String(item ?? '').trim();
    if (!raw) continue;
    const slashRaw = raw.replace(/\\/gu, '/');
    if (process.platform !== 'win32' && /^[A-Za-z]:/u.test(slashRaw)) {
      escaping.push(raw);
      continue;
    }
    const abs = resolveRealPathBestEffort(raw, wsAbs);
    if (!abs) {
      escaping.push(raw);
      continue;
    }
    const relRaw = relative(wsAbs, abs);
    const relSlash = relRaw.replace(/\\/gu, '/');
    if (
      relSlash === '..' ||
      relSlash.startsWith('../') ||
      relSlash.startsWith('/') ||
      isAbsolute(relRaw) ||
      /^[A-Za-z]:/u.test(relSlash)
    ) {
      escaping.push(raw);
    }
  }
  return escaping;
}

export function hasTargetFilesOverlap(filesA, filesB) {
  if (!Array.isArray(filesA) || !Array.isArray(filesB)) return false;
  if (filesA.length === 0 || filesB.length === 0) return false;
  for (const rawA of filesA) {
    const a = String(rawA ?? '').trim();
    if (!a) continue;
    for (const rawB of filesB) {
      const b = String(rawB ?? '').trim();
      if (!b) continue;
      if (a === '.' || b === '.') return true;
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        return true;
      }
    }
  }
  return false;
}

export function isPathWithinTargetFiles(relPath, targetFiles) {
  const rel = normalizeTargetFiles([relPath])[0] || '';
  if (!rel) return false;
  const targets = normalizeTargetFiles(targetFiles);
  if (targets.length === 0) return false;
  for (const target of targets) {
    if (!target) continue;
    if (target === '.' || rel === target || rel.startsWith(`${target}/`)) return true;
  }
  return false;
}

export function workspacesOverlap(wsA, wsB) {
  if (!wsA || !wsB) return wsA === wsB;
  return (
    wsA === wsB ||
    wsA === '/' ||
    wsB === '/' ||
    wsA.startsWith(`${wsB}/`) ||
    wsB.startsWith(`${wsA}/`)
  );
}

function toRepoRelativeTargets(targetFiles, workspacePath = '', repoRoot = '') {
  const normalizedTargets = normalizeTargetFiles(targetFiles, workspacePath);
  if (normalizedTargets.length === 0) return [];
  const rawWs = String(workspacePath ?? '').trim();
  const rawRoot = String(repoRoot ?? '').trim();
  if (!rawWs || !rawRoot) return normalizedTargets;
  const realRoot = resolveRealPathBestEffort(rawRoot);
  const realWs = resolveRealPathBestEffort(rawWs);
  let wsPrefix = relative(realRoot, realWs).replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
  if (!wsPrefix || wsPrefix === '.' || wsPrefix === '..' || wsPrefix.startsWith('../') || isAbsolute(wsPrefix)) {
    return normalizedTargets;
  }
  if (process.platform === 'win32' || process.platform === 'darwin') {
    wsPrefix = wsPrefix.toLowerCase();
  }
  return normalizedTargets.map((t) => (t === '.' ? wsPrefix : `${wsPrefix}/${t}`));
}

function expandGitStatRenamePaths(statPath) {
  const s = String(statPath ?? '').trim();
  if (!s.includes(' => ')) return [s];
  const braceMatch = /^(.*?)\{([^{}]*?) => ([^{}]*?)\}(.*)$/u.exec(s);
  if (braceMatch) {
    const [, prefix, oldPart, newPart, suffix] = braceMatch;
    const oldPath = `${prefix}${oldPart}${suffix}`.replace(/\/\/+/gu, '/').replace(/^\//u, '');
    const newPath = `${prefix}${newPart}${suffix}`.replace(/\/\/+/gu, '/').replace(/^\//u, '');
    return [oldPath, newPath].filter(Boolean);
  }
  const parts = s.split(' => ');
  if (parts.length === 2) {
    return [parts[0].trim(), parts[1].trim()].filter(Boolean);
  }
  return [s];
}

function capDiffStatLines(text, maxChars = 3000) {
  const s = String(text ?? '').trim();
  if (!s || s.length <= maxChars) return s;
  const sliced = s.slice(0, maxChars);
  const lastNl = sliced.lastIndexOf('\n');
  return lastNl > 0 ? sliced.slice(0, lastNl).trimEnd() : sliced.trimEnd();
}

export function filterGitChangesByTargetFiles(gitChanges, targetFiles, { workspacePath = '', repoRoot = '' } = {}) {
  if (!gitChanges || typeof gitChanges !== 'object') return gitChanges;
  const targets = toRepoRelativeTargets(targetFiles, workspacePath, repoRoot || gitChanges.repoRoot || '');
  if (targets.length === 0) return gitChanges;
  const matches = (file) => {
    const relPath = normalizeTargetFiles([file])[0] || '';
    if (!relPath) return false;
    return isPathWithinTargetFiles(relPath, targets);
  };
  const out = { ...gitChanges };
  for (const key of ['newlyChangedFiles', 'preExistingFiles', 'allChangedFiles']) {
    if (Array.isArray(gitChanges[key])) {
      out[key] = gitChanges[key].filter((file) => matches(file));
    }
  }
  if (typeof gitChanges.diffStat === 'string' && gitChanges.diffStat.trim()) {
    const lines = gitChanges.diffStat.split(/\r?\n/u);
    const fileLineRe = /^\s*(.+?)\s*\|\s*(?:\d+|Bin\b)/u;
    let sawFileLine = false;
    let droppedFileLines = 0;
    const keptFileLines = [];
    const keptOtherLines = [];
    for (const l of lines) {
      const m = fileLineRe.exec(l);
      if (m) {
        sawFileLine = true;
        if (expandGitStatRenamePaths(m[1].trim()).some((p) => matches(p))) keptFileLines.push(l);
        else droppedFileLines++;
      } else {
        keptOtherLines.push(l);
      }
    }
    if (sawFileLine) {
      out.diffStat = capDiffStatLines(
        (droppedFileLines > 0 ? keptFileLines : [...keptFileLines, ...keptOtherLines]).join('\n'),
      );
    }
  }
  return out;
}

export function mergeUsage(...usages) {
  const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const mergePlainObjects = (objs) => {
    const merged = {};
    const keySet = new Set();
    for (const obj of objs) {
      for (const k of Object.keys(obj)) keySet.add(k);
    }
    for (const k of keySet) {
      let hasNumber = false;
      let sum = 0;
      const nestedObjs = [];
      let lastOther;
      let hasOther = false;
      for (const obj of objs) {
        const v = obj[k];
        if (typeof v === 'number' && Number.isFinite(v)) {
          hasNumber = true;
          sum += v;
        } else if (isObj(v)) {
          nestedObjs.push(v);
        } else if (v !== undefined && v !== null) {
          hasOther = true;
          lastOther = v;
        } else if (v === null && !hasNumber && nestedObjs.length === 0 && !hasOther) {
          hasOther = true;
          lastOther = null;
        }
      }
      if (hasNumber) {
        merged[k] = sum;
      } else if (nestedObjs.length > 0) {
        merged[k] = nestedObjs.length === 1 ? { ...nestedObjs[0] } : mergePlainObjects(nestedObjs);
      } else if (hasOther) {
        merged[k] = lastOther;
      }
    }
    return merged;
  };
  const normalizeUsageItem = (item) => {
    const copy = { ...item };
    const input = item.input_tokens ?? item.prompt_tokens;
    if (input !== undefined && input !== null) copy.input_tokens = input;
    else delete copy.input_tokens;
    delete copy.prompt_tokens;
    const output = item.output_tokens ?? item.completion_tokens;
    if (output !== undefined && output !== null) copy.output_tokens = output;
    else delete copy.output_tokens;
    delete copy.completion_tokens;
    return copy;
  };
  const items = usages.flat().filter(isObj).map(normalizeUsageItem);
  if (items.length === 0) return null;
  if (items.length === 1) return Object.keys(items[0]).length > 0 ? { ...items[0] } : null;
  const out = mergePlainObjects(items);
  if (Object.hasOwn(out, 'total_tokens')) {
    const sumPerItemTotal = items.reduce((total, item) => {
      const hasItemTotal =
        typeof item.total_tokens === 'number' && Number.isFinite(item.total_tokens);
      if (hasItemTotal) return total + item.total_tokens;
      const input = Number(item.input_tokens ?? item.prompt_tokens) || 0;
      const output = Number(item.output_tokens ?? item.completion_tokens) || 0;
      return total + input + output;
    }, 0);
    const mergedInputOutput =
      (Number(out.input_tokens ?? out.prompt_tokens) || 0) +
      (Number(out.output_tokens ?? out.completion_tokens) || 0);
    out.total_tokens = Math.max(sumPerItemTotal, mergedInputOutput);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function linkAbortSignals(parentSignal, childController) {
  if (!parentSignal) return () => {};
  if (parentSignal.aborted) {
    childController.abort();
    return () => {};
  }
  const onAbort = () => childController.abort();
  parentSignal.addEventListener('abort', onAbort, { once: true });
  return () => parentSignal.removeEventListener('abort', onAbort);
}

export function extractTaskTitle(rawTask, secrets = [], maxChars = 72) {
  if (typeof rawTask !== 'string' || !rawTask.trim()) return '';
  const lines = rawTask.split(/\r?\n/u);
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^[\p{P}\p{S}\s]+$/u.test(line)) continue;

    let prev = '';
    while (line && line !== prev) {
      prev = line;
      line = line
        .replace(/^#{1,6}\s*/u, '')
        .replace(/^>\s*/u, '')
        .replace(/^[-*+]\s+/u, '')
        .replace(/^\d+[.)]\s+/u, '')
        .replace(/^\[(?: |x|X)\]\s*/u, '')
        .trim();
    }
    if (!line || /^[\p{P}\p{S}\s]+$/u.test(line)) continue;

    const cleaned = redactSecrets(line, secrets).replace(/\s+/gu, ' ').trim();
    if (!cleaned) continue;
    return cleaned.length > maxChars ? `${sliceUtf16Safe(cleaned, maxChars - 1).trimEnd()}…` : cleaned;
  }
  return '';
}

export function sanitizeConversationId(raw, secrets = []) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let cleaned = redactSecrets(raw.trim(), secrets).replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, '');
  cleaned = redactSecrets(cleaned, secrets).replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, '');
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, 128);
}

export function extractWorkspaceName(workspacePath, secrets = [], maxChars = 64) {
  if (typeof workspacePath !== 'string' || !workspacePath.trim()) return '';
  const parts = workspacePath.split(/[\\/]+/u).filter(Boolean);
  if (parts.length === 0) return '';
  let seg = parts[parts.length - 1];
  if (!seg || /^[A-Za-z]:$/u.test(seg) || seg === '.' || seg === '..') return '';
  seg = seg
    .replace(/^[A-Za-z]:/u, '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  seg = redactSecrets(seg, secrets)
    .replace(/[\\/]+/gu, '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/gu, '')
    .trim();
  if (!seg || seg === '.' || seg === '..') return '';
  return sliceUtf16Safe(seg, maxChars);
}

export function resolveSubscriptionCliId(provider) {
  if (provider?.cli === 'dsh') return 'dsh';
  if (provider?.cli === 'opencode') return 'opencode';
  if (provider?.cli === 'codex') return 'codex';
  if (provider?.cli === 'pi') return 'pi';
  return 'agy';
}

export function getPreferredCliCandidates(provider, model = '') {
  if (!provider) return ['codex'];
  if (provider.kind === 'subscription') {
    return [resolveSubscriptionCliId(provider)];
  }
  if (provider.wireApi === 'anthropic') {
    return ['claude', 'pi'];
  }
  if (provider.wireApi === 'gemini') {
    return [];
  }
  const modelLower = String(model || provider.defaultModel || '').toLowerCase();
  const provHint = `${provider.templateId || ''} ${provider.name || ''}`.toLowerCase();
  if (modelLower.includes('deepseek') || provHint.includes('deepseek')) {
    return ['dsh', 'codex', 'pi'];
  }
  return ['codex', 'pi'];
}

export async function resolveRuntimeRunner({ provider, slot, stage, cliManager, hasApiKey = false }) {
  const requested = String(slot?.runner || 'auto').trim();
  // 1. Official subscription providers: Antigravity uses agy CLI; DeepSeek Harness uses dsh CLI;
  //    OpenCode Go prefers opencode CLI, or allows direct HTTP in plan stage if personal API key is configured.
  if (provider.kind === 'subscription') {
    const cliId = resolveSubscriptionCliId(provider);
    if (requested === 'http') {
      if (stage === 'implement') {
        return {
          ok: false,
          runnerId: 'http',
          executable: null,
          error: 'Direct HTTP API cannot edit local files during Implementation. Switch this node to Auto or a CLI runner.',
        };
      }
      if (cliId === 'opencode' && hasApiKey) {
        return { ok: true, runnerId: 'http', executable: null, error: '' };
      }
      return {
        ok: false,
        runnerId: 'http',
        executable: null,
        error:
          cliId === 'opencode'
            ? 'Direct HTTP planning on OpenCode requires a configured API key.'
            : `Subscription provider "${provider.id}" does not support direct HTTP; use "${cliId}" CLI.`,
      };
    }
    if (requested !== 'auto' && requested !== '' && requested !== cliId) {
      return {
        ok: false,
        runnerId: requested,
        executable: null,
        error: `Subscription provider "${provider.id}" only supports "${cliId}" CLI.`,
      };
    }
    const cliInfo = await cliManager.resolveExecutable(cliId);
    if (!cliInfo) {
      if (cliId === 'opencode' && stage === 'plan' && hasApiKey) {
        return { ok: true, runnerId: 'http', executable: null, error: '' };
      }
      return {
        ok: false,
        runnerId: cliId,
        executable: null,
        error: `Official CLI "${cliId}" is not installed. Install it in CLI Tools.`,
      };
    }
    return { ok: true, runnerId: cliId, executable: cliInfo.executable, error: '' };
  }

  const isUnifiedPacky = isUnifiedPackyProvider(provider);
  const slotTokenGroup = String(slot?.tokenGroup || '').trim().toLowerCase();
  const effectivePackyGroup = isPackyCodeProvider(provider)
    ? slotTokenGroup || String(provider.tokenGroup || '').trim().toLowerCase()
    : '';
  if (isUnifiedPacky && !effectivePackyGroup) {
    return {
      ok: false,
      runnerId: 'auto',
      executable: null,
      error: 'PackyCode slot requires selecting a confirmed token group before running.',
    };
  }
  const effectiveWireApi =
    isUnifiedPacky && effectivePackyGroup
      ? resolvePackyGroupWireApi(effectivePackyGroup)
      : provider.wireApi;
  const packyCompliance = getPackyGroupCompliance(provider, getEffectiveBaseUrl(provider), {
    tokenGroupOverride: effectivePackyGroup,
  });

  // 1b. PackyCode compliance guard (P0): restricted groups (`cc`, `codex`, `codex-sale`)
  //     strictly forbid third-party / direct HTTP clients to prevent PackyAPI environment-check bans.
  if (packyCompliance.restricted) {
    const reqCli = packyCompliance.requiredCli;
    if (requested === 'http' || (requested !== 'auto' && requested !== '' && requested !== reqCli)) {
      return {
        ok: false,
        runnerId: reqCli,
        executable: null,
        error: `PackyCode "${packyCompliance.group}" group forbids third-party / direct HTTP access to prevent account ban. Use official "${reqCli}" CLI directly (or switch to a third-party-allowed group like cc-sale / azure-officially).`,
      };
    }
    const cliInfo = await cliManager.resolveExecutable(reqCli);
    if (!cliInfo) {
      return {
        ok: false,
        runnerId: reqCli,
        executable: null,
        error: `PackyCode "${packyCompliance.group}" group requires official "${reqCli}" CLI directly (direct HTTP fallback is blocked for account safety). Install "${reqCli}" in CLI Tools.`,
      };
    }
    return { ok: true, runnerId: reqCli, executable: cliInfo.executable, error: '' };
  }

  if (effectiveWireApi === 'gemini' && requested !== 'pi') {
    if (stage === 'implement') {
      return {
        ok: false,
        runnerId: 'http',
        executable: null,
        error:
          'Native Gemini REST protocol supports read-only Stage 2 planning via HTTP only; use Antigravity CLI or an OpenAI/Anthropic-compatible endpoint for Stage 3 workspace editing.',
      };
    }
    if (stage === 'plan' && (requested === 'auto' || requested === '' || requested === 'http')) {
      if (hasApiKey || provider.kind === 'payg') {
        return { ok: true, runnerId: 'http', executable: null, error: '' };
      }
      return {
        ok: false,
        runnerId: 'http',
        executable: null,
        error: 'Native Gemini REST protocol requires an API key for Stage 2 HTTP planning.',
      };
    }
    if (stage === 'plan') {
      return {
        ok: false,
        runnerId: requested,
        executable: null,
        error: `Native Gemini REST protocol does not support CLI runner "${requested}"; switch this slot to Auto or Direct HTTP for Stage 2 planning.`,
      };
    }
  }

  // 2. Explicit pure HTTP API direct mode
  if (requested === 'http') {
    if (stage === 'implement') {
      return {
        ok: false,
        runnerId: 'http',
        executable: null,
        error: 'Direct HTTP API cannot edit local files during Implementation. Switch this node to Auto or a CLI runner.',
      };
    }
    return { ok: true, runnerId: 'http', executable: null, error: '' };
  }

  // 3. Explicit CLI override on this slot (or legacy provider.cli if non-auto)
  if (requested !== 'auto' && requested !== '') {
    if (requested === 'opencode') {
      return {
        ok: false,
        runnerId: 'opencode',
        executable: null,
        error:
          'OpenCode CLI only supports the OpenCode Go subscription provider (it does not forward custom Base URLs or third-party PAYG keys). Switch this node to Auto or a compatible CLI runner.',
      };
    }
    if (requested === 'agy') {
      return {
        ok: false,
        runnerId: 'agy',
        executable: null,
        error:
          'Antigravity CLI only supports the official Antigravity subscription provider (it does not forward custom Base URLs or third-party PAYG keys). Switch this node to Auto or a compatible CLI runner.',
      };
    }
    const cliInfo = await cliManager.resolveExecutable(requested);
    if (!cliInfo) {
      return {
        ok: false,
        runnerId: requested,
        executable: null,
        error: `Official CLI "${requested}" is not installed. Install it in CLI Tools.`,
      };
    }
    return { ok: true, runnerId: requested, executable: cliInfo.executable, error: '' };
  }

  // 4. Dynamic runtime resolution (Auto): pick best installed compatible CLI,
  //    or seamlessly fall back to pure HTTP direct API in Detail Planning!
  //    Note: Codex CLI v0.178+ strictly speaks OpenAI Responses API (`wire_api = "responses"`),
  //    so for non-OpenAI models configured on `wireApi === "chat"` during read-only planning,
  //    prefer direct HTTP (`chat/completions`) instead of failing on `/responses`.
  const effectiveProviderForCandidates =
    effectiveWireApi !== provider.wireApi ? { ...provider, wireApi: effectiveWireApi } : provider;
  const candidates = getPreferredCliCandidates(effectiveProviderForCandidates, slot?.model);
  const effModelLower = String(slot?.model || provider.defaultModel || '').toLowerCase();
  const isResponsesCompatibleModel = /^(?:gpt-|o[134](?:-|$)|codex)/iu.test(effModelLower);
  if (
    stage === 'implement' &&
    requested === 'auto' &&
    effectiveWireApi === 'chat' &&
    candidates.includes('codex') &&
    effModelLower &&
    !isResponsesCompatibleModel
  ) {
    const searchOrder = ['dsh', 'pi', 'codex'];
    for (const cliId of searchOrder) {
      const cliInfo = await cliManager.resolveExecutable(cliId);
      if (cliInfo) {
        return { ok: true, runnerId: cliId, executable: cliInfo.executable, error: '' };
      }
    }
    return {
      ok: false,
      runnerId: candidates[0],
      executable: null,
      error: `No compatible local CLI (${searchOrder.join(' / ')}) is installed for workspace implementation. Install it in CLI Tools.`,
    };
  }

  for (const cliId of candidates) {
    if (
      stage === 'plan' &&
      effectiveWireApi === 'chat' &&
      cliId === 'codex' &&
      effModelLower &&
      !isResponsesCompatibleModel
    ) {
      continue;
    }
    const cliInfo = await cliManager.resolveExecutable(cliId);
    if (cliInfo) {
      return { ok: true, runnerId: cliId, executable: cliInfo.executable, error: '' };
    }
  }

  if (stage === 'plan') {
    return { ok: true, runnerId: 'http', executable: null, error: '' };
  }

  return {
    ok: false,
    runnerId: candidates[0],
    executable: null,
    error: `No compatible local CLI (${candidates.join(' / ')}) is installed for workspace implementation. Install it in CLI Tools.`,
  };
}

export class ModelRouter {
  constructor({
    store,
    cliManager,
    agyQuotaCache,
    opencodeEffortsCache = null,
    logger = null,
    customRunners = null,
    transientRetryBaseMs = 350,
    ensembleQuorumGraceMs = DEFAULT_ENSEMBLE_QUORUM_GRACE_MS,
    pluginVersion = '',
    pollToolName = 'poll_scheduler_run',
  }) {
    this.store = store;
    this.cliManager = cliManager;
    this.agyQuotaCache = agyQuotaCache;
    this.opencodeEffortsCache = opencodeEffortsCache;
    this.logger = logger;
    this.pluginVersion = String(pluginVersion ?? '').trim().replace(/^v/iu, '').trim().slice(0, 32);
    this.pollToolName = String(pollToolName || 'poll_scheduler_run').trim() || 'poll_scheduler_run';
    this.transientRetryBaseMs = Number.isFinite(Number(transientRetryBaseMs)) ? Number(transientRetryBaseMs) : 350;
    this.ensembleQuorumGraceMs =
      Number.isFinite(ensembleQuorumGraceMs) && ensembleQuorumGraceMs > 0
        ? ensembleQuorumGraceMs
        : DEFAULT_ENSEMBLE_QUORUM_GRACE_MS;
    this.runners = customRunners || {
      agy: runAgyTask,
      codex: runCodexTask,
      opencode: runOpencodeTask,
      dsh: runDshTask,
      claude: runClaudeTask,
      pi: runPiTask,
      http: runHttpTask,
    };
    this.activeRuns = new Map(); // runId -> { id, stage, mode, workspaceKey, targetFiles, providerId, model, startedAt, startedAtMs, controller, promise }
    this.providerInFlight = new Map(); // providerId -> count
    this.drainingProviderSlots = new Map(); // providerId -> Set<Promise> (aborted race/ensemble branches still terminating)
    this.completedRuns = new Map(); // runId -> full result (LRU capped at 10 for async polling)
    this.recentParallelScopes = []; // bounded recent Stage 3 parallel target scopes for sibling out-of-scope exclusion
  }

  _registerDrainingBranch(providerId, branchPromise) {
    if (!providerId || !branchPromise) return;
    let set = this.drainingProviderSlots.get(providerId);
    if (!set) {
      set = new Set();
      this.drainingProviderSlots.set(providerId, set);
    }
    set.add(branchPromise);
    branchPromise.finally(() => {
      const cur = this.drainingProviderSlots.get(providerId);
      if (!cur) return;
      cur.delete(branchPromise);
      if (cur.size === 0) this.drainingProviderSlots.delete(providerId);
    });
  }

  async _waitForDrainingProvider(providerId, signal = null, maxWaitMs = 3000) {
    const set = this.drainingProviderSlots.get(providerId);
    if (!set || set.size === 0 || signal?.aborted) return false;
    const settled = Promise.allSettled([...set]).then(() => true);
    let timer = null;
    let onAbort = null;
    try {
      const waiters = [
        settled,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), maxWaitMs);
          timer.unref?.();
        }),
      ];
      if (signal) {
        waiters.push(
          new Promise((resolve) => {
            onAbort = () => resolve(false);
            signal.addEventListener('abort', onAbort, { once: true });
          }),
        );
      }
      return await Promise.race(waiters);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  _getProviderConcurrencyCap(provider) {
    const resolved =
      typeof provider === 'string'
        ? Object.hasOwn(this.store?.config?.providers || {}, provider)
          ? this.store.config.providers[provider]
          : null
        : provider;
    return resolved?.kind === 'subscription' ? 1 : 2;
  }

  _isProviderAtCapacity(provider) {
    const resolved =
      typeof provider === 'string'
        ? Object.hasOwn(this.store?.config?.providers || {}, provider)
          ? this.store.config.providers[provider]
          : null
        : provider;
    const providerId = typeof provider === 'string' ? provider : resolved?.id;
    if (!providerId) return false;
    const cap = this._getProviderConcurrencyCap(resolved || provider);
    const inFlight = this.providerInFlight.get(providerId) || 0;
    return inFlight >= cap;
  }

  _acquireProviderSlot(provider) {
    const providerId = typeof provider === 'string' ? provider : provider?.id;
    if (!providerId) return false;
    const resolved =
      typeof provider === 'string'
        ? Object.hasOwn(this.store?.config?.providers || {}, provider)
          ? this.store.config.providers[provider]
          : provider
        : provider;
    const cap = this._getProviderConcurrencyCap(resolved);
    const inFlight = this.providerInFlight.get(providerId) || 0;
    if (inFlight >= cap) return false;
    this.providerInFlight.set(providerId, inFlight + 1);
    return true;
  }

  _releaseProviderSlot(providerId) {
    if (!providerId) return;
    const cur = this.providerInFlight.get(providerId) || 0;
    if (cur <= 1) {
      this.providerInFlight.delete(providerId);
    } else {
      this.providerInFlight.set(providerId, cur - 1);
    }
  }

  _reorderQueueForConcurrency(queue, { preferredCount = 0 } = {}) {
    const providers = this.store.config.providers || {};
    const list = Array.isArray(queue) ? queue : [];
    const prefLimit = Number.isFinite(Number(preferredCount))
      ? Math.max(0, Math.min(list.length, Math.floor(Number(preferredCount))))
      : 0;
    const entries = list.map((slot, index) => {
      const provider = Object.hasOwn(providers, slot.providerId) ? providers[slot.providerId] : null;
      const inFlight = this.providerInFlight.get(slot.providerId) || 0;
      const cap = provider ? this._getProviderConcurrencyCap(provider) : Number.POSITIVE_INFINITY;
      return {
        slot,
        index,
        inFlight,
        cap,
        preferred: index < prefLimit,
        isIdle: inFlight === 0,
        atCap: inFlight >= cap,
      };
    });
    const compareBelowCap = (a, b) => {
      if (a.isIdle !== b.isIdle) return a.isIdle ? -1 : 1;
      if (!a.isIdle && a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;
      return a.index - b.index;
    };
    const belowCap = entries.filter((entry) => !entry.atCap);
    const atCap = entries
      .filter((entry) => entry.atCap)
      .sort((a, b) => a.index - b.index);
    if (prefLimit > 0) {
      const preferredBelowCap = belowCap.filter((entry) => entry.preferred).sort(compareBelowCap);
      const otherBelowCap = belowCap.filter((entry) => !entry.preferred).sort(compareBelowCap);
      return [...preferredBelowCap, ...otherBelowCap, ...atCap].map((entry) => entry.slot);
    }
    belowCap.sort(compareBelowCap);
    return [...belowCap, ...atCap].map((entry) => entry.slot);
  }

  _summarizeActiveRun(entry) {
    if (!entry) return null;
    return {
      id: entry.id,
      stage: entry.stage,
      mode: entry.mode || 'serial',
      providerId: entry.providerId,
      model: entry.model,
      ...(Array.isArray(entry.branches) && entry.branches.length > 0
        ? { branches: entry.branches.map((b) => ({ ...b })) }
        : {}),
      startedAt: entry.startedAt,
      elapsedMs: Date.now() - entry.startedAtMs,
      ...(entry.presetMeta ? { preset: { ...entry.presetMeta, fallbackReasons: [...(entry.presetMeta.fallbackReasons || [])] } } : {}),
    };
  }

  getActiveRunsSummary() {
    return [...this.activeRuns.values()].map((entry) => this._summarizeActiveRun(entry));
  }

  getActiveRunSummary() {
    return this.getActiveRunsSummary()[0] || null;
  }

  cancelActiveRun(runId) {
    const cancelAll = runId === undefined || runId === null;
    if (!cancelAll) {
      const targetId = String(runId).trim();
      if (!targetId) {
        const error = 'runId must be a non-empty string; omit runId to cancel all active runs.';
        return {
          cancelled: false,
          error,
          runId: String(runId),
          cancelledRunIds: [],
          message: error,
        };
      }
      const target = this.activeRuns.get(targetId);
      if (!target) {
        return { cancelled: false, runId: targetId, cancelledRunIds: [], message: `No active run with id ${targetId}.` };
      }
      target.controller.abort();
      this.logger?.warn('model', 'run.cancel', `Run ${targetId} abort requested by user`, {
        runId: targetId,
        stage: target.stage,
        providerId: target.providerId,
        model: target.model,
      });
      return {
        cancelled: true,
        runId: targetId,
        cancelledRunIds: [targetId],
        message: `Abort signal sent to run ${targetId}.`,
      };
    }

    if (this.activeRuns.size === 0) {
      return { cancelled: false, runId: '', cancelledRunIds: [], message: 'No active run.' };
    }
    const cancelledRunIds = [];
    for (const [id, entry] of this.activeRuns.entries()) {
      entry.controller.abort();
      cancelledRunIds.push(id);
      this.logger?.warn('model', 'run.cancel', `Run ${id} abort requested by user`, {
        runId: id,
        stage: entry.stage,
        providerId: entry.providerId,
        model: entry.model,
      });
    }
    return {
      cancelled: true,
      runId: cancelledRunIds[0] || '',
      cancelledRunIds,
      message: `Abort signal sent to ${cancelledRunIds.length} active run(s): ${cancelledRunIds.join(', ')}.`,
    };
  }

  _pruneCompletedRuns(now = Date.now()) {
    for (const [runId, entry] of [...this.completedRuns.entries()]) {
      const completedAt = Number(entry?.completedAt ?? entry?.result?.completedAt ?? 0);
      if (!Number.isFinite(completedAt) || completedAt <= 0 || now - completedAt > COMPLETED_RUN_TTL_MS) {
        this.completedRuns.delete(runId);
      }
    }
    while (this.completedRuns.size > MAX_COMPLETED_RUNS) {
      const oldestKey = this.completedRuns.keys().next().value;
      this.completedRuns.delete(oldestKey);
    }
  }

  _pruneRecentParallelScopes(now = Date.now()) {
    if (!Array.isArray(this.recentParallelScopes)) this.recentParallelScopes = [];
    const activeParallelWorkspaces = [];
    const activeParallelRepoRoots = new Set();
    for (const run of this.activeRuns?.values?.() || []) {
      if (!run || run.stage !== 'implement' || run.mode !== 'parallel') continue;
      activeParallelWorkspaces.push(run.workspaceKey || '');
      if (run.repoRootKey) activeParallelRepoRoots.add(run.repoRootKey);
    }
    const overlapsActiveWorkspace = (entry) => {
      if (activeParallelWorkspaces.length === 0) return false;
      if (entry.repoRootKey && activeParallelRepoRoots.has(entry.repoRootKey)) return true;
      const entryWorkspaceKey = entry.workspaceKey || '';
      return activeParallelWorkspaces.some((wsKey) => workspacesOverlap(wsKey, entryWorkspaceKey));
    };

    const retained = this.recentParallelScopes.filter((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const completedAtMs = Number(entry.completedAtMs);
      if (!Number.isFinite(completedAtMs)) return false;
      if (now - completedAtMs <= COMPLETED_RUN_TTL_MS) return true;
      return overlapsActiveWorkspace(entry);
    });

    const activeScopes = [];
    const inactiveScopes = [];
    for (const entry of retained) {
      if (overlapsActiveWorkspace(entry)) activeScopes.push(entry);
      else inactiveScopes.push(entry);
    }
    if (inactiveScopes.length > MAX_RECENT_PARALLEL_SCOPES) {
      inactiveScopes.splice(0, inactiveScopes.length - MAX_RECENT_PARALLEL_SCOPES);
    }
    const keptInactive = new Set(inactiveScopes);
    this.recentParallelScopes = retained.filter(
      (entry) => activeScopes.includes(entry) || keptInactive.has(entry),
    );
    return this.recentParallelScopes;
  }

  _rememberCompletedRun(runId, result) {
    const now = Date.now();
    this._pruneCompletedRuns(now);
    this.completedRuns.set(runId, { result, completedAt: now });
    this._pruneCompletedRuns(now);
  }

  clearCompletedRuns() {
    this.completedRuns.clear();
  }

  _buildCandidateQueue(stage, preferredProvider = '', { withMeta = false, presetPreferredModels = [] } = {}) {
    const config = this.store.config;
    const providers = config.providers || {};
    const findProvider = (pid) =>
      typeof pid === 'string' && Object.hasOwn(providers, pid) ? providers[pid] : null;
    const baseQueue = (config.routing[stage] || []).filter((slot) => {
      if (!slot.enabled) return false;
      const provider = findProvider(slot.providerId);
      return Boolean(provider && provider.enabled);
    });

    const rawPreferred = String(preferredProvider ?? '').trim();
    if (!rawPreferred) {
      const prefList = Array.isArray(presetPreferredModels) ? presetPreferredModels : [];
      if (prefList.length === 0) {
        return withMeta ? { queue: baseQueue, preferredCount: 0, matchedPresetSlotIds: [], missingPresetModels: [] } : baseQueue;
      }
      const matched = [];
      const matchedIds = new Set();
      const missingPresetModels = [];
      for (const prefEntry of prefList) {
        let hitCount = 0;
        for (const slot of baseQueue) {
          if (matchedIds.has(slot.id)) continue;
          const prov = findProvider(slot.providerId);
          const candidateView = {
            providerId: slot.providerId,
            model: slot.model || '',
            effectiveModel: slot.model || prov?.defaultModel || '',
            tokenGroup: slot.tokenGroup || '',
          };
          if (doesSlotMatchPreferredModel(candidateView, prefEntry)) {
            matched.push(slot);
            matchedIds.add(slot.id);
            hitCount++;
          }
        }
        if (hitCount === 0) {
          const alreadyActive = baseQueue.some((slot) => {
            const prov = findProvider(slot.providerId);
            return doesSlotMatchPreferredModel(
              {
                providerId: slot.providerId,
                model: slot.model || '',
                effectiveModel: slot.model || prov?.defaultModel || '',
                tokenGroup: slot.tokenGroup || '',
              },
              prefEntry,
            );
          });
          if (!alreadyActive) {
            missingPresetModels.push(formatPreferredModelLabel(prefEntry));
          }
        }
      }
      const rest = baseQueue.filter((slot) => !matchedIds.has(slot.id));
      const queue = [...matched, ...rest];
      return withMeta
        ? {
            queue,
            preferredCount: matched.length,
            matchedPresetSlotIds: [...matchedIds],
            missingPresetModels,
          }
        : queue;
    }

    const pref = rawPreferred.toLowerCase();
    // Resolve exact slot/provider matches strictly ahead of fuzzy label/model matches.
    const exactPreferred = [];
    const fuzzyPreferred = [];
    const rest = [];
    for (const slot of baseQueue) {
      const provider = findProvider(slot.providerId);
      const providerName = String(provider?.name ?? '').trim().toLowerCase();
      const isExact =
        String(slot.id ?? '').toLowerCase() === pref ||
        String(slot.providerId ?? '').toLowerCase() === pref ||
        (providerName && providerName === pref);
      if (isExact) {
        exactPreferred.push(slot);
      } else if (
        String(slot.label ?? '').toLowerCase().includes(pref) ||
        String(slot.model ?? '').toLowerCase().includes(pref)
      ) {
        fuzzyPreferred.push(slot);
      } else {
        rest.push(slot);
      }
    }

    // Exact enabled provider match outside the queue still takes precedence over fuzzy matches.
    let exactProvider = null;
    for (const [pid, p] of Object.entries(providers)) {
      if (!p || typeof p !== 'object' || !p.enabled) continue;
      if (
        pid.toLowerCase() === pref ||
        String(p.name ?? '').trim().toLowerCase() === pref
      ) {
        exactProvider = { canonicalId: pid, provider: p };
        break;
      }
    }
    const preferred = [...exactPreferred];
    if (exactProvider) {
      const alreadyQueued = baseQueue.some(
        (slot) => String(slot.providerId) === exactProvider.canonicalId,
      );
      const alreadyPreferred = preferred.some(
        (slot) => String(slot.providerId) === exactProvider.canonicalId,
      );
      if (!alreadyQueued && !alreadyPreferred) {
        const prefProvider = exactProvider.provider;
        const canonicalId = exactProvider.canonicalId;
        preferred.push({
          id: `override-${canonicalId}`,
          providerId: canonicalId,
          model: prefProvider.defaultModel || '',
          label: `${prefProvider.name || canonicalId} (临时指定)`,
          enabled: true,
          quotaGroup: prefProvider.quotaGroupOverride || '',
        });
      }
    }
    preferred.push(...fuzzyPreferred);

    const queue = [...preferred, ...rest];
    return withMeta ? { queue, preferredCount: preferred.length } : queue;
  }

  /**
   * Start a run in the background (decoupled from any single MCP request timeout)
   * and return `{ ok: true, runId }` immediately so callers can await it via `waitForRun()`
   * or poll across multiple MCP tool calls without losing progress at the 3-minute MCP limit.
   */
  startRun({
    stage,
    prompt,
    workspacePath = '',
    preferredProvider = '',
    taskTitle = '',
    conversationId = '',
    sessionTitle = '',
    targetFiles = [],
    presetId = '',
  }) {
    const depth = Number(process.env.MODEL_SCHEDULER_DEPTH || 0);
    if (depth >= 1) {
      return {
        ok: false,
        status: 'blocked_recursion',
        error: `Recursive scheduling blocked (MODEL_SCHEDULER_DEPTH=${depth}). Execute this stage directly instead of re-invoking Model_Scheduler.`,
        attempts: [],
      };
    }

    const effectiveWorkspacePath =
      stage === 'implement' ? String(workspacePath ?? '').trim() || process.cwd() : workspacePath;

    const escapingTargetFiles = findEscapingTargetFiles(targetFiles, effectiveWorkspacePath);
    if (escapingTargetFiles.length > 0) {
      return {
        ok: false,
        status: 'client_error',
        error: `targetFiles must be workspace-contained; escaping path(s) outside workspacePath: ${escapingTargetFiles.join(', ')}`,
        attempts: [],
      };
    }

    const rawPresetId = String(presetId ?? '').trim();
    const activePreset = rawPresetId
      ? findScenarioPresetById(this.store.config, rawPresetId, { includeDisabled: false })
      : null;
    const presetFallbackReasons = [];
    let presetFallbackApplied = false;
    if (rawPresetId && !activePreset) {
      presetFallbackApplied = true;
      presetFallbackReasons.push(`Scenario preset "${rawPresetId}" not found or disabled; fell back to default queue.`);
    }

    const pref = String(preferredProvider ?? '').trim();
    const presetPreferredModels =
      !pref && activePreset
        ? stage === 'plan'
          ? activePreset.routingOverride?.preferredPlanModels || []
          : activePreset.routingOverride?.preferredImplementModels || []
        : [];

    const routingCfg = this.store.config.routing || {};
    const globalPlanMode = normalizePlanMode(routingCfg.planMode, 'serial');
    const globalImplementMode = normalizeImplementMode(routingCfg.implementMode, 'serial');
    let planMode = globalPlanMode;
    let implementMode = globalImplementMode;
    if (!pref && activePreset) {
      if (stage === 'plan' && activePreset.routingOverride?.planMode && activePreset.routingOverride.planMode !== 'inherit') {
        planMode = normalizePlanMode(activePreset.routingOverride.planMode, globalPlanMode);
      } else if (
        stage === 'implement' &&
        activePreset.routingOverride?.implementMode &&
        activePreset.routingOverride.implementMode !== 'inherit'
      ) {
        implementMode = normalizeImplementMode(activePreset.routingOverride.implementMode, globalImplementMode);
      }
    }
    const maxParallel = normalizeMaxParallel(routingCfg.maxParallel, 2);
    const planConcurrency = normalizeMaxParallel(routingCfg.planConcurrency, maxParallel);
    const implementConcurrency = normalizeMaxParallel(routingCfg.implementConcurrency, maxParallel);
    let configuredMode = stage === 'plan' ? planMode : implementMode;
    const workspaceKey = normalizeWorkspaceKey(effectiveWorkspacePath);
    const normalizedTargetFiles = normalizeTargetFiles(targetFiles, effectiveWorkspacePath);
    const displayTargetFiles = normalizeTargetFiles(targetFiles, effectiveWorkspacePath, { preserveCase: true });

    const activeStageRuns = [...this.activeRuns.values()].filter((r) => r.stage === stage);
    const activeRunIds = [...this.activeRuns.keys()];

    if (stage === 'plan') {
      const eligiblePlanCount = countEligibleStageModels(routingCfg.plan, this.store.config.providers, {
        mode: 'parallel',
      });
      if (!pref && activePreset && planMode !== 'serial' && eligiblePlanCount < 2) {
        presetFallbackApplied = true;
        presetFallbackReasons.push(`Stage 2 mode "${planMode}" downgraded to serial (fewer than 2 eligible slots).`);
        planMode = 'serial';
        configuredMode = 'serial';
      }
      const cap =
        planMode === 'parallel'
          ? Math.min(4, Math.max(1, Math.min(planConcurrency, eligiblePlanCount)))
          : 1;
      if (activeStageRuns.length >= cap) {
        const firstActive = activeStageRuns[0];
        return {
          ok: false,
          status: 'busy',
          runId: firstActive.id,
          activeRunIds,
          error:
            planMode === 'parallel'
              ? `Reached max concurrent plan runs (${cap}: ${activeStageRuns.map((r) => r.id).join(', ')}). Poll with ${this.pollToolName} or cancel an active run.`
              : `Another task (${firstActive.id}, stage=${firstActive.stage}) is already running. Poll it with ${this.pollToolName} or cancel it in the Runs tab.`,
          attempts: [],
        };
      }
    } else {
      const eligibleImplCount = countEligibleStageModels(routingCfg.implement, this.store.config.providers, {
        mode: 'parallel',
        preferCliOnly: true,
      });
      if (!pref && activePreset && implementMode === 'parallel' && (eligibleImplCount < 2 || normalizedTargetFiles.length === 0)) {
        presetFallbackApplied = true;
        presetFallbackReasons.push(
          eligibleImplCount < 2
            ? 'Stage 3 mode "parallel" downgraded to serial (fewer than 2 eligible slots).'
            : 'Stage 3 mode "parallel" downgraded to serial (no targetFiles provided).',
        );
        implementMode = 'serial';
        configuredMode = 'serial';
      }
      const cap =
        implementMode === 'parallel'
          ? Math.min(4, Math.max(1, Math.min(implementConcurrency, eligibleImplCount)))
          : 1;
      if (activeStageRuns.length >= cap) {
        const firstActive = activeStageRuns[0];
        return {
          ok: false,
          status: 'busy',
          runId: firstActive.id,
          activeRunIds,
          error:
            implementMode === 'parallel'
              ? `Reached max concurrent implement runs (${cap}: ${activeStageRuns.map((r) => r.id).join(', ')}). Poll with ${this.pollToolName} or cancel an active run.`
              : `Another task (${firstActive.id}, stage=${firstActive.stage}) is already running; concurrent Stage 3 runs are rejected while serial mode is active or when canonical targetFiles are missing. Poll it with ${this.pollToolName} or cancel it in the Runs tab.`,
          attempts: [],
        };
      }
      const incomingImplementMode = implementMode === 'parallel' ? 'parallel' : 'serial';
      for (const other of activeStageRuns) {
        const otherWorkspaceKey = other.workspaceKey || '';
        if (!workspacesOverlap(otherWorkspaceKey, workspaceKey)) continue;
        if (otherWorkspaceKey !== workspaceKey) {
          return {
            ok: false,
            status: 'busy',
            runId: other.id,
            activeRunIds,
            error: `Parallel Stage 3 runs cannot overlap nested workspace roots (${other.id}).`,
            attempts: [],
          };
        }
        const incomingHasTargets = normalizedTargetFiles.length > 0;
        const otherHasTargets =
          Array.isArray(other.targetFiles) && other.targetFiles.length > 0;
        if (incomingImplementMode !== 'parallel' || other.mode === 'serial') {
          return {
            ok: false,
            status: 'busy',
            runId: other.id,
            activeRunIds,
            error: `Concurrent Stage 3 runs in the same workspace are not allowed when either run is serial (both must use parallel mode; conflicting active run: ${other.id}).`,
            attempts: [],
          };
        }
        if (!incomingHasTargets || !otherHasTargets) {
          return {
            ok: false,
            status: 'busy',
            runId: other.id,
            activeRunIds,
            error: `Parallel Stage 3 runs in the same workspace require explicit non-empty disjoint targetFiles on both runs (conflicting active run: ${other.id}).`,
            attempts: [],
          };
        }
        if (hasTargetFilesOverlap(normalizedTargetFiles, other.targetFiles)) {
          return {
            ok: false,
            status: 'busy',
            runId: other.id,
            activeRunIds,
            error: `Parallel Stage 3 targetFiles overlap with active run ${other.id} in the same workspace.`,
            attempts: [],
          };
        }
      }
    }

    const builtQueue = this._buildCandidateQueue(stage, preferredProvider, {
      withMeta: true,
      presetPreferredModels,
    });
    let queue = builtQueue.queue;
    const preferredCount = builtQueue.preferredCount;
    const matchedPresetSlotIds = builtQueue.matchedPresetSlotIds || [];
    if (Array.isArray(builtQueue.missingPresetModels) && builtQueue.missingPresetModels.length > 0) {
      presetFallbackApplied = true;
      for (const m of builtQueue.missingPresetModels) {
        presetFallbackReasons.push(`Preferred model "${m}" not active in queue; fell back to global queue.`);
      }
    }
    if (queue.length === 0) {
      const runId = `run-${randomUUID().slice(0, 8)}`;
      this.logger?.warn('model', 'run.no_providers', `No enabled providers in ${stage} queue`, {
        runId,
        stage,
        preferredProvider: preferredProvider || '',
      });
      return {
        ok: false,
        status: 'no_providers',
        error: `No enabled providers configured in the "${stage}" routing queue. Open Model_Scheduler console to configure providers.`,
        attempts: [],
      };
    }

    const useRace = stage === 'plan' && !pref && planMode === 'race' && (!activePreset || queue.length >= 2);
    const useEnsemble = stage === 'plan' && !pref && planMode === 'ensemble' && (!activePreset || queue.length >= 2);
    if (!pref && activePreset && stage === 'plan' && (planMode === 'race' || planMode === 'ensemble') && queue.length < 2) {
      presetFallbackApplied = true;
      presetFallbackReasons.push(`Stage 2 mode "${planMode}" downgraded to serial (only ${queue.length} active slot).`);
    }
    const effectiveMode = useRace
      ? 'race'
      : useEnsemble
        ? 'ensemble'
        : configuredMode === 'parallel' && queue.length >= 1
          ? 'parallel'
          : 'serial';

    const presetMeta = activePreset
      ? {
          id: activePreset.id,
          name: activePreset.name,
          fallbackApplied: presetFallbackApplied,
          fallbackReasons: presetFallbackReasons,
          matchedSlotIds: matchedPresetSlotIds,
          hadPreferredModels: presetPreferredModels.length > 0,
        }
      : rawPresetId
        ? {
            id: rawPresetId,
            name: '',
            notFound: true,
            fallbackApplied: true,
            fallbackReasons: presetFallbackReasons,
            matchedSlotIds: [],
            hadPreferredModels: false,
          }
        : null;

    let reservedProviderId = '';
    if (effectiveMode === 'parallel') {
      queue = this._reorderQueueForConcurrency(queue, { preferredCount });
      const firstProviderId = queue[0]?.providerId;
      if (firstProviderId && this._acquireProviderSlot(firstProviderId)) {
        reservedProviderId = firstProviderId;
      }
    }

    const runId = `run-${randomUUID().slice(0, 8)}`;
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const controller = new AbortController();

    const active = {
      id: runId,
      stage,
      mode: effectiveMode,
      workspacePath: effectiveWorkspacePath,
      workspaceKey,
      repoRootKey: '',
      targetFiles: normalizedTargetFiles,
      repoRelativeTargetFiles: [...normalizedTargetFiles],
      providerId: queue[0].providerId,
      model: queue[0].model,
      startedAt,
      startedAtMs,
      controller,
      promise: null,
      presetMeta,
    };
    this.activeRuns.set(runId, active);

    const commonArgs = {
      runId,
      stage,
      mode: effectiveMode,
      prompt,
      workspacePath: effectiveWorkspacePath,
      preferredProvider,
      taskTitle,
      conversationId,
      sessionTitle,
      queue,
      targetFiles: normalizedTargetFiles,
      displayTargetFiles,
      reservedProviderId,
      startedAt,
      startedAtMs,
      controller,
      active,
      maxCount: Math.min(4, Math.max(2, planConcurrency)),
    };

    const runnerPromise = useRace
      ? this._runRace(commonArgs)
      : useEnsemble
        ? this._runEnsemble(commonArgs)
        : this._runQueue(commonArgs);

    active.promise = runnerPromise
      .then((result) => {
        this._rememberCompletedRun(runId, result);
        return result;
      })
      .catch((err) => {
        const fallback = {
          ok: false,
          runId,
          status: 'failed',
          stage,
          mode: effectiveMode,
          winnerProviderId: null,
          winnerLabel: null,
          winnerModel: null,
          ...(this.pluginVersion ? { pluginVersion: this.pluginVersion } : {}),
          output: '',
          usage: null,
          git: null,
          durationMs: Date.now() - startedAtMs,
          attempts: [],
          error: err?.message || String(err),
        };
        this._rememberCompletedRun(runId, fallback);
        return fallback;
      })
      .finally(() => {
        this.activeRuns.delete(runId);
        if (
          stage === 'implement' &&
          effectiveMode === 'parallel' &&
          normalizedTargetFiles.length > 0
        ) {
          const completedAtMs = Date.now();
          this._pruneRecentParallelScopes(completedAtMs);
          this.recentParallelScopes.push({
            id: runId,
            workspacePath: effectiveWorkspacePath,
            workspaceKey,
            repoRootKey: active.repoRootKey || '',
            targetFiles: [...normalizedTargetFiles],
            repoRelativeTargetFiles: Array.isArray(active.repoRelativeTargetFiles)
              ? [...active.repoRelativeTargetFiles]
              : [...normalizedTargetFiles],
            startedAtMs,
            completedAtMs,
          });
          this._pruneRecentParallelScopes(completedAtMs);
        }
      });

    return {
      ok: true,
      runId,
      mode: effectiveMode,
      ...(presetMeta
        ? {
            preset: {
              id: presetMeta.id,
              name: presetMeta.name,
              ...(presetMeta.notFound ? { notFound: true } : {}),
              fallbackApplied: Boolean(presetMeta.fallbackApplied),
              ...(presetMeta.fallbackReasons?.length ? { fallbackReasons: [...presetMeta.fallbackReasons] } : {}),
            },
          }
        : {}),
    };
  }

  /**
   * Wait up to `waitMs` (0 = wait until completion) for an active or recently completed run.
   * When `waitMs > 0` (resumable async mode), both timer expiry and host request-signal abort
   * cleanly detach WITHOUT killing the background run (preventing short-timeout MCP hosts from
   * terminating long tasks; explicit user cancellation uses `cancelActiveRun()`).
   * When `waitMs === 0` (direct blocking `execute()`), `signal` forwards abort to the run.
   */
  async waitForRun(runId, { waitMs = 0, signal = null, onProgress = null } = {}) {
    this._pruneCompletedRuns();
    const completedEntry = this.completedRuns.get(runId);
    if (completedEntry) {
      const completed =
        completedEntry && typeof completedEntry === 'object' && Object.hasOwn(completedEntry, 'result') && !('stage' in completedEntry)
          ? completedEntry.result
          : completedEntry;
      return { done: true, result: completed };
    }
    const active = this.activeRuns.get(runId);
    if (!active) {
      return { done: true, notFound: true, result: null };
    }

    const resumable = waitMs > 0;
    let resolveDetach = null;
    const onExternalAbort = () => {
      if (resumable) {
        // Detach this poll cleanly without aborting the background run
        resolveDetach?.({
          done: false,
          runId,
          detachedBySignal: true,
          summary: this._summarizeActiveRun(active),
        });
        return;
      }
      if (!active.controller.signal.aborted) {
        this.logger?.warn('model', 'run.host_aborted', `Run ${runId} aborted by MCP host signal`, {
          runId,
          stage: active.stage,
        });
        active.controller.abort();
      }
    };
    if (signal) {
      if (signal.aborted) {
        if (resumable) {
          return { done: false, runId, detachedBySignal: true, summary: this._summarizeActiveRun(active) };
        }
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let progressTimer = null;
    if (typeof onProgress === 'function') {
      let tick = 0;
      progressTimer = setInterval(() => {
        tick++;
        const cur = this.activeRuns.get(runId) || active;
        try {
          Promise.resolve(
            onProgress({
              progress: tick,
              message: `${cur.stage} via ${cur.providerId}/${cur.model || 'default'} (${Math.round((Date.now() - cur.startedAtMs) / 1000)}s)`,
            }),
          ).catch(() => {});
        } catch {
          // isolate progress listener errors
        }
      }, 15_000);
      progressTimer.unref?.();
    }

    let waitTimer = null;
    try {
      if (resumable) {
        const raced = await Promise.race([
          active.promise.then((result) => ({ done: true, result })),
          new Promise((resolveWait) => {
            resolveDetach = resolveWait;
            waitTimer = setTimeout(() => {
              resolveWait({
                done: false,
                runId,
                summary: this._summarizeActiveRun(active),
              });
            }, waitMs);
            waitTimer.unref?.();
          }),
        ]);
        return raced;
      }
      const result = await active.promise;
      return { done: true, result };
    } finally {
      resolveDetach = null;
      if (waitTimer) clearTimeout(waitTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
  }

  get activeRunPromises() {
    const list = [...this.activeRuns.values()]
      .map((entry) => entry?.promise)
      .filter(Boolean);
    for (const set of this.drainingProviderSlots.values()) {
      for (const p of set) list.push(p);
    }
    return list;
  }

  async waitForAllActiveRuns(maxWaitMs = 2500) {
    const timeoutMs = Number(maxWaitMs);
    const hasFiniteTimeout = Number.isFinite(timeoutMs) && timeoutMs >= 0;
    const deadline = hasFiniteTimeout ? Date.now() + timeoutMs : Infinity;
    const seen = new Set();

    while (true) {
      const promises = this.activeRunPromises;
      if (promises.length === 0) break;
      for (const p of promises) seen.add(p);
      const remaining = hasFiniteTimeout ? deadline - Date.now() : Infinity;
      if (hasFiniteTimeout && remaining <= 0) break;
      const allSettled = Promise.allSettled(promises).then(() => true);
      if (hasFiniteTimeout) {
        let timer = null;
        try {
          await Promise.race([
            allSettled,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(false), remaining);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        await allSettled;
      }
    }

    let drainingCount = 0;
    for (const set of this.drainingProviderSlots.values()) drainingCount += set.size;
    const pendingCount = this.activeRuns.size + drainingCount;
    return {
      ok: pendingCount === 0,
      waitedCount: seen.size,
      pendingCount,
    };
  }

  async execute({
    stage,
    prompt,
    workspacePath = '',
    preferredProvider = '',
    taskTitle = '',
    conversationId = '',
    sessionTitle = '',
    targetFiles = [],
    signal = null,
    onProgress = null,
  }) {
    if (signal?.aborted) {
      return {
        ok: false,
        status: 'aborted',
        stage,
        error: 'Task aborted by user.',
        attempts: [],
      };
    }
    const started = this.startRun({
      stage,
      prompt,
      workspacePath,
      preferredProvider,
      taskTitle,
      conversationId,
      sessionTitle,
      targetFiles,
    });
    if (!started.ok) return started;
    const waited = await this.waitForRun(started.runId, { waitMs: 0, signal, onProgress });
    return waited.result;
  }

  _createSecretSyncer() {
    const seenSecrets = new Set();
    const secrets = [];
    let lastVariantsRef = null;
    const syncSecrets = () => {
      const hasExpanded = typeof this.store.getExpandedSecretVariants === 'function';
      if (hasExpanded) {
        const ref = this.store.getExpandedSecretVariants();
        if (ref && ref === lastVariantsRef) return secrets;
        lastVariantsRef = ref;
      }
      const next = this.store.getAllSecretValues?.() || [];
      for (const s of next) {
        if (s && !seenSecrets.has(s)) {
          seenSecrets.add(s);
          secrets.push(s);
        }
      }
      return secrets;
    };
    syncSecrets();
    return { secrets, syncSecrets };
  }

  async _preflightSlot({ runId, stage, slot, failover }) {
    const provider = Object.hasOwn(this.store.config.providers, slot.providerId)
      ? this.store.config.providers[slot.providerId]
      : null;
    if (!provider) return { ok: false, missingProvider: true, skipAttempt: null };

    const cooldownModelKey = resolveSlotCooldownModelKey(slot, provider);
    const cooldownKey = `${slot.providerId}:${cooldownModelKey}`;
    const activeCooldown = this.store.getProviderCooldown(cooldownKey);
    if (activeCooldown) {
      this.logger?.warn('model', 'run.slot.skip', `Skip ${slot.providerId} (${slot.model}): cooling down`, {
        runId,
        providerId: slot.providerId,
        model: slot.model,
        reason: activeCooldown.reason || activeCooldown.status,
      });
      return {
        ok: false,
        skipAttempt: {
          slotId: slot.id,
          providerId: slot.providerId,
          label: slot.label,
          model: slot.model,
          outcome: 'skipped',
          failureKind: activeCooldown.status,
          durationMs: 0,
          error: `Cooling down (${activeCooldown.reason || activeCooldown.status})`,
        },
      };
    }

    // Dynamically resolve execution engine at runtime (Auto / Direct HTTP / Official CLI)
    const opencodeHasKey =
      provider.cli === 'opencode' &&
      this.store.selectCandidateKeys(slot.providerId, Date.now(), { advanceCursor: false }).length > 0;
    const resolved = await resolveRuntimeRunner({
      provider,
      slot,
      stage,
      cliManager: this.cliManager,
      hasApiKey: provider.kind === 'payg' || opencodeHasKey,
    });
    if (!resolved.ok) {
      this.logger?.warn('model', 'run.slot.skip', `Skip ${slot.providerId}: ${resolved.error}`, {
        runId,
        providerId: slot.providerId,
        model: slot.model,
        runner: resolved.runnerId,
      });
      return {
        ok: false,
        skipAttempt: {
          slotId: slot.id,
          providerId: slot.providerId,
          label: slot.label,
          model: slot.model,
          runner: resolved.runnerId,
          outcome: 'skipped',
          failureKind: FAILURE_KINDS.CLI_MISSING,
          durationMs: 0,
          error: resolved.error,
        },
      };
    }

    // Pre-flight Antigravity quota gate (`agy usage --json`)
    if (resolved.runnerId === 'agy') {
      const snapshot = await this.agyQuotaCache.getQuota({
        ttlSec: failover.agyUsageCacheSec,
        forceRefresh: false,
        allowStaleWhileRevalidate: true,
      });
      const gateModel = slot.model || provider.defaultModel || '';
      const gate = evaluateAgyQuotaGate(
        snapshot,
        gateModel,
        failover.agyReservePercent,
        slot.quotaGroup || provider.quotaGroupOverride,
        { allowCreditOverages: Boolean(provider.agyAllowCreditOverages) },
      );
      if (!gate.allowed) {
        this.logger?.warn('model', 'run.slot.skip', `Skip ${slot.providerId}: quota gate blocked`, {
          runId,
          providerId: slot.providerId,
          model: gateModel,
          reason: gate.reason,
          resetAt: gate.resetAt || null,
        });
        this.store.setProviderCooldown(cooldownKey, {
          status: 'exhausted',
          resetAt: gate.resetAt,
          cooldownMs: failover.quotaExhaustedCooldownSec * 1000,
          reason: gate.reason,
        });
        return {
          ok: false,
          skipAttempt: {
            slotId: slot.id,
            providerId: slot.providerId,
            label: slot.label,
            model: slot.model,
            outcome: 'skipped',
            failureKind: FAILURE_KINDS.QUOTA_EXHAUSTED,
            durationMs: 0,
            error: gate.reason,
          },
        };
      }
    }

    // Build candidate key list
    const slotTokenGroup = String(slot?.tokenGroup || '').trim().toLowerCase();
    const opencodeConfiguredCount =
      provider.cli === 'opencode'
        ? (Object.hasOwn(this.store.secrets.keys, slot.providerId) ? this.store.secrets.keys[slot.providerId] || [] : []).length
        : 0;
    const opencodeKeys =
      provider.cli === 'opencode'
        ? this.store.selectCandidateKeys(slot.providerId, Date.now(), { advanceCursor: false }).slice(0, 1)
        : [];
    const candidateKeys =
      provider.kind === 'payg'
        ? this.store
            .selectCandidateKeys(slot.providerId, Date.now(), { advanceCursor: false, tokenGroup: slotTokenGroup })
            .slice(0, failover.maxKeyRetriesPerProvider)
        : provider.cli === 'opencode'
          ? opencodeConfiguredCount > 0
            ? opencodeKeys
            : [null]
          : [null];

    if ((provider.kind === 'payg' || (provider.cli === 'opencode' && opencodeConfiguredCount > 0)) && candidateKeys.length === 0) {
      this.logger?.warn('model', 'run.slot.skip', `Skip ${provider.name}: no healthy API keys`, {
        runId,
        providerId: slot.providerId,
        model: slot.model,
      });
      return {
        ok: false,
        skipAttempt: {
          slotId: slot.id,
          providerId: slot.providerId,
          label: slot.label,
          model: slot.model,
          outcome: 'skipped',
          failureKind: FAILURE_KINDS.AUTH_INVALID,
          durationMs: 0,
          error: `No healthy API key available for ${provider.name} (cooling down or disabled).`,
        },
      };
    }

    return { ok: true, slot, provider, resolved, candidateKeys, cooldownKey, cooldownModelKey };
  }

  async _executeSingleSlot({
    runId,
    stage,
    mode = 'serial',
    prompt,
    workspacePath,
    targetFiles = [],
    displayTargetFiles = [],
    slot,
    provider,
    resolved,
    candidateKeys,
    cooldownKey,
    failover,
    signal,
    parentSignal = null,
    isCancelledByRace = () => false,
    secrets,
    syncSecrets,
    active = null,
    priorFailedAttempts = [],
    gitBaseline = null,
    alreadyAcquired = false,
  }) {
    const slotAttempts = [];
    let winner = null;
    let winningModel = '';
    let finalOutput = '';
    let finalUsage = null;
    let finalError = '';
    let finalStatus = 'failed';
    let clientErrorFatal = false;
    let durationMs = 0;

    let ownsProviderSlot = Boolean(alreadyAcquired);
    if (!ownsProviderSlot) {
      ownsProviderSlot = this._acquireProviderSlot(provider);
      if (!ownsProviderSlot) {
        const capacityError = `Provider ${provider.name} is at concurrency capacity.`;
        return {
          ok: false,
          winner: null,
          winningModel: '',
          runnerId: resolved.runnerId,
          output: '',
          usage: null,
          error: capacityError,
          status: 'failed',
          clientErrorFatal: false,
          durationMs: 0,
          attempts: [
            {
              slotId: slot.id,
              providerId: slot.providerId,
              label: slot.label,
              model: slot.model,
              runner: resolved.runnerId,
              outcome: 'skipped',
              failureKind: null,
              durationMs: 0,
              exitCode: null,
              error: capacityError,
            },
          ],
        };
      }
    }

    const canonicalTargetFiles =
      stage === 'implement' && mode === 'parallel' && Array.isArray(targetFiles) && targetFiles.length > 0
        ? normalizeTargetFiles(
            Array.isArray(displayTargetFiles) && displayTargetFiles.length > 0 ? displayTargetFiles : targetFiles,
            workspacePath,
            { preserveCase: true },
          )
        : [];

    try {
      const dispatchKeys = Array.isArray(candidateKeys) ? [...candidateKeys] : [];
      let dispatchCursorAdvanced = false;
      for (let keyIndex = 0; keyIndex < dispatchKeys.length; keyIndex++) {
        if (signal.aborted) {
          const abortedKeyEntry = dispatchKeys[keyIndex];
          if (isCancelledByRace() && !parentSignal?.aborted) {
            slotAttempts.push({
              slotId: slot.id,
              providerId: slot.providerId,
              label: slot.label,
              model: slot.model,
              runner: resolved.runnerId,
              keyMasked: abortedKeyEntry ? `${abortedKeyEntry.label} (${maskKey(abortedKeyEntry.secret)})` : 'CLI Login',
              outcome: 'cancelled_by_race',
              failureKind: null,
              durationMs: 0,
              exitCode: null,
              error: '',
            });
            finalStatus = 'cancelled_by_race';
            break;
          }
          finalStatus = 'aborted';
          finalError = 'Task aborted by user.';
          break;
        }

        if (active) {
          active.providerId = slot.providerId;
          active.model = slot.model;
        }

        // Build handoff prompt for Phase 3 failover attempts, including failed earlier key retries in this slot
        let effectivePrompt = prompt;
        const failedAttemptsForHandoff = [
          ...priorFailedAttempts,
          ...slotAttempts.filter((attempt) => attempt.outcome === 'failed'),
        ];
        if (stage === 'implement' && failedAttemptsForHandoff.length > 0) {
          let diffSnap = await computeGitChangesSinceBaseline(workspacePath, gitBaseline, { signal });
          if (mode === 'parallel' && Array.isArray(targetFiles) && targetFiles.length > 0) {
            diffSnap = filterGitChangesByTargetFiles(diffSnap, targetFiles, {
              workspacePath,
              repoRoot: gitBaseline?.repoRoot || diffSnap?.repoRoot || '',
            });
          }
          effectivePrompt = prompt + buildHandoffPromptSection(failedAttemptsForHandoff, diffSnap);
        }
        if (canonicalTargetFiles.length > 0 && !effectivePrompt.includes('## Allowed Target Files')) {
          const boundarySection = [
            '',
            '',
            '## Allowed Target Files (Stage 3 parallel boundary)',
            'Only create or modify files inside these workspace-relative target paths:',
            ...canonicalTargetFiles.map((file) => `- ${String(file).replace(/[\r\n]+/gu, ' ')}`),
            'Do not edit or create files outside this boundary.',
          ].join('\n');
          effectivePrompt += boundarySection;
        }

        if (!dispatchCursorAdvanced && !signal.aborted) {
          dispatchCursorAdvanced = true;
          if (provider.kind === 'payg' || provider.cli === 'opencode') {
            const requiresKey =
              provider.kind === 'payg' ||
              (provider.cli === 'opencode' && dispatchKeys.some((k) => k !== null));
            const freshKeys = this.store.selectCandidateKeys(slot.providerId, Date.now(), {
              advanceCursor: true,
              tokenGroup: String(slot?.tokenGroup || '').trim().toLowerCase(),
            });
            if (provider.kind === 'payg') {
              if (freshKeys.length > 0) {
                dispatchKeys.splice(
                  0,
                  dispatchKeys.length,
                  ...freshKeys.slice(0, failover.maxKeyRetriesPerProvider),
                );
              } else if (requiresKey) {
                dispatchKeys.splice(0, dispatchKeys.length);
                const noKeyErr = `No healthy API key available for ${provider.name} (cooling down or disabled).`;
                slotAttempts.push({
                  slotId: slot.id,
                  providerId: slot.providerId,
                  label: slot.label,
                  model: slot.model,
                  runner: resolved.runnerId,
                  outcome: 'skipped',
                  failureKind: FAILURE_KINDS.AUTH_INVALID,
                  durationMs: 0,
                  error: noKeyErr,
                });
                finalError = noKeyErr;
                finalStatus = 'failed';
                break;
              }
            } else if (freshKeys.length > 0) {
              dispatchKeys.splice(0, dispatchKeys.length, ...freshKeys.slice(0, 1));
            } else if (requiresKey) {
              dispatchKeys.splice(0, dispatchKeys.length);
              const noKeyErr = `No healthy API key available for ${provider.name} (cooling down or disabled).`;
              slotAttempts.push({
                slotId: slot.id,
                providerId: slot.providerId,
                label: slot.label,
                model: slot.model,
                runner: resolved.runnerId,
                outcome: 'skipped',
                failureKind: FAILURE_KINDS.AUTH_INVALID,
                durationMs: 0,
                error: noKeyErr,
              });
              finalError = noKeyErr;
              finalStatus = 'failed';
              break;
            }
          }
        }
        const keyEntry = dispatchKeys[keyIndex];
        if (keyIndex > 0 && keyEntry) {
          const stillEligible = this.store.selectCandidateKeys(slot.providerId, Date.now(), {
            advanceCursor: false,
            tokenGroup: String(slot?.tokenGroup || '').trim().toLowerCase(),
          });
          if (!stillEligible.some((k) => k && k.id === keyEntry.id)) {
            continue;
          }
        }
        const effModel = slot.model || provider.defaultModel;
        const primaryBaseUrl = getEffectiveBaseUrl(provider);
        const slotEffectiveGroup = String(slot?.tokenGroup || provider.tokenGroup || '').trim().toLowerCase();
        // Defense-in-depth key-level PackyCode anti-ban gate (protects custom cf.api.fan providers too)
        if (keyEntry && isPackyCodeProvider(provider, primaryBaseUrl)) {
          if (keyEntry.groupSource === 'inferred') {
            const unconfirmedErr = 'PackyCode key group is unconfirmed (inferred); confirm it in Keys before dispatching.';
            slotAttempts.push({
              slotId: slot.id,
              providerId: slot.providerId,
              label: slot.label,
              model: effModel,
              runner: resolved.runnerId,
              outcome: 'skipped',
              failureKind: FAILURE_KINDS.CLIENT_ERROR,
              durationMs: 0,
              error: unconfirmedErr,
            });
            finalError = unconfirmedErr;
            finalStatus = 'failed';
            continue;
          }
          const keyGroups = getKeyEffectivePackyGroups(keyEntry);
          const keyCompliance = getPackyGroupCompliance(provider, primaryBaseUrl, {
            tokenGroupOverride: slotEffectiveGroup || keyGroups[0] || '',
            autoGroups: keyEntry.autoGroups || null,
            keyTokenGroups: keyGroups,
            targetModel: effModel,
          });
          if (keyCompliance.restricted && resolved.runnerId !== keyCompliance.requiredCli) {
            const restrictErr = keyCompliance.overlapRestrictedGroup
              ? `PackyCode key also binds restricted group "${keyCompliance.overlapRestrictedGroup}" covering model "${effModel}"; requires official "${keyCompliance.requiredCli}" CLI (blocked on "${resolved.runnerId}").`
              : `PackyCode "${keyCompliance.group}" key requires official "${keyCompliance.requiredCli}" CLI (blocked on "${resolved.runnerId}").`;
            slotAttempts.push({
              slotId: slot.id,
              providerId: slot.providerId,
              label: slot.label,
              model: effModel,
              runner: resolved.runnerId,
              outcome: 'skipped',
              failureKind: FAILURE_KINDS.CLIENT_ERROR,
              durationMs: 0,
              error: restrictErr,
            });
            finalError = restrictErr;
            finalStatus = 'failed';
            continue;
          }
          if (keyCompliance.group === 'auto' && keyCompliance.skipHttpProbe && resolved.runnerId !== 'claude' && resolved.runnerId !== 'codex') {
            const autoErr = `PackyCode "auto" key has unresolved auto_groups; bind System Access Token to sync console groups or use an official CLI runner (blocked on "${resolved.runnerId}").`;
            slotAttempts.push({
              slotId: slot.id,
              providerId: slot.providerId,
              label: slot.label,
              model: effModel,
              runner: resolved.runnerId,
              outcome: 'skipped',
              failureKind: FAILURE_KINDS.CLIENT_ERROR,
              durationMs: 0,
              error: autoErr,
            });
            finalError = autoErr;
            finalStatus = 'failed';
            continue;
          }
        }
        const effectiveWireApi =
          isUnifiedPackyProvider(provider) && slotEffectiveGroup
            ? resolvePackyGroupWireApi(slotEffectiveGroup)
            : provider.wireApi;
        const keyLabel = keyEntry ? `${keyEntry.label} (${maskKey(keyEntry.secret)})` : 'CLI Login';
        let activeBaseUrl = primaryBaseUrl;
        let sameKeyPoolRetries = 0;
        let triedAlternateEndpoint = false;
        let transientJitterRetried = false;
        const MAX_POOL_TRANSIENT_RETRIES = 2;

        let res;
        let failure = null;
        let attemptUsage = null;
        while (true) {
          failure = null;
          if (signal.aborted) {
            res = { ok: false, aborted: true, error: 'Task aborted by user.', durationMs: 0, stdout: '', stderr: '' };
            break;
          }
          this.logger?.info('model', 'run.attempt.start', `Invoke ${provider.name} / ${effModel || '(default)'} via ${resolved.runnerId}`, {
            runId,
            stage,
            providerId: slot.providerId,
            model: effModel,
            runner: resolved.runnerId,
            keyMasked: keyLabel,
            wireApi: provider.wireApi,
            endpointSwitched: triedAlternateEndpoint || undefined,
            poolRetry: sameKeyPoolRetries || undefined,
          });

          const runnerKey = Object.hasOwn(this.runners, resolved.runnerId)
            ? resolved.runnerId
            : Object.hasOwn(this.runners, slot.providerId)
              ? slot.providerId
              : '';
          const runner = runnerKey ? this.runners[runnerKey] : null;
          syncSecrets();
          const attemptStartedAt = Date.now();
          try {
            if (typeof runner !== 'function') {
              throw new Error(`No runner registered for "${resolved.runnerId || slot.providerId}".`);
            }
            if (
              resolved.runnerId === 'opencode' &&
              runner === runOpencodeTask &&
              this.opencodeEffortsCache &&
              !this.opencodeEffortsCache.getModelEfforts?.()
            ) {
              void this.opencodeEffortsCache.refresh({ forceRefresh: false }).catch(() => {});
            }
            res = await runner({
              executable: resolved.executable,
              prompt: effectivePrompt,
              model: effModel,
              baseUrl: activeBaseUrl,
              wireApi: effectiveWireApi,
              apiKey: keyEntry?.secret || '',
              workspacePath,
              dataDir: this.store.dataDir || '',
              stage,
              ...(resolved.runnerId === 'codex' || resolved.runnerId === 'dsh'
                ? { sandbox: stage === 'plan' ? provider.planSandbox : provider.implementSandbox }
                : {}),
              ...(resolved.runnerId === 'codex'
                ? { nativeSubscription: provider.kind === 'subscription' && !keyEntry?.secret }
                : {}),
              ...(resolved.runnerId === 'agy'
                ? { agyExecMode: provider.agyExecMode === 'accept-edits' ? 'accept-edits' : 'auto' }
                : {}),
              effort: String(slot.effort || '').trim().toLowerCase(),
              ...(resolved.runnerId === 'opencode'
                ? { opencodeModelEfforts: this.opencodeEffortsCache?.getModelEfforts?.() || null }
                : {}),
              ...(resolved.runnerId === 'claude'
                ? {
                    disableGitInstructions: provider.disableGitInstructions !== false,
                    disable1mContext: Boolean(provider.disable1mContext),
                  }
                : {}),
              timeoutSec: provider.timeoutSec,
              signal,
              secrets,
            });
            if (!res || typeof res !== 'object') {
              res = {
                ok: false,
                output: '',
                error: 'Runner returned an invalid result.',
                stderr: '',
                stdout: '',
                durationMs: Date.now() - attemptStartedAt,
                exitCode: 1,
              };
            }
            if (res.usage && typeof res.usage === 'object') {
              attemptUsage = mergeUsage(attemptUsage, res.usage);
            }
          } catch (err) {
            const aborted = signal.aborted || err?.name === 'AbortError';
            res = {
              ok: false,
              output: '',
              error: `Runner exception: ${err?.message || String(err)}`,
              code: err?.code || err?.cause?.code || '',
              stderr: '',
              stdout: '',
              durationMs: Date.now() - attemptStartedAt,
              exitCode: 1,
              aborted,
            };
          }
          syncSecrets();

          // Sibling lost a race: skip retries and penalty completely
          if (isCancelledByRace() && !parentSignal?.aborted) {
            break;
          }

          if (res.ok) break;

          failure = classifyFailure(
            {
              status: res.status,
              code: res.code,
              headers: res.headers,
              stderr: res.stderr,
              stdout: res.stdout,
              message: res.error,
              timedOut: res.timedOut,
              timeoutReason: res.timeoutReason || '',
              nonRetryable: Boolean(res.nonRetryable),
              agyErrorReason: res.agyErrorReason || '',
              agyErrorStatus: res.agyErrorStatus || '',
              aborted: res.aborted || signal.aborted,
              secrets,
            },
            {
              rateLimitCooldownSec: failover.rateLimitCooldownSec,
              networkCooldownSec: failover.networkCooldownSec,
              quotaExhaustedCooldownSec: failover.quotaExhaustedCooldownSec,
            },
          );

          // PackyCode upstream account-pool transient 403 (`usage_not_included`)
          if (failure.sameKeyRetry && sameKeyPoolRetries < MAX_POOL_TRANSIENT_RETRIES && !signal.aborted) {
            sameKeyPoolRetries++;
            this.logger?.warn(
              'model',
              'run.attempt.pool_retry',
              `Transient upstream pool 403 on ${provider.name}; retrying same key (${sameKeyPoolRetries}/${MAX_POOL_TRANSIENT_RETRIES})`,
              { runId, providerId: slot.providerId, model: effModel, retry: sameKeyPoolRetries },
            );
            await new Promise((resolveDelay) => {
              const onAbort = () => {
                clearTimeout(t);
                resolveDelay();
              };
              const t = setTimeout(() => {
                signal.removeEventListener('abort', onAbort);
                resolveDelay();
              }, 1000);
              signal.addEventListener('abort', onAbort, { once: true });
            });
            continue;
          }

          // PackyCode dual official endpoint failover (`cf.api.fan` <-> `slb-v1.api.fan`) on transient network errors
          if (
            !triedAlternateEndpoint &&
            !res.timeoutReason &&
            failure.kind === FAILURE_KINDS.TRANSIENT_NETWORK &&
            !failure.sameKeyRetry &&
            provider.endpointFailover !== false &&
            isPackyCodeProvider(provider, activeBaseUrl) &&
            !signal.aborted
          ) {
            const altUrl = getAlternatePackyEndpoint(activeBaseUrl);
            if (altUrl && altUrl !== activeBaseUrl) {
              triedAlternateEndpoint = true;
              activeBaseUrl = altUrl;
              this.logger?.warn(
                'model',
                'run.attempt.endpoint_failover',
                `Network error on ${provider.name}; switching to alternate PackyCode endpoint`,
                { runId, providerId: slot.providerId, model: effModel, alternateEndpoint: altUrl },
              );
              continue;
            }
          }

          // Generic single same-key jittered retry for transient network blips / HTTP 5xx.
          if (
            failure.kind === FAILURE_KINDS.TRANSIENT_NETWORK &&
            !failure.sameKeyRetry &&
            !failure.skipJitterRetry &&
            !res.timedOut &&
            !transientJitterRetried &&
            !signal.aborted
          ) {
            transientJitterRetried = true;
            this.logger?.warn(
              'model',
              'run.attempt.jitter_retry',
              `Transient network error on ${provider.name}; retrying same key after jitter backoff`,
              {
                runId,
                stage,
                providerId: slot.providerId,
                model: effModel,
                runner: resolved.runnerId,
                baseMs: this.transientRetryBaseMs,
              },
            );
            await abortableSleep(
              computeJitteredDelayMs({
                attempt: 0,
                baseMs: this.transientRetryBaseMs,
                maxMs: 1200,
              }),
              signal,
            );
            continue;
          }

          break;
        }

        if (isCancelledByRace() && !parentSignal?.aborted) {
          durationMs = res.durationMs || 0;
          slotAttempts.push({
            slotId: slot.id,
            providerId: slot.providerId,
            label: slot.label,
            model: slot.model,
            runner: resolved.runnerId,
            keyMasked: keyLabel,
            outcome: 'cancelled_by_race',
            failureKind: null,
            durationMs: res.durationMs || 0,
            exitCode: res.exitCode ?? null,
            ...(attemptUsage ? { usage: attemptUsage } : {}),
            error: '',
          });
          finalStatus = 'cancelled_by_race';
          finalError = '';
          break;
        }

        if (res.ok) {
          durationMs = res.durationMs || 0;
          this.logger?.info('model', 'run.attempt.succeeded', `Succeeded ${provider.name} / ${effModel || '(default)'} in ${res.durationMs}ms`, {
            runId,
            stage,
            providerId: slot.providerId,
            model: effModel,
            runner: resolved.runnerId,
            durationMs: res.durationMs,
            usage: res.usage || null,
          });
          let persistenceWarning = '';
          if (keyEntry) {
            try {
              await this.store.recordKeyOutcome(slot.providerId, keyEntry.id, {
                ok: true,
              });
            } catch (err) {
              const warning = safeShortMessage(
                `Failed to persist key outcome for ${slot.providerId}: ${err?.code ? `${err.code}: ` : ''}${err?.message || String(err)}`,
                secrets,
                200,
              );
              persistenceWarning = warning;
              this.logger?.warn('model', 'run.key_outcome.persist_failed', warning, {
                runId,
                stage,
                providerId: slot.providerId,
                model: effModel,
                error: safeShortMessage(err?.message || String(err), secrets, 200),
              });
            }
          }
          this.store.clearProviderCooldown(slot.providerId, resolveSlotCooldownModelKey(slot, provider));
          slotAttempts.push({
            slotId: slot.id,
            providerId: slot.providerId,
            label: slot.label,
            model: slot.model,
            runner: resolved.runnerId,
            keyMasked: keyLabel,
            outcome: 'succeeded',
            failureKind: null,
            durationMs: res.durationMs,
            exitCode: res.exitCode ?? 0,
            ...(attemptUsage ? { usage: attemptUsage } : {}),
            error: '',
            ...(persistenceWarning ? { persistenceWarning } : {}),
          });
          winner = slot;
          winningModel = effModel || provider.defaultModel || '';
          finalOutput = res.output;
          finalUsage = attemptUsage || res.usage || null;
          finalStatus = 'succeeded';
          finalError = '';
          break;
        }

        // Classify failure precisely (reuse classification from retry loop if already computed)
        if (!failure) {
          failure = classifyFailure(
            {
              status: res.status,
              code: res.code,
              headers: res.headers,
              stderr: res.stderr,
              stdout: res.stdout,
              message: res.error,
              timedOut: res.timedOut,
              timeoutReason: res.timeoutReason || '',
              nonRetryable: Boolean(res.nonRetryable),
              agyErrorReason: res.agyErrorReason || '',
              agyErrorStatus: res.agyErrorStatus || '',
              aborted: res.aborted || signal.aborted,
              secrets,
            },
            {
              rateLimitCooldownSec: failover.rateLimitCooldownSec,
              networkCooldownSec: failover.networkCooldownSec,
              quotaExhaustedCooldownSec: failover.quotaExhaustedCooldownSec,
            },
          );
        }

        let persistenceWarning = '';
        if (failure.providerOutage) {
          this.store.setProviderCooldown(cooldownKey, {
            status: 'cooldown',
            resetAt: failure.resetAt,
            cooldownMs: failure.cooldownMs,
            reason: failure.summary,
          });
        } else if (keyEntry && failure.penalizeKey) {
          try {
            await this.store.recordKeyOutcome(slot.providerId, keyEntry.id, {
              ok: false,
              failure,
            });
          } catch (err) {
            const warning = safeShortMessage(
              `Failed to persist key outcome for ${slot.providerId}: ${err?.code ? `${err.code}: ` : ''}${err?.message || String(err)}`,
              secrets,
              200,
            );
            persistenceWarning = warning;
            this.logger?.warn('model', 'run.key_outcome.persist_failed', warning, {
              runId,
              stage,
              providerId: slot.providerId,
              model: effModel,
              error: safeShortMessage(err?.message || String(err), secrets, 200),
            });
          }
        } else if (!keyEntry && failure.penalizeKey) {
          let resetAt = failure.resetAt;
          let cooldownMs = failure.cooldownMs;
          if (failure.kind === FAILURE_KINDS.AUTH_INVALID || !resetAt || !(cooldownMs > 0)) {
            const isRateLimited = failure.kind === FAILURE_KINDS.RATE_LIMITED;
            const configuredSec = Number(
              isRateLimited ? failover.rateLimitCooldownSec : failover.networkCooldownSec,
            );
            const fallbackSec = isRateLimited ? 60 : 120;
            const cooldownSec = Number.isFinite(configuredSec) && configuredSec > 0 ? configuredSec : fallbackSec;
            cooldownMs = Math.max(1000, Math.round(cooldownSec * 1000));
            resetAt = new Date(Date.now() + cooldownMs).toISOString();
          }
          this.store.setProviderCooldown(cooldownKey, {
            status: failure.keyStatus || 'cooldown',
            resetAt,
            cooldownMs,
            reason: failure.summary,
          });
        }

        durationMs = res.durationMs || 0;
        slotAttempts.push({
          slotId: slot.id,
          providerId: slot.providerId,
          label: slot.label,
          model: slot.model,
          runner: resolved.runnerId,
          keyMasked: keyLabel,
          outcome: 'failed',
          failureKind: failure.kind,
          durationMs: res.durationMs,
          exitCode: res.exitCode ?? null,
          ...(attemptUsage ? { usage: attemptUsage } : {}),
          error: safeShortMessage(failure.summary, secrets, 160),
          ...(persistenceWarning ? { persistenceWarning } : {}),
        });

        this.logger?.log(
          failure.retryable ? 'warn' : 'error',
          'model',
          'run.attempt.failed',
          `Failed ${provider.name} / ${effModel || '(default)'} (${failure.kind}): ${safeShortMessage(failure.summary, secrets, 160)}`,
          {
            runId,
            stage,
            providerId: slot.providerId,
            model: effModel,
            runner: resolved.runnerId,
            failureKind: failure.kind,
            exitCode: res.exitCode ?? null,
            status: res.status ?? null,
            durationMs: res.durationMs,
            retryable: Boolean(failure.retryable),
            ...(res.timeoutReason ? { timeoutReason: res.timeoutReason } : {}),
          },
        );

        finalError = failure.summary;

        if (failure.kind === FAILURE_KINDS.ABORTED) {
          finalStatus = 'aborted';
          clientErrorFatal = true;
          break;
        }
        if (failure.skipSlotOnly) {
          finalStatus = failure.kind === FAILURE_KINDS.CLIENT_ERROR ? 'client_error' : 'failed';
          break;
        }
        if (!failure.retryable) {
          finalStatus = 'client_error';
          clientErrorFatal = true;
          break;
        }
        if (failure.providerOutage) {
          finalStatus = 'failed';
          break;
        }
        finalStatus = 'failed';
      }
    } finally {
      if (ownsProviderSlot) this._releaseProviderSlot(provider.id);
    }

    return {
      ok: Boolean(winner),
      winner,
      winningModel,
      runnerId: resolved.runnerId,
      output: finalOutput,
      usage: finalUsage,
      error: finalError,
      status: finalStatus,
      clientErrorFatal,
      durationMs,
      attempts: slotAttempts,
    };
  }

  async _finalizeRun({
    runId,
    stage,
    mode = 'serial',
    workspacePath,
    targetFiles = [],
    taskTitle = '',
    conversationId = '',
    sessionTitle = '',
    startedAt,
    startedAtMs,
    gitBaseline,
    winner,
    winningModel,
    finalOutput,
    finalUsage,
    finalStatus,
    finalError,
    attempts,
    candidates = null,
    attemptedCount = null,
    secrets,
    syncSecrets,
  }) {
    if (finalStatus !== 'succeeded' && !finalError) {
      if (attempts.length > 0) {
        const summarizeAttempts = (list) =>
          list
            .map(
              (a) =>
                `${a.providerId}${a.model ? `/${a.model}` : ''}: ${a.error || a.failureKind || a.outcome}`,
            )
            .join('; ');
        if (!attempts.some((a) => a?.outcome === 'failed')) {
          finalError = `All candidate slots were skipped without execution: ${summarizeAttempts(attempts)}`;
        } else {
          const failedAttempts = attempts.filter((a) => a?.outcome === 'failed');
          finalError = `All candidate slots failed: ${summarizeAttempts(failedAttempts)}`;
        }
      } else {
        finalError = 'No candidate provider slot could be executed.';
      }
    }

    let gitChanges =
      stage === 'implement' && workspacePath
        ? await computeGitChangesSinceBaseline(workspacePath, gitBaseline)
        : null;
    let outOfScopeChangedFiles = [];
    if (
      gitChanges &&
      stage === 'implement' &&
      mode === 'parallel' &&
      Array.isArray(targetFiles) &&
      targetFiles.length > 0
    ) {
      const repoRoot = gitBaseline?.repoRoot || gitChanges.repoRoot || '';
      const repoRootKey = normalizeWorkspaceKey(repoRoot);
      const targets = toRepoRelativeTargets(targetFiles, workspacePath, repoRoot);
      const workspaceKey = normalizeWorkspaceKey(workspacePath);
      const nowMs = Date.now();
      const siblingTargets = [];
      if (workspaceKey || repoRootKey) {
        for (const other of this.activeRuns.values()) {
          if (!other || other.id === runId) continue;
          if (other.stage !== 'implement' || other.mode !== 'parallel') continue;
          const sameWs = workspaceKey && other.workspaceKey === workspaceKey;
          const sameRepo = repoRootKey && other.repoRootKey && other.repoRootKey === repoRootKey;
          if (!sameWs && !sameRepo) continue;
          if (!(Number(other.startedAtMs) <= nowMs)) continue;
          if (Array.isArray(other.repoRelativeTargetFiles) && other.repoRelativeTargetFiles.length > 0 && sameRepo) {
            siblingTargets.push(...other.repoRelativeTargetFiles);
          } else if (Array.isArray(other.targetFiles) && other.targetFiles.length > 0) {
            siblingTargets.push(...toRepoRelativeTargets(other.targetFiles, other.workspacePath || workspacePath, repoRoot));
          }
        }
        for (const entry of this._pruneRecentParallelScopes(nowMs)) {
          if (!entry || entry.id === runId) continue;
          const sameWs = workspaceKey && entry.workspaceKey === workspaceKey;
          const sameRepo = repoRootKey && entry.repoRootKey && entry.repoRootKey === repoRootKey;
          if (!sameWs && !sameRepo) continue;
          if (!(Number(entry.completedAtMs) >= Number(startedAtMs))) continue;
          if (!(Number(entry.startedAtMs) <= nowMs)) continue;
          if (Array.isArray(entry.repoRelativeTargetFiles) && entry.repoRelativeTargetFiles.length > 0 && sameRepo) {
            siblingTargets.push(...entry.repoRelativeTargetFiles);
          } else if (Array.isArray(entry.targetFiles) && entry.targetFiles.length > 0) {
            siblingTargets.push(...toRepoRelativeTargets(entry.targetFiles, entry.workspacePath || workspacePath, repoRoot));
          }
        }
      }
      const newlyChanged = Array.isArray(gitChanges.newlyChangedFiles) ? gitChanges.newlyChangedFiles : [];
      outOfScopeChangedFiles = newlyChanged.filter((file) => {
        const relPath = normalizeTargetFiles([file])[0] || '';
        if (!relPath) return false;
        if (isPathWithinTargetFiles(relPath, targets)) return false;
        if (siblingTargets.length > 0 && isPathWithinTargetFiles(relPath, siblingTargets)) return false;
        return true;
      });
      gitChanges = {
        ...filterGitChangesByTargetFiles(gitChanges, targetFiles, { workspacePath, repoRoot }),
        outOfScopeChangedFiles,
      };
      if (outOfScopeChangedFiles.length > 0) {
        this.logger?.warn(
          'model',
          'run.out_of_scope_change',
          `Stage 3 parallel run changed ${outOfScopeChangedFiles.length} file(s) outside targetFiles`,
          {
            runId,
            stage,
            mode,
            targetFiles,
            outOfScopeChangedFiles: outOfScopeChangedFiles.slice(0, 20),
            outOfScopeChangedFileCount: outOfScopeChangedFiles.length,
          },
        );
      }
    }

    const durationMs = Date.now() - startedAtMs;
    const completedAt = new Date().toISOString();
    const hostSurface = this.store?.hostSurface || 'app';
    const currentSecrets = syncSecrets();
    const sanitizedTaskTitle = extractTaskTitle(taskTitle, currentSecrets, 72);
    const sanitizedSessionTitle = extractTaskTitle(sessionTitle, currentSecrets, 72);
    const cleanConvId = sanitizeConversationId(conversationId, currentSecrets);
    const workspaceName = extractWorkspaceName(workspacePath, currentSecrets, 64);
    const candidateMeta = Array.isArray(candidates) && candidates.length > 0
      ? candidates.map((c) => ({
          id: c.id,
          label: c.label,
          providerId: c.providerId,
          model: c.model,
          runner: c.runner,
          durationMs: c.durationMs,
          usage: c.usage || null,
        }))
      : null;
    const persistenceWarnings = [];
    if (Array.isArray(attempts)) {
      for (const attempt of attempts) {
        const warning = attempt?.persistenceWarning;
        if (typeof warning === 'string' && warning.trim()) {
          persistenceWarnings.push(warning);
        } else if (warning) {
          persistenceWarnings.push(String(warning));
        }
      }
    }

    const activeEntry = this.activeRuns.get(runId);
    const rawPresetMeta = activeEntry?.presetMeta || null;
    let publicPresetMeta = null;
    if (rawPresetMeta) {
      const reasons = [...(rawPresetMeta.fallbackReasons || [])];
      let fallbackApplied = Boolean(rawPresetMeta.fallbackApplied);
      if (
        finalStatus === 'succeeded' &&
        winner &&
        rawPresetMeta.hadPreferredModels &&
        Array.isArray(rawPresetMeta.matchedSlotIds) &&
        rawPresetMeta.matchedSlotIds.length > 0 &&
        !rawPresetMeta.matchedSlotIds.includes(winner.id)
      ) {
        fallbackApplied = true;
        reasons.push(`Winning slot "${winner.providerId}:${winningModel || winner.model || 'default'}" was outside preset preferred models.`);
      }
      publicPresetMeta = {
        id: rawPresetMeta.id,
        name: rawPresetMeta.name,
        ...(rawPresetMeta.notFound ? { notFound: true } : {}),
        fallbackApplied,
        ...(reasons.length > 0 ? { fallbackReasons: reasons } : {}),
      };
    }

    const runRecord = {
      id: runId,
      stage,
      mode,
      status: finalStatus,
      startedAt,
      completedAt,
      ...(this.store?.emitSessionId ? { hostProfile: hostSurface } : {}),
      hostSurface,
      ...(this.pluginVersion ? { pluginVersion: this.pluginVersion } : {}),
      ...(sanitizedTaskTitle ? { taskTitle: sanitizedTaskTitle } : {}),
      ...(sanitizedSessionTitle ? { sessionTitle: sanitizedSessionTitle } : {}),
      ...(cleanConvId
        ? this.store?.emitSessionId
          ? { sessionId: cleanConvId, conversationId: cleanConvId }
          : { conversationId: cleanConvId }
        : {}),
      ...(workspaceName ? { workspaceName } : {}),
      ...(publicPresetMeta
        ? {
            presetId: publicPresetMeta.id,
            ...(publicPresetMeta.name ? { presetName: publicPresetMeta.name } : {}),
            ...(publicPresetMeta.fallbackApplied ? { presetFallbackApplied: true } : {}),
            ...(publicPresetMeta.fallbackReasons?.length
              ? { presetFallbackReasons: [...publicPresetMeta.fallbackReasons] }
              : {}),
          }
        : {}),
      durationMs,
      winnerProviderId: winner?.providerId || null,
      winnerLabel: winner?.label || null,
      winnerModel: winner ? winningModel || null : null,
      ...(candidateMeta ? { candidates: candidateMeta } : {}),
      ...(Number.isInteger(attemptedCount) && attemptedCount > 0 ? { attemptedCount } : {}),
      usage: finalUsage,
      preExistingFiles: (gitChanges?.preExistingFiles || []).slice(0, 100),
      changedFiles: (gitChanges?.newlyChangedFiles || []).slice(0, 100),
      ...(outOfScopeChangedFiles.length > 0
        ? { outOfScopeChangedFiles: outOfScopeChangedFiles.slice(0, 100) }
        : {}),
      ...(persistenceWarnings.length > 0 ? { persistenceWarnings: [...persistenceWarnings] } : {}),
      attempts,
      error: finalStatus === 'succeeded' ? '' : safeShortMessage(finalError, secrets, 200),
    };

    try {
      await this.store.appendRun(runRecord);
    } catch (err) {
      const warning = safeShortMessage(
        `Failed to persist run history: ${err?.code ? `${err.code}: ` : ''}${err?.message || String(err)}`,
        secrets,
        240,
      );
      persistenceWarnings.push(warning);
      this.logger?.warn('model', 'run.persist_failed', warning, {
        runId,
        stage,
        mode,
        status: finalStatus,
        error: safeShortMessage(err?.message || String(err), secrets, 240),
      });
    }

    this.logger?.log(
      finalStatus === 'succeeded' ? 'info' : finalStatus === 'aborted' ? 'warn' : 'error',
      'model',
      'run.finish',
      `Finish ${stage} run (${finalStatus}, mode=${mode}) in ${durationMs}ms`,
      {
        runId,
        stage,
        mode,
        ...(this.pluginVersion ? { pluginVersion: this.pluginVersion } : {}),
        status: finalStatus,
        winnerProviderId: runRecord.winnerProviderId,
        winnerModel: runRecord.winnerModel,
        attempts: attempts.length,
        changedFiles: runRecord.changedFiles.length,
        durationMs,
        error: runRecord.error || undefined,
      },
    );

    return {
      ok: finalStatus === 'succeeded',
      runId,
      status: finalStatus,
      stage,
      mode,
      ...(this.pluginVersion ? { pluginVersion: this.pluginVersion } : {}),
      winnerProviderId: winner?.providerId || null,
      winnerLabel: winner?.label || null,
      winnerModel: winner ? winningModel || null : null,
      ...(candidateMeta ? { candidates: candidateMeta } : {}),
      ...(Number.isInteger(attemptedCount) && attemptedCount > 0 ? { attemptedCount } : {}),
      output: finalOutput,
      usage: finalUsage,
      git: gitChanges,
      durationMs,
      attempts,
      ...(publicPresetMeta ? { preset: publicPresetMeta } : {}),
      ...(persistenceWarnings.length > 0 ? { persistenceWarnings: [...persistenceWarnings] } : {}),
      error: runRecord.error,
    };
  }

  async _selectMultiModelCandidates({
    runId,
    stage,
    queue,
    failover,
    maxCount = 2,
    workspacePath = '',
    reserveSlots = false,
    signal = null,
  }) {
    const limit = Math.min(4, Math.max(2, Math.round(Number(maxCount) || 2)));
    const providers = this.store.config.providers || {};
    const preflightCache = new Map();
    const preflightSlot = (slot, index) => {
      if (!preflightCache.has(index)) {
        preflightCache.set(index, this._preflightSlot({ runId, stage, slot, failover }));
      }
      return preflightCache.get(index);
    };
    const releasePreReservation = (pre) => {
      if (!reserveSlots) return;
      const providerId = pre?.slot?.providerId;
      if (providerId) this._releaseProviderSlot(providerId);
    };
    const isProviderSaturated = (providerId, provider, pendingSelected = 0) => {
      const inFlight = this.providerInFlight.get(providerId) || 0;
      return inFlight + pendingSelected >= this._getProviderConcurrencyCap(provider);
    };
    const reserveAccepted = (pre) => {
      if (!reserveSlots) return true;
      return this._acquireProviderSlot(pre.provider || pre.slot.providerId);
    };
    const sortRemainingQueue = (entries) => {
      entries.sort((a, b) => a.idx - b.idx);
      return entries.map((entry) => entry.slot);
    };

    const selectInQueueOrder = async () => {
      const selected = [];
      const selectedPerProvider = new Map();
      const seenModelPairs = new Set();
      const skippedAttempts = [];
      const remainingQueue = [];

      try {
        for (let i = 0; i < queue.length; i++) {
          if (signal?.aborted) break;
          const slot = queue[i];
          if (selected.length >= limit) {
            remainingQueue.push({ idx: i, slot });
            continue;
          }
          const provider = Object.hasOwn(providers, slot.providerId) ? providers[slot.providerId] : null;
          const selectedForProvider = reserveSlots ? 0 : selectedPerProvider.get(slot.providerId) || 0;
          if (isProviderSaturated(slot.providerId, provider, selectedForProvider)) {
            if (this.drainingProviderSlots.get(slot.providerId)?.size > 0 && !signal?.aborted) {
              await this._waitForDrainingProvider(slot.providerId, signal);
              if (signal?.aborted) break;
            }
            if (isProviderSaturated(slot.providerId, provider, selectedForProvider)) {
              remainingQueue.push({ idx: i, slot });
              continue;
            }
          }
          const effPairGroup = isPackyCodeProvider(provider)
            ? String(slot.tokenGroup || provider?.tokenGroup || '').trim().toLowerCase()
            : '';
          const effPairModel = String(slot.model || provider?.defaultModel || '').trim().toLowerCase();
          const pairKey = effPairGroup
            ? `${slot.providerId}::${effPairGroup}::${effPairModel}`
            : `${slot.providerId}::${effPairModel}`;
          if (seenModelPairs.has(pairKey)) {
            remainingQueue.push({ idx: i, slot });
            continue;
          }
          const pre = await preflightSlot(slot, i);
          if (signal?.aborted) break;
          if (!pre.ok) {
            if (pre.skipAttempt) skippedAttempts.push(pre.skipAttempt);
            continue;
          }
          const livePending = reserveSlots ? 0 : selectedPerProvider.get(slot.providerId) || 0;
          if (isProviderSaturated(pre.slot.providerId, pre.provider || provider, livePending)) {
            remainingQueue.push({ idx: i, slot });
            continue;
          }
          if (reserveSlots) {
            if (!reserveAccepted(pre)) {
              remainingQueue.push({ idx: i, slot });
              continue;
            }
          } else {
            selectedPerProvider.set(slot.providerId, selectedForProvider + 1);
          }
          seenModelPairs.add(pairKey);
          selected.push(pre);
        }
      } catch (err) {
        for (const pre of selected) releasePreReservation(pre);
        throw err;
      }
      if (signal?.aborted) {
        for (const pre of selected) releasePreReservation(pre);
        return {
          selected: [],
          skippedAttempts,
          remainingQueue: [],
        };
      }
      return {
        selected,
        skippedAttempts,
        remainingQueue: sortRemainingQueue(remainingQueue),
      };
    };

    if (String(workspacePath || '').trim()) {
      const cliSlots = [];
      const httpSlots = [];
      const remainingQueue = [];
      const cliSelectedPerProvider = new Map();
      const cliSeenModelPairs = new Set();
      const cliSkippedAttempts = [];

      try {
        for (let i = 0; i < queue.length; i++) {
          if (signal?.aborted) break;
          const slot = queue[i];
          if (cliSlots.length >= limit) {
            remainingQueue.push({ idx: i, slot });
            continue;
          }
          const provider = Object.hasOwn(providers, slot.providerId) ? providers[slot.providerId] : null;
          const selectedForProvider = reserveSlots ? 0 : cliSelectedPerProvider.get(slot.providerId) || 0;
          if (isProviderSaturated(slot.providerId, provider, selectedForProvider)) {
            if (this.drainingProviderSlots.get(slot.providerId)?.size > 0 && !signal?.aborted) {
              await this._waitForDrainingProvider(slot.providerId, signal);
              if (signal?.aborted) break;
            }
            if (isProviderSaturated(slot.providerId, provider, selectedForProvider)) {
              remainingQueue.push({ idx: i, slot });
              continue;
            }
          }
          const effPairGroup = isPackyCodeProvider(provider)
            ? String(slot.tokenGroup || provider?.tokenGroup || '').trim().toLowerCase()
            : '';
          const effPairModel = String(slot.model || provider?.defaultModel || '').trim().toLowerCase();
          const pairKey = effPairGroup
            ? `${slot.providerId}::${effPairGroup}::${effPairModel}`
            : `${slot.providerId}::${effPairModel}`;
          if (cliSeenModelPairs.has(pairKey)) {
            remainingQueue.push({ idx: i, slot });
            continue;
          }
          const pre = await preflightSlot(slot, i);
          if (signal?.aborted) break;
          if (!pre.ok) {
            if (pre.skipAttempt) cliSkippedAttempts.push(pre.skipAttempt);
            continue;
          }
          const livePending = reserveSlots ? 0 : cliSelectedPerProvider.get(slot.providerId) || 0;
          if (isProviderSaturated(pre.slot.providerId, pre.provider || provider, livePending)) {
            remainingQueue.push({ idx: i, slot });
            continue;
          }
          if (pre.resolved.runnerId === 'http') {
            httpSlots.push({ idx: i, pre });
            continue;
          }
          if (reserveSlots) {
            if (!reserveAccepted(pre)) {
              remainingQueue.push({ idx: i, slot });
              continue;
            }
          } else {
            cliSelectedPerProvider.set(slot.providerId, selectedForProvider + 1);
          }
          cliSeenModelPairs.add(pairKey);
          cliSlots.push(pre);
        }
      } catch (err) {
        for (const pre of cliSlots) releasePreReservation(pre);
        throw err;
      }

      if (cliSlots.length >= 2 && !signal?.aborted) {
        const deferred = [
          ...httpSlots.map((entry) => ({ idx: entry.idx, slot: entry.pre.slot })),
          ...remainingQueue,
        ];
        return {
          selected: cliSlots.slice(0, limit),
          skippedAttempts: cliSkippedAttempts,
          remainingQueue: sortRemainingQueue(deferred),
        };
      }
      for (const pre of cliSlots) releasePreReservation(pre);
      if (signal?.aborted) {
        return { selected: [], skippedAttempts: cliSkippedAttempts, remainingQueue: [] };
      }
    }

    return selectInQueueOrder();
  }

  async _runRace(args) {
    const {
      runId,
      stage,
      prompt,
      workspacePath,
      targetFiles = [],
      taskTitle = '',
      conversationId = '',
      sessionTitle = '',
      queue,
      startedAt,
      startedAtMs,
      controller,
      active,
    } = args;
    const failover = this.store.config.failover;
    const { secrets, syncSecrets } = this._createSecretSyncer();

    this.logger?.info('model', 'run.start', `Start ${stage} race run (${queue.length} candidates)`, {
      runId,
      stage,
      mode: 'race',
      queueSize: queue.length,
      hasWorkspace: Boolean(workspacePath),
    });

    const { selected, skippedAttempts, remainingQueue } = await this._selectMultiModelCandidates({
      runId,
      stage,
      queue,
      failover,
      maxCount: args.maxCount,
      workspacePath,
      reserveSlots: true,
      signal: controller.signal,
    });
    const untransferredReservations = selected.map((p) => p.slot.providerId);
    const claimReservation = (providerId) => {
      const pos = untransferredReservations.indexOf(providerId);
      if (pos >= 0) untransferredReservations.splice(pos, 1);
    };

    if (controller.signal.aborted) {
      for (const providerId of untransferredReservations) {
        this._releaseProviderSlot(providerId);
      }
      untransferredReservations.length = 0;
      return this._finalizeRun({
        runId,
        stage,
        mode: 'race',
        workspacePath,
        targetFiles,
        taskTitle,
        conversationId,
        sessionTitle,
        startedAt,
        startedAtMs,
        gitBaseline: null,
        winner: null,
        winningModel: '',
        finalOutput: '',
        finalUsage: null,
        finalStatus: 'aborted',
        finalError: 'Task aborted by user.',
        attempts: [...skippedAttempts],
        attemptedCount: 0,
        secrets,
        syncSecrets,
      });
    }

    if (selected.length < 2) {
      if (active) {
        active.mode = 'serial';
        active.branches = null;
      }
      let reservedProviderId = '';
      if (selected.length === 1) {
        reservedProviderId = selected[0].slot.providerId;
        claimReservation(reservedProviderId);
      }
      return this._runQueue({
        ...args,
        mode: 'serial',
        preflightedSlots: selected,
        initialAttempts: skippedAttempts,
        queue: remainingQueue,
        reservedProviderId,
        suppressStartLog: true,
      });
    }

    const attemptedProviderIds = new Set(selected.map((p) => p.slot.providerId));
    const attempts = [...skippedAttempts];
    let branches = [];
    let raceWon = false;
    let onParentAbort = null;
    const parentAbortPromise = new Promise((resolve) => {
      if (controller.signal.aborted) {
        resolve('parent-aborted');
        return;
      }
      onParentAbort = () => resolve('parent-aborted');
      controller.signal.addEventListener('abort', onParentAbort, { once: true });
    });
    const makeBranch = (pre, ctrl) => {
      claimReservation(pre.slot.providerId);
      return this._executeSingleSlot({
        runId,
        stage,
        mode: 'race',
        prompt,
        workspacePath,
        targetFiles,
        slot: pre.slot,
        provider: pre.provider,
        resolved: pre.resolved,
        candidateKeys: pre.candidateKeys,
        cooldownKey: pre.cooldownKey,
        failover,
        signal: ctrl.signal,
        parentSignal: controller.signal,
        isCancelledByRace: () => raceWon,
        secrets,
        syncSecrets,
        active: null,
        priorFailedAttempts: [],
        gitBaseline: null,
        alreadyAcquired: true,
      }).catch((err) => ({
        ok: false,
        winner: null,
        winningModel: '',
        runnerId: pre.resolved.runnerId,
        output: '',
        usage: null,
        error: err?.message || String(err),
        status: 'failed',
        clientErrorFatal: false,
        durationMs: 0,
        attempts: [
          {
            slotId: pre.slot.id,
            providerId: pre.slot.providerId,
            label: pre.slot.label,
            model: pre.slot.model,
            runner: pre.resolved.runnerId,
            outcome: raceWon && !controller.signal.aborted ? 'cancelled_by_race' : 'failed',
            failureKind: raceWon && !controller.signal.aborted ? null : FAILURE_KINDS.UNKNOWN,
            durationMs: 0,
            exitCode: null,
            error:
              raceWon && !controller.signal.aborted
                ? ''
                : safeShortMessage(err?.message || String(err), secrets, 160),
          },
        ],
      }));
    };

    try {
      if (active) {
        active.providerId = selected[0].slot.providerId;
        active.model = selected[0].slot.model || selected[0].provider?.defaultModel || '';
        active.branches = selected.map((p) => ({
          providerId: p.slot.providerId,
          model: p.slot.model || p.provider?.defaultModel || '',
        }));
      }

      branches = selected.map((pre, idx) => {
        const ctrl = new AbortController();
        const unlink = linkAbortSignals(controller.signal, ctrl);
        return { idx, pre, ctrl, unlink };
      });

      const settledEntries = new Array(branches.length).fill(null);
      const branchPromises = branches.map((branch) =>
        makeBranch(branch.pre, branch.ctrl).then((res) => {
          const entry = { idx: branch.idx, pre: branch.pre, ctrl: branch.ctrl, res };
          settledEntries[branch.idx] = entry;
          return entry;
        }),
      );

      const remainingIdx = branches.map((b) => b.idx);
      let winnerEntry = null;
      while (remainingIdx.length > 0) {
        const raced = await Promise.race([
          ...remainingIdx.map((idx) => branchPromises[idx]),
          parentAbortPromise,
        ]);
        if (raced === 'parent-aborted' || controller.signal.aborted) break;
        const entry = raced;
        const pos = remainingIdx.indexOf(entry.idx);
        if (pos >= 0) remainingIdx.splice(pos, 1);
        if (entry.res.ok) {
          winnerEntry = entry;
          break;
        }
      }

      if (controller.signal.aborted) {
        for (const branch of branches) {
          if (!settledEntries[branch.idx]) branch.ctrl.abort();
        }
        const pendingBranches = branches.filter((b) => !settledEntries[b.idx]);
        if (pendingBranches.length > 0) {
          for (const b of pendingBranches) {
            this._registerDrainingBranch(b.pre.slot.providerId, branchPromises[b.idx]);
          }
          let graceTimer = null;
          try {
            const gracePromise = new Promise((resolve) => {
              graceTimer = setTimeout(() => resolve(false), RACE_TEARDOWN_GRACE_MS);
              graceTimer.unref?.();
            });
            await Promise.race([
              Promise.all(pendingBranches.map((b) => branchPromises[b.idx])).then(() => true),
              gracePromise,
            ]);
          } finally {
            if (graceTimer) clearTimeout(graceTimer);
          }
        }
      }

      let winOutcome = null;
      if (winnerEntry && !controller.signal.aborted) {
        raceWon = true;
        winOutcome = winnerEntry.res;
        const siblingBranches = branches.filter((b) => b.idx !== winnerEntry.idx);
        for (const sibling of siblingBranches) {
          sibling.ctrl.abort();
          if (!settledEntries[sibling.idx]) {
            this._registerDrainingBranch(sibling.pre.slot.providerId, branchPromises[sibling.idx]);
          }
        }
        let graceTimer = null;
        try {
          const gracePromise = new Promise((resolve) => {
            graceTimer = setTimeout(() => resolve(false), RACE_TEARDOWN_GRACE_MS);
            graceTimer.unref?.();
          });
          await Promise.race([
            Promise.all(siblingBranches.map((b) => branchPromises[b.idx])).then(() => true),
            gracePromise,
          ]);
        } finally {
          if (graceTimer) clearTimeout(graceTimer);
        }

        for (const branch of branches) {
          const entry = settledEntries[branch.idx];
          if (entry) {
            attempts.push(...entry.res.attempts);
          } else if (controller.signal.aborted) {
            attempts.push({
              slotId: branch.pre.slot.id,
              providerId: branch.pre.slot.providerId,
              label: branch.pre.slot.label,
              model: branch.pre.slot.model,
              runner: branch.pre.resolved.runnerId,
              outcome: 'failed',
              failureKind: FAILURE_KINDS.ABORTED,
              durationMs: 0,
              exitCode: null,
              error: 'Task aborted by user.',
            });
          } else {
            attempts.push({
              slotId: branch.pre.slot.id,
              providerId: branch.pre.slot.providerId,
              label: branch.pre.slot.label,
              model: branch.pre.slot.model,
              runner: branch.pre.resolved.runnerId,
              outcome: 'cancelled_by_race',
              failureKind: null,
              durationMs: 0,
              exitCode: null,
              error: '',
            });
          }
        }
      } else {
        for (const branch of branches) {
          const entry = settledEntries[branch.idx];
          if (entry) {
            attempts.push(...entry.res.attempts);
          } else if (controller.signal.aborted) {
            attempts.push({
              slotId: branch.pre.slot.id,
              providerId: branch.pre.slot.providerId,
              label: branch.pre.slot.label,
              model: branch.pre.slot.model,
              runner: branch.pre.resolved.runnerId,
              outcome: 'failed',
              failureKind: FAILURE_KINDS.ABORTED,
              durationMs: 0,
              exitCode: null,
              error: 'Task aborted by user.',
            });
          }
        }
      }

      if (winOutcome && !controller.signal.aborted) {
        if (active) {
          active.providerId = winOutcome.winner.providerId;
          active.model = winOutcome.winningModel;
        }
        return this._finalizeRun({
          runId,
          stage,
          mode: 'race',
          workspacePath,
          targetFiles,
          taskTitle,
          conversationId,
          sessionTitle,
          startedAt,
          startedAtMs,
          gitBaseline: null,
          winner: winOutcome.winner,
          winningModel: winOutcome.winningModel,
          finalOutput: winOutcome.output,
          finalUsage: winOutcome.usage,
          finalStatus: 'succeeded',
          finalError: '',
          attempts,
          secrets,
          syncSecrets,
        });
      }

      const allResults = branches.map((b) => settledEntries[b.idx]?.res).filter(Boolean);
      const fatal = allResults.some((r) => r.clientErrorFatal);
      if (controller.signal.aborted || fatal || remainingQueue.length === 0) {
        const finalStatus = controller.signal.aborted
          ? 'aborted'
          : fatal
            ? allResults.some((r) => r.status === 'aborted')
              ? 'aborted'
              : 'client_error'
            : [...allResults].reverse().find((r) => r.status)?.status || 'failed';
        const finalError = controller.signal.aborted
          ? 'Task aborted by user.'
          : [...allResults].reverse().find((r) => r.error)?.error || '';
        return this._finalizeRun({
          runId,
          stage,
          mode: 'race',
          workspacePath,
          targetFiles,
          taskTitle,
          conversationId,
          sessionTitle,
          startedAt,
          startedAtMs,
          gitBaseline: null,
          winner: null,
          winningModel: '',
          finalOutput: '',
          finalUsage: null,
          finalStatus,
          finalError,
          attempts,
          attemptedCount: selected.length,
          secrets,
          syncSecrets,
        });
      }

      // All raced slots failed (non-fatal): sequentially try remaining slots keeping mode: 'race'
      if (active) active.branches = null;
      return this._runQueue({
        ...args,
        mode: 'race',
        queue: remainingQueue,
        initialAttempts: attempts,
        initialAttemptedProviderIds: [...attemptedProviderIds],
        initialError: [...allResults].reverse().find((r) => r.error)?.error || '',
        suppressStartLog: true,
      });
    } finally {
      if (onParentAbort) controller.signal.removeEventListener('abort', onParentAbort);
      for (const branch of branches) branch.unlink();
      for (const providerId of untransferredReservations) {
        this._releaseProviderSlot(providerId);
      }
      untransferredReservations.length = 0;
    }
  }

  async _runEnsemble(args) {
    const {
      runId,
      stage,
      prompt,
      workspacePath,
      targetFiles = [],
      taskTitle = '',
      conversationId = '',
      sessionTitle = '',
      queue,
      startedAt,
      startedAtMs,
      controller,
      active,
    } = args;
    const failover = this.store.config.failover;
    const { secrets, syncSecrets } = this._createSecretSyncer();

    this.logger?.info('model', 'run.start', `Start ${stage} ensemble run (${queue.length} candidates)`, {
      runId,
      stage,
      mode: 'ensemble',
      queueSize: queue.length,
      hasWorkspace: Boolean(workspacePath),
    });

    const { selected, skippedAttempts, remainingQueue } = await this._selectMultiModelCandidates({
      runId,
      stage,
      queue,
      failover,
      maxCount: args.maxCount,
      workspacePath,
      reserveSlots: true,
      signal: controller.signal,
    });
    const untransferredReservations = selected.map((p) => p.slot.providerId);
    const claimReservation = (providerId) => {
      const pos = untransferredReservations.indexOf(providerId);
      if (pos >= 0) untransferredReservations.splice(pos, 1);
    };

    if (controller.signal.aborted) {
      for (const providerId of untransferredReservations) {
        this._releaseProviderSlot(providerId);
      }
      untransferredReservations.length = 0;
      return this._finalizeRun({
        runId,
        stage,
        mode: 'ensemble',
        workspacePath,
        targetFiles,
        taskTitle,
        conversationId,
        sessionTitle,
        startedAt,
        startedAtMs,
        gitBaseline: null,
        winner: null,
        winningModel: '',
        finalOutput: '',
        finalUsage: null,
        finalStatus: 'aborted',
        finalError: 'Task aborted by user.',
        attempts: [...skippedAttempts],
        attemptedCount: 0,
        secrets,
        syncSecrets,
      });
    }

    if (selected.length < 2) {
      if (active) {
        active.mode = 'serial';
        active.branches = null;
      }
      let reservedProviderId = '';
      if (selected.length === 1) {
        reservedProviderId = selected[0].slot.providerId;
        claimReservation(reservedProviderId);
      }
      return this._runQueue({
        ...args,
        mode: 'serial',
        preflightedSlots: selected,
        initialAttempts: skippedAttempts,
        queue: remainingQueue,
        reservedProviderId,
        suppressStartLog: true,
      });
    }

    const attemptedProviderIds = new Set(selected.map((p) => p.slot.providerId));
    const attempts = [...skippedAttempts];
    const branchPrompt =
      selected.length >= 3
        ? `${prompt}\n\nKeep your specification concise (<= 2,500 chars) since multiple candidate plans will be compared side by side.`
        : prompt;

    let quorumTimedOut = false;
    let quorumTimer = null;
    let resolveQuorumReady = null;
    const quorumReadyPromise = new Promise((resolve) => {
      resolveQuorumReady = resolve;
    });
    let onParentAbort = null;
    const parentAbortPromise = new Promise((resolve) => {
      if (controller.signal.aborted) {
        resolve('parent-aborted');
        return;
      }
      onParentAbort = () => resolve('parent-aborted');
      controller.signal.addEventListener('abort', onParentAbort, { once: true });
    });

    let branches = [];

    let winnersCount = 0;
    const armQuorumTimer = () => {
      if (quorumTimer || quorumTimedOut || controller.signal.aborted) return;
      if (winnersCount < 2 || !branches.some((b) => !b.settled)) return;
      quorumTimer = setTimeout(() => {
        if (controller.signal.aborted || quorumTimedOut) return;
        if (!branches.some((b) => !b.settled)) return;
        quorumTimedOut = true;
        for (const branch of branches) {
          if (!branch.settled) branch.ctrl.abort();
        }
        resolveQuorumReady?.('timeout');
      }, this.ensembleQuorumGraceMs);
      quorumTimer.unref?.();
    };

    const makeBranch = (branch) => {
      const { pre, ctrl } = branch;
      claimReservation(pre.slot.providerId);
      return this._executeSingleSlot({
        runId,
        stage,
        mode: 'ensemble',
        prompt: branchPrompt,
        workspacePath,
        targetFiles,
        slot: pre.slot,
        provider: pre.provider,
        resolved: pre.resolved,
        candidateKeys: pre.candidateKeys,
        cooldownKey: pre.cooldownKey,
        failover,
        signal: ctrl.signal,
        parentSignal: controller.signal,
        isCancelledByRace: () => quorumTimedOut,
        secrets,
        syncSecrets,
        active: null,
        priorFailedAttempts: [],
        gitBaseline: null,
        alreadyAcquired: true,
      }).catch((err) => ({
        ok: false,
        winner: null,
        winningModel: '',
        runnerId: pre.resolved.runnerId,
        output: '',
        usage: null,
        error: err?.message || String(err),
        status: 'failed',
        clientErrorFatal: false,
        durationMs: 0,
        attempts: [],
      }));
    };

    try {
      if (active) {
        active.providerId = selected[0].slot.providerId;
        active.model = selected[0].slot.model || selected[0].provider?.defaultModel || '';
        active.branches = selected.map((p) => ({
          providerId: p.slot.providerId,
          model: p.slot.model || p.provider?.defaultModel || '',
        }));
      }
      branches = selected.map((pre, idx) => {
        const ctrl = new AbortController();
        const unlink = linkAbortSignals(controller.signal, ctrl);
        return { idx, pre, ctrl, unlink, settled: false, res: null, won: false, promise: null };
      });

      for (const branch of branches) {
        branch.promise = makeBranch(branch).then((res) => {
          branch.settled = true;
          branch.res = res;
          if (res?.ok && !controller.signal.aborted) {
            branch.won = true;
            winnersCount++;
          }
          armQuorumTimer();
          return res;
        });
      }

      await Promise.race([
        Promise.all(branches.map((b) => b.promise)).then(() => 'settled'),
        quorumReadyPromise,
        parentAbortPromise,
      ]);

      if (quorumTimer) {
        clearTimeout(quorumTimer);
        quorumTimer = null;
      }

      if (quorumTimedOut || controller.signal.aborted) {
        const pendingBranches = branches.filter((b) => !b.settled);
        if (controller.signal.aborted) {
          for (const branch of branches) {
            if (!branch.settled) branch.ctrl.abort();
          }
        }
        if (pendingBranches.length > 0) {
          for (const b of pendingBranches) {
            this._registerDrainingBranch(b.pre.slot.providerId, b.promise);
          }
          let graceTimer = null;
          try {
            const gracePromise = new Promise((resolve) => {
              graceTimer = setTimeout(() => resolve(false), RACE_TEARDOWN_GRACE_MS);
              graceTimer.unref?.();
            });
            await Promise.race([
              Promise.all(pendingBranches.map((b) => b.promise)).then(() => true),
              gracePromise,
            ]);
          } finally {
            if (graceTimer) clearTimeout(graceTimer);
          }
        }
      }

      for (const branch of branches) {
        if (branch.settled && branch.res) {
          attempts.push(...(Array.isArray(branch.res.attempts) ? branch.res.attempts : []));
        } else if (controller.signal.aborted) {
          attempts.push({
            slotId: branch.pre.slot.id,
            providerId: branch.pre.slot.providerId,
            label: branch.pre.slot.label,
            model: branch.pre.slot.model,
            runner: branch.pre.resolved.runnerId,
            outcome: 'failed',
            failureKind: FAILURE_KINDS.ABORTED,
            durationMs: 0,
            exitCode: null,
            error: 'Task aborted by user.',
          });
        } else {
          attempts.push({
            slotId: branch.pre.slot.id,
            providerId: branch.pre.slot.providerId,
            label: branch.pre.slot.label,
            model: branch.pre.slot.model,
            runner: branch.pre.resolved.runnerId,
            outcome: 'cancelled_by_race',
            failureKind: null,
            durationMs: 0,
            exitCode: null,
            error: '',
          });
        }
      }

      if (controller.signal.aborted) {
        return this._finalizeRun({
          runId,
          stage,
          mode: 'ensemble',
          workspacePath,
          targetFiles,
          taskTitle,
          conversationId,
          sessionTitle,
          startedAt,
          startedAtMs,
          gitBaseline: null,
          winner: null,
          winningModel: '',
          finalOutput: '',
          finalUsage: null,
          finalStatus: 'aborted',
          finalError: 'Task aborted by user.',
          attempts,
          attemptedCount: selected.length,
          secrets,
          syncSecrets,
        });
      }

      const winners = branches.filter((b) => b.won && b.res?.ok).map((b) => ({ res: b.res }));
      winners.forEach((w, idx) => {
        w.id = String.fromCharCode(65 + idx);
      });

      if (winners.length >= 2) {
        const cands = winners.map((w) => ({
          id: w.id,
          label: w.res.winner.label,
          providerId: w.res.winner.providerId,
          model: w.res.winningModel,
          runner: w.res.runnerId,
          durationMs: w.res.durationMs,
          usage: w.res.usage || null,
        }));
        const sections = winners.map((w) => {
          let body = String(w.res.output ?? '');
          if (winners.length >= 3 && body.length > ENSEMBLE_MAX_CANDIDATE_CHARS) {
            let cut = ENSEMBLE_MAX_CANDIDATE_CHARS;
            const code = body.charCodeAt(cut - 1);
            if (code >= 0xd800 && code <= 0xdbff) cut--;
            body = `${body.slice(0, cut)}\n\n[truncated for context budget]`;
          }
          const header = `## Candidate ${w.id} · ${w.res.winner.label} (${w.res.winner.providerId}:${w.res.winningModel} · ${(w.res.durationMs / 1000).toFixed(1)}s)`;
          return `${header}\n\n${body}`;
        });
        const combinedOutput = sections.join('\n\n---\n\n');
        const combinedUsage = mergeUsage(winners.map((w) => w.res.usage));
        const primary = winners[0];
        if (active) {
          active.providerId = primary.res.winner.providerId;
          active.model = primary.res.winningModel;
        }
        return this._finalizeRun({
          runId,
          stage,
          mode: 'ensemble',
          workspacePath,
          targetFiles,
          taskTitle,
          conversationId,
          sessionTitle,
          startedAt,
          startedAtMs,
          gitBaseline: null,
          winner: primary.res.winner,
          winningModel: primary.res.winningModel,
          finalOutput: combinedOutput,
          finalUsage: combinedUsage,
          finalStatus: 'succeeded',
          finalError: '',
          attempts,
          candidates: cands,
          attemptedCount: selected.length,
          secrets,
          syncSecrets,
        });
      }

      if (winners.length === 1) {
        const w = winners[0];
        const cand = {
          id: w.id,
          label: w.res.winner.label,
          providerId: w.res.winner.providerId,
          model: w.res.winningModel,
          runner: w.res.runnerId,
          durationMs: w.res.durationMs,
          usage: w.res.usage || null,
        };
        if (active) {
          active.providerId = w.res.winner.providerId;
          active.model = w.res.winningModel;
        }
        return this._finalizeRun({
          runId,
          stage,
          mode: 'ensemble',
          workspacePath,
          targetFiles,
          taskTitle,
          conversationId,
          sessionTitle,
          startedAt,
          startedAtMs,
          gitBaseline: null,
          winner: w.res.winner,
          winningModel: w.res.winningModel,
          finalOutput: w.res.output,
          finalUsage: w.res.usage || null,
          finalStatus: 'succeeded',
          finalError: '',
          attempts,
          candidates: [cand],
          attemptedCount: selected.length,
          secrets,
          syncSecrets,
        });
      }

      const allResults = branches.map((b) => b.res).filter(Boolean);
      const fatal = allResults.some((r) => r.clientErrorFatal);
      if (controller.signal.aborted || fatal || remainingQueue.length === 0) {
        const finalStatus = controller.signal.aborted
          ? 'aborted'
          : fatal
            ? allResults.some((r) => r.status === 'aborted')
              ? 'aborted'
              : 'client_error'
            : [...allResults].reverse().find((r) => r.status)?.status || 'failed';
        const finalError = controller.signal.aborted
          ? 'Task aborted by user.'
          : [...allResults].reverse().find((r) => r.error)?.error || '';
        return this._finalizeRun({
          runId,
          stage,
          mode: 'ensemble',
          workspacePath,
          targetFiles,
          taskTitle,
          conversationId,
          sessionTitle,
          startedAt,
          startedAtMs,
          gitBaseline: null,
          winner: null,
          winningModel: '',
          finalOutput: '',
          finalUsage: null,
          finalStatus,
          finalError,
          attempts,
          attemptedCount: selected.length,
          secrets,
          syncSecrets,
        });
      }

      // All raced slots failed (non-fatal): sequentially fall back to remaining slots keeping mode: 'ensemble'
      if (active) active.branches = null;
      return this._runQueue({
        ...args,
        mode: 'ensemble',
        queue: remainingQueue,
        initialAttempts: attempts,
        initialAttemptedProviderIds: [...attemptedProviderIds],
        initialExecutedSlotCount: selected.length,
        initialError: [...allResults].reverse().find((r) => r.error)?.error || '',
        targetFiles,
        suppressStartLog: true,
      });
    } finally {
      if (quorumTimer) clearTimeout(quorumTimer);
      if (onParentAbort) controller.signal.removeEventListener('abort', onParentAbort);
      for (const branch of branches) branch.unlink();
      for (const providerId of untransferredReservations) {
        this._releaseProviderSlot(providerId);
      }
      untransferredReservations.length = 0;
    }
  }

  async _runQueue({
    runId,
    stage,
    mode = 'serial',
    prompt,
    workspacePath,
    targetFiles = [],
    displayTargetFiles = [],
    preferredProvider,
    taskTitle = '',
    conversationId = '',
    sessionTitle = '',
    queue,
    startedAt,
    startedAtMs,
    controller,
    active = null,
    preflightedSlots = [],
    initialAttempts = [],
    initialAttemptedProviderIds = [],
    initialExecutedSlotCount = 0,
    initialError = '',
    reservedProviderId: initialReservedProviderId = '',
    attemptedCount = null,
    suppressStartLog = false,
  }) {
    const attempts = [...initialAttempts];
    const failover = this.store.config.failover;
    const { secrets, syncSecrets } = this._createSecretSyncer();
    let reservedProviderId = initialReservedProviderId || '';

    try {
      if (!suppressStartLog) {
        this.logger?.info('model', 'run.start', `Start ${stage} run (${queue.length} candidates, mode=${mode})`, {
          runId,
          stage,
          mode,
          queueSize: queue.length,
          preferredProvider: preferredProvider || '',
          hasWorkspace: Boolean(workspacePath),
        });
      }

      const gitBaseline =
        stage === 'implement' && workspacePath
          ? await captureGitBaseline(workspacePath, { signal: controller.signal })
          : null;
      if (active && gitBaseline?.isGitRepo && gitBaseline.repoRoot) {
        active.repoRootKey = normalizeWorkspaceKey(gitBaseline.repoRoot);
        if (Array.isArray(targetFiles) && targetFiles.length > 0) {
          active.repoRelativeTargetFiles = toRepoRelativeTargets(targetFiles, workspacePath, gitBaseline.repoRoot);
        }
      }

      let winner = null;
      let winningModel = '';
      let finalOutput = '';
      let finalUsage = null;
      let finalError = initialError || '';
      let finalStatus = 'failed';
      const attemptedProviderIds = new Set();
      let lastAttemptedProviderId = '';
      let providerSwitchCount = 0;
      const initialProviderIds =
        Array.isArray(initialAttemptedProviderIds) || initialAttemptedProviderIds instanceof Set
          ? initialAttemptedProviderIds
          : [];
      for (const providerId of initialProviderIds) {
        if (!providerId) continue;
        attemptedProviderIds.add(providerId);
        if (lastAttemptedProviderId && lastAttemptedProviderId !== providerId) {
          providerSwitchCount++;
        }
        lastAttemptedProviderId = providerId;
      }
      let executedSlotCount =
        Number.isInteger(initialExecutedSlotCount) && initialExecutedSlotCount > 0
          ? initialExecutedSlotCount
          : 0;

      const providers = this.store.config.providers || {};
      const releaseReservedProvider = () => {
        if (!reservedProviderId) return;
        this._releaseProviderSlot(reservedProviderId);
        reservedProviderId = '';
      };
      const isSlotAtCapacity = (slot) => {
        if (!slot) return false;
        const provider = Object.hasOwn(providers, slot.providerId) ? providers[slot.providerId] : null;
        if (!provider) return false;
        const cap = this._getProviderConcurrencyCap(provider);
        const inFlight = this.providerInFlight.get(slot.providerId) || 0;
        const ownReservation = reservedProviderId && reservedProviderId === slot.providerId ? 1 : 0;
        return Math.max(0, inFlight - ownReservation) >= cap;
      };

      const workItems = [
        ...preflightedSlots.map((pre) => ({ pre, slot: pre.slot, deferredOnce: false })),
        ...queue.map((slot) => ({ pre: null, slot, deferredOnce: false })),
      ];
      const deferredAtCap = [];
      const hasUnderCapacityAlternative = (startIndex) => {
        for (let j = startIndex; j < workItems.length; j++) {
          if (!isSlotAtCapacity(workItems[j].slot)) return true;
        }
        for (const other of deferredAtCap) {
          if (!isSlotAtCapacity(other.slot)) return true;
        }
        return false;
      };
      let itemIndex = 0;

      while (itemIndex < workItems.length || deferredAtCap.length > 0) {
        if (controller.signal.aborted) {
          finalStatus = 'aborted';
          finalError = 'Task aborted by user.';
          break;
        }

        let item;
        if (itemIndex < workItems.length) {
          const candidate = workItems[itemIndex];
          if (
            !candidate.deferredOnce &&
            isSlotAtCapacity(candidate.slot) &&
            this.drainingProviderSlots.get(candidate.slot.providerId)?.size > 0 &&
            !controller.signal.aborted
          ) {
            await this._waitForDrainingProvider(candidate.slot.providerId, controller.signal);
            if (controller.signal.aborted) {
              finalStatus = 'aborted';
              finalError = 'Task aborted by user.';
              break;
            }
          }
          if (
            !candidate.deferredOnce &&
            isSlotAtCapacity(candidate.slot) &&
            hasUnderCapacityAlternative(itemIndex + 1)
          ) {
            candidate.deferredOnce = true;
            deferredAtCap.push(candidate);
            if (reservedProviderId && reservedProviderId === candidate.slot.providerId) {
              releaseReservedProvider();
            }
            itemIndex++;
            continue;
          }
          itemIndex++;
          item = candidate;
        } else {
          item = deferredAtCap.shift();
        }
        if (!item) continue;
        const slot = item.slot;
        if (reservedProviderId && reservedProviderId !== slot.providerId) {
          releaseReservedProvider();
        }

        const pre = item.pre || (await this._preflightSlot({ runId, stage, slot, failover }));
        if (controller.signal.aborted) {
          finalStatus = 'aborted';
          finalError = 'Task aborted by user.';
          break;
        }
        if (!pre.ok) {
          if (pre.skipAttempt) attempts.push(pre.skipAttempt);
          if (reservedProviderId && reservedProviderId === slot.providerId) {
            releaseReservedProvider();
          }
          continue;
        }

        if (
          lastAttemptedProviderId &&
          lastAttemptedProviderId !== slot.providerId &&
          providerSwitchCount >= failover.maxProviderSwitches
        ) {
          if (reservedProviderId && reservedProviderId === slot.providerId) {
            releaseReservedProvider();
          }
          finalStatus = 'failed';
          finalError = `Reached maximum provider switches (${failover.maxProviderSwitches}).`;
          break;
        }

        let ownsReservation = Boolean(reservedProviderId) && reservedProviderId === slot.providerId;
        if (ownsReservation) {
          reservedProviderId = '';
        } else {
          let acquired = this._acquireProviderSlot(pre.provider);
          if (!acquired && this.drainingProviderSlots.get(pre.slot.providerId)?.size > 0 && !controller.signal.aborted) {
            await this._waitForDrainingProvider(pre.slot.providerId, controller.signal);
            if (controller.signal.aborted) {
              finalStatus = 'aborted';
              finalError = 'Task aborted by user.';
              break;
            }
            acquired = this._acquireProviderSlot(pre.provider);
          }
          if (!acquired) {
            if (!item.deferredOnce && hasUnderCapacityAlternative(itemIndex)) {
              item.deferredOnce = true;
              deferredAtCap.push(item);
              if (reservedProviderId && reservedProviderId === slot.providerId) {
                releaseReservedProvider();
              }
              continue;
            }
            attempts.push({
              slotId: slot.id,
              providerId: slot.providerId,
              label: slot.label,
              model: slot.model,
              runner: pre.resolved.runnerId,
              outcome: 'skipped',
              failureKind: null,
              durationMs: 0,
              error: `Provider ${pre.provider?.name || slot.providerId} is at concurrency capacity.`,
            });
            continue;
          }
          ownsReservation = true;
        }

        attemptedProviderIds.add(slot.providerId);
        if (lastAttemptedProviderId && lastAttemptedProviderId !== slot.providerId) {
          providerSwitchCount++;
        }
        lastAttemptedProviderId = slot.providerId;
        executedSlotCount++;
        const slotOutcome = await this._executeSingleSlot({
          runId,
          stage,
          mode,
          prompt,
          workspacePath,
          targetFiles,
          displayTargetFiles,
          slot: pre.slot,
          provider: pre.provider,
          resolved: pre.resolved,
          candidateKeys: pre.candidateKeys,
          cooldownKey: pre.cooldownKey,
          failover,
          signal: controller.signal,
          parentSignal: controller.signal,
          secrets,
          syncSecrets,
          active,
          priorFailedAttempts: attempts.filter((a) => a.outcome === 'failed'),
          gitBaseline,
          alreadyAcquired: ownsReservation,
        });

        attempts.push(...slotOutcome.attempts);
        if (slotOutcome.ok) {
          winner = slotOutcome.winner;
          winningModel = slotOutcome.winningModel;
          finalOutput = slotOutcome.output;
          finalUsage = slotOutcome.usage;
          finalStatus = 'succeeded';
          finalError = '';
          break;
        }
        finalStatus = slotOutcome.status;
        finalError = slotOutcome.error;
        if (slotOutcome.clientErrorFatal || controller.signal.aborted) break;
      }

      if (controller.signal.aborted && !winner) {
        finalStatus = 'aborted';
        finalError = 'Task aborted by user.';
      }

      const resolvedAttemptedCount =
        Number.isInteger(attemptedCount) && attemptedCount > 0
          ? attemptedCount
          : mode === 'ensemble'
            ? executedSlotCount
            : null;
      const winningAttempt = winner ? [...attempts].reverse().find((a) => a.outcome === 'succeeded') : null;
      const fallbackCandidates =
        mode === 'ensemble' && winner
          ? [
              {
                id: 'A',
                label: winner.label,
                providerId: winner.providerId,
                model: winningModel,
                runner: winningAttempt?.runner || winner.runner || 'auto',
                durationMs: winningAttempt?.durationMs || 0,
                usage: finalUsage || null,
              },
            ]
          : null;

      return await this._finalizeRun({
        runId,
        stage,
        mode,
        workspacePath,
        targetFiles,
        taskTitle,
        conversationId,
        sessionTitle,
        startedAt,
        startedAtMs,
        gitBaseline,
        winner,
        winningModel,
        finalOutput,
        finalUsage,
        finalStatus,
        finalError,
        attempts,
        ...(fallbackCandidates ? { candidates: fallbackCandidates } : {}),
        attemptedCount: resolvedAttemptedCount,
        secrets,
        syncSecrets,
      });
    } finally {
      if (reservedProviderId) {
        this._releaseProviderSlot(reservedProviderId);
        reservedProviderId = '';
      }
    }
  }
}
