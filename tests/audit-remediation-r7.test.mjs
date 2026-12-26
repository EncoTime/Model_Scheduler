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

test('R7 P0-1: enclosing URL userinfo and ENV values take precedence over embedded >1024-char boundary prefixes', () => {
  const prefixCases = [
    ['https://user:TOP_SECRET_PREFIX-sk-' + 'b'.repeat(1100), '@host/path'],
    ['https://user:TOP_SECRET_PREFIX.ghp_' + 'b'.repeat(1100), '@host/path'],
    ['https://user:TOP_SECRET_PREFIX-github_pat_' + 'b'.repeat(1100), '@host/path'],
    ['https://user:TOP_SECRET_PREFIX-AIza' + 'b'.repeat(1100), '@host/path'],
    ['https://user:TOP_SECRET_PREFIX-xai-' + 'b'.repeat(1100), '@host/path'],
    ['https://user:TOP_SECRET_PREFIX-hf_' + 'b'.repeat(1100), '@host/path'],
    ['https://user:TOP_SECRET_PREFIX-oc_sk_' + 'b'.repeat(1100), '@host/path'],
  ];

  for (const chunks of prefixCases) {
    const full = chunks.join('');
    assert.equal(redactSecrets(full), 'https://user:[redacted]@host/path');
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(chunks)],
      ['one-byte', streamOneByte(full)],
    ]) {
      assert.ok(!out.includes('TOP_SECRET_PREFIX'), `${chunks[0].slice(0, 42)} (${mode}) leaked prefix: ${out}`);
      assert.ok(out.endsWith('@host/path'), `${chunks[0].slice(0, 42)} (${mode}) dropped suffix: ${out}`);
      assert.equal(out, 'https://user:[redacted]@host/path', `${chunks[0].slice(0, 42)} (${mode}) mismatch`);
    }
  }

  const userinfoTailCases = [
    ['https://user:sk-' + 'b'.repeat(1100), 'TAIL!TOP_SECRET_TAIL@host/path'],
    ['https://user:ghp_' + 'b'.repeat(1100), 'TAIL!TOP_SECRET_TAIL@host/path'],
  ];
  for (const chunks of userinfoTailCases) {
    const full = chunks.join('');
    assert.equal(redactSecrets(full), 'https://user:[redacted]@host/path');
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(chunks)],
      ['one-byte', streamOneByte(full)],
    ]) {
      assert.ok(!out.includes('TAIL'), `${mode} leaked TAIL: ${out}`);
      assert.ok(!out.includes('TOP_SECRET_TAIL'), `${mode} leaked TOP_SECRET_TAIL: ${out}`);
      assert.ok(out.endsWith('@host/path'), `${mode} dropped suffix: ${out}`);
      assert.equal(out, 'https://user:[redacted]@host/path');
    }
  }

  const envCases = [
    {
      label: 'OPENAI_API_KEY=a!sk-...',
      chunks: ['OPENAI_API_KEY=a!sk-' + 'b'.repeat(1100), 'TAIL!TOP_SECRET_TAIL done'],
      expected: 'OPENAI_API_KEY=[redacted] done',
      forbidden: ['a!sk', 'TAIL', 'TOP_SECRET_TAIL'],
    },
    {
      label: 'ANTHROPIC_API_KEY=p1$sk-...',
      chunks: ['ANTHROPIC_API_KEY=p1$sk-' + 'b'.repeat(1100), 'TAIL!TOP_SECRET_TAIL done'],
      expected: 'ANTHROPIC_API_KEY=[redacted] done',
      forbidden: ['p1$', 'TAIL', 'TOP_SECRET_TAIL'],
    },
    {
      label: 'OPENAI_API_KEY="p1!ghp_..."',
      chunks: ['OPENAI_API_KEY="p1!ghp_' + 'b'.repeat(1100), 'TAIL!TOP_SECRET_TAIL" done'],
      expected: 'OPENAI_API_KEY="[redacted]" done',
      forbidden: ['p1!', 'TAIL', 'TOP_SECRET_TAIL'],
    },
    {
      label: '"OPENAI_API_KEY":"p1!sk-..."',
      chunks: ['"OPENAI_API_KEY":"p1!sk-' + 'b'.repeat(1100), 'TAIL!TOP_SECRET_TAIL" done'],
      expected: '"OPENAI_API_KEY":"[redacted]" done',
      forbidden: ['p1!', 'TAIL', 'TOP_SECRET_TAIL'],
    },
  ];
  for (const tc of envCases) {
    const full = tc.chunks.join('');
    assert.equal(redactSecrets(full), tc.expected, `${tc.label} single-shot mismatch`);
    for (const [mode, out] of [
      ['multi-chunk', streamChunks(tc.chunks)],
      ['one-byte', streamOneByte(full)],
    ]) {
      for (const bad of tc.forbidden) {
        assert.ok(!out.includes(bad), `${tc.label} (${mode}) leaked ${bad}: ${out}`);
      }
      assert.ok(out.endsWith(' done'), `${tc.label} (${mode}) dropped suffix: ${out}`);
      assert.equal(out, tc.expected, `${tc.label} (${mode}) mismatch`);
    }
  }
});

test('R7 P1-1: exact boundary drain modes preserve URL paths, hostnames, and hyphenated suffixes', () => {
  const urlPathChunks = ['https://sk-' + 'b'.repeat(1100), 'TAIL/path:notpass@host'];
  const urlPathSplitChunks = ['https://sk-' + 'b'.repeat(1100), 'TAIL', '/path:notpass@host'];
  for (const [mode, out] of [
    ['multi-chunk', streamChunks(urlPathChunks)],
    ['split-chunk', streamChunks(urlPathSplitChunks)],
    ['one-byte', streamOneByte(urlPathChunks.join(''))],
  ]) {
    assert.ok(!out.includes('TAIL'), `urlPath (${mode}) leaked TAIL: ${out}`);
    assert.ok(out.endsWith('/path:notpass@host'), `urlPath (${mode}) swallowed or falsely redacted path: ${out}`);
  }

  const exPathChunks = ['https://ex.com/sk-' + 'b'.repeat(1100), 'TAIL/public/path'];
  for (const [mode, out] of [
    ['multi-chunk', streamChunks(exPathChunks)],
    ['one-byte', streamOneByte(exPathChunks.join(''))],
  ]) {
    assert.ok(!out.includes('TAIL'), `exPath (${mode}) leaked TAIL: ${out}`);
    assert.ok(out.endsWith('/public/path'), `exPath (${mode}) swallowed /public/path: ${out}`);
  }

  const hostPortChunks = ['https://a.sk-' + 'b'.repeat(1100), 'TAIL.example.com:8080/path'];
  for (const [mode, out] of [
    ['multi-chunk', streamChunks(hostPortChunks)],
    ['one-byte', streamOneByte(hostPortChunks.join(''))],
  ]) {
    assert.ok(!out.includes('TAIL'), `hostPort (${mode}) leaked TAIL: ${out}`);
    assert.ok(out.endsWith('.example.com:8080/path'), `hostPort (${mode}) swallowed hostname/port: ${out}`);
  }

  const hostPassChunks = ['https://a.sk-' + 'b'.repeat(1100), 'TAIL.example.com:mySuperSecretPass99@host/path'];
  for (const [mode, out] of [
    ['multi-chunk', streamChunks(hostPassChunks)],
    ['one-byte', streamOneByte(hostPassChunks.join(''))],
  ]) {
    assert.ok(!out.includes('TAIL'), `hostPass (${mode}) leaked TAIL: ${out}`);
    assert.ok(!out.includes('mySuperSecretPass99'), `hostPass (${mode}) leaked password: ${out}`);
    assert.ok(out.includes('.example.com:[redacted]@host/path'), `hostPass (${mode}) mismatch: ${out}`);
  }

  const patFull = 'github_pat_' + 'a'.repeat(600) + '-' + 'b'.repeat(600) + 'AFTER_HYPHEN done';
  const expectedPatSuffix = '-' + 'b'.repeat(600) + 'AFTER_HYPHEN done';
  for (const [mode, out] of [
    ['multi-chunk', streamChunks(['github_pat_' + 'a'.repeat(600), '-' + 'b'.repeat(600) + 'AFTER_HYPHEN done'])],
    ['one-byte', streamOneByte(patFull)],
  ]) {
    assert.ok(out.endsWith(expectedPatSuffix), `github_pat_ (${mode}) swallowed hyphenated suffix: ${out.slice(-80)}`);
  }

  const ghpPassChunks = ['https://ghp_' + 'b'.repeat(1100), 'LEAKEDTAIL9999:mySuperSecretPass99@example.com/path'];
  for (const [mode, out] of [
    ['multi-chunk', streamChunks(ghpPassChunks)],
    ['one-byte', streamOneByte(ghpPassChunks.join(''))],
  ]) {
    assert.ok(!out.includes('LEAKEDTAIL9999'), `ghpPass (${mode}) leaked tail: ${out}`);
    assert.ok(!out.includes('mySuperSecretPass99'), `ghpPass (${mode}) leaked password: ${out}`);
    assert.ok(out.endsWith(':[redacted]@example.com/path'), `ghpPass (${mode}) mismatch: ${out}`);
  }
});
