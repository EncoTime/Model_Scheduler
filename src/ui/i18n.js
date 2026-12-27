/**
 * Data-driven i18n loader for Model_Scheduler console.
 * All translation strings live in JSON config files under `src/ui/locales/`:
 *   - index.json : language registry & localized language-name matrix
 *   - <lang>.json: per-language string dictionary (validated by tests/i18n.test.mjs & build.mjs)
 */

import {
  DEFAULT_FALLBACK_LANGUAGE,
  computeClientLocaleTransition,
  parseLocaleTag,
  pickFirstValidLocale,
  resolveUiLanguageFromLocale,
} from '../shared/locale.mjs';
import localeMeta from './locales/index.json' with { type: 'json' };
import en from './locales/en.json' with { type: 'json' };
import ja from './locales/ja.json' with { type: 'json' };
import ko from './locales/ko.json' with { type: 'json' };
import la from './locales/la.json' with { type: 'json' };
import ru from './locales/ru.json' with { type: 'json' };
import zh from './locales/zh.json' with { type: 'json' };

export {
  DEFAULT_FALLBACK_LANGUAGE,
  computeClientLocaleTransition,
  parseLocaleTag,
  pickFirstValidLocale,
  resolveUiLanguageFromLocale,
};
export const SUPPORTED_LANGUAGES = Object.freeze(localeMeta.languages);
export const LOCALIZED_LANGUAGE_NAMES = Object.freeze(localeMeta.localizedNames);
export const VALID_LANGUAGE_SET = new Set(SUPPORTED_LANGUAGES.map((l) => l.id));

export const MESSAGES = Object.freeze({ zh, en, ko, ja, ru, la });

export function getLocalizedLanguageName(currentLang, targetLangId) {
  const table = Object.hasOwn(LOCALIZED_LANGUAGE_NAMES, currentLang)
    ? LOCALIZED_LANGUAGE_NAMES[currentLang]
    : LOCALIZED_LANGUAGE_NAMES[DEFAULT_FALLBACK_LANGUAGE];
  const localized = table && Object.hasOwn(table, targetLangId) ? table[targetLangId] : '';
  return localized || SUPPORTED_LANGUAGES.find((l) => l.id === targetLangId)?.nativeName || targetLangId;
}

export function getHtmlLang(lang) {
  return SUPPORTED_LANGUAGES.find((l) => l.id === lang)?.htmlLang || DEFAULT_FALLBACK_LANGUAGE;
}

export function t(lang, key, vars = null) {
  const dict = Object.hasOwn(MESSAGES, lang) ? MESSAGES[lang] : MESSAGES[DEFAULT_FALLBACK_LANGUAGE];
  const raw = Object.hasOwn(dict, key)
    ? dict[key]
    : Object.hasOwn(MESSAGES[DEFAULT_FALLBACK_LANGUAGE], key)
      ? MESSAGES[DEFAULT_FALLBACK_LANGUAGE][key]
      : Object.hasOwn(MESSAGES.zh, key)
        ? MESSAGES.zh[key]
        : key;
  let str = String(raw);
  if (vars && typeof vars === 'object') {
    str = str.replace(/\{([A-Za-z0-9_]+)\}/gu, (match, name) =>
      Object.hasOwn(vars, name) ? String(vars[name] ?? '') : match,
    );
  }
  return str;
}

export function formatResetCountdownI18n(lang, iso) {
  if (!iso) return '';
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return '';
  const diff = targetMs - Date.now();
  if (diff <= 0) return t(lang, 'quotaResetSoon');
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return t(lang, 'quotaResetMins', { m: mins });
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) {
    return remMins > 0 ? t(lang, 'quotaResetHoursMins', { h: hrs, m: remMins }) : t(lang, 'quotaResetHours', { h: hrs });
  }
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? t(lang, 'quotaResetDaysHours', { d: days, h: remHrs }) : t(lang, 'quotaResetDays', { d: days });
}

export function formatQuotaWindowI18n(lang, win) {
  const w = String(win ?? '').trim().toLowerCase();
  if (!w) return t(lang, 'winGeneric');
  const qLead = '(?:(?:rolling|window|limit|quota|usage|rate|current)[\\s_-]+)*';
  const qTrail = '(?:[\\s_-]+(?:rolling|window|limit|quota|usage|rate))*';
  if (new RegExp(`^${qLead}(?:5[\\s_-]*(?:hours?|h)|five[\\s_-]*hours?)${qTrail}$`, 'u').test(w)) {
    return t(lang, 'win5h');
  }
  if (new RegExp(`^${qLead}(?:1[\\s_-]*week|week(?:ly)?)${qTrail}$`, 'u').test(w)) {
    return t(lang, 'winWeekly');
  }
  if (new RegExp(`^${qLead}(?:daily|1[\\s_-]*day|24[\\s_-]*(?:hours?|h))${qTrail}$`, 'u').test(w)) {
    return t(lang, 'winDaily');
  }
  return String(win || t(lang, 'winGeneric'));
}

export function formatFailureKindI18n(lang, kind) {
  const map = {
    quota_exhausted: 'failQuotaExhausted',
    rate_limited: 'failRateLimited',
    auth_invalid: 'failAuthInvalid',
    transient_network: 'failTransientNetwork',
    timeout: 'failTimeout',
    cli_missing: 'failCliMissing',
    client_error: 'failClientError',
    permission_denied: 'failPermissionDenied',
    aborted: 'failAborted',
    cancelled_by_race: 'failCancelledByRace',
    skipped: 'failSkipped',
    failed: 'failGeneric',
    unknown: 'failUnknown',
  };
  const key = Object.hasOwn(map, kind) ? map[kind] : undefined;
  return key ? t(lang, key) : String(kind || '');
}

export function formatCliJobStateI18n(lang, state) {
  const map = {
    running: 'jobRunning',
    succeeded: 'jobSucceeded',
    failed: 'jobFailed',
    idle: 'jobIdle',
  };
  const key = Object.hasOwn(map, state) ? map[state] : undefined;
  return key ? t(lang, key) : String(state || '');
}

function parseRollbackFailEnvelope(text) {
  const PREFIX = '更新失败且回滚失败（已保留备份目录：';
  const ROLLBACK_SEP_LABEL = '回滚错误：';
  if (!text.startsWith(PREFIX)) return null;
  const findNextRollbackSep = (str, fromIdx) => {
    let pipeSearch = fromIdx;
    while (pipeSearch < str.length) {
      const pipeIdx = str.indexOf('|', pipeSearch);
      if (pipeIdx === -1) return null;
      let afterPipe = pipeIdx + 1;
      while (afterPipe < str.length && /\s/u.test(str[afterPipe])) afterPipe++;
      if (str.startsWith(ROLLBACK_SEP_LABEL, afterPipe)) {
        let start = pipeIdx;
        while (start > fromIdx && /\s/u.test(str[start - 1])) start--;
        return { idx: start, pipeIdx, end: afterPipe + ROLLBACK_SEP_LABEL.length };
      }
      pipeSearch = pipeIdx + 1;
    }
    return null;
  };
  let nextTextSep = findNextRollbackSep(text, PREFIX.length);
  const isRollbackSepAt = (pos) => {
    while (nextTextSep && nextTextSep.pipeIdx < pos) {
      nextTextSep = findNextRollbackSep(text, nextTextSep.pipeIdx + 1);
    }
    return Boolean(nextTextSep && nextTextSep.idx <= pos && pos <= nextTextSep.pipeIdx);
  };
  let parenDepth = 1;
  let closeIdx = -1;
  for (let i = PREFIX.length; i < text.length; i++) {
    const ch = text[i];
    if (closeIdx !== -1 && (ch === '（' || text.startsWith(PREFIX, i) || isRollbackSepAt(i))) {
      break;
    }
    if (ch === '（') {
      parenDepth++;
    } else if (ch === '）') {
      if (parenDepth > 0) parenDepth--;
      if (parenDepth === 0 && text[i + 1] === '：' && (closeIdx === -1 || !isRollbackSepAt(i + 2))) {
        closeIdx = i;
        i++;
      }
    }
  }
  if (closeIdx === -1) return null;
  const backupDir = text.slice(PREFIX.length, closeIdx).trim();
  const rest = text.slice(closeIdx + 2);
  // Single-pass O(n) tokenizer for PREFIX and ` | 回滚错误：` spans (no backtracking regex)
  const rawTokens = [];
  let scanPos = 0;
  let nextPrefix = rest.indexOf(PREFIX, 0);
  let nextSep = findNextRollbackSep(rest, 0);
  while (nextPrefix !== -1 || nextSep !== null) {
    if (nextPrefix !== -1 && (nextSep === null || nextPrefix < nextSep.idx)) {
      rawTokens.push({ kind: 'P', idx: nextPrefix, end: nextPrefix + PREFIX.length });
      scanPos = nextPrefix + PREFIX.length;
      nextPrefix = rest.indexOf(PREFIX, scanPos);
      if (nextSep !== null && nextSep.idx < scanPos) {
        nextSep = findNextRollbackSep(rest, scanPos);
      }
      continue;
    }
    rawTokens.push({ kind: 'S', idx: nextSep.idx, end: nextSep.end });
    scanPos = nextSep.end;
    if (nextPrefix !== -1 && nextPrefix < scanPos) {
      nextPrefix = rest.indexOf(PREFIX, scanPos);
    }
    nextSep = findNextRollbackSep(rest, scanPos);
  }
  const hasBalancedCloseInSlice = (startIdx, endIdx) => {
    let pd = 1;
    for (let k = startIdx; k < endIdx; k++) {
      const c = rest[k];
      if (c === '（') pd++;
      else if (c === '）') {
        if (pd > 0) pd--;
        if (pd === 0 && k + 1 < endIdx && rest[k + 1] === '：') return true;
      }
    }
    return false;
  };
  const findBackupCloseEnd = (startIdx, endIdx) => {
    let pd = 1;
    let cEnd = -1;
    for (let k = startIdx; k < endIdx; k++) {
      const c = rest[k];
      if (cEnd !== -1 && c === '（') break;
      if (c === '（') pd++;
      else if (c === '）') {
        if (pd > 0) pd--;
        if (pd === 0 && k + 1 < endIdx && rest[k + 1] === '：') {
          cEnd = k + 2;
          k++;
        }
      }
    }
    return cEnd;
  };
  const WRAPPER_PREFIX_LABELS = [
    '更新失败：',
    '热更新异常：',
    'Logger reconfiguration failed:',
    'Post-import log rotation failed:',
    'Trigger synchronization failed:',
  ];
  const isLineBreak = (ch) => ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
  const isHorizWs = (ch) => !isLineBreak(ch) && /\s/u.test(ch);
  const endsWithWrapperPrefix = (str) => {
    let pos = str.length;
    while (pos > 0 && /\s/u.test(str[pos - 1])) pos--;
    let matchedAny = false;
    while (pos > 0) {
      let matched = false;
      for (const label of WRAPPER_PREFIX_LABELS) {
        if (pos >= label.length && str.startsWith(label, pos - label.length)) {
          pos -= label.length;
          matched = true;
          matchedAny = true;
          break;
        }
      }
      if (!matched) break;
      let wsPos = pos;
      while (wsPos > 0 && isHorizWs(str[wsPos - 1])) wsPos--;
      if (wsPos === 0 || isLineBreak(str[wsPos - 1])) return true;
      pos = wsPos;
    }
    return matchedAny && (pos === 0 || isLineBreak(str[pos - 1]));
  };
  const tokens = [];
  for (let t = 0; t < rawTokens.length; t++) {
    const tok = rawTokens[t];
    if (tok.kind === 'S') {
      tokens.push({ ...tok, claimed: false, inRollbackSubtree: false });
      continue;
    }
    const nextIdx = t + 1 < rawTokens.length ? rawTokens[t + 1].idx : rest.length;
    if (!hasBalancedCloseInSlice(tok.end, nextIdx)) continue;
    const prev = t > 0 ? rawTokens[t - 1] : null;
    let isNestedAfterPrevP = false;
    if (prev && prev.kind === 'P') {
      const prevCloseEnd = findBackupCloseEnd(prev.end, tok.idx);
      if (prevCloseEnd !== -1) {
        const afterPrevClose = rest.slice(prevCloseEnd, tok.idx);
        isNestedAfterPrevP =
          afterPrevClose.trim() === '' || endsWithWrapperPrefix(afterPrevClose);
      }
    }
    const isAfterS = Boolean(
      prev &&
        prev.kind === 'S' &&
        (rest.slice(prev.end, tok.idx).trim() === '' ||
          endsWithWrapperPrefix(rest.slice(prev.end, tok.idx))),
    );
    let linePrefixPos = tok.idx;
    while (linePrefixPos > 0 && isHorizWs(rest[linePrefixPos - 1])) linePrefixPos--;
    const isAtLineStart = linePrefixPos > 0 && isLineBreak(rest[linePrefixPos - 1]);
    const isEligibleBoundary =
      tok.idx === 0 ||
      rest.slice(0, tok.idx).trim() === '' ||
      isAtLineStart ||
      isAfterS ||
      isNestedAfterPrevP ||
      endsWithWrapperPrefix(rest.slice(prev ? prev.end : 0, tok.idx));
    if (isEligibleBoundary) {
      const prevAccepted = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const inRollbackSubtree =
        isAfterS || Boolean(isNestedAfterPrevP && prevAccepted?.kind === 'P' && prevAccepted.inRollbackSubtree);
      tokens.push({ ...tok, claimed: false, inRollbackSubtree });
    }
  }
  // Pair any valid nested rollbacks inside rollbackErr subtrees right-to-left in O(n) via LIFO stack.
  const unclaimedS = [];
  for (let k = tokens.length - 1; k >= 0; k--) {
    const tok = tokens[k];
    if (tok.kind === 'S') {
      unclaimedS.push(k);
    } else if (k >= 1 && tok.kind === 'P' && tok.inRollbackSubtree && unclaimedS.length > 0) {
      const j = unclaimedS.pop();
      tok.claimed = true;
      tokens[j].claimed = true;
    }
  }
  const remSepsSuffix = new Array(tokens.length + 1).fill(0);
  for (let k = tokens.length - 1; k >= 0; k--) {
    remSepsSuffix[k] = remSepsSuffix[k + 1] + (tokens[k].kind === 'S' && !tokens[k].claimed ? 1 : 0);
  }
  let nestDepth = 0;
  let splitStart = -1;
  let splitEnd = -1;
  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k];
    if (tok.claimed) continue;
    if (tok.kind === 'P') {
      if (remSepsSuffix[k + 1] > nestDepth + 1) {
        nestDepth++;
      }
      continue;
    }
    if (nestDepth === 0) {
      splitStart = tok.idx;
      splitEnd = tok.end;
      break;
    }
    nestDepth--;
  }
  if (splitStart === -1) return null;
  return {
    backupDir,
    updateErrRaw: rest.slice(0, splitStart).trim(),
    rollbackErrRaw: rest.slice(splitEnd).trim(),
  };
}

export function translateServerMessage(lang, msg, depth = 0, { fromRollbackInner = false } = {}) {
  const text = String(msg ?? '').trim();
  if (!text) return '';
  // Translate wrapper prefixes first so nested error messages retain their context.
  const loggerReconfigMatch = /^Logger reconfiguration failed:\s*([\s\S]*)$/u.exec(text);
  if (loggerReconfigMatch) {
    const inner = loggerReconfigMatch[1].trim();
    const out = t(lang, 'warnLoggerReconfigFailed', { err: inner && depth < 4 ? translateServerMessage(lang, inner, depth + 1, { fromRollbackInner }) : inner }).trim();
    return inner ? out : out.replace(/[:：]\s*$/u, '').trim();
  }
  const postImportLogMatch = /^Post-import log rotation failed:\s*([\s\S]*)$/u.exec(text);
  if (postImportLogMatch) {
    const inner = postImportLogMatch[1].trim();
    const out = t(lang, 'warnPostImportLogRotateFailed', { err: inner && depth < 4 ? translateServerMessage(lang, inner, depth + 1, { fromRollbackInner }) : inner }).trim();
    return inner ? out : out.replace(/[:：]\s*$/u, '').trim();
  }
  const trigSyncFailMatch = /^Trigger synchronization failed:\s*([\s\S]*)$/u.exec(text);
  if (trigSyncFailMatch) {
    const inner = trigSyncFailMatch[1].trim();
    const out = t(lang, 'warnTriggerSyncFailed', { err: inner && depth < 4 ? translateServerMessage(lang, inner, depth + 1, { fromRollbackInner }) : inner }).trim();
    return inner ? out : out.replace(/[:：]\s*$/u, '').trim();
  }
  // Structured Chinese wrapper prefixes must run BEFORE broad English substring rules & zh early return.
  const rollbackParsed = parseRollbackFailEnvelope(text);
  if (rollbackParsed) {
    const { backupDir, updateErrRaw, rollbackErrRaw } = rollbackParsed;
    const updateErr = !updateErrRaw
      ? '-'
      : depth < 4
        ? translateServerMessage(lang, updateErrRaw, depth + 1, { fromRollbackInner: true })
        : updateErrRaw;
    const rollbackErr = !rollbackErrRaw
      ? '-'
      : depth < 4
        ? translateServerMessage(lang, rollbackErrRaw, depth + 1, { fromRollbackInner: true })
        : rollbackErrRaw;
    if (lang === 'zh') {
      return `更新失败且回滚失败（已保留备份目录：${backupDir}）：${updateErr} | 回滚错误：${rollbackErr}`;
    }
    return t(lang, 'updaterLogRollbackFailed', { backupDir, err: updateErr, rollbackErr });
  }
  const updFailMatch = /^(更新失败：|热更新异常：)([\s\S]*)$/u.exec(text);
  if (updFailMatch) {
    const inner = updFailMatch[2].trim();
    const translatedInner = inner && depth < 4 ? translateServerMessage(lang, inner, depth + 1, { fromRollbackInner }) : inner;
    if (lang === 'zh') return inner ? `${updFailMatch[1]}${translatedInner}` : updFailMatch[1].replace(/[:：]\s*$/u, '');
    const out = t(lang, 'updaterLogFailedPrefix', { err: translatedInner }).trim();
    return inner ? out : out.replace(/[:：]\s*$/u, '').trim();
  }
  const trigSyncWarnMatch = /^提示：更新后同步自定义触发词失败（([^\r\n]*?)），请在[“"]触发词[”"]页重新保存一次。?$/u.exec(text);
  if (trigSyncWarnMatch) {
    const inner = trigSyncWarnMatch[1].trim();
    const translatedInner = inner ? (depth < 4 ? translateServerMessage(lang, inner, depth + 1, { fromRollbackInner }) : inner) : '-';
    if (lang === 'zh') return `提示：更新后同步自定义触发词失败（${translatedInner}），请在“触发词”页重新保存一次。`;
    return t(lang, 'updaterLogTriggerSyncWarn', { err: translatedInner });
  }
  // Anchored entity & status messages MUST run BEFORE multiline splitting and broad English substring rules
  // so user-supplied names/labels containing `\n`, `」`, or English error substrings are never hijacked.
  const dupMatchEarly = /^渠道名称「([^「]+)」已存在(?:[，,]\s*请使用其他名称)?[。.]?$/u.exec(text);
  if (dupMatchEarly) return lang === 'zh' ? text : t(lang, 'duplicateNameErr', { name: dupMatchEarly[1] });
  if (/^渠道名称「[^\r\n\u2028\u2029]+」已存在[^\r\n\u2028\u2029]*$/u.test(text)) return text;
  if (/^触发词「[^「]+」已存在[。.]?$/u.test(text)) return lang === 'zh' ? text : t(lang, 'errTriggerExists');
  if (/^(?:默认)?触发词「[^「]+」不可删除[。.]?$/u.test(text)) return lang === 'zh' ? text : t(lang, 'errTriggerProtected');
  if (/^内置(?:渠道)?「[^「]+」不可删除[。.]?$/u.test(text)) return lang === 'zh' ? text : t(lang, 'errBuiltinProviderProtected');
  const keyDupEnMatch = !/\)\.?[^\S\r\n\u2028\u2029]*(?:\r?\n|[\r\u2028\u2029])/u.test(text) && /^This API Key already exists \(([\s\S]+)\)\.?$/u.exec(text);
  if (keyDupEnMatch) return t(lang, 'errKeyDuplicate', { label: keyDupEnMatch[1] });
  if (/^No active run(?:\s+with id [^\r\n\u2028\u2029]+)?\.?$/u.test(text)) return t(lang, 'toastNoActiveRun');
  const httpMatchEarly = /^GitHub API 返回 HTTP ([^\r\n\u2028\u2029]+)$/u.exec(text);
  if (httpMatchEarly) return lang === 'zh' ? text : `GitHub API HTTP ${httpMatchEarly[1]}`;
  // Translate multiline messages line-by-line BEFORE broad substring rules & zh early return so preceding lines are never dropped.
  if (/[\r\n\u2028\u2029]/u.test(text)) {
    return text
      .split(/(\r\n|[\r\n\u2028\u2029])/u)
      .map((part) => (/^(?:\r\n|[\r\n\u2028\u2029])$/u.test(part) || !part.trim() ? part : depth < 4 ? translateServerMessage(lang, part, depth + 1, { fromRollbackInner }) : part))
      .join('');
  }
  // Localize English-origin server errors before any zh early return
  if (text.includes('Another update is already running') || text.includes('另一个更新任务正在进行中')) {
    return t(lang, 'errUpdaterLockBusy');
  }
  if (text.includes('Custom providers cannot bind the built-in opencode')) {
    return t(lang, 'errCustomOpencodeDisallowed');
  }
  if (text === 'System Access Token is too short.') return t(lang, 'errSystemTokenTooShort');
  if (text === 'API Key is too short.') return t(lang, 'errKeyTooShort');
  if (text === 'API Key must not contain whitespace or control characters.') return t(lang, 'errKeyInvalidChars');
  if (text === 'Path must be an absolute path.') return t(lang, 'errCliPathMustBeAbsolute');
  if (
    text === 'Path must be a string.' ||
    text === 'Path is too long.' ||
    text === 'Path contains forbidden characters or credentials.' ||
    text === 'Windows path contains invalid trailing dot/space or alternate data stream.'
  ) {
    return t(lang, 'errCliPathInvalid');
  }
  if (text === 'OpenCode Go is a single official subscription channel and cannot be added more than once.') {
    return t(lang, 'errOpencodeDuplicate');
  }
  const maxKeysMatch = /^Each provider supports at most (\d+) API keys\.?$/u.exec(text);
  if (maxKeysMatch) return t(lang, 'errMaxKeysPerProvider', { max: maxKeysMatch[1] });
  if (
    /Official API keys do not expose balance queries/iu.test(text) ||
    /Provider does not expose a public API-key balance endpoint/iu.test(text) ||
    /does not expose balance/iu.test(text)
  ) {
    return t(lang, 'balanceUnsupported');
  }
  if (/System Access Token and User ID are required/iu.test(text)) {
    return t(lang, 'balanceNeedsSystemToken');
  }
  if (/Console balance query auth failed|balance auth failed|^auth_failed$/iu.test(text)) {
    return t(lang, 'balanceAuthFailed');
  }
  if (text.includes('Google Colab CLI is not signed in')) return t(lang, 'colabNotLoggedIn');
  if (text.includes('Google Colab authorization expired or failed')) return t(lang, 'colabAuthFailed');
  if (text.includes('Unable to access OS keyring for Google Colab credentials')) return t(lang, 'colabKeyringError');
  if (text.includes('Google Colab CLI (colab) is not installed')) return t(lang, 'colabCliMissing');
  const kwConflictMatch = /^Colab preset keyword conflict: "([^"]+)" is used by both "([^"]+)" and "([^"]+)"\.$/u.exec(text);
  if (kwConflictMatch) {
    return t(lang, 'errColabKwConflict', { kw: kwConflictMatch[1], a: kwConflictMatch[2], b: kwConflictMatch[3] });
  }
  const kwOverlapMatch = /^Colab preset keyword overlap: "([^"]+)" \(([^)]+)\) conflicts with "([^"]+)" \(([^)]+)\)\.$/u.exec(text);
  if (kwOverlapMatch) {
    return t(lang, 'errColabKwOverlap', { kwA: kwOverlapMatch[1], a: kwOverlapMatch[2], kwB: kwOverlapMatch[3], b: kwOverlapMatch[4] });
  }
  const dupIdMatch = /^Duplicate preset ID in import JSON: "([^"]+)"\.$/u.exec(text);
  if (dupIdMatch) {
    return t(lang, 'errColabDupPresetId', { id: dupIdMatch[1] });
  }
  if (lang === 'zh') return text;
  if (text === '配置导入成功') return t(lang, 'toastImportOk');
  if (text === '配置参数错误') return t(lang, 'errParamInvalid');
  if (text === '低版本插件无法导入高版本插件配置') return t(lang, 'errHigherVersion');
  if (text === '渠道名称不能为空') return t(lang, 'toastEnterProviderName');
  if (text === '检查更新超时') return t(lang, 'errUpdaterTimeout');
  if (text === '触发词不能为空') return t(lang, 'toastEnterTrigger');
  if (text === '触发词不存在') return t(lang, 'errTriggerNotFound');
  if (text === '触发模式参数错误') return t(lang, 'errTriggerModeInvalid');
  if (/^触发词「.+」已存在/u.test(text) || text.includes('触发词已存在')) return t(lang, 'errTriggerExists');
  if (!fromRollbackInner && text.includes('更新失败且回滚失败')) {
    return t(lang, 'updaterLogRollbackFailed', { backupDir: '-', err: text, rollbackErr: '-' });
  }
  if (text.includes('当前有任务运行中，暂不可修改相关配置')) return t(lang, 'errConfigLockedWhileRunning');
  if (text.includes('渠道名称不能超过')) return t(lang, 'errProviderNameTooLong');
  if (text.includes('Base URL 格式无效')) return t(lang, 'errBaseUrlInvalid');
  if (text.includes('控制台地址格式无效') || text.includes('控制台地址仅支持')) return t(lang, 'errConsoleUrlInvalid');
  if (text.includes('Antigravity 为内置唯一渠道')) return t(lang, 'errAgyBuiltinSingle');
  if (text.includes('自定义渠道不可绑定内置 agy CLI')) return t(lang, 'errCustomCannotBindAgy');
  if (text.includes('尚未发布 GitHub Release')) return t(lang, 'errUpdaterNotPublished');
  if (text.includes('GitHub 仓库格式无效')) return t(lang, 'errUpdaterBadRepo');
  if (text.includes('最多仅支持配置 1 把个人 API Key')) return t(lang, 'errSingleKeyLimit');
  if (text.includes('不支持批量导入多把 Key')) return t(lang, 'errSingleKeyNoBulk');
  if (text.includes('PackyCode 控制台网页地址')) return t(lang, 'packyConsoleUrlErr');
  if (text.includes('日志等级仅支持')) return t(lang, 'errLogLevelInvalid');
  if (text.includes('超出官方技能描述上限') || text.includes('触发词总长度超出')) return t(lang, 'errTriggerDescLimit');
  if (text.includes('触发词') && text.includes('不可删除')) return t(lang, 'errTriggerProtected');
  if (text.includes('不可删除')) return t(lang, 'errBuiltinProviderProtected');
  if (
    text.includes('触发词长度') ||
    text.includes('触发词不能包含') ||
    text.includes('触发词数量已达上限') ||
    (text.includes('最多可配置') && text.includes('触发词')) ||
    text.includes('触发词格式')
  ) {
    return t(lang, 'errTriggerInvalid');
  }
  if (text.includes('日志目录必须为空')) return t(lang, 'errLogDirNotEmpty');
  if (text.includes('SHA-256 校验未通过')) return t(lang, 'errSha256VerificationFailed');
  if (text.includes('更新包体积超出安全上限')) return t(lang, 'errUpdaterSizeLimit');
  if (text.includes('下载更新包失败') || text.includes('下载校验文件失败') || text.includes('下载更新包超时')) {
    return t(lang, 'errUpdaterDownloadFailed');
  }
  if (text.includes('更新包结构不完整')) return t(lang, 'errUpdaterIncomplete');
  if (text.includes('插件标识不匹配')) return t(lang, 'errUpdaterIdMismatch');
  if ((text.includes('更新包版本号') && text.includes('不一致')) || text.includes('更新包版本不匹配')) {
    return t(lang, 'errUpdaterVersionMismatch');
  }
  if (text.includes('备份当前插件目录失败')) return t(lang, 'errUpdaterBackupFailed');
  if (text.includes('数据目录与插件安装目录重叠') || text.includes('dataDir 与 pluginRoot 重叠')) {
    return t(lang, 'errUpdaterDataDirOverlap');
  }
  if (text.includes('插件安装目录当前为只读状态')) return t(lang, 'errUpdaterReadonlyRoot');
  if (text.includes('开始检查并拉取 GitHub 最新版本')) return t(lang, 'updaterLogChecking');
  if (text.includes('正在强制校验 SHA-256 完整性')) return t(lang, 'updaterLogVerifyingSha');
  if (text.includes('SHA-256 校验通过')) return t(lang, 'updaterLogShaPassed');
  if (text.includes('正在解压并校验更新包完整性') || text.includes('正在安全解压并验证插件完整性')) {
    return t(lang, 'updaterLogExtracting');
  }
  if (text.includes('正在原地同步插件文件')) return t(lang, 'updaterLogSyncing');
  if (text.includes('缺少 SHA256SUMS.txt 校验文件')) return t(lang, 'updaterLogMissingSums');
  if (text.includes('未附带预构建包')) return t(lang, 'updaterLogMissingAsset');
  const updSuccessMatch = /^已成功更新至\s*v?([0-9A-Za-z._+-]+)/u.exec(text);
  if (updSuccessMatch) return t(lang, 'updaterLogSucceeded', { ver: updSuccessMatch[1] });
  const mpMatch = /官方 Antigravity Marketplace（([^）]+)）托管/u.exec(text);
  if (mpMatch) return t(lang, 'updaterMarketplaceNotice', { source: mpMatch[1] });
  const upToDateMatch = /^(?:当前)?已是最新版本\s*v?([0-9A-Za-z._+-]+)/u.exec(text);
  if (upToDateMatch) return t(lang, 'errUpdaterUpToDate', { ver: upToDateMatch[1] });
  const newVerDlMatch = /^发现新版本\s*v?([0-9A-Za-z._+-]+)，正在下载\s*([\s\S]*?)\.{0,3}$/u.exec(text);
  if (newVerDlMatch) {
    let assetEnd = newVerDlMatch[2].length;
    while (assetEnd > 0 && newVerDlMatch[2][assetEnd - 1] === '.') assetEnd--;
    const asset = newVerDlMatch[2].slice(0, assetEnd).trim();
    const base = t(lang, 'errUpdaterAvailable', { ver: newVerDlMatch[1] });
    return asset ? `${base} (${asset})` : base;
  }
  const newVerMatch = /^发现新版本\s*v?([0-9A-Za-z._+-]+)/u.exec(text);
  if (newVerMatch) return t(lang, 'errUpdaterAvailable', { ver: newVerMatch[1] });
  if (text.includes('(临时指定)')) {
    return text.replaceAll('(临时指定)', t(lang, 'slotOverrideSuffix'));
  }
  return text;
}
