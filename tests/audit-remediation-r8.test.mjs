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

test('R8 P0-1: enclosing URL userinfo and ENV values beat embedded KV/ENV/URL secrets on >1024-char chunks', () => {
  const urlCases = [
    ['https://user:TOP_SECRET_PREFIX&api_key=' + 'b'.repeat(1100), 'TAIL!MORE_SECRET@host/path'],
    ['https://user:TOP_SECRET_PREFIX&x-api-key:' + 'b'.repeat(1100), 'TAIL!MORE_SECRET@host/path'],
    ['https://user:TOP_SECRET_PREFIX&x-goog-api-key=' + 'b'.repeat(1100), 'TAIL!MORE_SECRET@host/path'],
    ['https://user:TOP_SECRET_PREFIX&authorization=' + 'b'.repeat(1100), 'TAIL!MORE_SECRET@host/path'],
    ['https://user:TOP_SECRET_PREFIX&OPENAI_API_KEY=' + 'b'.repeat(1100), 'TAIL!MORE_SECRET@host/path'],
  ];

  for (const chunks of urlCases) {
    const full = chunks.join('');
    assert.equal(redactSecrets(full), 'https://user:[redacted]@host/path');
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(chunks)],
      ['one-byte', streamOneByte(full)],
    ]) {
      assert.ok(!out.includes('TOP_SECRET_PREFIX'), `${chunks[0].slice(0, 48)} (${mode}) leaked prefix: ${out}`);
      assert.ok(!out.includes('MORE_SECRET'), `${chunks[0].slice(0, 48)} (${mode}) leaked tail: ${out}`);
      assert.ok(out.endsWith('@host/path'), `${chunks[0].slice(0, 48)} (${mode}) dropped suffix: ${out}`);
      assert.equal(out, 'https://user:[redacted]@host/path');
    }
  }

  const envCases = [
    {
      label: 'OPENAI_API_KEY=TOP_SECRET_PREFIX!api_key=...',
      chunks: ['OPENAI_API_KEY=TOP_SECRET_PREFIX!api_key=' + 'b'.repeat(1100), 'TAIL!MORE_SECRET done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'OPENAI_API_KEY="TOP_SECRET_PREFIX!api_key=..."',
      chunks: ['OPENAI_API_KEY="TOP_SECRET_PREFIX!api_key=' + 'b'.repeat(1100), 'TAIL!MORE_SECRET" done'],
      expected: 'OPENAI_API_KEY="[redacted]" done',
    },
    {
      label: '"OPENAI_API_KEY":"TOP_SECRET_PREFIX!x-api-key:..."',
      chunks: ['"OPENAI_API_KEY":"TOP_SECRET_PREFIX!x-api-key:' + 'b'.repeat(1100), 'TAIL!MORE_SECRET" done'],
      expected: '"OPENAI_API_KEY":"[redacted]" done',
    },
    {
      label: 'OPENAI_API_KEY=TOP_SECRET_PREFIX!DEEPSEEK_API_KEY=...',
      chunks: ['OPENAI_API_KEY=TOP_SECRET_PREFIX!DEEPSEEK_API_KEY=' + 'b'.repeat(1100), 'TAIL!MORE_SECRET done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
    {
      label: 'OPENAI_API_KEY=https://user:TOP_SECRET_PREFIX&api_key=...',
      chunks: ['OPENAI_API_KEY=https://user:TOP_SECRET_PREFIX&api_key=' + 'b'.repeat(1100), 'TAIL!MORE_SECRET done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
    },
  ];

  for (const tc of envCases) {
    const full = tc.chunks.join('');
    assert.equal(redactSecrets(full), tc.expected, `${tc.label} single-shot mismatch`);
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(tc.chunks)],
      ['one-byte', streamOneByte(full)],
    ]) {
      assert.ok(!out.includes('TOP_SECRET_PREFIX'), `${tc.label} (${mode}) leaked prefix: ${out}`);
      assert.ok(!out.includes('MORE_SECRET'), `${tc.label} (${mode}) leaked tail: ${out}`);
      assert.ok(out.endsWith(' done'), `${tc.label} (${mode}) dropped suffix: ${out}`);
      assert.equal(out, tc.expected, `${tc.label} (${mode}) mismatch`);
    }
  }

  const preColonKvChunks = ['https://api_key=' + 'b'.repeat(1100), 'TAIL:mySuperSecretPass99@host/path'];
  for (const [mode, out] of [
    ['multi-chunk', streamChunks(preColonKvChunks)],
    ['one-byte', streamOneByte(preColonKvChunks.join(''))],
  ]) {
    assert.ok(!out.includes('TAIL'), `preColonKv (${mode}) leaked TAIL: ${out}`);
    assert.ok(!out.includes('mySuperSecretPass99'), `preColonKv (${mode}) leaked password: ${out}`);
    assert.ok(out.endsWith(':[redacted]@host/path'), `preColonKv (${mode}) mismatch: ${out}`);
  }
});
