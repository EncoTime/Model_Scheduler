/**
 * DeepSeek Harness (DSH) i18n wrapper merging shared core 6-language dicts with DSH overlay
 * and registering DSH-only account/balance/subscription message translations.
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
    if (text.includes('Custom providers cannot bind the built-in dsh CLI')) {
      return t(lang, 'errCustomCannotBindDsh');
    }
    if (text.includes('Custom providers cannot bind the official Antigravity subscription CLI')) {
      return t(lang, 'errCustomCannotBindAgy');
    }
    if (text === 'Not signed in to DeepSeek Harness account.') return t(lang, 'dshNotSignedIn');
    if (text === 'DeepSeek Harness account service is unavailable in this profile.') {
      return t(lang, 'dshServiceUnavailable');
    }
    if (text === 'Failed to read DeepSeek Harness account balance.') {
      return t(lang, 'balanceQueryFailed');
    }
    return undefined;
  },
  afterTranslate: ({ lang, text, t }) => {
    if (text.includes('DeepSeek Harness 为内置唯一渠道')) {
      return t(lang, 'errAgyBuiltinSingle');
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
