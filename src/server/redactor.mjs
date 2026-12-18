/**
 * Secret masking and streaming delta redaction for Model_Scheduler.
 * Protects credentials even when fragmented across consecutive stdout/stderr chunks.
 */

const GENERIC_PATTERNS = [
  { regex: /sk-(?:proj-|ant-|or-|live-|test-)?[A-Za-z0-9_-]{8,}/gu, replacement: 'sk-[redacted]' },
  { regex: /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, replacement: '$1[redacted]' },
  { regex: /(x-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/giu, replacement: '$1[redacted]' },
  { regex: /((?:OPENAI|DEEPSEEK|ANTHROPIC|CODEX|OPENCODE)_API_KEY\s*=\s*["']?)[^\s"']{6,}/giu, replacement: '$1[redacted]' },
];

export function maskKey(secret) {
  const value = String(secret ?? '').trim();
  if (!value) return '';
  if (value.length <= 8) return '***';
  const prefixLen = value.startsWith('sk-') ? 3 : Math.min(3, value.length - 4);
  const prefix = value.slice(0, prefixLen);
  const suffix = value.slice(-4);
  return `${prefix}***${suffix}`;
}

export function expandSecretVariants(values = []) {
  const set = new Set();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length < 6) continue;
    set.add(trimmed);
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed) set.add(encoded);
    } catch {
      // ignore invalid unicode
    }
    const b64 = Buffer.from(trimmed, 'utf8').toString('base64');
    if (b64.length >= 8) set.add(b64);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

function redactWithVariants(text, variants) {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text;
  for (const secret of variants) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[redacted]');
    }
  }
  for (const { regex, replacement } of GENERIC_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

export function redactSecrets(text, secretValues = []) {
  if (typeof text !== 'string' || text.length === 0) return '';
  return redactWithVariants(text, expandSecretVariants(secretValues));
}

export function safeShortMessage(text, secretValues = [], maxChars = 180) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const cleaned = redactSecrets(text, secretValues).replace(/\s+/gu, ' ').trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

/**
 * Streaming chunk redactor that holds back potential secret prefixes across chunk boundaries.
 * Precomputes expanded secret variants once per stream to avoid per-chunk Base64/sort overhead.
 */
export function createDeltaRedactor(secretValues = []) {
  const variants = expandSecretVariants(secretValues);
  let pending = '';

  return {
    write(chunk) {
      const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      if (!text) return '';
      const combined = redactWithVariants(pending + text, variants);
      let hold = 0;
      for (const secret of variants) {
        const maxLen = Math.min(combined.length, secret.length - 1);
        for (let len = maxLen; len > hold; len--) {
          if (combined.endsWith(secret.slice(0, len))) {
            hold = len;
            break;
          }
        }
      }
      if (hold === 0) {
        pending = '';
        return combined;
      }
      pending = combined.slice(-hold);
      return combined.slice(0, -hold);
    },
    flush({ boundary = false } = {}) {
      const out = boundary && pending !== '' ? '[redacted]' : pending;
      pending = '';
      return out;
    },
  };
}
