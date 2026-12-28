/**
 * Shared client locale parsing & UI language resolution for Model Scheduler.
 *
 * Used by both the MCP server (`src/server/store.mjs`) and the MCP App console
 * (`src/ui/i18n.js` / `src/ui/app.js`):
 *   - `HOST_LANGUAGE_PREF` (`'host'`) follows the Antigravity client language live.
 *   - Primary language subtags are matched against SUPPORTED_LANGUAGES.
 *   - Unsupported valid client locales or undetectable locales fall back to English (`'en'`).
 */

export const SUPPORTED_LANGUAGES = Object.freeze(['zh', 'en', 'ko', 'ja', 'ru', 'la']);
export const HOST_LANGUAGE_PREF = 'host';
export const DEFAULT_FALLBACK_LANGUAGE = 'en';
export const VALID_LANGUAGE_SET = new Set(SUPPORTED_LANGUAGES);
export const VALID_UI_LANGUAGE_PREFS = Object.freeze([HOST_LANGUAGE_PREF, ...SUPPORTED_LANGUAGES]);
export const VALID_LANGUAGE_PREF_SET = new Set(VALID_UI_LANGUAGE_PREFS);

const LANGUAGE_ALIASES = Object.freeze({
  zh: 'zh',
  zho: 'zh',
  chi: 'zh',
  cmn: 'zh',
  yue: 'zh',
  wuu: 'zh',
  en: 'en',
  eng: 'en',
  ko: 'ko',
  kor: 'ko',
  ja: 'ja',
  jpn: 'ja',
  ru: 'ru',
  rus: 'ru',
  la: 'la',
  lat: 'la',
});

const IGNORED_LOCALE_TOKENS = new Set(['c', 'posix', 'und']);

function stripLocaleSuffix(raw) {
  return String(raw ?? '').trim().split(/[.@]/u)[0].trim();
}

/**
 * Parses a BCP 47 or POSIX locale tag (e.g. "zh-CN", "ja_JP.UTF-8", "fr-FR").
 * Returns `null` when empty, invalid, or a POSIX placeholder ("C", "POSIX", "und").
 * Otherwise returns `{ raw, canonical, primary, matched, resolved }`:
 *   - `canonical`: lowercase hyphen-delimited tag without POSIX encoding suffix (e.g. "zh-cn").
 *   - `matched`: one of SUPPORTED_LANGUAGES, or `null` if the plugin lacks this language.
 *   - `resolved`: `matched` if supported, otherwise `'en'`.
 */
export function parseLocaleTag(rawLocale) {
  if (typeof rawLocale !== 'string') return null;
  const trimmed = rawLocale.trim();
  if (!trimmed) return null;

  const base = stripLocaleSuffix(trimmed);
  if (!base) return null;

  const normalized = base.replace(/_/gu, '-').toLowerCase();
  if (IGNORED_LOCALE_TOKENS.has(normalized)) return null;

  const segments = normalized.split('-').filter(Boolean);
  if (segments.length === 0) return null;

  const primary = segments[0];
  if (!/^[a-z]{2,3}$/u.test(primary) || IGNORED_LOCALE_TOKENS.has(primary)) {
    return null;
  }
  if (segments.some((seg) => !/^[a-z0-9]{1,8}$/u.test(seg))) {
    return null;
  }

  const canonical = segments.join('-');
  const mapped = Object.hasOwn(LANGUAGE_ALIASES, primary) ? LANGUAGE_ALIASES[primary] : null;
  const matched = mapped && VALID_LANGUAGE_SET.has(mapped) ? mapped : null;
  return {
    raw: trimmed,
    canonical,
    primary,
    matched,
    resolved: matched || DEFAULT_FALLBACK_LANGUAGE,
  };
}

/**
 * Resolves a single locale tag to a supported plugin language ID.
 * Unsupported valid locales always resolve to English (`en`); empty/invalid tags
 * use `fallback` (default `'en'`).
 */
export function resolveUiLanguageFromLocale(rawLocale, fallback = DEFAULT_FALLBACK_LANGUAGE) {
  const parsed = parseLocaleTag(rawLocale);
  if (parsed) return parsed.resolved;
  return VALID_LANGUAGE_SET.has(fallback) ? fallback : DEFAULT_FALLBACK_LANGUAGE;
}

/**
 * Picks the first valid locale tag from an ordered list of candidates (e.g.
 * `[hostContext.locale, navigator.language, ...navigator.languages]`).
 * Returns `''` if none is valid.
 */
export function pickFirstValidLocale(...candidates) {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        const parsed = parseLocaleTag(item);
        if (parsed) return parsed.raw;
      }
      continue;
    }
    const parsed = parseLocaleTag(candidate);
    if (parsed) return parsed.raw;
  }
  return '';
}
