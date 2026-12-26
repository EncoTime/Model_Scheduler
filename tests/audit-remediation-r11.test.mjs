import assert from 'node:assert/strict';
import test from 'node:test';

import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';

function streamChunks(chunks, secrets = []) {
  const r = createDeltaRedactor(secrets);
  let out = '';
  for (const c of chunks) out += r.write(c);
  out += r.flush();
  return out;
}

function streamOneByte(text, secrets = []) {
  const r = createDeltaRedactor(secrets);
  let out = '';
  for (const ch of text) out += r.write(ch);
  out += r.flush();
  return out;
}

test('R11 P0-1: outer env/kv/Bearer winner survives when keyStart < windowStart === valStart === overflowStart', () => {
  const cases = [
    {
      label: 'OPENAI_API_KEY= directly followed by sk- at windowStart',
      chunks: [' '.repeat(100) + 'OPENAI_API_KEY=' + 'sk-' + 'a'.repeat(1021), '!MORE_ENV_SECRET done'],
      expected: ' '.repeat(100) + 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'OPENAI_API_KEY= directly followed by https://user:pass at windowStart',
      chunks: [' '.repeat(100) + 'OPENAI_API_KEY=' + 'https://user:pass' + 'a'.repeat(1007), '@host/path!MORE_ENV_SECRET done'],
      expected: ' '.repeat(100) + 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'api_key= directly followed by ghp_ at windowStart',
      chunks: [' '.repeat(100) + 'api_key=' + 'ghp_' + 'a'.repeat(1020), '.SECRET_TAIL done'],
      expected: ' '.repeat(100) + 'api_key=[redacted] done',
    },
    {
      label: 'Authorization: Bearer + 1100sp + sk- at windowStart',
      chunks: ['Authorization: Bearer' + ' '.repeat(1100) + 'sk-' + 'a'.repeat(1021), '.JWT_SIG_SECRET done'],
      expected: 'Authorization: Bearer' + ' '.repeat(1100) + '[redacted] done',
    },
    {
      label: 'JSON {"h": "Bearer sk-..."} at windowStart',
      chunks: [' '.repeat(100) + '{"h": "Bearer ' + 'sk-' + 'a'.repeat(1021), '.JWT_SIG_SECRET"} done'],
      expected: ' '.repeat(100) + '{"h": "Bearer [redacted]"} done',
    },
  ];

  for (const tc of cases) {
    const full = tc.chunks.join('');
    assert.equal(redactSecrets(full), tc.expected, `${tc.label} single-shot mismatch`);
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(tc.chunks)],
      ['one-byte', streamOneByte(full)],
    ]) {
      assert.equal(out, tc.expected, `${tc.label} (${mode}) mismatch`);
    }
  }
});

test('R11 P0-2: secrets whose prefix or scheme straddles windowStart are still detected and drained', () => {
  const cases = [
    {
      label: 'https:// straddling windowStart',
      chunks: [' '.repeat(50) + 'https://u:p' + 'a'.repeat(1014), '!SECRET_LEAK@host/path done'],
      expected: ' '.repeat(50) + 'https://u:[redacted]@host/path done',
    },
    {
      label: 'OPENAI_API_KEY= straddling windowStart',
      chunks: [' '.repeat(50) + 'OPENAI_API_KEY=' + 'a'.repeat(1010), '!SECRET_LEAK done'],
      expected: ' '.repeat(50) + 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'api_key= straddling windowStart',
      chunks: [' '.repeat(50) + 'api_key=' + 'a'.repeat(1017), '.SECRET_LEAK done'],
      expected: ' '.repeat(50) + 'api_key=[redacted] done',
    },
    {
      label: 'Authorization: Bearer straddling windowStart',
      chunks: [' '.repeat(50) + 'Authorization: Bearer ' + 'a'.repeat(1018), '.SECRET_LEAK done'],
      expected: ' '.repeat(50) + 'Authorization: Bearer [redacted] done',
    },
    {
      label: 'Bearer straddling windowStart',
      chunks: [' '.repeat(50) + 'Bearer ' + 'a'.repeat(1019), '.SECRET_LEAK done'],
      expected: ' '.repeat(50) + 'Bearer [redacted] done',
    },
  ];

  for (const tc of cases) {
    const full = tc.chunks.join('');
    assert.equal(redactSecrets(full), tc.expected, `${tc.label} single-shot mismatch`);
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(tc.chunks)],
      ['one-byte', streamOneByte(full)],
    ]) {
      assert.equal(out, tc.expected, `${tc.label} (${mode}) mismatch`);
    }
  }
});

test('R11 P1-1: benign quoted "Bearer" followed by whitespace is never falsely redacted', () => {
  const chunks = ['foo: "Bearer" ' + 'a'.repeat(1100), 'SAFE_TAIL done'];
  const full = chunks.join('');
  assert.equal(redactSecrets(full), full);
  assert.equal(streamChunks(chunks), full);
  assert.equal(streamOneByte(full), full);
});

test('R11 P1-2: ws_then_auth defers [redacted] so trailing backslash and empty quotes stay exact', () => {
  const wsBackslash = ['Authorization:' + ' '.repeat(600), '\\'];
  const fullWsBackslash = wsBackslash.join('');
  assert.equal(redactSecrets(fullWsBackslash), fullWsBackslash);
  assert.equal(streamChunks(wsBackslash), fullWsBackslash);
  assert.equal(streamOneByte(fullWsBackslash), fullWsBackslash);

  const emptyQuotes = 'Authorization:' + ' '.repeat(600) + '""SAFE';
  assert.equal(redactSecrets(emptyQuotes), emptyQuotes);
  assert.equal(streamChunks(['Authorization:' + ' '.repeat(600), '""SAFE']), emptyQuotes);
  assert.equal(streamOneByte(emptyQuotes), emptyQuotes);
});
