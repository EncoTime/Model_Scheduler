/**
 * Shared client locale parsing & UI language resolution for Model Scheduler.
 *
 * Used by both the MCP server (`src/server/store.mjs`) and the MCP App console
 * (`src/ui/i18n.js` / `src/ui/app.js`) so install-time language detection follows
 * one deterministic rule:
 *   - Match the client's primary language subtag against SUPPORTED_LANGUAGES.
 *   - If the client language is detected but not supported by the plugin (or if
 *     no valid locale can be detected), fall back to English (`en`).
 */

export const SUPPORTED_LANGUAGES = Object.freeze(['zh', 'en', 'ko', 'ja', 'ru', 'la']);
export const DEFAULT_FALLBACK_LANGUAGE = 'en';
export const VALID_LANGUAGE_SET = new Set(SUPPORTED_LANGUAGES);

export const VALID_UI_LANGUAGE_SOURCES = Object.freeze(['pending', 'auto_browser', 'auto', 'user']);
export const VALID_UI_LANGUAGE_SOURCE_SET = new Set(VALID_UI_LANGUAGE_SOURCES);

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

function isPosixCLocale(raw) {
  if (typeof raw !== 'string') return false;
  const base = stripLocaleSuffix(raw).toLowerCase();
  return base === 'c' || base === 'posix';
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
 * Computes the next `{ uiLanguage, uiLanguageSource, lastClientLocale }` transition
 * for an incoming client locale report, or returns `null` when no config write is needed.
 */
export function computeClientLocaleTransition(config, parsedLocale, source = 'host') {
  if (!parsedLocale || !config || typeof config !== 'object') return null;
  const normalizedSource = source === 'host' ? 'host' : 'browser';
  const curSource = VALID_UI_LANGUAGE_SOURCE_SET.has(config.uiLanguageSource)
    ? config.uiLanguageSource
    : 'user';
  const prevTag =
    typeof config.lastClientLocale === 'string' ? parseLocaleTag(config.lastClientLocale)?.canonical || '' : '';
  const incomingTag = parsedLocale.canonical;

  if (curSource === 'pending') {
    return {
      uiLanguage: parsedLocale.resolved,
      uiLanguageSource: normalizedSource === 'host' ? 'auto' : 'auto_browser',
      lastClientLocale: incomingTag,
    };
  }

  if (curSource === 'auto_browser') {
    if (normalizedSource === 'host') {
      return {
        uiLanguage: parsedLocale.resolved,
        uiLanguageSource: 'auto',
        lastClientLocale: incomingTag,
      };
    }
    if (prevTag !== incomingTag) {
      return {
        uiLanguage: parsedLocale.resolved,
        uiLanguageSource: 'auto_browser',
        lastClientLocale: incomingTag,
      };
    }
    return null;
  }

  if (normalizedSource !== 'host') {
    return null;
  }

  if (curSource === 'auto') {
    if (prevTag !== incomingTag) {
      return {
        uiLanguage: parsedLocale.resolved,
        uiLanguageSource: 'auto',
        lastClientLocale: incomingTag,
      };
    }
    return null;
  }

  // curSource === 'user'
  if (!prevTag) {
    return {
      uiLanguage: VALID_LANGUAGE_SET.has(config.uiLanguage) ? config.uiLanguage : DEFAULT_FALLBACK_LANGUAGE,
      uiLanguageSource: 'user',
      lastClientLocale: incomingTag,
    };
  }
  if (prevTag !== incomingTag) {
    return {
      uiLanguage: parsedLocale.resolved,
      uiLanguageSource: 'auto',
      lastClientLocale: incomingTag,
    };
  }
  return null;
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

function safeGetIntlLocale() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || '';
  } catch {
    return '';
  }
}

/**
 * Best-effort server-side initial language detection when creating a brand-new
 * config.json before the Antigravity UI console has connected with hostContext.locale.
 */
export function detectServerInitialLanguage({ env = process.env, intlLocale } = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const directVars = [safeEnv.LC_ALL, safeEnv.LC_MESSAGES, safeEnv.LANG];
  for (const val of directVars) {
    const parsed = parseLocaleTag(val);
    if (parsed) return parsed.resolved;
  }

  if (typeof safeEnv.LANGUAGE === 'string' && safeEnv.LANGUAGE.trim()) {
    for (const part of safeEnv.LANGUAGE.split(':')) {
      const parsed = parseLocaleTag(part);
      if (parsed) return parsed.resolved;
    }
  }

  const hasPosixOverride = directVars.some((val) => isPosixCLocale(val));
  if (!hasPosixOverride) {
    const rawIntl = intlLocale !== undefined ? intlLocale : safeGetIntlLocale();
    const parsedIntl = parseLocaleTag(rawIntl);
    if (parsedIntl) return parsedIntl.resolved;
  }

  return DEFAULT_FALLBACK_LANGUAGE;
}
