/**
 * Data-driven i18n loader for Model_Scheduler console.
 * All translation strings live in JSON config files under `src/ui/locales/`:
 *   - index.json : language registry & localized language-name matrix
 *   - <lang>.json: per-language string dictionary (validated by tests/i18n.test.mjs & build.mjs)
 */

import localeMeta from './locales/index.json' with { type: 'json' };
import en from './locales/en.json' with { type: 'json' };
import ja from './locales/ja.json' with { type: 'json' };
import ko from './locales/ko.json' with { type: 'json' };
import la from './locales/la.json' with { type: 'json' };
import ru from './locales/ru.json' with { type: 'json' };
import zh from './locales/zh.json' with { type: 'json' };

export const SUPPORTED_LANGUAGES = Object.freeze(localeMeta.languages);
export const LOCALIZED_LANGUAGE_NAMES = Object.freeze(localeMeta.localizedNames);
export const VALID_LANGUAGE_SET = new Set(SUPPORTED_LANGUAGES.map((l) => l.id));

export const MESSAGES = Object.freeze({ zh, en, ko, ja, ru, la });

export function getLocalizedLanguageName(currentLang, targetLangId) {
  const table = LOCALIZED_LANGUAGE_NAMES[currentLang] || LOCALIZED_LANGUAGE_NAMES.zh;
  return table?.[targetLangId] || SUPPORTED_LANGUAGES.find((l) => l.id === targetLangId)?.nativeName || targetLangId;
}

export function getHtmlLang(lang) {
  return SUPPORTED_LANGUAGES.find((l) => l.id === lang)?.htmlLang || 'zh-CN';
}

export function t(lang, key, vars = null) {
  const dict = MESSAGES[lang] || MESSAGES.zh;
  let str = dict[key] ?? MESSAGES.zh[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      str = str.replaceAll(`{${k}}`, String(v ?? ''));
    }
  }
  return str;
}

export function formatResetCountdownI18n(lang, iso) {
  if (!iso) return '';
  const diff = Date.parse(iso) - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return t(lang, 'quotaResetSoon');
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
  const w = String(win ?? '').toLowerCase();
  if (w === '5h' || /five\s*hour|5\s*h/u.test(w)) return t(lang, 'win5h');
  if (w === 'weekly' || /week/u.test(w)) return t(lang, 'winWeekly');
  if (w === 'daily' || /day|24h/u.test(w)) return t(lang, 'winDaily');
  return String(win || t(lang, 'winGeneric'));
}

export function formatFailureKindI18n(lang, kind) {
  const map = {
    quota_exhausted: 'failQuotaExhausted',
    rate_limited: 'failRateLimited',
    auth_invalid: 'failAuthInvalid',
    transient_network: 'failTransientNetwork',
    cli_missing: 'failCliMissing',
    client_error: 'failClientError',
    permission_denied: 'failPermissionDenied',
    aborted: 'failAborted',
    skipped: 'failSkipped',
    failed: 'failGeneric',
  };
  const key = map[kind];
  return key ? t(lang, key) : String(kind || '');
}

export function formatCliJobStateI18n(lang, state) {
  const map = {
    running: 'jobRunning',
    succeeded: 'jobSucceeded',
    failed: 'jobFailed',
    idle: 'jobIdle',
  };
  const key = map[state];
  return key ? t(lang, key) : String(state || '');
}

export function translateServerMessage(lang, msg) {
  const text = String(msg ?? '');
  if (lang === 'zh') return text;
  if (text === '配置参数错误') return t(lang, 'errParamInvalid');
  if (text === '低版本插件无法导入高版本插件配置') return t(lang, 'errHigherVersion');
  if (text === '渠道名称不能为空') return t(lang, 'toastEnterProviderName');
  if (text.includes('尚未发布 GitHub Release')) return t(lang, 'errUpdaterNotPublished');
  if (text === '检查更新超时') return t(lang, 'errUpdaterTimeout');
  if (text.includes('GitHub 仓库格式无效')) return t(lang, 'errUpdaterBadRepo');
  if (text.includes('最多仅支持配置 1 把个人 API Key')) return t(lang, 'errSingleKeyLimit');
  if (text.includes('不支持批量导入多把 Key')) return t(lang, 'errSingleKeyNoBulk');
  const dupMatch = /^渠道名称「(.+)」已存在/u.exec(text);
  if (dupMatch) return t(lang, 'duplicateNameErr', { name: dupMatch[1] });
  const mpMatch = /官方 Antigravity Marketplace（([^）]+)）托管更新/u.exec(text);
  if (mpMatch) return t(lang, 'updaterMarketplaceNotice', { source: mpMatch[1] });
  const upToDateMatch = /^已是最新版本\s*v?([0-9A-Za-z.-]+)/u.exec(text);
  if (upToDateMatch) return t(lang, 'errUpdaterUpToDate', { ver: upToDateMatch[1] });
  const newVerMatch = /^发现新版本\s*v?([0-9A-Za-z.-]+)/u.exec(text);
  if (newVerMatch) return t(lang, 'errUpdaterAvailable', { ver: newVerMatch[1] });
  return text;
}
