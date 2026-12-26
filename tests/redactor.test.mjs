import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { containsSecretFragment, createDeltaRedactor, maskKey, redactSecrets } from '../src/server/redactor.mjs';
import { SchedulerStore } from '../src/server/store.mjs';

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

test('createDeltaRedactor windowed tail hold handles >4KB chunk ending in split generic prefix and >1024-char token', () => {
  // 1. >4 KB benign text followed by a split `sk-` generic prefix across chunk boundary
  const redactor1 = createDeltaRedactor([]);
  const padding = 'a'.repeat(4500) + ' ';
  const c1 = redactor1.write(`${padding}sk-proj-abc123`);
  const c2 = redactor1.write('4567890xyz done');
  const c3 = redactor1.flush();
  const full1 = c1 + c2 + c3;
  assert.ok(!full1.includes('abc1234567890xyz'), `leaked generic secret: ${full1.slice(-60)}`);
  assert.ok(full1.endsWith(' done'));

  // 2. Unbroken >1024-char generic token spanning chunk boundaries must never leak tail chars
  const redactor2 = createDeltaRedactor([]);
  const longTokenBody = 'Z'.repeat(1300);
  const fullToken = `sk-proj-${longTokenBody}`;
  const t1 = redactor2.write(`${'x'.repeat(4200)} ${fullToken.slice(0, 1100)}`);
  const t2 = redactor2.write(`${fullToken.slice(1100)} after`);
  const t3 = redactor2.flush();
  const full2 = t1 + t2 + t3;
  assert.ok(!full2.includes('Z'.repeat(50)), 'long unbroken token leaked across chunks');
  assert.ok(full2.includes('[redacted]'));
  assert.ok(full2.endsWith(' after'));
});

test('redactor preserves identifier words and redacts real sk- tokens + x-goog-api-key (static & chunk-split)', () => {
  for (const benign of ['task-tab-main', 'task-block-head', 'disk-usage-check', 'mask-pattern-id']) {
    assert.equal(redactSecrets(benign), benign);
  }

  const staticOut = redactSecrets('key sk-proj-abcdef1234567890 header x-goog-api-key: AIzaSyTestKey1234567890');
  assert.ok(!staticOut.includes('abcdef1234567890'));
  assert.ok(!staticOut.includes('AIzaSyTestKey1234567890'));
  assert.ok(staticOut.includes('sk-[redacted]'));
  assert.ok(staticOut.includes('x-goog-api-key: [redacted]'));

  for (const chunks of [
    ['task-', 'tab-main'],
    ['task-', 'block-head'],
    ['disk-', 'usage-check'],
    ['mask-', 'pattern-id'],
  ]) {
    const redactor = createDeltaRedactor([]);
    const out = redactor.write(chunks[0]) + redactor.write(chunks[1]) + redactor.flush();
    assert.equal(out, chunks.join(''));
  }

  const secretRedactor = createDeltaRedactor([]);
  const secretOut =
    secretRedactor.write('do not leak sk-proj-abc123') +
    secretRedactor.write('4567890xyz done') +
    secretRedactor.flush();
  assert.equal(secretOut, 'do not leak sk-[redacted] done');

  const hdrRedactor = createDeltaRedactor([]);
  const hdrOut =
    hdrRedactor.write('x-goog-api-') +
    hdrRedactor.write('key: AIzaSyChunkSecret1234567890') +
    hdrRedactor.flush();
  assert.ok(!hdrOut.includes('AIzaSyChunkSecret1234567890'), `leaked x-goog-api-key: ${hdrOut}`);
  assert.equal(hdrOut, 'x-goog-api-key: [redacted]');
});

test('backup import allows task-scheduler-pro identifier while rejecting real sk- secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-redactor-backup-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'task-scheduler-pro' });
    const backup = store.exportSafeConfig('1.2.0');

    const restored = new SchedulerStore(join(dir, 'restored'));
    await restored.init();
    await restored.importSafeConfig(backup, { currentPluginVersion: '1.2.0' });
    assert.equal(restored.config.providers[provider.id].name, 'task-scheduler-pro');

    const leaked = structuredClone(backup);
    leaked.config.providers[provider.id].name = 'sk-proj-abcdef1234567890';
    await assert.rejects(
      () => restored.importSafeConfig(leaked, { currentPluginVersion: '1.2.0' }),
      /配置参数错误/u,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Batch 2 redactor: ordinary >1024-char unbroken string does not discard next chunk leading text', () => {
  const redactor = createDeltaRedactor([]);
  const ordinary = 'a'.repeat(1300);
  const out = redactor.write(ordinary) + redactor.write('KEEP_ME_PREFIX next') + redactor.flush();
  assert.equal(out, `${ordinary}KEEP_ME_PREFIX next`);
});

test('redactor: >1024-char =-delimited secret keeps draining and never leaks tail chunk', () => {
  const redactor = createDeltaRedactor([]);
  const chunk1 = `OPENAI_API_KEY=${'A'.repeat(1200)}`;
  const chunk2 = 'LEAKED_SECRET_TAIL_12345 after';
  const out = redactor.write(chunk1) + redactor.write(chunk2) + redactor.flush();
  assert.equal(out.includes('LEAKED_SECRET_TAIL_12345'), false, `secret tail leaked: ${out}`);
  assert.ok(out.endsWith(' after'), `non-secret suffix must remain: ${out}`);
});

test('3rd-pass redactor fixes: JSON-escaped quotes, percent-encoded URL tokens, >1024B env values with special chars, and streaming Bearer\\t', () => {
  const j1 = redactSecrets('{"err":"{\\"x-api-key\\":\\"myCustomToken12345\\"}"}');
  assert.ok(!j1.includes('myCustomToken12345'), `JSON-escaped x-api-key leaked: ${j1}`);
  const j2 = redactSecrets('{"err":"OPENAI_API_KEY=\\"custom_secret_987654\\""}');
  assert.ok(!j2.includes('custom_secret_987654'), `JSON-escaped env secret leaked: ${j2}`);

  const u1 = redactSecrets('https://api.example.com?api_key=ab%2Bcd%2Fef1234567890');
  assert.ok(!u1.includes('ef1234567890'), `percent-encoded token leaked: ${u1}`);

  const d1 = createDeltaRedactor([]);
  const out1 = d1.write(`OPENAI_API_KEY=abc!${'A'.repeat(1050)}`) + d1.write('LEAKED_TAIL_SECRET\n') + d1.flush();
  assert.ok(!out1.includes('LEAKED_TAIL_SECRET'), `>1024B env value with ! leaked: ${out1}`);

  const d2 = createDeltaRedactor([]);
  const out2 = d2.write('token: Bearer\t') + d2.write('supersecret999999\n') + d2.flush();
  assert.ok(!out2.includes('supersecret999999'), `streaming Bearer\\t leaked: ${out2}`);
});

test('Round 3 redactor fixes: URL userinfo and JSON-escaped secret variants', () => {
  const urlRed = redactSecrets('Request failed at https://alice:s3cr3tPass123!@proxy.internal:8080/v1/chat');
  assert.ok(!urlRed.includes('s3cr3tPass123!'), `URL userinfo leaked: ${urlRed}`);
  assert.ok(urlRed.includes('[redacted]@proxy.internal:8080/v1/chat'), urlRed);

  const quotedSecret = 'tok-"quote"\\slash-1234567890abcdef';
  const jsonPayload = JSON.stringify({ error: `invalid key ${quotedSecret}` });
  const redJson = redactSecrets(jsonPayload, [quotedSecret]);
  assert.ok(!redJson.includes('1234567890abcdef'), `JSON-escaped secret leaked: ${redJson}`);
  assert.ok(!redJson.includes('quote'), `JSON-escaped secret quote fragment leaked: ${redJson}`);
});

test('Round 5 redactor fixes: streaming URL userinfo, split JSON escape, >1024B quoted env, self-prefix, Bearer\\n, benign /sk-foo/, and maskKey short keys', () => {
  const dUrl = createDeltaRedactor([]);
  const outUrl = dUrl.write('Proxy https://alice:s3cr3t') + dUrl.write('Pass123!@proxy.internal:8080/v1') + dUrl.flush();
  assert.ok(!outUrl.includes('s3cr3t') && !outUrl.includes('Pass123!'), outUrl);

  const dEsc = createDeltaRedactor([]);
  const outEsc = dEsc.write('{"err":"{\\"x-api-key\\":\\') + dEsc.write('"secretToken12345\\"}"') + dEsc.flush();
  assert.ok(!outEsc.includes('secretToken12345'), outEsc);

  const dEnv = createDeltaRedactor([]);
  const outEnv = dEnv.write(`OPENAI_API_KEY="abc!${'A'.repeat(1050)}`) + dEnv.write('LEAKED_TAIL_SECRET"\n') + dEnv.flush();
  assert.ok(!outEnv.includes('LEAKED_TAIL_SECRET'), outEnv);

  const dSelf = createDeltaRedactor([]);
  const outSelf = dSelf.write('sk-123-sk-') + dSelf.write('4567890') + dSelf.flush();
  assert.ok(!outSelf.includes('4567890') && !outSelf.includes('123'), outSelf);

  assert.equal(redactSecrets('https://example.com:8080?email=foo@bar.com'), 'https://example.com:8080?email=foo@bar.com');
  assert.ok(!redactSecrets('https://:mySecretApiKey12345@api.example.com/v1').includes('mySecretApiKey12345'));
  assert.equal(redactSecrets('The torchbearer carrying the flame'), 'The torchbearer carrying the flame');
  assert.equal(containsSecretFragment('https://user:s3cr3tPass123!@proxy.internal:8080/v1'), true);
  assert.equal(containsSecretFragment('OPENAI_API_KEY=myCustomSecret12345'), true);
  assert.equal(redactSecrets('hi', null), 'hi');
  assert.equal(maskKey('123456789'), '***');

  const dBrNl = createDeltaRedactor([]);
  const outBrNl = dBrNl.write('Header: Bearer\n') + dBrNl.write('superSecretToken12345 done') + dBrNl.flush();
  assert.ok(!outBrNl.includes('superSecretToken12345'), outBrNl);

  const dBenign = createDeltaRedactor([]);
  const outBenign = dBenign.write(`https://example.com/sk-foo/${'a'.repeat(515)}`) + dBenign.write('IMPORTANT_NEXT_TOKEN done') + dBenign.flush();
  assert.ok(outBenign.includes('IMPORTANT_NEXT_TOKEN'), outBenign);
});
