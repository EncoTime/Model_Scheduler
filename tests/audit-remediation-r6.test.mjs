import assert from 'node:assert/strict';
import test from 'node:test';

import { createDeltaRedactor } from '../src/server/redactor.mjs';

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

test('R6 P0: >1024-char boundary-prefixed secrets preceded by /, ., =, -, or auth scheme never leak tail', () => {
  const cases = [
    {
      label: 'https://sk-...',
      chunks: ['https://sk-' + 'b'.repeat(1100), 'LEAKED_TAIL_9999:mySuperSecretPass99@example.com/path'],
      forbidden: ['LEAKED_TAIL_9999', 'mySuperSecretPass99'],
      required: ['@example.com/path'],
    },
    {
      label: 'https://ghp_...',
      chunks: ['https://ghp_' + 'b'.repeat(1100), 'LEAKED_TAIL_9999:mySuperSecretPass99@example.com/path'],
      forbidden: ['LEAKED_TAIL_9999', 'mySuperSecretPass99'],
      required: ['@example.com/path'],
    },
    {
      label: 'https://a.sk-...',
      chunks: ['https://a.sk-' + 'x'.repeat(1100), 'TAIL9999:mySuperSecretPass99@example.com/path'],
      forbidden: ['TAIL9999', 'mySuperSecretPass99'],
      required: ['@example.com/path'],
    },
    {
      label: 'https://ex.com/sk-...',
      chunks: ['https://ex.com/sk-' + 'b'.repeat(1100), 'LEAKED_TAIL_9999 done'],
      forbidden: ['LEAKED_TAIL_9999'],
      required: [' done'],
    },
    {
      label: 'https://ex.com/?key=sk-...',
      chunks: ['https://ex.com/?key=sk-' + 'b'.repeat(1100), 'LEAKED_TAIL_9999 done'],
      forbidden: ['LEAKED_TAIL_9999'],
      required: [' done'],
    },
    {
      label: 'foo-sk-...',
      chunks: ['foo-sk-' + 'b'.repeat(1100), 'LEAKED_TAIL_9999 done'],
      forbidden: ['LEAKED_TAIL_9999'],
      required: [' done'],
    },
    {
      label: 'foo-github_pat_...',
      chunks: ['foo-github_pat_' + 'b'.repeat(1100), 'LEAKED_TAIL_9999 done'],
      forbidden: ['LEAKED_TAIL_9999'],
      required: [' done'],
    },
    {
      label: 'foo-ghp_...',
      chunks: ['foo-ghp_' + 'b'.repeat(1100), 'LEAKED_TAIL_9999 done'],
      forbidden: ['LEAKED_TAIL_9999'],
      required: [' done'],
    },
    {
      label: 'Basic sk-...',
      chunks: ['Basic sk-' + 'b'.repeat(1100), 'LEAKED_TAIL_9999 done'],
      forbidden: ['LEAKED_TAIL_9999'],
      required: [' done'],
    },
  ];

  for (const tc of cases) {
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(tc.chunks)],
      ['one-byte', streamOneByte(tc.chunks.join(''))],
    ]) {
      for (const secret of tc.forbidden) {
        assert.ok(!out.includes(secret), `${tc.label} (${mode}) leaked ${secret}: ${out.slice(-80)}`);
      }
      for (const req of tc.required) {
        assert.ok(out.includes(req), `${tc.label} (${mode}) dropped ${req}: ${out.slice(-80)}`);
      }
      assert.ok(out.includes('[redacted]'), `${tc.label} (${mode}) missing [redacted]`);
    }
  }
});

test('R6 P1: multi-chunk word-boundary preserves MyBearer/tasksk-/my_ghp_ while still redacting real secrets', () => {
  assert.equal(streamChunks(['My', 'Bearer myPublicToken12345']), 'MyBearer myPublicToken12345');

  const afterPreSep = streamChunks(['hello', ' api_key' + ' '.repeat(600), ' My', 'Bearer myPublicToken12345']);
  assert.ok(!afterPreSep.includes('[redacted]'), `unexpected redaction after pre_sep: ${afterPreSep.slice(-60)}`);
  assert.ok(afterPreSep.endsWith('MyBearer myPublicToken12345'));

  assert.equal(streamChunks(['task', 'sk-1234567890abcdef']), 'tasksk-1234567890abcdef');
  assert.equal(streamChunks(['my_', 'ghp_' + 'a'.repeat(24)]), `my_ghp_${'a'.repeat(24)}`);

  for (const [label, chunks] of [
    ['MyBearer >1024', ['My', 'Bearer ' + 'a'.repeat(1100), 'hello_world_123456']],
    ['tasksk- >1024', ['task', 'sk-' + 'b'.repeat(1100), 'hello_world_123456']],
    ['my_ghp_ >1024', ['my_', 'ghp_' + 'b'.repeat(1100), 'hello_world_123456']],
  ]) {
    const out = streamChunks(chunks);
    assert.ok(!out.includes('[redacted]'), `${label} falsely redacted: ${out.slice(-60)}`);
    assert.ok(out.includes('hello_world_123456'), `${label} dropped trailing prose`);
  }

  const mixed = streamChunks(['task', 'sk-1234567890abcdef sk-REAL_SECRET_99999']);
  assert.equal(mixed, 'tasksk-1234567890abcdef sk-[redacted]');

  const realAfterHyphen = streamChunks(['foo-', 'sk-1234567890abcdef']);
  assert.equal(realAfterHyphen, 'foo-sk-[redacted]');
});
