/**
 * Shared data-driven i18n engine for Model_Scheduler console UI.
 * Loads common 6-language strings from `./locales-core/` and merges
 * platform-specific overlay dicts supplied by adapters via `createI18n(...)`.
 */

import {
  DEFAULT_FALLBACK_LANGUAGE,
  HOST_LANGUAGE_PREF,
  parseLocaleTag,
  pickFirstValidLocale,
  resolveUiLanguageFromLocale,
} from '#core/shared/locale.mjs';
import localeMeta from './locales-core/index.json' with { type: 'json' };
import enCore from './locales-core/en.json' with { type: 'json' };
import jaCore from './locales-core/ja.json' with { type: 'json' };
import koCore from './locales-core/ko.json' with { type: 'json' };
import laCore from './locales-core/la.json' with { type: 'json' };
import ruCore from './locales-core/ru.json' with { type: 'json' };
import zhCore from './locales-core/zh.json' with { type: 'json' };

export {
  DEFAULT_FALLBACK_LANGUAGE,
  HOST_LANGUAGE_PREF,
  parseLocaleTag,
  pickFirstValidLocale,
  resolveUiLanguageFromLocale,
};

export const SUPPORTED_LANGUAGES = Object.freeze(localeMeta.languages);
export const LOCALIZED_LANGUAGE_NAMES = Object.freeze(localeMeta.localizedNames);
export const VALID_LANGUAGE_SET = new Set(SUPPORTED_LANGUAGES.map((l) => l.id));
export const CORE_MESSAGES = Object.freeze({
  zh: zhCore,
  en: enCore,
  ko: koCore,
  ja: jaCore,
  ru: ruCore,
  la: laCore,
});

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

export function createI18n({
  overlayDicts = {},
  beforeTranslate = null,
  afterTranslate = null,
  beforeEnglishRules = null,
} = {}) {
  // Lazily merge per-language dictionaries on first access so boot only builds the active locale.
  const mergedCache = Object.create(null);
  const getDict = (lang) => {
    const id = VALID_LANGUAGE_SET.has(lang) ? lang : DEFAULT_FALLBACK_LANGUAGE;
    if (!mergedCache[id]) {
      mergedCache[id] = Object.freeze({
        ...(CORE_MESSAGES[id] || {}),
        ...(overlayDicts && Object.hasOwn(overlayDicts, id) ? overlayDicts[id] : {}),
      });
    }
    return mergedCache[id];
  };

  function t(lang, key, vars = null) {
    const dict = getDict(lang);
    const raw = Object.hasOwn(dict, key)
      ? dict[key]
      : Object.hasOwn(getDict(DEFAULT_FALLBACK_LANGUAGE), key)
        ? getDict(DEFAULT_FALLBACK_LANGUAGE)[key]
        : Object.hasOwn(getDict('zh'), key)
          ? getDict('zh')[key]
          : key;
    let str = String(raw);
    if (vars && typeof vars === 'object') {
      str = str.replace(/\{([A-Za-z0-9_]+)\}/gu, (match, name) =>
        Object.hasOwn(vars, name) ? String(vars[name] ?? '') : match,
      );
    }
    return str;
  }

  function formatResetCountdownI18n(lang, iso) {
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

  function formatQuotaWindowI18n(lang, win) {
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

  function formatFailureKindI18n(lang, kind) {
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

  function formatCliJobStateI18n(lang, state) {
    const map = {
      running: 'jobRunning',
      succeeded: 'jobSucceeded',
      failed: 'jobFailed',
      idle: 'jobIdle',
    };
    const key = Object.hasOwn(map, state) ? map[state] : undefined;
    return key ? t(lang, key) : String(state || '');
  }

  function translateServerMessage(lang, msg, depth = 0, opts = {}) {
    const text = String(msg ?? '').trim();
    if (!text) return '';
    // Translate wrapper prefixes first so nested error messages retain their context.
    const loggerReconfigMatch = /^Logger reconfiguration failed:\s*([\s\S]*)$/u.exec(text);
    if (loggerReconfigMatch) {
      const inner = loggerReconfigMatch[1].trim();
      const out = t(lang, 'warnLoggerReconfigFailed', {
        err: inner && depth < 4 ? translateServerMessage(lang, inner, depth + 1, opts) : inner,
      }).trim();
      return inner ? out : out.replace(/[:：]\s*$/u, '').trim();
    }
    const postImportLogMatch = /^Post-import log rotation failed:\s*([\s\S]*)$/u.exec(text);
    if (postImportLogMatch) {
      const inner = postImportLogMatch[1].trim();
      const out = t(lang, 'warnPostImportLogRotateFailed', {
        err: inner && depth < 4 ? translateServerMessage(lang, inner, depth + 1, opts) : inner,
      }).trim();
      return inner ? out : out.replace(/[:：]\s*$/u, '').trim();
    }
    const trigSyncFailMatch = /^Trigger synchronization failed:\s*([\s\S]*)$/u.exec(text);
    if (trigSyncFailMatch) {
      const inner = trigSyncFailMatch[1].trim();
      const out = t(lang, 'warnTriggerSyncFailed', {
        err: inner && depth < 4 ? translateServerMessage(lang, inner, depth + 1, opts) : inner,
      }).trim();
      return inner ? out : out.replace(/[:：]\s*$/u, '').trim();
    }

    if (typeof beforeTranslate === 'function') {
      const handled = beforeTranslate({ lang, text, depth, opts, t, translate: translateServerMessage });
      if (handled !== undefined && handled !== null) return handled;
    }

    const updFailMatch = /^(更新失败：|热更新异常：)([\s\S]*)$/u.exec(text);
    if (updFailMatch) {
      const inner = updFailMatch[2].trim();
      const translatedInner = inner && depth < 4 ? translateServerMessage(lang, inner, depth + 1, opts) : inner;
      if (lang === 'zh') return inner ? `${updFailMatch[1]}${translatedInner}` : updFailMatch[1].replace(/[:：]\s*$/u, '');
      const out = t(lang, 'updaterLogFailedPrefix', { err: translatedInner }).trim();
      return inner ? out : out.replace(/[:：]\s*$/u, '').trim();
    }
    const trigSyncWarnMatch = /^提示：更新后同步自定义触发词失败（([^\r\n]*?)），请在[“"]触发词[”"]页重新保存一次。?$/u.exec(text);
    if (trigSyncWarnMatch) {
      const inner = trigSyncWarnMatch[1].trim();
      const translatedInner = inner ? (depth < 4 ? translateServerMessage(lang, inner, depth + 1, opts) : inner) : '-';
      if (lang === 'zh') return `提示：更新后同步自定义触发词失败（${translatedInner}），请在“触发词”页重新保存一次。`;
      return t(lang, 'updaterLogTriggerSyncWarn', { err: translatedInner });
    }
    // Anchored entity & status messages MUST run BEFORE multiline splitting and broad English substring rules.
    const dupMatchEarly = /^渠道名称「([^「]+)」已存在(?:[，,]\s*请使用其他名称)?[。.]?$/u.exec(text);
    if (dupMatchEarly) return lang === 'zh' ? text : t(lang, 'duplicateNameErr', { name: dupMatchEarly[1] });
    if (/^渠道名称「[^\r\n\u2028\u2029]+」已存在[^\r\n\u2028\u2029]*$/u.test(text)) return text;
    if (/^触发词「[^「]+」已存在[。.]?$/u.test(text)) return lang === 'zh' ? text : t(lang, 'errTriggerExists');
    if (/^(?:默认)?触发词「[^「]+」不可删除[。.]?$/u.test(text)) return lang === 'zh' ? text : t(lang, 'errTriggerProtected');
    if (/^内置(?:渠道)?「[^「]+」不可删除[。.]?$/u.test(text)) return lang === 'zh' ? text : t(lang, 'errBuiltinProviderProtected');
    const keyDupEnMatch =
      !/\)\.?[^\S\r\n\u2028\u2029]*(?:\r?\n|[\r\u2028\u2029])/u.test(text) &&
      /^This API Key already exists \(([\s\S]+)\)\.?$/u.exec(text);
    if (keyDupEnMatch) return t(lang, 'errKeyDuplicate', { label: keyDupEnMatch[1] });
    if (/^No active run(?:\s+with id [^\r\n\u2028\u2029]+)?\.?$/u.test(text)) return t(lang, 'toastNoActiveRun');
    const httpMatchEarly = /^GitHub API 返回 HTTP ([^\r\n\u2028\u2029]+)$/u.exec(text);
    if (httpMatchEarly) return lang === 'zh' ? text : `GitHub API HTTP ${httpMatchEarly[1]}`;

    // Translate multiline messages line-by-line BEFORE broad substring rules & zh early return.
    if (/[\r\n\u2028\u2029]/u.test(text)) {
      return text
        .split(/(\r\n|[\r\n\u2028\u2029])/u)
        .map((part) =>
          /^(?:\r\n|[\r\n\u2028\u2029])$/u.test(part) || !part.trim()
            ? part
            : depth < 4
              ? translateServerMessage(lang, part, depth + 1, opts)
              : part,
        )
        .join('');
    }

    if (typeof beforeEnglishRules === 'function') {
      const handled = beforeEnglishRules({ lang, text, depth, opts, t, translate: translateServerMessage });
      if (handled !== undefined && handled !== null) return handled;
    }

    // Localize English-origin server errors before any zh early return
    if (text.includes('Another update is already running') || text.includes('另一个更新任务正在进行中')) {
      return t(lang, 'errUpdaterLockBusy');
    }
    if (/Custom providers cannot bind the (?:built-in|official) opencode/iu.test(text)) {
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
    const subDupMatch = /^(.+) is a single official subscription channel and cannot be added more than once\.?$/u.exec(text);
    if (subDupMatch) {
      return t(lang, 'errSubChannelDuplicate', { name: subDupMatch[1] });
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
    if (text === 'Runtime creation cancelled.') return t(lang, 'toastColabCreateCancelled');
    const kwConflictMatch = /^Colab preset keyword conflict: "([^"]+)" is used by both "([^"]+)" and "([^"]+)"\.$/u.exec(text);
    if (kwConflictMatch) {
      return t(lang, 'errColabKwConflict', { kw: kwConflictMatch[1], a: kwConflictMatch[2], b: kwConflictMatch[3] });
    }
    const kwOverlapMatch = /^Colab preset keyword overlap: "([^"]+)" \(([^)]+)\) conflicts with "([^"]+)" \(([^)]+)\)\.$/u.exec(text);
    if (kwOverlapMatch) {
      return t(lang, 'errColabKwOverlap', { kwA: kwOverlapMatch[1], a: kwOverlapMatch[2], kwB: kwOverlapMatch[3], b: kwOverlapMatch[4] });
    }
    const scnKwConflictMatch = /^Scenario preset keyword conflict: "([^"]+)" is used by both "([^"]+)" and "([^"]+)"\.$/u.exec(text);
    if (scnKwConflictMatch) {
      return t(lang, 'errColabKwConflict', { kw: scnKwConflictMatch[1], a: scnKwConflictMatch[2], b: scnKwConflictMatch[3] });
    }
    const scnKwOverlapMatch = /^Scenario preset keyword overlap: "([^"]+)" \(([^)]+)\) conflicts with "([^"]+)" \(([^)]+)\)\.$/u.exec(text);
    if (scnKwOverlapMatch) {
      return t(lang, 'errColabKwOverlap', { kwA: scnKwOverlapMatch[1], a: scnKwOverlapMatch[2], kwB: scnKwOverlapMatch[3], b: scnKwOverlapMatch[4] });
    }
    if (/^At most \d+ scenario presets are supported\.$/u.test(text)) {
      return t(lang, 'errScenarioMaxPresets');
    }
    if (/^Duplicate scenario preset ID:/u.test(text)) {
      return t(lang, 'errScenarioDuplicateId');
    }
    if (text === 'Scenario preset requires a name and at least one keyword or intent description.') {
      return t(lang, 'errScenarioImportInvalid');
    }
    if (text === 'Scenario preset not found.') {
      return t(lang, 'errParamInvalid');
    }
    const dupIdMatch = /^Duplicate preset ID in import JSON: "([^"]+)"\.$/u.exec(text);
    if (dupIdMatch) {
      return t(lang, 'errColabDupPresetId', { id: dupIdMatch[1] });
    }
    if (text === 'No GitHub release published yet.') return t(lang, 'errUpdaterNotPublished');
    const enUpToDate = /^Up to date \(v?([0-9A-Za-z._+-]+)\)\.?$/u.exec(text);
    if (enUpToDate) return t(lang, 'errUpdaterUpToDate', { ver: enUpToDate[1] });
    const enNewVer = /^New version v?([0-9A-Za-z._+-]+) available\b/u.exec(text);
    if (enNewVer) return t(lang, 'errUpdaterAvailable', { ver: enNewVer[1] });
    const enHttp = /^HTTP (\d+) while checking /u.exec(text);
    if (enHttp) return lang === 'zh' ? `GitHub API 返回 HTTP ${enHttp[1]}` : `GitHub API HTTP ${enHttp[1]}`;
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
    if (typeof afterTranslate === 'function') {
      const handled = afterTranslate({ lang, text, depth, opts, t, translate: translateServerMessage });
      if (handled !== undefined && handled !== null) return handled;
    }
    if (text.includes('当前有任务运行中，暂不可修改相关配置')) return t(lang, 'errConfigLockedWhileRunning');
    if (text.includes('渠道名称不能超过')) return t(lang, 'errProviderNameTooLong');
    if (text.includes('Base URL 格式无效')) return t(lang, 'errBaseUrlInvalid');
    if (text.includes('控制台地址格式无效') || text.includes('控制台地址仅支持')) return t(lang, 'errConsoleUrlInvalid');
    if (text.includes('自定义渠道不可绑定内置 agy CLI')) return t(lang, 'errCustomCannotBindAgy');
    if (text.includes('尚未发布 GitHub Release')) return t(lang, 'errUpdaterNotPublished');
    if (text.includes('GitHub 仓库格式无效')) return t(lang, 'errUpdaterBadRepo');
    if (text.includes('最多仅支持配置 1 把个人 API Key')) return t(lang, 'errSingleKeyLimit');
    if (text.includes('不支持批量导入多把 Key')) return t(lang, 'errSingleKeyNoBulk');
    if (text.includes('PackyCode 控制台网页地址')) return t(lang, 'packyConsoleUrlErr');
    if (text.includes('日志等级仅支持')) return t(lang, 'errLogLevelInvalid');
    if (text.includes('超出官方技能描述上限') || text.includes('触发词总长度超出')) return t(lang, 'errTriggerDescLimit');
    if (text.includes('触发词') && text.includes('不可删除')) return t(lang, 'errTriggerProtected');
    if (text.includes('提示词不能包含密钥片段')) return t(lang, 'errStagePromptSecret');
    if (text.includes('单个阶段提示词长度不能超过')) return t(lang, 'errStagePromptTooLong');
    if (text.includes('提示词包含非法字符')) return t(lang, 'errParamInvalid');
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
    if (text.includes('开始检查并拉取 GitHub 最新版本')) return t(lang, 'updaterLogChecking');
    if (text.includes('正在强制校验 SHA-256 完整性')) return t(lang, 'updaterLogVerifyingSha');
    if (text.includes('SHA-256 校验通过')) return t(lang, 'updaterLogShaPassed');
    if (text.includes('缺少 SHA256SUMS.txt 校验文件')) return t(lang, 'updaterLogMissingSums');
    if (text.includes('未附带预构建包')) return t(lang, 'updaterLogMissingAsset');
    const updSuccessMatch = /^已成功更新至\s*v?([0-9A-Za-z._+-]+)/u.exec(text);
    if (updSuccessMatch) return t(lang, 'updaterLogSucceeded', { ver: updSuccessMatch[1] });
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

  const MESSAGES = {};
  for (const l of SUPPORTED_LANGUAGES) {
    const id = l.id;
    Object.defineProperty(MESSAGES, id, {
      enumerable: true,
      get: () => getDict(id),
    });
  }
  Object.freeze(MESSAGES);

  return {
    MESSAGES,
    t,
    formatResetCountdownI18n,
    formatQuotaWindowI18n,
    formatFailureKindI18n,
    formatCliJobStateI18n,
    translateServerMessage,
  };
}
