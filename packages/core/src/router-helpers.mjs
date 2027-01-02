/**
 * Pure path, git-scope, usage-merge, title-redaction, and runner-resolution helpers extracted from router.mjs.
 * Zero circular imports with router.mjs.
 */

import { lstatSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from 'node:path';
import { realpathNativeSync, stripWinExtendedPrefix } from './runners/base.mjs';
import { getPackyGroupCompliance, isPackyCodeProvider, isUnifiedPackyProvider, resolvePackyGroupWireApi } from './packycode.mjs';
import { redactSecrets, sliceUtf16Safe } from './redactor.mjs';
import { getEffectiveBaseUrl } from './store-helpers.mjs';
export function resolveRealPathBestEffort(rawPath, baseDir = '') {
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
      if (/[\x00-\x1f\x7f]/u.test(raw)) {
        escaping.push(raw);
        continue;
      }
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
    if (/[\x00-\x1f\x7f]/u.test(raw)) {
      escaping.push(raw);
      continue;
    }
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

export function toRepoRelativeTargets(targetFiles, workspacePath = '', repoRoot = '') {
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

export function expandGitStatRenamePaths(statPath) {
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

export function capDiffStatLines(text, maxChars = 3000) {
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
  if (typeof gitChanges.diffExcerpt === 'string' && gitChanges.diffExcerpt.trim()) {
    const sections = gitChanges.diffExcerpt.split(/^(?=diff --git )/mu);
    const keptSections = [];
    let sawDiffHeader = false;
    for (const sec of sections) {
      if (!sec.startsWith('diff --git ')) {
        if (!sawDiffHeader) continue;
        continue;
      }
      sawDiffHeader = true;
      const firstLine = sec.split(/\r?\n/u, 1)[0] || '';
      const unquoted = /^diff --git a\/(.+?) b\/(.+?)$/u.exec(firstLine);
      const quoted = /^diff --git "a\/([^"]+)" "b\/([^"]+)"$/u.exec(firstLine);
      const candPaths = quoted
        ? [quoted[1], quoted[2]]
        : unquoted
          ? [unquoted[1], unquoted[2]]
          : [];
      if (candPaths.some((p) => matches(p))) {
        keptSections.push(sec.trimEnd());
      }
    }
    if (sawDiffHeader) {
      out.diffExcerpt = keptSections.join('\n').slice(0, 2_000);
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

    const cacheReadKeys = ['cache_read_input_tokens', 'cache_read_tokens', 'cached_input_tokens', 'cached_tokens'];
    let cacheReadVal = cacheReadKeys.map((k) => item[k]).find((v) => v !== undefined && v !== null);
    if (cacheReadVal === undefined) {
      const nestedCacheRead =
        item.prompt_tokens_details?.cached_tokens ??
        item.input_tokens_details?.cached_tokens;
      if (typeof nestedCacheRead === 'number' && Number.isFinite(nestedCacheRead)) {
        cacheReadVal = nestedCacheRead;
      }
    }
    if (cacheReadVal !== undefined) {
      copy.cache_read_input_tokens = cacheReadVal;
      for (const k of cacheReadKeys.slice(1)) delete copy[k];
    }

    const cacheCreateKeys = ['cache_creation_input_tokens', 'cache_write_input_tokens'];
    let cacheCreateVal = cacheCreateKeys.map((k) => item[k]).find((v) => v !== undefined && v !== null);
    if (cacheCreateVal === undefined) {
      const nestedCacheCreate =
        item.prompt_tokens_details?.cache_creation_tokens ??
        item.input_tokens_details?.cache_creation_tokens;
      if (typeof nestedCacheCreate === 'number' && Number.isFinite(nestedCacheCreate)) {
        cacheCreateVal = nestedCacheCreate;
      }
    }
    if (cacheCreateVal !== undefined) {
      copy.cache_creation_input_tokens = cacheCreateVal;
      delete copy.cache_write_input_tokens;
    }

    const reasoningKeys = ['reasoning_tokens', 'thinking_tokens', 'reasoning_output_tokens'];
    let reasoningVal = reasoningKeys.map((k) => item[k]).find((v) => v !== undefined && v !== null);
    if (reasoningVal === undefined) {
      const nestedReasoning =
        item.completion_tokens_details?.reasoning_tokens ??
        item.output_tokens_details?.reasoning_tokens;
      if (typeof nestedReasoning === 'number' && Number.isFinite(nestedReasoning)) {
        reasoningVal = nestedReasoning;
      }
    }
    if (reasoningVal !== undefined) {
      copy.reasoning_tokens = reasoningVal;
      delete copy.thinking_tokens;
      delete copy.reasoning_output_tokens;
    }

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

export function linkAbortSignals(parentSignal, childController) {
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
