import assert from 'node:assert/strict';
import test from 'node:test';

import { createDeltaRedactor, maskKey, redactSecrets } from '../src/server/redactor.mjs';

test('maskKey hides middle characters cleanly', () => {
  assert.equal(maskKey('sk-1234567890abcdef'), 'sk-***cdef');
  assert.equal(maskKey('short'), '***');
  assert.equal(maskKey(''), '');
});

test('redactSecrets strips exact, url-encoded, base64, and generic bearer patterns', () => {
  const secret = 'mySecretToken_99887766';
  const b64 = Buffer.from(secret, 'utf8').toString('base64');
  const raw = `err key=${secret} b64=${b64} other=sk-proj-abcdef123456 Bearer xyz1234567890`;
  const clean = redactSecrets(raw, [secret]);
  assert.ok(!clean.includes(secret));
  assert.ok(!clean.includes(b64));
  assert.ok(!clean.includes('abcdef123456'));
  assert.ok(!clean.includes('xyz1234567890'));
});

test('createDeltaRedactor catches secrets split across streaming chunks', () => {
  const secret = 'TOPSECRET_KEY_123456';
  const redactor = createDeltaRedactor([secret]);
  const out1 = redactor.write('hello TOPSEC');
  const out2 = redactor.write('RET_KEY_123456 world');
  const out3 = redactor.flush();
  const full = out1 + out2 + out3;
  assert.ok(!full.includes(secret));
  assert.equal(full, 'hello [redacted] world');
});
