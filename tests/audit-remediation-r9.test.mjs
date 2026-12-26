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

test('R9 P0-1: !isTokenTail >1024-char ENV values embedding KV/URL/ENV redact cleanly without leaking tail', () => {
  const cases = [
    {
      label: 'OPENAI_API_KEY embeds api_key= with ! tail',
      chunks: ['OPENAI_API_KEY=TOP_SECRET_PREFIX!api_key=' + 'a!'.repeat(550), 'TAIL!MORE_SECRET done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'OPENAI_API_KEY embeds x-api-key: with ! tail',
      chunks: ['OPENAI_API_KEY=TOP_SECRET_PREFIX!x-api-key:' + 'a!'.repeat(550), 'TAIL!MORE_SECRET done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'OPENAI_API_KEY embeds x-goog-api-key= with ! tail',
      chunks: ['OPENAI_API_KEY=TOP_SECRET_PREFIX!x-goog-api-key=' + 'a!'.repeat(550), 'TAIL!MORE_SECRET done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'OPENAI_API_KEY embeds authorization= with ! tail',
      chunks: ['OPENAI_API_KEY=TOP_SECRET_PREFIX!authorization=' + 'a!'.repeat(550), 'TAIL!MORE_SECRET done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'Quoted OPENAI_API_KEY embeds api_key= with ! tail',
      chunks: ['OPENAI_API_KEY="TOP_SECRET_PREFIX!api_key=' + 'a!'.repeat(550), 'TAIL!MORE_SECRET" done'],
      expected: 'OPENAI_API_KEY="[redacted]" done',
    },
    {
      label: 'JSON OPENAI_API_KEY embeds api_key= with ! tail',
      chunks: ['"OPENAI_API_KEY":"TOP_SECRET_PREFIX!api_key=' + 'a!'.repeat(550), 'TAIL!MORE_SECRET" done'],
      expected: '"OPENAI_API_KEY":"[redacted]" done',
    },
    {
      label: 'URL query OPENAI_API_KEY embeds api_key= with ! tail',
      chunks: ['https://ex.com/?OPENAI_API_KEY=a!api_key=' + 'a!'.repeat(550), 'TAIL!MORE_SECRET done'],
      expected: 'https://ex.com/?OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'OPENAI_API_KEY embeds https://api_key=...:8080',
      chunks: ['OPENAI_API_KEY=https://api_key=' + 'a'.repeat(1100) + ':8080', '/secret_tail done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'OPENAI_API_KEY embeds https://user:PREFIX&api_key= with ! tail',
      chunks: ['OPENAI_API_KEY=https://user:TOP_SECRET_PREFIX&api_key=' + 'a!'.repeat(550), 'TAIL!MORE_SECRET@host/path done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'OPENAI_API_KEY embeds DEEPSEEK_API_KEY= with ! tail',
      chunks: ['OPENAI_API_KEY=TOP_SECRET_PREFIX!DEEPSEEK_API_KEY=' + 'a!'.repeat(550), 'TAIL!MORE_SECRET done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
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

test('R9 P0-2: self-nested 513..1024-char secrets and outer-before-inner pairs hold from earliest match', () => {
  const cases = [
    {
      label: 'self-nested AIza',
      chunks: ['AIza12345678901234567890-AIza' + 'b'.repeat(520), 'TAIL done'],
      expectedSingle: 'AIza[redacted] done',
      expectedStream: '[redacted] done',
    },
    {
      label: 'self-nested xai-',
      chunks: ['xai-123456789012345-xai-' + 'b'.repeat(520), 'TAIL done'],
      expectedSingle: 'xai-[redacted] done',
      expectedStream: '[redacted] done',
    },
    {
      label: 'self-nested sk-',
      chunks: ['sk-1234-sk-' + 'b'.repeat(520), 'TAIL done'],
      expectedSingle: 'sk-[redacted] done',
      expectedStream: '[redacted] done',
    },
    {
      label: 'outer api_key= before inner OPENAI_API_KEY= (513..1024)',
      chunks: ['api_key=TOP_SECRET-OPENAI_API_KEY=' + 'b'.repeat(520), 'TAIL!BENIGN done'],
      expectedSingle: 'api_key=[redacted]!BENIGN done',
      expectedStream: 'api_key=[redacted]!BENIGN done',
    },
  ];

  for (const tc of cases) {
    const full = tc.chunks.join('');
    assert.equal(redactSecrets(full), tc.expectedSingle, `${tc.label} single-shot mismatch`);
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(tc.chunks)],
      ['one-byte', streamOneByte(full)],
    ]) {
      assert.equal(out, tc.expectedStream, `${tc.label} (${mode}) mismatch`);
    }
  }
});

test('R9 P1-1: drainingMode env preserves JSON-escaped closing quotes \\" (including split backslash)', () => {
  const nested = ['\\"OPENAI_API_KEY\\":\\"TOP_SECRET_PREFIX!api_key=' + 'b'.repeat(600), 'TAIL!MORE_SECRET\\" next'];
  const expected = '\\"OPENAI_API_KEY\\":\\"[redacted]\\" next';
  assert.equal(redactSecrets(nested.join('')), expected);
  assert.equal(streamChunks(nested), expected);
  assert.equal(streamOneByte(nested.join('')), expected);

  const splitBackslash = ['\\"OPENAI_API_KEY\\":\\"' + 'b'.repeat(600) + '\\', '" next'];
  assert.equal(redactSecrets(splitBackslash.join('')), expected);
  assert.equal(streamChunks(splitBackslash), expected);
  assert.equal(streamOneByte(splitBackslash.join('')), expected);
});

test('R9 P1-2: outer api_key= / Bearer beat embedded -OPENAI_API_KEY= on >1024-char chunks', () => {
  const cases = [
    {
      label: 'api_key= before -OPENAI_API_KEY=',
      chunks: ['api_key=TOP_SECRET-OPENAI_API_KEY=' + 'b'.repeat(1100), 'TAIL!BENIGN_AFTER_BANG done'],
      expected: 'api_key=[redacted]!BENIGN_AFTER_BANG done',
    },
    {
      label: 'Bearer before -OPENAI_API_KEY=',
      chunks: ['Bearer TOP_SECRET-OPENAI_API_KEY=' + 'b'.repeat(1100), 'TAIL!BENIGN_AFTER_BANG done'],
      expected: 'Bearer [redacted]!BENIGN_AFTER_BANG done',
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
