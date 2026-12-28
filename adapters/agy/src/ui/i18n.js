/**
 * Antigravity (AGY) i18n wrapper merging shared core 6-language dicts with AGY overlay
 * and registering AGY-only updater/rollback/Marketplace message translations.
 */

import {
  DEFAULT_FALLBACK_LANGUAGE,
  HOST_LANGUAGE_PREF,
  LOCALIZED_LANGUAGE_NAMES,
  SUPPORTED_LANGUAGES,
  VALID_LANGUAGE_SET,
  createI18n,
  getHtmlLang,
  getLocalizedLanguageName,
  parseLocaleTag,
  pickFirstValidLocale,
  resolveUiLanguageFromLocale,
} from '#ui/i18n.js';
import enOverlay from './locales-overlay/en.json' with { type: 'json' };
import jaOverlay from './locales-overlay/ja.json' with { type: 'json' };
import koOverlay from './locales-overlay/ko.json' with { type: 'json' };
import laOverlay from './locales-overlay/la.json' with { type: 'json' };
import ruOverlay from './locales-overlay/ru.json' with { type: 'json' };
import zhOverlay from './locales-overlay/zh.json' with { type: 'json' };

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

const i18n = createI18n({
  overlayDicts: {
    zh: zhOverlay,
    en: enOverlay,
    ko: koOverlay,
    ja: jaOverlay,
    ru: ruOverlay,
    la: laOverlay,
  },
  beforeTranslate: ({ lang, text, depth, t, translate }) => {
    const rollbackParsed = parseRollbackFailEnvelope(text);
    if (!rollbackParsed) return undefined;
    const { backupDir, updateErrRaw, rollbackErrRaw } = rollbackParsed;
    const updateErr = !updateErrRaw
      ? '-'
      : depth < 4
        ? translate(lang, updateErrRaw, depth + 1, { fromRollbackInner: true })
        : updateErrRaw;
    const rollbackErr = !rollbackErrRaw
      ? '-'
      : depth < 4
        ? translate(lang, rollbackErrRaw, depth + 1, { fromRollbackInner: true })
        : rollbackErrRaw;
    if (lang === 'zh') {
      return `更新失败且回滚失败（已保留备份目录：${backupDir}）：${updateErr} | 回滚错误：${rollbackErr}`;
    }
    return t(lang, 'updaterLogRollbackFailed', { backupDir, err: updateErr, rollbackErr });
  },
  afterTranslate: ({ lang, text, opts, t }) => {
    if (!opts?.fromRollbackInner && text.includes('更新失败且回滚失败')) {
      return t(lang, 'updaterLogRollbackFailed', { backupDir: '-', err: text, rollbackErr: '-' });
    }
    if (text.includes('Antigravity 为内置唯一渠道')) return t(lang, 'errAgyBuiltinSingle');
    if (text.includes('备份当前插件目录失败')) return t(lang, 'errUpdaterBackupFailed');
    if (text.includes('数据目录与插件安装目录重叠') || text.includes('dataDir 与 pluginRoot 重叠')) {
      return t(lang, 'errUpdaterDataDirOverlap');
    }
    if (text.includes('插件安装目录当前为只读状态')) return t(lang, 'errUpdaterReadonlyRoot');
    if (text.includes('正在解压并校验更新包完整性') || text.includes('正在安全解压并验证插件完整性')) {
      return t(lang, 'updaterLogExtracting');
    }
    if (text.includes('正在原地同步插件文件')) return t(lang, 'updaterLogSyncing');
    const mpMatch = /官方 Antigravity Marketplace（([^）]+)）托管/u.exec(text);
    if (mpMatch) return t(lang, 'updaterMarketplaceNotice', { source: mpMatch[1] });
    return undefined;
  },
});

export {
  DEFAULT_FALLBACK_LANGUAGE,
  HOST_LANGUAGE_PREF,
  LOCALIZED_LANGUAGE_NAMES,
  SUPPORTED_LANGUAGES,
  VALID_LANGUAGE_SET,
  getHtmlLang,
  getLocalizedLanguageName,
  parseLocaleTag,
  pickFirstValidLocale,
  resolveUiLanguageFromLocale,
};

export const {
  MESSAGES,
  t,
  formatResetCountdownI18n,
  formatQuotaWindowI18n,
  formatFailureKindI18n,
  formatCliJobStateI18n,
  translateServerMessage,
} = i18n;
