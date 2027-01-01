/**
 * Secret masking and streaming delta redaction for Model_Scheduler.
 * Protects credentials even when fragmented across consecutive stdout/stderr chunks.
 */

const GENERIC_PATTERNS = [
  {
    regex: /((?:https?|wss?|ftp|socks5h?):\/\/[^/\s:?#@"'<>]*:)[^/\s?#@"'<>]+(@)/giu,
    replacement: '$1[redacted]$2',
  },
  {
    regex: /(authorization(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?(?:(?:bearer|basic|token)\s+(?:\\?["']\s*)?)?(?:oc_sk_)?)[A-Za-z0-9._~+/=%-]{8,}/giu,
    replacement: '$1[redacted]',
  },
  { regex: /(\bBearer\s+(?:\\?["']\s*)?)[A-Za-z0-9._~+/=%-]{8,}/giu, replacement: '$1[redacted]' },
  { regex: /(x-api-key(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?)[A-Za-z0-9._~+/=%-]{8,}/giu, replacement: '$1[redacted]' },
  { regex: /(x-goog-api-key(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?)[A-Za-z0-9._~+/=%-]{8,}/giu, replacement: '$1[redacted]' },
  {
    regex: /((?:api[_-]?key|apikey)(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?)[A-Za-z0-9._~+/=%-]{8,}/giu,
    replacement: '$1[redacted]',
  },
  {
    regex: /((?:(?:OPENAI|DEEPSEEK|ANTHROPIC|CODEX|OPENCODE|GEMINI|GOOGLE)_(?:API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN|ANTIGRAVITY_CSRF_TOKEN)(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?)(?:(?!\\["'])[^\s"']){6,}/giu,
    replacement: '$1[redacted]',
  },
  { regex: /(?<![A-Za-z0-9_])sk-(?:proj-|ant-|or-|live-|test-)?[A-Za-z0-9_-]{8,}/gu, replacement: 'sk-[redacted]' },
  { regex: /(?<![A-Za-z0-9_])oc_sk_[A-Za-z0-9_-]{8,}/gu, replacement: 'oc_sk_[redacted]' },
  { regex: /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{30,}/gu, replacement: 'AIza[redacted]' },
  { regex: /(?<![A-Za-z0-9_])ya29\.[0-9A-Za-z._-]{20,}/gu, replacement: 'ya29.[redacted]' },
  { regex: /([?&]upload_id=)[A-Za-z0-9._~+/=%-]{16,}/giu, replacement: '$1[redacted]' },
  { regex: /(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{20,}/gu, replacement: 'hf_[redacted]' },
  { regex: /(?<![A-Za-z0-9_])xai-[A-Za-z0-9_-]{20,}/gu, replacement: 'xai-[redacted]' },
  { regex: /(?<![A-Za-z0-9_])ghp_[A-Za-z0-9]{20,}/gu, replacement: 'ghp_[redacted]' },
  { regex: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/gu, replacement: 'github_pat_[redacted]' },
];

const URL_SCHEME_PREFIXES = ['https://', 'http://', 'wss://', 'ws://', 'ftp://', 'socks5://', 'socks5h://'];

// Partial / complete generic secret prefixes that must hold back across streaming chunks.
const GENERIC_HOLD_PREFIXES = [
  'sk-',
  'oc_sk_',
  'ya29.',
  '?upload_id=',
  '&upload_id=',
  'Bearer ',
  'Bearer\t',
  'Bearer\n',
  'Bearer\r',
  'Bearer\v',
  'Bearer\f',
  'Bearer\u00a0',
  'Bearer\u1680',
  'Bearer\u2000',
  'Bearer\u2001',
  'Bearer\u2002',
  'Bearer\u2003',
  'Bearer\u2004',
  'Bearer\u2005',
  'Bearer\u2006',
  'Bearer\u2007',
  'Bearer\u2008',
  'Bearer\u2009',
  'Bearer\u200a',
  'Bearer\u2028',
  'Bearer\u2029',
  'Bearer\u202f',
  'Bearer\u205f',
  'Bearer\u3000',
  'Bearer\ufeff',
  'AIza',
  'hf_',
  'xai-',
  'ghp_',
  'github_pat_',
  'x-api-key',
  'x-goog-api-key',
  'api_key',
  'apikey',
  'api-key',
  'authorization',
  'OPENAI_API_KEY',
  'OPENAI_AUTH_TOKEN',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CODEX_API_KEY',
  'CODEX_AUTH_TOKEN',
  'OPENCODE_API_KEY',
  'OPENCODE_AUTH_TOKEN',
  'GEMINI_API_KEY',
  'GEMINI_AUTH_TOKEN',
  'GOOGLE_API_KEY',
  'GOOGLE_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTIGRAVITY_CSRF_TOKEN',
];

// Prefixes that require a key-value separator (`:` or `=`, optionally quoted as in JSON)
// before the secret token begins.
const KEY_VALUE_HOLD_PREFIXES = new Set([
  'x-api-key',
  'x-goog-api-key',
  'api_key',
  'apikey',
  'api-key',
  'authorization',
]);

// Environment variable secret prefixes (match optional whitespace around `=`, optional quotes,
// and non-whitespace/non-quote values including special characters like `!@#$:`).
const ENV_KV_HOLD_PREFIXES = new Set([
  'openai_api_key',
  'openai_auth_token',
  'deepseek_api_key',
  'deepseek_auth_token',
  'anthropic_api_key',
  'anthropic_auth_token',
  'codex_api_key',
  'codex_auth_token',
  'opencode_api_key',
  'opencode_auth_token',
  'gemini_api_key',
  'gemini_auth_token',
  'google_api_key',
  'google_auth_token',
  'claude_code_oauth_token',
  'antigravity_csrf_token',
]);

const BOUNDARY_HOLD_PREFIXES = new Set(['sk-', 'oc_sk_', 'aiza', 'ya29.', 'hf_', 'xai-', 'ghp_', 'github_pat_']);
const STRICT_ALNUM_PREFIXES = new Set(['hf_', 'ghp_']);
const URL_AUTHORITY_RE = /^[^/\s?#@"'<>]*$/u;
const URL_USERINFO_LEAD_RE = /^[^/\s?#@"'<>]+/u;
const URL_SCHEME_TAIL_RE = /(?:https?|wss?|ftp|socks5h?):$/iu;
const URL_SCHEME_SLASH_TAIL_RE = /(?:https?|wss?|ftp|socks5h?):\/$/iu;
const BOUNDARY_VALUE_RE = /^[A-Za-z0-9_-]*$/u;
const BOUNDARY_ALNUM_RE = /^[A-Za-z0-9]*$/u;
const BOUNDARY_WORD_RE = /^[A-Za-z0-9_]*$/u;
const BOUNDARY_DOT_RE = /^[A-Za-z0-9._-]*$/u;
const BOUNDARY_TOKEN_LEAD_RE = /^[A-Za-z0-9_-]+/u;
const BOUNDARY_WORD_LEAD_RE = /^[A-Za-z0-9_]+/u;
const BOUNDARY_ALNUM_LEAD_RE = /^[A-Za-z0-9]+/u;
const BOUNDARY_DOT_LEAD_RE = /^[A-Za-z0-9._-]+/u;
const boundaryOverflowModeFor = (lowerPrefix) =>
  STRICT_ALNUM_PREFIXES.has(lowerPrefix)
    ? 'boundary_alnum'
    : lowerPrefix === 'github_pat_'
      ? 'boundary_word'
      : lowerPrefix === 'ya29.'
        ? 'boundary_dot'
        : 'boundary_token';

const MAX_GENERIC_HOLD = 512;
const GENERIC_TAIL_WINDOW = MAX_GENERIC_HOLD * 2;
const GENERIC_TOKEN_RE = /^[A-Za-z0-9._~+/=%-]+$/u;
const GENERIC_TOKEN_LEAD_RE = /^[A-Za-z0-9._~+/=%-]+/u;
const ENV_VALUE_RE = /^(?:(?!\\["'])[^\s"'])+$/u;
const ENV_VALUE_LEAD_RE = /^(?:(?!\\["'])[^\s"'])+/u;

const GENERIC_HOLD_PREFIX_SPECS = GENERIC_HOLD_PREFIXES.map((prefix) => {
  const lower = prefix.toLowerCase();
  return {
    prefix,
    lower,
    isKv: KEY_VALUE_HOLD_PREFIXES.has(lower),
    isEnvKv: ENV_KV_HOLD_PREFIXES.has(lower),
    requiresLeftBoundary: BOUNDARY_HOLD_PREFIXES.has(lower),
  };
});

function computeVariantTailHold(raw, variants) {
  let hold = 0;
  const rawLen = raw.length;
  for (const secret of variants) {
    const maxLen = Math.min(rawLen, secret.length - 1);
    if (maxLen <= hold) continue;
    for (let len = maxLen; len > hold; len--) {
      const start = rawLen - len;
      let match = true;
      for (let i = 0; i < len; i++) {
        if (raw.charCodeAt(start + i) !== secret.charCodeAt(i)) {
          match = false;
          break;
        }
      }
      if (match) {
        hold = len;
        break;
      }
    }
  }
  return hold;
}

function maskSlashVariantsForUrlHold(str, slashVariants) {
  if (!str || !slashVariants || slashVariants.length === 0) return str;
  const lastSlash = str.lastIndexOf('/');
  if (lastSlash === -1) return str;
  const tailAfterLastSlash = str.length - lastSlash;
  let chars = null;
  for (const v of slashVariants) {
    if (!v) continue;
    let idx = str.indexOf(v);
    while (idx !== -1) {
      if (!chars) chars = str.split('');
      const keepTrailingSlash =
        URL_SCHEME_SLASH_TAIL_RE.test(v) &&
        (idx + v.length === str.length || str[idx + v.length] === '/');
      const maskEnd = keepTrailingSlash ? idx + v.length - 1 : idx + v.length;
      for (let k = idx; k < maskEnd; k++) {
        if (chars[k] === '/') chars[k] = '.';
      }
      idx = str.indexOf(v, idx + 1);
    }
    let sPos = v.lastIndexOf('/');
    while (sPos !== -1) {
      const len = sPos + tailAfterLastSlash;
      if (len > 0 && len < v.length && len <= str.length && str.endsWith(v.slice(0, len))) {
        if (!chars) chars = str.split('');
        const start = str.length - len;
        const maskEnd = URL_SCHEME_SLASH_TAIL_RE.test(v.slice(0, len)) ? str.length - 1 : str.length;
        for (let k = start; k < maskEnd; k++) {
          if (chars[k] === '/') chars[k] = '.';
        }
        break;
      }
      sPos = sPos > 0 ? v.lastIndexOf('/', sPos - 1) : -1;
    }
  }
  return chars ? chars.join('') : str;
}

function computeGenericTailHold(raw, { skipUrlAuthority = false, prevCharBeforeRaw = '', slashVariants = [] } = {}) {
  if (!raw) return { hold: 0, overflowStart: -1, overflowMode: 'token', overflowValueStart: -1 };
  const rawLen = raw.length;
  const windowStart = Math.max(0, rawLen - GENERIC_TAIL_WINDOW);
  const OVERLAP_LEN = 48;
  const searchStart = Math.max(0, windowStart - OVERLAP_LEN);
  const searchTail = searchStart > 0 ? raw.slice(searchStart) : raw;
  const searchLower = searchTail.toLowerCase();
  const searchLen = searchTail.length;
  const tail = windowStart > 0 ? raw.slice(windowStart) : raw;
  let hold = 0;
  let overflowStart = -1;
  let overflowMode = 'token';
  let overflowValueStart = -1;

  // (a) Partial known generic prefix or URL scheme at the tail (e.g. "s", "sk", "Bear", "api_ke", "htt").
  for (const spec of GENERIC_HOLD_PREFIX_SPECS) {
    const pl = spec.lower;
    const maxLen = Math.min(searchLen, pl.length - 1);
    if (maxLen <= hold) continue;
    for (let len = maxLen; len > hold; len--) {
      if (searchLower.endsWith(pl.slice(0, len))) {
        if (spec.requiresLeftBoundary || pl.startsWith('bearer')) {
          const startIdx = searchLen - len;
          const prevChar =
            startIdx > 0 ? searchTail[startIdx - 1] : searchStart > 0 ? raw[searchStart - 1] : prevCharBeforeRaw;
          if (prevChar && /[A-Za-z0-9_]/u.test(prevChar)) continue;
        }
        hold = len;
        break;
      }
    }
  }
  for (const scheme of URL_SCHEME_PREFIXES) {
    const maxLen = Math.min(searchLen, scheme.length - 1);
    if (maxLen <= hold) continue;
    for (let len = maxLen; len > hold; len--) {
      if (searchLower.endsWith(scheme.slice(0, len))) {
        hold = len;
        break;
      }
    }
  }

  // (a2) Open URL authority segment (`scheme://...` without `/`, `?`, `#`, `@`, whitespace yet)
  const scanUrlSchemes = (targetTail, targetLower) => {
    const targetLen = targetTail.length;
    for (const scheme of URL_SCHEME_PREFIXES) {
      const idx = targetLower.lastIndexOf(scheme);
      if (idx === -1) continue;
      const rest = targetTail.slice(idx + scheme.length);
      if (URL_AUTHORITY_RE.test(rest)) {
        const span = targetLen - idx;
        if (span > MAX_GENERIC_HOLD) {
          if (overflowStart === -1 || idx < overflowStart) {
            overflowStart = idx;
            const relColon = rest.indexOf(':');
            if (relColon === -1) {
              overflowMode = 'url_authority_pre_colon';
              overflowValueStart = targetLen;
            } else {
              const colonIdx = idx + scheme.length + relColon;
              const afterColon = rest.slice(relColon + 1);
              if (/^\d{0,5}$/u.test(afterColon)) {
                overflowMode = 'url_port_or_userinfo';
                overflowValueStart = colonIdx;
              } else {
                overflowMode = 'url_userinfo';
                overflowValueStart = colonIdx + 1;
              }
            }
          }
        } else if (span > hold) {
          hold = span;
        }
      } else if (
        rest.endsWith('/') &&
        URL_AUTHORITY_RE.test(rest.slice(0, -1)) &&
        URL_SCHEME_TAIL_RE.test(rest.slice(0, -1))
      ) {
        const span = targetLen - idx;
        const bodyBeforeSlash = rest.slice(0, -1);
        if (span > MAX_GENERIC_HOLD) {
          const relColon = bodyBeforeSlash.indexOf(':');
          if (overflowStart === -1 || idx < overflowStart) {
            if (relColon !== -1 && relColon < bodyBeforeSlash.length - 1) {
              overflowStart = idx;
              overflowMode = 'url_userinfo_slash';
              overflowValueStart = idx + scheme.length + relColon + 1;
            } else {
              overflowStart = idx;
              overflowMode = 'url_authority_pre_colon';
              overflowValueStart = targetLen;
            }
          }
        } else if (span > hold) {
          hold = span;
        }
      }
    }
  };
  if (!skipUrlAuthority) {
    scanUrlSchemes(searchTail, searchLower);
    if (slashVariants.length > 0) {
      const urlSearchTail = maskSlashVariantsForUrlHold(searchTail, slashVariants);
      if (urlSearchTail !== searchTail) {
        scanUrlSchemes(urlSearchTail, urlSearchTail.toLowerCase());
      }
    }
  }

  const localBeforeSep = (sepIdx) => {
    let end = sepIdx;
    while (end > 0 && /\s/u.test(raw[end - 1])) end--;
    if (end > 0 && (raw[end - 1] === '"' || raw[end - 1] === "'")) {
      end--;
      if (end > 0 && raw[end - 1] === '\\') end--;
    }
    return raw.slice(Math.max(0, end - 48), end).toLowerCase();
  };
  const findKvSpecBeforeSep = (sepIdx, { envOnly = false } = {}) => {
    const beforeSep = localBeforeSep(sepIdx);
    for (const spec of GENERIC_HOLD_PREFIX_SPECS) {
      if (envOnly ? !spec.isEnvKv : !spec.isKv && !spec.isEnvKv) continue;
      if (!beforeSep.endsWith(spec.lower)) continue;
      const prevIdx = beforeSep.length - spec.lower.length - 1;
      if (prevIdx >= 0 && /[A-Za-z0-9_]/u.test(beforeSep[prevIdx])) continue;
      return spec;
    }
    return null;
  };
  const findBareSchemeBeforeWs = (wsStart) => {
    let end = wsStart;
    while (end > 0 && /\s/u.test(raw[end - 1])) end--;
    const beforeWs = raw.slice(Math.max(0, end - 48), end).toLowerCase();
    for (const spec of GENERIC_HOLD_PREFIX_SPECS) {
      const pl = spec.lower;
      if (!pl.endsWith(' ') && !pl.endsWith('\t')) continue;
      const scheme = pl.trim();
      if (!beforeWs.endsWith(scheme)) continue;
      const schemeStart = end - scheme.length;
      const leftCh = schemeStart > 0 ? raw[schemeStart - 1] : prevCharBeforeRaw;
      if (leftCh && /[A-Za-z0-9_]/u.test(leftCh)) continue;
      return { spec, scheme };
    }
    return null;
  };
  const keyStartBeforeSep = (sepIdx, lowerLen) => {
    let kStart = sepIdx;
    while (kStart > 0 && /\s/u.test(raw[kStart - 1])) kStart--;
    if (kStart > 0 && (raw[kStart - 1] === '"' || raw[kStart - 1] === "'")) {
      kStart--;
      if (kStart > 0 && raw[kStart - 1] === '\\') kStart--;
    }
    return Math.max(0, kStart - lowerLen);
  };

  // (b) Complete generic prefix followed by a token continuing to the end of this chunk.
  for (const spec of GENERIC_HOLD_PREFIX_SPECS) {
    const pl = spec.lower;
    const isKv = spec.isKv;
    let idx = searchLower.lastIndexOf(pl);
    while (idx !== -1) {
      if (spec.requiresLeftBoundary || pl.startsWith('bearer')) {
        const prevChar = idx > 0 ? searchTail[idx - 1] : searchStart > 0 ? raw[searchStart - 1] : prevCharBeforeRaw;
        if (prevChar && /[A-Za-z0-9_]/u.test(prevChar)) {
          idx = idx > 0 ? searchLower.lastIndexOf(pl, idx - 1) : -1;
          continue;
        }
      }
      const span = searchLen - idx;
      const rest = searchTail.slice(idx + pl.length);
      let matched = false;
      let localOverflowMode = spec.isEnvKv ? 'env' : 'token';
      let localValueStart = idx;
      if (spec.isEnvKv) {
        const envGap = /^(?:\\(?:["']|$)|["'])?\s*(?:[:=]\s*(?:(?:\\(?:["']|$)|["'])\s*)?(?:(?:bearer|basic|token)\s+(?:(?:\\(?:["']|$)|["'])\s*)?)?)?/iu.exec(rest);
        const gapLen = envGap ? envGap[0].length : 0;
        const afterGap = rest.slice(gapLen);
        const hasSep = /[:=]/u.test(envGap ? envGap[0] : '');
        if (!hasSep) {
          matched = afterGap.length === 0;
          localOverflowMode = 'pre_sep_env';
          localValueStart = searchLen;
        } else {
          matched = afterGap.length === 0 || ENV_VALUE_RE.test(afterGap);
          localOverflowMode = afterGap.length === 0 ? 'ws_then_env' : 'env';
          localValueStart = idx + pl.length + gapLen;
        }
      } else if (isKv) {
        // Match optional closing quote (including split JSON-escaped `\`), separator, opening quote,
        // optional leading whitespace, optional auth scheme (`bearer`/`basic`/`token`), and secret token.
        const kvGap =
          /^(?:\\(?:["']|$)|["'])?\s*(?:[:=]\s*(?:(?:\\(?:["']|$)|["'])\s*)?(?:(?:bearer|basic|token)\s+(?:(?:\\(?:["']|$)|["'])\s*)?)?)?/iu.exec(rest);
        const gapStr = kvGap ? kvGap[0] : '';
        const afterGap = rest.slice(gapStr.length);
        const hasSep = /[:=]/u.test(gapStr);
        const hasAuthScheme = /(?:bearer|basic|token)\s+(?:(?:\\(?:["']|$)|["'])\s*)?$/iu.test(gapStr);
        localValueStart = idx + pl.length + gapStr.length;
        if (!hasSep) {
          matched = afterGap.length === 0;
          localOverflowMode = pl === 'authorization' ? 'pre_sep_auth' : 'pre_sep_kv';
          localValueStart = searchLen;
        } else {
          matched = afterGap.length === 0 || GENERIC_TOKEN_RE.test(afterGap);
          if (
            pl === 'authorization' &&
            !hasAuthScheme &&
            (afterGap.length === 0 ||
              /^(?:b(?:e(?:a(?:r(?:e(?:r)?)?)?)?|a(?:s(?:i(?:c)?)?)?)?|t(?:o(?:k(?:e(?:n)?)?)?)?)$/iu.test(afterGap))
          ) {
            localOverflowMode = 'ws_then_auth';
          } else {
            localOverflowMode = afterGap.length === 0 ? 'ws_then_token' : 'token';
          }
        }
      } else if (spec.requiresLeftBoundary) {
        const re = STRICT_ALNUM_PREFIXES.has(pl)
          ? BOUNDARY_ALNUM_RE
          : pl === 'github_pat_'
            ? BOUNDARY_WORD_RE
            : pl === 'ya29.'
              ? BOUNDARY_DOT_RE
              : BOUNDARY_VALUE_RE;
        matched = re.test(rest);
        localOverflowMode = boundaryOverflowModeFor(pl);
        localValueStart = idx;
      } else {
        const gapMatch = /^\s*(?:(?:\\(?:["']|$)|["'])\s*)?/u.exec(rest);
        const gapLen = gapMatch ? gapMatch[0].length : 0;
        const afterGap = rest.slice(gapLen);
        matched = afterGap.length === 0 || GENERIC_TOKEN_RE.test(afterGap);
        localOverflowMode = afterGap.length === 0 ? 'ws_then_token' : 'token';
        localValueStart = idx + pl.length + gapLen;
      }

      if (matched) {
        if (span > MAX_GENERIC_HOLD) {
          if (overflowStart === -1 || idx < overflowStart) {
            overflowStart = idx;
            overflowMode = localOverflowMode;
            overflowValueStart = localValueStart;
          }
          // Continue scanning leftward so self-nested 513..1024-char secrets or outer prefixes
          // (e.g. `AIza<20>-AIza<520>`, `sk-1234-sk-<520>`, `api_key=...-OPENAI_API_KEY=<520>`) match earliest.
          idx = idx > 0 ? searchLower.lastIndexOf(pl, idx - 1) : -1;
          continue;
        }
        if (span > hold) {
          hold = span;
        }
        // Do NOT break on matched: continue scanning leftward so secrets containing
        // their own prefix (e.g. `sk-123-sk-`, `api_key=abc_api_key`) hold from the earliest match.
        idx = idx > 0 ? searchLower.lastIndexOf(pl, idx - 1) : -1;
        continue;
      }
      // Once `rest` contains a non-token delimiter, earlier occurrences of this prefix also contain it.
      break;
    }
  }

  if (overflowStart !== -1) {
    overflowStart += searchStart;
    if (overflowValueStart !== -1) overflowValueStart += searchStart;
  }
  if (
    windowStart > 0 &&
    (overflowStart === -1 || overflowStart >= searchStart) &&
    /^\s+(?:(?:\\(?:["']|$)|["'])(?:\s*(?:(?:bearer|basic|token)\s+(?:(?:\\(?:["']|$)|["'])\s*)?)?[^\s"']*)?|(?:bearer|basic|token)\s+(?:(?:\\(?:["']|$)|["'])\s*)?[A-Za-z0-9._~+/=%-]*|[^\s"']+)?$/iu.test(
      tail,
    )
  ) {
    const leadWsMatch = /^\s+/u.exec(tail);
    const leadWsLen = leadWsMatch ? leadWsMatch[0].length : 0;
    const afterTailWs = tail.slice(leadWsLen);
    let wsScan = windowStart;
    while (wsScan > 0 && /\s/u.test(raw[wsScan - 1])) wsScan--;
    let sepIdx = wsScan - 1;
    let sepChar = sepIdx >= 0 ? raw[sepIdx] : '';
    let hasSeenOpenQuote = false;
    if (sepChar === '"' || sepChar === "'") {
      hasSeenOpenQuote = true;
      let back = sepIdx - 1;
      if (back >= 0 && raw[back] === '\\') back--;
      while (back >= 0 && /\s/u.test(raw[back])) back--;
      if (back >= 0 && (raw[back] === ':' || raw[back] === '=')) {
        sepIdx = back;
        sepChar = raw[back];
      } else {
        wsScan = back + 1;
        sepIdx = wsScan - 1;
        sepChar = sepIdx >= 0 ? raw[sepIdx] : '';
      }
    }
    if (sepChar === ':' || sepChar === '=') {
      const kvSpec = findKvSpecBeforeSep(sepIdx);
      if (kvSpec) {
        if (kvSpec.isEnvKv) {
          const quoteM = !hasSeenOpenQuote ? /^(?:\\(?:["']|$)|["'])/u.exec(afterTailWs) : null;
          const qLen = quoteM ? quoteM[0].length : 0;
          const afterQ = afterTailWs.slice(qLen);
          if (afterQ.length === 0 || ENV_VALUE_RE.test(afterQ)) {
            overflowStart = sepIdx;
            overflowValueStart = windowStart + leadWsLen + qLen;
            overflowMode = afterQ.length === 0 ? 'ws_then_env' : 'env';
          }
        } else {
          const optM = !hasSeenOpenQuote
            ? /^(?:(?:\\(?:["']|$)|["'])\s*)?(?:(?:bearer|basic|token)\s+(?:(?:\\(?:["']|$)|["'])\s*)?)?/iu.exec(afterTailWs)
            : /^(?:(?:bearer|basic|token)\s+(?:(?:\\(?:["']|$)|["'])\s*)?)?/iu.exec(afterTailWs);
          const optStr = optM ? optM[0] : '';
          const afterOpt = afterTailWs.slice(optStr.length);
          const hasOptAuth = /(?:bearer|basic|token)\s+(?:(?:\\(?:["']|$)|["'])\s*)?$/iu.test(optStr);
          if (afterOpt.length === 0 || GENERIC_TOKEN_RE.test(afterOpt)) {
            overflowStart = sepIdx;
            overflowValueStart = windowStart + leadWsLen + optStr.length;
            if (
              kvSpec.lower === 'authorization' &&
              !hasOptAuth &&
              (afterOpt.length === 0 ||
                /^(?:b(?:e(?:a(?:r(?:e(?:r)?)?)?)?|a(?:s(?:i(?:c)?)?)?)?|t(?:o(?:k(?:e(?:n)?)?)?)?)$/iu.test(afterOpt))
            ) {
              overflowMode = 'ws_then_auth';
            } else {
              overflowMode = afterOpt.length === 0 ? 'ws_then_token' : 'token';
            }
          }
        }
      }
    } else {
      const authTailSlice = raw.slice(Math.max(0, wsScan - 10), wsScan).toLowerCase();
      const authSchemeM = /(?<![A-Za-z0-9_])(bearer|basic|token)$/iu.exec(authTailSlice);
      let matchedAuthKv = false;
      if (authSchemeM) {
        let authBack = wsScan - authSchemeM[1].length;
        while (authBack > 0 && /\s/u.test(raw[authBack - 1])) authBack--;
        let hadOpenQuote = false;
        if (authBack > 0 && (raw[authBack - 1] === '"' || raw[authBack - 1] === "'")) {
          hadOpenQuote = true;
          authBack--;
          if (authBack > 0 && raw[authBack - 1] === '\\') authBack--;
          while (authBack > 0 && /\s/u.test(raw[authBack - 1])) authBack--;
        }
        if (authBack > 0 && (raw[authBack - 1] === ':' || raw[authBack - 1] === '=')) {
          const authKvSpec = findKvSpecBeforeSep(authBack - 1);
          if (authKvSpec && authKvSpec.lower === 'authorization') {
            const quoteM = !hasSeenOpenQuote && !hadOpenQuote ? /^(?:(?:\\(?:["']|$)|["'])\s*)?/u.exec(afterTailWs) : null;
            const qLen = quoteM ? quoteM[0].length : 0;
            const afterQ = afterTailWs.slice(qLen);
            if (afterQ.length === 0 || GENERIC_TOKEN_RE.test(afterQ)) {
              overflowStart = authBack - 1;
              overflowValueStart = windowStart + leadWsLen + qLen;
              overflowMode = afterQ.length === 0 ? 'ws_then_token' : 'token';
              matchedAuthKv = true;
            }
          }
        }
      }
      if (!matchedAuthKv) {
        if (afterTailWs.length === 0 || /^(?:\\(?:["']|$)|["'])$/u.test(afterTailWs)) {
          const preSepSpec = findKvSpecBeforeSep(wsScan);
          if (preSepSpec) {
            overflowStart = Math.max(0, wsScan - preSepSpec.lower.length);
            overflowValueStart = rawLen;
            overflowMode = preSepSpec.isEnvKv
              ? 'pre_sep_env'
              : preSepSpec.lower === 'authorization'
                ? 'pre_sep_auth'
                : 'pre_sep_kv';
          } else {
            const bareHit = findBareSchemeBeforeWs(wsScan);
            if (bareHit) {
              overflowStart = Math.max(0, wsScan - bareHit.scheme.length);
              overflowValueStart = rawLen;
              overflowMode = 'ws_then_token';
            }
          }
        } else {
          const bareHit = findBareSchemeBeforeWs(wsScan);
          if (bareHit) {
            const quoteM = !hasSeenOpenQuote ? /^(?:(?:\\(?:["']|$)|["'])\s*)?/u.exec(afterTailWs) : null;
            const qLen = quoteM ? quoteM[0].length : 0;
            const afterQ = afterTailWs.slice(qLen);
            if (afterQ.length === 0 || GENERIC_TOKEN_RE.test(afterQ)) {
              overflowStart = Math.max(0, wsScan - bareHit.scheme.length);
              overflowValueStart = windowStart + leadWsLen + qLen;
              overflowMode = afterQ.length === 0 ? 'ws_then_token' : 'token';
            }
          }
        }
      }
    }
  }
  const maskedTailForUrl =
    !skipUrlAuthority && slashVariants.length > 0 && tail.includes('/')
      ? maskSlashVariantsForUrlHold(tail, slashVariants)
      : tail;
  if (
    windowStart > 0 &&
    (overflowStart === -1 || overflowStart >= searchStart) &&
    (GENERIC_TOKEN_RE.test(tail) ||
      ENV_VALUE_RE.test(tail) ||
      URL_AUTHORITY_RE.test(tail) ||
      (maskedTailForUrl !== tail && URL_AUTHORITY_RE.test(maskedTailForUrl)))
  ) {
    // Unbroken >1024-char token spanning the whole tail window: scan backward past contiguous
    // token characters (including `=` inside base64/bearer tokens, while stopping at `KEY=`/`KEY:`
    // when immediately preceded by a recognized env/kv key name).
    const isTokenTail = GENERIC_TOKEN_RE.test(tail);
    let scan = windowStart;
    while (scan > 0) {
      const ch = raw[scan - 1];
      if (isTokenTail ? !/[A-Za-z0-9._~+/=%-]/u.test(ch) : /[\s"']/u.test(ch)) break;
      if ((ch === '=' || ch === ':') && findKvSpecBeforeSep(scan - 1)) break;
      scan--;
    }
    let kvCandidate = null;
    if (isTokenTail) {
      let tokScan = windowStart;
      while (tokScan > 0 && /[A-Za-z0-9._~+/=%-]/u.test(raw[tokScan - 1])) {
        if (raw[tokScan - 1] === '=' || raw[tokScan - 1] === ':') {
          const kvHit = findKvSpecBeforeSep(tokScan - 1);
          if (kvHit && kvHit.isKv) {
            kvCandidate = {
              spec: kvHit,
              valStart: tokScan,
              keyStart: keyStartBeforeSep(tokScan - 1, kvHit.lower.length),
            };
          }
        }
        tokScan--;
      }
      let sepBeforeToken = tokScan - 1;
      let sawQuote = false;
      while (sepBeforeToken >= 0 && /\s/u.test(raw[sepBeforeToken])) sepBeforeToken--;
      if (sepBeforeToken >= 0) {
        const authSlice = raw.slice(Math.max(0, sepBeforeToken - 10), sepBeforeToken + 1).toLowerCase();
        const am = /(?<![A-Za-z0-9_])(bearer|basic|token)$/iu.exec(authSlice);
        if (am) {
          sepBeforeToken -= am[1].length;
          while (sepBeforeToken >= 0 && /\s/u.test(raw[sepBeforeToken])) sepBeforeToken--;
        }
      }
      if (sepBeforeToken >= 0 && (raw[sepBeforeToken] === '"' || raw[sepBeforeToken] === "'")) {
        sawQuote = true;
        sepBeforeToken--;
        if (sepBeforeToken >= 0 && raw[sepBeforeToken] === '\\') sepBeforeToken--;
        while (sepBeforeToken >= 0 && /\s/u.test(raw[sepBeforeToken])) sepBeforeToken--;
      }
      let matchedOuterKv = false;
      if (sepBeforeToken >= 0 && (raw[sepBeforeToken] === '=' || raw[sepBeforeToken] === ':')) {
        const kvHit = findKvSpecBeforeSep(sepBeforeToken);
        if (kvHit && kvHit.isKv) {
          matchedOuterKv = true;
          kvCandidate = {
            spec: kvHit,
            valStart: tokScan,
            keyStart: keyStartBeforeSep(sepBeforeToken, kvHit.lower.length),
          };
        }
      }
      if (!matchedOuterKv) {
        let wsEnd = tokScan;
        while (wsEnd > 0 && /\s/u.test(raw[wsEnd - 1])) wsEnd--;
        if (wsEnd < tokScan) {
          const bareHit = findBareSchemeBeforeWs(wsEnd);
          if (bareHit) {
            kvCandidate = {
              spec: bareHit.spec,
              valStart: tokScan,
              keyStart: Math.max(0, wsEnd - bareHit.scheme.length),
            };
          }
        }
      }
    }
    let envCandidate = null;
    if (ENV_VALUE_RE.test(tail)) {
      let envScan = windowStart;
      while (envScan > 0 && !/[\s"']/u.test(raw[envScan - 1])) {
        if (raw[envScan - 1] === '=' || raw[envScan - 1] === ':') {
          const envHit = findKvSpecBeforeSep(envScan - 1, { envOnly: true });
          if (envHit) {
            envCandidate = {
              spec: envHit,
              valStart: envScan,
              keyStart: keyStartBeforeSep(envScan - 1, envHit.lower.length),
            };
          }
        }
        envScan--;
      }
      if (envScan > 0) {
        let envSep = envScan - 1;
        while (envSep >= 0 && /\s/u.test(raw[envSep])) envSep--;
        if (envSep >= 0 && (raw[envSep] === '"' || raw[envSep] === "'")) {
          envSep--;
          if (envSep >= 0 && raw[envSep] === '\\') envSep--;
          while (envSep >= 0 && /\s/u.test(raw[envSep])) envSep--;
        }
        if (envSep >= 0 && (raw[envSep] === '=' || raw[envSep] === ':')) {
          const envHit = findKvSpecBeforeSep(envSep, { envOnly: true });
          if (envHit) {
            envCandidate = {
              spec: envHit,
              valStart: envScan,
              keyStart: keyStartBeforeSep(envSep, envHit.lower.length),
            };
          }
        }
      }
    }
    let preColonUrlStart = -1;
    let urlCandidate = null;
    if (!skipUrlAuthority && (URL_AUTHORITY_RE.test(tail) || (maskedTailForUrl !== tail && URL_AUTHORITY_RE.test(maskedTailForUrl)))) {
      const scanUrlBack = (src) => {
        let urlScan = windowStart;
        while (urlScan > 0 && /[^/\s?#@"'<>]/u.test(src[urlScan - 1])) {
          urlScan--;
        }
        const schemeWindow = src.slice(Math.max(0, urlScan - 12), urlScan).toLowerCase();
        const matchedScheme = URL_SCHEME_PREFIXES.find((s) => schemeWindow.endsWith(s));
        if (!matchedScheme) return null;
        const urlStart = urlScan - matchedScheme.length;
        const relColon = src.slice(urlScan).indexOf(':');
        if (raw.endsWith('/') && URL_SCHEME_TAIL_RE.test(raw.slice(0, -1))) {
          const bodyBeforeSlash = src.slice(urlScan, src.length - 1);
          const bodyColon = bodyBeforeSlash.indexOf(':');
          if (bodyColon !== -1 && bodyColon < bodyBeforeSlash.length - 1) {
            return {
              preColonUrlStart: -1,
              urlCandidate: {
                start: urlStart,
                mode: 'url_userinfo_slash',
                valueStart: urlScan + bodyColon + 1,
              },
            };
          }
          return { preColonUrlStart: urlStart, urlCandidate: null };
        }
        if (relColon === -1) {
          return { preColonUrlStart: urlStart, urlCandidate: null };
        }
        const colonIdx = urlScan + relColon;
        const afterColon = src.slice(colonIdx + 1);
        const urlMode = /^\d{0,5}$/u.test(afterColon) ? 'url_port_or_userinfo' : 'url_userinfo';
        return {
          preColonUrlStart: -1,
          urlCandidate: {
            start: urlStart,
            mode: urlMode,
            valueStart: urlMode === 'url_port_or_userinfo' ? colonIdx : colonIdx + 1,
          },
        };
      };
      const resRaw = URL_AUTHORITY_RE.test(tail) ? scanUrlBack(raw) : null;
      if (resRaw) {
        if (resRaw.preColonUrlStart !== -1) preColonUrlStart = resRaw.preColonUrlStart;
        if (resRaw.urlCandidate) urlCandidate = resRaw.urlCandidate;
      }
      if (slashVariants.length > 0 && raw.includes('/')) {
        const urlRaw = maskSlashVariantsForUrlHold(raw, slashVariants);
        if (urlRaw !== raw) {
          const resMasked = scanUrlBack(urlRaw);
          if (resMasked) {
            if (resMasked.urlCandidate && (!urlCandidate || resMasked.urlCandidate.start < urlCandidate.start)) {
              urlCandidate = resMasked.urlCandidate;
            }
            if (resMasked.preColonUrlStart !== -1 && (preColonUrlStart === -1 || resMasked.preColonUrlStart < preColonUrlStart)) {
              preColonUrlStart = resMasked.preColonUrlStart;
            }
          }
        }
      }
    }
    let matchedSpec = null;
    // Pick the leftmost enclosing outer secret across url > env > kv on ties.
    let winner = null;
    if (urlCandidate) winner = { kind: 'url', start: urlCandidate.start };
    if (envCandidate && (!winner || envCandidate.keyStart < winner.start)) {
      winner = { kind: 'env', start: envCandidate.keyStart };
    }
    if (kvCandidate && (!winner || kvCandidate.keyStart < winner.start)) {
      winner = { kind: 'kv', start: kvCandidate.keyStart };
    }
    if (winner && (overflowStart === -1 || winner.start < overflowStart)) {
      if (winner.kind === 'url') {
        overflowStart = urlCandidate.start;
        overflowMode = urlCandidate.mode;
        overflowValueStart = urlCandidate.valueStart;
      } else if (winner.kind === 'env') {
        overflowStart = envCandidate.keyStart;
        overflowValueStart = envCandidate.valStart;
        overflowMode = 'env';
      } else if (winner.kind === 'kv') {
        overflowStart = kvCandidate.keyStart;
        overflowValueStart = kvCandidate.valStart;
        overflowMode = 'token';
      }
    }
    if (!matchedSpec && (overflowStart === -1 || overflowStart >= searchStart) && isTokenTail) {
      let bestCandidate = null;
      const considerCandidate = (start, valueStart, mode) => {
        if (start < 0 || start >= windowStart) return;
        if (!bestCandidate || start < bestCandidate.start) {
          bestCandidate = { start, valueStart, mode };
        }
      };

      // 1. Strict alnum boundary prefixes (ghp_, hf_)
      let alnumStart = rawLen;
      while (alnumStart > 0 && /[A-Za-z0-9]/u.test(raw[alnumStart - 1])) alnumStart--;
      for (const spec of GENERIC_HOLD_PREFIX_SPECS) {
        if (!spec.requiresLeftBoundary || !STRICT_ALNUM_PREFIXES.has(spec.lower)) continue;
        const pStart = alnumStart - spec.lower.length;
        if (pStart >= 0 && pStart < windowStart && raw.slice(pStart, alnumStart).toLowerCase() === spec.lower) {
          const leftCh = pStart > 0 ? raw[pStart - 1] : prevCharBeforeRaw;
          if (!leftCh || !/[A-Za-z0-9_]/u.test(leftCh)) {
            considerCandidate(pStart, pStart, boundaryOverflowModeFor(spec.lower));
          }
        }
      }
      // 2. Underscore-word boundary prefix (github_pat_)
      {
        let wordStart = rawLen;
        while (wordStart > 0 && /[A-Za-z0-9_]/u.test(raw[wordStart - 1])) wordStart--;
        if (wordStart < windowStart) {
          const leftCh = wordStart > 0 ? raw[wordStart - 1] : prevCharBeforeRaw;
          if (
            (!leftCh || !/[A-Za-z0-9_]/u.test(leftCh)) &&
            raw.slice(wordStart, Math.min(rawLen, wordStart + 12)).toLowerCase().startsWith('github_pat_')
          ) {
            considerCandidate(wordStart, wordStart, 'boundary_word');
          }
        }
      }
      // 3. Hyphen-allowing boundary prefixes (sk-, oc_sk_, AIza, xai-)
      {
        let bScan = rawLen;
        while (bScan > 0 && /[A-Za-z0-9_-]/u.test(raw[bScan - 1])) bScan--;
        if (bScan < windowStart) {
          for (let pos = bScan; pos < windowStart; pos++) {
            if (pos !== bScan && raw[pos - 1] !== '-') continue;
            const leftCh = pos > 0 ? raw[pos - 1] : prevCharBeforeRaw;
            if (leftCh && /[A-Za-z0-9_]/u.test(leftCh)) continue;
            const sliceLower = raw.slice(pos, Math.min(rawLen, pos + 12)).toLowerCase();
            const hit = GENERIC_HOLD_PREFIX_SPECS.find(
              (spec) =>
                spec.requiresLeftBoundary &&
                !STRICT_ALNUM_PREFIXES.has(spec.lower) &&
                spec.lower !== 'github_pat_' &&
                spec.lower !== 'ya29.' &&
                sliceLower.startsWith(spec.lower),
            );
            if (hit) {
              considerCandidate(pos, pos, boundaryOverflowModeFor(hit.lower));
              break;
            }
          }
        }
      }
      // 4. Dot-allowing boundary prefix (ya29.)
      {
        let dotScan = rawLen;
        while (dotScan > 0 && /[A-Za-z0-9._-]/u.test(raw[dotScan - 1])) dotScan--;
        if (dotScan < windowStart) {
          for (let pos = dotScan; pos < windowStart; pos++) {
            if (pos !== dotScan && raw[pos - 1] !== '-' && raw[pos - 1] !== '.') continue;
            const leftCh = pos > 0 ? raw[pos - 1] : prevCharBeforeRaw;
            if (leftCh && /[A-Za-z0-9_]/u.test(leftCh)) continue;
            if (raw.slice(pos, Math.min(rawLen, pos + 5)).toLowerCase() === 'ya29.') {
              considerCandidate(pos, pos, 'boundary_dot');
              break;
            }
          }
        }
      }
      // 5. Query-delimited Google Drive resumable upload_id token
      {
        let uScan = rawLen;
        while (uScan > 0 && /[A-Za-z0-9._~+/=%-]/u.test(raw[uScan - 1])) uScan--;
        if (
          uScan >= 1 &&
          uScan - 1 < windowStart &&
          (raw[uScan - 1] === '?' || raw[uScan - 1] === '&') &&
          raw.slice(uScan, Math.min(rawLen, uScan + 10)).toLowerCase() === 'upload_id='
        ) {
          considerCandidate(uScan - 1, uScan + 10, 'token');
        }
      }
      if (bestCandidate && (overflowStart === -1 || bestCandidate.start < overflowStart)) {
        overflowStart = bestCandidate.start;
        overflowValueStart = bestCandidate.valueStart;
        overflowMode = bestCandidate.mode;
      }
    }
    if (matchedSpec && (overflowStart === -1 || scan < overflowStart)) {
      overflowStart = scan;
      overflowValueStart = scan;
      overflowMode = matchedSpec.isEnvKv
        ? 'env'
        : matchedSpec.requiresLeftBoundary
          ? boundaryOverflowModeFor(matchedSpec.lower)
          : 'token';
    } else if (overflowStart === -1 && preColonUrlStart !== -1) {
      overflowStart = preColonUrlStart;
      overflowMode = 'url_authority_pre_colon';
      overflowValueStart = rawLen;
    }
  }

  if (windowStart > 0 && (overflowStart === -1 || overflowStart >= searchStart)) {
    // Unified backward KV/ENV scan from rawLen: catches keys starting before searchStart
    // whose separator (`:`/`=`), post-separator whitespace, or Basic/Token scheme lands at/after windowStart.
    let uniEnv = null;
    {
      let p = rawLen;
      while (p > 0 && !/[\s"']/u.test(raw[p - 1])) {
        if (raw[p - 1] === '=' || raw[p - 1] === ':') {
          const envHit = findKvSpecBeforeSep(p - 1, { envOnly: true });
          const valTail = raw.slice(p);
          if (envHit && (valTail.length === 0 || ENV_VALUE_RE.test(valTail))) {
            uniEnv = {
              keyStart: keyStartBeforeSep(p - 1, envHit.lower.length),
              valStart: p,
              mode: valTail.length === 0 ? 'ws_then_env' : 'env',
            };
          }
        }
        p--;
      }
      const valTail = raw.slice(p);
      let q = p;
      while (q > 0 && /\s/u.test(raw[q - 1])) q--;
      if (q > 0 && (raw[q - 1] === '"' || raw[q - 1] === "'")) {
        q--;
        if (q > 0 && raw[q - 1] === '\\') q--;
        while (q > 0 && /\s/u.test(raw[q - 1])) q--;
      }
      if (q > 0 && (raw[q - 1] === '=' || raw[q - 1] === ':')) {
        const envHit = findKvSpecBeforeSep(q - 1, { envOnly: true });
        if (envHit && (valTail.length === 0 || valTail === '\\' || ENV_VALUE_RE.test(valTail))) {
          const isWsLead = valTail.length === 0 || (valTail === '\\' && p > 0 && /\s/u.test(raw[p - 1]));
          uniEnv = {
            keyStart: keyStartBeforeSep(q - 1, envHit.lower.length),
            valStart: p,
            mode: isWsLead ? 'ws_then_env' : 'env',
          };
        }
      }
    }
    let uniKv = null;
    {
      let p = rawLen;
      while (p > 0 && /[A-Za-z0-9._~+/=%-]/u.test(raw[p - 1])) {
        if (raw[p - 1] === '=' || raw[p - 1] === ':') {
          const kvHit = findKvSpecBeforeSep(p - 1);
          if (kvHit && kvHit.isKv) {
            const afterVal = raw.slice(p);
            const mode =
              kvHit.lower === 'authorization' &&
              (afterVal.length === 0 ||
                /^(?:b(?:e(?:a(?:r(?:e(?:r)?)?)?)?|a(?:s(?:i(?:c)?)?)?)?|t(?:o(?:k(?:e(?:n)?)?)?)?)$/iu.test(afterVal))
                ? 'ws_then_auth'
                : afterVal.length === 0
                  ? 'ws_then_token'
                  : 'token';
            uniKv = {
              keyStart: keyStartBeforeSep(p - 1, kvHit.lower.length),
              valStart: p,
              mode,
            };
          }
        }
        p--;
      }
      const afterVal = raw.slice(p);
      let q = p;
      let hasAuth = false;
      let schemeEnd = -1;
      let authSchemeName = '';
      while (q > 0 && /\s/u.test(raw[q - 1])) q--;
      if (q > 0 && (raw[q - 1] === '"' || raw[q - 1] === "'")) {
        q--;
        if (q > 0 && raw[q - 1] === '\\') q--;
        while (q > 0 && /\s/u.test(raw[q - 1])) q--;
      }
      const qAfterInnerQuote = q;
      if (q < p) {
        const authSlice = raw.slice(Math.max(0, q - 10), q).toLowerCase();
        const am = /(?<![A-Za-z0-9_])(bearer|basic|token)$/iu.exec(authSlice);
        if (am) {
          hasAuth = true;
          authSchemeName = am[1];
          schemeEnd = q;
          q -= am[1].length;
          while (q > 0 && /\s/u.test(raw[q - 1])) q--;
          if (q > 0 && (raw[q - 1] === '"' || raw[q - 1] === "'")) {
            q--;
            if (q > 0 && raw[q - 1] === '\\') q--;
            while (q > 0 && /\s/u.test(raw[q - 1])) q--;
          }
          if (
            !(q > 0 && (raw[q - 1] === '=' || raw[q - 1] === ':')) &&
            am[1] === 'bearer' &&
            findBareSchemeBeforeWs(schemeEnd)
          ) {
            uniKv = {
              keyStart: Math.max(0, schemeEnd - am[1].length),
              valStart: p,
              mode: afterVal.length === 0 ? 'ws_then_token' : 'token',
            };
          }
        } else {
          q = qAfterInnerQuote;
        }
      }
      if (q > 0 && (raw[q - 1] === '=' || raw[q - 1] === ':')) {
        const kvHit = findKvSpecBeforeSep(q - 1);
        if (kvHit && kvHit.isKv && (!hasAuth || kvHit.lower === 'authorization')) {
          const mode =
            kvHit.lower === 'authorization' &&
            !hasAuth &&
            (afterVal.length === 0 ||
              /^(?:b(?:e(?:a(?:r(?:e(?:r)?)?)?)?|a(?:s(?:i(?:c)?)?)?)?|t(?:o(?:k(?:e(?:n)?)?)?)?)$/iu.test(afterVal))
              ? 'ws_then_auth'
              : afterVal.length === 0
                ? 'ws_then_token'
                : 'token';
          uniKv = {
            keyStart: keyStartBeforeSep(q - 1, kvHit.lower.length),
            valStart: p,
            mode,
          };
        } else if (kvHit && kvHit.isEnvKv && hasAuth && authSchemeName === 'bearer') {
          uniEnv = {
            keyStart: keyStartBeforeSep(q - 1, kvHit.lower.length),
            valStart: schemeEnd - authSchemeName.length,
            mode: 'ws_then_env',
          };
        }
      }
    }
    let uniBest = uniEnv;
    if (uniKv && (!uniBest || uniKv.keyStart < uniBest.keyStart)) uniBest = uniKv;
    const limitStart = overflowStart === -1 ? Infinity : overflowStart;
    if (uniBest && uniBest.keyStart < limitStart) {
      overflowStart = uniBest.keyStart;
      overflowValueStart = uniBest.valStart;
      overflowMode = uniBest.mode;
    }
  }

  let insideUrlAuthority = false;
  if (
    !skipUrlAuthority &&
    overflowStart !== -1 &&
    overflowMode !== 'url_authority_pre_colon' &&
    overflowMode !== 'url_port_or_userinfo' &&
    overflowMode !== 'url_userinfo'
  ) {
    let u = overflowStart;
    while (u > 0 && /[^/\s?#@"'<>:]/u.test(raw[u - 1])) u--;
    const schemeSlice = raw.slice(Math.max(0, u - 12), u).toLowerCase();
    if (URL_SCHEME_PREFIXES.some((s) => schemeSlice.endsWith(s))) {
      insideUrlAuthority = true;
    }
  }

  return { hold: Math.min(hold, MAX_GENERIC_HOLD), overflowStart, overflowMode, overflowValueStart, insideUrlAuthority };
}

// Broad case-insensitive convenience regex for quick pattern checks.
// `containsSecretFragment()` mirrors `GENERIC_PATTERNS` exact case-sensitivity.
export const SECRET_FRAGMENT_RE =
  /(?<![A-Za-z0-9_])sk-(?:proj-|ant-|or-|live-|test-)?[A-Za-z0-9_-]{8,}|(?<![A-Za-z0-9_])oc_sk_[A-Za-z0-9_-]{8,}|(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{30,}|(?<![A-Za-z0-9_])ya29\.[0-9A-Za-z._-]{20,}|[?&]upload_id=[A-Za-z0-9._~+/=%-]{16,}|(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{20,}|(?<![A-Za-z0-9_])xai-[A-Za-z0-9_-]{20,}|(?<![A-Za-z0-9_])ghp_[A-Za-z0-9]{20,}|(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}|\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+(?:\\?["']\s*)?[A-Za-z0-9._~+/=%-]{8,}|(?:https?|wss?|ftp|socks5h?):\/\/[^/\s:?#@"'<>]*:[^/\s?#@"'<>]+@|(?:x-api-key|x-goog-api-key|api[_-]?key|apikey)(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?[A-Za-z0-9._~+/=%-]{8,}|authorization(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?(?:(?:bearer|basic|token)\s+(?:\\?["']\s*)?)?(?:oc_sk_)?[A-Za-z0-9._~+/=%-]{8,}|(?:(?:OPENAI|DEEPSEEK|ANTHROPIC|CODEX|OPENCODE|GEMINI|GOOGLE)_(?:API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN|ANTIGRAVITY_CSRF_TOKEN)(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?(?:(?!\\["'])[^\s"']){6,}/iu;

const SECRET_TEST_PATTERNS = GENERIC_PATTERNS.map(({ regex }) => new RegExp(regex.source, regex.flags.replace('g', '')));

export function containsSecretFragment(str) {
  return typeof str === 'string' && str.length > 0 && SECRET_TEST_PATTERNS.some((re) => re.test(str));
}

export function sliceUtf16Safe(str, maxChars) {
  if (typeof str !== 'string' || maxChars <= 0) return '';
  if (str.length <= maxChars) return str;
  const code = str.charCodeAt(maxChars - 1);
  const next = str.charCodeAt(maxChars);
  const end = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? maxChars - 1 : maxChars;
  return str.slice(0, end);
}

export function maskKey(secret) {
  const value = String(secret ?? '').trim();
  if (!value) return '';
  if (value.length <= 10) return '***';
  return `${value.slice(0, 3)}***${value.slice(-4)}`;
}

export function expandSecretVariants(values = []) {
  if (!values || typeof values[Symbol.iterator] !== 'function') return [];
  const set = new Set();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length < 6) continue;
    set.add(trimmed);
    const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
    if (jsonEscaped !== trimmed && jsonEscaped.length >= 6) set.add(jsonEscaped);
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed) {
        set.add(encoded);
        const lowerEnc = encoded.replace(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase());
        if (lowerEnc !== encoded) set.add(lowerEnc);
      }
    } catch {
      // ignore invalid unicode
    }
    const b64 = Buffer.from(trimmed, 'utf8').toString('base64');
    if (b64.length >= 8) set.add(b64);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

function redactTextWithVariants(text, variants = [], prevChar = '') {
  if (typeof text !== 'string' || text.length === 0) return '';
  const addSentinel = Boolean(prevChar && /[A-Za-z0-9_]/u.test(prevChar));
  const minStart = addSentinel ? 1 : 0;
  let work = addSentinel ? `0${text}` : text;

  if (variants.length > 0) {
    const variantSpans = [];
    for (const secret of variants) {
      if (!secret) continue;
      let idx = work.indexOf(secret, minStart);
      while (idx !== -1) {
        variantSpans.push([idx, idx + secret.length]);
        idx = work.indexOf(secret, idx + secret.length);
      }
    }
    if (variantSpans.length > 0) {
      const spans = variantSpans.slice();
      const REDACT_SENTINEL = '\uE000\uE001REDACT\uE001\uE000';
      const canUseSentinel = !work.includes(REDACT_SENTINEL);
      for (const { regex, replacement } of GENERIC_PATTERNS) {
        const gRe = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
        const singleRe = new RegExp(regex.source, regex.flags.replace('g', ''));
        const sentinelRep = canUseSentinel ? replacement.replace('[redacted]', REDACT_SENTINEL) : replacement;
        let m;
        while ((m = gRe.exec(work)) !== null) {
          const mStart = m.index;
          const mEnd = mStart + m[0].length;
          if (mEnd <= minStart) continue;
          const rep = m[0].replace(singleRe, sentinelRep);
          const rIdx = canUseSentinel ? rep.indexOf(REDACT_SENTINEL) : rep.lastIndexOf('[redacted]');
          const tokenLen = canUseSentinel ? REDACT_SENTINEL.length : 10;
          if (rIdx < 0) continue;
          const coreStart = mStart + rIdx;
          const coreEnd = mEnd - (rep.length - rIdx - tokenLen);
          if (coreEnd <= coreStart) continue;
          if (variantSpans.some(([vs, ve]) => mStart < ve && vs < mEnd)) {
            spans.push([coreStart, coreEnd]);
          }
        }
      }
      spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
      const merged = [spans[0].slice()];
      for (let i = 1; i < spans.length; i++) {
        const prev = merged[merged.length - 1];
        if (spans[i][0] <= prev[1]) {
          if (spans[i][1] > prev[1]) prev[1] = spans[i][1];
        } else {
          merged.push(spans[i].slice());
        }
      }
      let rebuilt = '';
      let cursor = 0;
      for (const [s, e] of merged) {
        rebuilt += work.slice(cursor, s) + '[redacted]';
        cursor = e;
      }
      work = rebuilt + work.slice(cursor);
    }
  }

  for (const { regex, replacement } of GENERIC_PATTERNS) {
    work = work.replace(regex, replacement);
  }
  return addSentinel ? work.slice(1) : work;
}

export function redactWithVariants(text, variants = []) {
  return redactTextWithVariants(text, variants, '');
}

function redactWithVariantsAndBoundary(text, variants = [], prevChar = '') {
  return redactTextWithVariants(text, variants, prevChar);
}

export function redactSecrets(text, secretValues = []) {
  if (typeof text !== 'string' || text.length === 0) return '';
  return redactWithVariants(text, expandSecretVariants(secretValues));
}

export function safeShortMessage(text, secretValues = [], maxChars = 180) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const cleaned = redactSecrets(text, secretValues).replace(/\s+/gu, ' ').trim();
  return cleaned.length > maxChars ? `${sliceUtf16Safe(cleaned, maxChars)}…` : cleaned;
}

/**
 * Streaming chunk redactor that holds back potential secret prefixes across chunk boundaries.
 * Precomputes expanded secret variants once per stream and uses first-character tail scanning
 * to avoid O(V * L^2) substring allocations on every chunk.
 */
export function createDeltaRedactor(secretValues = [], { preExpanded = false } = {}) {
  const variants = preExpanded
    ? Array.isArray(secretValues)
      ? secretValues
      : []
    : expandSecretVariants(secretValues);
  const slashVariants = variants.filter((v) => v && v.includes('/'));
  const hasAuthVariant = variants.some((v) => /bearer|basic|token/iu.test(v) || /\s/u.test(v));
  const maxVariantLen = variants.reduce((m, v) => Math.max(m, v.length), 0);
  let lastClusterPrefixEnd = -1;
  let lastClusterPrefixStart = -1;
  let suppressDupClusterRedacted = false;
  const canExtendAuthVariant = (str) => {
    for (const v of variants) {
      if (!v) continue;
      if (v.length > str.length && v.startsWith(str)) return true;
      const maxL = Math.min(v.length - 1, str.length);
      for (let len = maxL; len >= 1; len--) {
        if (str.endsWith(v.slice(0, len))) return true;
      }
    }
    return false;
  };
  const adjustHoldForKnownVariants = (buf, hold) => {
    lastClusterPrefixEnd = -1;
    lastClusterPrefixStart = -1;
    if (hold <= 0 || variants.length === 0 || maxVariantLen <= 0 || buf.length === 0) return hold;
    const maxHoldCap = Math.max(hold + maxVariantLen * 2, GENERIC_TAIL_WINDOW + maxVariantLen * 2);
    const minCut = Math.max(0, buf.length - maxHoldCap);
    let cut = buf.length - hold;
    while (cut > minCut) {
      const winStart = Math.max(0, cut - maxVariantLen + 1);
      const winEnd = Math.min(buf.length, cut + maxVariantLen - 1);
      const win = buf.slice(winStart, winEnd);
      let nextCut = cut;
      for (const v of variants) {
        if (!v) continue;
        let pos = 0;
        while (pos < win.length) {
          const idx = win.indexOf(v, pos);
          if (idx === -1) break;
          const absStart = winStart + idx;
          const absEnd = absStart + v.length;
          if (absStart < cut && absEnd > cut && absStart < nextCut) {
            nextCut = absStart;
          }
          pos = idx + 1;
        }
      }
      if (nextCut === cut) break;
      cut = nextCut;
    }
    if (cut <= minCut && minCut > 0) {
      // Strictly O(N * V_active) left-to-right merged-interval sweep with cached per-variant cursors.
      const maxAllowedCut = buf.length - hold;
      const vLen = variants.length;
      const activeIdx = [];
      const cursors = new Array(vLen);
      for (let i = 0; i < vLen; i++) {
        const v = variants[i];
        const c = v ? buf.indexOf(v, 0) : -1;
        cursors[i] = c;
        if (c !== -1 && c < maxAllowedCut) activeIdx.push(i);
      }
      let coveredEnd = 0;
      let clusterStart = -1;
      let safeCut = 0;
      let firstClusterVi = -1;
      let clusterMultiVariant = false;
      let nonOverlapEnd = 0;
      let lastNonOverlapStart = -1;
      while (activeIdx.length > 0) {
        let bestPos = -1;
        let bestStart = Infinity;
        for (let a = 0; a < activeIdx.length; a++) {
          const c = cursors[activeIdx[a]];
          if (c < bestStart) {
            bestStart = c;
            bestPos = a;
          }
        }
        const bestVi = activeIdx[bestPos];
        const vEnd = bestStart + variants[bestVi].length;
        if (bestStart >= coveredEnd) {
          if (coveredEnd > 0) safeCut = bestStart;
          clusterStart = bestStart;
          firstClusterVi = bestVi;
          clusterMultiVariant = false;
          nonOverlapEnd = vEnd;
          lastNonOverlapStart = bestStart;
        } else {
          if (bestVi !== firstClusterVi) clusterMultiVariant = true;
          if (bestStart >= nonOverlapEnd) {
            nonOverlapEnd = vEnd;
            lastNonOverlapStart = bestStart;
          }
        }
        if (vEnd > coveredEnd) coveredEnd = vEnd;
        const nextC = buf.indexOf(variants[bestVi], bestStart + 1);
        if (nextC === -1 || nextC >= maxAllowedCut) {
          activeIdx[bestPos] = activeIdx[activeIdx.length - 1];
          activeIdx.pop();
        } else {
          cursors[bestVi] = nextC;
        }
      }
      if (coveredEnd > 0 && coveredEnd <= maxAllowedCut) {
        safeCut = coveredEnd;
      }
      if (safeCut > 0) {
        return buf.length - safeCut;
      }
      if (clusterStart >= 0) {
        let keepFrom = Infinity;
        if (!clusterMultiVariant && lastNonOverlapStart > clusterStart) {
          keepFrom = nonOverlapEnd <= maxAllowedCut ? nonOverlapEnd : lastNonOverlapStart;
        } else {
          const winStart = Math.max(0, maxAllowedCut - maxVariantLen + 1);
          const winEnd = Math.min(buf.length, maxAllowedCut + maxVariantLen - 1);
          const win = buf.slice(winStart, winEnd);
          for (const v of variants) {
            if (!v) continue;
            let pos = 0;
            while (pos < win.length) {
              const hit = win.indexOf(v, pos);
              if (hit === -1) break;
              const absStart = winStart + hit;
              const absEnd = absStart + v.length;
              if (absStart < maxAllowedCut && absEnd >= maxAllowedCut && absStart < keepFrom) {
                keepFrom = absStart;
              }
              pos = hit + 1;
            }
          }
          if (keepFrom === Infinity) keepFrom = maxAllowedCut;
        }
        if (keepFrom > clusterStart) {
          lastClusterPrefixStart = clusterStart;
          lastClusterPrefixEnd = keepFrom;
          return buf.length - keepFrom;
        }
      }
    }
    return buf.length - cut;
  };
  const findVariantCrossingIndex = (buf, idx) => {
    let crossStart = Infinity;
    let crossEnd = -1;
    let partialStart = Infinity;
    if (variants.length === 0 || maxVariantLen <= 0 || buf.length === 0 || idx <= 0 || idx >= buf.length) {
      return { crossStart, crossEnd, partialStart };
    }
    const winStart = Math.max(0, idx - maxVariantLen + 1);
    const winEnd = Math.min(buf.length, idx + maxVariantLen - 1);
    const win = buf.slice(winStart, winEnd);
    for (const v of variants) {
      if (!v) continue;
      let pos = 0;
      while (pos < win.length) {
        const hit = win.indexOf(v, pos);
        if (hit === -1) break;
        const absStart = winStart + hit;
        const absEnd = absStart + v.length;
        if (absStart < idx && absEnd > idx) {
          if (absStart < crossStart) crossStart = absStart;
          if (absEnd > crossEnd) crossEnd = absEnd;
        }
        pos = hit + 1;
      }
      const maxPrefix = Math.min(v.length - 1, buf.length);
      const minPrefix = buf.length - idx + 1;
      for (let len = maxPrefix; len >= minPrefix; len--) {
        if (buf.endsWith(v.slice(0, len))) {
          const pStart = buf.length - len;
          if (pStart < partialStart) partialStart = pStart;
          break;
        }
      }
    }
    if (crossStart < Infinity) {
      let expanded = true;
      while (expanded) {
        expanded = false;
        const eStart = Math.max(0, crossStart - maxVariantLen + 1);
        const eEnd = Math.min(buf.length, crossEnd + maxVariantLen - 1);
        const eWin = buf.slice(eStart, eEnd);
        for (const v of variants) {
          if (!v) continue;
          let pos = 0;
          while (pos < eWin.length) {
            const hit = eWin.indexOf(v, pos);
            if (hit === -1) break;
            const absStart = eStart + hit;
            const absEnd = absStart + v.length;
            if (absStart < crossStart && absEnd > crossStart) {
              crossStart = absStart;
              expanded = true;
            }
            if (absStart < crossEnd && absEnd > crossEnd) {
              crossEnd = absEnd;
              expanded = true;
            }
            pos = hit + 1;
          }
        }
      }
    }
    return { crossStart, crossEnd, partialStart };
  };
  const redactBeforeOverflowSplit = (buf, splitAt, outPrefix, { alreadyAppendingRedacted = true } = {}) => {
    const cross = findVariantCrossingIndex(buf, splitAt);
    const cut = Math.min(cross.crossStart, cross.partialStart);
    if (cut >= splitAt) {
      return redactSegment(buf.slice(0, splitAt), outPrefix);
    }
    const safeCut = Math.max(0, cut);
    const safeHead = redactSegment(buf.slice(0, safeCut), outPrefix);
    return alreadyAppendingRedacted ? safeHead : `${safeHead}[redacted]`;
  };
  let pending = '';
  let drainingMode = '';
  let drainingPendingBackslash = false;
  let drainingPendingBackslashes = '';
  let drainingAuthPrefix = '';
  let drainingAuthRaw = '';
  let drainingAuthPending = '';
  let drainingAuthWasBearer = false;
  let drainingBearerBuf = '';
  let suppressSyntheticPrefix = '';
  let drainingPortBuf = '';
  let drainingOpenedQuote = '';
  let drainingNeedRedacted = false;
  let drainingUrlTail = '';
  let drainingUrlFullTail = '';
  let drainingTokenTail = '';
  const urlTailWindow = Math.max(12, maxVariantLen);
  let resumeUrlAuthorityPreColon = false;
  let drainingExitPrefix = '';
  let drainingExitBuf = '';
  let drainingExitScheme = '';
  let lastEmittedChar = '';
  const AUTH_SCHEMES = ['bearer', 'basic', 'token'];
  const isTokenDrainMode = (mode) =>
    mode === 'token' ||
    mode === 'boundary_alnum' ||
    mode === 'boundary_word' ||
    mode === 'boundary_dot' ||
    mode === 'boundary_token';
  const tracksTokenTail = (mode) => isTokenDrainMode(mode) || mode === 'env';
  const findTrailingKvSpec = (tailStr) => {
    if (!tailStr) return null;
    const lower = tailStr.toLowerCase();
    let best = null;
    for (const spec of GENERIC_HOLD_PREFIX_SPECS) {
      if (!spec.isKv && !spec.isEnvKv) continue;
      if (lower.endsWith(spec.lower) && (!best || spec.lower.length > best.lower.length)) {
        best = spec;
      }
    }
    return best;
  };
  const recoverTokenDrainExit = (savedTokenTail, curText, curPrefixOut, { prevDrainMode = '' } = {}) => {
    if (!savedTokenTail || !curText) return { handled: false, text: curText, prefixOut: curPrefixOut };
    // Check A: swallowed `authorization[:=](?:bearer|basic|token)` + leading whitespace
    if (/authorization[:=](?:bearer|basic|token)$/iu.test(savedTokenTail) && /^\s/u.test(curText)) {
      resumeUrlAuthorityPreColon = false;
      drainingOpenedQuote = '';
      drainingAuthPrefix = '';
      drainingAuthRaw = '';
      if (curPrefixOut) lastEmittedChar = curPrefixOut[curPrefixOut.length - 1];
      drainingMode = 'ws_then_token';
      drainingNeedRedacted = true;
      return { handled: true, out: curPrefixOut + writeImpl(curText) };
    }
    // Check A2: env drain swallowed trailing `bearer` (e.g. `\\Bearer` or `Bearer :!Bearer`) + leading whitespace
    const envBearerM = prevDrainMode === 'env' ? /(?:^|[^A-Za-z0-9_])(bearer)$/iu.exec(savedTokenTail) : null;
    if (envBearerM && /^\s/u.test(curText)) {
      resumeUrlAuthorityPreColon = false;
      drainingOpenedQuote = '';
      drainingAuthPrefix = '';
      drainingAuthRaw = '';
      if (curPrefixOut) lastEmittedChar = curPrefixOut[curPrefixOut.length - 1];
      suppressSyntheticPrefix = envBearerM[1];
      return { handled: true, out: curPrefixOut + writeImpl(envBearerM[1] + curText) };
    }
    // Check B: swallowed `<kv_or_env_key>[:=]`
    if (/[:=]$/u.test(savedTokenTail)) {
      const bestEqSpec = findTrailingKvSpec(savedTokenTail.slice(0, -1));
      if (bestEqSpec) {
        resumeUrlAuthorityPreColon = false;
        drainingOpenedQuote = '';
        drainingAuthPrefix = '';
        drainingAuthRaw = '';
        if (curPrefixOut) lastEmittedChar = curPrefixOut[curPrefixOut.length - 1];
        drainingMode =
          bestEqSpec.lower === 'authorization'
            ? 'ws_then_auth'
            : bestEqSpec.isEnvKv
              ? 'ws_then_env'
              : 'ws_then_token';
        drainingNeedRedacted = true;
        return { handled: true, out: curPrefixOut + writeImpl(curText) };
      }
    }
    // Check C: key spanning savedTokenTail + curText before `:`/`=` or split `\` + quote
    const probe = savedTokenTail + curText.slice(0, 64);
    const probeLower = probe.toLowerCase();
    let bestSpec = null;
    let bestStart = Infinity;
    let bestEnd = -1;
    for (const spec of GENERIC_HOLD_PREFIX_SPECS) {
      if (!spec.isKv && !spec.isEnvKv) continue;
      const kLen = spec.lower.length;
      const minStart = Math.max(0, savedTokenTail.length - kLen);
      const maxStart = Math.min(savedTokenTail.length - 1, probeLower.length - kLen);
      for (let start = minStart; start <= maxStart; start++) {
        const end = start + kLen;
        if (end < savedTokenTail.length) continue;
        const remKeyLen = end - savedTokenTail.length;
        if (remKeyLen > curText.length) continue;
        if (probeLower.slice(start, end) !== spec.lower) continue;
        if (end > bestEnd || (end === bestEnd && start < bestStart)) {
          bestSpec = spec;
          bestStart = start;
          bestEnd = end;
        }
      }
    }
    if (bestSpec) {
      const remKeyLen = bestEnd - savedTokenTail.length;
      const afterKey = curText.slice(remKeyLen);
      const sepM = /^(?:\\?["'])?\s*[:=]/u.exec(afterKey);
      if (sepM) {
        resumeUrlAuthorityPreColon = false;
        drainingOpenedQuote = '';
        drainingAuthPrefix = '';
        drainingAuthRaw = '';
        curPrefixOut += curText.slice(0, remKeyLen + sepM[0].length);
        if (curPrefixOut) lastEmittedChar = curPrefixOut[curPrefixOut.length - 1];
        const rest = curText.slice(remKeyLen + sepM[0].length);
        drainingMode =
          bestSpec.lower === 'authorization'
            ? 'ws_then_auth'
            : bestSpec.isEnvKv
              ? 'ws_then_env'
              : 'ws_then_token';
        drainingNeedRedacted = true;
        if (!rest) return { handled: true, out: curPrefixOut };
        return { handled: true, out: curPrefixOut + writeImpl(rest) };
      }
      if (afterKey === '\\') {
        resumeUrlAuthorityPreColon = false;
        drainingOpenedQuote = '';
        drainingNeedRedacted = false;
        drainingPendingBackslash = true;
        drainingMode =
          bestSpec.lower === 'authorization'
            ? 'pre_sep_auth'
            : bestSpec.isEnvKv
              ? 'pre_sep_env'
              : 'pre_sep_kv';
        return { handled: true, out: curPrefixOut + curText.slice(0, remKeyLen) };
      }
      if (/^(?:\\?["'])?\s*$/u.test(afterKey) && (remKeyLen > 0 || afterKey.length > 0)) {
        resumeUrlAuthorityPreColon = false;
        drainingOpenedQuote = '';
        drainingNeedRedacted = false;
        drainingMode =
          bestSpec.lower === 'authorization'
            ? 'pre_sep_auth'
            : bestSpec.isEnvKv
              ? 'pre_sep_env'
              : 'pre_sep_kv';
        return { handled: true, out: curPrefixOut + curText };
      }
    }
    // Check D: URL scheme before `://` / `:` / `:/`
    const schemeM = /(?:https?|wss?|ftp|socks5h?)$/iu.exec(savedTokenTail);
    if (schemeM && curText.startsWith(':')) {
      if (curText.startsWith('://')) {
        resumeUrlAuthorityPreColon = false;
        curPrefixOut += '://';
        drainingMode = 'url_authority_pre_colon';
        const res = processUrlAuthorityPreColon(curText.slice(3), curPrefixOut);
        if (res.done) return { handled: true, out: res.out };
        return { handled: false, text: res.text, prefixOut: res.prefixOut };
      }
      if (curText === ':' || curText === ':/') {
        resumeUrlAuthorityPreColon = false;
        drainingMode = 'token_url_colon';
        drainingTokenTail = curText;
        return { handled: true, out: curPrefixOut };
      }
    }
    return { handled: false, text: curText, prefixOut: curPrefixOut };
  };
  const stripSyntheticPrefix = (str) => {
    if (!suppressSyntheticPrefix || !str) return str;
    let matched = 0;
    while (
      matched < str.length &&
      matched < suppressSyntheticPrefix.length &&
      str[matched] === suppressSyntheticPrefix[matched]
    ) {
      matched++;
    }
    if (matched > 0) {
      suppressSyntheticPrefix = suppressSyntheticPrefix.slice(matched);
      return str.slice(matched);
    }
    if (str.startsWith('[redacted]')) {
      suppressSyntheticPrefix = '';
      return str.slice('[redacted]'.length);
    }
    suppressSyntheticPrefix = '';
    return str;
  };

  const resumeAfterUrlVariantCross = (nextRest, outPrefix) => {
    drainingUrlTail = '';
    drainingUrlFullTail = '';
    drainingTokenTail = '';
    drainingExitPrefix = '';
    drainingExitBuf = '';
    drainingExitScheme = '';
    if (!nextRest) {
      drainingMode = 'url_userinfo';
      return { done: true, out: outPrefix };
    }
    if (!/^[/\s?#@"'<>]/u.test(nextRest)) {
      const lead = URL_USERINFO_LEAD_RE.exec(nextRest);
      if (lead) {
        return finishUrlUserinfoDrain(lead[0], nextRest.slice(lead[0].length), outPrefix);
      }
    }
    drainingMode = '';
    return { done: false, text: nextRest, prefixOut: outPrefix };
  };

  const handleSchemeSlashVariantCross = (combined, crossEnd, outPrefix) => {
    const afterCross = combined.slice(crossEnd);
    const endedOnSchemeColon =
      crossEnd >= 2 &&
      combined[crossEnd - 1] === ':' &&
      URL_SCHEME_TAIL_RE.test(combined.slice(Math.max(0, crossEnd - 12), crossEnd));
    if (endedOnSchemeColon) {
      drainingUrlTail = '';
      drainingUrlFullTail = '';
      drainingTokenTail = '';
      drainingExitPrefix = '';
      drainingExitBuf = '';
      drainingExitScheme = '';
      if (!afterCross) {
        drainingMode = 'url_scheme_colon_cross';
        return { done: true, out: outPrefix };
      }
      if (afterCross === '/') {
        drainingMode = 'url_scheme_slash_cross';
        return { done: true, out: `${outPrefix}/` };
      }
      if (afterCross.startsWith('//')) {
        drainingMode = 'url_authority_pre_colon';
        const nextPrefix = `${outPrefix}//`;
        const afterSlashes = afterCross.slice(2);
        if (!afterSlashes) return { done: true, out: nextPrefix };
        return processUrlAuthorityPreColon(afterSlashes, nextPrefix);
      }
      return null;
    }
    const endedOnSchemeSlash =
      crossEnd >= 2 &&
      combined[crossEnd - 1] === '/' &&
      URL_SCHEME_TAIL_RE.test(combined.slice(Math.max(0, crossEnd - 13), crossEnd - 1));
    if (!endedOnSchemeSlash) return null;
    drainingUrlTail = '';
    drainingUrlFullTail = '';
    drainingTokenTail = '';
    drainingExitPrefix = '';
    drainingExitBuf = '';
    drainingExitScheme = '';
    if (!afterCross) {
      drainingMode = 'url_scheme_slash_cross';
      return { done: true, out: outPrefix };
    }
    if (afterCross.startsWith('/')) {
      drainingMode = 'url_authority_pre_colon';
      const nextPrefix = `${outPrefix}/`;
      const afterSlash = afterCross.slice(1);
      if (!afterSlash) return { done: true, out: nextPrefix };
      return processUrlAuthorityPreColon(afterSlash, nextPrefix);
    }
    return null;
  };

  const finishUrlUserinfoDrain = (consumed, rest, outPrefix) => {
    drainingUrlTail = (drainingUrlTail + consumed).slice(-12);
    drainingUrlFullTail = (drainingUrlFullTail + consumed).slice(-urlTailWindow);
    drainingTokenTail = (drainingTokenTail + consumed).slice(-48);
    if (!rest) {
      drainingMode = 'url_userinfo';
      return { done: true, out: outPrefix };
    }
    const schemeM = URL_SCHEME_TAIL_RE.exec(drainingUrlTail);
    if (schemeM && rest.startsWith('//')) {
      if (drainingUrlFullTail && variants.length > 0) {
        const combined = drainingUrlFullTail + rest;
        const cross = findVariantCrossingIndex(combined, drainingUrlFullTail.length);
        if (cross.crossEnd > drainingUrlFullTail.length) {
          const reentered = handleSchemeSlashVariantCross(combined, cross.crossEnd, outPrefix);
          if (reentered) return reentered;
          return resumeAfterUrlVariantCross(combined.slice(cross.crossEnd), outPrefix);
        }
        if (cross.partialStart < drainingUrlFullTail.length) {
          drainingMode = 'url_exit_hold';
          drainingExitPrefix = drainingUrlFullTail.slice(cross.partialStart);
          drainingExitBuf = rest;
          drainingExitScheme = schemeM[0];
          drainingUrlTail = '';
          drainingUrlFullTail = '';
          drainingTokenTail = '';
          return { done: true, out: outPrefix };
        }
      }
      drainingMode = '';
      drainingUrlTail = '';
      drainingUrlFullTail = '';
      drainingTokenTail = '';
      return { done: false, text: schemeM[0] + rest, prefixOut: outPrefix };
    }
    if (schemeM && rest === '/') {
      drainingMode = 'url_userinfo_slash';
      drainingUrlTail = schemeM[0];
      drainingTokenTail = '';
      return { done: true, out: outPrefix };
    }
    let nextRest = rest;
    if (drainingUrlFullTail && variants.length > 0) {
      const combined = drainingUrlFullTail + nextRest;
      const cross = findVariantCrossingIndex(combined, drainingUrlFullTail.length);
      if (cross.crossEnd > drainingUrlFullTail.length) {
        const reentered = handleSchemeSlashVariantCross(combined, cross.crossEnd, outPrefix);
        if (reentered) return reentered;
        return resumeAfterUrlVariantCross(combined.slice(cross.crossEnd), outPrefix);
      } else if (cross.partialStart < drainingUrlFullTail.length) {
        drainingMode = 'url_exit_hold';
        drainingExitPrefix = drainingUrlFullTail.slice(cross.partialStart);
        drainingExitBuf = nextRest;
        drainingExitScheme = '';
        drainingUrlTail = '';
        drainingUrlFullTail = '';
        drainingTokenTail = '';
        return { done: true, out: outPrefix };
      }
    }
    if (URL_SCHEME_SLASH_TAIL_RE.test(drainingUrlTail) && nextRest.startsWith('/')) {
      drainingMode = 'url_authority_pre_colon';
      drainingUrlTail = '';
      drainingUrlFullTail = '';
      drainingTokenTail = '';
      const nextPrefix = `${outPrefix}/`;
      const afterSlash = nextRest.slice(1);
      if (!afterSlash) return { done: true, out: nextPrefix };
      return processUrlAuthorityPreColon(afterSlash, nextPrefix);
    }
    let savedTail = drainingTokenTail;
    drainingMode = '';
    drainingUrlTail = '';
    drainingUrlFullTail = '';
    drainingTokenTail = '';
    if (savedTail.endsWith('\\') && (nextRest[0] === '"' || nextRest[0] === "'")) {
      savedTail = savedTail.slice(0, -1);
      nextRest = `\\${nextRest}`;
    }
    if (savedTail && nextRest) {
      const rec = recoverTokenDrainExit(savedTail, nextRest, outPrefix);
      if (rec.handled) return { done: true, out: rec.out };
      return { done: false, text: rec.text, prefixOut: rec.prefixOut };
    }
    return { done: false, text: nextRest, prefixOut: outPrefix };
  };
  const prevCharFor = (outPrefix) => (outPrefix ? outPrefix[outPrefix.length - 1] : lastEmittedChar);
  const redactSegment = (segment, outPrefix) =>
    redactWithVariantsAndBoundary(segment, variants, prevCharFor(outPrefix));

  const expandHoldForNestedScheme = (str, hold) => {
    if (hold <= 0 || hold >= str.length) return hold;
    const split = str.length - hold;
    const winStart = Math.max(0, split - 10);
    const winEnd = Math.min(str.length, split + 10);
    const win = str.slice(winStart, winEnd).toLowerCase();
    for (const scheme of URL_SCHEME_PREFIXES) {
      for (const needle of [scheme, scheme.slice(0, -1), scheme.slice(0, -2)]) {
        let idx = win.indexOf(needle);
        while (idx !== -1) {
          const absStart = winStart + idx;
          const absEnd = absStart + needle.length;
          if (
            (absStart < split && absEnd > split) ||
            (absStart < split && absEnd === split && (str[split] === '/' || str[split] === ':'))
          ) {
            return adjustHoldForKnownVariants(str, str.length - absStart);
          }
          idx = win.indexOf(needle, idx + 1);
        }
      }
    }
    return hold;
  };

  const emitUrlAuthoritySegment = (buf, outPrefix) => {
    const vHold = computeVariantTailHold(buf, variants);
    const g = computeGenericTailHold(buf, { skipUrlAuthority: true, prevCharBeforeRaw: prevCharFor(outPrefix), slashVariants });
    if (g.overflowStart !== -1 && vHold < buf.length - g.overflowStart) {
      pending = '';
      drainingMode = g.overflowMode || 'token';
      resumeUrlAuthorityPreColon = true;
      drainingNeedRedacted = false;
      drainingOpenedQuote = '';
      if (g.overflowMode === 'pre_sep_env' || g.overflowMode === 'pre_sep_kv' || g.overflowMode === 'pre_sep_auth') {
        return outPrefix + redactSegment(buf, outPrefix);
      }
      const splitAt = g.overflowValueStart >= 0 ? g.overflowValueStart : buf.length;
      if (g.overflowMode === 'ws_then_auth' || g.overflowMode === 'ws_then_token' || g.overflowMode === 'ws_then_env') {
        const beforeSplit = buf.slice(0, splitAt);
        const openQuoteM = /(["'])\s*$/u.exec(beforeSplit);
        if (openQuoteM) {
          drainingOpenedQuote = openQuoteM[1];
        }
        if (g.overflowMode === 'ws_then_auth' && splitAt < buf.length) {
          drainingAuthRaw = buf.slice(splitAt);
          drainingAuthPrefix = drainingAuthRaw.toLowerCase();
          drainingNeedRedacted = true;
          drainingOpenedQuote = '';
          return outPrefix + redactBeforeOverflowSplit(buf, splitAt, outPrefix, { alreadyAppendingRedacted: false });
        }
        if (buf.endsWith('\\')) {
          drainingPendingBackslash = true;
          drainingNeedRedacted = true;
          return outPrefix + redactBeforeOverflowSplit(buf, buf.length - 1, outPrefix, { alreadyAppendingRedacted: false });
        }
        drainingNeedRedacted = true;
        return outPrefix + redactBeforeOverflowSplit(buf, splitAt, outPrefix, { alreadyAppendingRedacted: false });
      }
      if (drainingMode === 'env' && buf.endsWith('\\')) {
        drainingPendingBackslash = true;
      }
      const tailVal = buf.slice(splitAt);
      if (
        (drainingMode === 'token' || drainingMode === 'env') &&
        tailVal.length > 0 &&
        /^b(?:e(?:a(?:r(?:e(?:r)?)?)?)?)?$/iu.test(tailVal)
      ) {
        drainingMode = drainingMode === 'env' ? 'ws_then_env' : 'ws_then_token';
        drainingBearerBuf = tailVal;
        drainingNeedRedacted = true;
        drainingOpenedQuote = '';
        return outPrefix + redactBeforeOverflowSplit(buf, splitAt, outPrefix, { alreadyAppendingRedacted: false });
      }
      if (tracksTokenTail(drainingMode)) {
        drainingTokenTail = (drainingPendingBackslash ? tailVal.slice(0, -1) : tailVal).slice(-48);
      } else {
        drainingTokenTail = '';
      }
      return `${outPrefix}${redactBeforeOverflowSplit(buf, splitAt, outPrefix, { alreadyAppendingRedacted: true })}[redacted]`;
    }
    const hold = expandHoldForNestedScheme(buf, adjustHoldForKnownVariants(buf, Math.max(vHold, g.hold)));
    if (hold === 0) {
      pending = '';
      return outPrefix + redactSegment(buf, outPrefix);
    }
    pending = buf.slice(buf.length - hold);
    return outPrefix + redactSegment(buf.slice(0, buf.length - hold), outPrefix);
  };

  const processUrlAuthorityPreColon = (inputText, outPrefix) => {
    let cur = inputText;
    if (pending) {
      cur = pending + cur;
      pending = '';
    }
    const maskedCur = slashVariants.length > 0 ? maskSlashVariantsForUrlHold(cur, slashVariants) : cur;
    const delimIdx = maskedCur.search(/[/\s?#@"'<>]/u);
    const colonIdx = maskedCur.indexOf(':');
    if (colonIdx === -1 && delimIdx === -1) {
      if (slashVariants.length > 0 && computeVariantTailHold(cur, slashVariants) > 0) {
        return { done: true, out: emitUrlAuthoritySegment(cur, outPrefix) };
      }
      return { done: true, out: emitUrlAuthoritySegment(cur, outPrefix) };
    }
    if (delimIdx !== -1 && (colonIdx === -1 || delimIdx < colonIdx)) {
      drainingMode = '';
      return { done: false, text: cur, prefixOut: outPrefix };
    }
    const cross = findVariantCrossingIndex(cur, colonIdx);
    if (cross.crossStart < Infinity) {
      const redactedHead = redactSegment(cur.slice(0, cross.crossEnd), outPrefix);
      const afterCross = cur.slice(cross.crossEnd);
      const nextPrefix = outPrefix + redactedHead;
      const reentered = handleSchemeSlashVariantCross(cur, cross.crossEnd, nextPrefix);
      if (reentered) return reentered;
      if (/^[/\s?#@"'<>]/u.test(afterCross)) {
        drainingMode = '';
        return { done: false, text: afterCross, prefixOut: nextPrefix };
      }
      const crossedAfterColon = cur.slice(colonIdx + 1, cross.crossEnd);
      const looksLikePortSpan = /^\d*$/u.test(crossedAfterColon);
      if (!afterCross) {
        if (looksLikePortSpan) {
          drainingPortBuf = '';
          drainingMode = 'url_port_or_userinfo';
          return { done: true, out: nextPrefix };
        }
        drainingUrlTail = '';
        drainingUrlFullTail = '';
        drainingMode = 'url_userinfo';
        return { done: true, out: nextPrefix };
      }
      if (looksLikePortSpan) {
        if (/^\d{0,5}$/u.test(afterCross)) {
          drainingPortBuf = afterCross;
          drainingMode = 'url_port_or_userinfo';
          return { done: true, out: nextPrefix };
        }
        if (/^(\d{0,5})([/\s?#"'<>])/u.test(afterCross)) {
          drainingMode = '';
          return { done: false, text: afterCross, prefixOut: nextPrefix };
        }
      }
      drainingUrlTail = '';
      drainingUrlFullTail = '';
      const lead = URL_USERINFO_LEAD_RE.exec(afterCross);
      if (lead) {
        return finishUrlUserinfoDrain(lead[0], afterCross.slice(lead[0].length), nextPrefix);
      }
      drainingMode = '';
      return { done: false, text: afterCross, prefixOut: nextPrefix };
    }
    if (cross.partialStart < Infinity) {
      const hold = expandHoldForNestedScheme(cur, adjustHoldForKnownVariants(cur, cur.length - cross.partialStart));
      pending = cur.slice(cur.length - hold);
      return { done: true, out: outPrefix + redactSegment(cur.slice(0, cur.length - hold), outPrefix) };
    }
    const rawBeforeColon = cur.slice(0, colonIdx);
    const beforeColon = redactSegment(rawBeforeColon, outPrefix);
    const afterColon = cur.slice(colonIdx + 1);
    const kvBeforeColon = findTrailingKvSpec(rawBeforeColon);
    if (kvBeforeColon && (afterColon === '' || afterColon === '\\' || /^(?:\s|\\?["'])/u.test(afterColon))) {
      const head = `${outPrefix}${beforeColon}:`;
      drainingUrlTail = '';
      drainingUrlFullTail = '';
      drainingTokenTail = '';
      drainingOpenedQuote = '';
      drainingAuthPrefix = '';
      drainingAuthRaw = '';
      drainingMode =
        kvBeforeColon.lower === 'authorization'
          ? 'ws_then_auth'
          : kvBeforeColon.isEnvKv
            ? 'ws_then_env'
            : 'ws_then_token';
      drainingNeedRedacted = true;
      if (afterColon === '\\') {
        drainingPendingBackslash = true;
        return { done: true, out: head };
      }
      if (!afterColon) return { done: true, out: head };
      lastEmittedChar = ':';
      return { done: true, out: head + writeImpl(afterColon) };
    }
    if (/^\d{0,5}$/u.test(afterColon)) {
      drainingTokenTail = cur.slice(Math.max(0, colonIdx - 48), colonIdx);
      drainingPortBuf = `:${afterColon}`;
      drainingMode = 'url_port_or_userinfo';
      return { done: true, out: outPrefix + beforeColon };
    }
    const portThenDelim = /^(\d{0,5})([/\s?#"'<>])/u.exec(afterColon);
    if (portThenDelim) {
      drainingMode = '';
      drainingTokenTail = '';
      if (portThenDelim[1] === '' && (afterColon.startsWith('//') || afterColon === '/')) {
        const schemeM = /(?:https?|wss?|ftp|socks5h?)$/iu.exec(rawBeforeColon);
        if (schemeM) {
          const splitIdx = colonIdx - schemeM[0].length;
          return {
            done: false,
            text: cur.slice(splitIdx),
            prefixOut: outPrefix + redactSegment(rawBeforeColon.slice(0, splitIdx), outPrefix),
          };
        }
      }
      return { done: false, text: cur.slice(colonIdx), prefixOut: outPrefix + beforeColon };
    }
    const nextPrefix = `${outPrefix}${beforeColon}:[redacted]`;
    drainingUrlTail = '';
    drainingUrlFullTail = '';
    drainingTokenTail = cur.slice(Math.max(0, colonIdx - 48), colonIdx + 1);
    const lead = URL_USERINFO_LEAD_RE.exec(afterColon);
    if (lead) {
      return finishUrlUserinfoDrain(lead[0], afterColon.slice(lead[0].length), nextPrefix);
    }
    drainingMode = '';
    drainingTokenTail = '';
    return { done: false, text: afterColon, prefixOut: nextPrefix };
  };

  const writeImpl = (chunk) => {
      let text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      if (!text) return '';
      let prefixOut = '';
      if (drainingMode === 'url_exit_hold') {
        const combined = drainingExitPrefix + drainingExitBuf + text;
        const cross = findVariantCrossingIndex(combined, drainingExitPrefix.length);
        if (cross.crossEnd > drainingExitPrefix.length) {
          const reentered = handleSchemeSlashVariantCross(combined, cross.crossEnd, prefixOut);
          if (reentered) {
            if (reentered.done) return reentered.out;
            prefixOut = reentered.prefixOut;
            text = reentered.text;
          } else {
            const res = resumeAfterUrlVariantCross(combined.slice(cross.crossEnd), prefixOut);
            if (res.done) return res.out;
            prefixOut = res.prefixOut;
            text = res.text;
          }
        } else if (cross.partialStart < drainingExitPrefix.length) {
          drainingExitBuf += text;
          return prefixOut;
        } else {
          const fullBuf = drainingExitBuf + text;
          text = drainingExitScheme && fullBuf.startsWith('//') ? drainingExitScheme + fullBuf : fullBuf;
          drainingMode = '';
          drainingExitPrefix = '';
          drainingExitBuf = '';
          drainingExitScheme = '';
        }
      }
      if (drainingMode === 'url_userinfo_slash') {
        const savedScheme = drainingUrlTail;
        const savedFullTail = drainingUrlFullTail;
        drainingMode = '';
        drainingUrlTail = '';
        drainingUrlFullTail = '';
        if (savedFullTail && variants.length > 0) {
          const slashRest = `/${text}`;
          const combined = savedFullTail + slashRest;
          const cross = findVariantCrossingIndex(combined, savedFullTail.length);
          if (cross.crossEnd > savedFullTail.length) {
            const reentered = handleSchemeSlashVariantCross(combined, cross.crossEnd, prefixOut);
            if (reentered) {
              if (reentered.done) return reentered.out;
              prefixOut = reentered.prefixOut;
              text = reentered.text;
            } else {
              const res = resumeAfterUrlVariantCross(combined.slice(cross.crossEnd), prefixOut);
              if (res.done) return res.out;
              prefixOut = res.prefixOut;
              text = res.text;
            }
          } else if (cross.partialStart < savedFullTail.length) {
            drainingMode = 'url_exit_hold';
            drainingExitPrefix = savedFullTail.slice(cross.partialStart);
            drainingExitBuf = slashRest;
            drainingExitScheme = savedScheme;
            return prefixOut;
          } else if (text.startsWith('/')) {
            text = `${savedScheme}/${text}`;
          } else {
            prefixOut += '/';
          }
        } else if (text.startsWith('/')) {
          text = `${savedScheme}/${text}`;
        } else {
          prefixOut += '/';
        }
      }
      if (drainingMode === 'url_scheme_slash_cross') {
        drainingMode = '';
        if (text.startsWith('/')) {
          drainingMode = 'url_authority_pre_colon';
          const nextPrefix = `${prefixOut}/`;
          const afterSlash = text.slice(1);
          if (!afterSlash) return nextPrefix;
          const res = processUrlAuthorityPreColon(afterSlash, nextPrefix);
          if (res.done) return res.out;
          prefixOut = res.prefixOut;
          text = res.text;
        }
      }
      if (drainingMode === 'url_scheme_colon_cross') {
        drainingMode = '';
        if (text.startsWith('//')) {
          drainingMode = 'url_authority_pre_colon';
          const nextPrefix = `${prefixOut}//`;
          const afterSlashes = text.slice(2);
          if (!afterSlashes) return nextPrefix;
          const res = processUrlAuthorityPreColon(afterSlashes, nextPrefix);
          if (res.done) return res.out;
          prefixOut = res.prefixOut;
          text = res.text;
        } else if (text === '/') {
          drainingMode = 'url_scheme_slash_cross';
          return `${prefixOut}/`;
        } else if (!text.startsWith('/')) {
          if (/^\d{0,5}$/u.test(text)) {
            drainingMode = 'url_port_or_userinfo';
            drainingPortBuf = text;
            return prefixOut;
          }
          if (!/^(\d{0,5})([/\s?#"'<>])/u.test(text)) {
            drainingUrlTail = '';
            drainingUrlFullTail = '';
            const lead = URL_USERINFO_LEAD_RE.exec(text);
            if (lead) {
              const res = finishUrlUserinfoDrain(lead[0], text.slice(lead[0].length), prefixOut);
              if (res.done) return res.out;
              prefixOut = res.prefixOut;
              text = res.text;
            }
          }
        }
      }
      if (drainingMode === 'token_url_colon') {
        const combined = drainingTokenTail + text;
        drainingTokenTail = '';
        drainingMode = '';
        if (combined === ':' || combined === ':/') {
          drainingMode = 'token_url_colon';
          drainingTokenTail = combined;
          return prefixOut;
        }
        if (combined.startsWith('://')) {
          prefixOut += '://';
          drainingMode = 'url_authority_pre_colon';
          const res = processUrlAuthorityPreColon(combined.slice(3), prefixOut);
          if (res.done) return res.out;
          text = res.text;
          prefixOut = res.prefixOut;
        } else {
          text = combined;
        }
      }
      if (!drainingMode && resumeUrlAuthorityPreColon) {
        resumeUrlAuthorityPreColon = false;
        if (!/^[/\s?#@"'<>]/u.test(text)) {
          drainingMode = 'url_authority_pre_colon';
        }
      }

      // If a KV/env key overflowed with >512 spaces BEFORE `:`/`=`, preserve whitespace/optional closing quote
      // until the separator arrives (or release cleanly if normal prose follows).
      if (drainingMode === 'pre_sep_env' || drainingMode === 'pre_sep_kv' || drainingMode === 'pre_sep_auth') {
        if (drainingPendingBackslashes) {
          text = drainingPendingBackslashes + text;
          drainingPendingBackslashes = '';
        }
        if (drainingPendingBackslash) {
          text = `\\${text}`;
          drainingPendingBackslash = false;
        }
        const ws = /^\s+/u.exec(text);
        if (ws) {
          prefixOut += ws[0];
          text = text.slice(ws[0].length);
          if (!text) return prefixOut;
        }
        if (text === '\\') {
          drainingPendingBackslash = true;
          return prefixOut;
        }
        const q = /^(?:\\?["'])/u.exec(text);
        if (q) {
          prefixOut += q[0];
          text = text.slice(q[0].length);
          const ws2 = /^\s+/u.exec(text);
          if (ws2) {
            prefixOut += ws2[0];
            text = text.slice(ws2[0].length);
          }
          if (!text) return prefixOut;
        }
        if (text[0] === ':' || text[0] === '=') {
          prefixOut += text[0];
          text = text.slice(1);
          drainingMode =
            drainingMode === 'pre_sep_env'
              ? 'ws_then_env'
              : drainingMode === 'pre_sep_auth'
                ? 'ws_then_auth'
                : 'ws_then_token';
          drainingNeedRedacted = true;
          drainingOpenedQuote = '';
          if (!text) return prefixOut;
        } else {
          drainingMode = '';
          // Normal text following key name (e.g. `api_key <600sp> is not configured`) — fall through untouched.
        }
      }

      // If a >512-char URL authority overflowed before `:`, watch for either a delimiter (no userinfo)
      // or `:` (possible port or userinfo password), while STILL holding back partial secret variants/tokens!
      if (drainingMode === 'url_authority_pre_colon') {
        const res = processUrlAuthorityPreColon(text, prefixOut);
        if (res.done) return res.out;
        text = res.text;
        prefixOut = res.prefixOut;
      }

      if (drainingMode === 'url_port_or_userinfo') {
        const maxPortBufLen = drainingPortBuf.startsWith(':') ? 6 : 5;
        const maxMoreDigits = Math.max(0, maxPortBufLen - drainingPortBuf.length);
        const digitsM = maxMoreDigits > 0 ? /^(\d+)/u.exec(text) : null;
        if (digitsM) {
          const take = Math.min(digitsM[1].length, maxMoreDigits);
          drainingPortBuf += digitsM[1].slice(0, take);
          text = text.slice(take);
          if (!text) return prefixOut;
        }
        if (/^[/\s?#"'<>]/u.test(text)) {
          const savedPortPrefix = drainingTokenTail;
          drainingTokenTail = '';
          const portCombined = drainingPortBuf + text;
          drainingPortBuf = '';
          drainingMode = '';
          if (savedPortPrefix && portCombined.startsWith(':')) {
            const rec = recoverTokenDrainExit(savedPortPrefix, portCombined, prefixOut);
            if (rec.handled) return rec.out;
            text = rec.text;
            prefixOut = rec.prefixOut;
          } else {
            text = portCombined;
          }
        } else {
          drainingUrlFullTail = drainingPortBuf.slice(-urlTailWindow);
          drainingTokenTail = (drainingTokenTail + drainingPortBuf).slice(-48);
          drainingPortBuf = '';
          drainingUrlTail = '';
          prefixOut += ':[redacted]';
          const lead = URL_USERINFO_LEAD_RE.exec(text);
          if (lead) {
            const drained = finishUrlUserinfoDrain(lead[0], text.slice(lead[0].length), prefixOut);
            if (drained.done) return drained.out;
            text = drained.text;
            prefixOut = drained.prefixOut;
          } else {
            drainingMode = '';
            drainingTokenTail = '';
          }
        }
      }

      if (drainingMode === 'ws_then_auth') {
        if (drainingPendingBackslashes) {
          text = drainingPendingBackslashes + text;
          drainingPendingBackslashes = '';
        }
        if (drainingPendingBackslash) {
          text = `\\${text}`;
          drainingPendingBackslash = false;
        }
        if (drainingAuthPrefix === '') {
          const ws = /^\s+/u.exec(text);
          if (ws) {
            if (drainingNeedRedacted) prefixOut += ws[0];
            text = text.slice(ws[0].length);
            if (!text) return prefixOut;
          }
          if (text === '\\') {
            drainingPendingBackslash = true;
            return prefixOut;
          }
          if (drainingOpenedQuote && (text.startsWith(drainingOpenedQuote) || text.startsWith(`\\${drainingOpenedQuote}`))) {
            // Empty quoted value (`Authorization: ""next=...`) — close quote and exit draining cleanly.
            if (drainingAuthPending) {
              prefixOut += redactSegment(drainingAuthPending, prefixOut);
              drainingAuthPending = '';
      drainingAuthWasBearer = false;
            }
            drainingMode = '';
            drainingOpenedQuote = '';
            drainingNeedRedacted = false;
          } else if (!drainingOpenedQuote) {
            const quote = /^(?:\\?["'])/u.exec(text);
            if (quote) {
              if (drainingNeedRedacted) {
                if (hasAuthVariant) drainingAuthPending += quote[0];
                else prefixOut += quote[0];
              }
              drainingOpenedQuote = quote[0].slice(-1);
              text = text.slice(quote[0].length);
              const wsAfter = /^\s+/u.exec(text);
              if (wsAfter) {
                if (drainingNeedRedacted) {
                  if (hasAuthVariant) drainingAuthPending += wsAfter[0];
                  else prefixOut += wsAfter[0];
                }
                text = text.slice(wsAfter[0].length);
              }
              if (!text) return prefixOut;
              if (text === '\\') {
                drainingPendingBackslash = true;
                return prefixOut;
              }
              if (text.startsWith(drainingOpenedQuote) || text.startsWith(`\\${drainingOpenedQuote}`)) {
                if (drainingAuthPending) {
                  prefixOut += redactSegment(drainingAuthPending, prefixOut);
                  drainingAuthPending = '';
      drainingAuthWasBearer = false;
                }
                drainingMode = '';
                drainingOpenedQuote = '';
                drainingNeedRedacted = false;
              }
            }
          }
        }
        if (drainingMode === 'ws_then_auth') {
          let pos = 0;
          let transitioned = false;
          while (pos < text.length) {
            const ch = text[pos];
            if (AUTH_SCHEMES.includes(drainingAuthPrefix) && /\s/u.test(ch)) {
              const afterAuth = text.slice(pos);
              const authWs = /^\s+/u.exec(afterAuth);
              if (drainingNeedRedacted) {
                if (hasAuthVariant) {
                  drainingAuthPending += drainingAuthRaw + (authWs ? authWs[0] : '');
                } else {
                  prefixOut += redactSegment(drainingAuthRaw, prefixOut);
                  if (authWs) prefixOut += authWs[0];
                }
              }
              drainingAuthPrefix = '';
              drainingAuthRaw = '';
              text = afterAuth.slice(authWs ? authWs[0].length : 0);
              drainingMode = 'ws_then_token';
              transitioned = true;
              break;
            }
            if (/[A-Za-z]/u.test(ch)) {
              const candidate = drainingAuthPrefix + ch.toLowerCase();
              if (AUTH_SCHEMES.some((s) => s.startsWith(candidate))) {
                drainingAuthPrefix = candidate;
                drainingAuthRaw += ch;
                drainingOpenedQuote = '';
                pos++;
                continue;
              }
            }
            if (drainingOpenedQuote && pos === 0 && ch === drainingOpenedQuote) {
              if (drainingAuthPending) {
                prefixOut += redactSegment(drainingAuthPending, prefixOut);
                drainingAuthPending = '';
      drainingAuthWasBearer = false;
              }
              drainingMode = '';
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
              drainingAuthRaw = '';
              transitioned = true;
              break;
            }
            drainingAuthPrefix = '';
            drainingAuthRaw = '';
            drainingOpenedQuote = '';
            if (drainingAuthPending) {
              const rawPend = drainingAuthPending;
              drainingAuthPending = '';
      drainingAuthWasBearer = false;
              const redPend = redactSegment(rawPend, prefixOut);
              prefixOut += redPend;
              if (redPend !== rawPend && /\[redacted\]\s*$/u.test(redPend)) {
                drainingNeedRedacted = false;
              }
            }
            if (drainingNeedRedacted) {
              prefixOut += '[redacted]';
              drainingNeedRedacted = false;
            }
            text = text.slice(pos);
            drainingMode = 'token';
            transitioned = true;
            break;
          }
          if (!transitioned) {
            return prefixOut;
          }
          if (!text && !drainingAuthPending) return prefixOut;
        }
      }

      // If a >512-char generic token overflowed on a previous chunk, silently consume
      // contiguous token characters until the first delimiter so trailing bytes never leak.
      if (drainingMode === 'ws_then_token' || drainingMode === 'ws_then_env' || drainingMode === 'auth_tail_token' || drainingMode === 'auth_tail_env') {
        let skipAuthPendingOnce = false;
        if (drainingPendingBackslashes) {
          text = drainingPendingBackslashes + text;
          drainingPendingBackslashes = '';
        }
        if (drainingPendingBackslash) {
          text = `\\${text}`;
          drainingPendingBackslash = false;
        }
        if (drainingAuthPending) {
          const wsPend = /^\s+/u.exec(text);
          if (wsPend) {
            drainingAuthPending += wsPend[0];
            text = text.slice(wsPend[0].length);
            const maxPendLen = Math.max(32, maxVariantLen + 16);
            if (drainingAuthPending.length > maxPendLen) {
              const overflowLead = drainingAuthPending.slice(0, drainingAuthPending.length - maxPendLen);
              const safeWs = /^\s+/u.exec(overflowLead);
              if (safeWs) {
                prefixOut += safeWs[0];
                drainingAuthPending = drainingAuthPending.slice(safeWs[0].length);
              }
            }
          }
          if (!text) return prefixOut;
          if (text === '\\') {
            if (hasAuthVariant && /^\\?["']\s*\\*$/u.test(drainingAuthPending)) {
              drainingAuthPending += '\\';
              return prefixOut;
            }
            drainingPendingBackslash = true;
            return prefixOut;
          }
          if (!drainingOpenedQuote) {
            const qPend = /^(?:\\?["'])/u.exec(text);
            if (qPend) {
              drainingAuthPending += qPend[0];
              drainingOpenedQuote = qPend[0].slice(-1);
              text = text.slice(qPend[0].length);
            }
          }
          const maxPendExtend = Math.max(32, maxVariantLen * 2);
          const hasStrictVariantPrefix = (str) =>
            variants.some((v) => v && v.length > str.length && v.startsWith(str));
          const canPendExtend = (str) =>
            canExtendAuthVariant(str) || (hasAuthVariant && /^\\?["']\s*\\*$/u.test(str));
          while (text && drainingAuthPending.length < maxPendExtend && canPendExtend(drainingAuthPending)) {
            if (
              variants.some((v) => v && drainingAuthPending.endsWith(v)) &&
              !hasStrictVariantPrefix(drainingAuthPending)
            ) {
              break;
            }
            const nextCand = drainingAuthPending + text[0];
            const allowBsVarAfterQuote =
              hasAuthVariant &&
              /^\\?["']\s*\\*$/u.test(drainingAuthPending) &&
              (text[0] === '\\' || variants.some((v) => v && v.startsWith(text[0])));
            if (
              allowBsVarAfterQuote ||
              canExtendAuthVariant(nextCand) ||
              variants.some((v) => v && nextCand.endsWith(v))
            ) {
              drainingAuthPending = nextCand;
              text = text.slice(1);
            } else {
              break;
            }
          }
          if (!text && drainingAuthPending.length < maxPendExtend && canPendExtend(drainingAuthPending)) {
            return prefixOut;
          }
          const rawPend = drainingAuthPending;
          drainingAuthPending = '';
          drainingAuthWasBearer = false;
          const redPend = redactSegment(rawPend, prefixOut);
          if (redPend !== rawPend && /\[redacted\]/u.test(redPend)) {
            let emitPend = redPend;
            if (drainingMode === 'ws_then_env') {
              emitPend = emitPend.replace(/^(\\?["']\s*)?\\+\[redacted\]$/u, '$1[redacted]');
            }
            if (!drainingNeedRedacted && emitPend.startsWith('[redacted]')) {
              emitPend = emitPend.slice('[redacted]'.length);
            }
            prefixOut += emitPend;
            const leadQuoteM = /^(?:\\?(["']))/u.exec(rawPend);
            const activeQuote = drainingOpenedQuote || (leadQuoteM ? leadQuoteM[1] : '');
            const quoteCount = activeQuote ? rawPend.split(activeQuote).length - 1 : 0;
            const hasClosedAuthQuote = quoteCount >= 2;
            const isEmptyQuotedAuthArg = /(?:bearer|basic|token)\s+(?:\\?"\\?"|\\?'\\?')\s*$/iu.test(rawPend);
            const isUnquotedAuthScheme = quoteCount === 0 && /(?:bearer|basic|token)\s*$/iu.test(rawPend);
            const isQuotedAuthScheme = quoteCount <= 1 && /["']\s*$/u.test(rawPend);
            const wasEnvDrain = drainingMode === 'ws_then_env';
            drainingAuthWasBearer = /(?:^|["'\s\\])bearer(?:\s*\\?["']|\s*$)/iu.test(rawPend);
            if (isEmptyQuotedAuthArg) {
              drainingMode = '';
              drainingTokenTail = '';
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
            } else if (wasEnvDrain && /\[redacted\]$/u.test(redPend)) {
              drainingMode = 'auth_tail_env';
              drainingTokenTail = '';
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
            } else if (hasClosedAuthQuote || isUnquotedAuthScheme || isQuotedAuthScheme) {
              drainingMode = 'auth_tail_token';
              drainingTokenTail = '';
              drainingOpenedQuote = isQuotedAuthScheme && quoteCount === 1 ? activeQuote : '';
              drainingNeedRedacted = !/\[redacted\]$/u.test(redPend);
            } else {
              drainingNeedRedacted = !/["']\s*$/u.test(rawPend) && !/\[redacted\]$/u.test(redPend);
            }
          } else {
            text = rawPend + text;
            drainingOpenedQuote = '';
            skipAuthPendingOnce = true;
          }
          if (!text) return prefixOut;
        }
        if (drainingMode === 'auth_tail_env') {
          if (drainingAuthWasBearer && text === '\\') {
            drainingPendingBackslash = true;
            return prefixOut;
          }
          const qAuthM = drainingAuthWasBearer ? /^(?:\\?["'])/u.exec(text) : null;
          if (qAuthM) {
            prefixOut += qAuthM[0];
            text = text.slice(qAuthM[0].length);
            drainingMode = 'auth_tail_token';
            drainingNeedRedacted = true;
            drainingAuthWasBearer = false;
          } else if (/^\s/u.test(text)) {
            if (drainingAuthWasBearer) {
              drainingMode = 'auth_tail_token';
              drainingNeedRedacted = true;
            } else {
              drainingMode = '';
            }
            drainingAuthWasBearer = false;
          } else if (/^[^\s"']/u.test(text)) {
            if (hasAuthVariant && /^\\+$/u.test(text)) {
              drainingPendingBackslashes += text;
              return prefixOut;
            }
            const bsVarM = /^(\\*)(.)/u.exec(text);
            if (
              hasAuthVariant &&
              bsVarM &&
              variants.some(
                (v) => v && (v.startsWith(bsVarM[2]) || (bsVarM[1] && v.startsWith(text[0]))),
              )
            ) {
              drainingMode = 'ws_then_env';
              drainingAuthPending = bsVarM[1] + bsVarM[2];
              drainingNeedRedacted = false;
              drainingAuthWasBearer = false;
              const rem = text.slice(drainingAuthPending.length);
              return rem ? prefixOut + writeImpl(rem) : prefixOut;
            }
            drainingMode = 'env';
            drainingNeedRedacted = false;
            drainingAuthWasBearer = false;
          } else {
            drainingMode = '';
            drainingAuthWasBearer = false;
          }
        }
        if (drainingMode === 'auth_tail_token') {
          if (
            drainingOpenedQuote &&
            !drainingTokenTail &&
            (text.startsWith(drainingOpenedQuote) || text.startsWith(`\\${drainingOpenedQuote}`))
          ) {
            drainingMode = '';
            drainingOpenedQuote = '';
            drainingNeedRedacted = false;
          }
          if (drainingMode === 'auth_tail_token' && !drainingTokenTail) {
            const wsAuth = /^\s+/u.exec(text);
            if (wsAuth) {
              prefixOut += wsAuth[0];
              text = text.slice(wsAuth[0].length);
              drainingNeedRedacted = true;
              if (!text) return prefixOut;
            }
            if (drainingNeedRedacted && !drainingOpenedQuote) {
              if (text === '\\') {
                drainingPendingBackslash = true;
                return prefixOut;
              }
              const qTokM = /^(?:\\?["'])/u.exec(text);
              if (qTokM) {
                prefixOut += qTokM[0];
                drainingOpenedQuote = qTokM[0].slice(-1);
                text = text.slice(qTokM[0].length);
                const wsAfterQ = /^\s+/u.exec(text);
                if (wsAfterQ) {
                  prefixOut += wsAfterQ[0];
                  text = text.slice(wsAfterQ[0].length);
                }
                if (!text) return prefixOut;
                if (text.startsWith(drainingOpenedQuote) || text.startsWith(`\\${drainingOpenedQuote}`)) {
                  drainingMode = '';
                  drainingOpenedQuote = '';
                  drainingNeedRedacted = false;
                }
              }
            }
          }
          if (drainingMode !== 'auth_tail_token') {
            // Exited on closing quote; fall through to normal handling below.
          } else {
          const tokM = /^[A-Za-z0-9._~+/=%-]+/u.exec(text);
          if (tokM) {
            drainingTokenTail += tokM[0];
            text = text.slice(tokM[0].length);
            if (drainingTokenTail.length >= 8) {
              if (drainingNeedRedacted) prefixOut += '[redacted]';
              drainingTokenTail = '';
              drainingNeedRedacted = false;
              drainingMode = 'token';
              if (!text) return prefixOut;
            } else if (!text) {
              return prefixOut;
            } else {
              if (!drainingNeedRedacted) {
                const redTail = redactSegment(drainingTokenTail, prefixOut);
                if (redTail.startsWith('[redacted]')) {
                  prefixOut += redTail.slice('[redacted]'.length);
                } else {
                  text = drainingTokenTail + text;
                }
              } else {
                text = drainingTokenTail + text;
              }
              drainingTokenTail = '';
              drainingNeedRedacted = false;
              drainingMode = '';
            }
          } else {
            if (drainingTokenTail) {
              if (drainingTokenTail.length >= 8) {
                if (drainingNeedRedacted) prefixOut += '[redacted]';
              } else if (!drainingNeedRedacted) {
                const redTail = redactSegment(drainingTokenTail, prefixOut);
                if (redTail.startsWith('[redacted]')) {
                  prefixOut += redTail.slice('[redacted]'.length);
                } else {
                  text = drainingTokenTail + text;
                }
              } else {
                text = drainingTokenTail + text;
              }
              drainingTokenTail = '';
            }
            drainingNeedRedacted = false;
            drainingMode = '';
          }
          }
        }
        if ((drainingMode === 'ws_then_token' || drainingMode === 'ws_then_env') && drainingBearerBuf) {
          let bPos = 0;
          let handledBearer = false;
          while (bPos < text.length) {
            const ch = text[bPos];
            const cand = drainingBearerBuf + ch;
            if ('bearer'.startsWith(cand.toLowerCase())) {
              drainingBearerBuf = cand;
              bPos++;
              continue;
            }
            if (drainingBearerBuf.toLowerCase() === 'bearer' && /\s/u.test(ch)) {
              if (drainingMode === 'ws_then_env') {
                if (drainingNeedRedacted) prefixOut += '[redacted]';
                suppressSyntheticPrefix = drainingBearerBuf;
              }
              text = drainingBearerBuf + text.slice(bPos);
              drainingBearerBuf = '';
              drainingMode = '';
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
              handledBearer = true;
              break;
            }
            const savedBearer = drainingBearerBuf;
            drainingBearerBuf = '';
            drainingOpenedQuote = '';
            if (drainingNeedRedacted) {
              if (drainingMode === 'ws_then_token') {
                drainingTokenTail = '';
                drainingMode = 'auth_tail_token';
                return prefixOut + writeImpl(savedBearer + text.slice(bPos));
              }
              prefixOut += '[redacted]';
              drainingNeedRedacted = false;
            }
            text = savedBearer + text.slice(bPos);
            drainingMode = drainingMode === 'ws_then_env' ? 'env' : 'token';
            handledBearer = true;
            break;
          }
          if (!handledBearer) return prefixOut;
        }
        if (drainingMode === 'ws_then_token' || drainingMode === 'ws_then_env') {
          const ws = /^\s+/u.exec(text);
          if (ws) {
            if (drainingNeedRedacted) prefixOut += ws[0];
            text = text.slice(ws[0].length);
            if (!text) return prefixOut;
          }
          if (text === '\\') {
            drainingPendingBackslash = true;
            return prefixOut;
          }
          const checkBearerFallback = (srcText) => {
            if (drainingMode !== 'ws_then_token' && drainingMode !== 'ws_then_env') return false;
            if (drainingMode === 'ws_then_token' && !drainingBearerBuf) {
              const authSchemeM = /^(?:basic|token)(\s+)/iu.exec(srcText);
              if (authSchemeM) {
                if (drainingNeedRedacted) prefixOut += authSchemeM[0];
                drainingTokenTail = '';
                drainingOpenedQuote = '';
                drainingNeedRedacted = true;
                drainingMode = 'auth_tail_token';
                return { out: prefixOut + writeImpl(srcText.slice(authSchemeM[0].length)) };
              }
            }
            let bPos = 0;
            while (bPos < srcText.length) {
              const ch = srcText[bPos];
              const cand = drainingBearerBuf + ch;
              if ('bearer'.startsWith(cand.toLowerCase())) {
                drainingBearerBuf = cand;
                bPos++;
                continue;
              }
              if (drainingBearerBuf.toLowerCase() === 'bearer' && /\s/u.test(ch)) {
                if (drainingMode === 'ws_then_env') {
                  if (drainingNeedRedacted) prefixOut += '[redacted]';
                  suppressSyntheticPrefix = drainingBearerBuf;
                }
                text = drainingBearerBuf + srcText.slice(bPos);
                drainingBearerBuf = '';
                drainingMode = '';
                drainingOpenedQuote = '';
                drainingNeedRedacted = false;
                return true;
              }
              const savedBearer = drainingBearerBuf;
              drainingBearerBuf = '';
              drainingOpenedQuote = '';
              if (drainingNeedRedacted) {
                if (drainingMode === 'ws_then_token') {
                  drainingTokenTail = '';
                  drainingMode = 'auth_tail_token';
                  return { out: prefixOut + writeImpl(savedBearer + srcText.slice(bPos)) };
                }
                prefixOut += '[redacted]';
                drainingNeedRedacted = false;
              }
              text = savedBearer + srcText.slice(bPos);
              drainingMode = drainingMode === 'ws_then_env' ? 'env' : 'token';
              return false;
            }
            // Entire chunk was a prefix of `bearer`
            text = '';
            return 'hold';
          };
          if (drainingMode === 'ws_then_env' && /^\\+$/u.test(text)) {
            drainingPendingBackslashes += text;
            return prefixOut;
          }
          if (drainingMode === 'ws_then_env' && /^\\+(?:\s|\\["'])/u.test(text)) {
            drainingMode = '';
            drainingOpenedQuote = '';
            drainingNeedRedacted = false;
          } else if (
            (drainingMode === 'ws_then_env' || drainingMode === 'ws_then_token') &&
            drainingNeedRedacted &&
            hasAuthVariant &&
            !skipAuthPendingOnce &&
            !drainingOpenedQuote &&
            !drainingBearerBuf &&
            (() => {
              const bsVarM = /^(\\*)(.)/u.exec(text);
              return Boolean(
                bsVarM &&
                  variants.some(
                    (v) => v && (v.startsWith(bsVarM[2]) || (bsVarM[1] && v.startsWith(text[0]))),
                  ),
              );
            })()
          ) {
            const bsVarM = /^(\\*)(.)/u.exec(text);
            drainingAuthPending = bsVarM[1] + bsVarM[2];
            const rem = text.slice(drainingAuthPending.length);
            return rem ? prefixOut + writeImpl(rem) : prefixOut;
          } else if (drainingOpenedQuote && (text.startsWith(drainingOpenedQuote) || text.startsWith(`\\${drainingOpenedQuote}`))) {
            // Empty quoted value (`api_key=""next_field=normal`) — preserve closing quote & trailing text.
            drainingMode = '';
            drainingOpenedQuote = '';
            drainingNeedRedacted = false;
          } else if (!drainingOpenedQuote) {
            const quote = /^(?:\\?["'])/u.exec(text);
            if (quote) {
              if (drainingNeedRedacted && hasAuthVariant && !skipAuthPendingOnce) {
                drainingAuthPending += quote[0];
                drainingOpenedQuote = quote[0].slice(-1);
                text = text.slice(quote[0].length);
                const wsAfter = /^\s+/u.exec(text);
                if (wsAfter) {
                  drainingAuthPending += wsAfter[0];
                  text = text.slice(wsAfter[0].length);
                }
                if (!text) return prefixOut;
                return prefixOut + writeImpl(text);
              }
              if (drainingNeedRedacted) prefixOut += quote[0];
              drainingOpenedQuote = quote[0].slice(-1);
              text = text.slice(quote[0].length);
              const wsAfter = /^\s+/u.exec(text);
              if (wsAfter) {
                if (drainingNeedRedacted) prefixOut += wsAfter[0];
                text = text.slice(wsAfter[0].length);
              }
              if (!text) {
                return prefixOut;
              }
              if (text === '\\') {
                drainingPendingBackslash = true;
                return prefixOut;
              }
              if (text.startsWith(drainingOpenedQuote) || text.startsWith(`\\${drainingOpenedQuote}`)) {
                drainingMode = '';
                drainingOpenedQuote = '';
                drainingNeedRedacted = false;
              } else {
                const br = checkBearerFallback(text);
                if (br === 'hold') return prefixOut;
                if (br && typeof br === 'object' && 'out' in br) return br.out;
              }
            } else {
              const br = checkBearerFallback(text);
              if (br === 'hold') return prefixOut;
              if (br && typeof br === 'object' && 'out' in br) return br.out;
            }
          } else {
            const br = checkBearerFallback(text);
            if (br === 'hold') return prefixOut;
            if (br && typeof br === 'object' && 'out' in br) return br.out;
          }
        }
      }
      if (drainingMode) {
        if (drainingMode === 'env' && drainingPendingBackslash) {
          drainingPendingBackslash = false;
          if (text[0] === '"' || text[0] === "'") {
            text = `\\${text}`;
            drainingMode = '';
            drainingOpenedQuote = '';
            drainingNeedRedacted = false;
            const savedTokenTail = drainingTokenTail;
            drainingTokenTail = '';
            const rec = recoverTokenDrainExit(savedTokenTail, text, prefixOut, { prevDrainMode: 'env' });
            if (rec.handled) return rec.out;
            text = rec.text;
            prefixOut = rec.prefixOut;
          } else if (/^\s/u.test(text)) {
            drainingMode = '';
            drainingOpenedQuote = '';
            drainingNeedRedacted = false;
            const savedTokenTail = drainingTokenTail;
            drainingTokenTail = '';
            const rec = recoverTokenDrainExit(savedTokenTail, text, prefixOut, { prevDrainMode: 'env' });
            if (rec.handled) return rec.out;
            text = rec.text;
            prefixOut = rec.prefixOut;
          } else {
            drainingTokenTail = (drainingTokenTail + '\\').slice(-48);
          }
        }
        if (drainingMode) {
          const prevDrainMode = drainingMode;
          const tokenDrain = tracksTokenTail(prevDrainMode);
          const leadRe =
            drainingMode === 'env'
              ? ENV_VALUE_LEAD_RE
              : drainingMode === 'url_userinfo'
                ? URL_USERINFO_LEAD_RE
                : drainingMode === 'boundary_alnum'
                  ? BOUNDARY_ALNUM_LEAD_RE
                  : drainingMode === 'boundary_word'
                    ? BOUNDARY_WORD_LEAD_RE
                    : drainingMode === 'boundary_dot'
                      ? BOUNDARY_DOT_LEAD_RE
                      : drainingMode === 'boundary_token'
                        ? BOUNDARY_TOKEN_LEAD_RE
                        : GENERIC_TOKEN_LEAD_RE;
          const m = leadRe.exec(text);
          if (m) {
            if (drainingMode === 'env' && m[0].length === text.length && m[0].endsWith('\\')) {
              drainingTokenTail = (drainingTokenTail + m[0].slice(0, -1)).slice(-48);
              drainingPendingBackslash = true;
              return prefixOut;
            }
            if (drainingMode === 'url_userinfo') {
              const drained = finishUrlUserinfoDrain(m[0], text.slice(m[0].length), prefixOut);
              if (drained.done) return drained.out;
              text = drained.text;
              prefixOut = drained.prefixOut;
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
            } else {
              if (tokenDrain) {
                drainingTokenTail = (drainingTokenTail + m[0]).slice(-48);
              }
              text = text.slice(m[0].length);
              if (!text) return prefixOut;
              drainingMode = '';
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
            }
          } else {
            if (drainingMode === 'url_userinfo') {
              const drained = finishUrlUserinfoDrain('', text, prefixOut);
              if (drained.done) return drained.out;
              text = drained.text;
              prefixOut = drained.prefixOut;
            } else {
              drainingMode = '';
            }
            drainingOpenedQuote = '';
            drainingNeedRedacted = false;
          }
          if (!drainingMode && tokenDrain && drainingTokenTail && text) {
            const savedTokenTail = drainingTokenTail;
            drainingTokenTail = '';
            const rec = recoverTokenDrainExit(savedTokenTail, text, prefixOut, { prevDrainMode });
            if (rec.handled) return rec.out;
            text = rec.text;
            prefixOut = rec.prefixOut;
          }
          if (!drainingMode && resumeUrlAuthorityPreColon) {
            resumeUrlAuthorityPreColon = false;
            if (!/^[/\s?#@"'<>]/u.test(text)) {
              drainingMode = 'url_authority_pre_colon';
              const res = processUrlAuthorityPreColon(text, prefixOut);
              if (res.done) return res.out;
              text = res.text;
              prefixOut = res.prefixOut;
            }
          }
        }
      }

      const raw = pending + text;
      const emitFromRaw = (rawBuf, outPrefix) => {
        // Compute the tail hold-back against the RAW buffer BEFORE redaction, so a raw
        // partial secret prefix is never partially transformed or leaked.
        const variantHold = computeVariantTailHold(rawBuf, variants);
        const {
          hold: genericHold,
          overflowStart,
          overflowMode,
          overflowValueStart,
          insideUrlAuthority,
        } = computeGenericTailHold(rawBuf, { prevCharBeforeRaw: prevCharFor(outPrefix), slashVariants });

        if (overflowStart !== -1 && variantHold < rawBuf.length - overflowStart) {
          pending = '';
          drainingMode = overflowMode || 'token';
          if (insideUrlAuthority) resumeUrlAuthorityPreColon = true;
          drainingNeedRedacted = false;
          drainingOpenedQuote = '';
          if (overflowMode === 'url_authority_pre_colon') {
            return emitUrlAuthoritySegment(rawBuf, outPrefix);
          }
          if (
            overflowMode === 'pre_sep_env' ||
            overflowMode === 'pre_sep_kv' ||
            overflowMode === 'pre_sep_auth'
          ) {
            return outPrefix + redactSegment(rawBuf, outPrefix);
          }
          if (overflowMode === 'url_port_or_userinfo') {
            const splitAt = overflowValueStart >= 0 ? overflowValueStart : rawBuf.length;
            const cross = findVariantCrossingIndex(rawBuf, splitAt);
            if (cross.crossStart < Infinity) {
              const nextPrefix = outPrefix + redactSegment(rawBuf.slice(0, cross.crossEnd), outPrefix);
              const reentered = handleSchemeSlashVariantCross(rawBuf, cross.crossEnd, nextPrefix);
              if (reentered) {
                if (reentered.done) return reentered.out;
                return emitFromRaw(reentered.text, reentered.prefixOut);
              }
              drainingPortBuf = rawBuf.slice(cross.crossEnd);
              return nextPrefix;
            }
            if (cross.partialStart < Infinity) {
              drainingMode = 'url_authority_pre_colon';
              drainingPortBuf = '';
              const hold = expandHoldForNestedScheme(
                rawBuf,
                adjustHoldForKnownVariants(rawBuf, rawBuf.length - cross.partialStart),
              );
              pending = rawBuf.slice(rawBuf.length - hold);
              return outPrefix + redactSegment(rawBuf.slice(0, rawBuf.length - hold), outPrefix);
            }
            drainingPortBuf = rawBuf.slice(splitAt);
            const colonPos = rawBuf[splitAt] === ':' ? splitAt : rawBuf[splitAt - 1] === ':' ? splitAt - 1 : -1;
            drainingTokenTail = colonPos >= 0 ? rawBuf.slice(Math.max(0, colonPos - 48), colonPos) : '';
            return outPrefix + redactSegment(rawBuf.slice(0, splitAt), outPrefix);
          }
          if (overflowMode === 'url_userinfo_slash') {
            const splitAt = overflowValueStart >= 0 ? overflowValueStart : rawBuf.length;
            const beforeSlash = rawBuf.slice(0, -1);
            const schemeM = URL_SCHEME_TAIL_RE.exec(beforeSlash.slice(-12));
            drainingMode = 'url_userinfo_slash';
            drainingUrlTail = schemeM ? schemeM[0] : '';
            drainingUrlFullTail = beforeSlash.slice(-urlTailWindow);
            drainingTokenTail = '';
            return `${outPrefix}${redactBeforeOverflowSplit(rawBuf, splitAt, outPrefix, { alreadyAppendingRedacted: true })}[redacted]`;
          }
          if (overflowMode === 'url_userinfo') {
            const splitAt = overflowValueStart >= 0 ? overflowValueStart : rawBuf.length;
            const tailAfterColon = rawBuf.slice(splitAt);
            const kvBeforeColon =
              splitAt > 0 && rawBuf[splitAt - 1] === ':'
                ? findTrailingKvSpec(rawBuf.slice(0, splitAt - 1))
                : null;
            if (
              kvBeforeColon &&
              (tailAfterColon === '' || tailAfterColon === '\\' || /^(?:\s|\\?["'])/u.test(tailAfterColon))
            ) {
              drainingUrlTail = '';
              drainingUrlFullTail = '';
              drainingTokenTail = '';
              drainingOpenedQuote = '';
              drainingAuthPrefix = '';
              drainingAuthRaw = '';
              drainingMode =
                kvBeforeColon.lower === 'authorization'
                  ? 'ws_then_auth'
                  : kvBeforeColon.isEnvKv
                    ? 'ws_then_env'
                    : 'ws_then_token';
              drainingNeedRedacted = true;
              const head = outPrefix + redactBeforeOverflowSplit(rawBuf, splitAt, outPrefix, { alreadyAppendingRedacted: false });
              if (tailAfterColon === '\\') {
                drainingPendingBackslash = true;
                return head;
              }
              if (!tailAfterColon) return head;
              lastEmittedChar = ':';
              return head + writeImpl(tailAfterColon);
            }
            drainingUrlTail = rawBuf.slice(-12);
            drainingUrlFullTail = rawBuf.slice(-urlTailWindow);
            drainingTokenTail = rawBuf.slice(-48);
            return `${outPrefix}${redactBeforeOverflowSplit(rawBuf, splitAt, outPrefix, { alreadyAppendingRedacted: true })}[redacted]`;
          }
          if (overflowMode === 'ws_then_auth') {
            const splitAt = overflowValueStart >= 0 ? overflowValueStart : rawBuf.length;
            const beforeSplit = rawBuf.slice(0, splitAt);
            const openQuoteM = /(\\?["'])\s*$/u.exec(beforeSplit);
            if (openQuoteM) {
              drainingOpenedQuote = openQuoteM[1].slice(-1);
            }
            if (splitAt < rawBuf.length) {
              drainingAuthRaw = rawBuf.slice(splitAt);
              drainingAuthPrefix = drainingAuthRaw.toLowerCase();
              drainingNeedRedacted = true;
              drainingOpenedQuote = '';
              if (hasAuthVariant && openQuoteM) {
                drainingAuthPending = openQuoteM[0];
                return outPrefix + redactBeforeOverflowSplit(rawBuf, splitAt - openQuoteM[0].length, outPrefix, { alreadyAppendingRedacted: false });
              }
              return outPrefix + redactBeforeOverflowSplit(rawBuf, splitAt, outPrefix, { alreadyAppendingRedacted: false });
            }
            if (hasAuthVariant && openQuoteM) {
              drainingAuthPending = openQuoteM[0];
              drainingNeedRedacted = true;
              return outPrefix + redactBeforeOverflowSplit(rawBuf, splitAt - openQuoteM[0].length, outPrefix, { alreadyAppendingRedacted: false });
            }
            if (rawBuf.endsWith('\\')) {
              drainingPendingBackslash = true;
              drainingNeedRedacted = true;
              return outPrefix + redactBeforeOverflowSplit(rawBuf, rawBuf.length - 1, outPrefix, { alreadyAppendingRedacted: false });
            }
            drainingNeedRedacted = true;
            return outPrefix + redactBeforeOverflowSplit(rawBuf, splitAt, outPrefix, { alreadyAppendingRedacted: false });
          }
          if (overflowMode === 'ws_then_token' || overflowMode === 'ws_then_env') {
            if (
              overflowMode === 'ws_then_env' &&
              overflowValueStart >= 0 &&
              overflowValueStart < rawBuf.length
            ) {
              const head =
                outPrefix +
                redactBeforeOverflowSplit(rawBuf, overflowValueStart, outPrefix, {
                  alreadyAppendingRedacted: false,
                });
              drainingMode = 'ws_then_env';
              drainingNeedRedacted = true;
              drainingOpenedQuote = '';
              drainingBearerBuf = '';
              return head + writeImpl(rawBuf.slice(overflowValueStart));
            }
            const openQuoteM = hasAuthVariant
              ? /(?:(?:\\?["']\s*)?(?:bearer|basic|token)\s+)?(\\?["'])\s*$/iu.exec(rawBuf)
              : /(\\?["'])\s*$/u.exec(rawBuf);
            if (openQuoteM) {
              drainingOpenedQuote = openQuoteM[1].slice(-1);
              drainingNeedRedacted = true;
              if (hasAuthVariant) {
                drainingAuthPending = openQuoteM[0];
                return outPrefix + redactSegment(rawBuf.slice(0, rawBuf.length - openQuoteM[0].length), outPrefix);
              }
              return outPrefix + redactSegment(rawBuf, outPrefix);
            }
            if (hasAuthVariant && overflowMode === 'ws_then_token') {
              const authTailM = /(?:\\?["']\s*)?(?:bearer|basic|token)\s+\\?$/iu.exec(rawBuf);
              if (authTailM) {
                drainingAuthPending = authTailM[0];
                drainingNeedRedacted = true;
                return outPrefix + redactSegment(rawBuf.slice(0, rawBuf.length - authTailM[0].length), outPrefix);
              }
            }
            if (rawBuf.endsWith('\\')) {
              drainingPendingBackslash = true;
              drainingNeedRedacted = true;
              return outPrefix + redactBeforeOverflowSplit(rawBuf, rawBuf.length - 1, outPrefix, { alreadyAppendingRedacted: false });
            }
            drainingNeedRedacted = true;
            return outPrefix + redactSegment(rawBuf, outPrefix);
          }
          if (drainingMode === 'env' && rawBuf.endsWith('\\')) {
            drainingPendingBackslash = true;
          }
          const splitAt = overflowValueStart >= 0 ? overflowValueStart : rawBuf.length;
          const tailVal = rawBuf.slice(splitAt);
          if (
            (drainingMode === 'token' || drainingMode === 'env') &&
            tailVal.length > 0 &&
            /^b(?:e(?:a(?:r(?:e(?:r)?)?)?)?)?$/iu.test(tailVal)
          ) {
            if (hasAuthVariant) {
              const openQM = /(\\?["'])\s*$/u.exec(rawBuf.slice(0, splitAt));
              if (openQM) {
                drainingMode = drainingMode === 'env' ? 'ws_then_env' : 'ws_then_token';
                drainingAuthPending = openQM[0] + tailVal;
                drainingBearerBuf = '';
                drainingNeedRedacted = true;
                drainingOpenedQuote = openQM[1].slice(-1);
                return outPrefix + redactBeforeOverflowSplit(rawBuf, splitAt - openQM[0].length, outPrefix, { alreadyAppendingRedacted: false });
              }
              if (variants.some((v) => v && v.startsWith(tailVal))) {
                drainingMode = drainingMode === 'env' ? 'ws_then_env' : 'ws_then_token';
                drainingAuthPending = tailVal;
                drainingBearerBuf = '';
                drainingNeedRedacted = true;
                drainingOpenedQuote = '';
                return outPrefix + redactBeforeOverflowSplit(rawBuf, splitAt, outPrefix, { alreadyAppendingRedacted: false });
              }
            }
            drainingMode = drainingMode === 'env' ? 'ws_then_env' : 'ws_then_token';
            drainingBearerBuf = tailVal;
            drainingNeedRedacted = true;
            drainingOpenedQuote = '';
            return outPrefix + redactBeforeOverflowSplit(rawBuf, splitAt, outPrefix, { alreadyAppendingRedacted: false });
          }
          if (tracksTokenTail(drainingMode)) {
            drainingTokenTail = (drainingPendingBackslash ? tailVal.slice(0, -1) : tailVal).slice(-48);
          } else {
            drainingTokenTail = '';
          }
          if (
            (drainingMode === 'token' || drainingMode === 'env') &&
            overflowValueStart >= 0 &&
            !drainingPendingBackslash &&
            (drainingMode === 'env' ? /^[^\s"']+$/u : /^[A-Za-z0-9._~+/=%-]+$/u).test(tailVal) &&
            /(?:authorization|api[_-]?key|x-(?:goog-)?api-key|(?:openai|deepseek|anthropic|codex|opencode|gemini|google)_(?:api_key|auth_token)|claude_code_oauth_token|antigravity_csrf_token)\s*(?:\\?["'])?\s*[:=]/iu.test(rawBuf.slice(0, splitAt)) &&
            /(?:bearer|basic|token)(?:\s*\\?["']\s*|\s+)$/iu.test(rawBuf.slice(0, splitAt))
          ) {
            const head = outPrefix + redactBeforeOverflowSplit(rawBuf, splitAt, outPrefix, { alreadyAppendingRedacted: false });
            const needRed = !/\[redacted\]$/u.test(head);
            const isEnvHeader = /(?:(?:openai|deepseek|anthropic|codex|opencode|gemini|google)_(?:api_key|auth_token)|claude_code_oauth_token|antigravity_csrf_token)\s*(?:\\?["'])?\s*[:=]/iu.test(rawBuf.slice(0, splitAt));
            if (isEnvHeader && !needRed) {
              drainingMode = 'env';
              drainingTokenTail = tailVal.slice(-48);
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
              return head;
            }
            if (!/^[A-Za-z0-9._~+/=%-]+$/u.test(tailVal)) {
              drainingMode = '';
              drainingTokenTail = '';
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
              return head + redactSegment(tailVal, head);
            }
            if (tailVal.length >= 8) {
              drainingMode = 'token';
              drainingTokenTail = tailVal.slice(-48);
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
              return needRed ? `${head}[redacted]` : head;
            }
            drainingMode = 'auth_tail_token';
            drainingTokenTail = tailVal;
            drainingOpenedQuote = '';
            drainingNeedRedacted = needRed;
            return head;
          }
          return `${outPrefix}${redactBeforeOverflowSplit(rawBuf, splitAt, outPrefix, { alreadyAppendingRedacted: true })}[redacted]`;
        }

        const hold = expandHoldForNestedScheme(rawBuf, adjustHoldForKnownVariants(rawBuf, Math.max(variantHold, genericHold)));
        if (hold === 0) {
          pending = '';
          const emitted = redactSegment(rawBuf, outPrefix);
          if (hasAuthVariant && emitted.endsWith('[redacted]') && !drainingMode && !drainingAuthPending) {
            const envMatch = /(?:^|[^A-Za-z0-9_])((?:openai|deepseek|anthropic|codex|opencode|gemini|google)_(?:api_key|auth_token)|claude_code_oauth_token|antigravity_csrf_token)\s*(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?([^\r\n]+)$/iu.exec(rawBuf);
            if (envMatch && variants.some((v) => v && envMatch[2].includes(v) && /\s/u.test(v))) {
              drainingMode = 'auth_tail_env';
              drainingTokenTail = '';
              drainingOpenedQuote = '';
              drainingNeedRedacted = false;
              drainingAuthWasBearer = false;
            }
          }
          const rawEmittedEndsRedacted = emitted.endsWith('[redacted]');
          const outEmitted =
            suppressDupClusterRedacted && emitted.startsWith('[redacted]')
              ? emitted.slice('[redacted]'.length)
              : emitted;
          suppressDupClusterRedacted =
            rawEmittedEndsRedacted && variants.some((v) => v && rawBuf.endsWith(v));
          return outPrefix + outEmitted;
        }
        if (lastClusterPrefixEnd > 0 && rawBuf.length - hold === lastClusterPrefixEnd) {
          const cStart = lastClusterPrefixStart;
          const cEnd = lastClusterPrefixEnd;
          lastClusterPrefixStart = -1;
          lastClusterPrefixEnd = -1;
          pending = rawBuf.slice(cEnd);
          const headOut = cStart > 0 ? redactSegment(rawBuf.slice(0, cStart), outPrefix) : '';
          if (suppressDupClusterRedacted) {
            if (headOut.startsWith('[redacted]')) {
              return outPrefix + headOut.slice('[redacted]'.length);
            }
            if (!headOut) {
              return outPrefix;
            }
          }
          suppressDupClusterRedacted = true;
          return outPrefix + headOut + '[redacted]';
        }
        const safeRaw = rawBuf.slice(0, rawBuf.length - hold);
        const heldRaw = rawBuf.slice(rawBuf.length - hold);
        if (hasAuthVariant && safeRaw && heldRaw && !drainingMode && !drainingAuthPending) {
          const envTailM = /(?:[:=]\s*(?:\\?["']\s*)?)(\\*)$/u.exec(safeRaw);
          if (envTailM) {
            const bsPart = envTailM[1] || '';
            const safeWithoutBs = safeRaw.slice(0, safeRaw.length - bsPart.length);
            const envKeyCandidate = safeWithoutBs
              .slice(0, safeWithoutBs.length - (envTailM[0].length - bsPart.length))
              .replace(/(?:\\?["'])?\s*$/u, '');
            const envSpec = findTrailingKvSpec(envKeyCandidate);
            if (envSpec?.isEnvKv && variants.some((v) => v && v.startsWith(heldRaw))) {
              pending = '';
              drainingMode = 'ws_then_env';
              drainingAuthPending = bsPart + heldRaw;
              drainingBearerBuf = '';
              drainingNeedRedacted = true;
              drainingOpenedQuote = '';
              const emitted = redactSegment(safeWithoutBs, outPrefix);
              if (suppressDupClusterRedacted && emitted.startsWith('[redacted]')) {
                suppressDupClusterRedacted = false;
                return outPrefix + emitted.slice('[redacted]'.length);
              }
              suppressDupClusterRedacted = false;
              return outPrefix + emitted;
            }
          }
        }
        pending = heldRaw;
        if (!safeRaw) return outPrefix;
        let emitted = redactSegment(safeRaw, outPrefix);
        const rawEmittedEndsRedacted = emitted.endsWith('[redacted]');
        if (suppressDupClusterRedacted && emitted.startsWith('[redacted]')) {
          emitted = emitted.slice('[redacted]'.length);
        }
        if (hasAuthVariant && rawEmittedEndsRedacted && !drainingMode && !drainingAuthPending && heldRaw && /^[^\s"']/u.test(heldRaw)) {
          const envMatch = /(?:^|[^A-Za-z0-9_])((?:openai|deepseek|anthropic|codex|opencode|gemini|google)_(?:api_key|auth_token)|claude_code_oauth_token|antigravity_csrf_token)\s*(?:\\?["'])?\s*[:=]\s*(?:\\?["']\s*)?([^\r\n]+)$/iu.exec(safeRaw);
          if (envMatch && variants.some((v) => v && envMatch[2].includes(v) && /\s/u.test(v))) {
            pending = '';
            drainingMode = 'auth_tail_env';
            drainingTokenTail = '';
            drainingOpenedQuote = '';
            drainingNeedRedacted = false;
            drainingAuthWasBearer = false;
            suppressDupClusterRedacted = false;
            return outPrefix + emitted + writeImpl(heldRaw);
          }
        }
        suppressDupClusterRedacted =
          rawEmittedEndsRedacted &&
          Boolean(heldRaw) &&
          variants.some((v) => v && (heldRaw.startsWith(v) || v.startsWith(heldRaw)));
        return outPrefix + emitted;
      };
      if (!suppressSyntheticPrefix) {
        return emitFromRaw(raw, prefixOut);
      }
      const fullOut = emitFromRaw(raw, prefixOut);
      const rawOut = fullOut.startsWith(prefixOut) ? fullOut.slice(prefixOut.length) : fullOut;
      const hadSynth = Boolean(suppressSyntheticPrefix);
      const strippedOut = stripSyntheticPrefix(rawOut);
      if (hadSynth && !suppressSyntheticPrefix && !drainingMode) {
        if (/^bearer\s+/iu.test(raw) && rawOut.startsWith('[redacted]')) {
          const afterScheme = rawOut.slice('[redacted]'.length);
          const savedPending = pending;
          if (!afterScheme) {
            pending = '';
            drainingMode = 'auth_tail_env';
            drainingNeedRedacted = false;
            drainingOpenedQuote = '';
            drainingAuthWasBearer = false;
            return savedPending ? prefixOut + writeImpl(savedPending) : prefixOut;
          }
          const envRunM = /^[^\s"']+/u.exec(afterScheme);
          if (envRunM) {
            const rest = afterScheme.slice(envRunM[0].length);
            if (!rest) {
              pending = '';
              drainingTokenTail = envRunM[0].slice(-48);
              drainingNeedRedacted = false;
              drainingOpenedQuote = '';
              drainingAuthWasBearer = false;
              if (savedPending) {
                drainingMode = 'auth_tail_env';
                return prefixOut + writeImpl(savedPending);
              }
              drainingMode = 'env';
              return prefixOut;
            }
            return prefixOut + redactSegment(rest, prefixOut);
          }
        }
      }
      return prefixOut + strippedOut;
  };

  return {
    write(chunk) {
      const out = writeImpl(chunk);
      if (out.length > 0) lastEmittedChar = out[out.length - 1];
      return out;
    },
    flush({ boundary = false } = {}) {
      const prevChar = lastEmittedChar;
      const wasUrlAuthorityPreColon = drainingMode === 'url_authority_pre_colon';
      let portOut = '';
      let portOutAlreadyRedacted = false;
      if (drainingMode === 'url_port_or_userinfo' && drainingPortBuf) {
        if (boundary) {
          portOut = '[redacted]';
          portOutAlreadyRedacted = true;
        } else {
          portOut = drainingPortBuf;
        }
      } else if (drainingMode === 'url_userinfo_slash') {
        const fullSlash = `${drainingUrlFullTail}/`;
        const containsKnownVariant =
          findVariantCrossingIndex(fullSlash, drainingUrlFullTail.length).crossStart < Infinity;
        if (containsKnownVariant) {
          portOut = '';
          portOutAlreadyRedacted = true;
        } else {
          portOut = `${drainingUrlTail}/`;
        }
      } else if (drainingMode === 'url_exit_hold' && drainingExitBuf) {
        if (boundary) {
          portOut = '[redacted]';
          portOutAlreadyRedacted = true;
        } else {
          portOut =
            drainingExitScheme && drainingExitBuf.startsWith('//')
              ? drainingExitScheme + drainingExitBuf
              : drainingExitBuf;
        }
      } else if (drainingMode === 'token_url_colon' && drainingTokenTail) {
        portOut = drainingTokenTail;
      } else if (drainingMode === 'ws_then_auth' && drainingAuthRaw) {
        if (boundary) {
          portOut = '[redacted]';
          portOutAlreadyRedacted = true;
        } else {
          portOut = drainingAuthPending + drainingAuthRaw;
        }
      } else if (drainingMode === 'auth_tail_token' && drainingTokenTail) {
        if (boundary || drainingTokenTail.length >= 8) {
          portOut = drainingNeedRedacted ? '[redacted]' : '';
          portOutAlreadyRedacted = true;
        } else if (!drainingNeedRedacted) {
          const redTail = redactWithVariantsAndBoundary(drainingTokenTail, variants, prevChar);
          portOut = redTail.startsWith('[redacted]') ? redTail.slice('[redacted]'.length) : redTail;
          portOutAlreadyRedacted = true;
        } else {
          portOut = drainingTokenTail;
          portOutAlreadyRedacted = false;
        }
      } else if (drainingAuthPending) {
        portOut = drainingAuthPending;
      } else if (drainingBearerBuf) {
        if (drainingNeedRedacted) {
          portOut = '[redacted]';
          portOutAlreadyRedacted = true;
        } else {
          portOut = drainingBearerBuf;
        }
      }
      if (portOut && !portOutAlreadyRedacted) {
        portOut = redactWithVariantsAndBoundary(portOut, variants, prevChar);
      }
      const trailingBackslashOut =
        drainingPendingBackslashes && drainingMode !== 'env'
          ? drainingPendingBackslashes
          : drainingPendingBackslash && drainingMode !== 'env'
            ? '\\'
            : '';
      const prefixBeforePending = portOut + trailingBackslashOut;
      drainingMode = '';
      drainingPendingBackslash = false;
      drainingPendingBackslashes = '';
      drainingAuthPrefix = '';
      drainingAuthRaw = '';
      drainingAuthPending = '';
      drainingAuthWasBearer = false;
      drainingBearerBuf = '';
      drainingPortBuf = '';
      drainingOpenedQuote = '';
      drainingNeedRedacted = false;
      drainingUrlTail = '';
      drainingUrlFullTail = '';
      drainingTokenTail = '';
      drainingExitPrefix = '';
      drainingExitBuf = '';
      drainingExitScheme = '';
      resumeUrlAuthorityPreColon = false;
      lastClusterPrefixStart = -1;
      lastClusterPrefixEnd = -1;
      const wasClusterSuppressed = suppressDupClusterRedacted;
      suppressDupClusterRedacted = false;
      lastEmittedChar = '';
      const outPrevChar = prefixBeforePending ? prefixBeforePending[prefixBeforePending.length - 1] : prevChar;
      let out = '';
      if (boundary && pending !== '') {
        out = '[redacted]';
      } else if (wasUrlAuthorityPreColon && pending) {
        const delimIdx = pending.search(/[/\s?#@"'<>]/u);
        const colonIdx = pending.indexOf(':');
        if (
          colonIdx !== -1 &&
          (delimIdx === -1 || colonIdx < delimIdx) &&
          !/^\d{0,5}(?:$|[/\s?#"'<>])/u.test(pending.slice(colonIdx + 1))
        ) {
          const cross = findVariantCrossingIndex(pending, colonIdx);
          if (cross.crossStart < Infinity) {
            out = redactWithVariantsAndBoundary(pending, variants, outPrevChar);
          } else {
            out = `${redactWithVariantsAndBoundary(pending.slice(0, colonIdx), variants, outPrevChar)}:[redacted]`;
          }
        } else {
          out = redactWithVariantsAndBoundary(pending, variants, outPrevChar);
        }
      } else {
        out = redactWithVariantsAndBoundary(pending, variants, outPrevChar);
      }
      pending = '';
      out = stripSyntheticPrefix(out);
      suppressSyntheticPrefix = '';
      if (wasClusterSuppressed && !prefixBeforePending && out.startsWith('[redacted]')) {
        out = out.slice('[redacted]'.length);
      }
      return prefixBeforePending + out;
    },
  };
}

function stripTrailingPathPunct(seg) {
  let out = seg;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last === ')' && (out.match(/\(/gu) || []).length >= (out.match(/\)/gu) || []).length) {
      break;
    }
    if (/[.,;:!?)\]]/u.test(last)) {
      out = out.slice(0, -1);
    } else {
      break;
    }
  }
  return out;
}

const PATH_STOP_WORD_LOOKAHEAD =
  '(?!(?:ENOENT|EACCES|EPERM|EBUSY|EISDIR|ENOTDIR|ECONNRESET|ETIMEDOUT|EINVAL|calling|using|from|into|with|while|when|failed|error|not|does|is|was|permission|denied)\\b)';
const URL_TOKEN_PREFIX = '\u0000MSURL';

export function redactLocalPaths(text) {
  const replaceWithTail = (match) => {
    const clean = stripTrailingPathPunct(match);
    const tail = match.slice(clean.length);
    return `<local-path>${tail}`;
  };
  const savedUrls = [];
  let out = String(text ?? '')
    .replace(/file:\/\/(?:localhost)?\/(?:[A-Za-z]:[\\/]|[^\s"'<>|])+(?: [^\s"'<>|:]+)*/giu, replaceWithTail)
    .replace(/(?:https?|wss?|ftp|socks5h?):\/\/[^\s"'<>|]+/giu, (url) => {
      const idx = savedUrls.length;
      savedUrls.push(url);
      return `${URL_TOKEN_PREFIX}${idx}\u0000`;
    });

  out = out
    .replace(/\\\\[^\s"'<>|/\\]+\\[^\s"'<>|]+/gu, replaceWithTail)
    .replace(
      new RegExp(
        `(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\/(?!\\/))(?:[^\\\\/\\s"'<>|\\u0000]+(?: ${PATH_STOP_WORD_LOOKAHEAD}[^\\\\/\\s"'<>|:\\u0000]+)*[\\\\/])*[^\\\\/\\s"'<>|\\u0000]+(?: ${PATH_STOP_WORD_LOOKAHEAD}[^\\\\/\\s"'<>|:\\u0000]+)*`,
        'giu',
      ),
      replaceWithTail,
    )
    .replace(
      new RegExp(
        `(?<![A-Za-z0-9._~-])~[\\\\/](?:[^\\s"'<>|\\u0000]+(?: ${PATH_STOP_WORD_LOOKAHEAD}[^\\s"'<>|:\\u0000]+)*)`,
        'giu',
      ),
      replaceWithTail,
    )
    .replace(
      new RegExp(
        `(?<![A-Za-z0-9._~/-])\\/(?:Users|home|Volumes|private|var|tmp|opt|etc|mnt|srv|root|Library|Applications)\\/(?:[^\\s"'<>|\\u0000]+(?: ${PATH_STOP_WORD_LOOKAHEAD}[^\\s"'<>|:\\u0000]+)*)`,
        'giu',
      ),
      replaceWithTail,
    );

  if (savedUrls.length > 0) {
    out = out.replace(/\u0000MSURL(\d+)\u0000/gu, (_, i) => savedUrls[Number(i)] ?? '');
  }
  return out;
}
