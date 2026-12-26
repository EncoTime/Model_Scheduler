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

test('R10 P0-1: outer-secret scan overrides inner >512-char secrets starting inside tail', () => {
  const cases = [
    {
      label: 'outer URL userinfo + inner api_key= inside tail',
      chunks: [
        'https://user:TOP_SECRET_PASSWORD&' + 'x'.repeat(170) + 'api_key=' + 'a'.repeat(940),
        'TAIL!MORE_PASSWORD@host/path done',
      ],
      expected: 'https://user:[redacted]@host/path done',
    },
    {
      label: 'outer URL userinfo + inner -sk- inside tail',
      chunks: [
        'https://user:TOP_SECRET_PASSWORD-' + 'x'.repeat(170) + '-sk-' + 'a'.repeat(940),
        'TAIL!MORE_PASSWORD@host/path done',
      ],
      expected: 'https://user:[redacted]@host/path done',
    },
    {
      label: 'outer URL userinfo + inner OPENAI_API_KEY= inside tail',
      chunks: [
        'https://user:TOP_SECRET_PASSWORD&' + 'x'.repeat(170) + 'OPENAI_API_KEY=' + 'a'.repeat(940),
        'TAIL!MORE_PASSWORD@host/path done',
      ],
      expected: 'https://user:[redacted]@host/path done',
    },
    {
      label: 'outer OPENAI_API_KEY= + inner api_key= inside tail',
      chunks: [
        'OPENAI_API_KEY=TOP_SECRET_PREFIX!' + 'x'.repeat(170) + 'api_key=' + 'a'.repeat(940),
        'TAIL!MORE_SECRET done',
      ],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'outer OPENAI_API_KEY= + inner -sk- inside tail',
      chunks: [
        'OPENAI_API_KEY=TOP_SECRET_PREFIX!' + 'x'.repeat(170) + '-sk-' + 'a'.repeat(940),
        'TAIL!MORE_SECRET done',
      ],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'outer OPENAI_API_KEY= + inner https://user:p inside tail',
      chunks: [
        'OPENAI_API_KEY=TOP_SECRET_PREFIX!' + 'x'.repeat(170) + 'https://user:p' + 'a'.repeat(940),
        'TAIL!MORE_SECRET@host/path done',
      ],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'outer api_key= + inner -OPENAI_API_KEY= inside tail',
      chunks: [
        'api_key=TOP_SECRET' + 'x'.repeat(170) + '-OPENAI_API_KEY=' + 'a'.repeat(940),
        'TAIL!BENIGN_AFTER_BANG done',
      ],
      expected: 'api_key=[redacted]!BENIGN_AFTER_BANG done',
    },
    {
      label: 'outer Bearer + inner -OPENAI_API_KEY= inside tail',
      chunks: [
        'Bearer TOP_SECRET' + 'x'.repeat(170) + '-OPENAI_API_KEY=' + 'a'.repeat(940),
        'TAIL!BENIGN_AFTER_BANG done',
      ],
      expected: 'Bearer [redacted]!BENIGN_AFTER_BANG done',
    },
    {
      label: 'outer Authorization: + 500sp + inner sk- inside tail',
      chunks: ['Authorization:' + ' '.repeat(500) + 'sk-' + 'a'.repeat(600), 'TAIL.SECRET_PART done'],
      expected: 'Authorization:' + ' '.repeat(500) + '[redacted] done',
    },
  ];

  for (const tc of cases) {
    const full = tc.chunks.join('');
    assert.equal(redactSecrets(full), tc.expected, `${tc.label} single-shot mismatch`);
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(tc.chunks)],
      ['one-byte', streamOneByte(full)],
    ]) {
      const want = mode === 'one-byte' && tc.expectedOneByte ? tc.expectedOneByte : tc.expected;
      assert.equal(out, want, `${tc.label} (${mode}) mismatch`);
    }
  }
});

test('R10 P0-2: bare Bearer after quotes or non-KV separators redacts >1024-char tails without false positives', () => {
  const cases = [
    {
      chunks: ['{"token": "Bearer ' + 'a'.repeat(1100), 'SECRET_TAIL"} done'],
      expected: '{"token": "Bearer [redacted]"} done',
    },
    {
      chunks: ['["Bearer ' + 'a'.repeat(1100), 'SECRET_TAIL"] done'],
      expected: '["Bearer [redacted]"] done',
    },
    {
      chunks: ['foo: Bearer ' + 'a'.repeat(1100), 'SECRET_TAIL done'],
      expected: 'foo: Bearer [redacted] done',
    },
    {
      chunks: ["'Bearer " + 'a'.repeat(1100), "SECRET_TAIL' done"],
      expected: "'Bearer [redacted]' done",
    },
    {
      chunks: ['{\\"token\\": \\"Bearer ' + 'a'.repeat(1100), 'SECRET_TAIL\\"} done'],
      expected: '{\\"token\\": \\"Bearer [redacted]\\"} done',
    },
    {
      chunks: ['header=Bearer ' + 'a'.repeat(1100), 'SECRET_TAIL done'],
      expected: 'header=Bearer [redacted] done',
    },
    {
      chunks: ['foo: Bearer TOP_SECRET-OPENAI_API_KEY=' + 'b'.repeat(1100), 'TAIL!BENIGN done'],
      expected: 'foo: Bearer [redacted]!BENIGN done',
    },
  ];

  for (const tc of cases) {
    const full = tc.chunks.join('');
    assert.equal(redactSecrets(full), tc.expected);
    assert.equal(streamChunks(tc.chunks), tc.expected);
    assert.equal(streamOneByte(full), tc.expected);
  }

  for (const benign of [
    ['{"token": "MyBearer ' + 'a'.repeat(1100), 'SAFE_TAIL"}'],
    ['foo: "Basic ' + 'a'.repeat(1100), 'SAFE_TAIL"'],
  ]) {
    const out = streamChunks(benign);
    assert.ok(!out.includes('[redacted]'), `false positive on ${benign[0].slice(0, 30)}: ${out}`);
    assert.ok(out.includes('SAFE_TAIL'));
  }
});

test('R10 P0-3: GENERIC_PATTERNS runs broader Bearer/KV regexes before narrow boundary prefixes', () => {
  assert.equal(redactSecrets('Bearer sk-1234567890.SECRET_JWT_SIG done'), 'Bearer [redacted] done');
  assert.equal(redactSecrets('api_key=sk-1234567890.SECRET_SIG done'), 'api_key=[redacted] done');
  assert.equal(
    redactSecrets('Authorization: Bearer ghp_12345678901234567890.SECRET_SIG done'),
    'Authorization: Bearer [redacted] done',
  );
  assert.equal(redactSecrets('Bearer abc12345-sk-1234567890.SECRET_JWT_SIG done'), 'Bearer [redacted] done');
  assert.equal(redactSecrets('api_key=abc12345-ghp_12345678901234567890-SECRET_PART done'), 'api_key=[redacted] done');
});

test('R10 P1-1: flush() restores buffered trailing backslash outside env secret draining', () => {
  assert.equal(streamChunks(['api_key' + ' '.repeat(600), '\\']), 'api_key' + ' '.repeat(600) + '\\');
  assert.equal(streamChunks(['OPENAI_API_KEY=' + ' '.repeat(600) + '\\']), 'OPENAI_API_KEY=' + ' '.repeat(600) + '\\');
  assert.equal(streamChunks(['api_key=' + ' '.repeat(600) + '\\']), 'api_key=' + ' '.repeat(600) + '\\');
  assert.equal(streamChunks(['Authorization:' + ' '.repeat(600) + '\\']), 'Authorization:' + ' '.repeat(600) + '\\');
  assert.equal(streamChunks(['OPENAI_API_KEY=' + 'b'.repeat(600) + '\\']), 'OPENAI_API_KEY=[redacted]');
});
