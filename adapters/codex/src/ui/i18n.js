/**
 * OpenAI Codex i18n wrapper merging shared core 6-language dictionaries with Codex overlay.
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

const i18n = createI18n({
  overlayDicts: {
    zh: zhOverlay,
    en: enOverlay,
    ko: koOverlay,
    ja: jaOverlay,
    ru: ruOverlay,
    la: laOverlay,
  },
  beforeEnglishRules: ({ lang, text, t }) => {
    if (text.includes('Custom providers cannot bind the built-in codex subscription CLI')) {
      return t(lang, 'errCustomCannotBindCodex');
    }
    if (text.includes('Custom providers cannot bind the official Antigravity subscription CLI')) {
      return t(lang, 'errCustomCannotBindAgy');
    }
    if (text.includes('Custom providers cannot bind the official OpenCode subscription CLI')) {
      return t(lang, 'errCustomOpencodeDisallowed');
    }
    if (text.includes('Custom providers cannot bind the official DeepSeek Harness subscription CLI')) {
      return t(lang, 'errCustomCannotBindDsh');
    }
    if (text === 'Not signed in to OpenAI Codex.') {
      return t(lang, 'codexNotSignedIn');
    }
    return undefined;
  },
  afterTranslate: ({ lang, text, t }) => {
    if (text.includes('Codex 为内置唯一渠道')) {
      return t(lang, 'errAgyBuiltinSingle');
    }
    if (text.includes('内置 Codex 渠道不可删除')) {
      return t(lang, 'errBuiltinProviderProtected');
    }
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
